import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {VolcAsrStream, decodeAsrFrame, encodeAsrFrame} from '../volc-speaker/volc-asr.mjs';
import {multilingualAsr, speechLanguage} from './ultra-asr.mjs';
import {languageHint} from './seed3-expression.mjs';
import {UltraVoiceBridge} from './ultra-voice-provider.mjs';
import {pcm, vowel} from '../../scripts/candidate/noise-sounds.mjs';

const event = (...utterances) => ({body: {result: {utterances}}});
const line = (text, end_time, additions, definite = true) => ({text, end_time, additions, definite});

test('only sentence ASR opts into multilingual recognition and dialect metadata', async () => {
  for (const [multilingual,single] of [[true,false],[false,false],[false,true]]) {
    let init, address;
    const socket = new EventEmitter();
    socket.send = bytes => { init = decodeAsrFrame(bytes).body; };
    socket.close = () => {};
    const stream = new VolcAsrStream({apiKey: 'mock', multilingual, single, speakerInfo: false, endWindowMs: 400,
      createWebSocket(url, options) {
        address = url;
        assert.equal(options.headers['X-Api-Resource-Id'], 'volc.seedasr.sauc.duration');
        return socket;
      }});
    const ready = stream.connect();
    socket.emit('open');
    socket.emit('message', encodeAsrFrame(9, {}, {json: true}));
    await ready;
    assert.equal(address.split('/').at(-1), multilingual ? 'bigmodel_nostream' : 'bigmodel_async');
    assert.equal(init.request.enable_auto_lang, multilingual ? true : undefined);
    assert.equal(init.request.result_type, multilingual || single ? 'single' : undefined);
    assert.equal(init.request.enable_lid, multilingual ? true : undefined);
    assert.equal(init.request.enable_nonstream, multilingual ? undefined : true);
    assert.equal(init.request.end_window_size, 400);
    assert.equal(init.audio.language, undefined);
    stream.close();
  }
});

test('language hints are closed, foreign language takes precedence over noisy dialect labels', () => {
  assert.equal(speechLanguage({language:'zh-CN',lid_lang:'speech_dia_wuu'}),'吴语（含上海话）');
  assert.equal(speechLanguage({language:'zh-CN',lid_lang:'speech_dia_cant'}),'粤语');
  assert.equal(speechLanguage({language:'yue-CN'}),'粤语');
  assert.equal(speechLanguage({language:'ko-KR',lid_lang:'speech_dia_nan'}),'ko-KR');
  assert.equal(speechLanguage({language:'zh-CN',lid_lang:'speech_mand'}),undefined);
  assert.equal(speechLanguage({language:'en-US',lid_lang:'speech_dia_wuu'}),undefined);
  assert.equal(speechLanguage({language:'ignored input'}),undefined);
  assert.equal(speechLanguage(null),undefined);
});

function streams(previewConnect = async () => {}) {
  const streams = [];
  const create = options => {
    const stream = {...options, closed: false, chunks: [],
      connect: options.multilingual ? async () => {} : previewConnect,
      append(pcm) { this.chunks.push(pcm); },
      close() { this.closed = true; }};
    streams.push(stream);
    return stream;
  };
  return {streams, create};
}

test('never answer or execute a speculative tool from an erroneous live recognition', async () => {
  const {streams: pair, create} = streams();
  const requests = [], calls = [], transcript = [], audio = [], captions = [];
  const bridge = new UltraVoiceBridge({tools: [], onToolCall: c => calls.push(c),
    onInputCaption:text=>captions.push(text),
    onTranscript(role, text, final) { if (final) transcript.push([role, text]); },
    onAudio(pcm) { audio.push(pcm); }}, {multilingual: true, createAsr: create, speculateMs: 1,
    chat: async function* ({messages, signal}) {
      requests.push({messages,signal});
      if (requests.length === 1) yield {type:'tools',calls:[{id:'invented',name:'never',arguments:'{}'}]};
      else yield {type:'text',text:'春です。'};
    }, speak: async (_, {onPcm}) => onPcm(Buffer.alloc(4))});
  await bridge.connect();
  const [live, multi] = pair;
  live.onResult(event(line('误识别的指令', 840, {}, false)));
  await delay(10);
  assert.equal(requests.length, 1);
  live.onResult(event(line('误识别的指令', 1002)));
  assert.deepEqual(calls, []);
  const words = line('好きな季節は？', 1000, {language:'ja-JP'});
  multi.onResult(event(words));
  multi.onResult(event(words));
  live.onResult(event(line('late', 1002, {}, false)));
  await delay(10);
  assert.equal(bridge.input, null);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].messages.at(-2).content, '来电语种（估计）：ja-JP');
  assert.ok(captions.every(c=>!c));
  assert.ok(!JSON.stringify(bridge.messagesWith({role:'user',content:'现在换中文。'})).includes('ja-JP'));
  assert.deepEqual(transcript, [['user',words.text],['assistant','春です。']]);
  assert.equal(audio.length, 1);
  assert.deepEqual(calls, []);
  bridge.close();
  assert.ok(pair.every(s => s.closed));
});

