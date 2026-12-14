import test from 'node:test';
import assert from 'node:assert/strict';
import type { RhythmMusic } from '../../packages/video-studio/src/edit/rhythm-director.js';
import { compileRhythmDirection, assertRhythmDirection, timelineRhythmDigest, mapRhythmCaptionCues, reserveRhythmShots } from '../../packages/video-studio/src/edit/rhythm-director.js';
import { validateEditTimeline, type EditTimeline } from '../../packages/video-studio/src/edit/timeline.js';
const sha = 'a'.repeat(64);
export function fixture() {
  const timeline: EditTimeline = { schemaVersion:'workloom.video-edit/edit-timeline/v2',timelineId:'story',target:{durationSeconds:11,aspectRatio:'16:9',fps:30,platform:'test'},
    sources:[{sourceId:'src',sha256:sha,path:'/test/source.mp4',fps:30,durationSeconds:90,hasAudio:true}],
    segments:[{seq:0,segmentId:'body',sourceId:'src',sourceIn:60,sourceOut:64,durationSeconds:4,motive:'完整正文'}, {seq:1,segmentId:'landing',sourceId:'src',sourceIn:70,sourceOut:72,durationSeconds:2,motive:'结尾落版'}],
    audioDesign:{originalAudioPolicy:'keep',bgm:{needed:false}} };
  const analyses = [{asset:{sha256:sha,rights:{status:'cleared',declaredUsage:['timeline-source']}},shots:Array.from({length:8},(_,i)=>({shotId:'shot'+i,inTimecode:'00:00:'+String(i*5).padStart(2,'0')+'.000',outTimecode:'00:00:'+String(i*5+3).padStart(2,'0')+'.000',confidence:0.95,evidence:[{t:i*5}],quality:{score:0.8,usable:true},content:{speechText:null,actions:[]},editing:{rhythm:{eligibleFor:['opening','ending'],speechReviewed:true,actionReviewed:true,safeRanges:[{inSeconds:i*5,outSeconds:i*5+3,reason:'完整可用视觉信息'}],doNotCut:[],mustKeep:[]}}}))}];
  const story = {rhythm:{mode:'auto',opening:{purpose:'hook',energy:0.8,reason:'迅速展示地点'},ending:{purpose:'recap',energy:0.8,reason:'回收视觉高光'},durationBand:{minSeconds:6,maxSeconds:11}}};
  return {timeline,analyses,story};
}
test('auto chooses bookends; body, source 1x and final landing survive',()=>{const x=fixture();const y=compileRhythmDirection(x);assert.equal(y.rhythmDirection.mode,'bookends');assert.equal(y.segments.length,8);assert.deepEqual(y.segments.filter(s=>['body','landing'].includes(s.segmentId)).map(s=>[s.sourceIn,s.sourceOut]),[[60,64],[70,72]]);assert.equal(y.segments.at(-1)?.segmentId,'landing');assertRhythmDirection(y);assert.equal(x.timeline.segments.length,2);});
test('auto opening only when ending reflects',()=>{const x=fixture();x.story.rhythm.ending.purpose='reflection';const y=compileRhythmDirection(x);assert.equal(y.rhythmDirection.mode,'opening');});
test('auto ending only when opening is dialogue',()=>{const x=fixture();x.story.rhythm.opening.purpose='dialogue';assert.equal(compileRhythmDirection(x).rhythmDirection.mode,'ending');});
test('unknown semantic evidence gives natural decision with reasons',()=>{const x=fixture();x.analyses=[];const y=compileRhythmDirection(x);assert.equal(y.rhythmDirection.mode,'natural');assert.deepEqual(y.segments,x.timeline.segments);assert(y.rhythmDirection.reasons.length>0);});
test('explicit natural wins even with energetic story and material',()=>{const x=fixture();x.story.rhythm.mode='natural';assert.equal(compileRhythmDirection(x).rhythmDirection.mode,'natural');});
test('forced mode fails when insufficient safe ranges',()=>{const x=fixture();x.story.rhythm.mode='bookends';x.analyses=[];assert.throws(()=>compileRhythmDirection(x),/RHYTHM_DIRECTION_UNAVAILABLE/);});
test('duration budget never silently expands',()=>{const x=fixture();x.story.rhythm.durationBand.maxSeconds=7;assert.equal(compileRhythmDirection(x).rhythmDirection.mode,'natural');x.story.rhythm.mode='bookends';assert.throws(()=>compileRhythmDirection(x),/RHYTHM_DIRECTION_UNAVAILABLE/);});
test('speech or action not reviewed excludes candidates',()=>{const x=fixture();for(const shot of x.analyses[0]!.shots)shot.editing.rhythm.speechReviewed=false;assert.equal(compileRhythmDirection(x).rhythmDirection.mode,'natural');});
test('hash mismatch, uncertain rights do not become safe material',()=>{const x=fixture();x.analyses[0]!.asset.sha256='b'.repeat(64);assert.equal(compileRhythmDirection(x).rhythmDirection.mode,'natural');x.analyses[0]!.asset.sha256=sha;x.analyses[0]!.asset.rights.status='unknown';assert.equal(compileRhythmDirection(x).rhythmDirection.mode,'natural');});
test('decision invalidates reordered or trimmed actual timeline',()=>{const y=compileRhythmDirection(fixture());[y.segments[0],y.segments[1]]=[y.segments[1]!,y.segments[0]!];assert.throws(()=>assertRhythmDirection(y),/RHYTHM_DIRECTION_CHANGED/);});
test('both ends require local fast segments; fast middle cannot qualify',()=>{const y=compileRhythmDirection(fixture());const first=y.segments.shift()!;y.segments.splice(4,0,first);assert.throws(()=>assertRhythmDirection(y),/RHYTHM_DIRECTION_CHANGED/);});
test('subtitle content hash remains stable on path relocation; timeline changes do not',()=>{const y=compileRhythmDirection(fixture());const old=timelineRhythmDigest(y);y.sources[0]!.path='/relocated/source.mp4';assert.equal(timelineRhythmDigest(y),old);y.segments[0]!.sourceOut+=0.1;assert.notEqual(timelineRhythmDigest(y),old);});
test('caption clock subtracts actual overlap and keeps text',()=>{const x=fixture();x.story.rhythm.mode='natural';x.story.rhythm.durationBand.minSeconds=5;x.timeline.segments[1]!.transitionIn={type:'dissolve',durationSeconds:0.5};const y=compileRhythmDirection(x);const mapped=mapRhythmCaptionCues(y,[{start:4,end:6,text:'落版',segmentId:'landing'}]);assert.equal(mapped[0]!.start,3.5);assert.equal(mapped[0]!.end,5.5);assert.equal(mapped[0]!.text,'落版');});
test('existing speed in natural keeps its timeline without claiming a 1x plan',()=>{const x=fixture();x.timeline.segments[0]!.speed=2;x.timeline.segments[0]!.durationSeconds=2;x.story.rhythm.durationBand.minSeconds=4;const y=compileRhythmDirection(x);assert.equal(y.rhythmDirection.mode,'natural');assert.equal(y.rhythmPlan,null);assertRhythmDirection(y);});
test('malformed transcript cannot silently turn into no speech',()=>{const x=fixture();Object.assign(x.analyses[0]!,{probe:{speech:{sentences:[{start:4,end:2,text:'完整台词'}]}}});assert.throws(()=>compileRhythmDirection(x),/RHYTHM_DIRECTION_INPUT/);});
test('partial protected sentence in original body fails before insertions',()=>{const x=fixture();Object.assign(x.analyses[0]!,{probe:{speech:{sentences:[{start:59,end:62,text:'完整台词'}]}}});assert.throws(()=>compileRhythmDirection(x),/RHYTHM_PROTECTED_CONTENT/);});
test('forced ends cannot steal source ranges already in body',()=>{const x=fixture();x.story.rhythm.mode='bookends';for(const shot of x.analyses[0]!.shots){shot.inTimecode='00:01:00.000';shot.outTimecode='00:01:04.000';shot.evidence=[{t:60}];shot.editing.rhythm.safeRanges=[{inSeconds:60,outSeconds:64,reason:'已在正文'}];}assert.throws(()=>compileRhythmDirection(x),/RHYTHM_DIRECTION_UNAVAILABLE/);});
test('unsafe duplicate analyses fail rather than picking arbitrarily',()=>{const x=fixture();x.analyses.push(x.analyses[0]!);assert.throws(()=>compileRhythmDirection(x),/RHYTHM_DIRECTION_INPUT/);});

