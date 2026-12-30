import test from 'node:test';
import assert from 'node:assert/strict';
import instantiate from 'opusscript/build/opusscript_native_wasm.js';
import {createMicDecoder, createOpusDownlink} from '../realtime-direct-tools/opus-downlink.mjs';
import {createTvMicEncoder, createTvOpusDecoder} from './tv-opus.mjs';

test('TV Opus chunks preserve PCM timing across arbitrary boundaries and independent interrupts', t => {
  const encoder = createOpusDownlink(), decoder = createTvOpusDecoder(instantiate());
  t.after(() => { encoder.close(); decoder.close(); });
  assert.equal(encoder.encode(Buffer.alloc(10)), null);
  for (const samples of [480, 8192, 12345]) {
    const signal = Int16Array.from({length:samples}, (_, i) => 9000 * Math.sin(i * .089) + 5000 * Math.cos(i * .16));
    const encoded = encoder.encode(Buffer.from(signal.buffer));
    const received = new Int16Array(decoder.decode(encoded).buffer);
    assert.equal(received.length, samples);
    let agree = 0, total = 0, power = 0;
    for (let i = 0; i < samples; i++) { agree += signal[i] * received[i]; total += signal[i] ** 2; power += received[i] ** 2; }
    assert.ok(agree / Math.sqrt(total * power) > .92, 'speech-band signal is aligned after trimming the codec delay');
    if (samples > 1000) assert.ok(JSON.stringify(encoded).length < signal.byteLength / 3);
    assert.deepEqual(decoder.decode(encoded), new Uint8Array(received.buffer));
  }
  assert.throws(() => decoder.decode({samples:1000, packets:[]}));
});

test('TV microphone delivers continuous 20, 40 and 60 ms frames through the relay', t => {
  const encoder = createTvMicEncoder(instantiate()), decoder = createMicDecoder();
  t.after(() => { encoder.close(); decoder.close(); });
  let position = 0;
  for (const length of [480, 960, 1440, 1440]) {
    const signal = Int16Array.from({length}, (_, i) => 12000 * Math.sin((position + i) * .075));
    const packet = encoder.encode(new Uint8Array(signal.buffer));
    const received = decoder.decode(packet);
    assert.equal(received.length, signal.byteLength);
    assert.ok(packet.length < signal.byteLength / 3);
    let correlation = 0, power = 0, reference = 0;
    for (let i = 180; i < length; i++) {
      const decoded = received.readInt16LE(i * 2), input = signal[i - 156];
      correlation += decoded * input; power += decoded ** 2; reference += input ** 2;
    }
    assert.ok(correlation / Math.sqrt(power * reference) > .90);
    position += length;
  }
  assert.throws(() => decoder.decode(''));
});

// A made-up voiced vowel gliding in pitch, harmonics up to 2.4 kHz, at 24 kHz.
const vowel = n => { let phase = 0; return Int16Array.from({length:n}, (_, i) => {
  phase += 2 * Math.PI * (140 + 60 * Math.sin(2 * Math.PI * 1.3 * i / 24000)) / 24000;
  let v = 0; for (let h = 1; h <= 12; h++) v += Math.sin(h * phase) / h; return Math.round(5000 * v);
}); };
// What a listener hears above 4 kHz, where the vowel has nothing: windowed-sinc high-pass.
const hissDb = (reference, heard) => {
  let voice = 0, hiss = 0;
  for (let i = 1000; i < reference.length - 1000; i++) {
    let v = 0;
    for (let k = -8; k <= 8; k++) v += (k ? -Math.sin(Math.PI * k / 3) / (Math.PI * k) : 2 / 3) * (.54 + .46 * Math.cos(Math.PI * k / 9)) * heard[i + k];
    voice += reference[i] ** 2; hiss += v * v;
  }
  return 10 * Math.log10(hiss / voice);
};

