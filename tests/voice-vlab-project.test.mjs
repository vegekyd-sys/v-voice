import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,readFile,readdir,rm,writeFile,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {sharedProjects} from '../lab/realtime-direct-tools/openclaw/project.mjs';
import {labGateway} from '../scripts/candidate/vlab-gateway.mjs';
import {createConversationEntries} from '../lib/conversation-entries.mjs';
import {voiceWorkspace,workspaceDisplay} from '../lab/realtime-direct-tools/voice-workspace.mjs';
import {serveWorkspace} from '../lab/realtime-direct-tools/workspace-worker.mjs';

const sessionKey='agent:makaron:explicit:vlab-dev-voice-d-test';
const project='projects/voice-d-test';
const request={voiceSessionId:'first',callId:'tool',sessionKey,publicQuestion:'给倒计时加一个暂停键'};
const draft = change => change.context.match(/(\.draft-[a-f0-9-]+-[^ /。]+\.html)/u)[1];
async function fixture(t) {
  const folder=await realpath(await mkdtemp(join(tmpdir(),'vd-')));
  const dir=join(folder,'widgets');
  await mkdir(dir);
  const socket=join(folder,'w.sock');
  const worker=await serveWorkspace(socket,folder);
  t.after(async()=>{worker.close();await rm(folder,{recursive:true,force:true});});
  const projects=sharedProjects({dir,project,assets:join(folder,"assets")});
  const received=[];
  const phone=async id=>{
    const w=voiceWorkspace(socket,folder,{request:async p=>{received.push(p);return {shown:true};},close(){}},projects.openProject(id));
    t.after(()=>w.close());
    await w.ready;
    return w;
  };
  return {dir,projects,received,phone,folder};
}

test('VLab binding is server-only, explicit, single-owner and cannot enable Feishu reply sync',()=>{
  const token='x'.repeat(48);
  const link=new URL('https://test.invalid/voice/?sessionKey=anything');
  const lab=createConversationEntries([],token,{},sessionKey);
  assert.equal(lab.resolve(link).sessionKey,sessionKey);
  assert.deepEqual(lab.replyBindings(),[]);
  assert.notEqual(createConversationEntries([],token).resolve(link).sessionKey,sessionKey);
  for(const key of ['','agent:makaron:feishu:group:test','agent:someone:explicit:vlab-dev-voice-d-test',sessionKey+'/..'])
    assert.throws(()=>createConversationEntries([],token,{},key));
  assert.throws(()=>createConversationEntries([],token,{replySync:true},sessionKey));
  assert.throws(()=>createConversationEntries([],'',{},sessionKey));
});

test('OpenClaw creates, Voice opens and edits, background updates the actual screen and a fresh call reopens the latest',async t=>{
  const {phone,dir,projects,received}=await fixture(t);
  const first='节拍练习-1730000000000-abcdef01.html';
  await writeFile(join(dir,first),'<button>开始</button>');
  const voice=await phone('first');
  assert.equal((await voice.app.execute({action:'open',title:'节拍练习'})).shown,true);
  const next=await voice.app.execute({action:'open',title:'节拍练习',html:'<button>变速</button>'});
  assert.equal(next.saved,true);
  const job=await projects.begin('first');
  assert.ok(job.context.includes(project+'/'+next.path));
  await writeFile(join(dir,draft(job)),'<button>变速</button><button>静音</button>');
  const done=await job.finish();
  assert.ok(done.shown);
  assert.match(received.at(-1).html,/静音/u);
  assert.equal(await readFile(join(dir,first),'utf8'),'<button>开始</button>');
  voice.close();
  const second=await phone('second');
  const reopened=await second.app.execute({action:'open',title:'节拍练习'});
  assert.equal(reopened.path,done.path);
  assert.equal((await readdir(dir)).length,3);
});

test('ending a call leaves authorized work alive, drops the old screen and keeps a new session independent',async t=>{
  const {phone,dir,projects,received}=await fixture(t);
  const voice=await phone('first');
  const original=await voice.app.execute({action:'open',title:'倒计时',html:'<button>开始</button>'});
  const job=await projects.begin('first');
  voice.close();
  assert.throws(()=>projects.begin('first'));
  const other=await phone('second');
  await writeFile(join(dir,draft(job)),'<button>暂停</button>');
  assert.equal((await job.finish()).shown,false);
  assert.equal(received.length,1);
  const result=await other.app.execute({action:'open',title:'倒计时'});
  assert.notEqual(result.path,original.path);
  assert.equal(received.at(-1).html,'<button>暂停</button>');
});

