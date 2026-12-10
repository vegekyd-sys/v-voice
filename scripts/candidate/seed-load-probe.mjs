// Raw protocol probe: does the size of what a call gives SeedRealtime (instructions, tool declarations, tool results)
// change whether its caller turns finish? And does V's own voice coming back into the microphone (a phone's echo
// canceller leaves some) do it?
// Production SR calls since 12-06 have caller turns the service opens and never finishes, about five times as often
// as SeedDuplex on the same adapter; earlier raw probes (seed-halt-probe.mjs) used a two-line instruction and one tool
// and never saw it. This probe runs the same made-up audio against two sessions that differ only in what they carry.
//
// The way seeduplex-realtime-provider.mjs drives the service (session.create with SeedRealtime's video extension,
// 16 kHz frames every 20 ms, made-up room noise when nobody speaks), one session per run, straight to Volcengine
// (no Gateway, no Feishu, no call). Prints one JSON line per event (types, times, sizes; never text or audio) and a
// summary line per run.
//
// Run on V as root with production's key in the environment (never printed):
//   KEY_FROM_PID=<pid> SESSION=small|<session.json> [RESULT_BYTES=n] [ECHO=gain] node seed-load-probe.mjs <clips> [scene ...]
// <session.json>: {instructions, tools} as the code under test builds them (with a made-up context), e.g. from
// a fixture service. <clips> holds made-up 24 kHz PCM16 mono speech (macOS voices, never a recording of a call):
//   c1n "帮我看一下现在几点了" · c2n "那明天是星期几" · c3n a request for a long talk · q5n a request that needs a search
// RESULT_BYTES: every tool's result is a made-up search result of about this many bytes (production web_search sends
// 7–10 KB after compaction). ECHO: V's audio, played out at real time as a phone would, comes back into the
// microphone 120 ms later at this gain (0.1 ≈ -20 dB). Scenes:
//   qa      the caller asks c1 at 2 s, c3 at 18 s, q5 at 48 s, c2 at 68 s; ends at 85 s
//   script  V's host line (a 300-character result read out, speech_text_buffer.commit) at 3 s; the caller asks c2 at
//           40 s and c1 at 55 s; ends at 70 s
// FIX=commit: the adapter's forced end of turn (seeduplex-realtime-provider.mjs, forcedTurnEnd): a turn open 2 s, with
// the line we send quiet for 2 s (no 20 ms frame above RMS 600) and V's audio played out, is ended once with
// input_audio_buffer.commit.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const require = createRequire(process.env.WS_FROM || import.meta.url);
const WebSocket = require('ws');
const dir = process.argv[2];
const scenes = process.argv.slice(3).length ? process.argv.slice(3) : ['qa', 'script'];
const env = process.env.KEY_FROM_PID ? Object.fromEntries(fs.readFileSync(`/proc/${process.env.KEY_FROM_PID}/environ`, 'utf8').split('\0').filter(Boolean)
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) : process.env;
const key = env.VOICE_SEED_REALTIME_API_KEY || env.VOLCENGINE_REALTIME_API_KEY;
if (!key) throw Error('No SeedRealtime key in that environment');
const ECHO = Number(process.env.ECHO ?? 0), RESULT_BYTES = Number(process.env.RESULT_BYTES ?? 0), FIX = process.env.FIX ?? '';
const SMALL = {instructions: '你是 V，一个中文语音助手。用户问时间时调用 current_time。用户让你讲解时，详细讲一分钟。需要查资料时调用 web_search。',
  tools: [{type: 'function', name: 'current_time', description: '查询现在的上海时间、日期和星期。用户问时间时调用。', parameters: {type: 'object', properties: {}, required: []}},
    {type: 'function', name: 'web_search', description: '上网搜索。', parameters: {type: 'object', properties: {query: {type: 'string'}}, required: ['query']}}]};
const session = process.env.SESSION && process.env.SESSION !== 'small' ? JSON.parse(fs.readFileSync(process.env.SESSION, 'utf8')) : SMALL;
const sessionName = process.env.SESSION && process.env.SESSION !== 'small' ? path.basename(process.env.SESSION) : 'small';
const LINE = '查完了，三家火锅店我按远近说。第一家在两条街外，走路六分钟，评分四点五，人均一百二，招牌是鲜切牛肉，晚上六点以后要排队，建议提前取号。' +
  '第二家在商场五楼，走路十分钟，评分四点三，人均九十，环境安静适合聊天，有包间但要提前一天订。第三家稍远，打车十分钟，评分四点六，人均一百五，' +
  '老牌子，锅底是牛油的，不太能吃辣的话可以点鸳鸯锅。要是今晚就去，我建议第一家，近，而且现在人还不多。你要的话我把三家都发到群里。';
