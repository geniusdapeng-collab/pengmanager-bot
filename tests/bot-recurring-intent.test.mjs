import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hashText } from '../src/domain/hash.mjs';
import { createBotCore } from '../src/bot/core.mjs';
import { createBotOperations, runBotStep } from '../src/bot/operations.mjs';
import { DAY, WEEK } from '../src/bot/core-store.mjs';

const owner = { role: 'owner', actorId: 'owner', workspaceId: 'workspace', projectId: 'project' };
const worker = { ...owner, role: 'worker', actorId: 'worker' };
const system = { ...owner, role: 'system', actorId: 'scheduler' };
const objective = '根据业界最新的 AI BOT 资讯，撰写文章，每天撰写一篇，配好图文后发布';
const start = Date.parse('2026-11-28T17:12:06+08:00');

test('one-box daily work has a durable schedule, a private deliverable and a separate publication obligation', t => {
  let at = start;
  const core = createBotCore({ clock: () => at });
  t.after(core.close);
  const {mandateId, taskId} = core.createQuickTask({ objective, requestId: 'daily-news-request' }, owner);
  const m = core.getMandate(mandateId, owner);
  assert.equal(m.schedule.intervalMs, DAY);
  assert.equal(m.nextRunAt, start + DAY);
  assert.equal(m.expiresAt, start + WEEK);
  assert.equal(m.budget.limitMinor, 1000);
  assert.deepEqual(m.allowedActions, []);
  assert.deepEqual(core.getTask(taskId, owner).requiredOutcomes.map(x => x.id), ['daily-news-brief', 'requested-publication']);
  assert.equal(core.tick(system).tasks.length, 0);
  at += DAY;
  const [second] = core.tick(system).tasks;
  assert.equal(second.mandateId, mandateId);
  assert.deepEqual(second.requiredOutcomes, core.getTask(taskId, owner).requiredOutcomes);
  assert.equal(core.tick(system).tasks.length, 0);
});

test('a legacy daily mandate reuses its scheduled occurrence for early work, including multiple competing owner requests', async t => {
  let at = start;
  const core = createBotCore({ clock: () => at });
  t.after(core.close);
  const m = core.createMandate({ objective, schedule:{ intervalMs:DAY }, timeZone:'Asia/Shanghai',
    expiresAt:start + WEEK, idempotencyKey:'legacy-recurring-news' }, owner);
  const [first] = core.tick(system).tasks;
  at += 20 * 3600000;
  const run = key => core.runToday(m.id, {idempotencyKey:key}, owner);
  const early = run('current-day-early');
  assert.notEqual(early.id, first.id);
  assert.equal(first.deadlineAt, start + DAY);
  assert.equal(early.deadlineAt, start + 2 * DAY);
  assert.equal(run('current-day-second').id, early.id);
  const ops = createBotOperations({ mode:'fixture', clock:() => at, native:{ mode:'fixture', resolveClaims:() => [] } });
  await runBotStep(core,ops,core.claim({taskId:early.id},worker),worker);
  const task = core.getTask(early.id,owner);
  assert.notEqual(task.state,'succeeded');
  assert.equal(task.steps[0].output.code,'NEWS_SOURCE_MATERIAL_PENDING');
  assert.deepEqual(core.outcomes(m.id,owner).items.find(v=>v.taskId===early.id).outcomes.map(v=>v.fulfilled),[false,false]);
  at = start + DAY;
  assert.equal(core.tick(system).tasks[0].id,early.id);
  assert.equal(core.listTasks(owner).length,2);
  assert.throws(()=>core.runToday(m.id,{idempotencyKey:'not-your-mandate'}, {...owner,actorId:'stranger'}), {status:403});
});

test('weekly and private intentions preserve their frequency, budget and exact publication scope', t => {
  const core = createBotCore({clock:()=>start});
  t.after(core.close);
  function submit(objective,requestId) {
    const {mandateId,taskId}=core.createQuickTask({objective,requestId},owner);
    return {m:core.getMandate(mandateId,owner), t:core.getTask(taskId,owner)};
  }
  assert.throws(() => submit('每天九点或每周三次写文章','ambiguous-schedule'), {code:'AMBIGUOUS_CADENCE'});
  assert.equal(submit('每周帮我写一份采购简报','weekly-procurement').m.schedule.intervalMs,WEEK);
  assert.equal(submit('只写一次，不要每天写 AI BOT 资讯','single-news-item').m.schedule.intervalMs,null);
  assert.equal(submit('每天写一份 AI BOT 最新资讯简报，仅供内部查看，不要发布','private-daily-news').t.requiredOutcomes.some(x=>x.outcome==='public'),false);
});

