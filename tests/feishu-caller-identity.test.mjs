import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {createLiveH5Server} from '../lab/gpt-live-h5/server.mjs';
import {feishuConversationPhone} from '../lib/feishu-conversation-directory.mjs';
import {connectFeishuClient} from '../lab/gpt-live-h5/feishu-client-login.mjs';
import WebSocket from 'ws';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createIosBindings} from '../lib/ios-bindings.mjs';

const phone=feishuConversationPhone('lab','oc_groupa');
const group={id:'feishu-group-fixture',agentId:'makaron',sessionKey:'agent:makaron:feishu:group:oc_groupa',accountId:'cli_fixture',kind:'group',callerId:'tianyi',permissionProfile:'personal-tianyi',accessToken:'group-only-token'.repeat(4)};
const dm={...group,id:'feishu-dm-fixture',kind:'dm',sessionKey:'agent:makaron:feishu:direct:ou_alice',accessToken:'dm-only-token'.repeat(4)};
async function fixture(t,{file,ownerPhone=false,legacyEntries=[],extra={},models=[{id:'seeduplex',available:true},{id:'grok',available:true}],frames=[],lenders=[]}={}) {
 let subject={open_id:'ou_alice',tenant_key:'fixture',name:'Alice Fixture'},reject=false,n=0;
 const calls=[],reservations=[],providerCalls=[];
 const gateway={request:async(method,p)=>{
  calls.push({method,p});
  if(method==='voice.feishu.resolve'){
   if(reject)throw Object.assign(Error('denied'),{details:{reason:'conversation_membership_required'}});
   return {sessionKey:group.sessionKey,agentId:'makaron',accountId:'lab',kind:'group'};
  }
  if(method==='sessions.describe')return {session:{key:p.key,agentId:'makaron'}};
  if(method==='talk.client.create')return {voiceSessionId:'gpt-'+(++n),model:'gpt-live-1-codex',transport:'webrtc',offerUrl:'/plugins/openai/realtime/calls',clientSecret:'private-fixture'};
  return {ok:true};
 }};
 const server=createLiveH5Server({...extra,enableGrok:true,gateway,iosBindingsFile:file,publicOrigin:'https://voice.example',basePath:'/voice',accessToken:'private-fixture-token'.repeat(4),conversationEntries:[group,ownerPhone?{...dm,nativeChatId:'oc_dmalice'}:dm,...legacyEntries],
  directVoice:{models:()=>models,useFrameLender:fn=>lenders.push(fn),sendImage:(id,bytes)=>{frames.push({id,bytes});return true;},reserve:async p=>{reservations.push(p);return {voiceSessionId:'fixture-call-'+(++n),relayTicket:'fixture',provider:p.model};},attach:()=>true,close:async()=>{},dispose:async()=>{}},
  feishuLogin:{appId:'cli_fixture',appSecret:'fixture-private-secret',accountId:'lab',conversations:true,allowUnidentified:true,admissionReuseMs:0,
   actors:[{openId:'ou_alice',tenantKey:'fixture',callerId:'tianyi',defaultPhoneId:dm.id,phoneIds:[group.id,dm.id,...legacyEntries.map(x=>x.id)]}],
   fetchImpl:async(url,init)=>{
    providerCalls.push({url,body:init?.body});
    if(url.includes('/app_access_token/'))return Response.json({code:0,app_access_token:'private-app-token',tenant_access_token:'private-tenant-token',expire:7200});
    if(url.includes('/im/v1/chats/'))return Response.json({code:0,data:{name:'真实群名称'}});
    if(url.endsWith('/access_token'))return Response.json({code:0,data:{access_token:'private-user-token',...subject}});
    if(url.endsWith('/token'))return Response.json({code:0,access_token:'private-user-token',token_type:'Bearer'});
    return Response.json({code:0,data:subject});
   }}});
 await new Promise(r=>server.server.listen(0,'127.0.0.1',r));t.after(()=>server.dispose());
 const jar=new Map();
 const send=(path,{body,ua='',cookies,origin='https://voice.example'}={})=>new Promise((resolve,reject)=>{
  const req=request({host:'127.0.0.1',port:server.server.address().port,path,method:body?'POST':'GET',headers:{host:'voice.example',origin,'user-agent':ua,cookie:cookies??[...jar].map(([k,v])=>k+'='+v).join('; '),'content-type':'application/json'}},res=>{
   for(const item of res.headers['set-cookie']??[]){const raw=item.split(';')[0],at=raw.indexOf('=');jar.set(raw.slice(0,at),raw.slice(at+1));}
   let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text,json:()=>JSON.parse(text)}));
  });req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
 });
 const clientLogin=async()=>{
  const entry=await send('/voice/feishu?phone='+phone,{ua:'Lark/7.0'});assert.equal(entry.status,302);assert.equal(entry.headers.location,'/voice/feishu/callback?phone='+phone);
  const page=await send(entry.headers.location,{ua:'Lark/7.0'});assert.equal(page.status,200);assert.match(page.text,/<title>和 V 通话<\/title>/);assert.doesNotMatch(page.text,/正在识别当前飞书账号/);assert.match(page.text,/<base href="\/voice\/">/);
  const state=JSON.parse(page.text.match(/id="login-config">(.*?)<\/script>/s)[1]).state;
  const finish=await send('/voice/feishu/client-login',{body:{state,code:'valid-code',name:'Forged Tianyi',callerId:'tianyi'}});
  assert.equal(finish.status,200);return {state,location:finish.json().location,status:finish.json().status};
 };
 return {send,jar,calls,reservations,providerCalls,clientLogin,port:server.server.address().port,setSubject:s=>subject=s,setDenied:v=>reject=v};
}

