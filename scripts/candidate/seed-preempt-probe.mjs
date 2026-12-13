// Raw protocol probe: V's own long answer is stopped by us while a lesson is still being written (session.mjs guardReply,
// speech.lesson-preempt-cut). Production 12-11: all 6 such stops (SeedRealtime 3, SeedDuplex 3) sent response.cancel while
// the model was still making its answer; 0.1–0.4 s later the service opened a caller turn that never ended, the lesson was
// read over it, and once the phone finished, the stuck-turn watch reconnected the call. Questions:
//   cancel        does response.cancel mid-answer open that turn every time, and does it ever end by itself?
//   cancelcommit  response.cancel, then input_audio_buffer.commit as the turn opens (or 300 ms on): does that end it?
//   retire        no cancel at all, the answer is only dropped on our side; the lesson is committed LESSON_AT ms later,
//                 while the service may still hold the answer open: is it said in full, and is the line fine after?
//   retirewait    as retire, but the lesson waits until the service has closed the answer (or 30 s).
//   retiregen     as retire, but the lesson waits until no audio has been made for 400 ms (output_audio.done), or 12 s.
// The way seeduplex-realtime-provider.mjs drives the service (session.create, 16 kHz frames every 20 ms, a tool result as
// conversation.item.create), one session per scene, straight to Volcengine (no Gateway, no call). Prints one JSON line per
// recognition/answer event (types, times, sizes; never audio) and a summary line per scene.
//
// Run on V with the key in the environment (never printed):
//   KEY=... TARGET=realtime|duplex node seed-preempt-probe.mjs <dir> [scene ...]
// <dir> holds made-up 24 kHz PCM16 mono speech (macOS voices, never a recording of a call):
//   ask.pcm a request to talk something through · c1n.pcm, c2n.pcm two short follow-up questions
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const WebSocket = require('ws');
const dir = process.argv[2];
const scenes = process.argv.slice(3).length ? process.argv.slice(3) : ['cancel', 'cancelcommit', 'retire', 'retirewait'];
const key = process.env.KEY;
const realtime = process.env.TARGET !== 'duplex';
const url = realtime ? 'wss://openspeech.bytedance.com/api/v3/realtime' : 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';
const LESSON_AT = Number(process.env.LESSON_AT ?? 4_000), CUT_CHARS = Number(process.env.CUT_CHARS ?? 64), SECONDS = Number(process.env.SECONDS ?? 95);
// A made-up lesson of about 150 characters (read with speech_text_buffer.commit, as speakProgress does).
const SCRIPT = '好，我结合几个条件给你理一下。第一，周末下雨的话，优先选室内的地方，比如科技馆和图书馆，孩子能动手又不累。第二，中午吃饭找离地铁近的店，提前订位，避免排队。第三，下午留一段空白时间，让孩子休息，不要排得太满。最后，出门前看一眼天气，带好雨具和替换衣服，这样一天会轻松很多。';
const ACK = {accepted: true, status: 'working', message: '好，我去看看。', instruction: '只用一句极短的话自然回应（比如“好，我去看看”），不提后台或交接，不复述计划。之后正常回应用户聊天。事情还在做，结果回来之前不能说好了、查到了、有结果了。'};
const to16 = pcm => { const n = Math.floor(pcm.length / 6), o = Buffer.alloc(n * 4); for (let g = 0; g < n; g++) { o.writeInt16LE(pcm.readInt16LE(g * 6), g * 4); o.writeInt16LE(Math.round((pcm.readInt16LE(g * 6 + 2) + pcm.readInt16LE(g * 6 + 4)) / 2), g * 4 + 2); } return o; };
const clip = name => to16(fs.readFileSync(path.join(dir, name + '.pcm')));
// Faint room noise (about -58 dBFS) so the line is never exact zeros.
const ambient = (() => { const b = Buffer.alloc(640 * 50); let s = 7; for (let i = 0; i < b.length / 2; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; b.writeInt16LE(Math.round((s / 0x7fffffff * 2 - 1) * 40), i * 2); } return b; })();