test('a real-shaped reviewed brief is readable while publication waits, survives a process restart and is never billed again on resume', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-recur-fixture-'));
  const config = { dbPath: join(directory, 'bot.db'), clock: () => start };
  let core = createBotCore(config);
  t.after(() => { core.close(); rmSync(directory, { recursive: true, force: true }); });
  const sourceUrl = 'https://github.com/example/agent/releases/tag/v3';
  const text = 'Restores the original trace identifier on reconnect.';
  const fact = { claimId: 'C-fixture-release', sourceDigest: hashText(text), sourceUrl, state: 'approved',
    publishedAt: new Date(start).toISOString(), project: 'example/agent', version: 'v3',
    reviewedSource: { claimId: 'C-fixture-release', registeredClaimUrl: sourceUrl, excerpt: text,
      sha256: hashText(text), claimSourceReview: { hash: hashText('fixture review') } } };
  const copy = { title: '重新连接后可查原始记录', intro: '本次版本更新恢复了连接中断前的跟踪编号，便于维护者复查。',
    sections: [{ claimId: fact.claimId, heading: '重新连接的追踪记录', points: [text], body:
      '维护者现在能够按重新连接前的跟踪编号判断两次操作是否属于同一任务。这个变更只涉及跟踪编号，发行说明并未报告吞吐量或推理费用的变化。' }] };
  let reads = 0, edits = 0;
  const operations = { ...createBotOperations({ mode: 'fixture', clock: () => start, native: {
    mode: 'fixture', composeNewsNotes: async () => { edits++; return {value:copy}; } } }),
    readNewsFacts: async () => { reads++; return [fact]; } };
  const { taskId, mandateId } = core.createQuickTask({ objective, requestId: 'illustrated-news' }, owner);
  const advance = async () => runBotStep(core, operations, core.claim({taskId}, worker), worker);
  await advance();
  const before = core.getTask(taskId, owner);
  assert.equal(before.state, 'waiting_input');
  assert.equal(before.steps[0].output.code, 'NEWS_PUBLICATION_TARGET_REQUIRED');
  assert.equal(before.steps[0].output.newsBrief.sections[0].sourceUrl, sourceUrl);
  assert.deepEqual(core.outcomes(mandateId, owner).items[0].outcomes.map(o=>[o.id,o.fulfilled]),
    [['daily-news-brief',true],['requested-publication',false]]);
  core.close();
  core = createBotCore(config);
  core.controlTask(taskId, { action:'resume', idempotencyKey:'resume-after-host-restart', expectedRevision:before.revision }, owner);
  await advance();
  const after = core.getTask(taskId,owner);
  assert.equal(after.steps[0].output.newsBrief.digest,before.steps[0].output.newsBrief.digest);
  assert.equal(after.state,'waiting_input');
  assert.equal(core.listEvents(taskId,{},owner).filter(event=>event.type==='news.brief_prepared').length,1);
  assert.equal(edits,1);
  assert.equal(reads,1);
});

test('a generic request to publish a recurring non-news article retains its unfulfilled public outcome when evidence is missing', async t => {
  const core = createBotCore({clock:()=>start});
  t.after(core.close);
  const {taskId} = core.createQuickTask({objective:'每周写一篇咖啡采购文章并发布',requestId:'store-research'},owner);
  const ops = createBotOperations({ mode:'fixture', native:{mode:'fixture',resolveClaims:()=>[]} });
  await runBotStep(core,ops,core.claim({taskId},worker),worker);
  const task = core.getTask(taskId,owner);
  assert.equal(task.state,'waiting_input');
  assert.equal(task.steps[0].output.code,'PUBLIC_CLAIM_REQUIRED');
  assert.equal(task.requiredOutcomes[0].outcome,'public');
});
