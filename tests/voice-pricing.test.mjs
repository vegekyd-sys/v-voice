import {test} from 'node:test';
import assert from 'node:assert/strict';
import {apiCost, apiKeys, apiQuantities, apiRates, apiTariff, apiItems} from '../cloud/api-prices.mjs';
import {ledger} from '../cloud/ledger.mjs';
import {models, markup, priced} from '../cloud/catalog.mjs';
import {deliveryMeter} from '../cloud/edge.mjs';
import {nexusModel} from '../cloud/nexus.mjs';

function wallet(t, credits = 1000) {
  const db = ledger(':memory:');
  t.after(() => db.close());
  const profile = {
    tenant: 'sample',
    name: 'Trial',
    enabled: true,
    concurrency: 2,
    models: Object.keys(models),
    tariff: apiTariff,
  };
  db.create({...profile, rates: {prompt: 0, cached: 0}});
  db.credit('sample', 'test', credits * 1e6);
  const a = db.profile('sample');
  return {
    db,
    a,
    call: kind =>
      db.open(a.tenant, a.rates, kind, a.revision, kind === 'ultra' ? nexusModel : kind, 'delivered', a.tariff),
  };
}
test('original prices use the 1214 Ultra-fast tier, a distinct cached price, and one final rounding', () => {
  assert.equal(markup, 2);
  assert.deepEqual(new Set(apiKeys(Object.keys(models))), new Set(Object.keys(apiItems)));
  assert.equal(apiCost({prompt: 1e6}), 37_500_000);
  assert.equal(apiCost({cached: 1e6}), 750_000);
  assert.equal(apiCost({completion: 1e6}), 150_000_000);
  assert.equal(apiCost({prompt: 1, cached: 2}), 39);
  assert.equal(apiCost({cached: 4}), 3);
  assert.equal(apiCost({asrSeconds: 3600}), 14_928_047);
  assert.equal(apiCost({ttsChars: 10000}), 44_784_141);
  assert.equal(apiCost({images: 1}), 500000);
  assert.equal(apiCost({seedVoice: 0, seedVideo: 0}), 0);
  for (const v of [{prompt: NaN}, {cached: -1}, {wrong: 0}, {images: Infinity}]) assert.throws(() => apiCost(v));
});

test('the public rate card is server-owned, snapshots survive edits and key rotation', t => {
  const {db, a, call} = wallet(t);
  assert.deepEqual(a.rates, apiRates(a.models));
  assert.equal(a.rates.cached, 0.75);
  for (const id of a.models) assert.ok(priced(id, a.rates, a.tariff));
  assert.equal(priced('ultra', {...a.rates, cached: 0}, a.tariff), false);
  assert.throws(() => db.update({...a, tariff: 'other'}));
  const c = call('ultra');
  const rotated = db.rotate(a);
  assert.equal(rotated.tariff, apiTariff);
  db.update({...rotated, models: ['images', 'grok'], tariff: null, rates: {images: 2, grokIn: 1, grokOut: 1}});
  Object.assign(c.usage, {
    audioBytes16k: 60 * 32000,
    ttsChars: 120,
    prompt: 30000,
    cached: 20000,
    completion: 300,
    chatRequests: 1,
    receipts: 1,
    reportedUsdMicros: 90000000,
  });
  assert.equal(c.checkpoint(), true);
  assert.equal(db.held(a.tenant), 2442422);
  const d = c.settle();
  assert.deepEqual(d.qty, {asrSeconds: 60, ttsChars: 120, prompt: 10000, cached: 20000, completion: 300});
  assert.equal(d.cost, 1221211);
  assert.equal(d.tariff, apiTariff);
  assert.equal(d.revision, 1);
  assert.equal(d.route, nexusModel);
  assert.equal(db.balance(a.tenant), 1e9 - 2442422);
  assert.equal(db.held(a.tenant), 0);
  assert.equal(c.settle(), undefined);
  assert.equal(db.statement(a.tenant, {kind: 'ultra'}).entries.length, 1);
  assert.equal(db.profile(a.tenant).tariff, undefined);
});

