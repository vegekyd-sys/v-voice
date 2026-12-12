// Drives UltraVoiceBridge with real ASR, Ultra and TTS. Invented caller lines, stubbed tools (nothing reaches V's backend).
// Usage (on V, as the Candidate user): node scripts/candidate/ultra-voice-probe.mjs <environment.private.json> <voice dir> [speculateMs=100] [endWindowMs=400]
// Cloud PCM only: synthetic caller speech into the real bridge. It is not a call and not a hardware check.
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
const [,, envFile, dir, speculateArg = '100', windowArg = '400'] = process.argv;
const raw = JSON.parse(readFileSync(envFile, 'utf8')); const env = raw.env ?? raw;
const {UltraVoiceBridge, createUltraChat, createUltraSpeech} = await import(dir + '/lab/realtime-direct-tools/ultra-voice-provider.mjs');
const {TOOLS, THINK_TOOL, THINK_ROUTING} = await import(dir + '/lab/realtime-direct-tools/tools.mjs');
const {V_FRONTEND_PERSONA} = await import(dir + '/lab/gpt-live-h5/persona.mjs');
const {V_ONE_VOICE_POLICY} = await import(dir + '/lab/gpt-live-h5/one-voice-policy.mjs');
const now = () => performance.now();
async function caller(text) {
  const r = await fetch('https://openspeech.bytedance.com/api/v3/tts/unidirectional', {method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Api-Key': env.VOLCENGINE_REALTIME_API_KEY, 'X-Api-Resource-Id': 'seed-tts-2.0', 'X-Api-Request-Id': randomUUID()},
    body: JSON.stringify({user: {uid: 'probe'}, req_params: {text, speaker: 'zh_male_m191_uranus_bigtts', audio_params: {format: 'pcm', sample_rate: 16000}}})});
  const chunks = []; for (const line of (await r.text()).split('\n')) { if (!line.trim()) continue; const f = JSON.parse(line); if (f.data) chunks.push(Buffer.from(f.data, 'base64')); }
  const pcm = Buffer.concat(chunks);
  let last = 0; for (let o = 0; o + 640 <= pcm.length; o += 640) { let e = 0; for (let k = o; k < o + 640; k += 2) e += Math.abs(pcm.readInt16LE(k)); if (e / 320 > 300) last = o + 640; }
  return pcm.subarray(0, last);
}
// Invented background, about the size of a real call's context.
const context = '\n\n# 这个会话之前的记录（虚构示例）\n' + Array.from({length: 60}, (_, i) => `用户：我们第${i + 1}个版本的语音延迟还是有点高，你觉得问题在哪里？\nV：可能是识别结束得太晚，也可能是模型首字慢，我们可以分开量一下。`).join('\n');
const tools = [...TOOLS.filter(t => ['web_search', 'memory_search', 'current_time', 'end_call', 'delegate_to_v'].includes(t.name)), THINK_TOOL];
const instructions = `${V_FRONTEND_PERSONA}\n\n${V_ONE_VOICE_POLICY}\n\n你是 V，现在通过语音入口交流。当前上海时间：${new Date().toLocaleString('sv-SE', {timeZone: 'Asia/Shanghai'})}。\n${THINK_ROUTING}${context}`;
const log = []; let firstAudio = new Map(), currentTurn = null;
const bridge = new UltraVoiceBridge({instructions, tools, inputSampleRate: 16000,
  onAudio: (pcm, meta) => { if (currentTurn && !currentTurn.firstAudio) currentTurn.firstAudio = now(); },
  onTranscript: (role, text, final) => { if (final) log.push({role, text}); },
  onToolCall: call => { log.push({tool: call.name, args: call.args}); setTimeout(() => {
    if (call.name === 'explain_on_board') { bridge.beginBackgroundTool(call.callId, call.args.topic); setTimeout(() => bridge.completeBackgroundTool(call.callId, {result: '（虚构讲稿）先说结论：可以分两步走。第一步把识别的结束窗口缩短，第二步让模型在半句话上先开始想。'}, {spokenText: '先说结论：可以分两步走。第一步把识别的结束窗口缩短，第二步让模型在半句话上先开始想。', script: true}), 2500); }
    else bridge.submitToolResult(call.callId, {result: call.name === 'web_search' ? '（虚构搜索结果）明天上海多云，最高十二度，最低五度。' : '（虚构）没有找到相关记忆。'}); }, 700); },
  onResponseDone: () => {}, onClearAudio: (reason) => log.push({clear: reason}),
  onDiagnostic: e => { if (e.stage === 'ultra-turn') log.push({turn: e}); else log.push({diag: e}); },
  onError: e => log.push({error: e.message}), onClose: () => {}},
  {chat: createUltraChat({apiKey: env.VOICE_LESSON_THINK_GATEWAY_API_KEY, effort: 'low'}), speak: createUltraSpeech({apiKey: env.VOLCENGINE_REALTIME_API_KEY}), asrKey: env.VOLCENGINE_ASR_API_KEY,
   speculateMs: Number(speculateArg), endWindowMs: Number(windowArg)});
await bridge.connect();
const lines = ['你好呀，你今天过得怎么样？', '明天上海天气怎么样？', '你觉得我们下周的发布要不要推迟一点？'];
const pcms = await Promise.all(lines.map(caller));
const silence = Buffer.alloc(640);
const results = [];
for (const [i, pcm] of pcms.entries()) {
  currentTurn = {line: lines[i]};
  for (let o = 0; o < pcm.length; o += 640) { bridge.sendAudio(pcm.subarray(o, o + 640)); await new Promise(r => setTimeout(r, 20)); }
  currentTurn.speechEnd = now();
  const until = now() + 9000;
  while (now() < until) { bridge.sendAudio(silence); await new Promise(r => setTimeout(r, 20)); }
  results.push({line: currentTurn.line, speechEndToFirstAudioMs: currentTurn.firstAudio ? Math.round(currentTurn.firstAudio - currentTurn.speechEnd) : null});
}
bridge.close();
console.log(JSON.stringify({speculateMs: Number(speculateArg), endWindowMs: Number(windowArg), promptChars: instructions.length, results}));
for (const item of log) console.log(JSON.stringify(item));
