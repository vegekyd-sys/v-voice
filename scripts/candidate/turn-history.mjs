// Offline, on the capture host only. A VREC playing marker is received
// by the relay. It cannot establish sound pressure at the phone.
import {streamTake} from '../../lab/realtime-direct-tools/ultra-replay.mjs';
import {pathToFileURL} from 'node:url';

// Convert an older annotation made on the packet-receipt clock. Include
// every microphone packet in [from, until), including tied timestamps.
// Never assume the recording began with packet zero or arrived in real time.
export async function packetInterval({take,receivedFromMs,receivedUntilMs}) {
  if (!Number.isSafeInteger(receivedFromMs) || !Number.isSafeInteger(receivedUntilMs) ||
      receivedFromMs<0 || receivedUntilMs<=receivedFromMs) throw Error('Invalid receipt interval');
  let mic=0, fromMs;
  for await (const {type,ms,data} of streamTake(take)) {
    if (type!=='mic16' || !data.length) continue;
    if (ms>=receivedUntilMs) {
      if (fromMs==null) throw Error('Empty receipt interval');
      return {fromMs,untilMs:mic};
    }
    if (ms>=receivedFromMs) fromMs??=mic;
    mic+=data.length/32;
  }
  throw Error('Missing upper receipt boundary');
}

// All coordinates supplied by the annotator use the concatenated mic16
// sample clock, never a server timestamp or a count of assistant samples.
export async function recordedTurn({take,fromMs,untilMs,onsetMs=fromMs,finishMs=untilMs,expected}) {
  const times=[fromMs,onsetMs,finishMs,untilMs];
  if (!times.every(t=>t>=0 && Number.isSafeInteger(t*16)) ||
      !(fromMs<=onsetMs && onsetMs<finishMs && finishMs<=untilMs && untilMs-fromMs<=90000) ||
      !['keep','take','listen','reply'].includes(expected)) throw Error('Invalid recording annotation');
  const buffers=[];
  let mic=0, previous, playing, anchor;
  for await (const {type,ms,data} of streamTake(take)) {
    if (type==='playing') {
      // Duplicated starts can be old, censored playback. Do not silently
      // rebase a planned cue on a more convenient marker.
      playing=playing ? {ambiguous:true} : {start:mic,at:ms,previous,maxGap:0};
      continue;
    }
    if (type==='quiet') {
      if (playing && !playing.ambiguous) playing.quiet=mic;
      playing=null;
      continue;
    }
    if (type!=='mic16' || !data.length) continue;
    const end=mic+data.length/32;
    if (playing && !playing.ambiguous && !anchor) {
      playing.next??=ms;
      if (previous!=null) playing.maxGap=Math.max(playing.maxGap,ms-previous);
    }
    if (mic<=onsetMs && end>onsetMs) {
      if (playing?.ambiguous || playing?.previous==null) throw Error('Missing or ambiguous playback clock');
      anchor=playing;
      anchor.onsetPacket=ms;
    }
    if (end>fromMs && mic<untilMs) {
      const a=Math.max(fromMs,mic)-mic, b=Math.min(untilMs,end)-mic;
      buffers.push(data.subarray(a*32,b*32));
    }
    mic=end;
    previous=ms;
    if (mic>=untilMs) break;
  }
  if (mic<untilMs || !anchor) throw Error('Incomplete recording');
  const after=fromMs-anchor.start;
  if (after<600 || after>90000) throw Error('Outside elapsed trigger range');
  const source=Buffer.concat(buffers);
  if (source.length!==(untilMs-fromMs)*32) throw Error('Unmatched input clock');
  const elapsedAtOnset=onsetMs-anchor.start;
  return {
    source,
    step:{when:'elapsed',expected,after,onset:onsetMs-fromMs,finish:finishMs-fromMs},
    // Separate receipt-time diagnostics. A gap, buffering or clock drift
    // belongs in the report. None may stretch or reschedule the microphone.
    reference:{
      markerMicMs:anchor.start,markerRelayMs:anchor.at,onsetFromMarkerMs:elapsedAtOnset,
      onsetPacketFromMarkerMs:anchor.onsetPacket-anchor.at,
      markerBracketMs:anchor.next-anchor.previous,
      maxPacketGapMs:anchor.maxGap,
      quietDuringClipMs:anchor.quiet!=null && anchor.quiet<untilMs ? anchor.quiet-fromMs : null,
    },
  };
}

// Inspection never writes a PCM fixture or prints an identifier.
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [take,from,until,expected,onset,finish,...rest]=process.argv.slice(2);
  try {
    if (rest.length || !expected) throw Error();
    const {step,reference}=await recordedTurn({take,fromMs:Number(from),untilMs:Number(until),expected,
      onsetMs:Number(onset??from),finishMs:Number(finish??until)});
    console.log(JSON.stringify({step,reference}));
  } catch {
    console.error('Need a complete anchored VREC interval. Usage: turn-history.mjs TAKE FROM_MS UNTIL_MS INTENT [ONSET_MS [FINISH_MS]]');
    process.exitCode=1;
  }
}