const to16 = pcm => { const n = Math.floor(pcm.length / 6), o = Buffer.alloc(n * 4); for (let g = 0; g < n; g++) { o.writeInt16LE(pcm.readInt16LE(g * 6), g * 4); o.writeInt16LE(Math.round((pcm.readInt16LE(g * 6 + 2) + pcm.readInt16LE(g * 6 + 4)) / 2), g * 4 + 2); } return o; };
const clip = name => to16(fs.readFileSync(path.join(dir, name + '.pcm')));
// Faint room noise (about -58 dBFS) so the line is never exact zeros.
const ambient = (() => { const b = Buffer.alloc(640 * 50); let s = 7; for (let i = 0; i < b.length / 2; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; b.writeInt16LE(Math.round((s / 0x7fffffff * 2 - 1) * 40), i * 2); } return b; })();
// A made-up search result of about RESULT_BYTES bytes (no real page).
const result = name => {
  if (name === 'current_time') return {time: '10:30', date: '2026-01-01', weekday: '星期四'};
  if (!RESULT_BYTES) return {results: [{title: '示例结果', snippet: '这是一条编造的搜索结果。'}]};
  const items = []; let i = 0;
  while (Buffer.byteLength(JSON.stringify(items)) < RESULT_BYTES) items.push({title: `示例页面 ${++i}`, url: `https://example.com/${i}`, snippet: '这是一段编造的网页摘要，介绍一家店的位置、价格、评分和营业时间，还有几条顾客评价。'.repeat(3)});
  return {results: items};
};

function run(scene) {
  return new Promise(resolve => {
    const t0 = Date.now(), at = () => +((Date.now() - t0) / 1000).toFixed(2);
    const events = [], log = (type, f = {}) => { const line = {scene, session: sessionName, s: at(), type, ...f}; events.push(line); console.log(JSON.stringify(line)); };
    const ws = new WebSocket('wss://openspeech.bytedance.com/api/v3/realtime', {headers: {'X-Api-Key': key, 'X-Api-Connect-Id': randomUUID()}, maxPayload: 8 << 20, perMessageDeflate: false});
    const send = m => { if (ws.readyState === 1) ws.send(JSON.stringify({event_id: `event_${randomUUID()}`, ...m})); };
    let mic = Buffer.alloc(0), timer = null, done = false, frame = 0, voicedAt = 0, turnAt = null, committed = false;
    // V's audio as the phone plays it (16 kHz, real time), coming back into the microphone.
    let playout = Buffer.alloc(0), echoDelay = Buffer.alloc(Math.round(0.12 * 16000) * 2);
    const say = name => { mic = Buffer.concat([mic, clip(name)]); log('> say', {clip: name}); };
    const seconds = scene === 'qa' ? 85 : 70;
    const finish = () => { if (done) return; done = true; clearInterval(timer); try { ws.close(); } catch {} resolve(summarize(scene, events)); };
    ws.on('unexpected-response', (_q, r) => { log('http', {status: r.statusCode}); finish(); });
    ws.on('error', e => { log('ws.error', {message: String(e.message).slice(0, 80)}); finish(); });
    ws.on('close', finish);
    ws.on('open', () => {
      const create = {type: 'session.create', session: {model: '1.3.0.0', instructions: session.instructions,
        audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: 'pcm', rate: 24000}, voice: 'zh_female_xiaohe_jupiter_bigtts', speed: 0, loudness: 0}},
        tools: session.tools}, extension: {video: {frame_format: 'JPEG', frame_rate: 2}, extra: {enable_proactive_speak: false}}};
      log('session.create', {bytes: Buffer.byteLength(JSON.stringify(create)), instructionsChars: session.instructions.length, tools: session.tools.length});
      send(create);
    });
    const answered = new Set();
    ws.on('message', raw => {
      let e; try { e = JSON.parse(raw); } catch { return; }
      const t = e.type;
      if (t === 'session.created') {
        log('session.created');
        timer = setInterval(() => {
          frame += 1;
          let chunk = mic.subarray(0, 640); mic = mic.subarray(chunk.length);
          if (chunk.length < 640) chunk = Buffer.concat([chunk, ambient.subarray((frame % 50) * 640, (frame % 50) * 640 + 640 - chunk.length)]);
          if (ECHO > 0) {
            // 20 ms of V's playout enters the delay line; 20 ms from 120 ms ago is mixed in.
            const out = playout.subarray(0, 640); playout = playout.subarray(out.length);
            echoDelay = Buffer.concat([echoDelay, out.length < 640 ? Buffer.concat([out, Buffer.alloc(640 - out.length)]) : out]);
            const back = echoDelay.subarray(0, 640); echoDelay = echoDelay.subarray(640);
            const mixed = Buffer.alloc(640);
            for (let i = 0; i < 320; i++) mixed.writeInt16LE(Math.max(-32768, Math.min(32767, chunk.readInt16LE(i * 2) + Math.round(back.readInt16LE(i * 2) * ECHO))), i * 2);
            chunk = mixed;
          }
          send({type: 'input_audio_buffer.append', audio: chunk.toString('base64')});
          let energy = 0; for (let i = 0; i < 320; i++) energy += chunk.readInt16LE(i * 2) ** 2;
          if (Math.sqrt(energy / 320) > 600) voicedAt = Date.now();
          if (FIX === 'commit' && turnAt !== null && !committed && !playout.length && Date.now() - turnAt >= 2_000 && Date.now() - voicedAt >= 2_000) {
            committed = true; send({type: 'input_audio_buffer.commit'}); log('> input_audio_buffer.commit');
          }
          if (frame * 0.02 >= seconds) { clearInterval(timer); send({type: 'session.close'}); setTimeout(finish, 1500); }
        }, 20);
        if (scene === 'qa') { setTimeout(() => say('c1n'), 2_000); setTimeout(() => say('c3n'), 18_000); setTimeout(() => say('q5n'), 48_000); setTimeout(() => say('c2n'), 68_000); }
        else { setTimeout(() => { send({type: 'speech_text_buffer.commit', text: LINE}); log('> speech_text_buffer.commit', {chars: LINE.length}); }, 3_000);
          setTimeout(() => say('c2n'), 40_000); setTimeout(() => say('c1n'), 55_000); }
        return;
      }
      if (t === 'response.output_audio.delta') {
        if (ECHO > 0 && typeof e.delta === 'string') playout = Buffer.concat([playout, to16(Buffer.from(e.delta, 'base64'))]);
        const r = events.findLast(x => x.type === 'response.created'); if (r && !r.audio) { r.audio = true; log('first-audio'); } return;
      }
      if (/delta$/.test(t)) return;
      if (t === 'response.created') return log('response.created');
      if (t === 'conversation.item.input_audio_transcription.started') { if (turnAt === null) { turnAt = Date.now(); committed = false; } return log('asr.started'); }
      if (t === 'conversation.item.input_audio_transcription.completed') { turnAt = null; return log('asr.completed', {chars: String(e.transcript ?? e.text ?? '').length}); }
      if (t === 'conversation.item.input_audio_transcription.failed') { turnAt = null; return log('asr.failed'); }
      if (t === 'response.function_call_arguments.done') {
        for (const item of e.items ?? [e]) if (item.call_id && !answered.has(item.call_id)) {
          answered.add(item.call_id); const body = JSON.stringify(result(item.name)); log('tool', {name: item.name, resultBytes: Buffer.byteLength(body)});
          setTimeout(() => send({type: 'conversation.item.create', items: [{role: 'tool', call_id: item.call_id, content: [{type: 'input_text', text: body}]}]}), 1_200);
        }
        return;
      }
      if (t === 'response.done' || t === 'response.canceled') return log(t);
      if (t === 'response.output_audio.done') return log('audio.done');
      if (t === 'error') return log('error', {code: e.error?.code ?? e.code});
      if (['input_audio_buffer.committed', 'session.closed'].includes(t)) log(t);
    });
    setTimeout(finish, (seconds + 10) * 1000);
  });
}

