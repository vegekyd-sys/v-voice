import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {commandRegistry,ownerCommandServer} from '../scripts/candidate/vlab-commands.mjs';
import {argumentHints} from '../scripts/candidate/vlab-native.mjs';
import {imageAddress,illustrated,pictureBatch} from '../scripts/candidate/vlab-attachments.mjs';
import {verifiedLauncher} from '../scripts/candidate/vlab-receipts.mjs';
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
  assert.equal((await ask('A')).result.rows.length,1);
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
const content='A report\n![Chart](image:Chart)';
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
const publish=body=>({argv:['publisher','publish','--title','Report','--input',body]});
async function setup(t) {
  const root=await mkdtemp(join(tmpdir(),'vp-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const program=join(root,'publisher'),socket=join(root,'x.sock');
  await writeFile(program,'',{mode:0o700});
  const p={program,usage:'Make a report',rules:[{
    prefix:['publish'],flags:{'--title':'text','--input':'illustrated'},required:['--title','--input'],fixed:{'--as':'test'},
    write:true,identity:'test',returns:['link'],requiredReturns:['link'],
    verify:{domain:'example.org',prefix:'/report/',url:'link',id:'id',read:['inspect','$id'],content:'body',title:'--title',titlePath:'title'}
  }]};
  const state={admitted:true,read:true,received:[],reads:0,lookups:0};
  const launcher=verifiedLauncher({dir:root,admit:async b=>b===p && state.admitted,
    async execute(args,_,input,cwd){
      if (args[0]==='inspect') {
        state.reads++;
        assert.deepEqual(args,['inspect','fresh']);
        return {ok:true,raw:{identity:'test',id:'fresh',title:'Report',body:'<p>A report</p>'+(state.read?'<img src="resource_123"/>':'')}};
      }
      state.received.push(input);
      assert.equal(input,'A report\n![Chart](@./asset-1.png)');
      assert.deepEqual(await readFile(join(cwd,'asset-1.png')),png);
      return {ok:true,raw:{identity:'test',link:'https://example.org/report/fresh',id:'fresh',unrelated:'hidden'}};
    }});
  const server=await ownerCommandServer(p,launcher);
  await new Promise((done,fail)=>server.once('error',fail).listen(socket,done));
  t.after(()=>server.close());
  const commands=await commandRegistry([{...p,socket}]);
  const a=lab({commands,findPicture:async query=>{
    state.lookups++;
    if (state.revoke) a.enabled=false;
    if (!state.bad && query==='Chart') return {bytes:png};
  }});
  return Object.assign(a,{state,root,p,launcher});
}

test('a different CLI can publish a staged image, verify its own new resource and discard the file',async t=>{
  const {run,state,root,logs}=await setup(t);
  assert.match((await run({skill:'unregistered'})).error,/未/);
  assert.match((await run({query:'publish'})).commands.programs[0].allowed[0],/image:/);
  const one=await run(publish(content));
  assert.deepEqual(one,{ok:true,result:{link:'https://example.org/report/fresh'},proof:{text:true,pictures:1}});
  assert.deepEqual(await run(publish(content)),one);
  assert.deepEqual([state.lookups,state.received.length,state.reads],[1,1,1]);
  assert.equal((await readdir(root)).some(n=>n.startsWith('input-')),false);
  assert.doesNotMatch(JSON.stringify([logs,one]),/iVBOR|resource_123|Chart|hidden|@\.\/asset/);
});

test('missing pictures or a revoked skill prevent submission, partial readback cannot create twice',async t=>{
  const {run,state}=await setup(t);
  state.bad=true;
  assert.equal((await run(publish(content))).submission,'not-submitted');
  state.bad=false;
  state.read=false;
  const first=await run(publish(content));
  assert.equal(first.status,'partial');assert.equal(first.ok,false);
  assert.equal((await run(publish(content))).status,'partial');
  assert.equal(state.received.length,1);
  const b=await setup(t);
  b.state.revoke=true;
  assert.equal((await b.run(publish(content))).ok,false);
  assert.equal(b.state.received.length,0);
});

test('only the returned identifier can be verified, with a durable intent scoped to this call',async t=>{
  const {state,p,launcher}=await setup(t);
  const go=id=>launcher(p,{args:['publish','--title','Report'],body:content,files:[png.toString('base64')]},signal(),false,p.rules[0],id);
  await Promise.all([go('a'),go('a')]);
  await go('a');
  assert.equal(state.received.length,1);
  state.admitted=false;
  assert.equal((await go('a')).ok,false);
  state.admitted=true;
  await go('b');
  assert.equal(state.received.length,2);
});
