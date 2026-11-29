import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../src/domain/hash.mjs';
import { buildNewsBrief, readNewsCopyReviewSources, requestNewsCopyReview } from '../src/bot/news-brief.mjs';
import { createNativeBotAdapter } from '../src/bot/operations-native.mjs';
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

test('full texts and quoted points stay paired even when the claim store returns a different order', async () => {
  const a = issue(), b = issue({ project: 'langchain-ai/deepagents', tag: 'deepagents==2.0' });
  const brief = buildNewsBrief({ facts: [a.fact, b.fact], now,
    copy: { ...a.copy, sections: [...a.copy.sections, ...b.copy.sections] } });
  const facts = await readNewsCopyReviewSources({ brief, facts: [b.fact, a.fact],
    fetchImpl: async url => Response.json(url.endsWith('/deepagents%3D%3D2.0') ? b.release : a.release) });
  assert.deepEqual(facts.map(f => f.claimId), brief.sources.map(s => s.claimId));
});