for (const definite of [false,true]) test('a later boundary for unchanged words can warm one draft, live definite='+definite, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {streams: pair, create} = streams();
  const requests = [], audio = [], transcripts = [];
  const bridge = new UltraVoiceBridge({tools:[], inputSampleRate:16000, wordless:'drop',
    onTranscript:(role,text)=>transcripts.push([role,text]), onAudio:b=>audio.push(b)}, {
    multilingual:true, createAsr:create, speculateMs:100,
    chat(opts) {
      requests.push(opts);
      return (async function*(){ yield {type:'text',text:'好的。'}; })();
    },
    speak:async (_, o)=>o.onPcm(Buffer.alloc(960)),
  });
  t.after(()=>bridge.close());
  await bridge.connect();
  const [live, multi] = pair;
  const say = (text,end,final=false)=>live.onResult(event(line(text,end,{},final)));
  bridge.sendAudio(pcm(vowel(0.4, -24, 160)));
  say('彩虹的颜色',180);
  say('彩虹的颜色',200);
  assert.equal(requests.length,0,'never bypass stability');
  t.mock.timers.tick(100);
  bridge.sendAudio(Buffer.alloc(320 * 20));
  assert.equal(requests.length,0,'audio past the old boundary contains voice');
  say('别的内容',390,true);
  assert.equal(requests.length,0,'a different live final cannot extend this draft');
  say('彩虹的颜色',400,definite);
  say('彩虹的颜色？',420,definite);
  assert.equal(requests.length,1);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(audio,[]);
  assert.deepEqual(transcripts,[]);
  multi.onResult(event(line('彩虹的颜色？',420,{language:'zh-CN',lid_lang:'speech_mand'})));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(audio.length,1);
  assert.equal(requests.length,1,'the confirmed sentence adopted the same draft');
});

test('repeated preview timestamps do not shorten the stability window or survive a discard', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {streams: pair,create}=streams();
  const requests=[];
  const bridge=new UltraVoiceBridge({tools:[]}, {multilingual:true,createAsr:create,speculateMs:100,
    chat(opts) { requests.push(opts); return (async function*(){})(); },speak:async()=>{}});
  t.after(()=>bridge.close());
  await bridge.connect();
  const preview = end => pair[0].onResult(event(line('原话',end,{},false)));
  preview(280);
  t.mock.timers.tick(80);
  preview(360);
  t.mock.timers.tick(19);
  assert.equal(requests.length,0);
  t.mock.timers.tick(1);
  assert.equal(requests.length,1);
  t.mock.timers.tick(2000);
  assert.equal(requests[0].signal.aborted,true);
  pair[0].onResult(event(line('原话',460)));
  assert.equal(requests.length,1);
  assert.equal(bridge.input,null);
});

test('a delayed helper cannot block media or move a partial onto the previous turn', async () => {
  const gate = Promise.withResolvers();
  const {streams: pair, create} = streams(() => gate.promise);
  const heard = [];
  const asr = multilingualAsr({onResult: e => heard.push(...e.body.result.utterances)}, create);
  await asr.connect();
  asr.append(Buffer.alloc(16000));
  pair[1].onResult(event(line('早', 470)));
  gate.resolve();
  await gate.promise;
  asr.append(Buffer.alloc(640));
  pair[0].onResult(event(line('迟到的上一句', 240, {}, false)));
  assert.equal(heard.length, 1);
  pair[0].onResult(event({...line('来了', 740, {}, false), start_time:500}));
  assert.equal(heard.at(-1).start_time,500);
  assert.equal(heard.at(-1).end_time, 740);
  assert.equal(pair[1].chunks.length, 2);
  assert.deepEqual(pair[0].chunks,pair[1].chunks);
  asr.close();
  pair[1].onResult(event(line('late', 2000)));
  assert.equal(heard.length, 2);
});

test('slow helper is dropped after one second without delaying the sentence stream',async()=>{
  const gate=Promise.withResolvers();
  const {streams: pair, create}=streams(()=>gate.promise);
  let lost=0;
  const asr=multilingualAsr({onPreviewUnavailable:()=>lost++},create);
  await asr.connect();
  for (let i=0;i<55;i++) asr.append(Buffer.alloc(640,1));
  gate.resolve();
  await gate.promise;
  assert.equal(lost,1);
  assert.ok(pair[0].closed);
  assert.equal(pair[0].chunks.length,0);
  assert.equal(pair[1].chunks.length,55);
  asr.close();
});

test('a missing live final or sentence final cannot leave an endless draft',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {streams: pair,create}=streams();
  let dropped=0;
  const asr=multilingualAsr({onDiscard:()=>dropped++,onResult(){}},create);
  await asr.connect();
  pair[0].onResult(event(line('片段',400,{},false)));
  t.mock.timers.tick(1200);
  pair[0].onResult(event(line('片段二',1400,{},false)));
  t.mock.timers.tick(1200);
  assert.equal(dropped,0);
  t.mock.timers.tick(1200);
  assert.equal(dropped,1);
  pair[0].onResult(event(line('可以',3400,{},false)));
  pair[1].onResult(event(line('可以',3600)));
  t.mock.timers.tick(3000);
  assert.equal(dropped,1);
  asr.close();
});

test('helper failure degrades to sentence-only without replay, main failure closes both', async () => {
  const {streams: pair, create} = streams(async () => { throw Error('offline'); });
  const heard = [];
  const asr = multilingualAsr({onResult: e => heard.push(...e.body.result.utterances)}, create);
  await asr.connect();
  pair[0].onResult(event(line('ignored', 890)));
  pair[1].onResult(event(line('你好', 900),line('好呀', 1900)));
  assert.deepEqual(heard.map(u=>u.text), ['你好','好呀']);
  asr.close();
  const second = streams();
  const failed = multilingualAsr({}, second.create);
  second.streams[1].connect = async () => { throw Error('failed'); };
  await assert.rejects(failed.connect(), /failed/);
  assert.ok(second.streams.every(s => s.closed));
});

