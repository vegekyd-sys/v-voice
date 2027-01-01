import {test} from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {createHmac,createHash,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm,symlink,chmod,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {customerWeb,privateChat} from '../lib/customer-web.mjs';
import {feishuConversationPhone} from '../lib/feishu-conversation-directory.mjs';
import {createLiveH5Server} from '../lab/gpt-live-h5/server.mjs';
import {readRelease} from '../lib/release-control.mjs';
import {pathToFileURL} from 'node:url';

const origin='https://voice.example';
const appId='cli_app', owner='ou_account', chat='oc_conversation', phone=feishuConversationPhone('default',chat);
const env={VOICE_DEPLOYMENT:'web-feishu', GPT_LIVE_H5_BASE_PATH:'/voice', GPT_LIVE_H5_PUBLIC_ORIGIN:origin,
  GPT_LIVE_H5_PORT:'26244', VOICE_SITE_SECRET:'1'.repeat(64), FEISHU_APP_ID:appId, FEISHU_APP_SECRET:'private-app-value',V_OWNER_FEISHU_OPEN_ID:owner};

async function directory(t) {
  const dir=await mkdtemp(join(tmpdir(),'v-web-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'directory.json');
  const row={appId,openId:owner,chatId:chat,updatedAt:Date.now()};
  const save=bindings=>writeFile(file, JSON.stringify({version:1,bindings}),{mode:0o600});
  await save([row]);
  return {dir,file,row,save};
}

test('installed mode rejects fixed phone, hardware and untrusted origin overrides',()=>{
  assert.equal(customerWeb({}),null);
  for(const patch of [{VOICE_ENTRIES_FILE:'legacy'},{VOICE_IOS_BINDINGS_FILE:'native'},{VOICE_DEVICES_FILE:'speaker'},
    {RTC_H5_ACCESS_TOKEN:'bearer'},{VOICE_SITE_SECRET:''},{GPT_LIVE_H5_PUBLIC_ORIGIN:'http://remote.example'},
    {GPT_LIVE_H5_PUBLIC_ORIGIN:'https://a.example/suffix'},{GPT_LIVE_H5_PREVIEW:'1'},{FEISHU_APP_SECRET:''}])
    assert.throws(()=>customerWeb({...env,...patch}));
  const web=customerWeb(env);
  assert.equal(web.entries.resolve(new URL(origin)).sessionKey,undefined);
  assert.equal(web.entries.resolve(new URL(origin+'/?phone=tianyi')),null);
  assert.equal(web.isOwner({kind:'dm',actorPrincipal:{openId:owner,appId}}),false);
  assert.equal(web.isOwner({kind:'group',accountId:'default',permissionProfile:'feishu-current',actorPrincipal:{openId:owner,appId}}),false);
  assert.notEqual(web.guestKey,customerWeb({...env,FEISHU_APP_ID:'cli_other'}).guestKey);
});

test('only a private fresh unambiguous locator for the same app and user can suggest a DM',async t=>{
  const {file,row,save}=await directory(t);
  const read=()=>privateChat(file,appId,owner);
  assert.equal(await read(),chat);
  assert.equal(await privateChat(file,appId,'ou_other'),null);
  assert.equal(await privateChat(file,'cli_other',owner),null);
  await symlink(file,file+'.link');assert.equal(await privateChat(file+'.link',appId,owner),null);
  await chmod(file,0o644);assert.equal(await read(),null);await chmod(file,0o600);
  for (const rows of [[row,row],[{...row,updatedAt:0}],[{...row,chatId:'not-a-chat'}]]) {
    await save(rows);assert.equal(await read(),null);
  }
});

async function fixture(t,options={}) {
  const {file,dir}=await directory(t);
  const web=customerWeb({...env,VOICE_PRIVATE_CONVERSATIONS_FILE:file,...options});
  const calls=[],rpc=[],origins=[],cookies=new Map();
  let actor=owner,kind='dm',deny=false;
  if (web.login) Object.assign(web.login,{admissionReuseMs:0,fetchImpl:async url=>{
    origins.push(new URL(url).origin);
    if(url.endsWith('/oauth/token'))return Response.json({code:0,access_token:'server-only',token_type:'Bearer'});
    if(url.endsWith('/user_info'))return Response.json({code:0,data:{open_id:actor,tenant_key:'tenant',name:'林'}});
    if(url.includes('/app_access_token/'))return Response.json({code:0,app_access_token:'app',tenant_access_token:'tenant'});
    return Response.json({code:0,data:{name:'示例群'}});
  }});
  const gateway={ready:true,request:async(method,params)=>{
    rpc.push({method,params});
    if(deny)throw Error('denied');
    assert.equal(method,'voice.feishu.resolve');
    return {accountId:'default',agentId:'makaron',kind,sessionKey:'agent:makaron:feishu:'+(kind==='group'?'group:'+chat:'direct:'+actor)};
  }};
  const directVoice={cloudUltra:options.cloud,
    cloudBoard:()=>options.cloudBoard!==false,cloudSummary:()=>options.cloudSummary!==false,
    cloudImageService:()=>options.photos?'deepseek-images':null,cloudImages:()=>!!options.photos,ultraRecording:true,models:()=>options.cloud?(options.models??[{id:"ultra",available:true}]):[{id:'seeduplex',available:true},{id:'seedrealtime',available:true,directVision:true}],attach(){},
    reserve:async params=>{calls.push(params);return {voiceSessionId:'test-'+calls.length,provider:'seeduplex',relayTicket:'fixture'};},
    cloudReaction:options.cloudReaction,cloudReactions:()=>!!options.cloudReaction,
    close:async()=>{},dispose:async()=>{}};
  const bridge=createLiveH5Server({web,basePath:'/voice',publicOrigin:web.origin,directVoice,gateway,defaultModel:'seeduplex',
    callReportsDirectory:join(dir,'reports'),callSummarize:options.summarize??null,board:{available:true,...options.board},
    boardPhotos:options.photos,enableGrok:!!options.cloud,boardAudience:options.boardAudience??'all',publicTools:true});
  await new Promise(r=>bridge.server.listen(0,'127.0.0.1',r));
  t.after(()=>bridge.dispose());
  const send=(url,body,host=new URL(web.origin).host,headers={})=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:bridge.server.address().port,path:url.startsWith('/voice')?url:'/voice'+url,
      method:body?'POST':'GET',headers:{host,...(body?{origin:web.origin}:{}),...headers,cookie:[...cookies].map(kv=>kv.join('=')).join('; ')}},res=>{
      for (const c of res.headers['set-cookie']??[]) {const [k,...v]=c.split(';')[0].split('=');cookies.set(k,v.join('='));}
      let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,text,headers:res.headers,json:()=>JSON.parse(text)}));
    });
    req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
  async function login(target='') {
    const start=await send('/feishu'+(target?'?oauth=1&phone='+target:''));
    const url=new URL(start.headers.location);
    origins.push(url.origin);
    assert.equal(url.searchParams.get('redirect_uri'),origin+'/voice/feishu/callback');
    const callback=await send('/feishu/callback?code=mock&state='+url.searchParams.get('state'));
    return callback.status===302 ? send(callback.headers.location) : callback;
  }
  return {send,login,bridge,calls,rpc,cookies,origins,setActor:id=>actor=id,group:()=>kind='group',revoke:()=>deny=true};
}

