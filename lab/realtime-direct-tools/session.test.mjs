import {VOICE_OPERATION_CONSENT_POLICY,VOICE_CALENDAR_SERVICE_POLICY} from '../../lib/voice-operation-policy.mjs';
import {conversationReplyText} from '../../lib/conversation-replies.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createImprovShow} from './improv-live.mjs';
import {createDirectVoiceService,directInstructions,editImages,routerNotes} from './session.mjs';
import {traitsWith,traitsWithTrials,modelTraits as currentTraits} from './capabilities.mjs';
import {SeedRealtimeBridge} from './seedrealtime-provider.mjs';
import {GPT_LIVE_VOICE_CHOICES} from './gpt-live-provider.mjs';
import {createPendingClaimJudge,createRepeatJudge} from './pending-claims.mjs';
import {createMediaPromiseJudge} from './media-turn-recovery.mjs';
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
 class WS extends EventEmitter {constructor(url){super();this.url=url;this.readyState=1;this.sent=[];peers.push(this);setImmediate(()=>this.emit('open'));
   // (`onSocket`: a provider whose session opens on a message of its own: GPT Live's session.started, Gemini's setupComplete.)
   if(options.onSocket)setImmediate(()=>options.onSocket(this));}
  send(raw){const value=JSON.parse(raw);this.sent.push(value);if(value.setup)queueMicrotask(()=>this.emit('message',Buffer.from(JSON.stringify({setupComplete:{}})),false));if(value.type==='session.update')queueMicrotask(()=>this.emit('message',Buffer.from(JSON.stringify({type:'session.updated'})),false));if(value.type==='session.create'){const complete=()=>this.emit('message',Buffer.from(JSON.stringify({type:'session.created',session:{id:value.session.id??'fixture-dialog'}})),false);if(options.providerSetup)options.providerSetup(complete);else queueMicrotask(complete);}}
  close(){this.readyState=3;this.emit('close');}}
 class Server {handleUpgrade(req,socket,head,done){done(socket);}close(){}}
 const gateway={request:async(method,args)=>{
  if(method==='tools.catalog')return {groups:[{tools:(options.catalog??['memory_search','web_search','web_fetch','exec','process']).map(id=>({id}))}]};
  invocations.push(args);
  if(method==='voice.product.task.start'){sdkTask={taskId:'sdk-fixture-task',runId:'sdk-fixture-run',runs:['sdk-fixture-run'],status:'running',progress:[]};return {taskId:sdkTask.taskId,runId:sdkTask.runId};}
  if(method==='voice.product.task.read'){await delay(1);return {...sdkTask,progress:[...sdkTask.progress]};}
  if(method==='voice.product.task.cancel'){sdkTask.status='cancelled';return {taskId:sdkTask.taskId,cancelled:true};}
  return invoke(args,method);
 }};
 const service=createDirectVoiceService({gateway,...(options.relayPingMs?{relayPingMs:options.relayPingMs}:{}),...(options.backendDeviceURL?{backendDeviceBundle:{root:'/fixture/backend-device-bundle',sha256:'a'.repeat(64)},backendDeviceBundleProbe:async()=>true}:{}),wsModule:{WebSocket:WS,WebSocketServer:Server},apiKeys:{grok:'fixture-key',seeduplex:'fixture-key'},audit:v=>audit.push(v),contentAckTimeoutMs:options.contentAckTimeoutMs??20,backendPollMs:1,narration:{firstMs:0,factGapMs:0},...options});
 const reservation=await service.reserve({model,improv:options.improv,ownerMedia:options.ownerMedia,gateway:options.publicGateway??options.gateway??gateway,sessionKey:options.sessionKey??'agent:makaron:explicit:personal-fixture',voice:options.voice,inputPolicy:options.inputPolicy??(options.surface==='speaker'?'native':undefined),sessionBound:options.sessionBound,toolIdentity:options.toolIdentity,callerIdentity:options.callerIdentity,unidentified:options.unidentified,actorScoped:options.actorScoped,replyTarget:options.replyTarget,surface:options.surface??'phone',nativeRuntimeVersion:options.nativeRuntimeVersion,nativeMediaVersion:options.nativeMediaVersion,nativeLocationVersion:options.nativeLocationVersion,nativeDeviceActions:options.nativeDeviceActions,backendDeviceURL:options.backendDeviceURL,terminalAdapter:options.terminalAdapter});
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
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.stats',inputBytes:960,contextState:'interrupted',contextTimeMs:2000,inputFrames:1,trackLive:true,trackMuted:false,pageHidden:false,audio:'SECRET',deviceId:'SECRET'})),false);
 const row=f.audit.find(e=>e.type==='client.playback-stats');
 assert.deepEqual(row.stats,{inputBytes:960,inputFrames:1,contextTimeMs:2000,trackMuted:false,trackLive:true,pageHidden:false,contextState:'interrupted'});
 assert(!JSON.stringify(row).includes('SECRET'));
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.stats',inputFrames:-1,contextState:'SECRET',trackLive:'SECRET'})),false);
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
const HELD_WRITTEN='写：之前交代的那件事有结果了，等会儿细说。';
async function heldForFather(t){
 let native;const said=[];
 const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,value)=>{native=value;},close(){},audio(){},assistant(){},hostSpeech:async(_id,text)=>{said.push(text);native.clarify(text);return true;}};
 // (That a result exists, for the person now talking, is written from the facts: never its content, never a fixed line.)
 const writes=[],factsWriter=async request=>{writes.push(request);return request.purpose==='held'?HELD_WRITTEN:'';};
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}),'seeduplex',{speakerRouting:routing,factsWriter});t.after(()=>f.service.dispose());f.writes=writes;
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
 assert.equal(said.length,1);assert.equal(said[0],HELD_WRITTEN,'the written line');assert.doesNotMatch(said[0],/六个项目/);
 const asked=f.writes.find(r=>r.purpose==='held');assert(asked,'facts reach the writer');assert.doesNotMatch(JSON.stringify(asked.facts),/六个项目/,'and never the content');
 assert(!said.includes('刚才交代的那个任务已经有结果了，等会儿再细说。'),'no fixed line');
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
 f.call('openclaw_tool',{tool:'exec',arguments:JSON.stringify({command:'sleep 30'})});await delay(5);
 await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消'});
 assert.deepEqual(f.invocations.filter(x=>x.name==='process').map(x=>x.args),[{action:'kill',sessionId:'owned-1'},{action:'poll',sessionId:'owned-1',timeout:2000}]);
 f.call('openclaw_tool',{tool:'process',arguments:JSON.stringify({action:'kill',sessionId:'foreign'})},'foreign');await delay(5);
 assert.equal(f.invocations.some(x=>x.args.sessionId==='foreign'),false);await f.service.dispose();
});
test('hybrid tool keeps one backend run alive during chat; progress and final wait for actual playback idle',async()=>{
 // (A typed message is the caller's turn: progress keeps its quiet after it, as after spoken words.)
 const f=await fixture(async(args,method)=>method==='chat.send'?{runId:args.idempotencyKey,status:'started'}:new Promise(()=>{}),'grok',{narration:{firstMs:0,factGapMs:0,quietAfterUserMs:120},factsWriter:progressKit().factsWriter});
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
 const progress=f.upstream.sent.find(x=>x.item?.type==='force_message');assert.equal(progress.item.content[0].text,'第一步查到了实际记录，正在核对网页。','the backend\'s own line, said as it wrote it');assert.equal(progress.item.interruptible,true);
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
 f.call('openclaw_tool',{tool:'exec',arguments:JSON.stringify({command:'sleep 60'})});await delay(5);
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
 assert(session.instructions.indexOf('任务分工：')<session.instructions.indexOf('可直接执行的原生工具目录：'));
 assert(session.instructions.indexOf('任务分工：')<session.instructions.indexOf('最近个人对话上下文'));
 assert.equal(session.instructions.split('任务分工：').length,2);
 assert.match(session.instructions,/exec\/process 只是执行工具/);
 assert.match(session.tools.find(t=>t.name==='delegate_to_v').description,/后端语言模型/);
 assert.match(session.tools.find(t=>t.name==='exec').description,/不调用后端语言模型/);
 f.call('openclaw_tool',{tool:'exec',arguments:JSON.stringify({command:'sleep 60'})});await delay(5);
 f.call('process',{action:'poll',sessionId:'worker-owned'},'lookup');await delay(5);
 const result=await f.service.steer(f.reservation.voiceSessionId,{mode:'cancel',text:'取消'});assert.equal(result.cancelled,false);
 await assert.rejects(f.service.close(f.reservation.voiceSessionId),/退出尚未确认/);
 await assert.rejects(f.service.reserve({model:'grok',sessionKey:'personal'}),/正在确认退出/);
 found=true;await f.service.close(f.reservation.voiceSessionId);await f.service.dispose();
});
test('native call exposes only coarse task activity to the avatar, not tool arguments',async()=>{
 const f=await fixture();
 f.call('openclaw_tool',{tool:'web_search',arguments:JSON.stringify({query:'private-query-for-avatar-test'})},'visual-web');await delay(5);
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
 const speech=f.upstream.sent.filter(x=>x.item?.type==='force_message');assert.equal(speech.length,1);assert(!speech[0].item.content[0].text.includes('屏幕'),'no fixed screen notice is spoken');assert(speech[0].item.content[0].text.includes('原始事实'));assert(speech[0].item.content[0].text.length<200);
 assert(f.upstream.sent.some(x=>x.item?.role==='assistant'&&x.item.content?.[0]?.text?.includes('系统事实')),'where the full result is reaches the model as a fact');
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
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing,factsWriter:farewellWriter});t.after(()=>f.service.dispose());
 native.end({turnId:'sp1'});const id='speaker-end-sp1';assert(f.client.sent.some(e=>e.type==='end.accepted'&&e.callId===id));
 assert(await until(()=>f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text==='写：来电者说要结束这通电话，拜拜')),'the goodbye written from why, said by the dialogue');
 const drained=()=>f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:id})),false);
 drained();assert.equal(f.client.readyState,1);f.event({type:'response.output_audio.delta',delta:Buffer.alloc(960).toString('base64')});drained();assert.equal(f.client.readyState,1);
 f.event({type:'response.done',response:{id:'bye',status:'completed'}});assert(f.client.sent.some(e=>e.type==='end.after-playback'));drained();await delay(5);assert.equal(f.client.readyState,3);assert(f.audit.some(e=>e.type==='speaker.end-played'));
});
test('new speech revokes a speaker farewell so stale playback acknowledgements cannot close the call',async t=>{
 let native;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async(_id,value)=>{native=value;},close(){},audio(){}};
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing,factsWriter:farewellWriter});t.after(()=>f.service.dispose());native.end({turnId:'sp1'});native.cancelEnd();f.event({type:'response.output_audio.delta',delta:Buffer.alloc(960).toString('base64')});f.event({type:'response.done',response:{id:'bye',status:'completed'}});f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.drained',callId:'speaker-end-sp1'})),false);await delay(5);assert.equal(f.client.readyState,1);assert(f.client.sent.some(e=>e.type==='end.cancelled'));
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
 assert.equal(prompt.includes('本通电话最近的对话'),handoff);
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

// Waiting speech is written from facts (host-speech.mjs): a writer model gets the facts of the wait and may say nothing; for
// Doubao, whose dialogue waits on the function result, the line is said here as PCM in the call's own voice.
const waitKit=({say=()=> '还在翻记录，稍等我一下。'}={})=>{
 const writes=[],tts=[];
 return {writes,tts,factsWriter:async request=>{writes.push(request);return typeof say==='function'?say(request):say;},
  hostTts:async(text,{speaker})=>{tts.push({text,speaker});return Buffer.alloc(480,7);}};
};
const slowLookup=()=>{const finish={};return {finish,invoke:args=>args.name==='web_search'?{ok:false,error:{code:'unavailable',message:'搜索不可用'}}:new Promise(resolve=>{finish[args.name]=resolve;})};};
const nativeCall=(f,callId,name,args)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:callId,name,arguments:JSON.stringify(args)}]});
const hostAudio=f=>f.client.sent.filter(e=>e.type==='audio'&&e.source==='host-speech');
const hostLines=f=>f.audit.filter(e=>e.type==='speech.host-line');
// (No elapsed asks unless a test makes them: the tests ask with `waitUpdate`, or by a stage.)
const QUIET_WAIT={waitAskMs:[600000]};

