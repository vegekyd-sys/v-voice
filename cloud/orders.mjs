import {randomUUID} from 'node:crypto';
import {unit} from './catalog.mjs';

// Values are denominated in USD cents and whole credits. The browser selects
// an offer by ID. There are no client supplied prices, return URLs or owners.
export const packs = [
  {id: 'starter', cents: 500, credits: 500},
  {id: 'pro', cents: 2000, credits: 2000},
  {id: 'team', cents: 5000, credits: 5000},
];
export const methods = ['application', 'test', 'live'];
const bad = () => Error('订单信息不匹配，请联系管理员');
const usable = order => order && ['starting', 'open', 'processing'].includes(order.status);
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const fields = 'id,tenant,actor,method,credits,cents,status,created,changed,note,reply,refunded,disputed,pack';

export function orders(ledger, identity, {processor = null, base, offers = packs} = {}) {
  const {db, transaction, record} = ledger.store;
  if (
    !Array.isArray(offers) ||
    !offers.length ||
    new Set(offers.map(p => p.id)).size !== offers.length ||
    offers.some(
      p =>
        !/^[a-z][a-z0-9_-]{1,31}$/.test(p.id) ||
        ![p.credits, p.cents].every(n => Number.isSafeInteger(n) && n > 0 && n <= 1000000)
    )
  )
    throw Error('Invalid offers');
  const mode = processor?.live ? 'live' : processor ? 'test' : 'trial';
  if (ledger.trial !== (mode !== 'live')) throw Error('Billing mode mismatch');
  db.exec(`
    CREATE TABLE IF NOT EXISTS topups(
      id TEXT PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL, method TEXT NOT NULL,
      request TEXT NOT NULL, fingerprint TEXT NOT NULL, status TEXT NOT NULL,
      pack TEXT, credits INTEGER NOT NULL, cents INTEGER NOT NULL, note TEXT NOT NULL,
      session TEXT UNIQUE, intent TEXT UNIQUE, reply TEXT, operator TEXT,
      refunded INTEGER DEFAULT 0, disputed INTEGER DEFAULT 0, reversed INTEGER DEFAULT 0, revision INTEGER DEFAULT 0,
      created TEXT DEFAULT CURRENT_TIMESTAMP, changed TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(tenant,request)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS topups_tenant_status ON topups(tenant,status);
  `);
  const byId = id => db.prepare('SELECT * FROM topups WHERE id=?').get(id);
  const display = id => db.prepare('SELECT ' + fields + ' FROM topups WHERE id=?').get(id);
  const change = db.prepare(`UPDATE topups SET status=?,operator=?,reply=?,changed=CURRENT_TIMESTAMP WHERE id=?`);
  function history({tenant, before = Number.MAX_SAFE_INTEGER, limit = 30, status = ''} = {}) {
    if (
      !Number.isSafeInteger(before) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      typeof status !== 'string'
    )
      throw Error('请检查订单筛选');
    const rows = db
      .prepare(
        `SELECT rowid AS seq,${fields} FROM topups WHERE
      (? IS NULL OR tenant=?) AND (?='' OR status=?) AND rowid<? ORDER BY rowid DESC LIMIT ?`
      )
      .all(tenant ?? null, tenant ?? null, status, status, before, limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    return {rows, next: more ? rows.at(-1).seq : null};
  }
  function begin({actor, tenant}, input) {
    if (!ledger.profile(tenant)?.enabled || !actor) throw Error('租户未启用');
    const {request, method, note = ''} = input;
    const manual = method === 'application';
    if (
      typeof request !== 'string' ||
      !idPattern.test(request) ||
      typeof note !== 'string' ||
      note.length > 120 ||
      (manual ? mode === 'live' : !processor || method !== mode)
    )
      throw Error('请选择有效的充值方式');
    const offer = offers.find(p => p.id === input.pack);
    const credits = manual ? input.credits : offer?.credits,
      cents = manual ? 0 : offer?.cents;
    if (!Number.isInteger(credits) || credits < 1 || credits > 1_000_000)
      throw Error('积分需为 1 至 1,000,000 的整数');
    const pack = manual ? null : offer.id;
    const fingerprint = JSON.stringify([actor, method, credits, cents, pack, note]);
    return transaction(() => {
      const old = db.prepare('SELECT * FROM topups WHERE tenant=? AND request=?').get(tenant, request);
      if (old) {
        if (old.fingerprint !== fingerprint) throw bad();
        return old;
      }
      if (
        db
          .prepare(
            `SELECT count(*) n FROM topups WHERE tenant=? AND status IN ('pending','starting','open','processing')`
          )
          .get(tenant).n >= 12
      )
        throw Error('待处理订单较多，请先核对充值记录');
      const id = randomUUID();
      db.prepare(
        `INSERT INTO topups(id,tenant,actor,method,request,fingerprint,status,pack,credits,cents,note)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        id,
        tenant,
        actor,
        method,
        request,
        fingerprint,
        manual ? 'pending' : 'starting',
        pack,
        credits,
        cents,
        note.trim()
      );
      identity.log(actor, tenant, 'order.request', id);
      return byId(id);
    });
  }
  function grant(order, actor, reply) {
    const {tenant, id, method, credits} = order;
    record(tenant, 'order/' + id, 'credit', credits * unit, {order: id, method, operator: actor});
    change.run('credited', actor, reply, id);
    identity.log(actor, tenant, 'order.credited', id);
  }
  function decide(actor, {id, action, reply = '', tenant, credits}) {
    if (
      !['approve', 'reject', 'cancel'].includes(action) ||
      typeof reply !== 'string' ||
      reply.length > 160 ||
      (action === 'reject' && !reply.trim())
    )
      throw Error('请选择处理方式并注明拒绝原因');
    return transaction(() => {
      const order = byId(id);
      if (!order || order.tenant !== tenant || order.credits !== credits || order.method !== 'application')
        throw bad();
      const target = {approve: 'credited', reject: 'rejected', cancel: 'cancelled'}[action];
      if (order.status === target) return display(id);
      if (order.status !== 'pending') throw Error('订单已处理，请刷新');
      if (action === 'approve') {
        if (!ledger.profile(tenant)?.enabled) throw Error('租户已停用');
        grant(order, actor, reply.trim());
      } else {
        change.run(target, actor, reply.trim(), id);
        identity.log(actor, tenant, 'order.' + target, id);
      }
      return display(id);
    });
  }
  const link = (order, session) => {
    if (
      !session ||
      session.mode !== 'payment' ||
      session.client_reference_id !== order.id ||
      session.metadata?.product !== 'vvoice' ||
      session.metadata?.order !== order.id ||
      session.currency !== 'usd' ||
      session.amount_total !== order.cents ||
      session.livemode !== (order.method === 'live') ||
      !/^cs_(?:test|live)_[a-zA-Z0-9]+$/.test(session.id) ||
      (order.session && session.id !== order.session)
    )
      throw bad();
    if (!order.session)
      db.prepare(
        `UPDATE topups SET session=?,status='open',changed=CURRENT_TIMESTAMP
      WHERE id=? AND session IS NULL AND status='starting'`
      ).run(session.id, order.id);
  };
  async function checkout(account, input) {
    const order = begin(account, input);
    if (order.method === 'application' || !usable(order)) return {order: display(order.id)};
    if (order.session) return refresh(order.tenant, order.id);
    return start(order);
  }
  async function start(order) {
    if (!processor || order.method !== mode) throw bad();
    // Do not re-create a possibly successful old request after Stripe's
    // idempotency window. Webhooks can still recover a lost response.
    if (Date.now() - Date.parse(order.created.replace(' ', 'T') + 'Z') > 20 * 3600_000)
      throw Error('该订单需由管理员核实，请勿再次支付');
    const session = await processor.create(order, base);
    transaction(() => link(byId(order.id), session));
    return {order: display(order.id), url: paymentUrl(session)};
  }
  function paymentUrl(session) {
    if (session.status !== 'open') return undefined;
    if (!session.url || new URL(session.url).origin !== 'https://checkout.stripe.com') throw bad();
    return session.url;
  }
  function settle(id, session, eventType) {
    return transaction(() => {
      const order = byId(id);
      if (!order || order.method !== mode || !processor) throw bad();
      link(order, session);
      if (
        session.status === 'expired' ||
        (eventType === 'checkout.session.async_payment_failed' && session.payment_status !== 'paid')
      ) {
        if (usable(order)) change.run(session.status === 'expired' ? 'expired' : 'failed', 'stripe', '', id);
        return;
      }
      if (session.status !== 'complete') return;
      if (session.payment_status !== 'paid') {
        if (usable(order)) change.run('processing', 'stripe', '', id);
        return;
      }
      const line = session.line_items?.data?.[0],
        intent = session.payment_intent,
        charge = intent?.latest_charge;
      if (
        session.line_items?.data?.length !== 1 ||
        session.line_items.has_more ||
        line.quantity !== 1 ||
        line.amount_total !== order.cents ||
        line.currency !== 'usd' ||
        intent?.status !== 'succeeded' ||
        intent.amount_received !== order.cents ||
        intent.currency !== 'usd' ||
        !intent.id ||
        intent.livemode !== session.livemode ||
        !charge?.paid ||
        charge.amount !== order.cents ||
        charge.currency !== 'usd' ||
        charge.payment_intent !== intent.id ||
        (order.intent && order.intent !== intent.id)
      )
        throw bad();
      if (!order.intent) {
        db.prepare('UPDATE topups SET intent=? WHERE id=?').run(intent.id, id);
        grant(order, 'stripe', '');
      }
      // Always use the cumulative amount from a newly retrieved charge, not
      // the amount in a single (possibly replayed or out-of-order) webhook.
      const refunded = charge.amount_refunded;
      if (
        !Number.isSafeInteger(refunded) ||
        refunded < 0 ||
        refunded > order.cents ||
        typeof charge.disputed !== 'boolean'
      )
        throw bad();
      if (refunded < order.refunded) return;
      const contested = charge.disputed ? (charge.contested ?? order.cents) : 0;
      if (!Number.isSafeInteger(contested) || contested < 0 || contested > order.cents) throw bad();
      const disputed = contested > 0 ? 1 : 0;
      const net = Math.min(refunded + contested, order.cents);
      const revoked = Number((BigInt(order.credits * unit) * BigInt(net)) / BigInt(order.cents));
      if (refunded === order.refunded && disputed === order.disputed && revoked === order.reversed) return;
      const delta = order.reversed - revoked;
      const status = disputed
        ? 'disputed'
        : refunded === order.cents
          ? 'refunded'
          : refunded
            ? 'partial'
            : 'credited';
      if (delta)
        record(order.tenant, 'reversal/' + id + '/' + (order.revision + 1), 'reversal', delta, {
          order: id,
          refunded,
          disputed,
        });
      db.prepare(
        `UPDATE topups SET status=?,refunded=?,disputed=?,reversed=?,revision=revision+1,
        changed=CURRENT_TIMESTAMP WHERE id=?`
      ).run(status, refunded, disputed, revoked, id);
      identity.log('stripe', order.tenant, 'order.' + status, id);
    });
  }
  // Serialize reads for the same order so a slow, older Stripe response
  // cannot undo a newer chargeback. Unrelated payments remain independent.
  const pendingReads = new Map();
  async function reconcile(order, sessionId, eventType) {
    const previous = pendingReads.get(order.id);
    const task = (async () => {
      if (previous) await previous.catch(() => {});
      const session = await processor.read(sessionId);
      settle(order.id, session, eventType);
      return session;
    })();
    pendingReads.set(order.id, task);
    try {
      return await task;
    } finally {
      if (pendingReads.get(order.id) === task) pendingReads.delete(order.id);
    }
  }
  async function refresh(tenant, id) {
    const order = byId(id);
    if (!order || order.tenant !== tenant || !processor || order.method !== mode) throw bad();
    if (!order.session) return start(order);
    const session = await reconcile(order, order.session);
    return {order: display(id), url: paymentUrl(session)};
  }
  async function webhook(bytes, signature) {
    if (!processor) throw bad();
    const event = processor.event(bytes, signature);
    if (event.livemode !== processor.live) throw bad();
    const object = event.data.object;
    if (
      [
        'checkout.session.completed',
        'checkout.session.async_payment_succeeded',
        'checkout.session.expired',
        'checkout.session.async_payment_failed',
      ].includes(event.type)
    ) {
      if (object.metadata?.product !== 'vvoice') return;
      const order = byId(object.metadata.order);
      if (!order || (order.session && order.session !== object.id)) throw bad();
      await reconcile(order, object.id, event.type);
    } else if (
      [
        'charge.refunded',
        'charge.dispute.created',
        'charge.dispute.updated',
        'charge.dispute.closed',
        'charge.dispute.funds_withdrawn',
        'charge.dispute.funds_reinstated',
      ].includes(event.type)
    ) {
      const order = db.prepare('SELECT * FROM topups WHERE intent=?').get(object.payment_intent ?? null);
      if (order) await reconcile(order, order.session, event.type);
    }
  }
  return {offers, mode, history, checkout, decide, webhook, refresh};
}
