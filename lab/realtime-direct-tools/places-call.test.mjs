import test from 'node:test';
import assert from 'node:assert/strict';
import {recommendPlaces, showRoute, routeFacts, PLACES_ROUTING, PLACES_FOLLOW_UP} from './places-call.mjs';

// Made-up places (test material only).
const bridgeFor = log => ({beginBackgroundTool: (id, q) => log.push(['begin', id, q]), completeBackgroundTool: (id, result, options) => log.push(['complete', id, result, options]), sendUserMessage: text => log.push(['user', text]), updateTerminalContext: (text, previous, options) => log.push(['note', text, options.notice])});
const CARD = {key: 'k1', name: 'Near One', lat: 31.2262, lng: 121.4418, metres: 450, price: '$$'};

test('"here": the phone is asked once, the position goes to the lookup, and V says the script with the cards behind it', async () => {
  const log = [], searched = [], audited = [];
  const location = {request: async () => ({ok: true, location: {latitude: 31.2235, longitude: 121.4453}})};
  const places = {search: {search: async args => { searched.push(args); return {places: [CARD], center: args.here, from: 'here'}; }},
    recommender: {hold() {}, recommend: async ({found}) => ({say: 'Near One 走八分钟。', cards: found.places})}};
  const invoke = async () => ({});
  const result = await recommendPlaces({call: {callId: 'c1', args: {want: '附近好吃的', query: 'noodles', near: 'here'}}, owner: 'call', bridge: bridgeFor(log), location, places, invoke, audit: event => audited.push(event)});
  assert.deepEqual(result, {placesDelivered: true, cards: 1});
  assert.deepEqual(searched[0], {query: 'noodles', near: '', here: {lat: 31.2235, lng: 121.4453}, region: '', invoke, signal: undefined}, 'the call\'s own Gateway goes with the lookup (the map tool is called through it)');
  const [, id, delivered, options] = log.find(entry => entry[0] === 'complete');
  assert.equal(id, 'c1');
  assert.equal(options.spokenText, 'Near One 走八分钟。', 'V says only the script');
  assert.equal(options.script, true, 'read as written, as a lesson is: the cards light up with its sentences (GPT Live and Gemini otherwise retell it)');
  assert.match(delivered.result, /1\. Near One；450 米/u, 'the model has the cards as numbered on the screen');
  // ...and as a standing note, which a cut-in does not trim away, sent before V starts reading.
  const note = log.findIndex(entry => entry[0] === 'note');
  assert.match(log[note][1], /1\. Near One；450 米/u); assert.equal(log[note][2], '屏幕地点卡通知');
  assert(note < log.findIndex(entry => entry[0] === 'complete'));
  // What to do next (a card's question answered, another batch asked for, a booking handed over) comes with the cards,
  // in the result and the standing note, not in every call's instructions.
  assert(delivered.result.includes(PLACES_FOLLOW_UP) && log[note][1].includes(PLACES_FOLLOW_UP));
  assert(PLACES_ROUTING.length < 140, 'the instructions keep one short line (a longer setup made Gemini slower, 12-06)');
  // Where the caller is is not in the call's record.
  assert.equal(audited[0].located, 'ok');
  assert(!JSON.stringify(audited).includes('31.22'));
});

test('a named place: the phone is not asked; no phone location: looked up without one, and said so', async () => {
  let asked = 0;
  const searched = [];
  const places = {search: {search: async args => { searched.push(args); return {places: [], center: null, from: 'none'}; }},
    recommender: {hold() {}, recommend: async () => ({say: '附近没查到，你想换个地方吗？', cards: []})}};
  await recommendPlaces({call: {callId: 'c2', args: {want: 'x', query: 'hotel', near: 'Fixture Station'}}, owner: 'call', bridge: bridgeFor([]), location: {request: async () => { asked++; return {ok: false}; }}, places});
  assert.equal(asked, 0);
  assert.deepEqual(searched[0].near, 'Fixture Station');
  const audited = [];
  await recommendPlaces({call: {callId: 'c3', args: {want: 'x', query: 'hotel', near: 'here'}}, owner: 'call', bridge: bridgeFor([]), location: null, places, audit: event => audited.push(event)});
  assert.equal(audited[0].located, 'unavailable');
  assert.equal(searched[1].here, null);
});

