// The call "board": a picture V keeps beside the conversation. A scene is a
// small list of typed blocks with stable ids, changed by one-line operations.
// Shared by the service (which validates what the director model wrote) and
// the page (which applies and renders it). Pure data: no DOM, no network.

import {compileFormula, fitRange, sampleFormula} from './board-plot.mjs';
import {markupTargets, normalizeMarkup} from './board-markup.mjs';
import {normalizeModel} from './board-model.mjs';

export const BOARD_LIMITS = Object.freeze({blocks: 8, items: 10, columns: 4, sides: 8, rows: 8, nodes: 10, edges: 16});
// How many blocks a page of the canvas holds. A page taller than its panel is drawn smaller to fit, down to a
// limit, then scrolls, and follows V's voice down it (board.jsx). Four was too few for a lesson: Tianyi (12-10)
// asked for richer lessons, more than six blocks to a page if need be.
export const PAGE_BLOCKS = BOARD_LIMITS.blocks;
export const BOARD_BLOCK_TYPES = Object.freeze(['note', 'sticky', 'photo', 'list', 'steps', 'compare', 'stats', 'bars', 'table', 'flow',
  // The diagram kit: shapes an explanation is built from (see BLOCKS below).
  'tiles', 'formula', 'timeline', 'versus', 'overlap', 'stack', 'scale', 'draw',
  // A thing V made in this call (board-assets.mjs): a picture or a video, by its id on the call's shelf.
  'work',
  // Places found in the call (board-places.mjs): a card for each, facts from the lookup; and a map of them (or of
  // any places found), either one on a page alone or the two together.
  'places', 'map',

  // A pitch with names placed on it (VOICE_BOARD_CANVAS): a line-up by position.
  'stage',
  // A 3D model shown a step at a time as V's voice reaches each step (board-model.mjs).
  'model']);
// What a drawing is made of, and how many numbers each takes (0: a run of points, `poly` closed and
// `curve` open and smooth, three to eight of them). `axes` and `plot` are a graph: a plot is a formula
// or a few data points in the numbers of the axes before it (board-plot.mjs), not of the sheet.
// `dot`: a point; after axes, [x, y] in the axes' numbers (where two curves cross, a peak), with
// `dash` its dashed guides to the two axes.
export const BOARD_SHAPES = Object.freeze({line: 4, arrow: 4, rect: 4, circle: 3, wave: 4, text: 2, poly: 0, curve: 0, arc: 5, sector: 5, ellipse: 4, axes: 4, plot: 0, dot: 2});
// Shapes drawn as a line that may be dashed (an orbit, a path not taken, a ray one cannot see).
const DASHABLE = new Set(['line', 'arrow', 'rect', 'circle', 'wave', 'poly', 'curve', 'arc', 'ellipse', 'dot']);
// Where a graph sits when the writer did not say: most of the sheet, with room for the numbers.
const GRAPH_BOX = Object.freeze([12, 4, 82, 48]);
// How much of the page's width a block asks for; neighbours that ask stand side by side.
export const BOARD_WIDTHS = Object.freeze(['half', 'third']);
// Paper colours a block may sit on, and the marks V's pen may leave on an item.
export const BOARD_TONES = Object.freeze(['butter', 'peach', 'sky', 'lilac', 'blush']);
export const BOARD_MARKS = Object.freeze(['ring', 'underline', 'check', 'cross', 'star']);

// `pending` is the title of a new picture the director has announced but not
// yet drawn; the picture on screen stays until its first block arrives.
// `lesson`: the picture was written together with what V says (board-lesson.mjs); its pieces appear as they are spoken.
// `late`: a lesson-style picture drawn for words V had already begun to say
// (an illustration of V's own answer); what has been said is shown at once.
// `from`: the earlier page (its zone id) this page goes further into.
export const emptyScene = () => ({rev: 0, serial: 0, title: '', blocks: [], focus: '', pending: null, lesson: false, late: false});

const text = (value, limit) => typeof value === 'string' || typeof value === 'number'
  ? Array.from(String(value).replace(/\s+/gu, ' ').trim()).slice(0, limit).join('') : '';
const ident = (value, fallback) => {
  const id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return /^[A-Za-z0-9_-]{1,24}$/u.test(id) ? id : fallback;
};
const list = (value, limit) => Array.isArray(value) ? value.slice(0, limit) : [];
const optional = (target, key, value) => { if (value) target[key] = value; return target; };
// `q`: a few of V's own words marking where V talks about this item, so the
// page can move the focus mark with the audio (see spokenFocus).
const quoted = (target, source) => optional(target, 'q', text(source.q, 40));
// One emoji (or two joined ones) in front of an item; anything longer is not an icon.
const icon = value => { const glyphs = typeof value === 'string' ? Array.from(value.trim()) : []; return glyphs.length && glyphs.length <= 4 && !/[\p{L}\p{N}]/u.test(value) ? glyphs.join('') : ''; };
// `img`: the name of a thing whose picture goes on the item (found by the service, like a photo block).
const dressed = (target, source) => optional(optional(optional(quoted(target, source), 'mark', BOARD_MARKS.includes(source.mark) ? source.mark : ''), 'icon', icon(source.icon)), 'img', text(source.img, 40));
// Model-written ids may repeat; later duplicates get a positional id instead.
const unique = (items, prefix) => {
  const seen = new Set();
  return items.map((item, index) => {
    const id = seen.has(item.id) ? `${prefix}${index + 1}` : item.id;
    seen.add(id);
    return id === item.id ? item : {...item, id};
  });
};
// A point on the earth, to a tenth of a metre or so; null when it is not one.
// A Google place always has an exact ID. Navigation is restricted to that
// destination, with an optional named origin. Never accept arbitrary links.
const placeDatum = raw => ['gcj02', 'wgs84'].includes(raw.datum) ? raw.datum : '';
const googleId = value => typeof value === 'string' && /^[\w-]{8,255}$/u.test(value);
function providerFields(item) {
  if (!googleId(item.googlePlaceId)) return ['amap', 'google'].includes(item.mapProvider) ? {mapProvider: item.mapProvider} : {};
  const attributions = list(item.attributions, 5).map(a => text(a, 64)).filter(Boolean);
  return {googlePlaceId: item.googlePlaceId, ...(attributions.length ? {attributions} : {})};
}
function googleWay(link, id, mode, from) {
  if (!id || typeof link !== 'string' || !link.startsWith('https://www.google.com/maps/dir/?') || link.length > 2048) return '';
  const params = new URL(link).searchParams;
  if (params.get('api') !== '1' || params.get('destination_place_id') !== id || params.get('travelmode') !== mode) return '';
  if (from === 'here' && (params.has('origin') || params.has('origin_place_id'))) return '';
  if (params.has('origin') && !googleId(params.get('origin_place_id'))) return '';
  return link;
}
const coordinate = value => value && Number.isFinite(value.lat) && Number.isFinite(value.lng) && Math.abs(value.lat) <= 90 && Math.abs(value.lng) <= 180 ? {lat: Math.round(value.lat * 1e6) / 1e6, lng: Math.round(value.lng * 1e6) / 1e6} : null;
const entries = (raw, prefix) => unique(list(raw, BOARD_LIMITS.items).map((item, index) => {
  const entry = typeof item === 'string' ? {h: item} : item && typeof item === 'object' ? item : {};
  const h = text(entry.h ?? entry.label ?? entry.title, 60);
  return h ? dressed(optional({id: ident(entry.id, `${prefix}${index + 1}`), h}, 'd', text(entry.d ?? entry.detail, 160)), entry) : null;
}).filter(Boolean), prefix);

