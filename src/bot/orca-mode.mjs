import {
  assertRevision, fail, hash, identifier, identity, json, key, object, parse, string,
} from './core-store.mjs';
import { quickMandate } from './quick-task.mjs';
import { standardVideoIntent } from '../video-runtime/standard-workflow.mjs';

// These are server-side permission circles, not role-play personas. The UI may
// name a request target, but only the listed actions are admitted here.
export const ORCA_ROLE_VERSION = 'pengmanager.orca-role/v1';
const ROLE_LIST = Object.freeze([
  { id: 'main', label: '主 Bot', summary: '只读入口：查进度、讨论、按需列计划；不直接创建任务、不写稿、不发布。',
    allowedModes: ['auto', 'query', 'discuss', 'plan', 'video_preflight'],
    can: ['查进度', '解释进度', '讨论', '出计划', '视频只读预检'],
    cannot: ['直接创建任务', '写私稿', '发布', '读取密钥或生产库'] },
  { id: 'editor', label: '编辑', summary: '只做来源核查、研究与私稿计划；确认后才由后台执行。',
    allowedModes: ['auto', 'query', 'discuss', 'plan'],
    can: ['读授权来源', '出研究/私稿计划'],
    cannot: ['直接发布', '读生产库', '读取密钥'] },
  { id: 'video', label: '视频', summary: '只读视频预检，不启动渲染；正式制作必须另行授权。',
    allowedModes: ['auto', 'query', 'discuss', 'video_preflight'],
    can: ['视频预检', '查进度'],
    cannot: ['启动渲染', '发布', '读取密钥或未知来源'] },
  { id: 'growth', label: '外联 · 增长', summary: '只读进度与公开回执；发布、联系客户和改稿都要另走审批。',
    allowedModes: ['auto', 'query', 'discuss'],
    can: ['查进度', '读公开回执'],
    cannot: ['发布', '联系客户', '改稿', '读取代码密钥'] },
]);
const ROLE_BY_ID = new Map(ROLE_LIST.map(role => [role.id, role]));
const REQUESTED_MODES = new Set(['auto', 'query', 'discuss', 'plan', 'video_preflight']);
const STATUS_WORDS = [
  '请问', '帮我', '看一下', '查一下', '查一查', '现在', '目前', '最近', '上周', '昨天', '今天', '之前', '刚才',
  '那篇', '这个', '那个', '这些', '那些', '哪篇', '哪项', '进度', '进展', '状态', '写到哪', '做到哪', '到哪了',
  '到哪', '发了吗', '发了没', '发布了吗', '是否', '有没有', '怎么样', '如何', '什么情况', '怎么回事', '卡在哪',
  '卡在', '不要新建任务', '不要新建', '不要开新任务', '别新建任务', '不要创建任务', '别创建任务', '的任务',
  '任务吗', '任务', '关于', '一下', '了吗', '吗', '呢', '了', '的', '写完了', '写完',
].sort((a, b) => b.length - a.length);
const STOP_RE = new RegExp(STATUS_WORDS.map(escapeRegExp).join('|'), 'gu');
const STATUS_RE = /(?:进度|进展|状态|到哪|写到哪|做到哪|发了吗|发了没|发布了吗|是否已(?:发|发布|完成)|完成了(?:吗|没)|卡在|怎么回事|现在怎样|现在什么情况)/u;
const VIDEO_RE = /(?:视频|成片|影片|片子|短片|剪辑|分镜|渲染|片头|字幕|配音|画面|[\d一二三四五六七八九十两百]+\s*秒)/u;
const WORK_MODE_LABELS = Object.freeze({ research_only: '只研究', draft_only: '私稿', standard: '标准' });
const TASK_STATE_LABELS = Object.freeze({
  queued: '排队中', running: '进行中', waiting_input: '等待本人处理', needs_reconcile: '等待核对',
  succeeded: '已完成', partial: '部分完成', failed: '失败', paused: '已暂停', expired: '已到期',
  cancelled: '已取消', canceled: '已取消', active: '有效',
});

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
function roleOf(id) {
  return ROLE_BY_ID.get(id) ?? null;
}
function roleLabel(id) {
  return roleOf(id)?.label ?? id;
}
function roleView(role) {
  return { id: role.id, label: role.label, summary: role.summary, allowedModes: [...role.allowedModes],
    can: [...role.can], cannot: [...role.cannot] };
}
function workModeLabel(value) {
  return WORK_MODE_LABELS[value] ?? value;
}
function taskStateLabel(value) {
  return TASK_STATE_LABELS[value] ?? value;
}
function defaultThreadId(ctx) {
  return `orca-thread-${hash([ctx.scope, ctx.actorId]).slice(0, 40)}`;
}
function claimIdList(value) {
  if (!Array.isArray(value) || value.length > 50) fail(422, 'ORCA_CLAIMS_INVALID', '事实引用必须是不超过 50 项的已审核编号列表。');
  const items = [];
  for (const item of value) {
    if (typeof item !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/u.test(item)) fail(422, 'ORCA_CLAIMS_INVALID', '事实引用编号无效。');
    if (!items.includes(item)) items.push(item);
  }
  return items;
}
function queryTokens(text) {
  const cleaned = text.normalize('NFKC').toLowerCase().replace(STOP_RE, ' ').replace(/[\s\p{P}\p{S}]+/gu, ' ');
  const tokens = [];
  for (const run of cleaned.match(/\p{Script=Han}{2,}/gu) ?? []) {
    for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2));
  }
  for (const word of cleaned.match(/[a-z0-9][a-z0-9_.-]{1,}/gu) ?? []) tokens.push(word);
  return [...new Set(tokens)];
}
function taskBrief(task) {
  return { id: task.id, mandateId: task.mandateId, title: task.title, state: task.state, stateLabel: taskStateLabel(task.state),
    createdAt: task.createdAt, deadlineAt: task.deadlineAt, requiredOutcomes: task.requiredOutcomes };
}
function evidenceOf(detail) {
  const privateWorks = [];
  for (const step of detail.steps ?? []) {
    const work = step.output?.privateWork;
    if (!work || typeof work !== 'object') continue;
    const kind = typeof work.kind === 'string' ? work.kind : 'unknown';
    const available = kind === 'draft'
      ? work.state === 'prepared' && typeof work.body === 'string' && work.body.trim().length > 0
      : kind === 'research' ? Array.isArray(work.claims) && work.claims.length > 0 : false;
    privateWorks.push({ kind, state: typeof work.state === 'string' ? work.state : null,
      title: typeof work.title === 'string' ? work.title.slice(0, 300) : null,
      available, claimCount: Array.isArray(work.claims) ? work.claims.length : null, step: step.kind });
  }
  const channels = (detail.channels ?? [])
    .filter(channel => !['not_selected', 'archived'].includes(channel.disposition) ||
      channel.reviewState || channel.packageHash || channel.receiptRef)
    .slice(0, 8).map(channel => ({
    channelId: channel.channelId ?? null, disposition: channel.disposition ?? null,
    reviewState: channel.reviewState ?? null, hasPackage: typeof channel.packageHash === 'string',
    hasReceipt: typeof channel.receiptRef === 'string',
  }));
  return { privateWorks, channels,
    observations: (detail.observations ?? []).slice(0, 8).map(row => ({ day: row.day, state: row.state })) };
}
function evidenceNote(detail, evidence) {
  const draft = evidence.privateWorks.find(row => row.kind === 'draft' && row.available);
  if (draft) return draft.title ? `已有可打开的私稿《${draft.title}》` : '已有可打开的私稿';
  const publicChannels = evidence.channels.filter(row => row.disposition === 'public_verified');
  if (publicChannels.length) return `已有 ${publicChannels.length} 项已核验公开回执`;
  const research = evidence.privateWorks.find(row => row.kind === 'research' && row.available);
  if (research) return `已登记研究来源 ${research.claimCount ?? 0} 条`;
  if (detail.state === 'succeeded') return '状态为已完成，但当前未列出可打开的私稿或公开回执';
  return null;
}

