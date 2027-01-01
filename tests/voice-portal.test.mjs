import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {randomUUID, randomBytes, createHmac} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ledger} from '../cloud/ledger.mjs';
import {portal, validateSite} from '../cloud/portal-api.mjs';
import {identities} from '../cloud/identity.mjs';
import {importTrial, openingStatement, noteDirectCall} from '../cloud/trial-import.mjs';
import {unit} from '../cloud/catalog.mjs';
import {apiTariff} from '../cloud/api-prices.mjs';
import {exportRole} from '../scripts/export-voice-role.mjs';

const rates = {asrSeconds: 100, ttsChars: 3, prompt: 2, cached: 1, completion: 4, images: 100};
const account = tenant => ({
  tenant,
  name: tenant,
  enabled: true,
  concurrency: 1,
  models: ['ultra', 'images'],
  rates,
});
const origin = 'https://voice.example',
  siteKey = 'b'.repeat(64);
const password = 'local-test-only-pass';
async function fixture(t, {processor = null, phones, looks} = {}) {
  let time = Date.now();
  const wallet = ledger(':memory:');
  const {token} = wallet.create(account('ours'));
  wallet.create(account('elsewhere'));
  const app = portal({
    ledger: wallet,
    publicURL: origin + '/console/',
    processor,
    services: ['ultra', 'images'],
    phones,
    looks,
    clock: () => time,
    site: {tenant: 'ours', phone: origin + '/voice/cloud/', key: siteKey},
    edgeTenant: 'ours',
  });
  const server = createServer(app.handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    wallet.close();
  });
  function client(staff = false) {
    let cookie = '';
    const submit = (route, input = {}, headers = {}, kind = staff ? 'control' : 'api') =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            port: server.address().port,
            host: '127.0.0.1',
            method: 'POST',
            path: '/console/' + kind + '/' + route,
            headers: {
              host: 'voice.example',
              origin,
              'content-type': 'application/json',
              'x-voice-client': 'portal',
              cookie,
              ...headers,
            },
          },
          res => {
            let data = '';
            res.on('data', c => (data += c));
            res.on('end', () => {
              const c = res.headers['set-cookie']?.[0];
              if (c) cookie = c.split(';')[0];
              resolve({code: res.statusCode, data: JSON.parse(data), headers: res.headers, cookie});
            });
          }
        );
        req.on('error', reject);
        req.end(JSON.stringify(input));
      });
    const api = async (...args) => {
      const r = await submit(...args);
      assert.equal(r.code, 200, JSON.stringify(r.data.error));
      return r.data;
    };
    return {api, submit};
  }
  async function enter(tenant) {
    const c = client(!tenant);
    const ticket = app.auth.grant('ticket', '@local', tenant ?? null).value;
    const login = await c.submit('ticket', {ticket});
    assert.equal(login.code, 200);
    const cookiePath = login.headers['set-cookie'][0].match(/Path=([^;]+)/)[1];
    return {...c, cookiePath};
  }
  const image = (path, cookie = '') =>
    new Promise((resolve, reject) => {
      request(
        {port: server.address().port, host: '127.0.0.1', path, headers: {host: 'voice.example', cookie}},
        res => {
          res.resume();
          res.on('end', () => resolve({code: res.statusCode, headers: res.headers}));
        }
      )
        .on('error', reject)
        .end();
    });
  return {client, enter, wallet, app, token, image, advance: ms => (time += ms)};
}

