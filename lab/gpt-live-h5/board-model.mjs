// A 3D model on the call board: a small scene the lesson's illustrator writes
// as data (never code), shown step by step as V's voice reaches each step.
// HeyClicky taught us that one brain should write the words and the picture,
// with parts placed by number and changed a beat at a time; here the parts and
// the beats are a bounded JSON spec, so a quick model can write it, every
// number is clamped, and nothing the model writes is ever run.
// Pure data: shared by the service (validation) and the page (board.jsx, and
// the Three.js renderer in board-three.mjs). No DOM, no network.

/**
 * The kinds of part, and what sizes each reads. Every part is placed by `at`, its
 * pivot, and turned about that pivot by `rot` (degrees, x/y/z): a box, cylinder,
 * cone, fin, grid fin, leg or arrow stands on its pivot and grows up (+y); a sphere
 * or ring is centred on it; a flame hangs down from it (an exhaust under a nozzle).
 */
export const MODEL_KINDS = Object.freeze({
  group: [], box: ['size'], cyl: ['r', 'len'], cone: ['r', 'len'], sphere: ['r'], ring: ['r'],
  fin: ['size'], grid: ['size'], leg: ['len'], flame: ['r', 'len'], arrow: ['len'], path: ['p'], floor: ['size'], label: [],
});
// Named looks a part may have (or "#rrggbb"). `glow` gives off light; `glass` is see-through.
export const MODEL_MATS = Object.freeze(['white', 'black', 'grey', 'steel', 'gold', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'brown', 'glass', 'glow', 'water', 'ground', 'concrete', 'earth']);
// What is behind the model: daylight, a sunset, night, or black space with stars.
// (`none`: no sky at all, the model standing on the page itself; what a model has unless it names one.)
export const MODEL_SKIES = Object.freeze(['none', 'day', 'dusk', 'night', 'space']);
export const MODEL_LIMITS = Object.freeze({parts: 40, steps: 24, points: 24, list: 16, moves: 10, copies: 12});
// The view before any step: a little to the side and a little above, the whole model in frame.
export const DEFAULT_VIEW = Object.freeze({look: '', turn: 30, tilt: 15, zoom: 1});

const text = (value, limit) => typeof value === 'string' || typeof value === 'number'
  ? Array.from(String(value).replace(/\s+/gu, ' ').trim()).slice(0, limit).join('') : '';
const ident = value => {
  const id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return /^[A-Za-z0-9_-]{1,24}$/u.test(id) ? id : '';
};
const round = value => Math.round(value * 1000) / 1000;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const number = (value, low, high) => { const n = Number(value); return value !== null && value !== '' && value !== undefined && Number.isFinite(n) ? round(clamp(n, low, high)) : null; };
// Three numbers (a place or a turn), each kept within ±limit; null when it is not three numbers.
const triple = (value, limit) => Array.isArray(value) && value.length >= 3 && value.slice(0, 3).every(part => Number.isFinite(Number(part)) && part !== null && part !== '')
  ? value.slice(0, 3).map(part => round(clamp(Number(part), -limit, limit))) : null;
const SPACE = 500, TURN = 720;
const mat = value => typeof value === 'string' && (MODEL_MATS.includes(value) || /^#[0-9a-fA-F]{6}$/u.test(value)) ? value.toLowerCase() : '';
const set = (target, key, value) => { if (value !== null && value !== '' && value !== undefined && value !== false) target[key] = value; return target; };

function part(raw, known) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(MODEL_KINDS, raw.k)) return null;
  const id = ident(raw.id);
  if (!id || known.has(id)) return null;
  const out = {id, k: raw.k};
  set(out, 'at', triple(raw.at, SPACE));
  set(out, 'rot', triple(raw.rot, TURN));
  // `of`: the part it is fixed to (written before it), so it moves and turns with that part.
  const parent = ident(raw.of);
  if (parent && known.has(parent)) out.of = parent;
  const k = raw.k;
  if (k === 'box' || k === 'fin' || k === 'grid' || k === 'floor') {
    const size = Array.isArray(raw.size) ? raw.size.slice(0, 3).map(value => number(value, .01, SPACE)) : [];
    if (size.length < 2 || size.slice(0, 2).some(value => value === null)) return null;
    out.size = size.length === 3 && size[2] !== null ? size : size.slice(0, 2);
    if (k === 'box' && out.size.length < 3) out.size.push(out.size[0]);
  }
  if (k === 'cyl' || k === 'cone' || k === 'sphere' || k === 'ring' || k === 'flame') {
    const r = number(raw.r, .005, SPACE);
    if (r === null) return null;
    out.r = r;
  }
  // A cylinder may narrow or widen towards its top (`r2`); a ring may say how thick it is (`tube`).
  if (k === 'cyl') set(out, 'r2', number(raw.r2, 0, SPACE));
  if (k === 'ring') set(out, 'tube', number(raw.tube, .002, SPACE));
  if (k === 'cyl' || k === 'cone' || k === 'leg' || k === 'flame' || k === 'arrow') {
    const len = number(raw.len, .01, SPACE);
    if (len === null) return null;
    out.len = len;
  }
  if (k === 'path') {
    const values = Array.isArray(raw.p) ? raw.p.slice(0, MODEL_LIMITS.points * 3).map(Number) : [];
    if (values.length < 6 || values.some(value => !Number.isFinite(value))) return null;
    out.p = values.slice(0, values.length - values.length % 3).map(value => round(clamp(value, -SPACE, SPACE)));
  }
  set(out, 'mat', mat(raw.mat));
  // The name shown beside it when a step brings it in or lights it up.
  set(out, 'h', text(raw.h ?? raw.label, 14));
  if (k === 'label' && !out.h) return null;
  // `n`: the part repeated n times, evenly round the upright axis of what it is fixed to (four legs, nine engines).
  const copies = Math.floor(Number(raw.n));
  if (Number.isFinite(copies) && copies >= 2) out.n = Math.min(MODEL_LIMITS.copies, copies);
  if (raw.hide === true) out.hide = true;
  return out;
}