function run(scene) {
  return new Promise(resolve => {
    const t0 = Date.now(), at = () => +((Date.now() - t0) / 1000).toFixed(2);
    const events = [], log = (type, f = {}) => { const line = {scene, target: realtime ? 'realtime' : 'duplex', s: at(), type, ...f}; events.push(line); console.log(JSON.stringify(line)); };
    const headers = {'X-Api-Key': key, 'X-Api-Connect-Id': randomUUID(), ...(!realtime ? {'X-Api-Resource-Id': 'volc.speech.dialog'} : {})};
    const ws = new WebSocket(url, {headers, maxPayload: 8 << 20, perMessageDeflate: false});
    const send = m => { if (ws.readyState === 1) ws.send(JSON.stringify({event_id: `event_${randomUUID()}`, ...m})); };
    let mic = Buffer.alloc(0), timer = null, done = false, frame = 0, muted = false;
    const say = name => { mic = Buffer.concat([mic, clip(name)]); log('> say', {clip: name}); };
    // The answer under test (the reply that is making text when we act), its text so far, the tool call seen.
    let current = null, acted = false, toolAt = 0, lessonSent = false, lessonId = null, actAt = 0, waitClose = null, firstLongAt = 0;
    const open = new Set(), making = new Set(), text = new Map(), audio = new Map(); let lastAudioId = null, madeAt = 0;
    const audioMs = id => Math.round((audio.get(id)?.bytes ?? 0) / 48);
    const finish = () => { if (done) return; done = true; clearInterval(timer); try { ws.close(); } catch {} resolve(summarize(scene, events, audio, lessonId)); };
    ws.on('unexpected-response', (_q, r) => { log('http', {status: r.statusCode}); finish(); });
    ws.on('error', e => { log('ws.error', {message: String(e.message).slice(0, 80)}); finish(); });
    ws.on('close', finish);
    ws.on('open', () => send({type: 'session.create', session: {model: realtime ? '1.3.0.0' : '1.2.6.1',
      instructions: '你是 V，一个中文语音助手，说话温和。用户想讨论一件事或让你讲解时，先用自己的话说说你的看法，说三四句，然后调用 explain_on_board 在画板上展开讲。',
      audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: realtime ? 'pcm_s16le' : 'pcm', rate: 24000}, voice: realtime ? 'zh_female_xiaohe_jupiter_bigtts' : 'zh_female_xiaohe_uranus_bigtts'}},
      tools: [{type: 'function', name: 'explain_on_board', description: '在画板上边画边讲解一个话题。用户想讨论或让你讲解时调用。', parameters: {type: 'object', properties: {topic: {type: 'string'}}, required: ['topic']}}]}}));
    let lessonFollow = null, followed = false;
    const followUp = afterMs => { if (followed) return; followed = true; clearTimeout(lessonFollow); setTimeout(() => say('c1n'), afterMs); setTimeout(() => say('c2n'), afterMs + 11_000); };
    const lesson = () => {
      if (lessonSent) return; lessonSent = true;
      send({type: 'speech_text_buffer.commit', text: SCRIPT}); log('> speech_text_buffer.commit', {openReplies: open.size});
      // The caller speaks again 3 s after the lesson would have finished playing (its audio's length from its first frame),
      // or, if none of it is made, 40 s on.
      lessonFollow = setTimeout(() => followUp(40_000), 12_000);
    };
    const act = why => {
      if (acted) return; acted = true; actAt = Date.now();
      log('> act', {why, chars: text.get(current) ?? 0, sinceToolMs: toolAt ? Date.now() - toolAt : null});
      if (scene.startsWith('cancel')) { send({type: 'response.cancel'}); log('> response.cancel'); }
      if (scene === 'cancelcommit') setTimeout(() => { if (!events.some(e => e.type === '> input_audio_buffer.commit')) { send({type: 'input_audio_buffer.commit'}); log('> input_audio_buffer.commit', {fallback: true}); } }, 300);
      if (scene === 'cancelmute') { muted = true; send({type: 'input_audio_mute.commit'}); log('> input_audio_mute.commit'); setTimeout(() => { muted = false; send({type: 'input_audio_unmute.commit'}); log('> input_audio_unmute.commit'); }, 400); }
      // retiregen: the lesson waits until no audio is being made (each output_audio.started has had its output_audio.done), or 10 s.
      // (SeedRealtime makes one answer in several pieces, a new output_audio.started 20 ms after a done: 400 ms with none.)
      if (scene === 'retiregen') { const go = () => { if (lessonSent) return; const settled = !making.size && Date.now() - madeAt >= 400; if (settled || Date.now() - actAt > 12_000) { if (!settled) log('gen-timeout'); lesson(); } else setTimeout(go, 50); }; return void setTimeout(go, LESSON_AT); }
      if (scene === 'retirewait') { waitClose = lesson; setTimeout(() => { if (waitClose) { waitClose = null; log('wait-timeout'); lesson(); } }, 30_000); setTimeout(() => { if (waitClose && !open.size) { waitClose = null; lesson(); } }, LESSON_AT); }
      else setTimeout(lesson, LESSON_AT);
    };
    const maybeAct = () => {
      if (acted || !current || (text.get(current) ?? 0) < CUT_CHARS) return;
      firstLongAt ||= Date.now();
      // As production: the lesson tool has been called (lessonPending) and the answer is long. Without a call within 4 s, act anyway.
      if (toolAt && Date.now() - toolAt >= 200) act('tool+long');
      else if (!toolAt && Date.now() - firstLongAt > 4_000) act('long-no-tool');
    };
    ws.on('message', raw => {
      let e; try { e = JSON.parse(raw); } catch { return; }
      const t = e.type, rid = e.response_id ?? e.response?.id ?? null;
      if (t === 'session.created') {
        log('session.created');
        timer = setInterval(() => {
          frame += 1;
          let chunk = mic.subarray(0, 640); mic = mic.subarray(chunk.length);
          if (chunk.length < 640) chunk = Buffer.concat([chunk, ambient.subarray((frame % 50) * 640, (frame % 50) * 640 + 640 - chunk.length)]);
          if (!muted) send({type: 'input_audio_buffer.append', audio: chunk.toString('base64')});
          maybeAct();
          if (frame * 0.02 >= SECONDS) { clearInterval(timer); send({type: 'session.close'}); setTimeout(finish, 1500); }
        }, 20);
        setTimeout(() => say('ask'), 1_500);
        return;
      }
      if (t === 'response.output_text.delta') { const id = rid ?? current; if (id) text.set(id, (text.get(id) ?? 0) + Array.from(String(e.delta ?? '')).length); return; }
      if (t === 'response.output_audio.delta') { const id = rid ?? lastAudioId ?? '?', a = audio.get(id) ?? {first: at(), bytes: 0}; a.last = at(); a.bytes += Math.floor(String(e.delta ?? '').length * 3 / 4); audio.set(id, a); return; }
      if (/delta$/.test(t)) return;
      if (t === 'response.created') {
        const id = rid ?? 'r' + events.length; open.add(id);
        return log('response.created', {id});
      }
      if (t === 'response.output_audio.started') {
        if (rid) lastAudioId = rid; making.add(rid ?? 'noid');
        // (response.created carries no id here: the reply opened last is this one.)
        const placeholder = [...open].findLast(x => x.startsWith('r') && !/^\d/.test(x)); if (rid && placeholder) { open.delete(placeholder); open.add(rid); }
        if (lessonSent && e.tts_type === 'chat_tts_text' && rid) lessonId = rid; else if (!acted && rid && !lessonSent) current = rid;
        return log('audio.started', {id: rid, tts: e.tts_type, lesson: rid === lessonId});
      }
      if (t === 'conversation.item.input_audio_transcription.started') {
        log('asr.started', {sinceActMs: acted ? Date.now() - actAt : null});
        if (scene === 'cancelcommit' && acted && Date.now() - actAt < 3_000 && !events.some(x => x.type === '> input_audio_buffer.commit')) { send({type: 'input_audio_buffer.commit'}); log('> input_audio_buffer.commit'); }
        return;
      }
      if (t === 'conversation.item.input_audio_transcription.completed' || t === 'conversation.item.input_audio_transcription.failed') {
        return t.endsWith('failed') ? log('asr.failed') : log('asr.completed', {chars: Array.from(String(e.transcript ?? e.text ?? '')).length, text: String(e.transcript ?? e.text ?? '').slice(0, 40)});
      }
      if (t === 'response.function_call_arguments.done') {
        for (const item of e.items ?? [e]) if (item.call_id) {
          toolAt ||= Date.now(); log('tool', {name: item.name});
          send({type: 'conversation.item.create', items: [{role: 'tool', call_id: item.call_id, content: [{type: 'input_text', text: JSON.stringify(ACK)}]}]});
        }
        return;
      }
      if (t === 'response.done' || t === 'response.canceled') {
        const id = rid ?? [...open].shift(); open.delete(id); if (rid) making.delete(rid);
        log(t, {id, chars: text.get(id) ?? 0, audioMs: audioMs(id), lesson: Boolean(id) && id === lessonId, status: e.response?.status});
        if (waitClose && !open.size && Date.now() - actAt >= LESSON_AT) { const f = waitClose; waitClose = null; setTimeout(f, 100); }
        return;
      }
      if (t === 'response.output_audio.done') { making.delete(rid ?? lastAudioId ?? 'noid'); making.delete('noid'); madeAt = Date.now();
        const a = audio.get(rid ?? lastAudioId); if (lessonId && (rid ?? lastAudioId) === lessonId && a) followUp(Math.max(0, (a.first * 1000 + a.bytes / 48) - (Date.now() - t0)) + 3_000); }
      if (t === 'response.output_audio.done') return log('audio.done', {id: rid, audioMs: audioMs(rid ?? lastAudioId), lesson: Boolean(rid ?? lastAudioId) && (rid ?? lastAudioId) === lessonId});
      if (t === 'error') return log('error', {code: e.error?.code ?? e.code, message: String(e.error?.message ?? e.message ?? '').slice(0, 80)});
      if (['input_audio_buffer.committed', 'session.closed', 'input_audio_buffer.speech_started', 'input_audio_buffer.speech_stopped'].includes(t)) log(t);
    });
    setTimeout(finish, (SECONDS + 10) * 1000);
  });
}

