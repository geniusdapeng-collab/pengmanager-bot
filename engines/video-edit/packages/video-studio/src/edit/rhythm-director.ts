/** Story-aware bookends. Pure decisions bind real source ranges; media I/O belongs to the CLI. */
import { createHash } from 'node:crypto';
import { computeMasterTimeline, validateEditTimeline, type EditTimeline, type EditTimelineSegment } from './timeline.js';
import { parseTimecode } from './timecode.js';
import { planTransitions } from './transitions.js';
import { auditRhythmPlan, type RhythmPlanInput } from '../rhythm-plan.js';

export const RHYTHM_DIRECTION_SCHEMA = 'workloom.video-edit/rhythm-direction/v1';
export type DirectionMode = 'auto' | 'bookends' | 'opening' | 'ending' | 'natural';
export type RhythmEnd = 'opening' | 'ending';
export interface ProtectedInterval { inSeconds: number; outSeconds: number; kind: 'speech' | 'action'; reason: string }
export interface SafeRhythmRange { inSeconds: number; outSeconds: number; reason: string }
export interface RhythmShotFacts {
  eligibleFor: RhythmEnd[]; speechReviewed: boolean; actionReviewed: boolean;
  safeRanges: SafeRhythmRange[]; doNotCut?: ProtectedInterval[]; mustKeep?: ProtectedInterval[];
}
export interface RhythmAnalysis {
  asset?: { sha256?: string; rights?: { status?: string; declaredUsage?: string[] } };
  probe?: { speech?: { sentences?: Array<{start?:number;end?:number;text?:string}>; words?: Array<{start?:number;end?:number;text?:string}> };
    onScreenText?: Array<{t?:number;texts?:string[]}> };
  shots?: Array<{ shotId?: string; inTimecode?: string; outTimecode?: string; confidence?: number;
    evidence?: Array<{ t?: number; why?: string | null }>; quality?: { usable?: boolean | null; score?: number | null };
    content?: { speechText?: string | null; onScreenText?: string | null; coreMessage?: string | null;
      actions?: Array<{ start?: number | null; end?: number | null; what?: string }> };
    editing?: { rhythm?: RhythmShotFacts } }>;
}
export interface RhythmStory {
  rhythm?: { mode?: DirectionMode; opening?: { purpose: string; energy: number; reason: string };
    ending?: { purpose: string; energy: number; reason: string }; durationBand?: { minSeconds: number; maxSeconds: number };
    clipCount?: number; clipSeconds?: number; minLandingSeconds?: number; beatSync?: boolean;
    music?: { trackId?: string; sectionStartSeconds?: number; sectionEndSeconds?: number; entrySeconds?: number; repeat?: boolean } };
}
export interface RhythmMusic {
  schemaVersion: 'workloom.video-edit/rhythm-music/v1'; path: string; sha256: string; trackId: string;
  durationSeconds: number; onsetTimesSeconds: number[]; method: string;
  source: { path: string; sha256: string; trackId: string; license: string; sectionStartSeconds: number;
    sectionEndSeconds: number; entrySeconds: number; repeat: boolean };
}
export interface RhythmClockEntry { segmentId: string; startSeconds: number; endSeconds: number; overlapSeconds: number; concatStartSeconds: number; concatEndSeconds: number }
export interface RhythmDirection {
  schemaVersion: typeof RHYTHM_DIRECTION_SCHEMA; requestedMode: DirectionMode; mode: Exclude<DirectionMode,'auto'>;
  reasons: string[]; originalTimelineSha256: string; timelineSha256: string; storySha256: string; analysesSha256: string;
  originalSegmentIds: string[]; selections: Array<{ segmentId: string; sourceId: string; shotId: string; end: RhythmEnd; sourceIn: number; sourceOut: number; reason: string }>;
  protections: Array<ProtectedInterval & { sourceId: string; mustKeep: boolean }>;
  durationBand: { minSeconds: number; maxSeconds: number }; clipCount: number; minLandingSeconds: number;
  regions: Array<{ end: RhythmEnd; segmentIds: string[]; startSeconds: number; endSeconds: number; cutTimesSeconds: number[] }>;
  clock: RhythmClockEntry[]; expectedOutputSeconds: number; transitionMode: 'declared';
  beatSync: boolean; music: RhythmMusic | null; artisticQuality: 'unverified';
}
export type DirectedTimeline = EditTimeline & { rhythmDirection: RhythmDirection; rhythmPlan: RhythmPlanInput | null };
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const round = (n: number): number => Number(n.toFixed(6));
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const text = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0;
function fail(code: string, message: string): never { throw new Error(code + ': ' + message); }
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Validate JSON callers before defaults or media I/O can conceal malformed requests. */
export function assertRhythmStory(story: unknown): asserts story is RhythmStory {
  const object = (value: unknown, label: string, keys?: string[]): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('RHYTHM_DIRECTION_INPUT', label+' 必须为对象');
    const record=value as Record<string, unknown>;
    if (keys && Object.keys(record).some(key=>!keys.includes(key))) fail('RHYTHM_DIRECTION_INPUT', label+' 含未知字段');
    return record;
  };
  const number = (record: Record<string, unknown>, key: string, min: number, max: number, integer=false) => {
    const value=record[key];
    if (value!==undefined && (!finite(value)||value<min||value>max||integer&&!Number.isInteger(value))) fail('RHYTHM_DIRECTION_INPUT', key+' 数值非法');
  };
  const root=object(story,'story');
  if (root.rhythm===undefined) return;
  const request=object(root.rhythm,'rhythm',['mode','opening','ending','durationBand','clipCount','clipSeconds','minLandingSeconds','beatSync','music']);
  if (request.mode!==undefined && !['auto','bookends','opening','ending','natural'].includes(request.mode as string)) fail('RHYTHM_DIRECTION_INPUT','mode 非法');
  if (request.beatSync!==undefined && typeof request.beatSync!=='boolean') fail('RHYTHM_DIRECTION_INPUT','beatSync 必须为布尔值');
  number(request,'clipCount',2,12,true);number(request,'clipSeconds',0.4,1.2);number(request,'minLandingSeconds',1.5,20);
  for (const end of ['opening','ending']) if (request[end]!==undefined) {
    const intent=object(request[end],end,['purpose','energy','reason']);
    if (!['hook','preview','action','recap','payoff','dialogue','reflection','natural'].includes(intent.purpose as string)
      ||!finite(intent.energy)||intent.energy<0||intent.energy>1||!text(intent.reason)) fail('RHYTHM_DIRECTION_INPUT',end+' 故事目的/能量/理由非法');
  }
  if (request.durationBand!==undefined) {
    const band=object(request.durationBand,'durationBand',['minSeconds','maxSeconds']);
    if (!finite(band.minSeconds)||!finite(band.maxSeconds)||band.minSeconds<=0||band.maxSeconds<band.minSeconds||band.maxSeconds>1800) fail('RHYTHM_DIRECTION_INPUT','时长带非法');
  }
  if (request.music!==undefined) {
    const music=object(request.music,'music',['trackId','sectionStartSeconds','sectionEndSeconds','entrySeconds','repeat']);
    if (music.trackId!==undefined&&!text(music.trackId)) fail('RHYTHM_DIRECTION_INPUT','trackId 不能为空');
    if (music.repeat!==undefined&&typeof music.repeat!=='boolean') fail('RHYTHM_DIRECTION_INPUT','repeat 必须为布尔值');
    number(music,'sectionStartSeconds',0,Number.MAX_VALUE);number(music,'sectionEndSeconds',0,Number.MAX_VALUE);number(music,'entrySeconds',0,Number.MAX_VALUE);
    if (music.sectionEndSeconds!==undefined&&(music.sectionEndSeconds as number)<=(music.sectionStartSeconds as number??0)) fail('RHYTHM_DIRECTION_INPUT','音乐选段必须正向且非空');
  }
}

