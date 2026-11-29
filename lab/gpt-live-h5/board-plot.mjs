// Curves for the call board's sketches (the `draw` block, a 100 x 60 sheet):
// a smooth line through a few points, arcs and wedges, ellipses, and graphs
// on a pair of axes, drawn from a formula the lesson writer gives ("1.07^x")
// or from a few data points. Pure geometry, shared by the service (which
// checks what the writer sent) and the page (which draws it).

const round = value => Math.round(value * 100) / 100;

// ---------- formulas ----------
// A small reader for y = f(x): numbers, x, pi and e, + - * / ^ (and **),
// brackets, a few functions and multiplication without a sign ("2x", "3(x+1)").
// Nothing in it reaches the language's own evaluator.
const FUNCTIONS = Object.freeze({
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
  exp: Math.exp, ln: Math.log, log: Math.log10, lg: Math.log10, log2: Math.log2, sqrt: Math.sqrt, abs: Math.abs,
});
const CONSTANTS = Object.freeze({pi: Math.PI, e: Math.E});
const NAMES = /asin|acos|atan|sqrt|exp|log2|log|sin|cos|tan|abs|ln|lg|pi|x|e/gu;
// What a writer is likely to type, in the plain form the reader knows.
function plainFormula(source) {
  return String(source ?? '')
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu, digits => '^' + [...digits].map(digit => '⁰¹²³⁴⁵⁶⁷⁸⁹'.indexOf(digit)).join(''))
    .normalize('NFKC').toLowerCase()
    .replace(/^\s*(?:y|f\s*\(\s*x\s*\))\s*=/u, '')
    .replace(/[−–—]/gu, '-').replace(/[×·✕]/gu, '*').replace(/÷/gu, '/').replace(/\*\*/gu, '^').replace(/π/gu, 'pi')
    .replace(/√/gu, ' sqrt ');
}
function tokens(source) {
  const list = [], pattern = /\s*(?:(\d+(?:\.\d*)?|\.\d+)|([a-z]+\d?)|([-+*/^(),]))/uy;
  let at = 0;
  while (at < source.length) {
    pattern.lastIndex = at;
    const match = pattern.exec(source);
    if (!match) { if (/^\s*$/u.test(source.slice(at))) break; return null; }
    at = pattern.lastIndex;
    if (match[1]) list.push({n: Number(match[1])});
    else if (match[2]) {
      // "xe", "lnx", "2pix": a run of known names written together is read one name at a time.
      const word = match[2], parts = Object.hasOwn(FUNCTIONS, word) || Object.hasOwn(CONSTANTS, word) || word === 'x' ? [word] : word.match(NAMES);
      if (!parts || parts.join('') !== word) return null;
      for (const part of parts) list.push({w: part});
    }
    else list.push({s: match[3]});
  }
  return list;
}
/**
 * The function a formula describes, x => y, or null when it is not one this
 * reader knows (an unknown word, a stray bracket, more than 80 characters).
 */
export function compileFormula(source) {
  const plain = plainFormula(source);
  if (!plain.trim() || plain.length > 80) return null;
  const list = tokens(plain);
  if (!list?.length) return null;
  let at = 0, depth = 0;
  const peek = () => list[at], take = () => list[at++];
  const is = symbol => peek()?.s === symbol;
  const fail = () => { throw new SyntaxError('formula'); };
  // A token that can begin a factor, for multiplication written without a sign.
  const starts = token => token && (token.n !== undefined || token.w !== undefined || token.s === '(');
  function sum() {
    let left = product();
    while (is('+') || is('-')) { const minus = take().s === '-', right = product(), a = left; left = minus ? x => a(x) - right(x) : x => a(x) + right(x); }
    return left;
  }
  function product() {
    let left = unary();
    for (;;) {
      if (is('*') || is('/')) { const divide = take().s === '/', right = unary(), a = left; left = divide ? x => a(x) / right(x) : x => a(x) * right(x); }
      else if (starts(peek())) { const right = power(), a = left; left = x => a(x) * right(x); }
      else return left;
    }
  }
  function unary() {
    if (is('-')) { take(); const inner = unary(); return x => -inner(x); }
    if (is('+')) { take(); return unary(); }
    return power();
  }
  function power() {
    const base = atom();
    if (!is('^')) return base;
    take();
    const exponent = unary();
    return x => base(x) ** exponent(x);
  }
  function atom() {
    if (++depth > 40) fail();
    const token = take();
    if (!token) fail();
    if (token.n !== undefined) { const value = token.n; return () => value; }
    if (token.s === '(') { const inner = sum(); if (!is(')')) fail(); take(); return inner; }
    if (token.w === 'x') return x => x;
    if (Object.hasOwn(CONSTANTS, token.w)) { const value = CONSTANTS[token.w]; return () => value; }
    if (Object.hasOwn(FUNCTIONS, token.w)) {
      const apply = FUNCTIONS[token.w];
      // "sin(x)", and also "sin x" / "sin 2x" without brackets.
      const inner = is('(') ? atom() : power();
      return x => apply(inner(x));
    }
    return fail();
  }
  try {
    const fn = sum();
    return at === list.length ? fn : null;
  } catch { return null; }
}

