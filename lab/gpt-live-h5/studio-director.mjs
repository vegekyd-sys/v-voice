// Optional visual side channel. The server owns call identity, checks
// the portrait gate and passes its existing Ultra chat here. No keys, direct
// fetch, speech, tools, logging or independent fallback provider in this path.
import {createHash} from 'node:crypto';
import {createStudioGrammar} from './studio-director-grammar.mjs';

const limitMs = 1500;
const live = check => { try { return check()===true; } catch { return false; } };
function usageOf(usage) {
  const totals = {};
  for (const key of ['prompt_tokens','completion_tokens','total_tokens']) {
    const n=usage?.[key];
    if (Number.isSafeInteger(n) && n>=0) totals[key]=n;
  }
  if (Object.keys(totals).length) return totals;
}

// A complete, validated response is needed, even when the first chunk happens
// to be complete JSON. A later tool call or extra prose invalidates it.
async function request(chat,input,flight,elapsed,{framing,decode,decisionField}) {
  const {controller} = flight;
  const {signal} = controller;
  const messages = [{role:'system',content:framing(input,flight.opening,flight.named,flight.smile)},{role:'user',content:JSON.stringify(input)}];
  let text='', packets=0;
  for await (const part of chat({messages,tools:[],signal,disposition:true,maxTokens:40,...(flight.named?{}:{temperature:.2})})) {
    if (signal.aborted) return;
    if (!live(flight.current)) return controller.abort('superseded');
    if (elapsed()>=limitMs) return controller.abort('expired');
    if (++packets>96) return controller.abort('invalid');
    if (part?.type==='usage') {
      const usage=usageOf(part.usage);
      if (usage) flight.stats.usage=usage;
    } else if (part?.type==='text' && typeof part.text==='string' && text.length+part.text.length<=128) {
      if (part.text) flight.stats.firstTokenMs??=Math.round(elapsed());
      text+=part.text;
    } else if (part?.type!=='reasoning') {
      return controller.abort('invalid');
    }
  }
  const choice=decode(text,{legacy:!flight.named,smile:flight.smile});
  if(!choice && flight.named)flight.stats.decisionField=decisionField(text,flight.smile);
  return choice;
}

