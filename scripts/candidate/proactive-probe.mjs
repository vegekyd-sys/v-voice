// Raw SeedRealtime probe: does the model speak up on its own when the camera shows a new digit?
// Run on V as root with production's key in the environment (never printed):
//   KEY_FROM_PID=<pid> node proactive-probe.mjs <dir with rule16.pcm digitN.jpg empty.jpg> [options as env]
// Env: PROACTIVE=1|0  FPS=2  HOLD=6 (s per digit)  GAP=2 (s of empty scene between digits)  DIGITS=1,2,3,4
//      PROMPT=extra instruction line  RUN=tag
//      CLIENT_FPS=1 (the phone's pace; the newest frame is sent at FPS)  REOPEN=1 (start off, then open the
//      session again on the same dialog with proactive on, after the rule)  TOGGLE=<json> (try a mid-call event)
// Material: scripts/candidate/proactive-digits-material.py (made up). Results of 12/03: docs/candidates/proactive-digits-20261203.md
// Prints one JSON line per interesting event and a summary line. Audio is counted, not saved.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const WebSocket = require('ws');
const dir = process.argv[2];
const key = process.env.KEY ?? Object.fromEntries(fs.readFileSync(`/proc/${process.env.KEY_FROM_PID}/environ`,'utf8').split('\0').filter(Boolean).map(l => [l.slice(0,l.indexOf('=')), l.slice(l.indexOf('=')+1)])).VOLCENGINE_REALTIME_API_KEY;
const PROACTIVE = process.env.PROACTIVE !== '0';
const FPS = Number(process.env.FPS ?? 2), HOLD = Number(process.env.HOLD ?? 6), GAP = Number(process.env.GAP ?? 2);
const DIGITS = (process.env.DIGITS ?? '1,2,3,4').split(',').map(Number);
// CREATE=<json file {instructions, tools}>: a call's own session settings (made with the test fixture, no private context).
const created = process.env.CREATE ? JSON.parse(fs.readFileSync(process.env.CREATE, 'utf8')) : {};
const instructions = [process.env.NO_INSTR || !created.instructions ? '你是 V，一个语音助手。' : created.instructions, process.env.PROMPT ?? ''].filter(Boolean).join('\n');
const tools = process.env.NO_TOOLS ? [] : created.tools ?? [];
const t0 = Date.now(); const at = () => Date.now() - t0;
const log = (type, f = {}) => console.log(JSON.stringify({ms: at(), type, ...f}));
let ws, sessionId, started = false, reopened = false;
const send = m => ws.readyState === 1 && ws.send(JSON.stringify({event_id: randomUUID(), ...m}));
const rule = fs.readFileSync(path.join(dir, 'rule16.pcm'));
const img = n => fs.readFileSync(path.join(dir, n === null ? 'empty.jpg' : `digit${n}.jpg`)).toString('base64');
let speech = Buffer.alloc(0), shown = null, shownAt = 0;
const replies = []; let cur = null;
function open(proactive, id) {
ws = new WebSocket('wss://openspeech.bytedance.com/api/v3/realtime', {headers: {'X-Api-Key': key, 'X-Api-Connect-Id': randomUUID()}, maxPayload: 4 << 20});
ws.on('open', () => send({type: 'session.create', session: {...(id ? {id} : {}), model: '1.3.0.0', instructions,
  audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: 'pcm_s16le', rate: 24000}, voice: 'zh_female_xiaohe_jupiter_bigtts'}}, tools},
  extension: {video: {frame_format: 'JPEG', frame_rate: FPS}, extra: {enable_proactive_speak: proactive}}}));
