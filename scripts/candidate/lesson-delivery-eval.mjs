// How a lesson is delivered, heard the way the iOS App hears it: one synthetic Candidate call over the App's own wire
// (native runtime, Opus, a narrow uplink, as app-media-eval.mjs), with a fixed run of lessons, a backchannel and a
// question over a lesson, and V's own voice leaking back into the microphone at VOICE_TEST_ECHO_GAIN. Explicit paid
// Candidate run on V (it calls the real voice model); never part of npm test. Synthetic input: not a real-phone
// acceptance. What the service did (tool calls, scripts, the board) is read afterwards from the Candidate's own
// audit by lesson-delivery-report.py; this file records what the phone heard and when.
//
//   VOICE_TEST_ALLOW_PAID=1 VOICE_TEST_ENTRY_FILE=<entry-link.private> VOICE_TEST_COOKIE_FILE=<cookie.private>
//   VOICE_TEST_AUDIO_DIR=<dir with the step files, 24 kHz PCM16> VOICE_TEST_OUT=<result.json> [VOICE_TEST_BASE=http://127.0.0.1:<port>]
//   [VOICE_TEST_ECHO_GAIN=0..0.5] [VOICE_TEST_BOARD=0] [VOICE_TEST_STEPS=a,b,…] node lesson-delivery-eval.mjs <model> [kbps=96]
//
// The App's page asks for the board's pictures itself (board-client.mjs over /api/board, as the native bridge does
// with `collect`) from the rows it shows; this does the same unless VOICE_TEST_BOARD=0, so a call whose V explains in
// its own words gets the pictures it would get on the phone.
//
// Steps (files in the audio directory): l1 a lesson; last "what did you last ask me" once it is over; l2 a second
// lesson with a backchannel (hm) a few seconds into it; l3 a third with a question (mid) over it.
//
// The call is written down in the shared minute ledger and cut at its cap (call-budget.mjs, docs/call-budget.md):
// VOICE_CALL_SESSION=<session name> [VOICE_CALL_PURPOSE=…] [VOICE_CALL_MAX_SECONDS=90; a full lesson run needs more, say so].
import {readFile, writeFile} from 'node:fs/promises';
import http from 'node:http';
import WebSocket from 'ws';
import OpusScript from 'opusscript';
import {createMicDecoder} from '../../lab/realtime-direct-tools/opus-downlink.mjs';
import {createBoardClient} from '../../lab/gpt-live-h5/board-client.mjs';
import {reserveCall} from './call-budget.mjs';

const {VOICE_TEST_ENTRY_FILE: entryFile, VOICE_TEST_AUDIO_DIR: dir, VOICE_TEST_OUT: out} = process.env;
if (process.env.VOICE_TEST_ALLOW_PAID !== '1' || !entryFile || !dir || !out) throw Error('Explicit paid Candidate entry file, audio directory and output path required');
const [model = 'seedrealtime', kbpsText = '96'] = process.argv.slice(2);
const kbps = Number(kbpsText);
const echoGain = Number(process.env.VOICE_TEST_ECHO_GAIN ?? 0);
if (!(echoGain >= 0 && echoGain <= 0.5)) throw Error('Echo gain is 0–0.5');
// VOICE_TEST_STEPS=a,b,c: instead of the fixed run, ask the steps in this order, each once V has finished answering
// the one before (a question set, e.g. what V knows about the caller's people and projects).
const steps = process.env.VOICE_TEST_STEPS ? process.env.VOICE_TEST_STEPS.split(',').map(step => step.trim()).filter(Boolean) : null;
const audio = Object.fromEntries(await Promise.all((steps ?? ['l1', 'last', 'l2', 'hm', 'l3', 'mid']).map(async name => [name, await readFile(`${dir}/${name}.pcm`)])));

const link = new URL((await readFile(entryFile, 'utf8')).trim());
const host = link.host, origin = link.origin, base = process.env.VOICE_TEST_BASE ?? link.origin;
function request(method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, base), {method, headers}, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString()}));
    });
    req.on('error', reject); req.end(body);
  });
}
// /api/access is rate limited: the link is exchanged once and the cookie kept for the run's next calls.
const saved = process.env.VOICE_TEST_COOKIE_FILE;
let cookie = saved ? await readFile(saved, 'utf8').then(v => v.trim()).catch(() => '') : '';
if (!cookie) {
  const access = new URLSearchParams(link.hash.slice(1)).get('access');
  const response = await request('POST', '/voice/api/access?entry=tianyi', {host, origin, 'content-type': 'application/json'}, JSON.stringify({access}));
  if (response.status !== 200) throw Error('access ' + response.status);
  cookie = (response.headers['set-cookie'] ?? []).map(c => c.split(';')[0]).join('; ');
  if (saved) await writeFile(saved, cookie, {mode: 0o600});
}
const headers = {host, cookie};
const status = JSON.parse((await request('GET', '/voice/api/status', headers)).body);
if (status.ready !== true || !status.models?.some(m => m.id === model && m.available !== false)) throw Error('Candidate or model is unavailable before dialing');
const declare = status.nativeMediaVersion === 1;

