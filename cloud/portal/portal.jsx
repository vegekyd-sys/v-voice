import {useEffect, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {api, base, staff, Brand, Dialog, Password, Warning, useTask} from './ui.jsx';
import {Workspace} from './workspace.jsx';

const fragment = location.hash.slice(1);
const params = new URLSearchParams(fragment);
const payment = new URLSearchParams(location.search).get('receipt');
const invite = params.get('activate'),
  ticket = params.get('ticket');
if (invite || ticket || fragment === 'feishu' || payment)
  history.replaceState(null, '', location.pathname + (payment ? '#orders' : ''));
document.title = staff ? '管理后台 · V Voice' : 'V Voice · 语音服务';

async function feishu(returning = false) {
  const {nonce} = await api('challenge');
  const res = await fetch('/voice/portal-owner', {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    headers: {'X-Voice-Challenge': nonce},
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw Error(data?.error || '本站飞书暂时无法登录');
  if (data.authorize) {
    if (returning) throw Error('未找到有效飞书登录，请允许本站 Cookie 后重试');
    const url = new URL(data.authorize);
    if (
      ![
        'https://accounts.feishu.cn',
        'https://open.feishu.cn',
        'https://accounts.larksuite.com',
        'https://open.larksuite.com',
      ].includes(url.origin)
    )
      throw Error('请检查飞书登录地址');
    location.assign(url.href);
    return false;
  }
  await api('feishu', {nonce, proof: data.proof});
  return true;
}

function Information({mode, onClose}) {
  return (
    <Dialog title="服务说明" onClose={onClose}>
      <div className="prose">
        <h3>用声音和自己的助手沟通</h3>
        <p>通过站点的电话入口和助手对话，选择熟悉的声音，让助手边讲边展示图片。可用模型由站点开通。</p>
        <h3>语音服务处理什么</h3>
        <p>
          通话音频、必要的上下文、工具返回结果和你分享的画面会发往语音节点。讲解搜图会向图片服务提交关键词。记忆查询、任务执行和通话权限由你的站点管理。
        </p>
        <h3>充值与计费</h3>
        <p>
          登录后可查看单价、通话用量和充值记录。
          {mode === 'live' ? '付款确认后积分到账。' : '当前为试用环境，积分仅用于试算，不收取真实费用。'}{' '}
          如需邀请或重设密码，请联系站点管理员。
        </p>
        <div className="actions">
          <a className="button" href={staff ? base : base + 'admin/'}>
            {staff ? '客户登录' : '管理后台'}
          </a>
          <button className="primary" onClick={onClose}>
            知道了
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function SignIn({status, error, ready}) {
  const [page, open] = useState(!staff && invite ? 'activate' : 'login'),
    [code, show] = useState(null),
    [help, explain] = useState(false);
  const [problem, message] = useState(error);
  const task = useTask();
  const change = next => {
    task.clear();
    show(null);
    message('');
    open(next);
  };
  const pair = () =>
    task.run(async () => {
      message('');
      show(await api('pair'));
    });
  useEffect(() => {
    if (!code) return;
    let live = true,
      timer;
    const poll = async () => {
      try {
        if (code.expires < Date.now()) throw Error('设备码已过期，请重新申请');
        const result = await api('poll');
        if (!live) return;
        if (result.ok) await ready();
        else timer = setTimeout(poll, 2200);
      } catch (e) {
        if (live) {
          show(null);
          message(e.message);
        }
      }
    };
    timer = setTimeout(poll, 1800);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [code]);
  const submit = event => {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.currentTarget));
    task.run(async () => {
      message('');
      if (page === 'activate' && body.password !== body.again) throw Error('两次输入的密码不一致');
      await api(page, {...body, again: undefined});
      await ready();
    });
  };
  const pairing = staff || code;
  return (
    <div className="landing">
      <header>
        <Brand />
        <button className="link" onClick={() => explain(true)}>
          服务说明
        </button>
      </header>
      <main>
        <section className="intro">
          <h1>{staff ? '管理语音服务' : '给你的助手打电话'}</h1>
          <p>{staff ? '管理租户、语音单价、充值订单和用量。' : '语音由 V Voice 提供，记忆与任务留在你的站点。'}</p>
          <img src={base + 'wave.webp'} width="1817" height="866" alt="" fetchPriority="high" />
        </section>
        <section className="access">
          <h2>{staff ? '管理后台' : code ? '设备验证' : page === 'activate' ? '激活账号' : '登录 V Voice'}</h2>
          <Warning>{task.error || problem}</Warning>
          {pairing ? (
            <div className="stack">
              {code ? (
                <>
                  <p className="muted">请在授权终端确认本设备，设备码 3 分钟内有效。</p>
                  <output className="device">{code.code.match(/.{4}/g).join(' ')}</output>
                  <p className="muted">正在等待确认… 只核对你本人打开的页面。</p>
                  <button onClick={() => change('login')}>取消</button>
                </>
              ) : (
                <>
                  <p className="muted">仅限服务管理员。验证通过后，可在这台设备上管理租户和账单。</p>
                  <button className="primary" onClick={pair} disabled={task.busy}>
                    验证管理设备
                  </button>
                </>
              )}
              {staff && <a href={base}>返回客户登录</a>}
            </div>
          ) : (
            <>
              <form className="stack" onSubmit={submit}>
                {page === 'activate' ? (
                  <>
                    <label>
                      激活码
                      <input
                        name="code"
                        autoComplete="off"
                        type="password"
                        defaultValue={invite ?? ''}
                        placeholder="输入管理员提供的一次性激活码"
                        required
                      />
                    </label>
                    <Password label="设置密码" fresh />
                    <Password label="再次输入密码" name="again" fresh />
                  </>
                ) : (
                  <>
                    <label>
                      账号
                      <input
                        name="login"
                        placeholder="请输入账号"
                        required
                        autoComplete="username"
                        maxLength={96}
                        autoCapitalize="none"
                        spellCheck="false"
                      />
                    </label>
                    <Password />
                  </>
                )}
                <button className="primary submit" disabled={task.busy}>
                  {task.busy ? '请稍候…' : page === 'activate' ? '激活并登录' : '登录'}
                </button>
              </form>
              {page === 'login' && status.feishu && (
                <div className="alternative">
                  <button
                    className="accent"
                    disabled={task.busy}
                    onClick={() =>
                      task.run(async () => {
                        if (await feishu()) await ready();
                      })
                    }
                  >
                    使用本站飞书登录
                  </button>
                </div>
              )}
              <p className="signup">
                {page === 'login' ? (
                  <>
                    首次使用？{' '}
                    <button className="link" onClick={() => change('activate')}>
                      激活账号
                    </button>
                  </>
                ) : (
                  <button className="link" onClick={() => change('login')}>
                    返回登录
                  </button>
                )}
              </p>
            </>
          )}
        </section>
      </main>
      <footer>
        <span>V Voice</span>
        <div>
          {!staff && (
            <button className="link" onClick={pair} disabled={task.busy}>
              设备码登录
            </button>
          )}
          <a href={staff ? base : base + 'admin/'}>{staff ? '客户登录' : '管理后台'}</a>
        </div>
      </footer>
      {help && <Information mode={status.mode} onClose={() => explain(false)} />}
    </div>
  );
}

function App() {
  const [status, set] = useState(null),
    [error, fail] = useState('');
  const refresh = async () => {
    set(await api('status'));
    fail('');
  };
  useEffect(() => {
    const reset = () => {
      set(old => ({...old, who: null}));
      fail('请重新登录');
    };
    // A link pasted into an already open console changes only the fragment.
    const resume = () => {
      if (/^#(?:ticket=|activate=|feishu$)/.test(location.hash)) location.reload();
    };
    window.addEventListener('hashchange', resume);
    window.addEventListener('logout', reset);
    (async () => {
      try {
        if (ticket) await api('ticket', {ticket});
        else if (fragment === 'feishu' && !staff) await feishu(true);
        if (invite && !staff) await api('logout');
        await refresh();
      } catch (e) {
        set(await api('status').catch(() => ({who: null})));
        fail(e.message);
      }
    })();
    return () => {
      window.removeEventListener('logout', reset);
      window.removeEventListener('hashchange', resume);
    };
  }, []);
  useEffect(() => {
    if (!status?.who) return;
    const t = setTimeout(
      () => {
        set({...status, who: null});
        fail('登录已过期，请重新登录');
      },
      Math.max(1000, status.who.expires - Date.now())
    );
    return () => clearTimeout(t);
  }, [status]);
  if (!status)
    return (
      <div role="status" className="centered">
        正在连接 V Voice…
      </div>
    );
  return status.who ? (
    <Workspace who={status.who} refresh={refresh} payment={payment} />
  ) : (
    <SignIn status={status} ready={refresh} error={error} />
  );
}
createRoot(document.getElementById('app')).render(<App />);
