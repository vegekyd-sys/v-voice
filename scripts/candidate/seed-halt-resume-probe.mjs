// Raw protocol probe: SeedRealtime stops making speech read out for us (speech_text_buffer.commit) for good as soon as its
// recognizer opens a caller turn, and it never ends a caller turn by itself (forcedTurnEnd). In a loud room such a turn can
// open on noise a second into a lesson; the phone plays what was made and goes quiet while the turn stays open. Questions:
//   open    the rest is committed again while that turn is still open (no input_audio_buffer.commit): is it made, in full?
//   commit  input_audio_buffer.commit first, then the rest at once: is the rest made, and what does the service answer?
// The same session settings as seeduplex-realtime-provider.mjs (16 kHz frames every 20 ms), straight to Volcengine. One JSON
// line per event (types, times, sizes; never audio), one summary line per scene.
//   KEY=... node seed-halt-resume-probe.mjs <dir> [scene ...]
// <dir>/c1n.pcm: a made-up short question (24 kHz PCM16 mono, a macOS voice); its first 0.7 s opens the turn.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const WebSocket = require('ws');
const dir = process.argv[2], scenes = process.argv.slice(3).length ? process.argv.slice(3) : ['open', 'commit'];
const SCRIPT = '好，我结合几个条件给你理一下。第一，周末下雨的话，优先选室内的地方，比如科技馆和图书馆，孩子能动手又不累。第二，中午吃饭找离地铁近的店，提前订位，避免排队。第三，下午留一段空白时间，让孩子休息，不要排得太满。最后，出门前看一眼天气，带好雨具和替换衣服，这样一天会轻松很多。';
const REST = SCRIPT.slice(SCRIPT.indexOf('第二，'));
const to16 = pcm => { const n = Math.floor(pcm.length / 6), o = Buffer.alloc(n * 4); for (let g = 0; g < n; g++) { o.writeInt16LE(pcm.readInt16LE(g * 6), g * 4); o.writeInt16LE(Math.round((pcm.readInt16LE(g * 6 + 2) + pcm.readInt16LE(g * 6 + 4)) / 2), g * 4 + 2); } return o; };
const burst = to16(fs.readFileSync(path.join(dir, 'c1n.pcm'))).subarray(0, 16000 * 2 * 0.7);
// Room noise (about -40 dBFS), louder than a quiet line, as in a loud room.
const ambient = (() => { const b = Buffer.alloc(640 * 50); let s = 7; for (let i = 0; i < b.length / 2; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; b.writeInt16LE(Math.round((s / 0x7fffffff * 2 - 1) * 330), i * 2); } return b; })();
const run = scene => new Promise(resolve => {
  const t0 = Date.now(), at = () => +((Date.now() - t0) / 1000).toFixed(2), events = [];
  const log = (type, f = {}) => { const line = {scene, s: at(), type, ...f}; events.push(line); console.log(JSON.stringify(line)); };
  const ws = new WebSocket('wss://openspeech.bytedance.com/api/v3/realtime', {headers: {'X-Api-Key': process.env.KEY, 'X-Api-Connect-Id': randomUUID()}, maxPayload: 8 << 20, perMessageDeflate: false});
  const send = m => { if (ws.readyState === 1) ws.send(JSON.stringify({event_id: `event_${randomUUID()}`, ...m})); };
  let mic = Buffer.alloc(0), frame = 0, timer = null, done = false, turnAt = 0, lastScriptAudio = 0, acted = false, scriptIds = [], audio = new Map(), lastId = null;
  const finish = () => { if (done) return; done = true; clearInterval(timer); try { ws.close(); } catch {} summarize(); resolve(); };
  const summarize = () => {
    const act = events.find(e => e.type === '> act');
    const ms = id => Math.round((audio.get(id)?.bytes ?? 0) / 48);
    const pieces = [...audio].map(([id, a]) => ({id, tts: a.tts, first: a.first, last: a.last, ms: ms(id)}));
    console.log(JSON.stringify({summary: true, scene, haltedAt: act?.s ?? null, madeBeforeHaltMs: act?.madeMs ?? null, pieces,
      restMs: pieces.filter(p => p.tts === 'chat_tts_text' && act && p.first > act.s).reduce((n, p) => n + p.ms, 0), restExpectMs: Array.from(REST).length * 200,
      answers: pieces.filter(p => p.tts === 'default').length, turns: events.filter(e => e.type === 'asr.started').length, completed: events.filter(e => e.type === 'asr.completed').map(e => e.text)}));
  };
  ws.on('error', e => { log('ws.error', {message: String(e.message).slice(0, 80)}); finish(); });
  ws.on('close', finish);
  ws.on('open', () => send({type: 'session.create', session: {model: '1.3.0.0', instructions: '你是 V，一个中文语音助手，说话温和。',
    audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: 'pcm_s16le', rate: 24000}, voice: 'zh_female_xiaohe_jupiter_bigtts'}}}}));
  ws.on('message', raw => {
    let e; try { e = JSON.parse(raw); } catch { return; }
    const t = e.type, rid = e.response_id ?? e.response?.id ?? null;
    if (t === 'session.created') {
      log('session.created');
      timer = setInterval(() => {
        frame += 1; let chunk = mic.subarray(0, 640); mic = mic.subarray(chunk.length);
        if (chunk.length < 640) chunk = Buffer.concat([chunk, ambient.subarray((frame % 50) * 640, (frame % 50) * 640 + 640 - chunk.length)]);
        send({type: 'input_audio_buffer.append', audio: chunk.toString('base64')});
        // Halted: a turn is open and no script audio for 1.5 s (seeduplex-realtime-provider.mjs SCRIPT_HALT_MS).
        if (!acted && turnAt && lastScriptAudio && Date.now() - lastScriptAudio > 1500) {
          acted = true; const madeMs = scriptIds.reduce((n, id) => n + Math.round((audio.get(id)?.bytes ?? 0) / 48), 0);
          log('> act', {madeMs, turnOpenS: +((Date.now() - turnAt) / 1000).toFixed(2)});
          if (scene === 'commit') { send({type: 'input_audio_buffer.commit'}); log('> input_audio_buffer.commit'); }
          send({type: 'speech_text_buffer.commit', text: REST}); log('> speech_text_buffer.commit', {chars: Array.from(REST).length});
          setTimeout(() => { clearInterval(timer); send({type: 'session.close'}); setTimeout(finish, 1500); }, 25_000);
        }
      }, 20);
      setTimeout(() => { send({type: 'speech_text_buffer.commit', text: SCRIPT}); log('> speech_text_buffer.commit', {chars: Array.from(SCRIPT).length}); }, 1500);
      return;
    }
    if (t === 'response.output_audio.started') { lastId = rid; audio.set(rid, audio.get(rid) ?? {first: at(), bytes: 0, tts: e.tts_type}); if (e.tts_type === 'chat_tts_text') scriptIds.push(rid); return log('audio.started', {id: rid, tts: e.tts_type}); }
    if (t === 'response.output_audio.delta') {
      const id = rid ?? lastId, a = audio.get(id) ?? {first: at(), bytes: 0}; a.bytes += Math.floor(String(e.delta ?? '').length * 3 / 4); a.last = at(); audio.set(id, a);
      if (a.tts === 'chat_tts_text') { lastScriptAudio = Date.now();
        // A second into the first script audio, the room opens a turn (a burst of speech-like sound, then noise).
        if (!acted && !mic.length && !turnAt && a.first && at() - a.first > 1 && !events.some(x => x.type === '> burst')) { mic = Buffer.from(burst); log('> burst'); } }
      return;
    }
    if (/delta$/.test(t)) return;
    if (t === 'conversation.item.input_audio_transcription.started') { turnAt ||= Date.now(); return log('asr.started'); }
    if (t === 'conversation.item.input_audio_transcription.completed') return log('asr.completed', {text: String(e.transcript ?? '').slice(0, 20)});
    if (t === 'response.output_audio.done') return log('audio.done', {id: rid});
    if (t === 'response.done' || t === 'response.created' || t === 'response.canceled' || t === 'error') return log(t, {id: rid, ...(t === 'error' ? {message: String(e.error?.message ?? e.message ?? '').slice(0, 80)} : {})});
  });
  setTimeout(finish, 70_000);
});
for (const s of scenes) await run(s);
