import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import {SEEDUPLEX_VOICES} from '../seeduplex-realtime-provider.mjs';
import {createSeed3Speech} from './seed3-speech.mjs';
import {createUltraSpeech, UltraVoiceBridge} from './ultra-voice-provider.mjs';

const audio = (...bytes) => ({event:'audio',audio:Buffer.from(bytes).toString('base64')});
const final = reason => ({event:'final',is_final:true,reason:'TTS_STREAM_FINAL_REASON_' + reason});
const body = (...frames) => new Response(frames.map(f=>JSON.stringify(f)).join('\n'));
const json = options => JSON.parse(options.body);
const ready = {event:'ready'};
const reply = () => body(ready,audio(1,2),final('CLOSED'));

function socketHarness() {
  const sockets = [];
  function createWebSocket(url, options) {
    const socket = Object.assign(new EventEmitter(), {url,options,readyState:0, sent:[],
      open() { this.readyState = 1; this.emit('open'); },
      message(frame) { this.emit('message', Buffer.from(JSON.stringify(frame))); },
      send(data) { this.sent.push(JSON.parse(data)); },
      close() { this.readyState = 3; this.emit('close'); },
      terminate() { this.close(); }});
    sockets.push(socket);
    return socket;
  }
  return {sockets,createWebSocket};
}

function trial({transport = 'ws', speaker = SEEDUPLEX_VOICES.xiaohe, ...opts} = {}) {
  const {sockets,createWebSocket} = socketHarness();
  const reports = [], pcm = [], old = [];
  const service = createSeed3Speech({apiKey:'example',transport,createWebSocket,...opts});
  const forReply = service.forVoice(speaker, async (text, params) => {
    old.push([text,params.language]); params.onPcm(Buffer.from([7,8]));
  }, e => reports.push(e));
  function start() {
    const controller = new AbortController();
    const session = forReply({signal:controller.signal});
    return {prepare:session.prepare,send:(text, opts={})=>session.speak(text,{render:text, onPcm:bytes=>pcm.push(bytes),...opts}),
      close:session.close,abort:()=>controller.abort()};
  }
  return {start, sockets,reports,pcm,old,warm:forReply.warm,release:forReply.release};
}

test('Seed 3 is opt-in and the voice map never passes arbitrary IDs to the vendor',async()=>{
  assert.equal(createSeed3Speech({apiKey:'example'}),null);
  assert.equal(createSeed3Speech({transport:'ws'}),null);
  const t = trial({speaker:SEEDUPLEX_VOICES.vv});
  const r = t.start();
  await r.send('Hi!',{render:'[happy]Hi!',language:'en'});
  r.close();
  assert.deepEqual(t.old,[['Hi!','en']]);
  assert.equal(t.sockets.length,0);
  assert.equal(t.reports[0].reason,'voice');
});

test('ws overlaps setup, waits for ready, flushes per clause and isolates response context',async()=>{
  const t = trial();
  const r = t.start(), [ws] = t.sockets;
  assert.match(ws.url,/multi_female_xiaohe_taiwan_v3_uranus_bigtts\/streaming-input$/u);
  assert.equal(ws.options.headers['X-Api-Key'],'example');
  const spoken = r.send('先说第一句。',{render:'[excited]先说第一句。'});
  assert.deepEqual(ws.sent,[]);
  ws.open();
  const [init] = ws.sent;
  assert.equal(init.event,'init');
  assert.equal(init.model_id,'doubao-seed-tts-3.0');
  assert.deepEqual(init.output_format,{format:'pcm',sample_rate:24000});
  assert.equal(init.enable_inline_tag,true);
  ws.message(ready);
  assert.deepEqual(ws.sent.slice(1),[{event:'text',content:'[excited]先说第一句。'},{event:'flush'}]);
  ws.message(audio(1,2,3));
  ws.message(audio(4));
  ws.message(final('FLUSHED'));
  await spoken;
  const second = r.send('再说第二句。');
  ws.message(audio(5,6)); ws.message(final('FLUSHED')); await second;
  assert.equal(ws.sent.filter(f=>f.event==='init').length,1);
  assert.deepEqual(Buffer.concat(t.pcm),Buffer.from([1,2,3,4,5,6]));
  assert.ok(t.pcm.every(c=>c.length%2===0));
  assert.equal(t.reports[0].expressive,true);
  const change = r.send('なに？',{language:'ja'});
  assert.equal(ws.sent.at(-1).event,'close');
  const ja = t.sockets[1]; ja.open();ja.message(ready);ja.message(audio(7,8));ja.message(final('FLUSHED'));await change;
  assert.equal(ja.sent[0].language_code,'ja');
  assert.equal(ja.sent[0].session_id,init.session_id);
  r.close();
  const next = t.start(), third = next.send('下一轮。');
  t.sockets[2].open();
  assert.notEqual(t.sockets[2].sent[0].session_id,init.session_id);
  next.abort(); await assert.rejects(third);
  assert.deepEqual(t.old,[]);
});

