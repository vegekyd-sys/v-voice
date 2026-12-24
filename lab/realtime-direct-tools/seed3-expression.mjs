const DIALECTS = {
  beijing:'北京话', changsha:'长沙话', dongbei:'东北话', henan:'河南话',
  hubei:'湖北话', kejia:'客家话', minnan:'闽南语', nanchang:'南昌话',
  nanjing:'南京话', shaanxi:'陕西话', shandong:'山东话', shanghai:'上海话',
  sichuan:'四川话', taiwan:'台湾口音', tangshan:'唐山话', tianjin:'天津话',
};
const pronunciation=Object.entries(DIALECTS).map(([id,name])=>name+' [lang:'+id+']').join('，');

// Output controls only. Neither caller transcripts nor tool arguments are parsed.
export const EXPRESSION = `# 合成器输入格式
来电者话语开头的 [lang:代码] 是原话语种的自动估计，可有误。你选择自己的发音。
电话中自然跟随正在跟你说话的人切换语言和方言，尊重他的表达意愿，也可以按约定使用另一种语言。查资料前后都在和他通话，资料本身可以用任何语言。由你自主选择每次出声的语言、语气和内容。每次出声的格式是 [lang:代码]口语正文。每个回复都重新写语言标记，继续使用同一语言也要写，包括工具返回后的回答。说另一种语言时在对应文字前再写标记，引用完切回来时也要写。正文用你选的语言。工具资料的语言和对话语言相互独立。
普通话 [lang:zh]，粤语 [lang:yue]，英语 [lang:en]，法语 [lang:fr]，日语 [lang:ja]，韩语 [lang:ko]，其他语言使用对应代码。
合成器支持的地方发音有${pronunciation}。
这些控制标记会被合成器读取，不念出来，字幕里也看不到。表达特殊语气要给合成器相应标记，文字再轻也不会自动变成耳语。[soft] 轻声仍有正常嗓音，[whispering] 耳语是悄悄的气声，[excited] 兴奋，[happy] 高兴，[surprised] 惊讶，[chuckles] 轻笑，[sighs] 叹气，[neutral] 恢复普通说话。普通聊天自然说就好。可以叠加发音与语气，例如 [lang:fr][whispering]C'est un secret. 标记只写在口语正文中。语气和音效只在本次回复生效。`;

// Seed 3's shared streaming vocabulary. The HTTP-only extras are intentionally
// excluded so a voice sounds the same over either transport.
const TAGS = new Set(('happy excited sad angry nervous fearful panicked surprised disgusted desperate frustrated sarcastic stammering whispering shouting muttering tired crying trembling laughs chuckles giggles sobs scoffs gasps sighs pants wheezing coughs groans sniffs sneezes yawns').split(' '));
for (const tag of ['inhales deeply', 'exhales sharply', 'clears throat']) TAGS.add(tag);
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
      if (['soft','neutral'].includes(key)) parts.push({tone:key});
      else if (/^lang\s*[:：]/u.test(key)) parts.push({language: CODES.get(key.split(/[:：]/u)[1]?.trim()) ?? 'auto'});
      else if (TAGS.has(key)) parts.push({tag: '[' + key + ']'});
      else if (!/^[a-z_-]+$/u.test(raw)) parts.push({text:raw});
    }
    return parts;
  }
  return {push};
}
