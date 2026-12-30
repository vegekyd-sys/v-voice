// A short, reversible pause during playback. The service still owns turn
// boundaries, the decision to replace audio and every conversation action.
// The mic's 20 ms frames have already passed through the browser's AEC.
import {createSpeechEvidence, FRAME_MS} from './speech-evidence.mjs';

// Compare the last 160 ms with what the worklet actually rendered. A speaker
// leak is a delayed, quieter copy. Reject it at any alignment in the last
// half second. Both buffers are local to this call, never sent or persisted.
const FRAME = 80; // 4 kHz, one 20 ms frame
const WINDOW_MS = 160;
const CLEAR_DB = -50;
function append(window, samples) {
  window.copyWithin(0, FRAME);
  let first = 0;
  for (let i=0; i<FRAME; i++) {
    const end = Math.round((i+1)*samples.length/FRAME);
    let sum = 0;
    for (let j=first; j<end; j++) sum += samples[j];
    window[window.length-FRAME+i] = sum / (end-first);
    first = end;
  }
}
function resemblesOutput(mic, out) {
  let power = 0, reference = 0;
  for (let i=0; i<mic.length; i++) {
    power += mic[i]**2;
    reference += out[i]**2;
  }
  if (!power) return false;
  for (let j=0; j<=out.length-mic.length; j++) {
    if (j) reference += out[j+mic.length-1]**2 - out[j-1]**2;
    if (reference < 1e-8) continue;
    let dot = 0;
    for (let i=0; i<mic.length; i++) dot += mic[i]*out[j+i];
    if (dot*dot >= .5**2 * power * reference) return true;
  }
  return false;
}

// A single similar vowel must not veto a person's entire interruption.
// Fit a delayed, scaled copy of the rendered signal to the last 400 ms
// of input. dot² / reference is the mic energy explained by that fit.
// Also allow the delay and gain to move once per 80 ms (AEC, reflections,
// missed render frames), but require considerably more explained energy.
// This runs only on an acoustic offer, never on the capture/render path.
function echoDominates(input, output) {
  let power=0;
  for (let i=0;i<input.length;i++) power+=input[i]*input[i];
  if (!power) return false;
  const sums=new Float64Array(output.length+1);
  for (let i=0;i<output.length;i++) sums[i+1]=sums[i]+output[i]*output[i];
  const window=4*FRAME;
  const best=new Float64Array(input.length/window);
  for (let j=0;j<=output.length-input.length;j++) {
    const reference=sums[j+input.length]-sums[j];
    if (reference<1e-8) continue;
    let dot=0;
    for (let k=0,i=0;k<best.length;k++) {
      const end=i+window;
      const energy=sums[j+end]-sums[j+i];
      let part=0;
      for (;i<end;i++) part+=input[i]*output[j+i];
      dot+=part;
      if (energy>=1e-8) best[k]=Math.max(best[k],part*part/energy);
    }
    if (dot*dot>=.25*power*reference) return true;
  }
  let explained=0;
  for (const energy of best) explained+=energy;
  return explained>=.48*power;
}

// A narrow electronic tone and a vowel can both be periodic. One sinusoid
// predicts x[n]+x[n-2] from x[n-1] alone. If that explains essentially all
// the energy, leave the decision to the normal, ASR-confirmed path.
function hasNarrowTone(mic) {
  let tonal = 0;
  for (let at=0; at<mic.length; at+=FRAME/2) {
    let x2 = 0, y2 = 0, xy = 0;
    for (let i=at+2; i<at+FRAME/2; i++) {
      const x = mic[i-1], y = mic[i]+mic[i-2];
      x2 += x*x; y2 += y*y; xy += x*y;
    }
    if (x2 && y2 - xy*xy/x2 < .01*x2) tonal += FRAME_MS/2;
  }
  return tonal >= FRAME_MS;
}

