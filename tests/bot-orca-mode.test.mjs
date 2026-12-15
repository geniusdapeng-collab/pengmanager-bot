import assert from 'node:assert/strict';
import test from 'node:test';
import { createBotCore } from '../src/bot/core.mjs';
import { ORCA_ROLE_VERSION } from '../src/bot/orca-mode.mjs';

const owner = { workspaceId: 'workspace', projectId: 'project', actorId: 'owner', role: 'owner' };
const at = Date.parse('2026-12-15T00:00:00Z');

function fresh(t) {
  const core = createBotCore({ clock: () => at });
  t.after(core.close);
  return core;
}

test('a progress question is read-only and leaves the task list unchanged', t => {
  const core = fresh(t);
  const created = core.createQuickTask({ objective: '帮我写一篇给第一次采购的店主看的采购短文', requestId: 'quick-status-1' }, owner, () => []);
  const before = { tasks: core.listTasks(owner).length, mandates: core.listMandates(owner).length };
  const message = core.createOrcaMessage({ text: '上周那篇采购短文写到哪了？不要新建任务', target: 'main', idempotencyKey: 'message-status-1' }, owner, () => []);
  assert.equal(message.intent, 'status');
  assert.equal(message.newTasks, 0);
  assert.equal(message.tasks.length, 1);
  assert.equal(message.tasks[0].id, created.taskId);
  assert.equal(message.tasks[0].evidenceNote, null);
  assert.match(message.reply, /未创建新任务/u);
  assert.equal(core.listTasks(owner).length, before.tasks);
  assert.equal(core.listMandates(owner).length, before.mandates);
});

test('ordinary discussion remains discussion and does not start work', t => {
  const core = fresh(t);
  const message = core.createOrcaMessage({ text: '这个栏目接下来可以怎么做比较好？', target: 'main', idempotencyKey: 'message-discuss-1' }, owner, () => []);
  assert.equal(message.intent, 'discussion');
  assert.equal(message.newTasks, 0);
  assert.equal(core.listTasks(owner).length, 0);
  assert.equal(core.listMandates(owner).length, 0);
  assert.match(message.reply, /未创建任务/u);
});

test('an editor plan stays a draft until the owner confirms it, and a retry cannot create a second task', t => {
  const core = fresh(t);
  const message = core.createOrcaMessage({ text: '给店里写一篇采购短文', target: 'editor', idempotencyKey: 'message-plan-1', timeZone: 'Asia/Shanghai' }, owner, () => []);
  assert.equal(message.intent, 'plan');
  assert.equal(message.plan.state, 'draft');
  assert.equal(message.plan.executionRole, 'editor');
  assert.equal(message.plan.workMode, 'draft_only');
  assert.equal(message.plan.budget.limitMinor, 1000);
  assert.equal(message.plan.budget.currency, 'CNY');
  assert.equal(message.newTasks, 0);
  assert.equal(core.listTasks(owner).length, 0);
  assert.equal(core.listMandates(owner).length, 0);

  const committed = core.commitOrcaPlan(message.plan.id, { expectedRevision: message.plan.version }, owner);
  assert.equal(committed.plan.state, 'committed');
  assert.equal(committed.plan.version, message.plan.version + 1);
  assert.equal(core.listTasks(owner).length, 1);
  assert.equal(core.getMandate(committed.mandateId, owner).workMode, 'draft_only');
  assert.equal(core.getTask(committed.taskId, owner).state, 'queued');

  const again = core.commitOrcaPlan(message.plan.id, { expectedRevision: message.plan.version }, owner);
  assert.equal(again.taskId, committed.taskId);
  assert.equal(again.mandateId, committed.mandateId);
  assert.equal(core.listTasks(owner).length, 1);
  assert.equal(core.listMandates(owner).length, 1);
});

test('the main Bot can list a plan, but only an editor plan is commit-able', t => {
  const core = fresh(t);
  const message = core.createOrcaMessage({ text: '写一篇解释采购决策的短文', target: 'main', mode: 'plan', idempotencyKey: 'message-plan-main-1' }, owner, () => []);
  assert.equal(message.intent, 'plan');
  assert.equal(message.plan.target, 'main');
  assert.equal(message.plan.executionRole, 'editor');
  assert.equal(message.plan.canCommit, true);
  assert.equal(core.listTasks(owner).length, 0);
  const committed = core.commitOrcaPlan(message.plan.id, { expectedRevision: 1 }, owner);
  assert.equal(committed.plan.state, 'committed');
  assert.equal(core.listTasks(owner).length, 1);
});

