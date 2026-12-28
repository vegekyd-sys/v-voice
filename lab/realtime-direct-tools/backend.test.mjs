import test from 'node:test';import assert from 'node:assert/strict';import {setTimeout as delay} from 'node:timers/promises';
import {createBackendDelegation,visibleText} from './backend.mjs';
function fixture(){let status='running',text='真实最终结果',runId='initial',cancelError=false;const calls=[],audit=[],progress=[],delivered=[];
const gateway={request:async(method,args)=>{calls.push({method,args});if(method==='voice.product.task.start')return {taskId:'owned-task',runId:'initial'};if(method==='voice.product.task.read')return {taskId:'owned-task',status,text,runId,runs:['initial',runId],progress:[]};if(method==='voice.product.task.control')return {taskId:args.taskId,ok:true,queued:true};if(method==='voice.product.task.cancel'){if(cancelError)throw Error('cancel unconfirmed');status='cancelled';return {taskId:'owned-task',cancelled:true};}throw Error('Unexpected method '+method);}};
const backend=createBackendDelegation({gateway,sessionKey:'agent:makaron:feishu:group:oc_test',ownerId:'call',pollMs:1,audit:x=>audit.push(x),onProgress:p=>progress.push(p),taskDelivery:{started(){},completed:async(run,text)=>delivered.push({run,text}),failed:async()=>{},cancelled:async()=>{}}});
return {backend,gateway,calls,audit,progress,delivered,start:(signal)=>backend.run({question:'完整查询目标',context:'上海；不要替我付款',callId:'tool',signal}),set:(v)=>{if(v.status)status=v.status;if(v.runId)runId=v.runId;if(v.text)text=v.text;if(v.cancelError!==undefined)cancelError=v.cancelError;}};}
test('one logical SDK task carries full goal and never uses chat latest-text reconciliation',async()=>{
const f=fixture(),p=f.start();await delay(5);assert(f.backend.snapshot());const start=f.calls[0];assert.equal(start.method,'voice.product.task.start');assert.equal(start.args.voiceSessionId,'call');assert.equal(start.args.publicQuestion,'完整查询目标');assert(!start.args.publicQuestion.includes('不要替我付款'));assert.match(start.args.question,/完整查询目标/);assert.match(start.args.question,/不要替我付款/);assert.equal(start.args.model,undefined);
f.set({status:'ok',runId:'causal-resume',text:'子任务完成后的父任务结果'});assert.equal((await p).result,'子任务完成后的父任务结果');assert.deepEqual(f.delivered,[{run:'initial',text:'子任务完成后的父任务结果'}]);assert(!f.calls.some(x=>['agent.wait','chat.history','chat.send'].includes(x.method)));assert.equal(f.backend.snapshot(),null);
});
test('initial parent turn ending and unrelated session events cannot settle the SDK task',async()=>{
 const f=fixture(),p=f.start();await delay(5);f.backend.handleEvent({event:'chat',payload:{runId:'initial',state:'final',message:{text:'初始回合结束'}}});f.backend.handleEvent({event:'chat',payload:{runId:'foreign',state:'final',message:{text:'其他任务结果'}}});await delay(5);assert(f.backend.snapshot());assert.equal(f.delivered.length,0);f.set({status:'ok'});await p;
});
test('no duplicate task starts while one is waiting on its children',async()=>{
const f=fixture(),p=f.start();await delay(5);await assert.rejects(f.start(),/已有一个/);assert.equal(f.calls.filter(x=>x.method==='voice.product.task.start').length,1);f.set({status:'ok'});await p;
});
test('explicit cancel uses exact opaque task and does not publish a late final',async()=>{
const f=fixture(),p=f.start(),rejected=assert.rejects(p,/取消/);await delay(5);await f.backend.cancel();await rejected;assert.deepEqual(f.calls.find(x=>x.method==='voice.product.task.cancel').args,{taskId:'owned-task',reason:'user'});assert.equal(f.delivered.length,0);assert.equal(f.backend.snapshot(),null);
});
test('unconfirmed cancellation blocks another task until exact cancellation is confirmed',async()=>{
const f=fixture(),p=f.start(),rejected=assert.rejects(p,/取消/);await delay(5);f.set({cancelError:true});await assert.rejects(f.backend.cancel(),/unconfirmed/);await assert.rejects(f.start(),/已有一个/);f.set({cancelError:false});await f.backend.cancel();await rejected;assert.equal(f.backend.snapshot(),null);
});
test('lost start response uses exact owned lookup, never submits again',async()=>{
const f=fixture(),original=f.gateway.request;f.gateway.request=async(m,a)=>m==='voice.product.task.start'?Promise.reject(Error('lost response')):m==='voice.product.task.lookup'?{taskId:'owned-task',runs:['initial']}:original(m,a);f.set({status:'ok'});assert.equal((await f.start()).result,'真实最终结果');
});
test('foreign native task result is rejected rather than delivered',async()=>{
const f=fixture(),original=f.gateway.request;f.gateway.request=async(m,a)=>m==='voice.product.task.read'?{taskId:'foreign',status:'ok',text:'other'}:original(m,a);await assert.rejects(f.start(),/不属于/);assert.equal(f.delivered.length,0);
});
test('reasoning, commentary, partial tool output and tool-use messages are not public final',()=>{
for(const m of [{phase:'analysis',text:'private'},{phase:'commentary',text:'progress'},{openclawStreamFallback:{source:'segment'},text:'partial'},{stopReason:'toolUse',text:'tool plan'}])assert.equal(visibleText(m),'');
});