function view(raw, known) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  const look = ident(raw.look);
  if (look && known.has(look)) out.look = look;
  else { const point = triple(raw.look, SPACE); if (point) out.look = point; }
  set(out, 'turn', number(raw.turn, -360, 360));
  set(out, 'tilt', number(raw.tilt, -85, 85));
  set(out, 'zoom', number(raw.zoom, .2, 6));
  return Object.keys(out).length ? out : null;
}

function step(raw, index, known, paths) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ids = value => [...new Set((Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).map(ident).filter(id => known.has(id)))].slice(0, MODEL_LIMITS.list);
  const out = {id: ident(raw.id) || `s${index + 1}`};
  set(out, 'h', text(raw.h ?? raw.label, 16));
  for (const key of ['show', 'hide', 'lit']) { const list = ids(raw[key]); if (list.length) out[key] = list; }
  const moves = (Array.isArray(raw.move) ? raw.move : raw.move && typeof raw.move === 'object' ? [raw.move] : []).slice(0, MODEL_LIMITS.moves).map(move => {
    const id = ident(move?.id);
    if (!id || !known.has(id)) return null;
    const one = {id};
    set(one, 'at', triple(move.at, SPACE));
    set(one, 'rot', triple(move.rot, TURN));
    const along = ident(move.along);
    if (along && paths.has(along) && along !== id) one.along = along;
    return one.at || one.rot || one.along ? one : null;
  }).filter(Boolean);
  if (moves.length) out.move = moves;
  set(out, 'view', view(raw.view, known));
  set(out, 'spin', number(raw.spin, -90, 90));
  set(out, 'dur', number(raw.dur, .2, 8));
  if (MODEL_SKIES.includes(raw.bg)) out.bg = raw.bg;
  if (typeof raw.q === 'string') set(out, 'q', text(raw.q, 40));
  return out.h || out.show || out.hide || out.lit || out.move || out.view ? out : null;
}

// Two steps as one: it starts where the first is anchored and ends as the second leaves things.
function fold(first, second) {
  const out = {...first, ...second, id: first.id};
  if (first.q) out.q = first.q; else delete out.q;
  if (first.h || second.h) out.h = first.h ?? second.h;
  const list = (key, undo) => [...new Set([...(first[key] ?? []).filter(id => !(second[undo] ?? []).includes(id)), ...(second[key] ?? [])])].slice(0, MODEL_LIMITS.list);
  for (const [key, undo] of [['show', 'hide'], ['hide', 'show'], ['lit', 'lit']]) { const ids = key === 'lit' ? list('lit', '') : list(key, undo); if (ids.length) out[key] = ids; else delete out[key]; }
  const moves = new Map();
  for (const move of [...(first.move ?? []), ...(second.move ?? [])]) moves.set(move.id, {...moves.get(move.id), ...move});
  if (moves.size) out.move = [...moves.values()].slice(0, MODEL_LIMITS.moves);
  if (first.view || second.view) out.view = {...first.view, ...second.view};
  return out;
}

/** A model block's body as written by a model: {parts, items, bg?}, or null when there is nothing to show. */
export function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const known = new Set(), paths = new Set(), parts = [];
  for (const item of Array.isArray(raw.parts) ? raw.parts.slice(0, MODEL_LIMITS.parts) : []) {
    const made = part(item, known);
    if (!made) continue;
    parts.push(made); known.add(made.id);
    if (made.k === 'path') paths.add(made.id);
  }
  if (!parts.some(item => item.k !== 'group' && item.k !== 'label' && item.k !== 'path')) return null;
  const seen = new Set();
  // (More steps than fit are folded into their neighbours from the start, so the end of the lesson is never lost.)
  const written = (Array.isArray(raw.items ?? raw.steps) ? (raw.items ?? raw.steps) : []).slice(0, MODEL_LIMITS.steps * 3).map((item, index) => step(item, index, known, paths)).filter(Boolean);
  for (let at = 0; written.length > MODEL_LIMITS.steps; at = at + 1 < written.length - 1 ? at + 1 : 0) written.splice(at, 2, fold(written[at], written[at + 1]));
  const items = written.map((item, index) => { const id = seen.has(item.id) ? `s${index + 1}` : item.id; seen.add(id); return id === item.id ? item : {...item, id}; });
  const out = {parts, items};
  if (MODEL_SKIES.includes(raw.bg)) out.bg = raw.bg;
  return out;
}