// verify-cloud runs this against the exact same installed files twice with
// different, separately generated private configuration. Never use a real DM.
if(process.env.VOICE_VERIFY_ROLE)test('installed role keeps the OAuth actor, protects the gallery and only submits active cloud reactions',async t=>{
  const dynamic=process.env.VOICE_VERIFY_ROLE==='dynamic',seen=[];
  const f=await fixture(t,{cloud:true,models:[{id:'seeduplex',available:true}],cloudReaction:(...args)=>{
    seen.push(args);return {picture:'listen-3',continuations:['listen-5','evil']};
  }});
  const tag=process.env.VOICE_AGENT_ROLE_SHA256.slice(0,24);
  const file='/assets/poses/'+tag+'/listen-3-512.webp';
  assert.notEqual((await f.send(file)).status,200);
  if(dynamic)assert.notEqual((await f.send('/assets/agent-avatar')).status,200);
  const page=await f.login();
  assert.equal(page.status,200);
  assert.ok(page.text.includes('data-voice-agent="'+(dynamic?'动态助手':'静态助手')+'"'));
  assert.ok(page.text.includes('data-role-id="'+tag+'"'));
  assert.equal(page.text.includes('data-poses=""'),!dynamic);
  assert.doesNotMatch(page.text,/VOICE_AGENT_ROLE|VOICE_CLOUD_REACTION_KEY|\/Users\/|private-app-value|server-only/);
  assert.equal((await f.send('/assets/agent-avatar')).headers['content-type'],dynamic?'image/webp':'image/svg+xml');
  const response=await f.send(file);
  assert.equal(response.status,dynamic?200:404);
  if(dynamic)assert.equal(response.headers['cache-control'],'no-store');
  assert.equal((await f.send(file.replace(tag,'bad'))).status,404);
  const pose=(id,revision=1)=>f.send('/api/avatar?phone='+phone,{voiceSessionId:id,revision,turns:[{role:'user',text:'hello'}],
    tenant:'rogue',slots:['not-a-pose'],url:'remote',apiKey:'rogue'});
  assert.equal((await pose('stale')).status,409);
  const call=await f.send('/api/session?phone='+phone,{model:'seeduplex'});
  assert.equal(call.status,200,call.text);
  const id=call.json().voiceSessionId;
  assert.ok(id);
  assert.equal(f.calls[0].sessionKey,'agent:makaron:feishu:direct:'+owner);
  assert.equal(f.calls[0].toolIdentity.openId,owner);
  assert.equal((await pose('other')).status,409);
  const selected=await pose(id);
  if(dynamic){
    assert.equal(selected.status,200,selected.text);
    assert.equal(selected.json().picture,'listen-3');
    assert.deepEqual(selected.json().continuations,['listen-5']);
    assert.equal(seen[0][0],id);
    assert.equal(seen[0][2].length,51);
    assert.doesNotMatch(JSON.stringify(seen),/rogue|not-a-pose|remote/);
    assert.equal((await pose(id)).status,409);
  }else assert.equal(selected.status,404);
  assert.equal(seen.length,Number(dynamic));
});

