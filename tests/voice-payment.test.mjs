import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import Stripe from 'stripe';
import {portal} from '../cloud/portal-api.mjs';
import {ledger} from '../cloud/ledger.mjs';
import {unit} from '../cloud/catalog.mjs';
import {orders} from '../cloud/orders.mjs';
import {identities} from '../cloud/identity.mjs';
import {stripeProcessor, disputedAmount} from '../cloud/stripe.mjs';

const base = 'https://voice.example/console/';
const who = {actor: 'person', tenant: 'one'};
const account = {name: 'Site', enabled: true, models: ['grok'], rates: {grokIn: 1, grokOut: 2}, concurrency: 1};
function store(t, {trial = true} = {}) {
  const db = ledger(':memory:', {trial});
  t.after(() => db.close());
  db.create({...account, tenant: 'one'});
  db.create({...account, tenant: 'two'});
  return {db, auth: identities(db)};
}
const secret = 'whsec_local0000000';
function fixture(t, publicURL = base) {
  const {db, auth} = store(t);
  const stripe = new Stripe('sk_test_local0000');
  const adapter = stripeProcessor({
    VOICE_STRIPE_MODE: 'test',
    VOICE_STRIPE_KEY: 'sk_test_local0000',
    VOICE_STRIPE_WEBHOOK: secret,
  });
  const charge = {
    paid: true,
    amount: 500,
    amount_refunded: 0,
    currency: 'usd',
    payment_intent: 'pi_one',
    disputed: false,
  };
  let session,
    calls = 0,
    lose = false;
  const processor = {
    ...adapter,
    async create(order, url) {
      assert.equal(url, publicURL);
      assert.equal(order.tenant, 'one');
      assert.equal(order.cents, 500);
      assert.equal(order.credits, 500);
      calls++;
      session ??= {
        id: 'cs_test_localsession',
        metadata: {order: order.id, product: 'vvoice'},
        client_reference_id: order.id,
        mode: 'payment',
        currency: 'usd',
        amount_total: order.cents,
        livemode: false,
        status: 'open',
        url: 'https://checkout.stripe.com/c/pay/test',
        payment_status: 'unpaid',
      };
      if (lose) {
        lose = false;
        throw Error('lost response');
      }
      return session;
    },
    async read(id) {
      assert.equal(id, session.id);
      return structuredClone(session);
    },
  };
  const shop = orders(db, auth, {base: publicURL, processor});
  const open = () =>
    shop.checkout(who, {method: 'test', pack: 'starter', request: randomUUID(), credits: 1, cents: 1});
  const paid = () =>
    Object.assign(session, {
      status: 'complete',
      payment_status: 'paid',
      url: null,
      payment_intent: {
        id: 'pi_one',
        status: 'succeeded',
        amount_received: 500,
        currency: 'usd',
        livemode: false,
        latest_charge: charge,
      },
      line_items: {data: [{quantity: 1, currency: 'usd', amount_total: 500}], has_more: false},
    });
  function signed(type = 'checkout.session.completed', override = {}) {
    const payload = JSON.stringify({
      type,
      object: 'event',
      livemode: false,
      data: {object: type.startsWith('charge.') ? charge : session},
      ...override,
    });
    const signature = stripe.webhooks.generateTestHeaderString({payload, secret});
    return {payload, signature};
  }
  function send(type, override) {
    const {payload, signature} = signed(type, override);
    return shop.webhook(Buffer.from(payload), signature);
  }
  return {
    shop,
    db,
    open,
    processor,
    signed,
    paid,
    send,
    charge,
    session: () => session,
    lose: () => (lose = true),
    calls: () => calls,
  };
}