/** Paths can move; source bytes, output target and complete edits must not change after compilation. */
export function timelineRhythmDigest(timeline: EditTimeline): string {
  const value = clone(timeline) as EditTimeline & { rhythmDirection?: unknown; rhythmPlan?: unknown };
  delete value.rhythmDirection; delete value.rhythmPlan; delete value.validation;
  value.sources = value.sources.map(({ path: _path, ...source }) => ({ ...source, path: '' }));
  return hash(value);
}
export function rhythmOutputClock(timeline: EditTimeline): RhythmClockEntry[] {
  const transitions = planTransitions({ segments: timeline.segments, mode: 'declared', pacing: timeline.pacing, fps: timeline.target.fps });
  const overlaps = new Map(transitions.cuts.map(c => [c.incomingSegmentId,c.durationSeconds]));
  let cursor = 0, concat = 0;
  return timeline.segments.map(s => {
    const overlap = overlaps.get(s.segmentId) ?? 0;
    const start = round(cursor - overlap), duration = (s.sourceOut-s.sourceIn)/(s.speed??1);
    const item = { segmentId:s.segmentId, startSeconds:start, endSeconds:round(start+duration), overlapSeconds:overlap,
      concatStartSeconds:concat, concatEndSeconds:round(concat+duration) };
    cursor=item.endSeconds; concat=item.concatEndSeconds; return item;
  });
}
function intervalValid(r: SafeRhythmRange, limit: number): boolean {
  return !!r && finite(r.inSeconds) && finite(r.outSeconds) && r.inSeconds>=0 && r.outSeconds>r.inSeconds && r.outSeconds<=limit+0.001 && text(r.reason);
}
function protectedValid(r: ProtectedInterval, limit: number): boolean { return intervalValid(r,limit) && ['speech','action'].includes(r.kind); }
function partiallyCuts(start: number, end: number, range: ProtectedInterval): boolean {
  const overlaps = end > range.inSeconds+0.001 && start < range.outSeconds-0.001;
  return overlaps && (start>range.inSeconds+0.001 || end<range.outSeconds-0.001);
}
function assertProtections(timeline: EditTimeline, protections: RhythmDirection['protections']): void {
  for (const p of protections) {
    const segments = timeline.segments.filter(s=>s.sourceId===p.sourceId);
    if (segments.some(s=>partiallyCuts(s.sourceIn,s.sourceOut,p))) fail('RHYTHM_PROTECTED_CONTENT', p.sourceId + ' ' + p.kind + ' ' + p.reason);
    if (p.mustKeep && !segments.some(s=>s.sourceIn<=p.inSeconds+0.001 && s.sourceOut>=p.outSeconds-0.001 && (s.speed??1)===1)) {
      fail('RHYTHM_PROTECTED_CONTENT','必须保留完整区间 ' + p.sourceId + ' ' + p.reason);
    }
  }
}
interface Candidate {
  sourceId: string; shotId: string; range: SafeRhythmRange; eligibleFor: RhythmEnd[]; score: number;
  protections: ProtectedInterval[]; message: string; readingSeconds: number; neededInBody: boolean;
}
// Local editorial default, not an assertion about the viewer's reading ability.
const displayChars = (value: unknown) => text(value) ? [...value.replace(/[^\p{L}\p{N}]/gu,'')].length : 0;
const displayCharsPerSecond = 6;
function gather(timeline: Pick<EditTimeline,'sources'>, analyses: RhythmAnalysis[]) {
  const candidates: Candidate[] = [], protections: RhythmDirection['protections'] = [], reasons: string[] = [];
  for (const source of timeline.sources) {
    const firstCandidate=candidates.length, firstProtection=protections.length;
    const matches = analyses.filter(a=>a.asset?.sha256===source.sha256);
    if (matches.length>1) fail('RHYTHM_DIRECTION_INPUT','同一素材存在多份理解结果：' + source.sourceId);
    const analysis = matches[0];
    if (!analysis) { reasons.push(source.sourceId+' 没有绑定当前字节的理解结果'); continue; }
    if (analysis.asset?.rights?.status!=='cleared' || !analysis.asset.rights.declaredUsage?.includes('timeline-source')) { reasons.push(source.sourceId+' 未获时间轴使用许可'); continue; }
    const sentences=analysis.probe?.speech?.sentences??[], words=analysis.probe?.speech?.words??[];
    for(const intervals of [sentences,words])if(!Array.isArray(intervals)||intervals.some(s=>!s||!finite(s.start)||!finite(s.end)||s.start<0||s.end<=s.start||finite(source.durationSeconds)&&s.end>source.durationSeconds+0.001)) fail('RHYTHM_DIRECTION_INPUT','语音区间非法：'+source.sourceId);
    const sourceSpeech: ProtectedInterval[] = sentences.map(s=>({inSeconds:s.start!,outSeconds:s.end!,kind:'speech',reason:s.text||'完整台词'}));
    const wordProtections: ProtectedInterval[]=words.map(w=>({inSeconds:w.start!,outSeconds:w.end!,kind:'speech',reason:w.text||'完整词语'}));
    protections.push(...[...sourceSpeech,...wordProtections].map(p=>({...p,sourceId:source.sourceId,mustKeep:false})));
    const observations=analysis.probe?.onScreenText??[];
    if(!Array.isArray(observations)||observations.some(row=>!finite(row?.t)||row.t<0||!Array.isArray(row.texts)||row.texts.some(s=>!text(s)))) {
      fail('RHYTHM_DIRECTION_INPUT','画面文字观测非法：'+source.sourceId);
    }
    for (const shot of analysis.shots??[]) {
      const facts = shot.editing?.rhythm;
      const actions=shot.content?.actions??[];
      if(!Array.isArray(actions)||actions.some(a=>!a||typeof a!=='object'))fail('RHYTHM_DIRECTION_INPUT','动作字段非法：'+shot.shotId);
      if(!facts&&!actions.some(a=>finite(a.start)&&finite(a.end)))continue;
      let shotIn: number, shotOut: number;
      try { shotIn=parseTimecode(shot.inTimecode!); shotOut=parseTimecode(shot.outTimecode!); } catch { fail('RHYTHM_DIRECTION_INPUT','镜头源时间码缺失或非法：'+shot.shotId); }
      const limit=source.durationSeconds??shotOut!;
      if (shotIn!>=shotOut! || shotOut!>limit+0.001) fail('RHYTHM_DIRECTION_INPUT','镜头越出素材：'+shot.shotId);
      // Timed actions protect the source independently of optional montage hints.
      const incompleteAction=actions.some(a=>!finite(a.start)||!finite(a.end));
      for(const action of actions) if(finite(action.start)&&finite(action.end)) {
        const interval:ProtectedInterval={inSeconds:action.start,outSeconds:action.end,kind:'action',reason:action.what||'完整动作'};
        if(!protectedValid(interval,limit))fail('RHYTHM_DIRECTION_INPUT','动作区间非法：'+shot.shotId);
        if(action.end<=shotIn!||action.start>=shotOut!)fail('RHYTHM_DIRECTION_INPUT','动作源时间必须与所属镜头相交：'+shot.shotId);
        protections.push({...interval,sourceId:source.sourceId,mustKeep:false});
      }
      if(!facts)continue;
      if (!text(shot.shotId) || !Array.isArray(facts.safeRanges) || !Array.isArray(facts.eligibleFor) || facts.eligibleFor.some(e=>!['opening','ending'].includes(e))) fail('RHYTHM_DIRECTION_INPUT','镜头节奏字段非法');
      if (facts.doNotCut!==undefined&&!Array.isArray(facts.doNotCut)||facts.mustKeep!==undefined&&!Array.isArray(facts.mustKeep)) fail('RHYTHM_DIRECTION_INPUT','保护区间必须为数组');
      const blocks=[...(facts.doNotCut??[]),...(facts.mustKeep??[])];
      for(const range of blocks) if(!protectedValid(range,limit)) fail('RHYTHM_DIRECTION_INPUT','保护区间非法：'+shot.shotId);
      protections.push(...blocks.map(p=>({...p,sourceId:source.sourceId,mustKeep:(facts.mustKeep??[]).includes(p)})));
      const unboundedWords=words.some(w=>w.end!>shotIn!&&w.start!<shotOut!&&!sourceSpeech.some(p=>p.inSeconds<=w.start!&&p.outSeconds>=w.end!));
      const voiceNeedsRange=text(shot.content?.speechText) && ![...blocks,...sourceSpeech].some(p=>p.kind==='speech'&&p.outSeconds>shotIn&&p.inSeconds<shotOut);
      if (facts.speechReviewed!==true || facts.actionReviewed!==true || incompleteAction || voiceNeedsRange || unboundedWords || !finite(shot.confidence)||shot.confidence<0.7
        || !shot.evidence?.some(e=>finite(e.t)&&e.t>=shotIn!&&e.t<=shotOut!) || shot.quality?.usable===false) {
        reasons.push(shot.shotId+' 的语音/动作/画面证据不足，不作快切候选'); continue;
      }
      // A persistent sign seen in several frames is one card. Use its peak text load once.
      let characters=displayChars(shot.content?.onScreenText);
      for(const row of observations)if(row.t!>=shotIn&&row.t!<shotOut)characters=Math.max(characters,displayChars(row.texts!.join('')));
      const readingSeconds=characters/displayCharsPerSecond;
      if(characters)reasons.push(shot.shotId+' 画面文字 '+characters+' 字，快切至少留 '+round(readingSeconds)+'s');
      const message=text(shot.content?.coreMessage)?shot.content.coreMessage.trim():'';
      for(const range of facts.safeRanges) {
        if(!intervalValid(range,limit)||range.inSeconds<shotIn!-0.001||range.outSeconds>shotOut!+0.001) fail('RHYTHM_DIRECTION_INPUT','安全区间超出镜头：'+shot.shotId);
        candidates.push({sourceId:source.sourceId,shotId:shot.shotId,range,eligibleFor:facts.eligibleFor,
          score:finite(shot.quality?.score)?shot.quality.score:0.5,protections:[],message,readingSeconds,neededInBody:Boolean(facts.mustKeep?.length)});
        if(candidates.length>1000)fail('RHYTHM_DIRECTION_INPUT','候选超过 1000 个，请按本片素材范围拆分');
      }
    }
    // An action may be reported by a later shot and start in an earlier shot.
    const local=protections.slice(firstProtection);
    for(const candidate of candidates.slice(firstCandidate)){
      const {range}=candidate;
      const intersecting=local.filter(p=>p.outSeconds>range.inSeconds&&p.inSeconds<range.outSeconds);
      candidate.protections=intersecting;
      candidate.neededInBody ||= intersecting.some(p=>p.mustKeep);
    }
  }
  return {candidates:candidates.sort((a,b)=>b.score-a.score||a.shotId.localeCompare(b.shotId)||a.range.inSeconds-b.range.inSeconds),protections,reasons};
}
function validateMusic(music: RhythmMusic | undefined): music is RhythmMusic {
  return !!music && music.schemaVersion==='workloom.video-edit/rhythm-music/v1' && /^[a-f0-9]{64}$/.test(music.sha256) && text(music.path)&&text(music.method)
    && finite(music.durationSeconds)&&music.durationSeconds>0 && Array.isArray(music.onsetTimesSeconds)&&music.onsetTimesSeconds.length>0
    && music.onsetTimesSeconds.every((t,i,a)=>finite(t)&&t>=0&&t<music.durationSeconds&&(i===0||t>a[i-1]!));
}
type RhythmRequest = NonNullable<RhythmStory['rhythm']>;
type UsedSpan = { sourceId:string; inSeconds:number; outSeconds:number };
type Placement = { candidate:Candidate; start:number; duration:number };
type ClipSlot = { end:RhythmEnd; frames:number };
const minClipFrames=(fps:number)=>Math.max(1,Math.ceil(0.4*fps-1e-9));
const maxClipFrames=(fps:number)=>Math.floor(1.2*fps+1e-9);

