import test from 'node:test';
import assert from 'node:assert/strict';
import { verify } from 'node:crypto';
import { mkdtempSync, realpathSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createNewsSubmission } from '../src/bot/news-submission.mjs';
import { buildNewsBrief, websiteEditionFor } from '../src/bot/news-brief.mjs';
import { identifySourceCandidate } from '../src/bot/sources.mjs';
import { privateNewsClaimId } from '../src/bot/news-scoped-facts.mjs';
import { openIntentJournal, privateDirectory } from '../src/bot/files.mjs';
import { createBotCore } from '../src/bot/core.mjs';
import { createBotOperations, runBotStep } from '../src/bot/operations.mjs';
import { hashObject, hashText } from '../src/domain/hash.mjs';

const issueTime = Date.parse('2026-11-29T03:00:00Z'), origin = 'https://publisher.example.com';
const owner = {role:'owner',workspaceId:'single',projectId:'test',actorId:'owner'};
const worker = {...owner,role:'worker',actorId:'worker'};
const objective = '每天写一篇 AI BOT 最新资讯，配图后发布';
const fact = { claimId:'C-official-fixture',state:'approved', sourceDigest:hashText('source'), project:'example/agent',version:'v1',
  sourceUrl:'https://github.com/example/agent/releases/tag/v1',publishedAt:new Date(issueTime).toISOString() };
const excerpt = 'A disconnected job can now resume from its previous cursor.';
fact.reviewedSource = {claimId:fact.claimId,registeredClaimUrl:fact.sourceUrl,excerpt,sha256:hashText(excerpt),claimSourceReview:{hash:hashText('review')}};
const copy = {title:'中断的任务可以继续了',intro:'恢复动作现在能够沿用上一次留下的处理进度。',
  sections:[{claimId:fact.claimId,heading:'断线后继续处理',body:'本次发行记录说明任务可以从断线前的进度继续。部署时可选择一项测试任务，中断连接后核对恢复位置。',points:[excerpt]}]};
const brief = buildNewsBrief({facts:[fact],now:issueTime,copy});
const snapshotHash = hashText('signed station snapshot');
const url = origin+'/articles/fixture';
const article = '<article class="reading-page" data-public-release="REL-one" data-snapshot-hash="'+snapshotHash+
  '" data-news-brief-hash="'+hashObject(brief)+'"><h1>'+brief.title+'</h1></article>';

function privateIssue(scope) {
  const project = 'anthropics/claude-code';
  const sourceUrl = 'https://github.com/' + project + '/releases/tag/v1';
  const { sourceDigest } = identifySourceCandidate({ sourceUrl, text:excerpt, sourceExcerpt:excerpt });
  const claimId = privateNewsClaimId(scope, sourceDigest);
  const source = { ...fact, project, sourceUrl, text:excerpt, sourceDigest, claimId, privateSourceScope:scope,
    reviewedSource:{ ...fact.reviewedSource, claimId, registeredClaimUrl:sourceUrl } };
  const notes = { ...copy, title:'Claude Code 现在可以继续之前的任务', sections:[{...copy.sections[0], claimId}] };
  return { source, notes, build:privateSourceScope => buildNewsBrief({ facts:[source], copy:notes, now:issueTime, privateSourceScope }) };
}

