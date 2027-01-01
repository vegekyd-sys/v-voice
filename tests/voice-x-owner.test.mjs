import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {ownerWorkspace} from '../lab/realtime-direct-tools/openclaw/owner.mjs';
import {personalSessionKey} from '../lib/conversation-entries.mjs';

const sessionKey=personalSessionKey('oc_'+'a'.repeat(32));
async function setup(t,perform) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'phone-workspace-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=join(root,'workspace');
  const base=[],calls=[];
  const gateway={ready:true,request:async(method,params)=>base.push({method,params}),
    getToken:()=>{throw Error('token must be resolved only in transport');},
    scopes:['operator.read','operator.write','operator.admin']};
  let hello;
  const client={ready:false,start(){},stop(){this.ready=false;},async request(method,p) {
    calls.push({method,...p});
    if (method==='tools.effective') return {tools:[]};
    if (method==='skills.status') return {skills:[]};
    assert.equal(method,'tools.invoke');
    if (p.name==='write') {
      if (perform) return perform(p);
      await mkdir(dirname(join(workspace,p.args.path)),{recursive:true});
      await writeFile(join(workspace,p.args.path),p.args.content,{flag:'wx'});
    }
    return {ok:true,output:{content:[{type:'text',text:'success'}]}};
  }};
  const owner=ownerWorkspace({gateway,workspace,state:root,sessionKey,connect:opts=>{
    assert.equal(opts.subscribeSessions,false);
    assert.equal(opts.getToken,gateway.getToken);
    assert.deepEqual(opts.caps,['voice-direct-tools','voice-workspace-exec-v1']);
    assert.equal(opts.scopes,gateway.scopes);
    hello=opts.onHelloOk;
    return client;
  }});
  assert.equal(owner.ready,false);
  assert.deepEqual(calls,[]);
  client.ready=true;hello();
  assert.equal(owner.ready,true);
  t.after(()=>owner.stop());
  return {owner,gateway,workspace,root,calls,base};
}

test('X uses one bound Gateway connection for direct tools; normal phone traffic stays on the subscribed connection',async t=>{
  const {owner,calls,base,gateway}=await setup(t);
  const invoke=owner.openLibrary(sessionKey,()=>{});
  const signal=new AbortController().signal;
  await invoke({query:'next'},signal,'lookup');
  // Neither a tool nor its arguments have to be present in a Voice manifest.
  const args={operation:'new',message:'test'};
  const result=await invoke({tool:'synthetic_new_task',args},signal,'first');
  assert.ok(result.ok);
  assert.deepEqual(calls.map(c=>c.method),['tools.effective','skills.status','tools.invoke']);
  assert.ok(calls.every(c=>c.sessionKey===sessionKey&&c.agentId==='makaron'));
  assert.deepEqual(calls.at(-1).args,args);
  assert.throws(()=>owner.request('tools.invoke',{agentId:'makaron',sessionKey:'wrong'}));
  assert.throws(()=>owner.openLibrary('wrong',()=>{}));
  assert.deepEqual(base,[]);
  await owner.request('chat.history',{sessionKey});
  assert.equal(base[0].method,'chat.history');
  gateway.ready=false;
  assert.equal(owner.ready,false);
});

test('a widget revision is written via OpenClaw, confirmed on disk and opened unchanged after redial',async t=>{
  const {owner,calls}=await setup(t);
  const first=owner.openProject('one');
  const html='<button>开始</button>';
  const path=await first.save('开始',html);
  assert.equal(await first.save('开始',html),path);
  const writes=calls.filter(c=>c.name==='write');
  assert.equal(writes.length,1);
  assert.equal(writes[0].args.path,'projects/voice-x/'+path);
  first.close();
  const fresh=owner.openProject('two');
  assert.equal(await fresh.readPage(path),html);
  assert.equal((await fresh.list()).length,1);
  fresh.close();
});

test('a pending grant or false acknowledgement never publishes a page',async t=>{
  for (const receipt of [{ok:true,output:{details:{status:'approval-pending'}}},{ok:true,output:{}}]) {
    const {owner}=await setup(t,()=>receipt);
    const page=owner.openProject('one');
    await assert.rejects(page.save('未写入','<p>test</p>'));
    assert.equal((await page.list()).length,0);
    page.close();
  }
});

test('project folder redirection cannot expose files from a different directory',async t=>{
  const {owner,root,workspace}=await setup(t);
  const path=join(workspace,'projects/voice-x');
  await mkdir(path,{recursive:true});
  await symlink(root,join(path,'widgets'));
  const page=owner.openProject('one');
  await assert.rejects(page.list(),/Invalid project path/);
  page.close();
});