function clipSlots(request:RhythmRequest, ends:RhythmEnd[], fps:number, uniform=false):ClipSlot[] {
  const count=request.clipCount??3, min=minClipFrames(fps), max=maxClipFrames(fps);
  const center=Math.min(max,Math.max(min,Math.round((request.clipSeconds??0.8)*fps)));
  return ends.flatMap(end=>{
    // Mirrored frame offsets preserve the reservation even at fractional frame rates.
    const amount=uniform||request.clipSeconds!==undefined?0:
      Math.min(center-min,max-center,Math.round(0.2*(request[end]?.energy??0.8)*fps));
    return Array.from({length:count},(_,i)=>{
      const offset=(count-1-2*i)/(count-1);
      const delta=Math.sign(offset)*Math.round(Math.abs(offset)*amount);
      return {end,frames:center+(end==='opening'?delta:-delta)};
    });
  });
}

/** A frame can be reached with different source requirements. Keep a compact timing
 *  table, then recover other predecessors lazily if the preferred cuts cannot be placed. */
function* beatSchedules(slots:ClipSlot[], music:RhythmMusic, fps:number, candidates:Candidate[], bodySeconds=0,
  beforeLanding=0, band?:RhythmDirection['durationBand']):Generator<ClipSlot[]> {
  const min=minClipFrames(fps),max=maxClipFrames(fps);
  // One shot can supply at most one slot, even if it has several safe ranges.
  // Ignore overlap and protection here: this is an optimistic upper bound only.
  const capacity=new Map<string,number>();
  for(const c of candidates){
    if(!slots.some(slot=>c.eligibleFor.includes(slot.end)))continue;
    const frames=Math.min(max,Math.floor((c.range.outSeconds-c.range.inSeconds+1e-7)*fps));
    if(frames<min||frames/fps<c.readingSeconds-1e-6)continue;
    const id=JSON.stringify([c.sourceId,c.shotId]);
    capacity.set(id,Math.max(capacity.get(id)??0,frames));
  }
  if(capacity.size<slots.length)return;
  const longest=[...capacity.values()].sort((a,b)=>b-a).slice(0,slots.length);
  const maxTotal=longest.reduce((sum,n)=>sum+n,0);
  if(band&&bodySeconds+maxTotal/fps<band.minSeconds-1/fps-1e-6)return;
  const onsets=new Map<RhythmEnd,Map<number,{first:number;last:number}>>();
  for(const end of new Set(slots.map(slot=>slot.end))){
    const offset=end==='opening'?0:beforeLanding;
    const grid=new Map<number,{first:number;last:number}>();
    for(const t of music.onsetTimesSeconds){
      if(t<offset)continue;
      if(t>offset+slots.length*1.2+1/fps)break;
      const raw=(t-offset)*fps, frame=Math.round(raw);
      grid.set(frame,{first:grid.get(frame)?.first??raw,last:raw});
    }
    onsets.set(end,grid);
  }
  // Use exactly the same measured-onset test on the forward and backward passes.
  const measured=(end:RhythmEnd,spent:number,frames:number)=>{
    if(frames>longest[0]!)return false;
    const grid=onsets.get(end)!,at=spent+frames;
    // At 24fps the last legal frame for 1.2s is 28, while the closest is 29.
    return grid.has(at)
      ||frames===max&&(grid.get(at+1)?.first??Infinity)<=spent+1.201*fps
      ||frames===min&&(grid.get(at-1)?.last??-Infinity)>=spent+0.399*fps;
  };
  type Path={cost:number; previous:number};
  const layers=[new Map<number,Path>([[0,{cost:0,previous:0}]])];
  for(const slot of slots){
    const next=new Map<number,Path>();
    for(const [spent,path] of layers.at(-1)!){
      for(let frames=min;frames<=max;frames++){
        if(!measured(slot.end,spent,frames))continue;
        const at=spent+frames,cost=path.cost+(frames-slot.frames)**2;
        if(cost<(next.get(at)?.cost??Infinity)){
          next.set(at,{cost,previous:spent});
        }
      }
    }
    if(!next.size)return;
    layers.push(next);
  }
  const targets=[...layers.at(-1)!].filter(([spent])=>{
    const total=bodySeconds+spent/fps;
    return !band||total>=band.minSeconds-1/fps-1e-6&&total<=band.maxSeconds+1/fps+1e-6&&music.durationSeconds>=total+0.5-1e-6;
  }).sort(([,a],[,b])=>a.cost-b.cost);
  // Preserve the original first choices. No alternative is expanded if any of them fits.
  for(const [target] of targets){
    let at=target;
    const clips:ClipSlot[]=[];
    for(let i=slots.length;i>0;i--){
      const previous=layers[i]!.get(at)!.previous;
      clips[i-1]={end:slots[i-1]!.end,frames:at-previous};
      at=previous;
    }
    yield clips;
  }
  // A dense 24-cut grid can have exponentially many paths. Visit only a bounded
  // number of predecessor states and keep at most one active branch per depth.
  let remaining=8192;
  const alternative:ClipSlot[]=[];
  function* recover(i:number,at:number,changed:boolean):Generator<ClipSlot[]> {
    if(i===0){
      if(changed)yield alternative.slice();
      return;
    }
    if(remaining<=0)return;
    remaining--;
    const slot=slots[i-1]!,preferred=layers[i]!.get(at)!.previous;
    const choices:Path[]=[];
    for(let frames=min;frames<=max;frames++){
      const previous=at-frames,prefix=layers[i-1]!.get(previous);
      if(prefix&&measured(slot.end,previous,frames)){
        choices.push({previous,cost:prefix.cost+(frames-slot.frames)**2});
      }
    }
    for(const {previous} of choices.sort((a,b)=>a.cost-b.cost)){
      if(i>1&&remaining<=0)return;
      alternative[i-1]={end:slot.end,frames:at-previous};
      yield* recover(i-1,previous,changed||previous!==preferred);
    }
  }
  for(const [target] of targets)yield* recover(slots.length,target,false);
}

