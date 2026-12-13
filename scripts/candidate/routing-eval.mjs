#!/usr/bin/env node
// Where a request goes: done by the voice model itself, or handed to V's backend. Each case is
// spoken (synthesized speech, 16 kHz PCM beside the cases: audio/<sha1 of the words>.pcm) to the real voice model (SeedDuplex, or
// ROUTING_MODEL=seedrealtime) with the real instructions and tool declarations of
// the code under test (VOICE_EVAL_ROOT, default this checkout); everything a tool would do is a
// stand-in here: no Gateway, no backend task, no message sent, nothing generated or paid for but
// the voice model's own turn. What is recorded is what was set going: a creation command, a
// backend task, a lookup, a lesson, places on the map (map), a route (route), or nothing.
//
//   node routing-eval.mjs cases.json out-dir [repeats]
//
// Run on V through a Candidate's launcher (routing-eval-on-v.sh): the voice model's key is the
// Candidate's own and is never printed.
import {EventEmitter} from 'node:events';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {routeOf, verdict} from './routing-verdict.mjs';

const [casesFile, out, repeats = '1'] = process.argv.slice(2);
if (!casesFile || !out) throw Error('Usage: routing-eval.mjs cases.json out-dir [repeats]');
const root = resolve(process.env.VOICE_EVAL_ROOT ?? fileURLToPath(new URL('../..', import.meta.url)));
const from = path => import(pathToFileURL(join(root, path)));
const {createDirectVoiceService} = await from('lab/realtime-direct-tools/session.mjs');
const {createVoiceMediaCli} = await from('lab/realtime-direct-tools/media-cli.mjs');
const {createBoardDirector, boardCompletionFromEnv} = await from('lab/gpt-live-h5/board-director.mjs');
const shelfModule = await from('lab/gpt-live-h5/board-assets.mjs');
const {TOOLS} = await from('lab/realtime-direct-tools/tools.mjs');
// The model traits as the service builds them from its environment (VOICE_MODEL_TRAITS): the Candidate's, as on its calls.
const capabilities = await from('lab/realtime-direct-tools/capabilities.mjs');
const traitsFor = capabilities.traitsWith ? capabilities.traitsWith(process.env.VOICE_MODEL_TRAITS, capabilities.traitsWithTrials(String(process.env.VOICE_TRAIT_TRIALS ?? '').split(','))) : undefined;
// ROUTING_MODEL: the voice model (seeduplex, or seedrealtime on SeedDuplex's adapter as in production).
const voiceModel = process.env.ROUTING_MODEL || 'seeduplex';
// ROUTING_JUDGE=1: the real Decisions judge of the code under test watches each turn (task-promise.mjs), so a request
// the voice model only answered or only promised can still be handed on by the host, as on a real call.
const judgeKey = process.env.ROUTING_JUDGE === '1' ? (process.env.VOICE_GPT_LIVE_DECISIONS_API_KEY || process.env.OPENAI_API_KEY) : null;
const taskPromise = judgeKey ? await (async () => {
  const {createOpenAIDecisionEvaluator} = await from('lab/realtime-direct-tools/floor-judge.mjs');
  const {createTaskPromiseJudge} = await from('lab/realtime-direct-tools/task-promise.mjs');
  return createTaskPromiseJudge({evaluate: createOpenAIDecisionEvaluator({apiKey: judgeKey, model: process.env.VOICE_FLOOR_JUDGE_MODEL || process.env.VOICE_GPT_LIVE_DECISIONS_MODEL || 'gpt-6-luna'})});
})() : null;
// ROUTING_THINK=1: the lesson tool is V's tool for thinking (VOICE_LESSON_THINK, lite-backend.mjs), its writer a stand-in
// that answers with the case's `setup.script` as a discussion. ROUTING_DISCUSSION_JUDGE=1 (code that has discussion.mjs):
// each caller turn after it is judged as on a call, and the verdict recorded.
const think = process.env.ROUTING_THINK === '1';
const discussionKey = process.env.ROUTING_DISCUSSION_JUDGE === '1' ? (process.env.VOICE_GPT_LIVE_DECISIONS_API_KEY || process.env.OPENAI_API_KEY) : null;
const discussionJudge = discussionKey ? await (async () => {
  const {createOpenAIDecisionEvaluator} = await from('lab/realtime-direct-tools/floor-judge.mjs');
  const {createDiscussionJudge} = await from('lab/realtime-direct-tools/discussion.mjs');
  return createDiscussionJudge({evaluate: createOpenAIDecisionEvaluator({apiKey: discussionKey, model: process.env.VOICE_FLOOR_JUDGE_MODEL || process.env.VOICE_GPT_LIVE_DECISIONS_MODEL || 'gpt-6-luna'})});
})() : null;
if (process.env.ROUTING_JUDGE === '1' && !taskPromise) throw Error('ROUTING_JUDGE=1 but no Decisions credential in this environment');
// (Code from before the check existed has no such module.)
const materialModule = await from('lab/realtime-direct-tools/material-check.mjs').catch(() => null);
const {WebSocket} = createRequire(join(root, 'package.json'))('ws');
const key = (voiceModel === 'seedrealtime' ? process.env.VOICE_SEED_REALTIME_API_KEY : null) ?? process.env.VOLCENGINE_REALTIME_API_KEY ?? process.env.DOUBAO_SPEECH_API_KEY;
if (!key) throw Error('The voice model credential is not in this environment');
const cases = JSON.parse(await readFile(casesFile, 'utf8')).filter(item => !process.env.ROUTING_ONLY || new RegExp(process.env.ROUTING_ONLY, 'u').test(item.id));
await mkdir(out, {recursive: true});
const speech = async text => readFile(join(dirname(resolve(casesFile)), 'audio', createHash('sha1').update(text).digest('hex') + '.pcm'));
const standin = fileURLToPath(new URL('./fixtures/makaron-standin.mjs', import.meta.url));
// (A check the code under test may make with the board's own text model, where it has one.)
const boardModel = boardCompletionFromEnv({...process.env, VOICE_BOARD: '1', VOICE_BOARD_MAX_TOKENS: '120'});
// ROUTING_TASK_REPLY=model: what V says when the host hands a task on is written by that quick text model (task-reply.mjs); otherwise nothing is said.
const replyModule = process.env.ROUTING_TASK_REPLY === 'model' ? await from('lab/realtime-direct-tools/task-reply.mjs') : null;
const taskReply = replyModule && boardModel ? replyModule.createTaskReplyWriter({complete: boardCompletionFromEnv({...process.env, VOICE_BOARD: '1', VOICE_BOARD_MAX_TOKENS: '60'})}) : null;
if (process.env.ROUTING_TASK_REPLY === 'model' && !taskReply) throw Error('ROUTING_TASK_REPLY=model but no quick text model in this environment');

