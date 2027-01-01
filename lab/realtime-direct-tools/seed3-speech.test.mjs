import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import OpusScript from 'opusscript';
import {SEEDUPLEX_VOICES} from '../seeduplex-realtime-provider.mjs';
import {createSeed3Speech, seed3Routes} from './seed3-speech.mjs';
import {seed3OpusSink} from './seed3-ogg.mjs';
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
  function start(canContinue,speechRate,preview,handoff) {
    const controller = new AbortController();
    const session = forReply({signal:controller.signal,canContinue,speechRate,preview,handoff});
    return {prepare:session.prepare,anticipate:session.anticipate,offerPreview:session.offerPreview,send:(text, opts={})=>session.speak(text,{render:text, onPcm:bytes=>pcm.push(bytes),...opts}),
      close:session.close,abort:()=>controller.abort()};
  }
  return {start, sockets,reports,pcm,old,warm:forReply.warm,prime:forReply.prime,release:forReply.release,discard:forReply.discard};
}

test('a silent WS and HTTP failure keeps each requested pronunciation on the actual fallback request',async()=>{
  const {sockets,createWebSocket}=socketHarness();
  const attempts=[],requests=[],pcm=[];
  const seed3=createSeed3Speech({apiKey:'fixture',transport:'ws',retryHttp:true,createWebSocket,
    fetchImpl:async (_,options)=>{
      attempts.push(json(options).language_code);
      return new Response('',{status:503});
    }});
  const legacy=createUltraSpeech({apiKey:'fixture',multilingual:true,fetchImpl:async (_,options)=>{
    requests.push(json(options).req_params);
    return new Response('{"data":"AQI="}\n');
  }});
  const open=seed3.forVoice(SEEDUPLEX_VOICES.xiaohe,legacy);
  const response=open({signal:new AbortController().signal});
  const send=(text,language)=>response.speak(text,{render:text,language,onPcm:b=>pcm.push(b)});
  try {
    const pending=send('Bonsoir.','fr');
    for (const ws of sockets) if (ws.readyState===0) ws.emit('error',new Error('link down'));
    await pending;
    await send('こんにちは。','ja');
    await send('再见。','zh');
    // One silent HTTP retry. Later pieces stay on the fallback voice.
    assert.deepEqual(attempts,['fr']);
    assert.deepEqual(requests.map(r=>r.additions && JSON.parse(r.additions)),
      [{explicit_language:'fr'},{explicit_language:'ja'},undefined]);
    assert.deepEqual(requests.map(r=>r.text),['Bonsoir.','こんにちは。','再见。']);
    assert.equal(pcm.length,3);
  } finally { response.close();open.release();open.discard(); }
});

test('an interrupted answer can use a spare only before its first text, under the original ready deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const mode of ['prompt','spare','primary','closed','cancel','timeout','ineligible']) {
    const h=trial({shareStandby:true});
    h.warm({speaking:true});
    for (const ws of h.sockets) ws.open();
    const r=h.start(()=>false,0,false,mode!=='ineligible');
    r.prepare('zh');
    const a=h.sockets.find(ws=>ws.sent.length);
    const b=h.sockets.find(ws=>ws!==a);
    t.mock.timers.tick(250);
    assert.deepEqual(b.sent,[]);
    const p=r.send('换个主意。',{language:'zh'});
    if (mode==='cancel') {
      r.abort();await assert.rejects(p);
      t.mock.timers.tick(1500);
      assert.deepEqual(b.sent,[]);assert.equal(b.readyState,3);
      r.close();continue;
    }
    if (mode==='closed') {
      a.close();await Promise.resolve();
    } else if (mode==='prompt') {
      a.message(ready);t.mock.timers.tick(200);
    } else {
      t.mock.timers.tick(174);
      assert.deepEqual(b.sent,[]);
      t.mock.timers.tick(1);
    }
    if (mode==='ineligible'||mode==='prompt') {
      assert.deepEqual(b.sent,[]);
    } else {
      assert.deepEqual(b.sent.map(e=>e.event),['init']);
      assert.notEqual(b.sent[0].session_id,a.sent[0].session_id);
      const {session_id:_,...x}=a.sent[0],{session_id:__,...y}=b.sent[0];
      assert.deepEqual(x,y);
    }
    if (mode==='timeout') {
      t.mock.timers.tick(575);await p;
      assert.equal(h.old.length,1);assert.equal(h.reports[0].handoffReady,'waiting');
    } else {
      const use=mode==='closed'||mode==='spare'?b:a;
      if(mode!=='prompt')use.message(ready);
      await new Promise(resolve=>setImmediate(resolve));
      use.message(audio(1,2));use.message(final('FLUSHED'));await p;
      const tts=h.reports.find(row=>row.stage==='ultra-tts-seed3');
      assert.equal(tts.handoffReady,mode==='ineligible'||mode==='prompt'?undefined:use===a?'primary':'spare');
      assert.equal(h.old.length,0);
      const next=r.send('继续。',{language:'zh'});
      use.message(audio(3,4));use.message(final('FLUSHED'));await next;
      assert.equal(h.pcm.length,2);
    }
    t.mock.timers.tick(1500);
    assert.equal(h.sockets.length,2);
    assert.equal(h.sockets.flatMap(ws=>ws.sent).filter(e=>e.event==='text').length,mode==='timeout'?0:2);
    r.close();h.release();
    assert.ok(h.sockets.every(ws=>ws.readyState===3));
  }
});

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

test('a late language or tone switch after a failed audible clause cannot reopen a closed Seed session',async()=>{
  const page=audio(...Buffer.concat(opusFixture().slice(0,3)));
  for (const suffix of ['[lang:fr]Bonjour.', '[soft]第二句。']) {
    const {sockets,createWebSocket}=socketHarness();
    const played=[],failures=[];
    const speech3=createSeed3Speech({apiKey:'example',transport:'ws',retryHttp:true,
      createWebSocket:(...args)=>{
        const ws=createWebSocket(...args),send=ws.send.bind(ws);
        queueMicrotask(()=>{if (ws.readyState===0) ws.open();});
        ws.send=data=>{
          send(data);
          const {event}=ws.sent.at(-1);
          queueMicrotask(()=>{
            if (ws.readyState!==1) return;
            if (event==='init') ws.message(ready);
            if (event==='flush') { ws.message(page); ws.message({event:'error'}); }
          });
        };
        return ws;
      }});
    const bridge=new UltraVoiceBridge({tools:[],onAudio:b=>played.push(b),
      onDiagnostic:e=>{if (e.stage==='ultra-tts-failed') failures.push(e);}},{
      speech3,createAsr:()=>({async connect(){},close(){}}),
      speak:async()=>assert.fail('No replay after the first sample'),
      chat:async function*(){
        yield {type:'text',text:'[lang:zh]第一句。'};
        await tick();
        yield {type:'text',text:suffix};
      },
    });
    try {
      await bridge.connect();
      await bridge.runTurn({speechEnd:2});
    } finally { bridge.close(); }
    await tick();
    assert(Buffer.concat(played).length>0);
    assert.equal(failures.length,1);
    assert(sockets.every(ws=>ws.readyState===3),'all sockets closed after '+suffix);
  }
});

