import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, lstatSync, linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { validateCuts, type ReviewCut, type FilmReviewInput } from "../../../packages/video-studio/src/film-review/player.mjs";

export interface FilmReviewOptions {
  file: string;
  title: string;
  sourceLabel?: string;
  edition?: string;
  cuts?: ReviewCut[];
  audioLabel?: string;
  ffmpeg?: string;
  ffprobe?: string;
}
export interface FilmReviewReceipt {
  path: string;
  videoSha256: string;
  sha256: string;
  shotCount: number;
  warnings: string[];
}
type Stream = { codec_type?: string; width?: number; height?: number; duration?: string; avg_frame_rate?: string; sample_rate?: string };

function readTool(tool: string, args: string[], consume: (chunk: Buffer) => void) {
  return new Promise<void>((done, fail) => {
    const child = spawn(tool, args, { stdio: ["ignore", "pipe", "ignore"], timeout: 120000,
      env: { PATH: process.env.PATH, LANG: "C" } });
    child.once("error", fail);
    child.stdout.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      try { consume(chunk); } catch (error) { child.kill(); fail(error); }
    });
    child.once("close", (code, signal) => code === 0 && !signal ? done() : fail(new Error("FILM_REVIEW_MEDIA_TOOL_FAILED")));
  });
}

async function probe(file: string, ffprobe: string) {
  let raw = "";
  await readTool(ffprobe, ["-v","error","-protocol_whitelist","file,pipe","-f","mov","-show_entries",
    "stream=codec_type,width,height,duration,avg_frame_rate,sample_rate:format=duration","-of","json",file], chunk => {
    raw += chunk.toString("utf8");
    if (raw.length > 1024*1024) throw new Error("FILM_REVIEW_PROBE_TOO_LARGE");
  });
  const doc = JSON.parse(raw) as { streams: Stream[]; format?: {duration?:string} };
  const video = doc.streams.find(s=>s.codec_type==="video");
  const audio = doc.streams.find(s=>s.codec_type==="audio");
  const duration = Number(video?.duration) || Number(doc.format?.duration);
  const [a,b] = (video?.avg_frame_rate || "").split("/");
  const fps = Number(a)/Number(b);
  if (!video?.width || !video.height || !Number.isFinite(duration) || duration<=0) throw new Error("FILM_REVIEW_INVALID_VIDEO");
  return { duration, hasAudio: Boolean(audio), fps: Number.isFinite(fps) && fps>0 ? fps : undefined,
    sampleRate: audio?.sample_rate ? Number(audio.sample_rate) : undefined };
}

// Keep one aggregate per 10 ms, never the full decoded soundtrack.
async function readEnergy(file: string, ffmpeg: string, duration: number) {
  const bins: number[]=[];
  let sum=0, n=0, odd=-1;
  function push(v: number) {
    sum+=v*v;
    if (++n===960) {
      bins.push(Number((sum/n/1073741824).toPrecision(7)));
      n=0;sum=0;
    }
  }
  await readTool(ffmpeg,["-nostdin","-v","error","-xerror","-protocol_whitelist","file,pipe","-f","mov",
    "-i",file,"-map","0:a:0","-vn","-ac","2","-ar","48000","-t",String(duration+0.05),"-f","s16le","pipe:1"],chunk=>{
    let i=0;
    if (odd>=0 && chunk.length) { push(odd+chunk.readInt8(0)*256); odd=-1; i++; }
    for (; i+1<chunk.length; i+=2) push(chunk.readInt16LE(i));
    if (i<chunk.length) odd=chunk.readUInt8(i);
  });
  if (n) bins.push(sum/n/1073741824);
  if (!bins.length || odd!==-1 || Math.abs(bins.length/100-duration)>0.2) throw new Error("FILM_REVIEW_AUDIO_CLOCK_MISMATCH");
  return bins;
}

