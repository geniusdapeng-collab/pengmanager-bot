import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBotCore } from "../src/bot/core.mjs";
import { openIntentJournal, privateDirectory, putRecord } from "../src/bot/files.mjs";
import { createMeter } from "../src/bot/meter.mjs";

function setup(t, { search = false, maxCalls } = {}) {
  const dataDir = mkdtempSync(join(realpathSync(tmpdir()), "bot-reconciled-model-"));
  const journal = openIntentJournal(privateDirectory(join(dataDir, "journal")), { primaryDirectory: dataDir, requireSeparateVolume: false });
  const database = { mode: "real", journal, dbPath: join(dataDir, "bot.sqlite") };
  let core = createBotCore(database);
  t.after(() => { core.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const owner = { workspaceId: "fixture", projectId: "news", actorId: "owner", role: "owner" };
  const worker = { ...owner, actorId: "worker", role: "worker" };
  const system = { ...owner, actorId: "reconciliation", role: "system" };
  const mandate = core.createMandate({ objective: "Copy edit an authorized news issue", idempotencyKey: "review-mandate",
    budget: { currency: "CNY", limitMinor: 1000 } }, owner);
  const task = core.createTask({ mandateId: mandate.id, title: "Original news issue", idempotencyKey: "review-issue" }, owner);
  let lease = core.claim({ kinds: ["discover"] }, worker);
  const endpoint = "https://model.example.test";
  const body = JSON.stringify(search ? { query: "example" } : {
    model: "deepseek-flash", max_tokens: 128, messages: [{ role: "user", content: "Review this edition." }],
  });
  let calls = 0;
  function send(reply, ledger = core, headers) {
    const meter = createMeter({ core: ledger, mode: "real", dataDir, endpoint,
      pricing: { currency: "CNY", reference: "test-contract", inputPerMillion: 10, cacheHitPerMillion: 10,
        outputPerMillion: 20, searchPerRequest: 1 },
      taskQuota: maxCalls ? { taskIds: [task.id], maxCalls, maxOutputTokens: 128, maxTotalTokens: 8192 } : undefined,
      fetchImpl: async () => { calls++; return reply(); },
    });
    return meter.run(lease, worker, () => meter.fetch(endpoint + (search ? "/v1/tools/search" : "/chat/completions"), { method: "POST", body, headers }));
  }
  const costs = () => core.listCosts(owner, mandate.id);
  const budget = () => core.getBudget(mandate.id, owner);
  async function refused(headers) {
    assert.equal((await send(() => new Response(null, { status: 402, headers }))).status, 402);
    return costs().at(-1);
  }
  function release(cost) {
    return core.settleCost({ costId: cost.id, status: "not_dispatched", authoritative: true,
      evidenceRef: "fixture-provider-nonexecution-" + cost.id }, system);
  }
  function reportAndResumeAfter(cost) {
    core.report({ id: lease.id, epoch: lease.epoch, status: "waiting_input", output: { code: "MODEL_HTTP_402" } }, worker);
    assert.equal(core.getTask(task.id, owner).state, "needs_reconcile");
    core.close();
    core = createBotCore({ ...database, recoveryMode: true });
    assert.equal(core.restoreJournal({ writerFenced: true }, system).unsettledCosts, 1);
    release(cost);
    assert.equal(core.completeRecovery({ writerFenced: true }, system).readOnly, false);
    const waiting = core.getTask(task.id, owner);
    assert.equal(waiting.state, "waiting_input");
    core.controlTask(task.id, { action: "resume", expectedRevision: waiting.revision, idempotencyKey: "resume-" + cost.id }, owner);
    const previous = lease;
    lease = core.claim({ kinds: ["discover"] }, worker);
    assert.equal(lease.id, previous.id);
    assert.ok(lease.epoch > previous.epoch);
  }
  return { get core() { return core; }, dataDir, system, costs, budget, refused, release, send, reportAndResumeAfter, calls: () => calls };
}

function success() {
  return Response.json({ id: "fixture-actual-usage", model: "deepseek-flash", usage: {
    prompt_tokens: 30, completion_tokens: 5, total_tokens: 35,
  } });
}

for (const maxCalls of [undefined, 3]) {
  test(`reconciled rejections preserve their costs and dispatch once under concurrent retry (call limit: ${maxCalls ?? "unspecified"})`, async t => {
    const fixture = setup(t, { maxCalls });
    const traceId = "12ab".repeat(8);
    const first = await fixture.refused({ "x-ds-trace-id": traceId });
    assert.equal(first.state, "unknown");
    assert.equal(fixture.budget().unknownMinor, first.reservedMinor);
    assert.throws(() => fixture.core.settleCost({ costId: first.id, status: "not_dispatched" }, fixture.system),
      { code: "NON_EXECUTION_EVIDENCE_REQUIRED" });
    await assert.rejects(fixture.send(success), { code: "ORIGINAL_COST_RECONCILIATION_REQUIRED" });
    assert.equal(fixture.calls(), 1);
    fixture.reportAndResumeAfter(first);
    const second = await fixture.refused();
    assert.equal(second.previousCostId, first.id);
    assert.equal(fixture.costs()[0].modelRefusal.traceId, traceId);
    assert.equal(second.requestKey, first.requestKey);
    fixture.reportAndResumeAfter(second);
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const retry = fixture.send(async () => { entered.resolve(); await finish.promise; return success(); });
    await entered.promise;
    try {
      const active = fixture.costs();
      assert.deepEqual(active.map(cost => cost.state), ["released", "released", "dispatched"]);
      assert.equal(active[2].previousCostId, second.id);
      assert.equal(fixture.budget().reservedMinor, first.reservedMinor);
      await assert.rejects(fixture.send(success), { code: "ORIGINAL_COST_RECONCILIATION_REQUIRED" });
    } finally { finish.resolve(); }
    const output = await (await retry).json();
    assert.deepEqual(await (await fixture.send(success)).json(), output);
    assert.equal(fixture.calls(), 3);
    const costs = fixture.costs();
    assert.equal(new Set(costs.map(cost => cost.id)).size, 3);
    assert.ok(costs.every(cost => cost.taskId === first.taskId && cost.stepId === first.stepId && cost.requestKey === first.requestKey));
    assert.ok(costs.slice(0, 2).every(cost => cost.actualMinor === null && cost.evidenceRef.includes(cost.id)));
    assert.equal(costs[2].providerRef, output.id);
    assert.equal(fixture.budget().spentMinor, costs[2].actualMinor);
    assert.equal(fixture.budget().reservedMinor, 0);
  });
}

test("a dispatched rejection counts against the call limit even after verified non-execution", async t => {
  const fixture = setup(t, { maxCalls: 1 });
  fixture.reportAndResumeAfter(await fixture.refused());
  await assert.rejects(fixture.send(success), { code: "BUDGET_EXCEEDED" });
  assert.equal(fixture.costs().length, 1);
  assert.equal(fixture.calls(), 1);
});

test("an externally settled bill without response bytes cannot create a second model attempt", async t => {
  const fixture = setup(t);
  const cost = await fixture.refused();
  fixture.core.settleCost({ costId: cost.id, status: "settled", actualMinor: 0,
    providerRef: "fixture-provider-bill", evidenceRef: "fixture-original-bill" }, fixture.system);
  await assert.rejects(fixture.send(success), { code: "ORIGINAL_COST_RECONCILIATION_REQUIRED" });
  assert.equal(fixture.costs().length, 1);
  assert.equal(fixture.calls(), 1);
});

test("a saved provider response on a released attempt blocks an inconsistent second dispatch", async t => {
  const fixture = setup(t);
  const ledger = { ...fixture.core, settleCost(input, auth) {
    if (input.status === "settled") throw new Error("Interrupted after saving the original provider response.");
    return fixture.core.settleCost(input, auth);
  } };
  await assert.rejects(fixture.send(success, ledger), /Interrupted after saving the original provider response/);
  const [cost] = fixture.costs();
  assert.equal(cost.state, "unknown");
  fixture.release(cost);
  await assert.rejects(fixture.send(success), { code: "COST_NOT_DISPATCHED" });
  assert.equal(fixture.costs().length, 1);
  assert.equal(fixture.calls(), 1);
});

test("a search order retains its original dispatch fence after reconciliation", async t => {
  const fixture = setup(t, { search: true });
  fixture.reportAndResumeAfter(await fixture.refused());
  await assert.rejects(fixture.send(success), { code: "COST_NOT_RESERVED" });
  assert.equal(fixture.costs().length, 1);
  assert.equal(fixture.calls(), 1);
});

test("only bounded provider correlation IDs survive a rejected response and cannot resolve its hold", async t => {
  const fixture = setup(t);
  const transientCredential = randomUUID();
  const response = await fixture.send(() => new Response("private provider error payload", { status: 402, headers: {
    "x-ds-trace-id": transientCredential, "x-request-id": "req_record123", "set-cookie": "test=private",
  } }), fixture.core, { Authorization: `Bearer ${transientCredential}` });
  assert.equal(response.status, 402);
  const [cost] = fixture.costs();
  assert.equal(cost.state, "unknown");
  assert.equal(cost.evidenceRef, null);
  assert.equal(cost.providerRef, null);
  assert.deepEqual(cost.modelRefusal, { costId: cost.id, recordedAt: cost.modelRefusal.recordedAt,
    httpStatus: 402, traceHeader: "x-request-id", traceId: "req_record123" });
  assert.ok(Number.isSafeInteger(cost.modelRefusal.recordedAt));
  assert.doesNotMatch(JSON.stringify(cost), /private provider|test=private/);
  assert.ok(!JSON.stringify(cost).includes(transientCredential));
  assert.throws(() => fixture.core.settleCost({ costId: cost.id, status: "not_dispatched", authoritative: true }, fixture.system),
    { code: "NON_EXECUTION_EVIDENCE_REQUIRED" });
  assert.equal(fixture.budget().unknownMinor, cost.reservedMinor);
});

test("invalid or absent provider trace headers leave only the bounded refusal metadata", async t => {
  const fixture = setup(t);
  const cost = await fixture.refused({ "x-request-id": "abc/credential=fixture", "x-ds-trace-id": "a".repeat(200) });
  assert.deepEqual(Object.keys(cost.modelRefusal).sort(), ["costId", "httpStatus", "recordedAt"]);
});

test("an unreadable receipt value cannot be mistaken for a missing response file", async t => {
  const fixture = setup(t);
  const cost = await fixture.refused();
  fixture.release(cost);
  putRecord(join(fixture.dataDir, "provider-receipts"), cost.id, null);
  await assert.rejects(fixture.send(success), { code: "COST_NOT_RESERVED" });
  assert.equal(fixture.costs().length, 1);
  assert.equal(fixture.calls(), 1);
});
