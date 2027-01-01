import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {apiCost, apiRates, apiTariff} from '../cloud/api-prices.mjs';
import {isCall, validateProfile} from '../cloud/catalog.mjs';
import {ledger} from '../cloud/ledger.mjs';
import {isReactionPeak, reactionUnits, reactionProvider, reactionChannel} from '../cloud/reactions.mjs';
import {readRole, roleVoice, selectRolePose} from '../lab/gpt-live-h5/web-feishu/role.mjs';
import {readAgentAvatar} from '../lab/gpt-live-h5/web-feishu/agent.mjs';
import {exportRole} from '../scripts/export-voice-role.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const input = {turns: [{role: 'user', text: '早上好'}]};
const slots = ['listen-0', 'listen-3', 'listen-5', 'complete-2'];
const usage = {
  prompt_tokens: 1982,
  prompt_cache_hit_tokens: 1664,
  prompt_cache_miss_tokens: 318,
  completion_tokens: 7,
};
const base = Date.parse('2026-12-31T11:45Z');
const peak = Date.parse('2026-12-31T01:00Z');

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'voice-looks-'));
  t.after(() => rmSync(root, {force: true, recursive: true}));
  return root;
}
test('one installer accepts a neutral role or a pinned gallery, and never trusts an image path from the browser', t => {
  const root = setup(t);
  const plain = exportRole(join(root, 'plain'), {name: '助手', voices: {grok: 'iris'}});
  const full = exportRole(join(root, 'dynamic'), {name: '示例', gallery: true});
  assert.equal(readRole({}), null);
  assert.throws(() => readRole({VOICE_AGENT_ROLE: plain.env.VOICE_AGENT_ROLE}));
  assert.equal(plain.frames, 0);
  assert.equal(full.frames, 51);
  const role = readRole(full.env),
    other = readRole(plain.env);
  assert.equal(readAgentAvatar({...plain.env, VOICE_AGENT_AVATAR: '/invalid'}).type, 'image/svg+xml');
  assert.equal(readAgentAvatar(full.env).type, 'image/webp');
  assert.equal(roleVoice(other, {id: 'grok', voices: [{id: 'iris'}]}).voice, 'iris');
  assert.equal(roleVoice(other, {id: 'grok', voices: []}).voice, undefined);
  for (const id of role.slots)
    for (const size of ['256', '512']) {
      const p = '/assets/poses/' + role.tag + '/' + id + '-' + size + '.webp';
      assert.equal(role.asset(p).type, 'image/webp');
      assert.equal(other.asset(p), undefined);
      assert.equal(role.asset(p + '?other'), undefined);
    }
  assert.throws(() => readRole({...full.env, VOICE_AGENT_ROLE_SHA256: other.tag.padEnd(64, '0')}));
  const file = full.env.VOICE_AGENT_ROLE;
  const raw = JSON.parse(readFileSync(file));
  function replace(obj) {
    const bytes = JSON.stringify(obj);
    writeFileSync(file, bytes);
    return () => readRole({...full.env, VOICE_AGENT_ROLE_SHA256: digest(bytes)});
  }
  for (const k of [
    'secret',
    'tenant',
    'apiKey',
    'token',
    'tools',
    'profile',
    'phone',
    'sessionKey',
    'prompt',
    'identity',
    'modelURL',
  ])
    assert.throws(replace({...raw, [k]: 'denied'}));
  assert.throws(replace({...raw, name: '<img>'}));
  assert.throws(replace({...raw, portrait: {...raw.portrait, file: '../home.webp'}}));
  assert.throws(replace({...raw, frames: {'not-an-id': raw.frames['listen-0']}}));
  symlinkSync(join(root, 'dynamic/home.webp'), join(root, 'dynamic/link.webp'));
  assert.throws(replace({...raw, portrait: {...raw.portrait, file: 'link.webp'}}));
  writeFileSync(join(root, 'dynamic/listen-3-512.webp'), 'corrupt');
  assert.throws(replace(raw));
});

test('disabled, incomplete or superseded decisions cannot change the avatar or pass authority fields', async () => {
  let requests = 0;
  const active = {reservation: {voiceSessionId: 'bound'}, avatarRevision: 5},
    context = {active};
  const params = {
    ...input,
    revision: 5,
    sessionKey: 'untrusted',
    voiceSessionId: 'browser',
    tool: 'call',
    reactionPicture: 'not-an-id',
  };
  let result = {picture: 'listen-3', continuations: ['listen-5', 'unknown', '../path']};
  const service = {
    cloudReaction(id, body, ids) {
      requests++;
      assert.equal(id, 'bound');
      assert.deepEqual(body.turns, input.turns);
      assert.deepEqual(ids, slots);
      assert.doesNotMatch(JSON.stringify(body), /browser|untrusted|not-an-id|tool/);
      return result;
    },
  };
  const select = role => selectRolePose(role, service, context, active, params);
  assert.equal((await select({slots: []})).picture, null);
  assert.equal(requests, 0);
  assert.deepEqual(await select({slots}), {
    picture: 'listen-3',
    revision: 5,
    reason: 'selected',
    continuations: ['listen-5'],
  });
  result = {picture: 'elsewhere'};
  assert.equal((await select({slots})).picture, null);
  result = {picture: 'complete-2'};
  const previous = select({slots});
  active.avatarRevision++;
  assert.equal((await previous).reason, 'superseded');
  active.avatarRevision--;
  const stale = select({slots});
  context.active = null;
  assert.equal((await stale).picture, null);
});