// ---------- following the voice ----------

/**
 * Which step the model is on: the last of its steps V's voice has reached
 * (`ahead`: the board's ids still to come, "block/step"). -1 before the first.
 */
export function modelStep(block, ahead = new Set()) {
  let at = -1;
  (block?.items ?? []).forEach((item, index) => { if (!ahead.has(`${block.id}/${item.id}`)) at = index; });
  return at;
}

/** A point along a path's points (a smooth line through them) at `t`, 0 to 1, and which way it heads there. */
export function pathPoint(points, t) {
  const list = [];
  for (let index = 0; index + 2 < points.length; index += 3) list.push(points.slice(index, index + 3));
  if (list.length < 2) return {at: list[0] ?? [0, 0, 0], heading: [0, 1, 0]};
  const segments = list.length - 1, place = clamp(t, 0, 1) * segments, index = Math.min(segments - 1, Math.floor(place)), u = place - index;
  const p0 = list[Math.max(0, index - 1)], p1 = list[index], p2 = list[index + 1], p3 = list[Math.min(list.length - 1, index + 2)];
  // Catmull-Rom through the points (the renderer draws the line the same way).
  const at = [0, 1, 2].map(axis => .5 * (2 * p1[axis] + (-p0[axis] + p2[axis]) * u + (2 * p0[axis] - 5 * p1[axis] + 4 * p2[axis] - p3[axis]) * u * u + (-p0[axis] + 3 * p1[axis] - 3 * p2[axis] + p3[axis]) * u * u * u));
  const tangent = [0, 1, 2].map(axis => .5 * ((-p0[axis] + p2[axis]) + 2 * (2 * p0[axis] - 5 * p1[axis] + 4 * p2[axis] - p3[axis]) * u + 3 * (-p0[axis] + 3 * p1[axis] - 3 * p2[axis] + p3[axis]) * u * u));
  const size = Math.hypot(...tangent);
  return {at: at.map(round), heading: size > 1e-9 ? tangent.map(value => value / size) : [0, 1, 0]};
}

/**
 * The model as it stands once steps 0..`upto` have happened: every part's place,
 * turn and whether it is shown; the view, spin and sky; and what the current
 * step brought in, moved or lit (the renderer names those and makes them glow).
 * A part moved `along` a path ends at the path's end (in the path's own frame: the renderer
 * places it there), heading along it unless the move also turns it.
 */
export function modelState(model, upto) {
  const parts = new Map();
  // (`path`: the last path it went along, whose end is where it now stands; `heading`: it points along that path's end.
  // `along`: it is going along it in this step.)
  for (const item of model.parts) parts.set(item.id, {at: item.at ?? [0, 0, 0], rot: item.rot ?? [0, 0, 0], shown: item.hide !== true, path: null, along: false, heading: false});
  let viewNow = {...DEFAULT_VIEW}, spin = 0, bg = model.bg ?? 'none', dur = 1.6;
  const last = Math.min(upto, model.items.length - 1);
  let fresh = new Set(), lit = new Set();
  for (let index = 0; index <= last; index++) {
    const item = model.items[index], current = index === last;
    for (const id of item.show ?? []) parts.get(id).shown = true;
    for (const id of item.hide ?? []) parts.get(id).shown = false;
    for (const move of item.move ?? []) {
      const state = parts.get(move.id);
      if (move.along) {
        const path = model.parts.find(entry => entry.id === move.along);
        parts.set(move.id, {...state, at: pathPoint(path.p, 1).at, path: move.along, along: current, heading: !move.rot, ...(move.rot ? {rot: move.rot} : {})});
      } else parts.set(move.id, {...state, ...(move.at ? {at: move.at, path: null} : {}), ...(move.rot ? {rot: move.rot, heading: false} : {}), along: false});
    }
    if (item.view) viewNow = {...viewNow, ...item.view};
    if (item.spin !== undefined) spin = item.spin;
    if (item.bg) bg = item.bg;
    if (current) {
      dur = item.dur ?? 1.6;
      fresh = new Set([...(item.show ?? []), ...(item.move ?? []).map(move => move.id)]);
      lit = new Set(item.lit ?? []);
    }
  }
  return {parts, view: viewNow, spin, bg, dur, fresh, lit, step: last};
}

/** The parts each part is fixed to, nearest first (for "is it shown": a part is seen only if all of them are). */
export function lineage(model, id) {
  const byId = new Map(model.parts.map(item => [item.id, item])), chain = [];
  let at = byId.get(id)?.of;
  while (at && byId.has(at) && !chain.includes(at)) { chain.push(at); at = byId.get(at).of; }
  return chain;
}
