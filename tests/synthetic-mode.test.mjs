// Synthetic-test Candidates (docs/UPDATE-GUIDE.md "合成测试 Candidate"): the one-group Gateway guard, the
// fail-closed start, the page's own word for what it is, and the guard scripts call before dialing.
// All IDs here are made up; the per-model call paths are in lab/realtime-direct-tools/synthetic.test.mjs.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Readable} from 'node:stream';
import {request as httpRequest} from 'node:http';
import {createSyntheticGateway,assertSyntheticEnvironment,classifySyntheticTool,isMediaCommand,syntheticSessionDigest,SYNTHETIC_BACKEND_RULE} from '../lib/synthetic-gateway.mjs';
import {createLiveH5Server} from '../lab/gpt-live-h5/server.mjs';
import {assertSyntheticCandidate,candidateOrigin,readCandidateRelease} from '../scripts/candidate/synthetic-guard.mjs';

const CHAT='oc_'+'a'.repeat(32),GROUP='agent:makaron:feishu:group:'+CHAT;
const OTHER_CHAT='oc_'+'b'.repeat(32),OTHER_GROUP='agent:makaron:feishu:group:'+OTHER_CHAT,DM='agent:makaron:feishu:direct:ou_fixturecaller';
const sha256=value=>createHash('sha256').update(value).digest('hex');

function wrapped(options={}){
  const calls=[],audit=[];
  const inner={ready:true,supportsMethod:()=>true,request:async(method,params)=>{calls.push({method,params});
    if(method==='voice.product.task.start')return {taskId:'task-1',runId:'run-1'};
    if(method==='voice.product.task.read')return {taskId:'task-1',runId:'run-1',runs:['run-1','run-2'],status:'running'};
    if(method==='tools.invoke')return {ok:true,output:{}};
    return {ok:true,messageId:'om_fixture'};}};
  return {calls,audit,gateway:createSyntheticGateway(inner,{sessionKey:GROUP,chatId:CHAT,audit:e=>audit.push(e),...options})};
}
const invoke=(g,name,args,extra={})=>g.request('tools.invoke',{agentId:'makaron',sessionKey:GROUP,name,args,...extra});

test('synthetic gateway: the 接电话 group only, for the session and for every send target',async()=>{
  const {gateway,calls,audit}=wrapped();
  assert.deepEqual(await gateway.request('chat.history',{sessionKey:GROUP,limit:10}),{ok:true,messageId:'om_fixture'});
  await gateway.request('send',{agentId:'makaron',channel:'feishu',to:CHAT,message:'结果'});
  await gateway.request('v.feishu.taskPresentation',{op:'owns',agentId:'makaron',sessionKey:GROUP,runId:'run-1'});
  // Cards and summaries to the group, through the message tool.
  assert.equal((await invoke(gateway,'message',{action:'edit',channel:'feishu',target:CHAT,messageId:'om_fixture',card:{}})).ok,true);
  const allowed=calls.length;
  for(const sessionKey of [DM,OTHER_GROUP])await assert.rejects(gateway.request('chat.history',{sessionKey}),/目标不是接电话群/u);
  await assert.rejects(gateway.request('send',{channel:'feishu',to:OTHER_CHAT,message:'x'}),/目标不是接电话群/u);
  await assert.rejects(gateway.request('send',{channel:'feishu',to:'ou_fixtureperson',message:'x'}),/目标不是接电话群/u);
  await assert.rejects(gateway.request('sessions.describe',{key:DM}),/目标不是接电话群/u);
  await assert.rejects(gateway.request('voice.product.task.start',{sessionKey:DM,voiceSessionId:'v',callId:'c',question:'q'}),/目标不是接电话群/u);
  for(const args of [{action:'send',target:OTHER_CHAT,message:'x'},{action:'send',target:'chat:'+OTHER_CHAT,message:'x'},{action:'send',receive_id:CHAT,open_id:'ou_fixtureperson',message:'x'}])
    assert.equal((await invoke(gateway,'message',args)).error.code,'SYNTHETIC_REFUSED');
  assert.equal((await invoke(gateway,'web_search',{query:'x'},{sessionKey:DM})).ok,false);
  assert.equal(calls.length,allowed,'nothing off the group reached the Gateway');
  assert.deepEqual(audit.filter(e=>e.type==='synthetic.target-refused').map(e=>e.method),['chat.history','chat.history','send','send','sessions.describe','voice.product.task.start','tools.invoke','tools.invoke','tools.invoke','tools.invoke']);
});

