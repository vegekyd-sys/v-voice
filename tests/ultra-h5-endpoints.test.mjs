import test from 'node:test';
import assert from 'node:assert/strict';
import {compareEndpoints, probeSpeakerEnds} from '../scripts/candidate/ultra-h5-endpoints.mjs';
import {reviewRun} from '../scripts/candidate/ultra-h5-evidence.mjs';

test('a speaker end control keeps analysis and disables only the acoustic notification',()=>{
  const edge={at:1230,stop:730};
  const worker={covers:()=>true};
  const requested=[], observed=[], failed=[];
  function factory() {
    return {watchEnds({onEdge,onUnavailable}) {
      assert.equal(typeof this.watchEnds,'function');
      onEdge(edge);
      onUnavailable();
      return worker;
    }};
  }
  assert.equal(probeSpeakerEnds(factory,undefined),factory);
  assert.equal(probeSpeakerEnds(null,undefined),null);
  assert.throws(()=>probeSpeakerEnds(null,'observe'));
  assert.throws(()=>probeSpeakerEnds(factory,true));
  let closed=false;
  assert.throws(()=>probeSpeakerEnds(()=>({close(){closed=true;}}),'request')());
  assert.equal(closed,true);
  for (const mode of ['observe','request']) {
    const room=probeSpeakerEnds(factory,mode,(type,fields)=>observed.push([type,fields]));
    const actual=room().watchEnds({onEdge:value=>requested.push(value),onUnavailable:()=>failed.push(mode)});
    assert.equal(actual,worker);
    assert.equal(requested.length,mode==='observe'?0:1);
    assert.deepEqual(observed.splice(0),[['speaker-stop',{lagMs:500}],['speaker-observer',undefined]]);
  }
  assert.deepEqual(requested,[edge]);
  assert.deepEqual(failed,['observe','request']);
});

test('an acoustic intervention pair is a diagnostic, never a replacement for a release run',()=>{
  const a=fixture('a'), b=fixture('b');
  for (const x of [a,b]) {
    Object.assign(x.report,{mode:'room',runtime:'same',speakerEndProbe:x===a?'observe':'request'});
    x.report.events.push({type:'speaker-stop',at:1540,lagMs:520});
    assert.throws(()=>reviewRun(x.report,x.review),/timing comparison/);
  }
  b.report.events.push({type:'asr-pause',at:1540,pauseMs:640});
  const {reference,trial}=compareEndpoints(a,b);
  assert.deepEqual([reference.stops,trial.stops,reference.requests,trial.requests],[1,1,0,1]);
  assert.throws(()=>compareEndpoints(b,a));
  for (const changed of [{runtime:'new'},{speakerEndProbe:undefined},{mode:'single'},{issues:['speaker-end-unavailable']}])
    assert.throws(()=>compareEndpoints(a,{...b,report:{...b.report,...changed}}));
  assert.throws(()=>compareEndpoints(a,{...b,report:{...b.report,issues:['missing-speaker-observer']}}));
  a.report.events.push({type:'asr-pause',at:1540,pauseMs:320});
  assert.throws(()=>compareEndpoints(a,b));
});

function fixture(run) {
  const key={run, source:'mic', context:'history'};
  const checks=[{endMs:900,byMs:3900},{endMs:2400,byMs:5400}];
  return {
    report:{...key, model:'test', effort:'low', toolDigest:'tools', streams:1,
      fixtures:'data', checks, durationMs:4400, tailMs:2400, capturedMs:6600,
      issues:[], events:[{type:'model',at:1100},{type:'user',at:2900,text:'private'}],
      responses:[{id:1,state:'cut',headMs:4060,text:'private'}]},
    review:{...key,questions:checks.map(({endMs},i)=>({
      endMs, reviewed:true, recognition:i?'full':'partial', submission:1,
      reply:i?1:null, relevant:i?true:null,
    }))}
  };
}

