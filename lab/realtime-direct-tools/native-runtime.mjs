import {randomUUID} from 'node:crypto';
import {validRoomSpans} from '../gpt-live-h5/transcript-presentation.mjs';
import {roomSpeaker, speakerDisplay, TRANSIENT_MS, THINKING_MS, TASK_LABELS} from '../gpt-live-h5/call-view.mjs';
import {UPLOAD_BACKPRESSURE} from '../gpt-live-h5/upload-backpressure.mjs';

// Product policy belongs to the service, including calls whose WK page is asleep.
// No tool execution, identity, URLs, JavaScript or credentials cross this contract.
export const NATIVE_RUNTIME_VERSION = 1;
export const NATIVE_RUNTIME_OPERATIONS = Object.freeze([
  'audio.append','audio.clear','audio.complete','playback.hold','playback.release',
  'conversation.row','conversation.speakers','conversation.mode','surface.notice',
  'surface.phase','task.upsert','task.remove','document.present','call.endWhenDrained',
  'call.cancelEnd','connection.wait','connection.ready','avatar.expression','uplink.lag',
]);
// What an App may declare on dial (`nativeFeatures`, docs/terminal-media.md) beyond runtime version 1.
// An App that does not declare one gets nothing new: it rejects an operation it does not know.
//   caption: `conversation.caption`, the caller's words while they are still speaking, as the web page shows them.
//   resume:  a redial after a lost connection carries `resumed`, so V goes on from where it was cut off.
export const NATIVE_FEATURES = Object.freeze(['caption','resume']);
export const nativeFeatures = value => new Set(String(value ?? '').split(',').filter(f => NATIVE_FEATURES.includes(f)));
export const DEFAULT_NATIVE_RUNTIME_POLICY = Object.freeze({
  version:1,
  taskLabels:TASK_LABELS,
  timing:{thinkingMS:THINKING_MS, providerRecoveryMS:35000, endDrainMS:750},
  copy:{connected:'已接通，可以直接开口', reconnected:'已重新接通，请继续说',
    recovering:'语音模型正在恢复，请稍候再说', recovered:'语音已恢复，可以继续说'},
  pause:{rms:0.035, noiseMultiplier:3, zcrMin:0.004, zcrMax:0.32,
    onsetMS:140, quietMS:400, holdMS:1800, maxHoldMS:12000,
    confirmationMS:2000, speechConfidence:0.9, speechRMS:0.006, speechOnsetMS:60, nativeHoldMS:15000, generationGraceMS:600, doneGraceMS:250},
  bargeIn:{rms:0.025, frames:4},
  // A stalled uplink sheds microphone frames instead of ending the call, as the web page does.
  upload:{...UPLOAD_BACKPRESSURE},
});
const text=(value,limit=8000)=>typeof value==='string'?Array.from(value).slice(0,limit).join(''):'';
const speakerID=id=>String(id).startsWith('speaker:')?String(id):'speaker:'+id;
const plain=(value,limit)=>text(String(value).replace(/https?:\/\/\S+/gu,'链接').replace(/[#*_`\[\]<>]/gu,'').replace(/\s+/gu,' ').trim(),limit);
const hasMedia=value=>/!\[[^\]]*\]\([^)]*\)|https?:\/\/[^\s<>]+\.(?:mp4|webm|mov|png|jpe?g|webp|gif|avif)(?:[?#][^\s<>]*)?/iu.test(value);
export function documentPresentation(id,body,serverOwned=true){
  const value=text(body,60000), lines=value.split('\n').map(s=>s.trim());
  return {id:text(id,160),text:value,serverOwned,
    title:plain(lines.find(s=>s.startsWith('#'))??'完整方案',32),
    preview:plain(lines.find(s=>s&&!/^(#|\||```)/u.test(s))??'完整内容已送达',90),
    autoOpen:value.length>450||/^#{1,3}\s/mu.test(value)||hasMedia(value)};
}

/** Session-local projection. New provider events and product rules are added here,
 * once, without teaching the binary another model/speaker/tool vocabulary. */
// `media`: what this App negotiated (docs/terminal-media.md). Without it the App gets PCM and no
// `uplink.lag`, exactly as before, because an older App rejects an operation it does not know.
// `speechYield`: 'duck' softens V while the caller speaks instead of pausing, as the web page does
// (relay-audio.mjs). An older App does not read it and keeps pausing.
export function createNativeRuntime({voiceSessionId,duplex=false,replaceResponse=duplex,assisted=false,speakerRouted=false,policy=DEFAULT_NATIVE_RUNTIME_POLICY,media=null,speechYield=null,features=new Set()}={}){
  let revision=0, listenOnly=false, lastSpeakerId=null;
  const rows=[], people=[], documents=new Map();
  // Caller lines the floor judge heard as not said to V are shown as listen-only rows, the same
  // way web shows them. The service's turn ID finds the row; it is kept here, not sent to the app.
  const turnOf=new Map(), pendingListenOnly=[], words=value=>String(value??'').replace(/[\p{P}\s]+/gu,'');
  const markListenOnly=r=>{Object.assign(r,{speakerId:'caller',speakerLabel:'',speakerTone:0,listenOnly:true});return {row:{...r}};};
  const descriptor={...structuredClone(policy), playback:{replaceResponse, localPause:assisted, ...(assisted&&speechYield==='duck'?{speechYield:'duck'}:{})}};
  const trim=()=>{
    while(rows.length>80 || rows.reduce((n,row)=>n+row.text.length,0)>64000)turnOf.delete(rows.shift().id);
  };
  const row=(role,key)=>{
    let r=key?rows.find(r=>r.key===key):rows.findLast(r=>r.role===role&&!r.complete&&!r.speakerId);
    if(!r){r={id:randomUUID(),key,role,text:'',complete:false};rows.push(r);}return r;
  };
  const label=id=>{const p=people.find(p=>p.id===id);return p?.name?`${p.certainty==='suggested'?'可能是 ':''}${p.name} · ${p.label}`:p?.label??'说话人';};
  // Ultra annotations are projections of existing turns, never another
  // transcript or a playback decision. v1 clients update rows by UUID.
  const room={room:false}, known=new Set(), used=new WeakSet();
  let roomRows=new WeakSet();
  const voice=n=>roomSpeaker(room,n);
  const identify=(r,n)=>{
    roomRows.add(r);
    const who=voice(n);
    r.speakerId=who?'room:'+n:'room:unknown';
    r.speakerLabel=who?.label??'未区分';
    r.speakerTone=who?.tone??0;
  };
  function listening(event,push) {
    const {kind,person,turnId,spans}=event;
    const send=r=>push('conversation.row',{row:{...r}});
    if(kind==='room'){
      room.room=event.reference!=='off';
      room.primary=event.reference==='matched'?person:undefined;
      if(!room.room || event.reference==='waiting') {
        known.clear();
        roomRows=new WeakSet();
        push('conversation.speakers',{people:[]});
        push('conversation.mode',{lastSpeakerId:null,listenOnly:false});
        return;
      }
      for(const r of rows) {
        if(!roomRows.has(r))continue;
        const n=Number(r.speakerId.slice(5));
        const who=voice(n);
        if(who && who.label!==r.speakerLabel){identify(r,n);send(r);}
      }
    } else if(!room.room)return;
    if(kind==='active'){
      push('conversation.mode',{lastSpeakerId:voice(person)?'room:'+person:null,listenOnly:false});
      return;
    }
    if(kind==='participant' || kind==='room'){
      const size=known.size;
      for(const n of [person,...(event.mixed??[]),...(spans??[]).map(s=>s.person)])if(voice(n))known.add(n);
      if(known.size!==size || kind==='room')push('conversation.speakers',{
        people:[...known].sort((a,b)=>a-b).map(n=>({id:'room:'+n,label:voice(n).label})),
      });
    }
    if(!turnId)return;
    const target=rows.filter(r=>roomRows.has(r) && turnOf.get(r.id)===turnId);
    if(!target.length)return;
    if(kind==='participant' && voice(person) && target.length===1){
      const r=target[0];
      // v1 can append or update but cannot insert into history. Never
      // move a delayed split past a later utterance or duplicate its text.
      if(event.via!=='mixed' && !event.mixed && spans?.length<=80 && rows.at(-1)===r && validRoomSpans(spans,r.text)){
        const original=r.text;
        let from=0;
        for(const {person:n,end} of spans){
          const part=from?row('user'):r;
          part.text=original.slice(from,end);
          part.complete=true;
          part.listenOnly=r.listenOnly;
          if(used.has(r))used.add(part);
          turnOf.set(part.id,turnId);
          identify(part,n);
          send(part);
          from=end;
        }
      } else {
        if(event.via==='mixed' || event.mixed || spans?.length>1)Object.assign(r,{speakerId:'room:mixed',speakerLabel:'多人 · 未分句',speakerTone:0});
        else identify(r,person);
        send(r);
      }
    } else if(kind==='used' || kind==='waiting' || kind==='turn' && event.reason==='context'){
      for(const r of target){
        if(kind==='used')used.add(r);
        const only=!used.has(r);
        if(Boolean(r.listenOnly)===only)continue;
        r.listenOnly=only;
        send(r);
      }
      if(kind==='turn' && target.at(-1)===rows.at(-1) && rows.at(-1).listenOnly)
        push('surface.phase',{phase:'listening'});
    }
  }
  const notice=value=>{const n=speakerDisplay(value);return n===undefined?[]:[{op:'surface.notice',text:n?.text??'',kind:n?.kind??'notice',action:n?.action??'',actionLabel:n?.actionLabel??'',ttlMS:n?.transient?TRANSIENT_MS:0}];};
  return {
    descriptor,
    features,
    project(value){
      const effects=[], push=(op,rest={})=>effects.push({op,...rest});
      switch(value.type){
      case 'audio':
        push('audio.append',{...(value.codec&&media?.output===value.codec?{codec:value.codec,packets:value.packets,samples:value.samples}:{audio:value.audio}),sampleRate:value.sampleRate,sequence:value.sequence,responseId:value.responseId,localBargeIn:!duplex&&value.source==='injected-speech'});break;
      case 'uplink.lag':if(media?.shed)push('uplink.lag',{behind:value.behind===true,lagMs:Number.isFinite(value.lagMs)?Math.max(0,Math.round(value.lagMs)):0});break;
      case 'audio.clear':push('audio.clear',{retiredResponseId:value.retiredResponseId});break;
      case 'input.caption':if(features.has('caption')&&!speakerRouted)push('conversation.caption',{text:text(value.text,500)});break;
      // The main reply did not reach the conversation's chat; the call goes on. Same words as the web page.
      case 'reply.sync':if(value.status==='failed')push('surface.notice',{text:text(value.message??'这条主要回复暂未同步到飞书，语音聊天可以继续。',200),kind:'warn',action:'',actionLabel:'',ttlMS:8000});break;
      case 'audio.done':push('audio.complete',{responseId:value.responseId});break;
      case 'input.speech.started':if(assisted)push('playback.hold');break;
      case 'input.speech.stopped':if(assisted)push('playback.hold',{complete:true,recognized:value.recognized!==false});break;
      case 'input.speech.ignored':{
        if(assisted)push('playback.release',{responseId:value.preservedResponseId});
        if(value.reason!=='not-addressed')break;
        const turnId=typeof value.turnId==='string'&&value.turnId?value.turnId:null;
        const users=rows.filter(r=>r.role==='user'&&r.complete&&!r.speakerId);
        const r=(turnId&&users.findLast(r=>turnOf.get(r.id)===turnId))??users.slice(-4).findLast(r=>(!turnId||!turnOf.has(r.id))&&words(r.text)&&words(r.text)===words(value.text));
        if(r)push('conversation.row',markListenOnly(r));
        else if(turnId&&!pendingListenOnly.includes(turnId)){pendingListenOnly.push(turnId);if(pendingListenOnly.length>8)pendingListenOnly.shift();}
        break;
      }
      case 'speaker.utterance':case 'speaker.decision':{
        const t=value.turn;
        if(!t||!text(t.text).trim()||t.speakerId===undefined||!Number.isFinite(t.startMs)||!Number.isFinite(t.endMs)||t.startMs<0||t.endMs<t.startMs)break;
        for(const p of (value.participants??[]).slice(0,32)){
          if(!p?.id)continue;const id=speakerID(p.id),i=people.findIndex(p=>p.id===id),person={id:text(id,160),label:text(p.label??'说话人',80),name:p.name?text(p.name,80):null,certainty:p.certainty};
          if(i>=0)people[i]=person;else if(people.length<32)people.push(person);
        }
        const id=speakerID(t.speakerId);
        if(!people.some(p=>p.id===id)&&people.length<32)people.push({id,label:'Speaker '+String.fromCharCode(65+people.length)});
        const r=row('user',`speaker:${t.startMs}:${t.endMs}`);
        Object.assign(r,{text:text(t.text),complete:true,speakerId:id,speakerLabel:label(id),speakerTone:Math.max(0,people.findIndex(p=>p.id===id))%5});
        if(value.type==='speaker.decision')r.listenOnly=value.shouldRespond===false;
        push('conversation.speakers',{people:people.map(p=>({...p,displayLabel:label(p.id)}))});
        // A renamed participant updates their historical rows without reordering them.
        for(const item of rows.filter(r=>r.speakerId)){item.speakerLabel=label(item.speakerId);push('conversation.row',{row:{...item}});}
        if(rows.findLast(r=>r.role==='user')===r){
          lastSpeakerId=id;listenOnly=r.listenOnly===true;
          push('conversation.mode',{lastSpeakerId,listenOnly});
          if(value.type==='speaker.decision')push('surface.phase',{phase:listenOnly?'listening':value.shouldRespond?'thinking':'listening'});
        }
        break;
      }
      case 'listening.state':if(!speakerRouted)listening(value,push);break;
      case 'transcript':{
        if(!['user','assistant'].includes(value.role)||!text(value.text)||speakerRouted&&value.role==='user')break;
        const r=row(value.role);r.text=value.role==='assistant'&&!value.final?text(r.text+value.text):text(value.text);r.complete=value.final===true;
        if(r.role==='user'&&typeof value.turnId==='string'&&value.turnId){turnOf.set(r.id,value.turnId);}
        if(room.room && r.role==='user' && r.complete && !value.typed)identify(r);
        const waiting=r.role==='user'&&r.complete?pendingListenOnly.indexOf(turnOf.get(r.id)):-1;
        if(waiting>=0){pendingListenOnly.splice(waiting,1);push('conversation.row',markListenOnly(r));}
        else push('conversation.row',{row:{...r}});
        if(r.role==='user'&&r.complete)push('surface.phase',{phase:'thinking'});
        if(r.role==='assistant'&&r.complete&&(hasMedia(r.text)||r.text.length>1100||r.text.length>450&&/^#{1,3}\s/mu.test(r.text))){
          r.documentId='reply-'+r.id;push('conversation.row',{row:{...r}});push('document.present',{document:documentPresentation(r.documentId,r.text,false)});
        }
        break;
      }
      // Existing App versions carry live task deltas. Keep program source
      // out of the audio stream, transcripts, diagnostics and the task list.
      case 'work.activity':case 'board.signal':{
        const id=text(value.callId,160);
        if(value.stage==='end')push('task.remove',{id});
        else push('task.upsert',{id,activity:value.type==='work.activity'?'workspace':'boardApp',stage:text(value.stage,28)});
        break;
      }
      case 'tool.call':case 'tool.progress':
        push('task.upsert',{id:text(value.callId,160),activity:text(value.activity??'background',80),stage:value.stage?plain(value.stage,28):value.type==='tool.call'?(descriptor.taskLabels?.[value.activity]??descriptor.taskLabels?.background??TASK_LABELS.background):null,step:value.step});
        push('surface.phase',{phase:'thinking'});break;
      case 'tool.result':case 'tool.error':push('task.remove',{id:text(value.callId,160),outcome:value.type==='tool.error'||(value.name==='iphone_task'&&(value.failed===true||value.cancelled===true))?'error':'success'});break;
      case 'backend.result':{
        if(!value.callId||!text(value.text)||value.error||value.cancelled)break;
        const d=documentPresentation(value.callId,value.text),previous=documents.get(d.id);
        if(previous===d.text)break;documents.set(d.id,d.text);if(documents.size>16)documents.delete(documents.keys().next().value);
        const r=row('assistant','document:'+d.id);Object.assign(r,{text:'',complete:true,documentId:d.id});
        push('conversation.row',{row:{...r}});push('document.present',{document:d});break;
      }
      case 'end.after-playback':push('call.endWhenDrained',{id:text(value.callId,160)});break;
      case 'end.cancelled':push('call.cancelEnd');break;
      case 'provider.reconnecting':push('connection.wait',{text:descriptor.copy.recovering});break;
      case 'provider.recovered':push('connection.ready',{text:descriptor.copy.recovered});break;
      case 'avatar.expression':push('avatar.expression',{expression:text(value.expression,80)});break;
      default:effects.push(...notice(value));
      }
      trim();
      return {type:'native.runtime',version:1,voiceSessionId,revision:++revision,effects};
    },
  };
}