function safeStart(candidate:Candidate,duration:number,fps:number,used:UsedSpan[]):number|undefined {
  if(duration<candidate.readingSeconds-1e-6||duration>candidate.range.outSeconds-candidate.range.inSeconds+1e-7)return;
  const occupied=used.filter(s=>s.sourceId===candidate.sourceId&&s.outSeconds+1>candidate.range.inSeconds&&s.inSeconds-1<candidate.range.outSeconds);
  const starts=[candidate.range.inSeconds,...occupied.map(s=>s.outSeconds+1),...candidate.protections.map(p=>p.outSeconds)];
  for(const raw of starts.sort((a,b)=>a-b)){
    const start=Math.ceil((raw-1e-8)*fps)/fps,endAt=start+duration;
    if(start<candidate.range.inSeconds-1e-7||endAt>candidate.range.outSeconds+1e-7)continue;
    if(occupied.some(s=>!(endAt<=s.inSeconds-1+1e-7||start>=s.outSeconds+1-1e-7)))continue;
    if(!candidate.protections.some(p=>partiallyCuts(start,endAt,p)))return start;
  }
}

/** Use the same evidence and frame lengths for both reservation and final placement. */
function placeInOrder(candidates:Candidate[],slots:ClipSlot[],fps:number,body:UsedSpan[],order:number[]):Placement[]|null {
  const used=[...body],placed:Placement[]=[];
  const seen=new Set<string>(),messages=new Set<string>();
  for(const index of order){
    const slot=slots[index]!;
    const duration=slot.frames/fps;
    if(duration<0.4-1e-6||duration>1.2+1e-6)return null;
    let pick:Placement|undefined;
    for(const candidate of candidates){
      const id=JSON.stringify([candidate.sourceId,candidate.shotId]);
      if(!candidate.eligibleFor.includes(slot.end)||seen.has(id))continue;
      const start=safeStart(candidate,duration,fps,used);
      if(start===undefined)continue;
      // Prefer new information when available. A different angle on the same event remains usable.
      if(!candidate.message||!messages.has(candidate.message)){
        pick={candidate,start,duration};break;
      }
      pick??={candidate,start,duration};
    }
    if(!pick)return null;
    const {candidate,start}=pick;
    placed[index]=pick;
    used.push({sourceId:candidate.sourceId,inSeconds:start,outSeconds:start+duration});
    seen.add(JSON.stringify([candidate.sourceId,candidate.shotId]));
    if(candidate.message)messages.add(candidate.message);
  }
  return placed;
}