// A first loud burst just before playback can bias the 95th percentile
// upward, hiding the second one. Measure two separate bursts against a
// steady, quieter bed *before* them. This is only a fallback for a local
// pause: normal voicing, narrow-tone and echo checks must already pass.
export function secondRiseFloor(evidence, start) {
  if (start<2800) return;
  const levels=[0,1,2,3].map(i=>evidence.between(start-800-500*(i+1),start-800-500*i).peakDb);
  if (!levels.every(Number.isFinite)) return;
  const peak=Math.max(...levels), low=Math.min(...levels);
  if (low< -56 || peak-low>10) return;
  function level(a,b,rank) {
    const db=[];
    for (let t=start+a;t<start+b;t+=FRAME_MS) db.push(evidence.between(t,t+FRAME_MS).peakDb);
    if (!db.every(Number.isFinite)) return NaN;
    return db.sort((x,y)=>x-y).at(rank);
  }
  const second=level(0,WINDOW_MS,4), prior=level(-800,-200,-4);
  if (!(second>=peak+5 && prior>=peak+4 && second>=prior-3 &&
        level(-200,0,7)<=second-9)) return;
  const floor=Math.max(CLEAR_DB,peak+5,level(-2800,-800,85)+7);
  if (second>=floor) return floor;
}

export function createVoiceProbe({pairedRise=false}={}) {
  const evidence = createSpeechEvidence({sampleRate:24000});
  const mic = new Float32Array(WINDOW_MS/FRAME_MS*FRAME), out = new Float32Array(40*FRAME);
  const localReference=out.subarray(10*FRAME);
  // Retain a short, downsampled mic tail only for the browser's
  // echo veto. Never run the cross correlation on the capture path.
  let recent;
  let start = 0, retry = 0, floor = CLEAR_DB, quietOnset=false, lastSound=0;
  function reset() {
    start = retry = evidence.at();
    quietOnset=false;
    mic.fill(0);
    recent?.fill(0);
  }
  return {
    render(buffer) { append(out, new Float32Array(buffer)); },
    remember(samples) {
      recent ??= new Float32Array(20*FRAME);
      append(recent,samples);
    },
    echo() {
      return Boolean(recent && echoDominates(recent,out));
    },
    reset,
    // Keep acoustic context between replies. On a continuously talking TV
    // the next syllable is not, by itself, a reason to pause every second.
    // This only gates the *local* courtesy, never an ASR-confirmed onset.
    track(samples) { evidence.pushSamples(samples); },
    // A previous, unconfirmed playout probe can be spent on a
    // background syllable. Ordinary syllables should not re-arm it.
    // A new source must sustain a level above even the loudest frame
    // of the preceding bed. The usual echo, voice, narrow-tone and
    // foreground checks still apply to this separate attack.
    strongerOnset() {
      if (!pairedRise) return false;
      const at=evidence.at(), end=at-WINDOW_MS;
      if (end<2000) return false;
      const bed=evidence.between(end-2000,end);
      if (bed.voicedMs<600 || bed.peakDb==null) return false;
      let louder=0;
      for (let t=end;t<at;t+=FRAME_MS) {
        const frame=evidence.between(t,t+FRAME_MS);
        if (frame.voicedMs && frame.peakDb!=null && frame.peakDb-bed.peakDb>=4) louder+=frame.voicedMs;
      }
      return louder>=100;
    },
    foreground() {
      const end=evidence.at()-WINDOW_MS, begin=Math.max(0,end-2000);
      floor=CLEAR_DB;
      lastSound=evidence.at();
      quietOnset=end>=1000 && evidence.between(end-1000,end-200).voicedMs<120;
      // TV speech has syllable gaps long enough to re-arm an onset.
      // Require sustained room sound across four independent windows.
      // Only the reversible mic probe uses this estimate. ASR can still
      // pause immediately, even for a soft voice in the same room.
      const continuous=end>=3200 && evidence.between(end-400,end).peakDb>=-56 && [0,1,2,3].every(i=>
        evidence.between(end-800*(i+1),end-800*i).peakDb>=-56);
      if (continuous || (end-begin>=1200 && evidence.between(end-400,end).peakDb>=CLEAR_DB &&
          evidence.between(begin,end).voicedMs>=480)) {
        quietOnset=false;
        const levels=[];
        for (let t=begin;t<end;t+=FRAME_MS) levels.push(evidence.between(t,t+FRAME_MS).peakDb);
        levels.sort((a,b)=>a-b);
        const roomLevel=levels[Math.floor(levels.length*(continuous ? .95 : .9))];
        floor=Math.max(floor,roomLevel+(continuous ? 8 : 6));
      }
      if (evidence.between(end,end+WINDOW_MS).peakDb>=floor) return true;
      if (pairedRise && continuous) {
        const next=secondRiseFloor(evidence,end);
        if (Number.isFinite(next)) { floor=next;return true; }
      }
      return false;
    },
    follow(samples) {
      const from=evidence.at();
      evidence.pushSamples(samples);
      const frame=evidence.between(from,evidence.at());
      // Unvoiced consonants are not a silence. Only pitched frames can
      // extend the hold, but measure the break itself on the audio level.
      if (from-lastSound>=500) quietOnset=false;
      if (frame.peakDb<floor) return 0;
      lastSound=evidence.at();
      return frame.voicedMs;
    },
    // A long interruption may still be waiting for its first ASR delta.
    // Require voice in all three windows, with breaks between voiced runs.
    // Neither a steady vowel nor an already talking room qualifies.
    continuingPhrase() {
      if (!quietOnset) return false;
      const end=evidence.at();
      const full=evidence.between(end-1800,end);
      if (full.voicedMs-full.runMs<240 || full.voicedMs>1680) return false;
      for (let t=end-1800;t<end;t+=600) {
        const part=evidence.between(t,t+600);
        if (!part.voice || part.peakDb<floor) return false;
      }
      return true;
    },
    observe(samples) {
      append(mic, samples);
      evidence.pushSamples(samples);
      const end = evidence.at();
      if (end < retry || end - start < WINDOW_MS) return false;
      const recent = evidence.between(end-WINDOW_MS,end);
      if (!recent.voice || recent.peakDb < CLEAR_DB || !evidence.between(end-40,end).voicedMs) return false;
      if (hasNarrowTone(mic)) return false;
      if (!resemblesOutput(mic,localReference)) return true;
      retry = end + 120;
      return false;
    },
  };
}