test('a private source is bound to its task and cannot be converted, signed or charged for public submission', async t => {
  const scope = { mandateId:'mandate-' + 'a'.repeat(40), taskId:'task-' + 'b'.repeat(42) };
  const { build } = privateIssue(scope);
  const draft = build(scope);
  assert.equal(draft.schema, 'pengmanager.private-news-brief/v1');
  assert.deepEqual(draft.privateSourceScope, scope);
  assert.deepEqual(draft.sources[0].privateSourceScope, scope);
  assert.equal(draft.figure.entries[0].label, 'anthropics/claude-code');
  assert.match(draft.title, /Claude Code/u);
  assert.equal(build(undefined), null);
  assert.equal(build({ ...scope, taskId: 'task-' + 'c'.repeat(42) }), null);
  const { digest, privateSourceScope, ...unbound } = draft;
  unbound.sources = unbound.sources.map(({ privateSourceScope, ...source }) => source);
  const withoutMarkers = { ...unbound, digest:hashObject(unbound) };
  const relabeled = { ...unbound, schema:'pengmanager.news-brief/v1' };
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'private-news-edition-'));
  t.after(() => rmSync(directory, { recursive:true, force:true }));
  const site = createNewsSubmission({ directory, origin, clock:()=>issueTime, send:assert.fail });
  const mandate = { id:scope.mandateId, state:'active', objective,
    trustScope:{ newsSite:{ ...site.describe(scope.mandateId,true), reviewLimitMinor:50 } } };
  const task = { id:scope.taskId, mandateId:scope.mandateId, title:objective,
    requiredOutcomes:[{outcome:'public'}], triggerKey:'quick-task:initial' };
  for (const item of [draft, withoutMarkers, { ...relabeled, digest:hashObject(relabeled) }]) {
    assert.equal(websiteEditionFor(item), null);
    const result = await site.submit({ mandate, task, brief:item, availableMinor:50,
      assertAuthorized:assert.fail, reserve:assert.fail });
    assert.equal(result.code, 'NEWS_SITE_SCOPE_CHANGED');
    assert.equal(site.readOrder(mandate.id,task.id), null);
  }
});

test('a restarted private task restores its original scoped approval and keeps official names', async t => {
  let now = issueTime, scanCount = 0, restoreCount = 0, composeCount = 0, reviewCount = 0;
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'private-news-resume-'));
  const journal = openIntentJournal(privateDirectory(join(directory,'journal')), { primaryDirectory:directory, requireSeparateVolume:false });
  const config = { mode:'real', dbPath:join(directory,'bot.sqlite'), clock:() => now, journal };
  let core = createBotCore(config);
  t.after(() => { core.close(); rmSync(directory,{ recursive:true, force:true }); });
  const internal = '每天写一篇 AI BOT 最新资讯，配图，仅供内部使用。';
  const { taskId, mandateId } = core.createQuickTask({ objective:internal, requestId:'private-issue-restart' }, owner);
  const scope = { mandateId, taskId };
  const { source, notes } = privateIssue(scope);
  const readNewsFacts = async () => { scanCount++; return [source]; };
  readNewsFacts.resolvePrivate = async input => {
    restoreCount++;
    assert.equal(input.task.id, taskId);
    assert.equal(input.mandate.id, mandateId);
    assert.equal(input.source.reviewHash, source.reviewedSource.claimSourceReview.hash);
    return source;
  };
  const operations = createBotOperations({ mode:'real', clock:()=>now, modelReady:true, perRequestMetering:true, readNewsFacts,
    native:{ mode:'real', resolveClaims:assert.fail, composeNewsNotes() { composeCount++; return { value:notes }; },
      readNewsCopyReviewSources({facts}) {
        if (!restoreCount) throw Object.assign(new Error('temporary source readback unavailable'), { code:'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE' });
        return facts.map(row => ({...row, releaseBodyHash:hashText(excerpt)}));
      },
      reviewNewsNotes() { reviewCount++; return {value:notes}; } } });
  const work = async () => {
    await runBotStep(core, operations, core.claim({taskId},worker),worker);
    return core.getTask(taskId,owner);
  };
  const pending = await work();
  assert.equal(pending.steps[0].output.code, 'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE');
  assert.deepEqual(pending.steps[0].output.newsDraft.privateSourceScope, scope);
  core.close();
  core = createBotCore(config);
  now = pending.steps[0].dueAt;
  const completed = await work();
  assert.equal(completed.state, 'succeeded');
  const result = completed.steps[0].output.newsBrief;
  assert.match(result.title, /Claude Code/u);
  assert.equal(result.figure.entries[0].label, 'anthropics/claude-code');
  assert.deepEqual([scanCount,restoreCount,composeCount,reviewCount], [1,1,1,1]);
  const other = core.createQuickTask({objective:internal, requestId:'other-private-scope'},owner);
  const lease = core.claim({taskId:other.taskId},worker);
  assert.throws(() => core.report({id:lease.id,epoch:lease.epoch,status:'succeeded',output:{newsBrief:result}},worker),
    { code:'NEWS_BRIEF_INVALID' });
});

