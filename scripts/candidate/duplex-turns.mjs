// Offline scoring and a stimulus driver for an ALREADY isolated, explicitly
// authorised browser. Never obtain credentials, dial, or invoke a tool here.
import {createHash} from 'node:crypto';
import {installAudioTap} from './ultra-h5-tap.mjs';
import {installTurnMeter, measureTurn, compareTurns} from './turn-meter.mjs';

const hash = content => createHash('sha256').update(content).digest('hex');

// Timestamp the first actual sound from a newly enqueued answer, after
// the caller has finished. Its first non-silent frame ends at out[i][0].
export function firstAnswer(trace,after) {
  const seen=new Set(), fresh=new Set();
  for (const e of trace.events) if (e.type==='enqueue' && !seen.has(e.line)) {
    seen.add(e.line);
    if (e.at>=after) fresh.add(e.line);
  }
  const f=trace.out.find(([t,db,line])=>t>=after && line && db> -55 && fresh.has(line));
  return f && {at:f[0]-20,line:f[2]};
}
// Model the page's default AudioContext rate for a recorded route. An
// explicit rate (notably the fixture's MediaStream source) must survive.
function pageRate(hz) {
  window.AudioContext = class extends AudioContext {
    constructor(options) { super({sampleRate:hz,...options}); }
  };
}

export async function observePlayout(context, {deviceHz}={}) {
  if (deviceHz!=null && ![16000,24000,44100,48000].includes(deviceHz)) throw Error('Invalid device clock');
  const rate = deviceHz ? '('+pageRate.toString()+')('+deviceHz+');' : '';
  // The observer must wrap the real tap, independent of init-script ordering.
  await context.addInitScript({content:rate+'('+installAudioTap.toString()+')({});('+installTurnMeter.toString()+')();'});
}

// Fixed source plans and a live echo path must never share a digest.
// Only the delay and attenuation can be paired for feedback: the actual
// residual depends on what the live speaker said on each call.
export function feedbackPath(value) {
  if (value==null) return;
  const multi=Array.isArray(value[0]);
  const taps=multi?value:[value];
  if (!Array.isArray(taps) || multi && (taps.length<2 || taps.length>4)) throw Error('Invalid feedback');
  let gain=0,previous=0;
  for (const v of taps) {
    if (!Array.isArray(v) || v.length!==2 || !Number.isFinite(v[0]) || !Number.isFinite(v[1]) ||
        v[0]<=previous || v[0]<20 || v[0]>400 || v[1]< -40 || v[1]> -6) throw Error('Invalid feedback');
    previous=v[0];
    gain+=10**(v[1]/20);
  }
  if (gain>.51) throw Error('Excessive feedback');
  return multi?taps.map(t=>[...t]):[...value];
}

/** Caller owns the service, auth, greeting check, turn review and hangup.
 * page and driver run on the same machine. readClip returns mono 16 kHz
 * PCM16LE. Every path goes through getUserMedia and the shipping worklets. */
