// Private, call-scoped observer. The production recognizer is the clock
// and the only source of words. Neither system can grant caller privileges.
import {VOICE_RUN_MS, FRAME_MS} from './speech-evidence.mjs';
import {reviewSpeaker} from './ultra-speaker-review.mjs';
import {speakerActivity} from './speaker-activity.mjs';
import {OnlineSpeakerTracker, createEmbeddingWorker} from '../speaker-native/online-speaker.mjs';
import {AudioWindow} from '../speaker-native/service.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {SPEAKER_MODEL_SHA256} from '../speaker-native/production.mjs';
import {BACKGROUND_MS, matchesSpeakerEnd, watchSpeakerEnds} from './speaker-ends.mjs';

export async function roomTracker(env) {
  const python=env.VOICE_SPEAKER_PYTHON, model=env.VOICE_SPEAKER_MODEL;
  if (!model || !python || createHash('sha256').update(await readFile(model)).digest('hex')!==SPEAKER_MODEL_SHA256)
    throw Error('Missing or invalid speaker model');
  return () => {
    const worker=createEmbeddingWorker({python, model});
    const tracker=new OnlineSpeakerTracker({embed:pcm=>worker.compute(pcm)});
    if (env.VOICE_ULTRA_SEGMENTATION) tracker.watchEnds=callbacks=>watchSpeakerEnds({
      model:env.VOICE_ULTRA_SEGMENTATION, python:env.VOICE_ULTRA_SEGMENTATION_PYTHON || python, ...callbacks,
    });
    if (env.VOICE_ULTRA_ACTIVITY_DIR) tracker.watchActivity=callbacks=>speakerActivity({
      models:env.VOICE_ULTRA_ACTIVITY_DIR,python:env.VOICE_ULTRA_SEGMENTATION_PYTHON || python,...callbacks
    });
    const close=tracker.close.bind(tracker);
    tracker.close=()=>{close();worker.close();};
    return tracker;
  };
}

// The recognizer can keep a multi-speaker sentence open long after a
// speaker finishes. A brief pause goes only to ASR, between intact mic
// frames. Undo its clock offset on every span and word, including late
// revisions and the recognizer's cumulative history.
export function recognitionClock() {
  const pauses=[];
  let added=0;
  function mic(ms) {
    if (!Number.isFinite(ms)) return ms;
    for (let i=pauses.length-1;i>=0;i--) {
      const p=pauses[i];
      if (ms>=p.begin) return Math.max(p.at,ms-p.total);
    }
    return ms;
  }
  const timed=p=>({...p,start_time:mic(p.start_time),end_time:mic(p.end_time)});
  function remap(a) {
    const range=timed(a);
    // Even a partially swallowed interval is not a measured word.
    if (range.end_time-range.start_time!==a.end_time-a.start_time) return;
    const {neighbours,...time}=range;
    return {...time,lastStart:mic(a.lastStart)};
  }
  function anchor(a) {
    const own=remap(a);
    if (!own || !Array.isArray(a.neighbours)) return own;
    const kept=a.neighbours.slice(0,2).filter(Boolean).map(remap).filter(Boolean);
    return kept.length?{...own,neighbours:kept}:own;
  }
  return {
    mic,
    pause(at,ms) {
      const begin=at+added;
      added+=ms;
      pauses.push({at,begin,total:added});
      return Buffer.alloc(ms*32);
    },
    restore(packet,after) {
      if (!added) return packet;
      return packet.filter(u=>mic(u.end_time)>after).map(u=>({
        ...timed(u),...(Array.isArray(u.words)?{words:u.words.map(timed)}:{}),
        ...(u.anchor?{anchor:anchor(u.anchor)}:{})
      }));
    }
  };
}

// A partial timing island is not a transcript. It cannot supply missing
// words, a speaker identity, a split, or a floor decision. Never interpret
// a middle island or an interval collapsed by synthetic silence as a tail.
export function roomAnchor(u) {
  const a=u?.anchor;
  if (!a || u.words?.length || u.parts || u.pendingSplit ||
      !Number.isSafeInteger(a.from) || !Number.isSafeInteger(a.to) ||
      !(a.from>=0 && a.from<a.to && a.to<=u.text?.length) ||
      !(a.tokens>=3 && a.chars>=4 && a.total>=a.chars) ||
      !(a.start_time>=u.start_time && a.end_time<=u.end_time &&
        a.end_time-a.start_time>=240 && a.lastStart>=a.start_time && a.lastStart<a.end_time)) return;
  return a;
}

function measuredTail(u) {
  const a=roomAnchor(u);
  if (a?.tail && u.end_time-a.end_time<=700)
    return {start_time:a.lastStart,end_time:a.end_time};
}

// One ASR packet can finalize multiple speakers in a single breath. Keep
// each provider span, including overlapping (even equal-ended) spans. One
// packet gets one opportunity to respond. Cumulative old finals never replay.
function speakerCode(u) {
  const id=u.additions?.speaker_id ?? u.speaker_id;
  if (typeof id!=='number' && typeof id!=='string') return;
  const n=Number(id);
  if (!Number.isInteger(n) || n<0 || n>99 || String(n)!==String(id)) return;
  // Provider labels are 0..99 within one session. A replacement can assign
  // the same number to someone else. Keep old turns in their own namespace.
  const epoch=u.additions?.source==='livetranslate' && u.additions.speaker_epoch;
  return Number.isSafeInteger(epoch) && epoch>0 ? epoch*100+n : n;
}
export function roomUtterances(utterances,finalEnd) {
  const fresh=utterances.filter(u=>u.definite===true && Number.isFinite(u.end_time) &&
    u.end_time>finalEnd && typeof u.text==='string' && u.text.trim());
  if (fresh.length<2 || new Set(fresh.map(speakerCode).filter(x=>x!=null)).size<2) return utterances;
  const parts=fresh.map(u=>{
    const start=u.start_time??0, end=u.end_time, last=u.words?.at(-1)?.end_time;
    // A speaker span can include seconds of the next voice even though
    // its words ended earlier. Keep the ASR bounds for de-duplication.
    return {start,end,wordEnd:last>start && last<=end ? last : end,code:speakerCode(u),text:u.text.trim()};
  });
  const group={definite:true, start_time:Math.min(...parts.map(x=>x.start)),
    end_time:Math.max(...parts.map(x=>x.end)), text:parts.map(x=>x.text).join(''),parts};
  return [group,...utterances.filter(u=>!u.definite)];
}

export function tentativeSpeech(turn) {
  return Boolean(turn?.handoff || turn?.streaming || (turn?.sections ?? turn?.parts)?.some(p=>p.streaming));
}

// Identify an unambiguous local segment. No voice can veto a transcript.
function identify(t,tracker) {
  const span=t.end-t.start;
  if (span<400) return {};
  const parts=tracker.overlaps(t.start,t.end).filter(x=>x.ms>=120);
  const named=parts.filter(x=>x.segment.speakerId);
  const lead=named[0]?.segment;
  if (!lead || parts.some(({segment:s,ms})=>s.ambiguous || (s.speakerId?s.speakerId!==lead.speakerId:ms>=400))) return {};
  const voiced=named.reduce((n,x)=>n+x.ms,0);
  if (voiced<Math.max(400,span*.4)) return {};
  return {local:lead.speakerId,segment:lead.id,voiced,
    reliable:voiced>=Math.max(1100,span*.55)};
}

// Match the recognizer's timed words back into the original text so that
// punctuation and any unrecognized suffix remain intact.
// Streaming ASR may revise a word's onset as its suffix arrives.
const sameWord=(a,b)=>a.token===b.token && Math.abs(a.start-b.start)<160;

function alignedWords(utterance) {
  const text=utterance?.text;
  if (typeof text!=='string' || !text || !Array.isArray(utterance.words)) return [];
  const out=[];
  let index=0;
  for (const word of utterance.words) {
    if (typeof word?.text!=='string') return [];
    const token=word.text.trim();
    if (!token) continue;
    const start=word.start_time, end=word.end_time;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start<0 || end<=start) continue;
    const from=text.indexOf(token,index);
    if (from<0) return [];
    index=from+token.length;
    out.push({token,start,end,from,to:index});
  }
  return out;
}

// A continuous recording may span several local voices even when the
// recognizer kept words from only one. Resolve a conflicting span only
// when every timed word lands on that voice, on two separate occasions.
function wordSpeaker(utterance,tracker) {
  if (!utterance?.words?.length) return;
  const spans=tracker.overlaps(utterance.start_time??0,utterance.end_time)
    .map(p=>p.segment).filter(s=>s.speakerId && !s.ambiguous);
  if (new Set(spans.map(s=>s.speakerId)).size<2) return;
  const seen=new Set();
  let local;
  for (const {start} of alignedWords(utterance)) {
    const voices=spans.filter(s=>s.startMs<=start && start<(s.endMs??Infinity));
    if (voices.length!==1 || (local && voices[0].speakerId!==local)) return;
    local=voices[0].speakerId;
    seen.add(voices[0].id);
  }
  if (seen.size>=2) return local;
}

// Keep the second pass verbatim. A repeated first-pass phrase can also
// survive in a hole, or as a parallel voice independently localized by
// the caller's audio. A routine spelling correction is never a new turn.
export function recoverInterval(final,latest,previous,canUse,parallel,observed) {
  const start=final.start_time??0, end=final.end_time;
  if (final.additions?.source!=='two_pass' || speakerCode(final)==null ||
      !previous || !latest || !(latest.end_time>previous.end_time) ||
      ![latest,previous].every(u=>(u.start_time??0)<end && u.end_time>start)) return;
  const aligned=u=>Math.abs((u.start_time??0)-start)<=400;
  const shifted=!aligned(latest);
  const enclosed=observed?.onset>start && observed.stop<=end;
  if (!aligned(previous) || (shifted && !(enclosed && latest.start_time>start))) return;
  // Packet boundaries drift when the next voice is already underway.
  // Match words inside the final's actual interval, never the next voice.
  const words=alignedWords(final);
  if (!words.length) return;
  const draft=alignedWords(latest), prior=alignedWords(previous);
  if (!draft.length || !prior.length) return;
  const code=speakerCode(final);
  const sameTime=(a,b)=>a.token===b.token && Math.abs(a.start-b.start)<120;
  function phrase(left,right,source) {
    const span=draft.filter(w=>w.start>=left && w.end<=right);
    if (span.length<3) return;
    const first=span[0],last=span.at(-1);
    // A forced final may cover a long, still-speaking neighbour. Do not
    // attach an old draft from that voice to the one that just stopped.
    if (observed && Math.abs(observed.stop-last.end)>480) return;
    const independent=source==='acoustic';
    const same=independent ? sameWord : sameTime;
    const stable=span.filter(w=>prior.some(p=>p.start>=left && p.end<=right && same(w,p)));
    if (shifted) {
      // A new speaker can move the front of the running packet. Only
      // accept an unchanged, independently bounded tail. A changed token,
      // retimed suffix or ASR spelling revision has no such evidence.
      const before=prior.filter(w=>w.start>=left && w.end<=right);
      if (first.start-left>480 || span.length!==before.length || span.some((w,i)=>w.token!==before[i].token ||
          w.start!==before[i].start || w.end!==before[i].end)) return;
    }
    if (stable.length<Math.max(source==='local'?3:2,Math.ceil(span.length/2))) return;
    if (last.end-first.start<400 && (source || !observed || Math.abs(observed.stop-last.end)>240 ||
        stable.length!==span.length)) return;
    if (source && span.some(w=>words.some(p=>same(w,p)))) return;
    const text=latest.text.slice(first.from,last.to);
    if (final.text.includes(text) || !canUse(first.start,last.end,text,Boolean(source),independent)) return;
    return {start:first.start,end:last.end,text,streaming:true};
  }
  for (let j=0;!shifted && j<=words.length;j++) {
    const left=words[j-1]?.end??start, right=words[j]?.start??end;
    if (right-left<600) continue;
    const extra=phrase(left,right);
    if (!extra) continue;
    const at=words[j]?.from??final.text.length;
    const parts=[
      {start,end:left,text:final.text.slice(0,at).trim(),code},
      extra,
      {start:right,end,text:final.text.slice(at).trim(),code}
    ].filter(p=>p.text);
    return {...final,text:parts.map(p=>p.text).join(''),parts};
  }
  let extra;
  if (parallel && !shifted) {
    extra=phrase(Math.max(start,parallel.startMs),Math.min(end,parallel.endMs),'local');
  } else if (enclosed) {
    // One voice started AND stopped over another continuous voice. Require
    // the same preceding word in both drafts and the final. The second
    // voice is still anonymous and provisional, never a tool authorization.
    if (shifted) {
      // Do not relax the start-time check globally. Re-anchor locally on
      // the last two words retained by ASR, immediately before the hole.
      const last=words.at(-1), penultimate=words.at(-2);
      const anchored=seq=>seq.some((p,i)=>i>0 && p.end<=observed.onset && sameWord(last,p) &&
        sameWord(penultimate,seq[i-1]));
      if (!penultimate || last.end>observed.onset || observed.onset-last.end>480 ||
          !anchored(draft) || !anchored(prior)) return;
    } else {
      const anchor=draft.findLast(w=>w.end<=observed.onset);
      if (!anchor || !words.some(w=>sameWord(w,anchor)) || !prior.some(w=>sameWord(w,anchor))) return;
    }
    extra=phrase(observed.onset,Math.min(end,observed.stop+160),'acoustic');
    if (extra && Math.abs(observed.stop-extra.end)>=320) return;
  }
  if (extra) {
    const primary={start,end,text:final.text.trim(),code};
    return {...final,text:primary.text+extra.text,parts:[primary,extra]};
  }
}

function confirmedVoice(p) {
  return p?.code!=null || p?.localReference===true;
}

// WeSpeaker's streaming segments can span an entire piece of music or
// a TV programme. Use ASR's dated, confirmed turns as short references in
// that same audio. A match only advances timing. It grants no identity,
// takes no words out of the room and never becomes a persistent profile.
function voiceWindows(tracker,audio) {
  const refs=new Map(), sampled=new WeakSet();
  let generation=0;
  async function embedding(start) {
    const pcm=audio.slice(start,start+1200);
    if (pcm.length!==38400) return;
    return (await tracker.embed(pcm)).embedding;
  }
  async function remember(p) {
    const duration=(p.wordEnd??p.end)-p.start;
    const n=Math.min(3,Math.floor(duration/1200));
    if (!n || !p.person || !confirmedVoice(p) || p.streaming || !tracker.embed || p.person>8) return;
    const previous=refs.get(p.person);
    if (previous?.length>=2 || sampled.has(p)) return;
    sampled.add(p);
    const epoch=generation;
    try {
      const vectors=[];
      for(let i=0;i<n;i++){
        const v=await embedding(Math.floor(p.start+duration*(i+.5)/n)-600);
        if (!v || generation!==epoch) return;
        vectors.push(v);
      }
      const sum=vectors[0].map((_,i)=>vectors.reduce((s,v)=>s+v[i],0));
      const norm=Math.hypot(...sum);
      if (!norm) return;
      const list=refs.get(p.person)??[];
      if (list.length<2) refs.set(p.person,[...list,sum.map(x=>x/norm)]);
    } catch { /* Outside the rolling audio, or optional worker unavailable. */ }
  }
  const cosine=(v,a)=>v.reduce((s,x,i)=>s+x*a[i],0);
  function identifyWindow(v) {
    const ranked=[...refs].map(([id,items])=>({id,score:Math.max(...items.map(a=>cosine(v,a)))}))
      .sort((a,b)=>b.score-a.score);
    if (ranked[0].score>=.55 && ranked[0].score-ranked[1].score>=.08) return ranked[0].id;
  }
  async function match(start) {
    const epoch=generation;
    if (refs.size<2 || start<0) return;
    try {
      const v=await embedding(start);
      if (v && epoch===generation) return identifyWindow(v);
    } catch { /* No confident attribution. */ }
  }
  // Repeated speech behind a short foreground turn can contaminate
  // every reference. Compare neighbouring windows to one another too.
  // Contrast establishes a boundary, never somebody's identity.
  function contrast(a,b,c) {
    const sides=cosine(a,c), middle=Math.max(cosine(a,b),cosine(b,c));
    return sides>=.72 && middle<=.60 && sides-middle>=.18;
  }
  async function returning(first,last) {
    const epoch=generation;
    if (refs.size<2 || first<1500) return;
    try {
      const [a,b,c]=await Promise.all([embedding(first-1500),
        embedding(Math.floor((first+last)/2)-600),embedding(last)]);
      if (!a || !b || !c || epoch!==generation || !Math.hypot(...b)) return;
      const lead=identifyWindow(a), who=identifyWindow(b), tail=identifyWindow(c);
      if (lead && tail && lead!==tail || who && (who===lead || who===tail)) return;
      if (contrast(a,b,c)) return {lead:lead??tail,who};
    } catch { /* A missing or late window leaves the final in charge. */ }
  }
  // Before ASR has labelled a second voice, only an acoustic boundary
  // can be inferred. Check two disjoint windows inside the phrase against
  // both sides. Never enrol a voice or use this to answer a partial.
  function surrounds(a,b,c,d) {
    return a && b && c && d && cosine(b,c)>=.55 && contrast(a,b,d) && contrast(a,c,d);
  }
  // A first question may have been merged with the room. Four disjoint
  // windows can still establish a return, without ever assigning an ID.
  // Retain only a few seconds and reuse each sample on subsequent checks.
  async function firstReturn(t,end) {
    const epoch=generation, recent=(t.returnWindows ??= []);
    try {
      const v=await embedding(end-1200);
      if (!v || epoch!==generation || !Math.hypot(...v)) return false;
      while (recent.length && end-recent[0].end>7200) recent.shift();
      recent.push({end,v});
      if (!t.previous) return false;
      const c=recent.findLast(w=>end-w.end>=1500);
      const b=c && recent.findLast(w=>c.end-w.end>=1200);
      return b && recent.some(a=>b.end-a.end>=1200 && surrounds(a.v,b.v,c.v,v));
    } catch { return false; }
  }
  async function enclosed(start,end) {
    const epoch=generation;
    try {
      const [a,b,c,d]=await Promise.all([start-1500,end-3000,end-1800,end+300].map(embedding));
      return generation===epoch && surrounds(a,b,c,d);
    } catch { return false; }
  }
  // Compare both sides of the last word. The later voice must match
  // known voices. Overlap can weaken the earlier match, so check
  // the change in relative similarity as well as the two windows directly.
  async function switched(end,returningId,independent) {
    const epoch=generation;
    try {
      const [early,left,right]=await Promise.all([embedding(end-1800),embedding(end-1200),embedding(end+300)]);
      if (epoch!==generation || !early || !left || !right || refs.size<2) return false;
      const after=identifyWindow(right);
      const score=(v,id)=>Math.max(...refs.get(id).map(r=>cosine(v,r)));
      const stable=cosine(early,left)>=.72 && cosine(left,right)<.65;
      const before=identifyWindow(left);
      if (!after) {
        // Two other references may tie. Both must clearly exclude the
        // same twice-identified speaker. Do not assign the new voice.
        if (!independent || !stable || !before || before!==identifyWindow(early) ||
            cosine(left,right)>=.5 || score(right,before)>=.55) return;
        const threshold=Math.max(.55,score(right,before)+.18);
        if ([...refs.keys()].filter(id=>score(right,id)>=threshold).length>=2)
          return {who:before,stable};
        return;
      }
      if (before===after) return;
      const switched=[left,early].some(v=>cosine(v,right)<.65 && [...refs.keys()].some(id=>{
        if (id===after) return false;
        const before=score(v,id), lead=before-score(v,after);
        return before>=.55 && lead>0 && lead+score(right,after)-score(right,id)>=.18;
      }));
      if (!switched) return;
      // When the previous packet ended with a third speaker the room
      // need not return to that speaker. Require two consistent windows
      // on this side, and a different, known voice on the other side.
      const who=stable && before;
      if (after===returningId || independent && stable && (who || cosine(left,right)<.5))
        return {after,who,stable};
    } catch { return false; }
  }
  return {remember,match,returning,switched,enclosed,firstReturn,ready:()=>refs.size>=2,clear(){generation++;refs.clear();}};
}

