// Pictures for the call board. The director names a thing ("埃菲尔铁塔",
// "皮卡丘"); this finds a picture of it and returns the image bytes, so the
// page loads it from the Voice service and the caller's browser never talks to
// a third party. Two sources, in order:
//   1. the lead picture of the best-matching Wikipedia article (fast, free);
//   2. V's own web search: the pages it finds usually declare a share picture
//      (og:image), which for a page about the thing is a picture of the thing.
// Lookups carry only the query. Pages and images are fetched without cookies,
// from public https hosts only, with size and time limits.
import {photoName} from './board-scene.mjs';
import {asksOnlyToFind} from './board-assets.mjs';
import {lookup as dnsLookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, readdir, rename, rm, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const WIKIMEDIA = /^(?:upload|thumb)\.wikimedia\.org$/u;
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const clean = query => String(query ?? '').replace(/\s+/gu, ' ').trim().slice(0, 60);
const privateAddress = address => /^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(address)
  || /^(?:::1?$|f[cd]|fe80:|::ffff:(?:0\.|10\.|127\.|169\.254\.|192\.168\.))/iu.test(address);

/** A URL the service may fetch for a picture: https on a public host. */
export async function publicHttps(value, {lookup = dnsLookup} = {}) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443') return null;
  if (isIP(host) || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|corp)$/iu.test(host)) return null;
  try { const found = await lookup(host, {all: true}); if (!found.length || found.some(item => privateAddress(item.address))) return null; } catch { return null; }
  return url;
}
/** The picture a page offers when shared, as an absolute URL. */
export function sharePicture(html, base) {
  const meta = name => {
    for (const tag of html.match(/<meta\b[^>]*>/giu) ?? []) {
      if (!new RegExp(`(?:property|name)\\s*=\\s*["']${name}["']`, 'iu').test(tag)) continue;
      const content = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(tag);
      if (content) return (content[1] ?? content[2]).replace(/&amp;/gu, '&').trim();
    }
    return '';
  };
  const found = meta('og:image(?::secure_url)?') || meta('twitter:image(?::src)?');
  // A site-wide logo says nothing about the thing asked for.
  if (!found || /logo|favicon|sprite|placeholder|default[-_]?(?:share|og|image)|\.svg(?:[?#]|$)/iu.test(found)) return '';
  try { return new URL(found, base).href; } catch { return ''; }
}
const squeeze = value => String(value ?? '').toLowerCase().replace(/[\s·・\-_—()（）]/gu, '');
const attribute = (tag, name) => { const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'iu').exec(tag); return found ? (found[1] ?? found[2]).replace(/&amp;/gu, '&').trim() : ''; };
/**
 * The picture of `query` on a page: an <img> the page itself labels with that
 * name (alt or title). A share picture is only a fallback, and only on a page
 * whose own title is about the thing; otherwise it is usually the site's logo.
 */
export function pagePicture(html, base, query) {
  const wanted = squeeze(query);
  if (!wanted) return '';
  for (const tag of html.match(/<img\b[^>]*>/giu) ?? []) {
    const label = squeeze(attribute(tag, 'alt') || attribute(tag, 'title'));
    if (!label || !label.includes(wanted) || label.length > wanted.length + 24) continue;
    const source = attribute(tag, 'data-src') || attribute(tag, 'data-original') || attribute(tag, 'src');
    const width = Number(attribute(tag, 'width')) || 0;
    if (!source || source.startsWith('data:') || width && width < 80 || /logo|favicon|sprite|icon|avatar|\.svg(?:[?#]|$)/iu.test(source)) continue;
    try { return new URL(source, base).href; } catch { /* next image */ }
  }
  const title = squeeze(/<title[^>]*>([^<]*)<\/title>/iu.exec(html)?.[1]);
  return title.includes(wanted) ? sharePicture(html, base) : '';
}
// The first of several fetches to give a picture; null when none does.
// The first of several ways to a picture that arrives, preferring a small file: a large one
// (an original of 1-2.5 MB) waits up to `graceMs` for a small one (the search's own thumbnail),
// as it would take seconds more to reach a phone across the border (11/21).
const SMALL_PICTURE = 400 * 1024;
// A result none of whose files arrived (timed out, the network or their server failed).
const UNREACHABLE = Symbol('unreachable');
const firstPicture = (ways, graceMs = 1200, preferred = null) => new Promise(resolve => {
  let left = ways.length, best = null, timer = null;
  if (!left) return resolve(null);
  const done = value => { clearTimeout(timer); resolve(value); };
  const settle = () => { if (--left === 0) done(best); };
  for (const way of ways) way.then(found => {
    if (found && (preferred ? preferred(found) : found.bytes.length <= SMALL_PICTURE)) return done(found);
    if (found && (!best || found.bytes.length < best.bytes.length)) { best = found; timer ??= setTimeout(() => done(best), graceMs); }
    settle();
  }, settle);
});
const STOCK = /(?:^|\.)(?:pixabay|699pic|kuaipng|shutterstock|alamy|istockphoto|gettyimages|dreamstime|123rf|depositphotos|freepik|vecteezy|pngtree|nipic|58pic|ibaotu|tukuppt|51yuansu|huaban|duitang|pinterest)\./iu;
const REFERENCE = /(?:^|\.)(?:wikipedia|wikimedia|baike\.baidu|baike\.sogou|moegirl|pokemon|portal-pokemon|pokedex|52poke|nasa|britannica|dpm\.org|gov)\b/iu;
// (Guides, data pages and app downloads too: their pictures are tables and adverts, 11/20.)
const OFF = /简笔画|怎样画|怎么画|教程|壁纸|表情包|头像|涂色|折纸|闪光|shiny|超级进化|mega|同人|手办|周边|logo|icon|图标|矢量|素材|模板|海报|高清图片|配招|攻略|玩法|种族值|招式|技能|性格|努力值|下载|官方版|安卓|手游|一览|排行/iu;
const OFF_ALL = new RegExp(OFF.source, 'giu');
// Words that say what kind of picture is wanted, not what it is of. A search
// written with many of them ("GTA6 预告片 露西娅 杰森 同框 截图") can find
// nothing at all; without them it finds the thing (11/20).
const KIND = /截图|截屏|官方|宣传图|宣传|海报|图片|照片|剧照|高清|壁纸|插画|同框|合照|立绘|画面|配图|大图/gu;
const KIND_WORDS = new Set(['fan', 'art', 'fanart', 'official', 'poster', 'wallpaper', 'screenshot', 'image', 'photo', 'picture', 'hd', 'artwork', 'key']);
// Whether a title names the thing: at least half the Chinese characters of its name (titles
// write 超夢 for 超梦, 航海王1199話 for 航海王1199话). A name with none says nothing either way.
function names(title, name) {
  const chars = [...new Set(String(name).match(/\p{Script=Han}/gu) ?? [])];
  return !chars.length || chars.filter(char => String(title).includes(char)).length >= Math.ceil(chars.length / 2);
}
/** Plainer searches to try when one finds nothing: without the kind-of-picture words, then
 * without its last word too (the thing searched for is written first). */
export function plainerSearches(query) {
  const words = String(query).split(/\s+/u).filter(Boolean);
  const plain = words.map(word => /^[\x00-\x7f]+$/u.test(word) ? (KIND_WORDS.has(word.toLowerCase()) ? '' : word) : word.replace(KIND, '')).filter(Boolean);
  const out = [];
  const add = list => { const text = list.join(' '); if (list.length && text !== words.join(' ') && !out.includes(text)) out.push(text); };
  add(plain);
  if (plain.length > 2) add(plain.slice(0, -1));
  return out;
}
/**
 * How well one image-search result suits a query: is it titled with the name,
 * does it come from somewhere that shows the thing itself rather than stock
 * art, is it a picture of a usable size. Zero or less: not used.
 */
export function rankPicture(item, query) {
  const wanted = squeeze(query), title = squeeze(item?.title), source = String(item?.source ?? '');
  // Every word of the query counts ("特斯拉 Model 3 汽车": the car, not the company's logo).
  const words = String(query).split(/\s+/u).map(squeeze).filter(Boolean);
  let score = 1;
  if (title && title.includes(wanted)) score += 3;
  else if (title) score += words.filter(word => title.includes(word)).length / words.length * 2;
  if (title === wanted) score += 1;
  // The thing searched for is written first. A Chinese title that does not name it is about
  // something else (Mega 烈空坐 for "超梦 Mega进化", a list of the whole Pokedex, 11/20).
  // Half its characters are enough: titles write 超夢 for 超梦, 航海王1199話 for 航海王1199话,
  // 露西亚 for 露西娅. (Only for a thing with a Chinese name: a Chinese title often leaves
  // out "GTA6", and an English title names a Chinese thing in other words.)
  if (words.length > 1 && /\p{Script=Han}/u.test(words[0]) && /\p{Script=Han}/u.test(title) && !names(title, words[0])) score -= 2;
  // An English title that shares no word with a search for a thing with a Chinese name cannot
  // be told to be about it (Mega Beedrill for "超梦 Mega进化 立绘", 11/21): nothing counts for it.
  // (Only for a search of several words: for a bare name the search's own results are sound.)
  if (words.length > 1 && /\p{Script=Han}/u.test(words[0]) && title && !/\p{Script=Han}/u.test(title) && !words.some(word => title.includes(word))) score -= 1;
  if (REFERENCE.test(source)) score += 2;
  if (STOCK.test(source)) score -= 3;
  // What the query itself asks for ("…海报", "…同人图", "超级超梦") is not held against a title.
  const asked = String(query).toLowerCase();
  const off = [...String(item?.title ?? '').matchAll(OFF_ALL)].some(([term]) => !asked.includes(term.toLowerCase()));
  if (off || /logo|icon|sprite|banner/iu.test(String(item?.properties?.url ?? ''))) score -= 3;
  const width = Number(item?.thumbnail?.width) || 0, height = Number(item?.thumbnail?.height) || 0;
  if (width && height) { if (Math.min(width, height) < 160) score -= 2; if (width / height > 2.2 || height / width > 2.2) score -= 1; }
  if (item?.confidence && item.confidence !== 'high') score -= 1;
  return score;
}
// The site a result's picture is on: the page it was found on, as the search names it.
const siteOf = item => { for (const value of [item?.url, item?.properties?.url]) { try { return new URL(value).hostname.toLowerCase().replace(/^www\./u, ''); } catch { /* next */ } } return String(item?.source ?? '').toLowerCase().replace(/^www\./u, '').slice(0, 80); };
const urlsIn = value => { const seen = new Set(); for (const [, url] of JSON.stringify(value ?? '').matchAll(/"url"\s*:\s*"(https:\/\/[^"\\]+)"/gu)) seen.add(url); return [...seen]; };

/**
 * `search(query)` is V's web search (any shape that carries result "url"s);
 * without it only Wikipedia is used. `observe` receives one line per lookup.
 */
export function createPhotoFinder({fetchImpl = fetch, search = null, braveKey = '', braveGapMs = 1100, braveSettleMs = 300, pictureTimeoutMs = 3500, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), lookup = dnsLookup, now = Date.now, observe = () => {}, maxBytes = 1500000, timeoutMs = 9000, ttlMs = 30 * 60000, maxEntries = 96, directory = '',
  // Two weeks on disk (it was a year): only pictures that were looked at and found to be the thing are kept now
  // (`confirm`), and a wrong one that was kept a year came back on every call for a year (11/29). Two weeks still
  // serves the same characters asked for call after call; after that the search, its ranking and what was learnt
  // about its sources (`judged`) are asked again, at the cost of one lookup and one look per name a fortnight.
  keepMs = 14 * 86400000,
  // A picture is kept on disk only once it has been looked at and found right (`confirm`). Where nothing looks
  // at the pictures (the service has no eye) `keepUnchecked` keeps each as it is found, as before.
  keepUnchecked = false,
  // Wikimedia refuses data-centre clients whose agent names no contact page.
  languages = ['zh', 'en'], userAgent = 'VVoiceBoard/0.1 (https://github.com/vegekyd-sys/v-voice)'} = {}) {
  const cache = new Map(), flights = new Map(), prints = new Map(), pinned = new Map();
  // Pictures already found are kept on disk when a directory is given: the
  // same few characters are asked for call after call, and a lookup from the
  // server can take eight seconds.
  // ("r3": pictures kept before they were looked at (r2) are not carried over: 11/29 three of them were wrong.)
  const fileOf = key => join(directory, createHash('sha256').update('r3:' + key).digest('hex').slice(0, 32));
  const kept = async key => {
    if (!directory) return null;
    try {
      const [meta, bytes] = await Promise.all([readFile(fileOf(key) + '.json', 'utf8'), readFile(fileOf(key) + '.bin')]);
      const {type, title, source, host = '', from = [], at} = JSON.parse(meta);
      const value = {bytes, type, title, source, host: String(host), from: Array.isArray(from) ? from.map(String).slice(0, 4) : []};
      return TYPES.has(type) && bytes.length <= maxBytes && now() - at < keepMs && !refused(key, value) ? value : null;
    } catch { return null; }
  };
  const keep = (key, value) => {
    if (!directory) return;
    void mkdir(directory, {recursive: true, mode: 0o700}).then(() => Promise.all([writeFile(fileOf(key) + '.bin', value.bytes, {mode: 0o600}),
      writeFile(fileOf(key) + '.json', JSON.stringify({query: key, type: value.type, title: value.title, source: value.source, host: value.host ?? '', from: value.from ?? [], at: now()}), {mode: 0o600})])).catch(() => {});
  };
  const unkeep = key => { if (directory) for (const end of ['.bin', '.json']) void rm(fileOf(key) + end, {force: true}).catch(() => {}); };
  // Files of an older kind or past their time are taken away once, when the finder first keeps something.
  let swept = !directory;
  const sweep = () => {
    if (swept) return; swept = true;
    void readdir(directory).then(names => Promise.all(names.filter(name => /^[0-9a-f]{32}\.(?:bin|json)$/u.test(name)).map(async name => {
      try { if (now() - (await stat(join(directory, name))).mtimeMs > keepMs) await rm(join(directory, name), {force: true}); } catch { /* next */ }
    }))).catch(() => {});
  };
  // What looking at the pictures has taught (`reject`, `confirm`): for each name, the pictures found not to be the
  // thing (by their bytes and by where they came from), never chosen for that name again; and for each site whose
  // pictures were looked at, how many were wrong and how many right. A site whose pictures were more often wrong
  // ranks lower for every name: in the call of 11/29 a game site's skill table was chosen for a Pokemon because its
  // title named it, and nothing but a look could have told. Kept beside the pictures, for longer than they are.
  const JUDGED_MS = 90 * 86400000;
  const judged = {names: new Map(), hosts: new Map()};
  let judgedLoad, saving = false, dirty = false;
  const printOf = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  // All lookups on the first page must see the same prior decisions.
  const loadJudged = () => judgedLoad ??= (async () => {
    if (directory) try {
      const saved = JSON.parse(await readFile(join(directory, 'judged.json'), 'utf8'));
      for (const [key, entry] of Object.entries(saved?.names ?? {})) if (now() - Number(entry?.at) < JUDGED_MS) judged.names.set(key, {prints: new Set((entry.prints ?? []).map(String)), urls: new Set((entry.urls ?? []).map(String)), at: Number(entry.at)});
      for (const [host, entry] of Object.entries(saved?.hosts ?? {})) if (now() - Number(entry?.at) < JUDGED_MS) judged.hosts.set(host, {bad: Number(entry.bad) || 0, good: Number(entry.good) || 0, at: Number(entry.at)});
    } catch { /* Nothing learnt yet. */ }
  })();
  // A rejection can be followed immediately by confirmation of its replacement.
  // Keep one writer off the call path and publish only whole snapshots.
  const saveJudged = async () => {
    if (!directory) return;
    dirty = true;
    if (saving) return;
    saving = true;
    while (dirty) {
      // Coalesce checks made in the same turn, including during an earlier write.
      await Promise.resolve();
      dirty = false;
      let next;
      try {
        next = join(directory, 'judged.' + randomUUID() + '.tmp');
        const names = Object.fromEntries([...judged.names].slice(-300).map(([key, entry]) => [key, {prints: [...entry.prints].slice(-12), urls: [...entry.urls].slice(-24), at: entry.at}]));
        const hosts = Object.fromEntries([...judged.hosts].slice(-400));
        const snapshot = JSON.stringify({names, hosts});
        await mkdir(directory, {recursive: true, mode: 0o700});
        await writeFile(next, snapshot, {mode: 0o600, flag: 'wx'});
        await rename(next, join(directory, 'judged.json'));
      } catch (error) {
        if (next && error.code !== 'EEXIST') await rm(next, {force: true}).catch(() => {});
      }
    }
    saving = false;
  };
  // (Synchronous once loaded: `find` loads it first.)
  const refused = (key, value) => { const entry = judged.names.get(key); return Boolean(entry && value && (entry.prints.has(printOf(value.bytes)) || (value.from ?? []).some(url => entry.urls.has(url)))); };
  const refusedUrl = (key, url) => Boolean(url && judged.names.get(key)?.urls.has(url));
  // How much lower a site's results rank: one for each picture of it more found wrong than right, three at most.
  const demerit = host => { const entry = host && judged.hosts.get(host); return entry ? Math.min(3, Math.max(0, entry.bad - entry.good)) : 0; };
  const judge = (host, field) => {
    if (!host) return;
    const entry = judged.hosts.get(host) ?? {bad: 0, good: 0, at: 0};
    entry[field]++; entry.at = now();
    judged.hosts.delete(host); judged.hosts.set(host, entry);
    while (judged.hosts.size > 400) judged.hosts.delete(judged.hosts.keys().next().value);
  };
  const get = async (url, signal, accept = '*/*') => {
    const response = await fetchImpl(url, {signal, headers: {'user-agent': userAgent, accept}, redirect: 'follow', credentials: 'omit'});
    if (!response.ok) throw Object.assign(Error('HTTP ' + response.status), {status: response.status});
    return response;
  };
  async function picture(url, signal, source, title) {
    const response = await get(url, signal, 'image/*');
    const type = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!TYPES.has(type)) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    // Under a few kilobytes it is an icon, not a picture of anything.
    if (bytes.length < 4000 || bytes.length > maxBytes) return null;
    return {bytes, type, title: String(title ?? '').slice(0, 80), source, from: [url]};
  }
  // An image search, when a key is provisioned: the first result whose title
  // names the thing (else the first result), as the search's own thumbnail.
  // The plan allows about one request a second, so lookups queue.
  let braveSent = -Infinity, braveAnswered = -Infinity, braveSlowUntil = -Infinity, bravePumping = false, bravePerSecond = 1;
  const braveQueue = [];
  // The plan's rate, as each answer states it (x-ratelimit-limit: "1, 2000" on the free plan,
  // "50, …" on Search): with several a second there is no queue, a page's searches go at once.
  const learnRate = response => {
    const perSecond = Number(String(response?.headers?.get?.('x-ratelimit-limit') ?? '').split(',')[0]);
    if (Number.isFinite(perSecond) && perSecond >= 1) bravePerSecond = perSecond;
    return response;
  };
  // One request to the image search at a time: sent a gap after the one before was sent, and
  // a moment after its answer came back (the service counts requests as they arrive). When a
  // retry is refused too, twice the gap for ten seconds. (A single refusal no longer slows the
  // queue: it happens on most pages however the requests are spaced, and slowing down for it
  // spread a page of six over 12 s, 11/21.) `first`: a retry takes the next turn, so the
  // pictures still come in the order V speaks of them.
  const braveRequest = (ask, begin, first = false) => bravePerSecond >= 5 ? (begin(), ask().then(learnRate)) : new Promise((resolve, reject) => {
    const job = {ask: () => ask().then(learnRate), begin, resolve, reject};
    if (first) braveQueue.unshift(job); else braveQueue.push(job);
    if (!bravePumping) void bravePump();
  });
  async function bravePump() {
    bravePumping = true;
    try {
      while (braveQueue.length) {
        // The first answer of a page tells the plan's rate: on a fast plan the rest go at once.
        if (bravePerSecond >= 5) {
          for (const job of braveQueue.splice(0)) { job.begin(); job.ask().then(job.resolve, job.reject); }
          break;
        }
        const gap = Math.max(braveSent + (now() < braveSlowUntil ? 2 : 1) * braveGapMs, braveAnswered + braveSettleMs) - now();
        if (gap > 0) await wait(gap);
        const job = braveQueue.shift();
        braveSent = now();
        // Time spent queueing is not time spent looking.
        job.begin();
        try { job.resolve(await job.ask()); } catch (error) { job.reject(error); } finally { braveAnswered = now(); }
      }
    } finally { bravePumping = false; }
  }
  // One image search, through the queue.
  async function braveSearch(words, signal, begin) {
    const ask = () => fetchImpl(`https://api.search.brave.com/res/v1/images/search?q=${encodeURIComponent(words)}&count=10&safesearch=strict`,
      {signal, headers: {'x-subscription-token': braveKey, accept: 'application/json'}});
    begin.stop?.();
    let response = await braveRequest(ask, begin);
    // "Too many requests" despite the queue: asked again through the queue, twice at most.
    // (A retry after a plain pause went out beside the next request in the queue and was
    // refused again: two to three pictures of every gallery, 11/20.)
    for (let again = 0; response.status === 429 && again < 2; again++) {
      if (again) braveSlowUntil = now() + 10000;
      begin.stop?.(); response = await braveRequest(ask, begin, true);
    }
    if (!response.ok) throw Error('image search HTTP ' + response.status);
    return ((await response.json())?.results ?? []).filter(item => typeof item?.thumbnail?.src === 'string');
  }
  // The results worth fetching: those `rankPicture` counts for, by its own score; their place
  // in the list only orders them (a good fourth result used to fall below the line, 11/20).
  // (Results it has nothing for or against are not taken: titled only with a site's name,
  // they were tables and adverts.)
  // (Less what looking at a site's pictures has taught of it, `demerit`; never a picture found wrong for this name.)
  function worth(results, query) {
    return results.filter(item => !refusedUrl(query, item.thumbnail?.src) && !refusedUrl(query, item.properties?.url))
      .map((item, index) => ({item, score: rankPicture(item, query) - demerit(siteOf(item)), index})).filter(entry => entry.score > 0)
      .sort((a, b) => (b.score - b.index * .2) - (a.score - a.index * .2)).slice(0, 9);
  }
  // `{value}` with the picture, or `{value: null, why, transient}`: why nothing came, and whether that
  // is an answer ("no picture of it") or only "not just now" (its files did not arrive in time, or the
  // server holding them failed). The second must not be kept as an answer: on a call of 11/25 a
  // picture of 珠江夜景 came back "none" after 5 s, the page took that as final and left the item
  // without its picture, and the same search found it in a second afterwards.
  async function brave(query, signal, begin = () => {}, avoid) {
    if (!braveKey) return {value: null, why: 'no-search'};
    let why = 'no-results', transient = false;
    // A search that finds nothing worth fetching is tried plainer, twice at most.
    for (const words of [query, ...plainerSearches(query)]) {
      const results = await braveSearch(words, signal, begin), ranked = worth(results, query);
      if (!ranked.length) { if (results.length && why === 'no-results') why = 'unranked'; continue; }
      why = 'no-file';
      // Three at a time are fetched at once (one slow file used to hold the others up for seven
      // seconds); the best-ranked usable one wins. When none of three can be fetched, the next
      // three are tried (轰鸣月: the three best were on a site that refuses other sites, 11/21).
      for (let start = 0; start < ranked.length; start += 3) {
        // Each file has 3.5 s: a thumbnail the search could not fetch answered 504 after 5 s,
        // and the next three waited for it (a picture ready at 13.7 s, its search at 7.5 s, 11/21).
        const fileSignal = typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function' ? AbortSignal.any([signal, AbortSignal.timeout(pictureTimeoutMs)]) : signal;
        const tried = ranked.slice(start, start + 3).map(({item}) => (async () => {
          const signal = fileSignal;
          const thumbnail = new URL(item.thumbnail.src);
          if (thumbnail.protocol !== 'https:' || thumbnail.hostname !== 'imgs.search.brave.com') return null;
          // The search's own thumbnail and the picture where it lives are asked
          // together: from this server one of the two is often seconds faster.
          if (avoid?.urls.has(thumbnail.href) || avoid?.urls.has(item.properties?.url)) return null;
          const original = typeof item.properties?.url === 'string' ? await publicHttps(item.properties.url, {lookup}) : null;
          // (A file that did not arrive, or whose server failed, says nothing about the thing: one that
          // arrived and is no picture (an icon, a page) or that its site refuses (403, 404) does.)
          let unreachable = 0;
          const fetchOne = way => way.catch(error => { if (!(error?.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429)) unreachable++; return null; });
          const ways = [picture(thumbnail.href, signal, 'Brave 图片搜索', item.title), ...(original ? [picture(original.href, signal, item.source || original.hostname, item.title)] : [])].map(fetchOne);
          const found = await firstPicture(ways);
          // (Where it is from: the page's site, for what looking at it teaches; both files, so a wrong one is known by either.)
          if (found) { found.host = siteOf(item); found.from = [thumbnail.href, ...(original ? [original.href] : [])]; }
          return found ?? (unreachable === ways.length ? UNREACHABLE : null);
        })().catch(() => UNREACHABLE));
        for (const attempt of tried) {
          const found = await attempt;
          if (found === UNREACHABLE) { transient = true; continue; }
          if (!found) continue;
          // (The same picture under another address: found wrong for this name before.)
          if (refused(query, found) || avoid?.(found)) { why = 'refused'; continue; }
          if (avoid || own(found, query)) return {value: found};
          // A picture another thing already has (a site's logo for two Pokemon, or one view of 广州塔
          // and 珠江 for both): not this thing's. The next results are other files, and each of them
          // passes the same test, so they are tried rather than the thing going without a picture.
          why = 'taken';
        }
      }
      // (Results were ranked and none could be used: a plainer search would rank the same files.)
      break;
    }
    if (signal?.aborted) transient = true;
    return {value: null, why: transient ? 'unreachable' : why, transient};
  }
  // The same file for two different things is a site picture (a franchise
  // logo came back for two different Pokemon), not a picture of either.
  function own(result, query) {
    const print = result.bytes.length + ':' + result.bytes.subarray(0, 64).toString('hex'), owner = prints.get(print);
    if (owner && owner !== query) { prints.set(print, '*'); cache.delete(owner); if (directory && owner !== '*') for (const end of ['.bin', '.json']) void rm(fileOf(owner) + end, {force: true}).catch(() => {}); return false; }
    prints.set(print, query); if (prints.size > 200) prints.delete(prints.keys().next().value);
    return true;
  }
  // The article with exactly this name (or a redirect from it), never a search
  // guess: a search for 小火龙 once returned a person and 喷火龙 a dragon fruit.
  async function wikipedia(query, signal, avoid) {
    let failed = false;
    for (const language of languages) {
      const url = `https://${language}.wikipedia.org/w/api.php?action=query&format=json&titles=${encodeURIComponent(query)}&redirects=1&converttitles=1&prop=pageimages&piprop=thumbnail&pithumbsize=480`;
      let pages;
      try { pages = Object.values((await (await get(url, signal)).json())?.query?.pages ?? {}); } catch { failed = true; continue; }
      const page = pages.find(item => typeof item?.thumbnail?.source === 'string');
      if (!page) continue;
      // A redirect to an article about something else is not this thing: 凯路迪欧 leads to
      // 第五世代寶可夢列表, whose picture is the Pokemon logo (11/21). (超梦 → 超夢 is the same.)
      if (!names(page.title, query)) continue;
      let source;
      try { source = new URL(page.thumbnail.source); } catch { continue; }
      if (source.protocol !== 'https:' || !WIKIMEDIA.test(source.hostname)) continue;
      try { const found = await picture(source.href, signal, '维基百科', page.title); if (found && !refused(query, found) && !avoid?.(found)) return {...found, host: `${language}.wikipedia.org`}; } catch { failed = true; }
    }
    if (failed) throw Error('photo source unavailable');
    return null;
  }
  // A board caption is independent of word order in the image query. Match
  // only a complete, delimited name, not part of another subject's name.
  const namedIn=(query,subject)=>subject?.length>=2 && query!==subject &&
    (' '+query+' ').includes(' '+subject+' ');
  // In a numbered reference catalogue the social preview can be the
  // site's background. Only accept an unlabelled figure when the article
  // URL, its own title and the file all agree on the item number.
  function figure(html,address,title) {
    const id=/\/(\d{1,12})\/?$/u.exec(address.pathname)?.[1];
    if (!id || !title.match(/\d+/gu)?.some(n=>Number(n)===Number(id))) return '';
    for (const tag of html.match(/<img\b[^>]*>/giu)??[]) {
      if (attribute(tag,'alt') || attribute(tag,'title')) continue;
      const src=attribute(tag,'data-src') || attribute(tag,'src');
      if (!src) continue;
      try {
        const img=new URL(src,address);
        const file=/\/(\d{1,12})\.(?:png|webp|jpe?g|avif)$/iu.exec(img.pathname)?.[1];
        if (file && Number(file)===Number(id)) return img.href;
      } catch {}
    }
    return '';
  }
  // Two editions of an article can rank together while only one is
  // reachable. Never follow a canonical link. Use it as evidence only
  // when search independently listed the same reference and path, and
  // the named share image is also the first image in this edition.
  function alternatePicture(html,address,subject,pages) {
    const links=(html.match(/<link\b[^>]*>/giu)??[]).filter(t=>attribute(t,'rel').toLowerCase()==='canonical');
    if (links.length!==1) return '';
    const url=new URL(attribute(links[0],'href'),address);
    if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash ||
        url.pathname==='/' || url.pathname!==address.pathname || !REFERENCE.test(url.hostname)) return '';
    const [, ...parent]=url.hostname.split('.');
    if (parent.length<2 || url.hostname===address.hostname || !address.hostname.endsWith('.'+parent.join('.'))) return '';
    const pathOf = href => href.split(/[?#]/u,1)[0];
    if (!pages.some(p=>pathOf(p)===url.href)) return '';
    const titles=(html.match(/<meta\b[^>]*>/giu)??[]).filter(t=>attribute(t,'property')==='og:title');
    if (titles.length!==1 || squeeze(attribute(titles[0],'content'))!==squeeze(subject)) return '';
    const share=sharePicture(html,address);
    const first=attribute(/<img\b[^>]*>/iu.exec(html)?.[0]??'','src');
    return share && first && pathOf(new URL(first,address).href)===pathOf(share) ? share : '';
  }
  async function web(query, signal, searchNow, subject, begin, avoid) {
    if (!searchNow) return null;
    // A web page labels the subject. Keep the full identifying context
    // for search. Drop only stand-alone picture-type words after a verified
    // caption, never descriptive words from the caption itself.
    const named = namedIn(query,subject);
    const words = named ? [subject,...(' '+query+' ').replace(' '+subject+' ',' ').trim().split(/\s+/u)
      .filter(w=>!KIND_WORDS.has(w.toLowerCase()) && w.replace(KIND,''))].join(' ') : query;
    const pages = urlsIn(await searchNow(words)).slice(0, 5);
    if (signal.aborted) return null;
    // A call-scoped search and its parallel downloads are separate sources.
    // Never spend the downloads' entire allowance waiting for search results.
    if (subject && pages.length) begin();
    // Every page is tried at once; the best-ranked one that has a usable picture wins.
    // Each attempt settles to a picture or null: one that fails after another
    // has already won must not become an unhandled rejection (that ended the
    // Voice process on the Candidate).
    const stop = new AbortController(), downloading = AbortSignal.any([signal,stop.signal]);
    const load = page => (async () => {
      const address = await publicHttps(page, {lookup});
      if (!address || downloading.aborted) return null;
      const response = await get(address.href, downloading, 'text/html');
      if (!/html/iu.test(response.headers.get('content-type') ?? '')) return null;
      const html = (await response.text()).slice(0, 600000);
      // A reference article may name its subject without repeating the
      // category used to look it up. Require both the page's own title
      // and the board's exact subject before trying the shorter caption.
      const title = /<title[^>]*>([^<]*)<\/title>/iu.exec(html)?.[1]??'';
      const matches = named && squeeze(title).includes(squeeze(subject));
      const article = matches && REFERENCE.test(address.hostname);
      let found = pagePicture(html,address.href,words) || (article && pagePicture(html,address.href,subject));
      if (article && (!found || /(?:^|[\/_.-])(?:bg|background)(?:[_.-]|$)/iu.test(new URL(found).pathname)))
        found = figure(html,address,title);
      const alternate = !found && matches && !article && alternatePicture(html,address,subject,pages);
      if (!found && !alternate) return null;
      const image = await publicHttps(found || alternate, {lookup});
      const result = image ? await picture(image.href, downloading, address.hostname, query) : null;
      const owner = article || alternate ? subject : query;
      return result && !downloading.aborted && !refused(query, result) && (avoid ? !avoid(result) : own(result,owner)) ? {...result, host: address.hostname} : null;
    })().catch(() => null);
    const tried = pages.map(load);
    let timer;
    try {
      if (!named) {
        for (const attempt of tried) { const found = await attempt; if (found) return found; }
        return null;
      }
      const preferred = p => REFERENCE.test(p.host);
      const primary = firstPicture(tried,650,preferred);
      if (query===words || !pages.length) return await primary;
      // A slow site can monopolize every retry of the same search. Give
      // the full board caption one chance at other sources, using this
      // call's search grant and the time left on the original download.
      const slow = new Promise(resolve => { timer=setTimeout(resolve,pictureTimeoutMs); });
      const found = await Promise.race([primary,slow]);
      if (found!==undefined || signal.aborted) return found ?? null;
      const extra = async () => {
        const addresses=urlsIn(await searchNow(query)).filter(p=>!pages.includes(p)).slice(0,5);
        return downloading.aborted ? null : firstPicture(addresses.map(load),650,preferred);
      };
      return await firstPicture([primary,extra()],0);
    } finally { clearTimeout(timer); stop.abort(); }
  }
  async function find(key, signal, searchNow, begin, prefetched, subject, avoid) {
    const started = now();
    await loadJudged();
    let value = avoid ? null : await kept(key), failed = false, why = '';
    if (value) { cache.set(key, {at: now(), value}); observe({type: 'board.photo', query: key, found: true, source: value.source, kept: true, bytes: value.bytes.length, durationMs: now() - started}); return value; }
    // A page of a dozen pictures would queue for the image search one a
    // second (the last ones used to time out waiting). With a queue ahead,
    // the encyclopedia, which needs no turn, is asked first.
    const encyclopedia = async () => { try { value = await wikipedia(key, signal, avoid); } catch { failed = true; } };
    const crowded = Boolean(braveKey) && bravePerSecond < 5 && braveQueue.length + (bravePumping ? 1 : 0) >= 2;
    if (crowded) { begin(); await encyclopedia(); }
    if (!value && !prefetched) {
      try { const got = await brave(key, signal, begin, avoid); value = got.value; if (!value) { why = got.why; if (got.transient) failed = true; } }
      catch (error) { failed = true; why = String(error?.message ?? error).slice(0, 80); }
    }
    begin();
    if (!value && !crowded && !prefetched) await encyclopedia();
    // The board has a display name as well as a descriptive image query.
    // Ask for an exact article only if the on-screen name is that query's
    // subject. Never substitute a guess or a previously rejected picture.
    if (!value && namedIn(key,subject)) {
      try {
        const named = await wikipedia(subject, signal, avoid);
        if (named && !refused(key, named)) value = named;
      } catch { failed = true; }
    }
    // Scraping the pages V's search finds is the last resort of a service without an image search:
    // it is slow, and it is where site logos and unrelated pictures came from.
    if (!value && !braveKey) { try { value = await web(key, signal, searchNow, subject, begin, avoid); } catch { failed = true; } }
    // (`why` and `settled`: why there is none, and whether that is the answer or only "not just now".)
    // Page attempts settle to null even on cancellation. A timeout cannot
    // answer whether a picture exists or populate the negative cache.
    if (!value && signal.aborted) { failed = true; why = 'timeout'; }
    if (!value && failed && !why) why = 'unavailable';
    observe({type: 'board.photo', query: key, found: Boolean(value), ...(!value ? {why: why || 'none', settled: !failed} : {}), source: value?.source ?? null, bytes: value?.bytes.length ?? 0, durationMs: now() - started});
    // A discretionary alternative is staged separately. Never evict a
    // valid original, record a negative search or penalize its source.
    if (avoid) return signal.aborted ? null : value;
    // "No such picture" is worth remembering; "could not ask" is not. On disk only what was looked at (`confirm`).
    if (value && keepUnchecked) { sweep(); keep(key, value); }
    if (value || !failed) {
      cache.delete(key);
      cache.set(key, {at: now(), value, partial: !value && !braveKey && !searchNow});
      while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    }
    return value;
  }
  // The picture now held for a name, wherever it is (in memory, or kept on disk).
  const held = async key => {
    await loadJudged();
    await flights.get(key)?.catch(() => null);
    const hit = cache.get(key);
    return hit && now() - hit.at < ttlMs ? hit.value : await kept(key);
  };
  const api = {
    // A different rendition of the same subject is not a complaint about
    // the source. Filter both URLs and bytes (original and thumbnail can
    // differ). The new reference is bounded like any other board image.
    async alternative(query,{signal,search:searchNow=search,subject,words,exclude=[],rejected=[]}={}) {
      const source=clean(query), key=clean(words || photoName(source));
      if (!source || !key || signal?.aborted || pinned.has(source)) return null;
      const old=await Promise.all([...new Set([source,...exclude])].map(held));
      if (signal?.aborted) return null;
      const prints=new Set(),urls=new Set();
      for(const photo of [...old,...rejected]) if(photo?.bytes?.length){
        prints.add(printOf(photo.bytes));
        for(const url of photo.from??[])urls.add(url);
      }
      const avoid=photo=>prints.has(printOf(photo.bytes)) || photo.from?.some(url=>urls.has(url)) || refused(source,photo);
      avoid.urls=urls;
      const limit=AbortSignal.timeout(timeoutMs);
      const stop=signal?AbortSignal.any([signal,limit]):limit;
      const picture=await find(key,stop,searchNow,()=>{},false,subject,avoid).catch(()=>null);
      if(!picture || stop.aborted || avoid(picture))return null;
      const fingerprint=printOf(picture.bytes);
      const label=Array.from(key).slice(0,24).join('').trim();
      const name=label+' · 图'+fingerprint.slice(0,10);
      if(name===source || exclude.includes(name) || pinned.has(name))return null;
      return {picture,query:name,fingerprint,commit(){
        cache.delete(name);cache.set(name,{at:now(),value:picture});
        if(keepUnchecked){sweep();keep(name,picture);}
        while(cache.size>maxEntries)cache.delete(cache.keys().next().value);
      }};
    },
    /**
     * The picture held for this query was looked at and is the thing: it is kept on disk (for `keepMs`),
     * and its site counts one picture right.
     */
    async confirm(query) {
      const key = clean(query);
      await loadJudged();
      const hit = cache.get(key), value = hit?.value;
      if (!value) return false;
      judge(value.host, 'good'); void saveJudged();
      sweep(); keep(key, value);
      observe({type: 'board.photo-judged', query: key, fits: true, host: value.host || null});
      return true;
    },
    /**
     * The picture held for this query is not the thing (it was looked at, or the caller said so): it is
     * dropped from memory and disk and never chosen for this name again, its site counts one picture wrong,
     * and the next result is looked for. Resolves the next picture, or null when there is none
     * (then "none" is the answer for this name for a while, and the page takes the picture away).
     * `why`: 'check' or 'asked', for the record. `look: false`: only dropped, nothing more is looked for.
     */
    async again(query, {signal, search: searchNow = search, subject, why = 'check', look = true} = {}) {
      const key = clean(query);
      if (!key) return null;
      const value = await held(key);
      if (value) {
        const entry = judged.names.get(key) ?? {prints: new Set(), urls: new Set(), at: 0};
        entry.prints.add(printOf(value.bytes)); for (const url of value.from ?? []) entry.urls.add(url); entry.at = now();
        judged.names.delete(key); judged.names.set(key, entry);
        while (judged.names.size > 300) judged.names.delete(judged.names.keys().next().value);
        judge(value.host, 'bad'); void saveJudged();
      }
      cache.delete(key); unkeep(key);
      observe({type: 'board.photo-judged', query: key, fits: false, why, host: value?.host || null, held: Boolean(value)});
      const next = look ? await api.find(key, {signal, search: searchNow, subject, completePrefetch:Boolean(subject)}) : null;
      // For an authorized replacement let find() cache only a settled miss.
      if (!next && (!look || !subject)) { cache.delete(key); cache.set(key, {at: now(), value: null}); }
      return next;
    },
    /** Whether "no picture" for this query is an answer worth keeping, not a lookup that could
     * not be made (the image search refused or timed out): the page may ask again for those. */
    settled(query) { const hit = cache.get(clean(query)); return Boolean(hit && now() - hit.at < ttlMs); },
    /**
     * A picture whose address is already known (a place's own photo from the place lookup, places.mjs): `find`
     * fetches that address for this name instead of searching. Public https only; nothing is kept on disk.
     */
    pin(query, url) {
      const key = clean(query);
      if (!key || typeof url !== 'string' || !url.startsWith('https://')) return false;
      pinned.delete(key); pinned.set(key, url);
      while (pinned.size > 400) pinned.delete(pinned.keys().next().value);
      return true;
    },
    /** The picture already held for a query (in memory or kept on disk), without looking for one: null when there is none. */
    async cached(query) { const key = clean(query); return key ? await held(key).catch(() => null) ?? null : null; },
    /** The picture for a query, or null when nothing suitable is found. */
    async find(query, {signal, search: searchNow = search, completePrefetch = false, subject} = {}) {
      const key = clean(query);
      if (!key) return null;
      // A variant names specific bytes. If it aged out, search must not
      // silently return an unrelated picture in its place.
      if (photoName(key)!==key) return held(key);
      // A speculative encyclopedia miss does not answer a later, authorized
      // page request with web search. Never give prefetch an account callback.
      const complete = completePrefetch && searchNow && !braveKey && !pinned.has(key);
      if (complete && signal?.aborted) return null;
      if (complete && flights.has(key)) {
        const found = await flights.get(key);
        if (found || signal?.aborted) return found;
        if (!cache.get(key)?.partial) return flights.get(key) ?? null;
      }
      const hit = cache.get(key);
      const prefetched = complete && hit?.partial && now() - hit.at < ttlMs;
      if (prefetched) cache.delete(key);
      else if (hit && now() - hit.at < ttlMs) return hit.value;
      if (pinned.has(key)) {
        if (!flights.has(key)) flights.set(key, (async () => {
          const url = await publicHttps(pinned.get(key), {lookup});
          const value = url ? await picture(url.href, AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]), 'place', key).catch(() => undefined) : null;
          // (A fetch that failed is not an answer: the page may ask again.)
          if (value !== undefined) { cache.delete(key); cache.set(key, {at: now(), value}); while (cache.size > maxEntries) cache.delete(cache.keys().next().value); }
          return value ?? null;
        })().finally(() => flights.delete(key)));
        return flights.get(key);
      }
      // Several items asking for the same thing share one lookup.
      if (!flights.has(key)) {
        const controller = new AbortController();
        let timer = null;
        // The limit runs while a source is being asked; each start (after a queue) renews it.
        const begin = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), timeoutMs); };
        begin.stop = () => clearTimeout(timer);
        signal?.addEventListener('abort', () => controller.abort(), {once: true});
        const title = complete && subject ? clean(subject) : null;
        flights.set(key, find(key, controller.signal, searchNow, begin, prefetched, title).catch(() => null).finally(() => { clearTimeout(timer); flights.delete(key); }));
      }
      return flights.get(key);
    },
  };
  return api;
}