test('permission circles reject plans from video and outward roles and reject public scope at the entry', t => {
  const core = fresh(t);
  for (const target of ['video', 'growth']) {
    assert.throws(() => core.createOrcaMessage({ text: '写一篇短文', target, mode: 'plan', idempotencyKey: `permission-${target}-1` }, owner, () => []),
      { code: 'ORCA_PERMISSION_DENIED', status: 403 });
  }
  assert.throws(() => core.createOrcaMessage({ text: '写一篇并发布到官网', target: 'editor', idempotencyKey: 'public-scope-1' }, owner, () => []),
    { code: 'ORCA_PLAN_SCOPE_DENIED', status: 403 });
  assert.equal(core.listTasks(owner).length, 0);
  assert.equal(core.listMandates(owner).length, 0);
});

test('video requests return a read-only preflight and never launch or create a task', t => {
  const core = fresh(t);
  const ready = core.createOrcaMessage({ text: '把这篇文章做成45秒视频，先别发布', target: 'video', idempotencyKey: 'video-ready-1' }, owner, () => []);
  assert.equal(ready.intent, 'video_preflight');
  assert.equal(ready.videoPreflight.state, 'ready');
  assert.equal(ready.videoPreflight.requestedDurationSec, 45);
  assert.equal(ready.videoPreflight.launched, false);
  assert.equal(ready.videoPreflight.productionAuthorized, false);
  assert.equal(ready.videoPreflight.complete, false);
  assert.equal(ready.newTasks, 0);
  assert.equal(ready.plan, undefined);
  assert.equal(core.listTasks(owner).length, 0);
  assert.equal(core.listMandates(owner).length, 0);

  const missing = core.createOrcaMessage({ text: '把这篇做成视频，先别发布', target: 'main', idempotencyKey: 'video-missing-1' }, owner, () => []);
  assert.equal(missing.intent, 'video_preflight');
  assert.equal(missing.videoPreflight.state, 'needs_input');
  assert.equal(missing.videoPreflight.code, 'STANDARD_VIDEO_DURATION_REQUIRED');
  assert.equal(core.listTasks(owner).length, 0);
});

test('message idempotency is exact and the conversation home reflects the current plan state', t => {
  const core = fresh(t);
  const input = { text: '写一篇采购短文', target: 'editor', idempotencyKey: 'message-idempotent-1' };
  const first = core.createOrcaMessage(input, owner, () => []);
  const second = core.createOrcaMessage(input, owner, () => []);
  assert.equal(second.id, first.id);
  assert.equal(second.plan.id, first.plan.id);
  assert.throws(() => core.createOrcaMessage({ ...input, text: '换个目标' }, owner, () => []), { code: 'IDEMPOTENCY_CONFLICT' });

  const committed = core.commitOrcaPlan(first.plan.id, { expectedRevision: first.plan.version }, owner);
  const home = core.orcaHome(owner);
  assert.equal(home.roleVersion, ORCA_ROLE_VERSION);
  assert.deepEqual(home.roles.map(role => role.id), ['main', 'editor', 'video', 'growth']);
  const stored = home.messages.find(message => message.id === first.id);
  assert.equal(stored.plan.state, 'committed');
  assert.equal(stored.plan.taskId, committed.taskId);
  assert.match(stored.reply, /计划已确认/u);
  assert.equal(home.plans.find(plan => plan.id === first.plan.id).taskId, committed.taskId);
  assert.equal(home.sections.waiting.length, 1);
  assert.equal(home.counts.waiting, 1);
});

test('message scope cannot be widened with role fields and another project cannot confirm a plan', t => {
  const core = fresh(t);
  assert.throws(() => core.createOrcaMessage({ text: '写一篇短文', target: 'editor', role: 'owner', idempotencyKey: 'scope-role-1' }, owner, () => []),
    { code: 'ORCA_MESSAGE_INPUT_SCOPE', status: 422 });
  const message = core.createOrcaMessage({ text: '写一篇短文', target: 'editor', idempotencyKey: 'scope-plan-1' }, owner, () => []);
  const stranger = { ...owner, projectId: 'other-project', actorId: 'other-owner' };
  assert.throws(() => core.commitOrcaPlan(message.plan.id, { expectedRevision: 1 }, stranger), { code: 'ORCA_PLAN_NOT_FOUND', status: 404 });
  assert.equal(core.listTasks(owner).length, 0);
});
