import assert from 'node:assert/strict';
import test from 'node:test';
import {createDefaultModelFollower} from '../ios/H5/default-model.mjs';

// The App's snapshot as native H5Snapshot.swift sends it (only what the follower reads).
const catalog = [{id:'seeduplex',label:'豆包 SeedDuplex',available:true},{id:'seedrealtime',label:'豆包 SeedRealtime 1.0',available:true,directVision:true},{id:'gpt-live-11',label:'GPT Live 1.1',available:true}];
const builtIn = [{id:'seeduplex',label:'小何',available:true},{id:'grok',label:'Grok',available:true},{id:'gpt-live',label:'GPT Live One',available:true}];
const idle = (over = {}) => ({callID:'page-1',bound:true,active:false,phase:'idle',capabilities:{pageRequests:1},model:'seeduplex',models:catalog,...over});
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
function follower(defaultModel = 'seedrealtime', {fail = 0} = {}) {
  const asked = [], chosen = [];
  const f = createDefaultModelFollower({
    fetchDefault: async callID => { asked.push(callID); return {defaultModel}; },
    choose: async id => { chosen.push(id); if (fail-- > 0) throw Error('unavailable'); },
  });
  return {f, asked, chosen};
}

test('an idle bound App on SeedDuplex moves to the service default once per page load', async () => {
  const {f, asked, chosen} = follower();
  f.observe(idle()); await settle();
  assert.deepEqual(asked, ['page-1']); assert.deepEqual(chosen, ['seedrealtime']); assert.equal(f.state, 'done');
  f.observe(idle({model:'seeduplex'})); await settle();
  assert.deepEqual(asked, ['page-1']); assert.deepEqual(chosen, ['seedrealtime']);
});

test('the App already on the default changes nothing', async () => {
  const {f, chosen} = follower();
  f.observe(idle({model:'seedrealtime'})); await settle();
  assert.deepEqual(chosen, []); assert.equal(f.state, 'done');
});

test('a call in progress, an unbound App or an App without page requests is left alone until idle', async () => {
  const {f, asked, chosen} = follower();
  f.observe(idle({active:true,phase:'connected'}));
  f.observe(idle({phase:'ending'}));
  f.observe(idle({bound:false}));
  f.observe(idle({capabilities:{}}));
  await settle(); assert.deepEqual(asked, []); assert.deepEqual(chosen, []);
  // A cold Action Button call ends; the page then picks the default for the next call.
  f.observe(idle()); await settle();
  assert.deepEqual(chosen, ['seedrealtime']);
});

test('the person\'s own pick on this page stands', async () => {
  const {f, chosen} = follower();
  f.chosen();
  f.observe(idle()); await settle();
  assert.deepEqual(chosen, []);
});

test('waits for the App\'s catalog; an entry not offered the default keeps its model', async () => {
  const {f, chosen} = follower();
  f.observe(idle({models:builtIn})); await settle();
  assert.deepEqual(chosen, []); assert.equal(f.state, 'known');
  f.observe(idle()); await settle();
  assert.deepEqual(chosen, ['seedrealtime']);
  // A guest (Public) entry is not offered SeedRealtime: SeedDuplex stays.
  const guest = follower();
  guest.f.observe(idle({models:catalog.filter(m => m.id !== 'seedrealtime')})); await settle();
  assert.deepEqual(guest.chosen, []);
  // Offered but unavailable right now is not offered either.
  const down = follower();
  down.f.observe(idle({models:catalog.map(m => m.id === 'seedrealtime' ? {...m, available:false} : m)})); await settle();
  assert.deepEqual(down.chosen, []);
});

test('a refused pick is retried on later snapshots, a bounded number of times', async () => {
  const {f, chosen} = follower('seedrealtime', {fail: 5});
  for (let i = 0; i < 6; i++) { f.observe(idle()); await settle(); }
  assert.deepEqual(chosen, ['seedrealtime', 'seedrealtime', 'seedrealtime']); assert.equal(f.state, 'done');
});

test('a service without the page feature, or with no default, changes nothing', async () => {
  const chosen = [];
  const f = createDefaultModelFollower({fetchDefault: async () => { throw Error('没有这个入口'); }, choose: async id => { chosen.push(id); }});
  f.observe(idle()); await settle(); f.observe(idle()); await settle();
  assert.deepEqual(chosen, []); assert.equal(f.state, 'done');
  const none = follower(null);
  none.f.observe(idle()); await settle();
  assert.deepEqual(none.chosen, []); assert.equal(none.f.state, 'done');
});