test('control uses the existing opaque task, not a caller supplied run or a fresh delegation',async()=>{
 const f=fixture(),pending=f.start();await delay(5);
 for(const mode of ['steer','followup'])assert.equal((await f.backend.control({mode,text:'用户原要求'})).applied,false);
 assert.deepEqual(f.calls.filter(x=>x.method==='voice.product.task.control').map(x=>x.args),['steer','followup'].map(mode=>({taskId:'owned-task',mode,text:'用户原要求'})));
 assert.equal(f.calls.filter(x=>x.method==='voice.product.task.start').length,1);
 f.set({status:'ok'});await pending;
 assert.equal((await f.backend.control({mode:'steer',text:'late'})).queued,false);
});

test('a status read that times out while the Gateway is busy neither fails nor cancels the task',async()=>{
 // Call 606f9977: one voice.product.task.read TIMEOUT ended a running task.
 const f=fixture(),original=f.gateway.request;let timeouts=2;
 f.gateway.request=async(m,a)=>{if(m==='voice.product.task.read'&&timeouts>0&&f.calls.some(x=>x.method==='voice.product.task.start')){timeouts--;f.calls.push({method:m,args:a});throw Error('Gateway request voice.product.task.read TIMEOUT');}return original(m,a);};
 const p=f.start();await delay(20);
 assert.equal(timeouts,0);assert(f.backend.snapshot());assert.equal(f.calls.some(x=>x.method==='voice.product.task.cancel'),false);
 assert.equal(f.audit.filter(x=>x.type==='backend.read-retry').length,2);
 f.set({status:'ok',text:'忙碌后照常完成'});assert.equal((await p).result,'忙碌后照常完成');
});
test('status reads failing for the whole window still end the task',async()=>{
 const audit=[],calls=[];
 const gateway={request:async(method,args)=>{calls.push(method);if(method==='voice.product.task.start')return {taskId:'owned-task',runId:'initial'};if(method==='voice.product.task.read')throw Error('Gateway request voice.product.task.read TIMEOUT');if(method==='voice.product.task.cancel')return {taskId:'owned-task',cancelled:true};return {};}};
 const backend=createBackendDelegation({gateway,sessionKey:'agent:makaron:feishu:group:oc_test',ownerId:'call',pollMs:1,readFailureMs:30,audit:x=>audit.push(x)});
 await assert.rejects(backend.run({question:'目标',callId:'tool'}),/TIMEOUT/);
 assert(audit.some(x=>x.type==='backend.read-retry'));
});

// 12-04: a two-video task outlived its call; a fixed 10-minute clock cancelled
// it eight seconds before its answer, and the card read 「任务已取消」.
function longTask({idleTimeoutMs=40,maxRuntimeMs=60000,cancelReceipt}={}){
 let status='running',text='两条视频都做好了：链接…';const calls=[],audit=[],delivery=[];
 const gateway={request:async(method,args)=>{calls.push({method,args});
  if(method==='voice.product.task.start')return {taskId:'owned-task',runId:'initial'};
  if(method==='voice.product.task.read')return {taskId:'owned-task',status,text,runId:'initial',runs:['initial'],progress:[]};
  if(method==='voice.product.task.cancel'){const r=cancelReceipt?.()??{taskId:'owned-task',cancelled:true};if(r.cancelled)status='cancelled';return r;}
  throw Error('Unexpected method '+method);}};
 const backend=createBackendDelegation({gateway,sessionKey:'agent:makaron:feishu:group:oc_test',ownerId:'call',pollMs:2,idleTimeoutMs,maxRuntimeMs,audit:x=>audit.push(x),
  taskDelivery:{started(){},progress(){},completed:async(run,t)=>delivery.push({kind:'final',t}),failed:async(run,e)=>delivery.push({kind:'failure',t:String(e.message)}),cancelled:async()=>delivery.push({kind:'cancelled'})}});
 return {backend,calls,audit,delivery,run:()=>backend.run({question:'做两条视频',callId:'tool'}),set:v=>{status=v;},
  event:()=>backend.handleEvent({event:'agent',payload:{runId:'initial',stream:'tool',data:{phase:'start'}}})};
}
test('a task still working long past any fixed clock is not cancelled and delivers its result',async()=>{
 const f=longTask({idleTimeoutMs:40}),p=f.run();
 // Keep working for several idle windows; the call has long gone.
 for(let i=0;i<12;i++){await delay(15);f.event();}
 f.set('ok');
 assert.equal((await p).result,'两条视频都做好了：链接…');
 assert.equal(f.calls.some(x=>x.method==='voice.product.task.cancel'),false);
 assert.deepEqual(f.delivery.map(x=>x.kind),['final']);
});
test('a finished task whose result arrives late still completes when the clock runs out',async()=>{
 // The answer is ready, but the stop request races it: the task reports
 // completed, so the voice side reads it back and delivers it as done.
 const f=longTask({idleTimeoutMs:20,cancelReceipt:()=>{f.set('ok');return {taskId:'owned-task',cancelled:false,completed:true};}}),p=f.run();
 assert.equal((await p).result,'两条视频都做好了：链接…');
 assert.deepEqual(f.delivery.map(x=>x.kind),['final']);
 assert.equal(f.calls.find(x=>x.method==='voice.product.task.cancel').args.reason,'timeout');
 assert(f.audit.some(x=>x.type==='backend.completed'));
});
test('a finished task is never stopped even if its idle window has already passed',async()=>{
 const f=longTask({idleTimeoutMs:1}),p=f.run();f.set('ok');
 // status is read before any clock is looked at
 assert.equal((await p).result,'两条视频都做好了：链接…');
});
test('a task with no sign of work is stopped as a timeout, not shown as the caller cancelling',async()=>{
 const f=longTask({idleTimeoutMs:20}),p=f.run();
 await assert.rejects(p,/没有任何进展，已按超时停止/);
 assert.equal(f.calls.filter(x=>x.method==='voice.product.task.cancel').length,1);
 assert.equal(f.calls.find(x=>x.method==='voice.product.task.cancel').args.reason,'timeout');
 assert.deepEqual(f.delivery.map(x=>x.kind),['failure']);assert.match(f.delivery[0].t,/超时/);
 assert(f.audit.some(x=>x.type==='backend.timeout'&&x.reason==='idle'));
 assert.equal(f.backend.snapshot(),null);
});
test('a task over its total runtime ceiling is stopped as a timeout even while active',async()=>{
 const f=longTask({idleTimeoutMs:60000,maxRuntimeMs:30}),p=f.run();
 const keep=setInterval(()=>f.event(),5);
 await assert.rejects(p,/运行超过 \d+ 分钟，已按超时停止/);clearInterval(keep);
 assert(f.audit.some(x=>x.type==='backend.timeout'&&x.reason==='max-runtime'));
});