function placeClips(candidates:Candidate[],slots:ClipSlot[],fps:number,body:UsedSpan[]):Placement[]|null {
  const order=slots.map((_,index)=>index);
  const preferred=placeInOrder(candidates,slots,fps,body,order);
  if(preferred)return preferred;
  // A highly rated shared shot can be the only remaining choice for a later slot.
  // Retry the scarcest positions first, keeping the original order in the result.
  const counts=slots.map(slot=>candidates.filter(c=>c.eligibleFor.includes(slot.end)
    &&c.readingSeconds<=slot.frames/fps+1e-6&&c.range.outSeconds-c.range.inSeconds>=slot.frames/fps-1e-7).length);
  if(counts.includes(0))return null;
  order.sort((a,b)=>counts[a]!-counts[b]!);
  return order.some((index,i)=>index!==i)?placeInOrder(candidates,slots,fps,body,order):null;
}

function defaultSchedules(request:RhythmRequest,ends:RhythmEnd[],fps:number):ClipSlot[][] {
  const slots=clipSlots(request,ends,fps);
  return request.clipSeconds===undefined&&ends.length?[slots,clipSlots(request,ends,fps,true)]:[slots];
}

export function reserveRhythmShots(sources:EditTimeline['sources'], analyses:RhythmAnalysis[], request:RhythmRequest,
  ends:RhythmEnd[], fps:number, music?:RhythmMusic):{reserved:Record<string,string[]>;reservedSeconds:number} {
  const reserved:Record<string,string[]>=Object.create(null);
  if(!ends.length)return {reserved,reservedSeconds:0};
  if(!finite(fps)||fps<=0||fps>120)fail('RHYTHM_DIRECTION_INPUT','帧率非法');
  const candidates=gather({sources},analyses).candidates.filter(c=>!c.neededInBody);
  const options=ends.length===2&&request.mode!=='bookends'?[ends,...ends.map(end=>[end])]:[ends];
  for(const option of options){
    const defaults=defaultSchedules(request,option,fps);
    let schedules:Iterable<ClipSlot[]>=defaults;
    // The opening has a known time origin before body planning. The ending depends on that body.
    if(request.beatSync&&option.includes('opening')&&validateMusic(music)){
      const opening=beatSchedules(clipSlots(request,['opening'],fps),music,fps,candidates);
      const endings=option.includes('ending')?defaults.map(slots=>slots.filter(slot=>slot.end==='ending')):[[]];
      schedules=(function*(){
        for(const start of opening)for(const end of endings)yield [...start,...end];
      })();
    }
    for(const slots of schedules){
      const placement=placeClips(candidates,slots,fps,[]);
      if(!placement)continue;
      for(const {candidate} of placement)(reserved[candidate.sourceId]??=[]).push(candidate.shotId);
      return {reserved,reservedSeconds:round(placement.reduce((sum,p)=>sum+p.duration,0))};
    }
  }
  return {reserved,reservedSeconds:0};
}

function visibleLanding(clock:RhythmClockEntry[]):number {
  const last=clock.at(-1)!;
  return round(last.endSeconds-last.startSeconds-last.overlapSeconds);
}