test('a cold greeting can start a voice handshake while Ultra writes, without committing its language or text',async()=>{
  for (const language of ['auto','fr','hangup','no greeting']) {
    const {sockets,createWebSocket}=socketHarness();
    const speech3=createSeed3Speech({apiKey:'example',transport:'ws',createWebSocket,opus:false});
    const pending=Promise.withResolvers(),pcm=[],fallback=[];
    const bridge=new UltraVoiceBridge({tools:[],onAudio:b=>pcm.push(b)},{
      speech3,createAsr:()=>({async connect(){},close(){}}),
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

test('an explicit Japanese voice gets a native pronunciation instruction only on its own audio', async()=>{
  const requests=[];
  const t=trial({transport:'http',fetchImpl:async(url,opts)=>{
    requests.push(json(opts));
    return body(ready,audio(1,2),final('CLOSED'));
  }});
  const r=t.start();
  await r.send('四十八。',{language:'ja'});
  await r.send('四十八。',{language:'zh'});
  r.close();
  assert.deepEqual(requests.map(req=>req.language_code),['ja','zh']);
  assert.deepEqual(requests[0].voice_settings.instructions,['日本語の発音で自然に話してください。']);
  assert.equal(requests[0].voice_settings.dialect_boost,undefined);
  assert.equal(requests[1].voice_settings.instructions,undefined);
  assert.equal(requests[0].text,requests[1].text);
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

test('Seed remembers only an emitted voice, projects it to Ultra, and never carries a whisper to the next turn',async t=>{
  const requests=[],transcript=[],messages=[],outputs=[
    '[lang:shanghai][whispering]侬好呀。','[lang:ko]-','明朝见。','[lang:zh]明天见。',
    '[lang:en]One moment.','[lang:ja]こんにちは。','Check complete.','[lang:fr]Bonjour !',
  ];
  const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async (_,options)=>{
    requests.push(json(options));return reply();
  }});
  const bridge=new UltraVoiceBridge({tools:[],onAudio(){},onTranscript:(role,text)=>transcript.push(text)},
    {speech3,chat:async function*(args){
      messages.push(args.messages);
      yield {type:'text',text:outputs.shift()};
    },speak:async()=>{throw Error('unexpected fallback')},createAsr:()=>({connect:async()=>{},close(){}})});
  t.after(()=>bridge.close());
  await bridge.connect();
  const turn=async opts=>{
    if (!opts) bridge.history.push({role:'user',content:'[lang:ko]'});
    await bridge.runTurn({speechEnd:1,...opts});await tick();
  };
  await turn();
  assert.equal(bridge.spokenLanguage,'zh-CN-x-shanghai');
  assert.equal(bridge.nextPronunciation(),'zh-CN-x-shanghai');
  await turn();
  assert.equal(bridge.spokenLanguage,'zh-CN-x-shanghai');
  await turn();
  assert.ok(messages.at(-1).some(m=>m.role==='assistant' && m.content==='[lang:shanghai]侬好呀。'));
  assert.equal(requests[1].language_code,'zh-CN-x-shanghai');
  assert.equal(requests[1].text,'明朝见。');
  await turn();
  assert.equal(requests.at(-1).language_code,'zh');
  await turn();
  const previous=bridge.history.at(-1);
  previous.tool_calls=[{id:'test',type:'function',function:{name:'search',arguments:'{}'}}];
  bridge.history.push({role:'tool',tool_call_id:'test',content:'[lang:fr]'});
  await turn();
  assert.equal(bridge.spokenLanguage,'ja');
  assert.equal(bridge.nextPronunciation(),'auto');
  await turn({receiptId:'test'});
  assert.equal(requests.at(-1).language_code,'en');
  await turn({receiptId:'test'});
  assert.equal(requests.at(-1).language_code,'fr');
  for (const row of bridge.history.filter(m=>m.role==='assistant')) assert.doesNotMatch(row.content,/lang:|whispering/);
  assert.doesNotMatch(transcript.join(''),/lang:|whispering/);
});

test('acoustic evidence stays with its question and only replaces drafts with a different language estimate',async t=>{
  for (const [dialect,estimated,previous] of [['shanghai'],['ja'],['ko'],['yue'],['ja','ja'],['en','en'],
    ['zh',undefined,'zh'],['zh',undefined,'yue'],['ja][lang:fr'],[]]) {
    const accepted=['shanghai','ja','ko','yue','en','zh'].includes(dialect) ? dialect : undefined;
    const requests=[],audio=[],captions=[];
    const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async (_,options)=>{
      audio.push(json(options));return reply();
    }});
    const bridge=new UltraVoiceBridge({onAudio(){},onTranscript:(role,text)=>captions.push(text)},{
      speech3,speculateMs:1,chat:async function*({messages,signal}){
        requests.push({message:messages.at(-1).content,signal});
        // The agent still chooses pronunciation, even with a dialect observation.
        yield {type:'text',text:'[lang:zh]好的。'};
      },speak:async()=>{throw Error('unexpected fallback');},
      createAsr:()=>({connect:async()=>{},close(){},estimateLanguage:s=>s===text?estimated:undefined})});
    t.after(()=>bridge.close());
    const text='明天想出去玩。';
    await bridge.connect();
    if (previous) bridge.spokenLanguage=previous;
    bridge.speculate(text,1800);
    await new Promise(resolve=>setTimeout(resolve,12));
    assert.equal(requests[0].message,estimated?'[lang:'+estimated+']'+text:text);
    bridge.acceptUtterances([{text,definite:true,start_time:0,end_time:1950,
      additions:{source:'seed-realtime',acousticLanguage:dialect}}]);
    await tick();await tick();
    const redo=accepted!==estimated && previous!=='zh';
    assert.equal(requests.length,redo?2:1);
    const sent=accepted?'[lang:'+accepted+']'+text:text;
    assert.equal(requests.at(-1).message,previous==='zh'?text:sent);
    if (redo) assert(requests[0].signal.aborted);
    assert.equal(audio.at(-1).language_code,'zh');
    assert.deepEqual(bridge.voiceQuestion(),{role:'user',content:text});
    assert.doesNotMatch(captions.join(''),/lang:/);
    const follow='刚才我说的是什么话？';
    bridge.history.push({role:'user',content:follow});
    assert.deepEqual(bridge.messagesWith().filter(m=>m.role==='user').map(m=>m.content),[sent,follow]);
    assert.deepEqual(bridge.history.filter(m=>m.role==='user').map(m=>m.content),[text,follow]);
  }
});

test('an aligned continuation keeps its language only if the first part independently agrees',async t=>{
  for (const code of ['ja','fr',undefined]) {
    const first='待ってください。', last='请告诉我价格。';
    const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async()=>reply()});
    const bridge=new UltraVoiceBridge({onAudio(){}},{
      speech3,chat:async function*(){yield {type:'text',text:'[lang:ja]はい。'};},
      speak:async()=>{throw Error('unexpected fallback');},
      createAsr:()=>({connect:async()=>{},close(){},multilingual:true,
        estimateLanguage:s=>s===first?code:undefined})});
    t.after(()=>bridge.close());
    await bridge.connect();
    bridge.history.push({role:'user',content:first});bridge.mergeNext=first;
    bridge.acceptUtterances([{text:last,definite:true,start_time:1100,end_time:2430,
      additions:{source:'seed-realtime',acousticLanguage:'ja'}}]);
    const message=bridge.voiceQuestion();
    assert.equal(message.content,first+last);
    assert.equal(bridge.observedCode(message),code==='ja'?'[lang:ja]':'');
  }
});

test('a silent search keeps the original language observation across another caller, without choosing the response language',async t=>{
  const messages=[],audio=[],calls=[],caption=[];
  const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async (_,options)=>{
    audio.push(json(options));return reply();
  }});
  const bridge=new UltraVoiceBridge({onAudio(){},onToolCall:c=>calls.push(c),
    onTranscript:(role,text)=>caption.push(text),
    tools:[{type:'function',name:'web_search',parameters:{type:'object'}}]},
    {speech3,chat:async function*(args){
      messages.push(args.messages);
      if (messages.length===1) yield {type:'text',text:'[lang:fr]Avec plaisir.'};
      else if (messages.length===2)
        yield {type:'tools',calls:[{id:'lookup',name:'web_search',arguments:'{"query":"Paris"}'}]};
      else yield {type:'text',text:'[lang:ja]わかりました。'};
    },speak:async()=>{throw Error('unexpected fallback');},
      createAsr:()=>({connect:async()=>{},close(){},estimateLanguage:text=>text.startsWith('How')?'en':'fr'})});
  t.after(()=>bridge.close());
  await bridge.connect();
  bridge.history.push({role:'user',content:'Merci.'});
  await bridge.runTurn({speechEnd:1});await tick();
  const question={role:'user',content:'How much does it cost?'};
  bridge.history.push(question);
  await bridge.runTurn({speechEnd:2});await tick();
  assert.equal(calls.length,1);
  assert.equal(messages[1].at(-1).content,'[lang:en]How much does it cost?');
  assert.equal(bridge.toolLanguage('lookup'),undefined);
  const result={role:'tool',tool_call_id:'lookup',content:'[lang:fr] Prix'};
  const other={role:'user',content:'Merci encore.'};
  bridge.history.push(other,result);
  await bridge.runTurn({receiptId:'lookup'});await tick();
  const received=messages.at(-1);
  assert.match(received.at(-1).content,/\[lang:en\]/);
  assert.deepEqual(received.filter(m=>m.role==='user').map(m=>m.content),
    ['Merci.','[lang:en]How much does it cost?','Merci encore.']);
  assert.deepEqual(received.find(m=>m.role==='tool'),result);
  assert.equal(received.find(m=>m.tool_calls).tool_calls[0].function.arguments,'{"query":"Paris"}');
  assert.equal(question.content,'How much does it cost?');
  assert.equal(audio.at(-1).language_code,'ja');
  assert.doesNotMatch(caption.join(''),/lang:/);
});

