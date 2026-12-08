// Raw protocol probe: when the caller starts talking just as V starts speaking, SeedRealtime/SeedDuplex stops making
// that speech by itself and sends neither done nor canceled. Does the caller's turn then still finish, and does the
// call go on? And does our response.cancel at that moment free it? (Calls e1f64384 and 15376af1 of 12-08: after such
// a stop no caller turn was recognised again for 54 s and 72 s.)
// The way seeduplex-realtime-provider.mjs drives the service (session.create, 16 kHz frames every 20 ms), one session
// per scene, straight to Volcengine (no Gateway, no Feishu, no call). Prints one JSON line per recognition/answer event
// (types, times, sizes; never text or audio) and a summary line per scene.
//
// Run on V as root with production's key in the environment (never printed):
//   KEY_FROM_PID=<pid> TARGET=realtime|duplex node seed-halt-probe.mjs <dir> [scene ...]
// <dir> holds made-up 24 kHz PCM16 mono speech (macOS voices, never a recording of a call):
//   c1n.pcm "帮我看一下现在几点了" · c2n.pcm "那明天是星期几" · c3n.pcm a question with a long answer · c4n.pcm "等一下，等一下"
//   room1.pcm someone else in the room, close by, talking to the family for about 17 s (not to V)
// Scenes: replyinject (the caller asks the time at 2 s; REPLY_INJECT_MS into the answer's audio, while the service
// still holds that answer open, V's host line is committed; -wait commits it only once the answer is closed; then
// c2 8 s and c1 20 s after the line) | roomfirst (the room1 talk begins at 2 s and V's host line is committed INJECT_AT ms into it, while the
// service's turn for that talk is open; -commit closes that turn with input_audio_buffer.commit first) |
// inject | answer (V's line is a host line we commit, or the model's own answer to c3), each with -cancel
// (response.cancel once a turn opened over it and no audio came for HALT_MS), and optionally -room. DELAY ms after the
// line's response.created the caller says c4 (or, with -room, the room talk starts), then c1 8 s after that ends and
// c2 12 s after c1, on an otherwise quiet line.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const WebSocket = require('ws');
const dir = process.argv[2];
const scenes = process.argv.slice(3).length ? process.argv.slice(3) : ['inject', 'inject-cancel', 'answer', 'answer-cancel'];
const key = process.env.KEY ?? Object.fromEntries(fs.readFileSync(`/proc/${process.env.KEY_FROM_PID}/environ`, 'utf8').split('\0').filter(Boolean)
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])).VOLCENGINE_REALTIME_API_KEY;
const realtime = process.env.TARGET !== 'duplex';
const url = realtime ? 'wss://openspeech.bytedance.com/api/v3/realtime' : 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
const INJECT_AT = Number(process.env.INJECT_AT ?? 5_000), REPLY_INJECT_MS = Number(process.env.REPLY_INJECT_MS ?? 1_500), DELAY = Number(process.env.DELAY ?? 200), HALT_MS = Number(process.env.HALT_MS ?? 800), SECONDS = Number(process.env.SECONDS ?? 55);
const LINE = '后台还在查，已经看完三个文件了，正在把结果整理成一段话，大概还要半分钟。';
const to16 = pcm => { const n = Math.floor(pcm.length / 6), o = Buffer.alloc(n * 4); for (let g = 0; g < n; g++) { o.writeInt16LE(pcm.readInt16LE(g * 6), g * 4); o.writeInt16LE(Math.round((pcm.readInt16LE(g * 6 + 2) + pcm.readInt16LE(g * 6 + 4)) / 2), g * 4 + 2); } return o; };
const clip = name => to16(fs.readFileSync(path.join(dir, name + '.pcm')));
// Faint room noise (about -58 dBFS) so the line is never exact zeros.
const ambient = (() => { const b = Buffer.alloc(640 * 50); let s = 7; for (let i = 0; i < b.length / 2; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; b.writeInt16LE(Math.round((s / 0x7fffffff * 2 - 1) * 40), i * 2); } return b; })();