// ---------- scales ----------
/** Round tick values covering [min, max], about `count` of them (1, 2, 5 x 10^k apart). */
export function niceTicks(min, max, count = 5) {
  if (!(max > min)) return [min];
  const raw = (max - min) / Math.max(1, count - 1), power = 10 ** Math.floor(Math.log10(raw)), unit = raw / power;
  const step = (unit < 1.5 ? 1 : unit < 3 ? 2 : unit < 7 ? 5 : 10) * power, ticks = [];
  for (let value = Math.ceil(min / step - 1e-9) * step; value <= max + step * 1e-9; value += step) ticks.push(Number((Math.abs(value) < step * 1e-9 ? 0 : value).toPrecision(12)));
  return ticks;
}
/** A tick's words: short enough for a phone ("1.5", "40", "12k"). */
export function tickLabel(value) {
  const abs = Math.abs(value);
  if (abs >= 1e4) return String(Number((value / 1000).toPrecision(3))) + 'k';
  return String(Number(value.toPrecision(3)));
}
/** A range that shows all of `values` with round ends, from a row of samples (a few strays ignored). */
export function fitRange(values) {
  const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!finite.length) return [-1, 1];
  const pick = share => finite[Math.min(finite.length - 1, Math.max(0, Math.round(share * (finite.length - 1))))];
  // From a sampled formula, the outermost 2% may run off towards an asymptote (1/x, tan x).
  let low = finite.length > 40 ? pick(.02) : finite[0], high = finite.length > 40 ? pick(.98) : finite.at(-1);
  if (finite.length > 40 && finite[0] >= low - (high - low) * .15) low = finite[0];
  if (finite.length > 40 && finite.at(-1) <= high + (high - low) * .15) high = finite.at(-1);
  // A graph of something that starts near nothing shows the nothing.
  if (low > 0 && low < high * .5) low = 0;
  if (high < 0 && high > low * .5) high = 0;
  if (high - low < 1e-9) { low -= 1; high += 1; }
  const ticks = niceTicks(low, high, 6), step = ticks.length > 1 ? ticks[1] - ticks[0] : 1;
  return [Number((Math.floor(low / step + 1e-9) * step).toPrecision(12)), Number((Math.ceil(high / step - 1e-9) * step).toPrecision(12))];
}

// ---------- axes and graphs ----------
/** Where a value lands on the sheet, for axes {p: [x, y, width, height], x: [min, max], y: [min, max]}. */
export function axesScale(axes) {
  const [left, top, width, height] = axes.p, [x0, x1] = axes.x, [y0, y1] = axes.y;
  return {
    x: value => left + (value - x0) / (x1 - x0) * width,
    y: value => top + height - (value - y0) / (y1 - y0) * height,
  };
}
const SAMPLES = 160;
/** The y values of a formula across the axes' x range, for fitting a range. */
export function sampleFormula(fn, [x0, x1], count = SAMPLES) {
  const out = [];
  for (let i = 0; i <= count; i++) { const x = x0 + (x1 - x0) * i / count; let y; try { y = fn(x); } catch { y = NaN; } out.push([x, y]); }
  return out;
}
/**
 * A formula's graph on its axes as SVG path data: the parts inside the axes'
 * y range, cut where the curve leaves it (so 1/x or tan x break cleanly).
 */
