import { join } from 'node:path';
import { aiApprovalWorkOrder, validateApprovalVerdict } from '../services/ai-approval.mjs';
import { editorialSensitiveFindings } from '../domain/editorial.mjs';
import { parseStrictJson } from '../domain/strict-json.mjs';
import { hash, fail, json } from './core-store.mjs';
import { digest, privateDirectory, putRecord, readRecord } from './files.mjs';
import { createBotOperations, runBotStep } from './operations.mjs';
import { requestOpportunityAssessment } from './operations-native.mjs';
import { articleSources, pinnedPages } from './article-evidence.mjs';
import { codexSubscription, subscriptionCalls } from './subscription.mjs';

const text = { type: 'string' };
const list = items => ({ type: 'array', items });
const fields = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const assessment = fields({ action: { type: 'string', enum: ['prepare', 'skip', 'defer'] }, reason: text, claimIds: list(text) });
const decision = fields({ decision: { type: 'string', enum: ['approve', 'reject', 'needs_evidence'] }, rationale: text,
  findings: list(fields({ criterion: text, status: { type: 'string', enum: ['pass', 'fail', 'unknown'] }, reason: text })) });
const draft = fields({ body: text });
const reviewInstructions = [
  '你是独立审核员，只核对工作单里的原文、任务和审核标准，不能代替作者写稿或授予发布权限。',
  '每项 criteria 的键原样填写到 criterion，逐条给出有依据的中文理由。证据确切才 pass，错误为 fail，证据不足为 unknown。',
  '任何 fail 则 reject，否则有 unknown 则 needs_evidence，只有逐项通过才 approve。不要重写正文。',
].join('\n');
const writeInstructions = [
  '你是鹏经理 BOT 的中文编辑。根据委托的目的与经审核的原文摘录独立写一篇可直接阅读的私稿。',
  '正文 body 是完整 Markdown。第一行严格为 # 加空格加 title，使用空行、## 小标题、短段、以 > 开头的可复制示例，不用表格、HTML 或代码围栏。',
  '开头给出具体工作情境。每个场景都讲清触发条件、操作、可复用的具体指令和看得见的验收结果。使用自然的简体中文。',
  '在每处产品事实旁标 [1] 等页码，序号对应 pages 从 1 开始。文末按序另列来源名和原始网址。逐条覆盖 quotes 中与任务相关的事实和限制。',
  '清楚标示建议和假设示例。不可把建议当成产品内置能力，不写未实测的体验、绩效或没有出处的承诺。若附有审核意见，请仅针对这些问题修订原稿。',
].join('\n');

function required(ok, code = 'ARTICLE_DESK_SCOPE_DENIED') {
  if (!ok) fail(422, code, 'This private job needs an exact active grant, original evidence and independent review.');
}

function approvedPages(binding, pages, sourceReview) {
  return pages.map(({ url, quotes, textHash }, i) => ({
    claimId: 'C-' + hash([binding, url, quotes, textHash, sourceReview.evidenceHash]).slice(0, 36),
    sourceUrl: url, state: 'approved', expiresAt: binding.deadlineAt, text: quotes.join(' ').slice(0, 1200),
    reviewedSource: { excerpt: quotes.join('\n'), sha256: textHash, index: i + 1,
      claimSourceReview: { hash: sourceReview.evidenceHash, thread: sourceReview.thread } },
  }));
}

function workOrder(binding, pages, body) {
  const evidence = { binding, pages, ...(body ? { body } : {}) };
  const criteria = {};
  for (const [i, page] of pages.entries()) {
    for (const [j] of page.quotes.entries()) {
      criteria['page-' + (i + 1) + '-quote-' + (j + 1)] = body
        ? '核对这条引文对应的正文事实、限定条件与就近的来源序号。不得夸大或混淆操作及其结果。'
        : '根据此页上下文核对摘录真实性、来源相关性和适用条件。只能作为这项私稿的事实依据。';
    }
  }
  if (body) Object.assign(criteria, {
    accuracy: '逐段查找超出原文的产品事实、兼容性承诺与伪造的亲历。所有产品事实均有对应来源。',
    purpose: '核对题目、受众、委托要求、具体场景和验收步骤，示例可复制，建议与事实明确区分。',
    boundaries: '没有敏感资料、误导性指令、未经授权的动作或外部发布。正文清晰可读，原文链接准确。',
  });
  return aiApprovalWorkOrder({ kind: body ? 'article.draft' : 'article.sources', subjectId: binding.taskId,
    snapshotHash: body ? digest(body) : hash(evidence), criteria, evidence });
}