test('dynamic group URLs use current account identity, including switching accounts in one browser',async t=>{
 const f=await fixture(t);
 const personal=await f.send('/voice/feishu?phone='+dm.id);assert.match(personal.headers.location,/accounts.feishu.cn/);
 for(const [open_id,name] of [['ou_alice','Alice Fixture'],['ou_bob','Bob Fixture']]){
  f.setSubject({open_id,tenant_key:'fixture',name,email:'never-retain@example.com'});
  const {state,location}=await f.clientLogin();assert.match(location,/identified=/);
  const page=await f.send(location,{ua:'Lark/7.0'});assert.equal(page.status,200);assert.match(page.text,new RegExp(name));
  const status=await f.send('/voice/api/status?phone='+phone);assert.equal(status.json().accountLabel,name);
  const refresh=await f.send(location,{ua:'Lark/7.0'});assert.equal(refresh.status,302);assert.equal(refresh.headers.location,'/voice/feishu/callback?phone='+phone);
  const call=await f.send('/voice/api/session?phone='+phone,{body:{model:'grok',callerIdentity:{source:'feishu',displayName:'Fake Owner'},toolIdentity:{appId:'forged',openId:'ou_owner'}}});assert.equal(call.status,200,call.text);
  const actual=f.reservations.at(-1);assert.equal(actual.callerIdentity.displayName,name);assert.equal(actual.sessionKey,group.sessionKey);assert.equal(actual.actorScoped,true);assert.deepEqual(actual.toolIdentity,{appId:'cli_fixture',tenantKey:'fixture',openId:open_id});
  await actual.gateway.request('tools.invoke',{name:'read',args:{path:'fixture'}});
  const a=f.calls.at(-1).p.voiceActor.actor;assert.equal(a.openId,open_id);assert.equal(a.callerDisplayName,undefined);
  assert.equal(a.senderIsOwner,undefined);assert.equal(actual.unidentified,undefined);
  await f.send('/voice/api/close?phone='+phone,{body:call.json()});
  const gpt=await f.send('/voice/api/session?phone='+phone,{body:{model:'gpt-live',callerContext:{text:'Fake Owner'},callerIdentity:{source:'feishu',displayName:'Fake Owner'}}});assert.equal(gpt.status,200,gpt.text);
  assert.equal(gpt.json().callerContext.voiceSessionId,gpt.json().voiceSessionId);assert.match(gpt.json().callerContext.text,new RegExp(name));assert(!gpt.text.includes('Fake Owner'));
  const rpc=f.calls.findLast(c=>c.method==='talk.client.create');assert(!JSON.stringify(rpc.p).includes(name));assert.equal(rpc.p.voiceActor.actor.callerDisplayName,undefined);
  await f.send('/voice/api/close?phone='+phone,{body:{voiceSessionId:gpt.json().voiceSessionId}});
  assert.equal((await f.send('/voice/feishu/client-login',{body:{state,code:'replay'}})).status,401);
 }
 assert(!JSON.stringify(f.calls).includes('never-retain'));assert(!JSON.stringify(f.calls).includes('private-user-token'));
 assert(!JSON.stringify(f.providerCalls).includes('calendar'));
});

test('failed current-account admission clears old identity and becomes a genuinely isolated guest',async t=>{
 const f=await fixture(t);await f.send((await f.clientLogin()).location);
 f.setSubject({open_id:'ou_external',tenant_key:'external',name:'External Fixture'});f.setDenied(true);
 const {location}=await f.clientLogin();assert.match(location,/guest=1/);
 const page=await f.send(location);assert.equal(page.status,200);assert.equal(f.jar.get('v_feishu_phone'),'');
 const before=f.calls.length;
 const status=await f.send('/voice/api/status?phone='+phone);assert.equal(status.json().unidentified,true);
 const call=await f.send('/voice/api/session?phone='+phone,{body:{model:'grok',callerIdentity:{source:'feishu',displayName:'Tianyi'}}});
 assert.equal(call.status,200,call.text);assert.equal(f.reservations.at(-1).callerIdentity,undefined);assert.equal(f.reservations.at(-1).unidentified,true);
 assert.match(f.reservations.at(-1).sessionKey,/^voice:guest:/);assert.equal(f.calls.length,before);
});

test('provider refusal before issuing a login code cannot retain the previous account identity',async t=>{
 const f=await fixture(t);await f.send((await f.clientLogin()).location);
 assert.equal((await f.send('/voice/api/status?phone='+phone)).json().accountLabel,'Alice Fixture');
 const page=await f.send('/voice/feishu/callback?phone='+phone,{ua:'Lark'});
 const state=JSON.parse(page.text.match(/id="login-config">(.*?)<\/script>/s)[1]).state;
 const gatewayBefore=f.calls.length,providerBefore=f.providerCalls.length;
 // External self-built-app users cannot obtain a user token. Exercise the
 // no-code failure boundary, not a fictional successful external OAuth grant.
 const finish=await f.send('/voice/feishu/client-login',{body:{state,failure:{code:20027},name:'Forged Owner',openId:'ou_alice'}});
 assert.equal(finish.status,200);assert.equal(finish.json().status.unidentified,true);
 assert.equal(f.jar.get('v_feishu_phone'),'');
 assert.equal(finish.json().status.accountLabel,undefined);
 assert.equal(f.providerCalls.length,providerBefore);
 const call=await f.send('/voice/api/session?phone='+phone,{body:{model:'grok',callerIdentity:{source:'feishu',displayName:'Alice Fixture'}}});
 assert.equal(call.status,200,call.text);
 const actual=f.reservations.at(-1);
 assert.equal(actual.callerIdentity,undefined);assert.equal(actual.toolIdentity,undefined);
 assert.equal(actual.unidentified,true);assert.match(actual.sessionKey,/^voice:guest:/);
 assert.equal(f.calls.length,gatewayBefore);
 await f.send('/voice/api/close?phone='+phone,{body:call.json()});
});

