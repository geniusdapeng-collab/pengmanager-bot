import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../src/domain/hash.mjs';
import { createBotCore } from '../src/bot/core.mjs';
import { createBotOperations, runBotStep } from '../src/bot/operations.mjs';
import { createNewsModelBalance, isOfficialNewsModelEndpoint } from '../src/bot/news-model-balance.mjs';
import { identifySourceCandidate } from '../src/bot/sources.mjs';

const endpoint = 'https://api.deepseek.com';
const apiKey = 'fixture-account';
const answer = available => Response.json({ is_available: available, balance_infos: [{ currency: 'CNY', total_balance: available ? '1.00' : '-0.01' }] });
const insufficient = { code: 'NEWS_MODEL_BALANCE_INSUFFICIENT' };
const unavailable = { code: 'NEWS_MODEL_BALANCE_UNAVAILABLE' };

test('only the direct official model account can check its balance and concurrent news use shares one check', async () => {
  let now = 0, calls = 0, available = false;
  const clock = () => now;
  const fetchImpl = async (url, options) => {
    calls++;
    assert.equal(url, endpoint + '/user/balance');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Authorization, 'Bearer ' + apiKey);
    return answer(available);
  };
  for (const address of [endpoint, endpoint + '/v1', endpoint + '/v1/']) assert.ok(isOfficialNewsModelEndpoint(address));
  for (const address of ['https://gateway.example.test/v1', 'http://api.deepseek.com', endpoint + '.example.test', endpoint + '/proxy',
    endpoint + '/v1?forward=other', endpoint + '/#key', 'https://user@api.deepseek.com', 'https://api.deepseek.com:8888']) {
    assert.equal(isOfficialNewsModelEndpoint(address), false);
    assert.throws(() => createNewsModelBalance({ endpoint: address, apiKey, fetchImpl }), { code: 'BOT_MODEL_UNCONFIGURED' });
  }
  assert.throws(() => createNewsModelBalance({ endpoint, apiKey: '  ', fetchImpl }), { code: 'BOT_MODEL_UNCONFIGURED' });
  const balance = createNewsModelBalance({ endpoint: endpoint + '/v1', apiKey, fetchImpl, clock });
  await Promise.all(Array.from({length: 10}, () => assert.rejects(balance.requireAvailable(), insufficient)));
  assert.equal(calls, 1);
  available = true;
  now = 59_999;
  await assert.rejects(balance.requireAvailable(), insufficient);
  now++;
  await balance.requireAvailable();
  balance.recordInsufficient();
  await assert.rejects(balance.requireAvailable(), insufficient);
  assert.equal(calls, 2);
});

test('a refused redirect, network failure, malformed document or oversized response cannot admit a model call', async () => {
  for (const read of [async () => { throw Error('network unavailable'); }, () => new Response(null, { status: 302 }),
    () => new Response(null, {status: 401}), () => new Response(null, {status: 429}), () => new Response('{'),
    () => Response.json({ is_available: 'true', balance_infos: [] }), () => Response.json({is_available: true}),
    () => new Response(' '.repeat(16_385))]) {
    let now = 0;
    const checker = createNewsModelBalance({ endpoint, apiKey, clock: () => now, fetchImpl: () => now ? answer(true) : read() });
    await assert.rejects(checker.requireAvailable(), unavailable);
    now += 60_000;
    await checker.requireAvailable();
  }
  let done;
  const checker = createNewsModelBalance({ endpoint, apiKey, fetchImpl: () => new Promise(resolve => { done = resolve; }) });
  const inFlight = checker.requireAvailable();
  checker.recordInsufficient();
  done(answer(true));
  await assert.rejects(inFlight, insufficient);
});

