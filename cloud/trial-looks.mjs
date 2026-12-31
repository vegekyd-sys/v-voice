// Optional, co-located trial showcase. Never give the cloud the customer's
// gallery over the wire. Only these examples can be opened by its own tenant.
import {readRole} from '../lab/gpt-live-h5/web-feishu/role.mjs';

const examples = ['listen-0', 'listen-3', 'complete-2'];
export function trialLooks(roles, {site, edgeTenant, trial, prefix}) {
  if (!roles) return null;
  if (
    !trial ||
    !site ||
    edgeTenant !== site.tenant ||
    !Array.isArray(roles) ||
    roles.length < 1 ||
    roles.length > 4
  )
    throw Error('Invalid trial profiles');
  const images = new Map(),
    ids = new Set();
  const list = roles.map(({id, label, file, sha256}) => {
    if (
      typeof id !== 'string' ||
      !/^[a-z][a-z0-9-]{0,22}$/.test(id) ||
      ids.has(id) ||
      typeof label !== 'string' ||
      !label.trim() ||
      label.length > 26
    )
      throw Error('Invalid trial profile');
    ids.add(id);
    const role = readRole({VOICE_AGENT_ROLE: file, VOICE_AGENT_ROLE_SHA256: sha256});
    if (!role) throw Error('Missing trial profile');
    const image = (key, asset) => {
      if (!asset) return prefix + 'agent-avatar.svg';
      // Customer cookies are deliberately scoped to /api/, never the portal root.
      const path = 'api/preview/' + role.tag + '/' + key;
      images.set(path, asset);
      return prefix + path;
    };
    const home = image('home', role.portrait);
    return {
      id,
      label,
      name: role.name,
      home,
      phone: '/voice/try/' + id + '/',
      samples: role.slots.length
        ? examples.map(key => {
            const asset = role.asset('/assets/poses/' + role.tag + '/' + key + '-512.webp');
            return asset ? image(key, asset) : home;
          })
        : null,
    };
  });
  return {list, images};
}
