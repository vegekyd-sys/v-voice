import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, chmod, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMapToolSearch, createPlaceLookup, routeFromMap} from '../realtime-direct-tools/place-lookup.mjs';
import {recommendPlaces, showRoute, routeFacts} from '../realtime-direct-tools/places-call.mjs';
import {placeFromBrave} from '../realtime-direct-tools/places.mjs';
import {createPlaceRecommender, createPlaceShelf, placeBlocks, routeBlock} from './board-places.mjs';
import {normalizeOp, sceneDigest} from './board-scene.mjs';
import {distanceLabel, googleDetailLink, routeLink, callLink} from './place-links.mjs';
import {googleViewport, spreadPins} from './google-viewport.mjs';
import {boardGoogleMap, boardMapRequest} from './board-google-map.mjs';

const here = {lat: 35.681236, lng: 139.767125};
const store = n => ({id: '01bcde23456' + n, name: '駅前 # ' + n, googlePlaceId: 'ChIJ_fixture_' + n,
  lat: 35.68 + n * .001, lng: 139.77, metres: 160, utcOffsetMinutes: 540, rating: {value: 4.6, count: 7}, price: '1000–2000 日元',
  phone: '+81 3-1234-0000', address: 'Tokyo, 日本', hours: {span: '11:00–22:00', open: false},
  attributions: ['Local fixture'], detail: 'https://invalid.example/detail', navigate: 'https://invalid.example/route'});
const raw = {source: 'google', datum: 'wgs84', ok: true, from: 'here', city: '東京', center: here, places: [store(1), store(2)]};
const answer = found => ({ok: true, output: {details: {structuredContent: found}}});
const put = block => normalizeOp({op: 'put', block})?.block;
const dummyMap = {key: 'a'.repeat(32), code: 'b'.repeat(32)};

