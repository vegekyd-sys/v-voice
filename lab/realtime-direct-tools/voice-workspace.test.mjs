import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, stat, symlink, realpath, writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {voiceWorkspace,workspaceActivity,workspaceDisplay} from './voice-workspace.mjs';
import {serveWorkspace} from './workspace-worker.mjs';
import {UltraVoiceBridge, createUltraChat} from './ultra-voice-provider.mjs';
import {scriptedUltra} from '../../scripts/candidate/scripted-ultra.mjs';
import {gatewayCalls} from '../../scripts/candidate/vlab-native.mjs';

const wait = async predicate => {
  for (let n=0; n<500; n++) {
    if (await predicate()) return;
    await delay(10);
  }
  assert.fail('condition timed out');
};
async function sandbox(t) {
  const dir = await mkdtemp('/tmp/voice-c-test-');
  const folder = await realpath(dir);
  const socket = dir + '/voice.sock';
  const server = await serveWorkspace(socket, folder);
  t.after(async () => { server.close(); await rm(dir,{recursive:true,force:true}); });
  return {folder,socket};
}
const tool = (id, name, args) => ({type:'tools',calls:[{name,id,args}]});
const reply = text => ({type:'text',text});

async function phone(t, box, steps, withWorkspace = true, display) {
  const requests=[], spoken=[], diagnostics=[];
  let asr;
  const workspace = withWorkspace ? voiceWorkspace(box.socket,box.folder,display,box.project,box.library,box.activity) : undefined;
  const chat = scriptedUltra(createUltraChat, async function* (req) {
    requests.push(req);
    const step=await steps.shift();
    if (step?.[Symbol.asyncIterator]) yield* step;
    else yield step ?? reply('完成。');
  });
  const b = new UltraVoiceBridge({
    instructions:'单元测试', tools:box.tools??[{name:'current_time'}],inputSampleRate:16000,
    onEvent(){},onAudio(){},onTranscript(){},onClearAudio(){},onResponseDone(){},
    ...(box.room && {onFloorAnswer(){}}),
    onDiagnostic:e=>diagnostics.push(e),isPlaybackEcho:()=>false,scriptedPlaying:()=>false,
    onToolCall(call){if(box.receiver)return b.submitToolResult(call.callId,box.receiver(call));assert.fail('workspace must never dispatch via Gateway');},
  },{workspace, chat, room:box.room,agentFloor:Boolean(box.room),turnContext:box.turnContext,speculateMs:0,toolWaitMs:10,createAsr:o=>{asr=o;return {connect:async()=>{},close(){},append(){}};},
    speak:async(text,{onPcm,signal})=>{
      await box.beforeAudio?.(text,signal);
      if (!signal.aborted) { spoken.push(text); onPcm(Buffer.alloc(2400,1)); }
    }});
  t.after(()=>b.close());
  await b.connect();
  await workspace?.ready;
  let end=0;
  const say = text=>asr.onResult({body:{result:{utterances:[{text,definite:true,
    ...(box.room && {start_time:end}),end_time:end+=box.room ? 2000 : 1000}]}}});
  return {b,say,requests,spoken,workspace,diagnostics};
}

test('the real SDK writes, edits, tests and discovers a new skill on redial without carrying the transcript',async t=>{
  const box = await sandbox(t);
  const name = 'unit-cost', script='skills/'+name+'/run.py';
  const first = await phone(t,box,[
    tool('write','write_file',{path:script,content:'print(7 * 4)'}),
    tool('edit','edit_file',{path:script,old:'4',new:'6'}),
    tool('test','bash',{command:'python3 '+script}),
    tool('save','write_file',{path:'skills/unit-cost/SKILL.md',content:'---\nname: unit-cost\ndescription: Calculate unit cost.\n---\nRun python3 skills/unit-cost/run.py.'}),
    reply('四十二。'),reply('还在。'),
  ]);
  first.say('写个计算程序，改完验证再保存。');
  await wait(()=>first.spoken.length && !first.workspace.busy);
  const session=first.workspace.session;
  assert.ok(session);
  const tools=first.requests[0].tools.map(x=>x.function.name);
  for (const name of ['bash','write_file','edit_file','read_file','grep','list_files']) assert.ok(tools.includes(name));
  assert.ok(!tools.includes('webfetch'));
  assert.match(first.requests[3].messages.at(-1).content,/exit code: 0\s+42/);
  assert.equal(await readFile(box.folder+'/'+script,'utf8'),'print(7 * 6)');
  first.say('还在吗？');
  await wait(()=>first.spoken.length===2 && !first.workspace.busy);
  assert.equal(first.workspace.session,session);
  first.b.close();
  const second=await phone(t,box,[tool('again','bash',{command:'python3 '+script}),reply('成功。')]);
  second.say('再算一次。');
  await wait(()=>second.spoken.length);
  assert.match(second.requests[0].messages[0].content,/unit-cost/);
  assert.doesNotMatch(JSON.stringify(second.requests[0].messages),/改完验证/);
  assert.match(second.requests[1].messages.at(-1).content,/42/);
  assert.notEqual(second.workspace.session,session);
  const guest=await phone(t,box,[reply('你好。')],false);
  guest.say('你好');
  await wait(()=>guest.spoken.length);
  assert.doesNotMatch(JSON.stringify(guest.requests[0]),/unit-cost|stop_command|write_file|bash/);
});

test('a command does not block a voice answer and its late output is paired exactly once',async t=>{
  const box=await sandbox(t);
  const h=await phone(t,box,[
    tool('slow','bash',{command:'sleep 1; echo FINISHED'}),
    reply('十二。'),reply('计算完成。'),
  ]);
  h.say('算一下。');
  await wait(()=>h.workspace.context().includes('编号'));
  h.say('顺便说下七加五。');
  await wait(()=>h.spoken.includes('十二。'));
  assert.match(h.workspace.context(),/编号/);
  await wait(()=>h.spoken.length===2);
  const msgs=h.requests.at(-1).messages;
  assert.equal(msgs.at(-1).tool_call_id,'slow');
  const pending=JSON.parse(h.requests[1].messages.find(m=>m.tool_call_id==='slow').content);
  assert.equal(pending.status,'running');
  assert.equal(pending.result,null);
  const done=JSON.parse(msgs.at(-1).content);
  assert.equal(done.event,'command_finished');
  assert.equal(msgs.at(-3).content,'算一下。');
  assert.match(done.output,/FINISHED/);
  assert.deepEqual(done.answeredWhileRunning,[{role:'user',content:'顺便说下七加五。'},{role:'assistant',content:'十二。'}]);
  assert.equal(h.b.messagesWith().filter(m=>m.role==='user').length,2);
  assert.ok(!h.b.history.find(m=>m.tool_call_id==='slow').content.includes('command_finished'));
  assert.equal(msgs.filter(m=>m.tool_call_id==='slow').length,1);
});

test('explicit stop and hangup stop working commands. A later call cannot stop a different call',async t=>{
  const box=await sandbox(t);
  for(const mode of ['stop','hangup']) {
    const h=await phone(t,box,[tool('slow','bash',{command:'sleep 0.8; touch '+mode}),tool('stop','stop_command',{}),reply('已停。')]);
    h.say('运行刚才的脚本。');
    await wait(()=>h.workspace.context().includes('编号'));
    const other=voiceWorkspace(box.socket,box.folder);
    assert.deepEqual(await other.cancel.execute({id:'1'}),{running:[]});
    other.close();
    if(mode==='stop') {
      h.say('取消刚才正在跑的脚本。');
      await wait(()=>!h.workspace.context().includes('编号'));
    } else h.b.close();
    await delay(900);
    if (mode==='stop') {
      assert.deepEqual(h.spoken,['已停。']);
      assert.equal(h.requests.length,3);
      assert.match(h.b.history.find(m=>m.tool_call_id==='slow').content,/cancelled/);
    }
    await assert.rejects(stat(box.folder+'/'+mode),{code:'ENOENT'});
  }
});

