// The App's own wire, without the App: a Candidate call that dials, talks and listens the way the iOS App
// does (native runtime, docs/terminal-media.md), so the App media contract can be compared Opus against
// PCM on a narrow uplink before a phone is involved. Explicit paid Candidate run on V (it calls the real
// voice model); never part of npm test. Synthetic input: this is not a real-phone acceptance.
//
// The uplink is a link of `kbps` whose excess waits in a queue the client cannot see, as a phone's own TCP
// buffer does. Marks and stats ride the same queue as the microphone, as on the App. The microphone is
// synthetic speech: the same few short questions in turn, one after each answer, for `rounds`.
//
//   VOICE_TEST_ALLOW_PAID=1 VOICE_TEST_ENTRY_FILE=<entry-link.private> VOICE_TEST_AUDIO_DIR=<dir with q1..q4.pcm, 24 kHz>
//   VOICE_TEST_OUT=<result.json> [VOICE_TEST_BASE=http://127.0.0.1:<port>] node app-media-eval.mjs <model> <opus|pcm> <kbps|0> <rounds>
//   VOICE_TEST_COOKIE=<cookie> instead of the entry file for a local fixture (ios/scripts/fixture-server.mjs).
// A Candidate call is written down in the shared minute ledger and cut at its cap (call-budget.mjs, docs/call-budget.md):
//   VOICE_CALL_SESSION=<session name> [VOICE_CALL_PURPOSE=…] [VOICE_CALL_MAX_SECONDS=90]
import {readFile, writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import http from 'node:http';
import WebSocket from 'ws';
import OpusScript from 'opusscript';
import {createMicDecoder} from '../../lab/realtime-direct-tools/opus-downlink.mjs';
import {shapeAppUplink} from './app-camera-network.mjs';
import * as cameraPhoto from '../../lab/gpt-live-h5/camera-photo.mjs';
import {markJpeg} from '../../lab/gpt-live-h5/frame-mark.mjs';
import {reserveCall} from './call-budget.mjs';

const {VOICE_TEST_ENTRY_FILE: entryFile, VOICE_TEST_AUDIO_DIR: dir, VOICE_TEST_OUT: out} = process.env;
if (process.env.VOICE_TEST_ALLOW_PAID !== '1' || !(entryFile || process.env.VOICE_TEST_COOKIE) || !dir || !out) throw Error('Explicit paid Candidate entry file, audio directory and output path required');
const [model = 'seedrealtime', media = 'opus', kbpsText = '0', roundsText = '4'] = process.argv.slice(2);
if (!['opus', 'pcm'].includes(media)) throw Error('media: opus | pcm');
const kbps = Number(kbpsText), rounds = Number(roundsText);
// VOICE_TEST_QUIET_MS: how long V is quiet before the next question (a tool's result can follow a short first line).
const quietMs = Number(process.env.VOICE_TEST_QUIET_MS ?? 1200);
// VOICE_TEST_NOISE: background under the caller from VOICE_TEST_NOISE_FROM_MS on, as in a taxi (12-11 call 16450357).
// blip: a faint 70 ms voiced burst every 420 ms (VOICE_TEST_NOISE_GAIN is its amplitude, default 500);
// a path: a made-up 24 kHz PCM16 mono recording (never a call's audio) looped at VOICE_TEST_NOISE_GAIN (default 0.25),
// with a low rumble under it.
const noiseKind = process.env.VOICE_TEST_NOISE ?? '', noiseFrom = Number(process.env.VOICE_TEST_NOISE_FROM_MS ?? 0);
const noiseFile = noiseKind && noiseKind !== 'blip' ? await readFile(noiseKind) : null;
const noiseGain = Number(process.env.VOICE_TEST_NOISE_GAIN ?? (noiseKind === 'blip' ? 500 : 0.25));
const blipBurst = (() => { const n = 24 * 70, b = new Int16Array(n); for (let i = 0; i < n; i++) { const t = i / 24000; let x = 0; for (let h = 1; h <= 6; h++) x += Math.sin(2 * Math.PI * 180 * h * t) / h; b[i] = Math.round(x * Math.sin(Math.PI * i / n) * noiseGain); } return b; })();
let noiseAt = 0, rumble = 0, noiseSeed = 7;
const noiseRand = () => { noiseSeed = (noiseSeed * 1103515245 + 12345) & 0x7fffffff; return noiseSeed / 0x7fffffff * 2 - 1; };
function addNoise(frame) { // 480 samples at 24 kHz
  for (let i = 0; i < 480; i++, noiseAt++) {
    let x = 0;
    if (noiseKind === 'blip') { const k = noiseAt % (420 * 24); if (k < blipBurst.length) x = blipBurst[k]; }
    else if (noiseFile) { x = noiseFile.readInt16LE((noiseAt % (noiseFile.length >> 1)) * 2) * noiseGain; rumble = rumble * 0.995 + noiseRand() * 60; x += rumble; }
    frame.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(frame.readInt16LE(i * 2) + x))), i * 2);
  }
}
const cameraDir = process.env.VOICE_TEST_CAMERA_DIR;
const itinerary = process.env.VOICE_TEST_ITINERARY ? JSON.parse(await readFile(process.env.VOICE_TEST_ITINERARY)) : null;
if(itinerary&&(!cameraDir||!Array.isArray(itinerary.actions)||!Number.isFinite(itinerary.durationMs)||itinerary.durationMs<180000||itinerary.durationMs>300000))throw Error('An itinerary requires camera material and a 3–5 minute duration');
const cameraMode = process.env.VOICE_TEST_CAMERA_MODE ?? 'previous';
const cameraDiagnostic = process.env.VOICE_TEST_CAMERA_DIAGNOSTIC === '1';
const cameraReadability=process.env.VOICE_TEST_CAMERA_READABILITY==='1';
const gestureHold = cameraDiagnostic ? Number(process.env.VOICE_TEST_GESTURE_HOLD_MS ?? 2000) : 2000;
if (!Number.isSafeInteger(gestureHold)||gestureHold<1000||gestureHold>8000) throw Error('Invalid gesture hold');
if (cameraDir && !['main','previous','paced'].includes(cameraMode)) throw Error('Unexpected camera policy');
const cameraData = cameraDir ? JSON.parse(await readFile(`${cameraDir}/fixtures.json`)) : null;
if(cameraReadability&&!cameraData?.cards?.length)throw Error('Readability requires camera cards');
const buildCommit = entryFile && await readFile(join(dirname(entryFile),'release.json'),'utf8')
  .then(raw=>JSON.parse(raw).sourceCommit).catch(()=>undefined);
