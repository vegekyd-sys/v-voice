import {readFileSync} from 'node:fs';
import {ledger} from './ledger.mjs';
import {voiceService} from './service.mjs';
import {nexusRoute} from './nexus.mjs';
import {boardProviders} from './board.mjs';
import {nativeProviders} from './realtime.mjs';
import {adminServer} from './admin.mjs';
import {imageSearch,offered} from './http.mjs';
import {reactionProvider} from './reactions.mjs';
import {createUltraSpeech} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';
import {VolcAsrStream} from '../lab/volc-speaker/volc-asr.mjs';

process.umask(0o077);
const env=process.env;
const config=JSON.parse(readFileSync(env.VOICE_CLOUD_CONFIG));
const db=ledger(config.db,{trial:config.trial??true});
for(const account of config.accounts??[])db.bootstrap(account);
const [action,tenant,receipt,amount]=process.argv.slice(2);
if (action==='credit'||action==='statement') {
  if (!db.profile(tenant)) throw Error('Unknown tenant');
  if (action==='credit') db.credit(tenant,receipt,Number(amount));
  console.log(JSON.stringify({tenant,trial:db.trial,balance:db.balance(tenant),entries:db.recent(tenant)}));
  db.close();
} else if (action==='serve') {
  const route=nexusRoute(env);
  const speak=createUltraSpeech({apiKey:env.VOLCENGINE_REALTIME_API_KEY});
  if (!speak||!env.VOLCENGINE_ASR_API_KEY) throw Error('Ultra credentials missing');
  const providers={
    ultraModel:route.model,chat:route.chat,speak,createAsr:opts=>new VolcAsrStream({...opts,apiKey:env.VOLCENGINE_ASR_API_KEY}),
    ...boardProviders(env.VOICE_CLOUD_DEEPSEEK_KEY),
    native:nativeProviders(env),search:imageSearch(env.VOICE_BOARD_BRAVE_KEY),
    reactions:reactionProvider(env.VOICE_CLOUD_REACTION_KEY),
  };
  const service=voiceService({tls:{cert:readFileSync(config.cert),key:readFileSync(config.key)},ledger:db,providers});
  service.listen(config.port,config.host??'127.0.0.1',()=>{
    // Bind the exclusive service port before recovering abandoned reservations.
    db.recover();
    if(config.adminSocket){
      if(!config.adminSocket.startsWith('/'))throw Error('Expected an absolute private socket path');
      const admin=adminServer({ledger:db,services:offered(providers),port:config.adminPort,defaults:config.defaultRates});
      admin.listen(config.adminSocket);
    }
    console.log('Voice Cloud ready',route.model,offered(providers));
  });
} else throw Error('Use serve, credit or statement');
