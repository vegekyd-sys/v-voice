import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlaceRecommender, createPlaceShelf, parsePicks, placeBlocks, routeBlock} from './board-places.mjs';
import {callLink, distanceLabel, inChina, routeLink, sketchMap} from './place-links.mjs';
import {normalizeOp} from './board-scene.mjs';

// Made-up places (test material only).
const CARDS = [
  {key: 'k1', name: 'Near One', lat: 31.2262, lng: 121.4418, metres: 450, rating: {value: 4.6, of: 5, count: 12, source: 'Tripadvisor'}, price: '$$', picture: 'https://imgs.example.com/1.jpg', phone: '+86 21 5555 0101'},
  {key: 'k2', name: 'Near Two', lat: 31.2201, lng: 121.4502, metres: 620, hours: {span: '17:00–22:00', open: false}},
  {key: 'k3', name: 'Near Three', lat: 31.2251, lng: 121.4468, metres: 180},
];
const FOUND = {places: CARDS, center: {lat: 31.2235, lng: 121.4453}, from: 'here'};

test('the writer\'s picks: only numbers it was given, each once, and a cue only when it is in the script', () => {
  const made = parsePicks('```json\n{"title":"附近吃饭","say":["Near Three 就在后面，走三分钟。","Near One 评分最高。"],"picks":[{"n":3,"why":"就在后面","q":"Near Three"},{"n":9,"why":"x"},{"n":3,"why":"again"},{"n":1,"why":"红烧肉好","q":"not in the script"}]}\n```', 3);
  assert.deepEqual(made.picks, [{n: 3, why: '就在后面', q: 'Near Three'}, {n: 1, why: '红烧肉好'}]);
  assert.equal(made.title, '附近吃饭');
  assert.equal(parsePicks('no json', 3), null);
  assert.equal(parsePicks('{"say":[],"picks":[]}', 3), null);
  // Nothing suitable: a script and no picks.
  assert.deepEqual(parsePicks('{"title":"","say":["附近没找到开着的川菜馆。"],"picks":[]}', 3).picks, []);
});

test('a card\'s facts come from the lookup; the writer adds only why and its cue', () => {
  const {places, map} = placeBlocks({cards: CARDS, picks: [{n: 2, why: '安静', q: 'Near Two'}], center: FOUND.center, from: 'here'});
  assert.deepEqual(places.items[0], {id: 'p1', h: 'Near Two', lat: 31.2201, lng: 121.4502, d: '安静', metres: 620, hours: {span: '17:00–22:00', open: false}, q: 'Near Two'});
  // The map is a block of its own: a pin for each card, named by the card, and where distances are measured from.
  assert.deepEqual(map.spots, [{id: 'p1', h: 'Near Two', lat: 31.2201, lng: 121.4502}]);
  assert.deepEqual(map.here, {lat: 31.2235, lng: 121.4453, from: 'here'});
  assert.deepEqual(normalizeOp({op: 'put', block: map}).block.spots, map.spots);
  // Without a known position there are no distances on the cards.
  assert.equal(placeBlocks({cards: CARDS, picks: [{n: 1, why: ''}], center: null, from: 'none'}).places.items[0].metres, undefined);
});

test('a recommendation goes up as a new lesson page, its pictures known, and the next one is told what was shown', async () => {
  const pages = [], pinned = [], told = [];
  const director = {hold() {}, release() {}, page: (owner, ops, holdMs) => pages.push({owner, ops, holdMs})};
  const replies = [
    '{"title":"附近吃饭","say":["Near One 走八分钟，评分四点六。","Near Three 最近，就在后面。"],"picks":[{"n":1,"why":"评分最高","q":"Near One"},{"n":3,"why":"最近","q":"Near Three"}]}',
    '{"title":"第二家","say":["Near Three 现在就能去。"],"picks":[{"n":3,"why":"最近","q":"Near Three"}]}',
  ];
  const complete = async function* ({messages}) { told.push(JSON.parse(messages[1].content)); yield replies[told.length - 1]; };
  const recommender = createPlaceRecommender({complete, director, pin: (query, url) => pinned.push([query, url])});
  const made = await recommender.recommend({owner: 'call', want: '附近好吃的', ask: '附近有什么好吃的', found: FOUND});
  assert.equal(made.say, 'Near One 走八分钟，评分四点六。Near Three 最近，就在后面。');
  assert.deepEqual(made.cards.map(card => card.name), ['Near One', 'Near Three']);
  assert.deepEqual(pinned, [['place:k1', 'https://imgs.example.com/1.jpg']]);
  const [scene, drawn, put] = pages[0].ops;
  assert.equal(scene.op, 'scene'); assert.equal(scene.lesson, true, 'cards wait for V to name them');
  assert.equal(drawn.block.t, 'map'); assert.equal(put.block.t, 'places');
  assert.deepEqual(put.block.items.map(item => [item.h, item.img ?? null]), [['Near One', 'place:k1'], ['Near Three', null]]);
  // The writer was given numbered facts, not coordinates.
  assert.deepEqual(Object.keys(told[0].found[0]).sort(), ['distance', 'n', 'name', 'price', 'rating']);
  assert.equal(told[0].shown, undefined);
  await recommender.recommend({owner: 'call', want: '第二个怎么样', ask: '第二个怎么样', found: FOUND});
  assert.deepEqual(told[1].shown, [{n: 1, name: 'Near One'}, {n: 2, name: 'Near Three'}], '"the second one" refers to what was on the screen');
  assert.match(told[1].before, /Near One/u);
});

