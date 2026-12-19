import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setImmediate as tick} from 'node:timers/promises';
import {gptLiveFromEnv} from './gpt-live-auth.mjs';
import {ApiVideoLeg} from './gpt-live-api-video.mjs';
import {GptLiveBridge,GPT_LIVE_12_MODEL} from './gpt-live-provider.mjs';

test('only explicit 1.2 video API mode with its own server key can incur video charges',()=>{
  const env={VOICE_ENABLE_GPT_LIVE_12:'1',VOICE_GPT_LIVE_AUTH_FILE:'/fixture',OPENAI_API_KEY:'other',VOICE_GPT_LIVE_12_VIDEO:'api'};
  assert.equal(gptLiveFromEnv(env).video12,false);
  const scoped={...env,VOICE_GPT_LIVE_DECISIONS_API_KEY:'existing'};
  assert.equal(gptLiveFromEnv(scoped).video12,false);
  assert.equal(gptLiveFromEnv({...scoped,VOICE_GPT_LIVE_12_VIDEO_KEY_SOURCE:'decisions'}).videoApiKey,'existing');
  const keyed={...env,VOICE_GPT_LIVE_12_VIDEO_API_KEY:'demo'};
  assert.equal(gptLiveFromEnv(keyed).videoApiKey,'demo');
  for(const mode of ['0','1',undefined]){
    const cfg=gptLiveFromEnv({...keyed,VOICE_GPT_LIVE_12_VIDEO:mode});
    assert.equal(cfg.videoApiKey,undefined);
    assert.equal(cfg.video12,mode==='1');
  }
  assert.equal(gptLiveFromEnv({...keyed,VOICE_ENABLE_GPT_LIVE_12:'0',VOICE_ENABLE_GPT_LIVE_11:'1'}).videoApiKey,undefined);
});

const img=Buffer.from([255,216,255,10]);
function fixture(t,{deny=false}={}){
  const cleared=[],sent=[],received=[],events=[],mic=[],restored=[],calls=[],phone=[],returned=[];
  const socket=new EventEmitter();
  socket.send=s=>sent.push(JSON.parse(s));socket.readyState=1;socket.close=()=>{socket.readyState=3;socket.emit('close');};
  const msg=e=>socket.emit('message',Buffer.from(JSON.stringify(e)));
  const peer={offer:async()=>'offer',answer:async s=>{received.push(s);peer.connected=true;},sendAudio:b=>mic.push(b),
    frames:[],video:{send:async jpeg=>{peer.frames.push(jpeg);return true;},repeat:async()=>true},close(){this.closed=true;}};
  const bridge=new GptLiveBridge({onClearAudio:(reason,meta)=>cleared.push([reason,meta.retiredResponseId]),onTranscript:(r,s,final)=>{if(final)phone.push([r,s]);},onDiagnostic:e=>events.push(e.stage),tools:[]},
    {model:GPT_LIVE_12_MODEL,video:true,videoApiKey:'fixture',route:async()=>null});
  bridge.ready=true;
  bridge.peer={connected:true,sendAudio:p=>restored.push(p),close(){},stats:{}};
  bridge.socket={readyState:1,send:s=>returned.push(JSON.parse(s)),close(){}};
  bridge.remember('user','暗号是柠檬。');
  const leg=bridge.api=new ApiVideoLeg({
    key:'fixture',rate:24000,
    makePeer:()=>peer,fetchImpl:async(url,opts)=>{calls.push({url,opts});return {ok:!deny,status:403,json:async()=>({session:{id:'live_demo'},transport:{sdp:'answer'}})};},
    createWebSocket:async(url,opts)=>{calls.push({url,opts});return socket;},
    observe:text=>bridge.observeVideo(leg,text),diagnostic:e=>events.push(e.stage),release:r=>bridge.releaseVideo(leg,r)});
  t.after(()=>bridge.close());
  return {bridge,leg,msg,cleared,events,sent,calls,peer,mic,received,phone,restored,returned};
}

