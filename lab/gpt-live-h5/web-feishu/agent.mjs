// Installed service only. The installer supplies plain display text and a
// verified local copy. No client-supplied filename or account lookup.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {readRole} from './role.mjs';

export const agentRole=readRole();
export const agentName = agentRole?.name || process.env.VOICE_AGENT_NAME?.trim() || '助手';
export const agentHtml = agentName.replace(/[&<>"']/gu, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[c]);

export function renderAgentPage(html, enabled=true) {
  const title = '和'+(/^\p{Script=Han}/u.test(agentName)?'':' ')+agentHtml+(/\p{Script=Han}$/u.test(agentName)?'':' ')+'通话';
  const attrs=agentRole?` data-role-id="${agentRole.tag}" data-poses="${enabled?agentRole.slots.join(','):''}"`:'';
  return html.replace('<html ', '<html '+attrs.trimStart()+(attrs?' ':'')).replace(/__VOICE_(?:TITLE|AGENT)__/gu, key=>key==='__VOICE_TITLE__'?title:agentHtml);
}

export function readAgentAvatar(env = process.env) {
  const role=env===process.env?agentRole:readRole(env);
  if(role?.portrait)return role.portrait;
  const fallback = new URL('./agent-avatar.svg', import.meta.url);
  let bytes, type;
  if (!role && env.VOICE_AGENT_AVATAR && /^[a-f0-9]{64}$/u.test(env.VOICE_AGENT_AVATAR_SHA256 ?? '')) {
    const picture = readFileSync(env.VOICE_AGENT_AVATAR);
    if (picture.length > 8 * 1024 * 1024 ||
        createHash('sha256').update(picture).digest('hex') !== env.VOICE_AGENT_AVATAR_SHA256)
      throw Error('Installed agent avatar changed. Run v-ctl reconfigure.');
    if (picture.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a','hex'))) type = 'image/png';
    else if (picture[0] === 255 && picture[1] === 216 && picture[2] === 255) type = 'image/jpeg';
    else if (picture.toString('ascii', 0, 4) === 'RIFF' && picture.toString('ascii', 8, 12) === 'WEBP') type = 'image/webp';
    else throw Error('Unsupported agent avatar');
    bytes = picture;
  } else {
    bytes = readFileSync(fallback);
    type = 'image/svg+xml';
  }
  return {bytes,type};
}

export function serveAgentAvatar(res, avatar) {
  res.writeHead(200, {'content-type':avatar.type, 'cache-control':'no-store',
    'content-length':avatar.bytes.length, 'x-content-type-options':'nosniff',
    'content-security-policy':"default-src 'none'; sandbox"});
  res.end(avatar.bytes);
}