const startedWall = Date.now(), t0 = performance.now(), now = () => Math.round(performance.now() - t0);
const log = [];
const event = (type, value = {}) => log.push({type, at: now(), ...value});
const query = new URLSearchParams({model, dialVersion: '1', nativeRuntimeVersion: '1', ...(declare ? {nativeMediaVersion: '1'} : {})});
const callBudget = reserveCall({model, entryFile, script: 'lesson-delivery-eval', onLimit: () => ws.close()});
const ws = new WebSocket(`${base.replace(/^http/u, 'ws')}/voice/api/dial?${query}`, {headers: {...headers, origin}});
// The phone's uplink: everything queued, drained at `kbps`.
const uplink = {queue: [], bytes: 0, peak: 0};
const enqueue = (data, binary) => { const size = binary ? data.length : Buffer.byteLength(data); uplink.queue.push({data, binary, size}); uplink.bytes += size; uplink.peak = Math.max(uplink.peak, uplink.bytes); };
let budget = 0;
const drain = setInterval(() => {
  budget = kbps > 0 ? Math.min(budget + kbps * 1000 / 8 / 100, 64000) : Infinity;
  while (uplink.queue.length && budget >= uplink.queue[0].size && ws.readyState === WebSocket.OPEN) {
    const item = uplink.queue.shift(); budget -= item.size; uplink.bytes -= item.size; ws.send(item.data, {binary: item.binary});
  }
}, 10);
const send = value => enqueue(JSON.stringify(value), false);

let reservation, nativeMedia = null, ready = false, revision = 0, behind = false;
// The page's board: the rows the App shows (in the order they first appeared), and the page's own requests.
const shown = new Map();
const board = process.env.VOICE_TEST_BOARD === '0' ? null : createBoardClient({
  observe: value => { if (value.type !== 'done') event('board', {trigger: value.trigger, what: value.type, durationMs: value.durationMs}); },
  request: async (payload, {signal, onEvent}) => {
    if (signal.aborted) throw Error('aborted');
    const r = await request('POST', '/voice/api/board', {...headers, origin, 'content-type': 'application/json'}, JSON.stringify({voiceSessionId: reservation.voiceSessionId, ...payload, collect: true}));
    if (r.status !== 200) throw Error('board ' + r.status);
    for (const op of JSON.parse(r.body).ops ?? []) onEvent(op);
  },
});
const encoder = new OpusScript(24000, 1, OpusScript.Application.VOIP); encoder.setBitrate(24000);
const mic = createMicDecoder();
const decode = (packets, samples) => Buffer.concat(packets.map(p => mic.decode(p))).subarray(1272, 1272 + samples * 2);
// Playback: what arrived is played at real time, as the App's player does; what plays leaks back at echoGain.
const play = {until: 0, speaking: false, lastAudioAt: -Infinity};
let echo = Buffer.alloc(0);
ws.on('message', raw => {
  const v = JSON.parse(raw.toString());
  if (v.type === 'reservation') { reservation = v; nativeMedia = v.nativeMedia ?? null; event('reservation', {voiceSessionId: v.voiceSessionId}); return; }
  if (v.type === 'ready') { ready = true; event('ready'); send({type: 'greeting'}); return; }
  if (v.type === 'dial.error' || v.type === 'error') { event(v.type, {code: v.code, message: v.message}); return; }
  if (v.type !== 'native.runtime') return;
  if (v.revision !== ++revision) throw Error('runtime revision');
  for (const e of v.effects) {
    if (e.op === 'audio.append') {
      const pcm = e.codec ? decode(e.packets, e.samples) : Buffer.from(e.audio, 'base64');
      const start = Math.max(now(), play.until);
      if (play.until < now()) event('audio.start', {responseId: e.responseId ?? null, playAt: start});
      play.until = start + pcm.length / 48; play.lastAudioAt = now();
      if (echoGain > 0) echo = Buffer.concat([echo, pcm]);
    }
    if (e.op === 'audio.clear') { play.until = now(); echo = Buffer.alloc(0); event('audio.clear', {responseId: e.responseId ?? null}); }
    if (e.op === 'uplink.lag') behind = e.behind;
    if (e.op === 'conversation.row' && e.row.complete && ['user', 'assistant'].includes(e.row.role)) event('row', {role: e.row.role, id: e.row.id, text: e.row.text});
    if (e.op === 'conversation.row' && board && reservation && !e.row.listenOnly) {
      shown.set(e.row.id, {key: e.row.id, role: e.row.role, text: e.row.text ?? '', complete: e.row.complete === true, ...(e.row.documentId ? {document: true} : {})});
      board.update({snapshot: {history: [...shown.values()]}});
    }
  }
});
const closed = new Promise(resolve => ws.on('close', code => { event('closed', {code}); resolve(); }));
const heartbeat = setInterval(() => {
  if (!reservation) return;
  request('POST', '/voice/api/heartbeat', {...headers, origin, 'content-type': 'application/json'}, JSON.stringify({voiceSessionId: reservation.voiceSessionId}))
    .then(r => { if (r.status !== 200) event('heartbeat', {status: r.status}); }).catch(error => event('heartbeat', {error: error.message}));
}, 10000);