test('nothing usable written: no page, and the director is let go', async () => {
  let released = 0, paged = 0;
  const recommender = createPlaceRecommender({complete: async function* () { yield 'sorry'; }, director: {hold() {}, release: () => released++, page: () => paged++}});
  assert.equal(await recommender.recommend({owner: 'call', want: 'x', found: FOUND}), null);
  assert.equal(released, 1); assert.equal(paged, 0);
});

test('the buttons open the map app that knows the place, on foot when it is near; the phone only where the page can', () => {
  const shanghai = {h: '弄堂小灶', lat: 31.2262, lng: 121.4418};
  assert(inChina(shanghai));
  assert.equal(routeLink({...shanghai, metres: 450}), `https://uri.amap.com/navigation?to=121.4418,31.2262,${encodeURIComponent('弄堂小灶')}&mode=walk&coordinate=wgs84&callnative=1`);
  assert.match(routeLink({...shanghai, metres: 5000}), /mode=bus/u);
  const tokyo = {h: 'Fixture Ramen', lat: 35.6575, lng: 139.708, metres: 300};
  assert(!inChina(tokyo));
  assert.equal(routeLink(tokyo, {iphone: true}), 'https://maps.apple.com/?daddr=35.6575,139.708&q=Fixture%20Ramen&dirflg=w');
  assert.equal(routeLink(tokyo), 'https://www.google.com/maps/dir/?api=1&destination=35.6575,139.708&travelmode=walking');
  assert(!inChina({lat: 25.03, lng: 121.56}), 'Taipei');
  assert.equal(callLink({phone: '+86 21 5555 0101'}), 'tel:+862155550101');
  assert.equal(callLink({phone: '021-55550101;13800000000'}), 'tel:02155550101', 'the first of several numbers');
  assert.equal(callLink({}), '');
});

test('the sketched map keeps every mark on the sheet, with a round scale', () => {
  const {spots, scale} = sketchMap([{lat: 31.2235, lng: 121.4453}, ...CARDS]);
  assert.equal(spots.length, 4);
  for (const spot of spots) { assert(spot.x >= 9 && spot.x <= 91, `x ${spot.x}`); assert(spot.y >= 9 && spot.y <= 47, `y ${spot.y}`); }
  assert([50, 100, 200, 250, 500].includes(scale.metres));
  assert(scale.length > 0 && scale.length <= 25);
  // One place alone is not blown up to fill the sheet.
  const one = sketchMap([CARDS[0]]);
  assert.deepEqual(one.spots, [{x: 50, y: 28}]);
  assert.deepEqual(sketchMap([]), {spots: [], scale: null});
  assert.equal(distanceLabel(450), '450 m · 走 8 分钟');
  assert.equal(distanceLabel(2600), '2.6 km');
  assert.equal(distanceLabel(undefined), '');
});

test('Amap\'s places carry the browser map key to the page; other places, a malformed key or a missing code do not', () => {
  // (Made-up keys.)
  const map = {key: 'a'.repeat(32), code: 'b'.repeat(32)};
  const amap = placeBlocks({cards: CARDS, picks: [{n: 1, why: ''}], center: FOUND.center, from: 'here', datum: 'gcj02', map}).map;
  assert.deepEqual(amap.map, map);
  assert.equal(placeBlocks({cards: CARDS, picks: [{n: 1, why: ''}], center: FOUND.center, from: 'here', map}).map.map, undefined, 'Brave places: the sketch');
  assert.equal(placeBlocks({cards: CARDS, picks: [{n: 1, why: ''}], center: FOUND.center, from: 'here', datum: 'gcj02', map: {key: map.key}}).map.map, undefined);
  const page = normalizeOp({op: 'put', block: amap});
  assert.deepEqual(page.block.map, map);
  assert.equal(normalizeOp({op: 'put', block: {...amap, map: {key: 'k"><script>', code: map.code}}}).block.map, undefined);
  assert.equal(normalizeOp({op: 'put', block: {...amap, datum: '', map}}).block.map, undefined);
});