test('the subscription is the only microphone, voice and tool owner throughout video',async t=>{
  const f=fixture(t),b=f.bridge;
  const open=b.sendImage(img);
  await tick();
  assert.equal(await b.sendImage(img),false);
  b.sendAudio(Buffer.from('a'));
  assert.equal(Buffer.concat(f.restored).toString(),'a');
  f.msg({type:'session.started'});
  assert(await open);
  assert.deepEqual(f.peer.frames,[img],'the first frame is only encoded once');
  assert(await b.sendImage(img));
  assert.deepEqual(f.peer.frames,[img,img]);
  const [{url,opts},sideband]=f.calls;
  assert.equal(url,'https://api.openai.com/v1/live/sessions');
  assert.equal(sideband.url,'wss://api.openai.com/v1/live/sessions/live_demo/attach');
  assert.deepEqual(sideband.opts.headers,{Authorization:'Bearer fixture'});
  const {session,transport}=JSON.parse(opts.body);
  assert.deepEqual(transport,{type:'webrtc',sdp:'offer'});
  assert.equal(session.model,'gpt-live-1.2');
  assert.equal(session.input,undefined);
  assert.equal(session.delegation,undefined);
  assert.deepEqual(f.received,['answer']);
  b.sendAudio(Buffer.from('b'));
  assert(await b.repeatImage());
  f.msg({type:'session.input_transcript.delta',delta:'不能作为用户发言'});
  f.msg({type:'session.delegation.created',delegation:{id:'ignore',target:'client'}});
  f.msg({type:'session.output_transcript.delta',delta:'六二'});
  f.msg({type:'session.output_transcript.delta',delta:'五四'});
  f.leg.flush();
  assert.equal(b.delegations.size,0);
  assert.deepEqual(f.phone,[]);
  assert.equal(f.returned.length,1);
  assert.match(f.returned[0].content[0].text,/六二五四/);
  assert.equal(f.returned[0].channel,'commentary');
  b.receive({type:'turn.created',turn:{id:'codex-answer',role:'assistant'}});
  b.receive({type:'turn.done',turn:{id:'codex-answer',role:'assistant',transcript:'六二五四'}});
  f.msg({type:'session.output_transcript.delta',delta:'过时画面'});
  assert(b.cameraOff());
  f.msg({type:'session.output_transcript.delta',delta:'迟到'});
  f.leg.flush();
  b.sendAudio(Buffer.from('c'));
  assert.deepEqual(f.phone,[['assistant','六二五四']]);
  assert.equal(f.returned.length,2);
  assert.match(f.returned.at(-1).content[0].text,/摄像头已关闭/);
  assert.equal(f.sent.at(-1).type,'session.close');
  assert.equal(f.mic.length,0);
  assert.equal(Buffer.concat(f.restored).toString(),'abc');
  assert.equal(f.peer.closed,true);
  assert.equal(b.ready,true);
});

test('closing while attaching cancels the new session, never revives frames or loses the microphone',async t=>{
  const f=fixture(t),opening=f.bridge.sendImage(img);
  await tick();f.bridge.sendAudio(Buffer.from('a'));
  assert(f.bridge.cameraOff());f.msg({type:'session.started'});
  assert.equal(await opening,false);
  assert.equal(f.calls[0].opts.signal.aborted,true);
  assert.equal(f.mic.length,0);assert.equal(f.restored.length,1);
  assert.equal(f.sent.at(-1).type,'session.close');
});

test('API refusal leaves subscription connected and never bills retries on the next frame',async t=>{
  const f=fixture(t,{deny:true});
  assert.equal(await f.bridge.sendImage(img),false);
  assert.equal(await f.bridge.sendImage(img),false);
  assert.equal(f.calls.length,1);assert.equal(f.bridge.ready,true);
  assert.equal(f.peer.closed,true);assert(f.events.includes('video-api-failed'));
});

test('a caller can finish the same utterance through camera startup and close',async t=>{
  const f=fixture(t),b=f.bridge;
  b.receive({type:'turn.created',turn:{id:'last',role:'user'}});
  b.receive({type:'turn.delta',turn_id:'last',delta:'暗号是'});
  const turn=b.userTurn;
  const opening=b.sendImage(img);
  await tick();
  for(let i=0;i<160;i++)b.sendAudio(Buffer.alloc(960));
  assert.equal(f.restored.length,160);
  f.msg({type:'session.started'});assert(await opening);
  assert.equal(b.userTurn,turn);assert.equal(b.userSpeaking,true);
  b.receive({type:'turn.delta',turn_id:'last',delta:'西瓜'});
  assert.equal(b.userText,'暗号是西瓜');
  b.receive({type:'turn.done',turn:{id:'last',role:'user',transcript:'暗号是西瓜'}});
  assert.equal(f.sent.length,1);assert.match(f.sent[0].content,/暗号是西瓜/);
  assert.equal(f.sent[0].type,'session.thinking.append');
  assert(b.cameraOff());
  assert.deepEqual(f.phone,[['user','暗号是西瓜']]);
  assert.equal(f.mic.length,0);
});

test('opening video over a long answer keeps the same reply interruptible, with no queued readback',async t=>{
  const f=fixture(t),b=f.bridge;
  b.receive({type:'turn.created',turn:{id:'long',role:'assistant'}});
  const opening=b.sendImage(img);
  await tick();f.msg({type:'session.started'});assert(await opening);
  assert(b.replyOpen());assert.equal(f.cleared.length,0);
  b.sendAudio(Buffer.from('interrupt'));
  b.receive({type:'turn.created',turn:{id:'next',role:'user'}});
  assert.deepEqual(f.cleared,[['barge-in','long']]);assert(b.muted);
  f.msg({type:'session.output_transcript.delta',delta:'蓝底3078'});
  f.leg.flush();
  assert(b.muted);assert(f.returned.every(e=>e.channel==='commentary'));
  assert.equal(Buffer.concat(f.restored).toString(),'interrupt');
  b.receive({type:'turn.created',turn:{id:'answer',role:'assistant'}});
  assert(!b.muted);
});

test('API disconnect and inactivity both release video and keep the same subscription',async t=>{
  for(const reason of ['failed','idle']){
    const f=fixture(t),b=f.bridge,opening=b.sendImage(img);
    await tick();f.msg({type:'session.started'});assert(await opening);
    if(reason==='failed')f.msg({type:'error'});else f.leg.release('idle');
    assert(f.events.includes('video-api-'+reason));
    assert.equal(b.api,null);assert.equal(b.ready,true);
    assert.equal(f.peer.closed,true);
    assert.equal(await b.repeatImage(),false);
    b.sendAudio(Buffer.from('mic'));assert.equal(f.restored.length,1);
  }
});
