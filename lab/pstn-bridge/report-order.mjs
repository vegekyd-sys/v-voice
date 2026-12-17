// Audio-host half. No Feishu account, gateway or summary secrets on this host.
import {afterCall} from './after-call.mjs';
import {reservationBrief} from './reservation.mjs';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {join,dirname} from 'node:path';

export async function receiveOrder({ref,sessionKey,brief},env,ready){
  if(!/^[a-f0-9-]{36}$/u.test(ref))throw Error('invalid reference');
  const devices=JSON.parse(await readFile(env.VOICE_DEVICES_FILE,'utf8'));
  if(devices.length!==1||devices[0].model!=='ultra')throw Error('not a dedicated phone');
  const dir=join(dirname(env.VOICE_DEVICES_FILE),'phone-orders');
  await mkdir(dir,{mode:0o700,recursive:true});
  const order={deviceId:devices[0].id,sessionKey,brief:reservationBrief(brief),expires:Date.now()+900000};
  await writeFile(join(dir,ref+'.json'),JSON.stringify(order),{mode:0o600,flag:'wx'});
  const done=afterCall(env.RTC_H5_TRANSCRIPT_DIR,ref);
  ready();
  return done;
}
