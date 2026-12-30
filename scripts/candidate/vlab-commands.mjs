// The exec grant comes from the server. Skills can discover installed programs
// and document their use. Neither skill text nor a caller can install a grant,
// change its account or supply a shell, cwd, env, endpoint or file path.
import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createServer,request} from 'node:http';
import {mkdtemp,readFile,rm,writeFile,mkdir,access} from 'node:fs/promises';
import {constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {summary} from './vlab-skills.mjs';
import {illustrated,pictureBatch,stagePictures,wireLimit} from './vlab-attachments.mjs';

const bad={ok:false,status:'not-started',error:'命令未提交。照本次目录里的 argv 用法调用，不能改账号、指定文件或另开终端。'};
const unknown={ok:false,status:'unknown',error:'没有取得可核验的回执，不能当作已完成或重新提交。'};
const denied={ok:false,status:'denied',error:'服务拒绝了本次请求，未确认完成。不能换账号重试。'};
const id=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,89}$/u;
const text=value=>typeof value==='string' && !!value.trim() && value.length<=12000 && !value.includes('\0');
const data=value=>text(value) && !/^\s*[-@]/u.test(value);
const kinds={
  id:s=>id.test(s),
  number:s=>/^\d{1,5}$/u.test(s),
  text:s=>data(s) && s.length<=160 && !/[\r\n<>]/u.test(s),
  // No file references, arbitrary embeds, callbacks or mentions.
  markdown:s=>text(s) && !/[<>!＠@]|(?:file|data|javascript):/iu.test(s),
  illustrated:s=>text(s) && Boolean(illustrated(s))
};
function parse(rule,argv) {
  const args=[...rule.prefix],values=new Map();
  let body;
  const spec=rule.flags??{},fixed=rule.fixed??{};
  const seen=new Set();
  for (let i=args.length;i<argv.length;i+=2) {
    const flag=argv[i],value=argv[i+1];
    if (seen.has(flag)) return;
    seen.add(flag);
    if (rule.switches?.includes(flag)) { i--;continue; }
    if (!value) return;
    if (Object.hasOwn(fixed,flag)) {
      if (fixed[flag]!==value) return;
      continue;
    }
    if (!Object.hasOwn(spec,flag)) return;
    const type=spec[flag];
    if (!Object.hasOwn(kinds,type) || !kinds[type](value)) return;
    if (type==='markdown' || type==='illustrated') {
      if (body!==undefined) return;
      body=value;values.set(flag,'-');
    } else values.set(flag,value);
  }
  if (rule.required?.some(flag=>!seen.has(flag))) return;
  // The grant defines the order. Spelling out implicit flags or moving
  // options around must not turn a retry into a second write.
  for (const flag of Object.keys(spec)) if (values.has(flag)) args.push(flag,values.get(flag));
  return {args:[...args,...Object.entries(fixed).flat(),...rule.switches??[]],body};
}

// Receipts belong to the operation *and its input*. A turn is only a
// barrier while an earlier write's fate is unresolved, never a receipt key.
// Keep no command bodies in the ledger. Each call gets its own ledger.
export function writeLedger() {
  const receipts=new Map(),tails=new Map(),finished=new Map();
  return (operation,input,turn,start,{perTurn=false}={})=>{
    const key=createHash('sha256').update(JSON.stringify([operation,input])).digest('hex');
    // Native tools include reads and writes without effect metadata. A
    // later user turn can ask for fresh data. An in-flight or uncertain
    // submission stays pinned across turns. Device writes stay call-scoped.
    if (perTurn && finished.has(key) && finished.get(key)!==turn) {
      receipts.delete(key);
      finished.delete(key);
    }
    if (receipts.has(key)) return receipts.get(key);
    const lane=JSON.stringify([operation,turn??key]);
    const previous=tails.get(lane);
    let started=false;
    const pending=Promise.resolve(previous).then(result=>{
      if (result?.status==='unknown' || result?.status==='partial') return unknown;
      started=true;
      return start();
    }).catch(()=>unknown);
    receipts.set(key,pending);
    tails.set(lane,pending);
    void pending.then(result=>{
      if (perTurn && started && result?.ok) finished.set(key,turn);
      if (!started || result?.submission==='not-submitted' || result?.status==='offline')
        receipts.delete(key);
      if (tails.get(lane)===pending && !['unknown','partial'].includes(result?.status)) tails.delete(lane);
    });
    return pending;
  };
}

