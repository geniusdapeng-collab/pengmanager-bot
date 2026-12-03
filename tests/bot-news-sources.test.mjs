import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasPublicReleaseQuote } from '../src/bot/news-brief.mjs';
import { createNewsFactReader, deliveredNewsUrls, releaseCandidate } from '../src/bot/news-sources.mjs';
import { digest, putRecord, readRecord } from '../src/bot/files.mjs';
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
  const options = { directory, mode: 'real', clock: () => now, matchesContract: () => true, hasPublicReleaseQuote,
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

const siteOutcome = { id: 'requested-publication', outcome: 'public' };
const publicTask = { ...task, requiredOutcomes: [...requiredOutcomes, siteOutcome] };
const publicRequest = { ...request, task: publicTask, mandate: { ...scope, objective: 'AI BOT 日报，只根据 ' + project } };
const previousRelease = release(project, { tag_name: 'v2.6.0', published_at: '2026-01-10T01:02:00Z',
  html_url: 'https://github.com/' + project + '/releases/tag/v2.6.0' });
const history = 'https://api.github.com/repos/' + project + '/releases?per_page=8';
const shortHistory = history.replace(/8$/u, '2');
const latest = history.replace(/\?per_page=8$/u, '/latest');
const overlarge = () => new Response(new Uint8Array(2_000_001));

const unusableNote = '- Explain the [configuration option](https://example.test/settings) before changing the mode.';
const releaseAt = (version, published_at, body) => release(project, {
  tag_name: version, html_url: 'https://github.com/' + project + '/releases/tag/' + version, published_at, body,
});

test('scheduled public discovery qualifies complete quotes before ranking, capping or charging for candidates', async t => {
  const older = releaseAt('v2.5.0', '2026-01-09T01:02:00Z', '- Display the retry counter when a saved task is reopened.');
  const viable = { ...previousRelease, body: previousRelease.body + '\n- Display the identifier for the resumed task.' };
  const trailingCondition = '- The confirmation remains visible in default mode';
  const longHeading = '## ' + 'x'.repeat(4900 - trailingCondition.length - 4) + '\n';
  const truncated = releaseAt('v2.7.3', '2026-01-12T07:00:00Z',
    longHeading + trailingCondition + '\n  - Only while the same session is active.');
  const newer = [truncated, releaseAt('v2.7.2', '2026-01-12T03:00:00Z', unusableNote),
    releaseAt('v2.7.1', '2026-01-11T03:00:00Z', unusableNote)];
  for (const item of newer) {
    const candidate = releaseCandidate(project, item, now);
    assert.ok(candidate, 'the release can enter source review without the quote preflight');
    assert.equal(hasPublicReleaseQuote(candidate, item.body), false);
  }
  const attempts = [];
  const { options } = reader(t, { fetchImpl: async url => {
    assert.equal(url, history);
    return Response.json([older, ...newer, viable]);
  } });
  const read = createNewsFactReader({ ...options, register() { assert.fail('publication uses its independent source reviewer'); },
    registerPublic({ candidate, runReview }) {
      attempts.push(candidate.version);
      return options.register(candidate, runReview);
    } });
  const facts = await read({ ...publicRequest, requirePublicReleaseQuote: true,
    mandate: { ...publicRequest.mandate, trustScope: { ...scope.trustScope, newsSite: {} } } });
  assert.deepEqual(facts.map(fact => fact.sourceUrl), [viable.html_url]);
  assert.deepEqual(attempts, ['v2.6.0']);
});

test('a complete public history with no quotable release waits without freezing a result or dispatching a review', async t => {
  let at = now;
  let releases = [{ ...release(), body: unusableNote }];
  const attempts = [];
  const { options } = reader(t, { clock: () => at, fetchImpl: async url => {
    assert.equal(url, history);
    return Response.json(releases);
  } });
  const read = createNewsFactReader({ ...options, register(candidate, review) {
    attempts.push(candidate.version);
    return options.register(candidate, review);
  } });
  const input = { ...publicRequest, requirePublicReleaseQuote: true };
  await assert.rejects(read(input), { code: 'NEWS_SOURCE_NO_NEW_MATERIAL',
    details: { sourceStatus: { reason: 'no_new_material', candidateCount: 0, reviewRejected: 0, reviewNeedsEvidence: 0, readbackUnverified: 0 } } });
  assert.deepEqual(attempts, []);
  releases = [previousRelease, ...releases];
  at += 15 * 60_000;
  assert.equal((await read(input))[0].sourceUrl, previousRelease.html_url);
  assert.deepEqual(attempts, ['v2.6.0']);
});

test('internal news keeps the existing exact-latest source selection without public quote eligibility', async t => {
  const newest = { ...release(), body: unusableNote };
  const { read } = reader(t, { fetchImpl: async url => { assert.equal(url, latest); return Response.json(newest); } });
  const [fact] = await read({ ...request, mandate: publicRequest.mandate, requirePublicReleaseQuote: true });
  assert.equal(fact.sourceUrl, newest.html_url);
  assert.ok(fact.reviewedSource.excerpt.endsWith(unusableNote));
});

test('an already frozen source selection cannot be replaced by the new public quote preflight', async t => {
  const newest = { ...release(), body: unusableNote };
  const { read, options } = reader(t, { fetchImpl: async url => {
    assert.equal(url, history);
    return Response.json([previousRelease, newest]);
  } });
  const original = await read(publicRequest);
  assert.equal(original[0].sourceUrl, newest.html_url);
  const restored = createNewsFactReader({ ...options, fetchImpl() { assert.fail('source selection must stay frozen'); } });
  assert.deepEqual(await restored({ ...publicRequest, requirePublicReleaseQuote: true }), original);
});

test('a single-repository public occurrence falls back to one in-scope recent release after a denied source', async t => {
  const attempts = [];
  const { options } = reader(t, { fetchImpl: async url => {
    assert.equal(url, history);
    return Response.json([previousRelease, release(), release(project, { prerelease: true, tag_name: 'beta' })]);
  } });
  const installed = { ...options, register: async (candidate, review) => {
    attempts.push(candidate.version);
    if (candidate.version === 'v2.7.0') throw Object.assign(new Error('Missing evidence'), { code: 'AI_APPROVAL_NEEDS_EVIDENCE' });
    return options.register(candidate, review);
  } };
  const [fact] = await createNewsFactReader(installed)(publicRequest);
  assert.deepEqual(attempts, ['v2.7.0', 'v2.6.0']);
  assert.equal(fact.sourceUrl, previousRelease.html_url);
  const denied = createNewsFactReader({ ...installed, register() {
    throw Object.assign(new Error('Rejected'), { code: 'AI_APPROVAL_REJECTED' });
  } });
  await assert.rejects(denied(publicRequest), {
    code: 'NEWS_SOURCE_REVIEW_REQUIRED',
    details: { sourceStatus: { reason: 'review_required', candidateCount: 2, reviewRejected: 2, reviewNeedsEvidence: 0, readbackUnverified: 0 } },
  });
});

test('public no-new-material is distinct from upstream failure and can be re-polled with the same occurrence', async t => {
  let at = now;
  let availability = 'empty';
  const { read } = reader(t, { clock: () => at, fetchImpl: async url => {
    assert.equal(url, history);
    return availability === 'offline' ? new Response(null, { status: 503 })
      : Response.json(availability === 'ready' ? [release()] : []);
  } });
  await assert.rejects(read(publicRequest), {
    code: 'NEWS_SOURCE_NO_NEW_MATERIAL',
    details: { sourceStatus: { reason: 'no_new_material', candidateCount: 0, reviewRejected: 0, reviewNeedsEvidence: 0, readbackUnverified: 0 } },
  });
  availability = 'offline'; at += 30 * 60_000;
  await assert.rejects(read(publicRequest), { code: 'BOT_NEWS_SOURCES_UNAVAILABLE' });
  availability = 'ready'; at += 30_000;
  assert.equal((await read(publicRequest))[0].sourceUrl, release().html_url);
});

test('an oversized history falls back to the bounded short history and still requires an approved same-repo source', async t => {
  const calls = [];
  const { read } = reader(t, { usedUrls: () => new Set([release().html_url]), fetchImpl: async url => {
    calls.push(url);
    if (url === history) return overlarge();
    assert.equal(url, shortHistory);
    return Response.json([release(), previousRelease, release('example/unapproved')]);
  } });
  assert.equal((await read(publicRequest))[0].sourceUrl, previousRelease.html_url);
  assert.deepEqual(calls, [history, shortHistory]);
});

test('a limited history uses the same-repo latest stable when its short page cannot supply an unused release', async t => {
  for (const short of [overlarge, () => Response.json([release(project, { prerelease: true })])]) {
    const calls = [];
    const { read } = reader(t, { fetchImpl: async url => {
      calls.push(url);
      if (url === history) return overlarge();
      if (url === shortHistory) return short();
      assert.equal(url, latest);
      return Response.json(release());
    } });
    assert.equal((await read(publicRequest))[0].sourceUrl, release().html_url);
    assert.deepEqual(calls, [history, shortHistory, latest]);
  }
});

test('rate-limited or incomplete history stays unavailable and repeated failures are not cached as success', async t => {
  const calls = [];
  let available = false;
  const { read } = reader(t, { usedUrls: () => new Set([release().html_url]), fetchImpl: async url => {
    calls.push(url);
    if (!available) return new Response(null, { status: 429 });
    if (url === history) return overlarge();
    if (url === shortHistory) return Response.json([release()]);
    assert.equal(url, latest);
    return Response.json(release());
  } });
  await assert.rejects(read(publicRequest), { code: 'BOT_NEWS_SOURCES_UNAVAILABLE' });
  assert.deepEqual(calls, [history]);
  available = true;
  await assert.rejects(read(publicRequest), { code: 'BOT_NEWS_SOURCES_UNAVAILABLE' });
  assert.deepEqual(calls, [history, history, shortHistory, latest]);
});

test('official release-cited pull context uses only anonymous same-repo merged API readback and freezes across restart', async t => {
  const url = 'https://github.com/' + project + '/pull/12';
  const endpoint = 'https://api.github.com/repos/' + project + '/pulls/12';
  const postReleaseEndpoint = 'https://api.github.com/repos/' + project + '/pulls/17';
  const title = 'Preserve the original answer';
  const body = 'Replaying a saved run keeps the previously persisted answer.';
  const fetched = [];
  const { read, options } = reader(t, { fetchImpl: async (input, init) => {
    fetched.push(input);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, undefined);
    if (input === history) return Response.json([release(project, { body: [
      '- chore: maintenance (#42)',
      '- Preserve the original answer when a cancelled background run is resumed. (#12)',
      '- An external discussion is at https://github.com/other/repo/pull/4',
      '- A separate workflow was enhanced in https://github.com/' + project + '/pull/17',
    ].join('\n') })]);
    const pr = { url: endpoint, html_url: url, number: 12, merged: true, merged_at: previousRelease.published_at,
      base: { repo: { full_name: project } }, title, body: '\r\n' + body + '\r\n' };
    if (input === endpoint) return Response.json(pr);
    assert.equal(input, postReleaseEndpoint);
    return Response.json({ ...pr, url: input, html_url: url.replace('/12', '/17'), number: 17, merged_at: new Date(now).toISOString() });
  } });
  const [fact] = await read(publicRequest);
  assert.deepEqual(fact.editorialContext, [{ url, title, body, mergedAt: new Date(previousRelease.published_at).toISOString(),
    digest: digest(title + '\n\n' + body) }]);
  assert.deepEqual(fetched, [history, endpoint, postReleaseEndpoint]);
  const restored = createNewsFactReader({ ...options, fetchImpl: () => assert.fail('unexpected repeated network read') });
  assert.deepEqual((await restored(publicRequest))[0].editorialContext, fact.editorialContext);
});

