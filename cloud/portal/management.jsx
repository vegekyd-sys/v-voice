import {useState} from 'react';
import {
  amount,
  api,
  Buttons,
  Dialog,
  Icon,
  modelName,
  modes,
  Steps,
  useRows,
  useTask,
  Warning,
  unitAmount,
} from './ui.jsx';
import {Breakdown, Rates, Statement} from './billing.jsx';
import {Adjust, Secret, Settings} from './settings.jsx';

function UserAction({account, action, login, close, done}) {
  const task = useTask();
  const title = {invite: '邀请客户', reset: '重设密码', disable: '停用账号', enable: '启用账号'}[action];
  const submit = e => {
    e.preventDefault();
    const value = new FormData(e.currentTarget).get('login');
    task.run(async () => {
      const response = await api('user', {tenant: account.tenant, login: login || value, action});
      done(response.code ? '激活链接已生成' : '已更新客户账号', response.code);
    });
  };
  return (
    <Dialog title={title} onClose={close} busy={task.busy}>
      <form className="stack" onSubmit={submit}>
        <div className="accountBox">
          <strong>{account.name}</strong>
          {login || '客户只能访问本租户的余额、账单和充值记录。'}
        </div>
        {action === 'invite' ? (
          <label>
            客户账号
            <input name="login" required autoComplete="off" maxLength={96} placeholder="英文账号或邮箱地址" />
          </label>
        ) : (
          <p>
            {action === 'enable'
              ? '重新允许该账号登录。若未激活，请另行重设密码。'
              : action === 'reset'
                ? '原密码与已登录设备将立即失效。请将新链接私下提供给本人。'
                : '该账号会立即退出，无法再使用密码或已有激活链接登录。'}
          </p>
        )}
        <Warning>{task.error}</Warning>
        <Buttons close={close} busy={task.busy}>
          <button disabled={task.busy} className={action === 'disable' ? 'danger' : 'primary'}>
            {action === 'invite' ? '生成激活链接' : '确认' + title}
          </button>
        </Buttons>
      </form>
    </Dialog>
  );
}

