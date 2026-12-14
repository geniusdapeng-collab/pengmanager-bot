// This browser module is also embedded verbatim in the offline delivery page.
// Keep it dependency-free. No request, file path or transcript enters HTML markup.
const seconds = n => Number.isFinite(n) && n > 0;
const rounded = s => Number(s.toFixed(3));
const pad = n => String(n).padStart(2, "0");
const countText = n => n < 11 ? "零一二三四五六七八九十"[n] : String(n);
function stamp(s, tenths = false) {
  const ticks = Math.floor((s + 0.00001) * 10);
  const sec = Math.floor(ticks / 10);
  const hh = sec >= 3600 ? pad(Math.floor(sec / 3600)) + ":" : "";
  return hh + pad(Math.floor(sec / 60) % 60) + ":" + pad(sec % 60)
    + (tenths || ticks % 10 ? "." + ticks % 10 : "");
}
const clean = (text, limit) => typeof text === "string" ? Array.from(text.trim().replace(/\s+/g," ")).slice(0,limit).join("") : "";

/** Refuse a partial or reordered timeline. Keep precise cut boundaries, adjusting only the last frame. */
export function validateCuts(rows, duration, tolerance = 0.05) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 2000 || !seconds(duration)) return [];
  let next = 0;
  const result = [];
  for (const row of rows) {
    if (!row || !Number.isFinite(row.start) || row.start < 0 || Math.abs(row.start-next)>0.001
      || !seconds(row.end) || row.end<=next || row.end<=row.start || next>=duration) return [];
    result.push({start:next, end:row.end, title:clean(row.title,64), note:clean(row.note,160),
      ...(row.silentIntro===true && !result.length ? {silentIntro:true} : {})});
    next = row.end;
  }
  if (Math.abs(next-duration)>tolerance) return [];
  result[result.length-1].end = duration;
  return result;
}

export function measureCuts(power, cuts) {
  // Compare equal windows. A silent window has no finite relative dB value.
  return cuts.slice(1).map(({start}, idx) => {
    const mid = Math.round(start*100);
    // A silent opening can contain AAC pre-echo at the first non-silent frame.
    // The authored transition has no valid before/after ratio in that case.
    if (cuts[idx].silentIntro===true || !power || mid<25 || power.length-mid<25 || cuts[idx].end-cuts[idx].start<0.25
      || cuts[idx+1].end-start<0.25) return null;
    let l=0, r=0;
    for (let i=0; i<25; i++) { l+=power[mid-1-i]; r+=power[mid+i]; }
    return l>0 && r>0 && Number.isFinite(r/l) ? 10*Math.log10(r/l) : null;
  });
}

export function estimateCuts(samples, duration) {
  if (!Array.isArray(samples) || samples.length<3 || !seconds(duration)) return [];
  const sorted=samples.map(s=>s.delta).sort((a,b)=>a-b);
  const floor=Math.max(18, 3.6*sorted[Math.floor(sorted.length/2)]);
  const picked=[];
  for (const row of [...samples].sort((a,b)=>b.delta-a.delta)) {
    if (!Number.isFinite(row.delta) || row.delta<floor || !Number.isFinite(row.time)
      || row.time<0.5 || duration-row.time<0.5 || picked.some(t=>Math.abs(t-row.time)<0.8)) continue;
    picked.push(row.time);
    if (picked.length>=48) break;
  }
  const starts=[0,...picked.sort((a,b)=>a-b)];
  return picked.length ? starts.map((start,i)=>({start,end:starts[i+1]??duration,title:"候选镜头 "+(i+1)})) : [];
}

function energyFromBuffer(audio) {
  const channels = Array.from({length:audio.numberOfChannels},(_,i)=>audio.getChannelData(i));
  const bins = [];
  for (let tick=0;tick<Math.ceil(audio.duration*100);tick++) {
    const a=Math.round(tick*audio.sampleRate/100), b=Math.min(audio.length,Math.round((tick+1)*audio.sampleRate/100));
    let sum=0;
    for (const ch of channels) for (let i=a;i<b;i++) sum+=ch[i]*ch[i];
    bins.push(sum/Math.max(1,(b-a)*channels.length));
  }
  return bins;
}