if (cameraData) for (const frame of Object.values(cameraData.frames)) for (const [key,value] of Object.entries(frame)) {
  if (key !== 'signature') frame[key] = await readFile(`${cameraDir}/${value}`);
}
// VOICE_TEST_QUESTIONS: how many questions (q1..qN.pcm) the directory holds, asked in order (default 4).
const questionCount = Number(process.env.VOICE_TEST_QUESTIONS ?? 4);
if (!Number.isSafeInteger(questionCount) || questionCount < 1 || questionCount > 40) throw Error('VOICE_TEST_QUESTIONS: 1..40');
const questions = !cameraData ? await Promise.all(Array.from({length: questionCount}, (_, i) => i + 1).map(async i => ({name: 'q' + i, pcm: await readFile(`${dir}/q${i}.pcm`)}))) : [];

// Where to connect, and as which host: the Candidate's own origin, reached on V itself.
let base, host, cookie, origin;
if (entryFile) {
  const link = new URL((await readFile(entryFile, 'utf8')).trim());
  host = link.host; origin = link.origin; base = process.env.VOICE_TEST_BASE ?? link.origin;
  // /api/access is rate limited: exchange the link once, keep the cookie for the next calls of a run.
  const saved = process.env.VOICE_TEST_COOKIE_FILE;
  cookie = saved ? await readFile(saved, 'utf8').then(v => v.trim()).catch(() => '') : '';
  if (!cookie) {
    const access = new URLSearchParams(link.hash.slice(1)).get('access');
    const response = await request('POST', '/voice/api/access?entry=tianyi', {host, origin: link.origin, 'content-type': 'application/json'}, JSON.stringify({access}));
    if (response.status !== 200) throw Error('access ' + response.status);
    cookie = (response.headers['set-cookie'] ?? []).map(c => c.split(';')[0]).join('; ');
    if (saved) await writeFile(saved, cookie, {mode: 0o600});
  }
} else { base = process.env.VOICE_TEST_BASE; host = new URL(base).host; origin = new URL(base).origin; cookie = process.env.VOICE_TEST_COOKIE; }
const headers = {host, cookie};
// node:http, not fetch: fetch drops a Host header, and the Candidate answers only for its own origin.
function request(method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, base), {method, headers}, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString()}));
    });
    req.on('error', reject); req.end(body);
  });
}
const status = JSON.parse((await request('GET', '/voice/api/status', headers)).body);
if (status.nativeDialVersion !== 1) throw Error('Candidate has no one-connection dial');
const declare = media === 'opus' && status.nativeMediaVersion === 1;
// VOICE_TEST_DRY=1: check the entry and the service's media contract, place no call.
if (process.env.VOICE_TEST_DRY === '1') { console.log(JSON.stringify({ready: status.ready, nativeMediaVersion: status.nativeMediaVersion, models: status.models?.map(m => m.id + (m.available === false ? '(off)' : ''))})); process.exit(0); }
if (status.ready !== true || !status.models?.some(m=>m.id===model&&m.available!==false)) throw Error('Candidate or model is unavailable before dialing');
const shaped = cameraData && await shapeAppUplink(base,kbps);
if (shaped) base=shaped.base;
const cameraAgent = cameraData && new http.Agent({keepAlive:true,maxSockets:2});

