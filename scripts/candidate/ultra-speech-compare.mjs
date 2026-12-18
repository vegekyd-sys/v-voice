// Paid, synthetic-only comparison. No server, Gateway, user context, actions or microphone.
// node scripts/candidate/ultra-speech-compare.mjs <main> <candidate> <pcm-dir> [--redial] [--candidate-first] <stem> ...
// Send identical 16 kHz s16le frames to two bridges in real time. --redial
// keeps each service alive, but starts a new call for every fixture.
// --only=asr sends the same PCM with neither Ultra nor synthesis.
// --only=ultra uses identical synthetic questions (<stem>.txt), model and
// routing, changing only the speech instructions. No ASR or speech requests.
// --only=tts sends identical synthetic replies (<stem>.txt) cut once with
// the baseline chunker. No ASR or model. Fail closed on any fallback.
// In this mode --language=zh-CN-x-shanghai, for example, requests a specific
// pronunciation on Seed 3 while the baseline keeps its production interface.
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {parseArgs} from 'node:util';

const {values,positionals} = parseArgs({allowPositionals:true, options:{
  redial:{type:'boolean'}, 'candidate-first':{type:'boolean'}, only:{type:'string',default:'all'},
  language:{type:'string'},
}});
const [base,head,folder,...names] = positionals;
if (!folder || !names.length || names.some(name=>!/^[a-zA-Z0-9_-]+$/u.test(name))) throw Error('Expected two packages, a fixture directory and synthetic PCM stems');

const {only,language='auto'}=values;
if (!['all','asr','ultra','tts'].includes(only)) throw Error('Unknown stage');
if (values.language !== undefined) {
  if (only!=='tts') throw Error('--language is only valid with --only=tts');
  const {pronunciation}=await import(pathToFileURL(resolve(head,'lab/realtime-direct-tools/seed3-expression.mjs')));
  if (pronunciation(language)!==language) throw Error('Expected a canonical Seed 3 pronunciation code');
}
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
  const route=['all','ultra'].includes(only) ? ultraChatFromEnv(process.env) : {};
  const needSpeech=['all','tts'].includes(only);
  if ((needSpeech&&!apiKey) || (['asr','all'].includes(only)&&!asrKey) || route===null) throw Error('Missing isolated stage credentials');
  const speak=needSpeech && createUltraSpeech({apiKey});
  const speech3=!candidate ? null : (needSpeech ? (await load('realtime-direct-tools/seed3-speech.mjs')).createSeed3Speech({
    apiKey:process.env.VOLCENGINE_TTS_API_KEY || apiKey, transport:'ws'}) : only==='ultra' && {forVoice:()=>()=>{}});
  let bridge, row, endAt, packets, finished, failed, asr, response, through;
  return {
    model:route.model, effort:route.effort,
    async connect() {
      if (only==='asr') {
        row=null;
        through=-1;
        const options={apiKey:asrKey,speakerInfo:false,nonstream:true,endWindowMs:400,
          onError(){failed='connection';},
          onResult(e){
            if (!row) return;
            for (const u of e.body?.result?.utterances??[]) {
              if (!u.definite || !u.text?.trim() || !(u.end_time>through)) continue;
              through=u.end_time;
              row.asrMs??=now()-endAt;
              row.inputs++;
              row.text=(row.text??'')+u.text;
              row.corrected=e.recognition?.corrected;
              row.correctionWaitMs=e.recognition?.waitMs;
              finished=now();
            }
          }};
        asr=candidate ? (await load('realtime-direct-tools/ultra-asr.mjs')).multilingualAsr(options) :
          new (await load('volc-speaker/volc-asr.mjs')).VolcAsrStream(options);
        await asr.connect();
        return;
      }
      bridge=new UltraVoiceBridge({
        instructions:V_CONVERSATION_PERSONA+'\n'+V_ONE_VOICE_POLICY, tools:[], wordless:'drop', inputSampleRate:16000,
        onAudio(pcm) { packets.push({at:now()-endAt,pcm}); },
        onTranscript(role,_text,final) { if (role==='user' && final) { row.asrMs??=now()-endAt; row.inputs++; } },
        onDiagnostic(e) {
          if (e.stage==='ultra-turn') {
            for(const key of ['firstTextMs','firstReasoningMs','speculated','speculatedBeforeEndMs','speechEndToFirstAudioMs','ttsSubmitMs','ttsFirstPcmMs']){
              if(e[key]!=null)row[key]=e[key];
            }
          }
          if (e.stage==='ultra-tts-seed3') {
            if (only==='tts') {
              row.language=e.language;
              if (e.language!==language) failed='wrong pronunciation';
            }
            if (!row.seed3) {
              row.setupMs=e.setupMs;
              row.textToAudioMs=e.textToAudioMs;
            }
            row.seed3++;
            if (e.joined) row.joined=(row.joined??0)+1;
          }
          if (e.stage==='ultra-tts-fallback') row.fallback=e.reason;
          if (e.stage==='ultra-tts-legacy') row.legacy++;
          if (e.stage==='ultra-failed' || e.stage==='ultra-tts-failed') failed=e.stage;
        },
        onResponseDone({status}) { row.status=status; finished=now(); },
        onError() { failed='connection'; },
        onToolCall() { throw Error('No tools permitted during comparison'); },
      },{chat:route.chat,speak,speech3,asrKey,multilingual:candidate,endWindowMs:Number(process.env.VOICE_ULTRA_END_WINDOW_MS??400)});
      if (only==='all') await bridge.connect();
    },
    begin(stop) { row={inputs:0,seed3:0,legacy:0}; endAt=stop; packets=[]; finished=null; },
    warm(){bridge?.openSpeech?.warm?.({speaking:true});},
    prime(){bridge?.openSpeech?.prime?.();},
    prepare(){
      response=bridge.beginResponse({replace:true});
      response.speech.anticipate?.(language);
    },
    async synthesize(pieces) {
      for (const text of pieces) response.speech.add(candidate?{text,render:text,language}:text);
      await bridge.finishResponse(response);
      const out={...row,...playout(packets)};
      if (failed || row.status!=='completed' || out.firstVoiceMs==null ||
          (candidate && (row.seed3+(row.joined??0)!==pieces.length || row.fallback || row.legacy))) {
        out.failure=failed??row.fallback??'incomplete';
        process.exitCode=1;
      }
      failed=null;
      return out;
    },
    async generate(content) {
      const started=now(),out={};
      const messages=bridge.messagesWith({role:'user',content});
      for await (const item of route.chat({messages,tools:[]})) {
        if(item.type==='tools') throw Error('No tools permitted during comparison');
        if(item.type==='reasoning') out.firstReasoningMs??=now()-started;
        if(item.type==='text') out.firstTextMs??=now()-started;
        if(item.type==='usage') out.reasoningTokens=item.usage.completion_tokens_details?.reasoning_tokens;
      }
      if(out.firstTextMs==null){out.failure='no text';process.exitCode=1;}
      return out;
    },
    send(pcm) {
      if (failed==='connection') throw Error((candidate?'Candidate':'Main')+' speech connection failed');
      if (asr) asr.append(pcm);
      else bridge.sendAudio(pcm);
    },
    done() { return finished!=null && now()-finished>350; },
    result() {
      if(only==='asr'){
        const out={inputs:row.inputs,asrMs:row.asrMs,text:row.text,corrected:row.corrected,correctionWaitMs:row.correctionWaitMs};
        if(failed || row.inputs!==1){out.failure=failed??'missing or multiple finals';process.exitCode=1;}
        return out;
      }
      const output={...row,...playout(packets)};
      if (failed || !this.done() || row.status!=='completed' || row.inputs!==1 || output.firstVoiceMs==null ||
          (candidate && (!row.seed3 || row.fallback || row.legacy))) {
        output.failure=failed || row.fallback || 'incomplete';
        process.exitCode=1;
      }
      failed=null;
      return output;
    },
    close() { asr?.close(); asr=null; bridge?.close(); bridge=null; },
  };
}

