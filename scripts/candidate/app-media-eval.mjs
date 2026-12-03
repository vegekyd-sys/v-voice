// The App's own wire, without the App: a Candidate call that dials, talks and listens the way the iOS App
// does (native runtime, docs/terminal-media.md), so the App media contract can be compared Opus against
// PCM on a narrow uplink before a phone is involved. Explicit paid Candidate run on V (it calls the real
// voice model); never part of npm test. Synthetic input: this is not a real-phone acceptance.
//
// The uplink is a link of `kbps` whose excess waits in a queue the client cannot see, as a phone's own TCP
// buffer does. Marks and stats ride the same queue as the microphone, as on the App. The microphone is
// synthetic speech: the same few short questions in turn, one after each answer, for `rounds`.
//
//   VOICE_TEST_ALLOW_PAID=1 VOICE_TEST_ENTRY_FILE=<entry-link.private> VOICE_TEST_AUDIO_DIR=<dir with q1..q4.pcm, 24 kHz>
//   VOICE_TEST_OUT=<result.json> [VOICE_TEST_BASE=http://127.0.0.1:<port>] node app-media-eval.mjs <model> <opus|pcm> <kbps|0> <rounds>
//   VOICE_TEST_COOKIE=<cookie> instead of the entry file for a local fixture (ios/scripts/fixture-server.mjs).
import {readFile, writeFile} from 'node:fs/promises';
import http from 'node:http';
import WebSocket from 'ws';
import OpusScript from 'opusscript';
import {createMicDecoder} from '../../lab/realtime-direct-tools/opus-downlink.mjs';

const {VOICE_TEST_ENTRY_FILE: entryFile, VOICE_TEST_AUDIO_DIR: dir, VOICE_TEST_OUT: out} = process.env;
if (process.env.VOICE_TEST_ALLOW_PAID !== '1' || !(entryFile || process.env.VOICE_TEST_COOKIE) || !dir || !out) throw Error('Explicit paid Candidate entry file, audio directory and output path required');
const [model = 'seedrealtime', media = 'opus', kbpsText = '0', roundsText = '4'] = process.argv.slice(2);
if (!['opus', 'pcm'].includes(media)) throw Error('media: opus | pcm');
const kbps = Number(kbpsText), rounds = Number(roundsText);
const questions = await Promise.all([1, 2, 3, 4].map(async i => ({name: 'q' + i, pcm: await readFile(`${dir}/q${i}.pcm`)})));

// Where to connect, and as which host: the Candidate's own origin, reached on V itself.
let base, host, cookie, origin;
if (entryFile) {
  const link = new URL((await readFile(entryFile, 'utf8')).trim());
  host = link.host; origin = link.origin; base = process.env.VOICE_TEST_BASE ?? link.origin;
  // /api/access is rate limited: exchange the link once, keep the cookie for the next calls of a run.
  const saved = process.env.VOICE_TEST_COOKIE_FILE;
  cookie = saved ? await readFile(saved, 'utf8').then(v => v.trim()).catch(() => '') : '';
  if (!cookie) {
    const access = new URLSearchParams(link.hash.slice(1)).get('access');
    const response = await request('POST', '/voice/api/access?entry=tianyi', {host, origin: link.origin, 'content-type': 'application/json'}, JSON.stringify({access}));
    if (response.status !== 200) throw Error('access ' + response.status);
    cookie = (response.headers['set-cookie'] ?? []).map(c => c.split(';')[0]).join('; ');
    if (saved) await writeFile(saved, cookie, {mode: 0o600});
  }
} else { base = process.env.VOICE_TEST_BASE; host = new URL(base).host; origin = new URL(base).origin; cookie = process.env.VOICE_TEST_COOKIE; }
const headers = {host, cookie};
// node:http, not fetch: fetch drops a Host header, and the Candidate answers only for its own origin.
function request(method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, base), {method, headers}, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString()}));
    });
    req.on('error', reject); req.end(body);
  });
}
const status = JSON.parse((await request('GET', '/voice/api/status', headers)).body);
if (status.nativeDialVersion !== 1) throw Error('Candidate has no one-connection dial');
const declare = media === 'opus' && status.nativeMediaVersion === 1;
// VOICE_TEST_DRY=1: check the entry and the service's media contract, place no call.
if (process.env.VOICE_TEST_DRY === '1') { console.log(JSON.stringify({ready: status.ready, nativeMediaVersion: status.nativeMediaVersion, models: status.models?.map(m => m.id + (m.available === false ? '(off)' : ''))})); process.exit(0); }

