import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once,EventEmitter} from 'node:events';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {voiceService} from '../cloud/service.mjs';
import {ledger} from '../cloud/ledger.mjs';
import {CloudBridge,cloudConnection,cloudUltra} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {SEEDUPLEX_VOICES,SeeduplexRealtimeVoiceBridge} from '../lab/seeduplex-realtime-provider.mjs';
import {readAudio,write} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {createDirectVoiceService} from '../lab/realtime-direct-tools/session.mjs';

const rates={asrSeconds:100,ttsChars:3,prompt:2,cached:1,completion:4};
test('verified phone preserves optional lesson arguments across JSON and SeedDuplex can still speak',()=>{
  const bridge=new CloudBridge({},{modelId:'seeduplex'});
  const acks=[], frames=[];
  bridge.ready=true;
  bridge.ws={readyState:1,bufferedAmount:0,send:data=>frames.push(JSON.parse(data))};
  const native={backgroundTools:new Map(),submitToolResult:(...args)=>acks.push(args)};
  const begin=(...args)=>{
    bridge.beginBackgroundTool(...args);
    const frame=frames.shift();
    assert.equal(frame.op,'beginBackgroundTool');
    SeeduplexRealtimeVoiceBridge.prototype.beginBackgroundTool.call(native,...frame.args);
  };
  // A plain SeedDuplex lesson gets no options, while SeedRealtime holds the
  // call for a script. Neither path should close the native provider.
  begin('plain','月相',undefined);
  assert.equal(acks.length,1);
  assert.equal(acks[0][2].backgroundAck,true);
  begin('held','月相',{hold:true});
  assert(native.heldTools.has('held'));
  assert.equal(acks.length,1);
  begin('host','月相',{host:true});
  assert.equal(acks.length,1);
  bridge.submitToolResult('other',null,{backgroundAck:false});
  assert.deepEqual(frames.pop().args,['other',null,{backgroundAck:false}]);
});
test('Trial credits are tenant-scoped and idempotent, markup applied once and missing data explicit',()=>{
  const db=ledger(':memory:');
  assert.throws(()=>db.open('a',rates));
  assert.equal(db.credit('a','first',1000),1);
  assert.equal(db.credit('a','first',1000),0);
  const call=db.open('a',rates);
  Object.assign(call.usage,{audioBytes16k:32000,ttsChars:2,prompt:10,cached:4,completion:5,chatRequests:1});
  assert.equal(call.settle().unconfirmed,1);
  call.settle();
  assert.equal(db.balance('a'),1000);
  assert.equal(db.held('a'),2*(100+6+16+20));
  assert.equal(db.available('a'),1000-2*(100+6+16+20));
  assert.equal(db.decide('a','call/'+call.id,'confirm','已核对服务单','operator').change,-284);
  assert.equal(db.balance('a'),716);
  assert.equal(db.held('a'),0);
  assert.equal(db.balance('b'),0);
  const next=db.open('a',{});
  next.usage.ttsChars=3;
  assert.deepEqual(next.settle().missing,['ttsChars']);
  db.close();
});
test('Cloud only accepts private hosted phones and encrypted endpoints',async()=>{
  assert.throws(()=>cloudConnection({VOICE_CLOUD_URL:'ws://localhost/v1/ultra',VOICE_CLOUD_TOKEN:'1'.repeat(64)}));
  const service=createDirectVoiceService({gateway:{},wsModule:await import('ws'),ultra:{bridge(){}}});
  assert.deepEqual(service.models().map(m=>m.id),['ultra']);
  await assert.rejects(service.reserve({model:'ultra',sessionKey:'guest',unidentified:true}),/飞书/);
  await service.dispose();
});
test('Real TLS, PCM, Ultra and local tool roundtrip with synthetic providers, no external calls',{timeout:10000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'voice-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','key','-out','cert','-days','1'],{cwd:dir,stdio:'ignore'});
  const token=randomBytes(32).toString('hex');
  const accounts=new Map([[createHash('sha256').update(token).digest('hex'),{tenant:'test',rates}]]);
  const db=ledger(':memory:');
  let turns=0,bytes=0;
  const calls=[],failures=[],received=[];
  const providers={
    createAsr:()=>({async connect(){},append(pcm){bytes+=pcm.length;},close(){}}),
    async *chat({messages}){
      received.push(messages.map(m=>({...m})));
      yield {type:'usage',usage:{prompt_tokens:10,completion_tokens:5,prompt_tokens_details:{cached_tokens:2}}};
      if (++turns===1) yield {type:'tools',calls:[{name:'memory_search',id:'test-call',arguments:'{"query":"sample"}'}]};
      else yield {type:'text',text:'查询到了。'};
    },
    async speak(text,{onPcm}){onPcm(Buffer.alloc(25000,7));}
  };
  const server=voiceService({ledger:db,providers,accounts,tls:{cert:readFileSync(join(dir,'cert')),key:readFileSync(join(dir,'key'))}});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const env={VOICE_CLOUD_URL:'wss://127.0.0.1:'+server.address().port+'/v1/ultra',VOICE_CLOUD_TOKEN:token,VOICE_CLOUD_CA:join(dir,'cert')};
  const dial=cloudConnection(env);
  await assert.rejects(once(dial(),'open'));
  db.credit('test','init',1000000);
  await assert.rejects(once(cloudConnection({...env,VOICE_CLOUD_TOKEN:'0'.repeat(64)})(),'open'));
  const probe=dial(true);
  await once(probe,'open');
  probe.send(Buffer.alloc(960,1));
  assert.deepEqual(readAudio((await once(probe,'message'))[0])[0],Buffer.alloc(960,1));
  probe.close();
  assert.equal(db.recent('test').length,1);
  const audio=[],timings=[];
  const bridge=cloudUltra(env).bridge({
    instructions:'test',inputSampleRate:16000,providerConfig:{apiKey:'DO-NOT-SEND'},sessionKey:'LOCAL',
    tools:[{type:'function',name:'memory_search',description:'read'}],
    onToolCall(call){calls.push(call);bridge.submitToolResult(call.callId,{result:'private fixture'});},
    onError:e=>failures.push(e.message),onAudio:(pcm,meta)=>{audio.push(pcm);timings.push(meta.engineMs);}
  },{speaker:SEEDUPLEX_VOICES.xiaohe});
  t.after(()=>bridge.close());
  assert.doesNotMatch(JSON.stringify(bridge.start),/DO-NOT-SEND|LOCAL/);
  await bridge.connect();
  await assert.rejects(once(dial(),'open'));
  bridge.sendAudio(Buffer.alloc(3200,1));
  write(bridge.ws,{op:'benchmark.speechEnd'});
  bridge.sendUserMessage('test');
  for(let i=0;i<100&&audio.length<14&&!failures.length;i++)await wait(20);
  assert.deepEqual(failures,[]);
  assert.equal(bytes,3200);
  assert.deepEqual(calls,[{callId:'test-call',name:'memory_search',args:{query:'sample'}}]);
  assert.match(JSON.stringify(received.at(-1)),/private fixture/);
  assert.equal(audio[0].length,1920);
  assert.deepEqual(Buffer.concat(audio),Buffer.alloc(25000,7));
  assert.ok(timings.slice(1).every(ms=>ms===undefined));
  assert.ok(timings[0]>=0);
  bridge.close();
  await once(bridge.ws,'close');
  for(let i=0;i<20&&db.recent('test').length<2;i++)await wait(10);
  assert.equal(db.recent('test').length,2);
  const row=db.recent('test')[0];
  assert.doesNotMatch(row.detail,/private fixture|memory_search/);
  assert.equal(JSON.parse(row.detail).usage.receipts,2);
  assert.ok(row.delta<0);

  // Repeat through the actual customer session service. Neither the browser
  // nor the hosted provider chooses a conversation or a task owner.
  const sessionKey='agent:makaron:feishu:direct:ou_fixture';
  const rpc=[],frames=[];
  const gateway={async request(method,params){
    rpc.push({method,params});
    if(method==='tools.catalog')return {groups:[{tools:[{id:'memory_search'}]}]};
    if(method==='tools.invoke')return {ok:true,output:{results:[{snippet:'sample'}]}};
    if(method==='voice.product.task.start')return {taskId:'local-task',runId:'local-run'};
    if(method==='voice.product.task.read')return {taskId:'local-task',runId:'local-run',runs:['local-run'],status:'ok',text:'完成了。'};
    throw Error('Unexpected RPC '+method);
  }};
  let step=0;
  providers.chat=async function*(){
    if(++step===1)yield {type:'tools',calls:[{name:'memory_search',id:'m',arguments:'{"query":"test"}'}]};
    else if(step===2)yield {type:'tools',calls:[{name:'delegate_to_v',id:'d',arguments:'{"question":"整理一份报告"}'}]};
    else yield {type:'text',text:'收到。'};
  };
  class Relay {handleUpgrade(req,socket,head,accept){accept(socket);}close(){}}
  const session=createDirectVoiceService({gateway,wsModule:{WebSocketServer:Relay},ultra:cloudUltra(env),
    nativePlaybackPolicy:'assisted',backendPollMs:1,contentAckTimeoutMs:50,loadContext:async()=>''});
  t.after(()=>session.dispose());
  const r=await session.reserve({model:'ultra',sessionKey,sessionBound:true,actorScoped:true,
    toolIdentity:{openId:'ou_fixture'},gateway,inputPolicy:'native'});
  assert.equal(r.agentYield,true);
  assert.equal(r.localSpeechYield,'pause');
  const client=Object.assign(new EventEmitter(),{readyState:1,
    send(raw){frames.push(JSON.parse(raw));},
    close(){this.readyState=3;this.emit('close');}});
  session.upgrade({},client,Buffer.alloc(0),r.voiceSessionId,r.relayTicket);
  for(let i=0;i<150&&!frames.some(f=>f.type==='ready');i++)await wait(10);
  assert.ok(frames.find(f=>f.type==='ready')?.tools.includes('memory_search'),JSON.stringify(frames).slice(0,220));
  client.emit('message',Buffer.from(JSON.stringify({type:'text',text:'查询并整理一份报告'})),false);
  for(let i=0;i<250&&!rpc.some(x=>x.method==='voice.product.task.read');i++)await wait(10);
  assert.equal(rpc.find(x=>x.method==='tools.invoke')?.params.sessionKey,sessionKey);
  const starts=rpc.filter(x=>x.method==='voice.product.task.start');
  assert.equal(starts.length,1);
  assert.equal(starts[0].params.sessionKey,sessionKey);
  assert.equal(starts[0].params.voiceSessionId,r.voiceSessionId);
  assert.equal(rpc.find(x=>x.method==='voice.product.task.read')?.params.taskId,'local-task');
  await session.close(r.voiceSessionId);
  for(let i=0;i<50&&db.recent('test').length!==3;i++)await wait(10);
  assert.equal(db.recent('test').length,3);
  db.close();
});

