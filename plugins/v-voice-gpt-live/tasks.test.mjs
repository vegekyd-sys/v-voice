import test from 'node:test';import assert from 'node:assert/strict';
import {createVoiceTasks} from './tasks.mjs';
const request={voiceSessionId:'call',callId:'tool-call',sessionKey:'agent:makaron:feishu:group:oc_test',question:'实际完整目标'};
test('verified Gateway actor reaches native consult unchanged and the other actor cannot read its task',async()=>{
 const actor={openId:'ou_bob',accountId:'lab',sessionKey:request.sessionKey,chatId:'oc_test',kind:'group',senderIsOwner:false};
 let actual;
 const service=createVoiceTasks({getConfig:()=>({}),agentRuntime:{},consult:async p=>{actual=p;p.onRunStarted({runId:'actor-run'});return {text:'fixture result'};}});
 const result=await service.start(request,'host:bob:group',()=>{},actor);
 assert.equal(actual.senderId,'ou_bob');assert.equal(actual.senderIsOwner,false);assert.equal(actual.voiceActor,actor);assert.equal(actual.messageProvider,'feishu');
 assert.throws(()=>service.read({taskId:result.taskId},'host:alice:group'),/authenticated/);
});
test('public brief is separate from the execution context and replay cannot change it',async()=>{
 const calls=[];const s=createVoiceTasks({getConfig:()=>({}),agentRuntime:{},consult:async p=>{calls.push(p);p.onRunStarted({runId:'r'});return {text:'done'};}});
 await s.start({...request,question:'PRIVATE_EXECUTION_CONTEXT',publicQuestion:'公开任务'},'owner');
 assert.deepEqual(calls[0].taskPresentation,{source:'voice-direct',text:'公开任务'});assert.equal(calls[0].args.question,'PRIVATE_EXECUTION_CONTEXT');
 await assert.rejects(s.start({...request,question:'PRIVATE_EXECUTION_CONTEXT',publicQuestion:'changed'},'owner'),/replay changed/);
 await s.start({...request,callId:'old'},'owner');assert.equal(calls[1].taskPresentation.text,'收到一个语音后台任务。');
 await assert.rejects(s.start({...request,callId:'invalid',publicQuestion:{}},'owner'),/public/);
});
function fixture(control=async()=>({ok:true,queued:true})){const done=Promise.withResolvers();let input,event,started;const service=createVoiceTasks({control,getConfig:()=>({agents:{defaults:{thinkingDefault:'off'}}}),agentRuntime:{real:true},subscribe:fn=>{event=fn;return()=>event=undefined;},consult:async p=>{input=p;p.onRunStarted({runId:'root'});return done.promise;}});const pending=service.start(request,'host',x=>started??=x);return {service,pending,done,get input(){return input;},get id(){return started.taskId;},emit:e=>event(e)};}
test('logical task survives initial yield and uses only the SDK causal final',async()=>{
 const f=fixture();assert.equal(f.service.read({taskId:f.id},'host').status,'running');
 assert.equal(f.input.agentRuntime.real,true);assert.equal(f.input.args.question,request.question);assert.equal(f.input.thinkLevel,'off');
 f.input.onResumeRunStarted({runId:'resumed'});assert.equal(f.service.read({taskId:f.id},'host').status,'running');
 f.done.resolve({text:'子任务已核对，父任务的真正完整结果'});await f.pending;
 assert.deepEqual(f.service.read({taskId:f.id},'host').runs,['root','resumed']);assert.equal(f.service.read({taskId:f.id},'host').text,'子任务已核对，父任务的真正完整结果');
});
test('foreign connection, unknown task and changed replay are rejected',async()=>{
 const f=fixture();assert.throws(()=>f.service.read({taskId:f.id},'foreign'),/authenticated/);await assert.rejects(f.service.cancel({taskId:'foreign'},'host'),/authenticated/);
 await assert.rejects(f.service.start({...request,question:'different'},'host'),/replay changed/);
 assert.equal(f.service.lookup(request,'foreign').found,false);f.done.resolve({text:'result'});await f.pending;
});
test('lost start response is reconciled by original connection/call identity without rerunning',async()=>{
 const f=fixture();let replay;const p=f.service.start(request,'host',x=>replay=x);await new Promise(r=>setImmediate(r));assert.equal(replay.taskId,f.id);assert.equal(f.service.lookup(request,'host').taskId,f.id);
 f.done.resolve({text:'one result'});await Promise.all([f.pending,p]);
});
test('public progress requires actual tool result from that SDK provenance run',async()=>{
 const f=fixture(),p={kind:'commentary',text:'实际查到事实。',provenance:{runId:'child',sequence:1}};
 f.input.onProgress(p);assert.equal(f.service.read({taskId:f.id},'host').progress.length,0);
 f.emit({runId:'other',stream:'tool',data:{phase:'result'}});f.input.onProgress(p);assert.equal(f.service.read({taskId:f.id},'host').progress.length,0);
 f.emit({runId:'child',stream:'tool',data:{phase:'result'}});f.input.onProgress(p);assert.equal(f.service.read({taskId:f.id},'host').progress.length,1);
 f.done.resolve({text:'result'});await f.pending;
});
test('explicit cancellation waits for SDK settlement and cannot later become success',async()=>{
 const f=fixture();let settled=false;const c=f.service.cancel({taskId:f.id},'host').then(x=>{settled=true;return x;});await new Promise(r=>setImmediate(r));assert(f.input.abortSignal.aborted);assert.equal(settled,false);
 f.done.resolve({text:'late must not succeed'});await f.pending;assert.equal((await c).cancelled,true);assert.equal(f.service.read({taskId:f.id},'host').status,'cancelled');
});
test('completed work cannot falsely claim successful cancellation',async()=>{
 const f=fixture();f.done.resolve({text:'done'});await f.pending;assert.deepEqual(await f.service.cancel({taskId:f.id},'host'),{taskId:f.id,cancelled:false,completed:true});
});