// Avoid a second unbounded media download or a long decoded PCM allocation in a browser.
async function webAudio(src, duration, signal) {
  if (!seconds(duration) || duration>240 || !globalThis.OfflineAudioContext) throw new Error("audio limit");
  const limit = 32*1024*1024;
  const res = await fetch(src,{signal,credentials:"same-origin",redirect:"error"});
  if (!res.ok || !res.body || Number(res.headers.get("content-length"))>limit) {
    await res.body?.cancel();
    throw new Error("audio size");
  }
  const reader=res.body.getReader();
  const parts=[];
  let n=0;
  for (;;) {
    const {done,value}=await reader.read();
    if (done) break;
    n+=value.byteLength;
    if (n>limit) { await reader.cancel(); throw new Error("audio size"); }
    parts.push(value);
  }
  const ctx=new OfflineAudioContext(2,1,24000);
  const audio=await ctx.decodeAudioData(await new Blob(parts).arrayBuffer());
  if (signal.aborted || Math.abs(audio.duration-duration)>0.25) throw new Error("audio duration");
  return {power:energyFromBuffer(audio)};
}

function seekPreview(v, event, signal, trigger) {
  return new Promise((ok, fail)=>{
    const done=()=>end(true), stop=()=>end(false);
    const timer=setTimeout(stop,15000);
    function end(good) {
      clearTimeout(timer);
      v.removeEventListener(event,done);
      v.removeEventListener("error",stop);
      signal.removeEventListener("abort",stop);
      if (good) ok(); else fail(new Error("preview frame unavailable"));
    }
    if (signal.aborted) { stop(); return; }
    v.addEventListener(event,done);
    v.addEventListener("error",stop);
    signal.addEventListener("abort",stop);
    try { trigger(); } catch { stop(); }
  });
}