// For an explicit request to look at photographs, collect the image bytes
// before naming the pictures. The same finder serves those bytes to the canvas.
// Quantity is independent of intent: a lesson with photos stays a lesson.
export const PHOTO_PAGE = 6, PHOTO_BATCH = 4 * PHOTO_PAGE;
const quantity = /([1-9]\d*|[一两二三四五六七八九]?十[一二三四五六七八九]?|[一两二三四五六七八九])\s*[张幅]/u;
export function pictureQuantity(words = '') {
  const n = quantity.exec(words)?.[1];
  if (!n) return 0;
  if (Number(n)) return Math.min(PHOTO_BATCH, Number(n));
  const digit = c => c ? '一二三四五六七八九'.indexOf(c.replace('两', '二')) + 1 : 0;
  const [tens, units] = n.split('十');
  return Math.min(PHOTO_BATCH, units === undefined ? digit(tens) : (digit(tens) || 1) * 10 + digit(units));
}
export function photoCount(words = '', continuing = false) {
  // Resolve an omitted noun only for a quantity following a gallery.
  const normalized = String(words).replace(quantity, '几张').trim();
  const elliptical = continuing && /^(?:再|多)(?:来|找|看|换)几张(?:不同的|不一样的|别的)?[吧呢。！？!?\s]*$/u.test(normalized);
  const counted = /(?:来|看)几张(?:照片|相片|图片|图|海报|壁纸|截图)/u.test(normalized);
  if (!(elliptical || asksOnlyToFind(words) || (counted && asksOnlyToFind(normalized))) ||
      /开播|直播|不要找|不用找|别找/u.test(words)) return 0;
  return pictureQuantity(words) || 3;
}
export const continuesGallery = words => Boolean(photoCount(words, true) &&
  (!photoCount(words) || /再|其他|其它|另外|换一批|不同|多来几张/u.test(words)));
