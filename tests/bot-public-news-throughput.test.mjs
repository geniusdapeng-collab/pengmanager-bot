import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createBotCore } from '../src/bot/core.mjs';
import { createDaemon } from '../src/bot/daemon.mjs';
import { digest, openIntentJournal, privateDirectory } from '../src/bot/files.mjs';
import { createBotHost, createBotTextModel } from '../src/bot/host.mjs';
import { createMeter } from '../src/bot/meter.mjs';
import { createNewsSubmission } from '../src/bot/news-submission.mjs';
import { loadSettings } from '../src/bot/settings.mjs';

const owner = { role: 'owner', actorId: 'owner', workspaceId: 'test', projectId: 'news-throughput' };
const system = { ...owner, role: 'system', actorId: 'scheduler' };
const worker = { ...owner, role: 'worker', actorId: 'worker' };
const origin = 'https://edition.example.test';
const endpoint = 'https://model.example.test';
const start = Date.parse('2026-12-01T10:00:00+08:00');
const publicObjective = '每天写一篇 AI 智能体的最新资讯，配图后发布到官网。';
const privateObjective = '每天写一份 AI 智能体的最新资讯简报，仅供内部查看。';
const request = { scene: 'content.research.plan', messages: [{ role: 'user', content: 'Complete bounded fixture.' }] };

function runtime(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'pm-news-throughput-'));
  let at = start;
  const clock = () => at;
  const site = createNewsSubmission({ directory: join(directory, 'site'), origin, clock });
  const journal = openIntentJournal(privateDirectory(join(directory, 'journal')), { primaryDirectory: directory, requireSeparateVolume: false });
  const core = createBotCore({ mode: 'real', clock, journal, dbPath: join(directory, 'bot.sqlite'),
    publicNewsSite: { origin, fingerprint: id => site.describe(id).fingerprint } });
  t.after(() => { core.close(); rmSync(directory, { recursive: true, force: true }); });
  function issue(requestId, { objective = publicObjective, bind = true, forged = false } = {}) {
    const result = core.createQuickTask({ objective, requestId: 'issue-' + requestId, timeZone: 'Asia/Shanghai' }, owner);
    if (bind) {
      const fingerprint = forged ? '2'.repeat(64) : site.describe(result.mandateId, true).fingerprint;
      core.configureNewsSite(result.mandateId, { origin, expectedRevision: 1, idempotencyKey: 'bind-' + requestId },
        { origin, fingerprint, reviewLimitMinor: 20 }, owner);
    }
    return result;
  }
  function buildMeter(fetchImpl, taskQuota) {
    return createMeter({ core, dataDir: directory, mode: 'real', endpoint, fetchImpl, taskQuota,
      pricing: { currency: 'CNY', reference: 'fixture', inputPerMillion: 1, cacheHitPerMillion: 1, outputPerMillion: 1 } });
  }
  return { directory, core, issue, buildMeter, setTime(value) { at = value; } };
}

function response(wire, id) {
  const body = JSON.parse(wire);
  return Response.json({ id, model: body.model, choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
    usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } });
}

async function bounded(result) {
  const stop = new AbortController();
  try {
    return await Promise.race([result, delay(5000, undefined, { signal: stop.signal }).then(() => assert.fail('Expected concurrent model dispatch.'))]);
  } finally {
    stop.abort();
  }
}