function Users({account, version, done}) {
  const [modal, show] = useState(null);
  const {data, error} = useRows('users', {tenant: account.tenant}, version);
  return (
    <>
      <div className="line sectionTitle">
        <h3>客户账号</h3>
        <button className="primary" onClick={() => show({action: 'invite'})}>
          <Icon name="plus" />
          邀请客户
        </button>
      </div>
      <Warning>{error}</Warning>
      {data && (
        <div className="scroll userList compactRows">
          <table>
            <thead>
              <tr>
                <th>账号</th>
                <th>状态</th>
                <th>更新时间 · UTC</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {data.users.map(u => (
                <tr key={u.login}>
                  <td>{u.login}</td>
                  <td>
                    {!u.enabled ? '已停用' : u.active ? '已激活' : u.invitedUntil ? '等待激活' : '需重新邀请'}
                  </td>
                  <td>{u.changed}</td>
                  <td>
                    <div className="inline">
                      {!!u.enabled && (
                        <button className="link" onClick={() => show({login: u.login, action: 'reset'})}>
                          重设密码
                        </button>
                      )}
                      <button
                        className="link"
                        onClick={() => show({login: u.login, action: u.enabled ? 'disable' : 'enable'})}
                      >
                        {u.enabled ? '停用' : '启用'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!data.users.length && <div className="empty">暂无密码账号。邀请客户后，对方可自行设置密码。</div>}
        </div>
      )}
      {modal && (
        <UserAction
          {...modal}
          account={account}
          close={() => show(null)}
          done={(msg, code) => {
            show(null);
            done(msg, code, null, true);
          }}
        />
      )}
    </>
  );
}

const actionNames = {
  'account.invite': '发出邀请',
  'account.reset': '重设密码',
  'account.disable': '停用账号',
  'account.enable': '启用账号',
  'account.activated': '激活账号',
  'account.password': '修改密码',
  'order.request': '申请充值',
  'order.credited': '充值入账',
  'call.direct': '登记未计费的站点直连通话',
  'order.rejected': '拒绝申请',
  'order.cancelled': '取消申请',
  'order.disputed': '支付争议',
  'order.partial': '部分退款',
  'order.refunded': '全额退款',
  'tenant.create': '创建租户',
  'tenant.save': '保存配置',
  'tenant.rotate': '轮换密钥',
  'wallet.adjust': '调整积分',
  'device.approved': '设备已授权',
  'login.delegated': '设备登录',
  'login.password': '密码登录',
  'login.feishu': '飞书登录',
  logout: '退出登录',
  bootstrap: '初始配置',
  create: '创建租户',
  save: '保存配置',
  rotate: '轮换密钥',
  'review.waive': '账单免收',
  'review.confirm': '账单已核对',
};
function Audit({account, data, version}) {
  const [pages, turn] = useState([]);
  const {data: events, error} = useRows('audit', {tenant: account.tenant, before: pages.at(-1)}, version);
  return (
    <>
      <Warning>{error}</Warning>
      {events && (
        <>
          <h3 className="sectionTitle">配置版本</h3>
          <div className="versions">
            {events.versions.map(v => (
              <details key={v.revision}>
                <summary>
                  版本 {v.revision}　{actionNames[v.action]}　<small>{v.created} UTC</small>
                </summary>
                <p>
                  {v.profile.name} · {v.profile.enabled ? '已启用' : '已停用'} · 并发上限 {v.profile.concurrency}
                </p>
                <p>{v.profile.models.map(id => modelName(data, id)).join('、')}</p>
                <p>{v.profile.tariff ? 'API 公开价 · ' + v.profile.tariff : '自定义费率'}</p>
                <dl className="facts">
                  {Object.entries(v.profile.rates).map(([k, value]) => (
                    <div key={k}>
                      <dt>{data.prices[k]}</dt>
                      <dd>{unitAmount(value)} 积分</dd>
                    </div>
                  ))}
                </dl>
              </details>
            ))}
          </div>
          <h3 className="sectionTitle">操作记录</h3>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>时间 · UTC</th>
                  <th>操作人</th>
                  <th>操作</th>
                  <th>关联记录</th>
                </tr>
              </thead>
              <tbody>
                {events.rows.map(v => (
                  <tr key={v.seq}>
                    <td>{v.created}</td>
                    <td>{v.actor}</td>
                    <td>{actionNames[v.action] ?? v.action}</td>
                    <td>{v.reference || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!events.rows.length && <div className="empty">暂无操作记录</div>}
          </div>
          <Steps pages={pages} page={pages.length} setPages={turn} next={events.next} />
        </>
      )}
    </>
  );
}

export function Management({data, version, sync, notify}) {
  const [selected, select] = useState(null),
    [page, go] = useState('statement'),
    [query, search] = useState('');
  const [modal, show] = useState(null);
  const account = data.tenants.find(a => a.tenant === selected) ?? data.tenants[0];
  const list = data.tenants.filter(a =>
    [a.name, a.tenant].some(s => s.toLowerCase().includes(query.trim().toLowerCase()))
  );
  const tabs = {statement: '账单流水', rates: '计费单价', audit: '配置记录', users: '客户账号'};
  const close = () => show(null);
  const done = (message, value, id, invite = false) => {
    if (id) {
      select(id);
      search('');
    }
    show(value ? {value, invite} : null);
    sync();
    notify(message);
  };
  const props = {account, data, version, done, close};
  return (
    <div className="management">
      <aside>
        <button className="primary" onClick={() => show('create')}>
          <Icon name="plus" />
          新建租户
        </button>
        <div className="search">
          <Icon name="search" />
          <input
            aria-label="搜索租户名称"
            type="search"
            placeholder="搜索租户名称"
            value={query}
            onChange={e => search(e.target.value)}
          />
        </div>
        <div className="tenants">
          {list.map(a => (
            <button
              key={a.tenant}
              aria-current={account?.tenant === a.tenant ? 'true' : undefined}
              title={a.tenant}
              onClick={() => {
                select(a.tenant);
                go('statement');
                sync();
              }}
            >
              {a.name}
              {!a.enabled && <small>停用</small>}
            </button>
          ))}
          {!list.length && <small>{query ? '找不到匹配的租户' : '请先创建租户'}</small>}
        </div>
      </aside>
      {account ? (
        <main className="workspace" key={account.tenant}>
          <div className="tenantTitle">
            <h1>{account.name}</h1>
            <span className={account.enabled ? 'positive' : 'danger'}>
              {account.enabled ? '已启用' : '已停用'}
            </span>
            <div className="inline">
              <button className="accent" onClick={() => show('settings')}>
                <Icon name="settings" />
                租户配置
              </button>
              <button className="primary" onClick={() => show('adjust')}>
                <Icon name="wallet" />
                充值与调整
              </button>
            </div>
          </div>
          <div className="tenantStats">
            <div>
              可用积分 · {modes[data.mode]}
              <strong>{amount(account.available)}</strong>
              {!!account.held && <small>已预留 {amount(account.held)}</small>}
            </div>
            <div>
              已启用的产品<p>{account.models.map(id => modelName(data, id)).join('、')}</p>
              {account.supported.length < account.models.length && (
                <small>已接入 {account.supported.length} 项，其他服务待连接</small>
              )}
            </div>
            <div>
              并发
              <strong>
                {account.active} / {account.concurrency}
              </strong>
            </div>
          </div>
          <div className="subnav" aria-label="租户管理">
            {Object.entries(tabs).map(([id, text]) => (
              <button
                key={id}
                aria-current={page === id ? 'page' : undefined}
                onClick={() => {
                  go(id);
                  sync();
                }}
              >
                {text}
              </button>
            ))}
            <button className="plain icon" aria-label="刷新租户" onClick={sync}>
              <Icon name="refresh" size={17} />
            </button>
          </div>
          {page === 'statement' ? (
            <Statement {...props} />
          ) : page === 'rates' ? (
            <Rates {...props} />
          ) : page === 'audit' ? (
            <Audit {...props} />
          ) : (
            <Users {...props} />
          )}
        </main>
      ) : (
        <div className="empty">新建租户后，即可配置语音服务并邀请客户。</div>
      )}
      {(modal === 'settings' || modal === 'create') && (
        <Settings {...props} account={modal === 'create' ? null : account} />
      )}
      {modal === 'adjust' && <Adjust {...props} />}
      {modal?.value && <Secret value={modal.value} invite={modal.invite} close={close} />}
    </div>
  );
}

function Review({row, data, close, done}) {
  const [note, edit] = useState(''),
    [decision, pick] = useState('');
  const task = useTask();
  const decide = () =>
    task.run(async () => {
      if (!note.trim() || !decision) throw Error('请选择处理方式并填写核对依据');
      const {posted} = await api('resolve', {tenant: row.tenant, id: row.entry, decision, note});
      done(posted ? '已核对账单' : '这笔账单已核对');
    });
  return (
    <Dialog title="核对异常账单" wide busy={task.busy} onClose={close}>
      <div className="stack">
        <p>
          {row.tenant} · {modelName(data, row.kind)} · {row.created} UTC
        </p>
        <Breakdown row={row} data={data} />
        <p className="muted">
          缺少回执 {row.detail.unconfirmed ?? 0} 笔 · 合成失败 {row.detail.usage?.ttsFailed ?? 0} 次 · 未扣差额{' '}
          {amount(row.detail.shortfall ?? 0)} 积分
        </p>
        {row.decision ? (
          <p>
            {row.decision === 'waive' ? '已免收' : '已核对'} · {row.operator} · {row.note}
          </p>
        ) : (
          <>
            <label className="check">
              <input type="radio" name="decision" checked={decision === 'waive'} onChange={() => pick('waive')} />
              免收{row.delta < 0 ? '并退回 ' + amount(-row.delta) + ' 积分' : '并释放预留积分'}
            </label>
            <label className="check">
              <input
                type="radio"
                name="decision"
                checked={decision === 'confirm'}
                onChange={() => pick('confirm')}
              />
              {row.reserved ? '确认扣除预留的 ' + amount(row.reserved) + ' 积分' : '确认原金额，不再扣费'}
            </label>
            <label>
              核对依据
              <textarea value={note} rows={2} required maxLength={160} onChange={e => edit(e.target.value)} />
            </label>
            <Warning>{task.error}</Warning>
            <Buttons close={close} busy={task.busy}>
              <button className="primary" onClick={decide} disabled={task.busy || !decision || !note.trim()}>
                确认处理
              </button>
            </Buttons>
          </>
        )}
      </div>
    </Dialog>
  );
}

export function Reviews({data, version, sync, notify}) {
  const [closed, set] = useState(false),
    [pages, turn] = useState([]),
    [row, select] = useState(null);
  const {data: rows, error} = useRows('reviews', {closed, before: pages.at(-1), limit: 30}, version);
  return (
    <>
      <div className="toolbar">
        <select
          aria-label="核对状态"
          value={closed ? 'closed' : 'open'}
          onChange={e => {
            set(e.target.value === 'closed');
            turn([]);
          }}
        >
          <option value="open">待核对</option>
          <option value="closed">已处理</option>
        </select>
      </div>
      <Warning>{error}</Warning>
      {rows && (
        <>
          <div className="scroll reviewList compactRows">
            <table>
              <thead>
                <tr>
                  <th>时间 · UTC</th>
                  <th>租户</th>
                  <th>服务</th>
                  <th>原扣积分</th>
                  <th>已预留</th>
                  <th>缺少回执</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.rows.map(r => (
                  <tr key={r.seq}>
                    <td>{r.created}</td>
                    <td>{data.tenants.find(a => a.tenant === r.tenant)?.name ?? r.tenant}</td>
                    <td>{modelName(data, r.kind)}</td>
                    <td>{amount(-r.delta || 0)}</td>
                    <td>{amount(r.reserved)}</td>
                    <td>{r.detail.unconfirmed ?? 0}</td>
                    <td>
                      <button className="link" onClick={() => select(r)}>
                        {closed ? '详情' : '核对'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!rows.rows.length && <div className="empty">{closed ? '暂无已处理账单' : '暂无待核对账单'}</div>}
          </div>
          <Steps pages={pages} page={pages.length} setPages={turn} next={rows.next} />
        </>
      )}
      {row && (
        <Review
          row={row}
          data={data}
          close={() => select(null)}
          done={msg => {
            select(null);
            turn([]);
            notify(msg);
            sync();
          }}
        />
      )}
    </>
  );
}
