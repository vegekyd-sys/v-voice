// Raw protocol probe: does a loud room keep SeedRealtime/SeedDuplex's caller turn open, and what ends it?
// (12-08: it does not. Three far voices at once, or one far voice talking on, even as loud as the caller: each question
// was recognised 1.5-2.5 s after it ended, with the caller's words only. See docs/voice-backend-link.md.)
// The way seeduplex-realtime-provider.mjs drives the service (session.create, 16 kHz frames every 20 ms), one session
// per condition, straight to Volcengine (no Gateway, no Feishu, no call). Prints one JSON line per recognition/answer
// event (types, times, sizes; never text or audio) and a summary line per condition.
//
// Run on V as root with production's key in the environment (never printed):
//   KEY_FROM_PID=<pid> TARGET=realtime|duplex node seed-noise-probe.mjs <dir> [condition ...]
// <dir> holds made-up 24 kHz PCM16 mono material (macOS speech, never a recording of a call):
//   c1n.pcm, c2n.pcm   the caller close to the phone (two short questions, about -18 dBFS)
//   crowd.pcm          three voices at once, far away (about -32 dBFS)
//   conv.pcm           one voice at a time with pauses, far away (about -30 dBFS)
// Conditions: quiet, <bg>-raw, <bg>-ideal (the room turned down 30 dB except while the caller speaks: what a perfect
// gate would do), <bg>-commit (input_audio_buffer.commit 1.2 s after each
// question ends), for bg = crowd | conv, optionally louder or quieter by whole dB (crowd+10-raw).
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const WebSocket = require('ws');
const dir = process.argv[2];
const conditions = process.argv.slice(3).length ? process.argv.slice(3) : ['quiet', 'crowd-raw', 'crowd-ideal', 'crowd-commit', 'conv-raw', 'conv-ideal', 'conv-commit'];
const key = process.env.KEY ?? Object.fromEntries(fs.readFileSync(`/proc/${process.env.KEY_FROM_PID}/environ`, 'utf8').split('\0').filter(Boolean)
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])).VOLCENGINE_REALTIME_API_KEY;
const realtime = process.env.TARGET !== 'duplex';
const url = realtime ? 'wss://openspeech.bytedance.com/api/v3/realtime' : 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
const SECONDS = Number(process.env.SECONDS ?? 34);
const QUESTIONS = [{name: 'c1n', at: 6}, {name: 'c2n', at: 20}];

const read = f => { const b = fs.readFileSync(path.join(dir, f + '.pcm')); const a = new Float32Array(b.length / 2); for (let i = 0; i < a.length; i++) a[i] = b.readInt16LE(i * 2) / 32768; return a; };
// The room at 24 kHz: background (looped) + faint ambient noise + the caller's questions.
function room(bg, idealGate, bgDb = 0) {
  const n = SECONDS * 24000, mix = new Float32Array(n), windows = [];
  for (const q of QUESTIONS) { const a = read(q.name); windows.push([q.at, q.at + a.length / 24000]); }
  if (bg) {
    const a = read(bg);
    for (let i = 0; i < n; i++) {
      const t = i / 24000, caller = windows.some(([s, e]) => t >= s && t < e + 0.4);
      mix[i] += a[i % a.length] * 10 ** (bgDb / 20) * (idealGate && !caller ? 10 ** (-30 / 20) : 1);
    }
  }
  let s = 7, y = 0, e = 0; const amb = new Float32Array(n);
  for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; y = 0.97 * y + 0.03 * (s / 0x7fffffff * 2 - 1); amb[i] = y; e += y * y; }
  const k = 10 ** (-58 / 20) / Math.sqrt(e / n); for (let i = 0; i < n; i++) mix[i] += amb[i] * k;
  for (const q of QUESTIONS) { const a = read(q.name), o = Math.round(q.at * 24000); for (let i = 0; i < a.length; i++) mix[o + i] += a[i]; }
  const pcm = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mix[i] * 32767))), i * 2);
  // 24 kHz → 16 kHz, as Pcm24To16Resampler does.
  const m = Math.floor(pcm.length / 6), o = Buffer.alloc(m * 4);
  for (let g = 0; g < m; g++) { o.writeInt16LE(pcm.readInt16LE(g * 6), g * 4); o.writeInt16LE(Math.round((pcm.readInt16LE(g * 6 + 2) + pcm.readInt16LE(g * 6 + 4)) / 2), g * 4 + 2); }
  return {pcm16: o, windows};
}