export const hasGallery = scene => scene?.blocks?.some(block => block.t === 'list' &&
  (block.look === 'gallery' || block.id === 'photos') && block.items.some(item => item.img));

export function createPhotoGallery({complete,find,director}){
  const prior=new Map();
  const countFor = (owner, ask) => photoCount(ask, hasGallery(director.scene?.(owner)));
  const gallery = async ({owner,ask,topic,signal})=>{
    const count = countFor(owner, ask);
    if (!count) return null;
    const more = continuesGallery(ask);
    const pages = more ? director.canvas?.(owner)?.zones ?? [] : [];
    const shown = pages.flatMap(page => page.blocks.flatMap(block => block.t === 'list' ?
      block.items.filter(item => item.img).map(item => ({name: item.h, query: item.img})) : []));
    const history = more ? prior.get(owner) ?? [] : [];
    const previous = [...history, ...shown];
    const messages=[{role:'system',content:'为真实照片搜索列出具体拍摄对象。返回 JSON {"title":"简短中文主题","subjects":[{"name":"中文图名","query":"精确搜索词"}]}。按用户主题给出 count 个不同对象或视角，另加三个备选。不要虚构。补充图片时延续主题，避开 previous 里的图。仅输出 JSON。'},{role:'user',content:JSON.stringify({ask,topic,count,...(more ? {previousTitle:director.scene?.(owner)?.title} : {}),previous:[...new Set(previous.map(p=>p.name))].slice(-48)})}];
    let raw='';
    for await(const part of complete({messages,signal}))raw+=part;
    const plan=JSON.parse(raw.slice(raw.indexOf('{'),raw.lastIndexOf('}')+1));
    const seen=new Set(more?previous.flatMap(p=>[p.name,p.query,p.hash]):[]), items=[];
    const planned=Array.isArray(plan.subjects)?plan.subjects.slice(0,count+3):[];
    // Publish the first full page without waiting for slower later searches.
    // The director only accepts continuations of this same page and turn.
    let published = 0, append;
    const publish = () => {
      signal?.throwIfAborted();
      const batch = items.slice(published);
      if (!batch.length) return true;
      if (!published) append = director.gallery(owner, String(plan.title || '照片').slice(0,30), batch);
      else if (!append(batch)) return false;
      published = items.length;
      prior.delete(owner);
      prior.set(owner,[...history,...items].slice(-48));
      if (prior.size > 64) prior.delete(prior.keys().next().value);
      return true;
    };
    while(items.length<count && planned.length){
      signal?.throwIfAborted();
      const batch=planned.splice(0,Math.min(PHOTO_PAGE,count-items.length));
      const hits=await Promise.all(batch.map(async item=>{
        const name=clean(item?.name).slice(0,40), query=Array.from(clean(item?.query)).slice(0,40).join('');
        if(!name || !query || seen.has(name) || seen.has(query))return null;
        const photo=await find(query,{signal});
        return photo?.bytes?.length ? {name,query,hash:createHash('sha256').update(photo.bytes).digest('hex')} : null;
      }));
      for(const hit of hits)if(hit && ![hit.hash,hit.name,hit.query].some(k=>seen.has(k))){items.push(hit);[hit.hash,hit.name,hit.query].forEach(k=>seen.add(k));}
      if (items.length - published >= PHOTO_PAGE && !publish()) return null;
    }
    signal?.throwIfAborted();
    if(!items.length)return {say:'这次没有找到能显示的照片。'};
    if (!publish()) return null;
    return {say:'找到了'+items.length+'张，按顺序是'+items.map(p=>p.name).join('、')+'。'};
  };
  gallery.countFor = countFor;
  return gallery;
}