async function judge(order, call, phase, reviewer) {
  const result = await call(phase, reviewer, reviewInstructions, order, decision);
  const verdict = validateApprovalVerdict(result.value, order);
  return { ...verdict, actor: 'ai-reviewer', thread: result.thread, model: result.model, costId: result.costId,
    evidenceRef: result.evidenceRef, evidenceHash: order.evidenceHash, snapshotHash: order.snapshotHash };
}

function verifySourceDecision(directory, core, auth, binding, order, review, reviewer) {
  const cost = core.listCosts(auth, binding.mandateId).find(row => row.id === review?.costId);
  required(cost?.taskId === binding.taskId && cost.state === 'settled' && cost.providerRef === review.thread &&
    cost.evidenceRef === review.evidenceRef && review.model === reviewer && review.decision === 'approve' &&
    review.snapshotHash === order.snapshotHash && review.evidenceHash === order.evidenceHash, 'PUBLIC_CLAIM_REQUIRED');
  const wire = readRecord(join(directory, 'call-' + cost.requestKey + '.json'));
  required(wire?.costId === cost.id && wire.phase === 'sources' && digest(json(wire)) === cost.evidenceRef &&
    wire.result.thread === review.thread && wire.model === reviewer, 'PUBLIC_CLAIM_REQUIRED');
  const actual = validateApprovalVerdict(parseStrictJson(wire.result.text), order);
  required(hash(actual) === hash({ decision: review.decision, findings: review.findings, rationale: review.rationale }), 'PUBLIC_CLAIM_REQUIRED');
}

