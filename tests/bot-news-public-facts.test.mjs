import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBotCore } from '../src/bot/core.mjs';
import { DAY } from '../src/bot/core-store.mjs';
import { approveSourceCandidate } from '../src/bot/daemon.mjs';
import { openIntentJournal, privateDirectory } from '../src/bot/files.mjs';
import { createPublicNewsRegistration } from '../src/bot/news-public-facts.mjs';
import { createNewsFactReader, readPinnedNewsMetadata, releaseCandidate } from '../src/bot/news-sources.mjs';
import { createNewsSubmission } from '../src/bot/news-submission.mjs';
import { identifySourceCandidate } from '../src/bot/sources.mjs';
import { hashText } from '../src/domain/hash.mjs';
import { TEXT_PRIMARY_MODEL } from '../src/model-routing/registry.mjs';
import { createAiApproval } from '../src/services/ai-approval.mjs';
import { GeoOsService } from '../src/services/geo-os-service.mjs';
import { JsonStore } from '../src/storage/json-store.mjs';

const now = Date.parse('2026-12-01T00:00:00Z');
const owner = { role: 'owner', actorId: 'owner', workspaceId: 'workspace', projectId: 'project' };
const worker = { ...owner, role: 'worker', actorId: 'worker' };
const system = { ...owner, role: 'system', actorId: 'scheduler' };
const repo = 'langchain-ai/deepagents';
const origin = 'https://site.example.org';
const api = 'https://api.github.com/repos/' + repo + '/releases';
const release = { id: 152, url: api + '/152', html_url: 'https://github.com/' + repo + '/releases/tag/v1.2.3',
  tag_name: 'v1.2.3', published_at: '2026-11-30T23:00:00Z', draft: false, prerelease: false,
  body: '## Changes\n- Restore the original state after resuming an interrupted session.' };
const candidate = releaseCandidate(repo, release, now);
const identity = identifySourceCandidate(candidate);

async function runtime(t, { bind = true } = {}) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'bot-public-facts-'));
  let at = now;
  const clock = () => at;
  const journal = openIntentJournal(privateDirectory(join(directory, 'journal')), { primaryDirectory: directory, requireSeparateVolume: false });
  const core = createBotCore({ clock, journal, mode: 'real', dbPath: join(directory, 'bot.sqlite') });
  const site = createNewsSubmission({ origin, clock, directory: privateDirectory(join(directory, 'site')) });
  const store = new JsonStore({ filePath: join(directory, 'geo.json') });
  t.after(async () => { core.close(); await store.close(); rmSync(directory, { recursive: true, force: true }); });
  await store.open(async () => ({ claims: [], editorialClaimSourceExcerpts: [] }));
  const app = { store, service: new GeoOsService({ store, clock: () => new Date(at) }) };
  const { mandateId, taskId } = core.createQuickTask({
    objective: '每天写一份 AI 最新资讯，仅根据 ' + repo + '，配图后发布到 ' + origin,
    requestId: 'public-news-source-test',
  }, owner);
  if (bind) {
    const { fingerprint } = site.describe(mandateId, true);
    core.configureNewsSite(mandateId, { origin, expectedRevision: 1, idempotencyKey: 'bind-official-site' },
      { origin, fingerprint, reviewLimitMinor: 100 }, owner);
  }
  const requests = [];
  const tagReads = [];
  const metered = [];
  let selectFindings = () => ['pass', 'pass'];
  const reviewDir = privateDirectory(join(directory, 'approval'));
  const model = { async completeTask(request) {
    const order = JSON.parse(request.messages[1].content);
    requests.push(order);
    const statuses = selectFindings(order);
    const decision = statuses.includes('fail') ? 'reject' : statuses.includes('unknown') ? 'needs_evidence' : 'approve';
    const id = TEXT_PRIMARY_MODEL.officialModelId;
    const sha = hashText('local-model-contract-' + requests.length);
    return { value: { decision, rationale: '独立判断已记录',
      findings: Object.keys(order.criteria).map((criterion, index) => ({ criterion, status: statuses[index], reason: '逐项核对来源及授权。' })) },
    receipt: { schemaVersion: 'workloom.model-receipt/v1', policy: { scene: 'approval.decision' },
      requestedModel: id, returnedModel: id, finishReason: 'stop', responseId: 'bot-public-fact-test-' + requests.length,
      requestHash: sha, responseHash: sha, wireSha256: sha, policyHash: sha,
      usage: { inputTokens: 24, outputTokens: 13, totalTokens: 37 } } };
  } };
  const createApproval = () => createAiApproval({ directory: reviewDir, model, clock: () => new Date(at) });
  const approval = createApproval();
  const runReview = (input, run) => { metered.push(input); return run(input); };
  const initialStep = core.claim({ taskId }, worker);
  function request(step = initialStep) {
    return { mandate: core.getMandate(mandateId, owner), task: core.getTask(step.taskId, owner), step, auth: worker, runReview };
  }
  function register(options) {
    return createPublicNewsRegistration({ app, approval, core, newsSite: site, clock,
      readMetadata: (c, time) => readPinnedNewsMetadata(c, time, async url => {
        tagReads.push(url);
        assert.equal(url, api + '/tags/v1.2.3');
        return Response.json(release);
      }), ...options });
  }
  return { directory, clock, core, site, app, request, register, approval, createApproval, requests, tagReads, metered,
    setFindings: callback => { selectFindings = callback; },
    legacy: (run = runReview) => approveSourceCandidate({ app, approval, candidate, runReview: run }),
    claim: () => store.snapshot(['claims']).claims.find(row => row.id === identity.id),
    nextRequest() {
      at += DAY;
      const [job] = core.tick(system).tasks;
      return request(core.claim({ taskId: job.id }, worker));
    },
  };
}

