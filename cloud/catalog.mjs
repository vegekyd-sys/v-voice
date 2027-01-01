import {apiTariff,apiRates,apiItems,apiKeys} from './api-prices.mjs';
// Custom rates use integer microcredits. Public prices keep the original
// currency and block size until the final rounding step.
export const unit=1_000_000;
export const markup=2;
export const models={
  ultra:'Ultra · Fireworks Nexus',
  seeduplex:'豆包 SeedDuplex',
  seedrealtime:'豆包 SeedRealtime',
  'gemini-4-live':'Gemini 4 Live',
  grok:'Grok Voice 3.0',
  images:'Brave 图片搜索',
  board:'实时讲解 · DeepSeek Flash',
  'deepseek-images':'讲解搜图 · DeepSeek',
  summary:'通话总结 · DeepSeek Flash',
  reactions:'动态表情判断',
};
export const isSearch=id=>id==='images'||id==='deepseek-images';
export const isWriter=id=>id==='board'||id==='summary';
export const isCall=id=>Object.hasOwn(models,id)&&!isSearch(id)&&!isWriter(id)&&id!=='reactions';
export const searchHold=(id,rates)=>isSearch(id)?Math.ceil(id==='images'?rates.images:rates.imageSearch)*markup:0;
export const realtime=Object.keys(models).filter(id=>id!=='ultra'&&isCall(id));
export const prices={
  asrSeconds:'Ultra 识别 / 秒',ttsChars:'合成 / 字',
  prompt:'Ultra 输入 / token',cached:'Ultra 缓存 / token',completion:'Ultra 输出 / token',
  ...Object.fromEntries(realtime.flatMap(id=>[
    [id+'In',models[id]+' 输入 / 秒'],[id+'Out',models[id]+' 输出 / 秒']])),
  images:'Brave 检索 / 次',imageSearch:'DeepSeek 检索 / 次',
  ...Object.fromEntries(apiKeys(['reactions','board']).map(k=>[k,apiItems[k].label+' / token'])),
  seedVoice:'SeedRealtime 语音 / 秒',seedVideo:'SeedRealtime 视频含语音 / 秒',
  duplexInput:'SeedDuplex 输入音频 / token',duplexOutput:'SeedDuplex 输出音频 / token',
  geminiVideo:'Gemini 4 Live 视频 / 秒',grokSession:'Grok 通话 / 秒',grokText:'Grok 文本事件 / 条',
};
export function rateKeys(id){
  if(id==='ultra')return ['asrSeconds','ttsChars','prompt','cached','completion'];
  if(id==='images')return ['images'];
  if(id==='reactions'||isWriter(id)||id==='deepseek-images')return apiKeys([id]);
  if(!realtime.includes(id)) throw Error('未知模型');
  return [id+'In',id+'Out',...(['seeduplex','seedrealtime'].includes(id)?['ttsChars']:[])];
}
export function priced(id,rates,tariff) {
  if(tariff!=null)return tariff===apiTariff&&Object.entries(apiRates([id])).every(([k,v])=>rates?.[k]===v);
  // These managed services require the public API tariff, including cache and peak rates.
  if(isWriter(id)||id==='deepseek-images')return false;
  return rateKeys(id).every(k=>Number.isSafeInteger(rates?.[k])&&rates[k]>=0&&rates[k]<=1e9);
}
export function quantities(kind,u){
  if(kind==='images')return {images:u.images};
  if(kind==='ultra')return {asrSeconds:u.audioBytes16k/32000,ttsChars:u.ttsChars,
    prompt:u.prompt-u.cached,cached:u.cached,completion:u.completion};
  return {[kind+'In']:u.inputTicks/48000,[kind+'Out']:u.outputBytes/48000,...(u.ttsChars?{ttsChars:u.ttsChars}:{})};
}
export function validateProfile(input){
  const {tenant,name,enabled,models:ids,rates,concurrency}=input;
  if(typeof tenant!=='string'||!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(tenant))throw Error('租户 ID 只能用字母、数字、下划线和短横线');
  if(typeof name!=='string'||!name.trim()||name.length>60||/[\x00-\x1f]/.test(name))throw Error('请输入租户名称');
  if(typeof enabled!=='boolean'||!Number.isInteger(concurrency)||concurrency<1||concurrency>100)throw Error('请检查租户状态和并发数');
  if(!Array.isArray(ids)||!ids.length||!ids.every(id=>typeof id==='string'&&Object.hasOwn(models,id))||
     !ids.some(isCall))throw Error('至少选择一个语音模型');
  if(input.tariff!=null){
    if(input.tariff!==apiTariff)throw Error('不支持的价目表版本');
    return {tenant,name:name.trim(),enabled,models:[...new Set(ids)],tariff:apiTariff,rates:apiRates(ids),concurrency};
  }
  if(ids.some(id=>isWriter(id)||id==='deepseek-images'))throw Error('讲解、总结和 DeepSeek 搜图需要使用公开 API 价目表');
  if(!rates||typeof rates!=='object'||Array.isArray(rates)||Object.keys(rates).some(k=>!Object.hasOwn(prices,k))||
     Object.values(rates).some(v=>!Number.isSafeInteger(v)||v<0||v>1e9)||ids.some(id=>!priced(id,rates)))throw Error('请填写已选服务的单位成本，免费项填 0');
  return {tenant,name:name.trim(),enabled,models:[...new Set(ids)],rates,concurrency};
}
