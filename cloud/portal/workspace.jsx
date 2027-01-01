import {useEffect, useRef, useState} from 'react';
import {
  amount,
  api,
  base,
  Brand,
  Buttons,
  Dialog,
  Icon,
  modelName,
  modes,
  Password,
  staff,
  userLabel,
  useTask,
  Warning,
} from './ui.jsx';
import {Rates, Statement} from './billing.jsx';
import {Orders, Recharge} from './orders.jsx';
import {Management, Reviews} from './management.jsx';
import {Phones} from './phones.jsx';

const nav = staff
  ? {tenants: '全部租户', orders: '充值订单', reviews: '异常账单'}
  : {usage: '用量与账单', orders: '充值记录', services: '服务与接入', phones: '电话体验'};
const current = () => (Object.hasOwn(nav, location.hash.slice(1)) ? location.hash.slice(1) : Object.keys(nav)[0]);
function PasswordDialog({close, refresh, notify}) {
  const task = useTask();
  return (
    <Dialog title="修改密码" onClose={close} busy={task.busy}>
      <form
        className="stack"
        onSubmit={e => {
          e.preventDefault();
          const {password, next, again} = Object.fromEntries(new FormData(e.currentTarget));
          task.run(async () => {
            if (next !== again) throw Error('两次输入的新密码不一致');
            await api('password', {password, next});
            await refresh();
            close();
            notify('密码已更新，其他设备已退出');
          });
        }}
      >
        <Password label="当前密码" />
        <Password name="next" label="新密码" fresh />
        <Password name="again" label="再次输入新密码" fresh />
        <Warning>{task.error}</Warning>
        <Buttons close={close} busy={task.busy}>
          <button className="primary" disabled={task.busy}>
            确认修改
          </button>
        </Buttons>
      </form>
    </Dialog>
  );
}

function Header({active, data, who, refresh, notify}) {
  const ref = useRef(null),
    [password, change] = useState(false);
  const task = useTask();
  useEffect(() => {
    const close = e => {
      if (e.key === 'Escape' || (e.type === 'click' && !ref.current?.contains(e.target))) ref.current.open = false;
    };
    document.addEventListener('click', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', close);
    };
  }, []);
  return (
    <header className="bar">
      <div className="barInner">
        <div className="identity">
          <Brand />
          {staff && <strong>管理后台</strong>}
        </div>
        <nav aria-label="主导航">
          {Object.entries(nav)
            .filter(([page]) => page !== 'phones' || data.looks?.length)
            .map(([page, text]) => (
              <a key={page} href={'#' + page} aria-current={active === page ? 'page' : undefined}>
                {text}
                {staff && !!data.counts[page] && <sup>{data.counts[page]}</sup>}
              </a>
            ))}
        </nav>
        <details ref={ref} className="profile">
          <summary aria-label="账号菜单">
            <span className="avatar">
              <Icon name="user" size={21} />
            </span>
            {!staff && <span>{data.account.name}</span>}
            <Icon name="down" size={16} />
          </summary>
          <div>
            <strong>{userLabel(who.actor, staff)}</strong>
            <small>
              {modes[data.mode]}
              {who.tenant && ' · ' + who.tenant}
            </small>
            {!staff && data.phone && (
              <a href={data.phone} target="_blank" rel="noreferrer">
                打开网页电话
              </a>
            )}
            {!staff && data.installations?.map(({label,href}) => (
              <a key={href} href={href} target="_blank" rel="noreferrer">{label} 电话</a>
            ))}
            {who.auth === 'password' && (
              <button
                className="plain"
                onClick={() => {
                  ref.current.open = false;
                  change(true);
                }}
              >
                修改密码
              </button>
            )}
            <a href={staff ? base : base + 'admin/'} target="_blank" rel="noreferrer">
              {staff ? '打开客户网站' : '管理后台'}
            </a>
            <button
              className="plain"
              disabled={task.busy}
              onClick={() =>
                task.run(async () => {
                  await api('logout');
                  await refresh();
                })
              }
            >
              退出登录
            </button>
            <Warning>{task.error}</Warning>
          </div>
        </details>
        {password && <PasswordDialog close={() => change(false)} refresh={refresh} notify={notify} />}
      </div>
    </header>
  );
}

function Wave() {
  return (
    <svg className="ribbon" viewBox="0 0 940 180" preserveAspectRatio="none" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="fade">
          <stop stopColor="#778aff" stopOpacity="0" />
          <stop offset=".25" stopColor="#6473ff" stopOpacity=".48" />
          <stop offset="1" stopColor="#3648ee" stopOpacity=".76" />
        </linearGradient>
      </defs>
      <g stroke="url(#fade)" strokeWidth=".95">
        {Array.from({length: 33}, (_, i) => {
          const t = i / 32;
          return (
            <path
              key={i}
              d={`M0 ${145 - 30 * t} C170 ${120 - 83 * t} 165 ${18 + 109 * t} 305 ${106 + 22 * t}
          S481 ${-55 + 205 * t} 596 ${58 + 57 * t} S755 ${206 - 211 * t} 865 ${136 - 113 * t} Q905 ${110 - 99 * t} 940 ${120 - 78 * t}`}
            />
          );
        })}
      </g>
    </svg>
  );
}

