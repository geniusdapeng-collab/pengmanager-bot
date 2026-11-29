import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNewsFactReader, releaseCandidate } from '../src/bot/news-sources.mjs';
import { digest } from '../src/bot/files.mjs';
import { identifySourceCandidate } from '../src/bot/sources.mjs';

const now = Date.parse('2026-01-12T10:00:00Z');
const project = 'openai/openai-agents-python';
const scope = { id: 'mandate-test', state: 'active', trustScope: { sources: [], claimIds: [] } };
const requiredOutcomes = [{ id: 'daily-news-brief', outcome: 'result' }];
const task = { id: 'task-digest', mandateId: scope.id, requiredOutcomes, dataMode: 'real' };
const request = { mandate: scope, task, runReview() {} };

function release(repo = project, changes = {}) {
  return { draft: false, prerelease: false, tag_name: 'v2.7.0', published_at: '2026-01-12T01:02:00Z',
    html_url: 'https://github.com/' + repo + '/releases/tag/v2.7.0',
    body: '## Changes\n- Preserve the original answer when a cancelled background run is resumed.',
    ...changes };
}

function reader(t, extra = {}) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'bot-news-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const byId = new Map();
  const calls = [];
  const options = { directory, mode: 'real', clock: () => now, matchesContract: () => true,
    fetchImpl: async (url, init) => {
      calls.push(url); assert.equal(init.redirect, 'error'); assert.equal(init.headers.Authorization, undefined);
      const repo = new URL(url).pathname.split('/').slice(2, 4).join('/');
      return Response.json(release(repo));
    },
    usedUrls: () => new Set(),
    register: async (c, review) => {
      assert.equal(review, request.runReview);
      const {id,sourceDigest} = identifySourceCandidate(c);
      byId.set(id, { claimId: id, state:'approved', text: c.text, sourceUrl: c.sourceUrl, reviewedSource: {
        claimId: id, registeredClaimUrl: c.sourceUrl, excerpt: c.sourceExcerpt, sha256: digest(c.sourceExcerpt), claimSourceReview: {hash:'a'.repeat(64)} } });
      return { claimId:id, sourceDigest };
    },
    resolveClaims: ids => ids.map(id => byId.get(id)).filter(Boolean), ...extra };
  return { read: createNewsFactReader(options), calls, options };
}

test('only dated, substantive stable release notes from the exact canonical repository/tag can become candidates', () => {
  const r = releaseCandidate(project, release(), now);
  assert.equal(r.version, 'v2.7.0');
  assert.equal(r.publishedAt, '2026-01-12T01:02:00.000Z');
  assert.ok(r.sourceExcerpt.includes(release().body));
  assert.ok(r.text.includes('Preserve the original answer'));
  for (const changes of [{draft:true}, {prerelease:true}, {draft:undefined}, {published_at:null}, {published_at:'2026-01-03T00:00:00Z'},
    {published_at:'2026-01-12T11:00:00Z'}, {html_url:'https://github.com/example/fork/releases/tag/v2.7.0'},
    {html_url:release().html_url + '?other=true'}, {tag_name:'other'}, {body:'## Release\n[Full changelog](https://github.com/example)'}]) {
    assert.equal(releaseCandidate(project, release(project, changes), now), null, JSON.stringify(changes));
  }
  const lang = 'langchain-ai/langgraph';
  assert.ok(releaseCandidate(lang, release(lang,{tag_name:'cli==0.2',html_url:'https://github.com/'+lang+'/releases/tag/cli%3D%3D0.2'}), now));
});

test('news task freezes its source selection across restart, avoids delivered URLs and requires exact review readback', async t => {
  const { read, calls, options } = reader(t, { usedUrls: () => new Set([release().html_url]) });
  const first = await read(request);
  assert.equal(first.length, 2);
  assert.ok(first.every(fact => fact.sourceUrl !== release().html_url && fact.project && fact.version && fact.reviewedSource));
  assert.equal(new Set(first.map(f=>f.project)).size, 2);
  const count = calls.length;
  assert.deepEqual(await createNewsFactReader(options)(request), first);
  assert.equal(calls.length, count);
  assert.deepEqual(await createNewsFactReader({...options,resolveClaims:()=>[]})(request), []);
});