const t0 = performance.now(), now = () => Math.round(performance.now() - t0);
const log = [], turns = [];
const query = new URLSearchParams({model, dialVersion: '1', nativeRuntimeVersion: '1', ...(declare ? {nativeMediaVersion: '1'} : {})});
// The dial must come from the Candidate's own origin, as the App's and the page's do.
const ws = new WebSocket(`${base.replace(/^http/u, 'ws')}/voice/api/dial?${query}`, {headers: {...headers, origin}});

// The phone's uplink: everything queued, drained at `kbps`.
const link = {queue: [], bytes: 0, peak: 0, sent: 0};
const enqueue = (data, binary) => { const size = binary ? data.length : Buffer.byteLength(data); link.queue.push({data, binary, size}); link.bytes += size; link.peak = Math.max(link.peak, link.bytes); };
let budget = 0;
const drain = setInterval(() => {
  budget = kbps > 0 ? Math.min(budget + kbps * 1000 / 8 / 100, 64000) : Infinity;
  while (link.queue.length && budget >= link.queue[0].size && ws.readyState === WebSocket.OPEN) {
    const item = link.queue.shift(); budget -= item.size; link.bytes -= item.size; link.sent += item.size;
    ws.send(item.data, {binary: item.binary});
  }
}, 10);
const send = value => enqueue(JSON.stringify(value), false);

let reservation, nativeMedia = null, behind = false, shed = 0, ready = false, revision = 0;
const encoder = new OpusScript(24000, 1, OpusScript.Application.VOIP); encoder.setBitrate(24000);
const decoder = createDecoder();
// Playback: a clock that plays what arrived at real time, as the App's player does.
const play = {until: 0, outputBytes: 0, speaking: false, firstAfter: null};
const onAudio = pcmBytes => {
  const start = Math.max(now(), play.until); play.until = start + pcmBytes / 48; play.outputBytes += pcmBytes;
  if (play.firstAfter === null) play.firstAfter = now();
};
const clear = () => { play.until = now(); };

ws.on('message', raw => {
  const v = JSON.parse(raw.toString());
  if (v.type === 'reservation') { reservation = v; nativeMedia = v.nativeMedia ?? null; log.push({at: now(), type: 'reservation', nativeMedia}); return; }
  if (v.type === 'ready') { ready = true; log.push({at: now(), type: 'ready'}); send({type: 'greeting'}); return; }
  if (v.type === 'dial.error' || v.type === 'error') { log.push({at: now(), ...v}); return; }
  if (v.type !== 'native.runtime') return;
  if (v.revision !== ++revision) throw Error('runtime revision');
  for (const e of v.effects) {
    if (e.op === 'audio.append') onAudio(e.codec ? decoder(e.packets, e.samples) : Buffer.from(e.audio, 'base64').length);
    if (e.op === 'audio.clear') clear();
    if (e.op === 'uplink.lag') { behind = e.behind; log.push({at: now(), type: 'uplink.lag', behind: e.behind, lagMs: e.lagMs}); }
    if (e.op === 'conversation.row' && e.row.role === 'user' && e.row.complete) turn()?.userFinal.push({at: now(), text: e.row.text});
    if (e.op === 'conversation.row' && e.row.role === 'assistant' && e.row.complete) turn() && (turn().answer = e.row.text.slice(0, 80));
  }
});
const closed = new Promise(resolve => ws.on('close', (code) => { log.push({at: now(), type: 'closed', code}); resolve(); }));
// The App's HTTP heartbeat, every 10 s. The service ends a call that has had no /api request for 45 s
// (logged as heartbeat-timeout), whatever its socket is doing: without this, a run past 45 s is cut 45–60 s in.
const heartbeat = setInterval(() => {
  if (!reservation) return;
  request('POST', '/voice/api/heartbeat', {...headers, origin, 'content-type': 'application/json'}, JSON.stringify({voiceSessionId: reservation.voiceSessionId}))
    .then(response => { if (response.status !== 200) log.push({at: now(), type: 'heartbeat', status: response.status}); })
    .catch(error => log.push({at: now(), type: 'heartbeat', error: error.message}));
}, 10000);

