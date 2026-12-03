import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBotCore } from '../src/bot/core.mjs';
import { DAY, fail, hash } from '../src/bot/core-store.mjs';
import { createDaemon } from '../src/bot/daemon.mjs';
import { readRecord } from '../src/bot/files.mjs';
import { createMeter } from '../src/bot/meter.mjs';
import { buildNewsBrief, prepareNewsReaderVerdict, requestNewsCopyReview, requestNewsNotes } from '../src/bot/news-brief.mjs';
import { createNewsSubmission } from '../src/bot/news-submission.mjs';
import { createBotOperations, runBotStep } from '../src/bot/operations.mjs';
import { createNativeBotAdapter } from '../src/bot/operations-native.mjs';
import { identifySourceCandidate } from '../src/bot/sources.mjs';
import { hashObject, hashText } from '../src/domain/hash.mjs';
import { ModelDispatcher } from '../src/model-routing/dispatcher.mjs';
import { TEXT_PRIMARY_MODEL } from '../src/model-routing/registry.mjs';

const owner = { role:'owner', workspaceId:'test', projectId:'news', actorId:'owner' };
const system = { ...owner, role:'system', actorId:'scheduler' };
const worker = { ...owner, role:'worker', actorId:'worker' };
const origin = 'https://edition.example.test';
const start = Date.parse('2026-11-30T10:00:00+08:00');
const objective = '给负责上线的运营人员，每天写一篇 AI BOT 最新资讯，配图后发布到网站。';

function createJournal() {
  const rows = new Map();
  return {
    get: ({ key }) => rows.get(key),
    list: () => [...rows.values()],
    append(row) { rows.set(row.key, row); return row; },
  };
}

test('the production daemon runs three independent news leases and fences a second issue from the same mandate', async t => {
  let now = start;
  const core = createBotCore({ mode:'real', clock:() => now, journal:createJournal() });
  t.after(core.close);
  const queue = requestId => core.createQuickTask({ objective, requestId, timeZone:'Asia/Shanghai' }, owner);
  const first = queue('first-real-news');
  const second = queue('second-real-news');
  const third = queue('third-real-news');
  now += 20 * 3600000;
  const sameMandate = core.runToday(first.mandateId, { idempotencyKey:'next-day-same-mandate' }, owner);
  assert.notEqual(sameMandate.id, first.taskId);
  const leaseActors = new Map();
  let reportWork;
  const release = new Promise(resolve => { reportWork = resolve; });
  const daemon = createDaemon({ core, ctx:system, operations:{ mode:'real' }, sources:{ poll() {} }, notify() {},
    meter:{ run:(_step, _actor, work) => work() },
    async runStep(core, _operations, step, actor) {
      leaseActors.set(step.taskId, actor.actorId);
      await release;
      core.report({ id:step.id, epoch:step.epoch, status:'waiting_input', output:{ code:'FIXTURE_HOLD' } }, actor);
    } });
  const pass = daemon.drainOnce();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(new Set(leaseActors.keys()), new Set([first.taskId, second.taskId, third.taskId]));
    assert.equal(new Set(leaseActors.values()).size, 3);
    assert.equal(core.claim({ taskId:sameMandate.id }, worker), null);
    assert.throws(() => core.claim({ newsOnly:true }, worker), { code:'NEWS_WORK_KIND_DENIED' });
  } finally {
    reportWork();
    await pass;
    await daemon.stop();
  }
  assert.equal(core.claim({ taskId:sameMandate.id }, worker)?.taskId, sameMandate.id);
});

test('a missing release waits without cost, and a held fact review records a distinct reason', async t => {
  let now = start;
  const core = createBotCore({ mode:'real', clock:() => now, journal:createJournal() });
  t.after(core.close);
  const { taskId, mandateId } = core.createQuickTask({ objective, requestId:'source-waiting-reasons' }, owner);
  let waitingCode = 'NEWS_SOURCE_NO_NEW_MATERIAL';
  const operations = createBotOperations({ mode:'real', clock:() => now, native:{ mode:'real' },
    readNewsFacts() {
      fail(waitingCode === 'NEWS_SOURCE_NO_NEW_MATERIAL' ? 503 : 422, waitingCode, 'Fixture source response.', {
        sourceStatus:{ reason:waitingCode === 'NEWS_SOURCE_NO_NEW_MATERIAL' ? 'no_new_material' : 'review_required',
          candidateCount:waitingCode === 'NEWS_SOURCE_NO_NEW_MATERIAL' ? 0 : 1 },
      });
    } });
  const work = () => runBotStep(core, operations, core.claim({ taskId }, worker), worker);
  for (let i = 0; i < 6; i++) {
    const step = await work();
    assert.equal(step.state, 'queued');
    assert.equal(step.output.sourceStatus.reason, 'no_new_material');
    assert.equal(step.dueAt, now + 30 * 60_000);
    assert.equal(core.claim({ taskId }, worker), null);
    now = step.dueAt;
  }
  waitingCode = 'NEWS_SOURCE_REVIEW_REQUIRED';
  const held = await work();
  assert.equal(held.state, 'waiting_input');
  assert.equal(held.output.code, waitingCode);
  assert.equal(held.output.sourceStatus.candidateCount, 1);
  assert.deepEqual(core.listCosts(owner, mandateId), []);
  assert.equal(core.claim({ taskId }, worker), null);
  assert.ok(now < start + DAY);
});

const sourceUrl = 'https://github.com/example/agent/releases/tag/v1';
const excerpt = 'A disconnected job can now continue from its saved cursor.';
const { id:claimId, sourceDigest } = identifySourceCandidate({ sourceUrl, text:excerpt, sourceExcerpt:excerpt });
const fact = { claimId, sourceDigest, project:'example/agent', version:'v1', sourceUrl, state:'approved',
  publishedAt:new Date(start).toISOString(), text:excerpt, reviewedSource:{ claimId, registeredClaimUrl:sourceUrl, excerpt,
    sha256:hashText(excerpt), claimSourceReview:{ hash:hashText('approved quote') } } };
const copy = { title:'掉线后的任务能接着做', intro:'任务恢复连接后，可以沿用之前保存的处理位置。',
  sections:[{ claimId, heading:'断线后可以从哪一步继续', points:[excerpt],
    body:'这次更新让中断的任务从保存的位置继续。值班人员可以选一项测试任务，记录断线前后显示的处理位置，再比较两次记录。' }] };
const readerGuide = { audience:'AI 工人值班人员', problem:'任务中途掉线时，怎样检查恢复后有没有重复处理。',
  steps:[{ instruction:'在测试环境启动一项可以中断的任务。', evidenceIndex:0 },
    { instruction:'记录断线前后的处理位置和任务编号。', evidenceIndex:0 }],
  verification:'确认恢复后沿用之前保存的处理位置，并检查结果是否重复。' };
const approvedReaderReview = { situation:'pass', decision:'pass', prerequisites:'pass', prerequisiteEvidence:[{ evidenceIndex:0, quote:excerpt }] };

