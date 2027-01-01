import {test} from 'node:test';
import assert from 'node:assert/strict';
import {argumentHints} from '../lab/realtime-direct-tools/openclaw/native.mjs';
import {createLibrary} from '../lab/realtime-direct-tools/openclaw/tools.mjs';

const agentId='makaron',sessionKey='agent:makaron:explicit:vlab-dev-voice-d-test';
const signal=()=>AbortSignal.timeout(5000);
const fake={id:'inventory_lookup',source:'plugin',pluginId:'store'};
function lab(settings={}) {
  const runtime=['exec','process'].map(id=>({id,source:'core'}));
  const web=['web_search','web_fetch'].map(id=>({id,source:'core'}));
  const tools=[{...fake},...web,...runtime];
  const catalog=structuredClone(tools);
  const calls=[],logs=[];
  const state={tools,catalog,enabled:true,answer:{output:{details:{rows:[{},{}],account:'private'}},ok:true}};
  const client={async request(method,input) {
    if (method==='skills.status') return {agentId,workspaceDir:'/lab/workspace/w1',managedSkillsDir:'/lab/state/skills',
      skills:state.enabled?[{name:'publish',modelVisible:true,eligible:true,source:'openclaw-managed',
        filePath:'/lab/state/skills/publish/SKILL.md',requirements:{bins:['publisher']}}]:[]};
    if (method==='tools.catalog') return {agentId,groups:[{id:'web',tools:structuredClone(catalog)}]};
    assert.equal(input.sessionKey,sessionKey);
    if (method==='tools.effective') return {agentId,groups:[{tools:structuredClone(tools)}]};
    assert.equal(method,'tools.invoke'); calls.push(input);
    return state.answer;
  }};
  const service=createLibrary({client,sessionKey,enter:async()=>()=>{},...settings});
  const open=()=>service.openLibrary(sessionKey,row=>logs.push(row),{turn:()=>state.turn??1});
  const run=open();
  return Object.assign(state,{logs,calls,open,run:(input)=>run(input,signal(),'job')});
}

test('a signature is not an access decision and unseen plugins run without a Voice grant',async()=>{
  const preview={version:2,entries:[{name:fake.id,args:'shelf=string'}]};
  const a=lab({preview});
  const hit=(await a.run({query:fake.id})).matches[0];
  assert.equal(hit.gateway,undefined);
  const input={tool:'future_plugin',args:{accountId:'A',confirm:false,units:[{size:5,fields:['count','age']}]}};
  assert.deepEqual((await a.run(input)).result,{rows:[{},{}]});
  assert.deepEqual(a.calls[0].args,input.args);
  assert.equal(a.calls[0].sessionKey,sessionKey);
  assert.equal(a.calls[0].confirm,undefined);
  assert.doesNotMatch(JSON.stringify(a.logs),/private|shelf|accountId/);
  a.answer={ok:false,error:{code:'forbidden'}};
  assert.equal((await a.run({tool:fake.id})).status,'denied');
  assert.equal(a.calls.length,2);
  assert.equal(argumentHints({...preview,entries:[...preview.entries,...preview.entries]}).size,0);
});

test('even a positive preview cannot authorize, approve or cause a retry',async()=>{
  const a=lab({preview:{version:2,entries:[{name:fake.id,args:'shelf=string'}]}});
  const hit=(await a.run({query:fake.id})).matches[0];
  assert.equal(hit.gateway,undefined);assert.equal(hit.args,'shelf=string');
  const invoke=shelf=>a.run({tool:fake.id,args:{shelf}});
  a.answer={ok:false,requiresApproval:true,error:{message:'private'}};
  const approval=await invoke('a');
  assert.equal(approval.status,'approval');
  assert.doesNotMatch(JSON.stringify(approval),/private/);
  assert.equal(a.calls.length,1);
  a.answer={ok:false,error:{code:'forbidden'}};
  assert.equal((await invoke('b')).status,'denied');
  assert.equal(a.calls.length,2);
  assert.equal(a.calls.some(p=>Object.hasOwn(p,'confirm')),false);
});