test('installed OAuth rechecks the conversation for a previous phone report, board and picture',async t=>{
  const {dir}=await directory(t);
  for(const path of ['relative','/','/here/../there',dir+':'])
    assert.throws(()=>customerWeb({...env,VOICE_PREVIOUS_REPORT_DIRS:path}));
  const hash=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const id=randomUUID(),ownerId=randomUUID(),entry=phone,name='a'.repeat(32)+'.jpg';
  const scope=hash([entry,'agent:makaron:feishu:direct:'+owner,'default','feishu-'+hash([appId,'tenant',owner]).slice(0,32)]);
  const previous=join(dir,'previous'), boardDir=join(previous,'boards',ownerId);
  await mkdir(boardDir,{recursive:true});
  await writeFile(join(previous,id+'.json'),JSON.stringify({id,scope,entry,ownerId,turns:[]}),{mode:0o600});
  await writeFile(join(boardDir,'board.json'),JSON.stringify({v:1,frames:[],photos:{key:name},voiceSessionId:ownerId}));
  await writeFile(join(boardDir,name),'fixture');
  const paths=['','/board','/board-photo'].map(suffix=>'/api/calls/'+id+suffix+'?phone='+phone+'&name='+name);
  const options={cloud:true,VOICE_PREVIOUS_REPORT_DIRS:join(dir,'missing')+':'+previous,board:{canvas(){return null;}}};
  const f=await fixture(t,options);
  await f.login();
  assert.deepEqual((await f.send(paths[0])).json(),{id,turns:[]});
  assert.deepEqual((await f.send(paths[1])).json(),{v:1,frames:[],photos:{key:name}});
  assert.equal((await f.send(paths[2])).text,'fixture');
  assert.equal((await f.send(paths[2].replace(name,'b'.repeat(32)+'.jpg'))).status,404);
  const peer=await fixture(t,options);
  peer.setActor('ou_other');
  await peer.login(phone);
  assert.equal((await peer.send('/api/status?phone='+phone)).status,200);
  for(const path of paths)assert.equal((await peer.send(path)).status,404);
  const unconfigured=await fixture(t,{cloud:true});
  await unconfigured.login();
  assert.equal((await unconfigured.send(paths[0])).status,404);
  f.revoke();
  for(const path of paths)assert.notEqual((await f.send(path)).status,200);
  assert.equal(f.calls.length+peer.calls.length+unconfigured.calls.length,0);
});

