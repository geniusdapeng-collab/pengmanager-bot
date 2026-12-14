import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EditTimeline } from "../../packages/video-studio/src/edit/timeline.js";
import { editReviewCuts, writeEditReviews, type EditReview, type PostInspection } from "./lib/edit-film-review.mts";

const root = resolve(import.meta.dirname, "../..");
const ffmpeg = process.env.WL_FFMPEG ?? "ffmpeg";
const ffprobe = process.env.WL_FFPROBE ?? "ffprobe";
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

function temp(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "验片 edit-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function speech(file: string, sha256: string): EditTimeline {
  return {
    schemaVersion: "workloom.video-edit/edit-timeline/v2", timelineId: "speech",
    target: { durationSeconds: 6, aspectRatio: "16:9", fps: 30, platform: "test" },
    pacing: { profile: "talk", enforce: false }, sourceGapPolicy: "single-take-talking-head",
    sources: [{ sourceId: "src", path: file, sha256, fps: 30, durationSeconds: 10, hasAudio: true }],
    segments: ["第一句", "第二句"].map((title, i) => ({
      seq: i, segmentId: "seg-" + i, sourceId: "src", sourceIn: i * 6, sourceOut: i * 6 + 3,
      durationSeconds: 3, masterIn: i * 3, masterOut: (i + 1) * 3, speed: 1, motive: "口播跳切",
      subtitle: { lines: [title] }, audio: { mode: "original" }, transitionIn: { type: "cut" },
    })),
    audioDesign: { originalAudioPolicy: "keep", bgm: { needed: false } },
  };
}

const timeline = speech("fixture.mp4", "b".repeat(64));
const hard = { cutIndex: 0, fromShotId: "seg-0", toShotId: "seg-1", at: 3, duration: 0 };
test("口播跳过原片空档，逐版本使用已执行的切点与实测视频时长", () => {
  assert.deepEqual(editReviewCuts(timeline, { shotCount: 2, cuts: [hard] }, 6), [
    { start: 0, end: 3, title: "第一句", note: "口播跳切" },
    { start: 3, end: 6, title: "第二句", note: "口播跳切" },
  ]);
  const cut = { ...hard, at: 2.6, duration: 0.4 };
  const rows = editReviewCuts(timeline, { shotCount: 2, cuts: [cut], measuredDurationSeconds: 5.6 }, 5.61);
  assert.equal(rows[0]!.end, 2.6);
  assert.equal(rows[1]!.start, 2.6);
  assert.equal(rows[1]!.end, 5.6);
  const single = { ...timeline, segments: timeline.segments.slice(0, 1) };
  assert.equal(editReviewCuts(single, { shotCount: 1, cuts: [] }, 2.99)[0]!.end, 2.99);
});

test("缺失、倒序、错镜或非有限的执行数据不能用原素材切点填补", () => {
  for (const cuts of [[], [{ ...hard, at: 0 }], [{ ...hard, at: NaN }], [{ ...hard, toShotId: "other" }],
    [{ ...hard, at: 6 }], [{ ...hard, cutIndex: 2 }], [{ ...hard, duration: -1 }]]) {
    assert.throws(() => editReviewCuts(timeline, { shotCount: 2, cuts }, 6), /逐刀执行/);
  }
});

function masterFixture(base: string) {
  const file = join(base, "master/master-clean.mp4");
  mkdirSync(join(base, "master"));
  writeFileSync(file, "unchanged");
  const quality: PostInspection = { passed: true, checks: [], assets: [{
    id: "master", media: "video", path: "master/master-clean.mp4", sha256: digest(file), decoded: true,
    probe: { videoDuration: 6 }, passed: true,
  }] };
  return { file, page: file.slice(0, -4) + ".review.html", options: {
    outDir: base, title: "fixture", timeline, variants: [], subtitles: false, burned: false,
    danmaku: false, quality, ffmpeg, ffprobe,
  } };
}

