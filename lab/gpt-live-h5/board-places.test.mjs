import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlaceRecommender, parsePicks, placesBlock} from './board-places.mjs';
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
  const block = placesBlock({cards: CARDS, picks: [{n: 2, why: '安静', q: 'Near Two'}], center: FOUND.center, from: 'here', title: 'T'});
  assert.deepEqual(block.items[0], {id: 'p1', h: 'Near Two', lat: 31.2201, lng: 121.4502, d: '安静', metres: 620, hours: {span: '17:00–22:00', open: false}, q: 'Near Two'});
  assert.deepEqual(block.here, {lat: 31.2235, lng: 121.4453, from: 'here'});
  // Without a known position there are no distances on the cards.
  assert.equal(placesBlock({cards: CARDS, picks: [{n: 1, why: ''}], center: null, from: 'none'}).items[0].metres, undefined);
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
  const [scene, put] = pages[0].ops;
  assert.equal(scene.op, 'scene'); assert.equal(scene.lesson, true, 'cards wait for V to name them');
  assert.equal(put.block.t, 'places');
  assert.deepEqual(put.block.items.map(item => [item.h, item.img ?? null]), [['Near One', 'place:k1'], ['Near Three', null]]);
  // The writer was given numbered facts, not coordinates.
  assert.deepEqual(Object.keys(told[0].found[0]).sort(), ['metres', 'n', 'name', 'price', 'rating', 'walk']);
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
  assert.equal(callLink({phone: '+86 21 5555 0101'}, {app: true}), '', 'the App does not open tel: links yet');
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
  const amap = placesBlock({cards: CARDS, picks: [{n: 1, why: ''}], center: FOUND.center, from: 'here', datum: 'gcj02', map});
  assert.deepEqual(amap.map, map);
  assert.equal(placesBlock({cards: CARDS, picks: [{n: 1, why: ''}], center: FOUND.center, from: 'here', map}).map, undefined, 'Brave places: the sketch');
  assert.equal(placesBlock({cards: CARDS, picks: [{n: 1, why: ''}], center: FOUND.center, from: 'here', datum: 'gcj02', map: {key: map.key}}).map, undefined);
  const page = normalizeOp({op: 'put', block: amap});
  assert.deepEqual(page.block.map, map);
  assert.equal(normalizeOp({op: 'put', block: {...amap, map: {key: 'k"><script>', code: map.code}}}).block.map, undefined);
  assert.equal(normalizeOp({op: 'put', block: {...amap, datum: '', map}}).block.map, undefined);
});
