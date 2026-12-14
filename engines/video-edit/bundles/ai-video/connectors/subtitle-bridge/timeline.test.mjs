import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  checkFontSize, fontsRoot, loadFontCatalog, loadRecipes, recommendSize, parseAssEvents, parseSrt, renderDanmaku, renderKaraoke,
  renderSticker, renderTitle, renderWithSubtitles, softMux, srtSecondsToAss,
  callTool, escapeAssText, escapePersistentSubtitleText, exportSidecars, persistentSubtitleClock, plan, validatePersistentSubtitleText,
} from "./core.mjs";
import { probeMedia, resolveBinaries } from "./measure.mjs";

const bins = resolveBinaries();
const available = [bins.ffmpeg, bins.ffprobe]
  .every(bin => spawnSync(bin, ["-version"], { stdio: "ignore" }).status === 0);
const mediaTest = (name, fn) => test(name, { skip: !available }, fn);
const sha = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
let root, input, shortVideo, sourceHash, suppressedBins, unknownDurationBins;
const common = () => ({ input, bins, evidenceDir: path.join(root, "evidence"),
  fontsDir: fontsRoot(), catalog: loadFontCatalog(), brief: { 语言: "zh", 平台: "默认" } });
const cue = (start = "0:00:00.10", end = "0:00:01.10", text = "真实字幕") => ({ start, end, text });
const outputFor = name => path.join(root, `${name}.mp4`);

test("talking-head subtitles and danmaku keep their ratio cap when a fixed minimum exceeds the canvas", () => {
  const catalog = loadFontCatalog(), targets = loadRecipes().targets;
  const font = catalog.fonts.find(item => item.id === "noto-sans-sc-variable");
  for (const [scene, low, hd] of [["字幕", 27, 54], ["弹幕", 25, 45]]) {
    for (const [resolution, expected] of [[[360, 640], low], [[640, 360], low], [[720, 1280], hd]]) {
      const { sizePx, rule } = recommendSize({ scene, resolution, font, catalog, platform: "视频号" });
      assert.equal(sizePx, expected);
      assert.ok(rule.minPx <= sizePx && sizePx <= rule.maxPx);
      assert.equal(checkFontSize({ scene, sizePx, resolution, targets }).ok, true);
    }
    for (let short = 240; short <= 450; short++) {
      const resolution = [short, 640];
      const { sizePx } = recommendSize({ scene, resolution, font, catalog, platform: "视频号" });
      assert.ok(sizePx <= short * catalog.size_policy.resolution_rules.maxRatio[scene]);
      assert.equal(checkFontSize({ scene, sizePx, resolution, targets }).ok, true);
    }
  }
  assert.equal(checkFontSize({ scene: "字幕", sizePx: 34, resolution: [360, 640], targets }).ok, false);
});

