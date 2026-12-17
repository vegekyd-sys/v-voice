// The model owns expression and language. Only the speech adapter sees these
// controls. They cannot add instructions, change voice IDs or reach a tool.
export const EXPRESSION = `# 声音
你可以用声音表情，像当面聊天一样自然。按语境自由选择，在需要的位置直接写 [chuckles] 轻笑、[laughs] 笑、[sighs] 叹气、[gasps] 倒吸气，或在一句前写 [happy] [excited] [surprised] [whispering] [sad] [nervous] [tired] 等。平常说话不用加标签。
用对方正在用或指定的语言、方言自然对答。普通话和英语直接说。说方言时在这段话前标注对应的发音，上海话 [lang:shanghai]、粤语 [lang:yue]、四川话 [lang:sichuan]、闽南语 [lang:minnan]、陕西话 [lang:shaanxi]。其他语言可标注 [lang:ja]、[lang:ko]、[lang:fr] 等语言代码。标注只作用到本次回答结尾，换语言时可以重新标注，恢复普通话用 [lang:zh]。标签只写在口语正文里，标签本身不发音。`;

// Seed 3's shared streaming vocabulary. The HTTP-only extras are intentionally
// excluded so a voice sounds the same over either transport.
const TAGS = new Set(('happy excited sad angry nervous fearful panicked surprised disgusted desperate frustrated sarcastic stammering whispering shouting muttering tired crying trembling laughs chuckles giggles sobs scoffs gasps sighs pants wheezing coughs groans sniffs sneezes yawns').split(' '));
for (const tag of ['inhales deeply', 'exhales sharply', 'clears throat']) TAGS.add(tag);
const DIALECTS = 'beijing changsha dongbei henan hubei kejia minnan nanchang nanjing shaanxi shandong shanghai sichuan taiwan tangshan tianjin'.split(' ');
const CODES = new Map();
for (const code of 'auto af mn am mr ar ms as mt ast my az ne be nl bg no bn nso bs ny ca oc ceb ory ckb pa cs pl cy ps da pt de pt-BR el ro en ru en-GB sd es sk es-MX sl et sn fa sq fi sr fil sv fr sw fuv ta gl te gu tg ha th he tr hi uk hr umb hu ur hy uz id vi ig wo is xh it yo ja yue jv zh ka kam kea kk km kn ko ky lb lg ln lo lt luo lv mi mk zu ml'.split(' ')) CODES.set(code.toLowerCase(), code);
for (const dialect of DIALECTS) {
  CODES.set(dialect, 'zh-CN-x-' + dialect);
  CODES.set('zh-cn-x-' + dialect, 'zh-CN-x-' + dialect);
}

// Consume an entire bracketed control before releasing any of it. Input comes
// from the model text channel, *after* thought and board hints were taken out.
export function createExpressionReader() {
  let pending = '';
  function push(delta) {
    const parts = [];
    pending += delta;
    while (pending) {
      const start = pending.indexOf('[');
      if (start < 0) { parts.push({text: pending}); pending = ''; break; }
      if (start) { parts.push({text: pending.slice(0, start)}); pending = pending.slice(start); }
      const end = pending.indexOf(']');
      if (end < 0 && pending.length <= 48 && !pending.includes('\n')) break;
      if (end < 0 || end > 48) { parts.push({text: '['}); pending = pending.slice(1); continue; }
      const raw = pending.slice(1, end).trim();
      pending = pending.slice(end + 1);
      const key = raw.toLowerCase();
      if (key.startsWith('lang:')) parts.push({language: CODES.get(key.slice(5).trim()) ?? 'auto'});
      else if (TAGS.has(key)) parts.push({tag: '[' + key + ']'});
      else if (!/^[a-z_ -]+$/u.test(raw)) parts.push({text: '[' + raw + ']'});
    }
    return parts;
  }
  return {push};
}
