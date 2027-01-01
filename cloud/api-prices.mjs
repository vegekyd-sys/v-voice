// Immutable public pay-as-you-go reference, not an invoice or a subscription allocation.
// Prices are in 1/10,000 of the original currency per display block. The wallet uses
// 1,000,000 microcredits per credit. See docs/voice-cloud.md for sources and scope.
export const apiTariff = 'api-20261231';
export const usdCredits = 100;
export const cnyPerUsd = 66988; // 6.6988 CNY per USD, 2026-12-31 fixing, scaled by 10,000.
const item = (label, currency, price, block, per, source) =>
  Object.freeze({
    label,
    currency,
    price,
    block,
    per,
    source,
  });
export const sources = Object.freeze({
  fireworks: 'https://fireworks.ai/pricing',
  volc: 'https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh',
  gemini: 'https://ai.google.dev/gemini-api/docs/pricing#gemini-4-live',
  grok: 'https://docs.grok.com/developers/models/speech-to-speech',
  brave: 'https://api-dashboard.search.brave.com/documentation/pricing',
  reactions: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/',
  search: 'https://api-docs.deepseek.com/zh-cn/guides/search/',
});
const flashPrices = (prefix, name) =>
  Object.fromEntries(
    [
      ['Input', '普通输入 · 空闲', 10000],
      ['Cached', '缓存输入 · 空闲', 200],
      ['Output', '输出 · 空闲', 40000],
      ['PeakInput', '普通输入 · 高峰', 20000],
      ['PeakCached', '缓存输入 · 高峰', 400],
      ['PeakOutput', '输出 · 高峰', 80000],
    ].map(([key, label, price]) => [
      prefix + key,
      item(name + ' · ' + label, 'CNY', price, 1000000, '百万 token', 'reactions'),
    ])
  );
export const apiItems = Object.freeze({
  asrSeconds: item('Ultra · 豆包流式识别 2.0 / 2.5', 'CNY', 10000, 3600, '小时', 'volc'),
  ttsChars: item('豆包语音合成 2.0', 'CNY', 30000, 10000, '万字符', 'volc'),
  prompt: item('Ultra · 非缓存输入', 'USD', 3750, 1000000, '百万 token', 'fireworks'),
  cached: item('Ultra · 缓存输入', 'USD', 75, 1000000, '百万 token', 'fireworks'),
  completion: item('Ultra · 输出', 'USD', 15000, 1000000, '百万 token', 'fireworks'),
  seedVoice: item('豆包 SeedRealtime · 语音', 'CNY', 2000, 60, '分钟', 'volc'),
  seedVideo: item('豆包 SeedRealtime · 视频含语音', 'CNY', 4000, 60, '分钟', 'volc'),
  duplexInput: item('豆包 SeedDuplex · 输入音频', 'CNY', 800000, 1000000, '百万 token', 'volc'),
  duplexOutput: item('豆包 SeedDuplex · 输出音频', 'CNY', 3000000, 1000000, '百万 token', 'volc'),
  'gemini-4-liveIn': item('Gemini 4 Live · 输入音频', 'USD', 50, 60, '分钟', 'gemini'),
  'gemini-4-liveOut': item('Gemini 4 Live · 输出音频', 'USD', 180, 60, '分钟', 'gemini'),
  geminiVideo: item('Gemini 4 Live · 视频', 'USD', 20, 60, '分钟', 'gemini'),
  grokSession: item('Grok Voice 3.0 · 通话', 'USD', 800, 60, '分钟', 'grok'),
  grokText: item('Grok Voice 3.0 · 文本事件', 'USD', 40, 1, '条', 'grok'),
  images: item('Brave · 图片检索', 'USD', 50000, 1000, '千次', 'brave'),
  imageSearch: item('DeepSeek · 图片检索', 'CNY', 50000, 1000, '千次', 'search'),
  ...flashPrices('reaction', '表情'),
  ...flashPrices('flash', '讲解与总结'),
});
const groups = {
  ultra: ['asrSeconds', 'ttsChars', 'prompt', 'cached', 'completion'],
  seedrealtime: ['seedVoice', 'seedVideo', 'ttsChars'],
  seeduplex: ['duplexInput', 'duplexOutput', 'ttsChars'],
  'gemini-4-live': ['gemini-4-liveIn', 'gemini-4-liveOut', 'geminiVideo'],
  grok: ['grokSession', 'grokText'],
  images: ['images'],
  'deepseek-images': ['imageSearch'],
  board: Object.keys(apiItems).filter(key => key.startsWith('flash')),
  summary: Object.keys(apiItems).filter(key => key.startsWith('flash')),
  reactions: Object.keys(apiItems).filter(key => key.startsWith('reaction')),
};
export const apiKeys = ids => [
  ...new Set(
    ids.flatMap(id => {
      if (!Object.hasOwn(groups, id)) throw Error('未收录的 API 模型');
      return groups[id];
    })
  ),
];

