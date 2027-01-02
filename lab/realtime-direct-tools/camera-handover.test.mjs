import test from 'node:test';
import assert from 'node:assert/strict';
import {createCameraHandover} from './camera-handover.mjs';

const fakeVoice = name => {
  const v = {name, audio: 0, images: 0, results: [], completed: [], adopted: [], held: false, closed: false, busy: false, ready: true, recalled: null,
    connect: async () => {}, sendAudio() { v.audio++; }, sendImage() { v.images++; return true; }, idle: () => !v.busy,
    submitToolResult(id, r) { v.results.push([id, r]); }, adoptBackgroundTool(id) { v.adopted.push(id); },
    completeBackgroundTool(id, r) { v.completed.push([id, r]); }, hold(on) { v.held = on; }, close() { v.closed = true; },
    recentTurns: () => [{role: 'user', text: '你好'}], recall(turns, note) { v.recalled = {turns, note}; }, speakProgress(text) { v.spoke = text; }};
  return v;
};
function setup({quiet = () => true, callerSpeaking = () => false, switched = () => {}} = {}) {
  let clock = 0; const timers = []; const logs = [];
  const primary = fakeVoice('ultra'); let vision = null, told = null;
  const h = createCameraHandover({primary, quiet, callerSpeaking, switched, bytesPerMs: 1, pace: {turns: 16, checkMs: 300, offMs: 12000, prerollMs: 10}, now: () => clock, log: e => logs.push(e.step),
    setTimer: (fn, ms) => { const t = {fn, at: clock + ms}; timers.push(t); return t; }, clearTimer: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    openVision: turns => { told = turns; vision = fakeVoice('seedrealtime'); return vision; }});
  const advance = async ms => {
    clock += ms; await new Promise(r => setImmediate(r));
    for (let due = timers.find(t => t.at <= clock); due; due = timers.find(t => t.at <= clock)) { timers.splice(timers.indexOf(due), 1); due.fn(); }
    await new Promise(r => setImmediate(r));
  };
  return {h, primary, vision: () => vision, told: () => told, logs, advance, frame: () => h.bridge.sendImage(Buffer.from('jpeg')), tick: () => clock};
}

test('the first frame opens the seeing voice with the conversation, and it has the call at a quiet moment', async () => {
  const t = setup();
  assert.equal(t.h.active, 'primary');
  assert.equal(t.frame(), true);
  assert.deepEqual(t.told(), [{role: 'user', text: '你好'}]);
  await t.advance(0);
  assert.equal(t.h.active, 'vision');
  assert.equal(t.primary.held, true);
  t.h.bridge.sendAudio(Buffer.alloc(2));
  assert.equal(t.vision().audio, 1, 'the seeing voice hears the caller');
  assert.equal(t.primary.audio, 1, 'Ultra goes on hearing the line');
  t.h.bridge.speakProgress('好的');
  assert.equal(t.vision().spoke, '好的', 'everything else goes to the voice that has the call');
});

test('no hand-over while someone is speaking or a reply is being said: it waits for a quiet moment', async () => {
  let talking = true;
  const t = setup({quiet: () => !talking});
  t.frame();
  await t.advance(0);
  assert.equal(t.h.active, 'primary');
  t.primary.busy = true; talking = false;
  await t.advance(400);
  assert.equal(t.h.active, 'primary', 'Ultra is still answering');
  t.primary.busy = false; t.frame();
  await t.advance(400);
  assert.equal(t.h.active, 'vision');
});

test('camera off: Ultra has the call again with what was said meanwhile, and the seeing voice is closed', async () => {
  const t = setup();
  t.frame(); await t.advance(0);
  t.h.heard('user', '你看这是什么');
  t.h.heard('assistant', '这是一只陶瓷杯。');
  await t.advance(5000);
  assert.equal(t.h.active, 'vision', 'a still picture sends few frames: not off yet');
  for (let i = 0; i < 10; i++) await t.advance(1500);
  assert.equal(t.h.active, 'primary');
  assert.equal(t.primary.held, false);
  assert.deepEqual(t.primary.recalled.turns, [{role: 'user', text: '你看这是什么'}, {role: 'assistant', text: '这是一只陶瓷杯。'}]);
  assert.match(t.primary.recalled.note, /摄像头/u);
  assert.equal(t.vision().closed, true);
});