test('no script: the hand-over is cancelled and the model told to say it found nothing, not to invent', async () => {
  const log = [];
  const places = {search: {search: async () => { throw Error('place search HTTP 429'); }}, recommender: {hold() {}, recommend: async () => null}};
  const result = await recommendPlaces({call: {callId: 'c4', args: {want: '附近咖啡', query: 'coffee', near: 'here'}}, owner: 'call', bridge: bridgeFor(log), location: null, places, ask: '附近有咖啡吗'});
  assert.deepEqual(result, {placesDelivered: false});
  assert.deepEqual(log.find(entry => entry[0] === 'complete')[2], {cancelled: true});
  assert.match(log.find(entry => entry[0] === 'user')[1], /不要编店名/u);
  // A turn that moved on gets nothing.
  const late = [];
  const stale = await recommendPlaces({call: {callId: 'c5', args: {want: 'x', query: 'coffee', near: 'here'}}, owner: 'call', bridge: bridgeFor(late), location: null,
    places: {search: {search: async () => ({places: [CARD], center: null, from: 'none'})}, recommender: {hold() {}, recommend: async () => ({say: 'x', cards: [CARD]})}}, live: () => false});
  assert.equal(stale.stale, true);
  assert(!late.some(entry => entry[0] === 'complete'));
});

test('the map looked and found nothing for the word: a model that acts on a note chooses again (search, a kind, or a question); a speech-only model hears the writer, told the word', async () => {
  const log = [], audited = [];
  let wrote = 0, released = 0;
  const places = {search: {search: async () => ({places: [], center: {lat: 31.2, lng: 121.4}, from: 'named', anchor: '示例广场'})},
    recommender: {hold() {}, release() { released++; }, recommend: async () => { wrote++; return {say: '没查到', cards: []}; }}};
  const result = await recommendPlaces({call: {callId: 'c6', args: {want: '明天轻松逛逛', query: '适合逛的去处', near: '示例广场'}}, owner: 'call', bridge: bridgeFor(log), location: null, places, ask: '明天去哪玩', retell: true, audit: event => audited.push(event)});
  assert.deepEqual(result, {placesDelivered: false, empty: true});
  assert.equal(wrote, 0, 'the writer does not answer a wish with "nothing found"'); assert.equal(released, 1);
  assert.deepEqual(log.find(entry => entry[0] === 'complete')[2], {cancelled: true});
  const note = log.find(entry => entry[0] === 'user')[1];
  assert.match(note, /示例广场按「适合逛的去处」一家也没找到/u); assert.match(note, /web_search/u); assert.match(note, /不要编店名/u); assert.match(note, /明天去哪玩/u);
  assert(audited.some(event => event.type === 'places.empty' && event.from === 'named'));
  // SeedRealtime and SeedDuplex never answer a text note: the writer says it, with the search word it was looked for by.
  const asked = [], spoken = [];
  const speechOnly = await recommendPlaces({call: {callId: 'c9', args: {want: '明天轻松逛逛', query: '适合逛的去处', near: '示例广场'}}, owner: 'call', bridge: bridgeFor(spoken), location: null,
    places: {...places, recommender: {...places.recommender, recommend: async args => { asked.push(args); return {say: '地图上按这个找不到具体的店，要不我上网查查？', cards: []}; }}}, audit: event => audited.push(event)});
  assert.equal(speechOnly.placesDelivered, true); assert.equal(asked[0].query, '适合逛的去处');
  assert(!spoken.some(entry => entry[0] === 'user'), 'no note a speech-only model would never answer');
  assert(audited.some(event => event.type === 'places.empty' && event.retell === false));
  // Where the map could not look (no position, a place it does not know), the writer still asks back.
  await recommendPlaces({call: {callId: 'c7', args: {want: 'x', query: '咖啡', near: 'here'}}, owner: 'call', bridge: bridgeFor([]), location: null,
    places: {...places, search: {search: async () => ({places: [], center: null, from: 'here'})}}});
  await recommendPlaces({call: {callId: 'c8', args: {want: 'x', query: '咖啡', near: '某地'}}, owner: 'call', bridge: bridgeFor([]), location: null,
    places: {...places, search: {search: async () => ({places: [], center: null, from: 'none'})}}});
  assert.equal(wrote, 2);
});

