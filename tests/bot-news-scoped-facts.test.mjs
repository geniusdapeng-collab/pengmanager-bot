import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { privateDirectory, putRecord, digest } from '../src/bot/files.mjs';
import { hashObject } from '../src/domain/hash.mjs';
import { identifySourceCandidate } from '../src/bot/sources.mjs';
import { createPrivateNewsFacts, privateNewsClaimId } from '../src/bot/news-scoped-facts.mjs';
import { createNewsFactReader, readPinnedNewsMetadata, releaseCandidate } from '../src/bot/news-sources.mjs';
import { createAiApproval } from '../src/services/ai-approval.mjs';
import { TEXT_PRIMARY_MODEL } from '../src/model-routing/registry.mjs';

const project = 'openai/openai-agents-python';
const release = { id: 5823, draft: false, prerelease: false, tag_name: 'v1.2', published_at: '2026-11-24T03:15:47Z',
  url: 'https://api.github.com/repos/' + project + '/releases/5823',
  html_url: 'https://github.com/' + project + '/releases/tag/v1.2',
  body: 'Support a positional argument in the example agent integration.' };
const now = Date.parse('2026-11-28T21:00:00Z');
const api = 'https://api.github.com/repos/' + project + '/releases/';
const requiredOutcomes = [{ id: 'daily-news-brief', outcome: 'result', channelId: null }];
const mandate = { id: 'mandate-A', objective: '每天只参考 https://github.com/' + project + ' 撰写 AI 更新内部简报。',
  dataMode: 'real', workMode: 'draft_only', state: 'active', trustScope: {sources: [], claimIds: []}, requiredOutcomes };
const task = { id: 'task-A', mandateId: mandate.id, dataMode: 'real', requiredOutcomes };

function runtime(t, status = 'pass') {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'bot-private-news-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const directory = privateDirectory(join(root, 'selection'));
  const requests = [], reads = [], debits = [], publicRegistrations = [];
  let upstream = release, latest, time = now, reviewStatus = status;
  const clock = () => time;
  const candidate = releaseCandidate(project, release, now);
  // This is the format that earlier workers froze before attempting global claim approval.
  putRecord(directory, digest(JSON.stringify([mandate.id, task.id])), { taskId:task.id, mandateId:mandate.id, candidates:[candidate] });
  const fetchImpl = (url, options) => {
    reads.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    const value = url.endsWith('/latest') && latest ? latest : upstream;
    if (typeof value === 'function') return value();
    return Response.json(value);
  };
  const model = {async completeTask(request) {
    const order = JSON.parse(request.messages[1].content);
    requests.push(order);
    const statuses = Array.isArray(reviewStatus) ? reviewStatus : [reviewStatus, reviewStatus];
    const decision = statuses.includes('fail') ? 'reject' : statuses.includes('unknown') ? 'needs_evidence' : 'approve';
    const modelId = TEXT_PRIMARY_MODEL.officialModelId;
    return { value: {decision, rationale:'Checked each condition against the supplied evidence.',
      findings:Object.keys(order.criteria).map((criterion, i) => ({criterion, status:statuses[i], reason:'Checked the exact signed scope.'})) },
      receipt: {schemaVersion:'workloom.model-receipt/v1', policy:{scene:'approval.decision'}, requestedModel:modelId,
        returnedModel:modelId, finishReason:'stop', responseId:'private-review-test', requestHash:'a'.repeat(64),
        responseHash:'b'.repeat(64), wireSha256:'c'.repeat(64), policyHash:'d'.repeat(64),
        usage:{inputTokens:12,outputTokens:8,totalTokens:20}} };
  }};
  const runReview = (input, work) => { debits.push(input); return work(input); };
  const request = { mandate, task, runReview };
  const approvals = () => createAiApproval({directory:privateDirectory(join(root, 'reviewer')),model,clock:()=>new Date(clock())});
  const factDir = privateDirectory(join(root, 'private-facts'));
  const open = () => {
    const approval = approvals();
    const privateFacts = createPrivateNewsFacts({ directory:factDir, approval,clock,
      readMetadata:(c, at) => readPinnedNewsMetadata(c, at, fetchImpl) });
    return createNewsFactReader({directory, mode:'real', matchesContract:()=>true, clock, privateFacts, fetchImpl,
      usedUrls:()=>new Set(), register(c) { publicRegistrations.push(c); return null; }, resolveClaims:()=>[]});
  };
  // The v1 implementation wrote this envelope and submitted these exact criteria. Seed it
  // through the real approval service so the upgrade must reconstruct the old evidence hash.
  async function legacy(decision) {
    const {body, ...identity} = release;
    const officialRelease = { endpoint:api+'tags/v1.2', ...identity };
    const scope = {mandateId:mandate.id, taskId:task.id};
    const claimId = privateNewsClaimId(scope, identifySourceCandidate(candidate).sourceDigest);
    putRecord(factDir,claimId,{candidate,officialRelease});
    const evidence = {scope,objective:mandate.objective,workMode:mandate.workMode,requestedUse:'private_task_brief_only',
      trustScope:mandate.trustScope,requiredOutcomes,officialRelease,sourceUrl:candidate.sourceUrl,
      claimText:candidate.text,sourceExcerpt:candidate.sourceExcerpt};
    const input = {kind:'news_private_fact',subjectId:claimId,snapshotHash:hashObject(evidence),evidence,criteria:[
      '逐项核对事实原文的项目、版本、时间及变更陈述。officialRelease 是同一项目、同一标签的 GitHub 官方 REST 响应字段；发布时间核对 published_at，变更内容核对 sourceExcerpt。证据不足写明缺口。',
      '核对本条事实用于该委托和任务的内部简报是否符合目标、时效与范围。审核仅针对 private_task_brief_only，不授予公开、对外发送或跨任务复用权。',
    ]};
    if (decision !== undefined) {
      reviewStatus = decision;
      try { await approvals().review(input); }
      catch (error) { if (!['AI_APPROVAL_NEEDS_EVIDENCE','AI_APPROVAL_REJECTED'].includes(error.code)) throw error; }
      finally { reviewStatus = status; }
    }
    return {claimId, input, readOriginal: () => approvals().readExisting(input),
      pin: () => readFileSync(join(factDir,claimId+'.json'),'utf8')};
  }
  return {open, request, requests, reads, debits, publicRegistrations, legacy, advance: ms => {time += ms;},
    change: next => {upstream = next;}, changeLatest: next => {latest = next;}};
}

