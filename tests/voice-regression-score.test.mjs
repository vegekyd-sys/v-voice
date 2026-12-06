import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {scoreCall} from '../scripts/candidate/regression/score.mjs';

const W = 1_800_000_000_000;
// A made-up call: a lesson cut by a lone 嗯, a question V never answered, a bystander pair V answered, two replies in a row.
function call() {
  const result = {model: 'seedrealtime', buildCommit: 'abcdef0123', kbps: 96, echoGain: 0.05, startedWall: W, scenario: 'test', camera: {reservation: 'call-1'},
    log: [
      {type: 'itinerary.step', at: 1000, voice: 'l_rainbow', label: 'lesson'}, {type: 'voice.end', at: 3000, voice: 'l_rainbow'},
      {type: 'audio.first', at: 4000, playAt: 4000, id: '638r1'},
      {type: 'audio.first', at: 6000, playAt: 6000, id: '638r2'},
      {type: 'itinerary.step', at: 15000, voice: 'bc_en', label: 'backchannel'}, {type: 'voice.end', at: 15400, voice: 'bc_en'},
      {type: 'audio.clear', at: 16000, droppedMs: 5000},
      {type: 'itinerary.step', at: 30000, voice: 'q_time', label: 'question'}, {type: 'voice.end', at: 31500, voice: 'q_time'},
      {type: 'itinerary.step', at: 60000, voice: 'by_dinner', label: 'bystander'}, {type: 'voice.end', at: 64000, voice: 'by_dinner'},
      {type: 'audio.first', at: 65500, playAt: 65500, id: '638r3'},
      {type: 'audio.first', at: 68000, playAt: 68000, id: '638r4'},
    ]};
  const at = ms => W + ms;
  const audit = [
    {type: 'call.created', at: at(0)}, {type: 'call.media', at: at(0), nativeDuplex: false},
    {type: 'transcript', at: at(3200), role: 'user', final: true, text: 'x'},
    {type: 'tool.call', at: at(3300), name: 'explain_on_board', callId: 'c1'},
    {type: 'transcript', at: at(3900), role: 'assistant', final: true, responseId: 'r1', text: '好'},
    {type: 'tool.delivered', at: at(5800), name: 'explain_on_board', callId: 'c1', status: 'ok'},
    {type: 'transcript', at: at(6000), role: 'assistant', final: true, responseId: 'r2', source: 'V-backend-summary', text: '讲解'},
    {type: 'audio.clear', at: at(15900), retiredResponseId: 'r2', reason: 'provider-canceled'},
    {type: 'transcript', at: at(64500), role: 'user', final: true, text: 'y'},
    {type: 'transcript', at: at(65400), role: 'assistant', final: true, responseId: 'r3', text: 'a'},
    {type: 'transcript', at: at(67900), role: 'assistant', final: true, responseId: 'r4', text: 'b'},
    {type: 'call.closed', at: at(90000), why: 'client-closed'},
  ];
  return {result, audit};
}

test('a regression call is scored from labels and structured events', async () => {
  const {result, audit} = call();
  const s = await scoreCall(result, audit);
  assert.equal(s.lessons.started, 1);
  assert.equal(s.lessons.cut, 1);
  assert.deepEqual(s.lessons.cutBy, {interjection: 1});
  assert.equal(s.cuts.wrong, 1);
  assert.equal(s.cuts.droppedMs, 5000);
  assert.equal(s.swallowed, 1);
  assert.deepEqual(s.swallowedLabels, ['question']);
  assert.equal(s.bystander.replied, 1);
  assert.equal(s.bystander.heardAsCaller, 1);
  assert.equal(s.doubleReplies, 1);
  assert.deepEqual(s.firstAudioMs.values, [1000]);
  assert.equal(s.premature, null, 'not judged without a judge');
  assert.equal(s.said, undefined, 'no words unless asked');
});

test('judged counts ask one question per line and count the yeses', async () => {
  const {result, audit} = call();
  const asked = [];
  const s = await scoreCall(result, audit, {judge: async (name, question, state) => { asked.push(name); return name === 'ackTwice' ? 0.9 : 0.1; }});
  assert.deepEqual(asked, ['ackTwice']);
  assert.equal(s.doubleAck, 2);
  assert.equal(s.premature, 0);
});