test('the web is asked beside the map: a named place at once, near the caller only when the map found few close by; the writer gets what it found', async () => {
  const searchedWeb = [], audited = [], wrote = [];
  const research = async (words, signal) => { searchedWeb.push({words, signal}); return '示例展览 正在办，12 月 20 日截止'; };
  const recommender = {hold() {}, release() {}, recommend: async args => { wrote.push(args); return {say: '新天地这边，示例展览在办。想去哪个？', cards: []}; }};
  // A named place: the search goes out with the map lookup, by the place and the caller's wish.
  let lookups = 0;
  const named = await recommendPlaces({call: {callId: 'r1', args: {want: '轻松逛逛', query: '休闲去处', near: '示例广场'}}, owner: 'call', bridge: bridgeFor([]), location: null, research,
    places: {search: {search: async () => { lookups++; assert.equal(searchedWeb.length, 1, 'asked before the map answered'); return {places: [{...CARD, metres: 9000}], center: {lat: 31.2, lng: 121.4}, from: 'named', anchor: '示例广场'}; }}, recommender}, audit: event => audited.push(event)});
  assert.equal(lookups, 1); assert.equal(searchedWeb[0].words, '示例广场 轻松逛逛'); assert(searchedWeb[0].signal, 'the search has a time limit');
  assert.equal(wrote[0].reference, '示例展览 正在办，12 月 20 日截止'); assert.equal(named.placesDelivered, true);
  assert(audited.some(event => event.type === 'places.research' && event.ok && event.chars > 0));
  // An empty lookup with a reference: even a model that acts on notes hears the writer, who recommends from the web.
  const log = [];
  const empty = await recommendPlaces({call: {callId: 'r2', args: {want: '轻松逛逛', query: '适合逛的去处', near: '示例广场'}}, owner: 'call', bridge: bridgeFor(log), location: null, research, retell: true,
    places: {search: {search: async () => ({places: [], center: {lat: 31.2, lng: 121.4}, from: 'named', anchor: '示例广场'})}, recommender}, audit: event => audited.push(event)});
  assert.equal(empty.placesDelivered, true); assert(!log.some(entry => entry[0] === 'user'));
  assert(audited.some(event => event.type === 'places.empty' && event.reference === true));
  // Near the caller: plenty close by, no search; few close by, the city the map named is searched.
  const here = {request: async () => ({ok: true, location: {latitude: 31.2, longitude: 121.4}})};
  const near = places => recommendPlaces({call: {callId: 'r3', args: {want: '附近好玩的', query: '景点', near: 'here'}}, owner: 'call', bridge: bridgeFor([]), location: here, research, places: {search: {search: async () => places}, recommender}});
  searchedWeb.length = 0;
  await near({places: [CARD, {...CARD, key: 'k2'}, {...CARD, key: 'k3'}], center: {lat: 31.2, lng: 121.4}, from: 'here', city: '示例市'});
  assert.equal(searchedWeb.length, 0, 'three places within 3 km: the map answers alone');
  await near({places: [CARD, {...CARD, key: 'k2', metres: 8000}], center: {lat: 31.2, lng: 121.4}, from: 'here', city: '示例市'});
  assert.equal(searchedWeb[0].words, '示例市 附近好玩的');
  // Once the call's city is known, the search near the caller goes out with the lookup, not after it.
  searchedWeb.length = 0;
  await recommendPlaces({call: {callId: 'r5', args: {want: '附近好玩的', query: '景点', near: 'here'}}, owner: 'call', bridge: bridgeFor([]), location: here, research, recommender,
    places: {search: {search: async () => { assert.equal(searchedWeb.length, 1, 'asked before the map answered'); return {places: [CARD], center: {lat: 31.2, lng: 121.4}, from: 'here', city: '示例市'}; }}, recommender}});
  // The map found plenty: it answers alone, and nothing waits for the web.
  wrote.length = 0;
  const slow = async (words, signal) => new Promise(done => { const timer = setTimeout(done, 400, 'late'); signal.addEventListener('abort', () => clearTimeout(timer)); });
  const before = Date.now();
  await recommendPlaces({call: {callId: 'r6', args: {want: '火锅', query: '火锅', near: '示例广场'}}, owner: 'other', bridge: bridgeFor([]), location: null, research: slow,
    places: {search: {search: async () => ({places: [CARD, {...CARD, key: 'k2'}, {...CARD, key: 'k3'}], center: null, from: 'named', anchor: '示例广场'})}, recommender}});
  assert.equal(wrote[0].reference, ''); assert(Date.now() - before < 300, 'the map\'s answer is not held for the web');
  // The map found little: the same search is waited for.
  wrote.length = 0;
  await recommendPlaces({call: {callId: 'r7', args: {want: '逛逛', query: '去处', near: '示例广场'}}, owner: 'other', bridge: bridgeFor([]), location: null, research: slow,
    places: {search: {search: async () => ({places: [], center: null, from: 'named', anchor: '示例广场'})}, recommender}});
  assert.equal(wrote[0].reference, 'late');
  // No web search in this call, or a search that fails: the map and the writer as before, with no reference.
  wrote.length = 0;
  await recommendPlaces({call: {callId: 'r4', args: {want: 'x', query: '咖啡', near: '示例广场'}}, owner: 'call', bridge: bridgeFor([]), location: null, research: async () => { throw Error('down'); },
    places: {search: {search: async () => ({places: [CARD], center: null, from: 'named', anchor: '示例广场'})}, recommender}});
  assert.equal(wrote[0].reference, '');
});

