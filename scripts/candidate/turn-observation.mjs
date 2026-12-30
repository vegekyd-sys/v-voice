// Two independent clocks. Real calls only know about mic activity and the
// rendered signal. The replay also knows who was supposed to take the floor.
// Never infer stop *intent* or a success rate from passive coincidences.
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {inputClock} from './turn-clock.mjs';

const counters=['overlapStarts','overlapStops','overlapWithinSecond','audibleReturns'];
const valid=n=>Number.isSafeInteger(n) && n>=0 && n<=100000;
const projected=stats=>Object.fromEntries([...counters,'lastOverlapStopMs'].map(k=>[k,stats[k]]));

export function observeCall(events) {
  const reports=events.filter(e=>e.type==='client.playback-stats' && Number.isFinite(e.at) && e.stats)
    .sort((a,b)=>a.at-b.at).map(e=>projected(e.stats));
  const samples=reports.filter(s=>counters.some(k=>s[k]!=null));
  if (!samples.length) return {status:'absent'};
  if (samples.length!==reports.length || samples.some((s,i)=>
      counters.some(k=>!valid(s[k]) || i>0 && s[k]<samples[i-1][k]) ||
      s.overlapWithinSecond>s.overlapStops || s.overlapStops>s.overlapStarts ||
      (s.overlapStops ? !valid(s.lastOverlapStopMs) : s.lastOverlapStopMs!=null)))
    return {status:'inconsistent'};
  const last=samples.at(-1);
  const clock=inputClock(events);
  const bed=events.some(e=>e.stage==='ultra-acoustic' && e.kind==='aligned' && e.overBed===true);
  const ready=events.some(e=>e.stage==='ultra-acoustic' && e.kind==='ready');
  const failed=events.some(e=>e.stage==='ultra-acoustic' && e.kind==='unavailable');
  const held=events.some(e=>e.type==='client.playback-cursor' && e.paused===true);
  const status=!clock.eligible || !clock.nominal || clock.discontinuity ? 'clock' :
    bed ? 'continuous' : last.audibleReturns ? 'resumed' :
    !last.overlapStops ? 'unmeasured' : last.overlapStops!==1 ? 'multiple' : 'single';
  return {status,ready,failed,held,bed,...last};
}

function quantiles(rows) {
  const x=rows.sort((a,b)=>a-b);
  const q=f=>x[Math.ceil(x.length*f)-1]??null;
  return {n:x.length,median:q(.5),p95:q(.95),max:x.at(-1)??null};
}

// Only compare unambiguous single clearances. Counters are cumulative,
// so multiple retirements cannot be matched by subtracting two reports.
// Preserve observed misses and coverage even if there are no matches.
export function calibration(items) {
  const summaries={};
  const errors=[];
  const data={calls:items.length,status:summaries,workerReady:0,workerFailed:0,acknowledgedPause:0,
    returns:0,referenceStops:0,compared:0,within60ms:0,budgetMismatch:0,excludedBed:0};
  for (const {events,turns} of items) {
    const r=observeCall(events);
    summaries[r.status]=(summaries[r.status]??0)+1;
    if(r.ready) data.workerReady++;
    if(r.failed) data.workerFailed++;
    if(r.held) data.acknowledgedPause++;
    data.returns+=r.audibleReturns??0;
    const stops=turns.filter(t=>t.eligible && !t.returned && t.stopMs!=null);
    data.referenceStops+=stops.length;
    if (r.bed) data.excludedBed+=stops.length;
    if (stops.length!==1 || r.status!=='single' ||
        turns.filter(t=>t.cutMs!=null).length!==1) continue;
    const t=stops[0];
    if ((t.stopMs<=1000)!==(r.lastOverlapStopMs<=1000)) data.budgetMismatch++;
    const dt=Math.abs(r.lastOverlapStopMs-t.stopMs);
    if (dt<=60) data.within60ms++;
    data.compared++;
    errors.push(dt);
  }
  return {...data,absoluteErrorMs:quantiles(errors)};
}

// JSONL on stdin. Discard content, raw identities and unrelated telemetry
// as each line arrives. Neither timestamps nor per-call results are output.
export async function auditObservations(lines) {
  const byCall=new Map();
  let malformed=0;
  for await (const line of lines) {
    if(!/client\.playback-(stats|cursor)|ultra-acoustic|call\.media/.test(line))continue;
    let e;
    try { e=JSON.parse(line); } catch {malformed++; continue;}
    if (typeof e?.voiceSessionId!=='string' || !e.voiceSessionId || !Number.isFinite(e.at)) continue;
    const {type,at,paused,kind,overBed,stage}=e;
    let row;
    if (type==='client.playback-stats' && e.stats) {
      const {contextSampleRate,contextTimeMs,inputFrames,trackMuted,pageHidden,contextState}=e.stats;
      row={type,at,stats:{...projected(e.stats),contextSampleRate,contextTimeMs,inputFrames,trackMuted,pageHidden,contextState}};
    } else if (type==='client.playback-cursor') row={type,at,paused};
    else if (type==='call.provider-status' && stage==='ultra-acoustic') row={type,at,stage,kind,overBed};
    else if (type==='call.media') row={type,at};
    else continue;
    if (!byCall.has(e.voiceSessionId)) byCall.set(e.voiceSessionId,[]);
    byCall.get(e.voiceSessionId).push(row);
  }
  const status={},single=[];
  const data={calls:byCall.size,malformed,status,observedStarts:0,observedStops:0,returns:0,
    verifiedRiseOverBed:0,workerReady:0,workerFailed:0};
  for (const events of byCall.values()) {
    const r=observeCall(events);
    status[r.status]=(status[r.status]??0)+1;
    data.observedStarts+=r.overlapStarts??0;
    data.observedStops+=r.overlapStops??0;
    data.returns+=r.audibleReturns??0;
    if(r.ready)data.workerReady++;
    if(r.failed)data.workerFailed++;
    if(r.bed)data.verifiedRiseOverBed++;
    if(r.status==='single')single.push(r.lastOverlapStopMs);
  }
  return {...data,singleMeasuredOverlapMs:quantiles(single)};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await auditObservations(createInterface({input:process.stdin,crlfDelay:Infinity})),null,2));
