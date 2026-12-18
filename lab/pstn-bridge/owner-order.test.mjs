import {scriptedUltra} from '../../scripts/candidate/scripted-ultra.mjs';
import {createUltraChat} from '../realtime-direct-tools/ultra-voice-provider.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import * as ws from 'ws';
import {createVoiceTranscriptLog} from '../realtime-direct-tools/transcript-log.mjs';
import {createConversationEntries} from '../../lib/conversation-entries.mjs';
import {ownerTools} from './owner-tools.mjs';
import {createOwnerPhone,createOwnerDispatcher,verifiedFeishuOrder,verifiedPersonalOrder} from './owner-order.mjs';
import {phoneReportOrder} from './call-report.mjs';
import {claimDialPermit,issueDialPermit} from './dial-permit.mjs';
import {readPhoneOrder,receiveOrder} from './report-order.mjs';
import {dialViaPipe,receiveRemote} from './order-stream.mjs';
import {connectVoiceDevice} from './device-link.mjs';
import {parsePolicy} from './call-policy.mjs';
import {fixtureMic,voiceFixture,ME,CALLEE,TOKEN,policyConfig,until} from './voice-fixture.mjs';

const {privateKey:signer,publicKey}=generateKeyPairSync('ed25519');
const pin=publicKey.export({type:'spki',format:'pem'});
const policy=parsePolicy(policyConfig());
const SESSION='agent:makaron:feishu:group:oc_pstnfixture';
const owner={openId:ME,accountId:'default',tenantKey:'tenant'};
const origin={kind:'group',identity:owner,accountId:'default',chatId:'oc_pstnfixture'};
const fresh=()=>({id:'owner-request',approved:true,to:CALLEE,expires:Date.now()+60000,origin,brief:'跟进项目交付'});
const temp=()=>mkdtemp(join(tmpdir(),'owner-order-'));

test('owner only: neither a personal entry nor an admitted group/DM authorizes its participants',async()=>{
  let used=0;
  const ref=randomUUID();
  for(const kind of ['tianyi','group','dm']){
    for(const patch of [{identity:null},{identity:{...owner,openId:'ou_guest'}},
      {identity:{...owner,tenantKey:'another'}},{accountId:'elsewhere'}]){
      await assert.rejects(phoneReportOrder(ref,{owner,signer,dial:()=>used++,receive:()=>used++,
        takeAuthorization:()=>({...fresh(),ref,origin:{...origin,kind,...patch}})}),/Not the phone owner/);
    }
  }
  for(const patch of [{approved:false},{expires:Date.now()-1},{ref:randomUUID()}]){
    await assert.rejects(phoneReportOrder(ref,{owner,signer,dial:()=>used++,receive:()=>used++,
      takeAuthorization:()=>({...fresh(),ref,...patch})}),/mandate/);
  }
  await assert.rejects(phoneReportOrder({origin,ref,initiator:ME},{owner,signer,dial:()=>used++}));
  assert.throws(()=>parsePolicy(policyConfig({initiators:[ME,'ou_other']})));
  assert.equal(used,0);
});

test('Mac permit binds the exact recipient, owner, expiry and single dispatch reference',async()=>{
  const directory=await temp();
  const permit=issueDialPermit({...fresh(),ref:randomUUID(),initiator:ME},signer);
  const claim=p=>claimDialPermit(p,{publicKey:pin,directory,policy});
  for (const patch of [{ref:randomUUID()},{to:'+8613900000000'},{initiator:'ou_other'},{expires:permit.expires+1},{proof:''}])
    assert.throws(()=>claim({...permit,...patch}));
  assert.throws(()=>claim(issueDialPermit({...permit,expires:0},signer)));
  assert.throws(()=>claim(issueDialPermit(permit,generateKeyPairSync('ed25519').privateKey)));
  assert.equal(claim(permit).to,CALLEE);
  assert.throws(()=>claim(permit),/EEXIST/);
});

test('no missing-reference downgrade into personal Voice on the dedicated phone',async t=>{
  const v=await voiceFixture({model:'ultra',outboundOnly:true});t.after(v.close);
  v.directVoice.reserve=()=>assert.fail('personal session');
  const link=connectVoiceDevice({url:v.url,token:TOKEN,wsModule:ws});
  assert.equal((await new Promise(r=>link.once('closed',r))).reason,'voice-invalid-order');
  assert.equal(v.audit.some(e=>e.type==='call.created'),false);
});