const WAY = {mode: 'transit', asked: 'walking', metres: 5200, seconds: 1980, from: {name: '我的位置', lat: 31.22, lng: 121.47}, to: {name: '示例公园', lat: 31.25, lng: 121.50},
  steps: ['步行 300 米', '乘示例线，甲站上车，乙站下车（4 站）'], line: [[121.47, 31.22], [121.5, 31.25]], open: 'https://uri.amap.com/navigation?to=x'};

test('show_route from where the caller is: the phone asked once, a place on the screen by its id, the way drawn, the facts for the model to say', async () => {
  const asked = [], shown = [], records = [];
  const places = {search: {route: async request => { asked.push(request); return {route: WAY, via: 'relay'}; }},
    recommender: {shelf: {idOf: (owner, name) => name === '示例公园' ? 'a1b2c3d4e5f6' : ''}, showRoute: value => shown.push(value)}};
  const location = {request: async () => ({ok: true, location: {latitude: 31.2, longitude: 121.4}})};
  const result = await showRoute({call: {args: {to: '示例公园'}}, owner: 'call', location, places, invoke: async () => ({}), record: event => records.push(event)});
  assert.equal(asked[0].to, 'a1b2c3d4e5f6'); assert.deepEqual(asked[0].here, {lat: 31.2, lng: 121.4}); assert.equal(asked[0].from, '');
  assert.equal(shown[0].fromCaller, true); assert.equal(shown[0].route, WAY);
  assert.match(result.route, /公交地铁 5\.2 公里，约 33 分钟/u); assert.match(result.route, /没有步行的路线/u); assert.match(result.route, /乘示例线/u);
  assert.deepEqual(records[0], {type: 'board.route', voiceSessionId: 'call', located: 'ok', ok: true, mode: 'transit', metres: 5200, seconds: 1980, via: 'relay', ms: records[0].ms}, 'no coordinates in the record');
});

test('show_route from a named start: the phone is not asked; no position, an unknown place or a failure is said as such, nothing drawn', async () => {
  let located = 0; const shown = [];
  const location = {request: async () => { located++; return {ok: true, location: {latitude: 1, longitude: 1}}; }};
  const run = (answer, args = {to: '示例机场', from: '示例广场'}) => showRoute({call: {args}, owner: 'call', location, invoke: async () => ({}),
    places: {search: {route: async () => typeof answer === 'function' ? answer() : answer}, recommender: {shelf: {idOf: () => ''}, showRoute: value => shown.push(value)}}});
  assert.ok((await run({route: WAY})).route); assert.equal(located, 0); assert.equal(shown[0].fromCaller, false);
  assert.match((await run({route: null, missing: 'location'}, {to: '示例机场'})).error, /出发/u);
  assert.match((await run({route: null, unknown: true})).error, /没找到/u);
  assert.match((await run(() => { throw Error('map tool: timeout'); })).error, /没查到/u);
  assert.equal(shown.length, 1);
});

test('show_route with no way said: beyond a walk the drive is asked at the same time and told beside it; a walk, a way the caller said or a failed drive is alone', async () => {
  const DRIVE = {...WAY, asked: undefined, mode: 'driving', metres: 6100, seconds: 1140, steps: ['沿示例路行驶']};
  const run = async ({args = {to: '示例公园', from: '示例广场'}, first = WAY, drive = async () => ({route: DRIVE})} = {}) => {
    const asked = [], shown = [], records = [];
    const result = await showRoute({call: {args}, owner: 'call', location: null, invoke: async () => ({}), record: event => records.push(event),
      places: {search: {route: async request => { asked.push(request.mode); return request.mode === 'driving' && !args.mode ? drive() : {route: first}; }},
        recommender: {shelf: {idOf: () => ''}, showRoute: value => shown.push(value)}}});
    return {result, asked, shown, records};
  };
  const both = await run();
  assert.deepEqual(both.asked.sort(), ['', 'driving']);
  assert.deepEqual(both.shown[0].route.also, [{mode: 'driving', metres: 6100, seconds: 1140}]);
  assert.match(both.result.route, /公交地铁 5\.2 公里，约 33 分钟/u); assert.match(both.result.route, /另外：开车 6\.1 公里，约 19 分钟。/u);
  assert.match(both.result.route, /几种走法的时间都说/u); assert.doesNotMatch(both.result.route, /沿示例路/u, 'the steps are the drawn way\'s');
  assert.deepEqual(both.records[0].also, [{mode: 'driving', metres: 6100, seconds: 1140}]);
  const walk = await run({first: {...WAY, asked: undefined, mode: 'walking', metres: 900, seconds: 700}});
  assert.equal(walk.shown[0].route.also, undefined); assert.doesNotMatch(walk.result.route, /另外/u);
  const said = await run({args: {to: '示例公园', mode: 'transit'}});
  assert.deepEqual(said.asked, ['transit']); assert.equal(said.shown[0].route.also, undefined);
  const failed = await run({drive: async () => { throw Error('map tool: timeout'); }});
  assert.ok(failed.result.route); assert.equal(failed.shown[0].route.also, undefined);
});