test('timings can compare two bit-exact captures, never one raw side against an Opus side',()=>{
  const a=fixture('a'), b=fixture('b');
  a.report.decodedMic={matched:true,paced:true};
  assert.throws(()=>compareEndpoints(a,b));
  b.report.decodedMic={matched:true,paced:true};
  assert.equal(compareEndpoints(a,b).decodedMic,true);
  assert.throws(()=>reviewRun(a.report,a.review),/timing comparison/);
  Object.assign(a.report.decodedMic,{offsetMs:6400,leadMs:6400});
  assert.throws(()=>compareEndpoints(a,b),/pre-roll/);
  Object.assign(b.report.decodedMic,{offsetMs:6420,leadMs:6400});
  assert.throws(()=>compareEndpoints(a,b),/pre-roll/);
  b.report.decodedMic.offsetMs=6400;
  assert.equal(compareEndpoints(a,b).decodedMic,true);
  b.report.decodedMic.matched=false;
  assert.throws(()=>compareEndpoints(a,b));
});

test('one ASR final may carry two questions but the same audio cannot answer both',()=>{
  const a=fixture('a'), b=fixture('b');
  const view=compareEndpoints(a,b);
  assert.deepEqual(view.reference.rows,[
    {endMs:900,recognition:'partial',submissionMs:2000,firstSoundMs:null,state:'none',relevant:null},
    {endMs:2400,recognition:'full',submissionMs:500,firstSoundMs:1660,state:'cut',relevant:true}
  ]);
  assert(!JSON.stringify(view).includes('private'));
  assert(!('pass' in view));
  b.review.questions[0].reply=1;
  assert.throws(()=>compareEndpoints(a,b));
});

test('retain absent transcripts, failed input and unverified audio with no estimated durations',()=>{
  const a=fixture('a'), b=fixture('b');
  b.report.issues.push('bad input');
  Object.assign(b.review.questions[0],{recognition:'missing', submission:null});
  Object.assign(b.report.responses[0],{state:'missing',headMs:null});
  const {trial}=compareEndpoints(a,b);
  assert.equal(trial.issues,1);
  assert.equal(trial.rows[0].submissionMs,null);
  assert.equal(trial.rows[1].state,'missing');
  assert.equal(trial.rows[1].firstSoundMs,null);
});

test('a question after a disconnect is unobserved, not a measured ASR miss',()=>{
  const a=fixture('a'), b=fixture('b');
  b.report.capturedMs=2000;
  b.report.issues.push('early-close');
  b.report.events[1].at=1700;
  assert.throws(()=>compareEndpoints(a,b));
  Object.assign(b.review.questions[1],{recognition:'missing',submission:null,reply:null,relevant:null});
  b.report.responses=[];
  const {trial}=compareEndpoints(a,b);
  assert.equal(trial.issues,1);
  assert.equal(trial.rows[0].submissionMs,800);
  assert.equal(trial.rows[1].recognition,'unobserved');
  assert.equal(trial.rows[1].firstSoundMs,null);
});

test('reject clock comparisons using a different recording, route, marker or unreviewed attribution',()=>{
  const a=fixture('a');
  for(const change of [
    ({report:r})=>r.run='a', ({report:r})=>r.model='other', ({report:r})=>r.streams=2,
    ({report:r})=>r.source='new', ({report:r})=>r.toolDigest='new',
    ({review:r})=>r.run='a', ({review:r})=>r.questions[0].reviewed=false,
    ({review:r})=>r.questions[1].endMs++, ({review:r})=>r.questions[0].submission=2,
    ({review:r})=>r.questions.pop(), ({review:r})=>r.questions[1].reply=3,
    ({report:r})=>r.responses[0].headMs=100,
    ({report:r})=>r.responses[0].state='missing',
    ({report:r})=>delete r.capturedMs, ({report:r})=>r.capturedMs=Infinity,
    ({review:r})=>r.questions[1].submission=0,
    ({report:r})=>r.events[1].at=r.capturedMs+1,
  ]){
    const b=fixture('b');
    change(b);
    assert.throws(()=>compareEndpoints(a,b));
  }
});