import { planAutoCaptions } from '../../packages/video-studio/src/edit/auto-plan.js';
import { analyzeCaption } from '../../packages/video-studio/src/edit/caption.js';
test('auto captions from sentence-only ASR pass their own verbatim check',()=>{const x=fixture();const timeline=compileRhythmDirection(x);const plan=planAutoCaptions({timeline,sources:[{sourceId:'src',analysis:{probe:{speech:{sentences:[{start:60,end:64,text:'走进山里看看风景'},{start:70,end:72,text:'记住此刻'}]}}}}]});const result=analyzeCaption({timeline,caption:plan.captionDoc,transcript:plan.transcript,mode:'talk',allowSilentShots:true});assert.equal(result.ok,true,JSON.stringify(result.issues));});
test('auto multi-source captions isolate equal source timestamps',()=>{const x=fixture();x.timeline.sources.push({...x.timeline.sources[0],sourceId:'second',sha256:'b'.repeat(64)});x.timeline.segments[1]={...x.timeline.segments[1],sourceId:'second',sourceIn:60,sourceOut:62};const plan=planAutoCaptions({timeline:x.timeline,sources:[{sourceId:'src',analysis:{probe:{speech:{sentences:[{start:60,end:64,text:'走进山里看看风景'}]}}}},{sourceId:'second',analysis:{probe:{speech:{sentences:[{start:60,end:62,text:'记住此刻'}]}}}}]});const result=analyzeCaption({timeline:x.timeline,caption:plan.captionDoc,transcript:plan.transcript,mode:'talk',allowSilentShots:true});assert.equal(result.ok,true,JSON.stringify(result.issues));});

