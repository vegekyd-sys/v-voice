// Trial funds only. A simulated checkout is an explicit user action with a
// server-owned SKU. There is no Stripe key, callback or merchant in this path.
import {randomUUID} from 'node:crypto';
import {packs} from '../orders.mjs';
import {unit} from '../catalog.mjs';
import {event, locked, page, paging} from './database.mjs';

const mismatch = () => Error('订单信息不匹配，请核对充值记录');
const uuid = (id) =>
  typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
const display = ({request, fingerprint, operator, ...row}) => row;
export async function post(tx, tenant, id, kind, delta, detail) {
  // Must run inside a transaction with the tenant locked.
  const [{balance, pending_hold, review_hold}] = await tx`select balance, pending_hold, review_hold
    from voice_trial.wallets where tenant=${tenant}`;
  if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(balance + delta)) throw Error('积分金额超出范围');
  if (delta < 0 && balance + delta < pending_hold + review_hold) throw Error('调整金额超过可用余额');
  await tx`insert into voice_trial.entries(tenant,id,kind,delta,detail)
      values(${tenant},${id},${kind},${delta},${tx.json(detail)})`;
}
async function credit(tx, {tenant, id, credits, method}, actor) {
  await post(tx, tenant, 'order/' + id, 'credit', credits * unit, {order: id, method, operator: actor});
  await event(tx, actor, tenant, 'order.credited', id);
}
export function trialOrders(sql) {
  async function history(input) {
    const {tenant = null, status = ''} = input;
    const {limit, before} = paging(input);
    if (typeof status !== 'string') throw Error('请检查订单筛选');
    const rows = await sql`select * from voice_trial.topups where seq<${before}
        and (${tenant}::text is null or tenant=${tenant}) and (${status}='' or status=${status})
        order by seq desc limit ${limit + 1}`;
    return page(rows.map(display), limit);
  }
  async function checkout({actor, tenant}, {request, method, note = '', pack, credits: amount}) {
    const manual = method === 'application';
    if (
      !uuid(request) ||
      typeof note !== 'string' ||
      note.length > 120 ||
      (!manual && method !== 'simulation')
    )
      throw Error('请选择有效的充值方式');
    const offer = manual ? null : packs.find((p) => p.id === pack);
    const credits = manual ? amount : offer?.credits,
      cents = offer?.cents ?? 0;
    if (!Number.isInteger(credits) || credits < 1 || credits > 1_000_000)
      throw Error('请选择套餐或输入 1 至 1,000,000 的整数积分');
    const fingerprint = JSON.stringify([actor, method, credits, cents, offer?.id ?? null, note]);
    return sql.begin(async (tx) => {
      if (!(await locked(tx, tenant)).profile.enabled) throw Error('租户已停用');
      const [old] = await tx`select * from voice_trial.topups where tenant=${tenant} and request=${request}`;
      if (old) {
        if (old.fingerprint !== fingerprint) throw mismatch();
        return {order: display(old)};
      }
      if (manual) {
        const [row] =
          await tx`select count(*) n from voice_trial.topups where tenant=${tenant} and status='pending'`;
        if (row.n >= 12) throw Error('请先处理待审批的申请');
      }
      const id = randomUUID();
      const [order] = await tx`insert into voice_trial.topups
        (id,tenant,actor,method,request,fingerprint,status,pack,credits,cents,note)
        values(${id},${tenant},${actor},${method},${request},${fingerprint},${manual ? 'pending' : 'credited'},
          ${offer?.id ?? null},${credits},${cents},${note.trim()}) returning *`;
      await event(tx, actor, tenant, 'order.request', id);
      if (!manual) await credit(tx, order, actor);
      return {order: display(order)};
    });
  }
  async function decide(actor, {id, action, reply = '', tenant, credits}) {
    if (
      !uuid(id) ||
      !['approve', 'reject', 'cancel'].includes(action) ||
      typeof reply !== 'string' ||
      reply.length > 160 ||
      (action === 'reject' && !reply.trim())
    )
      throw Error('请选择处理方式并注明拒绝原因');
    return sql.begin(async (tx) => {
      const account = await locked(tx, tenant);
      const [order] =
        await tx`select * from voice_trial.topups where tenant=${tenant} and id=${id} for update`;
      if (order?.method !== 'application' || order.credits !== credits) throw mismatch();
      const status = {approve: 'credited', reject: 'rejected', cancel: 'cancelled'}[action];
      if (order.status === status) return display(order);
      if (order.status !== 'pending') throw Error('订单已处理，请刷新');
      if (action === 'approve') {
        if (!account.profile.enabled) throw Error('租户已停用');
        await credit(tx, order, actor);
      } else await event(tx, actor, tenant, 'order.' + status, id);
      const [changed] =
        await tx`update voice_trial.topups set status=${status}, operator=${actor}, reply=${reply.trim()},
        changed=now() where tenant=${tenant} and id=${id} returning *`;
      return display(changed);
    });
  }
  async function refresh(tenant, id) {
    if (!uuid(id)) throw mismatch();
    const [order] = await sql`select * from voice_trial.topups where tenant=${tenant} and id=${id}`;
    if (!order) throw mismatch();
    return {order: display(order)};
  }
  return {mode: 'simulation', offers: packs, checkout, history, decide, refresh};
}