test('a verified official-site daily route adds scope to the exact claim and preserves GEO approval readback', async t => {
  const f = await runtime(t);
  f.setFindings(order => order.evidence.publicSourceAuthority ? ['pass', 'pass'] : ['pass', 'fail']);
  await assert.rejects(f.legacy(), { code: 'AI_APPROVAL_REJECTED' });
  const initial = f.request();
  assert.equal(initial.task.mandateRevision, 1);
  assert.equal(initial.mandate.revision, 2);
  const registerPublic = f.register();
  const reader = createNewsFactReader({ directory: privateDirectory(join(f.directory, 'news')), mode: 'real',
    clock: f.clock, usedUrls: () => new Set(), matchesContract: () => true,
    fetchImpl: async url => { assert.equal(url, api + '?per_page=8'); return Response.json([release]); },
    registerPublic, register: () => assert.fail('Use the signed public path for this candidate.'),
    resolveClaims: () => {
      const row = f.claim();
      const [quote] = f.app.store.snapshot(['editorialClaimSourceExcerpts']).editorialClaimSourceExcerpts;
      return [{ state: row.state, claimId: row.id, text: row.text, sourceUrl: row.source.url, reviewedSource: {
        claimId: row.id, registeredClaimUrl: row.source.url, excerpt: quote.excerpt, sha256: quote.sha256,
        claimSourceReview: { hash: quote.reviewHash },
      } }];
    } });
  const [fact] = await reader(initial);
  assert.equal(fact.claimId, identity.id);
  assert.equal(fact.sourceDigest, identity.sourceDigest);
  assert.equal(f.claim().publicLevel, 'approved_public');
  assert.deepEqual(f.tagReads, [api + '/tags/v1.2.3']);
  assert.equal(f.requests.length, 2);
  assert.equal(f.metered.length, 2);
  const [original, scoped] = f.requests;
  assert.equal(scoped.snapshotHash, original.snapshotHash);
  assert.notEqual(scoped.evidenceHash, original.evidenceHash);
  assert.equal(scoped.criteria['criterion-1'], original.criteria['criterion-1']);
  const proof = scoped.evidence.publicSourceAuthority;
  assert.deepEqual(proof.target, { channelId: 'official-site', origin, fingerprint: f.site.describe(initial.mandate.id).fingerprint });
  assert.equal(proof.mandateId, initial.mandate.id);
  assert.equal(proof.mandateRevision, 2);
  assert.equal(proof.sourceDigest, identity.sourceDigest);
  assert.equal(proof.excerptSha256, hashText(candidate.sourceExcerpt));
  assert.equal(proof.officialRelease.id, release.id);
  assert.equal(proof.officialRelease.html_url, candidate.sourceUrl);
  const next = f.nextRequest();
  assert.notEqual(next.task.id, initial.task.id);
  assert.equal((await registerPublic({ ...next, candidate })).claimId, identity.id);
  assert.equal(f.requests.length, 2);
  assert.equal(f.tagReads.length, 1);
});

