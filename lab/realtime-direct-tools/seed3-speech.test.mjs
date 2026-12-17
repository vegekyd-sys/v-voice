import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import OpusScript from 'opusscript';
import {SEEDUPLEX_VOICES} from '../seeduplex-realtime-provider.mjs';
import {createSeed3Speech, seed3Routes} from './seed3-speech.mjs';
import {seed3OpusSink} from './seed3-ogg.mjs';
import {languageHint, pronunciation} from './seed3-expression.mjs';
import {createSpeechChunker, createUltraSpeech, UltraVoiceBridge} from './ultra-voice-provider.mjs';

const audio = (...bytes) => ({event:'audio',audio:Buffer.from(bytes).toString('base64')});
const final = reason => ({event:'final',is_final:true,reason:'TTS_STREAM_FINAL_REASON_' + reason});
const body = (...frames) => new Response(frames.map(f=>JSON.stringify(f)).join('\n'));
const json = options => JSON.parse(options.body);
const ready = {event:'ready'};
const reply = () => body(ready,audio(1,2),final('CLOSED'));

function opusFixture() {
  const header = Buffer.from('4f707573486561640101380180bb0000000000','hex');
  const page = (seq,flags,granule,...packets) => {
    const sizes=[];
    for (const packet of packets) {
      let n=packet.length;
      while (n>=255) { sizes.push(255); n-=255; }
      sizes.push(n);
    }
    const head=Buffer.alloc(27);
    head.write('OggS');head[5]=flags;
    head.writeBigUInt64LE(BigInt(granule),6);
    head.writeUInt32LE(7,14);head.writeUInt32LE(seq,18);
    head[26]=sizes.length;
    return Buffer.concat([head,Buffer.from(sizes),...packets]);
  };
  const enc=new OpusScript(24000,1,OpusScript.Application.AUDIO);
  enc.setBitrate(128000);
  const wave=Buffer.alloc(960);
  for (let i=0;i<480;i++) wave.writeInt16LE(Math.round(Math.sin(i*0.12)*16000),i*2);
  const packets=[1,2,3].map(()=>enc.encode(wave,480));
  enc.delete();
  assert.ok(packets[0].length>=255);
  return [page(0,2,0,header),page(1,0,0,Buffer.from('OpusTags')),page(2,0,960,packets[0]),page(3,4,2640,...packets.slice(1))];
}

test('Seed 3 Ogg pages cross events, preserve one decoder per clause and trim both edges at 24 kHz',()=>{
  const pages=opusFixture(), b=Buffer.concat(pages);
  const outputs=[];
  for(const step of [1,7,b.length]) {
    const parts=[],sink=seed3OpusSink(pcm=>parts.push(pcm));
    try {
      for(let at=0;at<b.length;at+=step) sink.write(b.subarray(at,at+step).toString('base64'));
      sink.finish();
      outputs.push(Buffer.concat(parts));
    } finally {sink.close();}
  }
  for(const out of outputs) {
    assert.equal(out.length,2640-312);
    assert.ok(out.some(byte=>byte));
    assert.deepEqual(out,outputs[0]);
  }
});

test('truncated, reordered, stereo and cross-stream Ogg pages never silently complete',()=>{
  const [head,tags,first,end]=opusFixture();
  const stereo=Buffer.from(head);stereo[37]=2;
  const other=Buffer.from(end);other.writeUInt32LE(8,14);
  for(const pages of [[head,tags,first],[head,tags,end],[head,tags,first,end.subarray(0,-1)],
    [stereo,tags,first,end],[head,tags,first,other],[head,tags,first,first,end],[head,tags,first,end,head]]) {
    const sink=seed3OpusSink(()=>{});
    try {
      assert.throws(()=>{sink.write(Buffer.concat(pages).toString('base64'));sink.finish();},/Seed3/);
    } finally {sink.close();}
  }
});

test('WS Opus resets on each flush and only counts real decoded samples as Seed 3 output',async()=>{
  const a=trial({opus:true}), r=a.start(), ws=a.sockets[0];
  ws.open();
  r.prepare('ja');ws.message(ready);
  assert.deepEqual(ws.sent[0].output_format,{format:'ogg_opus',sample_rate:48000,bit_rate:64000});
  const [head,tags,first,end]=opusFixture();
  for(const text of ['おはよう。','今日は晴れです。']){
    const p=r.send(text,{language:'ja'});
    ws.message(audio(...head));ws.message(audio(...tags));
    ws.message(audio(...first));ws.message(audio(...end));ws.message(final('FLUSHED'));
    await p;
  }
  r.close();
  assert.deepEqual(a.pcm.map(b=>b.length),[648,1680,648,1680]);
  assert.deepEqual(a.reports.map(x=>x.stage),['ultra-tts-seed3','ultra-tts-seed3']);
  assert.equal(a.old.length,0);
});

test('HTTP and WS use the same Opus format and the phone still receives 24 kHz PCM', async()=>{
  const [head,tags,first,end]=opusFixture();
  const t=trial({transport:'http',opus:true,fetchImpl:async(_,opts)=>{
    assert.deepEqual(json(opts).output_format,{format:'ogg_opus',sample_rate:48000,bit_rate:64000});
    return body(ready,audio(...head,...tags,...first),audio(...end),final('CLOSED'));
  }});
  const r=t.start();
  await r.send('早安。');r.close();
  assert.deepEqual(t.pcm.map(b=>b.length),[648,1680]);
  assert.deepEqual(t.old,[]);
});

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
  const service = createSeed3Speech({apiKey:'example',transport,createWebSocket,opus:false,...opts});
  const forReply = service.forVoice(speaker, async (text, params) => {
    old.push([text,params.language]); params.onPcm(Buffer.from([7,8]));
  }, e => reports.push(e));
  function start(canContinue,speechRate) {
    const controller = new AbortController();
    const session = forReply({signal:controller.signal,canContinue,speechRate});
    return {prepare:session.prepare,anticipate:session.anticipate,send:(text, opts={})=>session.speak(text,{render:text, onPcm:bytes=>pcm.push(bytes),...opts}),
      close:session.close,abort:()=>controller.abort()};
  }
  return {start, sockets,reports,pcm,old,warm:forReply.warm,prime:forReply.prime,release:forReply.release,discard:forReply.discard};
}

test('Seed 3 prefers recent fast edges only among current OS DNS answers',async()=>{
  const host='voice.example.test';
  const a={address:'192.0.2.1',family:4},b={address:'192.0.2.2',family:4},c={address:'192.0.2.3',family:4};
  const v6={address:'2001:db8::1',family:6};
  let addresses=[a,b,c], now=0, calls=0, failure;
  const routes=seed3Routes((name,options,cb)=>{
    assert.equal(name,host);
    assert.deepEqual(options,{all:true,hints:32});
    calls++;
    cb(failure,addresses);
  },()=>now);
  const read=(all=true,avoid)=>new Promise((resolve,reject)=>routes.lookup(host,{all,hints:32},(error,result,family)=>{
    if(error) return reject(error);
    resolve(all?result:{address:result,family});
  },avoid));
  assert.deepEqual(await read(),[a,b,c]);
  routes.record(a.address,1500);
  routes.record(c.address,240);
  assert.deepEqual(await read(),[c,b,a]);
  assert.deepEqual(addresses,[a,b,c]);
  assert.deepEqual(await read(false),c);
  assert.deepEqual(await read(true,{address:c.address}),[c,b,a]);
  addresses=[c];
  assert.deepEqual(await read(false,{address:c.address}),c);
  addresses=[a,b];
  assert.deepEqual(await read(),[b,a]);
  addresses=[v6,a,b,c];
  assert.deepEqual(await read(),addresses);
  now+=60001;
  addresses=[a,b,c];
  assert.deepEqual(await read(),addresses);
  addresses=[];
  await assert.rejects(read(),/no addresses/);
  failure=Error('DNS unavailable');
  await assert.rejects(read(),/DNS unavailable/);
  assert.equal(calls,10);
});