test('call → v_map → writer → board → second branch by ID → exact Google walking directions', async () => {
  const pages = [], requests = [], events = [], notes = [];
  const recommender = createPlaceRecommender({director: {page: (_id, ops) => pages.push(ops.map(op => op.block).filter(Boolean))},
    now: () => Date.parse('2026-04-01T15:30:00Z'), map: dummyMap,
    complete: async function* ({messages}) {
      const data = JSON.parse(messages[1].content);
      assert.match(data.now, /2026-04-02 00:30（目的地当地时间）/u);
      assert.equal(data.found[0].distance, '直线距离 160 米');
      assert.equal(data.found[0].price, '1000–2000 日元');
      assert.doesNotMatch(JSON.stringify(data), /35\.68|139\.76|googlePlaceId|invalid\.example/u);
      yield '{"title":"附近的拉面店","say":["先看駅前 # 2。","还有駅前 # 1。"],"picks":[{"n":2},{"n":1}]}';
    }});
  const invoke = async (name, args) => {
    assert.equal(name, 'v_map'); assert.equal(args.details, true);
    requests.push(args);
    if (args.action === 'find') return answer(raw);
    return answer({...raw, route: {mode: 'walking', from: {...here, name: '你的位置', googlePlaceId: 'ChIJ_leak'},
      to: store(1), metres: 540, seconds: 420, steps: [{text: '向东'}], line: '_p~iF~ps|U_ulLnnqC', open: 'https://invalid.example/route'}});
  };
  const common = {owner: 'japan', places: {recommender, search: createPlaceLookup({map: createMapToolSearch()})}, invoke,
    location: {request: async () => ({ok: true, location: {latitude: here.lat, longitude: here.lng}})},
    bridge: {beginBackgroundTool() {}, completeBackgroundTool() {}, updateTerminalContext: text => notes.push(text)},
    audit: event => events.push(event), record: event => events.push(event)};
  const reply = await recommendPlaces({...common, call: {callId: 'test', args: {want: '吃饭', query: 'ラーメン', near: 'here'}}});
  assert.deepEqual(reply, {placesDelivered: true, cards: 2});
  assert.deepEqual(requests[0].at, here);
  const [map, cards] = pages[0];
  const followUp = sceneDigest({title: '东京', focus: '', blocks: [map, cards], pending: null});
  assert.deepEqual(followUp.blocks[0].spots[0], {id: 'L2', h: store(2).name});
  assert.doesNotMatch(JSON.stringify(followUp), /35\.68|139\.76|mapRef|googlePlaceId|lat"|lng"|phone|rating/u);
  assert.equal(map.datum, 'wgs84'); assert.equal(map.map, undefined); assert.match(map.mapRef, /^gmap:/u);
  assert.deepEqual(map.spots.map(p => p.googlePlaceId), [store(2).googlePlaceId, store(1).googlePlaceId]);
  assert.equal(cards.items[1].rating.source, 'Google Maps'); assert.equal(cards.items[1].rating.count, 7);
  assert.deepEqual(cards.items[0].attributions, ['Local fixture']);
  assert.equal(distanceLabel(cards.items[0].metres, cards.items[0]), '直线距离 160 m');
  assert.match(notes[0], /直线距离 160 米/u);
  assert.doesNotMatch(notes[0], /步行约 3 分钟/u);
  assert.equal(callLink(cards.items[0]), 'tel:+81312340000');
  const detail = new URL(googleDetailLink(cards.items[1]));
  assert.equal(detail.hostname, 'www.google.com'); assert.equal(detail.searchParams.get('query_place_id'), store(1).googlePlaceId);
  assert.equal(new URL(routeLink(cards.items[1], {iphone: true})).searchParams.get('destination_place_id'), store(1).googlePlaceId);
  const way = await showRoute({...common, call: {args: {to: cards.items[1].h, mode: 'walking'}}});
  assert.equal(requests[1].to, store(1).id);
  assert.equal(requests[1].region, '東京');
  const preview = () => recommender.shelf.preview('japan', map, 1);
  assert.equal(await recommender.shelf.preview('another', map, 1), null);
  assert.equal(await recommender.shelf.preview('japan', map, 2), null);
  const [first, repeat] = await Promise.all([preview(), preview()]);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].to, store(1).id);
  assert.equal(requests[2].mode, 'walking');
  assert.deepEqual(requests[2].at, here);
  assert.equal(first, repeat);
  assert.equal(first.spot, 'L1');
  assert.equal(first.line.length, 2);
  assert.equal(new URL(first.open).searchParams.has('origin'), false);
  const base = googleViewport(map), painted = googleViewport(map, -1, first.line);
  assert.deepEqual({...painted, line: []}, base);
  assert.equal(painted.line.length, 2);
  assert.equal(await recommender.shelf.preview('japan', map, 0), null); // mismatched Google ID
  recommender.forget('japan');
  assert.equal(await preview(), null);
  const path = pages[1][0], link = new URL(path.route.open);
  assert.match(way.route, /Google Maps.*步行 540 米，约 7 分钟/u); assert.equal(path.route.line.length, 2);
  assert.equal(link.searchParams.get('destination_place_id'), store(1).googlePlaceId);
  assert.equal(link.searchParams.get('travelmode'), 'walking');
  assert.equal(link.searchParams.has('origin'), false);
  assert.doesNotMatch(JSON.stringify([notes, events, way, path.route.open]), /35\.681236|139\.767125|ChIJ_leak|invalid\.example|amap\.com/u);
  assert.doesNotMatch(JSON.stringify(pages), /invalid\.example|aaaaaaaaaaaa/u);
});

test('a transit-only follow-up preserves a recent real route for exactly this trip and call', async () => {
  const screens = [];
  let clock = 100;
  const recommender = createPlaceRecommender({now: () => clock, director: {page: (_, ops) => screens.push(ops[1].block)}});
  const trip = async (mode, {owner = 'jp', from = store(1), to = store(2)} = {}) => showRoute({
    owner, call: {args: {mode, from: from.name, to: to.name}}, places: {recommender, search: createMapToolSearch()},
    invoke: async () => answer({...raw, from: 'named', route: {mode, from, to, ...(mode === 'transit' ? {linkOnly: true}
      : {metres: 4300, seconds: 720, line: '_p~iF~ps|U_ulLnnqC'})}}),
  });
  await trip('driving');
  const answerText = await trip('transit');
  assert.match(answerText.route, /时间只适用于开车/u);
  const {route} = screens.at(-1);
  assert.equal(route.mode, 'driving');
  assert.deepEqual(route.line, screens[0].route.line);
  assert.equal(new URL(route.alternateOpen).searchParams.get('travelmode'), 'transit');
  assert.equal(new URL(route.open).searchParams.get('travelmode'), 'driving');
  for (const options of [{owner: 'different'}, {from: store(3)}, {to: store(3)}, {from: {...store(1), lat: 35.5}}]) {
    await trip('transit', options);
    assert.equal(screens.at(-1).route.linkOnly, true);
  }
  clock += 300001;
  await trip('transit');
  assert.equal(screens.at(-1).route.linkOnly, true);
  await trip('walking');
  recommender.forget('jp');
  await trip('transit');
  assert.equal(screens.at(-1).route.linkOnly, true);
});

