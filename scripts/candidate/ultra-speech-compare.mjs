// Paid, synthetic-only comparison. No server, Gateway, user context, actions or microphone.
// node scripts/candidate/ultra-speech-compare.mjs <main> <candidate> <pcm-dir> [--redial] [--candidate-first] <stem> ...
// Send identical 16 kHz s16le frames to two bridges in real time. --redial
// keeps each service alive, but starts a new call for every fixture.
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {parseArgs} from 'node:util';

const {values,positionals} = parseArgs({allowPositionals:true, options:{
  redial:{type:'boolean'}, 'candidate-first':{type:'boolean'},
}});
const [base,head,folder,...names] = positionals;
if (!folder || !names.length || names.some(name=>!/^[a-zA-Z0-9_-]+$/u.test(name))) throw Error('Expected two packages, a fixture directory and synthetic PCM stems');

const now = () => Math.round(performance.now());
function voiced(pcm, step, last=false) {
  let boundary=0;
  for (let offset=0; offset+step<=pcm.length; offset+=step) {
    let sum=0;
    for(let i=offset;i<offset+step;i+=2) sum+=Math.abs(pcm.readInt16LE(i));
    if (sum<=step/2*150) continue;
    if (!last) return offset;
    boundary=offset+step;
  }
  return last ? boundary : null;
}

// Apply a 20 ms energy window across packet boundaries, then place that
// sample on the server delivery clock. A gap before speech is not audible.
function playout(packets) {
  const lead=voiced(Buffer.concat(packets.map(p=>p.pcm)),960);
  let position=0, end, firstVoiceMs=null, maxGapMs=0;
  for (const {at,pcm} of packets) {
    if (end!=null && firstVoiceMs!=null) maxGapMs=Math.max(maxGapMs,at-end);
    end=Math.max(at,end??at);
    if (lead!=null && firstVoiceMs==null && position+pcm.length>lead) firstVoiceMs=Math.round(end+(lead-position)/48);
    position+=pcm.length;
    end+=pcm.length/48;
  }
  return {firstVoiceMs,maxGapMs:Math.round(maxGapMs),audioMs:Math.round(position/48)};
}

async function adapter(dir,candidate) {
  const load=file=>import(pathToFileURL(resolve(dir,'lab',file)));
  const {UltraVoiceBridge,ultraChatFromEnv,createUltraSpeech}=await load('realtime-direct-tools/ultra-voice-provider.mjs');
  const {V_CONVERSATION_PERSONA}=await load('realtime-direct-tools/live-dialogue-policy.mjs');
  const {V_ONE_VOICE_POLICY}=await load('gpt-live-h5/one-voice-policy.mjs');
  const apiKey=process.env.VOLCENGINE_REALTIME_API_KEY || process.env.DOUBAO_SPEECH_API_KEY;
  const asrKey=process.env.VOLCENGINE_ASR_API_KEY;
  const route=ultraChatFromEnv(process.env);
  if (!apiKey || !asrKey || !route) throw Error('Isolated speech, ASR and Ultra credentials required');
  const speak=createUltraSpeech({apiKey});
  const speech3=candidate && (await load('realtime-direct-tools/seed3-speech.mjs')).createSeed3Speech({
    apiKey:process.env.VOLCENGINE_TTS_API_KEY || apiKey, transport:'ws'});
  let bridge, row, endAt, packets, finished, failed;
  return {
    model:route.model, effort:route.effort,
    async connect() {
      bridge=new UltraVoiceBridge({
        instructions:V_CONVERSATION_PERSONA+'\n'+V_ONE_VOICE_POLICY, tools:[], wordless:'drop', inputSampleRate:16000,
        onAudio(pcm) { packets.push({at:now()-endAt,pcm}); },
        onTranscript(role,_text,final) { if (role==='user' && final) { row.asrMs??=now()-endAt; row.inputs++; } },
        onDiagnostic(e) {
          if (e.stage==='ultra-tts-seed3') row.seed3++;
          if (e.stage==='ultra-tts-fallback') row.fallback=e.reason;
          if (e.stage==='ultra-tts-legacy') row.legacy++;
          if (e.stage==='ultra-failed' || e.stage==='ultra-tts-failed') failed=e.stage;
        },
        onResponseDone({status}) { row.status=status; finished=now(); },
        onError() { failed='connection'; },
        onToolCall() { throw Error('No tools permitted during comparison'); },
      },{chat:route.chat,speak,speech3,asrKey,multilingual:candidate,endWindowMs:Number(process.env.VOICE_ULTRA_END_WINDOW_MS??400)});
      await bridge.connect();
    },
    begin(stop) { row={inputs:0,seed3:0,legacy:0}; endAt=stop; packets=[]; finished=null; },
    send(pcm) {
      if (failed==='connection') throw Error((candidate?'Candidate':'Main')+' speech connection failed');
      bridge.sendAudio(pcm);
    },
    done() { return finished!=null && now()-finished>350; },
    result() {
      const output={...row,...playout(packets)};
      if (failed || !this.done() || row.status!=='completed' || row.inputs!==1 || output.firstVoiceMs==null ||
          (candidate && (!row.seed3 || row.fallback || row.legacy))) {
        output.failure=failed || row.fallback || 'incomplete';
        process.exitCode=1;
      }
      failed=null;
      return output;
    },
    close() { bridge?.close(); bridge=null; },
  };
}

const main=await adapter(base,false), candidate=await adapter(head,true);
if (main.model!==candidate.model || main.effort!==candidate.effort) throw Error('Ultra configurations differ');
const pair=values['candidate-first']?[candidate,main]:[main,candidate];
const silence=Buffer.alloc(640);
try {
  for (const [index,name] of names.entries()) {
    const pcm=readFileSync(resolve(folder,name+'.pcm'));
    const last=voiced(pcm,640,true);
    if (!last || pcm.length%2) throw Error('Empty or malformed PCM');
    if (!index || values.redial) for (const side of pair) await side.connect();
    const start=now();
    for (const side of pair) side.begin(start+last/32);
    for (let t=0;t<last/32+120000;t+=20) {
      await pause(Math.max(0,start+t+20-now()));
      const packet=t*32<last?pcm.subarray(t*32,t*32+640):silence;
      for (const side of pair) side.send(packet);
      if (t>last/32+1600 && pair.every(s=>s.done())) break;
    }
    console.log(JSON.stringify({name,model:main.model,effort:main.effort,main:main.result(),candidate:candidate.result()}));
    if (!pair.every(s=>s.done())) throw Error('Turn timeout, refusing to mix responses');
    if (values.redial) { for (const side of pair) side.close(); pair.reverse(); }
  }
} finally { for (const side of pair) side.close(); }
