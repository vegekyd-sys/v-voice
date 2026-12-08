import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlaceSearch, distanceM, distanceWords, distinctPlaces, placeFromBrave, placesDigest, walkMinutes} from './places.mjs';

// Made-up places (test material only): names, numbers and addresses are invented.
const raw = (title, lat, lng, extra = {}) => ({id: `loc-${title}`, title, coordinates: [lat, lng], timezone: 'Asia/Shanghai', ...extra});
const CENTRE = {lat: 31.2235, lng: 121.4453};

test('a place is the lookup\'s facts only, with today\'s hours read in the place\'s own time zone', () => {
  // 2026-12-06 12:30 in Shanghai.
  const now = Date.parse('2026-12-06T04:30:00Z');
  const place = placeFromBrave(raw('Fixture Alley Kitchen', 31.2262, 121.4418, {
    rating: {ratingValue: 4.56, bestRating: 5, reviewCount: 128, is_tripadvisor: true}, price_range: '$$', contact: {telephone: '+86 21 5555 0101'},
    url: 'https://example.com/kitchen', thumbnail: {src: 'https://imgs.example.com/k.jpg'}, postal_address: {displayAddress: '1 Fixture Road'},
    opening_hours: {current_day: [{opens: '11:00', closes: '21:30'}]}, serves_cuisine: ['Shanghainese'], description: '<b>not markup</b>',
  }), {now});
  assert.equal(place.name, 'Fixture Alley Kitchen');
  assert.deepEqual(place.rating, {value: 4.6, of: 5, count: 128, source: 'Tripadvisor'});
  assert.deepEqual(place.hours, {span: '11:00–21:30', open: true});
  assert.equal(place.phone, '+86 21 5555 0101');
  assert.equal(place.picture, 'https://imgs.example.com/k.jpg');
  assert.equal(place.price, '$$');
  // Closed at 23:00 local; a span past midnight is open after its start.
  assert.equal(placeFromBrave(raw('A', 31.2, 121.4, {opening_hours: {current_day: [{opens: '11:00', closes: '21:30'}]}}), {now: Date.parse('2026-12-06T15:00:00Z')}).hours.open, false);
  assert.equal(placeFromBrave(raw('B', 31.2, 121.4, {opening_hours: {current_day: [{opens: '18:00', closes: '02:00'}]}}), {now: Date.parse('2026-12-06T16:30:00Z')}).hours.open, true);
  // Unusable records and unsafe links are dropped.
  assert.equal(placeFromBrave({title: 'No place'}), null);
  assert.equal(placeFromBrave(raw('C', 31.2, 121.4, {url: 'javascript:alert(1)', thumbnail: {src: 'http://insecure.example/x.jpg'}})).site, undefined);
});

test('distances: metres between two points and minutes on foot', () => {
  assert.equal(distanceM(CENTRE, CENTRE), 0);
  const d = distanceM(CENTRE, {lat: 31.2262, lng: 121.4418});
  assert(d > 400 && d < 480, String(d));
  assert.equal(walkMinutes(450), 8);
  assert.equal(walkMinutes(10), 1);
  assert.equal(distanceWords(450), '450 米（步行约 8 分钟）');
  assert.equal(distanceWords(1600), '1.6 公里（步行约 28 分钟）');
  assert.equal(distanceWords(5200), '5.2 公里', 'too far to walk: only how far (12-08: "走九十五分钟" for a place 5 km off)');
  assert.equal(distanceWords(23400), '23 公里');
});

test('the same place listed twice is kept once', () => {
  const a = {name: 'Fixture Noodle Bar', lat: 31.2, lng: 121.4}, b = {name: 'Fixture Noodle Bar (Branch)', lat: 31.20018, lng: 121.4}, c = {name: 'Another One', lat: 31.21, lng: 121.41};
  assert.deepEqual(distinctPlaces([a, b, c]).map(place => place.name), ['Fixture Noodle Bar', 'Another One']);
});

test('the lookup: near the caller it sends the position, near a named place it looks that place up too and measures from it', async () => {
  const asked = [];
  const fetchImpl = async (url, {headers}) => {
    const q = new URL(url).searchParams.get('q');
    asked.push({q, lat: headers['x-loc-lat'] ?? null, locals: new URL(url).searchParams.get('result_filter') === 'locations'});
    // A landmark is found by an ordinary search, in its answer box.
    if (q === 'Fixture Temple') return {ok: true, json: async () => ({infobox: {results: [{subtype: 'location', title: 'Fixture Temple', coordinates: [31.2235, 121.4453]}]}})};
    const results = [raw('Near One', 31.2262, 121.4418), raw('Far Branch', 39.9, 116.4), raw('Across Town', 31.19, 121.37), raw('Near Two', 31.2201, 121.4502), raw('Near Three', 31.2251, 121.4468)];
    return {ok: true, json: async () => ({locations: {results}})};
  };
  const search = createPlaceSearch({braveKey: 'fixture', fetchImpl});
  const near = await search.search({query: 'noodles', here: CENTRE});
  assert.deepEqual(asked, [{q: 'noodles', lat: '31.22350', locals: true}]);
  assert.equal(near.from, 'here');
  assert.deepEqual(near.places.map(place => place.name), ['Near One', 'Near Two', 'Near Three'], 'the far-off branch and the one across town are not "near" when a few are close');
  assert(near.places.every(place => Number.isFinite(place.metres)));
  asked.length = 0;
  const named = await search.search({query: 'noodles', near: 'Fixture Temple'});
  assert.deepEqual(asked.map(item => item.q).sort(), ['Fixture Temple', 'noodles near Fixture Temple']);
  assert(asked.every(item => item.lat === null), 'no position is sent for a named place');
  assert.equal(asked.find(item => item.q === 'Fixture Temple').locals, false);
  assert.equal(named.from, 'named');
  assert.equal(named.anchor, 'Fixture Temple');
  assert(named.places[0].metres < 1000);
  // Nowhere given: no distances at all.
  const none = await createPlaceSearch({braveKey: 'fixture', fetchImpl}).search({query: 'noodles'});
  assert.equal(none.from, 'none');
  assert(none.places.every(place => place.metres === undefined));
  await assert.rejects(search.search({query: ' '}), /没有搜索词/u);
});

test('the voice model is told the cards as numbered on the screen, with only the facts the lookup had', () => {
  const digest = placesDigest([{name: 'Near One', metres: 450, rating: {value: 4.6, count: 12}, price: '$$', hours: {span: '11:00–21:30', open: false}, phone: '+86 21 5555 0101'}, {name: 'Near Two'}]);
  assert.equal(digest, '1. Near One；450 米（步行约 8 分钟）；评分 4.6（12 条）；价位 $$；今天 11:00–21:30，现在没开；电话 +86 21 5555 0101\n2. Near Two');
  assert.equal(placesDigest([{name: '示例烤肉', metres: 710}], {anchor: '浦东新区'}), '1. 示例烤肉；离浦东新区 710 米（步行约 12 分钟）', 'measured from a named place, it says so');
});