test('WS uses the configured resolver without changing TLS or leaking the connected address into diagnostics',async()=>{
  const a=trial();
  const r=a.start(), ws=a.sockets[0];
  assert.equal(new URL(ws.url).hostname,'voice.cn-beijing.volces.com');
  assert.equal(typeof ws.options.lookup,'function');
  assert.equal(ws.options.rejectUnauthorized,undefined);
  ws.emit('upgrade',{socket:{remoteAddress:'192.0.2.1'}});
  ws.open();r.prepare('auto');ws.message(ready);
  const spoken=r.send('下午好。');
  ws.message(audio(2,3));ws.message(final('FLUSHED'));
  await spoken;r.close();
  assert.ok(!JSON.stringify(a.reports).includes('192.0.2.1'));
});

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

async function completedCallTurn(t) {
  const r=t.start(()=>true), ws=t.sockets.at(-1);
  ws.open();
  const spoken=r.send('你好。');
  ws.message(ready);ws.message(audio(1,2));ws.message(final('FLUSHED'));
  await spoken;
  r.close();
  return ws;
}

test('two eligible caller turns can share one flushed stream, never a pending one',async()=>{
  const t=trial(), ws=await completedCallTurn(t);
  t.warm();t.warm({speaking:true});
  assert.equal(t.sockets.length,2);
  t.sockets[1].open();
  assert.deepEqual(t.sockets[1].sent,[]);
  let eligible=true;
  const next=t.start(()=>eligible);
  next.anticipate('ja');
  const spoken=next.send('又见面了。');
  assert.deepEqual(ws.sent.map(e=>e.event),['init','text','flush','text','flush']);
  assert.equal(t.sockets[1].readyState,3);
  ws.message(audio(3,4));ws.message(final('FLUSHED'));await spoken;
  eligible=false;
  next.close();
  assert.equal(ws.sent.at(-1).event,'close');
  assert.deepEqual(Buffer.concat(t.pcm),Buffer.from([1,2,3,4]));
});

test('a slow standalone reserve starts the expected init and leaves a second path open for a change',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const a=trial(), completed=await completedCallTurn(a);
  a.warm();const first=a.sockets[1];
  const next=a.start(()=>true);
  next.anticipate('ja');
  assert.equal(completed.readyState,3);
  assert.equal(a.sockets.length,3);
  const second=a.sockets[2];
  now=80;second.open();
  now=400;first.open();
  assert.deepEqual(first.sent.map(e=>e.event),['init']);
  assert.equal(first.sent[0].language_code,'ja');
  assert.deepEqual(second.sent,[]);
  const spoken=next.send('Bonjour !',{language:'fr'});
  assert.equal(second.sent[0].language_code,'fr');
  assert.notEqual(second.sent[0].session_id,completed.sent[0].session_id);
  assert.equal(first.readyState,3);
  second.message(ready);second.message(audio(1,2));second.message(final('FLUSHED'));
  await spoken;next.close();a.release();
  assert.deepEqual(a.old,[]);
});

test('a scripted take cannot seed inline controls on a later call turn',async()=>{
  const t=trial(),r=t.start(()=>true),[ws]=t.sockets;
  ws.open();
  const p=r.send('普通讲稿。',{render:undefined});
  ws.message(ready);ws.message(audio(1,2));ws.message(final('FLUSHED'));await p;r.close();
  assert.equal(ws.readyState,3);
  assert.equal(ws.sent[0].enable_inline_tag,false);
});

test('reuse cannot cross a pronunciation switch, scripted reply, or interrupted stream',async()=>{
  for (const kind of ['language','script','interrupt','closed']) {
    const t=trial(), ws=await completedCallTurn(t);
    t.warm();const fresh=t.sockets[1];fresh.open();
    const next=t.start(()=>kind!=='script');
    if (kind==='interrupt') {
      const pending=next.send('再见。');
      ws.message(audio(3,4));next.abort();
      await assert.rejects(pending);
      next.close();
      assert.equal(ws.sent.at(-1).event,'interrupt');
      assert.equal(fresh.readyState,3);
      continue;
    }
    if (kind==='closed') ws.close();
    const spoken=kind==='language'?next.send('こんにちは。',{language:'ja'}):
      next.send('再见。',{render:kind==='script'?undefined:'再见。'});
    assert.equal(ws.readyState,3);
    assert.notEqual(fresh.sent[0].session_id,ws.sent[0].session_id);
    assert.equal(fresh.sent[0].enable_inline_tag,kind!=='script');
    assert.equal(fresh.sent[0].language_code,kind==='language'?'ja':'auto');
    fresh.message(ready);fresh.message(audio(3,4));fresh.message(final('FLUSHED'));
    await spoken; next.close(); t.release();
    assert.deepEqual(t.old,[]);
  }
});

test('retained speech expires separately from an empty standby and ends on clear or hangup',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const kind of ['idle','release','discard']) {
    const a=trial(), ws=await completedCallTurn(a);
    assert.equal(ws.readyState,1);
    a.warm();
    const fresh=a.sockets[1];
    if (kind==='idle') t.mock.timers.tick(8001);
    else a[kind]();
    assert.equal(ws.readyState,3);
    assert.equal(fresh.readyState,kind==='release'?3:0);
    a.release();
    assert.equal(fresh.readyState,3);
  }
});

test('a congested stream can hand off only the next clause to a healthy connection',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const a=trial(), r=a.start(), [ws]=a.sockets;
  const one=r.send('开头。');
  ws.open();ws.message(ready);
  now=100;
  ws.message(audio(1,2));
  assert.equal(a.sockets.length,1);
  now=750;
  ws.message(audio(3,4));
  const backup=a.sockets[1];
  now=800;backup.open();
  ws.message(audio(5,6));
  assert.equal(a.sockets.length,2);
  assert.deepEqual(backup.sent.map(f=>f.event),['init']);
  assert.notEqual(backup.sent[0].session_id,ws.sent[0].session_id);
  backup.message(ready);
  assert.equal(ws.readyState,1);
  assert.equal(backup.sent.length,1);
  ws.message(final('FLUSHED'));await one;
  const two=r.send('后续。');
  assert.deepEqual(ws.sent.map(f=>f.event),['init','text','flush','close']);
  assert.deepEqual(backup.sent.map(f=>f.event),['init','text','flush']);
  assert.equal(backup.sent[1].content,'后续。');
  backup.message(audio(7,8));backup.message(final('FLUSHED'));await two;
  r.close();
  assert.deepEqual(Buffer.concat(a.pcm),Buffer.from([1,2,3,4,5,6,7,8]));
  assert.equal(a.old.length,0);
});

test('after a long gap a confirmed faster path can take over even if both initial handshakes were slow',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  for (const otherRtt of [250,550]) {
    now=0;
    const a=trial();
    a.warm();
    const [primary]=a.sockets;
    primary.ping=()=>{};
    now=1300;primary.open();
    now+=460;primary.emit('pong');
    const r=a.start(),one=r.send('这一句慢了。');
    now+=150;primary.message(ready);
    now+=450;primary.message(audio(1,2));
    now+=6500;primary.message(audio(3,4));
    const backup=a.sockets[1];
    now+=1480;backup.open();
    now+=otherRtt;backup.message(ready);
    assert.equal(backup.sent.length,1);
    assert.equal(primary.readyState,1);
    primary.message(final('FLUSHED'));await one;
    const next=r.send('继续讲下一句。');
    const selected=backup.sent.some(e=>e.event==='text')?backup:primary;
    selected.message(audio(5,6));selected.message(final('FLUSHED'));await next;
    r.close();
    assert.equal(selected===backup,otherRtt===250);
    assert.equal(selected.sent.findLast(e=>e.event==='text').content,'继续讲下一句。');
    assert.equal(a.sockets.flatMap(s=>s.sent).filter(e=>e.event==='text').length,2);
    assert.deepEqual(Buffer.concat(a.pcm),Buffer.from([1,2,3,4,5,6]));
  }
});

test('a rejected or pending backup cannot take the current stream down, or capture the next pronunciation',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  for (const state of ['rejected','pending','different']) {
    const a=trial(),r=a.start(),[ws]=a.sockets;
    const one=r.send('开头。');
    ws.open();ws.message(ready);
    now+=800;ws.message(audio(1,2));
    const backup=a.sockets[1];backup.open();
    if (state==='rejected') backup.message({event:'error',error:{code:'internal_error'}});
    if (state==='different') { backup.message(ready); r.prepare('ja'); }
    ws.message(final('FLUSHED'));await one;
    if (state==='different') {
      const two=r.send('こんにちは。',{language:'ja'});
      const next=a.sockets[2];next.open();
      assert.equal(next.sent[0].language_code,'ja');
      assert.equal(next.sent[0].session_id,ws.sent[0].session_id);
      next.message(ready);next.message(audio(3,4));next.message(final('FLUSHED'));await two;
    } else {
      const two=r.send('后续。');
      assert.equal(ws.sent.at(-2).content,'后续。');
      assert.equal(ws.readyState,1);
      ws.message(audio(3,4));ws.message(final('FLUSHED'));await two;
    }
    r.close();
    assert.deepEqual(backup.sent.map(f=>f.event),['init']);
    assert.deepEqual(Buffer.concat(a.pcm),Buffer.from([1,2,3,4]));
    assert.deepEqual(a.old,[]);
    assert.ok(a.sockets.every(s=>s.readyState===3));
  }
});