test('word-only speech cannot certify an unfinished sentence as a short candidate',()=>{const x=fixture();Object.assign(x.analyses[0],{probe:{speech:{words:[{start:0,end:2,text:'完整台词'}]}}});const y=compileRhythmDirection(x);assert.equal(y.rhythmDirection.mode,'bookends');assert(y.rhythmDirection.selections.every(s=>s.sourceIn>=3));});
test('invalid word timestamps are not treated as silence',()=>{const x=fixture();Object.assign(x.analyses[0],{probe:{speech:{words:[{start:2,end:0,text:'台词'}]}}});assert.throws(()=>compileRhythmDirection(x),/RHYTHM_DIRECTION_INPUT/);});

test('action source clock must intersect its enclosing shot',()=>{
 const x=fixture();Object.assign(x.analyses[0]!.shots[1]!.content,{actions:[{start:1,end:2,what:'误用镜头内偏移'}]});
 assert.throws(()=>compileRhythmDirection(x),/RHYTHM_DIRECTION_INPUT/);
});
test('action may cross shot boundary and remains protected in source clock',()=>{
 const x=fixture();Object.assign(x.analyses[0]!.shots[1]!.content,{actions:[{start:4,end:7,what:'跨镜头完整动作'}]});
 const y=compileRhythmDirection(x);assert.equal(y.rhythmDirection.mode,'bookends');
 assert(y.rhythmDirection.selections.filter(s=>s.shotId==='shot1').every(s=>s.sourceIn>=7));
 assert(y.rhythmDirection.protections.some(p=>p.kind==='action'&&p.inSeconds===4&&p.outSeconds===7));
});