export async function playPlan(page, {steps, cue=25, maxWait=16000, tail=5500, feedback}, readClip, clips=[]) {
  if (!Array.isArray(steps) || !steps.length || ![cue,maxWait,tail].every(Number.isFinite) ||
      cue<20 || cue>500 || tail<500 || maxWait<=0) throw Error('Invalid plan');
  const wait = ms => page.waitForTimeout(Math.max(0,ms));
  const path=feedbackPath(feedback);
  let previous=Date.now(), anchor;
  if (path) {
    if (steps[0].when!=='drained') throw Error('Feedback must start after the greeting');
    await page.waitForFunction(()=>window.replay.ready(),null,{timeout:maxWait});
    feedback=await page.evaluate(v=>window.replay.feedback(v),path);
    if (JSON.stringify(feedback)!==JSON.stringify(path)) throw Error('Unconfirmed feedback');
  }
  for (const step of steps) {
    const {clip, expected, when, after=0, voicedMs=0, mark=false, onset, finish} = step;
    if (![after,voicedMs].every(n=>Number.isFinite(n) && n>=0)) throw Error('Invalid delay');
    const pcm=await readClip(clip,step);
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length%2 || pcm.length>32000*90)
      throw Error('Invalid test audio');
    let scheduled;
    if (when==='elapsed') {
      // Historical playback flags give elapsed time, including the
      // speaker's gaps. Never move a failed injection to a later word.
      if (clips.length!==1 || after<600 || voicedMs) throw Error('Invalid elapsed trigger');
      await page.waitForFunction(t=>window.turnMeter.audible(t,240,50,120,true),
        previous,{timeout:maxWait,polling:20});
      const origin=firstAnswer(await page.evaluate(()=>window.turnMeter.trace()),previous);
      if (!origin) throw Error('Missing playout anchor');
      scheduled=origin.at+after;
      await wait(scheduled-Date.now()-220);
    } else if (when==='speaking' || when==='answer') {
      await wait(previous+after-Date.now());
      // Fetch a fresh speaker condition immediately before injection, not
      // just the first TTS packet, the transcript or the avatar talking.
      await page.waitForFunction(([t,v,fresh])=>window.turnMeter.audible(t,240,50,v,fresh),
        [previous,voicedMs,when==='answer'],{timeout:maxWait,polling:20});
    } else if (when==='drained') {
      await page.waitForFunction(()=>window.replay.ready(),null,{timeout:maxWait});
      await wait(after);
    } else if (when==='clock' && Number.isFinite(anchor)) {
      if (anchor+after < previous) throw Error('Overlapping fixtures must be mixed before playback');
      await wait(anchor+after-Date.now()-cue);
    } else throw Error('Unknown or unanchored cue');
    const at=await page.evaluate(([b,ms,target])=>{
      const delay=target==null ? ms : target-Math.round(performance.timeOrigin+performance.now());
      if (delay<20 || delay>500) throw Error('Missed scheduled cue');
      return window.replay.feed(b,delay);
    },[pcm.toString('base64'),cue,scheduled]);
    if (mark || anchor===undefined) anchor=at;
    const duration=pcm.length/32;
    clips.push({clip,at,duration,when,after,voicedMs,mark,expected,onset,finish,hash:hash(pcm)});
    previous=at+duration;
    await wait(previous-Date.now());
  }
  await wait(tail);
  return {cue,tail,clips,...(path && {feedback}),trace:await page.evaluate(()=>window.turnMeter.trace())};
}

export function scorePlan({trace,clips,cue=200,tail,feedback}) {
  const path=feedbackPath(feedback);
  const stimuli=path?[['feedback',...path]]:[];
  const turns=[];
  let line;
  for (const [i,c] of clips.entries()) {
    if (!/^[0-9a-f]{64}$/.test(c.hash)) throw Error('Missing audio digest');
    stimuli.push([c.hash,c.duration,c.when,c.after??0,c.voicedMs??0,!!c.mark,c.expected,c.onset,c.finish]);
    if (!c.expected) continue;
    let missed=false;
    if (c.when==='elapsed') {
      const origin=i===1 && firstAnswer(trace,clips[0].at+clips[0].duration);
      missed=!origin || !Number.isFinite(c.after) || Math.abs(c.at-origin.at-c.after)>40;
      line=origin?.line??0;
    } else if (c.when==='answer') {
      // A new question may require an entirely new line. Bind it to the
      // answer that was actually heard, never to a resumed old response.
      const target=turns.at(-1)?.replyLine;
      const from=clips[i-1]?.at+clips[i-1]?.duration;
      const queued=target && trace.events.find(e=>e.type==='enqueue' && e.line===target);
      line=queued && queued.at>=from && target!==line ? target : 0;
    }
    const measured=missed ? {expected:c.expected,eligible:false,reason:'missed-trigger'} :
      measureTurn(trace,{...c,line,until:clips[i+1]?.at});
    if (line==null && !['wait','follow'].includes(c.expected)) line=measured.line;
    // Drop the source names as well as the recording, transcript and ids.
    const boundary=clips[i+1];
    turns.push({...measured,key:hash(JSON.stringify([cue,trace.media?.micHz,trace.media?.speakerHz,stimuli,
      boundary ? [boundary.when,boundary.after,boundary.voicedMs,boundary.mark] : tail]))});
  }
  return turns;
}

export function comparePlans(pairs, budgetMs=1000) {
  const columns=[[],[]];
  for (const [a,b] of pairs) {
    if (!a?.trace || !b?.trace || a.fail || b.fail) throw Error('Record untriggered calls separately');
    const x=scorePlan(a),y=scorePlan(b);
    if (a.clips.length!==b.clips.length) throw Error('Unpaired clips');
    compareTurns(x,y,budgetMs);
    columns[0].push(...x);
    columns[1].push(...y);
  }
  const result={};
  for (const [key,intents] of Object.entries({keep:['keep'],intervene:['listen','reply','take'],wait:['wait'],follow:['follow']})) {
    const [x,y]=columns.map(side=>side.filter(t=>intents.includes(t.expected)));
    if (x.length) result[key]=compareTurns(x,y,budgetMs);
  }
  return result;
}
