import {test} from 'node:test';
import assert from 'node:assert/strict';
import {align,levelDb,probeSignal,RATE} from './mac-loopback.mjs';

test('loopback analysis recovers a known delay and level change from the probe signal', () => {
  const probe = probeSignal(), delayMs = 87, gain = 0.5;
  const rec = Buffer.alloc(probe.length + 2 * RATE);  // 1 s of slack
  const offset = delayMs * RATE / 1000;
  for (let i = 0; i < probe.length >> 1; i++) rec.writeInt16LE(Math.round(probe.readInt16LE(i * 2) * gain + (i % 7) - 3), (i + offset) * 2);
  const r = align(probe, rec);
  assert.equal(r.delayMs, delayMs);
  assert(Math.abs(r.gainDb - 20 * Math.log10(gain)) < 0.3, `gain ${r.gainDb}`);
  assert(r.correlation > 0.99);
  assert(Math.abs(levelDb(probe) - -22.2) < 1, `probe level ${levelDb(probe)}`);  // -17 dBFS bursts at 30% duty
  assert.equal(align(probe, Buffer.alloc(probe.length)).gainDb, -Infinity, 'silence is reported as silence, not a match');
});