test('synthetic gateway: the backend runs in the group, is told it is a test, and only its own tasks are followed',async()=>{
  const {gateway,calls}=wrapped();
  assert.deepEqual(await gateway.request('voice.product.task.start',{sessionKey:GROUP,voiceSessionId:'v',callId:'c',publicQuestion:'q',question:'整理日程'}),{taskId:'task-1',runId:'run-1'});
  assert.equal(calls[0].params.question,'整理日程\n'+SYNTHETIC_BACKEND_RULE);
  await gateway.request('voice.product.task.read',{taskId:'task-1'});
  await gateway.request('agent.wait',{runId:'run-2'});
  await assert.rejects(gateway.request('voice.product.task.read',{taskId:'someone-elses'}),/目标不是接电话群/u);
  await assert.rejects(gateway.request('voice.product.task.cancel',{taskId:'someone-elses',reason:'user'}),/目标不是接电话群/u);
  await assert.rejects(gateway.request('agent.wait',{runId:'another-run'}),/目标不是接电话群/u);
  assert.deepEqual(await gateway.request('voice.product.task.lookup',{voiceSessionId:'other',callId:'c'}),{found:false});
});

test('synthetic gateway: default-deny for other methods; the dry-run backend is opt-in',async()=>{
  const {gateway,calls,audit}=wrapped();
  for(const method of ['voice.feishu.resolve','talk.client.create','talk.client.toolCall','voice.product.device-context','sessions.list'])
    await assert.rejects(gateway.request(method,{sessionKey:GROUP}),/合成测试：未执行/u);
  assert.equal(calls.length,0);
  assert.deepEqual(audit.map(e=>e.type),Array(5).fill('synthetic.rpc-refused'));
  assert.equal(gateway.supportsMethod('voice.feishu.resolve'),false);
  assert.equal(gateway.supportsMethod('v.feishu.taskPresentation'),true);
  let now=0;
  const dry=wrapped({backend:'dry-run',dryRunMs:100,now:()=>now});
  const ack=await dry.gateway.request('voice.product.task.start',{sessionKey:GROUP,voiceSessionId:'v',callId:'c',publicQuestion:'写日历'});
  assert.match(ack.taskId,/^dryrun-/u);
  assert.equal((await dry.gateway.request('voice.product.task.read',{taskId:ack.taskId})).status,'running');
  now=200;
  assert.match((await dry.gateway.request('voice.product.task.read',{taskId:ack.taskId})).text,/模拟的后台结果/u);
  assert.equal(dry.calls.length,0);
  assert.deepEqual(dry.audit.map(e=>[e.type,e.question]),[['backend.dry-run','写日历']]);
});