test('steer and followup resolve only this owned SDK task and its current continuation',async()=>{
 const calls=[],f=fixture(async input=>{calls.push(input);return {ok:true,queued:true};});
 await assert.rejects(f.service.control({taskId:f.id,mode:'steer',text:'foreign'},'other'),/authenticated/);
 assert.equal(calls.length,0);
 assert.equal((await f.service.control({taskId:f.id,mode:'steer',text:'新版目标'},'host')).applied,false);
 f.input.onResumeRunStarted({runId:'resumed'});
 assert.equal((await f.service.control({taskId:f.id,mode:'followup',text:'追加总结'},'host')).queued,true);
 assert.deepEqual(calls.map(x=>[x.mode,x.runTarget.runId]),[['steer','root'],['followup','resumed']]);
 assert(calls.every(x=>x.sessionKey===request.sessionKey&&x.runTarget.signal===f.input.abortSignal&&x.runTarget.isCurrent()));
 f.done.resolve({text:'新版目标和追加总结'});await f.pending;
 assert.equal((await f.service.control({taskId:f.id,mode:'steer',text:'too late'},'host')).queued,false);
 assert(calls.every(x=>!x.runTarget.isCurrent()));
});
test('control accepted while owner completes does not claim a current queued change',async()=>{
 const queue=Promise.withResolvers(),f=fixture(()=>queue.promise);
 const control=f.service.control({taskId:f.id,mode:'steer',text:'change'},'host');
 f.done.resolve({text:'complete'});await f.pending;queue.resolve({ok:true,queued:true});
 assert.equal((await control).reason,'owner_changed');
});

test('the same admitted task mints its own runtime authority without changing tool or sender policy',async()=>{
 const f=fixture(),calls=[];f.input.agentRuntime.__proto__.runEmbeddedAgent=async p=>calls.push(p);
 const params={runId:'root',senderIsOwner:false,toolsAllow:['memory_search'],abortSignal:f.input.abortSignal};
 await f.input.agentRuntime.runEmbeddedAgent(params);await f.input.agentRuntime.runEmbeddedAgent({...params,runId:'resumed'});
 assert.match(calls[0].toolAuthorityFingerprint,/^[a-f0-9]{64}$/);assert.equal(calls[1].toolAuthorityFingerprint,calls[0].toolAuthorityFingerprint);
 assert.deepEqual(calls[0],{...params,toolAuthorityFingerprint:calls[0].toolAuthorityFingerprint});
 await f.input.agentRuntime.runEmbeddedAgent({...params,toolAuthorityFingerprint:'already-prepared-host-policy'});assert.equal(calls[2].toolAuthorityFingerprint,'already-prepared-host-policy');
 f.done.resolve({text:'done'});await f.pending;
});

test('a timeout stop is recorded as a timeout, not as the caller cancelling',async()=>{
 const f=fixture();const c=f.service.cancel({taskId:f.id,reason:'timeout'},'host');await new Promise(r=>setImmediate(r));
 assert.match(String(f.input.abortSignal.reason?.message),/timed out/);
 f.done.resolve({text:'late'});await f.pending;const receipt=await c;
 assert.equal(receipt.cancelled,true);assert.equal(receipt.reason,'timeout');
 const row=f.service.read({taskId:f.id},'host');assert.equal(row.status,'cancelled');assert.equal(row.cancelReason,'timeout');assert.equal(row.error,'任务超时已停止');
});
test('a cancel without a reason is the caller cancelling',async()=>{
 const f=fixture();const c=f.service.cancel({taskId:f.id},'host');await new Promise(r=>setImmediate(r));f.done.resolve({text:'late'});await f.pending;
 assert.equal((await c).reason,'user');assert.equal(f.service.read({taskId:f.id},'host').error,'任务已取消');
});