test('only a matching Chinese dialect interval uses the native final, never a foreign or split turn', async () => {
  const {streams: pair, create} = streams();
  const heard = [];
  const asr = multilingualAsr({onResult: e => heard.push(...e.body.result.utterances)}, create);
  await asr.connect();
  const [live, multi] = pair;
  const wuu = {language:'zh-CN',lid_lang:'speech_dia_wuu'};
  live.onResult(event(line('侬好',1002)));
  multi.onResult(event(line('你好',1000,wuu)));
  live.onResult(event({...line('wrong',2002),start_time:1002}));
  multi.onResult(event(line('안녕',2000,{language:'ko-KR',lid_lang:'speech_dia_nan'})));
  live.onResult(event({...line('overlap',3002),start_time:1100}));
  multi.onResult(event(line('吃饭',3000,wuu)));
  multi.onResult(event(line('你早',4000,wuu)));
  live.onResult(event({...line('late',4002),start_time:3000}));
  live.onResult(event({...line('侬好呀',5002,{lid_lang:'speech_dia_wuu'}),start_time:4170}));
  multi.onResult(event(line('你好啊',5000,{language:'zh-CN'})));
  assert.equal(speechLanguage(heard.at(-1).additions),'吴语（含上海话）');
  live.onResult(event({...line('你中唔意',6002),start_time:5200}));
  multi.onResult(event(line('你钟唔钟意',6000,{language:'yue-CN'})));
  live.onResult(event({...line('前半',6600),start_time:6170},{...line('后半',7002),start_time:6600}));
  multi.onResult(event(line('完整',7000,wuu)));
  live.onResult(event({...line('侬欢喜伐',18302),start_time:16000}));
  multi.onResult(event(line('你会是吧',18300,{language:'zh-CN',lid_lang:'others'})));
  assert.equal(speechLanguage(heard.at(-1).additions),undefined);
  assert.deepEqual(heard.map(u=>u.text), ['侬好','안녕','吃饭','你早','侬好呀','你钟唔钟意','完整','侬欢喜伐']);
  asr.close();
});

test('an aligned Central Plains final retains regional wording without locking to one province',async()=>{
  const {streams:pair,create}=streams();
  const heard=[];
  const asr=multilingualAsr({onResult:e=>heard.push(...e.body.result.utterances)},create);
  await asr.connect();
  const [live,multi]=pair;
  const dialect={language:'zh-CN',lid_lang:'speech_dia_zgyu'};
  live.onResult(event(line('西安城墙',2132)));
  multi.onResult(event(line('新安城墙',2130,dialect)));
  multi.onResult(event(line('恁吃饭了没',4800,dialect)));
  live.onResult(event({...line('不相关',6502),start_time:5110}));
  multi.onResult(event(line('안녕',6500,{...dialect,language:'ko-KR'})));
  assert.deepEqual(heard.map(u=>u.text),['西安城墙','恁吃饭了没','안녕']);
  const label=speechLanguage(heard[0].additions);
  assert.equal(label,'中原官话');
  assert.match(languageHint(label,true),/\[lang:henan\].*\[lang:shaanxi\]/u);
  assert.ok(!languageHint(label,false).includes('[lang:'));
  asr.close();
});

test('contiguous recognition windows are one turn, independent packets and separate turns stay separate',async()=>{
  const {streams: pair, create}=streams();
  const heard=[];
  const asr=multilingualAsr({onResult:e=>heard.push(...e.body.result.utterances)},create);
  await asr.connect();
  const first={...line('你钟唔',25000,{language:'en-US'}),start_time:0};
  const last={...line('钟意食叉烧包呀？',26700,{language:'yue-CN'}),start_time:25000};
  const batch=event(first,last);
  batch.body.result.text='你钟唔钟意食叉烧包呀？';
  pair[1].onResult(batch);
  pair[1].onResult(batch);
  assert.deepEqual(heard,[{...last,text:batch.body.result.text,start_time:0}]);
  pair[1].onResult(event({...line('Me gusta.',51700),start_time:26700}));
  const separate=event({...line('Gracias.',54000),start_time:51700},{...line('Adiós.',55600),start_time:54600});
  separate.body.result.text='Gracias. Adiós.';
  pair[1].onResult(separate);
  assert.deepEqual(heard.slice(1).map(u=>u.text),['Me gusta.','Gracias.','Adiós.']);
  asr.close();
});

test('compact digital silence, retain both clocks and restore caller time across consecutive gaps',async()=>{
  const {streams: pair,create}=streams();
  const heard=[];
  const asr=multilingualAsr({onResult:e=>heard.push(...e.body.result.utterances)},create);
  await asr.connect();
  const [live,multi]=pair;
  const silence=Buffer.alloc(640), voice=Buffer.alloc(640);
  voice.writeInt16LE(1,638);
  for (let i=0;i<50;i++) asr.append(voice);
  for (let i=0;i<1250;i++) asr.append(silence);
  assert.equal(multi.chunks.length,50+50+12*5);
  assert.deepEqual(live.chunks,multi.chunks);
  for (let i=0;i<100;i++) asr.append(voice);
  assert.equal(multi.chunks.length,260);
  multi.onResult(event(line('第一句',1380)));
  live.onResult(event({...line('第',3700,{},false),start_time:3100}));
  multi.onResult(event({...line('第二句',5200),start_time:1380}));
  for (let i=0;i<150;i++) asr.append(silence);
  asr.append(voice);
  multi.onResult(event({...line('第三句',6320),start_time:5200}));
  assert.deepEqual(heard.map(u=>u.end_time),[1380,26500,28000,31020]);
  assert.deepEqual(heard.map(u=>u.start_time),[0,25900,1380,28000]);
  asr.close();
});

