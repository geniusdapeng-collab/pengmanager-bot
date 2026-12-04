import { hashObject } from './hash.mjs';

const WEEK = 7 * 86400000;
const HN = 'https://hacker-news.firebaseio.com/v0/';
const PUBLISHERS = [
  { project:'market/openai', label:'OpenAI News', origin:'https://openai.com',
    feed:'https://openai.com/news/rss.xml', path:/^\/(?:index|business\/customer-stories)\/[a-z0-9-]+\/?$/u },
  { project:'market/aws', label:'AWS News Blog', origin:'https://aws.amazon.com',
    feed:'https://aws.amazon.com/blogs/aws/feed/', path:/^\/blogs\/aws\/[a-z0-9-]+\/$/u },
  { project:'market/aws', label:'What’s New at AWS', origin:'https://aws.amazon.com',
    feed:'https://aws.amazon.com/about-aws/whats-new/recent/feed/',
    path:/^\/about-aws\/whats-new\/\d{4}\/\d{2}\/[a-z0-9-]+\/$/u },
];
const PRODUCT_RELEVANCE = [
  /\b(?:ai agents?|agentic|agents?\s+(?:platform|governance|workflow|orchestration)|digital employees?)\b/iu,
  /\b(?:workflow|integration|rollout|governance|audit|human oversight|observability|agents?|automation)\b/iu,
  /\b(?:customer|enterprise|adoption|pricing|team|access|approval|preview|generally available)\b/iu,
];
const RELEVANT_AI = /\b(?:ai|agentic|agents?|openai|bedrock|claude|chatgpt|gpt(?:-\d+)?|gemini|llm|language models?|artificial intelligence)\b/iu;
const ENTITY = { amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:' ', ndash:'–', mdash:'—', rsquo:'’', lsquo:'‘',
  rdquo:'”', ldquo:'“', hellip:'…', trade:'™', reg:'®', copy:'©' };
const sentences = new Intl.Segmenter('en', { granularity:'sentence' });

export function isMarketEditorialObjective(objective) {
  return typeof objective === 'string' && objective.normalize('NFKC').includes('产品经理市场选题');
}

function publisherFor(value) {
  if (typeof value !== 'string' || value.length > 300) return null;
  try {
    const url = new URL(value);
    if (url.href !== value || url.username || url.password || url.search || url.hash) return null;
    return PUBLISHERS.find(publisher => publisher.origin === url.origin && publisher.path.test(url.pathname)) ?? null;
  } catch {
    return null;
  }
}

export const isMarketEditorialSource = url => publisherFor(url) !== null;
export const marketEditorialSourceProject = url => publisherFor(url)?.project;

export function marketEditorialSourceProof({ url, publishedAt, sourceDigest, excerptHash }) {
  return hashObject(['publisher-feed-readback/v1', url, publishedAt, sourceDigest, excerptHash]);
}