for (const [name,patch] of Object.entries({
  'null mode':{mode:null},'string beat flag':{beatSync:'true'},'null count':{clipCount:null},
  'null clip duration':{clipSeconds:null},'null landing':{minLandingSeconds:null},'null band':{durationBand:null},
  'null end intent':{opening:null},'invalid end purpose':{opening:{purpose:'typo',energy:0.8,reason:'输入错误'}},
  'string energy':{ending:{purpose:'recap',energy:'0.8',reason:'输入错误'}},'null music':{music:null},
  'string repeat flag':{music:{repeat:'true'}},'empty track':{music:{trackId:''}},
  'string music entry':{music:{entrySeconds:'1'}},'negative section':{music:{sectionStartSeconds:-1}},
  'reversed section':{music:{sectionStartSeconds:3,sectionEndSeconds:2}},'unknown rhythm key':{beatSynch:true},
})) test('malformed request rejects '+name,()=>{
  const input=fixture();Object.assign(input.story.rhythm,patch);
  assert.throws(()=>compileRhythmDirection(input),/RHYTHM_DIRECTION_INPUT/);
});
test('null or array story rhythm cannot silently become defaults',()=>{
  for(const story of [null,[],{rhythm:null},{rhythm:[]}])assert.throws(()=>compileRhythmDirection({...fixture(),story:story as any}),/RHYTHM_DIRECTION_INPUT/);
});

test('progressive opening and decelerating recap keep the original frame budget and explicit lengths',()=>{
  const x=fixture(),y=compileRhythmDirection(x);
  const durations=y.segments.map(s=>s.durationSeconds);
  assert(durations[0]!>durations[1]!&&durations[1]!>durations[2]!);
  assert(durations[4]!<durations[5]!&&durations[5]!<durations[6]!);
  assert.equal(y.rhythmDirection.expectedOutputSeconds,10.8);
  assert.deepEqual(compileRhythmDirection(x),y);
  Object.assign(x.story.rhythm,{clipSeconds:0.5});
  assert.deepEqual(compileRhythmDirection(x).segments.map(s=>s.durationSeconds),[0.5,0.5,0.5,4,0.5,0.5,0.5,2]);
});

test('short safe ranges retain uniform cuts when the accent curve cannot fit',()=>{
  const x=fixture();
  for(const shot of x.analyses[0]!.shots){
    const range=shot.editing.rhythm.safeRanges[0]!;
    range.outSeconds=range.inSeconds+0.8;
  }
  const y=compileRhythmDirection(x);
  assert.equal(y.rhythmDirection.mode,'bookends');
  assert.equal(y.rhythmDirection.expectedOutputSeconds,10.8);
});

test('shared high-quality shots remain available for the ending when the opening has alternatives',()=>{
  const x=fixture(),shots=x.analyses[0]!.shots.slice(0,6);
  x.analyses[0]!.shots=shots;
  x.story.rhythm.mode='bookends';
  for(const shot of shots.slice(3))shot.editing.rhythm.eligibleFor=['opening'];
  const y=compileRhythmDirection(x);
  assert.deepEqual(y.rhythmDirection.selections.filter(s=>s.end==='ending').map(s=>s.shotId).sort(),['shot0','shot1','shot2']);
});

test('at 24 fps a measured maximum-length beat can use its nearest legal frame',()=>{
  const x=fixture();x.timeline.target.fps=24;x.timeline.audioDesign.bgm={needed:true};
  Object.assign(x.story.rhythm,{mode:'opening',clipCount:2,clipSeconds:1.2,beatSync:true});
  const y=compileRhythmDirection({...x,music:measured([1.2,2.34])});
  assert.deepEqual(y.segments.slice(0,2).map(s=>s.durationSeconds),[1.166667,1.166667]);
});

test('dense OCR and visible cards stay out of fast edits, repeated claims yield to new information',()=>{
  const x=fixture(),a=x.analyses[0]!;
  Object.assign(a.shots[0]!.content,{onScreenText:'请提前十分钟抵达集合地点'});
  Object.assign(a,{probe:{onScreenText:[{t:5.2,texts:['本场次通行路线与座位安排']}]}});
  for(const i of [2,3])Object.assign(a.shots[i]!.content,{coreMessage:'从岸上出发'});
  Object.assign(a.shots[4]!.content,{coreMessage:'码头登船'});
  const y=compileRhythmDirection(x),ids=y.rhythmDirection.selections.map(s=>s.shotId);
  assert.equal(y.rhythmDirection.mode,'bookends');
  assert(!ids.includes('shot0')&&!ids.includes('shot1'));
  assert.deepEqual(ids.slice(0,2),['shot2','shot4']);
  assert(y.rhythmDirection.reasons.some(r=>r.includes('画面文字')));
});