/** Keep a complete draft body. Choose only unused, evidenced short ranges; no implicit speed changes. */
export function compileRhythmDirection({timeline,story={},analyses=[],music}: {timeline: EditTimeline; story?: RhythmStory; analyses?: RhythmAnalysis[]; music?: RhythmMusic}): DirectedTimeline {
  assertRhythmStory(story);
  if (!timeline || !Array.isArray(timeline.segments) || !timeline.segments.length || !Array.isArray(timeline.sources) || !timeline.sources.length) fail('RHYTHM_DIRECTION_INPUT','需要非空故事时间轴与素材');
  if ((timeline as Partial<DirectedTimeline>).rhythmDirection) fail('RHYTHM_DIRECTION_INPUT','已编译时间轴请从原草稿创建新版本');
  const request=story.rhythm??{}, mode=request.mode??'auto', fps=timeline.target?.fps;
  if(!['auto','bookends','opening','ending','natural'].includes(mode) || !finite(fps)||fps<=0||fps>120) fail('RHYTHM_DIRECTION_INPUT','模式或帧率非法');
  if (new Set(timeline.segments.map(s=>s.segmentId)).size!==timeline.segments.length) fail('RHYTHM_DIRECTION_INPUT','片段编号重复');
  const target=timeline.target.durationSeconds;
  if(!finite(target)||target<=0||target>1800) fail('RHYTHM_DIRECTION_INPUT','请求时长必须在 0–1800 秒内');
  const band=request.durationBand??(timeline.target as EditTimeline['target'] & {durationBand?:RhythmDirection['durationBand']}).durationBand??{minSeconds:round(target*0.95),maxSeconds:round(target*1.05)};
  if(!finite(band.minSeconds)||!finite(band.maxSeconds)||band.minSeconds<=0||band.maxSeconds<band.minSeconds||band.maxSeconds>1800) fail('RHYTHM_DIRECTION_INPUT','时长带非法');
  const count=request.clipCount??3, clipSeconds=request.clipSeconds??0.8, landing=request.minLandingSeconds??1.5;
  /**
   * 短切数量上限 6 → 12（T-2026-1017 产品所有者口径：0.5s 一刀、多排几个镜头，让开场"咔咔咔"起来）。
   * 单刀时长仍是 0.4–1.2s（帧对齐），12 刀 × 0.5s = 6s 上限，不会把开场撑爆。
   */
  if(!Number.isInteger(count)||count<2||count>12||!finite(clipSeconds)||clipSeconds<0.4||clipSeconds>1.2||!finite(landing)||landing<1.5||landing>20) fail('RHYTHM_DIRECTION_INPUT','短镜头数量/长度或落版停留非法');
  if (timeline.segments.length>2000 || timeline.sources.length>1000 || !Array.isArray(analyses) || timeline.segments.some(s=>!finite(s.sourceIn)||s.sourceIn<0||!finite(s.sourceOut)||s.sourceOut<=s.sourceIn||!finite(s.durationSeconds)||s.durationSeconds<=0)) fail('RHYTHM_DIRECTION_INPUT','源区间或项目容量非法');
  const draftValidation=validateEditTimeline({...timeline,target:{...timeline.target,durationBand:undefined,durationSeconds:timeline.segments.reduce((sum,s)=>sum+s.durationSeconds,0)}});
  const draftFailures=draftValidation.checks.filter(c=>c.hard&&!c.pass);
  if(draftFailures.length) fail('RHYTHM_DIRECTION_INPUT',draftFailures.map(c=>c.id+': '+c.detail).join('；'));
  const data=gather(timeline,analyses), reasons=[...data.reasons];
  assertProtections(timeline,data.protections);
  const beats=request.beatSync===true;
  const musicWanted=timeline.audioDesign.bgm?.needed!==false;
  const possibleMusic=!beats||musicWanted&&validateMusic(music);
  if(beats&&!possibleMusic) reasons.push(musicWanted?'没有当前实际音乐的瞬态测量':'用户禁止配乐，不能承诺音乐卡点');
  const endWanted=(end:RhythmEnd) => {
    if(mode==='natural') return false;
    if(mode!=='auto') return mode==='bookends'||mode===end;
    const intent=request[end];
    if(!intent||!finite(intent.energy)||intent.energy<0||intent.energy>1||!text(intent.reason)) { reasons.push(end+' 缺少故事目的和能量依据'); return false; }
    const applicable=(end==='opening'?['hook','preview','action']:['recap','payoff','action']).includes(intent.purpose)&&intent.energy>=0.6;
    if(!applicable) reasons.push(end+' 的故事目标适合自然节奏：'+intent.reason);
    return applicable;
  };
  let opening=endWanted('opening'), ending=endWanted('ending');
  const original=clone(timeline), body=original.segments;
  if(timeline.sourceGapPolicy==='single-take-talking-head'||body.some(s=>(s.speed??1)!==1)) {
    reasons.push('口播单条顺序或现有变速不允许插入蒙太奇'); opening=false; ending=false;
  }
  const last=body.at(-1)!,bodyClock=rhythmOutputClock(original);
  if(visibleLanding(bodyClock)<landing) { reasons.push('扣除转场后最后镜头不足所需落版停留'); opening=false; ending=false; }
  if(!possibleMusic) {opening=false;ending=false;}
  // A declared crossfade at an insertion boundary is intent, not something to erase silently.
  const nonHard=(s:EditTimelineSegment)=>s.transitionIn&&!['cut','match_cut','jump_cut'].includes(s.transitionIn.type);
  if(opening&&nonHard(body[0]!)) {opening=false;reasons.push('首个正文镜头声明非硬切，保留该意图');}
  if(ending&&nonHard(last)) {ending=false;reasons.push('落版入口声明非硬切，保留该意图');}
  const requestedEnds={opening,ending};
  const attempt=(useOpening:boolean,useEnding:boolean) => {
    if(!useOpening&&!useEnding)return {timeline:clone(original),selected:[],clock:bodyClock};
    const ends:RhythmEnd[]=[];
    if(useOpening)ends.push('opening');
    if(useEnding)ends.push('ending');
    if(body.length+ends.length*count>2000||data.candidates.length<ends.length*count)return null;
    const used=body.map(s=>({sourceId:s.sourceId,inSeconds:s.sourceIn,outSeconds:s.sourceOut}));
    const schedules=beats
      ?beatSchedules(clipSlots(request,ends,fps),music!,fps,data.candidates,bodyClock.at(-1)!.endSeconds,bodyClock.at(-2)?.endSeconds??0,band)
      :defaultSchedules(request,ends,fps);
    for(const slots of schedules){
      const placements=placeClips(data.candidates,slots,fps,used);
      if(!placements)continue;
      const selected:RhythmDirection['selections']=[],intro:EditTimelineSegment[]=[],outro:EditTimelineSegment[]=[];
      for(const [index,{candidate,start,duration}] of placements.entries()){
        const end=slots[index]!.end,result=end==='opening'?intro:outro;
        const id='rhythm-'+end+'-'+String(result.length+1).padStart(2,'0');
        if(body.some(s=>s.segmentId===id))fail('RHYTHM_DIRECTION_INPUT','保留编号冲突：'+id);
        const sourceIn=round(start),sourceOut=round(start+duration);
        const {sourceId,shotId}=candidate,reason=candidate.range.reason;
        result.push({seq:0,segmentId:id,groupId:'rhythm-'+end,sourceId,sourceIn,sourceOut,durationSeconds:round(duration),speed:1,
          motive:reason,highlightRef:shotId,transitionIn:{type:'cut'},audio:{mode:'original'}});
        selected.push({segmentId:id,sourceId,shotId,end,sourceIn,sourceOut,reason});
      }
      const segments=[...intro,...body.slice(0,-1),...outro,last].map((s,seq)=>({...s,seq}));
      const master=computeMasterTimeline(segments);
      segments.forEach((s,i)=>{s.masterIn=master[i]!.masterIn;s.masterOut=master[i]!.masterOut;});
      const next={...original,segments};
      return {timeline:next,selected,clock:rhythmOutputClock(next)};
    }
    return null;
  };
  const combos:Array<[boolean,boolean]> = mode==='auto'
    ? [[opening,ending],...(opening&&ending?[[true,false],[false,true]] as Array<[boolean,boolean]>:[]),[false,false]]
    : [[opening,ending]];
  let compiled:ReturnType<typeof attempt>=null;
  for(const [o,e] of combos) {
    if(mode!=='auto'&&mode!=='natural'&&(!(o||e)||mode==='bookends'&&!(o&&e)||mode==='opening'&&!o||mode==='ending'&&!e))continue;
    const candidate=attempt(o,e);if(!candidate){reasons.push((o&&e?'首尾':o?'开头':'结尾')+' 缺少足够不复用的安全短镜头或实际音乐落点');continue;}
    const duration=candidate.clock.at(-1)?.endSeconds??0;
    if(duration>band.maxSeconds+1/fps||duration<band.minSeconds-1/fps){reasons.push('该选择时长 '+duration+'s 不在请求带 '+band.minSeconds+'–'+band.maxSeconds+'s');continue;}
    if(beats&&(o||e)&&music!.durationSeconds<duration+0.5){reasons.push('测量音乐长度不足以锁定后期播放区间');continue;}
    compiled=candidate;break;
  }
  if(!compiled) fail('RHYTHM_DIRECTION_UNAVAILABLE',reasons.slice(-5).join('；')||'无法满足当前素材、保护与时长要求');
  const has=(end:RhythmEnd)=>compiled!.selected.some(s=>s.end===end);
  const selectedMode=has('opening')?(has('ending')?'bookends':'opening'):(has('ending')?'ending':'natural');
  if(mode==='auto'&&requestedEnds.opening&&requestedEnds.ending&&selectedMode!=='bookends')reasons.push('自动模式按实际素材与时长退为 '+selectedMode);
  reasons.push(selectedMode==='natural'?'保留原故事顺序与节奏':'按故事目的选取 '+selectedMode+'，正文与最终落版保留');
  const result=compiled.timeline as DirectedTimeline;
  (result.target as EditTimeline['target'] & {durationBand:RhythmDirection['durationBand']}).durationBand=clone(band);
  const regions:RhythmDirection['regions']=(['opening','ending'] as const).filter(has).map(end=>{
    const ids=compiled!.selected.filter(s=>s.end===end).map(s=>s.segmentId),entries=compiled!.clock.filter(c=>ids.includes(c.segmentId));
    const lengths=entries.map(c=>round(c.endSeconds-c.startSeconds));
    reasons.push((end==='opening'?'开场':'回收')+'镜长 '+lengths.join(' → ')+'s'+(beats?'，按实际音乐瞬态选点':'，原速硬切'));
    return {end,segmentIds:ids,startSeconds:entries[0]!.startSeconds,endSeconds:entries.at(-1)!.endSeconds,cutTimesSeconds:entries.map(c=>c.endSeconds)};
  });
  result.rhythmDirection={schemaVersion:RHYTHM_DIRECTION_SCHEMA,requestedMode:mode,mode:selectedMode,reasons,originalTimelineSha256:timelineRhythmDigest(timeline),timelineSha256:timelineRhythmDigest(result),
    storySha256:hash(story),analysesSha256:hash(analyses),originalSegmentIds:body.map(s=>s.segmentId),selections:compiled.selected,protections:data.protections,durationBand:clone(band),
    clipCount:count,minLandingSeconds:landing,regions,clock:compiled.clock,expectedOutputSeconds:compiled.clock.at(-1)!.endSeconds,transitionMode:'declared',
    beatSync:beats&&selectedMode!=='natural',music:musicWanted&&music?clone(music):null,artisticQuality:'unverified'};
  const fastIds=new Set(compiled.selected.map(s=>s.segmentId));
  result.rhythmPlan=result.segments.some(s=>(s.speed??1)!==1)?null:{profile:selectedMode==='natural'?'natural':'fast-cut',segments:result.segments.map(s=>({id:s.segmentId,sourceId:s.sourceId,inSeconds:s.sourceIn,outSeconds:s.sourceOut,
    durationSeconds:s.durationSeconds,role:fastIds.has(s.segmentId)?'fast':s.segmentId===last.segmentId?'breath':'story',cutReason:s.motive||'保留故事正文'}))};
  assertRhythmDirection(result);return result;
}

