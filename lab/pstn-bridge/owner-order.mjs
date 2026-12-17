// Private controller integration. Do NOT expose this constructor as a tool.
// verifyRequest obtains the original, authenticated event and its authorized
// mandate from trusted ingress, not from an ASR turn, model or tool payload.
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {receiveRemote,dialViaPipe} from './order-stream.mjs';
import {phoneReportOrder} from './call-report.mjs';

export function createOwnerDispatcher({verifyRequest,claims,owner,...dependencies}){
  const principal=Object.freeze({...owner});
  if(!principal.tenantKey||!principal.accountId||!/^ou_[a-zA-Z0-9]+$/u.test(principal.openId??''))
    throw Error('Pin the owner account, tenant and Open ID');
  return async requestId=>{
    if(typeof requestId!=='string'||!requestId)throw Error('Missing request');
    const ref=randomUUID();
    return phoneReportOrder(ref,{...dependencies,owner:principal,takeAuthorization:async()=>{
      const event=await verifyRequest(requestId);
      if(!event||event.id!==requestId||event.approved!==true||
          event.origin?.identity?.openId!==principal.openId||event.origin.accountId!==principal.accountId||
          (principal.tenantKey&&event.origin.identity.tenantKey!==principal.tenantKey))
        throw Error('Not an approved owner event');
      const snapshot={...event,origin:structuredClone(event.origin),brief:structuredClone(event.brief),
        lookups:event.lookups?.map(entry=>({...entry}))};
      const claim=createHash('sha256').update(JSON.stringify([principal.accountId,principal.openId,requestId])).digest('hex');
      await mkdir(claims,{mode:0o700,recursive:true});
      await writeFile(join(claims,claim),ref,{flag:'wx',mode:0o600});
      return {...snapshot,ref};
    }});
  };
}

// Build from trusted channel metadata and a separately approved work item.
// Neither body text, group membership nor the default "tianyi" route proves
// who requested the call. No approval is inferred from a quoted message.
export function verifiedFeishuOrder(event,approval){
  if(!event?.messageId||event.messageId!==approval?.requestId||event.sender?.isBot!==false||
     !event.sender.openId||!event.tenantKey||!event.accountId||!event.chatId||
     !['group','dm'].includes(event.kind)||approval.approved!==true)
    throw Error('Missing authenticated owner request');
  const identity={openId:event.sender.openId,tenantKey:event.tenantKey};
  const origin={kind:event.kind,accountId:event.accountId,chatId:event.chatId,identity};
  return {...approval,id:event.messageId,origin};
}

export function verifiedPersonalOrder(req,approval,{login,entries,accountId}){
  const binding=entries.resolve(new URL('https://voice.invalid/'));
  if(!approval?.requestId||approval.approved!==true||binding?.id!=='tianyi'||
     !login.ownerPermits(req,binding))throw Error('Unverified personal phone request');
  const {openId,tenantKey}=login.read(req);
  return {...approval,id:approval.requestId,origin:{kind:'tianyi',accountId,identity:{openId,tenantKey}}};
}

// Private composition root. The event store and approved work item are held
// by the owner backend. A queue consumer can only name a request, not supply
// a sender, a plan, a session key or commands for either child process.
export function createOwnerPhone({loadApprovedRequest,openAudio,openMac,...deps}){
  if([loadApprovedRequest,openAudio,openMac].some(fn=>typeof fn!=='function'))
    throw Error('Incomplete private phone controller');
  return createOwnerDispatcher({...deps,
    async verifyRequest(id){
      const item=await loadApprovedRequest(id);
      if(item?.approval?.requestId!==id)throw Error('Mismatched phone approval');
      if(item.source==='feishu')return verifiedFeishuOrder(item.event,item.approval);
      if(item.source==='personal')return verifiedPersonalOrder(item.request,item.approval,{
        login:deps.login,entries:deps.entries,accountId:deps.owner.accountId
      });
      throw Error('Unrecognized owner channel');
    },
    receive:(order,hooks)=>receiveRemote(openAudio(),order,hooks),
    dial:permit=>dialViaPipe(openMac(),permit)
  });
}