// Every invocation gets an empty HOME. Only the named, immutable program
// sees its own service credential. No raw stdout, stderr or exception in
// the audit stream or tool response. Help runs without an account.
async function spawn(binding,{args,body,files},signal,help) {
  const home=await mkdtemp(join(tmpdir(),'voice-cli-'));
  try {
    body=await stagePictures(home,{body,files});
    const env={PATH:dirname(process.execPath)+':/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',HOME:home,TMPDIR:home};
    if (!help && binding.credential) {
      const {source,file,variable}=binding.credential;
      const value=await readFile(join(process.env.CREDENTIALS_DIRECTORY,source),'utf8');
      if (file) {
        await mkdir(dirname(join(home,file)),{recursive:true,mode:0o700});
        await writeFile(join(home,file),value,{flag:'wx',mode:0o600});
      } else env[variable]=value.trim();
    }
    return await new Promise(resolve=>{
      const proc=execFile(binding.program,args,{cwd:home,env:{...env,...binding.env},timeout:45000,
        signal,maxBuffer:256*1024,killSignal:'SIGKILL'},(err,out,stderr)=>{
        if (help) return resolve(!err ? {ok:true,result:(out||stderr).split('\n').map(summary).join('\n').slice(0,3500)} : bad);
        let raw;
        try {raw=JSON.parse(out||stderr);} catch { return resolve(unknown); }
        if (err || raw?.ok===false || raw?.error) {
          const code=String(raw?.error?.code??'');
          return resolve(/^\d{1,12}$/u.test(code)?{...denied,code}:denied);
        }
        resolve({ok:true,raw});
      });
      proc.stdin.on('error',()=>{});
      proc.stdin.end(body);
    });
  } finally {await rm(home,{force:true,recursive:true});}
}

function project(result,rule) {
  if (!result.ok || !Object.hasOwn(result,'raw')) return result;
  const raw=result.raw;
  if (rule.identity && raw?.identity!==rule.identity) return unknown;
  const out={};
  for (const key of rule.returns??[]) {
    const value=key.split('.').reduce((x,k)=>x && Object.hasOwn(x,k)?x[k]:undefined,raw);
    if (value!==undefined) out[key]=value;
  }
  if (rule.requiredReturns?.some(k=>!out[k])) return unknown;
  const json=JSON.stringify(out);
  if (!Object.keys(out).length || !summary(json) || json.length>16000) return unknown;
  return {ok:true,result:out};
}


// A separately authenticated workstation can hold an account. It accepts
// only argv and optional image bytes on a private Unix socket. Both ends parse the same
// immutable grant. The workstation checks *its own* identity before launch.
// Only projected fields cross the socket, even on a CLI failure.
async function onOwner(socketPath,argv,rule,signal,files,scope) {
  return new Promise(resolve=>{
    const stop=AbortSignal.any([signal,AbortSignal.timeout(50000)]);
    let connected=false;
    const offline={ok:false,status:'offline',error:'授权设备未连接，未提交。'};
    const req=request({method:'POST',socketPath,path:'/',agent:false,signal:stop},async res=>{
      try {
        if (res.statusCode!==200) throw Error();
        let data='';
        for await (const buf of res.setEncoding('utf8')) {
          data+=buf;
          if (data.length>20000) throw Error();
        }
        const {ok,result,status,code,proof}=JSON.parse(data);
        if (ok===false && status==='denied')
          return resolve(/^\d{1,12}$/u.test(code)?{...denied,code}:denied);
        if (ok===false && status==='offline') return resolve(offline);
        if (ok===false && status==='not-started') return resolve({...bad,submission:'not-submitted',retryable:true});
        const partial=ok===false && status==='partial';
        if ((!partial && ok!==true) || !result || Object.getPrototypeOf(result)!==Object.prototype ||
            Object.keys(result).some(k=>!rule.returns.includes(k)) ||
            rule.requiredReturns?.some(k=>!Object.hasOwn(result,k)||!result[k]) ||
            !summary(JSON.stringify(result))) return resolve(unknown);
        if (partial) return resolve({ok:false,status:'partial',result,
          error:'已创建，回读没有确认全部内容。保留已有链接，告知用户未核实的部分，不能再新建。'});
        if (rule.verify) {
          if (proof?.verified!==true || proof.text!==true || proof.expected!==(files?.length??0) ||
              proof.pictures!==proof.expected) return resolve(unknown);
          return resolve({ok:true,result,proof:{text:true,pictures:proof.pictures}});
        }
        resolve({ok:true,result});
      } catch {resolve(unknown);}
    });
    req.on('socket',s=>s.once('connect',()=>{connected=true;}));
    req.on('error',()=>resolve(connected?unknown:offline));
    req.end(JSON.stringify({argv,files,scope}));
  });
}

