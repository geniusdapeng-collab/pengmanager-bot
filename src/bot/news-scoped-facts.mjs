import { join } from 'node:path';
import { editorialSensitiveFindings } from '../domain/editorial.mjs';
import { hashObject, hashText } from '../domain/hash.mjs';
import { aiApprovalWorkOrder } from '../services/ai-approval.mjs';
import { fail } from './core-store.mjs';
import { putRecord, readRecord } from './files.mjs';
import { identifySourceCandidate } from './sources.mjs';

const PRIVATE_CLAIM = /^PN-[a-f0-9]{36}$/u;
const SHA = /^[a-f0-9]{64}$/u;

export function privateNewsClaimId(scope, sourceDigest) {
  return 'PN-' + hashObject([scope.mandateId, scope.taskId, sourceDigest]).slice(0, 36);
}

export function isPrivateNewsTask(mandate, task) {
  const resultsOnly = goals => Array.isArray(goals) && goals.some(goal => goal.id === 'daily-news-brief') &&
    goals.every(goal => goal.outcome === 'result' && goal.channelId == null);
  return Boolean(mandate?.id && task?.id && task.mandateId === mandate.id && task.dataMode === 'real' &&
    mandate.dataMode === 'real' && mandate.state === 'active' && mandate.workMode === 'draft_only' &&
    resultsOnly(mandate.requiredOutcomes) && resultsOnly(task.requiredOutcomes) &&
    !mandate.allowedActions?.length && !mandate.optionalTargets?.length && !mandate.allowedSubstitutions?.length &&
    mandate.trustScope && !mandate.trustScope.newsSite);
}

function scopeFor(mandate, task) {
  return { mandateId: mandate.id, taskId: task.id };
}

// Preserve the original work order byte-for-byte for v1 decisions and pending dispatches.
function reviewInput(mandate, task, candidate, officialRelease, latestStable, priorReview) {
  const scope = scopeFor(mandate, task);
  const { sourceDigest } = identifySourceCandidate(candidate);
  const evidence = {
    scope, objective: mandate.objective, workMode: mandate.workMode, requestedUse: 'private_task_brief_only',
    trustScope: { sources: mandate.trustScope.sources ?? [], claimIds: mandate.trustScope.claimIds ?? [] },
    requiredOutcomes: task.requiredOutcomes, officialRelease, sourceUrl: candidate.sourceUrl,
    claimText: candidate.text, sourceExcerpt: candidate.sourceExcerpt,
    ...(latestStable ? { reviewStage: 'source_selection', latestStable,
      ...(mandate.timeZone ? { mandateTimeZone: mandate.timeZone } : {}) } : {}),
    ...(priorReview ? { priorReview } : {}),
  };
  if (editorialSensitiveFindings(evidence).length) fail(422, 'AI_REVIEW_EVIDENCE_SENSITIVE', '私有审核材料包含敏感信息。');
  return { kind: 'news_private_fact', subjectId: privateNewsClaimId(scope, sourceDigest),
    snapshotHash: hashObject(evidence), evidence, criteria: latestStable ? [
      '核对选材事实的项目、版本、发布时间及变更陈述。以 officialRelease 的 published_at 核对发布时间，以 sourceExcerpt 核对变更。原文不足或不符时如实记录。',
      '仅判断该来源是否适合本任务内部简报的读者、主题、时效与来源限制。比较 officialRelease 和 latestStable 的官方端点和发行身份，按 observedAt（UTC 实际读取时刻）核对当时 GitHub 标为最新的稳定版，区分发布日期与核对日期。不能由此推断此前或之后也为最新。场景阐释、最小验证建议、数据图与最终行文是成稿审核项，待实际稿件生成后逐项核对。本次仅允许本任务内部选材。',
    ] : [
      '逐项核对事实原文的项目、版本、时间及变更陈述。officialRelease 是同一项目、同一标签的 GitHub 官方 REST 响应字段；发布时间核对 published_at，变更内容核对 sourceExcerpt。证据不足写明缺口。',
      '核对本条事实用于该委托和任务的内部简报是否符合目标、时效与范围。审核仅针对 private_task_brief_only，不授予公开、对外发送或跨任务复用权。',
    ] };
}

function verifyReceipt(input, receipt, decision) {
  const order = aiApprovalWorkOrder(input);
  if (receipt?.schema !== 'pengmanager.ai-approval/v1' || receipt.kind !== order.kind || receipt.actor !== 'ai-reviewer' ||
      receipt.decision !== decision || receipt.subjectId !== order.subjectId || receipt.snapshotHash !== order.snapshotHash ||
      receipt.evidenceHash !== order.evidenceHash || !SHA.test(receipt.modelReceipt?.responseHash ?? '') ||
      !Number.isFinite(Date.parse(receipt.reviewedAt))) {
    fail(409, 'AI_APPROVAL_RECEIPT_INVALID', '私有事实须回读本次任务和原始证据的独立审核回执。');
  }
  return order;
}

