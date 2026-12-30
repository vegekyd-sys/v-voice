// Paired replay accounting. Decide the cases, channels, actions and timing
// *before* listening. Keep missing attempts and incomplete chains visible.
// Only aggregate or case-local numbers leave these functions.
import {createHash} from 'node:crypto';
import {scorePlan, feedbackPath} from './duplex-turns.mjs';
import {inputClock} from './turn-clock.mjs';

const digest = x => createHash('sha256').update(x).digest('hex');
const take = intent => ['take','reply','listen'].includes(intent);
const shape = step => [step.hash,step.duration,step.expected ?? null,step.when,step.after ?? 0,
  step.voicedMs ?? 0,!!step.mark,step.onset ?? null,step.finish ?? null];

// readClip must return the PCM **after** gain, mixing and any augmentation.
// A key covers the whole plan even if a false stop prevents the next cue.
export async function sealPlan({steps,deviceHz,cue=25,tail=5500,maxWait=16000,feedback}, readClip) {
  if (!steps?.some(s=>s.expected) || ![16000,24000,44100,48000].includes(deviceHz) ||
      ![cue,tail,maxWait].every(Number.isFinite) || cue<20 || cue>500 || tail<500 || maxWait<=0)
    throw Error('Invalid benchmark plan');
  const clips=[];
  for (const c of steps) {
    const pcm=await readClip(c.clip,c);
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length%2 || pcm.length>32000*90 ||
        !['clock','speaking','answer','elapsed','drained'].includes(c.when) ||
        c.expected && !['keep','take','reply','listen','wait','follow','silence'].includes(c.expected))
      throw Error('Invalid benchmark step');
    clips.push(shape({...c,hash:digest(pcm),duration:pcm.length/32}));
  }
  const path=feedbackPath(feedback);
  if (path && steps[0].when!=='drained') throw Error('Feedback must start after the greeting');
  const key=digest(JSON.stringify([deviceHz,cue,tail,maxWait,clips,...(path?[path]:[])]));
  return {deviceHz,cue,tail,maxWait,clips,key,...(path && {feedback:path})};
}

function opening(trace,clips) {
  // The greeting has already drained. Count only a fresh enqueue that is
  // subsequently audible, from the last voice packet in the opening prompt.
  const start=clips[0];
  if (!start || start.expected || start.when!=='drained') return null;
  const until=clips[1]?.at ?? trace.until;
  const end=Math.min(until,start.at+start.duration+100);
  const last=trace.mic.findLast(([t,db])=>t>=start.at && t<=end && db> -55);
  const next=trace.out.find(([t,db,n])=>t>=start.at && t<until && db> -55 && n &&
    trace.events.some(e=>e.type==='enqueue' && e.line===n && e.at>=start.at && e.at<=t));
  return last && next ? next[0]-20-last[0] : null;
}

export function evaluateCall(plan,run) {
  const {key,clips,deviceHz,cue,tail,maxWait}=plan;
  const path=feedbackPath(plan.feedback);
  if (key!==digest(JSON.stringify([deviceHz,cue,tail,maxWait,clips,...(path?[path]:[])]))) throw Error('Altered plan');
  const played=run?.clips ?? [];
  if (played.length && JSON.stringify(path)!==JSON.stringify(feedbackPath(run.feedback)) ||
      played.some((c,i)=>JSON.stringify(shape(c))!==JSON.stringify(clips[i])) ||
      (run?.cue!=null && cue!==run.cue) || (run?.tail!=null && tail!==run.tail) ||
      (run?.maxWait!=null && maxWait!==run.maxWait))
    throw Error('Unmatched stimulus');
  const trace=run?.trace;
  if (played.length && trace && (trace.media?.micHz!==deviceHz || trace.media?.speakerHz!==deviceHz))
    throw Error('Unmatched device');
  const status=!run ? 'missing' : !played.length ? 'no-cue' : !trace ? 'no-trace' :
    played.length!==clips.length ? 'incomplete' : run.fail || run.errors ? 'error' : 'complete';
  const clock=inputClock(run?.audit ?? []);
  if (clock.eligible && clock.deviceHz!==deviceHz) throw Error('Inconsistent telemetry');
  const observed=trace ? scorePlan({trace,clips:played,cue,tail,feedback:path}) : [];
  const turns=clips.flatMap(([, ,expected],i)=>{
    if (!expected) return [];
    const x=observed.shift();
    if (!x) return [{expected,eligible:false,reason:i>=played.length?'unreached':'no-trace'}];
    const {key:_,start,lastMic,end,line,replyLine,...metrics}=x;
    return [metrics];
  });
  return {key,status,clock,turns,openingMs:trace?opening(trace,played):null,
    ok:status==='complete' && turns.every(x=>x.eligible && x.ok)};
}

