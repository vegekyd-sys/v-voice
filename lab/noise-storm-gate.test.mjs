import test from 'node:test';
import assert from 'node:assert/strict';
import { createNoiseStormGate, frameLevel, NOISE_STORM } from './noise-storm-gate.mjs';

// Made-up signals only: a tone at a given amplitude stands for the caller's voice, a quieter one for the radio.
const frame = amplitude => { const b = Buffer.alloc(640); for (let i = 0; i < 320; i++) b.writeInt16LE(Math.round(Math.sin(i / 3) * amplitude), i * 2); return b; };
const clock = () => { let t = 0; return { now: () => t, tick: ms => { t += ms; } }; };
const feed = (gate, c, amplitude, ms) => { const out = []; for (let i = 0; i < ms / 20; i++) { out.push(gate.push(frame(amplitude))); c.tick(20); } return out; };
const loud = out => out.filter(f => frameLevel(f) > 50).length;

function callerTurn(gate, c, amplitude = 6000, text = '帮我看看明天的安排') {
  gate.turnStarted(); feed(gate, c, amplitude, 1200); gate.turnCompleted(text);
}

test('a quiet call is never gated, however its turns go', () => {
  const c = clock(), changes = [], gate = createNoiseStormGate({ now: c.now, onChange: x => changes.push(x) });
  for (let i = 0; i < 6; i++) { callerTurn(gate, c); gate.replyAudio(); feed(gate, c, 30, 3000); }
  assert.equal(gate.state().storm, false);
  assert.deepEqual(changes, []);
  assert.equal(loud(feed(gate, c, 1000, 400)), 20, 'nothing turned down');
});

test('scraps recognised again and again with no answer start a storm, and the noise under the caller is turned down', () => {
  const c = clock(), changes = [], gate = createNoiseStormGate({ now: c.now, onChange: x => changes.push(x) });
  callerTurn(gate, c, 6000); gate.replyAudio(); // the caller's own voice: about 72 dB
  for (let i = 0; i < NOISE_STORM.STORM_TURNS; i++) { gate.turnStarted(); feed(gate, c, 1500, 900); gate.turnCompleted('左边'); }
  assert.equal(gate.state().storm, true);
  assert.equal(changes[0].state, 'on');
  assert.ok(changes[0].callerDb > 70 && changes[0].thresholdDb < changes[0].callerDb, JSON.stringify(changes[0]));
  // The radio (12 dB under the caller) no longer reaches the service; the caller still does, whole.
  assert.equal(loud(feed(gate, c, 1500, 1000)), 0);
  assert.ok(loud(feed(gate, c, 6000, 1000)) >= 48, 'the caller passes (all but the first 40 ms)');
  const after = feed(gate, c, 1500, 1000);
  assert.ok(loud(after.slice(0, 9)) >= 8 && loud(after.slice(11)) === 0, 'a short hang after the caller, then down again');
  // A faint hiss with none of the radio in it, never exact zeros.
  const hiss = after.at(-1);
  assert.ok(hiss.some(byte => byte !== 0));
  assert.ok(frameLevel(hiss) < 25);
});

test('a storm before the caller said anything is gated over the noise itself', () => {
  const c = clock(), changes = [], gate = createNoiseStormGate({ now: c.now, onChange: x => changes.push(x) });
  feed(gate, c, 1500, 3000);
  for (let i = 0; i < NOISE_STORM.STORM_TURNS; i++) { gate.turnStarted(); feed(gate, c, 1500, 900); gate.turnCompleted('好'); }
  assert.equal(gate.state().callerDb, null);
  assert.ok(Math.abs(gate.state().thresholdDb - (frameLevel(frame(1500)) + NOISE_STORM.NOISE_MARGIN_DB)) < 1);
  assert.equal(loud(feed(gate, c, 1500, 1000)), 0);
  assert.ok(loud(feed(gate, c, 9000, 1000)) >= 45);
});

test('an answer of V\'s between the scraps means they were heard: no storm', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  for (let i = 0; i < 8; i++) { gate.turnStarted(); feed(gate, c, 1500, 900); gate.turnCompleted('好的'); if (i % 3 === 2) gate.replyAudio(); }
  assert.equal(gate.state().storm, false);
});

test('scraps too far apart are not a storm', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  for (let i = 0; i < 6; i++) { gate.turnStarted(); feed(gate, c, 1500, 900); gate.turnCompleted('好'); feed(gate, c, 30, NOISE_STORM.STORM_WINDOW_MS / 2); }
  assert.equal(gate.state().storm, false);
});

