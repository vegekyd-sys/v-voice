import {randomBytes} from 'node:crypto';
import {models, validateProfile} from '../catalog.mjs';
import {credentials} from '../identity.mjs';
import {groupSummary} from '../reports.mjs';
import {accounts, manage} from './accounts.mjs';
import {event, locked, page, paging} from './database.mjs';
import {trialOrders, post} from './orders.mjs';

function wallet({profile, revision, balance, review_hold, pending_hold, active}) {
  const held = review_hold + pending_hold;
  return {
    ...profile,
    revision,
    funds: {balance, held, available: balance - held, reviewHold: review_hold, active},
  };
}

async function statement(sql, tenant, input) {
  const {before, limit} = paging(input, 1000),
    {from = '0001-01-01', to = '9999-12-31', kind = ''} = input;
  if (
    ![from, to].every(
      (v) =>
        typeof v === 'string' &&
        /^\d{4}-\d\d-\d\d$/.test(v) &&
        Number.isFinite(Date.parse(v)) &&
        new Date(v).toISOString().startsWith(v) &&
        !v.startsWith('0000')
    ) ||
    from > to
  )
    throw Error('请检查日期');
  const byModel = Object.hasOwn(models, kind);
  if (
    typeof kind !== 'string' ||
    (!byModel && !['', 'credit', 'adjustment', 'review', 'reversal', 'direct'].includes(kind))
  )
    throw Error('请选择服务');
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    const filter = tx`from voice_trial.entries e left join voice_trial.reviews r on r.tenant=e.tenant and r.entry=e.id
      where e.tenant=${tenant} and e.created>=${from + 'T00:00:00Z'}::timestamptz
      and e.created<${to + 'T00:00:00Z'}::timestamptz+interval '24 hours'
      and (${kind}='' or e.kind=${kind} or (${byModel} and e.kind in ('review','direct') and e.detail->>'model'=${kind}))`;
    const entries = await tx`select e.*,r.entry as review,r.reserved,r.decision,r.decided ${filter}
      and e.seq<${before} order by e.seq desc limit ${limit + 1}`;
    const grouped = await tx`select e.kind,count(*) as count,sum(e.delta)::bigint as delta,
      case when e.kind='review' then e.detail->>'model' end as service,
      coalesce(sum((e.detail->>'cost')::bigint),0)::bigint as cost,
      coalesce(sum((e.detail->>'shortfall')::bigint),0)::bigint as shortfall,
      count(*) filter (where r.entry is not null and r.decision is null) as review
      ${filter} group by e.kind,service`;
    const {rows, next} = page(entries, limit);
    return {...groupSummary(grouped), entries: rows, next};
  });
}
async function reviews(sql, input) {
  const {limit, before} = paging(input),
    {tenant = null, closed = false} = input;
  const rows = await sql`select r.*,e.seq,e.kind,e.delta,e.detail,e.created
    from voice_trial.reviews r join voice_trial.entries e on r.tenant=e.tenant and r.entry=e.id
    where (${tenant}::text is null or r.tenant=${tenant}) and (r.decision is not null)=${Boolean(closed)}
    and e.seq<${before} order by e.seq desc limit ${limit + 1}`;
  return page(rows, limit);
}
async function resolve(tx, actor, {tenant, id, note, decision}) {
  if (
    !['confirm', 'waive'].includes(decision) ||
    typeof note !== 'string' ||
    !note.trim() ||
    note.length > 160
  )
    throw Error('请注明核对依据');
  const [row] = await tx`select r.reserved,r.decision,e.delta,e.kind from voice_trial.reviews r
    join voice_trial.entries e on e.tenant=r.tenant and r.entry=e.id where r.tenant=${tenant} and r.entry=${id}`;
  if (!row) throw Error('没有这笔待核对的账单');
  if (row.decision) {
    if (row.decision !== decision) throw Error('该记录已处理');
    return {posted: false};
  }
  const change = (decision === 'waive' ? -row.delta : -row.reserved) || 0;
  await tx`update voice_trial.reviews set decision=${decision},operator=${actor},note=${note.trim()},decided=now(),reserved=0
    where tenant=${tenant} and entry=${id}`;
  if (change)
    await post(tx, tenant, 'review/' + id, 'review', change, {
      source: id,
      model: row.kind,
      decision,
      operator: actor,
    });
  await event(tx, actor, tenant, 'review.' + decision, id);
  return {posted: true, change};
}
async function adjust(tx, actor, {tenant, amount, note, receipt}) {
  if (
    !Number.isSafeInteger(amount) ||
    !amount ||
    Math.abs(amount) > 1e12 ||
    typeof note !== 'string' ||
    !note.trim() ||
    note.length > 120 ||
    typeof receipt !== 'string' ||
    !/^[a-z0-9_-]{1,80}$/i.test(receipt)
  )
    throw Error('请核对单号、积分和调整原因');
  const id = 'credit/' + receipt;
  const [existing] = await tx`select delta from voice_trial.entries where tenant=${tenant} and id=${id}`;
  if (existing) {
    if (existing.delta !== amount) throw Error('同一单号已按其他金额入账');
    return {posted: false};
  }
  await post(tx, tenant, id, amount > 0 ? 'credit' : 'adjustment', amount, {
    note: note.trim(),
    operator: actor,
  });
  await event(tx, actor, tenant, 'wallet.adjust', receipt);
  return {posted: true};
}
async function configure(tx, actor, route, body, old) {
  const {tenant} = body;
  if (old && old.revision !== body.revision) throw Error('配置已更新，请刷新后重试');
  if (old?.profile.tariff && route === 'save' && body.tariff === undefined) throw Error('请明确选择计费方式');
  const profile = validateProfile(route === 'rotate' ? old.profile : body);
  const revision = (old?.revision ?? 0) + 1;
  const token = route === 'save' ? null : randomBytes(32).toString('hex');
  const digest = token ? credentials.digest(token) : old.digest;
  if (route === 'create') {
    const rows = await tx`insert into voice_trial.tenants(tenant,digest,profile,revision)
      values(${tenant},${digest},${tx.json(profile)},${revision}) on conflict do nothing returning tenant`;
    if (!rows.length) throw Error('租户 ID 已存在');
  } else {
    await tx`update voice_trial.tenants set digest=${digest},profile=${tx.json(profile)},revision=${revision}
      where tenant=${tenant}`;
    if (!profile.enabled) {
      await tx`delete from voice_trial.sessions where tenant=${tenant}`;
      await tx`delete from voice_trial.grants where tenant=${tenant}`;
    }
  }
  await tx`insert into voice_trial.versions(tenant,revision,action,profile)
    values(${tenant},${revision},${route},${tx.json(profile)})`;
  await event(tx, actor, tenant, 'tenant.' + route, String(revision));
  return token ? {token} : {revision};
}

