import test from 'node:test';
import assert from 'node:assert/strict';
import {createUplinkLag, UPLINK_LAG} from './uplink-lag.mjs';

// The page's clock starts at an arbitrary point; only differences between marks matter.
const run = (arrivals) => {
  let t = 0;
  const lag = createUplinkLag({now: () => t});
  const changes = [];
  for (const [sentAt, arrivedAt] of arrivals) {
    t = arrivedAt;
    const change = lag.mark(sentAt);
    if (change) changes.push({at: arrivedAt, ...change});
  }
  return {lag, changes};
};

test('a steady connection has no delay and never asks the page to stop', () => {
  const arrivals = Array.from({length: 600}, (_, i) => [5000 + i * 1000, 90_000 + i * 1000 + (i % 7) * 30]);
  const {lag, changes} = run(arrivals);
  assert.deepEqual(changes, []);
  assert.ok(lag.summary().maxLagMs <= 180);
  assert.equal(lag.summary().episodes, 0);
});

test('a queue that keeps growing is reported once, then cleared when it drains', () => {
  // Each mark arrives 300 ms later than the one before (the route carries less than is sent),
  // until the page stops sending audio and the queue drains in a few seconds.
  const arrivals = [];
  let delay = 0;
  for (let i = 0; i < 12; i++) { arrivals.push([i * 1000, 50_000 + i * 1000 + delay]); delay += 300; }
  for (let i = 12; i < 20; i++) { delay = Math.max(0, delay - 900); arrivals.push([i * 1000, 50_000 + i * 1000 + delay]); }
  const {lag, changes} = run(arrivals);
  assert.equal(changes.length, 2);
  assert.equal(changes[0].behind, true);
  assert.ok(changes[0].lagMs >= UPLINK_LAG.shedMS);
  assert.equal(changes[1].behind, false);
  assert.ok(changes[1].lagMs <= UPLINK_LAG.resumeMS);
  assert.equal(lag.summary().episodes, 1);
  assert.ok(lag.summary().behindMs > 0);
});

test('a page clock that stood still is not a queue: after a while the baseline moves up to it', () => {
  // The phone slept for 8 s: its clock lost 8 s, so every later mark looks 8 s late for ever.
  const arrivals = [];
  for (let i = 0; i < 10; i++) arrivals.push([i * 1000, 20_000 + i * 1000]);
  for (let i = 10; i < 40; i++) arrivals.push([i * 1000, 28_000 + i * 1000]);
  const {lag, changes} = run(arrivals);
  assert.equal(changes[0].behind, true);
  assert.equal(changes[1].behind, false);
  assert.equal(changes[1].rebased, true);
  assert.ok(changes[1].at - changes[0].at >= UPLINK_LAG.rebaseMS);
  assert.equal(changes.length, 2);
  assert.equal(lag.lagMs, 0);
});

test('a baseline that was set too high comes down with the next mark that arrives sooner', () => {
  let t = 10_000;
  const lag = createUplinkLag({now: () => t});
  lag.mark(0); // the first mark itself waited 500 ms longer than the shortest trip
  t = 10_500; lag.mark(1000); // the next arrives with the shortest trip
  assert.equal(lag.lagMs, 0);
  t = 12_900; lag.mark(3000);
  assert.equal(lag.lagMs, 400);
});

test('rejects marks without a usable clock value', () => {
  const lag = createUplinkLag({now: () => 1});
  for (const value of [undefined, null, -1, NaN, Infinity, '12']) assert.equal(lag.mark(value), null);
  assert.equal(lag.summary().marks, 0);
});