// A sustained rise over another voice, not over silence. The 70th
// percentile of voiced bins tolerates individual clicks and breath noise.
// This is only used to preserve raw PCM when a speech separator would
// erase part of the room. It never marks a turn as addressed to V.
function voicedLevels(evidence,from,to) {
  const levels=[];
  for (let m=from;m+80<=to;m+=80) {
    const v=evidence.between(m,m+80);
    if (v.voicedMs>=40 && Number.isFinite(v.peakDb)) levels.push(v.peakDb);
  }
  return levels.sort((a,b)=>a-b);
}
// A stressed syllable may occur well after the first syllable. Require
// two voiced bins from the bounded span, not a single transient peak.
// This estimates a change in level only; it does not identify the voice.
export function sustainedFade(evidence,from,end,at) {
  if (!evidence || !Number.isFinite(from) || !Number.isFinite(end) ||
      !Number.isFinite(at) || end<=from || at-end<480) return false;
  const last=evidence.between(at-480,at).peakDb;
  if (!Number.isFinite(last)) return false;
  const levels=voicedLevels(evidence,from,end);
  return levels.length>=2 && levels.at(-2)-last>=6;
}

function riseFloor(evidence,end) {
  if (!evidence || end<3600) return;
  const tail=evidence.between(end-240,end);
  if (!tail.voice || tail.voicedMs<120 || !Number.isFinite(tail.peakDb)) return;
  const now=voicedLevels(evidence,end-240,end);
  if (now.length<2) return;
  const bed=voicedLevels(evidence,end-3600,end-400);
  const level=bed[Math.floor(bed.length*.7)];
  if (bed.length>=12 && now.at(-2)-level>=7) return level;
}
export function sustainedRise(evidence,end) {
  return riseFloor(evidence,end)!=null;
}

// A single stressed syllable in a broadcast can look like an entry.
// Recheck the very same 240 ms edge, then require fresh voiced energy
// beyond it. A second accent on an already loud phrase isn't a new voice.
export function foregroundContinues(evidence,start,end) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end<start+440) return false;
  const floor=riseFloor(evidence,start+240);
  if (floor==null) return false;
  const before=voicedLevels(evidence,start-960,start);
  if (before.filter(db=>db>=floor+5).length>=4) return false;
  return voicedLevels(evidence,start+360,end).some(db=>db>=floor+3);
}

// A last partial about ongoing sound may still be in flight when
// someone takes over. Require a rise over an established bed before
// this device pause and distinct loud voiced bins AFTER it. A pause,
// one click, or an old onset alone does not identify a new speaker.
export function riseAcrossPause(evidence,start,at=evidence?.at?.()) {
  if (!Number.isFinite(start) || !Number.isFinite(at) || !evidence) return false;
  if (at-start<160 || at-start>1200) return false;
  const level=riseFloor(evidence,start);
  if (level==null) return false;
  const from=Math.max(start,at-480);
  const live=evidence.between(from,at);
  if (!live.voice || live.voicedMs<160) return false;
  const levels=voicedLevels(evidence,at-80*Math.floor((at-from)/80),at);
  return levels.length>=2 && levels.at(-2)-level>=6;
}

