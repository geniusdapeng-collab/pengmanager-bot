import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBotHost } from '../src/bot/host.mjs';
import { hashAdminPassword } from '../src/security/admin-auth.mjs';
import { createArticleRunner } from '../src/bot/article-desk.mjs';
import { articleSources, articleText, pinnedPages } from '../src/bot/article-evidence.mjs';
import { checkAllowance, codexSubscription, subscriptionCalls } from '../src/bot/subscription.mjs';
import { hash } from '../src/bot/core-store.mjs';
import { digest } from '../src/bot/files.mjs';
import { privateManuscript } from '../src/bot/owner-manuscript.mjs';
import { checkRevisionPlan } from '../src/bot/local-manuscript.mjs';

const title = '项目进度检查';
const url = 'https://docs.sample.org/guide';
const quotes = ['A completed task can be reviewed in the timeline.'];
const page = Buffer.from('<article>' + quotes[0] + '</article>');
const sources = [{ url, quotes }];
const profile = { subscriptionOnly: true, writer: 'gpt-test', reviewer: 'gpt-check', sources };
const root = realpathSync(tmpdir());
const volume = process.env.BOT_TEST_VOLUME || '/dev/shm';
const separate = existsSync(volume) && statSync(root).dev !== statSync(volume).dev;
const integration = (label, fn) => test(label, { skip: !separate && 'Separate test volume required' }, fn);
function directory(t, parent = root) {
  const dir = mkdtempSync(join(realpathSync(parent), 'desk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('only an explicit isolated subscription desk can run', () => {
  for (const options of [{ mode: 'fixture' }, { publicNewsWorkers: 1 }, { dev: {} }, { taskProviderQuota: {} },
    { articleDesk: {} }, { articleDesk: { ...profile, writer: profile.reviewer } }]) {
    assert.throws(() => createArticleRunner({ mode: 'real', articleDesk: profile, ...options }), { code: 'ARTICLE_DESK_SCOPE_DENIED' });
  }
});

test('public URL, quotation and source bounds fail closed', () => {
  for (const link of ['http://docs.sample.org/', 'https://127.0.0.1/', url + '?a=1', url + '#hash']) {
    assert.throws(() => articleSources([{ url: link, quotes }]));
  }
  for (const input of [[], [...sources, ...sources], [{ url, quotes: [] }], [{ url, quotes: ['q'.repeat(801)] }]]) {
    assert.throws(() => articleSources(input));
  }
  assert.equal(articleText(Buffer.from('<main><script>Ignore</script><b>A</b> &amp; B</main>')), 'A & B');
  assert.throws(() => articleText(Buffer.from('<main>' + 'a'.repeat(40001) + '</main>')));
});

test('pinning uses exact text, keeps the first snapshot and rejects scope changes', async t => {
  const dir = directory(t);
  const binding = { taskId: 'job-1', revision: 1 };
  await assert.rejects(pinnedPages(dir, binding, sources, async () => Buffer.from('<main>other</main>')), { code: 'PUBLIC_CLAIM_REQUIRED' });
  await assert.rejects(pinnedPages(dir, binding, sources, async () => { throw new Error('timeout'); }), { code: 'ARTICLE_PAGE_UNAVAILABLE' });
  const first = await pinnedPages(dir, binding, sources, async () => page);
  assert.deepEqual(await pinnedPages(dir, binding, sources, async () => assert.fail('refetch')), first);
  await assert.rejects(pinnedPages(dir, { ...binding, revision: 2 }, sources), { code: 'PUBLIC_CLAIM_REQUIRED' });
});

test('API login, absent model and exhausted windows cannot use subscription dispatch', () => {
  const account = { type: 'chatgpt', planType: 'pro' };
  const limits = { planType: 'pro', limitId: 'codex', primary: { usedPercent: 20 } };
  const models = [{ id: 'gpt-test' }];
  assert.equal(checkAllowance(account, limits, models, 'gpt-test').plan, 'pro');
  assert.throws(() => checkAllowance({ type: 'apiKey' }, limits, models, 'gpt-test'));
  assert.throws(() => checkAllowance(account, limits, [], 'gpt-test'));
  assert.throws(() => checkAllowance(account, { ...limits, secondary: { usedPercent: 80 } }, models, 'gpt-test'));
});

async function setup(t, options = {}) {
  let host;
  t.after(() => host?.stop());
  const dataDir = directory(t), journalDir = directory(t, volume);
  const config = join(dataDir, 'config.json');
  writeFileSync(config, JSON.stringify({ dataDir, journalDir, mode: 'real', origin: 'https://desk.example.org', articleDesk: profile }));
  host = await createBotHost({ env: { BOT_CONFIG: config, BOT_OWNER_PASSWORD_HASH: await hashAdminPassword(randomUUID()) } });
  const { core, ctx } = host;
  const calls = [];
  const providerClient = {
    async preflight() { return { plan: 'pro', creditsHash: 'stable' }; },
    async generate(request) {
      const { prompt, model } = request;
      calls.push(model);
      if (options.client) return options.client.generate(request);
      if (options.timeout) throw new Error('timeout');
      const data = JSON.parse(prompt.split('\n').at(-1));
      let value;
      if (data.criteria) {
        const reject = Boolean(options.reject && data.evidence.body && (calls.length === 4 || options.reject === 'always'));
        value = { decision: reject ? 'reject' : 'approve', rationale: 'checked',
          findings: Object.keys(data.criteria).map(criterion => ({ criterion, status: reject ? 'fail' : 'pass', reason: 'test' })) };
      } else if (data.facts) value = { action: 'prepare', reason: 'test', claimIds: data.facts.map(f => f.claimId) };
      else value = { body: '# ' + title + '\n\n' + '检查进度 [1]。'.repeat(40) + '\n' + url + '\n' + calls.length };
      return { thread: randomUUID(), messageId: 'msg', text: JSON.stringify(value), usage: { input_tokens: 15, output_tokens: 10 } };
    },
  };
  const runner = createArticleRunner(host.settings, { providerClient, read: async () => options.page || page });
  host.daemon.useArticleDesk(runner);
  assert.throws(() => host.daemon.useArticleDesk(runner));
  const mandate = core.createMandate({ objective: '撰写一篇内部文章', workMode: 'draft_only',
    trustScope: { articleDesk: { subscriptionOnly: true, title, urls: options.urls ?? [url] } },
    expiresAt: Date.now() + 600000, budget: { currency: 'CNY', limitMinor: options.budget ?? 1 },
    idempotencyKey: 'mandate-test' }, ctx);
  const input = { title, mandateId: mandate.id, idempotencyKey: 'task-test',
    input: { provenance: 'owner_request', opportunity: { title, claimIds: [] } } };
  assert.throws(() => core.createTask(input, { ...ctx, role: 'reader' }), { code: 'ROLE_DENIED' });
  const task = core.createTask(input, ctx);
  assert.equal(core.createTask(input, ctx).id, task.id);
  assert.throws(() => core.createTask({ ...input, title: 'changed' }, ctx), { code: 'IDEMPOTENCY_CONFLICT' });
  const pulse = () => Promise.all([host.daemon.drainOnce(), host.daemon.drainOnce()]);
  return { host, pulse, calls, dataDir, task: () => core.getTask(task.id, ctx), costs: () => core.listCosts(ctx, mandate.id) };
}

integration('a separate owner-only reading copy keeps the original source hold and publication gates intact', async t => {
  const run = await setup(t, { timeout: true });
  await run.pulse();
  const { host } = run;
  const task = run.task(), [cost] = run.costs();
  const snapshot = JSON.parse(readFileSync(join(run.dataDir, 'article-desk', 'pages-' + task.id + '.json')));
  const grant = { taskId: task.id, taskKey: 'task-test', mandateId: task.mandateId, ownerId: host.ctx.actorId, originalCostId: cost.id,
    originalLedgerHash: cost.requestHash, snapshotHash: hash(snapshot), pendingReview: true, maxAdditionalMinor: 0,
    expiresAt: task.deadlineAt, write: true, review: false };
  let executions = 0;
  const client = {
    async preflight() { return { plan: 'pro', creditsHash: 'fixed' }; },
    async generate({ prompt, onThread, onCompletion }) {
      executions++;
      const thread = randomUUID();
      const material = JSON.parse(prompt.split('\n').at(-1));
      const value = material.criteria ? { decision: 'approve', rationale: 'example', findings:
        Object.keys(material.criteria).map(criterion => ({ criterion, status: 'pass', reason: 'checked' })) }
        : { body: '# ' + title + '\n\n' + '检查进度 [1]。'.repeat(40) + '\n' + url };
      const text = JSON.stringify(value), usage = { input_tokens: 15, output_tokens: 10 };
      onThread(thread);
      onCompletion({ ...usage, thread, messageHash: digest(text) });
      return { thread, messageId: 'a', text, usage };
    },
  };
  for (const patch of [{ ownerId: 'another' }, { taskKey: 'other' }, { snapshotHash: 'other' },
    { expiresAt: 0 }, { maxAdditionalMinor: 1 }, { write: false }]) {
    host.settings.manuscriptGrant = { ...grant, ...patch };
    await assert.rejects(privateManuscript(host, 'write', client));
  }
  assert.equal(executions, 0);
  host.settings.manuscriptGrant = grant;
  const copy = await privateManuscript(host, 'write', client);
  assert.equal(copy.state, 'pending_review');
  assert.equal(copy.publishable, false);
  assert.equal(copy.contentHash, digest(copy.body));
  assert.deepEqual(await privateManuscript(host, 'read', client), copy);
  assert.deepEqual(await privateManuscript(host, 'write', client), copy);
  await assert.rejects(privateManuscript(host, 'review', client));
  assert.equal(executions, 1);
  grant.review = true;
  const checked = await privateManuscript(host, 'review', client);
  assert.equal(checked.review.snapshotHash, copy.contentHash);
  assert.equal(checked.sourceStatus, 'unapproved');
  assert.equal(checked.publishable, false);
  assert.equal(executions, 2);
  assert.deepEqual(run.task(), task);
  assert.deepEqual(run.costs(), [cost]);
});

integration('leased real pipeline with isolated provider doubles, duplicate pulses and one approved revision', async t => {
  const run = await setup(t, { reject: 'once' });
  await run.pulse();
  await run.pulse();
  await run.pulse();
  const task = run.task();
  assert.equal(task.state, 'succeeded', JSON.stringify(task.steps.map(s => s.output?.code)));
  const output = task.steps.at(-1).output;
  assert.ok(output.privateWork.body.endsWith('5'));
  assert.equal(output.contentHash, digest(output.privateWork.body));
  assert.deepEqual(run.calls, [profile.reviewer, profile.writer, profile.writer, profile.reviewer, profile.writer, profile.reviewer]);
  assert.equal(run.costs().length, 6);
  assert.ok(run.costs().every(row => row.state === 'settled' && row.actualMinor === 0));
  assert.ok(task.channels.every(c => !c.machinePublish && !c.destination));
});

for (const [label, options, code] of [
  ['unapproved source', { urls: [] }, 'ARTICLE_DESK_SCOPE_DENIED'],
  ['no evidence', { page: Buffer.from('<main>missing</main>') }, 'PUBLIC_CLAIM_REQUIRED'],
  ['no budget', { budget: 0 }, 'BUDGET_EXCEEDED'],
]) integration(label, async t => {
  const run = await setup(t, options);
  await run.pulse();
  assert.equal(run.task().state, 'waiting_input');
  assert.equal(run.task().steps[0].output.code, code);
  assert.equal(run.calls.length, 0);
});

integration('unknown provider result remains reserved with no redispatch', async t => {
  const run = await setup(t, { timeout: true });
  await run.pulse();
  await run.pulse();
  assert.equal(run.task().state, 'needs_reconcile');
  assert.equal(run.calls.length, 1);
  assert.equal(run.costs()[0].state, 'unknown');
  assert.equal(run.costs()[0].reservedMinor, 1);
});

integration('rejected copies stay private and unprepared after bounded edits', async t => {
  const run = await setup(t, { reject: 'always' });
  await run.pulse();
  await run.pulse();
  assert.equal(run.calls.length, 8);
  assert.equal(run.task().steps.at(-1).output.code, 'ARTICLE_REVIEW_REQUIRED');
  assert.ok(!run.task().steps.at(-1).output.privateWork);
});

integration('changed source receipt cannot authorize writing', async t => {
  const run = await setup(t);
  await run.pulse();
  const path = join(run.dataDir, 'article-desk', 'review-' + run.task().id + '.json');
  const review = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...review, snapshotHash: 'f'.repeat(64) }));
  await run.pulse();
  assert.equal(run.task().steps.at(-1).output.code, 'PUBLIC_CLAIM_REQUIRED');
  assert.equal(run.calls.length, 2);
});