test('a tool\'s result goes back to the voice that asked; a long task\'s result is said by the voice that has the call', async () => {
  const t = setup();
  t.h.owns('sync-1', t.primary);
  t.h.owns('task-1', t.primary);
  t.frame(); await t.advance(0);
  t.h.bridge.submitToolResult('sync-1', {ok: true});
  assert.deepEqual(t.primary.results, [['sync-1', {ok: true}]]);
  t.h.bridge.completeBackgroundTool('task-1', {result: '订好了'});
  assert.deepEqual(t.vision().adopted, ['task-1']);
  assert.deepEqual(t.vision().completed, [['task-1', {result: '订好了'}]]);
});

test('the seeing voice failing gives the call back to Ultra at once', async () => {
  const t = setup();
  t.frame(); await t.advance(0);
  const seeing = t.vision();
  t.h.lost(seeing, 'vision-error');
  assert.equal(t.h.active, 'primary');
  assert.equal(t.primary.held, false);
  assert.equal(seeing.closed, true);
  t.frame();
  assert.notEqual(t.vision(), seeing, 'a later frame opens it again');
});

test('a camera shared only a moment closes the seeing voice before it has the call', async () => {
  let talking = true;
  const t = setup({quiet: () => !talking});
  t.frame(); await t.advance(0);
  for (let i = 0; i < 50; i++) await t.advance(300);
  assert.equal(t.h.active, 'primary');
  assert.equal(t.vision().closed, true);
  assert.equal(t.primary.held, false);
});

test('a still picture keeps the camera on: its repeats and held-back frames count, and go to the seeing voice', async () => {
  const t = setup();
  t.frame(); await t.advance(0);
  let repeats = 0, held = 0;
  t.vision().repeatImage = () => { repeats++; return true; };
  t.vision().holdFrame = () => { held++; };
  for (let i = 0; i < 20; i++) { t.h.bridge.cameraSeen(); if (i % 2) t.h.bridge.repeatImage(); else t.h.bridge.holdFrame(Buffer.from('j')); await t.advance(2000); }
  assert.equal(t.h.active, 'vision', '40 s of a still picture: the camera is still on');
  assert.equal(repeats + held, 20);
  for (let i = 0; i < 6; i++) await t.advance(2500);
  assert.equal(t.h.active, 'primary');
});

test('the caller speaking with the camera on: the seeing voice has the call at once, Ultra stops, and it hears their words from the start', async () => {
  let speaking = false; const switches = [];
  const t = setup({quiet: () => false, callerSpeaking: () => speaking, switched: (to, why) => switches.push([to, why])});
  t.primary.busy = true;
  let yielded = 0; t.primary.yieldCall = () => { yielded++; t.primary.held = true; };
  t.frame(); await t.advance(0);
  assert.equal(t.h.active, 'primary', 'Ultra is still telling its story');
  for (let i = 0; i < 5; i++) t.h.bridge.sendAudio(Buffer.alloc(4));
  assert.equal(t.vision().audio, 2, 'until then, a quiet line kept behind by the last moment');
  speaking = true;
  await t.advance(300);
  assert.equal(t.h.active, 'vision');
  assert.equal(yielded, 1, 'what Ultra was saying, and what it had queued, stops');
  assert.deepEqual(switches, [['vision', 'caller']]);
  assert.equal(t.vision().audio, 5, 'a quiet line behind, then the last moment of their audio in its place: as much as was said, no more');
});

test('the frame that opened the seeing voice is shown to it once it is ready', async () => {
  const t = setup();
  let open = null, isReady = false; const shown = [];
  const h = createCameraHandover({primary: t.primary, quiet: () => false, now: () => 0, setTimer: () => ({unref() {}}), clearTimer: () => {},
    openVision: () => { const v = fakeVoice('seedrealtime'); v.connect = () => new Promise(r => { open = r; });
      v.sendImage = jpeg => { if (!isReady) return false; shown.push(String(jpeg)); return true; }; return v; }});
  h.bridge.sendImage(Buffer.from('first'));
  assert.deepEqual(shown, [], 'a voice not yet connected drops a frame');
  isReady = true; open();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(shown, ['first']);
});

test('主动说话 switched on with the camera reaches the seeing voice: at its opening, or at once if it is open', async () => {
  let options = null, switched = [];
  const primary = fakeVoice('ultra');
  const h = createCameraHandover({primary, quiet: () => true, now: () => 0, setTimer: () => ({unref() {}}), clearTimer: () => {},
    openVision: (turns, o) => { options = o; const v = fakeVoice('seedrealtime'); v.setProactive = async on => { switched.push(on); return on; }; return v; }});
  assert.equal(await h.bridge.setProactive(true), true, 'taken before the seeing voice is open');
  h.bridge.sendImage(Buffer.from('jpeg'));
  assert.deepEqual(options, {proactive: true});
  assert.deepEqual(switched, [], 'opened with it, not switched after');
  assert.equal(await h.bridge.setProactive(false), false);
  assert.deepEqual(switched, [false]);
});