export function createOrcaMode({ store, now, dataMode, core, assertOperational = () => {} }) {
  const { run, get, all, transaction } = store;

  function messageRequest(input, ctx) {
    object(input, 'message');
    const allowed = new Set(['idempotencyKey', 'text', 'target', 'mode', 'threadId', 'timeZone']);
    if (Object.keys(input).some(field => !allowed.has(field))) {
      fail(422, 'ORCA_MESSAGE_INPUT_SCOPE', '主 Bot 只接收消息文本、目标岗位和本次提交编号。');
    }
    const idempotencyKey = key(input.idempotencyKey);
    const text = string(input.text, 'text', 1600);
    const target = input.target === undefined ? 'main' : identifier(input.target, 'target');
    const role = roleOf(target);
    if (!role) fail(422, 'ORCA_TARGET_INVALID', '请选择主 Bot、编辑、视频或外联岗位。');
    const requestedMode = input.mode === undefined ? 'auto' : string(input.mode, 'mode', 40);
    if (!REQUESTED_MODES.has(requestedMode)) fail(422, 'ORCA_MODE_INVALID', '请使用受支持的对话方式。');
    if (requestedMode !== 'auto' && !role.allowedModes.includes(requestedMode)) {
      fail(403, 'ORCA_PERMISSION_DENIED', `${role.label}不能执行这个动作。`, { target, mode: requestedMode });
    }
    const timeZone = input.timeZone === undefined ? 'UTC' : string(input.timeZone, 'timeZone', 100);
    try { new Intl.DateTimeFormat('en', { timeZone }); }
    catch { fail(422, 'INVALID_TIME_ZONE', '请使用有效的 IANA 时区。'); }
    const threadId = defaultThreadId(ctx);
    if (input.threadId !== undefined && identifier(input.threadId, 'threadId') !== threadId) {
      fail(404, 'ORCA_THREAD_NOT_FOUND', '这个主 Bot 会话不存在。');
    }
    return { idempotencyKey, text, target, mode: requestedMode, timeZone, threadId,
      signature: { text, target, mode: requestedMode, timeZone, threadId } };
  }

  function resolveIntent(text, target, mode) {
    const video = VIDEO_RE.test(text);
    const status = STATUS_RE.test(text);
    if (mode === 'query') return 'status';
    if (mode === 'discuss') return 'discussion';
    if (mode === 'video_preflight') return 'video_preflight';
    if (mode === 'plan') {
      if (video) return target === 'main' ? 'video_preflight' : 'discussion';
      return 'plan';
    }
    if (status) return 'status';
    if (video) return target === 'main' || target === 'video' ? 'video_preflight' : 'discussion';
    if (target === 'editor') return 'plan';
    if (target === 'video') return 'video_preflight';
    return 'discussion';
  }

  function matchTasks(text, tasks, mandates) {
    const mandatesById = new Map(mandates.map(row => [row.id, row]));
    const explicit = tasks.find(row => text.includes(row.id));
    if (explicit) return { matched: true, tasks: [explicit] };
    const tokens = queryTokens(text);
    const scored = tasks.map(task => {
      const haystack = `${task.title} ${mandatesById.get(task.mandateId)?.objective ?? ''}`.toLowerCase();
      return { task, score: tokens.reduce((sum, token) => sum + (haystack.includes(token) ? 1 : 0), 0) };
    });
    const matches = scored.filter(row => row.score > 0)
      .sort((a, b) => b.score - a.score || (b.task.createdAt ?? 0) - (a.task.createdAt ?? 0))
      .slice(0, 3).map(row => row.task);
    if (matches.length) return { matched: true, tasks: matches };
    return { matched: false, tasks: tasks.slice().sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 3) };
  }

  function taskEvidence(task, ctx) {
    const detail = core.getTask(task.id, ctx);
    const evidence = evidenceOf(detail);
    return { ...taskBrief(detail), evidence, evidenceNote: evidenceNote(detail, evidence) };
  }

  function planView(row) {
    const config = parse(row.config);
    const claims = parse(row.claims);
    return { id: row.id, state: row.state, stateLabel: row.state === 'draft' ? '待确认'
      : row.state === 'committed' ? '已确认' : row.state, version: row.version, messageId: row.message_id,
      threadId: row.thread_id, target: row.target, targetLabel: roleLabel(row.target),
      executionRole: row.execution_role, executionRoleLabel: roleLabel(row.execution_role),
      objective: row.objective, workMode: row.work_mode, workModeLabel: workModeLabel(row.work_mode),
      budget: config.budget, intervalMs: config.schedule?.intervalMs ?? null,
      requiredOutcomes: config.requiredOutcomes ?? [], claimIds: claims, createdAt: row.created_at,
      committedAt: row.committed_at, mandateId: row.mandate_id, taskId: row.task_id,
      canCommit: row.state === 'draft' && row.execution_role === 'editor', dataMode };
  }

  function messageView(row, ctx) {
    const response = parse(row.response);
    if (response.plan?.id) {
      const plan = get('SELECT * FROM orca_plans WHERE scope = ? AND owner_id = ? AND id = ?', ctx.scope, ctx.actorId, response.plan.id);
      if (plan) {
        response.plan = planView(plan);
        if (response.plan.state === 'committed') {
          response.reply = '这份计划已确认，任务已创建。后续仍受原有审核、费用和发布边界约束。';
        }
      }
    }
    return { ...response, id: row.id, threadId: row.thread_id, target: row.target, targetLabel: roleLabel(row.target),
      mode: row.mode, intent: row.intent, text: row.text, createdAt: row.created_at };
  }

  function rowsForThread(ctx) {
    return all('SELECT * FROM (SELECT * FROM orca_messages WHERE scope = ? AND owner_id = ? AND thread_id = ? '
      + 'ORDER BY created_at DESC, rowid DESC LIMIT 20) ORDER BY created_at ASC, id ASC',
    ctx.scope, ctx.actorId, defaultThreadId(ctx));
  }

  function orcaHome(auth) {
    const ctx = identity(auth, ['owner']);
    const tasks = core.listTasks(ctx);
    const buckets = {
      needsYou: tasks.filter(row => row.state === 'waiting_input'),
      waiting: tasks.filter(row => ['queued', 'running', 'needs_reconcile'].includes(row.state)),
      delivered: tasks.filter(row => ['succeeded', 'partial'].includes(row.state)),
    };
    const sections = Object.fromEntries(Object.entries(buckets).map(([name, rows]) => [name, rows.slice(0, 5).map(taskBrief)]));
    const counts = Object.fromEntries(Object.entries(buckets).map(([name, rows]) => [name, rows.length]));
    const threadId = defaultThreadId(ctx);
    const messages = rowsForThread(ctx).map(row => messageView(row, ctx));
    const plans = all('SELECT * FROM orca_plans WHERE scope = ? AND owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20',
      ctx.scope, ctx.actorId).map(planView);
    return { roles: ROLE_LIST.map(roleView), roleVersion: ORCA_ROLE_VERSION, threadId,
      messages, plans, sections, counts, dataMode };
  }

  function statusResponse(text, target, mode, ctx) {
    const tasks = core.listTasks(ctx);
    const mandates = core.listMandates(ctx);
    const result = matchTasks(text, tasks, mandates);
    const selected = result.tasks.map(task => taskEvidence(task, ctx));
    const lines = selected.map((task, index) => {
      const note = task.evidenceNote ? `；${task.evidenceNote}` : '';
      return `${index + 1}. ${task.title}：${task.stateLabel}${note}`;
    });
    const lead = selected.length
      ? result.matched ? '找到了相关任务，未创建新任务：' : '没有找到明确匹配，以下是最近的记录，未创建新任务：'
      : '当前没有任务记录，未创建新任务。';
    return { intent: 'status', reply: [lead, ...lines].join('\n'), tasks: selected, tasksCreated: 0, matched: result.matched };
  }

  function videoResponse(text, target) {
    try {
      const plan = standardVideoIntent({ intent: text });
      const preflight = { state: 'ready', schemaVersion: plan.schemaVersion, productId: plan.productId,
        intentSha256: plan.intentSha256, requestedDurationSec: plan.requestedDurationSec,
        startProcedure: plan.startProcedure, gates: plan.gates, launched: plan.launched,
        productionAuthorized: plan.productionAuthorized, complete: plan.complete };
      return { intent: 'video_preflight',
        reply: `视频岗位完成了只读预检：${plan.requestedDurationSec} 秒原话已冻结；未启动、未获生产授权、未完成。正式制作仍需单独授权。`,
        videoPreflight: preflight, tasksCreated: 0 };
    } catch (error) {
      if (error?.code === 'STANDARD_VIDEO_DURATION_REQUIRED') {
        return { intent: 'video_preflight', tasksCreated: 0,
          reply: '视频预检需要明确全片总秒数（5–180 秒）。这次没有创建任务，也没有启动渲染。',
          videoPreflight: { state: 'needs_input', code: error.code, message: error.message } };
      }
      if (typeof error?.code === 'string' && error.code.startsWith('STANDARD_VIDEO_')) {
        fail(422, error.code, error.message);
      }
      throw error;
    }
  }

  function discussionResponse(target, mode, text) {
    if (target === 'main') {
      return { intent: 'discussion', tasksCreated: 0,
        reply: '这看起来是讨论，不是执行。未创建任务、没有新增授权，也没有产生费用。要交给编辑出私稿计划，请点“只出计划”；已有明确任务仍可用“快速交办”。' };
    }
    if (target === 'growth') {
      return { intent: 'discussion', tasksCreated: 0,
        reply: '外联/增长首期只读：未创建任务、未发布、未联系客户。发布、回执和客户沟通仍在后台单独审批。' };
    }
    if (target !== 'main' && target !== 'video' && VIDEO_RE.test(text)) {
      return { intent: 'discussion', tasksCreated: 0,
        reply: '视频预检请求没有进入编辑的私稿计划。这个岗位只做研究与私稿；请把“交给”换成主 Bot 或视频，先做只读预检。未创建任务。' };
    }
    if (target === 'video') {
      return { intent: 'discussion', tasksCreated: 0,
        reply: '视频岗位只做只读预检。请写明要做多长的视频；当前未创建任务，未启动任何制作。' };
    }
    return { intent: 'discussion', tasksCreated: 0,
      reply: '这条消息仍是讨论。当前没有创建任务，也没有新增费用。' };
  }

  function createOrcaMessage(input, auth, selectClaimIds = () => []) {
    const ctx = identity(auth, ['owner']);
    assertOperational();
    const request = messageRequest(input, ctx);
    const signatureJson = json(request.signature);
    return transaction(() => {
      const existing = get('SELECT * FROM orca_messages WHERE scope = ? AND owner_id = ? AND request_key = ?',
        ctx.scope, ctx.actorId, request.idempotencyKey);
      if (existing) {
        if (existing.request !== signatureJson) {
          fail(409, 'IDEMPOTENCY_CONFLICT', '本次提交编号已经用于一条不同的消息。');
        }
        return messageView(existing, ctx);
      }
      const at = now();
      const intent = resolveIntent(request.text, request.target, request.mode);
      const messageId = `orca-message-${hash([ctx.scope, ctx.actorId, request.idempotencyKey]).slice(0, 40)}`;
      run('INSERT OR IGNORE INTO orca_threads(id, scope, owner_id, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)',
        request.threadId, ctx.scope, ctx.actorId, at, at, json({ title: request.text.slice(0, 120) }));
      run('UPDATE orca_threads SET updated_at = ? WHERE id = ? AND scope = ? AND owner_id = ?',
        at, request.threadId, ctx.scope, ctx.actorId);

      let response;
      if (intent === 'status') {
        if (request.mode === 'plan' || request.mode === 'query' || request.mode === 'auto' || request.mode === 'discuss') {
          response = statusResponse(request.text, request.target, request.mode, ctx);
        }
      }
      if (!response && intent === 'video_preflight') {
        response = videoResponse(request.text, request.target);
      }
      if (!response && intent === 'discussion') {
        response = discussionResponse(request.target, request.mode, request.text);
      }
      if (intent === 'plan') {
        if (typeof selectClaimIds !== 'function') selectClaimIds = () => [];
        const objective = request.text.replace(/\s+/gu, ' ');
        const claims = claimIdList(selectClaimIds(objective));
        const config = quickMandate(objective, at, claims, request.timeZone);
        if (config.workMode === 'standard' || (config.allowedActions?.length ?? 0) > 0) {
          fail(403, 'ORCA_PLAN_SCOPE_DENIED', '当前计划只覆盖研究与私稿；包含对外发布的请求必须先单独授权，不能由这个入口创建。');
        }
        if (!['research_only', 'draft_only'].includes(config.workMode)) {
          fail(403, 'ORCA_PLAN_SCOPE_DENIED', '当前计划只覆盖研究与私稿。');
        }
        const planId = `orca-plan-${hash([ctx.scope, ctx.actorId, request.idempotencyKey, 'plan']).slice(0, 40)}`;
        const executionKey = `orca-run-${hash([ctx.scope, ctx.actorId, planId]).slice(0, 40)}`;
        const executionRole = 'editor';
        run(`INSERT INTO orca_plans(id, scope, owner_id, thread_id, message_id, version, state, target, execution_role,
            objective, work_mode, claims, time_zone, config, execution_key, created_at, committed_at, mandate_id, task_id, data)
            VALUES (?, ?, ?, ?, ?, 1, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
        planId, ctx.scope, ctx.actorId, request.threadId, messageId, request.target, executionRole, objective,
        config.workMode, json(claims), request.timeZone, json(config), executionKey, at, json({ roleVersion: ORCA_ROLE_VERSION }));
        const plan = planView(get('SELECT * FROM orca_plans WHERE id = ?', planId));
        response = { intent: 'plan', tasksCreated: 0,
          reply: '这是一份待确认计划，还没有创建任务、授权或费用。确认后才会交给编辑执行；执行范围仍只是研究或私稿。',
          plan };
      }
      if (!response) fail(500, 'ORCA_INTENT_UNHANDLED', '主 Bot 无法处理这条消息。');
      const stored = { ...response, id: messageId, threadId: request.threadId, target: request.target, newTasks: 0,
        targetLabel: roleLabel(request.target), mode: request.mode, dataMode };
      run(`INSERT INTO orca_messages(id, scope, owner_id, thread_id, request_key, request, target, mode, intent,
          text, response, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      messageId, ctx.scope, ctx.actorId, request.threadId, request.idempotencyKey, signatureJson, request.target,
      request.mode, intent, request.text, json(stored), at);
      return messageView(get('SELECT * FROM orca_messages WHERE id = ?', messageId), ctx);
    });
  }

  function commitOrcaPlan(planId, input, auth) {
    const ctx = identity(auth, ['owner']);
    assertOperational();
    object(input, 'plan commit');
    const allowed = new Set(['idempotencyKey', 'expectedRevision', 'ifMatch', 'version']);
    if (Object.keys(input).some(field => !allowed.has(field))) {
      fail(422, 'ORCA_PLAN_INPUT_SCOPE', '确认计划只接受当前版本和本次提交编号。');
    }
    const row = get('SELECT * FROM orca_plans WHERE scope = ? AND owner_id = ? AND id = ?',
      ctx.scope, ctx.actorId, identifier(planId, 'planId'));
    if (!row) fail(404, 'ORCA_PLAN_NOT_FOUND', '这份计划不存在。');
    if (row.state === 'committed') {
      return { plan: planView(row), taskId: row.task_id, mandateId: row.mandate_id, dataMode };
    }
    if (row.state !== 'draft') fail(409, 'ORCA_PLAN_NOT_DRAFT', '这份计划当前不能确认。');
    assertRevision(row, input);
    if (row.execution_role !== 'editor' || !['research_only', 'draft_only'].includes(row.work_mode)) {
      fail(403, 'ORCA_PLAN_SCOPE_DENIED', '这份计划不在受控的私稿范围内。');
    }
    const frozen = parse(row.config);
    const claims = claimIdList(parse(row.claims));
    const fresh = quickMandate(row.objective, now(), claims, row.time_zone);
    if (fresh.workMode !== frozen.workMode || fresh.workMode === 'standard' ||
        hash(fresh.requiredOutcomes) !== hash(frozen.requiredOutcomes) ||
        (fresh.schedule?.intervalMs ?? null) !== (frozen.schedule?.intervalMs ?? null)) {
      fail(409, 'ORCA_PLAN_CHANGED', '计划生成后规则发生了变化；请重新生成计划，未创建任务。');
    }
    const result = core.createQuickTask({ objective: row.objective, requestId: row.execution_key, timeZone: row.time_zone },
      auth, () => claims);
    const at = now();
    run("UPDATE orca_plans SET state = 'committed', version = version + 1, committed_at = ?, mandate_id = ?, task_id = ? "
      + "WHERE id = ? AND scope = ? AND state = 'draft'", at, result.mandateId, result.taskId, row.id, ctx.scope);
    const current = get('SELECT * FROM orca_plans WHERE id = ?', row.id);
    return { plan: planView(current), taskId: result.taskId, mandateId: result.mandateId, dataMode };
  }

  return { orcaHome, createOrcaMessage, commitOrcaPlan };
}
