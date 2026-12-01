import test from 'node:test';
import assert from 'node:assert/strict';
import { json } from '../src/bot/core-store.mjs';
import { hashObject, hashText } from '../src/domain/hash.mjs';
import { buildNewsBrief, completePublicNewsQuotes, isNewsBrief, publicNewsEditorialIssues, requestNewsCopyReview, requestNewsNotes, websiteEditionFor } from '../src/bot/news-brief.mjs';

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
  await requestNewsNotes(model, { objective, facts:[fact], legacyReaderReview:true });
  await requestNewsCopyReview(model, { objective, brief, legacyReaderReview:true,
    facts:[{ ...fact, releaseBody:excerpt, releaseBodyHash:hashText(excerpt) }] });
  assert.deepEqual(requests, [
    ['content.section', 'a3ea97a85a9c1e0ce42cab7d1af4d8846901d12aa1b821290b6217efa9c2699b'],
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
