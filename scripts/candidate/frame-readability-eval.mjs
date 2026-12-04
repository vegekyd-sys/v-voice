// Can the call's models read what the camera shows, at each frame size? (docs/candidates/frame-detail-20261203.md)
// Material: scripts/candidate/frame-readability-material.py (made up: random codes and invented phrases on a card).
// Run on V as root, with the running voice service's keys read from its environment (never printed):
//   KEY_FROM_PID=<pid> node frame-readability-eval.mjs <material dir> seed|agent|deepseek [variant,...]
// seed  — SeedRealtime itself, as a call sends it: the frame at 2 fps, then the caller's question as speech.
// agent — the backend Agent's image model (Gateway agents.defaults.imageModel, xai/grok-4.6): the lent frame and
//         the question as text, which is how a delegated task sees the camera.
// deepseek — the board's model, which also writes the lessons and is handed the camera picture there (board-director.mjs
//         boardCompletionFromEnv: VOICE_BOARD_API_KEY, deepseek-flash, thinking off), with the same picture and question.
// Prints one JSON line per image and a summary per variant. Audio is counted, not saved.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';

const [dir, target = 'seed', only] = process.argv.slice(2);
const env = process.env.KEY_FROM_PID ? Object.fromEntries(fs.readFileSync(`/proc/${process.env.KEY_FROM_PID}/environ`, 'utf8')
  .split('\0').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) : process.env;
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
  .filter(c => !only || only.split(',').includes(c.variant));
const CONCURRENCY = Number(process.env.CONCURRENCY ?? (target === 'seed' ? 4 : 6));
const QUESTION = '你看一下我手里卡片上的编号和下面那句话，原样读给我。看不清就直接说看不清。';

