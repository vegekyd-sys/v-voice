import test from 'node:test';
import assert from 'node:assert/strict';
import {inputClock,auditClocks} from '../scripts/candidate/turn-clock.mjs';
const event=(ms,n,hz=16000)=>({type:'client.playback-stats',voiceSessionId:'secret',at:400+ms,
  stats:{inputFrames:n+30,contextTimeMs:ms+900,contextSampleRate:hz,inputOpusPackets:n+24,
    underflows:0,burstUnderflows:0,lagShedFrames:0,droppedInputFrames:0}});
test('counter deltas distinguish 16 kHz audio read as 24 kHz from network loss or wall drift',()=>{
  const a=event(0,0),b=event(12000,400),c=event(12000,600);
  const x=inputClock([b,a]);
  assert.equal(x.ratio,2/3);
  assert.equal(x.sentOpus,400);assert.equal(x.micMs,8000);
  assert.equal(x.shed+x.dropped,0);assert(!x.nominal);
  c.at+=2000;
  assert(inputClock([a,c]).nominal);
  assert.equal(inputClock([a,event(2000,100)]).reason,'short');
  assert.equal(inputClock([a,event(12000,600,48000)]).reason,'reset');
  assert.equal(inputClock([a,b,event(15000,300)]).reason,'reset');
});
test('no raw event, transcript, or call identifier in the clock roll-up',async()=>{
  const reports=[event(0,0),event(6000,200)].map(e=>JSON.stringify({...e,text:'SECRET'}));
  const x=await auditClocks([...reports,'{"type":"client.playback-stats",']);
  assert.equal(x.byRate[0].twoThirds,1);
  assert.equal(x.malformed,1);
  assert.doesNotMatch(JSON.stringify(x),/secret/i);
});
