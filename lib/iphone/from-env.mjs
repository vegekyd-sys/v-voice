// The owner's iPhone in voice calls: off unless VOICE_IPHONE_TOOL=1, which says V's Gateway has the
// node MCP server `iphone` (platform apps/v-iphone) and its phone-control handoff. Only the owner's own
// personal call gets it (session.mjs); the node tool guard treats Voice's direct calls as the operator's.
import {appendFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createIphoneCaller} from './worker.mjs';

export function iphoneFromEnv(env = process.env, {log = console, directory} = {}) {
  if (env.VOICE_IPHONE_TOOL !== '1') return null;
  // Timing only (status, milliseconds, call counts): never what was asked, answered or on the screen.
  const logDirectory = env.VOICE_IPHONE_LOG_DIR ?? env.RTC_H5_TRANSCRIPT_DIR;
  const record = event => {
    log.info?.(JSON.stringify({type: event.type, status: event.status, ...event.timing}));
    if (!logDirectory) return;
    const at = new Date(), file = join(logDirectory, `iphone-${at.toISOString().slice(0, 10)}.jsonl`);
    void mkdir(logDirectory, {recursive: true, mode: 0o700}).then(() => appendFile(file, JSON.stringify({at: at.toISOString(), ...event}) + '\n', {mode: 0o600})).catch(() => {});
  };
  const ownerSession=env.VOICE_IPHONE_OWNER_SESSION;
  if(!ownerSession || !/^agent:makaron:feishu:direct:ou_[a-z0-9]+$/i.test(ownerSession)) throw Error('An explicit owner DM session is required for this phone.');
  return {...createIphoneCaller({record, directory}), ultraStandard:env.VOICE_IPHONE_ULTRA_STANDARD==='1', configured:(sessionKey,agentId)=>agentId==='makaron' && sessionKey===ownerSession};
}

// Only the login service attaches legacyBindings, after verifying tenant and owner,
// admitting this DM, and resolving its canonical account and chat. Never use an
// entry name, display name or a browser-provided capability to infer ownership.
export function registeredPhoneDm(binding) {
  const actor = binding?.actorPrincipal;
  return binding?.permissionProfile === 'feishu-current' && binding.kind === 'dm' &&
    binding.agentId === 'makaron' && Boolean(binding.gateway && actor?.tenantKey && actor?.appId) &&
    /^ou_[a-z0-9]+$/i.test(actor.openId) && /^oc_[a-z0-9]+$/i.test(binding.nativeChatId) &&
    binding.sessionKey === 'agent:makaron:feishu:direct:' + actor.openId &&
    Array.isArray(binding.legacyBindings) && binding.legacyBindings.some(entry =>
      entry?.permissionProfile === 'personal-tianyi' && entry.kind === 'dm' && !entry.disabled &&
      entry.agentId === binding.agentId && entry.sessionKey === binding.sessionKey &&
      entry.nativeChatId === binding.nativeChatId);
}
