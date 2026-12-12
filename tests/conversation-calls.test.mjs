import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm,stat} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createConversationCalls,callSummarizerFromEnv} from '../lib/conversation-calls.mjs';
import {createConversationReplyDelivery} from '../lib/conversation-replies.mjs';
const binding={id:'test-group',kind:'group',sessionKey:'agent:makaron:feishu:group:oc_a',callerId:'tianyi',accountId:'bot',displayName:'测试群'},target={sessionKey:binding.sessionKey,to:'oc_a'};
test('group call: real readiness, one summary, admitted complete transcript and late results survive',{timeout:10000},async()=>{
 const directory=await mkdtemp(join(tmpdir(),'voice-call-'));let at=1000,release,summaryStarted;const started=new Promise(resolve=>summaryStarted=resolve);const sent=[];
 const edits=[];const gateway={request:async(method,args)=>{if(method==='tools.invoke'){edits.push(args);return {ok:true,output:{details:{ok:true,messageId:args.args.messageId}}};}sent.push(args);return {messageId:'om_'+sent.length};}};
 const calls=createConversationCalls({gateway,directory,publicOrigin:'https://phone.example',basePath:'/voice',now:()=>at,summarize:async()=>new Promise(r=>{release=r;summaryStarted();})});
 try{
  const report=calls.begin(binding,target,'call');const delivery=createConversationReplyDelivery({gateway,target,ownerId:'call',callReport:report});
  assert.equal(sent.length,0);delivery.ready();delivery.ready();
  delivery.user('你好',{turnId:'u0'});delivery.begin('r0');delivery.transcript('你好，我在。',{final:true,responseId:'r0'});await delivery.finish({responseId:'r0'});
  delivery.user('查下今天安排',{turnId:'u1'});delivery.begin('r1');delivery.transcript('我来',{responseId:'r1'});delivery.transcript('查一下',{responseId:'r1'});delivery.interrupt('r1');
  delivery.user('旁边的人聊天',{turnId:'aside'});delivery.begin('ra');delivery.transcript('旁聊',{final:true,responseId:'ra'});delivery.ignore('ra');
  delivery.user('请生成方案',{turnId:'u2'});delivery.captureTask('request');delivery.captureTask('run',{from:'request'});
  at=66000;await delivery.close();
  // close releases audio without waiting for the summarizer.
  await started;assert.ok(release);assert.ok(calls.pending);
  assert.equal(sent.length,1);assert.equal(JSON.parse(sent[0].message).body.elements[0].content,'V正在电话通话 · 00:00');assert.equal(edits.at(-1).args.messageId,'om_1');assert.match(edits.at(-1).args.card.body.elements[0].content,/V电话通话已结束/);
  await delivery.result('run:final','方案已生成',{questionId:'run'});assert.equal(sent.length,2);
  release('讨论了今天的安排，并请求生成方案，结果待后台返回。');await calls.flush();
  assert.equal(sent.length,3);const card=JSON.parse(sent[2].message);assert.match(JSON.stringify(card),/讨论了今天的安排，并请求生成方案，结果待后台返回。/);assert.doesNotMatch(JSON.stringify(card),/次提问|1 分 5 秒|电话已结束/);
  const url=new URL(card.body.elements.at(-1).behaviors[0].default_url);assert.equal(url.searchParams.get('phone'),binding.id);
  const saved=await calls.read(binding,report.id);assert.equal(saved.summaryState,'generated');assert.equal(saved.pendingTasks,true);assert.equal(saved.turns.length,5);assert.equal(saved.turns.find(r=>r.text==='我来查一下').interrupted,true);assert.ok(!saved.turns.some(t=>t.text==='方案已生成'||t.text==='旁聊'));
  assert.equal((await stat(join(directory,report.id+'.json'))).mode&0o777,0o600);
  const reopened=createConversationCalls({directory});assert.deepEqual(await reopened.read(binding,report.id),saved);assert.equal(await reopened.read({...binding,sessionKey:'different'},report.id),null);assert.equal(await reopened.read(binding,'../../secret'),null);
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('reservation cancellation stays silent; unavailable summary retains full dialogue honestly',async()=>{
 const sent=[],calls=createConversationCalls({gateway:{request:async(_,a)=>{sent.push(a);return{messageId:'ok'};}},publicOrigin:'https://phone.example',basePath:'/voice',summarize:async()=>{throw Error('timeout');}});
 const cancelled=calls.begin(binding,target,'cancelled');cancelled.close();await calls.flush();assert.equal(sent.length,0);
 const live=calls.begin(binding,target,'live');live.ready();live.user('我要安排一场会议');live.close();live.close();await calls.flush();assert.equal(sent.filter(a=>a.message).length,2);const report=await calls.read(binding,live.id);assert.equal(report.turns[0].text,'我要安排一场会议');assert.equal(report.summaryState,'unavailable');assert.match(report.summary,/暂时未生成摘要/);
});
test('summary request is bounded, has no tools and rejects truncated completion',async()=>{
 let payload;const summarize=callSummarizerFromEnv({VOICE_BOARD_API_KEY:'test',VOICE_CALL_SUMMARY_MODEL:'deepseek-flash'},{fetchImpl:async(_,options)=>{payload=JSON.parse(options.body);return{ok:true,json:async()=>({choices:[{finish_reason:'length',message:{content:'half'}}]})};}});
 await assert.rejects(summarize({turns:[{role:'user',text:'测试'}]}),/summary-invalid/);assert.equal(payload.tools,undefined);assert.equal(payload.max_tokens,1600);
});

test('same status receipt updates after a delayed start; close never posts a second status',async()=>{
 let finishSend;const edits=[],sent=[],errors=[];
 const gateway={request:async(method,a)=>{if(method==='send'){sent.push(a);if(sent.length===1)return new Promise(r=>finishSend=r);return {messageId:'summary'};}edits.push(a);return {ok:true,output:{details:{ok:true,messageId:a.args.messageId}}};}};
 const calls=createConversationCalls({gateway,publicOrigin:'https://phone.example',audit:e=>errors.push(e)}),call=calls.begin(binding,target,'fast');call.ready();call.user('你好');call.close();finishSend({messageId:'original'});await calls.flush();
 assert.equal(sent.length,2);assert.equal(edits.length,1);assert.equal(edits[0].args.messageId,'original');assert.match(edits[0].args.card.body.elements[0].content,/V电话通话已结束/);assert.equal(errors.filter(e=>e.type==='call.report-error'&&e.stage.startsWith('status')).length,0);
});
test('a call with no conversation ends its status card without sending empty minutes',async()=>{
 const sent=[],edits=[],audit=[];const calls=createConversationCalls({gateway:{request:async(m,a)=>{if(m==='send'){sent.push(a);return {messageId:'status'};}edits.push(a);return {ok:true,output:{details:{ok:true,messageId:a.args.messageId}}};}},publicOrigin:'https://phone.example',audit:e=>audit.push(e)});
 const call=calls.begin(binding,target,'empty');call.ready();call.close();await calls.flush();
 assert.equal(sent.length,1);assert.doesNotMatch(sent[0].message,/电话纪要/);assert.equal(edits.length,1);assert.match(edits[0].args.card.body.elements[0].content,/V电话通话已结束/);
 const saved=await calls.read(binding,call.id);assert.equal(saved.summaryState,'empty');assert.equal(saved.summaryDelivery.state,'skipped-empty');assert.ok(audit.some(e=>e.type==='call.summary-skipped'));
});
test('failed status edit is recorded without duplicate notification or losing the summary',async()=>{
 const sent=[],audit=[];const calls=createConversationCalls({gateway:{request:async(m,a)=>{if(m==='send'){sent.push(a);return {messageId:'owned'};}return {ok:false,error:{message:'denied'}};}},publicOrigin:'https://phone.example',audit:e=>audit.push(e)});
 const call=calls.begin(binding,target,'failure');call.ready();call.user('你好');call.close();await calls.flush();assert.equal(sent.length,2);assert.ok(audit.some(e=>e.stage==='status-ended'));assert.equal((await calls.read(binding,call.id)).turns.length,1);
});
test('connected status uses the same receipt for styling and hangup, including an ambiguous edit retry',async()=>{
 const sent=[],edits=[];let first=true;
 const gateway={request:async(method,a)=>{if(method==='send'){sent.push(a);return {messageId:'owned-card'};}edits.push(a);if(first){first=false;throw Object.assign(Error('request timed out'),{code:'TIMEOUT'});}return {ok:true,output:{details:{ok:true,messageId:a.args.messageId}}};}};
 const calls=createConversationCalls({gateway,publicOrigin:'https://phone.example'}),call=calls.begin(binding,target,'connected');call.ready();await calls.flush();
 assert.equal(edits.length,2);assert.deepEqual(edits[0],edits[1]);assert.match(edits[1].args.card.body.elements[0].content,/V正在电话通话/);assert.equal(edits[1].args.card.body.elements[0].text_size,'notation');
 call.user('你好');call.close();await calls.flush();assert.equal(sent.length,2);assert.equal(edits.length,3);assert.ok(edits.every(a=>a.args.messageId==='owned-card'));assert.match(edits[2].args.card.body.elements[0].content,/V电话通话已结束/);
});
test('live counter uses elapsed time; a slow tick cannot overwrite ended duration or leave a timer',async()=>{
 let at=1000,slow=false,release;const edits=[],scheduled=new Map();let timerId=0;
 const gateway={request:async(method,a)=>{if(method==='send')return {messageId:'timer-card'};edits.push(a.args.card.body.elements[0].content);if(slow&&!a.args.card.body.elements[0].content.includes('已结束'))await new Promise(r=>release=r);return {ok:true,output:{details:{ok:true,messageId:'timer-card'}}};}};
 const calls=createConversationCalls({gateway,publicOrigin:'https://phone.example',now:()=>at,setTimer:(fn,ms)=>{const id=++timerId;scheduled.set(id,{fn,ms});return id;},clearTimer:id=>scheduled.delete(id)});
 const call=calls.begin(binding,target,'timer');call.ready();await calls.flush();assert.match(edits[0],/00:00/);assert.equal(scheduled.size,1);
 const [id,tick]=[...scheduled][0];scheduled.delete(id);at=3500;await tick.fn();assert.match(edits.at(-1),/00:02/);assert.equal(scheduled.size,1);
 const [nextId,next]=[...scheduled][0];scheduled.delete(nextId);at=6000;slow=true;const inFlight=next.fn();assert.ok(release);at=62000;call.close();assert.doesNotMatch(edits.at(-1),/已结束/);
 release();await inFlight;await calls.flush();assert.match(edits.at(-1),/V电话通话已结束 · 1 分 1 秒/);assert.equal(scheduled.size,0);
 const count=edits.length;await next.fn();assert.equal(edits.length,count);
});


test('summaries go to DeepSeek official without thinking and retry a timeout once without losing input',async()=>{
 const requests=[],urls=[];let waits=0;
 // An older setting (grok-4.7) is not sent to DeepSeek: it falls back to deepseek-flash.
 const summarize=callSummarizerFromEnv({VOICE_BOARD_API_KEY:'fixture',VOICE_CALL_SUMMARY_MODEL:'grok-4.7',VOICE_CALL_SUMMARY_REASONING_EFFORT:'low'},{wait:async()=>{waits++;},fetchImpl:async(_,options)=>{
  urls.push(_);requests.push(JSON.parse(options.body));if(requests.length===1)throw Object.assign(Error('provider timeout'),{name:'TimeoutError'});
  return {ok:true,json:async()=>({choices:[{finish_reason:'stop',message:{content:JSON.stringify({kind:'brief',title:'通话已接通',lead:'能听到，声音清楚。',sections:[]})}}]})};
 }});
 assert.deepEqual(await summarize({turns:[{role:'user',text:'请整理通话要点'}]}),{kind:'brief',title:'通话已接通',lead:'能听到，声音清楚。',sections:[]});
 assert.equal(requests.length,2);assert.equal(waits,1);assert.equal(requests[0].reasoning_effort,undefined);assert.deepEqual(requests[0].thinking,{type:'disabled'});
 assert.equal(requests[0].model,'deepseek-flash');assert.deepEqual(urls,['https://api.deepseek.com/chat/completions','https://api.deepseek.com/chat/completions']);
 assert.deepEqual(requests[0].messages,requests[1].messages);assert.equal(requests[1].tools,undefined);
});
test('minutes never use an xAI key or an override URL, and stay off without a DeepSeek key or a model setting',()=>{
 assert.equal(callSummarizerFromEnv({XAI_API_KEY:'fixture',OPENROUTER_API_KEY:'fixture',VOICE_CALL_SUMMARY_MODEL:'grok-4.7'}),null);
 assert.equal(callSummarizerFromEnv({VOICE_BOARD_API_KEY:'fixture'}),null);
 assert.equal(typeof callSummarizerFromEnv({DEEPSEEK_API_KEY:'fixture',VOICE_CALL_SUMMARY_MODEL:'deepseek-flash',VOICE_CALL_SUMMARY_URL:'https://elsewhere.example'}),'function');
});
test('summary failures are bounded and permanent errors are not retried',async()=>{
 for(const status of [401,503]){
  let requests=0;const summarize=callSummarizerFromEnv({DEEPSEEK_API_KEY:'fixture',VOICE_CALL_SUMMARY_MODEL:'deepseek-flash'},{wait:async()=>{},fetchImpl:async()=>{requests++;return{ok:false,status};}});
  await assert.rejects(summarize({turns:[{role:'user',text:'测试'}]}),e=>e.message==='summary-http-'+status&&e.attempts===(status===401?1:2));
  assert.equal(requests,status===401?1:2);
 }
});

test('DM edits follow the native chat ID from its exact send receipt, through ticks and close',async()=>{
 for(const nested of [false,true]){
  const dm={...binding,kind:'dm',sessionKey:'agent:makaron:feishu:direct:ou_alice'},to={...target,sessionKey:dm.sessionKey,to:'ou_alice',accountId:'bot'};
  const edits=[],sends=[],timers=[];let at=1000;
  const gateway={request:async(method,args)=>{
   if(method==='send'){sends.push(args);return nested?{results:[{messageId:'unrelated',chatId:'oc_wrong'},{messageId:'owned',chatId:'oc_alice'}],messageId:'owned'}:{messageId:'owned',chatId:'oc_alice'};}
   assert.equal(args.args.target,'oc_alice','Feishu compares the actual message chat ID');assert.equal(args.args.messageId,'owned');assert.equal(args.sessionKey,dm.sessionKey);assert.equal(args.args.accountId,'bot');edits.push(args.args.card.body.elements[0].content);
   return {ok:true,output:{details:{ok:true,messageId:'owned'}}};
  }};
  const calls=createConversationCalls({gateway,publicOrigin:'https://phone.example',now:()=>at,setTimer:fn=>{timers.push(fn);return 1;},clearTimer:()=>{}}),call=calls.begin(dm,to,'dm');
  call.ready();await calls.flush();at=6000;await timers.pop()();call.user('你好');call.close();await calls.flush();
  assert.match(edits[1],/00:05/);assert.match(edits.at(-1),/已结束 · 5 秒/);assert.equal(sends.length,2);assert.ok(sends.every(s=>s.to==='ou_alice'));
 }
});
test('missing or mismatched DM receipt chat cannot redirect an edit to the user ID or another receipt',async()=>{
 for(const receipt of [{messageId:'owned'},{messageId:'owned',chatId:'ou_alice'},{messageId:'owned',results:[{messageId:'other',chatId:'oc_wrong'}]}]){
  const audit=[],sent=[];let edits=0;const calls=createConversationCalls({publicOrigin:'https://phone.example',audit:e=>audit.push(e),gateway:{request:async(m,a)=>{if(m==='send'){sent.push(a);return receipt;}if(m==='sessions.describe')return {session:null};edits++;throw Error('must not edit');}}});
  const call=calls.begin({...binding,kind:'dm'}, {...target,to:'ou_alice'},'missing-chat');call.ready();call.user('内容保留');call.close();await calls.flush();
  assert.equal(edits,0);assert.equal(sent.length,2);assert.ok(audit.some(e=>e.stage==='status-start'));assert.equal((await calls.read({...binding,kind:'dm'},call.id)).turns.length,1);
 }
});

for(const mismatch of [null,'key','agentId','accountId','nativeDirectUserId','provider','chatType','nativeChannelId'])test(`DM falls back to exact trusted session metadata; mismatch=${mismatch}`,async()=>{
 const dm={...binding,agentId:'makaron',kind:'dm',sessionKey:'agent:makaron:feishu:direct:ou_alice'},to={...target,agentId:'makaron',sessionKey:dm.sessionKey,to:'ou_alice',accountId:'bot'};
 const session={key:dm.sessionKey,agentId:'makaron',origin:{provider:'feishu',accountId:'bot',nativeDirectUserId:'ou_alice',chatType:'direct',nativeChannelId:'oc_alice'}};
 if(mismatch){if(['key','agentId'].includes(mismatch))session[mismatch]='wrong';else session.origin[mismatch]='wrong';}
 let edits=0,lookups=0;const errors=[];
 const calls=createConversationCalls({publicOrigin:'https://phone.example',audit:e=>errors.push(e),gateway:{request:async(m,a)=>{
  if(m==='send')return {messageId:'owned'};
  if(m==='sessions.describe'){lookups++;assert.deepEqual(a,{key:dm.sessionKey,includeDerivedTitles:false,includeLastMessage:false});return {session};}
  edits++;assert.equal(a.args.target,'oc_alice');return {ok:true,output:{details:{ok:true,messageId:'owned'}}};
 }}});
 const call=calls.begin(dm,to,'fallback');call.ready();call.close();await calls.flush();assert.equal(lookups,1);assert.equal(edits,mismatch?0:1);assert.equal(errors.some(e=>e.stage==='status-start'),!!mismatch);
});

test('actor sends and metadata stay scoped while owned lifecycle edits use the host contract',async()=>{
 const methods=[];const dm={...binding,agentId:'makaron',kind:'dm',sessionKey:'agent:makaron:feishu:direct:ou_alice',gateway:{request:async(m,a)=>{
  methods.push(m);if(m==='send')return {messageId:'owned'};
  if(m==='sessions.describe')return {session:{key:a.key,agentId:'makaron',origin:{provider:'feishu',accountId:'bot',nativeDirectUserId:'ou_alice',chatType:'direct',nativeChannelId:'oc_alice'}}};
  throw Error('Actor message edits are not supported');
 }}};
 const calls=createConversationCalls({gateway:{request:async(m,a)=>{assert.equal(m,'tools.invoke');assert.equal(a.args.action,'edit');assert.equal(a.args.target,'oc_alice');assert.equal(a.args.messageId,'owned');methods.push('host-edit');return {ok:true,output:{details:{ok:true,messageId:'owned'}}};}},publicOrigin:'https://phone.example'});
 const call=calls.begin(dm,{...target,agentId:'makaron',sessionKey:dm.sessionKey,to:'ou_alice',accountId:'bot'},'scoped');call.ready();call.user('你好');call.close();await calls.flush();
 assert.deepEqual(methods,['send','sessions.describe','host-edit','send']);
});

test('quiet call retains persistence and fallback summary without creating timers or edits',async()=>{
 const sent=[],audit=[];let timers=0;
 const calls=createConversationCalls({gateway:{request:async(method,args)=>{assert.equal(method,'send');sent.push(args);return {messageId:'summary'};}},publicOrigin:'https://phone.example',audit:e=>audit.push(e),setTimer:()=>{timers++;}});
 const call=calls.begin(binding,target,'quiet',{statusCard:false});call.ready();call.ready();call.user('保留完整记录');await calls.flush();
 assert.equal(sent.length,0);assert.equal(timers,0);assert.equal(audit.filter(e=>e.type==='call.status-suppressed').length,1);
 call.close();call.close();await calls.flush();assert.equal(sent.length,1);
 assert.match(JSON.stringify(JSON.parse(sent[0].message)),/电话纪要/);
 const report=await calls.read(binding,call.id);assert.equal(report.turns[0].text,'保留完整记录');assert.equal(report.summaryState,'unavailable');
 const cancelled=calls.begin(binding,target,'cancelled',{statusCard:false});cancelled.close();await calls.flush();assert.equal(sent.length,1);
});

test('canonical owner can read its authorized legacy report while another actor cannot',async()=>{
 const calls=createConversationCalls({});
 const report=calls.begin(binding,target,'legacy-call',{statusCard:false});report.ready();await calls.flush();
 const current={...binding,id:'canonical-phone',callerId:'verified-owner',accountId:'default',legacyBindings:[binding]};
 assert.ok(await calls.read(current,report.id));
 assert.equal(await calls.read({...current,callerId:'another-actor',legacyBindings:[]},report.id),null);
});

test('owner link with a reply target gets the same call report as Feishu entries, not per-turn cards',async()=>{
 const {createConversationEntries}=await import('../lib/conversation-entries.mjs');
 const {conversationReplyTarget}=await import('../lib/conversation-replies.mjs');
 const group='oc_'+'0'.repeat(32);
 const owner=createConversationEntries([],'x'.repeat(40),{groupChatId:group,replySync:true,accountId:'bot-fixture'}).resolve(new URL('https://phone.example/voice/?entry=tianyi'));
 assert.equal(owner.id,'tianyi');
 const target=conversationReplyTarget(owner,{accounts:{'bot-fixture':{appId:'cli_fixture'}}});
 const sent=[],edits=[];const gateway={request:async(method,args)=>{if(method==='tools.invoke'){edits.push(args);return {ok:true,output:{details:{ok:true,messageId:args.args.messageId}}};}sent.push(args);return {messageId:'om_'+sent.length,chatId:group};}};
 const calls=createConversationCalls({gateway,publicOrigin:'https://phone.example',basePath:'/voice',summarize:async()=>'讨论了周末去郊外露营的装备。'});
 const report=calls.begin(owner,target,'owner-call');assert.ok(report);
 const delivery=createConversationReplyDelivery({gateway,target,ownerId:'owner-call',callReport:report});
 delivery.ready();
 delivery.user('周末露营要带什么',{turnId:'u1'});delivery.begin('r1');delivery.transcript('帐篷、睡袋和头灯是必需的。',{final:true,responseId:'r1'});await delivery.finish({responseId:'r1'});
 delivery.user('那吃的呢',{turnId:'u2'});delivery.begin('r2');delivery.transcript('带些不用冷藏的干粮和足够的水。',{final:true,responseId:'r2'});await delivery.finish({responseId:'r2'});
 await delivery.close();await calls.flush();
 const messages=sent.map(a=>a.message);
 // A live status card and one minutes card; never the per-turn 「语音对话」 card.
 assert.equal(messages.length,2);assert.ok(messages.every(m=>!/语音对话|你问|V 的回答/u.test(m)));
 assert.match(JSON.parse(messages[0]).body.elements[0].content,/V正在电话通话/);
 const card=JSON.parse(messages[1]);assert.match(JSON.stringify(card),/讨论了周末去郊外露营的装备。/);
 assert.ok(sent.every(a=>a.to===group&&a.accountId==='bot-fixture'));
 // The owner page is the bare entry: no phone parameter and never its access token.
 const url=new URL(card.body.elements.at(-1).behaviors[0].default_url);
 assert.equal(url.pathname,'/voice/');assert.equal(url.searchParams.get('phone'),null);assert.equal(url.searchParams.get('call'),report.id);assert.equal(url.hash,'');assert.doesNotMatch(url.href,/x{40}/u);
 const saved=await calls.read(owner,report.id);assert.equal(saved.turns.length,4);
});

test('owner link without a reply target still posts nothing',()=>{
 return import('../lib/conversation-entries.mjs').then(({createConversationEntries})=>{
  const owner=createConversationEntries([],'x'.repeat(40),{}).resolve(new URL('https://phone.example/voice/'));
  const calls=createConversationCalls({gateway:{request:async()=>{throw Error('unexpected send');}}});
  assert.equal(calls.begin(owner,null,'owner-call'),null);
 });
});
