import { parseCadence } from '../../public/bot/mandate-draft.js';
import { DAY, WEEK, fail, key, object, string } from './core-store.mjs';

export function quickTaskRequest(input) {
  object(input, 'quick task');
  if (Object.keys(input).some(field => !['objective', 'requestId', 'idempotencyKey', 'timeZone'].includes(field))) {
    fail(422, 'QUICK_TASK_INPUT_SCOPE', '快速任务只接收任务目标和本次提交编号。');
  }
  const requestId = key(input.requestId);
  if (input.idempotencyKey !== undefined && requestId !== input.idempotencyKey) {
    fail(409, 'IDEMPOTENCY_CONFLICT', '本次提交编号与请求头不一致。');
  }
  if (typeof input.objective !== 'string' || input.objective.length > 1600) {
    fail(422, 'INVALID_OBJECTIVE', '请输入不超过 1600 字的任务目标。');
  }
  const objective = string(input.objective.replace(/\s+/gu, ' '), 'objective', 1600);
  if (input.timeZone !== undefined) {
    const timeZone = string(input.timeZone, 'timeZone', 100);
    try { new Intl.DateTimeFormat('en', { timeZone }); }
    catch { fail(422, 'INVALID_TIME_ZONE', '请使用有效的 IANA 时区。'); }
    return { objective, requestId, timeZone };
  }
  return { objective, requestId };
}

function workModeFor(objective) {
  const text = objective.normalize('NFKC');
  const onlyResearch = /(?:仅|只)(?:需要|要|做)?(?:研究|核查|核对|调研)|\b(?:research only|do not write|no draft)\b/iu;
  // 分别写 specifies how to write. 部分别写 may contain the separate instruction 别写.
  const noWriting = /(?:不用|不要|无需|不必|(?<!分)别|(?<=部分)别)(?:再)?(?:写|起草|出稿|撰写)/u;
  if (onlyResearch.test(text) || noWriting.test(text)) return 'research_only';
  const writing = /写(?:一|份|篇|封|个|稿|文案)|起草|撰写|出稿|整理成文|(?:写|生成|编制|整理|提供|交付|输出|给|做|要)[^。！？；]{0,45}(?:文案|草稿|短文|稿件|简报|快报|日报|摘要|报告|策划案|文章)|\b(?:write|draft|compose|summari[sz]e)\b|\b(?:give|create|prepare|produce)\b.{0,32}\b(?:summary|briefing|report)\b/iu;
  return writing.test(text) ? 'draft_only' : 'research_only';
}

// A recurrence is independent of the authorization window and never extends it.
function requestedInterval(text) {
  if (/一次性|只(?:需|要)?(?:写|做|执行)?一次|\b(?:one[- ]off|once only|not daily|not weekly)\b/iu.test(text)) return null;
  const notes = [];
  const intervalMs = parseCadence(text.normalize('NFKC'), notes);
  if (notes.length) fail(422, 'AMBIGUOUS_CADENCE', '请写明单一执行频次，或从高级委托指定时间。');
  return intervalMs ?? null;
}