// This ratio is also used for display. Never round a token or a second before summing.
function ratio({price, block, currency}) {
  return [
    BigInt(price) * BigInt(usdCredits) * 1_000_000n,
    BigInt(block) * BigInt(currency === 'CNY' ? cnyPerUsd : 10000),
  ];
}
export function apiRates(ids) {
  return Object.fromEntries(
    apiKeys(ids).map(key => {
      const [n, d] = ratio(apiItems[key]);
      return [key, Number(n) / Number(d)];
    })
  );
}

export function apiCost(qty) {
  let total = 0n,
    denominator = 1n;
  // Audio times use 48,000 ticks/s. 6.25 and 25 tokens/s, as well as
  // milliseconds, are integral on this scale. Use exact whole token counts.
  const scale = 192000n;
  for (const [k, value] of Object.entries(qty)) {
    if (!Object.hasOwn(apiItems, k) || !Number.isFinite(value) || value < 0) throw Error('无效的 API 用量');
    if (!value) continue;
    const [n, d] = ratio(apiItems[k]);
    if (!Number.isSafeInteger(value) && !Number.isSafeInteger(Math.round(value * Number(scale))))
      throw Error('API 用量超出范围');
    const units = Number.isSafeInteger(value)
      ? BigInt(value) * scale
      : BigInt(Math.round(value * Number(scale)));
    total = total * d + units * n * denominator;
    denominator *= d;
  }
  denominator *= scale;
  const cost = Number((total + denominator - 1n) / denominator);
  if (!Number.isSafeInteger(cost)) throw Error('API 金额超出范围');
  return cost;
}

// For the v1 edge, only count what actually crossed the connection. Keep raw PCM
// counts for the receipt, but do not bill both directions on session-priced models.
export function apiQuantities(model, usage) {
  const seconds = (usage.connectedMs ?? 0) / 1000;
  const frames = (usage.frames ?? 0) - (usage.heldFrames ?? 0);
  const typed = usage.ttsChars ? {ttsChars: usage.ttsChars} : {};
  const input = usage.inputTicks / 48000,
    output = usage.outputBytes / 48000;
  switch (model) {
    case 'ultra':
      return {
        asrSeconds: usage.audioBytes16k / 32000,
        ttsChars: usage.ttsChars,
        prompt: usage.prompt - usage.cached,
        cached: usage.cached,
        completion: usage.completion,
      };
    case 'seedrealtime': {
      // The video price includes speech. One sparse frame covers up to two seconds.
      const elapsed = usage.connectedMs ?? 0,
        video = Math.min(elapsed, frames * 2000);
      return {seedVoice: (elapsed - video) / 1000, seedVideo: video / 1000, ...typed};
    }
    case 'seeduplex':
      return {duplexInput: input * 6.25, duplexOutput: output * 25, ...typed};
    case 'gemini-4-live':
      return {'gemini-4-liveIn': input, 'gemini-4-liveOut': output, geminiVideo: Math.min(seconds, frames)};
    case 'grok':
      return {grokSession: seconds, grokText: usage.grokText ?? 0};
    case 'board':
    case 'summary':
      return usage.flashUnits ?? {};
    case 'deepseek-images':
      return {imageSearch: usage.images};
    case 'images':
      return {images: usage.images};
    default:
      throw Error('未收录的 API 模型');
  }
}

// Mirror the existing WebSocket client's creation of text items. Tool outputs
// and audio items are exempt. Do not save any text or tool identifiers.
export function grokTextMeter(usage) {
  const background = new Set();
  return ({op, args = []}) => {
    const [id, result, options] = args;
    if (op === 'beginBackgroundTool' || op === 'adoptBackgroundTool') background.add(id);
    let count = 0;
    if (['sendUserMessage', 'triggerGreeting', 'speakProgress'].includes(op)) count = 1;
    if (
      op === 'completeBackgroundTool' &&
      background.delete(id) &&
      !result?.cancelled &&
      (result?.result || result?.error)
    )
      count = options?.displayedFullResult ? 2 : 1;
    if (count) usage.grokText = (usage.grokText ?? 0) + count;
  };
}
