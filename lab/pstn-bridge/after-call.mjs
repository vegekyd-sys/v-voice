// One-shot, read-only side of the handoff. Call on the audio host with only
// a fresh correlation ID. Routing, summarization and delivery stay on Voice.
import {watch} from 'node:fs';
import {readCalls,readMessages} from '../../lib/voice-calls.mjs';

export function afterCall(directory,ref,{since=Date.now()-60000,timeout=900000}={}){
  if(!/^[a-f0-9-]{36}$/u.test(ref))throw Error('missing phone correlation');
  return new Promise((resolve,reject)=>{
    let busy=false,dirty=false,timer,done=false;
    const watcher=watch(directory,scan);
    const finish=(err,result)=>{done=true;watcher.close();clearTimeout(timer);err?reject(err):resolve(result);};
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
