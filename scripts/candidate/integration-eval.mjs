// Synthetic App Opus calls for the isolated integration-20261203 service on V.
// VOICE_TEST_ALLOW_PAID=1 node scripts/candidate/integration-eval.mjs <model> <suite> [kbps]
import http from 'node:http';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import WebSocket from 'ws';
import OpusScript from 'opusscript';
import {createMicDecoder} from '../../lab/realtime-direct-tools/opus-downlink.mjs';
import {markJpeg} from '../../lab/gpt-live-h5/frame-mark.mjs';

const candidate = process.env.VOICE_TEST_CANDIDATE ?? 'integration-20261203';
const port = {'integration-20261203':29736,'app-web-parity-20261203':29724}[candidate];
if (!port) throw Error('Only the two isolated Voice Candidates are supported');
const root = '/var/lib/v-voice-candidates/'+candidate;
const base = 'http://127.0.0.1:'+port;
const [model='seedrealtime',suite='latency',rate='0'] = process.argv.slice(2);
const kbps = Number(rate);
const dir = '/var/lib/v-voice-candidates/integration-20261203/eval';
const material = path.join(dir,'material');
const allowedModels = ['gemini-4-live','seedrealtime','seeduplex','gpt-live-11'];
const suites = ['health','latency','language','vision','tools','lookup','stop','aside','proactive','redial','captions','smoke','floor-aside','floor-stop','floor-stop-quick'];
if (!allowedModels.includes(model) || !suites.includes(suite) || ![0,96].includes(kbps)) throw Error('Invalid suite, model or rate');
if (suite !== 'health' && process.env.VOICE_TEST_ALLOW_PAID !== '1') throw Error('Explicit authorization for a paid Candidate call required');
if ((process.env.VOICE_TEST_RUN ?? '').match(/[^a-zA-Z0-9_-]/u)) throw Error('Invalid run name');
const tag = [model,suite,rate,process.env.VOICE_TEST_RUN].filter(Boolean).join('-');
const link = new URL((await readFile(path.join(root,'entry-link.private'),'utf8')).trim());
if (link.protocol !== 'https:' || link.pathname !== '/voice/') throw Error('Invalid Candidate entry');
const access = new URLSearchParams(link.hash.slice(1)).get('access');
const origin = link.origin;
const headers = {host:link.host,origin};
const api = (route,body) => new Promise((resolve,reject) => {
  const bytes = body instanceof Uint8Array ? body : body === undefined ? null : JSON.stringify(body);
  const req = http.request(base+'/voice/api/'+route,{
    method:bytes===null ? 'GET' : 'POST',
    headers:{...headers,...(bytes===null ? {} : {'content-type':typeof bytes==='string' ? 'application/json' : 'image/jpeg'})},
    timeout:14000,
  },res=>{
    const chunks=[];
    res.on('data',c=>chunks.push(c));
    res.on('end',()=>{
      let value;
      try { value=JSON.parse(Buffer.concat(chunks).toString()); } catch {}
      resolve({status:res.statusCode, value, cookies:res.headers['set-cookie']});
    });
    res.on('error',reject);
  });
  req.on('error',reject);
  req.on('timeout',()=>req.destroy(Error('Candidate API timed out')));
  req.end(bytes);
});
const cookieFile = path.join(dir,candidate==='integration-20261203'?'session-cookie.private':'parity-cookie.private');
headers.cookie = await readFile(cookieFile,'utf8').catch(()=>'');
if (!headers.cookie) {
  const exchange=await api('access?entry=tianyi',{access});
  if (exchange.status!==200 || !exchange.cookies) throw Error('Candidate access: '+exchange.status);
  headers.cookie=exchange.cookies.map(x=>x.split(';')[0]).join('; ');
  await writeFile(cookieFile,headers.cookie,{mode:0o600});
}
const {value:status} = await api('status');
const {sourceCommit:buildCommit}=JSON.parse(await readFile(path.join(root,'release.json'),'utf8'));
if (status?.nativeDialVersion!==1 || status?.nativeMediaVersion!==1 || (candidate==='integration-20261203' && status?.defaultModel!=='seedrealtime')) throw Error('Unexpected Candidate contract');
if (suite==='health') {
  const defaults=await api('page/default-model',{});
  const publicResponse=await fetch(origin+'/voice/',{redirect:'manual',signal:AbortSignal.timeout(12000)}).catch(()=>null);
  const data={buildCommit,defaultModel:status.defaultModel,appDefaultModel:defaults.value?.defaultModel,statusCode:defaults.status,
    modelIds:status.models?.filter(m=>m.available!==false).map(m=>m.id),opus:status.nativeMediaVersion,publicStatus:publicResponse?.status??null};
  await writeFile(path.join(dir,'health.json'),JSON.stringify(data,null,2),{mode:0o600});
  console.log(JSON.stringify(data));
  process.exit(defaults.value?.defaultModel==='seedrealtime' ? 0 : 1);
}
if (!status.models?.some(row=>row.id===model&&row.available!==false)) throw Error('Candidate model unavailable: '+model);