const startedWall = Date.now(), t0 = performance.now(), now = () => Math.round(performance.now() - t0);
const log = [], turns = [];
const audioStarts = new Set();
const gestureAudio = [];
let recordGestures = false;
const query = new URLSearchParams({model, dialVersion: '1', nativeRuntimeVersion: '1', ...(declare ? {nativeMediaVersion: '1'} : {})});
const features=(status.nativeFeatures??[]).filter(value=>['resume','caption'].includes(value));
if(cameraData&&features.length)query.set('nativeFeatures',features.join(','));
// The dial must come from the Candidate's own origin, as the App's and the page's do.
// The shared minute ledger (not for a local fixture, which calls no model); the call ends at its cap.
const callBudget = entryFile ? reserveCall({model, entryFile, script: 'app-media-eval', onLimit: () => ws.close()}) : null;
const ws = new WebSocket(`${base.replace(/^http/u, 'ws')}/voice/api/dial?${query}`, {headers: {...headers, origin}});

// The phone's uplink: everything queued, drained at `kbps`.
const link = {queue: [], bytes: 0, peak: 0, sent: 0};
const enqueue = (data, binary) => {
  const size = binary ? data.length : Buffer.byteLength(data);
  if(shaped) {if(ws.readyState===WebSocket.OPEN){ws.send(data,{binary});link.sent += size;}return;}
  link.queue.push({data, binary, size}); link.bytes += size; link.peak = Math.max(link.peak, link.bytes);
};
let budget = 0;
const drain = setInterval(() => {
  budget = kbps > 0 ? Math.min(budget + kbps * 1000 / 8 / 100, 64000) : Infinity;
  while (link.queue.length && budget >= link.queue[0].size && ws.readyState === WebSocket.OPEN) {
    const item = link.queue.shift(); budget -= item.size; link.bytes -= item.size; link.sent += item.size;
    ws.send(item.data, {binary: item.binary});
  }
}, 10);
const send = value => enqueue(JSON.stringify(value), false);

let reservation, nativeMedia = null, behind = false, shed = 0, ready = false, revision = 0;
const encoder = new OpusScript(24000, 1, OpusScript.Application.VOIP); encoder.setBitrate(24000);
const decoder = createDecoder();
// Playback: a clock that plays what arrived at real time, as the App's player does.
const play = {until: 0, outputBytes: 0, speaking: false, firstAfter: null};
const onAudio = pcmBytes => {
  const start = Math.max(now(), play.until); play.until = start + pcmBytes / 48; play.outputBytes += pcmBytes;
  if (turns.length) turn().audioMs = (turn().audioMs ?? 0) + Math.round(pcmBytes / 48);
  if (play.firstAfter === null) play.firstAfter = now();
};
const clear = () => { play.until = now(); };

