// A create response is not evidence that its attachments arrived. These
// checks execute beside the authenticated binary. Only a returned resource
// id, never an argument from the caller, can supply the verification target.
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {stagePictures} from './vlab-attachments.mjs';
const get=(data,path)=>path?.split('.').reduce((x,k)=>x && Object.hasOwn(x,k)?x[k]:undefined,data);
const plain=s=>s.normalize('NFKC').replace(/&(?:amp|lt|gt|quot|apos|nbsp);/gu,'').replace(/[^\p{L}\p{N}]/gu,'');
const promptFree=s=>s.replace(/!\[[^\]]*\]\([^)]+\)/gu,'').replace(/\[([^\]]+)\]\([^)]+\)/gu,'$1')
  .split('\n').map(line=>plain(line.replace(/^\s*\d+[.)]\s+/u,''))).filter(Boolean);

export function compareReadback({body,files},content) {
  const expected=files?.length??0;
  const received=[...content.matchAll(/<img\b[^>]*\s(?:src|token)="([A-Za-z0-9_-]{6,})"[^>]*>/gu)];
  const value=plain(content.replace(/<[^>]*>/gu,''));
  let start=0;
  const text=promptFree(body).every(s=>{
    const at=value.indexOf(s,start);
    start=at+s.length;
    return at>=0;
  });
  const pictures=received.length;
  return {expected,pictures,text,verified:text && expected===pictures};
}

export async function verifyCreated({raw,rule,payload,read}) {
  const check=rule.verify;
  const id=get(raw,check.id);
  if (raw.identity!==rule.identity || typeof id!=='string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)) return;
  const url=new URL(get(raw,check.url));
  if (url.protocol!=='https:' || url.username || url.password || url.port ||
      !(url.hostname===check.domain || url.hostname.endsWith('.'+check.domain)) ||
      url.pathname!==check.prefix+id || url.search || url.hash) return;
  // Project just the public fields, including the URL of a partial
  // creation. A failed read must never turn into another create.
  const result=Object.fromEntries(rule.returns.map(k=>[k,get(raw,k)]).filter(([,v])=>v!==undefined));
  if (rule.requiredReturns?.some(k=>!result[k])) return;
  const receipt={ok:false,status:'partial',result};
  const argv=check.read.map(s=>s==='$id'?id:s);
  if (!check.read.includes('$id')) return receipt;
  const doc=await read(argv).catch(()=>null);
  const content=get(doc,check.content);
  if (doc?.identity!==rule.identity || get(doc,check.id)!==id || typeof content!=='string') return receipt;
  const proof=compareReadback(payload,content);
  if (check.warnings && get(raw,check.warnings)?.length) proof.verified=false;
  if (check.title) {
    const title=payload.args[payload.args.indexOf(check.title)+1];
    if (!title || !(get(doc,check.titlePath)===title || content.includes(title))) proof.verified=false;
  }
  return proof.verified ? {ok:true,result,proof} : {...receipt,proof};
}

// Only the host that owns an account can provide these functions. Check its
// pin and live identity before staging anything. A durable exclusive intent
// covers a dropped socket or a restarted runner. It contains no input data.
export function verifiedLauncher({dir,admit,execute}) {
  const uncertain={ok:false,status:'unknown'};
  const waiting=new Map();
  async function run(path,payload,signal,rule) {
    const cwd=await mkdtemp(join(dir,'input-'));
    try {
      const input=await stagePictures(cwd,payload).catch(()=>null);
      if (!input || signal.aborted) return {ok:false,status:'not-started'};
      try {
        await writeFile(path,'{}',{flag:'wx',mode:0o600});
      } catch(e) {
        if (e.code!=='EEXIST') throw e;
        return JSON.parse(await readFile(path,'utf8')).receipt??uncertain;
      }
      const r=await execute(payload.args,signal,input,cwd);
      const receipt=r.ok ? await verifyCreated({raw:r.raw,rule,payload,
        read:async argv=>(await execute(argv,signal,'',cwd)).raw}) : r;
      if (!receipt) return uncertain;
      await writeFile(path,JSON.stringify({at:Date.now(),receipt}),{mode:0o600});
      return receipt;
    } finally { await rm(cwd,{recursive:true,force:true}); }
  }
  return async (binding,payload,signal,help,rule,scope)=>{
    if (help || !rule?.write || !rule.verify || !await admit(binding,signal))
      return {ok:false,status:'offline'};
    const digest=createHash('sha256').update(JSON.stringify([binding.program,scope,payload.args,payload.body])).digest('hex');
    const path=join(dir,digest+'.json');
    if (!waiting.has(path)) {
      const promise=run(path,payload,signal,rule).catch(()=>uncertain).finally(()=>waiting.delete(path));
      waiting.set(path,promise);
    }
    return waiting.get(path);
  };
}