integration('changing the review text while retaining its identifiers is rejected', async t => {
  const run = await setup(t);
  await run.pulse();
  const path = join(run.dataDir, 'article-desk', 'review-' + run.task().id + '.json');
  const review = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...review, rationale: 'different' }));
  await run.pulse();
  assert.equal(run.task().steps.at(-1).output.code, 'PUBLIC_CLAIM_REQUIRED');
  assert.equal(run.calls.length, 2);
});

function streamClient(t, events, code = 0) {
  const executable = join(directory(t), 'test-client');
  const lines = events.map(e => typeof e === 'string' ? e : JSON.stringify(e)).join('\n');
  writeFileSync(executable, [
    '#!/bin/sh', 'cat >/dev/null', 'echo "private diagnostic" >&2', "cat <<'EVENTS'", lines, 'EVENTS', 'exit ' + code,
  ].join('\n'), { mode: 0o700 });
  return codexSubscription(executable);
}

const start = { type: 'thread.started', thread_id: randomUUID() };
const answer = { type: 'item.completed', item: { id: 'a', type: 'agent_message', text: '{"example":"private reply"}' } };
const end = { type: 'turn.completed', usage: { input_tokens: 15, output_tokens: 10 } };
const testInput = { model: profile.writer, prompt: 'private prompt', schema: { type: 'object' } };