test('SeedRealtime counts connected time once and prices sparse video in place of voice', t => {
  t.mock.timers.enable({apis: ['Date'], now: 1710000000000});
  const {db, a, call} = wallet(t);
  const fail = call('seedrealtime');
  t.mock.timers.tick(3000);
  assert.equal(fail.settle('setup-failed').cost, 0);
  const voice = call('seedrealtime');
  t.mock.timers.tick(800);
  voice.connected();
  t.mock.timers.tick(10000);
  voice.connected();
  Object.assign(voice.usage, {inputTicks: 60 * 48000, outputBytes: 46 * 48000});
  t.mock.timers.tick(50000);
  assert.equal(voice.checkpoint(), true);
  assert.equal(db.held(a.tenant), 5971220);
  assert.deepEqual(voice.settle().qty, {seedVoice: 60, seedVideo: 0});
  const video = call('seedrealtime');
  video.connected();
  const meter = deliveryMeter('seedrealtime', 16000, video.usage);
  for (let i = 0; i < 15; i++) meter.input({op: 'picture'}, false);
  meter.input({op: 'picture', hold: true}, false);
  t.mock.timers.tick(60000);
  const d = video.settle();
  assert.deepEqual(d.qty, {seedVoice: 30, seedVideo: 30});
  assert.equal(d.cost, 4478415);
  assert.equal(apiCost(apiQuantities('seedrealtime', {connectedMs: 60000, frames: 200})), 5971219);
  assert.equal(apiCost(apiQuantities('seedrealtime', {connectedMs: 60000, frames: 0, ttsChars: 100})), 3433451);
  assert.equal(db.held(a.tenant), 0);
});

test('Grok bills server VAD time, greeting and text once, excluding audio, tool outputs and cancels', t => {
  t.mock.timers.enable({apis: ['Date'], now: 1710000000000});
  const {call, db} = wallet(t);
  const c = call('grok'),
    m = deliveryMeter('grok', 24000, c.usage);
  c.connected();
  m.input({op: 'triggerGreeting', args: ['private greeting']}, false);
  m.input(Buffer.alloc(2400), true);
  m.input({op: 'submitToolResult', args: ['private-tool']}, false);
  m.input({op: 'beginBackgroundTool', args: ['private-tool']}, false);
  m.input({op: 'completeBackgroundTool', args: ['private-tool', {cancelled: true}]}, false);
  t.mock.timers.tick(60000);
  const d = c.settle();
  assert.deepEqual(d.qty, {grokSession: 60, grokText: 1});
  assert.equal(d.cost, 8400000);
  assert.doesNotMatch(JSON.stringify(db.statement('sample')), /private/);
});

test('voice estimates distinguish Gemini, SeedDuplex and separate synthesis. Image failure releases full hold', t => {
  const {db, a, call} = wallet(t);
  const media = {inputTicks: 60 * 48000, outputBytes: 30 * 48000, connectedMs: 60000, frames: 0};
  const ds = apiQuantities('seeduplex', media);
  assert.deepEqual(ds, {duplexInput: 375, duplexOutput: 750});
  assert.equal(apiCost(ds), 3806652);
  assert.equal(apiCost({...ds, ttsChars: 15}), 3873829);
  assert.equal(apiCost(apiQuantities('gemini-4-live', media)), 1400000);
  assert.equal(apiCost(apiQuantities('gemini-4-live', {...media, frames: 65})), 1600000);
  const first = call('images');
  assert.equal(db.held(a.tenant), 1e6);
  first.settle('failed');
  assert.equal(db.held(a.tenant), 0);
  assert.equal(db.balance(a.tenant), 1e9);
  const next = call('images');
  next.usage.images = 1;
  next.settle();
  assert.equal(db.balance(a.tenant), 1e9 - 1e6);
});

test('public rates preserve holds on missing receipts and never overdraw the wallet', t => {
  const {db, a, call} = wallet(t, 1);
  const c = call('ultra');
  Object.assign(c.usage, {prompt: 100000, chatRequests: 2, receipts: 1});
  assert.equal(c.checkpoint(), false);
  assert.equal(db.held(a.tenant), 1e6);
  const d = c.settle();
  assert.equal(d.unconfirmed, 1);
  assert.equal(d.deferred, 1e6);
  assert.equal(db.balance(a.tenant), 1e6);
  assert.equal(db.available(a.tenant), 0);
  assert.equal(db.reviews({tenant: a.tenant}).rows.length, 1);
  assert.throws(() => call('images'));
});