test('unhinted timed actions protect the body and adjacent safe ranges in either analysis order',()=>{
  const x=fixture(),a=x.analyses[0]!;
  a.shots.push({...a.shots[0]!,shotId:'unhinted',inTimecode:'00:00:03.000',outTimecode:'00:00:05.000',
    editing:undefined,content:{actions:[{start:3,end:6.1,what:'挥手到落手'}]}});
  for(const shots of [a.shots,[...a.shots].reverse()]){
    const y=compileRhythmDirection({...x,analyses:[{...a,shots}]});
    assert(y.rhythmDirection.protections.some(p=>p.kind==='action'&&p.outSeconds===6.1));
    assert(y.rhythmDirection.selections.every(s=>s.sourceOut<=3||s.sourceIn>=6.1));
  }
  Object.assign(a.shots.at(-1)!,{inTimecode:'00:00:59.000',outTimecode:'00:01:01.000',content:{actions:[{start:59,end:61,what:'接住球'}]}});
  assert.throws(()=>compileRhythmDirection(x),/RHYTHM_PROTECTED_CONTENT/);
});

test('a later shot may protect an earlier candidate without making the full film fail',()=>{
  const x=fixture();
  Object.assign(x.analyses[0]!.shots[1]!.content,{actions:[{start:0.3,end:6,what:'贯穿前后镜头的动作'}]});
  const y=compileRhythmDirection(x);
  assert.equal(y.rhythmDirection.mode,'bookends');
  assert(y.rhythmDirection.selections.every(s=>s.sourceIn>=6));
});

test('landing hold excludes the incoming dissolve and respects a frame-exact lower bound',()=>{
  const x=fixture();
  x.story.rhythm.mode='opening';
  x.timeline.segments[1]!.transitionIn={type:'dissolve',durationSeconds:0.5};
  const y=compileRhythmDirection(x);
  assert.equal(y.rhythmDirection.expectedOutputSeconds,7.9);
  Object.assign(x.story.rhythm,{minLandingSeconds:1.51});
  assert.throws(()=>compileRhythmDirection(x),/RHYTHM_DIRECTION_UNAVAILABLE/);
  y.rhythmDirection.minLandingSeconds=1.51;
  assert.throws(()=>assertRhythmDirection(y),/RHYTHM_DIRECTION_CHANGED/);
});

function measured(onsetTimesSeconds:number[]):RhythmMusic {
  return {schemaVersion:'workloom.video-edit/rhythm-music/v1',path:'/test/bed.wav',sha256:sha,trackId:'pulse',
    durationSeconds:20,onsetTimesSeconds,method:'fixture',source:{path:'/test/source.wav',sha256:sha,trackId:'pulse',
      license:'owned',sectionStartSeconds:0,sectionEndSeconds:20,entrySeconds:0,repeat:false}};
}
test('measured beat search escapes the nearest dead end without inventing cuts',()=>{
  const x=fixture();x.timeline.audioDesign.bgm={needed:true};
  Object.assign(x.story.rhythm,{mode:'opening',beatSync:true});
  const y=compileRhythmDirection({...x,music:measured([0.5,0.8,1,1.5])});
  assert.deepEqual(y.rhythmDirection.regions[0]!.cutTimesSeconds,[0.5,1,1.5]);
  assert.throws(()=>compileRhythmDirection({...x,music:measured([0.8,1,1.5])}),/RHYTHM_DIRECTION_UNAVAILABLE/);
});

