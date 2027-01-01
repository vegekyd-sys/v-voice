import {GPT_LIVE_PERSONAL_SESSION_KEY} from '../lab/gpt-live-h5/personal-session.mjs';

// Entry records are private operator configuration, never supplied by the page.
// Phase one reuses Tianyi's already-authorized tool identity. Other callers
// require Gateway actor-scoped tooling before an entry may be enabled.
export function personalSessionKey(group) {
  if (group !== undefined && !/^oc_[a-f0-9]{32}$/u.test(group)) throw Error('Invalid personal Feishu group ID');
  return group ? 'agent:makaron:feishu:group:' + group : GPT_LIVE_PERSONAL_SESSION_KEY;
}

export function createConversationEntries(records=[],legacyAccessToken='',personalReply={},labSession) {
  const entries=new Map();
  for(const record of records){
    if(!/^[a-z0-9][a-z0-9_-]{7,63}$/u.test(record.id??'')||record.id==='tianyi'||entries.has(record.id))throw Error('Invalid or duplicate phone entry ID');
    if(record.agentId!=='makaron'||record.callerId!=='tianyi'||record.permissionProfile!=='personal-tianyi')throw Error('Other caller identities require Gateway actor-scoped authorization');
    if(typeof record.sessionKey!=='string'||!/^agent:makaron:feishu:[a-z0-9:_-]+$/u.test(record.sessionKey)||typeof record.accountId!=='string'||!record.accountId.trim()||record.accountId.length>128||!['group','dm'].includes(record.kind))throw Error('An existing Feishu session and account binding are required');
    if(typeof record.accessToken!=='string'||record.accessToken.length<32||record.accessToken===legacyAccessToken)throw Error('Each phone needs its own private access token');
    if([...entries.values()].some(e=>e.accessToken===record.accessToken))throw Error('Phone access tokens must be distinct');
    const displayName=record.displayName??(record.kind==='group'?'飞书群聊':'飞书单聊');
    if(typeof displayName!=='string'||!displayName.trim()||displayName.length>60)throw Error('Invalid conversation display name');
    if(record.replySync!==undefined&&typeof record.replySync!=='boolean')throw Error('Invalid conversation reply sync setting');
    if(record.nativeChatId!==undefined&&(record.kind!=='dm'||!/^oc_[A-Za-z0-9_]+$/u.test(record.nativeChatId)))throw Error('Invalid private native chat binding');
    entries.set(record.id,Object.freeze({displayName,...(typeof record.accountLabel==='string'&&record.accountLabel.trim()?{accountLabel:record.accountLabel.trim().slice(0,128)}:{}),...(record.nativeChatId?{nativeChatId:record.nativeChatId}:{}),replySync:record.replySync===true,id:record.id,agentId:record.agentId,sessionKey:record.sessionKey,accountId:record.accountId,kind:record.kind,callerId:record.callerId,permissionProfile:record.permissionProfile,accessToken:record.accessToken,disabled:record.disabled===true}));
  }
  const group = personalReply.groupChatId;
  if (labSession !== undefined && (typeof labSession !== 'string' || !/^agent:makaron:explicit:vlab-dev-voice-[a-z0-9-]{1,72}$/u.test(labSession)
      || !legacyAccessToken || group || personalReply.replySync || records.length)) throw Error('Invalid isolated lab entry');
  const sessionKey = labSession ?? personalSessionKey(group);
  const personal=Object.freeze({kind:'group',accountId:personalReply.accountId,replySync:personalReply.replySync===true,id:'tianyi',agentId:'makaron',sessionKey,callerId:'tianyi',permissionProfile:'personal-tianyi',accessToken:legacyAccessToken});
  return {replyBindings(){return [personal,...entries.values()].filter(e=>e.replySync&&!e.disabled);},resolve(url){const id=url.searchParams.get('phone');if(!id)return personal;const entry=entries.get(id);return entry&&!entry.disabled?entry:null;},publicEntries(){return [...entries.values()].map(({id,kind,disabled})=>({id,kind,disabled}));}};
}