test('realpath protects files outside the root and absence of a sandbox fails closed', async t=>{
  const box=await sandbox(t);
  await symlink('/etc',box.folder+'/escape');
  const h=await phone(t,box,[tool('bad','read_file',{path:'escape/hosts'}),reply('无法读取。')]);
  h.say('查看。');
  await wait(()=>h.spoken.length);
  assert.doesNotMatch(h.requests.at(-1).messages.at(-1).content,/localhost|127\.0\.0\.1/);
  const gone=await phone(t,{...box,socket:box.socket+'-missing'},[tool('lost','bash',{command:'touch '+box.folder+'/outside'}),reply('无法执行。')]);
  gone.say('再试。');
  await wait(()=>gone.spoken.length);
  await assert.rejects(stat(box.folder+'/outside'),{code:'ENOENT'});
});

test('a workspace HTML file reaches only the current relay and needs a per-request receipt',async t=>{
  const box=await sandbox(t), sent=[];
  const screen=workspaceDisplay(frame=>sent.push(frame));
  const file='panel.html', html='<button>切换</button><script>let value=0</script>';
  const h=await phone(t,box,[
    tool('save','write_file',{path:file,content:html}),
    tool('open','show_app',{action:'open',path:file,title:'演示'}),
    reply('已打开。'), tool('tap','show_app',{action:'click',button:'切换'}), reply('好了。'),
  ],true,screen);
  h.say('做一个交互页面，放到屏幕上。');
  await wait(()=>sent.length===1);
  assert.equal(sent[0].type,'board.app');
  assert.equal(sent[0].html,html);
  const wrong=workspaceDisplay(()=>{});
  wrong.receive({id:sent[0].id,shown:true});
  assert.deepEqual(h.spoken,[]);
  screen.receive({id:sent[0].id,shown:true,text:'现在',buttons:['切换']});
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  assert.equal(JSON.parse(h.requests.at(-1).messages.at(-1).content).shown,true);
  h.say('帮我点一下。');
  await wait(()=>sent.length===2);
  assert.equal(sent[1].button,'切换');
  assert.ok(!sent[1].html);
  screen.receive({id:sent[1].id,error:'button-missing',shown:false});
  await wait(()=>h.spoken.length===2);
  assert.equal(JSON.parse(h.requests.at(-1).messages.at(-1).content).shown,false);
  await symlink('/etc/passwd',box.folder+'/bad.html');
  for(const path of ['bad.html','/etc/passwd','../test.html','missing.html']){
    assert.equal((await h.workspace.app.execute({action:'open',path})).shown,false);
  }
  assert.equal(sent.length,2);
  const timeout=workspaceDisplay(()=>{},15);
  assert.equal((await timeout.request({action:'inspect'})).shown,false);
  const pending=screen.request({action:'inspect'});
  h.b.close();
  assert.equal((await pending).error,'closed');
});

test('a single show_app draws a placeholder, saves distinct versions, then reopens after redial',async t=>{
  const box=await sandbox(t), sent=[];
  const screen=workspaceDisplay(frame=>sent.push(frame));
  const first={action:'open',title:'月球跳高',note:'同样的起跳速度，哪边先落地？',html:'<button>一起跳</button>'};
  const h=await phone(t,box,[tool('create','show_app',first),reply('好了。')],true,screen);
  h.say('做个能跳起来的月球实验。');
  await wait(()=>sent.some(f=>f.action==='open'));
  const [draft,live]=sent;
  assert.deepEqual(Object.keys(draft).sort(),['action','id','type']);
  assert.equal(draft.action,'preparing');
  assert.equal(live.note,first.note);
  assert.equal(live.saved,true);
  assert.equal(live.html,first.html);
  assert.deepEqual(h.spoken,[]);
  screen.receive({id:live.id,shown:true,text:'准备',buttons:['一起跳']});
  await wait(()=>h.spoken.length && !h.workspace.busy);
  const saved=JSON.parse(h.requests.at(-1).messages.at(-1).content);
  assert.match(saved.path,/^widgets\/月球跳高-.*\.html$/);
  const args = messages => JSON.parse(messages.find(m=>m.tool_calls)?.tool_calls[0].function.arguments);
  assert.deepEqual(args(h.requests.at(-1).messages),first);
  h.say('画面叫什么？');
  await wait(()=>h.spoken.length===2);
  assert.deepEqual(args(h.requests.at(-1).messages),{action:'open',title:first.title,note:first.note,path:saved.path});
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1).messages),/<button>/);
  assert.equal(sent.length,2);
  const update=h.workspace.app.execute({...first,path:saved.path,html:'<button>飞</button>'});
  await wait(()=>sent.length===3);
  screen.receive({id:sent[2].id,shown:true});
  assert.notEqual((await update).path,saved.path);
  assert.equal(await readFile(box.folder+'/'+saved.path,'utf8'),first.html);
  h.b.close();
  const frames=[];
  const again=workspaceDisplay(f=>frames.push(f));
  const second=await phone(t,box,[tool('find','list_files',{path:'widgets'}),tool('reopen','show_app',{action:'open',path:saved.path}),reply('打开了。')],true,again);
  second.say('把上次的月球实验打开。');
  await wait(()=>frames.length);
  assert.equal(frames[0].html,first.html);
  assert.equal(frames[0].title,first.title);
  assert.equal(frames[0].action,'open');
  assert.match(second.requests[1].messages.at(-1).content,/月球跳高/);
  again.receive({id:frames[0].id,shown:true});
  await wait(()=>second.spoken.length);
});

test('a new call can open the latest exact title in one tool use and keep the page live during a shell revision',async t=>{
  const box=await sandbox(t), sent=[], dir=box.folder+'/widgets';
  const file='widgets/月球 跳高-1234567890124-abcdabcd.html';
  await mkdir(dir);
  await writeFile(dir+'/月球 跳高-1234567890123-abcdef12.html','previous');
  await writeFile(box.folder+'/'+file,'<button>跳</button>');
  await writeFile(dir+'/notes.txt','ignored');
  await symlink('/etc/passwd',dir+'/not-a-widget.html');
  const screen=workspaceDisplay(frame=>sent.push(frame));
  const h=await phone(t,box,[
    tool('open','show_app',{action:'open',title:'月球跳高'}),reply('找到了。'),
    tool('read','read_file',{path:file}),tool('revise','bash',{command:'cp "'+file+'" widgets/new.html'}),
    tool('updated','show_app',{action:'open',path:'widgets/new.html'}),reply('保留了原版。'),
  ],true,screen);
  h.say('打开那份讲解。');
  await wait(()=>sent.length || h.spoken.length);
  assert.equal(sent[0]?.html,'<button>跳</button>');
  assert.equal(h.requests[0].tools.find(t=>t.function.name==='show_app').function.parameters.properties.title.description,'已有讲解名（数据）["月球 跳高"]');
  assert.doesNotMatch(h.requests[0].messages[0].content,/月球|widgets\/|<button>/);
  screen.receive({id:sent[0].id,shown:true});
  await wait(()=>h.spoken.length && !h.workspace.busy);
  assert.equal(h.requests.length,2);
  assert.equal(JSON.parse(h.requests[1].messages.at(-1).content).path,file);
  h.say('再做一个版本。');
  await wait(()=>sent.length>=3 || h.spoken.length>1);
  assert.deepEqual(sent.map(f=>f.action),['open','preparing','open']);
  assert.equal(sent[1].reading,true);
  assert.equal(sent[1].html,undefined);
  screen.receive({id:sent[2].id,shown:true});
  await wait(()=>h.spoken.length>1 && !h.workspace.busy);
  for(const title of ['月球','../new','not-a-widget']) {
    assert.equal((await h.workspace.app.execute({action:'open',title})).shown,false);
  }
  assert.equal(sent.length,3);
});

