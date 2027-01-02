// Real loopback H5 admission and relay. All media, Gateway and model
// implementations are local fixtures. No microphone or external call.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm,readFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as ws from 'ws';
import {createLiveH5Server} from './server.mjs';
import {createDirectVoiceService} from '../realtime-direct-tools/session.mjs';
import {feishuConversationPhone} from '../../lib/feishu-conversation-directory.mjs';
import {roomResource,packetLoader} from './room/transfer.mjs';

const host='fixture.invalid',origin='https://'+host;
const key=()=>randomBytes(32).toString('base64url');
// Only synthetic strings. The production portrait stays outside this package.
const profile={
  format:1,readings:{wave:{intent:'wave',hands:'one',subject:'neutral'}},
  body:{poses:{still:''},expressions:{},hands:{left:'L',right:'R'},instruction:'visible',words:{absent:'none'}},
  expression:{question:{look:{criteria:{}},gesture:{criteria:{}}},spaceQuestions:{}},
  frames:[0,1].map(()=>({user:'listen',opening:'intro',reply:'reply'}))
};
const guestPhone=feishuConversationPhone('fixture-account','oc_dynamic');
const event={type:'start',ms:0,seq:1,mode:'studio',near:true,edition:'ensemble'};
const pose={v:1,seq:1,phase:'visible',epoch:0,revision:0,hand:'none',pose:'still'};
const direction={glimmer:true,spatial:true,revision:1,turns:[{role:'user',text:'请打个招呼。'},{role:'assistant',text:'好呀。'}],
  partial:false,tone:'bright',studio:{v:1,epoch:0,generation:2,near:true,reduced:false,playing:true,playhead:1,pose:{}}};

async function fixture(t,{publicUltra=true,portal=true,configured=true}={}){
  const access=key(),dir=await mkdtemp(join(tmpdir(),'voice-room-'));
  const journal=join(dir,'studio');
  const gateway={ready:true,request:async(method,args)=>{
    if(method==='tools.catalog')return {groups:[]};
    if(method==='sessions.describe')return {session:{key:args.key,agentId:'makaron'}};
    return {ok:true};
  }};
  const calls=[];
  const directVoice=createDirectVoiceService({gateway,apiKeys:{seedrealtime:'fixture'},
    wsModule:{WebSocketServer:ws.WebSocketServer,WebSocket:class{constructor(){assert.fail('unexpected outbound socket');}}},
    ultra:{createAsr:()=>({connect:async()=>{},append(){},close(){}}),speculateMs:0,
      async *chat(){yield {type:'text',text:'好呀。'};},async speak(_,o){o.onPcm(Buffer.alloc(4800));}}
  });
  const reserve=directVoice.reserve;
  directVoice.reserve=async input=>{
    calls.push({room:input.studioRoom===true,guest:input.unidentified===true,owner:input.ownerMedia===true,
      workspace:input.workspaceOwner===true,model:input.model});
    return reserve(input);
  };
  const portrait=Object.assign(res=>{res.writeHead(200);res.end('1');},{portal,nativeFiles:{'body.br':{length:30,sha256:'c'.repeat(64)}},digest:'a'.repeat(64),profile:configured?profile:null});
  const bridge=createLiveH5Server({gateway,directVoice,basePath:'/voice',publicOrigin:origin,
    accessToken:access,phoneInputPolicy:'native',defaultModel:'ultra',iosPublicEntry:true,
    iosBindingsFile:join(dir,'grants.json'),publicTools:true,
    feishuLogin:{conversations:true,allowUnidentified:true,appId:'cli_fixture',accountId:'fixture-account',appSecret:key(),actors:[]},
    ...(publicUltra?{lessons:{store:{}}}:{}),portrait,studioLogDirectory:journal,
    avatarEvaluate:null,callControlEvaluate:null,callSummarize:null,director:null,
    studioChat:async function*(){yield {type:'text',text:'["wave",78,"left","accent","neutral"]'};}
  });
  await new Promise(r=>bridge.server.listen(0,'127.0.0.1',r));
  const port=bridge.server.address().port,clients=[];
  t.after(async()=>{
    for(const client of clients)client.terminate();
    await bridge.dispose();await rm(dir,{recursive:true,force:true});
  });
  async function send(path,cookie='',body){
    return new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port,path:'/voice'+path,method:body===undefined?'GET':'POST',
        headers:{host,origin,...(cookie?{cookie}:{}),'content-type':'application/json'}},res=>{
        const parts=[];res.on('data',b=>parts.push(b));
        res.on('end',()=>resolve({status:res.statusCode,cookie:(res.headers['set-cookie']??[]).map(v=>v.split(';')[0]).join('; '),
          data:()=>JSON.parse(Buffer.concat(parts).toString())}));
      });
      req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));
    });
  }
  async function device(){
    const provision=await send('/api/ios-public','',{deviceKey:key()});
    assert.equal(provision.status,200);
    const {phone,deviceAccess}=provision.data();
    const auth=await send('/api/ios-binding/access?phone='+phone,'',{deviceAccess});
    assert.equal(auth.status,200);
    return open(phone,auth);
  }
  async function open(phone='',deviceAuth){
    const auth=deviceAuth??(phone?await send(phone==='public'?'/?phone=public':'/feishu?phone='+phone+'&guest=1'):await send('/api/access','',{access}));
    assert.ok(auth.cookie,'admitted visitor');
    const query=phone?'?phone='+encodeURIComponent(phone):'';
    const api=(path,body)=>send('/api/'+path+query,auth.cookie,body);
    const dial=room=>new Promise((resolve,reject)=>{
      const params=new URLSearchParams({dialVersion:deviceAuth?'1':'2',...(deviceAuth?{nativeRuntimeVersion:'1'}:{}),model:'ultra',...(phone?{phone}:{}),...(room?{glimmerRoom:'1'}:{})});
      const socket=new ws.WebSocket('ws://127.0.0.1:'+port+'/voice/api/dial?'+params,{origin,headers:{host,cookie:auth.cookie}});
      clients.push(socket);socket.on('error',reject);
      let reservation;
      socket.on('message',(raw,binary)=>{
        if(binary)return;
        const f=JSON.parse(raw.toString());
        if(f.type==='reservation')reservation=f;
        if(f.type==='ready')resolve(reservation);
        if(['error','dial.error'].includes(f.type))reject(Error('Local dial '+f.type+' '+f.status));
      });
    });
    return {api,dial};
  }
  return {send,open,device,calls,journal};
}

