import test from 'node:test';
import assert from 'node:assert/strict';
import {createAmapSearch, createPlaceLookup, placeFromAmap, wgs84ToGcj02} from './amap.mjs';
import {distanceM} from './places.mjs';

// Made-up places and a made-up key (test material only).
const poi = (id, name, lng, lat, extra = {}) => ({id, name, location: `${lng},${lat}`, type: '餐饮服务;中餐厅;四川菜(川菜)', address: '示例路 1 号', distance: '', ...extra});
const fakeAmap = ({text = [], around = [[]]} = {}) => {
  const asked = [];
  let round = 0;
  const fetchImpl = async url => {
    const u = new URL(url); asked.push(u);
    const pois = u.pathname.endsWith('/place/text') ? text : around[Math.min(round++, around.length - 1)];
    return {ok: true, json: async () => ({status: '1', info: 'OK', pois})};
  };
  return {asked, fetchImpl};
};

test('wgs84ToGcj02: a phone position in Shanghai moves a few hundred metres; abroad it stays', () => {
  const phone = {lat: 31.2200, lng: 121.4700}, gcj = wgs84ToGcj02(phone);
  const moved = distanceM(phone, gcj);
  assert(moved > 300 && moved < 700, String(moved));
  assert(gcj.lng > phone.lng && gcj.lat < phone.lat);
  assert.deepEqual(wgs84ToGcj02({lat: 35.66, lng: 139.70}), {lat: 35.66, lng: 139.70});
});

test('placeFromAmap: name, rating, spend, today\'s hours, the first phone, an https photo, in GCJ-02', () => {
  const place = placeFromAmap(poi('A1', '示例川菜馆', 121.4745, 31.2204, {distance: '231', business: {rating: '4.6', cost: '127.00', opentime_today: '12:00-24:00', tel: '021-11112222;13900000000', tag: '水煮鱼,毛血旺'},
    photos: [{url: 'http://store.example.invalid/a.jpg'}]}), {now: Date.parse('2026-12-06T06:00:00Z')});
  assert.equal(place.name, '示例川菜馆'); assert.equal(place.datum, 'gcj02');
  assert.deepEqual(place.rating, {value: 4.6, of: 5, source: '高德'});
  assert.equal(place.price, '人均 ¥127'); assert.equal(place.phone, '021-11112222');
  assert.equal(place.picture, 'https://store.example.invalid/a.jpg'); assert.equal(place.metres, 231);
  assert.equal(place.hours.span, '12:00–00:00'); assert.equal(place.hours.open, true, '14:00 in Shanghai');
  assert.deepEqual(place.kinds, ['四川菜(川菜)', '水煮鱼', '毛血旺']);
  assert.equal(placeFromAmap(poi('B', '', 1, 1)), null);
});

test('a named place: located once with a text search, then the places around it; the place itself is not one of them', async () => {
  const {asked, fetchImpl} = fakeAmap({text: [poi('T', '示例广场', 121.4745, 31.2204)],
    around: [[poi('T', '示例广场', 121.4745, 31.2204), poi('A', '甲', 121.4750, 31.2210, {distance: '80'}), poi('B', '乙', 121.4760, 31.2200, {distance: '150'}), poi('C', '丙', 121.4700, 31.2190, {distance: '400'})]]});
  const amap = createAmapSearch({key: 'k-test', fetchImpl});
  const found = await amap.search({query: '川菜', near: '示例广场'});
  assert.equal(found.from, 'named'); assert.equal(found.anchor, '示例广场'); assert.equal(found.datum, 'gcj02');
  assert.deepEqual(found.places.map(place => place.name), ['甲', '乙', '丙']);
  assert.deepEqual(found.places.map(place => place.metres), [80, 150, 400]);
  assert.equal(asked[1].searchParams.get('location'), '121.474500,31.220400');
  assert.equal(asked[1].searchParams.get('keywords'), '川菜'); assert.equal(asked[1].searchParams.get('radius'), '3000');
  // The same name again is not looked up again.
  await amap.search({query: '火锅', near: '示例广场'});
  assert.equal(asked.filter(url => url.pathname.endsWith('/place/text')).length, 1);
});