test('SeedDuplex: a slow lookup\'s wait is written from its facts and said in the call\'s voice as host PCM, never upstream',async t=>{
 const kit=waitKit(),slow=slowLookup();
 const f=await fixture(slow.invoke,'seeduplex',{...kit,lookupRecovery:QUIET_WAIT});t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 assert.equal(f.service.waitUpdate(id,{waitedMs:9000}),false,'nothing is running');
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'我在帮哪些项目'});await delay(1300);
 nativeCall(f,'mem','memory_search',{query:'在帮哪些项目'});
 assert(await until(()=>slow.finish.memory_search));
 assert.equal(f.service.waitUpdate(id,{waitedMs:9000}),true);
 assert(await until(()=>hostAudio(f).length===1),'the written line is said');
 const facts=kit.writes[0].facts;
 assert.equal(kit.writes[0].purpose,'wait');
 assert.equal(facts.waitingFor[0].tool,'memory_search');assert.equal(facts.waitingFor[0].about,'在帮哪些项目');
 assert.equal(facts.request,'我在帮哪些项目');assert(Number.isInteger(facts.waitedSeconds));assert.equal(facts.lastSaidAboutTheWait,null);
 assert.deepEqual(kit.tts,[{text:'还在翻记录，稍等我一下。',speaker:SEEDUPLEX_VOICES.xiaohe}],'in the call\'s own voice');
 const audio=hostAudio(f)[0];assert.match(audio.responseId,/^host-/);assert.deepEqual(Buffer.from(audio.audio,'base64'),Buffer.alloc(480,7));
 assert(f.client.sent.some(e=>e.type==='transcript'&&e.source==='tool-progress'&&e.text==='还在翻记录，稍等我一下。'&&e.responseId===audio.responseId));
 assert(await until(()=>f.client.sent.some(e=>e.type==='audio.done'&&e.responseId===audio.responseId)));
 assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'),'the pending native function keeps its turn');
 const spoke=hostLines(f).find(e=>e.outcome==='spoke');assert.equal(spoke.channel,'host-pcm');assert(Number.isFinite(spoke.ms));
 assert(!JSON.stringify(hostLines(f)).includes('在帮哪些项目'),'the facts are not logged');
 // Asked again: the writer is told what V last said about this wait.
 assert.equal(f.service.waitUpdate(id,{waitedMs:21000}),true);
 assert(await until(()=>kit.writes.length===2));
 assert.equal(kit.writes[1].facts.lastSaidAboutTheWait.text,'还在翻记录，稍等我一下。');
 slow.finish.memory_search({ok:true,output:{answer:'V Voice'}});
 assert(await until(()=>f.client.sent.some(e=>e.type==='tool.result'&&e.callId==='mem')));
 assert.equal(f.client.sent.find(e=>e.type==='tool.result'&&e.callId==='mem').failed,undefined);
 assert.equal(f.service.waitUpdate(id,{waitedMs:30000}),false,'nothing left to wait for');
 nativeCall(f,'web','web_search',{query:'NBA'});
 assert(await until(()=>f.client.sent.some(e=>e.type==='tool.result'&&e.callId==='web')));
 assert.equal(f.client.sent.find(e=>e.type==='tool.result'&&e.callId==='web').failed,true);
});
test('waiting speech: the writer\'s silence is kept; a failure or a timeout is silent; no fixed line is ever said',async t=>{
 let mode='silent';
 const kit=waitKit({say:()=>mode==='silent'?'':mode==='fail'?Promise.reject(Error('writer down')):new Promise(()=>{})}),slow=slowLookup();
 const f=await fixture(slow.invoke,'seeduplex',{...kit,lookupRecovery:QUIET_WAIT,hostLineCaps:{capMs:150,writerMs:100}});t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 nativeCall(f,'mem','memory_search',{query:'项目'});assert(await until(()=>slow.finish.memory_search));
 for(const [step,outcome,reason] of [['silent','silent','writer'],['fail','failed','error'],['hang','failed','timeout']]){
  mode=step;const before=hostLines(f).length;
  assert.equal(f.service.waitUpdate(id,{waitedMs:9000}),true);
  assert(await until(()=>hostLines(f).length>before),step);
  assert.deepEqual([hostLines(f).at(-1).outcome,hostLines(f).at(-1).reason],[outcome,reason],step);
 }
 assert.deepEqual(kit.tts,[],'nothing is spoken');assert.equal(hostAudio(f).length,0);
 assert(!f.client.sent.some(e=>e.type==='transcript'&&e.source==='tool-progress'),'and no line of any kind stands in');
 assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'));
 slow.finish.memory_search({ok:true,output:{}});
});
test('waiting speech: a real progress event asks the writer with the stage; with nothing new it is not asked again',async t=>{
 const kit=waitKit(),slow=slowLookup();
 const f=await fixture(slow.invoke,'seeduplex',{...kit,lookupRecovery:{...QUIET_WAIT,waitStageGapMs:0}});t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 nativeCall(f,'job','memory_search',{query:'放一首周杰伦'});assert(await until(()=>slow.finish.memory_search));
 await delay(600);assert.equal(kit.writes.length,0,'no talking every few seconds: nothing new, nothing asked');
 assert.equal(f.service.toolStage(id,'job','打开 QQ 音乐',{remainingMs:20000}),true);
 assert(f.client.sent.some(e=>e.type==='tool.progress'&&e.callId==='job'&&e.stage==='打开 QQ 音乐'),'the page sees it');
 assert(await until(()=>kit.writes.length===1),'a new stage asks');
 assert.equal(kit.writes[0].facts.waitingFor[0].stage,'打开 QQ 音乐');assert.equal(kit.writes[0].facts.asked,'the work reported a new stage');
 assert(kit.writes[0].facts.waitingFor[0].expectedRemainingSeconds<=20);
 assert(await until(()=>hostAudio(f).length===1));
 f.service.toolStage(id,'job','打开 QQ 音乐');await delay(600);
 assert.equal(kit.writes.length,1,'the same stage again is nothing new');
 assert.equal(f.service.toolStage(id,'other','x'),false,'only a running call reports a stage');
 slow.finish.memory_search({ok:true,output:{}});
});
test('waiting speech: a stage\'s detail (steps done) is shown and is a fact at the next timed ask, but asks nothing itself',async t=>{
 const kit=waitKit(),slow=slowLookup();
 const f=await fixture(slow.invoke,'seeduplex',{...kit,lookupRecovery:{...QUIET_WAIT,waitStageGapMs:0}});t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 nativeCall(f,'job','memory_search',{query:'放一首周杰伦'});assert(await until(()=>slow.finish.memory_search));
 f.service.toolStage(id,'job','打开 QQ 音乐');assert(await until(()=>kit.writes.length===1),'a new stage asks');
 assert(await until(()=>hostLines(f).length===1));
 const stageAt=JSON.parse(JSON.stringify(kit.writes[0].facts.waitingFor[0]));
 for(const n of [1,2,3])assert.equal(f.service.toolStage(id,'job','打开 QQ 音乐',{detail:`已做 ${n} 步`}),true);
 assert(f.client.sent.some(e=>e.type==='tool.progress'&&e.callId==='job'&&e.stage==='打开 QQ 音乐（已做 3 步）'),'the page sees the detail');
 await delay(600);assert.equal(kit.writes.length,1,'a detail is not a new stage: nothing asked');
 await delay(1100);
 assert.equal(f.service.waitUpdate(id,{waitedMs:20000}),true);assert(await until(()=>kit.writes.length===2),'the timed ask');
 const waiting=kit.writes[1].facts.waitingFor[0];
 assert.equal(waiting.progress,'已做 3 步','the next timed ask carries the detail');assert.equal(waiting.stage,'打开 QQ 音乐');
 assert(waiting.stageSecondsAgo>=stageAt.stageSecondsAgo+1,'the stage\'s own time is not reset by a detail');
 slow.finish.memory_search({ok:true,output:{}});
});
test('waiting speech: the result is still spoken right after the wait line, and a line made too late is dropped',async t=>{
 let release;const kit=waitKit({say:()=>new Promise(resolve=>{release=resolve;})}),slow=slowLookup();
 const f=await fixture(slow.invoke,'seeduplex',{...kit,lookupRecovery:QUIET_WAIT});t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 nativeCall(f,'mem','memory_search',{query:'项目'});assert(await until(()=>slow.finish.memory_search));
 // The result comes while the line is still being written: it is not said after the result.
 f.service.waitUpdate(id,{waitedMs:9000});assert(await until(()=>release));
 slow.finish.memory_search({ok:true,output:{answer:'V Voice 和 Makaron'}});
 assert(await until(()=>f.upstream.sent.some(e=>e.type==='conversation.item.create'&&JSON.stringify(e).includes('Makaron'))),'the result goes to the model at once');
 release('还在查。');
 assert(await until(()=>hostLines(f).some(e=>e.outcome==='dropped')));assert.equal(hostAudio(f).length,0);
 // A line already playing when the result comes: the model's answer follows it on the same downlink.
 const kit2=waitKit(),slow2=slowLookup();
 const g=await fixture(slow2.invoke,'seeduplex',{...kit2,lookupRecovery:QUIET_WAIT});t.after(()=>g.service.dispose());
 nativeCall(g,'mem','memory_search',{query:'项目'});assert(await until(()=>slow2.finish.memory_search));
 g.service.waitUpdate(g.reservation.voiceSessionId,{waitedMs:9000});assert(await until(()=>hostAudio(g).length===1));
 slow2.finish.memory_search({ok:true,output:{answer:'V Voice 和 Makaron'}});
 assert(await until(()=>g.upstream.sent.some(e=>e.type==='conversation.item.create'&&JSON.stringify(e).includes('Makaron'))));
 g.event({type:'response.created',response:{id:'answer'}});g.event({type:'response.output_audio.started',response_id:'answer',tts_type:'default'});
 g.event({type:'response.output_audio.delta',response_id:'answer',delta:Buffer.from(new Float32Array(240).fill(.2).buffer).toString('base64')});
 assert(await until(()=>g.client.sent.some(e=>e.type==='audio'&&e.responseId==='answer')),'the answer is spoken');
 assert(!g.client.sent.some(e=>e.type==='audio.clear'&&e.retiredResponseId==='answer'));
});
test('waiting speech: the caller speaking cuts the host line like V\'s own reply; V\'s own voice heard back does not',async t=>{
 const kit=waitKit(),slow=slowLookup();
 const f=await fixture(slow.invoke,'seeduplex',{...kit,lookupRecovery:QUIET_WAIT});t.after(()=>f.service.dispose());
 const id=f.reservation.voiceSessionId;
 nativeCall(f,'mem','memory_search',{query:'项目'});assert(await until(()=>slow.finish.memory_search));
 f.service.waitUpdate(id,{waitedMs:9000});assert(await until(()=>hostAudio(f).length===1));
 const line=hostAudio(f)[0].responseId;
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
 // The line itself, heard back from the phone's speaker: not the caller.
 f.event({type:'conversation.item.input_audio_transcription.started',item_id:'echo'});
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'echo',transcript:'翻记录'});await delay(20);
 assert(!f.client.sent.some(e=>e.type==='audio.clear'&&e.retiredResponseId===line),'an echo is not a barge-in');
 f.event({type:'conversation.item.input_audio_transcription.started',item_id:'caller'});
 f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'caller',transcript:'算了，不用查了'});
 assert(await until(()=>f.client.sent.some(e=>e.type==='audio.clear'&&e.retiredResponseId===line&&e.reason==='barge-in')),'the caller cuts it');
 slow.finish.memory_search({ok:true,output:{}});
});
test('waiting speech is in the call\'s own voice or none: another Doubao voice is its own speaker; SeedRealtime\'s voices are silent',async t=>{
 for(const [model,voice,speaker] of [['seeduplex','vv',SEEDUPLEX_VOICES.vv],['seeduplex','yunzhou',SEEDUPLEX_VOICES.yunzhou],['seedrealtime',undefined,null],['seedrealtime','zh_female_vv_jupiter_bigtts',null]]){
  const kit=waitKit(),slow=slowLookup();
  const f=await fixture(slow.invoke,model,{...kit,voice,lookupRecovery:QUIET_WAIT,...(model==='seedrealtime'?{apiKeys:{seedrealtime:'test',seeduplex:'k'},traitsFor:currentTraits}:{})});t.after(()=>f.service.dispose());
  nativeCall(f,'mem','memory_search',{query:'项目'});assert(await until(()=>slow.finish.memory_search),model);
  f.service.waitUpdate(f.reservation.voiceSessionId,{waitedMs:9000});
  assert(await until(()=>hostLines(f).length===1),model+' '+voice);
  if(speaker){assert(await until(()=>kit.tts.length===1));assert.equal(kit.tts[0].speaker,speaker);assert.equal(hostLines(f)[0].outcome,'spoke');}
  else{assert.deepEqual([hostLines(f)[0].outcome,hostLines(f)[0].reason],['silent','voice'],voice);assert.equal(kit.writes.length,0,'not even written');assert.deepEqual(kit.tts,[]);}
  assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'),'never upstream while the function waits');
  slow.finish.memory_search({ok:true,output:{}});
 }
});

test('streaming pickup asks the Speaker host to open a greeting gate before native SayHello',async t=>{
 let host,requests=0;const routing={reserve:()=>({policy:'streaming'}),has:()=>true,lazyNative:()=>false,bind:async(_id,native)=>{host=native;},greet:async()=>{requests++;host.greet();},close(){},audio(){}};
 const f=await fixture(undefined,'seeduplex',{speakerRouting:routing});t.after(()=>f.service.dispose());
 f.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);f.client.emit('message',Buffer.from(JSON.stringify({type:'greeting'})),false);
 assert.equal(requests,1);assert.equal(f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').length,1);
});