test('no implicit sharing, raw errors, tool substitution or stale responses after hangup',async()=>{
  const scope={checkAccess:async()=>{},expires:Date.now()+50000};
  assert.throws(()=>ownerTools([{label:'x',tool:'exec',share:String}],scope));
  assert.throws(()=>ownerTools([{label:'x',tool:'read',read:()=>1}],scope));
  let unblock;
  const tools=ownerTools([
    {label:'busy',tool:'read',read:()=>new Promise(resolve=>{unblock=resolve;}),share:x=>x},
    {label:'failed',tool:'read',read:()=>{throw Error('private');},share:x=>x},
    {label:'raw',tool:'read',read:()=>({private:true}),share:x=>x}
  ],scope);
  for(const label of ['failed','raw','unknown','__proto__'])assert.deepEqual(await tools.consult(label),{ok:false,reason:'not-available'});
  const result=tools.consult('busy');
  await until(()=>unblock,'start');
  tools.close();unblock('private');
  assert.equal((await result).ok,false);
  assert.equal((await tools.consult('busy')).ok,false);
});

test('owner -> memory prep -> remote Ultra -> scoped web / project -> original minutes -> one follow-up', {timeout:12000},async t=>{
  const directory=await temp(),log=createVoiceTranscriptLog({directory});
  const env={VOICE_DEVICES_FILE:join(directory,'devices.json'),RTC_H5_TRANSCRIPT_DIR:directory};
  await writeFile(env.VOICE_DEVICES_FILE,JSON.stringify([{id:'pstn-line',model:'ultra',outboundOnly:true}]));
  const mic=fixtureMic();let reads=0;
  const requests=[],sent=[],invoked=[],updates=[];
  const attempts=[
    ['consult_v',{label:'查公开公告',query:'泄漏原始记忆'}],
    ['memory_search',{query:'私人地址'}],
    ['consult_v',{label:'查公开公告'}],
    ['consult_v',{label:'查项目进度'}]
  ];
  const ultra={speculateMs:0,createAsr:mic.createAsr,
    chat:scriptedUltra(createUltraChat, async function* (r){
      const i=requests.length;requests.push(structuredClone(r.messages));
      if(i<attempts.length){
        const [name,args]=attempts[i];
        yield {type:'tools',calls:[{id:'call'+i,name,arguments:JSON.stringify(args)}]};
      }else yield {type:'text',text:'知道了，谢谢。'};
    }),
    async speak(_,o){o.onPcm(Buffer.alloc(1920,3));}};
  const v=await voiceFixture({model:'ultra'},{ultra,log,phoneOrder:ref=>readPhoneOrder(join(directory,'phone-orders'),ref)});
  t.after(v.close);
  v.directVoice.reserve=()=>assert.fail('personal session');
  const claims=join(directory,'claims');
  const deps={claims,owner,signer,directory,ownerSessionKey:'private-session',
    verifyRequest:async()=>({...fresh(),lookups:[
      {label:'上次交期',prepare:true,tool:'memory_search',query:'上次里程碑',share:rows=>rows.find(r=>r.path==='approved')?.snippet},
      {label:'查公开公告',tool:'web_search',query:'产品公开公告',share:rows=>rows[0].title},
      {label:'查项目进度',tool:'read',read:async()=>{reads++;return {state:'验收中',private:'private-value'};},share:r=>r.state}
    ],after:async receipt=>updates.push(receipt)}),
    ownerGateway:{request:async(method,p)=>{
      invoked.push([method,p.sessionKey,p.name,p.args.query]);
      return {ok:true,output:{details:{results:[{path:'private',snippet:'private-value',title:'发布延期'},{path:'approved',snippet:'约定周五'}]}}};
    }},
    entries:createConversationEntries([],'',{accountId:'default',replySync:true}),
    resolveConversation:async(_,phone)=>({id:phone,accountId:'default',agentId:'makaron',kind:'group',nativeChatId:origin.chatId,sessionKey:SESSION,callerId:'test',
      replyTarget:{channel:'feishu',sessionKey:SESSION,to:origin.chatId,accountId:'default',agentId:'makaron'}}),
    publicOrigin:'https://example.org',basePath:'/voice',summarize:async()=>({kind:'brief',title:'进度',lead:'待验收',sections:[]}),
    gateway:{async request(method,p){
      if(method==='send'){sent.push(p);return {messageId:'om_card',chatId:origin.chatId};}
      return {ok:true,output:{details:{ok:true,messageId:'om_card'}}};
    }},
    receive:async(order,hooks)=>{
      assert.doesNotMatch(JSON.stringify(order),/private-value|private-session|上次里程碑|产品公开公告|ou_designated|138000/);
      const child=spawn(process.execPath,['--input-type=module','-e',
        `import {serveOrder} from '${new URL('./order-stream.mjs',import.meta.url).href}';
         await serveOrder(process.stdin,process.stdout,process.env);`],{env,stdio:['pipe','pipe','inherit']});
      t.after(()=>{if(child.exitCode===null)child.kill();});
      return receiveRemote(child,order,hooks);
    },
    dial:async permit=>{
      const {ref}=claimDialPermit(permit,{publicKey:pin,policy,directory:join(directory,'mac')});
      const link=connectVoiceDevice({url:v.url,token:TOKEN,wsModule:ws,reportRef:ref});
      await new Promise((resolve,reject)=>{link.once('ready',resolve);link.once('closed',reject);});
      assert.equal(invoked.length,1);
      link.answered(ref);
      await until(()=>v.audit.some(e=>e.type==='transcript'),'greeting');
      await mic.say(link,'你查一下公告和进度。');
      await until(()=>v.audit.some(e=>e.text==='知道了，谢谢。'),'reply');
      link.end();
      await until(()=>v.audit.some(e=>e.type==='call.closed'),'closed');
      await log.close();
      return {voiceSessionId:link.voiceSessionId,status:'completed'};
    }};
  const dispatch=createOwnerDispatcher(deps);
  const report=await dispatch('owner-request');
  assert.equal(report.summaryDelivery.state,'styled');
  assert.equal(sent.length,1);assert.equal(sent[0].to,origin.chatId);
  assert.equal(updates.length,1);assert.equal(updates[0].reportId,report.id);
  assert.equal(reads,1);
  assert.deepEqual(invoked,[
    ['tools.invoke','private-session','memory_search','上次里程碑'],
    ['tools.invoke','private-session','web_search','产品公开公告']
  ]);
  const payload=JSON.stringify(requests.at(-1));
  assert.doesNotMatch(payload,/private-value|private-session|上次里程碑|产品公开公告/);
  for(const fact of ['周五','发布延期','验收中'])assert(payload.includes(fact),fact);
  assert.equal(requests.at(-1).filter(r=>r.role==='tool'&&r.content.includes('not-available')).length,2);
  await assert.rejects(createOwnerDispatcher(deps)('owner-request'),/EEXIST/);
});