function narrowBeatFixture() {
  const x=fixture();
  x.timeline.audioDesign.bgm={needed:true};
  x.timeline.target.durationSeconds=7.6;
  const shots=x.analyses[0]!.shots;
  shots.length=2;
  shots[0]!.editing.rhythm.safeRanges[0]!.outSeconds=0.6;
  shots[1]!.editing.rhythm.safeRanges[0]!.outSeconds=6;
  const story={rhythm:{mode:'opening' as const,clipCount:2,beatSync:true,durationBand:{minSeconds:7.6,maxSeconds:7.6}}};
  return {...x,story};
}

test('an extra measured onset cannot displace the only source-safe path to the same frame',()=>{
  const x=narrowBeatFixture();
  for(const times of [[0.6,1.6],[0.6,0.8,1.6]]){
    const y=compileRhythmDirection({...x,music:measured(times)});
    assert.equal(y.rhythmDirection.expectedOutputSeconds,7.6);
    assert.deepEqual(y.rhythmDirection.regions[0]!.cutTimesSeconds,[0.6,1.6]);
    assert.deepEqual(y.rhythmDirection.selections.map(s=>[s.shotId,s.sourceIn,s.sourceOut]),[['shot0',0,0.6],['shot1',5,6]]);
    assertRhythmDirection(y);
  }
  assert.throws(()=>compileRhythmDirection({...x,music:measured([0.8,1.6])}),/RHYTHM_DIRECTION_UNAVAILABLE/);
});

test('auto reservation also recovers the source-safe path behind a cheaper timing path',()=>{
  const x=narrowBeatFixture();
  const result=reserveRhythmShots(x.timeline.sources,x.analyses,x.story.rhythm,['opening'],30,measured([0.6,0.8,1.6]));
  assert.equal(result.reservedSeconds,1.6);
  assert.deepEqual(result.reserved.src,['shot0','shot1']);
});

test('a locally feasible prefix must not consume the only long shot needed after a shared endpoint',()=>{
  const x=fixture(),shots=x.analyses[0]!.shots;
  shots.length=3;
  for(const [i,duration] of [0.6,1,0.8].entries())shots[i]!.editing.rhythm.safeRanges[0]!.outSeconds=i*5+duration;
  x.timeline.audioDesign.bgm={needed:true};
  x.timeline.target.durationSeconds=8.4;
  Object.assign(x.story.rhythm,{mode:'opening',clipCount:3,beatSync:true,durationBand:{minSeconds:8.4,maxSeconds:8.4}});
  const y=compileRhythmDirection({...x,music:measured([0.6,0.8,1.6,2.4])});
  assert.deepEqual(y.rhythmDirection.regions[0]!.cutTimesSeconds,[0.6,1.6,2.4]);
});

test('same-frame alternatives also work after the opening and the body offset',()=>{
  const x=fixture(),shots=x.analyses[0]!.shots;
  shots.length=4;
  for(const [i,duration] of [0.8,0.8,0.6,1].entries()){
    shots[i]!.editing.rhythm.safeRanges[0]!.outSeconds=i*5+duration;
    shots[i]!.editing.rhythm.eligibleFor=[i<2?'opening':'ending'];
  }
  x.timeline.audioDesign.bgm={needed:true};
  x.timeline.target.durationSeconds=9.2;
  Object.assign(x.story.rhythm,{mode:'bookends',clipCount:2,clipSeconds:0.8,beatSync:true,durationBand:{minSeconds:9.2,maxSeconds:9.2}});
  const y=compileRhythmDirection({...x,music:measured([0.8,1.6,6.2,6.4,7.2])});
  assert.deepEqual(y.rhythmDirection.regions.map(r=>r.cutTimesSeconds),[[0.8,1.6],[6.2,7.2]]);
});

