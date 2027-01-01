import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {priced,isWriter,isSearch,searchHold} from './catalog.mjs';
import {flashUnits} from './flash.mjs';
import {writerRequest} from './board.mjs';
import {json} from './response.mjs';
export {json};

export async function readJson(req,max=4096) {
  let size=0;
  const chunks=[];
  for await(const chunk of req){
    if((size+=chunk.length)>max)throw Error('请求过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

export function identify(ledger,req){
  if(req.headers.origin)return null;
  const key=/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization??'')?.[1];
  return key?ledger.byHash(createHash('sha256').update(key).digest('hex')):null;
}

export function offered(providers){
  return [...(providers.chat&&providers.speak&&providers.createAsr?['ultra']:[]),
    ...Object.keys(providers.native??{}),...(providers.search?['images']:[]),
    ...['board','deepseek-images','summary'].filter(id=>typeof providers[id]==='function'),...(providers.reactions?['reactions']:[])];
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

export function siteApi(ledger,providers,meter){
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
      const kind=/^\/v1\/([a-z-]+)$/.exec(req.url)?.[1];
      if(req.method!=='POST'||(!isSearch(kind)&&!isWriter(kind)))return json(res,404,{});
      if(!models.includes(kind))return json(res,403,{});
      let input;
      try{
        if(isWriter(kind))input=writerRequest(kind,await readJson(req,kind==='summary'?1024*1024:12*1024*1024));
        else {
          const {query}=await readJson(req);
          if(typeof query!=='string'||!query.trim()||query.length>100)throw Error('Invalid query');
          input=query.trim();
        }
      }catch{return json(res,400,{});}
      // The credential may have been revoked while the body was streaming.
      await ledger.refresh?.();
      const current=identify(ledger,req);
      if(!current||current.tenant!==account.tenant||!permitted(current,providers).includes(kind))return json(res,403,{});
      tenant=current.tenant;
      if((waiting.get(tenant)??0)>=8)return json(res,429,{});
      if(ledger.available(tenant)<Math.max(1,searchHold(kind,current.rates)))return json(res,402,{});
      if(res.destroyed)return;
      const route=isWriter(kind)?'deepseek-flash':kind==='images'?'brave-images':'deepseek/text_to_image';
      waiting.set(tenant,(waiting.get(tenant)??0)+1);
      const abort=new AbortController();
      res.once('close',()=>abort.abort());
      const signal=AbortSignal.any([AbortSignal.timeout(isSearch(kind)?8000:kind==='summary'?44000:20000),abort.signal]);
      try{
        job=await ledger.open(tenant,current.rates,kind,current.revision,route,meter,current.tariff);
        signal.throwIfAborted();
        if(isSearch(kind)){
          const provider=kind==='images'?providers.search:providers[kind];
          const result=await provider(input,signal);
          if(!Array.isArray(result?.results))throw Error('Invalid result');
          if(kind==='deepseek-images'&&typeof result.billable!=='boolean')throw Error('Missing search receipt');
          job.usage.images=kind==='images'||result.billable?1:0;
          await job.settle();
          return json(res,200,result);
        }
        let receipt;
        const send=async frame=>{
          signal.throwIfAborted();
          if(!res.headersSent)res.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8',
            'cache-control':'private, no-store, no-transform','x-content-type-options':'nosniff'});
          if(!res.write(JSON.stringify(frame)+'\n'))await once(res,'drain',{signal});
        };
        for await(const part of providers[kind](input,signal)){
          if(receipt)throw Error('Duplicate response');
          job.usage.chatRequests=1;
          if(part.done===true)receipt=part;
          else await send({text:part.text});
        }
        if(!receipt)throw Error('Incomplete response');
        const units=flashUnits(receipt.usage,receipt.at);
        if(units){
          job.usage.flashUnits=units;
          job.usage.receipts=1;
        }
        await job.settle();
        await send(receipt);
        res.end();
      }finally{
        if(waiting.get(tenant)===1)waiting.delete(tenant);
        else waiting.set(tenant,waiting.get(tenant)-1);
      }
    } catch(error){
      try{await job?.settle('failed');}catch{}
      if(res.headersSent||res.destroyed)return res.destroy();
      json(res,error.status===429?429:502,{error:'云端服务暂不可用'});
    }
  };
}
