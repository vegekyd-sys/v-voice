#!/usr/bin/env node
// The private record of what a call made: every picture or video asked for, with the arguments as the voice model
// sent them, what the service filled in, the command and reference pictures actually submitted, and a copy of the
// finished file. Tianyi asked for it on 12/06, after a picture made from the wrong one could not be explained: the
// production call log keeps no arguments (they may hold the caller's words) and the made picture's address was not
// written down anywhere.
//
// Only on the server, in a private directory (0700 directories, 0600 files), never in the call log, the page or the
// repository. Pictures and videos only: other tools are not recorded here.
//
//   <directory>/log/<day>.jsonl                          one row per step (creation.asked/filled/submitted/made/archived)
//   <directory>/files/<day>/<voiceSessionId>/<asset>.<ext>  the finished file, fetched once it is made
//
// Kept CREATION_ARCHIVE.fileDays days (files) and logDays days (rows), and never more than maxTotalBytes of files:
// the oldest go first. A file over maxFileBytes is recorded by its address only.
//
// Finding a call's creations on the server:
//   sudo -n -u openclaw node lab/realtime-direct-tools/creation-archive.mjs <voiceSessionId or its first characters> [--dir <directory>]
import {mkdir,open,readdir,readFile,rename,rm,stat} from 'node:fs/promises';
import {constants,existsSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

export const CREATION_ARCHIVE=Object.freeze({fileDays:30,logDays:90,maxTotalBytes:3*1024**3,maxFileBytes:Object.freeze({image:25*1024**2,video:300*1024**2}),fetchTimeoutMs:120000,pruneEveryMs:3600000,maxPending:512});
const TYPES=new Set(['creation.asked','creation.filled','creation.submitted','creation.made']);
const SESSION=/^[A-Za-z0-9-]{8,80}$/u,DAY=/^\d{4}-\d{2}-\d{2}$/u;
const EXTENSIONS={'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif','image/avif':'avif','video/mp4':'mp4','video/webm':'webm','video/quicktime':'mov'};
const dayOf=(at,timeZone)=>new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at));
// (Bounded: a value is cut, never dropped. The arguments are kept as JSON text so any shape a model sends is kept.)
const text=(value,max)=>String(value??'').slice(0,max);
const json=(value,max)=>{try{return JSON.stringify(value??null).slice(0,max);}catch{return '"(unserialisable)"';}};
function row(event){
  const base={type:event.type,voiceSessionId:event.voiceSessionId,...(typeof event.callId==='string'?{callId:text(event.callId,120)}:{})};
  if(event.type==='creation.asked')return {...base,tool:text(event.tool,40),model:text(event.model,60),args:json(event.args,16000),request:text(event.request,2000)};
  if(event.type==='creation.filled')return {...base,images:json(event.images,2000),fills:json(event.fills,8000)};
  if(event.type==='creation.submitted')return {...base,command:text(event.command,16000),references:json(event.references,8000),
    ...(event.asset?{asset:text(event.asset,12),from:event.from?text(event.from,12):null,refs:json(event.refs,400)}:{}),...(event.frame?{frame:json(event.frame,400)}:{})};
  return {...base,ok:event.ok===true,...(event.asset?{asset:text(event.asset,12)}:{}),...(event.url?{kind:event.kind==='video'?'video':'image',url:text(event.url,4000)}:{}),
    ...(event.taskId?{taskId:text(event.taskId,200)}:{}),...(event.why?{why:text(event.why,400)}:{}),
    ...(event.errorKind?{errorKind:text(event.errorKind,40)}:{}),...(event.notMade?{notMade:text(event.notMade,40)}:{})};
}
async function privateDirectory(directory){
  await mkdir(directory,{recursive:true,mode:0o700});
  const info=await stat(directory);
  if(!info.isDirectory()||(info.mode&0o077)!==0)throw Object.assign(Error('creation archive directory must be private'),{code:'archive_not_private'});
}

/**
 * `record(event)` takes the service's audit events and keeps the creation.* ones; everything else is ignored, so it can
 * sit on the audit stream as it is. `settled()` resolves once everything so far is written (for tests and shutdown).
 */
