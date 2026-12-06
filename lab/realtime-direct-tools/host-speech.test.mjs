import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {createFactsWriter,createHostTts,hostSpeaker,parseLine,writeAndSpeak,HOST_TTS_SPEAKERS} from './host-speech.mjs';
import {SEEDUPLEX_VOICES,SEEDUPLEX_OUTPUT_TUNING} from '../seeduplex-realtime-provider.mjs';
import {SEED_REALTIME_VOICES} from './seedrealtime-provider.mjs';

test('a host line is in the call\'s own voice or none: SeedDuplex voices map to their speakers, SeedRealtime\'s have none',()=>{
  for(const [name,speaker] of Object.entries(SEEDUPLEX_VOICES)){assert.equal(hostSpeaker(name),speaker);assert.equal(hostSpeaker(speaker),speaker);}
  for(const {id} of SEED_REALTIME_VOICES)assert.equal(hostSpeaker(id),null,id);
  for(const other of [undefined,'eve','sol','constructor','toString'])assert.equal(hostSpeaker(other),null);
  assert(HOST_TTS_SPEAKERS.has('zh_female_xiaohe_uranus_bigtts'));
});

test('the host speech asks for the exact speaker at the dialogue\'s own speed and loudness, 24 kHz PCM',async()=>{
  let asked;
  const fetchImpl=async(url,init)=>{asked={url,headers:init.headers,body:JSON.parse(init.body)};
    return {ok:true,text:async()=>JSON.stringify({code:0,data:Buffer.alloc(8,1).toString('base64')})+'\n'+JSON.stringify({code:20000000})};};
  const speak=createHostTts({apiKey:'fixture',fetchImpl});
  const pcm=await speak('还在找。',{speaker:SEEDUPLEX_VOICES.vv});
  assert.equal(pcm.length,8);
  assert.equal(asked.url,'https://openspeech.bytedance.com/api/v3/tts/unidirectional');
  assert.equal(asked.headers['X-Api-Resource-Id'],'seed-tts-2.0');
  assert.deepEqual(asked.body.req_params,{text:'还在找。',speaker:SEEDUPLEX_VOICES.vv,audio_params:{speech_rate:SEEDUPLEX_OUTPUT_TUNING.speed,loudness_rate:SEEDUPLEX_OUTPUT_TUNING.loudness,format:'pcm',sample_rate:24000}});
  assert.equal(createHostTts({}),null,'no key, no speech');
});

test('the writer is given the purpose and the facts, and only one short line, or nothing, comes back',async()=>{
  let messages;const answer=text=>async function*({messages:m}){messages=m;yield text.slice(0,5);yield text.slice(5);};
  const facts={waitedSeconds:25,waitingFor:[{tool:'memory_search',stage:'读记忆原文'}]};
  assert.equal(await createFactsWriter({complete:answer('{"say":"记录有点多，我还在翻。"}')})({purpose:'wait',facts,caller:'我在帮哪些项目'}),'记录有点多，我还在翻。');
  assert.match(messages[0].content,/大多数时候不说/);
  assert.deepEqual(JSON.parse(messages[1].content),{facts,callerLastWords:'我在帮哪些项目'});
  assert.equal(await createFactsWriter({complete:answer('{"say":""}')})({purpose:'wait',facts}),'','the writer\'s silence');
  for(const text of ['还在翻。','{"say":3}','{bad json}',`{"say":"${'很'.repeat(61)}"}`])assert.equal(parseLine(text),'',text);
  assert.equal(parseLine('```json\n{"say":"  好，我说早了。 "}\n```'),'好，我说早了。');
  assert.equal(createFactsWriter({}),null);
});

test('writer and speech run under one cap; a timeout or an error throws (the session stays silent)',async()=>{
  const spoken=await writeAndSpeak({write:async()=> '还在找。',speak:async text=>Buffer.from(text),request:{}});
  assert.equal(spoken.line,'还在找。');assert.equal(String(spoken.pcm),'还在找。');
  assert.deepEqual(await writeAndSpeak({write:async()=> '',speak:async()=>{throw Error('not called');},request:{}}).then(r=>[r.line,r.pcm]),['',null]);
  await assert.rejects(writeAndSpeak({write:()=>new Promise(()=>{}),request:{},capMs:200,writerMs:50}),e=>e.kind==='timeout');
  let aborted=false;
  await assert.rejects(writeAndSpeak({write:async()=> '还在找。',speak:(text,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason);})),request:{},capMs:80,writerMs:50}),e=>e.kind==='timeout');
  await delay(5);assert(aborted,'the speech request is aborted at the cap');
  await assert.rejects(writeAndSpeak({write:async()=>{throw Error('writer down');},request:{}}),/writer down/);
});
