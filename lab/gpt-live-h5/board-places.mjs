// A recommendation told on the board (docs/places.md). The places were looked up first (places.mjs); one model
// call then picks which of them to recommend, writes one line of why for each, and writes what V says. V reads
// the script word for word, and each card comes up when V names it, as a lesson's pieces do. The facts on a card
// (name, distance, rating, price, hours, phone) are copied from the lookup by number: the writer cannot change
// them, and is told to say none that the lookup does not have.
import {randomUUID} from 'node:crypto';
import {distanceM, distanceWords} from '../realtime-direct-tools/places.mjs';
import {spokenScript} from './board-lesson.mjs';
import {normalizeOp} from './board-scene.mjs';
import {googleRouteLink} from './place-links.mjs';

export const PLACES_INSTRUCTIONS = `你是 V。用户在电话里请你推荐地方（吃饭、住宿、咖啡、去玩），系统已经在地图上查到了一批真实的地方。你要从里面挑几家推荐，并写出你要说的话。你写的话会由你的声音一字不差地念出来；屏幕上有一张地图和一排地点卡，念到哪家的名字，哪家的卡片就滑到眼前。

输入是一个 JSON：
- want：用户要找什么、有什么要求（口味、预算、人数、安静、离得近、不要哪几家）。
- ask：用户的原话（语音识别，可能夹着旁人的话）。
- query：地图这次用的搜索词。地图只按一类地方或店名找（火锅、咖啡、公园、美术馆），不懂“好玩、适合逛、人少”这类要求。
- found：查到的地方，每个有编号 n、名字、距离（distance：多远，走得到的附上步行分钟；有的话）、评分、价位、今天的营业时间、是否开着、种类、地址。
- missing："location" 表示用户要找他附近的，但这次拿不到他的位置（没给定位权限或定位失败）。这时不要说没查到，直接请他说一个地名或者附近的地标。
- from：距离是从哪里量的："here" 是用户现在的位置，"named" 是用户说的那个地方（anchor 是它的名字），"none" 表示没有位置，不知道远近。
- shown：屏幕上上一次推荐的卡片（编号、名字），用户说“第二个”“刚才那家”“那几家以外的”时，按这里的编号对应。
- before：你上一次推荐时说的话（有的话），这次不要原样重复。
- now：所查地点的当地时间。营业时间和是否营业也以当地为准。日元不是人民币，不要把价格区间当作人均消费。
- reference：刚才在网上按用户的要求搜到的资料（有的话），可能有正在办的活动、展览、口碑和值得去的地方。

只输出一个 JSON 对象，不要任何别的文字：
{"title":"画面标题，不超过 12 个字","say":["第一句","第二句",…],"picks":[{"n":编号,"why":"一句推荐理由","q":"讲稿里第一次叫到这家的那几个字"}]}

# 怎么挑
- 按 want 和 ask 挑，一般 3 家；用户只问一家（“第二个怎么样”）就只讲那一家，picks 里只放它；用户要“再来几家”“换一批”就挑 shown 里没有的。
- 只从 found 里挑，picks 的顺序就是讲的顺序。不合要求的不要硬凑：一家都不合适（或 found 是空的）就 picks 为空；也没有可用的 reference 时，say 里直说这次没查到合适的，并问一个能帮你缩小范围的问题。没查到的原因你不知道，不要猜（比如“太晚了都关门了”“这种店本来就少”）。found 是空的、query 又不是一类地方或店名、又没有 reference 时，直说地图上按这个找不到具体的店，问用户要不要你上网查查现在有什么值得去的（活动、展览、口碑好的地方），或者请他说一类地方。
- found 里有合要求的，就照常从 found 挑；reference 只能给它补一句口碑或正在办的活动。found 里没有合要求的（空的，或只是搜索词碰巧对上的），而 reference 里有，就从 reference 推荐 2 到 3 个地方或活动：picks 为空，say 里说出名字、为什么值得去、在办什么，最后问用户想去哪个，可以帮他在地图上看位置或路线。这时第一句就讲推荐，不要提地图查了什么、没查到什么，也不要说出 query。
- 用户要近的，就挑距离近的，distance 里有步行分钟的说大概走几分钟，没有的只说多远，不要自己算步行时间；from 是 "none" 时不要说远近。
- from 是 "named" 时，距离是离 anchor 的，不是离用户的：要说就说「离 anchor 走几分钟」，不要说成用户走过去几分钟。
- 最近的一家也在 3 公里以外时，直说都不算近、大概多远，不要说“就在附近”“离你最近”；why 里也不要写“最近”。
- found 里只有别的类别（用户要汉堡，查到的是川菜）时，直说没查到用户要的，不要拿别的顶上。
- 现在没开的店，除非用户问的是以后去，否则不要推荐；推荐了也要说清楚几点开。

# 讲稿 say
- 口语，像朋友在电话里给建议。3 到 7 句，每句不超过 32 个字。第一句直接进入，不要“好的”“我来推荐”。
- 每一家都要叫出它的名字（照 found 里的名字说，外文名可以照念或说出通用的中文叫法），说一个具体的理由和一个对用户有用的事实（走几分钟、评分、价位、几点关门）。
- 说出来的事实只能来自 found 和 reference：距离、评分、价位、营业时间、活动日期一个字都不能编；没有的就不提。从 reference 推荐的地方不说距离。地址、电话、网址不要念，卡片上有。
- 最后一句可以问用户想去哪家、或要不要我帮他看路线，问完就停。
- 用户用什么语言问就用什么语言写。

# picks
- why：这家值得去的一个理由，8 到 16 个字，写给眼睛看，例如「红烧肉甜而不腻」「离你最近，不用排队」。不要写评分和距离（卡片上已经有）。
- q：从 say 里一字不差地抄 4 到 8 个连续的字，取第一次叫到这家名字的地方，名字本身最好包含在里面。`;