test('a multilingual background receipt goes to the original question without tools and a script remains verbatim',async t=>{
  for (const script of [false,true]) {
    const requests=[],words=[],answers=[];
    const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async (_,options)=>{
      words.push(json(options));return reply();
    }});
    const bridge=new UltraVoiceBridge({onToolCall(){},onAudio(){},onTranscript:(role,text,final)=>{
      if (role==='assistant' && final) answers.push(text);
    },tools:[{type:'function',name:'delegate_to_v',parameters:{type:'object'}}]},{
      speech3,chat:async function*(args) {
        requests.push(args);
        if (requests.length===1) {
          yield {type:'text',text:'[lang:en]Let me check.'};
          yield {type:'tools',calls:[{id:'find',name:'delegate_to_v',arguments:'{"question":"prix"}'}]};
        } else yield {type:'text',text:'[lang:en]It costs ten euros.'};
      },speak:async(text,{onPcm})=>onPcm(Buffer.from(text)),
      createAsr:()=>({connect:async()=>{},close(){},estimateLanguage:()=> 'en'})});
    t.after(()=>bridge.close());
    await bridge.connect();
    bridge.history.push({role:'user',content:'How much is it?'});
    await bridge.runTurn({speechEnd:1});await tick();
    bridge.beginBackgroundTool('find','prix');await tick();
    const original='Le prix est de dix euros.';
    bridge.completeBackgroundTool('find',{result:original},{script,spokenText:original});await tick();
    assert.equal(requests.length,script?1:2);
    if (!script) {
      assert.deepEqual(requests[1].tools,[]);
      assert.equal(requests[1].messages[1].content,'[lang:en]How much is it?');
      assert.equal(JSON.parse(requests[1].messages.at(-1).content).result,original);
      assert.equal(words.at(-1).language_code,'en');
    }
    assert.equal(answers.at(-1),script?original:'It costs ten euros.');
  }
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

test('an expressive WS failure before speech gets a fresh Seed3 HTTP rendering, without changing language',async()=>{
  const requests=[];
  const h=trial({retryHttp:true,fetchImpl:async(_url,req)=>{requests.push(json(req));return reply();}});
  const r=h.start();
  const playback=r.send('Bonsoir.',{language:'fr',render:'[whispering]Bonsoir.'});
  h.sockets[0].emit('error',new Error('connect'));
  await playback;
  await r.send('Salut.',{language:'fr'});
  assert.deepEqual(requests.map(r=>r.language_code),['fr','fr']);
  assert.equal(requests[0].text,'[whispering]Bonsoir.');
  assert.deepEqual(h.old,[]);
  assert.equal(h.pcm.length,2);
  r.close();h.release();
});

