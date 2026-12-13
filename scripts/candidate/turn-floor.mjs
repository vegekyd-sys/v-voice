// Offline A/B of the actual session and Ultra adapter, including the playback
// receipt and ASR boundaries. There is no socket, provider or user recording.
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {readFile, writeFile} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setImmediate as flush} from 'node:timers/promises';

if (!process.argv[2]) throw Error('Usage: node scripts/candidate/turn-floor.mjs BASE_CHECKOUT [--wav OUTPUT.wav]');
const load = dir => import(pathToFileURL(resolve(dir,'lab/realtime-direct-tools/session.mjs')));
const versions = await Promise.all([load(process.argv[2]), load(resolve(import.meta.dirname, '../..'))]);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function scenario({createDirectVoiceService}, app, {drain = false, text}) {
  mock.timers.enable({apis:['Date','setTimeout'],now:1000000});
  const audit = [], output = [], client = new EventEmitter();
  const gateway = {async request(name) { assert.equal(name,'tools.catalog'); return {groups:[]}; }};
  class Server { handleUpgrade(req, socket, head, done) { done(socket); } close() {} }
  class Socket { constructor() { assert.fail('unexpected connection'); } }
  let asr, round = 0;
  const service = createDirectVoiceService({
    gateway, wsModule:{WebSocketServer:Server,WebSocket:Socket}, audit:e=>audit.push({...e, at:Date.now()}),
    floorJudge:async()=>assert.fail('Ultra owns this decision'),
    ultra:{asrKey:'fixture',speculateMs:0,
      createAsr(options){asr=options;return {connect:async()=>{},close(){},append(){}};},
      async *chat(){
        if (++round===1) yield {type:'text',text:'这是第一句话。'};
        else {await pause(500);yield {type:'text',text:'我听着。'};}
      },
      async speak(text,{onPcm}){
        if(round===1) for(let i=0;i<2;i++)onPcm(Buffer.alloc(48*1200,1));
        else {await pause(400);onPcm(Buffer.alloc(48*100,2));}
      },
    },
  });
  try {
    const r = await service.reserve({model:'ultra',sessionKey:'agent:v:explicit:fixture',surface:'phone',nativeRuntimeVersion:app?1:undefined});
    client.readyState=1;
    client.send = data => output.push(JSON.parse(data));
    client.close = () => {client.readyState=3;client.emit('close');};
    service.upgrade({},client,Buffer.alloc(0),r.voiceSessionId,r.relayTicket);
    const send = message => client.emit('message',Buffer.from(JSON.stringify(message)),false);
    const say = (text,definite=false) => asr.onResult({body:{result:{utterances:[{text,definite,start_time:0,end_time:400}]}}});
    const step = async ms => {for(let n=0;n<ms;n+=100){mock.timers.tick(100);await flush();}};
    await flush();
    assert(output.some(e=>e.type==='ready'),'session not ready');
    send({type:'text',text:'讲一段。'});
    await flush();
    assert(audit.some(e=>e.type==='audio'),'first speech missing');
    send({type:'playback.state',speaking:true});
    const pcm = Buffer.alloc(960);
    for(let i=0;i<480;i++)pcm.writeInt16LE(Math.round(9000*Math.sin(2*Math.PI*200*i/24000)),2*i);
    for(let i=0;i<20;i++)client.emit('message',pcm,true);
    say(text.slice(0,1));
    if(drain){
      await step(2600);
      send({type:'playback.state',speaking:false});
    }
    say(text.slice(0,3));
    const start = Date.now();
    say(text,true);
    await flush();
    await step(4500);
    const response = audit.filter(e=>e.type==='audio'&&e.bytes===48*100);
    assert(response.length<=1);
    if (response.length) assert.equal(round,2);
    const effects = output.flatMap(e=>e.type==='native.runtime'?e.effects:[e]);
    const audio = effects.filter(e=>(e.op??e.type)===(app?'audio.append':'audio'));
    assert(audio.length>0);
    const answers = audio.filter(e=>e.responseId!==audio[0].responseId);
    assert.equal(answers.length,response.length);
    if (answers.length) assert(Buffer.from(answers[0].audio,'base64').equals(Buffer.alloc(48*100,2)));
    return {ms:response.length ? response[0].at-start : null, rounds:round-1, verdict:audit.find(e=>e.type==='floor.judged')?.outcome};
  } finally {
    await service.dispose();
    mock.timers.reset();
  }
}

let measured;
const answers = {ms:900, rounds:1, verdict:'cut'};
const ignored = {ms:null, rounds:1, verdict:'dropped'};
for (const app of [false,true]) for (const plan of [
  {text:'我想问一个问题', baseline:answers},
  {text:'我想问一个问题', drain:true, baseline:{ms:4000, rounds:1, verdict:'fallback'}},
  {text:'我还没讲完', baseline:ignored},
  {text:'你继续说', baseline:ignored, expected:{ms:null, rounds:0, verdict:'dropped'}},
]) {
  const before = await scenario(versions[0],app,plan);
  const after = await scenario(versions[1],app,plan);
  console.log({synthetic:true,app,text:plan.text,drain:!!plan.drain,before,after});
  assert.deepEqual(before,plan.baseline);
  assert.deepEqual(after,plan.expected??answers);
  if (!app && plan.drain) measured = [before.ms, after.ms];
}

// Optional listening aid. The end of each chime marks the ASR final. Only
// the measured service delay changes. The sample is a stock Voice cue,
// neither a caller recording nor audio made by the tested model.
if (process.argv[3] === '--wav') {
  const clip = await readFile(new URL('../../lab/realtime-direct-tools/assets/tool-start-web.pcm', import.meta.url));
  const silence = ms => Buffer.alloc(48 * ms);
  const cue = silence(120), n = cue.length / 2;
  for (let i = 0; i < n; i++) {
    const envelope = Math.sin(Math.PI * i / (n - 1)) ** 2;
    cue.writeInt16LE(Math.round(5100 * envelope * Math.sin(2 * Math.PI * 660 * i / 24000)), i * 2);
  }
  const pcm = Buffer.concat([silence(150), ...measured.flatMap(delay => [cue, silence(delay), clip, silence(850)])]);
  const head = Buffer.alloc(44);
  head.write('RIFF'); head.writeUInt32LE(pcm.length + 36, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(24000, 24); head.writeUInt32LE(48000, 28); head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
  await writeFile(process.argv[4], Buffer.concat([head, pcm]), {flag:'wx'});
}
