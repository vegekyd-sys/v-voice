#!/usr/bin/env node
// Run only from a verified test checkout or a single-use QA bundle.
// Real providers. No human call, personal Gateway, messaging, or stored history.
import {readFileSync, openSync, writeSync, closeSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {EventEmitter, once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import vm from 'node:vm';
import * as wsModule from 'ws';
import {runRelay} from '../../cloud/run-relay.mjs';
import {ledger} from '../../cloud/ledger.mjs';
import {connect} from '../../cloud/hosted/database.mjs';
import {siteMeter} from '../../cloud/hosted/meter.mjs';
import {apiCost, apiTariff} from '../../cloud/api-prices.mjs';
import {edgeService} from '../../cloud/edge.mjs';
import {nexusModel} from '../../lab/realtime-direct-tools/cloud-wire.mjs';
import {phoneBoard, managedExtras} from './phone-board.mjs';
import {packet, trimSpeech, longSchedule, lengthSeconds, checkProbe, checkBill, playbackLatency} from './phone-probe.mjs';

const [root, tlsDir, fixtures, consent, model, scenario, captureFile] = process.argv.slice(2);
if (
  !root ||
  !tlsDir ||
  !fixtures ||
  consent !== '--paid-synthetic' ||
  process.argv.length > 9 ||
  !['seedrealtime', 'seeduplex', 'ultra'].includes(model) ||
  !['first', 'interrupt', 'long', 'refresh', 'board', 'photo'].includes(scenario) ||
  (['interrupt', 'refresh'].includes(scenario) && model !== 'ultra')
)
  throw Error(
    'Expected pack root, TLS directory, synthetic PCM directory, --paid-synthetic, model, first|interrupt|long|refresh|board|photo and optional new stereo file'
  );
process.umask(0o077);
const now = () => performance.now(),
  start = now();
function log(event, data = {}) {
  console.log(JSON.stringify({t: Math.round(now() - start), event, ...data}));
}
const photo = scenario === 'photo',
  long = scenario === 'long',
  refresh = scenario === 'refresh',
  interrupt = scenario === 'interrupt';
// Use the same math question before and just across the one-minute check.
const schedule = long ? longSchedule() : refresh
  ? [[0.5, 'sky'], [20, 'math'], [58.5, 'math']]
  : [[0.5, interrupt ? 'long' : photo ? 'eiffel' : 'sky']];
const expected = interrupt ? 3 : schedule.length;
const clips = Object.fromEntries(
  [...new Set(schedule.map((t) => t[1]).concat(interrupt ? ['aside', 'cut', 'more'] : []))].map((name) => [
    name,
    trimSpeech(readFileSync(join(fixtures, name + '.pcm'))),
  ])
);
const phone = resolve(root, 'connector');
const manifest = JSON.parse(readFileSync(join(phone, 'manifest.json'), 'utf8'));
if (manifest.schema !== 'v-voice-web-v1' || !manifest.version?.startsWith('voice-cloud.'))
  throw Error('Expected installed connector');
const load = (name) => import(pathToFileURL(join(phone, 'lab', name + '.mjs')));
const {hostedVoice} = await load('realtime-direct-tools/cloud-connector');
const {createDirectVoiceService} = await load('realtime-direct-tools/session');
const {createRelayAudio} = await load('gpt-live-h5/relay-audio');
let voice, board, extras;
const {idleHangupFromEnv} = await load('realtime-direct-tools/idle-hangup');
const idleHangup = idleHangupFromEnv({VOICE_MAX_CALL_MS: '5400000'});
if (idleHangup.maxCallMs !== 5400000 || idleHangup.idleMs !== 120000)
  throw Error('Unexpected phone time limits');
// A hosted probe must use a dedicated QA-only database login and tenant.
// It neither seeds trial funds nor recovers an existing installation.
const qa = process.env.VOICE_PROBE_TRIAL_FILE
  ? JSON.parse(readFileSync(process.env.VOICE_PROBE_TRIAL_FILE, 'utf8')) : null;
if (qa && (!/^[a-z0-9]+-qa-[a-z0-9-]+$/.test(qa.tenant) || !/^[a-f0-9]{64}$/.test(qa.token)))
  throw Error('Isolated QA account required');
const tenant = qa?.tenant ?? 'probe';
const sql = qa ? connect(qa.database, 'voice_meter') : null;
const db = qa ? siteMeter(sql,tenant,qa.outbox) : ledger(':memory:', {trial: true});
const {token} = qa ?? db.create({
  tenant,
  name: 'Synthetic trial',
  enabled: true,
  models: (photo||scenario==='board')?[model,'board','deepseek-images','summary']:[model],
  concurrency: 1,
  tariff: apiTariff,
});
let callId;
const sideJobs=new Map();
if (!qa) db.credit(tenant, 'fixture', 1000 * 1e6);
else {
  const open=db.open;
  db.open=async (...args)=>{
    const kind=args[2];
    if (kind===model && callId) throw Error('Unexpected second admission');
    if (kind!==model && !['board','deepseek-images','summary'].includes(kind)) throw Error('Unknown service');
    const call=await open(...args);
    if(kind===model)callId=call.id;
    else sideJobs.set(call.id,kind);
    return call;
  };
}
const capture = captureFile ? openSync(captureFile, 'wx', 0o600) : null;
let edge,
  session,
  relayAudio,
  client,
  ending = false,
  failed = false,
  renewals = 0;
const relay = runRelay(process.env, {
  observe({event, mode, queued}) {
    if (event === 'renewed') {
      renewals++;
      log(event, {mode, queued});
    }
    if (event === 'identity.ready') log(event);
  },
});
const gateway = {
  async request(method) {
    if (method === 'tools.catalog') return {groups: []};
    if (method === 'tools.status') return {};
    throw Error('External tools are disabled');
  },
};
const cert = join(tlsDir, 'local.pem');
async function dial() {
  edge = await edgeService({
    tls: {cert: readFileSync(cert), key: readFileSync(join(tlsDir, 'local.key'))},
    ledger: db,
    tenant,
    request: relay.request,
    dial(...args) {
      const upstream = relay.dial(...args);
      if (refresh) upstream.on('message', (data, binary) => {
        if (binary) return;
        const frame = JSON.parse(data);
        if (frame.op !== 'onDiagnostic') return;
        const event = frame.args?.[0];
        if (event?.stage !== 'ultra-turn') return;
        const metrics = {};
        for (const k of ['asrTailMs','firstTextMs','finalToSynthesisMs','synthesisToPcmMs',
          'inputEndToFirstAudioMs','speculatedBeforeEndMs'])
          if (Number.isFinite(event[k])) metrics[k] = event[k];
        log('timing', metrics);
      });
      return upstream;
    },
  });
  if (!edge.services.includes(model)) throw Error('Provider unavailable');
  edge.server.listen(0, '127.0.0.1');
  await once(edge.server, 'listening');
  voice = await hostedVoice({
    VOICE_CLOUD_URL: 'wss://127.0.0.1:' + edge.server.address().port + '/v1/ultra',
    VOICE_CLOUD_CA: cert,
    VOICE_CLOUD_TOKEN: token,
  });
  await voice.check(model);
  if(photo||scenario==='board')board=await phoneBoard({load,voice,now,playing:()=>playing,log,photosOnly:photo});
  if (model === 'ultra' && voice.model !== nexusModel) throw Error('Unexpected model');
  session = createDirectVoiceService({
    ...board?.services,
    gateway,
    wsModule,
    ultra: voice,
    idleHangup,
    loadContext: async () => '',
    nativePlaybackPolicy: model === 'ultra' ? 'assisted' : 'courtesy',
    floorJudge: null,
    playbackEchoGuard: true,
  });
  log('admission', {commit: manifest.commit, model, scenario});
  return session.reserve({
    model,
    sessionKey: 'agent:qa:feishu:direct:ou_synthetic',
    sessionBound: true,
    actorScoped: true,
    toolIdentity: {openId: 'ou_synthetic'},
    gateway,
    inputPolicy: 'native',
    inputSampleRate: 24000,
  });
}

// Use the installed player's actual worklet. Simulate the browser audio
// clock and the browser-to-site wire only. The cloud and provider are real.
let question,
  socket,
  sendPcm,
  playing = false,
  asideIgnored = false,
  stopped = false,
  asideHeld = false;
let connected,
  startedAt,
  endsAt,
  first,
  lastSound,
  lastAudible,
  quietAt,
  cleared = false,
  askAt,
  refreshed;
let position = 0,
  utterance,
  frames = 0,
  replied = false,
  replies = 0;
const questions = [];
const nodes = [],
  classes = new Map();
const realm = vm.createContext({
  Int16Array,
  Float32Array,
  sampleRate: 48000,
  currentTime: 0,
  registerProcessor: (name, K) => classes.set(name, K),
  AudioWorkletProcessor: class {
    constructor() {
      this.port = {postMessage: (e) => this.toHost?.(e)};
    }
  },
});
class Worklet {
  constructor(context, name, options) {
    this.name = name;
    this.processor = new (classes.get(name))(options);
    this.port = {
      postMessage: (e, transfer = []) => {
        if (e.type === 'pause' || e.type === 'yield' || e.type === 'clear' || e.type === 'duck') {
          log('player', {kind: e.type, value: e.paused ?? e.ducked, playing, q: question});
          if (e.type === 'clear' || e.paused === true) {
            if (question === 'aside') asideHeld = true;
            if (question === 'cut' && !stopped) {
              stopped = true;
              log('pause', {elapsed: Math.round(now() - askAt)});
            }
          }
        }
        this.processor.port.onmessage?.({data: structuredClone(e, {transfer})});
      },
      close() {},
    };
    this.processor.toHost = (e) => this.port.onmessage?.({data: e});
    nodes.push(this);
  }
  connect() {}
  disconnect() {}
}
const ctx = {
  state: 'running',
  sampleRate: 48000,
  currentTime: 0,
  destination: {},
  async resume() {},
  audioWorklet: {
    addModule: async (url) => {
      if (!url.startsWith('blob:')) throw Error('Expected a local worklet');
      vm.runInContext(await (await fetch(url)).text(), realm);
    },
  },
  addEventListener() {},
  removeEventListener() {},
  createMediaStreamSource: () => ({connect() {}, disconnect() {}}),
  createGain: () => ({gain: {value: 1}, connect() {}, disconnect() {}}),
};

client = Object.assign(new EventEmitter(), {
  readyState: 1,
  bufferedAmount: 0,
  send(data) {
    const e = JSON.parse(data);
    if (e.type === 'transcript' && e.final && e.role === 'assistant' && question) {
      const passed = checkProbe(question, e.text);
      if (passed !== null) {
        questions.at(-1).matched ||= passed;
        log('answer', {q: question, matched: passed});
      }
    }
    if (e.type === 'input.speech.ignored' && question === 'aside') asideIgnored = true;
    if (e.type === 'audio.clear' && question === 'cut') cleared = true;
    if (e.type === 'error') failed = true;
    queueMicrotask(() => socket?.onmessage?.({data}));
  },
  close() {
    if (this.readyState !== 3) {
      this.readyState = 3;
      this.emit('close');
    }
  },
});
class Socket {
  static OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  constructor() {
    socket = this;
  }
  send(buf) {
    const binary = typeof buf !== 'string';
    client.emit('message', Buffer.from(buf), binary);
  }
  close() {
    this.readyState = 3;
    client.close();
  }
}
Object.assign(globalThis, {
  WebSocket: Socket,
  location: {protocol: 'https:', href: 'https://qa.invalid/voice/', search: ''},
  AudioWorkletNode: Worklet,
});

function ask(name) {
  question = name;
  utterance = clips[name];
  position = 0;
  askAt = now();
  replied = false;
  endsAt = askAt + utterance.length / 48;
  questions.push({name, requiresMatch: checkProbe(name, '') !== null});
  log('ask', {q: name, ms: utterance.length / 48, playing});
}
function nextPrompt(elapsed) {
  if (utterance) return;
  if (schedule.length && elapsed >= schedule[0][0] * 1000) return ask(schedule.shift()[1]);
  if (!interrupt) return;
  if (question === 'long' && first && now() - first > 1550 && playing) ask('aside');
  if (question === 'aside' && now() > endsAt + 2300 && playing) ask('cut');
  if (question === 'cut' && replied && now() - askAt > 11800) ask('more');
}
function render(pump, samples, stereo) {
  const pcm = utterance ? utterance.subarray(position, position + packet) : idle;
  sendPcm(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + packet));
  if (utterance && (position += packet) >= utterance.length) {
    endsAt = now() + 20;
    utterance = null;
  }
  while (samples.length < 960) {
    realm.currentTime = ctx.currentTime;
    const block = new Float32Array(128);
    pump.process([], [[block]]);
    samples.push(...block);
    ctx.currentTime += 128 / 48000;
  }
  const output = samples.splice(0, 960);
  let volume = 0;
  for (let i = 0; i < 480; i++) {
    const v = Math.max(-32768, Math.min(32767, Math.trunc(output[i * 2] * 32768)));
    volume += Math.abs(v);
    stereo.writeInt16LE(pcm.readInt16LE(i * 2), i * 4);
    stereo.writeInt16LE(v, i * 4 + 2);
  }
  if (capture !== null && (!long || windows.some(([s, e]) => frames >= s * 50 && frames < e * 50)))
    writeSync(capture, stereo);
  if (volume / 480 <= 130) return;
  const t = now();
  lastSound = t;
  if (question === 'cut' && !cleared) lastAudible = t + 20;
  if (!question || replied || t <= endsAt || question === 'aside' || (question === 'cut' && !cleared)) return;
  if (question === 'cut' && lastAudible) quietAt = Math.round(lastAudible - askAt);
  first ??= t;
  replied = true;
  replies++;
  const delay = Math.round(t - endsAt);
  questions.at(-1).speakerMs = delay;
  log('speaker', {q: question, delay});
}
const idle = Buffer.alloc(packet),
  windows = [
    [0, 38],
    [2660, 2744],
    [3560, 3640],
    [4460, 4504],
  ];
let stats,
  maxDrift = 0,
  stage = 'dial';
try {
  startedAt = now();
  const reservation = await dial();
  board?.attach(session, reservation.voiceSessionId);
  const admission = now();
  stage = 'player';
  relayAudio = createRelayAudio({
    context: ctx,
    stream: {},
    reservation,
    greeting: false,
    subscribePcm: (fn) => {
      sendPcm = fn;
      return () => {};
    },
    onError: () => {
      failed = true;
    },
    onClosed: () => {
      if (!ending) failed = true;
    },
    onEvent: (e) => board?.event(e),
    onPlaybackActivity: (active) => {
      playing = active;
    },
  });
  const started = relayAudio.start();
  if (!session.attach(reservation.voiceSessionId, reservation.relayTicket, client, {greeting: false}))
    throw Error('attach');
  await Promise.race([
    started,
    sleep(18000, null, {ref: false}).then(() => {
      throw Error('setup timeout');
    }),
  ]);
  connected = now();
  log('ready', {setup: Math.round(connected - admission), total: Math.round(connected - startedAt)});
  const pump = nodes.find((n) => n.name === 'v-direct-speaker').processor;
  const samples = [],
    stereo = Buffer.alloc(packet * 2);
  const total = (long ? lengthSeconds : interrupt ? 47 : refresh ? 74 : board ? 42 : 21) * 50;
  stage = 'stream';
  while (!failed && frames < total) {
    const target = connected + frames * 20;
    if (target > now()) await sleep(target - now());
    maxDrift = Math.max(maxDrift, now() - target);
    nextPrompt(now() - connected);
    render(pump, samples, stereo);
    frames++;
    if (frames % 3000 === 0) log('minute', {min: frames / 3000, asked: questions.length, replies, playing});
    // The 45 minute connection can survive with an expired first identity.
    // Make a separate authenticated request after expiry, off the audio loop.
    if (long && frames === 61 * 3000) {
      refreshed = relay.request('/v1/catalog').then(
        (r) => r.status === 200,
        () => false
      );
      void refreshed.then((ok) => log('catalog-after-hour', {ok}));
    }
    if (refresh && !schedule.length && replies === expected && now() - askAt > 7950 && !playing) break;
    if (scenario === 'first' && first && now() - first > 9000 && !playing) break;
    // A short acknowledgement may precede a separate narrated lesson.
    if (board?.visible && first && now()-first > 9000 && !playing && now()-lastSound > 1200 &&
        questions.every(q => !q.requiresMatch || q.matched)) break;
  }
  const {inputFrames, droppedInputFrames, underflows, nativePauses} = relayAudio.stats;
  stats = {inputFrames, droppedInputFrames, underflows, nativePauses};
} catch {
  failed = true;
  log('probe-failed', {stage});
} finally {
  ending = true;
  const visual = board?.finish(endsAt);
  if (capture !== null) closeSync(capture);
  relayAudio?.dispose();
  client.close();
  await session?.dispose();
  await sleep(300);
  if(board&&!failed){
    try{extras=photo?await board.summarizePhotoCall():await managedExtras({load,voice,now});}
    catch{failed=true;log('probe-failed',{stage:'managed-extras'});}
  }
  let rows=[], held;
  if (qa && callId) {
    for (const [id,kind] of [[callId,model],...sideJobs]) {
      let saved=false;
      for (let i=0;i<60&&!saved;i++) {
        const [receipt]=await sql`select * from voice_trial.call_receipt(${tenant},${id})`;
        if (receipt) {
          held=receipt.held;
          rows.push({...receipt,kind,detail:JSON.stringify(receipt.detail)});
          saved=true;
        } else await sleep(60);
      }
      if(!saved)failed=true;
    }
  } else if (!qa) {
    for (let i = 0; i < 60 && db.pending(tenant).length; i++) await sleep(60);
    rows = db.recent(tenant).filter((x) => x.id.startsWith('call/'));
    held = db.held(tenant);
  }
  relay.dispose();
  edge?.server.closeAllConnections();
  edge?.server.close();
  await db.close();
  let bill, sideBills;
  try {
    if(board){
      sideBills=rows.filter(row=>row.kind!==model).map(({kind,delta,detail})=>{
        const {status,qty,cost,unconfirmed,tariff}=JSON.parse(detail);
        if(!['board','deepseek-images','summary'].includes(kind) || tariff!==apiTariff || unconfirmed ||
            status!=='complete' || cost!==apiCost(qty) || -delta!==2*cost)throw Error('Bad service receipt');
        return {kind,cost,charged:-delta,qty};
      });
      for(const kind of ['board','deepseek-images','summary'])
        if(!sideBills.some(r=>r.kind===kind&&r.cost>0))throw Error('Missing receipt');
      if(sideBills.filter(r=>r.kind==='summary').length!==1)throw Error('Duplicate summary');
      rows=rows.filter(row=>row.kind===model);
    }
    bill = checkBill(rows, {
      held,
      frames,
      model,
      tariff: apiTariff,
      route: model === 'ultra' ? nexusModel : model,
    });
  } catch {
    failed = true;
    log('probe-failed', {stage: 'bill'});
  }
  const probes = questions.filter((q) => q.requiresMatch);
  const mismatches = probes.filter((q) => !q.matched).map((q) => q.name);
  const ok =
    !failed &&
    (!board || (visual.updates > 0 && visual.failures === 0)) &&
    (!photo || (visual?.managedPictures>0 && extras?.summary)) &&
    !!first &&
    !schedule.length &&
    !mismatches.length &&
    !!probes.length &&
    stats?.inputFrames === frames &&
    !stats?.droppedInputFrames &&
    !stats?.underflows &&
    replies === expected &&
    (!refresh || bill?.receipts === expected) &&
    (!long || (renewals === 1 && frames === lengthSeconds * 50 && (await refreshed) === true)) &&
    (!interrupt || (asideIgnored && !asideHeld && stopped && cleared && question === 'more' && quietAt > 0));
  log('result', {
    ok,
    ...(board ? {visual,extras,sideBills} : {}),
    frames,
    replies,
    playbackLatency: replies === expected ? playbackLatency(questions) : null,
    checks: probes.length,
    mismatches,
    renewals,
    maxDrift: Math.round(maxDrift),
    ...stats,
    bill,
    ...(interrupt ? {asideIgnored, asideHeld, stopped, cleared, quietAt} : {}),
  });
  if (!ok) process.exitCode = 1;
}
