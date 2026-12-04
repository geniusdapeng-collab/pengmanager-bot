import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildNewsBrief, isNewsBrief, readNewsWriterSources, requestNewsNotes } from '../src/bot/news-brief.mjs';
import { createNewsFactReader } from '../src/bot/news-sources.mjs';
import { hashObject } from '../src/domain/hash.mjs';
import { isMarketEditorialSource, readMarketEditorialCandidates, readMarketEditorialSource } from '../src/domain/market-editorial-sources.mjs';

const now = Date.parse('2026-12-03T22:00:00Z');
const objective = '每天做产品经理市场选题，筛选 AI 资讯并撰写一篇图文，然后发布到官网。';
const openai = 'https://openai.com/index/automating-approval-handoffs/';
const aws = 'https://aws.amazon.com/about-aws/whats-new/2026/12/agent-adoption/';
const quote = 'Teams can assign an owner to each automation workflow before enabling access.';
const otherQuote = 'The preview supports evaluation and audit controls for enterprise AI agents.';
const mandate = { id:'mandate-test-editorial', revision:1, objective, state:'active', workMode:'standard',
  trustScope:{ sources:[], claimIds:[], newsSite:{ origin:'https://publication.example' } } };
const task = { id:'task-market-editorial', mandateId:mandate.id, dataMode:'real',
  requiredOutcomes:[{ id:'daily-news-brief', outcome:'result' }, { id:'requested-publication', outcome:'public' }] };

const item = (url, title, description, date = 'Wed, 02 Dec 2026 00:00:00 GMT') =>
  '<item><title>' + title + '</title><description><![CDATA[<p>' + description + '</p>]]></description><link>' + url +
  '</link><pubDate>' + date + '</pubDate></item>';
const feed = (...items) => new Response('<rss version="2.0"><channel>' + items.join('') + '</channel></rss>');
function fixture({ topical = true, changed = false, online = true } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.headers.Authorization, undefined);
    if (!online) return new Response('', { status:503 });
    if (url === 'https://openai.com/news/rss.xml') return feed(
      item(openai, 'AI agent workflows for operations teams', changed ? quote.replace('an owner', 'an approver') : quote),
      item('https://example.com/openai-copy', 'AI agent audit', quote),
      item('https://openai.com/index/new-article', 'Future AI agent audit', quote, 'Fri, 04 Dec 2026 00:00:00 GMT'),
      item('https://openai.com/index/old-article', 'Past AI agent audit', quote, 'Thu, 25 Nov 2026 00:00:00 GMT'),
    );
    if (url === 'https://aws.amazon.com/about-aws/whats-new/recent/feed/') return feed(item(aws, 'AWS previews enterprise AI agent controls', otherQuote,
      'Thu, 03 Dec 2026 00:00:00 GMT'));
    if (url === 'https://aws.amazon.com/blogs/aws/feed/') return feed();
    if (url === 'https://hacker-news.firebaseio.com/v0/topstories.json') return Response.json([123, 'untrusted', '123/../../', null]);
    if (url === 'https://hacker-news.firebaseio.com/v0/item/123.json') return Response.json({ id:123, type:'story',
      time:Math.floor(now / 1000) - 60, url:topical ? openai + '?campaign=irrelevant' : 'https://example.com/an-article', score:42, descendants:9 });
    assert.fail('Unexpected market network request to ' + url);
  };
  return { fetchImpl, calls };
}

function sourceReader(t, changes = {}) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'bot-product-market-'));
  t.after(() => rmSync(directory, { recursive:true, force:true }));
  const options = { directory, mode:'real', clock:() => now, matchesContract:() => true,
    usedUrls:() => new Set(), register() { assert.fail('The publisher RSS proof is deterministic'); }, ...changes };
  return { options, read:createNewsFactReader(options) };
}

test('market feed keeps primary citation, scopes discussion to ranking and prioritizes an exact trending article', async () => {
  const { fetchImpl, calls } = fixture();
  const result = await readMarketEditorialCandidates(now, fetchImpl);
  assert.equal(result.discussionAvailable, true);
  assert.equal(result.publishersRead, 3);
  assert.deepEqual(result.candidates.map(entry => entry.candidate.sourceUrl), [openai, aws]);
  assert.equal(result.candidates[0].signal.votes, 42);
  assert.equal(result.candidates[0].candidate.sourceExcerpt.includes(quote), true);
  assert.equal(result.candidates[0].candidate.sourceExcerpt.includes('Hacker News'), false);
  assert.match(result.candidates[0].releaseBody, /^- /u);
  assert.equal(calls.length, 5);
  assert.equal((await readMarketEditorialSource(openai, now, fetchImpl)).candidate.sourceUrl, openai);
  assert.equal(isMarketEditorialSource(openai + '?different=true'), false);
  assert.equal(isMarketEditorialSource('https://openai.com@never.example/index/automating-approval-handoffs/'), false);
});

