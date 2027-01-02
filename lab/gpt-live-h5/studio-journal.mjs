// Private action history. One writer per directory. Authentication
// and the event allowlist belong to the calling server. The journal has no
// transcript, microphone, logging callback or network dependency.
import {createHash} from 'node:crypto';
import {constants as fs} from 'node:fs';
import {lstat, mkdir, open, opendir, unlink} from 'node:fs/promises';
import {isAbsolute, join, resolve, sep} from 'node:path';

// Reopening a writer must not undo deletion for an authenticated owner
// still present in the server registry. Its lifetime is owned by Voice.
const revoked=new WeakMap();
const schema='studio-action-v1';
const ttl=7*24*60*60*1000, interval=60*60*1000;
const maxRows=20_000, maxBytes=16*1024*1024, maxEvent=4096, maxLine=maxEvent+256;
const filePattern=/^[a-f0-9]{24}\.jsonl$/u;
const versionPattern=/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const validVersion=v=>typeof v==='string' && versionPattern.test(v);
const counter=n=>Number.isSafeInteger(n) && n>=0;
const failure=reason=>({ok:false,reason});
const check=value=>{if(!value)throw Error('Invalid private journal');};
const sameFile=(a,b)=>a.dev===b.dev && a.ino===b.ino;
const privateMode=s=>s.uid===process.getuid() && !(s.mode&0o077);
const regular=s=>s.isFile() && s.nlink===1 && privateMode(s);

function nameOf(owner) {
  const id=owner?.voiceSessionId;
  if (owner?.provider!=='ultra' || typeof id!=='string' || !id || id.length>512) return;
  return createHash('sha256').update(id,'utf8').digest('hex').slice(0,24)+'.jsonl';
}

async function inspect(path) {
  try { return await lstat(path); }
  catch(error) { if(error.code!=='ENOENT')throw error; }
}

// Reject symlinks at every component, including symlinked parents. The two
// standard Darwin aliases are resolved explicitly, never via a supplied link.
async function privateDirectory(directory) {
  let path=sep;
  for(const part of directory.split(sep).filter(Boolean)) {
    path=join(path,part);
    let info=await inspect(path);
    if(!info) {
      try { await mkdir(path,{mode:0o700}); }
      catch(error) { if(error.code!=='EEXIST')throw error; }
      info=await lstat(path);
    }
    check(info.isDirectory() && (path!==directory || privateMode(info)));
  }
}

function prepare(events,normalize,id) {
  check(Array.isArray(events) && events.length && events.length<=24);
  const batch=[];
  let prev=0;
  for(const raw of events) {
    const seq=raw?.seq;
    check(counter(seq) && seq>prev);
    // Take a snapshot before queuing. No references to the client's object
    // survive an await. The supplied normalizer is the positive field list.
    const json=JSON.stringify(normalize(raw),(key,value)=>{
      check(!/^(?:voiceSessionId|sessionKey|callerId|owner|secret|apiKey|credential|token|authorization|cookie|password|text|transcript|turns|prompt|messages|audio|pcm)$/iu.test(key));
      check(value!==id);
      return value;
    });
    check(typeof json==='string' && Buffer.byteLength(json)<=maxEvent);
    const event=JSON.parse(json);
    check(event?.seq===seq);
    batch.push(event);
    prev=seq;
  }
  return batch;
}

// Usually only a stat is needed. On restart or after a failed append, scan
// bounded chunks, accepting only whole, strictly increasing journal records.
// A torn final line can be retried. Never truncate an unrelated file.
async function readIndex(file,stat) {
  check(stat.size>0 && stat.size<=maxBytes);
  let through=0, rows=0, at=0, pos=0, tail=Buffer.alloc(0);
  const chunk=Buffer.allocUnsafe(64*1024);
  while(pos<stat.size) {
    const {bytesRead}=await file.read(chunk,0,Math.min(chunk.length,stat.size-pos),pos);
    check(bytesRead>0);
    pos+=bytesRead;
    const buffer=Buffer.concat([tail,chunk.subarray(0,bytesRead)]);
    let start=0, end;
    while((end=buffer.indexOf(10,start))!==-1) {
      check(end-start<=maxLine);
      const line=JSON.parse(buffer.toString('utf8',start,end));
      check(line?.schema===schema && validVersion(line.version) && counter(line.at) &&
        counter(line.event?.seq) && line.event.seq>through && ++rows<=maxRows);
      through=line.event.seq;
      at=line.at;
      start=end+1;
    }
    tail=buffer.subarray(start);
    check(tail.length<=maxLine);
  }
  if(tail.length) {
    const prefix='{"schema":"studio-action-v1",';
    const fragment=tail.toString('utf8');
    check(fragment.startsWith(prefix) || rows>0 && prefix.startsWith(fragment));
  }
  return {through,rows,at,size:stat.size-tail.length};
}