test('client login rejects foreign origins, stolen state and excess payload without making provider calls',async t=>{
 const f=await fixture(t);const start=await f.send('/voice/feishu/callback?phone='+phone,{ua:'Lark'});
 const state=JSON.parse(start.text.match(/id="login-config">(.*?)<\/script>/s)[1]).state;
 assert.equal((await f.send('/voice/feishu/client-login',{body:{state,code:'stolen'},cookies:''})).status,401);
 assert.equal((await f.send('/voice/feishu/client-login',{body:{state,code:'stolen'},origin:'https://elsewhere.example'})).status,403);
 assert.equal((await f.send('/voice/feishu/client-login',{body:{state,code:'x'.repeat(5000)}})).status,413);
 assert.equal(f.providerCalls.length,0);
});

test('identity entry exchanges once, reuses provider basic identity and consumes one admitted handoff',async t=>{
 const f=await fixture(t);
 for(let i=0;i<2;i++){
  const before=f.calls.filter(c=>c.method==='voice.feishu.resolve').length;
  const {location}=await f.clientLogin();
  const page=await f.send(location,{ua:'Lark'});assert.equal(page.status,200);
  // A second entry is shown as the remembered caller (one admission) while
  // Feishu is asked again in the background (a second one; reuse is off here).
  assert.equal(f.calls.filter(c=>c.method==='voice.feishu.resolve').length-before,i===0?1:2);
  assert.match(page.text,/Alice Fixture/);
 }
 assert.equal(f.providerCalls.filter(c=>c.url.includes('/app_access_token/')).length,1);
 assert.equal(f.providerCalls.filter(c=>c.url.endsWith('/access_token')).length,2);
 assert.equal(f.providerCalls.filter(c=>c.url.endsWith('/user_info')).length,0);
 assert.equal(f.providerCalls.filter(c=>c.url.includes('/im/v1/chats/')).length,1);
 assert.equal((await f.send('/voice/api/status?phone='+phone)).json().conversation.name,'真实群名称');
});

test('dynamic group iOS handoff retains verified actor without OAuth cookie and revokes across device APIs',async t=>{
 const f=await fixture(t);await f.send((await f.clientLogin()).location,{ua:'Lark'});
 const browser=[...f.jar].map(([k,v])=>k+'='+v).join('; '),path='/voice/api/';
 const status=await f.send(path+'status?phone='+phone);assert.equal(status.json().iosBindingAvailable,true);
 const issued=await f.send(path+'ios-binding?phone='+phone,{body:{}});assert.equal(issued.status,200,issued.text);
 const link=new URL(issued.json().bindingUrl),devicePhone=link.searchParams.get('phone');
 assert.match(devicePhone,/^ios-[a-f0-9]{40}$/);
 const token=new URLSearchParams(link.hash.slice(1)).get('bind');
 const redeemed=await f.send(path+'ios-binding/redeem?phone='+devicePhone,{cookies:'',body:{token}});assert.equal(redeemed.status,200,redeemed.text);
 assert.equal((await f.send(path+'ios-binding/redeem?phone='+devicePhone,{cookies:'',body:{token}})).status,401);
 const deviceAccess=redeemed.json().deviceAccess;
 const access=await f.send(path+'ios-binding/access?phone='+devicePhone,{cookies:'',body:{deviceAccess}});assert.equal(access.status,200,access.text);
 const cookie=access.headers['set-cookie'][0].split(';')[0];assert.match(cookie,/^v_voice_ios-/);
 assert(!cookie.includes('ou_alice'));
 const state=await f.send(path+'status?phone='+devicePhone,{cookies:cookie});assert.equal(state.status,200,state.text);assert.equal(state.json().accountLabel,'Alice Fixture');
 const call=await f.send(path+'session?phone='+devicePhone,{cookies:cookie,body:{model:'grok'}});assert.equal(call.status,200,call.text);
 await f.reservations.at(-1).gateway.request('tools.catalog',{});
 assert.equal(f.calls.at(-1).p.voiceActor.actor.openId,'ou_alice');
 await f.send(path+'close?phone='+devicePhone,{cookies:cookie,body:call.json()});
 const fast=await new Promise((resolve,reject)=>{
  const ws=new WebSocket(`ws://127.0.0.1:${f.port}/voice/api/dial?phone=${devicePhone}&model=grok&nativeRuntimeVersion=1&dialVersion=1`,{headers:{host:'voice.example',origin:'https://voice.example',cookie}});
  const timer=setTimeout(()=>{ws.terminate();reject(Error('device dial fixture timed out'));},2000);
  ws.on('error',reject);ws.on('message',raw=>{clearTimeout(timer);ws.close();resolve(JSON.parse(raw));});
 });
 assert.equal(fast.type,'reservation');
 await f.send(path+'close?phone='+devicePhone,{cookies:cookie,body:{voiceSessionId:fast.voiceSessionId}});
 assert.equal((await f.send(path+'ios-binding?phone='+phone,{cookies:cookie,body:{}})).status,403);
 f.setSubject({open_id:'ou_bob',tenant_key:'fixture',name:'Bob Fixture'});const switched=await f.clientLogin();await f.send(switched.location,{ua:'Lark'});
 const mixedCookies=[...f.jar].map(([k,v])=>k+'='+v).join('; ');
 const switchedStatus=await f.send(path+'status?phone='+phone,{cookies:mixedCookies});assert.equal(switchedStatus.json().accountLabel,'Bob Fixture','old device cookie cannot override fresh browser identity');
 assert.equal((await f.send(path+'ios-binding/access?phone='+feishuConversationPhone('lab','oc_other'),{cookies:'',body:{deviceAccess}})).status,401);
 const list=await f.send(path+'ios-binding?phone='+phone,{cookies:browser});assert.equal(list.json().devices.length,1);
 const revoked=await f.send(path+'ios-binding/revoke?phone='+phone,{cookies:browser,body:{deviceId:list.json().devices[0].id}});assert.equal(revoked.status,200);
 assert.equal((await f.send(path+'status?phone='+devicePhone,{cookies:cookie})).status,401);
 assert.equal((await f.send(path+'ios-binding/access?phone='+devicePhone,{cookies:'',body:{deviceAccess}})).status,401);
});

