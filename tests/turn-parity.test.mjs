import assert from 'node:assert/strict';
import test from 'node:test';
import {triggerAudit,pairedPace,exposureAudit,pairedExposure} from '../scripts/candidate/turn-parity.mjs';

test('same target counts actual voiced output since the previous stimulus on this line',()=>{
  const plan={clips:[[0,20,null,'drained',0,0],[0,120,'listen','speaking',100,200]]};
  const trial={clips:[{at:100,duration:20},{at:400}],trace:{out:[
    [80,-10,1],[100,-10,1],[120,-80,1],[140,-10,2],[160,-30,2],
    ...Array.from({length:11},(_,i)=>[180+i*20,-10,1]),[420,-10,1],
  ]}};
  assert.deepEqual(triggerAudit(plan,trial),[{excess:20,gap:20,present:true,enough:true}]);
  trial.clips[1].at=300;
  assert.deepEqual(triggerAudit(plan,trial),[{excess:-80,gap:20,present:true,enough:false}]);
  trial.clips[1].at=820;
  assert.equal(triggerAudit(plan,trial)[0].present,false);
  assert.deepEqual(triggerAudit(plan,null),[null]);
});

test('report matched speed without dropping missing or returned interventions from deadline curves',()=>{
  const ready={excess:40,gap:60,present:true,enough:true};
  const row=(ms,ok=true,returned=false)=>({openingMs:ms,turns:[
    {expected:'reply',ok,returned,stopMs:ms,replyMs:ok?ms+900:null}]});
  const result=pairedPace([[row(0),row(800)],[row(1000),row(400)],[row(2000),row(500)],
    [row(null,false),row(100,true,true)],[row(500),row(null,false)]],
    Array.from({length:5},(_,i)=>[[ready],[i?ready:null]]));
  assert.equal(result.speaking.bothPresent,4);
  assert.equal(result.openingMs.delta.n,3);
  assert.equal(result.openingMs.delta.median,-600);
  assert.equal(result.stopWhenBothCorrectMs.a.n,3);
  assert.deepEqual(result.correctByDeadline.find(q=>q.ms===1000),{ms:1000,both:2,lost:1,gained:1,neither:1});
});

test('the same injection gate can precede a different amount of speech at annotated onset',()=>{
  const plan={clips:[[0,20,null,'drained',0,0],[0,20,'wait','clock',0,0],
    [0,700,'reply','answer',0,200,false,400,640]]};
  const run=(delay=0,id=1)=>({clips:[{at:0,duration:20},{at:20,duration:20},{at:260}],
    trace:{until:2500,mic:[[280,-10],[300,-10],[680,-10],[720,-10]],
      out:Array.from({length:30},(_,i)=>[60+i*20,i>=10 && i<10+delay?-70:-10,i<10?1:id])}});
  const a=exposureAudit(plan,run());
  assert.deepEqual(a,[{index:1,delayed:true,voiced:600,gap:20,lead:400}]);
  const b=exposureAudit(plan,run(8)); // 160 ms less voice, same cue and lead
  const c=exposureAudit(plan,run(6));
  const changed=exposureAudit(plan,run(0,2));
  assert.deepEqual(changed,[{index:1,delayed:true}]);
  const miss=exposureAudit(plan,null);
  const row=ok=>({turns:[{expected:'wait',ok:false},{expected:'reply',ok,stopMs:500}]});
  const pairs=Array.from({length:4},()=>[row(false),row(true)]);
  const r=pairedExposure(pairs,[[a,b],[a,c],[a,changed],[miss,a]]);
  assert.equal(r.all.planned.n,4);
  assert.equal(r.all.planned.a.stops,4);
  assert.equal(r.all.observable,2);
  assert.equal(r.direct.planned.n,0);
  assert.equal(r.afterBed.tight.n,1);
  assert.equal(r.afterBed.tight.a.withinSecond,0);
  assert.equal(r.afterBed.tight.b.withinSecond,1);
  assert.throws(()=>pairedExposure(pairs,[[a,[]]]),/Mismatched/);
});