test('an interrupt drops unsent/late samples, does not retry or synthesize on another voice', async()=>{
  for (const phase of ['connecting','playing']) {
    const t = trial();
    const r = t.start(), [ws] = t.sockets;
    const promise = r.send('没有说完的句子。');
    if (phase === 'playing') { ws.open(); ws.message(ready); ws.message(audio(1,2)); }
    r.abort();
    ws.message(audio(3,4));
    await assert.rejects(promise);
    assert.equal(ws.readyState,3);
    if (phase==='playing') assert.equal(ws.sent.at(-1).event,'interrupt');
    assert.equal(t.pcm.length, phase==='playing'?1:0);
    assert.equal(t.old.length,0);
  }
});

test('negotiates the first language before a clause is complete, with no speech on an empty draft',async()=>{
  const t=trial(), r=t.start(), ws=t.sockets[0];
  r.prepare('ko');
  ws.open();
  ws.message(ready);
  assert.equal(ws.sent[0].language_code,'ko');
  assert.equal(ws.sent.length,1);
  const p=r.send('안녕하세요.',{language:'ko'});
  ws.message(audio(1,2)); ws.message(final('FLUSHED'));
  await p;
  assert.deepEqual(ws.sent.map(f=>f.event),['init','text','flush']);
  r.close();
  const muted=t.start();
  muted.prepare('ja');
  muted.abort();
  t.sockets[1].open();
  assert.equal(t.sockets[1].sent.length,0);
  assert.equal(t.sockets[1].readyState,3);
});

test('standby socket sends no text, is reused once, and cannot outlive the call',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const a=trial();
  a.warm();a.warm();
  assert.equal(a.sockets.length,1);
  const [ws]=a.sockets;
  ws.open();
  assert.deepEqual(ws.sent,[]);
  const r=a.start();
  t.mock.timers.tick(12000);
  const p=r.send('嗨！');
  ws.message(ready);ws.message(audio(1,2));ws.message(final('FLUSHED'));
  await p;r.close();
  assert.equal(a.sockets.length,1);
  a.warm();
  t.mock.timers.tick(12000);
  assert.equal(a.sockets[1].readyState,3);
  a.warm();a.release();
  assert.equal(a.sockets[2].readyState,3);
  const b=trial();
  b.warm();
  b.sockets[0].emit('unexpected-response',{}, {statusCode:403,resume(){}});
  b.warm();
  const s=b.start();
  await s.send('你好');
  s.close();
  assert.equal(b.sockets.length,1);
  assert.equal(b.reports.at(-1).reason,'denied');
});

