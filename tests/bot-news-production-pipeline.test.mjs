import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBotCore } from '../src/bot/core.mjs';
import { DAY, fail } from '../src/bot/core-store.mjs';
import { createDaemon } from '../src/bot/daemon.mjs';
import { createMeter } from '../src/bot/meter.mjs';
import { buildNewsBrief, requestNewsCopyReview, requestNewsNotes } from '../src/bot/news-brief.mjs';
import { createNewsSubmission } from '../src/bot/news-submission.mjs';
import { createBotOperations, runBotStep } from '../src/bot/operations.mjs';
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
