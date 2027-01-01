import {validateVoiceTaskControl} from '../../lib/voice-task-control.mjs';
import {randomUUID,createHash} from 'node:crypto';

// Resolve only persisted choices, not the provider/model/harness that happened
// to finish the previous turn. The SDK owns aliases and per-model runtime defaults.
function sessionRunOptions({agentRuntime,resolveSessionModelRef,cfg,agentId,sessionKey,run}) {
 const {storePath}=run.sessionTarget;
 const entry=agentRuntime.session.getSessionEntry({agentId,sessionKey,storePath,readConsistency:'latest'});
 if(!entry)return {};
 if(entry.sessionId!==run.sessionId)throw Error('Voice task session changed after admission');
 const options={};
 if(entry.modelOverride){
  const {provider,model}=resolveSessionModelRef(cfg,entry,agentId);
  options.provider=provider;
  options.model=model;
 }
 if(entry.thinkingLevel)options.thinkLevel=entry.thinkingLevel;
 if(typeof entry.fastMode==='boolean')options.fastMode=entry.fastMode;
 if(entry.agentRuntimeOverride)options.agentHarnessRuntimeOverride=entry.agentRuntimeOverride;
 return options;
}

// The authenticated telephone connection owns the task, independently of media.
// Public OpenClaw SDK admission owns execution, child lineage and continuation.
export function createVoiceTasks({resolveSessionModelRef,consult,control,agentRuntime,getConfig,logger,subscribe}){
 const tasks=new Map(),requests=new Map();
 const requestKey=(p,conn)=>JSON.stringify([conn,p?.voiceSessionId,p?.callId]);
 const owned=(p,conn)=>{
  const row=tasks.get(p?.taskId);
  if(!row||!conn||row.ownerConnId!==conn)throw Error('Voice task requires its authenticated owner');
  return row;
 };
 const snapshot=r=>({taskId:r.taskId,runId:r.runId,runs:[...r.runs],status:r.status,text:r.text,error:r.error,progress:[...r.progress],...(r.cancelReason?{cancelReason:r.cancelReason}:{})});
 const clean=()=>{for(const [id,r] of tasks)if(r.expiresAt<Date.now()){tasks.delete(id);requests.delete(r.requestKey);}};
 return {
  async start(params,connId,onStarted,voiceActor){
   clean();
   if(!connId||typeof params?.voiceSessionId!=='string'||!params.voiceSessionId||typeof params.callId!=='string'||!params.callId||typeof params.question!=='string'||!params.question.trim()||params.question.length>32768)throw Error('Invalid Voice task');
   const match=/^agent:([^:]+):feishu:(?:group|direct|dm):(?:oc_|ou_)[A-Za-z0-9]+$/.exec(params.sessionKey??'');
   if(!match)throw Error('Voice task requires its bound Feishu session');
   if(params.publicQuestion!==undefined&&(typeof params.publicQuestion!=='string'||!params.publicQuestion.trim()||params.publicQuestion.length>32768))throw Error('Invalid public Voice task question');
   const publicQuestion=params.publicQuestion??'收到一个语音后台任务。';
   const key=requestKey(params,connId),existing=requests.get(key);
   if(existing){
    if(existing.sessionKey!==params.sessionKey||existing.question!==params.question||existing.publicQuestion!==publicQuestion)throw Error('Voice task replay changed its input');
    onStarted?.(await existing.accepted.promise);await existing.done.promise;return snapshot(existing);
   }
   if(tasks.size>=512)throw Error('Voice task capacity reached');
   const cfg=getConfig(),taskId=randomUUID(),controller=new AbortController(),accepted=Promise.withResolvers(),done=Promise.withResolvers();
   void accepted.promise.catch(()=>{});
   const row={taskId,ownerConnId:connId,requestKey:key,sessionKey:params.sessionKey,question:params.question,publicQuestion,controller,accepted,done,status:'starting',runs:[],progress:[],expiresAt:Infinity};
   tasks.set(taskId,row);requests.set(key,row);
   // The public runtime accepts an opaque Gateway-side tool-authority identity.
   // Its Worker bridge validates that identity, then translates it to the
   // Worker's independently prepared tool policy. Never take it from RPC input,
   // and never change toolsAllow, sender identity, or configured permissions.
   const authority=createHash('sha256').update(JSON.stringify([connId,taskId,randomUUID()])).digest('hex');
   const ownedRuntime=Object.create(agentRuntime);
   // The SDK has checked admission and model locks by this point. Pin one
   // snapshot per logical task; never apply it to a different session or child.
   let selection;
   Object.defineProperty(ownedRuntime,'runEmbeddedAgent',{value:async run=>{
    const target=run.sessionTarget;
    const bound=target?.sessionKey===row.sessionKey&&target.agentId===match[1]&&run.sessionKey===row.sessionKey;
    if(bound){
     // A reset can keep the same Feishu key. Never carry an earlier task's
     // settings into a replacement session, even when the SDK retries.
     if(!run.sessionId||target.sessionId!==run.sessionId||
        (selection&&(selection.sessionId!==run.sessionId||selection.storePath!==target.storePath))){
      throw Error('Voice task session changed after admission');
     }
     selection??={sessionId:run.sessionId,storePath:target.storePath,
      options:sessionRunOptions({agentRuntime,resolveSessionModelRef,cfg,agentId:match[1],sessionKey:row.sessionKey,run})};
    }
    return agentRuntime.runEmbeddedAgent({...run,...(bound?selection.options:{}),toolAuthorityFingerprint:run.toolAuthorityFingerprint??authority});
   }});

   const toolResults=new Set(),unsubscribe=subscribe?.(event=>{if(event.stream==='tool'&&event.data?.phase==='result')toolResults.add(event.runId);});
   const started=value=>{
    if(typeof value?.runId!=='string')throw Error('Voice SDK returned no admitted run');
    if(!row.runs.includes(value.runId))row.runs.push(value.runId);
    row.runId=value.runId;row.status='running';
    const receipt={taskId,runId:row.runs[0]};accepted.resolve(receipt);onStarted?.(receipt);
   };
   try{
    const result=await consult({cfg,agentRuntime:ownedRuntime,logger,agentId:match[1],sessionKey:params.sessionKey,
     ...(voiceActor?{senderId:voiceActor.openId,senderIsOwner:voiceActor.senderIsOwner,messageProvider:'feishu',voiceActor}:{}),
     args:{question:params.question},transcript:[],surface:'a V Voice telephone',userLabel:'User',questionSourceLabel:'user',
     runIdPrefix:'voice-product-task',lane:'talk',thinkLevel:cfg.talk?.consultThinkingLevel??cfg.agents?.defaults?.thinkingDefault,
     taskPresentation:{source:'voice-direct',text:publicQuestion},
     abortSignal:controller.signal,onRunStarted:started,onResumeRunStarted:started,
     onProgress:p=>{if(toolResults.has(p.provenance?.runId)){row.progress.push(p);if(row.progress.length>100)row.progress.shift();}},
     continuationContext:{identity:{delegationItemId:taskId,delegationGeneration:1},ownerConnId:connId,
      voiceSessionId:params.voiceSessionId,ownerGeneration:taskId,isCurrent:()=>tasks.get(taskId)===row&&!controller.signal.aborted},
    });
    controller.signal.throwIfAborted();
    if(typeof result?.text!=='string'||!result.text.trim())throw Error('Voice SDK returned no complete task result');
    row.status='ok';row.text=result.text;
   }catch(error){row.status=controller.signal.aborted?'cancelled':'error';row.error=controller.signal.aborted?(row.cancelReason==='timeout'?'任务超时已停止':row.cancelReason==='failure'?'任务出错已停止':'任务已取消'):'V 后台任务未完成';accepted.reject(error);logger?.warn?.(`Voice task failed: ${error?.name??'Error'}`);}
   finally{unsubscribe?.();row.expiresAt=Date.now()+600000;done.resolve();}
   return snapshot(row);
  },
  read(params,connId){return snapshot(owned(params,connId));},
  lookup(params,connId){const r=requests.get(requestKey(params,connId));return r?snapshot(owned({taskId:r.taskId},connId)):{found:false};},
  async control(params,connId){
   const r=owned(params,connId),input=validateVoiceTaskControl(params);
   const current=()=>tasks.get(r.taskId)===r&&r.status==='running'&&!r.controller.signal.aborted;
   if(!current())return {taskId:r.taskId,ok:false,active:false,queued:false,reason:'no_active_run'};
   if(input.mode==='cancel')return {taskId:r.taskId,ok:false,queued:false,reason:'use_explicit_cancel'};
   const result=await control({sessionKey:r.sessionKey,...input,runTarget:{runId:r.runId,signal:r.controller.signal,isCurrent:current}});
   if(result.queued&&!current())return {taskId:r.taskId,ok:false,queued:false,applied:false,queueAcceptedBeforeOwnerChanged:true,reason:'owner_changed'};
   return {...result,taskId:r.taskId,...(result.queued?{applied:false}:{})};
  },
  async cancel(params,connId){
   const r=owned(params,connId);
   if(r.status==='ok')return {taskId:r.taskId,cancelled:false,completed:true};
   // Why it stops stays with the task, so a timeout is never shown as the caller's cancellation.
   const reason=['timeout','failure'].includes(params?.reason)?params.reason:'user';
   r.cancelReason??=reason;
   r.controller.abort(Error(reason==='timeout'?'Voice task timed out':reason==='failure'?'Voice task stopped after a failure':'Voice task explicitly cancelled'));await r.done.promise;
   return {taskId:r.taskId,cancelled:r.status==='cancelled',...(r.status==='ok'?{completed:true}:{}),reason:r.cancelReason};
  },
 };
}