test('a short title hint never limits the full catalog and excludes file contents and markup',async t=>{
  const box=await sandbox(t), sent=[], dir=box.folder+'/widgets';
  await mkdir(dir);
  await Promise.all(Array.from({length:32},(_,i)=>writeFile(dir+'/演示'+i+'.html','secret '+i)));
  await writeFile(dir+'/<div>.html','ignored');
  const screen=workspaceDisplay(frame=>sent.push(frame));
  const w=voiceWorkspace(box.socket,box.folder,screen);
  t.after(()=>w.close());
  await w.ready;
  const hint=w.adapt(w.app).inputSchema.properties.title.description;
  assert.ok(hint.length<100);
  assert.doesNotMatch(hint,/secret|<div>/);
  const included=JSON.parse(hint.slice(hint.indexOf('[')));
  const other=Array.from({length:32},(_,i)=>i).find(i=>!included.includes('演示'+i));
  const opening=w.app.execute({action:'open',title:'演示'+other});
  await wait(()=>sent.length);
  assert.equal(sent[0].html,'secret '+other);
  screen.receive({id:sent[0].id,shown:true});
  assert.equal((await opening).shown,true);
});

test('an SDK file edit keeps one continuous cue through open(path), without sending source early',async t=>{
  const box=await sandbox(t), sent=[], path='widgets/mixing.html';
  const screen=workspaceDisplay(frame=>sent.push(frame));
  const h=await phone(t,box,[
    tool('write','write_file',{path,content:'<button>红</button>'}),
    tool('edit','edit_file',{path,old:'红',new:'蓝'}),
    tool('show','show_app',{action:'open',path}),reply('可以试了。'),
  ],true,screen);
  h.say('在讲解里改成蓝色。');
  await wait(()=>sent.some(f=>f.action==='open'));
  assert.deepEqual(sent.map(f=>f.action),['preparing','preparing','open']);
  for (const f of sent.slice(0,-1)) assert.deepEqual(Object.keys(f).sort(),['action','id','type']);
  assert.equal(sent.at(-1).html,'<button>蓝</button>');
  screen.receive({id:sent.at(-1).id,shown:true});
  await wait(()=>h.spoken.length && !h.workspace.busy);
  assert.equal(sent.length,3);
});

test('ordinary files never draw a component and an unpublished widget restores the previous sheet',async t=>{
  const box=await sandbox(t), sent=[];
  const screen=workspaceDisplay(frame=>sent.push(frame));
  const h=await phone(t,box,[
    tool('sample','write_file',{path:'examples/demo.html',content:'<p>Test</p>'}),
    tool('notes','write_file',{path:'widgets/notes.txt',content:'widgets/other.html'}),
    tool('write','write_file',{path:'widgets/music.html',content:'<button>声音</button>'}),
    reply('已写好。'),
  ],true,screen);
  h.say('先保存一份。');
  await wait(()=>h.spoken.length && !h.workspace.busy);
  assert.deepEqual(sent.map(f=>f.action),['preparing','discard']);
  assert.equal(sent[0].id,sent[1].id);
});

test('a failed or superseded draft clears only its own cue and never executes a partial program',async t=>{
  const box=await sandbox(t), sent=[];
  const screen=workspaceDisplay(frame=>sent.push(frame));
  const first=screen.preparing(), second=screen.preparing();
  first();
  assert.equal(sent.length,2);
  second();
  assert.equal(sent[2].action,'discard');
  assert.equal(sent[1].id,sent[2].id);
  const h=await phone(t,box,[tool('empty','show_app',{action:'open',html:'  '}),reply('没写好。')],true,screen);
  h.say('画一下。');
  await wait(()=>h.spoken.length);
  assert.deepEqual(sent.slice(3).map(f=>f.action),['preparing','discard']);
  assert.equal(sent[3].id,sent[4].id);
  assert.equal((await h.workspace.app.execute({action:'open',html:'大'.repeat(22000)})).shown,false);
});

test('X declares disjoint lookup, manual and execution inputs and a lookup cannot launch a command',async t=>{
  const box=await sandbox(t), seen=[];
  box.library=async input=>{seen.push(input);return {ok:true,matches:[{skill:'export'}]};};
  const h=await phone(t,box,[
    tool('mixed','openclaw_search',{query:'export',tool:'exec',args:{command:'private'}}),
    tool('guide','openclaw_skill',{tool:'exec',args:{command:'private'}}),
    tool('find','openclaw_search',{query:'export'}),reply('找到了。')]);
  h.say('查一下导出能力。');
  await wait(()=>h.spoken.length && !h.workspace.busy);
  const shapes=h.requests[0].tools.map(t=>t.function).filter(t=>t.name.startsWith('openclaw'));
  assert.deepEqual(shapes.map(t=>[t.name,t.parameters.required,Object.keys(t.parameters.properties)]),[
    ['openclaw_search',['voice','query'],['voice','query','offset']],
    ['openclaw_skill',['voice','skill'],['voice','skill','offset']],
    ['openclaw',['voice','tool'],['voice','tool','args','separate']],
  ]);
  assert.deepEqual(seen,[{query:'export'}]);
  assert.equal(h.requests.length,4);
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1).messages.filter(m=>m.role==='tool')),/private/);
});

test('a live poll stays visible without inviting another spoken update until it finishes',async t=>{
  const box=await sandbox(t), progress=[];
  let now=100, polls=0;
  box.activity=workspaceActivity(e=>progress.push(e.stage));
  box.library=async input=>{
    now+=14000;
    if(input.tool==='process' && ++polls<=3) return {ok:true,status:'running',sessionId:'active'};
    return {ok:true,result:'ready'};
  };
  const h=await phone(t,box,[
    ...Array.from({length:4},(_,i)=>tool('poll'+i,'openclaw',{tool:'process',args:{action:'poll',sessionId:'active'},
      voice:i ? '还在处理。' : ''})),
    tool('check','openclaw',{tool:'read',args:{path:'output'},voice:'处理好了，核对一下。'}),reply('已核实。')]);
  h.b.now=()=>now;
  h.say('把结果核对一下。');
  await wait(()=>h.spoken.includes('已核实。') && !h.workspace.busy);
  assert.equal(polls,4);
  assert.equal(h.spoken.join(''),'处理好了，核对一下。已核实。');
  assert.deepEqual(h.requests.map(r=>r.messages.at(-1).content?.includes('刚确认的')), [false,false,false,false,true,true]);
  assert.equal(progress.filter(v=>v==='run').length,4);
  assert.equal(progress.at(-1),'end');
});