for (const scenario of ['linked edition restarts', 'unchanged edition passes', 'unchanged edition still holds',
  'signed order stays frozen', 'website authority changes', 'unknown budget stays fenced', 'prior calendar day stays held',
  'superseded edition stays held', 'calendar rolls before signing', 'fresh issue uses guided review',
  'fresh issue pins flat guided review', 'settled blank copy gets a frozen verdict', 'settled malformed copy gets a frozen verdict']) {
  test(`one paid prerequisite review ${scenario}`, async t => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'reader-prerequisite-recovery-'));
    let now = start;
    const posts = [], outgoing = [], transports = [];
    const site = createNewsSubmission({ directory:join(directory, 'site'), origin, clock:() => now, async send(_target, body) {
      posts.push(body);
      const order = JSON.parse(body);
      return { status:200, type:'application/json', body:JSON.stringify({ schema:'pengmanager.news-receipt/v1',
        mandateId:order.mandateId, taskId:order.taskId, briefHash:hashObject(order.brief), state:'blocked',
        code:'NEWS_READER_GUIDE_INVALID', siteStage:'reader_quality', cost:{ currency:'CNY', state:'settled', actualMinor:0, receiptRef:'site-test' } }) };
    } });
    const config = { mode:'real', clock:() => now, journal:createJournal(), dbPath:join(directory, 'bot.sqlite'),
      readNewsOrder:site.readOrder, readProviderReceipt:id => readRecord(join(directory, 'provider-receipts', id + '.json')),
      publicNewsSite:{ origin, fingerprint:id => site.describe(id).fingerprint } };
    let core = createBotCore(config);
    t.after(() => { core.close(); rmSync(directory, { recursive:true, force:true }); });
    const { mandateId, taskId:initialTaskId } = core.createQuickTask({ objective, requestId:'guide-public-recovery', timeZone:'Asia/Shanghai' }, owner);
    const { fingerprint } = site.describe(mandateId, true);
    const bind = revision => core.configureNewsSite(mandateId, { origin, expectedRevision:revision, idempotencyKey:`recovery-bind-${revision}` },
      { origin, fingerprint, reviewLimitMinor:0 }, owner);
    bind(1);
    now += 20 * 3600000;
    const { id:taskId } = core.runToday(mandateId, { idempotencyKey:'recover-current-daily' }, owner);
    const restartOld = scenario === 'linked edition restarts';
    const blank = scenario === 'settled blank copy gets a frozen verdict';
    const malformed = scenario === 'settled malformed copy gets a frozen verdict';
    const formatIssue = blank || malformed;
    const linked = restartOld || blank;
    const freshV2 = scenario === 'fresh issue pins flat guided review';
    const fresh = scenario === 'fresh issue uses guided review' || freshV2;
    const prerequisiteIssue = 'PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED';
    const needsEvidence = { ...approvedReaderReview, prerequisites:'unknown', prerequisiteEvidence:[] };
    const { points, ...section } = copy.sections[0];
    const originalCopy = { ...copy, readerGuide };
    const automaticRevision = linked ? { ...originalCopy, title:'中断任务从保存的位置继续' } : originalCopy;
    const properRevision = { ...automaticRevision, intro:'任务重新连接后，值班人员可以检查是否沿用了保存的游标。' };
    let leaseInterrupted = false;
    let verdictInterrupted = false;
    const releaseBody = '# Changes\n- ' + excerpt;
    const readVerified = ({ facts }) => facts.map(source => ({ ...source, releaseBody, releaseBodyHash:hashText(releaseBody) }));
    const makeWork = upgraded => {
      const endpoint = 'https://model.example.test/v1';
      const meter = createMeter({ core, dataDir:directory, mode:'real', endpoint,
        pricing:{ currency:'CNY', reference:'source-recovery-test', inputPerMillion:1, cacheHitPerMillion:1, outputPerMillion:1 },
        async fetchImpl(_url, { body }) {
          const { messages } = JSON.parse(body);
          const input = JSON.parse(messages[1].content);
          const phase = input.evidenceOptions ? 'verdict' : input.sources[0].quotes ? 'writer' :
            input.editorialNotes ? upgraded ? 'recovery' : 'repair' : 'initial';
          const value = phase === 'verdict' ? { situation:'pass', decision:'pass', prerequisites:'pass', prerequisiteEvidenceChoices:[1] }
            : phase === 'writer' ? { ...originalCopy, sections:[{ ...section, pointChoice:1 }] } : {
              ...(phase === 'recovery' ? properRevision : phase === 'repair' ? automaticRevision : originalCopy),
              readerReview:phase === 'recovery' && malformed ? { ...approvedReaderReview, situation:'The scenario is clear.',
                decision:'The selected claim is useful.', prerequisites:{ productSide:'pass', readerSide:'unknown' } }
                : (phase === 'recovery' && scenario !== 'unchanged edition still holds' || fresh) ? approvedReaderReview : needsEvidence,
            };
          outgoing.push({ phase, input });
          return Response.json({ id:`fixture-reader-recovery-${outgoing.length}`, model:TEXT_PRIMARY_MODEL.officialModelId,
            choices:[{ finish_reason:'stop', message:{ role:'assistant', content:phase === 'recovery' && blank ? ' ' : JSON.stringify(value) } }],
            usage:{ prompt_tokens:8, completion_tokens:5, total_tokens:13 } });
        } });
      const model = new ModelDispatcher({ apiKey:'fixture-test-key', baseUrl:endpoint, fetchImpl(url, options, dispatch) {
        transports.push(hash([url, hashText(options.body)]));
        return meter.fetch(url, options, dispatch);
      } });
      async function prepareFor(prepare, input) {
        const prepared = await prepare({ completeTask:request => model.prepareTask(request) }, input);
        return { endpoint:model.chatEndpoint, wireSha256:prepared.wireSha256, execute:prepared.execute };
      }
      const native = { mode:'real', resolveClaims:async () => [fact], readNewsWriterSources:readVerified, readNewsCopyReviewSources:readVerified,
        prepareNewsNotes:input => prepareFor(requestNewsNotes, input),
        reviewNewsNotes:input => requestNewsCopyReview(model, input),
        ...(upgraded ? { async prepareNewsCopyReview(input) {
          assert.equal(input.readerEvidenceRepair, true);
          assert.equal(input.readerEvidenceVersion, freshV2 ? 2 : undefined);
          assert.equal(input.ownerPrerequisiteRecovery, fresh ? undefined : true);
          const result = await prepareFor(requestNewsCopyReview, input);
          return { ...result, async execute() {
            const request = core.getTask(taskId, owner).steps[0].output.newsGuidedCopyRequests[fresh ? 'initial' : 'recovery'];
            assert.equal(request.requestKey, hash([core.getTask(taskId, owner).steps[0].id, result.endpoint, result.wireSha256]));
            const copyReview = await result.execute();
            if (scenario === 'calendar rolls before signing') now += 50;
            if (restartOld && !leaseInterrupted) {
              leaseInterrupted = true;
              fail(409, 'STALE_LEASE', 'Fixture restart after settling the exact recovery request.');
            }
            return copyReview;
          } };
        } } : {}),
        ...(formatIssue || freshV2 ? { async prepareNewsReaderVerdict({ objective, brief, facts }) {
          assert.equal(facts[0].readerReleaseBody, excerpt);
          const result = await prepareNewsReaderVerdict(model, { objective, brief, facts });
          return { ...result, async execute() {
            const decision = await result.execute();
            if (malformed && !verdictInterrupted) {
              verdictInterrupted = true;
              fail(409, 'STALE_LEASE', 'Fixture restart after the exact frozen verdict request settled.');
            }
            return decision;
          } };
        } } : {}),
      };
      const operations = createBotOperations({ mode:'real', clock:() => now, modelReady:true, newsSite:site,
        perRequestMetering:true, native, readNewsFacts:async () => [fact] });
      return () => {
        const step = core.claim({ taskId, leaseMs:100 }, worker);
        assert.ok(step);
        return meter.run(step, worker, () => runBotStep(core, operations, step, worker));
      };
    };
    const first = await makeWork(fresh)();
    if (fresh) {
      assert.equal(first.output.newsReaderEvidenceVersion, freshV2 ? 2 : 1);
      assert.ok(first.output.newsGuidedCopyRequests.initial);
      assert.equal(first.output.code, 'NEWS_SITE_REVIEW_BLOCKED');
      assert.deepEqual(outgoing.map(row => row.phase), ['writer', 'initial']);
      return;
    }
    assert.equal(first.output.code, 'NEWS_EDITORIAL_QUALITY_REQUIRED');
    assert.deepEqual(first.output.editorialIssues, [prerequisiteIssue]);
    assert.equal(first.output.newsReaderEvidenceVersion, undefined);
    assert.deepEqual(outgoing.map(row => row.phase), ['writer', 'initial', 'repair']);
    assert.equal(core.claim({ taskId }, worker), null, 'the worker cannot authorize its own additional review');
    const original = first.output.newsBrief;
    const beforeEdition = first.output.reviewedNewsEdition ?? original;
    assert.equal(Boolean(first.output.reviewedNewsEdition), linked);
    assert.equal(first.output.newsEditorialRepair.revisedDigest, beforeEdition.digest);
    if (['prior calendar day stays held', 'superseded edition stays held'].includes(scenario)) {
      now = start + 38 * 3600000 + 100;
      assert.ok(now < core.getTask(taskId, owner).deadlineAt, 'the calendar check is stronger than the old scheduling deadline');
      if (scenario === 'superseded edition stays held') {
        assert.notEqual(core.runToday(mandateId, { idempotencyKey:'recover-newer-day' }, owner).id, taskId);
      }
    }
    if (scenario === 'calendar rolls before signing') now = start + 38 * 3600000 - 25;
    if (scenario === 'unknown budget stays fenced') {
      const initial = core.claim({ taskId:initialTaskId }, worker);
      const cost = core.reserveCost({ id:initial.id, epoch:initial.epoch, requestKey:'unresolved-earlier-funds',
        currency:'CNY', reservedMinor:5, provider:'isolated-model' }, worker);
      assert.equal(core.markCostDispatched({ id:initial.id, epoch:initial.epoch, costId:cost.id }, worker).execute, true);
      core.settleCost({ costId:cost.id, status:'unknown' }, worker);
      core.report({ id:initial.id, epoch:initial.epoch, status:'failed' }, worker);
      assert.equal(core.getBudget(mandateId, owner).unknownMinor, 5);
    }
    const accepted = core.getTask(taskId, owner);
    assert.equal(site.readOrder(mandateId, taskId), null);
    if (scenario === 'signed order stays frozen') {
      await site.submit({ mandate:core.getMandate(mandateId, owner), task:accepted, brief:original, availableMinor:0, assertAuthorized() {} });
    }
    const resume = task => core.controlTask(taskId, { action:'resume', expectedRevision:task.revision, idempotencyKey:`continue-${task.revision}` }, owner);
    const queued = resume(accepted);
    assert.deepEqual(resume(accepted), queued, 'ordinary owner continue is idempotent');
    if (['prior calendar day stays held', 'superseded edition stays held', 'unknown budget stays fenced'].includes(scenario)) {
      assert.equal(queued.steps[0].output.newsPrerequisiteRecovery, undefined);
      assert.equal((await makeWork(true)()).output.code, 'NEWS_EDITORIAL_QUALITY_REQUIRED');
      assert.equal(outgoing.length, 3);
      assert.equal(posts.length, 0);
      return;
    }
    if (scenario === 'signed order stays frozen') {
      assert.equal(queued.steps[0].output.newsPrerequisiteRecovery, undefined);
      await makeWork(true)();
      assert.deepEqual(posts, [posts[0], posts[0]]);
      assert.equal(outgoing.length, 3);
      return;
    }
    assert.equal(queued.steps[0].output.newsPrerequisiteRecovery.inputDigest, beforeEdition.digest);
    assert.equal(queued.steps[0].output.newsPrerequisiteRecovery.originalDigest, original.digest);
    if (scenario === 'website authority changes') {
      bind(2);
      assert.equal((await makeWork(true)()).output.code, 'NEWS_EDITORIAL_WRITER_SCOPE_CHANGED');
      assert.equal(outgoing.length, 3);
      assert.equal(posts.length, 0);
      return;
    }
    if (restartOld) {
      await assert.rejects(makeWork(true)(), { code:'STALE_LEASE' });
      assert.equal(outgoing.length, 4);
      now += 101;
      core.close();
      core = createBotCore(config);
    }
    const result = await makeWork(true)();
    assert.equal(result.output.newsBrief.digest, original.digest);
    assert.equal(outgoing.at(-1).input.title, beforeEdition.title);
    assert.deepEqual(outgoing.at(-1).input.editorialNotes, [prerequisiteIssue]);
    assert.deepEqual(outgoing.map(row => row.phase), ['writer', 'initial', 'repair', 'recovery']);
    assert.equal(core.listCosts(owner, mandateId).length, 4);
    assert.ok(core.listCosts(owner, mandateId).every(cost => cost.state === 'settled'));
    if (restartOld) assert.equal(transports.at(-1), transports.at(-2));
    if (formatIssue) {
      assert.equal(result.output.code, blank ? 'MODEL_CONTENT_EMPTY' : 'NEWS_EDITORIAL_QUALITY_REQUIRED');
      if (malformed) assert.deepEqual(result.output.editorialIssues, ['PUBLIC_NEWS_READER_REVIEW_MISSING']);
      const formatTask = core.getTask(taskId, owner);
      const selected = result.output.reviewedNewsEdition ?? original;
      const action = { action:'recover-news-reader-verdict', expectedRevision:formatTask.revision, idempotencyKey:'receipt-format-recovery' };
      const queued = core.controlTask(taskId, action, owner);
      assert.deepEqual(core.controlTask(taskId, action, owner), queued);
      assert.equal(queued.steps[0].output.newsReaderVerdictRecovery.inputDigest, selected.digest);
      if (malformed) {
        await assert.rejects(makeWork(true)(), { code:'STALE_LEASE' });
        now += 101;
        core.close();
        core = createBotCore(config);
      }
      const witnessed = await makeWork(true)();
      assert.equal(witnessed.output.code, 'NEWS_SITE_REVIEW_BLOCKED');
      assert.equal(witnessed.output.newsReaderVerdictRecovery.reviewedDigest, selected.digest);
      assert.equal(posts.length, 1);
      assert.deepEqual(site.readOrder(mandateId, taskId).brief, selected);
      assert.deepEqual(outgoing.map(row => row.phase), ['writer', 'initial', 'repair', 'recovery', 'verdict']);
      if (malformed) assert.equal(transports.at(-1), transports.at(-2));
      return;
    }
    if (scenario === 'calendar rolls before signing') {
      assert.equal(result.output.code, 'NEWS_SITE_SCOPE_CHANGED');
      assert.ok(result.output.newsPrerequisiteRecovery.revisedDigest);
      assert.equal(site.readOrder(mandateId, taskId), null);
      assert.equal(posts.length, 0);
      return;
    }
    if (scenario === 'unchanged edition still holds') {
      assert.equal(result.output.code, 'NEWS_EDITORIAL_QUALITY_REQUIRED');
      assert.equal(posts.length, 0);
      const afterFailure = core.getTask(taskId, owner);
      resume(afterFailure);
      assert.equal((await makeWork(true)()).output.code, 'NEWS_EDITORIAL_QUALITY_REQUIRED');
      assert.equal(outgoing.length, 4);
      return;
    }
    assert.equal(result.output.code, 'NEWS_SITE_REVIEW_BLOCKED', 'the independent website review still determines the final outcome');
    assert.equal(posts.length, 1);
    const order = site.readOrder(mandateId, taskId);
    assert.equal(order.brief.originalDigest, original.digest);
    assert.equal(order.brief.digest, result.output.newsPrerequisiteRecovery.revisedDigest);
    assert.deepEqual(order.brief.sections[0].evidence, [excerpt]);
  });
}