const startedWall = Date.now(), started = performance.now();
const now = ()=>Math.round(performance.now()-started);
const events=[], cases=[], sessions=[];
let currentCase, audioInput, ready, reservation, ws, paused = false;
let endPlayback = 0, playing = false, revision, lagged = false, peakQueue = 0, shedFrames = 0;
let assetPoll;
let budget = 0, totalQueue = 0, queue = [], controlFailure, closedUnexpectedly = false;
const at = (type,details={})=>{ const event={type,at:now(),...details}; events.push(event); return event; };
const active = ()=>ws?.readyState===WebSocket.OPEN;
const waitFor = async (test,ms) => {
  const deadline=now()+ms;
  do {
    if (test()) return true;
    if (controlFailure || closedUnexpectedly) return false;
    await sleep(25);
  } while (now()<deadline);
  return Boolean(test());
};
const encoder = new OpusScript(24000,1,OpusScript.Application.VOIP);
encoder.setBitrate(24000);
const decode = event => {
  if (!event.codec) return Buffer.from(event.audio,'base64');
  const decoder=createMicDecoder();
  try {
    const pcm=Buffer.concat(event.packets.map(p=>decoder.decode(p)));
    return pcm.subarray(1272,1272+event.samples*2);
  } finally { decoder.close(); }
};
const send = e => {
  if(!active()) return;
  const json=JSON.stringify(e);
  if (!kbps) { ws.send(json); return; }
  const size=Buffer.byteLength(json);
  queue.push({json,size});
  totalQueue+=size;
  peakQueue=Math.max(peakQueue,totalQueue);
};
const drain = setInterval(()=>{
  budget=Math.min(16000,budget+kbps*1.25);
  while(active()&&queue.length&&budget>=queue[0].size) {
    const {json,size}=queue.shift();
    budget-=size;
    totalQueue-=size;
    ws.send(json);
  }
},10);
const mic = setInterval(()=>{
  if (!ready || paused || !active()) return;
  const frame=Buffer.alloc(960);
  if (audioInput) {
    if(audioInput.offset===0)audioInput.answer.onsetAt=at('speech.audio-onset',{name:audioInput.answer.name}).at;
    audioInput.buffer.copy(frame,0,audioInput.offset);
    audioInput.offset+=frame.length;
    if(audioInput.offset>=audioInput.buffer.length) {
      const {answer}=audioInput;
      answer.end=at('speech.end',{name:answer.name}).at;
      audioInput=null;
    }
  }
  const nextPlaying=endPlayback>now();
  if(nextPlaying!==playing) {
    playing=nextPlaying;
    at(playing?'play.start':'play.stop',{turn:currentCase?.name});
    send({type:'playback.state',speaking:playing});
  }
  if (lagged) { shedFrames++; return; }
  send({type:'input.opus',audio:encoder.encode(frame,480).toString('base64')});
},20);
const marks=setInterval(()=>{if (ready&&!paused) send({type:'uplink.mark',at:now()});},1000);
const postCall=(route,body={})=>api(route,{voiceSessionId:reservation?.voiceSessionId,...body});
const heart=setInterval(()=>{
  if(ready && reservation) postCall('heartbeat').then(({status:s})=>at('heartbeat',{status:s})).catch(()=>at('heartbeat',{status:0}));
},12000);