test('a long lookup can share a finding on the next step, without an extra request or persistent prompt',async t=>{
  const box=await sandbox(t), progress=[], last=Promise.withResolvers();
  let now=100;
  box.activity=workspaceActivity(event=>progress.push(event));
  box.library=async input=>{
    if (input.skill && !input.offset) await wait(()=>h.spoken.length);
    now+=9000;
    return input.skill ? {ok:true,guide:'private detail'} : {ok:true,matches:['one']};
  };
  const h=await phone(t,box,[
    tool('lookup','openclaw_search',{query:'private subject'}),
    tool('manual','openclaw_skill',{skill:'private guide',voice:'找到一份说明。'}),
    tool('more','openclaw_skill',{skill:'private guide',offset:3,voice:'再等等。'}),last.promise]);
  h.b.now=()=>now;
  h.say('帮忙看下使用说明。');
  await wait(()=>h.requests.length===4 && h.spoken.length);
  assert.deepEqual(h.spoken,['找到一份说明。']);
  last.resolve(reply('可以直接用。'));
  await wait(()=>h.spoken.length===2 && progress.at(-1)?.stage==='end');
  assert.deepEqual(h.spoken,['找到一份说明。','可以直接用。']);
  assert.deepEqual(h.requests.map(r=>r.messages.some(m=>m.role==='system' && m.content.includes('刚确认的'))),[false,true,false,true]);
  assert.deepEqual(progress.map(e=>e.stage),['catalog','guide','end']);
  assert.equal(new Set(progress.map(e=>e.callId)).size,1);
  assert.doesNotMatch(JSON.stringify(progress),/private|lookup|manual/);
});

test('X reads just the completed leading voice string while code is still streaming, and waits to execute', async t=>{
  const box=await sandbox(t), first=Promise.withResolvers(), rest=Promise.withResolvers(), native=[];
  const spoken='我先写个小例子。';
  box.library=async()=>({ok:true});
  box.beforeAudio=text=>first.resolve(text);
  box.tools=[{name:'select_voice',parameters:{type:'object',properties:{voice:{type:'string'}}}}];
  box.receiver=call=>{native.push(call.args);return {ok:true};};
  const chunk=(id,name,value)=>({type:'tools',calls:[{id,name,arguments:value}]});
  async function* write(){
    yield chunk('save','write_','{"voi');
    yield chunk(undefined,'file','ce":"我先写个小例子。","path":"work/test","content":"');
    await rest.promise;
    yield chunk(undefined,undefined,'PRIVATE"}');
  }
  const h=await phone(t,box,[write(),tool('native','select_voice',{voice:'PRIVATE'}),reply('好了。')]);
  h.say('写个例子。');
  t.after(()=>rest.resolve());
  await wait(()=>h.spoken.length);
  assert.equal(await first.promise,spoken);
  await assert.rejects(stat(box.folder+'/work/test'),e=>e.code==='ENOENT');
  assert.match(h.requests[0].messages[0].content,/先用一句短话/);
  assert.match(h.requests[0].messages[0].content,/收尾只补/);
  assert.doesNotMatch(h.requests[0].messages[0].content,/继续同一件事或重试时写空字符串/);
  rest.resolve();
  await wait(()=>h.spoken.length===2 && !h.workspace.busy);
  assert.deepEqual(native,[{voice:'PRIVATE'}]);
  assert.equal(await readFile(box.folder+'/work/test','utf8'),'PRIVATE');
  assert.deepEqual(h.spoken,[spoken,'好了。']);
  assert.equal(h.requests[1].messages.filter(m=>m.content===spoken).length,1);
});

test('X can give a second update after another long step, without extra requests or talking over the caller',async t=>{
  const box=await sandbox(t);
  let now=100, calls=0;
  box.library=async()=>{
    calls++;
    await wait(()=>h.spoken.join('').split('。').length>calls);
    now+=calls===1 ? 5000 : 11000;
    return {ok:true,guide:'page '+calls};
  };
  const h=await phone(t,box,[
    tool('go','openclaw_search',{voice:'我先查一下。',query:'subject'}),
    tool('one','openclaw_skill',{voice:'找到两份，我先核对第一份。',skill:'one'}),
    tool('two','openclaw_skill',{voice:'第一份能用，我再看另一份。',skill:'two'}),reply('都能用。')]);
  h.b.now=()=>now;
  h.say('帮我看看两份资料。');
  await wait(()=>h.spoken.includes('都能用。'));
  assert.equal(h.spoken.join(''),'我先查一下。找到两份，我先核对第一份。第一份能用，我再看另一份。都能用。');
  assert.equal(h.requests.length,4);
  assert.equal(calls,3);
});

test('after a side question, a fast receipt keeps the progress line alive until audio or a real answer',async t=>{
  const box=await sandbox(t), busy=Promise.withResolvers(), audio=Promise.withResolvers(), answer=Promise.withResolvers();
  let now=100;
  box.library=async input=>{
    if (input.args.path==='first') await busy.promise;
    now+=input.args.path==='second' ? 11000 : 40;
    return {ok:true,result:input.args.path};
  };
  const update='已经读完两份了。';
  box.beforeAudio=text=>text===update ? audio.promise : undefined;
  const read=(path,voice='')=>tool(path,'openclaw',{tool:'read',args:{path},voice});
  const h=await phone(t,box,[read('first'),reply('十二。'),read('second'),read('third',update),answer.promise]);
  h.b.now=()=>now;
  t.after(()=>{busy.resolve();audio.resolve();answer.resolve(reply('看完了。'));});
  h.say('把资料核一遍。');
  await wait(()=>h.b.calls.size);
  h.say('对了，七加五呢？');
  await wait(()=>h.spoken.length);
  busy.resolve();
  await wait(()=>h.requests.length===5);
  const next=h.requests[3].messages.at(-1);
  assert.match(next.content,/接着做未完部分/);
  assert.match(next.content,/刚确认的/);
  assert.deepEqual(h.spoken,['十二。']);
  assert.deepEqual(h.requests[4].messages.filter(m=>m.content?.includes(update)),[]);
  audio.resolve();
  await wait(()=>h.spoken.includes(update));
  answer.resolve(reply('看完了。'));
  await wait(()=>!h.workspace.busy && h.spoken.includes('看完了。'));
  assert.deepEqual(h.spoken,['十二。',update,'看完了。']);
  assert.equal(h.requests.length,5);
});

test('a long aside is skipped whole and a quick result retires an unheard short aside',async t=>{
  const box=await sandbox(t), delayed=Promise.withResolvers(), synthesized=[];
  let now=100;
  box.library=async input=>{
    now+=input.query ? 11000 : 35;
    return {ok:true,guide:'page'};
  };
  box.beforeAudio=async text=>{
    synthesized.push(text);
    if (text==='有新发现。') await delayed.promise;
  };
  const h=await phone(t,box,[
    tool('query-1','openclaw_search',{query:'one'}),
    tool('read-1','openclaw_skill',{skill:'one',voice:'这段进度实在是太长了，不应该挡住用户正等着听的正式答案。'}),reply('第一份好了。'),
    tool('query-2','openclaw_search',{query:'two'}),
    tool('read-2','openclaw_skill',{skill:'two',voice:'有新发现。'}),reply('第二份好了。')]);
  h.b.now=()=>now;
  h.say('请看第一份。');
  await wait(()=>h.spoken.includes('第一份好了。') && !h.workspace.busy);
  assert.deepEqual(synthesized,['第一份好了。']);
  h.say('再看第二份。');
  await wait(()=>h.requests.length===6);
  delayed.resolve();
  await wait(()=>h.spoken.includes('第二份好了。'));
  assert.deepEqual(h.spoken,['第一份好了。','第二份好了。']);
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1).messages.filter(m=>m.role==='assistant')),/有新发现|进度过长/);
});

