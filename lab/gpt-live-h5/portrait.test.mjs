import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {request} from 'node:http';
import {gunzipSync,gzipSync} from 'node:zlib';
import {portraitChannel,portraitView} from './portrait-channel.mjs';
import {createCallView} from './call-view.mjs';
import {VOICE_UPDATES} from './changelog.mjs';

test('Connected speech portrait is listed as a private candidate only',async()=>{
  const registry=new URL('../../docs/releases/glimmer-legato-0101/candidate.json',import.meta.url);
  const item=JSON.parse(await readFile(registry,'utf8'));
  assert.equal(item.productionDeployment,false);
  assert.equal(item.gatewayRestart,false);
  assert.equal(item.portrait.assetCount,19);
  assert.equal(item.version,'glimmer-legato-0101');
  assert.equal(item.status,'candidate-validation');
  assert.equal(item.provider,'ultra');
  assert.equal(item.surface,'personal-web');
  assert.match(item.portrait.sourceCommit,/^[0-9a-f]{40}$/);
  assert.match(item.portrait.manifestSha256,/^[0-9a-f]{64}$/);
  assert.equal(VOICE_UPDATES.some(update=>update.version===item.version),false);
});

test('an automatic response page cannot replace the talking face or lose the latest board',()=>{
  const board={blocks:[{text:'fixture'}],title:'one'};
  const source=createCallView({board,call:'connected'});
  const ui=portraitView(source);
  assert.equal(ui.get(),source.get());
  source.set({glimmerFocus:true});
  assert.equal(ui.get().board,null);
  assert.equal(ui.get(),ui.get());
  assert.equal(source.get().board,board);
  const next={...board,title:'two'};
  source.set({board:next,boardSpoken:{said:11}});
  assert.equal(ui.get().board,null);
  assert.equal(ui.get().boardSpoken.said,11);
  ui.set({glimmerOpened:true});
  assert.equal(ui.get().board,next);
  for(const patch of [{lessonState:{}},{improv:{}},{recordings:[{}]},{glimmerFocus:false},{call:'idle'}]){
    ui.set({glimmerOpened:false,lessonState:null,improv:null,recordings:[],glimmerFocus:true,call:'connected',...patch});
    assert.equal(ui.get(),source.get());
    assert.equal(ui.get().board,next);
  }
});
import {createLiveH5Server} from './server.mjs';
import {loadPortrait,ownerPortrait} from './portrait-assets.mjs';

test('late 3D arrival attaches to only the current audio context, at its current epoch',async()=>{
  const channel=portraitChannel();
  let finish;
  const ready=channel.load(()=>new Promise(resolve=>{finish=resolve;}));
  const first=channel.attach(1);
  first.clear(1);
  const current=channel.attach(2);
  current.clear(3);current.mute(true);
  await Promise.resolve();
  const events=[];
  finish({face:context=>({
    clear:e=>events.push(['clear',context,e]),
    mute:v=>events.push(['mute',context,v]),
    pcm:(epoch,offset,bytes)=>events.push(['pcm',context,epoch,offset,bytes.length]),
    hear:(level,ok,crossing)=>events.push(['hear',context,level,ok,crossing]),
    end:()=>events.push(['end',context]),
  })});
  await ready;
  const bytes=new Uint8Array(960);
  first.pcm(1,0,bytes);first.end();
  current.pcm(2,0,bytes);current.pcm(3,120,bytes);
  current.hear(.13,true,.11);
  current.end();current.end();current.pcm(3,600,bytes);
  assert.deepEqual(events,[['clear',2,3],['mute',2,true],['pcm',2,3,120,960],['hear',2,.13,true,.11],['end',2]]);
});

test('a missing WebGL context or a failed animation never owns audio',async()=>{
  const channel=portraitChannel();
  const first=channel.attach({});
  await channel.load(async()=>{throw Error('WebGL unavailable')});
  const fail=()=>{throw Error('context lost')};
  await channel.load(async()=>({face:()=>Object.fromEntries(['clear','mute','pcm','hear','tail','cursor','end'].map(k=>[k,fail]))}));
  assert.doesNotThrow(()=>{
    first.clear(9);first.mute(true);first.pcm(9,0,new Uint8Array(880));first.cursor(9,240,.1,true);
    first.hear(.12,true,.1);first.tail(9);first.end();
  });
});

const prefix='/voice/api/glimmer/', origin='https://portrait.invalid';
async function owner(t,version,portrait){
  const access=randomBytes(32).toString('base64url');
  const bridge=createLiveH5Server({basePath:'/voice',publicOrigin:origin,accessToken:access,portrait,
    candidateRelease:version?{version}:undefined,gateway:{request:async()=>{throw Error('Must stay local')}}});
  await new Promise(resolve=>bridge.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>bridge.dispose());
  function get(path,cookie,body){
    return new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port:bridge.server.address().port,method:body?'POST':'GET',path,
        headers:{host:'portrait.invalid',origin,...(cookie?{cookie}:{}),...(body?{'content-type':'application/json'}:{})}},res=>{
        const chunks=[];
        res.on('data',chunk=>chunks.push(chunk));
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
      });
      req.on('error',reject);
      req.end(body&&JSON.stringify(body));
    });
  }
  const login=await get('/voice/api/access',null,{access});
  assert.equal(login.status,200);
  const cookie=login.headers['set-cookie'][0].split(';')[0];
  return {get,cookie};
}