test('a late background draft and another open phone cannot overwrite a newer revision',async t=>{
  const {phone,dir,projects,received}=await fixture(t);
  const first=await phone('one');
  await first.app.execute({action:'open',title:'小钟',html:'first'});
  const second=await phone('two');
  const job=await projects.begin('one');
  await first.app.execute({action:'open',title:'小钟',html:'second'});
  await writeFile(join(dir,draft(job)),'late');
  await assert.rejects(job.finish(),{code:'STALE'});
  assert.equal((await second.app.execute({action:'open',title:'小钟',html:'old'})).saved,false);
  assert.equal((await second.app.execute({action:'open',path:'widgets/'+draft(job)})).shown,false);
  await second.app.execute({action:'open',title:'小钟'});
  assert.equal(received.at(-1).html,'second');
  assert.equal((await second.app.execute({action:'open',title:'小钟',html:'third'})).saved,true);
  assert.equal(await readFile(join(dir,draft(job)),'utf8'),'late');
});

test('never publish a symlink, oversize draft or a page for an inactive view',async t=>{
  const {phone,dir,projects,received,folder}=await fixture(t);
  const voice=await phone('one');
  await voice.app.execute({action:'open',title:'讲解',html:'first'});
  const bad=await projects.begin('one');
  await writeFile(join(folder,'file'),'not a page');
  await symlink(join(folder,'file'),join(dir,draft(bad)));
  await assert.rejects(bad.finish());
  const huge=await projects.begin('one');
  await writeFile(join(dir,draft(huge)),'X'.repeat(65537));
  await assert.rejects(huge.finish());
  const job=await projects.begin('one');
  await voice.app.execute({action:'close'});
  await writeFile(join(dir,draft(job)),'saved but not displayed');
  assert.equal((await job.finish()).shown,false);
  assert.equal(received.at(-1).action,'close');
});

async function transport(t,overrides={}) {
  const f=await fixture(t);
  const phone=await f.phone('first');
  await phone.app.execute({action:'open',title:'倒计时',html:'start'});
  let onEvent,releases=0;
  const sent=[];
  const gateway=await labGateway({port:24993,token:'fixture',sessionKey,projects:f.projects,
    lease:async()=>()=>releases++,
    connect:async options=>{
      assert.equal(options.url,'ws://127.0.0.1:24993');
      assert.equal(options.scopes,undefined); // use the existing Voice account defaults
      assert.equal(options.caps,undefined);
      assert.equal(options.subscribeSessions,false);
      onEvent=options.onEvent;
      return {ready:true,request:async(method,params)=>{
        sent.push({method,params});
        if(method==='chat.send')return {runId:params.idempotencyKey};
        if(method==='chat.abort')return {aborted:true,runIds:[params.runId]};
        assert.fail('unexpected method '+method);
      }};
    },...overrides});
  const rpc=(what,p)=>gateway.request('voice.product.task.'+what,p);
  const event=(id,state='final',at=sessionKey,text='保留开始按钮，已加暂停。')=>onEvent({event:'chat',payload:{
    runId:id,sessionKey:at,state,message:{role:'assistant',content:[{type:'text',text}]}}});
  return {...f,phone,redial:f.phone,sent,rpc,event,gateway,releases:()=>releases};
}

test('an interactive receipt follows the exact owner call, tool call and background run only',async t=>{
  const {gateway,sent,rpc,event,dir}=await transport(t);
  const {runId}=await rpc('start',request);
  const owner={...request,runId};
  assert.equal(gateway.projectReceipt(owner),undefined);
  await writeFile(join(dir,draft({context:sent[0].params.message})),'<button>暂停</button>');
  await event(runId);
  assert.deepEqual(gateway.projectReceipt(owner),{shown:true});
  for (const field of ['voiceSessionId','callId','runId'])
    assert.equal(gateway.projectReceipt({...owner,[field]:'other'}),undefined);
});