for (const scenario of ['signs once', 'holds once without signing', 'declines a changed release body']) {
  test(`editorial repair resumes after a source outage and ${scenario}`, async t => {
    const passes = scenario === 'signs once';
    const changed = scenario === 'declines a changed release body';
    let now = start, writes = 0, edits = 0, posts = 0, factReads = 0, receiptReads = 0;
    let signedBody, interrupted = false;
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'real-news-pipeline-'));
    const site = createNewsSubmission({ directory:join(directory, 'editorial'), origin, clock:() => now,
      async send(_target, body) {
        posts++;
        if (signedBody) assert.equal(body, signedBody);
        signedBody = body;
        const order = JSON.parse(body);
        return { status:200, type:'application/json', body:JSON.stringify({ schema:'pengmanager.news-receipt/v1',
          mandateId:order.mandateId, taskId:order.taskId, briefHash:hashObject(order.brief), state:'blocked',
          code:'NEWS_READER_GUIDE_INVALID', siteStage:'reader_quality',
          cost:{ currency:'CNY', state:'settled', actualMinor:1, receiptRef:'fixture-site-cost' } }) };
      } });
    const config = { mode:'real', clock:() => now, journal:createJournal(), dbPath:join(directory, 'bot.sqlite'),
      readNewsOrder:site.readOrder, readNewsPublication:site.readVerified };
    let core = createBotCore(config);
    t.after(() => { core.close(); rmSync(directory, { recursive:true, force:true }); });
    const { taskId, mandateId } = core.createQuickTask({ objective, requestId:'quality-repair-once' }, owner);
    const key = site.describe(mandateId, true);
    core.configureNewsSite(mandateId, { origin, expectedRevision:1, idempotencyKey:'bind-reader-quality' },
      { origin, fingerprint:key.fingerprint, reviewLimitMinor:25 }, owner);
    const operations = createBotOperations({ mode:'real', clock:() => now, modelReady:true, newsSite:site,
      async readNewsFacts() { factReads++; return [fact]; },
      native:{ mode:'real', resolveClaims:async () => [fact],
        composeNewsNotes() { writes++; return { value:copy }; },
        readNewsCopyReviewSources({ facts }) {
          if (++receiptReads === 2 && !changed) fail(503, 'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE', 'Temporary release readback outage.');
          const releaseBody = changed && receiptReads > 2 ? excerpt + ' changed outside the selected quote' : excerpt;
          return facts.map(row => ({ ...row, releaseBody, releaseBodyHash:hashText(releaseBody) }));
        },
        reviewNewsNotes({ editorialNotes }) {
          edits++;
          if (edits === 1) assert.equal(editorialNotes, undefined);
          else assert.deepEqual(editorialNotes, ['PUBLIC_NEWS_NEEDS_READER_GUIDE']);
          return { value:{ ...copy, readerReview:approvedReaderReview, ...(edits === 2 && passes ? { readerGuide } : {}) } };
        } },
      costPolicy:({ phase }) => ({ provider:'fixture-pricing', currency:'CNY', reservedMinor:5,
        measure:() => ({ actualMinor:1, providerRef:phase + '-' + (writes + edits), evidenceRef:'local-test-cost' }) }),
    });
    const work = () => runBotStep(changed ? { ...core, checkpoint(input, auth) {
      const result = core.checkpoint(input, auth);
      if (!interrupted && input.output.newsEditorialRepair?.requestIdentity) {
        interrupted = true;
        fail(503, 'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE', 'Temporary failure after pinning the copy input.');
      }
      return result;
    } } : core, operations, core.claim({ taskId }, worker), worker);
    const pending = await work();
    assert.equal(pending.output.code, 'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE');
    const original = pending.output.newsBrief;
    assert.equal(pending.output.newsEditorialRepair.inputDigest, original.digest);
    assert.equal(core.listCosts(owner, mandateId).length, 2);
    assert.equal(site.readOrder(mandateId, taskId), null);
    core.close();
    core = createBotCore(config);
    now = pending.dueAt;
    const held = await work();
    assert.equal(held.state, 'waiting_input', held.output.code);
    assert.deepEqual(held.output.newsBrief, original);
    if (changed) {
      assert.match(pending.output.newsEditorialRepair.requestIdentity, /^[a-f0-9]{64}$/u);
      assert.equal(held.output.code, 'NEWS_EDITORIAL_REPAIR_SCOPE_CHANGED');
      assert.equal(held.output.newsEditorialRepair.requestIdentity, pending.output.newsEditorialRepair.requestIdentity);
      assert.equal(site.readOrder(mandateId, taskId), null);
      assert.deepEqual([factReads, writes, edits, posts], [1, 1, 1, 0]);
      assert.equal(core.getBudget(mandateId, owner).spentMinor, 2);
      return;
    }
    assert.deepEqual([factReads, writes, edits], [1, 1, 2]);
    const show = core.getTask(taskId, owner);
    core.controlTask(taskId, { action:'resume', idempotencyKey:'verify-exact-replay', expectedRevision:show.revision }, owner);
    const resumed = await work();
    assert.equal(edits, 2);
    assert.equal(resumed.output.newsEditorialRepair.revisedDigest, held.output.newsEditorialRepair.revisedDigest);
    assert.deepEqual(resumed.output.newsBrief, original);
    if (passes) {
      assert.equal(held.output.code, 'NEWS_SITE_REVIEW_BLOCKED');
      assert.equal(held.output.siteCode, 'NEWS_READER_GUIDE_INVALID');
      assert.equal(held.output.siteStage, 'reader_quality');
      const edition = site.readOrder(mandateId, taskId).brief;
      assert.deepEqual(edition.readerGuide, readerGuide);
      assert.equal(edition.originalDigest, original.digest);
      assert.equal(edition.digest, held.output.newsEditorialRepair.revisedDigest);
      assert.equal(resumed.output.publicationEdition.digest, edition.digest);
      assert.equal(posts, 2);
      assert.equal(core.getBudget(mandateId, owner).spentMinor, 4);
    } else {
      assert.equal(held.output.code, 'NEWS_EDITORIAL_QUALITY_REQUIRED');
      assert.deepEqual(held.output.editorialIssues, ['PUBLIC_NEWS_NEEDS_READER_GUIDE']);
      assert.equal(site.readOrder(mandateId, taskId), null);
      assert.equal(posts, 0);
      assert.equal(core.getBudget(mandateId, owner).spentMinor, 3);
    }
    assert.equal(core.getBudget(mandateId, owner).reservedMinor, 0);
  });
}