test('long near-silent hiss keeps a rolling onset through the heartbeat and both original clocks',async()=>{
  const {streams:pair,create}=streams(),heard=[];
  const a=multilingualAsr({onResult:e=>heard.push(...e.body.result.utterances)},create);
  await a.connect();
  let seed=37;
  function hiss() {
    const b=Buffer.alloc(640);
    for (let i=0;i<b.length;i+=2) {
      seed=(seed*16807)%2147483647;
      b.writeInt16LE(Math.round((seed/2147483647-.5)*30),i);
    }
    return b;
  }
  const input=Array.from({length:148},hiss);
  for (const frame of input) a.append(frame);
  const soft=pcm(vowel(.02,-62,180));
  a.append(soft);
  const [live,multi]=pair;
  // 1 s tail, 60 ms into the first heartbeat, plus 120 ms of
  // continuously retained samples and the first new 20 ms of speech.
  assert.equal(live.chunks.length,50+3+6+1);
  assert.deepEqual(live.chunks,multi.chunks);
  assert.deepEqual(live.chunks.slice(-10),[...input.slice(-9),soft]);
  multi.onResult(event({...line('新一轮',1200),start_time:1180}));
  assert.deepEqual(heard.map(u=>[u.start_time,u.end_time]),[[2960,2980]]);
  a.close();
});

test('very soft sustained voice, sparse transients and stronger noise are not idle hiss',async()=>{
  const {streams:pair,create}=streams();
  const a=multilingualAsr({onResult(){}},create);
  await a.connect();
  const frames=[];
  for(const chunk of [pcm(vowel(2,-71,155)),pcm(vowel(2,-51,220))]){
    for(let i=0;i<chunk.length;i+=640) frames.push(chunk.subarray(i,i+640));
  }
  const sparse=Buffer.alloc(640);sparse.writeInt16LE(1,320);
  const louder=Buffer.alloc(640);
  for(let j=0;j<640;j+=2) louder.writeInt16LE((j%6)*31-70,j);
  for(const p of [sparse,louder]) for(let j=0;j<95;j++)frames.push(p);
  for(const p of frames)a.append(p);
  for(const lane of pair)assert.deepEqual(lane.chunks,frames);
  a.close();
});

test('an absent dialect ID only matters for a corrected Chinese turn with no competing label',async()=>{
  const {streams:pair,create}=streams(), finals=[];
  const asr=multilingualAsr({onResult:e=>finals.push(e.recognition?.dialectMissing)},create);
  await asr.connect();
  const [native,multi]=pair;
  const emit=(end,language,lid_lang,nativeLid)=>{
    if (nativeLid!==false) native.onResult(event({...line('校正',end,{lid_lang:nativeLid}),start_time:end-950}));
    multi.onResult(event(line('成句',end,{language,lid_lang})));
  };
  emit(1000,'zh-CN');
  emit(2000,'zh-CN','speech_mand');
  emit(3000,'zh-CN','speech_dia_wuu');
  emit(4000,'zh-CN',undefined,'speech_dia_wuu');
  emit(5000,'en-US');
  emit(6000,'zh-CN',undefined,false);
  emit(7000,'en-US','speech_dia_wuu');
  emit(8000,'fr-FR');
  assert.deepEqual(finals,[true,undefined,undefined,undefined,undefined,undefined,undefined,undefined]);
  asr.close();
});

test('second pass can correct a confirmed sentence in either order, retaining its dialect and original times',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {streams:pair,create}=streams(), finals=[];
  const asr=multilingualAsr({onResult:e=>{
    const [u]=e.body.result.utterances;
    if(u.definite) finals.push([u.text,u.end_time,speechLanguage(u.additions),e.recognition.corrected]);
  }},create);
  await asr.connect();
  const [native,multi]=pair;
  assert.equal(native.nonstream,true);
  assert.equal(native.single,true);
  assert.equal(native.endWindowMs,400);
  assert.equal(multi.endWindowMs,400);
  const zh={language:'zh-CN',lid_lang:'speech_mand'};
  native.onResult(event(line('错字',650,{},false)));
  multi.onResult(event(line('初稿',1000,{...zh,lid_lang:'speech_dia_wuu'})));
  t.mock.timers.tick(270);
  assert.equal(finals.length,0);
  native.onResult(event(line('校正',1002)));
  multi.onResult(event(line('重复',1000,zh)));
  native.onResult(event({...line('二遍',2000),start_time:1200}));
  multi.onResult(event(line('一遍',2000,zh)));
  t.mock.timers.tick(1000);
  assert.deepEqual(finals,[['校正',1000,'吴语（含上海话）',true],['二遍',2000,undefined,true]]);
  asr.close();
});