test('only the trial customer can open the selected examples, never a private directory or the complete gallery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-looks-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const looks = ['live', 'still'].map(id => {
    const {env} = exportRole(join(dir, id), {name: '示例', gallery: id === 'live'});
    return {id, label: id, file: env.VOICE_AGENT_ROLE, sha256: env.VOICE_AGENT_ROLE_SHA256};
  });
  const {enter, image} = await fixture(t, {looks});
  const owner = await enter('ours'),
    outsider = await enter('elsewhere'),
    staff = await enter();
  const current = await owner.submit('overview');
  const [live, still] = current.data.looks;
  // The HTTP fixture sets headers directly. Verify real browser cookie scope too.
  const scope = owner.cookiePath;
  assert.equal(scope, '/console/api/');
  for (const url of [live.home, ...live.samples]) assert.ok(url.startsWith(scope + 'preview/'));
  assert.equal(still.samples, null);
  assert.equal(live.samples.length, 3);
  assert.equal(live.phone, '/voice/try/live/');
  assert.ok(!JSON.stringify(current.data).includes(dir));
  assert.ok(!JSON.stringify(current.data).includes(looks[0].sha256));
  const path = live.samples[0];
  for (const client of [outsider, staff]) {
    const r = await client.submit('overview');
    assert.equal(r.data.looks, undefined);
    assert.equal((await image(path, r.cookie)).code, 404);
  }
  assert.equal((await image(path)).code, 404);
  const face = await image(path, current.cookie);
  assert.equal(face.code, 200);
  assert.equal(face.headers['content-type'], 'image/webp');
  assert.match(face.headers['cache-control'], /no-store/);
  assert.equal((await image(path.replace('listen-0', 'listen-1'), current.cookie)).code, 404);
  await owner.api('logout');
  assert.equal((await image(path, current.cookie)).code, 404);
});

test('a public tariff switched by the operator locks the API rate and exposes only the sale in customer statements', async t => {
  const {enter, wallet} = await fixture(t);
  const admin = await enter(),
    customer = await enter('ours');
  const cfg = {...account('ours'), revision: 1, models: ['ultra', 'images', 'seedrealtime']};
  assert.equal((await admin.api('overview')).publicTariff, apiTariff);
  await admin.api('save', {...cfg, tariff: apiTariff, rates: {prompt: 0}});
  const a = wallet.profile('ours');
  assert.equal(a.revision, 2);
  assert.equal(a.rates.prompt, 37.5);
  assert.equal(a.rates.cached, 0.75);
  assert.notEqual((await admin.submit('save', {...account('ours'), revision: 2})).code, 200);
  wallet.credit('ours', 'open', 100 * unit);
  const c = wallet.open('ours', a.rates, 'ultra', a.revision, 'private-route', 'delivered', a.tariff);
  c.connected();
  Object.assign(c.usage, {prompt: 1000000, cached: 1000000, chatRequests: 1, receipts: 1});
  c.settle();
  await admin.api('save', {...account('ours'), revision: 2, tariff: null});
  const result = await customer.api('statement', {kind: 'ultra'});
  assert.equal(result.entries[0].delta, -1500000);
  const detail = result.entries[0].detail;
  assert.equal(detail.price.cached, 1.5);
  assert.equal(detail.tariff, apiTariff);
  assert.ok(detail.connected > 0 && detail.connectedMs >= 0);
  assert.doesNotMatch(JSON.stringify(result), /private-route|"markup"|"cost"|"rates"/);
  const bill = await admin.api('statement', {tenant: 'ours', kind: 'ultra'});
  assert.equal(bill.entries[0].detail.cost, 750000);
  assert.equal(bill.entries[0].detail.route, 'private-route');
  assert.equal(wallet.balance('ours'), 98500000);
});

