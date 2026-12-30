import test from 'node:test';
import assert from 'node:assert/strict';
import {observeCall,calibration,auditObservations} from '../scripts/candidate/turn-observation.mjs';

const stats=(at,extra={})=>({type:'client.playback-stats',at,stats:{contextState:'running',contextSampleRate:16000,
  inputFrames:at/20+1,contextTimeMs:at,overlapStarts:0,overlapStops:0,overlapWithinSecond:0,audibleReturns:0,...extra}});
const stop={overlapStarts:2,overlapStops:1,overlapWithinSecond:1,lastOverlapStopMs:880};
const reports=extra=>[stats(0),stats(5100,stop),stats(7500,{...stop,...extra})];
const bed={type:'call.provider-status',stage:'ultra-acoustic',kind:'aligned',overBed:true,at:4900};
const check=events=>observeCall(events).status;

test('a continuous room, uncertain clocks and restarted counters cannot yield apparent online speedups',()=>{
  assert.equal(check(reports()),'single');
  assert.equal(check(reports().reverse()),'single');
  assert.equal(check([stats(10)]),'clock');
  assert.equal(check(reports({contextTimeMs:11000})),'clock');
  assert.equal(check(reports({pageHidden:true})),'clock');
  assert.equal(check(reports({overlapStarts:1})),'inconsistent');
  assert.equal(check(reports({lastOverlapStopMs:null})),'inconsistent');
  assert.equal(check(reports({overlapWithinSecond:3})),'inconsistent');
  assert.equal(check(reports({audibleReturns:1})),'resumed');
  assert.equal(check(reports({overlapStops:2})),'multiple');
  assert.equal(check([...reports(),bed]),'continuous');
  assert.equal(check([...reports(),{...bed,kind:'disjoint'}]),'single');
  assert.equal(check([stats(0),stats(8000)]),'unmeasured');
  assert.equal(check([]),'absent');
});

test('reports coverage and one-second classification disagreement even when the paired timings are close',()=>{
  const item=(events,value)=>({events,turns:[{eligible:true,cutMs:2500,stopMs:value}]});
  const result=calibration([
    item(reports(),881),
    item(reports({lastOverlapStopMs:991}),1010),
    item([...reports(),bed],610),
    item(reports({audibleReturns:1}),903),
    item([],2300),
    {...item(reports(),710),turns:[{eligible:true,stopMs:710,cutMs:1000},{eligible:true,cutMs:2800}]},
  ]);
  assert.equal(result.calls,6);
  assert.equal(result.referenceStops,6);
  assert.equal(result.excludedBed,1);
  assert.equal(result.returns,1);
  assert.equal(result.compared,2);
  assert.equal(result.within60ms,2);
  assert.equal(result.budgetMismatch,1);
  assert.deepEqual(result.absoluteErrorMs,{n:2,median:1,p95:19,max:19});
});

test('live log output has no utterances or links and never counts cumulative snapshots twice',async()=>{
  const encode=(id,events)=>events.map(e=>JSON.stringify({...e,voiceSessionId:id,text:'SECRET',sessionKey:'not-visible'}));
  const r=await auditObservations([
    ...encode('private-1',reports()),...encode('private-2',[...reports(),bed]),
    ...encode('private-3',[{type:'call.media',at:1}]),'{"type":"client.playback-stats",',
    JSON.stringify({type:'transcript',voiceSessionId:'private-4',text:'private'}),
  ]);
  assert.equal(r.calls,3);assert.equal(r.malformed,1);
  assert.equal(r.observedStarts,4);assert.equal(r.observedStops,2);
  assert.deepEqual(r.status,{single:1,continuous:1,absent:1});
  assert.deepEqual(r.singleMeasuredOverlapMs,{n:1,median:880,p95:880,max:880});
  assert.doesNotMatch(JSON.stringify(r),/private|SECRET|not-visible/);
});