const BLOCKS = {
  note(raw) {
    const value = text(raw.text ?? raw.h, 120);
    return value ? {text: value} : null;
  },
  sticky(raw) { return BLOCKS.note(raw); },
  // A real photograph of a public thing, found by the service from `query`.
  photo(raw) {
    const query = text(raw.query, 60);
    return query ? optional({query}, 'caption', text(raw.caption, 40)) : null;
  },
  list(raw) {
    const items = entries(raw.items, 'i');
    // `look: "gallery"`: the list is the pictures themselves (the caller asked to see some), drawn large.
    return items.length ? optional(optional({items}, 'h', text(raw.h, 40)), 'look', raw.look === 'gallery' && items.filter(item => item.img).length >= 2 ? 'gallery' : '') : null;
  },
  steps(raw) { return BLOCKS.list(raw); },
  compare(raw) {
    const cols = unique(list(raw.cols, BOARD_LIMITS.columns).map((col, index) => {
      if (!col || typeof col !== 'object') return null;
      const h = text(col.h ?? col.label, 30);
      const points = list(col.points, 6).map(point => text(point, 80)).filter(Boolean);
      return h ? dressed(optional({id: ident(col.id, `c${index + 1}`), h, points}, 'tag', text(col.tag, 10)), col) : null;
    }).filter(Boolean), 'c');
    return cols.length >= 2 ? optional({cols}, 'h', text(raw.h, 40)) : null;
  },
  stats(raw) {
    const items = unique(list(raw.items, 6).map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const label = text(item.label ?? item.h, 30), value = text(item.value, 20);
      if (!label || !value) return null;
      return dressed(optional(optional({id: ident(item.id, `n${index + 1}`), label, value}, 'unit', text(item.unit, 10)), 'note', text(item.note, 60)), item);
    }).filter(Boolean), 'n');
    return items.length ? {items} : null;
  },
  bars(raw) {
    const items = unique(list(raw.items, BOARD_LIMITS.items).map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const label = text(item.label ?? item.h, 30), value = Number(item.value);
      return label && Number.isFinite(value) && value >= 0 ? quoted({id: ident(item.id, `b${index + 1}`), label, value}, item) : null;
    }).filter(Boolean), 'b');
    return items.length >= 2 ? optional(optional({items}, 'h', text(raw.h, 40)), 'unit', text(raw.unit, 10)) : null;
  },
  table(raw) {
    // Allow the row label and every side of a comparison. Never silently
    // drop a last option when the illustrator redraws the table.
    if (!Array.isArray(raw.cols) || raw.cols.length > BOARD_LIMITS.sides + 1) return null;
    const cols = raw.cols.map(col => text(col, 24));
    if (cols.length < 2 || cols.some(col => !col)) return null;
    const rows = list(raw.rows, BOARD_LIMITS.rows).filter(Array.isArray)
      .map(row => cols.map((_, index) => text(row[index], 60)));
    return rows.length ? optional({cols, rows}, 'h', text(raw.h, 40)) : null;
  },
  flow(raw) {
    const nodes = unique(list(raw.nodes, BOARD_LIMITS.nodes).map((node, index) => {
      if (!node || typeof node !== 'object') return null;
      const label = text(node.label ?? node.h, 30);
      return label ? dressed(optional({id: ident(node.id, `f${index + 1}`), label}, 'sub', text(node.sub ?? node.d, 50)), node) : null;
    }).filter(Boolean), 'f');
    const known = new Set(nodes.map(node => node.id));
    const edges = list(raw.edges, BOARD_LIMITS.edges).map(edge => {
      const [from, to, label, said] = Array.isArray(edge) ? edge : [edge?.from, edge?.to, edge?.label, edge?.q];
      if (!known.has(from) || !known.has(to) || from === to) return null;
      // An optional fourth entry: the words of V's the arrow itself hangs on.
      const q = text(said, 40);
      return q ? [from, to, text(label, 16), q] : [from, to, text(label, 16)];
    }).filter(Boolean);
    return nodes.length >= 2 ? optional({nodes, edges}, 'h', text(raw.h, 40)) : null;
  },
  // Things one can count, laid out in rows: "16 blocks make a 4 by 4 square".
  // Each group is `n` tiles, `per` to a row, the first `lit` of them filled in.
  tiles(raw) {
    const items = unique(list(raw.items ?? raw.groups, 6).map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const whole = value => { const number = Math.floor(Number(value)); return Number.isFinite(number) && number > 0 ? number : 0; };
      const rows = whole(item.rows), cols = whole(item.cols ?? item.per);
      const n = Math.min(60, whole(item.n) || rows * cols);
      if (!n) return null;
      const per = Math.min(10, cols || Math.ceil(Math.sqrt(n)));
      const group = {id: ident(item.id, `t${index + 1}`), n, per};
      const lit = Math.floor(Number(item.lit));
      if (Number.isFinite(lit) && lit >= 0 && lit < n && item.lit !== undefined && item.lit !== null) group.lit = lit;
      optional(group, 'h', text(item.h ?? item.label, 24));
      return dressed(optional(group, 'tone', BOARD_TONES.includes(item.tone) ? item.tone : ''), item);
    }).filter(Boolean), 't');
    return items.length ? optional({items}, 'h', text(raw.h, 40)) : null;
  },
  // A line read part by part: "x × x = 9", "price = cost + margin". Each part
  // is a few characters, with an optional caption under it.
  formula(raw) {
    const items = unique(list(raw.items ?? raw.parts, 13).map((item, index) => {
      const part = typeof item === 'string' || typeof item === 'number' ? {h: item} : item && typeof item === 'object' ? item : {};
      const h = text(part.h ?? part.text, 14);
      return h ? dressed(optional(optional({id: ident(part.id, `p${index + 1}`), h}, 'd', text(part.d ?? part.sub, 24)), 'tone', BOARD_TONES.includes(part.tone) ? part.tone : ''), part) : null;
    }).filter(Boolean), 'p');
    return items.length >= 2 ? optional({items}, 'h', text(raw.h, 40)) : null;
  },
  // Moments in order, each with when it happens: a history, a day's plan.
  timeline(raw) {
    const items = unique(list(raw.items, BOARD_LIMITS.items).map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const h = text(item.h ?? item.label, 40);
      return h ? dressed(optional(optional({id: ident(item.id, `m${index + 1}`), h}, 'when', text(item.when ?? item.at, 14)), 'd', text(item.d, 80)), item) : null;
    }).filter(Boolean), 'm');
    return items.length >= 2 ? optional({items}, 'h', text(raw.h, 40)) : null;
  },
  // Things compared one aspect at a time; `win` is the side
  // (counted from 0) that comes out ahead on that aspect.
  versus(raw) {
    if (!Array.isArray(raw.sides) || raw.sides.length > BOARD_LIMITS.sides) return null;
    const sides = raw.sides.map(side => {
      const value = typeof side === 'string' ? {h: side} : side && typeof side === 'object' ? side : {};
      const h = text(value.h ?? value.label, 24);
      return h ? optional(optional({h}, 'icon', icon(value.icon)), 'img', text(value.img, 40)) : null;
    }).filter(Boolean);
    // Filtering out a bad header would pair the next header with its price.
    if (sides.length < 2 || sides.length !== raw.sides.length) return null;
    const rows = raw.items ?? raw.rows;
    if (Array.isArray(rows) && rows.some(row => Array.isArray(row?.cells) && row.cells.length > sides.length)) return null;
    const items = unique(list(raw.items ?? raw.rows, BOARD_LIMITS.rows).map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const h = text(item.h ?? item.k, 16), cells = sides.map((_, at) => text(Array.isArray(item.cells) ? item.cells[at] : '', 40));
      if (!h || cells.every(cell => !cell)) return null;
      const row = {id: ident(item.id, `r${index + 1}`), h, cells}, win = Number(item.win);
      if (Number.isInteger(win) && win >= 0 && win < sides.length && item.win !== null && item.win !== '') row.win = win;
      return quoted(optional(row, 'icon', icon(item.icon)), item);
    }).filter(Boolean), 'r');
    return items.length ? optional({sides, items}, 'h', text(raw.h, 40)) : null;
  },
  // Two things and what they share: `a`, `b`, and `both` in the middle.
  overlap(raw) {
    const part = (value, id) => {
      const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {points: value};
      const h = text(source.h ?? source.label, 20), points = list(typeof source.points === 'string' ? [source.points] : source.points, 4).map(point => text(point, 24)).filter(Boolean);
      return h || points.length ? dressed(optional({id, points}, 'h', h), source) : null;
    };
    // (Also read back in its stored form, where the three are `items`.)
    const stored = id => list(raw.items, 3).find(item => item?.id === id);
    const a = part(raw.a ?? stored('a'), 'a'), b = part(raw.b ?? stored('b'), 'b'), both = part(raw.both ?? stored('both'), 'both');
    return a?.h && b?.h && both ? optional({items: [a, both, b]}, 'h', text(raw.h, 40)) : null;
  },
  // Layers resting on one another, written from the top down: the last is the
  // ground the others stand on. `shape: "pyramid"` narrows towards the top.
  stack(raw) {
    const items = unique(list(raw.items ?? raw.layers, 6).map((item, index) => {
      const layer = typeof item === 'string' ? {h: item} : item && typeof item === 'object' ? item : {};
      const h = text(layer.h ?? layer.label, 30);
      return h ? dressed(optional(optional({id: ident(layer.id, `y${index + 1}`), h}, 'd', text(layer.d, 60)), 'tone', BOARD_TONES.includes(layer.tone) ? layer.tone : ''), layer) : null;
    }).filter(Boolean), 'y');
    return items.length >= 2 ? optional(optional({items}, 'h', text(raw.h, 40)), 'shape', raw.shape === 'pyramid' ? 'pyramid' : '') : null;
  },
  // A sketch: plain shapes on a 100 x 60 sheet, each drawn when V gets to it.
  // For what has to be seen to be understood (a triangle with a square on each side, two slits and a screen),
  // and for a graph: axes, then each curve on them (a formula, or a few data points).
  draw(raw) {
    let seenAxes = false;
    const shapes = list(raw.items ?? raw.shapes, 14).map((item, index) => {
      if (!item || typeof item !== 'object' || !Object.hasOwn(BOARD_SHAPES, item.k)) return null;
      if (item.k === 'axes' || item.k === 'plot') seenAxes = true;
      const base = {id: ident(item.id, `d${index + 1}`), k: item.k};
      const dressed = shape => quoted(optional(optional(optional(shape, 'h', text(item.h ?? item.label, 16)), 'tone', BOARD_TONES.includes(item.tone) ? item.tone : ''), 'dash', DASHABLE.has(item.k) && item.dash === true), item);
      if (item.k === 'axes' || item.k === 'plot') return graphPiece(item, base, dressed);
      // A dot on a graph keeps its numbers as written (they are the graph's, settled once its axes are known).
      if (item.k === 'dot' && seenAxes) {
        const numbers = Array.isArray(item.p) ? item.p.slice(0, 2).map(Number) : [];
        return numbers.length === 2 && numbers.every(Number.isFinite) ? dressed({...base, p: numbers.map(value => Number(value.toPrecision(8)))}) : null;
      }
      const numbers = Array.isArray(item.p) ? item.p.map(Number) : [];
      if (!numbers.length || numbers.some(value => !Number.isFinite(value))) return null;
      const need = BOARD_SHAPES[item.k];
      if (need ? numbers.length < need : numbers.length < (item.k === 'curve' ? 4 : 6) || numbers.length % 2) return null;
      // Positions stay near the sheet; a radius no larger than the sheet is tall; angles as written.
      const limit = at => item.k === 'arc' || item.k === 'sector' ? (at > 2 ? null : at === 2 ? 65 : at % 2 ? 65 : 105) : at % 2 || item.k === 'circle' && at === 2 ? 65 : 105;
      const p = numbers.slice(0, need || 16).map((value, at) => { const most = limit(at); return Math.round((most === null ? Math.max(-720, Math.min(720, value)) : Math.max(-5, Math.min(most, value))) * 10) / 10; });
      const shape = dressed({...base, p});
      if (item.k === 'text' && !shape.h) return null;
      return shape;
    }).filter(Boolean);
    const items = unique(graphs(shapes), 'd');
    return items.length ? optional({items}, 'h', text(raw.h, 40)) : null;
  },
  // Something V made in this call, shown large: `asset` is its id on the call's shelf (board-assets.mjs),
  // where the page finds what it is, how far along it is and where it came from. `make` (the
  // illustrator asking for a picture to be drawn) never reaches a page: the service makes the
  // thing and writes its id here instead.
  work(raw) {
    const asset = typeof raw.asset === 'string' && /^a[1-9]\d{0,2}$/u.test(raw.asset) ? raw.asset : '';
    const make = asset ? '' : text(raw.make, 300);
    return asset || make ? optional(optional(optional({}, 'asset', asset), 'make', make), 'caption', text(raw.caption, 20)) : null;
  },
  // Things placed by a number along one line: heights, sizes, prices, years.
  // `dir: "up"` stands the line upright (heights, depths).
  scale(raw) {
    const items = unique(list(raw.items ?? raw.marks, 7).map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const h = text(item.h ?? item.label, 24), at = Number(item.at ?? item.value);
      return h && Number.isFinite(at) ? dressed(optional({id: ident(item.id, `k${index + 1}`), h, at}, 'd', text(item.d, 40)), item) : null;
    }).filter(Boolean), 'k');
    return items.length >= 2 ? optional(optional(optional({items}, 'h', text(raw.h, 40)), 'unit', text(raw.unit, 10)), 'dir', raw.dir === 'up' ? 'up' : '') : null;
  },
  // A pitch: names placed where they stand (`at`: [x, y], 0-1000 across and down the pitch),
  // each appearing when V gets to it; `edges` are arrows between names, as on a flow.
  stage(raw) {
    const chips = unique(list(raw.items, 16).filter(item => item && typeof item === 'object').map((item, index) => {
      const h = text(item.h ?? item.text, 16), at = point(item.at, 2);
      return h && at ? quoted(optional({id: ident(item.id, `c${index + 1}`), k: 'chip', h, at}, 'd', text(item.d ?? item.sub, 20)), item) : null;
    }).filter(Boolean), 'c');
    if (chips.length < 2) return null;
    const ends = new Set(chips.map(item => item.id));
    const edges = list(raw.edges, 6).map(edge => {
      const [from, to, label, said] = Array.isArray(edge) ? edge : [edge?.from, edge?.to, edge?.label, edge?.q];
      if (!ends.has(from) || !ends.has(to) || from === to) return null;
      const q = text(said, 40);
      return q ? [from, to, text(label, 12), q] : [from, to, text(label, 12)];
    }).filter(Boolean);
    return optional({base: 'pitch', items: chips, edges}, 'h', text(raw.h, 40));
  },
  // A 3D model (board-model.mjs): parts placed by number, and steps that show, move and light them
  // and turn the view, each step hanging on V's words like an item. Data only; nothing in it is run.
  model(raw) {
    const body = normalizeModel(raw);
    return body ? optional(body, 'h', text(raw.h, 40)) : null;
  },
  // Places found in a call (board-places.mjs): a card for each. The facts on a card come from the place lookup
  // (places.mjs), never from a model; `d` is the one line of why, `q` where V names it.
  places(raw) {
    const items = unique(list(raw.items, 6).map((item, index) => {
      if (!item || typeof item !== 'object') return null;
      const h = text(item.h ?? item.name, 40), at = coordinate(item);
      if (!h || !at) return null;
      const card = optional({id: ident(item.id, `p${index + 1}`), h, ...at, ...providerFields(item)}, 'd', text(item.d, 40));
      if (Number.isFinite(item.metres) && item.metres >= 0) card.metres = Math.round(item.metres);
      const rating = Number(item.rating?.value);
      if (rating > 0 && rating <= 10) card.rating = optional(optional({value: Math.round(rating * 10) / 10}, 'count', Number.isSafeInteger(item.rating.count) && item.rating.count > 0 ? item.rating.count : 0), 'source', text(item.rating.source, 16));
      optional(card, 'price', text(item.price, 16));
      if (item.hours && typeof item.hours === 'object' && text(item.hours.span, 40)) { card.hours = {span: text(item.hours.span, 40)}; if (typeof item.hours.open === 'boolean') card.hours.open = item.hours.open; }
      optional(card, 'phone', text(item.phone, 24).replace(/[^\d+()\- ]/gu, ''));
      optional(card, 'address', text(item.address, 120));
      if (typeof item.site === 'string' && /^https:\/\/[^\s"'<>]{4,400}$/u.test(item.site)) card.site = item.site;
      return quoted(optional(card, 'img', text(item.img, 40)), item);
    }).filter(Boolean), 'p');
    if (!items.length) return null;
    // `datum`: gcj02 when the places came from Amap (its coordinates and links are in GCJ-02); else WGS84.
    return optional(optional({items}, 'datum', placeDatum(raw)), 'h', text(raw.h, 40));
  },
  // A map of places found in a call: a numbered pin for each spot, and where distances are measured from (`here`:
  // the caller, or a place they named). A spot that is also a card on the page (the same id) is lit, and its way
  // drawn, when V or the caller is on that card; a spot without a card follows V's words itself (`q`).
  // Coordinates only from the lookup, as on the cards.
  map(raw) {
    const spots = unique(list(raw.spots, 8).map((spot, index) => {
      if (!spot || typeof spot !== 'object') return null;
      const h = text(spot.h ?? spot.name, 40), at = coordinate(spot);
      if (!h || !at) return null;
      return quoted({id: ident(spot.id, `s${index + 1}`), h, ...at, ...providerFields(spot)}, spot);
    }).filter(Boolean), 's');
    if (!spots.length) return null;
    const google = raw.datum === 'wgs84';
    if (google && !spots.every(spot => spot.googlePlaceId)) return null;
    if (!google && spots.some(spot => spot.googlePlaceId)) return null;
    const here = coordinate(raw.here);
    const block = optional(optional(optional({spots}, 'datum', placeDatum(raw)), 'h', text(raw.h, 40)), 'here', here ? optional(optional(here, 'from', ['here', 'named'].includes(raw.here.from) ? raw.here.from : ''), 'h', text(raw.here.h, 30)) : null);
    // `route`: the way from `here` to one spot, as V's map tool found it (places-call.mjs showRoute): its mode, how far
    // and how long, its line ([lng, lat] points) and the map tool's navigation link.
    if (google && typeof raw.mapRef === 'string' && /^gmap:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(raw.mapRef)) block.mapRef = raw.mapRef;
    const way = raw.route;
    const destination = google && spots.find(spot => spot.id === way?.spot)?.googlePlaceId;
    const open = google ? googleWay(way?.open, destination, way?.mode, here?.from)
      : typeof way?.open === 'string' && /^https:\/\/uri\.amap\.com\/navigation\?[^\s"'<>]{4,580}$/u.test(way.open) ? way.open : '';
    const alternateOpen = google && googleWay(way?.alternateOpen, destination, 'transit', here?.from);
    const linkOnly = google && !!open && way?.linkOnly === true;
    if (here && way && typeof way === 'object' && spots.some(spot => spot.id === way.spot) && ['walking', 'transit', 'driving', 'bicycling'].includes(way.mode)
      && (linkOnly || (Number.isFinite(way.metres) && Number.isFinite(way.seconds)))) {
      const line = (Array.isArray(way.line) ? way.line : []).slice(0, 400).filter(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90);
      // `also`: how long another way takes (driving beside public transport), told under the map, not drawn.
      const also = (Array.isArray(way.also) ? way.also : []).filter(other => ['walking', 'transit', 'driving', 'bicycling'].includes(other?.mode) && other.mode !== way.mode
        && Number.isFinite(other.metres) && Number.isFinite(other.seconds)).slice(0, 2).map(other => ({mode: other.mode, metres: Math.max(0, Math.round(other.metres)), seconds: Math.max(0, Math.round(other.seconds))}));
      block.route = linkOnly ? {spot: way.spot, mode: way.mode, linkOnly: true, open, line: []}
        : {spot: way.spot, mode: way.mode, metres: Math.max(0, Math.round(way.metres)), seconds: Math.max(0, Math.round(way.seconds)), line: line.length >= 2 ? line : [],
          ...(also.length ? {also} : {}), ...(open ? {open} : {}), ...(alternateOpen ? {alternateOpen} : {})};
    }
    // `map`: Amap's browser key and security code, for a real map of Amap's places (board-places.mjs).
    const hex = value => typeof value === 'string' && /^[0-9a-f]{32}$/u.test(value);
    if (block.datum === 'gcj02' && hex(raw.map?.key) && hex(raw.map?.code)) block.map = {key: raw.map.key, code: raw.map.code};
    return block;
  },
};
// Numbers from 0 to 1000 (a place on a picture or a pitch), or null.
const point = (value, size) => Array.isArray(value) && value.length === size && value.every(number => Number.isFinite(Number(number)))
  ? value.map(number => Math.round(Math.max(0, Math.min(1000, Number(number))))) : null;
/**
 * A place on a picture (VOICE_BOARD_CANVAS): `box` [x1, y1, x2, y2], 0-1000 of the picture, that the
 * page's pointer goes to and rings (`kind: "point"`: only goes to) while V says `q`; `h` names it.
 * Written by a model that has seen the picture (board-eye.mjs), never guessed.
 */
function pin(raw) {
  const box = point(raw?.box, 4), q = text(raw?.q, 40);
  if (!box || !q) return null;
  const [x1, y1, x2, y2] = box;
  return optional({box: [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)], kind: raw.kind === 'point' ? 'point' : 'ring', q}, 'h', text(raw.h ?? raw.label, 12));
}

/**
 * Where each mark of a scale sits along its line, from 0 to 100. Values that
 * span more than two orders of magnitude are spaced by their logarithm, so a
 * drone at 120 m and an airliner at 10 000 m both stay readable.
 */
export function scalePositions(items) {
  const values = items.map(item => item.at), low = Math.min(...values), high = Math.max(...values);
  if (high === low) return items.map(() => 50);
  const log = low > 0 && high / low > 100, place = value => log ? Math.log(value) : value;
  return values.map(value => Math.round((place(value) - place(low)) / (place(high) - place(low)) * 1000) / 10);
}

/**
 * How the pictures of a gallery are set in rows: each picture keeps its own
 * shape (width / height), the pictures of a row stand at one height and fill
 * the width (a row that would be taller than `height` stops there and leaves
 * part of the width free), and the order is kept. The rows and their names
 * (`label` tall each) share `budget`, the height the page has for them.
 * Of every way to break the sequence into rows, the one where the pictures
 * are largest is taken (by the product of their heights, so that no picture is
 * made tiny to make another huge); width left empty counts against it, and a
 * row lower than `floor` far more. When the budget is short every row is made
 * lower alike, though not below `floor` (the page then scrolls or is drawn
 * smaller). Returns the rows as lists of indices and the row height to stop at.
 */
export function galleryLayout(ratios, width, {height = 260, floor = 90, gap = 12, budget = Infinity, label = 0} = {}) {
  const count = ratios.length;
  if (!count) return {rows: [], height};
  if (!(width > 0) || count > 12) return {rows: Array.from({length: Math.ceil(count / 2)}, (_, row) => [row * 2, row * 2 + 1].filter(index => index < count)), height};
  let best = null;
  // Bit i of `breaks` set: a new row starts after picture i.
  for (let breaks = 0; breaks < 1 << (count - 1); breaks++) {
    const rows = [[0]];
    for (let index = 1; index < count; index++) (breaks >> (index - 1) & 1 ? rows.push([index]) : rows.at(-1).push(index));
    const shapes = rows.map(row => row.reduce((sum, index) => sum + ratios[index], 0));
    const fills = rows.map((row, at) => (width - gap * (row.length - 1)) / shapes[at]);
    const room = budget - label * rows.length, tall = top => fills.reduce((sum, fill) => sum + Math.min(top, fill), 0);
    // The highest row height that keeps all rows within the room.
    let top = Math.min(height, Math.max(...fills));
    if (tall(top) > room) {
      let low = 0;
      for (let step = 0; step < 30; step++) { const mid = (low + top) / 2; if (tall(mid) > room) top = mid; else low = mid; }
      top = Math.max(floor, low);
    }
    // Keep a pair side by side while both prints have room. Caption changes
    // should not flip between one row and two when neither print is small.
    if (count === 2 && !breaks && top <= room && top >= floor && ratios.every(r => r * top >= floor))
      return {rows, height: Math.round(top)};
    let score = -Math.max(0, tall(top) - room) / 20;
    rows.forEach((row, at) => {
      const tallness = Math.min(top, fills[at]), used = tallness * shapes[at] + gap * (row.length - 1);
      score += row.length * Math.log(tallness) - Math.max(0, 1 - used / width) * 2;
      // A row so full that its pictures come out lower than `floor` is as bad as a page that does not fit.
      if (tallness < floor) score -= row.length * Math.log(floor / tallness) * 4;
    });
    if (!best || score > best.score + 1e-6) best = {score, rows, height: Math.round(top)};
  }
  return {rows: best.rows, height: best.height};
}

/** Validate one operation written by the director model. Unknown or empty
 * operations return null; everything kept is bounded plain text. */
// ---------- graphs in a sketch (board-plot.mjs) ----------
const pair = value => Array.isArray(value) && value.length >= 2 && value.slice(0, 2).every(part => Number.isFinite(Number(part))) && Number(value[0]) < Number(value[1])
  ? [Number(value[0]), Number(value[1])].map(part => Number(part.toPrecision(8))) : null;
// One piece of a graph as written: axes (where, which ranges, the names of the two axes) or a plot.
function graphPiece(item, base, dressed) {
  if (item.k === 'axes') {
    const numbers = Array.isArray(item.p) ? item.p.slice(0, 4).map(Number) : [];
    const p = numbers.length === 4 && numbers.every(Number.isFinite) && numbers[2] >= 20 && numbers[3] >= 16
      ? numbers.map((value, at) => Math.round(Math.max(0, Math.min(at % 2 ? 60 : 100, value)) * 10) / 10) : [...GRAPH_BOX];
    const axes = optional(optional(optional(optional({...base, p}, 'x', pair(item.x)), 'y', pair(item.y)), 'xl', text(item.xl, 8)), 'yl', text(item.yl, 8));
    return quoted(axes, item);
  }
  const formula = text(item.f, 80), fn = formula ? compileFormula(formula) : null;
  let plot;
  if (fn) plot = {...base, f: formula};
  else {
    const numbers = Array.isArray(item.p) ? item.p.slice(0, 24).map(Number) : [];
    if (numbers.length < 4 || numbers.length % 2 || numbers.some(value => !Number.isFinite(value))) return null;
    plot = {...base, p: numbers.map(value => Number(value.toPrecision(8)))};
  }
  if (Number.isFinite(Number(item.at)) && item.at !== null && item.at !== '') plot.at = Number(item.at);
  // Ranges written on a plot itself are for axes drawn for it (when the writer drew none).
  return Object.defineProperty(dressed(plot), 'ranges', {value: {x: pair(item.x), y: pair(item.y)}, enumerable: false});
}
// Each plot belongs to the axes before it; a plot with none gets axes of its own, shown with it.
// Ranges the writer left out are fitted to what is plotted, once, so the page draws exactly these.
function graphs(shapes) {
  const out = [];
  let axes = null;
  for (const shape of shapes) {
    if (shape.k === 'axes') { axes = {...shape}; out.push(axes); continue; }
    if (shape.k !== 'plot') { out.push(shape); continue; }
    if (!axes) {
      axes = optional(optional({id: `ax${out.length + 1}`, k: 'axes', p: [...GRAPH_BOX]}, 'x', shape.ranges?.x), 'y', shape.ranges?.y);
      quoted(axes, shape);
      out.push(axes);
    }
    out.push({...shape, ax: axes.id});
  }
  // Fill in each axes' ranges from its plots; a formula that shows nothing in them is dropped.
  return out.filter(shape => {
    if (shape.k !== 'axes') return true;
    const plots = out.filter(other => other.ax === shape.id);
    if (!shape.x) {
      const xs = plots.flatMap(plot => plot.p ? plot.p.filter((_, at) => at % 2 === 0) : []);
      shape.x = xs.length ? fitRange(xs) : [-5, 5];
    }
    if (!shape.y) {
      const ys = plots.flatMap(plot => plot.p ? plot.p.filter((_, at) => at % 2) : sampleFormula(compileFormula(plot.f), shape.x).map(([, y]) => y));
      shape.y = fitRange(ys);
    }
    return true;
  }).filter(shape => shape.k !== 'plot' || shape.p || sampleFormula(compileFormula(shape.f), out.find(other => other.id === shape.ax).x)
    .some(([, y]) => { const range = out.find(other => other.id === shape.ax).y; return Number.isFinite(y) && y >= range[0] && y <= range[1]; }))
    .map(shape => { if (shape.k !== 'plot') return shape; const {ax, ...plot} = shape; return plot; });
}

export function normalizeOp(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  switch (raw.op) {
    case 'none': case 'clear': return {op: raw.op};
    // The page's title written again (it was written before V spoke, in another language than V then spoke).
    case 'title': { const title = text(raw.title, 40); return title ? {op: 'title', title} : null; }
    case 'scene': { const from = typeof raw.from === 'string' && /^z\d{1,6}$/u.test(raw.from) ? {from: raw.from} : {}; return raw.lesson === true ? {op: 'scene', title: text(raw.title, 40), lesson: true, ...(raw.late === true ? {late: true} : {}), ...from} : {op: 'scene', title: text(raw.title, 40), ...from}; }
    case 'del': { const id = ident(raw.id, ''); return id ? {op: 'del', id} : null; }
    // Back to an earlier page of the canvas (its id is "z" and its number).
    case 'zone': return typeof raw.id === 'string' && /^z\d{1,6}$/u.test(raw.id) ? {op: 'zone', id: raw.id} : null;
    case 'focus': {
      const id = typeof raw.id === 'string' ? raw.id : '';
      return id === '' || /^[A-Za-z0-9_-]{1,24}(\/[A-Za-z0-9_-]{1,24})?$/u.test(id) ? {op: 'focus', id} : null;
    }
    // A pen mark made on something already on the page, at the moment V says `q`
    // (the tick on the side V ends up recommending, the ring round the number V comes back to).
    case 'mark': {
      const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,24}\/[A-Za-z0-9_-]{1,24}$/u.test(raw.id) ? raw.id : '';
      const q = text(raw.q, 40);
      return id && BOARD_MARKS.includes(raw.kind) && q ? {op: 'mark', id, kind: raw.kind, q} : null;
    }
    // A photograph on the page that is not the thing (the caller or V said so): the next picture of its search
    // takes its place (board-assets.mjs `swap`). By what it was searched for, as the page has it.
    // (`q`: the words that said so, as said: the director checks them against what was said just now.)
    case 'swap': { const img = text(raw.img ?? raw.query, 60), q = text(raw.q, 40); return img && q ? {op: 'swap', img, q} : null; }
    // The places on one picture of the page (the picture as searched for), in place of those it had.
    case 'pin': { const img = text(raw.img, 60); return img ? {op: 'pin', img, items: list(raw.items, 8).map(pin).filter(Boolean)} : null; }
    case 'put': {
      const source = raw.block;
      if (!source || typeof source !== 'object' || !(source.t === 'html' || BOARD_BLOCK_TYPES.includes(source.t))) return null;
      // Only the document compiler produces trees. The streaming painter still
      // gets its original component kit and cannot mount markup strings.
      const id = ident(source.id, ''), body = source.t === 'html' ? normalizeMarkup(source) : BLOCKS[source.t](source);
      // A whole block may hang on V's words too (a note, a print): `q` as on items.
      return id && body ? {op: 'put', block: quoted(optional(optional({id, t: source.t, ...body}, 'tone', BOARD_TONES.includes(source.tone) ? source.tone : ''), 'w', BOARD_WIDTHS.includes(source.w) ? source.w : ''), source)} : null;
    }
    default: return null;
  }
}

