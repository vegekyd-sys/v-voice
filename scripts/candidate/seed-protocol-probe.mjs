// Raw protocol probe: SeedDuplex (1.2.6.1, /api/v3/duplex/realtime/dialogue) and SeedRealtime (1.3.0.0, /api/v3/realtime)
// driven by the same script, the way seeduplex-realtime-provider.mjs drives SeedDuplex. Answers whether SeedRealtime can
// take SeedDuplex's adapter: which events, in which order, which audio format, what each accepts or refuses.
// Run on V as root with production's key in the environment (never printed):
//   KEY_FROM_PID=<pid> TARGET=duplex|realtime node seed-protocol-probe.mjs <dir with clock.pcm, side.pcm, long.pcm, frame.jpg>
// Env: OUT=pcm|pcm_s16le (output format asked for; default: what each adapter asks today)  RESOURCE=1 (send SeedDuplex's
//      X-Api-Resource-Id to SeedRealtime too)  FRAMES=0 (no input_image_buffer.append)  ALL=1 (print text deltas' counts)
// Audio: 24 kHz PCM16 mono, made up (macOS speech). Prints one JSON line per event (types, ids, sizes, never text or audio),
// then a summary line.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const WebSocket = require('ws');
const dir = process.argv[2];
const key = process.env.KEY ?? Object.fromEntries(fs.readFileSync(`/proc/${process.env.KEY_FROM_PID}/environ`, 'utf8').split('\0').filter(Boolean)
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])).VOLCENGINE_REALTIME_API_KEY;
const realtime = process.env.TARGET === 'realtime';
const url = realtime ? 'wss://openspeech.bytedance.com/api/v3/realtime' : 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
const out = process.env.OUT ?? (realtime ? 'pcm_s16le' : 'pcm');
const headers = {'X-Api-Key': key, 'X-Api-Connect-Id': randomUUID(), ...(!realtime || process.env.RESOURCE ? {'X-Api-Resource-Id': 'volc.speech.dialog'} : {})};
const tools = [{type: 'function', name: 'current_time', description: '查询现在的上海时间、日期和星期。用户问时间时调用。', parameters: {type: 'object', properties: {}, required: []}}];
const instructions = '你是 V，一个中文语音助手。回答简短。用户问时间时调用 current_time。';
const t0 = Date.now(); const at = () => Date.now() - t0;
const log = (type, f = {}) => console.log(JSON.stringify({ms: at(), type, ...f}));
// 24 kHz → 16 kHz, as Pcm24To16Resampler does.
const to16 = pcm => { const n = Math.floor(pcm.length / 6), o = Buffer.alloc(n * 4); for (let g = 0; g < n; g++) { o.writeInt16LE(pcm.readInt16LE(g * 6), g * 4); o.writeInt16LE(Math.round((pcm.readInt16LE(g * 6 + 2) + pcm.readInt16LE(g * 6 + 4)) / 2), g * 4 + 2); } return o; };
const clip = name => { try { return to16(fs.readFileSync(path.join(dir, name + '.pcm'))); } catch { return null; } };
const clips = {clock: clip('clock'), side: clip('side'), long: clip('long')};
const frame = (() => { try { return fs.readFileSync(path.join(dir, 'frame.jpg')).toString('base64'); } catch { return null; } })();
const ws = new WebSocket(url, {headers, maxPayload: 8 << 20, perMessageDeflate: false});
const send = m => { if (ws.readyState !== 1) return; ws.send(JSON.stringify({event_id: `event_${randomUUID()}`, ...m})); if (m.type !== 'input_audio_buffer.append' && m.type !== 'input_image_buffer.append') log('> ' + m.type, m.type === 'conversation.item.create' ? {items: m.items.map(i => i.role ?? i.type)} : {}); };
const seen = {}; const order = []; const audio = {}; let speech = null, sessionId = null, firstAudioOf = new Set();
// What a delta looks like: PCM16 (|sample| up to 32767, length even) or float32 (length % 4 == 0, values within ±1).
function shape(buf) {
  let s16 = 0; for (let i = 0; i + 1 < buf.length; i += 2) s16 = Math.max(s16, Math.abs(buf.readInt16LE(i)));
  let f32 = 0, finite = buf.length % 4 === 0; if (finite) for (let i = 0; i + 3 < buf.length; i += 4) { const v = buf.readFloatLE(i); if (!Number.isFinite(v)) { finite = false; break; } f32 = Math.max(f32, Math.abs(v)); }
  return {bytes: buf.length, s16Peak: s16, f32Peak: finite ? Math.round(f32 * 1000) / 1000 : null};
}
let toolAnswered = new Set(), longAsked = false, sideSent = false, answerAt = 0, hostAt = null;
ws.on('unexpected-response', (_q, r) => { log('http', {status: r.statusCode}); process.exit(2); });
ws.on('error', e => log('ws.error', {message: e.message}));
ws.on('close', (code) => { log('ws.close', {code}); summary(); process.exit(0); });
ws.on('open', () => {
  log('open', {target: realtime ? 'realtime' : 'duplex', out, resourceHeader: Boolean(headers['X-Api-Resource-Id'])});
  send({type: 'session.create', session: {model: realtime ? '1.3.0.0' : '1.2.6.1', instructions,
    audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: out, rate: 24000}, voice: realtime ? 'zh_female_xiaohe_jupiter_bigtts' : 'zh_female_xiaohe_uranus_bigtts', ...(realtime ? {} : {speed: 0, loudness: 0})}}, tools},
    ...(realtime ? {extension: {video: {frame_format: 'JPEG', frame_rate: 2}, extra: {enable_proactive_speak: false}}} : {})});
});
ws.on('message', raw => {
  let e; try { e = JSON.parse(raw); } catch { log('non-json', {bytes: raw.length}); return; }
  const t = e.type; seen[t] = (seen[t] ?? 0) + 1;
  if (order[order.length - 1] !== t) order.push(t);
  const ids = Object.fromEntries(['response_id', 'question_id', 'item_id', 'round_id', 'call_id'].filter(k => e[k] != null).map(k => [k, String(e[k]).slice(-6)]));
  if (t === 'response.output_audio.delta') {
    const buf = Buffer.from(e.delta ?? '', 'base64'); const id = e.response_id ?? e.question_id;
    audio[id] = (audio[id] ?? 0) + buf.length;
    if (!firstAudioOf.has(id)) { firstAudioOf.add(id); log('< ' + t, {...ids, keys: Object.keys(e), ...shape(buf)}); }
    if (hostAt && !sideSent && clips.side && !process.env.NOSIDE && at() - hostAt > 1000) { sideSent = true; log('side-over-lesson'); speak('side'); }
    if (longAsked && !queue.length && !sideSent && clips.side) { answerAt ||= at(); if (at() - answerAt > 1500) { sideSent = true; log('side-over-answer'); speak('side'); } }
    return;
  }
  if (/delta$/.test(t)) { if (process.env.ALL) log('< ' + t, ids); return; }
  const extra = {};
  if (t === 'error') Object.assign(extra, {code: e.error?.code ?? e.code, message: String(e.error?.message ?? e.message ?? '').slice(0, 160)});
  if (t === 'session.created') { extra.sessionKeys = Object.keys(e.session ?? {}); sessionId = e.session?.id; }
  if (t === 'response.function_call_arguments.done') extra.items = (e.items ?? [e]).map(i => ({name: i.name, call: Boolean(i.call_id)}));
  if (t === 'response.done') extra.audioMs = Math.round((audio[e.response_id ?? e.question_id] ?? 0) / 48);
  log('< ' + t, {...ids, keys: Object.keys(e).filter(k => !['type', 'event_id', 'delta', 'text', 'transcript'].includes(k)), ...extra});
  if (t === 'session.created' && !speech) start();
  if (t === 'response.function_call_arguments.done') for (const item of e.items ?? [e]) if (item.call_id && !toolAnswered.has(item.call_id)) {
    toolAnswered.add(item.call_id);
    setTimeout(() => send({type: 'conversation.item.create', items: [{role: 'tool', call_id: item.call_id, content: [{type: 'input_text', text: JSON.stringify({time: '10:30', date: '2026-01-01', weekday: '星期四'})}]}]}), 300);
  }
});
// Microphone: 20 ms frames of silence, a clip when one is queued.
let queue = Buffer.alloc(0);
const speak = name => { if (clips[name]) queue = Buffer.concat([queue, clips[name]]); };
function start() {
  speech = setInterval(() => { const n = 640; const chunk = queue.length ? queue.subarray(0, n) : Buffer.alloc(n); queue = queue.subarray(Math.min(n, queue.length)); send({type: 'input_audio_buffer.append', audio: Buffer.concat([chunk, Buffer.alloc(n - chunk.length)]).toString('base64')}); }, 20);
  // SCENE=lesson: a long line of V's (a lesson script) and someone else talking over it 1 s into its audio. Does the
  // model stop V's line by itself, and how much of it is made?
  const lesson = '长城不是一次修成的，是两千多年里一段一段接起来的。最早在春秋战国，各国在自己的边界上修墙。秦始皇统一以后，把北边几段连了起来。到了明朝，长城大规模重修，用砖石包墙，山脊上每隔一段建一座敌台和烽火台。烽火台白天放烟，夜里点火，一座接一座把消息传下去。今天我们看到的八达岭和慕田峪，大多是明长城。';
  if (process.env.SCENE === 'lesson') {
    hostAt = 0;
    for (const [ms, fn] of [[500, () => send({type: 'speech_text_buffer.commit', text: '你好，我是 V，在呢。'})],
      [5000, () => { hostAt = at(); send({type: 'speech_text_buffer.commit', text: lesson}); }],
      [40000, () => send({type: 'session.close'})], [43000, () => ws.close()]]) setTimeout(fn, ms);
    return;
  }
  const steps = [
    [500, () => send({type: 'speech_text_buffer.commit', text: '你好，我是 V，在呢。'})],
    [5000, () => { log('say clock'); speak('clock'); }],
    // A host line, canceled by us 1.5 s in (SeedDuplex's barge-in on injected speech).
    [17000, () => send({type: 'speech_text_buffer.commit', text: '月亮自己不会发光，它是被太阳照亮的。月亮绕着地球转，我们看到的亮面一天天变化，所以月亮看起来会变形状。'})],
    [18500, () => send({type: 'response.cancel'})],
    [21000, () => send({type: 'input_audio_mute.commit'})],
    [22000, () => send({type: 'input_audio_unmute.commit'})],
    // A long answer; 1.5 s into its audio, someone else says a line over it (what does the model do by itself?).
    [24000, () => { log('say long'); longAsked = true; speak('long'); }],
    ...(frame && process.env.FRAMES !== '0' ? [[44000, () => { for (let i = 0; i < 3; i++) setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({type: 'input_image_buffer.append', frame_id: randomUUID(), image: frame})), i * 500); log('> input_image_buffer.append x3'); }]] : []),
    [47000, () => send({type: 'input_audio_buffer.commit'})],
    [56000, () => send({type: 'session.close'})],
    [60000, () => ws.close()],
  ];
  for (const [ms, fn] of steps) setTimeout(fn, ms);
}
function summary() { console.log(JSON.stringify({summary: true, target: realtime ? 'realtime' : 'duplex', out, seen, order: order.filter(t => !/delta$/.test(t))})); }
setTimeout(() => { log('timeout'); summary(); process.exit(1); }, 70000);
