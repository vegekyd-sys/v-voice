import test from 'node:test';
import assert from 'node:assert/strict';
import {replyTiming} from '../scripts/ultra-reply-timing.mjs';

const call=(...rows)=>replyTiming([
  {voiceSessionId:'selected',at:1000,type:'call.created',provider:'ultra'},
  ...rows.map(([t,type,detail])=>({at:1000+t,type,voiceSessionId:'selected',...detail}))
],'selected');
const final=t=>[t,'call.provider-status',{stage:'ultra-room',kind:'final',spanLagsMs:[1000,100]}];
const read=(t,callId)=>[t,'tool.call',{name:'memory_search',callId}];
const result=(t,callId)=>[t,'tool.delivered',{callId,status:'ok'}];
const packet=t=>[t,'audio.delivery',{phase:'first'}];
const play=t=>[t,'client.playback-state',{speaking:true}];

test('measure the union of concurrent lookups and leave a later serial gap visible',()=>{
  const {windows,reads}=call(final(100),read(200,'a'),read(300,'b'),result(400,'b'),
    result(500,'a'),read(550,'c'),result(650,'c'),packet(700),play(800));
  assert.deepEqual(reads.map(r=>r.durationMs),[300,100,100]);
  assert.deepEqual(windows,[{finalMs:100,lagMs:[1000,100],playingAtFinal:false,otherFinals:0,replaced:0,
    nextPcmMs:600,nextPlaybackMs:700,beforeMs:100,lookupMs:400,betweenMs:50,afterMs:150,
    alreadyRunning:false,stillRunning:false}]);
});

test('multiple finals, an acknowledgement before the result and a silent ending stay distinct',()=>{
  const {windows}=call(final(10),[15,'audio.clear',{reason:'response-replaced'}],
    read(20,'a'),final(30),packet(40),play(50),result(60,'a'),final(70));
  assert.equal(windows[0].replaced,1);
  assert.equal(windows[0].otherFinals,1);
  assert.equal(windows[0].stillRunning,true);
  assert.equal(windows[1].alreadyRunning,true);
  assert.equal(windows[1].lookupMs,20);
  assert.equal(windows[2].playingAtFinal,true);
  assert.equal(windows[2].nextPlaybackMs,null);
});

test('private text, unrelated calls and arbitrary diagnostic fields are not included',()=>{
  const {windows,diagnostics,reads}=call(final(10),[12,'transcript',{text:'private'}],
    [14,'tool.call',{callId:'private',name:'private'}],
    [15,'call.provider-status',{stage:'ultra-room',kind:'wait',via:'receipt',ms:5,query:'private'}],
    [16,'call.provider-status',{stage:'ultra-turn',failed:true,status:503,message:'private'}],
    [17,'call.provider-status',{stage:'ultra-room',kind:'final',voiceSessionId:'other'}],
    [18,'call.provider-status',{stage:'ultra-turn',firstPieceMs:2,synthesisWaitMs:1,audioQueueMs:0}]);
  assert.equal(windows.length,1);
  assert.deepEqual(reads,[]);
  assert.deepEqual(diagnostics,[{at:15,wait:'receipt',ms:5},{at:16,failed:true,status:503},
    {at:18,firstPieceMs:2,synthesisWaitMs:1,audioQueueMs:0}]);
  assert(!JSON.stringify({windows,diagnostics,reads}).includes('private'));
  assert.throws(()=>replyTiming([],null));
  assert.throws(()=>replyTiming([],'missing'));
});

test('a preview, a declined answer and a confirmed handoff are distinct from asking ASR to finish',()=>{
  const event=(time,kind,via)=>[time,'call.provider-status',{stage:'ultra-room',kind,via,text:'private'}];
  const {diagnostics}=call(event(10,'preview','started'),event(12,'preview','silent'),
    event(13,'endpoint','switch'),event(14,'preview','private'),event(17,'handoff','windows'));
  assert.deepEqual(diagnostics,[{at:10,preview:'started'},{at:12,preview:'silent'},
    {at:13,endpoint:'switch'},{at:17,handoff:'windows'}]);
});

test('speaker stops, fallback and split recovery stay separate from ASR finals and playback',()=>{
  const at=(time,detail)=>[time,'call.provider-status',{stage:'ultra-room',text:'private',...detail}];
  const stop=(time,basis,ms)=>at(time,{kind:'endpoint',via:'speaker-end',basis,ms});
  const {windows,diagnostics}=call(stop(900,'word',812),stop(3000,'exchange',240),
    at(3300,{kind:'continued',via:'split'}),at(3400,{kind:'continued',via:'confirmed-only'}),
    final(3500),stop(6500,'private',2001),at(6700,{kind:'end-unavailable',error:'private'}),
    at(6800,{kind:'continued',via:'private'}),stop(9100,'onset',0));
  assert.deepEqual(diagnostics,[{at:900,endpoint:'speaker-end',basis:'word',detectionMs:812},
    {at:3000,endpoint:'speaker-end',basis:'exchange',detectionMs:240},
    {at:3300,continued:'split'},{at:3400,continued:'confirmed-only'},
    {at:6500,endpoint:'speaker-end'},{at:6700,endpoint:'unavailable'},
    {at:9100,endpoint:'speaker-end',basis:'onset',detectionMs:0}]);
  assert.equal(windows.length,1);
  assert.deepEqual(windows[0].lagMs,[1000,100]);
  assert.equal(windows[0].nextPlaybackMs,null);
});

test('anonymous tools use their own receipt and audio, even across another acknowledgement',()=>{
  const start=(t,callId)=>[t,'tool.call',{name:'private-future-tool',callId}];
  const mark=(t,callId,responseId)=>[t,'call.provider-status',{stage:'ultra-result',
    kind:responseId?'selected':'ready',callId,responseId,text:'private-output'}];
  const audio=(t,responseId)=>[t,'audio.delivery',{phase:'first',responseId}];
  const data=call(start(100,'private-a'),start(110,'private-b'),start(120,'private-c'),
    result(125,'private-a'),mark(130,'private-b'),mark(130,'private-a'),result(135,'private-b'),
    audio(145,'private-ack'),mark(155,'private-a','private-same'),mark(155,'private-b','private-same'),
    audio(180,'private-same'),mark(185,'private-c'),result(186,'private-c'),audio(190,'unrelated'));
  assert.equal(data.operations.length,3);
  assert.deepEqual(data.operations.map(o=>o.durationMs),[25,25,66]);
  assert.deepEqual(data.operations.map(o=>o.queueMs),[25,25,undefined]);
  assert.deepEqual(data.operations.map(o=>o.readyToPcmMs),[50,50,null]);
  assert(!JSON.stringify(data).includes('private'));
});
