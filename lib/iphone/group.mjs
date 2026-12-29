// Only a verified Feishu actor may bridge a group to their own phone.
// Don't give the call its owner's DM gateway, history, or any other DM tool.
import {gatewayInvoke} from './worker.mjs';
import {feishuConversationPhone} from '../feishu-conversation-directory.mjs';

export function groupPhoneGrant({binding, actor, owner, dm, appId, accountId, resolveConversation}) {
  if (!resolveConversation || !actor || !owner || owner.tenantKey !== actor.tenantKey ||
      owner.openId !== actor.openId || owner.callerId !== 'tianyi' ||
      !/^ou_[A-Za-z0-9]+$/u.test(actor.openId) || !actor.tenantKey || !appId || !accountId ||
      !dm || dm.id !== owner.defaultPhoneId || !owner.phoneIds.includes(dm.id) ||
      dm.kind !== 'dm' || dm.disabled || dm.permissionProfile !== 'personal-tianyi' ||
      dm.agentId !== 'makaron' || dm.callerId !== owner.callerId ||
      ![accountId,appId].includes(dm.accountId) || !/^oc_[A-Za-z0-9]+$/u.test(dm.nativeChatId ?? '') ||
      dm.sessionKey !== 'agent:makaron:feishu:direct:' + actor.openId ||
      binding?.kind !== 'group' || binding.agentId !== dm.agentId || binding.disabled) return null;

  const chat = /^agent:makaron:feishu:group:(oc_[A-Za-z0-9]+)$/u.exec(binding.sessionKey)?.[1];
  if (!chat || chat === dm.nativeChatId) return null;
  const matches = (entry,kind,chatId,key) => entry?.kind === kind && entry.permissionProfile === 'feishu-current' &&
    entry.agentId === dm.agentId && entry.accountId === accountId && entry.sessionKey === key &&
    entry.nativeChatId === chatId && entry.id === feishuConversationPhone(accountId,chatId) &&
    entry.actorPrincipal?.appId === appId && entry.actorPrincipal.tenantKey === actor.tenantKey &&
    entry.actorPrincipal.openId === actor.openId && typeof entry.gateway?.request === 'function';

  const fixed = binding.permissionProfile === 'personal-tianyi';
  if (fixed ? (!owner.phoneIds.includes(binding.id) || binding.callerId !== owner.callerId ||
      ![accountId,appId].includes(binding.accountId)) : !matches(binding,'group',chat,binding.sessionKey)) return null;

  // Resolve lazily, once per call. Fixed addresses need current group admission too.
  async function connect() {
    if (fixed) {
      const group = await resolveConversation(actor,feishuConversationPhone(accountId,chat));
      if (!matches(group,'group',chat,binding.sessionKey)) throw Error('群聊身份未确认');
    }
    const entry = await resolveConversation(actor,feishuConversationPhone(accountId,dm.nativeChatId));
    if (!matches(entry,'dm',dm.nativeChatId,dm.sessionKey)) throw Error('手机身份未确认');
    return gatewayInvoke({gateway:entry.gateway,agentId:dm.agentId,sessionKey:dm.sessionKey});
  }
  let pending;
  return Object.freeze({groupKey:binding.sessionKey, ownerKey:dm.sessionKey,
    invoke:async (args, name) => (await (pending ??= connect()))(args, name)});
}