async function rotatedSource(output) {
  const options = execFileSync(bins.ffmpeg, ["-hide_banner", "-h", "full"], { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  // New FFmpeg uses an input display-matrix override. Older versions write
  // the same matrix from the legacy stream metadata during an MP4 remux.
  const remux = /^\s*-display_rotation(?:\[|:|\s)/mu.test(options)
    ? ["-display_rotation:v:0", "90", "-i", input, "-c", "copy"]
    : ["-i", input, "-c", "copy", "-metadata:s:v:0", "rotate=90"];
  execFileSync(bins.ffmpeg, ["-v", "error", "-nostdin", "-n", ...remux, output], { stdio: "pipe", timeout: 30_000 });
  const facts = await probeMedia(output, { bins });
  assert.deepEqual([facts.width, facts.height], [640, 360]);
  assert.equal(Math.abs(facts.rotationDegrees) % 180, 90, "fixture must have a quarter-turn display matrix");
  assert.deepEqual([facts.displayWidth, facts.displayHeight], [360, 640]);
  assert.equal(facts.orientation, "portrait");
  return facts;
}

test("persistent text is optional, Unicode bounded and never accepts malformed or multiline requests", () => {
  assert.equal(validatePersistentSubtitleText(undefined), null);
  assert.equal(validatePersistentSubtitleText(null), null);
  assert.equal(validatePersistentSubtitleText("  完整文字🙂  "), "完整文字🙂");
  assert.equal(validatePersistentSubtitleText("🙂".repeat(120)), "🙂".repeat(120));
  for (const value of [true, 35, {}, "", "   ", "x".repeat(121), "前\n后", "\n前", "后\r", "a\t", "a\0", "a\u2028b", "\ud800"]) {
    assert.throws(() => validatePersistentSubtitleText(value), error => error.code === "bad_request");
  }
});
test("persistent clock covers the actual final video frame at centisecond precision, never a planned or audio clock", () => {
  assert.deepEqual(persistentSubtitleClock({ videoDuration: 35, duration: 99 }), {
    start: "0:00:00.00", end: "0:00:35.00", startSeconds: 0, endSeconds: 35,
    videoDuration: 35, videoDurationBasis: "video-stream-duration",
  });
  assert.equal(persistentSubtitleClock({ videoDuration: 59.999 }).end, "0:01:00.00");
  assert.equal(persistentSubtitleClock({ videoDuration: 1.251 }).endSeconds, 1.26);
  for (const probe of [null, { duration: 35 }, { videoDuration: null }, { videoDuration: 0 }, { videoDuration: -1 }, { videoDuration: Infinity }]) {
    assert.throws(() => persistentSubtitleClock(probe), error => error.code === "bad_media");
  }
});
test("persistent ASS escaping neutralizes user commands while preserving legacy default escaping", () => {
  const text = String.raw`文字{\an1} C:\new\N\h,🙂`;
  const escaped = escapePersistentSubtitleText(text);
  assert.equal(escaped, escapeAssText(text.replaceAll("\\", "\\\u2060")));
  assert.ok(!escaped.includes("\\N"));
  assert.equal(escapeAssText(String.raw`default\N`), String.raw`default\N`);
});
test("persistent requests reject title collision and missing actual input before creating any output directory", async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "persistent-validation-"));
  try {
    const outputDir = path.join(temporary, "must-not-exist");
    await assert.rejects(plan({ titleText: "装饰标题", persistentText: "完整文字", outputDir }), error => error.code === "bad_request");
    await assert.rejects(plan({ persistentText: "完整文字", resolution: [640, 360], duration: 35, outputDir }), error => error.code === "bad_media");
    await assert.rejects(exportSidecars({ persistentText: "完整文字", outputDir, cues: [cue()] }), error => error.code === "bad_request");
    await assert.rejects(callTool("subtitlewrite.plan", { persistent_text: "完整文字", duration_seconds: 35 }), error => error.code === "bad_media");
    assert.equal(fs.existsSync(outputDir), false);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

before(() => {
  if (!available) return;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subtitle-timeline-")));
  input = path.join(root, "source.mp4");
  execFileSync(bins.ffmpeg, ["-hide_banner", "-v", "error", "-n",
    "-f", "lavfi", "-i", "color=c=black:s=640x360:r=30:d=3",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
    "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", input], { stdio: "pipe", timeout: 30000 });
  sourceHash = sha(input);
  shortVideo = path.join(root, "short-video-long-audio.mp4");
  execFileSync(bins.ffmpeg, ["-hide_banner", "-v", "error", "-n",
    "-f", "lavfi", "-i", "color=c=black:s=640x360:r=30:d=1",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
    "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", shortVideo], { stdio: "pipe", timeout: 30000 });
  const proxy = path.join(root, "ffmpeg-without-fontselect.mjs");
  fs.writeFileSync(proxy, `#!${process.execPath}\nimport { spawnSync } from 'node:child_process';\nconst result = spawnSync(${JSON.stringify(bins.ffmpeg)}, process.argv.slice(2), { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });\nif (result.error) { process.stderr.write(String(result.error)); process.exit(70); }\nprocess.stdout.write(result.stdout ?? '');\nprocess.stderr.write((result.stderr ?? '').split('\\n').filter(line => !line.includes('fontselect:')).join('\\n'));\nprocess.exit(result.status ?? 71);\n`);
  fs.chmodSync(proxy, 0o755);
  suppressedBins = { ...bins, ffmpeg: proxy };
  const probeProxy = path.join(root, "ffprobe-without-video-duration.mjs");
  fs.writeFileSync(probeProxy, `#!${process.execPath}\nimport { spawnSync } from 'node:child_process';\nconst result = spawnSync(${JSON.stringify(bins.ffprobe)}, process.argv.slice(2), { encoding: 'utf8' });\nif (result.error) { process.stderr.write(String(result.error)); process.exit(70); }\nif (result.status !== 0) { process.stderr.write(result.stderr ?? ''); process.exit(result.status ?? 71); }\nconst doc = JSON.parse(result.stdout);\nfor (const stream of doc.streams ?? []) if (stream.codec_type === 'video') { delete stream.duration; delete stream.nb_frames; stream.avg_frame_rate = '0/0'; stream.r_frame_rate = '0/0'; }\nprocess.stdout.write(JSON.stringify(doc));\n`);
  fs.chmodSync(probeProxy, 0o755);
  unknownDurationBins = { ...bins, ffprobe: probeProxy };
});
after(() => {
  if (root) {
    assert.equal(sha(input), sourceHash, "original source bytes must be unchanged by every success and failure");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SRT rejects a malformed singleton block among valid cues", () => {
  assert.throws(() => parseSrt("1\n00:00:00,100 --> 00:00:01,100\n有效\n\n坏块\n"),
    error => error.code === "bad_srt");
});
test("SRT rejects minute or second overflow", () => {
  for (const time of ["00:60:00,100", "00:00:60,100"]) {
    assert.throws(() => parseSrt(`1\n${time} --> 01:00:01,100\n非法时间\n`),
      error => error.code === "bad_srt");
  }
});
test("ASS rejects truncated dialogue or invalid time fields", () => {
  for (const dialogue of ["Dialogue: 0,0:00:00.10", "Dialogue: 0,0:60:00.00,1:00:01.00,Sub,,0,0,0,,内容",
    "Dialogue: 0,0:00:00.10,0:00:01.10,,,0,0,0,,内容"]) {
    assert.throws(() => parseAssEvents(dialogue), error => error.code === "bad_srt");
  }
});
test("ASS centisecond serialization carries at a minute or hour boundary", () => {
  assert.equal(srtSecondsToAss(59.999), "0:01:00.00");
  assert.equal(srtSecondsToAss(3599.999), "1:00:00.00");
  for (const seconds of [NaN, Infinity, -1]) assert.throws(() => srtSecondsToAss(seconds),
    error => error.code === "bad_srt");
});
mediaTest("container audio duration cannot authorize a cue after the final video frame", async () => {
  const facts = await probeMedia(shortVideo, { bins });
  assert.equal(facts.videoDuration, 1);
  assert.ok(facts.duration >= 3);
  await assert.rejects(renderWithSubtitles({ ...common(), input: shortVideo,
    output: outputFor("outside-short-video"), cues: [cue("0:00:02.00", "0:00:02.50")] }),
    error => error.code === "bad_srt");
});
mediaTest("unknown video duration is not filled from the audio container duration", async () => {
  const facts = await probeMedia(input, { bins: unknownDurationBins });
  assert.equal(facts.videoDuration, null);
  await assert.rejects(renderWithSubtitles({ ...common(), bins: unknownDurationBins,
    output: outputFor("unknown-video-duration"), cues: [cue()] }), error => error.code === "bad_media");
});

mediaTest("subtitle burn rejects every cue wholly after the actual video", async () => {
  const output = outputFor("outside-subtitle");
  await assert.rejects(renderWithSubtitles({ ...common(), output, cues: [cue("0:00:10.00", "0:00:11.00")] }),
    error => error.code === "bad_srt");
  assert.equal(fs.existsSync(output), false);
});
mediaTest("subtitle burn rejects mixed valid and invalid cues without dropping text", async () => {
  const output = outputFor("mixed-subtitle");
  await assert.rejects(renderWithSubtitles({ ...common(), output, cues: [cue(), cue("0:00:10.00", "0:00:11.00")] }),
    error => error.code === "bad_srt");
  assert.equal(fs.existsSync(output), false);
});
mediaTest("subtitle burn rejects a cue that crosses the video end", async () => {
  await assert.rejects(renderWithSubtitles({ ...common(), output: outputFor("crossing-subtitle"),
    cues: [cue("0:00:02.50", "0:00:03.50")] }), error => error.code === "bad_srt");
});
mediaTest("subtitle burn rejects a zero duration event", async () => {
  await assert.rejects(renderWithSubtitles({ ...common(), output: outputFor("zero-subtitle"),
    cues: [cue("0:00:01.00", "0:00:01.00")] }), error => error.code === "bad_srt");
});
mediaTest("title and karaoke use the same video timeline contract", async () => {
  await assert.rejects(renderTitle({ ...common(), output: outputFor("outside-title"), titleText: "标题", titleDurationSec: 4 }),
    error => error.code === "bad_srt");
  await assert.rejects(renderKaraoke({ ...common(), output: outputFor("outside-karaoke"),
    cues: [cue("0:00:10.00", "0:00:11.00")] }), error => error.code === "bad_srt");
});
mediaTest("default title fits the actual video while explicit zero duration fails", async () => {
  const output = outputFor("default-short-title");
  const report = await renderTitle({ ...common(), input: shortVideo, output, titleText: "短片标题" });
  assert.ok(report.textTimeline.last <= 1.01);
  assert.equal(report.output.hash, sha(output));
  await assert.rejects(renderTitle({ ...common(), output: outputFor("zero-title"), titleText: "标题", titleDurationSec: 0 }),
    error => error.code === "bad_srt");
});
mediaTest("sticker rejects a valid hold entirely after the video", async () => {
  await assert.rejects(renderSticker({ ...common(), output: outputFor("outside-sticker"),
    stickers: [{ text: "贴纸", start: 10, end: 12, x: 0.5, y: 0.3 }] }), error => error.code === "bad_srt");
});
mediaTest("danmaku rejects an item starting at or after the video end", async () => {
  for (const at of [3, 10]) {
    const output = outputFor(`outside-danmaku-${at}`);
    await assert.rejects(renderDanmaku({ ...common(), output, items: [{ at, mode: "top", text: "弹幕" }] }),
      error => error.code === "bad_srt");
    assert.equal(fs.existsSync(output), false);
  }
});
mediaTest("danmaku does not discard an invalid item under an explicit density limit", async () => {
  await assert.rejects(renderDanmaku({ ...common(), output: outputFor("mixed-danmaku"), maxConcurrent: 1,
    items: [{ at: 0.1, text: "有效", mode: "top" }, { at: 10, text: "越界", mode: "top" }] }),
  error => error.code === "bad_srt");
});
mediaTest("missing actual render fontselect remains unverified and deletes the output", async () => {
  for (const kind of ["subtitle", "danmaku"]) {
    const output = outputFor(`unverified-font-${kind}`);
    const request = { ...common(), bins: suppressedBins, output };
    await assert.rejects(kind === "subtitle"
      ? renderWithSubtitles({ ...request, cues: [cue()] })
      : renderDanmaku({ ...request, items: [{ at: 0.1, text: "弹幕", mode: "top" }] }),
    error => error.code === "verify_failed");
    assert.equal(fs.existsSync(output), false);
  }
});
mediaTest("real subtitle and natural clipped danmaku render with bound receipts", async () => {
  const subtitleOutput = outputFor("valid-subtitle");
  const report = await renderWithSubtitles({ ...common(), output: subtitleOutput, cues: [cue()] });
  assert.equal(report.checks.timeline_within_video, true);
  assert.equal(report.checks.source_bytes_unchanged, true);
  assert.equal(report.fontResolution.allFromFontsDir, true);
  assert.ok(report.fontResolution.selections.length > 0);
  assert.equal(report.sourceSha256, sourceHash);
  assert.equal(report.assSha256, sha(report.assPath));
  assert.equal(report.output.hash, sha(subtitleOutput));
  for (const mode of ["top", "scroll"]) {
    const output = outputFor(`valid-danmaku-${mode}`);
    const danmaku = await renderDanmaku({ ...common(), output, items: [{ at: 0.1, text: "真实弹幕", mode }] });
    assert.equal(danmaku.checks.timeline_within_video, true);
    assert.equal(danmaku.sourceSha256, sourceHash);
    assert.equal(danmaku.assSha256, sha(danmaku.assPath));
    assert.ok(danmaku.fontResolution.selections.length > 0);
    execFileSync(bins.ffmpeg, ["-v", "error", "-xerror", "-i", output, "-f", "null", "-"], { stdio: "pipe", timeout: 30000 });
  }
  execFileSync(bins.ffmpeg, ["-v", "error", "-xerror", "-i", subtitleOutput, "-f", "null", "-"], { stdio: "pipe", timeout: 30000 });
});
mediaTest("source aliases are rejected before FFmpeg can truncate the original", async () => {
  for (const alias of ["hardlink", "symlink"]) {
    const output = outputFor(`source-${alias}`);
    if (alias === "hardlink") fs.linkSync(input, output); else fs.symlinkSync(input, output);
    await assert.rejects(renderWithSubtitles({ ...common(), output, cues: [cue()] }),
      error => error.code === "overwrite_source_forbidden");
    assert.equal(sha(input), sourceHash);
    fs.unlinkSync(output);
  }
});
mediaTest("rotated source metadata uses display axes for actual subtitle and danmaku rendering", async () => {
  const rotated=outputFor("rotated-source");
  await rotatedSource(rotated);
  const before=sha(rotated);
  for(const mode of ["subtitle","danmaku"]){
    const output=outputFor(`rotated-${mode}`),request={...common(),input:rotated,output};
    const report=mode==="subtitle"?await renderWithSubtitles({...request,cues:[cue()]}):await renderDanmaku({...request,items:[{at:0.1,text:"旋转弹幕",mode:"top"}]});
    if (mode === "subtitle") assert.equal(report.checks.layout_ok, true);
    assert.equal(report.checks.resolution_preserved,true);const rendered=await probeMedia(output,{bins});
    assert.deepEqual([rendered.width,rendered.height],[360,640]);assert.equal(sha(rotated),before);
    execFileSync(bins.ffmpeg,["-v","error","-xerror","-i",output,"-f","null","-"],{stdio:"pipe",timeout:30000});
  }
});

mediaTest("soft subtitle mux rejects video and subtitle aliases before any source bytes change", async () => {
  const subtitles=path.join(root,"alias-source.srt");fs.writeFileSync(subtitles,"1\n00:00:00,100 --> 00:00:01,100\n原始字幕\n");
  const subtitleHash=sha(subtitles);
  for(const source of [input,subtitles]) for(const alias of ["hardlink","symlink"]){
    const output=outputFor(`softmux-${source===input?"video":"subtitle"}-${alias}`);
    if(alias==="hardlink")fs.linkSync(source,output);else fs.symlinkSync(source,output);
    await assert.rejects(softMux({input,output,subtitles:[{path:subtitles}],bins}),error=>error.code==="overwrite_source_forbidden");
    assert.equal(sha(input),sourceHash);assert.equal(sha(subtitles),subtitleHash);fs.unlinkSync(output);
  }
});
mediaTest("soft subtitle mux preserves rotated coded axes, display axes and encoded video packets", async () => {
  const rotated=outputFor("softmux-rotated-source"),output=outputFor("softmux-rotated-output");
  const sourceFacts=await rotatedSource(rotated);
  const subtitles=path.join(root,"rotated-softmux.srt");fs.writeFileSync(subtitles,"1\n00:00:00,100 --> 00:00:01,100\n旋转字幕\n");
  const before=sha(rotated),subtitleHash=sha(subtitles);
  const report=await softMux({input:rotated,output,subtitles:[{path:subtitles}],bins});
  assert.ok(report.checks.every(check=>check.ok!==false));const outputFacts=await probeMedia(output,{bins});
  for(const key of ["width","height","displayWidth","displayHeight","rotationDegrees","videoCodec"])assert.equal(outputFacts[key],sourceFacts[key],key);
  const packetHash=file=>execFileSync(bins.ffmpeg,["-v","error","-i",file,"-map","0:v:0","-c","copy","-f","hash","-hash","sha256","-"],{encoding:"utf8",timeout:30000}).trim();
  assert.equal(packetHash(output),packetHash(rotated));assert.equal(sha(rotated),before);assert.equal(sha(subtitles),subtitleHash);
  execFileSync(bins.ffmpeg,["-v","error","-xerror","-i",output,"-f","null","-"],{stdio:"pipe",timeout:30000});
});

mediaTest("persistent plan uses an actual 35-second video through the last frame and never substitutes the planned duration", async () => {
  const actual = outputFor("actual-35-seconds");
  execFileSync(bins.ffmpeg, ["-hide_banner", "-v", "error", "-n", "-f", "lavfi", "-i",
    "color=c=black:s=640x360:r=10:d=35", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", actual],
  { stdio: "pipe", timeout: 30000 });
  const before = sha(actual);
  const outcome = await plan({ ...common(), input: actual, duration: 99, persistentText: "赛道专用 不可上路",
    cues: [cue()], outputDir: path.join(root, "actual-35-plan") });
  assert.equal(outcome.persistentText.videoDuration, 35);
  assert.equal(outcome.persistentText.start, "0:00:00.00");
  assert.equal(outcome.persistentText.end, "0:00:35.00");
  assert.equal(outcome.persistentText.readback, true);
  assert.equal(outcome.persistentText.layout.ink.fontResolvedFromFontsDir, true);
  assert.equal(parseAssEvents(outcome.assText).filter(event => event.style === "Title").length, 1);
  assert.equal(sha(actual), before);
  await assert.rejects(plan({ ...common(), bins: unknownDurationBins, persistentText: "持续文字",
    outputDir: path.join(root, "unknown-persistent") }), error => error.code === "bad_media");
  assert.equal(fs.existsSync(path.join(root, "unknown-persistent")), false);
});
