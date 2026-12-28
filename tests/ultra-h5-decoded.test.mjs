import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {Pcm24To16Resampler} from '../lab/realtime-direct-tools/pcm-input.mjs';
import {installAudioTap} from '../scripts/candidate/ultra-h5-tap.mjs';
import {decodedEvidence} from '../scripts/candidate/ultra-h5-evidence.mjs';

function tap(decodedMic, micLeadMs) {
  let t=0, receive;
  const sent=[];
  const ctx={
    navigator:{mediaDevices:{}},performance:{timeOrigin:0,now:()=>t},
    location:new URL('http://localhost/'), URL, atob, ArrayBuffer, Int16Array, setTimeout, clearTimeout,
    AudioContext:class {
      resume() {}
      createMediaStreamDestination() {return {stream:{}};}
      createBuffer(_,n) {return {getChannelData:()=>new Float32Array(n)};}
      createBufferSource() {return {connect(){},start(){}};}
    },
    AudioWorkletNode:class {},
    WebSocket:class {
      addEventListener(name,fn) {if (name==='message') receive=fn;}
      send(data) {sent.push(data);}
    },
  };
  ctx.window=ctx;
  runInNewContext('('+installAudioTap.toString()+')('+JSON.stringify({decodedMic,micLeadMs})+')',ctx);
  const socket=new ctx.WebSocket('ws://localhost/');
  let raw=false;
  receive({data:JSON.stringify({type:'input.codec.ready',codec:'opus24-v1'}),stopImmediatePropagation(){raw=true;}});
  return {sent,raw,socket,open:()=>ctx.navigator.mediaDevices.getUserMedia(),replay:ctx.replay,set:t0=>{t=t0;}};
}

test('the original H5 path is transparent and the diagnostic leg preserves each signed sample',async()=>{
  const regular=tap(false), control='{"type":"input.opus","audio":"fixture"}';
  assert.equal(regular.raw,false);
  regular.socket.send(control);
  const frame=new ArrayBuffer(960);
  regular.socket.send(frame);
  assert.equal(regular.sent[0],control);
  assert.equal(regular.sent[1],frame);
  const q=tap(true);
  await q.open();
  assert.equal(q.raw,true);
  const pcm=Buffer.alloc(80*32);
  for(let i=0;i<pcm.length;i+=2) pcm.writeInt16LE(((i*3447)&65535)-32768,i);
  pcm.writeInt16LE(32767,2);
  const epoch=q.replay.feed(pcm.toString('base64'));
  q.socket.send(new ArrayBuffer(960));
  for(const [at,ms] of [[20,20],[60,40],[120,60]]) {
    q.set(epoch+at);
    q.socket.send(new ArrayBuffer(ms*48));
  }
  const resampler=new Pcm24To16Resampler();
  const received=Buffer.concat(q.sent.map(x=>resampler.push(Buffer.from(x))));
  assert.deepEqual(received,Buffer.concat([Buffer.alloc(640),pcm,Buffer.alloc(40*32)]));
  assert.throws(()=>q.socket.send(new ArrayBuffer(10)));
  assert.throws(()=>q.replay.feed(pcm.toString('base64')));
});

test('a pre-roll pins the same ASR frame even after different greeting lengths',async()=>{
  const mic=Buffer.alloc(640,7);
  for (const greeting of [2,9,10]) {
    const q=tap(true,300);
    await q.open();
    const send=i=>{q.set(i*20); q.socket.send(new ArrayBuffer(960));};
    for (let i=1;i<=greeting;i++) send(i);
    const feed=()=>q.replay.feed(mic.toString('base64'));
    if (greeting===10) {assert.throws(feed,/pre-roll/);continue;}
    const start=feed();
    for (let i=greeting+1;i<=16;i++) send(i);
    assert.equal(await start,300);
    const resampler=new Pcm24To16Resampler();
    const received=Buffer.concat(q.sent.map(x=>resampler.push(Buffer.from(x))));
    assert.deepEqual(received,Buffer.concat([Buffer.alloc(300*32),mic]));
    assert.throws(()=>q.socket.send(new ArrayBuffer(1920)),/duration/);
  }
});

test('complete microphone contents and packet pacing are independent requirements',()=>{
  const src=Buffer.from([0,128,255,127,2,1,1,2]);
  const pad=Buffer.alloc(20);
  const wire={events:[{type:'mic-pcm'}],pcm:{sent:4,packets:1,gaps:0,start:5,finish:10}};
  const check=(bytes,delta={})=>decodedEvidence(src,bytes,{...wire,pcm:{...wire.pcm,...delta}});
  const good=check(Buffer.concat([pad,src,pad]));
  assert(good.matched && good.paced);
  assert.equal(good.offsetMs,20/32);
  for (const bad of [src.subarray(2),Buffer.concat([src,src]),Buffer.concat([Buffer.of(0),src]),
      Buffer.concat([src,Buffer.of(2,0)]),Buffer.from(src).fill(0,1,2)])
    assert(!check(bad).matched);
  for(const bad of [{start:200},{finish:501},{gaps:1},{sent:3},{packets:0}]) assert(!check(src,bad).paced);
  assert(!decodedEvidence(src,src,{...wire,events:[{type:'input.codec.ready'}]}).paced);
});