test('synthetic gateway: reads run, writes outside the group are refused and audited',async()=>{
  const {gateway,calls,audit}=wrapped();
  for(const [name,args] of [['web_search',{query:'x'}],['web_fetch',{url:'https://example.com'}],['memory_search',{query:'x'}],
    ['feishu_calendar_event',{action:'list',start:'2030-01-01'}],['lark_cli',{argv:['calendar','+agenda','--start','2030-01-01']}],['feishu_doc',{action:'read',token:'doc'}]])
    assert.equal((await invoke(gateway,name,args)).ok,true,name);
  const reads=calls.length;
  for(const [name,args] of [['feishu_calendar_event',{action:'create',summary:'x'}],['feishu_calendar_event',{start:'2030-01-01'}],['lark_cli',{argv:['calendar','+create','--summary','x']}],
    ['feishu_doc',{action:'write',content:'x'}],['feishu_wiki',{action:'create'}],['feishu_sheet',{action:'update'}],['exec',{command:'ls'}],['process',{action:'poll',sessionId:'x'}],
    ['sessions_send',{message:'x'}],['send_task_updates',{}],['message',{action:'delete',target:CHAT}]])
    assert.equal((await invoke(gateway,name,args)).error.message,'合成测试：未执行',name);
  assert.equal(calls.length,reads);
  assert.equal(audit.filter(e=>e.type==='synthetic.tool-refused').length,11);
  // The paid media CLI only on opt-in, and only as itself.
  const media=wrapped({media:true});
  assert.equal((await invoke(media.gateway,'exec',{command:"makaron edit --image-model x 'a cat; on the moon'"})).ok,true);
  for(const command of ['makaron edit x; curl example.com','makaron edit "$(id)"','ls','makaron edit x && rm -rf /'])assert.equal((await invoke(media.gateway,'exec',{command})).ok,false,command);
  assert(isMediaCommand("makaron video create --image https://example.com/a.png '小猫'"));
  assert.deepEqual(classifySyntheticTool('process',{action:'poll'},{media:true}),{allowed:true});
});

test('synthetic start fails closed: the 接电话 group and no other entry',()=>{
  const env={VOICE_SYNTHETIC:'1',VOICE_PERSONAL_GROUP_CHAT_ID:CHAT};
  assert.deepEqual(assertSyntheticEnvironment(env,{expectedSessionKey:GROUP}),{sessionKey:GROUP,chatId:CHAT,media:false,backend:'real'});
  for(const [extra,pattern] of [[{VOICE_PERSONAL_GROUP_CHAT_ID:''},/needs VOICE_PERSONAL_GROUP_CHAT_ID/u],[{VOICE_PERSONAL_GROUP_CHAT_ID:OTHER_CHAT},/接电话 group only/u],
    [{VOICE_ENTRIES_FILE:'/fixture/entries.json'},/VOICE_ENTRIES_FILE/u],[{VOICE_DEVICES_FILE:'/fixture/devices.json'},/VOICE_DEVICES_FILE/u],
    [{VOICE_FEISHU_LOGIN_FILE:'/fixture/login.json'},/VOICE_FEISHU_LOGIN_FILE/u],[{VOICE_IOS_PUBLIC_ENTRY:'1'},/Public/u],[{VOICE_SYNTHETIC_BACKEND:'fake'},/dry-run/u]])
    assert.throws(()=>assertSyntheticEnvironment({...env,...extra},{expectedSessionKey:GROUP}),pattern);
  // The real service, started: it stops before it connects to anything.
  const server=fileURLToPath(new URL('../lab/gpt-live-h5/server.mjs',import.meta.url));
  for(const [extra,pattern] of [[{VOICE_PERSONAL_GROUP_CHAT_ID:CHAT,VOICE_ENTRIES_FILE:'/fixture/entries.json'},/refuses VOICE_ENTRIES_FILE/u],[{},/needs VOICE_PERSONAL_GROUP_CHAT_ID/u],[{VOICE_PERSONAL_GROUP_CHAT_ID:CHAT},/接电话 group only/u]]){
    const run=spawnSync(process.execPath,[server],{env:{PATH:process.env.PATH,VOICE_SYNTHETIC:'1',GPT_LIVE_H5_PORT:'1',...extra},encoding:'utf8',timeout:30000});
    assert.notEqual(run.status,0);assert.match(run.stderr,pattern);assert.doesNotMatch(run.stdout,/"ready":true/u);
  }
});

async function page(t,options){
  const bridge=createLiveH5Server({basePath:'/voice',publicOrigin:'https://fixture.trycloudflare.com',accessToken:'fixture-token-with-at-least-32-characters',...options});
  await new Promise(resolve=>bridge.server.listen(0,'127.0.0.1',resolve));t.after(()=>bridge.dispose());
  return await new Promise((resolve,reject)=>{const req=httpRequest(`http://127.0.0.1:${bridge.server.address().port}/voice/`,{headers:{host:'fixture.trycloudflare.com'}},
    response=>resolve(new Response(Readable.toWeb(response)).text()));req.on('error',reject);req.end();});
}

