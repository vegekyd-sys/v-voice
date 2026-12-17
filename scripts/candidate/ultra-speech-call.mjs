// Run only with explicit authorization for paid synthetic ASR, Ultra and TTS calls.
// node scripts/candidate/ultra-speech-call.mjs <voice package> <fixture dir> <2|ws|http> <stem> [...stems]
// Inputs: mono 16 kHz PCM16LE. Suffix a stem with ! to speak over that answer on the next turn.
// No production URL, gateway client, user history, tools or account identity. No local mic/speakers.
// Emits one JSON line per synthetic turn. --save writes private 24 kHz PCM for listening.
// --greeting includes the phone's actual greeting and waits for it to play out.
// --require-seed3 rejects an otherwise successful call if any turn used fallback.
import {readFileSync, writeFileSync, mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as pause} from 'node:timers/promises';

const [,,dir, fixtures, transport, ...args] = process.argv;
const strict = args.includes('--require-seed3');
const ids = args.filter(arg => !['--save','--greeting','--require-seed3'].includes(arg));
if (strict && transport === '2') throw Error('Require ws or http to verify Seed 3');
if (!dir || !fixtures || !['2','ws','http'].includes(transport) || !ids.length ||
    !ids.every(id => /^[a-zA-Z0-9_-]+!?$/u.test(id))) throw Error('Expected a voice directory, PCM directory, transport and synthetic fixture names');
const load = file => import(pathToFileURL(resolve(dir,file)));
const wsModule = await load('node_modules/ws/wrapper.mjs');
const {createDirectVoiceService} = await load('lab/realtime-direct-tools/session.mjs');
const {createUltraSpeech, ultraChatFromEnv} = await load('lab/realtime-direct-tools/ultra-voice-provider.mjs');
const route = ultraChatFromEnv(process.env);
const key = process.env.VOLCENGINE_REALTIME_API_KEY ?? process.env.DOUBAO_SPEECH_API_KEY;
const asrKey = process.env.VOLCENGINE_ASR_API_KEY;
if (!route || !key || !asrKey) throw Error('Candidate ASR, speech and Ultra credentials required');
const speak = createUltraSpeech({apiKey:key});
const speech3 = transport === '2' ? null : (await load('lab/realtime-direct-tools/seed3-speech.mjs'))
  .createSeed3Speech({apiKey:process.env.VOLCENGINE_TTS_API_KEY || key, transport});
const output = args.includes('--save') ? mkdtempSync(join(tmpdir(),'ultra-synthetic-')) : null;
const clock = () => Math.round(performance.now());
const events = [];
const controls = new Set();
const gateway = {async request(method) {
  if (method === 'tools.catalog') return {groups:[]};
  blocked++;
  throw Error('No business gateway available in this fixture');
}};
let blocked = 0;
let row, chunks, endAt, done, drained = 0, seq = 0, playing = false, ready = false, failed;
const retired = new Set();
const ultra = {model:route.model, speak, speech3, multilingual:Boolean(speech3), asrKey,
  async *chat(opts) {
    let raw = '';
    for await (const item of route.chat({...opts, tools:[]})) {
      if (item.type === 'tools') throw Error('No tools in this fixture');
      if (item.type === 'text') raw+=item.text;
      yield item;
    }
    // Only record the controls requested by the model, independently of
    // which synthesizer actually returned audio.
    if (!opts.signal?.aborted) for (const tag of raw.match(/\[(?:lang:)?[a-z -]{1,28}\]/gi) ?? []) controls.add(tag);
  }};
const service = createDirectVoiceService({gateway, wsModule, ultra, loadContext:async()=>'', apiKeys:{},
  audit(e) {
    if (row && ['ultra-turn','ultra-input','ultra-asr-preview-unavailable','ultra-asr-discard'].includes(e.stage)) {
      const item={stage:e.stage};
      if (['passed','timeout','empty','conflict'].includes(e.asrRecovered)) item.asrRecovered=e.asrRecovered;
      if (e.stage==='ultra-asr-discard' && ['missing','empty'].includes(e.reason)) item.reason=e.reason;
      for (const key of ['firstTextMs','firstReasoningMs','receivedTextMs','headersMs','emptyReplyMs','emptyRetryMs','finalToTextMs',
        'speculated','speculatedBeforeEndMs','ttsSubmitMs','ttsFirstPcmMs','maxPcmGapMs','asrCorrected',
        'asrWaitMs','asrTailMs','finalToSynthesisMs','synthesisToPcmMs','speechEndToFirstAudioMs','draftsStarted']) {
        if (Number.isFinite(e[key]) || typeof e[key]==='boolean') item[key]=e[key];
      }
      (row.diag??=[]).push(item);
    }
    if (e.stage?.startsWith('ultra-tts-')) events.push({stage:e.stage,language:e.language,
      firstPcmMs:e.firstPcmMs,setupMs:e.setupMs,textToAudioMs:e.textToAudioMs,fallbackMs:e.fallbackMs,
      expressive:e.expressive,joined:e.joined,reason:e.reason});
    if (e.type === 'response.done' && e.status === 'failed') failed = 'Failed speech';
    if (e.stage === 'ultra-failed' || e.type === 'call.connection-error') failed = 'Provider failed';
  }});
