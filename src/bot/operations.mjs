import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { aiApprovalWorkOrder } from '../services/ai-approval.mjs';
import { fail, hash, modeOf } from './core-store.mjs';
import { createIllustrationInbox, createNativeBotAdapter } from './operations-native.mjs';
import { compareGeoRounds, createGeoBotAdapter, normalizeGeoScope } from './operations-geo.mjs';
import { describeChannelExceptions, loadOperationsCatalog, planChannels } from './operations-policy.mjs';
import { isPrivateNewsTask } from './news-scoped-facts.mjs';
import { identifySourceCandidate } from './sources.mjs';
import { NEWS_BRIEF_GOAL, PUBLICATION_GOAL, newsBriefContract } from './quick-task.mjs';
import { applyPublicNewsQuoteChoice, buildNewsBrief, completePublicNewsQuotes, isNewsBrief, isPublicNewsBrief,
  newsSourceFitsScope, publicNewsEditorialIssues, publicNewsQuoteOptions, publicNewsReaderReviewIssues, publicNewsSelectedQuoteFacts,
  websiteEditionFor } from './news-brief.mjs';
import { hashObject } from '../domain/hash.mjs';
import { isMarketEditorialObjective } from '../domain/market-editorial-sources.mjs';

export { CHANNEL_IDS, loadOperationsCatalog, planChannels } from './operations-policy.mjs';
export { createDevConnector } from './operations-dev.mjs';
export { createNativeBotAdapter, createIllustrationInbox } from './operations-native.mjs';
export { createGeoBotAdapter } from './operations-geo.mjs';

const RETRY_DELAY = 30_000;
const NEWS_SOURCE_RECHECK_DELAY = 30 * 60_000;
const REF = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/u;
const SHA = /^[a-f0-9]{64}$/u;
const PREREQUISITE_ISSUE = 'PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED';
const PENDING_REVIEW = new Set(['AI_APPROVAL_PENDING', 'AI_APPROVAL_WORKER_REQUIRED',
  'AI_APPROVAL_PROVIDER_BALANCE', 'AI_APPROVAL_PROVIDER_RATE_LIMIT']);
const BLOCKED_CODES = new Set([
  'NEWS_SITE_SCOPE_CHANGED', 'BUDGET_EXCEEDED', 'BUDGET_CURRENCY_MISMATCH', 'MODEL_COST_AUTHORIZATION_REQUIRED',
  'DEV_AUTHORIZATION_EXPIRED', 'DEV_IDENTITY_MISMATCH', 'GEO_PROVIDER_UNCONFIGURED',
  'AI_APPROVAL_WORKER_REQUIRED', 'PUBLIC_CLAIM_REQUIRED', 'BOT_SOURCE_UNAVAILABLE',
  'NATIVE_DESTINATION_NOT_READY', 'NATIVE_ACCOUNT_NOT_READY', 'NATIVE_EDITION_CHANGED',
  'BOT_MODEL_UNCONFIGURED', 'WRITE_CAPABILITY_REQUIRED', 'PUBLISH_CAPABILITY_REQUIRED', 'GRANT_SCOPE_DENIED',
  'DEV_DUPLICATE_SCOPE_UNAVAILABLE', 'DEV_ARTICLE_ALREADY_PRESENT', 'NATIVE_DEV_VARIANT_CHANGED',
  'AI_APPROVAL_NEEDS_EVIDENCE', 'AI_APPROVAL_REJECTED',
]);

function stateCode(error, fallback) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/u.test(error.code) ? error.code : fallback;
}

function actor(ctx, role, actorId) {
  return { workspaceId: ctx.workspaceId, projectId: ctx.projectId, role, actorId };
}

function idList(values, limit = 24) {
  if (!Array.isArray(values) || values.length > limit || values.some(value => typeof value !== 'string' || !REF.test(value))) return [];
  return [...new Set(values)];
}

function stripSource(value, task) {
  const title = typeof value?.title === 'string' ? value.title.trim() : task.title;
  if (!title || title.length > 1600 || /[\u0000-\u001f\u007f]/u.test(title)) {
    fail(422, 'BOT_OPPORTUNITY_TITLE_INVALID', 'The approved source needs a one-line opportunity title.');
  }
  const max = Number.isSafeInteger(value?.availableMinor) && value.availableMinor >= 0 ? value.availableMinor : null;
  const estimate = Number.isSafeInteger(value?.estimatedMinor) && value.estimatedMinor >= 0 ? value.estimatedMinor : null;
  return {
    title, locale: value?.locale === 'en-US' ? 'en-US' : 'zh-CN',
    claimIds: idList(value?.claimIds, 50), forms: idList(value?.forms),
    // Sourced copy provides evidence only. Routing authority comes from
    // the current mandate, registered native records and the bounded assessment.
    ...(task.dataMode === 'fixture' && max !== null ? { availableMinor: max } : {}),
    ...(task.dataMode === 'fixture' && estimate !== null ? { estimatedMinor: estimate } : {}),
  };
}

