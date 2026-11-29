import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { privateDirectory, putRecord, digest } from '../src/bot/files.mjs';
import { createPrivateNewsFacts } from '../src/bot/news-private-facts.mjs';
import { createNewsFactReader, readPinnedNewsMetadata, releaseCandidate } from '../src/bot/news-sources.mjs';
import { createAiApproval } from '../src/services/ai-approval.mjs';
import { TEXT_PRIMARY_MODEL } from '../src/model-routing/registry.mjs';

const project = 'openai/openai-agents-python';
const release = { id: 5823, draft: false, prerelease: false, tag_name: 'v1.2', published_at: '2026-11-24T03:15:47Z',
  url: 'https://api.github.com/repos/' + project + '/releases/5823',
  html_url: 'https://github.com/' + project + '/releases/tag/v1.2',
  body: 'Support a positional argument in the example agent integration.' };
const now = Date.parse('2026-11-28T21:00:00Z');
const requiredOutcomes = [{ id: 'daily-news-brief', outcome: 'result', channelId: null }];
const mandate = { id: 'mandate-A', objective: '每天只参考 https://github.com/' + project + ' 撰写 AI 更新内部简报。',
  dataMode: 'real', workMode: 'draft_only', state: 'active', trustScope: {sources: [], claimIds: []}, requiredOutcomes };
const task = { id: 'task-A', mandateId: mandate.id, dataMode: 'real', requiredOutcomes };

function runtime(t, status = 'pass') {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'bot-private-news-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const directory = privateDirectory(join(root, 'selection'));
  const requests = [], reads = [], debits = [], publicRegistrations = [];
  let upstream = release;
  const clock = () => now;
  const candidate = releaseCandidate(project, release, now);
  // This is the format that earlier workers froze before attempting global claim approval.
  putRecord(directory, digest(JSON.stringify([mandate.id, task.id])), { taskId:task.id, mandateId:mandate.id, candidates:[candidate] });
  const fetchImpl = (url, options) => {
    reads.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    return Response.json(upstream);
  };
  const model = {async completeTask(request) {
    const order = JSON.parse(request.messages[1].content);
    requests.push(order);
    const decision = {pass:'approve', unknown:'needs_evidence', fail:'reject'}[status];
    const modelId = TEXT_PRIMARY_MODEL.officialModelId;
    return { value: {decision, rationale:'Checked each condition against the supplied evidence.',
      findings:Object.keys(order.criteria).map(criterion => ({criterion, status, reason:'Checked the exact signed scope.'})) },
      receipt: {schemaVersion:'workloom.model-receipt/v1', policy:{scene:'approval.decision'}, requestedModel:modelId,
        returnedModel:modelId, finishReason:'stop', responseId:'private-review-test', requestHash:'a'.repeat(64),
        responseHash:'b'.repeat(64), wireSha256:'c'.repeat(64), policyHash:'d'.repeat(64),
        usage:{inputTokens:12,outputTokens:8,totalTokens:20}} };
  }};
  const runReview = (input, work) => { debits.push(input); return work(input); };
  const request = { mandate, task, runReview };
  const open = () => {
    const approval = createAiApproval({directory:privateDirectory(join(root, 'reviewer')),model,clock:()=>new Date(now)});
    const privateFacts = createPrivateNewsFacts({ directory:privateDirectory(join(root, 'private-facts')), approval,clock,
      readMetadata:(c, at) => readPinnedNewsMetadata(c, at, fetchImpl) });
    return createNewsFactReader({directory, mode:'real', matchesContract:()=>true, clock, privateFacts, fetchImpl,
      usedUrls:()=>new Set(), register(c) { publicRegistrations.push(c); return null; }, resolveClaims:()=>[]});
  };
  return {open, request, requests, reads, debits, publicRegistrations, change: next => {upstream = next;}};
}

test('an existing frozen source is independently reviewed for the exact private task, read back and restored after restart', async t => {
  const r = runtime(t);
  const [fact] = await r.open()(r.request);
  assert.ok(fact);
  assert.equal(r.requests.length,1);
  assert.equal(r.debits.length,1);
  assert.deepEqual(r.publicRegistrations,[]);
  assert.deepEqual(r.reads,['https://api.github.com/repos/' + project + '/releases/tags/v1.2']);
  const order = r.requests[0];
  assert.match(fact.claimId,/^PN-[a-f0-9]{36}$/u);
  assert.equal(fact.reviewedSource.claimSourceReview.hash,order.evidenceHash);
  assert.equal(order.evidence.officialRelease.published_at,release.published_at);
  assert.equal(order.evidence.officialRelease.url,release.url);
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
  assert.equal(r.reads.length,1);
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
  assert.deepEqual(r.publicRegistrations,[]);
});