test('a new silent clause can resume on the same Seed 3 voice, never retry emitted samples or switch mid-reply',async()=>{
  for(const mode of ['silent','partial','http-down','aborted']) {
    const requests=[];
    const h=trial({retryHttp:true,fetchImpl:async(url,req)=>{
      requests.push({url,body:json(req)});
      if(mode==='http-down')throw Error('offline');
      return reply();
    }});
    const r=h.start(), [ws]=h.sockets;
    const a=r.send('そうですね、',{language:'ja'});
    ws.open();ws.message(ready);ws.message(audio(7,8));ws.message(final('FLUSHED'));await a;
    const b=r.send('晴れです。',{language:'ja'});
    if(mode==='partial')ws.message(audio(3,4));
    if(mode==='aborted')r.abort();
    else ws.emit('error',new Error('reset'));
    if(mode==='silent')await b;
    else await assert.rejects(b);
    assert.equal(requests.length,mode==='silent'||mode==='http-down'?1:0);
    if(requests.length){
      assert.match(requests[0].url,/multi_female_xiaohe_taiwan_v3_uranus_bigtts\/streaming$/);
      assert.equal(requests[0].body.language_code,'ja');
      assert.equal(requests[0].body.text,'晴れです。');
    }
    assert.deepEqual([...Buffer.concat(h.pcm)],mode==='silent'?[7,8,1,2]:mode==='partial'?[7,8,3,4]:[7,8]);
    assert.deepEqual(h.old,[]);
    r.close();h.release();
  }
});

test('soft voice keeps dialect instructions, has no inline soft tag and restores normal settings on the next piece',async()=>{
  const t=trial(), r=t.start(()=>true);
  const lang='zh-CN-x-shanghai';
  r.prepare(lang,true);
  const first=t.sockets[0];
  first.open(); first.message(ready);
  assert.equal(first.sent[0].voice_settings.volume,0.78);
  assert.equal(first.sent[0].voice_settings.speed,0.94);
  assert.match(first.sent[0].voice_settings.instructions[0],/上海话/);
  assert.match(first.sent[0].voice_settings.instructions[1],/轻声/);
  const a=r.send('早呀。',{language:lang,soft:true});
  first.message(audio(1,2));first.message(final('FLUSHED'));await a;
  assert.equal(first.sent[1].content,'早呀。');
  r.prepare(lang,false);
  const b=r.send('再会。',{language:lang});
  const next=t.sockets.find(x=>x!==first && x.readyState!==3);
  next.open(); next.message(ready);
  assert.equal(next.sent[0].voice_settings.volume,undefined);
  next.message(audio(3,4));next.message(final('FLUSHED'));await b;
  r.close();t.discard();t.release();
  assert.equal(t.old.length,0);
});

test('silent opening retry is bounded, cancellation and an audible retry never switch voices',async()=>{
  for (const mode of ['silent','partial','cancelled','late']) {
    let deliver;
    const h=trial({retryHttp:true,openingRetryMs:40,timeoutMs:1000,fetchImpl:async(_,req)=>{
      if(mode==='late') {
        await new Promise(resolve=>req.signal.addEventListener('abort',resolve,{once:true}));
        return reply();
      }
      if(mode==='partial') return new Response(new ReadableStream({
        start(c){
          const send=x=>c.enqueue(new TextEncoder().encode(JSON.stringify(x)+'\n'));
          send(audio(5,6));
          deliver=()=>{send(final('CLOSED'));c.close();};
          req.signal.addEventListener('abort',()=>c.error(new Error('closed')),{once:true});
        }
      }));
      return new Promise((_,reject)=>req.signal.addEventListener('abort',()=>reject(new Error('closed')),{once:true}));
    }});
    const r=h.start(), playback=r.send('Bonjour.',{language:'fr'});
    h.sockets[0].emit('error',new Error('disconnected'));
    await tick();
    if(mode==='cancelled'){
      const stopped=assert.rejects(playback);
      r.abort();await stopped;
      assert.equal(h.pcm.length,0);
      assert.equal(h.old.length,0);
    }else{
      if(mode==='partial') {
        assert.equal(h.pcm.length,1);
        await new Promise(resolve=>setTimeout(resolve,70));
        deliver();
      }
      await playback;
      assert.deepEqual([...Buffer.concat(h.pcm)],mode==='partial'?[5,6]:[7,8]);
      assert.equal(h.reports.some(e=>e.stage==='ultra-tts-silent-retry'),mode!=='partial');
      assert.deepEqual(h.old,mode==='partial'?[]:[['Bonjour.','fr']]);
    }
    r.close();h.release();
  }
});

test('an opt-in slower handshake still fits the original first submission deadline, only one transport speaks',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const test=trial({openingSetupMs:600});
  const r=test.start(),ws=test.sockets[0];
  const ok=r.send('Quel plaisir !',{language:'fr'});
  t.mock.timers.tick(480);
  ws.open();
  t.mock.timers.tick(210);
  ws.message(ready);
  t.mock.timers.tick(800);
  ws.message(audio(1,2));
  ws.message(final('FLUSHED'));
  await ok;r.close();
  assert.equal(test.old.length,0);
  assert.equal(test.pcm.length,1);
  assert.equal(ws.sent.filter(e=>e.event==='text').length,1);
  for (const setup of [600,2000,NaN]) {
    const call=trial({openingSetupMs:setup});
    const turn=call.start(), late=call.sockets[0];
    const done=turn.send('欢迎。');
    t.mock.timers.tick(451);
    late.open();
    t.mock.timers.tick(299);
    late.message(ready);
    await done; turn.close();
    assert.equal(call.old.length,1);
    assert.equal(late.sent.some(e=>e.event==='text'),false);
  }
});

test('opted-in setup: only an unconfigured draft reserve may follow into the real reply',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const mode of ['available','aborted','expired','released','ordinary','bound','default']) {
    const a=trial({shareStandby:mode!=='default'});
    a.warm({opening:true});
    for (const s of a.sockets) s.open();
    assert.equal(a.sockets.length,2);
    if(mode==='bound')a.prime();
    const r=a.start(undefined,0,mode!=='ordinary');
    const before=r.send('Ciao!',{language:mode==='bound'?'auto':'it'});
    const chosen=a.sockets.find(s=>s.sent.some(f=>f.event==='init'));
    const unused=a.sockets.find(s=>s!==chosen);
    if (mode==='aborted') { r.abort(); await assert.rejects(before); }
    else {
      chosen.message(ready);chosen.message(audio(1,2));chosen.message(final('FLUSHED'));
      await before;
    }
    r.close();
    assert.equal(chosen.readyState,3);
    if (mode==='expired') t.mock.timers.tick(11000);
    if (mode==='released') a.release();
    if (mode==='available'||mode==='aborted'||mode==='bound'){
      assert.equal(unused.readyState,1,mode);
      assert.deepEqual(unused.sent,[]);
      const next=a.start(()=>true);
      const after=next.send('Merci.',{language:'fr'});
      assert.equal(a.sockets.length,2);
      assert.equal(unused.sent[0].event,'init');
      assert.equal(unused.sent[0].language_code,'fr');
      unused.message(ready);unused.message(audio(1,2));unused.message(final('FLUSHED'));
      await after;next.close();
    } else assert.equal(unused.readyState,3,mode);
    a.release();
    assert.ok(a.sockets.every(s=>s.readyState===3));
  }
});

