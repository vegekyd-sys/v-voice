import test from 'node:test';
import assert from 'node:assert/strict';
import {recommendPlaces, PLACES_ROUTING, PLACES_FOLLOW_UP} from './places-call.mjs';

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