test('a near-complete dialect preview can receive its correction just after 350 ms without delaying other languages or distant partials',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [lid,tail,delayMs,corrected] of [
    ['speech_dia_wuu',28,354,true],[undefined,48,355,true],
    ['speech_dia_wuu',89,499,true],['speech_dia_wuu',28,505,false],
    ['speech_dia_xina',25,420,true],['speech_dia_wuu',121,355,false],
    [undefined,28,405,false],['others',28,405,false],[undefined,220,355,false],
    ['speech_mand',28,221,false],['speech_dia_cant',28,10,false],
  ]){
    const {streams:pair,create}=streams(),heard=[];
    const asr=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e.body.result.utterances[0].text);}},create);
    await asr.connect();
    pair[0].onResult(event(line('临时文字',2000-tail,{},false)));
    pair[1].onResult(event(line('多语结果',2000,{language:'zh-CN',lid_lang:lid})));
    t.mock.timers.tick(delayMs);
    assert.equal(heard.length,corrected?0:1);
    pair[0].onResult(event(line('二次校正',2002)));
    t.mock.timers.tick(500);
    assert.deepEqual(heard,[corrected?'二次校正':'多语结果']);
    asr.close();
  }
});

test('a correction cannot hold foreign speech, cross a boundary, arrive twice, or outlive the call',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {streams:pair,create}=streams(), finals=[];
  const asr=multilingualAsr({onResult:e=>{
    const [u]=e.body.result.utterances;
    if(u.definite) finals.push(u.text);
  }},create);
  await asr.connect();
  const [native,multi]=pair;
  const offer=(text,end,lang='zh-CN')=>{
    native.onResult(event({...line('识别中',end-220,{},false),start_time:end-900}));
    multi.onResult(event(line(text,end,{language:lang})));
  };
  offer('bonjour',1000,'fr-FR');
  offer('早晨',2000,'yue-CN');
  offer('第一句',3000);
  assert.deepEqual(finals,['bonjour','早晨']);
  t.mock.timers.tick(360);
  assert.equal(finals.at(-1),'第一句');
  native.onResult(event(line('迟到的',3000)));
  offer('第二句',4000);
  native.onResult(event({...line('只有后半',4000),start_time:2900}));
  offer('第三句',5000);
  multi.onResult(event(line('four',6000,{language:'en-US'})));
  offer('第四句',7000);
  native.onResult(event({...line('后面的',7300,{},false),start_time:7000}));
  assert.deepEqual(finals,['bonjour','早晨','第一句','第二句','第三句','four','第四句']);
  offer('未送达',8000);
  asr.close();
  native.onResult(event(line('关机以后',8000)));
  t.mock.timers.tick(500);
  assert.equal(finals.at(-1),'第四句');
});

test('a failed second pass releases a waiting confirmed turn immediately',async()=>{
  const {streams:pair,create}=streams(), heard=[];
  const asr=multilingualAsr({onResult:e=>heard.push(e.body.result.utterances[0].text)},create);
  await asr.connect();
  pair[0].onResult(event(line('听到',600,{},false)));
  pair[1].onResult(event(line('听到了吗？',1000,{language:'zh-CN'})));
  assert.deepEqual(heard,['听到']);
  pair[0].onError(Error('lost'));
  assert.deepEqual(heard,['听到','听到了吗？']);
  asr.close();
});

function progress(duration, ...lines) {
  return {...event(),body:{audio_info:{duration},result:{utterances:lines}}};
}

test('a late multilingual final is measured once without changing a recovered answer or logging words',async()=>{
  const {streams:pair,create}=streams(),heard=[],late=[];
  const asr=multilingualAsr({
    onResult:e=>{if(e.recognition)heard.push(e.body.result.utterances[0].text);},
    onLateSentence:r=>late.push(r),
  },create);
  await asr.connect();
  const [live,multi]=pair;
  live.onResult(event(line('先',850,{},false)));
  live.onResult(event(line('第一句',1000)));
  multi.onResult(progress(1250));
  const copy=line('PRIVATE',993,{language:'ja-JP'});
  multi.onResult(event({...copy,definite:false}));
  multi.onResult(event(line('unrelated',905)));
  assert.deepEqual(late,[]);
  multi.onResult(event(copy,line('次の質問',2400,{language:'ja-JP'})));
  multi.onResult(event(copy));
  assert.deepEqual(heard,['第一句','次の質問']);
  assert.equal(late.length,1);
  assert.ok(Number.isSafeInteger(late[0].lateMs)&&late[0].lateMs>=0);
  assert.deepEqual(late[0],{lateMs:late[0].lateMs,kind:'foreign'});
  asr.close();
});

test('a skipped sentence is recovered once from the corrected native final, in either arrival order', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const first of ['native','progress']) {
    const {streams:pair,create}=streams(),heard=[];
    const asr=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e);},onDiscard:()=>assert.fail('rescued line expired')},create);
    await asr.connect();
    const [live,multi]=pair;
    const offer=()=>live.onResult(event({...line('你听得懂我讲的话吗？',25341,{lid_lang:'speech_dia_wuu'}),start_time:23372}));
    live.onResult(event({...line('能听得懂我讲的闲话吗',25341,{},false),start_time:23372}));
    multi.onResult(progress(25540));
    if(first==='native')offer();
    assert.equal(heard.length,0);
    multi.onResult(progress(25541));
    if(first==='progress')offer();
    assert.equal(heard.length,1);
    const u=heard[0].body.result.utterances[0];
    assert.deepEqual([u.start_time,u.end_time,u.text,speechLanguage(u.additions)],
      [23372,25341,'你听得懂我讲的话吗？','吴语（含上海话）']);
    assert.equal(heard[0].recognition.recovered,'passed');
    offer();
    multi.onResult(progress(26100,line('late copy',25350,{language:'zh-CN'})));
    t.mock.timers.tick(3000);
    assert.equal(heard.length,1);
    // A missed sentence must not suppress the next one or override another language.
    live.onResult(event({...line('误听',27992),start_time:26002}));
    multi.onResult(progress(28500,{...line('bonjour',27990,{language:'fr-FR'}),start_time:25340}));
    assert.equal(heard.length,2);
    assert.equal(heard[1].body.result.utterances[0].text,'bonjour');
    assert.equal(heard[1].recognition.recovered,undefined);
    asr.close();
  }
});

