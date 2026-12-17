import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import * as ws from 'ws';
import {createCallPolicy,parsePolicy} from './call-policy.mjs';
import {createPstnBridge} from './bridge.mjs';
import {tone} from './mock-carrier.mjs';
import {createMacContinuityLine,readCallSurfaces,sameNumber} from './mac-continuity.mjs';
import {createMacHost} from './mac-host.mjs';
import {CALLEE,floatAudio,ME,NOON,policyConfig,SESSION,TOKEN,until,voiceFixture} from './voice-fixture.mjs';
// Audio the model received that is not the silence sent while the phone rings.
const voiced = e => e.type === 'input_audio_buffer.append' && Buffer.from(e.audio, 'base64').some(b => b !== 0);

// A scripted Mac. The confirmation banner copies the accessibility tree seen on
// macOS 26.1 (Notification Center, FACETIME_NOTIFICATION, 呼叫 / 取消) with a
// fixture number. The in-call window (结束 button, 正在呼叫… / mm:ss timer) is an
// assumption until the first real call; tests pin the behaviour, not Apple's UI.
const banner = number => ({surface:'NotificationCenter', pid:1, window:0, title:'Notification Center', elements:[
  {role:'AXWindow', title:'Notification Center', path:[0]},
  {role:'AXGroup', id:'AXNotificationListItems', path:[0, 0, 0, 0]},
  {role:'AXGroup', id:'FACETIME_NOTIFICATION', path:[0, 0, 0, 0, 0]},
  {role:'AXGenericElement', id:'AvatarView', desc:'电话', path:[0, 0, 0, 0, 0, 0, 0]},
  {role:'AXGenericElement', desc:`\u202d${number}\u202c、主号、点按以呼叫`, path:[0, 0, 0, 0, 0, 0, 1]},
  {role:'AXStaticText', desc:`\u202d${number}\u202c`, path:[0, 0, 0, 0, 0, 0, 1, 0]},
  {role:'AXStaticText', desc:'主号', path:[0, 0, 0, 0, 0, 0, 1, 1]},
  {role:'AXStaticText', desc:'点按以呼叫', path:[0, 0, 0, 0, 0, 0, 1, 2]},
  {role:'AXButton', desc:'呼叫', path:[0, 0, 0, 0, 0, 0, 2]},
  {role:'AXButton', desc:'取消', path:[0, 0, 0, 0, 0, 0, 3]},
]});
// Things that must never be mistaken for a call: widgets with times, Recents rows.
const clutter = {surface:'NotificationCenter', pid:1, window:1, title:'', elements:[
  {role:'AXGroup', id:'widget-local:com.apple.weather', desc:'天气', path:[1, 0, 0]},
  {role:'AXUnknown', desc:'06:44', path:[1, 0, 0, 1, 5]},
]};
const phoneWindow = extra => ({surface:'Phone', pid:2, window:0, title:'电话', elements:[
  {role:'AXWindow', id:'SceneWindow', title:'电话', path:[0]},
  {role:'AXButton', id:'recentCall--CallDirectionOutgoing', desc:'138 0000 0000、去电 主号、昨天', path:[0, 0, 0, 2, 0]},
  {role:'AXStaticText', desc:'12:30', path:[0, 0, 0, 2, 1]},
  ...extra,
]});
const callWindow = ({timer = null, status = null}) => phoneWindow([
  ...(status ? [{role:'AXStaticText', value:status, path:[0, 1, 0]}] : []),
  ...(timer ? [{role:'AXStaticText', value:timer, path:[0, 1, 1]}] : []),
  {role:'AXButton', desc:'静音', path:[0, 1, 2]},
  {role:'AXButton', desc:'结束', path:[0, 1, 3]},
]);
const mmss = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

