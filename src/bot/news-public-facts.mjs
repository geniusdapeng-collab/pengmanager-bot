import { hashObject, hashText } from '../domain/hash.mjs';
import { WEEK, fail } from './core-store.mjs';
import { approveSourceCandidate } from './daemon.mjs';
import { readPinnedNewsMetadata } from './news-sources.mjs';
import { newsBriefContract } from './quick-task.mjs';
import { identifySourceCandidate } from './sources.mjs';

const SHA = /^[a-f0-9]{64}$/u;
const destinationCriterion = '核对事实的时效、语义准确性和公开范围。publicSourceAuthority 是工作台依据有效委托、当前执行租约、官网签名绑定及官方标签回读生成的校验结果，表明委托人已经允许为约定官网的每日资讯登记这条已公开的发行事实。以 officialRelease.published_at 核对发布时间，并判断 exact claim 和原文是否符合本次 approved_public 请求。第三方披露许可、成稿、图片、签名投稿及官网回执分别由其原审核环节验证。原文或授权范围不符须标记 fail，证据不足须标记 unknown。';

function rejectUnlessApproved(receipt) {
  if (receipt.decision === 'approve') return receipt;
  const code = receipt.decision === 'reject' ? 'AI_APPROVAL_REJECTED' : 'AI_APPROVAL_NEEDS_EVIDENCE';
  fail(409, code, '独立事实核验尚未通过。', { aiReview: receipt });
}

export function createPublicNewsRegistration({ app, approval, core, newsSite, readMetadata = readPinnedNewsMetadata, clock = Date.now }) {
  return async ({ candidate, mandate, task, step, auth, runReview }) => {
    const identity = identifySourceCandidate(candidate);
    const published = Date.parse(candidate?.publishedAt);
    function authorize() {
      const live = core.authorizeNewsDiscovery({ id: step.id, epoch: step.epoch }, auth);
      const current = live.mandate;
      const binding = current.trustScope.newsSite;
      const now = clock();
      if (!identity || !(published <= now && now - published <= WEEK) ||
          current.id !== mandate.id || current.revision !== mandate.revision ||
          live.task.id !== task.id || live.task.mandateId !== current.id || live.task.title !== current.objective ||
          !(live.task.triggerKey === 'quick-task:initial' || /^schedule:\d+$/u.test(live.task.triggerKey)) ||
          !live.task.requiredOutcomes.some(goal => goal.outcome === 'public' && (!goal.channelId || goal.channelId === 'official-site')) ||
          !newsBriefContract(current)?.publicationRequested || current.trustScope.claimIds?.length ||
          !binding || binding.origin !== newsSite?.origin || !SHA.test(binding.fingerprint) ||
          newsSite.describe(current.id).fingerprint !== binding.fingerprint) {
        fail(403, 'NEWS_SITE_SCOPE_CHANGED', '只有当前官网委托可登记经独立核验的本次官方发行事实。');
      }
      return { mandateId: current.id, mandateRevision: current.revision,
        target: { channelId: 'official-site', origin: binding.origin, fingerprint: binding.fingerprint } };
    }
    authorize();

    function checkClaim(input) {
      const { claim, requestedPublicLevel, sourceExcerpt } = input.evidence;
      if (input.kind !== 'geo_claim' || input.subjectId !== identity.id || input.proof !== undefined ||
          input.snapshotHash !== hashObject(input.evidence) || !Array.isArray(input.criteria) || input.criteria.length !== 2 ||
          claim?.id !== identity.id || claim.type !== 'project' || claim.state !== 'draft' || claim.publicLevel !== 'private' ||
          claim.text !== candidate.text || claim.sensitivity !== 'low' || claim.evidenceLevel !== 'B' || claim.expiresAt !== null ||
          claim.source?.url !== candidate.sourceUrl || claim.source.label !== candidate.sourceLabel || claim.source.visibility !== 'public' ||
          requestedPublicLevel !== 'approved_public' || sourceExcerpt !== candidate.sourceExcerpt) {
        fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', '发行来源、原文或待审公开级别与工作台事实记录不符。');
      }
    }

    async function readAttempt(input) {
      const prior = await approval.readLocalAttempt(input);
      if (prior.state === 'unresolved') {
        fail(409, 'ORIGINAL_COST_RECONCILIATION_REQUIRED', '原事实审核调用仍待对账。');
      }
      return prior.receipt;
    }

    return approveSourceCandidate({ app, candidate, async reviewCandidate(input) {
      checkClaim(input);
      const prior = await readAttempt(input);
      if (prior) {
        // The extra evidence addresses the authorization criterion. Keep any
        // original denial or uncertainty about what the release actually says.
        const sourceJudgment = prior.findings.find(item => item.criterion === 'criterion-1');
        if (prior.decision === 'approve' || sourceJudgment?.status !== 'pass') {
          authorize();
          return rejectUnlessApproved(prior);
        }
      }
      const officialRelease = await readMetadata(candidate, clock());
      const evidence = { ...input.evidence, publicSourceAuthority: {
        ...authorize(), use: 'daily_news_official_site_source', officialRelease,
        claimId: identity.id, sourceDigest: identity.sourceDigest, excerptSha256: hashText(candidate.sourceExcerpt),
      } };
      // The lease and occurrence are checked again on every use. The review
      // identity stays stable for the same signed mandate and source.
      const order = { ...input, evidence, criteria: [input.criteria[0], destinationCriterion] };
      const existing = await readAttempt(order);
      const receipt = existing ?? await runReview(order, request => {
        authorize();
        return approval.review(request ?? order);
      });
      authorize();
      return rejectUnlessApproved(receipt);
    } });
  };
}
