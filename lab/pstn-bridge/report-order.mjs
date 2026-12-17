// Audio-host half. No Feishu account, gateway or summary secrets on this host.
import {afterCall} from './after-call.mjs';
import {phoneBrief} from './phone-goal.mjs';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {readFileSync,renameSync} from 'node:fs';
import {join,dirname} from 'node:path';

// A warm connection can be replaced before pickup. Only the answered leg
// consumes the order, even if another process has already read the same file.
export function readPhoneOrder(dir,ref) {
  if (typeof ref !== 'string' || !/^[a-f0-9-]{36}$/u.test(ref)) throw Error('Invalid reference');
  const file = join(dir, ref+'.json');
  const order = JSON.parse(readFileSync(file,'utf8'));
  return {...order,claim:()=>renameSync(file,file+'.answered')};
}

export async function receiveOrder({ref,sessionKey,brief},env,ready){
  if(!/^[a-f0-9-]{36}$/u.test(ref))throw Error('invalid reference');
  const devices=JSON.parse(await readFile(env.VOICE_DEVICES_FILE,'utf8'));
  if(devices.length!==1||devices[0].model!=='ultra')throw Error('not a dedicated phone');
  const dir=join(dirname(env.VOICE_DEVICES_FILE),'phone-orders');
  await mkdir(dir,{mode:0o700,recursive:true});
  const order={deviceId:devices[0].id,sessionKey,brief:phoneBrief(brief),expires:Date.now()+900000};
  await writeFile(join(dir,ref+'.json'),JSON.stringify(order),{mode:0o600,flag:'wx'});
  const done=afterCall(env.RTC_H5_TRANSCRIPT_DIR,ref);
  ready();
  return done;
}