/** callee: answer | busy | vanish | ring | reject-text. Times in ms after 呼叫. */
function fakeMac({callee = 'answer', ringMs = 120, shownNumber = CALLEE, ready = {ok:true, problems:[]}, promptAppears = true,
  endWorks = true, snapshotFails = () => false, wide = false} = {}) {
  const log = [], audios = [];
  let prompt = false, call = null, t0 = 0;
  const state = () => {
    if (!call) return null;
    const ms = Date.now() - t0;
    if (call.gone) return null;
    if (callee === 'answer' && ms >= ringMs && !call.calleeHungUp) return {timer:mmss(Math.floor((ms - ringMs) / 100))};  // 10x clock
    if (callee === 'busy' && ms >= ringMs) return {status:'忙线'};
    if (callee === 'vanish' && ms >= ringMs) return null;
    return {status:'正在呼叫…'};
  };
  const host = {
    log, audios,
    readiness:async () => {log.push('readiness');return ready;},
    openDial:async to => {log.push(`open ${to}`);if (promptAppears) prompt = true;},
    snapshot:async () => {
      if (snapshotFails(log)) throw Error('AX timeout');
      const surfaces = [clutter];
      if (prompt) surfaces.push(banner(shownNumber === CALLEE ? '+86 138 0000 0000' : shownNumber));
      const s = state();
      if (s) surfaces.push(callWindow(s));else surfaces.push(phoneWindow([]));
      if (call && !s && !call.gone) call.gone = true;
      return {ok:true, surfaces};
    },
    press:async t => {
      log.push(`press ${t.label}`);
      if (t.label === '呼叫') {prompt = false;call = {};t0 = Date.now();}
      if (t.label === '取消') prompt = false;
      if (t.label === '结束' && endWorks) call = null;
      return {ok:true};
    },
    quitPhone:async () => {log.push('quit-phone');call = null;prompt = false;return {ok:true};},
    prepareRoute:async () => {log.push('route');return {phoneMic:'使用系统设置', defaultInput:'MacBook Air麦克风'};},
    restoreRoute:async saved => {log.push(`restore ${saved.defaultInput}`);},
    openAudio:() => {
      const a = new EventEmitter();a.written = [];a.closed = false;
      a.write = pcm => {a.written.push(pcm);return true;};
      a.close = () => {a.closed = true;};
      a.heardBytes = () => a.written.reduce((n, b) => n + b.length, 0);
      // wide: the real duplex helper (16 kHz up, 24 kHz down, flush on clear).
      if (wide) {a.rates = {up:16000, down:24000};a.flushes = 0;a.flush = () => {a.flushes++;};}
      /** The callee speaking: 20 ms frames of PCM16 at the leg's uplink rate, in real time. */
      const frame = wide ? 640 : 320;
      a.say = async pcm => {for (let i = 0; i < pcm.length; i += frame) {a.emit('audio', pcm.subarray(i, i + frame));await delay(20);}};
      audios.push(a);log.push('audio');return a;
    },
    hangUpRemotely() {if (call) call.calleeHungUp = true;call = null;},
  };
  return host;
}

async function macLine({voice, reportRef, target = CALLEE, ringTimeoutMs = 3000, token = TOKEN, ...mac} = {}) {
  const host = fakeMac(mac), audit = [];
  const line = createMacContinuityLine({host, audit:e => audit.push(e), pollMs:20, promptTimeoutMs:300, callUiTimeoutMs:300, noAnswerAfterMs:2000, hangupVerifyMs:200});
  const config = policyConfig();
  config.callees[0].number = target;
  const policy = createCallPolicy(parsePolicy(config, {macContinuity:true}), {now:() => NOON});
  const bridge = createPstnBridge({policy, dialer:line.dialer, media:line.media, ringTimeoutMs,
    voice:{url:voice.url, reportRef, token, wsModule:ws, readyTimeoutMs:1500}, fallbackPcm8k:tone(100), audit:e => audit.push(e)});
  return {host, line, policy, bridge, audit};
}