test('overlap preview can use one independent unbound transport while the ordered queue keeps its forecast',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['ready','cold','abort','expire','default','draft','bound','rate','ordered','released']) {
    const x=trial({shareStandby:mode!=='default'});
    if(!['cold','rate','draft','default'].includes(mode))x.warm({opening:true});
    for(const s of x.sockets) s.open();
    const primary=x.start(()=>true,mode==='rate'?12:0,mode==='draft');
    if(mode==='cold')x.sockets[0].open();
    primary.anticipate('fr');
    if(mode==='bound')primary.anticipate('auto');
    if(mode==='ordered')primary.prepare('fr');
    primary.offerPreview();primary.offerPreview();
    const offered=x.reports.filter(e=>e.stage==='ultra-tts-standby' && e.reason.endsWith('-preview'));
    if(['default','rate','draft','bound','ordered'].includes(mode)){
      assert.equal(offered.length,0,mode);primary.close();x.release();continue;
    }
    assert.equal(offered.length,1);
    assert.equal(x.sockets.length,2);
    if(mode==='cold')x.sockets[1].open();
    const chosen=x.sockets.find(s=>s.sent.length)||x.sockets[0];
    const spare=x.sockets.find(s=>s!==chosen);
    assert.deepEqual(spare.sent,[]);
    if(mode==='released'||mode==='expire'){
      if(mode==='released')x.release();else t.mock.timers.tick(11000);
      assert.equal(spare.readyState,3);primary.close();continue;
    }
    const next=x.start(undefined,0,true);
    const preview=next.send('Hello.',{language:'en'});
    assert.equal(x.sockets.length,2);
    assert.equal(spare.sent[0].language_code,'en');
    if(mode==='abort'){next.abort();await assert.rejects(preview);}
    else {
      spare.message(ready);spare.message(audio(1,2));spare.message(final('FLUSHED'));
      await preview;
    }
    next.close();
    assert.equal(spare.readyState,3);
    assert.equal(chosen.readyState,1);
    const later=primary.send('Bonjour.',{language:'fr'});
    chosen.message(ready);chosen.message(audio(3,4));chosen.message(final('FLUSHED'));
    await later;
    assert.equal(chosen.sent[0].language_code,'fr');
    assert.deepEqual(chosen.sent.filter(f=>f.event==='text').map(f=>f.content),['Bonjour.']);
    primary.close();x.release();
  }
});

test('a draft after a long input can reopen one empty transport without reserving a language',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const mode of ['default','http','cold','prior','busy','released','expired','closing']) {
    const a=trial({shareStandby:mode!=='default',transport:mode==='http'?'http':'ws'});
    if(mode==='prior'||mode==='busy')a.warm({opening:true});
    for(const s of a.sockets)s.open();
    const busy=mode==='busy'?a.start(()=>true):null;
    const before=a.sockets.length;
    a.warm({forecast:true});a.warm({forecast:true});
    if(mode==='default'||mode==='http'||mode==='prior'){
      assert.equal(a.sockets.length,before,mode);a.release();continue;
    }
    const standby=a.sockets.at(-1);
    assert.equal(a.sockets.length,before+1,mode);
    standby.open();t.mock.timers.tick(1200);
    assert.deepEqual(standby.sent,[]);
    assert.equal(a.sockets.length,before+1,mode);
    if(mode==='released')a.release();
    else if(mode==='expired')t.mock.timers.tick(11000);
    else if(mode==='closing')standby.close();
    else {
      const draft=a.start(undefined,0,true);
      const sent=draft.send('Buongiorno.',{language:'it'});
      assert.equal(standby.sent[0].language_code,'it');
      standby.message(ready);standby.message(audio(1,2));standby.message(final('FLUSHED'));
      await sent; draft.close();
    }
    assert.equal(standby.readyState,3,mode);
    busy?.close();a.release();
    assert.ok(a.sockets.every(s=>s.readyState===3));
  }
});

test('revised turn does not lose its open, unbound reserve to two pending handshakes', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const mode of ['revision','default','released','expired','bound','warm','normal-close']) {
    const a = trial({shareStandby:mode !== 'default'});
    a.warm({speaking:true});
    for (const s of a.sockets) s.open();
    const first = a.start();
    first.anticipate('en');
    const bound = a.sockets.find(s=>s.sent.length);
    const empty = a.sockets.find(s=>!s.sent.length);
    bound.message(ready);
    if (mode === 'bound') first.anticipate('auto');
    a.warm({speaking:true});
    assert.equal(a.sockets.length,4);
    if (mode === 'warm') for (const s of a.sockets.slice(2)) s.open();
    if (mode === 'released') a.release();
    if (mode === 'expired') t.mock.timers.tick(12000);
    if (mode !== 'normal-close') first.abort();
    first.close();
    assert.equal(bound.readyState,3,mode);
    assert.ok(!a.sockets.some(s=>s.sent.some(m=>m.event==='text')));
    if (mode === 'revision') {
      assert.equal(empty.readyState,1);
      assert.deepEqual(empty.sent,[]);
      assert.equal(a.sockets.filter(s=>s.readyState!==3).length,2);
      const current = a.start();
      const sent = current.send('Bonjour.', {language:'fr'});
      assert.equal(empty.sent[0].language_code,'fr');
      assert.notEqual(empty.sent[0].session_id,bound.sent[0].session_id);
      empty.message(ready); empty.message(audio(1,2)); empty.message(final('FLUSHED'));
      await sent;
      assert.equal(a.old.length,0);
      assert.deepEqual(a.sockets.flatMap(s=>s.sent.filter(m=>m.event==='text').map(m=>m.content)),['Bonjour.']);
      current.close();
    } else assert.equal(empty.readyState,3,mode);
    a.release();
    assert.ok(a.sockets.every(s=>s.readyState===3),mode);
  }
});

test('a lab HTTP rescue may advance after a validated Opus end when the outer stream stalls',async()=>{
  const pages=opusFixture(), full=audio(...Buffer.concat(pages));
  let count=0, cancelled=0;
  const a=trial({opus:true,retryHttp:true,recoverOpusTail:true,fetchImpl:async()=>{
    if (++count>1) return body(full,final('CLOSED'));
    return new Response(new ReadableStream({
      start(c){c.enqueue(Buffer.from(JSON.stringify(full)+'\n'));},
      cancel(){cancelled++;}
    }));
  }});
  const r=a.start();
  const first=r.send('First.');
  a.sockets[0].emit('error',Error('unavailable'));
  await first;
  await r.send('Next.');
  r.close();a.release();
  assert.equal(count,2);
  assert.equal(cancelled,1);
  assert.deepEqual(a.pcm.map(b=>b.length),[2328,2328]);
  assert.deepEqual(a.old,[]);
  const flow=a.reports.find(e=>e.stage==='ultra-tts-flow');
  assert.equal(flow.completed,true);
  assert(flow.finalWaitMs<2000);
});