export function createArticleRunner(settings, { read, providerClient } = {}) {
  const profile = settings.articleDesk;
  required(settings.mode === 'real' && profile?.subscriptionOnly === true && !settings.taskProviderQuota &&
    !settings.publicNewsWorkers && !settings.sources?.length && !settings.newsSiteOrigin && !settings.dev &&
    !settings.browserWorkers?.length && !settings.notificationUrl);
  const { writer, reviewer, sources, executable } = profile;
  required([writer, reviewer].every(m => typeof m === 'string' && /^gpt-[a-z0-9.-]{1,60}$/u.test(m)) && writer !== reviewer);
  articleSources(sources);
  required(!editorialSensitiveFindings(sources).length);
  const directory = privateDirectory(join(settings.dataDir, 'article-desk'));
  const client = providerClient ?? codexSubscription(executable);
  const policy = hash({ writer, reviewer, sources, subscriptionOnly: true });
  return async (core, operations, step, auth) => {
    required(operations.mode === 'real' && step.dataMode === 'real' && auth.actorId === step.actorId);
    const task = core.getTask(step.taskId, auth);
    const mandate = core.getMandate(task.mandateId, auth);
    const contract = mandate.trustScope.articleDesk;
    const title = task.title;
    const eligible = task.dataMode === 'real' && mandate.dataMode === 'real' && mandate.ownerId === settings.ctx.actorId &&
      mandate.workMode === 'draft_only' && mandate.revision === task.mandateRevision && mandate.state === 'active' &&
      task.input.provenance === 'owner_request' && task.triggerKey.startsWith('manual:') &&
      !mandate.allowedActions.length && !mandate.schedule.intervalMs && !mandate.trustScope.claimIds?.length &&
      !task.input.opportunity?.claimIds?.length && !task.requiredOutcomes.length &&
      task.channels.every(c => !c.required && !c.destination && !c.accountId && !c.machinePublish) &&
      contract?.subscriptionOnly === true && contract.title === title && title.length <= 200 &&
      task.deadlineAt > Date.now() && Array.isArray(contract.urls) && hash(contract.urls) === hash(sources.map(s => s.url)) &&
      !editorialSensitiveFindings([title, mandate.objective]).length && auth.role === 'worker' &&
      (step.kind === 'discover' && step.key === 'initial' || step.kind === 'prepare' && step.key === 'private-draft');
    if (!eligible) return core.report({ id: step.id, epoch: step.epoch, status: 'waiting_input',
      output: { code: 'ARTICLE_DESK_SCOPE_DENIED', dataMode: 'real' } }, auth);

    const binding = { taskId: task.id, mandateId: mandate.id, revision: mandate.revision, policy,
      deadlineAt: task.deadlineAt, title, objective: mandate.objective };
    const call = subscriptionCalls({ directory, core, step, auth, providerClient: client });
    const sourceName = 'review-' + task.id;
    const native = {
      mode: 'real',
      async resolveClaims() {
        const pages = await pinnedPages(directory, binding, sources, read);
        const order = workOrder(binding, pages);
        const verdict = await judge(order, call, 'sources', reviewer);
        const saved = putRecord(directory, sourceName, verdict);
        required(hash(saved) === hash(verdict), 'ARTICLE_SOURCE_CHANGED');
        verifySourceDecision(directory, core, auth, binding, order, saved, reviewer);
        return approvedPages(binding, pages, saved);
      },
      assessOpportunity(input) {
        return requestOpportunityAssessment({ async completeTask({ messages }) {
          return call('strategy', writer, messages[0].content, JSON.parse(messages[1].content), assessment);
        } }, input);
      },
      async prepareArticle({ taskId, claimIds, onJob, privateDraft }) {
        required(privateDraft && binding.taskId === taskId);
        const pages = await pinnedPages(directory, binding, sources, read);
        const review = readRecord(join(directory, sourceName + '.json'));
        verifySourceDecision(directory, core, auth, binding, workOrder(binding, pages), review, reviewer);
        const facts = approvedPages(binding, pages, review);
        required(claimIds.length === facts.length && facts.every(f => claimIds.includes(f.claimId)), 'PUBLIC_CLAIM_REQUIRED');
        const jobId = 'desk-' + hash([binding, claimIds]).slice(0, 36);
        await onJob(jobId);
        const evidence = { title, objective: binding.objective, pages: pages.map(({ url, quotes }) => ({ url, quotes })) };
        let revision;
        for (let attempt = 0; attempt <= 2; attempt++) {
          const edit = await call('write-' + attempt, writer, writeInstructions, { ...evidence, revision }, draft);
          const body = edit.value?.body;
          required(typeof body === 'string' && body.length >= 300 && body.length <= 24000 &&
            body.startsWith('# ' + title + '\n') && !editorialSensitiveFindings(body).length, 'ARTICLE_BODY_INVALID');
          const order = workOrder(binding, pages, body);
          const result = await judge(order, call, 'review-' + attempt, reviewer);
          required(result.thread !== edit.thread && result.thread !== review.thread, 'ARTICLE_REVIEW_NOT_INDEPENDENT');
          const record = { binding, edit, review: result, sourceReview: review, claimIds };
          const stored = putRecord(directory, jobId + '-' + attempt, record);
          required(hash(stored) === hash(record) && digest(stored.edit.value.body) === stored.review.snapshotHash, 'ARTICLE_VERSION_CHANGED');
          if (result.decision === 'approve') {
            required(pages.every(({ url }, i) => body.includes(url) && body.includes('[' + (i + 1) + ']')), 'ARTICLE_CITATIONS_REQUIRED');
            return { state: 'succeeded', jobId, contentHash: result.snapshotHash, privateDraft: { title, body: stored.edit.value.body } };
          }
          if (result.decision !== 'reject') break;
          revision = { body, findings: result.findings.filter(item => item.status !== 'pass') };
        }
        fail(422, 'ARTICLE_REVIEW_REQUIRED', 'No approved version. Inspect the original review.');
      },
    };
    const scoped = createBotOperations({ mode: 'real', catalog: operations.catalog, modelReady: true, native, perRequestMetering: true });
    return runBotStep(core, scoped, step, auth);
  };
}