test('mac-continuity reads the observed confirmation banner and ignores clocks that are not a call', () => {
  const read = readCallSurfaces({surfaces:[clutter, banner('+86 138 0000 0000'), phoneWindow([])]});
  assert.equal(read.prompt.number, '8613800000000');
  assert.deepEqual(read.prompt.call, {surface:'NotificationCenter', path:[0, 0, 0, 0, 0, 0, 2], label:'呼叫'});
  assert.equal(read.prompt.cancel.label, '取消');
  assert.equal(read.call, null, 'widget times and Recents rows are not a call');
  assert(sameNumber('\u202d+86 138 0000 0000\u202c', CALLEE));
  assert(!sameNumber('+86 139 0000 0000', CALLEE));
  assert(!sameNumber('0000', CALLEE), 'a short or partial number never matches');
  const calling = readCallSurfaces({surfaces:[callWindow({status:'正在呼叫…'})]}).call;
  assert.equal(calling.timer, null);assert(calling.calling);assert.equal(calling.end.label, '结束');
  assert.equal(readCallSurfaces({surfaces:[callWindow({timer:'00:07'})]}).call.timer, '00:07');
  assert.equal(readCallSurfaces({surfaces:[callWindow({status:'忙线'})]}).call.failed, '忙线');
});

test('mac-continuity answered call: banner checked, 呼叫 pressed once, callee and V hear each other, callee hang-up ends Voice', async t => {
  const v = await voiceFixture();t.after(v.close);
  const m = await macLine({voice:v});
  const result = m.bridge.call({initiator:ME, to:CALLEE});
  await until(() => m.audit.some(e => e.type === 'pstn.voice-ready'), 'voice ready', 6000);
  assert(v.audit.some(e => e.type === 'call.created' && e.sessionKey === SESSION));
  // Audio is routed before the Phone app starts: it binds its devices at launch.
  assert.deepEqual(m.host.log.slice(0, 5), ['readiness', 'route', `open ${CALLEE}`, 'press 呼叫', 'audio']);
  const audio = m.host.audios[0];

  await audio.say(tone(300));
  await until(() => v.peers[0].sent.some(voiced), 'model hears the callee');
  v.peers[0].emit('message', Buffer.from(JSON.stringify({type:'response.created', response_id:'r1'})), false);
  v.peers[0].emit('message', Buffer.from(JSON.stringify({type:'response.output_audio.delta', response_id:'r1', delta:floatAudio(24000 * 0.4)})), false);
  await until(() => audio.heardBytes() >= 0.3 * 16000, 'V reaches the call microphone (BlackHole) at 8 kHz');

  m.host.hangUpRemotely();
  const outcome = await result;
  assert.equal(outcome.status, 'completed');assert.equal(outcome.endedBy, 'callee');assert.equal(outcome.dials, 1);assert.equal(outcome.redial, false);
  await until(() => audio.closed && m.host.log.includes('restore MacBook Air麦克风'), 'audio closed and route restored');
  assert.equal(m.host.log.filter(x => x === 'press 呼叫').length, 1);
  assert.equal(m.policy.active(), null);
});

