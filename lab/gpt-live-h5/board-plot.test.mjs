import test from 'node:test';
import assert from 'node:assert/strict';
import {arcAnchor, arcPath, axesLayout, dotLayout, compileFormula, fitRange, formulaPath, graphAnchor, niceTicks, seriesPoints, smoothPath, tickLabel} from './board-plot.mjs';

const near = (actual, expected, room = 1e-9) => assert.ok(Math.abs(actual - expected) <= room, `${actual} ≈ ${expected}`);

test('formulas the way a lesson writer types them', () => {
  const cases = [
    ['x^2', 3, 9], ['y = x²', 3, 9], ['x**3-x', 2, 6], ['-x^2+4', 1, 3], ['2^-x', 1, .5], ['1.07^x', 10, 1.07 ** 10],
    ['1+0.07x', 10, 1.7], ['3(x+1)', 1, 6], ['(x-1)(x+2)', 2, 4], ['sin x', Math.PI / 2, 1], ['sin(x)^2', Math.PI / 2, 1],
    ['exp(-x^2/2)', 0, 1], ['e^(-x^2/2)', 0, 1], ['xe^x', 1, Math.E], ['lnx', Math.E, 1], ['log(x)', 100, 2], ['√x', 9, 3],
    ['2πx', 1, 2 * Math.PI], ['10 − 2×x', 3, 4], ['x÷2', 3, 1.5], ['f(x) = abs(x)', -2, 2],
  ];
  for (const [formula, x, y] of cases) {
    const fn = compileFormula(formula);
    assert.ok(fn, formula);
    near(fn(x), y, 1e-9);
  }
  // -x^2 is -(x^2), and powers lean right.
  near(compileFormula('-x^2')(3), -9);
  near(compileFormula('2^x^2')(2), 16);
});

test('anything else is refused, never evaluated', () => {
  for (const formula of ['', 'abc', 'x+', '((x)', 'x)', 'process.exit()', 'constructor', 'alert(1)', 'x;1', 'sin', '2'.repeat(81), null, undefined, {}])
    assert.equal(compileFormula(formula), null, String(formula));
});

test('round ticks and ranges fitted to what is plotted', () => {
  assert.deepEqual(niceTicks(0, 40, 5), [0, 10, 20, 30, 40]);
  assert.deepEqual(niceTicks(-3, 3, 5), [-2, 0, 2]);
  assert.deepEqual(niceTicks(0, 1, 4), [0, 0.5, 1]);
  assert.deepEqual([tickLabel(0.5), tickLabel(2), tickLabel(12000), tickLabel(-0.25)], ['0.5', '2', '12k', '-0.25']);
  const sampled = (formula, from, to) => Array.from({length: 161}, (_, i) => compileFormula(formula)(from + (to - from) * i / 160));
  assert.deepEqual(fitRange(sampled('x^2', -3, 3)), [0, 10]);
  assert.deepEqual(fitRange(sampled('sin(x)', 0, 6.28)), [-1, 1]);
  assert.deepEqual(fitRange(sampled('2x+1', 0, 5)), [0, 12]);
  // An asymptote does not flatten the rest of the curve.
  const [low, high] = fitRange(sampled('1/x', -5, 5));
  assert.ok(high <= 10 && low >= -10, `${low}..${high}`);
});

test('a graph is drawn inside its axes and cut where it leaves them', () => {
  const axes = {p: [10, 5, 80, 50], x: [-5, 5], y: [-4, 4]};
  const d = formulaPath(compileFormula('1/x'), axes);
  // Two pieces, either side of the asymptote, and nothing outside the box.
  assert.equal(d.match(/M/gu).length, 2);
  const numbers = d.match(/-?\d+(?:\.\d+)?/gu).map(Number);
  for (let at = 0; at < numbers.length; at += 2) {
    assert.ok(numbers[at] >= 10 - 1e-6 && numbers[at] <= 90 + 1e-6);
    assert.ok(numbers[at + 1] >= 5 - 1e-6 && numbers[at + 1] <= 55 + 1e-6);
  }
  const parabola = formulaPath(compileFormula('x^2'), {p: [10, 5, 80, 50], x: [-3, 3], y: [0, 10]});
  assert.match(parabola, /^M10 10 /u, 'starts at (-3, 9)');
  assert.equal(parabola.match(/M/gu).length, 1);
});

test('axes cross at zero, with ticks and their names', () => {
  const layout = axesLayout({p: [10, 5, 80, 50], x: [-3, 3], y: [-1, 1], xl: 'x', yl: 'y'});
  // The y axis stands at x = 0 (the middle), the x axis lies at y = 0 (the middle).
  assert.match(layout.lines, /^M10 30 L93 30 /u);
  assert.match(layout.lines, / M50 55 L50 2 /u);
  assert.deepEqual(layout.names.map(name => name.label), ['x', 'y']);
  assert.ok(layout.labels.some(label => label.label === '2'), 'x ticks');
  assert.ok(!layout.labels.some(label => label.label === '0'), 'zero is not written where the axes cross');
  const corner = axesLayout({p: [10, 5, 80, 50], x: [0, 40], y: [0, 15]});
  assert.match(corner.lines, /^M10 55 L93 55 /u, 'from the corner when 0 is at the edge');
  assert.ok(corner.labels.some(label => label.label === '0' && label.anchor === 'middle'));
});

test('a dot on a graph: where its numbers land, and guides to each axis', () => {
  const axes = {p: [10, 5, 80, 50], x: [0, 10], y: [0, 10]};
  assert.deepEqual(dotLayout([5, 5], axes), {spot: [50, 30], guides: 'M50 30 L50 55 M50 30 L10 30'});
  // Off the graph: held at its edge.
  assert.deepEqual(dotLayout([20, -3], axes).spot, [90, 55]);
});

test('where a graph is named: at the point asked for, beside it where the curve is steep', () => {
  const axes = {p: [10, 5, 80, 50], x: [0, 10], y: [0, 10]};
  const flat = graphAnchor({f: '9-0.8x', at: 5}, axes);
  assert.deepEqual(flat.spot, [50, 30]);
  assert.equal(flat.dot, true);
  assert.equal(flat.steep, false);
  assert.equal(graphAnchor({f: '1.5^x'}, axes).steep, true);
  assert.equal(graphAnchor({f: 'x/2'}, axes).dot, false);
  const series = graphAnchor({p: [1, 3, 2, 4, 3, 9], at: 2.2}, axes);
  assert.deepEqual(series.spot, seriesPoints([2, 4], axes)[0]);
});

test('smooth curves pass through their points; arcs turn the way they do on paper', () => {
  const d = smoothPath([5, 15, 30, 15, 50, 45, 70, 15, 95, 15]);
  assert.match(d, /^M5 15 C/u);
  for (const point of ['30 15', '50 45', '70 15', '95 15']) assert.ok(d.includes(point), point);
  assert.equal(smoothPath([1, 2]), '');
  // A rainbow: from the right, over the top, to the left.
  assert.equal(arcPath([50, 56, 40, 0, 180]), 'M90 56 A40 40 0 0 0 10 56');
  assert.equal(arcPath([50, 30, 10, -90, 90], true), 'M50 30 L50 40 A10 10 0 0 0 50 20 Z');
  assert.deepEqual(arcAnchor([50, 56, 40, 0, 180]), [50, 12]);
});
