// Fairness check, never an eligibility filter. A client can discard the entire
// interruption while a slow uplink drains. The service's lag is relative to
// the best mark in that call: it is neither RTT nor the cost of the model.
import {pairedLedger} from './turn-ledger.mjs';

const count=x=>Number.isSafeInteger(x) && x>=0;
const limits=Object.freeze({minMarks:5,maxLagMs:500,maxP90DifferenceMs:100});

export function uplinkEvidence(events=[]) {
  const summary=events.filter(e=>e.type==='call.uplink-lag' && e.phase==='summary');
  const s=summary.length===1?summary[0]:null;
  const reports=events.filter(e=>e.type==='client.playback-stats' && e.stats).map(e=>e.stats);
  const flags=events.some(e=>e.type==='call.uplink-lag' && ['behind','rebased'].includes(e.phase));
  // Totals are cumulative. Subtracting the first report would hide lost
  // frames in the first seconds, when the greeting can be interrupted.
  function peak(key) {
    let high=null;
    for(const r of reports)if(count(r[key]))high=Math.max(high??0,r[key]);
    return high;
  }
  const shed=peak('lagShedFrames'),dropped=peak('droppedInputFrames');
  const observed=Boolean(s && [s.p90LagMs,s.maxLagMs,s.marks,s.episodes,s.rebased].every(count) &&
    s.p90LagMs<=s.maxLagMs && s.marks>=limits.minMarks && shed!=null);
  const affected=flags || shed>0 || dropped>0 || summary.some(x=>x.episodes>0 || x.rebased>0);
  return {observed,affected,shed,dropped,
    p90:observed?s.p90LagMs:null,peak:observed?s.maxLagMs:null};
}

export function compareUplinks(planned,measurements) {
  if(planned.length!==measurements.length)throw Error('Unpaired transport evidence');
  const bands={bothAffected:0,onlyA:0,onlyB:0,unverified:0,late:0,similar:0};
  const selected=[];
  for(const [i,[a,b]] of measurements.entries()){
    if(!a.observed || !b.observed)bands.unverified++;
    else if(a.affected || b.affected)bands[a.affected && b.affected?'bothAffected':a.affected?'onlyA':'onlyB']++;
    else if(Math.max(a.peak,b.peak)>limits.maxLagMs || Math.abs(a.p90-b.p90)>limits.maxP90DifferenceMs)bands.late++;
    else {selected.push(planned[i]);bands.similar++;}
  }
  const stats=[0,1].map(i=>{
    const rows=measurements.map(p=>p[i]);
    const measured=rows.filter(r=>r.observed);
    const sum=k=>rows.reduce((s,r)=>s+(r[k]??0),0);
    return {measured:measured.length,affected:rows.filter(r=>r.affected).length,
      shed:sum('shed'),dropped:sum('dropped'),withDropCounter:rows.filter(r=>r.dropped!=null).length,
      peakMs:measured.reduce((m,r)=>Math.max(m??0,r.peak),null)};
  });
  return {limits,bands,stats,similar:selected.length?pairedLedger(selected):null};
}