test('mac-continuity wideband helper: Voice is ready when the callee picks up, audio passes at Voice rates, a clear flushes the helper', async t => {
  const v = await voiceFixture();t.after(v.close);
  const m = await macLine({voice:v, wide:true, ringMs:600});
  const result = m.bridge.call({initiator:ME, to:CALLEE});
  await until(() => m.audit.some(e => e.type === 'pstn.voice-ready'), 'voice ready', 6000);
  const ready = m.audit.find(e => e.type === 'pstn.voice-ready');
  assert.equal(ready.prewarmed, true);
  assert(ready.latencyMs < 100, `Voice was already up when the call connected (${ready.latencyMs} ms)`);
  assert(m.audit.findIndex(e => e.type === 'mac.connected') < m.audit.indexOf(ready));
  const audio = m.host.audios[0], provider = v.peers[0];

  await audio.say(tone(300, {rate:16000, amplitude:3000}));
  await until(() => provider.sent.some(voiced), 'model hears the callee');
  provider.emit('message', Buffer.from(JSON.stringify({type:'response.created', response_id:'r1'})), false);
  provider.emit('message', Buffer.from(JSON.stringify({type:'response.output_audio.started', response_id:'r1'})), false);
  for (let i = 0; i < 10; i++) provider.emit('message', Buffer.from(JSON.stringify({type:'response.output_audio.delta', response_id:'r1', delta:floatAudio(24000 * 0.4)})), false);
  // Voice paces the reply (a little ahead of real time); it reaches the helper
  // at 24 kHz as it arrives (8 kHz would be a third of these bytes).
  await until(() => audio.heardBytes() >= 48000 * 1.2, 'V reaches the helper at 24 kHz', 2500);
  assert.equal(audio.flushes, 0);
  await audio.say(tone(400, {rate:16000, amplitude:9000}));
  await until(() => m.audit.some(e => e.type === 'pstn.barge-in'), 'barge-in');
  await until(() => v.audit.some(e => e.type === 'audio.clear'), 'Voice cleared playout');
  await until(() => audio.flushes === 1, 'the helper dropped what the callee had not heard');

  m.host.hangUpRemotely();
  const outcome = await result;
  assert.equal(outcome.status, 'completed');assert.equal(outcome.endedBy, 'callee');
});

test('mac-continuity: V ending the call presses 结束 and verifies the call is gone', async t => {
  const v = await voiceFixture();t.after(v.close);
  const m = await macLine({voice:v});
  const result = m.bridge.call({initiator:ME, to:CALLEE});
  await until(() => m.audit.some(e => e.type === 'pstn.voice-ready'), 'voice ready', 6000);
  await v.directVoice.close(m.audit.find(e => e.type === 'pstn.voice-ready').voiceSessionId);
  const outcome = await result;
  assert.equal(outcome.endedBy, 'voice');
  await until(() => m.audit.some(e => e.type === 'mac.hung-up' && e.method === 'press-end'), 'hung up by pressing 结束');
  assert(!m.host.log.includes('quit-phone'));
});

test('mac-continuity: if 结束 does not end the call, the Phone app is quit as a last resort', async t => {
  const v = await voiceFixture();t.after(v.close);
  const m = await macLine({voice:v, endWorks:false});
  const result = m.bridge.call({initiator:ME, to:CALLEE});
  await until(() => m.audit.some(e => e.type === 'pstn.voice-ready'), 'voice ready', 6000);
  await v.directVoice.close(m.audit.find(e => e.type === 'pstn.voice-ready').voiceSessionId);
  await result;
  await until(() => m.audit.some(e => e.type === 'mac.hung-up' && e.method === 'quit-phone'), 'fell back to quitting Phone');
});

for (const [callee, reason] of [['busy', 'busy-or-rejected'], ['vanish', 'ended-before-answer'], ['ring', 'no-answer']]) {
  test(`mac-continuity ${callee}: one dial, ${reason}, hung up, Voice closed unheard, nothing redials`, async t => {
    const v = await voiceFixture();t.after(v.close);
    const m = await macLine({voice:v, callee, ringMs:150, ringTimeoutMs:900});
    const outcome = await m.bridge.call({initiator:ME, to:CALLEE});
    assert.equal(outcome.status, 'not-answered');assert.equal(outcome.reason, reason);assert.equal(outcome.dials, 1);assert.equal(outcome.redial, false);
    await delay(300);
    assert.equal(m.host.log.filter(x => x.startsWith('open ')).length, 1, 'tel: opened once');
    assert.equal(m.host.log.filter(x => x === 'press 呼叫').length, 1, '呼叫 pressed once');
    await until(() => v.peers.every(p => p.readyState === 3), 'the session opened while ringing is closed');
    assert(!v.peers.some(p => p.sent.some(e => e.type === 'input_audio_buffer.append' && Buffer.from(e.audio, 'base64').some(b => b !== 0))), 'Voice heard only silence');
    assert(m.host.audios.every(a => a.closed), 'audio helper stopped');
    assert(m.host.log.includes('restore MacBook Air麦克风'), 'route restored');
    if (callee === 'ring') assert(m.audit.some(e => e.type === 'mac.hung-up'), 'the ringing call was hung up before the line was released');
  });
}

