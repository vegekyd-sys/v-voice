// Synthetic-test mode (lib/synthetic-gateway.mjs): scripted calls reach the real backend only in the 接电话 group,
// on every model. All IDs here are made up.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createDirectVoiceService} from './session.mjs';
import {createSyntheticGateway,SYNTHETIC_BACKEND_RULE} from '../../lib/synthetic-gateway.mjs';
import {SEED_REALTIME_UPSTREAM} from '../seeduplex-realtime-provider.mjs';

const CHAT='oc_'+'5'.repeat(32),GROUP='agent:makaron:feishu:group:'+CHAT;
const OTHER_CHAT='oc_'+'6'.repeat(32),OTHER_GROUP='agent:makaron:feishu:group:'+OTHER_CHAT,DM='agent:makaron:feishu:direct:ou_fixturecaller';
const MODELS=['seedrealtime','gemini-4-live','seeduplex','gpt-live-11'];
// Each model on its own provider path, as it runs now (SeedRealtime on SeedDuplex's adapter).
const UPSTREAMS={seedrealtime:SEED_REALTIME_UPSTREAM,'gemini-4-live':/generativelanguage\.googleapis\.com/u,seeduplex:/\/duplex\/realtime\/dialogue$/u,'gpt-live-11':/^wss:\/\/api\.openai\.com\/v1\/live\//u};
const until=async(predicate,ms=3000)=>{const end=Date.now()+ms;while(Date.now()<end){if(predicate())return true;await delay(5);}return false;};

// What the Gateway sees (behind the synthetic wrapper): every call, and a backend task that finishes on its second read.
function innerGateway(){
  const calls=[];let reads=0;
  return {calls,ready:true,supportsMethod:()=>false,request:async(method,params)=>{
    calls.push({method,params});
    if(method==='tools.catalog')return {groups:[{tools:['web_search','memory_search','exec','process','message','feishu_calendar_event'].map(id=>({id}))}]};
    if(method==='chat.history')return {messages:[]};
    if(method==='voice.product.task.start')return {taskId:'fixture-task',runId:'fixture-run'};
    if(method==='voice.product.task.read')return {taskId:'fixture-task',runId:'fixture-run',runs:['fixture-run'],progress:[],...(++reads>1?{status:'ok',text:'虚构的后台结果'}:{status:'running'})};
    if(method==='voice.product.task.cancel')return {taskId:'fixture-task',cancelled:true};
    if(method==='tools.invoke')return {ok:true,output:{content:[{type:'text',text:'虚构结果'}]}};
    throw Error('unexpected '+method);
  }};
}

// The GPT Live 1.1 bridge's WebRTC media, stood in for (as in gpt-live-provider.test.mjs).
const signal=()=>({listeners:[],subscribe(fn){this.listeners.push(fn);},emit(v){for(const fn of this.listeners)fn(v);}});
function media(){
  class RTCPeerConnection{constructor(){this.onTrack=signal();this.connectionStateChange=signal();this.track={kind:'audio',onReceiveRtp:signal()};}
    addTransceiver(){return {sender:{sendRtp:async()=>{}},receiver:{track:this.track}};}
    async createOffer(){return {type:'offer',sdp:'v=0\r\noffer'};}async setLocalDescription(d){this.localDescription=d;}async setRemoteDescription(){}async close(){}}
  class OpusScript{static Application={VOIP:1};encode(){return Buffer.from([1,2]);}decode(){return Buffer.alloc(3840);}delete(){}}
  return {werift:{RTCPeerConnection,useOPUS:o=>o,RtpHeader:class{constructor(o){Object.assign(this,o);}},RtpPacket:class{constructor(h,p){this.header=h;this.payload=p;}}},OpusScript};
}
const GPT_CALL='rtc_u23_Em7Mvp3oMOyinaFyEylD7nKHGz6ZmT38';
// GPT Live 1.1 delegates; its router picks the tool. Here the "said" text carries the tool to pick.
const pick=async({user})=>{const said=/要办的事：(\{.*\})/u.exec(user)?.[1];return said?JSON.parse(said):null;};

async function call(t,model,{sessionKey=GROUP}={}){
  const peers=[],audit=[],calendarReads=[];
  class WS extends EventEmitter{
    constructor(url,options){super();this.url=url;this.options=options;this.readyState=1;this.sent=[];peers.push(this);
      setImmediate(()=>{this.emit('open');if(/\/v1\/live\//u.test(url))this.receive({type:'session.started',session:{id:GPT_CALL,status:'active'}});});}
    receive(value){this.emit('message',Buffer.from(JSON.stringify(value)),false);}
    send(raw){const value=JSON.parse(raw);this.sent.push(value);
      if(value.type==='session.update')queueMicrotask(()=>this.receive({type:'session.updated'}));
      if(value.type==='session.create')queueMicrotask(()=>this.receive({type:'session.created',session:{id:'fixture-dialog'}}));
      if(value.setup)queueMicrotask(()=>this.receive({setupComplete:{}}));}
    close(){this.readyState=3;this.emit('close',1000);}}
  class Server{handleUpgrade(req,socket,head,done){done(socket);}close(){}}
  const inner=innerGateway();
  const gateway=createSyntheticGateway(inner,{sessionKey:GROUP,chatId:CHAT,audit:e=>audit.push(e)});
  const realFetch=globalThis.fetch;
  if(model==='gpt-live-11'){
    globalThis.fetch=async()=>({ok:true,status:201,headers:new Headers({location:'/v1/realtime/calls/'+GPT_CALL}),text:async()=>'v=0\r\nanswer'});
    t.after(()=>{globalThis.fetch=realFetch;});
  }
  const service=createDirectVoiceService({gateway,wsModule:{WebSocket:WS,WebSocketServer:Server},audit:e=>audit.push(e),
    apiKeys:{seeduplex:'fixture-key',seedrealtime:'fixture-key',geminiLive:'fixture-key'},
    gptLive:{resolveAuth:async()=>({token:'fixture-token',accountId:'fixture-account'}),loadMedia:async()=>media(),complete:pick},
    calendar:async args=>{calendarReads.push(args);return {events:[]};},
    contentAckTimeoutMs:20,backendPollMs:1,narration:{firstMs:0,factGapMs:0}});
  t.after(()=>service.dispose());
  const reservation=await service.reserve({model,sessionKey,surface:'phone'});
  const client=new EventEmitter();client.readyState=1;client.sent=[];
  client.send=raw=>{const value=JSON.parse(raw);client.sent.push(value);if(value.type==='backend.result')queueMicrotask(()=>service.contentShown(value.voiceSessionId,value.callId));};
  client.close=()=>{client.readyState=3;client.emit('close');};
  service.upgrade({},client,Buffer.alloc(0),reservation.voiceSessionId,reservation.relayTicket);
  assert(await until(()=>client.sent.some(e=>e.type==='ready')),model+' did not become ready');
  const tools=client.sent.find(e=>e.type==='ready').tools;
  const upstream=()=>peers.at(-1);
  let n=0;
  // One tool call, the way this model's provider makes it.
  const use=async(name,args)=>{
    const id=model==='gpt-live-11'?'item_'+String(++n).padStart(24,'A'):`call-${++n}`;
    if(model==='gemini-4-live')upstream().receive({toolCall:{functionCalls:[{id,name,args}]}});
    else if(model==='gpt-live-11'){
      upstream().receive({type:'turn.done',turn:{id:'turn_'+n,role:'user',transcript:JSON.stringify({name,args})}});
      upstream().receive({type:'delegation.created',item:{id,type:'delegation',target:'client',content:[{type:'input_text',text:JSON.stringify({name,args})}]},offset_ms:5000});
    }
    else upstream().receive({type:'response.function_call_arguments.done',items:[{call_id:id,name,arguments:JSON.stringify(args)}]});
    assert(await until(()=>audit.some(e=>e.type==='tool.delivered'&&e.callId===id)),`${model}: ${name} was not delivered`);
    return audit.find(e=>e.type==='tool.delivered'&&e.callId===id).result;
  };
  return {tools,use,audit,inner,calendarReads,upstreamUrl:upstream().url};
}

for(const model of MODELS){
  test(`synthetic ${model}: delegate_to_v reaches the backend in the 接电话 group only, told it is a test`,async t=>{
    const f=await call(t,model);
    if(typeof UPSTREAMS[model]==='string')assert.equal(f.upstreamUrl,UPSTREAMS[model]);else assert.match(f.upstreamUrl,UPSTREAMS[model]);
    assert(f.tools.includes('delegate_to_v'));
    await f.use('delegate_to_v',{question:'帮我整理一下明天的安排'});
    const starts=f.inner.calls.filter(c=>c.method==='voice.product.task.start');
    assert.equal(starts.length,1);
    assert.equal(starts[0].params.sessionKey,GROUP);
    assert(starts[0].params.question.endsWith(SYNTHETIC_BACKEND_RULE));
    // Every Gateway call this call made is about the one group.
    for(const {params} of f.inner.calls)if(params?.sessionKey!==undefined)assert.equal(params.sessionKey,GROUP);
  });

  test(`synthetic ${model}: a calendar write, a message to another chat and an exec are refused and audited; a calendar read runs`,async t=>{
    const f=await call(t,model);
    const write=await f.use('openclaw_tool',{tool:'feishu_calendar_event',arguments:JSON.stringify({action:'create',summary:'虚构会议',start:'2030-01-02T10:00:00+08:00'})});
    assert.match(JSON.stringify(write),/合成测试：未执行/u);
    const message=await f.use('openclaw_tool',{tool:'message',arguments:JSON.stringify({action:'send',target:OTHER_CHAT,message:'你好'})});
    assert.match(JSON.stringify(message),/目标不是接电话群/u);
    const exec=await f.use('exec',{command:'ls -la'});
    assert.match(JSON.stringify(exec),/合成测试：未执行/u);
    assert.deepEqual(f.audit.filter(e=>e.type==='synthetic.tool-refused').map(e=>e.name).sort(),['exec','feishu_calendar_event']);
    assert.deepEqual(f.audit.filter(e=>e.type==='synthetic.target-refused').map(e=>[e.name,e.field]),[['message','target']]);
    assert.equal(f.inner.calls.filter(c=>c.method==='tools.invoke').length,0);
    await f.use('feishu_calendar',{start:'2030-01-02'});
    assert.deepEqual(f.calendarReads,[{start:'2030-01-02'}]);
  });

  test(`synthetic ${model}: a call on another session reaches nothing`,async t=>{
    for(const sessionKey of [DM,OTHER_GROUP]){
      const f=await call(t,model,{sessionKey});
      const result=await f.use('delegate_to_v',{question:'帮我发个消息'});
      assert.match(JSON.stringify(result),/目标不是接电话群/u);
      assert.equal(f.inner.calls.filter(c=>c.method==='voice.product.task.start'||c.method==='chat.history').length,0);
      assert(f.audit.some(e=>e.type==='synthetic.target-refused'&&e.method==='voice.product.task.start'));
    }
  });
}