test('installed portal link can open an independent site without billing OAuth or a tenant token',async t=>{
  const url='https://billing.example/console/';
  for(const invalid of ['http://billing.example/','https://user@billing.example/','https://billing.example/?session=1',
    url+'#ticket=invalid',url+'admin/','https://billing.example/"','//billing.example/','javascript:alert(0)'])
    assert.throws(()=>customerWeb({...env,VOICE_PORTAL_URL:invalid}));
  assert.throws(()=>customerWeb({...env,VOICE_PORTAL_URL:url,VOICE_PORTAL_SITE_KEY:'1'.repeat(64)}));
  assert.throws(()=>customerWeb({...env,VOICE_PORTAL_URL:url,VOICE_PORTAL_PATH:'/console/'}));
  assert.equal(customerWeb({...env,VOICE_PORTAL_URL:'https://billing.example'}).portalHref,'https://billing.example/');
  assert.equal(customerWeb({...env,VOICE_PORTAL_URL:url}).portal,null);
  const f=await fixture(t,{cloud:true,VOICE_PORTAL_URL:url,V_OWNER_FEISHU_OPEN_ID:''});
  const page=await f.login();
  assert.equal(page.status,200);
  assert.ok(page.text.includes('data-voice-portal="'+url+'"'));
  assert.ok(!page.text.includes('billing.example/console/?'));
  assert.notEqual((await f.send('/portal-owner',{},undefined,{'x-voice-challenge':'n'.repeat(43)})).status,200);
  assert.equal(f.calls.length,0);
});

test('billing OAuth revalidates the site owner without returning the caller identity or opening a phone',async t=>{
  const key='d'.repeat(64);
  const f=await fixture(t,{VOICE_PORTAL_SITE_KEY:key});
  const nonce='n'.repeat(43);
  const sign=(fx,headers)=>fx.send('/portal-owner',{},undefined,{'x-voice-challenge':nonce,...headers});
  assert.equal((await sign(f,{origin:'https://wrong.example'})).status,403);
  assert.equal((await sign(f,{'x-voice-challenge':'x'})).status,400);
  const a=await sign(f);
  assert.equal(a.status,200);
  const state=new URL(a.json().authorize).searchParams.get('state');
  assert.equal(f.cookies.get('__Secure-voice-billing'),state);
  const redirect=await f.send('/feishu/callback?code=mock&state='+state);
  assert.equal(redirect.headers.location,'/console/#feishu');
  const proof=createHmac('sha256',key).update(JSON.stringify(['vvoice-owner-v1',origin,nonce])).digest('hex');
  assert.deepEqual((await sign(f)).json(),{proof});
  f.revoke();
  assert.equal((await sign(f)).status,403);
  assert.equal(f.calls.length,0);
  const other=await fixture(t,{VOICE_PORTAL_SITE_KEY:key});
  other.setActor('ou_other');
  await other.login(phone);
  assert.equal((await sign(other)).status,403);
  assert.equal(other.calls.length,0);
  assert.throws(()=>customerWeb({...env,VOICE_PORTAL_SITE_KEY:key,VOICE_PORTAL_PATH:'//wrong.example'}));
  assert.throws(()=>customerWeb({...env,VOICE_PORTAL_SITE_KEY:key,V_OWNER_FEISHU_OPEN_ID:''}));
});