test('a late error, caller cancellation, partial page or missing EOS cannot be recovered as complete',async()=>{
  const pages=opusFixture();
  for (const mode of ['reject','abort','missing','truncated','ordinary']) {
    let stream;
    const encoded=Buffer.concat(mode==='missing'?pages.slice(0,3):pages);
    const sent=mode==='truncated'?Buffer.concat([encoded,Buffer.from('Ogg')]):encoded;
    const a=trial({opus:true,retryHttp:true,recoverOpusTail:mode!=='ordinary',fetchImpl:async()=>new Response(
      new ReadableStream({start(c){stream=c;c.enqueue(Buffer.from(JSON.stringify(audio(...sent))+'\n'));}}))});
    const r=a.start();
    const first=r.send('First.');
    a.sockets[0].emit('error',Error('unavailable'));
    await tick();
    if(mode==='abort')r.abort();
    if(mode==='reject')stream.enqueue(Buffer.from('{"event":"error"}\n'));
    stream.close();
    await assert.rejects(first);
    r.close();a.release();
    assert.equal(a.pcm.length,1);
    assert.deepEqual(a.old,[]);
  }
});

test('a WS setup failure must not expand the rest of a compressed reply to raw PCM',async()=>{
  for (const language of ['zh','fr','auto']) {
    const requests=[];
    const a=trial({opus:true,retryHttp:true,fetchImpl:async(_,req)=>{
      requests.push(json(req));
      const ogg=Buffer.concat(opusFixture());
      return body(audio(...ogg.subarray(0,31)),audio(...ogg.subarray(31)),final('CLOSED'));
    }});
    const r=a.start();
    const first=r.send('Hello.',{language});
    a.sockets[0].emit('error',Error('unavailable'));
    await first;
    await r.send('Again.',{language});
    r.close();a.release();
    assert.equal(requests.length,2);
    for (const req of requests) {
      assert.deepEqual(req.output_format,{format:'ogg_opus',sample_rate:48000,bit_rate:64000});
      assert.equal(req.language_code,language);
    }
    assert.deepEqual(a.old,[]);
    assert.deepEqual(a.pcm.map(p=>p.length),[2328,2328]);
  }
});

test('the compressed HTTP rescue must not repeat an audible prefix when its last page is lost',async()=>{
  const pages=opusFixture();
  const a=trial({opus:true,retryHttp:true,fetchImpl:async()=>body(
    audio(...Buffer.concat(pages.slice(0,3))),final('CLOSED'))});
  const r=a.start();
  const first=r.send('Bonjour.',{language:'fr'});
  a.sockets[0].emit('error',Error('unavailable'));
  await assert.rejects(first,/incomplete Opus/);
  assert.deepEqual(a.pcm.map(p=>p.length),[648]);
  assert.deepEqual(a.old,[]);
  r.close();a.release();
});

function queuedVoice() {
  const {sockets,createWebSocket}=socketHarness();
  const pcm=[],reports=[],captions=[];
  const speech3=createSeed3Speech({apiKey:'example',transport:'ws',shareStandby:true,createWebSocket});
  const bridge=new UltraVoiceBridge({tools:[],onAudio:b=>pcm.push(b),onDiagnostic:e=>reports.push(e),
    onTranscript:(_role,text)=>captions.push(text)},{
    speech3,chat:async function*(){},speak:async()=>assert.fail('No legacy replay'),
    createAsr:()=>({async connect(){},close(){}}),
  });
  const {speech}=bridge.beginResponse({openSpeech:bridge.openSpeech,replace:true});
  return {speech,bridge,pcm,reports,captions,sockets};
}

test('only a live, ordered next clause can use a proven standby during a gap; captions and PCM wait for flush',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const [head,tags,first,end]=opusFixture();
  const page=audio(...head,...tags,...first),tail=audio(...end);
  const phrase=(text,opts={})=>({text,render:text,language:'fr',...opts});
  for(const mode of ['done','streaming','interrupt','cut','failed','new language','soft','held','previous failed','unhealthy','normal']){
    now=0;
    const {speech,bridge,pcm,reports,captions,sockets}=queuedVoice();
    try{
      const [ws]=sockets;
      let gate;
      if(mode==='held') {
        gate=Promise.withResolvers();
        bridge.response.inputWait=gate.promise;
      }
      speech.add(phrase('Un.'));
      speech.add(phrase('Deux.',mode==='new language'?{language:'en'}:mode==='soft'?{soft:true}:{}));
      ws.open();ws.message(ready);
      now=50;ws.message(page);await tick();
      assert.deepEqual(captions,gate?[]:['Un.']);
      if(mode==='normal'){
        now=250;ws.message(tail);ws.message(final('FLUSHED'));await tick();
        assert.equal(sockets.length,1);
        assert.equal(ws.sent.at(-2).content,'Deux.');
        ws.message(page);ws.message(tail);ws.message(final('FLUSHED'));
        await speech.close();
        assert.deepEqual(captions,['Un.','Deux.']);
        continue;
      }
      now=700;t.mock.timers.tick(650);
      assert.equal(sockets.length,2);
      const spare=sockets[1];
      now+=40;spare.open();
      now+=mode==='unhealthy'?800:35;
      spare.message(ready);await tick();
      if(['new language','soft','held','unhealthy'].includes(mode)){
        assert.deepEqual(spare.sent.map(e=>e.event),['init'],mode);
        if(gate){bridge.response.inputWait=null;gate.resolve();}
        await speech.abort();
        continue;
      }
      assert.deepEqual(spare.sent.map(e=>e.event),['init','text','flush'],mode);
      assert.equal(spare.sent[1].content,'Deux.');
      spare.message(page);
      if(mode==='failed')spare.emit('error',Error('lost'));
      else if(mode!=='streaming') {spare.message(tail);spare.message(final('FLUSHED'));}
      await tick();
      assert.deepEqual(pcm.map(b=>b.length),[648]);
      assert.deepEqual(captions,['Un.']);
      if(mode==='interrupt'){
        await speech.abort();
        assert(sockets.every(ws=>ws.readyState===3));
        assert.deepEqual(pcm.map(b=>b.length),[648]);continue;
      }
      if(mode==='cut')speech.endAfterCurrent();
      if(mode==='previous failed')ws.emit('error',Error('lost'));
      else {now+=1000;ws.message(tail);ws.message(final('FLUSHED'));}
      await tick();
      if(mode==='cut'||mode==='previous failed'){
        await speech.close();
        assert.deepEqual(captions,['Un.']);
        assert.deepEqual(pcm.map(b=>b.length),mode==='cut'?[648,1680]:[648]);
        continue;
      }
      if(mode==='failed'){
        assert.equal(ws.sent.at(-2).content,'Deux.');
        assert.deepEqual(pcm.map(b=>b.length),[648,1680]);
        ws.message(page);ws.message(tail);ws.message(final('FLUSHED'));
      }else {
        assert.equal(ws.readyState,3);
        assert.equal(sockets.length,2);
        assert.equal(spare.sent.filter(f=>f.event==='text').length,1);
        if(mode==='streaming'){
          assert.deepEqual(pcm.map(b=>b.length),[648,1680,648]);
          spare.message(tail);spare.message(final('FLUSHED'));
        }
      }
      await speech.close();
      assert.deepEqual(captions,['Un.','Deux.']);
      assert.deepEqual(pcm.map(b=>b.length),[648,1680,648,1680]);
      assert.equal(reports.filter(e=>e.stage==='ultra-tts-seed3' && e.prefetched).length,mode==='failed'?0:1);
    }finally {await speech.abort();bridge.close();}
  }
});

