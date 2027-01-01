import {useState} from 'react';
import {amount, modelName, number, staff} from './ui.jsx';
import {apiCost, apiItems, apiKeys, cnyPerUsd, sources, usdCredits} from '../api-prices.mjs';

const fx = cnyPerUsd / 10000;
const currency = (value, code) => (code === 'USD' ? '$' : '¥') + number(value);
const flashSample = (input, cached, output) => [
  ['flashInput', '普通输入 · 空闲', input],
  ['flashCached', '缓存输入 · 空闲', cached],
  ['flashOutput', '输出 · 空闲', output],
  ['flashPeakInput', '普通输入 · 高峰', 0],
  ['flashPeakCached', '缓存输入 · 高峰', 0],
  ['flashPeakOutput', '输出 · 高峰', 0],
];
const samples = {
  ultra: [
    ['asrSeconds', '上行音频（秒）', 60],
    ['ttsChars', '合成字符', 120],
    ['prompt', '非缓存输入 token', 10000],
    ['cached', '缓存输入 token', 20000],
    ['completion', '输出 token', 300],
  ],
  seedrealtime: [
    ['seedVoice', '纯语音（秒）', 60],
    ['seedVideo', '视频含语音（秒）', 0],
    ['ttsChars', '额外合成字符', 0],
  ],
  seeduplex: [
    ['audioIn', '输入音频（秒）', 60],
    ['audioOut', '输出音频（秒）', 30],
    ['ttsChars', '额外合成字符', 0],
  ],
  'gemini-4-live': [
    ['gemini-4-liveIn', '输入音频（秒）', 60],
    ['gemini-4-liveOut', '输出音频（秒）', 30],
    ['geminiVideo', '视频（秒）', 0],
  ],
  grok: [
    ['grokSession', '通话（秒）', 60],
    ['grokText', '文本事件（条）', 1],
  ],
  images: [['images', '成功检索（次）', 1]],
  'deepseek-images': [['imageSearch', '成功检索（次）', 1]],
  board: flashSample(1200, 512, 200),
  summary: flashSample(3000, 512, 500),
  reactions: [
    ['reactionInput', '普通输入 · 空闲', 318],
    ['reactionCached', '缓存输入 · 空闲', 1664],
    ['reactionOutput', '输出 · 空闲', 7],
    ['reactionPeakInput', '普通输入 · 高峰', 0],
    ['reactionPeakCached', '缓存输入 · 高峰', 0],
    ['reactionPeakOutput', '输出 · 高峰', 0],
  ],
};
const descriptions = {
  ultra:
    '识别、语音合成和推理分别计算。推理按 Fireworks DeepSeek V4.1 Flash 1214 Ultra-fast 公开价，不分摊 Nexus 月费。缓存输入只算一次。',
  seedrealtime: '语音与视频分别计时。视频单价已含语音，每张画面最多折算 2 秒视频，合计不超过接通时长。',
  seeduplex: '按输入每秒约 6.25 个、输出每秒约 25 个音频 token 折算。未计入未返回的文本和上下文，未推算缓存折扣。',
  'gemini-4-live':
    '按官方每分钟音视频参考价估算。当前接口未提供多轮上下文、转写、思考和其他文本 token 的完整回执。',
  grok: '按接通时长及发送的文本事件计算。开场问候可能产生一条文本事件，音频与工具结果不算文本事件。',
  images: '按成功的搜索请求计费，一次可返回多张图片。',
  'deepseek-images': '按成功且有结果的请求计费，一次可返回多张图片。空结果、缓存命中、图片下载和请求失败不计费。',
  board: '讲解脚本、白板和看图按每次请求的实际 token 分别计费。',
  summary: '挂断后生成总结，按实际输入、缓存和输出（含推理）单独计费。',
  reactions:
    '由 V Voice Cloud 调用 DeepSeek Flash。按每次判断的实际 token 回执并入通话，高峰为北京时间周一至周五 9–12 时及 14–18 时，法定节假日除外。静态头像不产生表情费用。',
};
const defaults = model => Object.fromEntries(samples[model].map(([id, , value]) => [id, String(value)]));
function Estimate({ids, data}) {
  const [choice, select] = useState(ids[0]);
  const model = ids.includes(choice) ? choice : ids[0];
  const [edits, edit] = useState({});
  const inputs = edits[model] ?? defaults(model);
  const valid = samples[model].every(([k, label]) =>
    (label.includes('秒') ? /^\d{1,7}(?:\.\d{1,3})?$/ : /^\d{1,8}$/).test(inputs[k])
  );
  let cost;
  if (valid) {
    const q = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, Number(v)]));
    cost = apiCost(
      model === 'seeduplex'
        ? {duplexInput: q.audioIn * 6.25, duplexOutput: q.audioOut * 25, ttsChars: q.ttsChars}
        : q
    );
  }
  const money = n => currency((n * fx) / (1e6 * usdCredits), 'CNY');
  return (
    <section className="quote">
      <div className="line">
        <h3>费用试算</h3>
        <select aria-label="试算服务" value={model} onChange={e => select(e.target.value)}>
          {ids.map(id => (
            <option key={id} value={id}>
              {modelName(data, id)}
            </option>
          ))}
        </select>
      </div>
      <div className="quoteInputs">
        {samples[model].map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              inputMode={label.includes('秒') ? 'decimal' : 'numeric'}
              maxLength={11}
              value={inputs[key]}
              onChange={e => edit({...edits, [model]: {...inputs, [key]: e.target.value}})}
            />
          </label>
        ))}
      </div>
      {valid ? (
        <div className="quoteTotals" aria-live="polite">
          <div>
            API 原价折合<strong>{money(cost)}</strong>
          </div>
          <div>
            售价 × {data.markup}
            <strong>{money(cost * data.markup)}</strong>
          </div>
          <div>
            预计扣除<strong>{amount(cost * data.markup)} 积分</strong>
          </div>
        </div>
      ) : (
        <p role="alert">请输入非负数字。时长最多保留三位小数，其他项目填整数。</p>
      )}
      <p className="muted">{descriptions[model]} 试算不影响账户余额。</p>
    </section>
  );
}

