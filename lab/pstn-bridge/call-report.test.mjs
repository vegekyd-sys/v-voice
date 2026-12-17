import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createVoiceTranscriptLog} from '../realtime-direct-tools/transcript-log.mjs';
import {createConversationEntries} from '../../lib/conversation-entries.mjs';
import {createConversationCalls} from '../../lib/conversation-calls.mjs';
import {phoneOrigin,finishPhoneCall,phoneReportOrder} from './call-report.mjs';
import {afterCall} from './after-call.mjs';

const owner={entries:createConversationEntries([],'',{accountId:'default',replySync:true}),feishuAccounts:{accounts:{default:{}}}};
const identity={openId:'ou_test',tenantKey:'test'};
const {privateKey:signer}=generateKeyPairSync('ed25519');
for(const kind of ['tianyi','group','dm'])test(kind+' uses web minutes for only the initiating conversation',async()=>{
 const directory=await mkdtemp(tmpdir()+'/phone-ticket-'),ref=randomUUID(),id=randomUUID();
 const chatId='oc_test',accountId='default',agentId='makaron';
 const sessionKey='agent:makaron:feishu:'+(kind==='dm'?'direct:ou_test':'group:oc_test');
 const to=kind==='dm'?identity.openId:chatId;
 const resolveConversation=async(_,phone)=>({id:phone,accountId,agentId,kind,nativeChatId:chatId,sessionKey,callerId:'test',
   replyTarget:{channel:'feishu',sessionKey,to,accountId,agentId}});
 const route=await phoneOrigin({kind,chatId,accountId,identity},{...owner,resolveConversation});
 const watching=afterCall(directory,ref,{timeout:3500});
 let now=Date.now()-20000;
 const log=createVoiceTranscriptLog({directory,now:()=>now});
 const write=(type,data={})=>log.audit({type,voiceSessionId:id,...data});
 write('call.created',{sessionKey:route.binding.sessionKey,provider:'ultra',model:'ultra'});
 write('call.entry',{entryKind:'device',terminal:'device'});
 now+=11000;write('device.call',{stage:'answered',ref,deviceId:'pstn-line'});
 write('transcript',{role:'user',text:'七点有位',final:true});
 write('transcript',{role:'assistant',text:'谢谢',final:true,responseId:'one'});
 now+=5000;write('call.closed',{why:'device'});await log.close();
 const data=await watching;
 const sends=[];
 const options={directory,publicOrigin:'https://example.org',basePath:'/voice',summarize:async()=>({kind:'brief',title:'订位',lead:'未登记',sections:[]}),
 gateway:{async request(method,p){
   if(method==='send'){sends.push(p);return {messageId:'om_card',chatId:kind==='tianyi'?route.target.to:chatId};}
   assert.equal(p.args.card.schema,'2.0');
   return {ok:true,output:{details:{ok:true,messageId:'om_card'}}};
 }}};
 const tasks=[];
 const ownerGateway={request:async(method,p)=>{
   if(method==='voice.product.task.start'){tasks.push(p);return {taskId:'follow-up',runId:'run'};}
   assert.equal(method,'voice.product.task.read');
   return {taskId:'follow-up',status:'ok',text:'已完成'};
 }};
 const report=await phoneReportOrder(ref,{ownerGateway,ownerSessionKey:'private',...options,...owner,resolveConversation,signer,owner:{...identity,accountId},
   takeAuthorization:()=>({ref,approved:true,afterTask:'登记这次回访待办',origin:{kind,chatId,accountId,identity},to:'+8613800000000',expires:Date.now()+60000,brief:'问营业时间'}),
   dial:async()=>({voiceSessionId:id,status:kind==='group'?'voice-unavailable':'completed'}),
   receive:async(request,{ready})=>{
     await ready();
     assert.equal(request.sessionKey,route.binding.sessionKey);
     assert.equal(request.ref,ref);return data;
   }});
 assert.equal(tasks.length,kind==='group'?0:1);
 if(tasks.length){
   assert.equal(report.followUpRunId,'run');
   assert.equal(tasks[0].callId,report.id);
   assert.equal(tasks[0].sessionKey,'private');
   assert.equal(tasks[0].publicQuestion,'登记这次回访待办');
   assert.match(tasks[0].question,/外呼已结束/);
   assert.ok(tasks[0].question.includes(report.id));
   assert.doesNotMatch(tasks[0].question,/七点有位|用户正在电话那头等/);
 }
 assert.equal(report.durationMs,5000);assert.equal(report.turns.length,2);assert.equal(report.summaryDelivery.state,'styled');
 assert.equal(sends.length,1);assert.equal(sends[0].to,kind==='tianyi'?route.binding.sessionKey.split(':').at(-1):to);
 assert.equal(sends[0].message.includes('phone='),kind!=='tianyi');
 const read=createConversationCalls(options);
 assert.equal((await read.read(route.binding,report.id)).turns.length,2);
 assert.equal(await read.read({...route.binding,sessionKey:'other'},report.id),null);
 await assert.rejects(finishPhoneCall(route,randomUUID(),data,options));
 assert.equal(sends.length,1);
});
test('no fallback from a failed Feishu admission to the personal group',async()=>{
 await assert.rejects(phoneOrigin({kind:'group',chatId:'oc_group',accountId:'default',identity},{...owner,resolveConversation:async()=>{throw Error('not admitted');}}));
});