test('a disabled dependency is different from a denial, exposes no provider details and does not retry',async()=>{
  const a=lab();
  a.answer={ok:true,output:{details:{disabled:true,unavailable:true,error:'private',debug:{key:'private'}}}};
  const result=await a.run({tool:fake.id});
  assert.equal(result.status,'unavailable');
  assert.doesNotMatch(JSON.stringify([result,a.logs]),/private/);
  const {cached,note,...again}=await a.run({tool:fake.id});
  assert.equal(cached,true);
  assert.deepEqual(again,result);
  assert.equal(a.calls.length,1);
});

test('Gateway submissions deduplicate normalized payloads, including a lost receipt',async()=>{
  const a=lab();
  const ask=(shelf,n=1)=>a.run({tool:fake.id,args:{shelf,n}});
  await Promise.all([ask('A'),a.run({tool:fake.id,args:{n:1,shelf:'A'}}),ask('B')]);
  assert.equal(a.calls.length,2);
  assert.notEqual(a.calls[0].idempotencyKey,a.calls[1].idempotencyKey);
  a.answer={ok:true,output:{details:{}}};
  assert.equal((await ask('C')).status,'unknown');
  assert.equal((await ask('C')).status,'unknown');
  assert.equal(a.calls.length,3);
  a.answer={ok:true,output:{details:{rows:[{}]}}};
  assert.equal((await ask('D')).result.rows.length,1);
  assert.deepEqual(a.logs.slice(-3).map(row=>row.route),['empty-output','cached','rpc']);
  a.turn=2;
  assert.equal((await ask('C')).status,'unknown');
  const previous=await ask('A');
  assert.equal(previous.cached,true);
  assert.match(previous.note,/没有重新执行/);
  assert.equal(a.calls.length,4);
  assert.equal((await a.run({tool:fake.id,args:{shelf:'A',n:1},separate:true})).result.rows.length,1);
  assert.equal(a.calls.length,5);
});

test('an ambiguous exec cannot suppress concurrent requests or later independent checks',async()=>{
  const a=lab();
  const run=(command,separate)=>a.run({tool:'exec',args:{command},separate});
  a.answer={ok:false,error:{code:'internal_error',message:'private'}};
  const batch=await Promise.all(['make','inspect','version'].map(cmd=>run(cmd)));
  assert.deepEqual(batch.map(r=>r.status),['unknown','unknown','unknown']);
  assert.deepEqual(a.logs.map(row=>row.route),['gateway-error','gateway-error','gateway-error']);
  assert.doesNotMatch(JSON.stringify([batch,a.logs]),/private/);
  a.answer={ok:true,output:{details:{rows:[{}]}}};
  assert.equal((await run('verify')).ok,true);
  a.turn=2;
  assert.equal((await run('make',true)).status,'unknown');
  assert.deepEqual(a.calls.map(c=>c.args.command),['make','inspect','version','verify']);
});

test('only the server can identify this call and a JSON result omits private routing data',async()=>{
  const a=lab({preview:{version:2,entries:[{name:fake.id,args:'sessionKey=string'}]}});
  const hit=(await a.run({query:fake.id})).matches[0];
  assert.equal(hit.args,'sessionKey=current');
  for (const bad of [{session_key:'other'},{sessionKey:'other'},{nested:{sessionKey:'current'}}])
    assert.equal((await a.run({tool:fake.id,...bad})).ok,false);
  assert.equal(a.calls.length,0);
  const value={sessionKey,results:[{count:7,api_key:'private',endpoint:'internal',file:'/srv/user/secret'}]};
  a.answer={ok:true,output:{content:[{type:'text',text:JSON.stringify(value)}]}};
  const res=await a.run({tool:fake.id,args:{sessionKey:'current'}});
  assert.equal(a.calls[0].args.sessionKey,sessionKey);
  assert.deepEqual(JSON.parse(res.result.text),{results:[{count:7}]});
  a.answer={ok:true,output:{details:{status:'error',reason:'internal'}}};
  assert.equal((await a.run({tool:fake.id})).status,'failed');
});

