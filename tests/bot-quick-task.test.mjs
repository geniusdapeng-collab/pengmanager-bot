import assert from 'node:assert/strict';
import test from 'node:test';
import { createBotCore } from '../src/bot/core.mjs';
import { WEEK } from '../src/bot/core-store.mjs';
import { runBotStep, createBotOperations } from '../src/bot/operations.mjs';
import { quickTaskClaims } from '../src/bot/quick-task.mjs';

const owner = { role: 'owner', actorId: 'alice', workspaceId: 'team', projectId: 'fixture' };
const worker = { ...owner, role: 'worker', actorId: 'discoverer' };
const system = { ...owner, role: 'system' };
const start = Date.parse('2026-11-28T10:12:34.567Z');
const input = { objective: '帮我写一篇给第一次采购的店主看的短文', requestId: 'purchase-1' };

test('one owner submission queues work immediately and grants one non-renewing seven-day budget', t => {
  let at = start;
  const core = createBotCore({ clock: () => at });
  t.after(core.close);
  const receipt = core.createQuickTask(input, owner, () => ['approved-one']);
  const { taskId, mandateId } = receipt;
  const mandate = core.getMandate(mandateId, owner);
  const task = core.getTask(taskId, owner);
  assert.equal(mandate.workMode, 'draft_only');
  assert.deepEqual(mandate.budget, { currency: 'CNY', limitMinor: 1000, windowMs: WEEK });
  assert.equal(mandate.expiresAt, start + WEEK);
  assert.equal(mandate.nextRunAt, null);
  assert.deepEqual(mandate.allowedActions, []);
  assert.deepEqual(mandate.optionalTargets, []);
  assert.deepEqual(mandate.trustScope, { claimIds: ['approved-one'], sources: [] });
  assert.equal(task.state, 'queued');
  assert.equal(task.deadlineAt, mandate.expiresAt);
  assert.equal(task.input.opportunity.title, input.objective);
  assert.deepEqual(task.steps.map(s => [s.kind, s.state, s.dueAt]), [['discover', 'queued', start]]);
  assert.equal(core.listCosts(owner).length, 0);
  const step = core.claim({ taskId, kinds: ['discover'] }, worker);
  const cost = core.reserveCost({ id: step.id, epoch: step.epoch, requestKey: 'original-reservation', currency: 'CNY', reservedMinor: 200 }, worker);
  core.markCostDispatched({ costId: cost.id, id: step.id, epoch: step.epoch }, worker);
  core.settleCost({ costId: cost.id, status: 'settled', actualMinor: 200, providerRef: 'fixture-usage', evidenceRef: 'fixture-receipt' }, worker);
  at += 3 * 86_400_000;
  assert.equal(core.getBudget(mandateId, owner).availableMinor, 800);
  const resumed = core.claim({ taskId, kinds: ['discover'] }, worker);
  assert.throws(() => core.reserveCost({ id: resumed.id, epoch: resumed.epoch, requestKey: 'over-the-ceiling',
    currency: 'CNY', reservedMinor: 801 }, worker), { code: 'BUDGET_EXCEEDED' });
  at = start + WEEK;
  core.tick(system);
  assert.equal(core.getTask(taskId, owner).state, 'expired');
  assert.equal(core.getMandate(mandateId, owner).state, 'expired');
  assert.deepEqual(core.createQuickTask(input, owner, () => assert.fail('recalculated authorization')), receipt);
  assert.equal(core.listTasks(owner).length, 1);
  assert.throws(() => core.createQuickTask({ ...input, objective: 'different assignment' }, owner), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('an interrupted journal append rolls back the local pair; retry reuses the original evidence and deadline', t => {
  const entries = new Map();
  let at = start;
  let interrupt = true;
  const journal = {
    get: ({ key }) => entries.get(key),
    list: () => [...entries.values()],
    append(entry) {
      if (interrupt && entry.kind === 'task') throw Error('fixture connection closed');
      entries.set(entry.key, entry);
      return entry;
    },
  };
  const core = createBotCore({ clock: () => at, mode: 'real', journal });
  t.after(core.close);
  assert.throws(() => core.createQuickTask(input, owner, () => ['first-fact']), { code: 'JOURNAL_UNAVAILABLE' });
  assert.equal(core.listMandates(owner).length, 0);
  assert.equal(core.listTasks(owner).length, 0);
  assert.equal(entries.size, 1);
  at += 86400000;
  interrupt = false;
  assert.throws(() => core.createQuickTask({ ...input, objective: 'swapped objective' }, owner), { code: 'JOURNAL_CONFLICT' });
  const receipt = core.createQuickTask(input, owner, () => assert.fail('rebound claims'));
  assert.equal(core.getTask(receipt.taskId, owner).deadlineAt, start + WEEK);
  assert.deepEqual(core.getMandate(receipt.mandateId, owner).trustScope.claimIds, ['first-fact']);
  assert.equal(entries.size, 2);
  const restored = createBotCore({ clock: () => at, mode: 'real', journal, recoveryMode: true });
  t.after(restored.close);
  restored.restoreJournal({ writerFenced: true }, system);
  restored.completeRecovery({ writerFenced: true }, system);
  assert.deepEqual(restored.createQuickTask(input, owner, () => assert.fail('resigned after restore')), receipt);
  assert.equal(restored.listTasks(owner).length, 1);
});

test('only the requested registered repository, version, exact URL or claim can supply public facts', () => {
  const feeds = new Map([['release', { format: 'github-releases', repositoryPath: '/acme/example-app' }]]);
  const base = 'https://github.com/acme/example-app/releases/tag/';
  const facts = [base + 'v1.1', base + 'v2.1', 'https://github.com/other/example-app/releases/tag/v1.1', 'https://docs.example.org/help']
    .map((url, i) => ({ id: 'C-' + i, source: {url}, text: 'Release note number ' + i }));
  const match = objective => quickTaskClaims(objective, facts, feeds);
  assert.deepEqual(match('核对 Example-App v1.1 的公告'), ['C-0']);
  assert.deepEqual(match('核对 Example-App 的公告'), ['C-0', 'C-1']);
  assert.deepEqual(match('核对 ' + base + 'v1.1。'), ['C-0']);
  assert.deepEqual(match('核对 ' + base + 'v3.1。'), []);
  assert.deepEqual(match('核对 C-3，给我出处'), ['C-3']);
  assert.deepEqual(match('帮我核对门店成本'), []);
  assert.deepEqual(match('核对 C-999 和 Example-App'), []);
});

test('private drafting with missing material asks for input; the research path returns its actual evidence', async t => {
  const core = createBotCore({ clock: () => start });
  t.after(core.close);
  const approved = { claimId: 'C-review', state: 'approved', expiresAt: null, sourceUrl: 'https://example.org/report' };
  const operations = createBotOperations({ mode: 'fixture', native: { mode: 'fixture',
    resolveClaims: ids => ids.includes(approved.claimId) ? [approved] : [] } });
  async function run(objective, requestId, claims) {
    const {taskId, mandateId} = core.createQuickTask({objective, requestId}, owner, () => claims);
    await runBotStep(core, operations, core.claim({taskId, kinds: ['discover']}, worker), worker);
    assert.equal(core.outcomes(mandateId, owner).effects.length, 0);
    return core.getTask(taskId, owner);
  }
  const pending = await run('帮我核对 Guetzli 的官方更新，给团队一份摘要', 'team-summary', []);
  assert.equal(pending.state, 'waiting_input');
  assert.equal(pending.steps[0].output.code, 'PUBLIC_CLAIM_REQUIRED');
  assert.equal(pending.steps[0].output.privateWork.kind, 'draft');
  const research = await run('核对 C-review，给我事实和出处。无需写稿。', 'only-research', ['C-review']);
  assert.equal(research.state, 'succeeded');
  assert.deepEqual(research.steps[0].output.privateWork.claims, [approved]);
  const gap = await run('研究陌生行业的事实和出处。', 'research-gap', []);
  assert.equal(gap.state, 'waiting_input');
  assert.equal(gap.steps[0].output.code, 'PUBLIC_CLAIM_REQUIRED');
  assert.equal(gap.steps[0].output.privateWork.state, 'evidence_gap');
  assert.equal(core.listCosts(owner).length, 0);
});

test('分别写 routes to daily news while an explicit 别写 keeps research-only scope', async t => {
  const core = createBotCore({ clock: () => start });
  t.after(core.close);
  let sourceReads = 0;
  const operations = createBotOperations({ mode: 'fixture', native: { mode: 'fixture', resolveClaims: () => [] },
    async readNewsFacts() { sourceReads++; return []; } });
  const writing = '每天写一篇 AI BOT 最新资讯，分别写清改了什么和怎么验证';
  const cases = [
    [writing + '，配图后自动发布到官网。', 'standard', ['daily-news-brief', 'requested-publication']],
    [writing + '，仅供内部。', 'draft_only', ['daily-news-brief']],
    [writing + '。别写稿，只给我事实和出处。', 'research_only', []],
    [writing + '。这部分别写进任何稿件。', 'research_only', []],
  ];
  for (const [index, [objective, workMode, goals]] of cases.entries()) {
    const { taskId, mandateId } = core.createQuickTask({ objective, requestId: 'chinese-news-' + index }, owner);
    const mandate = core.getMandate(mandateId, owner);
    const task = core.getTask(taskId, owner);
    assert.equal(mandate.workMode ?? 'standard', workMode);
    assert.deepEqual(task.requiredOutcomes.map(goal => goal.id), goals);
    const step = await runBotStep(core, operations, core.claim({ taskId }, worker), worker);
    assert.equal(step.output.code, goals.length ? 'NEWS_SOURCE_MATERIAL_PENDING' : 'PUBLIC_CLAIM_REQUIRED');
  }
  assert.equal(sourceReads, 2);
  assert.deepEqual(core.listCosts(owner), []);
});

test('input limits and owner/project boundaries apply before any write', t => {
  const core = createBotCore({ clock: () => start });
  t.after(core.close);
  for (const patch of [{objective: '   '}, {objective: 'a'.repeat(1601)}, {objective: false},
    {allowedActions: ['publish']}, {budget: {limitMinor: 999999}}, {requestId: 'short'}]) {
    assert.throws(() => core.createQuickTask({...input, ...patch}, owner), {status: 422});
  }
  assert.throws(() => core.createQuickTask({...input, idempotencyKey: 'changed-key'}, owner), {status: 409});
  assert.throws(() => core.createQuickTask(input, worker), {status: 403});
  assert.equal(core.listTasks(owner).length, 0);
  const {taskId} = core.createQuickTask({...input, objective: '核对\n<项目> 🚀 ' + '字'.repeat(1588)}, owner);
  assert.match(core.getTask(taskId, owner).title, /^核对 <项目> 🚀 字/u);
  const elsewhere = {...owner, projectId: 'other'};
  assert.throws(() => core.getTask(taskId, elsewhere), {status: 404});
  assert.notEqual(core.createQuickTask(input, elsewhere).taskId, taskId);
});
