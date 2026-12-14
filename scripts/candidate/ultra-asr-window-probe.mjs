// ASR end-of-turn timing with different end windows (end_window_size). Invented sentences only.
// Usage (on V): node scripts/candidate/ultra-asr-window-probe.mjs <environment.private.json> <voice dir>
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
const [,, envFile, voiceDir] = process.argv;
const raw = JSON.parse(readFileSync(envFile, 'utf8')); const env = raw.env ?? raw;
const {encodeAsrFrame, decodeAsrFrame, ASR_URL, ASR_RESOURCE} = await import(voiceDir + '/lab/volc-speaker/volc-asr.mjs');
const {WebSocket} = await import(voiceDir + '/node_modules/ws/wrapper.mjs');
const now = () => performance.now();
async function tts(text) {
  const r = await fetch('https://openspeech.bytedance.com/api/v3/tts/unidirectional', {method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Api-Key': env.VOLCENGINE_REALTIME_API_KEY, 'X-Api-Resource-Id': 'seed-tts-2.0', 'X-Api-Request-Id': randomUUID()},
    body: JSON.stringify({user: {uid: 'probe'}, req_params: {text, speaker: 'zh_male_m191_uranus_bigtts', audio_params: {format: 'pcm', sample_rate: 16000}}})});
  const chunks = []; for (const line of (await r.text()).split('\n')) { if (!line.trim()) continue; const f = JSON.parse(line); if (f.data) chunks.push(Buffer.from(f.data, 'base64')); }
  return Buffer.concat(chunks);
}
async function run(pcm, extra) {
  let lastVoiced = 0; for (let o = 0; o + 640 <= pcm.length; o += 640) { let e = 0; for (let k = o; k < o + 640; k += 2) e += Math.abs(pcm.readInt16LE(k)); if (e / 320 > 300) lastVoiced = o + 640; }
  const audio = Buffer.concat([pcm.subarray(0, lastVoiced), Buffer.alloc(32000 * 3)]);
  const id = randomUUID();
  const ws = new WebSocket(ASR_URL, {headers: {'X-Api-Key': env.VOLCENGINE_ASR_API_KEY, 'X-Api-Resource-Id': ASR_RESOURCE, 'X-Api-Request-Id': id, 'X-Api-Connect-Id': id}});
  let ready, sentEnd = null, definite = null, finalText = '', partials = [];
  const readyP = new Promise(r => ready = r);
  ws.on('open', () => ws.send(encodeAsrFrame(1, {user: {uid: 'probe'}, audio: {format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1},
    request: {model_name: 'bigmodel', enable_itn: true, enable_punc: true, show_utterances: true, enable_nonstream: true, ...extra}}, {json: true})));
  ws.on('message', d => { const e = decodeAsrFrame(d); if (e.type === 9 && !e.body?.result) ready();
    if (e.body?.code && e.body.code !== 20000000) { console.log('err', JSON.stringify(e.body).slice(0, 300)); }
    for (const u of e.body?.result?.utterances ?? []) { if (u.definite) { if (!definite) { definite = now(); finalText = u.text; } } else if (u.text) partials.push({at: now(), text: u.text}); } ready(); });
  await readyP;
  for (let o = 0; o < audio.length && !definite; o += 640) { ws.send(encodeAsrFrame(2, audio.subarray(o, o + 640))); if (o + 640 >= lastVoiced) sentEnd ??= now(); await new Promise(r => setTimeout(r, 20)); }
  ws.close();
  const strip = s => s.replace(/[\p{P}\s]/gu, '');
  const settled = partials.find(p => strip(p.text) === strip(finalText) && p.at >= (sentEnd ?? 0) - 1500);
  return {extra, definiteAfterEndMs: definite ? Math.round(definite - sentEnd) : null, partialAlreadyFinalMs: settled ? Math.round(settled.at - sentEnd) : null, finalText};
}
const sentences = ['你觉得我们下周的发布要不要推迟一点？', '那个语音延迟到底卡在哪一步了', '明天上午十点帮我留出一个小时'];
const pcms = await Promise.all(sentences.map(tts));
for (const extra of [{}, {end_window_size: 600}, {end_window_size: 400}, {end_window_size: 300}]) for (const pcm of pcms) console.log(JSON.stringify(await run(pcm, extra)));