test('an existing frozen source is independently reviewed for the exact private task, read back and restored after restart', async t => {
  const r = runtime(t);
  const [fact] = await r.open()(r.request);
  assert.ok(fact);
  assert.equal(r.requests.length,1);
  assert.equal(r.debits.length,1);
  assert.deepEqual(r.publicRegistrations,[]);
  assert.deepEqual(r.reads,[api+'tags/v1.2',api+'latest']);
  const order = r.requests[0];
  assert.match(fact.claimId,/^PN-[a-f0-9]{36}$/u);
  assert.equal(fact.reviewedSource.claimSourceReview.hash,order.evidenceHash);
  assert.equal(order.evidence.officialRelease.published_at,release.published_at);
  assert.equal(order.evidence.officialRelease.url,release.url);
  assert.equal(order.evidence.latestStable.endpoint,api+'latest');
  assert.equal(order.evidence.latestStable.observedAt,new Date(now).toISOString());
  assert.equal(order.evidence.latestStable.id,release.id);
  assert.equal(order.evidence.reviewStage,'source_selection');
  assert.match(order.criteria['criterion-2'],/实际稿件/u);
  assert.equal(order.evidence.sourceExcerpt,fact.reviewedSource.excerpt);
  assert.deepEqual(order.evidence.scope,{mandateId:mandate.id,taskId:task.id});
  assert.equal(order.evidence.requestedUse,'private_task_brief_only');
  const source = {claimId:fact.claimId,sourceDigest:fact.sourceDigest,privateSourceScope:fact.privateSourceScope,
    url:fact.sourceUrl,label:fact.project+' · '+fact.version,publishedAt:fact.publishedAt,claimText:fact.text,
    excerptHash:fact.reviewedSource.sha256,reviewHash:order.evidenceHash};
  const restarted = r.open();
  assert.deepEqual(await restarted(r.request), [fact]);
  assert.deepEqual(await restarted.resolvePrivate({mandate,task,source}),fact);
  assert.equal(r.debits.length,1);
  assert.equal(r.reads.length,2);
  for (const changes of [{task:{...task,id:'task-B'}}, {mandate:{...mandate,id:'mandate-B'}},
    {mandate:{...mandate,state:'revoked'}}, {mandate:{...mandate,expiresAt:now}}, {task:{...task,dataMode:'fixture'}},
    {mandate:{...mandate,workMode:'standard'}}, {task:{...task,requiredOutcomes:[...requiredOutcomes,{outcome:'public'}]}},
    {mandate:{...mandate,trustScope:{newsSite:{origin:'https://example.com'}}}},
    {mandate:{...mandate,trustScope:{claimIds:['C-pinned']}}}, {source:{...source,url:'https://example.com'}},
    {source:{...source,claimText:'A different claim'}}, {source:{...source,reviewHash:'0'.repeat(64)}}]) {
    assert.equal(await restarted.resolvePrivate({mandate,task,source,...changes}),null);
  }
});