async function readMarketResponse(url, fetchImpl, accept) {
  const response = await fetchImpl(url, { headers:{ Accept:accept, 'User-Agent':'PengManager-BOT' },
    credentials:'omit', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(8_000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('MARKET_SOURCE_UNAVAILABLE');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 2_000_000) throw new Error('MARKET_SOURCE_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function decodeEntities(value) {
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/giu, (match, entity) => {
    if (!entity.startsWith('#')) return ENTITY[entity.toLowerCase()] ?? match;
    const hexadecimal = /^#x/iu.test(entity);
    const point = parseInt(entity.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
    return point > 31 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : ' ';
  });
}

function field(item, name) {
  const raw = new RegExp('<' + name + '(?:\\s+[^>]*)?>([\\s\\S]*?)<\\/' + name + '>', 'iu').exec(item)?.[1]?.trim() ?? '';
  if (raw.startsWith('<![CDATA[') && raw.endsWith(']]>')) return raw.slice(9, -3);
  return decodeEntities(raw);
}

function feedProse(value) {
  return decodeEntities(value.replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu, '')
    .replace(/<\/?[A-Za-z][^>]*>/gu, ' '))
    .replace(/[\u0000-\u001f\u007f\s]+/gu, ' ').trim();
}

function parseItem(item, publisher, now) {
  const sourceUrl = field(item, 'link').trim();
  const timestamp = Date.parse(field(item, 'pubDate'));
  if (publisherFor(sourceUrl) !== publisher || !Number.isFinite(timestamp) || timestamp > now || now - timestamp > WEEK) return null;
  const title = feedProse(field(item, 'title')).slice(0, 260).trim();
  const description = feedProse(field(item, 'description')).slice(0, 7000);
  if (!title || !description || !RELEVANT_AI.test(title + ' ' + description)) return null;
  // Limit each quotable item to a complete, short sentence, preserving qualifiers.
  // Evidence for a publisher is its own normalized RSS description, never the discussion that surfaced it.
  const quotes = Array.from(sentences.segment(description), ({ segment }) => segment.trim())
    .filter(line => line.length >= 26 && line.length <= 240 && line.split(/\s+/u).length <= 25 && !/https?:\/\//iu.test(line))
    .slice(0, 4);
  if (!quotes.length) return null;
  const publishedAt = new Date(timestamp).toISOString();
  const version = publishedAt.slice(0, 10);
  const releaseBody = quotes.map(line => '- ' + line).join('\n');
  const sourceExcerpt = [publisher.label, publishedAt, title, '', releaseBody].join('\n');
  const candidate = { project:publisher.project, version, publishedAt, sourceUrl,
    sourceLabel:publisher.label, sourceExcerpt, text:(title + ' — ' + quotes.join(' ')).slice(0, 1200) };
  const topicalTitle = RELEVANT_AI.test(title);
  const relevance = PRODUCT_RELEVANCE.reduce((score, rule, index) => score + Number(rule.test(title)) * (6 - index) +
    Number(rule.test(description)) * (3 - index), 0);
  return { candidate, releaseBody, relevance, topicalTitle };
}

async function readPublisher(publisher, now, fetchImpl) {
  const xml = await readMarketResponse(publisher.feed, fetchImpl, 'application/rss+xml, application/xml');
  if (!/<rss\b/iu.test(xml) || /<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml)) throw new Error('MARKET_FEED_INVALID');
  return [...xml.matchAll(/<item(?:\s+[^>]*)?>([\s\S]*?)<\/item>/giu)]
    .slice(0, 500).flatMap(([, item]) => parseItem(item, publisher, now) ?? []);
}

export async function readMarketEditorialSource(url, now, fetchImpl = fetch) {
  const publisher = publisherFor(url);
  if (!publisher || !Number.isFinite(now)) return null;
  const matches = (await readPublisher(publisher, now, fetchImpl)).filter(entry => entry.candidate.sourceUrl === url);
  if (matches.length !== 1) return null;
  const { candidate, releaseBody } = matches[0];
  return { candidate, releaseBody };
}

function discussionLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    return url.origin + url.pathname.replace(/\/$/u, '');
  } catch { return null; }
}

async function marketDiscussions(now, fetchImpl) {
  const read = async path => JSON.parse(await readMarketResponse(HN + path, fetchImpl, 'application/json'));
  try {
    const ids = await read('topstories.json');
    if (!Array.isArray(ids)) return { read:false, stories:[] };
    const idsToRead = [...new Set(ids.filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, 18);
    const stories = await Promise.allSettled(idsToRead.map(id => read('item/' + id + '.json')));
    return { read:stories.some(story => story.status === 'fulfilled'), stories:stories.flatMap(item => {
      const story = item.status === 'fulfilled' ? item.value : null;
      const url = discussionLink(story?.url);
      if (!url || story.type !== 'story' || story.dead || story.deleted || !idsToRead.includes(story.id) ||
          !Number.isSafeInteger(story.time) || story.time * 1000 > now || now - story.time * 1000 > WEEK ||
          !Number.isSafeInteger(story.score) || story.score < 5 ||
          !Number.isSafeInteger(story.descendants) || story.descendants < 0) return [];
      return [{ url, id:story.id, votes:story.score, comments:story.descendants }];
    }) };
  } catch {
    return { read:false, stories:[] };
  }
}

export async function readMarketEditorialCandidates(now, fetchImpl = fetch) {
  const [reads, discussion] = await Promise.all([
    Promise.allSettled(PUBLISHERS.map(publisher => readPublisher(publisher, now, fetchImpl))),
    marketDiscussions(now, fetchImpl),
  ]);
  const marketInterest = new Map();
  for (const story of discussion.stories) {
    const prior = marketInterest.get(story.url);
    if (!prior || story.votes + story.comments > prior.votes + prior.comments) marketInterest.set(story.url, story);
  }
  const candidates = reads.flatMap(read => read.status === 'fulfilled' ? read.value : []).map(entry => {
    const signal = marketInterest.get(discussionLink(entry.candidate.sourceUrl));
    const ageInDays = (now - Date.parse(entry.candidate.publishedAt)) / 86400000;
    return { ...entry, signal, interest:(signal?.votes ?? 0) + (signal?.comments ?? 0),
      score:entry.relevance - ageInDays * 3 };
  }).filter(entry => entry.interest > 0 || entry.topicalTitle && entry.relevance >= 6).sort((a, b) => b.interest - a.interest ||
    b.score - a.score || Date.parse(b.candidate.publishedAt) - Date.parse(a.candidate.publishedAt) ||
    a.candidate.sourceUrl.localeCompare(b.candidate.sourceUrl));
  return { candidates, observedAt:new Date(now).toISOString(), discussionAvailable:discussion.read,
    publishersRead:reads.filter(read => read.status === 'fulfilled').length };
}
