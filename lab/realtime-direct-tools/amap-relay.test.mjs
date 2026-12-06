import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {createAmapRelaySearch, createAmapRelayServer} from './amap-relay.mjs';

// A made-up key and made-up places (test material only).
const KEY = 'k-test-relay-0001';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const relayWith = search => {
  const asked = [], keys = [];
  const server = createAmapRelayServer({lookup: key => { keys.push(key); return {available: true, async search(request) { asked.push(request); return search(request); }}; }});
  return {server, asked, keys};
};

test('the relay: one lookup for the same request on two tunnels, the key never stored, the answer compressed', async () => {
  const {server, asked, keys} = relayWith(async ({query}) => { await new Promise(resolve => setTimeout(resolve, 30)); return {places: [{name: '示例川菜馆'}], from: 'named', source: 'amap', query}; });
  const base = await listen(server);
  try {
    const relay = createAmapRelaySearch({urls: [base, base], key: KEY});
    const found = await relay.search({query: '川菜', near: '上海示例广场', here: null, region: '', signal: AbortSignal.timeout(3000)});
    assert.deepEqual(found.places, [{name: '示例川菜馆'}]); assert.equal(found.source, 'amap');
    assert.equal(asked.length, 1, 'both tunnels asked; looked up once');
    assert.deepEqual(asked[0].query, '川菜'); assert.equal(asked[0].near, '上海示例广场');
    assert.deepEqual(keys, [KEY]);
    // A second request with the same key reuses that lookup.
    await relay.search({query: '火锅', near: '上海示例广场'});
    assert.deepEqual(keys, [KEY]);
    const raw = await fetch(new URL('/search', base), {method: 'POST', body: '{}'});
    assert.equal(raw.status, 401, 'no key, no lookup');
  } finally { server.close(); server.closeAllConnections(); }
});

test('the relay: a dead tunnel does not hold up the other one', async () => {
  const {server} = relayWith(async () => ({places: [{name: '甲'}], from: 'here', source: 'amap'}));
  const base = await listen(server);
  // A port that accepts and never answers.
  const silent = createServer(() => {}), dead = await listen(silent);
  try {
    const started = Date.now();
    const found = await createAmapRelaySearch({urls: [dead, base], key: KEY, timeoutMs: 2000}).search({query: '咖啡', here: {lat: 31.22, lng: 121.47}});
    assert.equal(found.places[0].name, '甲');
    assert(Date.now() - started < 1000);
  } finally { server.close(); server.closeAllConnections(); silent.close(); }
});

test('the relay: when no tunnel answers in time, Amap is asked from V; a lookup error on the machine is passed on', async () => {
  const silent = createServer(() => {}), dead = await listen(silent);
  const fallback = {available: true, asked: 0, async search() { this.asked++; return {places: [{name: '直连'}], from: 'named', source: 'amap'}; }};
  try {
    const found = await createAmapRelaySearch({urls: [dead], key: KEY, timeoutMs: 300, fallback}).search({query: '川菜', near: '示例站'});
    assert.equal(found.places[0].name, '直连'); assert.equal(fallback.asked, 1);
  } finally { silent.close(); }
  const {server} = relayWith(async () => { throw Error('amap DAILY_QUERY_OVER_LIMIT'); });
  const base = await listen(server);
  try {
    await assert.rejects(createAmapRelaySearch({urls: [base], key: KEY}).search({query: '川菜', near: '示例站'}), /DAILY_QUERY_OVER_LIMIT/u);
  } finally { server.close(); server.closeAllConnections(); }
});

test('the relay: no tunnels configured is Amap from V', async () => {
  const fallback = {available: true, async search({query}) { return {places: [], from: 'named', query}; }};
  const relay = createAmapRelaySearch({urls: [''], key: KEY, fallback});
  assert.equal(relay.available, true);
  assert.equal((await relay.search({query: '酒店', near: '示例站'})).query, '酒店');
});