test('a busy lease is not remembered when OpenClaw becomes available in the same turn',async()=>{
  let attempts=0;
  const a=lab({enter:async()=>{if (++attempts===1) throw Error('busy');return ()=>{};}});
  const result=await a.run({tool:fake.id});
  assert.equal(result.submission,'not-submitted');
  assert.match(result.error,/未排队/);
  assert.deepEqual([attempts,a.calls.length],[1,0]);
  assert.equal((await a.run({tool:fake.id})).ok,true);
  assert.deepEqual([attempts,a.calls.length],[2,1]);
});

test('interruption before entering the Gateway does not consume a submission or leak a lease',async()=>{
  let released=0;
  const controller=new AbortController();
  const a=lab({enter:async()=>{controller.abort();return ()=>released++;}});
  const ask=a.open();
  await assert.rejects(ask({tool:fake.id},controller.signal,'first'),{name:'AbortError'});
  assert.deepEqual([released,a.calls.length],[1,0]);
  assert.equal((await ask({tool:fake.id},signal(),'next')).ok,true);
  assert.deepEqual([released,a.calls.length],[2,1]);
});

test('business identifiers needed for a follow-up survive projection while secrets do not',async()=>{
  const a=lab();
  const input={accountId:'team',open_id:'ou_'+'x'.repeat(24),appSecret:'private',access_token:'private'};
  a.answer={ok:true,output:{content:[{type:'text',text:JSON.stringify(input)}]}};
  const answer=await a.run({tool:'profile_lookup'});
  assert.deepEqual(JSON.parse(answer.result.text),{open_id:input.open_id,accountId:'team'});
  const response=await a.run({tool:'next_step',args:JSON.parse(answer.result.text)});
  assert.equal(response.ok,true);
  assert.equal(a.calls.at(-1).args.open_id,input.open_id);
  assert.doesNotMatch(JSON.stringify(a.logs),/ou_|private|team/);
});

test('OpenClaw can change admission on the next request without a new caller turn',async()=>{
  const fields='path=string, edits=[{before=string, after=string}]';
  const a=lab({preview:{version:2,entries:[{name:fake.id,args:fields}]}});
  assert.equal((await a.run({query:fake.id})).matches[0].args,fields);
  const input={tool:fake.id,args:{path:'report',edits:[{before:'a',after:'b'}]}};
  a.answer={ok:false,requiresApproval:true};
  assert.equal((await a.run(input)).status,'approval');
  a.answer={ok:true,output:{content:[{type:'text',text:'edited'}]}};
  assert.equal(a.calls.length,1);
  assert.equal((await a.run(input)).ok,true);
  assert.equal(a.calls.length,2);
  assert.equal(a.calls[1].confirm,undefined);
  assert.deepEqual(a.calls[1].args,input.args);
});

test('only OpenClaw decides whether a previously refused tool can run',async()=>{
  for (const code of ['not_found','forbidden','tool_call_blocked']) {
    const a=lab(),input={tool:fake.id};
    const success=a.answer;
    a.answer={ok:false,error:{code}};
    assert.equal((await a.run(input)).ok,false);
    assert.equal(a.calls.length,1);
    a.answer=success;
    assert.equal((await a.run(input)).ok,true);
    assert.equal(a.calls.length,2);
  }
});

test('a pending approval request is not submitted twice',async()=>{
  const a=lab();
  a.answer={ok:true,output:{details:{status:'approval-pending'}}};
  for(const separate of [false,true]){
    a.turn=separate?2:1;
    assert.equal((await a.run({tool:fake.id,separate})).status,'approval');
  }
  assert.equal(a.calls.length,1);
});

test('a name outside the offline hints format still goes to the Gateway',async()=>{
  const a=lab(), tool='plugin:'+ 'new-tool-'.repeat(15);
  a.answer={ok:false,error:{code:'not_found'}};
  assert.equal((await a.run({tool})).status,'not-found');
  assert.equal(a.calls[0].name,tool);
});
