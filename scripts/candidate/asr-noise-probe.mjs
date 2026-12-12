// Raw protocol probe: does Volcengine's streaming recognizer (bigmodel_async, the one Ultra hears the caller with) make up
// words from sounds that are not speech (a phone rubbing on clothes, knocks, a bang), and which pass makes them up: the
// streaming pass (partials) or the second pass (enable_nonstream, the only source of definite utterances)? Also what
// the service itself says about such an utterance when asked: enable_lid ("others" = no speech it can place) and
// show_volume (dB per utterance).
//
// Every sound is made up here (noise shaped like rubbing, knocks, a bang) or is a macOS voice saying a made-up sentence;
// nothing comes from a call. One recognizer session per (scene, config), fed in real time in 100 ms packets, the way
// lab/volc-speaker/volc-asr.mjs feeds Ultra's.
//
// Run on V with the recognizer key in the environment (never printed):
//   KEY_FROM_FILE=<environment.private.json> node asr-noise-probe.mjs [speech.pcm] [scene ...]
// speech.pcm: 16 kHz PCM16 mono, a macOS voice reading a made-up sentence (`say -v Flo -o s.aiff ...;
// afconvert -f WAVE -d LEI16@16000 -c 1 s.aiff s.wav`, header stripped). Without it the speech scenes are skipped.
// Prints one JSON line per scene and config: the distinct partial texts, the definite utterances with their times and
// additions, and the voiced-frame evidence of lab/realtime-direct-tools/speech-evidence.mjs over each utterance.
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {encodeAsrFrame, decodeAsrFrame, ASR_URL, ASR_RESOURCE} from '../../lab/volc-speaker/volc-asr.mjs';
import {createSpeechEvidence} from '../../lab/realtime-direct-tools/speech-evidence.mjs';
import {RATE, floor, rub, knocks, bang, crinkle, warble, muffle, seconds, pcm} from './noise-sounds.mjs';
const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const WebSocket = require('ws');

const args = process.argv.slice(2);
const speechFile = args[0]?.endsWith('.pcm') ? args.shift() : null;
const keyFile = process.env.KEY_FROM_FILE;
const env = keyFile ? JSON.parse(fs.readFileSync(keyFile, 'utf8')) : process.env;
const key = process.env.KEY ?? (env.env ?? env).VOLCENGINE_ASR_API_KEY;
if (!key) throw Error('No recognizer key');

const speech = speechFile ? (() => { const b = fs.readFileSync(speechFile); return Float64Array.from({length: b.length >> 1}, (_, i) => b.readInt16LE(i * 2)); })() : null;
function withSpeech(base, gain = 1, at = 0.8) {
  const out = Float64Array.from(base), start = seconds(at);
  for (let i = 0; i < speech.length && start + i < out.length; i++) out[start + i] += speech[i] * gain;
  return out;
}

const speechSeconds = speech ? speech.length / RATE + 1.8 : 0;
const SCENES = {
  quiet: () => floor(5),
  'rub-soft': () => rub(6, -30), 'rub': () => rub(6, -20), 'rub-loud': () => rub(6, -10),
  knocks: () => knocks(5, -8), bang: () => bang(5, -3), crinkle: () => crinkle(6, -12), warble: () => warble(6, -24), 'warble-loud': () => warble(6, -12),
  ...(speech ? {speech: () => withSpeech(floor(speechSeconds)), 'speech-rub': () => withSpeech(rub(speechSeconds, -22)), 'speech-soft': () => withSpeech(floor(speechSeconds), 0.12),
    // A voice through cloth (the phone in a pocket), loud and soft; and with the phone rubbing as well.
    'speech-muffled': () => muffle(withSpeech(floor(speechSeconds))), 'speech-muffled-soft': () => muffle(withSpeech(floor(speechSeconds), 0.15)), 'speech-muffled-rub': () => muffle(withSpeech(rub(speechSeconds, -14), 0.3))} : {}),
};
const CONFIGS = {
  // Ultra as it runs (ultra-voice-provider.mjs): two passes, 400 ms end window.
  ultra: {enable_nonstream: true, end_window_size: 400},
  // The same, asking the service what it heard: language (others = nothing it could place) and volume.
  'ultra-lid': {enable_nonstream: true, end_window_size: 400, enable_lid: true, show_volume: true},
  // The streaming pass only: no second pass, so no definite from the non-streaming model.
  'stream-only': {enable_nonstream: false, end_window_size: 400},
};

function run(scene, config) {
  return new Promise(resolve => {
    const samples = SCENES[scene](), audio = pcm(samples), requestId = randomUUID();
    const socket = new WebSocket(ASR_URL, {headers: {'X-Api-Key': key, 'X-Api-Resource-Id': ASR_RESOURCE, 'X-Api-Request-Id': requestId, 'X-Api-Connect-Id': requestId}});
    const partials = new Set(), definite = new Map(), done = () => { clearTimeout(guard); socket.close(); };
    let timer = null, sent = 0, error = null;
    const guard = setTimeout(done, (samples.length / RATE + 8) * 1000);
    socket.on('open', () => socket.send(encodeAsrFrame(1, {user: {uid: 'v-voice-noise-probe'}, audio: {format: 'pcm', codec: 'raw', rate: RATE, bits: 16, channel: 1},
      request: {model_name: 'bigmodel', enable_itn: true, enable_punc: true, show_utterances: true, ...CONFIGS[config]}}, {json: true})));
    socket.on('message', data => {
      const event = decodeAsrFrame(data);
      if (event.type === 15 || (event.body.code && event.body.code !== 20000000)) { error = event.body.message ?? event.errorCode; return done(); }
      if (event.type === 9 && !timer) timer = setInterval(() => {
        if (sent >= audio.length) { clearInterval(timer); socket.send(encodeAsrFrame(2, Buffer.alloc(0), {last: true})); return; }
        socket.send(encodeAsrFrame(2, audio.subarray(sent, sent + 3200))); sent += 3200;
      }, 100);
      for (const u of event.body?.result?.utterances ?? []) {
        if (!u.text) continue;
        if (u.definite) definite.set(`${u.start_time}`, {text: u.text, start: u.start_time, end: u.end_time, ...(u.additions ? {additions: u.additions} : {})});
        else partials.add(u.text);
      }
      if (event.final) done();
    });
    socket.on('error', e => { error = e.message; done(); });
    socket.on('close', () => {
      clearInterval(timer);
      const evidence = createSpeechEvidence({sampleRate: RATE}); evidence.push(audio);
      const utterances = [...definite.values()].map(u => ({...u, voice: evidence.between(u.start, u.end)}));
      resolve({scene, config, seconds: +(samples.length / RATE).toFixed(1), partials: [...partials], definite: utterances, whole: evidence.between(0, samples.length / RATE * 1000), ...(error ? {error} : {})});
    });
  });
}

const scenes = args.length ? args : Object.keys(SCENES);
const configs = process.env.CONFIGS ? process.env.CONFIGS.split(',') : Object.keys(CONFIGS);
for (const scene of scenes) {
  const results = await Promise.all(configs.map(config => run(scene, config)));
  for (const result of results) console.log(JSON.stringify(result));
}