export function createOpportunityInbox(directory) {
  const configured = resolve(directory);
  return async function readAuthorizedEvent(task) {
    const { payloadRef, sourceId, eventKey } = task.input;
    if (!REF.test(payloadRef ?? '')) return null;
    let handle;
    try {
      if (await realpath(configured) !== configured) fail(422, 'SOURCE_INBOX_INVALID', 'The source directory must be canonical.');
      handle = await open(join(configured, `${payloadRef}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > 65_536 || (stat.mode & 0o022) !== 0 ||
          (process.getuid && stat.uid !== process.getuid())) {
        fail(422, 'SOURCE_SIGNAL_INVALID', 'The source directory accepts bounded files owned by the configured service user.');
      }
      const record = JSON.parse((await handle.readFile()).toString('utf8'));
      if (record.sourceId !== sourceId || record.eventKey !== eventKey || record.payloadRef !== payloadRef ||
          !record.opportunity || typeof record.opportunity !== 'object' || Array.isArray(record.opportunity)) {
        fail(409, 'SOURCE_SIGNAL_BINDING_MISMATCH', 'The supplied opportunity must bind the accepted source event.');
      }
      return record.opportunity;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error instanceof SyntaxError) fail(422, 'SOURCE_SIGNAL_INVALID', 'The source payload is malformed.');
      throw error;
    } finally {
      await handle?.close();
    }
  };
}

/**
 * modelReady is a preflight result for the native content service.
 * costPolicy receives { phase, step } and returns an authorized maximum in
 * minor units plus a measure(result) that matches the provider's actual usage.
 * A missing price/limit or an unknown charge never becomes a zero-cost call.
 * dev is a separately authorized createDevConnector instance.
 */
export function createBotOperations({
  nativeApp, mode = 'real', catalog, dev = null, native, geo,
  clock = Date.now, modelReady = false, geoConfigured = false, geoDeploymentProfile,
  newsSite, sourceInbox, illustrationInbox, resolveOpportunity, costPolicy, semanticPlanner, registerCandidate, readNewsFacts, newsModelBalance, perRequestMetering = false,
} = {}) {
  modeOf(mode);
  const resolvedNative = native ?? createNativeBotAdapter({
    app: nativeApp, mode, now: clock,
    ...(illustrationInbox ? { loadIllustration: createIllustrationInbox(illustrationInbox) } : {}),
  });
  const observation = geo ?? createGeoBotAdapter({ engine: nativeApp?.geoEngine, mode, deploymentProfile: geoDeploymentProfile, configured: geoConfigured || mode === 'fixture' });
  if ([resolvedNative, observation, dev].some(adapter => adapter && adapter.mode !== mode)) {
    fail(422, 'OPERATIONS_DATA_MODE_MISMATCH', 'The work ledger and every adapter must use the same isolated or real data mode.');
  }
  const readOpportunity = resolveOpportunity ?? (sourceInbox ? createOpportunityInbox(sourceInbox) : null);
  return Object.freeze({
    mode, clock, newsSite, catalog: catalog ?? loadOperationsCatalog(), native: resolvedNative, dev, geo: observation,
    modelReady: modelReady || mode === 'fixture', readOpportunity, costPolicy, perRequestMetering,
    semanticPlanner: semanticPlanner ?? resolvedNative.assessOpportunity, registerCandidate, readNewsFacts,
    newsModelBalance: mode === 'real' ? newsModelBalance : undefined,
    readApproval: nativeApp?.contentDirector?.aiApproval?.readExisting?.bind(nativeApp.contentDirector.aiApproval),
    pollApproval: nativeApp?.contentDirector?.aiApproval?.pollExisting?.bind(nativeApp.contentDirector.aiApproval),
  });
}

async function paidAction(core, operations, step, auth, phase, run, { orderKey, requestIdentity = orderKey, readSettled, resumePending } = {}) {
  if (operations.mode === 'fixture' || operations.perRequestMetering) return run();
  const terms = operations.costPolicy?.({ phase, step });
  if (!terms || !Number.isSafeInteger(terms.reservedMinor) || terms.reservedMinor <= 0 ||
      !/^[A-Z]{3}$/u.test(terms.currency) || typeof terms.measure !== 'function') {
    fail(409, 'MODEL_COST_AUTHORIZATION_REQUIRED', 'Authorize an exact price ceiling and receipt for this external work.');
  }
  const { id: costId } = await core.reserveCost({
    id: step.id, epoch: step.epoch, requestKey: hash([step.id, phase, requestIdentity ?? null]), currency: terms.currency,
    reservedMinor: terms.reservedMinor, ...(orderKey ? { provider: 'native_signed_order', requestHash: orderKey }
      : terms.provider ? { provider: terms.provider } : {}),
  }, auth);
  const dispatch = await core.markCostDispatched({ costId, id: step.id, epoch: step.epoch }, auth);
  if (dispatch.execute !== true) {
    if (dispatch.state === 'settled' && readSettled) {
      const receipt = await readSettled();
      if (receipt) return receipt;
    }
    if (!(resumePending && dispatch.state === 'dispatched')) {
      fail(409, 'ORIGINAL_COST_RECONCILIATION_REQUIRED', 'Read back the original external attempt before retrying.');
    }
    await core.checkpoint({ id: step.id, epoch: step.epoch, output: {} }, auth);
  }

  let measurement;
  let result, rejection;
  try {
    result = dispatch.execute ? await run() : await resumePending();
  } catch (error) {
    if (orderKey && PENDING_REVIEW.has(error.code)) {
      error.botPendingCostId = costId;
      throw error;
    }
    if (error.details?.aiReview) {
      result = error.details.aiReview;
      rejection = error;
    } else {
      await core.settleCost({ costId, status: 'unknown' }, auth);
      throw error;
    }
  }
  if (orderKey && result?.state === 'retry') return { ...result, pendingCostId: costId };
  try {
    measurement = await terms.measure(result);
  } catch {
    await core.settleCost({ costId, status: 'unknown' }, auth);
    fail(409, 'ACTUAL_COST_EVIDENCE_REQUIRED', 'The original provider usage must be reconciled.');
  }
  if (!measurement || !Number.isSafeInteger(measurement.actualMinor) || measurement.actualMinor < 0 ||
      typeof measurement.evidenceRef !== 'string' || !measurement.evidenceRef ||
      typeof measurement.providerRef !== 'string' || !measurement.providerRef) {
    await core.settleCost({ costId, status: 'unknown' }, auth);
    fail(409, 'ACTUAL_COST_EVIDENCE_REQUIRED', 'The charge remains reserved until its original receipt is available.');
  }
  await core.settleCost({
    costId, status: 'settled', actualMinor: measurement.actualMinor, evidenceRef: measurement.evidenceRef,
    providerRef: measurement.providerRef,
  }, auth);
  if (rejection) throw rejection;
  return result;
}

function chargeReview(core, operations, step, auth) {
  return (input, run) => {
    if (operations.mode === 'fixture') return run(input);
    const exactOrder = aiApprovalWorkOrder(input);
    return paidAction(core, operations, step, auth, 'native_review', () => run(input), {
      orderKey: exactOrder.evidenceHash,
      ...(operations.readApproval ? { readSettled: () => operations.readApproval(input) } : {}),
      ...(operations.pollApproval ? { resumePending: () => operations.pollApproval(input) } : {}),
    });
  };
}

export function validateStrategy(result, facts) {
  const value = result?.value ?? result;
  const citations = idList(value?.claimIds, 40);
  const allowed = new Set(facts.map(row => row.claimId));
  if (!value || !['prepare', 'skip', 'defer', 'correct'].includes(value.action) ||
      typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 500 ||
      value.priority !== undefined && (!Number.isInteger(value.priority) || value.priority < 0 || value.priority > 100) ||
      !Array.isArray(value.claimIds) || citations.length !== value.claimIds.length ||
      citations.some(id => !allowed.has(id)) || ['prepare', 'correct'].includes(value.action) && !citations.length) {
    fail(422, 'STRATEGY_ASSESSMENT_INVALID', 'A decision must bind its choice to the approved claim IDs.');
  }
  return { action: value.action, reason: value.reason, claimIds: citations, priority: value.priority ?? 0 };
}

function report(core, step, auth, status, output, extra = {}) {
  return core.report({ id: step.id, epoch: step.epoch, status, output, ...extra }, auth);
}

function hold(core, step, auth, operations, result, required = true) {
  const status = result.state === 'retry' ? 'retry' : result.state === 'needs_reconcile' ? 'needs_reconcile' :
    required ? 'waiting_input' : 'succeeded';
  const pause = result.code === 'NEWS_SOURCE_NO_NEW_MATERIAL' ? NEWS_SOURCE_RECHECK_DELAY : RETRY_DELAY;
  return report(core, step, auth, status, { ...step.output, ...result, dataMode: operations.mode }, {
    ...(status === 'retry' ? { retryAt: operations.clock() + pause } : {}),
    ...(status === 'retry' && result.pendingCostId ? { pendingCostIds: [result.pendingCostId] } : {}),
  });
}

async function restoreNewsFacts(operations, mandate, task, brief) {
  const publicIds = brief.sources.filter(source => !source.privateSourceScope).map(source => source.claimId);
  const approved = publicIds.length ? await operations.native.resolveClaims(publicIds) : [];
  const facts = await Promise.all(brief.sources.map(async source => {
    if (source.privateSourceScope) {
      const fact = await operations.readNewsFacts?.resolvePrivate?.({ mandate, task, source });
      if (!fact || fact.claimId !== source.claimId || !newsSourceFitsScope(fact, brief.privateSourceScope)) {
        fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', 'The private review receipt for this task could not be restored.');
      }
      return fact;
    }
    const fact = approved.find(row => row.claimId === source.claimId);
    const identity = fact && identifySourceCandidate({ ...fact, sourceExcerpt:fact.reviewedSource?.excerpt });
    if (!identity || identity.id !== source.claimId || identity.sourceDigest !== source.sourceDigest) {
      fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', 'The signed source for this edition could not be restored.');
    }
    const [project, version] = source.label.split(' · ');
    return { ...fact, project, version, publishedAt:source.publishedAt, sourceDigest:identity.sourceDigest };
  }));
  return await operations.readNewsFacts?.editorialContextFor?.({ mandate, task, facts }) ?? facts;
}

async function dispatchNewsModel(operations, work) {
  await operations.newsModelBalance?.requireAvailable();
  try {
    return await work();
  } catch (error) {
    if (['MODEL_HTTP_402', 'AI_APPROVAL_PROVIDER_BALANCE'].includes(error.code)) operations.newsModelBalance?.recordInsufficient();
    throw error;
  }
}

function withEditorialContext(facts, previousIdentity) {
  const context = facts.map(fact => fact.editorialContext?.length ? fact.editorialContext.map(row => row.digest) : null);
  return context.some(Boolean) ? [previousIdentity, context] : previousIdentity;
}

function newsWriterEvidence(facts) {
  return hashObject(facts.map(fact => [fact.claimId, fact.sourceDigest, fact.reviewedSource.sha256,
    fact.reviewedSource.claimSourceReview.hash, fact.releaseBodyHash, fact.editorialContext ?? []]));
}

function newsWriterScopeChanged() {
  fail(422, 'NEWS_EDITORIAL_WRITER_SCOPE_CHANGED', 'The staged public writer requires its original website authority, evidence and prepared request.');
}

function newsWriterAuthority(operations, mandate, task) {
  const grant = mandate.trustScope.newsSite;
  if (!grant || grant.origin !== operations.newsSite?.origin || !SHA.test(grant.fingerprint) ||
      task.mandateId !== mandate.id || task.title !== mandate.objective || !/^schedule:\d+$/u.test(task.triggerKey) ||
      !newsBriefContract(mandate)?.publicationRequested ||
      !task.requiredOutcomes.some(goal => goal.outcome === 'public' && (!goal.channelId || goal.channelId === 'official-site')) ||
      operations.newsSite.describe(mandate.id).fingerprint !== grant.fingerprint) newsWriterScopeChanged();
  return hashObject([mandate.id, mandate.revision, mandate.objective, task.id, task.mandateRevision, task.title, task.triggerKey, grant]);
}

function assertNewsWriterAuthority(core, operations, step, auth) {
  if (step.output?.newsWriterQuoteVersion !== 1) return;
  const { mandate, task } = core.authorizeNewsDiscovery({ id:step.id, epoch:step.epoch }, auth);
  if (step.output.newsWriterQuoteScope !== newsWriterAuthority(operations, mandate, task)) newsWriterScopeChanged();
}

function newsWriterQuotesRequired() {
  fail(422, 'NEWS_EDITORIAL_SOURCE_QUOTE_CONTEXT_REQUIRED', 'The selected public quote needs a complete, unambiguous official release item.');
}

async function writeNewsWithQuotes(core, operations, step, auth, mandate, facts, now) {
  const { native } = operations;
  const stored = step.output.newsWriterQuoteRequest;
  assertNewsWriterAuthority(core, operations, step, auth);
  const sources = await native.readNewsWriterSources({ facts, now });
  const quoteOptions = publicNewsQuoteOptions(sources);
  if (!quoteOptions) newsWriterQuotesRequired();
  const sourceIdentity = newsWriterEvidence(sources);
  if (stored !== undefined && (stored?.sourceIdentity !== sourceIdentity ||
      !Number.isSafeInteger(stored.issuedAt) || stored.issuedAt > now)) newsWriterScopeChanged();
  const prepared = await native.prepareNewsNotes({ objective:mandate.objective, facts:sources, quoteOptions });
  if (typeof prepared?.endpoint !== 'string' || !prepared.endpoint || !SHA.test(prepared.wireSha256) ||
      typeof prepared.execute !== 'function') newsWriterScopeChanged();
  const identity = hashObject([1, step.output.newsWriterQuoteScope, step.id,
    sourceIdentity, quoteOptions, prepared.endpoint, prepared.wireSha256]);
  if (stored !== undefined) {
    if (stored.identity !== identity) newsWriterScopeChanged();
  } else {
    step.output = { ...step.output, newsWriterQuoteRequest:{ identity, sourceIdentity, issuedAt:now } };
    await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
  }
  const result = await dispatchNewsModel(operations, () => {
    assertNewsWriterAuthority(core, operations, step, auth);
    return paidAction(core, operations, step, auth, 'news_brief_edit', () => prepared.execute(), { requestIdentity:identity });
  });
  const copy = applyPublicNewsQuoteChoice(result?.value, quoteOptions);
  if (!copy) newsWriterQuotesRequired();
  const selectedFacts = publicNewsSelectedQuoteFacts(sources, copy.sections.map(section => section.points[0]));
  if (!selectedFacts) newsWriterQuotesRequired();
  return { copy, selectedFacts, issuedAt:step.output.newsWriterQuoteRequest.issuedAt };
}

function assertPrerequisiteRecovery(core, operations, step, auth) {
  const { mandate } = core.authorizeNewsDiscovery({ id:step.id, epoch:step.epoch, requireCurrentUnsignedIssue:true }, auth);
  if (mandate.revision !== step.output.newsPrerequisiteRecovery.mandateRevision) newsWriterScopeChanged();
  const budget = core.getBudget(mandate.id, auth);
  if (budget.currencyConflict || budget.unknownMinor) {
    fail(409, 'ORIGINAL_COST_RECONCILIATION_REQUIRED', 'Resolve the original provider cost before continuing this issue.');
  }
  assertNewsWriterAuthority(core, operations, step, auth);
}

async function preparedNewsCopyReview(core, operations, step, auth, mandate, input, phase, sourceIdentity) {
  const prepared = phase === 'verdict' ? await operations.native.prepareNewsReaderVerdict(input)
    : await operations.native.prepareNewsCopyReview(input);
  if (typeof prepared?.endpoint !== 'string' || !prepared.endpoint || !SHA.test(prepared.wireSha256) ||
      typeof prepared.execute !== 'function') newsWriterScopeChanged();
  const requestKey = hash([step.id, prepared.endpoint, prepared.wireSha256]);
  const identity = hashObject([1, phase, step.output.newsWriterQuoteScope, sourceIdentity, requestKey]);
  const requests = step.output.newsGuidedCopyRequests ?? {};
  const costs = core.listCosts(auth, mandate.id).filter(row => row.stepId === step.id && row.requestKey === requestKey);
  const saved = requests[phase];
  if (saved ? saved.identity !== identity || saved.requestKey !== requestKey : costs.length > 0) newsWriterScopeChanged();
  // The same wire can restore its settled receipt. Recovery cannot mint another
  // attempt after a dispatch whose first receipt is missing or was released.
  if (costs.some(row => row.state === 'unknown' || row.state === 'dispatched' || row.state === 'released' && row.dispatchedAt)) {
    fail(409, 'ORIGINAL_COST_RECONCILIATION_REQUIRED', 'Resolve the original provider cost before continuing this issue.');
  }
  if (!saved) {
    step.output = { ...step.output, newsGuidedCopyRequests:{ ...requests, [phase]:{ identity, requestKey } } };
    await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
  }
  if (phase === 'recovery' || phase === 'verdict') assertPrerequisiteRecovery(core, operations, step, auth);
  else assertNewsWriterAuthority(core, operations, step, auth);
  try {
    return await prepared.execute();
  } catch (error) {
    if (['ORIGINAL_COST_RECONCILIATION_REQUIRED', 'PROVIDER_RECEIPT_CHANGED', 'COST_IDEMPOTENCY_CONFLICT'].includes(error.cause?.code)) {
      fail(409, 'ORIGINAL_COST_RECONCILIATION_REQUIRED', 'The original provider receipt for this edit needs reconciliation.');
    }
    throw error;
  }
}

async function readBoundNewsCopySources(operations, step, mandate, task, brief, facts) {
  const restored = facts ?? await restoreNewsFacts(operations, mandate, task, brief);
  const fullSources = await operations.native.readNewsCopyReviewSources({ brief, facts:restored });
  if (step.output?.newsWriterQuoteRequest !== undefined &&
      step.output.newsWriterQuoteRequest?.sourceIdentity !== newsWriterEvidence(fullSources)) {
    newsWriterScopeChanged();
  }
  return fullSources;
}

function selectedNewsCopySources(step, brief, fullSources) {
  const sources = step.output?.newsWriterQuoteVersion === 1
    ? publicNewsSelectedQuoteFacts(fullSources, brief.sections.map(section => section.evidence.length === 1 ? section.evidence[0] : null))
    : fullSources;
  if (!sources) newsWriterQuotesRequired();
  return sources;
}

async function copyEditNewsBrief(core, operations, step, auth, mandate, task, brief, { facts, editorialNotes, legacyReaderReview, ownerRecovery } = {}) {
  const native = operations.native;
  if (operations.mode === 'fixture' && !native.reviewNewsNotes) return { edition:websiteEditionFor(brief) };
  if (!operations.modelReady || !native.reviewNewsNotes || !native.readNewsCopyReviewSources) {
    fail(422, 'BOT_MODEL_UNCONFIGURED', 'A configured copy editor must review the news before delivery.');
  }
  const evidenceVersion = step.output?.newsReaderEvidenceVersion;
  const guidedPhase = ownerRecovery ? 'recovery' : [1, 2].includes(evidenceVersion) ? editorialNotes ? 'repair' : 'initial' : null;
  if (guidedPhase && (!operations.perRequestMetering || typeof native.prepareNewsCopyReview !== 'function')) newsWriterScopeChanged();
  const { sources, review, reviewedDraft } = await dispatchNewsModel(operations, async () => {
    if (ownerRecovery) assertPrerequisiteRecovery(core, operations, step, auth);
    else assertNewsWriterAuthority(core, operations, step, auth);
    const fullSources = await readBoundNewsCopySources(operations, step, mandate, task, brief, facts);
    let reviewedDraft = brief;
    if (step.output?.newsQuoteContext === 'pending' && step.output.newsDraft?.digest === brief.digest && !editorialNotes) {
      reviewedDraft = completePublicNewsQuotes(brief, fullSources);
      if (!reviewedDraft) {
        fail(422, 'NEWS_EDITORIAL_SOURCE_QUOTE_CONTEXT_REQUIRED', 'The selected public quote needs a complete, unambiguous official release item.');
      }
      step.output = { ...step.output, newsDraft:reviewedDraft, newsQuoteContext:'complete' };
      await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
    }
    const sources = selectedNewsCopySources(step, reviewedDraft, fullSources);
    const sourceIdentity = withEditorialContext(sources, [reviewedDraft.digest, sources.map(fact => fact.releaseBodyHash)]);
    const requestIdentity = hashObject(editorialNotes ? [sourceIdentity, editorialNotes] : sourceIdentity);
    if (editorialNotes && !ownerRecovery) {
      const repair = step.output.newsEditorialRepair;
      if (repair.requestIdentity && repair.requestIdentity !== requestIdentity) {
        fail(422, 'NEWS_EDITORIAL_REPAIR_SCOPE_CHANGED', 'The official evidence changed since this editorial repair began.');
      }
      if (!repair.requestIdentity) {
        step.output = { ...step.output, newsEditorialRepair:{ ...repair, requestIdentity } };
        await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
      }
    }
    const readOriginalCopy = legacyReaderReview && operations.perRequestMetering ? (endpoint, wireSha256) => {
      const requestKey = hash([step.id, endpoint, wireSha256]);
      return core.listCosts(auth, mandate.id).findLast(row => row.stepId === step.id && row.requestKey === requestKey);
    } : undefined;
    const input = { objective:mandate.objective, brief:reviewedDraft, facts:sources,
      ...(legacyReaderReview ? { legacyReaderReview:true, ...(readOriginalCopy ? { readOriginalCopy } : {}) } : {}),
      ...(editorialNotes ? { editorialNotes } : {}) };
    let review;
    if (guidedPhase) {
      review = await preparedNewsCopyReview(core, operations, step, auth, mandate, { ...input, readerEvidenceRepair:true,
        ...(evidenceVersion === 2 ? { readerEvidenceVersion:2 } : {}),
        ...(ownerRecovery ? { ownerPrerequisiteRecovery:true } : {}) }, guidedPhase, requestIdentity);
    } else {
      assertNewsWriterAuthority(core, operations, step, auth);
      review = await paidAction(core, operations, step, auth, 'news_copy_review', () => native.reviewNewsNotes(input), { requestIdentity });
    }
    return { sources, review, reviewedDraft };
  });
  // Early briefs predate stored claimText. Keep every source, quote and chart value frozen.
  const originalFacts = sources.map((fact, i) => ({ ...fact, text:reviewedDraft.sources[i].claimText }));
  const edition = buildNewsBrief({ facts:originalFacts, now:Date.parse(reviewedDraft.issuedAt), copy:review?.value, privateSourceScope:reviewedDraft.privateSourceScope });
  if (!edition || hashObject(edition.sources) !== hashObject(reviewedDraft.sources) ||
      (reviewedDraft.supplementalSources !== undefined && hashObject(edition.supplementalSources ?? []) !== hashObject(reviewedDraft.supplementalSources)) ||
      hashObject(edition.sections.map(section => section.evidence)) !== hashObject(reviewedDraft.sections.map(section => section.evidence)) ||
      hashObject(edition.figure) !== hashObject(reviewedDraft.privateSourceScope ? reviewedDraft.figure : websiteEditionFor(reviewedDraft).figure)) {
    fail(422, 'NEWS_EDITORIAL_REVIEW_REQUIRED', 'The copy edit must preserve the original supporting evidence.');
  }
  return { edition, ...(isPublicNewsBrief(edition) ? { readerIssues:publicNewsReaderReviewIssues(review.value.readerReview, sources) } : {}) };
}

function linkNewsEdition(revision, original) {
  if (revision.digest === original.digest) return undefined;
  const { digest, ...content } = revision;
  const linked = { ...content, originalDigest:original.digest };
  return { ...linked, digest:hashObject(linked) };
}

function newsReaderReviewOutput(edition, readerIssues, operations) {
  if (operations.mode !== 'real' || !isPublicNewsBrief(edition)) return {};
  return { newsReaderReview:{ digest:edition.digest, issues:readerIssues } };
}

async function recoverNewsReaderVerdict(core, operations, step, auth, mandate, task, original, edition, structuralIssues) {
  const recovery = step.output.newsReaderVerdictRecovery;
  const prior = step.output.newsPrerequisiteRecovery;
  if (recovery.stepId !== step.id || recovery.originalDigest !== original.digest ||
      recovery.inputDigest !== edition.digest || recovery.mandateRevision !== mandate.revision ||
      prior?.stepId !== step.id || prior.originalDigest !== original.digest ||
      step.output.newsQuoteContext !== 'complete' || step.output.newsWriterQuoteVersion !== 1 ||
      (recovery.reviewedDigest !== undefined && recovery.reviewedDigest !== edition.digest)) newsWriterScopeChanged();
  if (structuralIssues.length) return structuralIssues;
  assertPrerequisiteRecovery(core, operations, step, auth);
  if (recovery.reviewedDigest === edition.digest) {
    const saved = step.output.newsReaderReview;
    return saved?.digest === edition.digest && Array.isArray(saved.issues) ? saved.issues : publicNewsReaderReviewIssues();
  }
  if (!operations.modelReady || !operations.perRequestMetering || typeof operations.native.prepareNewsReaderVerdict !== 'function' ||
      typeof operations.native.readNewsCopyReviewSources !== 'function') {
    fail(422, 'BOT_MODEL_UNCONFIGURED', 'A configured reader reviewer must evaluate this frozen edition.');
  }
  const issues = await dispatchNewsModel(operations, async () => {
    assertPrerequisiteRecovery(core, operations, step, auth);
    const fullSources = await readBoundNewsCopySources(operations, step, mandate, task, edition);
    const sources = selectedNewsCopySources(step, edition, fullSources);
    const identity = withEditorialContext(sources, [edition.digest, sources.map(source => source.releaseBodyHash)]);
    const result = await preparedNewsCopyReview(core, operations, step, auth, mandate,
      { objective:mandate.objective, brief:edition, facts:sources }, 'verdict', identity);
    return publicNewsReaderReviewIssues(result?.value, sources);
  });
  step.output = { ...step.output, ...newsReaderReviewOutput(edition, issues, operations),
    newsReaderVerdictRecovery:{ ...recovery, reviewedDigest:edition.digest } };
  await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
  return issues;
}

async function checkNewsEdition(core, operations, step, auth, mandate, task, original, edition) {
  const structuralIssues = publicNewsEditorialIssues(edition);
  if (step.output?.newsReaderVerdictRecovery) {
    return recoverNewsReaderVerdict(core, operations, step, auth, mandate, task, original, edition, structuralIssues);
  }
  const review = step.output?.newsReaderReview;
  const readerIssues = review?.digest === edition.digest && Array.isArray(review.issues) ? review.issues : publicNewsReaderReviewIssues();
  const issues = [...structuralIssues, ...readerIssues];
  if (!issues.length) return [];
  const recorded = step.output?.newsEditorialRepair;
  let checkpoint = 'newsEditorialRepair';
  if (recorded?.revisedDigest) {
    const recovery = step.output.newsPrerequisiteRecovery;
    if (!recovery || recovery.revisedDigest) return issues;
    if (recovery.stepId !== step.id || recovery.originalDigest !== original.digest || recovery.inputDigest !== edition.digest ||
        recorded.revisedDigest !== edition.digest || issues.length !== 1 || issues[0] !== PREREQUISITE_ISSUE) newsWriterScopeChanged();
    checkpoint = 'newsPrerequisiteRecovery';
  } else {
    // Record the exact input before a metered edit. A pre-upgrade repair can
    // add reader checks only while its request has no durable identity.
    const legacy = recorded && !recorded.requestIdentity && !review &&
      hashObject(recorded.issueCodes) === hashObject(structuralIssues);
    const repair = legacy ? { ...recorded, issueCodes:issues } : recorded ?? { inputDigest:edition.digest, issueCodes:issues };
    if (repair.inputDigest !== edition.digest || hashObject(repair.issueCodes) !== hashObject(issues)) {
      fail(422, 'NEWS_EDITORIAL_REPAIR_SCOPE_CHANGED', 'The saved editorial repair must resume its exact pre-publication edition.');
    }
    step.output = { ...step.output, newsEditorialRepair:repair };
    await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
  }
  const { edition:revised, readerIssues:revisedIssues } = await copyEditNewsBrief(core, operations, step, auth, mandate, task, edition,
    { editorialNotes:issues, ownerRecovery:checkpoint === 'newsPrerequisiteRecovery' });
  const linked = linkNewsEdition(revised, original);
  const finalEdition = linked ?? original;
  const readerOutput = newsReaderReviewOutput(finalEdition, revisedIssues, operations);
  const { reviewedNewsEdition, ...saved } = step.output;
  step.output = { ...saved, ...(linked ? { reviewedNewsEdition:linked } : {}),
    ...readerOutput, [checkpoint]:{ ...saved[checkpoint], revisedDigest:finalEdition.digest } };
  await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
  return [...publicNewsEditorialIssues(finalEdition), ...(readerOutput.newsReaderReview?.issues ?? publicNewsReaderReviewIssues())];
}

async function prepareNewsBrief(core, operations, step, auth, task, mandate) {
  const privateSourceScope = isPrivateNewsTask(mandate, task) ? { mandateId: mandate.id, taskId: task.id } : undefined;
  for (const previous of [step.output?.newsBrief, step.output?.newsDraft]) {
    if (previous?.privateSourceScope !== undefined && (!isNewsBrief(previous) ||
        !privateSourceScope || previous.privateSourceScope.mandateId !== mandate.id || previous.privateSourceScope.taskId !== task.id)) {
      fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', 'The saved private edition belongs to another task or mandate.');
    }
  }
  let newsBrief = step.output?.newsBrief;
  let reviewedEdition = step.output?.reviewedNewsEdition;
  const signed = operations.newsSite?.readOrder(mandate.id, task.id);
  const realPublic = operations.mode === 'real' && !privateSourceScope;
  const publicOutcome = task.requiredOutcomes.some(goal => goal.outcome === 'public');
  const configuredDirect = realPublic && publicOutcome && !signed && /^schedule:\d+$/u.test(task.triggerKey) &&
    isMarketEditorialObjective(mandate.objective) &&
    Boolean(mandate.trustScope.newsSite && operations.newsSite?.allowsDirectPublication?.(mandate.id));
  let readerReviewVersion = step.output?.newsReaderReviewVersion;
  const hasOldBrief = isNewsBrief(step.output?.newsDraft) || isNewsBrief(newsBrief);
  const hasPriorCost = () => core.listCosts(auth, mandate.id).some(row => row.stepId === step.id);
  const directWriter = step.output?.newsProductEditorialVersion === 1;
  if (!signed && directWriter && !configuredDirect) {
    return hold(core, step, auth, operations, { code:'NEWS_DIRECT_AUTHORIZATION_DISABLED' });
  }
  // A frozen legacy draft or dispatched request keeps its original workflow.
  const directPublication = configuredDirect && (directWriter || (!hasOldBrief &&
    step.output?.newsWriterQuoteRequest === undefined && !hasPriorCost()));
  const quoteWriterAvailable = !directPublication && realPublic && publicOutcome && !signed && operations.perRequestMetering &&
    /^schedule:\d+$/u.test(task.triggerKey) && Boolean(mandate.trustScope.newsSite && operations.newsSite) &&
    typeof operations.native.readNewsWriterSources === 'function' && typeof operations.native.prepareNewsNotes === 'function';
  if (directPublication) {
    const directScope = newsWriterAuthority(operations, mandate, task);
    if (directWriter && step.output.newsProductEditorialScope !== directScope) newsWriterScopeChanged();
    if (!directWriter) {
      step.output = { ...step.output, newsProductEditorialVersion:1, newsProductEditorialScope:directScope };
      await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
    }
  }
  const productEditorial = directPublication && step.output?.newsProductEditorialVersion === 1;
  if (!directPublication && realPublic && !readerReviewVersion && !hasOldBrief && (step.epoch === 1 || !hasPriorCost())) {
    const newWriter = quoteWriterAvailable && step.epoch === 1 && readerReviewVersion === undefined &&
      step.output?.newsWriterQuoteVersion === undefined && step.output?.newsWriterQuoteScope === undefined &&
      step.output?.newsWriterQuoteRequest === undefined && !hasPriorCost();
    readerReviewVersion = 1;
    step.output = { ...step.output, newsReaderReviewVersion:readerReviewVersion,
      ...(newWriter ? { newsWriterQuoteVersion:1, newsWriterQuoteScope:newsWriterAuthority(operations, mandate, task),
        ...(typeof operations.native.prepareNewsCopyReview === 'function' ? {
          newsReaderEvidenceVersion:typeof operations.native.prepareNewsReaderVerdict === 'function' ? 2 : 1,
        } : {}) } : {}) };
    await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
  }
  if (!signed && !directPublication) assertNewsWriterAuthority(core, operations, step, auth);
  const reviewVersion = () => ({
    ...(readerReviewVersion === 1 ? { newsReaderReviewVersion:1 } : {}),
    ...(step.output?.newsProductEditorialVersion === 1 ? { newsProductEditorialVersion:1,
      newsProductEditorialScope:step.output.newsProductEditorialScope } : {}),
    ...(step.output?.newsWriterQuoteVersion === 1 ? { newsWriterQuoteVersion:1, newsWriterQuoteScope:step.output.newsWriterQuoteScope } : {}),
    ...(step.output?.newsWriterQuoteRequest ? { newsWriterQuoteRequest:step.output.newsWriterQuoteRequest } : {}),
    ...([1, 2].includes(step.output?.newsReaderEvidenceVersion) ? { newsReaderEvidenceVersion:step.output.newsReaderEvidenceVersion } : {}),
    ...(step.output?.newsGuidedCopyRequests ? { newsGuidedCopyRequests:step.output.newsGuidedCopyRequests } : {}),
    ...(step.output?.newsPrerequisiteRecovery ? { newsPrerequisiteRecovery:step.output.newsPrerequisiteRecovery } : {}),
    ...(step.output?.newsReaderVerdictRecovery ? { newsReaderVerdictRecovery:step.output.newsReaderVerdictRecovery } : {}),
    ...(step.output?.newsQuoteContext ? { newsQuoteContext:step.output.newsQuoteContext } : {}),
  });
  const usesLegacyReview = () => realPublic && readerReviewVersion !== 1;
  if (!isNewsBrief(newsBrief)) {
    let draft = step.output?.newsDraft;
    let facts;
    if (!isNewsBrief(draft)) {
      const quoteVersion = directPublication ? undefined : step.output?.newsWriterQuoteVersion;
      if ((quoteVersion !== undefined && (quoteVersion !== 1 || !quoteWriterAvailable)) ||
          (!directPublication && step.output?.newsWriterQuoteRequest !== undefined && quoteVersion !== 1)) newsWriterScopeChanged();
      const reviewFact = chargeReview(core, operations, step, auth);
      const runReview = (input, run) => dispatchNewsModel(operations, () => {
        if (step.output?.newsWriterQuoteRequest !== undefined) newsWriterScopeChanged();
        if (!directPublication) assertNewsWriterAuthority(core, operations, step, auth);
        return reviewFact(input, run);
      });
      facts = await operations.readNewsFacts?.({ mandate, task, step, auth, runReview,
        requirePublicReleaseQuote: quoteVersion === 1, ...(productEditorial ? { productEditorial:true } : {}) }) ?? [];
      if (!facts.length) return hold(core, step, auth, operations, {
        state:'retry', code:operations.mode === 'fixture' ? 'NEWS_SOURCE_MATERIAL_PENDING' : 'NEWS_SOURCE_NO_NEW_MATERIAL',
      });
      if (!facts.every(fact => newsSourceFitsScope(fact, privateSourceScope))) {
        fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', 'The reviewed facts do not belong to this news task.');
      }
      if (!operations.modelReady || (quoteVersion !== 1 && !operations.native.composeNewsNotes)) {
        return hold(core, step, auth, operations, { code: 'BOT_MODEL_UNCONFIGURED' });
      }
      const objective = mandate.objective;
      const now = operations.clock();
      if (quoteVersion === 1) {
        const { copy, selectedFacts, issuedAt } = await writeNewsWithQuotes(core, operations, step, auth, mandate, facts, now);
        draft = buildNewsBrief({ facts:selectedFacts, now:issuedAt, copy });
      } else {
        const requestIdentity = hashObject(withEditorialContext(facts, { objective, facts: facts.map(fact => [fact.claimId, fact.sourceDigest]),
          ...(productEditorial ? { productEditorial:true } : {}) }));
        const copy = await dispatchNewsModel(operations, () => paidAction(core, operations, step, auth, 'news_brief_edit',
          () => operations.native.composeNewsNotes({ objective, facts, privateSourceScope,
            ...(productEditorial ? { productEditorial:true } : usesLegacyReview() ? { legacyReaderReview:true } : {}) }), { requestIdentity }));
        draft = buildNewsBrief({ facts, now, copy:copy?.value, privateSourceScope, restorePublicQuoteDelimiters:realPublic && publicOutcome });
      }
      if (!draft) return hold(core, step, auth, operations, {
        code: directPublication ? 'NEWS_ARTICLE_INCOMPLETE' : 'NEWS_EDITORIAL_REVIEW_REQUIRED',
      });
      // The writer can replay an old wire, then advance to the new copy editor
      // because a job with no draft checkpoint never dispatched a copy edit.
      if (realPublic && !directPublication) readerReviewVersion = 1;
      step.output = { newsDraft:draft, ...reviewVersion(), ...(realPublic && publicOutcome && !directPublication ? { newsQuoteContext:'pending' } : {}) };
      await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
    }
    const { edition, readerIssues } = directPublication ? { edition:websiteEditionFor(draft) }
      : await copyEditNewsBrief(core, operations, step, auth, mandate, task, draft, { facts, legacyReaderReview:usesLegacyReview() });
    if (!edition) return hold(core, step, auth, operations, { code:'NEWS_ARTICLE_INCOMPLETE' });
    newsBrief = edition;
    step.output = { newsBrief, ...reviewVersion(), ...(!directPublication ? {
      reviewedNewsDigest:newsBrief.digest, ...newsReaderReviewOutput(newsBrief, readerIssues, operations),
    } : {}) };
    await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
  }
  if (publicOutcome) {
    const signedSite = mandate.trustScope.newsSite;
    if (signedSite && operations.newsSite) {
      // Once a signature exists the site will only accept its original bytes.
      if (!signed && !directPublication && step.output?.reviewedNewsDigest !== newsBrief.digest &&
          !(isNewsBrief(reviewedEdition) && reviewedEdition.originalDigest === newsBrief.digest)) {
        const { edition:revised, readerIssues } = await copyEditNewsBrief(core, operations, step, auth, mandate, task, newsBrief, { legacyReaderReview:usesLegacyReview() });
        reviewedEdition = linkNewsEdition(revised, newsBrief);
        step.output = { newsBrief, reviewedNewsDigest:newsBrief.digest, ...reviewVersion(), ...(reviewedEdition ? { reviewedNewsEdition:reviewedEdition } : {}),
          ...newsReaderReviewOutput(reviewedEdition ?? newsBrief, readerIssues, operations) };
        await core.checkpoint({ id:step.id, epoch:step.epoch, output:step.output }, auth);
      }
      if (!signed && !directPublication && operations.mode === 'real') {
        const issues = await checkNewsEdition(core, operations, step, auth, mandate, task, newsBrief, reviewedEdition ?? newsBrief);
        if (issues.length) return hold(core, step, auth, operations, {
          code:'NEWS_EDITORIAL_QUALITY_REQUIRED', editorialIssues:issues,
        });
        reviewedEdition = step.output?.reviewedNewsEdition;
        if (step.output?.newsQuoteContext !== 'complete') {
          // Old model requests and saved unsigned versions retain their exact
          // points. Admit them only if those original points are already complete.
          const savedEdition = reviewedEdition ?? newsBrief;
          const restored = await restoreNewsFacts(operations, mandate, task, savedEdition);
          const sources = await operations.native.readNewsCopyReviewSources({ brief:savedEdition, facts:restored });
          if (completePublicNewsQuotes(savedEdition, sources)?.digest !== savedEdition.digest) {
            return hold(core, step, auth, operations, { code:'NEWS_EDITORIAL_SOURCE_QUOTE_CONTEXT_REQUIRED' });
          }
          step.output = { ...step.output, newsQuoteContext:'complete' };
        }
      }
      const edition = signed?.brief ?? reviewedEdition ?? newsBrief;
      if (!isPublicNewsBrief(newsBrief) || !isPublicNewsBrief(edition)) {
        fail(422, 'NEWS_SITE_SCOPE_CHANGED', 'The website requires an edition with publicly eligible sources.');
      }
      const output = { newsBrief, ...reviewVersion(), ...(step.output?.reviewedNewsDigest ? { reviewedNewsDigest:step.output.reviewedNewsDigest } : {}),
        ...(reviewedEdition ? { reviewedNewsEdition:reviewedEdition } : {}),
        ...(step.output?.newsReaderReview ? { newsReaderReview:step.output.newsReaderReview } : {}),
        ...(step.output?.newsEditorialRepair ? { newsEditorialRepair:step.output.newsEditorialRepair } : {}) };
      if (!signed && !directPublication && step.output?.newsPrerequisiteRecovery) assertPrerequisiteRecovery(core, operations, step, auth);
      else if (!signed && !directPublication) assertNewsWriterAuthority(core, operations, step, auth);
      const decision = await operations.newsSite.submit({ mandate, task, brief:edition, availableMinor:core.getBudget(mandate.id,auth).availableMinor,
        ...(directPublication ? { ownerDirect:true } : {}),
        reserve:async (orderHash,limitMinor) => {
          const reservation = core.reserveCost({ id:step.id,epoch:step.epoch,provider:'signed_editorial_submission',requestKey:orderHash,
            requestHash:orderHash,currency:'CNY',reservedMinor:limitMinor },auth);
          const dispatch = core.markCostDispatched({id:step.id,epoch:step.epoch,costId:reservation.id},auth);
          if (dispatch.state === 'settled') return { costId:reservation.id,settled:true };
          return { costId:reservation.id,settled:false };
        },
        settle:async (costId,orderHash,cost) => core.settleCost({costId,status:'settled',actualMinor:cost.actualMinor,
          evidenceRef:cost.receiptRef,providerRef:orderHash},auth),
        assertAuthorized:async () => {
          const current = core.getMandate(mandate.id,auth);
          const order = operations.newsSite.readOrder(mandate.id,task.id);
          if (current.state !== 'active' || current.revision !== mandate.revision ||
              current.trustScope.newsSite?.fingerprint !== signedSite.fingerprint ||
              order?.origin !== signedSite.origin || order.briefHash !== hashObject(edition)) {
            fail(409,'NEWS_SITE_SCOPE_CHANGED','官网投稿授权或已签发版本已变更。');
          }
          if (edition.digest !== newsBrief.digest) output.publicationEdition = edition;
          await core.checkpoint({id:step.id,epoch:step.epoch,output},auth);
      } });
      if (edition.digest !== newsBrief.digest && operations.newsSite.readOrder(mandate.id,task.id)) output.publicationEdition = edition;
      if (decision.state === 'public_verified') {
        return report(core,step,auth,'succeeded',{ ...output,newsPublication:decision,dataMode:operations.mode });
      }
      return hold(core,step,auth,operations,{ ...decision,...output });
    }
    const hasTarget = mandate.allowedActions.some(action => action.action === 'publish' && action.visibility === 'public');
    return hold(core, step, auth, operations, { newsBrief,
      code: hasTarget ? 'NEWS_PUBLICATION_READBACK_REQUIRED' : 'NEWS_PUBLICATION_TARGET_REQUIRED' });
  }
  return report(core, step, auth, 'succeeded', { ...step.output, newsBrief, dataMode: operations.mode });
}

async function discovery(core, operations, step, auth, task, mandate) {
  if (newsBriefContract(mandate) && task.requiredOutcomes.some(goal => goal.id === NEWS_BRIEF_GOAL && goal.outcome === 'result')) {
    return prepareNewsBrief(core, operations, step, auth, task, mandate);
  }
  let material;
  if (task.input.sourceId) material = await operations.readOpportunity?.(task);
  else material = task.input.opportunity ?? task.input;
  if (!material) return hold(core, step, auth, operations, { state: 'retry', code: 'BOT_SOURCE_UNAVAILABLE' });
  const opportunity = stripSource(material, task);
  if (!opportunity.claimIds.length) opportunity.claimIds = idList(mandate.trustScope?.claimIds, 50);
  opportunity.facts = await operations.native.resolveClaims(opportunity.claimIds);
  if (mandate.workMode === 'research_only') {
    const sourceClaims = opportunity.facts.map(({ claimId, state, expiresAt, sourceUrl }) => ({ claimId, state, expiresAt, sourceUrl }));
    const privateWork = { kind: 'research', title: opportunity.title,
      state: sourceClaims.length ? 'registered_evidence' : 'evidence_gap', claims: sourceClaims };
    if (!sourceClaims.length) return hold(core, step, auth, operations, { privateWork, code: 'PUBLIC_CLAIM_REQUIRED' });
    return report(core, step, auth, 'succeeded', { privateWork, dataMode: operations.mode });
  }
  const candidateIdentity = identifySourceCandidate(material.candidate);
  let candidateClaim = candidateIdentity?.id;
  const hasCurrentSourceFact = opportunity.facts.some(fact => fact.claimId === candidateClaim);
  if (!hasCurrentSourceFact && operations.registerCandidate && task.input.sourceId &&
      mandate.trustScope.sources.includes(task.input.sourceId) && material.candidate) {
    const registered = await operations.registerCandidate({ task, step, mandate, material,
      runReview: (input, run) => chargeReview(core, operations, step, auth)(input, run),
    });
    if (registered?.state === 'retry') return hold(core, step, auth, operations, registered);
    if (REF.test(registered?.claimId ?? '') && SHA.test(registered?.sourceDigest ?? '') &&
        registered.sourceDigest === candidateIdentity?.sourceDigest) {
      candidateClaim = registered.claimId;
      const approved = (await operations.native.resolveClaims([registered.claimId]))
        .filter(fact => fact.sourceUrl === material.candidate.sourceUrl);
      opportunity.facts = [...new Map([...opportunity.facts, ...approved].map(fact => [fact.claimId, fact])).values()];
    }
  }
  const scope = mandate.trustScope;
  opportunity.artifacts = await operations.native.resolveArtifacts?.(scope.artifacts) ?? [];
  const contributionScope = scope.devto;
  if (contributionScope?.purpose === 'community_technical_education' && REF.test(contributionScope.authorContributionId ?? '')) {
    const contributor = operations.native.resolveAuthorContribution?.(contributionScope.authorContributionId,
      opportunity.facts.map(fact => fact.claimId), opportunity.locale);
    if (contributor) opportunity.authorContributionRef = contributor.id;
  }
  const canReplace = mandate.allowedActions.some(target => target.channelId === 'official-site' && target.form === 'article' &&
    target.action === 'replace' && target.risk === 'low');
  const correction = canReplace ? operations.native.resolveCorrection?.(scope.websiteCorrection, opportunity.facts, opportunity.locale) ??
    operations.native.discoverCorrection?.({ scope: scope.autonomousCorrections, sourceId: task.input.sourceId,
      sourceUrl: material.sourceUrl, sourceText: material.candidate?.text,
      candidateClaimId: operations.mode === 'real' ? candidateClaim : undefined,
      facts: opportunity.facts, locale: opportunity.locale }) ?? null : null;
  if (typeof scope.audience === 'string') opportunity.audience = scope.audience.slice(0, 1000);
  if (REF.test(scope.communityTargetRef ?? '')) opportunity.communityTargetRef = scope.communityTargetRef;
  const zhihu = operations.native.normalizeZhihuScope?.(scope.zhihu);
  if (zhihu) {
    opportunity.zhihu = zhihu;
    if (zhihu.form === 'answer') opportunity.questionRef = zhihu.questionId;
    else opportunity.nativeVariants = { zhihu: 'article' };
  }
  let assessment = null;
  if (opportunity.facts.length) {
    if (!operations.modelReady || typeof operations.semanticPlanner !== 'function') {
      opportunity.assessment = { action: 'defer', reason: 'strategy_not_configured' };
    } else {
      const input = {
        objective: mandate.objective,
        ...(mandate.workMode === 'draft_only' ? { workMode: 'draft_only', audience: opportunity.audience ?? null } : {}),
        opportunity: { title: opportunity.title, locale: opportunity.locale,
          sourceUrl: typeof material.sourceUrl === 'string' ? material.sourceUrl.slice(0, 1300) : null,
          sourceExcerpt: typeof material.excerpt === 'string' && task.input.sourceId !== 'manual' &&
            opportunity.facts.some(fact => fact.sourceUrl === material.sourceUrl) ? material.excerpt.slice(0, 3000) : null },
        facts: opportunity.facts.slice(0, 40),
        published: operations.native.publishedContext?.(opportunity) ?? [],
        correction,
        technicalAuthorContribution: Boolean(opportunity.authorContributionRef),
      };
      const assessmentInputHash = hashObject(input);
      const prior = step.output?.assessment;
      const priorHash = step.output?.assessmentInputHash;
      const ownerDraft = mandate.workMode === 'draft_only' && task.input.provenance === 'owner_request';
      const privateOwnerEvidence = ownerDraft && input.facts.some(fact => fact.reviewedSource);
      const legacyDefer = prior?.action === 'defer' || step.output?.code === 'BOT_PRIVATE_DRAFT_DEFERRED';
      if (ownerDraft && !prior && legacyDefer && !privateOwnerEvidence) {
        return hold(core, step, auth, operations, step.output);
      }
      const reuse = prior && (priorHash === assessmentInputHash || (!priorHash && !(privateOwnerEvidence && legacyDefer)));
      if (!reuse && (prior || legacyDefer) && core.listCosts(auth, mandate.id).some(cost =>
        cost.stepId === step.id && ['reserved', 'dispatched', 'unknown'].includes(cost.state))) {
        fail(409, 'ORIGINAL_COST_RECONCILIATION_REQUIRED', 'Resolve the original decision cost before assessing changed evidence.');
      }
      assessment = validateStrategy(reuse ? prior : await paidAction(core, operations, step, auth,
        'strategy_model', () => operations.semanticPlanner(input), { requestIdentity: privateOwnerEvidence ? assessmentInputHash : undefined }), input.facts);
      if (priorHash !== assessmentInputHash || !prior) {
        const output = { ...step.output, assessment, assessmentInputHash };
        await core.checkpoint({ id: step.id, epoch: step.epoch, output }, auth);
        step.output = output;
      }
      opportunity.assessment = assessment;
      if (assessment.action === 'correct' && (!correction || !assessment.claimIds.includes(correction.claimId))) {
        opportunity.assessment = { action: 'defer', reason: 'original_edition_binding_required' };
      }
      if (opportunity.assessment.action === 'correct' && correction) {
        opportunity.correction = true;
        opportunity.correctionBinding = correction;
        opportunity.websiteSlug = correction.slug;
        opportunity.expectedPreviousReleaseId = correction.releaseId;
        opportunity.supersedesContentId = correction.contentId;
        delete opportunity.authorContributionRef;
      }
      if (['prepare', 'correct'].includes(assessment.action)) {
        opportunity.facts = opportunity.facts.filter(fact => assessment.claimIds.includes(fact.claimId));
      }
      if (opportunity.correctionBinding) {
        const retained = await operations.native.resolveClaims(opportunity.correctionBinding.retainedClaimIds);
        opportunity.facts = [...new Map([...opportunity.facts, ...retained].map(fact => [fact.claimId, fact])).values()];
      }
      opportunity.originalTechnicalWork = Boolean(opportunity.authorContributionRef);
    }
  }
  // The prepare job needs exact claim identifiers. Public excerpts are
  // reloaded on demand and need not appear in the workbench's task receipts.
  opportunity.facts = opportunity.facts.map(({ claimId, state, expiresAt }) => ({ claimId, state, expiresAt }));
  if (mandate.workMode === 'draft_only') {
    const shouldDraft = opportunity.facts.length && opportunity.assessment?.action === 'prepare';
    if (!shouldDraft) return hold(core, step, auth, operations, {
      code: opportunity.facts.length ? 'BOT_PRIVATE_DRAFT_DEFERRED' : 'PUBLIC_CLAIM_REQUIRED',
      privateWork: { kind: 'draft', title: opportunity.title, state: 'evidence_or_strategy_pending' },
    });
    return report(core, step, auth, 'succeeded', { decision: 'prepare', dataMode: operations.mode }, {
      followups: [{ kind: 'prepare', key: 'private-draft', input: { opportunity, channelIds: [] } }],
    });
  }
  const currentCapabilities = await core.listCapabilities(auth);
  const capabilities = Array.isArray(currentCapabilities) ? currentCapabilities : currentCapabilities.items;
  const plan = planChannels({ opportunity, mandate: { ...mandate, requiredOutcomes: task.requiredOutcomes },
    capabilities, catalog: operations.catalog, now: operations.clock(), unavailableConnectors: operations.dev?.configured ? [] : ['devto'] });
  const work = plan.work.filter(row => row.destination);
  const followups = [];
  if (work.length) {
    const queryScope = normalizeGeoScope(mandate, operations.mode);
    if (queryScope && operations.geo.ready) {
      followups.push({ kind: 'observe', key: 'geo-baseline', input: { day: 0, queryScope } });
    }
    followups.push({ kind: 'prepare', key: 'native-article', input: {
      opportunity,
      channelIds: work.map(row => row.channelId),
      channelPreferences: Object.fromEntries(work.map(row => [row.channelId, { formVariant: row.formVariant }])),
    } });
  }
  return report(core, step, auth, 'succeeded', {
    decision: plan.decision.action, preparedChannels: 0, dataMode: operations.mode,
    ...(assessment ? { assessment } : {}),
    queue: { verifiedClaims: Math.min(plan.decision.evidenceRefs.length, 40), modelPriority: assessment?.priority ?? 0 },
    ...(plan.substitutions?.length ? { authorizedSubstitutions: plan.substitutions } : {}),
    exceptions: describeChannelExceptions(plan),
  }, { channelPlan: plan.channels, decision: plan.decision, followups });
}

async function prepare(core, operations, step, auth, task, mandate) {
  if (!operations.modelReady) return hold(core, step, auth, operations, { code: 'BOT_MODEL_UNCONFIGURED' });
  const { opportunity, channelIds } = step.input;
  if (!opportunity || !Array.isArray(channelIds)) fail(422, 'NATIVE_PREPARATION_SCOPE_REQUIRED', 'The planned source and channels are required.');
  const result = await operations.native.prepareArticle({
    taskId: task.id, opportunity, claimIds: opportunity.facts.map(fact => fact.claimId),
    ...(mandate.workMode === 'draft_only' ? { privateDraft: true } : {}),
    jobId: step.output?.jobId ?? step.draftContinuation?.jobId,
    ...(step.draftContinuation ? { truncatedRevisionRetry: step.draftContinuation } : {}),
    onJob: async jobId => {
      await core.checkpoint({ id: step.id, epoch: step.epoch, output: { jobId } }, auth);
      step.output = { ...step.output, jobId };
    },
    runModel: run => paidAction(core, operations, step, auth, 'article_model', run),
    reviewCall: chargeReview(core, operations, step, auth),
  });
  if (result.state !== 'succeeded') return hold(core, step, auth, operations, result);
  if (mandate.workMode === 'draft_only') {
    const { title, body } = result.privateDraft ?? {};
    if (typeof title !== 'string' || !title.trim() || title.length > 500 ||
        typeof body !== 'string' || !body.trim() || body.length > 100_000) {
      return hold(core, step, auth, operations, { code: 'BOT_PRIVATE_DRAFT_UNAVAILABLE', jobId: result.jobId });
    }
    const output = { jobId: result.jobId, contentHash: result.contentHash, dataMode: operations.mode,
      privateWork: { kind: 'draft', state: 'prepared', title, body } };
    if (task.requiredOutcomes.some(goal => goal.id === PUBLICATION_GOAL)) {
      return hold(core, step, auth, operations, { ...output, code: 'NEWS_PUBLICATION_TARGET_REQUIRED' });
    }
    return report(core, step, auth, 'succeeded', output);
  }
  const activeChannels = task.channels.filter(row => channelIds.includes(row.channelId));
  return report(core, step, auth, 'succeeded', { jobId: result.jobId, contentHash: result.contentHash, dataMode: operations.mode }, {
    followups: activeChannels.map(channel => ({
      kind: 'review', key: `native-review:${channel.channelId}`, input: {
        opportunity, jobId: result.jobId, channelId: channel.channelId,
      },
    })),
  });
}

async function review(core, operations, step, auth, task) {
  const channel = task.channels.find(row => row.channelId === step.input.channelId);
  if (!channel?.destination) fail(422, 'CHANNEL_PLAN_REQUIRED', 'The current channel must be part of the frozen work scope.');
  const { opportunity, jobId } = step.input;
  let adaptation = step.output?.adaptation;
  const result = await operations.native.reviewChannel({ taskId: task.id, channel, opportunity, jobId,
    reviewCall: chargeReview(core, operations, step, auth),
    adaptation,
    runAdaptation: run => paidAction(core, operations, step, auth, 'channel_adaptation', run),
    checkpointAdaptation: async draft => {
      await core.checkpoint({ id: step.id, epoch: step.epoch, output: { adaptation: draft } }, auth);
      adaptation = draft;
    },
  });
  if (result.state !== 'succeeded') {
    if (result.code === 'SIGNED_ILLUSTRATIONS_REQUIRED' && operations.native.illustrationConfigured) {
      return hold(core, step, auth, operations, { ...result, state: 'retry' }, channel.required);
    }
    return hold(core, step, auth, operations, { ...result, ...(adaptation ? { adaptation } : {}) }, channel.required);
  }
  if (!result.packageRecord) {
    return report(core, step, auth, 'succeeded', { ...result, state: 'native_plan_prepared', dataMode: operations.mode });
  }
  const scope = { taskId: task.id, channelId: channel.channelId, stepId: step.id, epoch: step.epoch, packageHash: result.packageHash,
    dataMode: operations.mode };
  await core.recordArtifact({ ...scope, artifactRef: result.artifactRef, producer: 'bot-native-preparation',
    visibility: channel.expectedVisibility }, auth);
  await core.recordReview({ ...scope, reportHash: result.reportHash, evidenceRef: `native-review-${result.reportHash}`,
    outcome: 'passed', verified: true }, auth);
  return report(core, step, auth, 'succeeded', { ...result, dataMode: operations.mode }, {
    followups: channel.machinePublish ? [{
      kind: 'publish', key: `publish:${channel.channelId}:${result.packageHash}`,
      input: { channelId: channel.channelId, reviewStepId: step.id, packageHash: result.packageHash },
    }] : [],
  });
}

function exactReview(task, publishInput) {
  const row = task.steps.find(candidate => candidate.id === publishInput.reviewStepId && candidate.kind === 'review' && candidate.state === 'succeeded');
  const result = row?.output;
  if (!result?.packageRecord || row.input.channelId !== publishInput.channelId || result.packageHash !== publishInput.packageHash ||
      hash(result.packageRecord) !== result.packageHash || result.packageRecord.channelId !== publishInput.channelId) {
    fail(409, 'EXACT_REVIEW_REQUIRED', 'Only an exact reviewed package from this task can be submitted.');
  }
  return result;
}

async function settlePublication(core, operations, step, auth, result, packageHash, operationKey) {
  const status = result.status ?? 'unknown';
  await core.recordEffect({
    operationKey, status, packageHash, dataMode: operations.mode, ...(result.authoritative ? { authoritative: true } : {}),
    ...Object.fromEntries(['remoteId', 'receiptRef', 'accountId', 'visibility', 'publishedAt', 'verifiedAt', 'url', 'verificationMethod', 'code']
      .filter(key => result[key] !== undefined && result[key] !== null).map(key => [key, result[key]])),
  }, auth);
  return report(core, step, auth, status === 'verified' ? 'succeeded' :
    status === 'not_executed' ? 'waiting_input' : 'needs_reconcile',
  { status, operationKey, remoteId: result.remoteId ?? null, dataMode: operations.mode });
}

async function publish(core, operations, step, auth, task) {
  const target = task.channels.find(row => row.channelId === step.input.channelId);
  if (!target?.machinePublish) fail(403, 'PUBLISH_CAPABILITY_REQUIRED', 'The exact channel is not enabled for automatic submission.');
  const { packageRecord, packageHash } = exactReview(task, step.input);
  let operationKey;
  async function crossBoundary(release = null) {
    if (release && (release.previousReleaseId !== packageRecord.expectedPreviousReleaseId ||
        release.editionSnapshotHash !== packageRecord.editionHash || release.canonicalPath !== packageRecord.canonicalPath)) {
      fail(409, 'WEBSITE_RELEASE_SCOPE_CHANGED', 'The final activation must match the authorized edition and prior revision.');
    }
    const permit = await core.issuePermit({
      taskId: task.id, channelId: target.channelId, accountId: target.accountId, destination: target.destination,
      form: target.form, action: target.action ?? 'publish', packageHash, visibility: target.expectedVisibility,
      expectedPreviousReleaseId: packageRecord.expectedPreviousReleaseId,
      idempotencyKey: hash([step.id, step.epoch, packageHash, 'permit']),
    }, actor(auth, 'system', 'policy_delegate'));
    const permitId = permit.id ?? permit.permitId;
    const effect = await core.consumePermit({
      permitId, id: step.id, epoch: step.epoch, expectedPreviousReleaseId: packageRecord.expectedPreviousReleaseId,
    }, auth);
    operationKey = effect.operationKey;
    return { ...effect, permitId };
  }
  let result;
  if (target.channelId === 'official-site') {
    result = await operations.native.publishWebsite({
      packageRecord, packageHash, beforeActivate: crossBoundary, reviewCall: chargeReview(core, operations, step, auth),
      checkpoint: output => core.checkpoint({ id: step.id, epoch: step.epoch, output }, auth),
    });
  } else if (target.channelId === 'devto' && operations.dev?.configured) {
    const payload = operations.native.readDevPackage(packageRecord, packageHash, { beforeSubmit: true });
    result = await operations.dev.publish({
      accountId: target.accountId, payload, packageHash,
      beforeSubmit: () => {
        operations.native.readDevPackage(packageRecord, packageHash, { beforeSubmit: true });
        return crossBoundary();
      },
      onSubmitted: output => core.checkpoint({ id: step.id, epoch: step.epoch, output }, auth),
    });
  } else {
    fail(503, 'PUBLISH_CONNECTOR_UNAVAILABLE', 'The enabled official connector is unavailable.');
  }
  if (result.state === 'retry' && !operationKey) return hold(core, step, auth, operations, result, target.required);
  if (!operationKey) return hold(core, step, auth, operations, { state: 'needs_reconcile', code: 'PUBLICATION_ORIGINAL_EFFECT_REQUIRED' });
  return settlePublication(core, operations, step, auth, result, packageHash, operationKey);
}

async function reconcile(core, operations, step, auth, task) {
  const effect = await core.getEffect(step.input.operationKey, auth);
  if (effect.state === 'verified' || effect.state === 'not_executed') {
    return report(core, step, auth, 'succeeded', { operationKey: effect.operationKey, status: effect.state, dataMode: operations.mode });
  }
  const original = task.steps.find(row => row.id === effect.stepId && row.kind === 'publish');
  if (!original) return hold(core, step, auth, operations, { state: 'needs_reconcile', code: 'ORIGINAL_PUBLICATION_EVIDENCE_REQUIRED' });
  const { packageRecord, packageHash } = exactReview(task, original.input);
  if (effect.packageHash !== packageHash) fail(409, 'RECONCILIATION_SCOPE_CHANGED', 'The original effect does not bind this exact package.');
  const remoteId = effect.remoteId ?? original.output?.remoteId ?? null;
  const result = packageRecord.channelId === 'official-site' ? await operations.native.reconcileWebsite({
    packageRecord, packageHash, operationKey: effect.operationKey, remoteId,
  }) : operations.dev?.configured ? await operations.dev.reconcile({
    accountId: packageRecord.accountId, payload: operations.native.readDevPackage(packageRecord, packageHash),
    operationKey: effect.operationKey, packageHash, remoteId,
    submittedAfter: effect.consumedAt ?? effect.createdAt ?? null,
  }) : { status: 'unknown' };
  if (result.status !== 'verified') return hold(core, step, auth, operations, { state: 'retry', code: 'ORIGINAL_OUTCOME_UNRESOLVED' });
  return settlePublication(core, operations, step, auth, result, packageHash, effect.operationKey);
}

async function observe(core, operations, step, auth, task, mandate) {
  const scope = normalizeGeoScope(mandate, operations.mode);
  const { observationId, targetUrl } = step.input;
  if (!scope || !operations.geo.ready) {
    if (observationId) {
      await core.recordObservation({ observationId, stepId: step.id, epoch: step.epoch,
        evidenceRef: `geo-unavailable-${hash(observationId)}`, questionSetRef: scope?.questionRevision ?? 'unconfigured',
        observedAt: operations.clock(), denominator: scope?.queryIds.length ?? 0, paired: 0, citations: 0,
        status: 'unavailable', dataMode: operations.mode }, auth);
    }
    return hold(core, step, auth, operations, { code: 'GEO_PROVIDER_UNCONFIGURED' }, false);
  }
  if (step.input.queryScope && hash(step.input.queryScope) !== hash(scope)) {
    fail(409, 'GEO_QUESTION_SCOPE_CHANGED', 'The original observation scope has changed.');
  }
  const geo = await paidAction(core, operations, step, auth, 'geo_observation', () =>
    operations.geo.collect(scope, { expectedUrls: targetUrl ? [targetUrl] : [] }));
  const observedAt = operations.clock();
  let comparison = null;
  if (observationId) {
    const original = task.observations.find(row => row.id === observationId);
    const earliest = task.steps.find(row => row.key === 'geo-baseline' && row.state === 'succeeded')?.output;
    comparison = compareGeoRounds(earliest && earliest.observedAt <= original?.basePublicationAt ? earliest : null, geo, targetUrl);
    await core.recordObservation({
      observationId, stepId: step.id, epoch: step.epoch,
      evidenceRef: `geo-paired-${hash([earliest?.evidenceRef ?? null, geo.evidenceRef, comparison])}`,
      questionSetRef: scope.questionRevision, observedAt,
      denominator: geo.planned, paired: comparison.paired, citations: comparison.citations, status: comparison.status,
      dataMode: operations.mode,
    }, auth);
  }
  return report(core, step, auth, 'succeeded', { ...geo, day: step.input.day, observedAt,
    ...(comparison ? { comparison } : {}), dataMode: operations.mode });
}

/**
 * auth is constructed by the in-process daemon for the exact leased role.
 * Never pass an HTTP payload through as a service identity.
 */
export async function runBotStep(core, operations, step, auth) {
  if (step.dataMode !== operations.mode || step.actorId !== auth.actorId) {
    fail(403, 'OPERATIONS_LEASE_SCOPE_DENIED', 'This service identity does not hold the operation lease.');
  }
  try {
    const task = await core.getTask(step.taskId, auth);
    let mandate = await core.getMandate(step.mandateId, auth);
    // Keep the private preparatory work available even when the publication
    // request has no target grant. A receipt still owes the public outcome.
    const unboundPublication = !mandate.allowedActions.length && task.requiredOutcomes.some(goal => goal.id === PUBLICATION_GOAL);
    if (unboundPublication && !newsBriefContract(mandate)) mandate = { ...mandate, workMode: 'draft_only' };
    if (mandate.workMode === 'research_only' && !['discover', 'research'].includes(step.kind) ||
        mandate.workMode === 'draft_only' && !['discover', 'research', 'prepare'].includes(step.kind)) {
      return hold(core, step, auth, operations, { code: 'PRIVATE_WORK_SCOPE_CONFLICT' });
    }
    switch (step.kind) {
      case 'discover':
      case 'research': return await discovery(core, operations, step, auth, task, mandate);
      case 'prepare': return await prepare(core, operations, step, auth, task, mandate);
      case 'review': return await review(core, operations, step, auth, task);
      case 'publish': return await publish(core, operations, step, auth, task);
      case 'reconcile': return await reconcile(core, operations, step, auth, task);
      case 'observe': return await observe(core, operations, step, auth, task, mandate);
      default: fail(422, 'BOT_OPERATION_KIND_INVALID', 'This worker has no execution contract for the leased operation.');
    }
  } catch (error) {
    const code = stateCode(error, 'BOT_NATIVE_OPERATION_FAILED');
    if (['NEWS_SOURCE_NO_NEW_MATERIAL', 'NEWS_SOURCE_REVIEW_REQUIRED'].includes(code)) {
      return hold(core, step, auth, operations, { code,
        ...(code === 'NEWS_SOURCE_NO_NEW_MATERIAL' ? { state:'retry' } : {}),
        ...(error.details?.sourceStatus ? { sourceStatus:error.details.sourceStatus } : {}),
      });
    }
    if (PENDING_REVIEW.has(code) || ['BOT_NEWS_SOURCES_UNAVAILABLE','NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE',
      'NEWS_MODEL_BALANCE_INSUFFICIENT','NEWS_MODEL_BALANCE_UNAVAILABLE'].includes(code)) return hold(core, step, auth, operations, {
      state: 'retry', code, ...(error.botPendingCostId ? { pendingCostId: error.botPendingCostId } : {}),
    });
    if (['STALE_LEASE', 'OPERATIONS_LEASE_SCOPE_DENIED'].includes(code)) throw error;
    if (['ORIGINAL_COST_RECONCILIATION_REQUIRED', 'ACTUAL_COST_EVIDENCE_REQUIRED'].includes(code)) {
      return hold(core, step, auth, operations, { state: 'needs_reconcile', code });
    }
    if (BLOCKED_CODES.has(code) || error.status === 403 || error.status === 422) {
      return hold(core, step, auth, operations, { code });
    }
    return report(core, step, auth, 'failed', { ...step.output, code, dataMode: operations.mode });
  }
}
