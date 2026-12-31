import test from 'node:test';
import assert from 'node:assert/strict';
import {createOverlapMeter} from './voice-probe.mjs';
import {clipKey, createTurnReview, onsetNote, reviewEnabled, reviewedMoments, reviewFinding, reviewStamp} from './turn-review.mjs';
import {measureTurn} from '../../scripts/candidate/turn-meter.mjs';

function replay(change=()=>{},review) {
  const meter=createOverlapMeter(review);
  const scenario={from:200,onset:800,until:1400,hold:1520,clear:2740,resume:Infinity,release:Infinity,retired:'private',post:'private'};
  change(scenario);
  const {from,onset,until,hold,clear,resume,release,retired,post}=scenario;
  const mic=[],out=[],events=[];
  const silent=new Float32Array(320).buffer;
  const voice=new Float32Array(320).fill(.02).buffer;
  const event=(type,at)=>events.push({type,at,line:1});
  for(let t=0;t<=4400;t+=20){
    const id=t>clear?post:'private';
    if(t===hold){meter.cursor(t,true,id);event('held',t);}
    if(t===resume){meter.cursor(t,false,id);event('released',t);}
    if(t===scenario.staleClear)meter.clear(t,'earlier-response');
    if(t===clear){meter.clear(t,retired);event('cut',t);event('clear',t);}
    const present=t>=from && t<Math.min(hold,clear) || t>=release;
    const activity=t>onset&&t<=until && !(scenario.hesitation && t>onset+60 && t<onset+480);
    if (!(t>clear && scenario.gap && t<=clear+300)) {
      meter.render(t,present?voice:silent,id);
      out.push([t,present?-34:-100,id==='private'?1:2]);
    }
    meter.input(t,activity ? .02 : 0,id);
    mic.push([t,activity?-34:-100]);
  }
  const offline=measureTurn({mic,out,events,until:4400},{at:onset,duration:until-onset,expected:'listen'});
  return [meter.snapshot(),offline];
}

test('a local review needs an explicit Candidate opt-in even with a release present',()=>{
  for (const raw of [undefined,'{}','{"turnReview":"true"}','{"turnReview":1}','...','null']) {
    assert.equal(reviewEnabled({getElementById:()=>({textContent:raw})}),false);
  }
  assert.equal(reviewEnabled({getElementById:k=>k==='voiceCandidateRelease'?{textContent:'{"turnReview":true}'}:null}),true);
  assert.equal(createTurnReview(NaN),undefined);
});

test('a bounded post-call activity strip is passive, de-identified and never assumes intent',()=>{
  for (const alt of [()=>{},s=>s.resume=1900,s=>s.retired='another',
      s=>{s.resume=1900;s.release=2000;},s=>s.gap=true]) {
    const review=createTurnReview(100);
    const [a]=replay(alt,review),[b]=replay(alt);
    assert.deepEqual(a,b);
    const report=review.finish(4500);
    const {rows:[row]}=report;
    assert.equal(report.total,1);
    assert.equal(row.ms,700);
    assert.equal(row.strip.length,80);
    assert.equal(row.strip[0],0); // before the first callback
    assert.equal(row.strip[9],13); // silent input, V audible
    assert.equal(row.strip[10],15); // simultaneous
    assert.equal(row.strip[18],5); // muted V, quiet mic
    assert.equal(row.stop,a.lastOverlapStopMs);
    assert.equal(row.returned!=null,Boolean(a.audibleReturns));
    assert.equal(reviewedMoments(report,{},false),'');
    const text=reviewedMoments(report,{0:1},true);
    assert(text.includes('希望回答我') && text.includes('没有记到'));
    assert(text.includes(reviewFinding(row)));
    assert(!/private|another|strip|role|https/.test(text));
    assert(!/private|another/.test(JSON.stringify(report)));
  }
});