test('routeFacts: an hour and more is said in hours', () => {
  assert.match(routeFacts({...WAY, asked: undefined, mode: 'driving', metres: 45200, seconds: 4500}), /开车 45 公里，约 1 小时 15 分钟。/u);
});

// Calls c02a2b58 and 890b35e9 (12-09, invented places here): the model fetched the position itself and then wrote it,
// not "here"; the lookup placed nothing and the web, asked from the server, answered with another country's shops.
test('near the caller however it is written; a fix from this call reused; a place the map could not put is not searched on the web', async () => {
  const searched = [], audited = [], web = [];
  let asked = 0;
  const location = {request: async () => { asked++; return {ok: true, location: {latitude: 1.5, longitude: 2.5}}; }, recent: () => null};
  const places = {search: {search: async args => { searched.push(args); return args.here ? {places: [CARD], center: args.here, from: 'here'} : {places: [], center: null, from: 'none'}; }},
    recommender: {hold() {}, recommend: async ({found, reference}) => ({say: reference ? '网上说' : '没查到，你在哪个城市？', cards: found.places})}};
  for (const near of ['1.5, 2.5', '', 'HERE'])
    await recommendPlaces({call: {callId: `n${near}`, args: {want: '营业厅', query: '营业厅', near}}, owner: 'call', bridge: bridgeFor([]), location, places, audit: event => audited.push(event)});
  assert.equal(asked, 3); assert(searched.every(args => args.here?.lat === 1.5 && args.near === ''));
  assert.deepEqual(audited.filter(event => event.type === 'places.lookup').map(event => event.near), ['coordinates', 'empty', 'here']);
  // A fix the phone gave a moment ago is used again (no second 7–10 s wait).
  const reused = {request: async () => { asked++; return {ok: false}; }, recent: () => ({ok: true, reused: true, location: {latitude: 1.5, longitude: 2.5}})};
  await recommendPlaces({call: {callId: 'n4', args: {want: '营业厅', query: '营业厅', near: 'here'}}, owner: 'call', bridge: bridgeFor([]), location: reused, places, audit: event => audited.push(event)});
  assert.equal(asked, 3); assert.equal(audited.at(-1).located, 'reused');
  // A named place the map could not put anywhere: the web's answer is not given to the writer.
  const log = [];
  await recommendPlaces({call: {callId: 'n5', args: {want: '营业厅', query: '营业厅', near: '示例不存在的地方'}}, owner: 'call', bridge: bridgeFor(log), location, places,
    research: async words => { web.push(words); return '示例国家的示例营业厅'; }});
  assert.equal(log.find(entry => entry[0] === 'complete')[3].spokenText, '没查到，你在哪个城市？');
  // A map that failed still has the web beside it.
  const failing = {search: {search: async () => { throw Error('map down'); }}, recommender: places.recommender};
  const kept = [];
  await recommendPlaces({call: {callId: 'n6', args: {want: '营业厅', query: '营业厅', near: '示例广场'}}, owner: 'call', bridge: bridgeFor(kept), location, places: failing,
    research: async () => '示例广场的示例营业厅'});
  assert.equal(kept.find(entry => entry[0] === 'complete')[3].spokenText, '网上说');
  // A route from "here" or from coordinates starts from the phone's position.
  const routed = [];
  const routePlaces = {recommender: {shelf: null, showRoute() {}}, search: {route: async args => { routed.push(args); return {route: {mode: 'walking', metres: 300, seconds: 240, steps: [], from: {name: ''}, to: {name: 'Near One'}}}; }}};
  await showRoute({call: {args: {to: 'Near One', from: 'here', mode: 'walking'}}, owner: 'call', location: reused, places: routePlaces, invoke: async () => ({})});
  assert.equal(routed[0].from, ''); assert.equal(routed[0].here.lat, 1.5);
});