test('a signed submission uses one durable identity and envelope, the exact station receipt and independent anonymous HTML', async t => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()),'bot-publisher-test-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  let now=issueTime, phase='processing', grant, postCount=0, reads=0, sealed, editorCalls=0;
  let currentPage=article;
  const send = async (target,body,check) => {
    if (!body) { assert.equal(target.href,url); reads++; return {status:200,type:'text/html',body:currentPage}; }
    await check();
    assert.equal(target.href,origin+'/api/editorial/inbox/briefs');
    const submission = JSON.parse(body);
    const {signature,...payload} = submission;
    assert.ok(verify(null,Buffer.from(hashObject(payload)),grant.publicKey,Buffer.from(signature,'base64url')));
    if (sealed) assert.equal(body,sealed);
    sealed=body;
    postCount++;
    const receipt = {schema:'pengmanager.news-receipt/v1',state:phase,mandateId:submission.mandateId,taskId:submission.taskId,
      briefHash:hashObject(submission.brief),cost:phase==='public_verified'
        ? {currency:'CNY',state:'settled',actualMinor:7,receiptRef:hashText('real-shaped site cost receipt')}
        : {currency:'CNY',state:'pending'},url,releaseId:'REL-one',snapshotHash};
    return {status:200,type:'application/json',body:JSON.stringify(receipt)};
  };
  const open = () => createNewsSubmission({directory,origin,send,clock:()=>now});
  let site=open();
  const core=createBotCore({clock:()=>now,readNewsPublication:(...args)=>site.readVerified(...args),readNewsOrder:(...args)=>site.readOrder(...args)});
  t.after(core.close);
  const {mandateId,taskId}=core.createQuickTask({objective,requestId:'signed-news-issue'},owner);
  const operations=()=>createBotOperations({clock:()=>now,mode:'fixture',newsSite:site,readNewsFacts:async()=>[fact],
    native:{mode:'fixture',composeNewsNotes:async()=>{editorCalls++;return {value:copy};}}});
  async function work() {
    const step=core.claim({taskId},worker);
    assert.ok(step);
    await runBotStep(core,operations(),step,worker);
    return core.getTask(taskId,owner);
  }
  assert.equal((await work()).state,'waiting_input');
  grant=site.describe(mandateId,true);
  assert.match(grant.publicKey,/BEGIN PUBLIC KEY/u);
  assert.match(grant.fingerprint,/^[a-f0-9]{64}$/u);
  const keyFile=readdirSync(join(directory,'keys'))[0];
  assert.equal(statSync(join(directory,'keys',keyFile)).mode & 0o777,0o600);
  const updated=core.configureNewsSite(mandateId,{origin,idempotencyKey:'bind-owned-domain',expectedRevision:1},
    {origin,fingerprint:grant.fingerprint,reviewLimitMinor:120},owner);
  assert.equal(updated.revision,2);
  assert.equal((await work()).steps[0].output.code,'NEWS_SITE_RECEIPT_PENDING');
  assert.equal(core.outcomes(mandateId,owner).counts.fixturePublicVerified,0);
  assert.equal(core.getBudget(mandateId,owner).reservedMinor,120);
  site=open();
  assert.equal(site.describe(mandateId).fingerprint,grant.fingerprint);
  now+=31000; phase='public_verified'; currentPage=article.replace('REL-one','REL-wrong');
  assert.equal((await work()).steps[0].output.code,'NEWS_SITE_READBACK_PENDING');
  assert.equal(core.outcomes(mandateId,owner).counts.fixturePublicVerified,0);
  now=core.getTask(taskId,owner).steps[0].dueAt; currentPage=article;
  const completed=await work();
  assert.equal(completed.state,'succeeded');
  const outcomes=core.outcomes(mandateId,owner);
  assert.equal(outcomes.newsPublications[0].url,url);
  assert.equal(outcomes.newsPublications[0].briefHash,hashObject(brief));
  assert.equal(outcomes.counts.publicVerified,0);
  assert.equal(outcomes.counts.fixturePublicVerified,1);
  assert.equal(outcomes.counts.fulfilled,2);
  assert.equal(outcomes.budget.spentMinor,7);
  assert.equal(outcomes.budget.reservedMinor,0);
  assert.equal(core.listCosts(owner,mandateId).length,1);
  assert.equal(postCount,3);
  assert.equal(reads,2);
  assert.equal(editorCalls,1);
});