test('private likeness needs a real owner cookie, the selected build and an exact resource name',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'portrait-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const sum=buf=>createHash('sha256').update(buf).digest('hex');
  const files={};
  for(const key of 'scene.mjs speech.mjs motion.bin wardrobe.bin portrait.bin arc.bin articulation.bin expressions.bin silver.bin seat.bin figure.bin gestures.bin dawn.bin iris.bin dawn.webp iris.webp atelier.webp back.webp cover.webp'.split(' ')){
    const blob=key.endsWith('.bin')?gzipSync(key):Buffer.from(key);
    await writeFile(join(dir,key),blob);files[key]=sum(blob);
  }
  const manifest=JSON.stringify(files);
  await writeFile(join(dir,'assets.json'),manifest);
  const portrait=await loadPortrait(dir,sum(manifest));
  const {get,cookie}=await owner(t,'glimmer-legato-0101',portrait);
  assert.equal((await get(prefix+'portrait.bin')).status,401);
  assert.equal((await get(prefix+'scene.mjs?callerId=tianyi')).status,401);
  assert.equal((await get(prefix+'seat.bin')).status,401);
  for(const name of ['figure.bin','gestures.bin','dawn.bin','iris.bin','dawn.webp','iris.webp']){
    assert.equal((await get(prefix+name)).status,401);
    const file=await get(prefix+name,cookie);
    assert.equal(file.status,200);
    assert.match(file.headers['cache-control'],/private, no-store/);
    assert.equal(file.headers['cross-origin-resource-policy'],'same-origin');
    assert.equal((name.endsWith('.bin')?gunzipSync(file.body):file.body).toString(),name);
  }
  const seat=await get(prefix+'seat.bin?v=1',cookie);
  assert.equal(seat.status,200);
  assert.equal(gunzipSync(seat.body).toString(),'seat.bin');
  assert.match(seat.headers['cache-control'],/no-store/);
  const r=await get(prefix+'portrait.bin?v=1',cookie);
  assert.equal(r.status,200);
  assert.match(r.headers['cache-control'],/no-store/);
  assert.equal(r.headers['cross-origin-resource-policy'],'same-origin');
  assert.equal(gunzipSync(r.body).toString(),'portrait.bin');
  assert.equal(JSON.parse((await get('/voice/api/status',cookie)).body).glimmer,true);
  for (const path of ['assets.json','raw.dna','body.npz','gestures.npz','gestures.json','Glimmer-Atelier.blend','Glimmer-Hands.blend','child/scene.mjs','other.webp',''])assert.equal((await get(prefix+path,cookie)).status,404);
  const rounded=await owner(t,'glimmer-round-0101',portrait);
  assert.equal((await rounded.get(prefix+'scene.mjs',rounded.cookie)).status,404);
  assert.equal(JSON.parse((await rounded.get('/voice/api/status',rounded.cookie)).body).glimmer,undefined);
  const speech=await owner(t,'glimmer-speech-0101',portrait);
  assert.equal((await speech.get(prefix+'scene.mjs',speech.cookie)).status,404);
  assert.equal(JSON.parse((await speech.get('/voice/api/status',speech.cookie)).body).glimmer,undefined);
  const previous=await owner(t,'glimmer-united-1231',portrait);
  assert.equal((await previous.get(prefix+'scene.mjs',previous.cookie)).status,404);
  assert.equal(JSON.parse((await previous.get('/voice/api/status',previous.cookie)).body).glimmer,undefined);
  const prior=await owner(t,'glimmer-hands-1231',portrait);
  assert.equal((await prior.get(prefix+'portrait.bin',prior.cookie)).status,404);
  assert.equal(JSON.parse((await prior.get('/voice/api/status',prior.cookie)).body).glimmer,undefined);
  const other=await owner(t,'different-build',portrait);
  assert.equal((await other.get(prefix+'portrait.bin',other.cookie)).status,404);
  assert.equal(JSON.parse((await other.get('/voice/api/status',other.cookie)).body).glimmer,undefined);
  assert.equal(ownerPortrait({id:'tianyi',permissionProfile:'unidentified'}),false);
  assert.equal(ownerPortrait({id:'other',permissionProfile:'personal-tianyi'}),false);
  assert.equal(ownerPortrait({id:'tianyi',permissionProfile:'personal-tianyi',cliManaged:true}),false);
  await writeFile(join(dir,'portrait.bin'),'corrupt');
  await assert.rejects(loadPortrait(dir,sum(manifest)),/resource mismatch/);
  await assert.rejects(loadPortrait(dir,sum('other')),/manifest mismatch/);
});