test('a stalled request warms an empty backup before any more audio arrives and drops it on interruption',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const a=trial(),r=a.start(),[ws]=a.sockets;
  const p=r.send('这句正在说。');
  ws.open();ws.message(ready);
  t.mock.timers.tick(450);
  assert.equal(a.sockets.length,1);
  t.mock.timers.tick(100);
  assert.equal(a.sockets.length,2);
  const standby=a.sockets[1];standby.open();
  assert.deepEqual(standby.sent.map(f=>f.event),['init']);
  t.mock.timers.tick(500);
  assert.equal(a.sockets.length,2);
  r.abort();
  await assert.rejects(p);
  assert.ok(a.sockets.every(ws=>ws.readyState===3));
  t.mock.timers.tick(12000);
  assert.equal(a.sockets.length,2);
  assert.deepEqual(a.old,[]);
});

test('the caller can replace a stuck empty connection once, never after a reply took it',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let time=0;
  t.mock.method(performance,'now',()=>time);
  const a=trial();
  a.warm({speaking:true});
  const first=a.sockets[0];time=880;first.open();
  time=1010;t.mock.timers.tick(1010);
  assert.equal(a.sockets.length,3);
  assert.equal(a.sockets[1].readyState,3);
  assert.equal(first.readyState,1);
  const best=a.sockets[2];time=1100;best.open();
  const r=a.start();r.prepare('es');
  assert.equal(best.sent[0].language_code,'es');
  assert.equal(first.readyState,3);
  t.mock.timers.tick(10000);
  assert.equal(a.sockets.length,3);
  r.abort();
  const b=trial();
  b.warm({speaking:true});
  const q=b.start();
  t.mock.timers.tick(12000);
  assert.equal(b.sockets.length,2);
  q.abort();
});

test('a slow or not-yet-open backup cannot delay speech or keep an interrupted reply alive',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const a=trial(), r=a.start(), [ws]=a.sockets;
  const one=r.send('开头。');
  ws.open();ws.message(ready);
  now=810;ws.message(audio(1,2));ws.message(final('FLUSHED'));await one;
  const two=r.send('接着说。');
  assert.equal(ws.sent.at(-2).content,'接着说。');
  r.abort();await assert.rejects(two);
  assert.ok(a.sockets.every(s=>s.readyState===3));
  assert.equal(a.sockets.length,2);
  assert.deepEqual(a.sockets[1].sent,[]);
  assert.equal(a.old.length,0);
});