const unrelatedGuide = { ...readerGuide, steps:[
  { instruction:'在测试终端打开该工具的帮助页。', evidenceIndex:0 },
  { instruction:'在帮助页找到支持的选项列表。', evidenceIndex:0 },
], verification:'帮助页列出了该工具的选项，找不到时记下版本。' };

for (const { title, firstGuide, firstReview, repairedReview, issue, expectedPosts } of [
  { title:'a matched decision can sign on the first review', firstGuide:readerGuide, firstReview:approvedReaderReview, expectedPosts:1 },
  { title:'a real help action for the wrong decision is rewritten once', firstGuide:unrelatedGuide,
    firstReview:{ ...approvedReaderReview, decision:'fail' }, repairedReview:approvedReaderReview,
    issue:'PUBLIC_NEWS_READER_DECISION_MISMATCH', expectedPosts:1 },
  { title:'an unresolved permission prerequisite holds after one rewrite', firstGuide:readerGuide,
    firstReview:{ ...approvedReaderReview, prerequisites:'unknown' }, repairedReview:{ ...approvedReaderReview, prerequisites:'unknown' },
    issue:'PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED', expectedPosts:0 },
  { title:'a passing permission check must cite an exact excerpt from its declared official source', firstGuide:readerGuide,
    firstReview:{ ...approvedReaderReview, prerequisiteEvidence:[{ evidenceIndex:1, quote:excerpt }] },
    repairedReview:{ ...approvedReaderReview, prerequisiteEvidence:[{ evidenceIndex:0, quote:'Absent from the verified official evidence.' }] },
    issue:'PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED', expectedPosts:0 },
  { title:'an omitted or malformed reader review cannot authorize signing', firstGuide:readerGuide,
    repairedReview:{ ...approvedReaderReview, decision:true }, issue:'PUBLIC_NEWS_READER_REVIEW_MISSING', expectedPosts:0 },
]) {
  test(title, async t => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'reader-decision-'));
    t.after(() => rmSync(directory, { recursive:true, force:true }));
    let posts = 0;
    const site = createNewsSubmission({ directory, origin, clock:() => start, async send(_target, body) {
      posts++;
      const order = JSON.parse(body);
      assert.deepEqual(order.brief.readerGuide, readerGuide);
      assert.ok(!Object.hasOwn(order.brief, 'readerReview') && !Object.hasOwn(order.brief, 'newsReaderReview'));
      return { status:200, type:'application/json', body:JSON.stringify({ schema:'pengmanager.news-receipt/v1',
        mandateId:order.mandateId, taskId:order.taskId, briefHash:hashObject(order.brief), state:'accepted',
        cost:{ currency:'CNY', state:'pending' } }) };
    } });
    const core = createBotCore({ mode:'real', clock:() => start, journal:createJournal(), readNewsOrder:site.readOrder });
    t.after(core.close);
    const { taskId, mandateId } = core.createQuickTask({ objective, requestId:'reader-decision-scope' }, owner);
    const key = site.describe(mandateId, true);
    core.configureNewsSite(mandateId, { origin, expectedRevision:1, idempotencyKey:'bind-reader-decision' },
      { origin, fingerprint:key.fingerprint, reviewLimitMinor:0 }, owner);
    const edits = [];
    const operations = createBotOperations({ mode:'real', clock:() => start, modelReady:true, newsSite:site, perRequestMetering:true,
      readNewsFacts:async () => [fact], native:{ mode:'real', resolveClaims:async () => [fact],
        composeNewsNotes:() => ({ value:{ ...copy, readerGuide:firstGuide } }),
        readNewsCopyReviewSources:({facts}) => facts.map(row => ({ ...row, releaseBody:excerpt, releaseBodyHash:hashText(excerpt) })),
        reviewNewsNotes({ editorialNotes }) {
          edits.push(editorialNotes);
          return { value:{ ...copy, readerGuide:editorialNotes ? readerGuide : firstGuide,
            readerReview:editorialNotes ? repairedReview : firstReview } };
        } } });
    const work = () => runBotStep(core, operations, core.claim({ taskId }, worker), worker);
    const step = await work();
    assert.deepEqual(edits, issue ? [undefined, [issue]] : [undefined]);
    assert.equal(posts, expectedPosts);
    assert.equal(Boolean(site.readOrder(mandateId, taskId)), Boolean(expectedPosts));
    if (expectedPosts) {
      assert.equal(step.output.code, 'NEWS_SITE_RECEIPT_PENDING');
      assert.deepEqual(step.output.newsReaderReview, { digest:site.readOrder(mandateId, taskId).digest, issues:[] });
    } else {
      assert.equal(step.state, 'waiting_input');
      assert.equal(step.output.code, 'NEWS_EDITORIAL_QUALITY_REQUIRED');
      assert.deepEqual(step.output.editorialIssues, [issue]);
      assert.equal(step.output.newsEditorialRepair.revisedDigest, step.output.newsReaderReview.digest);
      const task = core.getTask(taskId, owner);
      core.controlTask(taskId, { action:'resume', idempotencyKey:'resume-reader-hold', expectedRevision:task.revision }, owner);
      assert.equal((await work()).output.code, 'NEWS_EDITORIAL_QUALITY_REQUIRED');
      assert.equal(posts, 0);
      assert.equal(edits.length, 2);
    }
  });
}

