import test from 'node:test';
import assert from 'node:assert/strict';
import {autoSharedPhoto, nextLiveFrameDelay, LIVE_FRAME_EDGE} from './camera-photo.mjs';
import {modelTraits} from './model-traits.mjs';

test('a board illustration never hands an ongoing answer to the camera voice', () => {
  const photo = {t:'photo',query:'ocean waves'};
  const scene = {blocks:[photo]};
  assert.equal(autoSharedPhoto(scene,modelTraits('ultra')),null);
  for (const model of ['seedrealtime','gemini-4-live']) {
    const traits = modelTraits(model);
    assert.equal(autoSharedPhoto(scene,traits),photo.query);
    assert.equal(autoSharedPhoto({blocks:[photo,photo]},traits),null);
    assert.equal(autoSharedPhoto({blocks:[{t:'list'}]},traits),null);
    assert.equal(autoSharedPhoto(null,traits),null);
  }
});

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

// Made-up signatures: a picture of one brightness, and the same with a little hand shake.
const picture = (level, shake = 0) => Uint8Array.from({length: 256}, (_, i) => Math.max(0, Math.min(255, level + (i % 7 === 0 ? shake : 0))));

test('a picture that changes keeps going as live frames; one that stops moving goes once sharp, then only as a thumbnail', async () => {
  const {createFramePlanner, signatureDistance, FRAME_PACE, FRAME_SIZES, DETAIL_FRAME_EDGE} = await import('./camera-photo.mjs');
  assert.equal(DETAIL_FRAME_EDGE, 1280);
  assert.deepEqual([FRAME_SIZES.live.edge, FRAME_SIZES.detail.edge, FRAME_SIZES.detailMid.edge, FRAME_SIZES.same.edge], [640, 1280, 960, 96]);
  assert.equal(signatureDistance(picture(100), picture(100)), 0);
  assert(signatureDistance(picture(100), picture(100, 20)) < FRAME_PACE.change, 'a hand holding still is still');
  assert(signatureDistance(picture(100), picture(140)) > FRAME_PACE.change, 'something else in front of the lens is a new picture');
  let clock = 0;
  const plan = createFramePlanner({now: () => clock});
  const step = (signature, {tookMs = 120, accepted = true} = {}) => {
    const kind = plan.next(signature);
    const wait = plan.done({kind, tookMs, accepted, bytes: 40 * 1024});
    clock += wait;
    return kind;
  };
  // Moving: live frames, about one a second.
  assert.deepEqual([step(picture(40)), step(picture(90)), step(picture(150))], ['live', 'live', 'live']);
  // Held still: the next look sends it sharp, then thumbnails every 2 s, nothing in between.
  assert.equal(step(picture(150, 10)), 'detail');
  const still = Array.from({length: 6}, () => step(picture(150, 10)));
  assert.deepEqual(still, ['skip', 'same', 'skip', 'same', 'skip', 'same']);
  // A new picture: live again first (the uplink is measured again), and sharp only once it is still and 4 s after the last.
  assert.equal(step(picture(60)), 'live');
  assert.equal(step(picture(60)), 'detail');
});

test('no sharp frame on a slow uplink, after a refused one, or more often than every 4 s', async () => {
  const {createFramePlanner} = await import('./camera-photo.mjs');
  let clock = 0;
  const plan = createFramePlanner({now: () => clock});
  const step = (signature, result = {}) => { const kind = plan.next(signature); clock += plan.done({kind, tookMs: 120, accepted: true, bytes: 40 * 1024, ...result}); return kind; };
  // Each 40 KB live frame took 0.6 s (550 kbit/s): the uplink is busy, and stays with live frames (paced as before, 4x as long).
  assert.equal(step(picture(80), {tookMs: 600}), 'live');
  assert.equal(clock, 2400);
  assert.deepEqual([step(picture(80), {tookMs: 600}), step(picture(80), {tookMs: 600})], ['live', 'live']);
  // Quick again: sharp.
  assert.equal(step(picture(80)), 'live');
  assert.equal(step(picture(80), {accepted: false}), 'detail', 'refused (the App\'s audio queue was full)');
  assert.equal(clock, 3 * 2400 + 1000 + 3000, 'a refused one waits 3 s');
  assert.equal(step(picture(80)), 'live', 'then a live frame measures the uplink again');
  assert.equal(step(picture(80)), 'detail', '4 s after the refused one');
  // The service lost the sharp frame (a thumbnail it did not take): live frames again, then sharp again later.
  assert.equal(step(picture(80)), 'skip');
  assert.equal(step(picture(80), {accepted: false}), 'same');
  assert.equal(step(picture(80)), 'live');
});

test('a sharp frame waits as long again as it took before the next look', async () => {
  const {createFramePlanner} = await import('./camera-photo.mjs');
  let clock = 0;
  const plan = createFramePlanner({now: () => clock});
  plan.done({kind: plan.next(picture(80)), tookMs: 100, bytes: 40 * 1024}); clock += 1000;
  assert.equal(plan.next(picture(80)), 'detail');
  assert.equal(plan.done({kind: 'detail', tookMs: 2500}), 2500);
  assert.equal(plan.done({kind: 'detail', tookMs: 9000}), 6000);
});

