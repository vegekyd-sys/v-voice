// One-shot, read-only side of the handoff. Call on the audio host with only
// a fresh correlation ID. Routing, summarization and delivery stay on Voice.
import {watch} from 'node:fs';
import {readCalls,readMessages} from '../../lib/voice-calls.mjs';

export function afterCall(directory,ref,{since=Date.now()-60000,timeout=900000,signal}={}){
  if(!/^[a-f0-9-]{36}$/u.test(ref))throw Error('missing phone correlation');
  signal?.throwIfAborted();
  // Fail before reporting readiness if the transcript sink is unavailable.
  const watcher=watch(directory);
  return new Promise((resolve,reject)=>{
    let busy=false,dirty=false,timer,done=false;
    watcher.on('change',scan);
    const finish=(err,result)=>{if(done)return;done=true;signal?.removeEventListener('abort',abort);watcher.close();clearTimeout(timer);err?reject(err):resolve(result);};
    const abort=()=>finish(Error('phone order cancelled'));
    signal?.addEventListener('abort',abort,{once:true});
    watcher.on('error',finish);
    timer=setTimeout(()=>finish(Error('no completed call')),timeout);
    async function scan(){
      if(done)return;
      if(busy){dirty=true;return;}
      busy=true;
      try{
        const calls=(await readCalls({directory,since})).filter(c=>c.reportRef===ref);
        if(calls.length>1)throw Error('ambiguous call');
        const [c]=calls;
        if(c?.ended){
          const data=await readMessages({directory,since,voiceSessionId:c.voiceSessionId,sessionKey:c.sessionKey,limit:10000});
          finish(null,data);
        }
      }catch(e){finish(e);}
      finally{busy=false;if(dirty&&!done){dirty=false;void scan();}}
    }
    void scan();
  });
}
