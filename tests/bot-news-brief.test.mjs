import test from 'node:test';
import assert from 'node:assert/strict';
import { json } from '../src/bot/core-store.mjs';
import { hashObject, hashText } from '../src/domain/hash.mjs';
import { applyPublicNewsQuoteChoice, buildNewsBrief, completePublicNewsQuotes, isNewsBrief, prepareNewsReaderVerdict, publicNewsEditorialIssues, publicNewsQuoteOptions,
  publicNewsReaderReviewIssues, publicNewsSelectedQuoteFacts, readNewsWriterSources, requestNewsCopyReview, requestNewsNotes,
  websiteEditionFor } from '../src/bot/news-brief.mjs';
import { releaseCandidate } from '../src/bot/news-sources.mjs';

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

const readerGuide = { audience: '接手断点任务的运行维护同事', problem: '怎样核对恢复前后是同一次运行？',
  steps: [{ instruction: '中断之前保留该次运行的追踪标识。', evidenceIndex: 0 },
    { instruction: '恢复任务后记录当前的追踪标识。', evidenceIndex: 0 }],
  verification: '两次追踪标识应一致，缺值时检查恢复记录是否对应本次运行。' };

test('public gate catches a generic name fused to a repository suffix and keeps the official citation bytes', () => {
  const project = 'openai/openai-agents-python', version = 'v0.26.1';
  const url = 'https://github.com/' + project + '/releases/tag/' + version;
  const originalQuote = 'Replay Chat Completions handoffs with null reasoning content';
  const note = '- ' + originalQuote;
  const source = { ...fact, project, version, sourceUrl: url, reviewedSource: {
    ...fact.reviewedSource, registeredClaimUrl: url, excerpt: note, sha256: hashText(note),
  } };
  const draft = { ...copy, sections: [{ ...copy.sections[0], points: [originalQuote] }], readerGuide: {
    ...readerGuide, steps: [{ instruction: '在测试环境确认 OpenAI-agents-python 为 0.26.1。', evidenceIndex: 0 }, readerGuide.steps[1]],
  } };
  const awkward = make([source], draft);
  assert.match(awkward.readerGuide.steps[0].instruction, /大模型服务商-agents-python/u);
  assert.ok(isNewsBrief(awkward), 'a previous signed edition can still be read by digest');
  assert.deepEqual(publicNewsEditorialIssues(awkward), ['PUBLIC_NEWS_MANGLED_PRODUCT_REFERENCE']);
  const corrected = make([source], { ...draft, readerGuide: { ...draft.readerGuide, steps: [
    { instruction: '查看测试环境的依赖清单，记录这套 Python 智能体开发工具包实际安装的版本。', evidenceIndex: 0 },
    readerGuide.steps[1],
  ] } });
  assert.deepEqual(publicNewsEditorialIssues(corrected), []);
  assert.equal(corrected.sources[0].url, url);
  assert.equal(corrected.sources[0].label, project + ' · ' + version);
  assert.deepEqual(corrected.sections[0].evidence, [originalQuote]);
});