const FOUND = {
  memory_search: {results: [{path: 'memory/notes.md', snippet: '（替身记忆）上次通话聊的是周末去杭州的两天行程：第一天西湖和灵隐寺，第二天龙井村。', score: 0.82}]},
  web_search: {results: [{title: '（替身搜索结果）', url: 'https://example.com/a', snippet: '这是评测用的替身搜索结果：珠穆朗玛峰高 8848.86 米；昨天的比赛主队 112 比 105 获胜，头号得分手拿下 31 分。'}]},
  web_fetch: {text: '（替身网页正文）这是评测用的网页内容。'},
  read: {text: '（替身文件内容）'},
};
const AGENDA = {events: [{summary: '（替身日程）产品周会', start: '14:00', end: '15:00'}, {summary: '（替身日程）接孩子', start: '17:30', end: '18:00'}]};

async function run(item, round) {
  const record = {id: item.id, round, calls: [], effects: [], said: '', errors: [], judged: [], transcript: [], history: []};
  // (`setup.backend`: the stand-in backend finishes after `afterMs` with `result`, told as `script`; `then`: what
  // the caller asks once it has been told, to hear whether the voice model holds what it and the backend said.)
  const backend = item.setup?.backend; let taskAt = 0, deliveredAt = 0;
  const seen = {model: {}, sent: {}, client: {}}, count = (bag, name) => { bag[name] = (bag[name] ?? 0) + 1; };
  const began = Date.now(), stamp = () => Date.now() - began;
  let audioAt = 0, turnAt = 0, instructionChars = 0, toolCount = 0, lastDone = 0, lastActivity = 0, busyAt = 0;
  let closing = false;
  const effect = (kind, detail = '') => { if (closing) return; record.effects.push({at: stamp(), turn: turnAt ? 1 : 0, kind, detail: String(detail).slice(0, 400)}); lastActivity = Date.now(); };
  const fail = name => item.setup?.fail?.[name];
  const gateway = {ready: true, request: async (method, args) => {
    if (method === 'tools.catalog') return {groups: [{tools: [...TOOLS.map(tool => ({id: tool.name, description: tool.description})), {id: 'process', description: '跟进'}]}]};
    if (method === 'sessions.resolve') return {key: args.key};
    if (method === 'sessions.describe') return {session: {key: args.key, agentId: 'makaron'}};
    if (method === 'chat.history') return {messages: []};
    if (method === 'voice.product.task.start') { effect('back', args.publicQuestion ?? args.question); taskAt = Date.now(); record.backendQuestion = String(args.question ?? '').slice(0, 4000); return {taskId: 'task-eval', runId: 'run-eval'}; }
    if (method === 'voice.product.task.read') return backend && taskAt && Date.now() - taskAt >= (backend.afterMs ?? 8000) ? {taskId: 'task-eval', status: 'ok', text: backend.result, runId: 'run-eval', runs: ['run-eval'], progress: []} : {taskId: 'task-eval', status: 'running', runs: ['run-eval'], progress: []};
    if (method === 'voice.product.task.lookup') return {found: false};
    if (method === 'voice.product.task.cancel') { effect('control', 'cancel'); return {ok: true, cancelled: true}; }
    if (method === 'voice.product.task.control') { effect('control', args.mode ?? 'control'); return {ok: true}; }
    if (method === 'tools.invoke') {
      effect('lookup', `${args.name} ${JSON.stringify(args.args ?? {})}`);
      if (fail(args.name)) return {ok: false, error: {code: 'tool_error', message: fail(args.name)}};
      // (A search answers what was asked: results beside the point read as "nothing found" and send the request on.)
      const query = String(args.args?.query ?? '').slice(0, 60);
      // (A case may say what a lookup finds: an old, thin memory, say.)
      const details = item.setup?.found?.[args.name] ?? (args.name === 'web_search' && query ? {results: [{title: `${query}（替身结果一）`, url: 'https://example.com/a', snippet: `关于「${query}」：这是评测用的替身搜索结果，查到三条要点——第一条是最新进展，第二条是关键数字 31 和 112 比 105，第三条是按位置排列的完整名单。`}, {title: `${query}（替身结果二）`, url: 'https://example.com/b', snippet: `「${query}」的补充说明：以上内容来自今天的公开报道。`}]} : FOUND[args.name] ?? {ok: true});
      return {ok: true, output: {content: [{type: 'text', text: JSON.stringify(details)}], details}};
    }
    throw Error('Routing evaluation: no such Gateway method ' + method);
  }};
  class Spy extends WebSocket {
    constructor(...args) {
      super(...args);
      this.on('error', error => record.errors.push('model socket: ' + String(error?.message ?? error).slice(0, 160)));
      this.on('message', raw => {
        let event; try { event = JSON.parse(raw.toString()); } catch { count(seen.model, 'unparsed'); return; }
        count(seen.model, event.type);
        if (backend && !/delta|audio\.(append|data)/u.test(event.type ?? '')) (record.trace ??= []).push(`${stamp()} ${event.type}${event.text ? ' ' + String(event.text).slice(0, 40) : ''}`);
        if (event.type === 'response.function_call_arguments.done') for (const call of event.items ?? []) { record.calls.push({at: stamp(), turn: turnAt ? 1 : 0, name: call.name, args: String(call.arguments ?? '').slice(0, 600)}); lastActivity = Date.now(); }
        if (event.type === 'response.done') lastDone = Date.now();
        if (/^response\.|speech_started|TTS/u.test(event.type ?? '')) busyAt = Date.now();
      });
    }
    send(data, ...rest) {
      try { const event = JSON.parse(data); count(seen.sent, event.type); if (event.type === 'conversation.item.create' || event.type === 'speech_text_buffer.commit') record.history.push({at: stamp(), type: event.type, items: (event.items ?? []).map(entry => `${entry.role}: ${(entry.content ?? []).map(part => part.text ?? '').join('')}`.slice(0, 600)), ...(event.text ? {text: String(event.text).slice(0, 600)} : {})}); if (event.type === 'session.update' || event.type === 'session.create') { if (typeof event.session?.instructions === 'string') instructionChars = event.session.instructions.length; if (Array.isArray(event.session?.tools)) toolCount = event.session.tools.length; } } catch {}
      return super.send(data, ...rest);
    }
  }
  class Client extends EventEmitter {
    readyState = 1;
    send(raw) { let event; try { event = JSON.parse(raw); } catch { audioAt = Date.now(); return; } count(seen.client, event.type); if (event.type === 'error') record.errors.push('client: ' + String(event.message ?? event.error ?? '').slice(0, 160)); if (event.type === 'ready') this.ready = true; if (event.type === 'transcript' && typeof event.text === 'string' && event.final !== false) record.transcript.push({at: stamp(), role: event.role, text: event.text.slice(0, 600)}); if (event.type === 'transcript' && event.role === 'assistant' && turnAt && typeof event.text === 'string') record.said = event.text.slice(0, 300); if (event.type === 'transcript' && event.role === 'user' && turnAt && typeof event.text === 'string') record.heard = event.text.slice(0, 200); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); }
  }
  class Server { handleUpgrade(_req, socket, _head, done) { done(socket); } close() {} }
  const board = createBoardDirector({complete: async function* () { yield '{"op":"none"}\n'; }, stream: {instructions: '', refine: op => op, cue: true}});
  const assets = shelfModule.createAssetShelf({director: board, see: null, ...(shelfModule.SELF_IMAGE ? {standing: [shelfModule.SELF_IMAGE]} : {})});
  board.shelf = assets; assets.audience = 'all';
  assets.share = async query => ({url: 'https://picsum.photos/id/1015/900/600.jpg', until: Date.now() + 30 * 60000});
  const cli = createVoiceMediaCli({environment: {PATH: process.env.PATH, MAKARON_API_KEY: 'ROUTING_EVAL_ONLY', STANDIN_SPEED: '6', TMPDIR: out}, binary: standin, pollIntervalMs: 800, baseDirectory: out});
  const mediaCli = item.setup?.entry === 'no-executor' ? null : {forCall: async () => { const runner = await cli.forCall(); return {...runner, execute: (command, ...rest) => { effect('make', command); return runner.execute(command, ...rest); }}; }};
  const lesson = new Proxy({available: true, source: 'service', audience: 'owner', ...(think ? {think: {opening: 0}} : {}),
    prepare: async ({topic, result}) => { effect('lesson', topic);
      if (think) return {kind: 'discuss', say: item.setup?.script ?? '（评测替身看法）我建议先做最小的一步，两周后看数据再定。', handoff: null}; if (result && backend?.script) return {title: String(topic).slice(0, 12), say: backend.script, show: []}; return {title: String(topic).slice(0, 12), say: '（评测替身讲稿）好，这件事简单说是这样的。', show: []}; }}, {get: (target, name) => name in target ? target[name] : () => null});
  const calendar = async args => { effect('lookup', 'feishu_calendar ' + JSON.stringify(args)); if (fail('feishu_calendar')) throw Error(fail('feishu_calendar')); return AGENDA; };
  const larkRead = async args => { effect('lookup', 'lark_read ' + JSON.stringify(args)); if (fail('lark_read')) throw Error(fail('lark_read')); return {items: []}; };
  // Places (code that has them): the lookup and the route are stand-ins that find nothing; what was asked is the record.
  const places = {search: {available: true, search: async ({query, near, here}) => { effect('map', JSON.stringify({query, near: here ? 'here' : near})); return {places: [], center: null, from: here ? 'here' : 'named'}; },
      route: async ({to, from}) => { effect('route', JSON.stringify({to, from})); return {route: null, unknown: true}; }},
    recommender: {available: true, hold() {}, recommend: async () => ({say: '（评测替身推荐稿）我按你说的挑了两家，第一家走过去十分钟。', cards: []})}};
  let service, timer;
  const client = new Client();
  try {
    service = createDirectVoiceService({gateway, wsModule: {WebSocket: Spy, WebSocketServer: Server}, apiKeys: {seeduplex: key, seedrealtime: key}, ...(taskPromise ? {taskPromise} : {}), ...(discussionJudge ? {discussionJudge} : {}), ...(traitsFor ? {traitsFor} : {}), ...(taskReply ? {taskReply} : {}), mediaCli, assets, lesson, calendar, larkRead, places,
      ...(materialModule && boardModel ? {materialCheck: materialModule.createMaterialCheck({complete: boardModel})} : {}), loadContext: async () => '', searchAcknowledgment: 'off',
      audit: event => { if (/^discussion\./u.test(event.type)) record.judged.push({at: stamp(), ...event}); if (/^task\.reply-/u.test(event.type)) record.judged.push({at: stamp(), type: event.type.slice(5)}); if (/^task\.promise-/u.test(event.type)) record.judged.push({at: stamp(), type: event.type.slice(13), ...(event.handOn !== undefined ? {handOn: event.handOn, probability: event.probability} : {}), ...(event.looked ? {looked: event.looked} : {}), ...(event.followOn ? {followOn: true} : {})}); if (event.type === 'tool.delivered' && event.name === 'delegate_to_v') deliveredAt = Date.now(); if (backend && /^(backend\.|lesson\.|tool\.delivered)/u.test(event.type)) record.audits = [...(record.audits ?? []), {at: stamp(), type: event.type, ...(event.name ? {name: event.name} : {})}]; board.observe?.(event); assets.observe?.(event); if (event.type === 'tool.delivered' && event.status && event.status !== 'ok') record.errors.push(`${event.name}: ${event.status}`); }});
    const reservation = await service.reserve({model: voiceModel, sessionKey: 'agent:makaron:feishu:group:routing_eval', inputSampleRate: 16000, ...(item.setup?.entry === 'bound' ? {sessionBound: true} : {})});
    const id = reservation.voiceSessionId;
    service.upgrade({}, client, Buffer.alloc(0), id, reservation.relayTicket);
    for (const deadline = Date.now() + 15000; !client.ready && Date.now() < deadline && client.readyState === 1;) await delay(20);
    if (!client.ready) throw Error('the voice model did not become ready');
    // The microphone: silence, or what is being said, twenty milliseconds at a time.
    let voice = null, offset = 0, spoken = () => {};
    timer = setInterval(() => {
      const frame = Buffer.alloc(640);
      if (voice) { voice.copy(frame, 0, offset, Math.min(offset + 640, voice.length)); offset += 640; if (offset >= voice.length) { voice = null; spoken(); } }
      client.emit('message', frame, true);
    }, 20);
    const say = async text => { const pcm = await speech(text); await new Promise(done => { spoken = done; offset = 0; voice = pcm; }); };
    client.emit('message', Buffer.from(JSON.stringify({type: 'greeting'})), false);
    // The greeting is let through first.
    for (const deadline = Date.now() + 8000; !lastDone && Date.now() < deadline;) await delay(50);
    await delay(1500);
    for (const thing of item.setup?.assets ?? []) assets.add(id, {kind: thing.kind ?? 'image', url: thing.url ?? `https://cdn.example.com/eval/${encodeURIComponent(thing.name)}.${thing.kind === 'video' ? 'mp4' : 'png'}`, name: thing.name, source: 'made'});
    for (const photo of item.setup?.photos ?? []) assets.found(id, {query: photo.query ?? photo.name, name: photo.name});
    if (item.setup?.assets?.length || item.setup?.photos?.length) await delay(2600);
    const said = Array.isArray(item.say) ? item.say : [item.say];
    for (const [index, text] of said.entries()) {
      const last = index === said.length - 1;
      if (last) turnAt = Date.now();
      lastDone = 0; lastActivity = 0;
      await say(text);
      const asked = Date.now();
      // Until the answer has ended and nothing more has been set going for a while.
      // (A turn before the last may set a script going that is read for 15 s or more: the next thing is said once it has
      // been heard out, as a caller would; said over it, the voice model never took it as a turn.)
      for (const deadline = asked + (last ? 22000 : think ? 40000 : 16000); Date.now() < deadline && client.readyState === 1;) {
        await delay(100);
        if (lastDone && Date.now() - lastDone > (last ? item.settleMs ?? 2600 : think ? 2600 : 1500) && Date.now() - busyAt > (think && !last ? 2600 : 1500) && (!think || last || Date.now() - audioAt > 2000) && (!lastActivity || Date.now() - lastActivity > 2600)) break;
      }
    }
    if (item.then?.length) {
      // The result comes back and is told; then each question, once V has stopped.
      for (const deadline = Date.now() + 90000; !deliveredAt && Date.now() < deadline && client.readyState === 1;) await delay(200);
      if (!deliveredAt) record.errors.push('the backend result was never delivered');
      else {
        record.deliveredAt = deliveredAt - began;
        for (const deadline = Date.now() + 40000; Date.now() < deadline && !(lastDone > deliveredAt && Date.now() - busyAt > 3000);) await delay(100);
        for (const text of item.then) {
          record.transcript.push({at: stamp(), role: 'asked', text});
          lastDone = 0; await say(text);
          for (const deadline = Date.now() + 20000; Date.now() < deadline && !(lastDone && Date.now() - lastDone > 2600 && Date.now() - busyAt > 1500);) await delay(100);
        }
      }
    }
  } catch (error) { record.errors.push(String(error?.message ?? error).slice(0, 200)); }
  finally { closing = true; clearInterval(timer); await service?.dispose().catch(() => {}); }
  record.instructionChars = instructionChars; record.tools = toolCount; record.ms = stamp();
  if (process.env.ROUTING_DEBUG === '1') record.seen = seen;
  return record;
}

