/** Derive local review pages only from the in-memory final technical inspection. */
import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { EditTimeline } from "../../../packages/video-studio/src/edit/timeline.js";
import type { writeFilmReview } from "./film-review.mts";

type Review = Awaited<ReturnType<typeof writeFilmReview>>;
export interface EditReview {
  path: string | null;
  items: Array<Review & { scope: string; file: string }>;
  warnings: string[];
}

interface Execution {
  shotCount: number;
  cuts: Array<{ cutIndex: number; fromShotId: string; toShotId: string; at: number; duration: number }>;
  measuredDurationSeconds?: number | null;
}

interface Asset {
  id: string;
  path: string;
  passed: boolean;
  sha256: string;
  media: string;
  decoded?: boolean;
  probe?: { videoDuration: number };
  document?: { stage: string; id: string; execution: Execution };
}

export interface PostInspection {
  passed: boolean;
  checks: unknown[];
  assets: Asset[];
}

interface Options {
  /** Physical destination returned by buildDeliveryPackage before the last inspection. */
  outDir: unknown;
  title: string;
  timeline: EditTimeline;
  variants: string[];
  subtitles: boolean;
  burned: boolean;
  danmaku: boolean;
  quality: PostInspection;
  ffmpeg: string;
  ffprobe: string;
}

function label(value: unknown) {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, 160) : "";
}

/**
 * post-bridge.executedCutRecord includes hard cuts and the actual start of every
 * overlap on this version. Source in/out marks include gaps deleted from speech.
 */
export function editReviewCuts(timeline: EditTimeline, execution: Execution, videoDuration: number) {
  const segments = timeline.segments;
  if (!segments.length || execution?.shotCount !== segments.length || !Array.isArray(execution.cuts)
      || execution.cuts.length !== segments.length - 1) throw new Error("逐刀执行记录数量与时间轴不符");
  const names = new Map(timeline.groups?.map(group => [group.groupId, label(group.name)]));
  let start = 0;
  return segments.map((segment, index) => {
    const cut = execution.cuts[index];
    if (index < segments.length - 1 && (!cut || cut.cutIndex !== index
        || cut.fromShotId !== segment.segmentId || cut.toShotId !== segments[index + 1]?.segmentId
        || !Number.isFinite(cut.duration) || cut.duration < 0)) throw new Error("逐刀执行顺序与时间轴不符");
    const end = cut ? cut.at : execution.measuredDurationSeconds ?? videoDuration;
    if (!Number.isFinite(end) || end <= start) throw new Error("逐刀执行时间无效");
    const title = label(segment.subtitle?.lines?.join(" ")) || names.get(segment.groupId ?? "") || label(segment.segmentId);
    const row = { start, end, title, note: label(segment.motive) };
    start = end;
    return row;
  });
}

async function digest(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

function checkFile(file: string) {
  if (realpathSync(file) !== file || !lstatSync(file).isFile()) throw new Error("文件路径发生变化或经过符号链接");
}

function describe(error: unknown) {
  return label(error instanceof Error ? error.message : String(error));
}

/** Review is ancillary. A failed page never invalidates the film or requests another render. */
export async function writeEditReviews(options: Options): Promise<EditReview> {
  const { timeline, variants, quality, ffmpeg, ffprobe, title } = options;
  const result: EditReview = { path: null, items: [], warnings: [] };
  const talk = timeline.sourceGapPolicy === "single-take-talking-head" || timeline.pacing?.profile === "talk";
  const sourceLabel = talk ? "口播精剪" : "素材剪辑";
  const root = options.outDir;
  if (typeof root !== "string" || quality.passed !== true || !Array.isArray(quality.assets)) {
    result.warnings.push("逐镜验片未生成，缺少通过的后期质检记录");
    return result;
  }
  // Review one delivered form per variant, then the clean master. Never substitute
  // a work file or a stale sibling when the requested form is missing.
  for (const [index, scope] of [...variants, "master"].entries()) {
    try {
      const master = index === variants.length;
      if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(scope) || !master && scope === "master") {
        throw new Error("版本标识无效");
      }
      const form = options.burned ? "burned" : options.subtitles && !options.danmaku ? "softsub" : "video";
      const id = master ? "master" : options.danmaku ? `danmaku:${index}` : `${scope}:${form}`;
      const suffix = (form === "video" ? "" : "." + form) + (options.danmaku ? ".danmaku" : "");
      const expected = master ? join("master", "master-clean.mp4") : join("variants", scope, scope + suffix + ".mp4");
      const asset = quality.assets.find(row => row.id === id);
      if (!asset?.passed || !asset.decoded || asset.media !== "video" || asset.path !== expected
          || !/^[a-f0-9]{64}$/.test(asset.sha256) || !asset.probe || !(asset.probe.videoDuration > 0)) {
        throw new Error("交付形态与质检记录不符");
      }
      const file = join(root, expected);
      checkFile(file);
      const page = file.slice(0, -4) + ".review.html";
      if (lstatSync(page, { throwIfNoEntry: false })) throw new Error("同名验片页已存在，保留原文件");
      if (await digest(file) !== asset.sha256) throw new Error("成片与质检摘要不符");
      const proofs = quality.assets.filter(row => row.passed && row.media === "json" && row.id.startsWith("processing:")
        && row.document?.stage === "transitions" && row.document.id === scope);
      let cuts;
      try {
        const execution = proofs.length === 1 && proofs[0]?.document?.execution;
        if (!execution) throw new Error("缺少唯一的逐刀执行记录");
        cuts = editReviewCuts(timeline, execution, asset.probe.videoDuration);
      } catch (error) {
        result.warnings.push(`${scope} 无法按镜头定位，${describe(error)}`);
      }
      const { writeFilmReview } = await import("./film-review.mts");
      const review = await writeFilmReview({ file, title, sourceLabel, edition: master ? "干净母版" : scope,
        cuts, ffmpeg, ffprobe });
      if (review.path !== page || review.videoSha256 !== asset.sha256) throw new Error("验片回执与本次交付不符");
      checkFile(file);
      checkFile(page);
      if (await digest(page) !== review.sha256) throw new Error("验片页与回执摘要不符");
      result.items.push({ scope, file, ...review });
      result.path ??= page;
      for (const warning of review.warnings) result.warnings.push(`${scope} · ${warning}`);
    } catch (error) {
      result.warnings.push(`${label(scope)} 逐镜验片未生成，${describe(error)}`);
    }
  }
  return result;
}
