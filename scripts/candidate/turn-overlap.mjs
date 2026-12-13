// Deterministic simulation: drive real UltraVoiceBridge instances with the same
// injected chat/TTS latencies and playback-drained event. No API or audio I/O.
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

if (!process.argv[2]) throw Error('Usage: node scripts/candidate/turn-overlap.mjs BASE_CHECKOUT');
const bridges = await Promise.all([process.argv[2],resolve(import.meta.dirname,'../..')].map(async dir =>
  (await import(pathToFileURL(resolve(dir,'lab/realtime-direct-tools/ultra-voice-provider.mjs')))).UltraVoiceBridge));

async function replay(Bridge, {tail, chat, tts, user}) {
  let at = 0, first = null, ended = false;
  const waiting = [];
  const schedule = (delay, run) => waiting.push({at: at+delay, run});
  const delay = ms => new Promise(done => schedule(ms, done));
  const bridge = new Bridge({
    instructions: '你是 V。', tools: [], inputSampleRate: 16000,
    onAudio() {
      assert(ended, 'new speech interrupted the previous audio');
      first ??= at;
    },
    onClearAudio() { assert.fail('the old tail was cleared'); },
  }, {
    async *chat() {
      await delay(chat);
      yield {type: 'text', text: '我觉得去海边挺好。'};
    },
    async speak(text, {onPcm}) {
      await delay(tts);
      onPcm(Buffer.alloc(960, 1));
    },
    now: () => 10000+at, speculateMs: 0,
    createAsr: () => ({connect: async () => {}, append() {}, close() {}}),
  });
  try {
    await bridge.connect();
    bridge.playbackState(true);
    schedule(tail, () => { ended = true; bridge.playbackState(false); });
    bridge.utteranceEnded(user);
    await flush();
    while (waiting.length) {
      const event = waiting.sort((a,b) => a.at-b.at).shift();
      at = event.at;
      event.run();
      await flush();
    }
    assert.notEqual(first, null, 'no reply audio');
    return first-tail;
  } finally {
    bridge.close();
  }
}

for (const step of [
  {tail: 200, chat: 500, tts: 400, user: '去哪'},
  {tail: 700, chat: 500, tts: 400, user: '去哪'},
  {tail: 1100, chat: 500, tts: 400, user: '去哪'},
  {tail: 1100, chat: 500, tts: 400, user: '好'},
]) {
  const [before, after] = await Promise.all(bridges.map(Bridge => replay(Bridge, step)));
  const expected = step.chat + step.tts;
  assert.equal(before, expected);
  assert.equal(after, step.user.length === 1 ? expected : Math.max(0, expected-step.tail));
  console.log({synthetic: true, tailMs: step.tail, userChars: step.user.length,
    chatMs: step.chat, ttsMs: step.tts, gapBeforeMs: before, gapAfterMs: after});
}
