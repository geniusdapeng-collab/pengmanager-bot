import { WEEK, fail, key, object, string } from './core-store.mjs';

export function quickTaskRequest(input) {
  object(input, 'quick task');
  if (Object.keys(input).some(field => !['objective', 'requestId', 'idempotencyKey'].includes(field))) {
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
  return { objective, requestId };
}

function workModeFor(objective) {
  const text = objective.normalize('NFKC');
  if (/(?:仅|只)(?:需要|要|做)?(?:研究|核查|核对|调研)|(?:不用|不要|无需|不必|别)(?:再)?(?:写|起草|出稿|撰写)|\b(?:research only|do not write|no draft)\b/iu.test(text)) return 'research_only';
  const writing = /写(?:一|份|篇|封|个|稿|文案)|起草|撰写|出稿|整理成文|(?:写|生成|编制|整理|提供|交付|输出|给|做|要)[^。！？；]{0,45}(?:文案|草稿|短文|稿件|简报|摘要|报告|策划案|文章)|\b(?:write|draft|compose|summari[sz]e)\b|\b(?:give|create|prepare|produce)\b.{0,32}\b(?:summary|briefing|report)\b/iu;
  return writing.test(text) ? 'draft_only' : 'research_only';
}

export function quickMandate(objective, at, claimIds) {
  return {
    objective, workMode: workModeFor(objective), expiresAt: at + WEEK, resultWindowMs: WEEK,
    budget: { currency: 'CNY', limitMinor: 1000, windowMs: WEEK },
    trustScope: { sources: [], claimIds }, schedule: { intervalMs: null },
  };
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