test('a pronunciation change can warm the next transport but keeps text and init in order',async()=>{
  const t=trial(), r=t.start(), [ja]=t.sockets;
  ja.open();
  const one=r.send('こんにちは。',{language:'ja'});
  ja.message(ready);
  r.prepare('fr');r.prepare('fr');
  assert.equal(t.sockets.length,2);
  const fr=t.sockets[1];fr.open();
  assert.deepEqual(fr.sent,[]);
  ja.message(audio(1,2));ja.message(final('FLUSHED'));await one;
  const two=r.send('Bienvenue.',{language:'fr'});
  assert.equal(fr.sent[0].language_code,'fr');
  assert.equal(fr.sent[0].session_id,ja.sent[0].session_id);
  fr.message(ready);fr.message(audio(3,4));fr.message(final('FLUSHED'));
  await two;
  r.close();
  assert.deepEqual(Buffer.concat(t.pcm),Buffer.from([1,2,3,4]));
  assert.ok(t.sockets.every(ws=>ws.readyState===3));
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

test('a cold greeting can start a voice handshake while Ultra writes, without committing its language or text',async()=>{
  for (const language of ['auto','fr','hangup','no greeting']) {
    const {sockets,createWebSocket}=socketHarness();
    const speech3=createSeed3Speech({apiKey:'example',transport:'ws',createWebSocket,opus:false});
    const pending=Promise.withResolvers(),pcm=[],fallback=[];
    const bridge=new UltraVoiceBridge({tools:[],onAudio:b=>pcm.push(b)},{
      speech3,multilingual:true,createAsr:()=>({async connect(){},close(){}}),
      chat:async function*(){yield {type:'text',text:await pending.promise};},
      speak:async text=>fallback.push(text),
    });
    try {
      await bridge.connect();
      assert.equal(sockets.length,2);
      if (language==='no greeting') {
        for (const ws of sockets) ws.open();
        assert.ok(sockets.every(ws=>ws.sent.length===0));
        bridge.close();
        assert.ok(sockets.every(ws=>ws.readyState===3));
        continue;
      }
      bridge.triggerGreeting('Say hello.');
      assert.equal(sockets.length,2);
      const [first,spare]=sockets;
      first.open();spare.open();
      assert.deepEqual(first.sent.map(f=>f.event),['init']);
      assert.equal(first.sent[0].language_code,'auto');
      assert.deepEqual(spare.sent,[]);
      first.message(ready);
      if (language==='hangup') bridge.close();
      pending.resolve(language==='fr'?'[lang:fr]Bonjour !':'你好。');
      await tick();await tick();
      if (language==='hangup') {
        assert.ok(sockets.every(ws=>ws.readyState===3));
        assert.ok(sockets.every(ws=>!ws.sent.some(f=>f.event==='text')));
        assert.deepEqual(pcm,[]);
        continue;
      }
      const chosen=language==='fr'?spare:first;
      if (language==='fr') spare.message(ready);
      await tick();
      assert.equal(chosen.sent[0].language_code,language);
      assert.deepEqual(chosen.sent.map(f=>f.event),['init','text','flush']);
      assert.equal(sockets.flatMap(ws=>ws.sent).filter(f=>f.event==='text').length,1);
      chosen.message(audio(1,2));chosen.message(final('FLUSHED'));
      await tick();
      assert.equal(pcm.length,1);
      assert.deepEqual(fallback,[]);
    } finally { pending.resolve('');bridge.close(); }
  }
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

test('pronunciation warmup always uses a vendor code while Ultra can write a short language tag',()=>{
  for (const [hint,tag,code] of [
    ['吴语（含上海话）','shanghai','zh-CN-x-shanghai'],['西南官话（含四川话）','sichuan','zh-CN-x-sichuan'],
    ['粤语','yue','yue'],['闽南语','minnan','zh-CN-x-minnan'],['ko-KR','ko','ko'],['es-MX','es-MX','es-MX'],
  ]) {
    assert.equal(pronunciation(hint),code);
    assert.ok(languageHint(hint,true).includes('[lang:'+tag+']'));
  }
  assert.equal(pronunciation('中原官话'),undefined);
  assert.match(languageHint('吴语（含上海话）',true),/\[lang:shanghai\].*转写.*普通话/u);
  assert.doesNotMatch(languageHint('吴语（含上海话）',false),/\[lang:|转写/u);
  assert.doesNotMatch(languageHint('fr-FR',true),/普通话/u);
});

test('a slow reserve does not force a language switch onto a worse connection',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const a=trial();
  a.warm({speaking:true});
  const [first,second]=a.sockets;
  for (const socket of a.sockets) socket.ping=()=>{};
  now=250;first.open();
  now=320;second.open();
  now=430;second.emit('pong');
  now=610;first.emit('pong');
  const r=a.start();r.anticipate('auto');
  assert.deepEqual(first.sent,[]);
  assert.deepEqual(second.sent,[]);
  r.prepare('yue');
  assert.equal(second.sent[0].language_code,'yue');
  assert.equal(first.readyState,3);
  second.message(ready);
  const p=r.send('早晨。',{language:'yue'});
  second.message(audio(1,2));second.message(final('FLUSHED'));
  await p;r.close();
  assert.equal(a.old.length,0);
  assert.equal(a.reports[0].language,'yue');
});

test('a pronunciation forecast submits no words and cannot override the model or a scripted answer',async()=>{
  for (const [language,script] of [['ja',false],['fr',false],['ja',true]]) {
    const a=trial();
    a.warm();
    const first=a.sockets[0];
    first.open();
    a.warm({speaking:true});
    const spare=a.sockets[1];
    const r=a.start();
    spare.open();
    r.anticipate('ja');
    first.message(ready);
    assert.deepEqual(first.sent.map(e=>e.event),['init']);
    if(!script) r.prepare(language);
    const p=r.send('Bonjour !',{language,...(script ? {render:undefined} : {})});
    const selected=language==='ja'&&!script ? first : spare;
    const unused=selected===spare ? first : spare;
    if(selected===spare) {
      assert.notEqual(first.sent[0].session_id,spare.sent[0].session_id);
      spare.message(ready);
    }
    assert.equal(selected.sent[0].language_code,language);
    assert.equal(selected.sent[0].enable_inline_tag,!script);
    assert.equal(unused.readyState,3);
    assert.ok(!unused.sent.some(e=>e.event==='text'||e.event==='flush'));
    assert.deepEqual(selected.sent.map(e=>e.event),['init','text','flush']);
    selected.message(audio(1,2));selected.message(final('FLUSHED'));
    await p;r.close();
    assert.equal(a.reports.length,1);
    assert.equal(a.reports[0].stage,'ultra-tts-seed3');
  }
});

test('slow standby is bounded to two handshakes, cancellation closes both before any text',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const a=trial();a.warm();
  t.mock.timers.tick(510);
  a.warm({speaking:true});
  assert.equal(a.sockets.length,2);
  a.sockets[1].open();
  const r=a.start();
  r.anticipate('fr');
  assert.ok(a.sockets.every(ws=>!ws.sent.length));
  r.prepare('auto');
  assert.deepEqual(a.sockets.map(ws=>ws.sent.map(e=>e.event)),[[],['init']]);
  assert.equal(a.sockets[1].sent[0].language_code,'auto');
  r.abort();
  assert.ok(a.sockets.every(ws=>ws.readyState===3));
  a.warm({speaking:true});
  t.mock.timers.tick(12000);
  assert.equal(a.sockets.length,4);
  assert.ok(a.sockets.every(ws=>ws.readyState===3));
});

test('two cold paths compete only for ready and keep the winning context on a language change',async()=>{
  for (const winner of [0,1]) {
    const a=trial();a.warm({speaking:true});
    const r=a.start();r.prepare('ja');
    const p=r.send('おはよう。',{language:'ja'});
    const selected=a.sockets[winner],unused=a.sockets[1-winner];
    selected.open();unused.open();
    assert.notEqual(selected.sent[0].session_id,unused.sent[0].session_id);
    selected.message(ready);await tick();unused.message(ready);
    assert.deepEqual(unused.sent.map(f=>f.event),['init']);
    assert.equal(unused.readyState,3);
    assert.deepEqual(selected.sent.map(f=>f.event),['init','text','flush']);
    selected.message(audio(4,5));selected.message(final('FLUSHED'));await p;
    const next=r.send('Bonjour !',{language:'fr'});
    const fr=a.sockets[2];fr.open();
    assert.equal(fr.sent[0].session_id,selected.sent[0].session_id);
    fr.message(ready);fr.message(audio(6,7));fr.message(final('FLUSHED'));await next;
    r.close();
    assert.equal(a.old.length,0);
  }
});

test('a switch requested during the first ready race preconnects once the losing socket is gone',async()=>{
  for(const winner of [0,1]){
    const a=trial();a.warm({speaking:true});
    const r=a.start();
    const p=r.send('试一试。');
    r.prepare('zh-CN-x-shanghai');
    assert.equal(a.sockets.length,2);
    const selected=a.sockets[winner],unused=a.sockets[1-winner];
    selected.open();selected.message(ready);
    await tick();
    assert.equal(unused.readyState,3);
    assert.equal(a.sockets.length,3);
    const next=a.sockets[2];next.open();
    assert.deepEqual(next.sent,[]);
    selected.message(audio(1,2));selected.message(final('FLUSHED'));await p;
    const second=r.send('侬好呀。',{language:'zh-CN-x-shanghai'});
    assert.equal(next.sent[0].language_code,'zh-CN-x-shanghai');
    assert.equal(next.sent[0].session_id,selected.sent[0].session_id);
    next.message(ready);next.message(audio(3,4));next.message(final('FLUSHED'));await second;
    r.close();
    assert.deepEqual(a.sockets.flatMap(s=>s.sent.filter(f=>f.event==='text').map(f=>f.content)),['试一试。','侬好呀。']);
    assert.ok(a.sockets.every(s=>s.readyState===3));
  }
});

test('abort and timeout during parallel init close both sockets without duplicate speech',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const abort of [true,false]) {
    const a=trial();a.warm({speaking:true});
    const r=a.start(),p=r.send('还在吗？');
    for (const ws of a.sockets) ws.open();
    if(abort) { r.abort();await assert.rejects(p); }
    else { t.mock.timers.tick(800);await p; }
    for (const ws of a.sockets) {
      ws.message(ready);
      assert.deepEqual(ws.sent.map(f=>f.event),['init']);
      assert.equal(ws.readyState,3);
    }
    assert.equal(a.old.length,abort?0:1);
    r.close();
  }
});

test('only the worse of two stale warm connections is replaced when speech begins',t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const a=trial();a.warm({speaking:true});
  now=500;a.sockets[1].open();
  now=1300;a.warm({speaking:true});
  assert.equal(a.sockets.length,3);
  assert.equal(a.sockets[0].readyState,3);
  assert.equal(a.sockets[1].readyState,1);
  a.release();
  assert.ok(a.sockets.every(ws=>ws.readyState===3));
});

test('each non-empty audio packet renews the stall deadline and a stalled reply never replays',async t=>{
  const schedule=globalThis.setTimeout;
  let refreshes=0, watched=0, expire;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    const timer=schedule(fn,ms,...args);
    if (ms===500) t.mock.method(timer,'refresh',()=>{ watched++;return timer; });
    if (ms===10000) {
      expire=fn;
      t.mock.method(timer,'refresh',()=>{ refreshes++;return timer; });
    }
    return timer;
  });
  const a=trial(),r=a.start(),ws=a.sockets[0];
  ws.open();r.prepare('auto');ws.message(ready);
  const p=r.send('继续说。');
  ws.message(audio(1,2));ws.message(audio());ws.message(audio(3,4));
  assert.equal(refreshes,2);
  assert.equal(watched,2);
  expire();
  await assert.rejects(p,/incomplete/);
  assert.deepEqual(a.old,[]);
  assert.equal(ws.readyState,3);
  r.close();
});

test('silent transport needs a missing pong and no new audio before failover, never replay after speech',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const partial of [false,true]) {
    const a=trial(),r=a.start(),ws=a.sockets[0],pings=[];
    r.prepare('zh-CN-x-shanghai');
    ws.open();ws.message(ready);
    ws.ping=tag=>pings.push(tag);
    const result=r.send('侬好呀！',{language:'zh-CN-x-shanghai'});
    if (partial) ws.message(audio(1,2));
    t.mock.timers.tick(1999);
    assert.equal(pings.length,0);
    t.mock.timers.tick(1);
    assert.equal(pings.length,1);
    assert.ok(pings[0]);
    ws.emit('pong',Buffer.from('old'));
    ws.message(audio());
    t.mock.timers.tick(1499);
    assert.equal(ws.readyState,1);
    t.mock.timers.tick(1);
    if (partial) {
      await assert.rejects(result,{code:'SEED3_LINK_TIMEOUT'});
      assert.deepEqual(a.old,[]);
    } else {
      await result;
      assert.deepEqual(a.old,[['侬好呀！','zh-CN-x-shanghai']]);
      assert.equal(a.reports[0].reason,'link-timeout');
    }
    assert.equal(ws.readyState,3);
    assert.equal(ws.listenerCount('pong'),0);
    ws.message(audio(9,9));ws.emit('pong',Buffer.from(pings[0]));
    assert.equal(a.pcm.length,1);
    r.close();
    assert.ok(a.sockets.every(s=>s.readyState===3));
  }
});