test('a newer overlap cannot inherit an older confirmation, a long call cannot grow the review indefinitely',()=>{
  const r=createTurnReview(50);
  for(let i=0;i<10000;i++) {
    r.mark(50+i*1000);
    r.mic(70+i*1000,true);
  }
  const at=50+9999*1000;
  r.result(at-1000,'stopped',at+500);
  r.result(at-1000,'returned',at+750);
  r.result(undefined,'returned',at+750);
  r.result(at,'returned',at-1);
  const {rows,total}=r.finish(at+1400);
  assert.equal(total,10000);
  assert.equal(rows.length,32);
  assert.equal(rows.at(-2).stop,1500);
  assert.equal(rows.at(-2).returned,undefined);
  assert.equal(rows.at(-1).returned,undefined);
  assert.equal(rows.at(-1).stop,undefined);
  assert.equal(rows.at(-1).strip[10],3);
  assert.deepEqual(r.finish(at+1801000).rows,[]);
  assert.equal(reviewStamp(3601123),'60:01');
});

test('a speaker can mark a later entry over a broadcast without rewriting the measured delay',()=>{
  const review=createTurnReview(25);
  review.mark(1025);
  review.mic(4725,true);
  review.speaker(4705,true);
  review.result(1025,'stopped',5359);
  const report=review.finish(6600);
  const [row]=report.rows;
  assert.equal(onsetNote(row,47),'标记起声 00:04.7 · 约 0.6 秒后停声');
  assert.equal(onsetNote(row,65),'');
  assert.equal(onsetNote(row,-10),'');
  assert.equal(onsetNote(row,Infinity),'');
  const note=reviewedMoments(report,{0:0},false,{0:47});
  assert(note.includes('希望听我说') && note.includes('4.33 秒') && note.includes('0.6 秒'));
  assert.deepEqual(report,review.finish(6600));
  assert.equal(reviewedMoments(report,{},false,{}),'');
});

test('subjective labels can disagree with a stop and a missing cue can be located without a recording',()=>{
  const review=createTurnReview(20);
  review.mark(1720);review.mic(1720,true);
  review.result(1720,'stopped',2170);
  const report=review.finish(6020,16000);
  const text=reviewedMoments(report,{0:0},true,{},{0:1},5000);
  assert.match(text,/希望听我说.*听感「没停」.*0\.45 秒后停住/);
  assert.match(text,/16000 Hz/);
  assert.match(text,/约 00:05 · 还有插话没有记到/);
  assert.equal(reviewedMoments(report,{},false,{},{0:1}).includes('希望'),false);
  assert.equal(reviewedMoments(report,{0:999},false,{},{0:'private'},4000),'');
  assert.equal(reviewedMoments(report,{},false,{},{},5000),'');
  assert.equal(reviewedMoments(review.finish(6020,'private'),{},true,{},{},7000),'V 网页电话 · 通话 00:06\n还有插话没有记到');
  assert.equal(reviewedMoments(createTurnReview(0).finish(6000),{},true,{},{},0).includes('约 00:00'),true);
});

test('passive overlap counters agree with blind replay on a clean held and retired line',()=>{
  const [x,ref]=replay();
  assert.equal(x.lastOverlapStopMs,ref.stopMs);
  assert.deepEqual(x,{overlapStarts:1,overlapWithinSecond:1,overlapStops:1,audibleReturns:0,lastOverlapStopMs:720});
  const [late,second]=replay(s=>s.hold=Infinity);
  assert.equal(late.lastOverlapStopMs,second.stopMs);
  assert.equal(late.overlapWithinSecond,0);
  const [fresh]=replay(s=>{s.post='next';s.release=s.clear+40});
  assert.equal(fresh.overlapStops,1);
  assert(!JSON.stringify(fresh).includes('next'));
});
test('a resume packet alone is not audible. Sound from the same line is',()=>{
  for (const hear of [true,false]) {
    const [x,ref]=replay(s=>{s.resume=1900;s.release=hear?2000:Infinity});
    assert.equal(x.audibleReturns,Number(hear));
    assert.equal(Boolean(x.audibleReturns),ref.returned);
    assert.equal(x.overlapStops,0);
  }
});
test('cannot time a click, stale or unrelated clear, silent trigger, stale worklet or a resurrected line',()=>{
  for(const mutate of [s=>s.until=s.onset+20,s=>s.retired='foreign',s=>s.gap=true,
    s=>s.from=s.onset,s=>s.clear=Infinity,s=>s.release=s.clear+220]) {
    const [x]=replay(mutate);
    assert.equal(x.overlapStops,0);
    assert.equal(x.lastOverlapStopMs,undefined);
  }
});

