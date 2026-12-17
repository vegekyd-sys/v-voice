import {createBackendDelegation} from '../realtime-direct-tools/backend.mjs';
import {randomUUID} from 'node:crypto';
// Runs on the trusted host, never on the callee-facing Voice server. The
// backend builds a fresh plan per delegation. Only labels and short, reviewed
// facts cross the call boundary. No raw search hit is a speakable result.
const denied = Object.freeze({ok:false,reason:'not-available'});
const valid = text => typeof text==='string' && text.trim() && text.length<=1200;

export function ownerTools(plan, {ownerGateway,ownerSessionKey,researchGateway,ref,expires,checkAccess}) {
  const entries=new Map(), life=new AbortController();
  for(const {label,tool,query,read,share,prepare=false} of plan) {
    if(!valid(label)||label.length>100||entries.has(label)||typeof share!=='function')
      throw Error('Expected distinct, shareable labels and an output policy');
    let lookup;
    if(tool==='memory_search'||tool==='web_search'){
      if(!valid(query)||!ownerGateway||!ownerSessionKey)throw Error('Missing owner lookup scope');
      lookup=async signal=>{
        const args=tool==='memory_search'?{query,corpus:'memory'}:{query};
        const result=await ownerGateway.request('tools.invoke',{
          agentId:'makaron',sessionKey:ownerSessionKey,name:tool,args
        },{timeoutMs:15000});
        if(signal.aborted||result?.ok!==true||result.output?.isError)throw Error('Lookup unavailable');
        const content=result.output?.content;
        const body=result.output?.details??(content?.length===1&&content[0].type==='text'?content[0].text:result.output);
        const data=typeof body==='string'?JSON.parse(body):body;
        if(data?.disabled||data?.stale||data?.warning||!Array.isArray(data?.results))throw Error('No verified results');
        return data.results;
      };
    } else if(tool==='research') {
      // The operator supplies a separately scoped read-only task transport.
      // Never fall back to a personal agent at the request of the voice model.
      if(!researchGateway||researchGateway===ownerGateway||!ownerSessionKey||!ref||!valid(query))
        throw Error('Missing scoped research transport');
      const backend=createBackendDelegation({gateway:researchGateway,sessionKey:ownerSessionKey,ownerId:ref,outboundPhase:'research'});
      let task;
      lookup=signal=>task??=backend.run({question:query,callId:randomUUID(),signal}).then(r=>r.result);
    } else if(tool==='read'&&typeof read==='function') {
      // Bound read-only adapter, e.g. the project's task tracker. The phone
      // cannot supply its arguments or invoke an arbitrary Gateway method.
      lookup=read;
    } else throw Error('Unknown phone lookup');
    entries.set(label,{lookup,share,prepare});
  }
  const live=()=>!life.signal.aborted&&Date.now()<expires;
  async function consult(label) {
    const entry=entries.get(label);
    if(!entry||!live())return denied;
    // A single in-flight request per subject. Share only a short answer
    // explicitly declassified for both this callee and the originating chat.
    if(!entry.pending){
      entry.pending=(async()=>{
        const signal=AbortSignal.any([life.signal,AbortSignal.timeout(15000)]);
        const stop=new Promise(resolve=>signal.addEventListener('abort',()=>resolve(denied),{once:true}));
        const run=async()=>{
          await checkAccess();
          if(!live()||signal.aborted)return denied;
          const rows=await entry.lookup(signal);
          if(!live()||signal.aborted)return denied;
          const fact=await entry.share(rows);
          await checkAccess();
          return live()&&!signal.aborted&&valid(fact)?{ok:true,fact:fact.trim()}:denied;
        };
        return Promise.race([run(),stop]).catch(()=>denied);
      })().finally(()=>{entry.pending=null;});
    }
    return entry.pending;
  }
  return {
    labels:[...entries.keys()],consult,
    async prepare(){
      const selected=[...entries].filter(([,e])=>e.prepare);
      const facts=await Promise.all(selected.map(async ([label])=>{
        const result=await consult(label);
        return result.ok?{label,fact:result.fact}:null;
      }));
      return facts.filter(Boolean);
    },
    close:()=>life.abort(),
  };
}
