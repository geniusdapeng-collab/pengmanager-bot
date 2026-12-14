import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { composedReviewCuts, offsetReviewCuts, writeFilmReview } from "./lib/film-review.mts";
import { estimateCuts, measureCuts, validateCuts } from "../../packages/video-studio/src/film-review/player.mjs";

const hash = "e".repeat(64);
const cards = [
  { shotId:"one", sceneType:"opening", fields:{ director_instruction:"开门", prompt:"保密内容" } },
  { shotId:"two", sceneType:"resolution", sceneDescription:"闭门" },
];
const order = ["two","one"];
const receipt = {
  schemaVersion:"workloom.compose-timeline/v1", outputSha256:hash, shotCount:2,
  cuts:[{enteringShot:2,at:0.8}], outputVideoDurationSec:2,
};
const cuts = composedReviewCuts(receipt, hash, order, cards);

test("复用剪辑按实际顺序和已扣转场、已变速的入点排列", () => {
  assert.deepEqual(cuts, [
    {start:0,end:0.8,title:"收束",note:"闭门"},
    {start:0.8,end:2,title:"开场",note:"开门"},
  ]);
});
test("片头只给当前版本偏移一次，不改变其他版本或原顺序", () => {
  const extended = offsetReviewCuts(cuts,0.75);
  assert.deepEqual(extended.map(c=>[c.start,c.end]),[[0,0.75],[0.75,1.55],[1.55,2.75]]);
  assert.equal(offsetReviewCuts(cuts,0)[0]?.start,0);
  assert.deepEqual(offsetReviewCuts(cuts,-1),[]);
  assert.deepEqual(offsetReviewCuts([],1),[]);
});
test("过期回执、缺镜、重复编号、非法入场顺序均不得推断时长", () => {
  for(const bad of [{...receipt,outputSha256:"a".repeat(64)}, {...receipt,cuts:[]},
    {...receipt,cuts:[{enteringShot:1,at:1}]},{...receipt,shotCount:3}]) {
    assert.deepEqual(composedReviewCuts(bad,hash,order,cards),[]);
  }
  assert.deepEqual(composedReviewCuts(receipt,hash,["two","absent"],cards),[]);
  assert.deepEqual(composedReviewCuts(receipt,hash,order,[...cards,cards[0]!]),[]);
});
test("空、重叠、不连续、非有限或时长不符时退到整片，仅修正末帧", () => {
  assert.deepEqual(validateCuts([],2),[]);
  for(const start of [0.4,0.9,NaN,Infinity,-1]) {
    assert.deepEqual(validateCuts([cuts[0]!,{start,end:2}],2),[]);
  }
  assert.deepEqual(validateCuts(cuts,2.2),[]);
  assert.equal(validateCuts(cuts,2.04)[1]?.end,2.04);
  assert.equal(cuts[1]?.end,2);
});
test("两千段时间轴有界，超出时不展示部分镜头", () => {
  const max = Array.from({length:2000},(_,i)=>({start:i,end:i+1}));
  assert.equal(validateCuts(max,2000).length,2000);
  assert.deepEqual(validateCuts([...max,{start:2000,end:2001}],2001),[]);
});
test("电平差使用相邻 250 ms 的均方能量，弱声和静音分开处理", () => {
  const bins = [...Array(80).fill(0.25),...Array(120).fill(1)];
  assert.ok(Math.abs(measureCuts(bins,cuts)[0]!-6.0206)<0.001);
  assert.deepEqual(measureCuts(Array(200).fill(0),cuts),[null]);
  assert.deepEqual(measureCuts(bins.slice(0,95),cuts),[null]);
  assert.deepEqual(measureCuts(bins,[{start:0,end:0.2},{start:0.2,end:2}]),[null]);
});
test("静音封面尾帧出现 AAC 编码残差时不显示虚假的巨大电平跳变", () => {
  const rows=validateCuts(offsetReviewCuts(cuts,1.5),3.5);
  const bins=[...Array(149).fill(0),1e-10,...Array(80).fill(0.25),...Array(120).fill(1)];
  const delta=measureCuts(bins,rows);
  assert.equal(delta[0],null);
  assert.ok(Math.abs(delta[1]!-6.0206)<0.001);
  assert.ok(measureCuts(bins,rows.map(r=>({...r,silentIntro:undefined})))[0]!>80);
});
test("浏览器检测丢弃近邻和弱变化，稳定画面不凭空拆镜", () => {
  const samples = Array.from({length:28},(_,i)=>({time:i/4,delta:1}));
  assert.deepEqual(estimateCuts(samples,7),[]);
  for(const i of [0,4,5,14,27]) samples[i]!.delta=60;
  assert.deepEqual(estimateCuts(samples,7).map(c=>c.start),[0,1,3.5]);
});
const ffmpeg = process.env.WL_FFMPEG || "ffmpeg";
const ffprobe = process.env.WL_FFPROBE || "ffprobe";
const sha = (file:string) => createHash("sha256").update(readFileSync(file)).digest("hex");
function fixture(t:TestContext, sound=true) {
  const dir = mkdtempSync(join(tmpdir(),"film-review-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,"剪辑 #1 & 100%.mp4");
  const made = spawnSync(ffmpeg,["-nostdin","-v","error","-f","lavfi","-i","color=c=navy:s=160x90:r=24:d=2",
    ...(sound?["-f","lavfi","-i","sine=sample_rate=48000:duration=2","-c:a","aac"]:["-an"]),
    "-c:v","libx264","-pix_fmt","yuv420p",file],{encoding:"utf8",timeout:30000});
  assert.equal(made.status,0,String(made.error || made.stderr));
  return {file,ffmpeg,ffprobe,title:"片名",cuts};
}
function payload(path:string) {
  const json = readFileSync(path,"utf8").match(/id="delivery">(.+?)<\/script>/u);
  assert.ok(json?.[1]);
  return JSON.parse(json[1]);
}
test("实际 MP4 生成离线页、测量波形、关联同目录媒体和两个摘要", async t => {
  const input = fixture(t);
  const digest = sha(input.file);
  const page = await writeFilmReview(input);
  assert.equal(page.videoSha256,digest);
  assert.equal(sha(input.file),digest);
  assert.equal(page.sha256,sha(page.path));
  assert.equal(page.shotCount,2);
  const data = payload(page.path);
  assert.equal(data.fps,24);
  assert.equal(data.energy.length>=200,true);
  assert.equal(data.energy.some((p:number)=>p>0),true);
  assert.equal(decodeURIComponent(data.src),"剪辑 #1 & 100%.mp4");
  assert.equal(readFileSync(page.path,"utf8").includes(tmpdir()),false);
});
test("标题与镜头文字不能提前结束脚本或泄漏未公开字段", async t => {
  const title = "</script><img onerror='x'>\u2028";
  const page = await writeFilmReview({...fixture(t),title});
  const html = readFileSync(page.path,"utf8");
  assert.equal(html.includes("<img onerror"),false);
  assert.equal(html.includes("保密内容"),false);
  assert.equal(payload(page.path).title,title);
  assert.match(html,/default-src 'none'/u);
});
test("无音轨不显示波形，错版切点给出提示", async t => {
  const page = await writeFilmReview({...fixture(t,false),cuts:[{start:0,end:4}]});
  assert.equal(page.shotCount,0);
  assert.equal(page.warnings.length,1);
  assert.equal(payload(page.path).hasAudio,false);
  assert.equal(payload(page.path).energy,undefined);
});
test("读取音轨失败不阻断视频或假造静音波形", async t => {
  const input = fixture(t);
  const page = await writeFilmReview({...input,ffmpeg:input.file+".missing"});
  assert.equal(page.shotCount,2);
  assert.match(page.warnings.join(""),/音轨/u);
  assert.equal(payload(page.path).energy,undefined);
});
test("并发生成不覆盖已存在的页，不修改媒体", async t => {
  const source = fixture(t,false);
  const results = await Promise.allSettled([writeFilmReview(source),writeFilmReview(source)]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(results.filter(r=>r.status==="rejected" && r.reason.code==="EEXIST").length,1);
});
test("媒体符号链接、空文件和损坏文件在生成前拒绝", async t => {
  const input = fixture(t,false);
  const file = input.file+".link.mp4";
  symlinkSync(input.file,file);
  await assert.rejects(writeFilmReview({...input,file}),/INPUT_INVALID/u);
  writeFileSync(input.file,"");
  await assert.rejects(writeFilmReview(input),/INPUT_INVALID/u);
  writeFileSync(input.file,"invalid");
  await assert.rejects(writeFilmReview(input),/MEDIA_TOOL_FAILED/u);
});
test("已有验片页是符号链接时不得写入目标", async t => {
  const input = fixture(t,false);
  const digest = sha(input.file);
  symlinkSync(input.file,input.file.replace(/\.mp4$/u,".review.html"));
  await assert.rejects(writeFilmReview(input),/EEXIST/u);
  assert.equal(sha(input.file),digest);
});
