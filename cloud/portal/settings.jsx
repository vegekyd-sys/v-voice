import {useState} from 'react';
import {amount, api, base, Buttons, Dialog, Icon, modes, Warning, useTask} from './ui.jsx';
import {isCall, isWriter, rateKeys} from '../catalog.mjs';

const fromCredits = raw => {
  if (typeof raw !== 'string' || !/^\d{1,7}(?:\.\d{1,6})?$/.test(raw.trim()))
    throw Error('使用非负数字，最多保留 6 位小数');
  const [whole, fraction = ''] = raw.trim().split('.');
  return Number(whole) * 1e6 + Number(fraction.padEnd(6, '0'));
};
export function Secret({value, invite, close}) {
  const [copied, set] = useState(false);
  const text = invite ? location.origin + base + '#activate=' + value : value;
  const task = useTask();
  return (
    <Dialog title={invite ? '一次性激活链接' : '站点接入密钥'} onClose={close}>
      <div className="stack">
        <p>
          {invite
            ? '链接在 24 小时内有效，使用一次后失效。请私下交给对应客户，由对方设置密码。'
            : '密钥只显示这一次。请保存在站点服务器的私有配置中，切勿发给普通客户或放入网页。'}
        </p>
        <input
          type="password"
          autoComplete="off"
          aria-label={invite ? '激活链接' : '接入密钥'}
          value={text}
          readOnly
          onFocus={e => e.target.select()}
        />
        <Warning>{task.error}</Warning>
        <div className="actions">
          <button
            onClick={() =>
              task.run(async () => {
                try {
                  await navigator.clipboard.writeText(text);
                  set(true);
                } catch {
                  throw Error('可点击上方内容全选，再手动复制');
                }
              })
            }
          >
            <Icon name="copy" />
            {copied ? '已复制' : invite ? '复制链接' : '复制密钥'}
          </button>
          <button className="primary" onClick={close}>
            完成
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export function Settings({data, account, close, done}) {
  const create = !account;
  const initial = account ?? {
    enabled: true,
    models: data.services,
    rates: data.defaults,
    tariff: data.publicTariff,
    concurrency: 1,
  };
  const [tariff, setTariff] = useState(initial.tariff ?? '');
  const [ids, choose] = useState(initial.models),
    [rotation, rotate] = useState(false);
  const [rates, edit] = useState(() =>
    initial.tariff ? {} : Object.fromEntries(Object.entries(initial.rates).map(([k, v]) => [k, String(v / 1e6)]))
  );
  const [enabled, enable] = useState(initial.enabled);
  const keys = [...new Set(ids.flatMap(rateKeys))];
  const task = useTask();
  const submit = e => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget));
    task.run(async () => {
      if (!ids.some(isCall)) throw Error('至少启用一个语音模型');
      if (!tariff && ids.some(id => isWriter(id) || id === 'deepseek-images')) throw Error('讲解、总结和 DeepSeek 搜图需要选择 API 公开价');
      const next = initial.tariff ? {} : {...initial.rates};
      if (!tariff) for (const k of keys) next[k] = fromCredits(rates[k]);
      if (Object.values(next).some(v => v > 1e9)) throw Error('单位成本不能超过 1,000 积分');
      const tenant = account?.tenant ?? form.tenant.trim();
      const response = await api(create ? 'create' : 'save', {
        tenant,
        revision: account?.revision,
        name: form.name,
        enabled,
        models: ids,
        rates: tariff ? undefined : next,
        tariff: tariff || null,
        concurrency: Number(form.concurrency),
      });
      done(create ? '已创建租户' : '已保存配置', response.token, tenant);
    });
  };
  if (rotation)
    return (
      <Dialog title="轮换站点密钥" onClose={() => rotate(false)} busy={task.busy}>
        <form
          className="stack"
          onSubmit={e => {
            e.preventDefault();
            const name = new FormData(e.currentTarget).get('check');
            task.run(async () => {
              if (name !== account.tenant) throw Error('租户 ID 不匹配');
              const response = await api('rotate', {tenant: name, revision: account.revision});
              done('密钥已更新，原密钥已失效', response.token, name);
            });
          }}
        >
          <p>原密钥将立即失效，当前通话可能中断。请确认站点能及时换上新密钥。</p>
          <label>
            输入租户 ID「{account.tenant}」确认
            <input name="check" autoComplete="off" required />
          </label>
          <Warning>{task.error}</Warning>
          <Buttons close={() => rotate(false)} busy={task.busy}>
            <button disabled={task.busy} className="danger">
              确认轮换
            </button>
          </Buttons>
        </form>
      </Dialog>
    );
  return (
    <Dialog title={create ? '新建租户' : '租户配置'} onClose={close} wide busy={task.busy}>
      <form className="stack" onSubmit={submit}>
        <div className="fields">
          <label>
            租户名称
            <input name="name" required maxLength={60} defaultValue={initial.name} placeholder="客户或站点名称" />
          </label>
          <label>
            租户 ID
            <input
              name="tenant"
              disabled={!create}
              required
              maxLength={64}
              defaultValue={initial.tenant}
              placeholder="英文、数字、下划线或短横线"
            />
          </label>
          <label>
            并发上限
            <input
              name="concurrency"
              type="number"
              min={1}
              max={100}
              defaultValue={initial.concurrency}
              required
            />
          </label>
          <label className="check">
            <input type="checkbox" checked={enabled} onChange={e => enable(e.target.checked)} />
            启用租户
          </label>
        </div>
        {!enabled && <p className="notice">停用后，账号会退出登录，站点无法继续发起或维持通话。</p>}
        <div>
          <h3>语音服务</h3>
          <div className="modelChecks">
            {Object.entries(data.models).map(([id, title]) => (
              <label className="check" key={id}>
                <input
                  type="checkbox"
                  disabled={!tariff && !ids.includes(id) && (isWriter(id) || id === 'deepseek-images')}
                  checked={ids.includes(id)}
                  onChange={e => choose(e.target.checked ? [...ids, id] : ids.filter(k => k !== id))}
                />
                {title}
                {!data.services.includes(id) && <small>待接入</small>}
              </label>
            ))}
          </div>
        </div>
        {data.services.includes('board') && (
          <p className="muted">讲解、搜图和总结由 V Voice Cloud 提供密钥。使用 API 公开价，按请求单独列账，不占通话并发。</p>
        )}
        {data.edgeTenant && data.edgeTenant !== account?.tenant && (
          <div className="notice">此试用节点只连接指定站点。新租户可配置账号和账单，语音需独立接入。</div>
        )}
        {data.publicTariff && (
          <label>
            计费方式
            <select value={tariff} onChange={e => setTariff(e.target.value)}>
              <option value={data.publicTariff}>API 公开价 × {data.markup}</option>
              <option value="">自定义成本 × {data.markup}</option>
            </select>
          </label>
        )}
        {tariff ? (
          <p className="muted">
            使用 2026 年 12 月 31 日公开价表，按服务用量计费，保留历史账单。在「计费单价」中可查看来源和试算费用。
          </p>
        ) : (
          <details className="pricing" open={create || keys.some(k => rates[k] === undefined)}>
            <summary>设置单位成本与售价</summary>
            <p className="muted">每项单价为成本 × {data.markup}，免费项填 0。新单价从下一次使用起生效。</p>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>服务</th>
                    <th>成本（积分）</th>
                    <th>售价（积分）</th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map(k => (
                    <tr key={k}>
                      <td>{data.prices[k]}</td>
                      <td>
                        <input
                          aria-label={data.prices[k] + '成本'}
                          value={rates[k] ?? ''}
                          required
                          inputMode="decimal"
                          maxLength={14}
                          onChange={e => edit({...rates, [k]: e.target.value})}
                        />
                      </td>
                      <td>
                        {rates[k] !== '' && Number.isFinite(Number(rates[k]))
                          ? amount(Math.round(Number(rates[k]) * 1e6) * data.markup)
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
        {!create && (
          <div className="line">
            <span className="muted">站点凭据 · 版本 {account.revision}</span>
            <button type="button" className="danger" onClick={() => rotate(true)} disabled={task.busy}>
              轮换密钥
            </button>
          </div>
        )}
        <Warning>{task.error}</Warning>
        <Buttons close={close} busy={task.busy}>
          <button className="primary" disabled={task.busy}>
            {create ? '创建租户' : '保存配置'}
          </button>
        </Buttons>
      </form>
    </Dialog>
  );
}

export function Adjust({account, data, close, done}) {
  const task = useTask();
  const [sign, set] = useState(1),
    [value, edit] = useState(''),
    [id] = useState(() => crypto.randomUUID());
  const submit = e => {
    e.preventDefault();
    const {receipt, note} = Object.fromEntries(new FormData(e.currentTarget));
    task.run(async () => {
      const n = fromCredits(value);
      if (!n || n > 1e12) throw Error('请填写大于 0 且不超过 1,000,000 的积分');
      const result = await api('adjust', {
        tenant: account.tenant,
        amount: n * sign,
        note,
        receipt: receipt.trim(),
      });
      done(result.posted ? '积分调整已入账' : '该单号已入账，没有重复操作');
    });
  };
  return (
    <Dialog title="充值与调整" onClose={close} busy={task.busy}>
      <form className="stack" onSubmit={submit}>
        <div className="accountBox">
          <strong>{account.name}</strong>可用{modes[data.mode]}　{amount(account.available)}
        </div>
        <div className="two">
          {[1, -1].map(n => (
            <button
              disabled={task.busy}
              type="button"
              key={n}
              onClick={() => set(n)}
              className={n === sign ? 'primary' : ''}
              aria-pressed={n === sign}
            >
              {n > 0 ? '增加积分' : '扣减积分'}
            </button>
          ))}
        </div>
        <label>
          调整积分
          <input
            value={value}
            onChange={e => edit(e.target.value)}
            placeholder="最多 6 位小数"
            required
            inputMode="decimal"
          />
        </label>
        <label>
          备注
          <input required maxLength={120} name="note" placeholder="填写调整原因，仅管理员可见" />
        </label>
        <label>
          流水单号
          <input name="receipt" required maxLength={80} defaultValue={id} />
        </label>
        <p className="muted">同一单号只入账一次。{data.trial ? '本次只调整试用积分。' : '请先核实到账凭证。'}</p>
        <Warning>{task.error}</Warning>
        <Buttons close={close} busy={task.busy}>
          <button disabled={task.busy || !value} className={sign > 0 ? 'primary' : 'danger'}>
            {sign > 0 ? '确认增加' : '确认扣减'}
          </button>
        </Buttons>
      </form>
    </Dialog>
  );
}
