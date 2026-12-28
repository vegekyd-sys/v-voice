import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {videoAlbum,decideVideo,writeVideoPortrait} from '../lab/realtime-direct-tools/video-portrait.mjs';
import {createLiveFrames} from '../lab/realtime-direct-tools/live-frame.mjs';
import {mediaTrace,receiptModel} from '../lib/voice-media-trace.mjs';
import {voiceCliFixture} from './helpers/voice-cli-fixture.mjs';
import {createVoiceTranscriptLog} from '../lab/realtime-direct-tools/transcript-log.mjs';

test('video exposure lives only within its call/epoch and TTL, and a later frame cannot mutate it',()=>{
 let t=1000;
 const now=()=>t,frames=createLiveFrames({now}),album=videoAlbum({now,ttl:3000,capacity:2});
 frames.put('a',Buffer.from('A'),{sharp:true});
 const frame=frames.latest('a');t+=250;frames.touch('a');
 frames.put('a',Buffer.from('B'));
 assert.equal(frame.no,1);assert.equal(frames.latest('a').no,2);
 assert.equal(frames.latest('b'),null);
 const id=album.take(frame,'A');
 assert.equal(album.get(id).frame.bytes.toString(),'A');
 assert.equal(videoAlbum().get(id),undefined);
 assert.equal(album.take(frames.latest('a'),'B'),'f2');
 album.take(frames.latest('a'),'C');
 assert.equal(album.get('f1'),undefined);
 assert.deepEqual(album.list().map(x=>x.id),['f2','f3']);
 t+=3001;assert.deepEqual(album.list(),[]);
 let revoked=0;
 album.track({url:'test',revoke:()=>revoked++});album.release('test');
 assert.equal(revoked,1);
 album.take(frames.latest('a'),'D');
 album.track({url:'test2',revoke:()=>revoked++});album.clear();album.clear();
 assert.equal(revoked,2);assert.equal(album.get('f4'),undefined);
 assert.throws(()=>album.take({...frame,still:true},''));
});
test('selecting unavailable originals and cancellation never fall back to the moving camera',async()=>{
 const album=videoAlbum(),signal=new AbortController().signal;
 const capture={bytes:Buffer.from('A'),at:Date.now(),sharp:true,no:1};
 const chat=answer=>async function*(){yield {type:'text',text:JSON.stringify(answer)}};
 const run=(answer,prior)=>decideVideo({chat:chat(answer),album,prior,signal,request:'fixture'});
 assert.deepEqual(await run({mode:'previous',id:'f1'}),{mode:'missing'});
 assert.equal((await run({mode:'continue'})).mode,'missing');
 assert.equal((await run({mode:'other'})).mode,'other');
 const id=album.take(capture,'原片 A');
 const cap={frame:{...capture,bytes:Buffer.from('D')},focus:{source:{albumId:id},detail:'旧动作'}};
 const decision=await run({mode:'continue'},id);
 const args={decision,album,captured:cap,signal,request:'调整',assets:{describeFrame(){assert.fail('must not look at D')}},brief:'fixture',
  chat:async function*({messages}){
   assert.equal(JSON.parse(messages[1].content).selected,'原片 A');
   yield {type:'text',text:'{"edit":true,"prompt":"新动作"}'};
  }};
 const plan=await writeVideoPortrait(args);
 assert.equal(plan.source.albumId,id);
 assert.equal(plan.source.frameNo,1);assert.equal(plan.args.prompt,'新动作');
 assert.deepEqual(plan.args.images,['camera','v']);
 assert.equal('frame' in plan.source,false);
 await assert.rejects(writeVideoPortrait({...args,signal:AbortSignal.abort()}));
 await assert.rejects(writeVideoPortrait({...args,chat:chat({mode:'other'})}));
 album.clear();
 await assert.rejects(writeVideoPortrait(args));
});
test('confirmation requires an unambiguous success receipt; never reflect untrusted fields',()=>{
 const line='Image generated successfully. (model: gpt-image-2.6-flare)';
 assert.equal(receiptModel(line),'gpt-image-2.6-flare');
 for(const v of ['requested gpt-image-2.6-flare',line+'\n'+line,'bad '+line,'Image generated successfully. (model: SECRET)'])
  assert.equal(receiptModel(v),undefined);
 const safe=mediaTrace({turn:-1,upper:'SECRET',requested:'SECRET',operation:'SECRET',mode:'SECRET',resultId:'https://SECRET',audio:'SECRET',refs:[{id:'SECRET',source:'SECRET',url:'SECRET',ageMs:Infinity}]});
 assert.deepEqual(safe,{refs:[{source:'unknown'}]});
});
test('voice calls messages: ordered real tool facts, late chat, independent call IDs, legacy and no payload',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'voice-video-')),directory=join(dir,'history');
 const f=await voiceCliFixture({directory:dir,history:{transcriptsDirectory:directory,reportsDirectory:join(dir,'none')}});
 t.after(()=>f.close());
 const log=createVoiceTranscriptLog({directory});
 for(const [i,id] of ['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222'].entries()){
  const emit=(type,d={})=>assert(log.audit({voiceSessionId:id,type,callId:'c',...d}));
  emit('call.created',{provider:'ultra',sessionKey:'test',model:'test'});
  emit('tool.call',{name:'exec',args:{private:'SECRET'}});
  if(!i){
   emit('tool.media-cli',{phase:'spawned',trace:{turn:1,operation:'edit',requested:'gpt-image-2.6-flare',upper:'create_visual',prompt:'SECRET',refs:[{flag:'image',source:'live',id:'f2',frame:42,pixels:'SECRET'},{flag:'ref',source:'avatar',id:'v',url:'https://SECRET'}],resultId:'a4'}});
   emit('tool.media-cli',{phase:'result',ok:true,trace:{confirmed:'SECRET',state:'completed',ms:123}});
   emit('tool.media-cli',{phase:'published',shown:true,ackMs:19});
  }
  emit('tool.delivered',{name:'exec',result:{text:'SECRET'}});
  emit('call.closed',{why:'end-played'});
  if(!i)emit('tool.media-cli',{phase:'after-call',ok:true});
 }
 await log.close();
 for(const name of await readdir(directory))assert.doesNotMatch(await readFile(join(directory,name),'utf8'),/SECRET/);
 const data=await f.cli('calls','messages','--session','test');
 assert.equal(data.code,0);
 const [first,old]=data.value.result.messages.map(m=>m.tool);
 assert.equal(old.media,undefined);assert.equal(first.status,'ok');
 assert.deepEqual(first.media.refs.map(x=>x.id),['f2','v']);assert.equal(first.media.confirmed,null);
 assert.equal(first.media.resultId,'a4');assert.equal(first.media.shown,true);assert.equal(first.media.chat,'sent');
 assert.doesNotMatch(JSON.stringify(data.value.result),/SECRET/);
});

