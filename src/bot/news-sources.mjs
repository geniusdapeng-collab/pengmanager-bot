import { join } from 'node:path';
import { DAY, WEEK, fail } from './core-store.mjs';
import { digest, putRecord, readRecord } from './files.mjs';
import { hashText } from '../domain/hash.mjs';
import { isMarketEditorialObjective, marketEditorialSourceProof, readMarketEditorialCandidates } from '../domain/market-editorial-sources.mjs';
import { scanSensitiveText } from '../domain/policy.mjs';
import { boundedFeedJson, identifySourceCandidate } from './sources.mjs';

// Outbound targets are built from the repository catalog and strict GitHub
// identifiers. Supplemental PR context never expands publication authority.
const PROJECTS = [
  'anthropics/claude-code', 'google/adk-python', 'github/copilot-cli', 'huggingface/transformers',
  'langchain-ai/deepagents', 'langchain-ai/langgraph', 'langfuse/langfuse', 'ollama/ollama',
  'openai/codex', 'openai/openai-agents-python', 'open-webui/open-webui', 'pydantic/pydantic-ai',
];
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+=-]{0,95}$/u;
const ATTRIBUTED_PULL_SYNTAX_VERSION = 2;
const ATTRIBUTED_RELATIVE_PULL = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+\S.*[ \t]\(#([1-9]\d{0,8})\)[ \t]+by @[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?[ \t]*$/u;
const publicNewsTask = task => task.requiredOutcomes?.some(outcome => outcome.outcome === 'public');
const selectionKey = (mandate, task) => digest(JSON.stringify([mandate.id, task.id]));
const PUBLIC_RECEIPT_OPEN = new Set(['NEWS_SITE_RECEIPT_PENDING', 'NEWS_SITE_GRANT_REQUIRED', 'NEWS_SITE_READBACK_PENDING',
  'NEWS_SITE_COST_RECEIPT_REQUIRED', 'NEWS_SITE_RECEIPT_MISMATCH']);

function selectedProjects(objective = '') {
  const selected = new Set();
  let unsupported = false;
  function select(name) {
    const project = PROJECTS.find(value => value === name.toLowerCase());
    if (project) selected.add(project);
    else unsupported = true;
  }
  const remaining = objective.replace(/https?:\/\/[^\s<>"'`\[\]“”‘’、，。；！？（）)]+/giu, (value, offset) => {
    // Publication text grants no network access. Only source URLs constrain the official feed set.
    const prefix = objective.slice(0, offset);
    if (/(?:发布|刊登|发表)(?:到|至|在)\s*(?:官网|网站)?\s*$|\bpublish(?: it)? (?:to|on)\s*$/iu.test(prefix)) return ' ';
    try {
      const url = new URL(value.replace(/[.,;!]+$/u, ''));
      const repo = /^\/([\w.-]+\/[\w.-]+)\/?$/u.exec(url.pathname);
      if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash || !repo) unsupported = true;
      else select(repo[1]);
    } catch { unsupported = true; }
    return ' ';
  });
  for (const ref of remaining.matchAll(/(?<![\w./-])([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)(?![\w/-])/gu)) {
    select(ref[1].replace(/\.+$/u, ''));
  }
  if (unsupported || /(?:不要|排除|禁止)(?:使用|采集|引用)?\s*(?:GitHub|发行说明)/iu.test(objective)) return [];
  if (selected.size) return [...selected];
  if (/(?:仅|只)(?:参考|采用|根据|采集|允许)/u.test(objective)) return [];
  return PROJECTS;
}

function isFresh(publishedAt, now) {
  const published = Date.parse(publishedAt);
  return typeof publishedAt === 'string' && Number.isFinite(published) && published <= now && now - published <= WEEK;
}

export function releaseCandidate(project, release, now) {
  if (!PROJECTS.includes(project) || release?.draft !== false || release.prerelease !== false ||
      typeof release.body !== 'string' || !TAG.test(release.tag_name ?? '') ||
      !isFresh(release.published_at, now)) return null;
  const version = release.tag_name;
  const sourceUrl = 'https://github.com/' + project + '/releases/tag/' + encodeURIComponent(version);
  if (release.html_url !== sourceUrl) return null;
  const publishedAt = new Date(release.published_at).toISOString();
  const body = release.body.replaceAll('\r\n', '\n').slice(0, 4900).trim();
  if (scanSensitiveText(body).length) return null;
  // Keep exact source lines in the signed excerpt. Derive a short claim from
  // substantive note text, ignoring link-only headings, code and release bumps.
  const statements = [];
  let fenced = false;
  for (const line of body.split('\n')) {
    if (/^\s*`{3}/u.test(line)) { fenced = !fenced; continue; }
    if (fenced || /^\s*(?:#|[>|<]|\[|https?:\/\/)/u.test(line)) continue;
    const statement = line.trim().replace(/^[-*+]\s+/u, '')
      .replace(/\s*\(\[(?:#?\w+)\]\(https?:\/\/[^\s)]+\)\)/gu, '')
      .replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/gu, '$1')
      .replace(/\s+by @\S+ in https?:\/\/\S+/gu, '').replaceAll('**','').trim();
    if (statement.length >= 24 && !/^(?:release(?:\b|\()|chore\b|(?:special )?thanks?\b|contributors?\b|changes since\b|full changelog|pip install\b)/iu.test(statement)) {
      statements.push(statement);
      if (statements.length === 3) break;
    }
  }
  if (!statements.length) return null;
  const header = `${project} · ${version} · ${publishedAt}`;
  return { project, version, publishedAt, sourceUrl, sourceLabel: project + ' · GitHub Releases',
    sourceExcerpt: `${header}\n\n${body}`, text: (header + '\n' + statements.join('\n')).slice(0, 1200) };
}

// The tag identifies the frozen fact. Only a read of the official latest endpoint
// can say which release GitHub returned at the time of this observation.
async function readRelease(endpoint, fetchImpl) {
  try {
    const response = await fetchImpl(endpoint, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PengManager-BOT' },
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Release metadata returned HTTP ' + response.status);
    }
    return await boundedFeedJson(response);
  } catch (error) {
    const details = error?.message === 'FEED_TOO_LARGE' ? { reason: 'response_too_large' } : undefined;
    fail(503, 'BOT_NEWS_SOURCES_UNAVAILABLE', '暂时无法回读官方发行信息。', details);
  }
}

function releaseIdentity(candidate, release, at) {
  const exact = releaseCandidate(candidate.project, release, at);
  if (!exact || exact.publishedAt !== candidate.publishedAt || exact.sourceUrl !== candidate.sourceUrl ||
      identifySourceCandidate(exact).sourceDigest !== identifySourceCandidate(candidate).sourceDigest ||
      !Number.isSafeInteger(release.id) || release.id < 1 ||
      release.url !== 'https://api.github.com/repos/' + candidate.project + '/releases/' + release.id) {
    fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', '官方发行身份、发布时间或说明已与冻结材料不同。');
  }
  const { id, url, html_url, tag_name, published_at, draft, prerelease } = release;
  return { id, url, html_url, tag_name, published_at, draft, prerelease };
}

export async function readPinnedNewsMetadata(candidate, clock = Date.now, fetchImpl = fetch) {
  const { project, version } = candidate;
  if (!PROJECTS.includes(project) || !TAG.test(version)) fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', '发行标签无效。');
  const base = 'https://api.github.com/repos/' + project + '/releases/';
  const endpoint = base + 'tags/' + encodeURIComponent(version);
  const tag = await readRelease(endpoint, fetchImpl);
  // A numeric timestamp is the original exact-tag adapter contract. Only the
  // live clock form requests a newly observed latest-release attestation.
  const at = typeof clock === 'function' ? clock() : clock;
  const officialRelease = { endpoint, ...releaseIdentity(candidate, tag, at) };
  if (typeof clock !== 'function') return officialRelease;
  const latest = await readRelease(base + 'latest', fetchImpl);
  const observed = clock();
  const identity = releaseIdentity(candidate, latest, observed);
  if (Object.entries(identity).some(([key, value]) => officialRelease[key] !== value) || tag.body !== latest.body) {
    fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', '官方最新稳定版与已核对的标签不是同一份发行说明。');
  }
  return { officialRelease, latestStable: { endpoint: base + 'latest', observedAt: new Date(observed).toISOString(),
    ...identity, releaseBodySha256: hashText(latest.body) } };
}

export function deliveredNewsUrls(core, ctx, mandate, task, now) {
  const urls = new Set();
  for (const previous of core.listTasks({ mandateId: mandate.id }, ctx)) {
    if (previous.id === task.id || previous.createdAt < now - WEEK - DAY) continue;
    for (const step of core.getTask(previous.id, ctx).steps) {
      if (publicNewsTask(task)) {
        const code = step.output?.code;
        const verified = step.output?.newsPublication?.state === 'public_verified';
        const inFlight = ['queued', 'running', 'needs_reconcile'].includes(previous.state);
        // A settled site rejection leaves the material eligible for a later
        // occurrence. Preserve both verified uses and unsettled submissions.
        if (!verified && (!publicNewsTask(previous) || code === 'NEWS_SITE_REVIEW_BLOCKED' ||
            (!inFlight && !PUBLIC_RECEIPT_OPEN.has(code)))) continue;
      }
      for (const source of step.output?.newsBrief?.sources ?? []) urls.add(source.url);
    }
  }
  return urls;
}

function releasePullNumbers(fact, attributedPulls) {
  const numbers = new Set();
  const prefix = 'https://github.com/' + fact.project + '/pull/';
  for (const line of fact.reviewedSource.excerpt.split('\n')) {
    if (/^\s*(?:[-*+]\s+)?(?:release|chore)(?:\b|\()/iu.test(line)) continue;
    for (const tail of line.split(prefix).slice(1)) {
      const linked = /^([1-9]\d{0,8})(?=$|[)\]\s>.,])/u.exec(tail)?.[1];
      if (linked) numbers.add(Number(linked));
      if (numbers.size === 2) break;
    }
    if (numbers.size === 2) break;
    const relative = /\(#([1-9]\d{0,8})\)\s*$/u.exec(line)?.[1] ??
      (attributedPulls ? ATTRIBUTED_RELATIVE_PULL.exec(line)?.[1] : undefined);
    if (relative) numbers.add(Number(relative));
    if (numbers.size === 2) break;
  }
  return [...numbers];
}

async function mergedReleaseDetails(fact, fetchImpl, attributedPulls) {
  if (!PROJECTS.includes(fact.project)) return [];
  const details = await Promise.all(releasePullNumbers(fact, attributedPulls).map(async number => {
    const endpoint = 'https://api.github.com/repos/' + fact.project + '/pulls/' + number;
    const url = 'https://github.com/' + fact.project + '/pull/' + number;
    try {
      const pull = await readRelease(endpoint, fetchImpl);
      const mergedAt = Date.parse(pull.merged_at);
      const title = typeof pull.title === 'string' ? pull.title.replaceAll('\r\n', '\n').trim().slice(0, 200) : '';
      const body = typeof pull.body === 'string' ? pull.body.replaceAll('\r\n', '\n').trim().slice(0, 3500) : '';
      if (pull.url !== endpoint || pull.html_url !== url || pull.number !== number || pull.merged !== true ||
          pull.base?.repo?.full_name !== fact.project || !Number.isFinite(mergedAt) ||
          mergedAt > Date.parse(fact.publishedAt) || !title || !body || scanSensitiveText(title + '\n' + body).length) return null;
      return { url, title, body, mergedAt: new Date(mergedAt).toISOString(), digest: digest(title + '\n\n' + body) };
    } catch {
      // A release remains independently verifiable if optional supplementary
      // evidence is temporarily unavailable. Keep the model claims narrow.
      return null;
    }
  }));
  return details.filter(Boolean);
}

export function createNewsFactReader({ directory, mode, matchesContract, fetchImpl = fetch, clock = Date.now,
  register, registerPublic, privateFacts, resolveClaims, usedUrls, hasPublicReleaseQuote, registeredFeeds = new Map() }) {
  const cache = new Map();
  let marketPoll;
  async function readMarketFacts(mandate, task, at) {
    const key = 'market-' + selectionKey(mandate, task);
    let frozen = readRecord(join(directory, key + '.json'));
    if (frozen && (frozen.mandateRevision !== mandate.revision || frozen.taskId !== task.id)) {
      fail(422, 'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE', '本次市场选题必须沿用原授权和原任务。');
    }
    if (!frozen) {
      if (!marketPoll || at - marketPoll.startedAt >= 15 * 60_000) {
        marketPoll = { startedAt:at, result:readMarketEditorialCandidates(at, fetchImpl) };
      }
      const pending = marketPoll;
      const { candidates, observedAt, publishersRead, discussionAvailable } = await pending.result;
      const used = usedUrls(mandate, task, at);
      const selected = candidates.find(({ candidate }) => !used.has(candidate.sourceUrl) &&
        !scanSensitiveText(candidate.sourceExcerpt).length);
      if (!selected) {
        if (publishersRead < 3 && marketPoll === pending) marketPoll = undefined;
        fail(503, publishersRead ? 'NEWS_SOURCE_NO_NEW_MATERIAL' : 'BOT_NEWS_SOURCES_UNAVAILABLE',
          publishersRead ? '当前未发现尚未发布、适合产品经理解读且可核对的官方消息。' : '暂时无法读取市场选题的官方发布源。');
      }
      frozen = putRecord(directory, key, { mandateRevision:mandate.revision, taskId:task.id, candidate:selected.candidate,
        ranking:{ observedAt, publishersRead, discussionAvailable, relevance:selected.relevance, timeAdjustedScore:selected.score,
          ...(selected.signal ? { discussion:selected.signal } : {}) } });
    }
    const candidate = frozen.candidate;
    if (!isFresh(candidate.publishedAt, at)) {
      fail(422, 'NEWS_COPY_REVIEW_SOURCE_CHANGED', '原市场选题来源已超过本期时效窗口。');
    }
    const { id:claimId, sourceDigest } = identifySourceCandidate(candidate);
    const excerptHash = hashText(candidate.sourceExcerpt);
    const proof = marketEditorialSourceProof({ url:candidate.sourceUrl, publishedAt:candidate.publishedAt, sourceDigest, excerptHash });
    return [{ ...candidate, claimId, sourceDigest, state:'approved', reviewedSource:{
      claimId, registeredClaimUrl:candidate.sourceUrl, excerpt:candidate.sourceExcerpt, sha256:excerptHash,
      claimSourceReview:{ method:'publisher-feed-readback/v1', hash:proof },
    } }];
  }

  async function readCandidates(project, at, pageSize) {
    const path = pageSize ? '?per_page=' + pageSize : '/latest';
    const response = await readRelease(`https://api.github.com/repos/${project}/releases${path}`, fetchImpl);
    if (pageSize && !Array.isArray(response)) fail(503, 'BOT_NEWS_SOURCES_UNAVAILABLE', '官方发行列表不可用。');
    const releases = pageSize ? response.slice(0, pageSize) : [response];
    return releases.flatMap(release => {
      const candidate = releaseCandidate(project, release, at);
      return candidate ? [{ candidate, quotable: hasPublicReleaseQuote?.(candidate, release.body) }] : [];
    });
  }

  async function readRecentCandidates(project, at) {
    try {
      return { candidates: await readCandidates(project, at, 8), limited: false };
    } catch (error) {
      if (error.details?.reason !== 'response_too_large') throw error;
    }
    try {
      return { candidates: await readCandidates(project, at, 2), limited: true };
    } catch (error) {
      if (error.details?.reason !== 'response_too_large') throw error;
      return { candidates: [], limited: true };
    }
  }

  function pollRelease(project, at, history = false) {
    const entry = project + (history ? ':history' : ':latest');
    const cached = cache.get(entry);
    if (cached && at - cached.startedAt < 15 * 60_000) return cached.read;
    const read = history ? readRecentCandidates(project, at)
      : readCandidates(project, at).then(candidates => ({ candidates, limited: false }));
    const pending = { startedAt: at, read };
    cache.set(entry, pending);
    // Share an in-flight request. The worker's existing backoff governs
    // another read after a failure, instead of replaying it for 15 minutes.
    read.catch(() => {
      if (cache.get(entry) === pending) cache.delete(entry);
    });
    return read;
  }

  async function select(task, mandate, projects, at, { allowAlternatives, requirePublicReleaseQuote, editorialPullSyntaxVersion }) {
    const key = selectionKey(mandate, task);
    const frozen = readRecord(join(directory, key + '.json'));
    if (frozen) return frozen;
    const used = usedUrls(mandate, task, at);
    // Each single-repository public column uses a bounded recent release
    // reservoir. A scoped claim request and internal briefs retain the prior
    // exact-latest policy. No alternate repo is inferred from a linked PR.
    const history = allowAlternatives && projects.length === 1;
    const reads = await Promise.allSettled(projects.map(project => pollRelease(project, at, history)));
    const available = reads.filter(read => read.status === 'fulfilled').map(read => read.value);
    const limited = available.some(read => read.limited);
    const eligible = ({ candidates }) => candidates.filter(({ candidate, quotable }) =>
      !used.has(candidate.sourceUrl) && (!requirePublicReleaseQuote || quotable === true)).map(({ candidate }) => candidate);
    const found = available.flatMap(eligible);
    if (limited && !found.length) {
      const latest = await pollRelease(projects[0], at);
      found.push(...eligible(latest));
    }
    const distinct = new Map();
    for (const item of found) {
      if (!distinct.has(item.sourceUrl)) distinct.set(item.sourceUrl, item);
    }
    const candidates = [...distinct.values()]
      .sort((a,b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || a.project.localeCompare(b.project))
      .slice(0, history ? 3 : 2);
    if (!candidates.length && (limited || available.length < reads.length)) {
      fail(503, 'BOT_NEWS_SOURCES_UNAVAILABLE', '暂时无法核对部分官方发行源，稍后继续本次任务。');
    }
    // An empty read is transient. A restart should poll again, while a partially
    // reviewed selection must keep the original source text and cost identity.
    if (!candidates.length) return { candidates };
    return putRecord(directory, key, { mandateId: mandate.id, taskId: task.id, candidates, editorialPullSyntaxVersion });
  }

  async function editorialContextFor({ mandate, task, facts }) {
    if (mode !== 'real' || task.dataMode !== 'real' || task.mandateId !== mandate.id ||
        mandate.state !== 'active' || !matchesContract(mandate) || !publicNewsTask(task)) return facts;
    const maximumPerFact = facts.length === 1 ? 2 : 1;
    let selection;
    return Promise.all(facts.map(async (fact, index) => {
      if (fact.privateSourceScope || !fact.reviewedSource) return fact;
      if (index >= 2) return fact;
      const key = 'editorial-' + digest(JSON.stringify([mandate.id, task.id, fact.claimId, fact.sourceDigest]));
      let frozen = readRecord(join(directory, key + '.json'));
      if (!frozen) {
        // Historical selections keep their original PR parsing even if no context was saved yet.
        selection ??= readRecord(join(directory, selectionKey(mandate, task) + '.json')) ?? {};
        const attributedPulls = selection.editorialPullSyntaxVersion === ATTRIBUTED_PULL_SYNTAX_VERSION;
        const editorialContext = await mergedReleaseDetails(fact, fetchImpl, attributedPulls);
        frozen = putRecord(directory, key, { editorialContext });
      }
      return frozen.editorialContext.length ? { ...fact, editorialContext: frozen.editorialContext.slice(0, maximumPerFact) } : fact;
    }));
  }

  const read = async ({ mandate, task, step, auth, runReview, requirePublicReleaseQuote, productEditorial = false }) => {
    const scope = mandate.trustScope;
    if (mode !== 'real' || task.dataMode !== 'real' || task.mandateId !== mandate.id || mandate.state !== 'active' ||
        !matchesContract(mandate) || !task.requiredOutcomes?.some(r => r.id === 'daily-news-brief' && r.outcome === 'result') || !scope) return [];
    let projects = selectedProjects(mandate.objective);
    const unavailable = () => fail(422, 'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE',
      '本委托限定的来源无法用于官方发行资讯，请核对来源或已审核的事实编号。');
    if (!projects.length) unavailable();
    if (publicNewsTask(task) && isMarketEditorialObjective(mandate.objective)) {
      if (!productEditorial || !scope.newsSite || scope.sources?.length || scope.claimIds?.length ||
          projects.length !== PROJECTS.length || mandate.workMode === 'draft_only') unavailable();
      return readMarketFacts(mandate, task, clock());
    }
    if (scope.sources?.length) {
      const authorized = scope.sources.map(id => {
        const feed = registeredFeeds.get(id);
        if (feed?.format !== 'github-releases') unavailable();
        const repo = feed.repositoryPath.slice(1).toLowerCase();
        if (!projects.includes(repo)) unavailable();
        return repo;
      });
      projects = projects.filter(project => authorized.includes(project));
    }
    const allowedIds = new Set(scope.claimIds);
    if (allowedIds.size) {
      const claims = await resolveClaims([...allowedIds]);
      if (claims.length !== allowedIds.size) unavailable();
      const matchedProjects = new Set();
      for (const fact of claims) {
        const project = projects.find(repo => fact.sourceUrl.startsWith('https://github.com/' + repo + '/releases/tag/'));
        if (!project || !fact.reviewedSource || !allowedIds.has(fact.claimId)) unavailable();
        matchedProjects.add(project);
      }
      projects = projects.filter(project => matchedProjects.has(project));
    }
    const privateDraft = mandate.workMode === 'draft_only';
    if (privateDraft && !privateFacts) unavailable();
    const publicTask = publicNewsTask(task);
    const scopedPublicReview = registerPublic && publicTask && scope.newsSite && !allowedIds.size;
    const allowAlternatives = publicTask && !allowedIds.size;
    const requireQuote = requirePublicReleaseQuote === true && allowAlternatives && !privateDraft;
    const editorialPullSyntaxVersion = requireQuote && scope.newsSite && !scope.sources?.length &&
      step?.output?.newsWriterQuoteRequest === undefined ? ATTRIBUTED_PULL_SYNTAX_VERSION : undefined;
    const { candidates } = await select(task, mandate, projects, clock(), {
      allowAlternatives, requirePublicReleaseQuote: requireQuote, editorialPullSyntaxVersion,
    });
    const sourceStatus = { candidateCount: 0, reviewRejected: 0, reviewNeedsEvidence: 0, readbackUnverified: 0 };
    const facts = [];
    const represented = new Set();
    for (const c of candidates.filter(c => projects.includes(c.project) && isFresh(c.publishedAt, clock()))) {
      if (represented.has(c.project)) continue;
      const identity = identifySourceCandidate(c);
      if (allowedIds.size && !allowedIds.has(identity.id)) continue;
      sourceStatus.candidateCount++;
      let approved;
      try {
        if (privateDraft && !allowedIds.size) {
          const fact = await privateFacts.review({ mandate, task, candidate: c, runReview });
          if (fact) facts.push(fact);
          continue;
        }
        // Signed claim IDs name existing public records. Reading a previously approved
        // row for an internal task requires no promotion or new public approval.
        if (privateDraft) approved = { claimId: identity.id, sourceDigest: identity.sourceDigest };
        else if (scopedPublicReview) {
          approved = await registerPublic({ candidate: c, mandate, task, step, auth, runReview });
        } else approved = await register(c, runReview);
      }
      catch (error) {
        if (error.code === 'AI_APPROVAL_NEEDS_EVIDENCE' || error.code === 'AI_APPROVAL_REJECTED') {
          sourceStatus[error.code === 'AI_APPROVAL_REJECTED' ? 'reviewRejected' : 'reviewNeedsEvidence']++;
          continue;
        }
        if (scopedPublicReview && error.code === 'NEWS_COPY_REVIEW_SOURCE_CHANGED') {
          sourceStatus.readbackUnverified++;
          continue;
        }
        throw error;
      }
      if (approved?.claimId !== identity.id || approved.sourceDigest !== identity.sourceDigest) {
        sourceStatus.readbackUnverified++;
        continue;
      }
      const [fact] = await resolveClaims([approved.claimId]);
      if (fact?.state !== 'approved' || fact.claimId !== approved.claimId || fact.sourceUrl !== c.sourceUrl ||
          fact.text !== c.text || fact.reviewedSource?.sha256 !== digest(c.sourceExcerpt) ||
          fact.reviewedSource.excerpt !== c.sourceExcerpt || fact.reviewedSource.claimId !== approved.claimId ||
          fact.reviewedSource.registeredClaimUrl !== c.sourceUrl || !/^[a-f0-9]{64}$/u.test(fact.reviewedSource.claimSourceReview?.hash ?? '')) {
        sourceStatus.readbackUnverified++;
        continue;
      }
      facts.push({ ...fact, project: c.project, version: c.version, publishedAt: c.publishedAt, sourceDigest: approved.sourceDigest });
      represented.add(c.project);
    }
    if (allowedIds.size && !facts.length) unavailable();
    if (publicTask && !facts.length) {
      const reason = sourceStatus.candidateCount ? 'review_required' : 'no_new_material';
      const needsReview = reason === 'review_required';
      fail(needsReview ? 422 : 503, needsReview ? 'NEWS_SOURCE_REVIEW_REQUIRED' : 'NEWS_SOURCE_NO_NEW_MATERIAL',
        needsReview ? '已有官方材料，事实审核或证据回读未通过。' : '当前没有范围内尚未使用的正式发行材料。',
        { sourceStatus: { reason, ...sourceStatus } });
    }
    return editorialContextFor({ mandate, task, facts });
  };
  read.editorialContextFor = editorialContextFor;
  read.resolvePrivate = async request => {
    if (mode !== 'real' || !privateFacts || !matchesContract(request.mandate)) return null;
    return privateFacts.resolve(request);
  };
  return read;
}
