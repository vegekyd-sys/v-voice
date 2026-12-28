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
  const mic = new Float32Array(WINDOW_MS/FRAME_MS*FRAME), out = new Float32Array(30*FRAME);
  let start = 0, retry = 0, floor = CLEAR_DB, quietOnset=false, lastSound=0;
  function reset() {
    start = retry = evidence.at();
    quietOnset=false;
    mic.fill(0);
  }
  return {
    render(buffer) { append(out, new Float32Array(buffer)); },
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
      if (!resemblesOutput(mic,out)) return true;
      retry = end + 120;
      return false;
    },
  };
}