test('browser OAuth enters exactly the authenticated DM, all calls remain subject to the Gateway',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send('/')).headers.location,'/voice/feishu');
  const page=await f.login();
  assert.equal(page.status,200);assert.match(page.text,/voiceEntryStatus/);
  assert.doesNotMatch(page.text,/private-app-value|server-only|agent:makaron|v_voice_access|testflight\.apple/);
  assert.equal(f.rpc[0].params.voiceActor.actor.openId,owner);
  assert.equal(f.rpc[0].params.voiceActor.actor.chatId,chat);
  const status=(await f.send('/api/status?phone='+phone)).json();
  assert.equal(status.accessContext.mode,'connected');assert.equal(status.board,true);
  assert.equal(status.iosBindingAvailable,false);assert.equal(status.nativeDialVersion,undefined);
  assert.equal(status.directVision,true);assert.equal(status.ultraRecording,true);
  assert.ok(status.models.some(m=>m.id==='seedrealtime'&&m.available));assert.equal(status.conversation.replySync,true);
  const dial=body=>f.send('/api/session?phone='+phone,body);
  assert.equal((await dial({model:'seeduplex',nativeRuntimeVersion:1})).status,400);
  const call=await dial({model:'seeduplex'});
  assert.equal(call.status,200,call.text);
  assert.equal(f.calls[0].actorScoped,true);assert.equal(f.calls[0].ownerMedia,true);
  assert.equal(f.calls[0].sessionKey,'agent:makaron:feishu:direct:'+owner);
  assert.equal(f.calls[0].toolIdentity.openId,owner);assert.equal(f.calls[0].toolIdentity.ownerDm,true);
  assert.equal(f.calls[0].replyTarget.to,owner);
  f.revoke();
  assert.notEqual((await dial({model:'seeduplex'})).status,200);
  assert.equal(f.calls.length,1);
});

test('no account can be inferred from a link, a group or an absent private chat',async t=>{
  const f=await fixture(t);f.setActor('ou_peer');
  const missing=await f.login();
  assert.match(missing.text,/单聊/);assert.equal(f.rpc.length,0);
  assert.equal((await f.send('/api/access',{access:env.VOICE_SITE_SECRET})).status,403);
  assert.equal((await f.send('/?phone=tianyi')).status,404);
  assert.equal((await f.send('/?phone=public')).status,404);
  await f.send('/feishu?guest=1&phone='+phone);
  assert.equal((await f.send('/api/session?phone='+phone,{model:'seeduplex'})).status,403);
  assert.equal(f.calls.length,0);
  f.group();assert.equal((await f.login(phone)).status,200);
  assert.equal((await f.send('/api/session?phone='+phone,{model:'seeduplex'})).status,200);
  assert.equal(f.calls[0].sessionKey,'agent:makaron:feishu:group:'+chat);
  assert.equal(f.calls[0].ownerMedia,undefined);assert.equal(f.calls[0].toolIdentity.openId,'ou_peer');
  assert.equal(f.calls[0].actorScoped,true);assert.equal(f.calls[0].toolIdentity.ownerDm,undefined);
});