for (const status of ['unknown','fail']) {
  test('a private ' + status + ' review yields no fact, survives restart and never falls through to global registration', async t => {
    const r = runtime(t,status);
    assert.deepEqual(await r.open()(r.request),[]);
    assert.deepEqual(await r.open()(r.request),[]);
    assert.equal(r.debits.length,1);
    assert.equal(r.requests.length,1);
    assert.deepEqual(r.publicRegistrations,[]);
  });
}

test('edited release bytes, inconsistent official metadata and an external task outcome stop before private review', async t => {
  const r = runtime(t);
  for (const changes of [{published_at:'2026-11-24T03:15:11Z'}, {body:'A different upstream note was edited after candidate selection.'},
    {url:'https://api.github.com/repos/other/project/releases/5823'}, {draft:true}]) {
    r.change({...release,...changes});
    await assert.rejects(r.open()(r.request),{code:'NEWS_COPY_REVIEW_SOURCE_CHANGED'});
  }
  await assert.rejects(r.open()({...r.request,task:{...task,requiredOutcomes:[...requiredOutcomes,{outcome:'public'}]}}),
    {code:'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE'});
  assert.deepEqual(r.debits,[]);
  assert.deepEqual(r.publicRegistrations,[]);
});

test('concurrent work on the same private evidence issues one model request and an exact receipt survives both reads', async t => {
  const r = runtime(t);
  const read = r.open();
  const [first, second] = await Promise.all([read(r.request),read(r.request)]);
  assert.ok(first[0].reviewedSource.claimSourceReview.hash);
  assert.deepEqual(first,second);
  assert.equal(r.requests.length,1);
  assert.equal(r.debits.length,1);
  assert.deepEqual(r.publicRegistrations,[]);
});

function boundSource(fact) {
  return {claimId:fact.claimId, sourceDigest:fact.sourceDigest, privateSourceScope:fact.privateSourceScope,
    url:fact.sourceUrl, label:fact.project+' · '+fact.version, publishedAt:fact.publishedAt, claimText:fact.text,
    excerptHash:fact.reviewedSource.sha256, reviewHash:fact.reviewedSource.claimSourceReview.hash};
}

test('v1 approved and pending orders retain their original identity and read back without latest evidence', async t => {
  for (const decision of ['pass', undefined]) {
    const r = runtime(t);
    const legacy = await r.legacy(decision);
    const pinnedBefore = legacy.pin();
    r.changeLatest(() => assert.fail('Old order must remain independently recoverable'));
    const [fact] = await r.open()(r.request);
    assert.equal(fact.claimId,legacy.claimId);
    assert.equal(fact.reviewedSource.claimSourceReview.hash,(await legacy.readOriginal()).evidenceHash);
    assert.deepEqual(await r.open().resolvePrivate({mandate,task,source:boundSource(fact)}),fact);
    assert.equal(legacy.pin(),pinnedBefore);
    assert.deepEqual(r.reads,[]);
    assert.equal(r.requests.length,1);
    assert.equal(r.debits.length,decision ? 0 : 1);
  }
});

test('only the v1 outstanding scope/freshness criterion can receive one new timestamped observation', async t => {
  const r = runtime(t);
  const legacy = await r.legacy(['pass','unknown']);
  const pinnedBefore = legacy.pin();
  const original = r.requests[0];
  r.advance(60_000);
  // The actual latest response arrives after the tag response and before the timestamp is captured.
  r.changeLatest(() => { r.advance(3_000); return Response.json(release); });
  const read = r.open();
  const [first, second] = await Promise.all([read(r.request),read(r.request)]);
  const [fact] = first;
  assert.deepEqual(first,second);
  assert.equal(r.debits.length,1);
  assert.equal(r.requests.length,2);
  const next = r.requests[1];
  assert.equal(next.subjectId,original.subjectId);
  assert.equal(next.subjectId,legacy.claimId);
  assert.notEqual(next.evidenceHash,original.evidenceHash);
  assert.equal(next.evidence.priorReview.evidenceHash,original.evidenceHash);
  assert.equal(next.evidence.priorReview.decision,'needs_evidence');
  assert.equal(next.evidence.priorReview.findings.find(f=>f.criterion==='criterion-2').status,'unknown');
  assert.ok(Date.parse(next.evidence.latestStable.observedAt) >= now + 63_000);
  assert.equal(next.evidence.officialRelease.published_at,release.published_at);
  assert.equal(next.evidence.latestStable.tag_name,release.tag_name);
  assert.equal(fact.reviewedSource.claimSourceReview.hash,next.evidenceHash);
  assert.equal(legacy.pin(),pinnedBefore);
  await assert.rejects(legacy.readOriginal(),error => error.code==='AI_APPROVAL_NEEDS_EVIDENCE' &&
    error.details.aiReview.evidenceHash===original.evidenceHash);
  const reads = r.reads.length;
  r.advance(300_000);
  assert.deepEqual(await r.open()(r.request),first);
  assert.deepEqual(await r.open().resolvePrivate({mandate,task,source:boundSource(fact)}),fact);
  assert.equal(await r.open().resolvePrivate({mandate,task,source:{...boundSource(fact),reviewHash:'0'.repeat(64)}}),null);
  assert.equal(r.debits.length,1);
  assert.equal(r.reads.length,reads);
});

