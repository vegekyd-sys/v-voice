// A server-provisioned, per-call opt-in. No identity, key, transcript or
// voice vector in the file. Only a live socket can start its own recording.
import {createWriteStream, lstatSync, realpathSync, readdirSync, unlinkSync, statfsSync} from 'node:fs';
import {open, rename, unlink} from 'node:fs/promises';
import {finished} from 'node:stream/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

// Old pages promise 24 hours. Their files and abandoned .part writes still
// expire. A successful opt-in on a new page commits to *.kept.vrec, outside
// the sweep pattern even if the service is rolled back.
const lifetime = 86400000;
const filePattern = /^(\d{13})-[a-f0-9-]{36}\.vrec(?:\.part)?$/;
const magic = Buffer.from('VREC01\r\n');
const types = ['mic16', 'v24', 'playing', 'quiet'];
const maxFrame = 2*1024*1024;
function space(dir) {
  try { const s=statfsSync(dir); return s.bavail*s.bsize > 2*1024**3; }
  catch { return false; }
}

export function privateLab(root,{clock=Date.now,elapsed=()=>performance.now(),available=space}={}) {
  if (!root) return null;
  const dir=join(root,'replay-lab');
  let active=null, closed=false;
  function sweep() {
    try {
      const st=lstatSync(dir);
      if (!st.isDirectory() || realpathSync(dir)!==dir || st.uid!==process.getuid() || (st.mode & 0o777)!==0o700) return false;
      for (const name of readdirSync(dir)) {
        const match=filePattern.exec(name);
        if (!match || name===active?.name) continue;
        const path=join(dir,name);
        if (clock()-Math.max(Number(match[1]),lstatSync(path).mtimeMs)>=lifetime) unlinkSync(path);
      }
      return true;
    } catch { return false; }
  }
  if (!sweep()) return null;
  const cleanup=setInterval(()=>{
    if ((!sweep() || !available(dir)) && active) void active.stop(true);
  },60000);
  cleanup.unref();
  return {
    get busy(){return !!active;},
    dispose(){closed=true;clearInterval(cleanup);return active?.stop();},
    start(notify,{keep=false}={}) {
      if (closed || active || !sweep() || !available(dir)) return null;
      const stem=clock()+'-'+randomUUID();
      const name=stem+'.vrec.part', path=join(dir,name);
      const saved=join(dir,stem+(keep===true?'.kept.vrec':'.vrec'));
      const file=createWriteStream(path,{mode:0o600,flags:'wx'});
      const start=elapsed();
      let done, sound=false, failed=false, opened=false;
      const signal=status=>{try{notify(status);}catch{}};
      file.once('open',()=>{opened=true;});
      const flushed=finished(file).catch(()=>{ failed=true; stop(true); });
      file.write(magic);
      function stop(error=false) {
        if (done) return done;
        failed ||= error;
        done=(async()=>{
          file.end();
          await flushed;
          let status='error';
          try {
            if (!failed && sound) {
              await rename(path,saved);
              status='saved';
            } else if (!failed) status='empty';
          } catch { /* Never claim a partial file was saved. */ }
          if (opened && status!=='saved') await unlink(path).catch(()=>{});
          active=null;
          signal(status);
        })();
        signal('saving');
        return done;
      }
      active={name,stop};
      return {stop:()=>stop(),write(type,data=Buffer.alloc(0)){
        if (done) return;
        const ms=Math.floor(elapsed()-start), index=types.indexOf(type);
        // A slow or full disk must never stall the call or turn into an
        // unbounded in-memory queue. Fail explicitly, never truncate silently.
        if (index<0 || ms<0 || ms>0xffffffff || data.length>maxFrame || data.length%2 ||
            file.writableLength>4*1024*1024) { stop(true); return; }
        const frame=Buffer.allocUnsafe(9+data.length);
        frame[0]=index;
        frame.writeUInt32LE(ms,1);
        frame.writeUInt32LE(data.length,5);
        frame.set(data,9);
        file.write(frame);
        if (data.length) sound=true;
      }};
    }
  };
}

function header(bytes,last) {
  if (bytes.length<9) throw Error('Invalid frame');
  const type=types[bytes[0]],ms=bytes.readUInt32LE(1),n=bytes.readUInt32LE(5);
  if (!type || ms<last || n>maxFrame || n%2 || (n && !['mic16','v24'].includes(type))) throw Error('Invalid frame');
  return {type,ms,n};
}

export function* readTake(bytes) {
  if (!bytes.subarray(0,magic.length).equals(magic)) throw Error('Invalid sample');
  let last=0;
  for(let i=magic.length;i<bytes.length;){
    const {type,ms,n}=header(bytes.subarray(i),last);
    i+=9;
    if (i+n>bytes.length) throw Error('Invalid frame');
    yield {type,ms,data:bytes.subarray(i,i+n)};
    i+=n;
    last=ms;
  }
}

// Use a bounded read window even for hour-long recordings. Same format
// as the original 3-minute samples. Never open an unfinished .part file.
export async function* streamTake(path) {
  if (String(path).endsWith('.part')) throw Error('Recording in progress');
  const file=await open(path,'r');
  let last=0, pending=Buffer.alloc(0), first=true;
  try {
    for await (const chunk of file.createReadStream({autoClose:false})) {
      const bytes=pending.length?Buffer.concat([pending,chunk]):chunk;
      let i=0;
      if (first && bytes.length>=magic.length) {
        if (!bytes.subarray(0,magic.length).equals(magic)) throw Error('Invalid sample');
        first=false;
        i=magic.length;
      }
      while (bytes.length-i>=9) {
        const {type,ms,n}=header(bytes.subarray(i),last);
        if (bytes.length-i<9+n) break;
        yield {type,ms,data:bytes.subarray(i+9,i+9+n)};
        i+=9+n;
        last=ms;
      }
      pending=bytes.subarray(i);
    }
    if (first || pending.length) throw Error('Invalid frame');
  } finally { await file.close(); }
}