test('loopback portal verifies the unmodified HTTP body, credits once and reflects a partial refund', async t => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port,
    publicURL = origin + '/voice/console/';
  const {db, processor, paid, signed, charge} = fixture(t, publicURL);
  const app = portal({ledger: db, publicURL, services: ['grok'], processor});
  server.on('request', app.handle);
  let cookie = '';
  const post = async (name, data = {}) => {
    const r = await fetch(publicURL + 'api/' + name, {
      method: 'POST',
      redirect: 'error',
      headers: {origin, cookie, 'x-voice-client': 'portal', 'content-type': 'application/json'},
      body: JSON.stringify(data),
    });
    assert.equal(r.status, 200);
    if (r.headers.has('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
    return r.json();
  };
  const notify = async ({payload, signature}) => {
    const r = await fetch(publicURL + 'stripe/webhook', {
      method: 'POST',
      redirect: 'error',
      body: payload,
      headers: {'content-type': 'application/json', 'stripe-signature': signature},
    });
    const {received} = await r.json();
    assert.equal(received, r.status === 200);
    return r.status;
  };
  await post('ticket', {ticket: app.auth.grant('ticket', '@acceptance', 'one').value});
  assert.equal((await post('status')).mode, 'test');
  const {order} = await post('order', {
    method: 'test',
    pack: 'starter',
    request: randomUUID(),
    tenant: 'two',
    credits: 999,
  });
  assert.equal(order.credits, 500);
  assert.equal((await post('refresh', {id: order.id})).order.status, 'open');
  paid();
  const event = signed();
  assert.equal(await notify({...event, payload: event.payload + ' '}), 400);
  assert.equal((await post('overview')).account.balance, 0);
  assert.deepEqual(await Promise.all([notify(event), notify(event)]), [200, 200]);
  assert.equal((await post('overview')).account.balance, 500 * unit);
  charge.amount_refunded = 100;
  assert.equal(await notify(signed('charge.refunded')), 200);
  assert.equal(await notify(event), 200);
  const account = (await post('overview')).account;
  assert.equal(account.balance, 400 * unit);
  assert.equal((await post('orders')).rows[0].status, 'partial');
  assert.deepEqual(
    (await post('statement')).entries.map(e => e.delta),
    [-100 * unit, 500 * unit]
  );
  assert.equal(db.balance('two'), 0);
});

test('Checkout uses the server price and a signed webhook with retrieved paid evidence, never the return page', async t => {
  const {shop, db, open, send, paid, charge, session} = fixture(t);
  const {order, url} = await open();
  assert.equal(url, 'https://checkout.stripe.com/c/pay/test');
  assert.equal(order.status, 'open');
  assert.equal(order.cents, 500);
  assert.equal(order.credits, 500);
  assert.equal(db.balance('one'), 0);
  assert.equal((await shop.refresh('one', order.id)).order.status, 'open');
  await assert.rejects(shop.refresh('two', order.id));
  await assert.rejects(shop.webhook(Buffer.from('{}'), 'invalid'), e => e.status === 400);
  await assert.rejects(send('checkout.session.completed', {livemode: true}));
  session().status = 'complete';
  await send();
  assert.equal(db.balance('one'), 0);
  assert.equal(shop.history().rows[0].status, 'processing');
  paid();
  for (const [target, key, value] of [
    [session(), 'amount_total', 1],
    [session(), 'mode', 'subscription'],
    [session(), 'livemode', true],
    [session().payment_intent, 'amount_received', 2],
    [session().line_items.data[0], 'quantity', 2],
    [charge, 'currency', 'cny'],
    [charge, 'paid', false],
    [charge, 'amount_refunded', 800],
  ]) {
    const old = target[key];
    target[key] = value;
    await assert.rejects(send());
    assert.equal(db.balance('one'), 0);
    target[key] = old;
  }
  await Promise.all([send(), send('checkout.session.async_payment_succeeded'), shop.refresh('one', order.id)]);
  assert.equal(db.balance('one'), 500 * unit);
  assert.equal(db.balance('two'), 0);
  assert.equal(db.recent('one').length, 1);
  assert.equal(shop.history().rows[0].status, 'credited');
  assert.doesNotMatch(JSON.stringify(shop.history()), /cs_test|pi_one|session|fingerprint/);
});

test('verified refunds, disputes and replay reverse only the current net balance, including already spent credits', async t => {
  const {db, open, send, paid, charge, shop} = fixture(t);
  await open();
  paid();
  await send();
  db.adjust('one', 'used', -400 * unit);
  charge.amount_refunded = 125;
  await send('charge.refunded');
  await send('charge.refunded');
  assert.equal(db.balance('one'), -25 * unit);
  assert.throws(() => db.open('one', account.rates, 'grok'));
  charge.disputed = true;
  await send('charge.dispute.created');
  assert.equal(db.balance('one'), -400 * unit);
  charge.disputed = false;
  await send('charge.dispute.closed');
  assert.equal(db.balance('one'), -25 * unit);
  charge.amount_refunded = 0;
  await send('charge.refunded');
  assert.equal(db.balance('one'), -25 * unit);
  charge.amount_refunded = 500;
  await send('charge.refunded');
  await send();
  assert.equal(db.balance('one'), -400 * unit);
  assert.equal(shop.history().rows[0].status, 'refunded');
  assert.equal(db.recent('one').filter(r => r.kind === 'credit').length, 1);
});

test('an interrupted checkout can be reconciled without opening another order', async t => {
  const {db, open, lose, shop, paid, send, calls} = fixture(t);
  lose();
  await assert.rejects(open(), /lost/);
  assert.equal(shop.history().rows[0].status, 'starting');
  paid();
  await send();
  assert.equal(db.balance('one'), 500 * unit);
  assert.equal(shop.history().rows[0].status, 'credited');
  assert.equal(calls(), 1);
});

test('orders expire without credit and unsafe redirect URLs fail closed', async t => {
  const {db, open, shop, session, send} = fixture(t);
  const {order} = await open();
  session().url = 'https://checkout.stripe.com.invalid/';
  await assert.rejects(shop.refresh('one', order.id));
  session().status = 'expired';
  await send('checkout.session.expired');
  assert.equal(shop.history().rows[0].status, 'expired');
  assert.equal(db.balance('one'), 0);
});
test('a won dispute on a previously disputed charge restores just the contested amount', async t => {
  const {db, open, send, paid, charge} = fixture(t);
  await open();
  paid();
  await send();
  charge.id = 'ch_any';
  charge.disputed = true;
  const claim = {charge: charge.id, currency: 'usd', amount: 75, status: 'under_review'};
  const page = {data: [claim], has_more: false};
  charge.contested = disputedAmount(charge, page);
  await send('charge.dispute.created');
  assert.equal(db.balance('one'), 425 * unit);
  claim.status = 'won';
  charge.contested = disputedAmount(charge, page);
  await send('charge.dispute.closed');
  assert.equal(db.balance('one'), 500 * unit);
  assert.throws(() => disputedAmount(charge, {...page, has_more: true}));
  assert.throws(() => disputedAmount(charge, {data: [{...claim, charge: 'ch_wrong'}]}));
});
test('live mode has no trial grants, sandbox and live keys cannot be interchanged', async t => {
  assert.equal(stripeProcessor({}), null);
  assert.throws(() =>
    stripeProcessor({VOICE_STRIPE_MODE: 'live', VOICE_STRIPE_KEY: 'sk_test_example', VOICE_STRIPE_WEBHOOK: secret})
  );
  assert.throws(() =>
    stripeProcessor({VOICE_STRIPE_MODE: 'test', VOICE_STRIPE_KEY: 'sk_live_example', VOICE_STRIPE_WEBHOOK: secret})
  );
  const {db, auth} = store(t, {trial: false});
  assert.throws(() => orders(db, auth, {base}));
  assert.throws(() => orders(db, auth, {base, processor: {live: false}}));
  const shop = orders(db, auth, {base, processor: {live: true}});
  await assert.rejects(shop.checkout(who, {method: 'application', credits: 100, request: randomUUID()}));
  await assert.rejects(shop.checkout(who, {method: 'test', pack: 'starter', request: randomUUID()}));
  await assert.rejects(shop.checkout(who, {method: 'live', pack: 'other', request: randomUUID()}));
  assert.equal(shop.history().rows.length, 0);
});