test('a live but slow provider keeps the synthesis window, and progress resets the link check',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const a=trial(),r=a.start(),ws=a.sockets[0],pings=[];
  r.prepare('auto');ws.open();ws.message(ready);
  ws.ping=tag=>pings.push(tag);
  const result=r.send('继续讲。');
  t.mock.timers.tick(2000);
  ws.emit('pong',Buffer.from(pings[0]));
  t.mock.timers.tick(2800);
  assert.equal(ws.readyState,1);
  ws.message(audio(1,2));
  t.mock.timers.tick(2000);
  assert.equal(pings.length,2);
  assert.notEqual(pings[1],pings[0]);
  t.mock.timers.tick(1400);
  ws.message(audio(3,4));
  t.mock.timers.tick(200);
  assert.equal(ws.readyState,1);
  ws.message(final('FLUSHED'));await result;
  t.mock.timers.tick(12000);
  assert.equal(pings.length,2);
  assert.equal(ws.listenerCount('pong'),0);
  assert.deepEqual(a.old,[]);
  assert.equal(a.pcm.length,2);
  r.close();
});

test('an interrupted link probe cannot start fallback or keep a transport alive',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const a=trial(),r=a.start(),ws=a.sockets[0];
  r.prepare('auto');ws.open();ws.message(ready);ws.ping=()=>{};
  const result=r.send('暂停。');
  t.mock.timers.tick(2000);
  assert.equal(ws.listenerCount('pong'),1);
  r.abort();
  await assert.rejects(result,/interrupted/);
  t.mock.timers.tick(12000);
  assert.equal(ws.listenerCount('pong'),0);
  assert.deepEqual(a.old,[]);
  assert.ok(a.sockets.every(s=>s.readyState===3));
  r.close();
});

test('a connected websocket gets time for ready but never sends text after expiry',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const a=trial(),r=a.start(),ws=a.sockets[0];
  ws.open();
  const p=r.send('Oui.');
  t.mock.timers.tick(480);
  ws.message(ready);
  ws.message(audio(4,5));ws.message(final('FLUSHED'));
  await p;r.close();
  assert.equal(a.old.length,0);
  const b=a.start(),late=a.sockets[1];late.open();
  const q=b.send('Non.');
  t.mock.timers.tick(800);
  late.message(ready);await q;b.close();
  assert.deepEqual(late.sent.map(e=>e.event),['init']);
  assert.deepEqual(a.old,[['Non.','auto']]);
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
  assert.equal(a.sockets[2].readyState,3); // unused, bound to the old pronunciation
  const fr=a.sockets[3];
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
  const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async (url,options)=>{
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

test('Thai phrases and native punctuation start speech early without losing word boundaries',()=>{
  for(const [language,first,rest] of [
    ['th','ถ้าต้องเลือกจริง',' ก็มะม่วงนะ'], ['ar','المانجو،',' بلا منافس.'],
    ['ar','هل تسمعني؟',' نعم.'], ['bn','ভালো আছি।',' তুমি কেমন আছ?'],
  ]) {
    const x=createSpeechChunker({expressive:true});
    x.control({language});
    const opening=Array.from(first+rest.slice(0,2)).flatMap(c=>x.push(c));
    assert.equal(opening.length,1);
    assert.equal(opening[0].text,first);
    assert.equal(opening[0].language,language);
    const pieces=[...opening,...x.push(rest.slice(2)),...x.flush()];
    assert.equal(pieces.map(p=>(p.space?' ':'')+p.text).join(''),first+rest);
  }
});

test('Thai repetition stays with its word when a space is the end of a delta',()=>{
  const x=createSpeechChunker({expressive:true});
  x.control({language:'th'});
  for(const part of ['ฉันไม่มีลิ้นจริง',' ','ๆ',' ','นะ',' ']) assert.deepEqual(x.push(part),[]);
  assert.equal(x.push('แต่')[0].render,'ฉันไม่มีลิ้นจริง ๆ นะ');
  const tail=x.flush()[0];
  assert.equal(tail.text,'แต่');
  assert.equal(tail.space,true);
});

test('a hard limit does not split a vowel sign from the letter in the preceding delta',()=>{
  const x=createSpeechChunker({expressive:true,max:2});
  assert.deepEqual(x.push('কম'),[]);
  assert.deepEqual(x.push('ি'),[]);
  assert.equal(x.push('ন')[0].text,'কমি');
  assert.equal(x.flush()[0].text,'ন');
  assert.deepEqual(createSpeechChunker({max:2}).push('ab'),['ab']);
});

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

test('prime overlaps only the empty init with a draft and keeps an unbound language alternative',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  for(const lang of ['auto','fr']) {
    const a=trial();
    a.warm({speaking:true});
    const [early,standby]=a.sockets;
    standby.open();
    a.prime();
    assert.deepEqual(standby.sent,[]);
    now+=25;
    early.open();
    a.prime();a.prime();
    early.message(ready);
    assert.deepEqual(early.sent.map(x=>x.event),['init']);
    assert.equal(early.sent[0].language_code,'auto');
    assert.deepEqual(standby.sent,[]);
    const r=a.start();
    r.anticipate('auto');
    const p=r.send('Bonjour !',{language:lang});
    const chosen=lang==='auto'?early:standby;
    if (lang==='fr') standby.message(ready);
    assert.equal(chosen.sent[0].language_code,lang);
    assert.deepEqual(chosen.sent.map(x=>x.event),['init','text','flush']);
    assert.equal(a.sockets.flatMap(s=>s.sent).filter(e=>e.event==='text').length,1);
    chosen.message(audio(1,2));chosen.message(final('FLUSHED'));
    await p;r.close();
    assert.deepEqual(a.old,[]);
    assert.ok(a.sockets.every(s=>s.readyState===3));
  }
});

test('a spoken forecast can change while waiting for Ultra without sending a draft',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const a=trial();
  a.warm({speaking:true});
  a.sockets[0].open();a.sockets[1].open();
  a.prime();a.sockets[0].message(ready);
  const r=a.start();
  r.anticipate('zh-CN-x-shanghai');
  r.prepare('ja');
  const p=r.send('おはよう。',{language:'ja'});
  for (const ws of a.sockets) if (ws.readyState===0) ws.open();
  for (const ws of a.sockets) if (ws.readyState===1) ws.message(ready);
  await tick();
  const selected=a.sockets.filter(ws=>ws.sent.some(e=>e.event==='text'));
  assert.equal(selected.length,1);
  assert.equal(selected[0].sent[0].language_code,'ja');
  selected[0].message(audio(1,2));selected[0].message(final('FLUSHED'));
  await p;r.close();
  assert.deepEqual(a.old,[]);
});

test('a long playback tail preserves a flushed same-call stream for the next question with a finite lifetime',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const finish of ['reply','timeout','close']) {
    const a=trial(), prior=await completedCallTurn(a);
    a.warm({playbackMs:34000});
    a.sockets[1].open();
    t.mock.timers.tick(15500);
    assert.equal(prior.readyState,1);
    assert.equal(a.sockets[1].readyState,1);
    if (finish==='reply') {
      a.warm({speaking:true});a.prime();
      const r=a.start(()=>true);
      const p=r.send('是啊。');
      assert.deepEqual(prior.sent.map(e=>e.event),['init','text','flush','text','flush']);
      prior.message(audio(1,2));prior.message(final('FLUSHED'));
      await p;r.close();a.release();
    } else if (finish==='timeout') t.mock.timers.tick(9000);
    else a.release();
    assert.ok(a.sockets.every(s=>s.readyState===3));
    assert.deepEqual(a.old,[]);
  }
});

test('a caller after playback can finish a question before the old idle clock retires speech',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const kind of ['same','switch','silent']) {
    const a=trial(),prior=await completedCallTurn(a);
    a.warm({playbackMs:6000});
    const spare=a.sockets[1];spare.open();
    // Playback still has 6 seconds to go when synthesis finishes. A foreign
    // question can have no partial at all before the final arrives 3.5 s later.
    t.mock.timers.tick(6000);
    if (kind==='same') a.warm({speaking:true});
    t.mock.timers.tick(3500);
    if (kind==='silent') {
      t.mock.timers.tick(4501);
      assert.ok(a.sockets.every(ws=>ws.readyState===3));
      continue;
    }
    const next=a.start(()=>true);
    const language=kind==='same'?'auto':'fr';
    next.anticipate(language);
    if (kind==='switch') {
      assert.deepEqual(spare.sent.map(e=>e.event),['init']);
      assert.equal(spare.sent[0].language_code,'fr');
      spare.message(ready);
    } else assert.deepEqual(spare.sent,[]);
    const chosen=kind==='same'?prior:spare;
    const p=next.send('OK.',{language});
    assert.equal(chosen.sent.at(-1).event,'flush');
    assert.equal(a.sockets.flatMap(s=>s.sent).filter(m=>m.event==='text').length,2);
    chosen.message(audio(3,4));chosen.message(final('FLUSHED'));
    await p;next.close();a.release();
    assert.ok(a.sockets.every(ws=>ws.readyState===3));
    assert.deepEqual(a.old,[]);
  }
});