export function formulaPath(fn, axes) {
  const scale = axesScale(axes), [y0, y1] = axes.y, pieces = [];
  let piece = null, last = null;
  const inside = y => Number.isFinite(y) && y >= y0 && y <= y1;
  const cross = (a, b) => {
    const edge = b[1] > y1 || a[1] > y1 ? y1 : y0, share = (edge - a[1]) / (b[1] - a[1]);
    return [a[0] + (b[0] - a[0]) * share, edge];
  };
  for (const point of sampleFormula(fn, axes.x)) {
    const [, y] = point;
    if (inside(y)) {
      if (!piece) { piece = []; if (last && Number.isFinite(last[1]) && Math.abs(last[1] - y) < (y1 - y0) * 4) piece.push(cross(last, point)); }
      piece.push(point);
    } else if (piece) {
      if (Number.isFinite(y) && Math.abs(last[1] - y) < (y1 - y0) * 4) piece.push(cross(last, point));
      pieces.push(piece); piece = null;
    }
    last = point;
  }
  if (piece) pieces.push(piece);
  return pieces.filter(part => part.length > 1)
    .map(part => 'M' + part.map(([x, y]) => `${round(scale.x(x))} ${round(scale.y(y))}`).join(' L')).join(' ');
}
/** Data points [x1, y1, x2, y2, …] on their axes: the line through them, and each point. */
export function seriesPoints(p, axes) {
  const scale = axesScale(axes), [left, top, width, height] = axes.p, points = [];
  for (let at = 0; at + 1 < p.length; at += 2) points.push([round(Math.min(left + width, Math.max(left, scale.x(p[at])))), round(Math.min(top + height, Math.max(top, scale.y(p[at + 1]))))]);
  return points;
}
/**
 * Where a graph's name goes, and the dot it marks: at x = `at` on the curve, or
 * near its right end. `steep`: the curve climbs or falls there faster than it
 * runs, so the name goes beside the point (on the left) instead of above it.
 */
export function graphAnchor(item, axes, fn = item.f ? compileFormula(item.f) : null) {
  const scale = axesScale(axes), [x0, x1] = axes.x, [y0, y1] = axes.y;
  const found = (spot, dot, before, after) => ({spot: spot.map(round), dot, steep: Boolean(before && after) && Math.abs(after[1] - before[1]) > Math.abs(after[0] - before[0]) * 1.2});
  if (fn) {
    const at = x => { let y; try { y = fn(x); } catch { y = NaN; } return Number.isFinite(y) ? [scale.x(x), scale.y(y)] : null; };
    const tryAt = x => { const spot = at(x); return spot && spot[1] >= scale.y(y1) - 1e-6 && spot[1] <= scale.y(y0) + 1e-6 ? spot : null; };
    const near = (x1 - x0) * .03;
    if (Number.isFinite(item.at)) { const spot = tryAt(item.at); if (spot) return found(spot, true, at(item.at - near), at(item.at + near)); }
    // The last place on the right where the curve is still on the sheet.
    for (let i = 0; i <= 40; i++) { const x = x1 - (x1 - x0) * (.06 + i * .02), spot = tryAt(x); if (spot) return found(spot, false, at(x - near), at(x + near)); }
    return null;
  }
  const points = seriesPoints(item.p ?? [], axes);
  if (!points.length) return null;
  let best = points.length - 1;
  if (Number.isFinite(item.at)) {
    best = 0;
    for (let at = 0; at < item.p.length; at += 2) if (Math.abs(item.p[at] - item.at) < Math.abs(item.p[best * 2] - item.at)) best = at / 2;
  }
  return found(points[best], Number.isFinite(item.at), points[best - 1] ?? points[best], points[best + 1] ?? points[best]);
}
/**
 * The axes drawn: two lines with arrow heads, each crossing the other at 0
 * where 0 is in range (otherwise along the bottom and the left), round ticks
 * with their numbers, and the axes' names at the far ends.
 */
// Where the two axes lie on the sheet: through 0 where 0 is in range, otherwise along the bottom and the left.
function axesBase(axes) {
  const scale = axesScale(axes), [left, top, , height] = axes.p, [x0, x1] = axes.x, [y0, y1] = axes.y;
  return {baseY: round(y0 <= 0 && y1 >= 0 ? scale.y(0) : top + height), baseX: round(x0 <= 0 && x1 >= 0 ? scale.x(0) : left)};
}
/**
 * A point on a graph, [x, y] in the axes' numbers (an intersection, a peak, this year):
 * where it lands, and with `guides` the dashed lines from it to each axis.
 */
