// What a call's board looked like, kept after the call, beside its report.
//
// While a call is on, the board lives only in the director (board-director.mjs) and is
// dropped when the call ends. This keeps, for each call, every version of each page as it
// was put up and when: a "frame" names the pages on the canvas at a moment and the one V
// was on. Looking back at the call (the call report's page), the board is shown as it was
// at each line of the conversation. The photographs on those pages are copied out of the
// finder's short-lived cache into the call's own folder, so they last as long as the record.
//
// The record is private: it sits with the call report, and is read only through the report,
// which only the conversation that made the call may open (conversation-calls.mjs read).
import {createHash} from 'node:crypto';
import {lstat, mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {scenePictures, zoneId} from './board-scene.mjs';

export const BOARD_HISTORY_VERSION = 1;
const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/u;
const PHOTO_NAME = /^[0-9a-f]{32}\.(?:jpg|png|webp|gif)$/u;
const EXTENSIONS = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif'};
export const PHOTO_TYPES = Object.freeze(Object.fromEntries(Object.entries(EXTENSIONS).map(([type, end]) => [end, type])));

// A page as it is kept: what is drawn on it, not where V's voice has got to on it (`focus`
// follows the voice and is worked out again from the conversation) or its revision count.
// Keep a stable link in the replay, not Google's map, caller fix, route or
// perishable place details. A map with companion cards only needs one set.
function keptPage(page) {
  const {rev: _rev, focus: _focus, pending: _pending, ...rest} = page;
  const ids = new Set(page.blocks.filter(b => b.t === 'places').flatMap(b => b.items.map(p => p.googlePlaceId)));
  const blocks = page.blocks.flatMap(block => {
    const map = block.t === 'map' && block.datum === 'wgs84';
    if (!map && (block.t !== 'places' || !block.items.some(p => p.googlePlaceId))) return [block];
    const rows = map ? block.spots.filter(p => !ids.has(p.googlePlaceId)) : block.items;
    if (!rows.length) return [];
    const items = rows.map((item, i) => item.googlePlaceId
      ? {id: item.id, h: '地点 ' + (i + 1), googlePlaceId: item.googlePlaceId}
      : item);
    return [{id: block.id, t: 'places', ...(block.datum ? {datum: block.datum} : {}), items, ...(!map && block.h ? {h: block.h} : {})}];
  });
  return {...rest, blocks};
}
export const photoName = (query, type) => EXTENSIONS[type] ? createHash('sha256').update('board-history:' + query).digest('hex').slice(0, 32) + '.' + EXTENSIONS[type] : '';

/**
 * `board`: the director ({canvas(id)}). `photos`: the photo finder ({cached(query)}), `assets`: the
 * call's shelf of made things ({page(owner)}); either may be missing. The board is looked at every
 * `everyMs` while a call is watched, and kept when the call is finished.
 */
export function createBoardHistory({directory, board, photos = null, assets = null, now = Date.now, everyMs = 1000,
  setTimer = setInterval, clearTimer = clearInterval, maxFrames = 2000, maxPages = 400, audit = () => {}} = {}) {
  if (!directory || !board?.canvas) return null;
  const calls = new Map(), writes = new Set();
  const sample = (id, call) => {
    let canvas;
    try { canvas = board.canvas(id); } catch { return; }
    const zones = (canvas?.zones ?? []).filter(page => page?.blocks?.length);
    if (!zones.length && !call.frames.length) return;
    const ids = [];
    for (const page of zones) {
      const kept = keptPage(page), key = JSON.stringify(kept);
      let pageId = call.keys.get(key);
      if (!pageId) {
        if (call.keys.size >= maxPages) { call.truncated = true; return; }
        pageId = 'p' + (call.keys.size + 1);
        call.keys.set(key, pageId); call.pages[pageId] = kept;
      }
      ids.push(pageId);
    }
    const active = zones.some(page => zoneId(page) === canvas.active) ? canvas.active : zones.length ? zoneId(zones.at(-1)) : '';
    const last = call.frames.at(-1);
    if (last && last.active === active && last.zones.join() === ids.join()) return;
    if (call.frames.length >= maxFrames) { call.truncated = true; return; }
    call.frames.push({at: now(), active, zones: ids});
  };
  const start = id => {
    const call = {startedAt: now(), frames: [], pages: {}, keys: new Map(), truncated: false, timer: null};
    call.timer = setTimer(() => sample(id, call), everyMs);
    call.timer?.unref?.();
    calls.set(id, call);
    return call;
  };
  const folder = id => join(directory, id);
  const save = async (id, call, made) => {
    const record = {v: BOARD_HISTORY_VERSION, voiceSessionId: id, startedAt: call.startedAt, endedAt: now(),
      pages: call.pages, frames: call.frames, photos: {}, assets: made, ...(call.truncated ? {truncated: true} : {})};
    const queries = new Set(Object.values(call.pages).flatMap(page => [...scenePictures(page)]));
    await mkdir(folder(id), {recursive: true, mode: 0o700});
    let missing = 0;
    for (const query of queries) {
      const found = await photos?.cached?.(query).catch(() => null);
      const name = found?.bytes ? photoName(query, found.type) : '';
      if (!name) { missing += 1; continue; }
      await writeFile(join(folder(id), name), found.bytes, {mode: 0o600});
      record.photos[query] = name;
    }
    const path = join(folder(id), 'board.json'), tmp = path + '.tmp';
    await writeFile(tmp, JSON.stringify(record), {mode: 0o600});
    await rename(tmp, path);
    audit({type: 'board.history-saved', voiceSessionId: id, pages: Object.keys(call.pages).length, frames: call.frames.length, photos: Object.keys(record.photos).length, missing});
  };
  // Written in the background; `shelf`: whose shelf of made things to read (the session the call is now).
  const keep = (id, call, shelf) => {
    let made = [];
    try { made = (assets?.page?.(shelf)?.assets ?? []).filter(item => item?.id && item.state === 'ready' && item.url).map(({id: asset, kind, url, name}) => ({id: asset, kind, state: 'ready', url, ...(name ? {name} : {})})); } catch { made = []; }
    const work = save(id, call, made).then(() => true, error => { audit({type: 'board.history-failed', voiceSessionId: id, error: String(error?.code ?? error?.message ?? 'error').slice(0, 60)}); return false; });
    writes.add(work); work.finally(() => writes.delete(work)).catch(() => {});
    return work;
  };
  return {
    /** Start keeping the board of this call (once; a call already watched goes on as it is). */
    watch(id) { if (typeof id === 'string' && SESSION_ID.test(id) && !calls.has(id)) start(id); },
    /** The call of `from` goes on as `to` (its connection was lost and it was dialled again): its record with it. */
    adopt(to, from) {
      const call = calls.get(from);
      if (!call || to === from || !SESSION_ID.test(to ?? '')) return false;
      clearTimer(call.timer); calls.delete(from);
      // (The call before the redial has its own report: it keeps the board as it was when that call was lost.)
      if (call.frames.length) keep(from, {...call, frames: [...call.frames], pages: {...call.pages}}, to);
      const old = calls.get(to);
      if (old) clearTimer(old.timer);
      call.timer = setTimer(() => sample(to, call), everyMs); call.timer?.unref?.();
      calls.set(to, call);
      return true;
    },
    /**
     * The call is over: look at the board one last time (before the director lets it go: call this first)
     * and keep it if anything was drawn. Resolves once it is written.
     */
    finish(id) {
      const call = calls.get(id);
      if (!call) return Promise.resolve(false);
      clearTimer(call.timer); calls.delete(id);
      sample(id, call);
      return call.frames.length ? keep(id, call, id) : Promise.resolve(false);
    },
    /** The kept board of a call, or null. Only for a call whose report the reader may open. */
    async read(id) {
      if (typeof id !== 'string' || !SESSION_ID.test(id)) return null;
      try {
        const path = join(folder(id), 'board.json'), stat = await lstat(path);
        if (!stat.isFile() || stat.size > 20_000_000) return null;
        const record = JSON.parse(await readFile(path, 'utf8'));
        return record?.v === BOARD_HISTORY_VERSION && Array.isArray(record.frames) ? record : null;
      } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    /** A photograph kept with a call's board, by the name the record gives it: {bytes, type} or null. */
    async photo(id, name) {
      if (typeof id !== 'string' || !SESSION_ID.test(id) || !PHOTO_NAME.test(name ?? '')) return null;
      try {
        const path = join(folder(id), name), stat = await lstat(path);
        if (!stat.isFile() || stat.size > 5_000_000) return null;
        return {bytes: await readFile(path), type: PHOTO_TYPES[name.split('.').pop()]};
      } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    get watching() { return calls.size; },
    /** Keep every call still on (the service is stopping), and wait for the records to be written. */
    async flush() { for (const id of [...calls.keys()]) this.finish(id); while (writes.size) await Promise.allSettled([...writes]); },
  };
}