test('a provider denied during init falls back once, an empty fallback cannot be counted as speech',async()=>{
  const t=trial(), r=t.start(), ws=t.sockets[0];
  ws.open();r.prepare('fr');
  ws.message({event:'error',error:{code:'forbidden'}});
  await r.send('Bonjour.',{language:'fr',render:'[happy]Bonjour.'});
  r.close();
  const next=t.start();
  await next.send('嗨！');
  next.close();
  assert.equal(t.sockets.length,1);
  assert.equal(t.reports[0].requestedExpression,true);
  assert.equal(t.reports[1].expressive,false);
  const silent=createSeed3Speech({apiKey:'example',transport:'http',fetchImpl:async()=>new Response('',{status:403})});
  const test=silent.forVoice(SEEDUPLEX_VOICES.xiaohe,async()=>{})({signal:new AbortController().signal});
  await assert.rejects(test.speak('试一下。',{}),/no audio/);
  test.close();
});

test('bound connection delay after text is available, never race an accepted clause or replay it',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const a=trial(), r=a.start(), slow=a.sockets[0];
  const p=r.send('早上好！');
  t.mock.timers.tick(350);
  await p;
  slow.open();slow.message(ready);
  assert.deepEqual(slow.sent,[]);
  assert.equal(a.reports[0].reason,'setup-timeout');
  assert.equal(a.old.length,1);
  r.close();
  const next=a.start(), ws=a.sockets[1], accepted=next.send('晚上好！');
  ws.open();ws.message(ready);
  t.mock.timers.tick(500);
  ws.message(audio(1,2));ws.message(final('FLUSHED'));
  await accepted;
  const switched=next.send('Bonjour !',{language:'fr'});
  t.mock.timers.tick(600);
  const fr=a.sockets[2];
  fr.open();fr.message(ready);fr.message(audio(3,4));fr.message(final('FLUSHED'));
  await switched;
  assert.equal(a.old.length,1);
  next.close();
});

test('a denied handshake uses only clean text and disables further attempts for that call',async()=>{
  const t = trial();
  const r = t.start();
  t.sockets[0].emit('unexpected-response',{}, {statusCode:403,resume(){}});
  await r.send('你好。',{render:'[chuckles]你好。',language:'zh-CN-x-shanghai'});
  r.close();
  const next = t.start();
  await next.send('続けて。',{language:'ja'});
  next.close();
  assert.equal(t.sockets.length,1);
  assert.equal(t.reports[0].reason,'denied');
  assert.deepEqual(t.old,[['你好。','zh-CN-x-shanghai'],['続けて。','ja']]);
});

test('HTTP parses fragmented JSONL, shares context within this reply and checks completion', async()=>{
  const requests = [];
  const t = trial({transport:'http',speaker:SEEDUPLEX_VOICES.yunzhou,fetchImpl:async (url,opts)=>{
    assert.match(url,/multi_male_m191_v3_uranus_bigtts\/streaming$/u);
    requests.push(json(opts));
    const encoded = Buffer.from([ready,audio(1),{event:'alignment',text:'测试'},audio(2,3,4),final('CLOSED')].map(f=>JSON.stringify(f)).join('\r\n'));
    return new Response(new ReadableStream({start(controller){
      for (const b of encoded) controller.enqueue(Uint8Array.of(b)); controller.close();
    }}));
  }});
  const r = t.start();
  await r.send('早晨。',{language:'yue'});
  await r.send('好呀。',{language:'yue'});
  r.close();
  assert.equal(requests[0].session_id,requests[1].session_id);
  assert.equal(requests[0].voice_settings.fidelity_boost,false);
  assert.equal(requests[0].voice_settings.dialect_boost,true);
  assert.match(requests[0].voice_settings.instructions[0],/粤语/u);
  assert.equal(requests[0].language_code,'yue');
  assert.equal(Buffer.concat(t.pcm).length,8);
  for(const f of [body(ready,audio(1,2)),body(ready,audio(1,2,3),final('CLOSED')),body(ready,audio(1,2),{event:'error'})]){
    const partial = trial({transport:'http',fetchImpl:async()=>f});
    await assert.rejects(partial.start().send('abc'),/incomplete/);
    assert.equal(partial.old.length,0);
  }
});