test('real news waits before a reservation, survives five retries, preserves a paid draft, and finishes after funding', async t => {
  const started = Date.parse('2026-06-04T03:00:00Z');
  let now = started, available = false, declinePaidRequest = false, balanceCalls = 0, factReviews = 0, writes = 0, edits = 0;
  const clock = () => now;
  const journalRows = new Map();
  const journal = { get: ({key}) => journalRows.get(key), list: () => [...journalRows.values()],
    append: row => { journalRows.set(row.key, row); return row; } };
  const core = createBotCore({ clock, mode:'real', journal });
  t.after(core.close);
  const owner = { role:'owner', actorId:'owner', workspaceId:'workspace', projectId:'news' };
  const worker = { ...owner, role:'worker', actorId:'worker' };
  const objective = '每天写一篇 AI BOT 资讯简报，配好图文，仅供内部使用。';
  const { taskId, mandateId } = core.createQuickTask({ objective,
    requestId:'balance-preflight' }, owner);
  const sourceUrl = 'https://github.com/example/agent/releases/tag/v1';
  const text = 'Reconnect with the original trace identifier.';
  const { id: claimId, sourceDigest } = identifySourceCandidate({ sourceUrl, text, sourceExcerpt:text });
  const fact = { claimId, sourceDigest, project:'example/agent', version:'v1', sourceUrl, text, state:'approved',
    publishedAt:new Date(started).toISOString(), reviewedSource:{ claimId, registeredClaimUrl:sourceUrl, excerpt:text,
      sha256:hashText(text), claimSourceReview:{hash:hashText('approved fact')} } };
  const copy = { title:'连接恢复后沿用原有追踪编号', intro:'发行说明记录了一项与连接恢复相关的追踪行为。',
    sections:[{ claimId, heading:'对照恢复前后的编号', points:[text],
      body:'重新连接成功时，系统继续使用原来的追踪编号。操作人员可以在测试环境中断连接，记录连接恢复前后各自显示的编号并进行比较。' }] };
  const newsModelBalance = createNewsModelBalance({ endpoint, apiKey, clock, fetchImpl: () => {
    balanceCalls++;
    return answer(available);
  } });
  const native = {
    mode:'real', resolveClaims:() => [fact], readNewsCopyReviewSources:({ facts }) => facts.map(row => ({...row, releaseBodyHash:hashText(text)})),
    composeNewsNotes: () => {
      writes++;
      now += 60_001;
      available = false;
      return {value:copy};
    },
    reviewNewsNotes: () => { edits++; return {value:copy}; },
  };
  const operations = createBotOperations({ mode:'real', clock, modelReady:true, newsModelBalance, native,
    costPolicy:({phase}) => ({ provider:'fixture-account', currency:'CNY', reservedMinor:5,
      measure:() => ({ actualMinor:1, providerRef:'receipt-'+phase, evidenceRef:'usage-'+phase }) }),
    async readNewsFacts({runReview}) {
      await runReview({kind:'geo_claim', subjectId:claimId, snapshotHash:hashText(text), evidence:{text}, criteria:['verify this release claim']},
        () => {
          factReviews++;
          if (declinePaidRequest) throw Object.assign(new Error('declined'), {code:'MODEL_HTTP_402'});
          return {approved:true};
        });
      return [fact];
    },
  });
  const work = async (id = taskId) => {
    const step = core.claim({ taskId:id }, worker);
    assert.ok(step);
    await runBotStep(core, operations, step, worker);
    return core.getTask(id, owner);
  };
  for (let n=0; n<6; n++) {
    const task = await work();
    assert.equal(task.steps[0].state, 'queued');
    assert.equal(task.steps[0].output.code, insufficient.code);
    assert.deepEqual(core.listCosts(owner, mandateId), []);
    now = task.steps[0].dueAt;
  }
  assert.equal(factReviews + writes + edits, 0);
  available = true;
  const waiting = await work();
  assert.equal(waiting.steps[0].output.code, insufficient.code);
  assert.ok(waiting.steps[0].output.newsDraft);
  assert.equal(core.getBudget(mandateId, owner).reservedMinor, 0);
  assert.deepEqual([factReviews, writes, edits], [1,1,0]);
  available = true;
  now = waiting.steps[0].dueAt;
  const completed = await work();
  assert.equal(completed.state, 'succeeded');
  assert.equal(completed.steps[0].output.newsBrief.title, copy.title);
  assert.deepEqual([factReviews, writes, edits], [1,1,1]);
  assert.ok(balanceCalls > 1);
  assert.equal(core.getBudget(mandateId, owner).spentMinor, 3);

  // The account can become empty between a positive probe and a real call.
  // Preserve that call's original ledger; the next mandate must wait without a charge.
  declinePaidRequest = true;
  const one = core.createQuickTask({ objective, requestId:'balance-turned-negative' }, owner);
  const two = core.createQuickTask({ objective, requestId:'next-news-after-refusal' }, owner);
  assert.equal((await work(one.taskId)).state, 'needs_reconcile');
  assert.equal(core.listCosts(owner, one.mandateId)[0].state, 'unknown');
  const callsBefore = balanceCalls;
  assert.equal((await work(two.taskId)).steps[0].output.code, insufficient.code);
  assert.equal(factReviews, 2);
  assert.equal(balanceCalls, callsBefore);
  assert.deepEqual(core.listCosts(owner, two.mandateId), []);
});