export function dotLayout(p, axes) {
  const scale = axesScale(axes), [left, top, width, height] = axes.p, {baseX, baseY} = axesBase(axes);
  const x = round(Math.min(left + width, Math.max(left, scale.x(p[0])))), y = round(Math.min(top + height, Math.max(top, scale.y(p[1]))));
  return {spot: [x, y], guides: `M${x} ${y} L${x} ${baseY} M${x} ${y} L${baseX} ${y}`};
}
export function axesLayout(axes) {
  const scale = axesScale(axes), [left, top, width, height] = axes.p, [x0, x1] = axes.x, [y0, y1] = axes.y;
  const {baseY, baseX} = axesBase(axes);
  const right = round(left + width + 3), up = round(top - 3);
  const lines = [
    `M${round(left)} ${baseY} L${right} ${baseY} M${round(right - 2.2)} ${round(baseY - 1.3)} L${right} ${baseY} L${round(right - 2.2)} ${round(baseY + 1.3)}`,
    `M${baseX} ${round(top + height)} L${baseX} ${up} M${round(baseX - 1.3)} ${round(up + 2.2)} L${baseX} ${up} L${round(baseX + 1.3)} ${round(up + 2.2)}`,
  ];
  const ticks = [], grid = [];
  for (const value of niceTicks(x0, x1, 5)) {
    const x = round(scale.x(value));
    if (value === 0 && baseX === x && x0 < 0) continue;
    ticks.push({x, y: round(baseY + 4.4), label: tickLabel(value), anchor: 'middle'});
    grid.push(`M${x} ${round(baseY - .9)} L${x} ${round(baseY + .9)}`);
  }
  for (const value of niceTicks(y0, y1, 4)) {
    const y = round(scale.y(value));
    if (value === 0 && Math.abs(y - baseY) < .01) continue;
    ticks.push({x: round(baseX - 1.8), y: round(y + 1.2), label: tickLabel(value), anchor: 'end'});
    grid.push(`M${round(baseX - .9)} ${y} L${round(baseX + .9)} ${y}`);
  }
  const names = [];
  if (axes.xl) names.push({x: right, y: round(baseY - 2), label: axes.xl, anchor: 'end'});
  if (axes.yl) names.push({x: round(baseX + 2), y: round(up + 1.4), label: axes.yl, anchor: 'start'});
  return {lines: lines.join(' '), ticks: grid.join(' '), labels: ticks, names};
}

// ---------- plain curves ----------
/**
 * A smooth curve through points [x1, y1, x2, y2, …] (centripetal Catmull-Rom as
 * cubic Béziers): it passes through every point and does not loop or overshoot
 * where the points are unevenly spaced.
 */
export function smoothPath(p) {
  const points = [];
  for (let at = 0; at + 1 < p.length; at += 2) points.push([p[at], p[at + 1]]);
  if (points.length < 2) return '';
  let d = `M${round(points[0][0])} ${round(points[0][1])}`;
  const gap = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]) ** .5;
  for (let i = 0; i < points.length - 1; i++) {
    const p1 = points[i], p2 = points[i + 1];
    const p0 = points[i - 1] ?? [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]], p3 = points[i + 2] ?? [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]];
    const d1 = gap(p0, p1), d2 = gap(p1, p2), d3 = gap(p2, p3);
    const control = (a, b, c, da, db) => da < 1e-6 ? b : [0, 1].map(axis => (da * da * c[axis] - db * db * a[axis] + (2 * da * da + 3 * da * db + db * db) * b[axis]) / (3 * da * (da + db)));
    const c1 = control(p0, p1, p2, d1, d2), c2 = control(p3, p2, p1, d3, d2);
    d += ` C${round(c1[0])} ${round(c1[1])} ${round(c2[0])} ${round(c2[1])} ${round(p2[0])} ${round(p2[1])}`;
  }
  return d;
}
// Angles are in degrees the way they are on paper: 0 points right, 90 points up.
const onCircle = (cx, cy, r, degrees) => [cx + r * Math.cos(degrees * Math.PI / 180), cy - r * Math.sin(degrees * Math.PI / 180)];
/** Part of a circle, [cx, cy, r, from, to], drawn anticlockwise from `from` to `to` (0 is right, 90 is up). */
export function arcPath([cx, cy, r, from, to], wedge = false) {
  let span = to - from;
  if (span < 0) span += 360 * Math.ceil(-span / 360);
  if (span >= 360) span = 359.99;
  const start = onCircle(cx, cy, r, from), end = onCircle(cx, cy, r, from + span), large = span > 180 ? 1 : 0;
  const arc = `M${round(start[0])} ${round(start[1])} A${round(r)} ${round(r)} 0 ${large} 0 ${round(end[0])} ${round(end[1])}`;
  return wedge ? `M${round(cx)} ${round(cy)} L${arc.slice(1)} Z` : arc;
}
/** Where words about an arc or a wedge go: at the middle of its sweep, just outside (an arc) or inside (a wedge). */
export function arcAnchor([cx, cy, r, from, to], wedge = false) {
  let span = to - from;
  if (span < 0) span += 360 * Math.ceil(-span / 360);
  return onCircle(cx, cy, wedge ? r * .58 : r + 4, from + Math.min(span, 360) / 2).map(round);
}
