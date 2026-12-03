import test from 'node:test';
import assert from 'node:assert/strict';
import {NativeInterruptAsr} from './native-interrupt.mjs';

function fixture(options={}){
 const peers=[],status=[],heard=[];let speaking=true;
 const detector=new NativeInterruptAsr({apiKey:'fixture-key',isSpeaking:()=>speaking,onUtterance:row=>heard.push(row),onStatus:x=>status.push(x),
  createAsr:config=>{const peer={config,frames:[],async connect(){},append(x){this.frames.push(x);},close(){this.closed=true;}};peers.push(peer);return peer;},...options});
 return {detector,peers,status,heard,setSpeaking:x=>speaking=x,result:(text,start=0,definite=false)=>detector.result({body:{result:{utterances:[{text,start_time:start,definite}]}}})};
}

test('the streaming recognizer reports interim and final text to the same response owner',async t=>{
 const f=fixture({getResponseId:()=>'reply',endWindowMs:300});t.after(()=>f.detector.close());await f.detector.connect();
 f.detector.append(Buffer.alloc(960));
 f.result('看了');f.result('看了下表。',0,true);
 assert.deepEqual(f.heard,[{text:'看了',final:false,responseId:'reply'},{text:'看了下表。',final:true,responseId:'reply'}]);
 assert.equal(f.peers[0].config.speakerInfo,false);assert.equal(f.peers[0].config.nonstream,false);
 assert.equal(f.peers[0].config.endWindowMs,300);
});

test('idle speech and late text for a retired response cannot become interruptions',async t=>{
 let response='first';const f=fixture({getResponseId:()=>response});t.after(()=>f.detector.close());await f.detector.connect();
 f.setSpeaking(false);f.detector.append(Buffer.alloc(960));f.setSpeaking(true);f.result('有一件小事。',0,true);
 assert.equal(f.heard.length,0);
 f.detector.append(Buffer.alloc(960));response='next';f.result('刚才讲到第二处。',20,true);
 assert.equal(f.heard.length,0);
 f.detector.append(Buffer.alloc(960));f.result('现在换个话题。',40,true);
 assert.equal(f.heard.length,1);assert.equal(f.heard[0].responseId,'next');
});

test('the independent 16k recognition stream preserves microphone PCM and closes with its call',async()=>{
 const f=fixture();await f.detector.connect();const pcm=Buffer.alloc(960,3),copy=Buffer.from(pcm);f.detector.append(pcm);
 assert.deepEqual(pcm,copy);assert.equal(f.peers[0].frames[0].length,640);f.detector.close();assert.equal(f.peers[0].closed,true);
 f.result('补充同一个故事。',5000,true);f.detector.append(pcm);assert.equal(f.heard.length,0);assert.equal(f.peers[0].frames.length,1);
});

test('a secondary send failure recovers without throwing away the primary call',async t=>{
 const f=fixture();t.after(()=>f.detector.close());await f.detector.connect();f.peers[0].append=()=>{throw Error('private vendor detail');};
 assert.doesNotThrow(()=>f.detector.append(Buffer.alloc(960)));assert.equal(f.detector.ready,false);assert.deepEqual(f.status,['ready','reconnecting']);assert.equal(f.detector.closed,false);
});

test('realtime recognition keeps vendor drafts tied to the originating speech activity',async()=>{
 const {VolcRealtimeAsrStream}=await import('../volc-speaker/volc-realtime-asr.mjs');
 const heard=[];
 const stream=new VolcRealtimeAsrStream({apiKey:'fixture',onResult:event=>heard.push(...event.body.result.utterances)});
 stream.receive({type:'conversation.item.input_audio_transcription.partial',item_id:'missing',partial_transcript:'无对应活动'});
 assert.equal(heard.length,0);
 stream.receive({type:'input_audio_buffer.speech_started',item_id:'a',audio_start_ms:420});
 stream.receive({type:'conversation.item.input_audio_transcription.partial',item_id:'a',partial_transcript:'上一句'});
 stream.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'a',transcript:'上一句需要补充。'});
 stream.receive({type:'conversation.item.input_audio_transcription.partial',item_id:'a',partial_transcript:'过期文本'});
 assert.deepEqual(heard,[{start_time:420,text:'上一句',definite:false},{start_time:420,text:'上一句需要补充。',definite:true}]);
});