test('slow provider frames log timing and format only, separate packet gaps from missing playable audio',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const a=trial({opus:true}), r=a.start(), [ws]=a.sockets;
  const [head,tags,first,end]=opusFixture();
  const p=r.send('Example.');
  ws.open();ws.message(ready);
  now=10;ws.message(audio(...head,...tags,...first));
  now=410;ws.message(audio(...end.subarray(0,2)));
  now=1010;ws.message(audio(...end.subarray(2)));
  ws.message(final('FLUSHED'));await p;r.close();
  const flow=a.reports.filter(e=>e.stage==='ultra-tts-flow');
  assert.equal(flow.length,1);
  assert.deepEqual(flow[0],{stage:'ultra-tts-flow',transport:'ws',codec:'opus',packets:3,completed:true,
    payloadBytes:head.length+tags.length+first.length+end.length,maxDecodeMs:0,
    audioMs:49,maxPacketGapMs:600,maxPcmGapMs:1000,maxDeficitMs:987,finalWaitMs:0});
});

test('recheck a proven but higher-latency standby during silence, without waiting for the missing packet',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const {speech,bridge,sockets,pcm,captions}=queuedVoice();
  const [head,tags,first,end]=opusFixture();
  try{
    speech.add({text:'Alpha.',render:'Alpha.',language:'en'});
    speech.add({text:'Bravo.',render:'Bravo.',language:'en'});
    const [ws]=sockets;
    ws.open();ws.message(ready);
    ws.message(audio(...head,...tags,...first));await tick();
    now=520;t.mock.timers.tick(520);
    const backup=sockets[1];backup.open();
    now=760;t.mock.timers.tick(240);backup.message(ready);await tick();
    assert.deepEqual(backup.sent.map(e=>e.event),['init']);
    now=1000;t.mock.timers.tick(240);await tick();
    assert.equal(backup.sent.at(-2)?.content,'Bravo.');
    backup.message(audio(...head,...tags,...first));
    speech.endAfterCurrent();
    assert.equal(backup.sent.at(-1).event,'interrupt');
    assert.equal(backup.readyState,3);
    ws.message(audio(...end));ws.message(final('FLUSHED'));
    await speech.close();
    assert.deepEqual(captions,['Alpha.']);
    assert.deepEqual(pcm.map(b=>b.length),[648,1680]);
  }finally{await speech.abort();bridge.close();}
});

test('a clause arriving during a long stall still gets the warm route; the exact pong only measures the stalled path',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const {speech,bridge,sockets,pcm,captions,reports}=queuedVoice();
  const [head,tags,first,end]=opusFixture();
  try{
    speech.add({text:'A.',render:'A.',language:'en'});
    const [ws]=sockets;
    let tag;
    ws.ping=value=>{tag=value;};
    ws.open();ws.message(ready);ws.message(audio(...head,...tags,...first));await tick();
    now=520;t.mock.timers.tick(520);
    const backup=sockets[1];backup.open();
    now=600;t.mock.timers.tick(80);backup.message(ready);await tick();
    assert.deepEqual(backup.sent.map(e=>e.event),['init']);
    now=1800;t.mock.timers.tick(1200);
    speech.add({text:'B.',render:'B.',language:'en'});
    assert.equal(backup.sent.at(-2).content,'B.');
    backup.message(audio(...head,...tags,...first,...end));backup.message(final('FLUSHED'));
    now=2000;t.mock.timers.tick(200);
    assert(tag);
    ws.emit('pong',Buffer.from('not this ping'));
    now=2093;ws.emit('pong',Buffer.from(tag));
    now=2400;ws.message(audio(...end));ws.message(final('FLUSHED'));
    await speech.close();
    assert.deepEqual(captions,['A.','B.']);
    assert.deepEqual(pcm.map(b=>b.length),[648,1680,2328]);
    assert.equal(reports.find(e=>e.stage==='ultra-tts-flow').maxProbeMs,93);
    assert(!JSON.stringify(reports).includes(tag));
  }finally{await speech.abort();bridge.close();}
});

test('after a spoken WS clause, HTTP preserves compressed rendering and language across the rest of the reply',async()=>{
  const ogg=Buffer.concat(opusFixture());
  const requests=[];
  const h=trial({retryHttp:true,opus:true,shareStandby:true,fetchImpl:async(_,request)=>{
    requests.push(json(request));
    return body(audio(...ogg),final('CLOSED'));
  }});
  const r=h.start(), [ws]=h.sockets;
  const p=r.send('Good morning.',{language:'en'});
  ws.open();ws.message(ready);ws.message(audio(...ogg));ws.message(final('FLUSHED'));await p;
  const q=r.send('The garden.',{language:'en',render:'[happy]The garden.'});
  ws.emit('error',Error('unavailable'));await q;
  await r.send('おはよう。',{language:'ja',soft:true});
  r.close();h.release();
  assert.deepEqual(h.old,[]);
  assert.deepEqual(requests.map(e=>[e.language_code,e.text,e.output_format.format]),
    [['en','[happy]The garden.','ogg_opus'],['ja','おはよう。','ogg_opus']]);
  assert.equal(requests[1].voice_settings.volume,0.78);
  assert.deepEqual(h.pcm.map(b=>b.length),[2328,2328,2328]);
  assert.deepEqual(h.reports.filter(e=>e.stage==='ultra-tts-seed3').map(e=>[e.transport,e.codec]),
    [['ws','opus'],['http','opus'],['http','opus']]);
});

test('an adopted partial standby is not replayed on failure or followed by a queued third clause',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const {speech,bridge,sockets,pcm,captions,reports}=queuedVoice();
  const [head,tags,first,end]=opusFixture();
  try{
    for(const text of ['A.','B.','C.'])speech.add({text,render:text,language:'en'});
    const [ws]=sockets;
    ws.open();ws.message(ready);ws.message(audio(...head,...tags,...first));await tick();
    now=550;t.mock.timers.tick(550);
    const backup=sockets[1];backup.open();now=630;backup.message(ready);await tick();
    backup.message(audio(...head,...tags,...first));
    ws.message(audio(...end));ws.message(final('FLUSHED'));await tick();
    assert.deepEqual(captions,['A.','B.']);
    backup.emit('error',Error('test'));
    await speech.close();
    assert.deepEqual(pcm.map(b=>b.length),[648,1680,648]);
    assert.deepEqual(sockets.flatMap(ws=>ws.sent.filter(e=>e.event==='text').map(e=>e.content)),['A.','B.']);
    assert.equal(reports.filter(e=>e.stage==='ultra-tts-failed').length,1);
  }finally{await speech.abort();bridge.close();}
});