test('room web admission follows the available Ultra catalogue and never adds a guest entitlement',async t=>{
  const f=await fixture(t,{publicUltra:false});
  const owner=await f.open();
  assert.equal((await owner.api('status')).data().glimmerVoice,'ultra');
  const visitor=await f.open('public');
  assert.equal((await visitor.api('status')).data().glimmerPortal,undefined);
  assert.equal((await visitor.api('glimmer/room.mjs')).status,403);
  assert.equal((await visitor.api('session',{model:'ultra',glimmerRoom:true})).status,403);
  assert.equal(f.calls.length,0);
  for(const options of [{portal:false},{configured:false}]){
    const other=await fixture(t,options),entry=await other.open();
    assert.equal((await entry.api('status')).data().glimmer,undefined);
  }
});

test('ordinary web Ultra keeps original audio and cannot create a director or action log',{timeout:10000},async t=>{
  const f=await fixture(t),owner=await f.open();
  const {voiceSessionId,studioBody}=await owner.dial(false);
  assert.equal(studioBody,undefined);
  assert.equal(f.calls[0].room,false);
  assert.equal((await owner.api('avatar',{voiceSessionId,...direction})).status,404);
  assert.equal((await owner.api('studio-body',{voiceSessionId,body:pose})).status,404);
  assert.equal((await owner.api('studio-events',{voiceSessionId,events:[event]})).status,409);
  assert.equal((await owner.api('close',{voiceSessionId})).status,200);
});