const FAST_NARRATION={firstMs:0,settleMs:20,stageGapMs:60,factGapMs:0,idleMs:300,idleMax:2,quietAfterUserMs:0,startMs:30,correctionDelayMs:10};
// A goodbye is written from why the call ends (host-speech.mjs 'farewell'): this writer words it from the facts alone.
const farewellWriter=async request=>request.purpose==='farewell'?`写：${request.facts.why}，拜拜`:'';
const until=async(predicate,ms=3000)=>{for(const end=Date.now()+ms;Date.now()<end;await delay(5))if(predicate())return true;return false;};
// What V says about a running task is written from its facts (host-speech.mjs 'progress'): this writer stands in for the
// board's fast model, wording each line from the facts alone, so a line heard shows which facts reached it.
const progressLine=facts=>facts.note?`写：${facts.note}`:facts.reason==='long-silence'?'写：还在做':facts.step?`写：${facts.step.doing}${facts.step.subject?'·'+facts.step.subject:''}${facts.step.failed?'·没走通':''}`:facts.reason==='long-silence'?'写：还在做':'';
const progressKit=(write=progressLine)=>{const writes=[];return {writes,factsWriter:async request=>{writes.push(request);return request.purpose==='progress'?write(request.facts):'';}};};
// The sentences the service used to say about a task, fixed: never said any more.
const FIXED_TASK_LINES=['我在查','我翻翻记忆','我在看','还在弄，有新进展我就说。','这个有点费工夫，我还在看。','刚才有一步没走通，我还在弄。','这个我没弄成，要不要我再试一次？'];
const toolEvent=(f,runId,phase,name,toolCallId,args)=>f.service.handleEvent({event:'session.tool',payload:{runId,stream:'tool',sessionKey:'agent:makaron:explicit:personal-fixture',data:{phase,name,toolCallId,...(args?{args}:{})}}});
test('a long background task\'s real stages are facts for the writer on an idle phone line, then its result still arrives',async t=>{
 const kit=progressKit();
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:FAST_NARRATION,factsWriter:kit.factsWriter});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查资料并整理成简短报告'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 toolEvent(f,'another-session-run','start','memory_search','foreign');
 toolEvent(f,'sdk-fixture-run','start','web_search','search-1',{query:'勇士 新赛季 前十场 赛程'});
 assert(await until(()=>spoken().includes('写：上网搜索·勇士 新赛季 前十场 赛程')),'what is being looked up is a fact the line is written from');
 const first=kit.writes.find(w=>w.facts.step);
 assert.equal(first.purpose,'progress');assert.equal(first.facts.task,'查资料并整理成简短报告');assert.equal(first.facts.reason,'new-step');
 assert(Number.isInteger(first.facts.runningSeconds));assert.equal(first.facts.lastSaid,null,'nothing said yet');
 toolEvent(f,'sdk-fixture-run','result','web_search','search-1');toolEvent(f,'sdk-fixture-run','start','web_fetch','fetch-1',{url:'https://www.nba.com/warriors/schedule?x=1'});
 assert(await until(()=>spoken().includes('写：读网页·nba.com')),'a new subject is asked after the gap; only the site, not the path');
 assert.equal(kit.writes.at(-1).facts.lastSaid.text,'写：上网搜索·勇士 新赛季 前十场 赛程','the writer knows what was last said');
 assert(await until(()=>spoken().includes('写：还在做')),'a long silence asks too; the writer chose a line');
 assert.equal(kit.writes.filter(w=>w.facts.reason==='long-silence').length<=FAST_NARRATION.idleMax,true,'at most idleMax times');
 assert.equal(spoken().some(x=>FIXED_TASK_LINES.some(line=>x.includes(line))),false,'no fixed line');
 assert.equal(kit.writes.some(w=>JSON.stringify(w.facts).includes('查记忆')),false,'another run never reaches this call');
 assert.deepEqual([...new Set(f.audit.filter(e=>e.type==='backend.progress-spoken').map(e=>e.kind))],['stage','idle']);
 const before=spoken().length;f.completeBackend('报告整理好了，一共三条结论。');
 assert(await until(()=>spoken().slice(before).some(x=>x.includes('三条结论'))),'the result follows the narration');
 assert(f.audit.some(e=>e.type==='backend.stages-observed'&&e.steps===2));
});
test('task narration never injects speech while a native lookup is still pending',async t=>{
 const kit=progressKit();
 const f=await fixture(()=>new Promise(()=>{}),'seeduplex',{narration:FAST_NARRATION,factsWriter:kit.factsWriter});t.after(()=>f.service.dispose());
 const native=(id,name,args)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
 native('task','delegate_to_v',{question:'做一个长任务'});assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 native('lookup','memory_search',{query:'正在等的原生查询'});assert(await until(()=>f.audit.some(e=>e.type==='tool.invoke'&&e.name==='memory_search')));
 toolEvent(f,'sdk-fixture-run','start','web_search','search-1');await delay(700);
 assert.equal(f.upstream.sent.some(x=>x.type==='speech_text_buffer.commit'&&x.text.startsWith('写')),false);
 assert.equal(f.audit.some(e=>e.type==='backend.progress-asked'),false,'not even asked');assert.equal(kit.writes.length,0);
});
test('under multi-speaker routing task narration passes the output gate as host speech',async t=>{
 const hosted=[];
 const routing={reserve:()=>({policy:'streaming'}),has:()=>true,bind:async()=>{},close(){},audio(){},pending:()=>false,hostSpeech:async(_id,text,options)=>{hosted.push({text,options});return true;}};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{speakerRouting:routing,narration:FAST_NARRATION,factsWriter:progressKit().factsWriter});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查资料'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 toolEvent(f,'sdk-fixture-run','start','memory_search','memory-1');
 assert(await until(()=>hosted.length>0));
 assert.deepEqual(hosted[0],{text:'写：查记忆',options:{source:'task-progress'}});
 assert.equal(f.upstream.sent.some(x=>x.type==='speech_text_buffer.commit'&&x.text.startsWith('写')),false,'not past the gate');
});
test('a sub-agent spawned by the task is the same task: its stages are narrated, a stranger session is not',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:FAST_NARRATION,factsWriter:progressKit().factsWriter});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'调研一下'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 toolEvent(f,'sdk-fixture-run','start','sessions_spawn','spawn-1');
 f.service.handleEvent({event:'session.tool',payload:{runId:'sdk-fixture-run',stream:'tool',data:{phase:'result',name:'sessions_spawn',toolCallId:'spawn-1',result:{details:{status:'accepted',childSessionKey:'agent:makaron:subagent:child-1',runId:'child-run-1'}}}}});
 assert(f.audit.some(e=>e.type==='backend.child-run'&&e.childRunId==='child-run-1'));
 f.service.handleEvent({event:'session.tool',payload:{runId:'unrelated-run',sessionKey:'agent:makaron:subagent:someone-else',stream:'tool',data:{phase:'start',name:'memory_search',toolCallId:'m-x'}}});
 f.service.handleEvent({event:'session.tool',payload:{runId:'child-run-1',sessionKey:'agent:makaron:subagent:child-1',stream:'tool',data:{phase:'start',name:'web_fetch',toolCallId:'w-1'}}});
 assert(await until(()=>spoken().includes('写：读网页')),'the child stage is announced');
 f.service.handleEvent({event:'session.tool',payload:{runId:'child-run-2',sessionKey:'agent:makaron:subagent:child-1',stream:'tool',data:{phase:'start',name:'pdf',toolCallId:'p-1'}}});
 assert(await until(()=>spoken().includes('写：读 PDF 文档')),'a later run of the same child session counts too');
 assert.equal(spoken().some(x=>x.includes('查记忆')),false);
});
test('quick tool calls with long model thinking between them are still narrated (as on V, 2026-10-20)',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:FAST_NARRATION,factsWriter:progressKit().factsWriter});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查官方售价'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 const quick=(name,id,args)=>{toolEvent(f,'sdk-fixture-run','start',name,id,args);toolEvent(f,'sdk-fixture-run','result',name,id);};
 quick('exec','e1',{command:'curl -s https://example.com'});await delay(200);
 assert.equal(spoken().some(x=>x.includes('命令')),false,'a shell command tells the caller nothing');
 quick('web_fetch','w1',{url:'https://www.nba.com/schedule'});
 assert(await until(()=>spoken().includes('写：读网页·nba.com')),'a step that already returned is still what V is doing');
 quick('exec','e2',{command:'python3 parse.py'});quick('web_search','s1',{query:'勇士 直播 平台'});
 assert(await until(()=>spoken().includes('写：上网搜索·勇士 直播 平台')),'the latest describable step');
});
test('phone lookups have no cached speech, even with a legacy notice setting',async t=>{
 const f=await fixture(async()=>({ok:true,output:{answer:'查到了'}}),'seeduplex',{toolStartNotice:'model'});t.after(()=>f.service.dispose());
 const create=f.upstream.sent.find(x=>x.type==='session.create'||x.type==='session.update');
 assert.match(JSON.stringify(create),/不套用固定开始或等待话术/);assert.doesNotMatch(JSON.stringify(create),/用你自己的话自然地说一句很短的话/);assert.doesNotMatch(JSON.stringify(create),/系统会用你的声音说明正在做什么/);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'look',name:'memory_search',arguments:JSON.stringify({query:'StackChan'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));
 assert.equal(f.client.sent.some(e=>e.type==='audio'&&e.source==='cached-native-tool-start'),false);
 assert.equal(f.client.sent.some(e=>e.type==='transcript'&&e.source==='tool-start'),false);
 assert.equal(f.service.waitUpdate(f.reservation.voiceSessionId),false,'nothing to say about a wait that is over');
});
test('household devices share phone search behavior without cached start notices',async t=>{
 const f=await fixture(async()=>({ok:true,output:{answer:'查到了'}}),'seeduplex',{surface:'speaker'});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'look',name:'memory_search',arguments:JSON.stringify({query:'StackChan'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));assert(!f.client.sent.some(e=>e.type==='transcript'&&e.source==='tool-start'));
});
// The backend writes its own line in V's voice before each step (Tianyi 12-07: rewording it again sounded like a second
// speaker): it is said as written, with no writer in between.
test("the backend's own preamble is said as written before its first tool returns, and only once",async t=>{
 const kit=progressKit();
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:FAST_NARRATION,factsWriter:kit.factsWriter});t.after(()=>f.service.dispose());
 const spoken=()=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查勇士赛程'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 const preamble=(runId,text)=>f.service.handleEvent({event:'agent',payload:{runId,stream:'item',data:{kind:'preamble',phase:'end',progressText:text}}});
 preamble('stranger-run','别人的进展');preamble('sdk-fixture-run','先去 NBA 官网拿勇士前十场赛程。');
 assert(await until(()=>spoken().includes('先去 NBA 官网拿勇士前十场赛程。')));
 assert.equal(kit.writes.some(w=>w.facts.note),false,'no writer for a line already written');
 f.progressBackend('先去 NBA 官网拿勇士前十场赛程。');preamble('sdk-fixture-run','先去 NBA 官网拿勇士前十场赛程。');preamble('sdk-fixture-run','见 https://nba.com/x');await delay(300);
 assert.equal(spoken().filter(x=>x.includes('NBA 官网')).length,1,'the same note from both sources is asked once');
 assert.equal(kit.writes.filter(w=>w.facts.note).length,0);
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
 assert.equal(result.currentStep,'上网搜索：西湖 酒店 对比','the step as a fact, for the model to word');assert.equal(result.status,'running');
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
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'把客厅灯打开'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'w',name:'openclaw_tool',arguments:JSON.stringify({tool:'light',arguments:'{}'})}]});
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
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{speakerRouting:routing,narration:FAST_NARRATION,factsWriter:progressKit().factsWriter});t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'task',name:'delegate_to_v',arguments:JSON.stringify({question:'查资料'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
 awaiting=true;   // a second person's question was let through; the model has not spoken yet
 f.progressBackend('记忆里有这台机器，现在去查官方售价。');toolEvent(f,'sdk-fixture-run','start','web_search','s1',{query:'StackChan 价格'});
 await delay(500);assert.deepEqual(hosted,[],'no host speech while the admitted question waits for its answer');
 awaiting=false;
 assert(await until(()=>hosted.includes('记忆里有这台机器，现在去查官方售价。')),'said once V has answered');
});
test("the backend's own line also waits until the caller has been quiet a while",async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,quietAfterUserMs:400},factsWriter:progressKit().factsWriter});t.after(()=>f.service.dispose());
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
const fallbackCommits=f=>f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit'&&e.text==='写：来电者说要结束这通电话，V 还没有道别，拜拜');
const farewellTiming={nativeFarewellDelayMs:40,nativeFarewellTimeoutMs:150,factsWriter:farewellWriter};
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
 const f=await fixture(undefined,'seeduplex',{nativeFarewellDelayMs:10,nativeFarewellTimeoutMs:30,factsWriter:farewellWriter});t.after(()=>f.service.dispose());
 await nativeEnd(f);assert(await until(()=>f.client.readyState===3));assert.equal(fallbackCommits(f).length,1);
 assert(f.audit.some(e=>e.type==='call.ending'&&e.stage==='farewell-unavailable'));
 assert(!f.client.sent.some(e=>e.type==='end.after-playback'),'never claim unplayed farewell audio was played');
});
test('a native hangup with no goodbye of the model\'s own and none written (no writer, or it fails) ends at once, silently',async t=>{
 for(const factsWriter of [null,async()=>{throw Error('writer down');}]){
  const f=await fixture(undefined,'seeduplex',{nativeFarewellDelayMs:10,nativeFarewellTimeoutMs:5000,factsWriter});t.after(()=>f.service.dispose());
  await nativeEnd(f);assert(await until(()=>f.client.readyState===3,4000),'not left waiting for a goodbye nobody will say');
  assert.deepEqual(f.upstream.sent.filter(e=>e.type==='speech_text_buffer.commit').map(e=>e.text).filter(x=>x.includes('拜拜')),[],'no fixed goodbye');
  assert(f.audit.some(e=>e.type==='call.ending'&&e.stage==='farewell-unavailable'));
 }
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
 assert.equal(f.service.waitUpdate(f.reservation.voiceSessionId),false);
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

test('native search delivers one complete result copy and records only timing metadata',async t=>{
 const details={results:[{title:'fixture',url:'https://example.com',snippet:'完整信息'}],debug:{searchMs:30,hits:1}};
 const original={content:[{type:'text',text:JSON.stringify(details,null,2)}],details};
 const f=await fixture(async()=>({ok:true,output:original}),'seeduplex');t.after(()=>f.service.dispose());
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'search',name:'web_search',arguments:JSON.stringify({query:'fixture'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));
 const item=f.upstream.sent.find(e=>e.items?.some(i=>i.call_id==='search'&&i.role==='tool')).items[0];
 assert.deepEqual(JSON.parse(item.content[0].text),details);
 const metrics=f.audit.find(e=>e.type==='tool.search-metrics');assert(metrics.compacted);assert.equal(metrics.hits,1);assert(metrics.deliveredBytes<metrics.originalBytes);assert.equal(metrics.result,undefined);
});


test('candidate model acknowledgment uses native instructions without host PCM or TTS injection',async t=>{
 const f=await fixture(async()=>({ok:true,output:{answer:'查到了'}}),'seeduplex',{searchAcknowledgment:'model'});t.after(()=>f.service.dispose());
 const create=f.upstream.sent.find(x=>x.type==='session.create');
 for(const tool of create.session.tools.filter(t=>['web_search','memory_search'].includes(t.name)))assert.match(tool.description,/不能只调用工具而保持沉默/);
 assert.match(create.session.tools.find(t=>t.name==='memory_search').description,/只在答案需要当前通话之外的记录时调用/);assert.match(JSON.stringify(create),/语音查询接话规则/);assert.match(JSON.stringify(create),/不等待接话音频播放结束/);
 assert.doesNotMatch(JSON.stringify(create),/查询状态由界面展示/);
 assert.match(create.session.tools.find(t=>t.name==='memory_search').description,/由当前声音与本通话上下文回答，不调用本工具/);
 const instructions=create.session.instructions;assert.equal(instructions.split('语音查询接话规则').length,2);for(const tool of create.session.tools.filter(t=>['web_search','memory_search'].includes(t.name)))assert(instructions.includes(tool.description));assert(instructions.lastIndexOf('真正插话：')>instructions.lastIndexOf('语音查询接话规则'));assert.match(instructions,/旁聊、电视、未说完的话、姓名介绍和普通聊天不触发本规则/);
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'look',name:'memory_search',arguments:JSON.stringify({query:'fixture'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));
 assert.equal(f.client.sent.some(e=>e.type==='audio'&&e.source==='cached-native-tool-start'),false);
 assert.equal(f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'),false);
 assert.equal(f.service.waitUpdate(f.reservation.voiceSessionId),false);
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
 assert(names.includes('exec'));assert(names.includes('delegate_to_v'));assert(names.includes('openclaw_tool'));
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
 const f=await fixture(async()=>({ok:true,output:{answer:'查询的真实结果'}}),'seeduplex',{...receiver,searchAcknowledgment:'model',narration:FAST_NARRATION,factsWriter:progressKit().factsWriter});t.after(()=>f.service.dispose());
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
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{surface,inputPolicy:'speaker',speakerRouting:routing,searchAcknowledgment:'model',narration:FAST_NARRATION,factsWriter:progressKit().factsWriter});t.after(()=>f.service.dispose());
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
// (SeedDuplex's replies are weighed by the pending-claim judge now, `taskClaims: 'judged'`; the stand-in judges below answer for it.)
test('call ca2433b7: "整理好了" before the task ended is cut, corrected, and the real result still arrives',async t=>{
 const pendingClaims=async({said})=>({claims:/整理好了，核心/u.test(said),probability:0.9,ms:1});
 // Doubao's correction is written from the facts by the writer, and its dialogue says it (no function of its own waits).
 const writes=[],factsWriter=async request=>{writes.push(request);return '我说早了，学校对比还在做，好了马上告诉你。';};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{pendingClaims,factsWriter,narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
 await delegated(f);
 f.event({type:'response.output_audio.started',response_id:'made-up',tts_type:'default'});
 modelSays(f,'made-up','后台','整理','好了','，核心区别很明确：');
 assert(await until(()=>f.audit.some(e=>e.type==='speech.premature-completion-cut')),'the judged claim is caught');
 assert(f.upstream.sent.some(x=>x.type==='response.cancel'),'the reply is cancelled upstream');
 assert(await until(()=>heard(f).includes('我说早了，学校对比还在做，好了马上告诉你。')),'the written correction is said');
 assert.equal(writes[0].purpose,'correct');assert.match(writes[0].facts,/比较三所学校/);
 assert(f.audit.some(e=>e.type==='speech.host-line'&&e.outcome==='spoke'&&e.channel==='upstream'));
 modelSays(f,'made-up','耀中 YCIS 双母语打底');
 assert.equal(f.client.sent.some(e=>e.type==='transcript'&&e.text?.includes('耀中')),false,'the rest of the made-up answer never shows');
 f.completeBackend('耀中偏双语，上中国际学术最强，包玉刚重全人。');
 assert(await until(()=>heard(f).some(x=>x.includes('上中国际学术最强'))),'the real result follows');
});
test('a Doubao correction with no writer, or with its dialogue waiting on a lookup in a voice the speech API lacks, is silent',async t=>{
 const pendingClaims=async({said})=>({claims:/整理好了/u.test(said),probability:0.9,ms:1});
 const plain=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{pendingClaims,narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>plain.service.dispose());
 await delegated(plain);
 plain.event({type:'response.output_audio.started',response_id:'made-up',tts_type:'default'});modelSays(plain,'made-up','后台整理好了，核心是');
 assert(await until(()=>plain.audit.some(e=>e.type==='speech.host-line')));
 assert.deepEqual(['outcome','reason'].map(k=>plain.audit.find(e=>e.type==='speech.host-line')[k]),['silent','no-writer']);
 assert.deepEqual(heard(plain),[],'no fixed line stands in');
 // A lookup of the dialogue's own still waits: the line can only be host PCM, in the call's voice; SeedRealtime's has none.
 const finish={},writes=[];
 const sr=await fixture(args=>args.name==='memory_search'?new Promise(resolve=>{finish.memory_search=resolve;}):{ok:true,output:{}},'seedrealtime',{apiKeys:{seedrealtime:'test',seeduplex:'k'},traitsFor:currentTraits,pendingClaims,factsWriter:async r=>{writes.push(r);return '说早了。';},hostTts:async()=>Buffer.alloc(480),narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>sr.service.dispose());
 await delegated(sr);
 sr.event({type:'response.function_call_arguments.done',items:[{call_id:'mem',name:'memory_search',arguments:JSON.stringify({query:'x'})}]});assert(await until(()=>finish.memory_search));
 sr.event({type:'response.output_audio.started',response_id:'made-up',tts_type:'default'});modelSays(sr,'made-up','后台整理好了，核心是');
 assert(await until(()=>sr.audit.some(e=>e.type==='speech.host-line')));
 assert.deepEqual(['outcome','reason'].map(k=>sr.audit.find(e=>e.type==='speech.host-line')[k]),['silent','voice']);
 assert.equal(writes.length,0);assert.deepEqual(heard(sr),[],'never upstream while its lookup waits');
 finish.memory_search({ok:true,output:{}});
});
test('saying what is still to come, or answering once the task is over, is not cut',async t=>{
 const asked=[],pendingClaims=async({said})=>{asked.push(said);const claims=!/还在弄|还没查到/u.test(said);return {claims,probability:claims?0.9:0.05,ms:1};};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{pendingClaims,narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
 await delegated(f);
 modelSays(f,'r1','还在弄，','等我整理好了','告诉你。');modelSays(f,'r2','还没查到，','有结果了我就说。');
 await delay(50);assert.equal(f.audit.some(e=>e.type==='speech.premature-completion-cut'),false);assert.equal(asked.length,2);
 f.completeBackend('结论是耀中。');assert(await until(()=>heard(f).some(x=>x.includes('结论是耀中'))));
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered')));
 modelSays(f,'r3','整理好了，','结论是耀中。');await delay(50);
 assert.equal(f.audit.some(e=>e.type==='speech.premature-completion-cut'),false);assert.equal(asked.length,2,'a task over is not asked about');
});
test('a native lookup that just returned may be reported as found while a task runs',async t=>{
 const pendingClaims=async()=>({claims:true,probability:0.9,ms:1});
 const f=await fixture(async()=>({ok:true,output:{answer:'明天有课'}}),'seeduplex',{pendingClaims,narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>f.service.dispose());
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
test('a failed task is told from its facts (what it was, the kind of failure), in a written line; no writer, no line',async t=>{
 const writes=[];
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000},factsWriter:async request=>{writes.push(request);return request.purpose==='failed'?'学校那个对比这次没做成，要不要我换个办法再试？':'';}});t.after(()=>f.service.dispose());
 await delegated(f);f.failBackend('V 后台任务未完成');
 assert(await until(()=>heard(f).length>0));assert.deepEqual(heard(f),['学校那个对比这次没做成，要不要我换个办法再试？']);
 const asked=writes.find(w=>w.purpose==='failed');assert.equal(asked.facts.task,'比较三所学校');assert.equal(typeof asked.facts.errorKind,'string');
 const plain=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{narration:{...FAST_NARRATION,firstMs:60000}});t.after(()=>plain.service.dispose());
 await delegated(plain);plain.failBackend('V 后台任务未完成');
 assert(await until(()=>plain.audit.some(e=>e.type==='speech.host-line'&&e.purpose==='failed')));await delay(50);
 assert.deepEqual(heard(plain),[],'no writer: nothing said, never a fixed line');
});
test('instructions and the task acknowledgement speak as one V',async t=>{
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex');t.after(()=>f.service.dispose());
 assert.match(JSON.stringify(f.upstream.sent.find(x=>x.type==='session.create')),/只有一个你/);
 await delegated(f);
 const ack=f.upstream.sent.find(x=>x.items?.[0]?.role==='tool').items[0].content[0].text;
 assert.match(ack,/好，我去看看/);assert.doesNotMatch(JSON.parse(ack).message,/后台/);
});
for (const [receiver,options] of [['web',{}],['ios',{nativeRuntimeVersion:1}],['speaker',{surface:'speaker'}],['robot',{surface:'speaker',inputPolicy:'native'}]]) {
 test(`authorized TV control uses the shared direct path on ${receiver}`,async t=>{
  const f=await fixture(async()=>({ok:true,output:{accepted:true,simulation:true,physical_playback_verified:false}}),'grok',{
   ...options,sessionBound:true,actorScoped:true,catalog:['xiaomi-tv_tv_volume']});
  t.after(()=>f.service.dispose());
  const config=f.upstream.sent.find(e=>e.type==='session.update').session;
  assert.match(config.instructions,/一两步明确控制可直接用 openclaw_tool/);
  assert.match(config.instructions,/accepted=true 仅表示命令已接受/);
  assert.match(config.tools.find(t=>t.name==='openclaw_tool').description,/其他写操作交 delegate_to_v/);
  f.call('openclaw_tool',{tool:'xiaomi-tv_tv_volume',arguments:'{"percent":15}'},'tv-volume');
  for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.native-result');i++)await delay(2);
  assert.equal(f.invocations.length,1);assert.equal(f.invocations[0].name,'xiaomi-tv_tv_volume');
  assert.deepEqual(f.invocations[0].args,{percent:15});
  assert.equal(f.audit.find(e=>e.type==='tool.native-result').result.output.physical_playback_verified,false);
  // A name mentioned by another tool is not a catalog grant.
  f.call('openclaw_tool',{tool:'xiaomi-tv_tv_command',arguments:'{"text":"暂停音乐"}'},'missing-tv');
  for(let i=0;i<100&&!f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='missing-tv');i++)await delay(2);
  assert.equal(f.invocations.length,1);
  assert.match(f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='missing-tv').result.error,/没有这个 OpenClaw 工具/);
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
 assert.equal(local,0);assert.equal(f.invocations.length,0);
 // (Told in the not-made shape; why stays in the audit.)
 const delivered=f.audit.find(e=>e.type==='tool.delivered');assert.equal(delivered.errorKind,'authorization-revoked');assert.equal(delivered.result.retry,'no');assert.equal(delivered.result.status,'not-made');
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
 assert(await until(()=>f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text==='写：有一阵子没人说话了，拜拜')),'the goodbye is written from why');
 assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'&&e.text.includes('先挂了')),'no fixed goodbye');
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

test('call 4132718f: while a lesson is being written V may say one short line, not answer the question itself',async t=>{
 let release;const gate=new Promise(resolve=>{release=resolve;});
 const lesson={available:true,prepare:async()=>{await gate;return {say:'电动车靠电池和电机跑。'};}};
 const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{lesson});t.after(()=>f.service.dispose());
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'给我讲解一下电动汽车和普通汽车的区别'});
 f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson',name:'explain_on_board',arguments:JSON.stringify({topic:'电动汽车和燃油车的区别'})}]});
 assert(await until(()=>f.audit.some(e=>e.type==='tool.call'&&e.name==='explain_on_board')));
 f.event({type:'response.output_audio.started',response_id:'ack',tts_type:'default'});
 modelSays(f,'ack','好，我从最实际的角度讲。');
 await delay(10);
 assert(!f.audit.some(e=>e.type==='speech.lesson-preempt-cut'),'a short line is let through');
 f.event({type:'response.output_audio.started',response_id:'own',tts_type:'default'});
 modelSays(f,'own','简单说最核心的：普通车靠烧汽油或者柴油，有发动机，要加油；','电动车靠电池供电，有电机，要充电。加油几分钟满，充电快则半小时慢则几小时；油车跑远了随便找加油站。');
 assert(await until(()=>f.audit.some(e=>e.type==='speech.lesson-preempt-cut')),'its own full answer is stopped before it is heard');
 release();
 assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.name==='explain_on_board')));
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
  else {assert(!speech[0].item.content[0].text.includes('屏幕'),'no fixed screen notice is spoken');assert(speech[0].item.content[0].text.includes('芦茨村'));}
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

// The same judge for every model; what a model does with echo is its echo trait (echo-guard.mjs). V's whole line heard
// back just after V stopped: SeedRealtime (echo.lines) answers it as the caller's, so it is echo and its answer is not
// played; SeedDuplex's turns over V hold no such line, so there the same words stay the caller's. Invented words.
for(const [model,options,expectEcho] of [['seedrealtime',{apiKeys:{seedrealtime:'test'},traitsFor:currentTraits},true],['seeduplex',{},false]])
test(`${model}: V's whole line heard back after V stopped is ${expectEcho?'echo, its answer not played':'the caller\'s'} (echo trait)`,async t=>{
 const f=await fixture(undefined,model,options);t.after(()=>f.service.dispose());
 const pcm=Buffer.alloc(8);pcm.writeFloatLE(.1,0);pcm.writeFloatLE(.2,4);
 const line='小船慢慢划到了对岸，岸边的灯塔亮了起来。';
 f.event({type:'response.output_text.delta',response_id:'story',delta:line});
 f.event({type:'response.output_text.done',response_id:'story',text:line});
 f.event({type:'response.output_audio.started',response_id:'story'});f.event({type:'response.output_audio.delta',response_id:'story',delta:pcm.toString('base64')});
 f.event({type:'response.done',response:{id:'story',status:'completed'}});
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
 f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
 f.event({type:'conversation.item.input_audio_transcription.started'});
 f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'小船慢慢划到了对岸，岸边的灯塔亮了起来'});
 f.event({type:'response.output_text.delta',response_id:'echo-answer',delta:'是呀。'});
 f.event({type:'response.output_audio.started',response_id:'echo-answer'});f.event({type:'response.output_audio.delta',response_id:'echo-answer',delta:pcm.toString('base64')});
 const sent=f.client.sent;
 assert.equal(sent.some(e=>e.type==='transcript'&&e.role==='user'),!expectEcho);
 assert.equal(f.audit.some(e=>e.type==='input.playback-echo'),expectEcho);
 assert.equal(f.audit.some(e=>e.type==='input.playback-echo-reply'&&e.responseId==='echo-answer'),expectEcho);
 assert.equal(sent.filter(e=>e.type==='audio').length,expectEcho?1:2);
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

test('a burst of the caller\'s audio after an uplink stall is caught up, not kept as a lasting delay',async t=>{
  const {bridge,sent}=seedBridge(t);
  const appended=()=>sent.filter(e=>e.type==='input_audio_buffer.append').length;
  const before=appended();
  // 800 ms of audio arrives at once (a stalled phone uplink flushing), then the caller goes on in real time.
  bridge.sendAudio(Buffer.alloc(640*40,1));
  const live=setInterval(()=>bridge.sendAudio(Buffer.alloc(640,1)),20);
  await delay(600);
  clearInterval(live);
  assert(bridge.microphone.length<=640*3,'the backlog is gone within the burst\'s own length');
  assert(appended()-before>=40+25,'every frame of the burst went upstream');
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

// 12/06 production (SeedRealtime): another version asked for right after a new picture went up was made from the older
// picture the model named, and without V's own look though the caller asked for V to change. For the models whose traits
// judge the request, the decision model is asked about both; every step is written for the private record of creations.
async function shelfCall(t,model,answers){
  const {createAssetShelf,SELF_IMAGE}=await import('../gpt-live-h5/board-assets.mjs');
  const {createVisualSubjectsJudge}=await import('./visual-subjects.mjs');
  const assets=createAssetShelf({standing:[SELF_IMAGE]});assets.share=async query=>query==='standing:v'?{url:'https://lent.test/v-avatar.jpg'}:null;
  const commands=[],judged=[];
  const visualSubjects=createVisualSubjectsJudge({evaluate:async(state,questions)=>{const [[name]]=Object.entries(questions);judged.push({name,state});return {answers:{[name]:{type:'noul',noul:answers[name]??0}}};}});
  const f=await fixture(undefined,model,{apiKeys:{seedrealtime:'test',seeduplex:'fixture-key',grok:'fixture-key'},ownerMedia:true,assets,visualSubjects,traitsFor:currentTraits,
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:`https://cdn.test/made-${commands.length}.png`},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  // Two pictures already made in the call: the newest, a2, is the one just put up.
  assets.add(id,{url:'https://cdn.test/a1.png',source:'made',describe:false});
  assets.add(id,{url:'https://cdn.test/a2.png',source:'made',describe:false});
  const said=(item,text)=>{f.event({type:'conversation.item.input_audio_transcription.started',item_id:item});f.event({type:'conversation.item.input_audio_transcription.completed',item_id:item,question_id:item,transcript:text});};
  const ask=(callId,args)=>['seedrealtime','seeduplex'].includes(model)
    ?f.event({type:'response.function_call_arguments.done',items:[{call_id:callId,name:'create_visual',arguments:JSON.stringify(args)}]})
    :f.call('create_visual',args,callId);
  const delivered=callId=>until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===callId));
  return {f,id,assets,commands,judged,said,ask,delivered,steps:callId=>f.audit.filter(e=>e.type?.startsWith('creation.')&&e.callId===callId)};
}

test('SeedRealtime works from the picture just put up and puts V\'s own look in when the judge reads the caller so',async t=>{
  const c=await shelfCall(t,'seedrealtime',{selfReference:0.92,latestBase:0.88,withCamera:0.05});
  c.said('u1','再来一版，把你自己换成一只小狐狸，其他人别动');
  c.ask('fox',{kind:'image',prompt:'把 V 换成小狐狸，其他人不变',images:['a1']});
  assert(await c.delivered('fox'));
  assert.equal(c.commands.length,1);
  assert.match(c.commands[0],/--image 'https:\/\/cdn\.test\/a2\.png' --ref 'https:\/\/lent\.test\/v-avatar\.jpg'/u);
  assert.doesNotMatch(c.commands[0],/a1\.png/u);
  assert.deepEqual(c.judged.map(j=>j.name).sort(),['latestBase','selfReference']);
  assert.deepEqual(c.judged[0].state.screen,{named:{id:'a1',what:''},latest:{id:'a2',what:''}});
  assert.equal(c.judged[0].state.request,'再来一版，把你自己换成一只小狐狸，其他人别动');
  const status=c.f.audit.find(e=>e.stage==='visual-subjects');
  assert.equal(status.rebased,true);assert.deepEqual(status.added,['v']);assert.equal(status.latestBase,0.88);
  // The private record: as the model asked, what was filled in, what was submitted and what came of it.
  const steps=c.steps('fox');
  assert.deepEqual(steps.map(e=>e.type),['creation.asked','creation.filled','creation.submitted','creation.made']);
  assert.deepEqual(steps[0].args.images,['a1']);assert.equal(steps[0].tool,'create_visual');assert.equal(steps[0].model,'seedrealtime');
  const fill=steps[1].fills.find(x=>x.step==='visual-subjects');
  assert.deepEqual(fill.base,{from:'a1',to:'a2'});assert.deepEqual(fill.added,['v']);assert.deepEqual(steps[1].images,['a2','v']);
  assert.equal(steps[2].command,c.commands[0]);
  assert.deepEqual(steps[2].references,[{flag:'image',value:'https://cdn.test/a2.png'},{flag:'ref',value:'https://lent.test/v-avatar.jpg'}]);
  assert.equal(steps[2].asset,'a3');assert.equal(steps[2].from,'a2');assert.deepEqual(steps[2].refs,['a2','v']);
  assert.deepEqual([steps[3].ok,steps[3].asset,steps[3].url],[true,'a3','https://cdn.test/made-1.png']);
  // The caller does mean the older one: it stays, and V is not added where the judge reads no change to V.
  const d=await shelfCall(t,'seedrealtime',{selfReference:0.1,latestBase:0.15});
  d.said('u1','第一张那个，换成晚上');
  d.ask('night',{kind:'image',prompt:'改成夜景',images:['a1']});
  assert(await d.delivered('night'));
  assert.match(d.commands[0],/--image 'https:\/\/cdn\.test\/a1\.png' '/u);
  assert.doesNotMatch(d.commands[0],/v-avatar|a2\.png/u);
  assert.equal(d.steps('night')[1].fills.find(x=>x.step==='visual-subjects').base,undefined);
});

test('SeedRealtime naming no picture makes another version of the newest one when the judge reads the caller so',async t=>{
  // (Synthetic call of 12/06 on the Candidate: the model named nothing, V's own look was filled in, and the picture was
  // made from V's look alone instead of from the group photo just put up.)
  const c=await shelfCall(t,'seedrealtime',{fromLatest:0.9,withV:0.9,selfReference:0.9});
  c.said('u1','再来一版，你自己的形象变成一只小狐狸，我们几个都别动');
  c.ask('again',{kind:'image',prompt:'V 变成小狐狸，其他人不变'});
  assert(await c.delivered('again'));
  assert.match(c.commands[0],/--image 'https:\/\/cdn\.test\/a2\.png' --ref 'https:\/\/lent\.test\/v-avatar\.jpg'/u);
  const asked=c.judged.map(j=>j.name);
  assert(asked.includes('fromLatest')&&!asked.includes('latestBase'),asked.join());
  assert.deepEqual(c.judged.find(j=>j.name==='fromLatest').state.screen,{latest:{id:'a2',what:''}});
  const fills=c.steps('again').find(e=>e.type==='creation.filled').fills;
  assert.deepEqual(fills.map(x=>x.step),['reference-filled','visual-subjects']);
  assert.deepEqual(fills[1].base,{from:null,to:'a2'});
  // A new picture that has nothing to do with the screen: made as asked.
  const d=await shelfCall(t,'seedrealtime',{fromLatest:0.05,withV:0.05});
  d.said('u1','画一只在海边跑的小狗');
  d.ask('dog',{kind:'image',prompt:'海边奔跑的小狗',images:[]});
  assert(await d.delivered('dog'));
  assert.doesNotMatch(d.commands[0],/a2\.png|v-avatar/u);
});

test('SeedRealtime judges a picture on the words the caller is still saying when the call comes, not the line before',async t=>{
  const c=await shelfCall(t,'seedrealtime',{withV:0.9,withCamera:0});
  c.said('u1','今天天气不错');
  await delay(20);
  // The caller's next turn has begun; the model asks for the picture before it is recognised.
  c.f.event({type:'conversation.item.input_audio_transcription.started',item_id:'u2'});
  c.ask('together',{kind:'image',prompt:'大家站在一起',images:[]});
  await delay(150);
  assert.equal(c.judged.length,0,'waits for the words');
  c.f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'u2',question_id:'u2',transcript:'我们一起拍张合影吧，你也进来'});
  assert(await c.delivered('together'));
  assert.equal(c.judged[0].state.request,'我们一起拍张合影吧，你也进来');
  assert.match(c.commands[0],/--image 'https:\/\/lent\.test\/v-avatar\.jpg'/u);
  const waited=c.steps('together')[1].fills.find(x=>x.step==='caller-words');
  assert(waited.waitedMs>=100,`waited ${waited.waitedMs} ms`);
  // With no turn open nothing is waited for.
  c.said('u3','再做一张小狗的');
  c.ask('dog',{kind:'image',prompt:'一只小狗',images:[]});
  assert(await c.delivered('dog'));
  assert(!c.steps('dog').find(e=>e.type==='creation.filled')?.fills.some(x=>x.step==='caller-words'));
});

test('Grok, retired, submits the picture the model named, with no judge and no wait',async t=>{
  const c=await shelfCall(t,'grok',{selfReference:1,latestBase:1,withV:1,withCamera:1});
  c.f.event({type:'conversation.item.input_audio_transcription.started',item_id:'u2'});
  c.ask('fox',{kind:'image',prompt:'把 V 换成小狐狸',images:['a1']});
  assert(await c.delivered('fox'));
  assert.equal(c.judged.length,0);
  assert.match(c.commands[0],/--image 'https:\/\/cdn\.test\/a1\.png' '/u);
  assert.doesNotMatch(c.commands[0],/v-avatar|a2\.png/u);
  // Recorded all the same (for the private record only).
  assert.deepEqual(c.steps('fox').map(e=>e.type),['creation.asked','creation.submitted','creation.made']);
});

// docs/UPDATE-GUIDE.md §10 (Tianyi, 12/06): a product feature reaches every model in use. SeedDuplex, on its own wire, has
// no camera: only V's own look and which picture it is made from are weighed, and the camera is never asked about.
test('SeedDuplex works from the picture just put up, with V\'s own look, and is never asked about a camera it does not have',async t=>{
  const c=await shelfCall(t,'seeduplex',{selfReference:0.92,latestBase:0.88,withCamera:1});
  c.said('u1','再来一版，把你自己换成一只小狐狸，其他人别动');
  c.ask('fox',{kind:'image',prompt:'把 V 换成小狐狸，其他人不变',images:['a1']});
  assert(await c.delivered('fox'));
  assert.match(c.commands[0],/--image 'https:\/\/cdn\.test\/a2\.png' --ref 'https:\/\/lent\.test\/v-avatar\.jpg'/u);
  assert.deepEqual(c.judged.map(j=>j.name).sort(),['latestBase','selfReference']);
  assert(c.judged.every(j=>j.state.cameraOn===false));
  const steps=c.steps('fox');
  assert.deepEqual(steps.map(e=>e.type),['creation.asked','creation.filled','creation.submitted','creation.made']);
  assert.equal(steps[0].model,'seeduplex');
  assert.deepEqual(steps[1].fills.find(x=>x.step==='visual-subjects').base,{from:'a1',to:'a2'});
  // A picture of V asked for with nothing named: V goes in, the camera is not asked about.
  const d=await shelfCall(t,'seeduplex',{withV:0.9,withCamera:1,fromLatest:0.1});
  d.said('u1','画一张你和一只小猫的合照');
  d.ask('cat',{kind:'image',prompt:'V 和一只小猫',images:[]});
  assert(await d.delivered('cat'));
  assert(!d.judged.some(j=>j.name==='withCamera'));
  assert.match(d.commands[0],/--image 'https:\/\/lent\.test\/v-avatar\.jpg'/u);
  assert.doesNotMatch(d.commands[0],/a2\.png/u);
});

// GPT Live 1.1 has no create_visual: it delegates a sentence and its router writes the `makaron edit` (gpt-live-router.mjs).
// On its own wire (a delegation from the ChatGPT login, routed), the router's command is weighed like create_visual's images.
function gptLiveMedia(){
  const signal=()=>({listeners:[],subscribe(fn){this.listeners.push(fn);},emit(v){for(const fn of this.listeners)fn(v);}});
  class RTCPeerConnection{constructor(){this.onTrack=signal();this.connectionStateChange=signal();this.track={kind:'audio',onReceiveRtp:signal()};}
    addTransceiver(){return {sender:{sendRtp:async()=>{}},receiver:{track:this.track}};}
    async createOffer(){return {type:'offer',sdp:'v=0\r\noffer'};}async setLocalDescription(d){this.localDescription=d;}async setRemoteDescription(){}async close(){}}
  class OpusScript{static Application={VOIP:1};encode(){return Buffer.from([1,2]);}decode(){return Buffer.alloc(3840);}delete(){}}
  return {werift:{RTCPeerConnection,useOPUS:o=>o,RtpHeader:class{constructor(o){Object.assign(this,o);}},RtpPacket:class{constructor(h,p){this.header=h;this.payload=p;}}},OpusScript};
}
async function gptLiveShelfCall(t,answers,routed,extra={}){
  const {createAssetShelf,SELF_IMAGE}=await import('../gpt-live-h5/board-assets.mjs');
  const {createVisualSubjectsJudge}=await import('./visual-subjects.mjs');
  const assets=createAssetShelf({standing:[SELF_IMAGE]});assets.share=async query=>query==='standing:v'?{url:'https://lent.test/v-avatar.jpg'}:null;
  const commands=[],judged=[];let peers=null;
  const visualSubjects=createVisualSubjectsJudge({evaluate:async(state,questions)=>{const [[name]]=Object.entries(questions);judged.push({name,state});return {answers:{[name]:{type:'noul',noul:answers[name]??0}}};}});
  const gptLive={resolveAuth:async()=>({token:'tok',accountId:'acct'}),loadMedia:async()=>gptLiveMedia(),voice:'sol',
    // The ChatGPT login answers the offer; the call's socket then reports the session started.
    fetchImpl:async()=>{const opened=setInterval(()=>{const ws=peers?.find(p=>/\/v1\/live\//u.test(p.url));if(ws){clearInterval(opened);ws.emit('message',Buffer.from(JSON.stringify({type:'session.started',session:{id:'rtc_x',status:'active'}})),false);}},2);
      return {ok:true,status:201,headers:new Headers({location:'/v1/realtime/calls/rtc_u23_Em7Mvp3oMOyinaFyEylD7nKHGz6ZmT38'}),text:async()=>'v=0\r\nanswer'};},
    // The routing model: the command it writes is the test's.
    complete:async({tools})=>tools.some(tool=>tool.name==='exec')?{name:'exec',args:{command:routed}}:null};
  const f=await fixture(undefined,'gpt-live-11',{ownerMedia:true,assets,visualSubjects,traitsFor:currentTraits,gptLive,beforeAttach:context=>{peers=context.peers;},...extra,
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:`https://cdn.test/made-${commands.length}.png`},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  assets.add(id,{url:'https://cdn.test/a1.png',source:'made',describe:false});
  assets.add(id,{url:'https://cdn.test/a2.png',source:'made',describe:false});
  const ws=()=>peers.find(p=>/\/v1\/live\//u.test(p.url)),send=v=>ws().emit('message',Buffer.from(JSON.stringify(v)),false);
  const delegate=(n,text)=>{const itemId='item_'+String(n).padStart(24,'A');
    send({type:'turn.done',turn:{id:'turn_'+n,role:'user',transcript:text}});
    send({type:'delegation.created',item:{id:itemId,type:'delegation',target:'client',content:[{type:'input_text',text}]},offset_ms:5000});return itemId;};
  return {f,commands,judged,delegate,steps:callId=>f.audit.filter(e=>e.type?.startsWith('creation.')&&e.callId===callId),delivered:callId=>until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===callId))};
}

test('GPT Live 1.1: the edit its router writes is made from the picture just put up, with V\'s own look, and recorded',async t=>{
  const c=await gptLiveShelfCall(t,{selfReference:0.92,latestBase:0.88},"makaron edit --image-model gpt-image-2.6-flare --image a1 '把 V 换成小狐狸，其他人不变'");
  const callId=c.delegate(1,'再来一版，把你自己换成一只小狐狸，其他人别动');
  assert(await c.delivered(callId));
  assert.equal(c.commands.length,1);
  assert.match(c.commands[0],/--image 'https:\/\/cdn\.test\/a2\.png' --ref 'https:\/\/lent\.test\/v-avatar\.jpg'/u);
  assert.doesNotMatch(c.commands[0],/a1\.png/u);
  assert.deepEqual(c.judged.map(j=>j.name).sort(),['latestBase','selfReference']);
  assert.equal(c.judged[0].state.request,'再来一版，把你自己换成一只小狐狸，其他人别动');
  assert.equal(c.judged[0].state.prompt,'把 V 换成小狐狸，其他人不变');
  const steps=c.steps(callId);
  assert.deepEqual(steps.map(e=>e.type),['creation.asked','creation.filled','creation.submitted','creation.made']);
  assert.equal(steps[0].tool,'exec');assert.equal(steps[0].model,'gpt-live-11');assert.match(steps[0].args.command,/--image a1 /u);
  assert.deepEqual(steps[1].images,['a2','v']);
  assert.deepEqual(steps[2].references,[{flag:'image',value:'https://cdn.test/a2.png'},{flag:'ref',value:'https://lent.test/v-avatar.jpg'}]);
  assert.deepEqual([steps[3].ok,steps[3].url],[true,'https://cdn.test/made-1.png']);
});

test('GPT Live 1.1: an edit the judge reads as the older picture, without V, is submitted exactly as the router wrote it',async t=>{
  const routed="makaron edit --image-model gpt-image-2.6-flare --aspect 4:3 --image a1 '改成夜景'";
  const c=await gptLiveShelfCall(t,{selfReference:0.1,latestBase:0.1},routed);
  const callId=c.delegate(1,'第一张那个，换成晚上');
  assert(await c.delivered(callId));
  assert.match(c.commands[0],/--image 'https:\/\/cdn\.test\/a1\.png'/u);
  assert.doesNotMatch(c.commands[0],/v-avatar|a2\.png/u);
  assert.match(c.commands[0],/--aspect 4:3/u);
  const filled=c.steps(callId).find(e=>e.type==='creation.filled');
  assert.deepEqual(filled.images,['a1']);assert.equal(filled.fills[0].base,undefined);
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
test('the owner iPhone task is offered only on the owner personal call, handed over at once, its stages given to the writer as facts, and told when the phone answers',async t=>{
 const runs=[];let answer,stageNow;const answered=new Promise(r=>{answer=r;});
 const iphone={run:async(args,{invoke,signal,onStage}={})=>{runs.push({args,signal,handOff:await invoke({task:args.task})});stageNow=onStage;onStage('手机：已交给手机上的 Poki');await answered;return {status:'done',result:'示例音乐在放示例歌',ms:9000};}};
 const declared=f=>f.upstream.sent.find(e=>e.type==='session.update').session.tools.map(t=>t.name);
 const kit=waitKit({say:()=>''});
 const phoneTool=async()=>({ok:true,output:{details:{structuredContent:{status:'working',taskId:'t-fixture',state:'working',approvalWaiting:false,approvalId:null,steps:0,ms:5,text:''}}}});
 const owner=await fixture(phoneTool,'grok',{iphone,ownerMedia:true,...kit,lookupRecovery:{...QUIET_WAIT,waitStageGapMs:0}});t.after(()=>owner.service.dispose());
 assert.deepEqual(declared(owner).filter(name=>name.startsWith('iphone_')),['iphone_task']);
 const other=await fixture(undefined,'grok',{iphone});t.after(()=>other.service.dispose());
 assert(!declared(other).some(name=>name.startsWith('iphone_')),'a call that is not the owner personal call gets no phone tools');
 owner.call('iphone_task',{task:'在示例音乐里放示例歌'},'phone-1');
 for(let i=0;i<100&&!owner.upstream.sent.some(x=>x.item?.call_id==='phone-1');i++)await delay(2);
 const ack=owner.upstream.sent.find(x=>x.item?.type==='function_call_output'&&x.item.call_id==='phone-1');
 assert.match(ack.item.output,/working/u,'the voice model is answered at once: handed over, not done');
 assert(await until(()=>owner.client.sent.some(e=>e.type==='tool.progress'&&e.callId==='phone-1'&&e.stage==='手机：已交给手机上的 Poki')));
 // Handing over is a new stage: the writer is asked once.
 assert(await until(()=>kit.writes.length===1));assert.equal(kit.writes[0].facts.asked,'the work reported a new stage');
 // A step within the stage is shown and kept as a fact, but asks nobody: no talking at every step.
 const asked=kit.writes.length;
 stageNow('手机：已交给手机上的 Poki',{detail:'已做 2 步'});
 assert(owner.client.sent.some(e=>e.type==='tool.progress'&&e.stage==='手机：已交给手机上的 Poki（已做 2 步）'));
 await delay(300);assert.equal(kit.writes.length,asked,'a step is not a new stage');
 assert.deepEqual(runs.map(r=>r.args),[{task:'在示例音乐里放示例歌'}]);
 assert(runs[0].signal instanceof AbortSignal);
 // The task goes to V's iphone_ask_poki through this call's own Gateway, agent and session, as Voice (holder voice); no backend model in between.
 assert.deepEqual(owner.invocations.map(a=>[a.name,a.sessionKey,a.agentId,a.args]),[['iphone_ask_poki','agent:makaron:explicit:personal-fixture','makaron',{task:'在示例音乐里放示例歌',holder:'voice',details:true}]]);
 assert.equal(runs[0].handOff.taskId,'t-fixture');
 // Poki waits for the owner's approval on the phone: a new stage, which the writer gets as a fact (what it says, if
 // anything, is its own); no fixed line is said.
 const approval='手机：有一步在等你在手机上确认，确认前 Poki 不会继续';
 stageNow(approval,{detail:'已做 3 步'});
 assert(owner.client.sent.some(e=>e.type==='tool.progress'&&e.callId==='phone-1'&&e.stage===`${approval}（已做 3 步）`));
 assert(await until(()=>kit.writes.some(w=>w.facts.waitingFor?.[0]?.stage===approval)),'the writer is asked with the stage');
 assert.equal(kit.writes.at(-1).facts.waitingFor[0].tool,'iphone_task');
 assert.equal(kit.writes.at(-1).facts.waitingFor[0].progress,'已做 3 步','the step count goes with it as a fact');
 assert(!JSON.stringify(owner.upstream.sent).includes('确认前 Poki'),'the stage is a fact, never read out as it is');
 answer();
 for(let i=0;i<100&&!owner.client.sent.some(e=>e.type==='tool.result'&&e.callId==='phone-1');i++)await delay(2);
 assert(owner.client.sent.some(e=>e.type==='tool.result'&&e.callId==='phone-1'&&!e.failed));
 const logged=JSON.stringify(owner.audit.filter(e=>e.callId==='phone-1'));
 assert(!/示例歌|确认前/u.test(logged),'neither the task, its stages nor the phone answer is in the audit log');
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

test('GPT Live is told of the phone and its router gets the phone rule only when the call has the phone',async()=>{
 const {routerNotes}=await import('./session.mjs');
 const {gptLiveDelegationPolicy}=await import('./gpt-live-provider.mjs');
 assert.match(routerNotes({phone:true}),/iphone_task/u);
 assert.doesNotMatch(routerNotes({}),/iphone_/u);
 assert.match(gptLiveDelegationPolicy(new Set(['iphone_task','delegate_to_v'])),/- 手机：把一件要在用户本人 iPhone 上做的事/u);
 assert.doesNotMatch(gptLiveDelegationPolicy(new Set(['delegate_to_v'])),/手机：/u);
});

// 12/06 17:57 (Candidate, SeedRealtime on SeedDuplex's adapter): the Gateway stalled for 49 s, and two group photos each
// waited 20 s for its tools.catalog before failing. A Gateway double here: the call's own catalog is read at once, then
// every later question waits until the test answers it. SeedDuplex (production) shares this path.
function stallingGateway(){
  const questions=[];let opened=false;
  const tools=ids=>({groups:[{tools:ids.map(id=>({id}))}]});
  return {questions,
    answer(ids){questions.shift().resolve(tools(ids));},
    fail(code='TIMEOUT'){questions.shift().reject(Object.assign(Error('Gateway request tools.catalog '+code),{code}));},
    request:async method=>{
      if(method!=='tools.catalog')return {ok:true};
      if(!opened){opened=true;return tools(['memory_search','web_search','exec','process']);}
      return new Promise((resolve,reject)=>questions.push({resolve,reject}));
    }};
}
// Every model with function tools takes this path (GPT Live 1.1's router calls the same tools: gpt-live-provider.test.mjs).
const stallModels=[['seeduplex',{}],['seedrealtime',{apiKeys:{seedrealtime:'sr-key'},traitsFor:currentTraits}],['gemini-4-live',{apiKeys:{geminiLive:'g-key'}}]];
// The caller's words and the model's tool call, each on its model's own wire.
const wireOf=model=>model==='gemini-4-live'?{
  says:(f,text)=>f.event({serverContent:{inputTranscription:{text,finished:true}}}),
  calls:(f,id,name,args)=>f.event({toolCall:{functionCalls:[{id,name,args}]}}),
}:{
  says:(f,text)=>f.event({type:'conversation.item.input_audio_transcription.completed',transcript:text}),
  calls:(f,id,name,args)=>f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]}),
};

for(const [model,extra] of stallModels)test(`${model}: with the Gateway not answering, a creation goes ahead on the call's recent confirmation instead of waiting 20 s`,async t=>{
  const gateway=stallingGateway(),commands=[],wire=wireOf(model);
  const f=await fixture(undefined,model,{...extra,gateway,mediaAuthorization:{graceMs:80},
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:'https://cdn.test/made.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const startedAt=Date.now();
  wire.says(f,'画一只纸船');
  wire.calls(f,'stalled','exec',{command:"makaron edit --image-model gpt-image-2.6-flare '纸船'"});
  assert(await until(()=>commands.length===1,2000),'made while the Gateway is silent');
  assert(Date.now()-startedAt<1500);
  assert.equal(gateway.questions.length,1,'the Gateway was asked once, and the question stays open');
  assert.equal(f.audit.find(e=>e.type==='media.authorization').outcome,'provisional');
  gateway.answer(['exec','process']);await delay(20);
  // A second creation once the Gateway answers again: no grace, a plain grant.
  wire.says(f,'再画一只');
  wire.calls(f,'answered','exec',{command:"makaron edit --image-model gpt-image-2.6-flare '纸船二'"});
  assert(await until(()=>gateway.questions.length===1));
  gateway.answer(['exec','process']);
  assert(await until(()=>commands.length===2));
  assert.deepEqual(f.audit.filter(e=>e.type==='media.authorization').map(e=>e.outcome),['provisional','granted']);
});

for(const [model,extra] of stallModels)test(`${model}: the Gateway's no still stops creations, a running one included, and V is told it in one shape`,async t=>{
  const gateway=stallingGateway(),commands=[],wire=wireOf(model);let aborted=null;
  const f=await fixture(undefined,model,{...extra,gateway,mediaAuthorization:{graceMs:80,waitMs:200},
    mediaCli:{forCall:async()=>({execute:async(command,signal)=>{commands.push(command);await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));aborted=signal.reason;throw signal.reason;}})}});
  t.after(()=>f.service.dispose());
  wire.says(f,'画一只纸船');
  wire.calls(f,'running','exec',{command:"makaron edit --image-model gpt-image-2.6-flare '纸船'"});
  assert(await until(()=>commands.length===1));
  // The open question is answered: exec and process are gone. The creation that went ahead on the earlier answer stops.
  gateway.answer(['memory_search']);
  assert(await until(()=>aborted!==null));
  assert.equal(aborted.kind,'authorization-revoked');
  // Asked again, the Gateway is silent: its last answer was no, so nothing goes ahead.
  wire.says(f,'再画一只');
  wire.calls(f,'after','exec',{command:"makaron edit --image-model gpt-image-2.6-flare '纸船二'"});
  const delivered=()=>f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='after');
  assert(await until(delivered));
  assert.equal(commands.length,1,'nothing more made');
  assert.equal(delivered().errorKind,'authorization-revoked');
  assert.equal(delivered().result.retry,'no');
  assert.doesNotMatch(JSON.stringify(delivered().result),/提交|扣费|核验|权限|Gateway|catalog/u,'no machinery for V to repeat');
});

for(const [model,extra] of stallModels)test(`${model}: a Gateway that does not answer and has not confirmed lately: the creation fails within the wait as "try again", and the audit says why`,async t=>{
  const gateway=stallingGateway(),commands=[],wire=wireOf(model);
  const f=await fixture(undefined,model,{...extra,gateway,mediaAuthorization:{graceMs:20,waitMs:120,freshMs:0},
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:'https://cdn.test/made.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  await delay(5);
  const startedAt=Date.now();
  wire.says(f,'画一只纸船');
  wire.calls(f,'silent','exec',{command:"makaron edit --image-model gpt-image-2.6-flare '纸船'"});
  const delivered=()=>f.audit.find(e=>e.type==='tool.delivered'&&e.callId==='silent');
  assert(await until(delivered));
  assert(Date.now()-startedAt<1000,'not 20 s');
  assert.equal(commands.length,0);
  assert.equal(delivered().errorKind,'authorization-unanswered');
  assert.equal(delivered().result.retry,'again');assert.equal(delivered().result.status,'not-made');
  assert.doesNotMatch(JSON.stringify(delivered().result),/提交|扣费|核验|权限|Gateway|catalog/u);
  // On the model's own wire (Gemini: its setup, then a toolResponse).
  if(model==='gemini-4-live')assert(f.upstream.sent.some(e=>e.setup)&&f.upstream.sent.some(e=>e.toolResponse?.functionResponses?.some(r=>r.id==='silent'&&r.response?.status==='not-made')));
  else assert(JSON.stringify(f.upstream.sent).includes('not-made'));
});

// 12/06 (made-up words here): a request, then an addition said while V answered; the addition was refused twice. The
// model's create_visual for the addition came 0.3 s before the addition's words were recognised.
test('with 主动说话 on, a creation for words the caller is still saying is not refused as "no new request"',async t=>{
  const commands=[];
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'sr-key'},ownerMedia:true,traitsFor:currentTraits,
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:false,media:{kind:'image',url:`https://cdn.test/made-${commands.length}.png`},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  const up=()=>f.peers.at(-1),event=v=>up().emit('message',Buffer.from(JSON.stringify(v)),false);
  const delivered=callId=>f.audit.find(e=>e.type==='tool.delivered'&&e.callId===callId);
  const refused=callId=>f.audit.find(e=>e.type==='tool.refused'&&e.callId===callId);
  const create=callId=>event({type:'response.function_call_arguments.done',items:[{call_id:callId,name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'V 和三只纸船排成一排'})}]});
  const loud=Buffer.alloc(960);for(let i=0;i<480;i++)loud.writeInt16LE(i%2?6000:-6000,i*2);
  const voiced=async()=>{const before=up().sent.length;for(let i=0;i<300&&up().sent.slice(before).filter(e=>e.type==='input_audio_buffer.append').length<10;i++){f.client.emit('message',loud,true);await delay(20);}};
  assert.equal(await f.service.setProactive(id,true),true);
  // The caller asks: made.
  event({type:'conversation.item.input_audio_transcription.started',item_id:'u1'});await voiced();
  event({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',transcript:'你也站到纸船旁边'});
  create('first');
  assert(await until(()=>delivered('first')));
  assert.equal(commands.length,1);
  // The caller goes on ("…in the middle") and the model asks again before those words are recognised.
  event({type:'conversation.item.input_audio_transcription.started',item_id:'u2'});await voiced();
  create('addition');
  await delay(150);
  assert(!refused('addition'),'not refused while the caller\'s words are still being recognised');
  event({type:'conversation.item.input_audio_transcription.completed',item_id:'u2',transcript:'站在蓝船和绿船之间'});
  assert(await until(()=>delivered('addition')));
  assert.equal(commands.length,2);
  // The same again, with nothing new from the caller: refused, and V is not handed anything to say about it.
  create('again');
  assert(await until(()=>refused('again')));
  assert.equal(commands.length,2);
  const told=up().sent.find(e=>e.type==='conversation.item.create'&&JSON.stringify(e).includes('again'))??up().sent.filter(e=>JSON.stringify(e).includes('already-requested')).at(-1);
  assert(told,'the refusal reaches the model');
  assert.doesNotMatch(JSON.stringify(told),/提交|扣费|没有提出/u);
  // A turn the provider opened that turns out to be no words at all: refused after the wait, not held.
  event({type:'conversation.item.input_audio_transcription.started',item_id:'u3'});
  create('nothing-said');
  event({type:'conversation.item.input_audio_transcription.failed',item_id:'u3'});
  assert(await until(()=>refused('nothing-said')));
  assert.equal(commands.length,2);
});

test('with 主动说话 on, a creation that made nothing leaves the caller\'s request for one more try',async t=>{
  const commands=[];let fail=true;
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'sr-key'},ownerMedia:true,traitsFor:currentTraits,
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);if(fail){fail=false;throw Object.assign(Error('generator down'),{submission:'not-submitted'});}return {isError:false,media:{kind:'image',url:'https://cdn.test/made.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const id=f.reservation.voiceSessionId;
  const up=()=>f.peers.at(-1),event=v=>up().emit('message',Buffer.from(JSON.stringify(v)),false);
  const delivered=callId=>f.audit.find(e=>e.type==='tool.delivered'&&e.callId===callId);
  const create=callId=>event({type:'response.function_call_arguments.done',items:[{call_id:callId,name:'create_visual',arguments:JSON.stringify({kind:'image',prompt:'纸船'})}]});
  assert.equal(await f.service.setProactive(id,true),true);
  const loud=Buffer.alloc(960);for(let i=0;i<480;i++)loud.writeInt16LE(i%2?6000:-6000,i*2);
  event({type:'conversation.item.input_audio_transcription.started',item_id:'u1'});
  for(let i=0;i<20;i++){f.client.emit('message',loud,true);await delay(20);}
  event({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',transcript:'画一只纸船'});
  create('failed');
  assert(await until(()=>delivered('failed')));
  assert.equal(delivered('failed').errorKind,'execution-failed');
  create('retry');
  assert(await until(()=>delivered('retry')));
  assert.equal(commands.length,2);
  // Only once: a third call for the same words is refused.
  create('third');
  assert(await until(()=>f.audit.some(e=>e.type==='tool.refused'&&e.callId==='third')));
});

// The end of the caller's sentence began a second before V's next reply (which repeated it) reached the phone, and was
// taken for its echo (12/06; made-up words here).
for(const [name,beforeReply,expectEcho] of [
  ['words begun before V\'s reply reached the phone are not its echo',true,false],
  ['words begun after it, made of it, still are',false,true],
])test(name,async t=>{
  const f=await fixture(undefined,'seeduplex');t.after(()=>f.service.dispose());
  const pcm=Buffer.alloc(8);pcm.writeFloatLE(.1,0);pcm.writeFloatLE(.2,4);
  const reply=(id,text)=>{f.event({type:'response.output_text.delta',response_id:id,delta:text});f.event({type:'response.output_text.done',response_id:id,text});
    f.event({type:'response.output_audio.started',response_id:id});f.event({type:'response.output_audio.delta',response_id:id,delta:pcm.toString('base64')});};
  reply('first','好，我先站到纸船旁边。');
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:true})),false);
  if(beforeReply){f.event({type:'conversation.item.input_audio_transcription.started'});await delay(5);}
  reply('second','明白，我站到蓝船和绿船之间。');
  if(!beforeReply){await delay(5);f.event({type:'conversation.item.input_audio_transcription.started'});}
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'绿船之间'});
  const row=f.audit.find(e=>e.type==='transcript'&&e.role==='user');
  assert.equal(row.playbackEcho===true,expectEcho);
});

// 12/06 Candidate (made-up words, catalog double): the creation call came 0.2 s before the caller's words were
// recognised. It was answered as not made and V said so; the unkept-promise check, finding no creation in the turn
// those words opened, then spoke its fixed nudge for a creation that had been asked for and answered.
test('a creation started while the caller is still being recognised counts for that turn: no unkept-promise nudge',async t=>{
  const commands=[];
  const f=await fixture(undefined,'seedrealtime',{apiKeys:{seedrealtime:'sr-key'},ownerMedia:true,traitsFor:currentTraits,
    mediaPromise:async()=>({promised:true,probability:0.9,ms:1}),
    mediaCli:{forCall:async()=>({execute:async command=>{commands.push(command);return {isError:true,content:[{type:'text',text:'generator down'}],details:{status:'failed',submission:'not-submitted',code:'executor_unavailable',exitCode:1}};}})}});
  t.after(()=>f.service.dispose());
  const nudged=()=>f.audit.filter(e=>e.type==='media.unfulfilled-promise-recovery').length;
  const say=(id,text)=>{f.event({type:'response.output_text.delta',response_id:id,delta:text});f.event({type:'response.output_text.done',response_id:id,text});f.event({type:'response.done',response:{id,status:'completed'}});};
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'u1'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'early',name:'exec',arguments:JSON.stringify({command:"makaron edit --image-model gpt-image-2.6-flare '纸船合影'"})}]});
  await delay(30);
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'u1',transcript:'跟纸船拍张合影'});
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId==='early')));
  assert.equal(commands.length,1);
  say('r1','好，我来做这张合影。这次没做成，等下再试试。');
  await delay(1800);
  assert.equal(nudged(),0,'the turn\'s creation was asked for and answered');
  // The check itself still works: a promise with no creation in its turn is nudged.
  f.event({type:'conversation.item.input_audio_transcription.started',item_id:'u2'});
  f.event({type:'conversation.item.input_audio_transcription.completed',item_id:'u2',transcript:'再拍一张'});
  say('r2','好，我来做这张合影。');
  assert(await until(()=>nudged()===1,4000));
});

