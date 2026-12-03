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

test('a photo is the part of the camera picture the viewfinder showed', async () => {
  const {coverCrop} = await import('./camera-photo.mjs');
  // A 9:16 phone camera picture in a 3:4 viewfinder: the middle of it, full width.
  assert.deepEqual(coverCrop(1080, 1920, 3 / 4), {sx: 0, sy: 240, sw: 1080, sh: 1440});
  // A landscape picture in a 3:4 viewfinder: the middle, full height.
  assert.deepEqual(coverCrop(1920, 1080, 3 / 4), {sx: 555, sy: 0, sw: 810, sh: 1080});
  // No viewfinder shape known: the whole picture.
  assert.deepEqual(coverCrop(1080, 1920, 0), {sx: 0, sy: 0, sw: 1080, sh: 1920});
});