/** The place cards on a page, by id: "the block/the card" for each (a map's spot with the same id is that card's). */
export const placeCards = scene => {
  const cards = new Map();
  for (const block of scene?.blocks ?? []) if (block.t === 'places') for (const item of block.items) if (!cards.has(item.id)) cards.set(item.id, `${block.id}/${item.id}`);
  return cards;
};
// (A map's spots that are cards on the page are lit by their cards; the others follow V's words themselves.)
const focusTargets = (block, scene = null) => block.t === 'compare' ? block.cols : block.t === 'flow' ? block.nodes
  : block.t === 'map' ? (scene ? block.spots.filter(spot => !placeCards(scene).has(spot.id)) : block.spots) : block.items ?? [];
/**
 * The things named on a page, in the order they are laid out (the items of its lists, steps and
 * comparisons that have a name; six at most). For a voice that explains in its own words: told what
 * the page already shows, it can name those things in that order, and the mark follows it by name.
 */
export function namedThings(scene, limit = 6) {
  const names = [];
  for (const block of scene?.blocks ?? []) for (const item of focusTargets(block, scene)) {
    const name = String(item?.h ?? item?.label ?? '').trim();
    if (name && Array.from(name).length <= 24 && !names.includes(name)) names.push(name);
  }
  return names.slice(0, limit);
}
/** Whether a focus id ("block" or "block/item") points at something on screen. */
export function focusExists(scene, id) {
  const [blockId, itemId,extra] = id.split('/'), block = scene.blocks.find(b => b.id === blockId);
  return extra===undefined && Boolean(block) && (itemId === undefined || focusTargets(block, scene).some(item => item.id === itemId) ||
    block.t==='html' && markupTargets(block).some(item=>item.id===itemId));
}

