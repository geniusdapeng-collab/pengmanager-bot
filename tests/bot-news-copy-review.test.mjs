import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../src/domain/hash.mjs';
import { buildNewsBrief, publicNewsReaderReviewIssues, publicNewsSelectedQuoteFacts, readNewsCopyReviewSources, requestNewsCopyReview,
  websiteEditionFor } from '../src/bot/news-brief.mjs';
import { createNativeBotAdapter } from '../src/bot/operations-native.mjs';
import { createBotCore } from '../src/bot/core.mjs';
import { createBotOperations, runBotStep } from '../src/bot/operations.mjs';
import { releaseCandidate } from '../src/bot/news-sources.mjs';
import { identifySourceCandidate } from '../src/bot/sources.mjs';

const now = Date.parse('2026-06-04T03:00:00Z');
const published = '2026-06-04T01:00:00Z';
const point = 'Add two events to the stream union and keep the parent agent’s authority for delegates.';
const qualification = 'An exhaustive match on the old union stops type-checking. A directory outside the parent agent’s working directory has no authority by default.';
const body = point + '\r\n' + 'Additional public notes. '.repeat(500) + '\r\n' + qualification;
const corrected = { title: '新增流事件后，旧的穷尽匹配需要更新', intro: '本期选取事件类型与目录权限两项变更，两者的影响条件各不相同。',
  heading: '原有穷尽匹配需要覆盖新增事件', body: '新增事件扩大了类型联合。只覆盖旧成员的穷尽匹配将无法通过静态类型检查。委派目录如果超出父代理的工作目录，默认没有权限。' };

function issue({ project = 'pydantic/pydantic-ai', tag = 'v1.2.3', legacy = false } = {}) {
  const sourceUrl = 'https://github.com/' + project + '/releases/tag/' + encodeURIComponent(tag);
  const release = { html_url: sourceUrl, tag_name: tag, published_at: published, draft: false, prerelease: false, body };
  const candidate = releaseCandidate(project, release, now);
  const { id: claimId, sourceDigest } = identifySourceCandidate(candidate);
  const fact = { ...candidate, claimId, sourceDigest, state: 'approved', reviewedSource: { claimId,
    registeredClaimUrl: sourceUrl, excerpt: candidate.sourceExcerpt, sha256: hashText(candidate.sourceExcerpt),
    claimSourceReview: { hash: hashText('reviewed release') } } };
  const copy = { title: '新增两个流事件并调整目录权限', intro: '本版本的重点集中在类型检查与父目录权限两个方面。',
    sections: [{ claimId, heading: '新增流事件后停止类型检查', body: '新版本扩展了流事件联合类型，既有的穷尽匹配会停止类型检查。父目录之外的代理定义默认没有权限。',
      points: [point] }] };
  const brief = buildNewsBrief({ facts: [legacy ? { ...fact, text: undefined } : fact], now, copy });
  return { fact, release, brief, copy };
}

