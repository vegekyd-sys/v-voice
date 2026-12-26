// Prices are integer microcredits per listed unit. The operator sets the cost,
// the service applies the same multiplier once at final settlement.
export const unit=1_000_000;
export const markup=2;
export const models={
  ultra:'Ultra · Fireworks Nexus',
  seeduplex:'豆包 SeedDuplex',
  seedrealtime:'豆包 SeedRealtime',
  'gemini-4-live':'Gemini 4 Live',
  grok:'Grok Voice 3.0',
  images:'讲解图片搜索',
};
export const realtime=Object.keys(models).filter(id=>!['ultra','images'].includes(id));
export const prices={
  asrSeconds:'Ultra 识别 / 秒',ttsChars:'合成 / 字',
  prompt:'Ultra 输入 / token',cached:'Ultra 缓存 / token',completion:'Ultra 输出 / token',
  ...Object.fromEntries(realtime.flatMap(id=>[
    [id+'In',models[id]+' 输入 / 秒'],[id+'Out',models[id]+' 输出 / 秒']])),
  images:'图片检索 / 次',
};
export function rateKeys(id){
  if(id==='ultra')return ['asrSeconds','ttsChars','prompt','cached','completion'];
  if(id==='images')return ['images'];
  if(!realtime.includes(id)) throw Error('未知模型');
  return [id+'In',id+'Out',...(['seeduplex','seedrealtime'].includes(id)?['ttsChars']:[])];
}
export function priced(id,rates) {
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
     !ids.some(id=>id!=='images'))throw Error('至少选择一个语音模型');
  if(!rates||typeof rates!=='object'||Array.isArray(rates)||Object.keys(rates).some(k=>!Object.hasOwn(prices,k))||
     Object.values(rates).some(v=>!Number.isSafeInteger(v)||v<0||v>1e9)||ids.some(id=>!priced(id,rates)))throw Error('请填写已选服务的单位成本，免费项填 0');
  return {tenant,name:name.trim(),enabled,models:[...new Set(ids)],rates,concurrency};
}