test('local browser uses an isolated conversation, exposes no private tools or native routes',async t=>{
  const f=await fixture(t,{GPT_LIVE_H5_PUBLIC_ORIGIN:'http://localhost:26244'});
  assert.equal((await f.send('/')).headers.location,'/voice/?phone=public');
  const page=await f.send('/?phone=public');assert.equal(page.status,200);
  const s=(await f.send('/api/status?phone=public')).json();
  assert.equal(s.ultraRecording,undefined);assert.ok(!s.models.some(m=>m.id==='seedrealtime'));
  assert.equal(s.unidentified,true);assert.equal(s.iosBindingAvailable,false);
  assert.deepEqual(s.accessContext.capabilities,['conversation','show_content']);
  for(const path of ['/?tv=1','/tv-entry.bundle.mjs','/assets/tv-aec/license.js','/ios-shell-release.json','/api/ios-binding','/api/ios-public','/api/page-version',
    '/api/native-board-app','/api/native-board-media','/board-shared/'+'a'.repeat(48)+'.mp4'])
    assert.equal((await f.send(path)).status,404,path);
  assert.equal((await f.send('/',null,'other.example')).status,403);
  assert.equal((await f.send('/api/session?phone=public',{model:'seeduplex'})).status,200);
  assert.equal(f.calls[0].unidentified,true);assert.match(f.calls[0].sessionKey,/^voice:guest:/);
  assert.equal(f.calls[0].toolIdentity,undefined);assert.equal(f.rpc.length,0);
});

test('release control identifies a web package without an iOS shell', async t=>{
  const {dir}=await directory(t);
  const release={commit:'a'.repeat(40),filesSha256:'b'.repeat(64),clients:{web:{node:'web'},feishu:{node:'web'}}};
  await writeFile(join(dir,'manifest.json'),JSON.stringify({schema:'v-voice-web-v1',...release}));
  assert.deepEqual(await readRelease(pathToFileURL(dir+'/')),{commit:release.commit,filesSha256:release.filesSha256,contract:release.clients});
});

test('the installed region is pinned for OAuth and token exchange',async t=>{
  assert.throws(()=>customerWeb({...env,FEISHU_DOMAIN:'other.example'}),/identity provider/);
  const f=await fixture(t,{FEISHU_DOMAIN:'lark'});
  assert.equal((await f.login()).status,200);
  assert.deepEqual(new Set(f.origins),new Set(['https://accounts.larksuite.com','https://open.larksuite.com']));
});

test('in a group even the installation owner has no owner-only grants',async t=>{
  const f=await fixture(t);f.group();
  assert.equal((await f.login(phone)).status,200);
  assert.equal((await f.send('/api/status?phone='+phone)).json().ultraRecording,undefined);
  assert.equal((await f.send('/api/session?phone='+phone,{model:'seeduplex'})).status,200);
  assert.equal(f.calls[0].toolIdentity.ownerDm,undefined);
  assert.equal(f.calls[0].ownerMedia,undefined);
});

test('no call before the installer admits this specific release, even after a restart',async t=>{
  const {dir}=await directory(t);
  const file=join(dir,'admission');
  const f=await fixture(t,{VOICE_ADMISSION_FILE:file,VOICE_RELEASE_NAME:'candidate'});
  assert.equal(f.bridge.serviceReady(),true);
  assert.equal((await f.login()).status,200);
  const call=()=>f.send('/api/session?phone='+phone,{model:'seeduplex'});
  for(const value of [null,'pending candidate\n','ready old\n']) {
    if(value) await writeFile(file,value);
    assert.equal(f.bridge.gatewayFeatures().admitting,false);
    assert.equal((await call()).status,503);
  }
  assert.equal(f.calls.length,0);
  await writeFile(file,'ready candidate\n');
  assert.equal(f.bridge.gatewayFeatures().admitting,true);
  assert.equal((await call()).status,200);
  assert.equal(f.calls.length,1);
});

