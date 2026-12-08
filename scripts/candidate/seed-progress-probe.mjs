// Raw probe: can SeedRealtime (1.3.0.0, /api/v3/realtime) say a backend's progress in its own words when it arrives
// as a tool result, or as a text item? No service, no Feishu: one websocket per scene, made-up audio and facts.
// Run on V as root:  KEY_FROM_PID=<pid> SCENE=<name> node seed-progress-probe.mjs <dir with ask.pcm, still.pcm>
// Scenes:
//   late-same   ack the task call at once; 9 s later a second tool item with the SAME call_id carries progress
//   late-new    as late-same, but the progress item carries a NEW call_id the model never made
//   held        no ack: the task call stays open; the caller speaks at 6 s; progress is the call's first result at 12 s
//               (QUIET=1: the caller stays silent instead)
// Result 12/07: only held + QUIET=1 was spoken, in the model's own words; every other scene stayed silent, and in held the
// caller's words canceled the open call. Docs: docs/voice-backend-link.md. TARGET=duplex runs the same against SeedDuplex.
//   user-text   ack at once; 9 s later a user text item (a notice, not the caller) carries progress
//   pair        ack at once; 9 s later an assistant function_call item + its tool output (a check the model "made")
// Prints events (types, ids, sizes) and the model's own text per response (made-up content only).
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const WebSocket = require('ws');
const dir = process.argv[2], scene = process.env.SCENE ?? 'late-same';
const key = process.env.KEY ?? Object.fromEntries(fs.readFileSync(`/proc/${process.env.KEY_FROM_PID}/environ`, 'utf8').split('\0').filter(Boolean)
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])).VOLCENGINE_REALTIME_API_KEY;
const duplex = process.env.TARGET === 'duplex';
const url = duplex ? 'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue' : 'wss://openspeech.bytedance.com/api/v3/realtime';
const headers = {'X-Api-Key': key, 'X-Api-Connect-Id': randomUUID(), ...(duplex ? {'X-Api-Resource-Id': 'volc.speech.dialog'} : {})};
const tools = [
  {type: 'function', name: 'delegate_to_v', description: '把需要多步、较长时间的任务交给后台去做（规划行程、调研、做方案）。后台会陆续回报进度和结果。', parameters: {type: 'object', properties: {question: {type: 'string', description: '完整任务'}}, required: ['question']}},
  {type: 'function', name: 'check_task', description: '查看后台任务现在做到哪了。', parameters: {type: 'object', properties: {}, required: []}},
];
const instructions = '你是 V，一个中文语音助手，在电话里和用户聊天。回答简短口语。复杂、需要较长时间的任务调用 delegate_to_v 交给后台；后台的进度和结果会以工具结果送来，送来时用你自己的话简短告诉用户，一两句，不要照念。';
const PROGRESS = {status: 'working', progress: '已经查好了两天的天气：周六晴、周日小雨；正在比较西湖边和湖滨的三家酒店。', instruction: '这是后台任务的进度，不是最终结果。用你自己的话一两句告诉用户做到哪了，不要说已经做完。'};
const t0 = Date.now(); const at = () => Date.now() - t0;
const log = (type, f = {}) => console.log(JSON.stringify({ms: at(), type, ...f}));
const to16 = pcm => { const n = Math.floor(pcm.length / 6), o = Buffer.alloc(n * 4); for (let g = 0; g < n; g++) { o.writeInt16LE(pcm.readInt16LE(g * 6), g * 4); o.writeInt16LE(Math.round((pcm.readInt16LE(g * 6 + 2) + pcm.readInt16LE(g * 6 + 4)) / 2), g * 4 + 2); } return o; };
const clip = name => { try { return to16(fs.readFileSync(path.join(dir, name + '.pcm'))); } catch { return null; } };
const clips = {ask: clip('ask'), still: clip('still')};
const ws = new WebSocket(url, {headers, maxPayload: 8 << 20, perMessageDeflate: false});
const send = m => { if (ws.readyState !== 1) return; ws.send(JSON.stringify({event_id: `event_${randomUUID()}`, ...m})); if (m.type !== 'input_audio_buffer.append') log('> ' + m.type, m.items ? {items: m.items.map(i => ({role: i.role, type: i.type, name: i.name, call: i.call_id ? String(i.call_id).slice(-6) : undefined}))} : {}); };
const texts = {}, audio = {}, seen = {};
let taskCall = null, speech = null, queue = Buffer.alloc(0), progressAt = null;
const speak = name => { if (clips[name]) queue = Buffer.concat([queue, clips[name]]); };
const toolItem = (callId, body) => ({role: 'tool', call_id: callId, content: [{type: 'input_text', text: JSON.stringify(body)}]});
function deliverProgress() {
  progressAt = at(); log('progress-sent', {scene});
  if (scene === 'late-same') send({type: 'conversation.item.create', items: [toolItem(taskCall, PROGRESS)]});
  else if (scene === 'late-new') send({type: 'conversation.item.create', items: [toolItem('call_' + randomUUID().slice(0, 12), PROGRESS)]});
  else if (scene === 'user-text') send({type: 'conversation.item.create', items: [{role: 'user', content: [{type: 'input_text', text: '（后台进度通知，不是用户说话）' + PROGRESS.progress + ' 用你自己的话一两句告诉用户做到哪了。'}]}]});
  else if (scene === 'pair') { const id = 'call_' + randomUUID().slice(0, 12); send({type: 'conversation.item.create', items: [{type: 'function_call', role: 'assistant', name: 'check_task', call_id: id, arguments: '{}'}, toolItem(id, PROGRESS)]}); }
  else if (scene === 'held') send({type: 'conversation.item.create', items: [toolItem(taskCall, PROGRESS)]});
}
ws.on('unexpected-response', (_q, r) => { log('http', {status: r.statusCode}); process.exit(2); });
ws.on('error', e => log('ws.error', {message: e.message}));
ws.on('close', code => { log('ws.close', {code}); done(); });
ws.on('open', () => {
  log('open', {scene, target: duplex ? 'duplex' : 'realtime'});
  send({type: 'session.create', session: {model: duplex ? '1.2.6.1' : '1.3.0.0', instructions,
    audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: duplex ? 'pcm' : 'pcm_s16le', rate: 24000}, voice: duplex ? 'zh_female_xiaohe_uranus_bigtts' : 'zh_female_xiaohe_jupiter_bigtts'}}, tools},
    ...(duplex ? {} : {extension: {extra: {enable_proactive_speak: false}}})});
});
ws.on('message', raw => {
  let e; try { e = JSON.parse(raw); } catch { return; }
  const t = e.type; seen[t] = (seen[t] ?? 0) + 1;
  const id = e.response_id ?? e.question_id ?? '-';
  if (t === 'response.output_audio.delta') { audio[id] = (audio[id] ?? 0) + Buffer.from(e.delta ?? '', 'base64').length; return; }
  if (/output_(?:audio_)?(?:text|transcript)\.delta$/.test(t)) { texts[id] = (texts[id] ?? '') + (e.delta ?? ''); return; }
  if (/delta$/.test(t)) return;
  const extra = {};
  if (t === 'error') Object.assign(extra, {code: e.error?.code ?? e.code, message: String(e.error?.message ?? e.message ?? '').slice(0, 200)});
  if (/(?:text|transcript)\.done$/.test(t)) extra.text = String(e.text ?? e.transcript ?? texts[id] ?? '').slice(0, 200);
  if (t === 'conversation.item.input_audio_transcription.completed') extra.heard = String(e.transcript ?? '').slice(0, 80);
  if (t === 'response.function_call_arguments.done') extra.calls = (e.items ?? [e]).map(i => ({name: i.name, call: String(i.call_id ?? '').slice(-6)}));
  if (t === 'response.done') { extra.audioMs = Math.round((audio[id] ?? 0) / 48); extra.text = (texts[id] ?? '').slice(0, 200); if (progressAt != null) extra.afterProgressMs = at() - progressAt; }
  log('< ' + t, {id: String(id).slice(-6), ...extra});
  if (t === 'session.created' && !speech) start();
  if (t === 'response.function_call_arguments.done') for (const item of e.items ?? [e]) {
    if (!item.call_id) continue;
    if (item.name === 'delegate_to_v' && !taskCall) {
      taskCall = item.call_id;
      if (scene === 'held') { if (!process.env.QUIET) setTimeout(() => { log('say still (task call open)'); speak('still'); }, 6000); setTimeout(deliverProgress, 12000); }
      else { setTimeout(() => send({type: 'conversation.item.create', items: [toolItem(taskCall, {accepted: true, status: 'working', instruction: '只用一句短话确认已开始，进度和结果稍后送来。'})]}), 300); setTimeout(deliverProgress, 9000); }
    } else if (item.name === 'check_task') setTimeout(() => send({type: 'conversation.item.create', items: [toolItem(item.call_id, PROGRESS)]}), 300);
    else if (item.name === 'delegate_to_v') setTimeout(() => send({type: 'conversation.item.create', items: [toolItem(item.call_id, {accepted: false, reason: '已经有任务在做'})]}), 300);
  }
});
function start() {
  speech = setInterval(() => { const n = 640; const chunk = queue.length ? queue.subarray(0, n) : Buffer.alloc(n); queue = queue.subarray(Math.min(n, queue.length)); send({type: 'input_audio_buffer.append', audio: Buffer.concat([chunk, Buffer.alloc(n - chunk.length)]).toString('base64')}); }, 20);
  setTimeout(() => { log('say ask'); speak('ask'); }, 1500);
  setTimeout(() => send({type: 'session.close'}), 42000);
  setTimeout(() => ws.close(), 45000);
}
function done() { console.log(JSON.stringify({summary: true, scene, taskCall: Boolean(taskCall), seen})); process.exit(0); }
setTimeout(() => { log('timeout'); done(); }, 55000);
