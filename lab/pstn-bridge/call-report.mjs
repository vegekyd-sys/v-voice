// Host-side only. No delivery arguments from the device, ASR or model.
// Resolve the initiating entry before dial; use exactly the web call's scope.
import {createConversationCalls} from '../../lib/conversation-calls.mjs';
import {conversationReplyTarget} from '../../lib/conversation-replies.mjs';
import {feishuConversationPhone} from '../../lib/feishu-conversation-directory.mjs';

export async function phoneOrigin(origin,{entries,feishuAccounts,resolveConversation}) {
  const {kind,accountId,chatId,identity}=origin;
  if (kind==='tianyi') {
    const binding=entries.resolve(new URL('https://voice.invalid/'));
    const target=conversationReplyTarget(binding,feishuAccounts);
    if(binding.id!=='tianyi'||!target)throw Error('missing owner reply target');
    return {binding,target};
  }
  if(!['group','dm'].includes(kind)||!identity?.openId)throw Error('unverified phone origin');
  const phone=feishuConversationPhone(accountId,chatId);
  const binding=await resolveConversation(identity,phone);
  const target=binding.replyTarget;
  if(binding.id!==phone||binding.kind!==kind||binding.accountId!==accountId||
    target?.channel!=='feishu'||target.accountId!==accountId||target.sessionKey!==binding.sessionKey||
    target.agentId!==binding.agentId||target.to!==(kind==='group'?chatId:identity.openId)||
    binding.nativeChatId!==chatId)throw Error('phone origin mismatch');
  return {binding,target};
}

// Remote candidates have neither Feishu credentials nor the minutes model.
// Feed their finished call into the same lifecycle, skipping the ringing card.
export async function finishPhoneCall({binding,target},voiceSessionId,{calls,messages,truncated},options) {
  const [call]=calls;
  if(calls.length!==1||!call.ended||call.entryKind!=='device'||truncated||
     call.sessionKey!==binding.sessionKey||call.voiceSessionId!==voiceSessionId||
     messages.some(m=>m.voiceSessionId!==voiceSessionId))throw Error('incomplete or mismatched phone call');
  if(!messages.some(m=>m.role==='user'&&m.text?.trim()))return null;
  let at=call.startedAt;
  const reports=createConversationCalls({...options,now:()=>at});
  const report=reports.begin(binding,target,voiceSessionId,{statusCard:false});
  if(!report)throw Error('missing phone report');
  report.ready();
  for(const [i,m] of messages.entries()){
    at=m.at;
    if(m.role==='user')report.user(m.text);
    if(m.role!=='assistant'||m.source)continue;
    const responseId='phone-'+i;
    report.transcript(m.text,{final:true,responseId});
    report.finish({responseId,status:m.partial?'cancelled':'completed'});
  }
  at=call.endedAt;
  report.close();
  await reports.flush();
  return reports.load(binding,report.id);
}

// One listener per authorized outbound request, not a second minutes service.
export async function phoneReportOrder({origin,brief,ref},dependencies){
  const route=await phoneOrigin(origin,dependencies);
  const {sessionKey}=route.binding;
  const data=await dependencies.receive({ref,brief,sessionKey});
  const call=data.calls[0];
  if(!ref||call?.reportRef!==ref)throw Error('phone receipt mismatch');
  // Recheck membership after a long call. Never silently move a report.
  const live=await phoneOrigin(origin,dependencies);
  if(live.binding.callerId!==route.binding.callerId||live.binding.id!==route.binding.id||
    live.binding.sessionKey!==sessionKey||live.target.to!==route.target.to)throw Error('phone origin changed');
  const result=await finishPhoneCall(live,call.voiceSessionId,data,dependencies);
  if(result&&!['styled','sent','style-failed'].includes(result.summaryDelivery?.state))throw Error('phone minutes not delivered');
  return result;
}