// Only static UI is parsed as markup. Dynamic text is always assigned via textContent.
const layout=`<style>
*{box-sizing:border-box}
:host{--bg:#0a1117;--surface:#111d25;--line:#293940;--ink:#eef4f3;--muted:#a3b8c0;--accent:#ffcc88;--mint:#8bd4cf;--mono:ui-monospace,Menlo,Consolas,monospace}
:host{display:block;container-type:inline-size;color-scheme:dark;margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:1350px;margin:auto;padding:28px 4cqw 30px}
header,footer,.row,.info,.status{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
header{margin:0 0 22px}
.brand{display:flex;align-items:center;gap:10px;color:var(--mint);font:600 12px/18px var(--mono);letter-spacing:.12em}
.brand svg{width:30px;height:18px}
h1{font:600 clamp(28px,3cqw,40px)/1.28 "Songti SC","STSong",serif;letter-spacing:.055em;margin:9px 0 0}
.tiny,footer{color:var(--muted);font-size:13px}
.info{gap:18px}
a{color:var(--ink);text-decoration:none;border-bottom:1px solid #749297;padding:4px 0}
a:hover{color:var(--mint);border-color:currentColor}
button,a{touch-action:manipulation}
button{color:inherit;font:inherit;text-align:left;padding:0;border:0;background:transparent;cursor:pointer;transition:background .15s}
button:hover:enabled{background-color:#22353e}
button:active:enabled{box-shadow:0 0 0 1px var(--accent) inset}
button:disabled{cursor:wait;opacity:.55}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.layout{display:grid;grid-template-columns:minmax(0,1.98fr) minmax(322px,1fr);gap:26px}
.stage{min-width:0}
video{width:100%;aspect-ratio:854/480;display:block;background:black;border-radius:6px}
.status{margin:12px 0 14px;font-size:13px}
time,.mono,.counter{font-family:var(--mono);font-variant-numeric:tabular-nums}
.counter{color:var(--accent);font-size:15px}
.counter span{color:var(--muted);font-size:12px}
#readout{color:var(--muted)}
#timeline{position:relative;display:flex;isolation:isolate}
#timeline button{display:grid;place-items:center;flex:var(--sec) 1 0;min-width:0;padding:5px 0;border:1px solid var(--bg);background:#243943;color:#cde3e6;font:12px/22px var(--mono)}
#timeline button:hover{background:#33515b}
#timeline button[aria-current]{color:#211601;background:var(--accent)}
#timeline button:first-child{border-radius:6px 0 0 6px}
#timeline button:last-child{border-radius:0 6px 6px 0}
#timeline:after{content:"";pointer-events:none;position:absolute;left:var(--now,0%);top:calc(100% + 1px);height:62px;width:2px;background:white;box-shadow:0 0 5px #071117}
svg.wave{width:100%;height:56px;display:block;overflow:visible;margin:4px 0 6px}
#shots{display:grid;gap:7px}
aside h2,.aud h2{font-size:16px;margin:0;font-weight:600}
aside>.row{margin:0 0 12px}
#shots button{border:1px solid var(--line);border-radius:6px;padding:10px 12px;display:grid;grid-template-columns:76px 1fr;align-items:center;gap:13px}
#shots button[aria-current]{border-color:#ba915a;background:#292821}
.thumb{background:#1c343d;width:100%;object-fit:cover;aspect-ratio:16 / 9;border-radius:3px}
#shots p{text-wrap:pretty;font-size:12px;color:var(--muted);margin:3px 0 0;line-height:1.55}
#shots time{color:var(--mint);font-size:12px}
#shots button[aria-current] time{color:var(--accent)}
strong{font-weight:600}
.aud{padding:18px 0 0;margin:19px 0 0;border-top:1px solid var(--line)}
.aud p{font-size:13px;color:var(--muted);margin:6px 0 13px}
#cuts{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
#cuts button{border-radius:6px;padding:11px 15px;background:var(--surface);border:1px solid var(--line)}
#cuts button:hover{background-color:#243941}
#cuts button[aria-pressed=true]{border-color:var(--mint)}
#cuts button.strong .mono{color:var(--accent)}
#cuts .row{font-size:13px;gap:4px}
#cuts time{display:block;font-size:12px;color:var(--muted);margin-bottom:4px}
details{margin-top:21px;padding:13px 0;color:var(--muted);font-size:13px;border-block:1px solid var(--line)}
summary{cursor:pointer;color:var(--ink)}
summary:hover{color:var(--accent)}
details p{margin:9px 0 0}
footer{margin-top:15px}
#notice{background:#372424;color:#ffdfc4;padding:12px 15px;border-radius:6px}
[hidden]{display:none!important}
@container(max-width:1000px){.layout{grid-template-columns:minmax(0,1.55fr) minmax(290px,1fr);gap:18px}#shots button{grid-template-columns:60px 1fr;padding:9px;gap:9px}#cuts{grid-template-columns:1fr 1fr}}
@container(max-width:810px){main{padding:18px 17px 24px}header{margin-bottom:15px;gap:10px}.info{gap:15px}.layout{grid-template-columns:1fr;gap:5px}#shots button{grid-template-columns:82px 1fr}#cuts button{padding:9px}#cuts .row{font-size:12px}.aud .row,.status,footer{gap:6px}.counter{font-size:13px}.tiny{font-size:12px}h1{margin-top:6px}}
@media(prefers-reduced-motion:reduce){button{transition:none}}

main{overflow-wrap:anywhere}
button{min-width:0}
button:focus-visible,video:focus-visible,summary:focus-visible,a:focus-visible{outline:2px solid var(--accent)}
#shots{max-height:min(65vh,660px);overflow:auto;scrollbar-width:thin;padding:2px;overscroll-behavior:contain}
#shots button{width:100%}
#shots .row{gap:3px 8px}
#shots .note{display:block;line-height:1.55;font-size:12px;color:var(--muted);margin-top:4px}
#shots time{font-size:11.5px}
#timeline button{overflow:hidden;text-overflow:clip;white-space:nowrap}
#timeline button[data-small]{font-size:0}
#timeline button[data-small]:focus-visible{font-size:11px;overflow:visible;position:relative;z-index:1}
#timeline[data-packed] button{min-width:0;padding:0;border:0}
#cuts{max-height:330px;overflow:auto;padding:2px}
.aud{clear:both}
#film{max-height:72vh;object-fit:contain}
#film.portrait{aspect-ratio:auto;height:clamp(240px,65vh,680px)}
#tips{color:var(--muted);font-size:13px}
#tips:empty{display:none}
#open:focus-visible{outline-offset:1px}
#readout{max-width:73%;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
#waveBox{height:60px;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:12px}
#waveBox svg{margin:0}
#timeline[data-no-wave]:after{height:6px;top:calc(100% - 6px)}
@container(max-width:810px){#shots{max-height:395px}.stage{position:sticky;top:0;z-index:1;background:var(--bg)}#film{max-height:42vh}.counter{white-space:nowrap}.status{margin:6px 0}#timeline button{padding:2px 0}.stage{margin-bottom:6px}#readout{font-size:12px;max-width:54%}}
@container(max-width:520px){#shots button{grid-template-columns:70px minmax(0,1fr)}#shots strong{font-size:14px}#cuts{gap:6px}#cuts button{padding:8px}main{padding:12px}#readout{max-width:46%}}
@container(max-width:340px){#cuts{grid-template-columns:1fr}.stage{position:static}.info{flex-wrap:wrap}}
@media(max-height:510px){.stage{position:static}}
</style>
<main lang="zh-CN">
<header><div>
<div class="brand"><svg viewBox="0 0 30 18" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M0 6q5-6 10 0t10 0t10 0M0 13q5-6 10 0t10 0t10 0"/></svg>EDIT <span id="edition"></span></div>
<h1 id="title"></h1></div>
<div class="info tiny"><span id="source"></span><a id="open" target="_blank" rel="noopener noreferrer" hidden>打开 MP4 ↗</a></div></header>
<div class="layout">
<div class="stage">
<video id="film" preload="metadata" playsinline controls aria-label="成片播放"></video>
<p id="notice" role="alert" hidden></p>
<div class="status"><div class="counter"><time id="clock">00:00.0</time> <span id="length"></span></div><span id="readout" role="status">正在读取成片…</span></div>
<div id="timeline" aria-label="各镜头的实际时长"></div>
<div id="waveBox"></div>
</div>
<aside>
<div class="row"><h2 id="count">镜头分解</h2><span class="tiny" id="hint">点选镜头，从起点播放</span></div>
<div id="shots"></div>
</aside>
</div>
<section class="aud" id="audio" hidden>
<div class="row"><h2 id="listen"></h2><span class="tiny">点选一次，播放切点前后各 1.5 秒</span></div>
<p id="explain"></p>
<div id="cuts"></div>
</section>
<div id="tips" role="status"></div>
<details><summary>成片信息与测量说明</summary><p id="meta"></p><p id="proof"></p></details>
<footer><span id="format" class="mono"></span><span id="mode"></span></footer>
</main>`;