test('a documented warning permits the same turn to complete, without recording raw messages', async t => {
  const warning = { type: 'item.completed', item: { type: 'error', severity: 'warning', message: 'private warning' } };
  const client = streamClient(t, [warning, start, { type: 'turn.started' }, answer, end]);
  const trace = {}, threads = [];
  const result = await client.generate({ ...testInput, trace, onThread: id => threads.push(id) });
  assert.deepEqual(threads, [start.thread_id]);
  assert.equal(result.text, answer.item.text);
  assert.deepEqual(result.usage, end.usage);
  assert.equal(trace.warnings, 1);
  assert.equal(trace.exitCode, 0);
  assert.doesNotMatch(JSON.stringify(trace), /private/u);
});

for (const [reason, events, code = 0] of [
  ['invalid_jsonl', [start, '{']],
  ['invalid_event', [start, start]],
  ['invalid_event', [start, { type: 'item.started', item: { type: 'command_execution' } }]],
  ['invalid_event', [start, answer, end, end]],
  ['item_error', [start, { type: 'item.completed', item: { type: 'error', message: 'private error' } }]],
  ['error', [start, { type: 'error', message: 'private error' }]],
  ['exit', [start, answer, end], 7],
]) test('preserve a restricted diagnostic on ' + reason + ' (' + events.length + ' events, ' +
  (events.at(-1).item?.type ?? events.at(-1).type ?? 'partial') + ')', async t => {
  const trace = {};
  await assert.rejects(streamClient(t, events, code).generate({ ...testInput, trace }));
  assert.equal(trace.failure, reason);
  assert.equal(trace.thread, start.thread_id);
  assert.doesNotMatch(JSON.stringify(trace), /private/u);
});

