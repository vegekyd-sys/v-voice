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

// 12/05 (Tianyi): the App, and so the island, starts on the default unless the person picked another model; then on the
// one picked last. The page cannot keep it (its web view forgets on close), so the service does.
function remembering({defaultModel = 'seedrealtime', chosen = null} = {}) {
  const told = [], picked = [];
  const f = createDefaultModelFollower({
    fetchDefault: async () => ({defaultModel, chosen}),
    choose: async id => { picked.push(id); },
    remember: async (model, callID) => { told.push([model, callID]); },
  });
  return {f, told, picked};
}

test('the model the caller picked last stands over the default; one no longer offered gives way to it', async () => {
  const a = remembering({chosen: 'gpt-live-11'});
  a.f.observe(idle({model: 'seeduplex'})); await settle();
  assert.deepEqual(a.picked, ['gpt-live-11']);
  const b = remembering({chosen: 'grok'});
  b.f.observe(idle({model: 'seeduplex'})); await settle();
  assert.deepEqual(b.picked, ['seedrealtime'], 'grok is not in this catalog: the default');
});

test('a pick on the page or in the App\'s own menu is told to the service; the page\'s own move to the default is not', async () => {
  const {f, told, picked} = remembering();
  f.observe(idle({model: 'seeduplex'})); await settle();
  assert.deepEqual(picked, ['seedrealtime']);
  f.observe(idle({model: 'seedrealtime'})); await settle();
  assert.deepEqual(told, [], 'the move to the default is the page\'s, not a pick');
  f.chosen('gpt-live-11'); await settle();
  f.observe(idle({model: 'gpt-live-11'})); await settle();
  assert.deepEqual(told, [['gpt-live-11', 'page-1']]);
  // Picked in the App's own menu: the App's model changes by itself.
  f.observe(idle({model: 'seeduplex'})); await settle();
  assert.deepEqual(told, [['gpt-live-11', 'page-1'], ['seeduplex', 'page-1']]);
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

test('a call started before the App read the catalog: the entry catalog says which model watches the camera', async () => {
  const {withCatalog} = await import('../ios/H5/default-model.mjs');
  const builtIn = [{id: 'seeduplex', label: '小何', available: true}, {id: 'grok', label: 'Grok', available: true}, {id: 'gpt-live', label: 'GPT Live One', available: true}];
  const catalog = [{id: 'seeduplex', label: '小何', available: true}, {id: 'seedrealtime', label: 'SeedRealtime', available: true, directVision: true}];
  // Island call of 12/05 on SeedRealtime: the built-in list has no SeedRealtime and no word on the camera.
  const filled = withCatalog(builtIn, 'seedrealtime', catalog);
  assert.equal(filled.find(m => m.id === 'seedrealtime')?.directVision, true);
  assert.equal(filled.find(m => m.id === 'seeduplex')?.directVision, false);
  assert.equal(filled.length, 4);
  // Not the call's model: nothing added that the App could not dial.
  assert.equal(withCatalog(builtIn, 'seeduplex', catalog).length, 3);
  // The App's own catalog list is kept as it is; no catalog, nothing changes.
  const own = [{id: 'seedrealtime', label: 'SeedRealtime', available: true, directVision: true}, {id: 'seeduplex', label: '小何', available: true, directVision: false}];
  assert.equal(withCatalog(own, 'seedrealtime', catalog), own);
  assert.equal(withCatalog(builtIn, 'seedrealtime', null), builtIn);
});