test('only a confirmed isolated run publishes; completion after hangup never sends or plays on a new session',async t=>{
  const {gateway,sent,phone,rpc,event,releases,dir,received}=await transport(t);
  const a=await rpc('start',request);
  assert.equal((await rpc('lookup',request)).runId,a.runId);
  assert.equal((await rpc('start',request)).runId,a.runId);
  assert.equal(sent.length,1);
  const [{method,params}]=sent;
  assert.equal(method,'chat.send');
  assert.equal(params.sessionKey,sessionKey);
  assert.equal(params.deliver,false);
  assert.equal(params.idempotencyKey,a.runId);
  assert.match(params.message,/projects\/voice-d-test\/widgets\/倒计时-/u);
  await writeFile(join(dir,draft({context:params.message})),'<button>暂停</button>');
  phone.close();
  await event(a.runId,'status');
  await event('different');
  await event(a.runId,'final','unrelated');
  assert.equal(releases(),0);
  assert.equal((await rpc('read',a)).status,'running');
  await event(a.runId);
  await event(a.runId);
  const receipt=await rpc('read',a);
  assert.equal(receipt.status,'ok');
  assert.deepEqual(gateway.projectReceipt({...request,runId:a.runId}),{shown:false});
  assert.match(receipt.text,/已加暂停/u);
  assert.equal(received.length,1);
  assert.equal((await readdir(dir)).length,2);
  assert.equal(releases(),1);
  assert.equal(sent.length,1);
});

test('restrict lab calls to one session and abort only the admitted run',async t=>{
  const {gateway,sent,rpc,event,releases}=await transport(t);
  for(const method of ['send','agent','chat.send','sessions.list','tools.invoke','chat.history','voice.product.task.control'])
    await assert.rejects(gateway.request(method,{sessionKey:'foreign'}));
  await assert.rejects(rpc('start',{...request,sessionKey:'foreign'}));
  await assert.rejects(rpc('start',{...request,voiceSessionId:'guest'}));
  assert.deepEqual(await gateway.request('tools.catalog'),{groups:[]});
  assert.equal(sent.length,0);
  const a=await rpc('start',request);
  await assert.rejects(rpc('cancel',{taskId:'other'}));
  assert.equal((await rpc('cancel',a)).cancelled,true);
  await event(a.runId);
  assert.deepEqual(sent.at(-1),{method:'chat.abort',params:{sessionKey,runId:a.runId}});
  assert.equal(releases(),1);
  assert.equal((await rpc('read',a)).status,'cancelled');
});

test('an unavailable lab or a non-lab port never falls back to personal V',async t=>{
  for(const bad of [{port:1234},{sessionKey:'agent:makaron:feishu:group:example'}])
    await assert.rejects(labGateway({port:24993,sessionKey,token:'fixture',...bad}),/isolated VLab/);
  const {sent,rpc}=await transport(t,{lease:async()=>{throw Error('busy');}});
  await assert.rejects(rpc('start',request),/busy/);
  assert.equal(sent.length,0);
  assert.deepEqual(await rpc('lookup',request),{found:false});
});

test('a backend-authored plain HTML page needs no Voice naming convention; in-place changes are protected',async t=>{
  const {phone,dir,projects,received}=await fixture(t);
  const path=join(dir,'光线小实验.html');
  await writeFile(path,'<p>from backend</p>');
  const w=await phone('first');
  const r=await w.app.execute({action:'open', title:'光线小实验'});
  assert.equal(r.path,'widgets/光线小实验.html');
  assert.equal(received.at(-1).html,'<p>from backend</p>');
  const job=await projects.begin('first');
  await writeFile(join(dir,draft(job)),'too late');
  await writeFile(path,'<p>backend changed it again</p>');
  await assert.rejects(job.finish(),{code:'STALE'});
  const update={action:'open',title:'光线小实验',html:'<button>voice</button>'};
  assert.equal((await w.app.execute(update)).saved,false);
  await w.app.execute({action:'open',title:'光线小实验'});
  const saved=await w.app.execute(update);
  assert.equal(saved.saved,true);
  assert.equal(await readFile(path,'utf8'),'<p>backend changed it again</p>');
  const next=await phone('next');
  assert.equal((await next.app.execute({action:'open',title:'光线小实验'})).path,saved.path);
});

