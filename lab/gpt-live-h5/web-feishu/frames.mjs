// Browser bundle only. Each asset is addressed under the pinned local role.
// A static role leaves poses empty so the renderer and its scheduler stay off.
const page = globalThis.document?.documentElement?.dataset;
export const HOME_AVATAR_FILE = 'agent-avatar';
export const AVATAR_SEQUENCES = {idle: [HOME_AVATAR_FILE]};
export const AVATAR_POSES = {idle: HOME_AVATAR_FILE};
if (/^[a-f0-9]{24}$/u.test(page?.roleId ?? '')) {
  for (const id of (page.poses ?? '').split(',')) {
    const parts = /^(listen|calendar|background|memory|web|reaction|complete)-([0-9]{1,2})$/u.exec(id);
    if (!parts) continue;
    const [, scene, frame] = parts;
    (AVATAR_SEQUENCES[scene] ??= [])[Number(frame)] = 'poses/' + page.roleId + '/' + id + '-512.webp';
    AVATAR_POSES[scene] = true;
  }
}