test('HTTP rescue distinguishes a fragmented line from an idle response with the same audio gap',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const [head,tags,first,end]=opusFixture();
  const opening=JSON.stringify(audio(...head,...tags,...first))+'\n';
  const rest=JSON.stringify(audio(...end))+'\n'+JSON.stringify(final('CLOSED'))+'\n';
  for(const mode of ['drip','idle','fast']){
    now=0;
    let controller;
    const response=new Response(new ReadableStream({start(c){controller=c;}}));
    const a=trial({opus:true,retryHttp:true,fetchImpl:async()=>response});
    const r=a.start();
    const done=r.send('Example.',{language:'en'});
    a.sockets[0].emit('error',Error('unavailable'));
    await tick();
    const feed=async (time,line)=>{now=time;controller.enqueue(Buffer.from(line));await tick();};
    await feed(0,opening+(mode==='drip'?rest.slice(0,12):''));
    assert.deepEqual(a.pcm.map(b=>b.length),[648]);
    if(mode==='drip'){
      await feed(200,rest.slice(12,40));
      await feed(400,rest.slice(40,70));
      await feed(600,rest.slice(70));
    }else await feed(mode==='fast'?140:600,rest);
    await done;r.close();a.release();
    assert.deepEqual(a.pcm.map(b=>b.length),[648,1680]);
    const events=a.reports.filter(e=>e.stage==='ultra-tts-flow');
    if(mode==='fast'){assert.equal(events.length,0);continue;}
    assert.equal(events.length,1);
    const [flow]=events;
    assert.equal(flow.maxPacketGapMs,600);
    assert.equal(flow.bodyChunks,mode==='drip'?4:2);
    assert.equal(flow.maxBodyGapMs,mode==='drip'?200:600);
    assert.equal(flow.maxJsonlSpanMs,mode==='drip'?600:0);
    assert(!JSON.stringify(flow).includes('Example'));
  }
});

test('joined Seed items keep the source language with each confirmed span, even across an unknown middle piece',async t=>{
  const requests=[],captions=[];
  const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async()=>reply()});
  const bridge=new UltraVoiceBridge({onAudio(){},onTranscript:(role,text)=>captions.push(text)},{
    speech3,chat:async function*({messages}){
      requests.push(messages.at(-1).content);
      yield {type:'text',text:'…'};
    },speak:async()=>{throw Error('unexpected fallback');},
    createAsr:()=>({connect:async()=>{},close(){},multilingual:true,estimateLanguage:()=>undefined})});
  t.after(()=>bridge.close());
  await bridge.connect();
  const pieces=['明天出发。','还有，','车站在哪？','随时都行。'];
  for (const [i,acousticLanguage] of ['shanghai',undefined,'ja','other'].entries()) {
    if (i) bridge.mergeNext=bridge.voiceQuestion().content;
    bridge.acceptUtterances([{text:pieces[i],definite:true,start_time:i*1800,end_time:(i+1)*1800,
      additions:{source:'seed-realtime',acousticLanguage}}]);
    await tick();await tick();
  }
  const content=pieces.join(''),m=bridge.voiceQuestion();
  assert.equal(m.content,content);
  assert.equal(bridge.observedCode(m),'');
  const expected='[lang:shanghai]明天出发。还有，[lang:ja]车站在哪？【原声语种检测：其他语种，未细分】随时都行。';
  assert.equal(bridge.messagesWith().at(-1).content,expected);
  assert.equal(requests.at(-1),expected);
  assert.doesNotMatch(captions.join(''),/lang:|原声语种/);
  assert.equal(bridge.annotatedSpeech(m,pieces[2],pieces[0].length+pieces[1].length),'[lang:ja]车站在哪？');
  assert.equal(bridge.annotatedSpeech(m,pieces[2],0),undefined);
  assert.equal(bridge.annotatedSpeech(m,pieces[1],pieces[0].length),undefined);
  bridge.history.push({role:'user',content:'新的一句。'});
  assert.equal(bridge.messagesWith().at(-1).content,'新的一句。');
  assert.equal(bridge.messagesWith().find(m=>m.role==='user').content,expected);
});

test('the rolling ASR receives only confirmed microphone speech and a matching fully played answer, not model annotations or tools',async t=>{
  const dialog=[],calls=[];
  const speech3=createSeed3Speech({apiKey:'example',transport:'http',opus:false,fetchImpl:async()=>reply()});
  const conversation={caller:x=>dialog.push(['user',x]),played:x=>dialog.push(['assistant',x])};
  let drained;
  const bridge=new UltraVoiceBridge({onAudio(){},completedPlayout:()=>drained},{
    speech3,agentFloor:true,chat:async function*({messages}){
      calls.push(messages.at(-1).content);yield {type:'text',text:'[lang:shanghai]好呀。'};
    },speak:async()=>{},createAsr:()=>({conversation,connect:async()=>{},close(){},multilingual:true})});
  t.after(()=>bridge.close());
  await bridge.connect();
  bridge.history.push({role:'system',content:'private context'},{role:'user',content:'old question'},
    {role:'tool',content:'private results'});
  const text='那明天再见。';
  bridge.acceptUtterances([{text,definite:true,start_time:0,end_time:1100,
    additions:{source:'seed-realtime',acousticLanguage:'shanghai'}}]);
  await tick();await tick();
  assert.match(calls[0],/原声语种估计为上海话.*\[lang:shanghai\]那明天再见/);
  assert.equal(bridge.overlapReading(text),calls[0]);
  assert.equal(bridge.overlapReading('unrelated'),'unrelated');
  assert.deepEqual(dialog,[['user',text]]);
  assert.equal(bridge.voiceQuestion().content,text);
  const message={role:'assistant',content:'好呀。'};
  bridge.history=[bridge.voiceQuestion(),message];
  bridge.lastSpokenId='id';
  bridge.completedReply={id:'id',message,sent:message.content};
  drained='earlier';
  bridge.playbackState(true);bridge.playbackState(false);
  assert.deepEqual(dialog,[['user',text]]);
  drained='id';
  bridge.playbackState(true);bridge.playbackState(false);
  bridge.playbackState(false);
  assert.deepEqual(dialog,[['user',text],['assistant','好呀。']]);
  bridge.acceptUtterances([{text:'tentative words',definite:true,start_time:1200,end_time:2000,additions:{source:'stream'}}]);
  assert.equal(dialog.length,2);
});