test('preview uses the named origin, chooses driving beyond 3 km, and retries a failed lookup', async () => {
  const shelf = createPlaceShelf(), search = createMapToolSearch();
  const found = await search.search({query: 'x', near: '東京', invoke: async () => answer({...raw, from: 'named', center: {lat: 35.72, lng: 139.77}})});
  let count = 0;
  const ids = shelf.remember('one', found, async ({to, mode}) => {
    if (++count === 1) throw Error('temporarily unavailable');
    assert.equal(to, store(1).id);
    return {source: 'google', to: store(1), mode, line: [[139.77, 35.72], [139.77, 35.681]], metres: 5000, seconds: 900};
  });
  const block = normalizeOp(shelf.expand('one', {op: 'put', block: {id: 'm', t: 'map', of: ids}})).block;
  assert.equal(await shelf.preview('one', block, 0), null);
  const way = await shelf.preview('one', block, 0);
  assert.equal(way.mode, 'driving');
  assert.equal(new URL(way.open).searchParams.get('origin'), '35.72,139.77');
  assert.equal(count, 2);
});

test('named Japan transit can be link only, stays transit and never claims an ETA', () => {
  const route = routeFromMap({mode: 'transit', from: store(1), to: store(2), linkOnly: true, open: 'https://invalid.example/'}, {google: true});
  const block = put(routeBlock(route, {map: dummyMap})), link = new URL(block.route.open);
  assert.equal(block.route.linkOnly, true); assert.equal(block.route.metres, undefined); assert.deepEqual(block.route.line, []);
  assert.equal(link.searchParams.get('origin_place_id'), store(1).googlePlaceId);
  assert.equal(link.searchParams.get('destination_place_id'), store(2).googlePlaceId);
  assert.equal(link.searchParams.get('travelmode'), 'transit');
  assert.doesNotMatch(routeFacts(route), /高德|分钟|开车|NaN/u);
  assert.equal(put({...block, route: {...block.route, open: 'https://invalid.example/'}}).route, undefined);
  assert.equal(put({...block, route: {...block.route, open: block.route.open.replace(store(2).googlePlaceId, 'ChIJ_other_id')}}).route, undefined);
  const other = routeFromMap({mode: 'driving', from: store(1), to: store(2), asked: 'transit', metres: 8420, seconds: 900}, {google: true});
  assert.equal(new URL(put(routeBlock(other)).route.alternateOpen).searchParams.get('travelmode'), 'transit');
  assert.match(routeFacts(other), /时间只适用于开车/u);
});

test('re-drawing the shelf keeps Google IDs. Never mix coordinate systems or fall back to a different provider by accident', async () => {
  const shelf = createPlaceShelf({map: dummyMap}), map = createMapToolSearch();
  await assert.rejects(map.search({query: 'x', near: '東京', invoke: async () => answer({...raw, datum: 'gcj02'})}), /unknown coordinates/u);
  const search = await map.search({query: 'x', near: '東京', invoke: async () => answer(raw)});
  const ids = shelf.remember('call', search);
  const expand = (t, of) => shelf.expand('call', {op: 'put', block: {id: 'places', t, of}});
  assert.equal(normalizeOp(expand('places', ids)).block.items[0].googlePlaceId, store(1).googlePlaceId);
  const redrawn = normalizeOp(expand('map', ids)).block;
  assert.match(redrawn.mapRef, /^gmap:/u); assert.equal(redrawn.map, undefined);
  const [lid] = shelf.remember('call', {datum: 'gcj02', center: {lat: 31.2, lng: 121.4}, from: 'here', places: [{key: 'id', name: '本地店', lat: 31.23, lng: 121.42}]});
  assert.equal(expand('map', [lid, ids[1]]), null);
  assert.equal(put({...redrawn, datum: 'gcj02', map: dummyMap}), undefined);
  assert.equal(normalizeOp(expand('map', ids)).block.here, undefined);
  assert.equal(normalizeOp(expand('map', [lid])).block.map.key, dummyMap.key);
  assert.equal(shelf.idOf('other-call', store(1).name), '');
});

