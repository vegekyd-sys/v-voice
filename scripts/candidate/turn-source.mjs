// On the capture host only. Associate one generated answer, never an
// entire VREC, with a mic annotation. An on-device recording would be
// stronger evidence. v24 is pre-pacing synthesis, not a DAC capture.
import {streamTake} from '../../lab/realtime-direct-tools/ultra-replay.mjs';
import {compareRenderedPrefix} from './turn-reference.mjs';

function requireEvidence(ok) {
  if(!ok)throw Error('Incomplete or ambiguous generated answer');
}

export async function recordedOpening({take,events,epochMs,reference,tailMs=0}) {
  const {markerRelayMs:marker,onsetFromMarkerMs:cue}=reference;
  requireEvidence([epochMs,marker].every(x=>Number.isSafeInteger(x) && x>=0) &&
    Number.isSafeInteger(cue*16) && cue>=1000 && cue<=90000 &&
    Number.isFinite(tailMs) && tailMs>=0 && tailMs<=90000 && events.length &&
    events.every(e=>Number.isFinite(e.at) && e.voiceSessionId &&
      e.voiceSessionId===events[0].voiceSessionId));
  const at=e=>e.at-epochMs;
  const firsts=events.filter(e=>e.type==='audio.delivery' && e.phase==='first');
  const candidates=firsts.filter(e=>at(e)<=marker && marker-at(e)<=320);
  requireEvidence(candidates.length===1 && candidates[0].responseId);
  const first=candidates[0],begin=at(first);
  const same=e=>e.responseId===first.responseId;
  const captions=events.filter(e=>same(e) && e.type==='transcript' && e.role==='assistant' && !e.final);
  const summaries=events.filter(e=>same(e) && e.type==='audio.delivery' && e.phase==='summary');
  requireEvidence(captions.length && captions.every(e=>typeof e.text==='string' && e.text.trim()) &&
    Math.abs(begin-at(captions[0]))<=35 && summaries.length===1);
  let end=at(summaries[0])+30;
  for(const e of firsts)if(at(e)>begin)end=Math.min(end,at(e)-35);
  for(const e of events) {
    if(e.type==='audio.clear' && at(e)>begin)end=Math.min(end,at(e));
    if(e.type==='tool.call')requireEvidence(at(e)<marker-500 || at(e)>marker+cue+tailMs+2000);
  }
  const frames=[];
  let started=false,quiet;
  for await(const {type,ms,data} of streamTake(take)){
    if(type==='playing' && ms===marker){
      requireEvidence(!started);
      started=true;
    }
    if(started && type==='quiet')quiet??=ms;
    if(started && type==='playing' && ms!==marker && !quiet)requireEvidence(false);
    if(type==='v24' && ms>=at(captions[0])-8 && ms<end){
      requireEvidence(data.length && data.length%2===0);
      frames.push({ms,data});
    }
    if(ms>=end && quiet!=null)break;
  }
  const origin=frames[0]?.ms;
  requireEvidence(started && quiet>marker+cue-25 && origin<=marker && Math.abs(origin-begin)<=35);
  // Match each phrase to a different synthesis packet, in order. Do not
  // use packet arrival gaps as silence in a microphone or playout lane.
  let skewMs=0,previous=-1;
  const starts=captions.map(e=>{
    let n=0;
    const distance=i=>Math.abs(frames[i].ms-at(e));
    while(n+1<frames.length && frames[n+1].ms<=at(e))n++;
    if(n+1<frames.length && distance(n+1)<distance(n))n++;
    while(n>0 && frames[n-1].ms===frames[n].ms)n--;
    requireEvidence((previous>=0 || n===0) && n>previous && distance(n)<=14);
    previous=n;
    skewMs=Math.max(skewMs,distance(n));
    return n;
  });
  let generated=0,waitMs=0;
  const spans=captions.map(({text},i)=>{
    const blocks=frames.slice(starts[i],starts[i+1]).map(({ms,data})=>{
      const offset=ms-origin;
      if(generated<=cue)waitMs=Math.max(waitMs,offset-generated);
      generated+=data.length/48;
      return [offset,data.length];
    });
    return {text,blocks};
  });
  requireEvidence(generated>cue+400);
  const samples=Buffer.concat(frames.map(f=>f.data));
  const count=Math.floor(samples.length/960);
  // Deliberately keep bytes and words out of JSON, including nested events.
  return {
    phrases:spans.length,generatedMs:Math.round(generated),skewMs,waitMs:Math.ceil(waitMs),
    source:()=>({samples,spans}),
    compare:rendered=>compareRenderedPrefix({
      rate:24000,at:cue,times:Array.from({length:count},(_,i)=>(i+1)*20),
      samples:new Int16Array(samples.buffer,samples.byteOffset,count*480),
    },rendered),
  };
}