export function createCreationArchive({directory,fetchImpl=fetch,now=Date.now,limits=CREATION_ARCHIVE,timeZone='Asia/Shanghai',onError=()=>{}}={}){
  if(!directory||!path.isAbsolute(directory))throw Error('An absolute private creation directory is required');
  const logs=path.join(directory,'log'),files=path.join(directory,'files');
  let tail=Promise.resolve(),pending=0,lastPrune=-Infinity;
  const notify=error=>{try{onError({code:error?.code??'creation_archive_failed'});}catch{}};
  const append=async line=>{
    await privateDirectory(directory);await privateDirectory(logs);
    const handle=await open(path.join(logs,`${dayOf(line.at,timeZone)}.jsonl`),constants.O_CREAT|constants.O_APPEND|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
    try{
      const info=await handle.stat();
      if(!info.isFile()||(info.mode&0o077)!==0)throw Object.assign(Error('creation log must be private'),{code:'archive_not_private'});
      await handle.writeFile(JSON.stringify(line)+'\n');
    }finally{await handle.close();}
  };
  const enqueue=work=>{
    if(pending>=limits.maxPending){notify({code:'creation_archive_backlog'});return false;}
    pending++;
    tail=tail.then(work).catch(notify).finally(()=>{pending--;});
    return true;
  };
  // The finished file, streamed to a private temporary file and renamed into place: at most maxFileBytes, an image or a
  // video only, over HTTPS only.
  const keep=async(line)=>{
    const kind=line.kind==='video'?'video':'image',max=limits.maxFileBytes[kind],day=dayOf(line.at,timeZone);
    let url;try{url=new URL(line.url);}catch{url=null;}
    if(url?.protocol!=='https:')return {why:'not-https'};
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),limits.fetchTimeoutMs);timer.unref?.();
    const folder=path.join(files,day,line.voiceSessionId);
    let temporary=null;
    try{
      const response=await fetchImpl(url.href,{signal:controller.signal,redirect:'follow'});
      const type=String(response.headers?.get?.('content-type')??'').split(';')[0].trim().toLowerCase();
      if(!response.ok)return {why:`http-${response.status}`};
      if(!type.startsWith(kind+'/'))return {why:'not-'+kind};
      if(Number(response.headers?.get?.('content-length'))>max)return {why:'too-large'};
      await privateDirectory(directory);await privateDirectory(files);await privateDirectory(path.join(files,day));await privateDirectory(folder);
      temporary=path.join(folder,`.${randomUUID()}.part`);
      const handle=await open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
      const hash=createHash('sha256');let bytes=0;
      try{
        for await(const chunk of response.body){
          bytes+=chunk.length;if(bytes>max){controller.abort();return {why:'too-large'};}
          hash.update(chunk);await handle.write(chunk);
        }
      }finally{await handle.close();}
      const name=`${(line.asset||line.callId||randomUUID()).replace(/[^\w-]/gu,'_').slice(0,80)}.${EXTENSIONS[type]??(kind==='video'?'mp4':'img')}`;
      await rename(temporary,path.join(folder,name));temporary=null;
      return {path:path.relative(directory,path.join(folder,name)),bytes,sha256:hash.digest('hex'),contentType:type};
    }catch(error){return {why:controller.signal.aborted?'timeout':String(error?.code??'fetch-failed').slice(0,40)};}
    finally{clearTimeout(timer);if(temporary)await rm(temporary,{force:true}).catch(()=>{});}
  };
  const api={
    record(event){
      if(!event||!TYPES.has(event.type)||typeof event.voiceSessionId!=='string'||!SESSION.test(event.voiceSessionId))return false;
      const line={at:now(),...row(event)};
      const queued=enqueue(()=>append(line));
      if(queued&&event.type==='creation.made'&&line.ok&&line.url)enqueue(async()=>{
        const kept=await keep(line);
        await append({at:now(),type:kept.path?'creation.archived':'creation.archive-failed',voiceSessionId:line.voiceSessionId,callId:line.callId,...(line.asset?{asset:line.asset}:{}),...kept});
        if(kept.path&&now()-lastPrune>=limits.pruneEveryMs)await api.prune();
      });
      return queued;
    },
    /** Days past their keeping, then the oldest files until the files fit maxTotalBytes. */
    async prune(){
      lastPrune=now();
      const cutoff=days=>dayOf(now()-days*86400000,timeZone);
      const listed=async folder=>{try{return await readdir(folder,{withFileTypes:true});}catch{return [];}};
      for(const entry of await listed(logs))if(entry.isFile()&&DAY.test(entry.name.slice(0,10))&&entry.name.slice(0,10)<cutoff(limits.logDays))await rm(path.join(logs,entry.name),{force:true});
      const kept=[];
      for(const day of (await listed(files)).filter(entry=>entry.isDirectory()&&DAY.test(entry.name)).map(entry=>entry.name).sort()){
        if(day<cutoff(limits.fileDays)){await rm(path.join(files,day),{recursive:true,force:true});continue;}
        for(const call of await listed(path.join(files,day)))if(call.isDirectory())for(const file of await listed(path.join(files,day,call.name)))if(file.isFile()&&!file.name.startsWith('.')){
          const at=path.join(files,day,call.name,file.name);try{const info=await stat(at);kept.push({at,day,size:info.size,mtime:info.mtimeMs});}catch{}
        }
      }
      let total=kept.reduce((sum,file)=>sum+file.size,0);
      for(const file of kept.sort((a,b)=>a.day.localeCompare(b.day)||a.mtime-b.mtime)){if(total<=limits.maxTotalBytes)break;await rm(file.at,{force:true});total-=file.size;}
      return {bytes:total};
    },
    settled:()=>tail,
  };
  return api;
}

