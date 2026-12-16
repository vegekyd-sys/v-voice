// HTTP for lessons: the preview page, the lesson it reads, its pictures, live refresh, publishing, and the
// conversation with V beside it. A lesson's page is opened by its own key (the preview link V sends); nothing here
// uses or grants the caller's phone access. Writing to V from the page goes into the one chat the lesson belongs to.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {lessonIdValid, lessonKeyOk, lessonSummary} from './lesson-store.mjs';
import {lessonsAdminPage, lessonsListPayload} from './lesson-admin.mjs';

const here = import.meta.dirname;
const LESSON_PAGE = /^\/lesson\/([a-z0-9][a-z0-9-]{2,47})\/?$/u;
const LESSON_API = /^\/api\/lesson\/([a-z0-9][a-z0-9-]{2,47})(\/(?:events|image|publish|chat|rev|teach))?$/u;
const escapeJson = value => JSON.stringify(value).replace(/</gu, '\\u003c');
const escapeHtml = value => String(value).replace(/[&<>"']/gu, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));

/** What the page may see of a lesson: everything but its key and where its conversation is. */
export const publicLesson = lesson => { const {token, origin, ...rest} = lesson; return {...rest, chat: Boolean(origin?.sessionKey)}; };

/** One readable row of the lesson's conversation (chat.history message), or null. */
export function chatRow(message) {
  if (!['user', 'assistant'].includes(message?.role)) return null;
  const parts = typeof message.content === 'string' ? [message.content] : Array.isArray(message.content) ? message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text) : [];
  let text = parts.join('\n').replace(/\[\[[a-z_:]+[^\]]*\]\]/gu, '').trim();
  if (!text || text === 'NO_REPLY' || text.startsWith('{')) return null;
  if (message.role === 'user') {
    const name = message.__openclaw?.senderName;
    if (name && text.startsWith(name)) text = text.slice(name.length).replace(/^\s*[:：]\s*/u, '');
    const page = /^（来自课件预览页[^）]*）/u.exec(text);
    if (page) return {role: 'user', text: text.slice(page[0].length).slice(0, 1200), at: message.timestamp ?? null, fromPage: true};
  }
  return {role: message.role, text: text.slice(0, 1200), at: message.timestamp ?? null};
}

/**
 * The turns of the chat that are about this lesson: what was said to V about it (from the preview page, or naming it
 * in the chat) since it was made, and V's answers to those. The rest of the chat is not the page's to show: anyone
 * with the preview link sees this panel.
 */
export function lessonTurns(rows, lesson) {
  const since = Date.parse(lesson.createdAt ?? '') - 10 * 60 * 1000;
  const names = [lesson.id, lesson.title, ...(lesson.screens ?? []).map(screen => screen.title)].filter(name => typeof name === 'string' && name.length >= 3);
  const about = text => /课件|这堂课|这节课|讲稿|第\s*[0-9一二三四五六七八九十]+\s*屏|发布/u.test(text) || names.some(name => text.includes(name));
  const kept = [];
  let following = false;
  for (const row of rows) {
    if (Number.isFinite(since) && Number.isFinite(row.at) && row.at < since) continue;
    if (row.role === 'user') { following = row.fromPage || about(row.text); if (following) kept.push(row); }
    else if (following) kept.push({...row, text: row.text.replace(/\*\*/gu, '')});
  }
  return kept.map(({fromPage, ...row}) => row);
}

/**
 * `store`: lesson-store.mjs. `photos`: the board's picture finder (board-photo.mjs) with `search`, V's web search.
 * `gateway`: the Gateway client, for the lesson's conversation. `playUrl(lesson)`: where a call teaches it, or ''.
 */
