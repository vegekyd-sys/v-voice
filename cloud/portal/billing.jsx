import {Fragment, useState} from 'react';
import {
  Icon,
  Buttons,
  Dialog,
  Warning,
  amount,
  api,
  modelName,
  number,
  signed,
  staff,
  Steps,
  useRows,
  useTask,
  unitAmount,
} from './ui.jsx';
import {isCall, isSearch, isWriter, rateKeys} from '../catalog.mjs';
import {apiTariff} from '../api-prices.mjs';
import {PublicRates} from './rate-card.jsx';

const dateAt = days => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const rangeTitle = ({from, to}) => (from + '   ~   ' + to).replaceAll('-', '/');
const shortTime = time => time.slice(5, 16).replace('-', '/');
const callTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'short',
});
const rowName = (data, row) => modelName(data, row.kind === 'direct' ? row.detail.model : row.kind);
const labels = {
  asrSeconds: '语音识别',
  prompt: '非缓存输入',
  completion: '输出',
  cached: '缓存',
  ttsChars: '语音合成',
  images: 'Brave 图片检索',
  imageSearch: 'DeepSeek 图片检索',
};
const tokens = q => (q.prompt ?? 0) + (q.cached ?? 0) + (q.completion ?? 0);
const flashTokens = (q, field) => (q['flash' + field] ?? 0) + (q['flashPeak' + field] ?? 0);
// A tab can outlive a Preview deployment. A new service must not be
// interpreted as a pair of timed audio streams in the table or CSV.
const timedAudio = (kind, q) => Number.isFinite(q[kind + 'In']) && Number.isFinite(q[kind + 'Out']);
const refreshUsage = '请刷新页面查看此服务的用量';
function usage(row) {
  if (row.kind === 'direct') return '站点直连 · ' + number(row.detail.durationMs / 1000) + ' 秒';
  const q = row.detail.qty;
  if (!q)
    return row.kind === 'reversal'
      ? '退款与争议'
      : row.detail.method === 'application'
        ? '试用积分'
        : row.detail.method === 'simulation' ? '模拟支付' : row.detail.order
          ? '在线充值'
          : row.detail.source
            ? '账单核对'
            : '管理员调整';
  if (isSearch(row.kind)) return number(q.images ?? q.imageSearch) + ' 次';
  if (isWriter(row.kind)) return number(flashTokens(q,'Input') + flashTokens(q,'Cached') + flashTokens(q,'Output')) + ' tokens';
  if (row.kind === 'ultra') return number(tokens(q)) + ' tokens · ' + number(q.ttsChars) + ' 字';
  if (q.seedVoice != null)
    return (
      '通话 ' +
      number(q.seedVoice + q.seedVideo) +
      ' 秒' +
      (q.seedVideo ? ' · 含视频 ' + number(q.seedVideo) + ' 秒' : '')
    );
  if (q.grokSession != null) return '通话 ' + number(q.grokSession) + ' 秒 · 文本 ' + number(q.grokText) + ' 条';
  if (q.duplexInput != null) return '约 ' + number(q.duplexInput + q.duplexOutput) + ' 音频 tokens';
  if (!timedAudio(row.kind, q)) return refreshUsage;
  return '输入 ' + number(q[row.kind + 'In']) + ' 秒 · 输出 ' + number(q[row.kind + 'Out']) + ' 秒';
}
function status(row, data) {
  if (row.kind === 'direct') return '未计费';
  if (row.decision) return row.decision === 'waive' ? '已免收' : '已核对';
  if (row.review) return '待核对';
  if (row.detail.status === 'failed' || (row.detail.status === 'setup-failed' && !row.delta)) return '未计费';
  if (row.detail.qty) return data.trial ? '已试算' : '已结算';
  return row.delta > 0 ? '已入账' : '已扣除';
}
function Metric({icon, name, children}) {
  return (
    <div className="metric">
      <Icon name={icon} size={26} />
      <div>
        {name}
        <strong>{children}</strong>
      </div>
    </div>
  );
}
export function Breakdown({row, data}) {
  const d = row.detail,
    q = d.qty,
    start = d.connected ?? d.started,
    duration = d.connectedMs ?? d.usage?.connectedMs ?? d.durationMs,
    price =
      d.price ??
      Object.fromEntries(
        Object.keys(q ?? {}).map(k => [k, d.rates?.[k] == null ? null : d.rates[k] * (d.markup ?? data.markup)])
      );
  return (
    <div className="breakdown">
      {row.kind === 'direct' && (
        <p>这通电话由本站直接处理，未使用 V Voice 云端服务，未扣积分。完整对话可在飞书通话纪要中查看。</p>
      )}
      {Number.isFinite(start) && Number.isFinite(duration) && duration >= 0 && isCall(row.kind) && (
        <p className="muted">
          {callTime.formatRange?.(start, start + duration) ?? callTime.format(start)} · {number(duration / 1000)}{' '}
          秒
        </p>
      )}
      {q && (
        <>
          {d.tariff === apiTariff && (
            <p className="muted">
              {row.kind === 'seeduplex' || row.kind === 'gemini-4-live'
                ? '按可见的音视频用量估算，未含未返回的文本和历史上下文。'
                : '按 2026 年 12 月 31 日价表' + (data.trial ? '试算。' : '计价。')}
            </p>
          )}
          {data.trial && !d.tariff && <p className="muted">按这笔服务开始时的历史费率计算，保留原金额。</p>}
          <h3>用量明细</h3>
          {(d.reactionReceipts ?? d.usage?.reactionReceipts) > 0 && (
            <p>动态表情判断 {number(d.reactionReceipts ?? d.usage?.reactionReceipts)} 次，费用已计入本次通话。</p>
          )}
          {(d.reactionUnpriced ?? d.usage?.reactionUnpriced) > 0 && (
            <p className="muted">
              另有 {number(d.reactionUnpriced ?? d.usage?.reactionUnpriced)} 次表情判断缺少完整用量回执，未扣积分。
            </p>
          )}
          <div className="metrics">
            {row.kind === 'ultra' ? (
              <>
                <Metric icon="mic" name={d.meter === 'delivered' ? '上行音频' : '语音识别'}>
                  {number(q.asrSeconds)} 秒
                </Metric>
                <Metric icon="layers" name="模型推理">
                  {number(tokens(q))} tokens
                </Metric>
                <Metric icon="sound" name="语音合成">
                  {number(q.ttsChars)} 字
                </Metric>
              </>
            ) : isWriter(row.kind) ? (
              <>
                <Metric icon="layers" name="普通输入">{number(flashTokens(q,'Input'))} tokens</Metric>
                <Metric icon="layers" name="缓存命中">{number(flashTokens(q,'Cached'))} tokens</Metric>
                <Metric icon="layers" name="输出">{number(flashTokens(q,'Output'))} tokens</Metric>
              </>
            ) : isSearch(row.kind) ? (
              <Metric icon="search" name="图片检索">
                {number(q.images ?? q.imageSearch)} 次
              </Metric>
            ) : q.seedVoice != null ? (
              <>
                <Metric icon="phone" name="纯语音">
                  {number(q.seedVoice)} 秒
                </Metric>
                <Metric icon="layers" name="视频含语音">
                  {number(q.seedVideo)} 秒
                </Metric>
                {q.ttsChars > 0 && (
                  <Metric icon="sound" name="额外合成">
                    {number(q.ttsChars)} 字
                  </Metric>
                )}
              </>
            ) : q.grokSession != null ? (
              <>
                <Metric icon="phone" name="接通时长">
                  {number(q.grokSession)} 秒
                </Metric>
                <Metric icon="layers" name="文本事件">
                  {number(q.grokText)} 条
                </Metric>
              </>
            ) : q.duplexInput != null ? (
              <>
                <Metric icon="mic" name="输入音频估算">
                  {number(q.duplexInput)} tokens
                </Metric>
                <Metric icon="sound" name="输出音频估算">
                  {number(q.duplexOutput)} tokens
                </Metric>
                {q.ttsChars > 0 && (
                  <Metric icon="layers" name="额外合成">
                    {number(q.ttsChars)} 字
                  </Metric>
                )}
              </>
            ) : timedAudio(row.kind, q) ? (
              <>
                <Metric icon="mic" name="输入">
                  {number(q[row.kind + 'In'])} 秒
                </Metric>
                <Metric icon="sound" name="输出">
                  {number(q[row.kind + 'Out'])} 秒
                </Metric>
                {q.geminiVideo > 0 && (
                  <Metric icon="layers" name="视频">
                    {number(q.geminiVideo)} 秒
                  </Metric>
                )}
                {q.ttsChars > 0 && (
                  <Metric icon="layers" name="语音合成">
                    {number(q.ttsChars)} 字
                  </Metric>
                )}
              </>
            ) : (
              <p className="muted">{refreshUsage}</p>
            )}
          </div>
          {(row.review || row.entry) && (
            <p className="notice">
              {row.decision
                ? row.decision === 'waive'
                  ? '费用已免收，原扣款如有退回会单独显示。'
                  : '已完成核对，补扣记录单独显示。'
                : row.delta < 0
                  ? '已扣 ' + amount(-row.delta) + ' 积分，正在核对。'
                  : '本次暂未扣款，已预留 ' + amount(row.reserved ?? 0) + ' 积分。'}
            </p>
          )}
        </>
      )}
      <details open={!q}>
        <summary>{q ? '查看单价与流水号' : '查看流水号'}</summary>
        <dl className="facts">
          {Object.entries(q ?? {}).map(([k, v]) => (
            <div key={k}>
              <dt>{labels[k] ?? data.prices[k] ?? k}</dt>
              <dd>
                {number(v)} × {price[k] == null ? '单价待核对' : unitAmount(price[k]) + ' 积分'}
              </dd>
            </div>
          ))}
          {q && (
            <div>
              <dt>{data.trial ? '试算金额' : '按量金额'}</dt>
              <dd>{amount(d.estimate ?? d.cost * d.markup)} 积分</dd>
            </div>
          )}
          {d.method && (
            <div>
              <dt>来源</dt>
              <dd>
                {d.method === 'application' ? '试用申请' : d.method === 'simulation' ? '模拟支付' : d.method === 'live' ? 'Stripe 支付' : 'Stripe 测试'}
              </dd>
            </div>
          )}
          {row.kind === 'review' && d.model && (
            <div>
              <dt>原服务</dt>
              <dd>{modelName(data, d.model)}</dd>
            </div>
          )}
          <div>
            <dt>时间 · UTC</dt>
            <dd>{row.created}</dd>
          </div>
          <div>
            <dt>流水号</dt>
            <dd>{row.id ?? row.entry}</dd>
          </div>
          {(d.order || d.source) && (
            <div>
              <dt>{d.order ? '订单号' : '原流水'}</dt>
              <dd>{d.order ?? d.source}</dd>
            </div>
          )}
          {d.meter === 'opening' && (
            <div>
              <dt>来源</dt>
              <dd>历史试用账单</dd>
            </div>
          )}
          {d.meter === 'delivered' && (
            <div>
              <dt>计量口径</dt>
              <dd>{isSearch(row.kind) ? '成功检索次数' : isWriter(row.kind) ? '模型返回的实际用量' : '接入点实际收发的音频与用量回执'}</dd>
            </div>
          )}
          {staff && d.note && (
            <div>
              <dt>内部备注</dt>
              <dd>{d.note}</dd>
            </div>
          )}
          {staff && q && (
            <>
              <div>
                <dt>成本</dt>
                <dd>
                  {amount(d.cost)} 积分 × {d.markup}
                </dd>
              </div>
              <div>
                <dt>缺少回执</dt>
                <dd>{d.unconfirmed ?? 0}</dd>
              </div>
              {isCall(row.kind) && (
                <div>
                  <dt>语音合成失败</dt>
                  <dd>{d.usage?.ttsFailed ?? 0}</dd>
                </div>
              )}
              <div>
                <dt>未扣差额</dt>
                <dd>{amount(d.shortfall ?? 0)}</dd>
              </div>
              <div>
                <dt>线路</dt>
                <dd>{d.route ?? '历史记录未标注'}</dd>
              </div>
            </>
          )}
        </dl>
      </details>
    </div>
  );
}

