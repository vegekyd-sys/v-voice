// Private, call-scoped observer. The production recognizer is the clock
// and the only source of words. Neither system can grant caller privileges.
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
  return {
    pause(at,ms) {
      const begin=at+added;
      added+=ms;
      pauses.push({at,begin,total:added});
      return Buffer.alloc(ms*32);
    },
    restore(packet,after) {
      if (!added) return packet;
      return packet.filter(u=>mic(u.end_time)>after).map(u=>({
        ...timed(u),...(Array.isArray(u.words)?{words:u.words.map(timed)}:{})
      }));
    }
  };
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

export function observeRoom({tracker, localSpeakers=false, speakerTurns=false, evidence, upload, listening, report, listeningForChange, waitingForResult, duringPlayback, onVoice, onBoundary, onStall, pauseAsr: requestPause, now = () => performance.now()}) {
  let closed=false, at=0, active, latest, owner, consumed, lastPlayback=-Infinity, playbackEpoch=0, playbackId;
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
  let lastHint=-Infinity, resetAt=0, observer;
  const watchActivity=()=>speakerTurns && tracker.watchActivity?.({log,upload,onChange:activityChanged}) || null;
  let activity=watchActivity();
  const referenceClips=new Map();
  let referenceLocal, checking;
  // An early, long, answered turn can provide two independent checks
  // before the conversation has two clean turns. This starts the meter
  // only. It cannot promote the speaker into the room's paired reference.
  async function verifyReference(t,clip) {
    if (checking===activity || referenceLocal || !tracker.verifyWindow || !clip || clip.length<3000*32 ||
        t.overlap || t.parts || t.mixed || !t.who.reliable) return;
    const local=t.who.local, epoch=resetAt, meter=activity;
    checking=meter;
    try {
      const first=await tracker.verifyWindow(clip.subarray(0,1500*32));
      if (!first || first!==local || closed || resetAt!==epoch || meter!==activity || referenceLocal) return;
      const last=await tracker.verifyWindow(clip.subarray(-1500*32));
      if (last!==local || closed || resetAt!==epoch || meter!==activity || referenceLocal || t.mixed ||
          t.ignored || !turns.includes(t) || (owner && owner!==local)) return;
      referenceLocal=local;
      referenceClips.clear();
      activity.enroll(clip);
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
  function reference(t) {
    if (!activity || !t || t.parts || t.mixed || tentativeSpeech(t)) return;
    t.activity=activity.relation(t.start,t.end);
    if (t.activity) log({kind:'activity',via:t.activity});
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
      // Only the still untranscribed background can be closed here.
      // A live draft, a held prefix or a normal quiet start stays intact.
      if (edge.at!==at || edge.stop!==at || t || split || !latest || !exchangeSince(resetAt)) return;
      const after=Math.max(resetAt,lastHint,latest.end);
      if (at-after<BACKGROUND_MS || !requestPause(at,at,'speaker-end',{unreported:true,after})) return;
      lastHint=at;
      log({kind:'endpoint',via:'speaker-end',ms:0,basis:'onset'});
      return;
    }
    const matched=t?.stream && edge.stop>t.start && t.stream.text?.trim()===t.text &&
      matchesSpeakerEnd(edge,t.stream);
    // A brief gap can rescue an open exchange just before the next
    // voice enters. Leave short fragments and undrafted audio to ASR.
    if (edge.brief && (!matched || t.pauseSent || edge.at-t.start<2000 ||
        !recentExchange())) return;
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
          t.stream.words.at(-1)?.start_time>lastHint)) return;
    }
    if (!requestPause(at,edge.stop,'speaker-end',{gap:edge.gap,unreported,measured,after})) return;
    lastHint=at;
    if (matched) {
      t.pauseSent=true;
      t.endEvidence=edge;
    }
    log({kind:'endpoint',via:'speaker-end', ms:Math.round(at-edge.stop),
      basis:edge.brief ? 'exchange' : edge.gap ? 'gap' : unreported ? 'unreported' : measured ? 'measured' : 'word'});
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
  function startEnds(offsetMs) {
    const id=++generation;
    const current=()=>!closed && generation===id;
    try {
      const next=tracker.watchEnds({
        offsetMs,
        onEdge:edge=>{ if (current() && observer) earlyEnd(edge); },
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
  function assign(code,local,split=false) {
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
    if (!split && code===0 && local && gallery.has(local)) return gallery.get(local);
    let id=local && gallery.get(local);
    if (!id || [...cloud.values()].includes(id)) {
      if (epoch && id) return;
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
  function spans(t) {
    return t.sections ?? t.parts ?? [{text:t.combined??t.text,person:person(t),mixed:t.mixed,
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
  function learn(t) {
    const {local,segment,reliable}=t.who;
    // A paired label survives a camera exchange. Its audio does not.
    // Only fresh samples of that same local voice may re-arm isolation.
    if (owner && (!activity || referenceLocal || local!==owner)) return;
    if (activity && t.start<resetAt) return;
    if (t.handoff || t.streaming || t.mixed || t.parts || !t.answered || t.ignored || t.playing || !reliable || !local ||
        (t.person && t.person!==gallery.get(local)) || t.end-t.start<1200) return;
    const previous=turns.find(p=>p!==t && p.anchor && (!activity || p.start>=resetAt) && p.who.reliable && p.who.local===local &&
      p.who.segment!==segment && Math.abs(p.end-t.end)<90000);
    t.anchor=true;
    if (activity && !referenceLocal) {
      try {
        for (const prior of referenceClips.keys())
          if (!turns.includes(prior) || at-prior.end>90000) referenceClips.delete(prior);
        const clip=audio.slice(Math.max(t.start,t.end-6000),t.end);
        if (clip.length>=1200*32) {
          const first=previous && referenceClips.get(previous);
          if (first) {
            referenceLocal=local;
            activity.enroll(Buffer.concat([first,clip]));
            referenceClips.clear();
          } else {
            if (!previous) referenceClips.set(t,clip);
            void verifyReference(t,clip);
          }
        }
      } catch { /* An expired sample never stops normal room pairing. */ }
    }
    if (owner || !previous) return;
    owner=local;
    referenceClips.clear();
    if (referenceLocal && owner!==referenceLocal) {
      const pending=activity.drain();
      activity.close();
      if (pending.length) upload(pending);
    }
    try { tracker.pin(local); } catch { unavailable(); return; }
    notify({kind:'room',reference:'matched',person:number(local)});
    log({kind:'paired',person:number(local)});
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
    const id=person(t);
    if (t.mixed && !t.mixedSent) {
      t.mixedSent=t.tagged=true;
      log({kind:'participant',via:'mixed'});
      notify({kind:'participant',turnId:t.id,person:t.mixed[0],mixed:t.mixed,via:'mixed'});
    }
    if (id && !t.tagged) {
      t.tagged=true;
      const via=t.parts?'split':t.timed?'timed':t.code!=null?'asr':t.verified?'window':'local';
      log({kind:'participant',person:id,via});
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
      const people=spans.flatMap(p=>p.mixed??[person(p)]).filter(Boolean);
      if (people.length && (spans.length>1 || gallery.size>1 || t.mixed))
        log({kind:'sent',people,playing:Boolean(t.overlap)});
    },
    playbackStarted(id){
      // An underrun can restart playback several times inside one answer.
      // Unknown audio and genuinely new replies still invalidate previews.
      if (!id || id!==playbackId) playbackEpoch++;
      playbackId=id;
      lastPlayback=at;
      if (active) active.overlap=true;
    },
    focused(pcm) {
      if (!activity || closed) return pcm;
      const recent=activity.isolating(at) && evidence?.between(at-800,at);
      const quiet=recent && !recent.voicedMs && recent.peakDb!=null && recent.peakDb<=-47;
      return activity.frame(pcm,at,quiet);
    },
    isolating() {return Boolean(!closed && activity?.isolating(at));},
    drain() {return activity?.drain();},
    beforeUpload(evidence) {
      // This is a level rise in the *raw mix*. With the other voice
      // removed, ASR may already have heard silence and the start of a
      // quiet interruption. A second synthetic gap can split that word.
      if (closed || active || split || !latest || at-latest.end<BACKGROUND_MS ||
          activity?.isolating(at)) return;
      try { observer?.beforeUpload?.(evidence); }
      catch { noEnds(); }
    },
    push(pcm,held,playing) {
      if (closed) return;
      at+=pcm.length/32;
      if (playing) lastPlayback=at;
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
          return words(tail) ? [{...u,text:tail.trim(),start_time:end,words:[]}] : [];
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
          } else if (!t.mixed && t.code!=null) t.person=assign(t.code,t.who.local);
        }
        reference(t);
        if (owner && !t.parts && !t.mixed && t.activity==='reference') t.person=number(owner);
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
      return latest;
    },
    remember(message,t){if (!closed && t?.id) messages.set(message,t);},
    listened(message){
      const t=messages.get(message);
      return !closed && gallery.size>=2 && t?.ignored && !t.parts && !t.sections && !t.mixed && Boolean(person(t));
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
    activityCue(draft,t) {
      if (draft) t=active;
      if (closed || !t || !activity || t.mixed || t.parts || t.sections || tentativeSpeech(t)) return;
      const cue=draft ? activity.relation(t.start,t.end) : t.activity;
      if (cue!=='reference' || multiple(true)) return cue;
    },
    microphoneTurn(message,draft=false){
      const t=draft ? active : messages.get(message);
      if (t && !closed) return t.overlap ? 'overlap' : 'turn';
    },
    // One user turn per packet. Keep the recognizer's protocol out of
    // the natural-language channel, including for a streaming preview.
    // Labels come only from this call. No user text becomes a new role.
    content(message,draft=false){
      const t=draft ? active : messages.get(message);
      // A missing label on an empty second pass is not a new person.
      if (t?.streaming && !multiple()) return message.content;
      const parts=this.sections(message);
      const single=this.speaker(message,draft);
      const cue=this.activityCue(draft,t);
      if (!parts && !single && !cue) return message.content;
      const label=id=>String.fromCharCode(64+id);
      const line=(name,text,streaming=false)=>{
        const note=cue==='reference' ? '与通话前段的参考声线相符' : cue==='other' ?
          '与通话前段的参考声线不同' : cue==='overlap' ? '包含多种声音' : '';
        const info=[note,t?.overlap && '与 V 同时',streaming && '转写中'].filter(Boolean);
        return '说话人 '+name+(info.length ? '（'+info.join('，')+'）' : '')+'：'+text;
      };
      if (!parts) return line(cue==='other' && referenceLocal && person(t)===gallery.get(referenceLocal) ? '未区分' :
        single??'未区分',message.content,t?.streaming);
      return parts.map(({text,person,mixed,streaming})=>
        line(mixed ? mixed.map(label).join('、') : person ? label(person) : '未区分',text,streaming)
      ).join('\n');
    },
    speaker(message,draft=false,observation){
      const id=person(draft?active:observation??messages.get(message));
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
            latest.mixed || prior.parts || latest.parts || prior.sections || person(prior)!==person(latest)) {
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
    answered(t){
      if (closed || !t?.id) return;
      used(t);
      t.answered=true;
      learn(t);
    },
    aside(t){
      if (closed || !t?.id || t.used || t.ignored) return;
      t.ignored=true;
      log({kind:'context',person:person(t)});
      notify({kind:'turn',turnId:t.id,reason:'context',reference:owner?'matched':'waiting',via:'reply',excerpt:t.text});
    },
    reset(){
      if (closed) return;
      clearSplit();
      resetAt=at;
      referenceClips.clear();
      activity?.close();
      referenceLocal=checking=undefined;
      // This creates a cold observer. Its worker only starts on enroll().
      try { activity=watchActivity(); }
      catch { activity=null;log({kind:'activity',via:'unavailable'}); }
      endPreview();
      // A camera handover borrows this call. Drop its pending input and
      // audio, but preserve the speaker labels of the accepted history.
      audio.chunks.length=0;
      playbackId=latest=consumed=null;
    },
    close,
  };
}