function run(scene) {
  return new Promise(resolve => {
    const [kind, ...opts] = scene.split('-'), fix = opts.includes('cancel') ? 'cancel' : null, over = opts.includes('room') ? 'room1' : 'c4n';
    const t0 = Date.now(), at = () => +((Date.now() - t0) / 1000).toFixed(2);
    const events = [], log = (type, f = {}) => { const line = {scene, s: at(), type, ...f}; events.push(line); console.log(JSON.stringify(line)); };
    const headers = {'X-Api-Key': key, 'X-Api-Connect-Id': randomUUID(), ...(!realtime ? {'X-Api-Resource-Id': 'volc.speech.dialog'} : {})};
    const ws = new WebSocket(url, {headers, maxPayload: 8 << 20, perMessageDeflate: false});
    const send = m => { if (ws.readyState === 1) ws.send(JSON.stringify({event_id: `event_${randomUUID()}`, ...m})); };
    let mic = Buffer.alloc(0), timer = null, done = false, frame = 0;
    const say = name => { mic = Buffer.concat([mic, clip(name)]); log('> say', {clip: name}); };
    // The line under test: its response, whether audio has come for it, whether a turn opened over it.
    let line = null, collided = false, cancelled = false, lastAudioAt = 0, active = null, turnOpenAt = null, afterClose = null, replyInject = null, waitClose = null;
    const finish = () => { if (done) return; done = true; clearInterval(timer); try { ws.close(); } catch {} resolve(summarize(scene, events)); };
    ws.on('unexpected-response', (_q, r) => { log('http', {status: r.statusCode}); finish(); });
    ws.on('error', e => { log('ws.error', {message: String(e.message).slice(0, 80)}); finish(); });
    ws.on('close', finish);
    ws.on('open', () => send({type: 'session.create', session: {model: realtime ? '1.3.0.0' : '1.2.6.1', instructions: '你是 V，一个中文语音助手。用户问时间时调用 current_time。用户让你讲解时，详细讲一分钟。',
      audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: realtime ? 'pcm_s16le' : 'pcm', rate: 24000}, voice: realtime ? 'zh_female_xiaohe_jupiter_bigtts' : 'zh_female_xiaohe_uranus_bigtts'}},
      tools: [{type: 'function', name: 'current_time', description: '查询现在的上海时间、日期和星期。用户问时间时调用。', parameters: {type: 'object', properties: {}, required: []}}]}}));
    const answered = new Set();
    const collide = () => { if (collided) return; collided = true; setTimeout(() => { const ms = clip(over).length / 32; say(over); setTimeout(() => say('c1n'), ms + 8_000); setTimeout(() => say('c2n'), ms + 20_000); }, DELAY); };
    ws.on('message', raw => {
      let e; try { e = JSON.parse(raw); } catch { return; }
      const t = e.type;
      if (t === 'session.created') {
        log('session.created');
        timer = setInterval(() => {
          frame += 1;
          let chunk = mic.subarray(0, 640); mic = mic.subarray(chunk.length);
          if (chunk.length < 640) chunk = Buffer.concat([chunk, ambient.subarray((frame % 50) * 640, (frame % 50) * 640 + 640 - chunk.length)]);
          send({type: 'input_audio_buffer.append', audio: chunk.toString('base64')});
          // The fix under test: a turn opened over the line and the line's audio stopped: cancel it, once.
          if (fix === 'cancel' && active && line === active && turnOpenAt !== null && !cancelled && Date.now() - Math.max(turnOpenAt, lastAudioAt) >= HALT_MS) {
            cancelled = true; send({type: 'response.cancel'}); log('> response.cancel');
          }
          if (frame * 0.02 >= SECONDS) { clearInterval(timer); send({type: 'session.close'}); setTimeout(finish, 1500); }
        }, 20);
        const inject = () => { send({type: 'speech_text_buffer.commit', text: LINE}); log('> speech_text_buffer.commit'); line = 'pending'; };
        if (kind === 'inject') setTimeout(inject, 3_000);
        else if (kind === 'roomfirst') {
          // The room is already talking (and the service's turn already open) when V's line is committed.
          collided = true;
          setTimeout(() => { const ms = clip('room1').length / 32; say('room1'); setTimeout(() => say('c1n'), ms + 8_000); setTimeout(() => say('c2n'), ms + 20_000); }, 2_000);
          setTimeout(() => {
            if (!opts.includes('commit')) return inject();
            // Close the open turn first (input_audio_buffer.commit), then speak once it is closed or after 1.5 s.
            send({type: 'input_audio_buffer.commit'}); log('> input_audio_buffer.commit');
            afterClose = inject; setTimeout(() => { if (afterClose) { const f = afterClose; afterClose = null; f(); } }, 1_500);
          }, 2_000 + INJECT_AT);
        }
        else if (kind === 'replyinject') {
          // The caller asks the time; while the service still holds the answer open (its audio made, not yet played
          // out by the service's clock), V's host line is committed (-wait: only once the service has closed it).
          collided = true; setTimeout(() => say('c1n'), 2_000);
          replyInject = () => {
            const go = () => { inject(); setTimeout(() => say('c2n'), 8_000); setTimeout(() => say('c1n'), 20_000); };
            if (!opts.includes('wait')) return setTimeout(go, REPLY_INJECT_MS);
            waitClose = go; setTimeout(() => { if (waitClose) { const f = waitClose; waitClose = null; log('wait-timeout'); f(); } }, 30_000);
          };
        }
        else setTimeout(() => { say('c3n'); line = 'pending'; }, 2_000);
        return;
      }
      if (t === 'response.output_audio.delta') { lastAudioAt = Date.now(); const r = events.findLast(x => x.type === 'response.created'); if (r && !r.audio) { r.audio = true; log('first-audio'); if (replyInject && events.some(x => x.type === 'tool')) { const f = replyInject; replyInject = null; f(); } } return; }
      if (/delta$/.test(t)) return;
      if (t === 'response.created') {
        log('response.created');
        if (line === 'pending') { line = active = e.response_id ?? e.question_id ?? 'r' + events.length; lastAudioAt = 0; collide(); }
        else active = e.response_id ?? e.question_id ?? 'r' + events.length;
        return;
      }
      if (t === 'conversation.item.input_audio_transcription.started') { turnOpenAt = Date.now(); return log('asr.started'); }
      if (t === 'conversation.item.input_audio_transcription.completed' || t === 'conversation.item.input_audio_transcription.failed') {
        turnOpenAt = null; if (afterClose) { const f = afterClose; afterClose = null; setTimeout(f, 100); }
        return t.endsWith('failed') ? log('asr.failed') : log('asr.completed', {chars: String(e.transcript ?? e.text ?? '').length});
      }
      if (t === 'response.function_call_arguments.done') {
        for (const item of e.items ?? [e]) if (item.call_id && !answered.has(item.call_id)) { answered.add(item.call_id); log('tool', {name: item.name});
          setTimeout(() => send({type: 'conversation.item.create', items: [{role: 'tool', call_id: item.call_id, content: [{type: 'input_text', text: JSON.stringify({time: '10:30', date: '2026-01-01', weekday: '星期四'})}]}]}), 300); }
        return;
      }
      if (t === 'response.done' || t === 'response.canceled') { if (active === line) line = 'over'; active = null; if (waitClose) { const f = waitClose; waitClose = null; setTimeout(f, 100); } return log(t); }
      if (t === 'response.output_audio.done') return log('audio.done');
      if (t === 'error') return log('error', {code: e.error?.code ?? e.code});
      if (['input_audio_buffer.committed', 'session.closed'].includes(t)) log(t);
    });
    setTimeout(finish, (SECONDS + 10) * 1000);
  });
}