test('a site-direct trial receipt is scoped and visible without metering, credit changes or duplicate notes', async t => {
  const {enter, wallet, app} = await fixture(t);
  const tenant = 'ours',
    model = 'seedrealtime';
  const receipt = {
    tenant,
    model,
    receipt: randomBytes(32).toString('hex'),
    startedAt: 1700000000000,
    endedAt: 1700000040123,
  };
  const note = patch => noteDirectCall(wallet, tenant, {...receipt, ...patch}, app.auth.log.bind(null, '@trial'));
  for (const patch of [
    {tenant: 'elsewhere'},
    {receipt: randomUUID()},
    {model: 'images'},
    {model: 'unknown'},
    {endedAt: receipt.startedAt},
    {endedAt: Date.now() + 3600000},
    {transcript: 'text'},
    {cost: 123},
  ])
    assert.throws(() => note(patch));
  const live = ledger(':memory:', {trial: false});
  t.after(() => live.close());
  live.create(account(tenant));
  assert.throws(() => noteDirectCall(live, tenant, receipt, () => {}));
  assert.throws(() =>
    noteDirectCall(wallet, tenant, receipt, () => {
      throw Error('audit unavailable');
    })
  );
  assert.deepEqual(note(), {posted: true});
  assert.deepEqual(note(), {posted: false});
  assert.throws(() => note({model: 'ultra'}), /Conflicting/);
  const admin = await enter(),
    a = await enter(tenant),
    b = await enter('elsewhere');
  const page = await admin.api('statement', {tenant, kind: model});
  assert.equal(page.entries.length, 1);
  assert.deepEqual(page.serviceTotals, []);
  assert.deepEqual(page.entries[0].detail, {
    trial: true,
    model,
    meter: 'site-direct',
    status: 'unbilled',
    started: receipt.startedAt,
    durationMs: 40123,
  });
  assert.equal(page.entries[0].created, '2023-11-14 22:14:00');
  assert.equal((await admin.api('audit', {tenant})).rows.filter(r => r.action === 'call.direct').length, 1);
  const {entries, summary} = await a.api('statement', {kind: 'direct'});
  assert.equal(entries[0].delta, 0);
  assert.equal(entries[0].detail.model, model);
  assert.equal(entries[0].detail.durationMs, 40123);
  assert.equal(entries[0].detail.status, 'unbilled');
  assert.equal(entries[0].detail.estimate, undefined);
  assert.doesNotMatch(JSON.stringify(entries), /operator|@trial|transcript|cost|voiceSessionId/);
  assert.deepEqual(summary, [{kind: 'direct', count: 1, delta: 0, review: 0}]);
  assert.equal((await b.api('statement', {tenant})).entries.length, 0);
  assert.equal((await a.api('statement', {kind: 'ultra'})).entries.length, 0);
  assert.equal((await a.api('statement', {from: '2023-11-15'})).entries.length, 0);
  assert.equal(wallet.balance(tenant), 0);
  assert.equal(wallet.held(tenant), 0);
  assert.equal(wallet.reviews({tenant}).rows.length, 0);
});
test('operator-configured return links are visible only to the corresponding customer', async t => {
  const phone = 'https://customer.example/voice/';
  const {enter, wallet} = await fixture(t, {phones: {elsewhere: phone}});
  const a = await enter('ours'),
    b = await enter('elsewhere');
  const info = await a.api('overview', {tenant: 'elsewhere'});
  assert.equal(info.phone, origin + '/voice/cloud/');
  assert.ok(!JSON.stringify(info).includes(phone));
  assert.equal((await b.api('overview')).phone, phone);
  for (const bad of [
    'http://site.example/voice/',
    'https://u@site.example/voice/',
    phone + '?phone=other',
    phone + '#token',
    'https://site.example/admin/',
    'javascript:alert(0)',
  ])
    assert.throws(
      () => portal({ledger: wallet, publicURL: origin + '/console/', phones: {elsewhere: bad}, services: []}),
      /Invalid phone/
    );
});
test('an old customer tab cannot change or log out the account opened in a new tab', async t => {
  const {enter, app} = await fixture(t);
  const customer = await enter('ours');
  const {viewId} = await customer.api('status');
  const view = {'x-voice-view': viewId};
  assert.equal((await customer.api('overview', {}, view)).account.tenant, 'ours');
  await customer.api('ticket', {ticket: app.auth.grant('ticket', '@local', 'elsewhere').value});
  assert.equal(
    (await customer.submit('order', {method: 'application', credits: 137, request: randomUUID()}, view)).code,
    401
  );
  assert.equal((await customer.submit('logout', {}, view)).code, 401);
  assert.equal((await customer.api('overview')).account.tenant, 'elsewhere');
  assert.equal((await customer.api('orders')).rows.length, 0);
});
test('portal login isolates the two roles, checks the origin and burns a matching grant only once', async t => {
  const {client, app, advance} = await fixture(t);
  const staff = client(true),
    customer = client();
  assert.equal((await staff.submit('overview')).code, 401);
  assert.equal((await customer.submit('status', {}, {host: 'bad.example'})).code, 404);
  for (const headers of [{origin: 'https://bad.example'}, {'x-voice-client': ''}, {'content-type': 'text/plain'}])
    assert.equal((await customer.submit('pair', {}, headers)).code, 403);
  const pair = await staff.submit('pair');
  assert.match(
    pair.headers['set-cookie'][0],
    /__Secure-vv_staff_pending=.*Path=\/console\/control\/; HttpOnly; SameSite=Lax;.*Secure/
  );
  assert.deepEqual(await staff.api('poll'), {waiting: true});
  assert.throws(() => app.auth.approve(pair.data.code, '@local', 'ours'));
  app.auth.approve(pair.data.code, '@local');
  assert.throws(() => app.auth.approve(pair.data.code, '@local'));
  const authorized = await staff.submit('poll');
  assert.ok(authorized.data.ok);
  assert.equal((await staff.submit('poll', {}, {cookie: pair.cookie})).code, 400);
  assert.equal(
    (await customer.submit('overview', {}, {cookie: authorized.cookie.replace('vv_staff', 'vv_customer')})).code,
    401
  );
  assert.equal((await staff.api('overview')).tenants.length, 2);
  const other = await customer.api('pair');
  assert.throws(() => app.auth.approve(other.code, '@local'));
  app.auth.approve(other.code, '@local', 'ours');
  assert.ok((await customer.api('poll')).ok);
  assert.equal((await customer.api('overview')).account.tenant, 'ours');
  advance(2 * 3600_000 + 1);
  assert.equal((await staff.submit('overview')).code, 401);
  await customer.api('logout');
  assert.equal((await customer.api('status')).who, null);
  const grant = app.auth.grant('ticket', '@local', 'ours');
  advance(180001);
  assert.equal((await customer.submit('ticket', {ticket: grant.value})).code, 400);
  for (const u of [
    'http://voice.example/',
    'https://u:p@voice.example/',
    'https://voice.example/console/?x=1',
    'https://voice.example/injection/',
  ])
    assert.throws(() => validateSite(u));
});
test('activation, password change, reset, disable and tenant suspension revoke other devices', async t => {
  const {client, enter, advance, app} = await fixture(t);
  const staff = await enter(),
    a = client(),
    b = client();
  const login = 'person@example.com',
    tenant = 'ours';
  const manage = action => staff.api('user', {tenant, login, action});
  const {code} = await manage('invite');
  assert.equal((await a.submit('activate', {code, password: 'short'})).code, 400);
  const attempts = await Promise.all([
    a.submit('activate', {code, password}),
    a.submit('activate', {code, password}),
  ]);
  assert.deepEqual(attempts.map(r => r.code).sort(), [200, 400]);
  assert.equal((await b.submit('login', {login, password: 'wrong'})).code, 400);
  await b.api('login', {login: login.toUpperCase(), password, tenant: 'elsewhere'});
  assert.equal((await b.api('status')).who.tenant, tenant);
  await a.api('password', {password, next: password + '2'});
  assert.equal((await b.submit('overview')).code, 401);
  assert.equal((await b.submit('login', {login, password})).code, 400);
  await b.api('login', {login, password: password + '2'});
  await manage('disable');
  assert.equal((await a.submit('overview')).code, 401);
  assert.equal((await b.submit('overview')).code, 401);
  assert.equal((await b.submit('login', {login, password: password + '2'})).code, 400);
  await manage('enable');
  await b.api('login', {login, password: password + '2'});
  const reset = (await manage('reset')).code;
  assert.equal((await b.submit('overview')).code, 401);
  await b.api('activate', {code: reset, password});
  const users = await staff.api('users', {tenant});
  assert.doesNotMatch(JSON.stringify(users), /verifier|invitation|salt|local-test-only/);
  assert.equal(users.users[0].active, 1);
  assert.equal((await staff.submit('user', {tenant: 'elsewhere', login, action: 'reset'})).code, 400);
  await staff.api('save', {...account(tenant), revision: 1, enabled: false});
  await staff.api('save', {...account(tenant), revision: 2});
  assert.equal((await b.submit('overview')).code, 401);
  const expired = await manage('reset');
  advance(86400_001);
  assert.equal((await b.submit('activate', {code: expired.code, password})).code, 400);
  for (let i = 0; i < 3; i++) app.auth.throttle('test', 3);
  assert.throws(
    () => app.auth.throttle('test', 3),
    e => e.status === 429
  );
  advance(300001);
  app.auth.throttle('test', 3);
});
test('billing challenge binds a private owner proof to the configured site, one nonce and one tenant', async t => {
  const {client} = await fixture(t);
  const c = client(),
    {nonce} = await c.api('challenge');
  const sign = o =>
    createHmac('sha256', siteKey)
      .update(JSON.stringify(['vvoice-owner-v1', o, nonce]))
      .digest('hex');
  assert.equal((await c.submit('feishu', {nonce, proof: sign('https://other.example')})).code, 403);
  await c.api('feishu', {nonce, proof: sign(origin), tenant: 'elsewhere'});
  assert.equal((await c.api('status')).who.tenant, 'ours');
  assert.equal((await c.submit('feishu', {nonce, proof: sign(origin)})).code, 400);
  assert.equal((await c.submit('overview', {}, {}, 'control')).code, 401);
  assert.equal((await c.submit('adjust', {tenant: 'ours', amount: 1})).code, 404);
});
test('portal trial orders, review reservations, customer price projection and audit are tenant scoped', async t => {
  const {enter, wallet, token} = await fixture(t);
  const admin = await enter(),
    a = await enter('ours'),
    b = await enter('elsewhere');
  assert.deepEqual((await b.api('overview')).account.supported, []);
  const req = {method: 'application', credits: 20, tenant: 'elsewhere', request: randomUUID(), note: 'try'};
  const {order} = await a.api('order', req);
  assert.equal(order.tenant, 'ours');
  assert.equal((await a.api('order', req)).order.id, order.id);
  assert.equal((await a.submit('order', {...req, credits: 30})).code, 400);
  assert.equal((await b.api('orders', {tenant: 'ours'})).rows.length, 0);
  assert.equal((await b.submit('cancel', order)).code, 400);
  const decision = {tenant: 'ours', id: order.id, credits: 20, action: 'approve'};
  assert.equal((await admin.submit('decision', {...decision, credits: 21})).code, 400);
  assert.equal(wallet.balance('ours'), 0);
  await Promise.all([admin.api('decision', decision), admin.api('decision', decision)]);
  assert.equal(wallet.balance('ours'), 20 * unit);
  assert.equal((await a.submit('cancel', order)).code, 400);
  const cancel = (await a.api('order', {...req, request: randomUUID()})).order;
  assert.equal((await a.api('cancel', cancel)).status, 'cancelled');
  const reject = (await a.api('order', {...req, request: randomUUID()})).order;
  assert.equal((await admin.submit('decision', {...reject, action: 'reject'})).code, 400);
  assert.equal((await admin.api('decision', {...reject, action: 'reject', reply: '说明'})).status, 'rejected');
  const add = {amount: 2 * unit, receipt: 'example', tenant: 'ours', note: 'internal-only'};
  await admin.api('adjust', add);
  assert.equal((await admin.api('adjust', add)).posted, false);
  const c = wallet.open('ours', rates, 'ultra', 1, 'private-route');
  Object.assign(c.usage, {chatRequests: 1, prompt: 4, cached: 1, reportedUsdMicros: 12345});
  c.settle();
  assert.equal(wallet.reviewHold('ours'), 14);
  assert.equal((await admin.api('overview')).counts.reviews, 1);
  const bill = await a.api('statement', {tenant: 'elsewhere', kind: 'ultra'});
  assert.equal(bill.entries[0].detail.price.prompt, 4);
  assert.equal(bill.entries[0].delta, 0);
  assert.equal(bill.entries[0].reserved, 14);
  assert.equal((await b.api('statement', {tenant: 'ours'})).entries.length, 0);
  const info = JSON.stringify([await a.api('overview'), await a.api('statement'), await a.api('orders')]);
  assert.doesNotMatch(
    info,
    /internal-only|elsewhere|private-route|cost|rates|operator|markup|reportedUsdMicros|digest|verifier|fingerprint/
  );
  assert.ok(!info.includes(token));
  const resolve = {tenant: 'ours', id: 'call/' + c.id, decision: 'confirm', note: 'checked'};
  assert.equal((await admin.api('resolve', resolve)).change, -14);
  assert.equal((await admin.api('resolve', resolve)).posted, false);
  assert.equal((await admin.submit('resolve', {...resolve, decision: 'waive'})).code, 400);
  assert.equal(wallet.balance('ours'), 22 * unit - 14);
  assert.equal(wallet.held('ours'), 0);
  const after = await a.api('statement', {kind: 'ultra'});
  assert.deepEqual(
    after.entries.map(e => [e.kind, e.delta]),
    [
      ['review', -14],
      ['ultra', 0],
    ]
  );
  assert.ok(!Object.hasOwn(after, 'serviceTotals'));
  const totals = (await admin.api('statement', {tenant: 'ours', kind: 'ultra'})).serviceTotals;
  assert.deepEqual(totals, [
    {kind: 'ultra', count: 1, cost: 7, delta: 0, correction: -14, net: -14, shortfall: 0, review: 0},
  ]);
  assert.equal((await a.api('statement', {kind: 'images'})).entries.length, 0);
  assert.equal(
    (await admin.api('audit', {tenant: 'ours'})).rows.filter(r => r.action === 'review.confirm').length,
    1
  );
  assert.equal((await admin.api('reviews', {closed: true})).rows.length, 1);
  const page = await a.api('statement', {limit: 2});
  assert.equal((await a.api('statement', {before: page.next})).entries.length, 2);
});
test('trial opening is atomic and sanitized, an already debited legacy review can return credits only once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'trial.sqlite'),
    db = ledger(file),
    tenant = 'example';
  db.create(account(tenant));
  const created = '2026-01-01 11:22:33';
  const entries = [
    {
      id: 'call/one',
      kind: 'ultra',
      created,
      tenant,
      delta: -20,
      detail: {
        trial: true,
        markup: 2,
        cost: 10,
        usage: {chatRequests: 2, receipts: 1, ttsFailed: 1, prompt: 5, private: 'not allowed'},
        unconfirmed: 1,
        rates,
      },
    },
    {id: 'credit/first', kind: 'credit', created, tenant, delta: 100, detail: {note: 'private'}},
  ];
  const data = openingStatement(tenant, {entries}, 80);
  assert.doesNotMatch(JSON.stringify(data), /private|not allowed|call\/one/);
  assert.throws(() => importTrial(db, tenant, {...data, balance: 81}));
  assert.equal(db.balance(tenant), 0);
  importTrial(db, tenant, data);
  assert.throws(() => importTrial(db, tenant, data));
  assert.equal(db.balance(tenant), 80);
  const row = db.reviews({}).rows[0];
  assert.equal(db.decide(tenant, row.entry, 'waive', 'incomplete', 'operator').change, 20);
  assert.equal(db.decide(tenant, row.entry, 'waive', 'incomplete', 'operator').posted, false);
  assert.equal(db.balance(tenant), 100);
  db.store.db.prepare("UPDATE entries SET created=? WHERE kind='review'").run('2026-01-02 00:00:01');
  const verified = db.statement(tenant, {kind: 'ultra'}).serviceTotals[0];
  assert.deepEqual([verified.count, verified.delta, verified.correction, verified.net], [1, -20, 20, 0]);
  assert.equal(db.statement(tenant, {kind: 'ultra', to: '2026-01-01'}).serviceTotals[0].net, -20);
  assert.equal(db.statement(tenant, {kind: 'ultra', from: '2026-01-02'}).serviceTotals[0].net, 20);
  db.close();
  assert.throws(() => ledger(file, {trial: false}), /separate/);
  const live = ledger(join(dir, 'live.sqlite'), {trial: false});
  live.create(account(tenant));
  assert.throws(() => importTrial(live, tenant, data));
  live.close();
});