test('dense measured 120fps grid handles the maximum clip and source-range counts without enumerating paths',()=>{
  const x=fixture(),a=x.analyses[0]!;
  x.timeline.target.fps=120;
  x.timeline.audioDesign.bgm={needed:true};
  x.timeline.target.durationSeconds=25.2;
  x.timeline.sources[0]!.durationSeconds=4200;
  const stamp=(seconds:number)=>new Date(seconds*1000).toISOString().slice(11,-1);
  a.shots=Array.from({length:1000},(_,i)=>{
    const shot=structuredClone(a.shots[0]!),t=100+4*i;
    shot.shotId='candidate'+i;
    shot.inTimecode=stamp(t);shot.outTimecode=stamp(t+3);shot.evidence=[{t}];
    shot.editing.rhythm.safeRanges=[{inSeconds:t,outSeconds:t+1.2,reason:'动态稳定'}];
    return shot;
  });
  Object.assign(x.story.rhythm,{mode:'bookends',clipCount:12,beatSync:true,durationBand:{minSeconds:25.2,maxSeconds:25.2}});
  const music=measured(Array.from({length:4200},(_,i)=>i/120));
  music.durationSeconds=60;music.source.sectionEndSeconds=60;
  const y=compileRhythmDirection({...x,music});
  assert.equal(y.rhythmDirection.expectedOutputSeconds,25.2);
  assert.equal(new Set(y.rhythmDirection.selections.map(s=>s.shotId)).size,24);
  for(const shot of a.shots){
    const range=shot.editing.rhythm.safeRanges[0]!;
    range.outSeconds=range.inSeconds+0.6;
  }
  assert.throws(()=>compileRhythmDirection({...x,music}),/RHYTHM_DIRECTION_UNAVAILABLE/);
});

test('joint music search accounts for body time and the requested final band',()=>{
  const x=fixture();x.timeline.audioDesign.bgm={needed:true};
  Object.assign(x.story.rhythm,{mode:'bookends',beatSync:true,durationBand:{minSeconds:9,maxSeconds:9}});
  const music=measured([0.5,0.8,1,1.5,1.6,2.4,6,6.5,7,7.2,8,8.8]);
  const y=compileRhythmDirection({...x,music});
  assert.equal(y.rhythmDirection.expectedOutputSeconds,9);
  assert.deepEqual(y.rhythmDirection.regions.map(r=>r.cutTimesSeconds),[[0.5,1,1.5],[6,6.5,7]]);
});

for(const mutation of ['missing cuts','shifted region','duplicated region','different shot','missing selection','edited reason','false total'] as const){
  test('invalid direction receipt fails '+mutation,()=>{
    const y=compileRhythmDirection(fixture()),d=y.rhythmDirection;
    if(mutation==='missing cuts')d.regions[0]!.cutTimesSeconds=[];
    if(mutation==='shifted region')d.regions[0]!.endSeconds+=1;
    if(mutation==='duplicated region')d.regions.push(d.regions[0]!);
    if(mutation==='different shot')d.selections[0]!.shotId='other';
    if(mutation==='missing selection')d.selections.pop();
    if(mutation==='edited reason')d.selections[0]!.reason='没有证据';
    if(mutation==='false total')d.expectedOutputSeconds=Number.NaN;
    assert.throws(()=>assertRhythmDirection(y),/RHYTHM_DIRECTION_CHANGED/);
  });
}

test('a real twelve-cut opening preserves all region entries at maximum clipCount',()=>{
  const x=fixture(),shots=x.analyses[0]!.shots;
  for(let i=8;i<12;i++)shots.push({...shots[0]!,shotId:'shot'+i,inTimecode:stamp(i*5),outTimecode:stamp(i*5+3),
    evidence:[{t:i*5}],editing:{rhythm:{...shots[0]!.editing.rhythm,safeRanges:[{inSeconds:i*5,outSeconds:i*5+3,reason:'连续运动'}]}}});
  Object.assign(x.story.rhythm,{mode:'opening',clipCount:12,clipSeconds:0.4});
  const y=compileRhythmDirection(x);
  const validation=validateEditTimeline(y);
  assert(validation.ok,JSON.stringify(validation.fixes));
  y.segments[0]!.sourceOut-=0.0001;
  assert(!validateEditTimeline(y).ok);
  for(const key of ['segmentIds','cutTimesSeconds'] as const){
    assert.equal(y.rhythmDirection.regions[0]![key].length,12);
  }
  function stamp(t:number){return '00:00:'+String(t).padStart(2,'0')+'.000';}
});