test('the page closing the camera gives the call back at once, over what the seeing voice says, and a late frame does not open it again', async () => {
  let talking = true; const switches = [];
  const t = setup({quiet: () => !talking, callerSpeaking: () => talking, switched: (to, why) => switches.push([to, why])});
  t.frame(); await t.advance(0);
  assert.equal(t.h.active, 'vision');
  t.vision().busy = true;
  assert.equal(t.h.bridge.cameraOff(), true);
  assert.equal(t.h.active, 'primary');
  assert.equal(t.vision().closed, true);
  assert.equal(t.primary.held, false);
  assert.deepEqual(switches.at(-1), ['primary', 'camera-closed']);
  const closedVoice = t.vision();
  await t.advance(500);
  assert.equal(t.frame(), false, 'a frame already on its way');
  assert.equal(t.vision(), closedVoice, 'no seeing voice opened for it');
  await t.advance(2000);
  t.frame(); await t.advance(0);
  assert.notEqual(t.vision(), closedVoice, 'the camera shared again opens it again');
});

test('camera off found from the frames stopping: given back at once when the caller speaks, not after they stop', async () => {
  let talking = false;
  const t = setup({quiet: () => !talking, callerSpeaking: () => talking});
  t.frame(); await t.advance(0);
  assert.equal(t.h.active, 'vision');
  talking = true;
  await t.advance(13000);
  assert.equal(t.h.active, 'primary');
  assert.equal(t.vision().closed, true);
});

test('the camera closed before the seeing voice had the call: it is closed, and Ultra keeps the call', async () => {
  const t = setup({quiet: () => false});
  t.frame(); await t.advance(0);
  assert.equal(t.h.active, 'primary');
  assert.equal(t.h.bridge.cameraOff(), true);
  assert.equal(t.vision().closed, true);
  assert.equal(t.h.active, 'primary');
  assert.equal(t.h.bridge.cameraOff(), false, 'nothing more to close');
});

test('Ultra: the first attachment waits for one accepted send, not a live frame tick', async () => {
  const {deliverCameraFrame} = await import('./live-frame.mjs');
  const shown = [];
  let ready;
  const {bridge} = createCameraHandover({primary:fakeVoice('ultra'), openVision:()=>({
    connect:()=>new Promise(r=>{ready=r;}),
    sendImage:(jpeg,options)=>{shown.push([String(jpeg),options.still]);return true;},
  })});
  const call = {bridge, state:{}, traits:{}};
  const send = () => deliverCameraFrame(call,Buffer.from('chosen'),{still:true,attachment:true});
  bridge.cameraOff();
  assert.equal(deliverCameraFrame(call,Buffer.from('stale'),{still:true}),false);
  const receipt = send();
  assert.equal(typeof receipt.then,'function');
  assert.equal(bridge.sendImage(Buffer.from('late')),false);
  assert.deepEqual(shown,[]);
  ready();
  assert.equal(await receipt,true);
  assert.deepEqual(shown,[['chosen',true]]);
  assert.equal(await send(),true);
  assert.equal(shown.length,2);
  bridge.close();
});

test('a cold still is not acknowledged or replayed after cancellation, timeout or refusal', async () => {
  for (const reason of ['close','cameraOff','timeout','lost','refuse','reject']) {
    let ready, fail, timeout, sent = 0;
    const vision = {connect:()=>new Promise((r,j)=>{ready=r;fail=j;}),sendImage:()=>{sent++;return false;}};
    const h = createCameraHandover({primary:fakeVoice('ultra'),openVision:()=>vision,
      setTimer:(fn,ms)=>{if(ms===12000) timeout=fn;return {};},clearTimer(){}});
    const result = h.bridge.sendImage(Buffer.from('photo'),{still:true});
    if (reason==='timeout') timeout();
    if (reason==='lost') h.lost(vision);
    if (reason==='reject') fail(Error('offline'));
    if (reason==='close'||reason==='cameraOff') h.bridge[reason]();
    ready();
    assert.equal(await result,false,reason);
    assert.equal(sent,reason==='refuse'?1:0,reason);
    h.bridge.close();
  }
});

test('a verified board quote reaches its originating voice with camera handover available', () => {
  const t = setup();
  const seen = [];
  t.primary.submitToolResult = (...args) => seen.push(args);
  const receipt = {changed:false, result:'原文“早餐”'};
  const options = {boardRead:'早餐'};
  t.h.owns('q', t.primary);
  t.h.bridge.submitToolResult('q', receipt, options);
  assert.deepEqual(seen, [['q', receipt, options]]);
  t.h.bridge.close();
});
