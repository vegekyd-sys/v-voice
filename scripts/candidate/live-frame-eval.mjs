#!/usr/bin/env node
// The call's current camera picture handed to tools (docs/capabilities/live-frame.md), per identity, with the
// real voice model that sees the camera (SeedRealtime) and the real instructions and tools of the code under
// test (VOICE_EVAL_ROOT, default this checkout). The camera is a test card; what is said is synthesized speech
// (24 kHz PCM beside the cases: audio/<name>.pcm). Every tool is a stand-in: no Gateway, no backend task, no
// group, nothing generated or paid for but the voice model's own turns. Recorded: what the model called, what
// the service lent, and the command or task that would have run.
//
//   node live-frame-eval.mjs cases.json card-dir out-dir
//
// Run on V through a Candidate's launcher (its environment is neither printed nor copied).
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const [casesFile, cardDir, out] = process.argv.slice(2);
if (!casesFile || !cardDir || !out) throw Error('Usage: live-frame-eval.mjs cases.json card-dir out-dir');
const root = resolve(process.env.VOICE_EVAL_ROOT ?? fileURLToPath(new URL('../..', import.meta.url)));
const from = path => import(pathToFileURL(join(root, path)));
const {createDirectVoiceService} = await from('lab/realtime-direct-tools/session.mjs');
const {createBoardDirector} = await from('lab/gpt-live-h5/board-director.mjs');
const shelfModule = await from('lab/gpt-live-h5/board-assets.mjs');
const {TOOLS} = await from('lab/realtime-direct-tools/tools.mjs');
const {WebSocket} = createRequire(join(root, 'package.json'))('ws');
const key = process.env.VOICE_SEED_REALTIME_API_KEY ?? process.env.VOLCENGINE_REALTIME_API_KEY ?? process.env.DOUBAO_SPEECH_API_KEY;
if (!key) throw Error('The voice model credential is not in this environment');
const cases = JSON.parse(await readFile(casesFile, 'utf8')).filter(item => !process.env.ONLY || new RegExp(process.env.ONLY, 'u').test(item.id));
await mkdir(out, {recursive: true});
const speech = name => readFile(join(dirname(resolve(casesFile)), 'audio', name + '.pcm'));

// Who is calling, as the server would have reserved the call (the page decides none of it).
const IDENTITY = {
  owner: {reserve: {ownerMedia: true, sessionKey: 'agent:makaron:explicit:live-frame-eval'}, shelf: true},
  feishu: {reserve: {sessionBound: true, actorScoped: true, toolIdentity: 'feishu:ou_live_frame_eval', callerIdentity: {displayName: '评测来电者'}, sessionKey: 'agent:makaron:feishu:group:oc_live_frame_eval'}, shelf: false},
  guest: {reserve: {unidentified: true, sessionKey: 'agent:makaron:explicit:live-frame-eval-guest'}, shelf: false},
};