// On some narrow-rate speakerphones, playing the remote voice makes the
// *entire* input quieter before the browser sees it. Measure this using the
// low end of the room noise distribution. Never use a microphone peak to
// change gain. Neighbouring speech must not pump, pause or seek the player.
//
// All times below are the same 20 ms microphone clock. Only the speaker
// that actually rendered is a reference. No output queue or second mic.
export function createCaptureProtection() {
  const quiet=[], playing=[];
  const voice=createSpeechEvidence({sampleRate:24000});
  let lastRender=-Infinity, last=-Infinity, since=0, next=0, retry=0;
  let trim=0, previous=0, losses=0, peak=0;
  const quartile=a=>a.map(v=>v.db).sort((a,b)=>a-b)[Math.floor(a.length/4)];

  function measure(now, output, samples) {
    if (output) {
      if (now-last>300) { since=now; playing.length=0; previous=0; }
      last=now;
    } else if (now-last>=1200) {
      // Wait for a genuine break, not a gap between TTS chunks. Releasing
      // on improved input alone would undo a successful adjustment.
      trim=0;
    }
    if (trim || (output ? now-since<100 : now-last<400)) return;
    let power=0;
    for (let i=0;i<samples.length;i++) power+=samples[i]*samples[i];
    const db=10*Math.log10(power/samples.length/32768**2+1e-12);
    if (db>-85 && db<-42 && !voice.between(now-FRAME_MS,now).voicedMs) {
      const a=output?playing:quiet;
      a.push({now,db});
      if (a.length>(output?48:96)) a.shift();
    }
    if (!output || now<next) return;
    next=now+100;
    while (quiet.length && quiet[0].now<now-20000) quiet.shift();
    while (playing.length && playing[0].now<now-1500) playing.shift();
    if (quiet.length<16 || playing.length<14) { previous=0; return; }
    const bed=quartile(playing), ambient=quartile(quiet), loss=ambient-bed;
    peak=Math.max(peak,Math.round(loss));
    const sustained=playing.slice(-14).filter(v=>v.db<=ambient-2).length>=9;
    const drop=bed<=-56 && loss>=4 && sustained ? loss : 0;
    if (previous && drop) {
      losses++;
      trim=Math.max(6,Math.min(9,Math.round(Math.min(previous,drop))));
    }
    previous=drop;
  }
  return {
    render(buffer) {
      const x=new Float32Array(buffer);
      let power=0;
      for (let i=0;i<x.length;i++) power+=x[i]*x[i];
      if (power>.00001*x.length) lastRender=voice.at();
    },
    reset() { lastRender=-Infinity; retry=0; },
    input(samples, active) {
      voice.pushSamples(samples);
      const now=voice.at();
      const output=active && now-lastRender<=180;
      measure(now,output,samples);
      if (!trim || !output || now<retry) return 0;
      retry=now+160;
      return trim;
    },
    snapshot:()=>({captureLossDb:peak,captureLossEvents:losses,captureTrimDb:trim}),
  };
}