export function createStudioJournal({directory,version,now=Date.now,normalize}={}) {
  check(typeof directory==='string' && isAbsolute(directory) && resolve(directory)!==sep &&
    validVersion(version) && typeof normalize==='function' && typeof now==='function');
  const dir=process.platform==='darwin'
    ? resolve(directory).replace(/^\/(tmp|var)(?=\/)/u,'/private/$1') : resolve(directory);
  const clock=()=>{const t=now();check(counter(t));return t;};
  const cache=new Map(), deleting=new Map(), tombstones=new Map();
  const erased=(owner,name)=>revoked.get(owner)===dir || tombstones.has(name);
  let pending=0, closed=false, lastSweep=-Infinity, tail=Promise.resolve(), sweeping;

  // One FIFO serializes append, retry, cleanup and deletion. Errors are
  // observable to this endpoint only, never copied to the voice error log.
  function enqueue(task) {
    tail=tail.then(task).catch(()=>failure('unavailable'));
    return tail;
  }
  function remember(name,stat,index) {
    cache.delete(name);
    if(cache.size>=128)cache.delete(cache.keys().next().value);
    cache.set(name,{stat,index});
  }
  function block(name,at) {
    if(tombstones.size>=4096)tombstones.delete(tombstones.keys().next().value);
    tombstones.set(name,at);
  }

  async function access(name,create,work) {
    const path=join(dir,name);
    const found=await inspect(path);
    if(!found && !create)return;
    if(found)check(regular(found));
    const flags=fs.O_NOFOLLOW|fs.O_NONBLOCK|(create?fs.O_RDWR|fs.O_APPEND:fs.O_RDONLY)|
      (found?0:fs.O_CREAT|fs.O_EXCL);
    const file=await open(path,flags,0o600);
    try {
      const stat=await file.stat();
      check(regular(stat) && (!found || sameFile(found,stat)));
      const prior=cache.get(name);
      const unchanged=prior && sameFile(prior.stat,stat) && prior.stat.size===stat.size &&
        prior.stat.ctimeMs===stat.ctimeMs;
      const index=!found ? {through:0,rows:0,at:0,size:0} :
        unchanged ? prior.index : await readIndex(file,stat);
      remember(name,stat,index);
      const drop=async()=>{
        const ref=await lstat(path);
        check(regular(ref) && sameFile(stat,ref));
        await unlink(path);
        cache.delete(name);
      };
      return await work({file,stat,index,drop});
    } catch(error) {
      cache.delete(name);
      // A failed first write (for example ENOSPC) must not leave an
      // unidentifiable empty file which would also reject the next retry.
      if(!found)try {
        const [ours,ref]=await Promise.all([file.stat(),lstat(path)]);
        if(regular(ref) && sameFile(ours,ref) && ref.size===0)await unlink(path);
      } catch {}
      throw error;
    } finally {
      await file.close();
    }
  }

  async function clean(at) {
    await privateDirectory(dir);
    let count=0, failed=false;
    for(const [name,t] of tombstones)if(at-t>=ttl)tombstones.delete(name);
    for await(const entry of await opendir(dir)) {
      if(!entry.isFile() || !filePattern.test(entry.name))continue;
      // An unrelated or unsafe entry cannot prevent cleanup of other calls.
      await access(entry.name,false,async({index,drop})=>{
        if(index.rows && at-index.at>=ttl) {
          try { await drop(); } catch { failed=true;return; }
          block(entry.name,at);
          count++;
        }
      }).catch(()=>{});
    }
    lastSweep=at;
    return failed ? failure('unavailable') : {ok:true,removed:count};
  }

  async function sweep() {
    if(closed)return failure('closed');
    if(!sweeping)sweeping=enqueue(()=>clean(clock())).finally(()=>{sweeping=null;});
    return sweeping;
  }

  async function write(request) {
    const {owner,events}=request??{};
    if(closed)return failure('closed');
    const name=nameOf(owner);
    if(!name)return failure('invalid');
    if(erased(owner,name))return failure('erased');
    if(pending>=64)return failure('busy');
    let batch;
    try { batch=prepare(events,normalize,owner.voiceSessionId); }
    catch { return failure('invalid'); }
    pending++;
    return enqueue(async()=>{
      if(erased(owner,name))return failure('erased');
      const at=clock();
      if(at-lastSweep>=interval)await clean(at);
      else await privateDirectory(dir);
      if(erased(owner,name))return failure('erased');
      return access(name,true,async({file,stat,index,drop})=>{
        if(index.rows && at-index.at>=ttl) {
          await drop();
          block(name,at);
          return failure('erased');
        }
        // 'through' is a high-water mark, not a contiguous count. Send
        // batches serially. A lower sequence can never backfill a gap.
        const fresh=batch.filter(e=>e.seq>index.through);
        if(index.rows+fresh.length>maxRows)return failure('quota');
        const data=Buffer.from(fresh.map(event=>JSON.stringify({schema,version,at,event})+'\n').join(''));
        if(index.size+data.length>maxBytes)return failure('quota');
        if(stat.size>index.size)await file.truncate(index.size);
        if(!fresh.length) {
          // The preceding append may have made it to disk but failed its
          // sync barrier. A retry can acknowledge only durable records.
          await file.datasync();
          return {ok:true,through:index.through};
        }
        await file.writeFile(data);
        await file.datasync();
        const saved=await file.stat();
        check(regular(saved) && saved.size===index.size+data.length);
        const through=fresh.at(-1).seq;
        remember(name,saved,{through,rows:index.rows+fresh.length,at,size:saved.size});
        return {ok:true,through};
      });
    }).finally(()=>{pending--;});
  }

  async function erase(request) {
    const owner=request?.owner;
    if(closed)return failure('closed');
    const name=nameOf(owner);
    if(!name)return failure('invalid');
    if(deleting.has(name)){revoked.set(owner,dir);return deleting.get(name);}
    if(deleting.size>=8)return failure('busy');
    // Stop pending and late batches immediately. Keep no marker file. Voice
    // discards its authenticated owner registry when this service exits.
    revoked.set(owner,dir);
    try { block(name,clock()); } catch { return failure('unavailable'); }
    const result=enqueue(async()=>{
      await privateDirectory(dir);
      await access(name,false,({drop})=>drop());
      return {ok:true};
    }).finally(()=>deleting.delete(name));
    deleting.set(name,result);
    return result;
  }

  void sweep();
  const timer=setInterval(()=>{void sweep();},interval);
  timer.unref?.();
  async function close() {
    closed=true;
    clearInterval(timer);
    await tail;
    cache.clear();
    tombstones.clear();
    return {ok:true};
  }
  return {write,erase,close,sweep};
}
