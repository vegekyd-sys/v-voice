// Reviewed, synthetic cross-language wire fixture. No provider/network access.
import {writeFile,mkdir} from 'node:fs/promises';
import {createNativeRuntime,nativeFeatures} from '../../lab/realtime-direct-tools/native-runtime.mjs';
import {createOpusDownlink} from '../../lab/realtime-direct-tools/opus-downlink.mjs';
const r=createNativeRuntime({voiceSessionId:'native-contract-fixture',duplex:true,assisted:true,speechYield:'duck',features:nativeFeatures('caption,resume')});
const events=[
  {type:'input.caption',text:'帮我查一下'},
  {type:'transcript',role:'assistant',text:'先自然接话',final:false},
  {type:'transcript',role:'assistant',text:'先自然接话，再查询。',final:true},
  {type:'speaker.utterance',turn:{speakerId:1,startMs:0,endMs:300,text:'我叫甲'},participants:[{id:'speaker:1',label:'Speaker A',name:'甲'}]},
  {type:'speaker.decision',turn:{speakerId:1,startMs:0,endMs:300,text:'我叫甲'},shouldRespond:true},
  {type:'speaker.recovery',reason:'mixed-speakers'},
  {type:'tool.call',callId:'search',activity:'web'},
  {type:'tool.progress',callId:'search',stage:'比较第二组资料',step:2},
  {type:'tool.result',callId:'search'},
  {type:'audio',audio:Buffer.alloc(960).toString('base64'),sampleRate:24000,sequence:1,responseId:'reply',source:'future-interjection'},
  {type:'input.speech.started'}, {type:'input.speech.stopped',recognized:true},
  {type:'input.speech.ignored',preservedResponseId:'reply'},
  {type:'audio.clear',retiredResponseId:'reply'}, {type:'audio.done',responseId:'next'},
  {type:'backend.result',callId:'report',text:'# 候选报告\n没有调用模型或工具。'},
  {type:'provider.reconnecting'}, {type:'provider.recovered'},
  {type:'avatar.expression',expression:'happy'},
  {type:'end.after-playback',callId:'end'}, {type:'end.cancelled'},
  {type:'reply.sync',status:'failed',message:'这条主要回复暂未同步到飞书，语音聊天可以继续。'},
];
// App media (docs/terminal-media.md): an Opus chunk made by the service's own encoder (a 0.2 s chirp the
// Swift test rebuilds from the same formula) and the uplink lag effect, for an App that negotiated them.
const media=createNativeRuntime({voiceSessionId:'native-media-fixture',media:{version:1,input:'opus24-v1',output:'opus24-v1',markMS:1000,statsMS:2000,shed:true}});
const chirp=Int16Array.from({length:4800},(_,i)=>{const t=i/24000;return Math.trunc(9000*Math.sin(2*Math.PI*(200*t+900*t*t)));});
const chunk=createOpusDownlink().encode(Buffer.from(chirp.buffer));
// What libopus (the web page's and TV's decoder) makes of that chunk: the App must return the same samples.
const opus=(await import('opusscript/build/opusscript_native_wasm.js')).default();
const handle=new opus.OpusScriptHandler(24000,1,2048),input=opus._malloc(1275),output=opus._malloc(2880*4),decoded=[];
for(const p of chunk.packets){const b=Buffer.from(p,'base64');opus.HEAPU8.set(b,input);const n=handle._decode(input,b.length,output);decoded.push(Buffer.from(opus.HEAPU16.subarray(output/2,output/2+n*2)));}
const expected=Buffer.concat(decoded).subarray(636*2,(636+chunk.samples)*2).toString('base64');
const mediaEvents=[
  {type:'audio',...chunk,sampleRate:24000,sequence:1,responseId:'reply'},
  {type:'uplink.lag',behind:true,lagMs:2300},{type:'uplink.lag',behind:false,lagMs:400},
];
const path=new URL('../Fixtures/native-runtime-v1.json',import.meta.url);
await mkdir(new URL('.',path),{recursive:true});
await writeFile(path,JSON.stringify({policy:r.descriptor,frames:events.map(e=>r.project(e)),mediaFrames:mediaEvents.map(e=>media.project(e)),mediaSpeech:expected},null,2)+'\n');
