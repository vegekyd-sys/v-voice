import {mediaTrace} from '../../lib/voice-media-trace.mjs';
import {mkdir,open} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {dialectSettings} from './seed3-expression.mjs';
import {STAGE_LABELS} from './task-progress.mjs';
import {modelTraits,RELAY_MODELS} from './capabilities.mjs';

/** Text and whitelisted connection diagnostics. No PCM, protocol or credentials. */
const ms=value=>Number.isSafeInteger(value)&&value>=0&&value<=600_000;
/** A turn's voice evidence as logged: two durations in ms, or nothing. */
const voiceOf=voice=>voice&&typeof voice==='object'&&ms(voice.voicedMs)&&ms(voice.runMs)?{voicedMs:voice.voicedMs,runMs:voice.runMs}:null;
export function createVoiceTranscriptLog({directory,now=Date.now,onError=()=>{},maxPending=256}={}) {
  if(!directory||!path.isAbsolute(directory))throw Error('An absolute private transcript directory is required');
  const captureId=randomUUID(),owners=new Map(),closedOwners=new Map();
  let tail=Promise.resolve(),sequence=0,pending=0,dropped=0,failed=0,closed=false;
  const notify=error=>{failed++;try{onError({code:error.code??'transcript_write_failed'});}catch{}};
  const write=async line=>{
    await mkdir(directory,{recursive:true,mode:0o700});
    const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(line.at));
    const handle=await open(path.join(directory,`${day}.jsonl`),constants.O_CREAT|constants.O_APPEND|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
    try {
      const stat=await handle.stat();
      if(!stat.isFile()||(stat.mode&0o077)!==0)throw Error('Transcript file must be private');
      await handle.writeFile(JSON.stringify(line)+'\n');
    } finally {await handle.close();}
  };
  const enqueue=value=>{
    if(pending>=maxPending){dropped++;return false;}
    const row={schema:'voice-text-audit-v1',captureId,sequence:++sequence,at:now(),...value};
    pending++;
    tail=tail.then(async()=>{
      if(dropped){const count=dropped;dropped=0;await write({schema:row.schema,captureId,at:row.at,type:'record.gap',dropped:count});}
      await write(row);
    }).catch(notify).finally(()=>{pending--;});
    return true;
  };
  const audit=event=>{
    if(closed||!event||typeof event.voiceSessionId!=='string')return false;
    const id=event.voiceSessionId;
    if(event.type==='call.created'){
      if((event.provider!=='openai'&&!RELAY_MODELS.includes(event.provider))||typeof event.sessionKey!=='string'||typeof event.model!=='string')return false;
      owners.set(id,{voiceSessionId:id,sessionKey:event.sessionKey,provider:event.provider,model:event.model,modelSource:'voice_reservation'});
      return enqueue({...owners.get(id),type:'call.created'});
    }
    const owner=owners.get(id)??(/^(?:task\.delivery-|reply\.delivery-|backend\.|call\.report-|call\.summary-styled|tool\.media-cli)/.test(event.type)?closedOwners.get(id):null);if(!owner)return false;
    const ultra=modelTraits(owner.provider).transport==='ultra';
    if(event.type==='improv.signal' && ['ice','offer','heartbeat'].includes(event.phase) && Number.isInteger(event.status)){
      return enqueue({...owner,type:event.type,phase:event.phase,status:event.status,
        ...(Number.isInteger(event.upstreamStatus)?{upstreamStatus:event.upstreamStatus}:{}),
        ...(['billing','capacity','offer','access','upstream'].includes(event.issue)?{issue:event.issue}:{})});
    }
    if(event.type==='improv.stage' && typeof event.stage==='string' && event.stage.length<24){
      return enqueue({...owner,type:event.type,stage:event.stage,...(Number.isSafeInteger(event.ms)?{ms:event.ms}:{}),
        ...(typeof event.reason==='string'&&event.reason.length<12?{reason:event.reason}:{}),...(Number.isSafeInteger(event.status)?{status:event.status}:{})});
    }
    if(event.type==='call.media'){
      if(!['phone','speaker'].includes(event.surface)||!['standard','courtesy','provider','assisted'].includes(event.playbackPolicy)||
        typeof event.nativeDuplex!=='boolean'||![16000,24000].includes(event.inputSampleRate))return false;
      return enqueue({...owner,type:event.type,surface:event.surface,nativeDuplex:event.nativeDuplex,
        ...(ultra && event.agentFloor===true && {agentFloor:true,localProbe:event.localProbe===true}),
        playbackPolicy:event.playbackPolicy,inputSampleRate:event.inputSampleRate,
        ...(typeof event.workspace==='boolean'&&typeof event.improvAvailable==='boolean'?{workspace:event.workspace,improvAvailable:event.improvAvailable}:{})});
    }
    if(event.type==='audio.delivery'){
      if(!['first','gap','summary'].includes(event.phase))return false;
      const safe={phase:event.phase};
      if(typeof event.responseId==='string')safe.responseId=event.responseId.slice(0,160);
      if(['done','segment-done','clear','closed','replaced'].includes(event.reason))safe.reason=event.reason;
      for(const key of ['packets','bytes','audioMs','elapsedMs','maxGapMs','gaps','gapMs'])
        if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      return enqueue({...owner,type:event.type,...safe});
    }
    if(event.type==='client.playback-cursor'){
      if(typeof event.paused!=='boolean'||typeof event.responseId!=='string'||!Number.isSafeInteger(event.playedMs)||event.playedMs<0)return false;
      return enqueue({...owner,type:event.type,responseId:event.responseId.slice(0,160),playedMs:event.playedMs,paused:event.paused});
    }
    if(event.type==='client.playback-state'){
      if(typeof event.speaking!=='boolean')return false;
      return enqueue({...owner,type:event.type,speaking:event.speaking});
    }
    if(event.type==='call.report-error'){
      if(!/^[a-f0-9-]{36}$/u.test(event.reportId??'')||!['summary','save','status-tick','status-start','status-ended','summary-style','finish'].includes(event.stage))return false;
      const code=/^(?:summary-(?:http-\d{3}|invalid|context-limit|unavailable|timeout|network)|call-(?:status|card|summary)-(?:target|update)-unconfirmed|call-report-operation-failed)$/u.test(event.error??'')?event.error:'call-report-operation-failed';
      return enqueue({...owner,type:event.type,reportId:event.reportId,stage:event.stage,error:code});
    }
    if(event.type==='call.summary-styled'){
      if(!/^[a-f0-9-]{36}$/u.test(event.reportId??'')||!/^om_[A-Za-z0-9_]+$/u.test(event.messageId??''))return false;
      return enqueue({...owner,type:event.type,reportId:event.reportId,messageId:event.messageId});
    }
    // Which kind of entry and terminal a call came through (lib/voice-calls.mjs ENTRY_KINDS): words of the service's own, no names.
    if(event.type==='call.entry'){
      if(!['feishu-group','feishu-direct','fixed','public','guest','cli','device','other'].includes(event.entryKind)||!['web','ios','cli','device'].includes(event.terminal))return false;
      return enqueue({...owner,type:event.type,entryKind:event.entryKind,terminal:event.terminal});
    }
    if(event.type==='call.admission-timing'){
      const timing={};
      for(const key of ['resolveMs','verificationMs','previousCloseMs','reservationMs','toReservationMs'])if(Number.isSafeInteger(event[key])&&event[key]>=0)timing[key]=event[key];
      return enqueue({...owner,type:event.type,...timing});
    }
    if(event.type==='call.connection-stage'){
      if(!['catalog-requested','catalog-ready','context-requested','context-ready','actor-reader-requested','actor-reader-ready','provider-connecting','model-ready','speech-control-connecting','speech-control-ready','provider-ready'].includes(event.stage))return false;
      return enqueue({...owner,type:event.type,stage:event.stage,...(Number.isSafeInteger(event.elapsedMs)&&event.elapsedMs>=0?{elapsedMs:event.elapsedMs}:{})});
    }
    // A conversation record left out because Seeduplex refused it on an earlier call (no content).
    if(event.type==='call.record-skipped')return enqueue({...owner,type:event.type,reason:event.reason==='refused-earlier'?'refused-earlier':'unknown'});
    if(event.type==='call.provider-status'){
      if(event.stage==='ultra-recording'){
        if(!ultra||!['recording','saving','saved','empty','error','unavailable'].includes(event.kind))return false;
        return enqueue({...owner,type:event.type,stage:event.stage,kind:event.kind});
      }
      if(event.stage==='ultra-result'){
        if(!ultra||!['ready','selected'].includes(event.kind)||
            typeof event.callId!=='string'||!event.callId)return false;
        const safe={stage:event.stage,kind:event.kind,callId:event.callId.slice(0,160)};
        if(event.kind==='selected'){
          if(typeof event.responseId!=='string'||!event.responseId)return false;
          safe.responseId=event.responseId.slice(0,160);
        }
        return enqueue({...owner,type:event.type,...safe});
      }
      if(event.stage==='ultra-room'){
        if(!ultra||!['ready','bypass','paired','final','recovered','first-pass','participant','context','sent','interval','preview','handoff','continued','wait','endpoint','end-unavailable','end-recovered','activity'].includes(event.kind))return false;
        const safe={stage:event.stage,kind:event.kind};
        if(event.kind==='activity' && ['ready','unavailable','reference','other','overlap','conflict','isolate','catchup'].includes(event.via))safe.via=event.via;
        if(['participant','context','paired'].includes(event.kind)&&Number.isInteger(event.person)&&event.person>=1&&event.person<=10)safe.person=event.person;
        if(event.kind==='participant' && ['local','asr','window','split','mixed','timed'].includes(event.via))safe.via=event.via;
        if(event.kind==='participant' && ['linked','presence','weak','conflict','mixed'].includes(event.review))
          safe.review=event.review;
        if(event.kind==='sent'){
          if(!Array.isArray(event.people) || !event.people.length ||
            !event.people.every(person=>Number.isInteger(person) && person>=1 && person<=10))return false;
          safe.people=event.people.slice(0,24);
          safe.playing=event.playing===true;
        }
        if(event.kind==='preview'){
          if(!['started','silent','tool','superseded','failed'].includes(event.via))return false;
          safe.via=event.via;
        }
        if(event.kind==='handoff' && ['words','audio','change','windows'].includes(event.via))safe.via=event.via;
        if(event.kind==='continued' && ['search','result','final','split','joined','released','confirmed-only','project'].includes(event.via))safe.via=event.via;
        if(event.kind==='endpoint' && ['pause','switch','contrast','receipt','overlap','speaker-end'].includes(event.via))safe.via=event.via;
        if(event.kind==='endpoint' && safe.via==='speaker-end'){
          if(['word','gap','exchange','unreported','onset','measured','playback-gap'].includes(event.basis))safe.basis=event.basis;
          if(Number.isSafeInteger(event.ms)&&event.ms>=0&&event.ms<=2000)safe.ms=event.ms;
        }
        if(event.kind==='wait'){
          if(!ms(event.ms)||!['search','result','receipt','correction'].includes(event.via))return false;
          safe.via=event.via;
          safe.ms=event.ms;
        }
        if(event.kind==='final'){
          // Per-span lag catches a short question delayed by a long trailing
          // speaker, where the last word in the packet looks perfectly fast.
          if(Array.isArray(event.spanLagsMs) && event.spanLagsMs.length>0 && event.spanLagsMs.length<=24 &&
            event.spanLagsMs.every(n=>Number.isSafeInteger(n)&&n>=0&&n<=180000))
            safe.spanLagsMs=[...event.spanLagsMs];
          for(const key of ['local','matched','playing'])
            if(typeof event[key]==='boolean')safe[key]=event[key];
          if(Number.isSafeInteger(event.recognitionLagMs)&&event.recognitionLagMs>=0&&event.recognitionLagMs<=180000)
            safe.recognitionLagMs=event.recognitionLagMs;
        }
        return enqueue({...owner,type:event.type,...safe});
      }
      if(event.stage==='ultra-asr-seed-context'){
        if(!ultra||!['sent','applied','disabled'].includes(event.kind))return false;
        const safe={stage:event.stage,kind:event.kind};
        if(Number.isSafeInteger(event.ms)&&event.ms>=0&&event.ms<=180000)safe.ms=event.ms;
        return enqueue({...owner,type:event.type,...safe});
      }
      if(event.stage==='ultra-asr-qwen'){
        if(!ultra||!['started','usage','opening-retry','opening-failed','quota-fallback-volc','renewed','renewal-failed','drain-failed'].includes(event.kind))return false;
        const safe={stage:event.stage,kind:event.kind};
        if(['opening-retry','opening-failed','renewal-failed'].includes(event.kind) &&
          typeof event.category==='string' && /^(?:http-[45]\d\d|(?:setup-)?ws-(?:100\d|101[0-5]|other)|transport|socket|(?:(?:setup-)?ws-1007-)?(?:auth|quota|server|invalid|timeout|rejected|empty)|setup-timeout|unexpected-(?:session|model|task-end)|invalid-result|send-failed)$/.test(event.category))
          safe.category=event.category;
        if(event.kind==='started' && ['qwen-audio-3.1-asr-flash-streaming','qwen3.8-livetranslate-flash-realtime'].includes(event.model))safe.model=event.model;
        if(event.kind==='usage')for(const key of ['seconds','inputTokens','outputTokens']){
          if(!Number.isSafeInteger(event[key])||event[key]<0)return false;
          safe[key]=event[key];
        }
        return enqueue({...owner,type:event.type,...safe});
      }
      if(event.stage==='ultra-tts-flow'){
        if(!ultra||!['ws','http'].includes(event.transport)||!['pcm','opus'].includes(event.codec)||
           !Number.isSafeInteger(event.packets)||event.packets<1||event.packets>100000)return false;
        const safe={stage:event.stage,transport:event.transport,codec:event.codec,packets:event.packets};
        if(typeof event.completed==='boolean')safe.completed=event.completed;
        if(Number.isSafeInteger(event.payloadBytes)&&event.payloadBytes>=0&&event.payloadBytes<=64*1024*1024)
          safe.payloadBytes=event.payloadBytes;
        if(event.transport==='http'&&Number.isSafeInteger(event.bodyChunks)&&event.bodyChunks>0&&event.bodyChunks<=1000000){
          safe.bodyChunks=event.bodyChunks;
          for(const key of ['maxBodyGapMs','maxJsonlSpanMs'])if(ms(event[key]))safe[key]=event[key];
        }
        for(const key of ['maxDecodeMs','maxProbeMs'])if(ms(event[key]))safe[key]=event[key];
        for(const key of ['audioMs','maxPacketGapMs','maxPcmGapMs','maxDeficitMs','finalWaitMs']){
          if(!ms(event[key]))return false;
          safe[key]=event[key];
        }
        return enqueue({...owner,type:event.type,...safe});
      }
      if(['ultra-tts-seed3','ultra-tts-fallback','ultra-tts-legacy'].includes(event.stage)){
        if(!ultra)return false;
        const safe={stage:event.stage};
        for(const key of ['firstPcmMs','setupMs','textToAudioMs','fallbackMs'])if(ms(event[key]))safe[key]=event[key];
        if(['denied','voice','setup-timeout','link-timeout','before-audio'].includes(event.reason))safe.reason=event.reason;
        if(['http','ws'].includes(event.transport))safe.transport=event.transport;
        if(['opus','pcm'].includes(event.codec))safe.codec=event.codec;
        if(event.prefetched===true)safe.prefetched=true;
        if(event.transport==='ws' && ['waiting','primary','spare'].includes(event.handoffReady))
          safe.handoffReady=event.handoffReady;
        if(typeof event.expressive==='boolean')safe.expressive=event.expressive;
        if(typeof event.language==='string' && (['auto','zh','en','fr','ja','ko'].includes(event.language) ||
            dialectSettings(event.language).voice_settings))safe.language=event.language;
        return enqueue({...owner,type:event.type,...safe});
      }
      if(event.stage==='ultra-acoustic'){
        if(!ultra||!['ready','unavailable','offer','replaced','unconfirmed','aligned','disjoint','carried','adjoining','wait','synthesis-wait','echo-tail'].includes(event.kind))return false;
        return enqueue({...owner,type:event.type,stage:event.stage,kind:event.kind,...(ms(event.ms)&&{ms:event.ms}),
          ...(event.overBed===true&&{overBed:true})});
      }
      if(event.stage==='ultra-listen'){
        if(!ultra||!['keep','listen','reply','resume','pending'].includes(event.kind)||!ms(event.ms))return false;
        return enqueue({...owner,type:event.type,stage:event.stage,kind:event.kind,ms:event.ms,final:event.final===true,
          ...(event.early===true&&{early:true}),
          ...(event.disputed===true && event.kind==='listen' && event.final===false && {disputed:true})});
      }
      if(event.stage==='ultra-input'){
        if(!ultra||!Number.isSafeInteger(event.draftsStarted)||event.draftsStarted<0||event.draftsStarted>1000)return false;
        const safe={stage:event.stage,draftsStarted:event.draftsStarted};
        if(ms(event.asrTailMs))safe.asrTailMs=event.asrTailMs;
        for(const key of ['pausedDraft','toolPending','recognized'])if(typeof event[key]==='boolean')safe[key]=event[key];
        return enqueue({...owner,type:event.type,...safe});
      }
      // Only timings/counts for Ultra's ASR final -> bridge audio path. A
      // cancelled draft can cost synthesis even though no word is played.
      if(event.stage==='ultra-turn'||event.stage==='ultra-held-withdrawn'){
        if(!ultra)return false;
        const safe={stage:event.stage};
        for(const key of ['tailOverlap','speculated','failed'])if(typeof event[key]==='boolean')safe[key]=event[key];
        if(safe.failed && Number.isInteger(event.status) && event.status>=400 && event.status<600)safe.status=event.status;
        for(const key of ['asrTailMs','inputEndToFirstAudioMs','finalToSynthesisMs','synthesisToPcmMs','firstTextMs','speculatedBeforeEndMs','tailWaitMs','firstPieceMs','synthesisWaitMs','audioQueueMs'])if(ms(event[key]))safe[key]=event[key];
        if(ms(event.speechEndToFirstAudioMs))safe.finalToFirstPcmMs=event.speechEndToFirstAudioMs;
        if(Number.isSafeInteger(event.piecesPrepared)&&event.piecesPrepared>=0&&event.piecesPrepared<=2)safe.piecesPrepared=event.piecesPrepared;
        return enqueue({...owner,type:event.type,...safe});
      }
      if(!['video-api-opening','video-api-active','video-api-failed','video-api-failure','video-api-refused','video-api-off','video-api-idle','video-observation','video-sharing','video-photo','video-off','video-rejected','camera-handover','upstream-error','reconnecting','recovered','input-paused','input-resumed','input-burst','input-backlog-dropped','context-dropped','upstream-closed','greeting-requested','lesson-unprompted','promise-unkept','promise-kept','farewell-unprompted','ending-held','provider-event','tool-arguments-invalid','turn-unanswered','turn-committed','reference-filled','visual-subjects','caller-interrupted','cancel-unconfirmed','frame-yield','proactive-switch','proactive-switched','session-resumed','resume-rejected','go-away','proactivity-switch-failed','turn-stuck','noise-gate-on','noise-gate-off','noise-gate-held','noise-gate-trace','noise-turn','wordless-turn','ultra-floor'].includes(event.stage)&&!/^media-(?:ice-)?[a-z]{1,20}$/u.test(String(event.stage)))return false;
      const safe={stage:event.stage};
      // What the voice service said when it ended the session itself: a few short fields
      // (reason, code, message), by plain keys, never audio or text of the call.
      if(event.stage==='upstream-closed')for(const [key,value] of Object.entries(event).filter(([key])=>/^[a-z][a-z0-9_.]{0,39}$/iu.test(key)&&!['type','stage','voiceSessionId','sessionAgeMs','attempt'].includes(key)).slice(0,6))
        if(['string','number','boolean'].includes(typeof value))safe['closed.'+key]=String(value).replace(/[\u0000-\u001f\u007f]/gu,' ').slice(0,120);
      if(['configuration','input-timeout','upstream-transient','upstream-rejected','network','setup-timeout','upstream-stall','turn-stuck'].includes(event.category))safe.category=event.category;
      if(typeof event.upstreamCode==='string'&&/^\d{3,8}$/.test(event.upstreamCode))safe.upstreamCode=event.upstreamCode;
      // An upstream event type the adapter does not handle, or the tool whose arguments did not parse (names only).
      if(typeof event.eventType==='string'&&/^[a-z_.]{1,60}$/u.test(event.eventType))safe.eventType=event.eventType;
      if(typeof event.tool==='string'&&/^[a-z_]{1,40}$/u.test(event.tool))safe.tool=event.tool;
      // Ultra's call handed to the seeing voice and back (camera-handover.mjs): the step, why, and how many turns came back.
      if(event.stage==='video-api-failure'&&['offer','create','attach','media','encode','active'].includes(event.step))safe.step=event.step;
      if(event.stage==='camera-handover'){if(typeof event.step==='string'&&/^[a-z-]{1,24}$/u.test(event.step))safe.step=event.step;if(typeof event.why==='string'&&/^[a-z-]{1,24}$/u.test(event.why))safe.why=event.why;if(Number.isInteger(event.turns))safe.turns=event.turns;}
      // What Ultra made of words said over V's speech (ultra-voice-provider.mjs): a kind, never words.
      if(event.stage==='ultra-floor'){if(['words','dash','ellipsis','tools','failed','empty','stopped'].includes(event.kind))safe.kind=event.kind;if(typeof event.after==='boolean')safe.after=event.after;if(Number.isSafeInteger(event.ms)&&event.ms>=0)safe.ms=event.ms;if(Number.isInteger(event.status))safe.status=event.status;}
      // 主动说话 switched on or off (the session opened again for it).
      if(typeof event.on==='boolean')safe.on=event.on;
      // Argument names and their JSON types only (e.g. "kind:string,images:string").
      if(typeof event.argShape==='string'&&/^(?:[a-z_]{1,24}:(?:string|number|boolean|object|array|undefined),?){0,8}$/u.test(event.argShape))safe.argShape=event.argShape;
      // Who a picture was judged to need (visual-subjects.mjs): two probabilities and the kinds of pictures named, never words.
      // Why V was stopped (seedrealtime-provider.mjs): a word, never what was said.
      if(['caller-interrupted','cancel-unconfirmed'].includes(event.stage)&&typeof event.reason==='string'&&/^[a-z-]{1,40}$/u.test(event.reason))safe.reason=event.reason;
      // The noise gate (noise-storm-gate.mjs): why it began or ended, and line levels in dB; never audio or words.
      if(event.stage.startsWith('noise-')){
        if(['scraps','blocked','quiet','closed','quiet-line'].includes(event.why))safe.why=event.why;
        for(const key of ['callerDb','noiseDb','thresholdDb','heardDb','turnDb'])if(Number.isFinite(event[key])&&event[key]>=0&&event[key]<=120)safe[key]=event[key];
        for(const key of ['gatedPct','sinceMs','frames','words','callers','heldBack','chars'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      }
      // Words recognised with no voice under them (speech-evidence.mjs): how many, and how much voice there was; never words.
      if(event.stage==='wordless-turn')for(const key of ['chars','voicedMs','runMs','frames'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      if(event.stage==='visual-subjects'){
        for(const key of ['withV','withCamera'])if(event[key]===null||Number.isFinite(event[key])&&event[key]>=0&&event[key]<=1)safe[key]=event[key];
        for(const key of ['added','images'])if(Array.isArray(event[key]))safe[key]=event[key].filter(kind=>['camera','v','other'].includes(kind)).slice(0,4);
        if(Number.isSafeInteger(event.ms)&&event.ms>=0)safe.ms=event.ms;
      }
      for(const key of ['sessionAgeMs','attempt','openMs','stalledMs','arrivedMs','droppedMs','elapsedMs','rtpIn','rtpOut','pcmOut','peak','sources','lost','skippedMs','backlogMs','gapMs','filledMs','earlyMs','lateMs'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      return enqueue({...owner,type:event.type,...safe});
    }
    // Which tool a GPT Live delegation became and how it was decided; never the words.
    if(event.type==='gpt-live.routed')return enqueue({...owner,type:event.type,name:typeof event.name==='string'?event.name.slice(0,80):null,via:['decision','model','fallback','none'].includes(event.via)?event.via:'none',...(Number.isSafeInteger(event.elapsedMs)&&event.elapsedMs>=0?{elapsedMs:event.elapsedMs}:{}),...(event.ahead===true?{ahead:true}:{}),...(typeof event.said==='string'?{said:event.said.slice(0,200)}:{})});
    // The words of a search and the titles and dates it came back with (Tianyi 12-12: a wrong answer about "today"
    // has to be traceable to what was searched). Never the passages themselves.
    if(event.type==='search.trace'){
      if(!['web_search','memory_search'].includes(event.name)||typeof event.callId!=='string')return false;
      const text=(value,max)=>typeof value==='string'?Array.from(value).slice(0,max).join(''):undefined;
      const results=(Array.isArray(event.results)?event.results:[]).slice(0,8).map(row=>Object.fromEntries(Object.entries({title:text(row?.title,120),site:text(row?.site,60),published:text(row?.published,40),path:text(row?.path,120)}).filter(([,v])=>v)));
      return enqueue({...owner,type:event.type,name:event.name,callId:event.callId.slice(0,160),query:text(event.query,300),results});
    }
    if(event.type==='tool.search-metrics'){
      if(!['web_search','memory_search'].includes(event.name)||typeof event.callId!=='string')return false;
      const safe={name:event.name,callId:event.callId.slice(0,160)};
      for(const key of ['gatewayMs','originalBytes','deliveredBytes','managerMs','searchMs','toolMs','outsideSearchMs','hits','candidateHits','withheldHits'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      if(typeof event.compacted==='boolean')safe.compacted=event.compacted;
      return enqueue({...owner,type:event.type,...safe});
    }
    // A places lookup and the web search beside it (places-call.mjs): how far each got and how long; never where, the
    // search words or what was found.
    if(['places.lookup','places.empty','places.research'].includes(event.type)&&typeof event.callId==='string'){
      const safe={callId:event.callId.slice(0,160)};
      for(const key of ['found','ms','chars'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      for(const key of ['ok','retell','reference'])if(typeof event[key]==='boolean')safe[key]=event[key];
      if(['here','named','none','unknown'].includes(event.from))safe.from=event.from;
      if(typeof event.located==='string'&&/^[a-z-]{1,24}$/u.test(event.located))safe.located=event.located;
      return enqueue({...owner,type:event.type,...safe});
    }
    // Causal metadata only: never persist tool arguments, results, PCM or raw
    // provider frames. A received utterance without a reply must be diagnosable.
    if(event.type==='iphone.route'&&['dispatch','native','follow','clarify','other','unavailable'].includes(event.route)&&ms(event.decisionMs))
      return enqueue({...owner,type:event.type,route:event.route,decisionMs:event.decisionMs});
    if(event.type==='iphone.duplicate')return enqueue({...owner,type:event.type});
    if(['tool.call','tool.delivered','backend.start-requested','backend.started','backend.completed','backend.child-run','speech.premature-completion-cut','backend.control','backend.cancel-observed','backend.cancel-unconfirmed','backend.timeout','backend.read-retry','backend.result-held','backend.result-over-room','backend.result-context','backend.result-notice','backend.result-spoken-late','backend.result-answered','backend.result-superseded','backend.result-unspoken','response.done','provider.event','audio.clear','input.playback-echo','input.playback-echo-reply'].includes(event.type)){
      if(event.type==='provider.event'&&!['conversation.item.input_audio_transcription.started','response.created','response.output_audio.started','response.canceled','conversation.item.input_audio_transcription.failed','input_audio_buffer.speech_started','input_audio_buffer.speech_stopped','client.response.cancel','client.response.cancel.rejected','native.listening-aside','conversation.item.input_audio_transcription.completed'].includes(event.providerEventType))return false;
      if(event.type==='tool.call'&&(typeof event.name!=='string'||typeof event.callId!=='string'))return false;
      const safe={};
      for(const key of ['callId','runId','taskId','responseId','retiredResponseId','reason','providerEventType','name','mode','status','childRunId'])if(typeof event[key]==='string')safe[key]=event[key].slice(0,160);
      if(event.type==='backend.started'&&typeof event.ack?.taskId==='string')safe.taskId=event.ack.taskId;
      if(event.type==='backend.started'&&typeof event.ack?.runId==='string')safe.runId=event.ack.runId;
      if(event.type==='tool.delivered')safe.status=event.result?.error||event.result?.isError?'error':event.result?.cancelled?'cancelled':'ok';
      if(event.type==='tool.delivered'&&event.name==='iphone_task'){
        safe.status=['done','busy','offline','unknown','lost','not_done','unavailable','failed','cancelled','still_working','refused'].includes(event.status)?event.status:'unknown';
        for(const key of ['invokeToResultMs','resultToBridgeMs'])if(ms(event[key]))safe[key]=event[key];
      }
      // The live tool's refusals are service-written reasons, kept so a failed start or direction can be explained.
      if(event.type==='tool.delivered'&&['improv_live','send_task_updates'].includes(event.name)&&typeof event.result?.error==='string')safe.error=event.result.error.slice(0,120);
      for(const key of ['ok','queued','applied'])if(typeof event[key]==='boolean')safe[key]=event[key];
      return enqueue({...owner,type:event.type,...safe});
    }
    // The lite backend's timings (lite-backend.mjs): which read-only lookups ran, how long each took, how much came back,
    // which were late; when an answer's opening was handed over and its rest asked for. Never a query or what was found.
    if(['lesson.lookups','lesson.prefetch'].includes(event.type)&&Array.isArray(event.lookups)){
      const ms=value=>Number.isFinite(value)?Math.max(0,Math.round(value)):undefined;
      return enqueue({...owner,type:event.type,...(ms(event.ms)!==undefined?{ms:ms(event.ms)}:{}),lookups:event.lookups.slice(0,8).map(item=>({
        ...(typeof item?.name==='string'&&/^[a-z_]{1,40}$/u.test(item.name)?{name:item.name}:{}),...(ms(item?.ms)!==undefined?{ms:ms(item.ms)}:{}),
        ...(ms(item?.chars)!==undefined?{chars:ms(item.chars)}:{}),...(item?.late===true?{late:true}:{}),...(item?.failed?{failed:true}:{})}))});
    }
    // What the writer was given from the call's one context (call-context.mjs): sizes and counts, never words.
    if(event.type==='lesson.context'&&typeof event.callId==='string'){
      const safe={callId:event.callId.slice(0,80)};
      for(const key of ['callChars','earlierChars','backgroundChars','memoryChars','webChars','turns','callerTurns','cut','scripts','unsaid','lookups','tasks'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      return enqueue({...owner,type:event.type,...safe});
    }
    if(['lesson.opening','lesson.continued','speech.lesson-preempt-cut'].includes(event.type)&&typeof event.callId==='string')return enqueue({...owner,type:event.type,callId:event.callId.slice(0,80),
      ...(typeof event.from==='string'?{from:event.from.slice(0,80)}:{}),...(['lesson','discuss','answer','handoff'].includes(event.kind)?{kind:event.kind}:{}),
      ...(Number.isFinite(event.chars)?{chars:Math.max(0,Math.round(event.chars))}:{}),...(Number.isFinite(event.waitMs)?{waitMs:Math.max(0,Math.round(event.waitMs))}:{})});
    // The caller's 主动说话 switch (on the camera): what the call now has.
    if(event.type==='call.proactive')return enqueue({...owner,type:event.type,on:event.on===true});
    // The call's camera picture lent to a tool (live-frame.mjs): which use, how old the frame was. Never the picture or its address.
    if(event.type==='call.live-frame'&&['create','delegate','lesson'].includes(event.use)&&Number.isFinite(event.ageMs))return enqueue({...owner,type:event.type,use:event.use,ageMs:Math.max(0,Math.round(event.ageMs)),still:event.still===true,sharp:event.sharp===true,...(Number.isInteger(event.bytes)?{bytes:event.bytes}:{})});
    // VLab catalog diagnostics never contain search text, guide text,
    // gateway arguments, caller-selected paths or raw results.
    if(event.type==='tool.app' && ['open','inspect','click','close'].includes(event.action)){
      const {width,height}=event.canvas??{};
      return enqueue({...owner,type:event.type,action:event.action,shown:event.shown===true,
        ...(event.action==='open' && ['inline','file','title'].includes(event.mode) && {mode:event.mode}),
        ...(['shown','timeout','failed','closed'].includes(event.outcome) && {outcome:event.outcome}),
        ...(event.shown===true && [width,height].every(v=>Number.isSafeInteger(v)&&v>0) && {width,height})});
    }
    if(event.type==='tool.library' && ['search','guide','invoke'].includes(event.operation) && typeof event.callId==='string'){
      return enqueue({...owner,type:event.type,callId:event.callId.slice(0,160),operation:event.operation,ok:event.ok===true,
        ...(Number.isFinite(event.ms)&&{ms:Math.max(0,Math.round(event.ms))}),
        ...(event.operation==='search'&&Number.isSafeInteger(event.matchCount)&&{matchCount:event.matchCount}),
        ...(event.operation==='search'&&Number.isSafeInteger(event.localCount)&&event.localCount>=0&&{localCount:event.localCount}),
        ...(event.operation==='invoke'&&['rpc','gateway-error','empty-output','cached'].includes(event.route)&&{route:event.route}),
        ...(event.operation==='invoke'&&['exec','device_command'].includes(event.name)&&event.ok===true&&typeof event.program==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,78}$/u.test(event.program)&&{program:event.program}),
        ...(event.operation!=='invoke'&&event.ok===false&&['invalid-input','mixed-query','mixed-guide','not-found','unavailable','denied'].includes(event.status)&&{status:event.status}),
        ...(event.operation==='invoke'&&event.ok===false&&['offline','denied','approval','unavailable','not-started','unknown','failed'].includes(event.status)&&{status:event.status}),
        ...(event.operation==='invoke'&&event.ok===true&&event.status==='running'&&{status:'running'}),
        ...(event.operation!=='search'&&event.ok===true&&typeof event.name==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,78}$/u.test(event.name)&&{name:event.name})});
    }
    // (Refused before submitting: the material check found the thing named missing, or the board found a reference wrong.)
    if(event.type==='tool.media-cli'&&['attempt','spawned','superseded'].includes(event.phase)&&typeof event.callId==='string')
      return enqueue({...owner,type:event.type,callId:event.callId.slice(0,160),phase:event.phase,trace:mediaTrace(event.trace)});
    if(event.type==='tool.media-cli'&&['missing-material','refused'].includes(event.phase)&&typeof event.callId==='string')return enqueue({...owner,type:event.type,callId:event.callId.slice(0,160),phase:event.phase});
    // (How long making and storing a picture took, its size and format, and how long the page took to
    // acknowledge it: numbers and one short word, never a path or an address.)
    if(event.type==='tool.media-cli'&&['start','result','published'].includes(event.phase)&&typeof event.callId==='string'){
      const ms=value=>Number.isFinite(value)&&value>=0?Math.round(value):undefined;
      const timings=event.phase==='result'?{generateMs:ms(event.generateMs),storeMs:ms(event.storeMs),bytes:ms(event.bytes),format:/^[a-z]{2,5}$/u.test(event.format??'')?event.format:undefined}:{};
      return enqueue({...owner,type:event.type,callId:event.callId.slice(0,160),phase:event.phase,
        ...(event.phase==='result'?{...(event.trace?{trace:mediaTrace(event.trace)}:{}),ok:event.ok===true,exitCode:Number.isInteger(event.exitCode)?event.exitCode:null,...Object.fromEntries(Object.entries(timings).filter(([,value])=>value!==undefined))}:{}),
        ...(event.phase==='published'?{shown:event.shown===true,ackMs:ms(event.ackMs)??null}:{})});
    }
    // Task narration: which kind of line and the verified counts behind it. The
    // spoken words themselves are already the assistant transcript.
    if(['backend.stage','backend.progress-spoken','backend.stages-observed'].includes(event.type)){
      const safe={};
      for(const key of ['callId','runId'])if(typeof event[key]==='string')safe[key]=event[key].slice(0,160);
      if(event.type==='backend.progress-spoken'&&['fact','stage','idle'].includes(event.kind))safe.kind=event.kind;
      if(typeof event.label==='string'&&STAGE_LABELS.has(event.label))safe.label=event.label;
      if(typeof event.running==='boolean')safe.running=event.running;
      for(const key of ['elapsedMs','completed','failed','events','steps'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      if(event.type==='backend.stages-observed'&&event.streams&&typeof event.streams==='object')
        safe.streams=Object.fromEntries(Object.entries(event.streams).filter(([k,v])=>/^[a-z_]{1,24}(?:\/[a-z_]{1,24}){0,2}$/.test(k)&&Number.isSafeInteger(v)).slice(0,24));
      return enqueue({...owner,type:event.type,...safe});
    }
    // "做到哪了" answered from this call's own task lines: how many, and whether a step was known. No words.
    if(event.type==='backend.status-answered')return enqueue({...owner,type:event.type,...(typeof event.callId==='string'?{callId:event.callId.slice(0,160)}:{}),lines:Number.isSafeInteger(event.lines)&&event.lines>=0?Math.min(event.lines,8):0,step:event.step===true,...(event.finished===true?{finished:true}:{})});
    if(event.type==='call.ending'){
      // (host-*: the host ended the call itself: a long silence, a call too long, or a goodbye V did not act on.)
      if(!['farewell-requested','farewell-unavailable','host-silence','host-max-duration','host-farewell'].includes(event.stage))return false;
      return enqueue({...owner,type:event.type,stage:event.stage});
    }
    if(event.type==='speech.control'){
      if(!['ready','reconnecting','interrupted'].includes(event.stage))return false;
      return enqueue({...owner,type:event.type,stage:event.stage});
    }
    if(event.type==='client.playback-stats'){
      const stats={};
      for(const key of ['inputBytes','outputBytes','queuedOutputBytes','clears','underflows','burstStarts','burstUnderflows','stretchedMs','maxReceiveGapMs','contextSampleRate','inputBufferedBytes','peakInputBufferedBytes','droppedInputFrames','inputFrames','inputActiveFrames','maxInputGapMs','inputIdleMs','contextTimeMs','outputClockWallMs','outputClockAudioMs','outputClockRatio','bufferedOutput','inputOpusPackets','inputOpusChars','opusChunks','audioPayloadChars','nativePauses','nativeResumes','voiceProbes','lagShedFrames','uplinkLagMs','protectionMs'])if(Number.isFinite(event.stats?.[key])&&event.stats[key]>=0)stats[key]=event.stats[key];
      for(const metric of ['overlapStarts','overlapStops','overlapWithinSecond','audibleReturns','lastOverlapStopMs','echoRemovedFrames','captureTrimDb','captureHz','captureLossDb','captureLossEvents']){
        const value=event.stats?.[metric];
        if(Number.isSafeInteger(value)&&value>=0&&value<=100000)stats[metric]=value;
      }
      for(const key of ['dialToReadyMs','dialToFirstPcmMs','dialToFirstRenderObservedMs'])if(Number.isFinite(event.stats?.[key])&&event.stats[key]>=0&&event.stats[key]<=120000)stats[key]=Math.round(event.stats[key]);
      for(const key of ['trackMuted','trackEnabled','trackLive','pageHidden','echoCancellation','noiseSuppression','autoGainControl'])if(typeof event.stats?.[key]==='boolean')stats[key]=event.stats[key];
      if(['running','suspended','interrupted','closed'].includes(event.stats?.contextState))stats.contextState=event.stats.contextState;
      return enqueue({...owner,type:event.type,stats});
    }
    if(event.type==='transcript'){
      if(!['user','assistant'].includes(event.role)||typeof event.text!=='string'||!event.text.trim()||typeof event.final!=='boolean')return false;
      // A delta remains a delta; interrupted speech need not produce final.
      return enqueue({...owner,type:'transcript',role:event.role,text:event.text,final:event.final,
        ...(typeof event.source==='string'?{source:event.source}:{}),
        ...(typeof event.responseId==='string'?{responseId:event.responseId.slice(0,160)}:{}),
        ...(typeof event.turnId==='string'?{turnId:event.turnId.slice(0,160)}:{}),
        ...(event.playbackEcho===true?{playbackEcho:true}:{}),
        ...(event.own===true?{own:true}:{}),
        ...(event.wordless===true?{wordless:true}:{}),
        // The voice under the caller's words (speech-evidence.mjs): milliseconds, never audio.
        ...(voiceOf(event.voice)?{voice:voiceOf(event.voice)}:{}),
        ...(typeof event.callId==='string'?{callId:event.callId}:{})});
    }
    // A tool call's own arguments, written only when the service was started to audit them (synthetic comparisons).
    if(event.type==='tool.arguments'&&event.name!=='iphone_task'&&typeof event.name==='string'&&/^[a-z_]{1,40}$/u.test(event.name)&&typeof event.args==='string')return enqueue({...owner,type:event.type,name:event.name,args:event.args.slice(0,600),...(typeof event.callId==='string'?{callId:event.callId.slice(0,80)}:{})});
    // A creation the model asked for with no new words from the caller (主动说话): refused before it was submitted.
    if(event.type==='tool.refused'&&typeof event.name==='string'&&/^[a-z_]{1,40}$/u.test(event.name))return enqueue({...owner,type:event.type,name:event.name,reason:event.reason==='no-new-request'?'no-new-request':'other',...(typeof event.callId==='string'?{callId:event.callId.slice(0,80)}:{})});
    // Whether a line of V's was judged a promise to make a picture or a video, and the nudge when one was not kept
    // (media-turn-recovery.mjs): a verdict and a probability, never words.
    if(event.type==='media.promise-judged')return enqueue({...owner,type:event.type,promised:event.promised===true,
      probability:Number.isFinite(event.probability)&&event.probability>=0&&event.probability<=1?event.probability:null,
      ...(Number.isSafeInteger(event.ms)&&event.ms>=0?{ms:event.ms}:{})});
    if(event.type==='media.unfulfilled-promise-recovery')return enqueue({...owner,type:event.type});
    // A caller's turn that asked for work the model did not hand on (task-promise.mjs): the verdict, then what the host did.
    // Which question was asked (after quick lookups or not) and which lookups V had made: tool names only.
    // (Calls 0ff21072 and d9ea18f2, 12/09: without them, a hand-on after V's own web search read as one after no lookup.)
    if(event.type==='task.promise-judged')return enqueue({...owner,type:event.type,handOn:event.handOn===true,silent:event.silent===true,
      ...(typeof event.followOn==='boolean'?{followOn:event.followOn}:{}),
      ...(typeof event.farewell==='boolean'?{farewell:event.farewell,farewellProbability:Number.isFinite(event.farewellProbability)&&event.farewellProbability>=0&&event.farewellProbability<=1?event.farewellProbability:null}:{}),
      ...(Array.isArray(event.looked)?{looked:event.looked.filter(name=>typeof name==='string'&&/^[a-z_]{1,40}$/u.test(name)).slice(0,8)}:{}),
      probability:Number.isFinite(event.probability)&&event.probability>=0&&event.probability<=1?event.probability:null,
      ...(Number.isSafeInteger(event.ms)&&event.ms>=0?{ms:event.ms}:{})});
    // Discussion mode (discussion.mjs): when it went on, and for each caller turn after it whether it was judged a
    // discussion turn and whether it went to explain_on_board. Numbers and flags only.
    if(event.type==='discussion.on')return enqueue({...owner,type:event.type,...(Number.isSafeInteger(event.chars)?{chars:event.chars}:{})});
    if(event.type==='lesson.duplicate')return enqueue({...owner,type:event.type,...(typeof event.callId==='string'?{callId:event.callId.slice(0,80)}:{})});
    if(event.type==='lesson.superseded')return enqueue({...owner,type:event.type,...(typeof event.callId==='string'?{callId:event.callId.slice(0,80)}:{}),
      ...(Number.isSafeInteger(event.ownChars)?{ownChars:event.ownChars}:{}),...(Number.isSafeInteger(event.scriptChars)?{scriptChars:event.scriptChars}:{})});
    if(['discussion.started','discussion.nudged'].includes(event.type))return enqueue({...owner,type:event.type,
      ...(typeof event.callId==='string'?{callId:event.callId.slice(0,80)}:{}),...(typeof event.said==='boolean'?{said:event.said}:{})});
    if(event.type==='discussion.turn')return enqueue({...owner,type:event.type,toWriter:event.toWriter===true,...(event.started===true?{started:true}:{}),
      discussion:typeof event.discussion==='boolean'?event.discussion:null,...(Number.isSafeInteger(event.turn)?{turn:event.turn}:{}),
      probability:Number.isFinite(event.probability)&&event.probability>=0&&event.probability<=1?event.probability:null,
      ...(Number.isSafeInteger(event.ms)&&event.ms>=0?{ms:event.ms}:{})});
    if(['task.promise-started','task.promise-nudged','task.promise-adopted'].includes(event.type))return enqueue({...owner,type:event.type,
      ...(typeof event.callId==='string'?{callId:event.callId.slice(0,80)}:{}),...(typeof event.silent==='boolean'?{silent:event.silent}:{}),...(event.followOn===true?{followOn:true}:{})});
    // A wordless turn stopped holding V's output; speech the voice service stopped making was resumed or given up.
    if(['floor.released-wordless','speech.resumed','speech.halted-dropped'].includes(event.type))return enqueue({...owner,type:event.type,
      ...(typeof event.responseId==='string'?{responseId:event.responseId.slice(0,160)}:{}),
      ...(Number.isSafeInteger(event.held)&&event.held>=0?{held:event.held}:{}),...(Number.isSafeInteger(event.chars)&&event.chars>=0?{chars:event.chars}:{})});
    // Whether something said over V's lesson was taken as said to V (floor-judge.mjs), and what came of it.
    if(event.type==='floor.judged'){
      if(!['cut','dropped','fallback','stale'].includes(event.outcome))return false;
      return enqueue({...owner,type:event.type,outcome:event.outcome,toV:typeof event.toV==='boolean'?event.toV:null,
        probability:Number.isFinite(event.probability)&&event.probability>=0&&event.probability<=1?event.probability:null,
        ...(Number.isSafeInteger(event.ms)&&event.ms>=0?{ms:event.ms}:{}),
        ...(typeof event.heard==='string'?{heard:event.heard.slice(0,300)}:{}),
        ...(typeof event.turnId==='string'?{turnId:event.turnId.slice(0,160)}:{}),
        ...(typeof event.responseId==='string'?{responseId:event.responseId.slice(0,160)}:{})});
    }
    // A picture or video V made, sent on to the call's conversation in Feishu (session.mjs sendMediaToChat):
    // `to-chat` while the call is on, `after-call` once it was hung up. Whether it went and why not; never the address.
    if(event.type==='tool.media-cli'&&['to-chat','after-call'].includes(event.phase)&&typeof event.callId==='string')
      return enqueue({...owner,type:event.type,callId:event.callId.slice(0,160),phase:event.phase,ok:event.ok===true,...(['no-media','no-target','send-failed','already-sent'].includes(event.reason)?{reason:event.reason}:{})});
    // When a call's reply or task result reached Feishu (or the platform's own task card took it): times and ids only,
    // so the time from a task's start to what the caller sees in Feishu can be counted.
    if(['reply.delivery-confirmed','reply.delivery-failed'].includes(event.type)){
      const receipt=event.receipt??{};
      return enqueue({...owner,type:event.type,...(['reply','result'].includes(event.kind)?{kind:event.kind}:{}),
        ...(typeof event.id==='string'||typeof event.id==='number'?{id:String(event.id).slice(0,160)}:{}),
        ...(typeof receipt.messageId==='string'?{messageId:receipt.messageId.slice(0,80)}:{}),
        ...(typeof event.error==='string'?{error:event.error.slice(0,120)}:{})});
    }
    if(event.type==='task.delivery-native-owned'&&typeof event.runId==='string')
      return enqueue({...owner,type:event.type,runId:event.runId.slice(0,160),...(typeof event.kind==='string'?{kind:event.kind.slice(0,20)}:{})});
    if(['task.delivery-confirmed','task.delivery-failed'].includes(event.type)){
      const receipt=event.receipt??{};
      return enqueue({...owner,type:event.type,...(typeof event.runId==='string'?{runId:event.runId}:{}),
        ...(typeof event.kind==='string'?{kind:event.kind}:{}),
        ...(typeof receipt.messageId==='string'?{messageId:receipt.messageId}:{}),
        ...(typeof event.error==='string'?{error:event.error.slice(0,300)}:{})});
    }
    if(event.type==='robot.reaction'){
      const safe={};
      for(const key of ['id','beat','source','deviceId'])if(typeof event[key]==='string'&&/^[a-z0-9_-]{1,64}$/u.test(event[key]))safe[key]=event[key];
      return enqueue({...owner,type:event.type,...safe});
    }
    if(event.type==='client.barge-in'){
      // Who interrupted: a speaker's own abort carries its deviceId; a phone does not.
      const safe={};
      if(typeof event.deviceId==='string'&&/^[a-z0-9_-]{1,64}$/u.test(event.deviceId))safe.deviceId=event.deviceId;
      if(typeof event.confirmed==='boolean')safe.confirmed=event.confirmed;
      return enqueue({...owner,type:event.type,...safe});
    }
    if(event.type==='goal.closed' && event.kind==='reservation'){
      if(!['unknown','confirmed','not-booked'].includes(event.status))return false;
      return enqueue({...owner,type:event.type,kind:'reservation',rehearsal:true,status:event.status,
        fee:event.fee===true,waitlist:event.waitlist===true,
        ...(event.fee===true && Number.isFinite(event.amount) && event.amount>=0 ? {amount:event.amount}:{}),
        ...(event.status==='confirmed' && typeof event.time==='string' && /^([01]\d|2[0-3]):[0-5]\d$/u.test(event.time) ? {time:event.time}:{})});
    }
    if(event.type==='device.call'){
      // Speaker lifecycle diagnostics: counters and stage names only, no audio.
      if(!['start','ready','answered','input-speech','closed'].includes(event.stage))return false;
      const safe={stage:event.stage};
      if(event.stage==='answered'&&/^[a-f0-9-]{36}$/u.test(event.ref))safe.ref=event.ref;
      for(const key of ['deviceId','reason'])if(typeof event[key]==='string'&&/^[a-z0-9_-]{1,64}$/u.test(event[key]))safe[key]=event[key];
      for(const key of ['latencyMs','durationMs','inputBytes','outputBytes','userTurns','gatedInputBytes','maxInputGapMs'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      return enqueue({...owner,type:event.type,...safe});
    }
    // A call the page dialled by itself after its connection was cut: what the page saw of the lost one, as numbers and flags.
    if(event.type==='call.continuation'){
      const {turns,remainingChars}=event;
      if(![turns,remainingChars].every(n=>Number.isSafeInteger(n)&&n>=0))return false;
      return enqueue({...owner,type:'call.continuation',turns,remainingChars});
    }
    if(event.type==='call.resumed'){
      const safe={};
      for(const key of ['code','quietMs','silentMs','heldMs'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      for(const key of ['clean','online','hidden'])if(typeof event[key]==='boolean')safe[key]=event[key];
      if(typeof event.net==='string'&&/^[a-z0-9-]{1,12}$/u.test(event.net))safe.net=event.net;
      return enqueue({...owner,type:'call.resumed',...safe});
    }
    // How late the page's microphone audio reached the service (uplink-lag.mjs): numbers only.
    if(event.type==='call.uplink-lag'){
      if(!['behind','caught-up','rebased','summary'].includes(event.phase))return false;
      const safe={phase:event.phase};
      for(const key of ['lagMs','marks','medianLagMs','p90LagMs','maxLagMs','episodes','rebased','behindMs'])if(Number.isSafeInteger(event[key])&&event[key]>=0)safe[key]=event[key];
      return enqueue({...owner,type:'call.uplink-lag',...safe});
    }
    if(event.type==='call.closed'){
      closedOwners.set(id,owner);if(closedOwners.size>256)closedOwners.delete(closedOwners.keys().next().value);
      // (`why`: which way the call ended, one of the service's own words.)
      owners.delete(id);return enqueue({...owner,type:'call.closed',...(typeof event.why==='string'&&/^[a-z0-9:_-]{1,80}$/u.test(event.why)?{why:event.why}:{})});
    }
    return false;
  };
  const drain=async()=>{
    await tail;
    if(dropped){const count=dropped;dropped=0;try{await write({schema:'voice-text-audit-v1',captureId,at:now(),type:'record.gap',dropped:count});}catch(error){dropped+=count;notify(error);}}
    return {pending,dropped,failed};
  };
  return {audit,flush:drain,
    close:async()=>{closed=true;return drain();},
    snapshot:()=>({pending,dropped,failed,owners:owners.size})};
}