function clientFixture({mode='success',userAgent='Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Lark/7.30.0'}={}) {
 const locations=[],requests=[],elements={guest:{addEventListener(_,f){this.click=f;}},status:{}},timers=[],scripts=[];
 let sdkOptions;
 const window={navigator:{userAgent},location:{replace:x=>locations.push(x)},h5sdk:{error(){},ready:f=>f()},tt:{requestAccess:args=>{sdkOptions=args;if(mode==='success')args.success({code:'client-code'});else if(mode==='failure')args.fail({errno:20027});}}};
 const document={getElementById:id=>elements[id],createElement:()=>({}),head:{append:script=>{scripts.push(script);if(mode==='load-failure')script.onerror();else script.onload();}}};
 const result=connectFeishuClient({config:{appId:'cli_fixture',state:'nonce',endpoint:'/voice/feishu/client-login',guest:'/voice/feishu?guest=1'},window,document,
  fetch:async(url,init)=>{requests.push({url,init});return {ok:true,json:async()=>({status:JSON.parse(init.body).code?{ready:true,accountLabel:'Alice Fixture'}:{ready:true,unidentified:true}})};},setTimer:f=>{timers.push(f);return 1;},clearTimer:()=>{}});
 return {locations,requests,elements,timers,scripts,result,get sdkOptions(){return sdkOptions;}};
}

test('client SDK confirms identity in the phone page without navigation',async()=>{
 const f=clientFixture();await new Promise(r=>setImmediate(r));
 assert.deepEqual(f.sdkOptions.scopeList,[]);assert.equal(f.sdkOptions.appID,'cli_fixture');
 assert.deepEqual(JSON.parse(f.requests[0].init.body),{state:'nonce',code:'client-code'});
 assert.deepEqual(await f.result.ready,{ready:true,accountLabel:'Alice Fixture'});assert.deepEqual(f.locations,[]);
 f.timers[0]();assert.equal(f.locations.length,0);
});
test('SDK denial, loading failure and timeout stay in the phone page as a guest',async()=>{
 for(const mode of ['failure','load-failure','timeout']){
  const f=clientFixture({mode});if(mode==='timeout')f.timers[0]();
  assert.deepEqual(await f.result.ready,{ready:true,unidentified:true});assert.deepEqual(f.locations,[]);assert.equal(f.requests.length,1);assert.ok(JSON.parse(f.requests[0].init.body).failure);
 }
});

