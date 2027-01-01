// Explicit, paid acceptance probe. Run on the private recording host only.
// node scripts/candidate/ultra-h5-replay.mjs plan.json [--show-text]
// One local service, one clean browser and one recording per process. No
// connection to an actual gateway. The default report contains no call text.
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import * as wsModule from 'ws';
import {createLiveH5Server} from '../../lab/gpt-live-h5/server.mjs';
import {createLessonWriter} from '../../lab/gpt-live-h5/board-lesson.mjs';
import {CUE_SCRIPT_INSTRUCTIONS, CANVAS_SCRIPT_INSTRUCTIONS} from '../../lab/gpt-live-h5/board-cue.mjs';
import {ASSET_SCRIPT_NOTES, SELF_IMAGE, createAssetShelf} from '../../lab/gpt-live-h5/board-assets.mjs';
import {createDirectVoiceService} from '../../lab/realtime-direct-tools/session.mjs';
import {traitsWith, traitsWithTrials} from '../../lab/realtime-direct-tools/capabilities.mjs';
import {voiceConversationContext} from '../../lab/realtime-direct-tools/conversation-context.mjs';
import {ultraChatFromNexus} from '../../lab/realtime-direct-tools/ultra-voice-provider.mjs';
import {prepareInput} from './ultra-h5-input.mjs';
import {replayVoices,verifyProbe,sessionResponse} from './ultra-h5-voices.mjs';
import {installAudioTap} from './ultra-h5-tap.mjs';
import {assessReplay, decodedEvidence, preflight, traceReplayTools} from './ultra-h5-evidence.mjs';
import {isolatedTools, replayBoard} from './ultra-h5-fixtures.mjs';
import {inputKey} from './ultra-h5-suite.mjs';
import {probeSpeakerEnds} from './ultra-h5-endpoints.mjs';

const digest = x => createHash('sha256').update(x).digest('hex');
// A clean recording from one build and a mixture from another do not form
// a control. Include the installed code, even on a host without a Git tree.
async function runtimeDigest(env) {
  const lab = fileURLToPath(new URL('../../lab/', import.meta.url));
  const files = await readdir(lab, {recursive: true});
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    if (!['.mjs','.js','.py','.html'].some(ext => file.endsWith(ext))) continue;
    hash.update(JSON.stringify([file, digest(await readFile(join(lab, file)))]));
  }
  const settings = ['VOICE_ULTRA_ASR','VOICE_ULTRA_TTS','VOICE_ULTRA_AGENT_FLOOR','VOICE_ULTRA_END_WINDOW_MS','VOICE_ULTRA_SPECULATE_MS','VOICE_MODEL_TRAITS',
    'VOICE_TRAIT_TRIALS','VOICE_NATIVE_PLAYBACK_POLICY','VOICE_FLOOR_JUDGE','VOICE_PLAYBACK_ECHO_GUARD',
    'VOICE_SEARCH_ACK','VOICE_PHONE_INPUT_POLICY','VOICE_MEDIA_CLI','VOICE_BOARD','VOICE_BOARD_LESSON',
    'VOICE_BOARD_STREAM','VOICE_BOARD_ASSETS','VOICE_BOARD_CANVAS','VOICE_BOARD_LESSON_SOURCE',
    'VOICE_BOARD_AUDIENCE','VOICE_BOARD_RESULT_LESSON','VOICE_SELF_IMAGE','VOICE_LESSON_THINK',
    'VOICE_ULTRA_SEGMENTATION','VOICE_ULTRA_SEGMENTATION_PYTHON','VOICE_ULTRA_ACTIVITY_DIR',
    'VOICE_ULTRA_SEED_WU_DIALECT','VOICE_ULTRA_SEED_TRANSCRIPTION_PREFERENCE','VOICE_ULTRA_SEED_MULTILINGUAL',
    'VOICE_ULTRA_SEED_CONVERSATION','VOICE_ULTRA_TURN_CONTEXT',
    'VOICE_ULTRA_TURN_EAR_DIR','VOICE_ULTRA_AGENT_YIELD','VOICE_ULTRA_TTS_SETUP',
    'VOICE_ULTRA_CONTEXTUAL_LISTENING','VOICE_ULTRA_GUARD_ENROLLMENT','VOICE_ULTRA_PRESERVE_MIX','VOICE_ULTRA_WORD_TIMING',
    'VOICE_LESSON_THINK_OPENING','VOICE_BOARD_EARLY','VOICE_BOARD_FOLLOW','VOICE_BOARD_REROUTE'];
  return hash.update(JSON.stringify(settings.map(key => [key, env[key]]))).digest('hex');
}
const levels = pcm => {
  const db = [];
  for (let p = 0; p + 640 <= pcm.length; p += 640) {
    let sum = 0;
    for (let j = p; j < p + 640; j += 2) sum += (pcm.readInt16LE(j) / 32768) ** 2;
    db.push(Math.round(10 * Math.log10(sum / 320 + 1e-10)));
  }
  return db;
};
const publicEnv = () => Object.fromEntries(['PATH','HOME','LANG','TMPDIR','LD_LIBRARY_PATH']
  .filter(k => process.env[k]).map(k => [k, process.env[k]]));

