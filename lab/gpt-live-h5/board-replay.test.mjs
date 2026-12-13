import assert from 'node:assert/strict';
import test from 'node:test';
import {boardAt, pageTurns, turnFrames} from './board-replay.mjs';

// Invented: a short lesson on a kettle, two pages.
const record = {
  pages: {
    p1: {serial: 1, title: '水壶怎么烧开', blocks: [{id: 'a', t: 'sticky', h: '冷水'}]},
    p2: {serial: 1, title: '水壶怎么烧开', blocks: [{id: 'a', t: 'sticky', h: '冷水'}, {id: 'b', t: 'sticky', h: '加热'}]},
    p3: {serial: 2, title: '为什么会响', blocks: [{id: 'c', t: 'sticky', h: '气泡'}]},
  },
  frames: [{at: 100, active: 'z1', zones: ['p1']}, {at: 200, active: 'z1', zones: ['p2']}, {at: 400, active: 'z2', zones: ['p2', 'p3']}],
};

test('the board at a moment is the last frame up to it, on the page V was on', () => {
  assert.equal(boardAt(record, 99), null);
  const first = boardAt(record, 150);
  assert.equal(first.scene.blocks.length, 1);
  assert.equal(first.frame, 0);
  const later = boardAt(record, 1e9);
  assert.equal(later.scene.title, '为什么会响');
  assert.deepEqual(later.canvas.zones.map(zone => zone.serial), [1, 2]);
  assert.equal(later.canvas.active, 'z2');
  assert.equal(later.scene.rev, 3, 'a new frame is a new revision for the board component');
  assert.equal(later.scene.focus, '');
  assert.equal(boardAt({frames: [{at: 1, active: 'z9', zones: ['gone']}], pages: {}}, 5), null);
  assert.equal(boardAt(null, 5), null);
});

test('each line shows the board as it was when the line was over', () => {
  const turns = [{role: 'user', at: 90}, {role: 'assistant', at: 95}, {role: 'user', at: 300}, {role: 'assistant', at: 310}];
  // V's first line ran from 95 to 300: what it drew by then (p2) goes with it; the last runs to the end.
  assert.deepEqual(turnFrames(record, turns, 1000), [-1, 1, 1, 2]);
  assert.deepEqual(pageTurns(record, turns, 1000), {1: '水壶怎么烧开', 3: '为什么会响'});
  assert.deepEqual(turnFrames(record, [], 1000), []);
});