/** Every creation of the calls whose id starts with `prefix`, step by step, from the private log (newest days first). */
export async function readCreations(directory,prefix,{days=Infinity}={}){
  if(!/^[A-Za-z0-9-]{4,80}$/u.test(prefix))throw Error('give a voiceSessionId or at least its first 4 characters');
  let names=[];try{names=(await readdir(path.join(directory,'log'))).filter(name=>DAY.test(name.slice(0,10))&&name.endsWith('.jsonl')).sort().reverse();}catch{}
  const creations=new Map();
  for(const name of names.slice(0,days)){
    for(const line of (await readFile(path.join(directory,'log',name),'utf8')).split('\n')){
      if(!line.includes(prefix))continue;
      let value;try{value=JSON.parse(line);}catch{continue;}
      if(!value.voiceSessionId?.startsWith(prefix))continue;
      const key=value.voiceSessionId+' '+(value.callId??'');
      if(!creations.has(key))creations.set(key,{voiceSessionId:value.voiceSessionId,callId:value.callId??null,steps:[]});
      creations.get(key).steps.push(value);
    }
  }
  return [...creations.values()].map(creation=>{
    creation.steps.sort((a,b)=>a.at-b.at);
    const archived=creation.steps.find(step=>step.type==='creation.archived');
    return {...creation,at:creation.steps[0]?.at,asset:creation.steps.find(step=>step.asset)?.asset??null,
      ...(archived?{file:path.join(directory,archived.path),present:existsSync(path.join(directory,archived.path))}:{})};
  }).sort((a,b)=>a.at-b.at);
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const args=process.argv.slice(2),at=args.indexOf('--dir');
  const directory=at>=0?args[at+1]:process.env.VOICE_CREATION_DIR??'/var/lib/openclaw-voice-h5/creations';
  const prefix=args.find((value,index)=>!value.startsWith('--')&&index!==at+1);
  if(!prefix){console.error('usage: creation-archive.mjs <voiceSessionId prefix> [--dir <directory>]');process.exit(2);}
  for(const creation of await readCreations(directory,prefix)){
    console.log(`\n== ${new Date(creation.at).toISOString()} ${creation.voiceSessionId} call ${creation.callId} ${creation.asset??''}`);
    for(const step of creation.steps){const {at:_,voiceSessionId:__,callId:___,type,...rest}=step;console.log(`  ${type}`,JSON.stringify(rest));}
    if(creation.file)console.log(`  file: ${creation.file}${creation.present?'':' (pruned)'}`);
  }
}