const quotePublication = { ...publicRequest, requirePublicReleaseQuote: true,
  mandate: { ...publicRequest.mandate, trustScope: { ...scope.trustScope, newsSite: {} } } };
const attributedNote = '- Honor tokenizer-configured control-token sanitization in chat templates (#12) by @release-author';

test('new unbound quote publications bind canonical relative pull attribution under the existing two-pull limit', async t => {
  const quoteRelease = release(project, { body: [
    '- Ignore a repository link to https://github.com/other/repo/pull/4',
    '- Ignore a nonterminal attribution (#5) by @release-author for the examples',
    '- Ignore a malformed pull number (#06) by @release-author',
    '- Ignore a path in place of an author (#7) by @release-author/example',
    '- chore: Ignore maintenance (#8) by @release-author',
    attributedNote,
    '- Read the processing details in this related pull request (#17) by @another-author',
    '- Keep this extra linked pull outside the two-reference limit (#19) by @another-author',
  ].join('\n') });
  const fetched = [];
  const { read, options } = reader(t, { fetchImpl: async (input, init) => {
    fetched.push([input, init.credentials, init.redirect]);
    if (input === history) return Response.json([quoteRelease]);
    const number = Number(input.split('/').at(-1));
    return Response.json({ url: input, html_url: `https://github.com/${project}/pull/${number}`, number, merged: true,
      merged_at: previousRelease.published_at, base: { repo: { full_name: number === 12 ? project : 'other/repo' } },
      title: 'Honor configured control-token handling', body: 'Only applies to tokenized output with the configured default enabled.' });
  } });
  const [fact] = await read(quotePublication);
  assert.deepEqual(fetched, [history, `https://api.github.com/repos/${project}/pulls/12`,
    `https://api.github.com/repos/${project}/pulls/17`].map(url => [url, 'omit', 'error']));
  assert.deepEqual(fact.editorialContext?.map(row => row.url), [`https://github.com/${project}/pull/12`]);
  const key = digest(JSON.stringify([scope.id, task.id]));
  assert.equal(readRecord(join(options.directory, key + '.json')).editorialPullSyntaxVersion, 2);
  const restored = createNewsFactReader({ ...options, fetchImpl(input) {
    fetched.push(input);
    return new Response(null, { status: 503 });
  } });
  const calls = fetched.length;
  assert.deepEqual(await restored(quotePublication), [fact]);
  assert.equal(fetched.length, calls);
});