test('a fresh broad owner-authorized issue freezes its candidate, skips delivered URLs and avoids reviewer calls', async t => {
  const { fetchImpl, calls } = fixture();
  const { options, read } = sourceReader(t, { fetchImpl, usedUrls:() => new Set([openai]) });
  const request = { mandate, task, productEditorial:true };
  const first = await read(request);
  assert.deepEqual(first.map(fact => fact.sourceUrl), [aws]);
  assert.equal(first[0].reviewedSource.claimSourceReview.method, 'publisher-feed-readback/v1');
  const count = calls.length;
  assert.deepEqual(await createNewsFactReader(options)(request), first);
  assert.equal(calls.length, count);
  await assert.rejects(read({ ...request, mandate:{ ...mandate, revision:2 } }), { code:'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE' });
});

test('source authorization rejects missing direct mode, named project and constrained trust scopes before network access', async t => {
  const { fetchImpl, calls } = fixture();
  const { read } = sourceReader(t, { fetchImpl });
  for (const changedMandate of [mandate, { ...mandate, objective:objective + ' 仅参考 openai/codex。' },
    { ...mandate, trustScope:{ ...mandate.trustScope, claimIds:['C-one'] } },
    { ...mandate, trustScope:{ ...mandate.trustScope, sources:['only-one'] } },
    { ...mandate, trustScope:{ sources:[], claimIds:[] } }]) {
    await assert.rejects(read({ mandate:changedMandate, task, productEditorial:changedMandate !== mandate }),
      { code:'BOT_NEWS_SOURCE_SCOPE_UNAVAILABLE' });
  }
  assert.equal(calls.length, 0);
  const offline = sourceReader(t, fixture({ online:false }));
  await assert.rejects(offline.read({ mandate, task, productEditorial:true }), { code:'BOT_NEWS_SOURCES_UNAVAILABLE' });
});

test('first-person product manager wire, source proof and quote survive generation and detect tampering', async t => {
  const { fetchImpl } = fixture();
  const { read } = sourceReader(t, { fetchImpl });
  const [fact] = await read({ mandate, task, productEditorial:true });
  let request;
  const written = { title:'把审批流程交给智能体前，先约定谁接手', intro:'当业务团队想把常规审批交给智能体时，产品经理需要先定好出现异常时谁来接手。',
    sections:[{ claimId:fact.claimId, heading:'先把审批责任落到具体的人', body:'官方材料写到，团队可以在开启权限前为各工作流指定负责人。如果我负责这次引入，我会先拿一个低风险流程试一周，记录负责人的处理时间，再决定是否扩大试用。', points:[quote] }],
    readerGuide:{ audience:'产品经理和业务负责人', problem:'在把低风险审批交给智能体前，需要决定异常由谁接手。',
      steps:[{ instruction:'先选一个低风险流程，请业务同事指定异常接手人。', evidenceIndex:0 },
        { instruction:'先约定异常转交时限，再记录接手人是否收到通知。', evidenceIndex:0 }],
      verification:'如果异常都有相应负责人且能在约定时间看见通知，再考虑扩大试用。' } };
  const received = await requestNewsNotes({ completeTask(value) { request = value; return { value:written }; } },
    { objective, facts:[fact], productEditorial:true });
  assert.match(request.messages[0].content, /第一人称产品经理/u);
  assert.match(request.messages[0].content, /事实采用/u);
  assert.equal(JSON.parse(request.messages[1].content).sources[0].excerpt, fact.reviewedSource.excerpt);
  const brief = buildNewsBrief({ facts:[fact], now, copy:received.value });
  assert.ok(isNewsBrief(brief));
  assert.equal(brief.sources[0].url, openai);
  assert.deepEqual(brief.readerGuide, written.readerGuide);
  const { digest, ...original } = brief;
  const tampered = { ...original, sources:[{ ...brief.sources[0], reviewHash:'a'.repeat(64) }] };
  assert.equal(isNewsBrief({ ...tampered, digest:hashObject(tampered) }), false);
  assert.equal(isNewsBrief({ ...brief, sources:[{ ...brief.sources[0], publishedAt:123 }] }), false);
  assert.equal(buildNewsBrief({ facts:[fact], now, copy:{ ...written, sections:[{ ...written.sections[0], points:['invented source'] }] } }), null);
  const [readback] = await readNewsWriterSources({ facts:[fact], now, fetchImpl });
  assert.equal(readback.releaseBody, '- ' + quote);
  await assert.rejects(readNewsWriterSources({ facts:[fact], now, fetchImpl:fixture({ changed:true }).fetchImpl }),
    { code:'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
});