const relay = createServer((_,res)=>res.writeHead(404).end());
const start = clock();
let socket;
const playback = speaking => {
  if (playing === speaking) return;
  playing = speaking;
  socket.send(JSON.stringify({type:'playback.state',speaking}));
};
function heard(pcm, edge = 0) {
  const step = edge ? 640 : 960;
  let last = 0;
  for (let o=0; o+step<=pcm.length; o+=step) {
    let sum=0;
    for (let k=o; k<o+step; k+=2) sum+=Math.abs(pcm.readInt16LE(k));
    if (sum > step/2*150) {
      if (!edge) return o;
      last = o+step;
    }
  }
  return edge ? last : null;
}
try {
  const {voiceSessionId,relayTicket} = await service.reserve({model:'ultra', surface:'phone', inputSampleRate:16000,
    sessionKey:'synthetic-'+randomUUID(),gateway,voice:'xiaohe',sessionBound:true});
  relay.on('upgrade',(req,tcp,head)=>{
    if (req.url !== '/'+relayTicket) { tcp.destroy(); return; }
    service.upgrade(req,tcp,head,voiceSessionId,relayTicket);
  });
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  socket = new wsModule.WebSocket('ws://127.0.0.1:'+relay.address().port+'/'+relayTicket);
  socket.on('error',()=>{failed='Socket error';});
  socket.on('message',data=>{
    const event=JSON.parse(data.toString()), at=clock();
    if (event.type==='ready') ready=true;
    if (event.type==='error') failed='Relay error';
    if (!row) return;
    if (event.type==='transcript' && event.final) {
      if (event.role==='user') {
        row.asrMs ??= at-endAt;
        (row.inputs ??= []).push(event.text);
        row.input=row.inputs.join(' ');
      } else row.reply=event.text;
    }
    if (event.type==='audio.clear') {
      if (event.retiredResponseId) retired.add(event.retiredResponseId);
      row.clears++;
      drained=at;
      playback(false);
    }
    if (event.type==='audio') {
      if (retired.has(event.responseId) || event.sequence <= seq) failed='Stale or out-of-order audio';
      seq=event.sequence;
      const pcm=Buffer.from(event.audio,'base64');
      if (event.sampleRate!==24000 || pcm.length%2) failed='Unexpected output PCM';
      if (!row.input && row.overlap) return;
      chunks.push(pcm);
      row.firstPcmMs ??= at-endAt;
      const lead=heard(pcm);
      // Playout underflow at the relay, excluding silence before first voice.
      if (row.firstVoiceMs!=null) row.maxGapMs=Math.max(row.maxGapMs??0,Math.round(at-drained));
      drained=Math.max(at,drained);
      if (lead!==null) row.firstVoiceMs ??= Math.round(drained-endAt+lead/48);
      drained+=pcm.length/48;
      playback(true);
    }
    if (event.type==='audio.done' && row.firstPcmMs!=null) done=true;
  });
  while (!ready && !failed && clock()-start<15000) await pause(10);
  if (!ready) throw Error(failed || 'No ready event');
  console.log(JSON.stringify({model:route.model,transport,readyMs:clock()-start,output}));
  for (let index=args.includes('--greeting')?-1:0; index<ids.length; index++) {
    const greeting=index<0, id=greeting?'opening':ids[index];
    const pcm=greeting?null:readFileSync(join(fixtures,id.replace(/!$/u,'')+'.pcm'));
    const last=greeting?0:heard(pcm,1);
    if (!greeting && (!last || pcm.length%2)) throw Error('Empty or malformed fixture');
    row={id,clears:0,overlap:playing,...(greeting?{greeting:true}:{})};
    chunks=[]; done=false; events.length=0; controls.clear();
    const quiet=Buffer.alloc(640);
    const t=clock(); endAt=t+last/32;
    if (greeting) {
      quiet[8]=1; // Keep the ASR clock running without simulating speech.
      socket.send(JSON.stringify({type:'greeting'}));
    }
    // Never attribute the tail of a long answer to the next question.
    // Only an explicit ! can begin the next turn while audio is playing.
    for (let at=0; at<last/32+120000; at+=20) {
      await pause(Math.max(0,t+at+20-clock()));
      if (failed || socket.readyState!==1) {
        console.log(JSON.stringify({...row,failure:failed||'Call closed',requested:[...controls],events,blocked,done}));
        throw Error(failed || 'Call closed');
      }
      socket.send(at*32<last ? pcm.subarray(at*32,at*32+640) : quiet);
      if (id.endsWith('!') && row.firstVoiceMs!=null && clock()>endAt+row.firstVoiceMs+550) break;
      if (done && clock()>=drained && at>last/32) {
        playback(false);
        if (!greeting || clock()>=drained+1000) break;
      }
    }
    const out=Buffer.concat(chunks);
    if (output) writeFileSync(join(output,greeting?'opening.pcm':index+'-'+id.replace(/!$/u,'')+'.pcm'),out,{mode:0o600});
    console.log(JSON.stringify({...row,audioMs:Math.round(out.length/48),requested:[...controls],events,blocked,done}));
    if (blocked) throw Error('Fixture attempted a gateway action');
    if (strict && (!events.some(e => e.stage === 'ultra-tts-seed3') || events.some(e => e.stage !== 'ultra-tts-seed3'))) {
      throw Error('Seed 3 audio required, fallback cannot pass this check');
    }
    if (row.inputs?.length > 1) throw Error('More than one caller turn for a single fixture');
    if (row.overlap && !row.clears) throw Error('Interruption was not acknowledged');
    if (greeting && row.inputs?.length) throw Error('Unexpected caller speech during greeting');
    if ((!greeting && !row.input) || row.firstVoiceMs==null || (!id.endsWith('!') && (!done || playing))) throw Error('Incomplete test call');
    if (/\[lang:|\[(?:chuckles|happy|laughs|sighs|whispering|excited)\]/iu.test(row.reply ?? '')) throw Error('Speech control in transcript');
  }
} finally {
  socket?.terminate();
  relay.close();
  await service.dispose();
}