test('a map alone follows V\'s words; a pin that is a card is lit by its card', async () => {
  const {focusExists, spokenProgress} = await import('./board-scene.mjs');
  const alone = normalizeOp({op: 'put', block: {id: 'm', t: 'map', spots: [{h: '示例塔', lat: 31.24, lng: 121.5, q: '示例塔'}, {h: 'x', lat: 999, lng: 0}]}}).block;
  assert.deepEqual(alone.spots.map(spot => spot.id), ['s1'], 'a spot with no place on the earth is dropped');
  const scene = {blocks: [alone]};
  assert(focusExists(scene, 'm/s1'));
  assert.equal(spokenProgress(scene, '先去示例塔看看。', 6).focus, 'm/s1');
  const linked = normalizeOp({op: 'put', block: {id: 'm', t: 'map', spots: [{id: 'p1', h: '示例塔', lat: 31.24, lng: 121.5, q: '示例塔'}]}}).block;
  const card = normalizeOp({op: 'put', block: {id: 'c', t: 'places', items: [{id: 'p1', h: '示例塔', lat: 31.24, lng: 121.5, q: '示例塔'}]}}).block;
  assert(focusExists({blocks: [linked]}, 'm/p1'));
  assert(!focusExists({blocks: [linked, card]}, 'm/p1'), 'its card takes the mark');
  assert.equal(spokenProgress({blocks: [linked, card]}, '先去示例塔看看。', 6).focus, 'c/p1');
});

test('the places of a call: ids in the order found, the newest listed first, and blocks made only from the lookup', () => {
  const pinned = [], map = {key: 'a'.repeat(32), code: 'b'.repeat(32)};
  const shelf = createPlaceShelf({map, pin: (query, url) => pinned.push([query, url])});
  const amap = {...FOUND, datum: 'gcj02'};
  assert.deepEqual(shelf.remember('call', amap), ['L1', 'L2', 'L3']);
  // The same place found again keeps its id.
  assert.deepEqual(shelf.remember('call', {...amap, places: [CARDS[2]]}), ['L3']);
  assert.deepEqual(shelf.digest('call').map(place => place.id), ['L3', 'L2', 'L1']);
  assert.equal(shelf.digest('call')[2].metres, CARDS[0].metres);
  assert.deepEqual(shelf.digest('other'), []);
  // A map of two of them: coordinates and the map key from the lookup, whatever the illustrator wrote.
  const drawn = shelf.expand('call', {op: 'put', block: {id: 'm1', t: 'map', of: ['L3', {id: 'L1', q: 'Near One'}, 'L9'], spots: [{h: 'x', lat: 1, lng: 1}]}});
  assert.deepEqual(drawn.block.spots.map(spot => [spot.id, spot.lat, spot.q ?? '']), [['L3', CARDS[2].lat, ''], ['L1', CARDS[0].lat, 'Near One']]);
  assert.deepEqual(drawn.block.map, map); assert.deepEqual(drawn.block.here, {...FOUND.center, from: 'here'});
  const normalized = normalizeOp(drawn);
  assert.equal(normalized.block.t, 'map'); assert.equal(normalized.block.spots.length, 2);
  // Cards: the lookup's facts, the illustrator's line of why and where it hangs.
  const cards = normalizeOp(shelf.expand('call', {op: 'put', block: {id: 'c1', t: 'places', of: [{id: 'L1', d: '评分最高', cue: 2, rating: {value: 1}}]}})).block;
  assert.equal(cards.items[0].id, 'L1'); assert.equal(cards.items[0].rating.value, CARDS[0].rating.value); assert.equal(cards.items[0].d, '评分最高');
  assert.deepEqual(pinned, [['place:k1', 'https://imgs.example.com/1.jpg']]);
  // Nothing known: nothing drawn.
  assert.equal(shelf.expand('call', {op: 'put', block: {id: 'c2', t: 'places', of: ['L7'], items: [{h: '编的', lat: 31, lng: 121}]}}), null);
  assert.equal(shelf.expand('other', {op: 'put', block: {id: 'm', t: 'map', of: ['L1']}}), null);
});

test('a recommendation\'s cards and pins carry the call\'s place ids', async () => {
  const pages = [];
  const director = {hold() {}, release() {}, page: (owner, ops) => pages.push(ops)};
  const complete = async function* () { yield '{"title":"T","say":["Near Three 最近。"],"picks":[{"n":3,"why":"最近","q":"Near Three"}]}'; };
  const recommender = createPlaceRecommender({complete, director});
  await recommender.recommend({owner: 'call', want: 'x', found: FOUND});
  const [, drawn, put] = pages[0];
  assert.deepEqual(put.block.items.map(item => item.id), ['L3']); assert.deepEqual(drawn.block.spots.map(spot => spot.id), ['L3']);
  assert.equal(recommender.shelf.digest('call').length, 3);
});

