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

// Native snapshots carry availability, not the relay transport used by the web catalog.
const appModels = [...catalog, {id:'ultra', label:'Ultra', available:true, directVision:true}];
const home = (over = {}) => idle({models:appModels, ...over});

test('the service default wins over stale saved choices without filtering native models a second time', async () => {
  for (const model of ['seeduplex', 'ultra']) {
    const picks = [];
    const f = createDefaultModelFollower({
      fetchDefault: async () => ({defaultModel:'ultra', chosen:'seeduplex'}),
      choose: async id => picks.push(id),
    });
    f.observe(home({model})); await settle();
    assert.deepEqual(picks, model === 'ultra' ? [] : ['ultra']);
  }
});

test('a manual choice lasts for one call; every return to idle follows the current default once', async () => {
  const {f, asked, chosen} = follower('ultra');
  f.observe(home({model:'ultra'})); await settle();
  let previous = 'page-1';
  for (const callID of ['call-1','call-2']) {
    f.chosen();
    f.observe(home({callID:previous})); await settle();
    const before = asked.length;
    for (const phase of ['connected','reconnecting','ending']) {
      f.observe(home({callID, active:phase !== 'ending', phase})); await settle();
    }
    assert.equal(asked.length, before);
    f.observe(home({callID, phase:'ended'})); await settle();
    f.observe(home({callID, phase:'ended', model:'ultra'})); await settle();
    assert.equal(asked.length, before + 1);
    previous = callID;
  }
  assert.deepEqual(chosen, ['ultra','ultra']);
});

test('a background call may finish without an active snapshot; a late default cannot override a new pick', async () => {
  const picks = [], pending = [];
  const f = createDefaultModelFollower({
    fetchDefault: () => new Promise(resolve => pending.push(resolve)),
    choose: async id => picks.push(id),
  });
  f.observe(home()); await settle();
  f.observe(home({callID:'other',phase:'ended'})); await settle();
  pending[0]({defaultModel:'seedrealtime'}); await settle();
  assert.deepEqual(picks, []);
  f.chosen(); pending[1]({defaultModel:'ultra'}); await settle();
  assert.deepEqual(picks, []);
});

test('no model switch during a cold call; a future default works without a client allowlist', async () => {
  const {f,asked,chosen} = follower('future-relay');
  f.observe(home({active:true,phase:'connected',model:'ultra'})); await settle();
  assert.deepEqual(asked, []);
  f.observe(home({phase:'ended',models:builtIn})); await settle();
  assert.deepEqual(chosen, []);
  f.observe(home({phase:'ended',models:[...catalog,{id:'future-relay',available:true}]})); await settle();
  assert.deepEqual(chosen, ['future-relay']);
});

test('the service keeps each caller\'s pick in a private file, model ids only', async () => {
  const {mkdtemp, readFile, stat, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os'), {join} = await import('node:path');
  const {createModelChoices} = await import('../lab/gpt-live-h5/model-choices.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'model-choices-')), file = join(dir, 'choices.private.json');
  try {
    const one = createModelChoices({file});
    assert.equal(await one.get('tianyi:'), null);
    assert.equal(await one.set('tianyi:', 'gemini-4-live'), true);
    assert.equal(await one.set('tianyi:', 'not a model!'), false);
    const two = createModelChoices({file});
    assert.equal(await two.get('tianyi:'), 'gemini-4-live', 'kept across a restart');
    assert.equal(await two.get('someone-else:'), null);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8'))['tianyi:']).sort(), ['at', 'model']);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