for (const { outcome, fromCheckpoint, missingReceipt } of [
  { outcome:'settled', fromCheckpoint:false }, { outcome:'settled', fromCheckpoint:true },
  { outcome:'unknown', fromCheckpoint:false }, { outcome:'unmatched', fromCheckpoint:false },
  { outcome:'settled', fromCheckpoint:false, missingReceipt:true },
]) {
  test(`a pre-upgrade public copyedit (${outcome}, restored=${fromCheckpoint}, missingReceipt=${Boolean(missingReceipt)}) preserves its dispatch boundary`, async t => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'reader-review-upgrade-'));
    let now = start;
    const core = createBotCore({ mode:'real', clock:() => now, journal:createJournal() });
    t.after(() => { core.close(); rmSync(directory, { recursive:true, force:true }); });
    const { taskId, mandateId } = core.createQuickTask({ objective, requestId:'upgrade-old-copyedit' }, owner);
    const step = core.claim({ taskId, leaseMs:100 }, worker);
    const notes = { ...copy, readerGuide };
    const draft = buildNewsBrief({ now:start, facts:[fact], copy:notes });
    const facts = [{ ...fact, releaseBody:excerpt, releaseBodyHash:hashText(excerpt) }];
    const checkpoint = core.checkpoint({ id:step.id, epoch:step.epoch, output:{ newsDraft:draft } }, worker);
    const endpoint = 'https://model.example.test/v1';
    let calls = 0;
    const meter = createMeter({ core, dataDir:directory, mode:'real', endpoint,
      pricing:{ currency:'CNY', reference:'fixture-price', inputPerMillion:1, cacheHitPerMillion:1, outputPerMillion:1 },
      async fetchImpl() {
        calls++;
        if (outcome === 'unknown') throw new Error('fixture original provider outcome was lost');
        return Response.json({ id:'fixture-provider-copyedit', model:TEXT_PRIMARY_MODEL.officialModelId,
          choices:[{ finish_reason:'stop', message:{ role:'assistant', content:JSON.stringify(notes) } }],
          usage:{ prompt_tokens:8, completion_tokens:5, total_tokens:13 } });
      } });
    const model = new ModelDispatcher({ apiKey:'fixture-test-key', baseUrl:endpoint, fetchImpl:(...args) => meter.fetch(...args) });
    const original = () => meter.run(step, worker, () => requestNewsCopyReview(model,
      { objective, brief:fromCheckpoint ? checkpoint.output.newsDraft : draft, facts, legacyReaderReview:true }));
    if (outcome === 'settled') await original();
    if (outcome === 'unknown') await assert.rejects(original(), { code:'MODEL_NETWORK_UNKNOWN' });
    const initialCosts = outcome === 'unmatched' ? [] : [outcome];
    const priorCosts = core.listCosts(owner, mandateId);
    assert.deepEqual(priorCosts.map(cost => cost.state), initialCosts);
    if (missingReceipt) rmSync(join(directory, 'provider-receipts', priorCosts[0].id + '.json'));

    if (outcome !== 'unknown') now += 200;
    const resumed = outcome === 'unknown' ? checkpoint : core.claim({ taskId }, worker);
    const operations = createBotOperations({ mode:'real', clock:() => now, modelReady:true, perRequestMetering:true,
      native:{ mode:'real', resolveClaims:async () => [fact], composeNewsNotes:assert.fail,
        readNewsCopyReviewSources:() => facts, reviewNewsNotes:input => requestNewsCopyReview(model, input) } });
    const result = await meter.run(resumed, worker, () => runBotStep(core, operations, resumed, worker));
    const replayed = outcome === 'settled' && !missingReceipt;
    assert.equal(result.output.code, replayed ? 'NEWS_PUBLICATION_TARGET_REQUIRED' : 'ORIGINAL_COST_RECONCILIATION_REQUIRED');
    assert.equal(result.state, replayed ? 'waiting_input' : 'needs_reconcile');
    assert.equal(calls, initialCosts.length);
    assert.deepEqual(core.listCosts(owner, mandateId).map(cost => cost.state), initialCosts);
  });
}

