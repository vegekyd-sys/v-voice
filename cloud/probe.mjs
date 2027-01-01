// Send only synthetic 20 ms mono packets. Never opens a call or contacts upstream providers.
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {cloudConnection} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {audioFrame,readAudio} from '../lab/realtime-direct-tools/cloud-wire.mjs';

const sample=n=>{const b=Buffer.alloc(960); b.writeUInt32BE(n); return b;};
const summary=a=>{
  const sorted=a.slice().sort((a,b)=>a-b);
  const p=q=>Math.round(sorted[Math.ceil(q*a.length)-1]*1000)/1000;
  return {count:a.length,p50:p(.5),p95:p(.95),max:p(1)};
};
const dial=cloudConnection(process.env);
const start=performance.now();
const ws=dial(true);
await once(ws,'open');
const setupMs=Math.round(performance.now()-start);
// A trial edge can accept local TLS while upstream TLS is still warming.
// Compare the first full round trip from construction, then 150 frames
// from the same ready state on each path. Never discard setup latency.
const first=sample(0xffffffff);
const echoed=once(ws,'message',{signal:AbortSignal.timeout(9000)});
ws.send(first);
if(!readAudio((await echoed)[0])[0].equals(first))throw Error('First packet mismatch');
const firstRoundTripMs=Math.round((performance.now()-start)*1000)/1000;
const sent=[],remote=[],local=[];
const done=new Promise((resolve,reject)=>{
  ws.on('message',data=>{
    const [pcm]=readAudio(data);
    if(!pcm.equals(sample(remote.length))) return reject(Error('Packet mismatch'));
    remote.push(performance.now()-sent[remote.length]);
    if(remote.length===150)resolve();
  });
  ws.on('close',()=>reject(Error('Missing frames')));
  ws.on('error',reject);
});
const timeout=setTimeout(()=>ws.terminate(),12000);
try {
  await Promise.all([done,(async()=>{
    for(let i=0;i<150;i++){
      const pcm=sample(i), tick=performance.now();
      readAudio(audioFrame(pcm,{responseId:'probe'}));
      local.push(performance.now()-tick);
      sent.push(performance.now());
      ws.send(pcm);
      await delay(20);
    }
  })()]);
  console.log(JSON.stringify({setupMs,firstRoundTripMs,localCodecMs:summary(local),remoteRoundTripMs:summary(remote)}));
} finally {clearTimeout(timeout);ws.close();}