// Passive counterpart to scripts/candidate/turn-meter. Only the replay
// driver knows whether an overlap is addressed to V. In a real call these
// are microphone / speaker coincidences, never a count of user requests.
// No callbacks to playback, audio buffers, per-frame logs, text or IDs in
// the report. A missing, late or mismatched observation gives no stop time.
export function createOverlapMeter(review) {
  const stats={overlapStarts:0,overlapStops:0,overlapWithinSecond:0,audibleReturns:0};
  const floor=10**(-54.5/10); // Math.round(dB) > -55
  const recent=new Float64Array(16);
  let head=0,lastMic=-Infinity,lastRender=-Infinity;
  let line,possible,start,hold,resume,confirm;
  function reset(id) {
    line=id;
    possible=start=hold=resume=undefined;
    recent.fill(-Infinity);
  }
  return {
    input(at,rms,id) {
      review?.mic(at,rms*rms>=floor);
      if (!(rms*rms >= floor)) return;
      // A hesitant start can contain a brief gap. Retain the initial
      // onset across that gap instead of reporting only the last attempt.
      if (at-lastMic>800 || (start==null && at-lastMic>360)) {
        possible=undefined;
        if (id && line===id && hold==null) {
          start=undefined;
          const from=at-20;
          let n=0,last=-Infinity;
          for (const t of recent) if (t<from && t>=from-260) {n++;last=Math.max(t,last);}
          if (n>=4 && from-last<=140) possible=from;
        }
      } else if (possible!=null && id===line) {
        stats.overlapStarts++;
        start=possible;
        review?.mark(start);
        possible=undefined;
      }
      lastMic=at;
    },
    cursor(at,paused,id) {
      if (!id || id!==line) return;
      if (paused) hold??=at;
      else if (hold!=null) {resume=at;hold=undefined;}
    },
    clear(at,id) {
      if (id && line!==id) return;
      if (id && start!=null && at-start<=10000 && resume==null &&
          at-lastRender<=140 && !confirm) {
        confirm={id,at,start,elapsed:Math.round(Math.max(hold??at,recent[(head+15)%16])-start)};
      }
      reset();
    },
    render(at,buffer,id) {
      if (line!==id) reset(id);
      const x=new Float32Array(buffer);
      const threshold=x.length*floor;
      let power=0;
      for (let i=0;i<x.length && power<threshold;i++) power+=x[i]*x[i];
      const active=x.length && power>=threshold;
      review?.speaker(at,Boolean(active));
      if (confirm) {
        if (at-lastRender>140 || (active && id===confirm.id)) confirm=undefined;
        else if (at-confirm.at>=400) {
          stats.overlapStops++;
          stats.lastOverlapStopMs=confirm.elapsed;
          review?.result(confirm.start,'stopped',confirm.start+confirm.elapsed);
          if (confirm.elapsed<=1000) stats.overlapWithinSecond++;
          confirm=undefined;
        }
      }
      lastRender=at;
      if (active && id) {
        recent[head++%16]=at;
        if (resume!=null && at>=resume+20) {
          stats.audibleReturns++;
          review?.result(start,'returned',at);
          start=possible=resume=undefined;
        }
      }
    },
    snapshot:()=>({...stats}),
  };
}
