import {scriptedUltra} from '../../scripts/candidate/scripted-ultra.mjs';
import {createUltraChat} from './ultra-voice-provider.mjs';
import {mediaArgv} from './media-cli.mjs';
import {VOICE_OPERATION_CONSENT_POLICY,VOICE_CALENDAR_SERVICE_POLICY} from '../../lib/voice-operation-policy.mjs';
import {conversationReplyText} from '../../lib/conversation-replies.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createImprovShow} from './improv-live.mjs';
import {createDirectVoiceService,directInstructions,routerNotes} from './session.mjs';
import {traitsWith,traitsWithTrials,modelTraits as currentTraits} from './capabilities.mjs';
import {SeedRealtimeBridge} from './seedrealtime-provider.mjs';
import {GPT_LIVE_VOICE_CHOICES} from './gpt-live-provider.mjs';
import {SEEDUPLEX_VOICES,SEEDUPLEX_VOICE_CHOICES,SEED_REALTIME_UPSTREAM} from '../seeduplex-realtime-provider.mjs';
import {speakerProfile} from '../speaker-native/stream-service.mjs';
import {VOICE_CAPABILITY_POLICY} from '../gpt-live-h5/capability-policy.mjs';

async function fixture(invoke=async()=>({ok:true,output:{answer:'实际结果'}}),model='grok',options={}) {
 // SeedRealtime's own adapter (until 12/06) is what most SeedRealtime tests below exercise: it stays the way back
 // (TRAIT_TRIALS seedrealtime-own-adapter). Tests of SeedRealtime as it runs now pass `traitsFor` themselves.
 const ownTraits='traitsFor' in options;
 if(model==='seedrealtime'&&!('traitsFor' in options))options={...options,traitsFor:traitsWithTrials(['seedrealtime-own-adapter'])};
 // The Doubao models read a lesson's script themselves since 12/06 (scriptAsResult). The tests below that do not
 // pass `traitsFor` are of the service speaking the script (the way back, VOICE_MODEL_TRAITS scriptAsResult:false)
 // and of the floor judge over it; the ones of the model's own reading pass their traits.
 if(['seedrealtime','seeduplex'].includes(model)&&!ownTraits)options={...options,traitsFor:traitsWith(JSON.stringify({[model]:{scriptAsResult:false}}),options.traitsFor??currentTraits)};
 const peers=[],audit=[],invocations=[];let sdkTask;
 class WS extends EventEmitter {constructor(url){super();this.url=url;this.readyState=1;this.sent=[];peers.push(this);setImmediate(()=>this.emit('open'));}
  send(raw){const value=JSON.parse(raw);this.sent.push(value);if(value.type==='session.update')queueMicrotask(()=>this.emit('message',Buffer.from(JSON.stringify({type:'session.updated'})),false));if(value.type==='session.create'){const complete=()=>this.emit('message',Buffer.from(JSON.stringify({type:'session.created',session:{id:value.session.id??'fixture-dialog'}})),false);if(options.providerSetup)options.providerSetup(complete);else queueMicrotask(complete);}}
  close(){this.readyState=3;this.emit('close');}}
 class Server {handleUpgrade(req,socket,head,done){done(socket);}close(){}}
 const gateway={projectReceipt:options.projectReceipt,request:async(method,args)=>{
  if(method==='tools.catalog')return {groups:[{tools:(options.catalog??['memory_search','web_search','web_fetch','exec','process']).map(id=>({id}))}]};
  invocations.push(args);
  if(method==='voice.product.task.start'){sdkTask={taskId:'sdk-fixture-task',runId:'sdk-fixture-run',runs:['sdk-fixture-run'],status:'running',progress:[]};return {taskId:sdkTask.taskId,runId:sdkTask.runId};}
  if(method==='voice.product.task.read'){await delay(1);return {...sdkTask,progress:[...sdkTask.progress]};}
  if(method==='voice.product.task.cancel'){if(sdkTask.status==='ok')return {taskId:sdkTask.taskId,cancelled:false,completed:true};sdkTask.status='cancelled';return {taskId:sdkTask.taskId,cancelled:true};}
  return invoke(args,method);
 }};
 const service=createDirectVoiceService({gateway,iphone:options.iphone,...(options.relayPingMs?{relayPingMs:options.relayPingMs}:{}),...(options.backendDeviceURL?{backendDeviceBundle:{root:'/fixture/backend-device-bundle',sha256:'a'.repeat(64)},backendDeviceBundleProbe:async()=>true}:{}),wsModule:{WebSocket:WS,WebSocketServer:Server},apiKeys:{grok:'fixture-key',seeduplex:'fixture-key'},audit:v=>audit.push(v),contentAckTimeoutMs:options.contentAckTimeoutMs??20,backendPollMs:1,narration:{firstMs:0,factGapMs:0},...options});
 const reservation=await service.reserve({model,studioRoom:options.studioRoom,resumeScope:options.resumeScope,openClass:options.openClass,transferClass:options.transferClass,improv:options.improv,ownerMedia:options.ownerMedia,workspaceOwner:options.workspaceOwner,registeredPhone:options.registeredPhone,groupPhone:options.groupPhone,gateway:options.publicGateway??options.gateway??gateway,sessionKey:options.sessionKey??'agent:makaron:explicit:personal-fixture',voice:options.voice,inputPolicy:options.inputPolicy??(options.surface==='speaker'?'native':undefined),sessionBound:options.sessionBound,toolIdentity:options.toolIdentity,callerIdentity:options.callerIdentity,unidentified:options.unidentified,actorScoped:options.actorScoped,replyTarget:options.replyTarget,surface:options.surface??'phone',nativeRuntimeVersion:options.nativeRuntimeVersion,nativeMediaVersion:options.nativeMediaVersion,nativeLocationVersion:options.nativeLocationVersion,nativeDeviceActions:options.nativeDeviceActions,backendDeviceURL:options.backendDeviceURL,terminalAdapter:options.terminalAdapter,terminalKind:options.terminalKind});
 const client=new EventEmitter();client.readyState=1;client.sent=[];if(options.pings)client.ping=()=>{client.pings=(client.pings??0)+1;};client.send=raw=>{const value=JSON.parse(raw);client.sent.push(value);if(value.type==='backend.result'&&options.autoContentAck!==false)queueMicrotask(()=>service.contentShown(value.voiceSessionId,value.callId));};client.close=()=>{client.readyState=3;client.emit('close');};
 if(options.beforeAttach)await options.beforeAttach({service,reservation,client,peers});
 service.upgrade({},client,Buffer.alloc(0),reservation.voiceSessionId,reservation.relayTicket);
 // Wait for the protocol readiness event, not a machine-dependent 5ms sleep.
 for(let attempt=0;attempt<200&&!client.sent.some(e=>e.type==='ready')&&client.readyState!==3;attempt++)await delay(5);
 if(options.expectConnectionFailure){assert.equal(client.readyState,3);assert(!client.sent.some(e=>e.type==='ready'));}
 else assert(client.sent.some(e=>e.type==='ready'),'Fixture provider did not become ready');
 const upstream=peers[0],event=v=>upstream.emit('message',Buffer.from(JSON.stringify(v)),false);
 const call=(name,args,id='call-1')=>{event({type:'response.created',response:{id:'response-'+id}});event({type:'response.function_call_arguments.done',response_id:'response-'+id,call_id:id,name,arguments:JSON.stringify(args)});event({type:'response.done',response:{id:'response-'+id,status:'completed'}});};
 return {service,reservation,client,upstream,event,call,audit,invocations,peers,completeBackend:text=>{sdkTask.status='ok';sdkTask.text=text;},failBackend:error=>{sdkTask.status='error';sdkTask.error=error;},progressBackend:text=>sdkTask.progress.push({text,kind:'commentary',provenance:{runId:sdkTask.runId,sequence:sdkTask.progress.length+1}})};
}

test('server audio metrics observe delivered packets without changing relay bytes or interruption',async t=>{
 const f=await fixture();t.after(()=>f.service.dispose());
 f.event({type:'response.created',response:{id:'reply-metrics'}});
 const pcm=Buffer.alloc(960).toString('base64');
 f.event({type:'response.output_audio.delta',response_id:'reply-metrics',delta:pcm});
 f.event({type:'response.output_audio.delta',response_id:'reply-metrics',delta:pcm});
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
 f.event({type:'response.done',response:{id:'reply-metrics',status:'completed'}});
 const rows=f.audit.filter(r=>r.type==='audio.delivery');
 assert.deepEqual(rows.map(r=>r.phase),['first','summary']);
 assert.equal(rows[1].packets,2);assert.equal(rows[1].bytes,1920);assert.equal(rows[1].audioMs,40);
 // Provider response ownership is preserved by the shared Grok adapter.
 assert.equal(rows[1].responseId,'reply-metrics');
 assert.deepEqual(f.client.sent.filter(r=>r.type==='audio').map(r=>r.audio),[pcm,pcm]);
 assert(f.audit.some(r=>r.type==='client.playback-state'&&r.speaking));
 assert(f.audit.some(r=>r.type==='call.media'&&r.surface==='phone'&&!r.nativeDuplex));
});

test('native runtime is explicit opt-in and preserves legacy web/installed clients',async t=>{
 const old=await fixture();t.after(()=>old.service.dispose());
 assert.equal(old.reservation.nativeRuntime,undefined);
 old.event({type:'response.output_audio_transcript.delta',delta:'旧协议仍然可用'});
 assert(old.client.sent.some(v=>v.type==='transcript'));
 const f=await fixture(undefined,'grok',{nativeRuntimeVersion:1});t.after(()=>f.service.dispose());
 assert.equal(f.reservation.nativeRuntime.version,1);
 f.event({type:'response.output_audio_transcript.delta',delta:'新协议通用字幕'});
 const frames=f.client.sent.filter(v=>v.type==='native.runtime');
 assert(frames.some(v=>v.effects.some(e=>e.op==='conversation.row'&&e.row.text==='新协议通用字幕')));
 assert(!f.client.sent.some(v=>v.type==='transcript'));
 assert(frames.every((v,i)=>v.revision===i+1&&v.voiceSessionId===f.reservation.voiceSessionId));
 await assert.rejects(f.service.reserve({model:'grok',sessionKey:'fixture',nativeRuntimeVersion:99}),/Unsupported native runtime/u);
});

test('a speaker switch preserves an admitted tool but never sends its old result to the new native persona',async t=>{
 let native,finish;
 const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,value)=>{native=value;},close(){},audio(){}};
 const f=await fixture(()=>new Promise(r=>{finish=r;}),'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'old-search',name:'web_search',arguments:JSON.stringify({query:'实际查询'})}]});
 for(let i=0;i<100&&!finish;i++)await delay(2);assert(finish);
 await native.prepare('当前只和孩子十二交谈。','child',[]);
 assert.equal(f.peers.length,2);assert.equal(f.upstream.readyState,1);assert.equal(f.client.readyState,1);
 finish({ok:true,output:{text:'原人物的查询结果'}});for(let i=0;i<250&&f.upstream.readyState!==3;i++)await delay(5);
 assert.equal(f.upstream.readyState,3);assert.equal(f.client.readyState,1);
 assert.equal(JSON.stringify(f.peers[1].sent).includes('old-search'),false);
 assert(f.client.sent.some(e=>e.type==='tool.result'&&e.callId==='old-search'));
});

test('a staged native lane keeps the live reply working and hides captions and tools until commit',async t=>{
 let native;
 const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,n)=>{native=n;},close(){},audio(){},assistant(){}};
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 const old=f.peers.at(-1),lane=native.stage('现在只向确认的新说话人回答。','next',[]);await lane.ready;
 const next=f.peers.at(-1),emit=(peer,e)=>peer.emit('message',Buffer.from(JSON.stringify(e)),false);
 emit(next,{type:'response.output_text.done',text:'待批准的回复'});
 emit(next,{type:'response.function_call_arguments.done',items:[{call_id:'staged-query',name:'web_search',arguments:JSON.stringify({query:'候选查询'})}]});
 await delay(10);assert.equal(f.invocations.length,0);assert(!JSON.stringify(f.client.sent).includes('待批准的回复'));
 emit(old,{type:'response.output_text.done',text:'原回答继续'});
 assert(JSON.stringify(f.client.sent).includes('原回答继续'));assert.equal(old.readyState,1);
 assert.equal(lane.commit(),true);
 for(let i=0;i<100&&!f.invocations.length;i++)await delay(5);
 assert(f.invocations.length>0);assert(JSON.stringify(f.client.sent).includes('待批准的回复'));
 assert.equal(f.client.readyState,1);
});

test('discard and call close retire staged native lanes without delivering their queued work',async t=>{
 let native;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,n)=>{native=n;},close(){},audio(){}};
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 const old=f.peers.at(-1),lane=native.stage('预听。','shadow',[]);await lane.ready;
 const peer=f.peers.at(-1);peer.emit('message',Buffer.from(JSON.stringify({type:'response.output_text.done',text:'不能交付'})),false);
 lane.discard();assert.equal(lane.commit(),false);assert.equal(old.readyState,1);
 const second=native.stage('第二路。','shadow2',[]);await second.ready;
 await f.service.close(f.reservation.voiceSessionId);assert.equal(second.available,false);assert.equal(second.commit(),false);
 assert(!JSON.stringify(f.client.sent).includes('不能交付'));assert.equal(f.invocations.length,0);
});

test('a staged output overflow retires only that lane and leaves the live call usable',async t=>{
 let native;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,n)=>{native=n;},close(){},audio(){},assistant(){}};
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 const old=f.peers.at(-1),lane=native.stage('预听。','overflow',[]);await lane.ready;
 f.peers.at(-1).emit('message',Buffer.from(JSON.stringify({type:'response.output_text.done',text:'x'.repeat(1100000)})),false);
 assert.equal(lane.available,false);assert.equal(lane.commit(),false);assert.equal(old.readyState,1);assert.equal(f.client.readyState,1);
 assert.equal(f.invocations.length,0);
});

test('browser audio lifecycle counters reach the audit through a fixed scalar whitelist',async t=>{
 const f=await fixture();t.after(()=>f.service.dispose());
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.stats',inputBytes:960,contextState:'interrupted',echoRemovedFrames:1,captureHz:48000,echoCancellation:true,noiseSuppression:true,autoGainControl:false,captureLossDb:7,captureLossEvents:1,captureTrimDb:7,protectionMs:2850,overlapStarts:2,overlapStops:1,overlapWithinSecond:1,lastOverlapStopMs:816,audibleReturns:0,contextTimeMs:2000,inputFrames:1,trackLive:true,trackMuted:false,pageHidden:false,audio:'SECRET',deviceId:'SECRET'})),false);
 const row=f.audit.find(e=>e.type==='client.playback-stats');
 assert.deepEqual(row.stats,{inputBytes:960,inputFrames:1,contextTimeMs:2000,trackMuted:false,echoRemovedFrames:1,captureHz:48000,echoCancellation:true,noiseSuppression:true,autoGainControl:false,captureLossDb:7,captureLossEvents:1,captureTrimDb:7,protectionMs:2850,overlapStarts:2,overlapStops:1,overlapWithinSecond:1,lastOverlapStopMs:816,audibleReturns:0,trackLive:true,pageHidden:false,contextState:'interrupted'});
 assert(!JSON.stringify(row).includes('SECRET'));
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.stats',inputFrames:-1,echoRemovedFrames:'SECRET',captureTrimDb:-3,captureLossDb:'SECRET',captureLossEvents:1.1,protectionMs:'SECRET',captureHz:1e10,echoCancellation:{},noiseSuppression:1,autoGainControl:[],overlapStarts:-1,overlapStops:'SECRET',audibleReturns:[],overlapWithinSecond:1.1,lastOverlapStopMs:1e10,contextState:'SECRET',trackLive:'SECRET'})),false);
 assert.deepEqual(f.audit.filter(e=>e.type==='client.playback-stats').at(-1).stats,{});
});

test('microphone audio that arrives seconds late stops the page until its queue drains, with numbers only in the audit',async t=>{
 const f=await fixture();t.after(()=>f.service.dispose());
 const mark=lateMs=>f.client.emit('message',Buffer.from(JSON.stringify({type:'uplink.mark',at:performance.now()+100000-lateMs})),false);
 mark(0);mark(300);assert.equal(f.client.sent.filter(e=>e.type==='uplink.lag').length,0);
 mark(2600)
 const behind=f.client.sent.find(e=>e.type==='uplink.lag');
 assert.equal(behind.behind,true);assert.ok(behind.lagMs>=2000);
 mark(1200);assert.equal(f.client.sent.filter(e=>e.type==='uplink.lag').length,1,'still behind');
 mark(100);
 assert.deepEqual(f.client.sent.filter(e=>e.type==='uplink.lag').map(e=>e.behind),[true,false]);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'uplink.mark',at:'SECRET'})),false);
 assert.equal(f.client.readyState,1);
 assert.deepEqual(f.audit.filter(e=>e.type==='call.uplink-lag').map(e=>e.phase),['behind','caught-up']);
 f.client.close();
 assert(await until(()=>f.audit.some(e=>e.type==='call.uplink-lag'&&e.phase==='summary')));
 const summary=f.audit.find(e=>e.type==='call.uplink-lag'&&e.phase==='summary');
 assert.equal(summary.marks,5);assert.equal(summary.episodes,1);assert.ok(summary.maxLagMs>=2000);
});

test('a background result after a speaker switch is shown without speaking to the new person',async t=>{
 let native;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,value)=>{native=value;},close(){},audio(){}};
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}),'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'old-task',name:'delegate_to_v',arguments:JSON.stringify({question:'完成原人物的任务'})}]});await delay(5);
 const started=f.audit.find(e=>e.type==='backend.started');assert(started);
 await native.prepare('现在只和十二聊天。','child',[]);
 f.completeBackend('原人物任务已完成，结果已核对。');
 for(let i=0;i<100&&!f.client.sent.some(e=>e.type==='backend.result');i++)await delay(10);
 assert(f.client.sent.some(e=>e.type==='backend.result'&&e.text.includes('任务已完成')));
 assert.equal(f.peers[1].sent.filter(e=>e.type==='speech_text_buffer.commit').length,0);
 assert.equal(f.client.readyState,1);assert.equal(f.invocations.some(x=>x.method==='chat.abort'),false);
});

// Call 373fa048 (2026-10-20 13:53–13:56): the requester asked for a picture, a
// second voice briefly opened a stream, the requester spoke again, and the
// finished result was only put on screen because the native session had been
// rebuilt twice in between.
async function returnedAudience(t,routingExtra={}){
 let native;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,value)=>{native=value;},close(){},audio(){},assistant(){},...routingExtra(()=>native)};
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}),'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 await native.prepare('现在和天懿聊天。','speaker:local1',[]);
 const requester=f.peers.at(-1),emit=v=>requester.emit('message',Buffer.from(JSON.stringify(v)),false);
 emit({type:'response.function_call_arguments.done',items:[{call_id:'picture-task',name:'delegate_to_v',arguments:JSON.stringify({question:'用 V 的形象做一张夜班模式小图'})}]});
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='backend.started');i++)await delay(5);
 assert(f.audit.some(e=>e.type==='backend.started'));
 await native.prepare('现在和另一位说话人聊天。','speaker:local0',[]);
 await native.prepare('现在和天懿聊天。','speaker:local1',[]);
 const back=f.peers.at(-1);assert.notEqual(back,requester);
 f.completeBackend('夜班模式小图已经做好了。');
 for(let i=0;i<200&&!f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='picture-task');i++)await delay(5);
 for(let i=0;i<50&&!back.sent.some(e=>e.type==='speech_text_buffer.commit');i++)await delay(5);
 return {f,back};
}

test('a background result is spoken when the requester is the audience again after another voice',async t=>{
 const {back}=await returnedAudience(t,()=>({}));
 const spoken=back.sent.filter(e=>e.type==='speech_text_buffer.commit');
 assert.equal(spoken.length,1);assert.match(spoken[0].text,/小图已经做好/);
 // The new native session also learns what was asked and what came back.
 const history=back.sent.find(e=>e.type==='conversation.item.create'&&JSON.stringify(e.items).includes('夜班模式小图'));
 assert(history);assert.match(JSON.stringify(history.items),/已经做好/);
});

test('in speaker routing a background result is spoken through the host gate',async t=>{
 const said=[];
 const {f,back}=await returnedAudience(t,native=>({hostSpeech:async(_id,text)=>{said.push(text);native().clarify(text);return true;}}));
 assert.equal(said.length,1);assert.match(said[0],/小图已经做好/);
 assert.equal(back.sent.filter(e=>e.type==='speech_text_buffer.commit').length,1);
 // The caption is published when its audio starts, not ahead of it.
 assert.equal(f.client.sent.some(e=>e.type==='transcript'&&e.source==='V-backend'),false);
});

// Call 6683ae19 (2026-10-20 21:39): the father asked for a company summary,
// the child then asked V to talk only to her, the task finished during that,
// and the result was never said, not even when the father came back.
const family=[{id:'speaker:local1',label:'Speaker A'},{id:'speaker:local0',label:'Speaker B'}];
const persona=(speakerId,mode='auto',targetId)=>speakerProfile({speakerId,participants:family,addresseeIds:[speakerId],mode,targetId});
async function heldForFather(t){
 let native;const said=[];
 const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,value)=>{native=value;},close(){},audio(){},assistant(){},hostSpeech:async(_id,text)=>{said.push(text);native.clarify(text);return true;}};
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}),'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 const father=persona('speaker:local1'),child=persona('speaker:local0','exclusive','speaker:local0');
 await native.prepare(father.instructions,father.key,[]);
 const asked=f.peers.at(-1);asked.emit('message',Buffer.from(JSON.stringify({type:'response.function_call_arguments.done',items:[{call_id:'company-summary',name:'delegate_to_v',arguments:JSON.stringify({question:'总结公司运转情况'})}]})),false);
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='backend.started');i++)await delay(5);
 await native.prepare(child.instructions,child.key,[]);const childBridge=f.peers.at(-1);
 f.completeBackend('公司运转正常，夜班交付了六个项目。');
 for(let i=0;i<200&&!f.audit.some(e=>e.type==='backend.result-held');i++)await delay(5);
 return {f,said,native,childBridge,back:async()=>{const p=persona('speaker:local1','exclusive','speaker:local0');await native.prepare(p.instructions,p.key,[]);return f.peers.at(-1);}};
}

test('a result finished while V talks to someone else is held, not spoken to them',async t=>{
 const {f,said,childBridge}=await heldForFather(t);
 assert(f.audit.some(e=>e.type==='backend.result-held'&&e.callId==='company-summary'));
 for(let i=0;i<100&&!said.length;i++)await delay(10);
 // The child hears only that a result exists, never the father's content.
 assert.equal(said.length,1);assert.doesNotMatch(said[0],/六个项目/);
 assert.equal(JSON.stringify(childBridge.sent).includes('六个项目'),false);
});

test('the held result reaches the requester as soon as their persona exists and is spoken if unanswered',async t=>{
 const {f,said,back}=await heldForFather(t);
 for(let i=0;i<100&&!said.length;i++)await delay(10);
 const father=await back();
 // Learned before the father's words reach the model, so it does not look it up again.
 assert(father.sent.some(e=>e.type==='conversation.item.create'&&JSON.stringify(e.items).includes('六个项目')));
 for(let i=0;i<100&&said.length<2;i++)await delay(10);
 assert.match(said[1],/六个项目/);
 assert(f.audit.some(e=>e.type==='backend.result-spoken-late'));
});

test('a held result the requester was already answered from is not repeated',async t=>{
 const {f,said,back}=await heldForFather(t);
 for(let i=0;i<100&&!said.length;i++)await delay(10);
 const father=await back();
 father.emit('message',Buffer.from(JSON.stringify({type:'response.output_text.done',text:'公司运转正常，夜班交付了六个项目。'})),false);
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='backend.result-answered');i++)await delay(10);
 assert(f.audit.some(e=>e.type==='backend.result-answered'));assert.equal(said.length,1);
});

test('a held result is still spoken when the requester came back about something else',async t=>{
 const {f,said,back}=await heldForFather(t);
 for(let i=0;i<100&&!said.length;i++)await delay(10);
 const father=await back();
 father.emit('message',Buffer.from(JSON.stringify({type:'response.output_text.done',text:'五加六等于十一，还有别的想算的吗？'})),false);
 for(let i=0;i<100&&said.length<2;i++)await delay(10);
 assert.match(said[1]??'',/六个项目/);assert.equal(f.audit.some(e=>e.type==='backend.result-answered'),false);
});

test('asking about a task that already finished returns its result instead of nothing running',async t=>{
 const {f,back}=await heldForFather(t);
 const father=await back();
 father.emit('message',Buffer.from(JSON.stringify({type:'response.function_call_arguments.done',items:[{call_id:'progress',name:'openclaw_agent_control',arguments:JSON.stringify({mode:'status',text:'怎么查那么久'})}]})),false);
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='progress');i++)await delay(5);
 const delivered=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='progress');
 assert.equal(delivered.result.status,'completed');assert.match(delivered.result.result,/六个项目/);assert.match(delivered.result.instruction,/不要重新查询/);
});

for (const model of ['grok', 'seeduplex']) test(`${model} session initializes with the shared capability policy and real backend adapter`, async t => {
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:{status:'ok'},model);
 t.after(()=>f.service.dispose());
 const setup=f.upstream.sent.find(e=>e.type==='session.update'||e.type==='session.create');
 assert(setup, 'provider session must actually be initialized');
 const serialized=JSON.stringify(setup);
 assert(serialized.includes(JSON.stringify(VOICE_CAPABILITY_POLICY).slice(1,-1)));
 assert.equal(serialized.split('V_CAPABILITY_POLICY_V1').length,2);
 assert(serialized.includes('delegate_to_v'));
 assert(serialized.includes('只读工具的限制只约束该工具'));
});

test('SeedDuplex upstream recovery keeps the browser and owned backend alive, then permits end_call',async t=>{
 let cancelled=false;
 const f=await fixture(async(args,method)=>{
   if(method==='chat.send')return {runId:args.idempotencyKey,status:'started'};
   if(method==='chat.abort'){cancelled=true;return {ok:true};}
   await delay(10);return {status:cancelled?'error':'running',aborted:cancelled};
 },'seeduplex');
 t.after(()=>f.service.dispose());
 const native=(socket,id,name,args={})=>socket.emit('message',Buffer.from(JSON.stringify({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]})),false);
 native(f.upstream,'delegated','delegate_to_v',{question:'整理报告，用户已授权发送'});await delay(5);
 const started=f.audit.find(e=>e.type==='backend.started');assert(started);
 f.upstream.close();await delay(350);
 assert.equal(f.peers.length,2);assert.equal(f.client.readyState,1);assert(!f.client.sent.some(e=>e.type==='error'));
 assert(f.client.sent.some(e=>e.type==='provider.recovered'));
 const next=f.peers[1];assert.equal(next.sent[0].session.id,'fixture-dialog');
 native(next,'delegated','delegate_to_v',{question:'整理报告，用户已授权发送'});await delay(5);
 assert.equal(f.audit.filter(e=>e.type==='backend.started').length,1);
 assert.equal(cancelled,false);
 f.completeBackend('报告已整理并发送。');await delay(250);
 assert.equal(f.audit.filter(e=>e.type==='tool.delivered'&&e.callId==='delegated').length,1);
 assert.equal(f.client.sent.filter(e=>e.type==='transcript'&&e.source==='V-backend').length,1);
 assert.equal(next.sent.filter(e=>e.type==='speech_text_buffer.commit').length,1);
 native(next,'ending','end_call');await delay(5);
 const pcm=Buffer.alloc(8);pcm.writeFloatLE(.1,0);pcm.writeFloatLE(.2,4);
 next.emit('message',Buffer.from(JSON.stringify({type:'response.output_audio.started',response_id:'bye',tts_type:'default'})),false);
 next.emit('message',Buffer.from(JSON.stringify({type:'response.output_audio.delta',response_id:'bye',delta:pcm.toString('base64')})),false);
 next.emit('message',Buffer.from(JSON.stringify({type:'response.output_audio.done',response_id:'bye'})),false);
 assert(f.client.sent.some(e=>e.type==='end.after-playback'));
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:'ending'})),false);await delay(5);
 assert.equal(f.client.readyState,3);assert.equal(f.audit.filter(e=>e.type==='call.closed').length,1);
});
test('SeedRealtime shows the same personal greeting once on its first audio frame',async t=>{
 const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});t.after(()=>f.service.dispose());
 for(let i=0;i<2;i++)f.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);
 const commits=f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit');
 assert.deepEqual(commits.map(e=>e.text),['天懿，你好，我是 V，在呢。']);
 assert(!f.client.sent.some(e=>e.type==='transcript'));
 f.event({type:'response.created',question_id:'hello'});
 for(let i=0;i<2;i++)f.event({type:'response.output_audio.delta',question_id:'hello',delta:Buffer.alloc(480).toString('base64')});
 assert.deepEqual(f.client.sent.filter(e=>e.type==='transcript').map(e=>[e.role,e.text,e.source]),[['assistant',commits[0].text,'greeting']]);
});
test('Seeduplex audible greeting reaches the browser transcript and audit exactly once',async t=>{
 const f=await fixture(undefined,'seeduplex');t.after(()=>f.service.dispose());
 await delay(0);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);
 assert.equal(f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').length,1);
 assert.equal(f.client.sent.filter(e=>e.type==='transcript').length,0);
 f.event({type:'response.output_audio.started',response_id:'hello',tts_type:'chat_tts_text'});
 const pcm=Buffer.alloc(8);pcm.writeFloatLE(.1,0);pcm.writeFloatLE(.2,4);
 f.event({type:'response.output_audio.delta',response_id:'hello',delta:pcm.toString('base64')});
 f.event({type:'response.output_audio.delta',response_id:'hello',delta:pcm.toString('base64')});
 const text=f.client.sent.filter(e=>e.type==='transcript');
 assert.equal(text.length,1);assert.equal(text[0].text,'天懿，你好，我是 V，在呢。');
 assert.equal(text[0].role,'assistant');assert.equal(text[0].final,true);assert.equal(text[0].source,'greeting');
 assert.equal(f.client.sent.filter(e=>e.type==='audio').length,2);
 assert.equal(f.audit.filter(e=>e.type==='transcript'&&e.source==='greeting').length,1);
});

test('native direct call executes real Gateway tool, retains personal session and never delegates to a model',async()=>{
 const f=await fixture();f.call('memory_search',{query:'家庭'});await delay(5);
 assert.equal(f.invocations[0].name,'memory_search');assert.equal(f.invocations[0].sessionKey,'agent:makaron:explicit:personal-fixture');
 assert.equal(f.audit.filter(x=>x.type==='tool.delivered').length,1);
 assert.equal(f.upstream.sent.filter(x=>x.item?.type==='function_call_output').length,1);await f.service.dispose();
});
test('ordinary steering preserves pending work; explicit cancellation retires its late facts',async()=>{
 let finish;const f=await fixture(()=>new Promise(resolve=>finish=resolve));f.call('web_search',{query:'天气'});await delay(2);
 await f.service.steer(f.reservation.voiceSessionId,{mode:'append',text:'我再补充一下'});
 assert.equal(f.audit.filter(x=>x.type==='tool.delivered').length,0);
 await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消刚才的任务'});
 finish({ok:true,output:{privateOldFact:'不得续传'}});await delay(5);
 const delivered=f.audit.find(x=>x.type==='tool.delivered');assert.equal(delivered.result.cancelled,true);assert.equal(JSON.stringify(delivered).includes('privateOldFact'),false);await f.service.dispose();
});
test('end requires native semantic tool, actual farewell audio and matching drained acknowledgement',async()=>{
 const f=await fixture();f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'讨论挂断功能'})),false);await delay(2);
 assert.equal(f.client.sent.some(x=>x.type==='end.accepted'),false);
 f.call('end_call',{});await delay(5);assert.equal(f.client.sent.some(x=>x.type==='end.after-playback'),false);
 f.event({type:'response.created',response:{id:'farewell'}});
 f.event({type:'response.output_audio.delta',response_id:'farewell',delta:Buffer.alloc(960).toString('base64')});f.event({type:'response.done',response:{id:'farewell',status:'completed'}});
 assert.equal(f.client.sent.some(x=>x.type==='end.after-playback'),true);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:'foreign'})),false);assert.equal(f.client.readyState,1);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:'call-1'})),false);await delay(5);assert.equal(f.client.readyState,3);await f.service.dispose();
});
test('cancel kills and polls only process IDs actually created by this call',async()=>{
 const f=await fixture(async args=>args.name==='exec'?{ok:true,output:{details:{status:'running',sessionId:'owned-1'}}}:{ok:true,output:{details:{status:'completed'}}});
 f.call('exec',{command:'sleep 30'});await delay(5);
 await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消'});
 assert.deepEqual(f.invocations.filter(x=>x.name==='process').map(x=>x.args),[{action:'kill',sessionId:'owned-1'},{action:'poll',sessionId:'owned-1',timeout:2000}]);
 f.call('process',{action:'poll',sessionId:'foreign'},'foreign');await delay(5);
 assert.equal(f.invocations.some(x=>x.args.sessionId==='foreign'),false);await f.service.dispose();
});
test('hybrid tool keeps one backend run alive during chat; progress and final wait for actual playback idle',async()=>{
 // (A typed message is the caller's turn: progress keeps its quiet after it, as after spoken words.)
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}),'grok',{narration:{firstMs:0,factGapMs:0,quietAfterUserMs:120}});
 f.call('delegate_to_v',{question:'比较多种方案，完成所有步骤'});await delay(5);
 const started=f.audit.find(x=>x.type==='backend.started');assert(started);
 const backend=e=>{if(e.payload?.state==='final')f.completeBackend(e.payload.message.content[0].text);else if(e.payload?.stream==='item')f.progressBackend(e.payload.data.progressText);};
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
 backend({event:'agent',payload:{stream:'tool',data:{phase:'result',name:'memory_search'}}});
 backend({event:'agent',payload:{stream:'item',data:{kind:'preamble',phase:'end',progressText:'第一步查到了实际记录，正在核对网页。'}}});
 await delay(250);assert.equal(f.upstream.sent.some(x=>x.item?.type==='force_message'),false);
 await f.service.steer(f.reservation.voiceSessionId,{mode:'append',text:'顺便和我聊聊天'});
 assert.equal(f.invocations.filter(x=>x.question?.includes('完整目标')).length,1);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
 await delay(250);assert.equal(f.upstream.sent.some(x=>x.item?.type==='force_message'),false,'nothing is said right after the caller\'s typed turn');
 await delay(1100);
 const progress=f.upstream.sent.find(x=>x.item?.type==='force_message');assert.equal(progress.item.content[0].text,'第一步查到了实际记录，正在核对网页。');assert.equal(progress.item.interruptible,true);
 backend({payload:{state:'final',message:{content:[{type:'text',text:'所有步骤完成，结论如下'}]}}});await delay(5);
 assert.equal(f.upstream.sent.filter(x=>x.item?.type==='force_message').length,1);
 f.event({type:'response.done',response:{id:'progress-speech',status:'completed'}});await delay(250);
 assert.equal(f.upstream.sent.filter(x=>x.item?.type==='force_message').at(-1).item.content[0].text,'所有步骤完成，结论如下');
 assert.equal(f.client.sent.filter(x=>x.type==='tool.result').length,1);await f.service.dispose();
});
test('hybrid explicit cancellation aborts only its own backend run and never feeds late final',async()=>{
 let cancelled=false;const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:method==='chat.abort'?(cancelled=true,{ok:true}):cancelled?{status:'error',aborted:true}:new Promise(()=>{}));
 f.call('delegate_to_v',{question:'做一个较长任务'});await delay(5);const started=f.audit.find(x=>x.type==='backend.started');
 await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消这个任务'});
 f.service.handleEvent({event:'chat',payload:{runId:started.runId,state:'final',message:{text:'不要播报的旧结果'}}});await delay(5);
 const result=f.audit.find(x=>x.type==='tool.delivered');assert.equal(result.result.cancelled,true);assert(!JSON.stringify(result).includes('不要播报'));
 assert(f.invocations.some(x=>x.taskId==='sdk-fixture-task'));assert(!f.client.sent.some(x=>x.type==='backend.result'));await f.service.dispose();
});

test('unconfirmed process termination retains call ownership and prevents redial until cleanup retry',async()=>{
 let terminal=false;const f=await fixture(async args=>args.name==='exec'?{ok:true,output:{details:{status:'running',sessionId:'owned-retry'}}}:{ok:true,output:{details:{status:terminal?'killed':'running'}}});
 f.call('exec',{command:'sleep 60'});await delay(5);
 const cancelled=await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消'});assert.equal(cancelled.ok,false);
 await assert.rejects(f.service.close(f.reservation.voiceSessionId),/退出尚未确认/);
 await assert.rejects(f.service.reserve({model:'grok',sessionKey:'personal'}),/正在确认退出/);
 terminal=true;await delay(5);await f.service.close(f.reservation.voiceSessionId);
 assert.equal(f.audit.filter(x=>x.type==='call.closed').length,1);await f.service.dispose();
});

test('backend cancellation uses its SDK task owner; never sends backend IDs to Gateway process',async()=>{
 let cancelled=false,started;
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:method==='vlab.workers.voice.cancelProcesses'?(cancelled=true,{runId:args.runId,sessionKey:args.sessionKey,confirmed:true,pendingExecs:0,processes:[{sessionId:'worker-owned',result:{details:{status:'failed',exitSignal:'SIGTERM'}}}]}):method==='chat.abort'?(cancelled=true,{ok:true}):cancelled?{status:'error',aborted:true}:new Promise(()=>{}));
 f.call('delegate_to_v',{question:'后台执行长命令'});await delay(5);started=f.audit.find(x=>x.type==='backend.started');
 f.service.handleEvent({event:'agent',payload:{runId:started.runId,sessionKey:started.sessionKey,stream:'tool',data:{phase:'result',name:'exec',toolCallId:'exec',result:{details:{status:'running',sessionId:'worker-owned'}}}}});
 const answer=await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消后台'});assert(answer.cancelled);assert(!f.invocations.some(x=>x.name==='process'));assert(f.audit.some(x=>x.type==='backend.cancel-observed'));assert(f.invocations.some(x=>x.taskId==='sdk-fixture-task'));await f.service.dispose();
});

test('invalid or concurrent delegation returns native error without falsely acknowledging a new backend job',async()=>{
 let cancelled=false;const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:method==='chat.abort'?(cancelled=true,{ok:true}):cancelled?{status:'error',aborted:true}:new Promise(()=>{}));
 f.call('delegate_to_v',{},'invalid');await delay(5);assert(JSON.parse(f.upstream.sent.find(x=>x.item?.call_id==='invalid').item.output).error);
 f.call('delegate_to_v',{question:'完整任务'},'first');await delay(5);f.call('delegate_to_v',{question:'另一个任务'},'second');await delay(5);
 assert.equal(f.audit.filter(x=>x.type==='backend.start-requested').length,1);const second=JSON.parse(f.upstream.sent.find(x=>x.item?.call_id==='second').item.output);assert(second.error);assert(!second.accepted);await f.service.dispose();
});

test('backend registry miss retains cancellation responsibility and explicit V routing is instructed',async()=>{
 let found=false;const f=await fixture(async args=>args.name==='exec'?{ok:true,output:{details:{status:'running',sessionId:'worker-owned'}}}:{ok:true,output:found?{details:{status:'killed'}}:{details:{status:'failed'},content:[{type:'text',text:'No session found for worker-owned'}]}});
 f.upstream.emit('open');await delay(2);
 const session=f.upstream.sent.find(x=>x.type==='session.update').session;
 assert.match(session.instructions,/后台处理.*必须调用 delegate_to_v/);
 assert.doesNotMatch(session.instructions,/可直接执行的原生工具目录|openclaw_tool/);
 assert(session.instructions.indexOf('任务分工：')<session.instructions.indexOf('最近个人对话上下文'));
 assert.equal(session.instructions.split('任务分工：').length,2);
 assert.match(session.instructions,/exec\/process 只是执行工具/);
 assert.match(session.tools.find(t=>t.name==='delegate_to_v').description,/后端语言模型/);
 assert.match(session.tools.find(t=>t.name==='exec').description,/不调用后端语言模型/);
 f.call('exec',{command:'sleep 60'});await delay(5);
 f.call('process',{action:'poll',sessionId:'worker-owned'},'lookup');await delay(5);
 const result=await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消'});assert.equal(result.cancelled,false);
 await assert.rejects(f.service.close(f.reservation.voiceSessionId),/退出尚未确认/);
 await assert.rejects(f.service.reserve({model:'grok',sessionKey:'personal'}),/正在确认退出/);
 found=true;await f.service.close(f.reservation.voiceSessionId);await f.service.dispose();
});
test('native call exposes only coarse task activity to the avatar, not tool arguments',async()=>{
 const f=await fixture();
 f.call('web_search',{query:'private-query-for-avatar-test'},'visual-web');await delay(5);
 const visible=f.client.sent.find(e=>e.type==='tool.call'&&e.callId==='visual-web');
 assert.equal(visible.activity,'web');
 assert.equal(JSON.stringify(f.client.sent).includes('private-query-for-avatar-test'),false);
 assert.equal(f.invocations[0].args.query,'private-query-for-avatar-test');
 await f.service.dispose();
});

test('relay audio gets call-owned monotonically increasing sequence and a real response end boundary',async()=>{
 const f=await fixture();const delta=Buffer.alloc(960).toString('base64');for(let i=0;i<2;i++)f.event({type:'response.output_audio.delta',delta});f.event({type:'response.done',response:{id:'speech',status:'completed'}});
 assert.deepEqual(f.client.sent.filter(e=>e.type==='audio').map(e=>e.sequence),[1,2]);assert.equal(f.client.sent.filter(e=>e.type==='audio.done').length,1);await f.service.dispose();
});

test('device search leaves the pending function untouched and sequences actual answer audio',async()=>{
 const f=await fixture(undefined,'seeduplex',{surface:'speaker'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'memory-first',name:'memory_search',arguments:JSON.stringify({query:'十二'})}]});await delay(10);
 const pcm=f.client.sent.filter(e=>e.type==='audio');assert.equal(pcm.length,0,'no fixed device preamble');
 assert.equal(f.audit.filter(e=>e.type==='tool.delivered').length,1);assert(f.upstream.sent.some(e=>e.items?.[0]?.call_id==='memory-first'));assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'));
 // Only actual provider reply PCM can satisfy first-query answer evidence.
 const floats=Buffer.alloc(8);floats.writeFloatLE(.25);floats.writeFloatLE(-.25,4);f.event({type:'response.output_audio.started',response_id:'answer',tts_type:'default'});f.event({type:'response.output_audio.delta',response_id:'answer',delta:floats.toString('base64')});
 assert.equal(f.client.sent.filter(e=>e.type==='audio').at(-1).sequence,1);assert.equal(f.client.sent.filter(e=>e.type==='audio').at(-1).source,undefined);await f.service.dispose();
});

test('owned long backend result publishes full document and speaks brief notice with exactly one backend run',async()=>{
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}));
 f.call('delegate_to_v',{question:'比较多种方案'});await delay(5);const started=f.audit.find(x=>x.type==='backend.started'),text='## 完整结果\n'+'原始事实与限制。'.repeat(100);
 const event={event:'chat',payload:{runId:started.runId,sessionKey:started.sessionKey,state:'final',message:{content:[{type:'text',text}]}}};f.completeBackend(text);f.service.handleEvent(event);await delay(250);
 const docs=f.client.sent.filter(x=>x.type==='backend.result');assert.equal(docs.length,1);assert.equal(docs[0].text,text);assert.equal(docs[0].callId,'call-1');assert.equal(docs[0].voiceSessionId,f.reservation.voiceSessionId);
 const speech=f.upstream.sent.filter(x=>x.item?.type==='force_message');assert.equal(speech.length,1);assert(speech[0].item.content[0].text.includes('屏幕'));assert(speech[0].item.content[0].text.includes('原始事实'));assert(speech[0].item.content[0].text.length<200);
 assert.equal(f.invocations.filter(x=>x.question?.includes('完整目标')).length,1);await f.service.dispose();
});

test('direct tools emit actual activity; contextual picture decisions belong only to the shared H5 path',async()=>{
 let expressionDone;
 const f=await fixture(undefined,'grok',{avatarEvaluate:()=>new Promise(resolve=>{expressionDone=resolve;})});
 f.call('memory_search',{query:'private query'});await delay(10);
 assert.equal(f.invocations[0].name,'memory_search');
 assert.equal(f.audit.filter(x=>x.type==='tool.delivered').length,1);
 assert.equal(expressionDone,undefined);
 assert.equal(f.client.sent.filter(x=>x.type==='avatar.expression').length,0);
 assert.equal(f.upstream.sent.filter(x=>x.item?.type==='function_call_output').length,1);
 await f.service.dispose();
});

for (const model of ['grok','seeduplex']) test(`${model} public transcript callback reaches private text persistence with exact reservation identity`,async t=>{
 const {mkdtemp,readFile,readdir,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {createVoiceTranscriptLog}=await import('./transcript-log.mjs');
 const directory=await mkdtemp(join(tmpdir(),'voice-protocol-text-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const log=createVoiceTranscriptLog({directory});
 const f=await fixture(undefined,model,{audit:log.audit});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'用户真实回调文本'});
 f.event(model==='grok'?{type:'response.output_audio_transcript.delta',delta:'回答片段'}:{type:'response.output_text.delta',delta:'回答片段'});
 f.event(model==='grok'?{type:'response.output_audio_transcript.done',transcript:'完整回答'}:{type:'response.output_text.done',text:'完整回答'});
 await f.service.dispose();assert.equal((await log.close()).failed,0);
 const rows=(await Promise.all((await readdir(directory)).map(async file=>(await readFile(join(directory,file),'utf8')).trim().split('\n').map(JSON.parse)))).flat();
 assert.deepEqual(rows.filter(r=>r.type==='transcript').map(r=>[r.role,r.text,r.final]),[['user','用户真实回调文本',true],['assistant','回答片段',false],['assistant','完整回答',true]]);
 assert(rows.every(r=>r.voiceSessionId===f.reservation.voiceSessionId&&r.provider===model&&r.sessionKey==='agent:makaron:explicit:personal-fixture'));
 assert.equal(rows.at(-1).type,'call.closed');
 assert(!JSON.stringify(rows).includes('fixture-key'));assert(!JSON.stringify(rows).includes(f.reservation.relayTicket));
});


test('short image and video completions publish one UI result and one spoken caption',async()=>{
 for (const url of ['https://cdn.test/car.webp','https://cdn.test/car.mp4']) {
  const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}));
  f.call('delegate_to_v',{question:'生成赛车媒体'});await delay(5);const started=f.audit.find(x=>x.type==='backend.started');
  const text=`小赛车在积木赛道上。\n[赛车](${url})`;
  f.completeBackend(text);await delay(250);
  assert.equal(f.client.sent.filter(x=>x.type==='backend.result').length,1);
  assert.equal(f.client.sent.find(x=>x.type==='backend.result').text,text);
  const speech=f.upstream.sent.filter(x=>x.item?.type==='force_message');assert.equal(speech.length,1);assert(!speech[0].item.content[0].text.includes('https:'));assert(speech[0].item.content[0].text.includes('小赛车'));
  await f.service.dispose();
 }
});
test('busy delegation is explicitly not started and cannot silently queue another media job',async()=>{
 let cancelled=false;const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:method==='chat.abort'?(cancelled=true,{ok:true}):cancelled?{status:'error',aborted:true}:new Promise(()=>{}));
 f.call('delegate_to_v',{question:'调研'},'first');await delay(5);
 f.call('delegate_to_v',{question:'作图'},'second');await delay(5);
 const result=f.audit.find(x=>x.type==='tool.delivered'&&x.callId==='second').result;
 assert(result.error.includes('新任务未启动'));assert(result.error.includes('未加入队列'));
 assert.equal(f.audit.filter(x=>x.type==='backend.started').length,1);await f.service.dispose();
});

for(const model of ['grok','seeduplex'])test(`${model} calendar and other Feishu reads execute locally, with no Gateway exec`,async t=>{
 const reads=[];const f=await fixture(async()=>{throw Error('no Gateway tools expected');},model,{calendar:async(args,id,signal)=>{reads.push({args,id,signal});return {details:{status:'completed',exitCode:0,source:'voice-local-lark'},content:[{type:'text',text:'{"ok":true,"data":{"events":[]}}'}]};},larkRead:async(args,id,signal)=>{reads.push({args,id,signal});return {content:[{type:'text',text:'{"ok":true}'}]};}});t.after(()=>f.service.dispose());
 if(model==='seeduplex')f.event({type:'response.function_call_arguments.done',items:[{call_id:'calendar',name:'feishu_calendar',arguments:'{}'}]});else f.call('feishu_calendar',{},'calendar');await delay(10);
 if(model==='seeduplex')f.event({type:'response.function_call_arguments.done',items:[{call_id:'contact',name:'lark_read',arguments:JSON.stringify({argv:['contact','+search-user','--query','同事']})}]});else f.call('lark_read',{argv:['contact','+search-user','--query','同事']},'contact');await delay(10);
 assert.equal(reads.length,2);assert(reads.every(r=>r.signal instanceof AbortSignal));assert.equal(f.invocations.length,0);assert.equal(f.audit.filter(e=>e.type==='tool.local-result').length,2);assert.equal(f.audit.filter(e=>e.type==='tool.delivered').length,2);
});
test('local Feishu tools are offered only when this service has them configured',async t=>{
 const declared=f=>f.upstream.sent.find(e=>e.type==='session.update').session.tools.map(t=>t.name);
 const bare=await fixture();t.after(()=>bare.service.dispose());
 assert(!declared(bare).includes('feishu_calendar'));assert(!declared(bare).includes('lark_read'));assert(declared(bare).includes('delegate_to_v'));
 const local=await fixture(undefined,'grok',{calendar:async()=>({}),larkRead:async()=>({})});t.after(()=>local.service.dispose());
 assert(declared(local).includes('feishu_calendar'));assert(declared(local).includes('lark_read'));
});
test('local read survives ordinary interruption; hangup aborts and waits for real child cleanup',async()=>{
 let signal,cleanupDone=false;const f=await fixture(undefined,'grok',{calendar:(args,id,s)=>{signal=s;return new Promise((resolve,reject)=>s.addEventListener('abort',()=>setTimeout(()=>{cleanupDone=true;reject(Object.assign(Error('cancelled'),{name:'AbortError'}));},30),{once:true}));}});
 f.call('feishu_calendar',{},'local');await delay(5);
 f.event({type:'input_audio_buffer.speech_started'});assert.equal(signal.aborted,false);
 await f.service.steer(f.reservation.voiceSessionId,{mode:'append',text:'顺便问一下'});assert.equal(signal.aborted,false);
 const close=f.service.close(f.reservation.voiceSessionId);assert.equal(cleanupDone,false);assert.equal(f.service.backgroundTaskCount(),1,'release waits for disconnected-call cleanup');await close;assert.equal(f.service.backgroundTaskCount(),0);assert.equal(signal.aborted,true);assert.equal(cleanupDone,true);assert.equal(f.audit.filter(e=>e.type==='call.closed').length,1);assert.equal(f.invocations.length,0);await f.service.dispose();
});

test('show_content publishes exact Markdown locally and confirms actual UI receipt',async()=>{
 const f=await fixture();const markdown='# 完整资料\n\n![图](https://cdn.test/a.webp)\n\n真实结果';
 f.call('show_content',{markdown});await delay(30);
 const doc=f.client.sent.find(x=>x.type==='backend.result');assert.equal(doc.text,markdown);
 assert.equal(f.audit.find(x=>x.type==='tool.delivered').result.shown,true);
 assert(!f.invocations.some(x=>x.name==='show_content'));
 assert.equal(f.service.presentation(f.reservation.voiceSessionId).documents[0].text,markdown);
 assert.equal(f.service.contentShown('foreign-owner',doc.callId),false);
 await f.service.dispose();
});
test('missing UI receipt is submitted, not a false display success; a snapshot recovers the document',async()=>{
 const f=await fixture(undefined,'grok',{autoContentAck:false});f.call('show_content',{markdown:'# 真实报告\n结果未确认上屏'});await delay(30);
 const result=f.audit.find(x=>x.type==='tool.delivered').result;assert.equal(result.published,true);assert.equal(result.shown,false);
 const snap=f.service.presentation(f.reservation.voiceSessionId);assert.equal(snap.documents.length,1);
 assert.equal(f.service.presentation(f.reservation.voiceSessionId,snap.revision).documents.length,0);
 assert.equal(f.service.contentShown(f.reservation.voiceSessionId,'unknown-report'),false);await f.service.dispose();
});

test('displaying existing content does not pretend to query new sources',async()=>{
 const f=await fixture(undefined,'seeduplex');f.event({type:'response.function_call_arguments.done',items:[{call_id:'show-first',name:'show_content',arguments:JSON.stringify({markdown:'# 已有结果\n甲方案7元'})}]});await delay(30);
 assert(f.client.sent.some(x=>x.type==='backend.result'));assert.equal(f.audit.find(x=>x.type==='tool.delivered').result.shown,true);
 assert(!f.client.sent.some(x=>x.source==='cached-native-tool-start'));assert(!f.audit.some(x=>x.type==='transcript'&&x.source==='tool-start'));await f.service.dispose();
});

test('ordinary hangup detaches its real backend, redial is possible, late final only goes to Feishu',async()=>{
 let cancelled=false;const sends=[];
 const f=await fixture(async(args,method)=>{
  if(method==='chat.send')return {runId:args.idempotencyKey,status:'started'};
  if(method==='send'){sends.push(args);return {messageId:'om-'+sends.length};}
  if(method==='chat.abort'){cancelled=true;return {ok:true};}
  return cancelled?{status:'error',aborted:true}:new Promise(()=>{});
 });
 f.call('delegate_to_v',{question:'处理一个任务'});await delay(10);const started=f.audit.find(e=>e.type==='backend.started');
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'我挂电话了，之后把进展都发在群里面'});
 // Fixture uses a non-Feishu session; the task must still survive without sending anywhere.
 await f.service.close(f.reservation.voiceSessionId);assert.equal(cancelled,false);assert.equal(f.client.readyState,3);
 const next=await f.service.reserve({model:'grok',sessionKey:'agent:makaron:explicit:personal-fixture'});assert(next.voiceSessionId!==f.reservation.voiceSessionId);
 f.completeBackend('真实任务完成');await delay(10);
 assert.equal(cancelled,false);assert.equal(sends.length,0);assert(!f.client.sent.some(e=>e.type==='backend.result'));await f.service.dispose();
});

test('backend cancellation uses its Worker registry; never sends backend IDs to Gateway process',async()=>{
 let cancelled=false,started;
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:method==='vlab.workers.voice.cancelProcesses'?(cancelled=true,{runId:args.runId,sessionKey:args.sessionKey,confirmed:true,pendingExecs:0,processes:[{sessionId:'worker-owned',result:{details:{status:'failed',exitSignal:'SIGTERM'}}}]}):method==='chat.abort'?(cancelled=true,{ok:true}):cancelled?{status:'error',aborted:true}:new Promise(()=>{}));
 f.call('delegate_to_v',{question:'后台执行长命令'});await delay(5);started=f.audit.find(x=>x.type==='backend.started');
 f.service.handleEvent({event:'agent',payload:{runId:started.runId,sessionKey:started.sessionKey,stream:'tool',data:{phase:'result',name:'exec',toolCallId:'exec',result:{details:{status:'running',sessionId:'worker-owned'}}}}});
 const answer=await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消后台'});assert(answer.cancelled);assert(!f.invocations.some(x=>x.name==='process'));assert(f.audit.some(x=>x.type==='backend.cancel-observed'));await f.service.dispose();
});

test('candidate delivery experiment is Grok-only and propagates catalog to real session config',async t=>{
 const options={grokSpeed:1.06,grokExpressiveTags:true};
 const grok=await fixture(undefined,'grok',options);t.after(()=>grok.service.dispose());
 assert.equal(grok.service.models().find(m=>m.id==='grok').speed,1.06);
 assert.equal(grok.upstream.sent[0].session.audio.output.speed,1.06);assert(grok.upstream.sent[0].session.instructions.includes('[chuckle]'));
 const seed=await fixture(undefined,'seeduplex',options);t.after(()=>seed.service.dispose());
 assert.equal(seed.upstream.sent[0].session.audio.output.speed,0);assert(!seed.upstream.sent[0].session.instructions.includes('Grok speech delivery experiment'));
});

test('SeedDuplex steers and appends to the exact existing backend without a second delegation',async t=>{
 const controls=[],starts=[];
 const f=await fixture(async(args,method)=>{
  if(method==='chat.send'){starts.push(args);return {runId:args.idempotencyKey,status:'started'};}
  if(method==='voice.product.task.control'){controls.push(args);return {taskId:args.taskId,ok:true,queued:true};}
  await delay(10);return {status:'running'};
 },'seeduplex');t.after(()=>f.service.dispose());
 const native=(id,name,args)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
 native('original','delegate_to_v',{question:'整理一份原始报告'});
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='backend.started');i++)await delay(5);
 const started=f.audit.find(e=>e.type==='backend.started');assert(started);
 native('correction','openclaw_agent_control',{mode:'steer',text:'只保留新版要求'});
 native('addition','openclaw_agent_control',{mode:'followup',text:'最后追加一个总结'});
 for(let i=0;i<100&&controls.length<2;i++)await delay(5);
 assert.equal(controls.length,2);assert.equal(f.invocations.filter(x=>x.question?.includes('完整目标')).length,1);
 assert(controls.every(e=>e.taskId===started.ack.taskId));
 assert.deepEqual(controls.map(e=>e.mode),['steer','followup']);
 const receipt=await f.service.steer(f.reservation.voiceSessionId,{mode:'steer',text:'文字输入也改原任务'});
 assert.equal(receipt.queued,true);assert.equal(receipt.applied,false);assert.equal(f.invocations.filter(x=>x.question?.includes('完整目标')).length,1);
 f.completeBackend('新版要求和总结已完成。');
 await delay(250);assert(f.audit.some(e=>e.type==='backend.completed'&&e.runId===started.runId));
});


test('speaker routing failure closes the call without falling back to raw native audio',async t=>{
 let present=true,routed=0;
 const routing={reserve:()=>({policy:'speaker'}),has:()=>present,bind:async()=>{},close:()=>{present=false;},audio:()=>{routed++;}};
 const f=await fixture(undefined,'grok',{speakerRouting:routing});t.after(()=>f.service.dispose());
 const before=f.upstream.sent.filter(e=>e.type==='input_audio_buffer.append').length;
 f.client.emit('message',Buffer.alloc(960),true);assert.equal(routed,1);
 present=false;f.client.emit('message',Buffer.alloc(960),true);await delay(5);
 assert.equal(f.upstream.sent.filter(e=>e.type==='input_audio_buffer.append').length,before);
 assert(f.client.sent.some(e=>e.type==='error'&&e.message.includes('识别已中断')));
 assert.equal(f.client.readyState,3);
});
test('a fatal speaker channel error promptly closes the browser transport without cancelling admitted background work',async t=>{
 let listener,cancelled=false;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,_native,emit)=>{listener=emit;},close(){},audio(){}};
 const f=await fixture(async(args,method)=>{if(method==='chat.send')return {runId:args.idempotencyKey,status:'started'};if(method==='chat.abort'){cancelled=true;return {ok:true};}await delay(10);return {status:cancelled?'error':'running',aborted:cancelled};},'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'ongoing',name:'delegate_to_v',arguments:JSON.stringify({question:'整理原任务'})}]});for(let i=0;i<100&&!f.audit.some(e=>e.type==='backend.started');i++)await delay(5);assert(f.audit.some(e=>e.type==='backend.started'));
 listener({type:'error',reason:'asr-disconnected',message:'识人语音通道暂时断开，请重新拨号。'});for(let i=0;i<100&&f.client.readyState!==3;i++)await delay(5);assert.equal(f.client.readyState,3);assert.equal(cancelled,false);assert.equal(f.service.backgroundTaskCount(),1);
});
test('speaker farewell requires actual audio, completed response and matching playback drain',async t=>{
 let native;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,value)=>{native=value;},close(){},audio(){}};
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 native.end({turnId:'sp1'});const id='speaker-end-sp1';assert(f.client.sent.some(e=>e.type==='end.accepted'&&e.callId===id));assert(f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text.includes('拜拜')));
 const drained=()=>f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:id})),false);
 drained();assert.equal(f.client.readyState,1);f.event({type:'response.output_audio.delta',delta:Buffer.alloc(960).toString('base64')});drained();assert.equal(f.client.readyState,1);
 f.event({type:'response.done',response:{id:'bye',status:'completed'}});assert(f.client.sent.some(e=>e.type==='end.after-playback'));drained();await delay(5);assert.equal(f.client.readyState,3);assert(f.audit.some(e=>e.type==='speaker.end-played'));
});
test('new speech revokes a speaker farewell so stale playback acknowledgements cannot close the call',async t=>{
 let native;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,value)=>{native=value;},close(){},audio(){}};
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());native.end({turnId:'sp1'});native.cancelEnd();f.event({type:'response.output_audio.delta',delta:Buffer.alloc(960).toString('base64')});f.event({type:'response.done',response:{id:'bye',status:'completed'}});f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:'speaker-end-sp1'})),false);await delay(5);assert.equal(f.client.readyState,1);assert(f.client.sent.some(e=>e.type==='end.cancelled'));
});

test('host-owned speaker ending removes native end_call advertising while other direct modes retain it',async t=>{
 const routing={reserve:()=>({policy:'streaming'}),has:()=>true,controlsEnding:()=>true,bind:async()=>{},close(){},audio(){}};const controlled=await fixture(undefined,'seeduplex',{speakerRouting:routing});t.after(()=>controlled.service.dispose());assert.equal(controlled.client.sent.find(e=>e.type==='ready').tools.includes('end_call'),false);assert.match(JSON.stringify(controlled.upstream.sent),/通话控制由主机负责/);
 const original=await fixture(undefined,'seeduplex');t.after(()=>original.service.dispose());assert(original.client.sent.find(e=>e.type==='ready').tools.includes('end_call'));
});
for(const model of ['grok','seeduplex']) test(`${model} delegates the actual finalized caller turn, independently of paraphrase and later chat`,async t=>{
 const f=await fixture(undefined,model);t.after(()=>f.service.dispose());
 const original='独立编号乙：新建子任务，等十秒重新查时间，不能沿用之前的结果。';
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:original});
 if(model==='seeduplex')f.event({type:'response.function_call_arguments.done',items:[{call_id:'fresh',name:'delegate_to_v',arguments:JSON.stringify({question:'查询时间'})}]});
 else f.call('delegate_to_v',{question:'查询时间'},'fresh');
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'你继续做，我随便聊两句'});
 await delay(10);
 const prompt=f.invocations.find(x=>x.question)?.question;assert(prompt);
 assert(prompt.includes(JSON.stringify(original)));
 assert(!prompt.includes('你继续做，我随便聊两句'));
 assert(prompt.includes(f.reservation.voiceSessionId));
 assert(prompt.includes('不能复述旧任务的完成报告'));
 f.completeBackend('本次子任务已返回新查询的实际结果');await delay(250);
});

// call-handoff.mjs: a model with the callHandoff trait hands the backend the call's own words and is told what happens to
// the task after the call; a model without the trait (Grok) is unchanged, word for word.
for(const handoff of [true,false])test(`a delegated task ${handoff?'carries the call\'s own words and the after-call facts':'is unchanged for a model without callHandoff'}`,async t=>{
 const replyTarget={channel:'feishu',agentId:'makaron',sessionKey:'agent:makaron:feishu:group:oc_handoff',accountId:'lab',to:'oc_handoff'};
 const f=await fixture(async(args,method)=>method==='send'?{messageId:'om_fixture'}:{ok:true},'seeduplex',{replyTarget,sessionKey:replyTarget.sessionKey,sessionBound:true,
   traitsFor:model=>({...currentTraits(model),callHandoff:handoff})});
 t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'编号丁：预算不超过三千块，只要靠窗的座位。'});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'好，帮我订下周二去成都的票。'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'trip',name:'delegate_to_v',arguments:JSON.stringify({question:'订下周二去成都的票'})}]});
 for(let n=0;n<100&&!f.invocations.some(x=>x.question);n++)await delay(2);
 const prompt=f.invocations.find(x=>x.question).question;
 assert.equal(prompt.includes('编号丁：预算不超过三千块'),handoff,'the earlier condition reaches the backend only through the excerpt');
 assert.equal(prompt.includes('这通电话到现在的经过'),handoff);
 assert.equal(prompt.includes('也可能已经挂断'),handoff);
 assert.equal(prompt.includes('用户正在电话那头等'),!handoff);
 const ack=f.upstream.sent.map(e=>JSON.stringify(e)).find(x=>x.includes('accepted')&&x.includes('working'));
 assert(ack);assert.equal(ack.includes('挂断电话也不会停'),handoff);assert.equal(ack.includes('这个飞书群'),handoff);
 f.completeBackend('已订好');await delay(250);
});

test('typed supplement becomes the original turn for a new delegation',async t=>{
 const f=await fixture();t.after(()=>f.service.dispose());
 await f.service.steer(f.reservation.voiceSessionId,{mode:'append',text:'独立编号丙，创建新任务'});
 f.call('delegate_to_v',{question:'创建任务'});await delay(10);
 assert(f.invocations.find(x=>x.question)?.question.includes(JSON.stringify('独立编号丙，创建新任务')));
 f.completeBackend('完成');await delay(250);
});

test('Seed hangup retains release ownership until the actual final delivery receipt arrives',async t=>{
 let finalSend,finalStarted=false;
 const receipt=new Promise(resolve=>finalSend=resolve);
 const f=await fixture(async(args,method)=>{
   if(method==='send'){
     if(args.message==='原后台最终结果'){finalStarted=true;return receipt;}
     return {messageId:'accepted-message'};
   }
   return {ok:true};
 },'seeduplex',{sessionKey:'agent:makaron:feishu:group:oc_test'});
 t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',text:'做好后把结果发到群里'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'job',name:'delegate_to_v',arguments:JSON.stringify({question:'原任务'})}]});
 for(let n=0;n<100&&!f.audit.some(e=>e.type==='backend.started');n++)await delay(2);
 assert.equal(f.service.backgroundTaskCount(),1);await f.service.close(f.reservation.voiceSessionId);
 assert.equal(f.service.backgroundTaskCount(),1);f.completeBackend('原后台最终结果');
 for(let n=0;n<100&&!finalStarted;n++)await delay(2);
 assert(finalStarted);assert.equal(f.service.backgroundTaskCount(),1,'An unconfirmed send is still pending work');
 finalSend({messageId:'actual-final-message'});
 for(let n=0;n<100&&f.service.backgroundTaskCount();n++)await delay(2);
 assert.equal(f.service.backgroundTaskCount(),0);assert(f.audit.some(e=>e.type==='task.delivery-confirmed'&&e.kind==='final'));
});

test('speaker delegation freezes admitted ASR, ignoring earlier speculative native transcription',async t=>{
 let admitted;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,_native,listener)=>{admitted=listener;},close(){},audio(){}};
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'未准入的旧句'});
 admitted({type:'speaker.admitted',turn:{text:'通过准入的完整后台目标'}});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'原生ASR滞后的旧声音'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'admitted-job',name:'delegate_to_v',arguments:JSON.stringify({question:'简短转述'})}]});await delay(10);
 const question=f.invocations.find(x=>x.question)?.question;assert(question?.includes('通过准入的完整后台目标'));assert(!question.includes('原生ASR滞后的旧声音'));
 f.completeBackend('完成');await delay(30);
});

test('a slow native lookup gets a cached progress line, never upstream TTS, and a failed one is marked failed',async t=>{
 const {TOOL_PROGRESS_LINES}=await import('./tool-start-audio.mjs');
 const PROGRESS=TOOL_PROGRESS_LINES.map((text,i)=>({text,pcm:Buffer.alloc(240,i+1),source:'cached-native-tool-progress',sha256:'fixture-'+i}));
 let finish;
 const f=await fixture((args)=>args.name==='web_search'?{ok:false,error:{code:'unavailable',message:'搜索不可用'}}:new Promise(resolve=>{finish=resolve;}),'seeduplex',{toolProgressClips:PROGRESS,surface:'speaker'});
 t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId,native=(callId,name,args)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:callId,name,arguments:JSON.stringify(args)}]});
 assert.equal(f.service.progressNotice(id,0),false,'nothing is running');
 native('mem','memory_search',{query:'项目'});
 for(let i=0;i<100&&!finish;i++)await delay(2);
 assert.equal(f.service.progressNotice(id,1),true);
 const audio=f.client.sent.filter(e=>e.type==='audio'&&e.source==='cached-native-tool-progress');
 assert.equal(audio.length,1);assert.deepEqual(Buffer.from(audio[0].audio,'base64'),PROGRESS[1].pcm);
 assert(f.client.sent.some(e=>e.type==='transcript'&&e.source==='tool-progress'&&e.text===PROGRESS[1].text));
 assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'),'the pending native function keeps its turn');
 finish({ok:true,output:{answer:'V Voice'}});
 for(let i=0;i<100&&!f.client.sent.some(e=>e.type==='tool.result'&&e.callId==='mem');i++)await delay(2);
 assert.equal(f.client.sent.find(e=>e.type==='tool.result'&&e.callId==='mem').failed,undefined);
 assert.equal(f.service.progressNotice(id,0),false,'nothing left to wait for');
 native('web','web_search',{query:'NBA'});
 for(let i=0;i<100&&!f.client.sent.some(e=>e.type==='tool.result'&&e.callId==='web');i++)await delay(2);
 assert.equal(f.client.sent.find(e=>e.type==='tool.result'&&e.callId==='web').failed,true);
});

test('streaming pickup asks the Speaker host to open a greeting gate before native SayHello',async t=>{
 let host,requests=0;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,lazyNative:()=>false,bind:async(_id,native)=>{host=native;},greet:async()=>{requests++;host.greet();},close(){},audio(){}};
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 f.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);f.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);
 assert.equal(requests,1);assert.equal(f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').length,1);
});

const FAST_NARRATION={firstMs:0,settleMs:20,stageGapMs:60,factGapMs:0,idleMs:300,idleMax:2,quietAfterUserMs:0,startMs:30,correctionDelayMs:10};
const until=async(predicate,ms=3000)=>{for(const end=Date.now()+ms;Date.now()<end;await delay(5))if(predicate())return true;return false;};
const toolEvent=(f,runId,phase,name,toolCallId,args)=>f.service.handleEvent({event:'session.tool',payload:{runId,stream:'tool',sessionKey:'agent:makaron:explicit:personal-fixture',data:{phase,name,toolCallId,...(args?{args}:{})}}});
test('a long background task narrates its real stages on an idle phone line, then its result still arrives',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:FAST_NARRATION});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查资料并整理成简短报告'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 toolEvent(f,'another-session-run','start','memory_search','foreign');
 toolEvent(f,'sdk-fixture-run','start','web_search','search-1',{query:'勇士 新赛季 前十场 赛程'});
 assert(await until(()=>spoken().includes('我在查勇士 新赛季 前十场 赛程。')),'what is being looked up is announced');
 toolEvent(f,'sdk-fixture-run','result','web_search','search-1');toolEvent(f,'sdk-fixture-run','start','web_fetch','fetch-1',{url:'https://www.nba.com/warriors/schedule?x=1'});
 assert(await until(()=>spoken().includes('我在看 nba.com 上的内容。')),'a new subject is announced after the gap; only the site, not the path');
 assert(await until(()=>spoken().includes('还在弄，有新进展我就说。')),'a long silence gets a plain line');
 assert.equal(spoken().some(x=>/\d+\s*(?:秒|分钟)|后台/u.test(x)),false,'never a duration, never a second party');
 assert.equal(spoken().some(x=>x.includes('查记忆')),false,'another run never speaks on this call');
 assert.deepEqual([...new Set(f.audit.filter(e=>e.type==='backend.progress-spoken').map(e=>e.kind))],['stage','idle']);
 const before=spoken().length;f.completeBackend('报告整理好了，一共三条结论。');
 assert(await until(()=>spoken().slice(before).some(x=>x.includes('三条结论'))),'the result follows the narration');
 assert(f.audit.some(e=>e.type==='backend.stages-observed'&&e.steps===2));
});
test('task narration never injects speech while a native lookup is still pending',async t=>{
 const f=await fixture(()=>new Promise(()=>{}),'seeduplex',{narration:FAST_NARRATION});t.after(()=>f.service.dispose());
 const native=(id,name,args)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
 native('task','delegate_to_v',{question:'做一个长任务'});assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 native('lookup','memory_search',{query:'正在等的原生查询'});assert(await until(()=>f.audit.some(e=>e.type==='tool.invoke'&&e.name==='memory_search')));
 toolEvent(f,'sdk-fixture-run','start','web_search','search-1');await delay(700);
 assert.equal(f.upstream.sent.some(x=>x.type==='speech_text_buffer.commit'&&x.text.startsWith('我')),false);
 assert.equal(f.audit.some(e=>e.type==='backend.progress-spoken'),false);
});
test('under multi-speaker routing task narration passes the output gate as host speech',async t=>{
 const hosted=[];
 const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async()=>{},close(){},audio(){},pending:()=>false,hostSpeech:async(_id,text,options)=>{hosted.push({text,options});return true;}};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{speakerRouting:routing,narration:FAST_NARRATION});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查资料'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 toolEvent(f,'sdk-fixture-run','start','memory_search','memory-1');
 assert(await until(()=>hosted.length>0));
 assert.deepEqual(hosted[0],{text:'我翻翻记忆里的记录。',options:{source:'task-progress'}});
 assert.equal(f.upstream.sent.some(x=>x.type==='speech_text_buffer.commit'&&x.text.startsWith('我翻翻')),false,'not past the gate');
});
test('a sub-agent spawned by the task is the same task: its stages are narrated, a stranger session is not',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:FAST_NARRATION});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'调研一下'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 toolEvent(f,'sdk-fixture-run','start','sessions_spawn','spawn-1');
 f.service.handleEvent({event:'session.tool',payload:{runId:'sdk-fixture-run',stream:'tool',data:{phase:'result',name:'sessions_spawn',toolCallId:'spawn-1',result:{details:{status:'accepted',childSessionKey:'agent:makaron:subagent:child-1',runId:'child-run-1'}}}}});
 assert(f.audit.some(e=>e.type==='backend.child-run'&&e.childRunId==='child-run-1'));
 f.service.handleEvent({event:'session.tool',payload:{runId:'unrelated-run',sessionKey:'agent:makaron:subagent:someone-else',stream:'tool',data:{phase:'start',name:'memory_search',toolCallId:'m-x'}}});
 f.service.handleEvent({event:'session.tool',payload:{runId:'child-run-1',sessionKey:'agent:makaron:subagent:child-1',stream:'tool',data:{phase:'start',name:'web_fetch',toolCallId:'w-1'}}});
 assert(await until(()=>spoken().includes('我在看网页。')),'the child stage is announced');
 f.service.handleEvent({event:'session.tool',payload:{runId:'child-run-2',sessionKey:'agent:makaron:subagent:child-1',stream:'tool',data:{phase:'start',name:'pdf',toolCallId:'p-1'}}});
 assert(await until(()=>spoken().includes('我在读 PDF 文档。')),'a later run of the same child session counts too');
 assert.equal(spoken().some(x=>x.includes('查记忆')),false);
});
test('quick tool calls with long model thinking between them are still narrated (as on V, 2026-10-20)',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:FAST_NARRATION});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查官方售价'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 const quick=(name,id,args)=>{toolEvent(f,'sdk-fixture-run','start',name,id,args);toolEvent(f,'sdk-fixture-run','result',name,id);};
 quick('exec','e1',{command:'curl -s https://example.com'});await delay(200);
 assert.equal(spoken().some(x=>x.includes('命令')),false,'a shell command tells the caller nothing');
 quick('web_fetch','w1',{url:'https://www.nba.com/schedule'});
 assert(await until(()=>spoken().includes('我在看 nba.com 上的内容。')),'a step that already returned is still what V is doing');
 quick('exec','e2',{command:'python3 parse.py'});quick('web_search','s1',{query:'勇士 直播 平台'});
 assert(await until(()=>spoken().includes('我在查勇士 直播 平台。')),'the latest describable step');
});
test('phone lookups have no cached speech, even with a legacy notice setting',async t=>{
 const f=await fixture(async()=>({ok:true,output:{answer:'查到了'}}),'seeduplex',{toolStartNotice:'model'});t.after(()=>f.service.dispose());
 const create=f.upstream.sent.find(x=>x.type==='session.create'||x.type==='session.update');
 assert.match(JSON.stringify(create),/不套用固定开始或等待话术/);assert.doesNotMatch(JSON.stringify(create),/用你自己的话自然地说一句很短的话/);assert.doesNotMatch(JSON.stringify(create),/系统会用你的声音说明正在做什么/);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'look',name:'memory_search',arguments:JSON.stringify({query:'StackChan'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));
 assert.equal(f.client.sent.some(e=>e.type==='audio'&&e.source==='cached-native-tool-start'),false);
 assert.equal(f.client.sent.some(e=>e.type==='transcript'&&e.source==='tool-start'),false);
 assert.equal(f.service.progressNotice(f.reservation.voiceSessionId,0),false,'no cached waiting line either');
});
test('household devices share phone search behavior without cached start notices',async t=>{
 const f=await fixture(async()=>({ok:true,output:{answer:'查到了'}}),'seeduplex',{surface:'speaker'});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'look',name:'memory_search',arguments:JSON.stringify({query:'StackChan'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));assert(!f.client.sent.some(e=>e.type==='transcript'&&e.source==='tool-start'));
});
test("the backend's own preamble is said before its first tool returns, and only once",async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:FAST_NARRATION});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查勇士赛程'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 const preamble=(runId,text)=>f.service.handleEvent({event:'agent',payload:{runId,stream:'item',data:{kind:'preamble',phase:'end',progressText:text}}});
 preamble('stranger-run','别人的进展');preamble('sdk-fixture-run','先去 NBA 官网拿勇士前十场赛程。');
 assert(await until(()=>spoken().includes('先去 NBA 官网拿勇士前十场赛程。')));
 f.progressBackend('先去 NBA 官网拿勇士前十场赛程。');preamble('sdk-fixture-run','先去 NBA 官网拿勇士前十场赛程。');preamble('sdk-fixture-run','见 https://nba.com/x');await delay(300);
 assert.equal(spoken().filter(x=>x.includes('NBA 官网')).length,1,'the same line from both sources is said once');
 assert.equal(spoken().some(x=>x.includes('别人')||x.includes('https')),false);
 assert(f.audit.some(e=>e.type==='backend.progress-spoken'&&e.kind==='fact'));
});
test("while the backend speaks in its own lines, no fixed step phrase cuts in between them",async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,idleMs:60000}});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'规划杭州两天行程'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 f.progressBackend('我先看看下周杭州两天的天气。');
 assert(await until(()=>spoken().includes('我先看看下周杭州两天的天气。')));
 toolEvent(f,'sdk-fixture-run','start','web_search','s1',{query:'杭州 下周 天气'});await delay(300);
 assert.equal(spoken().some(x=>x.startsWith('我在查')),false,'the step phrase stays quiet while the backend talks');
 f.progressBackend('周六晴、周日有小雨，我接着看西湖边的酒店。');
 assert(await until(()=>spoken().includes('周六晴、周日有小雨，我接着看西湖边的酒店。')),'its next line is said');
});
test('"做到哪了" on a running task is answered at once from its own lines, not by the Gateway',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'规划杭州两天行程'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 f.progressBackend('周六晴、周日有小雨，我接着看西湖边的酒店。');
 toolEvent(f,'sdk-fixture-run','start','web_search','s1',{query:'西湖 酒店 对比'});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.stage')));await delay(50);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'where',name:'openclaw_agent_control',arguments:JSON.stringify({mode:'status',text:'做到哪了'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='where')));
 const {result}=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='where');
 assert.deepEqual(result.recent,['周六晴、周日有小雨，我接着看西湖边的酒店。']);
 assert.equal(result.currentStep,'我在查西湖 酒店 对比');assert.equal(result.status,'running');
 assert.match(result.instruction,/用你自己的话/);assert.doesNotMatch(JSON.stringify(result),/runningFor|stepsDone/);
 assert.equal(f.invocations.some(a=>a?.mode==='status'),false,'no Gateway control round trip');
 assert(f.audit.some(e=>e.type==='backend.status-answered'&&e.lines===1&&e.step===true));
});
test('a request the model met with silence is handed on by the host, in the caller\'s words, and only once',async t=>{
 const judged=[];
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000},taskPromise:async input=>{judged.push(input);return {handOn:true,probability:0.9,ms:5};},taskPromiseTiming:{silentMs:50,settleMs:50}});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'把每一代的上市时间找出来，后台来查'});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')),'the host handed it on');
 assert.deepEqual(judged.map(({request,said})=>({request,said})),[{request:'把每一代的上市时间找出来，后台来查',said:''}]);
 assert.match(judged[0].dialogue,/来电者：把每一代的上市时间找出来/);
 assert.match(JSON.stringify(f.invocations),/把每一代的上市时间找出来，后台来查/);
 await delay(200);assert.deepEqual(spoken(),[],'no fixed line: without a reply writer nothing is said, the page shows the task');
 assert(f.audit.some(e=>e.type==='task.promise-started'&&e.silent===true));
 // The model calls the same thing a moment later: it is the task already running.
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'late',name:'delegate_to_v',arguments:JSON.stringify({question:'查上市时间'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='task.promise-adopted'&&e.callId==='late')));
 await delay(100);
 assert.equal(f.audit.filter(e=>e.type==='backend.started').length,1,'never a second task');
});
test('a goodbye the model answers without end_call is ended by the host with a farewell (call 67f6f929)',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000},taskPromise:async()=>({handOn:false,probability:0.05,farewell:true,farewellProbability:0.93,ms:5}),taskPromiseTiming:{silentMs:50,settleMs:50}});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'好，那先这样，回头聊。'});
 assert(await until(()=>f.audit.some(e=>e.type==='call.ending'&&e.stage==='host-farewell')),'the host ends the call');
 assert(f.client.sent.some(e=>e.type==='end.accepted'));
 assert.equal(f.audit.filter(e=>e.type==='backend.started').length,0,'nothing handed on');
});
test('a first host hand-on whose result goes to the group has its line told what happens after the call (call 70fdf5bb)',async t=>{
 const written=[];const replyTarget={channel:'feishu',agentId:'makaron',sessionKey:'agent:makaron:feishu:group:oc_after',accountId:'lab',to:'oc_after'};
 const f=await fixture(async()=>({ok:true,output:{}}),'seedrealtime',{apiKeys:{seedrealtime:'test'},replyTarget,sessionKey:replyTarget.sessionKey,sessionBound:true,narration:{...FAST_NARRATION,firstMs:60000},taskPromise:async()=>({handOn:true,probability:0.9,ms:5}),taskPromiseTiming:{silentMs:50,settleMs:50},taskReply:async input=>{written.push(input);return '';}});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'帮我查一下那个项目现在做到哪了'});
 assert(await until(()=>written.length===1),'the line is written');
 assert.match(written[0].after,/挂断电话也不会停/u);assert.match(written[0].after,/这个飞书群/u);
});
test('a follow-on hand-on (V answered from a lookup, judged not enough) also tells the caller V is on it and that it takes a while (call eb6f1e4b)',async t=>{
 const written=[];const replyTarget={channel:'feishu',agentId:'makaron',sessionKey:'agent:makaron:feishu:group:oc_after',accountId:'lab',to:'oc_after'};
 const f=await fixture(async()=>({ok:true,output:{results:[{snippet:'旧记录'}]}}),'seedrealtime',{apiKeys:{seedrealtime:'test'},replyTarget,sessionKey:replyTarget.sessionKey,sessionBound:true,narration:{...FAST_NARRATION,firstMs:60000},taskPromise:async()=>({handOn:true,probability:0.9,ms:5}),taskPromiseTiming:{silentMs:50,settleMs:50},taskReply:async input=>{written.push(input);return '';}});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'编号丙这个项目是什么'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'m',name:'memory_search',arguments:JSON.stringify({query:'编号丙'})}]});
 assert(await until(()=>written.length===1),'the line is written');
 assert(f.audit.some(e=>e.type==='task.promise-started'&&e.followOn===true));
 assert.match(written[0].after,/这就动手去做/u);assert.match(written[0].after,/一两分钟以上/u);
});
test('"开始做" is handed on with the turns that said what to do (call 99c5ff68)',async t=>{
 const verdicts={'按冬天重新排一下佛罗伦萨':false,'开始做。':true};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000},taskPromise:async input=>({handOn:verdicts[input.request],probability:0.9,ms:5}),taskPromiseTiming:{silentMs:50,settleMs:50}});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'按冬天重新排一下佛罗伦萨'});
 assert(await until(()=>f.audit.some(e=>e.type==='task.promise-judged'&&e.handOn===false)));
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'开始做。'});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 const sent=JSON.stringify(f.invocations);
 assert.match(sent,/完整目标：按冬天重新排一下佛罗伦萨[^"]*开始做。/,'the task is the caller\'s last turns, the latest last');
});
test('a status question while a finished result waits is answered "done", and a wordless open turn does not hold it',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'盘点新天地咖啡店'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 // The recognizer opens a caller turn and keeps it open with no words.
 f.event({type:'conversation.item.input_audio_transcription.started',item_id:'open'});
 f.completeBackend('新天地步行十分钟内有八家，先去 % Arabica。');
 assert(await until(()=>f.audit.some(e=>e.type==='backend.completed')));await delay(100);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'how',name:'openclaw_agent_control',arguments:JSON.stringify({mode:'status',text:'做的怎么样'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='how')));
 const {result}=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='how');
 assert.equal(result.status,'completed');assert.match(result.instruction,/不要说没派下去/);
 assert.equal(f.invocations.some(a=>a?.mode==='status'),false,'no "no run" from the Gateway');
 assert(f.audit.some(e=>e.type==='backend.status-answered'&&e.finished===true));
 assert.equal(spoken().some(x=>x.includes('Arabica')),false,'held while the turn may be speech');
 assert(await until(()=>spoken().some(x=>x.includes('Arabica')),12000),'told once the open turn has had no words for a while');
 assert(f.audit.some(e=>e.type==='backend.result-over-room'));
});
test('a turn the model answered with a tool other than a quick lookup is never judged',async t=>{
 const judged=[];
 const f=await fixture(async()=>({ok:true,output:{answer:'好了'}}),'seeduplex',{taskPromise:async input=>{judged.push(input);return {handOn:true};},taskPromiseTiming:{silentMs:50,settleMs:50}});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'把结果放到屏幕上'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'w',name:'show_content',arguments:JSON.stringify({markdown:'结果'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='w')));await delay(300);
 assert.deepEqual(judged,[]);assert.equal(f.audit.some(e=>e.type==='backend.started'),false);
});
test('an answer from quick lookups judged not enough is handed on, going on from what V said (call b7846d39)',async t=>{
 const judged=[];
 const written=[];const f=await fixture(async()=>({ok:true,output:{results:[{snippet:'旧记录'}]}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000},taskPromise:async input=>{judged.push(input);return {handOn:true,probability:0.9,ms:5};},taskPromiseTiming:{silentMs:50,settleMs:50},taskReply:async input=>{written.push(input);return '（写出的一句）';}});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'这几周那个项目出了多少条'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'m',name:'memory_search',arguments:JSON.stringify({query:'项目 出片'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')),'handed on after the lookup');
 assert.deepEqual(judged[0].looked,['memory_search']);
 assert.match(JSON.stringify(f.invocations),/哪些要更正/,'the backend goes on from V\'s own answer');
 assert(await until(()=>spoken().includes('（写出的一句）')),'the line written from the call is said in V\'s voice');
 assert.equal(written[0].request,'这几周那个项目出了多少条');
 assert(f.audit.some(e=>e.type==='task.promise-started'&&e.followOn===true));
});
test('after a result, a follow-up V answered past what the result says is handed on from V\'s words (eval 12-08 15:40)',async t=>{
 const judged=[];
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000},taskPromise:async input=>{judged.push(input);return {handOn:input.request.includes('上线'),probability:0.9,ms:5};},taskPromiseTiming:{silentMs:50,settleMs:50},taskReply:async({said})=>said?'（接着写出的一句）':''});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'这周合进去了什么'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 f.completeBackend('这周合进去三个改动：首页改版、导出修复、报表提速。还开着一个重试改动，测试没过。');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.name==='delegate_to_v')),'the result came back');
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'首页改版上线了没有'});
 f.event({type:'response.created',response_id:'r-up'});
 f.event({type:'response.output_text.done',response_id:'r-up',text:'已经上线了。'});
 assert(await until(()=>f.audit.filter(e=>e.type==='backend.started').length===2),'handed on at once');
 await delay(200);
 assert.equal(spoken().includes('（接着写出的一句）'),false,'V\'s short reply is not said into its reply still open');
 f.event({type:'response.done',response_id:'r-up'});
 assert.match(judged.at(-1).known,/首页改版/,'the judge knew what the result said');
 assert.match(JSON.stringify(f.invocations),/V 刚才说的是：「已经上线了。」/,'the backend goes on from what V said');
 assert(await until(()=>spoken().includes('（接着写出的一句）')));
 assert(f.audit.some(e=>e.type==='task.promise-started'&&e.followOn===true));
});
test('narration never cuts in between an admitted question and V answering it (joint candidate 2026-10-20)',async t=>{
 const hosted=[];let awaiting=false;
 const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async()=>{},close(){},audio(){},pending:()=>false,awaitingResponse:()=>awaiting,hostSpeech:async(_id,text)=>{hosted.push(text);return true;}};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{speakerRouting:routing,narration:FAST_NARRATION});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查资料'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 awaiting=true;   // a second person's question was let through; the model has not spoken yet
 f.progressBackend('记忆里有这台机器，现在去查官方售价。');toolEvent(f,'sdk-fixture-run','start','web_search','s1',{query:'StackChan 价格'});
 await delay(500);assert.deepEqual(hosted,[],'no host speech while the admitted question waits for its answer');
 awaiting=false;
 assert(await until(()=>hosted.includes('记忆里有这台机器，现在去查官方售价。')),'said once V has answered');
});
test("the backend's own line also waits until the caller has been quiet a while",async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,quietAfterUserMs:400}});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查资料'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'顺便问一句'});f.progressBackend('第一条发现。');
 await delay(250);assert.equal(spoken().includes('第一条发现。'),false);
 assert(await until(()=>spoken().includes('第一条发现。')));
});

test('verified speech control stops the native generation while leaving its admitted backend task running',async t=>{
 let control,closed=false,frames=0;
 const f=await fixture(undefined,'seeduplex',{nativeInterrupt:callbacks=>{control=callbacks;return {connect:async()=>{},append:()=>frames++,close(){closed=true;}};}});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'admitted-task',name:'delegate_to_v',arguments:JSON.stringify({question:'安全的候选任务'})}]});
 for(let i=0;i<100&&f.service.backgroundTaskCount()!==1;i++)await delay(5);
 assert.equal(f.service.backgroundTaskCount(),1);
 f.event({type:'response.output_audio.started',response_id:'speaking-old',tts_type:'default'});
 f.client.emit('message',Buffer.alloc(960),true);assert.equal(frames,1);assert(f.upstream.sent.some(e=>e.type==='input_audio_buffer.append'),'main audio remains continuous');
 assert(control.isSpeaking());control.onInterrupt();
 assert(f.upstream.sent.some(e=>e.type==='response.cancel'));assert(f.client.sent.some(e=>e.type==='audio.clear'));
 assert.equal(f.service.backgroundTaskCount(),1);assert(!f.invocations.some(x=>x?.action==='kill'));
 await f.service.close(f.reservation.voiceSessionId);assert(closed);
});

test('provider-owned playback never starts the auxiliary keyword ASR and keeps native microphone input continuous',async t=>{
 let controls=0;
 const f=await fixture(undefined,'seeduplex',{nativePlaybackPolicy:'provider',nativeInterrupt:()=>{controls++;throw Error('Auxiliary ASR must remain off');}});t.after(()=>f.service.dispose());
 assert.equal(f.reservation.nativePlaybackPolicy,'provider');assert.equal(controls,0);
 f.client.emit('message',Buffer.alloc(960),true);await delay(25);
 assert(f.upstream.sent.some(e=>e.type==='input_audio_buffer.append'));
 assert.equal(f.client.readyState,1);assert.equal(f.invocations.length,0);
});

test('assisted native playback reuses one existing control stream and does not gate native audio',async t=>{
 let controls=0,frames=0,closed=0;
 const f=await fixture(undefined,'seeduplex',{nativePlaybackPolicy:'assisted',nativeInterrupt:()=>{controls++;return {async connect(){},append(){frames++;},close(){closed++;}};}});
 assert.equal(controls,1);assert.equal(f.reservation.nativePlaybackPolicy,'assisted');
 f.client.emit('message',Buffer.alloc(960),true);assert.equal(frames,1);assert(f.upstream.sent.some(e=>e.type==='input_audio_buffer.append'));
 await f.service.close(f.reservation.voiceSessionId);assert.equal(closed,1);await f.service.dispose();
});

test('model and speech-control handshakes overlap but both must finish before ready',async t=>{
 let modelRelease,controlRelease;const stages=[];
 const pending=fixture(undefined,'seeduplex',{nativePlaybackPolicy:'assisted',audit:e=>{if(e.type==='call.connection-stage')stages.push(e);},
  providerSetup:complete=>{modelRelease=complete;},
  nativeInterrupt:()=>({connect:()=>new Promise(resolve=>{controlRelease=resolve;}),append(){},close(){}})});
 assert(await until(()=>modelRelease&&controlRelease),'Both independent handshakes start before either finishes');
 assert(!stages.some(e=>e.stage==='provider-ready'));
 modelRelease();assert(await until(()=>stages.some(e=>e.stage==='model-ready')));
 assert(!stages.some(e=>e.stage==='provider-ready'),'A connected model alone is not a connected call');
 controlRelease();const f=await pending;t.after(()=>f.service.dispose());
 assert(stages.some(e=>e.stage==='speech-control-ready'));
 assert(stages.some(e=>e.stage==='provider-ready'));
 assert(stages.every(e=>Number.isSafeInteger(e.elapsedMs)&&e.elapsedMs>=0));
});

test('a failed parallel speech-control handshake closes the unfinished model without announcing ready',async t=>{
 let controlClosed=false;
 const f=await fixture(undefined,'seeduplex',{nativePlaybackPolicy:'assisted',expectConnectionFailure:true,
  providerSetup:()=>{},nativeInterrupt:()=>({async connect(){throw Error('fixture speech control unavailable');},append(){},close(){controlClosed=true;}})});
 t.after(()=>f.service.dispose());assert.equal(controlClosed,true);
 assert(!f.client.sent.some(e=>e.type==='ready'));
 assert(await until(()=>f.peers.every(peer=>peer.readyState===3)),'Existing provider graceful-close completes even when setup fails');
});

const nativeEnd=async(f,id='native-end')=>{
 f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name:'end_call',arguments:'{}'}]});
 assert(await until(()=>f.client.sent.some(e=>e.type==='end.accepted'&&e.callId===id)));
};
const nativeFarewellAudio=(f,id='native-farewell')=>{
 f.event({type:'response.output_audio.started',response_id:id,tts_type:'chat_tts_text'});
 f.event({type:'response.output_audio.delta',response_id:id,delta:Buffer.from(new Float32Array(240).fill(.2).buffer).toString('base64')});
 f.event({type:'response.output_audio.done',response_id:id});
};
const fallbackCommits=f=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit'&&e.text==='好，拜拜，下次聊。');
const farewellTiming={nativeFarewellDelayMs:40,nativeFarewellTimeoutMs:150};
test('native end after repeated tools recovers missing farewell, rejects an old tail and waits for its actual playback',async t=>{
 const f=await fixture(undefined,'seeduplex',farewellTiming);t.after(()=>f.service.dispose());
 for(let i=0;i<6;i++){
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'time-'+i,name:'current_time',arguments:'{}'}]});
  assert(await until(()=>f.client.sent.some(e=>e.type==='tool.result'&&e.callId==='time-'+i)));
 }
 nativeFarewellAudio(f,'old');await nativeEnd(f);
 f.event({type:'response.output_audio.delta',response_id:'old',delta:Buffer.from(new Float32Array(240).buffer).toString('base64')});
 f.event({type:'response.done',response_id:'old'});
 assert(!f.client.sent.some(e=>e.type==='end.after-playback'));
 assert(await until(()=>fallbackCommits(f).length===1));assert.equal(f.client.readyState,1);
 assert(!f.client.sent.some(e=>e.type==='transcript'&&e.source==='call-farewell'),'no caption claiming unreceived speech');
 nativeFarewellAudio(f);assert(f.client.sent.some(e=>e.type==='end.after-playback'));
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:'wrong'})),false);assert.equal(f.client.readyState,1);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:'native-end'})),false);
 assert(await until(()=>f.client.readyState===3));assert.equal(fallbackCommits(f).length,1);
});
test('native farewell arriving normally suppresses the fallback rather than speaking twice',async t=>{
 const f=await fixture(undefined,'seeduplex',farewellTiming);t.after(()=>f.service.dispose());await nativeEnd(f);
 nativeFarewellAudio(f);await delay(80);assert.equal(fallbackCommits(f).length,0);assert.equal(f.client.readyState,1);
});
for(const mode of ['user-final','text','closed'])test('native farewell timer cannot survive '+mode,async t=>{
 const f=await fixture(undefined,'seeduplex',farewellTiming);t.after(()=>f.service.dispose());await nativeEnd(f);
 if(mode==='user-final')f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'等等，我还有个问题。'});
 else if(mode==='text')f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'我还要继续聊'})),false);
 else await f.service.close(f.reservation.voiceSessionId);
 await delay(90);assert.equal(fallbackCommits(f).length,0);if(mode!=='closed')assert.equal(f.client.readyState,1);
});
test('native ending yields to speech in progress and cancels when the new question finishes',async t=>{
 const f=await fixture(undefined,'seeduplex',farewellTiming);t.after(()=>f.service.dispose());await nativeEnd(f);
 f.event({type:'conversation.item.input_audio_transcription.started'});await delay(80);assert.equal(fallbackCommits(f).length,0);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'对了，我还没问完。'});await delay(300);
 assert.equal(fallbackCommits(f).length,0);assert.equal(f.client.readyState,1);
});
test('an accepted native hangup cannot wait forever if even explicit farewell TTS returns no audio',async t=>{
 const f=await fixture(undefined,'seeduplex',{nativeFarewellDelayMs:10,nativeFarewellTimeoutMs:30});t.after(()=>f.service.dispose());
 await nativeEnd(f);assert(await until(()=>f.client.readyState===3));assert.equal(fallbackCommits(f).length,1);
 assert(f.audit.some(e=>e.type==='call.ending'&&e.stage==='farewell-unavailable'));
 assert(!f.client.sent.some(e=>e.type==='end.after-playback'),'never claim unplayed farewell audio was played');
});

test('fallback hangup leaves an already admitted backend task running',async t=>{
 const f=await fixture(undefined,'seeduplex',farewellTiming);t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'admitted-work',name:'delegate_to_v',arguments:JSON.stringify({question:'后台整理这批测试资料'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 await nativeEnd(f);assert(await until(()=>fallbackCommits(f).length===1));nativeFarewellAudio(f);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:'native-end'})),false);
 assert(await until(()=>f.client.readyState===3));assert.equal(f.service.backgroundTaskCount(),1);
});


test('conversation calls use session tools and cannot invoke personal Feishu shortcuts',async t=>{
 let reads=0;
 const f=await fixture(undefined,'grok',{sessionBound:true,sessionKey:'agent:makaron:feishu:group:oc_trial',calendar:async()=>{reads++;},larkRead:async()=>{reads++;}});t.after(()=>f.service.dispose());
 const config=f.upstream.sent.find(x=>x.type==='session.update').session;
 assert(!config.tools.some(x=>['feishu_calendar','lark_read'].includes(x.name)));
 assert.match(config.instructions,/权限、工具和授权边界沿用该会话/);
 assert.doesNotMatch(config.instructions,/查日历是天懿本人的/);
 f.call('feishu_calendar',{},'bypass');await delay(10);assert.equal(reads,0);
 f.call('web_search',{query:'公开天气'},'scoped');await delay(10);
 assert(f.invocations.some(x=>x.sessionKey==='agent:makaron:feishu:group:oc_trial'));
 f.call('delegate_to_v',{question:'只计算1加1'},'bound-backend');await delay(10);
 const task=f.invocations.find(x=>x.voiceSessionId&&x.question);assert.match(task.question,/身份、工具和授权边界沿用该会话/);assert.doesNotMatch(task.question,/天懿本人在语音电话里交给/);f.completeBackend('2');await delay(20);
});


test('conversation native greeting never substitutes the personal caller name',async t=>{
 const f=await fixture(undefined,'seeduplex',{sessionBound:true});t.after(()=>f.service.dispose());
 f.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);await delay(5);
 const spoken=f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit');
 assert(spoken.some(e=>e.text==='你好，我是 V，在呢。'));assert(spoken.every(e=>!e.text.includes('天懿')));
});

for(const model of ['grok','seeduplex'])test(`${model} completed voice reply uses the server-owned Feishu route once`,async t=>{
 const sends=[],replyTarget={channel:'feishu',agentId:'makaron',sessionKey:'agent:makaron:feishu:direct:ou_trial',accountId:'lab',to:'ou_trial'};
 const f=await fixture(async(args,method)=>{if(method==='send'){sends.push(args);return {messageId:'om_actual_fixture'};}return {ok:true};},model,{sessionBound:true,sessionKey:replyTarget.sessionKey,replyTarget});t.after(()=>f.service.dispose());
 f.event({type:'input_audio_buffer.speech_started'});
 if(model==='grok')f.event({type:'response.created',response:{id:'reply-1'}});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'说明这个方案'});
 if(model!=='grok')f.event({type:'response.created',response:{id:'reply-1'}});
 f.event(model==='grok'?{type:'response.output_audio_transcript.done',transcript:'方案是沿用当前会话，并把主要回复显示在飞书。'}:{type:'response.output_text.done',text:'方案是沿用当前会话，并把主要回复显示在飞书。'});
 assert.equal(sends.length,0);
 f.event({type:'response.done',response:{id:'reply-1',status:'completed'},response_id:'reply-1'});
 for(let i=0;i<100&&!sends.length;i++)await delay(5);
 assert.equal(sends.length,1);assert.equal(conversationReplyText(sends[0].message),'语音提问：说明这个方案\n\nV：方案是沿用当前会话，并把主要回复显示在飞书。');assert.equal(sends[0].to,'ou_trial');assert.equal(sends[0].sessionKey,replyTarget.sessionKey);
 assert(f.audit.some(e=>e.type==='reply.delivery-confirmed'));
});

test('native replacement propagates a scoped clear before first new PCM, drops old packets and has no phone notice speech',async t=>{
 const f=await fixture(undefined,'seeduplex',{toolStartNotice:'cached'});t.after(()=>f.service.dispose());
 const audio=(id,value)=>f.event({type:'response.output_audio.delta',response_id:id,delta:Buffer.from(new Float32Array([value]).buffer).toString('base64')});
 f.event({type:'response.output_audio.started',response_id:'old',tts_type:'default'});audio('old',.25);
 f.event({type:'response.output_audio.done',response_id:'old'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'lookup',name:'web_search',arguments:JSON.stringify({query:'synthetic fixture'})}]});
 assert(await until(()=>f.client.sent.some(e=>e.type==='tool.result'&&e.callId==='lookup')));
 assert(!f.client.sent.some(e=>e.type==='audio'&&e.source?.startsWith('cached-native')));
 assert.equal(f.service.progressNotice(f.reservation.voiceSessionId,0),false);
 const boundary=f.client.sent.length;
 f.event({type:'response.output_text.delta',response_id:'next',delta:'下一轮回答'});
 assert.deepEqual(f.client.sent.slice(boundary).filter(e=>e.type==='audio.clear').map(({type,reason,retiredResponseId})=>({type,reason,retiredResponseId})),[{type:'audio.clear',reason:'response-replaced',retiredResponseId:'old'}]);
 audio('old',.5);assert.equal(f.client.sent.filter(e=>e.type==='audio').length,1);
 f.event({type:'response.output_audio.started',response_id:'next',tts_type:'default'});audio('next',-.25);
 f.event({type:'response.output_audio.done',response_id:'old'});
 assert.equal(f.client.sent.filter(e=>e.type==='audio.done').length,1,'late old completion cannot finish the new playback');
 f.event({type:'response.output_audio.done',response_id:'next'});
 assert.equal(f.client.sent.filter(e=>e.type==='audio.done').at(-1).responseId,'next');
 assert.deepEqual(f.client.sent.filter(e=>e.type==='audio').map(e=>e.responseId),['old','next']);
 assert(f.audit.some(e=>e.type==='audio.clear'&&e.reason==='response-replaced'&&e.retiredResponseId==='old'));
});

test('native search delivers one complete result copy with the date it is read on, and records timing and a trace',async t=>{
 const details={results:[{title:'fixture',url:'https://example.com',snippet:'完整信息',published:'2026-12-11'}],debug:{searchMs:30,hits:1}};
 const original={content:[{type:'text',text:JSON.stringify(details,null,2)}],details};
 const f=await fixture(async()=>({ok:true,output:original}),'seeduplex');t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'search',name:'web_search',arguments:JSON.stringify({query:'fixture 赛程'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));
 const item=f.upstream.sent.find(e=>e.items?.some(i=>i.call_id==='search'&&i.role==='tool')).items[0];
 const delivered=JSON.parse(item.content[0].text);
 assert.match(delivered.now,/^现在是北京时间 20\d\d-\d\d-\d\d 星期. \d\d:\d\d。/u);
 const {now,...rest}=delivered;assert.deepEqual(rest,details);
 const trace=f.audit.find(e=>e.type==='search.trace');
 assert.equal(trace.query,'fixture 赛程');assert.deepEqual(trace.results,[{title:'fixture',site:undefined,published:'2026-12-11',path:undefined}]);
 const metrics=f.audit.find(e=>e.type==='tool.search-metrics');assert(metrics.compacted);assert.equal(metrics.hits,1);assert(metrics.deliveredBytes<metrics.originalBytes);assert.equal(metrics.result,undefined);
});


test('candidate model acknowledgment uses native instructions without host PCM or TTS injection',async t=>{
 const f=await fixture(async()=>({ok:true,output:{answer:'查到了'}}),'seeduplex',{searchAcknowledgment:'model'});t.after(()=>f.service.dispose());
 const create=f.upstream.sent.find(x=>x.type==='session.create');
 for(const tool of create.session.tools.filter(t=>['web_search','memory_search'].includes(t.name)))assert.match(tool.description,/不能只调用工具而保持沉默/);
 assert.match(create.session.tools.find(t=>t.name==='memory_search').description,/只在答案需要当前通话之外的记录时调用/);assert.match(JSON.stringify(create),/语音查询接话规则/);assert.match(JSON.stringify(create),/不等待接话音频播放结束/);
 assert.doesNotMatch(JSON.stringify(create),/查询状态由界面展示/);
 assert.match(create.session.tools.find(t=>t.name==='memory_search').description,/由当前声音与本通话上下文回答，不调用本工具/);
 const instructions=create.session.instructions;assert.equal(instructions.split('语音查询接话规则').length,2);for(const tool of create.session.tools.filter(t=>['web_search','memory_search'].includes(t.name)))assert(!instructions.includes(tool.description),'search guidance belongs on its tool, without a second copy in the prompt');assert(instructions.lastIndexOf('真正插话：')>instructions.lastIndexOf('语音查询接话规则'));assert.match(instructions,/旁聊、电视、未说完的话、姓名介绍和普通聊天不触发本规则/);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'look',name:'memory_search',arguments:JSON.stringify({query:'fixture'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));
 assert.equal(f.client.sent.some(e=>e.type==='audio'&&e.source==='cached-native-tool-start'),false);
 assert.equal(f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'),false);
 assert.equal(f.service.progressNotice(f.reservation.voiceSessionId,0),false);
});


test('dial loads exact conversation context concurrently with the tool catalog',async t=>{
 let release;const contextStarted=new Promise(resolve=>release=resolve);
 const f=await fixture(async()=>({ok:true}),'grok',{
  gateway:{request:async method=>{assert.equal(method,'tools.catalog');await contextStarted;return {groups:[]};}},
  loadContext:async()=>{release();return 'Current conversation context';},
 });
 t.after(()=>f.service.dispose());
 assert(f.client.sent.some(event=>event.type==='ready'));
 const stages=f.audit.filter(event=>event.type==='call.connection-stage').map(event=>event.stage);
 assert(stages.indexOf('context-requested')<stages.indexOf('catalog-ready'));
});

test('an admitted call prepares while relay handoff waits, without opening a provider before attachment',async t=>{
 let release,catalogReads=0,contextReads=0;const gate=new Promise(r=>{release=r;});
 const f=await fixture(undefined,'grok',{actorScoped:true,sessionBound:true,
  gateway:{request:async()=>{catalogReads++;await gate;return {groups:[]};}},loadContext:async()=>{contextReads++;await gate;return 'Exact handoff context';},
  beforeAttach:async({peers})=>{await until(()=>contextReads===1);assert.equal(catalogReads,1);assert.equal(peers.length,0);setImmediate(release);}});
 t.after(()=>f.service.dispose());assert.equal(catalogReads,1);assert.equal(contextReads,1);
 assert(JSON.stringify(f.upstream.sent).includes('Exact handoff context'));
});

test('a prepared call snapshot never authorizes a local read after tool-policy revocation',async t=>{
 let catalogReads=0,contextReads=0,reads=0,tools=['exec'];
 const f=await fixture(undefined,'grok',{actorScoped:true,sessionBound:true,
  toolIdentity:{appId:'cli_fixture',openId:'ou_11111111111111111111111111111111'},larkForActor:async()=>({calendar:async()=>{reads++;return {};}}),
  gateway:{request:async()=>{catalogReads++;return {groups:[{tools:tools.map(id=>({id}))}]};}},loadContext:async()=>{contextReads++;return 'Reserved call context';},
  beforeAttach:async()=>{await delay(0);tools=[];}});
 t.after(()=>f.service.dispose());assert.equal(catalogReads,1);assert.equal(contextReads,1);
 f.call('feishu_calendar',{},'revoked-after-reserve');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='revoked-after-reserve')));
 assert.equal(reads,0);assert.equal(catalogReads,2);
 assert(f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='revoked-after-reserve').result.error);
});

test('a relay delayed beyond the bounded overlap starts fresh environment reads',async t=>{
 let release,catalogReads=0,contextReads=0;const gate=new Promise(r=>{release=r;});
 const f=await fixture(undefined,'grok',{actorScoped:true,sessionBound:true,
  gateway:{request:async()=>{catalogReads++;await gate;return {groups:[]};}},loadContext:async()=>{const read=++contextReads;await gate;return 'Context read '+read;},
  beforeAttach:async()=>{await delay(1050);setImmediate(release);}});
 t.after(()=>f.service.dispose());assert.equal(catalogReads,2);assert.equal(contextReads,2);
 assert(JSON.stringify(f.upstream.sent).includes('Context read 2'));
});

test('a completed preparation expires before a delayed relay and cannot supply old history or tools',async t=>{
 let catalogReads=0,contextReads=0,text='Old reserved context',tools=['exec'];
 const f=await fixture(undefined,'grok',{actorScoped:true,sessionBound:true,
  gateway:{request:async()=>{catalogReads++;return {groups:[{tools:tools.map(id=>({id}))}]};}},loadContext:async()=>{contextReads++;return text;},
  beforeAttach:async()=>{await delay(1050);text='Fresh relay context';tools=['web_search'];}});
 t.after(()=>f.service.dispose());assert.equal(catalogReads,2);assert.equal(contextReads,2);
 const config=f.upstream.sent.find(v=>v.type==='session.update').session;
 assert(config.instructions.includes('Fresh relay context'));assert(!config.instructions.includes('Old reserved context'));
 assert(!config.tools.some(t=>t.name==='exec'));assert(config.tools.some(t=>t.name==='web_search'));
});

test('closing a reserved call during preparation cannot later open a provider',async t=>{
 let release,opened=0;const gate=new Promise(r=>{release=r;});
 class Server {close(){}}
 class WS {constructor(){opened++;throw Error('No provider before attachment');}}
 const service=createDirectVoiceService({gateway:{request:()=>gate.then(()=>({groups:[]}))},loadContext:()=>gate.then(()=>''),wsModule:{WebSocket:WS,WebSocketServer:Server},apiKeys:{grok:'fixture'}});
 t.after(()=>service.dispose());const r=await service.reserve({model:'grok',sessionKey:'fixture',actorScoped:true,sessionBound:true});
 await service.close(r.voiceSessionId);release();await delay(0);
 assert.equal(opened,0);assert.equal(service.hasSession(r.voiceSessionId),false);
});


test('actor calls advertise exactly the available native shortcuts and keep delegation for original skills',async t=>{
 const f=await fixture(undefined,'grok',{sessionBound:true,actorScoped:true,catalog:['exec','process','web_fetch']});t.after(()=>f.service.dispose());
 const config=f.upstream.sent.find(x=>x.type==='session.update').session;
 const names=config.tools.map(t=>t.name);
 assert(names.includes('exec'));assert(names.includes('delegate_to_v'));assert(!names.includes('openclaw_tool'));
 assert(!names.includes('read'));assert(!names.includes('memory_search'));assert(!names.includes('web_search'));
 assert.match(config.instructions,/电话与文字聊天使用同一个 V 的能力/);
 assert.match(config.instructions,/没有专用飞书工具不代表不能办理/);
 f.call('exec',{command:'printf parity'},'native-exec');await delay(10);
 assert(f.invocations.some(x=>x.name==='exec'));
});

test('unidentified caller uses only this call and cannot reach account tools even by forged tool call',async t=>{
 let contextReads=0,localReads=0;
 const f=await fixture(undefined,'grok',{unidentified:true,sessionKey:'voice:guest:fixture',loadContext:async()=>{contextReads++;return 'private context';},calendar:async()=>{localReads++;},larkRead:async()=>{localReads++;}});
 t.after(()=>f.service.dispose());
 const update=f.upstream.sent.find(x=>x.type==='session.update');
 assert.match(update.session.instructions,/来电者的飞书账号身份尚未确认/);
 assert(!update.session.instructions.includes('private context'));
 assert.deepEqual(update.session.tools.map(x=>x.name).sort(),['end_call','show_content']);
 for(const name of ['exec','delegate_to_v','feishu_calendar','lark_read','openclaw_tool'])f.call(name,{command:'id',question:'private',name:'exec',arguments:'{}'},'guest-'+name);
 await delay(25);
 assert.equal(contextReads,0);assert.equal(localReads,0);assert.deepEqual(f.invocations,[]);
 assert(f.audit.filter(x=>x.type==='tool.delivered').every(x=>x.result?.error==='当前通话没有账号工具权限'));
});

test('unidentified Xiaohe caller connects natively without speaker identity or private context',async t=>{
 let contextReads=0;
 const unavailable=()=>{throw Error('Anonymous call must not load a speaker profile');};
 const f=await fixture(undefined,'seeduplex',{unidentified:true,sessionKey:'voice:guest:fixture',loadContext:async()=>{contextReads++;return 'private';},speakerRouting:{reserve:unavailable,initialInstructions:unavailable,has:()=>false}});
 t.after(()=>f.service.dispose());
 const create=f.upstream.sent.find(x=>x.type==='session.create');
 assert.match(create.session.instructions,/账号身份尚未确认/);
 assert.deepEqual(create.session.tools.map(x=>x.name).sort(),['end_call','show_content']);
 assert.equal(contextReads,0);assert.equal(f.reservation.nativeDuplex,true);
});

// Every supported receiver enters the same conversation engine. Test native UI
// projection too: transport wrappers must not select another product policy.
const RECEIVERS=[
 {name:'Web',surface:'phone',inputPolicy:'native'},
 {name:'iOS',surface:'phone',inputPolicy:'native',nativeRuntimeVersion:1},
 {name:'StackChan',surface:'speaker',inputPolicy:'native'},
 {name:'speaker',surface:'speaker',inputPolicy:'native'},
];
for(const receiver of RECEIVERS)test(`${receiver.name}: shared natural search, progress, interruption and result delivery`,async t=>{
 const f=await fixture(async()=>({ok:true,output:{answer:'查询的真实结果'}}),'seeduplex',{...receiver,searchAcknowledgment:'model',narration:FAST_NARRATION});t.after(()=>f.service.dispose());
 const setup=f.upstream.sent.find(e=>e.type==='session.create').session;
 assert(f.reservation.nativeDuplex,'duplex depends on microphone routing, not terminal name');
 assert.match(setup.instructions,/语音查询接话规则/);assert.match(setup.instructions,/真正插话/);
 assert(setup.instructions.includes(VOICE_OPERATION_CONSENT_POLICY));
 assert(setup.instructions.includes(VOICE_CALENDAR_SERVICE_POLICY));
 for(const name of ['web_search','memory_search'])assert.match(setup.tools.find(t=>t.name===name).description,/不能只调用工具而保持沉默/);
 const native=(id,name,args)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
 native('search','memory_search',{query:'项目背景'});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='search')));
 assert(f.upstream.sent.some(e=>e.items?.some(i=>i.call_id==='search'&&JSON.stringify(i).includes('查询的真实结果'))));
 assert(!f.audit.some(e=>e.source==='tool-start'));
 native('task','delegate_to_v',{question:'整理完整结果'});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 toolEvent(f,'sdk-fixture-run','start','web_search','shared-search',{query:'共同问题'});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.progress-spoken'&&e.kind==='stage')));
 f.client.emit('message',Buffer.from(JSON.stringify({type:'barge-in'})),false);
 assert.equal(f.service.backgroundTaskCount(),1,'ordinary interruption keeps the task');
 f.completeBackend('完整任务已完成，这是可核对的真实结论。');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='task')));
 assert(f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text.includes('可核对的真实结论')));
 assert.equal(f.invocations.filter(e=>e.question).length,1,'one shared task, no duplicate dispatch');
});

for(const surface of ['phone','speaker'])test(`${surface}: routed progress and results respect the same audience gate`,async t=>{
 const hosted=[];const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async()=>{},close(){},audio(){},pending:()=>false,hostSpeech:async(_id,text,options)=>{hosted.push({text,options});return true;}};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{surface,inputPolicy:'speaker',speakerRouting:routing,searchAcknowledgment:'model',narration:FAST_NARRATION});t.after(()=>f.service.dispose());
 assert.equal(f.reservation.nativeDuplex,undefined,'the routing host owns interruption');
 assert.match(f.upstream.sent.find(e=>e.type==='session.create').session.instructions,/语音查询接话规则/);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'整理结果'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 toolEvent(f,'sdk-fixture-run','start','web_search','search');
 assert(await until(()=>hosted.some(e=>e.options?.source==='task-progress')));
 f.completeBackend('共享门控收到最终结果。');
 assert(await until(()=>hosted.some(e=>e.text.includes('共享门控收到最终结果'))));
});

for(const receiver of RECEIVERS)test(`${receiver.name}: long result keeps full facts and speaks the same summary`,async t=>{
 const f=await fixture(undefined,'seeduplex',receiver);t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'report',name:'delegate_to_v',arguments:JSON.stringify({question:'生成报告'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 const summary='两个方案都可行，优先选择已经验证的方案。',body='## 对比报告\n'+'已核对的事实、来源与限制。'.repeat(40);
 f.completeBackend(`【语音摘要】\n${summary}\n【完整方案】\n${body}`);
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='report')));
 const speech=f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text).join('\n');
 assert(speech.includes(summary));assert(!speech.includes(body));
 if(receiver.surface==='speaker')assert(!speech.includes('屏幕'));
 const result=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='report').result;
 assert(JSON.stringify(result).includes('已核对的事实、来源与限制。'));
 assert.equal(f.invocations.filter(e=>e.question).length,1);
});


test('both direct models receive the verified caller independently of group memory and without changing tools',async t=>{
 for(const model of ['grok','seeduplex'])for(const name of ['Alice Fixture','Bob Fixture']) {
  const f=await fixture(undefined,model,{sessionBound:true,actorScoped:true,callerIdentity:{source:'feishu',displayName:name},loadContext:async()=> '群历史提到了 Tianyi，但不是本次账号信息'});
  t.after(()=>f.service.dispose());
  const payload=JSON.stringify(f.upstream.sent);
  assert(payload.includes(name));assert(payload.includes('本次来电账号由飞书确认'));
  assert(payload.includes('不代表本次来电者'));
  assert(f.client.sent.find(e=>e.type==='ready').tools.includes('exec'));
 }
});
for(const model of ['grok','seeduplex'])test(`${model} verified conversation calendar goes directly to caller reader and observes policy revocation`,async t=>{
 const catalog=['exec','process'],reads=[],principals=[],toolIdentity={appId:'cli_fixture',openId:'ou_11111111111111111111111111111111'};
 const f=await fixture(undefined,model,{sessionBound:true,actorScoped:true,toolIdentity,catalog,
  calendar:async()=>{throw Error('must not use personal fallback');},
  larkForActor:async p=>{principals.push(p);return {calendar:async args=>{reads.push(args);return {details:{exitCode:0},content:[{type:'text',text:'{"ok":true}'}]};}};}});
 t.after(()=>f.service.dispose());assert.deepEqual(principals,[toolIdentity]);
 const config=f.upstream.sent.find(x=>['session.update','session.create'].includes(x.type)).session;
 assert(config.tools.some(x=>x.name==='feishu_calendar'));assert.match(config.instructions,/当前已验证来电账号执行/);
 const call=id=>model==='seeduplex'?f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name:'feishu_calendar',arguments:'{}'}]}):f.call('feishu_calendar',{},id);
 call('allowed-calendar');await delay(20);assert.equal(reads.length,1);assert.equal(f.invocations.length,0);
 catalog.splice(0,1);call('revoked-calendar');await delay(20);assert.equal(reads.length,1);
 assert(f.audit.some(x=>x.type==='tool.delivered'&&x.callId==='revoked-calendar'&&x.result.error));
});
test('actor reads require verified binding, valid actor credentials and current exec capability',async t=>{
 for(const variant of [{actorScoped:false},{unidentified:true},{toolIdentity:undefined},{catalog:['web_search']},{unavailable:true}]){
  let reads=0;
  const f=await fixture(undefined,'grok',{sessionBound:true,actorScoped:true,toolIdentity:{appId:'cli_fixture',openId:'ou_11111111111111111111111111111111'},...variant,
   larkForActor:async()=>variant.unavailable?null:{calendar:async()=>{reads++;}},calendar:async()=>{reads++;}});
  t.after(()=>f.service.dispose());const config=f.upstream.sent.find(x=>x.type==='session.update').session;
  assert(!config.tools.some(x=>x.name==='feishu_calendar'));
  f.call('feishu_calendar',{},'denied');await delay(10);assert.equal(reads,0);
 }
});
test('phone fix reaches only its current tool and explicit V backend task without a raw audit record',async t=>{
 const f=await fixture(undefined,'grok',{nativeRuntimeVersion:1,nativeLocationVersion:1});t.after(()=>f.service.dispose());
 assert.equal(f.reservation.nativeLocationVersion,1);
 f.call('get_current_location',{},'location-one');
 const req=f.client.sent.find(e=>e.type==='device.request');assert(req);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'device.result',operation:'location.current',status:'ok',version:1,voiceSessionId:f.reservation.voiceSessionId,requestId:req.requestId,result:{source:'core_location',latitude:31.2,longitude:121.4,horizontalAccuracyM:20,capturedAt:Date.now(),coordinateSystem:'WGS84',accuracyAuthorization:'full'}})),false);
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='location-one');i++)await delay(2);
 const delivered=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='location-one');assert.equal(delivered.ok,true);assert.equal(delivered.result,undefined);
 f.call('delegate_to_v',{question:'请用手机位置确认附近上车点，只查询不下单',use_current_location:true},'ride-task');
 for(let i=0;i<100&&!f.invocations.some(v=>v.question?.includes('WGS84'));i++)await delay(2);
 const task=f.invocations.find(v=>v.question?.includes('WGS84'));assert(task);assert.match(task.question,/31.2/);assert.match(task.question,/不默认存入长期记忆/);
 f.completeBackend('本地后台任务回执：已收到当前通话位置，未下单');
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='ride-task');i++)await delay(5);
 assert(f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='ride-task'));
});

test('old phones do not declare location, and a task cannot use missing device data',async t=>{
 const old=await fixture();t.after(()=>old.service.dispose());
 assert(!old.upstream.sent.find(e=>e.type==='session.update').session.tools.some(t=>t.name==='get_current_location'));
 const f=await fixture(undefined,'grok',{nativeRuntimeVersion:1,nativeLocationVersion:1});t.after(()=>f.service.dispose());
 f.call('delegate_to_v',{question:'从这里打车',use_current_location:true},'no-fix');
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='no-fix');i++)await delay(2);
 assert(!f.invocations.some(v=>v.question?.includes('从这里打车')));assert.match(f.audit.find(e=>e.callId==='no-fix'&&e.type==='tool.delivered').result.error,/缺失|过期/);
});


test('a fresh device fix can supplement the same running V task with its control receipt',async t=>{
 const f=await fixture(async(args,method)=>method==='voice.product.task.control'?{taskId:args.taskId,ok:true,queued:true}:{ok:true,output:{}},'grok',{nativeRuntimeVersion:1,nativeLocationVersion:1});t.after(()=>f.service.dispose());
 f.call('delegate_to_v',{question:'查一个打车上车点，只查询'},'running-ride');
 for(let i=0;i<100&&!f.invocations.some(v=>v.question);i++)await delay(2);
 f.call('get_current_location',{},'followup-fix');
 const req=f.client.sent.find(e=>e.type==='device.request');assert(req);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'device.result',operation:'location.current',status:'ok',version:1,voiceSessionId:f.reservation.voiceSessionId,requestId:req.requestId,result:{source:'core_location',latitude:31.2,longitude:121.4,horizontalAccuracyM:15,capturedAt:Date.now(),coordinateSystem:'WGS84',accuracyAuthorization:'full'}})),false);
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='followup-fix');i++)await delay(2);
 f.call('openclaw_agent_control',{mode:'steer',text:'用手机刚刚提供的位置确认上车点，不下单',use_current_location:true},'location-followup');
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='location-followup');i++)await delay(2);
 const control=f.invocations.find(v=>v.text?.includes('WGS84'));assert(control);assert.equal(control.taskId,'sdk-fixture-task');
 const receipt=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='location-followup').result;
 assert.equal(receipt.queued,true);assert.equal(receipt.applied,false);assert.equal(f.invocations.filter(v=>v.question).length,1);
 f.completeBackend('收到位置补充，未下单');
});

test('the backend lease actually invokes the current device and cannot bypass denial or select a foreign actor',async t=>{
 const f=await fixture(undefined,'grok',{nativeRuntimeVersion:1,nativeLocationVersion:1});t.after(()=>f.service.dispose());
 f.call('delegate_to_v',{question:'读取当前设备能力，等候后续位置'},'lease-task');
 for(let i=0;i<100&&!f.invocations.some(x=>x.question);i++)await delay(2);
 // The public frontend context never contains a backend lease. This fixture
 // omits the endpoint, so no secret is granted at all.
 assert(!JSON.stringify(f.reservation).includes('deviceLease'));
 await assert.rejects(f.service.backendDeviceRequest({lease:'forged',operation:'location.current'}),/ownership/);
 f.completeBackend('能力已读，尚未获取位置');
});


test('backend execution lease obtains the exact same validated point and denial remains final',async t=>{
 const f=await fixture(undefined,'grok',{nativeRuntimeVersion:1,nativeDeviceActions:{version:1,capabilities:{'location.current':{status:'prompt'}}},backendDeviceURL:'http://127.0.0.1:28473/internal/device-request'});t.after(()=>f.service.dispose());
 f.call('delegate_to_v',{question:'读取当前端能力并按需取位置'},'backend-device');
 for(let i=0;i<100&&!f.invocations.some(x=>x.question?.includes('"endpoint"'));i++)await delay(2);
 const text=f.invocations.find(x=>x.question?.includes('"endpoint"')).question;
 const start=text.indexOf('{"version":1,"endpoint"'),end=text.indexOf('}。需要位置',start)+1,descriptor=JSON.parse(text.slice(start,end));
 assert(!JSON.stringify(f.reservation).includes(descriptor.lease));
 const pending=f.service.backendDeviceRequest({lease:descriptor.lease,operation:'location.current'});
 const req=f.client.sent.find(e=>e.type==='device.request');assert(req);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'device.result',version:1,requestId:req.requestId,voiceSessionId:f.reservation.voiceSessionId,operation:'location.current',status:'denied'})),false);
 assert.equal((await pending).status,'denied');assert.notEqual((await f.service.backendDeviceRequest({lease:descriptor.lease,operation:'location.current'})).status,'ok');assert.equal(f.client.sent.filter(e=>e.type==='device.request').length,1);
 await f.service.close(f.reservation.voiceSessionId);await assert.rejects(f.service.backendDeviceRequest({lease:descriptor.lease,operation:'location.current'}),/ownership/);
 f.completeBackend('定位被拒绝，未获取位置');
});


test('robot adapter and Notes-only capability share one backend channel without location',async t=>{
 for(const kind of ['robot','ios']){
  const operation=kind==='robot'?'robot.move':'notes.create',executed=[];
  const adapter=kind==='robot'?{kind,capabilities:()=>({[operation]:{status:'available'}}),execute:async(op,args,owner)=>{executed.push({op,args,owner});return {type:'adapter-supplied',version:99,requestId:'foreign',voiceSessionId:'foreign',operation:'foreign',status:'ok',result:{accepted:true,completed:false}};}}:undefined;
  const f=await fixture(undefined,'grok',{nativeDeviceActions:{version:1,capabilities:{[operation]:{status:'available'}}},backendDeviceURL:'http://127.0.0.1:28473/internal/device-request',terminalAdapter:adapter,
   deviceOperations:()=>({[operation]:{timeoutMS:5000,sideEffect:true,validateArguments:x=>x,validateResult:(x,ctx)=>{assert.equal(ctx.arguments.angle,10);return x;}}})});t.after(()=>f.service.dispose());
  f.call('delegate_to_v',{question:'按当前设备能力执行本次明确请求'},'no-location');
  for(let i=0;i<100&&!f.invocations.some(x=>x.question?.includes('"endpoint"'));i++)await delay(2);
  const text=f.invocations.find(x=>x.question?.includes('"endpoint"')).question,start=text.indexOf('{"version":1,"endpoint"'),descriptor=JSON.parse(text.slice(start,text.indexOf('}。需要位置',start)+1));
  const pending=f.service.backendDeviceRequest({lease:descriptor.lease,operation,args:{angle:10}});
  if(!adapter){const req=f.client.sent.find(x=>x.type==='device.request');assert(req);f.client.emit('message',Buffer.from(JSON.stringify({...req,type:'device.result',status:'ok',result:{accepted:true,completed:false}})),false);}
  assert.equal((await pending).status,'ok');if(adapter){assert.equal(executed[0].owner.voiceSessionId,f.reservation.voiceSessionId);assert.equal(f.client.sent.filter(x=>x.type==='device.request').length,0);}
  f.completeBackend('设备只确认接受，未确认物理动作完成');
 }
});

test('live permission refresh reaches both model context and backend snapshot without retrying a refused action',async t=>{
 for(const model of ['grok','seeduplex']){
  const f=await fixture(undefined,model,{nativeDeviceActions:{version:1,capabilities:{'location.current':{status:'prompt'}}},backendDeviceURL:'http://127.0.0.1:28473/internal/device-request'});t.after(()=>f.service.dispose());
  const invoke=(name,args,id)=>model==='grok'?f.call(name,args,id):f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
  const update=(status,revision=1,voiceSessionId=f.reservation.voiceSessionId)=>f.client.emit('message',Buffer.from(JSON.stringify({type:'device.capabilities',version:1,voiceSessionId,revision,capabilities:{'location.current':{status}}})),false);
  const before=f.upstream.sent.filter(e=>e.type==='response.create').length;
  update('denied');await delay(2);
  const frames=f.upstream.sent.filter(e=>model==='grok'?e.type==='session.update':e.type==='conversation.item.create');
  assert.match(JSON.stringify(frames.at(-1)),/location.current.*denied/);
  invoke('get_current_location',{},'refused-location');await delay(5);assert.equal(f.client.sent.filter(e=>e.type==='device.request').length,0);
  update('available',1);update('available',2,'foreign');await delay(2);
  assert.equal(f.client.sent.filter(e=>e.type==='device.context').at(-1).terminalContext.capabilities['location.current'].status,'denied');
  update('available',2);await delay(2);
  assert.equal(f.client.sent.filter(e=>e.type==='device.context').at(-1).terminalContext.capabilities['location.current'].status,'available');
  assert.equal(f.client.sent.filter(e=>e.type==='device.request').length,0);
  // Only existing tool handling may request a response; capability updates do not.
  const responses=f.upstream.sent.filter(e=>e.type==='response.create').length;assert(responses>=before);
  update('denied',3);await delay(2);assert.equal(f.upstream.sent.filter(e=>e.type==='response.create').length,responses);
  invoke('delegate_to_v',{question:'读取此刻设备权限，不要请求定位'},'permission-context');
  for(let i=0;i<100&&!f.invocations.some(x=>x.question?.includes('"endpoint"'));i++)await delay(2);
  assert.match(f.invocations.find(x=>x.question?.includes('"endpoint"')).question,/location.current.*denied/);f.completeBackend('已确认定位权限被拒绝，未取位置');
 }
});

test('missing or failed backend bundle validation never advertises a guessed execution path',async t=>{
 for(const options of [{backendDeviceBundle:null},{backendDeviceBundleProbe:async()=>false}]){
  const f=await fixture(undefined,'grok',{nativeDeviceActions:{version:1,capabilities:{'location.current':{status:'prompt'}}},backendDeviceURL:'https://different-voice.example/internal/device-request',...options});t.after(()=>f.service.dispose());
  f.call('delegate_to_v',{question:'读取本次设备上下文，不操作设备'},'unverified-bundle');
  for(let i=0;i<100&&!f.invocations.some(x=>x.question);i++)await delay(2);
  const text=f.invocations.find(x=>x.question).question;assert.match(text,/未验证或未配置/);assert(!text.includes('"lease"'));assert(!text.includes('"cli"'));f.completeBackend('当前后台设备通道不可用');
 }
});

test('independent GPT device channel shares lease validation, permission state and retirement without a provider session',async t=>{
 const frames=[],contexts=[];let current=true,descriptor;
 class Server{close(){}}
 const service=createDirectVoiceService({gateway:{},wsModule:{WebSocketServer:Server},backendDeviceBundle:{root:'/backend',sha256:'a'.repeat(64)},backendDeviceBundleProbe:async value=>{descriptor=value.descriptor;return true;}});t.after(()=>service.dispose());
 const channel=service.openDeviceChannel({voiceSessionId:'gpt-call',sessionKey:'server-owned',nativeDeviceActions:{version:1,capabilities:{'location.current':{status:'prompt'}}},backendDeviceURL:'http://127.0.0.1:12345/internal/device-request',send:frame=>frames.push(frame),isCurrent:()=>current,onContext:context=>contexts.push(context)});
 assert.equal((await channel.descriptor()).voiceSessionId,'gpt-call');assert.equal(service.hasSession('gpt-call'),false);
 const requested=service.backendDeviceRequest({lease:descriptor.lease,operation:'location.current'});await delay(0);
 assert.equal(frames[0].voiceSessionId,'gpt-call');assert.equal(channel.receive({...frames[0],type:'device.result',voiceSessionId:'foreign',status:'denied'}),false);
 assert.equal(channel.receive({...frames[0],type:'device.result',status:'denied'}),true);assert.equal((await requested).status,'denied');
 assert.equal(channel.receive({type:'device.capabilities',version:1,voiceSessionId:'gpt-call',revision:1,capabilities:{'location.current':{status:'available'}}}),true);assert.equal(contexts.at(-1).capabilities['location.current'].status,'available');
 assert.equal(channel.receive({type:'device.capabilities',version:1,voiceSessionId:'gpt-call',revision:2,capabilities:{'notes.create':{status:'available'}}}),false);
 current=false;await assert.rejects(service.backendDeviceRequest({lease:descriptor.lease,operation:'device.probe',args:{challenge:'late'}}),/expired/);
 channel.close();assert.equal(await channel.descriptor(),null);
});

test('Public uses existing V search/memory tools and carries the same personal-content redline to the existing backend',async t=>{
 const calls=[];
 const publicGateway={publicVoice:true,async request(method,params){calls.push({method,params});
  if(method==='tools.catalog')return {groups:[{tools:[{id:'memory_search'},{id:'web_search'}]}]};
  if(method==='tools.invoke')return {ok:true,output:{content:[{type:'text',text:'V 原有项目记忆'}]}};
  if(method==='voice.product.task.start')return {taskId:'public-task',runId:'public-run'};
  if(method==='voice.product.task.read')return {taskId:'public-task',runId:'public-run',status:'ok',text:'V 原有后台执行结果'};
  throw Error('Unexpected method');
 }};
 const f=await fixture(undefined,'grok',{unidentified:true,publicGateway,sessionKey:'voice:guest:'+'a'.repeat(64),loadContext:()=>{throw Error('Public must not preload private history');}});t.after(()=>f.service.dispose());
 const session=f.upstream.sent.find(e=>e.type==='session.update').session;
 assert(session.instructions.includes('个人内容红线'));assert(session.instructions.includes('V 现有记忆'));
 const names=session.tools.map(t=>t.name);assert(names.includes('memory_search'));assert(names.includes('web_search'));assert(names.includes('delegate_to_v'));
 assert(!names.some(n=>['memory_write','task_status','exec','lark_read','feishu_calendar','openclaw_tool'].includes(n)));
 f.call('memory_search',{query:'项目历史'},'public-memory');f.call('web_search',{query:'public资料'},'public-web');
 for(let i=0;i<100&&calls.filter(r=>r.method==='tools.invoke').length<2;i++)await delay(2);
 assert.deepEqual(calls.filter(r=>r.method==='tools.invoke').map(r=>r.params.name),['memory_search','web_search']);
 f.call('delegate_to_v',{question:'整理项目公开资料'},'public-backend');
 for(let i=0;i<100&&!calls.some(r=>r.method==='voice.product.task.start');i++)await delay(2);
 const task=calls.find(r=>r.method==='voice.product.task.start');assert(task);assert(task.params.question.includes('个人内容红线'));assert(task.params.question.includes('不要调用 sessions_yield')); assert(task.params.question.includes('V 现有记忆'));
 for(let i=0;i<100&&!f.client.sent.some(e=>e.type==='backend.result');i++)await delay(2);
 assert(f.client.sent.some(e=>e.type==='backend.result'&&e.text==='V 原有后台执行结果'),'Public short backend results use the existing report card too');
 f.call('exec',{command:'anything'},'public-denied');await delay(10);
 assert(!calls.some(r=>r.params?.name==='exec'));assert.equal(f.invocations.length,0);
});

// Timelines from real calls on 2026-10-29/30.
const delegated=async(f,question='比较三所学校')=>{f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question})}]});assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));};
const modelSays=(f,id,...deltas)=>{for(const delta of deltas)f.event({type:'response.output_text.delta',response_id:id,delta});};
const heard=f=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
test('call ca2433b7: "整理好了" before the task ended is cut, corrected, and the real result still arrives',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
 await delegated(f);
 f.event({type:'response.output_audio.started',response_id:'made-up',tts_type:'default'});
 modelSays(f,'made-up','后台','整理','好了','，核心区别很明确：');
 assert(await until(()=>f.audit.some(e=>e.type==='speech.premature-completion-cut')),'the claim is caught from its text');
 // Dropped here, not cancelled upstream: the Doubao services take a cancel for the caller cutting in and open a caller
 // turn that never ends (production 12-11, a reconnect each time; scripts/candidate/seed-preempt-probe.mjs).
 assert(!f.upstream.sent.some(x=>x.type==='response.cancel'),'the reply is not cancelled upstream');
 assert(f.audit.some(e=>e.type==='audio.clear'&&e.reason==='reply-retired'&&e.retiredResponseId==='made-up'),'the reply is dropped on the phone');
 // (The correction is read once the service has finished making the dropped reply.)
 f.event({type:'response.output_audio.done',response_id:'made-up'});
 assert(await until(()=>heard(f).includes('等一下，这个我还没弄完，弄好了告诉你。')));
 modelSays(f,'made-up','耀中 YCIS 双母语打底');
 assert.equal(f.client.sent.some(e=>e.type==='transcript'&&e.text?.includes('耀中')),false,'the rest of the made-up answer never shows');
 f.completeBackend('耀中偏双语，上中国际学术最强，包玉刚重全人。');
 assert(await until(()=>heard(f).some(x=>x.includes('上中国际学术最强'))),'the real result follows');
});
test('saying what is still to come, or answering once the task is over, is not cut',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
 await delegated(f);
 modelSays(f,'r1','还在弄，','等我整理好了','告诉你。');modelSays(f,'r2','还没查到，','有结果了我就说。');
 await delay(50);assert.equal(f.audit.some(e=>e.type==='speech.premature-completion-cut'),false);
 f.completeBackend('结论是耀中。');assert(await until(()=>heard(f).some(x=>x.includes('结论是耀中'))));
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));
 modelSays(f,'r3','整理好了，','结论是耀中。');await delay(50);
 assert.equal(f.audit.some(e=>e.type==='speech.premature-completion-cut'),false);
});
test('a native lookup that just returned may be reported as found while a task runs',async t=>{
 const f=await fixture(async()=>({ok:true,output:{answer:'明天有课'}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
 await delegated(f);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'look',name:'memory_search',arguments:JSON.stringify({query:'明天'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.name==='memory_search')));
 modelSays(f,'r1','查到了，','明天有课。');await delay(50);
 assert.equal(f.audit.some(e=>e.type==='speech.premature-completion-cut'),false);
});
test('call a6216417: a result opening with process words is heard from its conclusion; the screen keeps it whole',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
 await delegated(f,'去虹桥天街怎么走');
 f.completeBackend('我查下路线。后台核对过了：天街就在火车站西侧，步行十五分钟。');
 assert(await until(()=>heard(f).length>0));
 assert.equal(heard(f)[0],'我核对过了：天街就在火车站西侧，步行十五分钟。');
 const history=f.upstream.sent.find(x=>x.items?.length===2);assert(history.items[1].content[0].text.startsWith('我查下路线。'),'the model still has the whole result');
});
test('a failed task is said plainly, without naming a second party',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
 await delegated(f);f.failBackend('V 后台任务未完成');
 assert(await until(()=>heard(f).length>0));assert.deepEqual(heard(f),['这个我没弄成，要不要我再试一次？']);
});
test('instructions and the task acknowledgement speak as one V',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex');t.after(()=>f.service.dispose());
 assert.match(JSON.stringify(f.upstream.sent.find(x=>x.type==='session.create')),/只有一个你/);
 await delegated(f);
 const ack=f.upstream.sent.find(x=>x.items?.[0]?.role==='tool').items[0].content[0].text;
 assert.match(ack,/好，我去看看/);assert.doesNotMatch(JSON.parse(ack).message,/后台/);
});
for (const [receiver,options] of [['web',{}],['ios',{nativeRuntimeVersion:1}],['speaker',{surface:'speaker'}],['robot',{surface:'speaker',inputPolicy:'native'}]]) {
 test(`TV control stays with the backend even with a catalog grant on ${receiver}`,async t=>{
  const f=await fixture(async()=>({ok:true,output:{accepted:true,simulation:true,physical_playback_verified:false}}),'grok',{
   ...options,sessionBound:true,actorScoped:true,catalog:['xiaomi-tv_tv_volume']});
  t.after(()=>f.service.dispose());
  const config=f.upstream.sent.find(e=>e.type==='session.update').session;
  assert.match(config.instructions,/电视控制：.*交 delegate_to_v/);
  assert.doesNotMatch(config.instructions,/openclaw_tool|xiaomi-tv_tv_volume|原生工具目录/);
  assert.ok(config.tools.some(t=>t.name==='delegate_to_v'));
  assert.ok(!config.tools.some(t=>t.name==='openclaw_tool'));
  f.call('openclaw_tool',{tool:'xiaomi-tv_tv_volume',arguments:'{"percent":15}'},'tv-volume');
  f.call('xiaomi-tv_tv_volume',{percent:15},'raw-tv');
  for(const id of ['tv-volume','raw-tv']){
   assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===id)));
   assert.match(f.audit.find(e=>e.type==='tool.delivered'&&e.callId===id).result.error,/不支持这个工具/);
  }
  assert.deepEqual(f.invocations,[]);
 });
}

test('TV guidance and account control are absent for an unidentified caller',async t=>{
 const f=await fixture(undefined,'grok',{unidentified:true,sessionKey:'voice:guest:tv-fixture',catalog:['xiaomi-tv_tv_volume']});
 t.after(()=>f.service.dispose());
 const config=f.upstream.sent.find(e=>e.type==='session.update').session;
 assert.equal(config.instructions.includes('电视控制：'),false);
 assert.equal(config.tools.some(t=>t.name==='openclaw_tool'),false);
 f.call('openclaw_tool',{tool:'xiaomi-tv_tv_volume',arguments:'{"percent":15}'},'guest-tv');
 for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.delivered');i++)await delay(2);
 assert.deepEqual(f.invocations,[]);
 assert.equal(f.audit.find(e=>e.type==='tool.delivered').result.error,'当前通话没有账号工具权限');
});


// Protocol fixture: real host dispatch/ownership/presentation, no paid provider
// generation and no claim that a model chose these calls autonomously.
for (const model of ['grok','seeduplex']) test(`${model} direct CLI media uses local execution and screen receipts without a backend job`,async t=>{
 const calls=[];
 const invokeMedia=async args=>{
   const method='local-cli';
   calls.push({method,...args});
   assert.equal(method,'local-cli');
   if(args.name==='exec'){
     if(args.args.command.startsWith('makaron edit'))return {ok:true,output:{content:[{type:'text',text:'makaron-output-fixture.webp'}],details:{status:'completed',exitCode:0}}};
     if(args.args.command.startsWith('makaron create --image'))return {ok:true,output:{content:[{type:'text',text:'ID: project-fixture\nImages: 1\n[1] https://cdn.test/generated.webp\nURL: https://www.makaron.app/project/project-fixture'}],details:{status:'completed',exitCode:0}}};
     if(args.args.command.startsWith('makaron video create'))return {ok:true,output:{content:[{type:'text',text:'Task ID: fal-h3max-fixture'}],details:{status:'completed',exitCode:0}}};
     return {ok:true,output:{content:[{type:'text',text:'https://cdn.test/generated.mp4'}],details:{status:'completed',exitCode:0}}};
   }
   assert.equal(args.name,'process');assert.equal(args.args.sessionId,'owned-media-query');
   return {ok:true,output:{content:[{type:'text',text:'https://cdn.test/generated.mp4'}],details:{status:'completed',exitCode:0}}};
 };
 const f=await fixture(async()=>{throw Error('Gateway exec must not run');},model,{mediaCli:{forCall:async()=>({execute:async command=>(await invokeMedia({name:'exec',args:{command}})).output})}});
 t.after(()=>f.service.dispose());
 const config=f.upstream.sent.find(e=>['session.create','session.update'].includes(e.type)).session;
 assert(config.instructions.includes('makaron edit --image-model gpt-image-2.6-flare'));
 assert(config.instructions.includes('makaron video create --video-model fal-h3-max'));
 assert(!config.instructions.includes('图片、视频生成也用 delegate_to_v'));
 assert(!config.tools.some(tool=>/^(generate_image|generate_video|makaron_)/.test(tool.name)));
 const invoke=async(name,args,id)=>{
   if(model==='grok')f.call(name,args,id);
   else f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
   for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.delivered'&&e.callId===id);i++)await delay(5);
   const delivered=f.audit.find(e=>e.type==='tool.delivered'&&e.callId===id);assert(delivered,`missing ${id}`);return delivered.result;
 };
 await invoke('exec',{command:"makaron edit --image-model gpt-image-2.6-flare 'a small blue moon'",timeoutSeconds:120},'image-submit');
 await invoke('exec',{command:"makaron create --image 'makaron-output-fixture.webp' --title '月亮'",timeoutSeconds:120},'image-save');
 const image='![月亮](https://cdn.test/generated.webp)';
 assert.equal((await invoke('show_content',{markdown:image},'image-show')).shown,true);
 await invoke('exec',{command:"makaron video create --video-model fal-h3-max --duration 5 --script 'slow rotation' --image 'https://cdn.test/generated.webp'",timeoutSeconds:120},'video-submit');
 await invoke('exec',{command:"makaron video status 'fal-h3max-fixture'",timeoutSeconds:120},'video-query');
 const video='[月亮转动](https://cdn.test/generated.mp4)';
 assert.equal((await invoke('show_content',{markdown:video},'video-show')).shown,true);
 assert.deepEqual(calls.map(c=>c.name),['exec','exec','exec','exec']);
 assert.equal(calls[2].args.command.includes('--image'),true);
 assert.equal(f.invocations.length,0);
 assert(!f.audit.some(e=>e.type.startsWith('backend.start')));
 assert.deepEqual(f.service.presentation(f.reservation.voiceSessionId).documents.map(d=>d.text),[image,video]);
 assert.equal(f.service.backgroundTaskCount(),0);
 assert.deepEqual(f.client.sent.filter(e=>e.type==='tool.call').map(e=>[e.execution,e.stage]),[
   ['foreground','生成图片'],['foreground','保存图片'],['foreground','展示内容'],['foreground','生成视频'],['foreground','等待视频'],['foreground','展示内容'],
 ]);
});

for(const options of [{sessionBound:true},{actorScoped:true},{unidentified:true},{catalog:['memory_search'] }])test('local media capability cannot cross identity or catalog boundary '+JSON.stringify(options),async t=>{
 let local=0;const f=await fixture(async()=>({ok:false,error:{message:'denied'}}),'grok',{...options,mediaCli:{forCall:async()=>{local++;throw Error('must not run');}}});t.after(()=>f.service.dispose());
 const config=f.upstream.sent.find(e=>e.type==='session.update').session;
 assert(!config.instructions.includes('makaron edit --image-model'));
 f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare 'x'"},'isolated-media');
 await delay(20);assert.equal(local,0);
});
test('media catalog revocation stops local execution without attempting Gateway fallback',async t=>{
 let local=0;const catalog=['exec','process'];
 const f=await fixture(async()=>{throw Error('must not call Gateway tool');},'grok',{catalog,mediaCli:{forCall:async()=>({execute:async()=>{local++;return {};}})}});t.after(()=>f.service.dispose());
 catalog.splice(0);f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare 'x'"},'revoked-media');
 await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='revoked-media'));
 assert.equal(local,0);assert.equal(f.invocations.length,0);assert.match(f.audit.find(e=>e.type==='tool.delivered').result.error,/撤回/);
});

for(const model of ['grok','seeduplex'])test(`${model} long local exec returns a real process handle and final native tool result across interruption, without media memory`,async t=>{
 let finish;const calls=[];
 const work=new Promise(resolve=>{finish=resolve;});
 const f=await fixture(async()=>{throw Error('must not use Gateway');},model,{mediaCli:{forCall:async()=>({execute:(command,signal,options)=>{calls.push({command,options});return work;}})}});
 t.after(()=>{finish({});return f.service.dispose();});
 const call=(id,name,args)=>model==='grok'?f.call(name,args,id):f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'把这张图动起来'});
 call('first-media','exec',{command:"makaron video create --video-model fal-h3-max --script 'animate'"});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='first-media')));
 const started=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='first-media').result;
 assert.equal(started.details.status,'running');assert.match(started.details.sessionId,/^voice-exec-/);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'做好了吗？'});
 call('poll-pending','process',{action:'poll',sessionId:started.details.sessionId,timeout:1});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='poll-pending')));
 assert.equal(f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='poll-pending').result.details.status,'running');
 finish({isError:false,media:{kind:'video',url:'https://cdn.test/final.mp4'},content:[{type:'text',text:'done'}],details:{status:'completed'}});
 assert(await until(()=>f.service.presentation(f.reservation.voiceSessionId).documents.length===1));
 call('poll-final','process',{action:'poll',sessionId:started.details.sessionId,timeout:1000});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='poll-final')));
 const result=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='poll-final').result;
 assert.equal(result.media.url,'https://cdn.test/final.mp4');assert.equal(result.presentation.shown,true);assert.equal(calls.length,1);
 const wire=JSON.stringify(f.upstream.sent);assert(wire.includes('https://cdn.test/final.mp4'));assert(!wire.includes('本通话创作记录'));
 assert(!f.upstream.sent.some(e=>e.items?.length===2&&e.items[0].role==='user'&&e.items[1].role==='assistant'));
 call('foreign','process',{action:'poll',sessionId:'invented'});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='foreign')));
 assert.match(f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='foreign').result.error,/本次电话/);
});

for(const model of ['grok','seeduplex'])test(`${model} tells a finished execution in the model's own words once it stopped following, then keeps it in the conversation`,async t=>{
 let finish;const work=new Promise(resolve=>{finish=resolve;});
 const f=await fixture(async()=>{throw Error('must not use Gateway');},model,{mediaCli:{forCall:async()=>({execute:()=>work})}});
 t.after(()=>{finish({});return f.service.dispose();});
 const call=(id,name,args)=>model==='grok'?f.call(name,args,id):f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
 const said=()=>model==='grok'?f.upstream.sent.filter(e=>e.type==='conversation.item.create'&&e.item?.type==='force_message').map(e=>e.item.content[0].text):f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'让小猫动起来'});
 call('told-media','exec',{command:"makaron video create --video-model fal-h3-max --script 'animate'",completionLine:'小猫的视频做好了，你看看',failureLine:'小猫那个视频这次没拿到结果'});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='told-media')));
 const started=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='told-media').result;
 if(model==='seeduplex')f.event({type:'response.done',response:{id:'told-media-reply',status:'completed'}});
 finish({isError:false,media:{kind:'video',url:'https://cdn.test/told.mp4'},content:[{type:'text',text:'done'}],details:{status:'completed'}});
 assert(await until(()=>f.service.presentation(f.reservation.voiceSessionId).documents.length===1));
 assert.deepEqual(said().filter(x=>x.includes('小猫')),[],'nothing before the settle window');
 for(let i=0;i<120&&!said().includes('小猫的视频做好了，你看看');i++)await delay(50);
 assert(said().includes('小猫的视频做好了，你看看'));
 assert(f.audit.some(e=>e.type==='execution.finished-told'&&e.ownWords&&e.status==='completed'));
 assert(JSON.stringify(f.upstream.sent).includes('told.mp4'),'the conversation can refer to the result later');
 assert(!said().some(x=>x.includes('told.mp4')),'the link is never read out');
 await delay(400);
 assert.equal(said().filter(x=>x==='小猫的视频做好了，你看看').length,1);
 call('told-poll','process',{action:'poll',sessionId:started.details.sessionId,timeout:1});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='told-poll')));
 assert.match(f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='told-poll').result.instruction,/不要再通报/);
});

test('a model still following its execution answers it itself; the service says nothing',async t=>{
 let finish;const work=new Promise(resolve=>{finish=resolve;});
 const f=await fixture(async()=>{throw Error('must not use Gateway');},'seeduplex',{mediaCli:{forCall:async()=>({execute:()=>work})}});
 t.after(()=>{finish({});return f.service.dispose();});
 const call=(id,name,args)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'画一只小猫'});
 call('followed','exec',{command:"makaron edit --image-model gpt-image-2.6-flare 'cat'",completionLine:'小猫画好了'});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='followed')));
 const {sessionId}=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='followed').result.details;
 finish({isError:false,media:{kind:'image',url:'https://cdn.test/followed.webp'},content:[{type:'text',text:'done'}],details:{status:'completed'}});
 call('followed-poll','process',{action:'poll',sessionId,timeout:1000});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='followed-poll')));
 await delay(3200);
 assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text==='小猫画好了'));
 assert(!f.audit.some(e=>e.type==='execution.finished-told'));
});

test('a turn the provider opened and abandoned does not hold back a finished execution',async t=>{
 let finish;const work=new Promise(resolve=>{finish=resolve;});
 const f=await fixture(async()=>{throw Error('must not use Gateway');},'seeduplex',{narration:{abandonedResponseMs:300},mediaCli:{forCall:async()=>({execute:()=>work})}});
 t.after(()=>{finish({});return f.service.dispose();});
 const said=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'画一只小猫'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'abandoned',name:'exec',arguments:JSON.stringify({command:"makaron edit --image-model gpt-image-2.6-flare 'cat'",completionLine:'小猫画好了'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='abandoned')));
 f.event({type:'response.created',response:{id:'never-finished'}});
 finish({isError:false,media:{kind:'image',url:'https://cdn.test/abandoned.webp'},content:[{type:'text',text:'done'}],details:{status:'completed'}});
 for(let i=0;i<100&&!said().includes('小猫画好了');i++)await delay(50);
 assert(said().includes('小猫画好了'));
});

test('a poll still running never claims a result; a finished one the model ignores uses its own line, not an offer',async t=>{
 let finish;const work=new Promise(resolve=>{finish=resolve;});
 const f=await fixture(async()=>{throw Error('must not use Gateway');},'seeduplex',{mediaCli:{forCall:async()=>({execute:()=>work})},lookupRecovery:{resultSilenceMs:60}});
 t.after(()=>{finish({});return f.service.dispose();});
 const call=(id,name,args)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
 const said=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'做个视频'});
 call('poll-media','exec',{command:"makaron video create --video-model fal-h3-max --script 'animate'",completionLine:'小猫的视频做好了，你看看'});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='poll-media')));
 const {sessionId}=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='poll-media').result.details;
 f.event({type:'response.done',response:{id:'poll-media-reply',status:'completed'}});
 await delay(1300);
 call('poll-running','process',{action:'poll',sessionId,timeout:1});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='poll-running')));
 f.event({type:'response.done',response:{id:'poll-running-reply',status:'completed'}});
 await delay(600);
 assert.deepEqual(said().filter(x=>x.includes('结果')||x.includes('小猫')),[],'nothing exists yet, so nothing is claimed');
 finish({isError:false,media:{kind:'video',url:'https://cdn.test/poll.mp4'},content:[{type:'text',text:'done'}],details:{status:'completed'}});
 assert(await until(()=>f.service.presentation(f.reservation.voiceSessionId).documents.length===1));
 call('poll-final','process',{action:'poll',sessionId,timeout:1});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='poll-final')));
 f.event({type:'response.done',response:{id:'poll-final-reply',status:'completed'}});
 for(let i=0;i<120&&!said().includes('小猫的视频做好了，你看看');i++)await delay(50);
 assert.equal(said().filter(x=>x==='小猫的视频做好了，你看看').length,1);
 assert(!said().some(x=>/要我|说说吗/u.test(x)),'no offer');
});
const idleTiming={...farewellTiming,idleHangup:{idleMs:120,maxCallMs:0}};
const hostEnded=(f,reason)=>f.client.sent.find(e=>e.type==='end.accepted'&&e.callId.startsWith(`host-${reason}-`));
test('a silent call gets a host farewell and closes after its playback drains, on any client',async t=>{
 const f=await fixture(undefined,'seeduplex',idleTiming);t.after(()=>f.service.dispose());
 assert(await until(()=>hostEnded(f,'silence')));const id=hostEnded(f,'silence').callId;
 assert(f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text.includes('先挂了')));
 assert(f.audit.some(e=>e.type==='call.ending'&&e.stage==='host-silence'));assert.equal(f.client.readyState,1);
 nativeFarewellAudio(f);assert(f.client.sent.some(e=>e.type==='end.after-playback'&&e.callId===id));
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:id})),false);
 assert(await until(()=>f.client.readyState===3));
});
test('speech keeps the call alive and speaking during the idle farewell cancels it',async t=>{
 const f=await fixture(undefined,'seeduplex',idleTiming);t.after(()=>f.service.dispose());
 for(let i=0;i<4;i++){await delay(60);f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'我还在，'+i});}
 assert.equal(hostEnded(f,'silence'),undefined,'user speech is activity');
 assert(await until(()=>hostEnded(f,'silence')));
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'等一下，我还在'});
 assert(await until(()=>f.client.sent.some(e=>e.type==='end.cancelled')));
 await delay(200);assert.equal(f.client.readyState,1,'a cancelled host end never closes the call');
});
test('speech during a hang-up is a change of mind, unless the voice path says it is only the caller\'s goodbye',async t=>{
 // The session keeps no list of farewells: a voice path that can judge is asked, every other one is as before.
 const {SeeduplexRealtimeVoiceBridge}=await import('../seeduplex-realtime-provider.mjs');
 const asked=[];let undone=0;
 SeeduplexRealtimeVoiceBridge.prototype.keepsEnding=async text=>{asked.push(text);return text==='只是道别';};
 SeeduplexRealtimeVoiceBridge.prototype.endingCancelled=function(){undone++;};
 t.after(()=>{delete SeeduplexRealtimeVoiceBridge.prototype.keepsEnding;delete SeeduplexRealtimeVoiceBridge.prototype.endingCancelled;});
 const f=await fixture(undefined,'seeduplex',idleTiming);t.after(()=>f.service.dispose());
 assert(await until(()=>hostEnded(f,'silence')));
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'只是道别'});
 await delay(80);assert.deepEqual(asked,['只是道别']);assert(!f.client.sent.some(e=>e.type==='end.cancelled'),'the hang-up stands');assert.equal(undone,0);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'还有一件事'});
 assert(await until(()=>f.client.sent.some(e=>e.type==='end.cancelled')));assert.equal(undone,1,'and the voice path is told');
});
test('the page is not told to hang up while the voice path still hears the caller; what they say may undo it',async t=>{
 const {GrokVoiceBridge}=await import('./grok-provider.mjs');
 let release;GrokVoiceBridge.prototype.endingHeld=()=>new Promise(resolve=>{release=resolve;});
 t.after(()=>{delete GrokVoiceBridge.prototype.endingHeld;});
 const farewell=(f,id)=>{f.event({type:'response.created',response:{id}});f.event({type:'response.output_audio.delta',response_id:id,delta:Buffer.alloc(960).toString('base64')});f.event({type:'response.done',response:{id,status:'completed'}});};
 const f=await fixture();t.after(()=>f.service.dispose());
 f.call('end_call',{});await delay(5);farewell(f,'bye');await delay(20);
 assert(!f.client.sent.some(e=>e.type==='end.after-playback'),'held');release();await delay(10);
 assert(f.client.sent.some(e=>e.type==='end.after-playback'),'the caller was only saying goodbye: it goes on');
 // A hang-up undone while it was held is not carried out afterwards.
 const g=await fixture();t.after(()=>g.service.dispose());
 g.call('end_call',{});await delay(5);farewell(g,'bye');await delay(10);
 g.event({type:'conversation.item.input_audio_transcription.completed',transcript:'等一下,还有个事'});
 assert(await until(()=>g.client.sent.some(e=>e.type==='end.cancelled')));release();await delay(10);
 assert(!g.client.sent.some(e=>e.type==='end.after-playback'));
});
test('a quiet call still sends something down to the caller every few seconds, and stops when the caller has gone',async t=>{
 const f=await fixture(undefined,'seeduplex',{pings:true,relayPingMs:20});t.after(()=>f.service.dispose());
 await delay(110);assert(f.client.pings>=3,'pings while nobody speaks');
 // A line of data goes with each ping; it names no call, so a page drops it unread.
 const lines=f.client.sent.filter(value=>value.type==='keepalive');assert(lines.length>=3);assert.deepEqual(lines[0],{type:'keepalive'});
 f.client.readyState=3;f.client.emit('close',1006);await delay(10);const after=f.client.pings;await delay(80);assert.equal(f.client.pings,after);
});
test('the keepalive line goes only to a web page; the iOS App gets the protocol ping alone',async t=>{
 // The released App hangs up on any line of a native-runtime call it cannot read as a runtime frame.
 const f=await fixture(undefined,'seeduplex',{pings:true,relayPingMs:20,nativeRuntimeVersion:1});t.after(()=>f.service.dispose());
 await delay(110);assert(f.client.pings>=3,'the App is still pinged');
 assert(!f.client.sent.some(value=>value.type==='keepalive'),'no line the App cannot read');
});
test('a running tool is not silence',async t=>{
 const f=await fixture(()=>new Promise(()=>{}),'seeduplex',idleTiming);t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'slow',name:'current_time',arguments:'{}'}]});
 await delay(400);assert.equal(hostEnded(f,'silence'),undefined);
});
test('the call length cap ends the call with its own farewell',async t=>{
 const f=await fixture(undefined,'grok',{...farewellTiming,idleHangup:{idleMs:0,maxCallMs:150}});t.after(()=>f.service.dispose());
 assert(await until(()=>hostEnded(f,'max-duration')));
});
test('a client that never reports drained playback is still hung up after the farewell',async t=>{
 const f=await fixture(undefined,'seeduplex',{nativeFarewellDelayMs:10,nativeFarewellTimeoutMs:20,idleHangup:{idleMs:60,maxCallMs:0}});t.after(()=>f.service.dispose());
 assert(await until(()=>hostEnded(f,'silence')));nativeFarewellAudio(f);
 assert(await until(()=>f.client.readyState===3,35000));
});

test('call c6c68774: asked to explain, a hand-off to the backend becomes a lesson; a request to make something does not',async t=>{
 const prepared=[];
 const lesson={available:true,reroute:true,prepare:async args=>{prepared.push({topic:args.topic,ask:args.ask});return {say:'急冻鸟是冰做的鸟。'};}};
 const f=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson});t.after(()=>f.service.dispose());
 const tools=f.upstream.sent.find(e=>e.type==='session.update').session;
 assert(tools.tools.some(tool=>tool.name==='explain_on_board'));
 assert.match(tools.instructions,/调用 explain_on_board/u,'the model is told when to use it');
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'你给十二讲解一下哈，就是用那个传说级的宝可梦来讲解。'});
 f.call('delegate_to_v',{question:'用传说宝可梦讲属性相克',context:'讲给十二听'},'explain');
 assert(await until(()=>prepared.length===1));
 assert.deepEqual(prepared[0],{topic:'用传说宝可梦讲属性相克；讲给十二听',ask:'你给十二讲解一下哈，就是用那个传说级的宝可梦来讲解。'});
 assert(f.audit.some(e=>e.type==='lesson.rerouted'&&e.callId==='explain'));
 assert(!f.audit.some(e=>e.type==='backend.started'),'no backend task was started');
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲解完了帮我生成一份文档发到飞书'});
 f.call('delegate_to_v',{question:'把属性相克整理成文档发飞书'},'make');
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 assert.equal(prepared.length,1);
});

test('call c2c47e58: a second request for the lesson being given writes no second lesson',async t=>{
 let prepared=0;
 const lesson={available:true,prepare:async()=>{prepared++;await delay(20);return {say:'盖欧卡喷大水。'};}};
 const f=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'用传说级的宝可梦再给十二讲解一下'});
 f.call('explain_on_board',{topic:'用传说宝可梦讲属性相克'},'first');f.call('explain_on_board',{topic:'用传说级宝可梦讲解'},'second');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='first')));
 assert.equal(prepared,1);
 assert(f.audit.some(e=>e.type==='lesson.duplicate'&&e.callId==='second'));
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'再讲讲超梦'});
 f.call('explain_on_board',{topic:'超梦'},'third');
 assert(await until(()=>prepared===2),'a new request gets its own lesson');
});

test('call 649709d0: a lesson about today looks it up first; a search made for a request to explain becomes the lesson\'s research',async t=>{
 const prepared=[],searched=[];
 const lesson={available:true,reroute:true,prepare:async args=>{prepared.push({topic:args.topic,reference:args.reference});return {say:'黄仁勋今天辞任了。'};}};
 const f=await fixture(async args=>{if(args.name==='web_search')searched.push(args.args?.query);return {ok:true,output:{results:[{title:'英伟达公告',url:'https://example.com/n'}]}};},'grok',{lesson});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲解一下今天黄仁勋的事情'});
 f.call('explain_on_board',{topic:'今天黄仁勋的事情'},'direct');
 assert(await until(()=>prepared.length===1));
 assert.equal(searched.length,1,'the lesson searched before it was written');assert.match(searched[0],/^今天黄仁勋的事情 20\d\d年\d{1,2}月 最新$/u,'with the year and month a search engine cannot guess');
 assert.match(prepared[0].reference,/英伟达公告/u);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'你先网上查一查，再给我讲解一下苹果折叠屏和竞品的比较'});
 f.call('web_search',{query:'苹果折叠屏 竞品 对比'},'searching');
 assert(await until(()=>prepared.length===2));
 assert.deepEqual(searched.at(-1),'苹果折叠屏 竞品 对比','the search the model asked for was the one made');
 assert.match(prepared[1].reference,/英伟达公告/u);
 assert(f.audit.some(e=>e.type==='lesson.rerouted'&&e.from==='web_search'));
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'具体的讲解一下'});
 f.call('end_call',{},'hangup');
 assert(await until(()=>prepared.length===3),'asked to explain, V does not hang up');
 assert(!f.client.sent.some(e=>e.type==='end.accepted'));
});

test('V answering at length while a lesson is written is not cut; the lesson follows once V has finished (12-11)',async t=>{
 // (Call 4132718f cut such an answer so the lesson would not cut in later. Cut, it sounded like a stop, and on the Doubao
 // models the cancel opened a caller turn that never ended: production 12-11, a reconnect each time.)
 let release;const gate=new Promise(resolve=>{release=resolve;});
 const lesson={available:true,prepare:async()=>{await gate;return {say:'电动车靠电池和电机跑，燃油车靠发动机烧油。'};}};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{lesson});t.after(()=>f.service.dispose());
 const audio=(id,value)=>f.event({type:'response.output_audio.delta',response_id:id,delta:Buffer.from(new Float32Array([value]).buffer).toString('base64')});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'我们讨论一下电动车和油车怎么选'});
 f.event({type:'response.output_audio.started',response_id:'own',tts_type:'default'});audio('own',.25);
 f.event({type:'response.function_call_arguments.done',response_id:'own',items:[{call_id:'lesson',name:'explain_on_board',arguments:JSON.stringify({topic:'电动车和油车怎么选'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.call'&&e.name==='explain_on_board')));
 modelSays(f,'own','我先说说我的看法：看你每天开多远、家里能不能装充电桩，','还有当地电价和油价，再看你更在意安静还是加油方便，这几样想清楚了基本就有答案。');
 audio('own',.5);
 release();
 await delay(300);
 assert(!f.audit.some(e=>e.type==='tool.delivered'&&e.name==='explain_on_board'),'the written lesson waits');
 assert(!f.upstream.sent.some(e=>e.type==='response.cancel'),'nothing is cancelled upstream');
 assert(!f.client.sent.some(e=>e.type==='audio.clear'),'V is not stopped on the phone');
 assert.equal(f.client.sent.filter(e=>e.type==='audio').length,2,"all of V's answer plays");
 assert(!heard(f).some(x=>x.includes('电动车靠电池和电机跑')),'the lesson is not read over V');
 f.event({type:'response.output_audio.done',response_id:'own'});f.event({type:'response.done',response:{id:'own',status:'completed'}});
 assert(await until(()=>heard(f).some(x=>x.includes('电动车靠电池和电机跑'))),'it follows once V has finished');
});

test('call 83315f5d: when no script can be written V answers the question itself instead of stopping',async t=>{
 const lesson={available:true,prepare:async()=>null};
 const f=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'我想看翠玉白菜，给我介绍一下吧'});
 f.call('explain_on_board',{topic:'翠玉白菜'},'lesson');
 assert(await until(()=>f.audit.some(e=>e.type==='lesson.unavailable')));
 const asked=f.upstream.sent.filter(e=>e.type==='conversation.item.create'&&e.item?.role==='user').map(e=>e.item.content[0].text);
 assert(asked.some(text=>/自己直接回答/u.test(text)&&text.includes('翠玉白菜')),'the question goes back to V to answer in its own words');
 assert(!f.client.sent.some(e=>e.type==='transcript'&&/没准备好/u.test(e.text??'')),'nothing is said about a script or a picture');
 f.call('explain_on_board',{topic:'翠玉白菜'},'again');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='again'&&e.result?.lessonUnavailable===true)),'asked for the tool again, it is told to answer itself');
});

test('the board for everyone: a guest caller gets the lesson tool only where the audience is all, and a lesson looks nothing up with a tool that caller was not given',async t=>{
 const lessonFor=audience=>({available:true,audience,prepare:async()=>({say:'好。'})});
 const closed=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson:lessonFor('owner'),unidentified:true});t.after(()=>closed.service.dispose());
 assert.equal(closed.upstream.sent.find(e=>e.type==='session.update').session.tools.some(tool=>tool.name==='explain_on_board'),false);
 const open=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson:lessonFor('all'),unidentified:true});t.after(()=>open.service.dispose());
 assert.equal(open.upstream.sent.find(e=>e.type==='session.update').session.tools.some(tool=>tool.name==='explain_on_board'),true);
});

test('a call says whether its V is ever handed a lesson\'s script: where it is not, the board may open a page of pictures on the question alone',async t=>{
 const lessonFor=audience=>({available:true,audience,prepare:async()=>({say:'好。'})});
 const scripted=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson:lessonFor('all')});t.after(()=>scripted.service.dispose());
 const guest=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson:lessonFor('owner'),unidentified:true});t.after(()=>guest.service.dispose());
 // (The answer is the same one that decides whether the lesson tool is offered.)
 for(const f of [scripted,guest])assert.equal(f.service.unscripted(f.reservation.voiceSessionId),!f.upstream.sent.find(e=>e.type==='session.update').session.tools.some(tool=>tool.name==='explain_on_board'));
 assert.deepEqual([scripted.service.unscripted(scripted.reservation.voiceSessionId),guest.service.unscripted(guest.reservation.voiceSessionId),guest.service.unscripted('no-such-call')],[false,true,false]);
});

test('call 9427aac1: with the board, a finished background task is told as one lesson written from its result; without a script it is said as before',async()=>{
 for(const works of [true,false]){
  const prepared=[];
  const lesson={available:true,prepare:async args=>{prepared.push(args);return works?{say:'大奇山在闭园，这次不去。第一天住芦茨村。'}:null;}};
  const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}),'grok',{lesson});
  f.call('delegate_to_v',{question:'排一个桐庐两天亲子行程'});await delay(5);const started=f.audit.find(x=>x.type==='backend.started'),text='## 桐庐两天\n'+'第一天芦茨村，第二天通天河。'.repeat(60);
  f.completeBackend(text);f.service.handleEvent({event:'chat',payload:{runId:started.runId,sessionKey:started.sessionKey,state:'final',message:{content:[{type:'text',text}]}}});await delay(250);
  assert.equal(prepared.length,1);assert.equal(prepared[0].result,true);assert.equal(prepared[0].reference,text);
  assert.equal(f.client.sent.filter(x=>x.type==='backend.result').length,1,'the report is still on screen');
  const speech=f.upstream.sent.filter(x=>x.item?.type==='force_message');assert.equal(speech.length,1);
  if(works){assert.equal(speech[0].item.content[0].text,'大奇山在闭园，这次不去。第一天住芦茨村。');assert(f.audit.some(e=>e.type==='backend.result-lesson'));}
  else assert(speech[0].item.content[0].text.includes('屏幕'));
  await f.service.dispose();
 }
});

test('call d9ea18f2: a voice that tells results in its own words is given the whole report, and the page takes the result as a new subject',async()=>{
 const subjects=[],prepared=[];
 const lesson={available:true,prepare:async args=>{prepared.push(args);return {say:'不该用到的讲稿。'};},subject:owner=>subjects.push(owner)};
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}),'grok',{lesson,traitsFor:model=>({...currentTraits(model),explains:'speech',callHandoff:true})});
 f.call('delegate_to_v',{question:'查下周去台北的机票'});await delay(5);const started=f.audit.find(x=>x.type==='backend.started'),text='## 下周机票\n'+'12/18 周五 510 元最便宜。'.repeat(40);
 f.completeBackend(text);f.service.handleEvent({event:'chat',payload:{runId:started.runId,sessionKey:started.sessionKey,state:'final',message:{content:[{type:'text',text}]}}});await delay(250);
 assert.equal(prepared.length,0,'no script is written for a voice that tells it itself');
 assert.deepEqual(subjects,[f.reservation.voiceSessionId]);
 const speech=f.upstream.sent.filter(x=>x.item?.type==='force_message').map(x=>x.item.content[0].text).join('');
 assert.match(speech,/12\/18 周五 510 元最便宜。12\/18/u,'the whole report, not its first lines');
 assert.doesNotMatch(speech,/详细的我放屏幕上了/u);
 await f.service.dispose();
});

test('the board for everyone: a Public caller and a signed-in Feishu account both get the lesson tool, and a lesson looks things up only with tools the caller has',async t=>{
 const lessonFor=audience=>{const prepared=[];return {prepared,available:true,audience,prepare:async args=>{prepared.push(args);return {say:'好。'};}};};
 // Public: only web_search and memory_search exist on its gateway.
 const invoked=[];
 const publicGateway={publicVoice:true,async request(method,params){if(method==='tools.invoke')invoked.push(params.name);
  if(method==='tools.catalog')return {groups:[{tools:[{id:'memory_search'},{id:'web_search'}]}]};return {ok:true,output:{content:[{type:'text',text:'结果'}]}};}};
 const lesson=lessonFor('all');
 const pub=await fixture(undefined,'grok',{lesson,unidentified:true,publicGateway,sessionKey:'voice:guest:'+'b'.repeat(64)});t.after(()=>pub.service.dispose());
 const session=pub.upstream.sent.find(e=>e.type==='session.update').session;
 assert(session.tools.some(tool=>tool.name==='explain_on_board'));
 pub.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲解一下今天英伟达的新闻'});
 pub.call('explain_on_board',{topic:'今天英伟达的新闻'},'lesson-public');
 assert(await until(()=>lesson.prepared.length===1));
 assert.deepEqual(invoked,['web_search'],'a lesson about today searches with the Public search tool');
 // A signed-in Feishu account (actor-scoped): the tool is offered under "all", not under "owner".
 for(const audience of ['owner','all']){
  const f=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson:lessonFor(audience),actorScoped:true});t.after(()=>f.service.dispose());
  assert.equal(f.upstream.sent.find(e=>e.type==='session.update').session.tools.some(tool=>tool.name==='explain_on_board'),audience==='all',audience);
 }
});

test('call 8a67bd27: a record Seeduplex refused is left out of the next call in the same session until it changes',async t=>{
 const record=async()=>'一条群消息';
 const make=async()=>{const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{loadContext:record,sessionKey:'agent:makaron:feishu:group:oc_refused'});t.after(()=>f.service.dispose());return f;};
 const first=await make();
 const created=first.upstream.sent.find(e=>e.type==='session.create'||e.type==='session.update');
 assert.match(JSON.stringify(created),/一条群消息/);
 first.upstream.emit('message',Buffer.from(JSON.stringify({type:'error',error:{code:'55000000'}})),false);
 assert(await until(()=>first.audit.some(e=>e.type==='call.provider-status'&&e.stage==='context-dropped')));
 const second=await make();
 assert(second.audit.some(e=>e.type==='call.record-skipped'));
 const opened=second.upstream.sent.find(e=>e.type==='session.create'||e.type==='session.update');
 assert.doesNotMatch(JSON.stringify(opened),/一条群消息/);
});

test('GPT Live 1.1 is offered only with a login and media stack, and is told nothing about tool schemas',async t=>{
 const wsModule={WebSocket:class{},WebSocketServer:class{on(){}handleUpgrade(){}close(){}}},gateway={request:async()=>({})};
 const off=createDirectVoiceService({gateway,wsModule,apiKeys:{seeduplex:'k'}});t.after(()=>off.dispose?.());
 assert.deepEqual(off.models().find(m=>m.id==='gpt-live-11'),{id:'gpt-live-11',label:'GPT Live 1.1',model:'gpt-live-1.1-codex',voice:'sol',voices:GPT_LIVE_VOICE_CHOICES,available:false,billing:'subscription',nativeTransport:'gateway-relay'});
 const on=createDirectVoiceService({gateway,wsModule,apiKeys:{},gptLive:{resolveAuth:async()=>({token:'t',accountId:'a'}),loadMedia:async()=>({}),voice:'maple'}});t.after(()=>on.dispose?.());
 const model=on.models().find(m=>m.id==='gpt-live-11');assert.equal(model.available,true);assert.equal(model.voice,'maple');
 assert.equal(on.models().find(m=>m.id==='seeduplex').available,false);
 assert.throws(()=>createDirectVoiceService({gateway,wsModule,gptLive:{resolveAuth:async()=>({}),loadMedia:async()=>({}),voice:'xiaohe'}}),/音色/u);
 const text=directInstructions([{id:'web_search',description:'搜索'}],'[00:01:00] 用户: 之前聊过扫地机器人','gpt-live-11',{surface:'phone'});
 assert.match(text,/^Delivery \(highest priority\): This is a live phone call[^\n]*Keep each turn short[^\n]*\n你是 V，/u);assert.match(text,/不说自己是 ChatGPT/u);assert.match(text,/电话接通时的上海时间：[^（]+（只表示接通那一刻/u);assert.match(text,/不提下面记录里的旧话题/u);assert.match(text,/之前聊过扫地机器人/u);
 assert.doesNotMatch(text,/timeoutSeconds|show_content\(|可直接执行的原生工具目录/u);
 // Who V is and how V thinks come from the shared persona; how to speak is this model's own, and short.
 assert.match(text,/\nIdentity:\nYou are a self-evolving AI partner/u);assert.match(text,/\nAgency and judgment:/u);assert.doesNotMatch(text,/Pacing policy|Human presence policy|Conversation style:|我想一下/u);
});

test('a call says which way it ended: the voice service closing it, or the page going away', async t => {
 const f = await fixture(undefined, 'seeduplex'); t.after(() => f.service.dispose());
 f.event({type: 'session.closed', reason: 'max_duration'});
 for (let attempt = 0; attempt < 100 && !f.audit.some(e => e.type === 'call.closed'); attempt++) await delay(5);
 assert.equal(f.audit.find(e => e.type === 'call.closed')?.why, 'provider-upstream-closed');
 assert.equal(f.audit.find(e => e.type === 'call.provider-status' && e.stage === 'upstream-closed')?.reason, 'max_duration');
 const g = await fixture(undefined, 'seeduplex'); t.after(() => g.service.dispose());
 g.client.emit('close', 1006);
 for (let attempt = 0; attempt < 100 && !g.audit.some(e => e.type === 'call.closed'); attempt++) await delay(5);
 assert.equal(g.audit.find(e => e.type === 'call.closed')?.why, 'client-closed:1006');
});

// Invented words; a loud phone speaker leaking V's reply back into the microphone.
for(const [name,options,playing,expectEcho] of [
 ['on the phone, while its reply still plays, V\'s own voice heard back is not the caller',{},true,true],
 ['once the reply has finished playing, the same words are the caller\'s',{},false,false],
 ['the echo guard can be switched off',{playbackEchoGuard:false},true,false],
])test(name,async t=>{
 const f=await fixture(undefined,'seeduplex',options);t.after(()=>f.service.dispose());
 const pcm=Buffer.alloc(8);pcm.writeFloatLE(.1,0);pcm.writeFloatLE(.2,4);
 f.event({type:'response.output_text.delta',response_id:'story',delta:'小船慢慢划到了对岸。'});
 f.event({type:'response.output_text.done',response_id:'story',text:'小船慢慢划到了对岸。'});
 f.event({type:'response.output_audio.started',response_id:'story'});f.event({type:'response.output_audio.delta',response_id:'story',delta:pcm.toString('base64')});
 f.event({type:'response.done',response:{id:'story',status:'completed'}});
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:playing})),false);
 f.event({type:'conversation.item.input_audio_transcription.started'});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'划到对岸'});
 f.event({type:'response.output_text.delta',response_id:'echo-answer',delta:'是的。'});
 f.event({type:'response.output_audio.started',response_id:'echo-answer'});f.event({type:'response.output_audio.delta',response_id:'echo-answer',delta:pcm.toString('base64')});
 const sent=f.client.sent;
 assert.equal(sent.some(e=>e.type==='input.speech.ignored'&&e.preservedResponseId==='story'),expectEcho);
 assert.equal(sent.some(e=>e.type==='audio.clear'),!expectEcho);
 assert.equal(sent.some(e=>e.type==='transcript'&&e.role==='user'),!expectEcho,'an echo is not shown as the caller speaking');
 assert.equal(sent.filter(e=>e.type==='audio').length,expectEcho?1:2);
 const userRows=f.audit.filter(e=>e.type==='transcript'&&e.role==='user');
 assert.equal(userRows.length,1,'the recognised words stay in the call log either way');assert.equal(userRows[0].playbackEcho===true,expectEcho);
 assert.equal(f.audit.some(e=>e.type==='input.playback-echo'),expectEcho);
 assert.equal(f.audit.some(e=>e.type==='input.playback-echo-reply'&&e.responseId==='echo-answer'),expectEcho);
});

test('a precise edit wins over a simultaneous duplicate explanation, without cancelling the next lesson',async t=>{
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const board=createBoardDirector({complete:async function*(){yield '{"ops":[{"op":"set","n":2,"value":"150元"}]}';},stream:{canvas:true},followUps:true});
 const assets=createAssetShelf({director:board});
 const pending=Promise.withResolvers(),prepares=[];
 const lesson={available:true,prepare:async({signal})=>{prepares.push(signal);return prepares.length===1?pending.promise:{say:'水受热会蒸发。'};}};
 const f=await fixture(undefined,'grok',{assets,boardDialogue:board.dialogue,lesson});t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 board.page(id,[{op:'scene',title:'价格'},{op:'put',block:{id:'price',t:'note',text:'199元'}}]);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'把价格改成150元'});
 f.call('explain_on_board',{topic:'改价格'},'early');
 assert(await until(()=>prepares.length===1));
 f.call('ask_board',{request:'改价格'},'edit');
 assert(await until(()=>prepares[0].aborted));
 pending.resolve({say:'旧价格199元。'});
 assert(await until(()=>f.audit.some(e=>e.type==='lesson.superseded-by-edit'&&e.callId==='early')));
 f.call('explain_on_board',{topic:'改价格'},'late');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='late'&&e.result?.cancelled)));
 assert.equal(prepares.length,1);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲讲水循环'});
 f.call('explain_on_board',{topic:'水循环'},'next');
 assert(await until(()=>prepares.length===2));
 assert.equal(prepares[1].aborted,false);
});

test('an invalid edit cannot be retried or redrawn by the model until the next human turn',async t=>{
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 let attempts=0,lessons=0;
 const board=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*(){
   attempts++;
   yield JSON.stringify({ops:[{op:'set',n:attempts===1?20:2,value:'新价格'}]});
 }});
 const assets=createAssetShelf({director:board});
 const lesson={available:true,prepare:async()=>{lessons++;return {say:'不应重画'};}};
 const f=await fixture(undefined,'grok',{assets,boardDialogue:board.dialogue,lesson});t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 board.page(id,[{op:'scene',title:'价格'},{op:'put',block:{id:'price',t:'note',text:'旧价格'}}]);
 const original=board.scene(id);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'请修改价格'});
 for (const [name,callId,args] of [['ask_board','first',{request:'改价格'}],['ask_board','retry',{request:'再试一次'}],
   ['explain_on_board','redraw',{topic:'再画一遍'}]]) {
   f.call(name,args,callId);
   assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===callId&&e.result?.error)));
 }
 assert.equal(attempts,1);assert.equal(lessons,0);assert.equal(board.scene(id),original);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'就是左侧那条，改为新价格'});
 f.call('ask_board',{request:'改第一条'},'clarify');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='clarify'&&e.result?.changed)));
 assert.equal(attempts,2);assert.equal(board.scene(id).blocks[0].text,'新价格');
});

test('board requests stay local to a display call and the current page reaches the voice without asking it to speak',async t=>{
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const board=createBoardDirector({complete:async function*(){yield '{"ops":[{"op":"set","n":2,"value":"新价格150元"},{"op":"ring","n":2}]}';},stream:{canvas:true},followUps:true});
 const assets=createAssetShelf({director:board});
 const f=await fixture(undefined,'grok',{assets,boardDialogue:board.dialogue});t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId, initial=f.upstream.sent.find(e=>e.type==='session.update').session;
 assert.equal(initial.tools.filter(tool=>tool.name==='ask_board').length,1);
 board.page(id,[{op:'scene',title:'价格'},{op:'put',block:{id:'price',t:'note',text:'月费199元'}}]);
 assert(await until(()=>f.upstream.sent.some(e=>e.type==='session.update'&&e.session.instructions?.includes('月费199元')),1500));
 assert(!f.upstream.sent.some(e=>e.type==='response.create'));
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'价格改为150元并圈出来'});
 f.call('ask_board',{request:'价格改为150元并圈出来'},'request');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.name==='ask_board')));
 const receipt=f.audit.find(e=>e.type==='tool.delivered'&&e.name==='ask_board').result;
 assert.match(receipt.result,/150元/u);
 assert.equal(receipt.visualOnly,true);
 assert.equal(receipt.ack,'圈好了。');
 assert(f.upstream.sent.some(e=>e.item?.call_id==='request'&&JSON.parse(e.item.output).visualOnly));
 assert.equal(f.upstream.sent.filter(e=>e.type==='response.create').length,1);
 assert.equal(board.state(id).scene.guide.ring,true);
 assert(!f.invocations.some(e=>e.name==='ask_board'||e.name==='delegate_to_v'));
 const off=await fixture(undefined,'grok',{assets,boardDialogue:board.dialogue,unidentified:true});t.after(()=>off.service.dispose());
 assert(!off.upstream.sent.find(e=>e.type==='session.update').session.tools.some(tool=>tool.name==='ask_board'));
 off.event({type:'conversation.item.input_audio_transcription.completed',transcript:'更改价格'});
 off.call('ask_board',{request:'改价格'},'invalid');
 assert(await until(()=>off.audit.some(e=>e.type==='tool.delivered'&&e.name==='ask_board'&&e.result?.error)));
 assert(!off.invocations.some(e=>e.name==='ask_board'));
});

test('an all-audience board gives each caller only their own page, without enlarging the gateway catalog',async t=>{
 const {boardDirectorFromEnv}=await import('../gpt-live-h5/board-director.mjs');
 const {createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const drafts=[],calls=[];
 const board=boardDirectorFromEnv({VOICE_BOARD:'1',VOICE_BOARD_API_KEY:'fixture',VOICE_BOARD_LESSON:'1'},{
  stream:{canvas:true},fetchImpl:async (_,{body})=>{
   const {messages}=JSON.parse(body);
   drafts.push(JSON.parse(messages[1].content).source);
   const content=JSON.stringify({edit:[{id:'notice',html:'<p>第二轮</p>'}]});
   return new Response('data: '+JSON.stringify({choices:[{delta:{content}}]})+'\n\ndata: [DONE]\n\n');
  },
 });
 const assets=board.shelf=createAssetShelf({director:board});
 assets.audience='all';
 const publicGateway={publicVoice:true,async request(method,params){
  if(method==='tools.catalog')return {groups:[{tools:[{id:'web_search'}]}]};
  if(method==='tools.invoke')calls.push(params.name);
  throw Error('unexpected gateway request');
 }};
 const callers=[{unidentified:true},{unidentified:true,publicGateway,sessionKey:'voice:guest:'+'d'.repeat(64)},
  {actorScoped:true,catalog:[]},{nativeRuntimeVersion:1},{}];
 const audio=await fixture(undefined,'grok',{surface:'speaker',assets,boardDialogue:board.dialogue});
 t.after(()=>audio.service.dispose());
 assert(!audio.upstream.sent.find(e=>e.type==='session.update').session.tools.some(tool=>tool.name==='ask_board'));
 const tests=[];
 for(const [i,caller] of callers.entries()){
  const f=await fixture(undefined,'grok',{...caller,assets,boardDialogue:board.dialogue});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  const names=f.upstream.sent.find(e=>e.type==='session.update').session.tools.map(t=>t.name);
  assert.equal(names.filter(name=>name==='ask_board').length,1);
  if(caller.unidentified){
   for(const name of ['exec','process','feishu_calendar','lark_read','memory_search'])assert(!names.includes(name),name);
   assert.equal(names.includes('web_search'),Boolean(caller.publicGateway));
  }
  board.page(id,[{op:'scene',title:'我的清单'},{op:'put',block:{id:'notice',t:'note',text:'本页资料'+i}}]);
  tests.push({f,id});
 }
 for(const [i,{f,id}] of tests.entries()){
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'把便签改成第二轮'});
  f.call('ask_board',{request:'把便签改成第二轮'},'own');
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='own')));
  const receipt=f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='own').result;
  assert.equal(receipt.changed,true,JSON.stringify(receipt));
  assert.match(JSON.stringify(board.scene(id)),/第二轮/u);
  assert.deepEqual(drafts.at(-1).match(/本页资料\d/gu),['本页资料'+i]);
  assert(!f.invocations.some(e=>e.name==='ask_board'));
  if(i===0)assert.equal(board.scene(tests[1].id).blocks[0].text,'本页资料1');
 }
 assert.equal(drafts.length,callers.length);
 assert.deepEqual(calls,[]);
});

test('on a model without callHandoff, a hang-up still stops what the call was making',async t=>{
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const board=createBoardDirector({complete:async function*(){yield '{"op":"none"}\n';},stream:{instructions:'',refine:op=>op,cue:true}}),assets=createAssetShelf({director:board});
 board.shelf=assets;
 let finish,aborted=false;const sends=[];
 const replyTarget={channel:'feishu',agentId:'makaron',sessionKey:'agent:makaron:feishu:group:oc_fixture',accountId:'lab',to:'oc_fixture'};
 const f=await fixture(async(args,method)=>{if(method==='send'){sends.push(args);return {messageId:'om_x'};}throw Error('must not use Gateway');},'grok',{assets,replyTarget,mediaCli:{forCall:async()=>({execute:(command,signal)=>new Promise((resolve,reject)=>{finish=resolve;signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason);});})})}});
 t.after(()=>f.service.dispose());
 const first=f.reservation.voiceSessionId;
 f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare '一只猫'",completionLine:'猫画好了。'},'make-cat');
 for(let i=0;i<200&&!finish;i++)await delay(5);
 await f.service.close(first,'requested');
 for(let i=0;i<200&&!aborted;i++)await delay(5);
 assert.equal(aborted,true);
 assert.equal(f.service.backgroundTaskCount(),0);
 assert.equal(sends.filter(x=>x.mediaUrl).length,0);
});

test('what a call was making when its connection was lost is finished where the call goes on; after a hang-up it is finished and sent to the conversation',async t=>{
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 for(const [why,lost] of [['redial',true],['requested',false]]){
  const board=createBoardDirector({complete:async function*(){yield '{"op":"none"}\n';},stream:{instructions:'',refine:op=>op,cue:true}}),assets=createAssetShelf({director:board});
  board.shelf=assets;
  let finish,aborted=false;const sends=[];
  const replyTarget={channel:'feishu',agentId:'makaron',sessionKey:'agent:makaron:feishu:group:oc_fixture',accountId:'lab',to:'oc_fixture'};
  const f=await fixture(async(args,method)=>{if(method==='send'){sends.push(args);return {messageId:'om_after_call'};}throw Error('must not use Gateway');},'grok',{assets,replyTarget,traitsFor:m=>({...currentTraits(m),callHandoff:true}),mediaCli:{forCall:async()=>({execute:(command,signal)=>new Promise((resolve,reject)=>{finish=resolve;signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason);});})})}});
  t.after(()=>f.service.dispose());
  const first=f.reservation.voiceSessionId;
  f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare '一只猫'",completionLine:'猫画好了。'},'make-cat');
  for(let i=0;i<200&&!finish;i++)await delay(5);
  assert.equal(assets.page(first).busy,true);
  await f.service.close(first,why);
  assert.equal(f.service.lostCall(first),lost);
  assert.equal(aborted,false,why);
  if(!lost){
   // Hung up: the release hold still counts it, and when it is made it goes to the call's conversation.
   assert.equal(f.service.backgroundTaskCount(),1);
   finish({media:{kind:'image',url:'https://cdn.example/cat.png'},content:[{type:'text',text:'ok'}]});
   for(let i=0;i<200&&!sends.some(x=>x.mediaUrl);i++)await delay(5);
   const media=sends.filter(x=>x.mediaUrl);assert.equal(media.length,1);assert.equal(media[0].mediaUrl,'https://cdn.example/cat.png');assert.equal(media[0].to,'oc_fixture');
   assert.equal(media[0].message,'电话里说的图做好了。');assert.match(media[0].idempotencyKey,/^voice-media:[0-9a-f]{32}$/u);
   assert(!f.audit.some(e=>e.type==='tool.media-cli'&&e.phase==='to-chat'),'sent once, after the call');
   assert(f.audit.some(e=>e.type==='tool.media-cli'&&e.phase==='after-call'&&e.ok===true));
   for(let i=0;i<200&&f.service.backgroundTaskCount();i++)await delay(5);
   assert.equal(f.service.backgroundTaskCount(),0);
   continue;
  }
  // Connected again: another session, on the same board.
  const again=await f.service.reserve({model:'grok',sessionKey:'agent:makaron:explicit:personal-fixture'}),second=again.voiceSessionId;
  assert.equal(board.adopt(second,first),true);
  const client=new EventEmitter();client.readyState=1;client.sent=[];client.send=raw=>client.sent.push(JSON.parse(raw));client.close=()=>{client.readyState=3;};
  f.service.upgrade({},client,Buffer.alloc(0),second,again.relayTicket);
  for(let i=0;i<200&&!client.sent.some(e=>e.type==='ready');i++)await delay(5);
  finish({media:{kind:'image',url:'https://cdn.example/cat.png'},content:[{type:'text',text:'ok'}]});
  for(let i=0;i<200&&assets.page(second).busy;i++)await delay(5);
  const [cat]=assets.page(second).assets;
  assert.equal(cat.state,'ready');assert.equal(cat.url,'https://cdn.example/cat.png');
  // And V there says it is done, in the words it left for it.
  for(let i=0;i<600&&!f.audit.some(e=>e.type==='execution.finished-told'&&e.voiceSessionId===second);i++)await delay(5);
  const told=f.audit.find(e=>e.type==='execution.finished-told'&&e.voiceSessionId===second);
  assert.equal(told?.status,'completed');assert.equal(told.ownWords,true);
 }
});

// Tianyi 12/08: 「做的图片、视频都可以默认传到群里面去。哪怕是语音V做的也传到对应的群或者私聊。」
// What V makes on the call goes to the entry's conversation as well as the screen, once, and only where the server mapped one.
function mediaToChatFixture({model='seedrealtime',replyTarget,traitsFor=currentTraits,send=async args=>({messageId:'om_media'}),sessionKey}={}){
 const sends=[];let made=0;
 const url=n=>`https://cdn.example/made-${n}.png`;
 return fixture(async(args,method)=>{if(method==='send'){sends.push(args);return send(args);}throw Error('must not use Gateway');},model,{
   apiKeys:{grok:'fixture-key',seeduplex:'fixture-key',seedrealtime:'fixture-key'},traitsFor,...(replyTarget?{replyTarget}:{}),sessionBound:true,sessionKey:sessionKey??replyTarget?.sessionKey,
   mediaCli:{sessionAccounts:true,forCall:async()=>({execute:async command=>({isError:false,media:{kind:/\bvideo\s/u.test(command)?'video':'image',url:/再看一眼/u.test(command)?url(made):url(++made)},content:[{type:'text',text:'ok'}],details:{status:'completed',exitCode:0}})})}})
  .then(f=>Object.assign(f,{sends,make:(id,command)=>model==='grok'?f.call('exec',{command},id):f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name:'exec',arguments:JSON.stringify({command})}]})}));
}
const groupTarget={channel:'feishu',agentId:'makaron',sessionKey:'agent:makaron:feishu:group:oc_media',accountId:'lab',to:'oc_media'};
const toChat=(f,id)=>f.audit.filter(e=>e.type==='tool.media-cli'&&e.phase==='to-chat'&&(!id||e.callId===id));
const chatUntil=async(check,n=400)=>{for(let i=0;i<n&&!check();i++)await delay(5);};

test('a picture or video SeedRealtime makes on the call also goes to the call\'s Feishu conversation, once each',async t=>{
 const f=await mediaToChatFixture({replyTarget:groupTarget});t.after(()=>f.service.dispose());
 f.make('make-cat',"makaron edit --image-model gpt-image-2.6-flare '一只猫'");
 await chatUntil(()=>toChat(f,'make-cat').length);
 assert.equal(f.sends.length,1);
 const [sent]=f.sends;
 assert.equal(sent.to,'oc_media');assert.equal(sent.sessionKey,groupTarget.sessionKey);assert.equal(sent.accountId,'lab');
 assert.equal(sent.mediaUrl,'https://cdn.example/made-1.png');assert.equal(sent.message,'电话里做的图。');
 assert.match(sent.idempotencyKey,/^voice-media:[0-9a-f]{32}$/u);
 assert.deepEqual(toChat(f,'make-cat').map(e=>[e.ok,e.reason]),[[true,undefined]]);
 // The screen still has it, as before.
 assert(f.client.sent.some(e=>e.type==='backend.result'&&e.text.includes('made-1.png')));
 // The same thing seen again (a progress question returns it) is not sent again; a new one is.
 f.make('look-again',"makaron edit --image-model gpt-image-2.6-flare '再看一眼'");
 await chatUntil(()=>toChat(f,'look-again').length);
 assert.equal(f.sends.length,1);assert.equal(toChat(f,'look-again')[0].reason,'already-sent');
 f.make('make-video',"makaron video create --image https://cdn.example/made-1.png '猫动起来'");
 await chatUntil(()=>toChat(f,'make-video').length);
 assert.equal(f.sends.length,2);assert.equal(f.sends[1].message,'电话里做的视频。');assert.notEqual(f.sends[1].idempotencyKey,sent.idempotencyKey);
});

test('a call with no mapped conversation sends nothing, and a model outside the call\'s backend link sends nothing',async t=>{
 // An entry the server maps no conversation for (no replySync; a public or unconfirmed caller has none either,
 // and reserve clears one): the screen only.
 const unbound=await mediaToChatFixture({sessionKey:'agent:makaron:feishu:group:oc_no_reply_sync'});t.after(()=>unbound.service.dispose());
 unbound.make('make-cat',"makaron edit --image-model gpt-image-2.6-flare '一只猫'");
 await chatUntil(()=>toChat(unbound,'make-cat').length);
 assert.equal(unbound.sends.length,0);assert.deepEqual(toChat(unbound).map(e=>[e.ok,e.reason]),[[false,'no-target']]);
 assert(unbound.client.sent.some(e=>e.type==='backend.result'&&e.text.includes('made-1.png')));
 // (Grok, retired, has no callHandoff.)
 const grok=await mediaToChatFixture({model:'grok',replyTarget:groupTarget});t.after(()=>grok.service.dispose());
 grok.make('make-cat',"makaron edit --image-model gpt-image-2.6-flare '一只猫'");
 await chatUntil(()=>toChat(grok,'make-cat').length);
 assert.equal(grok.sends.length,0);assert.equal(toChat(grok)[0].reason,'no-target');
 // An unidentified caller, even on an entry that would have one: reserve clears it, and nothing is made or sent.
 const guest=await fixture(async(args,method)=>{if(method==='send')assert.fail('a guest call sends nothing');return {ok:true};},'seedrealtime',{apiKeys:{seedrealtime:'fixture-key'},traitsFor:currentTraits,unidentified:true,replyTarget:groupTarget,sessionKey:groupTarget.sessionKey,
   mediaCli:{sessionAccounts:true,forCall:async()=>assert.fail('no media for a guest')}});t.after(()=>guest.service.dispose());
 guest.event({type:'response.function_call_arguments.done',items:[{call_id:'make-cat',name:'exec',arguments:JSON.stringify({command:"makaron edit --image-model gpt-image-2.6-flare '一只猫'"})}]});
 await delay(50);
 assert(!toChat(guest).length);
});

test('a failed or slow send to Feishu never holds up or breaks the call',async t=>{
 let release;const slow=new Promise(resolve=>{release=resolve;});
 const f=await mediaToChatFixture({replyTarget:groupTarget,send:async()=>{await slow;throw Error('feishu down');}});t.after(()=>{release();return f.service.dispose();});
 f.make('make-cat',"makaron edit --image-model gpt-image-2.6-flare '一只猫'");
 // V is given the result while the send is still out.
 await chatUntil(()=>f.audit.some(e=>e.type==='tool.media-cli'&&e.phase==='published'&&e.callId==='make-cat'));
 assert(f.audit.some(e=>e.type==='tool.media-cli'&&e.phase==='published'&&e.callId==='make-cat'));
 assert.equal(toChat(f,'make-cat').length,0);
 release();
 await chatUntil(()=>toChat(f,'make-cat').length);
 assert.deepEqual(toChat(f,'make-cat').map(e=>[e.ok,e.reason]),[[false,'send-failed']]);
 assert.equal(f.service.lostCall?.(f.reservation.voiceSessionId)??false,false);
 // Not sent: the same thing seen again tries once more.
 f.make('look-again',"makaron edit --image-model gpt-image-2.6-flare '再看一眼'");
 await chatUntil(()=>toChat(f,'look-again').length);
 assert.equal(f.sends.length,2);assert.equal(f.sends[1].mediaUrl,f.sends[0].mediaUrl);
});

test('all four models in the call\'s backend link send what V makes to the conversation',()=>{
 for(const model of ['seedrealtime','gemini-4-live','seeduplex','gpt-live-11'])assert.equal(currentTraits(model).callHandoff,true,model);
});

function fakeDirector(calls=[]){
 return createImprovShow({run:async args=>{
   calls.push(args);
   if(args[0]==='start')return {id:'a123',phase:'waiting',playerPath:'/director/player.html#a123.'+'x'.repeat(43)};
   if(args[0]==='direct')return {action:'send'};
   return {phase:'ended'};
 }});
}

test('improv tool joins a display call and steers its existing show without a gateway task',async t=>{
 const calls=[],improv=fakeDirector(calls);
 const f=await fixture(undefined,'grok',{improv});
 t.after(()=>{improv.close();return f.service.dispose();});
 assert(f.client.sent.find(v=>v.type==='ready').tools.includes('improv_live'));
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'给我们来场直播'})),false);
 f.call('improv_live',{action:'start',shot:'橘猫推开便利店的门'},'start');
 await delay(0);
 const show=f.client.sent.find(v=>v.type==='improv.live');
 assert.equal(show.action,'start');
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'街角跑来一只猫',item_id:'scene-2'});
 f.call('improv_live',{action:'direct',shot:'转向街角'},'steer');
 await delay(0);
 assert.deepEqual(calls.filter(c=>c[0]==='direct').map(c=>c.at(-1)),['转向街角']);
 assert.equal(f.invocations.some(v=>v?.tool==='improv_live'),false);
 const ordinary=await fixture();
 t.after(()=>ordinary.service.dispose());
 assert(!ordinary.client.sent.find(v=>v.type==='ready').tools.includes('improv_live'));
});

test('empty optional live arguments from a realtime model mean not given',async t=>{
 const calls=[],improv=fakeDirector(calls);
 const f=await fixture(undefined,'grok',{improv});
 t.after(()=>{improv.close();return f.service.dispose();});
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'开个直播'})),false);
 f.call('improv_live',{action:'start',shot:'橘猫推开便利店的门',caption:'',openingImage:'',imagePosition:0},'start');
 await delay(0);
 assert.equal(f.client.sent.find(v=>v.type==='improv.live')?.action,'start');
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'一只小橘猫跳上柜台',item_id:'scene-2'});
 f.call('improv_live',{action:'direct',shot:'小橘猫跳上柜台',caption:'小橘猫跳上柜台',openingImage:'',imagePosition:0},'steer');
 await delay(0);
 assert.deepEqual(calls.map(c=>c[0]),['start','direct']);
});

test('a transcript without a model tool call cannot start a show',async t=>{
 const calls=[],improv=fakeDirector(calls);
 const f=await fixture(undefined,'grok',{improv});
 t.after(()=>{improv.close();return f.service.dispose();});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'帮我开个直播吧。',item_id:'first'});
 await delay(3300);
 assert.equal(calls.length,0);
});

test('a spoken invitation can open on the picture selected in this call',async t=>{
 const {createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const assets=createAssetShelf({}), calls=[],improv=fakeDirector(calls);
 const f=await fixture(undefined,'grok',{assets,improv});
 t.after(()=>{improv.close();return f.service.dispose();});
 const owner=f.reservation.voiceSessionId, image='https://cdn.example/lighthouse.png';
 assets.add('different-call',{url:'https://cdn.example/other.png'});
 const say=text=>f.event({type:'conversation.item.input_audio_transcription.completed',transcript:text,item_id:'fixture-input'});
 const start=id=>f.call('improv_live',{action:'start',shot:'灯塔的光扫过港湾',openingImage:'current'},id);
 say('请用这张海报，然后开始一场直播好吗？');
 start('missing');
 await delay(0);
 assert(!f.client.sent.some(e=>e.type==='improv.live'));
 const first=assets.add(owner,{url:image});
 assets.add(owner,{url:'https://cdn.example/harbor.png'});
 assets.pick(owner,first.id);
 say('你可以用这张图开始一场直播吗？');
 start('with-image');
 await delay(0);
 assert.equal(calls.find(c=>c[0]==='start')?.at(-1),image);
 assert.equal(await assets.openingImage(owner,'a999'),'');
 assert.equal(await assets.openingImage(owner,'https://cdn.example/unlisted.png'),'');
 assets.pick(owner,'');
 assert.equal(await assets.openingImage(owner,'current'),'https://cdn.example/harbor.png');
});

for(const model of ['grok','seeduplex'])test(model+' dispatches creation using the admitted Feishu scope and explains insufficient credits without opening checkout',async t=>{
  const scopes=[];
  const mediaCli={sessionAccounts:true,async forCall({scope,authorize}){
    scopes.push(scope);
    return {execute:async()=>{
      await authorize();
      return {isError:true,accountIssue:{code:'insufficient_credits',message:'当前会话积分不足'},content:[{type:'text',text:'当前会话积分不足'}],details:{submission:'rejected'}};
    }};
  }};
  const f=await fixture(undefined,model,{mediaCli,sessionKey:'agent:makaron:feishu:group:oc_test',actorScoped:true,sessionBound:true});
  t.after(()=>f.service.dispose());
  const args={command:"makaron edit --image-model gpt-image-2.6-flare 'moon'"},id='session-credit';
  if(model==='grok')f.call('exec',args,id);
  else f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name:'exec',arguments:JSON.stringify(args)}]});
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===id)));
  assert.deepEqual(scopes,[{chat:'oc_test'}]);
  assert(!f.client.sent.some(e=>e.type==='backend.result'&&e.text.includes('topup')));
  assert.equal(f.audit.find(e=>e.type==='tool.delivered'&&e.callId===id).result.error,'当前会话积分不足');
  const result=f.audit.find(e=>e.type==='tool.delivered'&&e.callId===id).result;
  assert.equal(result.submission,'rejected');assert.match(result.instruction,/不自动重提/);
  assert.equal(f.invocations.length,0);
});

test('first media request provisions through the admitted session before using the new binding',async t=>{
  const scopes=[];
  const mediaCli={sessionAccounts:true,async forCall({scope,register,authorize}){
    return {execute:async(_command,signal)=>{
      await register(scope.chat,signal);
      await authorize();
      scopes.push(scope.chat);
      return {media:{kind:'image',url:'https://example.test/registered.png'},content:[{type:'text',text:'已生成'}]};
    }};
  }};
  const key='agent:makaron:feishu:direct:ou_new';
  const f=await fixture(undefined,'grok',{sessionKey:key,sessionBound:true,actorScoped:true,mediaCli});
  t.after(()=>f.service.dispose());
  f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare 'moon'"},'first');
  assert(await until(()=>f.invocations.some(x=>x.question)));
  const request=f.invocations.find(x=>x.question);
  assert.equal(request.sessionKey,key);assert.match(request.question,/只办理账号/);
  assert.deepEqual(scopes,[]);
  f.completeBackend('已完成会话账号绑定。');
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='first')));
  assert.deepEqual(scopes,['ou_new']);
  assert(f.client.sent.some(e=>e.type==='backend.result'&&e.text.includes('registered.png')));
});

test('a partial actor catalog cannot fall through to native Makaron exec',async t=>{
  const f=await fixture(undefined,'grok',{sessionKey:'agent:makaron:feishu:group:oc_test',sessionBound:true,actorScoped:true,catalog:['exec'],
    mediaCli:{sessionAccounts:true,forCall:()=>assert.fail('no media grant')}});
  t.after(()=>f.service.dispose());
  f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare 'moon'"},'denied');
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='denied')));
  assert.equal(f.invocations.length,0);
  assert.match(f.audit.find(e=>e.type==='tool.delivered').result.error,/未开放前台创作/);
});

test('a confirmation can open the exact picture the model selects from the call',async t=>{
 const {createAssetShelf,SELF_IMAGE}=await import('../gpt-live-h5/board-assets.mjs');
 const assets=createAssetShelf({standing:[SELF_IMAGE]}), calls=[],improv=fakeDirector(calls);
 const f=await fixture(undefined,'grok',{assets,improv});
 t.after(()=>{improv.close();return f.service.dispose();});
 const owner=f.reservation.voiceSessionId;
 const portrait=assets.add(owner,{url:'https://cdn.example/portrait.jpg',name:'巴黎巧克力店的小老板',from:'v'});
 const street=assets.add(owner,{url:'https://cdn.example/street.jpg',name:'巴黎巧克力店门口'});
 assets.visible(owner,[portrait.id,street.id]);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'是的。',item_id:'confirmed'});
 f.call('improv_live',{action:'start',shot:'开门营业',openingImage:portrait.id},'start');
 await delay(0);
 assert.deepEqual(calls.filter(c=>c[0]==='start').map(c=>c.at(-1)),['https://cdn.example/portrait.jpg']);
});
test('Doubao speaks in the voice the caller chose on the page; a dial without one, and a speaker, keep the default',async t=>{
 const output=f=>f.upstream.sent.find(e=>e.type==='session.create').session.audio.output.voice;
 const plain=await fixture(undefined,'seeduplex');t.after(()=>plain.service.dispose());
 assert.deepEqual(plain.service.models().find(m=>m.id==='seeduplex').voices,SEEDUPLEX_VOICE_CHOICES);
 assert.equal(plain.reservation.voice,'xiaohe');assert.equal(output(plain),SEEDUPLEX_VOICES.xiaohe);
 const chosen=await fixture(undefined,'seeduplex',{voice:'taozi'});t.after(()=>chosen.service.dispose());
 assert.equal(chosen.reservation.voice,'taozi');assert.equal(output(chosen),SEEDUPLEX_VOICES.taozi);
 assert(chosen.audit.some(e=>e.type==='call.created'&&e.voice==='taozi'));
 // A device record may name another model's voice: Doubao never used it, and a speaker still does not.
 const device=await fixture(undefined,'seeduplex',{voice:'eve',surface:'speaker'});t.after(()=>device.service.dispose());
 assert.equal(device.reservation.voice,'xiaohe');assert.equal(output(device),SEEDUPLEX_VOICES.xiaohe);
 // Not on the page's list: refused before a session exists (upstream it would open and stay silent).
 await assert.rejects(plain.service.reserve({model:'seeduplex',sessionKey:'agent:makaron:explicit:personal-fixture',voice:'sol'}),/豆包音色/u);
});

test('the cached waiting line is in the default voice: a call in another Doubao voice waits quietly',async t=>{
 const {TOOL_PROGRESS_LINES}=await import('./tool-start-audio.mjs');
 const PROGRESS=TOOL_PROGRESS_LINES.map((text,i)=>({text,pcm:Buffer.alloc(240,i+1),source:'cached-native-tool-progress',sha256:'fixture-'+i}));
 for(const [voice,spoken] of [[undefined,true],['vv',false]]){
  let finish;
  const f=await fixture(()=>new Promise(resolve=>{finish=resolve;}),'seeduplex',{toolProgressClips:PROGRESS,voice});
  t.after(()=>f.service.dispose());
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'mem',name:'memory_search',arguments:JSON.stringify({query:'项目'})}]});
  for(let i=0;i<100&&!finish;i++)await delay(2);
  assert.equal(f.service.progressNotice(f.reservation.voiceSessionId,0),spoken);
  assert.equal(f.client.sent.some(e=>e.type==='audio'&&e.source==='cached-native-tool-progress'),spoken);
  finish({ok:true,output:{answer:'V Voice'}});
 }
});

test('the owner entry hands the media runner an owner scope; other sessions keep their own binding',async t=>{
 const scopes=[];
 const media={sessionAccounts:true,forCall:async({scope})=>{scopes.push(scope);return {execute:async()=>({content:[{type:'text',text:'ok'}]})};}};
 for(const ownerMedia of [true,false]){
  const f=await fixture(async()=>{throw Error('must not use Gateway');},'grok',{mediaCli:media,ownerMedia,sessionKey:'agent:makaron:feishu:group:oc_room'});t.after(()=>f.service.dispose());
  f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare 'x'"},'media-'+ownerMedia);
  await until(()=>scopes.length===(ownerMedia?1:2));
 }
 assert.deepEqual(scopes,[{chat:'oc_room',owner:true},{chat:'oc_room'}]);
});

// Call efecdf3d (11-25): "把这个视频发到我跟艾瑞特和你的那个群" went to send_task_updates; its bare refusal
// read as "ask to confirm", and after "是的，去发吧" V said it was sending with nothing started.
test('a send this call cannot forward points to delegate_to_v instead of a bare refusal or a silent accept',async t=>{
 const sends=[];
 const f=await fixture(async(args,method)=>{if(method==='send'){sends.push(args);return {messageId:'om-'+sends.length};}return {ok:true};},'grok',{sessionKey:'agent:makaron:feishu:group:oc_room'});
 t.after(()=>f.service.dispose());
 const output=id=>JSON.parse(f.upstream.sent.find(x=>x.item?.call_id===id).item.output);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'你这样吧，然后把这个视频发到我跟艾瑞特和你的那个群里面吧？'});
 f.call('send_task_updates',{},'elsewhere');await delay(5);
 const refused=output('elsewhere');
 assert.match(refused.error,/尚未要求/);assert.match(refused.error,/delegate_to_v/);assert.match(refused.error,/不要再问一遍确认/);
 // The call's own group, but nothing in the background to forward: no silent "accepted".
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'把这个视频发到群里吧'});
 f.call('send_task_updates',{},'bound');await delay(5);
 const nothing=output('bound');
 assert.equal(nothing.sent,false);assert.equal(nothing.taskRunning,false);assert.match(nothing.instruction,/delegate_to_v/);assert.equal(sends.length,0);
 // With a backend task it still subscribes as before, without the hand-off instruction.
 f.call('delegate_to_v',{question:'调研后发群'},'job');for(let n=0;n<100&&!f.audit.some(e=>e.type==='backend.started');n++)await delay(2);
 f.call('send_task_updates',{},'with-task');await delay(5);
 const subscribed=output('with-task');
 assert.equal(subscribed.accepted,true);assert.equal(subscribed.instruction,undefined);
 f.completeBackend('完成');await delay(50);
});

// Someone in the room speaks while V's speech still plays on the phone (the voice model generated it
// well ahead of playback and believes V has finished). With a floor judge, its answer waits for the
// judgement: not said to V and it is dropped and the speech plays on; said to V, or no judgement in
// time, and it replaces the speech as before.
async function speechOverPlayback(t,floorJudge,{judgeMs=2000,tool=false,playing=true,heard='我也要我也要'}={}){
 const lesson={available:true,prepare:async()=>({say:'海豚用回声找鱼，声音碰到鱼会弹回来。'})};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{lesson,floorJudge,speechYield:{decisionMs:3000,addressedMs:10000,minRemainingMs:2000,judgeMs}});t.after(()=>f.service.dispose());
 const seconds=n=>Buffer.alloc(48000*n).toString('base64');
 // The lesson: asked for, written, and read out by V (generated far faster than it plays).
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲讲海豚怎么找鱼'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-call',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
 assert(await until(()=>f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&/海豚/u.test(e.text))));
 f.event({type:'response.output_audio.started',response_id:'lesson',tts_type:'chat_tts_text'});f.event({type:'response.output_audio.delta',response_id:'lesson',delta:seconds(6)});
 f.event({type:'response.done',response:{id:'lesson',status:'completed'}});
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:playing})),false);
 f.event({type:'conversation.item.input_audio_transcription.started'});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:heard});
 f.event({type:'response.created',response:{id:'reply'}});
 if(tool){f.event({type:'response.function_call_arguments.done',items:[{call_id:'side-call',name:'web_search',arguments:JSON.stringify({query:'我也要'})}]});}
 else{
  f.event({type:'response.output_text.delta',response_id:'reply',delta:'好呀，一起听。'});
  f.event({type:'response.output_audio.started',response_id:'reply'});f.event({type:'response.output_audio.delta',response_id:'reply',delta:seconds(1)});
 }
 const audio=()=>f.client.sent.filter(e=>e.type==='audio');
 return {f,audio,cleared:()=>f.client.sent.some(e=>e.type==='audio.clear'),released:()=>f.client.sent.some(e=>e.type==='input.speech.ignored'&&e.preservedResponseId==='lesson')};
}
test('floorOverSpeech: words over V\'s own answer (no script) wait for the judge; not for V, V plays on',async t=>{
 for(const [over,paced] of [[true,false],[false,false],[true,true]]){
  const asked=[];
  const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{floorJudge:async input=>{asked.push(input);return {toV:false,ms:3};},
   speechYield:{decisionMs:3000,addressedMs:10000,minRemainingMs:2000,judgeMs:2000},traitsFor:model=>({...currentTraits(model),...(over?{floorOverSpeech:true}:{}),...(paced?{providerTurnEvents:true}:{})})});
  t.after(()=>f.service.dispose());
  const seconds=n=>Buffer.alloc(48000*n).toString('base64');
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'海豚怎么找鱼'});
  f.event({type:'response.created',response:{id:'answer'}});
  f.event({type:'response.output_text.delta',response_id:'answer',delta:'海豚用回声找鱼，声音碰到鱼会弹回来。'});
  f.event({type:'response.output_audio.started',response_id:'answer'});for(let i=0;i<24;i++)f.event({type:'response.output_audio.delta',response_id:'answer',delta:seconds(0.25)});
  f.event({type:'response.done',response:{id:'answer',status:'completed'}});
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  f.event({type:'conversation.item.input_audio_transcription.started'});
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'爸爸你看这个'});
  await delay(30);
  // (Paced, as Ultra's audio is: most of the answer is still waiting to be sent when the model is done with it.)
  assert.equal(asked.length,over?1:0,over?`the judge weighs words over any of V\'s speech${paced?', paced too':''}`:'without the trait, only a script is weighed');
  if(over){
   assert.equal(f.client.sent.some(e=>e.type==='audio.clear'),false,'V is not cut');
   assert(f.client.sent.some(e=>e.type==='input.speech.ignored'&&e.preservedResponseId==='answer'),'the phone plays on');
  }
 }
});
test('captionsWithAudio: V\'s words reach the phone with their audio, not when the model writes them',async t=>{
 for(const captions of [true,false]){
  const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{traitsFor:model=>({...currentTraits(model),providerTurnEvents:true,...(captions?{captionsWithAudio:true}:{})})});
  t.after(()=>f.service.dispose());
  const seconds=n=>Buffer.alloc(48000*n).toString('base64');
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲讲海豚'});
  f.event({type:'response.created',response:{id:'answer'}});
  f.event({type:'response.output_text.delta',response_id:'answer',delta:'海豚用回声找鱼。'});
  f.event({type:'response.output_audio.started',response_id:'answer'});for(let i=0;i<24;i++)f.event({type:'response.output_audio.delta',response_id:'answer',delta:seconds(0.25)});
  f.event({type:'response.output_text.delta',response_id:'answer',delta:'它们一群一起围着鱼。'});
  await delay(30);
  const shown=()=>f.client.sent.filter(e=>e.type==='transcript'&&e.role==='assistant').map(e=>e.text).join('');
  assert.match(shown(),/海豚用回声找鱼/u);
  assert.equal(/围着鱼/u.test(shown()),!captions,captions?'the next words wait for the audio before them':'without the trait, as before');
  assert(f.audit.some(e=>e.type==='transcript'&&/围着鱼/u.test(e.text)),'the log has them at once');
 }
});
test('"go on" said over V\'s script (with V\'s own words heard back) lets it play on, unjudged',async t=>{
 const asked=[];
 const {f,audio,cleared,released}=await speechOverPlayback(t,async input=>{asked.push(input);return {toV:true,ms:3};},{heard:'好，海豚用回声找鱼。你继续说呀。'});
 await delay(20);
 assert.equal(asked.length,0,'nothing for the judge to weigh');
 assert.equal(cleared(),false,'the script is not cut');assert.equal(released(),true,'the phone plays on');
 assert.deepEqual(audio().map(e=>e.responseId),['lesson']);
 assert(f.audit.some(e=>e.type==='floor.judged'&&e.outcome==='dropped'&&e.reason==='go-on'));
});
test('a script the judge stopped is kept by the service: "接着讲" says the rest on any model (SeedDuplex here)',async t=>{
 const {f,cleared}=await speechOverPlayback(t,async()=>({toV:true,ms:3}),{heard:'等一下，先别讲了'});
 await delay(20);
 assert.equal(cleared(),true);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'好了，你接着讲吧'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-again',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='lesson.resumed'&&e.callId==='lesson-again')));
 assert.equal(f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit'&&/海豚/u.test(e.text)).length,2,'the same script said again, none written');
});
test('"go on" with something else asked goes to the judge',async t=>{
 const asked=[];
 const {cleared}=await speechOverPlayback(t,async input=>{asked.push(input);return {toV:true,ms:3};},{heard:'你接着讲，讲慢一点'});
 await delay(20);
 assert.equal(asked.length,1);assert.equal(cleared(),true);
});
test('speech over V judged not said to V: the answer is dropped and the speech plays on',async t=>{
 const asked=[];
 const {f,audio,cleared,released}=await speechOverPlayback(t,async input=>{asked.push(input);return {toV:false,ms:3};});
 await delay(20);
 assert.equal(asked.length,1);assert.equal(asked[0].heard,'我也要我也要');assert.match(asked[0].said+asked[0].ahead,/海豚/u);
 assert.equal(cleared(),false,'the speech is not cut');assert.equal(released(),true,'the phone plays on');
 assert.deepEqual(audio().map(e=>e.responseId),['lesson'],'the answer never reaches the phone');
 assert(!f.client.sent.some(e=>e.type==='transcript'&&e.role==='assistant'&&/一起听/u.test(e.text)));
 // More of the same answer, after the judgement: dropped too.
 f.event({type:'response.output_audio.delta',response_id:'reply',delta:Buffer.alloc(960).toString('base64')});
 assert.deepEqual(audio().map(e=>e.responseId),['lesson']);
 assert(f.audit.some(e=>e.type==='floor.judged'&&e.toV===false&&e.responseId==='lesson'&&e.outcome==='dropped'&&e.heard==='我也要我也要'));
 assert(f.audit.some(e=>e.type==='floor.dropped'&&e.kind==='audio'));
 // The page is told which line was not for V.
 assert(f.client.sent.some(e=>e.type==='input.speech.ignored'&&e.reason==='not-addressed'&&e.text==='我也要我也要'));
 // Someone speaks again over the lesson: what is left of the dropped answer stays dropped either way.
 f.event({type:'conversation.item.input_audio_transcription.started'});
 f.event({type:'response.output_audio.delta',response_id:'reply',delta:Buffer.alloc(960).toString('base64')});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'你为什么这样讲'});
 await delay(20);
 assert.deepEqual(audio().map(e=>e.responseId),['lesson']);
 // The judge is told of the lesson, not of the dropped answer's words (11/25: they stood in for it),
 // and before it of the request and of the line passed over, not of that line alone.
 assert.equal(asked.length,2);assert.match(asked[1].said+asked[1].ahead,/海豚/u);assert.doesNotMatch(asked[1].said+asked[1].ahead,/一起听/u);
 assert.deepEqual(asked[0].recent.map(turn=>turn.text),['讲讲海豚怎么找鱼']);
 assert.deepEqual(asked[1].recent.map(turn=>turn.text),['讲讲海豚怎么找鱼','我也要我也要']);
 // Once the speech has played out, the model is heard again.
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
 f.event({type:'response.created',response:{id:'later'}});f.event({type:'response.output_audio.started',response_id:'later'});
 f.event({type:'response.output_audio.delta',response_id:'later',delta:Buffer.alloc(960).toString('base64')});
 assert.deepEqual(audio().map(e=>e.responseId),['lesson','later']);
});
test('speech over V judged said to V: the speech stops at once and the answer follows',async t=>{
 let answer;const judged=new Promise(resolve=>answer=resolve);
 const {f,audio,cleared,released}=await speechOverPlayback(t,()=>judged);
 await delay(10);
 assert.deepEqual(audio().map(e=>e.responseId),['lesson'],'nothing of the answer before the judgement');assert.equal(cleared(),false);
 answer({toV:true,ms:400});await delay(10);
 assert.equal(f.client.sent.find(e=>e.type==='audio.clear')?.reason,'addressed','stopped by the judgement, not by the answer');
 assert.equal(f.client.sent.find(e=>e.type==='audio.clear')?.retiredResponseId,'lesson');
 assert.deepEqual(audio().map(e=>e.responseId),['lesson','reply']);assert.equal(cleared(),true);assert.equal(released(),false);
 // More of the speech still on its way from upstream is not played again.
 f.event({type:'response.output_audio.delta',response_id:'lesson',delta:Buffer.alloc(960).toString('base64')});
 assert.deepEqual(audio().map(e=>e.responseId),['lesson','reply']);
 assert(f.client.sent.some(e=>e.type==='transcript'&&e.role==='assistant'&&/一起听/u.test(e.text)));
 assert(f.audit.some(e=>e.type==='floor.judged'&&e.outcome==='cut'&&e.toV===true&&e.ms===400));
});
for(const [name,judge] of [
 ['a judge that does not answer in time',()=>new Promise(()=>{})],
 ['a judge that fails',async()=>{throw Error('judge down');}],
 ['a judge with no clear answer',async()=>({toV:null,ms:1500})],
])test(name+' leaves the voice model\'s answer to go through',async t=>{
 const {f,audio,cleared}=await speechOverPlayback(t,judge,{judgeMs:30});
 await delay(80);
 assert.deepEqual(audio().map(e=>e.responseId),['lesson','reply']);assert.equal(cleared(),true);
 assert(!f.client.sent.some(e=>e.type==='input.speech.ignored'&&e.reason));
});
test('a tool call answering speech not said to V is answered as ignored, never run',async t=>{
 const {f}=await speechOverPlayback(t,async()=>({toV:false,ms:3}),{tool:true});
 await delay(20);
 assert(!f.client.sent.some(e=>e.type==='tool.call'&&e.name==='web_search'),'nothing is started for it');
 assert(!f.invocations.some(args=>args?.name==='web_search'));
 const answered=f.upstream.sent.filter(e=>JSON.stringify(e).includes('side-call'));
 assert(answered.some(e=>JSON.stringify(e).includes('ignored')),'the model gets its answer');
});
test('with nothing still playing there is nothing to judge',async t=>{
 let asked=0;
 const {audio,cleared}=await speechOverPlayback(t,async()=>{asked++;return {toV:false};},{playing:false});
 await delay(10);
 assert.equal(asked,0);assert.deepEqual(audio().map(e=>e.responseId),['lesson','reply']);assert.equal(cleared(),true);
});
test('speech the model says itself is left to the model, as before',async t=>{
 let asked=0;
 const f=await fixture(undefined,'seeduplex',{floorJudge:async()=>{asked++;return {toV:false};}});t.after(()=>f.service.dispose());
 f.event({type:'response.created',response:{id:'answer'}});
 f.event({type:'response.output_audio.started',response_id:'answer',tts_type:'default'});f.event({type:'response.output_audio.delta',response_id:'answer',delta:Buffer.alloc(48000*6).toString('base64')});
 f.event({type:'response.done',response:{id:'answer',status:'completed'}});
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
 f.event({type:'conversation.item.input_audio_transcription.started'});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'我也要我也要'});
 f.event({type:'response.created',response:{id:'reply'}});f.event({type:'response.output_audio.started',response_id:'reply',tts_type:'default'});
 f.event({type:'response.output_audio.delta',response_id:'reply',delta:Buffer.alloc(960).toString('base64')});
 await delay(10);
 assert.equal(asked,0);assert.deepEqual(f.client.sent.filter(e=>e.type==='audio').map(e=>e.responseId),['answer','reply']);
});
test('V\'s own voice heard back over a lesson is not judged, and nothing the model does for it plays',async t=>{
 let asked=0;
 const lesson={available:true,prepare:async()=>({say:'海豚用回声找鱼，声音碰到鱼会弹回来。'})};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{lesson,floorJudge:async()=>{asked++;return {toV:true};}});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲讲海豚怎么找鱼'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-call',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
 assert(await until(()=>f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&/海豚/u.test(e.text))));
 f.event({type:'response.output_audio.started',response_id:'lesson',tts_type:'chat_tts_text'});f.event({type:'response.output_audio.delta',response_id:'lesson',delta:Buffer.alloc(48000*6).toString('base64')});
 f.event({type:'response.done',response:{id:'lesson',status:'completed'}});
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
 f.event({type:'conversation.item.input_audio_transcription.started'});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'弹回来'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'echo-call',name:'web_search',arguments:JSON.stringify({query:'海豚'})}]});
 await delay(20);
 assert.equal(asked,0);assert(!f.client.sent.some(e=>e.type==='audio.clear'));
 assert(!f.client.sent.some(e=>e.type==='tool.call'&&e.name==='web_search'));
 assert(f.upstream.sent.some(e=>JSON.stringify(e).includes('echo-call')&&JSON.stringify(e).includes('ignored')),'answered as ignored at once, not left to go through later');
});

test('Seeduplex exposes revisable input captions without persisting or admitting a partial turn', async t => {
  const audit = [], f = await fixture(undefined, 'seeduplex', {audit: event => audit.push(event)});
  t.after(() => f.service.dispose());
  const input = (suffix, item_id, fields = {}) => f.event({type:'conversation.item.input_audio_transcription.' + suffix, item_id, ...fields});
  input('started', 'a'); input('delta', 'a', {delta:'月香'}); input('delta', 'a', {delta:'月相'});
  input('started', 'b'); input('delta', 'a', {delta:'过期'}); input('delta', 'b', {delta:'上弦'});
  input('failed', 'a'); input('completed', 'b', {text:'上弦月'});
  input('delta', 'b', {delta:'已定稿'}); input('started', 'c'); input('delta', 'c', {delta:'待确认'}); input('failed', 'c');
  assert.deepEqual(f.client.sent.filter(e => e.type === 'input.caption').map(e => e.text), ['月香','月相','','上弦','','待确认','']);
  assert.deepEqual(audit.filter(e => e.type === 'transcript' && e.role === 'user').map(e => e.text), ['上弦月']);
});

test('a second goodbye and a change of mind race safely with the TV playback receipt', async t => {
 for (const stays of [true, false]) {
  let decide;
  const endingJudge = () => new Promise(resolve => { decide = resolve; });
  const f = await fixture(undefined, 'seeduplex', {endingJudge});
  t.after(() => f.service.dispose());
  await nativeEnd(f);
  nativeFarewellAudio(f, 'bye');
  assert(await until(() => f.client.sent.some(e => e.type === 'end.after-playback')));
  f.event({type:'conversation.item.input_audio_transcription.completed', transcript:stays ? '拜拜。拜拜。' : '等一下，我还有问题。'});
  assert(await until(() => decide));
  f.client.emit('message', Buffer.from(JSON.stringify({type:'playback.drained', callId:'native-end'})), false);
  assert.equal(f.client.readyState, 1);
  decide({stays:stays ? 1 : 0});
  if (stays) assert(await until(() => f.audit.some(e => e.type === 'call.closed' && e.why === 'end-played')));
  else {
   assert(await until(() => f.client.sent.some(e => e.type === 'end.cancelled')));
   assert.equal(f.client.readyState, 1);
  }
 }
});

// What the caller types is their turn whatever model speaks (capabilities.mjs, typedInput).
test('a typed message reaches a speech-only model as the caller\'s own speech, captioned once with the typed words',async t=>{
 const said=[];
 const f=await fixture(undefined,'seeduplex',{typedSpeech:async(text,{speaker})=>{said.push({text,speaker});return Buffer.alloc(1280,1);}});t.after(()=>f.service.dispose());
 const typed='查一下 https://example.test/fixture 这个链接';
 const giving=f.service.steer(f.reservation.voiceSessionId,{mode:'steer',text:typed});
 // (The empty turn before it: Doubao reads history added mid-call from the turn after next.)
 for(let i=0;i<100&&!f.upstream.sent.some(e=>e.type==='input_audio_buffer.commit');i++)await delay(2);
 f.event({type:'input_audio_buffer.committed'});f.event({type:'response.done'});
 const result=await giving;
 assert.deepEqual(result,{ok:true,forwardedToVoice:true,queued:false});
 assert.equal(said.length,1);assert.equal(said[0].text,typed);assert.notEqual(said[0].speaker,SEEDUPLEX_VOICES.xiaohe,'never in V\'s own voice');
 const sent=f.upstream.sent,commit=sent.findLastIndex(e=>e.type==='input_audio_buffer.commit');
 assert.equal(sent.filter(e=>e.type==='input_audio_buffer.commit').length,2);
 assert(sent.slice(0,sent.findIndex(e=>e.type==='input_audio_buffer.commit')).some(e=>e.type==='conversation.item.create'&&e.items?.[0]?.content?.[0]?.text?.endsWith(typed)),'its exact words come before the empty turn');
 assert(sent.slice(0,commit).some(e=>e.type==='input_audio_buffer.append'));
 assert(!sent.some(e=>e.type==='response.create'));
 f.event({type:'conversation.item.input_audio_transcription.started'});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'查一下 HTTPS example 点 test'});
 assert.deepEqual(f.client.sent.filter(e=>e.type==='transcript'&&e.role==='user').map(e=>e.text),[typed]);
 assert(f.audit.some(e=>e.type==='typed.speech'&&e.sent===true&&e.whole===true&&e.chars===typed.length));
});

test('a typed message that cannot be said is reported to the caller, not silently dropped',async t=>{
 const f=await fixture(undefined,'seeduplex',{typedSpeech:async()=>{throw Error('fixture refusal');}});t.after(()=>f.service.dispose());
 const giving=f.service.steer(f.reservation.voiceSessionId,{mode:'steer',text:'你好'});
 for(let i=0;i<100&&!f.upstream.sent.some(e=>e.type==='input_audio_buffer.commit');i++)await delay(2);
 f.event({type:'input_audio_buffer.committed'});f.event({type:'response.done'});
 const result=await giving;
 assert.equal(result.ok,false);assert.match(result.error,/没有送到 V/u);
 assert(!f.upstream.sent.some(e=>e.type==='input_audio_buffer.append'));assert(f.audit.some(e=>e.type==='typed.speech-failed'));
 const off=await fixture(undefined,'seeduplex',{typedSpeech:null});t.after(()=>off.service.dispose());
 assert.equal((await off.service.steer(off.reservation.voiceSessionId,{mode:'steer',text:'你好'})).ok,false);
 assert(!off.client.sent.some(e=>e.type==='transcript'&&e.role==='user'),'nothing is shown as sent when it was not');
});

test('a question typed right after adding a picture reaches V after what is in the picture does',async t=>{
 const {createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const assets=createAssetShelf({see:async()=>{await delay(60);return {name:'形状图',see:'左边蓝色方块，右边红色圆',parts:[]};}});
 const f=await fixture(undefined,'grok',{assets});t.after(()=>f.service.dispose());
 assets.add(f.reservation.voiceSessionId,{url:'https://cdn.example/fixture-upload.png',name:'我上传的参考图',source:'upload'});
 const typed='我发的图里有什么？';
 await f.service.steer(f.reservation.voiceSessionId,{mode:'steer',text:typed});
 const sent=f.upstream.sent.map(e=>JSON.stringify(e));
 const seen=sent.findIndex(e=>e.includes('左边蓝色方块')),asked=sent.findIndex(e=>e.includes(typed));
 assert(seen>=0,'what the picture shows reached V');assert(asked>seen,'and before the question about it');
 assert.deepEqual(f.client.sent.filter(e=>e.type==='transcript'&&e.role==='user').map(e=>e.text),[typed]);
});

test('a picture a lesson draws is made with the call\'s image model',async t=>{
 const {createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const assets=createAssetShelf({}),commands=[];
 const f=await fixture(async()=>{throw Error('must not use Gateway');},'grok',{assets,mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:true,content:[{type:'text',text:'fixture: not made'}]};}})}});
 t.after(()=>f.service.dispose());
 assets.make(f.reservation.voiceSessionId,{prompt:'一只在雪地里的小狐狸',caption:'小狐狸',aspect:'4:3'});
 for(let i=0;i<100&&!commands.length;i++)await delay(5);
 assert.equal(commands.length,1);assert.match(commands[0],/^makaron edit --image-model gpt-image-2\.6-flare --aspect 4:3 '一只在雪地里的小狐狸'$/u);
});

test('SeedRealtime holds a single snapshot across the question, then a live frame supersedes it',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  const photo=Buffer.from('photo'), live=Buffer.from('live');
  const frames=()=>f.upstream.sent.filter(e=>e.type==='input_image_buffer.append');
  assert.equal(f.service.sendImage(id,photo,{still:true}),true);
  for(let i=0;i<100 && frames().length<2;i++)await delay(10);
  assert.deepEqual(frames().map(e=>e.image),[photo,photo].map(v=>v.toString('base64')));
  const selected=Buffer.from('next picture');
  assert.equal(f.service.sendImage(id,selected,{still:true}),true);
  for(let i=0;i<100 && frames().at(-1).image!==selected.toString('base64');i++)await delay(10);
  assert.equal(frames().at(-1).image,selected.toString('base64'));
  // The first live frame can arrive inside the half-second rate limit.
  f.service.sendImage(id,live);
  await delay(550);
  assert.equal(f.service.sendImage(id,live),true);
  const count=frames().length;
  await delay(550);
  assert.equal(frames().length,count);
  assert.equal(frames().at(-1).image,live.toString('base64'));
});

test('SeedRealtime presents a late question before its answer without delaying voice playback',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  assert.equal(f.reservation.voice,'zh_female_xiaohe_jupiter_bigtts');
  assert.equal(f.upstream.sent.find(e=>e.type==='session.create').session.audio.output.voice,f.reservation.voice);
  const id='question';
  const rows=()=>f.client.sent.filter(e=>e.type==='transcript').map(e=>[e.role,e.text]);
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:id});
  f.event({type:'response.created',question_id:id});
  f.event({type:'response.output_text.delta',question_id:id,delta:'听得见'});
  f.event({type:'response.output_audio.delta',delta:Buffer.alloc(960).toString('base64')});
  f.event({type:'response.output_text.done',question_id:id,text:'听得见。'});
  assert.equal(f.client.sent.filter(e=>e.type==='audio').length,1);
  assert.deepEqual(rows(),[]);
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:id,text:'听得见吗？'});
  assert.deepEqual(rows(),[['user','听得见吗？'],['assistant','听得见'],['assistant','听得见。']]);
});

test('SeedRealtime replaces the live caption with one final row and preserves a newer draft',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const asr=(phase,item_id,text)=>f.event({type:'conversation.item.input_audio_transcription.'+phase,item_id,text});
  const captions=()=>f.client.sent.filter(e=>e.type==='input.caption').map(e=>e.text);
  asr('delta','first','第一');
  asr('delta','second','下一');
  asr('completed','first','第一句');
  assert.equal(captions().at(-1),'下一');
  asr('completed','second','下一句');
  assert.equal(captions().at(-1),'');
  assert.deepEqual(f.client.sent.filter(e=>e.type==='transcript'&&e.role==='user'&&e.final).map(e=>e.text),['第一句','下一句']);
  asr('delta','third','可能');
  asr('failed','third');
  assert.equal(captions().at(-1),'');
});

test('SeedRealtime sends JPEG and microphone to one session, only a provider cancellation the caller\'s words confirm clears playback',async t=>{
  const forbidden=()=>assert.fail('legacy interruption or asset path used');
  const f=await fixture(undefined,'seedrealtime',{
    apiKeys:{seedrealtime:'test',seeduplex:'test'},
    speakerRouting:{reserve:forbidden,close(){},has:()=>false},
    nativeInterrupt:forbidden,floorJudge:forbidden,
    assets:{available:true,audience:'all',watch:()=>()=>{},context:()=>'',digest:()=>[]}
  });
  t.after(()=>f.service.dispose());
  assert.equal(f.reservation.providerTurnEvents,true);
  // The phone holds V's speech for the caller as it does for SeedDuplex (the service's own policy).
  assert.equal(f.reservation.nativePlaybackPolicy,'courtesy');
  const creation=f.upstream.sent.find(e=>e.type==='session.create');
  assert.equal(creation.session.model,'1.3.0.0');
  assert.deepEqual(creation.extension.video,{frame_format:'JPEG',frame_rate:2});
  assert.equal(creation.extension.extra.enable_proactive_speak,false);
  const jpeg=Buffer.from([255,216,255,217]);
  assert.equal(f.service.sendImage('another-owner',jpeg),false);
  assert.equal(f.service.sendImage(f.reservation.voiceSessionId,jpeg),true);
  assert.equal(f.service.sendImage(f.reservation.voiceSessionId,jpeg),false);
  const frame=f.upstream.sent.find(e=>e.type==='input_image_buffer.append');
  assert(frame.frame_id && frame.event_id);
  assert.equal(frame.image,jpeg.toString('base64'));
  f.client.emit('message',Buffer.alloc(960,12),true);
  await delay(45);
  assert(f.upstream.sent.some(e=>e.type==='input_audio_buffer.append'&&Buffer.from(e.audio,'base64').includes(12)));
  const question_id='spoken-turn',delta=Buffer.alloc(960).toString('base64');
  f.event({type:'response.created',question_id});
  const audio=()=>f.event({type:'response.output_audio.delta',question_id,response_id:'synthesis-turn',delta});
  audio();
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'other-turn',transcript:'嗯'});
  f.client.emit('message',Buffer.from(JSON.stringify({type:'barge-in'})),false);
  assert.equal(f.client.sent.filter(e=>e.type==='audio.clear').length,0);
  assert(f.client.sent.some(e=>e.type==='transcript'&&e.text==='嗯'));
  const cancel=()=>f.event({type:'response.canceled',question_id});
  await delay(450); // (the microphone frame above is no longer a voice in the uplink)
  cancel(); audio(); cancel();
  // The cancel alone is not the caller: what is on the phone plays until their words confirm it.
  assert.equal(f.client.sent.filter(e=>e.type==='audio.clear').length,0);
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'barge'});
  f.event({type:'conversation.item.input_audio_transcription.delta',item_id:'barge',delta:'等一下我想问'});
  assert.equal(f.client.sent.filter(e=>e.type==='audio.clear').length,1);
  assert.equal(f.client.sent.filter(e=>e.type==='audio').length,1);
  assert(!f.upstream.sent.some(e=>e.type==='response.cancel'));
  f.event({type:'response.created',question_id:'next'});
  f.event({type:'response.output_audio.delta',question_id:'next',delta});
  f.event({type:'response.done',question_id:'next'});
  assert(f.client.sent.some(e=>e.type==='audio.done'&&e.responseId==='next'));
  await f.service.close(f.reservation.voiceSessionId);
  assert.equal(f.service.sendImage(f.reservation.voiceSessionId,jpeg),false);
});

test('a live camera frame waits while the caller\'s audio arrives late; a chosen photo does not',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId,jpeg=Buffer.from([255,216,255,217]);
  const frames=()=>f.upstream.sent.filter(e=>e.type==='input_image_buffer.append').length;
  f.client.emit('message',Buffer.alloc(960),true);
  assert.equal(f.service.sendImage(id,jpeg),true);
  assert.equal(frames(),1);
  await delay(450);
  assert.equal(f.service.sendImage(id,jpeg),false,'audio 450 ms late: the frame waits');
  assert.equal(frames(),1);
  assert.equal(f.audit.filter(e=>e.stage==='frame-yield').length,1);
  // A gap the frame's own upload explains (600 ms for a 7 KB frame at 96 kbit/s) is not a full uplink.
  await delay(80);
  assert.equal(f.service.sendImage(id,jpeg,{uploadMs:600}),true,'530 ms gap, 600 ms upload: taken');
  assert.equal(f.service.sendImage(id,jpeg,{uploadMs:20}),false,'the same gap behind a quick upload: it waits');
  f.client.emit('message',Buffer.alloc(960),true);
  await delay(600);
  f.client.emit('message',Buffer.alloc(960),true);
  await delay(80);
  f.client.emit('message',Buffer.alloc(960),true);
  assert.equal(f.service.sendImage(id,jpeg),true,"audio on time again, after the model's 500 ms frame gap");
  assert.equal(frames(),3);
  await delay(450);
  assert.equal(f.service.sendImage(id,jpeg,{still:true}),true,'a chosen photo is taken even with audio late');
});

test('on the App, SeedRealtime hears silence from the caller until its greeting has played; the web is unchanged',async t=>{
  const loud=Buffer.alloc(960);for(let i=0;i<loud.length;i+=2)loud.writeInt16LE(i%4?6000:-6000,i);
  const heard=f=>f.upstream.sent.filter(e=>e.type==='input_audio_buffer.append').some(e=>Buffer.from(e.audio,'base64').some(byte=>byte!==0));
  const say=async f=>{for(let i=0;i<6;i++){f.client.emit('message',loud,true);await delay(25);}};
  const app=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},nativeRuntimeVersion:1});
  t.after(()=>app.service.dispose());
  app.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);
  await say(app);
  assert.equal(heard(app),false,'V\'s greeting leaking back on the phone is not heard');
  app.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  await say(app);
  assert.equal(heard(app),false);
  app.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  await say(app);
  assert.equal(heard(app),true,'after the greeting the caller is heard');
  const web=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>web.service.dispose());
  web.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);
  await say(web);
  assert.equal(heard(web),true,'the web page filters echo itself and is heard throughout');
});

test('a SeedRealtime reply that continues the question after a cancel keeps its words and tool calls',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const question_id='asked',delta=Buffer.alloc(960).toString('base64');
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:question_id,question_id,transcript:'查一下再画'});
  f.event({type:'response.created',question_id});
  f.event({type:'response.output_text.delta',question_id,response_id:'first-voice',delta:'我查一下'});
  f.event({type:'response.output_audio.delta',question_id,response_id:'first-voice',delta});
  f.event({type:'response.canceled',question_id});
  // A late piece of the canceled reply is still dropped.
  f.event({type:'response.output_text.delta',question_id,response_id:'first-voice',delta:'官网'});
  // Upstream continues the same question in a new reply after the tool result.
  f.event({type:'response.created',question_id:'continuation'});
  f.event({type:'response.output_text.delta',question_id,response_id:'second-voice',delta:'我按官网画一张'});
  f.event({type:'response.output_text.done',question_id,response_id:'second-voice',text:'我按官网画一张'});
  f.event({type:'response.output_audio.delta',question_id,response_id:'second-voice',delta});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'clock',name:'current_time',arguments:'{}'}]});
  assert(await until(()=>f.client.sent.some(e=>e.type==='tool.call'&&e.name==='current_time')));
  const said=f.client.sent.filter(e=>e.type==='transcript'&&e.role==='assistant').map(e=>e.text).join('');
  assert.match(said,/我按官网画一张/);
  assert.doesNotMatch(said,/官网$/);
  assert.equal(f.client.sent.filter(e=>e.type==='audio').length,2);
});

test('a SeedRealtime turn the caller trails off in is closed after two quiet seconds, an ordinary pause is not',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const commits=()=>f.upstream.sent.filter(e=>e.type==='input_audio_buffer.commit').length;
  const loud=Buffer.alloc(960);for(let i=0;i<loud.length;i+=2)loud.writeInt16LE(i%4?6000:-6000,i);
  const talk=async ms=>{const timer=setInterval(()=>f.client.emit('message',loud,true),20);await delay(ms);clearInterval(timer);};
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'ask'});
  // A 1.5 s pause in the middle of the sentence is still the caller's.
  await talk(500);await delay(1500);await talk(500);
  await delay(1600);
  assert.equal(commits(),0);
  // Past two seconds of quiet the model is asked to answer what was said, once.
  await delay(900);
  assert.equal(commits(),1);
  // The model answers what it has.
  f.event({type:'response.created',question_id:'ask'});
  f.event({type:'response.done',question_id:'ask'});
  await delay(600);
  assert.equal(commits(),1);
  // A turn the model closes itself needs nothing, nor does a round with no voice in it.
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'next'});
  await talk(300);
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'next',transcript:'好的'});
  await delay(800);
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'noise'});
  await delay(2600);
  assert.equal(commits(),1);
  // The model cancels its own reply and a turn opens on silence at once: closed as well.
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'noise',transcript:''});
  f.event({type:'response.created',question_id:'self'});
  f.event({type:'response.canceled',question_id:'self'});
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'after-cancel'});
  await delay(1600);
  assert.equal(commits(),1);
  await delay(900);
  assert.equal(commits(),2);
  // Nobody spoke into that turn: V does not ask for words that were never said (call 6462905b, 12/02).
  const asked=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit'&&/再说一遍/u.test(e.text)).length;
  await delay(4500);
  assert.equal(asked(),0);
});

test('V\'s own SeedRealtime lines wait until the caller is done, and a result cut off at its first word is said again once',async t=>{
  const sent=[];
  const bridge=new SeedRealtimeBridge({instructions:'',inputSampleRate:16000,onAudio(){}},{createWebSocket:async()=>{throw Error('unused');},apiKey:'k'});
  bridge.socket={readyState:1,bufferedAmount:0,send:raw=>sent.push(JSON.parse(raw)),close(){}};
  bridge.ready=true;
  const clock=setInterval(()=>bridge.tick(),20);
  t.after(()=>{clearInterval(clock);bridge.close();});
  const said=()=>sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
  const loud=Buffer.alloc(640);for(let i=0;i<loud.length;i+=2)loud.writeInt16LE(i%4?6000:-6000,i);
  const talk=async ms=>{const timer=setInterval(()=>bridge.sendAudio(loud),20);await delay(ms);clearInterval(timer);};
  bridge.receive({type:'conversation.item.input_audio_transcription.started',item_id:'talking'});
  const talking=talk(900);
  await delay(200);
  bridge.adoptBackgroundTool('video','做个视频');
  bridge.completeBackgroundTool('video',{result:'五秒视频做好了，在屏幕上。'},{spokenText:'五秒视频做好了，在屏幕上。'});
  await talking;
  assert.deepEqual(said(),[]);
  // The caller's turn ends and the model answers it first.
  bridge.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'talking',transcript:'你在等的时候'});
  bridge.receive({type:'response.created',question_id:'talking'});
  await delay(300);
  assert.deepEqual(said(),[]);
  bridge.receive({type:'response.done',question_id:'talking'});
  await delay(1000);
  assert.deepEqual(said(),['五秒视频做好了，在屏幕上。']);
  // The caller starts to talk just as it begins: it is said again once, never a third time.
  bridge.receive({type:'response.created',question_id:'host'});
  bridge.receive({type:'response.output_audio.delta',question_id:'host',response_id:'host-voice',delta:Buffer.alloc(640).toString('base64')});
  bridge.receive({type:'response.canceled',question_id:'host'});
  const caller=(item,words)=>{bridge.receive({type:'conversation.item.input_audio_transcription.started',item_id:item});bridge.receive({type:'conversation.item.input_audio_transcription.completed',item_id:item,transcript:words});};
  caller('cut','等一下');
  await delay(1000);
  assert.equal(said().length,2);
  bridge.receive({type:'response.created',question_id:'host-again'});
  bridge.receive({type:'response.canceled',question_id:'host-again'});
  caller('cut-again','我说完了吗');
  await delay(1000);
  assert.equal(said().length,2);
  // A lesson script stopped by the caller is not started over.
  bridge.adoptBackgroundTool('lesson','讲讲彩虹');
  const script='彩虹是阳光在小水滴里折射、反射再折射形成的。'.repeat(6);
  bridge.completeBackgroundTool('lesson',{result:script},{spokenText:script,displayedFullResult:true});
  await delay(100);
  assert.equal(said().at(-1),script);
  bridge.receive({type:'response.created',question_id:'lesson'});
  bridge.receive({type:'response.canceled',question_id:'lesson'});
  caller('stop-lesson','好了我知道了');
  await delay(2500);
  assert.equal(said().filter(text=>text===script).length,1);
});

test('hanging up during a SeedRealtime handshake settles the pending call',async ()=>{
  const socket=new EventEmitter();
  socket.close=()=>socket.emit('close',1000);
  const bridge=new SeedRealtimeBridge({},{createWebSocket:async()=>socket});
  const pending=bridge.connect();
  await delay(0);
  bridge.close();
  await assert.rejects(pending,/通话已结束/);
});

test('SeedRealtime resumes the original dialog on a transient network failure',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  f.upstream.emit('close',1006);
  for(let i=0;i<50 && !f.client.sent.some(e=>e.type==='provider.recovered');i++)await delay(10);
  assert(f.client.sent.some(e=>e.type==='provider.recovered'));
  assert(f.peers.some(ws=>ws.sent.some(e=>e.type==='session.create' && e.session.id==='fixture-dialog')));
});

test('SeedRealtime offers the shared lesson and delivers the script as a single spoken result',async t=>{
  const script={say:'小火龙用火，杰尼龟用水。'};
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson:{available:true,audience:'all',prepare:async()=>script}});
  t.after(()=>f.service.dispose());
  const creation=f.upstream.sent.find(e=>e.type==='session.create');
  assert(creation.session.tools.some(tool=>tool.name==='explain_on_board'));
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson',name:'explain_on_board',arguments:JSON.stringify({topic:'宝可梦的属性'})}]});
  for(let i=0;i<100&&!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text===script.say);i++)await delay(10);
  assert.equal(f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit'&&e.text===script.say).length,1);
  assert(!f.client.sent.some(e=>e.type==='transcript'&&e.text===script.say));
  f.event({type:'response.created',question_id:'narration'});
  f.event({type:'response.output_audio.delta',delta:Buffer.alloc(640).toString('base64')});
  assert.equal(f.client.sent.filter(e=>e.type==='transcript'&&e.text===script.say).length,1);
});

test('attaching a photo after an answer waits for a new question, and only the latest picture goes upstream',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  f.event({type:'response.created',question_id:'old-question'});
  f.event({type:'response.done',question_id:'old-question'});
  const id=f.reservation.voiceSessionId, frames=()=>f.upstream.sent.filter(e=>e.type==='input_image_buffer.append');
  for(const label of ['old','new'])assert.equal(f.service.sendImage(id,Buffer.from(label),{still:true}),true);
  await delay(550);
  assert.equal(frames().length,0);
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'new-question'});
  assert.deepEqual(frames().map(e=>e.image),[Buffer.from('new').toString('base64')]);
});

test('a SeedRealtime tool call without ids waits for the caller words still being transcribed',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'new-request'});
  // Proactive speaking: the reply and its call arrive before the words are final.
  f.event({type:'response.created',question_id:'new-request'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'early',name:'current_time',arguments:'{}'}]});
  await delay(25);
  assert(!f.client.sent.some(e=>e.type==='tool.call'));
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'new-request',transcript:'几点了？'});
  assert(await until(()=>f.client.sent.some(e=>e.type==='tool.call')));
  const order=f.client.sent.filter(e=>e.type==='tool.call'||e.type==='transcript'&&e.role==='user').map(e=>e.type);
  assert.deepEqual(order,['transcript','tool.call']);
});

test('SeedRealtime delivers a tool call after the matching user transcript and returns parallel results as one batch',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const question_id='spoken-question';
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:question_id});
  f.event({type:'response.function_call_arguments.done',question_id,items:['first','second'].map(call_id=>({call_id,name:'current_time',arguments:'{}'}))});
  assert(!f.client.sent.some(e=>e.type==='tool.call'));
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:question_id,transcript:'几点了？'});
  await delay(25);
  const results=f.upstream.sent.filter(e=>e.type==='conversation.item.create'&&e.items[0]?.role==='tool');
  assert.equal(results.length,1);
  assert.deepEqual(results[0].items.map(i=>i.call_id),['first','second']);
});


test('both Doubao transports offer the same tools and schemas to the same identity',async t=>{
  const media={forCall:async()=>({execute:async()=>({isError:true,content:[{type:'text',text:'fixture'}]})})};
  for(const unidentified of [false,true]){
    const catalog=[];
    for(const model of ['seeduplex','seedrealtime']){
      const f=await fixture(undefined,model,{unidentified,apiKeys:{seeduplex:'test',seedrealtime:'test'},lesson:{available:true,audience:'all'},mediaCli:media});
      t.after(()=>f.service.dispose());
      const tools=f.upstream.sent.find(e=>e.type==='session.create').session.tools;
      // (The same arguments and types; SeedRealtime's prompt is described shorter, capabilities.mjs shortToolCalls.)
      const shape=parameters=>JSON.parse(JSON.stringify(parameters,(key,value)=>key==='description'?undefined:value));
      catalog.push(tools.map(({name,parameters})=>({name,parameters:shape(parameters)})).sort((a,b)=>a.name.localeCompare(b.name)));
    }
    assert.deepEqual(catalog[1],catalog[0]);
    assert.equal(catalog[0].some(tool=>tool.name==='create_visual'),!unidentified);
  }
});

test('create_visual holds the original tool call through rendering and presentation',async t=>{
  let finish, executions=0;
  const rendering=new Promise(resolve=>{finish=resolve;});
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},
    mediaCli:{forCall:async()=>({execute:async()=>{executions++;return rendering;}})}});
  t.after(()=>{finish({});return f.service.dispose();});
  const tools=f.upstream.sent.find(e=>e.type==='session.create').session.tools;
  assert(tools.some(tool=>tool.name==='create_visual'));
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'art',transcript:'画一个桌面机器人'});
  f.event({type:'response.function_call_arguments.done',question_id:'art',items:[
    {call_id:'render',name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'桌面机器人，有两排灯'})}
  ]});
  assert(await until(()=>executions===1));
  const receipts=()=>f.upstream.sent.flatMap(e=>e.items??[]).filter(item=>item.call_id==='render');
  await delay(1150);
  assert.equal(receipts().length,0);
  finish({isError:false,media:{kind:'image',url:'https://cdn.test/robot.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}});
  assert(await until(()=>receipts().length===1));
  const result=JSON.parse(receipts()[0].content[0].text);
  assert.equal(result.presentation.shown,true);
  assert.equal(result.media.url,'https://cdn.test/robot.png');
  assert.equal(executions,1);
});

test('SeedRealtime is offered creation calls short enough to come out within its second',async t=>{
  const {SHORT_CALL_EXEC_ROUTE}=await import('./media-cli-policy.mjs');
  const media={forCall:async()=>({execute:async()=>({isError:true,content:[{type:'text',text:'fixture'}]})})};
  const described={};
  for(const model of ['seeduplex','seedrealtime']){
    const f=await fixture(undefined,model,{apiKeys:{seeduplex:'test',seedrealtime:'test'},mediaCli:media});
    t.after(()=>f.service.dispose());
    const tools=f.upstream.sent.find(e=>e.type==='session.create').session.tools;
    described[model]={exec:tools.find(tool=>tool.name==='exec').description,prompt:tools.find(tool=>tool.name==='create_visual').parameters.properties.prompt.description,images:tools.find(tool=>tool.name==='create_visual').parameters.properties.images.description};
  }
  assert(described.seedrealtime.exec.includes(SHORT_CALL_EXEC_ROUTE));
  assert.match(described.seedrealtime.prompt,/40 字以内/u);
  assert.match(described.seedrealtime.images,/第二张[^]*a1、a2/u);
  assert.doesNotMatch(described.seeduplex.images,/第二张/u);
  // (Since 12/03 every model with create_visual is told to make and change pictures with it: SeedDuplex wrote edits by hand into exec and they were refused.)
  assert(described.seeduplex.exec.includes(SHORT_CALL_EXEC_ROUTE));
  assert.doesNotMatch(described.seeduplex.prompt,/40 字以内/u);
});

test('a picture the caller pointed at and the model left out of create_visual is put in',async t=>{
  // (Call of 12/02 01:04: V's own look and "the second one" were left out, and all was made from words.)
  const {createAssetShelf,SELF_IMAGE}=await import('../gpt-live-h5/board-assets.mjs');
  const assets=createAssetShelf({standing:[SELF_IMAGE]});assets.available=true;assets.audience='all';
  const commands=[];
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},assets,
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:true,content:[{type:'text',text:'fixture: not submitted'}]};}})}});
  t.after(()=>f.service.dispose());
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'q1',transcript:'可以做一张你在玩 PS5 的图片吗？'});
  f.event({type:'response.function_call_arguments.done',question_id:'q1',items:[{call_id:'c1',name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'V 在客厅玩 PS5'})}]});
  // (No look-up here gives V's picture an address: the command that would use it is refused, not made from words.)
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='c1')));
  assert(f.audit.some(e=>e.stage==='reference-filled'));
  assert.match(f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='c1').result.error,/V 自己的形象/u);
  assert.equal(commands.length,0);
  // Named by the model itself: left as it is.
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'q2',transcript:'画一只橘猫'});
  f.event({type:'response.function_call_arguments.done',question_id:'q2',items:[{call_id:'c2',name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'一只橘猫'})}]});
  assert(await until(()=>commands.length===1));
  assert.doesNotMatch(commands[0],/--image /u);
  assert.equal(f.audit.filter(e=>e.stage==='reference-filled').length,1);
  // "The second one" made into a video: the model named only V's look, and the picture made in the call is used.
  const owner=f.reservation.voiceSessionId;
  const first=assets.add(owner,{kind:'image',url:'https://cdn.example/1.png',source:'made',from:'v'}),second=assets.add(owner,{kind:'image',url:'https://cdn.example/2.png',source:'made',from:'v'});
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'q3',transcript:'好的，第二张做一个5秒的小视频。'});
  f.event({type:'response.function_call_arguments.done',question_id:'q3',items:[{call_id:'c3',name:'create_visual',arguments:JSON.stringify({kind:'video',prompt:'激烈地打游戏',images:'["v"]'})}]});
  assert(await until(()=>commands.length===2));
  assert(commands[1].includes('https://cdn.example/2.png'),commands[1]);
  assert(!commands[1].includes('https://cdn.example/1.png'));
  assert.ok(first.id&&second.id);
});

test('a lookup in the middle of a creation request carries the caller\'s words back with its result',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},
    mediaCli:{forCall:async()=>({execute:async()=>({isError:true,content:[{type:'text',text:'fixture'}]})})}});
  t.after(()=>f.service.dispose());
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'q1',transcript:'查一下那台机器人叫什么，'});
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'q2',transcript:'再按官网的样子画一张'});
  f.event({type:'response.function_call_arguments.done',question_id:'q2',items:[{call_id:'look',name:'current_time',arguments:'{}'},{call_id:'mem',name:'memory_search',arguments:JSON.stringify({query:'机器人'})}]});
  const result=id=>f.upstream.sent.flatMap(e=>e.items??[]).find(item=>item.call_id===id);
  assert(await until(()=>result('mem')));
  const wrapped=JSON.parse(result('mem').content[0].text);
  assert.equal(wrapped.original_request,'查一下那台机器人叫什么，再按官网的样子画一张');
  assert.ok(wrapped.result);
  assert.equal(JSON.parse(result('look').content[0].text).original_request,undefined);
});

test('a whole number sent as text is accepted by shared argument validation',async t=>{
  const calls=[];
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},mediaCli:{forCall:async()=>({
    execute:async command=>{calls.push(command);return {isError:true,content:[{type:'text',text:'fixture: not submitted'}]};}
  })}});
  t.after(()=>f.service.dispose());
  const args={command:"makaron video create --video-model fal-h3-max --script '黄色纸飞机掠过天空'",timeoutSeconds:'120'};
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'做一段黄色纸飞机的视频'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'clip',name:'exec',arguments:JSON.stringify(args)}]});
  assert(await until(()=>calls.length===1));
  assert.equal(calls[0],args.command);
});

test('SeedRealtime context stays V\'s own notes: no injected user turns, screen updates merged while busy',async()=>{
  const {SeedRealtimeBridge}=await import('./seedrealtime-provider.mjs');
  const sent=[];
  const bridge=new SeedRealtimeBridge({instructions:'屏幕：无',inputSampleRate:16000},{createWebSocket:async()=>{throw Error('unused');},apiKey:'k'});
  bridge.socket={readyState:1,bufferedAmount:0,send:raw=>sent.push(JSON.parse(raw)),close(){}};
  bridge.ready=true;
  const items=()=>sent.filter(e=>e.type==='conversation.item.create').flatMap(e=>e.items);
  // A finished background task is spoken; only a longer written result is noted, as V.
  bridge.adoptBackgroundTool('task','讲讲火山');
  bridge.completeBackgroundTool('task',{result:'完整的一大段结果'},{spokenText:'简短结论'});
  assert.deepEqual(items().map(i=>i.role),['assistant']);
  assert(sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text==='简短结论'));
  // Screen changes while V is answering: one note with the latest state, after the answer.
  bridge.responseActive=true;
  bridge.updateTerminalContext('屏幕：a1','屏幕：无',{notice:'屏幕素材通知'});
  bridge.updateTerminalContext('屏幕：a1 a2','屏幕：a1',{notice:'屏幕素材通知'});
  assert.equal(items().length,1);
  bridge.responseActive=false;
  await delay(1100);
  assert.equal(items().length,2);
  assert.equal(items()[1].role,'assistant');
  assert.match(items()[1].content[0].text,/a1 a2/);
  assert.equal(bridge.request.instructions,'屏幕：a1 a2');
  bridge.close();
});

test('a made picture goes up on the board without waiting for the conversation row\'s receipt',async t=>{
 // (A page showing the board has no conversation row to acknowledge; the receipt then waited out its
 // whole timeout before the board was told the picture was ready.)
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const board=createBoardDirector({complete:async function*(){yield '{"op":"none"}\n';},stream:{instructions:'',refine:op=>op,cue:true}}),assets=createAssetShelf({director:board});
 board.shelf=assets;
 const f=await fixture(async()=>{throw Error('must not use Gateway');},'grok',{assets,autoContentAck:false,contentAckTimeoutMs:3000,
   mediaCli:{forCall:async()=>({execute:async()=>({isError:false,media:{kind:'image',url:'https://cdn.example/fixture-cat.jpg'},content:[{type:'text',text:'ok'}],details:{status:'completed',timings:{generateMs:9000,storeMs:1200,bytes:350000,format:'jpg'}}})})}});
 t.after(()=>f.service.dispose());
 const owner=f.reservation.voiceSessionId;
 f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare '一只猫'"},'make-cat');
 for(let i=0;i<200&&assets.page(owner).assets[0]?.state!=='ready';i++)await delay(5);
 assert.equal(assets.page(owner).assets[0]?.state,'ready','on the board well before the 3 s receipt timeout');
 assert(!f.audit.some(e=>e.type==='tool.media-cli'&&e.phase==='published'),'the receipt is still outstanding');
 const result=f.audit.find(e=>e.type==='tool.media-cli'&&e.phase==='result');
 assert.deepEqual([result.generateMs,result.storeMs,result.bytes,result.format],[9000,1200,350000,'jpg']);
 // The receipt then comes, and the log says how long it took.
 const shown=f.client.sent.find(e=>e.type==='backend.result');
 assert(f.service.contentShown(owner,shown.callId));
 for(let i=0;i<200&&!f.audit.some(e=>e.type==='tool.media-cli'&&e.phase==='published');i++)await delay(5);
 assert.equal(f.audit.find(e=>e.type==='tool.media-cli'&&e.phase==='published').shown,true);
});

// Call 6462905b (12/02 22:47, App, camera on): SeedRealtime canceled V's lesson with the App's microphone
// near silent, V then asked for words nobody said, heard its own voice back as the caller, and rewrote the
// lesson when asked to go on. What follows is the SeedDuplex treatment of the same things, on SeedRealtime.
function seedBridge(t,request={}){
  const sent=[],cleared=[],diagnostics=[],transcripts=[];
  const bridge=new SeedRealtimeBridge({instructions:'',inputSampleRate:16000,onAudio(){},
    onClearAudio:(reason,meta)=>cleared.push({reason,...meta}),onDiagnostic:e=>diagnostics.push(e.stage),
    onTranscript:(role,text,final,source,meta)=>{if(final&&!meta?.playbackEcho)transcripts.push({role,text});},...request},{createWebSocket:async()=>{throw Error('unused');},apiKey:'k'});
  bridge.socket={readyState:1,bufferedAmount:0,send:raw=>sent.push(JSON.parse(raw)),close(){}};
  bridge.ready=true;
  const clock=setInterval(()=>bridge.tick(),20);
  t.after(()=>{clearInterval(clock);bridge.close();});
  const said=()=>sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
  return {bridge,sent,cleared,diagnostics,transcripts,said};
}
const pcmOfChars=chars=>Buffer.alloc(48*180*chars).toString('base64');

test('a SeedRealtime lesson canceled with nobody speaking plays on and is said on from its sentence',async t=>{
  const {bridge,sent,cleared,diagnostics,said}=seedBridge(t);
  const script='第一句讲尾巴。第二句讲颜色和花纹。第三句讲它的属性。第四句讲怎么搭配。';
  bridge.adoptBackgroundTool('lesson','讲讲这只小动物');
  bridge.completeBackgroundTool('lesson',{result:script},{spokenText:script,displayedFullResult:true});
  await delay(60);
  assert.deepEqual(said(),[script]);
  bridge.receive({type:'response.created',question_id:'lesson'});
  // The model had made the first sentence and a bit (10 characters) when it canceled, on nothing.
  bridge.receive({type:'response.output_audio.delta',question_id:'lesson',response_id:'lesson-voice',delta:pcmOfChars(10)});
  bridge.receive({type:'response.canceled',question_id:'lesson'});
  bridge.receive({type:'conversation.item.input_audio_transcription.started',item_id:'ghost'});
  await delay(500);
  assert.deepEqual(cleared,[],'what is on the phone keeps playing');
  await delay(1500);
  assert(diagnostics.includes('cancel-unconfirmed'));
  assert(diagnostics.includes('host-resumed'));
  assert.equal(said().length,2);
  assert.equal(said()[1],'第二句讲颜色和花纹。第三句讲它的属性。第四句讲怎么搭配。');
  // The turn opened on nothing is closed, and the model's answer to it is never played; nobody is asked to repeat.
  assert(await until(()=>sent.some(e=>e.type==='input_audio_buffer.commit')));
  bridge.receive({type:'response.created',question_id:'ghost'});
  assert(sent.some(e=>e.type==='response.cancel'));
  assert.equal(bridge.responseActive,false);
  await delay(4500);
  assert(!said().some(text=>/再说一遍/u.test(text)));
  assert.deepEqual(cleared,[]);
});

test('a SeedRealtime lesson the caller speaks into stops, and "go on" resumes it without writing a new one',async t=>{
  let prepared=0;const script={say:'海龟靠前鳍划水。它会回到出生的沙滩产卵。'+'它吃海草和水母，能潜水很久，壳很硬也很重。'.repeat(5)};
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson:{available:true,audience:'all',prepare:async()=>{prepared++;return script;}}});
  t.after(()=>f.service.dispose());
  const commits=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit'&&e.text.includes('回到出生的沙滩'));
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'说说海龟的故事'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-1',name:'explain_on_board',arguments:JSON.stringify({topic:'海龟的故事'})}]});
  assert(await until(()=>commits().length===1));
  f.event({type:'response.created',question_id:'narration'});
  f.event({type:'response.output_audio.delta',question_id:'narration',response_id:'v',delta:pcmOfChars(4)});
  f.event({type:'response.canceled',question_id:'narration'});
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'stop'});
  assert.equal(f.client.sent.filter(e=>e.type==='audio.clear').length,0);
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'stop',transcript:'你接着讲，刚才断了'});
  assert.equal(f.client.sent.filter(e=>e.type==='audio.clear').length,1,'the caller\'s words stop V');
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-2',name:'explain_on_board',arguments:JSON.stringify({topic:'海龟的一生'})}]});
  assert(await until(()=>commits().length===2));
  assert.equal(prepared,1,'the rest of the same script, no second one');
  assert(f.audit.some(e=>e.type==='lesson.resumed'));
});

test('places said like a lesson and cut resume the same way: "go on" says the rest, nothing looked up again',async t=>{
  // Made-up places (test material only).
  let looked=0,written=0;const say='Fixture Noodle Bar 离车站最近。它的汤是骨头熬的。'+'第二家 Fixture Dumpling House 人均便宜一些，晚上开到很晚。'.repeat(5);
  const places={search:{available:true,search:async()=>{looked++;return {places:[{key:'k1',name:'Fixture Noodle Bar',lat:31.2,lng:121.4}],center:null,from:'named',anchor:'Fixture Station'};}},
    recommender:{available:true,hold(){},recommend:async args=>{written++;return {say,cards:args.found.places};}}};
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson:{available:true,prepare:async()=>null},places,traitsFor:model=>({...traitsWithTrials(['seedrealtime-own-adapter'])(model),places:true})});
  t.after(()=>f.service.dispose());
  const commits=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit'&&e.text.includes('骨头熬的'));
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'车站附近有什么好吃的面馆'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'places-1',name:'recommend_places',arguments:JSON.stringify({want:'车站附近的面馆',query:'noodles',near:'Fixture Station'})}]});
  assert(await until(()=>commits().length===1));
  f.event({type:'response.created',question_id:'narration'});
  f.event({type:'response.output_audio.delta',question_id:'narration',response_id:'v',delta:pcmOfChars(4)});
  f.event({type:'response.canceled',question_id:'narration'});
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'stop'});
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'stop',transcript:'你接着说，刚才断了'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'places-2',name:'recommend_places',arguments:JSON.stringify({want:'车站附近的面馆',query:'noodles',near:'Fixture Station'})}]});
  assert(await until(()=>f.audit.some(e=>e.type==='lesson.resumed'&&e.tool==='recommend_places')));
  assert.equal(looked,1,'not looked up again');assert.equal(written,1,'the rest of the same script');
});

test('V\'s own words heard back while it plays are not the caller; an answer in V\'s words after it stopped is',async t=>{
  const {bridge,sent,cleared,transcripts}=seedBridge(t);
  bridge.playbackState(true);
  bridge.receive({type:'response.created',question_id:'reply'});
  bridge.receive({type:'response.output_text.done',question_id:'reply',response_id:'r',text:'火山喷发时，岩浆会从山口涌出来，流进山下的村子。你觉得它是好事，还是坏事？'});
  bridge.receive({type:'response.done',question_id:'reply'});
  bridge.receive({type:'conversation.item.input_audio_transcription.started',item_id:'echo'});
  bridge.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'echo',transcript:'火山喷发时岩浆会从山口涌出'});
  assert.deepEqual(transcripts.filter(e=>e.role==='user'),[]);
  bridge.receive({type:'response.created',question_id:'echo'});
  assert(sent.some(e=>e.type==='response.cancel'),'the model\'s answer to V\'s own voice is dropped');
  assert.deepEqual(cleared,[]);
  bridge.playbackState(false);
  await delay(1600);
  bridge.receive({type:'conversation.item.input_audio_transcription.started',item_id:'answer'});
  bridge.receive({type:'conversation.item.input_audio_transcription.completed',item_id:'answer',transcript:'是坏事'});
  assert.deepEqual(transcripts.filter(e=>e.role==='user').map(e=>e.text),['是坏事']);
});

test('SeedRealtime screen notes wait while the phone still plays V\'s voice',async t=>{
  const {bridge,sent}=seedBridge(t,{instructions:'屏幕：无'});
  const notes=()=>sent.filter(e=>e.type==='conversation.item.create').length;
  bridge.playbackState(true);
  bridge.updateTerminalContext('屏幕：a1','屏幕：无',{notice:'屏幕素材通知'});
  await delay(1200);
  assert.equal(notes(),0);
  bridge.playbackState(false);
  assert.equal(notes(),1);
});

test('a live frame held back for late audio is shown when the caller starts to speak',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId,frames=()=>f.upstream.sent.filter(e=>e.type==='input_image_buffer.append');
  f.client.emit('message',Buffer.alloc(960),true);
  assert.equal(f.service.sendImage(id,Buffer.from('old')),true);
  await delay(550);
  assert.equal(f.service.sendImage(id,Buffer.from('card')),false,'audio late: the frame waits');
  f.event({type:'input_audio_buffer.speech_started'});
  assert.deepEqual(frames().map(e=>Buffer.from(e.image,'base64').toString()),['old','card']);
});

test('on the App, while V plays, SeedRealtime hears silence below a voice; a voice goes through whole',async t=>{
  const tone=amp=>{const b=Buffer.alloc(960);for(let i=0;i<b.length;i+=2)b.writeInt16LE(i%4?amp:-amp,i);return b;};
  const appended=f=>f.upstream.sent.filter(e=>e.type==='input_audio_buffer.append').map(e=>Buffer.from(e.audio,'base64'));
  const loudest=frames=>Math.max(0,...frames.map(b=>{let m=0;for(let i=0;i+1<b.length;i+=2)m=Math.max(m,Math.abs(b.readInt16LE(i)));return m;}));
  const run=async(f,amp)=>{const before=appended(f).length;for(let i=0;i<5;i++){f.client.emit('message',tone(amp),true);await delay(25);}await delay(60);return loudest(appended(f).slice(before));};
  const app=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},nativeRuntimeVersion:1});
  t.after(()=>app.service.dispose());
  app.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  assert.equal(await run(app,200),0,'a residue under V is not sent');
  assert(await run(app,4000)>1000,'the caller talking over V is');
  app.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  await delay(800);
  assert(await run(app,200)>0,'with V quiet, everything is heard');
  const web=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>web.service.dispose());
  web.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  assert(await run(web,200)>0,'the web page filters echo itself');
});

test('a lesson does not wait out a phone that reports speaking with nothing left to play',async t=>{
  const script={say:'小火龙用火，杰尼龟用水。'};
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson:{available:true,audience:'all',prepare:async()=>script}});
  t.after(()=>f.service.dispose());
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  const started=Date.now();
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson',name:'explain_on_board',arguments:JSON.stringify({topic:'宝可梦的属性'})}]});
  assert(await until(()=>f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text===script.say),4000));
  assert(Date.now()-started<4000,'not the 8 s cap');
});

test('SeedRealtime: a reply\'s end with no reply begun before it is no crash',async t=>{
  // (12-12: a SeedRealtime opened mid-call ended a reply it never began; the throw took the whole service down.)
  const {bridge}=seedBridge(t);
  assert.doesNotThrow(()=>bridge.receive({type:'response.done',question_id:'q'}));
});

test('a burst of the caller\'s audio after an uplink stall is caught up, not kept as a lasting delay', t => {
  // A real 20 ms timer can fire only 27 times in 600 ms on a busy host.
  // Control the source clock and the bridge beat, then verify *every* frame.
  t.mock.timers.enable({apis: ['setInterval']});
  const {bridge, sent} = seedBridge(t);
  const frames = Array.from({length:70}, (_,i) => Buffer.alloc(640, i+1));
  bridge.sendAudio(Buffer.concat(frames.slice(0,40))); // 800 ms arrives at once
  let next = 40;
  const live = setInterval(() => bridge.sendAudio(frames[next++]), 20);
  for (let ms=0; ms<600; ms+=20) t.mock.timers.tick(20);
  clearInterval(live);
  assert.equal(next, 70);
  assert(bridge.microphone.length<=640*3, 'the backlog is gone within the burst\'s own length');
  const audio = sent.filter(e => e.type==='input_audio_buffer.append').map(e => Buffer.from(e.audio, 'base64'));
  assert(audio.length>=40+25, 'every frame of the burst went upstream');
  assert(Buffer.concat([...audio, bridge.microphone]).equals(Buffer.concat(frames)), 'no dropped, duplicated or reordered PCM');
});

// The web page and the iOS App are two clients of one service. Whatever the service decides about
// SeedRealtime's interruptions and lessons must reach both the same way: the App was where the
// 12/02 calls went wrong while the web page looked right.
const clientEffects=(f,op)=>f.client.sent.flatMap(e=>e.type==='native.runtime'?e.effects.filter(x=>x.op===op):e.type===op?[e]:[]);
for(const client of ['web','app']){
  test(`${client}: a SeedRealtime cancel with nobody speaking leaves V playing, the caller's words stop it`,async t=>{
    const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},...(client==='app'?{nativeRuntimeVersion:1}:{})});
    t.after(()=>f.service.dispose());
    const clears=()=>clientEffects(f,'audio.clear').length;
    f.event({type:'response.created',question_id:'reply'});
    f.event({type:'response.output_audio.delta',question_id:'reply',response_id:'v',delta:pcmOfChars(20)});
    f.event({type:'response.done',question_id:'reply'});
    // Seed's late cancel of a finished reply, a turn on silence, nothing said.
    f.event({type:'response.canceled',question_id:'reply'});
    f.event({type:'conversation.item.input_audio_transcription.started',item_id:'ghost'});
    await delay(2000);
    assert.equal(clears(),0,'V keeps playing');
    f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ghost',transcript:''});
    f.event({type:'response.created',question_id:'ghost'});
    assert(f.upstream.sent.some(e=>e.type==='response.cancel'),'the reply to nothing is not played');
    // A real interruption.
    f.event({type:'response.created',question_id:'second'});
    f.event({type:'response.output_audio.delta',question_id:'second',response_id:'v2',delta:pcmOfChars(20)});
    f.event({type:'response.canceled',question_id:'second'});
    f.event({type:'conversation.item.input_audio_transcription.started',item_id:'stop'});
    f.event({type:'conversation.item.input_audio_transcription.delta',item_id:'stop',delta:'等一下我问你'});
    assert.equal(clears(),1,'the caller\'s words stop V');
  });
}

test('a SeedRealtime cancel that comes with the caller\'s voice in the uplink stops V at once',async t=>{
  const {bridge,cleared}=seedBridge(t);
  const loud=Buffer.alloc(640);for(let i=0;i<loud.length;i+=2)loud.writeInt16LE(i%4?6000:-6000,i);
  bridge.receive({type:'response.created',question_id:'reply'});
  bridge.receive({type:'response.output_audio.delta',question_id:'reply',response_id:'v',delta:pcmOfChars(10)});
  for(let i=0;i<5;i++){bridge.sendAudio(loud);await delay(20);}
  bridge.receive({type:'response.canceled',question_id:'reply'});
  assert.equal(cleared.length,1);
});

test('the caller\'s words stop a finished SeedRealtime lesson still playing, without the model\'s cancel',async t=>{
  const {bridge,sent,cleared,diagnostics}=seedBridge(t);
  const script='长城建在山脊上。每隔一段有一座烽火台。烽火台用来传递消息。'.repeat(3);
  bridge.adoptBackgroundTool('lesson','讲讲长城');
  bridge.completeBackgroundTool('lesson',{result:script},{spokenText:script,displayedFullResult:true});
  await delay(60);
  bridge.receive({type:'response.created',question_id:'lesson'});
  bridge.receive({type:'response.output_audio.delta',question_id:'lesson',response_id:'lv',delta:pcmOfChars(30)});
  bridge.receive({type:'response.done',question_id:'lesson'});
  bridge.playbackState(true);
  bridge.receive({type:'conversation.item.input_audio_transcription.started',item_id:'ask'});
  bridge.receive({type:'conversation.item.input_audio_transcription.delta',item_id:'ask',delta:'太和'});
  assert.equal(cleared.length,0,'two characters of V\'s own are not enough');
  bridge.receive({type:'conversation.item.input_audio_transcription.delta',item_id:'ask',delta:'等一下那八达岭呢'});
  assert.equal(cleared.length,1);
  assert(diagnostics.includes('caller-interrupted'));
  assert.equal(bridge.takeCutLine(),script,'kept for "go on" (nothing of it had played yet)');
  assert(!sent.some(e=>e.type==='response.cancel'),'nothing upstream to cancel: it was finished');
});

test('SeedRealtime audio reaches the phone at the pace it plays, and a stop drops what is held back',async t=>{
  const {createPacedDownlink}=await import('./paced-downlink.mjs');
  let clock=0;const sent=[],ran=[];
  const link=createPacedDownlink({send:(audio,meta)=>sent.push(meta.n),now:()=>clock,leadMs:1500});
  t.after(()=>link.close());
  // A 10 s lesson made in one go, in one-second pieces.
  for(let n=0;n<10;n++)link.audio(Buffer.alloc(48000),{responseId:'lesson',n});
  link.after('lesson',()=>ran.push('done'));
  assert.deepEqual(sent,[0,1],'two seconds ahead at most');
  clock=1000;link.audio(Buffer.alloc(0),{responseId:'lesson',n:'tick'});
  assert.deepEqual(sent.slice(0,3),[0,1,2]);
  assert.deepEqual(ran,[],'the end waits behind its audio');
  link.drop('lesson');
  assert.equal(link.heldMs,0);
  assert.deepEqual(ran,[],'the end of a cleared response is not sent');
  const plain=createPacedDownlink({paced:false,send:(audio,meta)=>sent.push(meta.n),now:()=>clock});
  plain.audio(Buffer.alloc(480000),{n:'whole'});plain.audio(Buffer.alloc(480000),{n:'whole-2'});
  assert(sent.includes('whole-2'),'other models are not paced');
});

for(const client of ['web','app']){
  test(`${client}: SeedRealtime's end of a lesson reaches the phone after its paced audio`,async t=>{
    const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},...(client==='app'?{nativeRuntimeVersion:1}:{})});
    t.after(()=>f.service.dispose());
    const audio=()=>clientEffects(f,client==='app'?'audio.append':'audio').length;
    const done=()=>clientEffects(f,client==='app'?'audio.complete':'audio.done').length;
    f.event({type:'response.created',question_id:'lesson'});
    for(let i=0;i<10;i++)f.event({type:'response.output_audio.delta',question_id:'lesson',response_id:'lv',delta:Buffer.alloc(48000).toString('base64')});
    f.event({type:'response.done',question_id:'lesson'});
    assert(audio()<=3,'not the whole lesson at once');
    assert.equal(done(),0);
    // The caller stops it: what was held back never goes out.
    f.event({type:'conversation.item.input_audio_transcription.started',item_id:'stop'});
    f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
    f.event({type:'conversation.item.input_audio_transcription.delta',item_id:'stop',delta:'停一下我问你'});
    const sentBefore=audio();
    await delay(1200);
    assert.equal(audio(),sentBefore);
    assert.equal(clientEffects(f,'audio.clear').length,1);
  });
}

// SeedRealtime takes part in SeedDuplex's yield and floor judge: what the caller says over a lesson is
// weighed (said to V: it stops; side talk: it plays on and the model's answer is not played).
for(const client of ['web','app']){
  for(const toV of [true,false]){
    test(`${client}: over a SeedRealtime lesson, words ${toV?'said to V stop it':'not said to V leave it playing'}`,async t=>{
      const judged=[];
      const script='长城建在山脊上。每隔一段有一座烽火台。烽火台用来传递消息。'.repeat(3);
      const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},nativePlaybackPolicy:'assisted',
        lesson:{available:true,audience:'all',prepare:async()=>({say:script})},
        floorJudge:async input=>{judged.push(input);return {toV,probability:toV?0.9:0.1,ms:5};},
        ...(client==='app'?{nativeRuntimeVersion:1}:{})});
      t.after(()=>f.service.dispose());
      const clears=()=>clientEffects(f,'audio.clear').length;
      // V's lesson, read from a script: made in one go, still playing on the phone.
      f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'讲讲长城'});
      f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson',name:'explain_on_board',arguments:JSON.stringify({topic:'长城'})}]});
      assert(await until(()=>f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text===script)));
      f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
      f.event({type:'response.created',question_id:'lesson'});
      f.event({type:'response.output_audio.delta',question_id:'lesson',response_id:'lv',delta:Buffer.alloc(48000).toString('base64')});
      f.event({type:'response.output_audio.delta',question_id:'lesson',response_id:'lv',delta:Buffer.alloc(48000).toString('base64')});
      f.event({type:'response.output_audio.delta',question_id:'lesson',response_id:'lv',delta:Buffer.alloc(48000).toString('base64')});
      f.event({type:'response.done',question_id:'lesson'});
      // The caller speaks; Seed cancels the finished line and answers.
      f.event({type:'response.canceled',question_id:'lesson'});
      f.event({type:'conversation.item.input_audio_transcription.started',item_id:'over'});
      f.event({type:'conversation.item.input_audio_transcription.delta',item_id:'over',delta:toV?'停一下我问你':'妈妈你看这个'});
      f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'over',transcript:toV?'停一下我问你':'妈妈你看这个'});
      f.event({type:'response.created',question_id:'over'});
      f.event({type:'response.output_audio.delta',question_id:'over',response_id:'answer',delta:pcmOfChars(5)});
      assert(await until(()=>judged.length===1,2000),'the floor judge weighs the words');
      assert(client==='app'?clientEffects(f,'playback.hold').length>0:f.client.sent.some(e=>e.type==='input.speech.started'),'the phone holds V while the caller speaks');
      await delay(50);
      assert.equal(clears(),toV?1:0);
      const answered=f.client.sent.some(e=>e.type==='audio'&&e.responseId==='over'||e.type==='native.runtime'&&e.effects.some(x=>x.op==='audio.append'&&x.responseId==='over'));
      assert.equal(answered,toV,'the model\'s answer plays only if the words were for V');
    });
  }
}
test('a caller turn begun over V\'s speech that brings no words stops holding what V says next (call 70fdf5bb)',async t=>{
  let asked=0;
  const lesson={available:true,prepare:async()=>({say:'海豚用回声找鱼，声音碰到鱼会弹回来。'})};
  const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{lesson,floorJudge:async()=>{asked++;return {toV:true};}});t.after(()=>f.service.dispose());
  const heard=id=>f.client.sent.some(e=>e.type==='audio'&&e.responseId===id);
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲讲海豚怎么找鱼'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-call',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
  assert(await until(()=>f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&/海豚/u.test(e.text))));
  f.event({type:'response.output_audio.started',response_id:'lesson',tts_type:'chat_tts_text'});f.event({type:'response.output_audio.delta',response_id:'lesson',delta:Buffer.alloc(48000*6).toString('base64')});
  f.event({type:'response.done',response:{id:'lesson',status:'completed'}});
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  // The recognizer opens a turn over the speech and never brings words; the speech then ends on the phone.
  f.event({type:'conversation.item.input_audio_transcription.started'});
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  // What V says next (the backend's result, on that call) is held only while the turn may still be speech.
  f.event({type:'response.created',response:{id:'next'}});f.event({type:'response.output_audio.started',response_id:'next',tts_type:'chat_tts_text'});
  f.event({type:'response.output_audio.delta',response_id:'next',delta:Buffer.alloc(960).toString('base64')});
  await delay(300);assert.equal(heard('next'),false,'held while the turn may be speech');
  assert(await until(()=>heard('next'),12000),'released once the turn has had no words for a while');
  assert(f.audit.some(e=>e.type==='floor.released-wordless'&&e.held>0));
  assert.equal(asked,0,'no words, nothing judged');
});
// Made-up script: five sentences of twenty characters.
const HALTED_SCRIPT=['第一句讲的是海豚用回声找鱼的办法。','第二句讲声音碰到鱼以后会弹回来的。','第三句讲海豚听回声判断鱼有多远呢。','第四句讲鱼群很大时回声会变得很乱。','第五句讲海豚会一起围住鱼群再捕食。'].join('');
const haltedFixture=async(t,toV=false,{turn=true}={})=>{
  const lesson={available:true,prepare:async()=>({say:HALTED_SCRIPT})};
  const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{lesson,floorJudge:async()=>({toV})});t.after(()=>f.service.dispose());
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲讲海豚怎么找鱼'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-call',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
  assert(await until(()=>f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text===HALTED_SCRIPT)));
  // Two sentences' worth of speech is made (6 s at 150 ms a character), then a caller turn opens and making stops.
  f.event({type:'response.output_audio.started',response_id:'lesson',tts_type:'chat_tts_text'});for(let i=0;i<2;i++)f.event({type:'response.output_audio.delta',response_id:'lesson',delta:Buffer.alloc(48000*6).toString('base64')});
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  if(turn)f.event({type:'conversation.item.input_audio_transcription.started'});
  return f;
};
test('speech the voice service stopped making by itself is made again from that sentence once the phone has played it (call 505f3ea4)',async t=>{
  const f=await haltedFixture(t);
  const commits=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
  // The turn is side talk, judged not for V (its answer is never played), and the phone plays out what it had.
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'妈妈你看这个'});
  f.event({type:'response.created',response:{id:'aside'}});f.event({type:'response.output_audio.started',response_id:'aside',tts_type:'default'});
  f.event({type:'response.output_audio.delta',response_id:'aside',delta:Buffer.alloc(9600).toString('base64')});
  assert(await until(()=>f.audit.some(e=>e.type==='floor.judged'&&e.outcome==='dropped')));
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  assert(await until(()=>commits().length===2,4000),'the rest is made again');
  const rest=commits()[1];
  assert(HALTED_SCRIPT.endsWith(rest),'the rest of the same script');assert.match(rest,/^第[二三]句/u,'from the start of the sentence where making stopped, a little early');
  assert(f.audit.some(e=>e.type==='speech.resumed'&&e.chars===Array.from(rest).length));
});
// (SeedRealtime reads its lessons itself, scriptAsResult; a lesson the service speaks is its way back, and every
// script the service speaks still goes this way.)
test('SeedRealtime: a lesson stopped before any of it was made is not said again over the answer to the caller who stopped it',async t=>{
  const lesson={available:true,prepare:async()=>({say:HALTED_SCRIPT})};
  const f=await fixture(async()=>({ok:true,output:{}}),'seedrealtime',{apiKeys:{seedrealtime:'test'},traitsFor:traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:false}})),lesson,floorJudge:async()=>({toV:true})});t.after(()=>f.service.dispose());
  const commits=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲讲海豚怎么找鱼'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-call',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
  assert(await until(()=>commits().includes(HALTED_SCRIPT)));
  // The caller cuts in as the lesson begins: no audio of it is ever made. Their words are recognised after 1.6 s,
  // and the model's answer to them begins a moment later.
  f.event({type:'conversation.item.input_audio_transcription.started'});
  await delay(1600);
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'等一下，我先问个别的'});
  await delay(300);
  f.event({type:'response.created',response:{id:'answer'}});
  await delay(400);
  f.event({type:'response.output_audio.started',response_id:'answer',tts_type:'default'});
  f.event({type:'response.output_audio.delta',response_id:'answer',delta:Buffer.alloc(9600).toString('base64')});
  await delay(1500);
  assert.equal(commits().length,1,'the lesson is not made again over the answer');
  assert(!f.audit.some(e=>e.type==='speech.resumed'));
});
test('speech the voice service stops making with no caller turn at all is made again from that sentence after a few quiet seconds (call 6442feca)',async t=>{
  const f=await haltedFixture(t,false,{turn:false});
  const commits=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
  // Nobody speaks; the phone plays out the 12 s it had, and the service sends nothing more: no audio, no done.
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  await delay(1800);
  assert.equal(commits().length,1,'a short pause is not a halt without a turn');
  assert(await until(()=>commits().length===2,4000),'the rest is made again');
  const rest=commits()[1];
  assert(HALTED_SCRIPT.endsWith(rest));assert.match(rest,/^第[二三]句/u);
  assert(f.audit.some(e=>e.type==='speech.resumed'&&e.chars===Array.from(rest).length));
});
test('a script the voice service finished making is never made again, however long the phone takes to play it',async t=>{
  const f=await haltedFixture(t,false,{turn:false});
  const commits=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
  f.event({type:'response.output_audio.delta',response_id:'lesson',delta:Buffer.alloc(48000*3).toString('base64')});
  f.event({type:'response.output_audio.done',response_id:'lesson'});
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  await delay(3800);
  assert.equal(commits().length,1);assert(!f.audit.some(e=>e.type==='speech.resumed'));
});
test('speech stopped by the service is not resumed once V has answered the caller; the model is told where it ended',async t=>{
  const f=await haltedFixture(t,true);
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'等一下我问个别的'});
  f.event({type:'response.created',response:{id:'answer'}});f.event({type:'response.output_audio.started',response_id:'answer',tts_type:'default'});
  f.event({type:'response.output_audio.delta',response_id:'answer',delta:Buffer.alloc(9600).toString('base64')});
  assert(await until(()=>f.audit.some(e=>e.type==='speech.halted-dropped'),4000));
  await delay(300);
  assert.equal(f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').length,1,'not made again');
  assert(f.upstream.sent.some(e=>e.type==='conversation.item.create'&&JSON.stringify(e).includes('没有讲完')));
});
// SeedRealtime as it runs now (its turns ended by us, the service reading the lesson): a lesson is being played, and the
// recognizer opens a caller turn over it, which stops the service making it (haltedSpeech()). Made-up words throughout.
const srHalted=async(t,{toV=false,voice=false}={})=>{
  const lesson={available:true,prepare:async()=>({say:HALTED_SCRIPT})};
  const f=await fixture(async()=>({ok:true,output:{}}),'seedrealtime',{apiKeys:{seedrealtime:'test'},traitsFor:traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:false}})),lesson,floorJudge:async()=>({toV})});t.after(()=>f.service.dispose());
  const commits=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲讲海豚怎么找鱼'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-call',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
  assert(await until(()=>commits().includes(HALTED_SCRIPT)));
  f.event({type:'response.created',response:{}});f.event({type:'response.output_audio.started',response_id:'lesson',tts_type:'chat_tts_text'});
  for(let i=0;i<2;i++)f.event({type:'response.output_audio.delta',response_id:'lesson',delta:Buffer.alloc(48000*6).toString('base64')});
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  // 1.1 s in, the recognizer opens a turn, and the service makes no more of the lesson (it says so with no done).
  await delay(300);
  f.event({type:'response.canceled'});f.event({type:'conversation.item.input_audio_transcription.started'});
  // The caller's line: nothing (a loud room the phone's own noise suppression took out), or the caller speaking.
  const frame=Buffer.alloc(960);if(voice)for(let i=0;i<480;i++)frame.writeInt16LE(i%2?4000:-4000,i*2);
  const mic=setInterval(()=>f.client.emit('message',frame,true),20);t.after(()=>clearInterval(mic));
  return {f,commits,stopMic:()=>clearInterval(mic)};
};
test('call 67f6f929: a lesson stopped by a turn with nothing of the caller in it is made on at once, the turn left open',async t=>{
  const {f,commits}=await srHalted(t);
  // The phone plays out what it had (as in the call, the test says when).
  await delay(2600);
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  const quietAt=Date.now();
  assert(await until(()=>commits().length===2,4000),'the rest is made again');
  assert(Date.now()-quietAt<1200,'as soon as the phone is quiet, not once the turn has ended and been answered');
  assert(!f.upstream.sent.some(e=>e.type==='input_audio_buffer.commit'),'the turn is not ended first: its answer would replace the rest');
  const rest=commits()[1];assert(HALTED_SCRIPT.endsWith(rest)&&rest.length<HALTED_SCRIPT.length);
  assert(f.audit.some(e=>e.type==='speech.resumed'&&e.quietTurn===true));
  assert(!f.upstream.sent.some(e=>e.type==='conversation.item.create'&&JSON.stringify(e).includes('讲稿播出情况')),'nothing was cut off for the model to be told');
  // The rest plays while the turn is still open.
  const before=f.client.sent.filter(e=>e.type==='audio').length;
  f.event({type:'response.created',response:{}});f.event({type:'response.output_audio.started',response_id:'rest',tts_type:'chat_tts_text'});
  f.event({type:'response.output_audio.delta',response_id:'rest',delta:Buffer.alloc(9600).toString('base64')});
  assert(await until(()=>f.client.sent.filter(e=>e.type==='audio').length>before),'the rest is heard');
});
test('call 67f6f929: words that come in that turn are judged against the rest being said; said to V, the rest stops',async t=>{
  const {f,commits,stopMic}=await srHalted(t,{toV:true});
  await delay(2600);
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  assert(await until(()=>commits().length===2,4000));
  f.event({type:'response.created',response:{}});f.event({type:'response.output_audio.started',response_id:'rest',tts_type:'chat_tts_text'});
  f.event({type:'response.output_audio.delta',response_id:'rest',delta:Buffer.alloc(48*8000).toString('base64')});
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  stopMic();
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'等一下，先说别的'});
  assert(await until(()=>f.audit.some(e=>e.type==='floor.judged'&&e.outcome==='cut')));
  assert(f.client.sent.some(e=>e.type==='audio.clear'&&e.reason==='addressed'&&e.retiredResponseId==='rest'),'the rest is what stops');
});
test('call 67f6f929: the caller speaking in the turn that stopped a lesson, the model is told it was cut off before it answers them',async t=>{
  const {f,commits,stopMic}=await srHalted(t,{voice:true,toV:true});
  const told=()=>f.upstream.sent.findIndex(e=>e.type==='conversation.item.create'&&JSON.stringify(e).includes('讲稿播出情况'));
  await delay(2600);
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  assert(await until(()=>told()>=0,3000),'told while the caller is still speaking');
  assert.equal(commits().length,1,'not made again over the caller');
  assert(f.audit.some(e=>e.type==='speech.halted-told'));
  stopMic();
  // Their words, then the model's answer to them: the rest is not made again over it, and the model is not told twice.
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'那你说说要做什么'});
  f.event({type:'response.created',response:{}});f.event({type:'response.output_audio.started',response_id:'answer',tts_type:'default'});
  f.event({type:'response.output_audio.delta',response_id:'answer',delta:Buffer.alloc(9600).toString('base64')});
  assert(await until(()=>f.audit.some(e=>e.type==='speech.halted-dropped'),4000));
  assert.equal(commits().length,1);
  assert.equal(f.upstream.sent.filter(e=>e.type==='conversation.item.create'&&JSON.stringify(e).includes('讲稿播出情况')).length,1);
});
test('App media: every relay model gets Opus and uplink shedding unless the service leaves it out; older Apps keep PCM',async t=>{
 // Older App: no media declaration, nothing changes.
 const old=await fixture(undefined,'grok',{nativeRuntimeVersion:1});t.after(()=>old.service.dispose());
 assert.equal(old.reservation.nativeMedia,undefined);
 // A model left on PCM still measures, but is never told to shed and never gets Opus.
 const pcm=await fixture(undefined,'grok',{nativeRuntimeVersion:1,nativeMediaVersion:1,appMediaModels:['seedrealtime']});t.after(()=>pcm.service.dispose());
 assert.deepEqual(pcm.reservation.nativeMedia,{version:1,input:'pcm16',output:'pcm16',markMS:1000,statsMS:2000,shed:false});
 pcm.event({type:'response.created',response:{id:'reply-pcm'}});
 pcm.event({type:'response.output_audio.delta',response_id:'reply-pcm',delta:Buffer.alloc(1920).toString('base64')});
 const pcmAudio=pcm.client.sent.filter(v=>v.type==='native.runtime').flatMap(v=>v.effects).filter(e=>e.op==='audio.append');
 assert(pcmAudio.length&&pcmAudio.every(e=>typeof e.audio==='string'&&!e.codec));
 pcm.client.emit('message',Buffer.from(JSON.stringify({type:'uplink.mark',at:1000})),false);
 await delay(5);
 pcm.client.emit('message',Buffer.from(JSON.stringify({type:'uplink.mark',at:1001})),false);
 assert(!pcm.client.sent.some(v=>v.type==='native.runtime'&&v.effects.some(e=>e.op==='uplink.lag')));
 await assert.rejects(pcm.service.reserve({model:'grok',sessionKey:'fixture',nativeMediaVersion:1}),/Unsupported native media/u);
 // A named model: Opus both ways, and a late uplink is told to wait.
 const opus=await fixture(undefined,'grok',{nativeRuntimeVersion:1,nativeMediaVersion:1});t.after(()=>opus.service.dispose());
 assert.deepEqual(opus.reservation.nativeMedia,{version:1,input:'opus24-v1',output:'opus24-v1',markMS:1000,statsMS:2000,shed:true});
 opus.event({type:'response.created',response:{id:'reply-opus'}});
 opus.event({type:'response.output_audio.delta',response_id:'reply-opus',delta:Buffer.alloc(4800).toString('base64')});
 const chunk=opus.client.sent.filter(v=>v.type==='native.runtime').flatMap(v=>v.effects).find(e=>e.op==='audio.append');
 assert.equal(chunk.codec,'opus24-v1');assert.equal(chunk.samples,2400);assert.equal(chunk.audio,undefined);
 assert.equal(chunk.packets.length,Math.ceil((2400+636)/480));
 const {createOpusDownlink}=await import('./opus-downlink.mjs');
 // The App's microphone packet is decoded into the same input path as PCM.
 const mic=createOpusDownlink().encode(Buffer.alloc(960));
 opus.client.emit('message',Buffer.from(JSON.stringify({type:'input.opus',audio:mic.packets[1]})),false);
 opus.client.emit('message',Buffer.from(JSON.stringify({type:'uplink.mark',at:5000})),false);
 await delay(2300);
 opus.client.emit('message',Buffer.from(JSON.stringify({type:'uplink.mark',at:5001})),false);
 const lag=opus.client.sent.filter(v=>v.type==='native.runtime').flatMap(v=>v.effects).find(e=>e.op==='uplink.lag');
 assert.equal(lag.behind,true);assert(lag.lagMs>=2000);
});

// The call's current picture (live-frame.mjs): a server-side lender stands in for the hosted private address.
const fakeFrameLender=lent=>async({bytes,type,voiceSessionId})=>{
  const item={url:`https://lent.test/frame-${lent.length+1}.jpg`,until:Date.now()+600000,bytes,type,voiceSessionId,revoked:false};
  item.revoke=()=>{item.revoked=true;};lent.push(item);return item;
};

test('a model that only declares directVision hands the camera picture to creation and to V; hang-up clears it',async t=>{
  const {modelTraits}=await import('./capabilities.mjs');
  const commands=[],lent=[];
  // Grok's transport, with directVision declared in the traits table and nowhere else.
  const f=await fixture(undefined,'grok',{ownerMedia:true,lendFrame:fakeFrameLender(lent),
    assets:{available:false,share:async query=>query==='standing:v'?{url:'https://lent.test/v-avatar.jpg'}:null},
    traitsFor:model=>model==='grok'?{...modelTraits(model),directVision:true}:modelTraits(model),
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:'https://cdn.test/made.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const session=f.upstream.sent.find(e=>e.type==='session.update').session;
  assert.match(session.instructions,/镜头画面可以交给工具[^]*images 写 camera[^]*use_camera_frame=true/u);
  assert.match(session.tools.find(tool=>tool.name==='create_visual').parameters.properties.images.description,/camera/u);
  assert.equal(session.tools.find(tool=>tool.name==='delegate_to_v').parameters.properties.use_camera_frame.type,'boolean');
  const id=f.reservation.voiceSessionId,delivered=callId=>f.audit.find(e=>e.type==='tool.delivered'&&e.callId===callId);
  // Nothing from the camera yet: nothing is made (or paid for) from words instead.
  f.call('create_visual',{kind:'image',prompt:'我和你站在一起',images:['camera','v']},'too-early');
  assert(await until(()=>delivered('too-early')));
  assert.match(JSON.stringify(delivered('too-early').result),/镜头现在没有画面/u);
  assert.equal(commands.length,0);assert.equal(lent.length,0);
  const jpeg=Buffer.from([255,216,255,1,2,3,255,217]);
  f.service.sendImage(id,jpeg,{still:true});
  assert.equal(f.service.hasLiveFrame(id),true);
  f.call('create_visual',{kind:'image',prompt:'我和你站在一起',images:['camera','v']},'together');
  assert(await until(()=>commands.length===1));
  assert.match(commands[0],/--image 'https:\/\/lent\.test\/frame-1\.jpg' --ref 'https:\/\/lent\.test\/v-avatar\.jpg'/u);
  assert.deepEqual(lent[0].bytes,jpeg);assert.equal(lent[0].voiceSessionId,id);
  f.call('delegate_to_v',{question:'查一下画面里这只宝可梦是什么',use_camera_frame:true},'which');
  assert(await until(()=>f.invocations.some(v=>v.question?.includes('https://lent.test/frame-2.jpg'))));
  assert(!JSON.stringify(f.audit).includes(jpeg.toString('base64')),'the picture itself is never logged');
  assert(f.audit.some(e=>e.type==='call.live-frame'&&e.use==='create')&&f.audit.some(e=>e.type==='call.live-frame'&&e.use==='delegate'));
  await f.service.close(id);
  assert.equal(f.service.hasLiveFrame(id),false,'the picture is gone with the call');
  assert(lent.every(item=>item.revoked),'and so is every address it was lent under');
  assert.equal(f.service.sendImage(id,jpeg),false);
});

// App call of 12/03 20:08 (SeedRealtime): two pictures made from the camera, then "make it a video" was refused three
// times with "open the camera": the model named `camera` for the picture it had just made, and the camera had been
// off for longer than a live frame lasts. The picture on the screen is the one meant; no frame is lent for it.
test('a video asked for after a picture made from the camera is made from that picture once the camera is off',async t=>{
  const {modelTraits}=await import('./capabilities.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
  for(const model of ['seedrealtime','grok']){
    let clock=Date.now();
    const commands=[],lent=[],assets=createAssetShelf({});
    const f=await fixture(undefined,model,{apiKeys:{grok:'fixture-key',seedrealtime:'test'},ownerMedia:true,assets,lendFrame:fakeFrameLender(lent),frameClock:()=>clock,
      traitsFor:name=>name==='grok'?{...modelTraits(name),directVision:true}:modelTraits(name),
      mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);const video=/^makaron video/u.test(command);
        return {isError:false,media:{kind:video?'video':'image',url:`https://cdn.test/made-${commands.length}.${video?'mp4':'png'}`},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
    t.after(()=>f.service.dispose());
    const sent=f.upstream.sent.find(e=>e.type==='session.update'||e.type==='session.create')?.session;
    if(!sent?.tools?.some(tool=>tool.name==='create_visual'))continue;
    assert.match(sent.tools.find(tool=>tool.name==='create_visual').parameters.properties.images.description,/已经做好的图[^]*写那张图的编号，不写 camera/u,model);
    const id=f.reservation.voiceSessionId,delivered=callId=>f.audit.find(e=>e.type==='tool.delivered'&&e.callId===callId);
    const call=(callId,args)=>model==='seedrealtime'
      ?f.event({type:'response.function_call_arguments.done',items:[{call_id:callId,name:'create_visual',arguments:JSON.stringify(args)}]})
      :f.call('create_visual',args,callId);
    f.service.sendImage(id,Buffer.from([255,216,255,4,5,6,255,217]));
    call('photo',{kind:'image',prompt:'桌上的杯子变成卡通风格',images:['camera']});
    assert(await until(()=>delivered('photo')),model);
    assert.match(commands[0],/--image 'https:\/\/lent\.test\/frame-1\.jpg'/u,model);
    assert.equal(assets.page(id).assets[0]?.state,'ready',model);
    // The camera closed when the picture went up: its last frame is no longer what the caller sees.
    clock+=25_000;
    assert.equal(f.service.hasLiveFrame(id),true);
    call('clip',{kind:'video',prompt:'让杯子转一圈',images:['camera']});
    assert(await until(()=>delivered('clip')),model);
    assert.doesNotMatch(JSON.stringify(delivered('clip').result),/镜头现在没有画面/u,model);
    assert.equal(commands.length,2,model);
    assert.match(commands[1],/^makaron video create [^]*--image 'https:\/\/cdn\.test\/made-1\.png'/u,model);
    assert.equal(lent.length,1,model+': no frame is lent for the video');
    assert(f.audit.some(e=>e.type==='call.live-frame'&&e.lapsed===true&&e.asset===assets.page(id).assets[0].id),model);
    await f.service.close(id);
  }
});

test('a still picture\'s sharp frame goes to the tools; the model gets it only when its traits say it reads it better',async t=>{
  const {modelTraits}=await import('./capabilities.mjs');
  for(const sharpFrames of [false,true]){
    const lent=[],commands=[];
    const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},ownerMedia:true,lendFrame:fakeFrameLender(lent),
      assets:{available:false,share:async()=>null},
      traitsFor:model=>model==='seedrealtime'?{...modelTraits(model),sharpFrames}:modelTraits(model),
      mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:'https://cdn.test/made.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
    t.after(()=>f.service.dispose());
    const id=f.reservation.voiceSessionId;
    const shown=()=>f.upstream.sent.filter(e=>e.type==='input_image_buffer.append').map(e=>Buffer.from(e.image,'base64').toString('latin1'));
    const live=Buffer.from('\xff\xd8\xff live','latin1'),sharp=Buffer.from('\xff\xd8\xff sharp','latin1');
    assert.equal(f.service.sendImage(id,live),true);
    await delay(520);
    assert.equal(f.service.sendImage(id,sharp,{kind:'detail'}),true,'taken: the tools have it');
    assert.deepEqual(shown(),sharpFrames?[live,sharp].map(b=>b.toString('latin1')):[live.toString('latin1')]);
    // The camera says nothing changed: the sharp frame stays the current picture, and the model sees its last picture again.
    await delay(520);
    assert.equal(f.service.sendImage(id,Buffer.from('\xff\xd8\xff thumb','latin1'),{kind:'same'}),true);
    assert.equal(shown().at(-1),(sharpFrames?sharp:live).toString('latin1'));
    assert(!shown().some(x=>x.includes('thumb')),'the thumbnail itself goes nowhere');
    f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'make',transcript:'用我手里的卡做一张图'});
    f.event({type:'response.function_call_arguments.done',question_id:'make',items:[{call_id:'make',name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'卡片海报',images:['camera']})}]});
    assert(await until(()=>commands.length===1));
    assert.deepEqual(lent[0].bytes,sharp,'the tool gets the sharp frame, not the live one');
    assert(f.audit.some(e=>e.type==='call.live-frame'&&e.use==='create'&&e.sharp===true&&e.bytes===sharp.length));
    // Something new in front of the lens: a live frame replaces it, and a thumbnail no longer keeps anything.
    await delay(520);
    assert.equal(f.service.sendImage(id,live),true);
    assert.equal(f.service.sendImage(id,Buffer.from('\xff\xd8\xff thumb','latin1'),{kind:'same'}),false);
    // A chosen photo is never read as a thumbnail.
    assert.equal(f.service.sendImage(id,sharp,{still:true,kind:'same'}),true);
    await f.service.close(id);
    assert.equal(f.service.sendImage(id,sharp,{kind:'same'}),false);
  }
});

test('a confirmed Feishu caller uses the camera picture like the owner: creation on its own media account and its own V task',async t=>{
  const lent=[],commands=[],scopes=[],sessionKey='agent:makaron:feishu:group:oc_fixture';
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},sessionBound:true,actorScoped:true,toolIdentity:'feishu:ou_fixture',sessionKey,
    lendFrame:fakeFrameLender(lent),
    // No board shelf for this caller (the board is the owner's): V's own look is lent from the server's standing picture.
    assets:{available:true,audience:'owner',share:async query=>query==='standing:v'?{url:'https://lent.test/v-avatar.jpg',until:Date.now()+600000}:null},
    mediaCli:{sessionAccounts:true,forCall:async({scope}={})=>{scopes.push(scope);return {execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:'https://cdn.test/together.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}};}}});
  t.after(()=>f.service.dispose());
  const session=f.upstream.sent.find(e=>e.type==='session.create').session;
  assert.match(session.tools.find(tool=>tool.name==='create_visual').parameters.properties.images.description,/camera/u);
  assert.equal(session.tools.find(tool=>tool.name==='delegate_to_v').parameters.properties.use_camera_frame.type,'boolean');
  assert.match(JSON.stringify(f.upstream.sent),/images 写 camera[^]*use_camera_frame=true/u);
  const id=f.reservation.voiceSessionId;
  assert.equal(f.service.sendImage(id,Buffer.from([255,216,255,217])),true);
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'together',transcript:'把我现在看到的东西和你的形象做成一张图'});
  f.event({type:'response.function_call_arguments.done',question_id:'together',items:[
    {call_id:'make',name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'V 和桌上的玩偶合影',images:['camera','v']})}]});
  assert(await until(()=>commands.length===1));
  assert.match(commands[0],/--image 'https:\/\/lent\.test\/frame-1\.jpg' --ref 'https:\/\/lent\.test\/v-avatar\.jpg'/u);
  assert.deepEqual(scopes,[{chat:'oc_fixture'}],'made on the group\'s own media account, not the owner\'s');
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'pokemon',transcript:'交给后台查一下画面里这只宝可梦是什么'});
  f.event({type:'response.function_call_arguments.done',question_id:'pokemon',items:[
    {call_id:'which',name:'delegate_to_v',arguments:JSON.stringify({question:'识别画面里的宝可梦',use_camera_frame:true})}]});
  assert(await until(()=>f.invocations.some(v=>v.question?.includes('https://lent.test/frame-2.jpg'))));
  assert.equal(f.invocations.find(v=>v.question?.includes('lent.test/frame-2')).sessionKey,sessionKey,'the task runs as the call\'s own session');
  await f.service.close(id);
  assert.equal(f.service.hasLiveFrame(id),false);assert(lent.every(item=>item.revoked));
});

test('guests, and models that do not see the camera, keep no picture and are told nothing about one',async t=>{
  const lent=[];
  const guest=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},unidentified:true,lendFrame:fakeFrameLender(lent)});
  t.after(()=>guest.service.dispose());
  guest.service.sendImage(guest.reservation.voiceSessionId,Buffer.from([255,216,255,217]),{still:true});
  assert.equal(guest.service.hasLiveFrame(guest.reservation.voiceSessionId),false);
  assert.doesNotMatch(JSON.stringify(guest.upstream.sent),/use_camera_frame|镜头画面可以交给工具/u);
  const duplex=await fixture(undefined,'seeduplex',{ownerMedia:true,lendFrame:fakeFrameLender(lent),
    mediaCli:{forCall:async()=>({execute:async()=>({isError:true,content:[{type:'text',text:'fixture'}]})})}});
  t.after(()=>duplex.service.dispose());
  assert.equal(duplex.service.sendImage(duplex.reservation.voiceSessionId,Buffer.from([255,216,255,217])),false);
  assert.doesNotMatch(JSON.stringify(duplex.upstream.sent),/use_camera_frame|镜头画面可以交给工具/u);
  assert.equal(lent.length,0);
});

test('a lesson asked about what the camera shows is written with the camera picture',async t=>{
  const asked=[],lent=[];
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lendFrame:fakeFrameLender(lent),
    lesson:{available:true,audience:'all',prepare:async args=>{asked.push(args);return {say:'这是精灵球，用来收服宝可梦。'};}}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId,jpeg=Buffer.from([255,216,255,9,255,217]);
  const lesson=(callId,topic)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:callId,name:'explain_on_board',arguments:JSON.stringify({topic})}]});
  lesson('before','宝可梦的属性');
  assert(await until(()=>asked.length===1));
  assert.equal(asked[0].picture,undefined,'no camera, no picture');
  f.service.sendImage(id,jpeg,{still:true});
  f.event({type:'conversation.item.input_audio_transcription.completed',question_id:'ball',transcript:'你看我手里这个是宝可梦里的什么东西'});
  lesson('ball','精灵球');
  assert(await until(()=>asked.length===2));
  assert.deepEqual(asked[1].picture,{bytes:jpeg,type:'image/jpeg'});
  assert.equal(lent.length,0,'the writer is shown the picture itself: nothing is lent');
  assert(f.audit.some(e=>e.type==='call.live-frame'&&e.use==='lesson'));
});

test('the voice for a question about a picture is made while the picture is still being looked at',async t=>{
  let settle,saidAt=0,settledAt=0;
  const looking=new Promise(resolve=>{settle=resolve;});
  const assets={available:true,audience:'all',watch:()=>()=>{},context:()=>'',digest:()=>[],settled:async()=>{await looking;settledAt=Date.now();}};
  const f=await fixture(undefined,'seeduplex',{assets,typedSpeech:async()=>{saidAt=Date.now();return Buffer.alloc(1280,1);}});
  t.after(()=>f.service.dispose());
  const giving=f.service.steer(f.reservation.voiceSessionId,{mode:'steer',text:'你看看我拍的这张照片。'});
  for(let i=0;i<100&&!saidAt;i++)await delay(2);
  assert(saidAt,'the voice is being made before the picture has been looked at');
  await delay(30);settle();
  for(let i=0;i<100&&!f.upstream.sent.some(e=>e.type==='input_audio_buffer.commit');i++)await delay(2);
  f.event({type:'input_audio_buffer.committed'});f.event({type:'response.done'});
  assert.deepEqual(await giving,{ok:true,forwardedToVoice:true,queued:false});
  assert(settledAt>=saidAt+25,'and the model is given it only once the picture has been looked at');
});

test('SeedRealtime refused on its conversation record before V has spoken starts again without it and greets',async t=>{
  const record='（评测用的会话记录）用户之前说过一句话。';
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},loadContext:async()=>record});
  t.after(()=>f.service.dispose());
  const first=f.peers[0],created=ws=>ws.sent.find(e=>e.type==='session.create');
  assert(created(first).session.instructions.includes(record));
  f.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);
  for(let i=0;i<100&&!first.sent.some(e=>e.type==='speech_text_buffer.commit');i++)await delay(5);
  // Upstream answers the greeting with its transient-looking refusal (12/03).
  first.emit('message',Buffer.from(JSON.stringify({type:'error',error:{code:'55000000',type:'Internal Server Error'}})),false);
  for(let i=0;i<200&&f.peers.length<2;i++)await delay(5);
  const second=f.peers[1];assert(second,'a new connection');
  for(let i=0;i<200&&!created(second);i++)await delay(5);
  assert(!created(second).session.instructions.includes(record),'without the record');
  assert.equal(created(second).session.id,undefined,'a new dialog, not the one that holds the record');
  for(let i=0;i<200&&!second.sent.some(e=>e.type==='speech_text_buffer.commit');i++)await delay(5);
  assert(second.sent.some(e=>e.type==='speech_text_buffer.commit'),'and V greets on it');
  assert(f.audit.some(e=>e.type==='call.provider-status'&&e.stage==='context-dropped'));
  assert(!f.client.sent.some(e=>e.type==='error'),'the caller sees no failure');
});

test('a redial cut before it was ready gives the lost call back to the redial after it',async t=>{
  // Invented flow: a phone loses its link, its first redial reserves a call whose socket then fails on a network
  // still coming back, and the second redial connects. V takes up the first call, not the empty one between.
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const sessionKey='agent:makaron:explicit:personal-fixture',lost=f.reservation.voiceSessionId;
  f.client.emit('close',1006);await delay(5);
  assert(f.service.lostCall(lost),'the call whose link went is a lost call');
  const cut=await f.service.reserve({model:'seedrealtime',sessionKey,ownerMedia:true,resumed:{previousCall:lost,clean:false}});
  await f.service.close(cut.voiceSessionId,'client-closed:1006');
  const next=await f.service.reserve({model:'seedrealtime',sessionKey,ownerMedia:true,resumed:{previousCall:lost,clean:false}});
  const client=new EventEmitter();client.readyState=1;client.sent=[];client.send=raw=>client.sent.push(JSON.parse(raw));client.close=()=>{client.readyState=3;client.emit('close');};
  const before=f.peers.length;
  f.service.upgrade({},client,Buffer.alloc(0),next.voiceSessionId,next.relayTicket);
  for(let i=0;i<200&&!client.sent.some(e=>e.type==='ready');i++)await delay(5);
  assert(client.sent.some(e=>e.type==='ready'));
  const created=f.peers.slice(before).flatMap(p=>p.sent).find(e=>e.type==='session.create');
  assert.equal(created?.session?.id,'fixture-dialog','the connected redial continues the lost call\'s dialog');
  assert.equal(f.audit.filter(e=>e.type==='call.resumed').length,2);
});

test('SeedRealtime 主动说话: switched on, a new dialog that knows the call so far; switched off, the same dialog',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId,created=peer=>peer.sent.find(e=>e.type==='session.create');
  assert.equal(created(f.upstream).extension.extra.enable_proactive_speak,false);
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',transcript:'今天天气怎么样'});
  // V is answering: the switch waits for the line to be free, and the page hears back once it is switched.
  f.event({type:'response.created',question_id:'q1'});
  f.event({type:'response.output_text.done',question_id:'q1',text:'晴天，二十度。'});
  let answered=null;
  const asked=f.service.setProactive(id,true).then(on=>{answered=on;});
  await delay(80);
  assert.equal(f.peers.length,1);
  assert.equal(answered,null);
  f.event({type:'response.done',question_id:'q1'});
  await asked;
  assert.equal(answered,true);
  assert.equal(f.peers.length,2);
  assert.equal(f.upstream.readyState,3);
  const on=created(f.peers[1]);
  assert.equal(on.session.id,undefined,'a new dialog');
  assert.equal(on.extension.extra.enable_proactive_speak,true);
  assert.match(on.session.instructions,/打开主动说话之前[\s\S]*来电者：今天天气怎么样\nV：晴天，二十度。/u);
  await delay(30);
  // Not a lost link: the call goes on, on the new session.
  assert.equal(f.client.readyState,1);
  assert(!f.client.sent.some(e=>e.type==='error'));
  assert(f.peers[1].sent.some(e=>e.type==='input_audio_buffer.append'));
  assert(f.audit.some(e=>e.type==='call.proactive'&&e.on===true));
  assert(f.audit.some(e=>e.stage==='proactive-switched'&&e.on===true));
  // Asking for what the call already has changes nothing.
  assert.equal(await f.service.setProactive(id,true),true);
  assert.equal(f.peers.length,2);
  // Off: the same dialog again.
  f.peers[1].emit('message',Buffer.from(JSON.stringify({type:'session.created',session:{id:'proactive-dialog'}})),false);
  assert.equal(await f.service.setProactive(id,false),false);
  assert.equal(f.peers.length,3);
  const off=created(f.peers[2]);
  assert.equal(off.extension.extra.enable_proactive_speak,false);
  assert.equal(await f.service.setProactive('another-call',true),null);
});

test('SeedRealtime 主动说话 is switched once V\'s own line has been heard, though no response.done follows it',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  // The greeting (speech_text_buffer.commit): created, its audio, its audio done, and nothing more.
  f.event({type:'response.created',question_id:'greeting'});
  f.event({type:'response.output_audio.delta',question_id:'greeting',response_id:'g',delta:Buffer.alloc(960).toString('base64')});
  f.event({type:'response.output_audio.done',question_id:'greeting',response_id:'g'});
  assert.equal(await f.service.setProactive(f.reservation.voiceSessionId,true),true);
  assert.equal(f.peers.length,2);
});

test('A model without the proactiveSpeech trait has no 主动说话 switch',async t=>{
  const f=await fixture(undefined,'seeduplex');
  t.after(()=>f.service.dispose());
  assert.equal(await f.service.setProactive(f.reservation.voiceSessionId,true),null);
  assert(!f.audit.some(e=>e.type==='call.proactive'));
});

test('SeedRealtime with 主动说话 on shows the model the newest camera frame twice a second between the phone\'s frames',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId,frames=peer=>peer.sent.filter(e=>e.type==='input_image_buffer.append').map(e=>e.image);
  const one=Buffer.from([255,216,255,1,255,217]),two=Buffer.from([255,216,255,2,255,217]);
  assert.equal(f.service.sendImage(id,one),true);
  await delay(1150);
  // Off: what the phone sends, once.
  assert.deepEqual(frames(f.upstream),[one.toString('base64')]);
  f.service.setProactive(id,true);
  for(let i=0;i<40&&f.peers.length<2;i++)await delay(10);
  await delay(30);
  assert.equal(f.service.sendImage(id,two),true);
  // A frame from the phone right after a repeat is taken all the same: it is the next one shown.
  assert.equal(f.service.sendImage(id,one),true);
  await delay(1150);
  const shown=frames(f.peers[1]);
  assert(shown.length>=3,'expected the newest frame again every 500 ms, got '+shown.length);
  // (Within half a second of each other, the newer of the two is the one shown.)
  assert.deepEqual(shown.slice(-2),[one,one].map(image=>image.toString('base64')));
});

// 12/04: a group photo asked for on the camera came out without V (production, SeedRealtime, twice in one call) or
// from words alone (Candidate). Who must be in it is weighed from the caller's words; only `camera` and `v` are added.
test('a model whose traits ask for it gets V and the camera put into a picture the caller wants them in',async t=>{
  const {modelTraits}=await import('./capabilities.mjs');
  for(const model of ['seedrealtime','grok']){
    const commands=[],lent=[],judged=[];
    const f=await fixture(undefined,model,{apiKeys:{seedrealtime:'test',grok:'fixture-key'},ownerMedia:true,lendFrame:fakeFrameLender(lent),
      assets:{available:false,share:async query=>query==='standing:v'?{url:'https://lent.test/v-avatar.jpg'}:null},
      traitsFor:name=>({...modelTraits(name),directVision:true}),
      visualSubjects:async input=>{judged.push(input);return {withV:true,withCamera:true,probabilities:{withV:0.9,withCamera:0.8},ms:5};},
      mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:'https://cdn.test/made.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
    t.after(()=>f.service.dispose());
    const id=f.reservation.voiceSessionId,delivered=callId=>f.audit.find(e=>e.type==='tool.delivered'&&e.callId===callId);
    const call=(callId,args)=>model==='seedrealtime'
      ?f.event({type:'response.function_call_arguments.done',items:[{call_id:callId,name:'create_visual',arguments:JSON.stringify(args)}]})
      :f.call('create_visual',args,callId);
    f.service.sendImage(id,Buffer.from([255,216,255,1,2,3,255,217]),{still:true});
    call('together',{kind:'image',prompt:'两个人站在一起',images:['camera']});
    assert(await until(()=>delivered('together')),model);
    if(model==='seedrealtime'){
      assert.equal(judged.length,1);assert.equal(judged[0].cameraOn,true);
      assert.match(commands[0],/--image 'https:\/\/lent\.test\/frame-1\.jpg' --ref 'https:\/\/lent\.test\/v-avatar\.jpg'/u);
      const status=f.audit.find(e=>e.stage==='visual-subjects');
      assert.deepEqual(status.added,['v']);assert.deepEqual(status.images,['camera','v']);
      // A picture on the screen named by the model is left as it is, and is not even asked about.
      call('again',{kind:'image',prompt:'再改一下',images:['camera','v']});
      assert(await until(()=>delivered('again')));
      assert.equal(judged.length,1,'both already named: nothing to ask');
    }else{
      // A model without the trait (the stable ones have none): exactly what it named, and no judge is asked.
      assert.equal(judged.length,0);
      assert.match(commands[0],/--image 'https:\/\/lent\.test\/frame-1\.jpg' '/u);
      assert.doesNotMatch(commands[0],/v-avatar/u);
    }
    await f.service.close(id);
  }
});

// 12/04: with 主动说话 on, SeedRealtime opened caller turns itself on a silent line ("好") and asked for a second picture
// nobody wanted. A turn without the caller's voice is the model's own; a creation needs new words from the caller.
test('with 主动说话 on, a turn on a silent line is the model\'s own, and another creation needs new words from the caller',async t=>{
  const commands=[];
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},ownerMedia:true,
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:`https://cdn.test/made-${commands.length}.png`},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  const up=()=>f.peers.at(-1),event=v=>up().emit('message',Buffer.from(JSON.stringify(v)),false);
  const delivered=callId=>f.audit.find(e=>e.type==='tool.delivered'&&e.callId===callId);
  const turn=(item,text,callId)=>{
    event({type:'conversation.item.input_audio_transcription.completed',item_id:item,question_id:item,transcript:text});
    if(callId)event({type:'response.function_call_arguments.done',question_id:item,items:[{call_id:callId,name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'一只纸船'})}]});
  };
  // The caller asks for a picture (主动说话 still off): made.
  event({type:'conversation.item.input_audio_transcription.started',item_id:'u1'});
  turn('u1','做一张纸船的图','c1');
  assert(await until(()=>delivered('c1')));
  assert.equal(commands.length,1);
  assert.equal(await f.service.setProactive(id,true),true);
  // On a line where nobody has spoken, the model opens a turn of its own (no transcription.started, as upstream sends it;
  // a draft of its words first) and asks for another picture.
  event({type:'conversation.item.input_audio_transcription.delta',item_id:'u2',question_id:'u2',delta:'好'});
  turn('u2','好','c2');
  assert(await until(()=>f.audit.some(e=>e.type==='tool.refused'&&e.callId==='c2')));
  assert(f.audit.some(e=>e.type==='transcript'&&e.own===true&&e.text==='好'),'kept as the model\'s own turn');
  const captions=f.client.sent.filter(e=>e.type==='input.caption');
  assert(!captions.some(e=>e.text==='好'),'its draft is never shown as the caller\'s');
  assert.equal(captions.at(-1).text,'','no caption of the model\'s own turn is left up');
  assert(!f.client.sent.some(e=>e.type!=='input.caption'&&JSON.stringify(e).includes('"好"')),'not shown as the caller\'s words');
  assert.equal(commands.length,1,'nothing made or paid for');
  // The caller speaks (their voice reaches the model) and asks again: made.
  event({type:'conversation.item.input_audio_transcription.started',item_id:'u3'});
  const loud=Buffer.alloc(960);for(let i=0;i<480;i++)loud.writeInt16LE(i%2?6000:-6000,i*2);
  const heard=()=>up().sent.filter(e=>e.type==='input_audio_buffer.append'&&Buffer.from(e.audio??'','base64').some(b=>b!==0)).length>=10;
  for(let i=0;i<300&&!heard();i++){f.client.emit('message',loud,true);await delay(20);}
  assert(heard(),'a second of the caller\'s voice reached the model');
  turn('u3','再做一张','c3');
  assert(await until(()=>delivered('c3')));
  assert.equal(commands.length,2);
});

// 12-13, synthetic call on SeedRealtime's own: with 主动说话 on, the model's first picture named a reference not on the screen
// and was turned away before anything was made; its corrected call right after was refused as "nothing new asked", and no
// picture came at all. A creation counts once its job has started.
test('with 主动说话 on, a creation turned away before it started does not stop the corrected one',async t=>{
  const commands=[];
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},ownerMedia:true,
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:`https://cdn.test/made-${commands.length}.png`},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  const up=()=>f.peers.at(-1),event=v=>up().emit('message',Buffer.from(JSON.stringify(v)),false);
  const result=callId=>up().sent.find(e=>e.type==='conversation.item.create'&&e.item?.call_id===callId)??f.audit.find(e=>e.type==='tool.delivered'&&e.callId===callId);
  assert.equal(await f.service.setProactive(id,true),true);
  event({type:'conversation.item.input_audio_transcription.started',item_id:'u1'});
  const loud=Buffer.alloc(960);for(let i=0;i<480;i++)loud.writeInt16LE(i%2?6000:-6000,i*2);
  const heard=()=>up().sent.filter(e=>e.type==='input_audio_buffer.append'&&Buffer.from(e.audio??'','base64').some(b=>b!==0)).length>=10;
  for(let i=0;i<300&&!heard();i++){f.client.emit('message',loud,true);await delay(20);}
  event({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',question_id:'u1',transcript:'做一张纸船的图'});
  const create=(callId,args)=>event({type:'response.function_call_arguments.done',question_id:'u1',items:[{call_id:callId,name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'一只纸船',...args})}]});
  create('c1',{kind:'poster'});
  assert(await until(()=>result('c1')));
  await delay(50);
  assert.equal(commands.length,0,'arguments it cannot take: nothing made');
  create('c2',{});
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='c2')||f.audit.some(e=>e.type==='tool.refused'&&e.callId==='c2')));
  assert(!f.audit.some(e=>e.type==='tool.refused'&&e.callId==='c2'),'the corrected call is not refused');
  assert.equal(commands.length,1,'made');
  // And now one has been made: another without new words from the caller is refused.
  create('c3',{});
  assert(await until(()=>f.audit.some(e=>e.type==='tool.refused'&&e.callId==='c3')));
  assert.equal(commands.length,1);
});

test('with 主动说话 on, the answer to a turn the model opened itself is stopped while a picture is still being made',async t=>{
  let finish;const made=new Promise(resolve=>{finish=resolve;});
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},ownerMedia:true,
    mediaCli:{forCall:async()=>({execute:async()=>{await made;return {isError:false,media:{kind:'image',url:'https://cdn.test/made.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>{finish();f.service.dispose();});
  const id=f.reservation.voiceSessionId;
  assert.equal(await f.service.setProactive(id,true),true);
  const up=()=>f.peers.at(-1),event=v=>up().emit('message',Buffer.from(JSON.stringify(v)),false);
  event({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',question_id:'u1',transcript:'做一张纸船的图'});
  event({type:'response.function_call_arguments.done',question_id:'u1',items:[{call_id:'c1',name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'一只纸船'})}]});
  assert(await until(()=>f.audit.some(e=>e.type==='tool.call'&&e.callId==='c1')));
  // The model opens a turn of its own on the silent line and starts answering it before its words are final.
  event({type:'response.created',question_id:'own1'});
  event({type:'response.output_audio.delta',question_id:'own1',response_id:'own1',delta:Buffer.alloc(960).toString('base64')});
  event({type:'conversation.item.input_audio_transcription.completed',item_id:'own1',question_id:'own1',transcript:'好'});
  assert(await until(()=>f.client.sent.some(e=>JSON.stringify(e).includes('audio.clear'))),'its answer is cleared from the phone');
  assert(up().sent.some(e=>e.type==='response.cancel'));
  assert(f.audit.some(e=>e.type==='transcript'&&e.own===true));
});

// The same day the rule above first judged by time since the voice, and hid two of the caller's real sentences: with
// 主动说话 on, their final words came more than 1.5 s after they spoke. The caller's voice since their last turn decides.
test('with 主动说话 on, the caller\'s words that come late after they spoke are still the caller\'s',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  assert.equal(await f.service.setProactive(f.reservation.voiceSessionId,true),true);
  const up=()=>f.peers.at(-1),event=v=>up().emit('message',Buffer.from(JSON.stringify(v)),false);
  const loud=Buffer.alloc(960);for(let i=0;i<480;i++)loud.writeInt16LE(i%2?6000:-6000,i*2);
  const voiced=()=>up().sent.filter(e=>e.type==='input_audio_buffer.append'&&Buffer.from(e.audio??'','base64').some(b=>b!==0)).length;
  for(let i=0;i<300&&voiced()<10;i++){f.client.emit('message',loud,true);await delay(20);}
  await delay(2000);
  event({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',question_id:'u1',transcript:'来，我们一起合个影吧'});
  assert(await until(()=>f.audit.some(e=>e.type==='transcript'&&e.role==='user'&&e.text==='来，我们一起合个影吧')));
  assert(!f.audit.some(e=>e.type==='transcript'&&e.own===true),'the caller\'s, not the model\'s own');
});

test('a tool call\'s own arguments are audited only when the service is started to', async t => {
  for (const on of [false, true]) {
    const f = await fixture(undefined, 'grok', {auditToolArguments: on});
    t.after(() => f.service.dispose());
    f.call('current_time', {timezone: 'Asia/Shanghai'}, 'time-' + on);
    await delay(20);
    const rows = f.audit.filter(e => e.type === 'tool.arguments');
    if (on) assert.deepEqual(rows.map(e => [e.name, e.args]), [['current_time', '{"timezone":"Asia/Shanghai"}']]);
    else assert.equal(rows.length, 0);
  }
});

// App call of 12/05 00:23: with 主动说话 on, SeedRealtime starts answering before the caller's words are final; the rest of
// those words cut V after a few words, every turn. The words of the question V answers are not an interruption.
test('with 主动说话 on, the rest of the question V is already answering does not stop V; a new question does',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'}});
  t.after(()=>f.service.dispose());
  assert.equal(await f.service.setProactive(f.reservation.voiceSessionId,true),true);
  const up=()=>f.peers.at(-1),event=v=>up().emit('message',Buffer.from(JSON.stringify(v)),false);
  const clears=()=>f.client.sent.filter(e=>JSON.stringify(e).includes('audio.clear')).length;
  event({type:'conversation.item.input_audio_transcription.started',item_id:'q1',question_id:'q1'});
  event({type:'conversation.item.input_audio_transcription.delta',item_id:'q1',question_id:'q1',delta:'你又'});
  // The answer starts before the question's words are final, and the phone plays it.
  event({type:'response.created',question_id:'q1'});
  event({type:'response.output_audio.delta',question_id:'q1',response_id:'r1',delta:Buffer.alloc(9600).toString('base64')});
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  await delay(30);
  event({type:'conversation.item.input_audio_transcription.delta',item_id:'q1',question_id:'q1',delta:'你又会讲英文啦'});
  event({type:'conversation.item.input_audio_transcription.completed',item_id:'q1',question_id:'q1',transcript:'你又会讲英文啦？'});
  await delay(30);
  assert.equal(clears(),0,'V plays on');
  assert(!up().sent.some(e=>e.type==='response.cancel'));
  // The caller starts a new sentence over V: it stops.
  event({type:'conversation.item.input_audio_transcription.started',item_id:'q2',question_id:'q2'});
  event({type:'conversation.item.input_audio_transcription.delta',item_id:'q2',question_id:'q2',delta:'等一下等一下'});
  assert(await until(()=>clears()>0),'a new question over V stops it');
});

test('SeedRealtime on SeedDuplex\'s adapter: SeedDuplex\'s path, its own address, model, voice and camera',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'sr-key'},nativeRuntimeVersion:1,traitsFor:currentTraits});
  t.after(()=>f.service.dispose());
  assert.equal(f.upstream.url,SEED_REALTIME_UPSTREAM);
  const create=f.upstream.sent.find(e=>e.type==='session.create');
  assert.equal(create.session.model,'1.3.0.0');
  assert.match(create.session.audio.output.voice,/_jupiter_bigtts$/);
  assert.equal(create.extension.video.frame_format,'JPEG');
  // SeedDuplex's full-duplex path (no SeedRealtime-only turn handling).
  const media=f.audit.find(e=>e.type==='call.media');
  assert.equal(media.nativeDuplex,true);
  // The camera's frames reach the model.
  assert.equal(f.service.sendImage(f.reservation.voiceSessionId,Buffer.from('jpeg')),true);
  assert(f.upstream.sent.some(e=>e.type==='input_image_buffer.append'));
});
// Trait scriptAsResult (a Candidate's, capabilities.mjs traitsWith): a Doubao lesson's call stays open until the
// script is written and is answered with the script, which the model reads in its own turn; the service does not
// speak it. The model's reading is still V's lesson to the service (the floor judge's `scripted` playback).
// (SeedRealtime by default runs on SeedDuplex's adapter; on its own adapter, the rollback trial, the reading is also
// marked as V's lesson for the floor judge.)
for(const [model,trials] of [['seedrealtime',[]],['seedrealtime',['seedrealtime-own-adapter']],['seeduplex',[]]])test(`${model}${trials.length?' ('+trials+')':''} with scriptAsResult: the lesson call is answered with its script, read by the model`,async t=>{
 let release;const written=new Promise(resolve=>release=resolve);
 const lesson={available:true,prepare:async()=>{await written;return {say:'海豚用回声找鱼。声音碰到鱼会弹回来。'};}};
 const f=await fixture(undefined,model,{apiKeys:{seedrealtime:'test',seeduplex:'test'},lesson,traitsFor:traitsWith(JSON.stringify({[model]:{scriptAsResult:true}}),traitsWithTrials(trials))});
 t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'讲讲海豚怎么找鱼'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-call',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
 const results=()=>f.upstream.sent.filter(e=>e.type==='conversation.item.create'&&e.items?.some(item=>item.call_id==='lesson-call'));
 assert(await until(()=>f.audit.some(e=>e.type==='tool.call'&&e.name==='explain_on_board')));
 await delay(40);
 assert.equal(results().length,0,'not answered ("好，我讲讲") while the script is written');
 release();
 assert(await until(()=>results().length===1));
 const given=JSON.parse(results()[0].items.find(item=>item.call_id==='lesson-call').content[0].text);
 assert.equal(given.script,'海豚用回声找鱼。声音碰到鱼会弹回来。');assert.match(given.instruction,/逐字读完/u);
 await delay(30);
 assert.equal(results().length,1,'answered once');
 assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&/海豚/u.test(e.text)),'the service does not speak it');
 if(trials.includes('seedrealtime-own-adapter')){
  f.event({type:'response.created',question_id:'read'});
  f.event({type:'response.output_audio.delta',response_id:'read-audio',question_id:'read',delta:Buffer.alloc(9600).toString('base64')});
  assert(await until(()=>f.client.sent.some(e=>e.type==='audio'&&e.source==='injected-speech')),'the reading is V\'s lesson to the floor judge');
  assert(f.audit.some(e=>e.type==='call.provider-status'&&e.stage==='script-read'));
 }
});
// Without scriptAsResult a lesson's script reaches a model as it did before: Gemini 4 Live announces it as a notice,
// not as a script to read word for word (that is scriptAsResult's, and not A/B'd for Gemini's lessons).
test('Gemini 4 Live: a lesson script is announced as before scriptAsResult',async t=>{
 const lesson={available:true,prepare:async()=>({say:'海豚用回声找鱼。声音碰到鱼会弹回来。'})};
 // (Gemini is ready once its setup is answered.)
 const beforeAttach=({peers})=>{peers.push=function(ws){Array.prototype.push.call(this,ws);const send=ws.send.bind(ws);ws.send=raw=>{send(raw);if(JSON.parse(raw).setup)setImmediate(()=>ws.emit('message',Buffer.from(JSON.stringify({setupComplete:{}})),false));};return this.length;};};
 const f=await fixture(undefined,'gemini-4-live',{apiKeys:{geminiLive:'test'},lesson,beforeAttach});
 t.after(()=>f.service.dispose());
 f.event({toolCall:{functionCalls:[{id:'lesson-call',name:'explain_on_board',args:{topic:'海豚怎么找鱼'}}]}});
 const notice=()=>f.upstream.sent.find(e=>typeof e.realtimeInput?.text==='string'&&/海豚用回声找鱼/u.test(e.realtimeInput.text));
 assert(await until(notice),'the script reaches Gemini');
 assert.match(notice().realtimeInput.text,/简短播报这条消息/u);
 assert.doesNotMatch(notice().realtimeInput.text,/逐字读/u);
});
// On production's own traits (no Candidate setting) a SeedRealtime lesson is the model's reading: the call is held and
// answered with the script. SeedDuplex's is not yet: its call is answered at once and the service speaks the script.
for(const [model,held] of [['seedrealtime',true],['seeduplex',false]])test(`${model} on production's traits ${held?'holds the lesson call for its script':'speaks the script itself'}`,async t=>{
 const lesson={available:true,prepare:async()=>({say:'海豚用回声找鱼。声音碰到鱼会弹回来。'})};
 const f=await fixture(undefined,model,{apiKeys:{seedrealtime:'test',seeduplex:'test'},lesson,traitsFor:currentTraits});
 t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'讲讲海豚怎么找鱼'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-call',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
 const results=()=>f.upstream.sent.filter(e=>e.type==='conversation.item.create'&&e.items?.some(item=>item.call_id==='lesson-call'));
 const spoken=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit'||e.type==='speech_text_buffer.append');
 assert(await until(()=>held?results().length===1:spoken().length>0));
 if(held)assert.equal(JSON.parse(results()[0].items.find(item=>item.call_id==='lesson-call').content[0].text).script,'海豚用回声找鱼。声音碰到鱼会弹回来。');
 else assert(!results().some(e=>/海豚用回声找鱼/u.test(JSON.stringify(e))),'the script is not handed to the model');
});
test('scriptAsResult: a script that is not written answers the held call with "explain it yourself"',async t=>{
 const lesson={available:true,prepare:async()=>null};
 const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson,traitsFor:traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:true}}))});
 t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'讲讲海豚怎么找鱼'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson-call',name:'explain_on_board',arguments:JSON.stringify({topic:'海豚怎么找鱼'})}]});
 const results=()=>f.upstream.sent.filter(e=>e.type==='conversation.item.create'&&e.items?.some(item=>item.call_id==='lesson-call'));
 assert(await until(()=>results().length===1));
 const given=JSON.parse(results()[0].items[0].content[0].text);
 assert.equal(given.lessonUnavailable,true);assert.match(given.instruction,/自己直接/u);
 assert(!f.upstream.sent.some(e=>e.type==='conversation.item.create'&&e.items?.some(item=>item.role==='user')),'no made-up caller turn');
});
// explains:'speech' on a function-tool model: no lesson tool; told to explain in its own words, and the page follows.
test('a Doubao that explains in its own words has no lesson tool and is told to explain itself',async t=>{
 const lesson={available:true,prepare:async()=>({say:'x'})};
 const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson,catalog:['memory_search','web_search','web_fetch','exec','process','openclaw_agent_control'],traitsFor:traitsWith(JSON.stringify({seedrealtime:{explains:'speech'}}))});
 t.after(()=>f.service.dispose());
 const session=f.upstream.sent.find(e=>e.type==='session.create').session;
 assert(!session.tools.some(tool=>tool.name==='explain_on_board'));
 assert.match(session.instructions,/你说的话会被自动配成屏幕上的图示/u);assert.doesNotMatch(session.instructions,/调用 explain_on_board 时只说/u);
 assert.doesNotMatch(session.instructions,/六到十句|当面讲课/u);
 assert.match(session.instructions,/详细讲解、完整清单或故事时按要求讲全/u);
 assert.equal(f.service.unscripted(f.reservation.voiceSessionId),true);
 const production=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson});
 t.after(()=>production.service.dispose());
 const before=production.upstream.sent.find(e=>e.type==='session.create').session;
 assert(before.tools.some(tool=>tool.name==='explain_on_board'));assert.doesNotMatch(before.instructions,/你说的话会被自动配成屏幕上的图示/u);
});

test('recommend_places: offered with the places trait where lessons are, told to the model, and its script said like a lesson',async t=>{
 // Made-up places (test material only).
 const looked=[],written=[];
 const places={search:{available:true,search:async args=>{looked.push(args);return {places:[{key:'k1',name:'Fixture Noodle Bar',lat:31.2,lng:121.4,price:'$$'}],center:null,from:'named',anchor:'Fixture Station'};}},
  recommender:{available:true,hold(){},recommend:async args=>{written.push(args);return {say:'Fixture Noodle Bar 离车站最近。',cards:args.found.places};}}};
 const lesson={available:true,prepare:async()=>({say:'x'})};
 const withPlaces=model=>({...currentTraits(model),places:true});
 const f=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson,places,traitsFor:withPlaces});t.after(()=>f.service.dispose());
 const session=f.upstream.sent.find(e=>e.type==='session.update').session;
 assert(session.tools.some(tool=>tool.name==='recommend_places'));
 assert.match(session.instructions,/recommend_places/u);
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'车站附近有什么好吃的面馆'});
 f.call('recommend_places',{want:'车站附近的面馆',query:'noodles',near:'Fixture Station'},'places');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='places')));
 assert.deepEqual(looked[0].near,'Fixture Station');assert.equal(looked[0].here,null);
 assert.equal(written[0].ask,'车站附近有什么好吃的面馆');
 assert.deepEqual(f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='places').result,{placesDelivered:true,cards:1});
 assert(f.audit.some(e=>e.type==='places.lookup'&&e.from==='named'&&e.found===1));
 // Without the trait (today's grok, and the stable models) the tool is not there and nothing is said of it.
 const plain=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson,places});t.after(()=>plain.service.dispose());
 const without=plain.upstream.sent.find(e=>e.type==='session.update').session;
 assert(!without.tools.some(tool=>tool.name==='recommend_places'));
 assert(!without.instructions.includes('recommend_places'));
});

test('show_route: offered beside recommend_places when the lookup can route, and its facts come back as an ordinary result for the model to say',async t=>{
 // Made-up route (test material only).
 const asked=[],shown=[];
 const way={mode:'driving',metres:45200,seconds:2900,from:{name:'Fixture Square',lat:31.22,lng:121.47},to:{name:'Fixture Airport',lat:31.15,lng:121.8},steps:['Fixture Road east'],line:[[121.47,31.22],[121.8,31.15]]};
 const places={search:{available:true,search:async()=>({places:[],center:null,from:'none'}),route:async args=>{asked.push(args);return {route:way};}},
  recommender:{available:true,hold(){},recommend:async()=>null,shelf:{idOf:()=>''},showRoute:value=>shown.push(value)}};
 const lesson={available:true,prepare:async()=>({say:'x'})};
 const f=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson,places,traitsFor:model=>({...currentTraits(model),places:true})});t.after(()=>f.service.dispose());
 const session=f.upstream.sent.find(e=>e.type==='session.update').session;
 assert(session.tools.some(tool=>tool.name==='show_route'));
 assert.match(session.instructions,/show_route/u);
 f.call('show_route',{to:'Fixture Airport',from:'Fixture Square'},'route');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='route')));
 assert.equal(asked[0].to,'Fixture Airport');assert.equal(asked[0].from,'Fixture Square');assert.equal(asked[0].here,null);
 assert.equal(shown[0].route,way);
 assert.match(f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='route').result.route,/开车 45 公里/u);
 // A lookup that cannot route (no map tool): only recommend_places.
 const noRoute=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson,places:{...places,search:{...places.search,route:null}},traitsFor:model=>({...currentTraits(model),places:true})});t.after(()=>noRoute.service.dispose());
 const tools=noRoute.upstream.sent.find(e=>e.type==='session.update').session.tools;
 assert(tools.some(tool=>tool.name==='recommend_places')&&!tools.some(tool=>tool.name==='show_route'));
});

test('recommend_places: Grok, the one model not kept up to date, sends its provider the same first request, byte for byte, with places on or off',async t=>{
 const places={search:{available:true,search:async()=>({places:[],center:null,from:'none'})},recommender:{available:true,hold(){},recommend:async()=>null}};
 const lesson={available:true,prepare:async()=>({say:'x'})};
 // Every model V keeps up to date has the trait (Tianyi, 12-06); Grok does not.
 for(const model of ['seeduplex','seedrealtime','gemini-4-live','gpt-live-11'])assert.equal(currentTraits(model).places,true,model);
 assert(!currentTraits('grok').places);
 // (Times and the call's own ids are the clock's and the call's, not the change's.)
 const first=f=>JSON.stringify(f.peers.flatMap(peer=>peer.sent).slice(0,3)).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu,'id').replace(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?/gu,'T').replace(/\d{1,2}:\d{2}/gu,'t');
 const on=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson,places});t.after(()=>on.service.dispose());
 const off=await fixture(async()=>({ok:true,output:{}}),'grok',{lesson});t.after(()=>off.service.dispose());
 assert(first(on).length>200);
 assert.equal(first(on),first(off));
 // SeedDuplex, now offered it: the tool and its routing are there, without a lesson tool being needed.
 const duplex=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{places});t.after(()=>duplex.service.dispose());
 assert.match(first(duplex),/recommend_places/u);
 // GPT Live's router is told the same routing when the call offers the tool.
 assert.match(routerNotes({places:true}),/recommend_places/u);
 assert(!routerNotes({}).includes('recommend_places'));
});
// The lite backend (lite-backend.mjs, VOICE_LESSON_THINK): a held model gets the answer's opening as soon as it is
// written, and asks for the rest with the same tool; the rest reaches it even when it asks before the rest is written.
test('lite backend: the opening answers the held call, and the rest answers the next call of the same turn',async t=>{
 let release;const written=new Promise(resolve=>release=resolve);
 const lesson={available:true,think:{opening:2},prepare:async({onPart})=>{
  onPart({kind:'discuss',say:'我建议先修稳定性。上周掉线最多。',sentences:['我建议先修稳定性。','上周掉线最多。']});
  await written;
  return {say:'我建议先修稳定性。上周掉线最多。新功能可以等。你觉得呢？',kind:'discuss',handoff:null,opened:2,rest:'新功能可以等。你觉得呢？'};}};
 const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson,traitsFor:traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:true}}))});
 t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'下一步做什么好'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'think-1',name:'explain_on_board',arguments:JSON.stringify({topic:'下一步做什么'})}]});
 const result=id=>{const e=f.upstream.sent.find(e=>e.type==='conversation.item.create'&&e.items?.some(item=>item.call_id===id));return e&&JSON.parse(e.items.find(item=>item.call_id===id).content[0].text);};
 assert(await until(()=>result('think-1')));
 assert.equal(result('think-1').script,'我建议先修稳定性。上周掉线最多。');
 assert.match(result('think-1').instruction,/再调用一次 explain_on_board/u);
 // The model asks for the rest before it is written: the call waits for it.
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'think-2',name:'explain_on_board',arguments:JSON.stringify({topic:'接着说'})}]});
 await delay(40);
 assert.equal(result('think-2'),undefined);
 release();
 assert(await until(()=>result('think-2')));
 assert.equal(result('think-2').script,'新功能可以等。你觉得呢？');
 assert.doesNotMatch(result('think-2').instruction,/再调用一次/u);
 assert(f.audit.some(e=>e.type==='lesson.continued'&&e.from==='think-1'&&e.chars>0));
});
// Discussion mode (discussion.mjs, 12-12): while V thinks it is told it is V thinking, not
// someone it waits for; once it has said what it thought, the voice model is told a discussion is on; and each caller
// turn after that is judged and logged with whether it went to the writer, without holding anything.
test('lite backend: V thinks for itself, then the voice model is told a discussion is on and each turn after it is observed',async t=>{
 const lesson={available:true,think:{opening:0},prepare:async()=>({say:'我建议先把挂断后的那一段做实。',kind:'discuss',handoff:null})};
 const judged=[];
 const discussionJudge=async input=>{judged.push(input);return {discussion:/更好/u.test(input.turn),probability:/更好/u.test(input.turn)?0.9:0.1,ms:5};};
 const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson,discussionJudge,traitsFor:traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:false}}))});
 t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'我们讨论一下产品下一步'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'think-1',name:'explain_on_board',arguments:JSON.stringify({topic:'产品下一步'})}]});
 const result=id=>{const e=f.upstream.sent.find(e=>e.type==='conversation.item.create'&&e.items?.some(item=>item.call_id===id));return e&&JSON.parse(e.items.find(item=>item.call_id===id).content[0].text);};
 assert(await until(()=>result('think-1')));
 assert.match(result('think-1').instruction,/不要自己回答这个问题/u);
 assert.doesNotMatch(result('think-1').instruction,/稍后播报/u);
 assert(await until(()=>f.audit.some(e=>e.type==='discussion.on')));
 const note=()=>f.upstream.sent.find(e=>e.type==="conversation.item.create"&&e.items?.some(item=>/讨论状态/u.test(item.content?.[0]?.text??"")));
 assert(await until(note,3000));
 assert.match(note().items.map(item=>item.content[0].text).join('\n'),/正在讨论「产品下一步」/u);
 // Nothing is judged before the discussion; after it, each turn is, and logged once the next one starts.
 assert.equal(judged.length,0);
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'more',transcript:'还有更好的办法吗'});
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ok',transcript:'行，就这样'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'think-2',name:'explain_on_board',arguments:JSON.stringify({topic:'好的'})}]});
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'bye',transcript:'拜拜'});
 assert(await until(()=>f.audit.filter(e=>e.type==='discussion.turn').length>=2));
 const turns=f.audit.filter(e=>e.type==='discussion.turn');
 assert.deepEqual(turns.map(e=>[e.turn,e.discussion,e.toWriter]),[[1,true,false],[2,false,true]]);
 assert.equal(judged[0].topic,'产品下一步');
});
// The next candidate call (12-12 13:01): V said its line before calling, then a second one when told to "短短应一声"; and
// twice it said it would think about a discussion turn and called nothing. V acknowledges once, and such a turn is taken
// by the writer, started by the host with the caller's words.
test('lite backend: V acknowledges once, and a discussion turn V only acknowledged is thought about by the host',async t=>{
 const topics=[];
 const lesson={available:true,think:{opening:0},prepare:async({topic})=>{topics.push(topic);return {say:`关于「${topic}」，我建议先做最小的一步。`,kind:'discuss',handoff:null};}};
 const discussionJudge=async({turn})=>({discussion:!/就这样/u.test(turn),probability:/就这样/u.test(turn)?0.1:0.95,ms:5});
 const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson,discussionJudge,traitsFor:traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:false}}))});
 t.after(()=>f.service.dispose());
 const result=id=>{const e=f.upstream.sent.find(e=>e.type==='conversation.item.create'&&e.items?.some(item=>item.call_id===id));return e&&JSON.parse(e.items.find(item=>item.call_id===id).content[0].text);};
 // V speaks its line, then calls: it is not told to speak again.
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'我们讨论一下产品下一步'});
 f.event({type:'response.created',response:{id:'r1'}});
 f.event({type:'response.output_text.delta',response_id:'r1',delta:'好，我想一想。'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'think-1',name:'explain_on_board',arguments:JSON.stringify({topic:'产品下一步'})}]});
 assert(await until(()=>result('think-1')));
 assert.match(result('think-1').instruction,/已经应过一声了：现在停下/u);
 f.event({type:'response.done',response:{id:'r1',status:'completed'}});
 assert(await until(()=>f.audit.some(e=>e.type==='discussion.on')));
 // A discussion turn V only acknowledged: the host starts the writer with the caller's words.
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'more',transcript:'还有更好的办法吗'});
 f.event({type:'response.created',response:{id:'r2'}});
 f.event({type:'response.output_text.done',response_id:'r2',text:'我再想想。'});
 f.event({type:'response.done',response:{id:'r2',status:'completed'}});
 assert(await until(()=>f.audit.some(e=>e.type==='discussion.started'),3000));
 assert(await until(()=>topics.length===2,3000));
 assert.equal(topics[1],'还有更好的办法吗');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&String(e.callId).startsWith('host-lesson-')),3000));
 // A short confirmation is not.
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ok',transcript:'行，就这样'});
 f.event({type:'response.created',response:{id:'r3'}});
 f.event({type:'response.output_text.done',response_id:'r3',text:'好。'});
 f.event({type:'response.done',response:{id:'r3',status:'completed'}});
 // A turn V answered at length is left alone too.
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'why',transcript:'为什么要先做这一步'});
 f.event({type:'response.created',response:{id:'r4'}});
 f.event({type:'response.output_text.done',response_id:'r4',text:'因为最小的一步最快能看到用户会不会回来，两周就有数据，做错了也只浪费两周，而且这一步做完以后，后面的每个功能都能直接用上它留下的数据和用户反馈。'});
 f.event({type:'response.done',response:{id:'r4',status:'completed'}});
 await delay(400);
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'bye',transcript:'拜拜'});
 assert(await until(()=>f.audit.filter(e=>e.type==='discussion.turn').length>=3,3000));
 assert.deepEqual(f.audit.filter(e=>e.type==='discussion.turn').map(e=>[e.turn,e.discussion,e.toWriter,e.started??false]),[[1,true,true,true],[2,false,false,false],[3,true,false,false]]);
 assert.equal(topics.length,2);
});
// A synthetic call on the candidate (12-12 14:06): told it was thinking, SeedRealtime answered the question itself in the same
// reply; the writer's answer was then read after it, the same thing twice. It is not said after such an answer.
test('lite backend: an answer V gave itself while the writer worked is not followed by the writer\'s',async t=>{
 let release;const written=new Promise(resolve=>release=resolve);
 const lesson={available:true,think:{opening:0},prepare:async()=>{await written;return {say:'我建议先做素材体检，再谈搜索。',kind:'discuss',handoff:null};}};
 const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},lesson,traitsFor:traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:false}}))});
 t.after(()=>f.service.dispose());
 const result=id=>{const e=f.upstream.sent.find(e=>e.type==='conversation.item.create'&&e.items?.some(item=>item.call_id===id));return e&&JSON.parse(e.items.find(item=>item.call_id===id).content[0].text);};
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'这个产品下一步怎么做'});
 f.event({type:'response.created',response:{id:'r1'}});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'think-1',name:'explain_on_board',arguments:JSON.stringify({topic:'产品下一步'})}]});
 assert(await until(()=>result('think-1')));
 // A second call for the same turn: told it is already being thought about, and not to answer it.
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'think-2',name:'explain_on_board',arguments:JSON.stringify({topic:'产品下一步'})}]});
 assert(await until(()=>result('think-2')));
 assert.match(result('think-2').instruction,/已经在想了.*不要自己回答这个问题/u);
 f.event({type:'response.output_text.done',response_id:'r1',text:'我想一想。想清楚了，别把搜索做得更准，真正能让客户掏钱的是对着脚本盘出素材缺口，告诉剪辑该补拍什么，所以下一步先做一键体检报告，再按报告卖补拍和整理的服务，先拿两家老客户试一个月看看效果。'});
 f.event({type:'response.done',response:{id:'r1',status:'completed'}});
 release();
 // (Where V's own long answer is still cut while a lesson is written, the writer's answer is said instead; where it is
 // not cut (#411), the writer's answer is not said after it. Either way the caller hears one answer.)
 assert(await until(()=>f.audit.some(e=>['lesson.superseded','speech.lesson-preempt-cut'].includes(e.type)),4000));
 const cut=f.audit.some(e=>e.type==='speech.lesson-preempt-cut');
 if(!cut){await delay(200);assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&/素材体检/u.test(e.text??'')));}
});

for(const client of ['web','app']) test(client+' current SeedRealtime on SeedDuplex keeps long audio interruptible at the relay',async t=>{
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'fixture'},nativeRuntimeVersion:client==='app'?1:undefined,traitsFor:currentTraits});
  t.after(()=>f.service.dispose());
  assert.equal(f.upstream.url,SEED_REALTIME_UPSTREAM);
  const begin=id=>{
    f.event({type:'response.created',response:{id}});
    f.event({type:'response.output_audio.started',response_id:id});
  };
  const packet=id=>f.event({type:'response.output_audio.delta',response_id:id,delta:Buffer.alloc(24000).toString('base64')});
  begin('old');
  for(let i=0;i<40;i++)packet('old');
  f.event({type:'response.output_audio.done',response_id:'old'});
  f.event({type:'response.done',response:{id:'old',status:'completed'}});
  const sent=id=>f.audit.filter(e=>e.type==='audio'&&e.responseId===id);
  assert(sent('old').length>0 && sent('old').length<=8);
  assert.equal(clientEffects(f,client==='app'?'audio.complete':'audio.done').length,0);
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'interrupt'});
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'interrupt',transcript:'换个话题'});
  begin('new');packet('new');
  assert.equal(sent('new').length,1);
  const count=sent('old').length;
  await delay(330);
  assert.equal(sent('old').length,count);
  assert.equal(clientEffects(f,'audio.clear').length,1);
});

test('live delivery replaces pacing cues while leaving identity and account boundaries intact',async()=>{
 const {V_FRONTEND_PERSONA}=await import('../gpt-live-h5/persona.mjs');
 const {V_CONVERSATION_PERSONA,TURN_GUIDANCE}=await import('./live-dialogue-policy.mjs');
 const {gptLiveDelegationPolicy}=await import('./gpt-live-provider.mjs');
 for(const model of ['ultra','seedrealtime']){
  const original=directInstructions([], '', model, {liveCadence:false});
  const next=directInstructions([], '', model);
  assert(original.startsWith(V_FRONTEND_PERSONA));
  assert(next.startsWith(V_CONVERSATION_PERSONA));
  assert(next.includes(TURN_GUIDANCE));
  assert.doesNotMatch(next,/one notch slower|thinking cue|我想一下/u);
  assert(next.length < original.length);
  const unverified=directInstructions([], '',model,{unidentified:true});
  assert.match(unverified,/身份尚未确认/u);
  assert.match(unverified,/没有账号工具权限/u);
  assert.match(next,/Agency and judgment:/u);
 }
 assert(gptLiveDelegationPolicy(new Set()).includes(TURN_GUIDANCE));
 for(const model of ['seeduplex','grok'])assert(directInstructions([], '', model).startsWith(V_FRONTEND_PERSONA));
});

for (const shown of [true,false]) test('D reports the interactive display receipt without a second card, shown='+shown,async t=>{
 const messages=[], receipts=[];
 const f=await fixture(undefined,'x',{
  workspaceOwner:true,ownerMedia:true,
  projectReceipt:ids=>{receipts.push(ids);return {shown};},
  ultra:{workspaceSocket:'/tmp/no-voice-workspace-here.sock',asrKey:'fixture',speculateMs:0,
   createAsr(){return {connect:async()=>{},append(){},close(){}};},
   chat:scriptedUltra(createUltraChat,async function*(r){
    messages.push(r.messages);
    if(messages.length===1){
     yield {type:'tools',calls:[{id:'app-1',name:'delegate_to_v',args:{voice:'我去改。',question:'改节拍练习。'}}]};
     return;
    }
    yield {type:'text',text:'改好了。'};
   }),
   async speak(_,{onPcm}){onPcm(Buffer.alloc(4800,1));}},
 });
 t.after(()=>f.service.dispose());
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'请后台改节拍练习。'})),false);
 await until(()=>f.audit.some(e=>e.type==='backend.started'));
 const text=shown?'已改好。':'已保存。'+'练习说明。'.repeat(40);
 f.completeBackend(text);
 const terminal=()=>messages.flat().find(m=>m.tool_call_id==='app-1'&&JSON.parse(m.content).status==='completed');
 await until(()=>terminal());
 assert.deepEqual(receipts,[{voiceSessionId:f.reservation.voiceSessionId,callId:'app-1',runId:'sdk-fixture-run'}]);
 assert.equal(JSON.parse(terminal().content).shown,shown);
 assert.equal(f.client.sent.filter(e=>e.type==='backend.result').length,0);
});

test('Ultra speaks the completed task after showing the full report, with one backend run',async t=>{
 const report='## 评审记录\n周四下午三点，松林厅，十七人。\n'+'- 测试议题，待确认。\n'.repeat(14);
 const conclusion='周四下午三点在松林厅开会，共十七人。',speech=[],requests=[];
 const f=await fixture(undefined,'ultra',{
  ultra:{asrKey:'fixture',speculateMs:0,createAsr(){return {connect:async()=>{},append(){},close(){}};},
   async *chat({messages}){
    requests.push(messages);
    if(requests.length===1){
     yield {type:'text',text:'我去核对。'};
     yield {type:'tools',calls:[{id:'report-1',name:'delegate_to_v',arguments:'{"question":"核对评审记录"}'}]};
     return;
    }
    const receipt=messages.find(m=>m.tool_call_id==='report-1');
    yield {type:'text',text:receipt&&JSON.parse(receipt.content).status==='completed'?conclusion:'还在核对。'};
   },
   async speak(text,{onPcm}){speech.push(text);onPcm(Buffer.alloc(4800,speech.length));}},
 });
 t.after(()=>f.service.dispose());
 const wait=async(read,why)=>{for(let i=0;i<300&&!read();i++)await delay(5);assert.ok(read(),why);};
 const audio=()=>f.client.sent.filter(e=>e.type==='audio');
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'帮我核对评审记录。'})),false);
 await wait(()=>audio().length&&f.audit.some(e=>e.type==='backend.started'),'initial acknowledgement');
 const first=audio()[0].responseId;
 f.completeBackend(report);
 await wait(()=>audio().some(e=>e.responseId!==first),'new audio after the report');
 assert.deepEqual(f.client.sent.filter(e=>e.type==='backend.result').map(e=>e.text),[report]);
 assert.equal(f.audit.filter(e=>e.type==='backend.started').length,1);
 assert.equal(requests.length,2);
 assert.equal(speech.join(''),'我去核对。'+conclusion);
 assert.equal(requests[1].at(-1).role,'tool');
 assert.deepEqual(JSON.parse(requests[1].at(-1).content),{status:'completed',shown:true,result:report.trim()});
});

test('Ultra owns its tools and goodbye even when the host would insist on another turn',async t=>{
 const asked=[],requests=[],schemas=[];
 const judge=async input=>{asked.push(input);return {promised:true,handOn:true,farewell:true};};
 const f=await fixture(async()=>({ok:true,output:{result:'北站'}}),'ultra',{
  catalog:['sessions_history','read','web_search','exec','process','memory_search'],
  mediaCli:{forCall:async()=>({execute:async()=>assert.fail('unexpected tool')})},
  taskPromise:judge,mediaPromise:judge,taskPromiseTiming:{settleMs:5,silentMs:10},
  ultra:{asrKey:'fixture',speculateMs:0,createAsr(){return {connect:async()=>{},append(){},close(){}};},
   async *chat({messages,tools}){
    schemas.push(tools.map(t=>t.function.name));
    requests.push(messages);
    if(requests.length===1)yield {type:'tools',calls:[{id:'m',name:'memory_search',arguments:'{"query":"车站"}'}]};
    else yield {type:'text',text:'好，我来画一张图。'};
   },
   async speak(_,{onPcm}){onPcm(Buffer.alloc(4800,1));}},
 });
 t.after(()=>f.service.dispose());
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'找一下我们说的车站。'})),false);
 await delay(2100);
 assert.equal(requests.length,2);
 for(const [i,request] of requests.entries()){
  assert.doesNotMatch(request[0].content,/sessions_history|openclaw_tool|原生工具目录/);
  assert(!schemas[i].includes('openclaw_tool'));
  for(const name of ['memory_search','web_search','exec','process','delegate_to_v'])assert(schemas[i].includes(name));
 }
 assert.equal(f.invocations[0].name,'memory_search');
 assert.equal(requests[1].at(-1).role,'tool');
 assert.match(requests[1].at(-1).content,/北站/);
 assert.doesNotMatch(requests[1].at(-1).content,/original_request|continuation/);
 assert.deepEqual(asked,[]);
 assert.equal(f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'||e.type==='call.ending'),false);
});

test('Ultra describes a picture once and can repeat it on the next caller turn',async t=>{
 const requests=[];
 const f=await fixture(undefined,'ultra',{
  mediaCli:{forCall:async()=>({execute:async()=>assert.fail('unexpected tool')})},
  ultra:{asrKey:'fixture',speculateMs:0,
   createAsr(){return {connect:async()=>{},append(){},close(){}};},
   async *chat({messages}){requests.push(messages);yield {type:'text',text:'好，来看看画面。左边是山，右边是湖。'};},
   async speak(_, {onPcm,signal}){if(!signal.aborted)onPcm(Buffer.alloc(4800,1));}},
 });
 t.after(()=>f.service.dispose());
 const send=v=>f.client.emit('message',Buffer.from(JSON.stringify(v)),false);
 const replies=()=>new Set(clientEffects(f,'audio').map(e=>e.responseId)).size;
 const waitForAudio=async count=>{
  for(let i=0;i<300&&replies()<count;i++)await delay(5);
  assert.equal(replies(),count);
 };
 send({type:'text',text:'给我看看风景。'});
 await waitForAudio(1);
 send({type:'playback.state',speaking:true});
 await delay(1400);
 send({type:'playback.state',speaking:false});
 await delay(600);
 assert.equal(f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'),false);
 assert.equal(requests.length,1);
 assert.equal(replies(),1);
 send({type:'text',text:'再讲一遍。'});
 await waitForAudio(2);
 assert.equal(requests.length,2);
});

for(const app of [false,true])test(`camera handover on ${app?'App':'Web'} clears Ultra audio and returns to the same call without leaked speech`,async t=>{
 const requests=[];let asr;
 const f=await fixture(undefined,'ultra',{
  nativeRuntimeVersion:app?1:undefined,apiKeys:{seedrealtime:'fixture'},lendFrame:async()=>({url:'https://example.org/fixture'}),
  mediaCli:{forCall:async()=>({execute:async()=>assert.fail('unexpected tool')})},
  ultra:{asrKey:'fixture',speculateMs:0,
   createAsr(o){asr=o;return {connect:async()=>{},append(){},close(){}};},
   async *chat({messages}){requests.push(messages);yield {type:'text',text:requests.length===1?'有一只特别喜欢散步的小猫。':'我们接着聊。'};},
   async speak(_, {onPcm,signal}){if(!signal.aborted)onPcm(Buffer.alloc(48*(requests.length===1?4500:100),1));}},
 });
 t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 const wait=async(read,why)=>{for(let i=0;i<300&&!read();i++)await delay(5);assert.ok(read(),why);};
 const send=v=>f.client.emit('message',Buffer.from(JSON.stringify(v)),false);
 const audio=()=>clientEffects(f,app?'audio.append':'audio');
 const frame=Buffer.from([255,216,255,4,5,6,255,217]);
 const sharing=step=>f.audit.some(e=>e.stage==='camera-handover'&&e.step===step);
 send({type:'text',text:'讲个故事。'});
 await wait(()=>audio().length,'opening audio');
 const opening=audio()[0].responseId;
 assert.ok(opening);
 send({type:'playback.state',speaking:true});
 assert.equal(await f.service.setProactive(id,true),true);
 f.service.sendImage(id,frame,{still:true});
 await wait(()=>sharing('vision-ready'),'camera connected');
 assert.equal(sharing('to-vision'),false,'wait for a quiet moment or the caller');
 const vision=f.peers[0],fromVision=e=>vision.emit('message',Buffer.from(JSON.stringify(e)),false);
 assert.ok(vision.sent.find(v=>v.type==='session.create')?.extension.extra.enable_proactive_speak);
 assert.ok(vision.sent.some(v=>v.type==='input_image_buffer.append'));
 const pcm=Buffer.alloc(960);
 for(let i=0;i<480;i++)pcm.writeInt16LE(Math.round(9000*Math.sin(2*Math.PI*200*i/24000)),2*i);
 for(let i=0;i<20;i++)f.client.emit('message',pcm,true);
 const say=(text,definite,end)=>asr.onResult({body:{result:{utterances:[{text,definite,start_time:end-400,end_time:end}]}}});
 say('看一下',false,400);
 await wait(()=>sharing('to-vision'),'speaker changed on caller input');
 assert.ok(f.audit.some(e=>e.type==='audio.clear'&&e.reason==='handover'));
 const cut=audio().length;
 say('看一下是什么。',true,400);
 assert.equal(requests.length,1,'Ultra is held');
 fromVision({type:'response.created',response:{id:'camera-reply'}});
 fromVision({type:'response.output_audio.delta',response_id:'camera-reply',delta:Buffer.from(new Float32Array(2400).fill(.25).buffer).toString('base64')});
 await wait(()=>audio().length>cut,'camera audio');
 assert.ok(audio().slice(cut).every(e=>e.responseId!==opening));
 assert.ok(f.service.cameraOff(id));
 assert.ok(sharing('to-primary'));
 const back=audio().length;
 fromVision({type:'response.output_audio.delta',response_id:'camera-reply',delta:Buffer.alloc(960).toString('base64')});
 f.service.sendImage(id,frame,{still:true});
 assert.equal(f.peers.length,1,'late frame did not reconnect');
 send({type:'playback.state',speaking:false});
 send({type:'text',text:'回到刚才的话题。'});
 await wait(()=>audio().length>back,'Ultra answered after camera closed');
 assert.equal(requests.length,2);
 assert.ok(audio().slice(back).every(e=>e.responseId!==opening&&e.responseId!=='camera-reply'));
 assert.equal(f.client.sent.filter(v=>v.type==='ready').length,1);
});

test('Public Ultra can open a published goal without inheriting history or running two opening turns',async t=>{
  const {createTeachService}=await import('../gpt-live-h5/lesson-teach.mjs');
  const teach=createTeachService(),requests=[],pages=[],spoken=[];
  const lesson={id:'sun',rev:7,title:'太阳',screens:[{id:'one',title:'阳光',say:['太阳给我们光。'],ask:'阳光是什么颜色？',blocks:[]}]};
  const f=await fixture(undefined,'ultra',{
    unidentified:true,publicGateway:{publicVoice:true,request:async()=>({groups:[]})},
    loadContext:async()=>assert.fail('must not read any account history'),
    playLesson:async name=>name==='太阳'?lesson:null,
    openClass(id,item){teach.open(id,item);teach.attach(id,{narrate:({note,leadIn})=>f.service.teachingNarrate(id,note,leadIn),page:ops=>pages.push(ops)});},
    lessonGoal:id=>teach.goalOf(id),onSessionEvent:(id,event)=>teach.voiceEvent(id,event),onLessonEnd:id=>teach.close(id),
    ultra:{asrKey:'fixture',speculateMs:0,createAsr(){return {connect:async()=>{},append(){},close(){}};},
      async *chat(req){requests.push(req);
        if(requests.length===1)yield {type:'tools',calls:[{id:'open',name:'play_lesson',arguments:JSON.stringify({name:'太阳'})}]};
        else yield {type:'text',text:'今天我们来认识太阳。'};
      },async speak(text,{onPcm}){spoken.push(text);onPcm(Buffer.alloc(4800,1));}}
  });
  t.after(()=>f.service.dispose());
  f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'我们开始上太阳这一课'})),false);
  await delay(1200);
  assert.ok(requests[0]?.tools.some(x=>x.function.name==='play_lesson'));
  assert.equal(pages.length,1);
  assert.equal(requests.length,2);
  assert.deepEqual(requests[1].tools, [], 'the introductory turn cannot navigate');
  assert.doesNotMatch(JSON.stringify(requests[1].messages),/太阳给我们光/);
  assert.equal(spoken.join('').replace(/\s/g,''),'今天我们来认识太阳。太阳给我们光。阳光是什么颜色？');
  assert.equal(requests[1].messages.filter(m=>m.role==='user').length,1);
});

for (const model of ['grok','seeduplex']) test(model + ' passes a named lesson to the classroom without a second teacher',async t=>{
 const f=await fixture(undefined,model,{unidentified:true,openClass:()=>assert.fail('no local teacher'),
   transferClass:(from,item)=>item.id==='sun',playLesson:async()=>({id:'sun',title:'太阳'})});
 t.after(()=>f.service.dispose());
 if(model==='seeduplex') {
   f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'ask',transcript:'开始上太阳这一课'});
   f.event({type:'response.function_call_arguments.done',items:[{call_id:'start',name:'play_lesson',arguments:JSON.stringify({name:'太阳'})}]});
 } else f.call('play_lesson',{name:'太阳'});
 await until(()=>f.client.sent.some(e=>e.type==='lesson.transfer'));
 assert.equal(f.client.sent.filter(e=>e.type==='lesson.transfer'&&e.from===f.reservation.voiceSessionId).length,1);
});

for (const [profile,options,allowed,ultraOnly] of [
 ['fixed',{ownerMedia:true, workspaceOwner:true}, true],
 ['native owner',{ownerMedia:true,workspaceOwner:true,nativeRuntimeVersion:1}, true],
 ['native without owner',{nativeRuntimeVersion:1,ownerMedia:true}, false],
 ['Ultra on the same owner entry',{ownerMedia:true,workspaceOwner:true}, false,true],
 ['media only',{ownerMedia:true}, false],
 ['other entry',{ownerMedia:true, workspaceOwner:true,sessionBound:true}, false],
 ['actor',{ownerMedia:true,workspaceOwner:true,sessionBound:true,actorScoped:true}, false],
 ['unidentified',{ownerMedia:true,workspaceOwner:true,unidentified:true}, false],
]) test('only an authenticated owner gets a workspace: '+profile, async t=>{
 const requests=[];
 const f=await fixture(undefined,allowed?'x':'ultra',{...options,ultra:{
   workspaceSocket:'/tmp/no-voice-workspace-here.sock',asrKey:'fixture',speculateMs:0,
   createAsr(){return {connect:async()=>{},append(){},close(){}};},
   chat:scriptedUltra(createUltraChat, async function* (r){requests.push(r);yield {type:'text',text:'你好。'};}),
   async speak(_,{onPcm}){onPcm(Buffer.alloc(4800,1));},
 }});
 t.after(()=>f.service.dispose());
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'你好。'})),false);
 await until(()=>requests.length>0);
 if (!allowed && !ultraOnly) {
   await assert.rejects(f.service.reserve({model:'x',sessionKey:'test',...options}),/未开放 X/);
 }
 const names=requests[0].tools.map(tool=>tool.function.name);
 assert.equal(names.includes('bash'),allowed);
 assert.equal(names.includes('write_file'),allowed);
 assert.equal(names.includes('show_app'),allowed);
 assert.equal(requests[0].messages[0].content.includes('/workspace'),allowed);
 if(allowed) {
   for (const t of ['read','exec','process','openclaw_tool']) assert(!names.includes(t));
   for (const t of ['web_search','memory_search','delegate_to_v','end_call']) assert(names.includes(t));
 }
});

test('the shared OpenClaw project describes its own authority and leaves normal account policy alone',()=>{
  const normal=directInstructions([], '', 'ultra');
  const test=directInstructions([], '', 'x',{workspace:true,sharedProject:true});
  assert.match(normal,/feishu_calendar/);
  assert.doesNotMatch(normal,/VLab|show_app|\/workspace/);
  assert.doesNotMatch(test,/feishu_calendar|lark_read|openclaw_agent_control|send_task_updates|飞书日程/);
  assert.ok(normal.includes(VOICE_OPERATION_CONSENT_POLICY));
  assert.match(test,/询问、假设.*不授权/);
  assert.match(test,/OpenClaw 会话权限/);
  assert.doesNotMatch(test,/VLab/);
  for(const key of ['OpenClaw','旁人','openclaw','Skill','3D','show_app','shown=true','cancel_task','end_call']) assert.ok(test.includes(key),key);
  assert.ok(test.length < normal.length);
  const read=directInstructions([], '最近项目回执', 'x',{workspace:true,sharedProject:true});
  assert.match(read,/最近项目回执/);
  for(const opt of [{sessionBound:true,workspace:true},{unidentified:true,workspace:true},{}])
    assert.doesNotMatch(directInstructions([], '', 'ultra',{...opt,sharedProject:true}),/VLab/);
});

test('a video call using a direct edit with only V still supplies the real camera frame just like create_visual',async t=>{
  const commands=[],lent=[];
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},ownerMedia:true,lendFrame:fakeFrameLender(lent),
    assets:{available:false,share:async query=>query==='standing:v'?{url:'https://lent.test/v-avatar.jpg'}:null},
    visualSubjects:async ({cameraOn})=>({withV:true,withCamera:cameraOn}),
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:'https://cdn.test/made.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  f.service.sendImage(id,Buffer.from([255,216,255,1,2,3,255,217]),{still:true});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'both',name:'exec',
    arguments:JSON.stringify({command:"makaron edit --image-model gpt-image-2.6-flare --image v '我们一起合影'"})}]});
  assert(await until(()=>commands.length));
  assert.match(commands[0],/--image 'https:\/\/lent\.test\/frame-1\.jpg' --ref 'https:\/\/lent\.test\/v-avatar\.jpg'/);
  assert.equal(commands.length,1);
  f.service.cameraOff(id);assert.equal(f.service.hasLiveFrame(id),false);
});

for (const [entry,options,observes,records] of [
 ['private web',{ownerMedia:true},true,true],
 ['private web legacy',{ownerMedia:true},true,true],
 ['web',{terminalKind:'web'},true,false],
 ['iOS',{terminalKind:'ios',nativeRuntimeVersion:1,ownerMedia:true,inputPolicy:'native'},true,false],
 ['TV bound H5',{sessionBound:true,ownerMedia:true,inputPolicy:'native'},true,false],
 ['Feishu',{actorScoped:true,sessionBound:true,callerIdentity:{source:'feishu',displayName:'Test'}},true,false],
 ['public',{unidentified:true},false,false],
 ['device',{surface:'speaker',terminalKind:'speaker'},false,false],
]) test('Ultra call-scoped speaker labels and private recording: '+entry,async t=>{
 const actions=[],streams=[];
 const f=await fixture(undefined,'ultra',{...options,ultra:{
   asrKey:'fixture',createAsr:opts=>{streams.push(opts.speakerInfo);return {connect:async()=>{},append(){},close(){}};},
   chat:async function*(){},speak:async()=>{},
   room:()=>{actions.push('observer');return {close(){},push(){}};},
   recorder:{start(status,{keep}){actions.push(keep?'keep':'start');return {write(){},stop(){actions.push('stop');status('saved');}};}}
 }});
 t.after(()=>f.service.dispose());
 assert.deepEqual(streams,[observes]);
 const initial=observes?['observer']:[];
 assert.deepEqual(actions,initial);
 const retention=entry==='private web legacy'?undefined:'keep';
 for(const start of [true,true,false,true])f.client.emit('message',Buffer.from(JSON.stringify({type:'listening.record',start,retention})),false);
 assert.deepEqual(actions,records?[...initial,retention??'start','stop']:initial);
 assert.deepEqual(f.audit.filter(e=>e.stage==='ultra-recording').map(e=>e.kind),records?['recording','saved']:[]);
});

for (const shape of ['aside','not yet decided','quiet','playing']) test('Ultra finished task after an independently attributed turn: '+shape,async t=>{
  let asr,round=0;
  const verdict=Promise.withResolvers(),spoken=[];
  const f=await fixture(undefined,'ultra',{ownerMedia:true,narration:{firstMs:60000},
    ultra:{asrKey:'fixture',speculateMs:0,
      createAsr:o=>{asr=o;return {connect:async()=>{},append(){},close(){}};},
      room:()=>({push(){},overlaps:()=>[],close(){}}),
      async *chat(){
        round++;
        if(round===1)yield {type:'tools',calls:[{id:'check',name:'delegate_to_v',arguments:'{"question":"核对这次练习的进度"}'}]};
        else if(round===2)yield {type:'text',text:'我去核对。'};
        else {await verdict.promise;yield {type:'text',text:'-'};}
      },
      async speak(text,{onPcm}){spoken.push(text);onPcm(Buffer.alloc(960));}
    }});
  t.after(()=>{verdict.resolve();return f.service.dispose();});
  const tone=Buffer.alloc(960);
  for(let i=0;i<480;i++)tone.writeInt16LE(Math.round(6000*Math.sin(2*Math.PI*i/120)),i*2);
  const line=(text,start_time,id)=>{
    for(let i=0;i<60;i++)f.client.emit('message',tone,true);
    asr.onResult({body:{result:{utterances:[{
      text,definite:true,start_time,end_time:start_time+1200,additions:{speaker_id:String(id)}
    }]}}});
  };
  const playing=speaking=>f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking})),false);
  const delivered=()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='check');
  line('查一下练习进度。',0,1);
  assert(await until(()=>f.audit.some(e=>e.type==='backend.started')&&spoken.length>0,900),'background started');
  if(shape==='playing')playing(true);
  line('第二节开始。',1200,shape==='quiet'?1:2);
  assert(await until(()=>round===3,500),'decision started');
  f.completeBackend('已经完成三次练习。');
  assert(await until(()=>f.audit.some(e=>e.type==='backend.completed'),600),'task completed');
  if(shape==='quiet')assert.equal(delivered(),false);
  else assert(await until(delivered,500),'a receipt is available independently of speech');
  if(shape==='not yet decided')await delay(230);
  assert(!spoken.includes('已经完成三次练习。'),'the earlier turn is still undecided');
  verdict.resolve();
  if(shape==='quiet'||shape==='playing'){
    await delay(300);assert(!spoken.includes('已经完成三次练习。'));
    if(shape==='quiet'){assert.equal(delivered(),false);return;}
    playing(false);
  }
  assert(await until(delivered,500),'no need for an additional room-wide pause after a completed aside');
  assert(await until(()=>spoken.includes('已经完成三次练习。'),500));
  assert.equal(spoken.filter(v=>v==='已经完成三次练习。').length,1);
});

test('Ultra reconnect is scoped to the authenticated caller and exact lost call, including a failed retry',async t=>{
 const sessionKey='agent:makaron:explicit:group-fixture',resumeScope='entry-visitor-A';
 const speech=[],requests=[];
 const f=await fixture(undefined,'ultra',{sessionKey,resumeScope,sessionBound:true,actorScoped:true,
  ultra:{asrKey:'fixture',createAsr:()=>({connect:async()=>{},append(){},close(){}}),
   async *chat({messages}){requests.push(messages);yield {type:'text',text:'第一段说海风。第二段说灯塔。'};},
   async speak(text,{onPcm}){speech.push(text);onPcm(Buffer.alloc(48000,2));}}});
 t.after(()=>f.service.dispose());
 const wait=async check=>{for(let i=0;i<200&&!check();i++)await delay(5);assert.ok(check());};
 const send=(c,value)=>c.emit('message',Buffer.from(JSON.stringify(value)),false);
 send(f.client,{type:'text',text:'今天的暗号是纸船。'});
 await wait(()=>f.client.sent.some(e=>e.type==='audio'));
 const previousCall=f.reservation.voiceSessionId;
 await f.service.close(previousCall,'client-closed:1006');
 const args={model:'ultra',sessionKey,resumeScope,sessionBound:true,actorScoped:true,resumed:{previousCall}};
 const resumed=()=>f.audit.filter(e=>e.type==='call.continuation');
 for(const change of [{resumeScope:'entry-visitor-B'},{resumeScope:null},{sessionKey:sessionKey+'2'},{resumed:{previousCall:'other'}}]){
  const r=await f.service.reserve({...args,...change});
  await f.service.close(r.voiceSessionId,'requested');
  assert.equal(resumed().length,0);
 }
 const cut=await f.service.reserve(args);
 assert.equal(resumed().length,1);
 await f.service.close(cut.voiceSessionId,'client-closed:1006');
 const next=await f.service.reserve(args);
 assert.equal(resumed().length,2);
 assert.ok(resumed().at(-1).remainingChars>0);
 const client=new EventEmitter();client.readyState=1;client.sent=[];
 client.send=raw=>client.sent.push(JSON.parse(raw));client.close=()=>{client.readyState=3;client.emit('close');};
 f.service.upgrade({},client,Buffer.alloc(0),next.voiceSessionId,next.relayTicket);
 await wait(()=>client.sent.some(e=>e.type==='ready'));
 send(client,{type:'greeting'});
 await wait(()=>client.sent.some(e=>e.type==='audio'));
 assert.equal(requests.length,1,'continue the spoken text without a fresh model or tool call');
 send(client,{type:'text',text:'暗号是什么？'});
 await wait(()=>requests.length===2);
 assert.ok(requests[1].some(m=>m.role==='user'&&m.content.includes('纸船')));
 await f.service.close(next.voiceSessionId,'requested');
 for(const id of [previousCall,next.voiceSessionId]){
  const r=await f.service.reserve({...args,resumed:{previousCall:id}});
  await f.service.close(r.voiceSessionId,'requested');
  assert.equal(resumed().length,2,'consumed or intentionally closed calls cannot be resumed');
 }
});

test('Ultra releases the snapshot if hangup arrives after the socket close',async t=>{
 const sessionKey='agent:makaron:explicit:hangup',resumeScope='visitor-fixture';
 const f=await fixture(undefined,'ultra',{sessionKey,resumeScope,
  ultra:{asrKey:'fixture',createAsr:()=>({connect:async()=>{},append(){},close(){}}),
   async *chat(){},async speak(){}}});
 t.after(()=>f.service.dispose());
 const previousCall=f.reservation.voiceSessionId;
 await f.service.close(previousCall,'client-closed:1005');
 f.service.forgetContinuation(previousCall);
 await f.service.reserve({sessionKey,resumeScope,model:'ultra',resumed:{previousCall}});
 assert(!f.audit.some(e=>e.type==='call.continuation'));
});

test('the owner iPhone task is declared on SeedDuplex and SeedRealtime as on Grok; SeedRealtime keeps the task line short',async t=>{
 const iphone={configured:()=>true,run:async()=>({status:'done',result:'好了'})};
 const toolsOf=f=>f.upstream.sent.find(e=>e.type==='session.create').session.tools;
 for(const model of ['seeduplex','seedrealtime']){
  const f=await fixture(undefined,model,{iphone,ownerMedia:true,traitsFor:currentTraits,...(model==='seedrealtime'?{apiKeys:{seedrealtime:'test'}}:{})});t.after(()=>f.service.dispose());
  const task=toolsOf(f).find(tool=>tool.name==='iphone_task');
  assert(task,`${model} declares iphone_task`);
  assert.equal(task.parameters.properties.task.maxLength,currentTraits(model).shortToolCalls?80:300);
  assert.match(f.upstream.sent.find(e=>e.type==='session.create').session.instructions,/iphone_task/u);
 }
 const unconfigured=await fixture(undefined,'seeduplex',{iphone:{...iphone,configured:()=>false},ownerMedia:true,traitsFor:currentTraits});t.after(()=>unconfigured.service.dispose());
 assert(!toolsOf(unconfigured).some(tool=>tool.name.startsWith('iphone_')),'no phone in the connector file: no phone tools');
});
test('iPhone task uses the pinned personal DM for the native iOS owner and keeps its text out of tool audit',async t=>{
 const key='agent:makaron:feishu:direct:ou_fixture';
 const {iphoneFromEnv}=await import('../../lib/iphone/from-env.mjs');
 const iphone=iphoneFromEnv({VOICE_IPHONE_TOOL:'1',VOICE_IPHONE_OWNER_SESSION:key},{log:{}});
 const receive=async args=>({ok:true,output:{details:{structuredContent:{status:'ok',state:'done',taskId:'fixture',text:'示例播放器已经播放示例歌'}}}});
 const config={iphone,sessionKey:key,sessionBound:true,ownerMedia:true,nativeRuntimeVersion:1};
 const owner=await fixture(receive,'grok',config);t.after(()=>owner.service.dispose());
 const declared=f=>f.upstream.sent.find(e=>e.type==='session.update').session.tools.some(t=>t.name==='iphone_task');
 assert(declared(owner));
 owner.call('iphone_task',{task:'示例播放器播放示例歌'},'phone-1');
 const effects=()=>owner.client.sent.flatMap(e=>e.effects??[]).filter(e=>e.id==='phone-1');
 assert(await until(()=>effects().some(e=>e.op==='task.remove'&&e.outcome==='success')));
 assert(!owner.upstream.sent.some(e=>e.item?.output?.includes('working')),'instant terminal is not an in-progress ack');
 assert(owner.upstream.sent.some(e=>e.item?.output?.includes('示例播放器已经播放示例歌')));
 assert.deepEqual(owner.invocations.filter(a=>a?.name?.startsWith('iphone_')).map(a=>[a.name,a.sessionKey,a.agentId,a.args]),
   [['iphone_control',key,'makaron',{task:'示例播放器播放示例歌',holder:'voice',details:true}]]);
 assert(effects().some(e=>e.op==='task.upsert'&&e.activity==='phone'&&e.stage==='连接手机'));
 assert(!JSON.stringify(owner.audit.filter(e=>e.callId==='phone-1')).includes('示例歌'));
 const actor={...config,ownerMedia:false,actorScoped:true,registeredPhone:true,toolIdentity:{openId:'ou_fixture',tenantKey:'tenant',appId:'app'}};
 const reentered=await fixture(receive,'grok',actor);t.after(()=>reentered.service.dispose());
 assert(declared(reentered));
 reentered.call('iphone_task',{task:'打开计算器'},'phone-2');
 assert(await until(()=>reentered.invocations.some(x=>x.name==='iphone_control'&&x.sessionKey===key)));
 const groupKey='agent:makaron:feishu:group:oc_backup', sent=[];
 const groupPhone={groupKey,ownerKey:key,invoke:async args=>{sent.push(args);return (await receive()).output.details.structuredContent;}};
 const opts={...actor,registeredPhone:false,sessionKey:groupKey,groupPhone};
 const group=await fixture(receive,'grok',opts);t.after(()=>group.service.dispose());
 assert(declared(group));
 group.call('iphone_task',{task:'播放示例歌'},'group-phone');
 assert(await until(()=>sent.length===1));
 assert.deepEqual(sent,[{task:'播放示例歌'}]);
 assert.equal(group.invocations.filter(x=>x?.name==='iphone_control').length,0);
 for(const diff of [{groupPhone:null},{toolIdentity:{openId:'ou_other'}},{sessionBound:false},
   {unidentified:true},{sessionKey:groupKey+'2'},{groupPhone:{...groupPhone,ownerKey:key+'2'}}]){
   const denied=await fixture(receive,'grok',{...opts,...diff});t.after(()=>denied.service.dispose());
   assert.equal(declared(denied),false);
 }
 for(const diff of [{toolIdentity:{openId:'ou_other'}},{registeredPhone:false},{sessionBound:false},{sessionKey:key+'2'},{unidentified:true}]){
  const other=await fixture(receive,'grok',{...actor,...diff});t.after(()=>other.service.dispose());
  assert(!declared(other));
 }
 for(const opts of [{ownerMedia:false},{sessionKey:key+'2'},{actorScoped:true},{unidentified:true},{surface:'speaker',nativeRuntimeVersion:undefined},{iphone:null}]){
  const other=await fixture(receive,'grok',{...config,...opts});t.after(()=>other.service.dispose());
  assert(!declared(other));
  other.call('iphone_task',{task:'打开计算器'},'no-phone');
  await delay(12);
  assert(!other.invocations.some(a=>a?.name?.startsWith('iphone_')));
 }
});
test('iPhone task relinquishes voice polling only when the iOS call hangs up',async t=>{
 const {createIphoneCaller}=await import('../../lib/iphone/worker.mjs');
 const events=[];
 const phone={...createIphoneCaller({checkEveryMs:20000,record:e=>events.push(e)}),configured:()=>true};
 const f=await fixture(async()=>({ok:true,output:{details:{structuredContent:{taskId:'t1',status:'working',state:'working'}}}}),'grok',
   {iphone:phone,ownerMedia:true,nativeRuntimeVersion:1});
 t.after(()=>f.service.dispose());
 f.call('iphone_task',{task:'放一期播客'},'podcast');
 assert(await until(()=>f.client.sent.some(e=>e.effects?.some(v=>v.activity==='phone'&&v.stage==='手机操作'))));
 await f.service.close(f.reservation.voiceSessionId);
 assert(await until(()=>events.length===1));
 assert.equal(events[0].status,'detached');
 assert.equal(f.invocations.filter(a=>a.name==='iphone_control').length,1);
});

test('an iPhone job stays quiet through all three Seed progress intervals and delivers the actual verdict',async t=>{
 const {TOOL_PROGRESS_LINES}=await import('./tool-start-audio.mjs');
 const clips=TOOL_PROGRESS_LINES.map((text,i)=>({text,pcm:Buffer.alloc(240,i+1),source:'cached-native-tool-progress',sha256:'mock'+i}));
 let finish,stage;
 const iphone={configured:()=>true,run:(_,opts)=>new Promise(resolve=>{stage=opts.onStage;finish=resolve;})};
 const f=await fixture(undefined,'seeduplex',{iphone,ownerMedia:true,nativeRuntimeVersion:1,toolProgressClips:clips});
 t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'my-phone',name:'iphone_task',arguments:JSON.stringify({task:'测试操作'})}]});
 assert(await until(()=>Boolean(finish)));
 const effects=()=>f.client.sent.flatMap(e=>e.effects??[]).filter(e=>e.id==='my-phone');
 stage('手机操作',{step:0});stage('手机操作',{step:3});
 for(let i=0;i<3;i++)assert.equal(f.service.progressNotice(f.reservation.voiceSessionId,i),false);
 assert(!f.audit.some(e=>e.source==='tool-progress'));
 assert(effects().some(e=>e.op==='task.upsert'&&e.activity==='phone'&&e.stage==='手机操作'&&e.step===3));
 assert(!JSON.stringify(effects()).includes('测试操作'));
 stage('等待本人确认',{step:3});
 assert(effects().some(e=>e.stage==='等待本人确认'));
 finish({status:'not_done',message:'未确认完成，请先核对'});
 assert(await until(()=>effects().some(e=>e.op==='task.remove'&&e.outcome==='error')));
});

const phoneReceipt=answer=>({ok:true,output:{details:{structuredContent:{taskId:'fixture',status:'ok',...answer}}}});
const phoneTurn=(f,text,id)=>f.event({type:'conversation.item.input_audio_transcription.completed',transcript:text,item_id:id});
const phoneFunction=(f,id,name='iphone_task',task='另一个示例任务')=>f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(name==='iphone_task'?{task}:{question:'另一个示例任务'})}]});

for(const model of ['seedrealtime','seeduplex']){
 test(model+' iPhone dispatches on the first admitted turn without a model call and suppresses unsupported speech and duplicate actions',async t=>{
  const {createIphoneCaller}=await import('../../lib/iphone/worker.mjs');
  const first=Promise.withResolvers(),accept=Promise.withResolvers(),finish=Promise.withResolvers();
  const records=[],judged=[];
  const iphone={configured:()=>true,...createIphoneCaller({checkEveryMs:1,record:e=>records.push(e)}),
    judge:async input=>{judged.push(input);return judged.length===1?first.promise:'follow';}};
  const f=await fixture(async a=>a.args.check?finish.promise:accept.promise,model,
    {ownerMedia:true,iphone,traitsFor:currentTraits,apiKeys:{[model]:'fixture'},auditToolArguments:true});
  t.after(()=>f.service.dispose());
  const starts=()=>f.invocations.filter(a=>a.name==='iphone_control'&&a.args.task);
  const spoken=()=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text);
  phoneTurn(f,'在手机上打开示例时钟','first');
  f.event({type:'response.created',response:{id:'r'}});
  f.event({type:'response.output_text.done',response_id:'r',text:'无凭据的口头承诺'});
  f.event({type:'response.output_audio.delta',response_id:'r',delta:Buffer.alloc(960,3).toString('base64')});
  f.event({type:'response.done',response:{id:'r',status:'completed'}});
  assert.equal(starts().length,0);
  first.resolve('dispatch');
  assert(await until(()=>starts().length));
  assert.equal(starts()[0].args.task,'在手机上打开示例时钟');
  assert.equal(spoken().length,0);
  assert(!f.client.sent.some(e=>e.type==='audio'||e.text==='无凭据的口头承诺'));
  phoneFunction(f,'late');phoneFunction(f,'fallback','delegate_to_v');
  assert(!JSON.stringify(f.upstream.sent).includes('"accepted":true'));
  accept.resolve(phoneReceipt({state:'working',status:'working'}));
  assert(await until(()=>spoken().some(line=>line.includes('已接单'))));
  phoneTurn(f,'我喜欢极简风格','pref');
  phoneFunction(f,'repeat');
  assert(await until(()=>spoken().some(line=>line.includes('没有另发'))));
  assert.equal(judged[1].last.status,'working');
  finish.resolve(phoneReceipt({state:'done',text:'已显示模拟表盘',ms:40}));
  assert(await until(()=>spoken().includes('已显示模拟表盘')));
  phoneTurn(f,'怎么还没好','follow');
  phoneFunction(f,'after-terminal','iphone_task','在手机上打开示例时钟');
  await delay(10);
  assert.equal(starts().length,1);
  assert(!f.invocations.some(a=>a.question));
  assert.equal(records[0].timing.serviceMs,40);
  assert(Number.isFinite(records[0].timing.turnToInvokeMs));
  assert(f.audit.some(e=>e.type==='tool.delivered'&&e.status==='done'&&e.resultToBridgeMs>=0));
  assert(!JSON.stringify(f.audit.filter(e=>e.type.startsWith('tool.')||e.type.startsWith('iphone.'))).includes('示例时钟'));
 });
}

test('Seed iPhone turn gates recover ordinary conversation, ask only on ambiguity and retire stale work',async t=>{
 const first=Promise.withResolvers();
 const verdicts=[first.promise,'other','clarify','dispatch'];
 const iphone={configured:()=>true,judge:async()=>verdicts.shift(),run:async()=>assert.fail('no task')};
 const f=await fixture(undefined,'seeduplex',{ownerMedia:true,iphone});t.after(()=>f.service.dispose());
 phoneTurn(f,'示例旧指令','a');
 phoneTurn(f,'普通聊天','b');
 f.event({type:'response.output_text.done',response_id:'r',text:'普通回答'});
 first.resolve('dispatch');
 assert(await until(()=>f.client.sent.some(e=>e.text==='普通回答')));
 phoneTurn(f,'必要对象不明确','c');
 f.event({type:'response.output_text.done',response_id:'question',text:'你指的是哪一个？'});
 assert(await until(()=>f.client.sent.some(e=>e.text==='你指的是哪一个？')));
 assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'));
 phoneTurn(f,'新请求','d');
 await f.service.close(f.reservation.voiceSessionId);
 assert(!f.audit.some(e=>e.type==='tool.call'&&e.name==='iphone_task'));
});

for (const opening of ['', '我看看书签。']) test('Ultra preserves iPhone schema and final state '+(opening?'with speech':'without speech'),async t=>{
 const {createIphoneCaller}=await import('../../lib/iphone/worker.mjs');
 const {IPHONE_TOOLS,IPHONE_ROUTING}=await import('../../lib/iphone/tools.mjs');
 const ack=Promise.withResolvers(),finish=Promise.withResolvers(),requests=[],schemas=[];
 let decisions=0;
 const task='打开示例阅读器查看书签';
 const iphone={configured:()=>true,...createIphoneCaller({checkEveryMs:1}),judge:async()=>{decisions++;return 'dispatch';}};
 const f=await fixture(async a=>a.args.check?finish.promise:ack.promise,'ultra',{
   ownerMedia:true,iphone,sessionBound:true,sessionKey:'agent:makaron:feishu:direct:ou_fixture',
   ultra:{asrKey:'fixture',speculateMs:0,createAsr(){return {connect:async()=>{},append(){},close(){}};},
     async *chat({messages,tools}){
       schemas.push(tools.map(t=>t.function));requests.push(structuredClone(messages));
       if(requests.length===1)yield {type:'tools',calls:[{id:'owner-tool',name:'iphone_task',arguments:JSON.stringify({task,voice:opening})}]};
       else yield {type:'text',text:'收到。'};
     },async speak(_,{onPcm}){onPcm(Buffer.alloc(4800,1));}},
 });
 t.after(()=>f.service.dispose());
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'示例手机请求'})),false);
 assert(await until(()=>f.invocations.some(a=>a.name==='iphone_control')));
 assert.equal(requests.length,1);
 const {type,...schema}=IPHONE_TOOLS[0];
 const modelSchema=schemas[0].find(tool=>tool.name==='iphone_task');
 const {voice,...properties}=modelSchema.parameters.properties;
 assert.equal(voice.type,'string');
 assert.deepEqual(modelSchema.parameters.required,['voice',...schema.parameters.required]);
 assert.deepEqual({...modelSchema,parameters:{...modelSchema.parameters,properties,
   required:modelSchema.parameters.required.slice(1)}},schema);
 assert(!Object.hasOwn(f.invocations.find(a=>a.name==='iphone_control').args,'voice'));
 assert(!requests[0][0].content.includes(IPHONE_ROUTING));
 assert.equal(f.invocations.find(a=>a.name==='iphone_control').args.task,task);
 ack.resolve(phoneReceipt({state:'working',status:'working'}));
 const results=()=>requests.map(messages=>messages.find(m=>m.role==='tool'&&m.tool_call_id==='owner-tool')?.content).filter(Boolean).map(JSON.parse);
 if (!opening) assert(await until(()=>results().some(e=>e.accepted===true)));
 finish.resolve(phoneReceipt({state:'not_done',text:'模拟设备未打开'}));
 assert(await until(()=>results().some(e=>e.status==='not_done'&&e.detail.includes('模拟设备未打开'))));
 if(opening) assert.equal(requests.length,2,'acceptance should not elicit a second preface');
 const invocation=requests.flat().flatMap(m=>m.tool_calls??[]).find(c=>c.id==='owner-tool');
 assert.deepEqual(JSON.parse(invocation.function.arguments),{task});
 assert.equal(decisions,0);
 assert.equal(f.invocations.filter(a=>a.args?.task).length,1);
});

test('Seed iPhone decision cannot start work without the pinned owner, even if tools are forged',async t=>{
 let judged=0;
 const iphone={configured:key=>key==='agent:makaron:feishu:direct:ou_fixture',judge:async()=>{judged++;return 'dispatch';}};
 for(const changes of [{ownerMedia:false},{actorScoped:true},{sessionKey:'agent:makaron:feishu:direct:ou_someone'},{unidentified:true}]){
  const f=await fixture(undefined,'seeduplex',{ownerMedia:true,sessionBound:true,sessionKey:'agent:makaron:feishu:direct:ou_fixture',iphone,...changes});
  t.after(()=>f.service.dispose());
  phoneTurn(f,'示例请求','user');
  assert(!f.upstream.sent.find(e=>e.type==='session.create').session.tools.some(t=>t.name==='iphone_task'));
  assert(!f.invocations.some(a=>a.name==='iphone_control'));
 }
 assert.equal(judged,0);
});

test('Seed simultaneous native and host paths submit once and never claim an offline phone accepted',async t=>{
 const {createIphoneCaller}=await import('../../lib/iphone/worker.mjs');
 for(const route of ['dispatch','native']){
  const iphone={...createIphoneCaller(),configured:()=>true,judge:async()=>route};
  const f=await fixture(async()=>phoneReceipt({status:'offline',taskId:null}),'seeduplex',{iphone,ownerMedia:true});
  t.after(()=>f.service.dispose());
  phoneTurn(f,'手机上的模拟任务','turn');
  phoneFunction(f,'native-id');
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.status==='offline')));
  assert.equal(f.invocations.filter(a=>a.name==='iphone_control').length,1);
  assert(!f.upstream.sent.some(e=>JSON.stringify(e).includes('working')));
  assert(f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&/手机操控未连接.*V Voice/u.test(e.text)));
  assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&/poki/iu.test(e.text)));
  assert(!f.client.sent.some(e=>e.stage==='手机操作'));
 }
});

for(const model of ['seedrealtime','seeduplex']){
 test(model+' iPhone native calls win before and after every decision without a premature receipt',async t=>{
  const {createIphoneCaller}=await import('../../lib/iphone/worker.mjs');
  const {phoneJudge}=await import('../../lib/iphone/turns.mjs');
  for(const first of ['tool','decision'])for(const route of ['clarify','unavailable','other','native','dispatch','follow']){
   const decision=Promise.withResolvers(),ack=Promise.withResolvers();
   const iphone={configured:()=>true,...createIphoneCaller({checkEveryMs:1}),judge:phoneJudge({choose:()=>decision.promise})};
   const f=await fixture(async a=>a.args.check?phoneReceipt({state:'done',text:'真实回执示例'}):ack.promise,model,
     {iphone,ownerMedia:true,traitsFor:currentTraits,apiKeys:{[model]:'fixture'}});
   t.after(()=>f.service.dispose());
   const starts=()=>f.invocations.filter(a=>a.name==='iphone_control'&&a.args.task);
   const decide=()=>decision.resolve(route==='unavailable'?null:{name:route,confidence:route==='clarify'?0.4:0.99});
   phoneTurn(f,'在示例应用内打开第一个条目','one');
   if(first==='decision'){decide();await delay(5);}
   phoneFunction(f,'phone-native','iphone_task','原生模型补全的对象');
   // Do not resolve the judge before verifying the actual service invocation.
   assert.equal(starts()[0]?.args.task,'原生模型补全的对象',first+' '+route);
   if(first==='tool')decide();
   f.event({type:'response.output_text.done',text:'不可信接单提示',response_id:'r'});
   f.event({type:'response.output_audio.delta',response_id:'r',delta:Buffer.alloc(960).toString('base64')});
   phoneFunction(f,'duplicate');
   await delay(3);
   assert(!f.client.sent.some(e=>e.type==='audio'||e.text==='不可信接单提示'||e.stage==='手机操作'));
   assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'||JSON.stringify(e).includes('working')));
   ack.resolve(phoneReceipt({status:'working',state:'working'}));
   assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.status==='done')));
   phoneFunction(f,'late');
   assert.equal(starts().length,1);
   assert(f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text==='真实回执示例'));
  }
 });
}

test('Ultra iPhone standard route is private to the enabled owner call, even with both chat adapters installed',async t=>{
 const {iphoneFromEnv}=await import('../../lib/iphone/from-env.mjs');
 const key='agent:makaron:feishu:direct:ou_fixture';
 const attempts=[];
 const chat=route=>async function*(){attempts.push(route);yield {type:'text',text:'好。'};};
 for(const [enabled,tool,options,expected] of [
  ['1','1',{},'standard'],['0','1',{},'fast'],[undefined,'1',{},'fast'],['1','0',{},'fast'],
  ['1','1',{ownerMedia:false},'fast'],['1','1',{actorScoped:true},'fast'],['1','1',{sessionKey:key+'other'},'fast']
 ]){
  const iphone=iphoneFromEnv({VOICE_IPHONE_TOOL:tool,VOICE_IPHONE_OWNER_SESSION:key,VOICE_IPHONE_ULTRA_STANDARD:enabled},{log:{}});
  const f=await fixture(undefined,'ultra',{ownerMedia:true,sessionKey:key,sessionBound:true,iphone,...options,
   ultra:{asrKey:'fixture',speculateMs:0,createAsr(){return {connect:async()=>{},append(){},close(){}};},
    chat:chat('fast'),iphoneChat:chat('standard'),async speak(_,{onPcm}){onPcm(Buffer.alloc(4800,1));}}});
  t.after(()=>f.service.dispose());
  const count=attempts.length;
  f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'普通示例',standard:true})),false);
  assert(await until(()=>attempts.length>count));
  assert.equal(attempts[count],expected);
 }
});

test('Ultra group call projects ASR speaker IDs and a silent verdict over the iOS v1 transport',async t=>{
  let asr;
  const f=await fixture(undefined,'ultra',{nativeRuntimeVersion:1,inputPolicy:'native',sessionBound:true,
    ultra:{asrKey:'fixture',speculateMs:0,
      createAsr:o=>{asr=o;return {connect:async()=>{},append(){},close(){}};},
      room:()=>({push(){},overlaps:()=>[],close(){}}),
      async *chat(){yield {type:'text',text:'-'};},async speak(){},
    }});
  t.after(()=>f.service.dispose());
  const effects=()=>f.client.sent.flatMap(v=>v.effects??[]);
  const tone=Buffer.alloc(960);
  for(let i=0;i<480;i++)tone.writeInt16LE(Math.round(6000*Math.sin(2*Math.PI*i/120)),i*2);
  for(const [i,text] of ['把灯关一下。','窗户也关一下。'].entries()){
    for(let k=0;k<60;k++)f.client.emit('message',tone,true);
    asr.onResult({body:{result:{utterances:[{text,start_time:i*1200,end_time:(i+1)*1200,
      definite:true,additions:{speaker_id:String(i+1)}}]}}});
    assert(await until(()=>effects().some(e=>e.row?.text===text && e.row.listenOnly),800));
  }
  const ignored=effects().filter(e=>e.row?.listenOnly).map(e=>e.row);
  assert.deepEqual(ignored.map(r=>r.speakerLabel),['说话人 A','说话人 B']);
  assert.equal(effects().findLast(e=>e.people).people.length,2);
  assert(!f.client.sent.some(v=>v.type==='listening.state'));
});

test('Ultra candidate negotiates reversible playback only on opted-in calls',async t=>{
 for (const agentFloor of [false,true]) {
  const f=await fixture(undefined,'ultra',{nativeRuntimeVersion:1,nativePlaybackPolicy:'assisted',
   floorJudge:async()=>({toV:true}),ultra:{agentFloor,asrKey:'fixture',speculateMs:0,
   createAsr(){return {connect:async()=>{},append(){},close(){}};}, async *chat(){},async speak(){}}});
  t.after(()=>f.service.dispose());
  assert.equal(f.reservation.nativeRuntime.playback.localPause,true);
  assert.equal(f.reservation.nativeRuntime.playback.speechYield,agentFloor?undefined:'duck');
  assert.equal(f.reservation.nativeSpeechYield,agentFloor?undefined:'duck');
 }
});

test('the acoustic pause is a personal web Ultra opt-in only',async t=>{
 for(const [agentFloor,nativeRuntimeVersion,unidentified,expected,floorOverSpeech=true] of [
   [true,undefined,false,'pause'],[false,undefined,false,undefined],
   [true,1,false,undefined],[true,undefined,true,undefined],[true,undefined,false,undefined,false]
 ]){
  const f=await fixture(undefined,'ultra',{nativeRuntimeVersion,unidentified,nativePlaybackPolicy:'assisted',
    traitsFor:model=>({...currentTraits(model),floorOverSpeech}),
    floorJudge:async()=>({toV:true}),ultra:{agentFloor,pairedVoiceProbe:true,asrKey:'fixture',speculateMs:0,
    createAsr(){return {connect:async()=>{},append(){},close(){}};}, async *chat(){},async speak(){}}});
  t.after(()=>f.service.dispose());
  assert.equal(f.reservation.localSpeechYield,expected);
  assert.equal(f.reservation.pairedVoiceProbe,expected==='pause'?true:undefined);
  const media=f.audit.find(e=>e.type==='call.media');
  const active=agentFloor&&!unidentified&&floorOverSpeech;
  assert.equal(media.agentFloor,active?true:undefined);
  assert.equal(media.localProbe,active?expected==='pause':undefined);
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.cursor',responseId:'foreign',paused:true,playedMs:10})),false);
  assert(!f.audit.some(e=>e.type==='client.playback-cursor'));assert.equal(f.client.readyState,1);
 }
});

test('call control reports a task that finished just before Stop as completed, never cancelled',async t=>{
 const f=await fixture();t.after(()=>f.service.dispose());
 f.call('delegate_to_v',{question:'后台查询'});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 f.completeBackend('刚刚完成的结果');
 const receipt=await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消后台'});
 assert.equal(receipt.cancelled,false);
 assert.equal(receipt.completed,true);
 assert.equal(receipt.ok,false);
 assert.equal(receipt.processCleanupFailures,0);
 assert(f.audit.some(e=>e.type==='backend.completed'&&e.result==='刚刚完成的结果'));
});

test('portrait six-turn binding: capture, continue, recapture, stale id, revisit, continue',async t=>{
 const {createAssetShelf,SELF_IMAGE}=await import('../gpt-live-h5/board-assets.mjs');
 const assets=createAssetShelf({standing:[SELF_IMAGE]}),commands=[];
 assets.share=async q=>q==='standing:v'?{url:'https://fixture.test/V.jpg'}:null;
 const f=await fixture(undefined,'grok',{assets,ownerMedia:true,mediaCli:{forCall:async()=>({execute:async command=>{
  commands.push(command);
  return {isError:false,media:{kind:'image',url:'https://fixture.test/result'+commands.length+'.jpg'},content:[{type:'text',text:'done'}],details:{status:'completed'}};
 }})}});
 t.after(()=>f.service.dispose());
 const owner=f.reservation.voiceSessionId;
 const photo=name=>assets.add(owner,{url:'https://fixture.test/'+name+'.jpg',source:'upload',name:'测试原片'}).id;
 const run=async(images,photo,command=false)=>{
   const id='portrait'+commands.length;
   f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'测试请求'+id,item_id:id});
   const args={kind:'image',prompt:'站在旁边'+id,images,...(photo?{photo}:{})};
   if(command)f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare --image v '站在旁边'"},id);
   else f.call('create_visual',args,id);
   assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===id)));
   return assets.page(owner).assets.at(-1).id;
 };
 const a=photo('A'),one=await run(['v'],null,true);
 await run([one]);
 const b=photo('B'),two=await run([b,'v']);
 photo('C');await run([two,'v']);
 await run([a,'v'],'previous');
 await run([one],'continue');
 const refs=commands.map(c=>[...c.matchAll(/https:\/\/fixture.test\/([A-Za-z0-9]+)\.jpg/g)].map(m=>m[1]).join('+'));
 t.diagnostic('fixture: '+refs.join(','));
 assert.deepEqual(refs,['A+V','A+V','B+V','C+V','A+V','A+V']);
 assert.ok(commands.every(c=>c.includes('--image-model gpt-image-2.6-flare')&&!c.includes('以下只落实')));
});

test('camera shutter is a one-shot live edit cue, never a frame tick, still upload or retry',async t=>{
 const commands=[];
 const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'test'},ownerMedia:true,lendFrame:fakeFrameLender([]),
   mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
 t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId, cues=()=>f.client.sent.filter(x=>x.type==='camera.captured');
 const frame=still=>f.service.sendImage(id,Buffer.from([255,216,255,1,2,3,255,217]),{still});
 const edit=async callId=>{
   f.event({type:'response.function_call_arguments.done',items:[{call_id:callId,name:'create_visual',
     arguments:JSON.stringify({kind:'image',prompt:'拍一张照片',images:['camera']})}]});
   assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===callId)));
 };
 frame(false);phoneTurn(f,'拍一张照片','first');
 assert.equal(cues().length,0);
 await edit('first');
 assert.deepEqual(cues(),[{type:'camera.captured',turn:1,voiceSessionId:id}]);
 frame(false);await edit('retry');
 assert.equal(cues().length,1);
 frame(false);phoneTurn(f,'再拍一张','second');await edit('second');
 assert.equal(cues().length,2);
 frame(true);phoneTurn(f,'改上传的照片','still');await edit('still');
 assert.equal(cues().length,2);
 assert.equal(commands.length,4);
});

test('the D project sends a single static sheet, retaining history and waiting for the live display',async t=>{
 const requests=[], focused=[];
 const gateway={
  openProject:()=>({attach(){},list:async()=>[],close(){},focus:v=>focused.push(v)}),
  async request(method){
   if(method==='tools.catalog')return {groups:[]};
   if(method==='chat.history')return {messages:[]};
   throw Error('unexpected RPC '+method);
  }
 };
 const markdown='# 产量报告\n\n|日期|产量|\n|---|---|\n|周二|8|';
 const f=await fixture(undefined,'x',{gateway,workspaceOwner:true,ownerMedia:true,autoContentAck:false,
  ultra:{workspaceSocket:'/tmp/no-voice-workspace-here.sock',asrKey:'fixture',speculateMs:0,
   createAsr(){return {connect:async()=>{},append(){},close(){}};},
   chat:scriptedUltra(createUltraChat,async function*(r){
    requests.push(r);
    if(requests.length===1)yield {type:'tools',calls:[{id:'doc',name:'show_content',args:{voice:'',markdown}}]};
    else yield {type:'text',text:'已显示。'};
   }),async speak(_,{onPcm}){onPcm(Buffer.alloc(4800,1));}}
 });
 t.after(()=>f.service.dispose());
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'请展示产量。'})),false);
 const documents=()=>f.client.sent.filter(e=>e.type==='backend.result');
 await until(()=>documents().length);
 const [doc]=documents();
 assert.equal(doc.boardDocument,true);
 assert.equal(doc.text,markdown);
 assert.deepEqual(focused,[null]);
 assert.equal(f.service.contentShown('foreign',doc.callId),false);
 assert.equal(requests.length,1);
 assert.equal(f.service.contentShown(doc.voiceSessionId,doc.callId),true);
 await until(()=>requests.length===2);
 assert.equal(documents().length,1);
 assert.match(requests[1].messages.find(m=>m.tool_call_id==='doc').content,/"shown":true/u);
});

test('D reports ongoing call work ahead of a stale backend snapshot and only resumes the submitting run',async t=>{
 const requests=[],spoken=[],job=Promise.withResolvers();
 const sessionKey='agent:makaron:explicit:vlab-dev-voice-d-test';
 let asr,started=0;
 const gateway={
  labSession:sessionKey,projectStatus:()=>({ok:true,active:false,status:'completed',summary:'old job'}),
  openProject:()=>({project:'projects/voice-d-test',attach(){},list:async()=>[],close(){}}),
  openLibrary:()=>Object.assign(({args})=>{
   if(args.command.endsWith('--help'))return {ok:true,result:'long manual '.repeat(150)};
   started++;return job.promise;
  },{native:true}),
  async request(method){
   if(method==='tools.catalog')return {groups:[]};
   if(method==='chat.history')return {messages:[]};
   throw Error('unexpected RPC '+method);
  }
 };
 const f=await fixture(undefined,'x',{gateway,sessionKey,workspaceOwner:true,ownerMedia:true,ultra:{
  nativeWorkspace:true,asrKey:'fixture',speculateMs:0,toolWaitMs:5,
  createAsr(o){asr=o;return {connect:async()=>{},append(){},close(){}};},
  chat:scriptedUltra(createUltraChat,async function*(r){
   requests.push(r);
   if(requests.length===1)yield {type:'tools',calls:[{id:'help',name:'openclaw',args:{voice:'',tool:'exec',args:{command:'printer --help'}}}]};
   else if(requests.length===2)yield {type:'tools',calls:[{id:'write',name:'openclaw',args:{voice:'',tool:'exec',args:{command:'printer make'}}}]};
   else if(requests.length===3)yield {type:'tools',calls:[{id:'where',name:'openclaw_agent_control',args:{voice:'',mode:'status',text:'做完了吗'}}]};
   else yield {type:'text',text:requests.length===4?'还在做。':'做好了。'};
  }),async speak(text,{onPcm}){spoken.push(text);onPcm(Buffer.alloc(4800,1));}
 }});
 t.after(()=>{job.resolve({ignored:true});return f.service.dispose();});
 const tone=Buffer.alloc(960);
 for(let i=0;i<480;i++)tone.writeInt16LE(Math.round(6000*Math.sin(2*Math.PI*i/120)),i*2);
 const say=(text,start_time)=>{
  for(let i=0;i<60;i++)f.client.emit('message',tone,true);
  asr.onResult({body:{result:{utterances:[{text,start_time,end_time:start_time+1200,definite:true}]}}});
 };
 say('请做好表格。',0);
 assert(await until(()=>started===1));
 assert.match(JSON.stringify(requests[1].messages),/long manual/);
 const prompt=requests[0].messages.filter(m=>m.role==='system').map(m=>m.content).join('\n');
 assert.match(prompt,/长任务也自己用 openclaw/);
 assert.doesNotMatch(prompt,/多步调研）才交给|生成图片的工具或交给/);
 assert.match(requests[0].tools.find(t=>t.function.name==='delegate_to_v').function.description,/明确指定后台/);
 assert(!requests[0].tools.some(t=>['bash','stop_command','read_file','write_file'].includes(t.function.name)));
 say('做完了吗？',1200);
 assert(await until(()=>spoken.length));
 const status=requests[3];
 assert(status.tools.some(t=>t.function.name==='openclaw'));
 assert(status.tools.some(t=>t.function.name==='openclaw_agent_control'));
 assert.doesNotMatch(JSON.stringify(status.messages),/long manual/);
 const receipt=JSON.parse(status.messages.find(m=>m.tool_call_id==='where').content);
 assert.equal(receipt.source,'call');
 assert.equal(receipt.active,true);
 assert.deepEqual(receipt.steps,['run']);
 assert.doesNotMatch(JSON.stringify(receipt),/old job/);
 job.resolve({ok:true,proof:{text:true}});
 assert(await until(()=>spoken.length===2));
 assert.deepEqual(spoken,['还在做。','做好了。']);
 assert.equal(started,1);
 assert.equal(requests.length,5);
 assert(requests.at(-1).tools.some(t=>t.function.name==='openclaw'));
});

for (const state of ['image','video','revoked','foreign']) test('X canvas keeps references on the bound call and respects Gateway refusal: '+state, async t=>{
 const requests=[],commands=[],checks=[];
 const assets=state==='image'?(await import('../gpt-live-h5/board-assets.mjs')).createAssetShelf():undefined;
 if(assets)assets.share=async()=>({url:'https://example.test/fox.jpg'});
 const sessionKey='agent:makaron:explicit:vlab-dev-voice-d-test';
 const gateway={
  projectSession:state==='foreign'?'other':sessionKey,
  openLibrary(){},
  async request(method){
   if(method==='tools.catalog')return {groups:[]};
   if(method==='chat.history')return {messages:[]};
   throw Error('unexpected RPC '+method);
  }
 };
 gateway.projectMedia={sessionAccounts:true,forCall:async({scope})=>{
   assert.equal(scope.owner,true);
   return {execute:async (command,signal,options)=>{
     checks.push(sessionKey);
     if(state==='revoked')throw Error('OpenClaw 已撤回');
     commands.push(command);return {isError:false,media:{kind:state,url:'https://example.test/art'}};
   }};
  }};
 const f=await fixture(undefined,'x',{gateway,sessionKey,workspaceOwner:true,ownerMedia:true,assets,
  mediaCli:{sessionAccounts:true,forCall:()=>assert.fail('X must not use the local account executor')},
  ultra:{workspaceSocket:'/tmp/no-voice-workspace-here.sock',asrKey:'fixture',speculateMs:0,
   createAsr(){return {connect:async()=>{},append(){},close(){}};},
   chat:scriptedUltra(createUltraChat,async function*(r){
    requests.push(r);
    if(requests.length===1 && state!=='foreign'){
     yield {type:'tools',calls:[{id:'art',name:'create_visual',args:{voice:'',kind:state==='video'?'video':'image',prompt:'纸雕红狐狸',...(assets&&{images:['p1']})}}]};
    }else yield {type:'text',text:'收到。'};
   }),async speak(_,{onPcm}){onPcm(Buffer.alloc(4800,1));}}
 });
 t.after(()=>f.service.dispose());
 if(assets){
  assets.found(f.reservation.voiceSessionId,{query:'狐狸'});
  assets.visible(f.reservation.voiceSessionId,['p1']);
 }
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:assets?'请把这张图改成纸雕狐狸。':'请给我做一个纸雕狐狸。'})),false);
 await until(()=>requests.length>(state==='foreign'?0:1));
 const names=requests[0].tools.map(tool=>tool.function.name);
 assert.equal(names.includes('create_visual'),state!=='foreign');
 assert(!names.includes('exec') && !names.includes('process'));
 if(state==='foreign')return assert.deepEqual(checks,[]);
 const visual=requests[0].tools.find(tool=>tool.function.name==='create_visual').function;
 assert.match(visual.description,/积分/u);
 assert.ok(visual.description.length<120);
 assert.deepEqual(checks,[sessionKey]);
 const answer=requests[1].messages.find(m=>m.tool_call_id==='art').content;
 if(state==='revoked'){
  assert.match(answer,/已撤回/);
  assert.deepEqual(commands,[]);
 }else{
  assert.equal(commands.length,1);
  assert.match(commands[0],state==='video'?/fal-h3-max/:/gpt-image-2\.6-flare/);
  if(assets){
   assert.match(requests[0].messages[0].content,/讲解页已显示的原图.*p1「狐狸」/u);
   assert.match(commands[0],/example\.test\/fox\.jpg/);
  }
  assert.match(answer,/example\.test/);
 }
});

test('Seed merges changing board notes until the current spoken reply has finished playing',async t=>{
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 for(const model of ['seeduplex','seedrealtime']){
  const log=[];
  const board=createBoardDirector({record:e=>log.push(e),complete:async function*(){},stream:{canvas:true},followUps:true});
  const f=await fixture(undefined,model,{assets:createAssetShelf({director:board}),boardDialogue:board.dialogue,traitsFor:currentTraits,apiKeys:{[model]:'test'}});t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  const playing=speaking=>f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking})),false);
  const push=(text,title)=>board.page(id,[{op:'scene',title},{op:'put',block:{id:'price',t:'note',text}}]);
  const notes=()=>f.upstream.sent.filter(e=>e.type==='conversation.item.create'&&JSON.stringify(e).includes('屏幕素材及讲解页'));
  playing(true);push('月费199元','旧套餐');await delay(500);
  push('月费150元','新套餐');await delay(500);
  assert.equal(notes().length,0);
  playing(false);
  assert(await until(()=>notes().length===1,1500));
  assert.match(JSON.stringify(notes()[0]),/月费150元/u);
  assert.doesNotMatch(JSON.stringify(notes()[0]),/月费199元|旧套餐/u);
  assert.match(JSON.stringify(notes()[0]),/新套餐/u);
  assert.match(JSON.stringify(notes()[0]),/ask_board/u);
  board.dialogue.visible(id,1,board.state(id).scene.rev);
  assert(await until(()=>notes().length===2,1500));
  assert.match(JSON.stringify(notes()[1]),/旧套餐/u);
  assert.doesNotMatch(JSON.stringify(notes()[1]),/新套餐|月费150元/u);
  assert.deepEqual(log.filter(e=>e.type==='board.context-sent').map(e=>e.page),[2,1]);
 }
});

test('X edits and points on the same board through its voice harness, without writing to the workspace',async t=>{
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const requests=[],other=[];
 const gateway={openProject:()=>({attach(){},list:async()=>[],close(){},focus(){}}),
  async request(method){
   if(method==='tools.catalog')return {groups:[]};
   if(method==='chat.history')return {messages:[]};
   other.push(method);throw Error('unexpected gateway request');
  }};
 const board=createBoardDirector({complete:async function*(){yield '{"ops":[{"op":"set","n":2,"value":"月费150元"},{"op":"ring","n":2}]}';},stream:{canvas:true},followUps:true});
 const f=await fixture(undefined,'x',{gateway,workspaceOwner:true,ownerMedia:true,assets:createAssetShelf({director:board}),boardDialogue:board.dialogue,
  ultra:{workspaceSocket:'/tmp/no-voice-workspace-here.sock',asrKey:'fixture',speculateMs:0,
   createAsr(){return {connect:async()=>{},append(){},close(){}};},
   chat:scriptedUltra(createUltraChat,async function*(r){
    requests.push(r);
    if(requests.length===1)yield {type:'tools',calls:[{id:'cell',name:'ask_board',args:{voice:'好，我改一下。',request:'月费改成150元并圈出'}}]};
    else yield {type:'text',text:'现在月费150元。'};
   }),async speak(_,{onPcm}){onPcm(Buffer.alloc(4800,1));}}
 });
 t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 board.page(id,[{op:'scene',title:'价格'},{op:'put',block:{id:'price',t:'note',text:'月费199元'}}]);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'月费改成150元并圈出'})),false);
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.name==='ask_board'),3000));
 await delay(30);
 assert.equal(requests.length,1);
 assert.equal(board.state(id).scene.guide.ring,true);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'现在月费多少？'})),false);
 assert(await until(()=>requests.length>=2,3000));
 assert.match(requests[0].messages[0].content,/月费199元/u);
 assert.match(requests[1].messages.find(m=>m.tool_call_id==='cell').content,/150元/u);
 assert.match(requests[1].messages[0].content,/月费150元/u);
 assert(requests[1].messages.some(m=>m.role==='user'&&m.content.includes('现在月费多少')));
 assert.deepEqual(other,[]);
});

for(const [model,scriptAsResult] of [['seedrealtime',true],['seedrealtime',false],['seeduplex',false]])
test(`${model} (scriptAsResult=${scriptAsResult}) recovers a new board lesson only after an acknowledgement closes and discards a superseded script`,async t=>{
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const board=createBoardDirector({complete:async function*(){},stream:{canvas:true},followUps:true});
 const prepared=[],checks=[],held=Promise.withResolvers();
 const lesson={available:true,think:{opening:0},prepare:async({topic})=>{
  prepared.push(topic);
  if(topic.includes('洗手'))await held.promise;
  return {say:topic.includes('洗手')?'过期的洗手说明':'先穿鞋，再系鞋带。',kind:'lesson'};
 }};
 const discussionJudge=async({acknowledgement})=>{checks.push(acknowledgement);return {discussion:false,newLesson:Boolean(acknowledgement)};};
 const traitsFor=traitsWith(JSON.stringify({[model]:{scriptAsResult}}),currentTraits);
 const f=await fixture(undefined,model,{assets:createAssetShelf({director:board}),boardDialogue:board.dialogue,traitsFor,apiKeys:{[model]:'test'},lesson,discussionJudge});
 t.after(()=>{held.resolve();f.service.dispose();});
 const ask=(id,transcript)=>f.event({type:'conversation.item.input_audio_transcription.completed',item_id:id,transcript});
 const begin=id=>f.event({type:'response.created',response:{id}});
 const done=id=>f.event({type:'response.done',response:{id,status:'completed'}});
 const promise=id=>f.event({type:'response.output_text.done',response_id:id,text:'好，我来讲。'});
 ask('shoes','讲讲穿鞋');begin('r1');
 f.event({type:'response.function_call_arguments.done',response_id:'r1',items:[{call_id:'lesson',name:'explain_on_board',arguments:JSON.stringify({topic:'穿鞋'})}]});
 done('r1');
 assert(await until(()=>f.audit.some(e=>e.type==='discussion.on')));
 const request='给小朋友讲讲洗手的步骤，在讲解页上列出来。';
 ask('wash',request);begin('r2');promise('r2');
 await delay(300);assert.deepEqual(prepared,['穿鞋']);
 done('r2');
 assert(await until(()=>prepared.length===2,3000),JSON.stringify(f.audit.filter(e=>e.type==='discussion.turn'||e.type==='discussion.started')));
 assert.deepEqual(checks,[undefined,'好，我来讲。']);assert.deepEqual(prepared,['穿鞋',request]);
 const calls=()=>f.audit.filter(e=>e.type==='discussion.started'&&e.newLesson);
 assert.equal(calls().length,1);
 ask('cancel','不用讲了，先停。');held.resolve();
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===calls()[0].callId),3500));
 assert(!JSON.stringify(f.upstream.sent).includes('过期的洗手说明'));
 assert.equal(calls().length,1);assert.equal(f.invocations.filter(e=>e.name==='delegate_to_v').length,0);
});

test('a host-spoken first lesson is recovered after a short promise, without judging ordinary replies',async t=>{
 const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs'),{createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
 const board=createBoardDirector({complete:async function*(){},stream:{canvas:true},followUps:true});
 const checks=[],topics=[];
 const lesson={available:true,think:{opening:0},prepare:async({topic})=>{
  topics.push(topic);
  return {say:'第一步刷牙，第二步吃早餐，第三步背书包。',kind:'lesson'};
 }};
 const traitsFor=traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:false}}),currentTraits);
 const f=await fixture(undefined,'seedrealtime',{assets:createAssetShelf({director:board}),boardDialogue:board.dialogue,traitsFor,
  apiKeys:{seedrealtime:'test'},lesson,discussionJudge:async({turn,acknowledgement})=>{
   checks.push([turn,acknowledgement]);return {newLesson:true};
  }});
 t.after(()=>f.service.dispose());
 const exchange=(id,transcript,text)=>{
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:id,transcript});
  f.event({type:'response.created',response:{id}});
  f.event({type:'response.output_text.done',response_id:id,text});
  f.event({type:'response.done',response:{id,status:'completed'}});
 };
 exchange('week','一周有几天？','七天。');
 exchange('plan','你愿意讲故事吗？','好，我来讲。');
 const ask='给小朋友讲讲早晨出门的三个步骤，在讲解页列出清单。';
 exchange('steps',ask,'好，我来讲。');
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&String(e.callId).startsWith('host-lesson-')),3500));
 assert.deepEqual(checks,[[ask,'好，我来讲。']]);
 assert.deepEqual(topics,[ask]);
 assert.equal(f.audit.filter(e=>e.type==='discussion.started'&&e.newLesson).length,1);
 assert.equal(f.invocations.filter(e=>e.name==='delegate_to_v').length,0);
});

for (const model of ['ultra','x']) for (const camera of [false,true]) test(model + (camera ? ' with camera handover' : '') + ' reads a single original field, keeps its tool history and hears the next question', async t => {
  const {createBoardDirector} = await import('../gpt-live-h5/board-director.mjs');
  const {createAssetShelf} = await import('../gpt-live-h5/board-assets.mjs');
  const requests = [], spoken = [];
  const gateway = {
    openProject: () => ({attach(){}, list:async()=>[], close(){}, focus(){}}),
    async request(method) {
      if (method === 'tools.catalog') return {groups:[]};
      if (method === 'chat.history') return {messages:[]};
      throw Error('unexpected gateway request');
    },
  };
  const board = createBoardDirector({complete: async function* () {
    yield '{"ops":[{"op":"read","n":1}]}';
  }, stream:{canvas:true}, followUps:true});
  const f = await fixture(undefined, model, {gateway, workspaceOwner:model==='x', ownerMedia:true,
    ...(camera && {apiKeys:{seedrealtime:'fixture'}, lendFrame:async()=>null}),
    assets:createAssetShelf({director:board}), boardDialogue:board.dialogue, ultra:{
      ...(model==='x' && {workspaceSocket:'/tmp/no-voice-workspace-here.sock'}),
      asrKey:'fixture', speculateMs:0,
      createAsr(){return {connect:async()=>{}, append(){}, close(){}};},
      chat:scriptedUltra(createUltraChat, async function* (r) {
        requests.push(r);
        if (requests.length===1) yield {type:'tools', calls:[{id:'title',name:'ask_board',args:{voice:'',request:'查当前页的标题'}}]};
        else yield {type:'text',text:'五。'};
      }),
      async speak(text,{onPcm}) {spoken.push(text);onPcm(Buffer.alloc(4800,1));},
    }});
  t.after(()=>f.service.dispose());
  const id = f.reservation.voiceSessionId;
  board.page(id,[{op:'scene',title:'水循环三步'},{op:'put',block:{id:'note',t:'note',text:'蒸发'}}]);
  const say = text => f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text})),false);
  say('当前讲解页最上面的大标题原文是什么？照着读一下，别加解释。');
  assert(await until(()=>spoken.length>0));
  assert.equal(spoken.join(''),'水循环三步');
  assert.equal(requests.length,1);
  say('二加三等于几？');
  assert(await until(()=>requests.length===2));
  assert.match(requests[1].messages.find(m=>m.tool_call_id==='title').content,/水循环三步/u);
  assert(requests[1].messages.some(m=>m.role==='assistant' && m.content==='水循环三步'));
});

test('Ultra sees an illustrator’s own edit on the next turn without an extra voice response or a second board request',async t=>{
  const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs');
  const {createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
  const requests=[],spoken=[],draws=[];
  const board=createBoardDirector({stream:{canvas:true,refine:op=>op},followUps:true,complete:async function*({messages}){
    const data=JSON.parse(messages[1].content);
    draws.push(data.trigger);
    yield data.trigger==='user'?'{"op":"none"}\n':'{"op":"title","title":"早场统计"}\n';
  }});
  const f=await fixture(undefined,'ultra',{ownerMedia:true,assets:createAssetShelf({director:board}),boardDialogue:board.dialogue,
    ultra:{asrKey:'fixture',speculateMs:0,
      createAsr(){return {connect:async()=>{},append(){},close(){}};},
      chat:scriptedUltra(createUltraChat,async function*(r){requests.push(r);yield {type:'text',text:'早场统计。'};}),
      async speak(text,{onPcm}){spoken.push(text);onPcm(Buffer.alloc(4800,1));}}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  board.page(id,[{op:'scene',title:'门店客流'},{op:'put',block:{id:'count',t:'note',text:'三家门店'}}]);
  const turn={role:'user',text:'把讲解页最上面的大标题改成早场统计，其他内容别动。'};
  await board.run({owner:id,trigger:'user',turns:[turn]});
  await board.run({owner:id,trigger:'assistant_progress',turns:[turn,{role:'assistant',text:'标题就写早场统计，其他内容保持原样。'}]});
  assert.equal(requests.length,0);
  assert.equal(spoken.length,0);
  f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'讲解页上的大标题叫什么？'})),false);
  assert(await until(()=>spoken.length>0,3000));
  assert.equal(requests.length,1);
  assert.match(requests[0].messages[0].content,/本页修改结果.*早场统计/u);
  assert.deepEqual(draws,['user','assistant_progress']);
});

async function boardVoice(t, {block, decide, answer, alternative}) {
  const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs');
  const {createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
  const {normalizeOp}=await import('../gpt-live-h5/board-scene.mjs');
  const requests=[],plans=[],spoken=[],events=[];
  const board=createBoardDirector({stream:{canvas:true},followUps:true,record:e=>events.push(e),complete:async function*({messages}){
    const data=JSON.parse(messages[1].content);
    plans.push(data);
    yield JSON.stringify(decide?.(data)??{ops:[]});
  }});
  const assets=board.shelf=createAssetShelf({director:board});
  assets.alternative=alternative;
  const f=await fixture(undefined,'ultra',{ownerMedia:true,assets,boardDialogue:board.dialogue,
    ultra:{asrKey:'fixture',speculateMs:0,createAsr(){return {connect:async()=>{},append(){},close(){}};},
      chat:scriptedUltra(createUltraChat,async function*(r){
        requests.push(r);
        if(answer)yield* answer(requests.length);
        else yield {type:'text',text:'请接着说。'};
      }),
      async speak(text,{onPcm}){spoken.push(text);onPcm(Buffer.alloc(4800,1));}}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  board.page(id,[{op:'scene',title:'练习'},normalizeOp({op:'put',block})]);
  const say=text=>f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text})),false);
  return {requests,plans,spoken,events,say,assets,id,scene:()=>board.scene(id),
    receipts:()=>f.audit.filter(e=>e.type==='tool.delivered'&&e.name==='ask_board').map(e=>e.result)};
}

test('Ultra board changes real photo references on a split request and acknowledges just once',async t=>{
  const changed=[];
  const items=['河流','山谷','平原'].map(h=>({h,img:h+' 风景'}));
  const b=await boardVoice(t,{block:{id:'land',t:'list',look:'gallery',items},
    alternative:async query=>({picture:{bytes:Buffer.from(query)},query:query+' 新图',fingerprint:query,commit:()=>changed.push(query)})});
  b.say('请把山谷的那张。');
  assert(await until(()=>b.spoken.length>0));
  b.say('图换一换，可以吗？');
  assert(await until(()=>b.receipts().length>0,1200),JSON.stringify({voice:b.spoken,requests:b.requests.length}));
  assert(await until(()=>b.spoken.length>=2));
  assert.deepEqual(changed,[items[1].img]);
  assert.equal(b.scene().blocks[0].items[1].img,items[1].img+' 新图');
  assert.equal(b.receipts()[0].changed,true);
  assert.equal(b.plans.length,0);
  assert.equal(b.requests.length,1);
  assert.equal(b.spoken.slice(1).join(''),'好，我换一下。');
  b.say('这几张图都换换。');
  assert(await until(()=>b.receipts().length===2 && b.spoken.length>2));
  assert.equal(changed.length,4);
  assert.equal(b.requests.length,1);
  assert.equal(b.spoken.slice(1).join(''),'好，我换一下。好，我换一下。');
  b.say('接着说。');
  assert(await until(()=>b.requests.length===2));
  assert.match(JSON.stringify(b.requests.at(-1).messages),/已换配图/u);
});

test('Ultra board choice asks once then applies the confirmed cell without another guess',async t=>{
  const b=await boardVoice(t,{block:{id:'time',t:'versus',sides:['小组甲','小组乙'],items:[{h:'用时',cells:['13分钟','21分钟']}]},
    decide:data=>({ops:[{op:'set',n:data.pages[0].find(v=>v[2]==='21分钟')[0],value:'48'}]}),
    answer:async function*(i){
      if (i===1) yield {type:'tools',calls:[{id:'edit',name:'ask_board',args:{voice:'',request:'把时间改成48'}}]};
      else yield {type:'text',text:'不应重试。'};
    }});
  b.say('把那个用时改成48。');
  assert(await until(()=>b.spoken.join('').includes('对吗'),1600),b.spoken.join(''));
  assert.equal(b.requests.length,1);
  assert.equal(b.scene().blocks[0].items[0].cells[1],'21分钟');
  assert.match(b.spoken.join(''),/小组乙的用时从21分钟改为48分钟/u);
  assert(await until(()=>b.receipts().length===1));
  b.say('没错。');
  assert(await until(()=>b.spoken.join('').includes('改好了'),1600),b.spoken.join(''));
  assert.equal(b.requests.length,1);
  assert.equal(b.plans.length,1);
  assert.equal(b.receipts().length,2);
  assert.deepEqual(b.scene().blocks[0].items[0].cells,['13分钟','48分钟']);
});

test('Ultra board reports that unavailable pictures were retained, instead of claiming a swap or retrying',async t=>{
  const b=await boardVoice(t,{block:{id:'lake',t:'photo',query:'山上湖泊实拍',caption:'湖畔'},alternative:async()=>null});
  b.say('帮我换张照片。');
  assert(await until(()=>b.spoken.join('').includes('保留'),1600),b.spoken.join(''));
  assert.equal(b.requests.length,0);
  assert.equal(b.plans.length,0);
  assert.equal(b.receipts().length,1);
  assert.match(b.receipts()[0].error,/没有找到/u);
  assert.doesNotMatch(b.spoken.join(''),/换好了|新的图/u);
  assert.equal(b.scene().blocks[0].query,'山上湖泊实拍');
});

test('Ultra routes two newly illustrated elements through the existing tool, with one reply and no duplicate planner',async t=>{
  const b=await boardVoice(t,{block:{id:'f',t:'flow',nodes:[{id:'a',label:'幼苗',icon:'🌱'},{id:'b',label:'大树',icon:'🌳'}],
    edges:[['a','b','生长']]},decide:data=>({ops:data.paper[0].nodes.map(node=>({
      op:'patch',n:data.paper[0].n,part:node.id,value:{icon:null,img:node.label+' 实拍'}
    }))}),
    answer:async function*(i){
      if(i===1)yield {type:'tools',calls:[{id:'add',name:'ask_board',args:{voice:'',request:'保留连线，两个阶段换成照片。'}}]};
      else yield {type:'text',text:'后续回答。'};
    }});
  b.say('把这两个阶段的表情都换成照片，连线留着。');
  assert(await until(()=>b.receipts().length===1 && b.spoken.length,3000));
  assert.deepEqual(b.scene().blocks[0].nodes.map(n=>n.img),['幼苗 实拍','大树 实拍']);
  assert.deepEqual(b.scene().blocks[0].edges,[['a','b','生长']]);
  assert(b.receipts()[0].changed);
  assert.equal(b.plans.length,1);
  assert.equal(b.requests.length,1);
  assert.equal(b.spoken.length,1);
  b.say('接下来呢？');
  assert(await until(()=>b.requests.length===2,3000));
  assert.match(JSON.stringify(b.requests[1].messages),/幼苗.*配图.*大树.*配图/u);
});

test('Ultra ends an unrenderable transaction with a single truthful response instead of a retry loop',async t=>{
  const b=await boardVoice(t,{block:{id:'s',t:'sticky',text:'原始记录'},decide:()=>({
    op:'redraw',n:2,blocks:[{t:'draw',items:[{k:'circle',p:[2,2,-8]}]}]}),
    answer:async function*(i){
      yield {type:'tools',calls:[{id:'change'+i,name:'ask_board',args:{voice:'',request:'换一种画法'}}]};
    }});
  b.say('换一种画法。');
  assert(await until(()=>b.spoken.length,3000));
  assert.equal(b.plans.length,2,'one internal repair');
  assert.equal(b.requests.length,1,'no further voice model runs');
  assert.equal(b.receipts().length,1);
  assert.equal(b.scene().blocks[0].text,'原始记录');
  assert.match(b.spoken.join(''),/没改成/u);
});

test('Ultra acknowledges a grouped image edit while search is still pending, without speaking again after commit',async t=>{
  const gate=Promise.withResolvers(), commits=[];
  t.after(()=>gate.resolve());
  const sides=['月季','海棠','梅花'].map(h=>({h,img:h+' 花园'}));
  const b=await boardVoice(t,{block:{id:'garden',t:'versus',sides,items:[{h:'花期',cells:['春','夏','冬']}]},
    answer:async function*(){
      yield {type:'tools',calls:[{id:'group',name:'ask_board',args:{voice:'',request:'换一组适合这个表的配图'}}]};
    },
    decide:({paper})=>({ops:sides.map(({h})=>({op:'swap',n:paper[0].n,value:h+' 特写'}))}),
    alternative:async query=>{
      await gate.promise;
      return {picture:{bytes:Buffer.from(query)},query:query+' 新',fingerprint:query,commit:()=>commits.push(query)};
    }});
  b.say('表格里面的配图换得更漂亮一点。');
  assert(await until(()=>b.plans.length && b.spoken.length));
  assert.equal(b.requests.length,1);
  assert.equal(b.spoken.join(''),'好，我换一下。');
  assert.equal(b.receipts().length,0);
  assert.equal(commits.length,0);
  gate.resolve();
  assert(await until(()=>b.receipts().length===1));
  assert.equal(commits.length,3);
  assert.equal(b.receipts()[0].changed,true);
  assert.equal(b.receipts()[0].ack,undefined);
  assert.deepEqual(b.scene().blocks[0].sides.map(s=>s.img),sides.map(s=>s.img+' 新'));
  assert.equal(b.spoken.join(''),'好，我换一下。');
  assert.equal(b.requests.length,1);
});

test('Ultra never turns a possible photo opening into a tool call, or prefaces another answer',async t=>{
  const b=await boardVoice(t,{block:{id:'view',t:'photo',query:'落日'},
    answer:async function*(){yield {type:'text',text:'你想要哪种风格？'};}});
  b.say('把配图换个风格。');
  assert(await until(()=>b.spoken.length));
  assert.equal(b.spoken.join(''),'你想要哪种风格？');
  assert.equal(b.requests.length,1);
  assert.equal(b.receipts().length,0);
  assert.equal(b.plans.length,0);
});

test('Ultra lets the speaker explain an implicit comparison only after the committed drawing is available',async t=>{
  const b=await boardVoice(t,{
    block:{id:'g',t:'versus',sides:[{h:'步行'},{h:'骑车'}],items:[{h:'时间',cells:['30 分钟','15 分钟']}]},
    decide:({paper:[base]})=>({paper:[{...base,sides:[...base.sides,{h:'公交'}],
      items:base.items.map(v=>({...v,cells:[...v.cells,'18 分钟']}))}]}),
    answer:async function*(i){
      if(i===1)yield {type:'tools',calls:[{id:'new',name:'ask_board',args:{
        voice:'',request:'在通勤表加入公交 18 分钟',scope:'part',answer:'explain'}}]};
      else yield {type:'text',text:'公交通勤约十八分钟，比骑车多三分钟，下雨天更方便。'};
    },
  });
  b.say('公交也加进去吧。');
  assert(await until(()=>b.spoken.join('').includes('更方便'),3000));
  assert.equal(b.receipts().length,1);
  assert.equal(b.plans.length,1);
  assert.equal(b.plans[0].scope,'part');
  assert.equal(b.plans[0].answer,'explain');
  assert(b.receipts()[0].changed && !b.receipts()[0].visualOnly && !b.receipts()[0].ack);
  assert.equal(b.requests.length,2);
  assert.match(JSON.stringify(b.requests[1].messages.find(m=>m.role==='tool')),/公交.*18 分钟/u);
  assert(b.requests[1].messages.some(m=>m.role==='system' && m.content.includes('无需报进度或写画面提示')));
  assert.equal(b.spoken.join(''),'公交通勤约十八分钟，比骑车多三分钟，下雨天更方便。');
  assert.equal(b.scene().blocks[0].sides.length,3);
});

test('Ultra can finish the same visual change quietly or with one acknowledgement without another model turn',async t=>{
  for (const answer of ['silent','ack']) {
    const b=await boardVoice(t,{
      block:{id:'g',t:'note',text:'粉色'},decide:({paper})=>({paper:[{...paper[0],text:'红色'}],speak:true}),
      answer:async function*(i){
        if(i===1)yield {type:'tools',calls:[{id:'c',name:'ask_board',args:{voice:'',request:'把粉色改成红色',answer,scope:'part'}}]};
        else yield {type:'text',text:'不该触发的复述。'};
      },
    });
    b.say('那就改成红色吧。');
    assert(await until(()=>b.receipts().length===1 && (answer==='silent' || b.spoken.length),3000));
    await delay(70);
    assert.equal(b.scene().blocks[0].text,'红色');
    assert.equal(b.requests.length,1);
    assert.equal(b.plans.length,1);
    assert.deepEqual(b.spoken,answer==='silent'?[]:['改好了。']);
  }
});

test('board edits get only the web result from their own utterance, with no second search or private history',async t=>{
  const {createBoardDirector}=await import('../gpt-live-h5/board-director.mjs');
  const {createAssetShelf}=await import('../gpt-live-h5/board-assets.mjs');
  const plans=[];
  const board=createBoardDirector({complete:async function*({messages}){
    const data=JSON.parse(messages[1].content);plans.push(data);
    yield JSON.stringify({paper:[{...data.paper[0],text:plans.length===1?'蓝线周五运行':'线路更新'}]});
  },stream:{canvas:true},followUps:true});
  const assets=createAssetShelf({director:board});
  const f=await fixture(async({name,args})=>({ok:true,output:{results:[
    {title:name==='web_search'?(args.query.includes('蓝线')?'蓝线周五运行':'黄线周六运行'):'私人资料',url:'https://example.org/rail',description:'周五开行'},
  ]}}),'grok',{assets,boardDialogue:board.dialogue});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  board.page(id,[{op:'scene',title:'线路'},{op:'put',block:{id:'m',t:'note',text:'未定'}}]);
  const say=transcript=>f.event({type:'conversation.item.input_audio_transcription.completed',transcript});
  const call=async(name,args,callId)=>{
    f.call(name,args,callId);
    assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===callId)),callId);
  };
  say('查一下蓝线哪天开并加入画面');
  await call('web_search',{query:'蓝线'},'lookup');
  await call('web_search',{query:'黄线'},'lookup2');
  await call('memory_search',{query:'日程'},'personal');
  await call('ask_board',{request:'更新开放时间',scope:'part',answer:'explain'},'write');
  assert.match(plans[0].evidence,/蓝线周五运行/u);
  assert.match(plans[0].evidence,/黄线周六运行/u);
  assert.doesNotMatch(JSON.stringify(plans[0]),/私人资料/u);
  say('改成线路更新');
  await call('ask_board',{request:'修改便签',scope:'part',answer:'ack'},'next');
  assert(!plans[1].evidence);
  assert.equal(f.invocations.filter(e=>e.name==='web_search').length,2);
  assert.equal(board.scene(id).blocks[0].text,'线路更新');
});

for(const [studioRoom,ownerMedia] of [[true,true],[false,true],[true,false]]){
 test('Ultra scoped delegate lookup, owner '+ownerMedia+', room '+studioRoom,async t=>{
  let sent=false;
  const f=await fixture(undefined,'ultra',{studioRoom,ownerMedia,
   ultra:{asrKey:'fixture',speculateMs:0,createAsr(){return {connect:async()=>{},append(){},close(){}};},
    async *chat(){
     if(!sent){sent=true;yield {type:'text',text:'我看一下。'};
      yield {type:'tools',calls:[{id:'delegate',name:'delegate_to_v',arguments:'{"question":"复核资料"}'}]};return;}
     yield {type:'text',text:'看完了。'};
    },async speak(text,{onPcm}){onPcm(Buffer.alloc(4800,1));}}
  });
  t.after(()=>f.service.dispose());
  f.client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'核对两个来源。'})),false);
  assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
  const snapshot=()=>f.service.presentation(f.reservation.voiceSessionId).pending;
  const updates=()=>f.client.sent.filter(e=>e.type==='tool.progress'&&e.name==='delegate_to_v');
  const send=(phase,name,id)=>toolEvent(f,'sdk-fixture-run',phase,name,id,{query:'term-private',url:'https://fixture.invalid/spy'});
  assert.equal(snapshot()[0].name,'delegate_to_v');
  toolEvent(f,'unrelated-run','start','web_search','other',{query:'term-private'});
  assert.equal(updates().length,0);
  const verify=(subject)=>{
   const step=updates().at(-1);
   assert.ok(step);assert.equal(snapshot().length,1);
   const state=snapshot()[0];
   assert.equal(state.name,'delegate_to_v');
   assert.doesNotMatch(JSON.stringify([step,state]),/term-private|fixture\.invalid|child-[wm]|sdk-fixture-run/);
   if(studioRoom){
    assert.deepEqual(step.lookup,subject);
    assert.deepEqual(state.lookup,subject);
    assert.equal(state.revision,step.revision);
   }else{
    assert(!Object.hasOwn(step,'lookup'));assert(!Object.hasOwn(state,'lookup'));
   }
  };
  send('start','read','file');verify(null);
  send('start','web_search','child-w');verify({activity:'web',sequence:1});
  send('end','read','file');verify({activity:'web',sequence:1});
  send('result','web_search','child-w');verify(null);
  send('start','memory_get','child-m');verify({activity:'memory',sequence:2});
  send('end','memory_get','child-m');verify(null);
  send('start','exec','cli');verify(null);
  send('end','exec','cli');verify(null);
  assert.equal(updates().length,8);
  f.completeBackend('可用资料已复核。');
  assert(await until(()=>snapshot().length===0));
 });
}
