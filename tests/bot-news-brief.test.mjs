import test from 'node:test';
import assert from 'node:assert/strict';
import { hashObject, hashText } from '../src/domain/hash.mjs';
import { buildNewsBrief, isNewsBrief, requestNewsNotes, websiteEditionFor } from '../src/bot/news-brief.mjs';

const now = Date.parse('2026-06-04T03:00:00Z');
const objective = '每天整理 AI BOT 的新进展，写一篇图文';
const project = 'example/agent-sdk';
const version = 'agent==2.4.1';
const sourceUrl = 'https://github.com/example/agent-sdk/releases/tag/agent%3D%3D2.4.1';
const excerpt = 'Changes\n- Preserve the trace identifier across a resumed run.\n- Restore the original tool name on replay.';
const fact = { claimId: 'C-123', text: 'The release covers trace identity and tool replay.', state: 'approved', project, version, sourceUrl,
  sourceDigest: hashText('candidate'), publishedAt: '2026-06-03T20:00:00Z',
  reviewedSource: { claimId: 'C-123', registeredClaimUrl: sourceUrl, excerpt, sha256: hashText(excerpt),
    claimSourceReview: { hash: hashText('independent claim review'), reviewedAt: '2026-06-04T01:00:00Z' } } };
const copy = { title: '任务恢复后，怎样把同一次运行的记录对起来？', intro: '这次更新涉及云端任务恢复后的追踪记录，也涉及工具重放时的名称。',
  sections: [{ claimId: fact.claimId, heading: '一次恢复，两处可核对的记录',
    body: '发行说明列出两项变动。运行恢复后会保留原来的追踪标识，重放工具调用时会还原原来的工具名。\n\n如果你维护会中断再继续的任务，可以在测试环境记录恢复前后的标识与工具名，逐项核对。',
    points: ['Preserve the trace identifier across a resumed run.', 'Restore the original tool name on replay.'] }] };
const make = (facts = [fact], notes = copy) => buildNewsBrief({ objective, facts, now, copy: notes });

test('a dated illustrated article binds each section and chart count to the exact signed source excerpt', () => {
  const brief = make();
  assert.equal(brief.schema, 'pengmanager.news-brief/v1');
  assert.equal(brief.title, copy.title);
  assert.ok(isNewsBrief(brief));
  assert.ok(!isNewsBrief({...brief,title:'这是另外一篇稿件'}));
  assert.equal(brief.sections[0].body, copy.sections[0].body);
  assert.equal(brief.sections[0].sourceUrl, sourceUrl);
  assert.equal(brief.figure.entries[0].value, 2);
  assert.equal(brief.sources[0].claimId, fact.claimId);
  assert.equal(brief.sources[0].claimText, fact.text);
  assert.ok(isNewsBrief(make([{...fact,text:undefined}])));
  assert.equal(make([{...fact,text:'  '}]),null);
  assert.equal(make([{...fact,text:'a'.repeat(1350)}]).sources[0].claimText.length,1200);
  assert.equal(brief.sources[0].reviewHash, fact.reviewedSource.claimSourceReview.hash);
  const {digest, ...article} = brief;
  assert.equal(digest, hashObject(article));
});

test('tampered, stale, future, irrelevant or unrelated source and unsupported model output cannot become an article', () => {
  const expired = new Date(now - 8 * 86400000).toISOString();
  for (const patch of [{state:'draft'}, {sourceDigest:null}, {publishedAt:expired}, {publishedAt:new Date(now+1000).toISOString()},
    {sourceUrl:'https://other.example.org'}, {version:'other'}, {project:'other/agent-sdk'},
    {reviewedSource:{...fact.reviewedSource,excerpt:'new bytes'}},
    {reviewedSource:{...fact.reviewedSource,claimId:'C-456'}},
    {reviewedSource:{...fact.reviewedSource,claimSourceReview:{hash:null}}}]) {
    assert.equal(make([{...fact,...patch}]), null);
  }
  for (const section of [{...copy.sections[0],points:['Invented benchmark']},{...copy.sections[0],claimId:'C-456'},
    {...copy.sections[0],body:'x'},{...copy.sections[0],points:[copy.sections[0].points[0],copy.sections[0].points[0]]}]) {
    assert.equal(make([fact],{...copy,sections:[section]}),null);
  }
  assert.equal(make([],copy),null);
  assert.equal(make([fact],null),null);
  assert.equal(make([fact,fact],copy),null);
});

test('editorial request uses the configured native model with only bounded public source evidence', async () => {
  let request;
  const model = {completeTask: async value => {request = value;return {value:copy};}};
  const result = await requestNewsNotes(model,{objective,facts:[fact]});
  assert.equal(result.value.title,copy.title);
  assert.equal(request.scene,'content.section');
  const sent = JSON.parse(request.messages[1].content);
  assert.equal(sent.sources[0].claimId,fact.claimId);
  assert.equal(sent.sources[0].excerpt,excerpt);
  assert.ok(!request.messages[1].content.includes(fact.sourceDigest));
});


test('public copy applies the site naming rule without changing quoted source bytes or source identity', () => {
  const exact = 'OpenAI  trace ０１ is restored on replay.';
  const project = 'openai/agent-sdk', sourceUrl = 'https://github.com/openai/agent-sdk/releases/tag/agent%3D%3D2.4.1';
  const authored = { ...copy, title:'OpenAI 发布追踪恢复更新', intro:'OpenAI 的任务恢复后可以继续使用之前的追踪记录。', sections:[
    { ...copy.sections[0], heading:'OpenAI 追踪恢复', body:'OpenAI 的本次发行保留追踪标识。维护者可以在测试环境内保存恢复前后的追踪标识，比较断线后的重放结果。',
      points:[exact] } ] };
  const source = {...fact,project,sourceUrl,reviewedSource:{...fact.reviewedSource,registeredClaimUrl:sourceUrl,excerpt:exact,sha256:hashText(exact)}};
  const brief = make([source],authored);
  assert.ok(isNewsBrief(brief));
  for (const field of [brief.title,brief.intro,brief.sections[0].heading,brief.sections[0].body,brief.figure.alt,brief.figure.entries[0].label]) {
    assert.match(field,/大模型服务商/u);
  }
  assert.equal(brief.sources[0].label,project+' · '+version);
  assert.equal(brief.sources[0].url,sourceUrl);
  assert.equal(brief.sections[0].sourceUrl,sourceUrl);
  assert.deepEqual(brief.sections[0].evidence,[exact]);
  assert.equal(websiteEditionFor(brief),brief);
  const normalizedOnly = {...authored, sections:[{...authored.sections[0],points:[exact.normalize('NFKC').replaceAll('  ',' ')]}]};
  assert.equal(make([source],normalizedOnly),null);
});
