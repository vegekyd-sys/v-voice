// Offline, per-tenant trial imports. Never take reports, audio or caller IDs.
import {createHash} from 'node:crypto';
import {quantities, models, prices, markup} from './catalog.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12;
const invalid = () => {
  throw Error('Invalid opening statement');
};

// Keep a record of a call handled by the site during a trial cutover.
// Never estimate audio/token quantities from wall time or touch reservations.
export function noteDirectCall(ledger, tenant, input, audit) {
  const {receipt, model, startedAt, endedAt} = input ?? {};
  if (
    !ledger.trial ||
    !ledger.profile(tenant) ||
    input?.tenant !== tenant ||
    Object.keys(input).length !== 5 ||
    typeof receipt !== 'string' ||
    !/^[a-f0-9]{64}$/.test(receipt) ||
    typeof model !== 'string' ||
    !Object.hasOwn(models, model) ||
    ['images','reactions'].includes(model) ||
    !Number.isSafeInteger(startedAt) ||
    startedAt <= 0 ||
    !Number.isSafeInteger(endedAt) ||
    endedAt <= startedAt ||
    endedAt > Date.now()
  )
    throw Error('Invalid direct call receipt');
  const id = 'direct/' + receipt;
  const created = new Date(endedAt).toISOString().slice(0, 19).replace('T', ' ');
  const detail = JSON.stringify({
    trial: true,
    meter: 'site-direct',
    status: 'unbilled',
    model,
    started: startedAt,
    durationMs: endedAt - startedAt,
  });
  const {db, transaction} = ledger.store;
  return transaction(() => {
    const existing = db
      .prepare('SELECT kind,delta,detail,created FROM entries WHERE tenant=? AND id=?')
      .get(tenant, id);
    if (existing) {
      if (
        existing.kind !== 'direct' ||
        existing.delta !== 0 ||
        existing.detail !== detail ||
        existing.created !== created
      )
        throw Error('Conflicting direct call receipt');
      return {posted: false};
    }
    db.prepare("INSERT INTO entries(tenant,id,kind,delta,detail,created) VALUES(?,?,'direct',0,?,?)").run(
      tenant,
      id,
      detail,
      created
    );
    audit(tenant, 'call.direct', id);
    return {posted: true};
  });
}
export function openingStatement(tenant, {entries, next}, balance) {
  if (next || !Array.isArray(entries) || !entries.length || entries.some(row => row.tenant !== tenant)) invalid();
  return {
    tenant,
    balance,
    entries: entries
      .slice()
      .reverse()
      .map(({id, kind, delta, created, detail}) => {
        const key = createHash('sha256')
          .update(tenant + '|' + id)
          .digest('hex')
          .slice(0, 32);
        const line = {id: (kind === 'credit' ? 'credit/' : 'call/') + key, kind, delta, created};
        if (kind === 'credit') return line;
        if (detail.trial !== true || detail.markup !== markup) invalid();
        return {
          ...line,
          cost: detail.cost,
          unconfirmed: detail.unconfirmed,
          usage: Object.fromEntries(
            [
              'audioBytes16k',
              'ttsChars',
              'ttsFailed',
              'prompt',
              'cached',
              'completion',
              'chatRequests',
              'receipts',
              'inputTicks',
              'outputBytes',
              'images',
            ].map(k => [k, detail.usage[k] ?? 0])
          ),
          rates: Object.fromEntries(
            Object.keys(prices)
              .filter(k => Object.hasOwn(detail.rates, k))
              .map(k => [k, detail.rates[k]])
          ),
        };
      }),
  };
}

export function importTrial(ledger, tenant, input) {
  const {db, transaction} = ledger.store;
  if (
    !ledger.trial ||
    !ledger.profile(tenant) ||
    tenant !== input.tenant ||
    !count(input.balance) ||
    !Array.isArray(input.entries) ||
    !input.entries.length
  )
    invalid();
  return transaction(() => {
    if (ledger.statement(tenant).entries.length || ledger.pending(tenant).length)
      throw Error('Opening statement already exists');
    const put = db.prepare('INSERT INTO entries(tenant,id,kind,delta,detail,created) VALUES(?,?,?,?,?,?)');
    const review = db.prepare('INSERT INTO billing_reviews(tenant,entry,reserved) VALUES(?,?,0)');
    for (const row of input.entries) {
      const {id, delta, kind, created, usage, rates, cost, unconfirmed} = row;
      if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(created) || !count(Math.abs(delta))) invalid();
      const detail = {trial: true, meter: 'opening'};
      if (kind === 'credit') {
        if (delta <= 0 || !/^credit\/[0-9a-f]{32}$/.test(id)) invalid();
      } else {
        if (
          !Object.hasOwn(models, kind) ||
          !/^call\/[0-9a-f]{32}$/.test(id) ||
          !count(cost) ||
          !count(unconfirmed) ||
          !Object.values(usage).every(count) ||
          !Object.entries(rates).every(([k, v]) => Object.hasOwn(prices, k) && count(v)) ||
          delta !== -cost * markup ||
          usage.prompt < usage.cached ||
          usage.chatRequests - usage.receipts !== unconfirmed
        )
          invalid();
        const qty = quantities(kind, usage);
        if (!Object.values(qty).every(n => Number.isFinite(n) && n >= 0)) invalid();
        Object.assign(detail, {
          usage,
          rates,
          cost,
          qty,
          unconfirmed,
          markup,
          missing: Object.keys(qty).filter(k => qty[k] && !count(rates[k])),
        });
        if (unconfirmed || usage.ttsFailed || detail.missing.length) review.run(tenant, id);
      }
      put.run(tenant, id, kind, delta, JSON.stringify(detail), created);
    }
    if (ledger.balance(tenant) !== input.balance) invalid();
    return {rows: input.entries.length, balance: input.balance};
  });
}