function createDecoder() {
  const mic = createMicDecoder();
  // A self-contained chunk: decode each packet, drop the primer and lookahead (636 samples).
  return (packets, samples) => { let total = 0; for (const p of packets) total += mic.decode(p).length; void total; return samples * 2; };
}
const turn = () => turns.at(-1);

// The microphone: a 20 ms frame every 20 ms, speech from the current question or silence.
let speech = null, offset = 0, frames = 0, opusPackets = 0;
const mic = setInterval(() => {
  if (!ready) return;
  const frame = Buffer.alloc(960);
  if (speech) { speech.copy(frame, 0, offset, Math.min(offset + 960, speech.length)); offset += 960; if (offset >= speech.length) { speech = null; turn().endedAt = now(); } }
  // Speaking state follows the player, as the App reports it.
  const speaking = play.until > now();
  if (speaking !== play.speaking) { play.speaking = speaking; send({type: 'playback.state', speaking}); }
  frames++;
  if (behind) { shed++; return; }
  if (nativeMedia?.input === 'opus24-v1') { send({type: 'input.opus', audio: encoder.encode(frame, 480).toString('base64')}); opusPackets++; }
  else enqueue(frame, true);
}, 20);
const marks = setInterval(() => {
  if (!ready || !nativeMedia) return;
  send({type: 'uplink.mark', at: now()});
}, 1000);

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (predicate, ms) => { const end = now() + ms; while (now() < end) { if (predicate()) return true; await wait(50); } return false; };
await until(() => ready, 20000);
// The greeting plays out before the first question.
await until(() => play.firstAfter !== null, 10000); await until(() => play.until < now() - 800, 30000);
for (let i = 0; i < rounds && ws.readyState === WebSocket.OPEN; i++) {
  const q = questions[i % questions.length];
  turns.push({name: q.name, startedAt: now(), endedAt: null, userFinal: [], firstAudioAt: null});
  play.firstAfter = null; speech = q.pcm; offset = 0;
  await until(() => turn().endedAt !== null, 20000);
  // The answer: its first audio after the question ended, then until it has played out.
  await until(() => play.firstAfter !== null && play.firstAfter > turn().endedAt, 25000);
  turn().firstAudioAt = play.firstAfter;
  await until(() => play.until < now() - 1200, 40000);
}
clearInterval(mic); clearInterval(marks); clearInterval(heartbeat);
ws.close(); await Promise.race([closed, wait(3000)]); clearInterval(drain);
const result = {model, media, declared: declare, nativeMedia, kbps, rounds,
  turns: turns.map(t => ({name: t.name, heard: t.userFinal.map(u => u.text).join(' / '), endToUserFinalMs: t.userFinal[0] ? t.userFinal[0].at - t.endedAt : null,
    endToFirstAudioMs: t.firstAudioAt && t.endedAt ? t.firstAudioAt - t.endedAt : null, answer: t.answer})),
  uplink: {sentBytes: link.sent, peakQueuedBytes: link.peak, frames, opusPackets, shedFrames: shed}, log};
await writeFile(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify({model, media, kbps, firstAudio: result.turns.map(t => t.endToFirstAudioMs), heard: result.turns.map(t => t.heard), peakQueuedBytes: link.peak, shedFrames: shed}));
process.exit(0);