test('V\'s voice in 20 ms chunks (GPT Live) joins up without a hiss at the seams', t => {
  const encoder = createOpusDownlink(), decoder = createTvOpusDecoder(instantiate());
  t.after(() => { encoder.close(); decoder.close(); });
  const input = vowel(24000), heard = [];
  for (let at = 0; at < input.length; at += 480) heard.push(...new Int16Array(decoder.decode(encoder.encode(Buffer.from(input.buffer, at * 2, 960), 'reply|')).buffer));
  assert.equal(heard.length, input.length);
  // Each chunk primed with a copy of its own onset and cut two samples early: -29 dB.
  assert.ok(hissDb(input, heard) < -38, `hiss ${hissDb(input, heard).toFixed(1)} dB`);
});

test('a chunk is primed with what really came before it: the same reply\'s last chunk, otherwise silence', t => {
  const encoder = createOpusDownlink(), fresh = createOpusDownlink();
  t.after(() => { encoder.close(); fresh.close(); });
  const input = Buffer.from(vowel(4800).buffer), first = input.subarray(0, 4800), second = input.subarray(4800);
  encoder.encode(first, 'a|');
  const anotherReply = encoder.encode(second, 'b|');
  assert.deepEqual(anotherReply, fresh.encode(second, 'b|'), 'a new reply starts from silence, whatever was sent before');
  encoder.encode(first, 'a|');
  assert.notDeepEqual(encoder.encode(second, 'a|').packets[0], anotherReply.packets[0], 'the same reply goes on from its own audio');
});

test('the bootstrap and a separately loaded phone bundle share one download up to and after dial',async()=>{
  const a=await import('./tv-opus.mjs?login'),b=await import('./tv-opus.mjs?engine');
  const doc={baseURI:'https://fixture.invalid/voice/?entry=fixture#access=fixture'};
  let count=0,resolve;
  const wait=new Promise(r=>{resolve=r});
  const entered=[];
  const req=async(url,options)=>{
    count++;
    entered.push([url.href,options?.priority]);
    return {ok:true,arrayBuffer:()=>wait};
  };
  const early=a.opusBytes(doc,req,true);
  await new Promise(r=>setImmediate(r));
  assert.equal(b.opusBytes(doc,req),early);
  assert.deepEqual(entered,[['https://fixture.invalid/voice/assets/opus-0.1.1/decoder.wasm','low']]);
  const bytes=new ArrayBuffer(320);
  resolve(bytes);
  assert.equal(await early,bytes);
  assert.equal(await b.opusBytes(doc,req),bytes);
  assert.equal(count,1);
  await b.opusBytes({baseURI:doc.baseURI},req);
  assert.equal(count,2);
});

test('a failed Opus hint never owns the next demand',async()=>{
  const {opusBytes}=await import('./tv-opus.mjs');
  for(const failure of [()=>{ throw Error('offline') },async()=>({ok:false}),
    async()=>({ok:true,arrayBuffer:async()=>{throw Error('dropped')}})]){
    const doc={baseURI:'https://fixture.invalid/'};
    assert.equal(await opusBytes(doc,failure,true),null);
    const good=new ArrayBuffer(1);
    assert.equal(await opusBytes(doc,async()=>({ok:true,arrayBuffer:async()=>good})),good);
  }
});

test('a complete HTTP response rejected by the decoder can be retried on the next call',async t=>{
  const {mkdtemp,writeFile,mkdir,rm}=await import('node:fs/promises');
  const {pathToFileURL}=await import('node:url');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const root=await mkdtemp(join(tmpdir(),'phone-opus-'));
  const dir=join(root,'assets','opus-0.1.1');
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,'decoder.mjs'),"export default ({wasmBinary})=>{if(!wasmBinary.byteLength)throw Error('empty');return {ok:true}}");
  const {opusBytes,warmTvOpus}=await import('./tv-opus.mjs?response-failure-test');
  const saved=Object.getOwnPropertyDescriptor(globalThis,'document');
  t.after(()=>{if(saved)Object.defineProperty(globalThis,'document',saved);else delete globalThis.document;});
  globalThis.document={baseURI:pathToFileURL(join(root,'index.html')).href};
  let size=0;
  const fetcher=t.mock.method(globalThis,'fetch',async()=>({ok:true,arrayBuffer:async()=>new ArrayBuffer(size++)}));
  await opusBytes(document,fetch,true);
  assert.equal(await warmTvOpus(),null);
  assert.deepEqual(await warmTvOpus(),{ok:true});
  assert.equal(fetcher.mock.callCount(),2);
});