test('Stop racing a completed task keeps the original delivery and cannot claim a cancellation',async()=>{
 const calls=[], delivered=[];
 const gateway={async request(method,args){
  calls.push(method);
  if(method==='voice.product.task.start')return {taskId:'t',runId:'r'};
  assert.equal(args.taskId,'t');
  if(method==='voice.product.task.cancel')return {taskId:'t',completed:true,cancelled:false};
  if(method==='voice.product.task.read')return calls.includes('voice.product.task.cancel')
   ?{taskId:'t',status:'ok',text:'已完成的结果'}:{taskId:'t',status:'running'};
  throw Error(method);
 }};
 const backend=createBackendDelegation({gateway,ownerId:'call',sessionKey:'bound',pollMs:10,
  taskDelivery:{started(){},async completed(id,text){delivered.push([id,text]);},async cancelled(){delivered.push('cancelled');}}});
 const pending=backend.run({question:'查询',callId:'one'});
 const retired=assert.rejects(pending,/已完成|已取消/);
 await delay(5);
 assert.deepEqual(await backend.cancel(),{runId:'r',completed:true,cancelled:false});
 await retired;
 assert.deepEqual(delivered,[['r','已完成的结果']]);
 assert.equal(calls.filter(m=>m==='voice.product.task.start').length,1);
 assert.equal(backend.snapshot(),null);
});

test('a late steer receipt cannot update another task on the same call',async()=>{
 const f=fixture(), original=f.gateway.request, queued=Promise.withResolvers();
 f.gateway.request=(method,args)=>method==='voice.product.task.control'?queued.promise:original(method,args);
 const first=f.start();await delay(5);
 const steer=f.backend.control({mode:'steer',text:'补充范围'});await delay(1);
 f.set({status:'ok'});await first;
 f.set({status:'running'});const second=f.start();await delay(5);
 queued.resolve({taskId:'owned-task',ok:true,queued:true});
 const receipt=await steer;
 assert.equal(receipt.ok,false);assert.equal(receipt.queued,false);assert.equal(receipt.reason,'owner_changed');
 assert(f.backend.snapshot());f.set({status:'ok'});await second;
});

test('ambiguous Stop receipts cannot retire the original owner or start a second task',async()=>{
 for(const receipt of [{cancelled:true,completed:true},{cancelled:false},{cancelled:true,completed:'yes'},{completed:true,taskId:'other'}]){
  const f=fixture(),original=f.gateway.request;
  f.gateway.request=(method,args)=>method==='voice.product.task.cancel'?{taskId:'owned-task',...receipt}:original(method,args);
  const pending=f.start();const retired=assert.rejects(pending,/已取消/);await delay(5);
  await assert.rejects(f.backend.cancel(),/尚未确认/);
  await retired;
  assert.equal(f.backend.snapshot().taskId,'owned-task');
  await assert.rejects(f.start(),/已有/);
  f.gateway.request=original;
  assert.equal((await f.backend.cancel()).cancelled,true);
  assert.equal(f.backend.snapshot(),null);
 }
});