test('mac-continuity never treats sound or a single timer flash as answered', async () => {
  // A snapshot showing a timer once, then 正在呼叫… again (UI flicker), then gone.
  let n = 0;const host = fakeMac({callee:'ring'});
  const snap = host.snapshot;
  host.snapshot = async () => {const s = await snap();if (host.log.includes('press 呼叫') && ++n === 3) s.surfaces = [callWindow({timer:'00:01'})];return s;};
  const line = createMacContinuityLine({host, pollMs:20, promptTimeoutMs:300, callUiTimeoutMs:300, noAnswerAfterMs:2000, hangupVerifyMs:200});
  let legs = 0;line.media.on('leg', () => legs++);
  const done = line.dialer.originate({to:CALLEE, uuid:'u1'});
  await delay(200);host.audios[0].emit('audio', tone(200));  // ringback on the line
  await delay(100);await line.dialer.cancel('u1');
  assert.equal((await done).answered, false);assert.equal(legs, 0);
});

test('mac-continuity walks away before dialing: not ready, no banner, or a banner for another number', async () => {
  for (const [opts, reason, logIncludes, logExcludes] of [
    [{ready:{ok:false, problems:['system-audio-permission']}}, 'line-not-ready', [], ['open ' + CALLEE]],
    [{promptAppears:false}, 'prompt-missing', ['open ' + CALLEE], ['press 呼叫']],
    [{shownNumber:'+86 139 0000 0000'}, 'prompt-mismatch', ['press 取消', 'restore MacBook Air麦克风'], ['press 呼叫']],
  ]) {
    const host = fakeMac(opts);
    const line = createMacContinuityLine({host, pollMs:20, promptTimeoutMs:200});
    const result = await line.dialer.originate({to:CALLEE, uuid:'u'});
    assert.equal(result.reason, reason);assert.equal(result.dialed, false);
    for (const x of logIncludes) assert(host.log.includes(x), `${reason}: ${x}`);
    for (const x of logExcludes) assert(!host.log.includes(x), `${reason}: not ${x}`);
  }
  const policy = createCallPolicy(parsePolicy(policyConfig()), {now:() => NOON});
  const line = createMacContinuityLine({host:fakeMac({ready:{ok:false, problems:['accessibility']}}), pollMs:20});
  const bridge = createPstnBridge({policy, dialer:line.dialer, media:line.media, voice:{url:'ws://127.0.0.1:9/', token:TOKEN, wsModule:ws}});
  const outcome = await bridge.call({initiator:ME, to:CALLEE});
  assert.equal(outcome.dials, 0, 'the bridge records that nothing was dialed');
});

test('mac-continuity: an unreadable screen while ringing is a failure, and the call is ended', async () => {
  const host = fakeMac({callee:'ring', snapshotFails:log => log.includes('audio')});
  const audit = [];
  const line = createMacContinuityLine({host, audit:e => audit.push(e), pollMs:20, promptTimeoutMs:300, callUiTimeoutMs:300, hangupVerifyMs:150});
  const result = await line.dialer.originate({to:CALLEE, uuid:'u2'});
  assert.equal(result.reason, 'state-unknown');assert.equal(result.answered, false);
  assert(host.log.includes('quit-phone'), 'could not see the end button, so Phone was quit');
});

test('mac-continuity: the call dropping out of view mid-call ends the leg; the screen going unreadable hangs up', async () => {
  const host = fakeMac();
  const line = createMacContinuityLine({host, pollMs:20, promptTimeoutMs:300, callUiTimeoutMs:300, hangupVerifyMs:150});
  const legs = [];line.media.on('leg', leg => legs.push(leg));
  assert.equal((await line.dialer.originate({to:CALLEE, uuid:'u3'})).answered, true);
  const reasons = [];legs[0].on('hangup', r => reasons.push(r));
  let broken = false;const snap = host.snapshot;host.snapshot = async () => {if (broken) throw Error('AX'); return snap();};
  broken = true;
  await until(() => reasons.length === 1, 'leg ended');
  assert.equal(reasons[0], 'remote-error');
  await until(() => host.log.includes('quit-phone'), 'hung up without a readable screen');
});

