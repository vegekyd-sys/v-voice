// One private, authenticated bidirectional pipe (e.g. existing SSH process)
// per order. Never publish an HTTP tool endpoint or a Gateway on the audio host.
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {receiveOrder} from './report-order.mjs';
const send=(output,message)=>output.write(JSON.stringify(message)+'\n');
const denied={ok:false,reason:'not-available'};

export async function receiveRemote(child,order,{ready,consult,signal}){
  const lines=createInterface({input:child.stdout});
  const stop=()=>{lines.close();child.stdin.end();};
  signal.throwIfAborted();
  signal.addEventListener('abort',stop,{once:true});
  child.once('error',stop);
  child.stdin.on('error',stop);
  let armed=false;
  try{
    send(child.stdin,order);
    for await(const line of lines){
      const msg=JSON.parse(line);
      if(msg.ref!==order.ref||signal.aborted)throw Error('Mismatched order');
      if(msg.type==='ready'&&!armed){await ready();armed=true;continue;}
      if(armed&&msg.type==='consult'&&order.labels.includes(msg.label)){
        const result=await consult(msg.label);
        if(!signal.aborted)send(child.stdin,{id:msg.id,result});
        continue;
      }
      if(armed&&msg.type==='report')return msg.data;
      throw Error('Invalid audio response');
    }
    throw Error('Phone listener disconnected');
  }finally{signal.removeEventListener('abort',stop);stop();}
}

export async function serveOrder(input,output,env) {
  const life=new AbortController(),pending=new Map();
  const lines=createInterface({input});
  const abort=()=>life.abort();
  lines.once('close',abort);
  output.on('error',abort);
  const it=lines[Symbol.asyncIterator]();
  try{
    const order=JSON.parse((await it.next()).value);
    const {ref}=order;
    const replies=(async()=>{
      for await(const line of it){
        const {id,result}=JSON.parse(line);
        pending.get(id)?.(result);
        pending.delete(id);
      }
    })();
    replies.catch(abort);
    const data=await receiveOrder(order,env,{
      signal:life.signal,ready:()=>send(output,{type:'ready',ref}),
      consult:label=>new Promise(resolve=>{
        const id=randomUUID();
        const timer=setTimeout(()=>{pending.delete(id);resolve(denied);},15500);
        pending.set(id,result=>{clearTimeout(timer);resolve(result);});
        send(output,{type:'consult',ref,label,id});
      })
    });
    send(output,{type:'report',ref,data});
  }finally{
    for(const done of pending.values())done(denied);
    lines.close();
  }
}

// Send to a trusted Mac launcher in a GUI session. Only the authenticated
// child pipe carries the permit. Never return its stderr or echo the input.
export async function dialViaPipe(child,permit){
  const exit=new Promise((resolve,reject)=>{
    child.once('error',()=>reject(Error('Mac launcher unavailable')));
    child.stdin.once('error',()=>reject(Error('Mac permit delivery failed')));
    child.once('close',code=>code===0?resolve():reject(Error('Mac call failed')));
  });
  let output='';
  child.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
  child.stdin.end(JSON.stringify(permit));
  await exit;
  try{return JSON.parse(output);}catch{throw Error('Missing Mac outcome');}
}
