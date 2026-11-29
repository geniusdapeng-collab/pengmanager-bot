import assert from "node:assert/strict";
import test from "node:test";
import { isTaskInProgress, notificationTitle, sameQuickTaskGoal, readableNewsBrief } from "../public/bot/dashboard.js";

test("active task feed and count can exclude every terminal state before pagination", () => {
  const history = ["expired", "cancelled", "succeeded", "failed", "partial", "paused", "queued", "running",
    "waiting_input", "needs_reconcile", "completed", "canceled", "unrecognized"].map(state => ({ state }));
  const active = history.filter(isTaskInProgress);
  assert.deepEqual(active.map(task => task.state), ["queued", "running", "waiting_input", "needs_reconcile"]);
  assert.equal(history.length, 13);
  assert.equal(isTaskInProgress({ status: "queued" }), true);
  assert.equal(isTaskInProgress({ state: "expired", status: "queued" }), false);
});

test("weekly notification titles are readable on the home and task pages", () => {
  assert.equal(notificationTitle({ kind: "weekly_report" }), "经营周报");
  assert.equal(notificationTitle({ title: "weekly_report" }), "经营周报");
  assert.equal(notificationTitle({ kind: "weekly_report", title: "本周交付" }), "本周交付");
  assert.equal(notificationTitle({ kind: "some_internal_event" }), "经营提醒");
});

test("a restored pending quick task is reused only for its original goal", () => {
  const pending = { objective: "  核对公告\n 并写提纲", requestId: "existing-request" };
  assert.equal(sameQuickTaskGoal("核对公告 并写提纲", pending), true);
  assert.equal(sameQuickTaskGoal("核对公告并另写一篇", pending), false);
  for (const invalid of [null, {}, { objective: "核对公告", requestId: "" }, { objective: null, requestId: "x" }]) {
    assert.equal(sameQuickTaskGoal("核对公告", invalid), false);
  }
});

test("news brief requires attributable sections, a usable figure and absolute source links", () => {
  const url = "https://example.org/release";
  const brief = { schema: "pengmanager.news-brief/v1", issuedAt: "2026-11-29T04:12:00Z",
    title: "本期快讯", intro: "本期导读", sections: [{ heading: "更新", body: "变更细节", sourceUrl: url }],
    sources: [{ label: "发布说明", url, publishedAt: "2026-11-28T06:00:00Z" }],
    figure: { caption: "各项目更新要点数", alt: "项目 A 有 2 项", entries: [{ label: "项目 A", value: 2 }] } };
  assert.equal(readableNewsBrief(brief), true);
  const internal = { ...brief, schema: "pengmanager.private-news-brief/v1" };
  assert.equal(readableNewsBrief(internal), false);
  assert.equal(readableNewsBrief({ ...internal, privateSourceScope: { taskId: "task-example", mandateId: "mandate-example" } }), true);
  for (const invalid of [null, {}, { ...brief, schema: "future-schema" }, { ...brief, issuedAt: "unknown" },
    { ...brief, sections: [] }, { ...brief, sources: [] }, { ...brief, figure: { ...brief.figure, entries: [] } },
    { ...brief, figure: { ...brief.figure, entries: [{ label: "项目 A", value: -1 }] } },
    { ...brief, sections: [{ heading: "更新", body: "正文", sourceUrl: url + "/unlisted" }] }]) {
    assert.equal(readableNewsBrief(invalid), false);
  }
  for (const unsafe of ["javascript:void(0)", "file:///tmp/private", "https://user:secret@example.org", "/api/bot/v1/session"]) {
    assert.equal(readableNewsBrief({ ...brief, sections: [{ ...brief.sections[0], sourceUrl: unsafe }],
      sources: [{ ...brief.sources[0], url: unsafe }] }), false);
  }
});
