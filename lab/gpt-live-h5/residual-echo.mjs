import {MicResampler} from './mic-resampler.mjs';

// A second pass after the browser's echo canceller, only on the Ultra
// speakerphone path. A correlated syllable is not a reason to mute a mic.
// Look for the *waveform* we just played with a unique delay and gain.
// Work entirely on the current packet. No lookahead, audio queue or VAD.
const FRAME=480;               // 20 ms at the uplink's 24 kHz
const WINDOW=6*FRAME;          // corroborate across three 40 ms intervals
const HISTORY=WINDOW+22*FRAME; // allow a delayed acoustic path
const STEP=8;                  // coarse search at 3 kHz

function dot(a,b,start) {
  let v=0;
  for(let i=0;i<a.length;i++)v+=a[i]*b[start+i];
  return v;
}
function fold(src,dest) {
  for(let j=0,i=0;i<dest.length;i++){
    let s=0;
    for(let k=0;k<STEP;k++)s+=src[j++];
    dest[i]=s;
  }
}

function match(mic,ref,near,far,scores,offset) {
  fold(mic,near);
  const n=near.length;
  const power=dot(near,near,0);
  if(power<n*STEP*STEP*4*4)return;
  fold(ref,far);
  let best=0,index=0,energy=0;
  for(let i=0;i<n;i++)energy+=far[i]**2;
  for(let i=0;i<scores.length;i++){
    if(i)energy+=far[i+n-1]**2-far[i-1]**2;
    const score=energy<n*STEP*STEP*60*60?0:dot(near,far,i)**2/energy/power;
    scores[i]=score;
    if(score>best){best=score;index=i;}
  }
  if(best<.45)return;
  // A tone, for example, also matches at other, unrelated delays.
  for(let i=0;i<scores.length;i++)
    if(Math.abs(i-index)>4 && scores[i]>best*.92)return;

  let peak=0,at=0,scale=0;
  for(let i=index*STEP-STEP;i<=index*STEP+STEP;i++){
    if(i<2||i+WINDOW+2>ref.length)continue;
    let xx=0,xy=0;
    for(let t=0;t<WINDOW;t++){
      const e=ref[i+t];xx+=e*e;xy+=e*mic[t];
    }
    const score=xy*xy/xx;
    if(score>peak){peak=score;at=i;scale=xy/xx;}
  }
  if(!(Math.abs(scale)>.003 && Math.abs(scale)<1.4))return;
  // Fit a fractional sample shift to the residual. Limit it to one sample.
  let dd=0,dy=0;
  for(let t=0;t<WINDOW;t++){
    const d=ref[at+t+1]-ref[at+t-1];
    dd+=d*d;dy+=d*(mic[t]-ref[at+t]*scale);
  }
  const limit=Math.abs(scale)/2;
  const slope=dd>0?Math.max(-limit,Math.min(limit,dy/dd)):0;
  let strong=0;
  for(let k=0;k<3;k++){
    let power=0,err=0;
    for(let i=k*WINDOW/3;i<(k+1)*WINDOW/3;i++){
      const y=mic[i];power+=y*y;
      err+=(y-ref[at+i]*scale-(ref[at+i+1]-ref[at+i-1])*slope)**2;
    }
    if(power>WINDOW/3*25 && err<power*.42)strong++;
  }
  if(strong<2)return;
  return {delay:ref.length-at-WINDOW-offset,scale,slope};
}

export function createResidual() {
  const ref=new Float32Array(HISTORY),mic=new Float32Array(WINDOW);
  const near=new Float32Array(WINDOW/STEP),far=new Float32Array(HISTORY/STEP);
  const scores=new Float32Array(far.length-near.length+1);
  const prediction=new Float32Array(FRAME);
  let converter,at,sum,offset,check,lock,ttl,active;
  function write(value){ref[at++]=value*32768;sum+=value*value;}
  function reset(){
    converter=lock=undefined;
    ref.fill(0);mic.fill(0);
    offset=active=ttl=0;check=6;
  }
  reset();
  return {
    reset,
    render(frame,hz){
      if(!(hz>=8000 && hz<=192000 && frame.length===hz/50))return reset();
      if(converter && converter.sampleRate!==hz)reset();
      converter??=new MicResampler(hz,write);
      // Speaker and mic ports can deliver callbacks in either order.
      // Count samples on each clock, never align by message arrival time.
      ref.copyWithin(0,FRAME);
      offset+=FRAME;
      at=ref.length-FRAME;sum=0;
      converter.process(frame);
      if(sum>.00002*FRAME)active=26;
      else active--;
    },
    capture(samples){
      if(samples.length!==FRAME)return reset();
      offset-=FRAME;
      mic.copyWithin(0,FRAME);mic.set(samples,WINDOW-FRAME);
      if(active<=0){lock=undefined;return;}
      if(--check===0){
        const next=match(mic,ref,near,far,scores,offset);
        if(next){lock=next;ttl=45;}
        check=5;
      }
      if(!lock||--ttl<0)return;
      const start=ref.length-FRAME-lock.delay-offset;
      if(start<1||start+FRAME>=ref.length)return;
      let xx=0,xy=0,yy=0;
      for(let i=0;i<FRAME;i++){
        const e=prediction[i]=ref[start+i]*lock.scale+(ref[start+i+1]-ref[start+i-1])*lock.slope;
        xx+=e*e;xy+=e*samples[i];yy+=samples[i]*samples[i];
      }
      // Recheck every packet. Subtract only when it reduces energy.
      // Freeze the gain during double talk. A mute or an uncorrelated
      // foreground packet passes untouched even after a strong match.
      if(xx<FRAME*4 || xy<.55*xx || xy*xy<.04*xx*yy)return;
      const adjust=xy*xy>xx*yy*.96 ? Math.max(.75,Math.min(1.25,xy/xx)) : 1;
      for(let i=0;i<FRAME;i++)
        samples[i]=Math.max(-32768,Math.min(32767,Math.round(samples[i]-prediction[i]*adjust)));
      return true;
    },
  };
}