export async function ownerCommandServer(grant,launch) {
  if (grant.socket || grant.credential || grant.rules.some(r=>r.handler || !r.identity || !r.requiredReturns?.length) ||
      typeof launch!=='function') throw Error('Missing owner grant');
  const registry=await commandRegistry([grant],launch);
  const name=basename(grant.program);
  const eligible=[{skill:grant.skills?.[0]??name,bins:[name]}];
  return createServer(async(req,res)=>{
    try {
      if (req.method!=='POST' || req.url!=='/') throw Error();
      let body='';
      for await (const buf of req.setEncoding('utf8')) {
        body+=buf;
        if (body.length>wireLimit) throw Error();
      }
      const {argv,files=[],scope}=JSON.parse(body);
      if (!Array.isArray(argv) || argv[0]!==name || argv.at(-1)==='--help' ||
          typeof scope!=='string' || !/^[a-f0-9-]{36}$/u.test(scope) ||
          !Array.isArray(files) || files.some(f=>typeof f!=='string')) throw Error();
      const r=await registry.forCall({incoming:files,scope})({argv},eligible,AbortSignal.timeout(44000));
      // A rejected request never exposes account configuration or raw errors.
      const receipt=r.ok || r.status==='partial';
      res.end(JSON.stringify({ok:r.ok,status:r.status,code:r.code,...(receipt && {result:r.result,proof:r.proof})}));
    } catch {res.writeHead(400).end();}
  });
}

