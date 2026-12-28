import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, readdir, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBoardHistory, photoName} from './board-history.mjs';

// Invented pages: a lesson on how a kettle boils, then a second page.
const page = (serial, blocks, extra = {}) => ({rev: 1, serial, title: serial === 1 ? '水壶怎么烧开' : '为什么会响', blocks, focus: '', pending: null, lesson: true, late: false, ...extra});
const note = (id, h) => ({id, t: 'sticky', h});
const photo = {id: 'b9', t: 'photo', query: '电水壶 加热盘'};

function fixture({held = {'电水壶 加热盘': {bytes: new Uint8Array([1, 2, 3]), type: 'image/jpeg'}}} = {}) {
  const canvases = new Map(), ticks = [], audits = [];
  let clock = 1_000;
  const board = {canvas: id => canvases.get(id) ?? {zones: [], active: ''}};
  const photos = {cached: async query => held[query] ?? null};
  const assets = {page: () => ({assets: [{id: 'a1', kind: 'image', state: 'ready', url: 'https://example.test/a1.png', name: '水壶剖面'}, {id: 'a2', kind: 'video', state: 'making'}]})};
  const set = (id, zones, active) => canvases.set(id, {zones, active: active ?? `z${zones.at(-1).serial}`});
  const tick = (ms = 1000) => { clock += ms; for (const fn of [...ticks]) fn(); };
  return {board, photos, assets, set, tick, ticks, audits, now: () => clock, timer: fn => { ticks.push(fn); return fn; }, clear: fn => { const at = ticks.indexOf(fn); if (at >= 0) ticks.splice(at, 1); }};
}
const make = async (f, extra = {}) => {
  const directory = await mkdtemp(join(tmpdir(), 'board-history-'));
  return {directory, history: createBoardHistory({directory, board: f.board, photos: f.photos, assets: f.assets, now: f.now, setTimer: f.timer, clearTimer: f.clear, audit: event => f.audits.push(event), ...extra})};
};
const ID = 'voice-session-0001';