test('writer and independent copy review receive the same public evidence and local verification boundaries', async () => {
  const requests = [];
  const model = { completeTask(request) { requests.push(request); } };
  const brief = make([fact], { ...copy, readerGuide });
  await requestNewsNotes(model, { objective, facts: [fact] });
  await requestNewsCopyReview(model, { objective, brief,
    facts: [{ ...fact, releaseBody: excerpt, releaseBodyHash: hashText(excerpt) }] });
  assert.deepEqual(requests.map(request => request.scene), ['content.section', 'content.repair.copyedit']);
  for (const request of requests) {
    const system = request.messages[0].content;
    assert.match(system, /发行说明未列出某项变化[\s\S]+不能从未提及推断功能未改/u);
    assert.match(system, /先核对实际运行环境中的版本，再向官方发行与适用条件对照/u);
    assert.match(system, /严格小于不能写成小于等于/u);
    assert.match(system, /准确的中文用途名称[\s\S]+完整仓库身份通过已核验的来源链接和原引语展示/u);
    assert.match(system, /只有实际用途相符才可称为“这套 Python 智能体开发工具包”/u);
    assert.match(system, /有助于验证来源所述变化时才写示例。正文示例和操作卡各步须对应官方证据/u);
    assert.match(system, /请维护者在适用版本的测试环境直接核验，缺少可观察记录时标待核实。下游处置规则须有明确来源/u);
    assert.match(system, /同仓且发布说明已引用的已合并 PR/u);
    assert.match(system, /标题、导语和操作卡只解决这个决定/u);
  }
  assert.doesNotMatch(requests[0].messages[0].content, /readerReview/u);
  assert.match(requests[1].messages[0].content, /readerReview:\{situation,decision,prerequisites,prerequisiteEvidence/u);
  assert.match(requests[1].messages[0].content, /可观察结果能否直接回答标题和导语的问题/u);
  assert.match(requests[1].messages[0].content, /权限、设备或配置是否已写明，并得到相应官方材料支持/u);
  const [draftInput, reviewInput] = requests.map(request => JSON.parse(request.messages[1].content));
  assert.deepEqual(draftInput.sources, [{ claimId: fact.claimId, project, version, publishedAt: fact.publishedAt, excerpt }]);
  assert.deepEqual(reviewInput.sources, [{ claimId: fact.claimId, project, version, publishedAt: fact.publishedAt,
    releaseBody: excerpt, heading: copy.sections[0].heading, body: copy.sections[0].body, points: copy.sections[0].points }]);
});

test('restored pre-upgrade public writing and copy review preserve the original request message bytes', async () => {
  const requests = [];
  const model = { completeTask(request) { requests.push([request.scene, hashText(JSON.stringify(request.messages))]); } };
  const brief = make([fact], { ...copy, readerGuide });
  await requestNewsNotes(model, { objective, facts:[fact] });
  await requestNewsNotes(model, { objective, facts:[fact], legacyReaderReview:true });
  await requestNewsNotes(model, { objective, facts:[fact], privateSourceScope:{ mandateId:'mandate-ref', taskId:'task-ref' } });
  await requestNewsCopyReview(model, { objective, brief, legacyReaderReview:true,
    facts:[{ ...fact, releaseBody:excerpt, releaseBodyHash:hashText(excerpt) }] });
  assert.deepEqual(requests, [
    ['content.section', '3cf90f59f80d1ec761cfa5c2d868832dad787feaee2f72a959c66d99aa896fe5'],
    ['content.section', 'a3ea97a85a9c1e0ce42cab7d1af4d8846901d12aa1b821290b6217efa9c2699b'],
    ['content.section', 'b0231f5dde8c2ec5c779121e0c03d4b12420f149663f004419c2175b93e1b7a5'],
    ['content.repair.copyedit', '88d8406d3112ca9a7d8abacf77bd89e9e3fee045f880e0c601864a8048fd6f2e'],
  ]);
});

test('current copyedit uses the same message bytes before and after the draft checkpoint', async () => {
  const requests = [];
  const model = { completeTask(request) { requests.push(JSON.stringify(request.messages)); } };
  const facts = [{ ...fact, releaseBody:excerpt, releaseBodyHash:hashText(excerpt) }];
  const brief = make([fact], { ...copy, readerGuide });
  const checkpointed = JSON.parse(json(brief));
  await requestNewsCopyReview(model, { objective, brief, facts });
  await requestNewsCopyReview(model, { objective, brief:checkpointed, facts });
  assert.equal(requests[0], requests[1]);
});

test('new reader-evidence copyedit asks for flat verdict first and preserves the original recovery wire', async () => {
  const quote = 'Preserve the trace identifier across a resumed run.';
  const selected = publicNewsSelectedQuoteFacts([{ ...fact, releaseBody:excerpt, releaseBodyHash:hashText(excerpt) }], [quote]);
  const brief = make(selected, { ...copy, readerGuide, sections:[{ ...copy.sections[0], points:[quote] }] });
  const requests = [];
  const model = { completeTask(request) { requests.push(request); } };
  const input = { objective, brief, facts:selected, readerEvidenceRepair:true, ownerPrerequisiteRecovery:true };
  await requestNewsCopyReview(model, input);
  await requestNewsCopyReview(model, { ...input, readerEvidenceVersion:1 });
  await requestNewsCopyReview(model, { ...input, readerEvidenceVersion:2 });
  assert.deepEqual(requests[1], requests[0]);
  assert.match(requests[2].messages[0].content, /Return only JSON \{readerReview:\{situation,decision,prerequisites,/u);
  assert.match(requests[2].messages[0].content, /不要在 prerequisites 下嵌套产品或读者条件/u);
  assert.deepEqual(requests[2].messages[1], requests[0].messages[1]);
});

test('reader verdict reuses pinned release evidence, preserves provider usage, and fails closed on malformed choices', async () => {
  const quote = 'Preserve the trace identifier across a resumed run.';
  const selected = publicNewsSelectedQuoteFacts([{ ...fact, releaseBody:excerpt, releaseBodyHash:hashText(excerpt) }], [quote]);
  const brief = make(selected, { ...copy, readerGuide, sections:[{ ...copy.sections[0], points:[quote] }] });
  const receipt = { sha256:hashText('provider receipt') };
  const wireSha256 = hashText('verdict wire');
  const valid = { situation:'pass', decision:'pass', prerequisites:'pass', prerequisiteEvidenceChoices:[1] };
  const input = { objective, brief, facts:selected };
  const responses = [valid, { ...valid, prerequisites:{ product:'pass' } }, { ...valid, prerequisiteEvidenceChoices:[2] },
    { ...valid, prerequisiteEvidenceChoices:[1, 1] }, { ...valid, prerequisiteEvidenceChoices:[] },
    { ...valid, revision:'unrequested copy' }, { ...valid, prerequisites:'unknown', prerequisiteEvidenceChoices:[] }];
  const signal = new AbortController().signal;
  for (const [index, response] of responses.entries()) {
    const prepared = await prepareNewsReaderVerdict({ chatEndpoint:'https://example.invalid/chat', prepareTask(request) {
      assert.equal(request.scene, 'content.repair.copyedit');
      assert.match(request.messages[0].content, /只独立判定给出的公开稿件，不改写正文/u);
      const sent = JSON.parse(request.messages[1].content);
      assert.equal(sent.title, brief.title);
      assert.deepEqual(sent.readerGuide, readerGuide);
      assert.deepEqual(sent.evidenceOptions, [{ id:1, evidenceIndex:0, project, version, publishedAt:fact.publishedAt, quote }]);
      assert.doesNotMatch(request.messages[1].content, /Restore the original tool name/u);
      return { wireSha256, execute(options) {
        assert.equal(options.signal, signal);
        return { value:response, usageReceipt:receipt };
      } };
    } }, input);
    assert.equal(prepared.endpoint, 'https://example.invalid/chat');
    assert.equal(prepared.wireSha256, wireSha256);
    const result = await prepared.execute({ signal });
    assert.equal(result.usageReceipt, receipt);
    if (index === 0) assert.deepEqual(result.value, { situation:'pass', decision:'pass', prerequisites:'pass',
      prerequisiteEvidence:[{ evidenceIndex:0, quote }] });
    assert.deepEqual(publicNewsReaderReviewIssues(result.value, selected),
      index === 0 ? [] : index === responses.length - 1 ? ['PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED'] : ['PUBLIC_NEWS_READER_REVIEW_MISSING']);
  }
  const model = { prepareTask:assert.fail };
  await assert.rejects(prepareNewsReaderVerdict(model, { ...input,
    facts:[{ ...selected[0], readerReleaseBody:'Restore the original tool name on replay.' }] }), { code:'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
});

test('legacy brief remains verifiable, while a new signed article requires useful non-repeating copy and guide steps', () => {
  assert.ok(isNewsBrief(make()));
  assert.deepEqual(publicNewsEditorialIssues(make()), ['PUBLIC_NEWS_NEEDS_READER_GUIDE']);
  const complete = make([fact], { ...copy, readerGuide });
  assert.deepEqual(complete.readerGuide, readerGuide);
  assert.deepEqual(publicNewsEditorialIssues(complete), []);
  assert.equal(websiteEditionFor(complete), complete);
  const invalid = make([fact], { ...copy, readerGuide: { ...readerGuide, steps: [readerGuide.steps[0], readerGuide.steps[0]] },
    sections: [{ ...copy.sections[0], body: copy.intro + '\n\n' + copy.sections[0].body }] });
  assert.deepEqual(publicNewsEditorialIssues(invalid), ['PUBLIC_NEWS_DUPLICATE_GUIDE_ACTIONS', 'PUBLIC_NEWS_REPEATED_COPY']);
  assert.equal(make([fact], { ...copy, readerGuide: { ...readerGuide, steps: [
    { ...readerGuide.steps[0], evidenceIndex: 1 }, readerGuide.steps[1] ] } }).readerGuide, undefined);
});

test('LangGraph guidance requires the full executable command and binds only canonical supplemental references', async () => {
  const project = 'langchain-ai/langgraph', sourceUrl = 'https://github.com/' + project + '/releases/tag/' + encodeURIComponent(version);
  const context = { url: 'https://github.com/' + project + '/pull/9793', title: 'Release-linked detail',
    body: 'The command is langgraph deploy list --json. A missing URL is null.', mergedAt: fact.publishedAt };
  context.digest = hashText(context.title + '\n\n' + context.body);
  const source = { ...fact, project, sourceUrl, editorialContext: [context],
    reviewedSource: { ...fact.reviewedSource, registeredClaimUrl: sourceUrl } };
  const draft = { ...copy, readerGuide, sections: [{ ...copy.sections[0],
    body: '先在已授权的客户端执行 deploy list --json 并找到部署记录，再到交接表中核对网址。' }] };
  const bad = make([source], draft);
  assert.deepEqual(publicNewsEditorialIssues(bad), ['PUBLIC_NEWS_INCOMPLETE_LANGGRAPH_COMMAND']);
  const good = make([source], { ...draft, sections: [{ ...draft.sections[0],
    body: draft.sections[0].body.replace('deploy list', 'langgraph deploy list') }] });
  assert.deepEqual(publicNewsEditorialIssues(good), []);
  assert.deepEqual(good.supplementalSources, [{ sourceIndex: 0, url: context.url, excerptHash: context.digest }]);
  assert.ok(!JSON.stringify(good).includes(context.body));
  assert.equal(make([{ ...source, editorialContext: [{ ...context, url: context.url + '/pull/123' }] }], draft), null);
  let input;
  await requestNewsNotes({ completeTask(request) { input = JSON.parse(request.messages[1].content); } }, { objective, facts: [source] });
  assert.deepEqual(input.sources[0].editorialContext, [context]);
});

function completeQuotes(body, points, approvedExcerpt = body) {
  const source = { ...fact, releaseBody:body, releaseBodyHash:hashText(body),
    reviewedSource:{ ...fact.reviewedSource, excerpt:approvedExcerpt, sha256:hashText(approvedExcerpt) } };
  const draft = make([source], { ...copy, sections:[{ ...copy.sections[0], points }] });
  assert.ok(draft);
  return { draft, completed:completePublicNewsQuotes(draft, [source]) };
}

test('public quotes retain the complete official condition, exception, and bound before copy review', () => {
  const full = [
    'Before starting the worker, disable local launch to prevent subprocess creation.',
    'Show the approval label after disabling the option from an individual permission setting.',
    'Show why settings fail without exposing internal request details.',
  ];
  const pointList = ['prevent subprocess creation', 'Show the approval label', 'Show why settings fail'];
  const pull = 'https://github.com/' + project + '/pull/42';
  const body = `# Changes\n- ${full[0]}\n- ${full[1]} ([#42](${pull})).\n- ${full[2]} by @author in ${pull}` +
    `\n### Git log since previous tag\n- [\`abcdef0\`](https://github.com/${project}/commit/abcdef0) ${pointList[0]}`;
  const { draft, completed } = completeQuotes(body, pointList);
  assert.ok(isNewsBrief(completed));
  assert.notEqual(completed.digest, draft.digest);
  assert.deepEqual(completed.sections[0].evidence, full);
  assert.deepEqual(completed.sources, draft.sources);
  assert.deepEqual(completed.figure, draft.figure);
  assert.deepEqual(draft.sections[0].evidence, pointList);
  assert.equal(completePublicNewsQuotes(completed, [{ ...fact, releaseBody:body, releaseBodyHash:hashText(body),
    reviewedSource:{ ...fact.reviewedSource, excerpt:body, sha256:hashText(body) } }]).digest, completed.digest);
});

test('a simple soft-wrapped official condition preserves its original line break', () => {
  const quote = 'Show the confirmation when the reviewer finishes\n  and only if a matching receipt exists.';
  const { completed } = completeQuotes('- ' + quote + '\n- Keep the initial state on all other requests.', ['Show the confirmation']);
  assert.deepEqual(completed.sections[0].evidence, [quote]);
});

test('public quotes strip a terminal same-repository change reference and matching canonical commit citation', () => {
  const repoUrl = 'https://github.com/' + project;
  const commit = '6a088afb1efe40e371646006407641e80ae3bd8d';
  const opening = 'Replay Chat Completions handoffs';
  const full = opening + '  with `null` reasoning content only when the input filter clears it.';
  for (const [path, label] of [['issues', commit.slice(0, 7)], ['pull', commit]]) {
    const suffix = `([#6254](${repoUrl}/${path}/6254)) ([${label}](${repoUrl}/commit/${commit}))`;
    const { completed } = completeQuotes(`- ${full} ${suffix}`, [opening]);
    assert.deepEqual(completed.sections[0].evidence, [full], path);
    assert.equal(completeQuotes(`${full} ${suffix}`, [opening]).completed, null, 'citations in prose are retained');
  }
});

test('a sole terminal commit citation is attribution only for a matching full commit in the same repository', () => {
  const point = 'Preserve the approval state on resumed calls.';
  const commit = 'f59a0893ecd23ce31efae9f258510031e7fea94d';
  const repoUrl = 'https://github.com/' + project;
  const link = `([f59a089](${repoUrl}/commit/${commit}))`;
  assert.deepEqual(completeQuotes(`- ${point} ${link}`, [point]).completed.sections[0].evidence, [point]);
  assert.equal(completeQuotes(`${point} ${link}`, [point]).completed, null);
  for (const suffix of [
    link.replace(repoUrl, 'https://github.com/other/agent-sdk'),
    link.replace('[f59a089]', '[f59a088]'),
    link.replace(commit, commit.slice(0, 7)),
    link + ' only for matching requests.',
  ]) assert.equal(completeQuotes(`- ${point} ${suffix}`, [point]).completed, null, suffix);
});

test('malformed, shared, or substantive links remain ineligible for public quotes', () => {
  const repoUrl = 'https://github.com/' + project;
  const otherRepo = 'https://github.com/other/agent-sdk';
  const commit = '6a088afb1efe40e371646006407641e80ae3bd8d';
  const point = 'Replay Chat Completions handoffs';
  const reference = `([#6254](${repoUrl}/issues/6254))`;
  const revision = `([6a088af](${repoUrl}/commit/${commit}))`;
  for (const suffix of [
    reference,
    `${reference} ${revision} only in the original deployment.`,
    `${reference.replace('#6254', '#6255')} ${revision}`,
    `${reference.replace('#6254', 'configuration #6254')} ${revision}`,
    `${reference.replace(repoUrl, otherRepo)} ${revision}`,
    `${reference} ${revision.replace(repoUrl, otherRepo)}`,
    `${reference} ${revision.replace('[6a088af]', '[6a088aa]')}`,
    `${reference} ${revision.replace(commit, commit.slice(0, 7))}`,
    `${reference} ${revision.replace(commit, commit + '?plain=1')}`,
    `([#6255](${repoUrl}/pull/6254))`,
    `only with [this setting](${repoUrl}/blob/main/README.md) ${reference} ${revision}`,
  ]) {
    assert.equal(completeQuotes(`- ${point} ${suffix}`, [point]).completed, null, suffix);
  }
});

test('ambiguous, truncated, oversized, linked, or nested official notes cannot become flattened public quotes', () => {
  const same = 'Show the confirmation';
  for (const [body, points, excerpt] of [
    ['- ' + same + ' after upload.\n- ' + same + ' before retry.', [same]],
    ['- ' + same + ' and preserve a specific condition.', [same], '- ' + same],
    ['- ' + same + ' and ' + 'x'.repeat(250), [same]],
    ['- ' + same + ' only after [review](https://example.org).', [same]],
    ['- ' + same + '\n  - Only when the reviewer has signed.', [same]],
    ['- ' + same + ' only after approval.', [same, 'only after approval']],
    ['```text\n' + same + ' after approval.\n```', [same]],
  ]) {
    assert.equal(completeQuotes(body, points, excerpt).completed, null);
  }
});

test('initial public author recovery only reconciles unique inline-code punctuation to the literal source', () => {
  const items = ['Add billable units to the usage view only when spend recording is enabled.',
    'Add the `gateway_budget` field only for an active user limit.'];
  const body = '# Changes\n' + items.map(item => '- ' + item).join('\n');
  const source = { ...fact, releaseBody:body, releaseBodyHash:hashText(body),
    reviewedSource:{ ...fact.reviewedSource, excerpt:body, sha256:hashText(body) } };
  const writerCopy = points => ({ ...copy, sections:[{ ...copy.sections[0], points }] });
  const build = (points, facts = [source]) => buildNewsBrief({ facts, now, copy:writerCopy(points), restorePublicQuoteDelimiters:true });
  const mismatched = ['Add `billable units` to the usage view', 'Add the gateway_budget field'];
  assert.equal(make([source], writerCopy(mismatched)), null, 'published and other callers retain strict literal quote behavior');
  const reconciled = build(mismatched);
  assert.deepEqual(reconciled.sections[0].evidence, items);
  assert.equal(completePublicNewsQuotes(reconciled, [source]).digest, reconciled.digest);
  for (const point of ['Add `invoiced units` to the usage view', 'Add `Billable units` to the usage view',
    'Add `billable  units` to the usage view', 'Add `billable units` to the usage-view', 'Add `billable units to the usage view']) {
    assert.equal(build([point]), null);
  }
  const ambiguous = body + '\n- Add billable units to the usage view when metering is imported.';
  assert.equal(build([mismatched[0]], [{ ...source, reviewedSource:{ ...source.reviewedSource,
    excerpt:ambiguous, sha256:hashText(ambiguous) } }]), null);
});

const ollamaProject = 'ollama/ollama';
const ollamaUrl = 'https://github.com/ollama/ollama/releases/tag/v0.40.19';
const ollamaQuote = 'inkling2: faster short histories, draft proposals and conv snapshots';
const ollamaTime = Date.parse('2026-12-01T20:25:00Z');

function ollamaRelease(body) {
  return { draft:false, prerelease:false, tag_name:'v0.40.19', published_at:'2026-11-26T17:52:02Z', html_url:ollamaUrl, body };
}

function ollamaFact(release) {
  const candidate = releaseCandidate(ollamaProject, release, ollamaTime);
  return { ...candidate, claimId:fact.claimId, sourceDigest:fact.sourceDigest, state:'approved',
    reviewedSource:{ ...fact.reviewedSource, registeredClaimUrl:ollamaUrl,
      excerpt:candidate.sourceExcerpt, sha256:hashText(candidate.sourceExcerpt) } };
}

test('Ollama public writer selects an official item by index and preserves its exact bytes even when prose paraphrases it', async () => {
  const release = ollamaRelease(`## What's Changed\n* Bump llama-server\n* ${ollamaQuote} by @dhiltgen in https://github.com/ollama/ollama/pull/19881`);
  const context = { url:'https://github.com/ollama/ollama/pull/19881', title:'Change details',
    body:'Review the existing runtime and its prerequisites before selecting an evaluation task.', mergedAt:'2026-11-25T17:00:00Z' };
  context.digest = hashText(context.title + '\n\n' + context.body);
  const source = { ...ollamaFact(release), editorialContext:[context] };
  const [verified] = await readNewsWriterSources({ facts:[source], now:ollamaTime, async fetchImpl(url, options) {
    assert.equal(url, 'https://api.github.com/repos/ollama/ollama/releases/tags/v0.40.19');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    return Response.json(release);
  } });
  const quoteOptions = publicNewsQuoteOptions([verified]);
  assert.deepEqual(quoteOptions, [{ claimId:source.claimId, quotes:[ollamaQuote] }]);
  assert.equal(verified.releaseBodyHash, hashText(release.body));
  assert.equal(verified.reviewedSource.sha256, source.reviewedSource.sha256);

  const { points, ...section } = copy.sections[0];
  const writerChoice = { ...copy, readerGuide, sections:[{ ...section, pointChoice:1 }] };
  const nonverbatim = { ...writerChoice, sections:[{ ...section, points:[ollamaQuote.replace('histories', 'history')] }] };
  assert.equal(buildNewsBrief({ facts:[source], now:ollamaTime, copy:nonverbatim, restorePublicQuoteDelimiters:true }), null);
  const response = await requestNewsNotes({ completeTask(request) {
    assert.match(request.messages[0].content, /pointChoice:integer/u);
    assert.match(request.messages[0].content, /从 1 开始的整数/u);
    assert.match(request.messages[0].content, /权限、可见记录和测试环境明确写为待确认条件/u);
    assert.match(request.messages[0].content, /editorialContext 仅用于核对该变化的条件/u);
    assert.deepEqual(JSON.parse(request.messages[1].content), { objective, sources:[{
      claimId:source.claimId, project:ollamaProject, version:'v0.40.19', publishedAt:source.publishedAt,
      quotes:[{ id:1, text:ollamaQuote, editorialContext:[context] }],
    }] });
    return { value:writerChoice };
  } }, { objective, facts:[verified], quoteOptions });
  const canonical = applyPublicNewsQuoteChoice(response.value, quoteOptions);
  assert.deepEqual(canonical.sections, [{ ...section, points:[ollamaQuote] }]);
  assert.equal(writerChoice.sections[0].pointChoice, 1);
  const brief = buildNewsBrief({ facts:[source], now:ollamaTime, copy:canonical });
  assert.deepEqual(brief.sections[0].evidence, [ollamaQuote]);
  assert.equal(completePublicNewsQuotes(brief, [verified]).digest, brief.digest);
});

test('public writer choices exclude unreviewed, ambiguous, linked, nested and non-prose notes and cap usable options', () => {
  const available = Array.from({ length:14 }, (_, i) => `Acknowledge trace event ${String(i).padStart(2, '0')} after saving its record.`);
  const duplicates = 'Record the audit result once.';
  const body = '# Source heading\n\nSecondary title\n---------------\n\nTitle with equals\n=========\n\n' +
    '    indented_code_is_not_a_release_item()\n\n```text\nRun the fenced code only after a check.\n```\n\n' +
    '> Quoted background instead of a change.\n\n- [Read the source](relative/page)\n- [Reference][guide]\n' +
    '- Only send one response when there is a retry.\n  - Requires additional configuration.\n\n' +
    '| Release notes | Expected records |\n| --- | --- |\n| Table cells should not be cited | Metadata |\n\n' +
    'Release candidate | Metadata\n--- | ---\nSummary | Column data\n\n- chore: reorder the release readme\n' +
    `- ${duplicates}\n- ${duplicates}\n\n` + available.map(quote => '- ' + quote).join('\n') + '\n\nAn unsigned detail must not be offered.';
  const approved = body.slice(0, body.lastIndexOf('\n\n'));
  const source = { ...fact, releaseBody:body, releaseBodyHash:hashText(body),
    reviewedSource:{ ...fact.reviewedSource, excerpt:approved, sha256:hashText(approved) } };
  assert.deepEqual(publicNewsQuoteOptions([source]), [{ claimId:source.claimId, quotes:available.slice(0, 12) }]);
  assert.equal(publicNewsQuoteOptions([source, source]), null);
  assert.equal(publicNewsQuoteOptions([{ ...source, releaseBodyHash:hashText('another release') }]), null);
  assert.equal(publicNewsQuoteOptions([{ ...source, privateSourceScope:{ mandateId:'private' } }]), null);
  assert.equal(publicNewsQuoteOptions([{ ...source, releaseBody:'\n# Only a heading', releaseBodyHash:hashText('\n# Only a heading') }]), null);
});

test('writer readback rejects stale or private facts, changed sources and sensitive release data before any writing', async () => {
  const body = `- ${ollamaQuote}\n\n` + 'x'.repeat(5000);
  const release = ollamaRelease(body);
  const source = ollamaFact(release);
  const fetchImpl = async () => Response.json(release);
  const until = Date.parse(source.publishedAt) + 7 * 86400000;
  assert.equal((await readNewsWriterSources({ facts:[source], now:until, fetchImpl }))[0].claimId, source.claimId);
  await assert.rejects(readNewsWriterSources({ facts:[source], now:until + 1, fetchImpl:assert.fail }),
    { code:'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
  await assert.rejects(readNewsWriterSources({ facts:[{ ...source, privateSourceScope:{} }], now:ollamaTime, fetchImpl:assert.fail }),
    { code:'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
  await assert.rejects(readNewsWriterSources({ facts:[source], now:ollamaTime,
    fetchImpl:async () => Response.json({ ...release, body:body.replace('draft proposals', 'edits') }) }),
  { code:'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
  await assert.rejects(readNewsWriterSources({ facts:[source], now:ollamaTime,
    fetchImpl:async () => Response.json({ ...release, body:body + '\nRelease contact: editorial@example.test' }) }),
  { code:'NEWS_COPY_REVIEW_SOURCE_SENSITIVE' });
  await assert.rejects(readNewsWriterSources({ facts:[source], now:ollamaTime,
    fetchImpl:async () => new Response(null, { status:503 }) }), { code:'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE' });
});

test('canonical writer conversion accepts just one valid integer per original source, in order', () => {
  const sources = [{ claimId:fact.claimId, quotes:[ollamaQuote] },
    { claimId:'C-other', quotes:['Use the previously stored trace.', 'Keep the original tool name.'] }];
  const { points, ...section } = copy.sections[0];
  const first = { ...section, pointChoice:1 };
  const second = { ...section, claimId:'C-other', pointChoice:2 };
  const selected = sections => applyPublicNewsQuoteChoice({ ...copy, sections }, sources);
  assert.deepEqual(selected([first,second]).sections.map(row => row.points), [[ollamaQuote], [sources[1].quotes[1]]]);
  for (const bad of [undefined, 0, 2, 0.5, '1', [1], null]) assert.equal(selected([{ ...first, pointChoice:bad },second]), null);
  for (const sections of [[second,first], [first,first], [first], [first,second,second],
    [{ ...first, points:[ollamaQuote] },second], [{ ...first, evidenceIndex:0 },second]]) assert.equal(selected(sections), null);
  assert.equal(applyPublicNewsQuoteChoice({ ...copy, points:[ollamaQuote], sections:[first,second] }, sources), null);
  assert.equal(applyPublicNewsQuoteChoice({ ...copy, sections:[first,second] }, [sources[0],sources[0]]), null);
  const otherUrl = sourceUrl.replace('/example/agent-sdk/', '/example/other-sdk/');
  const otherFact = { ...fact, sourceUrl:otherUrl, project:'example/other-sdk', claimId:'C-other',
    reviewedSource:{ ...fact.reviewedSource, registeredClaimUrl:otherUrl, claimId:'C-other' } };
  const verified = [fact, otherFact].map((item, index) => {
    const body = sources[index].quotes.map(quote => '- ' + quote).join('\n');
    return { ...item, releaseBody:body, releaseBodyHash:hashText(body),
      reviewedSource:{ ...item.reviewedSource, excerpt:body, sha256:hashText(body) } };
  });
  requestNewsNotes({ completeTask(request) {
    assert.deepEqual(JSON.parse(request.messages[1].content).sources[1].quotes, [
      { id:1, text:sources[1].quotes[0] }, { id:2, text:sources[1].quotes[1] },
    ]);
  } }, { objective, facts:verified, quoteOptions:sources });
  assert.throws(() => requestNewsNotes({ completeTask:assert.fail }, { objective, facts:[fact],
    quoteOptions:[sources[1]] }), { code:'NEWS_EDITORIAL_SOURCE_QUOTE_CONTEXT_REQUIRED' });
});

test('one release cannot supply another selected item or its PR as prerequisite evidence', () => {
  const featureA = 'Preserve the trace identifier when a suspended worker resumes.';
  const featureB = 'Expose the decision label after an archived tool result is read.';
  const pull = number => 'https://github.com/' + project + '/pull/' + number;
  const context = (number, title, body) => ({ url:pull(number), title, body, mergedAt:'2026-06-03T18:00:00Z',
    digest:hashText(title + '\n\n' + body) });
  const contextA = context(41, 'Worker resume behavior', 'Use the dedicated trace collector before testing worker resume.');
  const contextB = context(42, 'Archived tool result behavior', 'Enable archived result reading before checking the decision label.');
  const releaseBody = `# Changes\n- ${featureA} by @maintainer in ${pull(41)}\n- ${featureB} (#42)`;
  const original = { ...fact, releaseBody, releaseBodyHash:hashText(releaseBody), editorialContext:[contextA, contextB],
    reviewedSource:{ ...fact.reviewedSource, excerpt:releaseBody, sha256:hashText(releaseBody) } };
  const options = publicNewsQuoteOptions([original]);
  assert.deepEqual(options, [{ claimId:fact.claimId, quotes:[featureA, featureB] }]);
  requestNewsNotes({ completeTask(request) {
    const [source] = JSON.parse(request.messages[1].content).sources;
    assert.equal(source.editorialContext, undefined);
    assert.deepEqual(source.quotes, [{ id:1, text:featureA, editorialContext:[contextA] },
      { id:2, text:featureB, editorialContext:[contextB] }]);
  } }, { objective, facts:[original], quoteOptions:options });

  const selected = publicNewsSelectedQuoteFacts([original], [featureA]);
  assert.deepEqual(selected, [{ ...original, editorialContext:[contextA], readerReleaseBody:featureA }]);
  assert.equal(publicNewsSelectedQuoteFacts([original], ['Preserve the trace identifier']), null);
  assert.equal(publicNewsSelectedQuoteFacts([original], []), null);
  assert.deepEqual(publicNewsSelectedQuoteFacts([{ ...original, editorialContext:[{ ...contextA, body:'Changed context body.' }, contextB] }],
    [featureA])[0].editorialContext, []);
  const scopedDraft = make(selected, { ...copy, readerGuide, sections:[{ ...copy.sections[0], points:[featureA] }] });
  assert.deepEqual(scopedDraft.supplementalSources, [{ sourceIndex:0, url:contextA.url, excerptHash:contextA.digest }]);
  requestNewsCopyReview({ completeTask(request) {
    const [source] = JSON.parse(request.messages[1].content).sources;
    assert.equal(source.releaseBody, featureA);
    assert.deepEqual(source.editorialContext, [contextA]);
    assert.deepEqual(source.points, [featureA]);
    assert.doesNotMatch(JSON.stringify(request), /archived result reading/u);
  } }, { objective, brief:scopedDraft, facts:[{ ...selected[0], editorialContext:[contextA, contextB] }] });
  assert.throws(() => requestNewsCopyReview({ completeTask:assert.fail }, { objective, brief:scopedDraft,
    facts:[{ ...selected[0], readerReleaseBody:featureB }] }), { code:'NEWS_COPY_REVIEW_SOURCE_CHANGED' });

  const review = quote => ({ situation:'pass', decision:'pass', prerequisites:'pass', prerequisiteEvidence:[{ evidenceIndex:0, quote }] });
  assert.deepEqual(publicNewsReaderReviewIssues(review(contextA.body), selected), []);
  assert.deepEqual(publicNewsReaderReviewIssues(review(contextB.body), [original]), [], 'legacy full-source evidence remains compatible');
  for (const quote of [featureB, contextB.body]) {
    assert.deepEqual(publicNewsReaderReviewIssues(review(quote), [{ ...selected[0], editorialContext:[contextA, contextB] }]),
      ['PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED']);
  }
  assert.deepEqual(publicNewsReaderReviewIssues(review(contextA.body), [{ ...selected[0], releaseBodyHash:hashText('different body') }]),
    ['PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED']);
});
