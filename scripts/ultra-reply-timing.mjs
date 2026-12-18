// Local, read-only timing audit. Input is a private voice transcript, never
// output the transcript, tool arguments, identifiers or provider error text.
// Playback is an observation, not a claim that V answered a particular person.
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const milliseconds=n=>Number.isSafeInteger(n)&&n>=0;
const search=name=>name==='web_search'||name==='memory_search';
const roomEvents=new Map([
  ['preview',['started','silent','tool','superseded','failed']],
  ['endpoint',['switch','pause','contrast','receipt','overlap','speaker-end']],
  ['continued',['search','result','final','split','joined','released','confirmed-only']],
  ['handoff',['words','audio','change','windows']]
]);

// Intersect searches with a playback interval. Two parallel searches occupy
// wall time once. A spoken acknowledgement may precede the actual result.
function lookupTimes(reads,start,end) {
  const intervals=reads.filter(r=>r.start<end&&(r.end??Infinity)>start);
  if(!intervals.length)return {};
  let last=Math.max(intervals[0].start,start),busy=0,between=0;
  const before=last-start;
  for(const r of intervals){
    const next=Math.min(end,r.end??Infinity);
    between+=Math.max(0,r.start-last);
    busy+=Math.max(0,next-Math.max(last,r.start));
    last=Math.max(last,next);
  }
  return {beforeMs:before,lookupMs:busy,betweenMs:between,afterMs:end-last,
    alreadyRunning:intervals[0].start<start,stillRunning:intervals.some(r=>r.end==null||r.end>end)};
}

export function replyTiming(events,id) {
  if(!id)throw Error('Select one Ultra call');
  const call=events.filter(e=>e.voiceSessionId===id&&milliseconds(e.at));
  const created=call.find(e=>e.type==='call.created');
  if(created?.provider!=='ultra')throw Error('Missing Ultra call start');
  // Tool names, arguments, model IDs and response IDs stay local. Never
  // equate the next sound (often an acknowledgement) with the answer.
  const reads=[],windows=[],waiting=[],diagnostics=[],operations=[];
  const byCall=new Map(),byReply=new Map(),packets=new Map();
  let speaking=false,revoked=0,firstPacket;
  for(const e of call){
    const at=e.at-created.at;
    if(e.type==='call.closed')break;
    if(at<0)continue;
    if(e.type==='call.provider-status'){
      if(e.stage==='ultra-result'&&byCall.has(e.callId)){
        const op=byCall.get(e.callId).op;
        if(e.kind==='ready')op.readyMs??=at;
        if(e.kind==='selected'&&op.readyMs!=null&&e.responseId){
          op.selectedMs=at;
          op.queueMs=at-op.readyMs;
          byReply.set(op,e.responseId);
        }
      } else if(e.stage==='ultra-room'&&roomEvents.get(e.kind)?.includes(e.via)){
        const diagnostic={at,[e.kind]:e.via};
        // These are observations of a request, not proof that the
        // recognizer accepted it or that the next final belongs to it.
        if(e.kind==='endpoint'&&e.via==='speaker-end'){
          if(['word','gap','exchange','unreported','onset'].includes(e.basis))diagnostic.basis=e.basis;
          if(milliseconds(e.ms)&&e.ms<=2000)diagnostic.detectionMs=e.ms;
        }
        diagnostics.push(diagnostic);
      } else if(e.stage==='ultra-room'&&e.kind==='end-unavailable'){
        diagnostics.push({at,endpoint:'unavailable'});
      } else if(e.stage==='ultra-room'&&e.kind==='final'){
        const lag=(Array.isArray(e.spanLagsMs)?e.spanLagsMs:[e.recognitionLagMs]).filter(milliseconds);
        waiting.push({finalMs:at,lagMs:lag,playingAtFinal:speaking,revoked});
      } else if(e.stage==='ultra-room'&&e.kind==='wait'&&milliseconds(e.ms)&&
        ['search','result','receipt','correction'].includes(e.via)){
        diagnostics.push({at,wait:e.via,ms:e.ms});
      } else if(e.stage==='ultra-turn'&&(e.failed||milliseconds(e.firstPieceMs))){
        const timing={at};
        if(e.failed===true){
          timing.failed=true;
          if(Number.isInteger(e.status)&&e.status>=400&&e.status<=599)timing.status=e.status;
        }
        for(const k of ['firstPieceMs','synthesisWaitMs','audioQueueMs'])if(milliseconds(e[k]))timing[k]=e[k];
        diagnostics.push(timing);
      }
    }
    if(e.type==='tool.call'&&e.callId){
      const op={start:at};
      operations.push(op);
      // Preserve the two historical read series for older call comparisons.
      const read=search(e.name)?{start:at,name:e.name}:null;
      byCall.set(e.callId,{op,read});
      if(read)reads.push(read);
    }
    if(e.type==='tool.delivered'&&byCall.has(e.callId)){
      const {op,read}=byCall.get(e.callId);
      if(op.end==null){
        const finish={end:at,durationMs:at-op.start,ok:e.status==='ok'};
        Object.assign(op,finish);
        if(read)Object.assign(read,finish);
      }
    }
    if(e.type==='audio.clear'){
      if(e.reason==='response-replaced')revoked++;
      firstPacket=undefined;
    }
    if(e.type==='audio.delivery'&&e.phase==='first'){
      firstPacket=at;
      if(e.responseId&&!packets.has(e.responseId))packets.set(e.responseId,at);
    }
    if(e.type==='client.playback-state'){
      if(e.speaking&&!speaking&&firstPacket!=null){
        for(const [index,row] of waiting.entries()){
          const {revoked:before,...data}=row;
          windows.push({...data,otherFinals:waiting.length-index-1,replaced:revoked-before,
            nextPcmMs:firstPacket>=row.finalMs?firstPacket-row.finalMs:null,
            nextPlaybackMs:at-row.finalMs,...lookupTimes(reads,row.finalMs,at)});
        }
        waiting.length=0;
        firstPacket=undefined;
      }
      speaking=e.speaking;
    }
  }
  for(const {revoked:before,...data} of waiting)
    windows.push({...data,replaced:revoked-before,nextPlaybackMs:null});
  for(const op of operations){
    if(op.readyMs==null)continue;
    const first=packets.get(byReply.get(op));
    op.readyToPcmMs=first>=op.readyMs ? first-op.readyMs : null;
  }
  return {windows,reads,operations,diagnostics};
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const id=process.argv[2];
  if(!id)throw Error('Use node scripts/ultra-reply-timing.mjs <voiceSessionId> < transcript.jsonl');
  const selected=[];
  for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
    if(!line.trim())continue;
    let e;
    try {e=JSON.parse(line);} catch {throw Error('Invalid JSONL input');}
    if(e?.voiceSessionId===id)selected.push(e);
  }
  console.log(JSON.stringify(replyTiming(selected,id)));
}