test('an unpaired final cannot suppress a later, separate caller even if the old language packet is late',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['missing','expired','late','late-after-final','empty','foreign-next','timeout']){
    const {streams:pair,create}=streams(),heard=[],discard=[];
    const asr=multilingualAsr({onResult:e=>{
      if(e.recognition)heard.push([e.body.result.utterances[0].text,e.recognition.recovered]);
    },onDiscard:reason=>discard.push(reason)},create);
    await asr.connect();
    const [live,multi]=pair;
    if(mode==='expired'){
      live.onResult(event(line('旧片段',850,{},false)));
      t.mock.timers.tick(2000);
    }
    live.onResult(event(line('无预览的误听',1002)));
    t.mock.timers.tick(4000);
    assert.deepEqual(heard,[]);
    live.onResult(event({...line('侬好',4522,{},false),start_time:3802}));
    const earlier=progress(1300,line(mode==='empty'?'':'안녕',1000,{language:'ko-KR'}));
    if(['late','empty'].includes(mode))multi.onResult(earlier);
    live.onResult(event({...line('侬好呀。',4802),start_time:3802}));
    if(mode==='late-after-final')multi.onResult(earlier);
    if(mode==='foreign-next')multi.onResult(progress(5300,line('Bonjour',4800,{language:'fr-FR'})));
    if(mode!=='timeout')multi.onResult(progress(5300));
    t.mock.timers.tick(3000);
    multi.onResult(progress(5500,line('迟到的副本',4800,{language:'zh-CN'})));
    const expected=mode.startsWith('late')?[['안녕',undefined]]:[];
    expected.push(mode==='foreign-next'?['Bonjour',undefined]:['侬好呀。',mode==='timeout'?'timeout':'passed']);
    assert.deepEqual(heard,expected,mode);
    assert.deepEqual(discard,mode==='expired'?['missing']:[],mode);
    asr.close();
  }
});

test('keep the split guard when either live interval is close, unknown, or the language result spans both',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [start,corrected,span] of [[1100,1750],[1750,1100],[undefined,1750],[1750,undefined],[1750,1750,true]]){
    const {streams:pair,create}=streams(),heard=[];
    const asr=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e.body.result.utterances[0].text);}},create);
    await asr.connect();
    const [live,multi]=pair;
    live.onResult(event(line('上半句',1002)));
    live.onResult(event({...line('预览',2300,{},false),start_time:start}));
    live.onResult(event({...line('下半句',2602),start_time:corrected}));
    if(span)multi.onResult(progress(3000,line('完整一句',2600,{language:'zh-CN'})));
    else multi.onResult(progress(3000));
    t.mock.timers.tick(3000);
    assert.deepEqual(heard,span?['完整一句']:[]);
    asr.close();
  }
});

test('a regional label seen on Wu speech can be corrected without rewriting Cantonese, Minnan or foreign audio',async()=>{
  const {streams:pair,create}=streams(),heard=[];
  const a=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e.body.result.utterances[0].text);}},create);
  await a.connect();
  let at=0;
  for (const [language,lid_lang] of [['zh-CN','speech_dia_jliu'],['zh-CN','speech_dia_cant'],
    ['zh-CN','speech_dia_nan'],['zh-CN','speech_dia_unknown'],['fr-FR','speech_dia_jliu']]) {
    pair[0].onResult(event({...line('校正',at+1002),start_time:at+25}));
    pair[1].onResult(event({...line('原文',at+1000,{language,lid_lang}),start_time:at}));
    at+=1000;
  }
  assert.deepEqual(heard,['校正','原文','原文','原文','原文']);
  a.close();
});

test('a contradictory bilingual ID can only correct aligned Han-only text for speech, within one packet',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [language,words,second,late,expected] of [
    ['en-US','错误音译。','完整的问句？',7,'完整的问句？'],
    ['en-US','错误音译。','正确的问句？',101,'错误音译。'],
    ['en-US','Hello.','中文',0,'Hello.'],
    ['en-US','试一下 English','中文',0,'试一下 English'],
    ['en-US','原文','English',0,'原文'],
    ['ko-KR','오늘','错误的中文',0,'오늘'],
    ['ja-JP','東京','错误的中文',0,'東京'],
  ]){
    const {streams:pair,create}=streams(),heard=[];
    const a=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e);}},create);
    await a.connect();
    pair[0].onResult(event(line('实时',850,{},false)));
    pair[1].onResult(event(line(words,1000,{language,lid_lang:'speech_dia_wuu'})));
    const conflict=language==='en-US'&&['错误音译。','原文'].includes(words);
    assert.equal(heard.length,conflict?0:1);
    t.mock.timers.tick(late);
    pair[0].onResult(event(line(second,1002)));
    t.mock.timers.tick(3000);
    assert.equal(heard.length,1);
    const u=heard[0].body.result.utterances[0];
    assert.equal(u.text,expected);
    assert.equal(heard[0].recognition.recovered,conflict?'conflict':undefined);
    if(late===7)assert.equal(speechLanguage(u.additions),'吴语（含上海话）');
    a.close();
  }
});

