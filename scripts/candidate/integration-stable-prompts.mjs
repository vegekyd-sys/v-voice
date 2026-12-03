// Offline comparison of the actual adapter inputs for stable models. No provider connection.
import {EventEmitter} from 'node:events';
import {writeFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import crypto, {createHash} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [baseRoot,headRoot,output]=process.argv.slice(2);
if (!baseRoot||!headRoot||!output) throw Error('Usage: integration-stable-prompts.mjs <main tree> <candidate tree> <output>');
const sha=value=>createHash('sha256').update(value).digest('hex');
const OriginalDate=Date;
const fixed=OriginalDate.parse('2026-12-03T12:00:00Z');
globalThis.Date=class extends OriginalDate {
  constructor(...args) { super(...(args.length?args:[fixed])); }
  static now() { return fixed; }
};
let ids=0;
crypto.randomUUID=()=> '00000000-0000-4000-8000-'+String(++ids).padStart(12,'0');
syncBuiltinESMExports();
const importFrom=(root,file)=>import(pathToFileURL(resolve(root,file)));
async function capture(root) {
  ids=0;
  const {createDirectVoiceService}=await importFrom(root,'lab/realtime-direct-tools/session.mjs');
  const {SeeduplexRealtimeVoiceBridge}=await importFrom(root,'lab/seeduplex-realtime-provider.mjs');
  const {GptLiveBridge,gptLiveDelegationPolicy,gptLiveInitialItems}=await importFrom(root,'lab/realtime-direct-tools/gpt-live-provider.mjs');
  const outputs={};
  for (const model of ['seeduplex','gpt-live-11']) {
    const Adapter=model==='seeduplex'?SeeduplexRealtimeVoiceBridge:GptLiveBridge;
    const connect=Adapter.prototype.connect;
    for (const mode of ['owner','guest']) {
      const key=model+'/'+mode;
      Adapter.prototype.connect=async function () {
        const {instructions,tools}=this.request;
        const notes=this.notes??'';
        const initial=model==='gpt-live-11'
          ? gptLiveInitialItems([instructions,gptLiveDelegationPolicy(new Set(tools.map(t=>t.name)))].join('\n'))
          : [];
        outputs[key]={instructions,tools,notes,initial};
        this.ready=true;
      };
      const catalog=['memory_search','web_search','web_fetch','exec','process'].map(id=>({id,description:'Synthetic '+id}));
      const gateway={request:async method=>method==='tools.catalog'?{groups:[{tools:catalog}]}:{}};
      const service=createDirectVoiceService({
        gateway,wsModule:{WebSocket:class{},WebSocketServer:class {close(){}}},
        apiKeys:{seeduplex:'fixture'},gptLive:{resolveAuth:async()=>{throw Error('Provider access forbidden');},loadMedia:async()=>({})},
        loadContext:async()=>'',lesson:{available:true,audience:'all'},
        mediaCli:{forCall:async()=>({execute:async()=>{throw Error('Paid tools forbidden');}})},
      });
      try {
        const call=await service.reserve({model,sessionKey:'agent:makaron:explicit:integration-fixture',ownerMedia:mode==='owner',unidentified:mode==='guest'});
        const client=new EventEmitter();
        client.readyState=1;
        client.send=()=>{};
        client.close=()=>{client.readyState=3;client.emit('close');};
        service.attach(call.voiceSessionId,call.relayTicket,client);
        for(let i=0;i<100&&!outputs[key];i++) await sleep(10);
        if(!outputs[key]) throw Error('No actual adapter inputs for '+key);
      } finally { await service.dispose(); }
    }
    Adapter.prototype.connect=connect;
  }
  return outputs;
}
const [before,after]=[await capture(baseRoot),await capture(headRoot)];
const evidence={};
for(const key of Object.keys(before)) {
  evidence[key]=Object.fromEntries(Object.keys(before[key]).map(field=>{
    const a=Buffer.from(JSON.stringify(before[key][field]));
    const b=Buffer.from(JSON.stringify(after[key][field]));
    return [field,{match:a.equals(b),baseBytes:a.length,headBytes:b.length,baseSha256:sha(a),headSha256:sha(b)}];
  }));
}
const passed=Object.values(evidence).every(row=>Object.values(row).every(field=>field.match));
await writeFile(output,JSON.stringify({passed,evidence},null,2)+'\n');
console.log(JSON.stringify({passed,scenarios:Object.keys(evidence)}));
process.exitCode=passed?0:1;
