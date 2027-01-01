import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
  checkBill,
  checkProbe,
  lengthSeconds,
  longSchedule,
  packet,
  playbackLatency,
  trimSpeech,
} from '../scripts/candidate/phone-probe.mjs';

test('real model phone probe rejects incomplete consent and unsupported modes before opening a site', () => {
  for (const args of [
    ['--synthetic', 'ultra', 'long'],
    ['--synthetic', 'ultra', 'photo'],
    ['--paid-synthetic', 'other', 'first'],
    ['--paid-synthetic', 'seeduplex', 'interrupt'],
    ['--paid-synthetic', 'seedrealtime', 'refresh'],
    ['--synthetic', 'ultra', 'refresh'],
  ]) {
    const child = spawnSync(
      process.execPath,
      ['scripts/candidate/run-phone-probe.mjs', 'pack', 'local', 'sounds', ...args],
      {encoding: 'utf8', env: {}}
    );
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /Expected pack root/u);
  }
});

test('H5 QA uses whole 20 ms voiced packets and rejects missing or oversized samples', () => {
  assert.throws(() => trimSpeech(Buffer.alloc(480)));
  assert.throws(() => trimSpeech(Buffer.alloc(3, 23)));
  assert.throws(() => trimSpeech(Buffer.alloc(16 * 48000)));
  const data = Buffer.alloc(packet * 2 + 8, 0);
  data.fill(8, packet);
  const speech = trimSpeech(data);
  assert.equal(speech.length, 2 * packet);
  assert.deepEqual(speech.subarray(0, packet + 8), data.subarray(packet));
  assert.ok(!speech.subarray(packet + 8).some(Boolean));
});

test('the 75 minute plan exercises live input at renewal, over one hour, and before settlement', () => {
  const steps = longSchedule();
  assert.equal(steps.length, 62);
  assert.equal(lengthSeconds * 50, 225200);
  assert.equal(steps.filter(([, q]) => q === 'recall').length, 4);
  for (const [i, [at]] of steps.entries()) {
    const end = steps[i + 1]?.[0] ?? lengthSeconds;
    assert.ok(at < end && end - at < 116);
  }
  assert.deepEqual(
    steps.filter(([s]) => s === 2698 || s === 3598),
    [
      [2698, 'sky'],
      [3598, 'math'],
    ]
  );
  assert.ok(checkProbe('eiffel','这是巴黎的埃菲尔铁塔。'));
  assert.ok(!checkProbe('eiffel','稍等，我去找张图。'));
  assert.ok(checkProbe('recall', '暗号是白云七六五。'));
  assert.ok(!checkProbe('recall', '白云七六六'));
  assert.ok(!checkProbe('cut', '刚才讲到七个朋友'));
  assert.ok(checkProbe('cut', '7。'));
  assert.equal(checkProbe('more', '续讲'), null);
});

test('H5 first sound statistics count repeated questions and omit the bystander and incomplete runs', () => {
  const turns = [
    {name: 'sky', speakerMs: 2162},
    {name: 'aside'},
    {name: 'math', speakerMs: 2201},
    {name: 'math', speakerMs: 2060},
  ];
  assert.deepEqual(playbackLatency(turns), {
    count: 3, minMs: 2060, medianMs: 2162, p95Ms: 2201, maxMs: 2201, slowestReply: 2,
  });
  const series = Array.from({length: 20}, (_, i) => ({name: 'math', speakerMs: 2000 - i}));
  assert.deepEqual(playbackLatency(series), {
    count: 20, minMs: 1981, medianMs: 1990.5, p95Ms: 1999, maxMs: 2000, slowestReply: 1,
  });
  assert.equal(playbackLatency([]), null);
  assert.equal(playbackLatency([{name: 'aside'}]), null);
  for (const speakerMs of [undefined, null, -1, Infinity, '1000']) {
    assert.equal(playbackLatency([...turns, {name: 'sky', speakerMs}]), null);
  }
});

test('an audible answer cannot make a mispriced or incomplete long call pass', () => {
  const usage = {inputTicks: packet * 100, outputBytes: 960, chatRequests: 2, receipts: 2};
  const bill = {tariff: 'api', route: 'provider', cost: 50, status: 'complete', unconfirmed: 0, usage};
  const check = (changes = {}, opts = {}, delta = -100, n = 1) =>
    checkBill(
      Array.from({length: n}, () => ({detail: JSON.stringify({...bill, ...changes}), delta})),
      {held: 0, frames: 100, model: 'ultra', route: 'provider', tariff: 'api', ...opts}
    );
  assert.equal(check().charged, 100);
  for (const change of [
    {status: 'review'},
    {tariff: 'other'},
    {route: 'other'},
    {cost: 49},
    {unconfirmed: 1},
    {usage: {...usage, receipts: 1}},
    {usage: {...usage, outputBytes: undefined}},
    {usage: {...usage, outputBytes: 0}},
  ])
    assert.throws(() => check(change));
  assert.throws(() => check({}, {frames: 101}));
  assert.throws(() => check({}, {held: 1}));
  assert.throws(() => check({}, {}, -100, 2));
  assert.throws(() => check({}, {}, 0));
});