export function PublicRates({data, account}) {
  const ids = account.models;
  const keys = apiKeys(ids);
  return (
    <section className="rates">
      {staff && <Estimate ids={ids} data={data} />}
      <h3 className="sectionTitle">计费单价</h3>
      <p className="muted">
        2026 年 12 月 31 日价表 · 1 美元 = {usdCredits} 积分，1 美元折合 {fx} 元人民币。
        {staff
          ? '按公开 API 原价计算每笔用量，合计向上取整至百万分之一积分后乘 2。表中单价显示至多六位小数。'
          : '按实际用量折算，每笔服务开始时锁定单价。'}
      </p>
      <div className="scroll">
        <table className="published">
          <thead>
            <tr>
              <th>计费项目</th>
              <th>单位</th>
              {staff && (
                <>
                  <th>API 原价</th>
                  <th>售价</th>
                </>
              )}
              <th>扣除积分</th>
            </tr>
          </thead>
          <tbody>
            {keys.map(key => {
              const {currency: code, label, block, per, price, source} = apiItems[key];
              return (
                <tr key={key}>
                  <td>
                    {staff ? (
                      <a href={sources[source]} target="_blank" rel="noreferrer">
                        {label}
                      </a>
                    ) : (
                      label
                    )}
                  </td>
                  <td>{per}</td>
                  {staff && (
                    <>
                      <td>{currency(price / 10000, code)}</td>
                      <td>{currency((price * data.markup) / 10000, code)}</td>
                    </>
                  )}
                  <td>{amount(account.prices[key] * block)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="priceNotes">
        {ids.includes('seedrealtime') && <p>{descriptions.seedrealtime}</p>}
        {ids.includes('seeduplex') && <p>SeedDuplex · {descriptions.seeduplex}</p>}
        {ids.includes('gemini-4-live') && <p>Gemini 4 Live · {descriptions['gemini-4-live']}</p>}
        {ids.includes('grok') && <p>Grok · {descriptions.grok}</p>}
        {ids.includes('deepseek-images') && <p>DeepSeek 搜图 · {descriptions['deepseek-images']}</p>}
        {ids.includes('board') && <p>{descriptions.board}</p>}
        {ids.includes('summary') && <p>{descriptions.summary}</p>}
        {(ids.includes('board') || ids.includes('summary')) && (
          <p>讲解与总结使用 DeepSeek Flash。按北京时间周一至周五 9–12 时及 14–18 时的高峰价计费，法定节假日及其余时间按空闲价计费。</p>
        )}
        {ids.includes('reactions') && <p>动态表情 · {descriptions.reactions}</p>}
        {account.meter === 'delivered' && (
          <p>
            按本站接入点可见的用量试算。Ultra
            使用上行音频时长、送出的合成字符及推理用量回执。缺失的推理回执进入核对。
          </p>
        )}
      </div>
    </section>
  );
}