test('near the caller: the phone\'s position converted; fewer than three within 3 km asks again, nearest within 15 km', async () => {
  const {asked, fetchImpl} = fakeAmap({around: [[poi('A', '甲', 121.48, 31.22)], [poi('A', '甲', 121.48, 31.22, {distance: '2900'}), poi('B', '乙', 121.50, 31.23, {distance: '5200'}), poi('C', '丙', 121.52, 31.24, {distance: '7100'})]]});
  const found = await createAmapSearch({key: 'k-test', fetchImpl}).search({query: '汉堡', here: {lat: 31.2200, lng: 121.4700}});
  assert.equal(found.from, 'here'); assert.equal(found.places.length, 3);
  const sent = asked[0].searchParams.get('location').split(',').map(Number), gcj = wgs84ToGcj02({lat: 31.22, lng: 121.47});
  assert(Math.abs(sent[0] - gcj.lng) < 1e-5 && Math.abs(sent[1] - gcj.lat) < 1e-5);
  assert.deepEqual([asked[1].searchParams.get('radius'), asked[1].searchParams.get('sortrule')], ['15000', 'distance']);
});

test('the lookup: Amap in China, Brave abroad and for a place Amap does not know; an Amap failure falls back', async () => {
  const brave = {available: true, calls: 0, async search() { this.calls++; return {places: [{name: 'Abroad'}], center: null, from: 'named'}; }};
  const inChina = ({lat}) => lat < 40;
  const known = createAmapSearch({key: 'k', fetchImpl: fakeAmap({text: [poi('T', '示例站', 121.4, 31.2)], around: [[poi('A', '甲', 121.4, 31.2), poi('B', '乙', 121.41, 31.2), poi('C', '丙', 121.42, 31.2)]]}).fetchImpl});
  assert.equal((await createPlaceLookup({amap: known, brave, inChina}).search({query: '川菜', near: '示例站'})).source, 'amap');
  const unknown = createAmapSearch({key: 'k', fetchImpl: fakeAmap({text: []}).fetchImpl});
  assert.equal((await createPlaceLookup({amap: unknown, brave, inChina}).search({query: 'ramen', near: 'Shibuya Station'})).source, 'brave');
  assert.equal((await createPlaceLookup({amap: known, brave, inChina}).search({query: 'ramen', here: {lat: 45, lng: 139}})).source, 'brave');
  const broken = createAmapSearch({key: 'k', fetchImpl: async () => ({ok: true, json: async () => ({status: '0', info: 'DAILY_QUERY_OVER_LIMIT'})})});
  assert.equal((await createPlaceLookup({amap: broken, brave, inChina}).search({query: '川菜', near: '示例站'})).source, 'brave');
  await assert.rejects(createPlaceLookup({amap: broken, inChina}).search({query: '川菜', near: '示例站'}), /DAILY_QUERY_OVER_LIMIT/u);
  // Without Brave, a place Amap does not know is nothing found, not an error.
  assert.deepEqual((await createPlaceLookup({amap: unknown, inChina}).search({query: '川菜', near: '无此地'})).places, []);
});

test('the lookup: no position and no place is nothing to look around, not a search of anywhere', async () => {
  const brave = {available: true, async search() { throw Error('should not be asked'); }};
  assert.deepEqual(await createPlaceLookup({brave}).search({query: '川菜', near: '', here: null}), {places: [], center: null, from: 'none'});
});

test('a place named again without its city is looked for in the city the call was about', async () => {
  const {asked, fetchImpl} = fakeAmap({text: [poi('T', '示例广场', 121.47, 31.22, {cityname: '上海市'})], around: [[poi('A', '甲', 121.471, 31.22, {cityname: '上海市'}), poi('B', '乙', 121.472, 31.22), poi('C', '丙', 121.473, 31.22)]]});
  const amap = createAmapSearch({key: 'k', fetchImpl});
  const first = await amap.search({query: '川菜', near: '上海示例广场'});
  assert.equal(first.city, '上海市');
  await amap.search({query: '汉堡', near: '示例广场', region: first.city});
  const texts = asked.filter(url => url.pathname.endsWith('/place/text'));
  assert.equal(texts[0].searchParams.get('region'), null);
  assert.equal(texts[1].searchParams.get('region'), '上海市');
});

test('too many requests this second: asked once more a little later, then the error stands', async () => {
  let calls = 0;
  const busy = async () => ({ok: true, json: async () => (++calls === 1 ? {status: '0', info: 'CUQPS_HAS_EXCEEDED_THE_LIMIT'} : {status: '1', pois: [poi('T', '示例站', 121.4, 31.2)]})});
  const found = await createAmapSearch({key: 'k', fetchImpl: busy}).search({query: '川菜', near: '示例站'});
  assert.equal(found.from, 'named'); assert(calls >= 2);
  const always = async () => ({ok: true, json: async () => ({status: '0', info: 'CUQPS_HAS_EXCEEDED_THE_LIMIT'})});
  await assert.rejects(createAmapSearch({key: 'k', fetchImpl: always}).search({query: '川菜', near: '示例站'}), /CUQPS/u);
});