test('a route\'s page: a map from its start to its end, the way and its navigation kept through the page\'s checks; a made-up link is dropped', () => {
  const route = {mode: 'driving', metres: 45200, seconds: 2900, from: {name: '示例广场', lat: 31.22, lng: 121.47}, to: {name: '示例机场', lat: 31.15, lng: 121.8},
    steps: [], line: [[121.47, 31.22], [121.6, 31.2], [121.8, 31.15]], open: 'https://uri.amap.com/navigation?to=121.8,31.15,x&mode=car'};
  const block = normalizeOp({op: 'put', block: routeBlock(route, {map: {key: 'a'.repeat(32), code: 'b'.repeat(32)}})}).block;
  assert.deepEqual(block.here, {lat: 31.22, lng: 121.47, from: 'named', h: '示例广场'});
  assert.deepEqual(block.spots.map(spot => spot.h), ['示例机场']);
  assert.deepEqual(block.route, {spot: 'to', mode: 'driving', metres: 45200, seconds: 2900, line: route.line, open: route.open});
  const also = normalizeOp({op: 'put', block: routeBlock({...route, mode: 'transit', also: [{mode: 'driving', metres: 40100.4, seconds: 2400}, {mode: 'transit', metres: 1, seconds: 1}, {mode: 'boat', metres: 1, seconds: 1}]})}).block;
  assert.deepEqual(also.route.also, [{mode: 'driving', metres: 40100, seconds: 2400}], 'another way only, and only a known one');
  assert.equal(normalizeOp({op: 'put', block: routeBlock({...route, open: 'https://evil.example/x'})}).block.route.open, undefined);
  assert.equal(normalizeOp({op: 'put', block: routeBlock(route, {fromCaller: true})}).block.here.from, 'here');
  assert.equal(normalizeOp({op: 'put', block: {...routeBlock(route), route: {...routeBlock(route).route, spot: 'elsewhere'}}}).block.route, undefined, 'a way only to a spot on the map');
});

test('the shelf: a place on the screen by its exact name is the map tool\'s id; a name it does not have, or a Brave place, is not', () => {
  const shelf = createPlaceShelf();
  shelf.remember('c', {places: [{key: 'a1b2c3d4e5f6', name: '示例咖啡', lat: 31.2, lng: 121.4}], center: {lat: 31.2, lng: 121.4}, from: 'here', datum: 'gcj02'});
  shelf.remember('c', {places: [{key: 'brave-key', name: 'Abroad Cafe', lat: 1, lng: 1}], center: {lat: 1, lng: 1}, from: 'here'});
  assert.equal(shelf.idOf('c', '示例咖啡'), 'a1b2c3d4e5f6');
  assert.equal(shelf.idOf('c', '示例'), '');
  assert.equal(shelf.idOf('c', 'Abroad Cafe'), '');
  assert.equal(shelf.idOf('other', '示例咖啡'), '');
});

test('an empty lookup: the writer is told the word the map looked for, and what the map can find', async () => {
  const told = [];
  const complete = async function* ({messages}) { told.push(messages); yield '{"title":"没找到","say":["地图上按这个找不到具体的店，要不我上网查查？"],"picks":[]}'; };
  const recommender = createPlaceRecommender({complete, director: {hold() {}, release() {}, page() {}}, pin() {}});
  const made = await recommender.recommend({owner: 'call', want: '明天轻松逛逛', ask: '明天去哪玩', query: '适合逛的去处', found: {places: [], center: null, from: 'named', anchor: '示例广场'}});
  assert.deepEqual(made.cards, []);
  assert.equal(JSON.parse(told[0][1].content).query, '适合逛的去处');
  assert.match(told[0][0].content, /query：地图这次用的搜索词/u); assert.match(told[0][0].content, /上网查查/u);
  assert(!('reference' in JSON.parse(told[0][1].content)), 'no web search, no reference');
  // What the web search found goes with it; the writer may recommend from it alone (no cards).
  await recommender.recommend({owner: 'call', want: '轻松逛逛', query: '休闲去处', reference: '示例展览 正在办', found: {places: [], center: null, from: 'named', anchor: '示例广场'}});
  assert.equal(JSON.parse(told[1][1].content).reference, '示例展览 正在办');
  assert.match(told[1][0].content, /从 reference 推荐/u);
});
