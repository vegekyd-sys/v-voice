import {test} from 'node:test';
import assert from 'node:assert/strict';
import {previewImageUrl, previewFallback, PREVIEW_WIDTH, createMediaWarmer} from './media-references.mjs';

// Invented addresses in the shape Makaron's storage CDN uses.
const original = 'https://cdn.makaron.app/storage/v1/object/public/images/fixture-user/fixture-made.jpg';

test('a picture on Makaron storage is shown from its resized copy', () => {
  assert.equal(previewImageUrl(original),
    `https://cdn.makaron.app/storage/v1/render/image/public/images/fixture-user/fixture-made.jpg?width=${PREVIEW_WIDTH}&quality=75&resize=contain`);
  assert.equal(previewImageUrl(original.replace('.jpg', '.png'), 240),
    'https://cdn.makaron.app/storage/v1/render/image/public/images/fixture-user/fixture-made.png?width=240&quality=75&resize=contain');
});

test('anything else is shown as it is', () => {
  for (const href of [
    'https://cdn.example/storage/v1/object/public/images/a.jpg', // another host
    'http://cdn.makaron.app/storage/v1/object/public/images/a.jpg', // not https
    original.replace('.jpg', '.mp4'), // a video
    original + '?token=x', // already carries its own parameters
    'https://cdn.makaron.app/storage/v1/object/sign/images/a.jpg', // a signed (private) object
    '/api/board-image?q=x', // the page's own photographs
    'not a url',
  ]) assert.equal(previewImageUrl(href), href);
});

test('a resized copy that fails goes back to the original once', () => {
  const image = {dataset: {}, src: previewImageUrl(original)};
  assert.equal(previewFallback(image, original), true);
  assert.equal(image.src, original);
  assert.equal(previewFallback(image, original), false);
  assert.equal(previewFallback(null, original), false);
});

test('while a picture is made, the CDN connection is kept warm every 8 s, and no longer once it is done', () => {
  let clock = 0, pings = 0;
  const timers = [];
  const warmer = createMediaWarmer({ping: () => { pings++; return Promise.resolve(); }, now: () => clock,
    setTimer: (fn, ms) => { const t = {fn, at: clock + ms}; timers.push(t); return t; }, clearTimer: t => { t.fn = null; }});
  const run = until => { for (;;) { const next = timers.filter(t => t.fn && t.at <= until).sort((a, b) => a.at - b.at)[0]; if (!next) break; clock = next.at; const fn = next.fn; next.fn = null; fn(); } clock = until; };
  warmer.warm();
  assert.equal(pings, 1, 'at once');
  warmer.warm();
  assert.equal(pings, 1, 'asked again in the same moment: one connection is enough');
  run(20000);
  assert.equal(pings, 3, 'at 0, 8 and 16 s');
  warmer.stop();
  run(60000);
  assert.equal(pings, 3);
  warmer.warm(); run(200000);
  assert.equal(pings, 3 + Math.ceil(90000 / 8000), 'and gives up after 90 s');
});