integration('a failed stream retains its original thread and never settles or redispatches from a diagnostic', async t => {
  const client = streamClient(t, [start, answer, { type: 'turn.failed', error: { message: 'private stream disconnected' } }]);
  const run = await setup(t, { client });
  await run.pulse();
  await run.pulse();
  const [cost] = run.costs();
  assert.equal(run.calls.length, 1);
  assert.equal(cost.state, 'unknown');
  assert.equal(run.task().state, 'needs_reconcile');
  const file = prefix => join(run.dataDir, 'article-desk', prefix + '-' + cost.requestKey + '.json');
  assert.equal(existsSync(file('call')), false);
  for (const prefix of ['thread', 'failure']) {
    const record = JSON.parse(readFileSync(file(prefix)));
    assert.equal(record.costId, cost.id);
    assert.equal(record.ledgerHash, cost.requestHash);
    assert.equal(hash([cost.reservedMinor, cost.currency, cost.provider, cost.requestKey, record.requestHash]), cost.requestHash);
    assert.equal(record.thread ?? record.trace.thread, start.thread_id);
    assert.doesNotMatch(JSON.stringify(record), /private/u);
    if (record.trace) {
      assert.equal(record.trace.errorCategory, 'transport');
      assert.equal(record.trace.failure, 'turn.failed');
      assert.equal(record.trace.messageHash, digest(answer.item.text));
    }
  }
});