test('an unclassified bilingual ID cannot bypass a same-boundary second pass or authorize its text',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const [preview,late,correction,expected] of [
    [1001,165,'对齐的校正？','对齐的校正？'],
    [1001,165,'English words','原文。'],
    [1001,165,'混合 words','原文。'],
    [1001,221,'迟到的校正','原文。'],
    [870,165,'句尾未对齐','原文。'],
  ]) {
    const {streams:pair,create}=streams(),heard=[];
    const a=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e);}},create);
    await a.connect();
    pair[0].onResult(event(line('实时',preview,{},false)));
    pair[1].onResult(event(line('原文。',1000,{language:'en-US',lid_lang:'others'})));
    assert.equal(heard.length,0);
    t.mock.timers.tick(late);
    pair[0].onResult(event(line(correction,1001)));
    t.mock.timers.tick(2000);
    assert.equal(heard.length,1);
    assert.equal(heard[0].body.result.utterances[0].text,expected);
    assert.equal(heard[0].recognition.recovered,'conflict');
    assert.equal(heard[0].recognition.corrected,expected===correction);
    assert.equal(speechLanguage(heard[0].body.result.utterances[0].additions),undefined);
    a.close();
  }
});

test('ordinary English, mixed text and third languages keep immediate priority without a specific dialect',async()=>{
  for(const [language,words] of [['en-US','Where to?'],['en-US','123'],['en-US','去 B 楼'],['ja-JP','東京'],['fr-FR','Paris']]){
    const {streams:pair,create}=streams(),heard=[];
    const a=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e);}},create);
    await a.connect();
    pair[0].onResult(event(line('实时',1001,{},false)));
    pair[1].onResult(event(line(words,1000,{language,lid_lang:'others'})));
    assert.equal(heard.length,1);
    pair[0].onResult(event(line('不相关的校正',1001)));
    assert.deepEqual(heard.map(x=>x.body.result.utterances[0].text),[words]);
    assert.equal(heard[0].recognition.recovered,undefined);
    a.close();
  }
});

test('a native final close to partial expiry still gets one bounded wait for language detection',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {streams:pair,create}=streams(),heard=[];
  const a=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e);},onDiscard:()=>assert.fail('lost completed speech')},create);
  await a.connect();
  pair[0].onResult(event(line('实时',820,{},false)));
  t.mock.timers.tick(1500);
  pair[0].onResult(event(line('完整问句',1002)));
  t.mock.timers.tick(799);
  assert.equal(heard.length,0);
  t.mock.timers.tick(1);
  assert.equal(heard.length,1);
  assert.equal(heard[0].recognition.recovered,'timeout');
  a.close();
});

test('an advanced clock cannot recover the first half of a split native packet',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {streams:pair,create}=streams(),heard=[];
  const a=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e);}},create);
  await a.connect();
  pair[0].onResult(event(line('半句',820,{},false)));
  pair[1].onResult(progress(2400));
  pair[0].onResult(event(line('上半句',1002),{...line('下半句',1780),start_time:1002}));
  t.mock.timers.tick(900);
  assert.equal(heard.length,0);
  pair[1].onResult(event(line('完整一句',1780,{language:'zh-CN'})));
  assert.deepEqual(heard.map(e=>e.body.result.utterances[0].text),['完整一句']);
  a.close();
});

test('foreign wording in the same packet takes precedence over the audio progress watermark',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {streams:pair,create}=streams(),heard=[];
  const a=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e);}},create);
  await a.connect();
  pair[0].onResult(event(line('错误',810,{},false),line('打开导航',1002)));
  pair[1].onResult(progress(1850,line('어떤 계절인가요?',1000,{language:'ko-KR',lid_lang:'speech_dia_nan'})));
  t.mock.timers.tick(4000);
  assert.equal(heard.length,1);
  assert.equal(heard[0].body.result.utterances[0].text,'어떤 계절인가요?');
  assert.equal(heard[0].recognition.recovered,undefined);
  a.close();
});

test('a stalled sentence socket can only recover an intact final belonging to the open turn',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['timeout','late-foreign','newer','partial','split','empty','closed','expired','orphan']){
    const {streams:pair,create}=streams(),heard=[];
    const a=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e);}},create);
    await a.connect();
    const [live,multi]=pair;
    if(mode!=='orphan')live.onResult(event(line('片段',850,{},false)));
    if(mode==='expired')t.mock.timers.tick(2000);
    if(mode!=='partial')live.onResult(event(line('终稿',1002)));
    if(mode==='split')live.onResult(event({...line('下半截',1720),start_time:1002}));
    if(mode==='newer')live.onResult(event({...line('继续',1580,{},false),start_time:1002}));
    if(mode==='closed')a.close();
    t.mock.timers.tick(799);
    assert.equal(heard.length,0);
    if(mode==='late-foreign')multi.onResult(event(line('Quelle heure ?',1000,{language:'fr-FR'})));
    if(mode==='empty')multi.onResult(event(line('',1000)));
    t.mock.timers.tick(3000);
    if(mode==='timeout'||mode==='empty'){
      assert.equal(heard.length,1);
      assert.equal(heard[0].recognition.recovered,mode);
      assert.equal(heard[0].body.result.utterances[0].text,'终稿');
    }else if(mode==='late-foreign'){
      assert.equal(heard.length,1);
      assert.equal(heard[0].body.result.utterances[0].text,'Quelle heure ?');
    }else assert.equal(heard.length,0,mode);
    a.close();
  }
});