test("质检失败、越界路径、旧页断链与媒体变更均无成功回执", async t => {
  const { file, page, options } = masterFixture(temp(t));
  const initial = digest(file), asset = options.quality.assets[0]!;
  async function rejected(reason: RegExp) {
    const result = await writeEditReviews(options);
    assert.equal(result.path, null);
    assert.deepEqual(result.items, []);
    assert.match(result.warnings.join(" "), reason);
    assert.equal(digest(file), initial);
  }
  options.quality.passed = false;
  await rejected(/后期质检/);
  options.quality.passed = true;
  for (const path of [file, "../master/master-clean.mp4", "work/master-clean.mp4", "https://example.invalid/x.mp4"]) {
    asset.path = path;
    await rejected(/交付形态/);
  }
  asset.path = "master/master-clean.mp4";
  asset.sha256 = "a".repeat(64);
  await rejected(/摘要不符/);
  asset.sha256 = initial;
  symlinkSync(join(options.outDir, "missing"), page);
  await rejected(/同名验片页/);
  assert.equal(existsSync(join(options.outDir, "missing")), false);
});

test("已验收的成片被链接替换后不向目标目录写入验片页", async t => {
  const base = temp(t);
  const { file, options } = masterFixture(base);
  const alternate = join(base, "changed");
  renameSync(join(base, "master"), alternate);
  symlinkSync(alternate, join(base, "master"), "dir");
  const result = await writeEditReviews(options);
  assert.equal(result.path, null);
  assert.match(result.warnings.join(" "), /符号链接/);
  assert.equal(existsSync(join(alternate, "master-clean.review.html")), false);
  assert.equal(readFileSync(file, "utf8"), "unchanged");
});

test("验片探测失败时保留原成片且不启动重新生成", async t => {
  const { file, page, options } = masterFixture(temp(t));
  const initial = digest(file);
  const result = await writeEditReviews({ ...options, ffprobe: join(options.outDir, "missing-probe") });
  assert.equal(result.path, null);
  assert.deepEqual(result.items, []);
  assert.match(result.warnings.join(" "), /未生成/);
  assert.equal(existsSync(page), false);
  assert.equal(digest(file), initial);
});

function source(base: string) {
  const file = join(base, "signal.mp4");
  const made = spawnSync(ffmpeg, ["-v", "error", "-nostdin", "-n", "-f", "lavfi", "-i",
    "testsrc2=size=320x180:rate=30:duration=10", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=10",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  return file;
}

function cli(base: string, script: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, WORKLOOM_BGM_DISCOVER: "0", WORKLOOM_BGM_HOME: join(base, "empty"),
    WORKLOOM_BGM_LIBRARY_DIR: join(base, "empty-library") };
  delete env.WORKLOOM_POST_VARIANT_DIR;
  const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/tools/" + script, ...args,
    "--bgm-pack", join(base, "empty-pack"), "--json"], { encoding: "utf8", cwd: root, env, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  return JSON.parse(run.stdout.slice(run.stdout.lastIndexOf("\n{") + 1));
}

function checkReview(review: EditReview, delivery: string, form: "video" | "burned", count: number) {
  assert.equal(review.items.length, 3, JSON.stringify(review.warnings));
  assert.equal(review.path, review.items[0]!.path);
  assert.deepEqual(review.items.map(row => row.scope), ["warm-story", "clean-tech", "master"]);
  const manifest = read(join(delivery, "delivery-manifest.json"));
  assert.equal(manifest.postQuality.passed, true);
  for (const [i, row] of review.items.entries()) {
    const ref = row.scope === "master" ? manifest.master : manifest.variants[i][form];
    assert.equal(row.file, join(delivery, ref.path));
    assert.equal(row.path, row.file.slice(0, -4) + ".review.html");
    assert.equal(row.videoSha256, ref.sha256);
    assert.equal(digest(row.file), ref.sha256);
    assert.equal(digest(row.path), row.sha256);
    assert.equal(row.shotCount, count, JSON.stringify(row.warnings));
  }
}

test("edit:post 口播烧字版和母版逐镜验片均绑定质检通过的媒体", { timeout: 600_000 }, t => {
  const base = temp(t), file = source(base), before = digest(file), out = join(base, "delivery");
  const json = join(base, "talk.timeline.json"), subtitle = join(base, "talk.srt");
  writeFileSync(json, JSON.stringify(speech(file, before)));
  writeFileSync(subtitle, "1\n00:00:00,200 --> 00:00:02,800\n第一句\n\n2\n00:00:03,200 --> 00:00:05,800\n第二句\n");
  const summary = cli(base, "edit-post.mts", ["--timeline", json, "--subtitle", subtitle,
    "--out-dir", out, "--variants", "warm-story,clean-tech", "--title", "口播试剪"]);
  checkReview(summary.review, out, "burned", 2);
  assert.match(readFileSync(summary.review.path, "utf8"), /口播精剪/);
  assert.equal(digest(file), before);
});
