import {readFileSync} from 'node:fs';
import {ledger} from './ledger.mjs';
import {voiceService} from './service.mjs';
import {nexusRoute} from './nexus.mjs';
import {createUltraSpeech} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';
import {VolcAsrStream} from '../lab/volc-speaker/volc-asr.mjs';

process.umask(0o077);
const env=process.env;
const config=JSON.parse(readFileSync(env.VOICE_CLOUD_CONFIG));
const accounts=new Map();
for(const {sha256,tenant,rates={}} of config.accounts){
  if (!/^[a-f0-9]{64}$/.test(sha256)||accounts.has(sha256)||!/^[a-z0-9_-]{1,64}$/i.test(tenant)) throw Error('Invalid account');
  accounts.set(sha256,{tenant,rates});
}
const db=ledger(config.db);
const [action,tenant,receipt,amount]=process.argv.slice(2);
if (action==='credit'||action==='statement') {
  if (![...accounts.values()].some(a=>a.tenant===tenant)) throw Error('Unknown tenant');
  if (action==='credit') db.credit(tenant,receipt,Number(amount));
  console.log(JSON.stringify({tenant,trial:true,balance:db.balance(tenant),entries:db.recent(tenant)}));
  db.close();
} else if (action==='serve') {
  const route=nexusRoute(env);
  const speak=createUltraSpeech({apiKey:env.VOLCENGINE_REALTIME_API_KEY});
  if (!route||!speak||!env.VOLCENGINE_ASR_API_KEY) throw Error('Ultra credentials missing');
  voiceService({tls:{cert:readFileSync(config.cert),key:readFileSync(config.key)},ledger:db,accounts,
    providers:{chat:route.chat,speak,createAsr:opts=>new VolcAsrStream({...opts,apiKey:env.VOLCENGINE_ASR_API_KEY})}
  }).listen(config.port,config.host??'127.0.0.1',()=>console.log('Voice Cloud candidate ready',route.model));
} else throw Error('Use serve, credit or statement');
