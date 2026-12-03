import assert from 'node:assert/strict';
import test from 'node:test';
import jpeg from 'jpeg-js';
import {createCameraWatcher} from './camera-observation.mjs';
import {mirrorCameraJpeg} from './camera-mirror.mjs';

function picture(x,background=20){
  const width=64,height=48,data=Buffer.alloc(width*height*4,background);
  for(let i=0;i<data.length;i+=4){
    if((i/4)%width>=x&&(i/4)%width<x+12)data.fill(240,i,i+3);
    data[i+3]=255;
  }
  return jpeg.encode({data,width,height},95).data;
}
test('observation waits for stability, limits inference, ignores the same scene and stops on a new topic',async()=>{
  let time=0,timer=null,looks=0;
  const spoken=[];
  const watcher=createCameraWatcher({now:()=>time,schedule:(run,ms)=>{timer={run,at:time+ms};return timer;},cancel:id=>{if(id===timer)timer=null;},
    observer:{look:async()=>({value:{report:true,key:String(++looks),say:'synthetic observation'},receipt:{}}),intent:async()=>({value:{action:'stop',stopQuote:'check another topic'},receipt:{}})},
    speak:text=>spoken.push(text),canSpeak:()=>true,audit:()=>{}});
  watcher.frame(picture(1),{sequence:1});
  assert.equal(timer,null);
  watcher.arm('Watch a moving block','en',picture(28));
  watcher.frame(picture(1),{sequence:1});
  assert.equal(timer.at,400);
  time=400;await timer.run();
  watcher.frame(picture(1),{sequence:2});
  assert.equal(spoken.length,1);
  watcher.frame(picture(45),{sequence:3});
  assert.equal(timer.at,1900);
  watcher.speech();await watcher.utterance('Please check another topic.');
  assert.equal(timer,null);
  assert.equal(watcher.active,false);
});
test('a new task requires the judgement to cite the actual caller instructions',async()=>{
  const value={action:'start',task:'Report movement of the blue block',language:'en',
    watchQuote:'whenever the blue block moves',reportQuote:'tell me its new position'};
  const watcher=createCameraWatcher({observer:{intent:async()=>({value,receipt:{}})},audit:()=>{}});
  await watcher.utterance('I am trying out the camera. Tell me how the app works.',()=>picture(28));
  assert.equal(watcher.active,false);
  await watcher.utterance('Whenever the blue block moves, tell me its new position.',()=>picture(28));
  assert.equal(watcher.active,true);
});
test('an ungrounded stop cannot discard an active observation between transcript fragments',async()=>{
  let value={action:'stop',stopQuote:'a different subject'};
  const watcher=createCameraWatcher({observer:{intent:async()=>({value,receipt:{}})},audit:()=>{}});
  watcher.arm('Report a change in the blue block','en',picture(28));
  await watcher.utterance('When the position changes, only that new part.');
  assert.equal(watcher.active,true);
  value={action:'stop',stopQuote:'let’s plan the picnic'};
  await watcher.utterance('Okay, let’s plan the picnic.');
  assert.equal(watcher.active,false);
});
test('the tool’s mirrored JPEG swaps sides without modifying the camera JPEG',()=>{
  const original=picture(1),decoded=jpeg.decode(original),flipped=jpeg.decode(mirrorCameraJpeg(original));
  const sample=(image,x)=>image.data[(24*64+x)*4];
  assert(sample(decoded,5)>180 && sample(decoded,58)<80);
  assert(sample(flipped,58)>180 && sample(flipped,5)<80);
});
