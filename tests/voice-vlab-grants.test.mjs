import {test} from 'node:test';
import assert from 'node:assert/strict';
import {commandDirectory} from '../scripts/candidate/vlab-commands.mjs';
import {argumentHints} from '../scripts/candidate/vlab-native.mjs';
import {imageAddress,illustrated,pictureBatch} from '../scripts/candidate/vlab-attachments.mjs';
import {createLibrary} from '../scripts/candidate/vlab-tools.mjs';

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

test('live permissions, not an old preview, control new plugins and changed approvals',async()=>{
  const preview={version:1,entries:[{name:fake.id,resolved:false}]};
  const a=lab({preview});
  const hit=(await a.run({query:fake.id})).matches[0];
  assert.equal(hit.gateway,'unavailable');
  const input={tool:fake.id,args:{shelf:'A',units:[{size:5,fields:['count','age']}]}};
  assert.deepEqual((await a.run(input)).result,{rows:[{},{}]});
  assert.deepEqual(a.calls[0].args,input.args);
  assert.equal(a.calls[0].sessionKey,sessionKey);
  assert.equal(a.calls[0].confirm,undefined);
  assert.doesNotMatch(JSON.stringify(a.logs),/private|shelf/);
  a.tools[0].pluginId='different';
  assert.equal((await a.run(input)).ok,false);
  a.tools[0]={...fake};a.tools.shift();
  assert.equal((await a.run(input)).ok,false);
  assert.equal(a.calls.length,1);
  assert.equal(argumentHints({...preview,entries:[...preview.entries,...preview.entries]}).size,0);
});

test('even a positive preview cannot authorize, approve or cause a retry',async()=>{
  const a=lab({preview:{version:1,entries:[{name:fake.id,resolved:true,args:'shelf=string'}]}});
  const hit=(await a.run({query:fake.id})).matches[0];
  assert.equal(hit.gateway,'available');assert.equal(hit.args,'shelf=string');
  const invoke=shelf=>a.run({tool:fake.id,args:{shelf}});
  a.answer={ok:false,requiresApproval:true,error:{message:'private'}};
  const approval=await invoke('a');
  assert.equal(approval.status,'approval');
  assert.doesNotMatch(JSON.stringify(approval),/private/);
  await invoke('a');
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
  assert.deepEqual(await a.run({tool:fake.id}),result);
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
  assert.equal((await ask('D')).status,'unknown');
  assert.equal(a.calls.length,3);
  a.turn=2;
  assert.equal((await ask('C')).status,'unknown');
  a.answer={ok:true,output:{details:{rows:[{}]}}};
  await ask('A');
  assert.equal(a.calls.length,3);
  assert.equal((await a.run({tool:fake.id,args:{shelf:'A',n:1},separate:true})).result.rows.length,1);
  assert.equal(a.calls.length,4);
});

test('only the server can identify this call and a JSON result omits private routing data',async()=>{
  const a=lab({preview:{version:1,entries:[{name:fake.id,resolved:true,args:'sessionKey=string'}]}});
  const hit=(await a.run({query:fake.id,argv:[]})).matches[0];
  assert.equal(hit.args,'sessionKey=current');
  for (const bad of [{session_key:'other'},{sessionKey:'other'},{nested:{sessionKey:'current'}}])
    assert.equal((await a.run({tool:fake.id,args:bad})).ok,false);
  assert.equal(a.calls.length,0);
  const value={sessionKey,results:[{count:7,api_key:'private',endpoint:'internal',file:'/srv/user/secret'}]};
  a.answer={ok:true,output:{content:[{type:'text',text:JSON.stringify(value)}]}};
  const res=await a.run({tool:fake.id,args:{sessionKey:'current'}});
  assert.equal(a.calls[0].args.sessionKey,sessionKey);
  assert.deepEqual(JSON.parse(res.result.text),{results:[{count:7}]});
  a.answer={ok:true,output:{details:{status:'error',reason:'internal'}}};
  assert.equal((await a.run({tool:fake.id})).status,'unknown');
});

test('a busy lease stays unsubmitted for the rest of the turn, then checks again',async()=>{
  let attempts=0;
  const a=lab({enter:async()=>{if (++attempts===1) throw Error('busy');return ()=>{};}});
  for (let i=0;i<2;i++) {
    const result=await a.run({tool:fake.id});
    assert.equal(result.submission,'not-submitted');
    assert.equal(result.retryable,false);
    assert.match(result.error,/未排队/);
  }
  assert.deepEqual([attempts,a.calls.length],[1,0]);
  a.turn=2;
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

test('image input rejects indirect paths and private or ambiguous destinations before any download',async()=>{
  for (const url of ['file:///tmp/a','@./a','<@./a>','https://user:a@public.com/v','http://public.com/p',
    'https://local.lan/a','https://127.0.0.1/p','https://host.com:123/p','https://[::1]/v','image:../a'])
    assert.equal(illustrated('![x]('+url+')'),undefined,url);
  for (const body of ['![missing]','![x][y]\n[y]: @./a','![x](image:a)'.repeat(7),'&lt;img src="file:x"&gt;','<img src="a"/>'])
    assert.equal(illustrated(body),undefined);
  const testAddress=ip=>imageAddress('https://media.example.org/art',async()=>[{address:'8.8.8.8'},{address:ip}]);
  for (const ip of ['172.16.0.1','10.3.4.5','100.64.1.1','::1','127.0.0.3','169.254.169.254']) await assert.rejects(testAddress(ip));
  assert.equal((await testAddress('9.9.9.9')).address,'8.8.8.8');
});

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
test('one missing-image receipt lists every failed position and reuses only the unfinished batch',async()=>{
  const prepare=pictureBatch();
  const pending=Promise.withResolvers(),seen=[];
  const get=async ref=>{
    seen.push(ref);
    if (ref==='missing') throw Error('missing');
    if (ref==='slow') return pending.promise;
    return png;
  };
  const group=prepare(['good','slow','missing','good'],get,signal());
  assert.deepEqual(seen,['good','slow','missing']);
  pending.resolve(null);
  assert.deepEqual((await group).missing,[2,3]);
  const fixed=await prepare(['new','good','other'],get,signal());
  assert.deepEqual(fixed.missing,[]);
  assert.equal(fixed.files.length,3);
  assert.deepEqual(seen,['good','slow','missing','new','other']);
  await prepare(['good'],get,signal());
  assert.equal(seen.length,6);
});

test('cancelling an image batch never waits for a stuck provider or submits a partial result',async()=>{
  const controller=new AbortController();
  const work=pictureBatch()(['pending'],()=>new Promise(()=>{}),controller.signal);
  controller.abort();
  await assert.rejects(work,{name:'AbortError'});
});

test('account requests bytes before admission, and a revocation during staging prevents the second request',async()=>{
  for (const revoke of [false,true]) {
    const steps=[];
    const commands=commandDirectory([{program:'printer',usage:'test',skills:['publish']}],async args=>{
      steps.push(args);
      return args.attachments?{ok:true}:{ok:false,submission:'not-submitted',attachments:['image:Chart']};
    });
    const a=lab({commands,findPicture:async()=>{if(revoke) a.enabled=false;return {bytes:png};}});
    const answer=await a.run({argv:['printer','make']});
    assert.equal(answer.ok,!revoke);
    assert.equal(steps.length,revoke?1:2);
    if (!revoke) {
      assert.equal(steps[0].scope,steps[1].scope);
      assert.deepEqual(steps[1].attachments,[png.toString('base64')]);
    }
  }
});