function sessionFixture({resume=run=>run}={}){
 const calls=[],reads=[];
 let current;
 const agentRuntime={
  session:{getSessionEntry:q=>{reads.push(q);return current;}},
  runEmbeddedAgent:async p=>calls.push(p),
 };
 const service=createVoiceTasks({agentRuntime,getConfig:()=>({talk:{consultThinkingLevel:'medium'}}),
  resolveSessionModelRef:(_,entry,agentId)=>{
   assert.equal(agentId,'makaron');
   return {provider:entry.providerOverride,model:entry.modelOverride};
  },
  consult:async p=>{
   const sessionTarget={sessionKey:p.sessionKey,sessionId:'s1',agentId:p.agentId,storePath:'store'};
   p.onRunStarted({runId:'initial'});
   const run={sessionTarget,sessionKey:p.sessionKey,sessionId:'s1',thinkLevel:p.thinkLevel};
   await p.agentRuntime.runEmbeddedAgent(run);
   current=undefined;
   await p.agentRuntime.runEmbeddedAgent({...resume(run),runId:'resume'});
   return {text:'done'};
  }});
 const start=(callId,entry)=>{
  current=entry;
  return service.start({...request,callId,model:'forged',provider:'other',thinkLevel:'high',agentHarnessRuntimeOverride:'other'},'host');
 };
 return {start,calls,reads};
}
test('a fresh task follows the bound session; resume and duplicate admission keep the original selection',async()=>{
 const {calls,reads,start}=sessionFixture();
 const first={sessionId:'s1',providerOverride:'one',modelOverride:'alpha',thinkingLevel:'low',fastMode:false,agentRuntimeOverride:'custom'};
 await start('first',first);
 await start('first',undefined);
 await start('second',{sessionId:'s1',providerOverride:'two',modelOverride:'beta',agentHarnessId:'historical'});
 assert.deepEqual(calls.map(r=>[r.provider,r.model,r.thinkLevel,r.fastMode,r.agentHarnessRuntimeOverride]),[
  ['one','alpha','low',false,'custom'],['one','alpha','low',false,'custom'],
  ['two','beta','medium',undefined,undefined],['two','beta','medium',undefined,undefined],
 ]);
 assert.deepEqual(reads,Array(2).fill({agentId:'makaron',sessionKey:request.sessionKey,storePath:'store',readConsistency:'latest'}));
});
test('no pin leaves model and runtime defaults alone even after fallback; never trust RPC preferences',async()=>{
 const {calls,start}=sessionFixture();
 await start('missing',undefined);
 await start('default',{sessionId:'s1',modelProvider:'last',model:'old',agentHarnessId:'old',thinkingLevel:'off'});
 for(const run of calls){
  assert.equal(run.model,undefined);assert.equal(run.provider,undefined);assert.equal(run.agentHarnessRuntimeOverride,undefined);
 }
 assert.equal(calls[2].thinkLevel,'off');
});
test('a replaced session cannot supply options to an admitted task',async()=>{
 const {calls,start}=sessionFixture();
 assert.equal((await start('race',{sessionId:'s2',modelOverride:'foreign'})).status,'error');
 assert.equal(calls.length,0);
});

test('a retry cannot reuse a pinned profile after session rotation or a store change',async()=>{
 for(const resume of [
  run=>({...run,sessionId:'s2',sessionTarget:{...run.sessionTarget,sessionId:'s2'}}),
  run=>({...run,sessionTarget:{...run.sessionTarget,sessionId:'s2'}}),
  run=>({...run,sessionTarget:{...run.sessionTarget,storePath:'another-store'}}),
 ]){
  const {calls,start}=sessionFixture({resume});
  const result=await start('rotate',{sessionId:'s1',providerOverride:'one',modelOverride:'alpha'});
  assert.equal(result.status,'error');
  assert.equal(calls.length,1);
 }
});

test('a child keeps its own execution options and does not read the parent session',async()=>{
 const {calls,reads,start}=sessionFixture({resume:run=>({
  ...run,sessionKey:'agent:makaron:subagent:child',sessionId:'child',
  sessionTarget:{...run.sessionTarget,sessionKey:'agent:makaron:subagent:child',sessionId:'child'},
  provider:'two',model:'beta',thinkLevel:'high',fastMode:true,agentHarnessRuntimeOverride:'child',
 })});
 await start('child',{sessionId:'s1',providerOverride:'one',modelOverride:'alpha',thinkingLevel:'low',fastMode:false,agentRuntimeOverride:'parent'});
 assert.equal(reads.length,1);
 const child=calls[1];
 assert.deepEqual([child.provider,child.model,child.thinkLevel,child.fastMode,child.agentHarnessRuntimeOverride],
  ['two','beta','high',true,'child']);
});