function run(condition) {
  return new Promise(resolve => {
    const [room0, how] = condition === 'quiet' ? [null, 'raw'] : condition.split('-');
    const [bg, bgDb] = room0 ? [room0.replace(/[+-]\d+$/, ''), Number(room0.match(/[+-]\d+$/)?.[0] ?? 0)] : [null, 0];
    const {pcm16, windows} = room(bg, how === 'ideal', bgDb);
    const t0 = Date.now(), at = () => (Date.now() - t0) / 1000;
    const events = [], log = (type, f = {}) => { const line = {condition, s: +at().toFixed(2), type, ...f}; events.push(line); console.log(JSON.stringify(line)); };
    const headers = {'X-Api-Key': key, 'X-Api-Connect-Id': randomUUID(), ...(!realtime ? {'X-Api-Resource-Id': 'volc.speech.dialog'} : {})};
    const ws = new WebSocket(url, {headers, maxPayload: 8 << 20, perMessageDeflate: false});
    const send = m => { if (ws.readyState === 1) ws.send(JSON.stringify({event_id: `event_${randomUUID()}`, ...m})); };
    let timer = null, frame = 0, audioMs = {}, done = false;
    const finish = () => { if (done) return; done = true; clearInterval(timer); try { ws.close(); } catch {} resolve(summarize(condition, events, windows)); };
    ws.on('unexpected-response', (_q, r) => { log('http', {status: r.statusCode}); finish(); });
    ws.on('error', e => { log('ws.error', {message: String(e.message).slice(0, 80)}); finish(); });
    ws.on('close', finish);
    ws.on('open', () => send({type: 'session.create', session: {model: realtime ? '1.3.0.0' : '1.2.6.1', instructions: '你是 V，一个中文语音助手。回答简短。用户问时间时调用 current_time。',
      audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: realtime ? 'pcm_s16le' : 'pcm', rate: 24000}, voice: realtime ? 'zh_female_xiaohe_jupiter_bigtts' : 'zh_female_xiaohe_uranus_bigtts'}},
      tools: [{type: 'function', name: 'current_time', description: '查询现在的上海时间、日期和星期。用户问时间时调用。', parameters: {type: 'object', properties: {}, required: []}}]}}));
    const answered = new Set();
    ws.on('message', raw => {
      let e; try { e = JSON.parse(raw); } catch { return; }
      const t = e.type;
      if (t === 'session.created') {
        timer = setInterval(() => {
          const off = frame * 640; frame += 1;
          if (off + 640 > pcm16.length) { send({type: 'session.close'}); setTimeout(finish, 1500); clearInterval(timer); return; }
          const chunk = pcm16.subarray(off, off + 640);
          send({type: 'input_audio_buffer.append', audio: chunk.toString('base64')});
          const s = frame * 0.02;
          if (how === 'commit' && windows.some(([, end]) => Math.abs(s - (end + 1.2)) < 0.01)) { send({type: 'input_audio_buffer.commit'}); log('> commit'); }
        }, 20);
        return log('session.created');
      }
      if (t === 'response.output_audio.delta') { const id = e.response_id ?? e.question_id; if (!audioMs[id]) log('first-audio', {id: String(id).slice(-5)}); audioMs[id] = (audioMs[id] ?? 0) + Buffer.from(e.delta ?? '', 'base64').length / 48; return; }
      if (/delta$/.test(t)) return;
      if (t === 'conversation.item.input_audio_transcription.completed') return log('asr.completed', {chars: String(e.transcript ?? e.text ?? '').length});
      if (t === 'conversation.item.input_audio_transcription.started') return log('asr.started');
      if (t === 'conversation.item.input_audio_transcription.failed') return log('asr.failed');
      if (t === 'response.function_call_arguments.done') {
        for (const item of e.items ?? [e]) if (item.call_id && !answered.has(item.call_id)) { answered.add(item.call_id); log('tool', {name: item.name});
          setTimeout(() => send({type: 'conversation.item.create', items: [{role: 'tool', call_id: item.call_id, content: [{type: 'input_text', text: JSON.stringify({time: '10:30', date: '2026-01-01', weekday: '星期四'})}]}]}), 300); }
        return;
      }
      if (t === 'response.done') return log('response.done', {audioMs: Math.round(audioMs[e.response_id ?? e.question_id] ?? 0)});
      if (t === 'error') return log('error', {code: e.error?.code ?? e.code});
      if (['response.created', 'response.canceled', 'input_audio_buffer.committed', 'session.closed'].includes(t)) log(t);
    });
    setTimeout(finish, (SECONDS + 10) * 1000);
  });
}

// Per question: when its turn was recognised (seconds after the question ended) and whether an answer followed.
function summarize(condition, events, windows) {
  const out = {summary: true, condition, target: realtime ? 'realtime' : 'duplex', questions: []};
  for (const [s, end] of windows) {
    const next = windows.find(([s2]) => s2 > s)?.[0] ?? Infinity;
    const after = events.filter(e => e.s >= s && e.s < next + 0.5);
    const done = after.find(e => e.type === 'asr.completed');
    const answer = after.find(e => e.type === 'first-audio' && (!done || e.s >= done.s));
    const tool = after.find(e => e.type === 'tool');
    out.questions.push({endedAt: +end.toFixed(2), recognisedAfter: done ? +(done.s - end).toFixed(2) : null, chars: done?.chars ?? null,
      answerAfter: answer ? +(answer.s - end).toFixed(2) : null, tool: Boolean(tool), startedTurns: after.filter(e => e.type === 'asr.started').length});
  }
  out.turns = {started: events.filter(e => e.type === 'asr.started').length, completed: events.filter(e => e.type === 'asr.completed').length, failed: events.filter(e => e.type === 'asr.failed').length};
  console.log(JSON.stringify(out));
  return out;
}

for (const c of conditions) await run(c);