test('mac-host: tel: only for supported phone formats; tool calls carry exact labels; audio helper args', async () => {
  const calls = [];
  const spawn = (bin, args) => {
    calls.push([bin, ...args]);
    const child = new EventEmitter();child.stdout = new EventEmitter();child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), {writable:true, write:() => true, end:() => {}});child.kill = () => {};
    const reply = bin === '/usr/bin/osascript' ? (args[1].startsWith('output volume') ? '63' : '') :
      JSON.stringify(args[0] === 'press' ? {ok:true} : args[0] === 'default-input' ? {ok:true, defaultInput:args[2] ?? 'MacBook Air麦克风'} :
        args[0] === 'default-output' ? {ok:true, defaultOutput:args[2] ?? 'MacBook Air扬声器'} : {ok:true});
    setImmediate(() => {child.stdout.emit('data', reply + '\n');child.emit('close', 0);});
    return child;
  };
  const host = createMacHost({toolsDir:'/opt/v-pstn/mac', spawn});
  await assert.rejects(host.openDial('+8613800000000;rm'), /non-mainland/);
  await assert.rejects(host.openDial('10086'), /non-mainland/);
  await host.openDial(CALLEE);
  assert.deepEqual(calls.at(-1), ['/usr/bin/open', `tel:${CALLEE}`]);
  await host.press({surface:'NotificationCenter', path:[0, 0, 2], label:'呼叫'});
  assert.deepEqual(calls.at(-1), ['/opt/v-pstn/mac/pstn-mac-ui', 'press', '--surface', 'NotificationCenter', '--path', '0.0.2', '--expect', '呼叫']);
  const from = calls.length;
  const saved = await host.prepareRoute();
  assert.deepEqual(saved, {defaultInput:'MacBook Air麦克风', defaultOutput:'MacBook Air扬声器', volume:63});
  const route = calls.slice(from).map(c => c[0] === '/usr/bin/osascript' ? `osascript ${c[2]}` : c.slice(1).join(' '));
  assert.deepEqual(route, ['quit-phone', 'default-input', 'default-output', 'osascript output volume of (get volume settings)',
    'default-input --set BlackHole 2ch', 'default-output --set BlackHole 16ch', 'osascript set volume output volume 100']);
  const back = calls.length;
  await host.restoreRoute(saved);
  assert.deepEqual(calls.slice(back).map(c => c[0] === '/usr/bin/osascript' ? `osascript ${c[2]}` : c.slice(1).join(' ')),
    ['default-input --set MacBook Air麦克风', 'default-output --set MacBook Air扬声器', 'osascript set volume output volume 63']);
  host.openAudio({attemptId:'a'});
  assert.deepEqual(calls.at(-1), ['/opt/v-pstn/mac/pstn-mac-audio', 'duplex', '--rate', '16000', '--play-rate', '24000', '--play-buffer-ms', '120000', '--prefill-ms', '60', '--play-device', 'BlackHole 2ch', '--tap', 'name:avconferenced,name:Phone,name:callservicesd', '--mute']);
});