test('two competing saves from a common base create only one new revision',async t=>{
  const {phone,dir}=await fixture(t);
  const a=await phone('one');
  const put=(w,html)=>w.app.execute({action:'open',title:'同时操作',html});
  await put(a,'base');
  const b=await phone('two');
  await b.app.execute({action:'open',title:'同时操作'});
  const results=await Promise.all([put(a,'A'),put(b,'B')]);
  assert.equal(results.filter(x=>x.saved).length,1);
  assert.equal(results.filter(x=>!x.shown).length,1);
  assert.equal((await readdir(dir)).length,2);
});

test('an aborted lab task keeps a draft unpublished and releases the lease only once',async t=>{
  const {rpc,dir,sent,event,releases}=await transport(t);
  const a=await rpc('start',request);
  await writeFile(join(dir,draft({context:sent[0].params.message})),'partial');
  await event(a.runId,'aborted');
  await event(a.runId);
  assert.equal((await rpc('read',a)).status,'cancelled');
  assert.equal(releases(),1);
  assert.equal((await readdir(dir)).filter(name=>!name.startsWith('.')).length,1);
});

test('VLab advertises a narrow, typed intersection and shares a lease across concurrent lookups',async t=>{
  const started=[],results=[],catalog=[];
  let leases=0, released=0;
  const {gateway}=await transport(t,{lookups:true,lease:async()=>{leases++;return ()=>released++;},
    connect:async()=>({ready:true,request:async(method,p)=>{
      if(method==='tools.catalog') {
        catalog.push(p);
        return {groups:[{tools:['memory_search','web_search','web_fetch','exec','browser','sessions_send'].map(id=>({id}))}]};
      }
      assert.equal(method,'tools.invoke');
      started.push(p);
      return new Promise(resolve=>results.push(resolve));
    }})});
  const names=(await gateway.request('tools.catalog')).groups[0].tools.map(t=>t.id);
  assert.deepEqual(names,['web_search','web_fetch']);
  assert.deepEqual(catalog,[{agentId:'makaron',includePlugins:true}]);
  assert(gateway.labTools.has('web_search') && !gateway.labTools.has('exec'));
  const call=opts=>gateway.request('tools.invoke',{name:'web_search',args:{query:'示例'},sessionKey,agentId:'makaron',...opts});
  for(const opts of [{name:'exec'},{name:'memory_search'},{agentId:'foreign'},{sessionKey:'other'},{args:{query:'示例',command:'anything'}}])
    await assert.rejects(call(opts));
  assert.equal(leases,0);
  const first=call({}),second=call({name:'web_fetch',args:{url:'https://example.com/'}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(leases,1);
  assert.deepEqual(started.map(o=>o.sessionKey),[sessionKey,sessionKey]);
  results[1]({ok:true,output:{details:{disabled:true,results:[],error:'internal auth detail'}}});
  const error=await second;
  assert.equal(error.ok,false);
  assert.doesNotMatch(JSON.stringify(error),/internal auth detail/);
  assert.equal(released,0);
  results[0]({ok:true,output:{details:{results:[{title:'示例'}]}}});
  assert.equal((await first).output.details.results.length,1);
  assert.equal(released,1);
});

test('two simultaneous submissions share the original receipt and never race a second run',async t=>{
  const {sent,rpc,event,gateway}=await transport(t);
  assert.ok(gateway.labTools.has('openclaw_agent_control'));
  assert.deepEqual(gateway.projectStatus(),{ok:true,active:false,status:'none'});
  const first=rpc('start',request), again=rpc('start',request);
  await assert.rejects(rpc('start',{...request,callId:'second'}));
  const result=await first;
  assert.deepEqual(await again,result);
  assert.equal(sent.length,1);
  assert.deepEqual(gateway.projectStatus(),{ok:true,active:true,status:'running',originalRequest:request.publicQuestion});
  await event(result.runId);
  assert.equal(gateway.projectStatus().status,'completed');
  assert.match(gateway.projectStatus().summary,/暂停/);
  const history=await gateway.request('chat.history',{sessionKey});
  assert.match(history.messages[0].content[0].text,/可查项目状态/);
  assert.doesNotMatch(JSON.stringify(history),/暂停|\.draft-|widgets\//);
});

test('redial pairs a terse result with its own public task, never the private envelope or a previous result',async t=>{
  const {gateway,rpc,event,phone,redial}=await transport(t);
  const first=await rpc('start',request);
  await event(first.runId);
  phone.close();
  const next=await redial('second');
  const publicQuestion='从练习表算本周总数';
  const second=await rpc('start',{...request,voiceSessionId:'second',callId:'tool2',publicQuestion,question:'private envelope'});
  assert.deepEqual(gateway.projectStatus(),{ok:true,active:true,status:'running',originalRequest:publicQuestion});
  next.close();
  await event(second.runId,'final',sessionKey,'17');
  await redial('third');
  assert.deepEqual(gateway.projectStatus(),{ok:true,active:false,status:'completed',originalRequest:publicQuestion,summary:'17'});
  const history=await gateway.request('chat.history',{sessionKey});
  assert.doesNotMatch(JSON.stringify(history),/练习表|private envelope|17|暂停/);
});

test('a file belongs to a displayed revision, survives redial and never replaces the running code',async t=>{
  const {folder,phone,projects,received,dir}=await fixture(t);
  const original='<button>Play</button>';
  const {createHash}=await import('node:crypto');
  const bytes=Buffer.from('fixture stored by the project device');
  const id=createHash('sha256').update(bytes).digest('hex').slice(0,32)+'.mp3';
  const path=join(folder,'assets',id);
  await mkdir(join(folder,'assets'));await writeFile(path,bytes);
  const first=await phone('first');
  const open={action:'open',title:'演示'};
  await first.app.execute({...open,html:original});
  assert.equal(projects.readAsset('first',id),null);
  const updated=await first.app.execute({action:'open',asset:id});
  assert.equal(updated.saved,true);assert.equal(updated.shown,true);
  assert.deepEqual(received.at(-1).asset,{id,mime:'audio/mpeg'});
  assert.equal(received.at(-1).html,original);
  assert.deepEqual((await projects.readAsset('first',id)).bytes,bytes);
  assert.equal(projects.readAsset('first','../'+id),null);
  assert.equal((await first.app.execute({...open,asset:id})).path,updated.path);
  assert.equal((await readdir(dir)).length,2);
  const other=await phone('other');
  assert.equal(projects.readAsset('other',id),null);
  first.close();
  assert.equal(projects.readAsset('first',id),undefined);
  assert.equal((await other.app.execute(open)).asset,id);
  assert.equal(received.at(-1).html,original);
  await other.app.execute({action:'close'});
  assert.equal(projects.readAsset('other',id),null);
  assert.equal((await other.app.execute({...open,asset:'../'+id})).shown,false);
  await writeFile(path,'changed contents');
  assert.equal((await other.app.execute(open)).shown,false);
  assert.equal((await readdir(dir)).length,2);
});

test('native X has one executor and reopens a workspace page with an immutable asset and no sandbox',async t=>{
  const folder=await realpath(await mkdtemp(join(tmpdir(),'vx-')));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const dir=join(folder,'widgets'),work=join(folder,'work');
  await Promise.all([mkdir(dir),mkdir(work)]);
  const pages=sharedProjects({dir,project,assets:join(folder,'assets'),work});
  const phone=id=>voiceWorkspace(undefined,'/workspace',
    {request:async()=>({shown:true}),close(){}},pages.openProject(id),Object.assign(async()=>({ok:true}),{native:true}));
  const w=phone('call1');
  await w.ready;
  assert.equal(w.plugin,undefined);
  assert.equal(w.cancel,undefined);
  assert.match(w.context(),/projects\/voice-d-test\/work/);
  assert.match(w.context(),/projects\/voice-d-test\/widgets/);
  await writeFile(join(work,'index.html'),'<button>go</button>');
  await writeFile(join(work,'music.mp3'),Buffer.from('ID3'.padEnd(100)));
  await symlink(join(work,'index.html'),join(work,'link.html'));
  assert.equal((await w.app.execute({action:'open',path:'work/link.html'})).shown,false);
  const receipt=await w.app.execute({action:'open',title:'Preview',path:project+'/work/index.html',asset:project+'/work/music.mp3'});
  assert.equal(receipt.shown,true);
  assert.match(receipt.path,/^projects\/voice-d-test\/widgets\/Preview-/u);
  assert.match(receipt.asset,/\.mp3$/u);
  assert.equal((await w.app.execute({action:'open',path:receipt.path,asset:'work/../private'})).shown,false);
  w.close();
  const other=phone('call2');
  await other.ready;
  assert.equal((await other.app.execute({action:'open',title:'Preview'})).asset,receipt.asset);
  other.close();
});

test('a native file revision opens its exact path and only the rendered canvas confirms its layout',async t=>{
  const {projects,dir}=await fixture(t);
  const events=[],frames=[];
  const screen=workspaceDisplay(f=>{
    frames.push(f);
    const width=frames.length===1 ? 180 : 640;
    screen.receive({id:f.id,shown:true,canvas:{width,height:360,extra:'private'}});
  });
  const w=voiceWorkspace(undefined,'/workspace',screen,projects.openProject('rotate'),
    Object.assign(async()=>({ok:true}),{native:true}),undefined,e=>events.push(e));
  t.after(()=>w.close());
  await w.ready;
  await writeFile(join(dir,'first.html'),'<canvas width="360" height="640"></canvas>');
  const open=path=>w.app.execute({action:'open',path,html:'',title:'same'});
  const first=await open('./'+project+'/widgets/first.html');
  assert.deepEqual(first.canvas,{width:180,height:360,orientation:'portrait'});
  const wide='<canvas width="640" height="360"></canvas>';
  await writeFile(join(dir,'wide.html'),wide);
  const missing=await w.app.execute({action:'open',title:'wrong'});
  assert.equal(missing.shown,false);
  assert(missing.recent.includes(project+'/widgets/wide.html'));
  const next=await open('/workspace/'+project+'/widgets/wide.html');
  assert.equal(frames.length,2);
  assert.equal(frames[1].html,wide);
  assert.deepEqual(next.canvas,{width:640,height:360,orientation:'landscape'});
  assert.equal(next.path,project+'/widgets/wide.html');
  assert.equal((await w.app.execute({action:'inspect'})).path,next.path);
  assert.match(w.context(),/wide\.html/);
  assert.equal((await open('../widgets/wide.html')).shown,false);
  assert.equal((await open('/workspace/projects/not-this-call/widgets/wide.html')).shown,false);
  assert.equal(frames.length,3);
  assert.doesNotMatch(JSON.stringify(events),/private|\.html|<canvas/);
  assert.equal((await readdir(dir)).length,2);
});

test('a late display receipt cannot replace the last confirmed program path',async t=>{
  const {projects,dir}=await fixture(t);
  const sent=Promise.withResolvers(),late=Promise.withResolvers();
  const w=voiceWorkspace(undefined,'/workspace',{request:frame=>{
    if(frame.title==='first'){sent.resolve();return late.promise;}
    return {shown:true};
  },close(){}},projects.openProject('overlap'),Object.assign(async()=>({}),{native:true}));
  t.after(()=>w.close());
  await w.ready;
  for (const name of ['first','second']) await writeFile(join(dir,name+'.html'),'<p>'+name+'</p>');
  const open=path=>w.app.execute({action:'open',path});
  const first=open('widgets/first.html');
  await sent.promise;
  assert.equal((await open('widgets/second.html')).shown,true);
  late.resolve({shown:true});
  assert.equal((await first).shown,false);
  assert.equal((await w.app.execute({action:'inspect'})).path,project+'/widgets/second.html');
});

test('the shared lab uses the production workspace capability only on its dedicated X connection',async t=>{
  const {projects}=await fixture(t);
  const opts=[],calls=[];
  const gateway=await labGateway({port:24993,token:'fixture',sessionKey,projects,library:true,
    lease:async()=>()=>{},connect:async options=>{
      opts.push(options);
      return {ready:true,stop(){},request:async(method,p)=>{
        calls.push({which:opts.indexOf(options),method,p});
        return {ok:true,output:{content:[{type:'text',text:'done'}]}};
      }};
    }});
  t.after(()=>gateway.stop());
  const invoke=gateway.openLibrary(sessionKey,()=>{});
  assert.ok((await invoke({tool:'synthetic_new_task'},new AbortController().signal,'call')).ok);
  assert.equal(opts[0].caps,undefined);
  assert.deepEqual(opts[1].caps,['voice-direct-tools','voice-workspace-exec-v1']);
  assert.equal(opts[1].subscribeSessions,false);
  assert.ok(calls.some(c=>c.method==='tools.invoke'));
  assert.ok(calls.every(c=>c.which===1 && c.p.sessionKey===sessionKey));
});