test('a v1 rejection or unresolved claim evidence is preserved without a supplementary read or charge', async t => {
  for (const status of [['pass','fail'],['unknown','unknown'],['unknown','pass']]) {
    const r = runtime(t);
    await r.legacy(status);
    assert.deepEqual(await r.open()(r.request),[]);
    assert.deepEqual(await r.open()(r.request),[]);
    assert.deepEqual(r.reads,[]);
    assert.deepEqual(r.debits,[]);
    assert.equal(r.requests.length,1);
  }
});

test('a supplementary refusal or second needs-evidence decision is final for these frozen source bytes', async t => {
  for (const status of [['pass','fail'],['pass','unknown']]) {
    const r = runtime(t,status);
    await r.legacy(['pass','unknown']);
    assert.deepEqual(await r.open()(r.request),[]);
    r.advance(86400_000);
    assert.deepEqual(await r.open()(r.request),[]);
    assert.equal(r.debits.length,1);
    assert.equal(r.requests.length,2);
    assert.deepEqual(r.reads,[api+'tags/v1.2',api+'latest']);
  }
});

test('a supplementary order cannot use an unavailable, replaced, retagged or edited release', async t => {
  const r = runtime(t);
  await r.legacy(['pass','unknown']);
  r.changeLatest(() => new Response(null,{status:503}));
  await assert.rejects(r.open()(r.request),{code:'BOT_NEWS_SOURCES_UNAVAILABLE'});
  for (const changed of [{id:7777,url:api+'7777'}, {prerelease:true}, {draft:true}, {published_at:'2026-11-24T04:15:47Z'},
    {tag_name:'v1.3',html_url:release.html_url.replace('v1.2','v1.3')}, {body:release.body+' Extra upstream change.'}]) {
    r.changeLatest({...release,...changed});
    await assert.rejects(r.open()(r.request),{code:'NEWS_COPY_REVIEW_SOURCE_CHANGED'});
  }
  const reissued = {...release,id:7777,url:api+'7777'};
  r.change(reissued);
  r.changeLatest(reissued);
  await assert.rejects(r.open()(r.request),{code:'NEWS_COPY_REVIEW_SOURCE_CHANGED'});
  assert.deepEqual(r.debits,[]);
  assert.equal(r.requests.length,1);
});

test('a supplementary dispatch with an uncertain debit resumes its pinned order, without a second source observation', async t => {
  const r = runtime(t);
  await r.legacy(['pass','unknown']);
  let interrupted;
  await assert.rejects(r.open()({...r.request, runReview: async (input, run) => {
    interrupted = input;
    await run(input);
    throw Object.assign(new Error('interrupted before returning the reply'),{code:'ORIGINAL_COST_RECONCILIATION_REQUIRED'});
  }}),{code:'ORIGINAL_COST_RECONCILIATION_REQUIRED'});
  const [fact] = await r.open()(r.request);
  assert.equal(fact.claimId,interrupted.subjectId);
  assert.equal(fact.reviewedSource.claimSourceReview.hash,r.requests[1].evidenceHash);
  assert.deepEqual(r.debits,[]);
  assert.deepEqual(r.reads,[api+'tags/v1.2',api+'latest']);
  assert.equal(r.requests.length,2);
});

test('the numeric-time tag reader preserves the v1 injected adapter response', async () => {
  const urls = [];
  const metadata = await readPinnedNewsMetadata(releaseCandidate(project,release,now),now,async url => {
    urls.push(url);
    return Response.json(release);
  });
  const {body, ...identity} = release;
  assert.deepEqual(metadata,{endpoint:api+'tags/v1.2', ...identity});
  assert.deepEqual(urls,[api+'tags/v1.2']);
});