test('absent or expired bindings, changed target scopes and mismatched receipts cannot trigger or satisfy publication', async t=>{
  const directory=mkdtempSync(join(realpathSync(tmpdir()),'bot-publisher-negative-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  for(const value of ['http://publisher.example.com','https://127.0.0.1','https://publisher.example.com/path']) {
    assert.throws(()=>createNewsSubmission({directory,origin:value}));
  }
  let requests=0, response='{}', now=issueTime;
  const site=createNewsSubmission({directory,origin,clock:()=>now,send:async()=>{
    requests++;return {status:200,type:'application/json',body:response};
  }});
  const mandate={id:'M-site',objective,state:'active',trustScope:{},expiresAt:issueTime+1000};
  const task={id:'T-site',title:objective,triggerKey:'schedule:'+issueTime,mandateId:mandate.id,deadlineAt:issueTime+1000,requiredOutcomes:[{outcome:'public'}]};
  const submit=()=>site.submit({task,mandate,brief,availableMinor:0,assertAuthorized:()=>{}});
  assert.equal((await submit()).code,'NEWS_PUBLICATION_TARGET_REQUIRED');
  const key=site.describe(mandate.id,true);
  mandate.trustScope.newsSite={origin,fingerprint:key.fingerprint,reviewLimitMinor:0};
  assert.equal((await submit()).code,'NEWS_SITE_RECEIPT_MISMATCH');
  response=JSON.stringify({schema:'pengmanager.news-receipt/v1',taskId:task.id,mandateId:mandate.id,briefHash:hashObject(brief),
    state:'public_verified',cost:{state:'settled',currency:'CNY',actualMinor:0,receiptRef:hashText('free')},url:'https://another.example.com/wrong',releaseId:'REL-one',snapshotHash});
  assert.equal((await submit()).code,'NEWS_SITE_RECEIPT_MISMATCH');
  now+=2000;
  assert.equal((await submit()).code,'NEWS_SITE_GRANT_EXPIRED');
  assert.equal(requests,2);
});

test('adding only the target while an issue is being written keeps its signed content budget; a later budget change fences it', t=>{
  const core=createBotCore({clock:()=>issueTime});
  t.after(core.close);
  const {mandateId,taskId}=core.createQuickTask({objective,requestId:'bind-during-edit'},owner);
  const step=core.claim({taskId},worker);
  const second=core.configureNewsSite(mandateId,{origin,expectedRevision:1,idempotencyKey:'target-while-editing'},
    {origin,fingerprint:'a'.repeat(64),reviewLimitMinor:80},owner);
  const reserve=key=>core.reserveCost({id:step.id,epoch:step.epoch,requestKey:key,provider:'fixture-editor',currency:'CNY',reservedMinor:2},worker);
  const charge=reserve('original-editor-cost');
  assert.equal(core.markCostDispatched({id:step.id,epoch:step.epoch,costId:charge.id},worker).execute,true);
  core.settleCost({costId:charge.id,status:'settled',actualMinor:1,providerRef:'original-editor-usage',evidenceRef:'fixture-receipt'},worker);
  core.renewMandate(mandateId,{expectedRevision:second.revision,idempotencyKey:'changed-editor-budget',mandate:{
    budget:{currency:'CNY',limitMinor:15,windowMs:7*86400000}}},owner);
  assert.throws(()=>reserve('changed-authority-charge'),{code:'COST_AUTHORIZATION_STALE'});
});


test('a legacy private brief links its separate public edition, while an already signed brief replays byte for byte', async t => {
  const {digest,...original} = brief;
  const legacyArticle = {...original,title:'OpenAI 的断线任务可以继续了'};
  const legacy = {...legacyArticle,digest:hashObject(legacyArticle)};
  for (const alreadySigned of [false,true]) {
    const directory = mkdtempSync(join(realpathSync(tmpdir()),'bot-publisher-legacy-'));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    let sealed, calls = 0;
    const edition = alreadySigned ? legacy : websiteEditionFor(legacy);
    const send = async (target,body) => {
      if (!body) {
        const html = article.replace(hashObject(brief),hashObject(edition));
        return {status:200,type:'text/html',body:html};
      }
      const submitted = JSON.parse(body);
      if (sealed) assert.equal(body,sealed);
      sealed = body;
      assert.deepEqual(submitted.brief,edition);
      const receipt = {schema:'pengmanager.news-receipt/v1',state:'public_verified',
        mandateId:submitted.mandateId,taskId:submitted.taskId,briefHash:hashObject(edition),releaseId:'REL-one',url,snapshotHash,
        cost:{state:'settled',currency:'CNY',actualMinor:0,receiptRef:hashText('zero-fee-receipt')}};
      return {status:200,type:'application/json',body:JSON.stringify(receipt)};
    };
    const mode = alreadySigned ? 'real' : 'fixture';
    const journal = alreadySigned ? openIntentJournal(privateDirectory(join(directory,'journal')),
      { primaryDirectory:directory, requireSeparateVolume:false }) : undefined;
    let site=createNewsSubmission({directory,origin,clock:()=>issueTime,send});
    const core=createBotCore({mode,journal,clock:()=>issueTime,readNewsPublication:(...args)=>site.readVerified(...args),readNewsOrder:(...args)=>site.readOrder(...args)});
    t.after(core.close);
    const {mandateId,taskId}=core.createQuickTask({objective,requestId:'legacy-signed-'+alreadySigned},owner);
    const first=core.claim({taskId},worker);
    core.report({id:first.id,epoch:first.epoch,status:'waiting_input',
      output:{newsBrief:legacy,code:'NEWS_PUBLICATION_TARGET_REQUIRED',dataMode:mode}},worker);
    const key=site.describe(mandateId,true);
    core.configureNewsSite(mandateId,{origin,expectedRevision:1,idempotencyKey:'bind-fixture'},
      {origin,fingerprint:key.fingerprint,reviewLimitMinor:alreadySigned ? 0 : 120},owner);
    if (alreadySigned) {
      const mandate=core.getMandate(mandateId,owner),task=core.getTask(taskId,owner);
      site=createNewsSubmission({directory,origin,clock:()=>issueTime,send:async (_target,body)=>{
        sealed=body;
        return {status:503,type:'application/json',body:'{}'};
      }});
      assert.equal((await site.submit({mandate,task,brief:legacy,assertAuthorized:()=>{},availableMinor:0})).code,'NEWS_SITE_RECEIPT_PENDING');
      site=createNewsSubmission({directory,origin,clock:()=>issueTime,send});
    }
    const ops=createBotOperations({clock:()=>issueTime,mode,newsSite:site,
      readNewsFacts:async()=>{calls++;return [fact];},native:{mode,composeNewsNotes:async()=>{calls++;return {value:copy};}}});
    await runBotStep(core,ops,core.claim({taskId},worker),worker);
    const task=core.getTask(taskId,owner), output=task.steps[0].output;
    assert.equal(task.state,'succeeded');
    assert.deepEqual(output.newsBrief,legacy);
    assert.equal(output.newsPublication.digest,edition.digest);
    assert.equal(output.newsReaderReview,undefined);
    if (!alreadySigned) {
      assert.deepEqual(output.publicationEdition,edition);
      assert.equal(edition.originalDigest,legacy.digest);
      assert.match(edition.title,/大模型服务商/u);
    } else assert.equal(output.publicationEdition,undefined);
    assert.equal(calls,0);
  }
});

test('a private issue uses the reviewed copy and resumes an unavailable source without composing twice', async t => {
  let now = issueTime, compositions = 0, reviews = 0, reads = 0;
  const core = createBotCore({ clock:() => now });
  t.after(core.close);
  const { taskId } = core.createQuickTask({ objective:'每天写一篇 AI BOT 最新资讯，配图，仅供内部使用。', requestId:'reviewed-private' }, owner);
  const candidate = { ...fact, text:excerpt, sourceExcerpt:excerpt };
  const identity = identifySourceCandidate(candidate);
  const source = { ...candidate, claimId:identity.id, sourceDigest:identity.sourceDigest,
    reviewedSource:{ ...fact.reviewedSource, claimId:identity.id } };
  const draft = { ...copy, sections:copy.sections.map(section => ({ ...section, claimId:identity.id })) };
  const title = '断线之后，任务可从已保存的位置继续';
  const operations = createBotOperations({ clock:() => now, mode:'fixture', readNewsFacts:async () => [source],
    native:{ mode:'fixture', resolveClaims:async () => [source], composeNewsNotes:async () => { compositions++; return { value:draft }; },
      readNewsCopyReviewSources:async ({ facts }) => {
        if (++reads === 1) throw Object.assign(new Error('temporary source outage'), { code:'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE' });
        return facts.map(row => ({ ...row, releaseBodyHash:hashText(excerpt) }));
      },
      reviewNewsNotes:async () => { reviews++; return { value:{ ...draft, title } }; } } });
  const run = async () => {
    await runBotStep(core, operations, core.claim({ taskId }, worker), worker);
    return core.getTask(taskId, owner);
  };
  const pending = await run();
  assert.equal(pending.steps[0].output.code, 'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE');
  assert.ok(pending.steps[0].output.newsDraft);
  assert.equal(pending.steps[0].output.newsBrief, undefined);
  now = pending.steps[0].dueAt;
  const completed = await run();
  assert.equal(completed.state, 'succeeded');
  assert.equal(completed.steps[0].output.newsBrief.title, title);
  assert.equal(compositions, 1);
  assert.equal(reviews, 1);
  assert.equal(reads, 2);
});


test('owner direct applies to scoped scheduled issues, signs the zero site-review budget and preserves legacy envelopes', async t => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()),'bot-owner-direct-test-'));
  t.after(() => rmSync(directory,{recursive:true,force:true}));
  const productObjective = '每天以产品经理市场选题写一篇 AI BOT 资讯，配图后发布';
  const mandateId = 'mandate-' + 'a'.repeat(40);
  const directTask = { id:'task-' + 'b'.repeat(42), mandateId, title:productObjective,
    requiredOutcomes:[{outcome:'public'}], triggerKey:'schedule:' + issueTime };
  const legacyTask = { ...directTask, id:'task-' + 'c'.repeat(42), triggerKey:'quick-task:initial' };
  const orderBytes = new Map();
  let grant, wrongMode = false, ready = false;
  const send = async (target,body) => {
    if (!body) return {status:200,type:'text/html',body:article};
    const {signature,...payload} = JSON.parse(body);
    assert.ok(verify(null,Buffer.from(hashObject(payload)),grant.publicKey,Buffer.from(signature,'base64url')));
    if (orderBytes.has(payload.taskId)) assert.equal(body,orderBytes.get(payload.taskId));
    orderBytes.set(payload.taskId,body);
    return {status:200,type:'application/json',body:JSON.stringify({
      schema:'pengmanager.news-receipt/v1',taskId:payload.taskId,mandateId,briefHash:hashObject(brief),
      ...(!wrongMode && { publicationMode:payload.publicationMode }), state:ready ? 'public_verified':'processing',
      cost:ready ? {currency:'CNY',state:'settled',actualMinor:0,receiptRef:hashText('no site review')} : {currency:'CNY',state:'pending'},
      releaseId:'REL-one',snapshotHash,url,
    })};
  };
  const open = directMandateIds => createNewsSubmission({directory,origin,clock:()=>issueTime,send,directMandateIds});
  let site = open(mandateId);
  grant = site.describe(mandateId,true);
  const mandate = {id:mandateId,state:'active',objective:productObjective,trustScope:{newsSite:{...grant,reviewLimitMinor:70}}};
  const submit = (task, reserve = assert.fail, ownerDirect = task.id === directTask.id) => site.submit({mandate,task,brief,reserve,settle:assert.fail,ownerDirect,
    availableMinor:70,assertAuthorized:async()=>{}});
  assert.equal((await submit(legacyTask,async()=>({costId:'legacy-hold'}))).state,'retry');
  assert.equal(JSON.parse(orderBytes.get(legacyTask.id)).publicationMode,undefined);
  assert.equal(JSON.parse(orderBytes.get(legacyTask.id)).budget.limitMinor,70);
  const ordinaryPlan = {...directTask,id:'task-' + 'd'.repeat(42)};
  assert.equal((await submit(ordinaryPlan,async()=>({costId:'still-ordinary'}),false)).state,'retry');
  assert.equal(JSON.parse(orderBytes.get(ordinaryPlan.id)).publicationMode,undefined);
  assert.equal((await submit(ordinaryPlan,async()=>({costId:'still-ordinary'}),true)).state,'retry');
  assert.equal((await submit(directTask)).state,'retry');
  assert.equal(JSON.parse(orderBytes.get(directTask.id)).publicationMode,'owner_direct');
  assert.equal(JSON.parse(orderBytes.get(directTask.id)).budget.limitMinor,0);
  site = open('');
  assert.equal((await submit(directTask)).code,'NEWS_DIRECT_AUTHORIZATION_DISABLED');
  site = open(mandateId);
  wrongMode = true;
  assert.equal((await submit(directTask)).code,'NEWS_SITE_RECEIPT_MISMATCH');
  wrongMode = false;
  ready = true;
  const result = await submit(directTask,assert.fail,false);
  assert.equal(result.state,'public_verified');
  assert.equal(result.cost.actualMinor,0);
});


