import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID, randomBytes} from 'node:crypto';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve, join} from 'node:path';
import {connect, database} from '../cloud/hosted/database.mjs';
import {billing} from '../cloud/hosted/billing.mjs';
import {siteMeter} from '../cloud/hosted/meter.mjs';
import {preview} from '../cloud/hosted/vercel.mjs';
import {extractTrial, restoreTrial} from '../cloud/hosted/import.mjs';
import {credentials, identities} from '../cloud/identity.mjs';
import {ledger} from '../cloud/ledger.mjs';
import {orders} from '../cloud/orders.mjs';
import {apiCost, apiTariff} from '../cloud/api-prices.mjs';
import {nexusModel} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {sessionCookies, signature} from '../cloud/hosted/link.mjs';

const bin = process.env.VOICE_PG_BIN;
const origin = 'https://install.example',
  host = 'preview.example';
const profile = {
  tenant: 'trial',
  name: 'Fixture',
  models: ['ultra', 'seedrealtime', 'seeduplex', 'reactions','board','deepseek-images','summary'],
  concurrency: 1,
  enabled: true,
  tariff: apiTariff,
};
test('the portal and meter pool concurrent requests without pipelining through Supavisor', async () => {
  for (const role of ['voice_web', 'voice_meter']) {
    // Construction is lazy. Do not open a socket or use an environment credential.
    const db = connect({
      host: 'aws-0-ap-northeast-2.pooler.supabase.com',
      ref: 'x'.repeat(20),
      password: 'x'.repeat(32),
      ca: '-----BEGIN CERTIFICATE-----',
    }, role);
    try {
      assert.equal(db.options.port[0], 6543);
      assert.equal(db.options.max_pipeline, 1);
      assert.equal(db.options.prepare, false);
      assert.equal(db.options.max, role === 'voice_web' ? 2 : 3);
    } finally {
      await db.end();
    }
  }
});

test('only the portal cookies may cross the site bridge', () => {
  const customer = '__Secure-vv_customer=' + credentials.token();
  assert.equal(sessionCookies('app=private; ' + customer + '; unrelated=skip'), customer);
  assert.equal(sessionCookies('__Secure-vv_customer=invalid; api=other'), '');
});