function node(name,text,className) {
  const el=document.createElement(name);
  if (text!=null) el.textContent=text;
  if (className) el.className=className;
  return el;
}

function safeSource(src) {
  if (typeof src!=="string" || !src.trim()) return false;
  if (/^data:video\/(mp4|webm|quicktime);base64,/i.test(src)) return true;
  try {
    const url=new URL(src,document.baseURI);
    if (url.username || url.password) return false;
    if (url.protocol==="file:") return location.protocol==="file:" && !/[\\/:?#]/.test(src) && !/%2f|%5c/i.test(src);
    return url.protocol==="blob:" ? url.origin===location.origin : /^https?:$/.test(url.protocol);
  } catch { return false; }
}

export function mountFilmReview(host, input) {
  const root=host.shadowRoot || host.attachShadow({mode:"open"});
  root.innerHTML=layout;
  const $=id=>root.getElementById(id);
  const video=$("film"), timeline=$("timeline"), list=$("shots"), cuts=$("cuts");
  const controller=new AbortController(), {signal}=controller;
  const rows=[], notes=new Set();
  const text=(id,s)=>{ if ($(id).textContent!==s) $(id).textContent=s; };
  const notice=s=>{ text("notice",s); $("notice").hidden=!s; };
  const warn=s=>{ if (!signal.aborted) { notes.add(s); text("tips",[...notes].join("　")); } };
  const preview=document.createElement("video");
  preview.muted=true;
  preview.playsInline=true;
  preview.preload="auto";
  let tMax=0, active=-1, sampleEnd=null, frame=0, stopped=false, estimated=false, power=null;
  const source=clean(input.sourceLabel,60);
  const audio=clean(input.audioLabel,32);
  const title=clean(input.title,110)||"成片";
  const edition=clean(input.edition,28);
  const local=location.protocol==="file:";
  const on=(el,event,fn)=>el.addEventListener(event,fn,{signal});
  text("title",title);
  text("edition",edition?"/ "+edition:"/ 验片");
  text("source",source);
  text("mode",local?"仅在本机播放 · 无外部请求":"播放当前所选版本");
  video.setAttribute("aria-label",title);
  for(const msg of input.warnings??[]) warn(clean(msg,220));

  function resetSample() {
    sampleEnd=null;
    for(const b of cuts.children) b.setAttribute("aria-pressed","false");
  }
  function update() {
    if (!tMax || stopped || signal.aborted) return;
    const t=Math.min(tMax,Math.max(0,video.currentTime||0));
    if (sampleEnd!==null && (t>=sampleEnd || t<sampleEnd-3.1)) {
      resetSample();
      video.pause();
    }
    const current=rows.findIndex(s=>s.end>t);
    const i=current<0?rows.length-1:current;
    if(i!==active){
      [list,timeline].forEach(group=>{
        group.children[active]?.removeAttribute("aria-current");
        const b=group.children[i];
        b?.setAttribute("aria-current","true");
        if (b && group===list && group.scrollHeight>group.clientHeight) {
          const box=b.getBoundingClientRect(),view=group.getBoundingClientRect();
          if(box.top<view.top || box.bottom>view.bottom) group.scrollTop+=box.top-view.top-12;
        }
      });
      active=i;
    }
    text("clock",stamp(t,true));
    timeline.style.setProperty("--now",100*t/tMax+"%");
    const label=rows[i]?.title;
    text("readout",sampleEnd!==null?"试听转场 · "+stamp(sampleEnd-1.5):
      rows.length===1?(label||"整片"):"第 "+(i+1)+" 镜"+(label?"　"+label:""));
  }
  function animate(){update();if(!video.paused && !stopped && !signal.aborted)frame=requestAnimationFrame(animate)}
  async function play(t,b=null,end=null){
    if (stopped || signal.aborted) return;
    resetSample(); notice("");
    if(b){ sampleEnd=end; b.setAttribute("aria-pressed","true"); }
    try{video.currentTime=t;await video.play()}
    catch(e){
      if (signal.aborted || stopped || (e.name==="AbortError" && video.readyState>0)) return;
      resetSample();
      notice("浏览器未能播放。请点画面内的播放键，或用上方链接打开视频。");
    }
  }

  function drawPower() {
    const wave=$("waveBox");
    timeline.toggleAttribute("data-no-wave",!power);
    if (!power) { wave.textContent=input.hasAudio===false?"此版本没有音轨":"当前版本未提供可测量的声音波形"; return; }
    const size=Math.min(300,power.length);
    const series=[];
    let max=0;
    for (let i=0;i<size;i++) {
      const a=Math.floor(i*power.length/size), b=Math.floor((i+1)*power.length/size);
      let total=0;
      for(let k=a;k<b;k++) total+=power[k];
      const peak=Math.sqrt(total/(b-a));
      max=Math.max(peak,max);series.push(peak);
    }
    const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.setAttribute("viewBox","0 0 720 54");
    svg.setAttribute("preserveAspectRatio","none");
    svg.setAttribute("class","wave"); svg.setAttribute("role","img");
    svg.setAttribute("aria-label","当前版本音频波形");
    const path=document.createElementNS(svg.namespaceURI,"path");
    path.setAttribute("stroke","#80c9c6");path.setAttribute("stroke-width","1.36");
    path.setAttribute("d",series.map((v,i)=>{
      const h=max?24*Math.pow(v/max,0.77):0;
      return "M"+(720*(i+0.5)/size).toFixed(2)+" "+(27-h).toFixed(2)+"v"+(2*h).toFixed(2);
    }).join(""));
    svg.append(path);wave.replaceChildren(svg);
  }
  function drawCuts(){
    resetSample(); cuts.replaceChildren();
    const count=rows.length-1, silent=input.hasAudio===false;
    $("audio").hidden=count<1;
    if (count<1) return;
    const deltas=measureCuts(power,rows);
    let biggest=-1;
    text("listen",(silent?"看":"听")+(count===2?"两":countText(count))+"次转场");
    for (let i=1;i<rows.length;i++) {
      const row=rows[i],db=deltas[i-1];
      const b=node("button"), time=node("time","▷ "+stamp(row.start));
      b.type="button";
      const desc=node("span",null,"row");
      desc.append(node("strong",row.title||"进入第 "+(i+1)+" 镜"));
      if(db!==null) {
        const level=Number(db.toFixed(1));
        desc.append(node("span",(level>0?"+":"")+level.toFixed(1)+" dB","mono"));
        if(Math.abs(db)>=10)b.className="strong";
        if(biggest<0 || Math.abs(db)>Math.abs(deltas[biggest]))biggest=i-1;
      }
      b.append(time,desc);b.setAttribute("aria-pressed","false");
      b.addEventListener("click",()=>play(Math.max(0,row.start-1.5),b,row.start+1.5));
      cuts.append(b);
    }
    const intro=biggest>=0?"在可测的切点中，"+stamp(rows[biggest+1].start)+" 前后声音变化最大。":"";
    text("explain",intro+(power?"对比切点前后各 250 毫秒的均方根电平。静音或窗口不完整时省略数值。":
      silent?"本片没有音轨，可回看画面的衔接。":"可直接试听原片。无法测量电平时不显示分贝值。"));
  }

  function setRows(data) {
    active=-1;
    rows.splice(0,rows.length,...data);
    list.replaceChildren();timeline.replaceChildren();
    text("count",rows.length===1?"整片播放":countText(rows.length)+"镜分解");
    text("hint",estimated?"画面推测 · 点选播放":rows.length===1?"点选从头播放":"点选镜头，从起点播放");
    timeline.toggleAttribute("data-packed",rows.length>25);
    rows.forEach((r,i)=>{
      const label=r.title||"第 "+(i+1)+" 镜";
      const range=stamp(r.start)+"–"+stamp(r.end);
      const b=node("button"), canvas=node("canvas",null,"thumb");
      canvas.width=176;canvas.height=99;canvas.setAttribute("aria-hidden","true");
      const desc=node("span"),line=node("span",null,"row");
      line.append(node("strong",label),node("time",range));
      desc.append(line);
      if(r.note)desc.append(node("span",r.note,"note"));
      b.append(canvas,desc); list.append(b);
      const length=r.end-r.start;
      const bar=node("button",rounded(length)+"s");
      bar.style.setProperty("--sec",String(length));
      bar.toggleAttribute("data-small",length/tMax<0.06);
      bar.title=label+" · "+range;
      bar.setAttribute("aria-label",bar.title);
      timeline.append(bar);
      for(const target of [bar,b]){
        target.type="button";
        target.addEventListener("click",()=>play(r.start));
      }
    });
    drawCuts();update();
  }

  async function readFrames(detect) {
    const at=async s=>seekPreview(preview,"seeked",signal,()=>{preview.currentTime=s;});
    await seekPreview(preview,"loadedmetadata",signal,()=>{preview.src=video.currentSrc||video.src;});
    if(detect && tMax>=1 && tMax<=180){
      const raster=node("canvas");raster.width=44;raster.height=24;
      const ctx=raster.getContext("2d",{willReadFrequently:true});
      const samples=[];
      let old=null;
      const step=Math.max(0.25,tMax/240);
      for (let t=step/2;t<tMax;t+=step){
        await at(t);
        ctx.drawImage(preview,0,0,44,24);
        const pixels=ctx.getImageData(0,0,44,24).data;
        if(old){
          let sum=0;
          for(let j=0;j<pixels.length;j+=4)sum+=Math.abs(old[j]-pixels[j])+Math.abs(old[j+1]-pixels[j+1])+Math.abs(old[j+2]-pixels[j+2]);
          samples.push({time:rounded(t-step/2),delta:sum/(44*24*3)});
        }
        old=pixels;
      }
      const guess=estimateCuts(samples,tMax);
      if(guess.length){
        estimated=true;
        setRows(guess);
        warn("未附最终剪辑时间轴。候选切点来自画面抽样，实际位置以画面为准。");
      }else text("hint","没有可靠切点 · 整片播放");
    }
    const targets=[...list.querySelectorAll("canvas")];
    for(let i=0;i<targets.length;i++){
      const canvas=targets[i],r=rows[i];
      await at(r.start+(r.end-r.start)/2);
      const w=preview.videoWidth,h=preview.videoHeight;
      const scale=Math.max(176/w,99/h);
      canvas.getContext("2d").drawImage(preview,(176-scale*w)/2,(99-scale*h)/2,scale*w,scale*h);
    }
  }


  function stopPreview() {
    preview.pause();preview.removeAttribute("src");preview.load();
  }
  function fail(){
    stopped=true;
    cancelAnimationFrame(frame); resetSample();
    root.querySelectorAll("button").forEach(b=>{b.disabled=true;});
    text("readout","读取失败");
    text("hint","请重新选择成片");
    timeline.hidden=true; $("waveBox").hidden=true; $("audio").hidden=true;
    stopPreview();
    notice(local?"无法播放。请保留验片页与对应视频的相邻位置，或直接打开原文件。":
      "视频不可用，链接可能已失效。请返回成片列表刷新后重试。");
  }
  function loaded() {
    if (tMax || stopped) return;
    const d=video.duration;
    if(!seconds(d)){fail();return}
    tMax=d;
    const fps=seconds(input.fps)?input.fps:null;
    const tolerance=Math.max(0.05,1/(fps||24)+0.005);
    const specs=[video.videoWidth+" × "+video.videoHeight,fps?rounded(fps)+" fps":"",
      seconds(input.sampleRate)?(input.sampleRate/1000)+" kHz":""].filter(Boolean);
    text("format",specs.join("　"));
    text("length","/ "+stamp(d,true));
    text("source",[source,rounded(d)+" 秒",input.hasAudio===false?"无音轨":audio].filter(Boolean).join(" · "));
    video.classList.toggle("portrait",video.videoHeight>video.videoWidth);
    const validDuration=!seconds(input.duration)||Math.abs(d-input.duration)<=tolerance;
    const data=validDuration?validateCuts(input.cuts,d,tolerance):[];
    if(!validDuration || (input.cuts?.length && !data.length)) warn("成片与所附时间轴不一致，已停用原切点。");
    if(validDuration && input.hasAudio!==false && Array.isArray(input.energy) && input.energy.length &&
      Math.abs(input.energy.length/100-d)<0.25 && input.energy.every(v=>Number.isFinite(v)&&v>=0)) power=input.energy;
    drawPower();
    setRows(data.length?data:[{start:0,end:d,title:"整片"}]);
    text("meta",(data.length?"镜头依据交付时间轴排列，转场重叠按入场时刻定位。":"当前没有匹配的交付时间轴。")+
      "缩略图来自对应段落中点。波形使用成片音轨测量，仅供剪辑参考。");
    text("proof",/^[0-9a-f]{64}$/.test(input.videoSha256||"")?"生成此页时的视频 SHA-256　"+input.videoSha256:"");
    if(!data.length) text("hint","可播放整片");
    const sameOrigin=local||video.src.startsWith("data:")||new URL(video.src).origin===location.origin;
    if(!sameOrigin){ warn("当前来源仅支持播放，未读取跨站画面与音频。"); return; }
    const detect=!data.length && !local && d>=1 && d<=180;
    if (detect) text("hint","正在查找候选切点…");
    readFrames(detect).catch(()=>{
      if(!signal.aborted && !stopped){
        warn("部分缩略图或切点无法读取，仍可使用视频控件。");
        if(!data.length && !estimated)text("hint","整片播放");
      }
    }).finally(stopPreview);
    if (!power && input.hasAudio!==false && !local && d<=240){
      text("waveBox","正在读取声音波形…");
      webAudio(video.src,d,signal).then(result=>{
        if (!signal.aborted && !stopped) {
          power=result.power; drawPower();
          if(sampleEnd===null)drawCuts();
          else video.addEventListener("pause",()=>drawCuts(),{once:true,signal});
        }
      }).catch(()=>{if(!signal.aborted)drawPower();});
    }
  }

  on(video,"timeupdate",update);
  on(video,"seeked",update);
  on(video,"loadedmetadata",loaded);
  on(video,"play",()=>{cancelAnimationFrame(frame);animate()});
  on(video,"pause",()=>{cancelAnimationFrame(frame);if(video.paused)resetSample();update()});
  on(video,"ended",resetSample);
  on(video,"error",fail);
  if(safeSource(input.src)){
    const open=$("open");
    open.href=input.src;
    open.hidden=false;
    if(input.src.startsWith("data:") || input.downloadName) {
      open.download=clean(input.downloadName,100)||"成片.mp4";
      open.textContent="下载 MP4 ↓";
    }
    video.src=input.src;
  }else fail();
  return ()=>{
    if (signal.aborted) return;
    controller.abort(); cancelAnimationFrame(frame);
    video.pause();video.removeAttribute("src");video.load();stopPreview();
    root.replaceChildren();
  };
}