// The microphone: a 20 ms frame every 20 ms, the current step's speech or silence, plus what the phone plays.
let speech = null, offset = 0, spoken = null;
const ticker = setInterval(() => {
  if (!ready) return;
  const frame = Buffer.alloc(960);
  if (speech) { speech.copy(frame, 0, offset, Math.min(offset + 960, speech.length)); offset += 960; if (offset >= speech.length) { speech = null; spoken?.(); } }
  if (echoGain > 0 && echo.length && play.until > now()) {
    const heard = echo.subarray(0, 960); echo = echo.subarray(heard.length);
    for (let i = 0; i + 1 < heard.length; i += 2) frame.writeInt16LE(Math.max(-32768, Math.min(32767, frame.readInt16LE(i) + Math.round(heard.readInt16LE(i) * echoGain))), i);
  } else if (play.until <= now()) echo = Buffer.alloc(0);
  const speaking = play.until > now();
  if (speaking !== play.speaking) { play.speaking = speaking; send({type: 'playback.state', speaking}); }
  if (behind) return;
  if (nativeMedia?.input === 'opus24-v1') send({type: 'input.opus', audio: encoder.encode(frame, 480).toString('base64')});
  else enqueue(frame, true);
}, 20);
const marks = setInterval(() => { if (ready && nativeMedia) send({type: 'uplink.mark', at: now()}); }, 1000);

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (predicate, ms) => { const end = now() + ms; while (now() < end) { if (predicate()) return true; await wait(50); } return false; };
const say = name => new Promise(resolve => { event('say', {step: name}); speech = audio[name]; offset = 0; spoken = () => { event('said', {step: name}); resolve(now()); }; });
// V's answer has ended: nothing has played for `quietMs` (a lesson's "好，我讲讲" and its script are one answer).
const answered = async (after, quietMs = 9000, ms = 150000) => {
  await until(() => play.lastAudioAt > after, 30000);
  await until(() => play.until < now() - quietMs && play.lastAudioAt < now() - quietMs, ms);
};
// Playing has gone on for `ms` since V began answering `after` (lesson audio, past the ack).
const playedFor = async (after, ms) => {
  await until(() => log.some(e => e.type === 'audio.start' && e.at > after), 30000);
  const begun = log.find(e => e.type === 'audio.start' && e.at > after).at;
  await until(() => now() - begun >= ms && play.until > now(), 60000);
};

await until(() => ready || log.some(e => e.type === 'dial.error' || e.type === 'error'), 20000);
if (ready) {
  await until(() => play.lastAudioAt > 0, 10000); await until(() => play.until < now() - 800, 30000);
  if (steps) for (const step of steps) { const at = await say(step); await answered(at, 6000, 90000); }
  else {
  // 1. A lesson, then what V last asked.
  let at = await say('l1'); await answered(at);
  at = await say('last'); await answered(at, 4000, 40000);
  // 2. A lesson with "嗯" over it once V is well into it (past the ack and the writing: 12 s of playing).
  at = await say('l2'); await playedFor(at, 12000); await say('hm'); await answered(at);
  // 3. A lesson with a question over it.
  at = await say('l3'); await playedFor(at, 12000); const asked = await say('mid'); await answered(asked, 9000);
  }
}
clearInterval(ticker); clearInterval(marks); clearInterval(heartbeat); board?.dispose();
ws.close(); await Promise.race([closed, wait(3000)]); clearInterval(drain);
const result = {model, kbps, echoGain, pageBoard: Boolean(board), nativeMedia, startedWall, voiceSessionId: reservation?.voiceSessionId ?? null, uplinkPeakBytes: uplink.peak, log};
callBudget.finish(ready ? 'done' : 'not-ready', {voiceSessionId: result.voiceSessionId});
await writeFile(out, JSON.stringify(result, null, 2), {mode: 0o600});
console.log(JSON.stringify({model, echoGain, voiceSessionId: result.voiceSessionId, steps: log.filter(e => e.type === 'said').length, clears: log.filter(e => e.type === 'audio.clear').length}));
process.exit(ready ? 0 : 1);