export function createLessonRoutes({store, basePath = '', photos = null, search = null, gateway = null, agentId = 'makaron', playUrl = () => '', teach = null, grantLessonVisitor = null, hasLessonVisitor = null, log = () => {}} = {}) {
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

  async function chat(lesson, text) {
    const origin = lesson.origin;
    const message = `（来自课件预览页「${lesson.title}」，课件 id ${lesson.id}，第 ${lesson.rev} 版）${text}`;
    const accepted = await gateway.request('agent', {message, agentId, sessionKey: origin.sessionKey, ...(origin.to ? {deliver: true, channel: origin.channel ?? 'feishu', to: origin.to} : {}), ...(origin.accountId ? {accountId: origin.accountId} : {}), idempotencyKey: `lesson-${lesson.id}-${randomUUID()}`}, {timeoutMs: 30000});
    const runId = accepted?.runId;
    if (runId) await gateway.request('agent.wait', {runId, timeoutMs: 240000}, {timeoutMs: 250000}).catch(error => log({type: 'lesson.chat-wait', id: lesson.id, error: String(error?.message ?? error).slice(0, 200)}));
    return {runId: runId ?? null};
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
        if (!anyKey && !hasLessonVisitor?.(req)) { send(res, 403, '<!doctype html><meta charset="utf-8"><title>V 课件</title><p style="font:16px system-ui;padding:40px">请从任意一堂课的预览链接进入（链接里带着钥匙）。</p>', 'text/html; charset=utf-8'); return true; }
        if (anyKey) grantLessonVisitor?.(req, res);
        send(res, 200, lessonsAdminPage({lessons: lessonsListPayload(rows), key: anyKey ? given : ''}), 'text/html; charset=utf-8');
        return true;
      }
      if (req.method === 'GET' && pathname === '/api/lessons') {
        const given = url.searchParams.get('k') ?? '';
        const rows = await store.list();
        const anyKey = Boolean(given) && rows.some(row => lessonKeyOk(row, given));
        if (!anyKey && !hasLessonVisitor?.(req)) { send(res, 403, {error: '没有权限'}); return true; }
        send(res, 200, {lessons: lessonsListPayload(rows)}); return true;
      }
      if (req.method === 'POST' && pathname === '/api/lessons/chat') {
        const given = url.searchParams.get('k') ?? '';
        const rows = await store.list();
        const anyKey = Boolean(given) && rows.some(row => lessonKeyOk(row, given));
        if (!anyKey && !hasLessonVisitor?.(req)) { send(res, 403, {error: '没有权限'}); return true; }
        if (!gateway) { send(res, 409, {error: 'V 暂时没连上，稍后再试'}); return true; }
        const body = await readBody(req);
        const text = typeof body.text === 'string' ? body.text.replace(/\s+/gu, ' ').trim().slice(0, 1000) : '';
        if (!text) { send(res, 400, {error: '没有内容'}); return true; }
        const origin = rows.find(row => row.origin?.sessionKey)?.origin;
        const sessionKey = origin?.sessionKey ?? `agent:${agentId}:main`;
        try {
          const accepted = await gateway.request('agent', {message: `（来自课件后台「全部讲稿」页面）${text}`, agentId, sessionKey,
            ...(origin?.to ? {deliver: true, channel: origin.channel ?? 'feishu', to: origin.to} : {}), ...(origin?.accountId ? {accountId: origin.accountId} : {}),
            idempotencyKey: `lesson-desk-${randomUUID()}`}, {timeoutMs: 30000});
          log({type: 'lesson.desk-chat', chars: text.length});
          send(res, 200, {ok: true, runId: accepted?.runId ?? null});
        } catch (error) { log({type: 'lesson.desk-chat-failed', error: String(error?.message ?? error).slice(0, 200)}); send(res, 502, {error: 'V 暂时没收到，稍后再试'}); }
        return true;
      }
      const page = LESSON_PAGE.exec(pathname);
      if (page && req.method === 'GET') {
        const lesson = await opened(page[1], url.searchParams.get('k'));
        if (!lesson) { send(res, 404, '<!doctype html><meta charset="utf-8"><title>没有这堂课</title><p style="font:16px system-ui;padding:40px">这堂课不存在，或者链接已经失效。</p>', 'text/html; charset=utf-8'); return true; }
        grantLessonVisitor?.(req, res);
        const boot = {id: lesson.id, key: url.searchParams.get('k'), playUrl: playUrl(lesson)};
        send(res, 200, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<base href="${escapeHtml(basePath)}/"><title>${escapeHtml(lesson.title)} · 课件预览</title><meta name="robots" content="noindex">
<link rel="icon" type="image/svg+xml" href="./assets/v-voice-icon.svg"><link rel="stylesheet" href="./styles.css"><link rel="stylesheet" href="./lesson.css">
<script type="application/json" id="lesson-boot">${escapeJson(boot)}</script></head><body><div id="lesson-app"></div><script type="module" src="./lesson-bundle.mjs"></script></body></html>`, 'text/html; charset=utf-8');
        return true;
      }
      const call = LESSON_API.exec(pathname);
      if (!call) return false;
      const lesson = await opened(call[1], url.searchParams.get('k'));
      if (!lesson) { send(res, 404, {error: '没有这堂课'}); return true; }
      const part = call[2] ?? '';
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
      if (part === '/chat') {
        if (!gateway || !lesson.origin?.sessionKey) { send(res, 409, {error: '这堂课没有关联的对话'}); return true; }
        if (req.method === 'GET') {
          const history = await gateway.request('chat.history', {agentId, sessionKey: lesson.origin.sessionKey, limit: 40, maxChars: 30000}, {timeoutMs: 10000}).catch(() => null);
          const messages = lessonTurns((history?.messages ?? []).map(chatRow).filter(Boolean), lesson).slice(-30);
          send(res, 200, {messages}); return true;
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const text = typeof body.text === 'string' ? body.text.replace(/\s+/gu, ' ').trim().slice(0, 1000) : '';
          if (!text) { send(res, 400, {error: '没有内容'}); return true; }
          log({type: 'lesson.chat', id: lesson.id, chars: text.length});
          try { send(res, 200, await chat(lesson, text)); }
          catch (error) { log({type: 'lesson.chat-failed', id: lesson.id, error: String(error?.message ?? error).slice(0, 200)}); send(res, 502, {error: 'V 暂时没收到，稍后再试'}); }
          return true;
        }
      }
      send(res, 405, {error: '不支持'}); return true;
    },
  };
}