function reviewedFact(mandate, task, candidate, input, receipt) {
  if (!receipt) return null;
  const order = verifyReceipt(input, receipt, 'approve');
  const { project, version, publishedAt, text, sourceUrl, sourceExcerpt } = candidate;
  return { claimId: order.subjectId, state: 'approved', privateSourceScope: scopeFor(mandate, task),
    project, version, publishedAt, text, sourceUrl, sourceDigest: identifySourceCandidate(candidate).sourceDigest,
    reviewedSource: { claimId: order.subjectId, registeredClaimUrl: sourceUrl,
      excerpt: sourceExcerpt, sha256: hashText(sourceExcerpt),
      claimSourceReview: { hash: receipt.evidenceHash, reviewedAt: receipt.reviewedAt } } };
}

// Private evidence lives outside the global claim store. The approval service owns the decision
// and provider receipt. A pinned source envelope on its own can never authorize a fact.
export function createPrivateNewsFacts({ directory, approval, readMetadata, clock = Date.now }) {
  const usable = (mandate, task) => isPrivateNewsTask(mandate, task) &&
    (mandate.expiresAt == null || mandate.expiresAt > clock()) && !mandate.trustScope.claimIds?.length;
  function pathFor(id) { return join(directory, id + '.json'); }
  const inFlight = new Map();

  function currentInput(mandate, task, pinned, latestStable, priorReview) {
    const { candidate, officialRelease } = pinned;
    const endpoint = 'https://api.github.com/repos/' + candidate.project + '/releases/';
    const observed = Date.parse(latestStable?.observedAt);
    if (!Number.isFinite(observed) || observed > clock() || observed < Date.parse(candidate.publishedAt) ||
        (priorReview && observed < Date.parse(priorReview.reviewedAt)) ||
        latestStable.endpoint !== endpoint + 'latest' || !SHA.test(latestStable.releaseBodySha256 ?? '') ||
        officialRelease.endpoint !== endpoint + 'tags/' + encodeURIComponent(candidate.version) ||
        !Number.isSafeInteger(officialRelease.id) || officialRelease.id < 1 ||
        officialRelease.url !== endpoint + officialRelease.id || officialRelease.html_url !== candidate.sourceUrl ||
        officialRelease.tag_name !== candidate.version || Date.parse(officialRelease.published_at) !== Date.parse(candidate.publishedAt) ||
        officialRelease.draft !== false || officialRelease.prerelease !== false ||
        ['id','url','html_url','tag_name','published_at','draft','prerelease'].some(key => officialRelease[key] !== latestStable[key])) {
      fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', '最新稳定版的回读时间或发行身份与冻结材料不符。');
    }
    return reviewInput(mandate, task, candidate, officialRelease, latestStable, priorReview);
  }

  function originalInput(mandate, task, pinned) {
    if (pinned.schemaVersion === undefined) return reviewInput(mandate, task, pinned.candidate, pinned.officialRelease);
    const input = currentInput(mandate, task, pinned, pinned.latestStable);
    if (pinned.schemaVersion !== 2 || aiApprovalWorkOrder(input).evidenceHash !== pinned.originalOrderHash) {
      fail(409, 'AI_APPROVAL_RECEIPT_INVALID', '原始私有选材审单与冻结材料不符。');
    }
    return input;
  }

  function decide(input, runReview) {
    const key = aiApprovalWorkOrder(input).evidenceHash;
    if (!inFlight.has(key)) {
      const readOrDispatch = async () => {
        const existing = await approval.readExisting(input);
        if (existing) return existing;
        await runReview(input, request => approval.review(request ?? input));
        const receipt = await approval.readExisting(input);
        if (!receipt) fail(409, 'AI_APPROVAL_REVIEW_UNRESOLVED', '原私有事实审核结果尚未回读。');
        return receipt;
      };
      inFlight.set(key, readOrDispatch().finally(() => inFlight.delete(key)));
    }
    return inFlight.get(key);
  }

  async function supplementInput(mandate, task, pinned, original, allowReadback) {
    // Only an actual, stored v1 decision can open the one supplementary work order.
    let prior;
    try { await approval.readExisting(original); }
    catch (error) {
      if (error.code !== 'AI_APPROVAL_NEEDS_EVIDENCE') throw error;
      const receipt = error.details?.aiReview;
      verifyReceipt(original, receipt, 'needs_evidence');
      const findings = receipt.findings;
      if (!Array.isArray(findings) || findings.length !== 2 ||
          !findings.some(f => f.criterion === 'criterion-1' && f.status === 'pass') ||
          !findings.some(f => f.criterion === 'criterion-2' && f.status === 'unknown')) throw error;
      prior = { decision: receipt.decision, evidenceHash: receipt.evidenceHash, responseHash: receipt.modelReceipt.responseHash,
        reviewedAt: receipt.reviewedAt, findings };
    }
    if (!prior) return null;
    const key = original.subjectId + '-latest';
    let supplement = readRecord(pathFor(key));
    if (!supplement && allowReadback) {
      const readback = await readMetadata(pinned.candidate, clock);
      if (hashObject(readback.officialRelease) !== hashObject(pinned.officialRelease)) {
        fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', '补证标签与原审记录不是同一发行。');
      }
      const input = currentInput(mandate, task, pinned, readback.latestStable, prior);
      supplement = putRecord(directory, key, { priorEvidenceHash: prior.evidenceHash,
        orderHash: aiApprovalWorkOrder(input).evidenceHash, latestStable: readback.latestStable });
    }
    if (!supplement) return null;
    const input = currentInput(mandate, task, pinned, supplement.latestStable, prior);
    if (supplement.priorEvidenceHash !== prior.evidenceHash || aiApprovalWorkOrder(input).evidenceHash !== supplement.orderHash) {
      fail(409, 'AI_APPROVAL_RECEIPT_INVALID', '补证工作单与原记录不符。');
    }
    return input;
  }

  return {
    async review({ mandate, task, candidate, runReview }) {
      if (!usable(mandate, task)) fail(403, 'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE', '私有审核须绑定当前有效的内部简报委托。');
      const claimId = privateNewsClaimId(scopeFor(mandate, task), identifySourceCandidate(candidate).sourceDigest);
      let pinned = readRecord(pathFor(claimId));
      if (!pinned) {
        const metadata = await readMetadata(candidate, clock);
        const record = { schemaVersion: 2, candidate, ...metadata };
        const input = currentInput(mandate, task, record, record.latestStable);
        pinned = putRecord(directory, claimId, { ...record, originalOrderHash: aiApprovalWorkOrder(input).evidenceHash });
      }
      if (hashObject(pinned.candidate) !== hashObject(candidate)) fail(409, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', '冻结材料与待审事实不同。');
      let input = originalInput(mandate, task, pinned);
      let receipt;
      try { receipt = await decide(input, runReview); }
      catch (error) {
        if (pinned.schemaVersion !== undefined || error.code !== 'AI_APPROVAL_NEEDS_EVIDENCE') throw error;
        const next = await supplementInput(mandate, task, pinned, input, true);
        if (!next) throw error;
        input = next;
        receipt = await decide(input, runReview);
      }
      return reviewedFact(mandate, task, candidate, input, receipt);
    },
    async resolve({ mandate, task, source }) {
      if (!usable(mandate, task) || !PRIVATE_CLAIM.test(source?.claimId ?? '') ||
          source.privateSourceScope?.taskId !== task.id || source.privateSourceScope?.mandateId !== mandate.id ||
          privateNewsClaimId(scopeFor(mandate, task), source.sourceDigest) !== source.claimId) return null;
      const pinned = readRecord(pathFor(source.claimId));
      if (!pinned || identifySourceCandidate(pinned.candidate)?.sourceDigest !== source.sourceDigest) return null;
      let input = originalInput(mandate, task, pinned);
      if (aiApprovalWorkOrder(input).evidenceHash !== source.reviewHash) {
        if (pinned.schemaVersion !== undefined || !readRecord(pathFor(source.claimId + '-latest'))) return null;
        input = await supplementInput(mandate, task, pinned, input, false);
        if (!input || aiApprovalWorkOrder(input).evidenceHash !== source.reviewHash) return null;
      }
      const fact = reviewedFact(mandate, task, pinned.candidate, input, await approval.readExisting(input));
      if (!fact || source.url !== fact.sourceUrl || source.label !== fact.project + ' · ' + fact.version ||
          source.publishedAt !== fact.publishedAt || source.excerptHash !== fact.reviewedSource.sha256 ||
          source.reviewHash !== fact.reviewedSource.claimSourceReview.hash ||
          (source.claimText !== undefined && source.claimText !== fact.text)) return null;
      return fact;
    },
  };
}
