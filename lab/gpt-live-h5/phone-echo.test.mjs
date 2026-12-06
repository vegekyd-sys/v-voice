import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {iphoneBrowserEcho} from './phone-echo.mjs';

test('mobile Safari Seed microphone attenuates delayed playback and preserves overlapping speech', async t => {
  assert(iphoneBrowserEcho('gemini-4-live', {userAgent:'iPhone'}));
  assert(!iphoneBrowserEcho('seedrealtime', {userAgent:'iPhone'}));
  assert(!iphoneBrowserEcho('seeduplex', {userAgent:'iPhone'}));
  assert(!iphoneBrowserEcho('gemini-4-live', {userAgent:'Macintosh', platform:'MacIntel', maxTouchPoints:0}));
  const vendor = new URL('./assets/tv-aec/', import.meta.url);
  const scope = {module:{exports:{}}, require:createRequire(import.meta.url), exports:{}, process, Buffer,
    console, setTimeout, clearTimeout, TextDecoder, TextEncoder, __dirname:vendor.pathname};
  vm.runInNewContext(readFileSync(new URL('webrtcaec3-0.3.0.js', vendor), 'utf8'), scope);
  let onMessage, out;
  const ready = new Promise(resolve => { onMessage = resolve; });
  const worker = {self:{}, WebRtcAec3:scope.module.exports, importScripts() {}, postMessage(data) {
    if (data.type === 'ready') onMessage();
    else out = new Int16Array(data.buffer);
  }};
  vm.runInNewContext(readFileSync(new URL('./phone-echo-worker.js', import.meta.url), 'utf8'), worker);
  await ready;
  const echoDelay = new Float32Array(1920);
  let seed = 42, raw = 0, clean = 0;
  const nearSamples = [], cleanSamples = [];
  for (let f = 0; f < 420; f++) {
    const ref = new Float32Array(480), mic = new Int16Array(480);
    for (let i = 0; i < 480; i++) {
      const time = f * 480 + i, pos = time % echoDelay.length;
      seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
      ref[i] = (seed / 4294967296 - .5) * .35;
      const near = f >= 300 ? .07 * Math.sin(time * .061) + .04 * Math.sin(time * .164) : 0;
      mic[i] = Math.round((near + echoDelay[pos] * .5) * 32768);
      echoDelay[pos] = ref[i];
      if (f >= 340) nearSamples.push(near);
    }
    worker.self.onmessage({data:{type:'render', sampleRate:24000, buffer:ref.buffer}});
    worker.self.onmessage({data:{type:'capture', sequence:f, buffer:mic.buffer.slice(0)}});
    assert.equal(out.length,480);
    for (let i = 0; i < out.length; i++) {
      if (f >= 200 && f < 290) { raw += mic[i] ** 2; clean += out[i] ** 2; }
      if (f >= 340) cleanSamples.push(out[i] / 32768);
    }
  }
  const reduction = 10 * Math.log10(raw / clean);
  let correlation = 0;
  for (let lag = 0; lag <= 500; lag += 2) {
    let dot = 0, x2 = 0, y2 = 0;
    for (let i = 500; i < nearSamples.length; i += 3) {
      const x = nearSamples[i-lag], y = cleanSamples[i];
      dot += x*y; x2 += x*x; y2 += y*y;
    }
    correlation = Math.max(correlation,dot / Math.sqrt(x2*y2));
  }
  t.diagnostic(`synthetic echo reduction ${reduction.toFixed(1)} dB, overlapping near speech correlation ${correlation.toFixed(3)}`);
  assert(reduction > 15);
  assert(correlation > .75);
});

test('phone playback waits for echo startup and a failed worker releases queued speech in order', async t => {
  let worker;
  class FakeWorker {
    constructor() { worker = this; }
    postMessage() {}
    terminate() {}
  }
  const saved = globalThis.Worker;
  globalThis.Worker = FakeWorker;
  t.after(() => { if (saved) globalThis.Worker = saved; else delete globalThis.Worker; });
  const {openPhoneEcho} = await import('./phone-echo.mjs');
  const frames = [], echo = openPhoneEcho(value => frames.push(value));
  let started = false;
  echo.initialized.then(() => { started = true; });
  await Promise.resolve();
  assert.equal(started,false);
  worker.onmessage({data:{type:'ready'}});
  await echo.initialized;
  assert.equal(started,true);
  const first = new ArrayBuffer(960), second = new ArrayBuffer(960);
  echo.capture(first);
  echo.capture(second);
  assert.equal(frames.length,0);
  worker.onerror();
  assert.deepEqual(frames,[first,second]);
  echo.close();
  const failed = openPhoneEcho(() => {});
  worker.onerror();
  await failed.initialized;
  failed.close();
});
