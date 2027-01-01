// A role is a local, digest-pinned data file. Its schema deliberately has no
// credentials, URLs, identity, tenant, tool, instruction or provider fields.
import {constants, closeSync, fstatSync, openSync, readFileSync, realpathSync} from 'node:fs';
import {dirname, isAbsolute, join} from 'node:path';
import {createHash} from 'node:crypto';

const reject = () => {
  throw Error('Invalid Voice role or asset. Verify the manifest and its digest.');
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const allowed = new Set([
  'ultra',
  'seeduplex',
  'seedrealtime',
  'gemini-4-live',
  'grok',
  'gpt-live-11',
  'gpt-live-12',
]);
const slot = /^(?:(?:listen|memory|web|calendar|background|complete)-[0-5]|reaction-(?:[0-9]|1[0-9]|20))$/;
function fields(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).some(k => !keys.includes(k)))
    reject();
}
function pinned(file, sha256, max) {
  if (!/^[a-f0-9]{64}$/.test(sha256 ?? '')) reject();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > max) reject();
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size || hash(bytes) !== sha256) reject();
    return bytes;
  } finally {
    closeSync(fd);
  }
}
export function readRole(env = process.env) {
  const file = env.VOICE_AGENT_ROLE,
    digest = env.VOICE_AGENT_ROLE_SHA256;
  if (file === undefined && digest === undefined) return null;
  if (!file || !isAbsolute(file)) reject();
  const base = realpathSync(dirname(file));
  const data = JSON.parse(pinned(file, digest, 65536).toString('utf8'));
  fields(data, ['version', 'name', 'defaultModel', 'voices', 'portrait', 'frames']);
  if (
    data.version !== 1 ||
    typeof data.name !== 'string' ||
    !data.name.trim() ||
    data.name.length > 40 ||
    /[\x00-\x1f\x7f<>\u202a-\u202e\u2066-\u2069]/u.test(data.name) ||
    (data.defaultModel != null && !allowed.has(data.defaultModel))
  )
    reject();
  const voices = data.voices ?? {};
  fields(voices, [...allowed]);
  for (const voice of Object.values(voices))
    if (typeof voice !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(voice)) reject();
  const map = new Map();
  let total = 0;
  const image = d => {
    fields(d, ['file', 'sha256']);
    if (typeof d.file !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}\.(webp|jpg|jpeg|png)$/.test(d.file))
      reject();
    const bytes = pinned(join(base, d.file), d.sha256, 8 * 1024 * 1024);
    if ((total += bytes.length) > 32 * 1024 * 1024) reject();
    const type =
      bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
        ? 'image/webp'
        : bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
          ? 'image/png'
          : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            ? 'image/jpeg'
            : null;
    if (!type) reject();
    return {bytes, type};
  };
  const portrait = data.portrait ? image(data.portrait) : null;
  const frames = data.frames ?? {};
  fields(frames, Object.keys(frames));
  const slots = Object.keys(frames);
  if (slots.length && (!portrait || !slots.includes('listen-3') || !slots.includes('listen-5'))) reject();
  const tag = digest.slice(0, 24);
  for (const [id, frame] of Object.entries(frames)) {
    if (!slot.test(id)) reject();
    fields(frame, ['full', 'small']);
    const full = image(frame.full);
    map.set('/assets/poses/' + tag + '/' + id + '-512.webp', full);
    map.set('/assets/poses/' + tag + '/' + id + '-256.webp', frame.small ? image(frame.small) : full);
  }
  return Object.freeze({
    name: data.name.trim(),
    tag,
    defaultModel: data.defaultModel,
    voices: Object.freeze(voices),
    portrait,
    slots: Object.freeze(slots),
    asset: path => map.get(path),
  });
}

export function roleVoice(role, model) {
  const voice = role?.voices[model.id];
  return voice && model.voices?.some(v => v.id === voice) ? {...model, voice, roleVoice: voice} : model;
}

// A browser may supply the current dialogue, never a gallery or model option.
// Re-check the active owner and latest revision after asynchronous inference.
export async function selectRolePose(role, service, context, active, params) {
  const empty = {picture: null, revision: params.revision, reason: 'unavailable'};
  if (!role?.slots.length || !service?.cloudReaction) return empty;
  const {turns, activity, taskOutcome, speaker, beat, currentPicture, reactionPicture} = params;
  const known = id => (role.slots.includes(id) ? id : null);
  const input = {
    turns: turns.map(({role, text}) => ({role, text})),
    activity: typeof activity === 'string' ? activity.slice(0, 20) : undefined,
    taskOutcome: typeof taskOutcome === 'string' ? taskOutcome.slice(0, 12) : undefined,
    speaker: speaker === 'assistant' ? 'assistant' : 'user',
    beat: {
      kind: typeof beat?.kind === 'string' ? beat.kind.slice(0, 24) : '',
      text: typeof beat?.text === 'string' ? beat.text.slice(0, 600) : '',
    },
    currentPicture: known(currentPicture),
    reactionPicture: known(reactionPicture),
  };
  const value = await Promise.resolve()
    .then(() => service.cloudReaction(active.reservation.voiceSessionId, input, role.slots))
    .catch(() => null);
  if (context.active !== active || active.avatarRevision !== params.revision)
    return {...empty, reason: 'superseded'};
  if (!known(value?.picture)) return empty;
  return {
    revision: params.revision,
    reason: 'selected',
    picture: value.picture,
    continuations: Array.isArray(value.continuations) ? value.continuations.filter(known).slice(0, 3) : [],
  };
}