for (const scenario of ['fresh', 'source outage', 'legacy unsigned incomplete', 'settled writer delimiter']) {
  test(`public source quote context is verified across the ${scenario} draft checkpoint`, async t => {
    let now = start, writes = 0, reviews = 0, posts = 0, reads = 0;
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'public-quote-context-'));
    const site = createNewsSubmission({ directory, origin, clock:() => now, async send(_target, body) {
      posts++;
      const order = JSON.parse(body);
      assert.deepEqual(order.brief.sections[0].evidence, [official]);
      return { status:200, type:'application/json', body:JSON.stringify({ schema:'pengmanager.news-receipt/v1',
        mandateId:order.mandateId, taskId:order.taskId, briefHash:hashObject(order.brief), state:'accepted',
        cost:{ currency:'CNY', state:'pending' } }) };
    } });
    const core = createBotCore({ mode:'real', clock:() => now, journal:createJournal(), readNewsOrder:site.readOrder });
    t.after(() => { core.close(); rmSync(directory, { recursive:true, force:true }); });
    const { taskId, mandateId } = core.createQuickTask({ objective, requestId:'quote-context-' + scenario.replaceAll(' ', '-') }, owner);
    const key = site.describe(mandateId, true);
    core.configureNewsSite(mandateId, { origin, expectedRevision:1, idempotencyKey:'bind-quote-context' },
      { origin, fingerprint:key.fingerprint, reviewLimitMinor:0 }, owner);
    const official = 'Only after the saved cursor is committed, a disconnected job can continue without restarting.';
    const reviewedExcerpt = '# Changes\n- ' + official;
    const identity = identifySourceCandidate({ sourceUrl, text:reviewedExcerpt, sourceExcerpt:reviewedExcerpt });
    const selected = 'a disconnected job can continue';
    const qualifiedFact = { ...fact, text:reviewedExcerpt, claimId:identity.id, sourceDigest:identity.sourceDigest,
      reviewedSource:{ ...fact.reviewedSource, claimId:identity.id, excerpt:reviewedExcerpt, sha256:hashText(reviewedExcerpt) } };
    const authorPoint = scenario === 'settled writer delimiter' ? 'a `disconnected job` can continue' : selected;
    const notes = { ...copy, readerGuide, sections:[{ ...copy.sections[0], claimId:qualifiedFact.claimId, points:[authorPoint] }] };
    const first = core.claim({ taskId }, worker);
    let leased = first;
    if (scenario === 'legacy unsigned incomplete') {
      const newsBrief = buildNewsBrief({ facts:[qualifiedFact], now:start, copy:notes });
      leased = core.checkpoint({ id:first.id, epoch:first.epoch, output:{ newsBrief, reviewedNewsDigest:newsBrief.digest,
        newsReaderReviewVersion:1, newsReaderReview:{ digest:newsBrief.digest, issues:[] } } }, worker);
    }
    let meter, model, writerCalls = 0;
    if (scenario === 'settled writer delimiter') {
      const endpoint = 'https://model.example.test/v1';
      meter = createMeter({ core, dataDir:directory, mode:'real', endpoint,
        pricing:{ currency:'CNY', reference:'fixture-price', inputPerMillion:1, cacheHitPerMillion:1, outputPerMillion:1 },
        async fetchImpl() {
          writerCalls++;
          return Response.json({ id:'fixture-settled-writer', model:TEXT_PRIMARY_MODEL.officialModelId,
            choices:[{ finish_reason:'stop', message:{ role:'assistant', content:JSON.stringify(notes) } }],
            usage:{ prompt_tokens:8, completion_tokens:5, total_tokens:13 } });
        } });
      model = new ModelDispatcher({ apiKey:'fixture-test-key', baseUrl:endpoint, fetchImpl:(...args) => meter.fetch(...args) });
      leased = core.checkpoint({ id:first.id, epoch:first.epoch, output:{ newsReaderReviewVersion:1 } }, worker);
      await meter.run(leased, worker, () => requestNewsNotes(model, { objective, facts:[qualifiedFact] }));
      assert.equal(core.listCosts(owner, mandateId)[0].state, 'settled');
    }
    const operations = createBotOperations({ mode:'real', clock:() => now, modelReady:true, newsSite:site, perRequestMetering:true,
      readNewsFacts:async () => [qualifiedFact], native:{ mode:'real', resolveClaims:async () => [qualifiedFact],
        composeNewsNotes(input) { writes++; return model ? requestNewsNotes(model, input) : { value:notes }; },
        readNewsCopyReviewSources({facts}) {
          reads++;
          if (scenario === 'source outage' && reads === 1) fail(503, 'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE', 'Fixture release unavailable.');
          return facts.map(row => ({ ...row, releaseBody:reviewedExcerpt, releaseBodyHash:hashText(reviewedExcerpt) }));
        },
        reviewNewsNotes({ brief }) {
          reviews++;
          assert.deepEqual(brief.sections[0].evidence, [official]);
          return { value:{ ...notes, sections:[{ ...notes.sections[0], points:brief.sections[0].evidence }],
            readerReview:{ ...approvedReaderReview, prerequisiteEvidence:[{ evidenceIndex:0, quote:official }] } } };
        } } });
    const work = () => runBotStep(core, operations, leased, worker);
    let result = await (meter ? meter.run(leased, worker, work) : work());
    if (scenario === 'settled writer delimiter') {
      assert.equal(writerCalls, 1);
      assert.equal(core.listCosts(owner, mandateId).filter(row => row.provider !== 'signed_editorial_submission').length, 1);
    }
    if (scenario === 'source outage') {
      assert.equal(result.output.code, 'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE');
      assert.equal(result.output.newsQuoteContext, 'pending');
      assert.equal(reviews, 0);
      now = result.dueAt;
      result = await runBotStep(core, operations, core.claim({ taskId }, worker), worker);
    }
    if (scenario === 'legacy unsigned incomplete') {
      assert.equal(result.state, 'waiting_input');
      assert.equal(result.output.code, 'NEWS_EDITORIAL_SOURCE_QUOTE_CONTEXT_REQUIRED');
      assert.deepEqual(result.output.newsBrief.sections[0].evidence, [selected]);
      assert.equal(writes + reviews + posts, 0);
    } else {
      assert.equal(writes, 1);
      assert.equal(reviews, 1);
      assert.equal(posts, 1);
      assert.equal(result.output.newsQuoteContext, 'complete');
      assert.deepEqual(site.readOrder(mandateId, taskId).brief.sections[0].evidence, [official]);
    }
  });
}