test('a language change can finish init during inference while an eligible previous stream stays available',async()=>{
  for (const actual of ['auto','fr','ja']) {
    const a=trial(), prior=await completedCallTurn(a);
    a.warm();
    const other=a.sockets[1];
    other.open();
    const r=a.start(()=>true);
    r.anticipate('fr');
    assert.deepEqual(other.sent.map(e=>e.event),['init']);
    assert.equal(other.sent[0].language_code,'fr');
    assert.notEqual(other.sent[0].session_id,prior.sent[0].session_id);
    other.message(ready);
    r.prepare(actual);
    const talk=r.send('OK.',{language:actual});
    for(const ws of a.sockets.slice(2)){ws.open();ws.message(ready);}
    await tick();
    const chosen=actual==='auto'?prior:actual==='fr'?other:a.sockets[2];
    assert.equal(a.sockets.flatMap(s=>s.sent).filter(e=>e.event==='text').length,2);
    assert.equal(chosen.sent[0].language_code,actual);
    assert.equal(chosen.sent.at(-2).content,'OK.');
    chosen.message(audio(1,2));chosen.message(final('FLUSHED'));
    await talk;r.close();a.release();
    assert.ok(a.sockets.every(s=>s.readyState===3));
    assert.deepEqual(a.old,[]);
  }
});

test('lesson pacing stays on its own session and preserves dialect settings',async()=>{
  const a=trial();
  const first=await completedCallTurn(a);
  const r=a.start(()=>true,-8);
  assert.equal(first.readyState,3);
  const ws=a.sockets.at(-1);
  ws.open();
  const p=r.send('我们看这一段。',{language:'zh-CN-x-shanghai'});
  assert.equal(ws.sent[0].voice_settings.speed,0.92);
  assert.equal(ws.sent[0].voice_settings.dialect_boost,true);
  ws.message(ready);ws.message(audio(1,2));ws.message(final('FLUSHED'));
  await p;r.close();
  assert.equal(ws.readyState,3);
  const next=await completedCallTurn(a);
  assert.equal(next.sent[0].voice_settings?.speed,undefined);
  a.release();
});

function orderedTrial(options = {}) {
  const {sockets,createWebSocket}=socketHarness();
  const speech3=createSeed3Speech({apiKey:'example',transport:'ws',createWebSocket,opus:false});
  const captions=[],reports=[],fallback=[],audio=[];
  const bridge=new UltraVoiceBridge({tools:[],onDiagnostic:e=>reports.push(e),onAudio:b=>audio.push(b),
    onTranscript(_role,text,final){captions.push([text,final]);}},{
    speech3,speak:async(text,{onPcm})=>{fallback.push(text);onPcm(Buffer.from([9,8]));},
  });
  const r=bridge.beginResponse({replace:true,...options});
  const add=(text,render=text,language='fr',space=false)=>r.speech.add({text,render,language,space});
  return {sockets,bridge,r,add,captions,reports,fallback,audio};
}

test('queued switches back to Mandarin and on to a fourth clause warm one empty transport at a time',async t=>{
  for(const cancel of [false,true]){
    const {sockets,bridge,r,add,captions,fallback}=orderedTrial();
    t.after(()=>bridge.close());
    const phrases=[['auto','会啊。'],['zh-CN-x-shanghai','侬好呀。'],['zh','再试试。'],['fr','Bonjour !']];
    for(const [language,text] of phrases){
      r.speech.prepare(language);
      add(text,text,language);
    }
    for(const [index,[language,text]] of phrases.entries()){
      const ws=sockets[index];
      if(!index)ws.open();
      assert.equal(ws.sent[0].language_code,language);
      assert.equal(ws.sent[0].session_id,sockets[0].sent[0].session_id);
      ws.message(ready);
      assert.deepEqual(ws.sent.slice(1),[{event:'text',content:text},{event:'flush'}]);
      assert.equal(sockets.length,Math.min(phrases.length,index+2));
      assert.ok(sockets.filter(s=>s.readyState!==3).length<=2);
      const later=sockets[index+1];
      if(later){
        later.open();
        assert.deepEqual(later.sent,[]);
      }
      if(cancel&&index===1){
        await bridge.finishResponse(r,'cancelled');
        assert.deepEqual(later.sent,[]);
        break;
      }
      ws.message(audio(1,2));ws.message(final('FLUSHED'));
      await tick();await tick();
    }
    if(!cancel){
      await bridge.finishResponse(r);
      assert.equal(captions.at(-1)[0],phrases.map(x=>x[1]).join(''));
    }
    bridge.close();
    assert.deepEqual(fallback,[]);
    assert.ok(sockets.every(s=>s.readyState===3));
  }
});

test('a ready Seed 3 socket can take one queued continuation without losing controls or caption spaces',async()=>{
  const {sockets:[ws],bridge,r,add,captions,reports,fallback}=orderedTrial();
  r.speech.prepare('fr');ws.open();ws.message(ready);
  add('Bonjour !');add('Très bien.','[happy]Très bien.','fr',true);add('Merci.','Merci.','fr',true);
  const done=bridge.finishResponse(r);
  await tick();
  assert.deepEqual(ws.sent.slice(1),[
    {event:'text',content:'Bonjour !'},{event:'text',content:' [happy]Très bien.'},{event:'flush'}]);
  assert.deepEqual(captions,[]);
  ws.message(audio(1,2));ws.message(final('FLUSHED'));
  await tick();await tick();
  assert.deepEqual(ws.sent.slice(-2),[{event:'text',content:'Merci.'},{event:'flush'}]);
  ws.message(audio(3,4));ws.message(final('FLUSHED'));await done;
  assert.deepEqual(captions,[['Bonjour ! Très bien.',false],[' Merci.',false],['Bonjour ! Très bien. Merci.',true]]);
  assert.deepEqual(reports.filter(e=>e.stage==='ultra-tts-seed3').map(e=>[e.joined,e.expressive]),[[true,true],[false,false]]);
  assert.deepEqual(fallback,[]);
  bridge.close();
});

test('failure before a joined batch can fall back once with plain words, never after partial audio',async()=>{
  for (const partial of [false,true]) {
    const {sockets:[ws],bridge,r,add,captions,fallback,audio:heard}=orderedTrial();
    add('好的！','[happy]好的！','auto');add('我来讲故事。','[chuckles]我来讲故事。','auto');
    const done=bridge.finishResponse(r);
    ws.open();ws.message(ready);
    assert.deepEqual(ws.sent.map(f=>f.event),['init','text','text','flush']);
    if(partial)ws.message(audio(1,2));
    ws.message({event:'error'});
    await done;
    assert.deepEqual(fallback,partial?[]:['好的！我来讲故事。']);
    assert.equal(heard.length,1);
    assert.doesNotMatch(JSON.stringify(captions),/happy|chuckles/u);
    bridge.close();
  }
});

test('queued speech remains separate across changes of language, handoffs, protected openings and long sentences',async()=>{
  for(const kind of ['language','tools','leadIn','floor','cut','length','long','cancel']) {
    const {sockets:[ws],bridge,r,add,fallback}=orderedTrial({leadIn:kind==='leadIn',floor:kind==='floor'});
    r.duringTool=kind==='tools';
    const start=kind==='long'?'这是一段已经足够长无需再拼接下一句的开头。':'好呀！';
    add(start,start,'auto');
    const next=kind==='length'?'下'.repeat(145):'下句。';
    add(next,next,kind==='language'?'ja':'auto');
    if(kind==='cut') r.speech.endAfterCurrent();
    if(kind==='cancel')await bridge.finishResponse(r,'cancelled');
    else {
      ws.open();ws.message(ready);
      assert.deepEqual(ws.sent.slice(1),[{event:'text',content:start},{event:'flush'}],kind);
      await bridge.finishResponse(r,'cancelled');
    }
    assert.deepEqual(fallback,[]);
    assert.equal(ws.readyState,3);
    bridge.close();
  }
});