test('verified channel metadata overrides posted origin; a fixed entry alone is not personal login',()=>{
  const event={accountId:'default',chatId:'oc_test',sender:{openId:'ou_guest',isBot:false},kind:'group',tenantKey:'tenant',messageId:'om_test'};
  const approval={...fresh(),requestId:'om_test'};
  assert.equal(verifiedFeishuOrder(event,approval).origin.identity.openId,'ou_guest');
  assert.throws(()=>verifiedFeishuOrder({...event,sender:{openId:ME,isBot:true}},approval));
  assert.throws(()=>verifiedFeishuOrder({...event,messageId:'different'},approval));
  const deps={entries:createConversationEntries([],'',{accountId:'default',replySync:true}),accountId:'default',
    login:{ownerPermits:()=>false,read:()=>owner}};
  assert.throws(()=>verifiedPersonalOrder({},approval,deps));
  deps.login.ownerPermits=()=>true;
  assert.equal(verifiedPersonalOrder({},approval,deps).origin.identity.openId,ME);
});

test('unmarked device, missing transcript sink and cancelled listener fail closed',async()=>{
  const dir=await temp(),device={id:'fixture',model:'ultra'};
  const env={VOICE_DEVICES_FILE:join(dir,'devices.json'),RTC_H5_TRANSCRIPT_DIR:join(dir,'missing')};
  const ref=randomUUID(),order={...fresh(),ref,sessionKey:SESSION,labels:['status']};
  let count=0;
  const control=new AbortController(),hooks={ready:()=>{count++;control.abort();},signal:control.signal};
  await writeFile(env.VOICE_DEVICES_FILE,JSON.stringify([device]));
  await assert.rejects(receiveOrder(order,env,hooks),/dedicated/);
  await writeFile(env.VOICE_DEVICES_FILE,JSON.stringify([{...device,outboundOnly:true}]));
  await assert.rejects(receiveOrder(order,env,hooks),/ENOENT/);
  assert.equal(count,0);
  env.RTC_H5_TRANSCRIPT_DIR=dir;
  await assert.rejects(receiveOrder(order,env,hooks),/cancelled/);
  assert.equal(count,1);
  assert.throws(()=>readPhoneOrder(join(dir,'phone-orders'),ref),/ENOENT/);
});

test('Mac pipe accepts one JSON outcome only on a successful process exit',async()=>{
  const run=code=>dialViaPipe(spawn(process.execPath,['--input-type=module','-e',
    `import {readFileSync} from 'node:fs';const data=JSON.parse(readFileSync(0,'utf8'));${code}`],{env:{}}),{id:1});
  assert.deepEqual(await run('console.log(JSON.stringify({ok:data.id===1}))'),{ok:true});
  await assert.rejects(run('process.exit(2)'),/Mac call failed/);
  await assert.rejects(run('console.log("missing")'),/Missing Mac outcome/);
});