test('offline/invalid upstream is retryable without freezing an empty selection; fixture and restricted tasks never read outside their scope', async t => {
  const fixture = reader(t,{mode:'fixture'}); assert.deepEqual(await fixture.read(request), []); assert.equal(fixture.calls.length,0);
  const scoped = reader(t);
  for (const narrowed of [{sources:['manual']}, {claimIds:['C-one']}]) {
    await assert.rejects(scoped.read({...request,mandate:{...scope,trustScope:narrowed}}), { code:'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE' });
  }
  assert.deepEqual(await scoped.read({...request,task:{...task,requiredOutcomes:[]}}), []);
  assert.equal(scoped.calls.length,0);
  let online = false;
  let time = now;
  const {read} = reader(t, {clock: () => time, fetchImpl: async url => online
    ? Response.json(release(new URL(url).pathname.split('/').slice(2,4).join('/')))
    : new Response(null,{status:503})});
  await assert.rejects(read(request), {code:'BOT_NEWS_SOURCES_UNAVAILABLE'});
  online = true; time += 15 * 60_000;
  assert.equal((await read(request)).length, 2);
});

test('a named official repository narrows the only network request, unknown and mixed scopes fail closed', async t => {
  const r = reader(t);
  const one = { ...scope, objective: 'AI BOT 日报，仅根据 https://github.com/langfuse/langfuse，今天更新了什么？' };
  const [fact] = await r.read({...request, mandate:one});
  assert.equal(fact.project,'langfuse/langfuse');
  assert.deepEqual(r.calls,['https://api.github.com/repos/langfuse/langfuse/releases/latest']);
  for (const objective of ['AI BOT 日报，仅根据 new/org', 'AI BOT 日报，langfuse/langfuse 以及 news.invalid/other',
    'AI BOT daily: https://github.com/langfuse/langfuse/pull/1', 'AI BOT 日报，请核实 https://unrelated.example/']) {
    await assert.rejects(r.read({...request, mandate:{...scope,objective}}), { code:'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE' });
  }
  assert.equal(r.calls.length,1);
  const plain = reader(t);
  assert.equal((await plain.read({...request, mandate:{...scope,objective:'AI BOT 日报，读 OPENAI/CODEX。'}}))[0].project,'openai/codex');
  assert.equal(plain.calls.length,1);
});


test('signed feed restrictions intersect the catalog and bound claim IDs cannot authorize new claims', async t => {
  const feed = {format:'github-releases',repositoryPath:'/openai/codex'};
  const {read,calls,options} = reader(t, {registeredFeeds:new Map([['owner-codex',feed]])});
  const mandate = {...scope,trustScope:{sources:['owner-codex']}};
  const [fact] = await read({...request,mandate});
  assert.equal(fact.project,'openai/codex');
  assert.equal(calls.length,1);
  const narrowClaim = {...mandate,trustScope:{claimIds:[fact.claimId]}};
  assert.equal((await read({...request,mandate:narrowClaim}))[0].claimId,fact.claimId);
  const obsoleteReader = createNewsFactReader({...options,
    resolveClaims: () => [{...fact,claimId:'other-id'}], register() {assert.fail('Must not review unbound evidence');}});
  await assert.rejects(obsoleteReader({...request,mandate:{...mandate,trustScope:{claimIds:['other-id']}}}), {code:'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE'});
});

test('the publication destination in an intent never becomes a source or widens a named source scope', async t => {
  const r = reader(t);
  const mandate = { ...scope, objective: '每天写一篇 AI 更新，只参考 https://github.com/langfuse/langfuse，配图后发布到 https://site.example.org' };
  const [fact] = await r.read({...request, mandate});
  assert.equal(fact.project, 'langfuse/langfuse');
  assert.deepEqual(r.calls, ['https://api.github.com/repos/langfuse/langfuse/releases/latest']);
});
