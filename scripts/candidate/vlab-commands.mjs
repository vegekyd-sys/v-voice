// Transport only. The private OpenClaw process resolves the device, checks
// live authority and owns the operation. No business verbs, flags or account
// data in the Voice command directory.
import {fork} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {pictureBatch} from './vlab-attachments.mjs';

const id=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,89}$/u;
const unknown={ok:false,status:'unknown',error:'没有取得可核验的回执，不能当作已完成或重新提交。'};
const offline={ok:false,status:'offline',submission:'not-submitted',error:'设备暂时无法连接，尚未提交。'};
// Receipts belong to the operation *and its input*. A turn is only a
// barrier while an earlier write's fate is unresolved, never a receipt key.
// Keep no command bodies in the ledger. Each call gets its own ledger.
export function writeLedger() {
  const receipts=new Map(),tails=new Map(),finished=new Map();
  return (operation,input,turn,start,{separate=false}={})=>{
    const key=createHash('sha256').update(JSON.stringify([operation,input])).digest('hex');
    // Native tools may not declare side effects. A new ASR segment alone
    // cannot authorize another identical submission. A requested fresh
    // operation needs a later human turn and a terminal success.
    if (separate && turn!=null && finished.has(key) && finished.get(key)!==turn) {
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
      if (started && result?.ok) finished.set(key,turn);
      if (!started || result?.submission==='not-submitted' || result?.status==='offline')
        receipts.delete(key);
      if (tails.get(lane)===pending && !['unknown','partial'].includes(result?.status)) tails.delete(lane);
    });
    return pending;
  };
}


export function commandDirectory(inventory,request,terminal=new Set()) {
  const programs=new Map(inventory.map(row=>[row.program,row]));
  const list=skills=>inventory.filter(row=>!skills || skills.some(s=>s.bins?.includes(row.program) ||
    s.skill===row.program || s.skill===row.program+'-cli' || row.skills?.includes(s.skill)))
    .map(({program,usage})=>({program,usage}));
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

  function forCall({scope=randomUUID(),turn,progress,media}={}) {
    const prepare=pictureBatch();
    const jobs=new Map();
    return async ({argv,separate},_,signal,callId,resources)=>{
      if (!Array.isArray(argv) || !argv.length || argv.some(a=>typeof a!=='string') ||
          JSON.stringify(argv).length>16000) return {ok:false,error:'请用 argv 字符串数组。'};
      const [name]=argv;
      const help=argv.at(-1)==='--help';
      const user=turn?.();
      let job=jobs.get(name);
      // A second *explicit* order needs a later human turn. Never mint a
      // new write id for a retry, follow-up or concurrent tool call.
      if (!job || separate && !help && job.done && !job.active && user && user!==job.turn) {
        job={scope:job?randomUUID():scope,active:0,turn:user};
        jobs.set(name,job);
      }
      if (!help) job.active++;
      try {
        const input={scope:job.scope,argv};
        signal.throwIfAborted();
        let r=await request(input);
        if (r.presentation==='canvas' && r.submission==='not-submitted' && media)
          r=await media(argv,signal,callId);
        if (r.attachments && r.submission==='not-submitted') {
          const refs=r.attachments;
          const batch=await prepare(refs,resources?.picture,signal);
          if (batch.missing.length) return {ok:false,status:'not-started',submission:'not-submitted',retryable:true,
            missing:batch.missing,error:'第 '+batch.missing.join('、')+' 张图未取得，尚未提交。换齐缺图，保留其余内容。'};
          if (!await resources?.admitted(name,refs)) return {ok:false,submission:'not-submitted',error:'权限已变更，未提交。'};
          signal.throwIfAborted();
          progress?.(callId,'document');
          r=await request({...input,attachments:batch.files});
        }
        if (!help && r.ok && !r.reused) {job.done=true;job.turn=turn?.();}
        return r;
      } finally {if (!help) job.active--;}
    };
  }
  const limits=inventory.filter(b=>b.peer).map(b=>b.usage.split('。')[0]).join('，');
  return {list,local,forCall,limits:limits.length<=72?limits:''};
}