const numbered = (cards, from, anchor = '') => cards.map((card, index) => ({n: index + 1, name: card.name,
  ...(from !== 'none' && card.metres !== undefined ? {distance: `${from === 'named' && anchor ? `离${anchor} ` : ''}${distanceWords(card.metres, card)}`} : {}),
  ...(card.rating ? {rating: `${card.rating.value}/${card.rating.of ?? 5}${card.rating.count ? `（${card.rating.count} 条）` : ''}`} : {}),
  ...(card.price ? {price: card.price} : {}), ...(card.hours ? {today: card.hours.span, ...(card.hours.open !== undefined ? {openNow: card.hours.open} : {})} : {}),
  ...(card.kinds ? {kinds: card.kinds} : {}), ...(card.address ? {address: card.address} : {})}));

/** The writer's reply: {title, say, picks} with picks only of numbers it was given; null when unusable. */
export function parsePicks(text, count) {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let value;
  try { value = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  const say = (Array.isArray(value?.say) ? value.say : []).map(line => String(line ?? '').replace(/\s+/gu, ' ').trim()).filter(Boolean).slice(0, 9);
  if (!say.length) return null;
  const all = say.join(''), seen = new Set();
  const picks = (Array.isArray(value?.picks) ? value.picks : []).map(pick => {
    const n = Number(pick?.n);
    if (!Number.isInteger(n) || n < 1 || n > count || seen.has(n)) return null;
    seen.add(n);
    const q = String(pick?.q ?? '').trim();
    // (A quote that is not in the script would leave the card waiting for words V never says.)
    return {n, why: Array.from(String(pick?.why ?? '').replace(/\s+/gu, ' ').trim()).slice(0, 24).join(''), ...(q.length >= 2 && all.includes(q) ? {q: Array.from(q).slice(0, 12).join('')} : {})};
  }).filter(Boolean).slice(0, 5);
  return {title: Array.from(String(value?.title ?? '').replace(/\s+/gu, ' ').trim()).slice(0, 16).join(''), say, picks};
}

/**
 * The board blocks for the picks: a card for each (the lookup's facts, the writer's line of why and its cue), and
 * a map with a pin for each card and where the distances are measured from. Two blocks, so either may be put on a
 * page alone or beside others (docs/places.md, "Map and cards").
 */
// `map`: Amap's browser key and its security code (VOICE_AMAP_JS_KEY / VOICE_AMAP_JS_CODE), for the page to draw a
// real map with Amap's JS API when the places are Amap's (GCJ-02). A browser key, made to be in the page (Tianyi,
// 12-07); never the Web service key the lookup uses.
// A map query names a server-created block, never coordinates supplied by a
// browser. The same board-image bridge serves the Web and the iOS H5 shell.
const mapOptions = (datum, map) => datum === 'wgs84' ? {mapRef: 'gmap:' + randomUUID()}
  : datum === 'gcj02' && map?.key && map?.code ? {map: {key: map.key, code: map.code}} : {};
const providerFields = place => place.googlePlaceId ? {googlePlaceId: place.googlePlaceId,
  ...(place.attributions?.length ? {attributions: place.attributions} : {})}
  : place.mapProvider ? {mapProvider: place.mapProvider} : {};
const localTime = (now, offset) => Number.isInteger(offset) && Math.abs(offset) <= 840
  ? new Date(now + offset * 60000).toISOString().slice(0, 16).replace('T', ' ') + '（目的地当地时间）'
  : new Date(now).toLocaleString('sv-SE', {timeZone: 'Asia/Shanghai'}).slice(0, 16) + '（上海时间）';

export function placeBlocks({cards, picks, center, from, datum = '', map = null, ids = null}) {
  const items = picks.map((pick, index) => {
    const card = cards[pick.n - 1];
    return {id: ids?.[index] ?? `p${index + 1}`, h: card.name, lat: card.lat, lng: card.lng, ...providerFields(card), ...(pick.why ? {d: pick.why} : {}), ...(from !== 'none' && card.metres !== undefined ? {metres: card.metres} : {}),
      ...(card.rating ? {rating: card.rating} : {}), ...(card.price ? {price: card.price} : {}), ...(card.hours ? {hours: card.hours} : {}),
      ...(card.phone ? {phone: card.phone} : {}), ...(card.address ? {address: card.address} : {}), ...(card.site ? {site: card.site} : {}),
      ...(card.picture ? {img: `place:${card.key}`} : {}), ...(pick.q ? {q: pick.q} : {})};
  });
  // (No heading of its own: the page's title is the recommendation's.)
  const places = {id: 'places', t: 'places', ...(datum ? {datum} : {}), items};
  const spots = items.map(item => ({id: item.id, h: item.h, lat: item.lat, lng: item.lng, ...providerFields(item)}));
  return {places, map: {id: 'map', t: 'map', ...(datum ? {datum} : {}), ...mapOptions(datum, map), ...(center ? {here: {...center, from}} : {}), spots}};
}

// What V's illustrator may put on a page of its own (docs/places.md, "Map and cards"): the places looked up in this
// call, each with a short id. It writes {"t":"map","of":["L1","L3"]} or {"t":"places","of":[...]}, and the
// blocks are made here from the lookup: a model never writes a place's coordinates or facts.
export const PLACE_NOTES = `
# 地图和地点卡（map、places）
- request 里有 places 时，是本通话查到过的真实地点（编号 L1、L2…、名字、离哪多远）。讲到其中几家（比较、选哪家、怎么走）时，可以把它们放上画面：
  - 地图：{"id":"m1","t":"map","of":["L1","L3"]}
  - 地点卡：{"id":"c1","t":"places","of":[{"id":"L1","d":"一句理由，不超过 12 个字"},…]}
  of 里的每一项像列表的条目一样，挂到讲到它的那句话上（和其他条目同样的写法）；地图上的点也可以这样挂。
- 只能写 places 里有的编号，坐标、距离、评分、营业时间由系统按编号填，不要自己写。地图和地点卡可以单独放，也可以和对比、便签放在同一页。地点卡一次最多 6 张。`;

const SHELF_PLACES = 24;
/**
 * The places of each call: remembered from every lookup, given ids (L1, L2… in the order found), listed for the
 * illustrator (`digest`), and made into blocks from the lookup's facts when it names them (`expand`).
 */
export function createPlaceShelf({map = null, pin = () => false} = {}) {
  const calls = new Map();
  const callOf = owner => {
    if (!calls.has(owner)) { calls.set(owner, {byKey: new Map(), byId: new Map(), next: 1, center: null, from: 'none', datum: ''}); while (calls.size > 200) calls.delete(calls.keys().next().value); }
    return calls.get(owner);
  };
  return {
    /** A lookup's places (places.mjs / place-lookup.mjs): the ids they are known by from now on, in order. */
    remember(owner, found, previewRoute) {
      const call = callOf(owner);
      if (previewRoute) call.previewRoute = previewRoute;
      if (found?.center) Object.assign(call, {center: found.center, from: found.from, datum: found.datum ?? ''});
      return (found?.places ?? []).map(place => {
        const key = place.key ?? `${place.name}@${place.lat},${place.lng}`;
        let entry = call.byKey.get(key);
        if (!entry) { entry = {id: `L${call.next++}`}; call.byKey.set(key, entry); call.byId.set(entry.id, entry); }
        // (A distance holds for the point it was measured from: the newest lookup's.)
        Object.assign(entry, {place, center: found.center ?? null, datum: found.datum ?? '', at: call.next});
        while (call.byId.size > SHELF_PLACES) { const [oldest] = call.byId.keys(); call.byKey.delete([...call.byKey].find(([, value]) => value.id === oldest)?.[0]); call.byId.delete(oldest); }
        return entry.id;
      });
    },
    // Debounced selections, retries and returning to a card share one pending result per call.
    async preview(owner, block, index) {
      const call = calls.get(owner), spot = block.spots[index], here = block.here;
      const place = call?.byId.get(spot?.id)?.place;
      if (!call?.previewRoute || !here || block.route || block.datum !== 'wgs84' || !spot?.googlePlaceId ||
          place?.googlePlaceId !== spot.googlePlaceId || !/^[0-9a-f]{12}$/u.test(place.key)) return null;
      const cache = call.previews ??= new Map();
      const key = block.mapRef + ':' + index;
      if (!cache.has(key)) {
        const mode = distanceM(here, spot) > 3000 ? 'driving' : 'walking';
        const pending = call.previewRoute({here, to: place.key, mode}).then(route => {
          if (route?.source !== 'google' || route.to.googlePlaceId !== spot.googlePlaceId || route.mode !== mode ||
              route.linkOnly || route.line.length < 2) return null;
          // A public landmark is the start of a planned trip. Never pass the device fix in a link.
          const open = new URL(googleRouteLink(spot, mode));
          if (here.from === 'named') open.searchParams.set('origin', `${here.lat},${here.lng}`);
          return {spot: spot.id, mode, line: route.line, metres: route.metres, seconds: route.seconds, open: open.href};
        }).catch(() => {
          // A transient gateway failure may be retried on the next selection.
          if (cache.get(key) === pending) cache.delete(key);
          return null;
        });
        cache.set(key, pending);
        while (cache.size > SHELF_PLACES) cache.delete(cache.keys().next().value);
      }
      return cache.get(key);
    },
    /** For the illustrator's request: the newest places first, twelve at most. */
    digest(owner) {
      const call = calls.get(owner);
      if (!call) return [];
      return [...call.byId.values()].reverse().slice(0, 12).map(({id, place, center}) => ({id, name: place.name,
        ...(place.metres !== undefined && center && call.center && center.lat === call.center.lat && center.lng === call.center.lng ? {metres: place.metres} : {}),
        ...(place.kinds?.[0] ? {kind: place.kinds[0]} : {})}));
    },
    /** An illustrator's {"t":"map"|"places","of":[…]} as the block it names, made from the lookup; null if it names nothing known. */
    expand(owner, raw) {
      const call = calls.get(owner), block = raw?.block;
      if (!call || !block || !['map', 'places'].includes(block.t)) return null;
      const named = (Array.isArray(block.of) ? block.of : []).slice(0, block.t === 'map' ? 8 : 6).map(entry => typeof entry === 'string' ? {id: entry} : entry && typeof entry === 'object' ? entry : null)
        .map(entry => entry && call.byId.has(String(entry.id)) ? {entry, known: call.byId.get(String(entry.id))} : null).filter(Boolean)
        .filter((value, index, all) => all.findIndex(other => other.known === value.known) === index);
      if (!named.length) return null;
      const datum = named.every(({known}) => known.datum === named[0].known.datum) ? named[0].known.datum : '';
      // Never plot Google places on a mainland map (or disconnected coordinates together).
      if (block.t === 'map' && !datum && named.some(({known}) => known.place.googlePlaceId)) return null;
      const here = call.center && call.datum === datum && call.from !== 'none' ? {...call.center, from: call.from} : null;
      const same = center => center && call.center && center.lat === call.center.lat && center.lng === call.center.lng;
      // (How an item hangs on V's words is the illustrator's own: a quote `q`, or a line number `cue`; kept as written.)
      const hung = source => ({...(typeof source.q === 'string' ? {q: source.q} : {}), ...(Number.isInteger(source.cue) ? {cue: source.cue} : {})});
      const base = {id: block.id, t: block.t, ...(datum ? {datum} : {}), ...(typeof block.h === 'string' ? {h: block.h} : {}), ...hung(block)};
      if (block.t === 'map') return {op: 'put', block: {...base, ...mapOptions(datum, map), ...(here ? {here} : {}),
        spots: named.map(({entry, known}) => ({id: known.id, h: known.place.name, lat: known.place.lat, lng: known.place.lng, ...providerFields(known.place), ...hung(entry)}))}};
      return {op: 'put', block: {...base, items: named.map(({entry, known}) => {
        const place = known.place;
        if (place.picture) pin(`place:${place.key}`, place.picture);
        return {id: known.id, h: place.name, lat: place.lat, lng: place.lng, ...providerFields(place), ...(typeof entry.d === 'string' ? {d: Array.from(entry.d).slice(0, 16).join('')} : {}),
          ...(place.metres !== undefined && same(known.center) && call.from !== 'none' ? {metres: place.metres} : {}),
          ...(place.rating ? {rating: place.rating} : {}), ...(place.price ? {price: place.price} : {}), ...(place.hours ? {hours: place.hours} : {}),
          ...(place.phone ? {phone: place.phone} : {}), ...(place.address ? {address: place.address} : {}), ...(place.site ? {site: place.site} : {}),
          ...(place.picture ? {img: `place:${place.key}`} : {}), ...hung(entry)};
      })}};
    },
    /** The map tool's id of a place looked up in this call that goes by exactly this name (newest first), else ''. */
    idOf(owner, name) {
      const call = calls.get(owner), named = String(name ?? '').trim();
      if (!call || !named) return '';
      const hit = [...call.byId.values()].reverse().find(({place, datum}) => (datum === 'gcj02' || (datum === 'wgs84' && place.googlePlaceId)) && place.name === named && /^[0-9a-f]{12}$/u.test(place.key ?? ''));
      return hit?.place.key ?? '';
    },
    forget(owner) { calls.delete(owner); },
  };
}

/**
 * A route on a page of its own (places-call.mjs showRoute): a map with the way drawn from its start to its end, how
 * long and how far under it, and the map tool's navigation link. Only the route's own facts are on it.
 */
export function routeBlock(route, {map = null, fromCaller = false} = {}) {
  const datum = route.source === 'google' ? 'wgs84' : 'gcj02';
  return {id: 'route', t: 'map', datum, ...mapOptions(datum, map),
    here: {lat: route.from.lat, lng: route.from.lng, from: fromCaller ? 'here' : 'named', ...(fromCaller || !route.from.name ? {} : {h: route.from.name})},
    spots: [{id: 'to', h: route.to.name || '目的地', lat: route.to.lat, lng: route.to.lng, ...providerFields(route.to)}],
    route: {spot: 'to', mode: route.mode, ...(route.linkOnly ? {linkOnly: true} : {metres: route.metres, seconds: route.seconds}), line: route.line,
      ...(route.alternateOpen ? {alternateOpen: route.alternateOpen} : {}), ...(route.also?.length ? {also: route.also} : {}), ...(route.open ? {open: route.open} : {})}};
}

/**
 * The recommender. `complete` is the lesson writer's model (a stream of text); `director` the call's board;
 * `pin(name, url)` tells the photo finder where a card's picture is. `recommend` answers {say, cards, digest}
 * (`cards`: the picked places in the order they are told) or null when nothing usable was written.
 */
export function createPlaceRecommender({complete, director, pin = () => false, now = Date.now, record = () => {}, totalMs = 12000, map = null} = {}) {
  // What each call was last shown and told, so "the second one" and "something else" have something to refer to.
  const last = new Map(), ways = new Map(), shelf = createPlaceShelf({map, pin});
  return {
    available: Boolean(complete && director),
    /** Every place looked up in each call, for the illustrator to put on its own pages (createPlaceShelf). */
    shelf,
    /** The board's record (a route's lookup is written there too, places-call.mjs showRoute). */
    record,
    async recommend({owner, want = '', ask = '', query = '', found, reference = '', quiet = false, signal, previewRoute} = {}) {
      const started = now(), cards = found.places, before = last.get(owner), ids = shelf.remember(owner, found, previewRoute);
      director.hold?.(owner, totalMs + 2000);
      const messages = [{role: 'system', content: PLACES_INSTRUCTIONS}, {role: 'user', content: JSON.stringify({want: Array.from(String(want)).slice(0, 300).join(''),
        ...(ask ? {ask: Array.from(String(ask)).slice(-300).join('')} : {}), ...(query ? {query: Array.from(String(query)).slice(0, 40).join('')} : {}), from: found.from, ...(found.anchor ? {anchor: found.anchor} : {}), ...(found.missing ? {missing: found.missing} : {}), found: numbered(cards, found.from, found.anchor),
        ...(before ? {shown: before.cards.map((card, index) => ({n: index + 1, name: card.name})), before: before.say} : {}),
        now: localTime(now(), found.utcOffsetMinutes), ...(reference ? {reference: String(reference).slice(0, 3000)} : {})})}];
      const limit = AbortSignal.any([AbortSignal.timeout(totalMs), ...(signal ? [signal] : [])]);
      let text = '', failure = '';
      try { for await (const chunk of complete({messages, signal: limit})) text += chunk; } catch (error) { failure = String(error?.message ?? error).slice(0, 200); }
      const made = parsePicks(text, cards.length);
      const keepQuiet = event => quiet ? Object.fromEntries(Object.entries(event).filter(([key]) => ['type', 'voiceSessionId', 'ok', 'durationMs', 'found', 'picked', 'from', 'failure'].includes(key))) : event;
      record(keepQuiet({type: 'board.places', voiceSessionId: owner, ok: Boolean(made), durationMs: now() - started, found: cards.length, picked: made?.picks.length ?? 0, from: found.from, ...(reference ? {reference: true} : {}), want, ask, say: made?.say ?? null, picks: made?.picks ?? null, ...(failure ? {failure} : {})}));
      if (!made) { director.release?.(owner); return null; }
      const say = spokenScript(made.say), picked = made.picks.map(pick => cards[pick.n - 1]);
      if (picked.length) {
        for (const card of picked) if (card.picture) pin(`place:${card.key}`, card.picture);
        const blocks = placeBlocks({cards, picks: made.picks, center: found.center, from: found.from, datum: found.datum, map, ids: made.picks.map(pick => ids[pick.n - 1])});
        // Held while the script is said (about five characters a second) and a little after.
        // (`lesson`: the page keeps each card back until V names it, as with a lesson's pieces.)
        director.page(owner, [normalizeOp({op: 'scene', title: made.title, lesson: true}), normalizeOp({op: 'put', block: blocks.map}), normalizeOp({op: 'put', block: blocks.places})].filter(Boolean), Math.round(Array.from(say).length / 5 * 1000) + 8000);
        last.delete(owner); last.set(owner, {cards: picked, say});
        while (last.size > 200) last.delete(last.keys().next().value);
      } else director.release?.(owner);
      return {say, cards: picked};
    },
    /** A route on a page of its own; `title` is the page's. Held a while so the director does not draw over it at once. */
    showRoute({owner, route, fromCaller = false, title = '', other = null}) {
      // A transit link can arrive immediately after a complete route to the same place.
      // Keep that line and its real mode together, never transfer an ETA to transit.
      if (route.source === 'google' && route.mode === 'transit' && route.linkOnly) {
        const lastWay = ways.get(owner);
        const way = [other, lastWay && now() - lastWay.at < 300000 && lastWay.route].find(w =>
          w?.source === 'google' && w.mode !== 'transit' && w.line.length >= 2 &&
          w.to.googlePlaceId === route.to.googlePlaceId && w.from.googlePlaceId === route.from.googlePlaceId &&
          distanceM(w.from, route.from) <= 10);
        if (way) route = {...way, asked: 'transit', alternateOpen: route.open};
      } else if (route.source === 'google' && route.line.length >= 2) {
        ways.delete(owner);
        ways.set(owner, {route, at: now()});
        while (ways.size > 200) ways.delete(ways.keys().next().value);
      }
      const heading = route.source === 'google' ? {walking: '步行路线', transit: '公交地铁', bicycling: '骑行路线', driving: '驾车路线'}[route.mode] : '';
      director.page(owner, [normalizeOp({op: 'scene', title: Array.from(String(title || heading || route.to.name)).slice(0, 24).join('')}), normalizeOp({op: 'put', block: routeBlock(route, {map, fromCaller})})].filter(Boolean), 8000);
      return route;
    },
    /** The places are being looked up for this call: the director draws nothing from the request meanwhile. */
    hold(owner) { director.hold?.(owner, totalMs + 8000); },
    /** Nothing to show after all (the lookup came back empty): the director may draw again. */
    release(owner) { director.release?.(owner); },
    forget(owner) { last.delete(owner); ways.delete(owner); shelf.forget(owner); },
  };
}
