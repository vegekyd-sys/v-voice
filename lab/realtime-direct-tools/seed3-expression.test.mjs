import test from 'node:test';
import assert from 'node:assert/strict';
import {createExpressionReader, dialectSettings, EXPRESSION} from './seed3-expression.mjs';

test('each advertised regional pronunciation reaches the matching Seed 3 setting, without leaking its tag',()=>{
  for (const [tag,place] of Object.entries({
    beijing:'北京话',changsha:'长沙话',dongbei:'东北话',henan:'河南话',hubei:'湖北话',
    kejia:'客家话',minnan:'闽南语',nanchang:'南昌话',nanjing:'南京话',shaanxi:'陕西话',
    shandong:'山东话',shanghai:'上海话',sichuan:'四川话',taiwan:'台湾口音',tangshan:'唐山话',
    tianjin:'天津话',yue:'粤语'
  })) {
    const token='[lang:'+tag+']';
    assert.ok(EXPRESSION.includes(place+' '+token));
    const reader=createExpressionReader();
    assert.deepEqual(reader.push(token.slice(0,-2)),[]);
    const [code,speech,next]=reader.push(token.slice(-2)+'早呀。[lang:fr]',true);
    assert.deepEqual(dialectSettings(code.language),
      {voice_settings:{dialect_boost:true,instructions:['用'+place+'自然地说话']}});
    assert.deepEqual(speech,{text:'早呀。'});
    assert.deepEqual(next,{language:'fr'});
    assert.deepEqual(dialectSettings(next.language),{});
  }
  assert.deepEqual(dialectSettings('zh-CN-x-__proto__'),{});
});