// Per question: recognised (and how long after it was said), answered with audio. Per run: turns the service opened and
// never finished within 12 s (the production watchdog's limit), and replies it opened that never said anything.
function summarize(scene, events) {
  const said = events.filter(e => e.type === '> say');
  const out = {summary: true, scene, session: sessionName, echo: ECHO, resultBytes: RESULT_BYTES, fix: FIX || null, commits: events.filter(e => e.type === '> input_audio_buffer.commit').length, setupBytes: events.find(e => e.type === 'session.create')?.bytes};
  out.questions = said.map((x, i) => {
    const next = said[i + 1]?.s ?? Infinity, w = events.filter(e => e.s >= x.s && e.s < next);
    const c = w.find(e => e.type === 'asr.completed'), a = w.find(e => e.type === 'first-audio' && (!c || e.s >= c.s - 0.5));
    return {clip: x.clip, recognisedAfter: c ? +(c.s - x.s).toFixed(2) : null, answered: Boolean(a), tool: w.some(e => e.type === 'tool')};
  });
  let open = null, hung = 0, longest = 0;
  for (const e of events) {
    if (e.type === 'asr.started' && open === null) open = e.s;
    if ((e.type === 'asr.completed' || e.type === 'asr.failed') && open !== null) { longest = Math.max(longest, e.s - open); if (e.s - open > 12) hung += 1; open = null; }
  }
  const end = events.at(-1)?.s ?? 0;
  if (open !== null && end - open > 12) hung += 1;
  out.turns = {started: events.filter(e => e.type === 'asr.started').length, completed: events.filter(e => e.type === 'asr.completed').length,
    failed: events.filter(e => e.type === 'asr.failed').length, openOver12s: hung, longestS: +longest.toFixed(1), openAtEnd: open !== null ? +(end - open).toFixed(1) : null};
  out.silentReplies = events.filter(e => e.type === 'response.created' && !e.audio).length;
  out.errors = events.filter(e => ['error', 'http', 'ws.error'].includes(e.type)).map(e => e.code ?? e.status ?? e.message);
  console.log(JSON.stringify(out));
  return out;
}

for (const s of scenes) await run(s);