// Use exactly the same server grant for discovery, help and execution.
// Never expose fixed identity/transport arguments or full binary help
// for a limited account. A dedicated public help grant stays separate.
function describe(rule,syntax) {
  if (rule.handler) return syntax[rule.handler](rule.prefix);
  const flags=Object.entries(rule.flags??{}).map(([k,v])=>{
    const option=k+' '+(v==='illustrated'?'Markdown（原图优先 ![说明](https://图片直链)，缺来源可用 ![说明](image:图片关键词)，最多 6 张）':v);
    return rule.required?.includes(k)?option:'['+option+']';
  });
  return [...rule.prefix,...flags,...(rule.switches??[]).map(k=>'['+k+']')].join(' ');
}
export async function commandRegistry(bindings,launch=spawn,terminal=new Set(),syntax={}) {
  // Retain the original account object. A launcher can require reference
  // equality with its own grant as well as validating the operation.
  const programs=new Map(),signatures=new Map();
  function details(binding,rules=binding.rules) {
    return {usage:binding.usage,allowed:rules.map(r=>signatures.get(r)).filter(Boolean)};
  }
  for (const entry of bindings) {
    const name=basename(entry.program);
    const c=entry.credential;
    if (entry.socket && (c || !/^\/[A-Za-z0-9_./-]{1,98}\.sock$/u.test(entry.socket) ||
        entry.rules.some(r=>r.handler || !r.identity || !r.returns?.length || !r.requiredReturns?.length)))
      throw Error('Invalid owner binding');
    if (c && (!id.test(c.source) || !!c.file===!!c.variable ||
        c.file && c.file.split('/').some(s=>!/^\.?[\w-][\w.-]*$/u.test(s)) ||
        c.variable && !/^[A-Z][A-Z_\d]+_(?:TOKEN|KEY)$/u.test(c.variable))) throw Error('Invalid CLI credential');
    if (!id.test(name) || programs.has(name) || !entry.program.startsWith('/') ||
        !entry.rules?.length || !entry.rules.every(r=>r.prefix.every(text))) throw Error('Invalid CLI grant');
    await access(entry.program,constants.X_OK);
    for(const rule of entry.rules) signatures.set(rule,describe(rule,syntax));
    programs.set(name,entry);
  }
  function available(skills) {
    return [...programs].filter(([name,b])=>skills.some(s=>
      (!b.skills || b.skills.includes(s.skill)) && (s.bins?.includes(name) || s.skill===name ||
        s.skill===name+'-cli' || b.skills?.includes(s.skill))));
  }
  function list(skills) {
    return available(skills).map(([name,b])=>({program:name,...details(b)}));
  }
  function forCall(handlers={}) {
    const submit=writeLedger();
    const scope=handlers.scope??randomUUID();
    const preparePictures=pictureBatch();
    return async ({argv},skills,signal,callId,resources)=>{
      if (!Array.isArray(argv) || !argv.length || argv.length>48 || !argv.every(text) || JSON.stringify(argv).length>16000)
        return bad;
      const [name,...args]=argv;
      const binding=available(skills).find(([n])=>n===name)?.[1];
      if (!binding) return {...bad,available:list(skills)};
      const help=args.at(-1)==='--help';
      if (help) {
        const path=args.slice(0,-1);
        if (binding.subcommandHelp && path.length<=3 && path.every(s=>/^[a-z][a-z0-9-]{0,32}$/u.test(s)))
          return launch(binding,{args},signal,true);
        const rules=binding.rules.filter(r=>path.every((s,i)=>s===r.prefix[i]));
        return rules.length?{ok:true,result:details(binding,rules)}:bad;
      }
      const rule=binding.rules.find(r=>r.prefix.every((s,i)=>args[i]===s));
      const rejected={...bad,...details(binding),submission:'not-submitted',retryable:true};
      if (!rule) return rejected;
      signal.throwIfAborted();
      if (rule.handler) {
        if (!Object.hasOwn(handlers,rule.handler)) return rejected;
        const result=await handlers[rule.handler](argv,signal,callId);
        // Only an explicit preflight refusal permits correcting the input.
        if (result?.status==='not-started' && result.submission==='not-submitted')
          return {...result,allowed:[signatures.get(rule)],retryable:true};
        return result;
      }
      const parsed=parse(rule,args);
      if (!parsed) return rejected;
      const run=async()=>{
        const refs=parsed.body && Object.values(rule.flags??{}).includes('illustrated') ? illustrated(parsed.body) : [];
        let files=handlers.incoming;
        if (files) {
          if (files.length!==refs.length) return rejected;
        } else if (refs.length) {
          const batch=await preparePictures(refs,resources?.picture,signal);
          if (batch.missing.length) return {...rejected,missing:batch.missing,
            error:'第 '+batch.missing.join('、')+' 张图未取得，整份尚未提交。请一次换齐缺图，保留其余内容。关键词没有找到时，改用来源网站的公开 PNG、JPEG 或 WebP 图片直链。'};
          files=batch.files;
          let admitted=false;
          try { admitted=await resources?.admitted(name,refs); } catch { /* fail closed */ }
          if (!admitted) return {...bad,submission:'not-submitted',error:'无法确认当前权限，尚未提交。'};
        }
        signal.throwIfAborted();
        return binding.socket ? onOwner(binding.socket,argv,rule,signal,files,scope)
          : project(await launch(binding,{...parsed,...(files?.length && {files})},signal,false,rule,scope),rule);
      };
      if (!rule.write) return run();
      return submit([name,rule.prefix],parsed,handlers.turn?.(),()=>{
        handlers.progress?.(callId,parsed.body ? 'document' : 'save');
        return run();
      });
    };
  }
  // An installed program can publish its own model catalog. No discovery
  // request is needed at dial time or when asking an ordinary question.
  async function catalog(name) {
    const binding=programs.get(name);
    const rule=binding?.rules.find(r=>r.catalog && !r.write && !r.handler);
    if (!rule) return;
    const parsed=parse(rule,rule.prefix);
    if (!parsed) return;
    const r=project(await launch(binding,parsed,AbortSignal.timeout(7000),false),rule);
    return r.result?.[rule.catalog];
  }
  // Check installed names, never shell expressions or paths. On a miss,
  // offer completions for the prefix. These are names, not aliases: this
  // lookup cannot launch anything or turn a grant into a project binary.
  function local(skills,term='') {
    const installed=n=>id.test(n) && !programs.has(n) && terminal.has(n);
    const names=new Set([term,...skills.flatMap(s=>[...s.bins??[],s.skill])]);
    const found=[...names].filter(installed).slice(0,12);
    if (found.length || term.length<2 || !id.test(term) || programs.has(term)) return found;
    // ASR can capitalize acronyms. Only suggestions ignore case. Return the
    // installed spelling and still require the exact program for execution.
    const prefix=term.toLowerCase();
    for (const name of terminal.keys?.()??[]) {
      if (name.toLowerCase().startsWith(prefix) && installed(name)) found.push(name);
      if (found.length===6) break;
    }
    return found;
  }
  // A device-bound grant can be much narrower than the service's
  // installed guides. Give the model an upper bound, never the catalogue,
  // credential, path or current account. Execution still checks live access.
  const limits=[...programs.values()].filter(b=>b.socket)
    .map(b=>summary(b.usage).split('。')[0]).filter(Boolean).join('，');
  return {list,local,forCall,catalog,limits:limits.length<=72?limits:''};
}
