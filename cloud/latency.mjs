// Explicit paid acceptance only. Raw 24 kHz mono S16LE synthetic speech,
// no Gateway, customer context, microphone, external actions or file writes.
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {write} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {hostedVoice} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {SEEDUPLEX_VOICES} from '../lab/seeduplex-realtime-provider.mjs';

const [mode,path,consent]=process.argv.slice(2);
if (!['direct','remote'].includes(mode)||consent!=='--paid-synthetic') throw Error('Select direct or remote, PCM file and --paid-synthetic');
const pcm=readFileSync(path);
function voiced(b){
  let sum=0;
  for(let i=0;i+1<b.length;i+=2)sum+=Math.abs(b.readInt16LE(i));
  return sum>100*b.length;
}
let end=0;
for(let i=0;i<pcm.length;i+=960)if(voiced(pcm.subarray(i,i+960)))end=i+960;
if(!end)throw Error('Missing speech');
const options={speaker:SEEDUPLEX_VOICES.xiaohe};
let first,heard,text='',answer='',failure=false,done=false,packet,turn,mark,engineMs,blockBytes,blockComplete,received=0;
const now=()=>performance.now();
const request={
  inputSampleRate:24000,wordless:'drop',instructions:'你是电话助手。请直接用一句简短的中文回答，不超过三十字。',tools:[],
  onTranscript(role,line,final){
    if(!final)return;
    if(role==='user'){heard??=now();text=line;}
    if(role==='assistant')answer=line;
  },
  onAudio(bytes,meta){
    if (!packet){engineMs=meta?.engineMs;blockBytes=meta?.blockBytes;}
    received+=bytes.length;
    if (blockBytes && received>=blockBytes)blockComplete??=now();
    packet??=now();
    if(!first&&voiced(bytes))first=now();
  },
  onError(){failure=true;},
  onDiagnostic(e){
    if(e.stage==='ultra-turn')turn={firstTextMs:e.firstTextMs,usage:e.usage,speculated:e.speculated};
    if(e.stage==='ultra-failed')failure=true;
  },
  onResponseDone(){done=true;}
};
let bridge;
if(mode==='remote'){
  const voice=await hostedVoice(process.env);
  await voice.check('ultra');
  bridge=voice.bridge(request,options);
}
else {
  const {UltraVoiceBridge,createUltraSpeech}=await import('../lab/realtime-direct-tools/ultra-voice-provider.mjs');
  const {chat}=(await import('./nexus.mjs')).nexusRoute(process.env);
  bridge=new UltraVoiceBridge(request,{...options,chat,asrKey:process.env.VOLCENGINE_ASR_API_KEY,
    speak:createUltraSpeech({apiKey:process.env.VOLCENGINE_REALTIME_API_KEY})});
}
const setup=now();
try {
  await bridge.connect();
  const start=now(),zero=start+end/48;
  for(let offset=0;!done&&!failure&&now()<zero+12000;offset+=960){
    await wait(Math.max(0,start+offset/48-now()));
    if(offset===end && mode==='remote'){
      mark=now();
      write(bridge.ws,{op:'benchmark.speechEnd'});
    }
    bridge.sendAudio(offset<end?pcm.subarray(offset,offset+960):Buffer.alloc(960));
  }
  await wait(120);
  const diff=t=>t?Math.round(t-zero):null;
  const success=!!(heard&&first&&!failure&&done);
  console.log(JSON.stringify({mode,success,setupMs:Math.round(start-setup),speechMs:end/48,
    asrMs:diff(heard),packetMs:diff(packet),firstVoiceMs:diff(first),
    ...(Number.isFinite(engineMs)&&{engineMs:Math.round(engineMs),blockBytes,fullBlockMs:diff(blockComplete),transportMs:Math.round(packet-mark-engineMs)}),
    questionRecognized:/天空|天是|蓝色/.test(text),answerOnTopic:/散射|蓝光/.test(answer),...turn}));
  if(!success)process.exitCode=1;
} finally {bridge.close();}
