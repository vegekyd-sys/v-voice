import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {usageMeter} from '../ledger.mjs';

// One private adapter per site, bound to the same loopback port for its
// lifetime. Postgres is authoritative. The local outbox has no balances or
// customer data and only retains unacknowledged, frozen usage receipts.
export function siteMeter(sql, tenant, file) {
  const outbox = new DatabaseSync(file);
  outbox.exec(`pragma busy_timeout=3000; pragma synchronous=full;
    create table if not exists receipts(
      id text primary key,tenant text not null,detail text not null,outcome text not null
    ) strict;`);
  let current,
    loading,
    draining,
    timer,
    closing = false;
  const rpc = async (op, id = null, model = null, detail = null, outcome = null, proof = null) => {
    const [row] = await sql`select voice_trial.meter(${op},${tenant},${id},${model},
      ${detail ? sql.json(detail) : null},${outcome},${proof}) as receipt`;
    return row.receipt;
  };
  function update(row) {
    if (row.profile?.tenant !== tenant || !Number.isSafeInteger(row.available))
      throw Error('Invalid account');
    if (!current || current.revision <= row.revision) current = row;
    return row;
  }
  const refresh = () =>
    (loading ??= rpc('catalog')
      .then(update)
      .finally(() => {
        loading = null;
      }));
  const profile = (id) =>
    id === tenant && current ? {...current.profile, revision: current.revision} : null;
  const remaining = outbox.prepare('select * from receipts where tenant=? order by rowid');
  const remove = outbox.prepare('delete from receipts where tenant=? and id=?');
  const pending = outbox.prepare('select 1 from receipts where tenant=? limit 1');
  const save = outbox.prepare('insert into receipts values(?,?,?,?)');
  async function deliver() {
    while (pending.get(tenant)) {
      for (const r of remaining.all(tenant)) {
        await rpc('settle', r.id, null, JSON.parse(r.detail), r.outcome);
        remove.run(tenant, r.id);
      }
    }
  }
  function drain() {
    return (draining ??= deliver().finally(() => {
      draining = null;
    }));
  }
  async function recover() {
    // Run only after getting exclusive ownership of the site listener.
    await drain();
    for (const id of await rpc('pending')) await rpc('recover', id);
    await refresh();
    timer = setInterval(() => {
      if (!closing && pending.get(tenant)) drain().catch(() => {});
    }, 5000);
    timer.unref();
  }
  async function open(site, rates, kind, revision, route, meter, tariff) {
    // A parallel writer may finish just as the next photo is requested.
    // Wait for an in-flight delivery, but never reopen on an unacknowledged failure.
    if (draining) await draining;
    if (site !== tenant || closing || pending.get(tenant)) throw Error('Billing not ready');
    const id = randomUUID();
    const metering = usageMeter({rates, kind, revision, route, meter, tariff});
    const snapshot = metering.detail();
    try {
      update(await rpc('open', id, kind, snapshot, null, current.digest));
    } catch (e) {
      // An admission may have committed and lost its response. No upstream
      // model has started yet. Close only this ID, never replay admission.
      await rpc('settle', id, null, snapshot, 'setup-failed').catch(() => {});
      throw e;
    }
    let done = false;
    return {
      id,
      usage: metering.usage,
      connected: metering.connected,
      async checkpoint() {
        if (done) return false;
        const row = update(await rpc('checkpoint', id, null, metering.detail()));
        return row.funded;
      },
      async settle(outcome = 'complete') {
        if (done) return;
        const detail = metering.detail();
        save.run(id, tenant, JSON.stringify(detail), outcome);
        done = true;
        await drain();
      },
    };
  }
  return {
    trial: true,
    open,
    refresh,
    recover,
    profile,
    byHash: (hash) => (current?.digest === hash ? profile(tenant) : null),
    available: (id) => (!closing && id === tenant && current && (draining || !pending.get(tenant)) ? current.available : 0),
    async close() {
      closing = true;
      clearInterval(timer);
      try {
        await drain();
      } finally {
        outbox.close();
        await sql.end({timeout: 5});
      }
    },
  };
}