test('two public model transports overlap and the ordinary private task settles before either public response', async t => {
  const { core, issue, buildMeter, setTime } = runtime(t);
  const first = issue('public-first');
  const second = issue('public-second');
  const third = issue('public-third');
  const ordinary = issue('private-ordinary', { objective: privateObjective, bind: false });
  setTime(start + 20 * 3600000);
  const next = core.runToday(first.mandateId, { idempotencyKey: 'same-mandate-next' }, owner);
  const releasePublic = Promise.withResolvers();
  const publicEntered = Promise.withResolvers();
  const ordinarySettled = Promise.withResolvers();
  const slots = new Map();
  const sends = [];
  let activePublic = 0;
  let peakPublic = 0;
  const meter = buildMeter(async (url, { body }) => {
    assert.equal(url, model.chatEndpoint);
    const slot = meter.publicNewsSlot();
    const id = 'fixture-response-' + sends.length;
    sends.push({ id, slot, wire: digest(body) });
    if (slot !== undefined) {
      activePublic++;
      peakPublic = Math.max(peakPublic, activePublic);
      if (activePublic === 2) publicEntered.resolve();
      try { await releasePublic.promise; }
      finally { activePublic--; }
    }
    return response(body, id);
  });
  const model = createBotTextModel({ apiKey: 'fixture-only', modelEndpoint: endpoint, meter, publicNewsWorkers: 2 });
  const disabledModel = createBotTextModel({ apiKey: 'fixture-only', modelEndpoint: endpoint, meter });
  assert.equal(typeof disabledModel.health, 'function');
  assert.equal(disabledModel.chatEndpoint, endpoint + '/chat/completions');
  assert.equal(model.chatEndpoint, disabledModel.chatEndpoint);
  const daemon = createDaemon({ core, operations: { mode: 'real' }, sources: { poll() {} }, ctx: system, meter, publicNewsWorkers: 2,
    notify() {}, logger: { error(...error) { assert.fail(error.join(' ')); } },
    async runStep(ledger, _operations, step, actor) {
      const slot = meter.publicNewsSlot();
      slots.set(step.taskId, slot);
      const firstResponse = slot === undefined ? await model.completeTask(request) : await (await model.prepareTask(request)).execute();
      // Legacy review recovery matches the original endpoint and wire hash before replay.
      const prepared = await model.prepareTask(request);
      assert.equal(prepared.wireSha256, firstResponse.wireSha256);
      assert.equal((await prepared.execute()).responseId, firstResponse.responseId);
      ledger.report({ id: step.id, epoch: step.epoch, status: 'waiting_input', output: { code: 'FIXTURE_COMPLETE' } }, actor);
      if (slot === undefined) ordinarySettled.resolve();
    } });
  const pass = daemon.drainOnce();
  try {
    await bounded(Promise.all([publicEntered.promise, ordinarySettled.promise]));
    assert.equal(activePublic, 2);
    assert.equal(peakPublic, 2);
    assert.equal(slots.get(ordinary.taskId), undefined);
    assert.deepEqual(new Set([slots.get(first.taskId), slots.get(second.taskId)]), new Set([0, 1]));
    assert.equal(slots.has(third.taskId), false);
    assert.equal(core.claim({ kinds: ['discover'], taskId: next.id, newsLane: 'public' }, worker), null);
    assert.equal(core.getTask(ordinary.taskId, owner).state, 'waiting_input');
    assert.deepEqual(core.listCosts(owner).map(cost => [cost.taskId, cost.state]).sort(),
      [[first.taskId, 'dispatched'], [second.taskId, 'dispatched'], [ordinary.taskId, 'settled']].sort());
  } finally {
    releasePublic.resolve();
    await pass;
    await daemon.stop();
  }
  assert.equal(sends.length, 3);
  assert.equal(new Set(sends.map(send => send.wire)).size, 1);
  const costs = core.listCosts(owner);
  assert.equal(new Set(costs.map(cost => cost.requestKey)).size, 3);
  assert.deepEqual(costs.map(cost => [cost.state, cost.actualMinor]), Array(3).fill(['settled', 1]));
  for (const cost of costs) {
    const dispatches = core.listEvents(cost.taskId, {}, owner).filter(event => event.type === 'cost.dispatch_recorded');
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].data.costId, cost.id);
    assert.equal(dispatches[0].data.publicNewsSlot, slots.get(cost.taskId));
    assert.equal(cost.publicNewsSlot, slots.get(cost.taskId));
  }
});