test('same native model reviews a legacy draft against the complete exact release and returns its original provider receipt', async () => {
  const { fact, release, brief, copy } = issue({ legacy: true });
  assert.equal(brief.sources[0].claimText, undefined);
  assert.ok(!fact.reviewedSource.excerpt.includes(qualification));
  let called = 0;
  const expected = { value: { title: corrected.title, intro: corrected.intro, sections: [
    { claimId: fact.claimId, heading: corrected.heading, body: corrected.body, points: [point] }] },
    usage: { prompt_tokens: 721, completion_tokens: 134 }, requestId: 'original-provider-id' };
  const model = { completeTask(request) {
    called++;
    assert.equal(request.scene, 'content.repair.copyedit');
    const [system, user] = request.messages;
    for (const term of ['stops type-checking', 'parent directory', '整个版本', '建议']) assert.ok(system.content.includes(term));
    assert.doesNotMatch(system.content, /逐项对照 objective/u);
    const input = JSON.parse(user.content);
    assert.deepEqual(input, { objective: '写一篇更新简报', title: copy.title, intro: copy.intro, editorialNotes: ['复核影响范围'],
      sources: [{ claimId: fact.claimId, project: fact.project, version: fact.version, publishedAt: fact.publishedAt,
        releaseBody: release.body.replaceAll('\r\n', '\n'), heading: copy.sections[0].heading, body: copy.sections[0].body, points: [point] }] });
    assert.ok(input.sources[0].releaseBody.endsWith(qualification));
    return expected;
  } };
  const native = createNativeBotAdapter({ app: { contentDirector: { model: { deepSeek: model } }, store: {},
    editorial: { publicOrigin: 'https://review.test' } }, mode: 'fixture' });
  const facts = await native.readNewsCopyReviewSources({ brief, facts: [fact], fetchImpl: async (url, opts) => {
    assert.equal(url, 'https://api.github.com/repos/pydantic/pydantic-ai/releases/tags/v1.2.3');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.headers.Authorization, undefined);
    return Response.json(release);
  } });
  assert.equal(facts[0].releaseBodyHash, hashText(release.body.replaceAll('\r\n', '\n')));
  const result = await native.reviewNewsNotes({ objective: '写一篇更新简报', brief, facts, editorialNotes: ['复核影响范围'] });
  assert.equal(result, expected);
  assert.equal(called, 1);
  const updated = buildNewsBrief({ facts: [{...fact, text: undefined}], now, copy: result.value });
  assert.equal(updated.sections[0].body, corrected.body);
  assert.deepEqual(updated.sources, brief.sources);
  assert.deepEqual(updated.figure, brief.figure);
  assert.deepEqual(updated.sections[0].evidence, brief.sections[0].evidence);
});