import {alternateFinal} from '../lab/realtime-direct-tools/video-portrait.mjs';
test('a second ASR final cannot borrow a different speech window, echo, noise or an ambiguous segment',()=>{
 const span={at:10000},f={micAt:3700,start:600,end:3500,text:'改一下刚才合影里的动作',voice:true};
 assert.equal(alternateFinal(span,f,13200),f.text);
 for(const bad of [{voice:false},{voice:undefined},{micAt:undefined},{micAt:7200},{micAt:4600},{micAt:3300},{echo:true},{start:undefined},{text:''},{end:9000},{end:200}])
   assert.equal(alternateFinal(span,{...f,...bad},13200),null);
 for(const other of [null,{...span,blocked:true},{...span,alternate:'x'}])
   assert.equal(alternateFinal(other,f,13200),null);
 assert.equal(alternateFinal(span,f,31000),null);
});

import {videoReceipt} from '../lab/realtime-direct-tools/video-portrait.mjs';
test('a video receipt knows only the returned asset, never the moving camera, prompt or access path',()=>{
 const source={media:{see:'蓝衣五人',url:'sensitive'},camera:'黑白衣',prompt:'secret'};
 assert.deepEqual(videoReceipt(source).finishedImage,'蓝衣五人');
 assert.equal(videoReceipt(source).shown,false);
 assert.equal(videoReceipt({presentation:{shown:true}}).shown,true);
 assert.doesNotMatch(JSON.stringify(videoReceipt(source)),/sensitive|黑白衣|secret/);
});

test('the ordinal of the last edit can differ from the last capture; repeated references converge, gaps fail closed',async()=>{
 const album=videoAlbum(),signal=AbortSignal.timeout(2000);
 for(const label of ['A','B','C'])album.take({bytes:Buffer.from(label),at:Date.now()},label);
 const run=reply=>decideVideo({album,signal,prior:'f1',request:'fixture',
  chat:async function*({messages}){
   const {current,photos}=JSON.parse(messages.at(-1).content);
   assert.equal(current,1);assert.deepEqual(photos.map(p=>p.current),[true,false,false]);
   yield {type:'text',text:JSON.stringify(reply)};
  }});
 assert.deepEqual(await run({mode:'previous',number:1}),{mode:'continue',id:'f1'});
 assert.deepEqual(await run({mode:'previous',number:2}),{mode:'previous',id:'f2'});
 assert.deepEqual(await run({mode:'continue',number:3}),{mode:'missing'});
 assert.deepEqual(await run({mode:'previous',number:4}),{mode:'missing'});
 album.clear();
});

test('retry incomplete planning once on same data; never retry semantic refusal or cancellation',async()=>{
 const album=videoAlbum();let count=0,first;
 const invoke=(signal,response)=>decideVideo({album,signal,request:'fixture',chat:async function*({messages}){
    const data=messages.at(-1).content;first??=data;assert.equal(data,first);count++;
    yield {type:'text',text:count===1?response:'{"mode":"latest"}'};
 }});
 const signal=AbortSignal.timeout(2000);
 assert.deepEqual(await invoke(signal,'{"mode":'),{mode:'latest'});assert.equal(count,2);
 count=0;assert.deepEqual(await invoke(signal,'{"mode":"other"}'),{mode:'other'});assert.equal(count,1);
 count=0;await assert.rejects(invoke(AbortSignal.abort(),'bad'));assert.equal(count,1);
});
