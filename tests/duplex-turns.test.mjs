import assert from 'node:assert/strict';
import test from 'node:test';
import {playPlan,scorePlan,comparePlans,observePlayout,firstAnswer} from '../scripts/candidate/duplex-turns.mjs';

function example() {
  const mic=[],out=[];
  for(let i=0;i<=5000;i+=20) {
    out.push([i,i>1300&&i<2500?-25:-100,2]);
    mic.push([i,i>2000&&i<2600?-27:-100]);
  }
  return {
    clips:[{at:0,when:'drained',clip:'private-name',duration:500,hash:'a'.repeat(64)},
      {at:2000,when:'speaking',voicedMs:600,expected:'listen',duration:600,hash:'b'.repeat(64)}],
    trace:{mic,out,until:5000,events:[{type:'held',at:2500,line:2},
      {type:'cut',at:3100,line:2},{type:'clear',at:3110,line:2}]},
    cue:25,tail:2400,
  };
}
test('pairing commits to prior context, input waveform, V playback trigger, label and follow-up window',()=>{
  const a=example();
  const b=structuredClone(a);
  const [one]=scorePlan(a);
  assert.equal(one.stopMs,500);
  assert(!JSON.stringify(one).includes('private-name'));
  assert(!JSON.stringify(one).includes(a.clips[0].hash));
  b.trace.events=[];
  const result=comparePlans([[a,b]]);
  assert.equal(result.intervene.a.correctInTime,1);
  assert.equal(result.intervene.b.stopped,0);
  assert.equal(result.intervene.eligible,1);
  for(const change of [
    v=>v.clips[0].hash='c'.repeat(64),v=>v.clips[1].hash='d'.repeat(64),
    v=>v.clips[1].voicedMs=700,v=>v.clips[1].when='clock',v=>v.clips[1].expected='reply',
    v=>v.cue=200,v=>v.tail=5000,v=>v.clips[1].onset=100,v=>v.clips[1].mark=true,
  ]) {
    const c=structuredClone(b);
    change(c);
    assert.throws(()=>comparePlans([[a,c]]),/Unmatched/);
  }
  b.fail='connect';
  assert.throws(()=>comparePlans([[a,b]]),/untriggered/);
});
test('an elapsed cue stays anchored to the first sound including pauses, not the next convenient word',()=>{
  const a=example();
  Object.assign(a.clips[1],{when:'elapsed',after:700,voicedMs:0});
  a.trace.events.unshift({type:'enqueue',line:1,at:100},{type:'enqueue',line:1,at:550},
    {type:'enqueue',line:2,at:890});
  a.trace.out.unshift([600,-12,1]);
  for(const f of a.trace.out) if(f[0]>1350 && f[0]<1680) f[1]=-90;
  assert.deepEqual(firstAnswer(a.trace,500),{at:1300,line:2});
  assert.equal(scorePlan(a)[0].ok,true);
  a.clips[1].after=656;
  assert.equal(scorePlan(a)[0].reason,'missed-trigger');
  a.clips[1].after=700;
  for(const f of a.trace.out)if(f[0]>1650)f[2]=3;
  assert.equal(scorePlan(a)[0].reason,'not-playing');
});

test('driver sends the elapsed cue at the absolute output time and does not chase another word',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10000});
  const calls=[], waits=[];
  const page={
    waitForTimeout(ms){t.mock.timers.tick(ms);},
    waitForFunction(_,arg){waits.push(arg);if(arg!=null)t.mock.timers.tick(1675);},
    evaluate(fn,arg) {
      if (!arg) return {out:[[11920,-18,3]],events:[{at:11600,type:'enqueue',line:3}]};
      calls.push([Date.now(),...arg.slice(1)]);
      return arg[2]??Date.now()+arg[1];
    },
  };
  const steps=[{when:'drained'},{when:'elapsed',expected:'take',after:4940}];
  const r=await playPlan(page,{steps},()=>Buffer.alloc(16000));
  assert.deepEqual(waits,[null,10525]);
  assert.deepEqual(calls,[[10000,25,undefined],[16620,25,16840]]);
  assert.equal(r.clips[1].at,16840);
  await assert.rejects(playPlan(page,{steps:[steps[1]]},()=>Buffer.alloc(16000)),/elapsed/);
});

