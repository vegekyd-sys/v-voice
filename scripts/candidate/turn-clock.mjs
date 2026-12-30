// Read-only transport audit. Only device clocks and numeric counters are
// retained. No audio, message content, credentials, or identifiers in output.
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';

export function inputClock(events) {
  const reports=events.filter(e=>e?.type==='client.playback-stats' &&
    Number.isFinite(e.at) && e.stats?.contextSampleRate>0 && Number.isFinite(e.stats.contextTimeMs) &&
    Number.isSafeInteger(e.stats.inputFrames) && e.stats.inputFrames>0).sort((a,b)=>a.at-b.at);
  if (reports.length<2) return {eligible:false,reason:'no-clock'};
  const first=reports[0], last=reports.at(-1), x=first.stats, y=last.stats;
  const deviceHz=y.contextSampleRate;
  const wallMs=last.at-first.at, deviceMs=y.contextTimeMs-x.contextTimeMs;
  const micMs=20*(y.inputFrames-x.inputFrames);
  if (reports.some(({stats:s},i)=>s.contextSampleRate!==deviceHz ||
      (i>0 && (s.inputFrames<reports[i-1].stats.inputFrames || s.contextTimeMs<reports[i-1].stats.contextTimeMs))))
    return {eligible:false,reason:'reset'};
  if (wallMs<5000 || deviceMs<5000 || micMs<=0) return {eligible:false,reason:'short'};
  const ratio=micMs/deviceMs;
  const discontinuity=reports.some(e=>e.stats.trackMuted || e.stats.pageHidden ||
    (e.stats.contextState && e.stats.contextState!=='running'));
  const delta=k=>[x[k],y[k]].every(Number.isFinite)?y[k]-x[k]:null;
  return {eligible:true,deviceHz,wallMs,deviceMs,micMs,ratio,discontinuity,
    // Flag timing defects independently of the turn score. An old build
    // with a broken time base is still a valid control under the same clock.
    nominal:Math.abs(1-ratio)<=.02, sentOpus:delta('inputOpusPackets'),
    dropped:delta('droppedInputFrames'),shed:delta('lagShedFrames'),
    underflows:delta('underflows'),burstUnderflows:delta('burstUnderflows')};
}

export async function auditClocks(lines) {
  const calls=new Map();
  let malformed=0;
  for await (const line of lines) {
    if (!line.includes('client.playback-stats')) continue;
    let e;
    try { e=JSON.parse(line); } catch { malformed++; continue; }
    if (!e?.voiceSessionId || e.type!=='client.playback-stats') continue;
    if (!calls.has(e.voiceSessionId)) calls.set(e.voiceSessionId,[]);
    const {type,at,stats}=e;
    calls.get(e.voiceSessionId).push({type,at,stats});
  }
  const groups=new Map(),excluded={};
  for (const events of calls.values()) {
    const c=inputClock(events);
    if (!c.eligible) { excluded[c.reason]=(excluded[c.reason]||0)+1; continue; }
    if (!groups.has(c.deviceHz)) groups.set(c.deviceHz,[]);
    groups.get(c.deviceHz).push(c);
  }
  const byRate=[];
  for (const [deviceHz,items] of groups) {
    const ratios=items.map(x=>x.ratio).sort((a,b)=>a-b);
    const i=Math.floor(ratios.length/2);
    byRate.push({deviceHz,calls:items.length,medianRatio:(ratios[i]+ratios[Math.floor((ratios.length-1)/2)])/2,
      nominal:items.filter(c=>c.nominal).length,discontinuous:items.filter(c=>c.discontinuity).length,
      twoThirds:items.filter(c=>Math.abs(c.ratio-2/3)<.02).length});
  }
  return {withReports:calls.size,malformed,excluded,byRate:byRate.sort((a,b)=>a.deviceHz-b.deviceHz)};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await auditClocks(createInterface({input:process.stdin,crlfDelay:Infinity})),null,2));