test('source readback rejects changed releases or incomplete responses before the paid request', async () => {
  const { fact, release, brief } = issue();
  const read = fetchImpl => readNewsCopyReviewSources({ brief, facts: [fact], fetchImpl });
  for (const patch of [{ tag_name: 'other' }, { draft: true }, { prerelease: true }, { html_url: 'https://elsewhere.example/' },
    { published_at: new Date(now).toISOString() }, { body: 'Changed before the frozen excerpt.' + body }]) {
    await assert.rejects(read(async () => Response.json({ ...release, ...patch })), { code: 'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
  }
  for (const response of [new Response(null, { status: 404 }), new Response('{'), new Response('x'.repeat(2_000_001))]) {
    await assert.rejects(read(async () => response), { code: 'NEWS_COPY_REVIEW_SOURCE_UNAVAILABLE' });
  }
  await assert.rejects(read(async () => Response.json({ ...release, body: body + '\ncontact: example@example.com' })),
    { code: 'NEWS_COPY_REVIEW_SOURCE_SENSITIVE' });
  const original = (await read(async () => Response.json(release)))[0];
  for (const patch of [{ claimId: 'another' }, { sourceDigest: hashText('other') }, { state: 'revoked' },
    { text: 'different claim' }, { reviewedSource: { ...fact.reviewedSource, truncated: true } }]) {
    await assert.rejects(readNewsCopyReviewSources({ brief, facts: [{ ...fact, ...patch }], fetchImpl: () => assert.fail('unexpected network') }),
      { code: 'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
  }
  const noModel = { completeTask() { assert.fail('unexpected charge'); } };
  for (const altered of [fact, { ...original, releaseBody: original.releaseBody + 'changed after readback' }]) {
    assert.throws(() => requestNewsCopyReview(noModel, { objective: '校对', brief, facts: [altered] }), { code: 'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
  }
  assert.throws(() => requestNewsCopyReview(null, { brief, facts: [original] }), /configured editorial model/u);
});

test('private copy and independent editing receive the accepted deliverables through the native model adapter', async t => {
  const objective = '每天关注 AI 工具的官方更新。只参考 https://github.com/openai/openai-agents-python 。为接手示例程序的同事编写内部简报，附出处和数据图。列出适用场景、版本依赖和一个最小验证动作；遇到未知字段写待核实。仅供内部使用。';
  const { fact, release, copy } = issue({ project:'openai/openai-agents-python' });
  const requests = [];
  const model = { completeTask(request) {
    const [system, user] = request.messages;
    assert.equal(JSON.parse(user.content).objective, objective);
    assert.match(system.content, /逐项对照 objective/u);
    assert.match(system.content, /按委托要求标注待核实/u);
    assert.match(system.content, /区分已记录的结果与建议执行的验证/u);
    requests.push([request.scene, hashText(JSON.stringify(request.messages))]);
    return { value:copy };
  } };
  const native = createNativeBotAdapter({ mode:'real', app:{ contentDirector:{ model:{ deepSeek:model } }, store:{},
    editorial:{ publicOrigin:'https://review.test' } } });
  const records = new Map();
  const journal = { get:({key}) => records.get(key), list:() => [...records.values()],
    append:row => { records.set(row.key,row); return row; } };
  const core = createBotCore({ clock:()=>now, mode:'real', journal });
  t.after(core.close);
  const owner = {role:'owner',workspaceId:'fixture',projectId:'news',actorId:'owner'};
  const worker = {...owner,role:'worker',actorId:'worker'};
  const { taskId } = core.createQuickTask({ objective, requestId:'fixture-news-deliverables' }, owner);
  const operations = createBotOperations({ mode:'real', modelReady:true, clock:()=>now, perRequestMetering:true,
    readNewsFacts:async () => [fact], native:{ ...native, readNewsCopyReviewSources:input =>
      native.readNewsCopyReviewSources({ ...input, fetchImpl:async () => Response.json(release) }) } });
  await runBotStep(core, operations, core.claim({ taskId },worker),worker);
  const task = core.getTask(taskId,owner);
  assert.equal(task.state,'succeeded');
  // Preserve the exact private writer and reviewer messages through public-only prompt changes.
  assert.deepEqual(requests, [
    ['content.section', '4e672369ead8637273c5d27cc4762f214e6ad7412c013b1e521e102b5626ca48'],
    ['content.repair.copyedit', '6f9794e59705280cf0102a9c489304a7b1d1847abc5c9506ef0bf2aac2266909'],
  ]);
  assert.equal(websiteEditionFor(task.steps[0].output.newsBrief),null);
});

test('full texts and quoted points stay paired even when the claim store returns a different order', async () => {
  const a = issue(), b = issue({ project: 'langchain-ai/deepagents', tag: 'deepagents==2.0' });
  const brief = buildNewsBrief({ facts: [a.fact, b.fact], now,
    copy: { ...a.copy, sections: [...a.copy.sections, ...b.copy.sections] } });
  const facts = await readNewsCopyReviewSources({ brief, facts: [b.fact, a.fact],
    fetchImpl: async url => Response.json(url.endsWith('/deepagents%3D%3D2.0') ? b.release : a.release) });
  assert.deepEqual(facts.map(f => f.claimId), brief.sources.map(s => s.claimId));
});

function selectedReaderEvidence(quote) {
  const { fact, copy } = issue();
  const releaseBody = '# Changes\n- ' + quote;
  const source = { ...fact, releaseBody, releaseBodyHash:hashText(releaseBody),
    reviewedSource:{ ...fact.reviewedSource, excerpt:releaseBody, sha256:hashText(releaseBody) } };
  const notes = { ...copy, sections:[{ ...copy.sections[0], points:[quote] }] };
  const facts = publicNewsSelectedQuoteFacts([source], [quote]);
  return { source, facts, notes, brief:buildNewsBrief({ facts, now, copy:notes }) };
}

test('guided native review freezes the scoped prompt before dispatch, and the owner repair uses a distinct wire', async () => {
  const quote = 'Show the configured window size in the settings view.';
  const { brief, facts, notes } = selectedReaderEvidence(quote);
  const received = [];
  let endpointReads = 0, dispatches = 0;
  const result = { value:{ ...notes, readerReview:{ situation:'pass', decision:'pass', prerequisites:'pass',
    prerequisiteEvidence:[{ evidenceIndex:0, quote }] } } };
  const model = {
    get chatEndpoint() { endpointReads++; return 'https://model.example.test/v1/chat/completions'; },
    completeTask:assert.fail,
    prepareTask(request) {
      const [system,user] = request.messages;
      received.push({ system:system.content, user:JSON.parse(user.content) });
      assert.equal(request.scene, 'content.repair.copyedit');
      assert.match(system.content, /产品一侧的适用版本.*读者一侧的实际安装版本/su);
      assert.doesNotMatch(system.content, /prerequisites 检查行动所需的权限、设备或配置是否已写明，并得到相应官方材料支持/u);
      assert.match(system.content, /不能换成另一个测试 ID/u);
      assert.match(system.content, /原样使用支持该动作的完整 points\[0\]/u);
      assert.match(system.content, /官方证据不支持所需产品前提.+unknown 或 fail/su);
      assert.match(system.content, /斜杠仓库名或包名后缀拼接/u);
      return { wireSha256:hashText(JSON.stringify(request)), execute() { dispatches++; return result; } };
    },
  };
  const native = createNativeBotAdapter({ mode:'real', app:{ contentDirector:{ model:{ deepSeek:model } }, store:{},
    editorial:{ publicOrigin:'https://review.test' } } });
  assert.equal(endpointReads, 0);
  const input = { objective:'按同一交接单核对设置显示值', brief, facts, readerEvidenceRepair:true };
  const first = await native.prepareNewsCopyReview(input);
  const editorialNotes = ['PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED'];
  const repair = await native.prepareNewsCopyReview({ ...input, editorialNotes });
  const owner = await native.prepareNewsCopyReview({ ...input, editorialNotes, ownerPrerequisiteRecovery:true });
  assert.equal(endpointReads, 3);
  assert.equal(dispatches, 0);
  assert.equal(first.endpoint, 'https://model.example.test/v1/chat/completions');
  assert.equal(received[0].user.editorialNotes, undefined);
  assert.deepEqual(received[1].user.editorialNotes, editorialNotes);
  assert.deepEqual(received[2].user, received[1].user);
  assert.deepEqual(received[2].user.sources[0].points, [quote]);
  assert.equal(received[2].user.sources[0].releaseBody, quote);
  assert.doesNotMatch(received[1].system, /原未签稿的单次前置条件复核/u);
  assert.match(received[2].system, /原未签稿的单次前置条件复核/u);
  assert.notEqual(owner.wireSha256, repair.wireSha256);
  assert.equal(await owner.execute(), result);
  assert.equal(dispatches, 1);
  await assert.rejects(native.prepareNewsCopyReview({ objective:input.objective, brief, facts }),
    { code:'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
});

test('guided review retains frozen scope and independently requires exact source text and a passing verdict', () => {
  const quote = 'Use the details view to inspect the same recorded tool call.';
  const { source, facts, brief } = selectedReaderEvidence(quote);
  const input = { objective:'核对同一次工具调用', brief, facts };
  const snapshot = { completeTask(request) { return JSON.stringify(request); } };
  const before = requestNewsCopyReview(snapshot, input);
  assert.equal(requestNewsCopyReview(snapshot, { ...input, readerEvidenceRepair:false, ownerPrerequisiteRecovery:false }), before);
  assert.doesNotMatch(before, /另一个测试 ID/u);
  for (const patch of [
    { facts:[source], readerEvidenceRepair:true },
    { facts:[{ ...facts[0], readerReleaseBody:'Use another release item here.' }], readerEvidenceRepair:true },
    { readerEvidenceRepair:true, legacyReaderReview:true },
    { readerEvidenceRepair:true, readOriginalCopy:assert.fail },
    { ownerPrerequisiteRecovery:true },
  ]) assert.throws(() => requestNewsCopyReview({ completeTask:assert.fail }, { ...input, ...patch }),
    { code:'NEWS_COPY_REVIEW_SOURCE_CHANGED' });
  const verdict = (prerequisites, evidence) => ({ situation:'pass', decision:'pass', prerequisites,
    prerequisiteEvidence:[{ evidenceIndex:0, quote:evidence }] });
  assert.deepEqual(publicNewsReaderReviewIssues(verdict('pass', quote), facts), []);
  for (const review of [verdict('unknown', quote), verdict('pass', quote.replace('tool call', 'billing task')),
    verdict('pass', 'The reader has permission to open the local test record.')]) {
    assert.deepEqual(publicNewsReaderReviewIssues(review, facts), ['PUBLIC_NEWS_READER_PREREQUISITES_UNVERIFIED']);
  }
});