export const loose = value => value.replace(/[\s，。！？、；：,.!?;:"'“”‘’（）()\-—*]/gu, '').toLowerCase();
// The start of a quote that counts as "V has begun saying it". Four Chinese
// characters are distinctive; four Latin letters ("ther") are not.
export const quoteHead = quote => quote.slice(0, Math.min(quote.length, /^[\x00-\x7f]*$/u.test(quote) ? 10 : 4));
// Where V said a quote in other words: a model reading a script it was handed says a phrase its own way now and
// then ("又散开来的" for "再散开来的"), and the quote, copied from the script, is then nowhere in its words. The
// start of the stretch of `all` (loose) of the quote's length that shares the most pairs of neighbouring characters
// with it, if they are at least 60% of both (and three or more): searched from `from` on first, so pieces follow the
// voice in order, then anywhere. -1 when nothing is that close. Only for a quote that is not there word for word.
const pairsOf = chars => { const pairs = new Map(); for (let i = 0; i + 1 < chars.length; i++) { const pair = chars[i] + chars[i + 1]; pairs.set(pair, (pairs.get(pair) ?? 0) + 1); } return pairs; };
export function reworded(quote, all, from = 0) {
  const q = Array.from(quote), text = Array.from(all);
  if (q.length < 4 || text.length < q.length) return -1;
  const want = pairsOf(q), total = q.length - 1;
  const best = (start, end) => {
    let score = 0, where = -1;
    for (let i = start; i + q.length <= end; i++) {
      const have = pairsOf(text.slice(i, i + q.length));
      let shared = 0;
      for (const [pair, count] of want) shared += Math.min(count, have.get(pair) ?? 0);
      if (shared >= 3 && shared / total >= 0.6 && shared > score) { score = shared; where = i; }
    }
    return where;
  };
  // (Positions in characters, as `all.indexOf` counts them for the loose text: one per code unit here is the same
  // for Chinese and Latin; a character outside the BMP would shift it, and loose text has none in practice.)
  const ahead = best(Math.max(0, from), text.length);
  return ahead >= 0 ? ahead : best(0, text.length);
}
// The words in V's reply that an item hangs on: the director's quote when it
// is really there, else the item's own wording where V used the same words
// (its heading, a leading part of it, or its number with unit).
function anchorOf(item, all) {
  const quote = item.q ? loose(item.q) : '';
  if (quote && all.includes(quote)) return quote;
  const name = loose(String(item.h ?? item.label ?? ''));
  // (A name of two characters counts when V says the whole of it: 虾饺, 故宫. A page put up before V speaks has
  // only names to go by, and without this such an item waited for a quote from a later drawing, seconds behind.)
  for (let length = name.length; length >= Math.min(3, Math.max(2, name.length)); length--) if (all.includes(name.slice(0, length))) return name.slice(0, length);
  const figure = item.value === undefined ? '' : loose(String(item.value));
  if (figure.length >= 2) for (const text of [figure + loose(String(item.unit ?? '')), figure]) if (all.includes(text)) return text;
  return '';
}
/**
 * Where V's voice is on the board once `index` characters of `spoken` have
 * been said aloud. `focus` is the item being talked about (the one whose quote
 * starts latest at or before that point, '' before any). `ahead` lists the
 * quoted items V has written about but not yet reached: the page keeps those
 * in pencil until the voice gets there.
 */
export function spokenProgress(scene, spoken, index) {
  const all = loose(spoken), heard = loose(Array.from(spoken).slice(0, Math.max(0, index)).join(''));
  let focus = '', at = -1;
  const ahead = [];
  // Whole blocks that hang on a sentence wait for it like items do, but never take the mark.
  for (const block of scene.blocks) {
    const quote = block.q ? loose(block.q) : '';
    if (quote && all.includes(quote) && heard.indexOf(quoteHead(quote)) < 0) ahead.push(block.id);
  }
  // (Where the last piece was found in V's words: a quote said in other words is looked for after it first.)
  let cursor = 0;
  for (const block of scene.blocks) for (const item of focusTargets(block, scene)) {
    // Prepared albums read the exact labels. Similar views can share the
    // first four characters: that prefix must not turn to the last page.
    const named = block.id === 'photos' && item.q && item.q === item.h;
    if (named && !all.includes(loose(item.q))) continue;
    const quote = named ? loose(item.q) : anchorOf(item, all);
    // (Only a piece with nothing of V's words to hang on — its quote is not there and neither are its name or number —
    // is looked for in other words: every piece that hung on something before hangs on the same thing.)
    const own = item.q ? loose(item.q) : '';
    if (!quote && own) {
      const found = reworded(own, all, cursor);
      if (found >= 0) {
        cursor = found;
        // (As for a quote said word for word: it counts once V has begun it, the length of its head.)
        if (heard.length < found + quoteHead(own).length) { ahead.push(`${block.id}/${item.id}`); continue; }
        if (found > at) { at = found; focus = `${block.id}/${item.id}`; }
        continue;
      }
    }
    if (quote) cursor = Math.max(cursor, all.indexOf(quote));
    // No words of V's to tie the item to (or a miscopied quote): it is never held back.
    if (!quote) continue;
    // The quote counts once V has started saying it, not only when finished.
    // First occurrence: a later mention of the same words ("Server Hello
    // Done") must not pull the mark back to an item V has left.
    // A model jumps to its latest released step. “二级发动机” in a
    // description of the nozzle must not release “二级发动机关机” at launch.
    // A single clause can carry several successive 3D movements. Space
    // those steps across the same phrase so the last one doesn't hide the rest.
    let head = named ? quote : quoteHead(quote);
    if (block.t === 'model' && quote === own) {
      const group = block.items.filter(step => step.q === item.q);
      if (group.length > 1) head = quote.slice(0, Math.ceil(quote.length * (group.indexOf(item) + 1) / group.length));
    }
    const found = heard.indexOf(head, block.t === 'model' ? all.indexOf(quote) : 0);
    if (found < 0) { ahead.push(`${block.id}/${item.id}`); continue; }
    // When V comes back to an item and says its words again in full, the mark
    // comes back too. Only the full words count for a return, so "Server
    // Hello Done" does not return to the item quoted as "Server Hello本身".
    const latest = Math.max(found, heard.lastIndexOf(quote));
    if (latest > at) { at = latest; focus = `${block.id}/${item.id}`; }
  }
  // A place on a picture: while V is on it, the mark is on what the picture belongs to (`pin` says
  // which place; -1 when V is not on one). At the same words as its item, the place has the mark.
  let place = -1;
  (scene.pins ?? []).forEach((item, index) => {
    const quote = loose(item.q), owner = pictureOwner(scene, item.img);
    if (!quote || !owner || !all.includes(quote)) return;
    const found = heard.indexOf(quoteHead(quote));
    if (found < 0) { ahead.push(`pin:${index}`); return; }
    const latest = Math.max(found, heard.lastIndexOf(quote));
    if (latest >= at) { at = latest; focus = owner; place = index; }
  });
  // A pen mark waits for its words too.
  (scene.marks ?? []).forEach((mark, index) => {
    const quote = loose(mark.q);
    if (quote && all.includes(quote) && heard.indexOf(quoteHead(quote)) < 0) ahead.push(`mark:${index}`);
  });
  // An arrow waits for both of its ends, and for its own words when it has some
  // ("grass beats water" is often said after both have been introduced).
  for (const block of scene.blocks) if (block.t === 'flow' || block.t === 'stage') for (const [from, to, , said] of block.edges) {
    const quote = said ? loose(said) : '';
    if (ahead.includes(`${block.id}/${from}`) || ahead.includes(`${block.id}/${to}`)
      || quote && all.includes(quote) && heard.indexOf(quoteHead(quote)) < 0) ahead.push(edgeId(block, from, to));
  }
  // (A page without pinned places answers as it always has.)
  return scene.pins?.length ? {focus, ahead, pin: place} : {focus, ahead};
}
const quotesOf = scene => scene.blocks.flatMap(block => [block.q, ...focusTargets(block, scene).map(item => item.q), ...(block.t === 'flow' || block.t === 'stage' ? block.edges.map(edge => edge[3]) : [])]).filter(Boolean);
/** Whether `text` is (part of) the script this scene's pieces hang on. */
export const speaksOf = (scene, text) => { const all = loose(String(text ?? '')); return quotesOf(scene).some(quote => all.includes(loose(quote)) || reworded(loose(quote), all) >= 0); };
/**
 * A script captioned as far as the voice has got (a model that reads it itself): the cues it has
 * not reached are not in the caption yet. They are put after it, so those pieces wait for the
 * voice like the rest instead of counting as tied to nothing V says.
 */
// (A cue V has already said, word for word or in other words, is not put after it again: said in other words, the
// copy at the end would be found first and the piece would wait for the end of the caption.)
export const withCuesToCome = (scene, text) => { const all = loose(String(text ?? '')); return `${text ?? ''}\n${quotesOf(scene).filter(quote => all.includes(loose(quote)) || reworded(loose(quote), all) < 0).join('。')}`; };
/** A lesson before its first word: every piece that hangs on the script is still to come. */
export const unspoken = scene => spokenProgress(scene, quotesOf(scene).join('。'), 0);
export const edgeId = (block, from, to) => `${block.id}/${from}>${to}`;
export const spokenFocus = (scene, spoken, index) => spokenProgress(scene, spoken, index).focus;

/** Apply a normalized operation. Returns the same object when nothing changes. */
export function applyOp(scene, op) {
  const next = change => ({...scene, ...change, rev: scene.rev + 1});
  switch (op?.op) {
    case 'title': return op.title && op.title !== scene.title && scene.blocks.length && scene.pending === null ? next({title: op.title}) : scene;
    case 'scene':
      // Announcing the picture already on screen is not a new picture.
      if (scene.blocks.length && scene.pending === null && op.title === scene.title) return scene;
      if (scene.blocks.length) return scene.pending === op.title ? scene : next({pending: op.title});
      return next({serial: scene.serial + 1, title: op.title, blocks: [], focus: '', pending: null, lesson: op.lesson === true, late: op.late === true});
    case 'clear': return scene.blocks.length || scene.title || scene.pending !== null ? next({title: '', blocks: [], focus: '', pending: null}) : scene;
    case 'put': {
      if (scene.pending !== null) return next({serial: scene.serial + 1, title: scene.pending, blocks: [op.block], focus: '', pending: null, lesson: false, late: false});
      const index = scene.blocks.findIndex(block => block.id === op.block.id);
      if (index >= 0) {
        if (JSON.stringify(scene.blocks[index]) === JSON.stringify(op.block)) return scene;
        const blocks = scene.blocks.slice(); blocks[index] = op.block;
        return next({blocks, focus: focusExists({blocks}, scene.focus) ? scene.focus : ''});
      }
      if (scene.blocks.length >= BOARD_LIMITS.blocks) return scene;
      return next({blocks: [...scene.blocks, op.block]});
    }
    case 'mark': {
      const marks = scene.marks ?? [];
      if (!focusExists(scene, op.id) || marks.length >= 10 || marks.some(mark => mark.id === op.id)) return scene;
      return next({marks: [...marks, {id: op.id, kind: op.kind, q: op.q}]});
    }
    case 'pin': {
      const old = scene.pins ?? [], mine = op.items.map(item => ({img: op.img, ...item}));
      if (JSON.stringify(old.filter(item => item.img === op.img)) === JSON.stringify(mine)) return scene;
      return next({pins: [...old.filter(item => item.img !== op.img), ...mine].slice(0, 30)});
    }
    case 'del': {
      if (!scene.blocks.some(block => block.id === op.id)) return scene;
      const blocks = scene.blocks.filter(block => block.id !== op.id);
      return next({blocks, focus: focusExists({blocks}, scene.focus) ? scene.focus : ''});
    }
    case 'focus':
      if (op.id === scene.focus || op.id && !focusExists(scene, op.id)) return scene;
      return next({focus: op.id});
    default: return scene;
  }
}

/** What a picture on the page belongs to: "block" for a print or the head of a comparison, "block/item" for an item's. '' when it is not on the page. */
export function pictureOwner(scene, img) {
  for (const block of scene.blocks) {
    if (block.t === 'photo' && block.query === img || (block.sides ?? []).some(side => side.img === img)) return block.id;
    const item = focusTargets(block).find(entry => entry.img === img);
    if (item) return `${block.id}/${item.id}`;
  }
  return '';
}
/** The print that is the page's one picture (nothing else on the page is pictured): the canvas shows it large. */
// A variant is a separate reference so that undo, other pages and other
// calls can keep the original image. Never read the cache suffix aloud.
export const photoName = key => String(key ?? '').replace(/ · 图[0-9a-f]{10}$/u, '');
export const heroPhoto = scene => { const prints = scene.blocks.filter(block => block.t === 'photo'); return prints.length === 1 && scenePictures(scene).size === 1 ? prints[0] : null; };
/**
 * The pictures of a page that the canvas's eye looks at, and what V says each belongs to
 * (`q`, '' for one that is up from the start): the hero print; the pictures of a list's or
 * steps' items (a gallery's too), each by itself; and the two or three a comparison is
 * between, together (`group`: V goes back and forth between them).
 */
export function pictureSubjects(scene) {
  const subjects = [], hero = heroPhoto(scene);
  if (hero) subjects.push({img: hero.query, name: hero.caption ?? photoName(hero.query), q: hero.q ?? ''});
  for (const block of scene.blocks) {
    if (block.t === 'list' || block.t === 'steps' || block.t === 'html') for (const item of block.items) if (item.img) subjects.push({img: item.img, name: item.h, q: item.q ?? ''});
    if (block.t === 'versus' && block.sides.filter(side => side.img).length >= 2) for (const side of block.sides) if (side.img) subjects.push({img: side.img, name: side.h, q: '', group: block.id});
  }
  const seen = new Set();
  return subjects.filter(subject => !seen.has(subject.img) && seen.add(subject.img));
}
/** Every picture query on the board: photo blocks and items that carry one. */
export function scenePictures(scene) {
  const queries = new Set();
  for (const block of scene.blocks) {
    if (block.t === 'photo') queries.add(block.query);
    for (const item of focusTargets(block)) if (item.img) queries.add(item.img);
    // The things a comparison is between carry pictures too (they were refused: "not on the board").
    for (const side of block.sides ?? []) if (side.img) queries.add(side.img);
  }
  return queries;
}

/** The ids of the made things (work blocks) on a page. */
export const sceneWorks = scene => scene.blocks.filter(block => block.t === 'work' && block.asset).map(block => block.asset);

// A direct cue belongs to exactly one revision. A stale page or a malformed
// cell must not silently turn an exact request into a pointer at another row.
function normalizeGuide(raw, scene, g = raw.guide) {
  if (!g || g.rev !== raw.rev || typeof g.id !== 'string' || !focusExists(scene, g.id)) return null;
  const [key, item] = g.id.split('/'), block = scene.blocks.find(b => b.id === key);
  const guide = {id:g.id, rev:g.rev, ring:g.ring === true};
  if (g.pin != null) {
    if (!Number.isInteger(g.pin) || g.pin < 0 || g.pin >= 30) return null;
    // Rebuilding the scene groups pins per image. Keep the identity of the
    // requested landmark even if this changes its numeric position.
    const from = raw.pins?.[g.pin], source = pin(from);
    // The same asset can appear in several places. Validate membership
    // at the named placement, not just the first occurrence on the page.
    const owns=source && (item ? focusTargets(block).some(entry=>entry.id===item && entry.img===from.img) :
      block.t==='photo' && block.query===from.img || block.sides?.some(side=>side.img===from.img));
    if (!owns) return null;
    const index = scene.pins?.findIndex(p => p.img === from.img && p.q === source.q && p.box.every((v,i) => v === source.box[i]));
    if (!(index >= 0)) return null;
    guide.pin = index;
  } else if (g.cell != null) {
    if (!Array.isArray(g.cell) || g.cell.length !== 2 || !g.cell.every(Number.isInteger)) return null;
    const [r, c] = g.cell;
    if (c < 0 || r < -1) return null;
    const row = block.t === 'table' ? (r === -1 ? block.cols : block.rows[r])
      : block.t === 'versus' ? (r === -1 ? block.sides : block.items[r]?.id === item && block.items[r]?.cells)
      : block.t === 'compare' && block.cols[r]?.id === item && block.cols[r]?.points;
    if (!row || c >= row.length) return null;
    guide.cell = [r,c];
  } else if (!item && block.h && g.label === block.h) {
    // Only a verified heading distinguishes a title cue from one for the
    // whole diagram. Never relay arbitrary labels into the renderer.
    guide.label = block.h;
  }
  return guide;
}

/** A full scene received from the service replaces the page's copy. */
export function normalizeScene(raw) {
  if (!raw || typeof raw !== 'object' || !Number.isSafeInteger(raw.rev) || !Array.isArray(raw.blocks)) return null;
  let scene = {...emptyScene(), serial: Number.isSafeInteger(raw.serial) ? raw.serial : 0, title: text(raw.title, 40)};
  for (const block of raw.blocks) { const op = normalizeOp({op: 'put', block}); if (op) scene = applyOp(scene, op); }
  for (const mark of Array.isArray(raw.marks) ? raw.marks.slice(0, 10) : []) { const op = normalizeOp({op: 'mark', ...mark}); if (op) scene = applyOp(scene, op); }
  const shown = scenePictures(scene), places = new Map();
  for (const item of Array.isArray(raw.pins) ? raw.pins.slice(0, 30) : []) if (typeof item?.img === 'string' && shown.has(item.img)) places.set(item.img, [...(places.get(item.img) ?? []), item]);
  for (const [img, items] of places) { const op = normalizeOp({op: 'pin', img, items}); if (op) scene = applyOp(scene, op); }
  const focus = typeof raw.focus === 'string' && focusExists(scene, raw.focus) ? raw.focus : '';
  const guide = normalizeGuide(raw, scene);
  const spot = !guide && raw.reveal && normalizeGuide(raw, scene, raw.reveal);
  const reveal = spot && {id:spot.id,rev:spot.rev,...spot.cell && {cell:spot.cell}};
  return {...scene, focus, ...guide && {guide}, ...reveal && {reveal}, pending: typeof raw.pending === 'string' ? text(raw.pending, 40) : null, lesson: raw.lesson === true, late: raw.late === true, ...(raw.cue === true ? {cue: true} : {}), ...(raw.canvas === true ? {canvas: true} : {}), ...(typeof raw.from === 'string' && /^z\d{1,6}$/u.test(raw.from) ? {from: raw.from} : {}), ...(raw.more === true && typeof raw.from === 'string' ? {more: true} : {}), rev: raw.rev};
}

/** The scene as the director model reads it back: compact, ids first. */
// Only the caller's live renderer needs geometry. Follow-up requests can
// refer to known places by id and name without the fix, route or map keys.
export function placeSummary(block) {
  if (!['map', 'places'].includes(block?.t)) return block;
  const key = block.t === 'map' ? 'spots' : 'items';
  return {t: block.t, id: block.id, ...(block.h ? {h: block.h} : {}),
    [key]: (block[key] ?? []).map(({id, h}) => ({id, h}))};
}
export const sceneDigest = (scene, detail = false) => scene.pending !== null
  ? {title: scene.pending, focus: '', blocks: [], note: '新画面已开，还没有内容；放入第一个区块后屏幕才会换过去'}
  : scene.blocks.length || scene.title ? {title: scene.title, focus: scene.focus,
      // Later, unrelated requests need the diagram title, not its geometry.
      blocks: scene.blocks.map(b => !detail && b.t === 'model' ? {id: b.id, t: b.t, h: b.h, items: b.items.map(({id,h}) => ({id,h}))} : placeSummary(b))} : null;

/**
 * The page's blocks with its pen marks made: each mark V has reached (not in
 * `ahead`) is put on its item, where every block already knows how to draw one.
 */
export function markedBlocks(scene, ahead = new Set()) {
  const made = new Map();
  (scene.marks ?? []).forEach((mark, index) => { if (!ahead.has(`mark:${index}`)) made.set(mark.id, mark.kind); });
  if (!made.size) return scene.blocks;
  return scene.blocks.map(block => {
    const key = block.t === 'compare' ? 'cols' : block.t === 'flow' ? 'nodes' : 'items';
    if (!Array.isArray(block[key]) || !block[key].some(item => made.has(`${block.id}/${item.id}`))) return block;
    return {...block, [key]: block[key].map(item => made.has(`${block.id}/${item.id}`) ? {...item, mark: made.get(`${block.id}/${item.id}`)} : item)};
  });
}
/** The id a page goes by on the canvas. */
export const zoneId = scene => `z${scene.serial}`;
/**
 * The canvas of a call: the pages drawn so far, oldest first, and which one V
 * is on. A page validated like any scene; `active` must be one of them.
 */
export function normalizeCanvas(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.zones)) return null;
  const zones = raw.zones.slice(-8).map(normalizeScene).filter(Boolean);
  if (!zones.length) return null;
  const active = zones.some(zone => zoneId(zone) === raw.active) ? raw.active : zoneId(zones.at(-1));
  return {zones, active};
}
/** What an earlier page holds, in a few words, for whoever draws next. */
export const zoneDigest = scene => ({id: zoneId(scene), title: scene.title, room: Math.max(0, PAGE_BLOCKS - scene.blocks.length), blocks: scene.blocks.map(block => ({t: block.t, ...(block.h ? {h: block.h} : {}),
  has: (block.t === 'compare' ? block.cols : block.t === 'flow' ? block.nodes : block.items ?? []).map(item => item.h ?? item.label).filter(Boolean).slice(0, 8)}))});