// Nearest-rank. Infinity denotes no valid stop. If the target percentile
// lies among misses we report null, never drop them to make a fast tail.
function quantiles(values) {
  const ordered=[...values].sort((a,b)=>a-b);
  const q=f=>{const x=ordered[Math.ceil(f*ordered.length)-1];return Number.isFinite(x)?x:null;};
  return {count:ordered.length,p50:q(.5),p90:q(.9),p95:q(.95)};
}
const count=(rows,f)=>rows.filter(f).length;
const stopped=t=>t.eligible && t.stopMs!=null && !t.returned;
function totals(turns,budgetMs) {
  const done=turns.filter(stopped);
  const all=turns.filter(x=>take(x.expected) || x.expected==='silence' && !x.alreadySilent);
  const replies=turns.filter(x=>x.expected==='reply'||x.expected==='follow');
  const answered=replies.filter(x=>x.ok && x.replyMs!=null);
  const waits=turns.flatMap(t=>t.recovery?[t.recovery]:[]);
  const reasons={};
  for (const x of turns) if (!x.eligible) reasons[x.reason]=(reasons[x.reason] ?? 0)+1;
  return {planned:turns.length,eligible:count(turns,x=>x.eligible),reasons,
    ...(turns.some(t=>t.expected==='keep') && {recovery:{
      measured:waits.length,held:count(waits,x=>x.gaps>0),stillMissing:count(waits,x=>x.censored),
      atLeastOneSecond:count(waits,x=>x.longestMs>=1000),
      totalObservedMs:waits.reduce((s,x)=>s+x.totalMs,0),
      longestUntilHeard:quantiles(waits.filter(x=>x.gaps).map(x=>x.censored?Infinity:x.longestMs)),
    }}),
    ...(turns.some(x=>x.expected==='silence') && {
      alreadySilent:count(turns,x=>x.alreadySilent),
      stayedSilent:count(turns,x=>x.alreadySilent && x.ok)}),
    ok:count(turns,x=>x.ok),held:count(turns,x=>x.heldMs!=null),
    returned:count(turns,x=>x.returned),cut:count(turns,x=>x.cutMs!=null),
    stopped:done.length,inTime:count(done,x=>x.stopMs<=budgetMs),
    correctInTime:count(done,x=>x.ok && x.stopMs<=budgetMs),
    quietInTime:count(all,x=>x.quietMs!=null && x.quietMs<=budgetMs),
    quietWithoutRetirement:count(all,x=>x.quietMs!=null && x.stopMs==null),
    quietIncludingMisses:quantiles(all.map(x=>x.quietMs??Infinity)),
    stopIfSuccessful:quantiles(done.map(x=>x.stopMs)),
    correctStopIncludingMisses:quantiles(all.map(x=>stopped(x)&&x.ok?x.stopMs:Infinity)),
    responseIfCorrect:quantiles(answered.map(x=>x.replyMs)),
    responseIncludingMisses:quantiles(replies.map(x=>x.ok && x.replyMs!=null?x.replyMs:Infinity))};
}
function changes(pairs,fn) {
  const n={both:0,neither:0,gained:0,lost:0};
  for (const [a,b] of pairs) n[fn(a) ? fn(b)?'both':'lost' : fn(b)?'gained':'neither']++;
  return n;
}
// Coverage and direction are reported together. Neither a failed
// attempt nor an unobserved interval can improve the paired average.
function firstSecond(rows) {
  const valid=t=>t.eligible && Number.isFinite(t.firstSecondMs);
  const both=rows.filter(([a,b])=>valid(a) && valid(b));
  const total=i=>both.reduce((n,pair)=>n+pair[i].firstSecondMs,0);
  const a=total(0), b=total(1);
  const delta=both.map(([x,y])=>y.firstSecondMs-x.firstSecondMs);
  return {planned:rows.length,measured:[0,1].map(i=>count(rows,p=>valid(p[i]))),
    compared:both.length,totalMs:[a,b],deltaMs:quantiles(delta),
    less:count(delta,x=>x<0),equal:count(delta,x=>x===0),more:count(delta,x=>x>0)};
}

export function pairedLedger(pairs,budgetMs=1000) {
  if (!pairs.length || !Number.isFinite(budgetMs) || budgetMs<=0) throw Error('Invalid comparison');
  const matched=[];
  for (const [a,b] of pairs) {
    if (!a.key || a.key!==b.key || a.turns.length!==b.turns.length ||
        a.turns.some((x,i)=>x.expected!==b.turns[i].expected)) throw Error('Unpaired plans');
    for (const [i,t] of a.turns.entries()) matched.push([t,b.turns[i]]);
  }
  const calls=index=>{
    const list=pairs.map(p=>p[index]);
    const openings=list.map(x=>x.openingMs).filter(Number.isFinite);
    return {ok:count(list,x=>x.ok),status:list.reduce((out,x)=>{
      out[x.status]=(out[x.status]??0)+1;
      return out;
    },{}),opening:quantiles(openings),interruptedOpening:count(openings,t=>t< -40)};
  };
  const report={budgetMs,plans:pairs.length,unique:new Set(pairs.map(p=>p[0].key)).size,
    calls:{a:calls(0),b:calls(1),changes:changes(pairs,x=>x.ok)}};
  for (const intent of ['keep','listen','take','reply','wait','follow','silence','intervene']) {
    const rows=matched.filter(([x])=>intent==='intervene'?take(x.expected):x.expected===intent);
    if (!rows.length) continue;
    const scored=rows.filter(([x,y])=>x.eligible && y.eligible);
    const stats=(pairs,i)=>totals(pairs.map(p=>p[i]),budgetMs);
    report[intent]={...(intent==='intervene' && {firstSecond:firstSecond(rows)}),
      a:stats(rows,0),b:stats(rows,1),changes:changes(rows,x=>x.ok),
      paired:{a:stats(scored,0),b:stats(scored,1),changes:changes(scored,x=>x.ok)}};
  }
  return report;
}