test('the real native adapter defers writer endpoint initialization until preparation', async () => {
  let endpointReads = 0;
  let preparations = 0;
  let configured = false;
  const prepared = { wireSha256:'a'.repeat(64), execute:assert.fail };
  const deepSeek = {
    get chatEndpoint() {
      endpointReads++;
      assert.equal(configured, true);
      return 'https://model.example.test/v1/chat/completions';
    },
    prepareTask(request) {
      preparations++;
      assert.deepEqual(JSON.parse(request.messages[1].content).sources[0].quotes, [{ id:1, text:excerpt }]);
      return prepared;
    },
  };
  const native = createNativeBotAdapter({ app:{ contentDirector:{ model:{ deepSeek } }, editorial:{}, store:{} } });
  assert.deepEqual([endpointReads, preparations], [0, 0]);
  configured = true;
  const source = { ...fact, releaseBody:excerpt, releaseBodyHash:hashText(excerpt) };
  assert.deepEqual(await native.prepareNewsNotes({ objective, facts:[source], quoteOptions:[{ claimId:fact.claimId, quotes:[excerpt] }] }),
    { endpoint:'https://model.example.test/v1/chat/completions', ...prepared });
  assert.deepEqual([endpointReads, preparations], [1, 1]);
});

for (const scenario of ['settled replay', 'release body drift', 'writer wire drift', 'site authority drift', 'fact review drift',
  'fact authority drift', 'copy authority drift', 'copy evidence drift', 'selected quote repair and signed replay',
  'no safe options', 'invalid quote index', 'legacy settled', 'legacy unknown']) {
  test(`scheduled public writer preserves its paid quote-choice boundary through ${scenario}`, async t => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'public-writer-quote-choice-'));
    const journal = createJournal();
    let now = start;
    let writerCalls = 0, prepares = 0, preflights = 0, edits = 0, posts = 0, newFactCalls = 0;
    const settleBeforeRestart = ['settled replay', 'release body drift', 'writer wire drift', 'site authority drift', 'fact review drift'].includes(scenario);
    const legacy = scenario.startsWith('legacy');
    const selectedScope = scenario === 'selected quote repair and signed replay';
    const unrelatedQuote = 'Operators can configure a separate log retention policy.';
    const contexts = [123, 124].map(number => {
      const title = `Verify change ${number}`;
      const body = number === 123 ? 'A saved cursor is visible in the addressed test environment.' : unrelatedQuote;
      return { url:`https://github.com/example/agent/pull/${number}`, title, body,
        mergedAt:'2026-11-29T08:00:00.000Z', digest:hashText(title + '\n\n' + body) };
    });
    const releaseBody = selectedScope ? `# Changes\n- ${excerpt} by @fixture in ${contexts[0].url}\n` +
      `- ${unrelatedQuote} by @fixture in ${contexts[1].url}` : '# Changes\n- ' + excerpt;
    let approvedFact = fact;
    if (selectedScope) {
      const identity = identifySourceCandidate({ sourceUrl, text:releaseBody, sourceExcerpt:releaseBody });
      approvedFact = { ...fact, claimId:identity.id, sourceDigest:identity.sourceDigest, text:releaseBody, editorialContext:contexts,
        reviewedSource:{ ...fact.reviewedSource, claimId:identity.id, excerpt:releaseBody, sha256:hashText(releaseBody) } };
    }
    let restarting = false;
    const requestWires = [];
    const signedBodies = [];
    const site = createNewsSubmission({ directory:join(directory, 'site'), origin, clock:() => now,
      async send(_target, body) {
        const order = JSON.parse(body);
        posts++;
        signedBodies.push(body);
        assert.deepEqual(order.brief.sections[0].evidence, [excerpt]);
        if (selectedScope) assert.deepEqual(order.brief.supplementalSources,
          [{ sourceIndex:0, url:contexts[0].url, excerptHash:contexts[0].digest }]);
        return { status:200, type:'application/json', body:JSON.stringify({ schema:'pengmanager.news-receipt/v1',
          mandateId:order.mandateId, taskId:order.taskId, briefHash:hashObject(order.brief), state:'accepted',
          cost:{ currency:'CNY', state:'pending' } }) };
      } });
    const core = createBotCore({ mode:'real', clock:() => now, journal, readNewsOrder:site.readOrder });
    t.after(() => { core.close(); rmSync(directory, { recursive:true, force:true }); });
    const { mandateId } = core.createQuickTask({ objective, requestId:'quote-choice-scheduled', timeZone:'Asia/Shanghai' }, owner);
    const key = site.describe(mandateId, true);
    core.configureNewsSite(mandateId, { origin, expectedRevision:1, idempotencyKey:'bind-quote-choice' },
      { origin, fingerprint:key.fingerprint, reviewLimitMinor:0 }, owner);
    const changeSiteAuthority = () => core.configureNewsSite(mandateId, { origin, expectedRevision:2, idempotencyKey:'change-quote-choice' },
      { origin, fingerprint:key.fingerprint, reviewLimitMinor:1 }, owner);
    now += 20 * 3600000;
    const { id:taskId } = core.runToday(mandateId, { idempotencyKey:'next-day-scheduled-quote-choice' }, owner);
    const endpoint = 'https://model.example.test/v1';
    const modelCopy = { ...copy, readerGuide, sections:[{ ...copy.sections[0], claimId:approvedFact.claimId }] };
    const { points, ...section } = modelCopy.sections[0];
    const notes = { ...modelCopy, sections:[{ ...section, pointChoice:scenario === 'invalid quote index' ? 0 : 1 }] };
    const meter = createMeter({ core, dataDir:directory, mode:'real', endpoint,
      pricing:{ currency:'CNY', reference:'fixture-price', inputPerMillion:1, cacheHitPerMillion:1, outputPerMillion:1 },
      taskQuota:{ taskIds:[taskId], maxCalls:3, maxTotalTokens:30_000, maxOutputTokens:322 },
      async fetchImpl(_url, options) {
        writerCalls++;
        const wire = JSON.parse(options.body);
        const [source] = JSON.parse(wire.messages[1].content).sources;
        assert.equal(wire.max_tokens, 322, 'preparing the request must inherit the active meter output ceiling');
        const expectedOptions = [{ id:1, text:excerpt }];
        if (selectedScope) {
          expectedOptions[0].editorialContext = [contexts[0]];
          expectedOptions.push({ id:2, text:unrelatedQuote, editorialContext:[contexts[1]] });
          assert.equal(source.editorialContext, undefined);
        }
        assert.deepEqual(source.quotes, legacy ? undefined : expectedOptions);
        assert.equal(source.excerpt, legacy ? excerpt : undefined);
        if (scenario === 'legacy unknown') throw new Error('fixture original writer outcome was lost');
        const value = legacy ? modelCopy : notes;
        return Response.json({ id:'fixture-source-choice-writer', model:TEXT_PRIMARY_MODEL.officialModelId,
          choices:[{ finish_reason:'stop', message:{ role:'assistant', content:JSON.stringify(value) } }],
          usage:{ prompt_tokens:8, completion_tokens:5, total_tokens:13 } });
      } });
    const model = new ModelDispatcher({ apiKey:'fixture-test-key', baseUrl:endpoint,
      taskOutputCap:meter.maxOutputTokens, fetchImpl(url, options, dispatch) {
        requestWires.push([url, options.body]);
        return meter.fetch(url, options, dispatch);
      } });
    const verifiedFacts = (facts, body = releaseBody) => facts.map(row => ({ ...row, releaseBody:body, releaseBodyHash:hashText(body) }));
    const operations = createBotOperations({ mode:'real', clock:() => now, modelReady:true, newsSite:site, perRequestMetering:true,
      async readNewsFacts({ runReview, requirePublicReleaseQuote }) {
        const { output } = core.getTask(taskId, owner).steps[0];
        assert.equal(requirePublicReleaseQuote, !legacy, 'only the pinned quote-choice writer filters source discovery');
        if (!legacy) {
          assert.equal(output.newsWriterQuoteVersion, 1, 'new wire version must already be durable before fact review');
          assert.match(output.newsWriterQuoteScope, /^[a-f0-9]{64}$/u);
        }
        if (scenario === 'fact authority drift') changeSiteAuthority();
        if (scenario === 'fact authority drift' || restarting && scenario === 'fact review drift') {
          await runReview({}, () => { newFactCalls++; });
        }
        return [approvedFact];
      },
      native:{ mode:'real', resolveClaims:async () => [approvedFact],
        composeNewsNotes(input) {
          assert.equal(legacy, true);
          assert.equal(input.quoteOptions, undefined);
          return requestNewsNotes(model, input);
        },
        readNewsWriterSources({ facts }) {
          preflights++;
          if (scenario === 'no safe options') return verifiedFacts(facts, '```text\n' + excerpt + '\n```');
          return verifiedFacts(facts, restarting && scenario === 'release body drift' ? releaseBody + '\n## Changed heading' : releaseBody);
        },
        async prepareNewsNotes(input) {
          prepares++;
          const prepared = await requestNewsNotes({ completeTask(request) {
            if (restarting && scenario === 'writer wire drift') request.messages[0].content += ' Changed wire.';
            return model.prepareTask(request);
          } }, input);
          return { endpoint:model.chatEndpoint, wireSha256:prepared.wireSha256, async execute() {
            const stored = core.getTask(taskId, owner).steps[0].output.newsWriterQuoteRequest;
            assert.match(stored.identity, /^[a-f0-9]{64}$/u);
            const outcome = await prepared.execute();
            if (settleBeforeRestart && !restarting) fail(409, 'STALE_LEASE', 'Fixture interruption after the original writer receipt.');
            return outcome;
          } };
        },
        readNewsCopyReviewSources({ facts }) {
          if (scenario === 'copy authority drift') changeSiteAuthority();
          return verifiedFacts(facts, scenario === 'copy evidence drift' ? releaseBody + '\n## Changed heading' : releaseBody);
        },
        reviewNewsNotes({ brief, facts, editorialNotes }) {
          edits++;
          assert.deepEqual(brief.sections[0].evidence, [excerpt]);
          let readerReview = approvedReaderReview;
          if (selectedScope) {
            assert.deepEqual(facts[0].editorialContext, [contexts[0]]);
            assert.equal(facts[0].readerReleaseBody, excerpt);
            if (edits === 1) readerReview = { ...approvedReaderReview, prerequisiteEvidence:[{ evidenceIndex:0, quote:unrelatedQuote }] };
            else assert.deepEqual(editorialNotes, ['PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED']);
          }
          return { value:{ ...modelCopy, readerReview } };
        },
      } });
    const work = step => meter.run(step, worker, () => runBotStep(core, operations, step, worker));
    let step = core.claim({ taskId, leaseMs:100 }, worker);
    if (legacy) {
      const writeOriginal = () => meter.run(step, worker, () => requestNewsNotes(model, { objective, facts:[fact] }));
      if (scenario === 'legacy unknown') await assert.rejects(writeOriginal(), { code:'MODEL_NETWORK_UNKNOWN' });
      else await writeOriginal();
    }
    let storedRequest;
    if (settleBeforeRestart) {
      await assert.rejects(work(step), { code:'STALE_LEASE' });
      storedRequest = core.getTask(taskId, owner).steps[0].output.newsWriterQuoteRequest;
      assert.equal(writerCalls, 1);
      now += 101;
      if (scenario === 'site authority drift') changeSiteAuthority();
      restarting = true;
      step = core.claim({ taskId }, worker);
    }
    const result = await work(step);
    if (storedRequest) assert.deepEqual(result.output.newsWriterQuoteRequest, storedRequest);
    if (selectedScope || ['settled replay', 'legacy settled'].includes(scenario)) {
      assert.equal(result.output.code, 'NEWS_SITE_RECEIPT_PENDING');
      assert.equal(posts, 1);
      assert.equal(edits, selectedScope ? 2 : 1);
      assert.deepEqual(site.readOrder(mandateId, taskId).brief.sections[0].evidence, [excerpt]);
      if (selectedScope) {
        changeSiteAuthority();
        now += 31_000;
        const resumed = await work(core.claim({ taskId }, worker));
        assert.equal(resumed.output.code, 'NEWS_SITE_RECEIPT_PENDING');
        assert.deepEqual(signedBodies, [signedBodies[0], signedBodies[0]]);
        assert.equal(edits, 2);
      }
    } else {
      assert.equal(posts, 0);
      assert.equal(edits, 0);
      assert.equal(site.readOrder(mandateId, taskId), null);
      const quoteHold = ['no safe options', 'invalid quote index'].includes(scenario);
      assert.equal(result.output.code, quoteHold ? 'NEWS_EDITORIAL_SOURCE_QUOTE_CONTEXT_REQUIRED' :
        scenario === 'legacy unknown' ? 'MODEL_NETWORK_UNKNOWN' : 'NEWS_EDITORIAL_WRITER_SCOPE_CHANGED');
    }
    assert.equal(newFactCalls, 0);
    const noPaidWriter = ['no safe options', 'fact authority drift'].includes(scenario);
    assert.equal(writerCalls, noPaidWriter ? 0 : 1);
    assert.deepEqual(core.listCosts(owner, mandateId).map(row => row.state),
      noPaidWriter ? [] : [scenario === 'legacy unknown' ? 'unknown' : 'settled']);
    if (legacy) assert.deepEqual([preflights, prepares, result.output.newsWriterQuoteVersion, result.output.newsReaderReviewVersion],
      [0, 0, undefined, 1]);
    if (legacy || scenario === 'settled replay') assert.deepEqual(requestWires, [requestWires[0], requestWires[0]]);
  });
}