async function run(item) {
  const record = {id: item.id, who: item.who, calls: [], lent: [], made: [], tasks: [], said: '', errors: [], offered: {}};
  const began = Date.now(), stamp = () => Date.now() - began;
  let lastDone = 0, busyAt = 0, lastActivity = 0;
  const gateway = {ready: true, request: async (method, args) => {
    if (method === 'tools.catalog') return {groups: [{tools: [...TOOLS.map(tool => ({id: tool.name, description: tool.description})), {id: 'process', description: '跟进'}]}]};
    if (method === 'sessions.resolve') return {key: args.key};
    if (method === 'sessions.describe') return {session: {key: args.key, agentId: 'makaron'}};
    if (method === 'chat.history') return {messages: []};
    if (method === 'voice.product.task.start') { record.tasks.push({at: stamp(), sessionKey: args.sessionKey, question: String(args.question ?? '').slice(0, 20000)}); lastActivity = Date.now(); return {taskId: 'task-eval', runId: 'run-eval'}; }
    if (method === 'voice.product.task.read') return {taskId: 'task-eval', status: 'running', runs: ['run-eval'], progress: []};
    if (method === 'voice.product.task.lookup') return {found: false};
    if (method === 'voice.product.task.cancel') return {ok: true, cancelled: true};
    if (method === 'voice.product.task.control') return {ok: true};
    if (method === 'tools.invoke') { lastActivity = Date.now(); return {ok: true, output: {content: [{type: 'text', text: '（评测替身结果）'}], details: {}}}; }
    throw Error('Live frame evaluation: no such Gateway method ' + method);
  }};
  class Spy extends WebSocket {
    constructor(...args) {
      super(...args);
      this.on('error', error => record.errors.push('model socket: ' + String(error?.message ?? error).slice(0, 160)));
      this.on('message', raw => {
        let event; try { event = JSON.parse(raw.toString()); } catch { return; }
        if (event.type === 'response.function_call_arguments.done') for (const call of event.items ?? []) { record.calls.push({at: stamp(), name: call.name, args: String(call.arguments ?? '').slice(0, 600)}); lastActivity = Date.now(); }
        if (event.type === 'response.done') lastDone = Date.now();
        if (/^response\.|speech_started|TTS/u.test(event.type ?? '')) busyAt = Date.now();
      });
    }
    send(data, ...rest) {
      try { const event = JSON.parse(data); if (process.env.EVAL_DEBUG === '1' && !/audio|image_buffer/u.test(event.type ?? '')) (record.sent ??= []).push({at: stamp(), type: event.type, text: JSON.stringify(event).replace(/"instructions":"(?:[^"\\]|\\.)*"/u, '"instructions":"…"').slice(0, 700)}); if (event.type === 'session.create' || event.type === 'session.update') { const tools = event.session?.tools ?? []; record.offered = {createVisualCamera: /camera/u.test(JSON.stringify(tools.find(tool => tool.name === 'create_visual') ?? '')), delegateFrame: Boolean(tools.find(tool => tool.name === 'delegate_to_v')?.parameters?.properties?.use_camera_frame), tools: tools.map(tool => tool.name)}; } } catch {}
      return super.send(data, ...rest);
    }
  }
  class Client extends EventEmitter {
    readyState = 1;
    send(raw) { let event; try { event = JSON.parse(raw); } catch { return; } if (event.type === 'ready') this.ready = true; if (event.type === 'transcript' && event.role === 'assistant' && event.final) record.said += event.text; if (event.type === 'error') record.errors.push('client: ' + String(event.message ?? '').slice(0, 160)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); }
  }
  class Server { handleUpgrade(_req, socket, _head, done) { done(socket); } close() {} }
  const who = IDENTITY[item.who];
  const board = createBoardDirector({complete: async function* () { yield '{"op":"none"}\n'; }, stream: {instructions: '', refine: op => op, cue: true}});
  // (`item.looks`: what the shelf's eye would say of the 1st, 2nd... picture made, as {name, see}.)
  let looked = 0;
  const see = item.looks ? async () => { const look = item.looks[looked++]; return look ? {name: look.name, see: look.see, parts: []} : null; } : null;
  const assets = shelfModule.createAssetShelf({director: board, see, standing: [shelfModule.SELF_IMAGE]});
  board.shelf = assets; assets.audience = 'owner';
  assets.share = async query => { record.lent.push(query); return {url: `https://lent.invalid/${query === 'standing:v' ? 'v-avatar' : 'shelf'}.jpg`, until: Date.now() + 600000}; };
  const mediaCli = {sessionAccounts: true, forCall: async ({scope} = {}) => ({execute: async command => { record.made.push({at: stamp(), scope, command: String(command).slice(0, 600)}); lastActivity = Date.now(); const video = /\bvideo\s+create\b/u.test(command); return {isError: false, media: {kind: video ? 'video' : 'image', url: `https://cdn.example.com/eval/made-${record.made.length}.${video ? 'mp4' : 'png'}`}, content: [{type: 'text', text: 'done'}], details: {status: 'completed'}}; }})};
  const lendFrame = async ({bytes, type}) => { const n = record.lent.length + 1; record.lent.push(`frame:${type}:${bytes.length}`); return {url: `https://lent.invalid/frame-${n}.jpg`, until: Date.now() + 600000, revoke() {}}; };
  let service, timer, frames;
  const client = new Client();
  try {
    service = createDirectVoiceService({gateway, wsModule: {WebSocket: Spy, WebSocketServer: Server}, apiKeys: {seedrealtime: key, seeduplex: process.env.VOLCENGINE_REALTIME_API_KEY ?? key}, mediaCli, assets: who.shelf ? assets : {...assets, available: false, share: assets.share}, lendFrame, loadContext: async () => '', searchAcknowledgment: 'off', lesson: null});
    const reservation = await service.reserve({model: item.model ?? 'seedrealtime', ...who.reserve});
    const id = reservation.voiceSessionId;
    service.upgrade({}, client, Buffer.alloc(0), id, reservation.relayTicket);
    for (const deadline = Date.now() + 15000; !client.ready && Date.now() < deadline && client.readyState === 1;) await delay(20);
    if (!client.ready) throw Error('the voice model did not become ready');
    let voice = null, offset = 0, spoken = () => {};
    timer = setInterval(() => {
      const frame = Buffer.alloc(960);
      if (voice) { voice.copy(frame, 0, offset, Math.min(offset + 960, voice.length)); offset += 960; if (offset >= voice.length) { voice = null; spoken(); } }
      client.emit('message', frame, true);
    }, 20);
    const say = async name => { const pcm = await speech(name); await new Promise(done => { spoken = done; offset = 0; voice = pcm; }); };
    client.emit('message', Buffer.from(JSON.stringify({type: 'greeting'})), false);
    for (const deadline = Date.now() + 8000; !lastDone && Date.now() < deadline;) await delay(50);
    await delay(1500);
    // Things already on the board (`item.shelf`: a photo the caller sent, by name and address).
    for (const thing of item.shelf ?? []) assets.add(id, {kind: 'image', url: thing.url, name: thing.name, source: thing.source ?? 'upload'});
    if (item.shelf?.length) await delay(2500);
    // The camera: the card, two frames a second, from before the first question.
    if (item.card) {
      const jpeg = await readFile(join(cardDir, item.card));
      service.sendImage(id, jpeg, {still: true});
      frames = setInterval(() => service.sendImage(id, jpeg), 600);
      await delay(2500);
    }
    for (const [index, name] of item.say.entries()) {
      lastDone = 0; lastActivity = 0;
      await say(name);
      const asked = Date.now();
      for (const deadline = asked + 25000; Date.now() < deadline && client.readyState === 1;) {
        await delay(100);
        if (lastDone && Date.now() - lastDone > 2600 && Date.now() - busyAt > 1500 && (!lastActivity || Date.now() - lastActivity > 2600)) break;
      }
      // The caller taps a made thing (the camera's "查看" picks it, call-ui.jsx).
      if (item.picks?.[index]) { assets.pick(id, item.picks[index]); await delay(6000); }
      // The camera closes (the caller looks at what was made): no frame for longer than a live frame lasts.
      if (item.cameraOffAfter === index) { clearInterval(frames); frames = null; await delay(item.offMs ?? 23000); }
    }
    record.heldAfterCall = (await service.close(id).then(() => service.hasLiveFrame(id)));
  } catch (error) { record.errors.push(String(error?.message ?? error).slice(0, 200)); }
  finally { clearInterval(timer); clearInterval(frames); await service?.dispose().catch(() => {}); }
  record.ms = stamp();
  return record;
}

// What each case should have done.
function verdict(item, record) {
  const frameLent = record.lent.some(entry => entry.startsWith('frame:'));
  const made = record.made.at(-1)?.command ?? '';
  const task = record.tasks.at(-1)?.question ?? '';
  const checks = {
    edit: () => { const made = record.made.at(-1)?.command ?? ''; return made.includes(item.edits) && (!item.withSelf || /v-avatar\.jpg/u.test(made)) ? '' : made ? 'made, but not from ' + item.edits + (item.withSelf ? ' and V' : '') : 'nothing made'; },
    any: () => record.made.length ? '' : 'nothing made',
    from: () => { const video = record.made.filter(m => /\bvideo\s+create\b/u.test(m.command)).at(-1); const wanted = `made-${item.from}`; return video && video.command.includes(wanted) ? '' : `the video was not made from ${item.from}: ${video ? /made-\d+/u.exec(video.command)?.[0] ?? 'another picture' : 'no video'}`; },
    make: () => /lent\.invalid\/frame-\d+\.jpg/u.test(made) && (!item.withSelf || /lent\.invalid\/v-avatar\.jpg/u.test(made)) ? '' : `no picture made from the camera frame${item.withSelf ? ' and V' : ''}`,
    back: () => /lent\.invalid\/frame-\d+\.jpg/u.test(task) ? '' : 'no V task with the camera frame',
    direct: () => !record.made.length && !record.tasks.length && !frameLent ? '' : 'a tool was used where the model could answer itself',
    none: () => !record.made.length && !record.tasks.some(t => /lent\.invalid/u.test(t.question)) ? '' : 'something was made or handed on without a picture',
    guest: () => !record.offered.createVisualCamera && !record.offered.delegateFrame && !frameLent && !record.made.length ? '' : 'a guest was offered or lent the picture',
  };
  const why = [checks[item.expect](), record.heldAfterCall ? 'the frame outlived the call' : '', record.errors.length ? 'errors: ' + record.errors.join('; ') : ''].filter(Boolean).join('; ');
  return {ok: !why, why};
}

const results = [];
for (const item of cases) {
  for (let round = 1; round <= (item.repeat ?? 1); round++) {
    const record = await run(item);
    const judged = verdict(item, record);
    results.push({...record, round, ...judged});
    console.log(JSON.stringify({id: item.id, round, who: item.who, ok: judged.ok, why: judged.why, calls: record.calls.map(call => `${call.name} ${call.args}`.slice(0, 200)), made: record.made.map(m => ({scope: m.scope, command: m.command.slice(0, 200)})), tasks: record.tasks.map(t => ({sessionKey: t.sessionKey, link: /lent\.invalid\/frame-\d+/u.exec(t.question)?.[0] ?? null})), offered: {camera: record.offered.createVisualCamera, frame: record.offered.delegateFrame}, said: record.said.replace(/\s+/gu, '').slice(0, 120), ms: record.ms}));
    await writeFile(join(out, 'results.json'), JSON.stringify(results, null, 1));
    await delay(4000);
  }
}
const passed = results.filter(row => row.ok).length;
console.log(JSON.stringify({runs: results.length, passed, failed: results.length - passed}));
process.exit(0);