function caseStart(name) {
  currentCase={name,start:now(),last:now(),end:null,rows:[],pcm:[],chunks:[],audioMs:0,clears:[]};
  cases.push(currentCase);
  return currentCase;
}
function receive(message) {
  if(message.type==='reservation') {
    reservation=message;
    sessions.push(message.voiceSessionId);
    at('reservation',{session:message.voiceSessionId,nativeMedia:message.nativeMedia});
  } else if(message.type==='ready') {
    ready=true;
    at('ready');
    send({type:'greeting'});
  } else if(message.type==='error'||message.type==='dial.error') {
    at(message.type,{status:message.status,code:message.code});
    controlFailure=message.type;
  } else if(message.type==='native.runtime') {
    if(message.revision!==++revision) at('revision-gap',{expected:revision,actual:message.revision});
    for(const e of message.effects) {
      const answer=currentCase;
      if(e.op==='audio.append') {
        const size=e.codec ? e.samples*2 : Buffer.byteLength(e.audio,'base64');
        const atMs=now(), durationMs=size/48;
        const playAt=Math.max(endPlayback,atMs);
        endPlayback=playAt+durationMs;
        if(answer) {
          const chunk={at:atMs,playAt,ms:durationMs,id:e.responseId};
          answer.chunks.push(chunk);
          answer.audioMs+=durationMs;
          answer.last=atMs;
          if(suite==='language'||suite==='captions') answer.pcm.push(decode(e));
        }
      } else if(e.op==='audio.clear') {
        at(e.op,{id:e.retiredResponseId,queuedPlaybackMs:Math.max(0,endPlayback-now()),turn:answer?.name});
        answer?.clears.push(now());
        endPlayback=now();
      } else if(e.op==='conversation.row'&&answer) {
        const {id,role,text,complete,listenOnly}=e.row;
        answer.rows.push({at:now(),id,role,text,complete,...(listenOnly?{listenOnly}:{})});
        if(role==='assistant') answer.last=now();
      } else if(e.op==='uplink.lag') {
        if(lagged!==e.behind) at('uplink.lag',{behind:e.behind,ms:e.lagMs});
        lagged=e.behind;
      } else if(e.op==='document.present'&&e.document?.id) {
        postCall('content-shown',{callId:e.document.id}).catch(()=>{});
      } else if(e.op==='playback.hold'||e.op==='playback.release') {
        at(e.op,{complete:e.complete,recognized:e.recognized,turn:answer?.name});
      } else if(e.op==='task.upsert'||e.op==='task.remove') {
        at(e.op,{id:e.id,stage:e.stage,outcome:e.outcome,turn:answer?.name});
      }
    }
  }
}
async function dial(resumed) {
  reservation=null; revision=0; lagged=false; ready=false; paused=false; closedUnexpectedly=false;
  const query=new URLSearchParams({model,dialVersion:'1',nativeRuntimeVersion:'1',nativeMediaVersion:'1',nativeFeatures:'resume,caption'});
  if(candidate==='app-web-parity-20261203') query.set('nativeFeatures',(status.nativeFeatures??[]).filter(x=>['resume','caption'].includes(x)).join(',')||'caption');
  if(resumed) query.set('resumed',JSON.stringify(resumed));
  const socket=new WebSocket(base.replace('http:','ws:')+'/voice/api/dial?'+query,{headers});
  ws=socket;
  at('dial',{resumed:Boolean(resumed)});
  socket.on('message',raw=>{try { receive(JSON.parse(raw.toString())); } catch (error) { controlFailure='relay decode'; at('decode.error',{name:error.name}); }});
  socket.on('error',error=>at('socket.error',{code:error.code}));
  socket.on('close',code=>{
    at('socket.closed',{code,planned:socket.planned===true});
    if (ws===socket) { ready=false; if(!socket.planned) closedUnexpectedly=true; }
  });
  if(!await waitFor(()=>ready,15000)) throw Error('Failed to dial Candidate');
}
async function say(name,{overlap=false,timeout=12000,finish=true}={}) {
  const buffer=await readFile(path.join(material,name+'.pcm'));
  if(!overlap) await waitFor(()=>endPlayback<now()-300,5000);
  const answer=caseStart(name);
  at('speech.start',{name});
  audioInput={buffer,offset:0,answer};
  if(!await waitFor(()=>answer.end!==null,buffer.length/48+2500)) throw Error('Microphone did not finish: '+name);
  if (finish) await heard(answer,timeout);
  return answer;
}
async function heard(answer,ms) {
  await waitFor(()=>answer.chunks.length,ms);
  if(answer.chunks.length) await waitFor(()=>endPlayback<now()-450&&now()-answer.last>600,Math.min(ms,16000));
}
async function frame(name,kind='live',still=false) {
  const jpeg=markJpeg(await readFile(path.join(material,name+'.jpg')),kind);
  const query=new URLSearchParams({call:reservation.voiceSessionId,...(still?{still:'1',attachment:'1'}:{})});
  const result=await api('reference-image?'+query,jpeg);
  at('frame',{name,kind,still,status:result.status});
  return result.status;
}
async function scene(name,ms,label=name) {
  const answer=caseStart(label), until=now()+ms;
  do { await frame(name); await sleep(1050); } while(now()<until && active());
  return answer;
}
async function toggle(enabled) {
  const start=at('switch.request',{enabled}).at;
  const result=await postCall('page/proactive',{on:enabled});
  at('switch.result',{enabled,status:result.status,on:result.value?.on,ms:now()-start});
  return result.value?.on===enabled;
}
function wave(pcm) {
  const header=Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(36+pcm.length,4); header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(1,22);
  header.writeUInt32LE(24000,24); header.writeUInt32LE(48000,28); header.writeUInt16LE(2,32); header.writeUInt16LE(16,34);
  header.write('data',36); header.writeUInt32LE(pcm.length,40);
  return Buffer.concat([header,pcm]);
}
const verifiedAssets=new Set();
const observedAssets=new Set();
async function observeAssets() {
  const result=await postCall('board-assets');
  for(const asset of result.value?.assets??[]) {
    const key=asset.id+'/'+asset.state;
    if(!observedAssets.has(key)) {
      observedAssets.add(key);
      at('asset.state',{id:asset.id,kind:asset.kind,state:asset.state,turn:currentCase?.name});
    }
    if(asset.state!=='ready'||verifiedAssets.has(asset.id)) continue;
    verifiedAssets.add(asset.id);
    let receipt;
    try {
      const {value}=await postCall('board-assets',{address:asset.id});
      const url=value?.address?.url;
      if (url && new URL(url).protocol==='https:') {
        const response=await fetch(url,{headers:{range:'bytes=0-511'},signal:AbortSignal.timeout(7000)});
        const reader=response.body?.getReader();
        const edge=await reader?.read();
        await reader?.cancel();
        const prefix=Buffer.from(edge?.value??[]);
        const mime=(response.headers.get('content-type')??'').split(';')[0];
        receipt={id:asset.id,kind:asset.kind,http:response.status,mime,bytes:prefix.length,
          media:prefix.subarray(4,8).toString()==='ftyp'?'video':prefix[0]===0xff&&prefix[1]===0xd8||prefix[0]===0x89&&prefix.subarray(1,4).toString()==='PNG'||prefix.subarray(8,12).toString()==='WEBP'?'image':mime.startsWith('video/')?'video':mime.startsWith('image/')?'image':null};
      }
    } catch {}
    if (receipt) {
      at('asset.bytes',receipt);
      if (receipt.http<300&&receipt.media===asset.kind) await postCall('board-assets',{seen:[asset.id]});
    }
  }
}
async function waitForAsset(answer,kind,ms) {
  await waitFor(()=>events.some(e=>e.type==='asset.state'&&e.at>=answer.start&&e.kind===kind&&['ready','error','failed'].includes(e.state)),ms);
  if (answer.chunks.length) await heard(answer,8000);
  else await waitFor(()=>answer.chunks.length,8000);
}
const budgetTimer=setTimeout(()=>{ controlFailure='call deadline'; if(active()) ws.terminate(); },220000);
let failure=null;
try {
  const greeting=caseStart('greeting');
  await dial();
  await heard(greeting,12000);
  if(suite==='latency') for(const name of ['q1','q2','q3','q4']) await say(name);
  if(suite==='language') for(const name of ['zh','en','fr']) await say(name);
  if(suite==='smoke') await say('smoke');
  if(suite==='captions') for(const name of ['repeat','repeat2','repeat2']) await say(name);
  if(suite==='tools'||suite==='lookup') {
    await say('clock');
    await say('memory',{timeout:17000});
  }
  if(suite==='tools') {
    let observing=false;
    assetPoll=setInterval(async()=>{
      if(observing||!active()) return;
      observing=true;
      try { await observeAssets(); } catch {} finally { observing=false; }
    },750);
    const image=await say('image',{finish:false});
    await waitForAsset(image,'image',42000);
    if (events.some(e=>e.type==='asset.state'&&e.kind==='image'&&e.state==='ready')) {
      const video=await say('video',{finish:false});
      await waitForAsset(video,'video',68000);
    } else at('video.skipped',{reason:'no-generated-image'});
    await sleep(3000);
  }
  if(suite==='vision') {
    await frame('camera'); await sleep(1100); await frame('camera'); await say('camera');
    await frame('photo','live',true); await sleep(1250); await say('photo');
    await frame('detail-live'); await sleep(1250); await frame('detail','detail'); await say('detail');
  }
  if(suite==='floor-aside'||suite.startsWith('floor-stop')) {
    await say('floor-enroll');
    let lastInterrupt;
    for(let attempt=1,trial=1;attempt<=7&&trial<=5;attempt++) {
      const talking=await say('floor-long',{finish:false});
      const audible=await waitFor(()=>talking.audioMs>=1700&&endPlayback>now()+420,12000);
      if(!audible) { at('invalid.interrupt',{attempt,trial,reason:'no overlap'}); continue; }
      const name=suite==='floor-aside'?'floor-aside'+trial:suite==='floor-stop-quick'?'floor-quick':'floor-stop';
      at('interrupt.target',{attempt,trial:trial++,name,playing:true,queuedMs:Math.round(endPlayback-now()),beforeMs:Math.round(talking.audioMs)});
      const interrupted=lastInterrupt=await say(name,{overlap:true,finish:false});
      const deadline=interrupted.start+(suite.startsWith('floor-stop')?1600:4400);
      while(now()<deadline&&active()) await sleep(40);
      await waitFor(()=>endPlayback<now()-400,17000);
    }
    if(suite.startsWith('floor-stop')&&lastInterrupt?.clears.length)await say('continue',{timeout:14000});
  }
  if(suite==='stop'||suite==='aside') {
    for(const name of suite==='stop'?['stop']:['aside1','aside2','aside3']) {
      const talking=await say('long',{finish:false});
      await waitFor(()=>talking.chunks.length&&endPlayback>now()+400,14000);
      if(suite==='stop') await waitFor(()=>talking.audioMs>=2600&&endPlayback>now()+300,9000);
      at('interrupt.target',{name,playing:endPlayback>now(),queuedMs:Math.max(0,endPlayback-now()),beforeMs:Math.round(talking.audioMs)});
      if (suite==='stop') {
        await say(name,{overlap:true,timeout:5000});
        await say('continue',{timeout:15000});
      } else {
        await say(name,{overlap:true,finish:false});
        await sleep(4500);
        // Give the next independent lesson time to finish. Hangup settles any remaining output.
        await waitFor(()=>endPlayback<now()-400,14000);
      }
    }
  }
  if(suite==='proactive') {
    const code=await say('code',{finish:false});
    await waitFor(()=>code.chunks.length&&endPlayback>now(),10000);
    at('switch.playback-before',{remainingMs:Math.max(0,endPlayback-now())});
    await toggle(true);
    await heard(code,7000);
    await say('check');
    await say('rule');
    for(let i=1;i<=4;i++) await scene('digit'+i,7500);
    await waitFor(()=>endPlayback<now()-450,5000);
    await toggle(false);
    await scene('digit1',6500,'digit1-off');
    await scene('digit4',6500,'digit4-off');
  }
  if(suite==='redial') {
    await say('code');
    const speaking=await say('long',{finish:false});
    await waitFor(()=>speaking.chunks.length&&endPlayback>now(),15000);
    const previousCall=reservation.voiceSessionId;
    const cut=at('link.cut').at;
    ws.planned=true; ws.terminate(); paused=true; queue=[]; totalQueue=0; endPlayback=0; playing=false;
    await sleep(4000);
    const resumed=caseStart('resumed-greeting');
    await dial({previousCall,heldMs:now()-cut,online:true,clean:false,code:1006});
    await heard(resumed,11000);
    const drained=await waitFor(()=>resumed.rows.some(row=>row.role==='assistant'&&row.complete)&&endPlayback<now()-400,55000);
    at('resumed.playback.drained',{drained});
    if(!drained)throw Error('Resumed audio was still playing before code verification');
    await say('check',{timeout:22000});
  }
} catch(error) {
  failure=error.message.replace(/https?:\/\/\S+/gu,'[url]');
}
clearTimeout(budgetTimer);
clearInterval(assetPoll);
if(active()) {
  ws.planned=true;
  await postCall('close').catch(()=>{});
  ws.close();
}
await sleep(150);
clearInterval(drain); clearInterval(mic); clearInterval(marks); clearInterval(heart);
encoder.delete();
const clips=path.join(dir,'audio');
await mkdir(clips,{recursive:true,mode:0o700});
for(const [index,answer] of cases.entries()) {
  if(answer.pcm.length && (suite==='language'&&['zh','en','fr'].includes(answer.name)||suite==='captions'&&answer.name.startsWith('repeat'))) {
    const name=tag+'-'+index+'-'+answer.name+'.wav';
    await writeFile(path.join(clips,name),wave(Buffer.concat(answer.pcm).subarray(0,48000*7)),{mode:0o600});
    answer.clip='audio/'+name;
  }
  delete answer.pcm;
  answer.firstAudioMs=(answer.chunks.find(c=>c.at>=(answer.end??answer.start))?.at??null);
  answer.answers=[...new Map(answer.rows.filter(r=>r.role==='assistant'&&r.complete).map(r=>[r.id,r.text])).values()];
}
const report={tag,model,suite,kbps,buildCommit,startedWall,sessions,peakQueue,shedFrames,failure:failure??controlFailure,events,cases};
await writeFile(path.join(dir,tag+'.json'),JSON.stringify(report,null,2),{mode:0o600});
console.log(JSON.stringify({tag,callCount:sessions.length,cases:cases.map(c=>[c.name,c.firstAudioMs===null?null:c.firstAudioMs-(c.end??c.start),c.answers.length]),failure:report.failure}));
if (report.failure) process.exitCode=1;