function Customer({page, data, version, sync, notify, payment}) {
  const [pay, select] = useState(false);
  const a = data.account;
  return (
    <main className="customer">
      <section className="balance">
        <Wave />
        <div className="balanceDetail">
          可用积分
          <div>
            <strong>{amount(a.available)}</strong>
            <button className="primary" onClick={() => select(true)}>
              充值
            </button>
          </div>
          <span>
            已预留 {amount(a.held)} · {modes[data.mode]}
          </span>
        </div>
      </section>
      <div className="pageTitle">
        <h1>{nav[page]}</h1>
        <button className="plain icon" aria-label="刷新余额和记录" title="刷新余额和记录" onClick={sync}>
          <Icon name="refresh" />
        </button>
      </div>
      {page === 'usage' && <Statement data={data} account={a} version={version} />}
      {page === 'orders' && <Orders data={data} version={version} sync={sync} notify={notify} payment={payment} />}
      {page === 'services' && (
        <section className="services">
          <div className="line">
            <h2>{a.name}</h2>
            {data.installations?.length > 0 && (
              <div className="actions">
                {data.installations.map(({label,href}) => (
                  <a className="button" key={href} href={href} target="_blank" rel="noreferrer">
                    <Icon name="phone" /> {label}
                  </a>
                ))}
              </div>
            )}
            {data.phone && (
              <a className="button primary" href={data.phone} target="_blank" rel="noreferrer">
                <Icon name="phone" />
                打开网页电话
              </a>
            )}
          </div>
          <dl className="facts">
            <div>
              <dt>租户 ID</dt>
              <dd>{a.tenant}</dd>
            </div>
            <div>
              <dt>可用服务</dt>
              <dd>{a.supported.map(id => data.models[id]).join('、') || '等待站点接入'}</dd>
            </div>
            <div>
              <dt>当前并发</dt>
              <dd>
                {a.active} / {a.concurrency}
              </dd>
            </div>
            <div>
              <dt>账面余额</dt>
              <dd>{amount(a.balance)} 积分</dd>
            </div>
            <div>
              <dt>待核对预留</dt>
              <dd>{amount(a.reviewHold)} 积分</dd>
            </div>
          </dl>
          <p className="muted">
            通话使用站点原有的身份和权限。需要新增站点或变更语音模型时，请联系管理员。接入密钥只用于站点服务器。
          </p>
          <Rates data={data} account={a} />
        </section>
      )}
      {pay && (
        <Recharge
          account={a}
          data={data}
          close={() => select(false)}
          done={msg => {
            select(false);
            location.hash = 'orders';
            sync();
            notify(msg);
          }}
        />
      )}
    </main>
  );
}

export function Workspace({who, refresh, payment}) {
  const [page, go] = useState(current),
    [data, show] = useState(null),
    [error, fail] = useState(''),
    [message, notify] = useState('');
  const [version, bump] = useState(0);
  const counter = useRef(0);
  const sync = async () => {
    const n = ++counter.current;
    try {
      const overview = await api('overview');
      if (counter.current === n) {
        show(overview);
        fail('');
        bump(n);
      }
    } catch (e) {
      if (counter.current === n) fail(e.message);
    }
  };
  useEffect(() => {
    const navigate = () => {
      go(current());
      window.scrollTo(0, 0);
      sync();
    };
    const focus = () => {
      if (!document.hidden && !document.querySelector('dialog[open]')) sync();
    };
    const timer = window.setInterval(() => {
      if (['usage', 'tenants'].includes(current())) focus();
    }, 12000);
    window.addEventListener('hashchange', navigate);
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', focus);
    sync();
    return () => {
      window.removeEventListener('hashchange', navigate);
      window.removeEventListener('focus', focus);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', focus);
    };
  }, []);
  useEffect(() => {
    if (!message) return;
    const id = setTimeout(() => notify(''), 4200);
    return () => clearTimeout(id);
  }, [message]);
  if (!data)
    return (
      <div className="centered">
        {error ? (
          <>
            <Warning>{error}</Warning>
            <button onClick={sync}>重试</button>
          </>
        ) : (
          '正在读取账户…'
        )}
      </div>
    );
  const props = {data, version, sync, notify};
  const currentPage = page === 'phones' && !data.looks?.length ? 'usage' : page;
  return (
    <div className={staff ? 'console staff' : 'console'}>
      <Header active={currentPage} data={data} who={who} refresh={refresh} notify={notify} />
      {error && (
        <div className="errorBar" role="alert">
          {error}
          <button className="link" onClick={sync}>
            刷新
          </button>
        </div>
      )}
      {staff ? (
        page === 'tenants' ? (
          <Management {...props} />
        ) : (
          <main className="queue">
            <div className="pageTitle">
              <h1>{nav[page]}</h1>
              <button onClick={sync}>
                <Icon name="refresh" />
                刷新
              </button>
            </div>
            {page === 'orders' ? <Orders {...props} /> : <Reviews {...props} />}
          </main>
        )
      ) : currentPage === 'phones' ? (
        <Phones data={data} notify={notify} wave={<Wave />} />
      ) : (
        <Customer {...props} page={currentPage} payment={payment} />
      )}
      {message && (
        <div className="toast" role="status">
          {message}
        </div>
      )}
    </div>
  );
}