test('a prior factual denial or unresolved attempt retains its outcome without a second dispatch', async t => {
  for (const findings of [() => ['fail', 'pass'], () => ['unknown', 'unknown'], () => { throw new Error('interrupted response'); }]) {
    const f = await runtime(t);
    f.setFindings(findings);
    await assert.rejects(f.legacy());
    const legacy = f.requests[0];
    const sameProcess = await f.approval.readLocalAttempt(legacy);
    const readAfterRestart = await f.createApproval().readLocalAttempt(legacy);
    assert.deepEqual(readAfterRestart, sameProcess);
    const code = sameProcess.state === 'unresolved' ? 'ORIGINAL_COST_RECONCILIATION_REQUIRED'
      : sameProcess.receipt.decision === 'reject' ? 'AI_APPROVAL_REJECTED' : 'AI_APPROVAL_NEEDS_EVIDENCE';
    await assert.rejects(f.register({ approval: f.createApproval() })({ ...f.request(), candidate }), { code });
    assert.equal(f.claim().state, 'draft');
    assert.equal(f.requests.length, 1);
    assert.equal(f.tagReads.length, 0);
  }
});

test('a prior approval recorded before the GEO commit can finish with the original review and no new provider call', async t => {
  const f = await runtime(t);
  const interrupted = Object.assign(new Error('interrupted after local result'), { code: 'TEST_INTERRUPTED' });
  await assert.rejects(f.legacy(async (input, run) => { await run(input); throw interrupted; }), { code: interrupted.code });
  assert.equal(f.claim().state, 'draft');
  const result = await f.register({ approval: f.createApproval() })({ ...f.request(), candidate });
  assert.equal(result.claimId, identity.id);
  assert.equal(f.claim().aiReview.evidenceHash, f.requests[0].evidenceHash);
  assert.equal(f.requests.length, 1);
  assert.equal(f.metered.length, 0);
  assert.equal(f.tagReads.length, 0);
});

test('same mandate and exact source reuse the enhanced negative decision across occurrences and restart', async t => {
  const f = await runtime(t);
  f.setFindings(() => ['pass', 'unknown']);
  const initial = f.request();
  await assert.rejects(f.register()({ ...initial, candidate }), { code: 'AI_APPROVAL_NEEDS_EVIDENCE' });
  const next = f.nextRequest();
  assert.notEqual(next.task.id, initial.task.id);
  await assert.rejects(f.register({ approval: f.createApproval() })({ ...next, candidate }), { code: 'AI_APPROVAL_NEEDS_EVIDENCE' });
  assert.equal(f.requests.length, 1);
  assert.equal(f.metered.length, 1);
  assert.equal(f.tagReads.length, 2);
  assert.equal(f.claim().state, 'draft');
});

test('stale, unbound and changed source identities cannot dispatch an authority-bearing order', async t => {
  const unbound = await runtime(t, { bind: false });
  await assert.rejects(unbound.register()({ ...unbound.request(), candidate }), { code: 'NEWS_SITE_SCOPE_CHANGED' });
  assert.equal(unbound.claim(), undefined);

  const f = await runtime(t);
  const initial = f.request();
  await assert.rejects(f.register()({ ...initial, auth: { ...worker, actorId: 'other-worker' }, candidate }), { code: 'STALE_LEASE' });
  const wrongKey = { ...f.site, describe: () => ({ fingerprint: hashText('different local signer') }) };
  await assert.rejects(f.register({ newsSite: wrongKey })({ ...initial, candidate }), { code: 'NEWS_SITE_SCOPE_CHANGED' });
  assert.equal(f.claim(), undefined);
  const changed = async (c, time) => readPinnedNewsMetadata(c, time, async () => Response.json({ ...release, id: 153 }));
  await assert.rejects(f.register({ readMetadata: changed })({ ...initial, candidate }), { code: 'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
  assert.equal(f.claim().state, 'draft');
  assert.equal(f.metered.length, 0);

  const pauseDuringRead = async (c, time) => {
    const value = await readPinnedNewsMetadata(c, time, async () => Response.json(release));
    f.core.revokeMandate(initial.mandate.id, { action: 'pause', expectedRevision: 2, idempotencyKey: 'pause-while-reading' }, owner);
    return value;
  };
  await assert.rejects(f.register({ readMetadata: pauseDuringRead })({ ...initial, candidate }), { code: 'STALE_LEASE' });
  assert.equal(f.claim().state, 'draft');
  assert.equal(f.requests.length, 0);
});