/** Validate content binding and each requested end, not merely one fast shot anywhere in the film. */
export function assertRhythmDirection(timeline: EditTimeline): RhythmDirection | null {
  const value=(timeline as Partial<DirectedTimeline>).rhythmDirection;
  if(!value)return null;
  if(value.schemaVersion!==RHYTHM_DIRECTION_SCHEMA || timelineRhythmDigest(timeline)!==value.timelineSha256) fail('RHYTHM_DIRECTION_CHANGED','时间轴在节奏编译后已变化，请从草稿重编译字幕和成片');
  const clock=rhythmOutputClock(timeline);
  if(!finite(value.expectedOutputSeconds)||hash(clock)!==hash(value.clock)||clock.at(-1)?.endSeconds!==value.expectedOutputSeconds)fail('RHYTHM_DIRECTION_CHANGED','最终输出时钟变化');
  const total=value.expectedOutputSeconds;
  if(!value.durationBand||value.durationBand.minSeconds!==timeline.target.durationBand?.minSeconds||value.durationBand.maxSeconds!==timeline.target.durationBand?.maxSeconds
    ||total<value.durationBand.minSeconds-1/timeline.target.fps||total>value.durationBand.maxSeconds+1/timeline.target.fps)fail('RHYTHM_DIRECTION_CHANGED','不满足请求时长带');
  const ends=(['opening','ending'] as const).filter(end=>value.mode==='bookends'||value.mode===end);
  if(!['opening','ending','bookends','natural'].includes(value.mode)||value.requestedMode!=='auto'&&value.requestedMode!==value.mode
    ||!Number.isInteger(value.clipCount)||value.clipCount<2||value.clipCount>12
    ||!finite(value.minLandingSeconds)||value.minLandingSeconds<1.5||value.minLandingSeconds>20
    ||!Array.isArray(value.regions)||value.regions.length!==ends.length
    ||!Array.isArray(value.selections)||value.selections.length!==ends.length*value.clipCount
    ||!Array.isArray(value.originalSegmentIds)||!value.originalSegmentIds.length
    ||value.originalSegmentIds.length+value.selections.length!==timeline.segments.length
    ||!Array.isArray(value.protections))fail('RHYTHM_DIRECTION_CHANGED','分区或选镜数量不符');
  const original=timeline.segments.filter(s=>value.originalSegmentIds.includes(s.segmentId)).map(s=>s.segmentId);
  if(hash(original)!==hash(value.originalSegmentIds)) fail('RHYTHM_DIRECTION_CHANGED','正文被删除或重排');
  if(value.mode!=='natural') {
    if(timeline.segments.some(s=>(s.speed??1)!==1))fail('RHYTHM_DIRECTION_CHANGED','首尾快切必须 1x');
    if(timeline.segments.at(-1)?.segmentId!==value.originalSegmentIds.at(-1)||visibleLanding(clock)<value.minLandingSeconds)fail('RHYTHM_DIRECTION_CHANGED','最终落版不足');
  }
  for(const [index,end] of ends.entries()) {
    const region=value.regions[index];
    if(region?.end!==end)fail('RHYTHM_DIRECTION_CHANGED','分区缺失或多余');
    const expectedStart=end==='opening'?0:timeline.segments.length-1-value.clipCount;
    const segments=timeline.segments.slice(expectedStart,expectedStart+value.clipCount);
    const entries=clock.slice(expectedStart,expectedStart+value.clipCount);
    if(segments.length!==value.clipCount||!Array.isArray(region.segmentIds)||hash(segments.map(s=>s.segmentId))!==hash(region.segmentIds)
      ||segments.some(s=>value.originalSegmentIds.includes(s.segmentId)||s.durationSeconds<0.4-0.001||s.durationSeconds>1.2+0.001))fail('RHYTHM_DIRECTION_CHANGED',end+' 没有真实连续快切');
    if(region.startSeconds!==entries[0]!.startSeconds||region.endSeconds!==entries.at(-1)!.endSeconds
      ||!Array.isArray(region.cutTimesSeconds)||hash(region.cutTimesSeconds)!==hash(entries.map(c=>c.endSeconds)))fail('RHYTHM_DIRECTION_CHANGED','切点与时钟不符');
    for(const [i,s] of segments.entries()){
      const selection=value.selections[index*value.clipCount+i];
      if(selection?.end!==end||selection.segmentId!==s.segmentId||selection.sourceId!==s.sourceId
        ||selection.shotId!==s.highlightRef||selection.reason!==s.motive||selection.sourceIn!==s.sourceIn||selection.sourceOut!==s.sourceOut){
        fail('RHYTHM_DIRECTION_CHANGED',end+' 选镜与源时间码不符');
      }
    }
  }
  assertProtections(timeline,value.protections);
  if(value.beatSync) {
    if(!validateMusic(value.music??undefined))fail('RHYTHM_MUSIC_CHANGED','缺实际音乐测量');
    for(const t of value.regions.flatMap(r=>r.cutTimesSeconds))if(!value.music!.onsetTimesSeconds.some(beat=>Math.abs(beat-t)<=1/timeline.target.fps+0.012))fail('RHYTHM_MUSIC_CHANGED','真实落点不对齐：'+t);
  }
  const declared=(timeline as Partial<DirectedTimeline>).rhythmPlan;
  if(value.mode==='natural'&&timeline.segments.some(s=>(s.speed??1)!==1)&&declared===null)return value;
  if(!declared||!auditRhythmPlan(declared).pass||declared.segments.length!==timeline.segments.length||declared.segments.some((s,i)=>s.id!==timeline.segments[i]!.segmentId||s.sourceId!==timeline.segments[i]!.sourceId||s.inSeconds!==timeline.segments[i]!.sourceIn||s.outSeconds!==timeline.segments[i]!.sourceOut))fail('RHYTHM_DIRECTION_CHANGED','逐片段节奏合同与时间轴不符');
  return value;
}

/** Captions are authored on the compiled concat clock, then mapped onto actual overlap time. */
export function mapRhythmCaptionCues<T extends {start:number;end:number;segmentId?:string}>(timeline: EditTimeline,cues:T[]):T[] {
  const direction=assertRhythmDirection(timeline);if(!direction)return cues;
  const map=(t:number)=>{
    const entry=[...direction.clock].reverse().find(c=>t+1e-6>=c.concatStartSeconds)??direction.clock[0]!;
    return round(Math.max(0,t-(entry.concatStartSeconds-entry.startSeconds)));
  };
  return cues.map(c=>{const start=map(c.start),end=Math.min(map(c.end),direction.expectedOutputSeconds);if(start<0||end<=start||c.end>direction.clock.at(-1)!.concatEndSeconds+0.05)fail('RHYTHM_SUBTITLE_CHANGED','字幕区间与最终时钟不符');return {...c,start,end};});
}