test('an empty sentence waits for an aligned final only, never reinterprets an identified foreign rejection',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const lang of [undefined,'zh-CN','ko-KR']){
    const {streams:pair,create}=streams(),heard=[];
    const a=multilingualAsr({onResult:e=>{if(e.recognition)heard.push(e);}},create);
    await a.connect();
    pair[0].onResult(event(line('听见',840,{},false)));
    pair[1].onResult(event(line('',1000,{language:lang})));
    pair[0].onResult(event(line('听得见吗',1002)));
    t.mock.timers.tick(2300);
    assert.equal(heard.length,lang==='ko-KR'?0:1);
    if(heard.length)assert.equal(heard[0].recognition.recovered,'empty');
    a.close();
  }
});

test('five missed sentences then two after redial and one after an unpaired final never adopt a tool draft or duplicate a late sentence',async t=>{
  for(const total of [5,2,1]){
    let clock=0;
    const {streams:pair,create}=streams(),requests=[],heard=[],audio=[],diag=[],calls=[],boards=[];
    const bridge=new UltraVoiceBridge({tools:[{name:'mock_action'}],inputSampleRate:16000,wordless:'drop',
      onTranscript:(role,text,final,_,meta)=>{if(role==='user'&&final)heard.push({text,meta});},
      onDiagnostic:e=>diag.push(e),onAudio:b=>audio.push(b),onToolCall:c=>calls.push(c),onBoardNotes:b=>boards.push(b)},
    {multilingual:true,createAsr:create,speculateMs:1,now:()=>clock,
      chat:async function* (opts) {
        requests.push(opts);
        if(opts.tools.length===0)yield {type:'text',text:'听得见。〔一张图〕'};
        yield {type:'tools',calls:[{id:'bad',name:'mock_action',arguments:'{}'}]};
      },speak:async (_,o)=>o.onPcm(Buffer.alloc(960))});
    await bridge.connect();
    t.after(()=>bridge.close());
    const offset=total===1?1200:0;
    if(offset){
      bridge.sendAudio(pcm(vowel(0.5,-26,150)));
      bridge.sendAudio(Buffer.alloc(32000*.7));
      pair[0].onResult(event(line('无预览的误听',700)));
      pair[1].onResult(progress(1200));
      assert.deepEqual(requests,[]);
    }
    for(let i=0;i<total;i++){
      clock+=4200;
      const begin=offset+i*1200, text='第'+i+'次问题？';
      bridge.sendAudio(pcm(vowel(0.5,-26,150)));
      bridge.sendAudio(Buffer.alloc(32000*.7));
      pair[0].onResult(event({...line(text,begin+500,{},false),start_time:begin}));
      await delay(6);
      pair[0].onResult(event({...line(text,begin+700,{lid_lang:'speech_dia_wuu'}),start_time:begin}));
      pair[1].onResult(progress(begin+1200));
      pair[1].onResult(event(line('迟来的错字',begin+701,{language:'zh-CN'})));
      await delay(10);
      assert.equal(heard.length,i+1);
      assert.equal(heard[i].meta.asrRecovered,true);
      assert.equal(heard[i].text,text);
      assert.equal(requests.at(-1).tools.length,0);
      assert.equal(requests.at(-1).messages.findLast(m=>m.role==='user').content,text);
      assert.match(JSON.stringify(requests.at(-1).messages),/上海话/);
      assert.equal(audio.length,i+1);
    }
    assert.equal(diag.filter(e=>e.stage==='ultra-input'&&e.asrRecovered==='passed').length,total);
    assert.ok(requests.some(r=>r.tools.length && r.signal.aborted));
    assert.doesNotMatch(JSON.stringify(requests.map(r=>r.messages)),/无预览的误听/);
    assert.deepEqual(calls,[]);
    assert.deepEqual(boards,[]);
    assert.equal(bridge.lastUserText(),null);
    assert.doesNotMatch(JSON.stringify(bridge.recentTurns()),/次问题/);
    assert.doesNotMatch(JSON.stringify(bridge.messagesWith({role:'user',content:'下一题'})),/次问题/);
    bridge.close();
  }
});

test('missing language confirmation cannot turn silence into a response',async()=>{
  const {streams:pair,create}=streams(),diag=[];
  const bridge=new UltraVoiceBridge({tools:[],inputSampleRate:16000,wordless:'drop',
    onDiagnostic:e=>diag.push(e),onAudio:()=>assert.fail('noise spoke')},
  {multilingual:true,createAsr:create,speculateMs:0,chat:()=>assert.fail('noise asked'),speak:async()=>{}});
  await bridge.connect();
  bridge.sendAudio(Buffer.alloc(32000));
  pair[0].onResult(event(line('声音',300,{},false),line('噪音',520)));
  pair[1].onResult(progress(1000));
  assert.equal(diag.find(e=>e.stage==='ultra-input').recognized,false);
  assert.equal(bridge.input,null);
  bridge.close();
});
