import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import * as werift from 'werift';
import {encodeLiveFrame,GptLiveVideo,VIDEO_PT} from './gpt-live-video.mjs';
import {GptLivePeer} from './gpt-live-peer.mjs';

const jpeg=Buffer.from([255,216,255,217]);
const key=Buffer.concat([Buffer.from([0,0,0,1,0x65]),Buffer.alloc(3200,9)]);

test('only the video profile offers a send-only H.264 track beside Opus; inactive video keeps audio',async t=>{
  for(const video of [false,true]){
    const states=[],directions=[];
    class Peer{
      constructor(config){
        this.onTrack=this.connectionStateChange={subscribe(){}};
        assert.equal(config.codecs.audio[0].mimeType.toLowerCase(),'audio/opus');
        assert.deepEqual(config.codecs.video.map(c=>c.mimeType),video?['video/H264']:[]);
      }
      addTransceiver(kind,{direction}){directions.push([kind,direction]);return {receiver:{},sender:{},currentDirection:'inactive'};}
      async setRemoteDescription(){}
      async close(){}
    }
    const peer=new GptLivePeer({werift:{...werift,RTCPeerConnection:Peer},OpusScript:class{static Application={VOIP:1};delete(){}},video,onVideoState:s=>states.push(s)});
    t.after(()=>peer.close());
    assert.deepEqual(directions,video?[['audio','sendrecv'],['video','sendonly']]:[['audio','sendrecv']]);
    await peer.answer('answer');assert.equal(peer.video,undefined);assert.equal(peer.closed,false);
    assert.deepEqual(states,video?['rejected']:[]);
  }
});

test('video has its own 90 kHz clock, RTP continuity, bounded packets and no frames until consent',async t=>{
  let at=1000;
  const sent=[],states=[];
  const video=new GptLiveVideo({werift,now:()=>at,sender:{sendRtp:p=>sent.push(p)},onState:s=>states.push(s),encode:async()=>key});
  t.after(()=>video.close());
  assert.equal(await video.repeat(),false);assert.equal(sent.length,0);
  assert.equal(await video.send(jpeg),true);
  const n=sent.length;assert(n>1);
  assert(sent.every(p=>p.payload.length<=1100&&p.header.payloadType===VIDEO_PT));
  assert(sent.at(-1).header.marker);assert(sent.slice(0,-1).every(p=>!p.header.marker));
  at+=1200;assert(await video.repeat());
  assert.equal((sent[n].header.timestamp-sent[0].header.timestamp)>>>0,108000);
  video.stop();assert.equal(await video.repeat(),false);assert.equal(sent.length,2*n);
  at+=1000;assert(await video.send(jpeg));video.stop();
  at+=1000;assert(await video.send(jpeg,{still:true}));assert.equal(await video.repeat(),false);
  assert.deepEqual(states,['sharing','off','sharing','off','photo']);
  for(let i=1;i<sent.length;i++)assert.equal(sent[i].header.sequenceNumber,(sent[i-1].header.sequenceNumber+1)&65535);
  video.close();assert.equal(await video.send(jpeg),false);
});

test('camera off and hangup cancel a pending conversion, reject overlap and discard late results',async()=>{
  const sent=[];let finish,aborted;
  const v=new GptLiveVideo({werift,sender:{sendRtp:p=>sent.push(p)},encode:(_,signal)=>new Promise(r=>{finish=r;aborted=signal})});
  assert.equal(await v.send(Buffer.alloc(10)),false);
  assert.equal(await v.send(Buffer.alloc(1024*1024+1,255)),false);
  for(const op of ['stop','close']){
    const pending=v.send(jpeg);
    assert.equal(await v.send(jpeg),false);
    v[op]();assert(aborted.aborted);
    finish(key);assert.equal(await pending,false);assert.equal(sent.length,0);
  }
});

test('camera JPEG becomes a decodable baseline H.264 keyframe without stretching',async t=>{
  const ffmpeg=(args,input)=>spawnSync('ffmpeg',['-loglevel','error',...args],{input});
  const available=ffmpeg(['-encoders']);
  if(!available.stdout?.includes('libx264 '))return t.skip('ffmpeg with libx264 not installed');
  const pic=ffmpeg(['-f','lavfi','-i','color=c=yellow:s=960x1280','-frames:v','1','-f','mjpeg','pipe:1']);
  assert.equal(pic.status,0);
  const encoded=await encodeLiveFrame(pic.stdout);
  const decoded=ffmpeg(['-f','h264','-i','pipe:0','-frames:v','1','-pix_fmt','gray','-f','rawvideo','pipe:1'],encoded);
  assert.equal(decoded.status,0);assert.equal(decoded.stdout.length,720*960);
  await assert.rejects(encodeLiveFrame(jpeg),/编码/u);
});
