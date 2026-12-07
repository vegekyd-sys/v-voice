import test from 'node:test';
import assert from 'node:assert/strict';
import {createMapToolSearch, createPlaceLookup, placeFromMap} from './place-lookup.mjs';

// Made-up places, shaped as the map tool's details.structuredContent answers them.
const PLACE = {id: 'a1b2c3d4e5f6', name: '示例川菜馆', lat: 31.2204, lng: 121.4745, metres: 231, rating: {value: 4.6, of: 5, source: '高德'}, price: '人均 ¥127',
  hours: {span: '12:00–00:00', open: true}, kinds: ['川菜', '辣'], address: '示例路 1 号', phone: '021-0000 0000', picture: 'https://example.com/p.jpg', city: '上海市', citycode: '021'};
const answer = structuredContent => ({ok: true, toolName: 'v_map', output: {content: [{type: 'text', text: '…'}], details: {mcpServer: 'v', mcpTool: 'map', structuredContent}}});
const fakeTool = reply => { const calls = []; return {calls, invoke: async (name, args, options) => { calls.push({name, args, options}); return typeof reply === 'function' ? reply(args) : reply; }}; };

test('placeFromMap: the map tool\'s facts as the cards read them, its id as the key, in GCJ-02; a place without a name or point is dropped', () => {
  assert.deepEqual(placeFromMap(PLACE), {key: 'a1b2c3d4e5f6', name: '示例川菜馆', lat: 31.2204, lng: 121.4745, datum: 'gcj02', rating: {value: 4.6, of: 5, source: '高德'},
    price: '人均 ¥127', kinds: ['川菜', '辣'], address: '示例路 1 号', phone: '021-0000 0000', picture: 'https://example.com/p.jpg', hours: {span: '12:00–00:00', open: true}, metres: 231});
  assert.equal(placeFromMap({...PLACE, name: ''}), null);
  assert.equal(placeFromMap({...PLACE, lat: '31.2'}), null);
  assert.equal(placeFromMap({...PLACE, picture: 'http://example.com/p.jpg'}).picture, undefined);
});

test('near the caller: the phone\'s position goes as `at`, with details asked for; a named place goes as `near`, with the call\'s city', async () => {
  const tool = fakeTool(answer({ok: true, source: 'amap', datum: 'gcj02', from: 'here', city: '上海市', center: {lat: 31.22, lng: 121.47}, places: [PLACE], via: 'relay'}));
  const map = createMapToolSearch();
  const here = await map.search({query: '川菜', here: {lat: 31.2200, lng: 121.4700}, invoke: tool.invoke});
  assert.deepEqual(tool.calls[0].args, {action: 'find', query: '川菜', details: true, at: {lat: 31.22, lng: 121.47}});
  assert.equal(tool.calls[0].name, 'v_map');
  assert.equal(here.from, 'here'); assert.equal(here.city, '上海市'); assert.equal(here.via, 'relay'); assert.equal(here.places[0].key, 'a1b2c3d4e5f6');
  await map.search({query: '咖啡', near: '示例广场', region: '上海市', invoke: tool.invoke});
  assert.deepEqual(tool.calls[1].args, {action: 'find', query: '咖啡', details: true, near: '示例广场', region: '上海市'});
  assert.equal('at' in tool.calls[1].args, false);
});

test('the map tool: a place it does not know is "unknown"; its own failure, a Gateway error or no Gateway is an error', async () => {
  const map = createMapToolSearch();
  assert.deepEqual(await map.search({query: 'x', near: '某地', invoke: fakeTool(answer({ok: true, from: 'unknown', places: []})).invoke}), {places: [], center: null, from: 'unknown'});
  await assert.rejects(map.search({query: 'x', near: '某地', invoke: fakeTool(answer({ok: false, source: 'amap', error: 'timeout'})).invoke}), /timeout/u);
  await assert.rejects(map.search({query: 'x', near: '某地', invoke: async () => { throw Error('unknown tool'); }}), /unknown tool/u);
  await assert.rejects(map.search({query: 'x', near: '某地', invoke: fakeTool({ok: true, output: {content: []}}).invoke}), /map tool/u);
  await assert.rejects(map.search({query: 'x', near: '某地'}), /no Gateway/u);
});

test('the lookup: the map tool in China, Brave abroad, for a place the map tool does not know, and when it fails', async () => {
  const brave = {available: true, search: async () => ({places: [{key: 'b', name: 'Abroad', lat: 1, lng: 1}], center: {lat: 1, lng: 1}, from: 'here'})};
  const map = name => ({available: true, search: async () => name === 'fail' ? Promise.reject(Error('map tool: timeout')) : name === 'unknown' ? {places: [], from: 'unknown'} : {places: [{key: 'm'}], from: 'named', source: 'amap'}});
  const inChina = point => point.lat > 20;
  assert.equal((await createPlaceLookup({map: map(), brave, inChina}).search({query: 'x', near: '示例广场'})).source, 'amap');
  assert.equal((await createPlaceLookup({map: map(), brave, inChina}).search({query: 'x', here: {lat: 1, lng: 1}})).source, 'brave');
  assert.equal((await createPlaceLookup({map: map('unknown'), brave, inChina}).search({query: 'x', near: 'Somewhere'})).source, 'brave');
  assert.equal((await createPlaceLookup({map: map('fail'), brave, inChina}).search({query: 'x', near: 'Somewhere'})).source, 'brave');
  await assert.rejects(createPlaceLookup({map: map('fail'), inChina}).search({query: 'x', near: 'Somewhere'}), /timeout/u);
  assert.deepEqual(await createPlaceLookup({map: map('unknown'), inChina}).search({query: 'x', near: 'Somewhere'}), {places: [], center: null, from: 'none'});
});

test('the lookup: no position and no place is nothing to look around, and the map tool is not asked', async () => {
  const tool = fakeTool(answer({ok: true, from: 'none', places: []}));
  const found = await createPlaceLookup({map: createMapToolSearch()}).search({query: '川菜', invoke: tool.invoke});
  assert.deepEqual(found, {places: [], center: null, from: 'none'});
  assert.equal(tool.calls.length, 0);
});