// Explicit opt-in. Never read PGURL, access a host listener, attach to an
// existing cluster or use a hosted database. The directory is private.
test(
  'Vercel handler, isolated Postgres and site meter',
  {skip: !bin && 'set VOICE_PG_BIN to pg_config --bindir'},
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'v-voice-pg-'));
    const data = join(root, 'data'),
      port = 55487;
    const pg = (tool, args) =>
      execFileSync(join(bin, tool), args, {
        cwd: root,
        env: {
          HOME: root,
          PATH: bin + ':/usr/bin:/bin',
          LANG: 'C',
          PGHOST: root,
          PGPORT: String(port),
          PGUSER: 'fixture',
          PGDATABASE: 'postgres',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    let started = false;
    const pools = [];
    let server;
    t.after(async () => {
      server?.close();
      await Promise.all(pools.map((sql) => sql.end({timeout: 2})));
      if (started) pg('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
      rmSync(root, {recursive: true, force: true});
    });
    pg('initdb', [
      '-D',
      data,
      '-U',
      'fixture',
      '--no-locale',
      '--encoding=UTF8',
      '--auth-local=trust',
      '--auth-host=reject',
      '--no-sync',
    ]);
    pg('pg_ctl', [
      '-D',
      data,
      '-l',
      join(root, 'test.log'),
      '-o',
      `-k '${root}' -h '' -p ${port} -F`,
      '-w',
      'start',
    ]);
    started = true;
    const migration = (name) => resolve(import.meta.dirname, '../supabase/migrations/', name);
    pg('psql', [
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-1',
      '-f',
      migration('20270101144421_voice_trial.sql'),
      '-f',
      migration('20270101150340_voice_meter_receipt.sql'),
      '-f',
      migration('20270101162400_voice_board.sql'),
      '-c',
      'alter role voice_meter login; alter role voice_web login;',
    ]);
    const pool = (user) => {
      const db = database({host: root, port, user, database: 'postgres', ssl: false}, user);
      pools.push(db);
      return db;
    };
    const sql = pool('voice_web'),
      rootDb = pool('fixture'),
      meter = pool('voice_meter');
    const app = billing(sql),
      {
        ledger: store,
        hosted: {auth, admin, shop},
      } = app;
    const doAdmin = (route, body) => admin('@staff', route, {tenant: 'trial', ...body}, {account: (a) => a});
    const {token} = await doAdmin('create', profile);
    await doAdmin('create', {...profile, tenant: 'other'});
    await rootDb`insert into voice_trial.sites values('voice_meter','trial')`;
    const proxy = randomBytes(32).toString('hex');
    const serve = preview({
      env: {VERCEL_ENV: 'preview', VERCEL_URL: host, VOICE_TRIAL_BOARD:'deepseek'},
      db: sql,
      config: {tenant: 'trial', origin, services: profile.models.slice(0,4), proxy},
    });
    server = createServer(serve);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    function api(path, body = {}, cookie = '', extra = {}) {
      return new Promise((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: server.address().port,
            method: 'POST',
            path,
            headers: {
              host,
              origin: 'https://' + host,
              'content-type': 'application/json',
              'x-voice-client': 'portal',
              cookie,
              ...extra,
            },
          },
          (res) => {
            const chunks = [];
            res
              .on('data', (c) => chunks.push(c))
              .once('end', () =>
                resolve({
                  status: res.statusCode,
                  cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
                  data: JSON.parse(Buffer.concat(chunks)),
                })
              );
          }
        );
        req.on('error', reject);
        req.end(JSON.stringify(body));
      });
    }
    await t.test('RLS, role boundaries and signed site access', async () => {
      assert.equal((await api('/api/status', {}, '', {origin})).status, 403);
      assert.equal((await api('/api/status', {}, '', {'x-voice-install': 'forged'})).status, 403);
      assert.equal((await api('/control/overview')).status, 401);
      assert.equal((await api('/api/entry?voicePath=api/status')).data.mode, 'simulation');
      const [{all}] = await rootDb`select bool_and(relrowsecurity) as all from pg_class
      where relnamespace='voice_trial'::regnamespace and relkind='r'`;
      assert.ok(all);
      for (const attempt of [
        () => meter`select * from voice_trial.users`,
        () => meter`select voice_trial.meter('catalog','other')`,
        () => sql`select voice_trial.meter('catalog','trial')`,
        () => sql`delete from voice_trial.entries`,
        () => sql`update voice_trial.grants set actor='bypass'`,
      ])
        await assert.rejects(
          async () => {
            await attempt();
          },
          (e) => e.code === '42501'
        );
    });
    let customer;
    await t.test('invites, login, password change, stale forms and tenant isolation', async () => {
      const {code} = await doAdmin('user', {login: 'test-user', action: 'invite'});
      const pass = credentials.token(),
        next = credentials.token();
      const attempts = await Promise.all([1, 2].map(() => api('/api/activate', {code, password: pass})));
      assert.deepEqual(attempts.map((x) => x.status).sort(), [200, 400]);
      const cookie = attempts.find((x) => x.cookie).cookie;
      assert.equal((await api('/control/overview', {}, cookie)).status, 401);
      assert.equal((await api('/api/overview', {tenant: 'other'}, cookie)).data.account.tenant, 'trial');
      assert.equal((await api('/api/password', {password: pass, next}, cookie)).status, 200);
      assert.equal((await api('/api/status', {}, cookie)).data.who, null);
      const login = await api('/api/login', {login: 'test-user', password: next});
      customer = login.cookie;
      assert.ok(customer.startsWith('__Secure-vv_customer='));
      const old = await api('/api/order', {}, customer, {'x-voice-view': 'stale'});
      assert.equal(old.status, 401);
      const ticket = await auth.grant('ticket', '@staff');
      const claims = await Promise.all([1, 2].map(() => api('/control/ticket', {ticket: ticket.value})));
      assert.deepEqual(claims.map((c) => c.status).sort(), [200, 400]);
      const actor = claims.find((c) => c.cookie).cookie;
      const result = await api('/control/overview', {}, actor);
      assert.equal(result.data.tenants.length, 2);
      assert.equal(result.data.tenants[0].tenant, 'trial', 'open on the installed tenant after a reload');
      assert.doesNotMatch(JSON.stringify(result), /digest|verifier|password/);
      assert.equal((await api('/api/overview', {}, actor)).status, 401);
    });
    await t.test('both website entries return only the installed Cloud Run phones', async () => {
      const path = 'api/overview', time = String(Date.now()), ip = '192.0.2.20';
      const headers = {
        origin,
        'x-voice-time': time,
        'x-voice-address': ip,
        'x-voice-install': signature(proxy, time, 'POST', path, ip, {cookie: customer}, Buffer.from('{}')),
      };
      for (const extra of [{}, headers]) {
        const {status, data} = await api('/' + path, {}, customer, extra);
        assert.equal(status, 200);
        assert.equal(data.phone, undefined);
        assert.equal(data.feishu, extra === headers);
        assert.deepEqual(data.installations, [
          {label: '个人 V', href: origin + '/voice/run/'},
          {label: 'Mirror V', href: origin + '/voice/run-mirror/'},
        ]);
      }
      assert.equal((await api('/' + path, {tenant: 'other'}, customer, headers)).status, 403);
    });
    await t.test('concurrent simulation, approval, manual adjustment and idempotency', async () => {
      const payload = {
        request: randomUUID(),
        method: 'simulation',
        pack: 'starter',
        credits: 999999,
        tenant: 'other',
      };
      const responses = await Promise.all(
        Array.from({length: 6}, () => api('/api/order', payload, customer))
      );
      assert.ok(responses.every((r) => r.status === 200 && r.data.order.credits === 500));
      assert.equal(new Set(responses.map((r) => r.data.order.id)).size, 1);
      assert.equal((await api('/api/order', {...payload, pack: 'pro'}, customer)).status, 400);
      assert.equal((await api('/api/order', {...payload, method: 'live'}, customer)).status, 400);
      const request = await api(
        '/api/order',
        {request: randomUUID(), method: 'application', credits: 25},
        customer
      );
      const approve = {id: request.data.order.id, credits: 25, action: 'approve'};
      await Promise.all([1, 2, 3].map(() => doAdmin('decision', approve)));
      await assert.rejects(doAdmin('decision', {...approve, action: 'reject', reply: 'test'}));
      const adjust = {receipt: 'check', amount: 123456, note: 'test'};
      const edits = await Promise.all([1, 2].map(() => doAdmin('adjust', adjust)));
      assert.deepEqual(edits.map((r) => r.posted).sort(), [false, true]);
      assert.equal((await store.profile('trial')).funds.balance, 525123456);
      assert.equal((await store.profile('other')).funds.balance, 0);
      assert.equal((await shop.history({tenant: 'trial'})).rows.length, 2);
      assert.equal((await api('/api/orders', {tenant: 'other'}, customer)).data.rows.length, 2);
    });
    const outbox = join(root, 'outbox.sqlite');
    const owner = siteMeter(meter, 'trial', outbox);
    await owner.recover();
    const a = owner.byHash(credentials.digest(token));
    assert.equal(a.tenant, 'trial');
    const open = (db = owner) => db.open('trial', a.rates, 'ultra', 1, nexusModel, 'delivered', apiTariff);
    await t.test(
      'admission lock, reservations, actual 2x posting and replay after a lost response',
      async () => {
        const competing = await Promise.allSettled([open(), open()]);
        assert.equal(competing.filter((x) => x.status === 'fulfilled').length, 1);
        const call = competing.find((x) => x.value).value;
        call.connected();
        Object.assign(call.usage, {
          audioBytes16k: 32000,
          chatRequests: 1,
          receipts: 1,
          prompt: 30,
          cached: 2,
          completion: 10,
          ttsChars: 5,
        });
        assert.ok(await call.checkpoint());
        const {funds} = await store.profile('trial');
        assert.ok(funds.held > 0);
        await assert.rejects(doAdmin('adjust', {receipt: 'overspend', note: 'test', amount: -funds.balance}));
        await Promise.all([call.settle(), call.settle()]);
        const [row] = await meter`select * from voice_trial.call_receipt('trial',${call.id})`;
        assert.equal(row.held, 0);
        assert.equal(row.delta, -2 * row.detail.cost);
        await meter`select voice_trial.meter('settle','trial',${call.id})`;
        const list = await store.statement('trial', {kind: 'ultra'});
        assert.equal(list.entries.length, 1);
        assert.equal(list.serviceTotals[0].net, row.delta);
        assert.equal((await meter`select * from voice_trial.call_receipt('other',${call.id})`).length, 0);
        const publicRows = (await api('/api/statement', {kind: 'ultra', tenant: 'other'}, customer)).data;
        assert.equal(publicRows.entries.length, 1);
        assert.equal(publicRows.entries[0].detail.cost, undefined);
        assert.equal(publicRows.entries[0].detail.estimate, -row.delta);
        assert.equal(publicRows.entries[0].detail.route, undefined);
        assert.equal((await store.statement('trial', {limit: 1})).next, list.entries[0].seq);
      }
    );
    await t.test('one active phone can draw, search and summarize with independent replay-safe receipts', async () => {
      const start = (kind) => owner.open('trial', a.rates, kind, 1, kind === 'deepseek-images' ?
        'deepseek/text_to_image' : 'deepseek-flash', undefined, apiTariff);
      const before = (await store.profile('trial')).funds.balance;
      const [call, board, summary, photo] = await Promise.all([open(),start('board'),start('summary'),start('deepseek-images')]);
      const active = (await store.profile('trial')).funds;
      assert.equal(active.active,1);
      const searchCost = apiCost({imageSearch:1});
      assert.equal(active.held,searchCost*2);
      await assert.rejects(open());
      const extra = await Promise.all(Array.from({length:5},()=>start('board')));
      await assert.rejects(start('summary'));
      await Promise.all(extra.map(x=>x.settle('failed')));
      await call.settle();
      assert.equal((await store.profile('trial')).funds.active,0);
      const cached = {flashInput:120, flashCached:1400, flashOutput:67};
      const peak = {flashPeakInput:801, flashPeakCached:300, flashPeakOutput:247};
      for (const [job,units] of [[board,cached],[summary,peak]])
        Object.assign(job.usage,{chatRequests:1, receipts:1, flashUnits:units});
      photo.usage.images=1;
      await Promise.all([board.settle(),summary.settle(),photo.settle()]);
      const after = (await store.profile('trial')).funds;
      assert.equal(after.held,0);
      assert.equal(before-after.balance,2*(apiCost(cached)+apiCost(peak)+searchCost));
      for(const [kind,qty] of [['board',cached],['summary',peak],['deepseek-images',{imageSearch:1}]]){
        const list=(await api('/api/statement',{kind},customer)).data;
        const paid=list.entries.filter(row=>row.delta<0);
        assert.equal(paid.length,1);
        assert.deepEqual(paid[0].detail.qty,qty);
        assert.equal(paid[0].delta,-2*apiCost(qty));
        assert.equal(paid[0].detail.cost,undefined);
        assert.equal(paid[0].detail.usage,undefined);
      }
    });
    await t.test('crash recovery requires review, repeated confirmations debit once', async () => {
      const call = await open();
      call.usage.ttsChars = 12;
      await call.checkpoint();
      await owner.close();
      const db = siteMeter(pool('voice_meter'), 'trial', outbox);
      await db.recover();
      const [{entry, reserved}] = (await doAdmin('reviews')).rows;
      assert.ok(reserved > 0);
      const decision = {id: entry, decision: 'confirm', note: 'verified'};
      const [x, y] = await Promise.all([1, 2].map(() => doAdmin('resolve', decision)));
      assert.notEqual(x.posted, y.posted);
      assert.equal((await store.profile('trial')).funds.held, 0);
      const list = await store.statement('trial', {kind: 'ultra'});
      assert.equal(list.serviceTotals[0].correction, -reserved);
      await db.close();
    });
    await t.test('outbox survives an interrupted response without duplicate charges', async () => {
      const db = pool('voice_meter');
      let unavailable = false;
      const flaky = (strings, ...args) => {
        if (args[0] === 'settle' && unavailable) throw Error('simulated outage');
        return db(strings, ...args);
      };
      flaky.end = db.end;
      flaky.json = db.json;
      const site = siteMeter(flaky, 'trial', outbox);
      await site.recover();
      const job = await open(site);
      job.usage.ttsChars = 10;
      unavailable = true;
      await assert.rejects(job.settle());
      await assert.rejects(open(site));
      await assert.rejects(site.close());
      const next = siteMeter(pool('voice_meter'), 'trial', outbox);
      await next.recover();
      const list = await store.statement('trial', {kind: 'ultra'});
      assert.equal(list.entries.filter((e) => e.id === 'call/' + job.id && e.delta < 0).length, 1);
      assert.equal((await store.profile('trial')).funds.active, 0);
      await next.close();
    });
    await t.test('disable and rotation invalidate existing sessions and older revisions', async () => {
      await doAdmin('save', {...profile, enabled: false, revision: 1});
      assert.equal((await api('/api/status', {}, customer)).data.who, null);
      await assert.rejects(doAdmin('rotate', {revision: 1}));
      await doAdmin('save', {...profile, revision: 2});
      assert.equal((await api('/api/status', {}, customer)).data.who, null);
      assert.equal((await doAdmin('audit')).versions.length, 3);
    });
    await t.test('the old trial imports once with the same balances and historical rates', async () => {
      const file = join(root, 'old.db');
      const old = ledger(file);
      orders(old, identities(old));
      const tenant = 'legacy';
      old.create({...profile, tenant});
      old.store.record(tenant, 'credit/open', 'credit', 1e9, {
        trial: true,
        meter: 'opening',
        note: 'not exported',
      });
      const a = old.profile(tenant);
      const call = old.open(tenant, a.rates, 'ultra', 1, nexusModel, 'delivered', apiTariff);
      call.connected();
      call.usage.ttsChars = 10;
      call.settle('complete');
      const before = old.balance(tenant);
      old.close();
      const rows = extractTrial(file);
      assert.doesNotMatch(JSON.stringify(rows), /not exported/);
      assert.ok((await restoreTrial(rootDb, rows)).created);
      assert.equal((await restoreTrial(rootDb, rows)).created, false);
      assert.equal((await store.profile(tenant)).funds.balance, before);
      await assert.rejects(restoreTrial(rootDb, {...rows, balance: 0}));
    });
  }
);