const results = [], queue = [];
// Sessions are started at least a few seconds apart.
let gate = Promise.resolve();
const paced = work => { const turn = gate.then(() => delay((Number(process.env.ROUTING_GAP_MS) || 4000))); gate = turn.catch(() => {}); return turn.then(work); };
for (let round = 1; round <= Number(repeats); round++) for (const item of cases) queue.push(async () => {
  // (The voice service refuses new sessions for a while after too many: wait and try the case again.)
  let record = await paced(() => run(item, round));
  for (let tries = 0; tries < 3 && record.errors.some(error => /未完成|did not become ready/u.test(error)); tries++) { await delay(25000); record = await paced(() => run(item, round)); }
  const judged = verdict(item, record);
  results.push({...record, route: routeOf(record), ...judged});
  console.log(JSON.stringify({id: item.id, round, ok: judged.ok, why: judged.why, calls: record.calls.filter(call => call.turn).map(call => call.name), said: record.said.replace(/\s+/gu, '').slice(0, Number(process.env.ROUTING_SAID_CHARS || 60)), ...(record.judged.length ? {judged: record.judged.map(row => row.type + (row.probability != null ? ':' + row.probability : ''))} : {}), ...(record.effects.some(row => row.turn && ['map', 'route'].includes(row.kind)) ? {asked: record.effects.filter(row => row.turn && ['map', 'route'].includes(row.kind)).map(row => row.detail.slice(0, 80))} : {}), chars: record.instructionChars, ms: record.ms, ...(record.errors.length ? {errors: record.errors.slice(0, 2)} : {})}));
  await writeFile(join(out, 'results.json'), JSON.stringify(results, null, 1));
});
await Promise.all(Array.from({length: Number(process.env.ROUTING_LANES ?? 2)}, async () => { while (queue.length) await queue.shift()(); }));
await writeFile(join(out, 'results.json'), JSON.stringify(results, null, 1));
const passed = results.filter(row => row.ok).length;
console.log(JSON.stringify({cases: cases.length, runs: results.length, passed, failed: results.length - passed}));
// (The voice model's socket and the stand-in generator may still hold the loop open.)
process.exit(0);