function boardFixtures(env, blocked) {
  if (env.VOICE_BOARD !== '1') return {};
  const director = replayBoard(env.VOICE_BOARD_STREAM !== '0');
  const assets = director.streams && env.VOICE_BOARD_ASSETS !== '0'
    ? createAssetShelf({director, standing: env.VOICE_SELF_IMAGE === '0' ? [] : [SELF_IMAGE]}) : null;
  if (env.VOICE_BOARD_LESSON !== '1') return {assets};
  const script = env.VOICE_BOARD_CANVAS === '0' ? CUE_SCRIPT_INSTRUCTIONS : CANVAS_SCRIPT_INSTRUCTIONS;
  const lesson = createLessonWriter({director, complete: blocked,
    ...(env.VOICE_LESSON_THINK === '1' ? {think: {opening: Number(env.VOICE_LESSON_THINK_OPENING ?? 2)}} : {}),
    ...(env.VOICE_BOARD_FOLLOW !== 'word' ? {scriptInstructions: script + (assets ? ASSET_SCRIPT_NOTES : ''),
      early: Number(env.VOICE_BOARD_EARLY ?? 2)} : {})});
  lesson.audience = env.VOICE_BOARD_AUDIENCE === 'all' ? 'all' : 'owner';
  lesson.results = env.VOICE_BOARD_RESULT_LESSON !== '0';
  lesson.reroute = env.VOICE_BOARD_REROUTE === '1';
  lesson.source = ['backend','parallel'].includes(env.VOICE_BOARD_LESSON_SOURCE) ? env.VOICE_BOARD_LESSON_SOURCE : 'service';
  return {lesson, assets};
}

