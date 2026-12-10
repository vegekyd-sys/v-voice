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

// Tianyi's rule: no caller-facing line is fixed in the product; a model words it from facts. The sentences that were
// fixed are gone from lab/ (tests aside). Left fixed, and said so: DOUBAO_PERSONAL_GREETING and seedrealtime-provider.mjs
// UNANSWERED_LINE (the rollback adapter only).
const REMOVED_LINES = [
  // progress and failure
  '还在弄，有新进展我就说。', '这个有点费工夫，我还在看。', '刚才有一步没走通，我还在弄。', '这个我没弄成，要不要我再试一次？',
  '我翻翻记忆里', '这个刚才没查成，要不要我换个办法再试试？', '结果查到了，要我现在说说吗？',
  // the rest
  '刚才交代的那个任务已经有结果了，等会儿再细说。', '完整内容比较长，需要的话我可以整理成文档发到飞书。', '详细的我放屏幕上了。',
  '完整结果已准备好，屏幕正在同步。', '画面这次没准备好，我直接跟你说吧。', '好，拜拜，下次聊。',
  '好像没人在说话了，我先挂了，有事再叫我。', '这通电话聊了快一个小时了，我先挂了，有事再打给我。',
  '刚才那个弄好了。', '刚才那个没弄成。', "做好了，你看看。'", "'这次没拿到'",
  '你们先聊，需要我再叫我', '刚才没听清，能再说一遍吗？',
];
test('no removed fixed line is left in lab/ (tests aside)', async () => {
  const {readdir, readFile} = await import('node:fs/promises');
  const {join} = await import('node:path');
  const root = new URL('../', import.meta.url).pathname, found = [];
  const walk = async dir => {
    for (const entry of await readdir(dir, {withFileTypes: true})) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (!['node_modules', 'dist', 'build'].includes(entry.name)) await walk(path); continue; }
      if (!/\.(?:mjs|js|html)$/u.test(entry.name) || /\.test\.mjs$/u.test(entry.name)) continue;
      const text = await readFile(path, 'utf8');
      for (const line of REMOVED_LINES) if (text.includes(line)) found.push(`${path.slice(root.length)}: ${line}`);
    }
  };
  await walk(root);
  assert.deepEqual(found, []);
});