// No listeners, ports, secret environment copies, model-selected module
// paths or automatic replay. Only the server establishes this one IPC pipe.
export async function connectDevices({token,sessionKey,terminal}) {
  const {VOICE_LAB_DEVICE:module,STATE_DIRECTORY,RUNTIME_DIRECTORY,CREDENTIALS_DIRECTORY}=process.env;
  if (!module || !/^\/var\/lib\/v-voice-candidates\/voice-d-[a-z0-9-]+\/device-[a-f0-9]{8}\/worker\.mjs$/u.test(module))
    throw Error('Invalid project device worker');
  const child=fork(module,[],{execArgv:[],env:{STATE_DIRECTORY,RUNTIME_DIRECTORY,CREDENTIALS_DIRECTORY,
    PATH:process.env.PATH,HOME:RUNTIME_DIRECTORY,LANG:'C.UTF-8'},stdio:['ignore','ignore','inherit','ipc']});
  const boot=Promise.withResolvers();
  const pending=new Map();
  child.on('message',({ready,programs,visual,id,response,progress})=>{
    if (ready) return boot.resolve({programs,visual});
    const call=pending.get(id);
    if (!call) return;
    if (progress) return call.onStart?.(progress);
    call.finish(response);
  });
  const down=()=>{
    boot.reject(Error('Project device unavailable'));
    for (const call of pending.values()) call.finish(unknown);
  };
  child.on('exit',down);
  child.on('error',down);
  const request=(body,signal,onStart)=>new Promise(resolve=>{
    if (!child.connected || signal?.aborted) return resolve(offline);
    const id=randomUUID();
    const abort=()=>{if(child.connected)child.send({id,cancel:true},()=>{});};
    const finish=response=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      pending.delete(id);
      resolve(response??unknown);
    };
    const timer=setTimeout(()=>finish(unknown),680000).unref();
    pending.set(id,{finish,onStart});
    signal?.addEventListener('abort',abort,{once:true});
    child.send({id,body},err=>{if(err)finish(unknown);});
  });
  child.send({token,sessionKey});
  const timer=setTimeout(()=>boot.reject(Error('Project device timeout')),45000).unref();
  const {programs,visual}=await boot.promise.finally(()=>clearTimeout(timer));
  const commands=commandDirectory(programs,request,terminal);
  const labMedia={sessionAccounts:true,hasCatalog:visual,
    async forCall({scope,call,authorize}) {
      if (!scope?.owner || !call) throw Error('Missing account');
      return {async execute(command,signal,{requestToken,onStart,...options}={}) {
        await authorize();
        const turn=requestToken?.receivedAt;
        const response=await request({scope:call,visual:{command,options,turn}},signal,onStart);
        if (response.rendered) return response.rendered;
        throw Object.assign(Error(response.error??'未收到创作结果，请勿重复提交。'),{submission:response.submission,code:response.code});
      }};
    }};
  return {commands,labMedia};
}

// Only imported inside the separate project device. Keep the existing
// media lifecycle, reference handling and completion protocol for the
// native canvas. Its parser is an optional display adapter only.
export async function visualRenderer({devices,launch,admit,notify}) {
  const name='makaron',binding=devices.get(name);
  if (!binding?.credential || !await admit(name,binding)) return;
  const {createVoiceMediaCli,mediaCommandFromArgv}=await import('../../lab/realtime-direct-tools/media-cli.mjs');
  const {readFile}=await import('node:fs/promises');
  const key=(await readFile(join(process.env.CREDENTIALS_DIRECTORY,binding.credential.source),'utf8')).trim();
  const probe=await launch(binding,['price','list','--json'],AbortSignal.timeout(8000));
  let catalog;
  try {catalog=JSON.parse(probe.output).catalog;} catch {}
  const media=createVoiceMediaCli({accounts:{resolve:async()=>({key,owner:true,claimed:true})},
    binary:binding.program,catalog,cliVideoTimeoutMs:635000});
  const sessions=new Map();
  return {name,catalog,
  canDisplay(argv) {
    try {mediaCommandFromArgv(argv,catalog);return true;} catch {return false;}
  },
  async execute(scope,{id,command,options,turn},signal){
    let record=sessions.get(scope);
    if (!record) {
      record={runner:media.forCall({scope:{owner:true}})};
      sessions.set(scope,record);
    }
    clearTimeout(record.expiry);
    record.expiry=setTimeout(()=>sessions.delete(scope),3600000).unref();
    try {
      const runner=await record.runner;
      const rendered=await runner.execute(command,signal,{...options,requestToken:turn,
        onStart:progress=>notify(id,progress)});
      return {ok:!rendered.isError,rendered};
    } catch (e) {
      return {ok:false,code:e.code,submission:e.submission,...(e.code==='invalid_arguments' && {error:e.message.slice(0,180)})};
    }
  }};
}