test('a hesitation cannot reset the onset and make the measured stop look faster',()=>{
  const [x,ref]=replay(s=>s.hesitation=true);
  assert.equal(x.lastOverlapStopMs,720);
  assert.equal(x.lastOverlapStopMs,ref.stopMs);
  assert.equal(x.overlapStarts,1);
});

test('review never keeps speech without literal opt-in, even on a marked overlap',()=>{
  for (const localAudio of [undefined,false,1,'true',{}]) {
    const r=createTurnReview(0,{localAudio});
    assert.equal(r.clips,null);
    r.mark(2000);
    assert.equal(r.finish(7000).audition,undefined);
  }
});

test('separate 20 ms lanes, pre-roll and mute survive reuse of input buffers without becoming feedback',()=>{
  for(const hz of [16000,24000,44100,48000]){
    const start=881.5, r=createTurnReview(start,{localAudio:true});
    const mic=new Int16Array(480), voice=new Float32Array(hz/50);
    for (let k=1;k<=470;k++) {
      const at=start+k*20;
      r.clips.mic(at,mic.fill(k===80?30000:0));
      r.clips.speaker(at,voice.fill(k<111?.25:0));
      if (k===83) r.mark(start+1610);
    }
    const report=r.finish(start+9400,hz);
    assert.deepEqual(Object.keys(report).sort(),['duration','hz','rows','total']);
    assert.equal(report.audition.has(1610),true);
    assert.equal(report.audition.playData(1611,'mic'),undefined);
    assert.equal(report.audition.playData(1610,'invalid'),undefined);
    assert.equal(report.audition.playData(1610,'both').byteLength,44+24000*8*2);
    const lane=k=>new Int16Array(report.audition.playData(1610,k),44);
    const a=lane('mic'),b=lane('voice'),mix=lane('both');
    assert(a.subarray(0,49*480).every(x=>!x));
    assert(a.subarray(49*480,50*480).every(x=>x===30000));
    assert(b.subarray(0,80*480).every(x=>x===8192));
    assert(b.subarray(80*480).every(x=>!x));
    assert.equal(mix[49*480],19096);
    const text=reviewedMoments(report,[0],false);
    assert.equal(text,reviewedMoments(JSON.parse(JSON.stringify(report)),[0],false));
    assert(JSON.stringify(report).length<420);
    report.audition.discard();
    assert.equal(report.audition.playData(1610,'both'),undefined);
  }
});

test('a missed intervention can be saved after the fact without claiming a measured overlap',()=>{
  const base=318.3;
  const r=createTurnReview(base,{localAudio:true});
  assert.equal(createTurnReview(base).bookmark(base+2000),undefined);
  assert.equal(r.bookmark(base-100),undefined);
  for(let i=1;i<=500;i++){
    const at=base+20*i;
    r.mic(at,true);
    r.speaker(at,true);
    r.clips.mic(at,new Int16Array(480).fill(i));
    r.clips.speaker(at,new Float32Array(480).fill(.125));
    if (i===400)assert.equal(r.bookmark(at),1);
  }
  const report=r.finish(base+10000,48000);
  assert.equal(report.total,0);
  assert.equal(report.bookmarks,1);
  const row=report.rows[0];
  assert.equal(row.ms,8000);
  assert.equal(onsetNote(row,20),'标记起声 00:04.0');
  const samples=new Int16Array(report.audition.playData(clipKey(row),'mic'),44);
  assert.equal(samples.length,24000*8);
  assert.equal(samples[0],101);
  assert.equal(samples.at(-1),500);
  assert.equal(reviewFinding(row),'手动标记');
  const text=reviewedMoments(report,{},false,{0:20});
  assert.match(text,/00:08 · 手动标记 · 标记起声 00:04.0/);
  assert.doesNotMatch(text,/停住|未确认|网页记录/);
  assert.equal(r.bookmark(base+10010),undefined);
});