test('a simultaneous standby lookup can avoid the primary even when its address was unknown at start',async()=>{
  let deliver;
  const routes=seed3Routes((_host,_opts,resolve)=>{deliver=resolve;});
  const primary={};
  const read=new Promise(resolve=>routes.lookup('voice.example.test',{all:true},(e,a)=>{assert.ifError(e);resolve(a);},primary));
  const first={family:4,address:'192.0.2.1'},second={family:4,address:'192.0.2.2'};
  primary.address=first.address;
  deliver(null,[first,second]);
  assert.deepEqual(await read,[second,first]);
});

test('a stale idle path with no pong yields to a measured healthy empty connection during ASR',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const a=trial(),last=await completedCallTurn(a);
  let pings=0;
  last.ping=()=>{pings++;};
  a.warm();
  const idle=a.sockets[1];idle.ping=()=>{};
  now=100;idle.open();now=175;idle.emit('pong');
  now=1850;a.warm({speaking:true});a.warm({speaking:true});
  assert.equal(pings,1);
  assert.equal(idle.sent.length,0);
  now=1920;idle.emit('pong');
  now=2250;
  const next=a.start(()=>true);
  assert.equal(last.sent.at(-1).event,'close');
  const spoken=next.send('又见面啦。');
  assert.equal(idle.sent[0].event,'init');
  idle.message(ready);idle.message(audio(5,6));idle.message(final('FLUSHED'));await spoken;
  assert.equal(idle.sent.filter(e=>e.event==='text').length,1);
  assert.deepEqual(a.old,[]);
  next.close();a.release();
});

test('an idle unbound standby survives a same-call pause and accepts the next pronunciation once',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  for(const outcome of ['switch','close','stall']) {
    const a=trial();
    a.warm({speaking:true});
    const [first,spare]=a.sockets;
    first.open();spare.open();
    const r=a.start(()=>true);
    r.anticipate('fr');
    first.message(ready);
    const one=r.send('Bonjour !',{language:'fr'});
    assert.deepEqual(spare.sent,[]);
    if(outcome==='stall') {
      r.prepare('ja');
      now+=550;
      first.message(audio(1,2));first.message(final('FLUSHED'));await one;
      assert.deepEqual(spare.sent,[]);
      const two=r.send('こんにちは。',{language:'ja'});
      assert.equal(spare.sent[0].language_code,'ja');
      spare.message(ready);spare.message(audio(3,4));spare.message(final('FLUSHED'));await two;
    }else{
      first.message(audio(1,2));first.message(final('FLUSHED'));await one;
    }
    r.close();
    if(outcome==='switch') {
      a.warm({speaking:true});
      const reply=a.start(()=>true);
      reply.anticipate('ja');
      assert.equal(first.readyState,3);
      assert.equal(a.sockets.filter(s=>s.readyState!==3).length,2);
      assert.deepEqual(spare.sent.map(f=>f.event),['init']);
      assert.equal(spare.sent[0].language_code,'ja');
      const two=reply.send('おはよう。',{language:'ja'});
      spare.message(ready);spare.message(audio(3,4));spare.message(final('FLUSHED'));await two;
      reply.close();
    }
    assert.equal(a.sockets.length,outcome==='switch'?3:2);
    a.release();
    assert.ok(a.sockets.every(s=>s.readyState===3));
    assert.deepEqual(a.old,[]);
  }
});

test('a confirmed language sees just the preceding model pronunciation, never emotion or untrusted input',async()=>{
  const captions=[],written=[],replies=['[lang:shanghai][happy]欢喜呀！','[lang:fr]Bonjour !','[lang:ja]こんにちは。[lang:zh]你好！','好的。'];
  const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async()=>reply()});
  const b=new UltraVoiceBridge({tools:[],onTranscript:(_role,text)=>captions.push(text)},{
    multilingual:true,speech3,chat:async function*({messages}) {written.push(messages);yield {type:'text',text:replies.shift()};},
    speak:async()=>{throw Error('unexpected fallback');},
  });
  const turn=async(language,content)=>{
    b.history.push({role:'user',content,language});
    await b.runTurn({speechEnd:10});
  };
  await turn('吴语（含上海话）','吃小笼馒头吗？');
  assert.equal(b.messagesWith({role:'user',content:'草稿'}).at(-2).content,'欢喜呀！');
  await turn('fr-FR','Bonjour ?');
  assert.equal(written[1].at(-3).content,'[lang:shanghai] 欢喜呀！');
  assert.match(written[1].at(-2).content,/fr-FR/u);
  await turn('ja-JP','こんにちは');
  assert.equal(written[2].at(-3).content,'[lang:fr] Bonjour !');
  assert.equal(written[2].find(m=>m.role==='assistant').content,'欢喜呀！');
  await turn('粤语','早晨。');
  assert.equal(written[3].at(-3).content,'こんにちは。你好！');
  assert.doesNotMatch(JSON.stringify([captions,b.history]),/\[lang:|happy/u);
  b.close();
});

test('a corrected turn without dialect ID can see one matching pair at the original turns, with no voice override',async()=>{
  const written=[],spoken=[],captions=[];
  const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async(_,opts)=>{
    spoken.push(json(opts).language_code);return reply();
  }});
  const bridge=new UltraVoiceBridge({tools:[],onTranscript:(_role,text)=>captions.push(text)},{
    multilingual:true,speech3,chat:async function*({messages}){
      written.push(messages);
      yield {type:'text',text:written.length===1?'[lang:shanghai][happy]侬好！':'[lang:fr]Bonjour !'};
    },speak:async()=>{throw Error('unexpected fallback');},
  });
  bridge.history.push({role:'user',content:'第一句',language:'吴语（含上海话）'});
  await bridge.runTurn({speechEnd:10});
  const [caller,answer]=bridge.history;
  assert.equal(bridge.messagesWith({role:'user',content:'预写'}).at(-2).content,'侬好！');
  for (const [language,code] of [['粤语','shanghai'],['吴语（含上海话）','fr'],['fr-FR','fr']]) {
    const reply={role:'assistant',content:'前一个回答'};
    bridge.pronunciations.set(reply,code);
    bridge.history=[{...caller,language},reply,{role:'user',content:'当前句',dialectMissing:true}];
    const m=bridge.messagesWith();
    assert.equal(m.at(-2).content,'前一个回答');
    assert.equal(m.filter(x=>x.content.startsWith('来电语种')).length,0);
  }
  bridge.history=[caller,answer,{role:'user',content:'标准普通话'}];
  assert.equal(bridge.messagesWith().at(-2).content,'侬好！');
  bridge.history=[caller,answer];
  bridge.heard({recognition:{corrected:true,dialectMissing:true},
    body:{result:{utterances:[{definite:true,text:'换法语吧',end_time:1000,additions:{language:'zh-CN'}}]}}});
  await tick();await tick();
  const m=written[1];
  assert.equal(m.at(-4).content,languageHint(caller.language,true));
  assert.deepEqual(m.slice(-3),[
    {role:'user',content:'第一句'},{role:'assistant',content:'[lang:shanghai] 侬好！'},{role:'user',content:'换法语吧'}]);
  assert.deepEqual(spoken,['zh-CN-x-shanghai','fr']);
  bridge.history.push({role:'user',content:'又一句',dialectMissing:true});
  assert.equal(bridge.messagesWith().filter(x=>x.content.startsWith('来电语种')).length,0);
  assert.doesNotMatch(JSON.stringify([captions,bridge.recentTurns()]),/dialectMissing|\[lang:|happy/);
  bridge.close();
});