ws.on('message', raw => {
  const v = JSON.parse(raw.toString());
  if (v.type === 'reservation') { reservation = v; nativeMedia = v.nativeMedia ?? null; log.push({at: now(), type: 'reservation', nativeMedia}); return; }
  if (v.type === 'ready') { ready = true; log.push({at: now(), type: 'ready'}); send({type: 'greeting'}); return; }
  if (v.type === 'dial.error' || v.type === 'error') { log.push({at: now(), ...v}); return; }
  if (v.type !== 'native.runtime') return;
  if (v.revision !== ++revision) throw Error('runtime revision');
  for (const e of v.effects) {
    if (e.op === 'audio.append') {
      if(cameraData&&e.responseId&&!audioStarts.has(e.responseId)){
        audioStarts.add(e.responseId);log.push({type:'audio.first',at:now(),playAt:Math.max(now(),play.until),id:e.responseId});
      }
      const raw = e.codec ? decoder(e.packets, e.samples, recordGestures) : Buffer.from(e.audio, 'base64');
      if(recordGestures)gestureAudio.push({at:Math.max(now(),play.until),pcm:raw});
      onAudio(typeof raw==='number'?raw:raw.length);
    }
    if (e.op === 'audio.clear') { clear(); if(itinerary)log.push({type:e.op,at:now(),responseId:e.responseId}); }
    if(itinerary&&['task.upsert','task.remove','document.present'].includes(e.op))
      log.push({type:e.op,at:now(),id:e.id??e.document?.id,activity:e.activity,stage:e.stage,outcome:e.outcome,
        // A made picture's address, for looking at what was made from synthetic material.
        media:[...JSON.stringify(e.document??{}).matchAll(/https:\/\/[^\s"')\\]+\.(?:jpg|jpeg|png|webp|mp4)/giu)].map(m=>m[0]).slice(0,4)});
    if (e.op === 'uplink.lag') { behind = e.behind; log.push({at: now(), type: 'uplink.lag', behind: e.behind, lagMs: e.lagMs}); }
    // What the App shows as the caller's words (the live caption and every caller row): all of it is the synthetic
    // caller's, so anything else there was put in their mouth.
    if (cameraData && e.op === 'conversation.caption' && e.text) log.push({type:'caption',at:now(),text:e.text});
    if (cameraData && e.op === 'conversation.row' && e.row.role === 'user') log.push({type:'user-row',at:now(),id:e.row.id,complete:Boolean(e.row.complete),text:e.row.text});
    if (e.op === 'conversation.row' && e.row.role === 'user' && e.row.complete) turn()?.userFinal.push({at: now(), text: e.row.text});
    if (e.op === 'conversation.row' && e.row.role === 'assistant' && e.row.complete) {
      if (turn()) turn().answer = e.row.text.slice(0, 80);
      if (cameraData) log.push({type:'answer',at:now(),text:e.row.text,id:e.row.id});
    }
  }
});
const closed = new Promise(resolve => ws.on('close', (code) => { log.push({at: now(), type: 'closed', code}); resolve(); }));
// The App's HTTP heartbeat, every 10 s. The service ends a call that has had no /api request for 45 s
// (logged as heartbeat-timeout), whatever its socket is doing: without this, a run past 45 s is cut 45–60 s in.
const heartbeat = setInterval(() => {
  if (!reservation) return;
  request('POST', '/voice/api/heartbeat', {...headers, origin, 'content-type': 'application/json'}, JSON.stringify({voiceSessionId: reservation.voiceSessionId}))
    .then(response => { if (response.status !== 200) log.push({at: now(), type: 'heartbeat', status: response.status}); })
    .catch(error => log.push({at: now(), type: 'heartbeat', error: error.message}));
}, 10000);

function createDecoder() {
  const mic = createMicDecoder();
  // A self-contained chunk: decode each packet, drop the primer and lookahead (636 samples).
  return (packets, samples, record) => {
    const pcm=packets.map(p=>mic.decode(p));
    return record?Buffer.concat(pcm).subarray(1272,1272+samples*2):samples*2;
  };
}
const turn = () => turns.at(-1);

// The microphone: a 20 ms frame every 20 ms, speech from the current question or silence.
let speech = null, offset = 0, frames = 0, opusPackets = 0;
const mic = setInterval(() => {
  if (!ready) return;
  const frame = Buffer.alloc(960);
  if (speech) { speech.copy(frame, 0, offset, Math.min(offset + 960, speech.length)); offset += 960; if (offset >= speech.length) { speech = null; turn().endedAt = now(); } }
  if (noiseKind && now() >= noiseFrom) addNoise(frame);
  // Speaking state follows the player, as the App reports it.
  const speaking = play.until > now();
  if (speaking !== play.speaking) { play.speaking = speaking; send({type: 'playback.state', speaking}); }
  frames++;
  if (behind) { shed++; return; }
  if (nativeMedia?.input === 'opus24-v1') { send({type: 'input.opus', audio: encoder.encode(frame, 480).toString('base64')}); opusPackets++; }
  else enqueue(frame, true);
}, 20);
const marks = setInterval(() => {
  if (!ready || !nativeMedia) return;
  send({type: 'uplink.mark', at: now()});
}, 1000);

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (predicate, ms) => { const end = now() + ms; while (now() < end) { if (predicate()) return true; await wait(50); } return false; };
await until(() => ready || log.some(e=>e.type==='dial.error'||e.type==='error'), 20000);
async function cameraRun() {
  const event = (type,value={})=>log.push({type,at:now(),...value});
  const toggle = on => request('POST','/voice/api/page/proactive',{...headers,origin,'content-type':'application/json'},
    JSON.stringify({voiceSessionId:reservation.voiceSessionId,on})).then(r=>r.status===200&&JSON.parse(r.body).on===on);
  let proactive=false;
  const voice = async name=>{const pcm=await readFile(`${dir}/${name}.pcm`).catch(error=>error.code==='ENOENT'?readFile(`${cameraDir}/${name}.pcm`):Promise.reject(error));
    play.firstAfter=null;
    turns.push({name,startedAt:now(),endedAt:null,userFinal:[],firstAudioAt:null});
    speech=pcm;offset=0;};
  const planner = cameraMode==='paced'?cameraPhoto.createPacedFramePlanner():cameraMode==='previous'?cameraPhoto.createFramePlanner():null, uploads=[];
  let frameTask, running=true, scene='empty', phase=itinerary?'integration':cameraReadability?'P2':cameraDiagnostic?'P1':'P0', interval=1050;
  let byteTotal=0, offeredFrames=0;
  const camera = async ()=>{
    if(!running||ws.readyState!==WebSocket.OPEN)return;
    const name=phase==='P0'?'motion-'+String(Math.floor((now()-stressStart)/250)%32).padStart(2,'0'):scene;
    const image=cameraData.frames[name];
    const capture=Date.now(), at=now();
    const kind=planner?.next(image.signature,{proactive})??'live';
    if(kind==='skip'){frameTask=setTimeout(camera,planner.done({kind,proactive}));return;}
    // A planner that sizes live frames to the uplink (camera-photo.mjs liveFrameSize): the fixture encoded at the largest
    // edge and quality that fits, else the smallest of them, as encodeFrame picks on the phone (fixtures e<edge>-q<quality>).
    const fitted=size=>{let smallest=null;for(const edge of size.edges)for(const quality of size.qualities){const file=image[`e${edge}-q${Math.round(quality*100)}`];if(!file)continue;if(file.length<=size.maxBytes)return file;if(!smallest||file.length<smallest.length)smallest=file;}return smallest;};
    const file = cameraReadability&&kind==='detail'&&planner?.detailSize.edge===960&&image.mid ? image.mid : kind==='live'&&cameraMode==='paced'?image['live-'+planner.liveSize.maxBytes]:kind==='live'&&planner?.liveSize?.edges?fitted(planner.liveSize)??image.live:image[kind];
    const body=markJpeg(file??image.live,kind,cameraMode==='paced'?{capturedAt:capture}:undefined);
    offeredFrames++;byteTotal+=body.length;
    const result=await new Promise(resolve=>{
      const request=http.request(new URL('/voice/api/reference-image?call='+reservation.voiceSessionId,base),
        {method:'POST',agent:cameraAgent,headers:{...headers,origin,'content-type':'image/jpeg','content-length':body.length}},res=>{
          res.resume();res.on('end',()=>resolve(res.statusCode));});
      request.setTimeout(20000,()=>request.destroy());request.on('error',()=>resolve(0));request.end(body);
    });
    const tookMs=now()-at;
    uploads.push({at,capture,tookMs,name,bytes:body.length,kind,result,phase});
    const args={kind,tookMs,accepted:result===200,bytes:body.length,proactive};
    interval=planner?.done(args)??cameraPhoto.nextLiveFrameDelay(args);
    if(running)frameTask=setTimeout(camera,interval);
  };
  const stressStart=now();
  event('stress.start');
  shaped.reset();
  if(itinerary){
    for(const step of itinerary.actions){
      await until(()=>now()-stressStart>=step.atMs||ws.readyState!==WebSocket.OPEN,Math.max(1,step.atMs-(now()-stressStart)+100));
      if(ws.readyState!==WebSocket.OPEN)break;
      event('itinerary.step',step);
      if(step.camera==='on'){running=true;void camera();}
      // The caller stops sharing (a model that hands its call to a seeing voice only while the camera is on).
      if(step.camera==='off'){running=false;clearTimeout(frameTask);}
      if(step.proactive!==undefined){proactive=await toggle(step.proactive)?step.proactive:proactive;event('proactive',{on:proactive});}
      if(step.scene){if(!cameraData.frames[step.scene])throw Error('Unknown synthetic scene');scene=step.scene;}
      if(step.voice){if(speech)throw Error('Overlapping synthetic speech');await voice(step.voice);}
    }
    await until(()=>now()-stressStart>=itinerary.durationMs||ws.readyState!==WebSocket.OPEN,itinerary.durationMs);
    running=false;clearTimeout(frameTask);
    event('stress.end');
    for(const [i,t] of turns.entries()){
      const limit=turns[i+1]?.startedAt??Infinity;
      t.firstAudioAt=log.find(e=>e.type==='audio.first'&&e.at>t.endedAt&&e.at<limit)?.at??null;
    }
    return {mode:cameraMode,uploads,offeredFrames,byteTotal,stressWire:shaped.metrics(),stressMic:{frames,opusPackets,shed},proactive:log.some(e=>e.type==='proactive'&&e.on),reservation:reservation.voiceSessionId};
  }
  void camera();
  if(cameraReadability){
    for(const card of cameraData.cards){
      scene='empty';await wait(3500);
      scene=card.name;event('card.shown',{card:card.name});
      await wait(5500);
      const after=now();
      await voice('ask24');
      await until(()=>speech===null,12000);
      await until(()=>log.some(e=>e.type==='answer'&&e.at>after)&&play.until<now()-1200,16000);
      const answers=log.filter(e=>e.type==='answer'&&e.at>after).map(e=>e.text);
      event('card.result',{card:card.name,answers,code:card.code,phrase:card.phrase});
    }
    running=false;clearTimeout(frameTask);
    return {mode:cameraMode,readability:true,uploads,offeredFrames,byteTotal,stressWire:shaped.metrics(),stressMic:{frames,opusPackets,shed},reservation:reservation.voiceSessionId};
  }
  await until(()=>uploads.some(frame=>frame.result===200),10000);
  proactive=await toggle(true);
  event('proactive',{on:proactive});
  const deadline=stressStart+(cameraDiagnostic?0:180000);
  for(let next=stressStart+4000; now()<deadline&&ws.readyState===WebSocket.OPEN;) {
    if(now()>=next){await voice('camera-conversation');next+=16000;}
    await wait(50);
  }
  event('stress.end');
  const stressWire=shaped.metrics();
  const stressMic={frames,opusPackets,shed};
  phase='P1';
  if(proactive&&ws.readyState===WebSocket.OPEN) {
    const previous=turn();
    const settled=await until(()=>speech===null&&play.until<now()-1400&&(!previous||previous.answer),24000);
    event('stress.settled',{settled});
    await voice('camera-rule');
    const instruction=turn();
    await until(()=>speech===null&&instruction.userFinal.length>0,18000);
    const accepted=instruction.userFinal.length>0;
    const acknowledged=accepted&&await until(()=>Boolean(instruction.answer)&&log.some(e=>e.type==='audio.first'&&e.at>instruction.endedAt)&&play.until<now()-700,15000);
    event('rule.complete',{accepted,acknowledged});await wait(1000);
    recordGestures=true;
    for (const hand of [1,2,3,4,5]) {
      scene='hand-'+hand;event('gesture',{hand});
      await wait(gestureHold);
    }
    event('gesture.hold',{hand:5});await wait(4000);
    scene='empty';await wait(2500);
    {
      const disabled=await toggle(false);
      event('proactive.off',{disabled});
      if(disabled)proactive=false;
      for(const hand of [2,4,1]){
        scene='hand-'+hand;event('gesture.off',{hand});await wait(gestureHold);
      }
      await wait(2000);
    }
    recordGestures=false;
  }
  running=false;clearTimeout(frameTask);
  return {mode:cameraMode,diagnostic:cameraDiagnostic,gestureHold,proactive:log.some(e=>e.type==='proactive'&&e.on),uploads,offeredFrames,byteTotal,stressWire,stressMic,reservation:reservation.voiceSessionId};
}
// The greeting plays out before the first question.
if(ready){await until(() => play.firstAfter !== null, 10000); await until(() => play.until < now() - 800, 30000);}
const camera = ready && cameraData ? await cameraRun() : null;
for (let i = 0; ready && !cameraData && i < rounds && ws.readyState === WebSocket.OPEN; i++) {
  const q = questions[i % questions.length];
  turns.push({name: q.name, startedAt: now(), endedAt: null, userFinal: [], firstAudioAt: null});
  play.firstAfter = null; speech = q.pcm; offset = 0;
  await until(() => turn().endedAt !== null, 20000);
  // The answer: its first audio after the question ended, then until it has played out.
  await until(() => play.firstAfter !== null && play.firstAfter > turn().endedAt, 25000);
  turn().firstAudioAt = play.firstAfter;
  await until(() => play.until < now() - quietMs, 40000);
}
clearInterval(mic); clearInterval(marks); clearInterval(heartbeat);
ws.close(); await Promise.race([closed, wait(3000)]); clearInterval(drain);
cameraAgent?.destroy();shaped?.close();
const result = {model, buildCommit, media, declared: declare, nativeMedia, kbps, rounds, startedWall, ...(noiseKind ? {noise: {kind: noiseFile ? 'file' : noiseKind, gain: noiseGain, fromMs: noiseFrom}} : {}),...(cameraData?{camera}:{}),
  turns: turns.map(t => ({name: t.name, heard: t.userFinal.map(u => u.text).join(' / '), endToUserFinalMs: t.userFinal[0] ? t.userFinal[0].at - t.endedAt : null,
    endToFirstAudioMs: t.firstAudioAt && t.endedAt ? t.firstAudioAt - t.endedAt : null, audioMs: t.audioMs ?? 0, scraps: t.userFinal.length, answer: t.answer})),
  uplink: {sentBytes: link.sent, peakQueuedBytes: link.peak, frames, opusPackets, shedFrames: shed}, log};
if(gestureAudio.length){
  const start=log.find(e=>e.type==='gesture').at;
  const length=Math.max(...gestureAudio.map(chunk=>Math.round(chunk.at-start)*48+chunk.pcm.length));
  const wav=Buffer.alloc(44+length);
  wav.write('RIFF');wav.writeUInt32LE(length+36,4);wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(24000,24);wav.writeUInt32LE(48000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
  wav.write('data',36);wav.writeUInt32LE(length,40);
  for(const chunk of gestureAudio)chunk.pcm.copy(wav,44+Math.round(chunk.at-start)*48);
  camera.gestureClip=out.replace(/\.json$/u,'')+'-gestures.wav';
  await writeFile(camera.gestureClip,wav,{mode:0o600});
}
callBudget?.finish(ready ? 'done' : 'not-ready', {voiceSessionId: reservation?.voiceSessionId});
await writeFile(out, JSON.stringify(result, null, 2),{mode:0o600});
console.log(JSON.stringify({model, media, kbps, firstAudio: result.turns.map(t => t.endToFirstAudioMs), peakQueuedBytes: camera?.stressWire.maxQueuedBytes??link.peak,
  shedFrames: shed,...(cameraData?{camera:camera&&{actualUploadCount:camera.uploads.length,proactive:camera.proactive,relayMaxMs:camera.stressWire.maxRelayQueueMs}}:{heard:result.turns.map(t=>t.heard)})}));
process.exit(ready&&(!cameraData||cameraDiagnostic&&camera?.proactive||cameraReadability&&camera?.uploads?.some(frame=>frame.result===200)||
  log.some(e=>e.type==='stress.end'&&e.at-log.find(e=>e.type==='stress.start').at>=180000))?0:1);