test('the sharp frame is as large as the uplink just showed it can carry in about a second', async () => {
  const {createFramePlanner, FRAME_SIZES} = await import('./camera-photo.mjs');
  const sizeAfter = (tookMs, bytes = 40 * 1024) => {
    let clock = 0;
    const plan = createFramePlanner({now: () => clock});
    plan.done({kind: plan.next(picture(80)), tookMs, bytes}); clock += 1000;
    return [plan.next(picture(80)), plan.detailSize];
  };
  assert.deepEqual(sizeAfter(150), ['detail', FRAME_SIZES.detail], '40 KB in 0.15 s (2.2 Mbit/s with the round trip): 1280 px');
  assert.deepEqual(sizeAfter(400), ['detail', FRAME_SIZES.detailMid], '40 KB in 0.4 s (820 kbit/s): 960 px');
  assert.equal(sizeAfter(700)[0], 'live', '40 KB in 0.7 s (470 kbit/s): none');
  assert.equal(sizeAfter(100, 2 * 1024)[0], 'live', 'a tiny frame that went up fast says little: none');
});

// 12/04: 43 KB live frames held the App's audio back 3.5 s at 96 kbit/s; 2.4 KB ones (about 100 px) left V blind.
test('a live frame is as large as the uplink drains in about 0.6 s, never under 320 px', async () => {
  const {liveFrameSize, createFramePlanner, LIVE_FRAME_MIN_EDGE, FRAME_SIZES} = await import('./camera-photo.mjs');
  // Not yet measured: a narrow link is assumed.
  assert.equal(liveFrameSize(0).maxBytes, 7200);
  assert.equal(liveFrameSize(64).maxBytes, 4800);
  assert.equal(liveFrameSize(2000).maxBytes, FRAME_SIZES.live.maxBytes, 'a fast link gets the full live frame');
  assert.equal(liveFrameSize(10).maxBytes, 4096, 'a floor, however slow');
  assert.equal(liveFrameSize(96).edges.at(-1), LIVE_FRAME_MIN_EDGE);
  assert.equal(liveFrameSize(96).fit, true);
  let clock = 0;
  const plan = createFramePlanner({now: () => clock});
  assert.equal(plan.liveSize.maxBytes, 7200);
  // A 9 KB frame took 1.2 s (60 kbit/s), and the service did not take it: what the link carries counts all the same.
  plan.next(new Uint8Array(256));
  plan.done({kind: 'live', tookMs: 1200, accepted: false, bytes: 9000});
  assert.equal(plan.liveSize.maxBytes, 4500);
  // Then a fast link: it grows toward the full frame.
  for (let i = 0; i < 6; i++) { clock += 1000; plan.next(new Uint8Array(256)); plan.done({kind: 'live', tookMs: 120, accepted: true, bytes: 30000}); }
  assert(plan.liveSize.maxBytes > 60000);
});

test('encodeFrame with fit takes the largest size that fits, else the smallest it tried', async () => {
  const {encodeFrame} = await import('./camera-photo.mjs');
  const sizes = [];
  const previous = globalThis.document;
  globalThis.document = {createElement: () => {
    const canvas = {width: 0, height: 0, getContext: () => ({drawImage() {}}),
      // Bytes grow with the area and the quality, as a JPEG's do.
      toBlob: (resolve, type, quality) => { const size = Math.round(canvas.width * canvas.height * quality / 10); sizes.push([canvas.width, quality, size]); resolve({size, type}); }};
    return canvas;
  }};
  try {
    const picture = {image: {}, width: 480, height: 640};
    const size = {edges: [640, 320], qualities: [0.5], maxBytes: 7000, fit: true};
    assert.equal((await encodeFrame(picture, 'live', {size})).size, 3840);
    assert.deepEqual(sizes.map(([w]) => w), [480, 240]);
    sizes.length = 0;
    assert.equal((await encodeFrame(picture, 'live', {size: {...size, maxBytes: 1000}})).size, 3840, 'best effort, not smaller than the last edge');
    await assert.rejects(encodeFrame(picture, 'live', {size: {...size, maxBytes: 1000, fit: false}}), /画面太大/u);
  } finally { globalThis.document = previous; }
});

test('stills fit the call uplink, preserve aspect and never emit an oversized or empty JPEG', async () => {
  const {stillJpeg} = await import('./camera-photo.mjs');
  const previous = globalThis.document, sizes = [];
  let bytes = [410000, 280000, 230000];
  globalThis.document = {createElement: () => ({
    getContext: () => ({drawImage() {}}),
    toBlob(done, type) {
      assert.equal(type, 'image/jpeg');
      sizes.push([this.width, this.height]);
      done({type, size:bytes.shift() ?? 0});
    },
  })};
  try {
    const image = {naturalWidth:3024, naturalHeight:4032};
    assert.equal((await stillJpeg(image)).size, 230000);
    assert.deepEqual(sizes, [[960,1280],[960,1280],[768,1024]]);
    bytes = [1234];
    await stillJpeg({videoWidth:640,videoHeight:480}, 0.75);
    assert.deepEqual(sizes.at(-1), [360,480]);
    bytes = Array(8).fill(256 * 1024 + 1);
    await assert.rejects(stillJpeg(image));
    await assert.rejects(stillJpeg(image));
  } finally { globalThis.document = previous; }
});