test('mac host readiness refuses unless the relay line is the configured one', async () => {
  const hostWith = (callerTail, relay) => createMacHost({toolsDir:'/opt/v-pstn/mac', callerTail, spawn:(bin, args) => {
    const child = new EventEmitter();child.stdout = new EventEmitter();child.stderr = new EventEmitter();child.kill = () => {};
    const reply = args[0] === 'relay-status' ? {ok:true, relayCallingEnabled:true, supportsTelephonyRelayCalling:true, ...relay}
      : args[0] === 'preflight' ? {permissions:{microphone:'granted', audioCapture:'granted'}, blackHole:{name:'BlackHole 2ch'}} : {ok:true, surfaces:[]};
    setImmediate(() => {child.stdout.emit('data', JSON.stringify(reply) + '\n');child.emit('close', 0);});
    return child;
  }});
  assert.deepEqual(await hostWith('4321', {outgoingCallerIdKnown:true, outgoingCallerIdTail:'4321'}).readiness(), {ok:true, problems:[]});
  // Continuity fell back to another iPhone on the same account: never dial.
  assert.deepEqual((await hostWith('4321', {outgoingCallerIdKnown:true, outgoingCallerIdTail:'9999'}).readiness()).problems, ['caller-line-mismatch']);
  assert.deepEqual((await hostWith('4321', {outgoingCallerIdKnown:false, outgoingCallerIdTail:null}).readiness()).problems, ['caller-line-mismatch']);
  assert.deepEqual((await hostWith(undefined, {outgoingCallerIdKnown:true, outgoingCallerIdTail:'4321'}).readiness()).problems, ['caller-line-unconfigured']);
});

test('mac host readiness falls back to the last relay device when macOS reports no caller id', async () => {
  const hostWith = (opts, relay) => createMacHost({toolsDir:'/opt/v-pstn/mac', ...opts, spawn:(bin, args) => {
    const child = new EventEmitter();child.stdout = new EventEmitter();child.stderr = new EventEmitter();child.kill = () => {};
    const reply = args[0] === 'relay-status' ? {ok:true, relayCallingEnabled:true, supportsTelephonyRelayCalling:true, outgoingCallerIdKnown:false, outgoingCallerIdTail:null, ...relay}
      : args[0] === 'preflight' ? {permissions:{microphone:'granted', audioCapture:'granted'}, blackHole:{name:'BlackHole 2ch'}} : {ok:true, surfaces:[]};
    setImmediate(() => {child.stdout.emit('data', JSON.stringify(reply) + '\n');child.emit('close', 0);});
    return child;
  }});
  const SIM_IPHONE = '00000000-AAAA-BBBB-CCCC-000000000001', OTHER = '00000000-AAAA-BBBB-CCCC-000000000002';
  assert.deepEqual((await hostWith({callerTail:'4321', callerDevice:SIM_IPHONE}, {lastOutgoingDevice:SIM_IPHONE}).readiness()).problems, []);
  // The last relayed call went out on someone else's iPhone: refuse until a person checks.
  assert.deepEqual((await hostWith({callerTail:'4321', callerDevice:SIM_IPHONE}, {lastOutgoingDevice:OTHER}).readiness()).problems, ['caller-line-mismatch']);
  assert.deepEqual((await hostWith({callerTail:'4321'}, {lastOutgoingDevice:SIM_IPHONE}).readiness()).problems, ['caller-line-mismatch']);
  // A reported caller id still wins over the device id.
  assert.deepEqual((await hostWith({callerTail:'4321', callerDevice:SIM_IPHONE}, {outgoingCallerIdTail:'9999', lastOutgoingDevice:SIM_IPHONE}).readiness()).problems, ['caller-line-mismatch']);
});

test('the in-call banner seen on macOS 26.1 reads as ringing, then answered with its timer', () => {
  const surface = text => ({surface:'NotificationCenter', pid:1, window:0, title:'Notification Center', elements:[
    {role:'AXWindow', title:'Notification Center', path:[0]},
    {role:'AXGroup', id:'FACETIME_NOTIFICATION', path:[0, 0]},
    {role:'AXGenericElement', desc:text, path:[0, 0, 0]},
    ...['拨号键盘', 'FaceTime视频', '静音', '更多', '结束'].map((desc, i) => ({role:'AXButton', desc, path:[0, 0, 1 + i]})),
    // A world clock widget elsewhere in Notification Center is not a call timer.
    {role:'AXGroup', id:'widget-local:com.apple.clock', path:[0, 9]}, {role:'AXUnknown', desc:'上海, 12:55 下午, 今天, +0小时', path:[0, 9, 0]}]});
  const ringing = readCallSurfaces({surfaces:[surface('‪+86 138 0000 0000‬、使用你的iPhone…')]}).call;
  assert.equal(ringing.end.label, '结束');assert.equal(ringing.timer, null);assert(ringing.calling);
  const answered = readCallSurfaces({surfaces:[surface('‪+86 138 0000 0000‬、使用你的iPhone - 、0:12')]}).call;
  assert.equal(answered.timer, '0:12');assert(!answered.calling);
});