test('a quick catalogue receipt cannot silence the opening while the agent reads a guide',async t=>{
  const box=await sandbox(t), lead=Promise.withResolvers(), answer=Promise.withResolvers();
  const heard=[];
  box.library=async()=>({ok:true});
  box.beforeAudio=text=>text.includes('看看')?lead.promise:undefined;
  const h=await phone(t,box,[tool('index','openclaw_search',{query:'例子',voice:'我看看。'}),
    tool('guide','openclaw_skill',{skill:'example',voice:'再等等。'}),answer.promise]);
  h.b.request.onTranscript=(role,text,final)=>{if(role==='assistant'&&!final)heard.push(text);};
  h.say('找一下使用说明。');
  await wait(()=>h.requests.length===3);
  lead.resolve();
  await wait(()=>heard.length===1);
  answer.resolve(reply('找到了。'));
  await wait(()=>heard.length===2);
  assert.deepEqual(heard,['我看看。','找到了。']);
});

test('playback resuming during a long typed follow-up withdraws the aside, not the answer',async t=>{
  const box=await sandbox(t), next=Promise.withResolvers();
  let now=100;
  box.library=async()=>{now+=9000;return {ok:true,guide:'note'};};
  const h=await phone(t,box,[tool('first','openclaw_skill',{skill:'guide'}),next.promise,reply('一共两页。')]);
  h.b.now=()=>now;
  h.b.sendUserMessage('查一下说明。',{typed:true});
  await wait(()=>h.requests.length===2);
  assert.match(h.requests[1].messages.at(-1).content,/刚确认的/);
  h.b.playbackState(true);
  now+=1000;
  h.b.playbackState(false);
  next.resolve(tool('second','openclaw_skill',{skill:'guide',offset:4,voice:'查到第一页了。'}));
  await wait(()=>h.spoken.includes('一共两页。'));
  assert.deepEqual(h.spoken,['一共两页。']);
});

test('a fast file or command result cannot cancel the only greeting while more project work is running',async t=>{
  const box=await sandbox(t), lead=Promise.withResolvers(), answer=Promise.withResolvers();
  box.library=async()=>({ok:true});
  box.beforeAudio=text=>text.includes('算')?lead.promise:undefined;
  const h=await phone(t,box,[
    tool('files','list_files',{path:'.',voice:'我来算一下。'}),
    tool('run','bash',{command:'printf 42',voice:'再等等。'}),answer.promise]);
  h.say('用工作区的程序算一下。');
  await wait(()=>h.requests.length===3);
  lead.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  const preface=h.spoken.slice();
  answer.resolve(reply('四十二。'));
  await wait(()=>h.spoken.includes('四十二。'));
  assert.deepEqual(preface,['我来算一下。']);
  assert.deepEqual(h.spoken,['我来算一下。','四十二。']);
});

test('a ready answer overtakes only the still unheard directory preface',async t=>{
  const box=await sandbox(t);
  box.library=async()=>({ok:true});
  box.beforeAudio=(text,signal)=>text.includes('看看')?
    new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true})):undefined;
  const h=await phone(t,box,[tool('index','openclaw_search',{query:'例子',voice:'我看看。'}),reply('有五个。')]);
  const heard=[];
  h.b.request.onTranscript=(role,text,final)=>{if(role==='assistant'&&!final)heard.push(text);};
  h.say('数一下例子。');
  await wait(()=>heard.length);
  assert.deepEqual(heard,['有五个。']);
  assert.equal(h.b.history.find(m=>m.tool_calls).content,'');
});

test('one call works past both former iteration limits, even with identical success messages and quiet polls',async t=>{
  const box=await sandbox(t), writes=[];
  let polls=0;
  box.library=async ({tool,args})=>{
    if (tool==='process') return ++polls<6 ? {ok:true,status:'running',sessionId:'job'} : {ok:true,result:'finished'};
    writes.push(args.path);
    return {ok:true,result:'saved'};
  };
  const pages=Array.from({length:55},(_,i)=>'page-'+i);
  const h=await phone(t,box,[
    ...pages.map(path=>tool(path,'openclaw',{tool:'write',args:{path,content:'entry'}})),
    ...Array.from({length:6},(_,i)=>tool('poll'+i,'openclaw',{tool:'process',args:{sessionId:'job',action:'poll'}})),
    reply('全部做完了。'),reply('在。')
  ]);
  h.say('做完所有页面，等处理结束。');
  await wait(()=>h.spoken.length && !h.workspace.busy);
  assert.deepEqual(writes,pages);
  assert.equal(polls,6);
  assert.equal(h.requests.length,62);
  assert.ok(h.requests.every(r=>r.tools.some(t=>t.function.name==='openclaw')));
  assert.match(h.requests.at(-1).messages.find(m=>m.tool_call_id==='poll5').content,/finished/);
  h.say('还在吗？');
  await wait(()=>h.spoken.length===2);
  assert.deepEqual(h.spoken,['全部做完了。','在。']);
});

test('the same operation with reordered arguments and a stale receipt still ends the loop',async t=>{
  const box=await sandbox(t);
  box.library=async()=>({ok:true,result:'saved'});
  const h=await phone(t,box,[
    ...[{path:'f',content:'v'},{content:'v',path:'f'},{path:'f',content:'v'}]
      .map((args,i)=>tool('w'+i,'openclaw',{tool:'write',args})),
    reply('只有第一次保存了。')
  ]);
  h.say('保存。');
  await wait(()=>h.spoken.length && !h.workspace.busy);
  assert.equal(h.requests.length,4);
  assert.deepEqual(h.requests.at(-1).tools,[]);
});

test('distinct empty searches can still find a tool, repeating a search cycle cannot spin',async t=>{
  const box=await sandbox(t);
  box.library=async ({query})=>({ok:true,matches:query==='target'?[{tool:'read'}]:[]});
  const search=(query,i)=>tool('q'+i,'openclaw_search',{query});
  const h=await phone(t,box,[...['first','second','third','target'].map(search),reply('找到了。'),
    ...['x','y','z','x','y','z'].map(search),reply('没找到。'),reply('在。')]);
  for (const [i,text] of ['找合适的工具。','另一个呢？','还在吗？'].entries()) {
    h.say(text);
    await wait(()=>h.spoken.length===i+1 && !h.workspace.busy);
  }
  assert.equal(h.requests.length,13);
  assert(h.requests.at(4).messages.at(-1).content.includes('read'));
  assert.deepEqual(h.requests.map(r=>r.tools.some(t=>t.function.name==='openclaw')),
    Array.from({length:13},(_,i)=>i!==11));
});

test('project status stays available after a discovery miss and across turns',async t=>{
  const box=await sandbox(t), control='openclaw_agent_control', dispatched=[];
  box.library=async()=>({ok:true,matches:[]});
  box.tools=[{name:control,parameters:{type:'object',properties:{mode:{type:'string'}}}}];
  box.receiver=call=>{dispatched.push(call.name);return {ok:true,active:false,status:'none'};};
  const h=await phone(t,box,[tool('a','openclaw_search',{query:'one'}),tool('b','openclaw_search',{query:'two'}),
    tool('s',control,{mode:'status'}),reply('没有找到。'),tool('t',control,{mode:'status'}),reply('没有任务。')]);
  h.say('帮我查一下。');
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  h.say('上个任务做完了吗？');
  await wait(()=>h.spoken.length===2 && !h.workspace.busy);
  assert.deepEqual(dispatched,[control,control]);
  assert.deepEqual(h.requests.map(r=>r.tools.some(t=>t.function.name===control)),[true,true,true,true,true,true]);
  assert(h.requests[3].tools.some(t=>t.function.name==='bash'));
});