test('only the cloud selects the model and endpoint, forwards bounded text and projects one allowed answer', async () => {
  assert.equal(reactionProvider(''), null);
  const call = {usage: {}},
    sent = [];
  let hits = 0,
    disabled = false,
    clock = 0;
  const provider = reactionProvider('test-only', async (url, init) => {
    hits++;
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(init.headers.authorization, 'Bearer test-only');
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'deepseek-flash');
    assert.equal(body.tools, undefined);
    assert.doesNotMatch(init.body, /untrusted|not-a-turn|rogue/);
    const content = JSON.stringify({picture: 'listen-3', sessionKey: 'rogue', tools: ['rogue']});
    return Response.json({choices: [{message: {content}}], usage});
  });
  const channel = reactionChannel({
    call,
    provider,
    now: () => clock,
    enabled: () => !disabled,
    send: x => sent.push(x),
  });
  const frame = {
    id: 1,
    slots,
    context: {...input, url: 'untrusted', apiKey: 'untrusted', service: 'rogue', activity: 'not-a-turn'},
  };
  await channel.receive(frame);
  assert.equal(sent[0]?.value?.picture, 'listen-3');
  assert.deepEqual(sent[0].value.continuations, ['listen-5']);
  assert.equal(call.usage.reactionReceipts, 1);
  assert.doesNotMatch(JSON.stringify([sent, call]), /早上好|secret|rogue|test-only/);
  await channel.receive(frame);
  await channel.receive({...frame, id: 2});
  clock += 1000;
  await channel.receive({...frame, id: 3, slots: ['remote-url']});
  await channel.receive({...frame, id: 4, slots: ['listen-0', 'listen-0']});
  await channel.receive({...frame, id: 5, context: {turns: [{role: 'system', text: 'rogue'}]}});
  await channel.receive({...frame, id: 6, context: {turns: [{role: 'user', text: 'x'.repeat(601)}]}});
  disabled = true;
  await channel.receive({...frame, id: 7});
  channel.close();
  assert.equal(hits, 1);
  assert.equal(sent.length, 7);
});

test('a closed or revoked call and a missing receipt cannot add reaction charges', async () => {
  for (const mode of ['closed', 'revoked', 'missing', 'error']) {
    let enabled = true;
    const call = {usage: {}},
      sent = [],
      gate = Promise.withResolvers();
    const ch = reactionChannel({
      call,
      enabled: () => enabled,
      send: v => sent.push(v),
      provider: async ({signal}) => {
        await gate.promise;
        if (mode === 'error') throw Error('unavailable');
        if (mode === 'closed') assert.equal(signal.aborted, true);
        return {picture: 'listen-0', units: mode === 'missing' ? null : {reactionInput: 12}};
      },
    });
    const done = ch.receive({id: 1, context: input, slots});
    if (mode === 'closed') ch.close();
    if (mode === 'revoked') enabled = false;
    gate.resolve();
    await done;
    assert.equal(call.usage.reactionUnits, undefined);
    assert.equal(call.usage.reactionUnpriced, mode === 'missing' ? 1 : undefined);
    assert.equal(sent[0]?.value?.picture, mode === 'missing' ? 'listen-0' : undefined);
  }
});

test('one charge at API cost times two, separate cache and peak receipts, no standalone reaction calls', t => {
  assert.equal(isCall('reactions'), false);
  assert.throws(() =>
    validateProfile({
      tenant: 'site',
      name: 'trial',
      enabled: true,
      models: ['reactions', 'images'],
      concurrency: 1,
      tariff: apiTariff,
    })
  );
  for (const [time, wanted] of [
    ['2026-12-31T00:59', false],
    ['2026-12-31T01:00', true],
    ['2026-12-31T04:00', false],
    ['2026-12-31T06:00', true],
    ['2026-12-31T10:00', false],
    ['2027-01-01T06:00', false],
    ['2027-01-02T06:00', false],
    ['2027-01-04T06:00', true],
    ['2027-10-01T03:00', false],
    ['2028-01-03T03:00', false],
  ])
    assert.equal(isReactionPeak(Date.parse(time + 'Z')), wanted, time);
  assert.deepEqual(reactionUnits(usage, base), {reactionInput: 318, reactionCached: 1664, reactionOutput: 7});
  assert.deepEqual(reactionUnits(usage, peak), {
    reactionPeakInput: 318,
    reactionPeakCached: 1664,
    reactionPeakOutput: 7,
  });
  for (const invalid of [
    {},
    null,
    {...usage, prompt_tokens: 1500},
    {...usage, prompt_cache_miss_tokens: 0},
    {...usage, prompt_cache_hit_tokens: null},
    {...usage, completion_tokens: -1},
  ])
    assert.equal(reactionUnits(invalid, base), null);
  const db = ledger(':memory:');
  t.after(() => db.close());
  db.credit('site', 'start', 1e6);
  const rates = apiRates(['ultra', 'reactions']);
  assert.throws(() => db.open('site', rates, 'reactions'));
  const call = db.open('site', rates, 'ultra', 1, 'nexus', null, apiTariff);
  call.usage.reactionUnits = {...reactionUnits(usage, base), ...reactionUnits(usage, peak)};
  const cost = Math.ceil(((318 + 1664 * 0.02 + 7 * 4) * 3 * 100) / 6.6988);
  assert.equal(apiCost(call.usage.reactionUnits), cost);
  assert.equal(call.settle().cost, cost);
  assert.equal(db.balance('site'), 1e6 - 2 * cost);
  assert.equal(db.statement('site').entries[0].kind, 'ultra');
});
