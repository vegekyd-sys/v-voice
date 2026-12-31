import test from 'node:test';
import {strict as assert} from 'node:assert';
import {uplinkEvidence,compareUplinks} from '../scripts/candidate/turn-transport.mjs';
import {trialEvents} from '../scripts/candidate/turn-trial.mjs';

const sample=(x={})=>({type:'client.playback-stats',stats:{lagShedFrames:0,droppedInputFrames:0,...x}});
const end=(x={})=>({type:'call.uplink-lag',phase:'summary',marks:22,maxLagMs:39,
  p90LagMs:10,episodes:0,rebased:0,...x});
const clean=uplinkEvidence([sample(),end()]);

test('the first counter is evidence too, even after a later reset',()=>{
  const item=uplinkEvidence([sample({lagShedFrames:50,droppedInputFrames:7}),sample(),end()]);
  assert.deepEqual(item,{observed:true,affected:true,shed:50,dropped:7,p90:10,peak:39});
  assert.equal(uplinkEvidence([sample(),{type:'call.uplink-lag',phase:'behind'}]).affected,true);
  assert.equal(uplinkEvidence([sample(),end({rebased:1})]).affected,true);
  assert.equal(uplinkEvidence([sample(),end({episodes:2})]).affected,true);
});

test('missing, ambiguous or unauditable telemetry cannot qualify as similar',()=>{
  for(const events of [[],[end()],[sample()],[sample(),end(),end()],[sample(),end({marks:4})],
    [sample(),end({maxLagMs:9})],[sample({lagShedFrames:-1}),end()],[sample(),end({episodes:null})]])
    assert.equal(uplinkEvidence(events).observed,false);
  assert.equal(clean.observed,true);
  assert.equal(clean.affected,false);
});

test('audit keeps transport counters, never content, path or unknown fields',()=>{
  const rows=trialEvents([sample(),end(),{...end(),phase:'unknown'},
    {type:'call.uplink-lag',phase:'behind',marks:'private'}].map(e=>({...e,at:1,voiceSessionId:'a',
      note:'private',transport:'private'})),'a');
  assert.equal(rows.length,3);
  assert.ok(!JSON.stringify(rows).includes('private'));
  assert.equal(uplinkEvidence(rows).affected,true);
  assert.deepEqual(uplinkEvidence(rows.slice(0,2)),clean);
});

test('compare transport as secondary sensitivity only, without replacing any first start',()=>{
  const bad=uplinkEvidence([sample({lagShedFrames:2}),end({episodes:1})]);
  const lag=(p90,peak)=>uplinkEvidence([sample(),end({p90LagMs:p90,maxLagMs:peak})]);
  const events=[[bad,bad],[bad,clean],[clean,bad],[clean,uplinkEvidence()],[clean,lag(10,501)],
    [lag(111,120),clean],[clean,lag(110,500)],[clean,clean]];
  const calls=events.map((_,i)=>[true,i!==7].map(ok=>({turns:[],ok,key:'sample'+i,status:'complete'})));
  const result=compareUplinks(calls,events);
  assert.deepEqual(result.bands,{bothAffected:1,onlyA:1,onlyB:1,unverified:1,late:2,similar:2});
  assert.equal(result.stats[0].shed,4);
  assert.equal(result.stats[1].measured,7);
  assert.equal(result.similar.calls.a.ok,2);
  assert.equal(result.similar.calls.b.ok,1);
  assert.equal(compareUplinks(calls.slice(0,1),events.slice(0,1)).similar,null);
  assert.throws(()=>compareUplinks(calls,[]),/Unpaired/);
});