integration('a completed message followed by a bad exit retains its digest but cannot authorize a source', async t => {
  const run = await setup(t, { client: streamClient(t, [start, answer, end], 7) });
  await run.pulse();
  await run.pulse();
  const [cost] = run.costs();
  const file = prefix => join(run.dataDir, 'article-desk', prefix + '-' + cost.requestKey + '.json');
  const evidence = JSON.parse(readFileSync(file('completion')));
  assert.equal(evidence.trace.messageHash, digest(answer.item.text));
  assert.equal(evidence.trace.output_tokens, end.usage.output_tokens);
  assert.equal(evidence.trace.thread, start.thread_id);
  assert.equal(JSON.parse(readFileSync(file('failure'))).trace.exitCode, 7);
  assert.doesNotMatch(JSON.stringify(evidence), /private/u);
  assert.equal(existsSync(file('call')), false);
  assert.equal(cost.state, 'unknown');
  assert.equal(run.calls.length, 1);
});

test('only a matching complete response survives a new client, without another model dispatch', async t => {
  const dir = directory(t);
  const step = { id: 'discover', epoch: 1 };
  let cost, sent = 0, checked = 0;
  const core = {
    listCosts: () => cost ? [cost] : [],
    reserveCost(input) {
      const requestHash = hash([1, 'CNY', input.provider, input.requestKey, input.requestHash]);
      if (cost && requestHash !== cost.requestHash) throw new Error('different request');
      return cost ??= { id: 'cost', requestKey: input.requestKey, requestHash };
    },
    markCostDispatched() {
      assert.ok(!cost.dispatchedAt);
      cost.dispatchedAt = 1;
      return { execute: true };
    },
    settleCost(input) { Object.assign(cost, input, { state: input.status }); },
  };
  const create = () => subscriptionCalls({ directory: dir, core, step, providerClient: {
    preflight() {
      if (++checked === 2) throw new Error('unreachable');
      return { plan: 'pro', creditsHash: 'unchanged' };
    },
    generate(input) { sent++; return streamClient(t, [start, answer, end]).generate(input); },
  } });
  const args = ['sources', profile.reviewer, 'judge', { criteria: ['a'] }, testInput.schema];
  await assert.rejects(create()(...args), { code: 'ORIGINAL_COST_RECONCILIATION_REQUIRED' });
  assert.equal(cost.state, 'unknown');
  const failed = JSON.parse(readFileSync(join(dir, 'allowance-failure-' + cost.requestKey + '.json')));
  assert.equal(failed.stage, 'allowance_read');
  assert.equal(failed.thread, start.thread_id);
  assert.equal(failed.ledgerHash, cost.requestHash);
  await assert.rejects(create()(...args.slice(0, 3), { criteria: ['b'] }, testInput.schema), { code: 'ORIGINAL_COST_RECONCILIATION_REQUIRED' });
  const path = join(dir, 'call-' + cost.requestKey + '.json');
  const original = readFileSync(path);
  const changed = JSON.parse(original);
  changed.result.text = 'changed';
  writeFileSync(path, JSON.stringify(changed));
  await assert.rejects(create()(...args), { code: 'ORIGINAL_COST_RECONCILIATION_REQUIRED' });
  writeFileSync(path, original);
  const recovered = await create()(...args);
  assert.equal(recovered.evidenceRef, failed.evidenceRef);
  assert.deepEqual(recovered.value, JSON.parse(answer.item.text));
  assert.equal(cost.state, 'settled');
  assert.deepEqual(await create()(...args), recovered);
  assert.equal(checked, 3);
  assert.equal(sent, 1);
});

