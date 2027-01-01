#!/usr/bin/env node
// Standalone data export. Never run this from the connector or cloud build.
// The operator decides which private gallery to install beside the application.
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AVATAR_CATALOG} from '../lab/gpt-live-h5/avatar-catalog.mjs';
import {AVATAR_SEQUENCES, HOME_AVATAR_FILE} from '../lab/gpt-live-h5/avatar-state.mjs';
import {readRole} from '../lab/gpt-live-h5/web-feishu/role.mjs';

const hash = b => createHash('sha256').update(b).digest('hex');
export function exportRole(target, {name, defaultModel = 'ultra', voices = {}, gallery = false, portrait}) {
  const output = resolve(target);
  const source = join(import.meta.dirname, '../lab/gpt-live-h5/assets');
  if (gallery && portrait) throw Error('Use either the gallery or a single portrait');
  mkdirSync(output, {mode: 0o700});
  const save = (file, bytes) => {
    writeFileSync(join(output, file), bytes, {mode: 0o600, flag: 'wx'});
    return {file, sha256: hash(bytes)};
  };
  const role = {version: 1, name, defaultModel, voices};
  if (portrait) role.portrait = save('home.' + portrait.split('.').at(-1).toLowerCase(), readFileSync(portrait));
  if (gallery) {
    role.portrait = save('home.webp', readFileSync(join(source, HOME_AVATAR_FILE)));
    role.frames = {};
    for (const {id, scene, frame} of AVATAR_CATALOG) {
      if (id === 'idle') continue;
      const file = AVATAR_SEQUENCES[scene][frame];
      role.frames[id] = {
        full: save(id + '-512.webp', readFileSync(join(source, file))),
        small: save(id + '-256.webp', readFileSync(join(source, file.replace('-512.webp', '-256.webp')))),
      };
    }
  }
  const {sha256} = save('role.json', Buffer.from(JSON.stringify(role, null, 2) + '\n'));
  const env = {VOICE_AGENT_ROLE: join(output, 'role.json'), VOICE_AGENT_ROLE_SHA256: sha256};
  const verified = readRole(env);
  return {env, frames: verified.slots.length};
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [target, name, option] = process.argv.slice(2);
  if (!target || !name || process.argv.length > 5)
    throw Error('Usage: export-voice-role.mjs DIR NAME [--gallery|FILE]');
  console.log(
    JSON.stringify(
      exportRole(target, {name, gallery: option === '--gallery', portrait: option !== '--gallery' ? option : null})
    )
  );
}