function summarize(scene, events, audio, lessonId) {
  const actAt = events.find(e => e.type === '> act')?.s ?? null, lessonAt = events.find(e => e.type === '> speech_text_buffer.commit')?.s ?? null;
  const said = events.filter(e => e.type === '> say');
  const out = {summary: true, scene, target: realtime ? 'realtime' : 'duplex', act: events.find(e => e.type === '> act') ?? null, lessonAt};
  // The turn opened just after we acted, and whether anything ended it before the next thing the caller said.
  if (actAt !== null) {
    const nextSay = said.find(x => x.s > actAt)?.s ?? Infinity;
    const opened = events.find(e => e.type === 'asr.started' && e.s >= actAt && e.s < actAt + 2);
    const ended = opened && events.find(e => /^asr\.(completed|failed)$/.test(e.type) && e.s > opened.s && e.s < nextSay);
    out.turnAfterAct = opened ? {openedAfterMs: Math.round((opened.s - actAt) * 1000), endedAfterS: ended ? +(ended.s - opened.s).toFixed(2) : null, endedBy: ended?.type ?? null} : null;
    const answer = events.find(e => /^response\.(done|canceled)$/.test(e.type) && !e.lesson && e.s >= actAt - 0.05);
    out.answerClosed = answer ? {type: answer.type, afterActS: +(answer.s - actAt).toFixed(2), audioMs: answer.audioMs, chars: answer.chars} : null;
  }
  if (lessonAt !== null) {
    const close = events.find(e => /^response\.(done|canceled)$/.test(e.type) && e.lesson);
    const a = audio.get(lessonId);
    out.lesson = {openRepliesAtCommit: events.find(e => e.type === '> speech_text_buffer.commit').openReplies, id: lessonId, startedAfterS: a ? +(a.first - lessonAt).toFixed(2) : null,
      closedBy: close?.type ?? null, audioMs: a ? Math.round(a.bytes / 48) : 0, madeInS: a ? +(a.last - a.first).toFixed(2) : null, expectMs: Array.from(SCRIPT).length * 230};
  }
  const after = name => { const x = said.find(q => q.clip === name); if (!x) return null; const next = said.find(q => q.s > x.s)?.s ?? Infinity;
    const w = events.filter(e => e.s >= x.s && e.s < next); const c = w.find(e => e.type === 'asr.completed');
    return {recognisedAt: c ? +(c.s - x.s).toFixed(2) : null, answered: w.some(e => e.type === 'audio.started')}; };
  out.c1 = after('c1n'); out.c2 = after('c2n');
  out.turns = {started: events.filter(e => e.type === 'asr.started').length, completed: events.filter(e => e.type === 'asr.completed').length, failed: events.filter(e => e.type === 'asr.failed').length};
  out.errors = events.filter(e => e.type === 'error').map(e => e.code);
  out.audio = Object.fromEntries([...audio].map(([id, a]) => [id, {first: a.first, last: a.last, ms: Math.round(a.bytes / 48)}]));
  console.log(JSON.stringify(out));
  return out;
}

for (const s of scenes) await run(s);
