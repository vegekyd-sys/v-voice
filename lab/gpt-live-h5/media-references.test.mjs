import {test} from 'node:test';
import assert from 'node:assert/strict';
import {previewImageUrl, previewFallback, PREVIEW_WIDTH} from './media-references.mjs';

// Invented addresses in the shape Makaron's storage CDN uses.
const original = 'https://cdn.makaron.app/storage/v1/object/public/images/fixture-user/fixture-made.jpg';

test('a picture on Makaron storage is shown from its resized copy', () => {
  assert.equal(previewImageUrl(original),
    `https://cdn.makaron.app/storage/v1/render/image/public/images/fixture-user/fixture-made.jpg?width=${PREVIEW_WIDTH}&quality=75`);
  assert.equal(previewImageUrl(original.replace('.jpg', '.png'), 240),
    'https://cdn.makaron.app/storage/v1/render/image/public/images/fixture-user/fixture-made.png?width=240&quality=75');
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