test('a synthetic page says what it is, from the running mode; the guard dials only a synthetic Candidate of the group',async t=>{
  const {gateway}=wrapped();
  const release={version:'synthetic-fixture',label:'合成测试 Candidate'};
  const html=await page(t,{gateway,synthetic:{sessionKey:GROUP},personalReply:{groupChatId:CHAT},candidateRelease:release});
  assert.match(html,/data-synthetic="true"><div class="voice-synthetic-banner"[^>]*>合成测试 · 只连接电话群<\/div>/u);
  const shown=readCandidateRelease(html);
  assert.deepEqual(shown,{...release,synthetic:true,syntheticSession:sha256(GROUP)});
  assert.doesNotMatch(html,new RegExp(CHAT,'u'),'no raw group ID on the page');
  // A release file alone cannot make a page synthetic.
  const acceptance=await page(t,{gateway:{request:async()=>({})},candidateRelease:{...release,synthetic:true,syntheticSession:sha256(GROUP)}});
  assert.equal(readCandidateRelease(acceptance).synthetic,undefined);assert.doesNotMatch(acceptance,/voice-synthetic-banner/u);
  // Nothing but the group: entries, a Feishu login or an unguarded Gateway refuse.
  const hosted={basePath:'/voice',publicOrigin:'https://fixture.trycloudflare.com',accessToken:'fixture-token-with-at-least-32-characters'};
  assert.throws(()=>createLiveH5Server({...hosted,gateway,synthetic:{sessionKey:GROUP},personalReply:{groupChatId:CHAT},
    conversationEntries:[{id:'feishu-dm-fixture',agentId:'makaron',callerId:'tianyi',permissionProfile:'personal-tianyi',sessionKey:DM,accountId:'fixture',kind:'dm',accessToken:'x'.repeat(40)}]}),/接电话 group only/u);
  assert.throws(()=>createLiveH5Server({...hosted,gateway:{request:async()=>({})},synthetic:{sessionKey:GROUP},personalReply:{groupChatId:CHAT}}),/接电话 group only/u);
  assert.throws(()=>createLiveH5Server({...hosted,gateway,synthetic:{sessionKey:GROUP},personalReply:{groupChatId:OTHER_CHAT}}),/接电话 group only/u);

  const serve=body=>async url=>{assert.equal(url,'https://fixture.trycloudflare.com/voice/');return new Response(body,{status:200});};
  const entry='https://fixture.trycloudflare.com/voice/#access=fixture-token';
  assert.deepEqual(await assertSyntheticCandidate(entry,{fetch:serve(html),expectedSessionKey:GROUP}),{ok:true,origin:'https://fixture.trycloudflare.com',version:'synthetic-fixture'});
  await assert.rejects(assertSyntheticCandidate(entry,{fetch:serve(html),expectedSessionKey:OTHER_GROUP}),/not bound to the 接电话 group/u);
  await assert.rejects(assertSyntheticCandidate(entry,{fetch:serve(acceptance),expectedSessionKey:GROUP}),/not a synthetic Candidate/u);
  await assert.rejects(assertSyntheticCandidate(entry,{fetch:serve('<html></html>'),expectedSessionKey:GROUP}),/not a synthetic Candidate/u);
  const never=async()=>{throw Error('must not be fetched');};
  for(const url of ['https://openclaw.tianyi.live/voice/#access=x','http://fixture.trycloudflare.com/voice/','https://api.trycloudflare.com/voice/','https://example.com/voice/','https://fixture.trycloudflare.com/other/'])
    await assert.rejects(assertSyntheticCandidate(url,{fetch:never,expectedSessionKey:GROUP}),/Refused/u,url);
  assert.throws(()=>candidateOrigin('https://openclaw.tianyi.live/voice/'),/production origin/u);
  // The default is the group the service itself compares against.
  assert.equal(syntheticSessionDigest(GROUP),sha256(GROUP));
});
