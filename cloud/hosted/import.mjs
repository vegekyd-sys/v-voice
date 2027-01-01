// One-way, fail-closed import of the original single-installation trial.
// Only validated billing records cross the boundary. No sessions, login
// codes, user records, memos, caller identifiers or transcripts.
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual as equal} from 'node:util';
import {validateProfile, markup, isCall} from '../catalog.mjs';
import {apiTariff, apiCost, apiQuantities, apiRates} from '../api-prices.mjs';
import {nexusModel} from '../../lab/realtime-direct-tools/cloud-wire.mjs';

function check(ok) {
  if (!ok) throw Error('Trial import requires manual reconciliation');
}
function usageData(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  for (const [k, v] of Object.entries(value)) check(keys.includes(k) && Number.isSafeInteger(v) && v >= 0);
  return value;
}
function entry(row) {
  const {id, kind, created, delta} = row;
  check(Number.isSafeInteger(delta) && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(created));
  const d = JSON.parse(row.detail);
  check(d.trial === true);
  if (kind === 'credit') {
    check(/^credit\/[a-z0-9_-]{1,80}$/i.test(id) && delta > 0 && d.meter === 'opening');
    return {id, kind, created, delta, detail: {trial: true, meter: 'opening'}};
  }
  check(
    isCall(kind) && /^call\/[a-f0-9-]{32,36}$/.test(id) && d.route === (kind === 'ultra' ? nexusModel : kind)
  );
  check(
    d.status === 'complete' &&
      d.meter === 'delivered' &&
      d.markup === markup &&
      d.tariff === apiTariff &&
      !d.missing?.length &&
      !d.shortfall &&
      !d.deferred &&
      !d.unconfirmed &&
      !d.usage?.ttsFailed
  );
  const {reactionUnits, ...counts} = d.usage;
  const usage = {
    ...usageData(counts, [
      'audioBytes16k',
      'ttsChars',
      'ttsFailed',
      'prompt',
      'cached',
      'completion',
      'chatRequests',
      'receipts',
      'reportedUsdMicros',
      'inputTicks',
      'outputBytes',
      'images',
      'frames',
      'connectedMs',
      'heldFrames',
      'reactionReceipts',
      'reactionUnpriced',
    ]),
  };
  if (reactionUnits)
    usage.reactionUnits = usageData(reactionUnits, [
      'reactionInput',
      'reactionCached',
      'reactionOutput',
      'reactionPeakInput',
      'reactionPeakCached',
      'reactionPeakOutput',
    ]);
  const qty = {...apiQuantities(kind, usage), ...reactionUnits};
  const rates = apiRates(Object.hasOwn(d.rates, 'reactionInput') ? [kind, 'reactions'] : [kind]);
  check(equal(rates, d.rates));
  check(equal(qty, d.qty) && apiCost(qty) === d.cost && delta === -markup * d.cost);
  check([d.started, d.connected, d.durationMs, d.revision].every((v) => Number.isSafeInteger(v) && v >= 0));
  return {
    id,
    kind,
    created,
    delta,
    detail: {
      trial: true,
      meter: 'delivered',
      tariff: apiTariff,
      route: d.route,
      usage,
      qty,
      rates,
      missing: [],
      unconfirmed: 0,
      revision: d.revision,
      cost: d.cost,
      markup,
      started: d.started,
      connected: d.connected,
      durationMs: d.durationMs,
      status: 'complete',
      shortfall: 0,
      deferred: 0,
    },
  };
}

export function extractTrial(path) {
  const db = new DatabaseSync(path, {readOnly: true});
  try {
    db.exec('begin');
    check(db.prepare('select trial from wallet_mode').get()?.trial === 1);
    for (const name of ['pending', 'billing_reviews', 'portal_users', 'topups'])
      check(!db.prepare('select 1 from ' + name + ' limit 1').get());
    const rows = db.prepare('select * from tenants').all();
    check(rows.length === 1);
    const {tenant, revision, digest, profile: raw} = rows[0];
    const profile = validateProfile(JSON.parse(raw));
    check(profile.tenant === tenant && profile.tariff === apiTariff && /^[0-9a-f]{64}$/.test(digest));
    const versions = db
      .prepare('select revision,action,profile,created from audit where tenant=? order by revision')
      .all(tenant)
      .map((row) => ({...row, profile: validateProfile(JSON.parse(row.profile))}));
    check(
      versions.length === revision &&
        versions.every(
          (r, i) =>
            r.revision === i + 1 &&
            r.profile.tenant === tenant &&
            ['bootstrap', 'create', 'rotate', 'save'].includes(r.action)
        ) &&
        equal(versions.at(-1).profile, profile)
    );
    const entries = db.prepare('select * from entries where tenant=? order by rowid').all(tenant).map(entry);
    const balance = entries.reduce((n, e) => n + e.delta, 0);
    check(entries.length > 0 && Number.isSafeInteger(balance) && balance >= 0);
    return {tenant, revision, digest, profile, versions, entries, balance};
  } finally {
    db.close();
  }
}

// Use the operator connection with the edge stopped. A second import must
// match the exact same rows and totals. Never overwrite an active balance.
export function restoreTrial(sql, data) {
  const {tenant, revision, digest, profile, versions, entries, balance} = data;
  return sql.begin(async (tx) => {
    const result = await tx`insert into voice_trial.tenants(tenant,revision,digest,profile)
      values(${tenant},${revision},${digest},${tx.json(profile)}) on conflict(tenant) do nothing returning tenant`;
    if (result.length) {
      for (const row of versions)
        await tx`insert into voice_trial.versions(tenant,revision,action,profile,created)
        values(${tenant},${row.revision},${row.action},${tx.json(row.profile)},${row.created + 'Z'})`;
      for (const row of entries)
        await tx`insert into voice_trial.entries(tenant,id,kind,delta,detail,created)
        values(${tenant},${row.id},${row.kind},${row.delta},${tx.json(row.detail)},${row.created + 'Z'})`;
    }
    await tx`select tenant from voice_trial.tenants where tenant=${tenant} for update`;
    const [w] = await tx`select * from voice_trial.wallets where tenant=${tenant}`;
    check(
      w?.revision === revision &&
        w.digest === digest &&
        equal(w.profile, profile) &&
        w.balance === balance &&
        !w.pending_hold &&
        !w.review_hold &&
        !w.active
    );
    const posted =
      await tx`select id,kind,created,delta,detail from voice_trial.entries where tenant=${tenant} order by seq`;
    const audit =
      await tx`select revision,action,profile,created from voice_trial.versions where tenant=${tenant} order by revision`;
    check(equal([...posted], entries) && equal([...audit], versions));
    return {created: !!result.length, entries: entries.length, versions: versions.length, balance};
  });
}
