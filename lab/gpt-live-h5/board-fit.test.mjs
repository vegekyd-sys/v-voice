import test from 'node:test';
import assert from 'node:assert/strict';
import {createZoomHold, fitZoom} from './board-fit.mjs';
import {flowArrangement} from './board-scene.mjs';

// A page as ui/board.jsx useFit sees it: blocks of fixed height and a three-node flow whose shape
// follows its own width (flowArrangement). The flow is laid out again only after a fit has drawn the
// page at its new zoom (a ResizeObserver, then React), so a fit measures it in the shape of the last
// drawing. Numbers from the desktop page of 12-11 that flickered: a 357 px flow at full size, a
// 1099 px panel, a row flow 138 px high and a standing one 341 px.
const NODES = ['a', 'b', 'c'].map(id => ({id, label: id}));
const EDGES = [['a', 'b'], ['b', 'c']];
function page({flowWidth = 357, room = 1099, others = 961} = {}) {
  let zoom = 1, shape = flowArrangement(NODES, EDGES, flowWidth).shape;
  const content = () => others + (shape === 'row' ? 138 : 341);
  return {
    room,
    get zoom() { return zoom; },
    get shape() { return shape; },
    measure: at => at * content(),
    draw(at) { zoom = at; },
    // The flow measures itself at the new zoom and takes its shape; true when the page changed size.
    relayout() { const next = flowArrangement(NODES, EDGES, Math.round(flowWidth / zoom)).shape; const changed = next !== shape; shape = next; return changed; },
  };
}
function run(fit, sheet, rounds = 12) {
  const zooms = [];
  for (let round = 0; round < rounds; round++) {
    sheet.draw(fit(sheet));
    zooms.push(Number(sheet.zoom.toFixed(3)));
    if (!sheet.relayout()) break;
  }
  return zooms;
}

test('the flickering page of 12-11 flips between two zooms when every fit starts afresh', () => {
  const sheet = page();
  assert.equal(sheet.shape, 'layers', 'the flow stands up at full size on this page');
  const zooms = run(sheet => fitZoom({room: sheet.room, least: .62, measure: sheet.measure}), sheet);
  assert.equal(zooms.length, 12, 'never settles');
  assert.ok(new Set(zooms).size === 2 && zooms.includes(1), `flips between full size and smaller: ${zooms}`);
});

test('held, the page settles at the smaller zoom with the flow in a row and stays still', () => {
  const sheet = page(), hold = createZoomHold();
  const zooms = run(sheet => hold.settle('822x1099', fitZoom({room: sheet.room, least: .62, measure: sheet.measure})), sheet);
  assert.ok(zooms.length <= 3, `settles: ${zooms}`);
  assert.ok(zooms.at(-1) < 1);
  assert.equal(sheet.shape, 'row');
  assert.ok(sheet.measure(sheet.zoom) <= sheet.room + 1, 'and fits its panel');
});

test('a page that fits at full size is not drawn smaller', () => {
  const sheet = page({flowWidth: 500}), hold = createZoomHold();
  assert.deepEqual(run(sheet => hold.settle('822x1099', fitZoom({room: sheet.room, least: .62, measure: sheet.measure})), sheet), [1]);
});

test('a new panel size or new pieces fit afresh; the same panel only ever goes smaller', () => {
  const hold = createZoomHold();
  assert.equal(hold.settle('822x1099', .9), .9);
  assert.equal(hold.settle('822x1099', 1), .9);
  assert.equal(hold.settle('822x1099', .8), .8);
  assert.equal(hold.settle('900x1099', 1), 1, 'the window was resized');
  assert.equal(hold.settle('900x1099', .95), .95);
  hold.reset();
  assert.equal(hold.settle('900x1099', 1), 1, 'a piece went on or came off the page');
});

test('fitZoom: full size when it fits, never below the floor', () => {
  assert.equal(fitZoom({room: 1000, least: .62, measure: () => 900}), 1);
  assert.equal(fitZoom({room: 1000, least: .62, measure: zoom => zoom * 5000}), .62);
  const zoom = fitZoom({room: 1000, least: .62, measure: zoom => zoom * 1100});
  assert.ok(zoom < 1 && zoom * 1100 <= 1001, String(zoom));
});

test('a page asked to be bigger is raised back to the biggest zoom that fits after an overshoot', () => {
  // Taller than the room above zoom 1.1 (a flow standing up), short below it.
  const measure = zoom => zoom > 1.1 ? 900 : 300;
  const zoom = fitZoom({measure, room: 440, least: .62, start: 1.5, passes: 6});
  assert.ok(zoom > 1.0 && zoom <= 1.1, String(zoom));
});
