import {useCallback, useEffect, useRef, useState} from 'react';

export const {base, area} = document.documentElement.dataset;
export const staff = area === 'admin';
export const modes = {trial: '试用积分', simulation: '试用积分 · 模拟支付', test: '测试支付', live: '正式积分'};
export const amount = value => (value / 1e6).toLocaleString('en-US', {maximumFractionDigits: 6});
export const unitAmount = value => (value / 1e6).toLocaleString('en-US', {maximumFractionDigits: 12});
export const number = value => Number(value).toLocaleString('en-US', {maximumFractionDigits: 6});
export const signed = value => (value > 0 ? '+' : '') + amount(value);
export const userLabel = (actor, operator = false) =>
  actor === '@feishu-owner' ? '飞书所有者' : actor?.startsWith('@') ? (operator ? '管理员' : '授权设备') : actor;
export const modelName = (data, id) =>
  ({
    ultra: 'Ultra',
    direct: '站点直连',
    credit: '积分充值',
    adjustment: '积分调整',
    review: '账单核对',
    reversal: '退款与争议',
  })[id] ??
  data.models[id] ??
  id;
let viewId = null;
const reads = new Set(['status','overview','statement','orders','reviews','users','audit']);
export async function api(route, body = {}, signal, retry = true) {
  // Resume an idle serverless connection once on a read. A write may have
  // committed even when the response was lost, so never replay it here.
  const canRetry = retry && reads.has(route) && !signal?.aborted;
  const requestedView = viewId;
  let res;
  try {
    res = await fetch(base + (staff ? 'control/' : 'api/') + route, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      signal,
      headers: {
        'X-Voice-Client': 'portal',
        'Content-Type': 'application/json',
        ...(viewId && route !== 'status' ? {'X-Voice-View': viewId} : {}),
      },
      body: JSON.stringify(body),
    });
  } catch {
    if (canRetry && !signal?.aborted && requestedView === viewId) return api(route,body,signal,false);
    throw Error('连接失败，请检查网络后刷新核对');
  }
  const data = await res.json().catch(() => null);
  if (canRetry && [502,503,504].includes(res.status) && !signal?.aborted && requestedView === viewId)
    return api(route,body,signal,false);
  if (res.status === 401) {
    viewId = null;
    window.dispatchEvent(new Event('logout'));
  }
  if (!res.ok || !data) throw Error(data?.error || '操作未完成，请刷新核对');
  if (route === 'status') viewId = data.viewId;
  if (route === 'logout') viewId = null;
  return data;
}
const shapes = {
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  hide: 'm3 3 18 18M10 5.2a10 10 0 0 1 2-.2c6.5 0 10 7 10 7s-.8 1.6-2.5 3.3M6 6.9A18 18 0 0 0 2 12s3.5 7 10 7c2 0 3.7-.5 5.2-1.3M10 10a3 3 0 0 0 4 4',
  close: 'M5 5l14 14M19 5 5 19',
  plus: 'M4 12h16M12 4v16',
  down: 'm5 9 7 7 7-7',
  left: 'm15 5-7 7 7 7',
  right: 'm9 5 7 7-7 7',
  up: 'm5 15 7-7 7 7',
  user: 'M17 8a5 5 0 1 1-10 0 5 5 0 1 1 10 0M3 21a9 8 0 0 1 18 0',
  calendar: 'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM7 3v4m10-4v4M3 10h18M7 14h2',
  box: 'm12 2 9 5v10l-9 5-9-5V7l9-5ZM3 7l9 5 9-5M12 12v10M7 5l9 5',
  download: 'M12 2v13m-5-5 5 5 5-5M3 15v4q0 2 2 2h14q2 0 2-2v-4',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  settings:
    'M10 2h4l.5 2.6 2.1.9L19 4.1 21.8 7l-1.4 2.3.8 2.1 2 .6v3l-2.6.5-.9 2.1.9 1.6-2.9 2.5-2.1-1.3-1.7.6-.4 1h-3l-.6-1.7-2.2-.9-2.4 1.3-2.5-2.9 1.4-2.1L3.4 14 1 13.5v-3L3.5 10l.9-2.3L3 5.6 5.8 3l2.3 1.4 1.5-.6L10 2Zm6 10.5a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  wallet: 'M3 6h17q1 0 1 2v11q0 2-2 2H5q-2 0-2-2V6q0-1 2-1l11-3q1 0 1 1v3M21 11h-5a2 2 0 0 0 0 5h5m-5-2.5h.2',
  layers: 'm2 7 10-5 10 5-10 5L2 7Zm0 5 10 5 10-5M2 17l10 5 10-5',
  mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0V5ZM5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6',
  sound: 'M3 10v4M7.5 6v12M12 2v20M16.5 7v10M21 9v6',
  copy: 'M8 8h13v13H8zM16 5V3H3v13h2',
  refresh: 'M20 10a8 8 0 0 0-14-3L3 10m0-6v6h6m-5 4a8 8 0 0 0 14 3l3-3m0 6v-6h-6',
  phone: 'M6 3h3l2 5-3 2q2 4 6 6l2-3 5 2v3q0 3-3 3C10 20 4 14 3 6q0-3 3-3Z',
};
export function Icon({name, size = 19}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={shapes[name]} />
    </svg>
  );
}
export function Brand() {
  return (
    <a href={base + (staff ? 'admin/' : '')} className="brand">
      <img src={base + 'brand.png'} alt="" />V Voice
    </a>
  );
}
export function Dialog({title, onClose, children, wide = false, busy = false}) {
  const ref = useRef(null);
  useEffect(() => {
    const node = ref.current;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? 'wide' : ''}
      aria-label={title}
      onCancel={event => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="dialogTitle">
        <h2>{title}</h2>
        <button type="button" className="plain icon" aria-label="关闭" disabled={busy} onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function Warning({children}) {
  return children ? (
    <div className="warning" role="alert">
      {children}
    </div>
  ) : null;
}
export function Password({label = '密码', name = 'password', fresh = false}) {
  const [see, show] = useState(false);
  return (
    <div>
      <label htmlFor={name}>{label}</label>
      <div className="password">
        <input
          id={name}
          name={name}
          type={see ? 'text' : 'password'}
          autoComplete={fresh ? 'new-password' : 'current-password'}
          placeholder={fresh ? '至少 12 个字符' : '请输入密码'}
          required
          minLength={fresh ? 12 : 1}
          maxLength={256}
        />
        <button
          className="plain icon"
          type="button"
          aria-label={see ? '隐藏密码' : '显示密码'}
          onClick={() => show(!see)}
        >
          <Icon name={see ? 'hide' : 'eye'} size={22} />
        </button>
      </div>
    </div>
  );
}
export function useTask() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const lock = useRef(false);
  const run = useCallback(async fn => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e.message || '操作未完成');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }, []);
  return {busy, error, run, clear: () => setError('')};
}
export function useRows(route, body, version) {
  const key = JSON.stringify([route, body]);
  const [result, save] = useState({});
  useEffect(() => {
    const controller = new AbortController();
    api(route, body, controller.signal).then(
      data => save({key, data}),
      e => {
        if (!controller.signal.aborted) save({key, error: e.message});
      }
    );
    return () => controller.abort();
  }, [key, version]);
  return result.key === key ? result : {loading: true};
}
export function Steps({page, pages, setPages, next, limit, setLimit}) {
  return (
    <div className="steps">
      <button className="icon" disabled={!page} aria-label="上一页" onClick={() => setPages(pages.slice(0, -1))}>
        <Icon name="left" size={16} />
      </button>
      <span>{page + 1}</span>
      <button className="icon" disabled={!next} aria-label="下一页" onClick={() => setPages([...pages, next])}>
        <Icon name="right" size={16} />
      </button>
      {setLimit && (
        <select
          aria-label="每页条数"
          value={limit}
          onChange={e => {
            setPages([]);
            setLimit(Number(e.target.value));
          }}
        >
          {[20, 50, 100].map(n => (
            <option value={n} key={n}>
              {n} 条/页
            </option>
          ))}
        </select>
      )}
    </div>
  );
}
export function Buttons({close, busy, children}) {
  return (
    <div className="actions">
      <button type="button" disabled={busy} onClick={close}>
        取消
      </button>
      {children}
    </div>
  );
}
