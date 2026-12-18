// The model owns expression and language. Only the speech adapter sees these
// controls. They cannot add instructions, change voice IDs or reach a tool.
export const EXPRESSION = `# 声音
你可以用声音表情，像当面聊天一样自然。按语境自由选择，在需要的位置直接写 [chuckles] 轻笑、[laughs] 笑、[sighs] 叹气、[gasps] 倒吸气，或在一句前写 [happy] [excited] [surprised] [whispering] [sad] [nervous] [tired] 等。平常说话不用加标签。
用对方正在用或指定的语言、方言自然对答。普通话和英语直接说。说其他语言或方言时，在这段话前写发音代码，例如日语 [lang:ja]、韩语 [lang:ko]、法语 [lang:fr]、西班牙语 [lang:es]、上海话 [lang:shanghai]、粤语 [lang:yue]、四川话 [lang:sichuan]、闽南语 [lang:minnan]、陕西话 [lang:shaanxi]。代码只作用到本次回答结尾，切换时重新标注，恢复普通话或英语用 [lang:zh] 或 [lang:en]。标签只写在口语正文里，标签本身不发音。`;

// Seed 3's shared streaming vocabulary. The HTTP-only extras are intentionally
// excluded so a voice sounds the same over either transport.
const TAGS = new Set(('happy excited sad angry nervous fearful panicked surprised disgusted desperate frustrated sarcastic stammering whispering shouting muttering tired crying trembling laughs chuckles giggles sobs scoffs gasps sighs pants wheezing coughs groans sniffs sneezes yawns').split(' '));
for (const tag of ['inhales deeply', 'exhales sharply', 'clears throat']) TAGS.add(tag);
const DIALECTS = {
  beijing:'北京话', changsha:'长沙话', dongbei:'东北话', henan:'河南话',
  hubei:'湖北话', kejia:'客家话', minnan:'闽南语', nanchang:'南昌话',
  nanjing:'南京话', shaanxi:'陕西话', shandong:'山东话', shanghai:'上海话',
  sichuan:'四川话', taiwan:'台湾口音', tangshan:'唐山话', tianjin:'天津话',
};
const CODES = new Map();
for (const code of 'auto af mn am mr ar ms as mt ast my az ne be nl bg no bn nso bs ny ca oc ceb ory ckb pa cs pl cy ps da pt de pt-BR el ro en ru en-GB sd es sk es-MX sl et sn fa sq fi sr fil sv fr sw fuv ta gl te gu tg ha th he tr hi uk hr umb hu ur hy uz id vi ig wo is xh it yo ja yue jv zh ka kam kea kk km kn ko ky lb lg ln lo lt luo lv mi mk zu ml'.split(' ')) CODES.set(code.toLowerCase(), code);
for (const dialect of Object.keys(DIALECTS)) {
  CODES.set(dialect, 'zh-CN-x-' + dialect);
  CODES.set('zh-cn-x-' + dialect, 'zh-CN-x-' + dialect);
}

// Seed 3 reads the accent from instructions[0]. Only an explicit language
// control can select it, and no user-supplied instruction goes on the wire.
export function dialectSettings(language) {
  const key = language.startsWith('zh-CN-x-') ? language.slice(8) : '';
  const accent = language === 'yue' ? '粤语' : Object.hasOwn(DIALECTS,key) ? DIALECTS[key] : '';
  return accent ? {voice_settings:{dialect_boost:true, instructions:['用' + accent + '自然地说话']}} : {};
}

const PRONUNCIATIONS = new Map([
  ['粤语','yue'], ['吴语（含上海话）','shanghai'], ['闽南语','minnan'],
  ['西南官话（含四川话）','sichuan'],
]);

export function matchesDialect(language, code) {
  return Boolean(code && PRONUNCIATIONS.get(language) === code);
}

export function pronunciation(language) {
  if (!language) return;
  const code = PRONUNCIATIONS.get(language) ?? language.toLowerCase();
  return CODES.get(code) ?? CODES.get(code.split('-')[0]);
}

// A hint to the writer, never an implicit instruction to the synthesizer:
// someone speaking Japanese can still ask for a reply in another language.
export function languageHint(language, expressive) {
  const hint = '来电语种（估计）：' + language;
  if (!expressive) return hint;
  // The same acoustic label occurs in both Henan and Shaanxi.
  if (language === '中原官话') return hint + '。可能是河南话 [lang:henan]、陕西话 [lang:shaanxi] 等。';
  // ASR normalizes dialects to written Mandarin during correction. Give
  // Ultra the original acoustic label alongside the transcript. The model
  // still chooses the language, including an explicit change mid-turn.
  const dialect = PRONUNCIATIONS.get(language);
  if (dialect) return hint + ' [lang:' + dialect + ']。下句是语音转写，方言可能已经写成普通话。同语对答请在口语开头保留原声发音代码。换语言时按实际发音标注。';
  const code = pronunciation(language);
  return code ? hint + '。如用该发音，口语开头标 [lang:' + code + ']。' : hint;
}

// Consume an entire bracketed control before releasing any of it. Input comes
// from the model text channel after the thought filter. Preserve link labels
// and drop their targets even when a URL and its punctuation span many deltas.
export function createExpressionReader() {
  let pending = '', depth = 0;
  function push(delta, final = false) {
    const parts = [];
    pending += delta;
    while (pending) {
      if (depth) {
        let at = 0;
        while (at < pending.length && depth) {
          const char = pending[at++];
          if (char === '(') depth++;
          if (char === ')') depth--;
        }
        pending = pending.slice(at);
        continue;
      }
      const start = pending.indexOf('[');
      if (start < 0) { parts.push({text: pending}); pending = ''; break; }
      if (start) { parts.push({text: pending.slice(0, start)}); pending = pending.slice(start); }
      const end = pending.indexOf(']');
      if (end < 0 && pending.length <= 128 && !pending.includes('\n')) break;
      if (end < 0 || end > 128) { pending = pending.slice(1); continue; }
      const raw = pending.slice(1, end).trim();
      if (!final && end + 1 === pending.length) break;
      pending = pending.slice(end + 1);
      if (pending[0] === '(') {
        pending = pending.slice(1);
        depth = 1;
        parts.push({text:raw});
        continue;
      }
      const key = raw.toLowerCase();
      if (/^lang\s*[:：]/u.test(key)) parts.push({language: CODES.get(key.split(/[:：]/u)[1]?.trim()) ?? 'auto'});
      else if (TAGS.has(key)) parts.push({tag: '[' + key + ']'});
      else if (!/^[a-z_-]+$/u.test(raw)) parts.push({text:raw});
    }
    return parts;
  }
  return {push};
}