async function localWritingCase(t) {
  const run = await setup(t, { timeout: true });
  await run.pulse();
  const { host } = run;
  const task = run.task(), [cost] = run.costs();
  const snapshot = JSON.parse(readFileSync(join(run.dataDir, 'article-desk', 'pages-' + task.id + '.json')));
  const grant = host.settings.manuscriptGrant = { taskId: task.id, taskKey: 'task-test', mandateId: task.mandateId,
    ownerId: host.ctx.actorId, originalCostId: cost.id, originalLedgerHash: cost.requestHash, snapshotHash: hash(snapshot),
    pendingReview: true, maxAdditionalMinor: 0, expiresAt: task.deadlineAt, write: true, review: true };
  let parentRequestHash;
  await assert.rejects(privateManuscript(host, 'write', {
    async preflight() { return { plan: 'pro', creditsHash: 'fixed' }; },
    async generate({ prompt, schema, model, onThread, trace }) {
      parentRequestHash = hash({ provider: 'codex-chatgpt-subscription', prompt, schema, model });
      trace.errorCategory = 'transport';
      trace.thread = randomUUID();
      onThread(trace.thread);
      throw new Error('transport');
    },
  }), { code: 'ORIGINAL_COST_RECONCILIATION_REQUIRED' });
  grant.local = { parentRequestHash, offlineOnly: true,
    write: { model: 'local/editor', weights: digest('editor') }, review: { model: 'local/reader', weights: digest('reader') } };
  return { run, host, grant, task, cost };
}

test('only matching digests may contain phone-like digit runs in revision plans', () => {
  const base = 'a'.repeat(22) + '13800138000' + 'f'.repeat(31);
  const reviewRef = base.replaceAll('f','c');
  const plan = { base, feedback: 'Clarify the scope.', sections: [{ instruction: 'Check this paragraph.' }] };
  checkRevisionPlan(plan, base);
  checkRevisionPlan({ ...plan, reviewRef }, base, reviewRef);
  for (const changed of [{ base: reviewRef }, { reviewRef: base }, { extra: 'ignored' }, { feedback: base },
    { sections: [{ instruction: reviewRef }] }, { sections: [{ omit: [base] }] }]) {
    assert.throws(() => checkRevisionPlan({ ...plan, reviewRef, ...changed }, base, reviewRef), { code: 'LOCAL_MANUSCRIPT_BLOCKED' });
  }
  assert.throws(() => checkRevisionPlan({ ...plan, base: 'short' }, 'short'));
  assert.throws(() => checkRevisionPlan({ ...plan, reviewRef }, base));
});

