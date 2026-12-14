// Compare speculative work on the old synthetic voice regression material.
// Usage: node scripts/candidate/turn-drafts.mjs BASE_ROOT AUDIO_DIR SCENARIOS_JSON
// Audio and scripted words are real fixtures. ASR timing is simulated. No providers.
import {mock} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {setImmediate as flush} from 'node:timers/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createSpeechEvidence} from '../../lab/realtime-direct-tools/speech-evidence.mjs';

const [base, dir, path] = process.argv.slice(2);
if (!path) throw Error('Expected BASE_ROOT AUDIO_DIR SCENARIOS_JSON');
const {lines} = JSON.parse(await readFile(path, 'utf8'));
const bridges = await Promise.all([base, resolve(import.meta.dirname, '../..')].map(async root =>
  (await import(pathToFileURL(resolve(root, 'lab/realtime-direct-tools/ultra-voice-provider.mjs')))).UltraVoiceBridge));
const frame = 20, frameBytes = frame * 48, endWindow = 400;

function recognition(raw, text, lag) {
  const evidence = createSpeechEvidence({sampleRate: 24000});
  const voiced = [];
  for (let i = 0; i + frameBytes <= raw.length; i += frameBytes) {
    evidence.push(raw.subarray(i, i + frameBytes));
    const to = evidence.at();
    if (evidence.between(to - frame, to).voicedMs) voiced.push(to);
  }
  assert.ok(voiced.length > 0);
  const end = voiced.at(-1);
  // Allocate words across voiced frames. No timing hints are given to the bridge.
  // Same partials at three plausible ASR delivery delays, including an early one.
  const changes = new Map(), chars = Array.from(text.replace(/\p{P}/gu, ''));
  for (let i = 1; i <= chars.length; i++) {
    const at = voiced[Math.ceil(voiced.length * i / chars.length) - 1];
    changes.set(at + lag, chars.slice(0, i).join(''));
  }
  return {end, changes, lag};
}

async function run(Bridge, raw, text, {end, changes, lag}) {
  mock.timers.enable({apis:['Date','setTimeout'], now:10000});
  const requests = [], turns = [];
  let sounds = 0;
  const b = new Bridge({inputSampleRate:24000, wordless:'drop', tools:[], instructions:'',
    onAudio:()=>sounds++, onToolCall:()=>assert.fail('unrequested tool'),
    onTranscript:(role, _, final)=>{if (final) turns.push(role);},
  }, {
    now:Date.now, endWindowMs:endWindow, speculateMs:100,
    createAsr:()=>({connect:async()=>{}, append(){}, close(){}}),
    chat({messages, signal}) {
      requests.push({at:Date.now(), signal, text:messages.findLast(m=>m.role==='user')?.content});
      return (async function* () {yield {type:'text',text:'收到。'};})();
    },
    async speak(_, {onPcm}) { onPcm(Buffer.alloc(frameBytes)); },
  });
  try {
    await b.connect();
    for (let ms = frame; ms <= end + endWindow; ms += frame) {
      const samples = raw.subarray((ms - frame) * 48, ms * 48);
      b.sendAudio(samples.length === frameBytes ? samples : Buffer.alloc(frameBytes));
      mock.timers.tick(frame);
      if (changes.has(ms)) b.heard({body:{result:{utterances:[{
        text:changes.get(ms), start_time:0, end_time:ms - lag, definite:false,
      }]}}});
    }
    await flush();
    assert.equal(sounds, 0, 'no effects on a partial');
    const finalAt = Date.now();
    b.utteranceEnded(text, {start:0, end});
    await flush();
    assert.deepEqual(turns, ['user','assistant']);
    assert.equal(sounds, 1);
    const used = requests.filter(r => !r.signal.aborted);
    assert.equal(used.length, 1);
    assert.equal(used[0].text.replace(/\p{P}/gu,''), text.replace(/\p{P}/gu,''));
    return {requests:requests.length, lead:finalAt - used[0].at};
  } finally {
    b.close();
    mock.timers.reset();
  }
}

for (const lag of [80, 160, 240]) {
  const totals = bridges.map(() => ({requests:0, discarded:0, early:0, leadMs:0}));
  let samples = 0, lessLead = 0, maxLostMs = 0;
  for (const [name,entry] of Object.entries(lines)) {
    const text = Array.isArray(entry) ? entry.map(part => part.text).join('') : entry;
    assert.ok(/^[\w-]+$/u.test(name) && typeof text === 'string');
    const raw = await readFile(resolve(dir, name + '.pcm'));
    const plan = recognition(raw, text, lag);
    const pair = [];
    for (const [i, Bridge] of bridges.entries()) {
      const {requests, lead} = await run(Bridge, raw, text, plan);
      pair.push(lead);
      totals[i].requests += requests;
      totals[i].discarded += requests - 1;
      totals[i].early += Number(lead > 0);
      totals[i].leadMs += lead;
    }
    if (pair[1] < pair[0]) lessLead++;
    maxLostMs = Math.max(maxLostMs, pair[0] - pair[1]);
    samples++;
  }
  assert.ok(samples > 0);
  console.log(JSON.stringify({lag, samples, base:totals[0], candidate:totals[1], lessLead, maxLostMs}));
  assert.ok(totals[1].requests <= totals[0].requests);
  assert.equal(lessLead, 0, 'the candidate gave up preparation time on a fixture');
}