test('web retains the phone tool policy without installing TV controls',async()=>{
  const phone=await import('../lab/realtime-direct-tools/tool-write-policy.mjs');
  const fleet=await import('../lab/realtime-direct-tools/tv-control-policy.mjs');
  const controls=[{id:'xiaomi-tv_tv_volume'}];
  for(const mediaCliAvailable of [true,false]) {
    const options={mediaCliAvailable};
    const web=phone.writePolicy(controls,options);
    assert.equal(web,fleet.writePolicy([],options));
    assert.equal(fleet.writePolicy(controls,options),fleet.TV_CONTROL_POLICY+web);
    assert.equal(web===phone.DEFAULT_WRITE_POLICY,!mediaCliAvailable);
    assert.doesNotMatch(web,/电视/);
    assert.match(web,/授权.*delegate_to_v/u);
  }
});

test('hosted Ultra without a camera is dialable only in the resolved Feishu session',async t=>{
  const f=await fixture(t,{cloud:true});
  assert.equal((await f.login()).status,200);
  const call=await f.send('/api/session?phone='+phone,{model:'ultra'});
  assert.equal(call.status,200,call.text);
  assert.equal(f.calls[0].actorScoped,true);
  assert.equal(f.calls[0].sessionBound,true);
  assert.equal(f.calls[0].toolIdentity.openId,owner);
  assert.equal(f.calls[0].sessionKey,'agent:makaron:feishu:direct:'+owner);
});

test('a hosted phone reports what verified callers can use, independently of voice model readiness',async t=>{
  const features=async options=>(await fixture(t,{cloud:true,...options})).bridge.gatewayFeatures().voiceCloud;
  const base={models:['ultra'],images:false,board:false,liveBoard:false,summary:false,
    managedBoard:true,managedSummary:true,imageService:null};
  assert.deepEqual(await features({board:{streams:true},cloudBoard:false,cloudSummary:false,summarize:async()=>({})}),
    {...base,managedBoard:false,managedSummary:false});
  assert.deepEqual(await features({board:{available:false}}),base);
  assert.deepEqual(await features({boardAudience:'owner',board:{streams:true}}),base);
  assert.deepEqual(await features({}),{...base,board:true});
  assert.deepEqual(await features({board:{streams:true},summarize:async()=>({})}),
    {...base,board:true,liveBoard:true,summary:true});
});

test('only the active verified phone may see images the director placed on the board',async t=>{
  const seen=[];
  const models=['ultra','seedrealtime','seeduplex','gemini-4-live','grok'].map(id=>
    ({id,available:true,directVision:['seedrealtime','gemini-4-live'].includes(id)}));
  const f=await fixture(t,{cloud:true,models,
    board:{scene:()=>({blocks:[{t:'photo',query:'Paris'}]})},
    photos:{find:async query=>{seen.push(query);return {type:'image/jpeg',bytes:Buffer.from('image'),url:'private-source'};}}});
  const photo=(voiceSessionId,query)=>f.send('/api/page/board-image?phone='+phone,{voiceSessionId,query});
  assert.notEqual((await photo('test-1','Paris')).status,200);
  assert.equal((await f.login()).status,200);
  const status=(await f.send('/api/status?phone='+phone)).json();
  assert.deepEqual(status.models.filter(m=>m.available).map(m=>m.id),models.map(m=>m.id));
  assert.equal(status.directVision,true);
  assert.equal(status.models.find(m=>m.id==='ultra').directVision,false);
  assert.equal(f.bridge.gatewayFeatures().voiceCloud.images,true);
  assert.equal(f.bridge.gatewayFeatures().voiceCloud.imageService,'deepseek-images');
  assert.equal((await f.send('/api/session?phone='+phone,{model:'ultra'})).status,200);
  assert.equal((await photo('wrong-call','Paris')).status,409);
  assert.equal((await photo('test-1','unknown')).status,404);
  const picture=await photo('test-1','Paris');
  assert.equal(picture.status,200,picture.text);
  assert.deepEqual(picture.json(),{type:'image/jpeg',data:Buffer.from('image').toString('base64')});
  assert.deepEqual(seen,['Paris']);
});
