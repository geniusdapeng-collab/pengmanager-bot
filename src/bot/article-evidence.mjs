import { get } from 'node:https';
import { lookup } from 'node:dns';
import { BlockList } from 'node:net';
import { join } from 'node:path';
import { requirePublicUrl } from '../domain/public-url.mjs';
import { fail, hash } from './core-store.mjs';
import { digest, putRecord, readRecord } from './files.mjs';

const denied = new BlockList();
for (const subnet of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16',
  '198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']) {
  const [address, bits] = subnet.split('/');
  denied.addSubnet(address, Number(bits));
}

export function articleSources(sources) {
  if (!Array.isArray(sources) || sources.length < 1 || sources.length > 4) missing();
  const unique = new Set();
  let count = 0;
  for (const { url, quotes } of sources) {
    if (requirePublicUrl(url, 'article') !== url || /[?#]/u.test(url) || unique.has(url) ||
        !Array.isArray(quotes) || !quotes.length || new Set(quotes).size !== quotes.length ||
        quotes.some(q => typeof q !== 'string' || q.length > 800 || q.trim().length < 20)) missing();
    unique.add(url);
    count += quotes.length;
  }
  if (count > 16) missing();
  return sources;
}

function missing() {
  fail(422, 'PUBLIC_CLAIM_REQUIRED', 'Each private source needs exact evidence on an authorized public page.');
}

// Resolve in the socket lookup itself. Never follow redirects, reuse a pooled
// connection, execute page code or accept cookies. Only public IPv4 is supported.
export async function readArticlePage(url) {
  const signal = AbortSignal.timeout(20000);
  const response = await new Promise((resolve, reject) => {
    get(url, { signal, agent: false, family: 4, headers: { Accept: 'text/html', 'Accept-Encoding': 'identity' },
      lookup(host, options, done) {
        lookup(host, { family: 4 }, (error, address) => {
          if (error) return done(error);
          if (denied.check(address)) return done(new Error('Nonpublic source address.'));
          done(null, address, 4);
        });
      },
    }, resolve).once('error', reject);
  });
  if (response.statusCode !== 200 || !/^text\/html(?:;|$)/iu.test(response.headers['content-type'] ?? '')) {
    response.destroy();
    missing();
  }
  const parts = [];
  let size = 0;
  for await (const part of response) {
    size += part.length;
    if (size > 1_500_000) missing();
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export function articleText(bytes) {
  const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    .replace(/<!--[\s\S]*?-->|<(script|style|template|noscript|svg|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ');
  const main = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/iu) ?? html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/iu);
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  const text = main?.[1].replace(/<[^>]*>/gu, ' ')
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/giu, (_, v) =>
      entities[v.toLowerCase()] ?? String.fromCodePoint(Number(v.slice(1).replace(/^x/iu, '0x'))))
    .replace(/\s+/gu, ' ').trim();
  if (!text || text.length > 40000) missing();
  return text;
}

export async function pinnedPages(directory, binding, sources, read = readArticlePage) {
  const name = 'pages-' + binding.taskId;
  let record = readRecord(join(directory, name + '.json'));
  if (!record) {
    const pages = [];
    for (const { url, quotes } of articleSources(sources)) {
      let bytes;
      try { bytes = await read(url); }
      catch (error) {
        if (error.code === 'PUBLIC_CLAIM_REQUIRED') throw error;
        fail(422, 'ARTICLE_PAGE_UNAVAILABLE', 'Unable to verify the original page within the fetch limit.');
      }
      const text = articleText(bytes);
      if (!quotes.every(quote => text.includes(quote))) missing();
      pages.push({ url, quotes, text, sha256: digest(bytes), textHash: digest(text), fetchedAt: new Date().toISOString() });
    }
    record = putRecord(directory, name, { binding, pages });
  }
  if (hash(record.binding) !== hash(binding) || record.pages.length !== sources.length ||
      !record.pages.every(({ url, quotes, text, textHash }, i) => url === sources[i].url && digest(text) === textHash &&
        hash(quotes) === hash(sources[i].quotes) && quotes.every(q => text.includes(q)))) missing();
  return record.pages;
}
