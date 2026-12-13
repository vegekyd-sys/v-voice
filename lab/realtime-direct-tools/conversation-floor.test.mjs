import test from 'node:test';
import assert from 'node:assert/strict';
import {createConversationFloor} from './conversation-floor.mjs';
import {UltraVoiceBridge} from './ultra-voice-provider.mjs';

function fixture(t, {gpt = false, judge = async () => ({toV: true})} = {}) {
  const events = [];
  const s = {
    id: 'call', playing: true, userSpeaking: false, nativeDuplex: false,
    playbackText: {text: '海豚用回声找鱼。它会听声音从哪边回来。'},
    playback: {snapshot: () => ({scripted: true, responseId: 'first', playedMs: 1000, remainingMs: 4000, totalMs: 5000}),
      paused: value => events.push({paused: value})},
    replyDelivery: {interrupt() {}, inputStarted: () => events.push({started: true})},
  };
  const floor = createConversationFloor({floorJudge: judge, current: call => !call.closed, nativePlaybackPolicy: 'assisted',
    speechYield: {decisionMs: 3000, judgeMs: 100}, traitsOf: () => gpt ? {} : {providerTurnEvents: true, floorOverSpeech: true},
    audit: () => {}, emit: (_, event) => events.push(event),
    clearReply(call, reason, metadata) {
      floor.endYield(call, metadata.retiredResponseId);
      events.push({type:'audio.clear', reason, ...metadata});
    },
  });
  t.after(() => floor.close(s));
  const request = floor.callbacks(s);
  return {s, floor, events, request, say(text) {
    request.onInputSpeech(true);
    request.onInputSpeech(false, {recognized: true});
    floor.judge(s, text, 'u');
  }};
}

test('go on is synchronous and silent even for final-only ASR on Ultra', async t => {
  const {s, floor, events, request} = fixture(t);
  let rounds = 0;
  s.bridge = new UltraVoiceBridge({...request, instructions: '', tools: [], inputSampleRate: 16000,
    onTranscript(role, text, final, _, meta) { if (role === 'user' && final) floor.judge(s, text, meta.turnId); }},
    {speculateMs: 0, chat: async function* () { rounds++; yield {type: 'text', text: '不会播出。'}; },
      createAsr: () => ({connect: async () => {}, append() {}, close() {}}), speak: async () => {}});
  t.after(() => s.bridge.close());
  await s.bridge.connect();
  s.bridge.playbackState(true);
  s.bridge.utteranceEnded('好，海豚用回声找鱼。你继续说呀。');
  assert.equal(events.filter(e => e.type === 'input.speech.ignored').length, 1);
  assert(!events.some(e => e.type === 'audio.clear'));
  assert.equal(s.bridge.history.filter(m => m.role === 'user').length, 0);
  assert.equal(rounds, 0);
});

test('corrections and the caller asking to speak stay with the judge', t => {
  for (const text of ['我接着说，你听我讲', '你继续讲，讲短点', '先让我讲完。你继续说。', '你继续吗？', '不要继续']) {
    const {s, events, say, floor, request} = fixture(t);
    const verdicts = [];
    s.bridge = {answersFloor: true, floorVerdict: (...args) => verdicts.push(args)};
    say(text);
    floor.gate(s, 'audio', 'new', () => events.push({type: 'next'}));
    assert.equal(s.floor.state, 'judging', text);
    request.onFloorAnswer(true);
    request.onFloorAnswer(false);
    assert.deepEqual(events.filter(e => ['audio.clear','next'].includes(e.type)).map(e => e.type), ['audio.clear','next']);
    assert.deepEqual(verdicts, [['cut', {clearedResponseId: 'first'}]]);
  }
});

test('closed calls release held output and timers without a late verdict', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let resolve;
  const {s, floor, events, say} = fixture(t, {judge: () => new Promise(ok => { resolve = ok; })});
  say('这一句什么意思');
  floor.gate(s, 'tool', null, () => assert.fail('late tool'));
  await Promise.resolve();
  s.closed = true;
  floor.close(s);
  const count = events.length;
  resolve({toV: true});
  await Promise.resolve();
  t.mock.timers.tick(10000);
  assert.equal(events.length, count);
  assert.equal(s.floor, null);
  assert.equal(s.yieldWait, null);
});

test('GPT speech boundaries block a background reply until the caller finishes, including noise', t => {
  const {s, request, events} = fixture(t, {gpt: true});
  request.onInputSpeech(true);
  assert.equal(s.userSpeaking, true);
  assert.equal(events.filter(e => e.started).length, 1);
  assert(!s.floor);
  request.onInputSpeech(false, {recognized: false});
  assert.equal(s.userSpeaking, false);
  assert(!s.yieldWait);
});

test('an intentional typed turn releases a dropped floor, never the dropped reply', t => {
  const {s, floor, request, say} = fixture(t);
  say('你接着说');
  floor.gate(s, 'created', 'aside', () => assert.fail('an aside cannot own the reply'));
  request.onInputSpeech(true, {typed: true});
  assert.equal(s.floor, null);
  assert.equal(floor.holds(s, 'aside'), true);
  assert.equal(floor.holds(s, 'typed'), false);
});

test('Ultra short final after a go-on is a fresh turn, even with no ASR partial before the tail drains', async t => {
  const {s, floor, request} = fixture(t);
  const heard = [];
  s.bridge = new UltraVoiceBridge({...request, instructions: '', tools: [], inputSampleRate: 16000,
    onTranscript(role, text, final, _, meta) {
      if (role === 'user' && final) floor.judge(s, text, meta.turnId);
    },
    onEvent(e) {
      if (e.type === 'response.created') floor.gate(s, 'created', e.responseId, () => heard.push('created'));
    },
    onAudio(_, meta) { floor.gate(s, 'audio', meta.responseId, () => heard.push('audio')); },
  }, {speculateMs: 0, chat: async function* () { yield {type: 'text', text: '是回声。'}; },
    createAsr: () => ({connect: async () => {}, append() {}, close() {}}),
    speak: async (_, {onPcm}) => onPcm(Buffer.alloc(960))});
  t.after(() => s.bridge.close());
  await s.bridge.connect();
  s.bridge.playbackState(true);
  s.bridge.utteranceEnded('你继续');
  assert.equal(s.floor.state, 'dropped');
  s.playback.snapshot = () => ({scripted: true, responseId: 'first', playedMs: 4500, remainingMs: 500, totalMs: 5000});
  s.bridge.utteranceEnded('什么？');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, []);
  s.playing = false;
  s.bridge.playbackState(false);
  floor.releaseDropped(s);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, ['created', 'audio']);
});
