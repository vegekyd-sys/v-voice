// HTTP for lessons: the preview page, the lesson it reads, its pictures, its lines said in V's voice, live refresh,
// and publishing. A lesson's page is opened by its own key (the preview link V sends); nothing here uses or grants
// the caller's phone access. Lessons are made and changed only by talking to V (in the chat, or on a call): the
// pages show them and publish them, and have nowhere to write to V.
import {trial} from './lesson-trial.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {lessonIdValid, lessonKeyOk, lessonSummary} from './lesson-store.mjs';
import {lessonsAdminPage, lessonsListPayload} from './lesson-admin.mjs';

const here = import.meta.dirname;
const LESSON_PAGE = /^\/lesson\/([a-z0-9][a-z0-9-]{2,47})\/?$/u;
const LESSON_API = /^\/api\/lesson\/([a-z0-9][a-z0-9-]{2,47})(\/(?:events|image|publish|rev|teach|speak))?$/u;
const escapeJson = value => JSON.stringify(value).replace(/</gu, '\\u003c');
const escapeHtml = value => String(value).replace(/[&<>"']/gu, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));

/** What the page may see of a lesson: everything but its key and where its conversation is. */
export const publicLesson = lesson => { const {token, origin, ...rest} = lesson; return rest; };

/**
 * `store`: lesson-store.mjs. `photos`: the board's picture finder (board-photo.mjs) with `search`, V's web search.
 * `gateway`: the Gateway client, for V's web search when a picture is looked for. `playUrl(lesson)`: where a call
 * teaches it, or ''. `speech(text)`: a line said in V's voice ({audio, mime}), for the preview's rehearsal; null: silent.
 */
export function createLessonRoutes({store, basePath = '', photos = null, search = null, gateway = null, agentId = 'makaron', playUrl = () => '', teach = null, speech = null, grantLessonVisitor = null, hasLessonVisitor = null, log = () => {}} = {}) {
  const bundle = () => readFile(join(here, 'lesson-bundle.mjs'));
  const send = (res, status, body, type = 'application/json; charset=utf-8') => { res.writeHead(status, {'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer'}); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
  const readBody = async (req, limit = 16384) => { let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > limit) throw Object.assign(new Error('太长了'), {status: 413}); } try { return JSON.parse(raw || '{}'); } catch { return {}; } };
  const opened = async (id, key) => { const lesson = lessonIdValid(id) ? await store.read(id) : null; return lesson && lessonKeyOk(lesson, key) ? lesson : null; };
  // A picture asked for once is kept with the lesson: the preview and every class show the same one.
  const finding = new Map();
  async function picture(lesson, query) {
    const kept = await store.readImage(lesson.id, query);
    if (kept) return kept;
    if (!finding.has(`${lesson.id}\n${query}`)) finding.set(`${lesson.id}\n${query}`, (async () => {
      const given = lesson.images?.[query];
      let found = null;
      if (given?.url) {
        const response = await fetch(given.url, {signal: AbortSignal.timeout(15000)}).catch(() => null);
        const type = response?.headers.get('content-type') ?? '';
        if (response?.ok && /^image\//u.test(type)) { found = {bytes: Buffer.from(await response.arrayBuffer()), type}; await store.saveImage(lesson.id, query, found, given.url); return found; }
      }
      // (V's own web search, in the lesson's conversation, for what the encyclopedias have no picture of: as a call's board does.)
      const look = search ?? (gateway ? text => gateway.request('tools.invoke', {agentId, sessionKey: lesson.origin?.sessionKey ?? `agent:${agentId}:main`, name: 'web_search', args: {query: text, count: 5}}, {timeoutMs: 12000}) : null);
      found ??= photos ? await photos.find(query, look ? {search: look} : {}).catch(() => null) : null;
      if (found) await store.saveImage(lesson.id, query, found);
      return found;
    })().finally(() => setTimeout(() => finding.delete(`${lesson.id}\n${query}`), 30000)));
    return finding.get(`${lesson.id}\n${query}`);
  }

  // A line said once is kept (by its words): the rehearsal plays it again, and the next line is fetched ahead.
  const voiced = new Map();
  function voice(text) {
    const key = createHash('sha256').update(text).digest('hex');
    if (!voiced.has(key)) {
      voiced.set(key, speech(text).catch(error => { voiced.delete(key); throw error; }));
      while (voiced.size > 400) voiced.delete(voiced.keys().next().value);
    }
    return voiced.get(key);
  }

  return {
    /** A picture for one of a lesson's names (found once, kept with the lesson): shared with the classroom. */
    picture,
    /** Handles the request when it is a lesson's; returns false otherwise. */
    async handle(req, res, {pathname, url}) {
      if (req.method === 'GET' && pathname === '/lesson-bundle.mjs') { send(res, 200, await bundle(), 'text/javascript; charset=utf-8'); return true; }
      if (req.method === 'GET' && pathname === '/lesson.css') { send(res, 200, await readFile(join(here, 'lesson.css')), 'text/css; charset=utf-8'); return true; }
      // The lessons desk (agent first): every lesson listed, each opening its preview. Changes go through V.
      if (req.method === 'GET' && pathname === '/lessons') {
        const given = url.searchParams.get('k') ?? '';
        const rows = await store.list();
        const anyKey = Boolean(given) && rows.some(row => lessonKeyOk(row, given));
        const own = hasLessonVisitor?.(req);
        if (!anyKey && !own) { send(res, 403, '<!doctype html><meta charset="utf-8"><title>V 课件</title><p style="font:16px system-ui;padding:40px">请从任意一堂课的预览链接进入（链接里带着钥匙）。</p>', 'text/html; charset=utf-8'); return true; }
        if (anyKey) grantLessonVisitor?.(req, res);
        // (A lesson's key shows that lesson; only the entry's own browser sees every lesson and its key — PR #432 review.)
        send(res, 200, lessonsAdminPage({lessons: lessonsListPayload(own ? rows : rows.filter(row => lessonKeyOk(row, given))), key: anyKey ? given : ''}), 'text/html; charset=utf-8');
        return true;
      }
      if (req.method === 'GET' && pathname === '/api/lessons') {
        const given = url.searchParams.get('k') ?? '';
        const rows = await store.list();
        const anyKey = Boolean(given) && rows.some(row => lessonKeyOk(row, given));
        const own = hasLessonVisitor?.(req);
        if (!anyKey && !own) { send(res, 403, {error: '没有权限'}); return true; }
        send(res, 200, {lessons: lessonsListPayload(own ? rows : rows.filter(row => lessonKeyOk(row, given)))}); return true;
      }
      const view = async id => {
        const key = url.searchParams.get('k');
        if (key || !grantLessonVisitor || req.method!=='GET') return opened(id,key);
        const published=await store.published(id);
        return published && await trial(store,id).allowed(req,published) ? published : null;
      };
      const page = LESSON_PAGE.exec(pathname);
      if (page && req.method === 'GET') {
        const lesson = await view(page[1]);
        if (!lesson) { send(res, 404, '<!doctype html><meta charset="utf-8"><title>没有这堂课</title><p style="font:16px system-ui;padding:40px">这堂课不存在，或者链接已经失效。</p>', 'text/html; charset=utf-8'); return true; }
        grantLessonVisitor?.(req, res);
        const boot = {id: lesson.id, key: url.searchParams.get('k') || '', playUrl: playUrl(lesson)};
        send(res, 200, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<base href="${escapeHtml(basePath)}/"><title>${escapeHtml(lesson.title)} · 课件预览</title><meta name="robots" content="noindex">
<link rel="icon" type="image/svg+xml" href="./assets/v-voice-icon.svg"><link rel="stylesheet" href="./styles.css"><link rel="stylesheet" href="./lesson.css">
<script type="application/json" id="lesson-boot">${escapeJson(boot)}</script></head><body><div id="lesson-app"></div><script type="module" src="./lesson-bundle.mjs"></script></body></html>`, 'text/html; charset=utf-8');
        return true;
      }
      const call = LESSON_API.exec(pathname);
      if (!call) return false;
      const isTrial=!url.searchParams.get('k');
      const lesson = await view(call[1]);
      if (!lesson) { send(res, 404, {error: '没有这堂课'}); return true; }
      const part = call[2] ?? '';
      if (isTrial && (!['','/image','/speak','/rev'].includes(part) || (part==='/image' && !Object.hasOwn(lesson.images??{},url.searchParams.get('q'))))) { send(res,403,{error:'仅限试课'}); return true; }
      if (!part && req.method === 'GET') { send(res, 200, publicLesson(lesson)); return true; }
      if (part === '/events' && req.method === 'GET') {
        res.writeHead(200, {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', connection: 'keep-alive'});
        let last = await store.revOf(lesson.id), beat = 0;
        res.write(`event: rev\ndata: ${lesson.rev}\n\n`);
        const timer = setInterval(async () => {
          const now = await store.revOf(lesson.id);
          if (now !== last) { last = now; res.write(`event: rev\ndata: ${now}\n\n`); }
          else if (++beat % 25 === 0) res.write(': keep\n\n');
        }, 400);
        res.once('close', () => clearInterval(timer));
        return true;
      }
      // The classroom's live state (the call in lesson mode): the current screen, its edits, whether it is being
      // rewritten, explain/silent, and how far the voice has got. Opened by the lesson's key, read-only.
      if (part === '/teach' && req.method === 'GET') {
        if (!teach) { send(res, 404, {error: '教学版还没打开'}); return true; }
        const voiceSessionId = url.searchParams.get('voiceSessionId') ?? '';
        const state = teach.get(voiceSessionId)?.lesson.id === lesson.id ? teach.state(voiceSessionId) : null;
        if (!state) { send(res, 404, {error: '这堂课还没开始'}); return true; }
        res.writeHead(200, {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', connection: 'keep-alive'});
        const push = value => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(value)}\n\n`); };
        push(state);
        const unsubscribe = teach.subscribe(voiceSessionId, push);
        const beat = setInterval(() => { if (!res.writableEnded) res.write(': keep\n\n'); }, 10000);
        res.once('close', () => { unsubscribe(); clearInterval(beat); });
        return true;
      }
      if (part === '/teach' && req.method === 'POST') {
        if (!teach) { send(res, 404, {error: '教学版还没打开'}); return true; }
        const body = await readBody(req);
        const voiceSessionId = typeof body.voiceSessionId === 'string' ? body.voiceSessionId : '';
        if (teach.get(voiceSessionId)?.lesson.id !== lesson.id) { send(res, 404, {error: '这堂课还没开始'}); return true; }
        if (body.action === 'mode') { const next = teach.setMode(voiceSessionId, body.mode); send(res, 200, {ok: true, state: next}); return true; }
        if (body.action === 'goto') { const next = teach.goto(voiceSessionId, body.index); send(res, 200, {ok: true, state: next}); return true; }
        if (body.action === 'resume') { send(res, 200, {ok: true, state: teach.resume(voiceSessionId)}); return true; }
        if (body.action === 'start') { teach.start(voiceSessionId); send(res, 200, {ok: true, state: teach.state(voiceSessionId)}); return true; }
        send(res, 400, {error: '没有这个操作'}); return true;
      }
      // The preview follows edits by asking for the file's timestamp (the candidate's tunnel buffers event streams).
      if (part === '/rev' && req.method === 'GET') { send(res, 200, {mtime: await store.revOf(lesson.id)}); return true; }
      if (part === '/image' && req.method === 'GET') {
        const query = url.searchParams.get('q') ?? '';
        if (!query || query.length > 60) { send(res, 400, {error: '缺图片名'}); return true; }
        const found = await picture(lesson, query);
        if (!found) { send(res, 404, {error: '没有找到这张图'}); return true; }
        res.writeHead(200, {'content-type': found.type, 'content-length': found.bytes.length, 'cache-control': 'private, max-age=600', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer'});
        res.end(found.bytes); return true;
      }
      if (part === '/publish' && req.method === 'POST') {
        const body = await readBody(req);
        if (Number.isInteger(body.rev) && body.rev !== lesson.rev) { send(res, 409, {error: `课件刚被改过（现在是第 ${lesson.rev} 版），看一眼再发布`}); return true; }
        const done = await store.publish(lesson.id);
        log({type: 'lesson.published', id: lesson.id, rev: done.rev, from: 'preview'});
        send(res, 200, lessonSummary(done)); return true;
      }
      // One line of a screen's script in V's voice (the screen and line are named, never free text).
      if (part === '/speak' && req.method === 'GET') {
        const screen = lesson.screens?.find(item => item.id === url.searchParams.get('s'));
        const text = screen?.say?.[Number(url.searchParams.get('l'))];
        if (typeof text !== 'string' || !text.trim()) { send(res, 404, {error: '没有这一句'}); return true; }
        if (!speech) { send(res, 503, {error: '暂时没有声音'}); return true; }
        try {
          const said = await voice(text);
          res.writeHead(200, {'content-type': said.mime, 'content-length': said.audio.length, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer'});
          res.end(said.audio);
        } catch (error) { log({type: 'lesson.speak-failed', id: lesson.id, error: String(error?.message ?? error).slice(0, 160)}); send(res, 502, {error: '这一句没有读出来'}); }
        return true;
      }
      send(res, 405, {error: '不支持'}); return true;
    },
  };
}