// The private record of creations (creation-archive.mjs) and #352's not-made results: one outcome row per creation,
// carrying the same category tool.delivered carries, whether it ran, failed, threw or never started.
test('each creation has one outcome row in the private record, with the category its delivery carries',async t=>{
  let mode='made';const catalog=['exec','process'];
  const f=await fixture(async()=>{throw Error('must not call Gateway tool');},'grok',{catalog,mediaCli:{forCall:async()=>({execute:async()=>{
    if(mode==='throws')throw Object.assign(Error('generator down'),{submission:'not-submitted'});
    if(mode==='error')return {isError:true,why:'refused by generator',content:[{type:'text',text:'failed'}],details:{status:'failed'}};
    return {isError:false,media:{kind:'image',url:'https://cdn.test/made.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}};}})}});
  t.after(()=>f.service.dispose());
  const run=async(callId,next)=>{mode=next;f.call('exec',{command:"makaron edit --image-model gpt-image-2.6-flare '纸船'"},callId);
    await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.callId===callId));await delay(10);
    return {made:f.audit.filter(e=>e.type==='creation.made'&&e.callId===callId),delivered:f.audit.find(e=>e.type==='tool.delivered'&&e.callId===callId)};};
  let {made,delivered}=await run('ok','made');
  assert.equal(made.length,1);assert.equal(made[0].ok,true);assert.equal(made[0].url,'https://cdn.test/made.png');assert.equal(made[0].errorKind,undefined);
  ({made,delivered}=await run('error','error'));
  assert.equal(made.length,1);assert.equal(made[0].ok,false);assert.equal(made[0].errorKind,'execution-failed');assert.equal(made[0].why,'refused by generator');
  ({made,delivered}=await run('throws','throws'));
  assert.equal(made.length,1,'a thrown execution is recorded once, at delivery');assert.equal(made[0].ok,false);assert.equal(made[0].errorKind,delivered.errorKind);
  catalog.splice(0);
  ({made,delivered}=await run('revoked','made'));
  assert.equal(delivered.errorKind,'authorization-revoked');
  assert.equal(made.length,1,'never started, still one row');
  assert.deepEqual([made[0].ok,made[0].errorKind,made[0].notMade],[false,'authorization-revoked','not-made']);
  // Every creation asked for has its outcome, and nothing else is recorded as one.
  assert.deepEqual(f.audit.filter(e=>e.type==='creation.asked').map(e=>e.callId),['ok','error','throws','revoked']);
  assert.deepEqual(f.audit.filter(e=>e.type==='creation.made').map(e=>e.callId),['ok','error','throws','revoked']);
});

test('a router-written edit: its pictures in order, and the same command with another list in their place',async()=>{
  const {mediaArgv}=await import('./media-cli.mjs');
  const command="makaron edit --image-model gpt-image-2.6-flare --ref v --aspect 3:4 --image 'a1' \"V 说 'hi'，在 a&b 门口\"";
  const edit=editImages(command);
  assert.deepEqual(edit.names,['a1','v']);assert.equal(edit.prompt,"V 说 'hi'，在 a&b 门口");
  const rebuilt=edit.rebuild(['a2','camera','https://lent.test/x.jpg?a=1&b=2']);
  assert.deepEqual(mediaArgv(rebuilt),['edit','--image','a2','--ref','camera','--ref','https://lent.test/x.jpg?a=1&b=2','--image-model','gpt-image-2.6-flare','--aspect','3:4',"V 说 'hi'，在 a&b 门口"]);
  assert.match(rebuilt,/^makaron edit --image a2 /u);
  // Not an edit, or not a command: nothing to weigh.
  assert.equal(editImages("makaron video create --image a1 --script '动起来'"),null);
  assert.equal(editImages('makaron edit $(rm -rf ~)'),null);
});

// GPT Live 1.1 tries a creation not made once more itself (gpt-live-provider.mjs, retry 'again'): in the private record the
// second try is a creation of its own, with its own id, the arguments it went with and its own outcome.
test('GPT Live 1.1: a creation tried again after the Gateway did not answer is recorded as a second creation, not folded into the first',async t=>{
  const gateway=stallingGateway();
  const routed="makaron edit --image-model gpt-image-2.6-flare --image a2 '纸船'";
  const c=await gptLiveShelfCall(t,{},routed,{gateway,mediaAuthorization:{graceMs:20,waitMs:120,freshMs:0}});
  await delay(5);
  const first=c.delegate(1,'把这张改成纸船');
  assert(await c.delivered(first));
  assert.equal(c.commands.length,0);
  const second=first+':r1';
  assert(await until(()=>c.f.audit.some(e=>e.type==='creation.asked'&&e.callId===second)),'the second try reaches the service');
  assert(await until(()=>gateway.questions.length>0));
  gateway.answer(['exec','process']);
  assert(await c.delivered(second));
  assert.equal(c.commands.length,1);
  const one=c.steps(first),two=c.steps(second);
  assert.deepEqual(one.map(e=>e.type),['creation.asked','creation.filled','creation.made']);
  assert.deepEqual([one.at(-1).ok,one.at(-1).errorKind,one.at(-1).notMade],[false,'authorization-unanswered','not-made']);
  assert.deepEqual(two.map(e=>e.type),['creation.asked','creation.filled','creation.submitted','creation.made']);
  assert.equal(two[0].args.command,routed,'the arguments it went with');
  assert.equal(two.at(-1).ok,true);
  assert.equal(c.f.audit.filter(e=>e.type==='creation.made').length,2);
});

// The judged features (`taskClaims`, `mediaPromise`: 'judged') are a product of every model in use (capabilities.mjs). Each
// scenario below runs on each model's own wire: how the call opens, how the caller speaks and V answers, what V is heard say.
const floatPcm=()=>Buffer.from(new Float32Array(240).fill(.2).buffer).toString('base64');
const seedWire=model=>({
  model,cancels:true,lessons:true,typedTurns:false,
  options:model==='seedrealtime'?{apiKeys:{seedrealtime:'test'},traitsFor:currentTraits}:{},
  caller:(f,id,words)=>{f.event({type:'conversation.item.input_audio_transcription.started',item_id:id});f.event({type:'conversation.item.input_audio_transcription.completed',item_id:id,transcript:words});},
  says:(f,id,text)=>{f.event({type:'response.output_audio.started',response_id:'r-'+id,tts_type:'default'});f.event({type:'response.output_text.delta',response_id:'r-'+id,delta:text});f.event({type:'response.output_text.done',response_id:'r-'+id,text});},
  done:(f,id)=>{f.event({type:'response.output_audio.done',response_id:'r-'+id});f.event({type:'response.done',response_id:'r-'+id});},
  // V's own line (a result) plays: the service committed it, the provider says it.
  told:f=>{f.event({type:'response.output_audio.started',response_id:'host',tts_type:'chat_tts_text'});f.event({type:'response.output_audio.delta',response_id:'host',delta:floatPcm()});f.event({type:'response.output_audio.done',response_id:'host'});f.event({type:'response.done',response_id:'host'});},
  heard:f=>f.upstream.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text),
  tool:(f,id,words,name,args)=>{seedWire(model).caller(f,id,words);f.event({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});},
  create:(f,id,words,prompt)=>seedWire(model).tool(f,id,words,'create_visual',{kind:'image',prompt}),
});
const geminiWire={
  model:'gemini-4-live',cancels:false,lessons:true,typedTurns:true,
  options:{apiKeys:{geminiLive:'test'},onSocket:ws=>ws.emit('message',Buffer.from(JSON.stringify({setupComplete:{}})),false)},
  caller:(f,id,words)=>f.event({serverContent:{inputTranscription:{text:words,finished:true}}}),
  says:(f,id,text)=>f.event({serverContent:{outputTranscription:{text},modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000',data:Buffer.alloc(960).toString('base64')}}]}}}),
  done:f=>f.event({serverContent:{turnComplete:true}}),
  // The result went to the model as V's notice; its answer to it is V telling it.
  told:(f,text)=>{geminiWire.says(f,'told',text);geminiWire.done(f);},
  heard:f=>f.upstream.sent.map(x=>x.realtimeInput?.text).filter(Boolean),
  tool:(f,id,words,name,args)=>{geminiWire.caller(f,id,words);f.event({toolCall:{functionCalls:[{id,name,args}]}});},
  create:(f,id,words,prompt)=>geminiWire.tool(f,id,words,'create_visual',{kind:'image',prompt}),
};
// GPT Live 1.1: a WebRTC media peer, turns and delegations on the call's sideband socket; the router picks the tool.
function gptMedia(){
  const signal=()=>({listeners:[],subscribe(fn){this.listeners.push(fn);},emit(v){for(const fn of this.listeners)fn(v);}});
  class RTCPeerConnection{constructor(){this.onTrack=signal();this.connectionStateChange=signal();this.track={kind:'audio',onReceiveRtp:signal()};}
    addTransceiver(){return {sender:{sendRtp:async()=>{}},receiver:{track:this.track}};}
    async createOffer(){return {type:'offer',sdp:'v=0\r\noffer'};}async setLocalDescription(d){this.localDescription=d;}async setRemoteDescription(){}async close(){}}
  class OpusScript{static Application={VOIP:1};encode(){return Buffer.from([1,2]);}decode(){return Buffer.alloc(3840);}delete(){}}
  return {werift:{RTCPeerConnection,useOPUS:o=>o,RtpHeader:class{constructor(o){Object.assign(this,o);}},RtpPacket:class{constructor(h,p){this.header=h;this.payload=p;}}},OpusScript};
}
const gptRoute={choice:null,asked:[]};
const gptWire={
  model:'gpt-live-11',cancels:false,lessons:false,typedTurns:true,
  options:{gptLive:{resolveAuth:async()=>({token:'t',accountId:'a'}),loadMedia:async()=>gptMedia(),complete:async({user})=>{gptRoute.asked.push(user);return gptRoute.choice;},
    fetchImpl:async()=>({ok:true,status:201,headers:new Headers({location:'/v1/realtime/calls/rtc_fixture'}),text:async()=>'v=0\r\nanswer'})},
    onSocket:ws=>ws.emit('message',Buffer.from(JSON.stringify({type:'session.started',session:{id:'rtc_fixture'}})),false)},
  caller:(f,id,words)=>{f.event({type:'turn.created',turn:{id,role:'user'}});f.event({type:'turn.done',turn:{id,role:'user',transcript:words}});},
  says:(f,id,text)=>{(f.said??=new Map()).set(id,text);f.event({type:'turn.created',turn:{id:'t-'+id,role:'assistant',transcript:''}});f.event({type:'turn.delta',turn_id:'t-'+id,delta:text});},
  done:(f,id)=>f.event({type:'turn.done',turn:{id:'t-'+id,role:'assistant',transcript:f.said?.get(id)??''}}),
  // The result was appended for the model to tell; its next reply is V telling it.
  told:(f,text)=>{gptWire.says(f,'told',text);gptWire.done(f,'told');},
  heard:f=>f.upstream.sent.filter(x=>x.type?.endsWith('context.append')).map(x=>x.content.map(c=>c.text).join('')),
  // The model delegates the caller's words; the router (here a stand-in) picks the tool.
  tool:(f,id,words,name,args)=>{gptRoute.choice={name,args};gptWire.caller(f,id,words);f.event({type:'delegation.created',item:{id:'item_'+id,type:'delegation',target:'client',content:[{type:'input_text',text:words}]}});},
  create:(f,id,words,prompt)=>gptWire.tool(f,id,words,'exec',{command:`makaron create '${prompt}'`}),
};
const JUDGED_WIRES=[seedWire('seedrealtime'),seedWire('seeduplex'),geminiWire,gptWire];
const openJudged=async(t,w,invoke,options)=>{gptRoute.choice=null;gptRoute.asked=[];const writes=[];const f=await fixture(invoke,w.model,{...w.options,factsWriter:async request=>{writes.push(request);return WRITTEN;},...options});f.writes=writes;t.after(()=>f.service.dispose());return f;};
const delegatedOn=async(w,f,question)=>{w.tool(f,'q0',question,'delegate_to_v',{question});assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));};
// The fixed correction lines this branch used to say for Doubao: never said any more, on any model.
const NOT_DONE='等一下，这个我还没弄完，弄好了告诉你。',NOT_MADE='这张我这边还没拿到结果，先不能说做好了。';
// A correction: where the model can be given facts to speak from (Gemini, GPT Live), it is given the facts and words it
// itself. Doubao cannot be (its text items are never answered): the writer (`factsWriter`, every fixture of `openJudged`)
// writes the line from the same facts and the dialogue says it word for word. No fixed line on any model.
const WRITTEN='我刚才说早了，这个还没好，有结果我马上说。';
const corrected=async(w,f,line,fact)=>{
  if(w.typedTurns){
    assert(await until(()=>w.heard(f).some(x=>x.includes('系统事实')&&x.includes(fact))),'the model is given the facts');
    assert(f.audit.some(e=>e.type==='speech.facts-told'));
  }else{
    assert(await until(()=>w.heard(f).some(x=>x===WRITTEN)),'Doubao: the line written from the facts');
    assert(f.writes.some(r=>r.purpose==='correct'&&String(r.facts).includes(fact)),'written from the facts');
  }
  assert(!w.heard(f).some(x=>x.includes(line)),'and no fixed line');
};

// Candidate 12/05 (SeedRealtime): "对，是这样" during a calendar lookup, and V answered "对，是4个" with the task at work.
for(const w of JUDGED_WIRES)test(`judged task claims (${w.model}): a reply giving a running task's result is retired on the judge's word, not on its words`,async t=>{
  const asked=[],task='查一下我这周飞书日历上有几个会';
  const pendingClaims=async({task,said})=>{asked.push({task,said});const claims=/4个/u.test(said);return {claims,probability:claims?0.95:0.02,ms:3};};
  const f=await openJudged(t,w,async()=>({ok:true,output:{}}),{pendingClaims,narration:{...FAST_NARRATION,firstMs:60000}});
  await delegatedOn(w,f,task);
  w.caller(f,'qa','嗯');w.says(f,'a','还在查，查完马上告诉你。');
  assert(await until(()=>f.audit.some(e=>e.type==='speech.pending-claim-judged')));
  await delay(30);assert.equal(f.audit.some(e=>e.type==='speech.premature-completion-cut'),false,'still at work is no claim');
  w.done(f,'a');
  w.caller(f,'qb','对，是这样');w.says(f,'b','对，是4个，刚才那个数已经对上了。');
  assert(await until(()=>f.audit.some(e=>e.type==='speech.premature-completion-cut')),'the judged claim is retired');
  assert(f.client.sent.some(e=>e.type==='audio.clear'&&e.reason==='premature-claim'),'and stopped on the phone');
  // (Only a provider with a cancel is told to stop; GPT Live's and Gemini's are dropped here, by their reply's id.)
  if(w.cancels)assert(f.upstream.sent.some(x=>x.type==='response.cancel'),'and cancelled upstream');
  w.done(f,'b');
  await corrected(w,f,NOT_DONE,task);
  assert.deepEqual(asked.map(a=>a.task),[task,task]);
  // Each reply is asked about once.
  assert.equal(f.audit.filter(e=>e.type==='speech.pending-claim-judged').length,2);
});
for(const w of JUDGED_WIRES)test(`judged task claims (${w.model}) without a judge: the words do not stand in, nothing is retired`,async t=>{
  const f=await openJudged(t,w,async()=>({ok:true,output:{}}),{narration:{...FAST_NARRATION,firstMs:60000}});
  await delegatedOn(w,f,'比较三所学校');
  w.caller(f,'q1','好了吗');w.says(f,'1','后台整理好了，核心区别很明确：');
  await delay(50);assert.equal(f.audit.some(e=>e.type==='speech.premature-completion-cut'),false);
  assert(f.client.sent.some(e=>e.type==='transcript'&&e.text?.includes('后台整理好了')),'the reply plays on');
});
// Candidate 12/05: "好的" after the meeting count was told, and V said the three times again.
for(const w of JUDGED_WIRES)test(`judged task claims (${w.model}): a reply that only repeats a result just told is stopped; one the caller asked for is not`,async t=>{
  const asked=[],result='这周一共三场会，周一、周三、周五。';
  const resultRepeats=async({result,caller,said})=>{asked.push({result,caller,said});const repeats=caller==='好的';return {repeats,probability:repeats?0.9:0.05,ms:2};};
  const f=await openJudged(t,w,async()=>({ok:true,output:{}}),{resultRepeats,narration:{...FAST_NARRATION,firstMs:60000}});
  await delegatedOn(w,f,'查一下我这周有几个会');
  f.completeBackend(result);
  assert(await until(()=>w.heard(f).some(x=>x.includes('一共三场会'))));
  w.told(f,result);await delay(20);
  const turn=(q,words,reply)=>{w.caller(f,q,words);w.says(f,q,reply);};
  turn('q1','好的','那三场分别在周一、周三和周五。');
  assert(await until(()=>f.audit.some(e=>e.type==='speech.repeat-cut')),'the unasked repeat is stopped');
  assert(f.client.sent.some(e=>e.type==='audio.clear'&&e.reason==='repeat'));
  w.done(f,'q1');
  turn('q2','再说一遍','这周一共三场，周一、周三、周五。');
  assert(await until(()=>f.audit.filter(e=>e.type==='speech.repeat-judged').length===2));
  await delay(20);assert.equal(f.audit.filter(e=>e.type==='speech.repeat-cut').length,1,'asked for again: said');
  assert.equal(asked[0].result,result);
  // Past the caller's next two turns, nothing is asked.
  w.done(f,'q2');
  turn('q3','好的','嗯，有需要再叫我。');await delay(30);
  assert.equal(asked.length,2);
});
// Production 12/05 09:22: the picture failed (exit 1) and V said "画好了，这就是……".
for(const w of JUDGED_WIRES)test(`judged task claims (${w.model}): saying a picture is made when it did not come back made is stopped and corrected`,async t=>{
  const asked=[];
  const pendingClaims=async({task,said})=>{asked.push({task,said});const claims=/画好了/u.test(said);return {claims,probability:claims?0.95:0.02,ms:2};};
  const media={forCall:async()=>({execute:async()=>({isError:true,content:[{type:'text',text:'Error: upstream render failed'}],details:{exitCode:1}})})};
  const f=await openJudged(t,w,undefined,{mediaCli:media,pendingClaims,narration:{...FAST_NARRATION,firstMs:60000}});
  w.create(f,'q1','画一个绯红女巫。','绯红女巫');
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&['create_visual','exec'].includes(e.name)),4000));
  w.caller(f,'q2','真的是非常');w.says(f,'2','画好了，这就是能用意念控制人心的绯红女巫。');
  assert(await until(()=>f.audit.some(e=>e.type==='speech.premature-completion-cut')),'the claim is stopped');
  assert(f.client.sent.some(e=>e.type==='audio.clear'&&e.reason==='premature-claim'));
  w.done(f,'2');
  await corrected(w,f,NOT_MADE,'绯红女巫');
  assert.match(asked[0].task,/绯红女巫/u);
});
// GPT Live's bridge follows a creation still running with process polls: the poll that brings its failure counts the same.
test('judged task claims (gpt-live-11): a creation that fails after it was followed is not said to be made',async t=>{
  let fail;
  const pendingClaims=async({said})=>{const claims=/画好了/u.test(said);return {claims,probability:claims?0.95:0.02,ms:2};};
  const media={forCall:async()=>({execute:()=>new Promise(resolve=>{fail=()=>resolve({isError:true,content:[{type:'text',text:'Error: upstream render failed'}],details:{exitCode:1}});})})};
  const f=await openJudged(t,gptWire,undefined,{mediaCli:media,pendingClaims,narration:{...FAST_NARRATION,firstMs:60000}});
  gptWire.create(f,'q1','画一个绯红女巫。','绯红女巫');
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.name==='exec'),4000),'the creation runs on');
  assert(!f.audit.some(e=>e.type==='speech.premature-completion-cut'));
  fail();
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.name==='process'),6000),'its end comes with a poll');
  gptWire.caller(f,'q2','好了吗');gptWire.says(f,'2','画好了，你看看这张绯红女巫。');
  assert(await until(()=>f.audit.some(e=>e.type==='speech.premature-completion-cut')),'the claim is stopped');
  gptWire.done(f,'2');
  await corrected(gptWire,f,NOT_MADE,'没有拿到做好的结果');
});
// A judged promise of a picture with no creation tool: a model that takes a typed turn is nudged with one; one that does
// not (SeedRealtime, SeedDuplex) has the caller told the truth, that nothing was started, in a line the writer makes of the
// facts (no fixed line: Tianyi), and nothing is started for it; GPT Live's bridge repairs its own
// (`repairsOwnPromises`), so the session's verdict is audited and nothing is sent: no typed message, nothing routed as the
// caller's words.
for(const w of JUDGED_WIRES)test(`judged promises (${w.model}): a promised picture with no creation call is followed up once`,async t=>{
  const asked=[];
  const mediaPromise=async({request,said})=>{asked.push({request,said});const promised=/画一张/u.test(said);return {promised,explains:false,probability:promised?0.9:0.02,explainsProbability:0.02,ms:2};};
  const f=await openJudged(t,w,undefined,{mediaPromise,mediaCli:{forCall:async()=>({execute:async()=>({})})}});
  w.caller(f,'q1','给我画一张Q版的。');w.says(f,'1','好，我这就给你画一张Q版的。');w.done(f,'1');
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  assert(await until(()=>f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'&&e.kind==='media'),5000),'the promise is followed up');
  assert.equal(asked[0].request,'给我画一张Q版的。');
  assert(f.audit.some(e=>e.type==='media.promise-judged'&&e.promised===true),'the verdict is audited');
  if(w===gptWire){
    assert(f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'&&e.owner==='bridge'),'left to the bridge, and so audited');
    await delay(3000);
    assert(!gptWire.heard(f).some(x=>x.includes('系统执行检查')),'no typed message');
    assert(!gptRoute.asked.some(x=>x.includes('系统执行检查')),'nothing routed as the caller\'s words');
  }
  else if(w.typedTurns)assert(await until(()=>w.heard(f).some(x=>x.includes('你刚才答应了图片或视频创作'))),'with a typed turn to the model');
  else{
    assert(await until(()=>w.heard(f).includes(WRITTEN)),'Doubao: the line written from the facts');
    const asked=f.writes.find(r=>r.purpose==='not-started');
    assert.equal(asked.facts.request,'给我画一张Q版的。');assert.equal(asked.facts.started,false);assert.equal(asked.facts.vSaid,'好，我这就给你画一张Q版的。');
    assert(await until(()=>f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'&&e.owner==='service'&&e.told===true)),'audited as told');
    assert(!w.heard(f).some(x=>x.includes('还没开始做')),'no fixed line');
    assert(!f.audit.some(e=>e.type==='tool.call'),'nothing is started for it');
  }
  await delay(30);assert.equal(f.audit.filter(e=>e.type==='media.unfulfilled-promise-recovery').length,1,'once');
});
// Waiting speech on each model's own wire. Doubao: the line is written and said as host PCM in the call's voice (or nothing,
// in a voice the speech API does not have). Gemini 4 Live: told the facts only when no BLOCKING function holds it.
// GPT Live 1.1: its delegation is asynchronous, so it is told the facts and words the line itself.
for(const w of JUDGED_WIRES)test(`waiting speech (${w.model}): a slow lookup's facts reach the writer, and the line goes the way this model can take it`,async t=>{
  const writes=[],tts=[],finish={};
  const invoke=args=>new Promise(resolve=>{finish[args.name]=resolve;});
  const f=await openJudged(t,w,invoke,{factsWriter:async request=>{writes.push(request);return '还在找，这个记录有点多。';},hostTts:async(text,{speaker})=>{tts.push({text,speaker});return Buffer.alloc(480,3);},lookupRecovery:QUIET_WAIT});
  w.tool(f,'q1','我最近在忙哪些项目','memory_search',{query:'最近的项目'});
  assert(await until(()=>finish.memory_search,4000),'the lookup runs');
  await delay(1300);
  assert.equal(f.service.waitUpdate(f.reservation.voiceSessionId,{waitedMs:9000}),true);
  assert(await until(()=>hostLines(f).length||f.audit.some(e=>e.type==='speech.host-line')),'decided');
  await until(()=>hostLines(f).some(e=>['spoke','silent','failed','dropped'].includes(e.outcome)));
  const line=hostLines(f).at(-1);
  if(w.model==='seeduplex'){
    assert.equal(line.outcome,'spoke');assert.equal(line.channel,'host-pcm');assert.equal(tts[0].speaker,SEEDUPLEX_VOICES.xiaohe);
    assert(hostAudio(f).length===1);assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'));
  }else if(w.model==='seedrealtime'){
    // SeedRealtime's default voice is its own (jupiter): the speech API has no such voice, so nothing is said.
    assert.deepEqual([line.outcome,line.reason],['silent','voice']);assert.equal(writes.length,0);assert.deepEqual(tts,[]);
    assert(!f.upstream.sent.some(e=>e.type==='speech_text_buffer.commit'));
  }else if(w.model==='gemini-4-live'){
    // MINIMAL thinking (the default): BLOCKING functions; a text turn mid-call is unproven, so nothing is sent.
    assert.deepEqual([line.outcome,line.reason],['silent','provider-waits']);assert.equal(writes.length,0);
    assert(!w.heard(f).some(x=>x.includes('系统事实')));
  }else{
    assert.equal(line.outcome,'spoke');assert.equal(line.channel,'model');
    assert(await until(()=>w.heard(f).some(x=>x.includes('系统事实')&&x.includes('memory_search')&&x.includes('waitedSeconds'))),'the model is given the facts');
    assert.equal(writes[0].facts.waitingFor[0].tool,'memory_search');assert.deepEqual(tts,[]);
  }
  assert(!w.heard(f).some(x=>/还在查，稍等一下|这个查得有点久|还在等结果，再给我一点时间/u.test(x)),'no fixed waiting line');
  finish.memory_search({ok:true,output:{answer:'V Voice'}});
  assert(await until(()=>f.client.sent.some(e=>e.type==='tool.result')),'the result is delivered');
});
test('waiting speech (gemini-4-live, NON_BLOCKING thinking): the model is given the wait\'s facts and words the line itself',async t=>{
  const writes=[],finish={};
  const f=await openJudged(t,geminiWire,args=>new Promise(resolve=>{finish[args.name]=resolve;}),{geminiThinking:'LOW',factsWriter:async request=>{writes.push(request);return '还在找。';},lookupRecovery:QUIET_WAIT});
  f.event({toolCall:{functionCalls:[{id:'q1',name:'memory_search',args:{query:'最近的项目'}}]}});
  assert(await until(()=>finish.memory_search));
  assert.equal(f.service.waitUpdate(f.reservation.voiceSessionId,{waitedMs:9000}),true);
  assert(await until(()=>geminiWire.heard(f).some(x=>x.includes('系统事实')&&x.includes('memory_search'))),'told the facts mid-call');
  assert.equal(writes.length,1);assert(!geminiWire.heard(f).includes('还在找。'),'the model words it, not the writer\'s line');
  finish.memory_search({ok:true,output:{}});
});
// Production, once: a picture made and shown, and V's next line about it was answered with "刚才那个我其实还没开始做".
for(const w of JUDGED_WIRES)test(`judged promises (${w.model}): a line about a picture just made and shown is no unkept promise`,async t=>{
  const asked=[];
  const mediaPromise=async input=>{asked.push(input);const promised=!input.recentCreation;return {promised,explains:false,handedOff:false,probability:promised?0.9:0.05,explainsProbability:0.02,ms:2};};
  const media={forCall:async()=>({execute:async()=>({isError:false,media:{kind:'image',url:'https://cdn.test/qban.png'},content:[{type:'text',text:'done'}],details:{status:'completed'}})})};
  const f=await openJudged(t,w,undefined,{mediaPromise,mediaCli:media,contentAckTimeoutMs:50});
  w.create(f,'q1','给我们俩画一张Q版的。','Q版的我们俩');
  assert(await until(()=>f.audit.some(e=>e.type==='creation.made'&&e.ok===true),5000),'the picture is made');
  w.caller(f,'q2','哇好可爱');w.says(f,'2','对吧，这张Q版的做好了，左边是你，右边是我。');w.done(f,'2');
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  assert(await until(()=>f.audit.some(e=>e.type==='media.promise-judged'),5000),'the line is judged');
  const judged=asked.at(-1);
  assert(judged.recentCreation,'with the picture just made as a fact');assert.equal(judged.recentCreation.kind,'image');
  await delay(100);
  assert(!f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'),'no recovery');
  assert(!w.heard(f).some(x=>x.includes('还没开始做')||x.includes('你刚才答应了图片或视频创作')));
});
// Production 12/05 10:14 (SeedRealtime): "你给我们讲解一下。" → "好，我讲讲。" and no lesson tool: no script, no new board.
for(const w of JUDGED_WIRES.filter(w=>w.lessons&&!w.typedTurns))test(`judged promises (${w.model}): a promise to explain with no lesson call starts the lesson on the caller's question`,async t=>{
  const prepared=[];
  const mediaPromise=async({said})=>({promised:false,explains:/讲讲/u.test(said),probability:0,explainsProbability:0.9,ms:2});
  const f=await openJudged(t,w,undefined,{mediaPromise,mediaCli:{forCall:async()=>({execute:async()=>({})})},
    lesson:{available:true,audience:'all',prepare:async({topic})=>{prepared.push(topic);return {say:'赛罗的绝招叫加尔奈特巴斯塔。'};}}});
  w.caller(f,'q1','你给我们讲解一下赛罗的绝招。');w.says(f,'1','好，我讲讲。');w.done(f,'1');
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  assert(await until(()=>prepared.length===1,6000),'the lesson is prepared');
  assert.equal(prepared[0],'你给我们讲解一下赛罗的绝招。');
  assert(await until(()=>w.heard(f).includes('赛罗的绝招叫加尔奈特巴斯塔。'),6000),'and said');
  assert(f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'&&e.kind==='lesson'));
});
// GPT Live explains in its own words (explains: 'speech'): "好，我讲讲" is how it begins, not a lesson it failed to call.
test('judged promises (gpt-live-11): a promise to explain is no slip where the model explains in its own words',async t=>{
  const mediaPromise=async()=>({promised:false,explains:true,probability:0,explainsProbability:0.9,ms:2});
  const f=await openJudged(t,gptWire,undefined,{mediaPromise,mediaCli:{forCall:async()=>({execute:async()=>({})})}});
  gptWire.caller(f,'q1','你给我们讲解一下赛罗的绝招。');gptWire.says(f,'1','好，我讲讲。');gptWire.done(f,'1');
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  assert(await until(()=>f.audit.some(e=>e.type==='media.promise-judged'),5000));
  await delay(1500);
  assert(!f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'));
  assert(!gptWire.heard(f).some(x=>x.includes('explain_on_board')));
});
// With scripted lessons GPT Live explains with the lesson tool; its bridge still repairs its own unkept promise (it starts
// the lesson the caller's words were routed to), so the session's typed "call explain_on_board" is not sent.
test('judged promises (gpt-live-11, scripted lessons): a promise to explain is left to the bridge, no typed nudge',async t=>{
  const mediaPromise=async()=>({promised:false,explains:true,probability:0,explainsProbability:0.9,ms:2});
  const f=await openJudged(t,gptWire,undefined,{mediaPromise,mediaCli:{forCall:async()=>({execute:async()=>({})})},gptLive:{...gptWire.options.gptLive,scriptedLessons:true},
    lesson:{available:true,audience:'all',prepare:async()=>null}});
  gptWire.caller(f,'q1','你给我们讲解一下赛罗的绝招。');gptWire.says(f,'1','好，我讲讲。');gptWire.done(f,'1');
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  assert(await until(()=>f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'),5000));
  assert(f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'&&e.kind==='lesson'&&e.owner==='bridge'));
  await delay(300);
  assert(!gptWire.heard(f).some(x=>x.includes('系统执行检查')));
  assert(!gptRoute.asked.some(x=>x.includes('系统执行检查')));
});

// Every judge fails open (12/06: one integration build dropped the caller's words when it could not judge, another stuck
// 9 s after a timeout). A decision model that never answers or answers late, errors, or answers nothing, or no key at all:
// V's reply plays uncut, the caller's next words are heard and answered, and the audit says what the judge gave (nothing).
// The judges are the production ones (pending-claims.mjs, media-turn-recovery.mjs) with short caps; the promise judge in
// `timeout` and `error` is a bare function, so the service's own cap (`judgeCapMs`) and catch are what hold.
const never=()=>new Promise(()=>{});
const FAILURES={
  timeout:()=>({pendingClaims:createPendingClaimJudge({timeoutMs:40,evaluate:never}),
    resultRepeats:createRepeatJudge({timeoutMs:40,evaluate:async()=>{await delay(150);return {answers:{repeats:{type:'noul',noul:0.99}}};}}),
    mediaPromise:never,judgeCapMs:60}),
  error:()=>({pendingClaims:createPendingClaimJudge({evaluate:()=>{throw Error('decisions HTTP 500');}}),
    resultRepeats:createRepeatJudge({evaluate:async()=>{throw Error('decisions HTTP 429');}}),
    mediaPromise:()=>{throw Error('no route to decisions');}}),
  empty:()=>({pendingClaims:createPendingClaimJudge({evaluate:async()=>null}),
    resultRepeats:createRepeatJudge({evaluate:async()=>({})}),
    mediaPromise:createMediaPromiseJudge({evaluate:async()=>({answers:{}})})}),
  'no key':()=>({pendingClaims:null,resultRepeats:null,mediaPromise:null}),
};
for(const w of JUDGED_WIRES)for(const [failure,judges] of Object.entries(FAILURES))test(`judges fail open (${w.model}, ${failure}): V's replies play uncut and the next turn is answered`,async t=>{
  const j=judges(),hasJudge=Boolean(j.pendingClaims);
  const f=await openJudged(t,w,async()=>({ok:true,output:{}}),{...j,mediaCli:{forCall:async()=>({execute:async()=>({})})},narration:{...FAST_NARRATION,firstMs:60000}});
  const shown=text=>f.client.sent.some(e=>e.type==='transcript'&&e.role==='assistant'&&e.text?.includes(text));
  const judged=type=>f.audit.filter(e=>e.type===type);
  const nothingCut=()=>{
    assert(!f.audit.some(e=>['speech.premature-completion-cut','speech.repeat-cut'].includes(e.type)),'nothing retired');
    assert(!f.client.sent.some(e=>e.type==='audio.clear'&&['premature-claim','repeat'].includes(e.reason)),'nothing stopped on the phone');
    assert(!f.upstream.sent.some(e=>e.type==='response.cancel'),'nothing cancelled upstream');
  };
  const noVerdict=row=>{assert.equal(row.probability,null);assert.equal(typeof row.ms,'number');};
  // A claim while a task runs.
  await delegatedOn(w,f,'查一下我这周有几个会');
  w.caller(f,'qa','对，是这样');w.says(f,'a','对，是4个，刚才那个数已经对上了。');
  if(hasJudge){assert(await until(()=>judged('speech.pending-claim-judged').length===1),'judged');noVerdict(judged('speech.pending-claim-judged')[0]);}
  await delay(200);nothingCut();assert(shown('是4个'),'the reply is shown');
  w.done(f,'a');
  // A repeat of a result just told.
  const result='这周一共三场会，周一、周三、周五。';
  f.completeBackend(result);assert(await until(()=>w.heard(f).some(x=>x.includes('一共三场会'))));
  w.told(f,result);await delay(20);
  w.caller(f,'q1','好的');w.says(f,'q1','那三场分别在周一、周三和周五。');
  if(hasJudge){assert(await until(()=>judged('speech.repeat-judged').length===1),'judged');noVerdict(judged('speech.repeat-judged')[0]);}
  await delay(200);nothingCut();assert(shown('那三场分别在'));
  w.done(f,'q1');
  // A promise of a picture with no creation call.
  w.caller(f,'q2','给我画一张Q版的。');w.says(f,'q2','好，我这就给你画一张Q版的。');w.done(f,'q2');
  f.client.emit('message',Buffer.from(JSON.stringify({type:'playback.state',speaking:false})),false);
  assert(await until(()=>judged('media.promise-judged').length>0,5000),'the promise is judged (no verdict) within its cap');
  for(const row of judged('media.promise-judged'))noVerdict(row);
  await delay(100);
  assert(!f.audit.some(e=>e.type==='media.unfulfilled-promise-recovery'),'no verdict: no follow-up');
  // The caller's next words are heard, and answered at once.
  w.caller(f,'q3','那明天呢？');
  assert(await until(()=>f.client.sent.some(e=>e.type==='transcript'&&e.role==='user'&&e.text==='那明天呢？')),'the caller\'s words are kept');
  w.says(f,'q3','明天没有会，可以好好休息。');
  assert(await until(()=>shown('明天没有会'),500),'and answered without waiting on any judge');
  w.done(f,'q3');nothingCut();
});
// A verdict that comes once V has gone on to another reply stops nothing: it would cut the answer to the caller's next words.
for(const w of JUDGED_WIRES)test(`judges fail open (${w.model}): a late "yes" does not cut the reply V has gone on to`,async t=>{
  const pendingClaims=async({said})=>{await delay(120);const claims=/4个/u.test(said);return {claims,probability:claims?0.95:0.02,ms:120};};
  const f=await openJudged(t,w,async()=>({ok:true,output:{}}),{pendingClaims,narration:{...FAST_NARRATION,firstMs:60000}});
  await delegatedOn(w,f,'查一下我这周有几个会');
  w.caller(f,'qa','对，是这样');w.says(f,'a','对，是4个，刚才那个数已经对上了。');w.done(f,'a');
  w.caller(f,'qb','那明天呢？');w.says(f,'b','明天的我还在查，查完告诉你。');
  assert(await until(()=>f.audit.filter(e=>e.type==='speech.pending-claim-judged').length===2));
  await delay(50);
  assert(!f.audit.some(e=>e.type==='speech.premature-completion-cut'));
  assert(!f.client.sent.some(e=>e.type==='audio.clear'&&e.reason==='premature-claim'));
  assert(f.client.sent.some(e=>e.type==='transcript'&&e.text?.includes('明天的我还在查')));
});

// Progress and failure, from facts, on every model's own wire (one path; only how a line reaches the caller differs):
// a model that can be given facts (Gemini 4 Live, GPT Live 1.1) is given them and words the line itself; Doubao
// (SeedRealtime, SeedDuplex) says the line the writer made of them, word for word. Nothing written: nothing said.
const factsHeard=(w,f,fact)=>w.typedTurns?w.heard(f).some(x=>x.includes('系统事实')&&x.includes(fact)):w.heard(f).includes(WRITTEN);
const noFixedTaskLine=(w,f)=>assert(!w.heard(f).some(x=>FIXED_TASK_LINES.some(line=>x.includes(line))),'no fixed line');
for(const w of JUDGED_WIRES)test(`a failed task (${w.model}): its facts reach the model or the writer; a writer that fails says nothing`,async t=>{
  const task='比较三所学校的学费';
  const f=await openJudged(t,w,async()=>({ok:true,output:{}}),{narration:{...FAST_NARRATION,firstMs:60000}});
  await delegatedOn(w,f,task);f.failBackend('V 后台任务未完成');
  assert(await until(()=>factsHeard(w,f,task)),'told from the facts');
  if(!w.typedTurns){const asked=f.writes.find(r=>r.purpose==='failed');assert.equal(asked.facts.task,task);assert(asked.facts.errorKind);}
  else assert(f.audit.some(e=>e.type==='speech.facts-told'&&e.purpose==='failed'));
  noFixedTaskLine(w,f);
  if(w.typedTurns)return; // (The model words it itself: no writer is in the way.)
  const down=await openJudged(t,w,async()=>({ok:true,output:{}}),{narration:{...FAST_NARRATION,firstMs:60000},factsWriter:async()=>{throw Error('writer down');}});
  await delegatedOn(w,down,task);down.failBackend('V 后台任务未完成');
  assert(await until(()=>down.audit.some(e=>e.type==='speech.host-line'&&e.purpose==='failed')));
  assert.equal(down.audit.find(e=>e.type==='speech.host-line'&&e.purpose==='failed').outcome,'failed');
  await delay(50);assert.deepEqual(w.heard(down).filter(x=>x!==WRITTEN&&FIXED_TASK_LINES.some(line=>x.includes(line))),[]);assert(!w.heard(down).includes(WRITTEN));
});
for(const w of JUDGED_WIRES)test(`task progress (${w.model}): the stage is a fact for the writer, who decides; its silence is silence`,async t=>{
  for(const say of [WRITTEN,'']){
    const f=await openJudged(t,w,async()=>({ok:true,output:{}}),{narration:FAST_NARRATION,factsWriter:async request=>{(f.progressWrites??=[]).push(request);return say;}});
    await delegatedOn(w,f,'查勇士赛程');
    toolEvent(f,'sdk-fixture-run','start','web_search','s1',{query:'勇士 新赛季 赛程'});
    assert(await until(()=>f.progressWrites?.some(r=>r.purpose==='progress'&&r.facts.step?.subject==='勇士 新赛季 赛程')),'the stage reaches the writer');
    if(say)assert(await until(()=>factsHeard(w,f,'勇士 新赛季 赛程')||w.heard(f).includes(WRITTEN)),'said, in the model\'s words or the written line');
    else{assert(await until(()=>f.audit.some(e=>e.type==='speech.host-line'&&e.purpose==='progress'&&e.outcome==='silent'&&e.reason==='writer')));
      await delay(50);assert(!w.heard(f).some(x=>x.includes('勇士 新赛季 赛程')&&x.includes('系统事实')),'nothing said');assert(!f.audit.some(e=>e.type==='backend.progress-spoken'));}
    noFixedTaskLine(w,f);
  }
});
for(const w of JUDGED_WIRES)test(`a lookup that failed (${w.model}): told from its facts after the wait, never a fixed line`,async t=>{
  const f=await openJudged(t,w,args=>args.name==='web_search'?{ok:false,error:{code:'unavailable',message:'搜索不可用'}}:{ok:true,output:{}},{lookupRecovery:{toolFailureMs:50,waitAskMs:[600000]}});
  w.tool(f,'q1','查一下明天上海天气','web_search',{query:'明天上海天气'});
  assert(await until(()=>f.audit.some(e=>e.type==='lookup.failure-notice')),'the recovery came due');
  assert(await until(()=>factsHeard(w,f,'明天上海天气')),'told from the facts');
  if(!w.typedTurns)assert(f.writes.some(r=>r.purpose==='failed'&&r.facts.about==='明天上海天气'&&r.facts.tool==='web_search'));
  assert(!w.heard(f).some(x=>/这个刚才没查成，要不要我换个办法再试试|结果查到了，要我现在说说吗/u.test(x)),'no fixed line');
});

// The rest, from facts, on every model's own wire: goodbyes, a long result's whereabouts, a lesson that could not be
// prepared, a finished creation with no words of the model's own. A model given facts words the line itself; Doubao says
// the writer's line; nothing written, nothing said (a goodbye: the call ends without one).
for(const w of JUDGED_WIRES)test(`a silent call's goodbye (${w.model}): worded from why it ends; a writer that fails ends it silently`,async t=>{
  const timing={idleHangup:{idleMs:150,maxCallMs:0},nativeFarewellDelayMs:40,nativeFarewellTimeoutMs:150};
  const f=await openJudged(t,w,undefined,timing);
  assert(await until(()=>f.client.sent.some(e=>e.type==='end.accepted'&&e.callId.startsWith('host-silence-'))),'the host ends it');
  assert(await until(()=>factsHeard(w,f,'有一阵子没人说话了')),'the goodbye from why');
  if(!w.typedTurns)assert.equal(f.writes.find(r=>r.purpose==='farewell').facts.why,'有一阵子没人说话了');
  assert(!w.heard(f).some(x=>/好像没人在说话了，我先挂了|好，拜拜，下次聊/u.test(x)),'no fixed goodbye');
  if(w.typedTurns)return;
  const down=await openJudged(t,w,undefined,{...timing,factsWriter:async()=>{throw Error('writer down');}});
  assert(await until(()=>down.client.readyState===3),'ended silently');assert.deepEqual(w.heard(down).filter(x=>x.includes('拜拜')),[]);
});
for(const w of JUDGED_WIRES)test(`a long result (${w.model}): its summary is said alone (whole, for a model that explains in speech); where the rest is, is a fact the model has`,async t=>{
  const f=await openJudged(t,w,async()=>({ok:true,output:{}}),{narration:{...FAST_NARRATION,firstMs:60000}});
  await delegatedOn(w,f,'对比三所学校');
  const summary='三所里第二所最合适，学费也最低。',body='## 对比\n'+'学费、距离与课程的核对结果。'.repeat(40);
  f.completeBackend(`【语音摘要】\n${summary}\n【完整方案】\n${body}`);
  // (A model that explains in its own speech, GPT Live 1.1, is handed the whole result to tell while the screen shows it.)
  const whole=currentTraits(w.model).explains==='speech';
  if(whole){assert(await until(()=>w.heard(f).join('').includes('## 对比')),'the whole result is handed over');return;}
  assert(await until(()=>w.heard(f).some(x=>x.includes(summary))),'the summary is told');
  const all=JSON.stringify(f.upstream.sent);
  assert(!/详细的我放屏幕上了|完整结果已准备好，屏幕正在同步/u.test(all),'no fixed notice anywhere');
  if(w.typedTurns)assert(w.heard(f).some(x=>x.includes(summary)&&x.includes('系统事实')&&x.includes('屏幕')),'the model is told where the rest is');
  else{assert(w.heard(f).includes(summary),'Doubao says the summary word for word, nothing added');
    assert(f.upstream.sent.some(e=>e.type==='conversation.item.create'&&JSON.stringify(e.items??'').includes('屏幕')),'the fact is in its history');}
});
test('a long result on a speaker: the summary alone, and the model knows it may offer a document (a fact, not a line)',async t=>{
  const f=await fixture(undefined,'seeduplex',{surface:'speaker'});t.after(()=>f.service.dispose());
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'report',name:'delegate_to_v',arguments:JSON.stringify({question:'生成报告'})}]});
  assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));
  const summary='两个方案都可行，优先选择已经验证的方案。';
  f.completeBackend(`【语音摘要】\n${summary}\n【完整方案】\n## 报告\n${'已核对的事实。'.repeat(60)}`);
  assert(await until(()=>heard(f).includes(summary)));
  assert(!heard(f).some(x=>x.includes('完整内容比较长，需要的话我可以整理成文档发到飞书')),'no fixed offer');
  assert(f.upstream.sent.some(e=>e.type==='conversation.item.create'&&JSON.stringify(e.items??'').includes('整理成文档发到飞书')),'the model knows it may offer one');
});
for(const w of JUDGED_WIRES.filter(w=>w.lessons))test(`a lesson that could not be prepared (${w.model}): the model answers itself, or Doubao says so from the facts`,async t=>{
  const f=await openJudged(t,w,async()=>({ok:true,output:{}}),{lesson:{available:true,prepare:async()=>null}});
  w.tool(f,'q1','给我讲讲翠玉白菜','explain_on_board',{topic:'翠玉白菜'});
  assert(await until(()=>f.audit.some(e=>e.type==='lesson.unavailable')));
  if(w.typedTurns)assert(await until(()=>w.heard(f).some(x=>/自己直接回答/u.test(x)&&x.includes('翠玉白菜'))),'asked to answer itself');
  // A held call (trait scriptAsResult) is still open: its own result tells the model to answer itself, and no line is written.
  else if(currentTraits(w.model).scriptAsResult===true){assert(await until(()=>JSON.stringify(f.upstream.sent).includes('讲稿这次没有准备好')),'the held call is answered: answer it yourself');
    assert.equal(f.writes.some(r=>r.purpose==='lesson-failed'),false);}
  else{assert(await until(()=>w.heard(f).includes(WRITTEN)),'Doubao: the line written from the facts');
    assert.equal(f.writes.find(r=>r.purpose==='lesson-failed').facts.question,'给我讲讲翠玉白菜');}
  assert(!w.heard(f).some(x=>x.includes('画面这次没准备好，我直接跟你说吧')),'no fixed line');
});
test('a backend-written lesson that came back empty is told the same way, never with a fixed line',async t=>{
  const writes=[];
  const lesson={available:true,source:'backend',brief:({topic})=>`写一段讲解：${topic}`,accept:()=>null};
  const f=await fixture(async()=>({ok:true,output:{}}),'seeduplex',{lesson,factsWriter:async r=>{writes.push(r);return r.purpose==='lesson-failed'?'写：画面这次没出来，要我直接口头说吗？':'';}});t.after(()=>f.service.dispose());
  f.event({type:'conversation.item.input_audio_transcription.completed',transcript:'讲讲翠玉白菜'});
  f.event({type:'response.function_call_arguments.done',items:[{call_id:'lesson',name:'explain_on_board',arguments:JSON.stringify({topic:'翠玉白菜'})}]});
  assert(await until(()=>f.audit.some(e=>e.type==='backend.started')));f.completeBackend('');
  assert(await until(()=>f.audit.some(e=>e.type==='lesson.unavailable')));
  assert(await until(()=>heard(f).includes('写：画面这次没出来，要我直接口头说吗？')));
  assert.equal(writes.find(r=>r.purpose==='lesson-failed').facts.question,'讲讲翠玉白菜');
  assert(!heard(f).some(x=>x.includes('画面这次没准备好')));
});
for(const w of JUDGED_WIRES)test(`a finished creation with no words of the model's own (${w.model}): told from what became of it, never a fixed line`,async t=>{
  let finish;const work=new Promise(resolve=>{finish=resolve;});
  const f=await openJudged(t,w,async()=>{throw Error('must not use Gateway');},{mediaCli:{forCall:async()=>({execute:()=>work})}});
  t.after(()=>finish({}));
  w.tool(f,'q1','让小猫动起来','exec',{command:"makaron video create --video-model fal-h3-max --script 'animate'"});
  assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.name==='exec')),'started');
  w.done(f,'q1');
  finish({isError:false,media:{kind:'video',url:'https://cdn.test/told.mp4'},content:[{type:'text',text:'done'}],details:{status:'completed'}});
  // (GPT Live 1.1's delegation follows its execution itself, with a poll of its own: the result reaches the model as that
  // poll's result, and it words it. Nothing is said for it by the service.)
  if(w===gptWire){assert(await until(()=>f.audit.some(e=>e.type==='tool.delivered'&&e.name==='process'),8000));
    assert(await until(()=>w.heard(f).some(x=>x.startsWith('exec：'))),'the result is the model\'s to tell');
    assert(!f.audit.some(e=>e.type==='execution.finished-told'));assert(!w.heard(f).some(x=>/刚才那个弄好了|视频做好了，你看看/u.test(x)));return;}
  assert(await until(()=>f.audit.some(e=>e.type==='execution.finished-told'||e.type==='lookup.result-prompt'),8000),'what became of it is told');
  assert(await until(()=>factsHeard(w,f,'completed')||w.heard(f).includes(WRITTEN),3000),'from the facts');
  if(!w.typedTurns){const asked=f.writes.find(r=>['finished','result'].includes(r.purpose));assert(asked,'facts reach the writer');}
  assert(!w.heard(f).some(x=>/刚才那个弄好了|刚才那个没弄成|视频做好了，你看看/u.test(x)),'no fixed line');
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