const main=await adapter(base,false), candidate=await adapter(head,true);
if (main.model!==candidate.model || main.effort!==candidate.effort) throw Error('Ultra configurations differ');
const pair=values['candidate-first']?[candidate,main]:[main,candidate];
const silence=Buffer.alloc(640);
const baseline=await import(pathToFileURL(resolve(base,'lab/realtime-direct-tools/ultra-voice-provider.mjs')));
try {
  for (const [index,name] of names.entries()) {
    if (only==='tts'||only==='ultra') {
      const text=readFileSync(resolve(folder,name+'.txt'),'utf8').trim();
      if(!text) throw Error('Empty synthetic text');
      if (!index || values.redial) for(const side of pair) await side.connect();
      let run=s=>s.generate(text);
      if(only==='tts'){
        const cuts=baseline.createSpeechChunker();
        const pieces=[...cuts.push(text),...cuts.flush()];
        for(const side of pair)side.warm();
        await pause(670);
        for(const side of pair)side.prime();
        await pause(330);
        for(const side of pair)side.prepare();
        await pause(900);
        const start=now();
        for(const side of pair)side.begin(start);
        run=s=>s.synthesize(pieces);
      }
      const results=new Map(await Promise.all(pair.map(async s=>[s,await run(s)])));
      console.log(JSON.stringify({name,only,model:main.model,effort:main.effort,main:results.get(main),candidate:results.get(candidate)}));
      if(values.redial){for (const side of pair)side.close();pair.reverse();}
      continue;
    }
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
      if (only==='asr' && t>last/32+4500) break;
    }
    console.log(JSON.stringify({name,only,model:main.model,effort:main.effort,main:main.result(),candidate:candidate.result()}));
    if (!values.redial && !pair.every(s=>s.done())) throw Error('Turn timeout, refusing to mix responses');
    if (values.redial) { for (const side of pair) side.close(); pair.reverse(); }
  }
} finally { for (const side of pair) side.close(); }
