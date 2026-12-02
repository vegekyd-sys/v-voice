import test from 'node:test';
import assert from 'node:assert/strict';
import {nextLiveFrameDelay, LIVE_FRAME_EDGE} from './camera-photo.mjs';

test('live camera frames: at most one a second, slower when the uplink is busy, 3 s after a refused frame', () => {
  assert.equal(LIVE_FRAME_EDGE, 640);
  assert.equal(nextLiveFrameDelay({tookMs:80}), 1000);
  assert.equal(nextLiveFrameDelay({tookMs:600}), 2400);
  assert.equal(nextLiveFrameDelay({tookMs:9000}), 6000);
  assert.equal(nextLiveFrameDelay({tookMs:50,accepted:false}), 3000);
});