/** Split a streamed model reply into JSON lines. Fences and prose are skipped. */
// `.5` → `0.5` and `-.5` → `-0.5` where a JSON value starts, leaving strings as they are.
function leadingZeros(text) {
  let out = '', quoted = false, last = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) { out += char; if (char === '\\') { out += text[++index] ?? ''; } else if (char === '"') quoted = false; continue; }
    if (char === '"') quoted = true;
    else if (char === '.' && /[0-9]/u.test(text[index + 1] ?? '') && /[[:,-]/u.test(last)) out += '0';
    out += char;
    if (!/\s/u.test(char)) last = char;
  }
  return out;
}

export function createLineParser(onValue, onBroken = () => {}) {
  let buffer = '';
  const line = raw => {
    const value = raw.trim().replace(/,$/u, '');
    if (!value.startsWith('{')) return;
    let parsed;
    // (A model may write a number as .5, as code does; outside the strings it is read as 0.5.)
    try { parsed = JSON.parse(value); } catch { try { parsed = JSON.parse(leadingZeros(value)); } catch { onBroken(); return; } }
    try { onValue(parsed); } catch { onBroken(); }
  };
  return {
    feed(chunk) {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) { line(buffer.slice(0, at)); buffer = buffer.slice(at + 1); }
    },
    end() { if (buffer.trim()) line(buffer); buffer = ''; },
  };
}

