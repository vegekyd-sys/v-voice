import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deliverCameraFrame,createLiveFrames,liveFrameUse,liveFramePolicy,namesLiveFrame,withLiveFrameLink,namesSelfImage,withSelfImageLink,liveFrameContext,LIVE_FRAME_MAX_AGE_MS,LIVE_FRAME_STALE_MS} from './live-frame.mjs';
import {MODEL_TRAITS,modelTraits} from './capabilities.mjs';
import {validateTool} from './tools.mjs';

test('a call keeps only its newest picture, for a few minutes, until it is cleared',()=>{
  let clock=1000;
  const frames=createLiveFrames({now:()=>clock});
  const first=Buffer.from([255,216,1]),second=Buffer.from([255,216,2]);
  assert.equal(frames.put('call',first),true);
  clock+=500;assert.equal(frames.put('call',second,{still:true}),true);
  const latest=frames.latest('call');
  assert.deepEqual(latest.bytes,second);assert.equal(latest.still,true);assert.equal(latest.ageMs,0);
  assert.equal(frames.size,1);
  clock+=LIVE_FRAME_MAX_AGE_MS+1;
  assert.equal(frames.latest('call'),null,'a chosen photo, too old to be what they show now');
  frames.put('call',first);clock+=LIVE_FRAME_STALE_MS-1;assert(frames.latest('call'),'a live camera between frames');
  clock+=2;assert.equal(frames.latest('call'),null,'a live camera that stopped sending');
  // What it last showed is kept a few minutes more, marked as no longer what the camera shows.
  const shown=frames.recent('call');assert.deepEqual(shown.bytes,first);assert.equal(shown.lapsed,true);
  clock+=LIVE_FRAME_MAX_AGE_MS;assert.equal(frames.recent('call'),null);
  assert.equal(frames.has('call'),false);
  frames.put('call',first);frames.clear('call');assert.equal(frames.latest('call'),null);
  assert.equal(frames.put('call',Buffer.alloc(0)),false);
  assert.equal(frames.put('call',Buffer.alloc(1024*1024+1)),false);
});

test('a still picture\'s sharp frame stays current while the camera says nothing has changed; a live frame does not',()=>{
  let clock=1000;
  const frames=createLiveFrames({now:()=>clock});
  const live=Buffer.from([255,216,1]),sharp=Buffer.from([255,216,2]);
  frames.put('call',live);clock+=1000;
  assert.equal(frames.touch('call'),false,'a live frame is replaced by the next one, not kept');
  frames.put('call',sharp,{sharp:true});
  for(let i=0;i<4;i++){clock+=LIVE_FRAME_STALE_MS-1000;assert.equal(frames.touch('call'),true);}
  const kept=frames.latest('call');
  assert.deepEqual(kept.bytes,sharp);assert.equal(kept.sharp,true);assert.equal(kept.ageMs,0,'it is what the camera shows now');
  clock+=LIVE_FRAME_STALE_MS+1;
  assert.equal(frames.touch('call'),false,'a camera silent longer than that is off');
  assert.equal(frames.touch('none'),false);
});

test('who may hand the picture on follows the model trait and the call identity, not the model name',()=>{
  const eyes={...modelTraits('a-model-not-yet-written'),directVision:true};
  assert.equal(Object.hasOwn(MODEL_TRAITS,'a-model-not-yet-written'),false);
  // The owner and a confirmed Feishu caller alike: whatever media runner and V task the call has.
  const owner={traits:eyes,lend:true,visualTool:true,delegate:true};
  assert.deepEqual(liveFrameUse(owner),{create:true,delegate:true});
  assert.deepEqual(liveFrameUse({...owner,visualTool:false}),{create:false,delegate:true},'no media runner on this call');
  for(const denied of [{unidentified:true},{publicVoice:true},{lend:false},{traits:modelTraits('seeduplex')},{traits:modelTraits('grok')},{visualTool:false,delegate:false}])
    assert.equal(liveFrameUse({...owner,...denied}),null,JSON.stringify(denied));
  assert.deepEqual(liveFrameUse({...owner,traits:modelTraits('seedrealtime')}),{create:true,delegate:true});
  assert.equal(liveFramePolicy(null),'');
  assert.doesNotMatch(liveFramePolicy({create:false,delegate:true}),/images 写 camera/u);
  assert.doesNotMatch(liveFramePolicy({create:true,delegate:false}),/use_camera_frame/u);
});