function requestsPublication(text) {
  if (/(?:私稿|草稿即可|仅供内部|供内部|不(?:需(?:要)?|用|要|必)?(?:对外|公开|直接|自动)?(?:发(?:布|表|送)|刊登|推送)|先不发|\b(?:private|internal only|do not publish|don't publish|no publication)\b)/iu.test(text)) return false;
  return /(?:后|再|并|并且|之后|随后|然后|对外|公开|自动)(?:对外|公开|自动)?(?:发布|发表|刊登)|(?:发布|发表|刊登)(?:到|至|在|一篇)|(?:^|[，。；,;]|请)(?:把它|将其|对外|公开|自动)?(?:发布|发表|刊登)(?:$|[。！.！!])|\bpublish(?: it| the| to| daily| every| each| on)?\b/iu.test(text);
}

export function newsBriefContract(mandate) {
  const text = mandate.objective.normalize('NFKC');
  if (mandate.workMode === 'research_only' || mandate.schedule?.intervalMs !== DAY || workModeFor(text) !== 'draft_only' ||
      !/(?:\bAI\b|人工智能|智能体|大模型|\bLLM\b|\bagents?\b)/iu.test(text) ||
      !/(?:资讯|新闻|动态|最新|更新|\b(?:news|updates?|releases?)\b)/iu.test(text)) return null;
  return { publicationRequested: mandate.workMode !== 'draft_only' && requestsPublication(text) };
}

export const NEWS_BRIEF_GOAL = 'daily-news-brief';
export const PUBLICATION_GOAL = 'requested-publication';

export function intentOutcomes(config) {
  const goals = [...(config.requiredOutcomes ?? [])];
  const news = newsBriefContract(config);
  function add(id, outcome) {
    if (!goals.some(g => g.id === id)) goals.push({ id, channelId: null, outcome });
  }
  if (news) add(NEWS_BRIEF_GOAL, 'result');
  if (config.workMode !== 'research_only' && config.workMode !== 'draft_only' && workModeFor(config.objective) === 'draft_only' &&
      requestsPublication(config.objective) && !goals.some(g => g.outcome === 'public')) add(PUBLICATION_GOAL, 'public');
  return goals;
}

export function quickMandate(objective, at, claimIds, timeZone = 'UTC') {
  const intervalMs = requestedInterval(objective);
  let workMode = workModeFor(objective);
  if (workMode === 'draft_only' && requestsPublication(objective)) workMode = 'standard';
  const config = {
    objective, workMode, timeZone, expiresAt: at + WEEK, resultWindowMs: intervalMs ? Math.min(intervalMs, WEEK) : WEEK,
    budget: { currency: 'CNY', limitMinor: 1000, windowMs: WEEK },
    trustScope: { sources: [], claimIds }, schedule: intervalMs ? { intervalMs, startsAt: at + intervalMs } : { intervalMs: null },
  };
  return { ...config, requiredOutcomes: intentOutcomes(config) };
}

// Only the host's currently eligible public claims enter this matcher. An explicit
// URL or claim ID narrows selection to those references, even if a feed also matches.
export function quickTaskClaims(objective, facts, feeds) {
  const namedUrls = new Set((objective.match(/https?:\/\/[^\s<>「」《》“”"'，。；！？、）)]+/gu) ?? [])
    .map(link => link.replace(/[.,;!?]+$/u, '')));
  const words = new Set(objective.toLowerCase().match(/[a-z0-9_.-]+/gu) ?? []);
  const ids = new Set(objective.match(/[A-Za-z0-9_-]+/gu) ?? []);
  const exact = facts.filter(fact => ids.has(fact.id) || namedUrls.has(fact.source.url));
  if (namedUrls.size || [...ids].some(id => /^C-[a-z0-9_-]+$/iu.test(id)) || exact.length) {
    return exact.slice(0, 50).map(fact => fact.id);
  }

  // Registered release feeds supply a precise repository boundary. A requested
  // version also has to match its release tag; a similar repository is not evidence.
  const releasePaths = [...feeds.values()].filter(feed => feed.format === 'github-releases')
    .map(feed => feed.repositoryPath.toLowerCase());
  const namedRepositories = releasePaths.filter(path => {
    const name = path.split('/').at(-1);
    return words.has(name) && releasePaths.filter(other => other.split('/').at(-1) === name).length === 1;
  });
  const versions = [...objective.matchAll(/(?<![\w.])v?(\d+(?:\.\d+)+(?:-[a-z0-9.-]+)?)(?![\w.])/giu)].map(match => match[1].toLowerCase());
  return facts.filter(fact => {
    if (fact.text.length >= 12 && objective.includes(fact.text)) return true;
    const url = new URL(fact.source.url);
    if (url.origin !== 'https://github.com') return false;
    const release = /^(\/[\w.-]+\/[\w.-]+)\/releases\/tag\/([^/]+)$/u.exec(url.pathname.toLowerCase());
    return release && namedRepositories.includes(release[1]) && (!versions.length || versions.includes(release[2].replace(/^v/u, '')));
  }).slice(0, 50).map(fact => fact.id);
}