ws.on('message', raw => {
  const e = JSON.parse(raw);
  if (e.type === 'error') { log('error', {code: e.error?.code, message: String(e.error?.message ?? '').slice(0, 200)}); return; }
  if (e.type === 'session.created') { log('session.created', {same: Boolean(sessionId) && e.session?.id === sessionId}); sessionId ??= e.session?.id; if (!started) { started = true; start(); } return; }
  if (e.type === 'response.created') { cur = {at: at(), shown, shownAt, text: '', audio: 0}; log('response.created', {shown}); }
  if (e.type === 'response.output_audio.delta' && cur) { if (!cur.audio) { cur.firstAudio = at(); log('audio.first', {shown, afterShownMs: at() - shownAt}); } cur.audio += Buffer.from(e.delta ?? '', 'base64').length; }
  if (e.type === 'response.output_text.delta' && cur) cur.text += e.delta ?? '';
  if (e.type === 'conversation.item.input_audio_transcription.completed') log('user.transcript', {text: e.transcript});
  if (e.type === 'input_audio_buffer.speech_started') log('speech_started');
  if (e.type === 'response.canceled') log('response.canceled');
  // REOPEN_ON_DONE=<ms>: open the session again that long after the first reply ends (the rule's answer).
  if (e.type === 'response.done' && process.env.REOPEN_ON_DONE && !reopened) { reopened = true; setTimeout(() => { log('reopen'); const old = ws; open(true, sessionId); old.close(); }, Number(process.env.REOPEN_ON_DONE)); }
  if (e.type === 'response.done' && cur) { log('response.done', {shown: cur.shown, text: cur.text, audioMs: Math.round(cur.audio / 48), firstAudioAfterShownMs: cur.firstAudio ? cur.firstAudio - cur.shownAt : null}); replies.push(cur); cur = null; }
  if (!/delta$/.test(e.type) && !['response.created','response.done','session.created'].includes(e.type) && process.env.ALL) log('ev', {t: e.type});
});
ws.on('error', e => log('ws.error', {message: e.message}));
}
open(PROACTIVE);
function start() {
  // Microphone: 20 ms frames, silence except for the rule.
  const silent = Buffer.alloc(640);
  let next = performance.now();
  const mic = setInterval(() => {
    while (performance.now() >= next) {
      next += 20;
      const frame = speech.length ? speech.subarray(0, 640) : silent;
      speech = speech.subarray(640);
      send({type: 'input_audio_buffer.append', audio: Buffer.concat([frame, Buffer.alloc(640 - frame.length)]).toString('base64')});
    }
  }, 10);
  // Camera: frames at FPS, a scene schedule.
  const schedule = [];
  let t = 1000; schedule.push([0, null]);
  const ruleAt = 1500; const afterRule = ruleAt + rule.length / 32 + Number(process.env.FIRST_AFTER ?? 4000);
  t = afterRule;
  for (const d of DIGITS) { schedule.push([t, d]); t += HOLD * 1000; if (GAP) { schedule.push([t, null]); t += GAP * 1000; } }
  const end = t + 6000;
  // GREET=1: V greets first with a line of its own (speech_text_buffer.commit), as a call does.
  if (process.env.GREET) send({type: 'speech_text_buffer.commit', text: '你好，我是 V，在呢。'});
  // NO_RULE=1: the rule is not said (it is only in PROMPT, as the call so far).
  if (!process.env.NO_RULE) setTimeout(() => { log('rule.start'); speech = rule; }, ruleAt);
  // Switch proactive speaking on mid-call (the session starts with PROACTIVE=0).
  if (process.env.REOPEN) setTimeout(() => { log('reopen'); const old = ws; open(true, sessionId); old.close(); }, ruleAt + rule.length / 32 + Number(process.env.REOPEN_AFTER ?? 2500));
  if (process.env.TOGGLE) setTimeout(() => { const m = JSON.parse(process.env.TOGGLE); log('toggle', {type: m.type}); send(m); }, 800);
  // Client frames at CLIENT_FPS, re-sent to the model at FPS (the newest one repeated).
  const clientEvery = 1000 / Number(process.env.CLIENT_FPS ?? FPS);
  const cam = setInterval(() => {
    const now = at();
    let scene = null; const q = Math.floor(now / clientEvery) * clientEvery; for (const [s, d] of schedule) if (q >= s) scene = d;
    if (scene !== shown) { shown = scene; shownAt = now; log('scene', {digit: scene}); }
    send({type: 'input_image_buffer.append', frame_id: randomUUID(), image: img(scene)});
  }, 1000 / FPS);
  setTimeout(() => {
    clearInterval(mic); clearInterval(cam);
    const spoken = replies.filter(r => r.text || r.audio);
    const read = DIGITS.map(d => {
      const r = spoken.find(x => x.shown === d && new RegExp(`${d}|${'零一二三四五六七八九'[d]}`).test(x.text));
      return {digit: d, read: Boolean(r), latencyMs: r?.firstAudio ? r.firstAudio - r.shownAt : null, text: r?.text};
    });
    log('summary', {run: process.env.RUN, proactive: PROACTIVE, fps: FPS, prompt: Boolean(process.env.PROMPT), read, replies: spoken.map(r => ({shown: r.shown, text: r.text}))});
    send({type: 'session.close'}); setTimeout(() => process.exit(0), 500);
  }, end);
}