test('a search and a missing guide must actually repeat before switching to a final answer',async t=>{
  const box=await sandbox(t);
  box.library=async input=>input.query?{ok:true,matches:[]}:{ok:false,error:'找不到这份指南。'};
  const h=await phone(t,box,[tool('a','openclaw_search',{query:'unknown'}),tool('b','openclaw_skill',{skill:'unknown'}),
    tool('c','openclaw_search',{query:'unknown'}),tool('d','openclaw_skill',{skill:'unknown'}),
    reply('没找到，能说一下全名吗？'),reply('在。')]);
  h.say('读一下指南。');
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  assert.equal(h.requests.length,5);
  const final=h.requests.at(-1);
  assert.deepEqual(final.tools,[]);
  assert.equal(final.messages.at(-1).role,'system');
  assert.match(final.messages.at(-1).content,/没有仍在运行的回执.*停下/);
  assert.equal(final.messages.at(-2).role,'tool');
  assert.match(final.messages.at(-2).content,/找不到这份指南/);
  h.say('再看一下。');
  await wait(()=>h.spoken.length===2);
  assert(h.requests.at(-1).tools.some(t=>t.function.name==='openclaw'));
  for (const input of h.requests.filter(r=>r!==final))
    assert(!input.messages.some(m=>m.content?.includes('本轮不再调用工具')));
});

test('a command failure followed by a different malformed lookup still allows a corrected read',async t=>{
  const box=await sandbox(t);
  const seen=[];
  box.library=async input=>{
    seen.push(input);
    return input.tool==='exec' ? {ok:false,status:'failed'} : {ok:true,result:'verified'};
  };
  const h=await phone(t,box,[tool('a','openclaw',{query:'new tool',tool:'read'}),
    tool('b','openclaw',{tool:'exec',args:{command:'check'}}),tool('c','openclaw_skill',{query:'manual',skill:'manual'}),
    tool('d','openclaw',{tool:'read',args:{path:'report'}}),reply('核对完成。')]);
  h.say('核对一下。');
  await wait(()=>h.spoken.length && !h.workspace.busy);
  assert.deepEqual(seen,[{tool:'exec',args:{command:'check'}},{tool:'read',args:{path:'report'}}]);
  assert(h.requests.every(r=>r.tools.some(t=>t.function.name==='openclaw')));
  assert.match(h.requests.at(-1).messages.at(-1).content,/verified/);
});

test('different spellings of the same returned page cannot keep the search alive',async t=>{
  const box=await sandbox(t);
  box.library=async input=>({ok:true,skill:'guide',guide:input.offset===10?'second':'first'});
  const h=await phone(t,box,[tool('a','openclaw_skill',{skill:'guide'}),tool('b','openclaw_skill',{skill:'guide',offset:10}),
    tool('c','openclaw_skill',{skill:'guide',offset:0}),tool('d','openclaw_skill',{offset:10,skill:'guide'}),reply('两页都读到了。')]);
  h.say('读两页。');
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  assert.equal(h.requests.length,5);
  assert(h.requests.slice(0,4).every(r=>r.tools.some(t=>t.function.name==='openclaw')));
  assert.deepEqual(h.requests.at(-1).tools,[]);
});

test('status can change within a turn and does not prevent another lookup',async t=>{
  const box=await sandbox(t),name='openclaw_agent_control', dispatched=[];
  box.library=async()=>({ok:true,matches:['found']});
  box.tools=[{name,parameters:{type:'object',properties:{mode:{type:'string'}}}}];
  box.receiver=call=>{
    dispatched.push(call.name);
    return {ok:true,source:'call',active:dispatched.length===1,status:dispatched.length===1?'running':'done'};
  };
  const h=await phone(t,box,[tool('a',name,{mode:'status'}),tool('b',name,{mode:'status'}),
    tool('c','openclaw_search',{query:'report'}),reply('找到了。')]);
  h.say('查进度，再找一下报告。');
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  assert.deepEqual(dispatched,[name,name]);
  assert.match(h.requests.at(-1).messages.at(-1).content,/found/);
});

test('an unoffered tool is never executed and the model can correct its choice',async t=>{
  const box=await sandbox(t), seen=[];
  box.library=async input=>{seen.push(input);return {ok:true,matches:['found']};};
  const h=await phone(t,box,[tool('a','missing_tool',{}),tool('b','openclaw_search',{query:'report'}),reply('查到了。')]);
  h.say('查一下报告。');
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  assert.deepEqual(seen,[{query:'report'}]);
  assert.match(h.requests.at(-1).messages.at(-1).content,/found/);
});

test('a provider that invents one more action on the answer-only step cannot strand the phone',async t=>{
  const box=await sandbox(t), calls=[];
  box.library=async input=>{calls.push(input.skill);return {ok:false,error:'unavailable'};};
  const h=await phone(t,box,[...['a','b','c'].map(id=>tool(id,'openclaw_skill',{skill:'one'})),
    tool('d','openclaw_skill',{skill:'three'}),reply('你好。')]);
  h.say('请读指南。');
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  assert.deepEqual(calls,['one','one','one']);
  assert.match(h.spoken[0],/没拿到可确认的结果/);
  h.say('还在吗？');
  await wait(()=>h.spoken.length===2);
  assert.equal(h.spoken[1],'你好。');
});

test('a new page and a failed read in one parallel batch still allow a follow-up',async t=>{
  const box=await sandbox(t);
  box.library=async input=>input.skill==='manual'?{ok:true,skill:'manual',guide:'part',next:4}:{ok:false};
  const h=await phone(t,box,[tool('a','openclaw_skill',{skill:'none'}),
    {type:'tools',calls:[{id:'b',name:'openclaw_skill',args:{skill:'other'}},{id:'c',name:'openclaw_skill',args:{skill:'manual'}}]},reply('第一段。')]);
  h.say('查一下说明。');
  await wait(()=>h.spoken.length>0&&!h.workspace.busy);
  const last=h.requests.at(-1);
  assert(last.tools.some(t=>t.function.name==='openclaw'));
  assert(last.messages.some(m=>m.role==='tool' && m.content.includes('part')));
});

test('a new voice turn keeps results and tool pairs but does not replay guide bodies or listings',async t=>{
  const box=await sandbox(t);
  box.library=async input=>input.skill ? {ok:true,skill:'editor',guide:'internal reference text',next:3600} :
    input.tool ? {ok:true,result:{total:15}} : {ok:true,matches:[{skill:'editor',description:'a long catalogue entry'}]};
  const h=await phone(t,box,[tool('a','openclaw_search',{query:'edit'}),tool('b','openclaw_skill',{skill:'editor'}),
    tool('c','openclaw',{tool:'counter'}),reply('十五。'),reply('用了编辑指南。')]);
  h.say('先看指南再查总数。');
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  const prompt=i=>JSON.stringify(h.requests[i].messages);
  assert.match(prompt(3),/a long catalogue entry/);
  assert.match(prompt(3),/internal reference text/);
  h.say('你用了哪个指南？');
  await wait(()=>h.spoken.length===2);
  assert.doesNotMatch(prompt(4),/internal reference text|a long catalogue entry/);
  const rows=h.requests[4].messages.filter(m=>m.role==='tool');
  assert.deepEqual(rows.map(r=>r.tool_call_id),['a','b','c']);
  assert.deepEqual(rows.map(r=>JSON.parse(r.content)),[
    {ok:true,matches:[{skill:'editor'}]},{ok:true,skill:'editor',next:3600},{ok:true,result:{total:15}}]);
  assert.match(JSON.stringify(h.b.history),/internal reference text/);
});