test('the picture is named in a creation command by its name, and only there replaced by its address',()=>{
  const command="makaron edit --image-model x --image 'camera' --ref v --ref \"画面\" '我和你'";
  assert.equal(namesLiveFrame(command),true);
  assert.equal(namesLiveFrame("makaron edit --image a1 'camera 在桌上'"),false,'the word in a prompt is not the picture');
  assert.equal(withLiveFrameLink(command,'https://lent.test/f.jpg'),"makaron edit --image-model x --image 'https://lent.test/f.jpg' --ref v --ref 'https://lent.test/f.jpg' '我和你'");
  assert.equal(namesSelfImage(command),true);assert.equal(namesSelfImage("makaron edit --image a1 'v 字形'"),false);
  assert.equal(withSelfImageLink(command,'https://lent.test/v.jpg'),"makaron edit --image-model x --image 'camera' --ref 'https://lent.test/v.jpg' --ref \"画面\" '我和你'");
  const line=liveFrameContext({url:'https://lent.test/f.jpg',ageMs:4200,until:10*60000,now:()=>0});
  assert.match(line,/4 秒前[^]*10 分钟内有效[^]*https:\/\/lent\.test\/f\.jpg/u);
});

test('a task asks for the picture with a flag; other tools do not take it',()=>{
  assert.doesNotThrow(()=>validateTool('delegate_to_v',{question:'这是什么',use_camera_frame:true}));
  assert.doesNotThrow(()=>validateTool('delegate_to_v',{question:'从这里打车',use_current_location:true,use_camera_frame:false}));
  assert.doesNotThrow(()=>validateTool('openclaw_agent_control',{mode:'followup',text:'补上画面',use_camera_frame:true}));
  assert.throws(()=>validateTool('web_search',{query:'x',use_camera_frame:true}),/未知工具参数/u);
  assert.throws(()=>validateTool('delegate_to_v',{question:'x',use_camera_frame:'yes'}),/无效布尔参数/u);
  // A yes written as text, as SeedRealtime sends it, is the same yes (for every model, like a number as text).
  assert.equal(validateTool('delegate_to_v',{question:'x',use_camera_frame:'True'}).use_camera_frame,true);
  assert.equal(validateTool('delegate_to_v',{question:'x',use_camera_frame:'false'}).use_camera_frame,false);
});

test('all camera models preserve a full detail frame for creation across thumbnail heartbeats',async()=>{
  const models=Object.entries(MODEL_TRAITS).filter(([,traits])=>traits.directVision||traits.videoInput);
  assert(models.length>=4);
  for(const [id,traits] of models){
    const frames=createLiveFrames(),picture=Buffer.from([255,216,255,10]),thumb=Buffer.from([255,216,255,11]);
    const bridge={sendImage:()=>true,repeatImage:()=>true},state={};
    const call={id,bridge,state,traits,frames,keepFrame:true,micLateMs:300,audit:()=>{}};
    assert(await deliverCameraFrame(call,picture,{kind:'detail'}),id);
    assert(await deliverCameraFrame(call,thumb,{kind:'same'}),id);
    assert.equal(frames.latest(id).bytes,picture,id);
    assert(await deliverCameraFrame({...call,keepFrame:false,id:'guest'},picture,{still:true}));
    assert.equal(frames.latest('guest'),null,id);
  }
});
