// Lessons (the teaching edition). A lesson is a whole class written in screens: each screen is a page of the
// call board ({title, say[], blocks[]}, the same blocks the board draws) with a script the voice teaches from.
// V writes and edits lessons (bin/v-lesson.mjs); the preview page and a call in lesson mode both read them here,
// and both draw them with the one board (ui/board.jsx), so what the preview shows is what the call shows.
//
// On disk, one directory per lesson under the store's root:
//   <id>/lesson.json      the draft, as edited
//   <id>/published.json   the copy a call teaches from (written by publish)
//   <id>/revs/<rev>.json  earlier drafts, for undo
//   <id>/images/          pictures found or given for the lesson's names
// Files are written whole (temp file, then rename) and read on every request, so the CLI and the server never
// hold a stale copy.
import {randomBytes, createHash} from 'node:crypto';
import {mkdir, readFile, readdir, rename, rm, rmdir, writeFile, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {normalizeOp, BOARD_LIMITS} from './board-scene.mjs';
import {settleLesson, LESSON_INSTRUCTIONS} from './board-lesson.mjs';
export {screenScene, screenOps} from './lesson-scene.mjs';

export const LESSON_VERSION = 1;
export const MAX_SCREENS = 24;
const ID = /^[a-z0-9][a-z0-9-]{2,47}$/u;
const SCREEN_ID = /^[A-Za-z0-9_-]{1,24}$/u;
const KEEP_REVS = 60;

export const lessonIdValid = id => typeof id === 'string' && ID.test(id);
const clean = (value, limit) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, limit) : '';
const lines = (value, limit, each) => (Array.isArray(value) ? value : []).map(line => clean(String(line ?? ''), each)).filter(Boolean).slice(0, limit);

/** The block reference V writes screens with: the lesson writer's own, so there is one vocabulary. */
export function blockReference() {
  const text = LESSON_INSTRUCTIONS, from = text.indexOf('# 区块（block.t）');
  return from < 0 ? '' : text.slice(from).trim();
}

/**
 * One screen made ready for the board: blocks checked by the board's own normalizer, every piece hung on the
 * words of its script (settleLesson), as a lesson in a call is. Throws with every problem found.
 */
export function normalizeScreen(raw, index = 0) {
  const problems = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw lessonError(`第 ${index + 1} 屏不是一个对象`);
  const id = typeof raw.id === 'string' && SCREEN_ID.test(raw.id) ? raw.id : `s${index + 1}`;
  const title = clean(raw.title, 40);
  if (!title) problems.push(`${id}: 缺 title`);
  const say = lines(raw.say, 16, 160);
  if (say.length < 1) problems.push(`${id}: say 至少一句`);
  const blocks = Array.isArray(raw.blocks) ? raw.blocks : [];
  if (!blocks.length) problems.push(`${id}: blocks 至少一个`);
  if (blocks.length > BOARD_LIMITS.blocks) problems.push(`${id}: 一屏最多 ${BOARD_LIMITS.blocks} 个区块（现在 ${blocks.length} 个）`);
  const ops = [];
  blocks.slice(0, BOARD_LIMITS.blocks).forEach((block, at) => {
    const op = normalizeOp({op: 'put', block});
    if (!op) problems.push(`${id}: 第 ${at + 1} 个区块（${block?.t ?? '?'} ${block?.id ?? ''}）不合格式`);
    else ops.push(op);
  });
  const ids = ops.map(op => op.block.id);
  const twice = ids.filter((value, at) => ids.indexOf(value) !== at);
  if (twice.length) problems.push(`${id}: 区块 id 重复：${[...new Set(twice)].join('、')}`);
  if (problems.length) throw lessonError(problems.join('\n'), problems);
  // (`fixed`: the script is the teacher's, kept as written; only the pieces' anchors are settled.)
  const settled = settleLesson({say, ops}, {fixed: true});
  const screen = {id, title, say: settled.say, blocks: settled.ops.filter(op => op.op === 'put').map(op => op.block)};
  for (const key of ['goal', 'ask', 'answer', 'misconception', 'notes']) { const value = clean(raw[key], 400); if (value) screen[key] = value; }
  return screen;
}

