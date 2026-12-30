import assert from 'node:assert/strict';
import test from 'node:test';
import {createResidual} from './residual-echo.mjs';
import {MicResampler} from './mic-resampler.mjs';

function voice(seed) {
  let y=0;
  return ()=> {
    seed=(Math.imul(1664525,seed)+1013904223)>>>0;
    y=.82*y+.12*(seed/2147483648-1);
    return y;
  };
}

for(const hz of [16000,24000,44100,48000]) {
  test('delayed render is removed while the same packet carries a distinct voice at '+hz,()=>{
    const filter=createResidual(),far=voice(11),near=voice(7);
    const lag=hz*6/50;
    const track=Float32Array.from({length:hz*4},far);
    const ref=track.slice(),target=new Int16Array(480);
    let index=0,raw=0,clean=0,power=0,error=0;
    const rate=new MicResampler(hz,v=>{target[index++]=Math.round(v*32768);});
    const mic=new MicResampler(hz,v=>{samples[pos++]=Math.round(v*32768);});
    let samples,pos;
    for(let n=0;n<200;n++) {
      const start=n*(hz/50);
      const out=track.subarray(start,start+hz/50);
      const talk=n>=130;
      const caller=Float32Array.from(out,()=>talk?.075*near():0);
      const input=Float32Array.from(caller,(v,i)=>v+.155*(track[start+i-lag]??0));
      index=pos=0;
      samples=new Int16Array(480);
      rate.process(caller);
      mic.process(input);
      if(n%3)filter.render(out,hz);
      if(n>=40&&!talk)for(const s of samples)raw+=s*s;
      filter.capture(samples);
      if(!(n%3))filter.render(out,hz);
      assert.equal(pos,480);
      if(n>=40&&!talk)for(const s of samples)clean+=s*s;
      if(talk)for(let i=0;i<480;i++){
        power+=target[i]**2;error+=(samples[i]-target[i])**2;
      }
    }
    assert.deepEqual(track,ref);
    assert(clean<raw/100,'echo dB '+10*Math.log10(clean/raw));
    assert(error<power*.04,'foreground error '+error/power);
  });
}
test('no match, narrow tone, silence, invalid rates and resets pass the mic unchanged',()=>{
  const r=createResidual(),far=voice(14),near=voice(93);
  for(const mode of ['unrelated','tone','silent','reset','invalid']) {
    r.reset();
    for(let n=0;n<125;n++) {
      const ref=Float32Array.from({length:480},(_,i)=>mode==='tone'?.1*Math.cos(i*Math.PI/60):far());
      const s=Int16Array.from(ref,v=>mode==='unrelated'?near()*600:mode==='silent'?0:v*3500);
      const before=s.slice();
      r.render(ref,mode==='invalid'?0:24000);
      if(mode==='reset')r.reset();
      r.capture(s);
      assert.deepEqual(s,before,mode+' '+n);
    }
  }
});
test('a confirmed copy cannot inject sound into a muted microphone or ride on a new device',()=>{
  const r=createResidual(),far=voice(93);
  let prior=new Float32Array(480),changes=0;
  for(let n=0;n<80;n++){
    const x=Float32Array.from({length:480},far);
    r.render(x,24000);
    if(r.capture(Int16Array.from(prior,v=>v*5000)))changes++;
    prior=x;
  }
  assert(changes>30);
  const silent=new Int16Array(480);
  r.render(Float32Array.from({length:480},far),24000);
  r.capture(silent);
  assert(!silent.some(Boolean));
  r.render(Float32Array.from({length:960},far),48000);
  const input=Int16Array.from(prior,v=>v*5000);
  assert(!r.capture(input));
});
