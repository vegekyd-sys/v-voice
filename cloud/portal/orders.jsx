import {useEffect, useRef, useState} from 'react';
import {api, amount, number, Dialog, Buttons, Steps, Warning, staff, useRows, useTask, userLabel} from './ui.jsx';

const methods = {application: '申请试用积分', simulation: '模拟支付', test: 'Stripe 测试支付', live: 'Stripe 在线支付'};
const labels = {
  pending: '待审批',
  starting: '创建中',
  open: '待支付',
  processing: '支付确认中',
  credited: '已入账',
  cancelled: '已取消',
  rejected: '已拒绝',
  expired: '已过期',
  failed: '支付失败',
  disputed: '争议中',
  refunded: '已退款',
  partial: '部分退款',
};
const money = cents => 'US$ ' + (cents / 100).toFixed(2);
const nameOf = (data, tenant) =>
  data.tenants?.find(a => a.tenant === tenant)?.name ?? data.account?.name ?? tenant;
const isOnline = order => order.method !== 'application';
const restorable = order => ['starting', 'open', 'processing'].includes(order.status);

export function Recharge({data, account, close, done}) {
  const {mode, offers} = data;
  const [method, choose] = useState(mode === 'trial' ? 'application' : mode);
  const [key, pick] = useState(offers[0].id),
    [custom, edit] = useState(''),
    [note, set] = useState('');
  const task = useTask(),
    attempt = useRef(null);
  const manual = method === 'application';
  const pack = offers.find(p => p.id === key);
  const credits = pack?.credits ?? Number(custom);
  const submit = e => {
    e.preventDefault();
    task.run(async () => {
      if (!Number.isInteger(credits) || credits < 1 || credits > 1e6)
        throw Error('请输入 1 到 1,000,000 之间的整数');
      const order = manual ? {credits, note, method} : {method, pack: key};
      const fingerprint = JSON.stringify(order);
      if (attempt.current?.fingerprint !== fingerprint)
        attempt.current = {fingerprint, request: crypto.randomUUID()};
      const receipt = await api('order', {...order, request: attempt.current.request});
      if (receipt.url) return location.assign(receipt.url);
      done(manual ? '申请已提交，可在充值记录查看进度' : method === 'simulation'
        ? number(receipt.order.credits) + ' 试用积分已入账，未实际扣款' : labels[receipt.order.status]);
    });
  };
  return (
    <Dialog title="充值积分" onClose={close} busy={task.busy}>
      <form className="stack" onSubmit={submit}>
        <div className="accountBox">
          <strong>{account.name}</strong>当前积分余额　{amount(account.balance)}
        </div>
        <div>
          <h3>充值金额</h3>
          <div className="picks packs">
            {offers.map(p => (
              <button key={p.id} type="button" aria-pressed={key === p.id} onClick={() => pick(p.id)}>
                {number(p.credits)} 积分{!manual && <small>{money(p.cents)}</small>}
              </button>
            ))}
          </div>
        </div>
        {manual && (
          <div className="custom">
            <label className="check">
              <input type="checkbox" checked={!pack} onChange={e => pick(e.target.checked ? '' : offers[0].id)} />
              自定义金额
            </label>
            <input
              aria-label="自定义积分"
              type="number"
              placeholder="请输入积分数量"
              min="1"
              max="1000000"
              required={!pack}
              value={custom}
              onFocus={() => pick('')}
              onChange={e => {
                edit(e.target.value);
                pick('');
              }}
              disabled={!!pack}
            />
          </div>
        )}
        <label>
          方式
          <select
            value={method}
            onChange={e => {
              choose(e.target.value);
              pick(offers[0].id);
            }}
          >
            {Object.keys(methods)
              .filter(k => k === mode || (k === 'application' && mode !== 'live'))
              .map(k => (
                <option key={k} value={k}>
                  {methods[k]}
                </option>
              ))}
          </select>
        </label>
        {manual && (
          <label>
            备注（可选）
            <input
              maxLength={120}
              value={note}
              placeholder="如需说明用途，可在此填写"
              onChange={e => set(e.target.value)}
            />
          </label>
        )}
        <p className="muted">
          {manual
            ? '由管理员审核，不会扣款。'
            : mode === 'simulation'
              ? '仅模拟支付。确认后立即增加 ' + number(pack.credits) + ' 试用积分，不会扣款。'
            : mode === 'test'
              ? '仅支持测试支付，不扣真钱，积分仅供试用。'
              : '一次性付款 ' +
                money(pack.cents) +
                '，确认到账后增加 ' +
                number(pack.credits) +
                ' 积分。请勿重复支付。'}
        </p>
        <Warning>{task.error}</Warning>
        <Buttons close={close} busy={task.busy}>
          <button disabled={task.busy} className="primary">
            {task.busy ? '正在提交…' : manual ? '提交申请' : mode === 'simulation' ? '确认模拟支付' : mode === 'test' ? '前往测试支付' : '前往支付'}
          </button>
        </Buttons>
      </form>
    </Dialog>
  );
}
function Detail({data, order, close, done}) {
  const task = useTask();
  const [reply, edit] = useState(''),
    [reject, set] = useState(false);
  const {id, credits, tenant, status} = order;
  const settle = action =>
    task.run(async () => {
      if (action === 'refresh') {
        const r = await api('refresh', {id, tenant});
        if (!staff && r.url) return location.assign(r.url);
        return done(labels[r.order.status]);
      }
      const result = await api(staff ? 'decision' : 'cancel', {id, credits, tenant, action, reply});
      done(result.status === 'credited' ? number(credits) + ' 积分已入账' : labels[result.status]);
    });
  return (
    <Dialog title={isOnline(order) ? '充值订单详情' : '申请单详情'} onClose={close} busy={task.busy}>
      <div className="stack">
        <dl className="facts">
          <div>
            <dt>类型</dt>
            <dd>{methods[order.method]}</dd>
          </div>
          <div>
            <dt>租户</dt>
            <dd>{nameOf(data, tenant)}</dd>
          </div>
          <div>
            <dt>账号</dt>
            <dd>{userLabel(order.actor)}</dd>
          </div>
          <div>
            <dt>金额</dt>
            <dd>
              {order.cents > 0 && money(order.cents) + ' · '}
              {number(credits)} 积分
            </dd>
          </div>
          {order.refunded > 0 && (
            <div>
              <dt>已退款</dt>
              <dd>{money(order.refunded)}</dd>
            </div>
          )}
          <div>
            <dt>状态</dt>
            <dd>{labels[status]}</dd>
          </div>
          {order.note && (
            <div>
              <dt>备注</dt>
              <dd>{order.note}</dd>
            </div>
          )}
          {order.reply && (
            <div>
              <dt>回复</dt>
              <dd>{order.reply}</dd>
            </div>
          )}
          <div>
            <dt>创建时间</dt>
            <dd>{order.created} UTC</dd>
          </div>
          <div>
            <dt>单号</dt>
            <dd>{id}</dd>
          </div>
        </dl>
        {status === 'pending' && staff && (
          <label>
            {reject ? '拒绝原因' : '给客户的回复（可选）'}
            <textarea value={reply} rows={2} maxLength={160} onChange={e => edit(e.target.value)} />
          </label>
        )}
        <Warning>{task.error}</Warning>
        <div className="actions">
          {status === 'pending' ? (
            staff ? (
              reject ? (
                <>
                  <button onClick={() => set(false)}>返回</button>
                  <button
                    disabled={task.busy || !reply.trim()}
                    className="danger"
                    onClick={() => settle('reject')}
                  >
                    确认拒绝
                  </button>
                </>
              ) : (
                <>
                  <button onClick={() => set(true)} disabled={task.busy}>
                    拒绝
                  </button>
                  <button disabled={task.busy} className="primary" onClick={() => settle('approve')}>
                    确认入账
                  </button>
                </>
              )
            ) : (
              <button disabled={task.busy} onClick={() => settle('cancel')}>
                撤销申请
              </button>
            )
          ) : (
            <button onClick={close} disabled={task.busy}>
              关闭
            </button>
          )}
          {isOnline(order) && order.method === data.mode && order.method !== 'simulation' && (
            <button disabled={task.busy} className="primary" onClick={() => settle('refresh')}>
              {restorable(order) && !staff && status !== 'processing' ? '继续支付' : '核对支付状态'}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
export function Orders({data, version, sync, notify, payment}) {
  const [status, set] = useState(''),
    [pages, turn] = useState([]),
    [selected, open] = useState(null);
  const task = useTask();
  const {data: orders, error, loading} = useRows('orders', {status, before: pages.at(-1), limit: 20}, version);
  const checked = useRef(null);
  const done = msg => {
    open(null);
    notify(msg);
    sync();
  };
  useEffect(() => {
    if (!staff && payment && checked.current !== payment && /^[0-9a-f-]{36}$/.test(payment)) {
      checked.current = payment;
      task.run(async () => {
        const result = await api('refresh', {id: payment});
        sync();
        notify(labels[result.order.status]);
        open(result.order);
      });
    }
  }, [payment]);
  return (
    <section>
      <div className="toolbar">
        <select
          value={status}
          aria-label="订单状态"
          onChange={e => {
            set(e.target.value);
            turn([]);
          }}
        >
          <option value="">全部状态</option>
          {Object.entries(labels).map(([key, text]) => (
            <option value={key} key={key}>
              {text}
            </option>
          ))}
        </select>
        {!staff && <small>{data.trial ? '试用积分不会产生实际扣款。' : '支付信息由 Stripe 处理。'}</small>}
      </div>
      <Warning>{error || task.error}</Warning>
      {loading && <div className="empty">正在读取订单…</div>}
      {orders && (
        <>
          <div className="scroll orderList compactRows">
            <table>
              <thead>
                <tr>
                  <th>时间 · UTC</th>
                  <th>{staff ? '租户' : '账号'}</th>
                  <th>方式</th>
                  <th>金额</th>
                  <th>积分</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {orders.rows.map(o => (
                  <tr key={o.id} className={o.cents ? 'priced' : ''}>
                    <td>{o.created}</td>
                    <td>{staff ? nameOf(data, o.tenant) : userLabel(o.actor)}</td>
                    <td>{methods[o.method]}</td>
                    <td>{o.cents ? money(o.cents) : '—'}</td>
                    <td>{number(o.credits)}</td>
                    <td>
                      <span className={'tag' + (o.status === 'pending' ? ' pending' : '')}>
                        {labels[o.status]}
                      </span>
                    </td>
                    <td>
                      <button className="link" onClick={() => open(o)}>
                        {staff && o.status === 'pending' ? '审核' : '详情'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!orders.rows.length && (
              <div className="empty">{status ? '没有符合条件的充值记录' : '暂无充值订单'}</div>
            )}
          </div>
          <Steps pages={pages} page={pages.length} setPages={turn} next={orders.next} />
        </>
      )}
      {selected && <Detail data={data} order={selected} close={() => open(null)} done={done} />}
    </section>
  );
}
