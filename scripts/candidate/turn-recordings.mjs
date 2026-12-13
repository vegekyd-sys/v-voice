// Offline only. Run next to the material. Never log names, transcripts or audio.
// node scripts/candidate/turn-recordings.mjs RECORDING_DIR [VOICE_CHECKOUT]
import {readdir, readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const [directory, checkout] = process.argv.slice(2);
if (!directory) throw Error('Pass a directory of mono 16/24 kHz PCM16 WAVs or 24 kHz s16le .pcm files');
const root = checkout ?? resolve(import.meta.dirname, '../..');
const load = name => import(pathToFileURL(resolve(root, 'lab', name + '.mjs')));
const {PcmResampler, Pcm24To16Resampler} = await load('realtime-direct-tools/pcm-input');
const {createSpeechEvidence} = await load('realtime-direct-tools/speech-evidence');
const {modelTraits} = await load('realtime-direct-tools/capabilities');
const {PcmPlaybackQueue} = await load('gpt-live-h5/relay-audio');

function unpack(raw, wav) {
  if (!wav) return {rate: 24000, pcm: raw};
  assert.equal(raw.toString('ascii', 0, 4), 'RIFF');
  assert.equal(raw.toString('ascii', 8, 12), 'WAVE');
  let rate;
  for (let pos = 12; pos + 8 <= raw.length;) {
    const name = raw.toString('ascii', pos, pos + 4), size = raw.readUInt32LE(pos + 4);
    pos += 8;
    assert.ok(pos + size <= raw.length, 'truncated WAV');
    if (name === 'fmt ') {
      assert.ok(size >= 16 && raw.readUInt16LE(pos) === 1 && raw.readUInt16LE(pos + 2) === 1 && raw.readUInt16LE(pos + 14) === 16);
      rate = raw.readUInt32LE(pos + 4);
    }
    if (name === 'data' && [16000, 24000].includes(rate)) return {rate, pcm: raw.subarray(pos, pos + size)};
    pos += size + (size & 1);
  }
  throw Error('Unsupported WAV');
}

// Feed a mildly jittered packet stream to the worklet. At 48 kHz every
// other output sample must be exactly the next sample of the 24 kHz source.
// This also checks long, quiet gaps where GPT's player may hold silence.
function play(samples, model) {
  const gpt = model === 'gpt-live-11';
  const queue = new PcmPlaybackQueue(48000, gpt ? 320 : 120, undefined, {
    growMs: gpt ? 120 : 0, maxMs: gpt ? 680 : 120, burstStartMs: modelTraits(model).burstStartMs,
  });
  const out = new Float32Array(128), jitter = [0, 24, 4, 12, 2, 32, 5, 10];
  let sent = 0, packet = 0;
  for (let i = 0; queue.consumed < samples.length; i += out.length) {
    assert.ok(i < samples.length * 4 + 48000, 'playback stalled');
    while (sent < samples.length && sent * 2 + jitter[packet % jitter.length] * 48 <= i) {
      const chunk = samples.subarray(sent, sent + 480);
      queue.push(chunk);
      sent += chunk.length;
      packet++;
      if (sent === samples.length) queue.end();
    }
    const before = queue.consumed;
    queue.render(out, i / 48000);
    for (let j = before; j < queue.consumed; j++) {
      if (samples[j] !== out[2 * (j - before)] * 32768) throw Error('sample changed or skipped');
    }
  }
  assert.equal(queue.consumed, samples.length);
  assert.equal(queue.underflows, 0, 'unexpected underflow');
  return queue.consumed;
}

const report = {files: 0, short: 0, inputMs: 0, withVoice: 0, shortWithVoice: 0, uplinkChecks: 0, playbacks: 0, samplesChecked: 0};
const files = await readdir(directory, {recursive: true, withFileTypes: true});
for (const file of files) {
  if (!file.isFile() || !/\.(?:wav|pcm)$/iu.test(file.name)) continue;
  const {rate, pcm} = unpack(await readFile(resolve(file.parentPath, file.name)), /\.wav$/iu.test(file.name));
  assert.ok(pcm.length > 0 && pcm.length % 2 === 0);
  const ms = pcm.length * 500 / rate;
  const raw = rate === 24000 ? pcm : new PcmResampler(rate, 24000).push(pcm);
  const evidence = createSpeechEvidence({sampleRate: 16000});
  for (const create of [() => new Pcm24To16Resampler(), () => new PcmResampler(24000, 48000)]) {
    const reference = create().push(raw), codec = create();
    let offset = 0;
    for (let i = 0; i < raw.length; i += 958) {
      const bytes = codec.push(raw.subarray(i, i + 958));
      assert.ok(bytes.equals(reference.subarray(offset, offset + bytes.length)), 'packet boundary changed PCM');
      offset += bytes.length;
    }
    assert.equal(offset, reference.length);
    if (offset < raw.length) evidence.push(reference);
    report.uplinkChecks++;
  }
  report.files++;
  report.inputMs += ms;
  const voice = evidence.between(0, evidence.at()).voice;
  if (voice) report.withVoice++;
  if (ms <= 1500) {
    report.short++;
    if (voice) report.shortWithVoice++;
  }
  const samples = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
  for (const model of ['ultra', 'gpt-live-11', 'seedrealtime']) {
    report.samplesChecked += play(samples, model);
    report.playbacks++;
  }
}
assert.ok(report.files > 0);
report.inputMs = Math.round(report.inputMs);
console.log(JSON.stringify(report));
