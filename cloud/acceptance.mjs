// Explicit paid test only. No Gateway, session history, user tools or microphone.
// Use the same synthetic 24 kHz mono PCM question about the blue sky for all profiles.
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {hostedVoice,siteRequest} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {createPhotoFinder} from '../lab/gpt-live-h5/board-photo.mjs';
import {SEEDUPLEX_VOICES} from '../lab/seeduplex-realtime-provider.mjs';
import {isCall} from './catalog.mjs';

const [path,consent,...selected]=process.argv.slice(2);
if(consent!=='--paid-synthetic'||!selected.length)throw Error('Pass PCM file, --paid-synthetic and explicit model IDs');
if(!selected.every(id=>id==='images'||isCall(id)))throw Error('Select a voice model or images. Reactions only run inside calls.');
const env=process.env;
const {data:catalog}=await siteRequest(env)('/v1/catalog');
console.log({catalog});
const voice=await hostedVoice(env);
const pcm=readFileSync(path);
const now=()=>performance.now();
const voiced=b=>{
  let sum=0;
  for(let i=0;i+1<b.length;i+=2)sum+=Math.abs(b.readInt16LE(i));
  return sum>100*b.length;
};
let end=0;
for(let i=0;i<pcm.length;i+=960)if(voiced(pcm.subarray(i,i+960)))end=i+960;
if(!end)throw Error('Missing speech');
async function testCall(modelId){
  await voice.check(modelId);
  let first,heard,done,failure,received=0,input='',answer='';
  const stages=new Set();
  const bridge=voice.bridge({
    inputSampleRate:24000,wordless:'drop',nativeDuplex:['seeduplex','seedrealtime'].includes(modelId),
    instructions:'你是电话助手。请直接用一句简短的中文回答，不超过三十字。',tools:[],
    onTranscript(role,line,final){
      if(role==='user'&&final){heard??=now();input+=line;}
      if(role==='assistant'&&final)answer+=line;
    },
    onDiagnostic(e){if(/^[a-z-]{1,40}$/.test(e.stage))stages.add(e.stage);},
    onAudio(bytes){received+=bytes.length;if(voiced(bytes))first??=now();},
    onError(){failure=true;},onResponseDone(){if(first)done=true;},
  },{modelId,speaker:SEEDUPLEX_VOICES.xiaohe});
  const start=now();
  try{
    await bridge.connect();
    const connected=now(),zero=connected+end/48;
    for(let offset=0;!done&&!failure&&now()<zero+16000;offset+=960){
      await wait(Math.max(0,connected+offset/48-now()));
      bridge.sendAudio(offset<end?pcm.subarray(offset,offset+960):Buffer.alloc(960));
    }
    await wait(300);
    const diff=t=>t?Math.round(t-zero):null;
    const recognized=/天空|天是|蓝色/.test(input),onTopic=/散射|蓝光|蓝色光/.test(answer);
    const success=!!(first&&!failure&&done&&recognized&&onTopic);
    console.log(JSON.stringify({modelId,success,setupMs:Math.round(connected-start),firstVoiceMs:diff(first),
      heardMs:diff(heard),recognized,onTopic,bytes:received,done:!!done,stages:[...stages]}));
    if(!success)process.exitCode=1;
  }finally{bridge.close();}
}
async function testImages(){
  let count=0,results=0;
  const finder=createPhotoFinder({languages:[],searchImages:async(words,signal)=>{
    const r=await voice.searchImages(words,signal);
    count++;
    if(r.ok)results+=(await r.json()).results.length;
    return r;
  }});
  for(const query of ['埃菲尔铁塔','大熊猫']){
    const image=await finder.find(query);
    const success=!!(image?.bytes.length>4000&&results);
    console.log(JSON.stringify({query,success,count,results,bytes:image?.bytes.length,type:image?.type}));
    if(!success)process.exitCode=1;
  }
}
for(const id of selected){
  try{
    if(id==='images')await testImages();
    else await testCall(id);
  }catch{console.log(JSON.stringify({modelId:id,success:false,stage:'connection'}));process.exitCode=1;}
  await wait(250);
}
