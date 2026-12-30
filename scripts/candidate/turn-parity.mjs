// Supplemental diagnostics, independent of success. Never filter the
// registered denominator based on the answers or on the observed timing.
import {microphoneSpan} from './turn-meter.mjs';
const finite=Number.isFinite;
function distribution(xs) {
  const sorted=xs.filter(finite).sort((a,b)=>a-b);
  const at=p=>sorted[Math.ceil(sorted.length*p)-1]??null;
  return {n:sorted.length,median:at(.5),p95:at(.95),max:at(1)};
}
function compare(rows) {
  const both=rows.filter(pair=>pair.every(finite));
  return {planned:rows.length,a:distribution(both.map(x=>x[0])),b:distribution(both.map(x=>x[1])),
    delta:distribution(both.map(([a,b])=>b-a)),absoluteDelta:distribution(both.map(([a,b])=>Math.abs(b-a)))};
}

// The gate observes a particular rendered line. The final trip from
// waitForFunction to feed and the scheduled cue also take time. Recover
// the actual amount of voiced audio heard at insertion, before the first
// mic frame. Repeated injections on one line have independent budgets.
export function triggerAudit(plan,run) {
  const frames=run?.trace?.out;
  return plan.clips.flatMap(([, , ,when,after,minimum],i)=>{
    if(when!=='speaking' && when!=='answer')return [];
    const current=run?.clips?.[i];
    const previous=run?.clips?.[i-1];
    if(!frames || !current || !previous)return [null];
    const from=previous.at+previous.duration;
    const to=current.at;
    if(!(to>=from+after-20))return [null];
    const voiced=frames.filter(([at,db,n])=>at>=from && at<to && n && db> -55);
    const last=voiced.at(-1);
    if(!last)return [null];
    const line=voiced.filter(v=>v[2]===last[2]);
    const excess=line.length*20-minimum;
    return [{excess:Math.round(excess),gap:Math.round(to-last[0]),
      present:to-last[0]<=140 && line.filter(v=>to-v[0]<=260).length>=4,
      // One frame of timestamp uncertainty. The app cannot make an old
      // intervention successful by playing a different line at this time.
      enough:excess>=-20}];
  });
}

export function pairedPace(pairs,cues) {
  const observations=pairs.flatMap(([a,b])=>a.turns.map((x,i)=>[x,b.turns[i]]));
  const stops=observations.filter(([t])=>['listen','take','reply'].includes(t.expected));
  const replies=observations.filter(([t])=>['reply','follow'].includes(t.expected));
  const values=(list,fn)=>list.map(pair=>pair.map(fn));
  const gates=cues.flatMap(([a,b])=>a.map((x,i)=>[x,b[i]]));
  const matched=gates.filter(p=>p.every(x=>x?.present && x.enough));
  const action=t=>t.ok && !t.returned && finite(t.stopMs)?t.stopMs:null;
  const profile=stops.map(pair=>pair.map(action));
  const outcomes=[400,600,800,1000,1500,2000,3000].map(ms=>{
    const counts={ms,both:0,lost:0,gained:0,neither:0};
    for (const [a,b] of profile) {
      const win=x=>finite(x)&&x<=ms;
      counts[win(a)?win(b)?'both':'lost':win(b)?'gained':'neither']++;
    }
    return counts;
  });
  return {speaking:{planned:gates.length,bothPresent:matched.length,
      presence:[0,1].map(i=>({
        reached:gates.filter(p=>p[i]!=null).length,
        present:gates.filter(p=>p[i]?.present).length,
        tooEarly:gates.filter(p=>p[i]&&!p[i].enough).length})),
      aboveBudgetMs:compare(values(matched,x=>x.excess)),
      lastSoundGapMs:compare(values(matched,x=>x.gap))},
    openingMs:compare(values(pairs,x=>x.openingMs)),
    stopWhenBothCorrectMs:compare(profile),
    replyWhenBothCorrectMs:compare(values(replies,t=>t.ok?t.replyMs:null)),
    correctByDeadline:outcomes};
}

// Was the phone in a comparable part of the answer at the actual mic
// onset? In a mix the first sound in the file can predate the speaker by
// seconds. Keep the two observations distinct. This uses no cut, pause,
// reply or success result and never moves a cue or a scoring boundary.
export function exposureAudit(plan,run) {
  let index=-1;
  const out=run?.trace?.out;
  return plan.clips.flatMap(([,duration,expected,when,after,minimum,,onset,finish],i)=>{
    if (expected) index++;
    if (!expected || (when!=='speaking' && when!=='answer')) return [];
    const row={index,delayed:onset>0};
    const current=run?.clips?.[i], previous=run?.clips?.[i-1];
    if (!out || !current || !previous) return [row];
    const from=previous.at+previous.duration;
    if (!(current.at>=from+after-20)) return [row];
    const span=microphoneSpan(run.trace,{at:current.at,duration,onset,finish,until:run.clips[i+1]?.at});
    if (!span) return [row];
    const frames=out.filter(([at,db,line])=>at>=from && at<span.start && line && db> -55);
    const gate=frames.findLast(f=>f[0]<current.at);
    const last=frames.at(-1);
    if (!gate || gate[2]!==last[2]) return [row];
    const voice=frames.filter(f=>f[2]===gate[2]);
    if (voice.filter(f=>f[0]<current.at).length*20<minimum-20 ||
        span.start-last[0]>140 || voice.filter(f=>span.start-f[0]<=260).length<4) return [row];
    return [{...row,voiced:voice.length*20,gap:span.start-last[0],
      lead:Math.round(span.start-current.at)}];
  });
}

// A sensitivity analysis, never the primary score. In particular an
// earlier false alarm can prevent the next injection on only one arm.
export function pairedExposure(pairs,exposures) {
  const rules={voicedMs:120,leadMs:80,gapMs:60};
  const rows=exposures.flatMap(([a,b],p)=>a.map((x,i)=>{
    const y=b[i];
    if (x.index!==y?.index || x.delayed!==y.delayed) throw Error('Mismatched cue observations');
    return {a:x,b:y,turns:pairs[p].map(t=>t.turns[x.index])};
  }));
  const counts=xs=>{
    const side=i=>{
      const turns=xs.map(x=>x.turns[i]);
      const stops=turns.filter(t=>['take','reply','listen'].includes(t.expected));
      const keeps=turns.filter(t=>t.expected==='keep');
      return {stops:stops.length,ok:stops.filter(t=>t.ok).length,
        withinSecond:stops.filter(t=>t.ok && !t.returned && finite(t.stopMs) && t.stopMs<=1000).length,
        keeps:keeps.length,continued:keeps.filter(t=>t.ok).length};
    };
    return {n:xs.length,a:side(0),b:side(1)};
  };
  const group=xs=>{
    const matched=xs.filter(({a,b})=>finite(a.voiced)&&finite(b.voiced));
    const tight=matched.filter(({a,b})=>Math.abs(a.voiced-b.voiced)<=rules.voicedMs &&
      Math.abs(a.lead-b.lead)<=rules.leadMs && Math.abs(a.gap-b.gap)<=rules.gapMs);
    return {planned:counts(xs),observable:matched.length,tight:counts(tight),
      voicedDeltaMs:distribution(matched.map(({a,b})=>Math.abs(a.voiced-b.voiced))),
      leadDeltaMs:distribution(matched.map(({a,b})=>Math.abs(a.lead-b.lead)))};
  };
  return {rules,all:group(rows),direct:group(rows.filter(r=>!r.a.delayed)),
    afterBed:group(rows.filter(r=>r.a.delayed))};
}
