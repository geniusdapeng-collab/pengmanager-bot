#!/usr/bin/env tsx
/**
 * edit-post —— 把「视频AI剪辑」的成片**交回 AI 视频既有后期链路**执行正式后期。
 *
 * 分工（这是 2026-10-10 复盘后的口径修正）：
 *   · `edit:assemble` = 本地粗剪：逐段裁切 + 归一化 + 拼接，产出"画面母版"，用于快速预览与迭代；
 *   · `edit:post`     = 正式后期：调用 **post-bridge（既有后期工位）**，一次产出——
 *                     干净母版 → 旁挂字幕/弹幕轨（srt/ass/vtt + 清单）→ 逐变体调色（LUT 配方）
 *                     → 逐变体配乐（曲库 + 让位 + 响度）→ 逐变体封面 + 文案包 → 软字幕轨版
 *                     → 交付清单 + 工程文件（film-project.json，供本地返修）。
 *
 * 为什么必须有这一步（事故复盘）：粗剪直接当交付，等于绕过了调色/封面/多风格/字幕交付规范，
 * 片子看起来"就是素材拼起来"。剪辑管线的价值是"把素材看懂并重组"，**交付质量仍然依赖既有后期链路**。
 *
 * 用法：
 *   pnpm edit:post -- --timeline <film.timeline.json> --out-dir <交付目录>
 *     [--variants warm-story,clean-tech,bold-promo] [--subtitle <字幕.srt>]
 *     [--analysis <probe.json>]…（封面自动取帧与分段调色投票用）
 *     [--bgm-section auto|climax|calm|full] [--bgm-cut-driven]
 *     [--title "标题"] [--cover-title "封面标题"] [--hook "一句话钩子"] [--platform "微信视频号"]
 *     [--width <显式宽> --height <显式高>] [--allow-downscale] [--fps 30] [--crf 16] [--no-burn-subtitles] [--json]
 *     [--transitions hard|pack|declared|auto] [--transitions-easing native|smooth]
 *     [--transition-pack documentary|vlog|fast_cut|information]
 *     [--rhythm-profile natural|fast-cut|cinematic] [--rhythm-plan <实际源区间与呼吸点.json>]
 *     [--clarity auto|off|light|medium|strong]
 *
 *   字幕形态默认口径（2026-10-12 客户实测事故后改为默认烧字）：
 *     提供 `--subtitle` 时**默认产出烧字形态**（成片自带字幕，任何播放器/预览器直接可见）；
 *     需要纯软字幕轨（剪辑/平台字幕轨）时显式 `--no-burn-subtitles`。
 *     同时提供 `--danmaku` 时，字幕和弹幕共用同一份 ASS、只编码一次（2026-10-18）；
 *     1080P 使用 libx264 medium/CRF16，UHD 使用 medium/CRF14。
 *     背景：macOS 的 Quick Look/QuickTime 默认不会自动打开软字幕轨（AVFoundation 自动选择实测为「无」），
 *     交付「软字幕轨」文件给他人时，对方看到的成片"没有字幕"。
 *   输出分辨率默认**跟随素材原生分辨率**（取与目标画幅一致的最大素材档位；4K 素材 → 3840×2160，
 *   清晰度档随之推导为 uhd）。显式 `--width/--height` **低于原生档位时 fail closed**：必须再加
 *   `--allow-downscale`（仅用于预览/低配发布），判定与缩放比写进 delivery-manifest.resolution
 *   （2026-10-11 产品所有者口径 + 当日生产事故复盘：显式 1080×1920 曾把 4K 交付静默降档）。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  describeReframePlan, describeTransitionPlan, planAssembly, planCoverMoment, planCoverMoments, planSegmentColor, planToPerCut, planTransitions,
  decideOutputResolution, resolveTimelineSourcePaths, validateEditTimeline, planClarity, type EditTimeline, type PostAnalysisDoc,
} from "../../packages/video-studio/src/edit/index.js";
import { writeEditReviews, type PostInspection } from "./lib/edit-film-review.mts";
import { measureClipClarity } from "./lib/clarity-measure.mts";
import { scanBestFrame } from "./lib/frame-scan.mts";
import { DANMAKU_PUBLISH_NOTE, resolveBurnSubtitles } from "./lib/delivery-forms.mts";
import { inspectEditedRhythm, assertEditedSourcesPreserved } from "./lib/edit-rhythm.mts";
import { preflightRhythmTimeline, verifyRhythmMusic, verifyRhythmSubtitle, installRhythmPostOverrides, resolveRhythmPhysicalPath, assertRhythmOutputOutsideMusicLibraries, rhythmMusicLibraryRoots, rhythmPathIsWithin, inspectRhythmOutputs } from "./lib/edit-rhythm-media.mts";
import { timelineRhythmDigest } from "../../packages/video-studio/src/edit/rhythm-director.js";
import type { RhythmPlanInput, RhythmProfile } from "../../packages/video-studio/src/rhythm-plan.js";

const REPO_ROOT = resolve(import.meta.dirname ?? process.cwd(), "../..");
const FFMPEG = process.env.WL_FFMPEG ?? "ffmpeg";
const FFPROBE = process.env.WL_FFPROBE ?? "ffprobe";

const flag = (name: string) => process.argv.includes(name);
function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(name);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}
const abs = (p: string) => (isAbsolute(p) ? p : resolve(REPO_ROOT, p));

function run(bin: string, args: string[], env?: NodeJS.ProcessEnv): void {
  try {
    execFileSync(bin, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
  } catch (err) {
    const failure = err as { stderr?: string; message?: string };
    const detail = (failure.stderr || failure.message || "").toString().split("\n").slice(-6).join(" | ");
    throw new Error(`${bin} 执行失败：${detail}`);
  }
}

/** 素材原生分辨率探测（输出分辨率默认跟随素材，避免把 4K 素材降成 1080p）。 */
function probeVideoSize(file: string): { width: number; height: number; rotationDegrees: number } | null {
  try {
    const out = execFileSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_streams", "-of", "json", file], { encoding: "utf8" });
    const stream = JSON.parse(out).streams?.[0];
    const rotationDegrees = Number(stream?.side_data_list?.find((entry: { rotation?: number }) => Number.isFinite(entry.rotation))?.rotation ?? stream?.tags?.rotate ?? 0);
    return Number.isInteger(stream?.width) && Number.isInteger(stream?.height) && stream.width > 0 && stream.height > 0
      ? { width: stream.width, height: stream.height, rotationDegrees } : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const timelinePath = arg("--timeline");
  const outDirArg = arg("--out-dir");
  if (!timelinePath || !outDirArg) {
    throw new Error("用法：pnpm edit:post -- --timeline <film.timeline.json> --out-dir <交付目录>");
  }
  const timelineFile = abs(timelinePath);
  if (!existsSync(timelineFile)) throw new Error(`时间轴不存在：${timelineFile}`);
  const outDir = abs(outDirArg);
  const ownerMusicPack = join(homedir(), "Downloads/1200可商用纯音乐");
  const bgmPack = abs(arg("--bgm-pack", ownerMusicPack));
  assertRhythmOutputOutsideMusicLibraries(outDir, rhythmMusicLibraryRoots(REPO_ROOT, bgmPack));
  const timeline = resolveTimelineSourcePaths(JSON.parse(readFileSync(timelineFile, "utf8")) as EditTimeline, dirname(timelineFile));
  const validation = validateEditTimeline(timeline);
  if (!validation.ok) {
    const failed = validation.checks.filter((c) => c.hard && !c.pass).map((c) => `${c.id}：${c.detail}`);
    throw new Error(`时间轴未通过契约校验，拒绝进入后期（${failed.length} 项硬失败）：\n  - ${failed.join("\n  - ")}`);
  }

  const declaredRhythmFile = arg("--rhythm-plan", "");
  const declaredRhythm = declaredRhythmFile ? JSON.parse(readFileSync(abs(declaredRhythmFile), "utf8")) as RhythmPlanInput
    : (timeline as EditTimeline & { rhythmPlan?: RhythmPlanInput }).rhythmPlan ?? null;
  const rhythmProfile = arg("--rhythm-profile", declaredRhythm?.profile ?? "natural") as RhythmProfile;
  if (!["natural", "fast-cut", "cinematic"].includes(rhythmProfile)) throw new Error("--rhythm-profile 只接受 natural / fast-cut / cinematic");
  const { direction } = await preflightRhythmTimeline({ timeline, declared: declaredRhythm, profile: rhythmProfile, ffprobe: FFPROBE });
  if (direction) {
    if (Number(arg("--fps", String(timeline.target.fps))) !== timeline.target.fps || arg("--transitions", "declared") !== "declared") throw new Error("RHYTHM_DIRECTION_CHANGED: 帧率与声明转场必须保持编译时钟");
    if (direction.music) {
      if (arg("--bgm") === "agent" || flag("--bgm-cut-driven") || flag("--bgm-section") && arg("--bgm-section") !== "full") throw new Error("RHYTHM_MUSIC_INTENT_CONFLICT: 卡点音乐已固定，不能在后期重新选曲或变速选段");
      await verifyRhythmMusic(direction.music, FFMPEG, FFPROBE);
    }
    if (arg("--subtitle")) await verifyRhythmSubtitle(timeline, abs(arg("--subtitle")));
  }
  if (existsSync(join(outDir, "delivery-manifest.json"))) throw new Error("交付目录已有工程；请使用新版本目录");
  if (existsSync(outDir) && readdirSync(outDir).length && !flag("--clean")) throw new Error("RHYTHM_OUTPUT_NOT_EMPTY: 使用新的输出目录，失败目录仅可显式 --clean 后重试");
  const inputFiles = [timelineFile, ...timeline.sources.map(source => source.path),
    ...(direction?.music ? [direction.music.path, direction.music.source.path] : [])];
  for (let i = 0; i < process.argv.length; i++) if (["--analysis", "--subtitle", "--rhythm-plan", "--danmaku", "--color-map", "--style-overrides"].includes(process.argv[i]!) && process.argv[i + 1]) inputFiles.push(abs(process.argv[i + 1]!));
  const realOutput = resolveRhythmPhysicalPath(outDir);
  for (const input of inputFiles) {
    const realInput = resolveRhythmPhysicalPath(input);
    if (rhythmPathIsWithin(realOutput, realInput)) throw new Error("RHYTHM_OUTPUT_SOURCE_ALIAS: 输出目录不能包含本次输入素材、字幕或计划");
  }
  const inheritedVariants = process.env.WORKLOOM_POST_VARIANT_DIR;
  if (inheritedVariants) {
    const target = resolveRhythmPhysicalPath(inheritedVariants);
    const root = resolveRhythmPhysicalPath(outDir);
    if (root === target || !rhythmPathIsWithin(root, target)) throw new Error("RHYTHM_OVERRIDE_PATH_ESCAPE: 配方覆盖目录必须属于本次输出");
  }
  if (rhythmProfile === "fast-cut" && arg("--transitions", "declared") === "pack") throw new Error("快剪不能使用整段 legacy 配方转场；请用声明切点或 hard");

  /**
   * `--clean`：清理上一次**失败**的交付目录（只在没有 delivery-manifest.json 时允许）。
   * 为什么需要：post-bridge 的产物写入用独占创建（`wx`），失败重试会被残留文件挡住；
   * 已完成的交付目录（有清单）一律拒绝清理——那是成果，不许覆盖。
   */
  if (flag("--clean")) {
    const manifest = join(outDir, "delivery-manifest.json");
    if (existsSync(manifest)) {
      throw new Error(`交付目录已完成（存在 delivery-manifest.json）：${outDir}；如需返修请改用新版本目录`);
    }
    const protectedFiles = [timelineFile, ...(timeline.sources ?? []).map((source) => String(source.path ?? "")),
      ...(direction?.music ? [direction.music.path, direction.music.source.path] : []),
      ...(arg("--subtitle") ? [abs(arg("--subtitle")) + ".rhythm.json"] : [])];
    const inputOptions = new Set(["--analysis", "--subtitle", "--rhythm-plan", "--danmaku", "--color-map", "--style-overrides"]);
    for (let index = 0; index < process.argv.length; index += 1) {
      if (inputOptions.has(process.argv[index]!) && process.argv[index + 1]) protectedFiles.push(abs(process.argv[index + 1]!));
    }
    const realOut = resolveRhythmPhysicalPath(outDir);
    for (const file of protectedFiles.filter(Boolean)) {
      const selected = resolve(file), real = resolveRhythmPhysicalPath(selected);
      if (rhythmPathIsWithin(resolve(outDir), selected) || rhythmPathIsWithin(realOut, real)) throw new Error(`--clean 禁止删除包含本次原素材或输入文件的目录：${file}`);
    }
    if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
  }
  mkdirSync(outDir, { recursive: true });
  if (direction) writeFileSync(join(outDir, "rhythm-direction-required.json"), JSON.stringify({ schemaVersion: "workloom.video-edit/rhythm-required/v1", timelineSha256: direction.timelineSha256, decision: direction }, null, 2) + "\n", { flag: "wx" });

  /**
   * 素材解析结果（`--analysis <probe.json>`，可重复）：供两条自动决策使用——
   *   · 封面取帧：优先吃关键帧候选（composition_best / emotion_peak）；
   *   · 分段调色：吃镜头理解的调色建议/场景类型/情绪效价。
   * 不传也能跑（回退配方默认），但会把 `--segment-color` 降级为关键词投票。
   */
  const analyses: PostAnalysisDoc[] = [];
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] === "--analysis" && process.argv[index + 1]) {
      const file = abs(process.argv[index + 1]!);
      if (!existsSync(file)) throw new Error(`解析结果不存在：${file}`);
      analyses.push(JSON.parse(readFileSync(file, "utf8")) as PostAnalysisDoc);
    }
  }

  /**
   * 输出分辨率口径（2026-10-11 产品所有者）：**默认跟随素材原生分辨率**——取与目标画幅一致、
   * 面积最大的素材档位（4K 素材默认输出 3840×2160，不再由管线"自行降低分辨率"）；
   * 只有显式传 `--width/--height` 才覆盖。素材规格未知时拒绝正式交付。
   */
  const explicitWidth = arg("--width", "");
  const explicitHeight = arg("--height", "");
  const sourceSizes = (timeline.sources ?? []).map((source) => {
    /** 时间轴源字段是 `path`（EditTimelineSource）；兼容历史 `file` 写法。 */
    const rawPath = String((source as { path?: string }).path ?? (source as { file?: string }).file ?? "");
    const file = rawPath ? abs(rawPath) : "";
    const size = file && existsSync(file) ? probeVideoSize(file) : null;
    return { sourceId: source.sourceId, file, width: size?.width ?? null, height: size?.height ?? null, rotationDegrees: size?.rotationDegrees ?? 0 };
  });
  /**
   * 口径判定收敛到纯函数 `decideOutputResolution`（packages/video-studio/src/edit/output-resolution.ts）：
   * 默认跟随素材原生分辨率；显式降到原生以下必须 `--allow-downscale`（fail closed）。
   */
  const resolutionDecision = decideOutputResolution({
    targetAspectRatio: timeline.target?.aspectRatio ?? null,
    sources: sourceSizes,
    explicit: { width: explicitWidth, height: explicitHeight },
    allowDownscale: flag("--allow-downscale"),
    quality: arg("--quality", ""),
  });
  if (resolutionDecision.hardFailures.length) {
    throw new Error(`输出分辨率未通过产品口径（fail closed）：\n  - ${resolutionDecision.hardFailures.join("\n  - ")}`);
  }
  const { width, height, quality } = resolutionDecision;
  const resolutionPolicy = resolutionDecision.policy;
  for (const note of resolutionDecision.advisories) console.log(`⚠ 分辨率咨询项：${note}`);
  const fps = Number(arg("--fps", String(timeline.target?.fps ?? 30)));
  const crf = Number(arg("--crf", "16"));
  console.log(`分辨率：${width}×${height}（${resolutionPolicy}）· 清晰度档 ${quality} · ${fps}fps`);
  if (resolutionDecision.downscale) {
    console.log(`· 显式降分辨率已声明放行：素材 ${resolutionDecision.sourceBest?.width}×${resolutionDecision.sourceBest?.height} → 输出 ${width}×${height}（${resolutionDecision.scaleVersusSource}×）`);
  }
  const variants = arg("--variants", "warm-story,clean-tech,bold-promo").split(",").map((v) => v.trim()).filter(Boolean);
  const clarityMode = arg("--clarity", "auto");
  if (!["auto", "off", "light", "medium", "strong"].includes(clarityMode)) {
    throw new Error("--clarity 只接受 auto/off/light/medium/strong");
  }
  /**
   * 转场口径（2026-10-11 升级为四档）：
   *   · hard（显式覆盖）：全部硬切；
   *   · pack：沿用变体配方里的整段转场（legacy 兼容：warm-story=fade 经黑场、clean-tech=hard、bold-promo=xfade）；
   *   · declared（默认）：只渲染剪辑脚本声明的 `transitionIn`（未声明处硬切）；
   *   · auto：声明优先 + 场景组切换处按节奏档案自动补（叙事片推荐；组内保持硬切）。
   * declared/auto 的计划由 `packages/video-studio/src/edit/transitions.ts` 纯函数产出，
   * 交给 post-bridge 逐刀渲染（变体配方再用 intentMap 决定各风格的观感）。
   */
  const transitionsMode = (() => {
    const value = arg("--transitions", "declared");
    if (value !== "hard" && value !== "pack" && value !== "declared" && value !== "auto") {
      throw new Error("--transitions 只接受 hard / pack / declared / auto");
    }
    return value;
  })();
  const transitionsEasing = (() => {
    const value = arg("--transitions-easing", "native");
    if (value !== "native" && value !== "smooth") throw new Error("--transitions-easing 只接受 native / smooth");
    return value;
  })();
  const transitionPack = arg("--transition-pack", timeline.pacing?.profile ?? "documentary");
  const transitionPlan = transitionsMode === "declared" || transitionsMode === "auto"
    ? planTransitions({
      segments: (timeline.segments ?? []).map((segment) => ({
        segmentId: segment.segmentId,
        groupId: segment.groupId ?? null,
        durationSeconds: segment.durationSeconds,
        transitionIn: segment.transitionIn ?? null,
        motive: segment.motive ?? null,
      })),
      mode: transitionsMode,
      pack: transitionPack as Parameters<typeof planTransitions>[0]["pack"],
      pacing: timeline.pacing ?? null,
      fps: timeline.target?.fps ?? 30,
      easing: transitionsEasing,
    })
    : null;
  if (transitionPlan) {
    for (const line of describeTransitionPlan(transitionPlan)) console.log(line);
  }
  /**
   * 分段调色（`--segment-color`）：把"家里暖 / 城市冷"落到**片段级**，而不是全片一个 LUT。
   * 做法：先按时间轴的场景组给每段预调色（warm-film / cool-technical，带强度混合），再交给后期装配；
   * 同时生成一个 `segmented-story` 变体配方（关掉变体自带的统一调色，避免二次调色），随本次交付一起出。
   */
  const segmentColor = flag("--segment-color");
  /**
   * 逐镜显式调色（`--color-map <json>`，2026-10-13 客户反馈"某些镜头太灰/太暗"）：
   * 与 `--segment-color` 的"内容投票"不同，这里由调用方**逐段指定** profile / LUT / 强度 / 校正
   * （`corrections` 走 color-bridge 口径：normalize / colorTemperature / colorBalance / curves / eq）。
   * 语义是**校正级（恒 100%）**：作用在共享片段上、所有变体都吃到——灰雾/欠曝是素材级问题，
   * 不是某一变体的观感；变体自己的 look 仍按配方叠加。未列出的段落保持原样（宁少不滥）。
   */
  const colorMapPath = arg("--color-map", "");
  type ColorMapEntry = { profile?: string; lut?: string; intensity?: number; corrections?: Record<string, unknown>; note?: string };
  const colorMap: Record<string, ColorMapEntry> | null = colorMapPath
    ? JSON.parse(readFileSync(abs(colorMapPath), "utf8")) as Record<string, ColorMapEntry>
    : null;
  /**
   * 实体级局部调色（`--entity-color`）：每个变体最终 look 后加一层按实体的保守调整——
   * 人像美白（肤色去黄提亮）只作用在人物掩膜内，食物暖黄只作用在食物掩膜内；
   * 同镜人物+食物时分别作用、互不串色（客户 2026-10-11 口径）。
   * 掩膜来自 macOS Vision（scripts/tools/vision-entity.swift），非 macOS / 无证据时如实降级。
   */
  const entityColor = flag("--entity-color");
  /**
   * 配乐 agent（`--bgm agent`）：把"选曲"交给配乐岗，而不是让变体配方按风格名随手取一首。
   * 流程：① 给本地大曲库（`--bgm-pack`，默认 ~/Downloads/1200可商用纯音乐，按情绪/题材文件夹打标）
   * 生成 tracks.json 索引 → ② 用 bgm-bridge 的 findTracks 按变体风格匹配候选（许可必须可商用）
   * → ③ 选定曲目写进变体覆盖配方（bgm.trackId），后续混音仍由配乐工位执行与复检。
   */
  const bgmAgent = timeline.audioDesign.bgm?.needed !== false && !direction?.music && arg("--bgm", "pack") === "agent";
  const bgmAgentReceipt: Array<Record<string, unknown>> = [];
  const subtitlePath = arg("--subtitle") ? abs(arg("--subtitle")) : null;
  if (subtitlePath && !existsSync(subtitlePath)) throw new Error(`字幕文件不存在：${subtitlePath}`);
  /**
   * 烧字默认口径（2026-10-12）：有字幕就默认烧（见文件头注）。`--no-burn-subtitles` 退回纯软字幕轨。
   * 保留 `--burn-subtitles` 开关做兼容——显式传入与默认行为一致。
   */
  const burnSubtitles = resolveBurnSubtitles({
    subtitleProvided: Boolean(subtitlePath),
    burnFlag: flag("--burn-subtitles"),
    noBurnFlag: flag("--no-burn-subtitles"),
  });
  const platform = arg("--platform", timeline.target?.platform ?? "微信视频号");
  const title = arg("--title", timeline.filmId ?? timeline.timelineId);
  const coverTitle = arg("--cover-title", title);
  const hook = arg("--hook", "");

  /**
   * 二次构图（取景轨道，T-2026-1011-0008）：
   *   off（默认）= 完全沿用现状；declared = 渲染时间轴声明的 reframe/legacy punchIn；
   *   auto = 声明优先 + 未声明段落给确定性呼吸感微推（主体跟随要等 P1 分析站）。
   * 填充：pad（兼容）/cover（横转竖推荐）/blur/brand；预算：默认 1.5 上限，`budget` = 只做无损。
   */
  const reframeMode = arg("--reframe", "off");
  if (!["off", "declared", "auto"].includes(reframeMode)) throw new Error("--reframe 只接受 off / declared / auto");
  const reframeFill = arg("--reframe-fill", "pad");
  if (!["pad", "cover", "blur", "brand"].includes(reframeFill)) throw new Error("--reframe-fill 只接受 pad / cover / blur / brand");
  const reframeMaxZoomRaw = arg("--reframe-max-zoom", "1.5");
  const reframeMaxZoom: number | "budget" = reframeMaxZoomRaw === "budget" ? "budget" : Number(reframeMaxZoomRaw);
  if (reframeMaxZoom !== "budget" && (!Number.isFinite(reframeMaxZoom) || reframeMaxZoom < 1 || reframeMaxZoom > 3)) {
    throw new Error("--reframe-max-zoom 只接受 1–3 的数字或 budget（只做无损）");
  }
  const reframeEasingRaw = arg("--reframe-easing", "smooth");
  if (!["native", "smooth", "linear", "ease-in-out"].includes(reframeEasingRaw)) {
    throw new Error("--reframe-easing 只接受 native / smooth / linear / ease-in-out");
  }
  const reframeEasing = reframeEasingRaw === "native" ? "linear" : (reframeEasingRaw as "smooth" | "linear" | "ease-in-out");
  /** 全局一键推近（只作用于未声明 reframe 的段落）：`--reframe-scale 1.0,1.15` */
  const reframeScaleArg = arg("--reframe-scale", "");
  const reframeDefaultScale = reframeScaleArg
    ? (() => {
      const [from, to] = reframeScaleArg.split(",").map((value) => Number(value.trim()));
      if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error("--reframe-scale 格式：from,to（例 1.0,1.15）");
      return { from, to };
    })()
    : null;
  const sourceSizeBySourceId = new Map(sourceSizes
    .filter((entry) => entry.width && entry.height)
    .map((entry) => [entry.sourceId, { width: entry.width as number, height: entry.height as number }]));
  const reframeSourceSizes: Record<string, { width: number; height: number }> = {};
  for (const segment of timeline.segments ?? []) {
    const size = sourceSizeBySourceId.get(segment.sourceId);
    if (size) reframeSourceSizes[segment.segmentId] = size;
  }
  const reframeOptions = reframeMode === "off"
    ? null
    : { mode: reframeMode as "declared" | "auto", fill: reframeFill as "pad" | "cover" | "blur" | "brand", maxZoom: reframeMaxZoom, easing: reframeEasing, sourceSizes: reframeSourceSizes, defaultScale: reframeDefaultScale };

  // Optional desktop libraries may be absent in a server or fresh installation.
  // Stem processors require each declared root to be a real directory.
  const optionalMusicRoots = [bgmPack, join(homedir(), ".workloom-bgm")].filter((directory) => {
    try {
      if (!statSync(directory).isDirectory()) throw new Error(`本地曲库根不是目录：${directory}`);
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
      throw error;
    }
  });
  const jailRoots = [
    REPO_ROOT,
    outDir,
    /**
     * 配乐工位的本地曲库是"用户资产"，天然在仓外（~/Downloads/…、~/.workloom-bgm）：
     * 不把它加进 BGM 白名单时，`loadAllLocalTracks` 选出的曲目会被路径监狱拦下
     * （实机：bgmPath 越出允许目录），"本地 1034 首大库优先"实际不可用。
     */
    ...optionalMusicRoots,
    ...new Set(timeline.sources.map((source) => dirname(source.path))),
  ];
  for (const key of ["WORKLOOM_POST_ALLOWED_ROOTS", "WORKLOOM_COLOR_ALLOWED_ROOTS", "WORKLOOM_SUBTITLE_ALLOWED_ROOTS", "WORKLOOM_BGM_ALLOWED_ROOTS"]) {
    const existing = process.env[key]?.trim();
    process.env[key] = [existing, ...jailRoots].filter(Boolean).join(":");
  }
  process.env.WL_FFMPEG ??= FFMPEG;

  // ① 逐段裁切：把时间轴的源轨 in/out 真正切出来，成为后期链路可以直接吃的一份"镜头清单"
  //    取景开启时改为**源分辨率预切**（preserveSource）：把 crop-first 留给 post-bridge，
  //    这样取景才能按变体调制、且从源像素开裁。
  const originalSourceHashes = timeline.sources.map((source) => ({ path: source.path, sha256: createHash("sha256").update(readFileSync(source.path)).digest("hex") }));
  for (const [index, source] of timeline.sources.entries()) if (originalSourceHashes[index]!.sha256 !== source.sha256) throw new Error(`素材当前 SHA 与时间轴溯源不一致：${source.sourceId}`);
  const colorEngine = await import("../../bundles/ai-video/connectors/color-bridge/core.mjs") as unknown as {
    probeMedia: (file: string, options: Record<string, unknown>) => Promise<Record<string, unknown>>;
  };
  const colorPolicy = await import("../../bundles/ai-video/connectors/color-bridge/processing-quality.mjs") as {
    resolveColorManagement: (options: Record<string, unknown>) => { chain: string; kind: string; source: unknown; assumptions: string[] };
  };
  const clipsDir = join(outDir, "clips");
  mkdirSync(clipsDir, { recursive: true });
  const clipPath = (id: string, suffix = "") => join(clipsDir, "clip-" + createHash("sha256").update(id).digest("hex").slice(0, 24) + suffix + ".mp4");
  const plan = planAssembly(timeline, {
    workDir: clipsDir,
    outputPath: join(clipsDir, "concat.mp4"),
    width,
    height,
    fps,
    crf,
    reframe: reframeOptions,
    preserveSource: Boolean(reframeOptions),
    frameExact: Boolean(direction),
  });
  if (plan.reframePlan && reframeMode !== "off") {
    for (const line of describeReframePlan(plan.reframePlan)) console.log(line);
  }
  const shots: Array<{ shotId: string; path: string; reframe?: Record<string, unknown> }> = [];
  for (const step of plan.normalize) {
    if (!existsSync(step.input)) throw new Error(`片段 ${step.segmentId} 的素材不在本地：${step.input}`);
    const target = clipPath(step.segmentId);
    const args = [...step.args];
    args[args.length - 1] = target; // plan 里的输出名换成交付目录里的正式命名
    const management = colorPolicy.resolveColorManagement({ probe: await colorEngine.probeMedia(step.input, { bins: { ffmpeg: FFMPEG, ffprobe: FFPROBE } }) });
    const vf = args.indexOf("-vf"); if (vf < 0) throw new Error("裁切计划缺可核实的视频滤镜链");
    args[vf + 1] = `${management.chain},${args[vf + 1]}`;
    args.splice(args.length - 1, 0, "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv");

    run(FFMPEG, args);
    if (!existsSync(target)) throw new Error(`片段 ${step.segmentId} 裁切后无产物`);
    shots.push({
      shotId: step.segmentId,
      path: target,
      ...(step.reframe ? { reframe: step.reframe as unknown as Record<string, unknown> } : {}),
    });
  }

  const rhythmReceipt = await inspectEditedRhythm({ timeline, profile: rhythmProfile, declared: declaredRhythm, clips: shots, ffprobe: FFPROBE });
  writeFileSync(join(outDir, "edit-rhythm-receipt.json"), `${JSON.stringify(rhythmReceipt, null, 2)}\n`, "utf8");
  if (rhythmProfile === "fast-cut" && transitionsMode === "pack") throw new Error("快剪不能使用整段 legacy 配方转场；请用声明切点或 hard");
  /**
   * 分段调色：按场景组"内容投票"给每段预调色（家里暖 / 城市冷），强度用 `blend(all_opacity)` 混合实现，
   * 调色只发生一次；配套的 `segmented-story` 变体配方已关闭统一 LUT，避免二次调色。
   *
   * 2026-10-11 升级：投票来源 = 镜头理解的 `editing.colorGradeBase` + sceneType + 情绪效价 + 组名/情绪关键词
   * （`packages/video-studio/src/edit/post-auto.ts`）；老的"场景1..4 → 固定 LUT"只作为显式覆盖保留，
   * 不再对任意项目生效。中性/证据不足的场景组**不叠加**统一调色（宁少不滥）。
   */
  type ClarityReceipt = {
    level: string;
    reason: string;
    hazeScore?: number;
    metrics?: { lumaP5: number; lumaStd: number; detailEnergy: number };
  };
  type ClarityDecisionNote = {
    segmentId: string;
    groupId: string;
    clarity: ClarityReceipt;
    outputSha256: string | null;
  };
  const segmentColorNotes: Array<{
    segmentId: string;
    groupId: string;
    lut: string | null;
    intensity: number;
    basis: string;
    clarity?: ClarityReceipt;
    sha256: string | null;
  }> = [];
  /**
   * 每个镜头都留一条清晰度决策，包括未处理镜头和由 `--color-map` 接管的镜头；
   * 后者不再叠加共享清晰度，避免同一段连续重编码。
   */
  const clarityDecisions = new Map<string, ClarityDecisionNote>();
  for (const segment of timeline.segments) {
    clarityDecisions.set(segment.segmentId, {
      segmentId: segment.segmentId,
      groupId: segment.groupId ?? "",
      clarity: { level: "off", reason: "off（未启用）" },
      outputSha256: null,
    });
  }
  const lutDir = join(REPO_ROOT, "bundles/ai-video/library/luts");
  let assignmentOf = new Map<string, { lut: string | null; intensity: number; basis: string }>();
  if (segmentColor) {
    const availableLuts = readdirSync(lutDir).filter((file) => file.toLowerCase().endsWith(".cube"));
    const recipeDoc = JSON.parse(readFileSync(join(REPO_ROOT, "bundles/ai-video/library/color-recipes/recipes.json"), "utf8")) as { recipes?: Array<Record<string, unknown>> };
    const recipes = (recipeDoc.recipes ?? []).map((recipe) => ({
      id: String(recipe.id ?? ""),
      genre: recipe.genre ? String(recipe.genre) : undefined,
      scene: recipe.scene ? String(recipe.scene) : undefined,
      mood: recipe.mood ? String(recipe.mood) : undefined,
      profile: String(recipe.profile ?? ""),
      lut: String(recipe.lut ?? ""),
      intensity: Number(recipe.intensity ?? 0.7),
    })).filter((recipe) => recipe.id && recipe.profile && recipe.lut);
    /**
     * 显式覆盖仅保留给历史演示场景名（场景1..4）。
     * 新项目一律走内容投票；确需指定时用时间轴 groupId 命名或改造 `--color-map`（后续任务）。
     */
    const legacyGroupMap: Record<string, { lut: string; intensity: number }> = {
      "场景1": { lut: "look-warm-film.cube", intensity: 0.7 },
      "场景2": { lut: "look-warm-film.cube", intensity: 0.75 },
      "场景3": { lut: "look-warm-film.cube", intensity: 0.75 },
      "场景4": { lut: "look-cool-technical.cube", intensity: 0.6 },
    };
    const colorPlan = planSegmentColor({ timeline, analyses, recipes, availableLuts, legacyGroupMap });
    for (const warning of colorPlan.warnings) console.warn(`⚠ ${warning}`);
    assignmentOf = new Map(colorPlan.assignments.map((entry) => [entry.segmentId, {
      lut: entry.lut, intensity: entry.intensity, basis: entry.basis,
    }]));
  }
  /**
   * 镜头级清晰度/去雾（2026-10-18）：`--clarity auto` 逐段按中点帧的
   * 黑位 p5 / 亮度标准差 / 拉普拉斯方差判定 light/medium/strong，糊的镜头加强、清晰的镜头轻处理或不动。
   * 与分段调色同一遍重编码完成（不额外多一代损失）；不再依赖 `--segment-color` 才生效。
   */
  if (segmentColor || clarityMode !== "off") {
    for (const [index, step] of plan.normalize.entries()) {
      const segment = timeline.segments[index]!;
      const assignment = assignmentOf.get(segment.segmentId);
      const target = clipPath(step.segmentId);
      if (colorMap?.[segment.segmentId]) {
        clarityDecisions.set(segment.segmentId, {
          segmentId: segment.segmentId,
          groupId: segment.groupId ?? "",
          clarity: { level: "off", reason: "显式 --color-map 接管；不叠加共享清晰度" },
          outputSha256: null,
        });
        continue;
      }
      let clarityLevel: string = "off";
      let clarityReason = "off（未启用）";
      let hazeScore: number | undefined;
      let metrics: { lumaP5: number; lumaStd: number; detailEnergy: number } | undefined;
      if (clarityMode !== "off" && existsSync(target)) {
        const mid = Math.max(0, Math.min(segment.durationSeconds - 0.05, segment.durationSeconds / 2));
        metrics = measureClipClarity(target, mid, FFMPEG);
        if (clarityMode === "auto") {
          const decision = planClarity(metrics);
          clarityLevel = decision.level;
          hazeScore = decision.hazeScore;
          clarityReason = `${decision.reason}（p5=${metrics.lumaP5} std=${metrics.lumaStd} detail=${metrics.detailEnergy}）`;
        } else {
          clarityLevel = clarityMode;
          clarityReason = `显式 ${clarityMode}（p5=${metrics.lumaP5} std=${metrics.lumaStd} detail=${metrics.detailEnergy}）`;
        }
      }
      if ((!assignment || !assignment.lut) && clarityLevel === "off") {
        clarityDecisions.set(step.segmentId, {
          segmentId: step.segmentId,
          groupId: segment.groupId ?? "",
          clarity: { level: clarityLevel, reason: clarityReason, ...(metrics ? { metrics } : {}) },
          outputSha256: null,
        });
        segmentColorNotes.push({
          segmentId: step.segmentId,
          groupId: segment.groupId ?? "",
          lut: null,
          intensity: 0,
          basis: assignment?.basis ?? "无调色计划（保持原色）",
          clarity: { level: clarityLevel, reason: clarityReason, ...(metrics ? { metrics } : {}) },
          sha256: null,
        });
        continue;
      }
      const lutFile = assignment?.lut ? join(lutDir, assignment.lut) : null;
      if (lutFile && !existsSync(lutFile)) throw new Error(`LUT 不存在：${lutFile}`);
      const graded = clipPath(step.segmentId, ".graded");
      const { grade } = await import("../../bundles/ai-video/connectors/color-bridge/core.mjs") as unknown as {
        grade: (options: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      await grade({ input: target, output: graded, profile: null, lutPath: lutFile, intensity: assignment?.intensity ?? 1,
        auto: false, clarity: clarityLevel, qualityGuard: "report", bins: { ffmpeg: FFMPEG, ffprobe: FFPROBE } });
      renameSync(graded, target);
      const shot = shots.find((entry) => entry.shotId === step.segmentId);
      if (shot) shot.path = target;
      const outputSha256 = createHash("sha256").update(readFileSync(target)).digest("hex");
      const clarity = {
        level: clarityLevel,
        reason: clarityReason,
        ...(hazeScore === undefined ? {} : { hazeScore }),
        ...(metrics ? { metrics } : {}),
      };
      clarityDecisions.set(step.segmentId, {
        segmentId: step.segmentId,
        groupId: segment.groupId ?? "",
        clarity,
        outputSha256,
      });
      segmentColorNotes.push({
        segmentId: step.segmentId,
        groupId: segment.groupId ?? "",
        lut: assignment?.lut ?? null,
        intensity: assignment?.intensity ?? 0,
        basis: assignment?.basis ?? "仅清晰度增强（无调色计划）",
        clarity,
        sha256: outputSha256,
      });
    }
  }

  /**
   * 逐镜显式调色执行（`--color-map`）：对列出的段落用 color-bridge 的完整链做一次校正+look，
   * 未列出的段落一律不重编码（零行为变化）。回执逐段记账（profile/lut/强度/校正/sha256）。
   */
  const colorMapNotes: Array<{ segmentId: string; profile: string | null; lut: string | null; intensity: number; corrections: Record<string, unknown>; basis: string; sha256: string }> = [];
  if (colorMap) {
    const { grade } = await import("../../bundles/ai-video/connectors/color-bridge/core.mjs") as unknown as {
      grade: (options: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
    const lutDir = join(REPO_ROOT, "bundles/ai-video/library/luts");
    for (const step of plan.normalize) {
      const entry = colorMap[step.segmentId];
      if (!entry) continue;
      const target = clipPath(step.segmentId);
      if (!existsSync(target)) throw new Error(`逐镜调色目标缺失（先完成归一化）：${target}`);
      const lutPath = entry.lut ? join(lutDir, entry.lut) : null;
      if (lutPath && !existsSync(lutPath)) throw new Error(`逐镜调色 LUT 不存在：${lutPath}`);
      const intensity = Number(entry.intensity ?? 1);
      const graded = clipPath(step.segmentId, ".colormap");
      await grade({ input: target, output: graded, profile: entry.profile ?? null, lutPath,
        corrections: entry.corrections ?? {}, intensity, auto: false, clarity: "off", qualityGuard: "report",
        bins: { ffmpeg: FFMPEG, ffprobe: FFPROBE } });
      renameSync(graded, target);
      const shot = shots.find((row) => row.shotId === step.segmentId);
      if (shot) shot.path = target;
      const outputSha256 = createHash("sha256").update(readFileSync(target)).digest("hex");
      const existingDecision = clarityDecisions.get(step.segmentId);
      if (existingDecision) clarityDecisions.set(step.segmentId, { ...existingDecision, outputSha256 });
      colorMapNotes.push({
        segmentId: step.segmentId,
        profile: entry.profile ?? null,
        lut: entry.lut ?? null,
        intensity,
        corrections: entry.corrections ?? {},
        basis: entry.note ?? "显式逐镜调色（--color-map）",
        sha256: outputSha256,
      });
    }
    console.log(`  逐镜调色（--color-map）：${colorMapNotes.length} 段（其余保持原色）`);
  }

  // 实体层由 post-bridge 在每个变体的最终 look 后执行，避免统一 look 再次改变肤色/食物。
  // ② 交回既有后期链路：post-bridge 的 buildDeliveryPackage（本地工位，不联网、不烧额度）
  /**
   * 路径监狱：post-bridge 与它调用的三个工位（调色/字幕/配乐）**各有自己的白名单环境变量**，
   * 只设 post 的那一个会在"逐变体调色"一步被拒（实机教训：output 越出允许目录）。
   * 这里一次性把工作目录、交付目录与全部源素材目录加进四个白名单。
   */
  /**
   * 转场口径：`hard`（默认，产品所有者 2026-10-10 口径：叙事剪辑默认硬切）或 `pack`（用变体配方）。
   * 实现：复制三份变体配方到交付目录下的覆盖副本、改写 transitions，再交给 post-bridge 的
   * `WORKLOOM_POST_VARIANT_DIR`。**必须在动态 import 之前设置**——该模块在加载时解析这个环境变量。
   */
  if (transitionsMode === "hard" || transitionsMode === "declared" && (!transitionPlan || transitionPlan.transitionCount === 0)) {
    const baseVariantDir = join(REPO_ROOT, "bundles/ai-video/library/style-variants");
    const overrideDir = join(outDir, "work", "variant-overrides");
    mkdirSync(overrideDir, { recursive: true });
    const index = JSON.parse(readFileSync(join(baseVariantDir, "index.json"), "utf8")) as { variants: Array<{ id: string; file: string }> };
    for (const entry of index.variants) {
      const pack = JSON.parse(readFileSync(join(baseVariantDir, entry.file), "utf8")) as Record<string, unknown>;
      pack.transitions = { mode: "hard", fadeSec: 0, note: "本片全部硬切（覆盖配方默认的叠化/交叉转场）" };
      writeFileSync(join(overrideDir, entry.file), `${JSON.stringify(pack, null, 2)}\n`, "utf8");
    }
    writeFileSync(join(overrideDir, "index.json"), `${JSON.stringify({ ...index, updatedAt: new Date().toISOString(), principle: "本片全部硬切（覆盖副本）" }, null, 2)}\n`, "utf8");
    process.env.WORKLOOM_POST_VARIANT_DIR = overrideDir;
  }
  /**
   * 分段调色的语义收敛（2026-10-13，审计 F7 修复）：
   *
   * 事实（本机抽帧核对，8/8 抽样 sha256 相同）：`--segment-color` 作用在**共享片段层**，
   * 因此母版与所有变体都带着同一份分段调色；旧的 `segmented-story` 变体必然与"干净母版"
   * 逐帧一致——它不是第四个观感，而是一份**重复交付物**（客户视角：变体白做）。
   *
   * 现在按产品本意收敛：
   *   · 分段调色 = 片段级**校正层**（所有交付形态共享，回执逐段记账）；
   *   · 不再自动生成与母版等价的 `segmented-story` 变体；显式点名该变体直接报错，
   *     让调用方在"要么用分段调色层、要么用三风格 look"之间做选择（不再产出假变体）；
   *   · 需要"逐镜显式调色"时用 `--color-map`（逐段 profile/LUT/强度/corrections）。
   */
  if (segmentColor && variants.includes("segmented-story")) {
    throw new Error(
      "segmented-story 已收敛为「片段级分段调色层」（所有变体共享，与母版同底），不再作为变体产出；"
      + "请改用三风格变体 + `--segment-color` 的片段级调色，或 `--color-map` 指定逐镜 profile/LUT/强度。",
    );
  }


  /**
   * 配乐落位（2026-10-11）：
   *   · `--bgm-section auto|climax|calm|full`：选哪一段曲子。默认 auto——由配乐工位按
   *     影片能量弧（filmEnergyArc）+ 曲子结构选段，让"曲子的高潮"落在"片子的峰值"附近；
   *   · 主轨切点（cutTimes）随交付传下去，配乐工位用节拍网格对齐真实切点（鼓点跟剪辑走）；
   *   · `--bgm-cut-driven` 才允许按切点反推 BPM（默认保留配方 BPM，只做相位对齐，避免改速度）。
   */
  const bgmSection = direction?.music ? "full" : arg("--bgm-section", "auto");
  if (!["full", "auto", "climax", "calm"].includes(bgmSection)) throw new Error("--bgm-section 只接受 full / auto / climax / calm");
  const bgmCutDriven = flag("--bgm-cut-driven");
  const cutTimes: number[] = (() => {
    const times: number[] = [];
    let cursor = 0;
    const segments = timeline.segments ?? [];
    for (const [index, segment] of segments.entries()) {
      cursor = Number((cursor + segment.durationSeconds).toFixed(3));
      if (index < segments.length - 1) times.push(cursor);
    }
    return times;
  })();
  if (bgmSection !== "full" || bgmCutDriven) {
    const baseVariantDir = join(REPO_ROOT, "bundles/ai-video/library/style-variants");
    const overrideDir = process.env.WORKLOOM_POST_VARIANT_DIR ?? join(outDir, "work", "variant-overrides");
    mkdirSync(overrideDir, { recursive: true });
    const index = JSON.parse(readFileSync(join(baseVariantDir, "index.json"), "utf8")) as { variants: Array<{ id: string; file: string }> };
    for (const entry of index.variants) {
      const packFile = join(overrideDir, entry.file);
      const pack = existsSync(packFile)
        ? JSON.parse(readFileSync(packFile, "utf8")) as Record<string, unknown>
        : JSON.parse(readFileSync(join(baseVariantDir, entry.file), "utf8")) as Record<string, unknown>;
      const bgm = (pack.bgm ?? {}) as Record<string, unknown>;
      pack.bgm = {
        ...bgm,
        section: bgmSection,
        ...(bgmCutDriven ? { bpmStrategy: "cut-driven" } : {}),
      };
      writeFileSync(packFile, `${JSON.stringify(pack, null, 2)}\n`, "utf8");
    }
    if (!existsSync(join(overrideDir, "index.json"))) {
      writeFileSync(join(overrideDir, "index.json"), `${JSON.stringify({ ...index, updatedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
    }
    process.env.WORKLOOM_POST_VARIANT_DIR = overrideDir;
  }

  if (bgmAgent) {
    const overrideDir = process.env.WORKLOOM_POST_VARIANT_DIR ?? join(outDir, "work", "variant-overrides");
    mkdirSync(overrideDir, { recursive: true });
    const libraryDir = join(homedir(), ".workloom-bgm", "library");
    mkdirSync(libraryDir, { recursive: true });
    for (const key of ["WORKLOOM_POST_ALLOWED_ROOTS", "WORKLOOM_COLOR_ALLOWED_ROOTS", "WORKLOOM_SUBTITLE_ALLOWED_ROOTS", "WORKLOOM_BGM_ALLOWED_ROOTS"]) {
      process.env[key] = [process.env[key], libraryDir].filter(Boolean).join(":");
    }
    const indexFile = join(libraryDir, "tracks.json");
    const packFolders = existsSync(bgmPack)
      ? readdirSync(bgmPack, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      : [];
    // 已有打标索引（工位本地 1034 首）一律不覆盖：只在缺失时从素材包快速建一份
    if (packFolders.length > 0 && !existsSync(indexFile)) {
      const tracks: Array<Record<string, unknown>> = [];
      for (const folder of packFolders) {
        const dir = join(bgmPack, folder);
        for (const file of readdirSync(dir)) {
          if (!/\.(m4a|mp3|wav|flac|aac)$/iu.test(file)) continue;
          const id = `${folder.replace(/[^\p{Script=Han}A-Za-z0-9]+/gu, "-").toLowerCase()}-${file.replace(/\.[^.]+$/u, "").replace(/[^\p{Script=Han}A-Za-z0-9]+/gu, "-").toLowerCase()}`.slice(0, 120);
          tracks.push({
            id, title: file.replace(/\.[^.]+$/u, ""), file: join(dir, file),
            style: folder, mood: folder, genre: folder, tags: [folder],
            license: "royalty-free",
            licenseNote: "产品所有者提供的可商用曲库包（按情绪/题材文件夹打标；逐曲上游许可文件未随包，按所有者声明登记）",
            source: "owner-provided-pack:~/Downloads/1200可商用纯音乐",
          });
        }
      }
      writeFileSync(indexFile, `${JSON.stringify({ schemaVersion: "workloom.bgm-library/v1", updatedAt: new Date().toISOString(), note: "由 edit:post --bgm agent 从本地打标曲库包生成", tracks }, null, 1)}\n`, "utf8");
    }
    process.env.WORKLOOM_BGM_LIBRARY_DIR = libraryDir;
    // 选曲器来自后期链路（本地优先/随仓兜底的排序已在那里实现）；此处按需导入，避免与后面的主 import 顺序耦合
    const bgmSelector = await import("../../bundles/ai-video/connectors/post-bridge/core.mjs") as unknown as {
      selectTrackForVariant: (pack: Record<string, unknown>, options?: Record<string, unknown>) => {
        picked: Record<string, unknown>;
        candidates: Array<Record<string, unknown>>;
        notes: string[];
      };
    };
    /**
     * 成片剪辑网格 → 目标 BPM（配乐 agent 的打分依据，2026-10-11）：
     * 取相邻切点间隔的众数，把它读作 1/2/4/8 拍中落在 [90,180] 且最接近 60/120/240 家族的 BPM。
     * 本片切点间隔 4.0s/3.0s → 120 BPM（8/6 拍）。
     */
    const cutTimes: number[] = [];
    {
      let cursor = 0;
      for (const segment of timeline.segments.slice(0, -1)) {
        cursor += Number(segment.durationSeconds ?? 0);
        cutTimes.push(cursor);
      }
    }
    const filmSeconds = timeline.segments.reduce((total, segment) => total + Number(segment.durationSeconds ?? 0), 0);
    const deriveTargetBpm = (cuts: number[]): number => {
      if (cuts.length < 2) return 120;
      const intervals: number[] = [];
      for (let index = 1; index < cuts.length; index += 1) intervals.push(Number((cuts[index]! - cuts[index - 1]!).toFixed(2)));
      const counts = new Map<number, number>();
      for (const value of intervals) counts.set(value, (counts.get(value) ?? 0) + 1);
      const modal = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 4;
      const scored = [1, 2, 4, 8].map((beats) => (60 * beats) / modal)
        .filter((bpm) => bpm >= 90 && bpm <= 180)
        .map((bpm) => ({ bpm, family: [60, 120, 240].reduce((best, value) => (Math.abs(bpm - value) < Math.abs(bpm - best) ? value : best), 60) }))
        .sort((a, b) => Math.abs(a.bpm - a.family) - Math.abs(b.bpm - b.family));
      return Math.round(scored[0]?.bpm ?? 120);
    };
    const targetBpm = deriveTargetBpm(cutTimes);
    const bgmCore = await import(`file://${abs("bundles/ai-video/connectors/bgm-bridge/core.mjs")}`) as {
      loadAllLocalTracks: (env?: NodeJS.ProcessEnv) => { total: number; sources: Array<{ kind: string; tracks: number; present: boolean }> };
      findTracks: (query: Record<string, unknown>, env?: NodeJS.ProcessEnv) => { track?: Record<string, unknown>; items?: Array<Record<string, unknown>> };
      licenseInfo: (license: unknown) => { key: string; commercialOk?: boolean; label?: string };
    };
    const inventory = bgmCore.loadAllLocalTracks(process.env);
    const styleToFolderKeyword: Record<string, string> = {
      "acoustic-warm": "Vlog-旅拍", "corporate-clean": "企业-宣传", "sports-hype": "卡点-节奏",
      "cinematic-build": "史诗-震撼", "festive-bright": "欢快-轻松", "ambient-calm": "安静-舒缓",
      "documentary-bed": "自然-特效", "tension-dark": "悲伤-负面", "lo-fi-chill": "安静-舒缓",
      "modern-pop": "欢快-轻松", "electronic-pulse": "卡点-节奏",
    };
    if (!existsSync(overrideDir)) {
      const baseVariantDir = join(REPO_ROOT, "bundles/ai-video/library/style-variants");
      const baseIndex = JSON.parse(readFileSync(join(baseVariantDir, "index.json"), "utf8")) as { variants: Array<{ id: string; file: string }> };
      for (const item of baseIndex.variants) copyFileSync(join(baseVariantDir, item.file), join(overrideDir, item.file));
      writeFileSync(join(overrideDir, "index.json"), `${JSON.stringify({ ...baseIndex, updatedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
      process.env.WORKLOOM_POST_VARIANT_DIR = overrideDir;
    }
    const variantIndexFile = join(overrideDir, "index.json");
    const variantIndex = JSON.parse(readFileSync(variantIndexFile, "utf8")) as { variants: Array<{ id: string; file: string }> };
    for (const variantId of variants) {
      const entry = variantIndex.variants.find((item) => item.id === variantId);
      if (!entry) continue;
      const packFile = join(overrideDir, entry.file);
      const pack = JSON.parse(readFileSync(packFile, "utf8")) as Record<string, unknown>;
      const bgm = (pack.bgm ?? {}) as Record<string, unknown>;
      const style = String(bgm.style ?? "");
      const keyword = styleToFolderKeyword[style] ?? style;
      // 配乐 agent：全量库风格匹配 + 许可复检 + **打分式最佳匹配**（BPM 网格/能量/情绪/时长/响度/本地优先）+ 跨变体去重
      const selection = bgmSelector.selectTrackForVariant(pack, {
        env: process.env,
        hints: {
          filmSeconds: Number(filmSeconds.toFixed(2)),
          targetBpm,
          themeTokens: [title, hook, String(timeline.target?.platform ?? ""), "旅行", "回家", "家庭"].filter(Boolean),
          excludeIds: bgmAgentReceipt.map((entry) => entry.picked).filter((value): value is string => typeof value === "string"),
          topN: 5,
        },
      });
      const picked = selection.picked;
      if (!picked) {
        bgmAgentReceipt.push({ variantId, style, picked: null, reason: `曲库中未找到「${style}」可用候选（保持配方默认选曲）` });
        continue;
      }
      pack.bgm = { ...bgm, trackId: picked.id, selectionBy: "bgm-agent-scored", selectionNote: `按风格「${style}」在本地打标大库打分选曲（BPM 网格 ${targetBpm}×能量档×情绪/题材×时长×响度×本地优先，跨变体去重；score=${String(picked.selectionScore ?? "?")}）` };
      writeFileSync(packFile, `${JSON.stringify(pack, null, 2)}\n`, "utf8");
      bgmAgentReceipt.push({
        variantId, style, picked: picked.id, title: picked.title, license: picked.license,
        libraryKind: picked.libraryKind, libraryTotal: inventory.total,
        score: picked.selectionScore ?? null, reasons: picked.selectionReasons ?? [],
        candidates: selection.candidates, notes: selection.notes,
        targetBpm, filmSeconds: Number(filmSeconds.toFixed(2)),
      });
    }
    process.env.WORKLOOM_BGM_LIBRARY_DIR = libraryDir;
  }

  installRhythmPostOverrides({ timeline, repoRoot: REPO_ROOT, outDir });
  let requestedStyleOverrides: Record<string, unknown> = {};
  const styleOverridesFile = arg("--style-overrides");
  if (styleOverridesFile) {
    const raw: unknown = JSON.parse(readFileSync(abs(styleOverridesFile), "utf8"));
    const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
    if (!object(raw) || Object.keys(raw).some(id => !variants.includes(id))) throw new Error("STYLE_OVERRIDES_INVALID: 只能指定本次请求的变体");
    requestedStyleOverrides = raw;
    const baseVariantDir = process.env.WORKLOOM_POST_VARIANT_DIR ?? join(REPO_ROOT, "bundles/ai-video/library/style-variants");
    const overrideDir = join(outDir, "work", "variant-overrides");
    mkdirSync(overrideDir, { recursive: true });
    const index = JSON.parse(readFileSync(join(baseVariantDir, "index.json"), "utf8")) as { variants: Array<{ id: string; file: string }> };
    for (const entry of index.variants) {
      if (!entry.file || isAbsolute(entry.file) || entry.file.split(/[\\/]/).some(part => part === "..")) throw new Error("STYLE_OVERRIDES_INVALID: 配方索引路径无效");
      const pack = JSON.parse(readFileSync(join(baseVariantDir, entry.file), "utf8")) as Record<string, unknown>;
      const patch = raw[entry.id];
      if (patch !== undefined) {
        if (!object(patch) || Object.keys(patch).some(key => !["subtitleStyle", "cover"].includes(key))) throw new Error("STYLE_OVERRIDES_INVALID: 只接受subtitleStyle和cover");
        for (const [field, keys] of [["subtitleStyle", ["fontId"]], ["cover", ["fontId", "title", "hook", "at", "alignment", "marginRatio"]]] as const) {
          const change = patch[field];
          if (change === undefined) continue;
          if (!object(change) || Object.keys(change).some(key => !(keys as readonly string[]).includes(key))) throw new Error(`STYLE_OVERRIDES_INVALID: ${field}含未知字段`);
          if (change.fontId !== undefined && (typeof change.fontId !== "string" || !/^[a-z0-9][a-z0-9-]{0,100}$/.test(change.fontId))) throw new Error("STYLE_OVERRIDES_INVALID: fontId无效");
          for (const key of ["title", "hook"]) if (change[key] !== undefined && (typeof change[key] !== "string" || String(change[key]).length > 120)) throw new Error(`STYLE_OVERRIDES_INVALID: ${key}必须为120字以内文本`);
          if (change.at !== undefined && (typeof change.at !== "number" || !Number.isFinite(change.at) || change.at < 0 || change.at > 1)) throw new Error("STYLE_OVERRIDES_INVALID: cover.at必须为0到1的比例");
          if (change.alignment !== undefined && (typeof change.alignment !== "number" || !Number.isInteger(change.alignment) || change.alignment < 1 || change.alignment > 9)) throw new Error("STYLE_OVERRIDES_INVALID: cover.alignment必须为1到9的整数");
          if (change.marginRatio !== undefined && (typeof change.marginRatio !== "number" || !Number.isFinite(change.marginRatio) || change.marginRatio < 0 || change.marginRatio > 0.5)) throw new Error("STYLE_OVERRIDES_INVALID: cover.marginRatio必须为0到0.5的比例");
          pack[field] = { ...(object(pack[field]) ? pack[field] : {}), ...change };
        }
      }
      writeFileSync(join(overrideDir, entry.file), `${JSON.stringify(pack, null, 2)}\n`, "utf8");
    }
    writeFileSync(join(overrideDir, "index.json"), `${JSON.stringify(index, null, 2)}\n`, "utf8");
    process.env.WORKLOOM_POST_VARIANT_DIR = overrideDir;
  }
  if (direction) {
    const currentInputs = await inspectEditedRhythm({ timeline, profile: rhythmProfile, declared: declaredRhythm, clips: shots, ffprobe: FFPROBE });
    writeFileSync(join(outDir, "rhythm-render-inputs.json"), JSON.stringify({ schemaVersion: "workloom.video-edit/rhythm-render-inputs/v1", timelineSha256: timelineRhythmDigest(timeline), currentInputs,
      ranges: timeline.segments.map(s => ({ segmentId: s.segmentId, sourceId: s.sourceId, sourceIn: s.sourceIn, sourceOut: s.sourceOut, speed: s.speed ?? 1 })) }, null, 2) + "\n", { flag: "wx" });
  }
  const core = await import("../../bundles/ai-video/connectors/post-bridge/core.mjs") as unknown as {
    buildDeliveryPackage: (options: Record<string, unknown>) => Promise<Record<string, unknown>>;
    buildCover: (options: Record<string, unknown>) => Promise<{ output: string; sha256: string; at: number; requestedAt: number; background: unknown; text: unknown; checks: unknown[]; font?: unknown }>;
    findVariantPack: (id: string, options?: Record<string, unknown>) => Record<string, unknown>;
    VARIANT_DIR: string;
  };
  const danmakuItemsPath = arg("--danmaku", "");
  let danmakuRequest: { items: unknown[]; lanes: number; opacity: number } | null = null;
  if (danmakuItemsPath) {
    const itemsFile = abs(danmakuItemsPath);
    if (!existsSync(itemsFile)) throw new Error(`弹幕条目文件不存在：${itemsFile}`);
    const doc = JSON.parse(readFileSync(itemsFile, "utf8")) as unknown;
    const items = Array.isArray(doc) ? doc : ((doc as { items?: unknown[] }).items ?? []);
    if (!items.length) throw new Error("弹幕条目为空（数组或 {items:[…]}）");
    danmakuRequest = {
      items,
      lanes: Number(arg("--danmaku-lanes", "4")),
      opacity: Number(arg("--danmaku-opacity", "0.85")),
    };
  }

  const project = {
    projectId: timeline.filmId ?? timeline.timelineId,
    title,
    resolution: [width, height],
    allowDownscale: resolutionDecision.downscaleApproved,
    resolutionPolicy: { downscaleApproved: resolutionDecision.downscaleApproved,
      reframeApproved: Boolean(timeline.target?.aspectRatio), reframeReason: `时间轴明确目标画幅 ${timeline.target?.aspectRatio}` },
    fps,
    quality,   // 由分辨率推导（4K 级 → uhd）或显式 --quality；post-bridge 只认 hd / uhd
    platform,
    rhythmPlan: rhythmReceipt.status === "passed" ? rhythmReceipt.plan : null,
    entityColor: entityColor ? { enabled: true, intensity: Number(arg("--entity-intensity", "1")) } : null,
    colorPipeline: {
      shotClarity: clarityMode,
      variantClarity: "off",
      appliedToShots: segmentColorNotes.filter((entry) => entry.clarity?.level && entry.clarity.level !== "off").length,
      totalShots: segmentColorNotes.length,
    },
    /**
     * 逐切转场计划（declared/auto）：交给 post-bridge 逐刀渲染；
     * 变体配方通过 intentMap 决定各自观感（同一剪辑脚本 → 三种风格转场）。
     */
    transitions: transitionPlan && transitionPlan.cuts.length > 0
      ? { mode: "xfade" as const, fadeSec: 0, perCut: planToPerCut(transitionPlan), easing: transitionsEasing }
      : { mode: "hard" as const, fadeSec: 0 },
    copy: {
      title: coverTitle,
      hook,
      tone: "温暖克制",
    },
  };
  const result = await core.buildDeliveryPackage({
    project,
    shots,
    variants,
    outDir,
    cutTimes,
    ...(subtitlePath ? { subtitles: { zhPath: subtitlePath } } : {}),
    burnSubtitles,
    softSubtitles: true,
    ...(danmakuRequest ? { danmaku: danmakuRequest } : {}),
  });

  /**
   * 封面取帧：变体配方里的 `cover.at` 是"成片比例"，默认值未必落在最好看的那一帧
   * （实机教训：默认 0.32 落在一个普通内景）。顺序：
   *   ① 显式 `--cover-at <0–1>`（人指定，最高优先）；
   *   ② 自动：从素材理解的关键帧候选（composition_best → emotion_peak）映射到主轨比例；
   *   ③ 回退：配方默认比例（0.35），basis=fallback，在回执里如实标注。
   * 选定后用同一个封面工位（post-bridge 的 buildCover）重出每个变体的封面，不自己拼图。
   */
  const explicitCoverAt = arg("--cover-at");
const autoCoverPlan = explicitCoverAt
    ? { ratio: Number(explicitCoverAt), basis: "explicit", note: "调用方显式指定 --cover-at", keyframeId: undefined as string | undefined, segmentId: undefined as string | undefined }
    : planCoverMoment({ timeline, analyses, fallbackRatio: 0.35 });
  /**
   * 关键帧候选缺失时的本地兜底：对干净母版做"最佳帧扫描"（清晰度×0.6 + 曝光×0.4），
   * 而不是无条件回到"第 35% 那一帧"。扫描失败（测不出指标）才回退配方比例，并如实标注 basis。
   */
  let autoCover = autoCoverPlan as typeof autoCoverPlan & { scan?: ReturnType<typeof scanBestFrame> };
  if (!explicitCoverAt && autoCoverPlan.basis === "fallback") {
    const master = (result as { master?: { path?: string } }).master;
    const masterPath = master?.path ?? join(outDir, "master", "master-clean.mp4");
    if (existsSync(masterPath)) {
      const scan = scanBestFrame({ file: masterPath, workDir: join(outDir, "work", "cover-scan"), ffmpeg: FFMPEG });
      if (scan) {
        autoCover = {
          ratio: scan.ratio,
          basis: "scan-best-frame",
          note: `${scan.note}（无关键帧候选：先用本地扫描兜底，跑镜头理解后可升级为构图最优帧）`,
          keyframeId: undefined,
          segmentId: undefined,
          scan,
        };
      }
    }
  }
  if (!Number.isFinite(autoCover.ratio) || autoCover.ratio < 0 || autoCover.ratio > 1) throw new Error("--cover-at 必须是 0–1 的比例");

  /**
   * 多变体封面取帧（2026-10-11 修复）：每个变体**各取一帧**，不再所有变体共用同一个比例——
   * 旧实现把同一个 autoCover.ratio 写进所有变体配方，warm/segmented 因此逐字节同图。
   * 候选不足时以"扫描/关键帧得到的 autoCover.ratio"为兜底基准，再按分散比例补齐。
   */
  const coverMoments = explicitCoverAt
    ? variants.map(() => ({
      ratio: Number(explicitCoverAt), basis: "explicit", note: "调用方显式指定 --cover-at",
      keyframeId: undefined as string | undefined, segmentId: undefined as string | undefined,
    }))
    : planCoverMoments({ timeline, analyses, count: variants.length, fallbackRatio: autoCover.ratio });
  for (const [index, variantId] of variants.entries()) {
    const pinned = (requestedStyleOverrides[variantId] as { cover?: { at?: number } } | undefined)?.cover?.at;
    if (pinned !== undefined) coverMoments[index] = { ...coverMoments[index]!, ratio: pinned, basis: "explicit", note: "本变体styleOverrides.cover.at" };
  }
  if (coverMoments.some((moment) => !Number.isFinite(moment.ratio) || moment.ratio < 0 || moment.ratio > 1)) {
    throw new Error("--cover-at 必须是 0–1 的比例");
  }

  {
    for (const [index, variantId] of variants.entries()) {
      const moment = coverMoments[index] ?? autoCover;
      const ratio = moment.ratio;
      const pack = core.findVariantPack(variantId) as { id: string; cover?: Record<string, unknown>; copy?: Record<string, unknown> };
      const input = join(outDir, "variants", variantId, `${variantId}.mp4`);
      if (!existsSync(input)) continue;
      const cover = await core.buildCover({
        input,
        output: join(outDir, "variants", variantId, "cover.png"),
        project,
        variant: { ...pack, cover: { ...(pack.cover ?? {}), at: ratio } },
        resolution: [width, height],
        platform,
        workDir: join(outDir, "work", "cover-override", variantId),
      });
      const file = join(outDir, "delivery-manifest.json");
      const current = JSON.parse(readFileSync(file, "utf8")) as { variants: Array<{ id: string; cover: Record<string, unknown> }> };
      const entry = current.variants.find((variant) => variant.id === variantId);
      if (!entry) throw new Error(`清单缺变体 ${variantId}`);
      entry.cover = { path: relative(outDir, cover.output), sha256: cover.sha256, at: cover.at, requestedAt: cover.requestedAt,
        background: cover.background, text: cover.text, checks: cover.checks, ...(cover.font ? { font: cover.font } : {}) };
      writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    }
  }

  const manifestPath = join(outDir, "delivery-manifest.json");
  const qa = await import("../../bundles/ai-video/connectors/post-bridge/quality-gate.mjs") as unknown as {
    inspectDeliveryManifest: (options: Record<string, unknown>) => Promise<PostInspection>;
    writePostQuality: (root: string, report: unknown) => Promise<Record<string, unknown>>;
    assertPostQuality: (report: unknown) => void;
  };
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
    : null;
  if (!manifest) throw new Error("正式后期缺交付清单");
  const danmakuReceipts = danmakuRequest
    ? (((manifest.danmaku as { forms?: Array<Record<string, unknown>> } | null)?.forms ?? []).map((form) => ({
      ...form,
      items: danmakuRequest.items.length,
      lanes: danmakuRequest.lanes,
      opacity: danmakuRequest.opacity,
      note: DANMAKU_PUBLISH_NOTE,
    })))
    : [];
  if (danmakuRequest) {
    manifest.danmaku = {
      ...(manifest.danmaku as Record<string, unknown>),
      source: abs(danmakuItemsPath),
      note: DANMAKU_PUBLISH_NOTE,
      forms: danmakuReceipts,
    };
    console.log(`  字幕+弹幕单次编码：${danmakuReceipts.length} 条形态（${danmakuRequest.items.length} 条弹幕）`);
  }
  const transitionSummaryPath = join(outDir, "transitions", "transition-receipt.json");
  const transitionSummary = existsSync(transitionSummaryPath)
    ? JSON.parse(readFileSync(transitionSummaryPath, "utf8")) as {
      scopes?: Array<{ scope: string; mode: string | null; transitionCount: number; hardCutCount: number | null; types: string[] }>;
    }
    : null;
  await assertEditedSourcesPreserved(originalSourceHashes);
  manifest.rhythm = { receipt: "edit-rhythm-receipt.json", sha256: createHash("sha256").update(readFileSync(join(outDir, "edit-rhythm-receipt.json"))).digest("hex"),
    profile: rhythmProfile, status: rhythmReceipt.status, artisticQuality: "unverified" };
  const filmProjectPath = join(outDir, "film-project.json");
  const filmProject = JSON.parse(readFileSync(filmProjectPath, "utf8")) as Record<string, unknown>;
  const clarityPlan = [...clarityDecisions.values()];
  const clarityReceipt = {
    schemaVersion: "workloom.video-edit/clarity/v1",
    mode: clarityMode,
    stage: "shot-normalisation",
    appliedToShots: clarityPlan.filter((entry) => entry.clarity.level !== "off").length,
    totalShots: clarityPlan.length,
    levels: Object.fromEntries(["off", "light", "medium", "strong"].map((level) => [
      level, clarityPlan.filter((entry) => entry.clarity.level === level).length,
    ])),
    variantGrading: { clarity: "off", reason: "逐镜去雾已在共享归一化层完成，避免旧的固定 conservative 二次锐化" },
    plan: clarityPlan.map((entry) => ({
      segmentId: entry.segmentId,
      groupId: entry.groupId,
      clarity: entry.clarity,
      outputSha256: entry.outputSha256,
    })),
  };
  manifest.clarity = clarityReceipt;
  const combinedTextVariants = ((manifest.variants ?? []) as Array<{ id: string; burned?: { combinedWithDanmaku?: boolean } }>)
    .filter((variant) => variant.burned?.combinedWithDanmaku === true)
    .map((variant) => variant.id);
  const textPipeline = {
    schemaVersion: "workloom.video-edit/text-pipeline/v1",
    combinedSubtitleDanmaku: Boolean(danmakuRequest && burnSubtitles),
    combinedVariants: combinedTextVariants,
    textEncodingPasses: 1,
    sourceEncodingPolicy: "single-pass-combined-ass",
    encoder: { codec: "libx264", preset: "medium", crf: quality === "uhd" ? 14 : 16 },
  };
  manifest.textPipeline = textPipeline;
  filmProject.processing = manifest.processing;
  filmProject.rhythm = manifest.rhythm;
  filmProject.clarity = clarityReceipt;
  filmProject.textPipeline = textPipeline;
  const layers = filmProject.layers as { variants?: Array<{ id: string; artifacts: Record<string, unknown> }> };
  for (const variant of (manifest.variants ?? []) as Array<{ id: string; cover: Record<string, unknown> }>) {
    const stored = layers.variants?.find((row) => row.id === variant.id);
    if (stored) stored.artifacts.cover = { ...variant.cover };
  }
  if (danmakuReceipts.length) {
    filmProject.danmakuRequest = JSON.parse(readFileSync(abs(danmakuItemsPath), "utf8"));
    filmProject.postRequirements = manifest.postRequirements;
  }
  if (direction) {
    const inspected = await inspectRhythmOutputs({ timeline, outDir, manifest, ffmpeg: FFMPEG, ffprobe: FFPROBE, subtitlePath });
    manifest.rhythmDirection = inspected.binding; filmProject.rhythmDirection = inspected.binding;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    writeFileSync(filmProjectPath, JSON.stringify(filmProject, null, 2) + "\n", "utf8");
    if (!inspected.report.passed) {
      manifest.postQuality = { passed: false, reason: "RHYTHM_OUTPUT_MISMATCH", failures: inspected.report.failures };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      throw new Error("RHYTHM_OUTPUT_MISMATCH: " + inspected.report.failures.join("；"));
    }
  }
  const finalQuality = await qa.inspectDeliveryManifest({ root: outDir, manifest, bins: { ffmpeg: FFMPEG, ffprobe: FFPROBE }, phase: "post-final" });
  manifest.postQuality = await qa.writePostQuality(outDir, finalQuality);
  qa.assertPostQuality(finalQuality);
  writeFileSync(filmProjectPath, `${JSON.stringify(filmProject, null, 2)}\n`, "utf8");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const review = await writeEditReviews({ outDir: result.outDir, title, timeline, variants, quality: finalQuality,
    subtitles: Boolean(subtitlePath), burned: burnSubtitles, danmaku: Boolean(danmakuRequest), ffmpeg: FFMPEG, ffprobe: FFPROBE });
  for (const warning of review.warnings) console.warn(`⚠ ${warning}`);
  const summary = {
    ok: finalQuality.passed,
    review,
    outDir,
    clips: shots.length, rhythm: { profile: rhythmProfile, status: rhythmReceipt.status, sourceReadOnlyVerified: true },
    variants: variants,
    resolution: {
      width,
      height,
      quality,
      policy: resolutionPolicy,
      /** 产品口径（2026-10-11）：默认跟随素材原生分辨率；降分辨率必须显式声明 */
      sourceBest: resolutionDecision.sourceBest,
      scaleVersusSource: resolutionDecision.scaleVersusSource,
      downscale: resolutionDecision.downscale,
      downscaleApproved: resolutionDecision.downscaleApproved,
      advisories: resolutionDecision.advisories,
      sources: sourceSizes,
      upscaledSources: sourceSizes
        .filter((entry) => entry.width && entry.height && entry.width * entry.height < width * height)
        .map((entry) => entry.sourceId),
    },
    clarity: clarityReceipt,
    textPipeline,
    transitions: {
      mode: transitionsMode,
      easing: transitionsEasing,
      pack: transitionPlan?.pack ?? transitionPack,
      plannedCuts: transitionPlan?.cuts.length ?? 0,
      expectedOutputDurationSeconds: transitionPlan?.expectedOutputDurationSeconds ?? null,
      advisories: transitionPlan?.advisories ?? [],
      summaryPath: transitionSummary ? transitionSummaryPath : null,
      scopes: transitionSummary?.scopes ?? [],
    },
    reframe: {
      mode: reframeMode,
      fill: reframeFill,
      maxZoom: reframeMaxZoom,
      easing: reframeEasing,
      planned: plan.reframePlan?.plannedCount ?? 0,
      advisories: plan.reframePlan?.advisories ?? [],
      shots: plan.normalize
        .filter((step) => step.reframe)
        .map((step) => ({
          segmentId: step.segmentId,
          mode: step.reframe!.mode,
          fill: step.reframe!.fill,
          scale: step.reframe!.scale,
          legacyPunchIn: step.reframe!.legacyPunchIn,
          effectiveUpscale: step.reframe!.budget.effectiveUpscale,
        })),
      summaryPath: existsSync(join(outDir, "reframe", "reframe-receipt.json")) ? join(outDir, "reframe", "reframe-receipt.json") : null,
    },
    subtitle: subtitlePath,
    coverAtSource: {
      ratio: Number(autoCover.ratio.toFixed(4)),
      basis: autoCover.basis,
      keyframeId: autoCover.keyframeId ?? null,
      segmentId: autoCover.segmentId ?? null,
      note: autoCover.note,
      explicit: Boolean(explicitCoverAt),
scanCandidates: autoCover.scan?.candidates ?? null,
perVariant: coverMoments.map((moment, index) => ({
        variantId: variants[index] ?? null,
        ratio: Number(moment.ratio.toFixed(4)),
        basis: moment.basis,
        keyframeId: moment.keyframeId ?? null,
        segmentId: moment.segmentId ?? null,
      })),
    },
    analyses: analyses.length,
    bgmPlacement: {
      section: bgmSection,
      cutDriven: bgmCutDriven,
      cutCount: cutTimes.length,
      variants: variants.map((id) => {
        const file = join(outDir, "variants", id, "audio.json");
        if (!existsSync(file)) return { id, section: null, alignment: null };
        const doc = JSON.parse(readFileSync(file, "utf8")) as {
          section?: { mode?: string; chosen?: { startSec?: number; endSec?: number } | null; reason?: string } | null;
          alignment?: { bpm?: number; offsetSec?: number; meanAbsErrorMs?: number | null; verdict?: string } | null;
        };
        return {
          id,
          section: doc.section ? { mode: doc.section.mode ?? null, chosen: doc.section.chosen ?? null, reason: doc.section.reason ?? null } : null,
          alignment: doc.alignment
            ? { bpm: doc.alignment.bpm ?? null, offsetSec: doc.alignment.offsetSec ?? null, meanAbsErrorMs: doc.alignment.meanAbsErrorMs ?? null, verdict: doc.alignment.verdict ?? null }
            : null,
        };
      }),
    },
    segmentColor: segmentColor ? { applied: segmentColorNotes.length, plan: segmentColorNotes } : null,
    colorMap: colorMap ? { applied: colorMapNotes.length, plan: colorMapNotes } : null,
    danmaku: danmakuReceipts.length ? { applied: danmakuReceipts.length, forms: danmakuReceipts } : null,
    entityGrade: (manifest?.variants as Array<{ id: string; entityReceipt?: unknown }> | undefined)?.map((variant) => ({ id: variant.id, receipt: variant.entityReceipt ?? null })) ?? null,
    bgmAgent: bgmAgent ? { libraryTotal: null, picks: bgmAgentReceipt } : null,
    manifest: manifestPath,
    files: (manifest?.files ?? manifest?.artifacts ?? null),
    resultKeys: Object.keys(result ?? {}),
  };
  if (flag("--json")) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`✓ 正式后期完成：${shots.length} 段 → 母版 + ${variants.length} 个风格变体`);
    console.log(`  交付目录：${outDir}`);
    for (const item of review.items) console.log(`  逐镜验片（${item.scope}） ${item.path}`);
    console.log(`  封面取帧：${(autoCover.ratio * 100).toFixed(1)}%（${autoCover.basis}${autoCover.keyframeId ? ` · ${autoCover.keyframeId}` : ""}）`);
    if (segmentColor) {
      const graded = segmentColorNotes.filter((entry) => entry.lut);
      console.log(`  分段调色：${graded.length}/${segmentColorNotes.length} 段落 LUT（其余保持原色）`);
    }
    if (clarityMode !== "off") {
      const counts = clarityReceipt.levels;
      console.log(`  镜头去雾：${clarityReceipt.appliedToShots}/${clarityReceipt.totalShots} 段增强（strong ${counts.strong} / medium ${counts.medium} / light ${counts.light} / off ${counts.off}）；变体调色二次清晰度 off`);
    }
    if (colorMap) console.log(`  逐镜调色：${colorMapNotes.length} 段（--color-map 显式指定，其余保持原色）`);
    console.log(`  配乐落位：选段 ${bgmSection}｜切点对齐 ${cutTimes.length} 个${bgmCutDriven ? "（cut-driven BPM）" : ""}`);
    if (subtitlePath) {
      console.log(`  旁挂字幕：${subtitlePath}（已生成 srt/ass/vtt + 清单）`);
      console.log(`  字幕形态：${burnSubtitles
        ? (danmakuRequest ? "字幕+弹幕单次 ASS 编码（默认）" : "已烧字（默认；--no-burn-subtitles 可退回软字幕轨）")
        : "仅软字幕轨（--no-burn-subtitles）——预览器默认不显示，分享请用烧字形态"}`);
    }
    console.log(`  交付清单：${manifestPath}`);
    if (transitionSummary?.scopes?.length) {
      console.log("  转场回执：");
      for (const scope of transitionSummary.scopes) {
        console.log(`    - ${scope.scope}：${scope.mode ?? "-"} · 转场 ${scope.transitionCount} 刀 / 硬切 ${scope.hardCutCount ?? "-"} 处${scope.types.length ? `（${scope.types.join("/")}）` : ""}`);
      }
    }
    if (reframeMode !== "off") {
      const reframeSummary = manifest?.reframe as { shots?: Array<{ shotId: string; fill: string | null; scale: { from: number; to: number } | null; effectiveUpscale: number | null }> } | undefined;
      console.log(`  二次构图：${reframeMode} · 填充 ${reframeFill} · 命中 ${plan.reframePlan?.plannedCount ?? 0}/${shots.length} 段（倍率上限 ${reframeMaxZoom}）`);
      for (const shot of reframeSummary?.shots ?? []) {
        console.log(`    - ${shot.shotId}：${shot.fill ?? "-"} ${shot.scale ? `${shot.scale.from}–${shot.scale.to}×` : ""}${shot.effectiveUpscale ? `（等效上采样 ${shot.effectiveUpscale}×）` : ""}`);
      }
      for (const advisory of plan.reframePlan?.advisories ?? []) console.log(`    ! ${advisory}`);
    }
    console.log("  说明：调色/封面/配乐/软字幕轨均由既有后期链路（post-bridge）按变体配方执行。");
  }
  void homedir;
  void writeFileSync;
}

main().catch((err) => {
  console.error(`✗ edit-post 失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
