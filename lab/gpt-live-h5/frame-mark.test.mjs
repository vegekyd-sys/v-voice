import test from 'node:test';
import assert from 'node:assert/strict';
import {markJpeg, readJpegMark, markedFrame} from './frame-mark.mjs';

const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xd9]);

test('a frame\'s kind travels inside the JPEG and is taken off where it is read', () => {
  for (const kind of ['detail', 'same']) {
    const marked = markJpeg(jpeg, kind);
    assert.deepEqual([...marked.subarray(0, 4)], [0xff, 0xd8, 0xff, 0xfe], 'still starts like a JPEG (the App checks ff d8 ff)');
    const read = readJpegMark(marked);
    assert.equal(read.kind, kind);
    assert.deepEqual([...read.jpeg], [...jpeg], 'the picture comes back byte for byte');
  }
  // Live frames, older pages and Apps: no mark, a live frame, unchanged.
  assert.equal(markJpeg(jpeg, 'live'), jpeg);
  assert.deepEqual(readJpegMark(jpeg), {kind: 'live', jpeg});
  // Someone else's comment, an unknown kind, a cut-off segment: a live frame as it came.
  const other = Uint8Array.from([0xff, 0xd8, 0xff, 0xfe, 0, 7, 104, 101, 108, 108, 111, 0xff, 0xd9]);
  assert.equal(readJpegMark(other).jpeg, other);
  assert.equal(readJpegMark(Uint8Array.from([0xff, 0xd8, 0xff, 0xfe, 0, 200, 1])).kind, 'live');
  const odd = markJpeg(jpeg, 'detail'); odd[6 + 'v-frame:'.length] = 0x78;
  assert.equal(readJpegMark(odd).kind, 'live');
  assert.equal(markJpeg(Uint8Array.from([1, 2, 3]), 'detail').length, 3, 'not a JPEG: left alone');
});

test('a Buffer (the service side) reads the same', () => {
  const read = readJpegMark(Buffer.from(markJpeg(jpeg, 'detail')));
  assert.equal(read.kind, 'detail');
  assert.deepEqual([...read.jpeg], [...jpeg]);
});

test('capture timestamps are stripped with live camera metadata, while old marks still work', () => {
  const capturedAt=1796380000001;
  const read=readJpegMark(markJpeg(jpeg,'live',{capturedAt}));
  assert.deepEqual(read,{kind:'live',jpeg,capturedAt});
  assert.deepEqual(readJpegMark(markJpeg(jpeg,'detail')),{kind:'detail',jpeg});
});

test('a Blob ready to send: live as it is, the others marked', async () => {
  const blob = new Blob([jpeg], {type: 'image/jpeg'});
  assert.equal(await markedFrame(blob, 'live'), blob);
  assert.equal(await markedFrame(blob), blob);
  const marked = await markedFrame(blob, 'same');
  assert.equal(marked.type, 'image/jpeg');
  assert.equal(readJpegMark(new Uint8Array(await marked.arrayBuffer())).kind, 'same');
});
