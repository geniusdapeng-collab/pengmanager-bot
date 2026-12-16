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
import { checkAllowance } from '../src/bot/subscription.mjs';
import { digest } from '../src/bot/files.mjs';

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
    async generate({ prompt, model }) {
      calls.push(model);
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
  return { pulse, calls, dataDir, task: () => core.getTask(task.id, ctx), costs: () => core.listCosts(ctx, mandate.id) };
}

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
