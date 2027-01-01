import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {models,prices,unit,markup,isCall} from './catalog.mjs';
import {readJson,json} from './http.mjs';

// Only available over the operator's private Unix socket. Never mounted on
// the tenant listener. The SSH tunnel's loopback origin is pinned as well.
export function adminServer({ledger,services,port,defaults={},assets=new URL('./admin/',import.meta.url)}){
  if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Admin tunnel port required');
  const host='127.0.0.1:'+port;
  const files=new Map([['/','index.html','text/html'],['/admin.css','admin.css','text/css'],['/admin.mjs','admin.mjs','text/javascript']]
    .map(([path,name,type])=>[path,{type,bytes:readFileSync(new URL(name,assets))}]));
  const overview=()=>({
    trial:ledger.trial,models,prices,unit,markup,services,defaults,calls:Object.keys(models).filter(isCall),
    tenants:ledger.tenants().map(a=>({...a,balance:ledger.balance(a.tenant),held:ledger.held(a.tenant),pending:ledger.pending(a.tenant)})),
  });
  const operate=(path,input)=>{
    if(path==='/api/overview')return overview();
    if(path==='/api/create'){
      const {token}=ledger.create(input);
      return {token};
    }
    const account=ledger.profile(input.tenant);
    if(!account)throw Error('租户不存在');
    if(path==='/api/statement')return {...ledger.statement(input.tenant,input),audit:ledger.audit(input.tenant)};
    if(path==='/api/save')return ledger.update(input);
    if(path==='/api/rotate')return {token:ledger.rotate(input).token};
    if(path==='/api/adjust'){
      if(!Number.isSafeInteger(input.amount))throw Error('金额无效');
      return {posted:ledger.adjust(input.tenant,input.receipt,input.amount,input.note)===1};
    }
    throw Error('未知操作');
  };
  return createServer(async(req,res)=>{
    res.setHeader('content-security-policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('referrer-policy','no-referrer');
    res.setHeader('cache-control','private, no-store');
    if(req.headers.host!==host)return json(res,403,{error:'请通过管理员隧道访问'});
    if(req.method==='GET'&&files.has(req.url)){
      const {type,bytes}=files.get(req.url);
      return res.writeHead(200,{'content-type':type+'; charset=utf-8'}).end(bytes);
    }
    if(req.method!=='POST'||req.headers.origin!=='http://'+host||req.headers['x-voice-admin']!=='1'||
       req.headers['content-type']!=='application/json')return json(res,403,{error:'请从控制台操作'});
    try {
      const data=await readJson(req,16384);
      if(!data||typeof data!=='object'||Array.isArray(data))throw Error('请求无效');
      json(res,200,operate(req.url,data));
    }catch(error){
      const safe=/^[\p{Script=Han}]/u.test(error.message);
      json(res,400,{error:safe?error.message:'操作未完成，请刷新后核对'});
    }
  });
}