// Chinese numerals spoken for digits ("二六四") count as digits.
const DIGIT = {零: '0', 〇: '0', 洞: '0', 一: '1', 幺: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9'};
const digits = text => String(text).replace(/[零〇洞一幺二两三四五六七八九]/gu, c => DIGIT[c]).replace(/\D/gu, '');
const han = text => String(text).replace(/[^\p{Script=Han}]/gu, '');
function distance(a, b) {
  const d = Array.from({length: a.length + 1}, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
// Best match of the phrase anywhere in the reply's Chinese (the reply also says other words).
function phraseScore(reply, phrase) {
  const text = han(reply);
  let best = 0;
  for (let i = 0; i <= Math.max(0, text.length - phrase.length + 2); i++)
    for (const len of [phrase.length - 1, phrase.length, phrase.length + 1]) {
      const part = text.slice(i, i + len);
      if (part) best = Math.max(best, 1 - distance(part, phrase) / phrase.length);
    }
  return Math.round(best * 100) / 100;
}
const score = (c, reply) => ({codeRead: digits(reply).includes(c.code), phrase: phraseScore(reply, c.phrase), phraseRead: phraseScore(reply, c.phrase) === 1});

async function askDeepSeek(c) {
  const image = fs.readFileSync(path.join(dir, c.file)).toString('base64');
  const response = await fetch(env.VOICE_BOARD_ENDPOINT ?? 'https://api.deepseek.com/chat/completions', {method: 'POST',
    headers: {authorization: `Bearer ${env.VOICE_BOARD_API_KEY ?? env.DEEPSEEK_API_KEY}`, 'content-type': 'application/json'},
    body: JSON.stringify({model: env.VOICE_BOARD_MODEL ?? 'deepseek-flash', thinking: {type: 'disabled'}, temperature: 0, messages: [{role: 'user', content: [
      {type: 'image_url', image_url: {url: `data:image/jpeg;base64,${image}`}},
      {type: 'text', text: `用户镜头的当前画面（通话中截取的最新一帧）。用户说：${QUESTION}`}]}]}),
    signal: AbortSignal.timeout(60_000)});
  const body = await response.json();
  if (!response.ok) throw Error(`${response.status} ${JSON.stringify(body).slice(0, 200)}`);
  return body.choices?.[0]?.message?.content ?? '';
}

async function askAgent(c) {
  const image = fs.readFileSync(path.join(dir, c.file)).toString('base64');
  const response = await fetch('https://api.x.ai/v1/chat/completions', {method: 'POST',
    headers: {authorization: `Bearer ${env.XAI_API_KEY}`, 'content-type': 'application/json'},
    body: JSON.stringify({model: process.env.AGENT_MODEL ?? 'grok-4.6', temperature: 0, messages: [{role: 'user', content: [
      {type: 'image_url', image_url: {url: `data:image/jpeg;base64,${image}`, detail: 'high'}},
      {type: 'text', text: `用户镜头的当前画面（通话中截取的最新一帧）。用户说：${QUESTION}`}]}]}),
    signal: AbortSignal.timeout(60_000)});
  const body = await response.json();
  if (!response.ok) throw Error(`${response.status} ${JSON.stringify(body).slice(0, 200)}`);
  return body.choices?.[0]?.message?.content ?? '';
}

const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const ask = fs.existsSync(path.join(dir, 'ask16.pcm')) ? fs.readFileSync(path.join(dir, 'ask16.pcm')) : null;
function askSeed(c) {
  const WebSocket = require('ws');
  const image = fs.readFileSync(path.join(dir, c.file)).toString('base64');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://openspeech.bytedance.com/api/v3/realtime', {headers: {'X-Api-Key': env.VOLCENGINE_REALTIME_API_KEY, 'X-Api-Connect-Id': randomUUID()}, maxPayload: 4 << 20});
    const send = m => ws.readyState === 1 && ws.send(JSON.stringify({event_id: randomUUID(), ...m}));
    let text = '', timers = [], speech = Buffer.alloc(0), asked = false, done = false;
    const finish = (error) => { if (done) return; done = true; timers.forEach(t => clearInterval(t)); try { send({type: 'session.close'}); ws.close(); } catch {} error ? reject(error) : resolve(text); };
    timers.push(setTimeout(() => finish(text ? null : Error('timeout')), 30_000));
    ws.on('open', () => send({type: 'session.create', session: {model: '1.3.0.0', instructions: '你是 V，一个语音助手。',
      audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: 'pcm_s16le', rate: 24000}, voice: 'zh_female_xiaohe_jupiter_bigtts'}}, tools: []},
      extension: {video: {frame_format: 'JPEG', frame_rate: 2}, extra: {enable_proactive_speak: false}}}));
    ws.on('message', raw => {
      const e = JSON.parse(raw);
      if (e.type === 'error') return finish(Error(String(e.error?.message ?? e.error?.code).slice(0, 200)));
      if (e.type === 'session.created') {
        const silent = Buffer.alloc(640);
        let next = performance.now();
        timers.push(setInterval(() => { while (performance.now() >= next) { next += 20; const f = speech.subarray(0, 640); speech = speech.subarray(640);
          send({type: 'input_audio_buffer.append', audio: Buffer.concat([f, silent.subarray(f.length)]).toString('base64')}); } }, 10));
        timers.push(setInterval(() => send({type: 'input_image_buffer.append', frame_id: randomUUID(), image}), 500));
        timers.push(setTimeout(() => { asked = true; speech = ask; }, 2000));
      }
      if (e.type === 'response.output_text.delta' && asked) text += e.delta ?? '';
      if (e.type === 'response.done' && asked && text) finish();
    });
    ws.on('error', e => finish(e));
  });
}

const results = [];
const queue = [...manifest];
await Promise.all(Array.from({length: CONCURRENCY}, async () => {
  for (let c; (c = queue.shift());) {
    const started = Date.now();
    let reply = '', error = null;
    for (let attempt = 0; attempt < 2 && !reply; attempt++) {
      try { reply = await (target === 'agent' ? askAgent(c) : target === 'deepseek' ? askDeepSeek(c) : askSeed(c)); error = null; } catch (e) { error = e.message; }
    }
    const row = {target, file: c.file, variant: c.variant, share: c.share, textPx: c.textPx, bytes: c.bytes, ms: Date.now() - started, ...score(c, reply), reply: reply.slice(0, 160), error};
    results.push(row);
    console.log(JSON.stringify(row));
  }
}));
const summary = {};
for (const r of results.filter(r => !r.error)) {
  const k = `${r.variant} ${r.share}`;
  (summary[k] ??= {variant: r.variant, share: r.share, textPx: r.textPx, n: 0, code: 0, phrase: 0, phraseSum: 0});
  const s = summary[k]; s.n++; s.code += r.codeRead; s.phrase += r.phraseRead; s.phraseSum += r.phrase;
}
console.log(JSON.stringify({summary: Object.values(summary).sort((a, b) => a.variant.localeCompare(b.variant) || a.share - b.share), errors: results.filter(r => r.error).length}));