function renderDocument(input: FilmReviewInput) {
  const player=readFileSync(new URL("../../../packages/video-studio/src/film-review/player.mjs",import.meta.url),"utf8");
  if (/<\/script/i.test(player)) throw new Error("FILM_REVIEW_INVALID_MODULE");
  const json=JSON.stringify(input).replace(/[<>&\u2028\u2029]/gu,c=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src 'self' file:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>成片验片</title>
<style>body{margin:0;background:#0a1117;color:#eef4f3}</style></head><body>
<div id="app"></div><noscript>请启用本地脚本，或直接播放同目录视频。</noscript>
<script type="application/json" id="delivery">${json}</script>
<script type="module">
${player}
const review=JSON.parse(document.getElementById("delivery").textContent);
document.title=review.title+" · 镜头与声音";
mountFilmReview(document.getElementById("app"),review);
</script></body></html>\n`;
}

export async function writeFilmReview(options: FilmReviewOptions): Promise<FilmReviewReceipt> {
  const file=resolve(options.file);
  const before=lstatSync(file);
  if (!before.isFile() || !before.size || !/\.mp4$/iu.test(file)) throw new Error("FILM_REVIEW_INPUT_INVALID");
  const path=file.replace(/\.mp4$/iu,".review.html");
  const facts=await probe(file,options.ffprobe||"ffprobe");
  const warnings: string[]=[];
  const cuts=validateCuts(options.cuts,facts.duration,Math.max(0.05,1/(facts.fps||24)+0.005));
  if (!cuts.length) warnings.push("未取得与成片一致的镜头时间轴，仅提供整片播放。");
  let energy: number[] | undefined;
  if (facts.hasAudio && facts.duration<=1800) {
    try { energy=await readEnergy(file,options.ffmpeg||"ffmpeg",facts.duration); }
    catch { warnings.push("未能读取完整音轨，已省略波形与电平差。"); }
  } else if (facts.hasAudio) warnings.push("片长超过 30 分钟，未生成波形。");
  const h=createHash("sha256");
  for await (const bytes of createReadStream(file)) h.update(bytes);
  const videoSha256=h.digest("hex");
  const html=renderDocument({...facts,src:encodeURIComponent(basename(file)),title:options.title,edition:options.edition,
    sourceLabel:options.sourceLabel,audioLabel:options.audioLabel,cuts,videoSha256,warnings,energy});
  const tmp=join(dirname(file),"."+randomUUID()+".review-pending");
  writeFileSync(tmp,html,{flag:"wx",mode:0o600});
  try {
    const after=lstatSync(file);
    if (!after.isFile() || before.dev!==after.dev || before.ino!==after.ino || before.size!==after.size
      || before.mtimeMs!==after.mtimeMs || before.ctimeMs!==after.ctimeMs) throw new Error("FILM_REVIEW_SOURCE_CHANGED");
    linkSync(tmp,path);
  } finally { rmSync(tmp,{force:true}); }
  return {path,videoSha256,sha256:createHash("sha256").update(html).digest("hex"),shotCount:cuts.length,warnings};
}


// A preview may only use the timeline actually executed by compose-film. The
// compositor has already accounted for overlaps, frame conversion and retiming.
interface ComposeReceipt {
  schemaVersion: string;
  outputSha256: string;
  shotCount: number;
  cuts: Array<{ enteringShot: number; at: number }>;
  outputVideoDurationSec: number;
}
interface Shot {
  shotId: string;
  sceneType?: string;
  [key: string]: unknown;
}

const labels = new Map(Object.entries({
  opening: "开场", conflict: "冲突", emotional_climax: "高潮", establishing: "环境交代",
  resolution: "收束", hook: "引子", closeup: "特写", transition: "过渡", ending: "尾声",
}));

function displayText(value: unknown) {
  return typeof value === "string" ? value.trim().replace(/\s+/gu," ") : "";
}

export function composedReviewCuts(receipt: ComposeReceipt, outputSha256: string, order: string[], shots: Shot[]): ReviewCut[] {
  if (receipt?.schemaVersion !== "workloom.compose-timeline/v1" || !/^[0-9a-f]{64}$/u.test(outputSha256)
    || receipt.outputSha256 !== outputSha256 || receipt.shotCount !== order.length
    || !Array.isArray(receipt.cuts) || receipt.cuts.length !== order.length - 1
    || receipt.cuts.some((cut, index) => cut?.enteringShot !== index+2)) return [];
  const cards = new Map(shots.map(shot => [shot.shotId,shot]));
  if (cards.size !== shots.length || order.some(id => !cards.has(id))) return [];
  const boundaries = [0,...receipt.cuts.map(entry => entry.at),receipt.outputVideoDurationSec];
  const cuts = order.map((id, i) => {
    const shot = cards.get(id)!;
    const fields = shot.fields as Record<string, unknown> | undefined;
    return {
      start: boundaries[i]!, end: boundaries[i+1]!,
      title: displayText(shot.title) || labels.get(shot.sceneType || "") || "镜头 "+(i+1),
      note: displayText(fields?.director_instruction) || displayText(shot.sceneDescription) || displayText(shot.action),
    };
  });
  return validateCuts(cuts, receipt.outputVideoDurationSec);
}

export function offsetReviewCuts(cuts: ReviewCut[], introSeconds: number): ReviewCut[] {
  if (!cuts.length || !Number.isFinite(introSeconds) || introSeconds<0) return [];
  if (introSeconds === 0) return cuts;
  return [{start:0,end:introSeconds,title:"封面",note:"静音片头",silentIntro:true},
    ...cuts.map(row => ({...row,start:row.start+introSeconds,end:row.end+introSeconds}))];
}