const safe = value => {
  const str = String(value ?? '');
  return (
    '"' + (typeof value === 'string' && /^\s*[=+\-@\t\r]/.test(str) ? "'" : '') + str.replaceAll('"', '""') + '"'
  );
};
export async function statementCsv(data, filter, tenant, request = api) {
  const rows = [
    [
      '时间 (UTC)',
      '流水号',
      '服务',
      '用量',
      '积分变化',
      '状态',
      '预留积分',
      '用量明细',
      '成交单价 (积分)',
      '关联订单或流水',
      '费率版本',
      ...(staff ? ['成本 (积分)', '未扣差额 (积分)', '缺少回执'] : []),
    ],
  ];
  let before;
  do {
    const page = await request('statement', {...filter, tenant, before, limit: 1000});
    for (const row of page.entries) {
      const d = row.detail;
      const prices = Object.fromEntries(
        Object.keys(d.qty ?? {}).map(key => [key, (d.price?.[key] ?? d.rates?.[key] * d.markup) / 1e6])
      );
      rows.push([
        row.created,
        row.id,
        row.kind === 'review' && d.model ? modelName(data, d.model) + ' · 核对' : rowName(data, row),
        usage(row),
        row.delta / 1e6,
        status(row, data),
        (row.reserved ?? 0) / 1e6,
        JSON.stringify(d.qty ?? {}),
        JSON.stringify(prices),
        d.order ?? d.source ?? '',
        d.tariff ?? (d.qty ? '历史费率' : ''),
        ...(staff
          ? row.kind === 'direct'
            ? ['', '', '']
            : [(d.cost ?? 0) / 1e6, (d.shortfall ?? 0) / 1e6, d.unconfirmed ?? 0]
          : []),
      ]);
    }
    before = page.next;
  } while (before);
  return new Blob(['\ufeff', rows.map(row => row.map(safe).join(',')).join('\r\n')], {
    type: 'text/csv;charset=utf-8',
  });
}
async function exportRows(data, filter, tenant) {
  const blob = await statementCsv(data, filter, tenant);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'V-Voice-' + tenant + '-' + filter.from + '-' + filter.to + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

function Dates({filter, change, close}) {
  const [from, start] = useState(filter.from),
    [to, end] = useState(filter.to);
  return (
    <Dialog title="账单日期" onClose={close}>
      <form
        className="stack"
        onSubmit={e => {
          e.preventDefault();
          change({from, to});
          close();
        }}
      >
        <div className="picks">
          {[
            [0, '今天'],
            [6, '近 7 天'],
            [29, '近 30 天'],
          ].map(([days, label]) => (
            <button
              key={days}
              type="button"
              onClick={() => {
                start(dateAt(days));
                end(dateAt(0));
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <label>
          起始日期
          <input type="date" value={from} required max={to} onChange={e => start(e.target.value)} />
        </label>
        <label>
          结束日期
          <input type="date" value={to} required min={from} max={dateAt(0)} onChange={e => end(e.target.value)} />
        </label>
        <small>包含起止两天，按协调世界时（UTC）统计。</small>
        <Buttons close={close}>
          <button className="primary">查看账单</button>
        </Buttons>
      </form>
    </Dialog>
  );
}
function Summary({data, rows, directCount}) {
  const services = rows.filter(r => data.models[r.kind]);
  const corrections = services.some(r => r.correction);
  if (staff)
    return (
      <>
        <h3 className="sectionTitle">服务对账汇总</h3>
        <div className="scroll">
          <table className="summary">
            <thead>
              <tr>
                {[
                  '服务',
                  '笔数',
                  '成本',
                  '原扣积分',
                  ...(corrections ? ['核对变动', '净扣积分'] : []),
                  '未扣差额',
                  '待核对',
                ].map(title => (
                  <th key={title}>{title}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {services.map(r => (
                <tr key={r.kind}>
                  <td>{modelName(data, r.kind)}</td>
                  <td>{r.count}</td>
                  <td>{amount(r.cost)}</td>
                  <td>{amount(-r.delta || 0)}</td>
                  {corrections && <td>{signed(r.correction)}</td>}
                  {corrections && <td>{amount(-r.net || 0)}</td>}
                  <td>{amount(r.shortfall)}</td>
                  <td>{r.review}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!services.length && !directCount && <p className="empty">这段时间暂无服务用量</p>}
        </div>
        {directCount > 0 && <p className="muted">{directCount} 次站点直连未计费，列在下方流水中。</p>}
        <h3 className="sectionTitle">账单流水明细</h3>
      </>
    );
  const count = filter => services.reduce((n, r) => n + (filter(r.kind) ? r.count : 0), 0);
  const calls = count(isCall), photos = count(isSearch), boards = count(k => k === 'board'), summaries = count(k => k === 'summary');
  const spend = rows.reduce((n, r) => (data.models[r.kind] || r.kind === 'review' ? n - r.delta : n), 0);
  return (
    <div className="summaryLine">
      <span>
        <strong>{calls + directCount}</strong> 次通话{directCount > 0 && '（含 ' + directCount + ' 次直连）'}
      </span>
      <span>
        <strong>{photos}</strong> 次搜图
      </span>
      {boards > 0 && <span><strong>{boards}</strong> 次讲解请求</span>}
      {summaries > 0 && <span><strong>{summaries}</strong> 次总结</span>}
      <span>
        {spend < 0 ? '净退回' : data.trial ? '试算消耗' : '已消耗'} <strong>{amount(Math.abs(spend))}</strong> 积分
      </span>
    </div>
  );
}

export function Statement({data, account, version}) {
  const {tenant} = account;
  const [selection, change] = useState({kind: ''}),
    [picker, show] = useState(false);
  const filter = {from: dateAt(29), to: dateAt(0), ...selection};
  const [expanded, expand] = useState(staff ? null : undefined),
    [pages, turn] = useState([]),
    [limit, size] = useState(20);
  const task = useTask();
  const clear = patch => {
    change({...selection, ...patch});
    turn([]);
    expand(null);
  };
  const {
    data: table,
    error,
    loading,
  } = useRows('statement', {tenant, ...filter, before: pages.at(-1), limit}, version);
  const selected = expanded === undefined ? table?.entries[0]?.id : expanded;
  return (
    <section className="statements">
      <div className="toolbar">
        <button className="dateRange" onClick={() => show(true)}>
          <Icon name="calendar" />
          {rangeTitle(filter)}
          <Icon name="down" size={16} />
        </button>
        <div className="select">
          <Icon name="box" />
          <select aria-label="按服务筛选" value={filter.kind} onChange={e => clear({kind: e.target.value})}>
            <option value="">全部服务</option>
            {[
              ...Object.keys(data.models).filter(id => id !== 'reactions'),
              ...(data.trial ? ['direct'] : []),
              'credit',
              'adjustment',
              'review',
              'reversal',
            ].map(id => (
              <option key={id} value={id}>
                {modelName(data, id)}
              </option>
            ))}
          </select>
          <Icon name="down" size={16} />
        </div>
        <button
          className="accent download"
          disabled={task.busy || !table?.entries.length}
          onClick={() => task.run(() => exportRows(data, filter, tenant))}
        >
          <Icon name="download" />
          {task.busy ? '正在导出' : staff ? '导出 CSV' : '导出'}
        </button>
      </div>
      <Warning>{error || task.error}</Warning>
      {account.active > 0 && (
        <p role="status" className="muted">
          {account.active} 通电话进行中，挂断后自动更新账单。
        </p>
      )}
      {loading && (
        <p className="empty" role="status">
          正在读取账单…
        </p>
      )}
      {table && (
        <>
          <Summary
            data={data}
            rows={staff ? table.serviceTotals : table.summary}
            directCount={table.summary.find(r => r.kind === 'direct')?.count ?? 0}
          />
          <div className="scroll bills">
            <table>
              <thead>
                <tr>
                  <th>
                    时间 <small>UTC</small>
                  </th>
                  <th>服务</th>
                  <th>用量</th>
                  {staff && <th>成本</th>}
                  <th>积分</th>
                  <th>状态</th>
                  <th aria-label="详情" />
                </tr>
              </thead>
              <tbody>
                {table.entries.map(row => {
                  const open = selected === row.id;
                  const toggle = () => expand(open ? null : row.id);
                  return (
                    <Fragment key={row.id}>
                      <tr className={'record' + (open ? ' selected' : '')} onClick={toggle}>
                        <td title={row.created}>{staff ? row.created : shortTime(row.created)}</td>
                        <td>{rowName(data, row)}</td>
                        <td>{usage(row)}</td>
                        {staff && <td>{row.detail.cost === undefined ? '—' : amount(row.detail.cost)}</td>}
                        <td className={'numeric' + (row.delta > 0 ? ' positive' : '')}>{signed(row.delta)}</td>
                        <td>
                          <span className={'tag' + (row.review && !row.decision ? ' pending' : '')}>
                            {status(row, data)}
                          </span>
                        </td>
                        <td>
                          <button
                            className="plain icon"
                            aria-expanded={open}
                            aria-label={(open ? '收起' : '查看') + '明细 ' + row.created}
                          >
                            <Icon name={open ? 'up' : 'down'} size={17} />
                          </button>
                        </td>
                      </tr>
                      {open && (
                        <tr className="more">
                          <td colSpan={staff ? 7 : 6}>
                            <Breakdown row={row} data={data} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            {!table.entries.length && <div className="empty">没有符合条件的流水</div>}
          </div>
          <Steps
            pages={pages}
            page={pages.length}
            setPages={items => {
              turn(items);
              expand(null);
            }}
            next={table.next}
            limit={limit}
            setLimit={size}
          />
        </>
      )}
      {picker && <Dates filter={filter} change={clear} close={() => show(false)} />}
    </section>
  );
}

export function Rates({account, data}) {
  if (account.tariff === apiTariff) return <PublicRates data={data} account={account} />;
  const keys = [...new Set(account.models.flatMap(rateKeys))];
  return (
    <section className="rates">
      <h3 className="sectionTitle">计费单价</h3>
      <p className="muted">
        {staff
          ? '单价按单位成本乘 ' + data.markup + ' 计算。修改后从下一通电话或下一次搜图开始生效。'
          : '单价在通话接通时确定，挂断后按本次实际用量统一计算。成功的图片检索单独计费。'}
      </p>
      {account.meter === 'delivered' && (
        <p className="muted">
          本次试用按接入点收发的音频、已送出的语音字符和模型返回的 token 数试算。缺少回执时先预留积分，核对后结算。
        </p>
      )}
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>用量项目</th>
              {staff && <th>单位成本（积分）</th>}
              <th>单价（积分）</th>
            </tr>
          </thead>
          <tbody>
            {keys.map(k => (
              <tr key={k}>
                <td>
                  {account.meter === 'delivered' && k === 'asrSeconds' ? 'Ultra 上行音频 / 秒' : data.prices[k]}
                </td>
                {staff && <td>{amount(account.rates[k])}</td>}
                <td>{amount(account.prices[k])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
