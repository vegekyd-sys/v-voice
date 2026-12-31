// Offline only. A phase is a re-encoding of the same take, not a new caller.
// Replay the complete stream, including quiet and previous utterances. Seeking
// only to an annotated phrase would reset Opus, the ambient estimate and onset.
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve, dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import instantiate from 'opusscript/build/opusscript_native_wasm.js';
import {MicResampler} from '../../lab/gpt-live-h5/mic-resampler.mjs';
import {createTvMicEncoder} from '../../lab/gpt-live-h5/tv-opus.mjs';
import {createMicDecoder} from '../../lab/realtime-direct-tools/opus-downlink.mjs';
import {Pcm24To16Resampler} from '../../lab/realtime-direct-tools/pcm-input.mjs';
import {createSpeechEvidence} from '../../lab/realtime-direct-tools/speech-evidence.mjs';
import {sustainedRise, foregroundContinues} from '../../lab/realtime-direct-tools/ultra-room.mjs';
import {acousticPreview, previewWorker} from '../../lab/realtime-direct-tools/turn-ear.mjs';

const FRAME=20, BYTES=32; // ms and bytes/ms at 16 kHz mono PCM16LE
const phaseCount=20;
let binary;
export function validateTake(pcm,{sha256,intervals}) {
  if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length%2 ||
      createHash('sha256').update(pcm).digest('hex')!==sha256 ||
      !Array.isArray(intervals) || intervals.length===0) throw Error('Invalid take');
  let edge=FRAME;
  for (const {fromMs,onsetMs,untilMs,expected} of intervals) {
    if (![fromMs,onsetMs,untilMs].every(Number.isSafeInteger) || fromMs<edge ||
        onsetMs<fromMs || onsetMs>=untilMs || (untilMs+FRAME)*BYTES>pcm.length ||
        !['keep','take'].includes(expected)) throw Error('Invalid playback interval');
    edge=untilMs;
  }
}

// Each phase starts with a copy of the first 0–19 ms of pre-roll. All
// annotations move by exactly the same amount. Never pad a missing tail.
export function* micFrames(pcm,phase,codec) {
  if (!Number.isInteger(phase) || phase<0 || phase>=phaseCount ||
      !Buffer.isBuffer(pcm) || pcm.length%2 || !['capture','opus'].includes(codec)) throw Error('Invalid transport');
  const src=phase?Buffer.concat([pcm.subarray(0,phase*BYTES),pcm]):pcm;
  const bytes=FRAME*BYTES;
  if (codec==='capture') {
    for(let i=0;i+bytes<=src.length;i+=bytes) yield src.subarray(i,i+bytes);
    return;
  }
  const mic=createTvMicEncoder(binary??=instantiate());
  try {
    const decoder=createMicDecoder();
    try {
      const down=new Pcm24To16Resampler(), frame=new Int16Array(480), input=new Float32Array(320);
      let j=0;
      const up=new MicResampler(16000,value=>{
        const v=Math.min(1,Math.max(-1,value));
        frame[j++]=Math.round(v*(v<0?32768:32767));
      });
      for(let i=0;i+bytes<=src.length;i+=bytes) {
        for(let k=0;k<input.length;k++) input[k]=src.readInt16LE(i+2*k)/32768;
        j=0;
        up.process(input);
        if(j!==480)throw Error('Capture clock changed');
        const decoded=down.push(decoder.decode(mic.encode(new Uint8Array(frame.buffer))));
        if(decoded.length!==bytes)throw Error('Decode clock changed');
        yield decoded;
      }
    } finally {decoder.close();}
  } finally {mic.close();}
}

export function summarizeOffers(intervals,phases) {
  if (phases.length!==phaseCount || !Array.from({length:phaseCount},(_,i)=>phases[i]).every(
    x=>Array.isArray(x) && x.length===intervals.length)) throw Error('Missing phase');
  return intervals.map(({expected,fromMs,onsetMs,untilMs},i)=>{
    let before=0,withinSecond=0,later=0,none=0;
    const firstMs=phases.map(row=>{
      const v=row[i];
      if(v===null) none++;
      else if(!Number.isSafeInteger(v) || v<fromMs-onsetMs || v>=untilMs-onsetMs) throw Error('Invalid proposal');
      else if(v<0) before++;
      else if(v<=1000) withinSecond++;
      else later++;
      return v;
    });
    return {expected,before,withinSecond,later,none,firstMs};
  });
}

// The worker may fail after reporting ready. Reject the run in that case.
// Otherwise a missing model looks like faultless background rejection.
export async function runPhase(frames,intervals,phase,score) {
  const evidence=createSpeechEvidence({sampleRate:16000,harmonics:true});
  let slot=0,id=false,pending;
  const times=intervals.map(()=>null);
  const worker={submit(window,reply) {
    pending=score(window).then(reply);
    return true;
  },close(){}};
  const preview=acousticPreview({
    worker,evidence,rise:sustainedRise,confirmRise:foregroundContinues,now:()=>evidence.at(),playing:()=>id,
    offer:cue=>{
      const t=evidence.at()-phase;
      if(cue.id===id && times[slot]===null && t<intervals[slot].untilMs) times[slot]=t-intervals[slot].onsetMs;
    },
  });
  try {
    for(const frame of frames) {
      const start=evidence.at()-phase;
      while(slot<intervals.length && start>=intervals[slot].untilMs) slot++;
      if(slot===intervals.length) break;
      id=start>=intervals[slot].fromMs?String(slot+1):false;
      if(frame.length!==FRAME*BYTES)throw Error('Partial frame');
      evidence.push(frame);
      pending=undefined;
      preview.push(frame,Boolean(id));
      if(pending)await pending;
    }
    if(evidence.at()-phase<intervals.at(-1).untilMs) throw Error('Incomplete capture');
    return times;
  } finally {preview.close();}
}

export async function replayPhases(pcm,plan,score) {
  validateTake(pcm,plan);
  const report={phaseCount,recordings:1};
  for (const codec of ['capture','opus']) {
    const rows=[];
    for(let phase=0;phase<phaseCount;phase++)
      rows.push(await runPhase(micFrames(pcm,phase,codec),plan.intervals,phase,score));
    report[codec]=summarizeOffers(plan.intervals,rows);
  }
  return report;
}

async function main(file,python,models) {
  const plan=JSON.parse(await readFile(file,'utf8'));
  const pcm=await readFile(resolve(dirname(file),plan.pcm));
  validateTake(pcm,plan);
  const ready=Promise.withResolvers();
  let waiter=ready;
  const worker=previewWorker({python:resolve(python),models:resolve(models),status:state=>{
    if(state==='ready') ready.resolve();
    else waiter.reject(Error('Unavailable model'));
  }});
  try {
    await ready.promise;
    const report=await replayPhases(pcm,plan,window=>{
      waiter=Promise.withResolvers();
      if(!worker.submit(window,waiter.resolve)) throw Error('Incomplete model read');
      return waiter.promise;
    });
    console.log(JSON.stringify(report));
  } finally {worker.close();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  main(...process.argv.slice(2)).catch(()=>{
    console.error('离线帧回放未完成。请核对输入、标注与本机模型。');
    process.exitCode=1;
  });
