// Describe reads the exact existing session and its direct children. Resolve's
// key path loads the entire agent store (5+ seconds on production), so it must
// not sit on every dial. No cache or allowMissing: deleted/aliased entries fail.
export async function verifyPhoneSession(gateway, binding) {
  if(binding.permissionProfile==='feishu-current'){
    // A new Feishu conversation may not have a transcript yet. Its trusted
    // channel route, rather than a browser-selected key, owns first creation.
    const result=await gateway.request('voice.feishu.resolve',{}, {timeoutMs:30000});
    if(result?.sessionKey!==binding.sessionKey||result.agentId!==binding.agentId||result.accountId!==binding.accountId)
      throw Error('Gateway did not confirm the canonical Feishu phone session');
    return {key:result.sessionKey,agentId:result.agentId};
  }
  const {session} = await gateway.request('sessions.describe', {
    key: binding.sessionKey, includeDerivedTitles: false, includeLastMessage: false,

  }, {timeoutMs: 30000});
  if (session?.key !== binding.sessionKey || session.agentId !== binding.agentId) {
    throw new Error('Gateway did not confirm the exact phone session');
  }
  return {key: session.key, agentId: session.agentId};
}
