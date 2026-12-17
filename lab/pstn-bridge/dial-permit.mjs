// A permit crosses only the private controller -> Mac pipe, never the call,
// model, CLI arguments, audit stream, remote audio host or Feishu card.
import {sign,verify,createPublicKey} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDialTarget} from './call-policy.mjs';

export const validRef = ref => typeof ref==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(ref);
const payload = ({initiator,to,ref,expires}) =>
  Buffer.from(JSON.stringify(['v-voice:owner-outbound:1',initiator,to,ref,expires]));

export function issueDialPermit({initiator,to,ref,expires},key) {
  if(key?.type!=='private'||key.asymmetricKeyType!=='ed25519')throw Error('Missing owner signer');
  const order={initiator,to,ref,expires};
  return {...order,proof:sign(null,payload(order),key).toString('base64url')};
}

export function claimDialPermit(input,{publicKey,policy,directory}) {
  const {initiator,to,ref,expires,proof}=input??{};
  const key=createPublicKey(publicKey);
  if(key.asymmetricKeyType!=='ed25519'||policy.initiators.length!==1||initiator!==policy.initiators[0]||
     !isDialTarget(to)||!validRef(ref)||!Number.isSafeInteger(expires)||expires<=Date.now()||
     typeof proof!=='string'||!verify(null,payload(input),key,Buffer.from(proof,'base64url')))
    throw Error('Invalid or expired owner permit');
  // Before opening even a confirmation dialog. An unsuccessful attempt also
  // consumes the authorization. The marker contains no phone number or task.
  mkdirSync(directory,{recursive:true,mode:0o700});
  writeFileSync(join(directory,ref),String(expires),{mode:0o600,flag:'wx'});
  return {initiator,to,ref,expires};
}