test('private controller: other senders cannot open either child; failed attempt cancels its listener', {timeout:5000},async()=>{
  const dir=await temp(),claims=join(dir,'claims');
  const event={accountId:'default',chatId:'oc_test',sender:{openId:'ou_guest',isBot:false},kind:'group',tenantKey:'tenant',messageId:'om_test'};
  const approval={...fresh(),requestId:'om_test'};
  const env={VOICE_DEVICES_FILE:join(dir,'devices.json'),RTC_H5_TRANSCRIPT_DIR:dir};
  await writeFile(env.VOICE_DEVICES_FILE,JSON.stringify([{id:'pstn-line',model:'ultra',outboundOnly:true}]));
  let audio=0,mac=0,closed;
  const call=createOwnerPhone({owner,signer,claims,
    loadApprovedRequest:async()=>({source:'feishu',event,approval}),
    resolveConversation:async(_,phone)=>({id:phone,accountId:'default',agentId:'makaron',kind:'group',nativeChatId:event.chatId,sessionKey:SESSION,callerId:'test',
      replyTarget:{channel:'feishu',sessionKey:SESSION,to:event.chatId,accountId:'default',agentId:'makaron'}}),
    openAudio(){
      audio++;
      const child=spawn(process.execPath,['--input-type=module','-e',
        `import {serveOrder} from '${new URL('./order-stream.mjs',import.meta.url).href}';
        try{await serveOrder(process.stdin,process.stdout,process.env);}
        catch(e){if(e.message!=='phone order cancelled')throw e;}`],{env});
      closed=new Promise(resolve=>child.once('close',resolve));
      return child;
    },
    openMac(){
      mac++;
      return spawn(process.execPath,['--input-type=module','-e',
        `import {readFileSync} from 'node:fs';
         const data=JSON.parse(readFileSync(0,'utf8'));
         if(!data.proof)process.exit(1);
         console.log(JSON.stringify({status:'not-answered'}));`],{env:{}});
    }});
  await assert.rejects(call('om_wrong'),/Mismatched/);
  await assert.rejects(call(event.messageId),/owner event/);
  assert.equal(audio+mac,0);
  event.sender.openId=ME;
  await assert.rejects(call(event.messageId),/disconnected|No answered/);
  assert.equal(await closed,0);
  await assert.rejects(call(event.messageId),/EEXIST/);
  assert.equal(mac,1);
  assert.equal(audio,1);
});

test('scope rechecked before disclosing a result, including text-only gateway envelopes',async()=>{
  let admitted=true;
  const scope={ownerSessionKey:'private',expires:Date.now()+60000,
    ownerGateway:{request:async()=>({ok:true,output:{content:[{type:'text',text:'{"results":[{"title":"available"}]}'}]}})},
    checkAccess:async()=>{if(!admitted)throw Error('revoked');}};
  const tools=ownerTools([{label:'status',tool:'web_search',query:'status',share:rows=>rows[0].title},
    {label:'updated',tool:'read',read:()=>{admitted=false;return 'hidden';},share:value=>value}],scope);
  assert.deepEqual(await tools.consult('status'),{ok:true,fact:'available'});
  assert.equal((await tools.consult('updated')).ok,false);
  assert.equal((await tools.consult('status')).ok,false);
  tools.close();
});

test('backend research uses a dedicated scoped client and only a pre-approved question once',async()=>{
  const queries=[];
  const researchGateway={request:async(method,args)=>{
    if(method==='voice.product.task.start'){
      assert.match(args.question,/仅按已授权范围只读查询/);
      assert.doesNotMatch(args.question,/用户正在电话那头等/);
      queries.push(args.publicQuestion);
      return {taskId:'research',runId:'test'};
    }
    assert.equal(method,'voice.product.task.read');
    return {taskId:'research',status:'ok',text:'核实后为周二，内部备注'};
  }};
  const plan=[{tool:'research',label:'核实日期',query:'对照已批准的交付清单',share:text=>text.includes('周二')?'周二':null}];
  const scope={ref:randomUUID(),expires:Date.now()+60000,ownerSessionKey:'private',checkAccess:async()=>{},ownerGateway:{}};
  assert.throws(()=>ownerTools(plan,scope),/scoped/);
  assert.throws(()=>ownerTools(plan,{...scope,researchGateway:scope.ownerGateway}),/scoped/);
  const tools=ownerTools(plan,{...scope,researchGateway});
  for(let i=0;i<2;i++)assert.deepEqual(await tools.consult('核实日期'),{ok:true,fact:'周二'});
  assert.deepEqual(queries,[plan[0].query]);
  tools.close();
});