test('the same instant can carry both a tap and an independent onset, with distinct audio',()=>{
  const r=createTurnReview(0,{localAudio:true});
  for(let i=1;i<=500;i++){
    r.clips.mic(i*20,new Int16Array(480).fill(i));
    r.clips.speaker(i*20,new Float32Array(480).fill(.25));
    if(i===400) r.bookmark(8000);
    if(i===402) r.mark(8000);
  }
  r.result(8000,'stopped',8750);
  const report=r.finish(10000);
  assert.equal(report.total,1);
  assert.deepEqual(report.rows.map(row=>row.stop),[undefined,750]);
  assert.deepEqual(report.rows.map(row=>new Int16Array(report.audition.playData(clipKey(row),'mic'),44)[0]),[101,351]);
  const other=createTurnReview(0,{localAudio:true});
  other.clips.discard();
  assert.equal(other.bookmark(4000),undefined);
});

test('only 12 local windows, never a one-sided gap or an abandoned recording',()=>{
  for (const cut of ['live','discard','stale','missing']) {
    const r=createTurnReview(0,{localAudio:true});
    for (let i=0;i<32;i++) {
      const at=1000+i*1000;
      if (cut==='discard' && i===18) r.clips.discard();
      r.mark(at);
      r.clips.mic(at,new Int16Array(480));
      if (cut!=='missing') r.clips.speaker(at,new Float32Array(480));
    }
    const report=r.finish(cut==='stale'?2e6:32100);
    if(cut==='live') {
      assert.equal(report.rows.filter(r=>report.audition.has(r.ms)).length,12);
      assert(!report.audition.has(20000));
      assert(report.audition.has(21000));
      assert.equal(report.audition.playData(32000,'mic').byteLength,44+26400*2);
    } else assert.equal(report.audition,undefined);
  }
});

test('bursty dispatch never overwrites an earlier local sample, long gaps stay silent',()=>{
  const r=createTurnReview(0,{localAudio:true});
  r.mark(1000);
  for(const [at,x] of [[1000,10],[1001,11],[1002,12],[1003,13],[1004,14],[1200,15]]) {
    r.clips.mic(at,new Int16Array(480).fill(x));
    r.clips.speaker(at,new Float32Array(480));
  }
  const samples=new Int16Array(r.finish(1300).audition.playData(1000,'mic'),44);
  assert.deepEqual(Array.from({length:11},(_,i)=>samples[(i+49)*480]),[10,11,12,13,14,0,0,0,0,0,15]);
});

test('playout gain is separately reported, never a stop or a microphone observation',()=>{
  const review=createTurnReview(100);
  assert.deepEqual(review.finish(5100,16000,1420),{duration:5000,total:0,hz:16000,rows:[],protectionMs:1420});
  for(const invalid of [undefined,-1,0,5300,'audio',1.5])
    assert.deepEqual(review.finish(5100,16000,invalid),{duration:5000,total:0,hz:16000,rows:[]});
});

test('a late clear for a retired response preserves the next overlap and its duration',()=>{
  for (const staleClear of [900,1060]) {
    const [x]=replay(s=>Object.assign(s,{onset:600,until:880,hold:1000,clear:1160,staleClear}));
    assert.equal(x.overlapStops,1);
    assert.equal(x.lastOverlapStopMs,400);
    assert.equal(x.overlapWithinSecond,1);
  }
});