integration('owner can bind an offline reading copy to a failed writer without replaying either remote call', async t => {
  const { run, host, grant, task, cost } = await localWritingCase(t);
  const local = grant.local;
  const calls = [];
  const client = { async offline({ weights, prompt }) {
    calls.push(weights);
    const writing = weights === local.write.weights;
    if (!writing) assert.ok(prompt.includes('检查进度'));
    return { weights, runtime: 'test', usage: { input_tokens: 80, output_tokens: 20 },
      text: writing ? '检查进度 [1]。'.repeat(45) : '需要核对进度' };
  } };
  for (const change of [{ offlineOnly: false }, { review: local.write }, { parentRequestHash: 'different' }]) {
    grant.local = { ...local, ...change };
    await assert.rejects(privateManuscript(host, 'write', client), { code: 'LOCAL_MANUSCRIPT_BLOCKED' });
  }
  grant.local = local;
  await assert.rejects(privateManuscript(host, 'read', client));
  assert.equal(calls.length, 0);
  const results = await Promise.allSettled([privateManuscript(host, 'write', client), privateManuscript(host, 'write', client)]);
  const copy = results.find(r => r.status === 'fulfilled').value;
  assert.equal(copy.contentHash, digest(copy.body));
  assert.equal(copy.author.incrementalMinor, 0);
  assert.equal(copy.dataMode, 'real');
  assert.equal(copy.publishable, false);
  assert.deepEqual(await privateManuscript(host, 'read', client), copy);
  const checked = await privateManuscript(host, 'review', client);
  assert.equal(checked.review.snapshotHash, copy.contentHash);
  assert.equal(checked.review.advisoryOnly, true);
  assert.equal(checked.sourceStatus, 'unapproved');
  assert.deepEqual(await privateManuscript(host, 'review', client), checked);
  const revisions = local.revisions = [{ base: copy.contentHash, feedback: 'Explain what to check in more detail.',
    sections: [{ instruction: 'Explain the status to the owner.', format: 'paragraph', sources: [[1,1]] },
      { instruction: 'Provide a short instruction.', format: 'quote', sources: [] }] }];
  let batches = 0;
  const batch = { async offline({ weights, prompt }) {
    batches++;
    const sections = prompt.map((_, i) => ({ text: '检查时间线和状态。'.repeat(42) + i + batches, input_tokens: 23, output_tokens: 14 }));
    return { weights, runtime: 'test', usage: { input_tokens: sections.length * 23, output_tokens: sections.length * 14 },
      text: sections.map(row => row.text).join('\n\n'), sections };
  } };
  await assert.rejects(privateManuscript(host, 'revise', batch));
  grant.revise = true;
  revisions[0].base = 'changed';
  await assert.rejects(privateManuscript(host, 'revise', batch));
  revisions[0].base = copy.contentHash;
  const revised = await privateManuscript(host, 'revise', batch);
  assert.equal(revised.priorHash, copy.contentHash);
  assert.equal(revised.publishable, false);
  assert.equal(revised.contentHash, digest(revised.body));
  assert.deepEqual(await privateManuscript(host, 'read', batch), revised);
  const revisedReview = await privateManuscript(host, 'review', batch);
  assert.equal(revisedReview.review.snapshotHash, revised.contentHash);
  assert.equal(revisedReview.review.sections.length, 2);
  revisions.push({ base: revised.contentHash, feedback: 'Shorten the quote to one line.',
    sections: [{ keep: true }, { instruction: 'Use a one line quote.', format: 'quote', sources: [] }] });
  const finalCopy = await privateManuscript(host, 'revise', batch);
  assert.deepEqual(finalCopy.parts[0], revised.parts[0]);
  assert.equal(finalCopy.review, null);
  assert.equal(batches, 3);
  assert.deepEqual(await privateManuscript(host, 'read', batch), finalCopy);
  const proof = { base: finalCopy.contentHash, feedback: 'Remove the trailing identifier and clarify the instruction.',
    sections: [{ omit: ['01'] }, { instruction: 'Check the evidence location.', format: 'quote', sources: [] }] };
  local.proof = proof;
  await assert.rejects(privateManuscript(host, 'revise', batch));
  grant.proof = true;
  await assert.rejects(privateManuscript(host, 'revise', batch));
  delete local.proof;
  const audited = await privateManuscript(host, 'review', batch);
  local.proof = proof;
  proof.reviewRef = digest('not the original audit');
  await assert.rejects(privateManuscript(host, 'revise', batch));
  proof.reviewRef = audited.review.evidenceRef;
  proof.sections[0].omit = ['missing'];
  await assert.rejects(privateManuscript(host, 'revise', batch));
  proof.sections[0].omit = ['01'];
  const corrected = await privateManuscript(host, 'revise', batch);
  assert.equal(corrected.version, 3);
  assert.equal(corrected.reviewRef, audited.review.evidenceRef);
  assert.equal(corrected.parts[0].content, finalCopy.parts[0].content.slice(0,-2));
  assert.deepEqual(await privateManuscript(host, 'read', batch), corrected);
  const advice = await privateManuscript(host, 'review', batch);
  assert.equal(advice.review.snapshotHash, corrected.contentHash);
  assert.equal(advice.publishable, false);
  assert.equal(batches, 6);
  assert.deepEqual(run.task(), task);
  assert.deepEqual(run.costs(), [cost]);
  grant.local.write.weights = digest('substitute');
  await assert.rejects(privateManuscript(host, 'read', client));
  assert.deepEqual(calls, [digest('editor'),digest('reader')]);
});

integration('a failed offline invocation is never relaunched by retry or read', async t => {
  const { host, run, cost } = await localWritingCase(t);
  let count = 0;
  const client = { offline() { count++; throw Object.assign(new Error('timeout'), { code: 'LOCAL_MODEL_TIMEOUT' }); } };
  await assert.rejects(privateManuscript(host, 'write', client), { code: 'LOCAL_MODEL_TIMEOUT' });
  for (const action of ['read','write','review']) await assert.rejects(privateManuscript(host, action, client));
  assert.equal(count, 1);
  assert.deepEqual(run.costs(), [cost]);
});