/**
 * Positions for a flow block, in percent of its box, and the shape they make:
 *   ring   - some edges lead round and back (water beats fire beats grass
 *            beats water): all the nodes sit on a circle, the loop first;
 *   row    - a single chain: left to right (top to bottom when `narrow`);
 *   layers - anything else: sources on top, each edge pointing downward. An
 *            edge that would close a cycle does not push its target.
 */
export function flowLayout(nodes, edges, {narrow = false} = {}) {
  const ids = nodes.map(node => node.id), position = {};
  // Follow the first way out of each node; a ring visits everything once and returns.
  const next = new Map();
  for (const [from, to] of edges) if (!next.has(from)) next.set(from, to);
  let round = [];
  for (const start of ids) {
    const walk = [];
    let at = start;
    while (at !== undefined && !walk.includes(at)) { walk.push(at); at = next.get(at); }
    const loop = at === undefined ? [] : walk.slice(walk.indexOf(at));
    if (loop.length > round.length) round = loop;
  }
  const circle = order => {
    order.forEach((id, index) => {
      const angle = -Math.PI / 2 + index * Math.PI * 2 / order.length;
      position[id] = {x: 50 + Math.cos(angle) * 44, y: 50 + Math.sin(angle) * 44, layer: 0};
    });
    return {shape: 'ring', layers: [order], position};
  };
  // Things that only point into the ring (electric beats water) join the
  // circle after it, so the whole picture still fits one screen.
  if (round.length >= 3 && ids.length <= 6) return circle([...round, ...ids.filter(id => !round.includes(id))]);
  const depth = new Map(ids.map(id => [id, 0]));
  const forward = [], reaches = (from, to, seen = new Set()) => from === to
    || forward.some(([a, b]) => a === from && !seen.has(b) && (seen.add(b), reaches(b, to, seen)));
  for (const edge of edges) if (!reaches(edge[1], edge[0])) forward.push(edge);
  for (let pass = 0; pass < nodes.length; pass++) {
    let moved = false;
    for (const [from, to] of forward) if (depth.get(to) < depth.get(from) + 1) { depth.set(to, depth.get(from) + 1); moved = true; }
    if (!moved) break;
  }
  const layers = [];
  for (const id of ids) (layers[depth.get(id)] ??= []).push(id);
  const rows = layers.filter(Boolean);
  // A chain where an arrow leaps a node (A→B→C and A→C) would run that arrow through the node between,
  // its words over the node's (12-10): set round a circle, every arrow joins two nodes side by side.
  const leaps = rows.every(row => row.length === 1) && forward.some(([from, to]) => Math.abs(depth.get(to) - depth.get(from)) > 1);
  if (leaps && ids.length >= 3 && ids.length <= 6) return circle(rows.flat());
  // Each node stands under what points to it, so arrows cross as little as they can.
  const place = new Map();
  rows.forEach((row, level) => {
    if (level) row.sort((a, b) => { const mean = id => { const from = forward.filter(edge => edge[1] === id && place.has(edge[0])).map(edge => place.get(edge[0])); return from.length ? from.reduce((sum, x) => sum + x, 0) / from.length : .5; }; return mean(a) - mean(b); });
    row.forEach((id, index) => place.set(id, (index + .5) / row.length));
  });
  // A chain too long for a phone's width would be a column several screens
  // tall; set round a circle, in order, all of it is in view at once.
  // The same for layers with three abreast, which overlap at that width.
  if (narrow && ids.length >= 4 && ids.length <= 6 && (rows.length > 3 || rows.some(row => row.length > 2))) return circle(rows.flat());
  if (rows.length > 1 && rows.every(row => row.length === 1) && !(narrow && rows.length > 3)) {
    rows.forEach((row, index) => { position[row[0]] = {x: (index + .5) / rows.length * 100, y: 50, layer: index}; });
    return {shape: 'row', layers: rows, position};
  }
  rows.forEach((row, y) => row.forEach((id, x) => {
    position[id] = {x: (x + .5) / row.length * 100, y: rows.length === 1 ? 50 : y / (rows.length - 1) * 100, layer: y};
  }));
  return {shape: 'layers', layers: rows, position};
}