test('observer uses the H5 capture and render nodes, not a private turn command',async()=>{
  let script;
  await observePlayout({addInitScript:({content})=>{script=content;}});
  assert.match(script,/getUserMedia/);
  assert.match(script,/render-reference/);
  assert.match(script,/v-direct-mic/);
  assert.doesNotMatch(script,/\/api\/session/);
});
test('replay worker refuses missing, truncated or misaligned stimuli',async()=>{
  const step={when:'clock',clip:'x'};
  const play=(s,pcm=Buffer.alloc(640))=>playPlan({}, {steps:[s]},()=>pcm);
  await assert.rejects(play(step),/unanchored/);
  await assert.rejects(play({...step,after:-1}),/delay/);
  await assert.rejects(play(step,Buffer.alloc(1)),/audio/);
  await assert.rejects(play(step,Buffer.alloc(0)),/audio/);
  await assert.rejects(playPlan({}, {steps:[step],tail:10},()=>{}),/plan/);
});

test('both measured device clocks are part of the condition even with identical PCM files',async()=>{
  const a=example(), b=example();
  a.trace.media={micHz:16000,speakerHz:16000};
  b.trace.media={micHz:16000,speakerHz:44100};
  assert.throws(()=>comparePlans([[a,b]]),/Unmatched/);
  b.trace.media.speakerHz=16000;
  assert.equal(comparePlans([[a,b]]).intervene.eligible,1);
  let script;
  const context={addInitScript:({content})=>{script=content;}};
  await assert.rejects(observePlayout(context,{deviceHz:999}),/clock/);
  await observePlayout(context,{deviceHz:16000});
  assert.match(script,/\(16000\)/);
  assert(script.includes("sampleRate: 48000"));
});

test('interrupt again on the actual next answer, never count a resumed or unrelated line',()=>{
  const x=example();
  x.clips[1].expected='reply';
  x.clips.push({at:4300,duration:550,when:'answer',voicedMs:650,expected:'listen',hash:'c'.repeat(64)});
  const t=x.trace;
  t.until=7400;
  t.events.unshift({type:'enqueue',at:1300,line:2});
  t.events.push({type:'enqueue',at:3300,line:4},{type:'held',at:4800,line:4},
    {type:'cut',at:5400,line:4},{type:'clear',at:5410,line:4});
  t.mic.push([4320,-20],[4340,-20],[4820,-20]);
  t.mic.sort((a,b)=>a[0]-b[0]);
  for (const frame of t.out) if(frame[0]>=3320 && frame[0]<4800) {
    frame[1]=-24;
    frame[2]=4;
  }
  for(let i=5020;i<=7400;i+=20)t.out.push([i,-100,0]);
  assert.deepEqual(scorePlan(x).map(t=>[t.ok,t.line]),[[true,2],[true,4]]);
  const old=structuredClone(x);
  // Same timing, same measured stop but no first answer, just a re-enqueue.
  for (const e of old.trace.events)if(e.line===4)e.line=2;
  for (const r of old.trace.out)if(r[2]===4)r[2]=2;
  assert.equal(scorePlan(old)[1].eligible,false);
  const other=structuredClone(x);
  for(const r of other.trace.out)if(r[0]>=3800)r[2]=5;
  other.trace.events.push({type:'enqueue',at:3790,line:5});
  assert.equal(scorePlan(other)[1].eligible,false);
  x.trace.events.find(e=>e.type==='enqueue' && e.line===4).at=2500;
  assert.equal(scorePlan(x)[1].eligible,false);
});
