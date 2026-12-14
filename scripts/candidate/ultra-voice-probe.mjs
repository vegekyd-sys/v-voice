// Drives UltraVoiceBridge with real ASR, Ultra and TTS. Invented caller lines, stubbed tools (nothing reaches V's backend).
// Usage (on V, as the Candidate user): node scripts/candidate/ultra-voice-probe.mjs <environment.private.json> <voice dir> [speculateMs=100] [endWindowMs=400]
// Cloud PCM only: synthetic caller speech into the real bridge. It is not a call and not a hardware check.
import {existsSync,readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
const [,, envFile, dir, speculateArg = '100', windowArg = '400'] = process.argv;
const raw = JSON.parse(readFileSync(envFile, 'utf8')); const env = raw.env ?? raw;
const {UltraVoiceBridge, createUltraChat, createUltraSpeech} = await import(dir + '/lab/realtime-direct-tools/ultra-voice-provider.mjs');
const {TOOLS} = await import(dir + '/lab/realtime-direct-tools/tools.mjs');
const {V_FRONTEND_PERSONA} = await import(dir + '/lab/gpt-live-h5/persona.mjs');
const policy = dir + '/lab/realtime-direct-tools/live-dialogue-policy.mjs';
const persona = existsSync(policy) ? (await import(policy)).V_CONVERSATION_PERSONA : V_FRONTEND_PERSONA;
const {V_ONE_VOICE_POLICY} = await import(dir + '/lab/gpt-live-h5/one-voice-policy.mjs');
const {voiceHintRules} = await import(dir + '/lab/gpt-live-h5/board-lesson.mjs');
const {CANVAS_SCRIPT_INSTRUCTIONS} = await import(dir + '/lab/gpt-live-h5/board-cue.mjs');
const {ASSET_SCRIPT_NOTES} = await import(dir + '/lab/gpt-live-h5/board-assets.mjs');
// The hint rules a call with the canvas board and its pictures gives Ultra (server.mjs scriptInstructions).
const boardHintRules = voiceHintRules(CANVAS_SCRIPT_INSTRUCTIONS + ASSET_SCRIPT_NOTES);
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
const tools = [...TOOLS.filter(t => ['web_search', 'memory_search', 'current_time', 'end_call', 'delegate_to_v'].includes(t.name))];
const instructions = `${persona}\n\n${V_ONE_VOICE_POLICY}\n\n你是 V，现在通过语音入口交流。当前上海时间：${new Date().toLocaleString('sv-SE', {timeZone: 'Asia/Shanghai'})}。${context}`;
const log = []; let firstAudio = new Map(), currentTurn = null;
const bridge = new UltraVoiceBridge({instructions, tools, inputSampleRate: 16000,
  onAudio: (pcm, meta) => { if (currentTurn && !currentTurn.firstAudio) currentTurn.firstAudio = now(); },
  onTranscript: (role, text, final) => { if (final) log.push({role, text}); },
  onBoardNotes: notes => { if (!notes.partial) log.push({board: notes}); }, boardHintRules,
  onToolCall: call => { log.push({tool: call.name, args: call.args}); setTimeout(() => {
    bridge.submitToolResult(call.callId, {result: call.name === 'web_search' ? '（虚构搜索结果）明天上海多云，最高十二度，最低五度。' : '（虚构）没有找到相关记忆。'}); }, 700); },
  onResponseDone: () => {}, onClearAudio: (reason) => log.push({clear: reason}),
  onDiagnostic: e => { if (e.stage === 'ultra-turn') log.push({turn: e}); else log.push({diag: e}); },
  onError: e => log.push({error: e.message}), onClose: () => {}},
  {chat: createUltraChat({apiKey: env.VOICE_LESSON_THINK_GATEWAY_API_KEY, effort: 'low'}), speak: createUltraSpeech({apiKey: env.VOLCENGINE_REALTIME_API_KEY}), asrKey: env.VOLCENGINE_ASR_API_KEY,
   speculateMs: Number(speculateArg), endWindowMs: Number(windowArg)});
await bridge.connect();
// PROBE_RESULT=1: a long report back from the backend (invented), told whole the way session.mjs hands it over.
if (process.env.PROBE_RESULT === '1') {
  const report = ['## 两个前提', '- 两天都避开周一：两座博物馆周一闭馆。', '- 西湖游船和雷峰塔要提前一天在网上订票。',
    '## 第一天：断桥 → 白堤 → 孤山 → 雷峰塔', '**08:30** 断桥看晨景，沿白堤走到孤山，约 40 分钟。', '**10:00–11:30 浙江省博物馆孤山馆区**，看河姆渡的陶器。',
    '**12:00** 楼外楼吃午饭，点西湖醋鱼和龙井虾仁。', '**14:00–15:30** 苏堤骑车，6 座桥一路往南。', '**16:30–18:00 雷峰塔**，日落时登塔看西湖。',
    '## 第二天：灵隐寺 → 龙井村 → 河坊街', '**08:00–10:30 灵隐寺和飞来峰**，石窟造像有 300 多尊。', '**11:00** 龙井村喝茶，吃农家菜。',
    '**14:00–16:00 中国茶叶博物馆**，免费，不用预约。', '**18:00** 河坊街和南宋御街逛夜市。', '## 没核到的', '游船当天的班次和票价，要出发前一天再看。'].join('\n');
  bridge.history.push({role: 'user', content: '帮我安排一下杭州两天怎么玩'});
  bridge.adoptBackgroundTool('R1');
  const started = now();
  bridge.completeBackgroundTool('R1', {result: report}, {spokenText: report, displayedFullResult: true, whole: true, shown: true});
  const until = now() + 60000;
  while (now() < until) { bridge.sendAudio(Buffer.alloc(640)); await new Promise(r => setTimeout(r, 20)); }
  bridge.close();
  console.log(JSON.stringify({result: true, reportChars: report.length, ms: Math.round(now() - started)}));
  for (const item of log) console.log(JSON.stringify(item));
  process.exit(0);
}
// As on a call with explains:'speech': no lesson tool, Ultra explains in its own words, with picture hints for the board.
const lines = ['彩虹为什么是弯的？', '复利和单利有什么区别？', '给小朋友讲个小恐龙找妈妈的故事吧', '火车是怎么发展出来的？'];
const pcms = await Promise.all(lines.map(caller));
const silence = Buffer.alloc(640);
const results = [];
for (const [i, pcm] of pcms.entries()) {
  currentTurn = {line: lines[i]};
  for (let o = 0; o < pcm.length; o += 640) { bridge.sendAudio(pcm.subarray(o, o + 640)); await new Promise(r => setTimeout(r, 20)); }
  currentTurn.speechEnd = now();
  const until = now() + 15000;
  while (now() < until) { bridge.sendAudio(silence); await new Promise(r => setTimeout(r, 20)); }
  results.push({line: currentTurn.line, speechEndToFirstAudioMs: currentTurn.firstAudio ? Math.round(currentTurn.firstAudio - currentTurn.speechEnd) : null});
}
bridge.close();
console.log(JSON.stringify({speculateMs: Number(speculateArg), endWindowMs: Number(windowArg), promptChars: instructions.length, results}));
for (const item of log) console.log(JSON.stringify(item));