test('projection fits pins, caller and route, respects the date line and supports only named spot zooms', () => {
  const block = {spots: [{lat: 25.1, lng: 179.99}, {lat: 25.13, lng: -179.97}], here: {lat: 25.10, lng: 179.98},
    route: {line: [[179.98, 25.12], [-179.97, 25.15]]}};
  const v = googleViewport(block);
  assert.ok(v.zoom > 9 && Math.abs(Number(v.center.split(',')[1])) > 179);
  for (const p of [v.here, ...v.pins, ...v.line]) assert.ok(p.x >= 32 && p.x <= v.width - 32 && p.y >= 48 && p.y <= v.height - 48);
  const zoom = googleViewport({spots: block.spots}, 1);
  assert.equal(zoom.zoom, 18); assert.equal(zoom.pins[1].x, zoom.width / 2); assert.equal(zoom.pins[1].y, zoom.height / 2);
  const map = put(routeBlock(routeFromMap({from: store(1), to: store(2), mode: 'transit', linkOnly: true}, {google: true})));
  const pages = [{blocks: [map]}];
  assert.equal(boardMapRequest(map.mapRef + ':1', pages), null);
  assert.equal(boardMapRequest(map.mapRef, pages).focus, -1);
});

test('the server map key stays in the request. No key, no private file mode, invalid MIME, oversized or failed upstream returns no image', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'google-places-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const keyFile = join(dir, 'test-key'), req = {block: {spots: [store(1)]}, focus: -1};
  let calls = 0, status = 'ok';
  const fetchImpl = async (url, options) => {
    calls++;
    const u = new URL(url);
    assert.equal(u.origin, 'https://maps.googleapis.com');
    assert.equal(u.searchParams.get('key'), 'test-server-only');
    assert.equal(u.searchParams.get('size'), '400x240'); assert.equal(u.searchParams.get('scale'), '2');
    assert.equal(options.redirect, 'error');
    if (status === 'error') throw Error(url);
    return new Response(new Uint8Array(status === 'large' ? 1440000 : 20), {headers: {'content-type': status === 'bad' ? 'text/html' : 'image/png'}});
  };
  const ask = () => boardGoogleMap(req, {keyFile, fetchImpl});
  assert.equal(await ask(), null);
  await writeFile(keyFile, 'test-server-only', {mode: 0o644});
  assert.equal(await ask(), null); assert.equal(calls, 0);
  await chmod(keyFile, 0o600);
  assert.deepEqual(await ask(), {type: 'image/png', bytes: Buffer.alloc(20)});
  for (status of ['bad', 'large', 'error']) assert.equal(await ask(), null);
  assert.equal(calls, 4);
});

test('shops sharing a station stay individually selectable without moving the underlying points or covering Google credits', () => {
  const frame = googleViewport({spots: Array(8).fill(here), here});
  const pins = spreadPins(frame);
  assert.equal(pins.length, 8);
  pins.forEach((p, i) => {
    assert.deepEqual(p.anchor, frame.pins[i]);
    assert.ok(p.y <= frame.height - 48 && p.x >= 24 && p.x <= frame.width - 24);
    assert.ok(Math.hypot(p.x - frame.here.x, p.y - frame.here.y) >= 36);
    for (const other of pins.slice(0, i)) assert.ok(Math.hypot(p.x - other.x, p.y - other.y) >= 48);
  });
});

test('a fallback lookup in Fukuoka or Hong Kong still opens Google navigation. Mainland fallback stays WGS84 for Amap', () => {
  for (const [lat, lng, timezone, provider] of [[33.59, 130.4, 'Asia/Tokyo', 'google'], [22.32, 114.17, 'Asia/Hong_Kong', 'google'], [31.23, 121.47, 'Asia/Shanghai', 'amap']]) {
    const card = placeFromBrave({title: 'Fixture', coordinates: [lat, lng], timezone});
    const place = put(placeBlocks({cards: [card], picks: [{n: 1}], from: 'none'}).places).items[0];
    assert.equal(new URL(routeLink(place)).hostname, provider === 'amap' ? 'uri.amap.com' : 'www.google.com');
    if (provider === 'amap') assert.match(routeLink(place), /coordinate=wgs84/u);
  }
});