export function observeRoom({tracker, localSpeakers=false, speakerTurns=false, speakerReview=false, wordSnapshot, followingSpeech, closedRun, focusedEnd, preserveMix=false, guardEnrollment=false, evidence, upload, listening, report, listeningForChange, waitingForResult, duringPlayback, onVoice, onBoundary, onStall, pauseAsr: requestPause, now = () => performance.now()}) {
  let closed=false, at=0, active, latest, owner, consumed, lastPlayback=-Infinity, playbackEpoch=0, playbackId;
  let lastRendered=-Infinity, replyStart=-Infinity;
  const turns=[], gallery=new Map(), cloud=new Map();
  const notify=e=>{try{listening?.(e);}catch{}};
  const log=e=>{try{report?.({stage:'ultra-room',...e});}catch{}};
  function unavailable() {
    if (closed) return;
    // A tracker failure is not a hang-up. A final partial packet may
    // already be in the filter when the next tracker.push throws.
    const pending=activity?.drain?.();
    close();
    if (pending?.length) upload?.(pending);
    notify({kind:'room',reference:'off',hint:'unavailable'});
    log({kind:'bypass'});
  }
  function number(local) {
    // Session and transcript presentation accept A through J. Never reuse
    // an existing label for a stranger, even after a long call.
    if (!gallery.has(local) && gallery.size<10) gallery.set(local,gallery.size+1);
    return gallery.get(local);
  }
  // Keep the speaker labels in this call only. A late identification may
  // annotate the original history item, never a different caller's words.
  const timedSuffix=new WeakMap();
  const messages=new WeakMap();
  let announced;
  const audio=new AudioWindow(24000);
  const voices=voiceWindows(tracker,audio);
  let lastHint=-Infinity, lastAttack=-Infinity, resetAt=0, observer;
  const probeMixMs=1200;
  let rawUntil=-1, lastProbe=-Infinity, yieldMix=false, near;
  const watchActivity=()=>speakerTurns && tracker.watchActivity?.({log,upload,onChange:activityChanged}) || null;
  let activity=watchActivity();
  const referenceClips=new Map();
  let referenceLocal, checking;
  // An early, long, answered turn can provide two independent checks
  // before the conversation has two clean turns. This starts the meter
  // only. It cannot promote the speaker into the room's paired reference.
  async function verifyReference(t,clip,prior,key=t.who.local) {
    const solo=prior?.background;
    if (!activity || checking===activity || referenceLocal || !clip ||
        clip.length<(solo ? 2400 : prior && tracker.embed ? 1200 : 3000)*32 ||
        (t.overlap && !prior) || t.parts || t.mixed || !t.who.reliable) return;
    const local=t.who.local, epoch=resetAt, meter=activity;
    const valid=()=>!closed && resetAt===epoch && activity===meter && !referenceLocal &&
      !t.mixed && !t.ignored && turns.includes(t) && (!owner || owner===key);
    checking=meter;
    try {
      if (prior && tracker.embed) {
        // One continuous segment can be several different voices. Check
        // the two non-overlapping spans against one another,
        // rather than against a centroid containing the whole room.
        const a=(await tracker.embed(solo ? clip.subarray(0,1200*32) : prior.pcm)).embedding;
        if (!valid()) return;
        const b=(await tracker.embed(solo ? clip.subarray(-1200*32) : clip)).embedding;
        if (!a.length || a.length!==b.length) return;
        const similarity=(x,y)=>x.reduce((n,v,i)=>n+v*y[i],0);
        const match=similarity(a,b);
        if (solo) {
          if (!valid() || !(match>=.62)) return;
          const distinct=c=>c.length===a.length && [a,b].every(v=>
            similarity(v,c)<.64 && match-similarity(v,c)>=.12);
          const c=(await tracker.embed(solo)).embedding;
          if (!distinct(c)) {
            // A single slice can already contain the next voice. Require
            // two earlier, disjoint slices of the *same* background to
            // agree and clear the same margin. Never overrule a match.
            if (!valid() || !prior.earlier || c.length!==a.length ||
                [a,b].some(v=>similarity(v,c)>=match)) return;
            const d=(await tracker.embed(prior.earlier.subarray(0,1500*32))).embedding;
            if (!valid()) return;
            const e=distinct(d) && (await tracker.embed(prior.earlier.subarray(1500*32))).embedding;
            if (!(e && distinct(e) && similarity(d,e)>=.65)) {
              // A short sample of a room with two voices can be close to
              // both of them. Ask whether the *prior* bed itself is stable
              // over two longer disjoint windows, with separation in both
              // directions. A foreground match or a stale positive always
              // vetoes this path. No ASR or response ever waits on it.
              const seam=prior.bedAt;
              if (!valid() || !Number.isFinite(seam) || clip.length!==2400*32 ||
                  [a,b].some(x=>similarity(x,c)>=.64)) return;
              const first=audio.slice(seam-6000,seam-3400);
              const second=audio.slice(seam-3200,seam-600);
              if (first.length!==2600*32 || second.length!==first.length) return;
              const f=(await tracker.embed(first)).embedding;
              if (!valid() || f.length!==a.length) return;
              const g=(await tracker.embed(second)).embedding;
              if (!valid() || g.length!==a.length) return;
              const bed=similarity(f,g);
              const cross=Math.max(...[a,b].flatMap(x=>[similarity(x,f),similarity(x,g)]));
              if (!(bed>=.76 && cross<.64 && match-cross>=.04 && bed-cross>=.18 &&
                    (match+bed)/2-cross>=.12)) return;
              log({kind:'reference',via:'paired-bed'});
            }
          }
        } else if (!(match>=(prior.answered ? .68 : .76))) {
          // In a mixture, both samples can contain quieter speech. A
          // weaker match needs a margin to a third, independent sample.
          if (!valid() || !prior.middle || !(match>=.62)) return;
          const other=(await tracker.embed(prior.middle)).embedding;
          if (other.length!==a.length || ![a,b].every(v=>match-similarity(v,other)>=.12)) return;
        }
      } else {
        if (!tracker.verifyWindow) return;
        const first=await tracker.verifyWindow(clip.subarray(0,1500*32));
        if (!first || first!==local || !valid()) return;
        const last=await tracker.verifyWindow(clip.subarray(-1500*32));
        if (last!==local) return;
      }
      if (!valid()) return;
      referenceLocal=key;
      if (prior && tracker.embed) t.verifiedTail=true;
      referenceClips.clear();
      activity.enroll(prior?.pcm && tracker.embed ? Buffer.concat([prior.pcm,clip]) : clip);
    } catch { /* Waiting for two clean turns still works. */ }
    finally {if (checking===meter) checking=undefined;}
  }
  function currentVoice(start) {
    const voice=activity?.current(start,at);
    // Silence also gives a low reference score. It cannot confirm that a
    // second speaker took over, or release an answer during a correction.
    if (voice==='other' && evidence && evidence.between(Math.max(start,at-480),at).voicedMs<80) return;
    return voice;
  }
  function activityChanged() {
    if (!closed && active && currentVoice(active.start)) onVoice?.();
  }
  // A second final may finish the caller's question after the reply
  // has started. If Ultra kept that reply, its acoustic reference still
  // applies to that playback only. Do not enrol the ignored fragment.
  function keptReply(t) {
    if (!playbackId || !t?.ignored || !t.overlap || t.epoch!==playbackEpoch ||
        t.activity!=='reference' || !t.person || t.sections || tentativeSpeech(t) ||
        t.end>at || at-t.end>12000 || turns.at(-1)!==t) return false;
    const prior=turns.at(-2);
    return prior?.replyId===playbackId && prior.person===t.person &&
      prior.start>=resetAt && !prior.handoff && !prior.parts && !prior.mixed &&
      !prior.sections && !tentativeSpeech(prior);
  }
  // A missing span between recognition items isn't necessarily a pause.
  // Beyond normal segmentation jitter, keep the *actual* timestamps only
  // if the prior edge already carried on and both sides of the gap are
  // voiced. Never bridge a new loud onset, infer words or join speakers.
  function pickupContinuity(left,right) {
    const gap=right.start-left.end;
    if (gap<=320) return gap>=0;
    if (gap>800 || !left.openEdge || right.rise>=6) return false;
    try {
      const span=evidence.between(left.end,right.start);
      return span.voice && span.voicedMs>=gap*.60 &&
        evidence.between(left.end,left.end+140).voicedMs>=60 &&
        evidence.between(right.start-140,right.start).voicedMs>=60;
    } catch { return false; }
  }
  // At a speaker cut the *last* few words alone may sound like a new
  // request. Show the observed clock sequence to the same model. This
  // is a projection of contiguous pickup boundaries only: no inference
  // that alternating voices are a programme, or that any voice owns V.
  function exchangeClock(t, project=false) {
    if (!guardEnrollment || closed || !t || !followingSpeech || !speakerTurns || !evidence ||
        t!==latest || t!==turns.at(-1) || t.end>at || at-t.end>5000) return;
    const rows=[];
    for (let i=turns.length-1;i>=0 && rows.length<6;i--) {
      const x=turns[i], next=rows.at(-1);
      if (x.start<Math.max(resetAt,at-20000) || x.end<=x.start || x.end>at ||
          x.replyId || x.answered || x.playing || x.overlap || x.handoff ||
          x.mixed || x.parts || x.contrast || x.island || x.filteredFor || tentativeSpeech(x) ||
          next && !pickupContinuity(x,next)) break;
      // Reading a clock must not itself give anyone a new speaker ID.
      if (!Number.isSafeInteger(x.person) || x.person<1 || x.person>26) break;
      rows.push(x);
    }
    // Two adjacent, independently numbered voices already carry
    // timing information if audio demonstrably continues past BOTH
    // of them. Do not throw that context away until the third final:
    // the next fragment can still be buffered inside recognition.
    const livePair=rows.length===2 && t.start-rows[1].end<=320 && at-t.end>=480 && at-t.end<=2200 &&
      rows.every(x=>x.openEdge) && t.end-rows[1].start>=3000;
    if ((!livePair && rows.length<3) || rows.filter(x=>x.openEdge).length<2 ||
        rows.every(x=>x.person===t.person)) return;
    rows.reverse();
    const start=rows[0].start;
    try {
      if (livePair) {
        const after=evidence.between(t.end,at);
        if (!after.voice || !(after.voicedMs>=(at-t.end)*.45)) return;
      }
      const mix=evidence.between(start,t.end);
      if (!mix?.voice || !(mix.voicedMs>=(t.end-start)*.25)) return;
    } catch { return; }
    // An earlier request may still be undecided, so "contrast" (which
    // requires a declined turn) is not available. A sustained level change
    // after an entire reference interval is a real microphone observation
    // nonetheless. Retain timing for Ultra but don't let an independent
    // pickup view, blind to the change, discard its answer. No enrolment,
    // speaker authority, tool proposal, or assumption of who is speaking.
    const prior=rows.at(-2);
    // Waiting for a previous turn can join two otherwise independent
    // finals in the dialogue. A lossless join must not erase an already
    // measured handover. Do not generalize this to provider sections,
    // revised transcripts, or a join across more than these two spans.
    const pair=t.sections?.length===2 && t.prefix?.at(-1)===prior &&
      t.sections[0].person===prior.person && t.sections[1].person===t.person &&
      t.sections[1].text===t.text && t.sections[0].text===t.combined?.slice(0,-t.text.length) &&
      t.sections[0].text.trim()===(prior.combined??prior.text).trim();
    const shift=prior && t.clearStart && t.person!==prior.person && t.rise>=6 &&
      t.end-t.start>=2400 && prior.end-prior.start>=4000 && t.start-prior.start>=4000 &&
      prior.start>=t.sampleAfter && !prior.sections && (!t.sections || pair) && !t.streaming;
    if (project && shift) return;
    // Only raw, bounded observations. Do not repeat the joined
    // transcript or any previous assistant exchange in this projection.
    if (project && rows.every(x=>typeof x.text==='string' && x.text.trim()))
      return rows.map(x=>({声线:x.person,起:x.start-start,止:x.end-start,拾音:x.text.slice(-280)}));
    if (project) return;
    const sec=ms=>Math.round((ms-start)/100)/10;
    const clock=rows.map(x=>String.fromCharCode(64+x.person)+' '+sec(x.start)+'–'+sec(x.end)+'秒').join('、');
    if (shift) return clock+'；末段换了声线，与此前四秒相比响约'+Math.round(t.rise)+'分贝';
    return livePair ? clock+'；在最后的字之后麦克风又收到约'+Math.round((at-t.end)/100)/10+'秒人声，还没有这部分的转写' : clock;
  }
  function onlyBackground() {
    if (closed || !referenceLocal || !activity?.suppressed?.(at)) return false;
    const mix=evidence?.between(at-480,at);
    return Boolean(mix?.voice && mix.peakDb>=-36);
  }
  // Silence in the delayed separator just before somebody speaks is not
  // evidence against this voice. Before *starting* isolation on a playing
  // reply, require actual speech across the room's background window, and
  // compare raw and separated power on the same samples. A fresh onset
  // after a gap goes straight to ASR without waiting for the worker.
  // The independent overlap / speaker-end observers remain live.
  function competingSpeech() {
    if (!onlyBackground()) return false;
    if (!preserveMix || !guardEnrollment) return true;
    const from=at-BACKGROUND_MS;
    if (from<resetAt || !activity.balance) return false;
    const width=BACKGROUND_MS/3;
    try {
      for (let i=0;i<3;i++) {
        if (!evidence.between(from+i*width,from+(i+1)*width)?.voice) return false;
      }
      return activity.balance(from,at,(a,b)=>audio.slice(a,b))==='weak';
    } catch { return false; } // Missing time-aligned audio cannot start a filter.
  }
  // A noisy call can start long before a caller reference is available.
  // Compare sustained voiced levels, not a click, a word or a name. Only
  // report this measurement to Ultra. It cannot mute or authorize anyone.
  function levelChange(t) {
    if (!speakerTurns || !evidence || referenceLocal || t.handoff || t.playing || t.overlap ||
        t.parts || t.mixed || t.start-resetAt<4000 || t.end-t.start<800 || t.end>at) return;
    function level(from,to,min) {
      const db=[];
      for(let s=from;s+100<=to;s+=100){
        const v=evidence.between(s,s+100);
        if (v?.voicedMs>=40 && Number.isFinite(v.peakDb)) db.push(v.peakDb);
      }
      if (db.length>=min) return db.sort((a,b)=>a-b)[Math.floor(db.length*.65)];
    }
    // Speaker labels can change well after the new voice became audible.
    // Use the independently measured onset only for acoustic comparisons.
    // The transcript and both ASR boundaries remain unmodified.
    const onset=lastAttack>=Math.max(t.start-800,t.sampleAfter,resetAt+4000) &&
      lastAttack<=t.start+240 ? lastAttack : t.start;
    const before=level(onset-4000,onset,12);
    const current=level(onset,Math.min(t.end,onset+4000),5);
    const prev=turns.at(-1);
    // A recognizer can deliver one continuous stretch from the same
    // microphone as consecutive finals. Its packet size must not erase
    // a real level change. Measure only an uninterrupted, unanswered bed:
    // stay on one recognizer epoch and never concatenate transcripts.
    const priorBed=()=>{
      if (prev.end-prev.start>=4000) return true;
      if (!guardEnrollment || t.end-t.start<1200 || !prev.code || prev.sections ||
          prev.playing || prev.overlap || prev.handoff || tentativeSpeech(prev)) return false;
      let edge=prev.start, speech=prev.end-edge;
      for (let i=turns.length-2;i>=0 && speech<4000;i--) {
        const p=turns[i];
        if (p.start<resetAt || p.start>=p.end || p.end>edge || edge-p.end>240 ||
            p.person!==prev.person || p.code!==prev.code || p.mixed || p.parts || p.sections ||
            !p.ignored || p.replyId || p.playing || p.answered || p.overlap ||
            p.handoff || tentativeSpeech(p)) break;
        speech+=p.end-p.start;
        edge=p.start;
      }
      return speech>=4000;
    };
    const changed=prev?.ignored && priorBed() && t.start-prev.end<=600 && t.start>=prev.end &&
      t.person && prev.person && t.person!==prev.person && !prev.mixed && !prev.parts;
    let gain=current-before;
    // The ASR can move a speaker boundary by a frame. A 100ms grid can
    // then group the same syllable peaks very differently. On a genuine
    // handover, seek agreement across the five 20ms phases AND a gain in
    // average voiced power away from the potentially mixed leading edge.
    if (guardEnrollment && changed && t.clearStart && onset>=resetAt+4400 &&
        t.end-onset>=2400 && Number.isFinite(gain) && gain<6) {
      const phases=[];
      for (let shift=0;shift<100;shift+=20) {
        const delta=level(onset+shift,Math.min(t.end,onset+4000),5)-
          level(onset-4000+shift,onset,12);
        if (Number.isFinite(delta)) phases.push(delta);
      }
      const power=(start,end)=>{
        let sum=0,n=0;
        for(let i=start;i+40<=end;i+=40){
          const sample=evidence.between(i,i+40);
          if (sample?.voicedMs>=20 && Number.isFinite(sample.peakDb)) {
            sum+=10**(sample.peakDb/10); n++;
          }
        }
        if (n>=12) return 10*Math.log10(sum/n);
      };
      if (phases.filter(d=>d>=4).length>=4) {
        const db=Math.round(power(onset,Math.min(t.end,onset+4000))-power(onset-4400,onset-400));
        if (db>=6) gain=Math.min(db,Math.max(...phases));
      }
      // Comparing peaks in 100 ms bins can put a stressed 20 ms
      // syllable into most of the baseline bins. A late diarizer cut
      // can also include the new onset in the end of that baseline.
      // For an already verified speaker change only, compare actual
      // voiced frames away from the join. Require the middle, upper
      // quintile AND power to agree, with speech on both halves.
      if (gain<6 && prev.end-prev.start>=4400 && onset-4400>=prev.start) {
        function profile(from,to) {
          const db=[];
          let left=0,sum=0;
          for (let i=from;i+20<=to;i+=20) {
            const frame=evidence.between(i,i+20);
            if (!(frame?.voicedMs>=20) || !Number.isFinite(frame.peakDb)) continue;
            db.push(frame.peakDb);
            if (i<(from+to)/2) left++;
            sum+=10**(frame.peakDb/10);
          }
          if (left<12 || db.length-left<12) return;
          db.sort((a,b)=>a-b);
          return [db[Math.floor(db.length*.5)],db[Math.floor(db.length*.8)],10*Math.log10(sum/db.length)];
        }
        const bed=profile(onset-4400,onset-400);
        const live=profile(onset,Math.min(t.end,onset+4000));
        if (bed && live) {
          const delta=Math.min(...live.map((v,i)=>v-bed[i]));
          if (delta>=6) gain=Math.floor(delta);
        }
      }
    }
    if (gain>=6 || onset===lastAttack && gain>=4) {
      t.rise=gain;
      if (changed) {
        t.contrast=true;
        t.onset=onset;
        // This comparison belongs to one adjacent pair only. It is not
        // a persistent label and cannot transfer to another ASR socket.
        prev.quieter=true;
      }
    }
  }
  function reference(t) {
    if (!activity || !t || t.parts || t.mixed || tentativeSpeech(t)) return;
    t.activity=activity.relation(t.start,t.end);
    if (t.activity) log({kind:'activity',via:t.activity});
  }
  // A renewed ASR can assign the room's previous number to a different
  // voice. Tell Ultra what the separator heard on this final as well.
  // This is display evidence only, never a new identity or a mute.
  function balance(t) {
    if (!referenceLocal || !activity?.balance || !activity.isolating(at) || t.parts || t.mixed ||
        t.handoff || tentativeSpeech(t) || t.start<Math.max(resetAt,at-24000) ||
        t.end>at || at-t.end>2400 || !t.person || t.activity==='other') return;
    try {
      const level=activity.balance(t.start,t.end,(a,b)=>audio.slice(a,b));
      const prev=turns.at(-1);
      const contrast=prev?.balance==='weak' && prev.start>=resetAt && prev.end<=t.start &&
        t.start-prev.end<=800 && prev.person!==t.person;
      if (level==='weak' && t.activity!=='reference' ||
          level==='clear' && (contrast || !owner && t.activity==='reference') &&
          t.person!==gallery.get(referenceLocal) && !t.filteredFor) {
        t.balance=level;
        log({kind:'activity',via:level});
      }
    } catch { /* expired or unavailable audio leaves the original cues intact */ }
  }
  // A definite transition away from the caller can release a read-only
  // reply. Unknown or conflicting evidence must still allow corrections.
  function crossed(t,final) {
    if (!activity || !owner || !t || t.parts || t.sections || t.mixed || tentativeSpeech(t)) return;
    const relation=final ? latest?.activity : active && currentVoice(active.start);
    if (t.activity==='reference' && (relation==='other' || relation==='reference'))
      return relation==='other';
  }
  // A single source of ASR pause requests per call. The older checks
  // stay available when the observer is absent or cannot keep up.
  const pauseAsr=requestPause && ((...args)=>!observer && requestPause(...args));
  // An actual exchange can span two acoustic windows. Only recently
  // accepted speaker evidence counts. Cloud zero is an unassigned cluster.
  // With local-only attribution, never count an unconfirmed draft as a turn.
  function exchangeSince(since) {
    let first;
    for (const turn of turns) {
      if (turn.end<=since || tentativeSpeech(turn)) continue;
      for (const p of turn.parts??[turn]) {
        const id=localSpeakers ? p.localReference && p.person : p.code;
        if (!(id>0 && p.end>since)) continue;
        first??=id;
        if (id!==first) return true;
      }
    }
    return false;
  }
  // Share the short-gap evidence window. Keep attribution history available
  // even after the room has gone back to one caller.
  const recentExchange=()=>!closed && exchangeSince(Math.max(resetAt,at-12000));
  // The room may open on one long monologue or two shorter asides.
  // Only earlier accepted spans that Ultra declined count here.
  function continuingAside() {
    if (!speakerTurns || referenceLocal || !latest?.ignored || !latest.person ||
        latest.start<resetAt || latest.mixed || latest.parts || latest.overlap || latest.handoff ||
        at-latest.end>=16000) return false;
    if (latest.end-latest.start>=2*BACKGROUND_MS) return true;
    const prev=turns.at(-2);
    return Boolean(prev?.ignored && prev.person===latest.person && prev.start>=resetAt &&
      !prev.mixed && !prev.parts && !prev.overlap && !prev.handoff &&
      latest.end-latest.start>=BACKGROUND_MS && prev.end-prev.start>=BACKGROUND_MS &&
      latest.start>=prev.end && latest.start-prev.end<=800);
  }
  const otherVoice=()=>referenceLocal && currentVoice(at-600)==='other';
  // A long draft of background speech can stretch over the next louder
  // voice. Only consider the microphone onset after a measured contrast
  // or an independently verified return to the background. Never turn
  // the draft into committed text here.
  function mayFlushOnset(t) {
    if (!t) return true;
    return Boolean(speakerTurns && t.stream && !t.stream.words?.length && !t.parts && !t.mixed &&
      !t.boundary && !t.pauseSent && !t.handoff && at-t.start>=BACKGROUND_MS &&
      (latest?.contrast || otherVoice() || continuingAside()) &&
      currentVoice(at-600)!=='reference');
  }
  // A local end can ask this same ASR stream to commit its current input.
  // Never cache the event for another draft or finalize words ourselves.
  function earlyEnd(edge) {
    const t=active;
    if (closed || edge.stop<=resetAt || edge.at>at || at-edge.at>80 || t?.boundary) return;
    // Require the existing segmentation worker to have observed speech
    // ending inside continuing sound. A normal quiet gap, a new speaker ID
    // or a fall in target probability alone cannot start isolation.
    if (activity && !edge.gap && !edge.rise && edge.at-edge.stop>=640 &&
        activity.relation(edge.stop-1440,edge.stop)==='reference' &&
        activity.ended(edge.stop,at)) {
      const ongoing=activity.isolating(at);
      activity.overlap(at);
      // Once isolated, the original speaker's silence is audible to ASR.
      if (ongoing) return;
    }
    if (edge.rise) {
      if (edge.at!==at || edge.stop!==at || split || !latest ||
          !(exchangeSince(resetAt) || otherVoice() || continuingAside()) ||
          activity?.isolating(at) || !mayFlushOnset(t)) return;
      const after=Math.max(resetAt,lastHint,latest.end);
      if (at-after<BACKGROUND_MS) return;
      lastAttack=at;
      if (!requestPause(at,at,'speaker-end',{unreported:!t,after})) return;
      lastHint=at;
      log({kind:'endpoint',via:'speaker-end',ms:0,basis:'onset'});
      return;
    }
    const draft=t?.stream && edge.stop>t.start && t.stream.text?.trim()===t.text ? t.stream : null;
    let continued;
    let timed=speakerTurns && draft ? measuredTail(draft) : undefined;
    // An auxiliary revision may invalidate an earlier match as well as
    // provide a newer one. Do not mutate or republish an ASR event.
    if (wordSnapshot && speakerTurns && draft && !draft.words?.length && !t.handoff &&
        !t.mixed && !t.parts && !draft.pendingSplit && !draft.definite) {
      const anchor=wordSnapshot(draft,at);
      // A measured short gap in sustained, changing sound can precede
      // the next person. The second detector is evidence of activity
      // near that gap, not of what was said, who spoke, or a text end.
      if (edge.brief && anchor?.activity && roomAnchor({...draft,anchor}) &&
          anchor.activity.start_time>=anchor.end_time && anchor.activity.start_time<edge.stop &&
          anchor.activity.end_time>anchor.activity.start_time && anchor.activity.end_time<=at &&
          at-t.start>=2*BACKGROUND_MS && at-lastHint>=BACKGROUND_MS &&
          anchor.start_time>=Math.max(resetAt,lastHint,latest?.end??0) &&
          matchesSpeakerEnd(edge,{words:[anchor.activity]})) {
        continued=recentExchange() || continuingAside() || otherVoice() ||
          (latest && (latest.overlap || latest.ignored || latest.replyId) && at-latest.end<=16000);
      }
      const fresh=measuredTail({...draft,anchor});
      if (fresh && (!timed || fresh.end_time!==timed.end_time)) log({kind:'alignment',via:'refreshed'});
      timed=fresh;
    }
    const matched=draft && matchesSpeakerEnd(edge,timed ? {words:[timed]} : draft);
    if (timed) log({kind:'alignment',via:matched?'edge-match':'edge-reject'});
    // A brief gap can rescue an open exchange just before the next
    // voice enters. Leave short fragments and undrafted audio to ASR.
    if (edge.brief && (!t || t.pauseSent || !(continued ||
        matched && edge.at-t.start>=2000 && recentExchange()))) return;
    const after=Math.max(resetAt,lastHint);
    // A pause may already have closed the stream's previous utterance.
    // A residual gap between utterances must not move the recognition
    // clock a second time. The normal two-second spacing is waived only
    // for a measured gap with an open draft. Never hold microphone audio.
    if (at-lastHint<2000 && !(edge.gap && !edge.brief && t)) return;
    // A delayed final for the first speaker can arrive after a second
    // phrase was already captured. For that phrase there is no draft
    // to match. Only a sustained stop *after* the last accepted audio
    // can flush it. A conflicting draft must not take this path.
    const unreported=!t && latest && !edge.gap && edge.at-edge.stop>=640 &&
      edge.stop-Math.max(after,latest.end)>=480;
    // A LiveTranslate draft advances with the uploaded PCM cursor, not a
    // word boundary. Only a measured, sustained stop over ongoing sound
    // can request a pause here. It can never turn a draft into a final.
    const measured=speakerTurns && !edge.gap && t?.stream && !t.stream.words?.length &&
      edge.at-edge.stop>=640 && edge.stop-Math.max(t.start,after,latest?.end??0)>=480;
    if (edge.gap) {
      // After overlapping speech the ASR may go several seconds without
      // publishing a draft. A real gap can flush that pending audio. It
      // must follow new speech, and grants no evidence to unrelated words.
      if (edge.stop-after<480) return;
    } else {
      if (!matched && !unreported && !measured) return;
      // The recognizer can decline a pause. Re-arm only after new words
      // and a distinct stop, never because an old partial was reissued.
      if (t?.pauseSent && !(t.endEvidence && edge.stop>lastHint &&
          (timed ?? t.stream.words?.at(-1))?.start_time>lastHint)) return;
    }
    if (!requestPause(at,edge.stop,'speaker-end',{gap:edge.gap,unreported,measured,after,...(continued && {continued:true})})) return;
    lastHint=at;
    if (matched && !continued) {
      t.pauseSent=true;
      t.endEvidence=edge;
      if (timed) log({kind:'alignment',via:measured || edge.gap && !edge.brief ? 'agreement' : 'endpoint'});
    }
    if (continued) log({kind:'alignment',via:'activity-gap'});
    log({kind:'endpoint',via:'speaker-end', ms:Math.round(at-edge.stop),
      basis:continued ? 'activity' : edge.brief ? 'exchange' : edge.gap ? 'gap' : unreported ? 'unreported' : measured ? 'measured' : 'word'});
  }
  // The recognizer sometimes delivers several final voices and the start
  // of its next sentence in the same packet. Its last speaker can already
  // be a syllable or more beyond that split. Only link across a continuous
  // voice measured *on both sides* of the split, never just because the mic
  // is still loud. Ordinary single-speaker finals take the normal path.
  let split;
  function clearSplit() {
    clearTimeout(split?.timer);
    split=undefined;
  }
  function flushSplit() {
    if (!split) return;
    const {prefix,draft}=split;
    clearSplit();
    log({kind:'continued',via:'released'});
    onStall(draft ? [...prefix,draft] : prefix);
  }
  function armSplit(ms) {
    clearTimeout(split.timer);
    split.timer=setTimeout(flushSplit,ms);
    split.timer.unref?.();
  }
  function assemble(packet,finalEnd,voiced) {
    if (closed || !observer?.covers || !onStall || consumed) return packet;
    const current=packet.filter(u=>u.end_time>finalEnd);
    const finals=current.filter(u=>u.definite===true);
    const tail=finals.at(-1);
    const drafts=current.filter(u=>!u.definite && u.text?.trim());
    const next=drafts[0];
    if (!split) {
      if (finals.length<2 || !active?.stream || active.boundary ||
          finals.some(u=>!u.text?.trim() || speakerCode(u)==null) ||
          new Set(finals.map(speakerCode)).size<2) return packet;
      const end=tail.end_time, last=tail.words?.at(-1)?.end_time;
      // Provider spans can trail the last word by the VAD window or
      // longer. Measure both sides of the word on the microphone clock,
      // but require a full VAD window of new audio beyond the span too.
      // A single draft may span an entire earlier reply. Only the
      // measured interval must clear the playback and echo tail.
      const afterPlayback=Math.max(lastPlayback,active.overAt??-Infinity)+700;
      if (!(last<=end && last-800>=Math.max(resetAt,tail.start_time,afterPlayback) && at-last>=800 && at-end>=400 &&
            observer.covers(last-800,at) && voiced(end,at))) return packet;
      if (finals.some(u=>u.end_time>end)) return packet;
      split={prefix:finals,end};
      // At most one recognition update for audio already captured. Once
      // a real suffix arrives, bound the entire join even if drafts keep
      // arriving. No draft can reset its deadline or commit its own words.
      armSplit(320);
      log({kind:'continued',via:'split'});
    }
    const {end,prefix}=split;
    // Usually ASR repeats the entire history. A newer incremental final
    // may omit it. Keep the confirmed prefix exactly once in either case.
    const repeated=finals.filter(u=>u.end_time<=end || (u.start_time??0)<end);
    if (repeated.length && (repeated.length!==prefix.length || repeated.some((u,i)=>{
      const p=prefix[i];
      return u.start_time!==p.start_time || u.end_time!==p.end_time ||
        u.text!==p.text || speakerCode(u)!==speakerCode(p);
    }))) {
      // New authoritative segmentation invalidates the old one. Never
      // prepend stale words to a replacement or revive them from a timer.
      clearSplit();
      log({kind:'continued',via:'released'});
      return packet;
    }
    const replay=repeated.length ? packet : [...prefix,...current];
    if ((tail && tail.end_time>end) || drafts.length>1 || (next && !(next.start_time>=end &&
        next.start_time-end<160 && next.words?.some(w=>w.end_time>end) &&
        (speakerCode(next)==null || speakerCode(next)===speakerCode(prefix.at(-1)))))) {
      clearSplit();
      log({kind:'continued',via:tail?.end_time>end && tail.text?.trim()?'joined':'released'});
      return replay;
    }
    if (!next) return [];
    if (!split.draft) armSplit(3200);
    split.draft=next;
    // Keep updating the caption and the acoustic endpoint detector. A
    // multi-voice final will still carry all original ASR speaker spans.
    return [{...next,pendingSplit:true,start_time:prefix[0].start_time,text:prefix.map(u=>u.text).join('')+next.text}];
  }
  // Restart only on live mic input. During catch-up the existing ASR-only
  // path owns pauses. A fresh worker starts at the next frame, never replays
  // the backlog and takes over only on its first timely acknowledgement.
  let worker, retryAt=Infinity, backoff=1000, paceAt=0, surplus=0, generation=0;
  function noEnds() {
    generation++;
    const failed=worker;
    observer=worker=undefined;
    failed?.close();
    paceAt=now();
    surplus=0;
    retryAt=paceAt+backoff;
    backoff=Math.min(30000,backoff*2);
    log({kind:'end-unavailable'});
    flushSplit();
  }
  // A pair detected on the original mix can precede both the next
  // transcript and the end of either voice. It cannot identify a caller.
  // Require independent, contemporaneous evidence of our reference.
  function simultaneous(end) {
    if (!speakerTurns || !referenceLocal || !activity || end>at || at-end>=160 ||
        end-resetAt<1200 || activity.isolating(at) || !evidence?.between(end-320,end).voice) return;
    const live=currentVoice(end-600);
    if (live==='other' || live!=='reference' &&
        activity.relation(end-1200,end-200)!=='reference') return;
    activity.overlap(at);
  }
  function startEnds(offsetMs) {
    const id=++generation;
    const current=()=>!closed && generation===id;
    try {
      const next=tracker.watchEnds({
        offsetMs,
        onEdge:edge=>{ if (current() && observer) earlyEnd(edge); },
        onOverlap:end=>{ if (current() && observer) simultaneous(end); },
        onUnavailable:()=>{ if (current()) noEnds(); },
        onReady:()=>{
          if (!current() || !worker) return;
          if (!observer) log({kind:'end-recovered'});
          observer=worker;
          backoff=1000;
        },
      });
      if (!current()) return next?.close();
      worker=next;
      if (id===1) observer=worker;
    } catch { if (current()) noEnds(); }
  }
  if (requestPause && tracker.watchEnds) startEnds(0);
  function feedEnds(frame) {
    if (!worker && retryAt!==Infinity) {
      const time=now();
      surplus=Math.max(0,surplus+frame.length/32-(time-paceAt));
      paceAt=time;
      if (surplus>=160) {
        // Avoid spawning mid-burst, even if the retry deadline elapsed.
        retryAt=Math.max(retryAt,time+320);
        surplus=0;
      }
      if (time>=retryAt) startEnds(at-frame.length/32);
    }
    try { worker?.push(frame); } catch { noEnds(); }
  }
  // #32 final-window check. Only annotate a known voice, never reverse a
  // playback decision or use this short sample to train the caller reference.
  async function backfill(t) {
    if (t.tagged || !tracker.verifyWindow || !t.id || t.who.local ||
        t.end-t.start<400 || t.end-t.start>8000 || t.end>at) return;
    try {
      const parts=tracker.overlaps(t.start,t.end);
      if (parts.some(x=>x.segment.ambiguous || x.segment.speakerId)) return;
      const local=await tracker.verifyWindow(audio.slice(t.start,t.end));
      if (closed || !local || !turns.includes(t) || t.tagged ||
          parts.some(x=>x.segment.ambiguous || x.segment.speakerId && x.segment.speakerId!==local)) return;
      t.verified=local;
      tag(t);
    } catch { /* an optional label must not interrupt the live path */ }
  }
  // ASR cluster numbers live in their own namespace. Match them to
  // anonymous local voices once. One local segment (for example, no pause
  // between callers) must never collapse two different ASR clusters.
  // A cloud label can arrive before there is enough audio for a local
  // embedding. Move that reservation to the matching voice without
  // consuming another letter or rewriting any previously paired voice.
  function bindLocal(code,local) {
    // The embedding may arrive after renewal cleared the old cloud map.
    // Transfer the original reservation from the call-local gallery.
    if (!local || gallery.has(local)) return;
    const key='asr:'+code;
    const reserved=gallery.get(key);
    if (!reserved) return;
    gallery.delete(key);
    gallery.set(local,reserved);
  }
  let cloudEpoch=0;
  function assign(code,local,split=false,segment) {
    if (code==null) return local ? number(local) : undefined;
    const epoch=Math.floor(code/100);
    if (epoch!==cloudEpoch) {
      // The call-local gallery survives. Only the provider's bindings expire.
      cloud.clear();
      cloudEpoch=epoch;
    }
    // A fresh connection can assign the same provider numbers to different
    // voices. This also applies when two short spans share a single packet.
    if (epoch && !local && !cloud.has(code)) return;
    if (cloud.has(code)) {
      if (!split) bindLocal(code,local);
      return cloud.get(code);
    }
    // A short unclassified fragment can arrive with zero in a 1-based stream.
    if (!split && code%100===0 && local && gallery.has(local)) return gallery.get(local);
    let id=local && gallery.get(local);
    if (!id || [...cloud.values()].includes(id)) {
      // After renewal, do not map two distinct, dated ASR speakers back
      // to a single uninterrupted local segment. Only a second confirmed
      // slot on this very socket can reserve another label. A short split
      // or an unknown slot cannot consume the call's finite gallery.
      if (epoch && id && (split || segment==null || !turns.some(t=>
          t.who?.reliable && (t.who.segment===segment || owner===local && t.answered) && t.who.local===local &&
          t.code%100>0 && cloud.get(t.code)===id))) return;
      id=number(local && !gallery.has(local) ? local : 'asr:'+code);
    }
    if (id) cloud.set(code,id);
    return id;
  }
  function localReference(t) {
    return localSpeakers && t?.who?.reliable && t.who.local && !t.playing &&
      !t.overlap && !t.parts && !t.mixed && !tentativeSpeech(t);
  }
  function person(t) {
    if (closed) return;
    if (t?.person) return t.person;
    const local=t?.who?.local ?? t?.verified;
    if (!local) return;
    // Until the next final this could be an already numbered ASR voice.
    // Keep the draft unlabeled; its words still reach Ultra immediately.
    if (t===active && !gallery.has(local) &&
        [...cloud.keys()].some(code=>gallery.has('asr:'+code))) return;
    return number(local);
  }
  // A fresh detection in the separated mix belongs only to that span.
  // It does not prove whose words were transcribed. Keep it distinct
  // from the ASR label and from a clean reference match.
  const sourceCue=t=>t.balance || t.activity || (t.presentInMix ? 'present' : undefined);
  // Display and model projection only. Audio focus, pairing, speaker
  // changes, permissions and timing continue to use the original slots.
  const visible=t=>t?.review && !t.mixed ? t.review.person : person(t);
  function spans(t) {
    // A waiting turn may be joined with an already heard aside. Preserve
    // a measured contrast on the exact confirmed span, not the new speaker.
    const foreground=guardEnrollment && t.contrast && t.start>=resetAt && !t.combined &&
      !t.mixed && !t.handoff && !tentativeSpeech(t) && Number.isFinite(t.rise);
    return t.sections ?? t.parts ?? [{text:t.combined??t.text,person:person(t),mixed:t.mixed,
      ...(t.review && {review:t.review}),
      ...(foreground && {foregroundDb:Math.round(t.rise)}),
      ...(sourceCue(t) && !t.mixed && !tentativeSpeech(t) ? {activity:sourceCue(t)} : {}),
      ...(t.filteredFor && !t.mixed && !tentativeSpeech(t) ? {filteredFor:t.filteredFor} : {}),
      ...(t.streaming ? {streaming:true} : {})}];
  }
  // A long ASR span may still contain several voices. Verify short
  // windows while the ASR draft is growing, without waiting at the final.
  // Only established local voices count. We do not invent a word boundary.
  function sample(t,until=t.end) {
    if (!tracker.verifyWindow || gallery.size<2 || t.parts || t.timed ||
        t.mixed && (active!==t || !onBoundary || !multiple())) return;
    const end=Math.min(at,until);
    if (end-t.start<1300 || end-(t.sampleEnd??-Infinity)<500) return;
    const windows=t.windows??=[];
    const check=async start=>{
      try {
        const voice=await tracker.verifyWindow(audio.slice(start,start+1300));
        if (closed || !voice || !gallery.has(voice) || t.parts || t.timed ||
            (active!==t && !turns.includes(t))) return;
        if (t.mixed && active!==t) return;
        windows.push({start,person:gallery.get(voice)});
        windows.sort((a,b)=>a.start-b.start);
        if (t.mixed) return checkWindows(t);
        const ids=new Set(windows.map(w=>w.person));
        for (const id of ids) {
          const first=windows.filter(w=>w.person===id);
          if (first.length<2) continue;
          const edge=Math.min(...first.map(w=>w.start))+1300;
          const last=windows.filter(w=>w.person!==id && w.start>=edge);
          const other=last.find((w,i)=>last.some((v,j)=>j!==i && v.person===w.person));
          if (!other) continue;
          t.mixed=[id,other.person];
          if (t.id) tag(t);
          break;
        }
      } catch { /* no reliable second voice */ }
    };
    // Sample on the microphone timeline, not at packet boundaries.
    // A delayed first partial can cover several seconds. Inspect the
    // opening once and jump to the current window without a burst.
    const latest=end-1300;
    const aligned=t.start+Math.floor((latest-t.start)/500)*500;
    if (!t.sampleEnd && end-t.start>=2600) void check(t.start);
    t.sampleEnd=aligned+1300;
    void check(aligned);
  }
  function preview() {
    if (!active || closed) return;
    active.who=identify(active,tracker);
    sample(active);
    const next=person(active);
    if (next!==announced) {
      announced=next;
      notify({kind:'active',person:next});
    }
  }
  function endPreview() {
    active=null;
    if (announced) notify({kind:'active'});
    announced=undefined;
  }
  if (tracker instanceof OnlineSpeakerTracker) {
    const onEvent=tracker.onEvent;
    tracker.onEvent=e=>{
      onEvent.call(tracker,e);
      if (closed || e.type!=='identified') return;
      preview();
      for (const t of turns) {
        if (!t.id || t.parts || t.timed || t.who.local || at-t.end>5000) continue;
        try {
          t.who=identify(t,tracker);
          if (t.person && t.code!=null) bindLocal(t.code,t.who.local);
          tag(t);
        } catch {unavailable();return;}
      }
    };
  }
  // A caller can speak, wait through another voice, and only then receive
  // V's first answer. Corroborate the answered voice against an earlier
  // separate turn on this same socket. Neither a cloud slot nor the
  // unanswered sample can pair the room or grant speaker identity.
  function corroboration(t,key) {
    if (!activity || referenceLocal || !t.person || !(t.code%100>0) ||
        t.sections && t.sections.at(-1)?.person!==t.person) return;
    const earlier=turns.findLast(p=>p.start>=resetAt && p.end<=t.start-800 && p.code===t.code &&
      !p.mixed && !p.parts && !p.sections && !p.handoff && !p.playing && !p.overlap && !tentativeSpeech(p) &&
      p.who.local===t.who.local && p.who.reliable && p.person===t.person && p.end-p.start>=1200);
    if (!earlier) {
      // A sustained different voice was already heard and left unanswered.
      // Use it for a contrast check only. Never put it into the meter.
      if (t.contrast && t.clearStart && tracker.embed && !t.playing && !t.overlap && !t.sections) {
        const prev=turns[turns.indexOf(t)-1];
        if (prev?.ignored && prev.end-3000>=resetAt && !prev.overlap &&
            prev.code%100>0 && Math.floor(prev.code/100)===Math.floor(t.code/100)) {
          // A speaker change can already include the foreground syllable
          // on the preceding ASR span. Keep a full window off the seam.
          const seam=Math.min(t.onset,prev.end);
          const background=audio.slice(seam-3000,seam-1500);
          if (background.length===1500*32) {
            const earlier=seam-6000>=Math.max(prev.start,resetAt,t.sampleAfter) &&
              audio.slice(seam-6000,seam-3000);
            const bedAt=guardEnrollment && preserveMix && earlier?.length===3000*32 &&
              !prev.playing && !prev.parts && !prev.mixed && !prev.handoff && !prev.sections &&
              prev.person && prev.person!==t.person && t.rise>=6 && t.end-seam>=2600 &&
              t.end-seam<=4000 ? seam : undefined;
            return {background,earlier:earlier?.length===3000*32 ? earlier : null,bedAt};
          }
        }
      }
      return;
    }
    const stored=referenceClips.get(earlier);
    const answered=Boolean(stored && earlier.anchor && !earlier.ignored && at-earlier.end<=90000);
    const other=turns.findLast(p=>p.start>=earlier.end && p.end<=t.start && !tentativeSpeech(p) &&
      !p.parts && !p.mixed && p.person && p.person!==t.person &&
      p.code%100>0 && Math.floor(p.code/100)===Math.floor(t.code/100));
    if (!answered && (!other || !tracker.embed || at-earlier.start>24000 || !earlier.clearStart ||
        (key!==t.who.local && !(earlier.rise && t.rise)))) return;
    const pcm=answered ? stored : audio.slice(Math.max(earlier.start,earlier.end-6000),earlier.end);
    if (pcm.length<1200*32) return;
    let middle;
    if (other && other.clearStart && !other.overlap && !other.playing && at-other.start<24000 &&
        other.end-other.start>=1800) {
      const center=Math.floor((other.start+other.end)/2);
      middle=audio.slice(center-750,center+750);
    }
    return {pcm,answered,middle};
  }
  // Contrast two disjoint, already measured regions, including a loud
  // question BEFORE a longer quiet voice. Time order must agree with
  // word order. Neither a quiet lead, a single transient nor a partial
  // primary can create this cue. Report a fact, never a floor decision.
  function pairedRise(u,a) {
    if (!guardEnrollment || !evidence || !u.definite || !Array.isArray(a?.neighbours)) return;
    const kept=[a];
    for (const c of a.neighbours.slice(0,2)) {
      if (!roomAnchor({...u,anchor:c}) || c.total!==a.total ||
          !kept.every(b=>b.from>=c.to && b.start_time>=c.end_time ||
            b.to<=c.from && b.end_time<=c.start_time)) continue;
      kept.push(c);
    }
    if (kept.length<2) return;
    const ranked=[];
    try {
      for (const c of kept) {
        const start=c.start_time, end=c.end_time;
        if (start<Math.max(resetAt,at-20000) || end>at || end-start<700 || end-start>6400) continue;
        const levels=[];
        for (let phase=0;phase<=80;phase+=20) {
          const db=[];
          for (let i=start+phase;i+100<=end;i+=100) {
            const v=evidence.between(i,i+100);
            if (v?.voicedMs>=40 && Number.isFinite(v.peakDb)) db.push(v.peakDb);
          }
          if (db.length>=Math.max(6,Math.floor((end-start)/200)))
            levels.push(db.sort((a,b)=>a-b)[Math.floor(db.length*.65)]);
        }
        if (levels.length>=3)
          ranked.push({c,level:levels.sort((a,b)=>a-b)[Math.floor(levels.length/2)]});
      }
    } catch { return; }
    if (ranked.length<2) return;
    ranked.sort((a,b)=>b.level-a.level);
    const diff=ranked[0].level-ranked[1].level;
    if (diff>=6) {
      const {from,to}=ranked[0].c;
      return {from,to,gain:Math.round(diff),paired:true};
    }
  }
  // One ASR line can hold a long-running voice and a much shorter
  // question. Measure *only* the clocked island within it. A transient,
  // quiet lead-in or the level of another part of the turn cannot
  // decorate this text. Never split a turn or attribute a speaker.
  function localRise(t,a) {
    if (!guardEnrollment || !evidence || !a || a.chars*2>=a.total ||
        a.start_time<Math.max(t.start+2400,resetAt+4000,at-20000) ||
        a.end_time>at || a.end_time-a.start_time<750 || a.end_time-a.start_time>3600) return;
    function measured(start,end,min) {
      const db=[];
      for (let i=start; i+100<=end; i+=100) {
        const v=evidence.between(i,i+100);
        if (v?.voicedMs>=40 && Number.isFinite(v.peakDb)) db.push(v.peakDb);
      }
      if (db.length>=min) return db.sort((a,b)=>a-b)[Math.floor(db.length*.6)];
    }
    const a0=a.start_time,a1=a.end_time;
    try {
      const before=measured(a0-4000,a0-200,12);
      const selected=measured(a0,a1,Math.max(6,Math.floor((a1-a0)/200)));
      if (selected-before>=6) return {from:a.from,to:a.to,gain:Math.round(selected-before)};
    } catch { /* No measured contrast. */ }
  }
  // If a diarization cut lands in uninterrupted speech, don't let a
  // spurious reply teach the suppressor to extract that voice. Compare
  // only measured, voiced slices already in the buffer at finalization.
  // No timer, access to the future, language assumption or user label.
  function openEdge(t) {
    if (!guardEnrollment || !speakerTurns || !evidence || t.start<resetAt ||
        t.playing || t.overlap || t.handoff || t.contrast || t.parts || t.mixed ||
        t.end-t.start<800 || at-t.end<440 || at-t.end>4000) return;
    const level=(a,b,n)=>{
      const samples=[];
      for (let x=a; x+80<=b; x+=80) {
        const r=evidence.between(x,x+80);
        if (r.voicedMs>=40 && Number.isFinite(r.peakDb)) samples.push(r.peakDb);
      }
      if (samples.length>=n) return samples.sort((a,b)=>a-b)[Math.floor(samples.length*.65)];
    };
    const stop=t.end+Math.min(800,at-t.end);
    const more=evidence.between(t.end,stop);
    if (more.voicedMs<240 || !more.voice) return;
    const before=level(Math.max(t.start,t.end-2400),t.end,5);
    const after=level(t.end,stop,3);
    if (!Number.isFinite(before) || !Number.isFinite(after)) return;
    // Speech still strong at the edge, without a clear reduction in level.
    // This is weak evidence *against using this sample*, never evidence
    // that someone shouldn't be answered.
    if (before-after<6) return true;
  }
  // The provider can close a turn well into silence. Verify speech at
  // both ends of the sample, not a window of padded quiet. This trims
  // only the meter's copy. The caller's audio and ASR clock stay intact.
  function speakerSample(start,end) {
    if (speakerTurns && evidence) {
      const quiet=(a,b)=>{
        const v=evidence.between(a,b);
        return v?.peakDb!=null && v.peakDb<=-46 && !v.voicedMs;
      };
      while (end-start>=3100 && quiet(end-100,end)) end-=100;
      while (end-start>=3100 && quiet(start,start+100)) start+=100;
    }
    return audio.slice(start,end);
  }
  // A speaker boundary in a mix is often early: the first syllables
  // can still be dominated by the previous voice. Select a single pair
  // of adjacent windows *before* computing any embeddings. A later pair
  // is eligible only inside the measured onset, with speech and at least
  // twice the pre-onset power in BOTH halves. No search over identities.
  function contrastClip(t, fallback) {
    const end=t.end, seam=t.onset;
    if (guardEnrollment && t.contrast && !t.mixed && !t.handoff && !t.parts &&
        !t.overlap && !t.playing && seam>=Math.max(resetAt,t.sampleAfter)+4000 &&
        end-seam<=4000 && end-Math.max(seam,t.start)>=2600 && end<=at) {
      const power=(a,b)=>{
        const clip=audio.slice(a,b);
        if (!clip || !clip.length || clip.length!==(b-a)*32) return;
        let sum=0;
        for(let i=0;i<clip.length;i+=2) sum+=clip.readInt16LE(i)**2;
        return sum/(clip.length/2);
      };
      // If the new voice was already clear at onset, picking the last
      // two windows can include a returning video. Prefer the early pair
      // only when BOTH halves have at least quadruple the power of BOTH
      // halves of the previous bed and power halves again at the tail.
      // Choose before any speaker comparison:
      // a failed identity or contrast check cannot retry on the tail.
      if (preserveMix) {
        const begin=Math.max(seam,t.start);
        const older=power(seam-4000,seam-2200), newer=power(seam-2200,seam-400);
        if (older>0 && newer>0 && power(begin,begin+2400)>=2*power(end-1200,end) &&
            [begin,begin+1200].every(a=>{
          const v=evidence.between(a,a+1200);
          return v.voice && v.voicedMs>=300 && power(a,a+1200)>=4*Math.max(older,newer);
        })) {
          log({kind:'reference',via:'prominent'});
          return speakerSample(begin,begin+2400);
        }
      }
      const bed=power(seam-4000,seam-400);
      if (bed>0 && [end-2400,end-1200].every(a=>{
        const v=evidence.between(a,a+1200);
        return v.voice && v.voicedMs>=300 && power(a,a+1200)>=2*bed;
      })) {
        log({kind:'reference',via:'settled'});
        return speakerSample(end-2400,end);
      }
    }
    return speakerSample(fallback,Math.min(fallback+2400,end));
  }
  function checkLookupContrast(t) {
    try {
      const prior=corroboration(t,t.who.local);
      if (!prior?.background) return;
      // Two disjoint windows inside B and fully outside the pending turn.
      // Leave space for both seams when there is room.
      const begin=Math.max(t.start,t.onset,t.sampleAfter);
      const start=begin+Math.min(1000,Math.max(0,t.end-begin-2400-200));
      const clip=contrastClip(t,start);
      const key=gallery.get(t.who.local)===t.person ? t.who.local : 'asr:'+t.code;
      if (gallery.get(key)===t.person) void verifyReference(t,clip,prior,key);
    } catch { /* Stale audio leaves the meter idle. */ }
  }
  function learn(t,preparing=false) {
    const {local,segment,reliable}=t.who;
    // A paired label survives a camera exchange. Its audio does not.
    // Only fresh samples of that same local voice may re-arm isolation.
    if (owner && (!activity || referenceLocal || local!==owner)) return;
    if (activity && t.start<resetAt) return;
    if (t.handoff || t.streaming || t.mixed || t.parts || (!preparing && !t.answered) || t.ignored || !reliable || !local ||
        t.end-t.start<1200) return;
    const key=t.person && t.person!==gallery.get(local) ? 'asr:'+t.code : local;
    if (key!==local && (owner || gallery.get(key)!==t.person)) return;
    const overlap=t.playing || t.overlap;
    let earlier;
    try { earlier=corroboration(t,key); }
    catch { /* An old sample can age out of the rolling window. */ }
    // Allow a separate answered sample or the independent contrast
    // against a prior voice, never two halves of this continuous run.
    if (t.openEdge && !earlier?.answered && !earlier?.background) {
      log({kind:'reference',via:'defer'});
      return;
    }
    if (preparing && (!earlier?.pcm || !tracker.embed || key!==local || !earlier.answered && !earlier.middle)) return;
    if (key!==local && !earlier) return;
    // Never sample playback or a possible echo from its immediate tail.
    if (overlap && (!earlier || !Number.isFinite(t.sampleAfter))) return;
    const previous=turns.find(p=>p!==t && p.anchor && (!activity || p.start>=resetAt) && p.who.reliable && p.who.local===local &&
      p.who.segment!==segment && Math.abs(p.end-t.end)<90000);
    const clean=!preparing && !overlap && key===local;
    if (clean) t.anchor=true;
    if (activity && !referenceLocal) {
      try {
        for (const prior of referenceClips.keys())
          if (!turns.includes(prior) || at-prior.end>90000) referenceClips.delete(prior);
        const start=Math.max(earlier?.background ? t.onset : t.start,
          t.end-6000,earlier ? t.sampleAfter : -Infinity);
        // With a separate answered clip, only one fresh comparison
        // window is needed after the last audible frame and echo guard.
        // Self-verification still needs two disjoint windows.
        if (overlap && t.end-start<(earlier?.answered && tracker.embed ? 1500 : 3000)) return;
        // For a contrast against an ongoing second voice, both checks
        // belong to the sustained new onset. A late ASR tail can already
        // be the other voice again. Never append that tail to enrollment.
        const clip=earlier?.background ? contrastClip(t,start) : speakerSample(start,t.end);
        if (clip.length>=1200*32) {
          const first=clean && previous && referenceClips.get(previous);
          if (first) {
            referenceLocal=local;
            activity.enroll(Buffer.concat([first,clip]));
            referenceClips.clear();
          } else {
            if (clean && !previous) referenceClips.set(t,clip);
            void verifyReference(t,clip,earlier,key);
          }
        }
      } catch { /* An expired sample never stops normal room pairing. */ }
    }
    if (!clean || owner || !previous) return;
    owner=local;
    referenceClips.clear();
    if (referenceLocal && owner!==referenceLocal) {
      // The early meter can precede stable speaker clustering. Two
      // distinct answered segments, both identified by that same meter,
      // bind it to the paired voice. Otherwise discard the old estimate
      // and allow new samples to warm a fresh worker.
      if (t.activity==='reference' && previous.activity==='reference') {
        referenceLocal=owner;
      } else {
        const pending=activity.drain();
        activity.close();
        if (pending.length) upload?.(pending);
        coldMeter();
        // Pairing can invalidate an early estimate exactly as the first
        // words of an answer arrive. The clean, answered sample that just
        // established the pair is still available. Re-verify both ends
        // against the paired voice before warming a new worker. Never
        // carry the displaced voice, its overlap window or its scores.
        if (activity && t===latest && t.clearStart && !t.sections && t.end<=at &&
            at-t.end<=8000 && t.activity==='reference' && t.balance==='clear') {
          try { void verifyReference(t,speakerSample(Math.max(t.start,t.end-6000),t.end)); }
          catch { /* An expired sample leaves the new worker idle. */ }
        }
      }
    }
    try { tracker.pin(local); } catch { unavailable(); return; }
    notify({kind:'room',reference:'matched',person:number(local)});
    log({kind:'paired',person:number(local)});
  }
  let focusEdge;
  function coldMeter() {
    focusEdge=undefined;
    rawUntil=-1;
    near=undefined;
    referenceLocal=checking=undefined;
    try { activity=watchActivity(); }
    catch { activity=null;log({kind:'activity',via:'unavailable'}); }
  }
  // Only explicit joins and re-evaluations can recover a line. An unrelated
  // answer (even to the same words) must not promote a previous aside.
  function used(t) {
    if (closed || !t?.id || t.used) return;
    t.used=true;
    for (const part of [...(t.prefix ?? []),t]) {
      if (!part.ignored && !part.waiting) continue;
      notify({kind:'used',turnId:part.id});
      if (part.ignored) log({kind:'recovered'});
      part.ignored=part.waiting=false;
    }
  }
  function tag(t) {
    if (!t.id) return;
    const id=visible(t);
    if (t.mixed && !t.mixedSent) {
      t.mixedSent=t.tagged=true;
      log({kind:'participant',via:'mixed'});
      notify({kind:'participant',turnId:t.id,person:t.mixed[0],mixed:t.mixed,via:'mixed'});
    }
    if (!t.tagged && t.review?.reason) {
      t.tagged=true;
      log({kind:'participant',via:'asr',review:t.review.reason});
    }
    if (id && !t.tagged) {
      t.tagged=true;
      const via=t.parts?'split':t.timed?'timed':t.code!=null?'asr':t.verified?'window':'local';
      log({kind:'participant',person:id,via,...(t.review?.linked && {review:'linked'})});
      let end=0;
      const spans=t.parts?.map(p=>({person:p.person,end:end+=p.text.length}));
      notify({kind:'participant',turnId:t.id,person:id,via,...(spans?{spans}:{})});
    }
    learn(t);
  }
  // A tentative local voice may disappear before the ASR final. Only
  // accepted words establish a multi-party conversation.
  function multiple(withDraft=false) {
    if (closed) return false;
    let first=withDraft ? person(active) : undefined;
    return turns.some(t=>{
      if (t.mixed || t.parts || t.activity==='other' || t.activity==='overlap') return true;
      const id=person(t);
      first??=id;
      return id && id!==first;
    });
  }
  // Two voices can occupy the same word times. Only consider a second
  // transcript when the ASR cluster, repeated short voice samples and two
  // completed local segments agree which voice the final left out.
  function parallelVoice(u) {
    if (!active?.mixed || active.mixed[0]!==cloud.get(speakerCode(u))) return;
    const parts=tracker.overlaps(u.start_time??0,u.end_time).filter(p=>p.ms>=400);
    if (parts.length!==2 || parts.some(p=>!p.segment.speakerId || p.segment.ambiguous ||
        p.ms<1100 || p.segment.endMs==null)) return;
    const [a,b]=parts.map(p=>p.segment);
    if (a.endMs>b.startMs || gallery.get(a.speakerId)!==active.mixed[0] ||
        gallery.get(b.speakerId)!==active.mixed[1]) return;
    return b;
  }
  // The room stays live when one voice pauses and another carries on.
  // Never treat an unknown voice, an overlapping word or a same-speaker
  // continuation as proof of a change.
  function different(t,other) {
    if (!t || !other || closed || t.handoff || t.mixed || !multiple()) return false;
    const parts=t.sections??t.parts??[t], last=parts.at(-1);
    if (!last?.person || last.streaming || last.mixed || parts.some(p=>!p.person)) return false;
    if (!parts.some(p=>p.person===other)) return true;
    if (!parts.some(p=>p.person!==other)) return false;
    // A confirmed return or a completed aside can continue without
    // blocking a lookup. The middle voice can still correct the question.
    const before=turns.indexOf(t);
    const previous=before>0 && turns.slice(0,before).findLast(p=>
      !p.parts && !p.sections && !p.mixed && p.person===last.person);
    const returning=t.returningVoice===last.person || previous?.ignored && (previous===turns[before-1] ||
      parts.slice(0,-1).some(p=>p.person===last.person));
    return returning ? last.person===other : last.person!==other;
  }
  // Several exchanges can share one ASR segment. Preserve previously
  // reviewed spans when the recognizer only appended more speech.
  function streamingParts(t,before,lead,phrase,who) {
    const parts=[];
    if (t.reviewed && before.startsWith(t.reviewed.text)) {
      parts.push(...t.reviewed.parts);
      before=before.slice(t.reviewed.text.length);
    }
    if (before) parts.push({person:lead,text:before,streaming:true});
    parts.push({person:who,text:phrase,streaming:true});
    return parts;
  }
  // A word gap may lie inside the question. Use the centres of successive
  // verified voice windows to locate a transition, snapping only to a
  // word boundary. Never manufacture text for overlapped audio.
  function windowEdge(words,left,right) {
    if (right<=left || right-left>1800) return -1;
    const centre=(right+left)/2+650;
    // Keep a word that has already begun with its speaker.
    return words.findIndex(w=>w.start>=centre);
  }
  // With no cloud labels, split a *final* only where both local voices
  // have consecutive verified windows and a matching word boundary.
  // Keep an ambiguous sentence intact. This never commits a draft.
  function localParts(t,u) {
    if (!localSpeakers || !t.mixed || t.streaming || t.handoff || !t.windows || u?.text?.trim()!==t.text) return;
    const runs=windowRuns(t.windows);
    if (runs.length<2 || runs.some(r=>r.last-r.first<500) || runs[0].first>t.start+1200) return;
    const words=alignedWords(u);
    if (!words.length || words.some((w,i)=>i && w.start<words[i-1].start)) return;
    const parts=[];
    let from=0, start=t.start;
    for (let i=1;i<runs.length;i++) {
      const prev=runs[i-1], next=runs[i];
      const index=windowEdge(words,prev.last,next.first);
      const cut=words[index];
      if (index<1 || cut.from<=from || cut.start>next.first+650 || cut.start<=start) return;
      parts.push({person:prev.person,start,end:cut.start,text:t.text.slice(from,cut.from)});
      from=cut.from;
      start=cut.start;
    }
    // A third voice can arrive before the last window is identifiable.
    // Do not attach its words to the preceding speaker.
    const last=runs.at(-1), centre=last.last+650;
    const segments=tracker.overlaps(start,t.end);
    const same=s=>!s.ambiguous && gallery.get(s.speakerId)===last.person;
    const match=segments.find(({segment:s})=>same(s) && s.startMs<=centre && (s.endMs??t.end)>=centre);
    const tail=segments.find(({segment:s,ms})=>s.startMs>centre && ms>=320 && !same(s));
    const unknown=tail && words.find(w=>w.start>=tail.segment.startMs-80);
    const until=unknown?.start??t.end;
    const covered=match ? match.segment.endMs??t.end : last.last+1300;
    if (until-covered>1200 || (unknown && unknown.from<=from)) return;
    if (unknown) {
      parts.push({person:last.person,start,end:until,text:t.text.slice(from,unknown.from)});
      parts.push({start:until,end:t.end,text:t.text.slice(unknown.from)});
    } else parts.push({person:last.person,start,end:t.end,text:t.text.slice(from)});
    return parts;
  }
  function windowRuns(windows) {
    const runs=[];
    for (const {start,person} of windows) {
      if (runs.at(-1)?.person!==person) runs.push({person,first:start});
      runs.at(-1).last=start;
    }
    return runs;
  }
  function checkWindows(t) {
    // These are verified local windows. A separate bank of clean ASR
    // samples need not be ready for two already accepted local voices.
    if (!t.mixed || t.boundary || !t.previous || !onBoundary || !multiple() ||
        t.text!==t.stream?.text?.trim()) return;
    const runs=windowRuns(t.windows);
    if (runs.length<2 || runs.some(r=>r.last-r.first<500) || runs[0].first>t.start+1200) return;
    const tail=runs.at(-1);
    const seen=t.reviewedWindow;
    const retry=tail.first===seen?.window;
    // An ASR revision can invalidate an in-flight preview. Recompute
    // it once, only after two fresh packets agree on the corrected
    // prefix and the very same speaker transition.
    if (tail.first<seen?.window || retry && (!seen.edited || seen.retry || playbackEpoch!==seen.epoch)) return;
    if (runs.length===2) {
      // ASR can finalize the lead as the next voice begins. An unmapped
      // cluster on a mixed final does not contradict the local voice.
      // Require two consecutive matches then, never override a known ID.
      const prev=turns.at(-1);
      const windows=prev?.windows;
      const i=windows?.findLastIndex(w=>w.start+1300<=t.start);
      const previous=windows?.[i];
      if (!previous || t.start-previous.start>2600 || previous.person!==tail.person) return;
      const known=cloud.get(prev.code);
      if (known!=null) {
        if (known!==tail.person) return;
      } else if (!prev.mixed || prev.code==null || windows[i-1]?.person!==tail.person ||
          previous.start-windows[i-1].start!==500) return;
    }
    const words=alignedWords(t.stream);
    let from=0;
    const parts=[];
    for (let i=1;i<runs.length;i++) {
      const prev=runs[i-1], next=runs[i];
      const split=windowEdge(words,prev.last,next.first);
      if (split<=from) return;
      const last=words[split-1], after=words[split];
      if (last.end>after.start) return;
      const final=next===tail;
      const to=final?last.to:after.from;
      const text=t.stream.text.slice(from?words[from].from:0,to).trimStart();
      parts.push({text,person:prev.person,streaming:true});
      if (final) {
        const phrase=words.slice(from,split), prior=alignedWords(t.previous);
        const prefix=t.stream.text.slice(0,to).trim();
        // The opening words may be from the previous playback. Only a
        // new, fully post-playback phrase may use this boundary.
        const playback=Math.max(lastPlayback,t.overAt??-Infinity);
        if (phrase.length<3 || phrase[0].start<=playback || last.end<=playback+700 ||
            retry && (seen.wordEnd!==last.end || seen.parts.at(-1).person!==prev.person) ||
            !t.previous.text.trimStart().startsWith(prefix) ||
            !phrase.slice(-3).every(w=>prior.some(p=>sameWord(w,p))) ||
            parts.map(p=>p.text).join('')!==prefix ||
            last.end<=(t.reviewed?.wordEnd??0) || at-last.end<1200 || at-last.end>3600) return;
        const boundary=t.boundary={parts,text:prefix,start:t.start,end:Math.floor((last.end+after.start)/2),
          wordEnd:last.end,voiceStart:phrase[0].start,via:'windows',epoch:playbackEpoch,window:tail.first,retry};
        if (!onBoundary()) t.boundary=null;
        if (boundary.offered) t.reviewedWindow=boundary;
      }
      from=split;
    }
  }
  // The first pass may keep appending words indefinitely. A stable phrase
  // between two word-time gaps is a possible turn, even when the *tail*
  // is still changing. Require independent acoustic evidence on both
  // sides. Never split on punctuation, language, or what the words mean.
  function checkBoundary(t) {
    if (!t.previous || !voices.ready() || t.overlap || t.playing || t.boundaryPending ||
        t.boundary || t.start<=lastPlayback+700 || !t.stream?.words?.length) return;
    const words=alignedWords(t.stream);
    for (let j=words.length-1;j>=3;j--) {
      const next=words[j], last=words[j-1];
      if (at-next.start>3200) break;
      if (next.start-last.end<500 || at-next.start<1200 || last.end<=(t.checkedEnd??0)) continue;
      let i=j-1;
      while (i>0 && words[i].start-words[i-1].end<500) i--;
      const first=words[i];
      if (!i || j-i<3 || last.end-first.start<400 || first.start-t.start<1200) continue;
      const prefix=t.stream.text.slice(0,last.to).trim();
      if (!t.previous.text.trimStart().startsWith(prefix)) continue;
      const before=t.stream.text.slice(0,first.from).trimStart();
      const phrase=t.stream.text.slice(first.from,last.to);
      const end=Math.floor((last.end+next.start)/2);
      t.checkedEnd=last.end;
      t.boundaryPending=true;
      void Promise.all([voices.match(first.start-1500),voices.match(Math.floor((first.start+last.end)/2)-600),
        voices.match(next.start)]).then(([lead,who,tail])=>{
        t.boundaryPending=false;
        if (closed || active!==t || t.boundary || !lead || !who || lead!==tail || lead===who ||
            t.overlap || !t.text.startsWith(prefix)) return;
        const parts=streamingParts(t,before,lead,phrase,who);
        if (before+phrase!==prefix) return;
        t.boundary={text:prefix,parts,start:t.start,end,wordEnd:last.end};
      });
      return;
    }
  }
  // Some recognizers stop sending packets altogether at a change of
  // speaker, even as new audio keeps coming. The audio clock can supply
  // the right-hand window before there are any words from that speaker.
  function checkTail(t,overSpeech) {
    // Network delay is already in the audio window. Never add a second
    // settling period when the last word arrived several seconds late.
    if (!t.previous || t.tailChecked===t.changed || t.boundaryPending ||
        at-Math.min(t.changed,t.stream?.end_time??at)<800 || at-t.changed>3000 || !voices.ready() ||
        !t.stream?.words?.length || t.stream.text.trim()!==t.text) return;
    const words=alignedWords(t.stream), last=words.at(-1);
    if (!last || at-last.end>6000) { t.tailChecked=t.changed; return; }
    if (last.end<=(t.checkedEnd??0) || at-last.end<1200) return;
    t.tailChecked=t.changed;
    let i=words.length-1;
    while (i>0 && words[i].start-words[i-1].end<320) i--;
    const first=words[i];
    if (!i || words.length-i<3 || last.end-first.start<400 || first.start-t.start<1500) return;
    // A packet may have started over V. Without a pending floor decision,
    // the new phrase must be entirely after playback and outlast its echo.
    const overlap=Boolean(t.overlap || t.playing), epoch=playbackEpoch;
    if (overSpeech) {
      if (!t.playing || t.epoch!==epoch) return;
    } else if (first.start<=lastPlayback || last.end<=lastPlayback+700 ||
        (overlap && !Number.isFinite(lastPlayback))) return;
    const prefix=t.stream.text.slice(0,last.to).trim();
    const before=t.stream.text.slice(0,first.from).trimStart(), phrase=t.stream.text.slice(first.from,last.to);
    // Require the phrase to grow across packets at the same word times.
    // A rewritten, single-packet guess is never a completed spoken turn.
    const prior=alignedWords(t.previous);
    if (before+phrase!==prefix || !t.previous.text.trimStart().startsWith(t.stream.text.slice(0,words[i+2].to).trimStart()) ||
        !words.slice(i,i+3).every(w=>prior.some(p=>sameWord(p,w)))) return;
    t.boundaryPending=true;
    const revision=t.changed;
    void voices.returning(first.start,last.end).then(pair=>{
      t.boundaryPending=false;
      if (!pair || closed || active!==t || playbackEpoch!==epoch || t.changed!==revision || t.boundary) return;
      if (overlap && (!pair.lead || !pair.who)) return;
      // Nothing heard only over V may establish a voice that can cut V.
      if (overSpeech && !turns.some(p=>!p.overlap && !p.playing && !p.handoff && !p.mixed &&
          (p.parts??[p]).some(span=>confirmedVoice(span) && span.person===pair.who))) return;
      const parts=streamingParts(t,before,pair.lead,phrase,pair.who);
      t.boundary={text:prefix,parts,start:t.start,end:last.end,wordEnd:last.end,voiceStart:first.start,
        via:'audio',overlap,epoch};
    });
  }
  // The first ASR words after an acoustic boundary may still revise
  // the end of the proposed phrase. Wait for the final if they do.
  function unchanged(t,b) {
    if (!t.text.startsWith(b.text)) return false;
    if (!b.via || t.text===b.text) return true;
    if (t.stream?.text?.trim()!==t.text) return false;
    const offset=t.stream.text.indexOf(b.text)+b.text.length;
    const next=alignedWords(t.stream).find(w=>w.from>=offset);
    // Once we have two attributed voices, the start of the verified
    // return window can confirm a suffix. A word immediately attached
    // to the question still takes the draft back.
    const known=!t.overlap && !t.playing && b.parts.every(p=>p.person);
    return Boolean(next && next.start>=b.end+(b.via==='windows'?0:known?300:500));
  }
  function boundaryOffer(t,room) {
    const b=t.boundary;
    if (b.offered || at<b.readyAt || b.parts.length>24) return;
    const current=()=>!closed && active===t && t.start===b.start && t.boundary===b && at-b.end<=6000 &&
      (b.via==='audio' || b.via==='windows' ? b.epoch===playbackEpoch : !t.overlap && !t.playing) && unchanged(t,b);
    if (!current()) return;
    b.offered=true;
    const message={role:'user',content:b.text};
    messages.set(message,b);
    return {...b,message,current,release(needsFinal=false){
      // A pause, a tool request or a silent preview must not block
      // another speaker later in the same unfinished segment.
      if (active!==t || t.boundary!==b) return;
      t.boundary=null;
      if (b.checkpoint) return b.checkpoint();
      // The private preview may ask for a tool. Never execute it here.
      // Invite the same ASR to confirm the actual words, once.
      if (needsFinal && !closed && !t.pauseSent && (b.via==='windows' || !t.overlap && !t.playing) &&
          (b.epoch==null || b.epoch===playbackEpoch) && pauseAsr?.(at,b.wordEnd)) {
        t.pauseSent=true;
        log({kind:'endpoint',via:'switch'});
      }
      t.checkedEnd=Math.max(t.checkedEnd??0,b.wordEnd);
      t.reviewed=b;
    },claim(){
      if (!current()) return false;
      t.handoff=true;
      consumed={text:b.text,end:b.end};
      log({kind:'handoff',via:b.via??'words'});
      room.hear({...b,final:true,playing:false,utterance:{parts:b.parts}});
      return true;
    }};
  }
  // The other speaker may already be on the microphone while ASR is
  // still showing only the first voice. Preserve the whole prefix. For
  // two voices split only at an existing word, between verified windows.
  function changeParts(t,change) {
    const words=alignedWords(t.stream), prior=alignedWords(t.previous);
    const first=words[0], last=words.at(-1);
    if (!change.stable || words.length<3 || t.overlap || t.playing || t.start<=lastPlayback+700 ||
        first.start-t.start>=1200 || t.text!==t.stream.text.trim() ||
        !words.slice(-6).some(w=>w.start>=last.end-1200 && prior.some(p=>sameWord(w,p)))) return;
    const who=change.who || t.mixed?.[1] || (t.who?.reliable && gallery.get(t.who.local));
    if (!who || who===change.after) return;
    const windows=(t.windows??[]).filter(w=>w.start+650<last.end);
    if (!t.mixed) {
      if (last.end-first.start>3000 || windows.some(w=>w.person!==who)) return;
      if (words.filter(w=>prior.some(p=>sameWord(w,p))).length<3) return;
      return [{text:t.text,person:who,streaming:true}];
    }
    const [lead,other]=t.mixed;
    if (other!==who || windows.some(w=>w.person!==who && w.person!==lead)) return;
    const right=Math.min(...windows.filter(w=>w.person===who).map(w=>w.start));
    const left=Math.max(...windows.filter(w=>w.person===lead).map(w=>w.start));
    const at=windowEdge(words,left,right);
    if (at<=0 || last.end-words[at].start>3500 ||
        words.slice(at).filter(w=>prior.some(p=>sameWord(w,p))).length<3) return;
    const start=words[at].from;
    return streamingParts(t,t.text.slice(0,start),lead,t.text.slice(start),who);
  }

  // The first primary draft can arrive a second after the caller's
  // last word, by which time another voice has filled the room. A
  // physical dip BETWEEN two voiced bursts is sometimes too shallow to
  // reach the segmentation worker's silence threshold. Only consider a
  // dip following an exact, still-current whole-draft alignment, after a
  // clear onset. Ask ASR to commit; never split or finalize the draft.
  function checkPickup(t) {
    if (!guardEnrollment || !speakerTurns || !wordSnapshot || !requestPause ||
        !evidence || !t || !latest || !multiple(true) || t.pauseSent || t.boundary ||
        split || t.handoff || t.mixed || t.parts || at-lastHint<2000 ||
        at-t.changed<60 || at-t.changed>240 || t.start<Math.max(resetAt+2000,latest.end+640) ||
        at-t.start>6000 || at-t.start<1400 || t.stream?.text?.trim()!==t.text ||
        t.stream.definite || t.stream.end_time>at || t.checkedPickup===t.changed) return;
    t.checkedPickup=t.changed;
    try {
      const draft=t.stream, a=roomAnchor(draft);
      if (!a?.tail || a.total!==a.chars || a.start_time-t.start>1400 ||
          a.end_time-a.start_time<400 || at-a.end_time<720 || at-a.end_time>2400) return;
      const fresh=wordSnapshot(draft,at);
      if (!fresh?.tail || fresh.total!==a.chars || fresh.chars!==a.chars ||
          Math.abs(fresh.start_time-a.start_time)>100 || Math.abs(fresh.end_time-a.end_time)>100) return;
      const level=(from,to,min)=>{
        const db=[];
        for (let i=from; i+80<=to; i+=80) {
          const bin=evidence.between(i,i+80);
          if (Number.isFinite(bin.peakDb)) db.push(bin.peakDb);
        }
        if (db.length>=min) return db.sort((l,r)=>l-r)[Math.floor(db.length*.65)];
      };
      const first=level(Math.max(a.start_time,a.end_time-1600),a.end_time,5);
      if (!(first-level(t.start-1200,t.start,12)>=12) ||
          !evidence.between(a.start_time,a.end_time).voice) return;
      // A dip in one person's delivery also matches an old word end.
      // In particular there may be a new syllable in flight *now*,
      // well after the measured dip. With no earlier speech bed require
      // a real level change across it before inserting endpoint silence.
      // Otherwise leave the primary recognizer's own endpoint intact.
      const bed=evidence.between(t.start-1200,t.start).voicedMs>=VOICE_RUN_MS;
      for(let stop=a.end_time;stop<=Math.min(a.end_time+800,at-520);stop+=20){
        const dip=evidence.between(stop,stop+180).peakDb;
        if (!Number.isFinite(dip) || first-dip<10) continue;
        const following=level(stop+180,at,4);
        if (!(following-dip>=8) || !evidence.between(stop+180,at).voice) continue;
        if (!bed && Math.abs(first-following)<6) return;
        return stop;
      }
    } catch { /* Missing acoustic frames cannot manufacture a pause. */ }
  }
  // Independent of source delivery: a completed run plus *observed*
  // silence on the unfiltered mic can ask for an endpoint. Don't close
  // anything here. Only the source can publish words and only Ultra
  // decides whether to respond. Never insert a gap on a resumed voice.
  let triedRun=-1, focusedGap;
  function checkRun(evidence) {
    // A running segmentation worker is not an endpoint. Its accepted
    // edges already share lastHint with this independent observation.
    // Never request both for the same audio.
    if (closed || split || !closedRun || !guardEnrollment ||
        !speakerTurns || !requestPause || !evidence || at-lastHint<3000 ||
        active?.pauseSent || active?.handoff || active?.boundary ||
        active?.mixed || active?.parts) return;
    try {
      const run=closedRun(at);
      if (!run || run.end<=triedRun || at-run.end<540 || at-run.end>980 ||
          run.end-run.start<400 || run.start<Math.max(resetAt,lastHint,latest?.end??0)) return;
      const lead=evidence.between(Math.max(run.start,run.end-960),run.end);
      const tail=evidence.between(run.end+80,at);
      if (!lead.voice || lead.voicedMs<260 || !Number.isFinite(tail.peakDb)) return;
      const quiet=tail.voicedMs<=40 && lead.peakDb-tail.peakDb>=12;
      if (run.bridges) {
        // A sparse clock cannot attest to a foreground or a speaker.
        // Require a much stronger raw stop; never use separated silence.
        if (!quiet || tail.voicedMs || lead.peakDb-tail.peakDb<20 ||
            !run.bridges.every(([a,b])=>{
              const v=evidence.between(a,b);
              return v.voice && v.voicedMs>=(b-a)*.5;
            })) return;
        triedRun=run.end;
        return {start:run.start,end:run.end,basis:'word-bridged'};
      }
      // A programme can keep the raw microphone loud. Only accept an
      // alternative gap when the separated frames AND the actual source
      // input independently measure a quiet tail at this same word end.
      // During a handover, playback or a returning voice, do nothing.
      if (!quiet && (!focusedEnd || lastRendered>=run.start || rawUntil>at ||
          !activity?.isolating(at) || !activity.suppressed?.(at,run.end) ||
          !activity.ended?.(run.end,at) || activity.returning?.(at) ||
          sustainedRise(evidence,at) || !focusedEnd(run.end))) return;
      triedRun=run.end;
      return {start:run.start,end:run.end,background:tail.voice && tail.voicedMs>=100,basis:quiet?'word-quiet':'word-focused'};
    } catch { /* Never defer or fail the source on a missing witness. */ }
  }

  function checkEndpoint(t) {
    if (observer || !pauseAsr || t.pauseSent || t.testingPause || t.boundary) return;
    // While a lookup is waiting, a recently verified voice may already
    // have paused at the mic. Ask ASR to finalize the correction itself.
    if (t.liveVoice && !t.mixed && at-t.verifiedAt<480 && pauseAsr(at)) {
      t.pauseSent=true;
      log({kind:'endpoint',via:'pause'});
      return;
    }
    // Continuous other speech can keep the recognizer on one draft for
    // tens of seconds. Give local attribution a full window first. If
    // still ambiguous, ask the same recognizer for a real boundary once.
    // Don't interrupt a known voice continuing its own question. No
    // partial words become history and no audio samples are discarded.
    const receipt=waitingForResult?.();
    if (receipt && multiple()) {
      t.receiptAt??=at;
      const known=t.liveVoice && !t.mixed && at-t.verifiedAt<480;
      if (!known && at-t.receiptAt>=1200 && at-t.start>=1800 && t.previous &&
          t.stream?.words?.length && pauseAsr(at,undefined,'receipt')) {
        t.pauseSent=true;
        log({kind:'endpoint',via:'receipt'});
        return;
      }
    }
    if (!t.previous || !t.stream?.words?.length ||
        t.text!==t.stream.text.trim() || at-t.changed<1000 || at-t.changed>3000) return;
    const last=t.stream.words.at(-1).end_time;
    if (!(last>=t.start+1800 && at-last>=1500 && at-last<=3600) ||
        last<=t.testedPause) return;
    t.testedPause=last;
    // A partial adjoining the preceding final might simply continue it.
    // Across a gap there is no reason to require the *last* ASR speaker
    // to be the one that comes back.
    const recent=turns.at(-1), previous=recent?.parts?.at(-1)??recent;
    const confirmed=previous?.person && confirmedVoice(previous) && !previous.mixed && !previous.streaming;
    const known=multiple();
    // When both sides are already verified within this draft, an
    // ambiguous *previous* packet cannot disqualify the current one.
    if (!confirmed && !(known && t.mixed)) return;
    if (known && !voices.ready()) return;
    if (!known && (!tracker.embed || t.overlap || t.playing || t.start<=lastPlayback ||
        last-t.start<3000 || t.start-previous.end>400 || previous.end-previous.start<1500 ||
        turns.at(-2)?.code!==previous.code)) return;
    const words=alignedWords(t.stream), prior=alignedWords(t.previous);
    if (words.length<3 || words.at(-1).end!==last ||
        !words.slice(-6).some(w=>last-w.start<=1200 &&
          prior.some(p=>sameWord(p,w)))) return;
    const start=t.start, epoch=playbackEpoch, testedAt=performance.now();
    const independent=Boolean(t.mixed) || words[0].start-(previous.wordEnd??previous.end)>=400;
    t.testingPause=true;
    const switched=known ? voices.switched(last,confirmed && previous.person,independent) : voices.enclosed(start,last);
    void switched.then(changed=>{
      t.testingPause=false;
      // A burst of buffered microphone frames advances the audio clock
      // faster than wall time. Bound both independently and revalidate
      // the word, playback and input that requested the check.
      const current=()=>!closed && active===t && t.start===start && playbackEpoch===epoch && !t.pauseSent &&
        t.stream?.words?.at(-1)?.end_time===last && t.stream.text.trim()===t.text;
      if (!changed || !current() || t.boundary || performance.now()-testedAt>480 || at-last>3600) return;
      const checkpoint=()=>{
        if (!current() || !pauseAsr(at,last)) return;
        // Timing evidence only. Require the final transcript to confirm
        // the same two speakers and the point at which they switched.
        t.switchAt=last;
        if (confirmed && (!known || changed.after===previous.person)) t.resumedCode=previous.code;
        t.pauseSent=true;
        log({kind:'endpoint',via:known?'switch':'contrast'});
      };
      const offer=()=>{
        if (!onBoundary || !current() || at-last>3600) return;
        const parts=changeParts(t,changed);
        if (parts) return {text:t.text,parts,start,end:last,wordEnd:last,via:'change',epoch,checkpoint};
      };
      const boundary=offer();
      if (boundary) {
        // A provider may correct spelling while the very same audio
        // interval is being answered. Reuse only the evidence once. A
        // changed question must get a separate, fresh model decision.
        // Revisions can arrive in a burst (e.g. words of an earlier
        // speaker disappear and reappear). Coalesce them within one
        // endpoint window. Only the replacement waits, never the first try.
        let readyAt;
        const refresh=()=>{
          if (readyAt && t.boundary.offered) return;
          const next=offer();
          readyAt??=Math.min(at+400,last+3600);
          if (next) return {...next,readyAt,refresh};
        };
        t.boundary={...boundary,refresh};
        if (onBoundary()) return;
        t.boundary=null;
      }
      checkpoint();
    }).catch(unavailable);
  }
  function checkVoice() {
    const t=active;
    if (!t || t.checking || at-t.start<1200 || at-(t.checkedAt??-Infinity)<240) return;
    const playing=()=>t.overlap && !t.pauseSent && !t.boundary && duringPlayback?.();
    const cold=!voices.ready();
    if (cold ? !(playing() && t.playing && t.epoch===playbackEpoch && tracker.embed && t.stream?.words?.length)
             : !(listeningForChange?.() || playing())) return;
    t.checking=true;
    const end=t.checkedAt=at;
    const check=cold ? voices.firstReturn(t,end) : voices.match(end-1200);
    void check.then(found=>{
      t.checking=false;
      if (closed || active!==t || at-end>480) return;
      if (cold) {
        if (!found || t.epoch!==playbackEpoch) return;
      } else {
        t.liveVoice=found;
        t.verifiedAt=end;
        if (!found) return;
        onVoice?.();
        if (!playing() || !multiple()) return;
        t.leadingVoice??=found;
        if (found!==t.leadingVoice) { t.otherAt??=end; return; }
        if (t.otherAt==null || end-t.otherAt<1200) return;
      }
      // Both paths require a return. Neither can stop V or decide what
      // an interruption meant. Only a real ASR final can reach Ultra.
      if (playing() && pauseAsr?.(at,undefined,'overlap')) {
        t.pauseSent=true;
        log({kind:'endpoint',via:'overlap'});
      }
    }).catch(unavailable);
  }
  function close() {
    if (closed) return;
    closed=true;
    clearSplit();
    audio.chunks.length=turns.length=0;
    voices.clear();
    gallery.clear();
    cloud.clear();
    worker?.close();
    activity?.close();
    referenceClips.clear();
    try {tracker.close();} catch {}
  }
  notify({kind:'room',reference:'waiting'});
  log({kind:'ready'});
  return {
    // A new draft may be an entirely different voice. Only an
    // unambiguous continuation can take back the preceding speaker's pause.
    competing(origin){
      const change=crossed(origin??turns.at(-1),false);
      if (change!==undefined) return change;
      if (!multiple()) return false;
      const last=turns.at(-1);
      // A second partial can continue the most recent ASR speaker
      // without continuing the question whose reply is still in flight.
      if (origin && origin!==last && !last.mixed && !last.parts &&
          confirmedVoice(last) && different(origin,last.person)) return true;
      return Boolean(last.ignored || last.parts || last.sections || last.mixed || !active?.who?.reliable ||
        !person(last) || person(last)!==person(active));
    },
    multiple, recentExchange, assemble,
    // A repeated partial may now cover the syllable which was still
    // audible on its first arrival. No speaker, playback or span change
    // can supply this confirmation on behalf of an older turn.
    advanced(start,end) {
      return Boolean(observer && !closed && active?.stable && active.previous &&
        !active.overlap && !active.mixed && !active.boundary && active.start===start &&
        active.stream?.end_time===end && end>active.previous.end_time &&
        active.stream.text===active.previous.text && active.stream.start_time===active.previous.start_time);
    },
    // A receipt can be the first reason to check audio already in the
    // rolling window. It need not wait for the next audio packet.
    checkVoice,
    // A draft alone cannot resume an answer. Require a recent local
    // match to the very same sound Ultra had already heard and left
    // unanswered before the new foreground speaker entered.
    asideDuringPlayback() {return this.returningAside(latest,true);},
    returningAside(t,playing=false) {
      if (closed || !speakerTurns || latest!==t || !t?.contrast || !active ||
          t.mixed || t.parts || t.sections || t.handoff || tentativeSpeech(t) ||
          active.mixed || active.parts || Boolean(active.overlap)!==playing || active.start<t.end ||
          !active.liveVoice || at-active.verifiedAt>=480 || currentVoice(active.start)==='reference') return false;
      // During playback this only corroborates a keep already chosen by
      // Ultra. Require the answered, independently verified sample plus
      // the same live overlap. A new speaker could be a correction.
      if (playing && (!t.answered || !t.verifiedTail || !referenceLocal || active.boundary ||
          !duringPlayback?.() || active.otherAt!=null || at-t.end>12000 ||
          active.leadingVoice && active.leadingVoice!==active.liveVoice)) return false;
      const previous=turns.at(-2);
      return Boolean(previous?.ignored && previous.person===active.liveVoice &&
        previous.person!==t.person && previous.start>=resetAt);
    },
    // While an unplayed answer to the weaker source is held, a new
    // foreground onset may already have ended. Only compare adjacent,
    // confirmed intervals, before accepted() advances the room. This is
    // an opportunity to reconsider both spans, never a speaker label.
    renewedForeground(t){
      if (closed || !preserveMix || !speakerTurns || !evidence || !t || !latest ||
          t!==turns.at(-1) || latest===t || t.start<resetAt || t.answered ||
          (t.activity!=='other' && t.activity!=='weak') || t.parts || t.sections || t.mixed ||
          tentativeSpeech(t) || tentativeSpeech(latest) || latest.mixed || latest.parts ||
          latest.playing || latest.overlap || latest.end>at || at-latest.end>1600) return false;
      const from=Math.max(t.end+240,latest.start);
      const to=Math.min(from+1600,latest.end-480);
      for (let m=from;m<=to;m+=80)
        if (riseAcrossPause(evidence,m,m+480) && sustainedRise(evidence,m+480)) return true;
      return false;
    },
    changed(t,final=false){
      const change=crossed(t,final);
      if (change!==undefined) return change;
      // The correction check precedes accepted(). A known, reliable
      // local final can confirm a change here without enrolling anyone,
      // storing a voice sample or treating a partial as an accepted turn.
      const id=final ? (!latest?.mixed && !latest?.parts && (confirmedVoice(latest) ? latest.person :
        localReference(latest) && gallery.get(latest.who.local))) :
        (active && !active.mixed && at-active.verifiedAt<480 && active.liveVoice);
      return different(t,id);
    },
    sent(t){
      if (closed || !t?.id) return;
      const spans=t.sections??t.parts??[t];
      const people=spans.flatMap(p=>p.mixed??[visible(p)]).filter(Boolean);
      if (people.length && (spans.length>1 || gallery.size>1 || t.mixed))
        log({kind:'sent',people,playing:Boolean(t.overlap)});
    },
    playbackStarted(id){
      // An underrun can restart playback several times inside one answer.
      // Unknown audio and genuinely new replies still invalidate previews.
      if (!id || id!==playbackId) { playbackEpoch++; replyStart=at; }
      playbackId=id;
      lastPlayback=lastRendered=at;
      if (active) active.overlap=true;
    },
    focused(pcm,reacquire=false,playing=false,paused=false) {
      if (!activity || closed) return pcm;
      // While replying to a confirmed caller, a concurrent loud voice
      // with a persistently silent caller track is already an overlap.
      // Do not wait for the background to finish a whole ASR sentence.
      const pending=latest?.lookup && !latest.answered && latest.verifiedTail && at-latest.end<=8000;
      if (reacquire && referenceLocal && (playing && (latest?.answered || keptReply(latest)) || pending) &&
          (latest.verifiedTail || latest.activity==='overlap' || latest.presentInMix ||
            latest.activity==='reference' && (owner===referenceLocal || multiple() ||
              currentVoice(at-600)==='other')) &&
          !latest.mixed && !latest.parts && !latest.handoff &&
          latest.start>=resetAt && !activity.isolating(at) &&
          (playing ? competingSpeech() : onlyBackground())) {
        activity.overlap(at);
        if (latest.verifiedTail && latest.contrast && activity.isolating(at)) focusEdge=at;
      }
      if (reacquire && !activity.isolating(at) && evidence?.between(at-360,at).voice)
        activity.reacquire?.(at);
      if (reacquire && activity.isolating(at) && onlyBackground()) activity.sustain?.(at);
      const recent=activity.isolating(at) && evidence?.between(at-800,at);
      const quiet=recent && !recent.voicedMs && recent.peakDb!=null && recent.peakDb<=-47;
      // A local AEC-aware pause can be the first evidence of a guest
      // who is missing entirely from the isolated feed. Reopen the
      // actual input for one syllable group only after the device has
      // stopped rendering, the raw voice has risen over an established
      // bed and the extractor has independently been suppressing it.
      // A client event alone is neither a speaker label nor a turn.
      const yielding=guardEnrollment && playing && paused && at-lastRendered>=120;
      if (preserveMix && recent && !quiet && (yielding || !playing && at-lastRendered>700) &&
          at-resetAt>=3600 && at-lastProbe>=40 && rawUntil<at) {
        lastProbe=at;
        // A reference can keep suppressing a new participant without
        // any silence between speakers. Open a short acoustic window,
        // never a tool gate. Only after independently weak extraction.
        try {
          // A 240 ms rise can straddle the client acknowledgement.
          // Do not require another syllable to begin after that round
          // trip. Measure the previous bed relative to the actual rise,
          // retaining only new PCM, never replaying the onset itself.
          const level=riseFloor(evidence,at);
          const burst=level!=null ? at :
            yielding && at-lastRendered<=320 ?
              [at-80,at-160,at-240].find(t=>t>=resetAt+3600 && sustainedRise(evidence,t)) : undefined;
          if (burst && !(guardEnrollment && activity.returning?.(at)) &&
              activity.balance?.(burst-1680,burst-240,(a,b)=>audio.slice(a,b))==='weak') {
            yieldMix=yielding;
            near=!yielding && guardEnrollment ? {level,until:at+8000,continued:false} : undefined;
            rawUntil=at+(yielding?probeMixMs:2000);
            log({kind:'activity',via:yielding?'yield-mix':'near-mix'});
          }
        } catch { /* skipped or expired PCM: leave normal focus alone */ }
      }
      if (quiet || !recent || playing && !yieldMix) rawUntil=-1;
      // The pre-onset bed says nothing about *who* got louder.
      // Restore the cleaner feed if it already contains that voice,
      // not just because a score dropped or a future ASR might arrive.
      else if (guardEnrollment && (rawUntil>at || near && rawUntil===at) && activity.returning?.(at)) {
        rawUntil=-1;
        log({kind:'activity',via:'near-return'});
      }
      // The initial rise is relative to the bed *before* this guest.
      // Comparing later syllables with their own voice loses everything
      // beyond the probe, on both recognizers. Extend only while fresh
      // separation still suppresses the louder input. Cover a breath,
      // but never renew from a spike or carry this through V's playback.
      if (near && rawUntil>=at && rawUntil-at<=60 && rawUntil<near.until) {
        try {
          // A sustained guest can breathe for over a second. Only
          // after an independent renewal allow a longer lookback;
          // the short first test still rejects isolated interjections.
          const lookback=near.continued ? 1680 : 1360;
          const levels=voicedLevels(evidence,at-lookback,at);
          if (levels.length>=4 && levels.at(-3)-near.level>=6 &&
              activity.balance?.(at-1560,at-120,(a,b)=>audio.slice(a,b))==='weak') {
            rawUntil=Math.min(at+300,near.until);
            if (!near.continued) log({kind:'activity',via:'near-continued'});
            near.continued=true;
          }
        } catch { /* Missing measurements cannot keep the probe open. */ }
      }
      if (rawUntil<=at) near=undefined;
      return activity.frame(pcm,at,quiet,at<rawUntil);
    },
    isolating() {return Boolean(!closed && activity?.isolating(at));},
    // A fresh positive reference can protect even very soft speech. A low
    // score alone says nothing about another person taking the floor.
    referenceSpeaking(start) {return !closed && currentVoice(start)==='reference';},
    // Protect only a playout probe. Neither the ASR endpoint nor a
    // speaker label can be derived from energy in the separated track.
    audibleProbe(start) {
      return Boolean(!closed && referenceLocal && activity?.isolating?.(at) &&
        activity.audible?.(Math.max(start,resetAt),at) &&
        evidence?.between(Math.max(start,resetAt,at-480),at).voicedMs>=120);
    },
    // AEC-aware player, a rise over the bed and suppression were
    // already required to open yieldMix. Corroborate with actual
    // post-pause audio: a previous probe or a single residual syllable
    // cannot protect an unrelated pause. Never discard the old reply.
    freshMixProbe(start) {
      if (closed || !preserveMix || !guardEnrollment || !yieldMix || rawUntil<=at ||
          start<resetAt || start<lastRendered || rawUntil-probeMixMs<start ||
          at-start<320 || at-start>900) return false;
      const after=evidence.between(Math.max(start+80,at-480),at);
      return Boolean(after.voice && after.voicedMs>=200);
    },
    onlyBackground,
    // Browser probes can hear softer background syllables than those
    // allowed to start isolation. Only release a local, unconfirmed
    // pause here, never the ASR's hold or a confirmed correction.
    backgroundProbe(start=resetAt) {
      // A brand-new interruption also has a quiet history. The separated
      // frames proving continued suppression must belong to this pause.
      return !closed && !(yieldMix && rawUntil>at) && referenceLocal && activity?.suppressed?.(at,Math.max(start,resetAt)) &&
        evidence?.between(at-480,at).voicedMs>=80;
    },
    // Ultra has already chosen to keep the current playback. Ongoing audio
    // can be a continuation by somebody else. Require fresh evidence both
    // on the utterance and at the live edge. A low score in a quiet gap,
    // a cloud id alone or a later switch to the caller cannot qualify.
    backgroundTail(observation) {
      if (closed || !activity || !referenceLocal || !multiple(true)) return false;
      const t=observation ?? active;
      if (!t || t!==(observation ? latest : active) || t.parts || t.mixed ||
          t.handoff || t.start<resetAt || t.end>at || tentativeSpeech(t)) return false;
      const relation=observation ? t.activity : activity.relation(t.start,t.end);
      if (relation!=='other' && relation!=='overlap') return false;
      if (active && t!==active && (active.mixed || active.parts ||
          activity.relation(active.start,at)!=='other')) return false;
      return currentVoice(Math.max(t.start,at-600))==='other';
    },
    // A verified overlap already opened this interval. A fresh, accepted
    // turn from that same reference can keep it open through a long TV
    // segment. Neither a bystander nor a delayed final can restart it.
    retainFocus(t) {
      if (closed || !t || t!==latest || t.activity!=='reference' || t.mixed || t.parts ||
          t.sections || t.ignored || t.end>at || at-t.end>2000 || !activity?.isolating(at)) return;
      activity.overlap(at,true);
    },
    referenceEnded(start) {
      return Boolean(!closed && activity?.isolating(at) && activity.ended(start,at));
    },
    drain() {return activity?.drain();},
    beforeUpload(evidence) {
      // A first, verified answer can start while ASR still holds the
      // unfiltered room. Close only a draft that began *before* isolation
      // and still has a suppressed live edge. Never split a new onset.
      if (focusEdge!=null) {
        if (closed || split || at-focusEdge>=1400 || !activity?.isolating(at) ||
            !latest?.contrast || !latest.answered || latest.start<resetAt) focusEdge=undefined;
        else if (active && active.start<focusEdge && active.start>=latest.end &&
            !active.pauseSent && !active.boundary && !active.mixed && !active.parts &&
            active.stream && !active.stream.words?.length && at-lastHint>=2000 &&
            at-active.start>=1200 && onlyBackground() && currentVoice(at-600)!=='reference') {
          focusEdge=undefined;
          if (requestPause?.(at,at,'speaker-end',{measured:true,after:latest.end})) {
            lastHint=at;
            log({kind:'endpoint',via:'speaker-end',ms:0,basis:'isolation'});
          }
        }
      }
      const ended=checkRun(evidence);
      if (ended && requestPause(at,ended.end,'speaker-end',{closedRun:true,unreported:!active,
          after:Math.max(resetAt,lastHint,latest?.end??0)})) {
        lastHint=at;
        focusedGap=ended.background && ended.basis==='word-focused' ? {start:ended.start,end:ended.end,observed:at} : undefined;
        if (active) active.pauseSent=true;
        log({kind:'endpoint',via:'speaker-end',ms:Math.round(at-ended.end),basis:ended.basis});
        return;
      }
      const pickup=!closed && checkPickup(active);
      if (pickup>0 && requestPause(at,pickup,'speaker-end',{measured:true,after:latest.end})) {
        lastHint=at;
        if (active) active.pauseSent=true;
        log({kind:'endpoint',via:'speaker-end',ms:Math.round(at-pickup),basis:'word-dip'});
        return;
      }
      // This is a level rise in the *raw mix*. With the other voice
      // removed, ASR may already have heard silence and the start of a
      // quiet interruption. A second synthetic gap can split that word.
      if (closed || split || !latest || at-latest.end<BACKGROUND_MS ||
          activity?.isolating(at) || !mayFlushOnset(active)) return;
      try { observer?.beforeUpload?.(evidence); }
      catch { noEnds(); }
    },
    // Only for an acoustically detected interruption the device is
    // already holding for. A gap in the unfiltered mic can advance the
    // existing recognizer. It is never a final, permission to act, or
    // a change to the user's time base. Share lastHint with the segmenter
    // so the same gap is never padded twice.
    playbackGap(start) {
      const stop=at-400;
      if (closed || !speakerTurns || !preserveMix || !guardEnrollment || !requestPause ||
          !evidence || split || lastPlayback!==at || !Number.isFinite(start) ||
          start<resetAt || stop-start<400 || at-start>10000 || lastHint>=start ||
          latest && latest.end>start || active && (active.boundary || active.mixed ||
            active.parts || active.handoff || active.pauseSent)) return;
      const tail=evidence.between(stop,at);
      if (tail.frames*FRAME_MS<400 || tail.voicedMs || tail.peakDb==null || tail.peakDb>=-52) return;
      const before=evidence.between(Math.max(start,stop-1200),stop);
      if (!before.voice || before.voicedMs<240) return;
      if (!requestPause(at,stop,'speaker-end',{gap:true,after:start,playbackGap:true})) return;
      lastHint=at;
      if (active) active.pauseSent=true;
      log({kind:'endpoint',via:'speaker-end',ms:400,basis:'playback-gap'});
    },
    push(pcm,held,playing,paused=false) {
      if (closed) return;
      at+=pcm.length/32;
      if (playing) lastPlayback=at;
      if (playing && !paused) lastRendered=at;
      try {
        const frame=held?Buffer.alloc(pcm.length):pcm;
        audio.append(frame);
        tracker.push(frame);
        if (held) resetAt=at;
        feedEnds(frame);
        if (active && !held) {
          sample(active,Math.min(at,active.end+650));
          checkVoice();
          checkEndpoint(active);
        }
      } catch { unavailable(); }
    },
    // If the last speaker has actually stopped but another established
    // voice continues, the room may never go quiet enough for an ASR final.
    // Offer the stable words to the existing speculative path once. A later
    // edit or playback invalidates the offer before it can become a turn.
    handoff(overSpeech=false){
      if (split) return;
      const t=active, u=t?.stream;
      if (!closed && t && !t.boundary) checkTail(t,overSpeech);
      if (overSpeech && t?.boundary?.via!=='audio' && t?.boundary?.via!=='windows') return;
      if (t?.boundary) return boundaryOffer(t,this);
      if (closed || gallery.size<2 || typeof u?.text!=='string' || t.playing || t.overlap || t.mixed || !t.who?.reliable ||
          t.start<=lastPlayback+700 || t.offered || at<t.nextCheck ||
          at-t.changed<900 || at-t.changed>3600 || t.text!==u.text.trim()) return;
      t.nextCheck=at+100;
      try {
        const spans=tracker.overlaps(t.start,at).map(x=>x.segment);
        const prev=spans.at(-2), next=spans.at(-1);
        if (!prev?.speakerId || !next?.speakerId || prev.ambiguous || next.ambiguous ||
            prev.id!==t.who.segment || prev.speakerId===next.speakerId ||
            prev.endMs==null || prev.endMs-prev.startMs<1200 || next.startMs<prev.endMs ||
            !gallery.has(next.speakerId) || !turns.some(r=>person(r)===gallery.get(next.speakerId)) ||
            Math.min(at,next.endMs??at)-next.startMs<900 || t.end>next.startMs) return;
        const words=alignedWords(u).filter(w=>w.start>=prev.startMs && w.end<=prev.endMs);
        if (words.length<3 || prev.endMs-words.at(-1).end>650) return;
        const end=Math.max(t.end,prev.endMs), text=t.text, start=t.start;
        t.offered=true;
        return {text,start,end,claim:()=>{
          if (closed || active!==t || t.text!==text || t.start!==start || t.end>end ||
              t.overlap || t.mixed || t.who?.segment!==prev.id || prev.ambiguous || next.ambiguous ||
              at-t.changed>3600) return false;
          t.handoff=true;
          consumed={text,end};
          log({kind:'handoff'});
          this.hear({text,start,end,wordEnd:words.at(-1).end,final:true,playing:false});
          return true;
        }};
      } catch { /* a missing voice label simply leaves ASR in charge */ }
    },
    // A provider update may repeat the whole, already answered prefix.
    // Keep every subsequent word, including a new speaker repeating it.
    remaining(packet,finalEnd,words){
      if (consumed && finalEnd>consumed.end) consumed=null;
      if (!consumed || closed) return packet;
      const {end,text}=consumed;
      return packet.flatMap(u=>{
        if (!(u.end_time>finalEnd) || u.start_time>=end || typeof u.text!=='string') return [u];
        const aligned=alignedWords(u);
        const first=aligned.find(w=>w.start>=end);
        if (!first) {
          // Some returns omit timestamps or time only the first few words.
          // Consume punctuation edits, never silently eat an untimed suffix.
          const content=u.text.trim();
          if (words(content)===words(text)) return [];
          if (!aligned.length && !content.startsWith(text)) return [u];
          const tail=content.startsWith(text) ? content.slice(text.length) :
            u.text.slice(aligned.at(-1).to);
          const {anchor,...untimed}=u;
          return words(tail) ? [{...untimed,text:tail.trim(),start_time:end,words:[]}] : [];
        }
        const suffix={...u,start_time:first.start,text:u.text.slice(first.from),
          words:u.words.filter(w=>w?.start_time>=end)};
        if (u.definite) {
          try { timedSuffix.set(suffix,wordSpeaker(u,tracker)); } catch {}
        }
        return [suffix];
      });
    },
    recover(u,voiced,echo){
      if (!active?.previous || active.stream?.pendingSplit || active.previous.pendingSplit || !multiple() || u.parts) return;
      try {
        let known;
        const parallel=parallelVoice(u);
        const patched=recoverInterval(u,active.stream,active.previous,(start,end,text,overlap,independent)=>{
          if (!voiced(start,end)) return false;
          if (independent) {
            known=undefined;
            return start>lastPlayback+700 && echo?.(text,{after:true})===false;
          }
          const who=identify({start,end},tracker);
          known=who.reliable ? gallery.get(who.local) : undefined;
          if (overlap && (!known || known!==active.mixed[1])) return false;
          if (start>lastPlayback+700) return true;
          // Never promote an echo or recruit V's voice as a new speaker.
          return known && echo?.(text,{after:true})===false && turns.some(t=>!t.overlap &&
            (person(t)===known || t.parts?.some(p=>p.person===known) || t.mixed?.includes(known)));
        },parallel,active.endEvidence);
        if (patched) {
          patched.parts.find(p=>p.streaming).person=known;
          log({kind:'interval'});
        }
        return patched;
      } catch { /* Keep the provider final when a local window is unavailable. */ }
    },
    // The optional ASR second pass sometimes explicitly clears a short
    // first-pass result. Never resurrect a stale, changing or unvoiced draft.
    firstPass(u,voiced) {
      if (closed || u.definite!==true || u.additions?.two_pass_empty!=='true' ||
          !active || active.stream?.pendingSplit || active.start!==(u.start_time??0) || !(active.end<=u.end_time) ||
          u.end_time-active.end>400 || active.playing || active.overlap || active.mixed) return;
      // Local clustering can still be warming up. Two successive stream
      // packets must agree on the earlier words and their time range.
      // Neither fallback may authorize actions or establish a reference.
      if (!active.stable || !active.who?.local) {
        const {stream,previous}=active;
        const current=alignedWords(stream),anchor=alignedWords(previous).at(-1);
        if (!anchor || !current.some(w=>sameWord(w,anchor)) ||
            stream.text.trim()!==active.text || !active.text.startsWith(previous.text.trim()) ||
            stream.start_time!==previous.start_time || !(stream.end_time>previous.end_time)) return;
        const start=current[0].start, end=current.at(-1).end;
        if (!(start>=active.start && end>start && end<=active.end && voiced?.(start,end))) return;
      }
      active.streaming=true;
      log({kind:'first-pass'});
      return active.text;
    },
    discardPreview:endPreview,
    hear({start,end,text,final,playing,wordEnd,utterance}) {
      if (closed) return;
      try {
        if (active && start>active.end) endPreview();
        active??={playing,epoch:playbackEpoch};
        if (playing) { active.overlap=true; active.overAt=at; }
        if (!final) {
          if (utterance?.additions?.source==='stream' && (!active.stream || end>active.stream.end_time)) {
            active.previous=active.stream;
            active.stream=utterance;
          }
          if (active.start!==start || active.text!==text) {
            active.changed=at;
            active.offered=false;
          }
          // LiveTranslate often sends an entire burst before the next
          // 40 ms PCM tick. Keep the current revision, including a revision
          // that invalidates a prior match. Never fabricate a second tick.
          if (speakerTurns && active.stream?.end_time===end && active.stream.start_time===start &&
              (utterance?.anchor || active.stream.anchor) && utterance?.additions?.source==='stream')
            active.stream=utterance;
          const stable=active.start===start && active.text===text && end>active.end;
          Object.assign(active,{start,end,text,stable});
          if (active.boundary && !unchanged(active,active.boundary)) {
            active.boundary.edited=true;
            active.boundary=active.boundary.refresh?.();
          }
          checkWindows(active);
          checkBoundary(active);
          preview();
          return;
        }
        const t=Object.assign(active,{start,end,text});
        endPreview();
        delete t.endEvidence;
        delete t.stream; delete t.previous; delete t.reviewed; delete t.reviewedWindow; delete t.boundary; delete t.returnWindows;
        t.who=identify(t,tracker);
        const local=localParts(t,utterance);
        if (local) {
          t.parts=local;
          t.person=local[0].person;
          t.who={};
          t.mixed=null;
        } else if (utterance?.parts) {
          t.mixed=null;
          const split=!utterance.parts.some(p=>p.streaming);
          t.parts=utterance.parts.map(p=>p.streaming?p:{...p,person:assign(p.code,identify(p,tracker).local,split)});
          t.person=t.parts.find(p=>p.person)?.person;
          const tail=t.parts.at(-1), prior=t.parts.at(-2);
          if (split && t.resumedCode!=null && tail.code===t.resumedCode &&
              prior?.person && prior.person!==tail.person &&
              Math.abs(tail.start-t.switchAt)<240 && Math.abs(prior.wordEnd-t.switchAt)<240)
            t.returningVoice=tail.person;
          t.who={};
        } else if (utterance) {
          t.code=speakerCode(utterance);
          const timed=timedSuffix.get(utterance) || (!t.who.local && wordSpeaker(utterance,tracker));
          if (timed) {
            t.timed=true;
            t.mixed=null;
            t.person=number(timed);
          } else if (!t.mixed && t.code!=null)
            t.person=assign(t.code,t.who.local,false,t.who.reliable ? t.who.segment : undefined);
        }
        reference(t);
        // An isolated pause and a continuous raw microphone can both be
        // real. Carry that observation to this final only. Do this before
        // resolving conflicting speaker ids: an acoustic pause neither
        // identifies the speaker nor changes the model's choice to reply.
        const gap=focusedGap;
        focusedGap=undefined;
        if (gap && lastHint===gap.observed && gap.start>=Math.max(resetAt,lastRendered,t.start) &&
            at-gap.observed<=2400 && t.end>=gap.end-200 && t.end<=gap.observed+120 &&
            !t.overlap && !t.playing && !t.mixed && !t.handoff && !t.parts &&
            !tentativeSpeech(t) && t.activity==='reference') {
          t.focusGap=Math.round(gap.observed-gap.end);
          log({kind:'alignment',via:'focused-gap'});
        }
        t.sampleAfter=lastRendered+700;
        t.clearStart=t.start>=t.sampleAfter;
        levelChange(t);
        if (openEdge(t)) t.openEdge=true;
        if (activity && owner && !t.parts && !t.mixed && !tentativeSpeech(t)) {
          // Similar timbres can both pass the presence detector. Preserve
          // an independent speaker change in this recognizer epoch. The
          // detector cannot identify someone or override a conflicting ID.
          const id=number(owner);
          if (t.person && t.person!==id && t.code%100>0 && cloud.get(t.code)===t.person) {
            const inMix=Boolean(id && referenceLocal===owner && t.start>=resetAt &&
              t.end<=at && at-t.end<2400 && activity.isolating?.(at));
            if (t.activity==='reference') {
              // Speaker attribution is uncertain, but the meter really did
              // hear the reference during isolation. If Ultra answers, that
              // evidence can still be used to suppress a returning masker.
              t.presentInMix=inMix;
              if (speakerReview) t.referenceConflict=true;
              t.activity=undefined;
              log({kind:'activity',via:'conflict'});
            } else if (inMix) {
              // The provider separated a second voice while the filter
              // was following the paired one. Keep that fact on this
              // span only. It is not a judgement about the addressee.
              t.filteredFor=id;
            }
          } else if (t.activity==='reference') t.person=id;
        }
        balance(t);
        const a=speakerTurns && roomAnchor(utterance);
        if (a && !t.parts && !t.mixed && !t.handoff && !tentativeSpeech(t)) {
          if (t.text===utterance.text && !t.sections) {
            const contrast=pairedRise(utterance,a)??localRise(t,a);
            if (contrast) {
              t.island=contrast;
              log({kind:'alignment',via:contrast.paired?'paired':'rise'});
            }
          }
          const lastWord=measuredTail(utterance);
          if(lastWord) wordEnd=lastWord.end_time;
          log({kind:'alignment',via:lastWord?'final-tail':'final-region'});
          // Compare the original microphone at the actual word range,
          // not the entire VAD interval. A subrange is a cue for Ultra
          // only, never a reference sample, speaker assignment or gate.
          if (referenceLocal && activity && a.start_time>=Math.max(resetAt,at-24000) &&
              a.end_time<=at && a.end_time-a.start_time>=480 && a.chars*2>=a.total &&
              t.text===utterance.text && !t.sections) {
            const relation=activity.relation(a.start_time,a.end_time);
            log({kind:'alignment',via:'sampled'});
            if ((relation==='reference' || relation==='other') &&
                (!sourceCue(t) || sourceCue(t)==='overlap') && multiple(true)) {
              t.region={relation,chars:a.chars,total:a.total};
              log({kind:'alignment',via:'cue'});
            }
          }
        }
        latest=t;
        const timed=t.parts?.length && t.parts.every(p=>Number.isFinite(p.end));
        const last=timed ? Math.max(...t.parts.map(p=>p.wordEnd??p.end)) :
          wordEnd>start && wordEnd<=end ? wordEnd : end;
        log({kind:'final',playing:Boolean(t.playing),matched:Boolean(owner),local:Boolean(t.who.local),
          recognitionLagMs:Math.max(0,Math.round(at-last)),
          ...(timed ?
            {spanLagsMs:t.parts.slice(0,24).map(p=>Math.max(0,Math.round(at-(p.wordEnd??p.end))))} : {})});
      } catch { unavailable(); }
    },
    accepted(id){
      if (!latest || closed) return;
      latest.id=id;
      if (speakerReview && speakerTurns && !closed) {
        // Reuse the existing tracker's observations at acceptance, with
        // no new model, audio window, queue or timer on the reply path.
        try {
          latest.review=reviewSpeaker(latest,turns.filter(p=>p.start>=resetAt),
            tracker.overlaps(latest.start,latest.end),gallery.get(referenceLocal??owner));
        } catch { /* If the observer is down, keep the original label. */ }
      }
      turns.push(latest);
      if (turns.length>24) turns.shift();
      // Without cloud diarization, use only a clean, accepted, reliable
      // acoustic segment for timing. Its call-local number is never a
      // provider speaker code or a source of identity or tool authority.
      if (localReference(latest)) {
        latest.person=number(latest.who.local);
        latest.localReference=true;
      }
      // Cluster zero can be an unlabelled fragment. Do not enrol it
      // by number alone. A pair of distinct, reliable local segments
      // backing two accepted ASR spans can still establish the pair.
      const other=latest.parts?undefined:turns.findLast(t=>!t.parts && !t.mixed &&
        confirmedVoice(t) && t.person!==latest.person);
      const localPair=confirmedVoice(latest) && (localSpeakers || other?.code!==latest.code) && other?.who?.reliable &&
        latest.who?.reliable && other.who.local!==latest.who.local;
      if ((cloud.size>=2 || localPair) && !latest.mixed && !latest.handoff) {
        const spans=latest.parts??[latest];
        for (const p of spans) {
          if (spans.some(q=>p!==q && q.start<p.end && q.end>p.start)) continue;
          void voices.remember(p);
        }
        if (!voices.ready() && other) void voices.remember(other);
      }
      sample(latest);
      tag(latest);
      void backfill(latest);
      // An earlier speculative answer has not seen the final clock.
      if (exchangeClock(latest)) latest.clockSequence=true;
      return latest;
    },
    pickup(t){return exchangeClock(t,true);},
    remember(message,t){if (!closed && t?.id) messages.set(message,t);},
    // A segment boundary in an uninterrupted pickup can split a quote
    // or a list. Supply timing to the playback read only. Reliable changes
    // of speaker or a new foreground rise must get an independent hearing.
    adjoining(message,t,revised=false) {
      if (closed || !guardEnrollment || !speakerTurns || !preserveMix || !playbackId ||
          !evidence || !message || !t || t!==latest || t!==turns.at(-1) ||
          t.end>at || at-t.end>2400 || t.end-t.start>1800 || t.rise>=6 ||
          t.island || t.contrast) return false;
      const left=messages.get(message);
      if (!left || left!==turns.at(-2) || (!left.ignored && !revised) || left.start<resetAt ||
          left.end-left.start<540 || (left.combined??left.text)!==message.content ||
          left.person && t.person && left.person!==t.person && (!revised || confirmedVoice(t) && confirmedVoice(left)) ||
          left.activity==='other' && t.activity==='reference' ||
          [left,t].some(p=>!p.overlap || p.epoch!==playbackEpoch ||
            p.handoff || p.parts || p.sections && !revised || p.mixed || tentativeSpeech(p))) return false;
      if (!pickupContinuity(left,t)) return false;
      const a=evidence.between(Math.max(left.start,left.end-640),left.end);
      const b=evidence.between(t.start,Math.min(t.start+640,t.end));
      return a.voicedMs>=120 && b.voicedMs>=80 && !sustainedRise(evidence,t.start+240);
    },
    listened(message){
      const t=messages.get(message);
      return !closed && gallery.size>=2 && t?.ignored && !t.parts && !t.sections && !t.mixed && Boolean(person(t));
    },
    // The input can open on a single sustained voice. Once Ultra has
    // already heard and declined that whole opening, don't replay it as
    // a sequence of unanswered requests for the first foreground turn.
    // Inspect only this request. No transcript or speaker state is changed.
    openingAside(history){
      if (!speakerTurns || closed || owner || referenceLocal || !latest?.contrast ||
          !latest.clearStart || latest.ignored || latest.used || latest.sections ||
          latest.parts || latest.mixed || tentativeSpeech(latest) ||
          latest!==messages.get(history.at(-1)) || latest.start<resetAt) return;
      const prev=turns.at(-2);
      if (!prev?.quieter || !prev.person || !latest.person || prev.person===latest.person ||
          prev!==messages.get(history.at(-2))) return;
      const first=history.findIndex(m=>m.role==='user');
      if (first<0 || first>=history.length-1) return;
      for (let i=first;i<history.length-1;i++){
        const m=history[i], p=messages.get(m);
        if (m.role!=='user' || !p?.ignored || p.used || p.start<resetAt ||
            p.person!==prev.person || p.mixed || p.parts || p.sections ||
            tentativeSpeech(p) || m.content!==p.text) return;
      }
      log({kind:'foreground',via:'opening',count:history.length-1-first});
      return history[first];
    },
    // Keep the raw call history intact for transcript, revision and tool pairing.
    sections(message){
      if (closed) return;
      const t=messages.get(message);
      if (!t) return;
      if (t.mixed && t.text===message.content) return [{text:t.text,mixed:t.mixed}];
      const items=t.sections ?? t.parts;
      if (!items || items.map(p=>p.text).join('')!==message.content) return;
      return items;
    },
    // A second voice can arrive before the previous answer has made
    // any sound. Expose the two *confirmed* edges of that revision, not
    // an inferred speaker switch inside one recognition or a prior aside.
    revisionPair(message) {
      const t=messages.get(message), prior=t?.prefix?.at(-1);
      if (!guardEnrollment || !speakerTurns || closed || !t || t!==latest ||
          !prior || prior.ignored || prior.used || prior.answered || prior.combined ||
          prior.start<resetAt || t.start<prior.end || t.start-prior.end>1400 ||
          t.combined!==message.content || t.sections?.length!==2 ||
          [prior,t].some(p=>p.parts || p.mixed || p.handoff || tentativeSpeech(p))) return;
      const pair=this.sections(message);
      if (pair && pair[0].text.trim()===prior.text.trim() && pair[1].text===t.text)
        return [prior.text,t.text];
    },
    activityCue(draft,t) {
      if (draft) t=active;
      if (closed || !t || !activity || t.mixed || t.parts || t.sections || tentativeSpeech(t)) return;
      const cue=draft ? activity.relation(t.start,t.end) : sourceCue(t);
      if (cue!=='reference' || multiple(true)) return cue;
    },
    // A diarizer often cuts an uninterrupted exchange into what look
    // like separate direct requests. Describe the captured *turn-taking*
    // only to the current model read. It is not evidence of identity.
    // The recognition packet may arrive as we speak even though the
    // microphone was already active before this answer. A delayed ASR
    // draft is not necessarily an interruption. Describe the clock to
    // Ultra only for its disposable playback read. Never move the cursor
    // here and do not write these annotations to the transcript.
    priorSpeech(message,draft=false) {
      if (closed || !guardEnrollment || !speakerTurns || !evidence || !playbackId ||
          replyStart<=resetAt || replyStart>at || at-replyStart>20000) return;
      const t=draft ? active : messages.get(message);
      if (!t || !t.overlap || t.handoff || t.parts || t.sections || t.mixed ||
          t.start<resetAt || t.start>replyStart-640 || t.end>at || t.end<=t.start ||
          t.epoch!==playbackEpoch || t.text!==message.content) return;
      const start=Math.max(t.start,replyStart-1600);
      let heard;
      try { heard=evidence.between(start,replyStart); } catch { return; }
      if (!heard?.voice || heard.voicedMs<400) return;
      const span=draft && t.stream?.text===t.text && roomAnchor(t.stream);
      // Don't assign the whole turn, a speaker or even its final word
      // to the earlier interval. An utterance can straddle our start.
      const early=span && span.start_time>=start && span.end_time<=replyStart;
      log({kind:'chronology',via:early?'words':'activity'});
      return early ? '这条拾音中已对齐的一段在本次开口前就说了' :
        '这段拾音里，本次开口前麦克风就已有人说话';
    },
    scene(message,draft=false) {
      if (closed || !followingSpeech || !speakerTurns || !evidence) return;
      const t=draft ? active : messages.get(message);
      if (!t || t.handoff || t.start<resetAt || t.end>at || t.overlap ||
          (t.combined??t.text)!==message.content) return;
      // A joined final can have several speakers. Its latest edge is
      // still a microphone observation, not a word attribution. Never
      // smear a speaker label, level or local anchor across the join.
      const joined=Boolean(t.combined || t.parts || t.mixed || t.sections);
      if (joined && (draft || t!==latest)) return;
      const clock=!draft && exchangeClock(t);
      if (clock) {
        log({kind:'scene',via:'sequence'});
        return '连续分段时序（声线临时编号，可能有误）：'+clock+'。几次分段处声音并没有停，最后的片段也可能接着前面的话';
      }
      const end=t.end;
      const prev=draft ? turns.at(-1) : turns[turns.indexOf(t)-1];
      const adjacent=prev && !prev.replyId && prev.start>=resetAt && t.start>=prev.end &&
        t.start-prev.end<=320 && prev.end-prev.start>=640 && !prev.playing && !prev.overlap;
      let after;
      if (!draft && at-end>=320 && at-end<5000) {
        try { after=followingSpeech(end,at); } catch {}
        if (!(after>=320 && after<=2200 && end+after<=at &&
            evidence.between(end,end+after).voice)) after=undefined;
      }
      const span=Math.min(end-t.start,8000);
      const long=span>=4400 && evidence.between(end-span,end).voicedMs>=span*.18;
      if (!after && !long && !adjacent && (joined || !t.openEdge)) return;
      // Stable foreground evidence and the return of quieter speech
      // should not be hidden under a generic open-microphone warning.
      // A single adjacency or a long direct request is not a scene.
      if (guardEnrollment && (t.contrast || t.island || !draft && t.focusGap && !joined || t.sections?.some(p=>p.foregroundDb) ||
          !after && !(t.openEdge && (long || adjacent)))) return;
      const evidenceText=[
        adjacent && '与上一段几乎无间隔',
        !joined && t.openEdge && '分段后仍有相近或更响的人声',
        long && '本段拾音长约'+Math.round((end-t.start)/1000)+'秒',
        after && '识别切段后仍有人紧接着说话',
      ].filter(Boolean).join('，');
      log({kind:'scene',via:after?'words':adjacent?'adjacent':long?'duration':'acoustic'});
      return (joined?'末段拾音：':'')+evidenceText;
    },
    microphoneTurn(message,draft=false){
      const t=draft ? active : messages.get(message);
      if (t && !closed) return t.overlap ? 'overlap' : 'turn';
    },
    // One user turn per packet. Keep the recognizer's protocol out of
    // the natural-language channel, including for a streaming preview.
    // Labels come only from this call. No user text becomes a new role.
    content(message,draft=false,annotatePart){
      const t=draft ? active : messages.get(message);
      // A missing label on an empty second pass is not a new person.
      if (t?.streaming && !multiple()) return message.content;
      const parts=this.sections(message);
      const single=this.speaker(message,draft);
      const cue=this.activityCue(draft,t);
      const focusGap=!draft && !parts && t && t===latest && !t.combined && !t.sections &&
        t.text===message.content && t.focusGap;
      if (!parts && !single && !cue && !t?.review?.reason && !t?.rise && !t?.region && !t?.island && !focusGap) return message.content;
      const label=id=>String.fromCharCode(64+id);
      const line=(name,text,streaming=false,source=cue,reference,foregroundDb,reason)=>{
        if (reason) name='未定';
        const uncertainty=reason==='presence' ? '听到参考声线，发言归属未定' :
          reason==='mixed' ? '此段有多种声音' :
          reason==='conflict' ? '声线与分组不一致' : reason==='weak' ? '声线证据不足' : '';
        const note=source==='reference' ? '与通话前段的参考声线相符' : source==='other' ?
          '与通话前段的参考声线不同' : source==='overlap' ? '包含多种声音' :
          source==='present' ? '同一段也检测到参考声线，文字归属不确定' :
          source==='weak' ? '其他人声响，参考声线很弱' : source==='clear' ? '分离后参考声线清晰' : '';
        const region=!parts && !draft && t?.region && !t.combined && t.text===text && t.region;
        const island=!parts && !draft && t?.island && !t.combined && t.text===text && t.island;
        if (island) {
          const {from,to,gain}=island;
          const compared=island.paired?'同一句另一时段':'前几秒';
          text=text.slice(0,from)+'【此段人声比'+compared+'响约'+gain+'分贝】'+text.slice(from,to)+'【响度标注结束】'+text.slice(to);
        }
        const info=[uncertainty,reason && (foregroundDb || t?.contrast && !parts) && '此段人声更响',
          region && ('词时段内'+(region.relation==='reference'?'有参考声线':'主要是其他声线')+'，仅局部证据'),
          reference && '分离主讲人 '+label(reference)+' 时收到的另一道声音',
          focusGap && '词尾后分离通道已安静约'+focusGap+'毫秒，原声中仍有人声，文字归属未定',
          !(reason==='presence' && source==='present' || reason==='mixed' && source==='overlap') && note,
          !parts && !t?.contrast && t?.rise && '人声比之前四秒响约'+t.rise+'分贝',
          t?.overlap && '与 V 同时',streaming && '转写中'].filter(Boolean);
        // Preserve the same call-local speaker across a change of level.
        // A foreground cue describes this span only, not a new speaker.
        if (parts && foregroundDb && !draft && !streaming && !reason)
          return '前景人声（说话人 '+name+'，比此前四秒响约'+foregroundDb+'分贝）：'+text;
        if (!parts && t?.contrast && !reason)
          return '前景人声（说话人 '+name+'，比此前四秒响约'+Math.round(t.rise)+'分贝）：'+text;
        if (!parts && t?.quieter && t.ignored && !reason) return '此前持续的背景人声（说话人 '+name+'）：'+text;
        return '说话人 '+name+(info.length ? '（'+info.join('，')+'）' : '')+'：'+text;
      };
      const conflicts=id=>referenceLocal && (id===gallery.get(referenceLocal) ||
        turns.some(p=>p.start>=resetAt && p.activity==='reference' && p.person===id));
      const uncertain=(cue,id)=>(cue==='other' || cue==='weak') && conflicts(id);
      if (!parts) return line(uncertain(cue,visible(t)) ? '未区分' :
        single??'未区分',message.content,t?.streaming,cue,t?.filteredFor,undefined,t?.review?.reason);
      let offset=0;
      return parts.map(p=>{
        const {text,mixed,streaming,activity,filteredFor,foregroundDb}=p;
        const person=visible(p);
        // A language observation belongs to the confirmed words of a
        // single speaker. Never copy a whole-item label across speakers.
        const original=offset;offset+=text.length;
        const labelled=annotatePart && !mixed && !streaming ? annotatePart(text,original) : text;
        return line(mixed ? mixed.map(label).join('、') : uncertain(activity,person) ?
          '未区分' : person ? label(person) : '未区分',labelled,streaming,activity,filteredFor,foregroundDb,p.review?.reason);
      }).join('\n');
    },
    speaker(message,draft=false,observation){
      const id=visible(draft?active:observation??messages.get(message));
      // Provisional local slots are not evidence of a second participant.
      // A first ASR label can supersede one of them while Ultra is preparing
      // an otherwise identical, single-speaker turn.
      if (!id || gallery.size<2 || (observer && !multiple(true))) return;
      return String.fromCharCode(64+id);
    },
    joined(id,prior,prefix,joinText){
      if (closed || latest?.id!==id || turns.at(-1)!==latest) return;
      if (!prior || !prior.id) return;
      let merged;
      if (prefix && prior!==latest) {
        let old=spans(prior), before=old.map(p=>p.text).join('');
        const next=spans(latest);
        // A rejected first pass can support speech, never an action. When
        // a *new*, non-overlapping final arrives, carry only the confirmed
        // spans forward. Do not turn the draft into confirmed history or
        // propagate its speech-only restriction to every later utterance.
        const confirmedOnly=prefix===before && latest.start>=prior.end &&
          !tentativeSpeech(latest) && old.some(p=>p.streaming);
        if (confirmedOnly) {
          log({kind:'continued',via:'confirmed-only'});
          old=old.filter(p=>!p.streaming);
          if (!old.length) return latest.text;
          prefix=before=old.map(p=>p.text).join('');
        }
        merged=joinText(prefix,latest.text);
        latest.overlap ||= prior.overlap;
        latest.combined=merged;
        if (prefix!==before) {
          // Unknown provenance must never enable a tool.
          latest.streaming ||= tentativeSpeech(prior);
        } else if (confirmedOnly ? multiple() : latest.streaming || prior.streaming || prior.mixed ||
            latest.mixed || prior.parts || latest.parts || prior.sections || person(prior)!==person(latest) ||
            prior.review?.reason!==latest.review?.reason || prior.review?.person!==latest.review?.person ||
            prior.filteredFor!==latest.filteredFor || prior.balance!==latest.balance ||
            Boolean(prior.presentInMix)!==Boolean(latest.presentInMix) ||
            prior.activity && latest.activity && prior.activity!==latest.activity) {
          const gap=merged.slice(before.length,merged.length-latest.text.length);
          latest.sections=[...old.slice(0,-1),{...old.at(-1),text:old.at(-1).text+gap},...next];
        }
      }
      if (prior.used) return merged;
      latest.prefix=[...(prior.prefix ?? []),prior].filter(t=>!t.streaming).slice(-24);
      prior.prefix=null;
      return merged;
    },
    waiting(t){
      if (closed || !t?.id || t.used || t.waiting || t.ignored) return;
      t.waiting=true;
      notify({kind:'waiting',turnId:t.id});
    },
    used,
    // A confirmed read can be followed by several seconds of results.
    // Pre-warm only a corroborated meter for this turn. Pairing still
    // requires audible replies. Nothing here dispatches an operation.
    lookup(t) {
      if (closed || !speakerTurns || !t || latest!==t || !t.used || t.answered || t.ignored) return;
      t.lookup=true;
      learn(t,true);
    },
    // A lookup can finish just as the quieter channel returns. Its
    // answer belongs to the earlier foreground turn; do not label
    // either turn as answered. Recheck only an A/B/A acoustic contrast
    // with two independent clips of B and an earlier clip of A. This
    // feeds the activity meter, never pairing, tools or the floor.
    renderedUnderAside(t) {
      if (!guardEnrollment || closed || !activity || referenceLocal || owner || !t ||
          t!==turns.at(-2) || !latest || latest!==turns.at(-1) || t.start<resetAt ||
          !t.contrast || t.answered || !t.used || t.ignored || t.handoff ||
          t.streaming || t.parts || t.sections || t.mixed || t.playing || t.overlap ||
          !t.clearStart || !t.who?.reliable || !t.who.local || at-t.end>8000) return;
      const before=turns.at(-3);
      if (!before?.ignored || before.start<resetAt || before.person!==latest.person ||
          before.code!==latest.code || before.person===t.person || latest.handoff ||
          latest.parts || latest.sections || latest.mixed || latest.playing || latest.overlap ||
          latest.used || latest.waiting || latest.answered || latest.start<t.end ||
          latest.start-t.end>600 || latest.end-latest.start>1500 || latest.end>at) return;
      checkLookupContrast(t);
    },
    // The receipt may reach the speaker before the next partial has
    // finalized. It cannot count as an answer or a pairing. The earlier
    // definite interval alone is eligible for an independent A/B check.
    renderedInMix(t,receiving) {
      if (!guardEnrollment || !receiving || closed || !activity || referenceLocal || owner ||
          !t || t!==latest || latest!==turns.at(-1) || t.start<resetAt || t.end>at || at-t.end>8000 ||
          !t.contrast || t.answered || !t.used || t.ignored || t.handoff || t.streaming ||
          t.parts || t.sections || t.mixed || t.playing || t.overlap || !t.clearStart ||
          !t.who?.reliable || !t.who.local) return;
      checkLookupContrast(t);
    },
    answered(t,replyId){
      if (closed || !t?.id || t.answered) return;
      const recovered=t.ignored || t.waiting;
      used(t);
      if (replyId) t.replyId=replyId;
      t.answered=true;
      // The first released PCM, not a draft, turn number, or a tool
      // request. If we are talking to a non-reference voice, don't cut
      // their next sentence out of the ASR feed as a side effect of an
      // unrelated aside. Identity and the decision to speak stay separate.
      if (preserveMix && guardEnrollment && replyId && t===latest &&
          t.start>=resetAt && t.end<=at && at-t.end<=8000 && !recovered &&
          !t.streaming && !t.parts && !t.mixed && !t.sections &&
          (t.activity==='reference' || t.activity==='other')) {
        activity?.exchange?.(at,t.activity);
      }
      learn(t);
    },
    aside(t){
      if (closed || !t?.id || t.used || t.ignored) return;
      // Ultra declined this aside. Only clean evidence that the same
      // sound continues can start focus. A gap re-opens the microphone.
      if (t===latest && t.activity==='other' && !t.mixed && !t.parts &&
          !t.handoff && at-t.end<=2400 && t.end<=at && onlyBackground()) activity.overlap(at);
      t.ignored=true;
      log({kind:'context',person:visible(t)});
      notify({kind:'turn',turnId:t.id,reason:'context',reference:owner?'matched':'waiting',via:'reply',excerpt:t.text});
    },
    reset(){
      if (closed) return;
      clearSplit();
      resetAt=at;
      referenceClips.clear();
      activity?.close();
      // This creates a cold observer. Its worker only starts on enroll().
      coldMeter();
      endPreview();
      // A camera handover borrows this call. Drop its pending input and
      // audio, but preserve the speaker labels of the accepted history.
      audio.chunks.length=0;
      focusedGap=undefined;
      playbackId=latest=consumed=null;
    },
    close,
  };
}