test('private hosted phones never admit X even with a permissive catalog and owner flags',async t=>{
  const {createDirectVoiceService}=await import('../lab/realtime-direct-tools/session.mjs');
  let checked=false;
  const gateway={request:async()=>{throw Error('Unexpected call to the workspace');}};
  const ultra={bridge(){throw Error('Unexpected bridge');},nativeWorkspace:true,
    supports:()=>true,check:()=>{checked=true;}};
  const service=createDirectVoiceService({gateway,wsModule:{WebSocketServer:class {close(){}}},ultra});
  t.after(()=>service.dispose());
  assert.equal(service.models().some(m=>m.id==='x'),false);
  await assert.rejects(service.reserve({model:'x',sessionBound:true,actorScoped:true,toolIdentity:{openId:'ou_fixture'},
    sessionKey:'agent:fixture:feishu:direct:ou_fixture',ownerMedia:true,workspaceOwner:true}),/没有这个语音模型/);
  assert.equal(checked,false);
});

test('site catalog, native media, scoped image search, live repricing and key revocation share a single TLS boundary',{timeout:12000},async t=>{
  const {hostedVoice,siteRequest}=await import('../lab/realtime-direct-tools/cloud-connector.mjs');
  const {nexusModel}=await import('../lab/realtime-direct-tools/cloud-wire.mjs');
  const {prices}=await import('../cloud/catalog.mjs');
  const dir=mkdtempSync(join(tmpdir(),'cloud-site-'));
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','key','-out','cert','-days','1'],{cwd:dir,stdio:'ignore'});
  const db=ledger(':memory:');
  const tariff=Object.fromEntries(Object.keys(prices).map(k=>[k,3]));
  const account={tenant:'alpha',name:'Alpha',enabled:true,models:['ultra','seedrealtime','images'],rates:tariff,concurrency:1};
  const {token}=db.create(account);
  const other=db.create({...account,tenant:'beta',models:['grok']});
  let searched=0,spoken='',media=[],failed=false,disabled,received=[];
  const errors=[];
  const mock=(request,open)=>{
    assert.equal(open.voice,'test-voice');
    assert.equal(open.providerConfig,undefined);
    return {connect(){request.onReady();},close(){},sendAudio(pcm){
      request.onTranscript('user','sample',true,undefined,undefined);
      request.onAudio(pcm);
    },sendImage(pcm,{still}){media.push([pcm.length,still]);},holdFrame(pcm){media.push([pcm.length,'hold']);},
    typed(text){spoken=text;return true;},setProactive(on){return on;}};
  };
  const providers={chat:()=>{},speak:()=>{},createAsr:()=>{},ultraModel:nexusModel,
    native:{seedrealtime:mock,grok:mock},search:async query=>{
      searched++;
      if(failed)throw Error('never expose this text');
      return {results:[{title:query}],perSecond:2};
    }};
  const server=voiceService({ledger:db,providers,tls:{cert:readFileSync(join(dir,'cert')),key:readFileSync(join(dir,'key'))}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const env={VOICE_CLOUD_URL:'wss://127.0.0.1:'+server.address().port+'/v1/ultra',VOICE_CLOUD_TOKEN:token,VOICE_CLOUD_CA:join(dir,'cert')};
  const api=siteRequest(env),beta=siteRequest({...env,VOICE_CLOUD_TOKEN:other.token});
  await assert.rejects(api('/api/overview'),/Unknown API/);
  assert.equal((await api('/v1/catalog')).data.funded,false);
  assert.deepEqual((await beta('/v1/catalog')).data.models,['grok']);
  assert.equal((await beta('/v1/images',{query:'test',tenant:'alpha'})).status,403);
  assert.equal((await api('/v1/images',{query:'test'})).status,402);
  db.credit('alpha','trial',5);
  assert.equal((await api('/v1/images',{query:'test'})).status,402);
  assert.equal(searched,0);
  db.credit('alpha','topup',1000);
  const voice=await hostedVoice(env);
  assert.equal(voice.supports('ultra'),true);
  assert.equal(voice.supports('grok'),false);
  providers.ultraModel='unknown';
  assert.equal((await hostedVoice(env)).supports('ultra'),false);
  providers.ultraModel=nexusModel;
  assert.equal((await api('/v1/images',{query:'  '})).status,400);
  const search=await voice.searchImages('fixture');
  assert.equal((await search.json()).results[0].title,'fixture');
  assert.equal(db.balance('alpha'),999);
  failed=true;
  const unavailable=await api('/v1/images',{query:'fixture'});
  assert.equal(unavailable.status,502);
  assert.doesNotMatch(JSON.stringify(unavailable),/never expose/);
  assert.equal(db.balance('alpha'),999);
  assert.equal(db.balance('beta'),0);
  assert.doesNotMatch(JSON.stringify(db.statement('alpha')),/fixture/);
  const warm=voice.preconnect('seedrealtime');
  const options={modelId:'seedrealtime',voice:'test-voice',warm};
  const ended=new Promise(resolve=>{disabled=resolve;});
  const bridge=voice.bridge({instructions:'fixture',inputSampleRate:16000,
    providerConfig:{apiKey:'local-only'},onAudio:pcm=>received.push(pcm),
    onTranscript:(_r,_t,_f,_s,meta={})=>assert.equal(meta.turnId,undefined),
    onError:error=>{errors.push(error.message);disabled();}},options);
  t.after(()=>bridge.close());
  const socket=warm.take();
  if(socket.readyState!==1)await once(socket,'open');
  options.warm={take:()=>socket};
  db.update({...db.profile('alpha'),rates:{...tariff,seedrealtimeIn:50}});
  await bridge.connect();
  assert.equal(db.pending('alpha').length,1);
  bridge.sendAudio(Buffer.alloc(3200,1));
  assert.equal(bridge.sendImage(Buffer.from([255,216,255,217]),{still:true}),true);
  assert.equal(bridge.holdFrame(Buffer.from([255,216,255,217])),true);
  assert.equal(await bridge.sendTypedSpeech('fixture'),true);
  assert.equal(await bridge.setProactive(false),false);
  assert.equal(await bridge.setProactive(true),true);
  assert.equal(spoken,'fixture');
  assert.deepEqual(media,[[4,true],[4,'hold']]);
  assert.deepEqual(Buffer.concat(received),Buffer.alloc(3200,1));
  assert.equal((await api('/v1/catalog')).data.revision,2);
  db.rotate(db.profile('alpha'));
  assert.equal((await api('/v1/catalog')).status,401);
  await ended;
  assert.match(errors[0],/密钥/);
  for(let i=0;i<50&&db.pending('alpha').length;i++)await wait(10);
  const [row]=db.statement('alpha').entries;
  assert.equal(row.kind,'seedrealtime');
  assert.equal(row.detail.usage.frames,2);
  assert.equal(row.detail.revision,2);
  assert.equal(row.detail.qty.seedrealtimeIn,0.1);
  assert.equal(row.delta,-12);
  assert.equal(row.detail.status,'revoked');
  assert.equal(db.balance('alpha'),987);
  assert.equal(db.balance('beta'),0);
  assert.deepEqual(db.pending('alpha'),[]);
});