// After the collision: were the caller's next two questions recognised, and answered?
function summarize(scene, events) {
  const said = events.filter(e => e.type === '> say').map(e => ({clip: e.clip, s: e.s}));
  const out = {summary: true, scene, target: realtime ? 'realtime' : 'duplex', delayMs: DELAY, said: said.map(x => x.clip + '@' + x.s)};
  const after = name => { const x = said.find(q => q.clip === name); if (!x) return null; const next = said.find(q => q.s > x.s)?.s ?? Infinity;
    const w = events.filter(e => e.s >= x.s && e.s < next); const c = w.find(e => e.type === 'asr.completed');
    return {recognisedAt: c ? +(c.s - x.s).toFixed(2) : null, tool: w.some(e => e.type === 'tool'), audio: w.some(e => e.type === 'first-audio')}; };
  out.over = after(said.find(x => x.clip === 'c4n' || x.clip === 'room1')?.clip);
  const lineAt = events.find(e => e.type === '> speech_text_buffer.commit')?.s;
  if (lineAt !== undefined) { const r = events.find(e => e.type === 'response.created' && e.s >= lineAt); out.line = {committedAt: lineAt, audio: events.some(e => e.type === 'first-audio' && e.s >= lineAt && e.s < lineAt + 3), closedBy: events.find(e => ['response.canceled', 'response.done'].includes(e.type) && e.s >= (r?.s ?? lineAt))?.type ?? null}; } out.c1 = after('c1n'); out.c2 = after('c2n');
  out.turns = {started: events.filter(e => e.type === 'asr.started').length, completed: events.filter(e => e.type === 'asr.completed').length, failed: events.filter(e => e.type === 'asr.failed').length};
  out.cancelled = events.some(e => e.type === '> response.cancel');
  console.log(JSON.stringify(out));
  return out;
}

for (const s of scenes) await run(s);