test('empty recognitions do not count; the storm ends once the line is quiet again', () => {
  const c = clock(), changes = [], gate = createNoiseStormGate({ now: c.now, onChange: x => changes.push(x) });
  callerTurn(gate, c, 6000); gate.replyAudio();
  for (let i = 0; i < 6; i++) { gate.turnStarted(); feed(gate, c, 1500, 900); gate.turnCompleted('。'); }
  assert.equal(gate.state().storm, false);
  for (let i = 0; i < NOISE_STORM.STORM_TURNS; i++) { gate.turnStarted(); feed(gate, c, 1500, 900); gate.turnCompleted('前面路口'); }
  assert.equal(gate.state().storm, true);
  feed(gate, c, 30, 6000 + NOISE_STORM.QUIET_MS + 200);
  assert.equal(gate.state().storm, false);
  assert.equal(changes.at(-1).state, 'off');
  assert.equal(changes.at(-1).why, 'quiet');
  assert.ok(changes.at(-1).gatedPct > 0);
});

test('the caller\'s voice is learned only from turns with words that V answered, before the storm', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  callerTurn(gate, c, 6000, '嗯'); // too short to be sure it is the caller's voice
  gate.replyAudio();
  assert.equal(gate.state().callerDb, null);
  callerTurn(gate, c, 6000); gate.replyAudio();
  const voice = gate.state().callerDb;
  // A loud radio's sentences, recognised and never answered, before and during the storm.
  for (let i = 0; i < NOISE_STORM.STORM_TURNS + 2; i++) { gate.turnStarted(); feed(gate, c, 12000, 900); gate.turnCompleted('今天的路况很好'); }
  assert.equal(gate.state().storm, true);
  assert.equal(gate.state().callerDb, voice, 'unanswered sentences do not move it');
  gate.replyAudio();
  assert.equal(gate.state().callerDb, voice, 'nor does an answer in the storm');
});

test('audio in pieces of any size comes out whole frames, in order', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  const input = Buffer.concat([frame(1000), frame(1000), frame(1000)]);
  const out = Buffer.concat([gate.push(input.subarray(0, 500)), gate.push(input.subarray(500, 1700)), gate.push(input.subarray(1700))]);
  assert.deepEqual(out, input);
});

test('V held back by a turn quieter than the caller starts the gate; by the caller themselves, it does not', () => {
  const c = clock(), changes = [], gate = createNoiseStormGate({ now: c.now, onChange: x => changes.push(x) });
  callerTurn(gate, c, 6000); gate.replyAudio();
  // The caller talking on over V, at their own voice: never gated.
  gate.turnStarted(); gate.blocked(); feed(gate, c, 6000, 3000); gate.blocked();
  assert.equal(gate.state().storm, false);
  assert.equal(changes.at(-1).state, 'held');
  gate.turnCompleted('等一下我还没说完');
  // A radio that keeps a turn open, too short yet, then long enough.
  gate.turnStarted(); gate.blocked(); feed(gate, c, 1500, 1000); gate.blocked();
  assert.equal(gate.state().storm, false);
  feed(gate, c, 1500, 1200); gate.blocked();
  assert.equal(gate.state().storm, true);
  assert.equal(changes.find(x => x.state === 'on').why, 'blocked');
  assert.equal(loud(feed(gate, c, 1500, 1000)), 0);
});

test('held back before the caller\'s voice is known: left alone', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  gate.turnStarted(); gate.blocked(); feed(gate, c, 1500, 4000); gate.blocked();
  assert.equal(gate.state().storm, false);
});

test('in a storm, a turn of noise is told apart from the caller speaking', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  callerTurn(gate, c, 6000); gate.replyAudio();
  let noise = [];
  for (let i = 0; i < NOISE_STORM.STORM_TURNS; i++) { gate.turnStarted(); feed(gate, c, 1500, 900); noise.push(gate.turnCompleted('右转')); }
  assert.deepEqual(noise, [false, false, false, false], 'before the storm nothing is called noise');
  gate.turnStarted(); feed(gate, c, 1500, 900);
  assert.equal(gate.turnCompleted('前面路口'), true);
  gate.turnStarted(); feed(gate, c, 1500, 300); feed(gate, c, 6000, 1500); feed(gate, c, 1500, 300);
  assert.equal(gate.turnCompleted('你帮我查一下明天的天气'), false);
});

test('the turn that held V back is noise', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  callerTurn(gate, c, 6000); gate.replyAudio();
  gate.turnStarted(); gate.blocked(); feed(gate, c, 1500, 2200); gate.blocked();
  assert.equal(gate.turnCompleted('各位听众早上好'), true);
});

