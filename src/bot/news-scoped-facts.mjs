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

function reviewInput(mandate, task, candidate, officialRelease) {
  const scope = scopeFor(mandate, task);
  const { sourceDigest } = identifySourceCandidate(candidate);
  const evidence = {
    scope, objective: mandate.objective, workMode: mandate.workMode, requestedUse: 'private_task_brief_only',
    trustScope: { sources: mandate.trustScope.sources ?? [], claimIds: mandate.trustScope.claimIds ?? [] },
    requiredOutcomes: task.requiredOutcomes, officialRelease, sourceUrl: candidate.sourceUrl,
    claimText: candidate.text, sourceExcerpt: candidate.sourceExcerpt,
  };
  if (editorialSensitiveFindings(evidence).length) fail(422, 'AI_REVIEW_EVIDENCE_SENSITIVE', '私有审核材料包含敏感信息。');
  return { kind: 'news_private_fact', subjectId: privateNewsClaimId(scope, sourceDigest),
    snapshotHash: hashObject(evidence), evidence, criteria: [
      '逐项核对事实原文的项目、版本、时间及变更陈述。officialRelease 是同一项目、同一标签的 GitHub 官方 REST 响应字段；发布时间核对 published_at，变更内容核对 sourceExcerpt。证据不足写明缺口。',
      '核对本条事实用于该委托和任务的内部简报是否符合目标、时效与范围。审核仅针对 private_task_brief_only，不授予公开、对外发送或跨任务复用权。',
    ] };
}

function reviewedFact(mandate, task, candidate, input, receipt) {
  const order = aiApprovalWorkOrder(input);
  if (!receipt) return null;
  if (receipt.schema !== 'pengmanager.ai-approval/v1' || receipt.kind !== order.kind || receipt.actor !== 'ai-reviewer' ||
      receipt.decision !== 'approve' || receipt.subjectId !== order.subjectId || receipt.snapshotHash !== order.snapshotHash ||
      receipt.evidenceHash !== order.evidenceHash || !SHA.test(receipt.modelReceipt?.responseHash ?? '') ||
      !Number.isFinite(Date.parse(receipt.reviewedAt))) {
    fail(409, 'AI_APPROVAL_RECEIPT_INVALID', '私有事实须回读本次任务和原始证据的独立审核回执。');
  }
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
  return {
    async review({ mandate, task, candidate, runReview }) {
      if (!usable(mandate, task)) fail(403, 'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE', '私有审核须绑定当前有效的内部简报委托。');
      const claimId = privateNewsClaimId(scopeFor(mandate, task), identifySourceCandidate(candidate).sourceDigest);
      let pinned = readRecord(pathFor(claimId));
      if (!pinned) {
        const officialRelease = await readMetadata(candidate, clock());
        pinned = putRecord(directory, claimId, { candidate, officialRelease });
      }
      if (hashObject(pinned.candidate) !== hashObject(candidate)) fail(409, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', '冻结材料与待审事实不同。');
      const input = reviewInput(mandate, task, candidate, pinned.officialRelease);
      const existing = await approval.readExisting(input);
      if (!existing) await runReview(input, request => approval.review(request ?? input));
      const receipt = existing ?? await approval.readExisting(input);
      if (!receipt) fail(409, 'AI_APPROVAL_REVIEW_UNRESOLVED', '原私有事实审核结果尚未回读。');
      return reviewedFact(mandate, task, candidate, input, receipt);
    },
    async resolve({ mandate, task, source }) {
      if (!usable(mandate, task) || !PRIVATE_CLAIM.test(source?.claimId ?? '') ||
          source.privateSourceScope?.taskId !== task.id || source.privateSourceScope?.mandateId !== mandate.id ||
          privateNewsClaimId(scopeFor(mandate, task), source.sourceDigest) !== source.claimId) return null;
      const pinned = readRecord(pathFor(source.claimId));
      if (!pinned || identifySourceCandidate(pinned.candidate)?.sourceDigest !== source.sourceDigest) return null;
      const input = reviewInput(mandate, task, pinned.candidate, pinned.officialRelease);
      const fact = reviewedFact(mandate, task, pinned.candidate, input, await approval.readExisting(input));
      if (!fact || source.url !== fact.sourceUrl || source.label !== fact.project + ' · ' + fact.version ||
          source.publishedAt !== fact.publishedAt || source.excerptHash !== fact.reviewedSource.sha256 ||
          source.reviewHash !== fact.reviewedSource.claimSourceReview.hash ||
          (source.claimText !== undefined && source.claimText !== fact.text)) return null;
      return fact;
    },
  };
}