test('only the owner can discover guides on demand and continue with the harness',async t=>{
  const box=await sandbox(t);
  const calls=[];
  box.library=async(input,signal,id)=>{
    calls.push({input,id});
    return {ok:true,guide:'Review source dates before preparing a report.'};
  };
  const h=await phone(t,box,[tool('guide','openclaw_skill',{skill:'project-review'}),reply('读好了。')]);
  h.say('读一下项目复盘的指南。');
  await wait(()=>h.spoken.length);
  const [first,second]=h.requests;
  assert(first.tools.some(x=>x.function.name==='openclaw'));
  assert.deepEqual(calls,[{input:{skill:'project-review'},id:'guide'}]);
  assert.doesNotMatch(JSON.stringify(first),/project-review|Review source dates/);
  assert.match(second.messages.at(-1).content,/Review source dates/);
  const guest=await phone(t,box,[reply('你好。')],false);
  guest.say('你好');
  await wait(()=>guest.spoken.length);
  assert.doesNotMatch(JSON.stringify(guest.requests[0]),/project-review|read_file|openclaw/);
});

test('a D floor decision cannot publish a speculative command; the full agent can wait, act or answer',async t=>{
  for (const mode of ['keep','listen','wait','command','answer']) {
    const box=await sandbox(t);
    const target=box.folder+'/example.txt';
    const h=await phone(t,box,[
      mode==='wait'?reply('…'):mode==='answer'?reply('四十二。'):tool('save','write_file',{path:'example.txt',content:'ok'}),
      reply('保存好了。')]);
    let played=0;
    h.b.request.onAudio=()=>played++;
    h.b.request.agentYield=true;
    h.b.request.onFloorAnswer=()=>true;
    h.b.enableAgentFloor=h.b.answersFloor=true;
    h.b.history.push({role:'user',content:'用这个新问题测试。'});
    const gate=Promise.withResolvers();
    const turn=h.b.runTurn({floor:true,overlap:{position:{responseId:'old',said:'开头。',ahead:'后续。'},
      decide:()=>gate.promise,possibleContinuation:()=>null}});
    await wait(()=>h.requests.length>0);
    await assert.rejects(stat(target),e=>e.code==='ENOENT');
    assert.equal(played,0);
    // Use the same overlap note as the live Ultra responder. It still has
    // both non-speaking choices, even with workspace commands available.
    const note=h.requests[0].messages.find(m=>m.role==='system' && m.content?.includes('开头。'));
    assert.match(note?.content,/旁聊时用 -/u);
    assert.match(note.content,/没讲完用 … 静听/u);
    assert.ok(h.requests[0].tools.some(t=>t.function.name==='write_file'));
    gate.resolve(['keep','listen'].includes(mode)?mode:'reply');
    await turn;
    await wait(()=>!h.workspace.busy);
    if (mode==='command') {
      await wait(()=>h.spoken.length>0);
      assert.equal(await readFile(target,'utf8'),'ok');
    } else await assert.rejects(stat(target),e=>e.code==='ENOENT');
    if (mode==='answer') assert.equal(h.spoken.join(''),'四十二。');
    if (['keep','listen','wait'].includes(mode))assert.equal(played,0,mode);
  }
});

for (const success of [false,true]) test('a quick native receipt cannot silence the X opening, success='+success,async t=>{
  const box=await sandbox(t),lead=Promise.withResolvers(),answer=Promise.withResolvers();
  box.tools=[{name:'local_action',parameters:{type:'object',properties:{}}}];
  box.receiver=()=>success?{ok:true}:{error:'invalid arguments'};
  box.library=async()=>({ok:true});
  box.beforeAudio=text=>text.includes('看看')?lead.promise:undefined;
  const h=await phone(t,box,[tool('bad','local_action',{voice:'我看看。'}),
    tool('guide','openclaw_search',{query:'options'}),answer.promise]);
  h.say('请处理一下。');
  await wait(()=>h.requests.length===3);
  lead.resolve();
  await wait(()=>h.spoken.length===1);
  assert.deepEqual(h.spoken,['我看看。']);
  answer.resolve(reply('完成了。'));
  await wait(()=>h.spoken.length===2);
  assert.deepEqual(h.spoken,['我看看。','完成了。']);
});

test('the same preflight message on different inputs is not an execution cycle',async t=>{
  const box=await sandbox(t);
  let calls=0;
  box.library=async()=>++calls===5?{ok:true,result:'ok'}:{ok:false,retryable:true,
    submission:'not-submitted',error:'option missing'};
  const attempt=n=>tool('action'+n,'openclaw',{tool:'exec',args:{command:'print layout '+n}});
  const h=await phone(t,box,[...[1,2,3,4,5].map(attempt),reply('收到了。')]);
  h.say('排个版。');
  await wait(()=>h.spoken.length && !h.workspace.busy);
  assert.equal(calls,5);
  assert(h.requests.at(-1).tools.some(t=>t.function.name==='openclaw'));
});

test('a search hit gives the model a chance to run the next step after a guide miss',async t=>{
  const box=await sandbox(t);
  box.library=async input=>input.query ? {ok:true,matches:[{tool:'printer'}]} : {ok:false};
  const h=await phone(t,box,[tool('a','openclaw_search',{query:'printer'}),tool('b','openclaw_skill',{skill:'printer'}),
    reply('有命令。')]);
  h.say('查一下这个程序和使用说明。');
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  assert(h.requests[2].tools.some(t=>t.function.name==='bash'));
  assert(h.requests[2].tools.some(t=>t.function.name==='openclaw'));
});

test('a new question does not revoke a committed OpenClaw action or orphan its next step',async t=>{
  const box=await sandbox(t),waiter=Promise.withResolvers(),started=Promise.withResolvers(),seen=[];
  box.library=async (input,signal)=>{
    seen.push(input);
    if (!input.tool) return {ok:true,skill:'manual',guide:'Read result'};
    started.resolve();
    const response=await waiter.promise;
    assert(!signal.aborted);
    return response;
  };
  const h=await phone(t,box,[tool('device','openclaw',{tool:'exec',args:{command:'new-service submit'}}),
    reply('四。'),tool('lookup','openclaw_skill',{skill:'finish'}),reply('文档已经核实了。')]);
  h.say('把那份资料做好。');
  await Promise.race([started.promise,delay(1200,undefined,{ref:false})]);
  h.say('二加二是多少？');
  await wait(()=>h.spoken.length===1);
  assert.deepEqual(h.spoken,['四。']);
  const running=h.requests[1].messages.filter(m=>m.tool_call_id==='device');
  assert.equal(JSON.parse(running[0].content).status,'running');
  waiter.resolve({ok:true,proof:{text:true,pictures:1},result:'verified'});
  await wait(()=>h.spoken.length===2 && !h.workspace.busy);
  assert.deepEqual(seen,[{tool:'exec',args:{command:'new-service submit'}},{skill:'finish'}]);
  assert.equal(h.requests[2].messages.filter(m=>m.tool_call_id==='device').length,1);
  assert.equal(JSON.parse(h.requests[2].messages.find(m=>m.tool_call_id==='device').content).result,'verified');
  assert.match(h.requests[2].messages.at(-1).content,/接着做未完部分/);
  assert.deepEqual(h.spoken,['四。','文档已经核实了。']);
});