export function billing(sql, installations) {
  const auth = accounts(sql),
    shop = trialOrders(sql);
  const ledger = {
    trial: true,
    statement: (tenant, filter) => statement(sql, tenant, filter),
    async profile(tenant) {
      const [row] = await sql`select * from voice_trial.wallets where tenant=${tenant}`;
      if (!row?.profile.enabled) throw Error('租户已停用');
      return wallet(row);
    },
  };
  async function admin(actor, route, input, {config, account, ...metadata}) {
    const {tenant} = input;
    switch (route) {
      case 'overview': {
        const [rows, [counts]] = await Promise.all([
          sql`select * from voice_trial.wallets
            order by case when tenant=${metadata.edgeTenant ?? null} then 0 else 1 end, tenant`,
          sql`select (select count(*) from voice_trial.reviews where decision is null) reviews,
            (select count(*) from voice_trial.topups where status='pending') orders`,
        ]);
        return {
          ...config,
          ...metadata,
          tenants: rows.map((row) => ({...row.profile, ...account(wallet(row))})),
          counts,
        };
      }
      case 'orders':
        return shop.history(input);
      case 'reviews':
        return reviews(sql, input);
    }
    if (typeof tenant !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(tenant)) throw Error('请选择租户');
    switch (route) {
      case 'statement':
        return ledger.statement(tenant, input);
      case 'refresh':
        return shop.refresh(tenant, input.id);
      case 'decision':
        if (!['approve', 'reject'].includes(input.action)) throw Error('请核对处理方式');
        return shop.decide(actor, input);
      case 'users':
        return {
          users: await sql`select login,enabled,created,changed,verifier is not null as active,
        case when invitation is not null and expires>${Date.now()} then expires end as "invitedUntil"
        from voice_trial.users where tenant=${tenant} order by login`,
        };
      case 'audit': {
        const {before} = paging(input);
        const [versions, rows] = await Promise.all([
          sql`select revision,action,created,profile from voice_trial.versions where tenant=${tenant} order by revision desc limit 25`,
          sql`select * from voice_trial.events where tenant=${tenant} and seq<${before} order by seq desc limit 51`,
        ]);
        return {versions, ...page(rows, 50)};
      }
    }
    return sql.begin(async (tx) => {
      const row = route === 'create' ? null : await locked(tx, tenant);
      switch (route) {
        case 'user':
          return manage(tx, actor, tenant, input);
        case 'adjust':
          return adjust(tx, actor, input);
        case 'resolve':
          return resolve(tx, actor, input);
        case 'create':
        case 'save':
        case 'rotate':
          return configure(tx, actor, route, input, row);
        default:
          throw Error('无法识别该操作');
      }
    });
  }
  return {ledger, hosted: {auth, shop, admin, installations}};
}
