import {createHash} from 'node:crypto';
import {priced,markup} from './catalog.mjs';

export async function readJson(req,max=4096) {
  let size=0;
  const chunks=[];
  for await(const chunk of req){
    if((size+=chunk.length)>max)throw Error('请求过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

export function json(res,status,data){
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'private, no-store',
    'x-content-type-options':'nosniff'}).end(JSON.stringify(data));
}

export function identify(ledger,req){
  if(req.headers.origin)return null;
  const key=/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization??'')?.[1];
  return key?ledger.byHash(createHash('sha256').update(key).digest('hex')):null;
}

export function offered(providers){
  return [...(providers.chat&&providers.speak&&providers.createAsr?['ultra']:[]),
    ...Object.keys(providers.native??{}),...(providers.search?['images']:[]),...(providers.reactions?['reactions']:[])];
}
export const permitted=(account,providers)=>account.enabled
  ? account.models.filter(id=>offered(providers).includes(id)&&priced(id,account.rates,account.tariff)) : [];

// A single, fixed upstream. No forwarded request headers, callbacks or redirects.
export function imageSearch(key,fetchImpl=fetch){
  if(!key)return null;
  return async (words,signal)=>{
    const url=new URL('https://api.search.brave.com/res/v1/images/search');
    url.search=new URLSearchParams({q:words,count:'10',safesearch:'strict'});
    const response=await fetchImpl(url,{redirect:'error',signal,headers:{'x-subscription-token':key,accept:'application/json'}});
    if(!response.ok){
      await response.body?.cancel();
      throw Object.assign(Error('搜图不可用'),{status:response.status===429?429:502});
    }
    const {results}=await response.json();
    if(!Array.isArray(results))throw Error('搜图结果无效');
    return {
      perSecond:Math.min(50,parseInt(response.headers.get('x-ratelimit-limit'),10)||1),
      results:results.slice(0,10).map(({title,source,url,confidence,properties,thumbnail})=>({
        title,source,url,confidence,properties:{url:properties?.url},
        thumbnail:{src:thumbnail?.src,width:thumbnail?.width,height:thumbnail?.height},
      })),
    };
  };
}

export function siteApi(ledger,providers){
  const waiting=new Map();
  return async (req,res)=>{
    let job,tenant;
    try{
      const account=identify(ledger,req);
      if(!account)return json(res,401,{error:'站点未授权'});
      const models=permitted(account,providers);
      if(req.method==='GET'&&req.url==='/v1/catalog'){
        return json(res,200,{models,enabled:account.enabled,funded:ledger.available(account.tenant)>0,
          revision:account.revision,trial:ledger.trial,...(models.includes('ultra')?{ultraModel:providers.ultraModel}:{}),
          ...(providers.upstreamFunded===false?{funded:false}:{})});
      }
      if(req.method!=='POST'||req.url!=='/v1/images')return json(res,404,{});
      if(!models.includes('images'))return json(res,403,{});
      let input;
      try{input=await readJson(req);}catch{return json(res,400,{});}
      const query=input?.query;
      if(typeof query!=='string'||!query.trim()||query.length>100)return json(res,400,{});
      // The credential may have been revoked while the body was streaming.
      const current=identify(ledger,req);
      if(!current||!permitted(current,providers).includes('images'))return json(res,403,{});
      tenant=current.tenant;
      if((waiting.get(tenant)??0)>=8)return json(res,429,{});
      const price=current.rates.images*markup;
      if(ledger.available(tenant)<Math.max(1,price))return json(res,402,{});
      job=await ledger.open(tenant,current.rates,'images',current.revision,'brave-images',undefined,current.tariff);
      waiting.set(tenant,(waiting.get(tenant)??0)+1);
      const abort=new AbortController();
      res.once('close',()=>abort.abort());
      const result=await providers.search(query,AbortSignal.any([AbortSignal.timeout(8000),abort.signal]));
      job.usage.images=1;
      await job.settle();
      json(res,200,result);
    } catch(error){
      try{await job?.settle('failed');}catch{}
      json(res,error.status===429?429:502,{error:'图片检索暂不可用'});
    } finally{
      if(job)waiting.set(tenant,waiting.get(tenant)-1);
    }
  };
}