/** The layout for a flow block `width` pixels wide (0 while it is not yet measured). */
export function flowArrangement(nodes, edges, width) {
  let {shape, layers, position} = flowLayout(nodes, edges, {narrow: width > 0 && width < 430});
  // In a very narrow column a row of nodes would sit on top of one another: they stand in a column instead.
  if (shape === 'row' && width > 0 && width / layers.length < 120) {
    layers = layers.map(layer => [layer[0]]); shape = 'layers';
    position = Object.fromEntries(layers.map(([id], index) => [id, {x: 50, y: layers.length === 1 ? 50 : index / (layers.length - 1) * 100, layer: index}]));
  }
  return {shape, layers, position};
}

/**
 * A flow block in pixels: where each node stands, how tall the block is, and
 * where each arrow starts and ends. `sizes` are the nodes' measured boxes
 * ({id: {w, h}}, before their slight tilt); until they are known a typical
 * node is assumed. An arrow runs between the edges of the two boxes it joins,
 * a little outside them, so no picture covers it (it stopped a fixed distance
 * from each node's centre, and a node with a picture is taller than that: on a
 * phone, where the nodes stand in a column, the pictures hid nearly all of each
 * arrow, 12-10). The block is made tall enough that every arrow keeps a length
 * one can see between its two nodes, with room for its label.
 */
