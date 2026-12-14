import { test } from "node:test";
import assert from "node:assert/strict";
import { enrichCoverHints, inferTheme, HOOK_FORMULA_IDS, PLATFORM_KB_IDS } from "./core.mjs";

// Only synthetic records. Full knowledge and account fixtures are optional.
test("poetry takes precedence over generic scenery, without inventing records or hooks", () => {
  const id = PLATFORM_KB_IDS.bilibili;
  const kb = { byId: {
    [id]: { id, title: "横版", params: [], pitfalls: [], mapping: [] },
    "THEME-001": { params: ["旅行风光", "Vlog", "文化诗词"].map(key => ({ key, value: "取景" })) },
    "HOOK-001": { params: [{ key: HOOK_FORMULA_IDS[0], value: "一问一答" }] },
  } };
  assert.equal(inferTheme(kb, "记录诗词中的山水")?.theme, "文化诗词");
  assert.equal(inferTheme(kb, "记录乡村生活"), null);
  assert.equal(inferTheme(kb, "我的日常 Vlog")?.theme, "Vlog");
  assert.equal(inferTheme(kb, "科普教程"), null);
  const opts = { platformId: "bilibili", platformOnlyOnMiss: true };
  assert.deepEqual(enrichCoverHints(kb, opts).trace.map(row => row.kbId), [id]);
  assert.deepEqual(enrichCoverHints(kb, { ...opts, theme: "文化诗词" }).trace.map(row => row.kbId), [id, "THEME-001"]);
  assert.deepEqual(enrichCoverHints(kb, { ...opts, hookBias: [HOOK_FORMULA_IDS[0]] }).trace.map(row => row.kbId), [id, "HOOK-001"]);
});