test('HTTP fallback before first PCM, never after an abort',async()=>{
  for (const f of [new Response('',{status:403}),body({event:'error'}),body(final('CLOSED'))]) {
    const t = trial({transport:'http',fetchImpl:async()=>f});
    await t.start().send('test');
    assert.equal(t.old.length,1);
    assert.equal(t.reports[0].stage,'ultra-tts-fallback');
  }
  const a = trial({transport:'http',fetchImpl:async(_,options)=>new Promise((_,reject)=>{
    options.signal.addEventListener('abort',()=>reject(Error('closed')));
  })});
  const r = a.start(), pending = r.send('test'); r.abort();
  await assert.rejects(pending);
  assert.equal(a.old.length,0);
});

test('legacy wire is unchanged by default and uses v2 additions only for requested fallback speech', async()=>{
  const calls = [];
  const speak = createUltraSpeech({apiKey:'example', fetchImpl:async (_,options)=>{
    calls.push(json(options).req_params); return body({code:0,data:'AQI='});
  }});
  for (const language of [undefined,'zh-CN-x-shanghai','yue','ja','auto']) await speak('test',{language,speaker:SEEDUPLEX_VOICES.xiaohe,onPcm(){}});
  assert.deepEqual(calls.map(c=>c.additions&&JSON.parse(c.additions)),[undefined,
    {explicit_dialect:'shanghai'},{explicit_dialect:'yue'},{explicit_language:'ja'},{enable_auto_language_recognition:true}]);
});

test('legacy padding removal preserves attacks, all-quiet packets, pauses and explicit dialects',async()=>{
  const pad=Buffer.alloc(140*48), word=Buffer.alloc(80*48,2), phrase=Buffer.concat([pad,word]);
  const api=createSeed3Speech({transport:'ws',apiKey:'example'});
  const soft=Buffer.alloc(80*48);
  for (let i=0;i<soft.length;i+=2) soft.writeInt16LE(Math.round(80*Math.sin(i/24)),i);
  for(const [pcm,language,trim] of [[phrase,'auto',90],[pad,'auto',0],[word,'auto',0],[phrase,'yue',0],
    [Buffer.concat([pad,soft,word]),'auto',90],[Buffer.concat([soft,word]),'auto',0]]) {
    const begin=api.forVoice(SEEDUPLEX_VOICES.vv,async(_,o)=>{o.onPcm(pcm);o.onPcm(phrase);});
    const session=begin({signal:new AbortController().signal});
    const out=[], opts={language,onPcm:bytes=>out.push(bytes)};
    await session.speak('一。',opts);
    await session.speak('二。',opts);
    session.close();
    assert.deepEqual(out,[pcm.subarray(trim*48),phrase,pcm,phrase]);
  }
});

async function call(chunks,{fetchImpl, floor, tools=[]}={}) {
  const requests=[], transcript=[], board=[], audio=[], events=[], history=[], toolCalls=[];
  const speech3=createSeed3Speech({apiKey:'example',transport:'http',fetchImpl:async (url,options)=>{
    requests.push(json(options)); return fetchImpl?.(url,options) ?? reply();
  }});
  const bridge = new UltraVoiceBridge({tools, onAudio: pcm=>audio.push(pcm),
    onTranscript:(role,text)=>transcript.push({role,text}),onBoardNotes: n=>board.push(n),
    onToolCall:c=>toolCalls.push(c),onFloorAnswer:floor,onResponseDone:e=>events.push(e)},
    {speech3,chat:async function*({messages}){
      history.push(messages);for(const chunk of chunks) yield typeof chunk==='string'?{type:'text',text:chunk}:chunk;
    },speak:async()=>{throw Error('unexpected fallback');},createAsr:()=>({connect:async()=>{},close(){}})});
  await bridge.connect(); bridge.history.push({role:'user', content:'试试看。'});
  await bridge.runTurn({speechEnd:1,floor:!!floor}); await tick();
  const result={requests,transcript,board,audio,events,history:bridge.history,toolCalls,messages:history};
  bridge.close();
  return result;
}