export const FLOW_MARGIN = 6;
export const flowRoom = label => label ? 64 : 44;
export function flowGeometry({shape, layers, position, edges = [], width, sizes = {}, pictured = false}) {
  const typical = pictured ? {w: 102, h: 126} : {w: 110, h: 42};
  const size = id => sizes[id] ?? typical;
  const ids = layers.flat(), tallest = list => Math.max(...list.map(id => size(id).h));
  const pad = {x: shape === 'row' ? 0 : pictured ? 62 : 56,
    y: Math.max(pictured ? 76 : 34, tallest(ids) / 2 + FLOW_MARGIN)};
  const across = id => shape === 'row' ? position[id].x / 100 * width : pad.x + (width - pad.x * 2) * position[id].x / 100;
  // How far from a node's centre, going along (ux, uy), its box ends (with the margin).
  const exit = (id, ux, uy) => Math.min(Math.abs(ux) > 1e-6 ? (size(id).w / 2 + FLOW_MARGIN) / Math.abs(ux) : Infinity,
    Math.abs(uy) > 1e-6 ? (size(id).h / 2 + FLOW_MARGIN) / Math.abs(uy) : Infinity);
  const arrowsAt = at => edges.map(([from, to, label]) => {
    const a = at(from), b = at(to), dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy) || 1, ux = dx / length, uy = dy / length;
    let lead = exit(from, ux, uy), tail = exit(to, -ux, -uy);
    const free = length - lead - tail;
    // Nodes too close for the room an arrow needs: a short arrow in the middle of what space there is.
    if (free < 16) { const middle = lead + free / 2; lead = middle - 8; tail = length - middle - 8; }
    const start = {x: a.x + ux * lead, y: a.y + uy * lead}, end = {x: b.x - ux * tail, y: b.y - uy * tail};
    return {from, to, label, start, end, free, ux, uy, mid: {x: (start.x + end.x) / 2, y: (start.y + end.y) / 2}};
  });
  // Its words sit on it, or, when it is too short to show past them or they would cover a node, beside it
  // (above, or to the side of an upright arrow; the other side when that one is taken) - as far out as
  // they must go to clear every node and the words already placed. (They are drawn over the nodes: moved
  // a fixed 15px aside, less than half their width, they covered a node's name or picture, 12-10 review.)
  const placeLabels = (arrows, at) => {
    const boxes = ids.map(id => ({...at(id), w: size(id).w + 8, h: size(id).h + 8})), placed = [];
    const hits = (spot, words) => [...boxes, ...placed].some(box => Math.abs(spot.x - box.x) * 2 < words.w + box.w && Math.abs(spot.y - box.y) * 2 < words.h + box.h);
    return arrows.map(({ux, uy, ...item}) => {
      if (!item.label) return item;
      const words = flowLabelSize(item.label), side = uy < 0 || (uy === 0 && ux > 0) ? 1 : -1;
      const spot = (away, way) => ({x: item.mid.x + uy * way * away, y: item.mid.y - ux * way * away});
      const inside = point => !(width > 0) || (point.x - words.w / 2 >= 0 && point.x + words.w / 2 <= width);
      let mid = item.free >= flowRoom(item.label) && !hits(item.mid, words) ? item.mid : null;
      for (let away = 15; !mid && away <= 240; away += 3) for (const way of [side, -side]) { const point = spot(away, way); if (!mid && inside(point) && !hits(point, words)) mid = point; }
      mid ??= spot(15, side);
      placed.push({...mid, ...words});
      return {...item, mid};
    });
  };
  let height, at;
  if (shape === 'layers') {
    // Each layer as tall as its tallest node, and between two layers the room the arrows into the lower one need.
    const tall = layers.map(tallest), centres = [];
    let y = FLOW_MARGIN * 2 + tall[0] / 2;
    tall.forEach((h, index) => {
      if (index) y += tall[index - 1] / 2 + FLOW_MARGIN * 2 + Math.max(flowRoom(''), ...edges.filter(edge => layers[index].includes(edge[1])).map(edge => flowRoom(edge[2]))) + h / 2;
      centres.push(y);
    });
    height = Math.round(y + tall.at(-1) / 2 + FLOW_MARGIN * 2);
    at = id => ({x: across(id), y: centres[position[id].layer]});
  } else if (shape === 'row') {
    height = Math.round(tallest(ids) + FLOW_MARGIN * 2 + 8);
    at = id => ({x: across(id), y: height / 2});
  } else {
    // A ring: as tall as it is wide (within reason), and taller still while a pair of neighbours leaves an arrow no room.
    const count = ids.length, least = pictured ? 300 + count * 60 : 220 + count * 40;
    const place = h => id => ({x: across(id), y: pad.y + (h - pad.y * 2) * position[id].y / 100});
    // (Only while that helps: two neighbours side by side gain nothing from a taller block.)
    height = least;
    for (let now = arrowsAt(place(height)); height < least * 2.2;) {
      const taller = arrowsAt(place(height + 16));
      if (!now.some((item, index) => item.free < flowRoom(item.label) && taller[index].free > item.free + .5)) break;
      height += 16; now = taller;
    }
    at = place(height);
  }
  let arrows = placeLabels(arrowsAt(at), at);
  // The block grows to hold words put above its top or below its bottom.
  const top = Math.min(0, ...arrows.filter(item => item.label).map(item => item.mid.y - flowLabelSize(item.label).h / 2 - 2));
  const bottom = Math.max(height, ...arrows.filter(item => item.label).map(item => item.mid.y + flowLabelSize(item.label).h / 2 + 2));
  if (top < 0 || bottom > height) {
    const placedAt = at, down = -top;
    at = id => { const point = placedAt(id); return {x: point.x, y: point.y + down}; };
    const move = point => ({x: point.x, y: point.y + down});
    arrows = arrows.map(item => ({...item, start: move(item.start), end: move(item.end), mid: move(item.mid)}));
    height = Math.round(bottom + down);
  }
  return {height, at, arrows};
}
/** About how much room an arrow's words take (12.5px handwriting, 6px padding a side). */
export const flowLabelSize = label => ({w: [...String(label)].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x2e7f ? 13 : 7.5), 0) + 14, h: 20});