const fixed = '+862160000000'; // fixture only; fakeMac never uses the OS
test('Shanghai landline: exact banner match, Mac only, still requires admission', () => {
  for (const display of ['021-6000 0000', '(021) 60000000', '+86 21 6000 0000']) assert(sameNumber(display, fixed));
  for (const display of ['60000000','01060000000','02160000000,1','+1 02160000000','02160000001']) assert(!sameNumber(display, fixed));
  assert(!sameNumber('+1 13800000000', CALLEE));
  const config = policyConfig();
  config.callees[0].number = fixed;
  assert.throws(() => parsePolicy(config), /mainland/);
  const policy = createCallPolicy(parsePolicy(config, {macContinuity:true}));
  assert.equal(policy.admit({initiator:ME,to:fixed+';1'}).reason,'number-format');
  assert.equal(policy.admit({initiator:ME,to:'+862160000001'}).reason,'callee-not-consented');
  assert.equal(policy.admit({initiator:'ou_other',to:fixed}).reason,'initiator-not-designated');
  delete config.callees[0].consent;
  assert.throws(() => parsePolicy(config, {macContinuity:true}), /consent/);
});

test('Shanghai rehearsal: wrong area cancels, correct banner dials once even if busy', async t => {
  const v = await voiceFixture();t.after(v.close);
  for (const [shownNumber, dials] of [['010-60000000',0], ['021-60000000',1]]) {
    const m = await macLine({voice:v, target:fixed, shownNumber, callee:'busy'});
    const result = await m.bridge.call({initiator:ME,to:fixed});
    assert.equal(result.dials,dials);
    assert.equal(result.reason,dials ? 'busy-or-rejected' : 'prompt-mismatch');
    assert.equal(m.host.log.filter(x => x === 'press 呼叫').length,dials);
    assert(m.host.log.includes('restore MacBook Air麦克风'));
  }
});

test('wideband outbound: prepared greeting reaches a silent handset only after the Mac detects pickup',async t=>{
  const ref='5a349805-69c0-4507-a1a8-12925c29e7bf';
  const ultra={createAsr:()=>({async connect(){},append(){},close(){}}),
    async *chat(){assert.fail('opening should not wait for a chat turn');},
    async speak(_,o){o.onPcm(tone(160,{rate:24000}));}};
  const v=await voiceFixture({model:'ultra'},{ultra,phoneOrder:()=>({sessionKey:SESSION,deviceId:'pstn-line',brief:'确认明天是否营业',expires:Date.now()+60000})});
  t.after(v.close);
  const m=await macLine({voice:v,reportRef:ref,wide:true,ringMs:350});
  const done=m.bridge.call({initiator:ME,to:CALLEE});
  await until(()=>m.host.audios[0] && v.audit.some(e=>e.stage==='ready'),'ringing');
  assert.equal(m.host.audios[0].heardBytes(),0);
  await until(()=>m.host.audios[0].heardBytes()>0,'first audio without callee speech');
  const first=m.audit.find(e=>e.type==='pstn.first-audio');
  assert(m.audit.findIndex(e=>e.type==='mac.connected')<m.audit.indexOf(first));
  assert.equal(m.audit.filter(e=>e.type==='pstn.first-audio').length,1);
  t.diagnostic('local simulated pickup to first PCM: '+first.latencyMs+' ms');
  m.host.hangUpRemotely();
  assert.equal((await done).dials,1);
});