test('a Feishu desktop conversation tab skips the SDK it never gets and reports why',async()=>{
 const f=clientFixture({userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/147.0.0.0 Safari/537.36 Lark/8.9.7 LarkLocale/zh_CN Electron/Native'});
 assert.deepEqual(await f.result.ready,{ready:true,unidentified:true});
 assert.equal(f.scripts.length,0);assert.equal(f.sdkOptions,undefined);
 assert.deepEqual(JSON.parse(f.requests[0].init.body),{state:'nonce',failure:{code:null,step:'desktop-tab'}});
});
test('a Feishu desktop web window still signs in through the SDK',async()=>{
 const f=clientFixture({userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/147.0.0.0 Safari/537.36 Lark/8.9.7 LarkLocale/zh_CN Electron/Native WebApp/window SuperApp'});
 await new Promise(r=>setImmediate(r));
 assert.equal(f.scripts.length,1);assert.deepEqual(JSON.parse(f.requests[0].init.body),{state:'nonce',code:'client-code'});
});

test('production-shaped App-ID legacy grants work through both URLs and share management with canonical grants',async t=>{
 const dir=await mkdtemp(tmpdir()+'/voice-legacy-bridge-');t.after(()=>rm(dir,{recursive:true,force:true}));const file=dir+'/devices.json';
 const principal={type:'feishu',tenantKey:'fixture',openId:'ou_alice',callerId:'tianyi'};
 const old=createIosBindings({file,basePath:'/voice',publicOrigin:'https://voice.example',permits:()=>true});
 const link=old.issue(group,principal),token=new URLSearchParams(new URL(link.bindingUrl).hash.slice(1)).get('bind');
 const grant=await old.redeem(group,token);let oldCookie;
 const saved=JSON.parse(await readFile(file,'utf8'));for(const row of saved.grants){delete row.phoneAlias;delete row.fixedMapping;}await writeFile(file,JSON.stringify(saved));
 const legacy=createIosBindings({file,basePath:'/voice',publicOrigin:'https://voice.example',permits:()=>true});
 legacy.authorize(group,grant.deviceAccess,{setHeader:(_,v)=>{oldCookie=v.split(';')[0];}});
 const f=await fixture(t,{file,ownerPhone:true});
 for(const id of [group.id,phone]){
  const status=await f.send('/voice/api/status?phone='+id,{cookies:oldCookie});assert.equal(status.status,200,status.text);assert.equal(status.json().unidentified,undefined);
  const access=await f.send('/voice/api/ios-binding/access?phone='+id,{cookies:'',body:{deviceAccess:grant.deviceAccess}});assert.equal(access.status,200,access.text);
  const call=await f.send('/voice/api/session?phone='+id,{cookies:oldCookie,body:{model:'grok'}});assert.equal(call.status,200,call.text);
  const actual=f.reservations.at(-1);assert.equal(actual.sessionKey,group.sessionKey);
  assert.equal(actual.groupPhone?.ownerKey,dm.sessionKey);
  if(id===phone){assert.equal(actual.actorScoped,true);assert.deepEqual(actual.toolIdentity,{appId:'cli_fixture',tenantKey:'fixture',openId:'ou_alice'});await actual.gateway.request('tools.catalog',{});assert.equal(f.calls.at(-1).p.voiceActor.actor.openId,'ou_alice');}
  else {assert.equal(actual.toolIdentity,undefined);assert.equal(status.json().accessContext.entryKind,'fixed');}
  await f.send('/voice/api/close?phone='+id,{cookies:oldCookie,body:call.json()});
  if(id!==group.id)continue;
  const native=await new Promise((resolve,reject)=>{const ws=new WebSocket(`ws://127.0.0.1:${f.port}/voice/api/dial?phone=${id}&model=grok&nativeRuntimeVersion=1&dialVersion=1`,{headers:{host:'voice.example',origin:'https://voice.example',cookie:oldCookie}});const timer=setTimeout(()=>{ws.terminate();reject(Error('legacy native dial timed out'));},2000);ws.on('error',reject);ws.on('message',raw=>{clearTimeout(timer);ws.close();resolve(JSON.parse(raw));});});
  assert.equal(native.type,'reservation');assert.equal(f.reservations.at(-1).sessionKey,group.sessionKey);
  assert.equal(f.reservations.at(-1).groupPhone?.ownerKey,dm.sessionKey);
  await f.send('/voice/api/close?phone='+id,{cookies:oldCookie,body:{voiceSessionId:native.voiceSessionId}});
 }
 await f.clientLogin();
 const before=await f.send('/voice/api/ios-binding?phone='+phone);assert.equal(before.json().devices.length,1);
 assert.deepEqual((await f.send('/voice/api/ios-binding?phone='+group.id)).json().devices,before.json().devices);
 const fresh=await f.send('/voice/api/ios-binding?phone='+group.id,{body:{displayName:'Forged Owner',openId:'ou_other'}});assert.equal(fresh.status,200);
 // The installed App may keep the original saved grant; it now sees the
 // verified name without acquiring a browser OAuth cookie or extending expiry.
 assert.equal((await f.send('/voice/api/status?phone='+phone,{cookies:oldCookie})).json().accountLabel,'Alice Fixture');
 for(const model of ['grok','seeduplex','gpt-live']){
  const call=await f.send('/voice/api/session?phone='+phone,{cookies:oldCookie,body:{model}});assert.equal(call.status,200,call.text);
  if(model==='gpt-live')assert.match(call.json().callerContext.text,/Alice Fixture/);
  else assert.equal(f.reservations.at(-1).callerIdentity.displayName,'Alice Fixture');
  await f.send('/voice/api/close?phone='+phone,{cookies:oldCookie,body:call.json()});
 }
 const refreshed=JSON.parse(await readFile(file,'utf8')).grants[0];assert.equal(refreshed.principal.displayName,'Alice Fixture');assert.equal(refreshed.principal.openId,'ou_alice');assert.equal(refreshed.expiresAt,saved.grants[0].expiresAt);
 const native=new URL(fresh.json().bindingUrl);assert.match(native.searchParams.get('phone'),/^ios-[a-f0-9]{40}$/);
 const newGrant=await f.send('/voice/api/ios-binding/redeem?phone='+native.searchParams.get('phone'),{cookies:'',body:{token:new URLSearchParams(native.hash.slice(1)).get('bind')}});assert.equal(newGrant.status,200,newGrant.text);
 assert.equal((await f.send('/voice/api/ios-binding?phone='+phone)).json().devices.length,1,'new fixed grants are not dynamic-account grants');
 assert.equal((await f.send('/voice/api/ios-binding?phone='+group.id)).json().devices.length,2);
 const revoked=await f.send('/voice/api/ios-binding/revoke?phone='+group.id,{body:{deviceId:before.json().devices[0].id}});assert.equal(revoked.status,200);
 assert.equal((await f.send('/voice/api/status?phone='+phone,{cookies:oldCookie})).status,401);
});

test('iOS rebind from guest to Feishu and between accounts cannot reuse the prior native destination',async t=>{
 const f=await fixture(t),devices=[];
 await f.send('/voice/feishu?phone='+phone+'&guest=1');
 for(const subject of [null,{open_id:'ou_alice',tenant_key:'fixture',name:'Alice Fixture'},{open_id:'ou_bob',tenant_key:'fixture',name:'Bob Fixture'}]){
  if(subject){f.setSubject(subject);await f.send((await f.clientLogin()).location);}
  const issued=await f.send('/voice/api/ios-binding?phone='+phone,{body:{}});assert.equal(issued.status,200,issued.text);
  const url=new URL(issued.json().bindingUrl),alias=url.searchParams.get('phone');
  assert(!devices.some(d=>d.alias===alias),'installed App must redeem when identity changes');
  const redeemed=await f.send('/voice/api/ios-binding/redeem?phone='+alias,{cookies:'',body:{token:new URLSearchParams(url.hash.slice(1)).get('bind')}});assert.equal(redeemed.status,200,redeemed.text);
  const access=await f.send('/voice/api/ios-binding/access?phone='+alias,{cookies:'',body:{deviceAccess:redeemed.json().deviceAccess}});assert.equal(access.status,200,access.text);
  const cookie=access.headers['set-cookie'][0].split(';')[0];assert(cookie.startsWith('v_voice_'+alias+'='),'cookie must match native URL validation');
  devices.push({alias,cookie,name:subject?.name});
 }
 for(const {alias,cookie,name} of devices){
  const status=await f.send('/voice/api/status?phone='+alias,{cookies:cookie});assert.equal(status.status,200,status.text);assert.equal(status.json().accountLabel,name);assert.equal(status.json().unidentified,name?undefined:true);
 }
});

test('guest iOS binding retains the guest conversation and never acquires a Feishu identity',async t=>{
 const f=await fixture(t);await f.send('/voice/feishu?phone='+phone+'&guest=1');
 const issued=await f.send('/voice/api/ios-binding?phone='+phone,{body:{}});assert.equal(issued.status,200,issued.text);
 const link=new URL(issued.json().bindingUrl),alias=link.searchParams.get('phone');
 const grant=await f.send('/voice/api/ios-binding/redeem?phone='+alias,{cookies:'',body:{token:new URLSearchParams(link.hash.slice(1)).get('bind')}});assert.equal(grant.status,200,grant.text);
 const access=await f.send('/voice/api/ios-binding/access?phone='+alias,{cookies:'',body:{deviceAccess:grant.json().deviceAccess}});assert.equal(access.status,200,access.text);
 const cookie=access.headers['set-cookie'][0].split(';')[0];
 const status=await f.send('/voice/api/status?phone='+alias,{cookies:cookie});assert.equal(status.json().unidentified,true);assert.equal(status.json().iosBindingAvailable,true);assert.equal(status.json().accountLabel,undefined);
 const browserCall=await f.send('/voice/api/session?phone='+phone,{body:{model:'grok'}});assert.equal(browserCall.status,200,browserCall.text);
 const session=f.reservations.at(-1).sessionKey;await f.send('/voice/api/close?phone='+phone,{body:browserCall.json()});
 const deviceCall=await f.send('/voice/api/session?phone='+alias,{cookies:cookie,body:{model:'grok'}});assert.equal(deviceCall.status,200,deviceCall.text);
 const actual=f.reservations.at(-1);assert.equal(actual.sessionKey,session);assert.equal(actual.unidentified,true);assert.equal(actual.callerIdentity,undefined);
 await assert.rejects(actual.gateway.request('tools.catalog',{}),/账号工具权限/);assert.equal(f.calls.length,0);
 await f.send('/voice/api/close?phone='+alias,{cookies:cookie,body:deviceCall.json()});
 assert.equal((await f.send('/voice/api/ios-binding?phone='+alias,{cookies:cookie,body:{}})).status,403);
 const devices=(await f.send('/voice/api/ios-binding?phone='+phone)).json().devices;
 assert.equal((await f.send('/voice/api/ios-binding/revoke?phone='+phone,{body:{deviceId:devices[0].id}})).status,200);
 assert.equal((await f.send('/voice/api/status?phone='+alias,{cookies:cookie})).status,401);
});

// A fixed entry and a dynamic conversation URL are intentionally distinct.
test('named fixed entry retains configured caller and session after OAuth, while another actor is rejected',async t=>{
 const f=await fixture(t);
 const login=async()=>{const start=await f.send('/voice/feishu?phone='+group.id);const state=new URL(start.headers.location).searchParams.get('state');return f.send('/voice/feishu/callback?code=fixed-code&state='+state);};
 const finish=await login();assert.equal(finish.status,302);const page=await f.send(finish.headers.location);assert.equal(page.status,200);
 const status=(await f.send('/voice/api/status?phone='+group.id)).json();assert.equal(status.accessContext.entryKind,'fixed');
 const r=await f.send('/voice/api/session?phone='+group.id,{body:{model:'grok',callerId:'someone'}});assert.equal(r.status,200,r.text);
 assert.equal(f.reservations.at(-1).sessionKey,group.sessionKey);assert.equal(f.reservations.at(-1).toolIdentity,undefined);assert.equal(f.calls.filter(c=>c.method==='voice.feishu.resolve').length,0);
 await f.send('/voice/api/close?phone='+group.id,{body:r.json()});
 f.setSubject({open_id:'ou_other',tenant_key:'fixture',name:'Other'});f.jar.clear();const denied=await login();assert.equal(denied.status,200);assert.match(denied.text,/暂时无法打开电话/);assert.equal((await f.send('/voice/api/status?phone='+group.id)).status,401);
});

test('managed legacy group and DM bookmarks enter current visitor login without granting the configured owner',async t=>{
 const legacyEntries=[{...group,id:'feishu-group-groupa'},{...group,id:'feishu-group-oc_groupa'},
  {...dm,id:'feishu-dm-known',nativeChatId:'oc_dma'}].map((x,i)=>({...x,accessToken:('legacy-'+i+'-token').repeat(4)}));
 const f=await fixture(t,{legacyEntries});
 for(const entry of legacyEntries){
  const canonical=feishuConversationPhone('lab',entry.kind==='dm'?'oc_dma':'oc_groupa');
  for(const route of ['/','/feishu']){
   const start=await f.send('/voice'+route+'?phone='+entry.id,{ua:'Lark/7.0 iPhone'});
   assert.equal(start.status,302);assert.equal(start.headers.location,'/voice'+route+'?phone='+canonical);
   const sdk=await f.send(start.headers.location,{ua:'Lark/7.0 iPhone'});
   assert.equal(sdk.headers.location,'/voice/feishu/callback?phone='+canonical);
   const page=await f.send(sdk.headers.location,{ua:'Lark/7.0 iPhone'});
   assert.equal(page.status,200);assert.match(page.text,/id="login-config"/);
  }
  assert.equal((await f.send('/voice/api/status?phone='+entry.id)).status,401);
  const external=await f.send('/voice/feishu?phone='+entry.id+'&call=fixture-call');
  assert.equal(external.headers.location,'/voice/feishu?phone='+canonical+'&call=fixture-call');
  const page=await f.send(external.headers.location);assert.equal(page.status,200);assert.match(page.text,/<title>和 V 通话<\/title>/);
 }
 assert.equal(f.calls.length,0);assert.equal(f.providerCalls.length,0);assert.equal(f.reservations.length,0);
 const fixed=await f.send('/voice/feishu?phone='+group.id,{ua:'Lark/7.0'});
 assert.match(fixed.headers.location,/accounts.feishu.cn/);
});

test('a signed-in Feishu account gets the board where it is open to everyone, and its words stay out of the board record',async t=>{
 const runs=[];
 const board={available:true,run:async args=>{runs.push(args);return {reason:'none',rev:0,durationMs:1};},scene:()=>({serial:0,rev:0,title:'',blocks:[]}),canvas:()=>({zones:[],active:''}),forget:()=>{}};
 for(const audience of ['owner','all']){
  runs.length=0;
  const f=await fixture(t,{extra:{board,boardAudience:audience}});
  const {location}=await f.clientLogin();await f.send(location,{ua:'Lark/7.0'});
  const status=(await f.send('/voice/api/status?phone='+phone)).json();assert.equal(status.board===true,audience==='all');
  const call=await f.send('/voice/api/session?phone='+phone,{body:{model:'grok'}});assert.equal(call.status,200,call.text);
  assert.equal(f.reservations.at(-1).actorScoped,true);
  const drawn=await f.send('/voice/api/board?phone='+phone,{body:{voiceSessionId:call.json().voiceSessionId,trigger:'user',rev:0,turns:[{role:'user',text:'讲讲故宫'}]}});
  if(audience==='owner'){assert.equal(drawn.status,404);assert.equal(runs.length,0);continue;}
  assert.equal(drawn.status,200,drawn.text);assert.equal(runs.length,1);assert.equal(runs[0].quiet,true);
 }
});

test('reopening shows the remembered caller at once and checks Feishu in the background',async t=>{
 const f=await fixture(t);await f.send((await f.clientLogin()).location,{ua:'Lark'});
 const providerBefore=f.providerCalls.length;
 const page=await f.send('/voice/feishu/callback?phone='+phone,{ua:'Lark/7.0'});
 assert.equal(page.status,200);assert.match(page.text,/Alice Fixture/);
 const config=JSON.parse(page.text.match(/id="login-config">(.*?)<\/script>/s)[1]);
 assert.equal(config.verify,true);assert.equal(f.providerCalls.length,providerBefore,'nothing asked of Feishu before the page');
 // Same account: nothing changes.
 const same=await f.send('/voice/feishu/client-login',{body:{state:config.state,code:'valid-code'}});
 assert.equal(same.json().verified,true);assert.equal(same.json().changed,false);
 // Another account signed in to Feishu meanwhile: the page is told to reload.
 const again=JSON.parse((await f.send('/voice/feishu/callback?phone='+phone,{ua:'Lark/7.0'})).text.match(/id="login-config">(.*?)<\/script>/s)[1]);
 f.setSubject({open_id:'ou_bob',tenant_key:'fixture',name:'Bob Fixture'});
 const other=await f.send('/voice/feishu/client-login',{body:{state:again.state,code:'valid-code'}});
 assert.equal(other.json().changed,true);
});

test('a background check Feishu cannot run keeps the caller; a refusal ends it',async t=>{
 const f=await fixture(t);await f.send((await f.clientLogin()).location,{ua:'Lark'});
 const saved=f.jar.get('v_feishu_phone');
 for(const step of ['timeout','desktop-tab','sdk-missing']){
  const config=JSON.parse((await f.send('/voice/feishu/callback?phone='+phone,{ua:'Lark/7.0'})).text.match(/id="login-config">(.*?)<\/script>/s)[1]);
  const kept=await f.send('/voice/feishu/client-login',{body:{state:config.state,failure:{code:null,step}}});
  assert.deepEqual(kept.json(),{verified:false});assert.equal(f.jar.get('v_feishu_phone'),saved);
 }
 const config=JSON.parse((await f.send('/voice/feishu/callback?phone='+phone,{ua:'Lark/7.0'})).text.match(/id="login-config">(.*?)<\/script>/s)[1]);
 const refused=await f.send('/voice/feishu/client-login',{body:{state:config.state,failure:{code:20027,step:'sdk-error'}}});
 assert.equal(refused.json().revoked,true);assert.equal(refused.json().status.unidentified,true);
 assert.equal(f.jar.get('v_feishu_phone'),'');
 assert.doesNotMatch((await f.send('/voice/feishu/callback?phone='+phone,{ua:'Lark/7.0'})).text,/"verify":true/);
});

test('a remembered caller removed from the conversation is not shown as that caller',async t=>{
 const f=await fixture(t);await f.send((await f.clientLogin()).location,{ua:'Lark'});
 f.setDenied(true);
 const page=await f.send('/voice/feishu/callback?phone='+phone,{ua:'Lark/7.0'});
 assert.doesNotMatch(page.text,/Alice Fixture/);assert.doesNotMatch(page.text,/"verify":true/);
});

test('client verify mode starts the page at once and reloads only for another account',async()=>{
 const reloads=[];
 const run=async body=>{
  const window={navigator:{userAgent:'Mozilla/5.0 (iPhone) Mobile/15E148 Lark/7.30.0'},location:{reload:()=>reloads.push('reload'),replace:x=>reloads.push(x)},h5sdk:{error(){},ready:f=>f()},
   tt:{requestAccess:args=>args.success({code:'client-code'})}};
  const document={body:{dataset:{}},createElement:()=>({}),head:{append:s=>s.onload()}};
  const result=connectFeishuClient({config:{appId:'cli_fixture',state:'nonce',endpoint:'/voice/feishu/client-login',verify:true},window,document,
   fetch:async()=>({ok:true,json:async()=>body}),setTimer:()=>1,clearTimer:()=>{}});
  assert.equal(await result.ready,null);await new Promise(r=>setImmediate(r));
 };
 await run({verified:true,changed:false,status:{ready:true}});assert.deepEqual(reloads,[]);
 await run({verified:true,changed:true,status:{ready:true}});assert.deepEqual(reloads,['reload']);
 await run({verified:false,revoked:true,location:'/voice/feishu?phone=x&guest=1',status:{ready:true,unidentified:true}});assert.deepEqual(reloads,['reload','/voice/feishu?phone=x&guest=1']);
});

test('SeedRealtime and its camera are open on Feishu group and DM phones; guests still cannot dial it',async t=>{
 const frames=[],models=[{id:'seeduplex',available:true},{id:'seedrealtime',directVision:true,available:true}];
 const f=await fixture(t,{models,frames});
 const {location}=await f.clientLogin();await f.send(location,{ua:'Lark/7.0'});
 const status=(await f.send('/voice/api/status?phone='+phone)).json();
 assert.equal(status.directVision,true);assert(status.models.some(m=>m.id==='seedrealtime'));
 assert.equal(status.referenceUpload,undefined,'reference images stay with the owner');
 const call=await f.send('/voice/api/session?phone='+phone,{body:{model:'seedrealtime'}});assert.equal(call.status,200,call.text);
 const reservation=f.reservations.at(-1);assert.equal(reservation.actorScoped,true);assert.equal(reservation.ownerMedia,undefined);
 const id=call.json().voiceSessionId,jpg=Buffer.from([255,216,255,217]);
 const upload=flag=>new Promise((resolve,reject)=>{
  const req=request({host:'127.0.0.1',port:f.port,path:'/voice/api/reference-image?phone='+phone+'&call='+id+flag,method:'POST',headers:{host:'voice.example',origin:'https://voice.example',cookie:[...f.jar].map(([k,v])=>k+'='+v).join('; '),'content-type':'image/jpeg'}},res=>{let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,json:()=>JSON.parse(text)}));});
  req.on('error',reject);req.end(jpg);
 });
 const live=await upload('');assert.equal(live.status,200);assert.deepEqual(live.json(),{id:'camera-frame',direct:true});
 const attached=await upload('&attachment=1&still=1');assert.equal(attached.status,200);assert.equal(attached.json().referenceSaved,undefined);
 assert.equal(frames.length,2);assert.equal(frames[0].id,id);
 await f.send('/voice/api/close?phone='+phone,{body:{voiceSessionId:id}});
 f.setSubject({open_id:'ou_external',tenant_key:'external',name:'External Fixture'});f.setDenied(true);
 const guest=await f.clientLogin();await f.send(guest.location);
 const guestStatus=(await f.send('/voice/api/status?phone='+phone)).json();
 assert.equal(guestStatus.unidentified,true);assert.equal(guestStatus.directVision,undefined);
 assert(!(guestStatus.models??[]).some(m=>m.id==='seedrealtime'));
 const refused=await f.send('/voice/api/session?phone='+phone,{body:{model:'seedrealtime'}});assert.equal(refused.status,403);
});

test('the camera picture a tool is handed is a private, short-lived in-memory address that hang-up revokes',async t=>{
 const lenders=[],f=await fixture(t,{lenders,models:[{id:'seeduplex',available:true},{id:'seedrealtime',directVision:true,available:true}]});
 assert.equal(lenders.length,1,'a hosted service lends the call\'s current picture');
 const jpg=Buffer.from([255,216,255,0,1,2,255,217]);
 assert.equal(await lenders[0]({bytes:Buffer.from('png'),type:'image/png',voiceSessionId:'call'}),null,'only the camera\'s JPEG frames');
 const lent=await lenders[0]({bytes:jpg,type:'image/jpeg',voiceSessionId:'call'});
 assert.match(lent.url,/^https:\/\/voice\.example\/voice\/board-shared\/[a-f0-9]{32}\.jpg$/u);
 assert(lent.until<=Date.now()+10*60000);
 const path=new URL(lent.url).pathname;
 const shown=await f.send(path);assert.equal(shown.status,200);
 lent.revoke();
 assert.equal((await f.send(path)).status,404,'gone once the call ends');
});

test('a guest call cannot send camera frames, whatever the page asks for',async t=>{
 const frames=[],f=await fixture(t,{frames,models:[{id:'seeduplex',available:true},{id:'seedrealtime',directVision:true,available:true}]});
 f.setSubject({open_id:'ou_external',tenant_key:'external',name:'External Fixture'});f.setDenied(true);
 const guest=await f.clientLogin();await f.send(guest.location);
 assert.equal((await f.send('/voice/api/session?phone='+phone,{body:{model:'seedrealtime',ownerMedia:true,permissionProfile:'personal-tianyi'}})).status,403);
 const call=await f.send('/voice/api/session?phone='+phone,{body:{model:'seeduplex'}});assert.equal(call.status,200,call.text);
 const id=call.json().voiceSessionId;
 const sent=await new Promise((resolve,reject)=>{
  const req=request({host:'127.0.0.1',port:f.port,path:'/voice/api/reference-image?phone='+phone+'&call='+id+'&attachment=1',method:'POST',headers:{host:'voice.example',origin:'https://voice.example',cookie:[...f.jar].map(([k,v])=>k+'='+v).join('; '),'content-type':'image/jpeg'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
  req.on('error',reject);req.end(Buffer.from([255,216,255,217]));
 });
 assert.equal(sent,403);assert.equal(frames.length,0);
});