test('a pre-existing selection keeps historical pull grammar with or without a saved empty editorial record', async t => {
  const quoteRelease = release(project, { body: attributedNote });
  const candidate = releaseCandidate(project, quoteRelease, now);
  const fetched = [];
  const { read, options } = reader(t, { fetchImpl(input) {
    fetched.push(input);
    return new Response(null, { status: 503 });
  } });
  for (const cached of [true, false]) {
    const originalTask = { ...publicTask, id: `task-original-${cached}` };
    const key = digest(JSON.stringify([scope.id, originalTask.id]));
    putRecord(options.directory, key, { mandateId: scope.id, taskId: originalTask.id, candidates: [candidate] });
    const { id, sourceDigest } = identifySourceCandidate(candidate);
    const editorialKey = 'editorial-' + digest(JSON.stringify([scope.id, originalTask.id, id, sourceDigest]));
    if (cached) putRecord(options.directory, editorialKey, { editorialContext: [] });
    const [fact] = await read({ ...quotePublication, task: originalTask });
    assert.equal(fact.editorialContext, undefined);
    assert.equal(readRecord(join(options.directory, key + '.json')).editorialPullSyntaxVersion, undefined);
    assert.deepEqual(readRecord(join(options.directory, editorialKey + '.json')), { editorialContext: [] });
  }
  assert.deepEqual(fetched, []);
});