for(const [name,entry] of [['personal',''],['Public','public'],['Feishu guest',guestPhone]]){
  test(name+' web Ultra has E9, private actions and immutable call ownership',{timeout:15000},async t=>{
    const f=await fixture(t),a=await f.open(entry),other=await f.open(entry);
    const status=(await a.api('status')).data();
    assert.equal(status.glimmerVoice,'ultra');
    assert.deepEqual([status.glimmerPortal,status.glimmerStudio,status.glimmerJournal,status.glimmerEnsemble],[1,1,1,1]);
    assert.equal((await f.send('/api/glimmer/room.mjs')).status,401);
    assert.equal((await a.api('glimmer/room.mjs')).status,200);
    assert.equal((await a.api('glimmer/speech.mjs')).status,200);
    for(const name of ['scene.mjs','profile.json','manifest.json','studio-director.mjs'])
      assert.equal((await a.api('glimmer/'+name)).status,404);
    assert.equal((await a.api('glimmer/portrait.bin')).status,404);
    const {voiceSessionId,studioBody}=await a.dial(true);
    assert.equal(studioBody,1);
    assert.deepEqual(f.calls[0],{room:true,guest:!!entry,owner:!entry,workspace:false,model:'ultra'});
    assert.equal((await a.api('studio-body',{voiceSessionId,body:pose})).status,200);
    assert.equal((await a.api('avatar',{voiceSessionId,...direction})).status,200);
    const write={voiceSessionId,events:[event]},erase={voiceSessionId,erase:true};
    assert.equal((await other.api('studio-body',{voiceSessionId,body:pose})).status,409);
    assert.equal((await other.api('avatar',{voiceSessionId,...direction})).status,409);
    assert.equal((await other.api('studio-events',write)).status,409);
    assert.equal((await a.api('studio-events',write)).status,200);
    assert.equal((await other.api('studio-events',erase)).status,409);
    const names=await readdir(f.journal);
    assert.equal(names.length,1);
    const row=JSON.parse(await readFile(join(f.journal,names[0]),'utf8'));
    assert.deepEqual(row.event,event);
    assert.equal(JSON.stringify(row).includes(voiceSessionId),false);
    assert.equal((await a.api('studio-events',{voiceSessionId,events:[{...event,seq:2,text:'unwanted'}]})).status,400);
    assert.equal((await a.api('close',{voiceSessionId})).status,200);
    assert.equal((await other.api('studio-events',erase)).status,409);
    assert.equal((await a.api('studio-events',erase)).status,200);
    assert.equal((await a.api('studio-events',write)).status,409);
    assert.equal((await readdir(f.journal)).length,0);
  });
}

test('the room renderer and resumed packets carry only the Voice phone selector',async()=>{
  const base='https://fixture.invalid/voice/api/glimmer/room.mjs?phone=public&retry=3&guest=1';
  assert.equal(roomResource('portal.mjs?try=2',base).search,'?try=2&phone=public');
  const requests=[];
  const load=packetLoader({sizes:{face:1},base,request:async url=>{
    requests.push(url.search);
    if(requests.length===1)throw Error('interrupted transfer');
    return new Response(new Uint8Array([1]),{headers:{'X-Room-Offset':'0'}});
  }});
  await load('face',{signal:new AbortController().signal});
  assert.deepEqual(requests,['?phone=public','?phone=public&piece=0']);
});

test('iOS uses the same Ultra entitlement but an isolated device owner for the director and the journal',async t=>{
  const f=await fixture(t),a=await f.device(),other=await f.device();
  const status=(await a.api('status')).data();
  assert.equal(status.glimmerPortal,undefined);
  assert.equal(status.nativeScene?.model,'ultra');
  assert.equal(status.nativeScene?.journal,true);
  assert.equal(status.nativeScene.assets['body.br'].length,30);
  assert.equal((await a.api('glimmer/room.mjs')).status,200);
  assert.equal((await a.api('glimmer/profile.json')).status,404);
  assert.equal((await a.api('glimmer/manifest.json')).status,404);
  const {voiceSessionId,studioBody}=await a.dial(true);
  assert.equal(studioBody,1);
  assert.deepEqual(f.calls[0],{room:true,guest:true,owner:false,workspace:false,model:'ultra'});
  for(const [route,body] of [['avatar',direction],['page/studio-work',{tasks:['pending']}],['page/studio-body',{body:pose}],['page/studio-events',{events:[event]}]]){
    assert.equal((await other.api(route,{voiceSessionId,...body})).status,409,route);
    assert.equal((await a.api(route,{voiceSessionId,...body})).status,200,route);
  }
  assert.equal((await a.api('close',{voiceSessionId})).status,200);
  assert.equal((await other.api('page/studio-events',{voiceSessionId,erase:true})).status,409);
  assert.equal((await a.api('page/studio-events',{voiceSessionId,erase:true})).status,200);
});
test('iOS ordinary Ultra and entries without Ultra stay outside the room',async t=>{
  const f=await fixture(t),a=await f.device();
  const {voiceSessionId,studioBody}=await a.dial(false);
  assert.equal(studioBody,undefined);
  assert.equal(f.calls[0].room,false);
  assert.equal((await a.api('page/studio-events',{voiceSessionId,events:[event]})).status,409);
  assert.equal((await a.api('close',{voiceSessionId})).status,200);
  const missing=await fixture(t,{publicUltra:false}),entry=await missing.device();
  assert.equal((await entry.api('status')).data().nativeScene,undefined);
  assert.notEqual((await entry.api('glimmer/face.br')).status,200);
});