async function replay(plan, env, showText, describe) {
  const {source, control} = await prepareInput(plan);
  const durationMs = source.length / 32;
  if (plan.decodedMic!==undefined && (typeof plan.decodedMic!=='boolean' || plan.decodedMic && source.length%4))
    throw Error('Invalid original microphone probe');
  const {micLeadMs}=plan;
  if (micLeadMs!==undefined && (!plan.decodedMic || !Number.isSafeInteger(micLeadMs) || micLeadMs<120 || micLeadMs%20))
    throw Error('The microphone pre-roll needs a decoded microphone and whole 20 ms frames');
  const tailMs = plan.tailMs ?? 25000;
  if (!Number.isSafeInteger(tailMs) || tailMs < 0 || !['room','single'].includes(plan.mode)) throw Error('Invalid plan');
  const checks = preflight(plan.checks, durationMs, tailMs);
  const context = voiceConversationContext(plan.history ?? [], {now: plan.at ?? Date.now()});
  const inputPlan = {source:digest(source), context:digest(context), fixtures:digest(JSON.stringify(plan.fixtures ?? {})),
    durationMs, tailMs, control, checks};
  // Bind the sample and the acceptance intervals before contacting any provider.
  if (describe) return {key:inputKey(inputPlan)};
  const {chromium} = await import(process.env.VOICE_TEST_PLAYWRIGHT_MODULE ?? 'playwright');
  const runtime = await runtimeDigest(env);
  const route = await ultraChatFromNexus();
  const voices = await replayVoices(env);
  // Keep the single-speaker control runnable against an unmodified production
  // tree, including versions that predate the room tracker.
  let room = null;
  if (plan.mode === 'room') {
    const {roomTracker} = await import('../../lab/realtime-direct-tools/ultra-room.mjs');
    room = await roomTracker(env);
  }
  if (!route || Boolean(room) !== (plan.mode === 'room'))
    throw Error('Missing voice provider configuration');
  const traitsFor = traitsWith(env.VOICE_MODEL_TRAITS, traitsWithTrials(String(env.VOICE_TRAIT_TRIALS ?? '').split(',')));
  const role = traitsFor('ultra');
  if (!role.floorOverSpeech || !role.providerTurnEvents || !role.ownsToolTurns ||
      env.VOICE_NATIVE_PLAYBACK_POLICY !== 'assisted' || env.VOICE_FLOOR_JUDGE === '0')
    throw Error('Expected assisted Ultra with its own interruption policy');
  const errors = [], events = [], received = [], clock = [];
  const mic = [], micClock = [];
  let micMs=0, maxPendingMs=0, isolating=false;
  const delivery = new Map(), finals = new Map();
  const agentFloor=env.VOICE_ULTRA_AGENT_FLOOR==='1';
  let streams = 0, ms = 0, epoch, toolDigest, activeRoom = false, reversible = false;
  const {blocked, gateway, places} = isolatedTools(plan.fixtures ?? {}, () => errors.push('unhandled-fixture'));
  const board = boardFixtures(env, blocked);
  const log = (type, fields) => events.push({at: Date.now(), type, ...fields});
  function audit(e) {
    voices.diagnostic(e);
    if (e.type==='client.playback-cursor') log('cursor',{paused:e.paused,playedMs:e.playedMs});
    if (e.stage==='ultra-listen') log('listen',{kind:e.kind,ms:e.ms,final:e.final===true});
    if (e.stage==='ultra-asr-seed-context') log('asr-context',{kind:e.kind,ms:e.ms});
    if (showText && ['ultra-tts-seed3','ultra-tts-legacy','ultra-tts-fallback'].includes(e.stage)) {
      log('voice',{stage:e.stage,language:e.language,transport:e.transport,expressive:e.expressive});
    }
    if (e.type === 'audio.delivery') {
      const prev = delivery.get(e.responseId);
      if (e.phase === 'first') delivery.set(e.responseId, {started: Date.now()});
      if (e.phase === 'summary') delivery.set(e.responseId,
        {started: prev?.started, ms: Date.now(), reason: e.reason, bytes: e.bytes});
    }
    if (e.type === 'transcript' && e.final) {
      if (e.role === 'assistant') finals.set(e.responseId, showText ? e.text : Boolean(e.text));
      if (e.role === 'user') log('user', {chars: e.text?.length, ...(showText ? {text: e.text} : {})});
    }
    if (e.type === 'floor.judged') log(e.type, {ms: e.ms, outcome: e.outcome});
    if (e.type === 'tool.call' || e.type === 'tool.delivered') log(e.type, {name:e.name, callId:e.callId});
    if (e.stage === 'ultra-result' && e.kind === 'selected')
      log('result.selected', {callId:e.callId, responseId:e.responseId});
    if (e.stage === 'ultra-room') {
      if (e.kind === 'ready') activeRoom = true;
      if (showText && ['paired','sent','wait','activity'].includes(e.kind))
        log(e.kind,{via:e.via,ms:e.ms,person:e.person,people:e.people,reason:e.reason});
      if (e.kind==='activity' && e.via==='isolate') isolating=true;
      if (e.kind==='activity' && e.via==='unavailable') errors.push('activity-unavailable');
      if (e.kind === 'bypass') errors.push('speaker-unavailable');
      if (e.kind === 'end-unavailable') errors.push('speaker-end-unavailable');
      if (['final','handoff','endpoint','preview','continued'].includes(e.kind))
        log(e.kind, {via: e.via, lagMs: e.recognitionLagMs, spans: e.spanLagsMs,
          ...(e.kind==='endpoint' && e.via==='speaker-end' ? {basis:e.basis, detectionMs:e.ms} : {})});
    }
    if (e.type === 'call.connection-error' || ['ultra-failed','ultra-tts-failed'].includes(e.stage))
      errors.push(e.stage ?? e.type);
  }
  function createAsr(options) {
    streams++;
    if (options.speakerInfo !== Boolean(room) || !options.nonstream) errors.push('asr-configuration');
    // An effective separator intentionally removes part of the test
    // waveform. Check the codec at its original 16 kHz tap and independently
    // account for every microphone sample delivered to the recognizer.
    if (env.VOICE_ULTRA_ACTIVITY_DIR && options.speechEvidence) {
      const observe=options.speechEvidence.push.bind(options.speechEvidence);
      options.speechEvidence.push=pcm=>{
        if (!micClock.length || micMs>=micClock.at(-1)[1]+100) micClock.push([Date.now(), micMs]);
        mic.push(Buffer.from(pcm));
        micMs+=pcm.length/32;
        maxPendingMs=Math.max(maxPendingMs,micMs-ms);
        return observe(pcm);
      };
    }
    const stream = voices.createAsr(options);
    const send = stream.append.bind(stream);
    stream.append = (pcm, {pauseMs} = {}) => {
      // Synthetic endpoint hints have their own clock. They are not gaps in
      // microphone audio and must not make the capture appear more complete.
      if (pauseMs && pcm.length === pauseMs * 32 && pcm.every(v => v === 0)) log('asr-pause',{pauseMs});
      else {
        if (!clock.length || ms >= clock.at(-1)[1] + 100) clock.push([Date.now(), ms]);
        received.push(Buffer.from(pcm));
        ms += pcm.length / 32;
      }
      return send(pcm,{pauseMs});
    };
    return stream;
  }
  const probe=plan.speakerEndProbe;
  const turnEar=room && voices.probe.pairedVoiceProbe && env.VOICE_ULTRA_TURN_EAR_DIR ? {
    models:env.VOICE_ULTRA_TURN_EAR_DIR,python:env.VOICE_ULTRA_SEGMENTATION_PYTHON || env.VOICE_SPEAKER_PYTHON,
  } : null;
  const ultra = {model: route.model, agentFloor, turnEar, turnContext:env.VOICE_ULTRA_TURN_CONTEXT==='1',
    agentYield:env.VOICE_ULTRA_AGENT_YIELD!=='0',
    ...voices.probe, speak:voices.speak, speech3:voices.speech3, room:probeSpeakerEnds(room,probe,log), createAsr, asrKey: env.VOLCENGINE_ASR_API_KEY,
    endWindowMs: Number(env.VOICE_ULTRA_END_WINDOW_MS) || 400,
    speculateMs: Number(env.VOICE_ULTRA_SPECULATE_MS) || 100,
    roomSpeculateMs: Number(env.VOICE_ULTRA_SPECULATE_MS) || 50,
    chat(args) {
      if (!toolDigest) {
        toolDigest = digest(JSON.stringify(args.tools));
        if (plan.toolDigest && plan.toolDigest !== toolDigest) errors.push('tool-surface');
        if (board.lesson && !args.messages[0].content.includes(board.lesson.hintRules?.trim())) errors.push('board-context');
      }
      log('model', {tools: args.tools?.length});
      return route.chat(args);
    }};
  // The independent judge is a sentinel. Ultra must handle the decision
  // itself. Passing null instead would silently disable the speech gate.
  const directVoice = createDirectVoiceService({gateway, wsModule, traitsFor, ultra, audit, places, ...board,
    apiKeys: {seedrealtime: env.VOLCENGINE_REALTIME_API_KEY}, loadContext: async () => context,
    nativePlaybackPolicy: 'assisted', floorJudge: blocked, playbackEchoGuard: env.VOICE_PLAYBACK_ECHO_GUARD !== '0',
    searchAcknowledgment: env.VOICE_SEARCH_ACK === 'off' ? 'off' : 'model',
    mediaCli: env.VOICE_MEDIA_CLI === '1' ? {sessionAccounts: true, forCall: blocked} : null});
  // The upstream adapter is ASR + chat + TTS. The phone gets duplex
  // playback via provider turn events. Validate the actual reservation,
  // not the adapter's nativeDuplex flag or the requested environment.
  let serverProbe, httpProbe;
  const checkedVoice={...directVoice, async reserve(...args) {
    const r=await directVoice.reserve(...args);
    serverProbe={localSpeechYield:r.localSpeechYield,pairedVoiceProbe:r.pairedVoiceProbe};
    reversible=r.provider==='ultra' && r.nativeDuplex===true && r.nativePlaybackPolicy==='assisted' &&
      r.providerTurnEvents===true && r.localSpeechYield==='pause' && r.nativeSpeechYield!=='duck';
    return r;
  }};
  const h5 = createLiveH5Server({gateway, directVoice:checkedVoice, offer: blocked, defaultModel: 'ultra',
    phoneInputPolicy: env.VOICE_PHONE_INPUT_POLICY, avatarEvaluate: null, avatarLog: {write: async () => ({accepted: 0})},
    director: null, callControlEvaluate: null, callSummarize: null, enableGptLiveOne: false,
    relayUsageFile: '/dev/null/no-replay-snapshot'});
  let browser, wire;
  try {
    await new Promise((resolve, reject) => h5.server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + h5.server.address().port;
    browser = await chromium.launch({headless: true, executablePath: process.env.VOICE_TEST_CHROMIUM, env: publicEnv(),
      args: ['--autoplay-policy=no-user-gesture-required','--disable-dev-shm-usage','--disable-background-networking',
        '--disable-background-timer-throttling','--disable-renderer-backgrounding','--no-proxy-server']});
    const ctx = await browser.newContext({viewport: {width: 390, height: 844}, serviceWorkers: 'block', permissions: []});
    await ctx.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await ctx.addInitScript(installAudioTap,{decodedMic:plan.decodedMic===true,micLeadMs});
    const page = await ctx.newPage();
    page.on('pageerror', () => errors.push('browser'));
    page.on('response', r => { if (r.status() >= 400) errors.push('http-' + r.status()); });
    // Preserve just the policy bit, never a reservation body or identifiers.
    page.on('response', r => {
      if (sessionResponse(r,origin))
        httpProbe=r.json().then(a=>a.pairedVoiceProbe===true,()=>undefined);
    });
    await page.goto(origin + '/');
    await page.locator('#start').click({timeout: 12000});
    await page.waitForFunction(() => window.replay?.ready(), null, {timeout: 60000});
    if (!toolDigest || activeRoom !== Boolean(room)) throw Error('Unexpected voice route');
    if (agentFloor!==reversible) throw Error('Unexpected interruption policy');
    const deviceProbe=await page.evaluate(()=>window.replay.pairedVoiceProbe()) ?? await httpProbe;
    voices.counts.pairedVoiceProbe=verifyProbe(voices.probe,serverProbe,deviceProbe);
    epoch = await page.evaluate(s => window.replay.feed(s), source.toString('base64'));
    await page.waitForFunction(() => window.replay.ended(), null, {polling: 200, timeout: durationMs + 10000});
    await page.waitForTimeout(tailMs);
    wire = await page.evaluate(t => window.replay.finish(t), epoch);
    if (await page.locator('#stop').isVisible()) await page.locator('#stop').click({timeout: 3000});
  } finally {
    await browser?.close();
    await h5.dispose();
  }

  for (const ref of wire.refs) ref.doneMs = delivery.get(ref.id)?.ms ?? ref.ms;
  const sent=Buffer.concat(received);
  if (room && voices.models.asrModel==='seed-asr-realtime-2.5-261225' &&
      env.VOICE_ULTRA_SEED_CONVERSATION==='1' && voices.counts.asrContext?.disabled)
    errors.push('asr-context-unavailable');
  const uplink=mic.length ? Buffer.concat(mic) : sent;
  if (mic.length) {
    if (ms>micMs || micMs-ms>220 || maxPendingMs>240) errors.push('asr-clock');
    if (!isolating && !sent.equals(uplink)) errors.push('unrequested-audio-change');
    if (isolating && sent.equals(uplink)) errors.push('ineffective-isolation');
  }
  const decodedMic=plan.decodedMic ? decodedEvidence(source,uplink,wire) : undefined;
  if (micLeadMs!==undefined) {
    decodedMic.leadMs=micLeadMs;
    if (decodedMic.offsetMs!==micLeadMs) errors.push('microphone-pre-roll');
  }
  const child = spawnSync(process.env.VOICE_TEST_PYTHON ?? 'python3',
    [fileURLToPath(new URL('ultra-h5-correlate.py', import.meta.url))],
    {env: {...publicEnv(), OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1'}, encoding: 'utf8',
      input: JSON.stringify({tap: wire, epoch, source: levels(source), received: levels(uplink), clock: mic.length ? micClock : clock,
        original:source.toString('base64'), uplink:uplink.toString('base64')})});
  if (child.status !== 0) throw Error('Waveform verification failed. Check python3, numpy and scipy.');
  const {input, answers: stats, activity} = JSON.parse(child.stdout);
  if (probe && events.filter(e=>e.type==='speaker-observer').length!==1) errors.push('missing-speaker-observer');
  const result = assessReplay({epoch, durationMs, wire, stats, delivery, finals, input, errors, streams,
    receivedMs: ms, activity, decodedMic});
  traceReplayTools(result, wire, epoch, events);
  return {run: randomUUID(), runtime, mode: plan.mode, model: route.model, effort: route.effort, streams, toolDigest, reversible,
    ...voices.models, voiceCounts:voices.counts, ...inputPlan, input, ...result, decodedMic,
    ...(mic.length ? {separation:{micMs, sentMs:ms, maxPendingMs, isolating}} : {}), ...(probe ? {speakerEndProbe:probe} : {})};
}

const [file, flag, extra] = process.argv.slice(2);
if (!file || (flag && !['--show-text', '--describe'].includes(flag)) || extra)
  throw Error('Pass plan.json [--show-text | --describe]');
try {
  const plan = JSON.parse(await readFile(file, 'utf8'));
  const result = await replay(plan, process.env, flag === '--show-text', flag === '--describe');
  console.log(JSON.stringify(result));
  // Zero means the measurement is usable. It says nothing about relevance.
  if (result.issues?.length) process.exitCode = 1;
} catch (error) {
  // Invalid JSON, browser and provider errors can contain the original input.
  console.error('Replay did not complete. Check the private plan, providers and test host.');
  if (flag === '--show-text') console.error(error);
  process.exitCode = 2;
}