test('public leases exclude private, unknown or unbound destinations and recheck the grant before metering', async t => {
  const { core, issue, buildMeter } = runtime(t);
  const privateTask = issue('internal', { objective: privateObjective, bind: false });
  const forged = issue('wrong-fingerprint', { forged: true });
  const unbound = issue('no-site', { bind: false });
  const approved = issue('approved');
  const claim = (taskId, newsLane) => core.claim({ kinds: ['discover'], taskId, newsLane }, worker);
  for (const { taskId } of [privateTask, forged, unbound]) {
    assert.equal(claim(taskId, 'public'), null);
    assert.equal(claim(taskId, 'ordinary')?.taskId, taskId);
  }
  assert.equal(claim(approved.taskId, 'ordinary'), null);
  const active = claim(approved.taskId, 'public');
  assert.equal(active.taskId, approved.taskId);
  core.configureNewsSite(approved.mandateId, { origin: null, expectedRevision: 2, idempotencyKey: 'remove-site-grant' }, null, owner);
  const meter = buildMeter(() => assert.fail('An unbound job must not dispatch from a public slot.'));
  const model = createBotTextModel({ apiKey: 'fixture-only', modelEndpoint: endpoint, meter, publicNewsWorkers: 2 });
  await assert.rejects(meter.run(active, worker, () => model.completeTask(request), 0), {
    code: 'NEWS_SITE_SCOPE_CHANGED', unknown: false,
    attempts: [{ attempt: 1, code: 'NEWS_SITE_SCOPE_CHANGED', dispatched: false, unknown: false, retryable: false }],
  });
  await assert.rejects(meter.run(active, worker, async () => model.completeTask(request), 2), /outside the configured range/u);
  assert.deepEqual(core.listCosts(owner), []);
});

test('two public slots still compete atomically under one existing task-provider quota', async t => {
  const { core, issue, buildMeter } = runtime(t);
  const first = issue('quota-first');
  const second = issue('quota-second');
  const lease = issue => core.claim({ kinds: ['discover'], taskId: issue.taskId, newsLane: 'public' }, worker);
  const firstLease = lease(first);
  const secondLease = lease(second);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let attempts = 0;
  const meter = buildMeter(async (_url, { body }) => {
    attempts++;
    entered.resolve();
    await release.promise;
    return response(body, 'shared-quota-response');
  }, { taskIds: [first.taskId, second.taskId], maxCalls: 1, maxTotalTokens: 8000, maxOutputTokens: 5000 });
  const model = createBotTextModel({ apiKey: 'fixture-only', modelEndpoint: endpoint, meter, publicNewsWorkers: 2 });
  const firstCall = meter.run(firstLease, worker, () => model.completeTask(request), 0);
  try {
    await bounded(entered.promise);
    await assert.rejects(meter.run(secondLease, worker, () => model.completeTask(request), 1), {
      code: 'BUDGET_EXCEEDED', unknown: false,
    });
    assert.equal(attempts, 1);
    assert.deepEqual(core.listCosts(owner).map(cost => [cost.taskId, cost.state]), [[first.taskId, 'dispatched']]);
  } finally {
    release.resolve();
    await firstCall;
  }
  await assert.rejects(meter.run(secondLease, worker, () => model.completeTask(request), 1), { code: 'BUDGET_EXCEEDED', unknown: false });
  assert.equal(attempts, 1);
  assert.deepEqual(core.listCosts(owner).map(cost => [cost.taskId, cost.state]), [[first.taskId, 'settled']]);
});

test('owner settings default to off, accept only integer bounds, and require a real site before host startup', async t => {
  const { directory } = runtime(t);
  const config = join(directory, 'bot.json');
  const env = { BOT_CONFIG: config, BOT_DATA_DIR: directory };
  const settings = (publicNewsWorkers, mode = 'real') => {
    writeFileSync(config, JSON.stringify({ mode, publicNewsWorkers, ...(mode === 'real' ? { origin } : {}) }), { mode: 0o600 });
    return loadSettings(env);
  };
  assert.equal(settings(undefined).publicNewsWorkers, 0);
  for (const value of [0, 1, 2, 4]) assert.equal(settings(value).publicNewsWorkers, value);
  for (const value of [-1, 5, 1.5, '2', null, true]) assert.throws(() => settings(value), /publicNewsWorkers must be an integer/u);
  assert.throws(() => settings(2, 'fixture'), /publicNewsWorkers requires real mode/u);
  await assert.rejects(createBotHost({ env, settings: settings(2) }), /requires a configured real news site/u);
});
