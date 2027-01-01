import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {createWorkspaceScreen} from '../ios/H5/workspace.mjs';
import {createCallView} from '../lab/gpt-live-h5/call-view.mjs';
import {nativeWorkspaceDisplay} from '../lab/realtime-direct-tools/voice-workspace.mjs';

test('the App consumes per-call task snapshots once and only rendered commands settle',async()=>{
  const view=createCallView(),requests=[],tasks=new Map();
  const server=nativeWorkspaceDisplay((id,stage)=>{
    if(stage==='end')tasks.delete(id);
    else tasks.set(id,{callId:id,activity:'boardApp',stage});
  });
  const client=createWorkspaceScreen({view,isCurrent:id=>id==='owner',async page(name,params,id){
    assert.equal(id,'owner');
    assert.equal(name,'board-app');
    requests.push(params);
    return server.page(params);
  }});
  const sync=()=>client.sync('owner',[...tasks.values(),{callId:'speech',activity:'workspace'}]);
  sync();
  const cancel=server.preparing(true);
  sync();
  assert.equal(view.get().boardApp.reading,true);
  cancel();
  sync();
  assert.equal(view.get().boardApp,null);
  assert.equal(requests.length,0);

  server.preparing();
  sync();
  const pending=server.request({action:'open',title:'点一点',html:'<button>开始</button>'});
  sync();sync();
  await flush();
  const shown=view.get().boardApp;
  assert.equal(shown.html,'<button>开始</button>');
  assert.equal(requests.length,1);
  shown.receipt({shown:true,text:'开始'});
  shown.receipt({shown:false});
  assert.equal((await pending).shown,true);
  assert.equal(requests.length,2);
  assert.equal(server.page({id:shown.id}),null);
  sync();
  const click=server.request({action:'click',button:'开始'});
  sync();sync();
  await flush();
  const after=view.get().boardApp;
  assert.equal(after.serial,shown.serial);
  assert.equal(after.button,'开始');
  after.receipt({shown:true,text:'已开始'});
  assert.equal((await click).text,'已开始');
  assert.equal(requests.length,4);
  assert.equal(tasks.size,0);
  const interrupted=server.request({action:'inspect'});
  sync();await flush();
  server.close();
  assert.equal((await interrupted).error,'closed');
  assert.equal(tasks.size,0);
  client.reset();
  assert.equal(view.get().boardApp,null);
});

test('previous screen response cannot cross calls or run a stale action',async()=>{
  const view=createCallView(), pending=Promise.withResolvers();
  let owner='a';
  const client=createWorkspaceScreen({view,isCurrent:id=>id===owner,page:()=>pending.promise});
  client.sync('a',[{activity:'boardApp',stage:'open',callId:'stale'}]);
  owner='b';
  client.reset();
  client.sync('b',[]);
  pending.resolve({event:{id:'stale',html:'late',action:'open'}});
  await flush();
  assert.equal(view.get().boardApp,null);
  const events=[];
  const server=nativeWorkspaceDisplay((id,stage)=>events.push({id,stage}),5);
  const result=await server.request({action:'open',html:'expired'});
  assert.deepEqual(events.map(e=>e.stage),['open','end']);
  assert.equal(result.error,'no-screen-receipt');
  assert.equal(server.page({id:events[0].id}),null);
  assert.equal(server.page({id:events[0].id,receipt:{shown:true}}),null);
});

test('program assets cross the authenticated bridge in chunks and stop at hangup',async()=>{
  const view=createCallView(),offsets=[];
  const client=createWorkspaceScreen({view,isCurrent:()=>true,async page(route,params){
    if(route==='board-app')return {event:{action:'open',id:params.id,html:'a',asset:{id:'asset',mime:'image/png'}}};
    assert.equal(route,'board-media');
    assert.equal(params.id,'asset');
    offsets.push(params.offset);
    return {bytes:btoa(params.offset?'cd':'ab'),mime:'image/png',total:4};
  }});
  client.sync('one',[{activity:'boardApp',stage:'open',callId:'cmd'}]);
  await flush();
  const app=view.get().boardApp;
  const blob=await app.loadAsset(new AbortController().signal);
  assert.equal(blob.type,'image/png');
  assert.equal(await blob.text(),'abcd');
  client.reset();
  await assert.rejects(app.loadAsset(new AbortController().signal));
  assert.deepEqual(offsets,[0,2]);
});

test('the installed App receives a local MP4 audio track from an attached audio file',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {programSound}=await import('../lab/gpt-live-h5/program-sound.mjs');
  const input=spawnSync('ffmpeg',['-loglevel','error','-i','ios/VVoice/Tests/Media/film-sound.mp4','-vn','-f','wav','pipe:1']);
  if(input.error?.code==='ENOENT')return t.skip('ffmpeg not installed');
  assert.equal(input.status,0);
  const track=await programSound({mime:'audio/wav',bytes:input.stdout});
  assert.equal(track.subarray(4,8).toString(),'ftyp');
  const pcm=spawnSync('ffmpeg',['-loglevel','error','-i','pipe:0','-map','0:a:0','-f','s16le','pipe:1'],{input:track});
  assert.equal(pcm.status,0);
  assert.ok(pcm.stdout.length>48000*2*2*2);
  assert.ok(pcm.stdout.some(b=>b!==0));
  assert.equal(await programSound({mime:'image/png',bytes:input.stdout}),null);
});
