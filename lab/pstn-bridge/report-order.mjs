// Audio-host half. No Feishu account, gateway or summary secrets on this host.
import {afterCall} from './after-call.mjs';
import {phoneBrief} from './phone-goal.mjs';
import {readFile,mkdir,writeFile,mkdtemp,rmdir,unlink} from 'node:fs/promises';
import {readFileSync,renameSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {createServer,createConnection} from 'node:net';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {validRef} from './dial-permit.mjs';

const denied={ok:false,reason:'not-available'};
function lookup(path,label,signal){
  if(signal.aborted)return Promise.resolve(denied);
  return new Promise(resolve=>{
    const socket=createConnection({path,signal,allowHalfOpen:true});
    let body='';
    socket.setTimeout(16000,()=>socket.destroy());
    socket.on('error',()=>resolve(denied));
    socket.once('close',()=>resolve(denied));
    socket.once('connect',()=>socket.end(JSON.stringify(label)));
    socket.setEncoding('utf8').on('data',chunk=>{body+=chunk;if(body.length>10000)socket.destroy();});
    socket.on('end',()=>{
      try{resolve(JSON.parse(body));}catch{resolve(denied);}
    });
  });
}

// A warm connection can be replaced before pickup. Only the answered leg
// consumes the order, even if another process has already read the same file.
export function readPhoneOrder(dir,ref) {
  if(!validRef(ref))throw Error('Invalid reference');
  const file=join(dir,ref+'.json');
  const {path,labels,facts,...order}=JSON.parse(readFileSync(file,'utf8'));
  let claimed=false;
  const backend=path?{labels,facts,consult:(label,signal)=>
    claimed&&Date.now()<order.expires&&labels.includes(label)?lookup(path,label,signal):denied}:null;
  return {...order,backend,claim(){
    renameSync(file,file+'.answered');
    claimed=true;
  }};
}

// The order listener and the running Voice server are separate processes.
// A per-order socket in a 0700 directory exposes only the approved topics.
export async function receiveOrder({ref,sessionKey,brief,labels=[],facts=[],expires},env,{ready,consult,signal}){
  if(!validRef(ref)||!Number.isSafeInteger(expires)||expires<=Date.now())throw Error('Invalid order');
  const devices=JSON.parse(await readFile(env.VOICE_DEVICES_FILE,'utf8'));
  const [device]=devices;
  if(devices.length!==1||device.outboundOnly!==true||device.model!=='ultra'||device.disabled||device.robot||device.camera||device.mac||
     device.multiSpeaker||device.reservationRehearsal||(device.models&&(device.models.length!==1||device.models[0]!=='ultra')))
    throw Error('Not a dedicated phone');
  const dir=join(dirname(env.VOICE_DEVICES_FILE),'phone-orders');
  await mkdir(dir,{mode:0o700,recursive:true});
  const file=join(dir,ref+'.json');
  const order={deviceId:device.id,sessionKey,brief:phoneBrief(brief),expires};
  const life=new AbortController();
  const active=signal?AbortSignal.any([signal,life.signal]):life.signal;
  let server,root,written=false,watching;
  const sockets=new Set();
  try {
    if(labels.length){
      root=await mkdtemp(join(tmpdir(),'v-call-'));
      const path=join(root,'lookup');
      server=createServer({allowHalfOpen:true},socket=>{
        sockets.add(socket);
        socket.once('close',()=>sockets.delete(socket));
        socket.on('error',()=>socket.destroy());
        socket.setTimeout(16000,()=>socket.destroy());
        let input='';
        socket.setEncoding('utf8').on('data',chunk=>{input+=chunk;if(input.length>1000)socket.destroy();});
        socket.on('end',async()=>{
          let result=denied;
          try {
            const label=JSON.parse(input);
            if(!active.aborted&&labels.includes(label)&&Date.now()<expires)result=await consult(label);
          }catch{}
          if(!socket.destroyed)socket.end(JSON.stringify(result));
        });
      });
      server.listen(path);
      await once(server,'listening');
      Object.assign(order,{path,labels,facts});
    }
    active.throwIfAborted();
    await writeFile(file,JSON.stringify(order),{mode:0o600,flag:'wx'});
    written=true;
    watching=afterCall(env.RTC_H5_TRANSCRIPT_DIR,ref,{signal:active});
    watching.catch(()=>{});
    active.throwIfAborted();
    await ready();
    return await watching;
  }finally{
    life.abort();
    for(const socket of sockets)socket.destroy();
    server?.close();
    if(root)await rmdir(root).catch(()=>{});
    if(written)for(const path of [file,file+'.answered'])await unlink(path).catch(e=>{if(e.code!=='ENOENT')throw e;});
  }
}