test('every scenario step names a known line and label', () => {
  const spec = JSON.parse(readFileSync(new URL('../scripts/candidate/regression/scenarios.json', import.meta.url)));
  for (const [name, scenario] of Object.entries(spec.scenarios)) {
    assert.ok(scenario.durationMs >= 180000 && scenario.durationMs <= 300000, name);
    for (const step of scenario.actions) {
      if (step.voice) { assert.ok(spec.lines[step.voice], step.voice); assert.ok(spec.labels[step.label], `${name} ${step.label}`); }
      if (step.scene) assert.ok(spec.scenes[step.scene], step.scene);
    }
  }
  for (const list of Object.values(spec.sets)) for (const name of list) assert.ok(spec.scenarios[name], name);
});

test('a clear that took nothing off the phone stopped nothing', async () => {
  const {result, audit} = call();
  result.log.find(e => e.type === 'audio.clear').droppedMs = 0;
  const s = await scoreCall(result, audit);
  assert.equal(s.cuts.wrong, 0);
  assert.equal(s.lessons.cut, 0);
  assert.equal(s.lessons.complete, 1);
});

test('a host line logged without a responseId (SeedDuplex) is the response whose audio started with it', async () => {
  const {result, audit} = call();
  const host = audit.find(e => e.source === 'V-backend-summary');
  delete host.responseId;
  audit.push({type: 'audio.delivery', at: W + 6050, phase: 'first', responseId: 'r2'}, {type: 'audio.delivery', at: W + 3950, phase: 'first', responseId: 'r1'});
  audit.sort((a, b) => a.at - b.at);
  const s = await scoreCall(result, audit);
  assert.equal(s.lessons.started, 1);
  assert.equal(s.lessons.cut, 1);
  assert.deepEqual(s.lessons.cutBy, {interjection: 1});
});

test('a scenario that may hand work to V runs only into the named test session', async () => {
  const {gate, backendLabels} = await import('../scripts/candidate/regression/gate.mjs');
  const {mkdtempSync, writeFileSync} = await import('node:fs');
  const {createHash} = await import('node:crypto');
  const {tmpdir} = await import('node:os');
  const spec = JSON.parse(readFileSync(new URL('../scripts/candidate/regression/scenarios.json', import.meta.url)));
  const blocked = Object.entries(spec.scenarios).filter(([, s]) => backendLabels(s).length).map(([n]) => n).sort();
  assert.deepEqual(blocked, ['images', 'task-followup']);
  const dir = mkdtempSync(`${tmpdir()}/gate-`);
  const task = {actions: [{voice: 'task_nobel', label: 'task'}]};
  assert.equal((await gate({actions: [{voice: 'l_rainbow', label: 'lesson'}, {scene: 'red'}]}, dir, '')).dial, true);
  assert.equal((await gate(task, dir, '')).dial, false, 'no test session named');
  assert.equal((await gate({actions: [{voice: 'x', label: 'handoff'}]}, dir, '')).dial, false, "someone else's label counts as backend work");
  const hash = key => createHash('sha256').update(key).digest('hex');
  assert.equal((await gate(task, dir, hash('test:session'))).dial, false, 'no earlier call to show where calls go');
  writeFileSync(`${dir}/2026-12-06.jsonl`, JSON.stringify({type: 'call.created', sessionKey: 'made-up:real'}) + '\n');
  assert.equal((await gate(task, dir, hash('test:session'))).dial, false, 'calls go to another session');
  writeFileSync(`${dir}/2026-12-07.jsonl`, JSON.stringify({type: 'call.created', sessionKey: 'test:session'}) + '\n');
  assert.equal((await gate(task, dir, hash('test:session'))).dial, true);
});

test('a scenario that asks the backend to write is skipped even into a test session', async () => {
  const {gate} = await import('../scripts/candidate/regression/gate.mjs');
  const {mkdtempSync, writeFileSync} = await import('node:fs');
  const {createHash} = await import('node:crypto');
  const {tmpdir} = await import('node:os');
  const dir = mkdtempSync(`${tmpdir()}/gate-`);
  writeFileSync(`${dir}/2026-12-07.jsonl`, JSON.stringify({type: 'call.created', sessionKey: 'test:session'}) + '\n');
  const hash = createHash('sha256').update('test:session').digest('hex');
  assert.equal((await gate({scenario: 'handoff-plan', actions: [{voice: 'x', label: 'task'}]}, dir, hash)).dial, false);
  assert.equal((await gate({scenario: 'made-up', writes: true, actions: [{voice: 'x', label: 'question'}]}, dir, hash)).dial, false);
  assert.equal((await gate({scenario: 'task-followup', actions: [{voice: 'x', label: 'task'}]}, dir, hash)).dial, true);
});