test('split emotion and language controls never reach captions, memory, board, or tools', async()=>{
  const text='[lang:shanghai][chuckles]侬好呀！〔photo：街道〕[lang:ja][happy]こんにちは。〔photo：花〕[lang:zh]说回普通话。';
  for (const chunks of [[text],Array.from(text)]) {
    const r = await call(chunks);
    assert.deepEqual(r.requests.map(q=>q.language_code),['zh-CN-x-shanghai','ja','zh']);
    assert.match(r.requests[0].voice_settings.instructions[0],/上海话/u);
    assert.ok(!r.requests[1].voice_settings.dialect_boost && !r.requests[2].voice_settings.dialect_boost);
    assert.deepEqual(r.requests.map(q=>q.text),['[chuckles]侬好呀！','[happy]こんにちは。','说回普通话。']);
    assert.equal(r.history.at(-1).content,'侬好呀！こんにちは。说回普通话。');
    assert.equal(r.transcript.at(-1).text,r.history.at(-1).content);
    assert.ok(!/lang:|chuckles|happy/u.test(JSON.stringify([r.transcript,r.board,r.history])));
    assert.equal(r.board.at(-1).lines[0].say,'侬好呀！');
    assert.equal(r.audio.length,3);
    assert.ok(!r.toolCalls.length);
  }
});

test('a voice tag alone cannot claim the floor, count toward a clause, or escape into visible text',async()=>{
  const verdicts=[];
  const r=await call(['[sur','prised]','-'],{floor:v=>verdicts.push(v)});
  assert.deepEqual(verdicts,[false]);assert.deepEqual(r.requests,[]);
  const b=await call(['[happy]嗯，','好呀！〔photo：[sighs]甲〕[lang:invalid]','再来一句。','[chuck']);
  assert.deepEqual(b.requests.map(q=>q.text),['[happy]嗯，好呀！','再来一句。']);
  assert.ok(!JSON.stringify(b.transcript).includes('chuck'));
  assert.equal(b.requests[1].language_code,'auto');
});

test('partial synthesis failure retires remaining pieces without replay',async()=>{
  const r=await call(['[happy]第一句。第二句非常长所以需要分句。第三句也比较长所以需要分句。'],
    {fetchImpl:async()=>body(audio(3,4),{event:'error'})});
  assert.equal(r.requests.length,1);
  assert.equal(r.audio.length,1);
  assert.equal(r.history.findLast(m=>m.role==='assistant').content,'第一句。');
  assert.equal(r.events.at(-1).status,'failed');
});

test('link targets and controls do not leak across text packets or collapse word boundaries',async()=>{
  const original='[lang:fr][excited]Bonjour ! Voici [un exemple](https://example.org/page(foo)). Très bien. [lang:ko] 안녕하세요.';
  const expected='Bonjour ! Voici un exemple. Très bien. 안녕하세요.';
  for(const pieces of [[original],Array.from(original)]) {
    const r=await call(pieces);
    assert.equal(r.transcript.at(-1).text,expected);
    assert.equal(r.history.at(-1).content,expected);
    assert.equal(r.requests[0].language_code,'fr');
    assert.equal(r.requests.at(-1).language_code,'ko');
    assert.ok(!JSON.stringify(r.requests).includes('example.org'));
  }
});

test('tool arguments are never interpreted as expression controls',async()=>{
  const args={query:'[lang:ja] [whispering] [example]'};
  const r=await call(['[happy]好呀。',{type:'tools',calls:[{id:'1',name:'search',arguments:JSON.stringify(args)}]}]);
  assert.deepEqual(r.toolCalls,[{callId:'1',name:'search',args}]);
  assert.deepEqual(r.requests.map(q=>q.text),['[happy]好呀。']);
  assert.equal(r.history.at(-1).tool_calls[0].function.arguments,JSON.stringify(args));
});
