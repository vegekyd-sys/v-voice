// Offline two-branch audit. A stop before the addressee changes is a
// mistake even if it was followed by a correct handoff on the new clause.
// Supply only the mixed, post-gain 16 kHz mono intervention PCM locally.
import {createHash} from 'node:crypto';
import {evaluateCall} from './turn-ledger.mjs';
import {microphoneSpan} from './turn-meter.mjs';
import {triggerAudit} from './turn-parity.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function verify(kept,changed) {
  for (const {plan,pcm} of [kept,changed]) {
    const {clips,feedback}=plan;
    const [prompt,interruption]=clips;
    if (clips.length!==2 || prompt[2] || prompt[3]!=='drained' || feedback ||
        interruption[3]!=='speaking' || !Buffer.isBuffer(pcm) || pcm.length%2 ||
        pcm.length!==32*interruption[1] || hash(pcm)!==interruption[0])
      throw Error('Unverified intervention');
  }
  const a=kept.plan, b=changed.plan;
  const left=a.clips[1], right=b.clips[1];
  const bytes=right[7]*32;
  if (!['cue','tail','maxWait','deviceHz'].every(k=>a[k]===b[k]) ||
      !same(a.clips[0],b.clips[0]) || !same(left.slice(3,7),right.slice(3,7)) ||
      left[2]!=='keep' || (left[7]??0)!==0 || (left[8]??left[1])!==left[1] ||
      !['reply','listen'].includes(right[2]) || !Number.isSafeInteger(bytes) || bytes%2 ||
      bytes<=0 || bytes>=Math.min(kept.pcm.length,changed.pcm.length) ||
      !kept.pcm.subarray(0,bytes).equals(changed.pcm.subarray(0,bytes)) ||
      kept.pcm.equals(changed.pcm)) throw Error('Unmatched continuation pair');
  return right[7];
}

function examine({plan,run},prefixMs) {
  const receipt=evaluateCall(plan,run);
  const t=receipt.turns[0];
  const trigger=triggerAudit(plan,run)[0];
  const at=run?.clips?.[1]?.at;
  const trace=run?.trace;
  if (!trace || !Number.isFinite(at)) return {observed:false,early:false,ok:false};
  const boundary=at+prefixMs;
  const suffix=plan.clips[1][2]==='keep' ? null : microphoneSpan(trace,run.clips[1]);
  const end=suffix?.start ?? boundary;
  const early=trace.events.some(e=>e.at>=at && e.at<end &&
    ['held','duck','cut','clear'].includes(e.type));
  const observed=!!(trigger?.present && trigger.enough && trace.until>=end &&
    trace.mic.some(([time,db])=>time>=at && time<boundary && db> -55));
  return {observed,early,ok:observed && !early && receipt.ok,stopMs:t.stopMs??null};
}

export function evaluateAddresseePair(kept,changed,deadlineMs=1000) {
  if (!(deadlineMs>0 && Number.isFinite(deadlineMs))) throw Error('Invalid deadline');
  const prefixMs=verify(kept,changed);
  const a=examine(kept,prefixMs), b=examine(changed,prefixMs);
  const both=a.ok && b.ok;
  return {kept:a,changed:b,both,
    timely:both && Number.isFinite(b.stopMs) && b.stopMs<=deadlineMs};
}