test('keeps each version of a page once, and a frame each time the canvas changes', async () => {
  const f = fixture(), {history, directory} = await make(f);
  history.watch(ID);
  f.tick();                                   // nothing drawn yet: no frame
  f.set(ID, [page(1, [note('a', '冷水')])]); f.tick();
  f.set(ID, [page(1, [note('a', '冷水')], {rev: 7, focus: 'a'})]); f.tick();   // only the voice moved on: same page
  f.set(ID, [page(1, [note('a', '冷水'), photo])]); f.tick();
  f.set(ID, [page(1, [note('a', '冷水'), photo]), page(2, [note('c', '气泡')])]); f.tick();
  f.set(ID, [page(1, [note('a', '冷水'), photo]), page(2, [note('c', '气泡')])], 'z1'); f.tick();  // V went back to the first page
  assert.equal(await history.finish(ID), true);
  assert.equal(f.ticks.length, 0, 'the call is no longer looked at');
  const record = await history.read(ID);
  assert.deepEqual(record.frames.map(frame => [frame.at, frame.active, frame.zones.join()]),
    [[3000, 'z1', 'p1'], [5000, 'z1', 'p2'], [6000, 'z2', 'p2,p3'], [7000, 'z1', 'p2,p3']]);
  assert.equal(Object.keys(record.pages).length, 3);
  assert.equal(record.pages.p1.rev, undefined, 'no revision or voice position is kept');
  assert.equal(record.pages.p1.focus, undefined);
  assert.deepEqual(record.assets, [{id: 'a1', kind: 'image', state: 'ready', url: 'https://example.test/a1.png', name: '水壶剖面'}]);
  const name = photoName('电水壶 加热盘', 'image/jpeg');
  assert.deepEqual(record.photos, {'电水壶 加热盘': name});
  assert.deepEqual([...await readFile(join(directory, ID, name))], [1, 2, 3]);
  assert.equal((await stat(join(directory, ID, 'board.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(directory, ID))).mode & 0o777, 0o700);
  assert.deepEqual(await history.photo(ID, name), {bytes: Buffer.from([1, 2, 3]), type: 'image/jpeg'});
  assert.equal(f.audits.at(-1).type, 'board.history-saved');
});

test('a call with nothing drawn keeps nothing', async () => {
  const f = fixture(), {history, directory} = await make(f);
  history.watch(ID); f.tick(); f.tick();
  assert.equal(await history.finish(ID), false);
  assert.deepEqual(await readdir(directory), []);
  assert.equal(await history.finish('never-watched-1'), false);
});

test('the last look happens at the end, before the director lets the call go', async () => {
  const f = fixture(), {history} = await make(f);
  history.watch(ID);
  f.set(ID, [page(1, [note('a', '冷水')])]);   // drawn between two looks
  assert.equal(await history.finish(ID), true);
  assert.equal((await history.read(ID)).frames.length, 1);
});

test('a photograph that is no longer held is left out, and said so', async () => {
  const f = fixture({held: {}}), {history} = await make(f);
  history.watch(ID); f.set(ID, [page(1, [photo])]);
  await history.finish(ID);
  assert.deepEqual((await history.read(ID)).photos, {});
  assert.equal(f.audits.at(-1).missing, 1);
});

test('a redialled call: the lost call keeps its board so far, the new one goes on from there', async () => {
  const f = fixture(), {history} = await make(f);
  const next = 'voice-session-0002';
  history.watch(ID);
  f.set(ID, [page(1, [note('a', '冷水')])]); f.tick();
  assert.equal(history.adopt(next, ID), true);
  f.set(next, [page(1, [note('a', '冷水')]), page(2, [note('c', '气泡')])]); f.tick();
  await history.finish(next);
  await history.flush();
  assert.equal((await history.read(ID)).frames.length, 1);
  assert.equal((await history.read(next)).frames.length, 2);
});

test('only well-formed ids and photo names are read', async () => {
  const f = fixture(), {history} = await make(f);
  assert.equal(await history.read('../etc'), null);
  assert.equal(await history.photo(ID, '../board.json'), null);
  assert.equal(await history.photo(ID, 'board.json'), null);
  assert.equal(await history.read(ID), null);
});

test('stops keeping more once a call is very long, and marks the record', async () => {
  const f = fixture(), {history} = await make(f, {maxFrames: 2});
  history.watch(ID);
  for (let i = 1; i <= 4; i += 1) { f.set(ID, [page(1, [note('a', '第' + i + '步')])]); f.tick(); }
  await history.finish(ID);
  const record = await history.read(ID);
  assert.equal(record.frames.length, 2);
  assert.equal(record.truncated, true);
});

test('not made without a directory or a board', () => {
  assert.equal(createBoardHistory({board: {canvas() {}}}), null);
  assert.equal(createBoardHistory({directory: '/tmp/x'}), null);
});

test('Google replay keeps exact public IDs without locations, map, polyline, phone or ratings', async () => {
  const f = fixture(), {history} = await make(f);
  const item = {id: 'p', h: 'Fixture Cafe', lat: 35.68, lng: 139.77, googlePlaceId: 'ChIJ_123456', rating: {value: 4.9}, phone: '000000'};
  const map = {id: 'm', t: 'map', datum: 'wgs84', mapRef: 'gmap:fixture', spots: [item],
    here: {lat: 35.6849, lng: 139.7604}, route: {line: [[139, 36], [140, 37]]}};
  history.watch(ID);
  f.set(ID, [page(1, [map, {id: 'c', t: 'places', datum: 'wgs84', items: [item]}, note('a', '保留便签')]), page(2, [map])]); f.tick();
  assert.equal(await history.finish(ID), true);
  const saved = await history.read(ID);
  assert.deepEqual(saved.pages.p1.blocks.map(b => b.t), ['places', 'sticky']);
  assert.equal(saved.pages.p2.blocks[0].items[0].googlePlaceId, item.googlePlaceId);
  assert.doesNotMatch(JSON.stringify(saved.pages), /35\.68|139\.7|gmap:|Fixture|phone|rating|line":/u);
  assert.match(JSON.stringify(saved.pages), /保留便签/u);
});