/** A whole lesson made ready (all screens checked); throws with every problem. */
export function normalizeLesson(raw, {keep = {}} = {}) {
  if (!raw || typeof raw !== 'object') throw lessonError('课件不是一个 JSON 对象');
  const problems = [];
  const title = clean(raw.title, 60);
  if (!title) problems.push('缺 title');
  const list = Array.isArray(raw.screens) ? raw.screens : [];
  if (!list.length) problems.push('screens 至少一屏');
  if (list.length > MAX_SCREENS) problems.push(`最多 ${MAX_SCREENS} 屏`);
  const screens = [];
  list.slice(0, MAX_SCREENS).forEach((screen, index) => {
    try { screens.push(normalizeScreen(screen, index)); } catch (error) { problems.push(...(error.problems ?? [error.message])); }
  });
  const ids = screens.map(screen => screen.id), twice = ids.filter((value, at) => ids.indexOf(value) !== at);
  if (twice.length) problems.push(`屏 id 重复：${[...new Set(twice)].join('、')}`);
  if (problems.length) throw lessonError(problems.join('\n'), problems);
  const lesson = {
    v: LESSON_VERSION, title,
    subtitle: clean(raw.subtitle, 80), audience: clean(raw.audience, 80),
    minutes: Number.isFinite(Number(raw.minutes)) ? Math.max(1, Math.min(90, Math.round(Number(raw.minutes)))) : 10,
    cover: clean(raw.cover, 40) || firstPicture(screens),
    screens,
  };
  for (const key of ['notes', 'style']) { const value = clean(raw[key], 1200); if (value) lesson[key] = value; }
  // Pictures given by name: {"伊布": {"url": "https://…"} | {"file": "images/…"}}.
  if (raw.images && typeof raw.images === 'object') {
    const images = {};
    for (const [name, value] of Object.entries(raw.images).slice(0, 80)) {
      const key = clean(name, 60), url = typeof value?.url === 'string' && /^https:\/\//u.test(value.url) ? value.url.slice(0, 800) : '';
      const file = typeof value?.file === 'string' && /^images\/[A-Za-z0-9._-]{1,80}$/u.test(value.file) ? value.file : '';
      if (key && (url || file)) images[key] = url ? {url} : {file};
    }
    if (Object.keys(images).length) lesson.images = images;
  }
  return {...lesson, ...keep};
}
const firstPicture = screens => { for (const screen of screens) for (const block of screen.blocks) if (block.t === 'photo') return block.query; return ''; };
function lessonError(message, problems = [message]) { return Object.assign(new Error(message), {problems, code: 'LESSON_INVALID'}); }

/** Edits a lesson accepts, each one change; applied in order, all or nothing. */
export function applyPatch(lesson, patch) {
  const next = structuredClone(lesson);
  const find = id => { const at = next.screens.findIndex(screen => screen.id === id); if (at < 0) throw lessonError(`没有屏 ${id}`); return at; };
  for (const step of Array.isArray(patch) ? patch : [patch]) {
    switch (step?.op) {
      case 'set': {
        if (!['title', 'subtitle', 'audience', 'minutes', 'cover', 'notes', 'style'].includes(step.key)) throw lessonError(`不能直接改 ${step.key}`);
        next[step.key] = step.value; break;
      }
      case 'screen': { // put a whole screen (replace by id, or add)
        const screen = step.screen ?? {};
        const at = next.screens.findIndex(item => item.id === screen.id);
        if (at >= 0) next.screens[at] = screen;
        else next.screens.splice(Number.isInteger(step.at) ? step.at : next.screens.length, 0, screen);
        break;
      }
      case 'screen.del': next.screens.splice(find(step.id), 1); break;
      case 'screen.move': { const at = find(step.id), [screen] = next.screens.splice(at, 1); next.screens.splice(Math.max(0, Math.min(next.screens.length, Number(step.to) || 0)), 0, screen); break; }
      case 'say': next.screens[find(step.screen)].say = step.say; break;
      case 'block': { // put one block on a screen (replace by id, or add at `at`)
        const screen = next.screens[find(step.screen)], at = screen.blocks.findIndex(block => block.id === step.block?.id);
        if (at >= 0) screen.blocks[at] = step.block; else screen.blocks.splice(Number.isInteger(step.at) ? step.at : screen.blocks.length, 0, step.block);
        break;
      }
      case 'block.del': { const screen = next.screens[find(step.screen)]; const at = screen.blocks.findIndex(block => block.id === step.id); if (at < 0) throw lessonError(`屏 ${step.screen} 没有区块 ${step.id}`); screen.blocks.splice(at, 1); break; }
      case 'field': { // a screen's teaching note: goal / ask / answer / misconception / notes / title
        if (!['goal', 'ask', 'answer', 'misconception', 'notes', 'title'].includes(step.key)) throw lessonError(`屏上不能改 ${step.key}`);
        next.screens[find(step.screen)][step.key] = step.value; break;
      }
      case 'image': { // a picture for a name
        next.images = {...next.images ?? {}, [step.name]: step.url ? {url: step.url} : {file: step.file}}; break;
      }
      default: throw lessonError(`不认识的修改：${JSON.stringify(step?.op)}`);
    }
  }
  return next;
}