test('V held back across many short turns of noise starts the gate', () => {
  const c = clock(), changes = [], gate = createNoiseStormGate({ now: c.now, onChange: x => changes.push(x) });
  callerTurn(gate, c, 6000); gate.replyAudio();
  for (let i = 0; i < 3; i++) { gate.turnStarted(); gate.blocked(); feed(gate, c, 1500, 800); gate.blocked(); gate.turnCompleted(''); feed(gate, c, 300, 200); }
  assert.equal(changes[0]?.why, 'blocked');
});

test('V\'s audio coming again starts the count of held-back turns over', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  callerTurn(gate, c, 6000); gate.replyAudio();
  gate.turnStarted(); gate.blocked(); feed(gate, c, 1500, 1200); gate.blocked(); gate.turnCompleted('');
  gate.replyAudio();
  gate.turnStarted(); gate.blocked(); feed(gate, c, 1500, 1200); gate.blocked();
  assert.equal(gate.state().storm, false);
});

test('a caller turned down by the echo canceller while V still played is not counted as noise', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  callerTurn(gate, c, 6000); gate.replyAudio();
  // They talk over V at -12 dB (ducked) for 2 s; V stops, is held, and they go on at their own voice.
  gate.turnStarted(); feed(gate, c, 1500, 2000); gate.blocked(); feed(gate, c, 6000, 2500); gate.blocked();
  assert.equal(gate.state().storm, false);
});

test('in a storm, the caller\'s question inside a turn of radio is theirs', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  callerTurn(gate, c, 6000); gate.replyAudio();
  gate.turnStarted(); gate.blocked(); feed(gate, c, 1500, 2200); gate.blocked();
  assert.equal(gate.state().storm, true);
  feed(gate, c, 1500, 2000); feed(gate, c, 6000, 1500); feed(gate, c, 1500, 1000);
  assert.equal(gate.turnCompleted('交通广播 现在几点了'), false);
});

test('in a storm, peaks of the radio that pass for a moment leave its turn noise', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  callerTurn(gate, c, 6000); gate.replyAudio();
  gate.turnStarted(); gate.blocked(); feed(gate, c, 1500, 2200); gate.blocked();
  gate.turnCompleted('');
  gate.turnStarted();
  for (let i = 0; i < 6; i++) { feed(gate, c, 1500, 500); feed(gate, c, 6000, 80); }
  assert.equal(gate.turnCompleted('宁波'), true);
});

test('a question the service says opened late is measured from its start', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  callerTurn(gate, c, 6000); gate.replyAudio();
  gate.turnStarted(); gate.blocked(); feed(gate, c, 1500, 2200); gate.blocked(); gate.turnCompleted('');
  feed(gate, c, 1500, 1000); feed(gate, c, 6000, 700);
  gate.turnStarted(); feed(gate, c, 6000, 100); feed(gate, c, 1500, 800);
  assert.equal(gate.turnCompleted('现在几点了'), false);
});

test('the radio answered as if the caller said it does not pull the caller\'s level down', () => {
  const c = clock(), gate = createNoiseStormGate({ now: c.now });
  callerTurn(gate, c, 6000); gate.replyAudio();
  for (let i = 0; i < 3; i++) { callerTurn(gate, c, 1500, '各位听众早上好现在是交通广播'); gate.replyAudio(); }
  assert.ok(gate.state().thresholdDb > 60);
});

test('on a quiet line the caller speaking softly while V waits is never taken for noise (TV test, 12-11)', () => {
  const c = clock(), changes = [], gate = createNoiseStormGate({ now: c.now, onChange: x => changes.push(x) });
  callerTurn(gate, c, 6000); gate.replyAudio();
  feed(gate, c, 40, 6000);
  // Thirty dB under their usual voice, for 4 s, while V has a result to say.
  gate.turnStarted(); gate.blocked(); feed(gate, c, 200, 4000); gate.blocked();
  assert.equal(gate.state().storm, false);
  assert.equal(gate.turnCompleted('那个结果怎么样'), false);
  assert.deepEqual(changes.map(x => [x.state, x.why]), [['held', 'quiet-line']]);
  // Nor do scraps recognised on it start the gate.
  for (let i = 0; i < NOISE_STORM.STORM_TURNS; i++) { gate.turnStarted(); feed(gate, c, 200, 600); gate.turnCompleted('好的好的'); feed(gate, c, 40, 300); }
  assert.equal(gate.state().storm, false);
});