test('a switch between explicit languages leaves a path for an untagged reply before the first word',async()=>{
  const a=trial();
  const first=a.start(()=>true),ko=a.sockets[0];
  ko.open();
  const one=first.send('안녕하세요.',{language:'ko'});
  ko.message(ready);ko.message(audio(1,2));ko.message(final('FLUSHED'));
  await one;first.close();
  a.warm();
  const fr=a.sockets[1];fr.open();
  const r=a.start(()=>true);
  r.anticipate('fr');
  assert.equal(ko.readyState,3);
  assert.equal(fr.sent[0].language_code,'fr');
  assert.equal(a.sockets.length,3);
  const idle=a.sockets[2];idle.open();fr.message(ready);
  assert.deepEqual(idle.sent,[]);
  r.prepare('auto');
  const two=r.send('Bonjour.');
  assert.equal(fr.readyState,3);
  assert.equal(idle.sent[0].language_code,'auto');
  idle.message(ready);idle.message(audio(3,4));idle.message(final('FLUSHED'));await two;
  assert.equal(a.sockets.length,3);
  assert.deepEqual(fr.sent.map(e=>e.event),['init']);
  assert.deepEqual(a.old,[]);
  r.close();a.release();
});

test('per-clause timing distinguishes setup from provider audio and local PCM availability',async t=>{
  let now=500;
  t.mock.method(performance,'now',()=>now);
  const a=trial(),r=a.start(),[ws]=a.sockets;
  const pending=r.send('你好。');
  now+=70;ws.open();now+=100;ws.message(ready);
  now+=280;ws.message(audio(1));now+=15;ws.message(audio(2));
  ws.message(final('FLUSHED'));await pending;r.close();
  const {setupMs,textToAudioMs,firstPcmMs}=a.reports[0];
  assert.deepEqual([setupMs,textToAudioMs,firstPcmMs],[170,280,465]);
});

test('only the voice code of a recovered turn reaches the next regular turn and its draft',async()=>{
  const written=[],captions=[];
  const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async()=>reply()});
  const bridge=new UltraVoiceBridge({tools:[{name:'mock_action'}],onTranscript:(role,text,final,_,meta)=>captions.push({role,text,final,meta})},{
    multilingual:true,speech3,chat:async function*({messages,tools}) {
      written.push({messages,tools});
      yield {type:'text',text:written.length===1?'[lang:shanghai]上轮的口语回答。':'[lang:fr]Bonjour !'};
    },speak:async()=>{throw Error('unexpected fallback');},
  });
  bridge.history.push({role:'user',content:'只有单路识别',speechOnly:true});
  await bridge.runTurn({speechEnd:10});
  assert.equal(written[0].tools.length,0);
  assert.ok(captions.some(e=>e.final&&e.meta.asrRecovered&&e.text==='上轮的口语回答。'));
  const draft=bridge.messagesWith({role:'user',content:'次轮草稿'});
  bridge.history.push({role:'user',content:'Bonjour',language:'fr-FR'});
  await bridge.runTurn({speechEnd:20});
  assert.ok(written[1].tools.length>0);
  for(const messages of [draft,written[1].messages]){
    assert.doesNotMatch(JSON.stringify(messages),/只有单路识别|上轮的口语回答/);
    assert.equal(messages.filter(m=>m.role==='system'&&m.content.startsWith('上一句回答的发音代码是 [lang:shanghai]')).length,1);
  }
  assert.match(written[1].messages.at(-2).content,/fr-FR/);
  assert.doesNotMatch(JSON.stringify(bridge.messagesWith({role:'user',content:'又一轮'})),/上一句回答的发音代码是/);
  assert.doesNotMatch(JSON.stringify(bridge.recentTurns()),/上轮的口语回答|只有单路识别|\[lang:/);
  bridge.close();
});

test('a completed report stays independent of intervening speech-only ASR and cannot request tools in Seed 3',async t=>{
  for(const invalid of [false,true]){
    const requests=[],calls=[],captions=[],diag=[];
    const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async()=>reply()});
    const bridge=new UltraVoiceBridge({
      tools:[{name:'mock_action'}],onToolCall:e=>calls.push(e),onDiagnostic:e=>diag.push(e),
      onTranscript:(role,text,final,_,meta)=>{if(final)captions.push({role,text,meta});},
    },{
      multilingual:true,speech3,chat:async function*({messages,tools}){
        requests.push({messages,tools});
        if(invalid)yield {type:'tools',calls:[{id:'unexpected',name:'mock_action',arguments:'{}'}]};
        else yield {type:'text',text:'[lang:shanghai]明朝三点。'};
      },speak:async()=>{throw Error('unexpected fallback');},
    });
    t.after(()=>bridge.close());
    bridge.history.push({role:'user',content:'未确认的口语插话',speechOnly:true});
    await bridge.runTurn({result:{id:'completed',question:'核对时间',text:'下午三点。',summary:'下午三点。',shown:false}});
    assert.deepEqual(requests[0].tools,[]);
    assert.doesNotMatch(JSON.stringify(requests[0].messages),/未确认的口语插话/);
    assert.equal(requests[0].messages.at(-1).tool_call_id,'completed');
    assert.deepEqual(calls,[]);
    assert.deepEqual(captions.map(e=>e.text),[invalid?'下午三点。':'明朝三点。']);
    assert.ok(!captions[0].meta?.asrRecovered);
    assert.equal(bridge.history.at(-1).content,captions[0].text);
    assert.ok(!bridge.history.at(-1).speechOnly);
    assert.ok(diag.some(e=>e.stage==='ultra-tts-seed3'&&e.language===(invalid?'auto':'zh-CN-x-shanghai')));
  }
});

test('a measured cross-region spare survives re-probing and accepts a different first pronunciation after redial',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const a=trial();t.after(()=>a.release());
  a.warm({speaking:true});
  const [slow,fast]=a.sockets;
  for(const s of a.sockets)s.ping=()=>{};
  now=745;slow.open();now=989;slow.emit('pong');
  now=1211;fast.open();now=1441;fast.emit('pong');
  now=5000;a.warm({speaking:true});
  assert.equal(a.sockets.length,2);
  now=5230;fast.emit('pong');now=5244;slow.emit('pong');
  now=5631;
  const r=a.start(()=>true);
  r.anticipate('auto');
  const guessed=a.sockets.find(s=>s.sent[0]?.language_code==='auto');
  const other=a.sockets.find(s=>s!==guessed);
  assert.ok(guessed);
  now=5823;
  const language='zh-CN-x-shanghai';
  r.prepare(language);
  const sent=r.send('侬好呀。',{language});
  assert.equal(other.sent[0].language_code,language);
  now=6067;other.message(ready);await tickMicrotasks();
  assert.equal(a.sockets.flatMap(s=>s.sent).filter(e=>e.event==='text').length,1);
  assert.ok(!guessed.sent.some(e=>e.event==='text'));
  now=6321;other.message(audio(1,2));other.message(final('FLUSHED'));
  await sent;r.close();
  assert.deepEqual(a.old,[]);
  assert.equal(a.reports[0].setupMs,244);
  async function tickMicrotasks(){for(let i=0;i<12;i++)await Promise.resolve();}
});

test('a stalled probe can still replace a previously responsive cross-region spare',t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const a=trial();t.after(()=>a.release());
  a.warm({speaking:true});
  for(const s of a.sockets){s.ping=()=>{};s.open();}
  now=240;for(const s of a.sockets)s.emit('pong');
  now=3800;a.warm({speaking:true});
  assert.equal(a.sockets.length,2);
  now=4800;t.mock.timers.tick(1000);
  assert.equal(a.sockets.length,3);
  assert.equal(a.sockets.filter(s=>s.readyState===3).length,1);
});

test('a completed slow handshake with a recent fast pong remains usable as the spare for another language',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const a=trial();t.after(()=>a.release());
  a.warm({speaking:true});
  const [late,first]=a.sockets;
  for(const s of a.sockets)s.ping=()=>{};
  now=753;first.open();now=925;first.emit('pong');
  now=1569;late.open();now=1736;late.emit('pong');
  now=2800;a.warm({speaking:true});
  assert.equal(late.readyState,1);
  now=2971;first.emit('pong');
  now=3623;
  const r=a.start();
  r.anticipate('auto');
  assert.equal(first.sent[0].language_code,'auto');
  now=4286;
  const language='zh-CN-x-shanghai';
  const answer=r.send('侬好呀。',{language});
  assert.equal(late.sent[0].language_code,language);
  now+=167;late.message(ready);await tick();
  assert.equal(a.sockets.flatMap(s=>s.sent).filter(e=>e.event==='text').length,1);
  late.message(audio(1,2));late.message(final('FLUSHED'));
  await answer;r.close();
  assert.equal(a.reports[0].setupMs,167);
  assert.deepEqual(a.old,[]);
});