test('the scheduled product-manager editorial runs one source discovery and one writer before its explicit direct submission', async t => {
  const localObjective = '每天以产品经理市场选题写一篇 AI BOT 最新资讯，配图后自动发布到官网。';
  const directory = mkdtempSync(join(realpathSync(tmpdir()),'bot-owner-direct-pipeline-'));
  const journal = openIntentJournal(privateDirectory(join(directory,'journal')), {primaryDirectory:directory,requireSeparateVolume:false});
  const core = createBotCore({mode:'real',clock:()=>issueTime,dbPath:join(directory,'bot.sqlite'),journal});
  t.after(() => { core.close(); rmSync(directory,{recursive:true,force:true}); });
  const mandate = core.createMandate({objective:localObjective,idempotencyKey:'product-manager-direct-mandate',timeZone:'Asia/Shanghai',
    schedule:{startsAt:issueTime+60_000,intervalMs:86_400_000},budget:{currency:'CNY',limitMinor:50}},owner);
  const fingerprint = 'a'.repeat(64);
  core.configureNewsSite(mandate.id,{origin,expectedRevision:1,idempotencyKey:'product-manager-website'},
    {origin,fingerprint,reviewLimitMinor:0},owner);
  const task = core.runToday(mandate.id,{idempotencyKey:'market-column-today'},owner);
  const counts = { fact:0, writer:0, site:0 };
  const newsSite = {
    origin,
    describe(id) { assert.equal(id,mandate.id); return {fingerprint}; },
    allowsDirectPublication:id => id === mandate.id,
    readOrder:() => null,
    async submit(input) {
      counts.site++;
      assert.equal(input.ownerDirect,true);
      assert.equal(input.brief.digest,brief.digest);
      return {state:'retry',code:'NEWS_SITE_RECEIPT_PENDING'};
    },
  };
  const operations = createBotOperations({mode:'real',clock:()=>issueTime,modelReady:true,perRequestMetering:true,newsSite,
    async readNewsFacts({productEditorial,requirePublicReleaseQuote}) {
      counts.fact++;
      assert.equal(productEditorial,true);
      assert.equal(requirePublicReleaseQuote,false);
      return [fact];
    },
    native:{mode:'real',async composeNewsNotes({productEditorial,objective}) {
      counts.writer++;
      assert.equal(productEditorial,true);
      assert.equal(objective,localObjective);
      return {value:copy};
    },reviewNewsNotes:assert.fail,prepareNewsReaderVerdict:assert.fail} });
  const leased = core.claim({taskId:task.id},worker);
  assert.ok(leased);
  await runBotStep(core,operations,leased,worker);
  const readback = core.getTask(task.id,owner).steps[0].output;
  assert.equal(readback.code,'NEWS_SITE_RECEIPT_PENDING');
  assert.equal(readback.newsProductEditorialVersion,1);
  assert.match(readback.newsProductEditorialScope,/^[a-f0-9]{64}$/u);
  assert.deepEqual(counts,{fact:1,writer:1,site:1});
});