test('a prepared writer without a selection file does not adopt new pull syntax', async t => {
  const quoteRelease = release(project, { body: attributedNote });
  const fetched = [];
  const { read, options } = reader(t, { fetchImpl(input) {
    fetched.push(input);
    return Response.json([quoteRelease]);
  } });
  const step = { output: { newsWriterQuoteRequest: { sourceIdentity: 'a'.repeat(64) } } };
  const [fact] = await read({ ...quotePublication, step });
  const key = digest(JSON.stringify([scope.id, task.id]));
  assert.equal(readRecord(join(options.directory, key + '.json')).editorialPullSyntaxVersion, undefined);
  assert.equal(fact.editorialContext, undefined);
  assert.deepEqual(fetched, [history]);
});

test('an explicitly bound feed or claim keeps its historical editorial selection rules', async t => {
  const quoteRelease = release(project, { body: attributedNote });
  const fetched = [];
  const { read, options } = reader(t, { registeredFeeds: new Map([['owner-releases', {
    format: 'github-releases', repositoryPath: '/' + project,
  }]]), fetchImpl(input) {
    fetched.push(input);
    return input === history ? Response.json([quoteRelease]) : Response.json(quoteRelease);
  } });
  const explicitFeed = { ...quotePublication, mandate: { ...quotePublication.mandate,
    trustScope: { ...quotePublication.mandate.trustScope, sources: ['owner-releases'] } } };
  const [feedFact] = await read(explicitFeed);
  const claimTask = { ...publicTask, id: 'task-bound-claim' };
  const [claimFact] = await read({ ...quotePublication, task: claimTask, mandate: { ...quotePublication.mandate,
    trustScope: { ...quotePublication.mandate.trustScope, claimIds: [feedFact.claimId] } } });
  assert.deepEqual(fetched, [history, latest]);
  assert.equal(feedFact.editorialContext, undefined);
  assert.equal(claimFact.editorialContext, undefined);
  for (const taskId of [task.id, claimTask.id]) {
    const key = digest(JSON.stringify([scope.id, taskId]));
    assert.equal(readRecord(join(options.directory, key + '.json')).editorialPullSyntaxVersion, undefined);
  }
});

test('public usage retains verified and unresolved publications, and releases settled denials for a later occurrence', () => {
  const previous = (id, state, code, extras = {}, outcomes = publicTask.requiredOutcomes) => ({
    id, state, requiredOutcomes: outcomes, createdAt: now - 1000, steps: [
      { output: { code, newsBrief: { sources: [{ url: id }] }, ...extras } },
    ],
  });
  const prior = [
    previous('verified', 'succeeded', undefined, { newsPublication: { state: 'public_verified' } }),
    previous('folder-queued', 'queued'), previous('expired-readback', 'expired', 'NEWS_SITE_READBACK_PENDING'),
    previous('blocked', 'waiting_input', 'NEWS_SITE_REVIEW_BLOCKED'),
    previous('held-for-edit', 'waiting_input', 'NEWS_EDITORIAL_REVIEW_REQUIRED'),
    previous('private', 'succeeded', undefined, {}, requiredOutcomes),
  ];
  const core = { listTasks: () => prior, getTask: id => prior.find(row => row.id === id) };
  assert.deepEqual([...deliveredNewsUrls(core, {}, scope, publicTask, now)], ['verified', 'folder-queued', 'expired-readback']);
  assert.deepEqual([...deliveredNewsUrls(core, {}, scope, task, now)], prior.map(row => row.id));
});