export function createStudioDirector({chat,profile,now=()=>performance.now()}) {
  const grammar=createStudioGrammar(profile);
  const {visualInput,validStamp,meaning,admit}=grammar;
  const owners=new Map();
  function forget(owner) {
    owners.get(owner)?.flight?.controller.abort('superseded');
    owners.delete(owner);
  }
  function reserve(owner) {
    if (!owners.has(owner)) {
      if (owners.size>=64) forget(owners.keys().next().value);
      owners.set(owner,{revision:0,epoch:-1,generation:-1,starts:[]});
    }
    return owners.get(owner);
  }

  function begin(row,input,key,start,named,smile) {
    const controller=new AbortController(), {signal}=controller;
    const flight={controller,start,key,named,smile,stats:{},opening:input.speaking==='assistant'&&row.previous?.speaker!=='assistant'};
    row.flight=flight;
    const elapsed=()=>Math.max(0,now()-start);
    // Race cancellation independently of the transport. A provider which
    // ignores abort must not keep a hung call or publish its late result.
    const stopped=new Promise(resolve=>signal.addEventListener('abort',
      ()=>resolve({reason:signal.reason}),{once:true}));
    const deadline=setTimeout(()=>controller.abort('expired'),limitMs);
    let deferred;
    async function run() {
      // Preserve the portrait's per-call budget. The newest wording can
      // replace the previous one inside the short spacing interval.
      const wait=250-(start-(row.starts.at(-1)??-Infinity));
      if (wait>0) await new Promise(resolve=>{
        deferred=setTimeout(resolve,wait);
        signal.addEventListener('abort',resolve,{once:true});
      });
      if (signal.aborted || !live(flight.current)) return {reason:'superseded'};
      if (elapsed()>=limitMs) return {reason:'expired'};
      const sent=now();
      row.starts=row.starts.filter(at=>sent-at<900000);
      if (row.starts.length>=600) return {reason:'rate_limited'};
      row.starts.push(sent);
      const proposal=await request(chat,input,flight,elapsed,grammar);
      return proposal ? {reason:'selected',proposal} : {reason:'invalid'};
    }
    // The current selector is installed synchronously before a call is sent.
    flight.result=Promise.race([stopped,Promise.resolve().then(run)])
      .catch(()=>({reason:'unavailable'}))
      .finally(()=>{clearTimeout(deadline);clearTimeout(deferred);});
    return flight;
  }

  async function select({owner,context:c,isCurrent=()=>true,signal}={}) {
    const start=now(), stamp=c?.studio;
    let origin=start;
    const revision=Number.isSafeInteger(c?.revision) && c.revision>0 ? c.revision : 0;
    const meta=validStamp(stamp)?{v:1,epoch:stamp.epoch,generation:stamp.generation}:null;
    const done=(reason,decision,stats)=>({
      reason,revision,durationMs:Math.max(0,Math.round(now()-origin)),...stats,
      ...(meta && {studio:{...meta,...decision}})
    });
    if (!meta || !revision || typeof owner!=='string' || !owner || owner.length>256 ||
        (c.voiceSessionId!==undefined && c.voiceSessionId!==owner)) return done('invalid');
    const current=()=>!signal?.aborted && live(isCurrent);
    if (!current()) return done('superseded');
    const input=visualInput(c,!!profile.expressive);
    if (!input || (stamp.attention?.waiting===true&&
        (!input.attention?.waiting||input.playing||input.partial||!input.turns.some(t=>t.role==='user'))))
      return done('invalid');
    const row=reserve(owner);
    if (revision<=row.revision || meta.epoch<row.epoch || meta.generation<row.generation)
      return done('superseded');
    // No raw transcript is retained for duplicate checks. A fresh speech
    // epoch or listener generation may legitimately repeat the same words.
    const named=stamp.readings===1;
    const smile=!!profile.expressive&&named&&stamp.smile===1;
    const key=createHash('sha256').update(smile?'smile':named?'named':'legacy').update(meaning(input)).digest('hex');
    const same=meta.epoch===row.epoch && meta.generation===row.generation;
    Object.assign(row,{revision,epoch:meta.epoch,generation:meta.generation});
    if (!same) row.previous=null;
    if (row.flight && (!same || row.flight.key!==key || row.flight.controller.signal.aborted || stamp.reduced)) {
      row.flight.controller.abort('superseded');
      row.flight=null;
    }
    if (stamp.reduced) return done('reduced');
    if (typeof chat!=='function') return done('unavailable');
    if (!row.flight && row.previous?.key===key && start-row.previous.at<4000) return done('duplicate');

    // A retransmitted in-flight context shares one request. Only the newest
    // revision can consume it, without moving the original deadline.
    const flight=row.flight??begin(row,input,key,start,named,smile);
    // Even after a retransmission, firstTokenMs and durationMs must share
    // one origin. The page measures its own request latency separately.
    origin=flight.start;
    flight.current=current;
    flight.replace?.();
    const newer=new Promise(resolve=>{flight.replace=()=>resolve({reason:'superseded'});});
    const active=()=>owners.get(owner)===row && row.flight===flight && row.revision===revision;
    const cancel=()=>{if (active()) flight.controller.abort('superseded');};
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      const result=await Promise.race([flight.result,newer]);
      if (!active() || !current()) return done('superseded');
      if (now()-flight.start>=limitMs) return done('expired',null,flight.stats);
      if (result.reason!=='selected') return done(result.reason,null,flight.stats);
      const decision=admit(result.proposal);
      // A visual wait carries the most recent words for context. It cannot
      // consume the start of a spoken reply or announce a new speaker.
      row.previous={key,at:now(),speaker:input.attention?.waiting?row.previous?.speaker:input.speaking};
      return done('selected',decision,flight.stats);
    } finally {
      signal?.removeEventListener('abort',cancel);
      if (active()) row.flight=null;
    }
  }
  return {select,forget};
}