test('recovering from unrelated errors never resubmits a completed or uncertain native action',async t=>{
  for (const lost of [false,true]) {
    const box=await sandbox(t), submitted=[];
    box.project={project:'projects/test',attach(){},close(){}};
    const dispatch=gatewayCalls({turn:()=>1,request:async (name,args)=>{
      submitted.push(args.command??name);
      if (args.command==='printer make') return {ok:true,output:lost?{}:{content:[{type:'text',text:'saved'}]}};
      return {ok:true,output:{content:[{type:'text',text:'verified'}]}};
    }});
    box.library=Object.assign((input,signal)=>input.tool ? dispatch(input.tool,input.args,signal) :
      {ok:false,status:'invalid-input',submission:'not-submitted'}, {native:true});
    const make=id=>tool(id,'openclaw',{tool:'exec',args:{command:'printer make'}});
    const h=await phone(t,box,[make('first'),tool('a','openclaw_search',{query:'more'}),tool('b','openclaw_search',{query:'again'}),
      make('duplicate'),tool('check','openclaw',{tool:'exec',args:{command:'printer status'}}),reply('核对完了。')]);
    h.say('把内容整理好。');
    await wait(()=>h.spoken.length && !h.workspace.busy);
    assert.deepEqual(submitted,['printer make','printer status']);
    const history=h.requests.at(-1).messages;
    const first=JSON.parse(history.find(m=>m.tool_call_id==='first').content);
    const {cached,note,...duplicate}=JSON.parse(history.find(m=>m.tool_call_id==='duplicate').content);
    assert.deepEqual(duplicate,first);
    assert.equal(cached,true);
    assert.match(note,/没有重新执行/);
    assert.match(history.at(-1).content,/verified/);
  }
});

test('a malformed terminal after a verified operation never asks the caller to repeat it',async t=>{
  const box=await sandbox(t),seen=[];
  box.library=async input=>{
    seen.push(input);
    return input.tool ? {ok:true,result:'saved',proof:{text:true,pictures:1}} : {ok:false};
  };
  const h=await phone(t,box,[tool('saved','openclaw',{tool:'exec',args:{command:'printer make'}}),
    ...['a','b','c'].map(id=>tool(id,'openclaw_search',{query:'more'})),
    tool('bad','openclaw',{tool:'exec',args:{command:'printer make'}})]);
  h.say('请把内容整理好。');
  await wait(()=>h.spoken.length===1&&!h.workspace.busy);
  assert.equal(seen.filter(x=>x.tool).length,1);
  assert.match(h.spoken[0],/核对过了/);
});

test('unchanged app receipts participate in the same cycle detector, while a changed canvas can continue',async t=>{
  const box=await sandbox(t);
  box.library=async()=>({ok:true});
  const screen=workspaceDisplay(f=>screen.receive({id:f.id,shown:true,canvas:{width:++calls===1?180:640,height:360}}));
  let calls=0;
  const steps=[1,2,3,4].map(i=>tool('inspect'+i,'show_app',{action:'inspect',note:String(i)}));
  const h=await phone(t,box,[...steps,reply('画面现在是横屏。')],true,screen);
  h.say('看看现在的画面。');
  await wait(()=>h.spoken.length && !h.workspace.busy);
  assert.equal(calls,4);
  assert.ok(h.requests[3].tools.some(t=>t.function.name==='show_app'));
  assert.deepEqual(h.requests[4].tools,[]);
  assert.match(h.requests[4].messages.find(m=>m.tool_call_id==='inspect4').content,/landscape/);
});

// Start speech in the gap after the successful write, while the next
// inference has no text and no proposed tool has been committed.
async function cutBetweenSteps(t, steps, room, turnContext=false) {
  const box=await sandbox(t), pending=Promise.withResolvers(), seen=[];
  box.room=room;
  box.turnContext=turnContext;
  box.library=async input=>{
    seen.push(input.args.command);
    return {ok:true,result:'confirmed-'+input.args.command};
  };
  const h=await phone(t,box,[tool('made','openclaw',{tool:'exec',args:{command:'create'}}),pending.promise,...steps]);
  h.say('先制作，再核对。');
  await wait(()=>h.requests.length===2);
  const {signal}=h.b.response.controller;
  h.b.partial('旁边的人说话了');
  assert.equal(signal.aborted,true);
  pending.resolve(tool('stale','openclaw',{tool:'exec',args:{command:'unapproved'}}));
  return {...h,seen};
}

for (const turnContext of [false,true]) test(`X keeps the committed receipt through incomplete speech and a declined aside (turn context: ${turnContext})`,async t=>{
  const h=await cutBetweenSteps(t,[reply('…'),reply('…'),reply('-'),
    tool('checked','openclaw',{tool:'exec',args:{command:'check'}}),reply('核对完了。')],
    ()=>({push(){},pin(){},close(){},overlaps(start,end){
      return [{ms:end-start,segment:{id:start,speakerId:start===0?'caller':'other'}}];
    }}),turnContext);
  assert.equal(h.b.agentFloor,true);
  assert.equal(Boolean(h.b.turnContext),turnContext);
  h.say('等一下那边');
  await wait(()=>h.requests.length===3 && !h.b.response);
  assert.deepEqual(h.seen,['create']);
  h.say('还有那边');
  await wait(()=>h.requests.length===4 && !h.b.response);
  assert.deepEqual(h.seen,['create']);
  h.say('下午过去。');
  await wait(()=>h.spoken.length===1 && !h.workspace.busy);
  assert.deepEqual(h.spoken,['核对完了。']);
  assert.deepEqual(h.seen,['create','check']);
  const next=h.requests[5].messages;
  assert.ok(h.diagnostics.some(d=>d.stage==='ultra-room' && d.kind==='context' && d.person===2));
  assert.equal(next.filter(m=>m.role==='user').length,1);
  assert.match(next.find(m=>m.role==='user').content,/先制作，再核对/);
  assert.equal(h.diagnostics.filter(d=>d.kind==='continued' && d.via==='project').length,1);
  assert.equal(next.filter(m=>m.tool_call_id==='made').length,1);
  assert.match(next.find(m=>m.tool_call_id==='made').content,/confirmed-create/);
  assert.match(next.at(-1).content,/接着做未完部分/);
});

test('X never resumes after a caller cancels work between steps',async t=>{
  const h=await cutBetweenSteps(t,[reply('好，停下了。')]);
  h.say('这件事取消。');
  await wait(()=>h.spoken.length===1 && !h.b.response);
  assert.deepEqual(h.spoken,['好，停下了。']);
  assert.deepEqual(h.seen,['create']);
  assert.equal(h.requests.length,3);
  assert.ok(!h.b.interruptedProject);
});

test('X handles a discarded partial without waiting for another caller turn',async t=>{
  const h=await cutBetweenSteps(t,[reply('第一步做好了。')]);
  h.b.withdrawRecognition();
  await wait(()=>h.spoken.length===1 && !h.b.response);
  assert.deepEqual(h.seen,['create']);
  assert.deepEqual(h.spoken,['第一步做好了。']);
  assert.equal(h.requests.length,3);
});

test('X rechecks a receipt only once when the recovery itself is silent',async t=>{
  const h=await cutBetweenSteps(t,[reply('-'),reply('-')]);
  h.say('那边有人吗？');
  await wait(()=>h.requests.length>=4 && !h.b.response);
  h.b.flushQueue();
  assert.equal(h.requests.length,4);
  assert.deepEqual(h.seen,['create']);
  assert.deepEqual(h.spoken,[]);
  assert.ok(!h.b.interruptedProject);
});