const SYSTEM_KEYS = ['id', 'rev', 'status', 'createdAt', 'updatedAt', 'publishedRev', 'publishedAt', 'token', 'origin'];
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
const slug = title => {
  const ascii = String(title ?? '').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 24);
  return `${ascii ? ascii + '-' : 'lesson-'}${randomBytes(3).toString('hex')}`;
};
const newToken = () => randomBytes(18).toString('base64url');

export function defaultLessonDir(env = process.env) { return env.VOICE_LESSONS_DIR || join(homedir(), '.openclaw', 'v-lessons'); }

export function createLessonStore({dir = defaultLessonDir(), now = () => new Date().toISOString()} = {}) {
  const home = id => { if (!lessonIdValid(id)) throw lessonError(`课件 id 无效：${id}`); return join(dir, id); };
  const writeJson = async (file, value) => { const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`; await writeFile(temp, JSON.stringify(value, null, 1), {mode: 0o600}); await rename(temp, file); };
  const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
  // CLI and web publish from different processes. Never let an older writer
  // replace a more recent draft; a concurrent editor retries on a fresh revision.
  async function locked(id, action) {
    await mkdir(home(id), {recursive: true, mode: 0o700});
    const lock = join(home(id), '.writing');
    try { await mkdir(lock, {mode: 0o700}); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      throw Object.assign(lessonError('课件正在保存，请刷新后重试'), {code:'LESSON_STALE'});
    }
    try { return await action(); } finally { await rmdir(lock); }
  }
  async function read(id) {
    try { return await readJson(join(home(id), 'lesson.json')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function save(lesson, previous = null) {
    return locked(lesson.id, async () => {
      const actual = await read(lesson.id);
      if (actual?.rev !== previous?.rev) throw Object.assign(lessonError('课件已更新，请刷新后重试'), {code:'LESSON_STALE'});
      // Publishing changes the live pointer, not the draft's revision.
      if (actual) {
        const {publishedRev, publishedAt, ...body} = lesson;
        lesson = {...body, ...pick(actual, ['status', 'publishedRev', 'publishedAt'])};
      }
      return persist(lesson, previous);
    });
  }
  async function persist(lesson, previous) {
    await mkdir(join(home(lesson.id), 'revs'), {recursive: true, mode: 0o700});
    if (previous) {
      await writeJson(join(home(lesson.id), 'revs', `${previous.rev}.json`), previous);
      const revs = (await readdir(join(home(lesson.id), 'revs'))).map(name => Number.parseInt(name, 10)).filter(Number.isFinite).sort((a, b) => a - b);
      for (const old of revs.slice(0, Math.max(0, revs.length - KEEP_REVS))) await rm(join(home(lesson.id), 'revs', `${old}.json`), {force: true});
    }
    await writeJson(join(home(lesson.id), 'lesson.json'), lesson);
    return lesson;
  }
  const config = async () => { try { return await readJson(join(dir, 'config.json')); } catch { return {}; } };
  return {
    dir,
    config,
    async setConfig(change) { await mkdir(dir, {recursive: true, mode: 0o700}); const value = {...await config(), ...change}; await writeJson(join(dir, 'config.json'), value); return value; },
    read,
    async edition(id, rev) {
      if (!Number.isSafeInteger(rev) || rev < 1) throw lessonError('版本号无效');
      try { return await readJson(join(home(id),'editions',rev+'.json')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
    },
    async published(id) { try { return await readJson(join(home(id), 'published.json')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } },
    async list() {
      let names = [];
      try { names = await readdir(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
      const all = [];
      for (const name of names.filter(lessonIdValid)) { const lesson = await read(name).catch(() => null); if (lesson) all.push(lesson); }
      return all.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    },
    async create(raw, {origin = null, id = ''} = {}) {
      const body = normalizeLesson(raw);
      const lessonId = id || slug(raw.slug ?? body.title);
      if (await read(lessonId)) throw lessonError(`已有课件 ${lessonId}`);
      const at = now();
      return save({id: lessonId, rev: 1, status: 'draft', createdAt: at, updatedAt: at, token: newToken(), ...(origin ? {origin} : {}), ...body});
    },
    /** Replace the lesson's content (everything V writes), keeping its identity and state. */
    async replace(id, raw, {rev = null} = {}) {
      const old = await read(id);
      if (!old) throw lessonError(`没有课件 ${id}`);
      if (rev !== null && old.rev !== rev) throw Object.assign(lessonError(`课件已被改过（现在是第 ${old.rev} 版）`), {code: 'LESSON_STALE'});
      const body = normalizeLesson(raw);
      return save({...pick(old, SYSTEM_KEYS), ...body, rev: old.rev + 1, updatedAt: now()}, old);
    },
    async patch(id, patch, options = {}) {
      const old = await read(id);
      if (!old) throw lessonError(`没有课件 ${id}`);
      return this.replace(id, applyPatch(old, patch), {rev: options.rev ?? old.rev});
    },
    async undo(id) {
      const old = await read(id);
      if (!old) throw lessonError(`没有课件 ${id}`);
      const revs = (await readdir(join(home(id), 'revs')).catch(() => [])).map(name => Number.parseInt(name, 10)).filter(rev => Number.isFinite(rev) && rev < old.rev).sort((a, b) => b - a);
      if (!revs.length) throw lessonError('没有更早的版本');
      const back = await readJson(join(home(id), 'revs', `${revs[0]}.json`));
      return save({...pick(old, SYSTEM_KEYS), ...Object.fromEntries(Object.entries(back).filter(([key]) => !SYSTEM_KEYS.includes(key))), rev: old.rev + 1, updatedAt: now(), undoneTo: back.rev}, old);
    },
    async setOrigin(id, origin) { const old = await read(id); if (!old) throw lessonError(`没有课件 ${id}`); return save({...old, origin, updatedAt: now()}, old); },
    async publish(id, expectedRev = null) {
      return locked(id, async () => {
        const old = await read(id);
        if (!old) throw lessonError(`没有课件 ${id}`);
        if (expectedRev !== null && expectedRev !== old.rev)
          throw Object.assign(lessonError('课件刚被改过，请刷新后再发布'), {code:'LESSON_STALE'});
        const previous = await this.published(id);
        if (previous?.rev===old.rev && previous.frozen) return previous;
        const at = now();
        const draft = {...old, status:'published', publishedRev:old.rev, publishedAt:at};
        // Re-publishing an unchanged, withdrawn revision reuses its original bytes.
        const archived = await this.edition(id, old.rev);
        const images = archived?.frozen ? archived.images : {};
        // A saved diagram belongs to the edition, not to the mutable path in the draft.
        if (!archived?.frozen) for (const name of Object.keys(old.images ?? {})) {
          const image = await this.readImage(id, name, old);
          if (!image) throw lessonError(`请先在预览中确认图片「${name}」已加载再发布`);
          const file = 'images/edition-' + createHash('sha256').update(image.bytes).digest('hex');
          await writeFile(join(home(id), file), image.bytes, {mode:0o600});
          await writeJson(join(home(id), file+'.json'), {type:image.type});
          images[name] = {file};
        }
        const lesson = {...draft, images, frozen:true};
        const releases = join(home(id), 'editions');
        await mkdir(releases, {recursive:true, mode:0o700});
        if (previous && previous.rev !== old.rev && !await this.edition(id, previous.rev))
          await writeJson(join(releases,previous.rev+'.json'),previous);
        if (!archived?.frozen) await writeJson(join(releases, old.rev+'.json'), lesson);
        await writeJson(join(home(id), 'published.json'), lesson);
        await persist(draft);
        return lesson;
      });
    },
    async unpublish(id) {
      return locked(id, async () => {
        const old = await read(id);
        if (!old) throw lessonError(`没有课件 ${id}`);
        await rm(join(home(id), 'published.json'), {force:true});
        const {publishedRev, publishedAt, ...rest} = old;
        return persist({...rest, status:'draft'});
      });
    },
    async remove(id) { if (!await read(id)) throw lessonError(`没有课件 ${id}`); await rm(home(id), {recursive: true, force: true}); return true; },
    /** Has the lesson changed since `rev`? (the preview's live refresh) */
    async revOf(id) { try { return (await stat(join(home(id), 'lesson.json'))).mtimeMs; } catch { return 0; } },
    imagePath: (id, file) => join(home(id), file),
    imageFile: query => `images/${createHash('sha256').update(String(query)).digest('hex').slice(0, 24)}`,
    // (A picture given by URL is kept under its URL too: giving another URL for the name replaces the one shown.)
    async saveImage(id, query, {bytes, type}, url = '') {
      await mkdir(join(home(id), 'images'), {recursive: true, mode: 0o700});
      const file = this.imageFile(url ? `${query}\n${url}` : query);
      await writeFile(join(home(id), file), bytes, {mode: 0o600});
      await writeJson(join(home(id), `${file}.json`), {query, type, at: now()});
      return file;
    },
    async readImage(id, query, edition = null) {
      const lesson = edition ?? await read(id);
      if (lesson?.id !== id) return null;
      const given = lesson.images?.[query];
      const file = given?.file ?? this.imageFile(given?.url ? `${query}\n${given.url}` : query);
      try {
        const bytes = await readFile(join(home(id), file));
        const meta = await readJson(join(home(id), `${file}.json`)).catch(() => ({}));
        return {bytes, type: meta.type ?? sniff(bytes)};
      } catch { return null; }
    },
  };
}
const sniff = bytes => bytes[0] === 0x89 ? 'image/png' : bytes[0] === 0x52 ? 'image/webp' : bytes[0] === 0x47 ? 'image/gif' : 'image/jpeg';

/** Whether `key` opens `lesson` (its preview key), compared in constant time. */
export function lessonKeyOk(lesson, key) {
  if (!lesson?.token || typeof key !== 'string' || key.length !== lesson.token.length) return false;
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ lesson.token.charCodeAt(i);
  return diff === 0;
}

/** What a listing shows of a lesson. */
export const lessonSummary = lesson => ({id: lesson.id, title: lesson.title, subtitle: lesson.subtitle || '', audience: lesson.audience || '', minutes: lesson.minutes,
  screens: lesson.screens.length, status: lesson.status, rev: lesson.rev, publishedRev: lesson.publishedRev ?? null,
  changedSincePublish: lesson.status === 'published' && lesson.publishedRev !== lesson.rev, updatedAt: lesson.updatedAt, cover: lesson.cover || ''});

// Publishing is the voice catalogue boundary. Never return author metadata,
// a mutable draft or an arbitrary first match for an ambiguous request.
export async function resolvePublishedLesson(store, query) {
  const plain = value => String(value ?? '').replace(/[\s\p{P}\p{S}]/gu,'').toLowerCase();
  const input = plain(query);
  if (!input) return null;
  // Some models pass the whole utterance rather than just the title.
  // Preserve literal matches; remove audience and demonstratives only around
  // a request to teach, not from the middle of a published title.
  const wanted = input
    .replace(/^(?:小?v)?(?:请|麻烦)?(?:现在)?(?:我们)?(?:开始)?(?:帮我)?(?:给.{1,12}?)?(?:讲讲|讲一下|讲|上|打开|播放|来)/u,'')
    .replace(/^(?:那|这|一)(?:堂|节|门|个)/u,'')
    .replace(/(?:的|那堂|这堂|一节|这节)?(?:课件|课程|课)(?:吧|呀|啊)?$/u,'');
  const ranked = [];
  for (const row of await store.list()) {
    if (row.status !== 'published') continue;
    const lesson = await store.published(row.id).catch(()=>null);
    if (!lesson || lesson.status !== 'published') continue;
    // "用 X 讲明白 Y" is often spoken as "X Y". Keep tie handling below.
    const title=plain(lesson.title);
    const short=title.replace(/^用(.{2,}?)讲(?:明白|清楚|透)?(.{2,})$/u,'$1$2');
    const names = [plain(lesson.id),title,short].filter(Boolean);
    const score = names.includes(input) || names.includes(wanted) ? 3 :
      wanted.length >= 2 && names.some(n=>n.includes(wanted)||n.length>=2&&wanted.includes(n)) ? 2 :
      wanted.length >= 2 && [lesson.subtitle,...lesson.screens.map(x=>x.title)].some(x=>plain(x).includes(wanted)) ? 1 : 0;
    if (score) ranked.push({score,lesson});
  }
  ranked.sort((a,b)=>b.score-a.score);
  if (!ranked.length || ranked[0].score===ranked[1]?.score) return null;
  const {token,origin,...lesson} = ranked[0].lesson;
  return lesson;
}
