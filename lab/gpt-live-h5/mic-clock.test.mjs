import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {build} from 'esbuild';
import {relayWorkletSource} from './relay-audio.mjs';
import {Pcm24To16Resampler} from '../realtime-direct-tools/pcm-input.mjs';

function capture(hz,x,parts=[128],source=relayWorkletSource()) {
  let Mic;
  vm.runInNewContext(source,{sampleRate:hz, currentTime:0, AudioWorkletProcessor:class {
    constructor(){this.port={};}
  },registerProcessor(name,Type){if(name==='v-direct-mic') Mic=Type;}});
  const mic=new Mic(), packets=[];
  mic.port.postMessage=b=>{
    const frame=Buffer.from(b);
    assert.equal(frame.byteLength,960);
    packets.push(frame);
  };
  for(let i=0,j=0;i<x.length;j++){
    const part=x.subarray(i,i+parts[j%parts.length]);
    assert.equal(mic.process([[part]]),true);
    i+=part.length;
  }
  return Buffer.concat(packets);
}

const tone=(rate,hz,seconds=1)=>Float32Array.from({length:rate*seconds},(_,i)=>.6*Math.sin(2*Math.PI*hz*i/rate));
function peak(buf,frequency,rate){
  const y=new Int16Array(buf.buffer,buf.byteOffset,buf.length/2);
  let x=0,z=0;
  for(let i=0;i<y.length;i++){
    const a=i*2*Math.PI*frequency/rate;
    x+=y[i]*Math.sin(a);
    z+=y[i]*Math.cos(a);
  }
  return 2*Math.hypot(x,z)/y.length/32768;
}

test('16 kHz calls keep wall time and pitch through the 24 kHz mic and Ultra input',()=>{
  const samples=capture(16000,tone(16000,440,3));
  assert.equal(samples.length/960,150);
  assert(peak(samples,440,24000)>.58);
  assert(peak(samples,660,24000)<.002);
  const wire=new Pcm24To16Resampler();
  const x=wire.push(samples);
  assert.equal(x.length,3*16000*2);
  assert(peak(x,440,16000)>.58);
});

test('one second is fifty complete packets at both low and high context rates',()=>{
  for(const hz of [8000,11025,12000,16000,22050,24000,32000,44100,48000,96000]){
    const wave=tone(hz,856);
    const a=capture(hz,wave);
    assert.equal(a.length,48000,String(hz));
    assert.deepEqual(a,capture(hz,wave,[17,420,97,1,768,122,87]));
  }
});

test('resampling suppresses high-frequency images and preserves the original signal',()=>{
  const x=capture(16000,tone(16000,5000));
  assert(peak(x,5000,24000)>.55);
  assert(peak(x,11000,24000)<.01);
  const loud=capture(8000,new Float32Array(8000).fill(-1.2));
  assert(new Int16Array(loud.buffer,loud.byteOffset,loud.length/2).every(n=>n===-32768));
});

test('capture at and above wire rate is bit identical to the existing averaging phase',()=>{
  for(const hz of [24000,32000,44100,48000,96000]){
    const source=tone(hz,2153);
    const pcm=[];
    let phase=0,sum=0,n=0;
    for(const sample of source){
      sum+=sample;n++;phase+=24000;
      if(phase<hz) continue;
      phase-=hz;
      const v=sum/n;
      pcm.push(Math.round(v*(v<0?32768:32767)));
      sum=n=0;
    }
    assert.deepEqual(capture(hz,source),Buffer.from(new Int16Array(pcm).buffer));
  }
});

test('the minified worklet keeps the exact 16 kHz packet cadence on a phone',async()=>{
  const {outputFiles}=await build({entryPoints:[new URL('./relay-audio.mjs',import.meta.url).pathname],
    bundle:true,format:'esm',platform:'browser',target:['safari15','chrome100'],minify:true,write:false});
  const mod=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'));
  const x=capture(16000,tone(16000,220),[128],mod.relayWorkletSource());
  assert.equal(x.length/960,50);
  assert(peak(x,220,24000)>.59);
});
