// A recommendation told on the board (docs/places.md). The places were looked up first (places.mjs); one model
// call then picks which of them to recommend, writes one line of why for each, and writes what V says. V reads
// the script word for word, and each card comes up when V names it, as a lesson's pieces do. The facts on a card
// (name, distance, rating, price, hours, phone) are copied from the lookup by number: the writer cannot change
// them, and is told to say none that the lookup does not have.
import {walkMinutes} from '../realtime-direct-tools/places.mjs';
import {spokenScript} from './board-lesson.mjs';
import {normalizeOp} from './board-scene.mjs';

export const PLACES_INSTRUCTIONS = `你是 V。用户在电话里请你推荐地方（吃饭、住宿、咖啡、去玩），系统已经在地图上查到了一批真实的地方。你要从里面挑几家推荐，并写出你要说的话。你写的话会由你的声音一字不差地念出来；屏幕上有一张小地图和一排地点卡，念到哪家的名字，哪家的卡片就翻到眼前。

输入是一个 JSON：
- want：用户要找什么、有什么要求（口味、预算、人数、安静、离得近、不要哪几家）。
- ask：用户的原话（语音识别，可能夹着旁人的话）。
- found：查到的地方，每个有编号 n、名字、距离（米和步行分钟，有的话）、评分、价位、今天的营业时间、是否开着、种类、地址。
- missing："location" 表示用户要找他附近的，但这次拿不到他的位置（没给定位权限或定位失败）。这时不要说没查到，直接请他说一个地名或者附近的地标。
- from：距离是从哪里量的："here" 是用户现在的位置，"named" 是用户说的那个地方（anchor 是它的名字），"none" 表示没有位置，不知道远近。
- shown：屏幕上上一次推荐的卡片（编号、名字），用户说“第二个”“刚才那家”“那几家以外的”时，按这里的编号对应。
- before：你上一次推荐时说的话（有的话），这次不要原样重复。
- now：现在的当地时间。

只输出一个 JSON 对象，不要任何别的文字：
{"title":"画面标题，不超过 12 个字","say":["第一句","第二句",…],"picks":[{"n":编号,"why":"一句推荐理由","q":"讲稿里第一次叫到这家的那几个字"}]}

# 怎么挑
- 按 want 和 ask 挑，一般 3 家；用户只问一家（“第二个怎么样”）就只讲那一家，picks 里只放它；用户要“再来几家”“换一批”就挑 shown 里没有的。
- 只从 found 里挑，picks 的顺序就是讲的顺序。不合要求的不要硬凑：一家都不合适（或 found 是空的）就 picks 为空，say 里直说这次没查到合适的，并问一个能帮你缩小范围的问题。没查到的原因你不知道，不要猜（比如“太晚了都关门了”“这种店本来就少”）。
- 用户要近的，就挑距离近的，并说出大概走几分钟；from 是 "none" 时不要说远近。
- 最近的一家也在 3 公里以外时，直说都不算近、大概多远，不要说“就在附近”“离你最近”；why 里也不要写“最近”。
- found 里只有别的类别（用户要汉堡，查到的是川菜）时，直说没查到用户要的，不要拿别的顶上。
- 现在没开的店，除非用户问的是以后去，否则不要推荐；推荐了也要说清楚几点开。

# 讲稿 say
- 口语，像朋友在电话里给建议。3 到 7 句，每句不超过 32 个字。第一句直接进入，不要“好的”“我来推荐”。
- 每一家都要叫出它的名字（照 found 里的名字说，外文名可以照念或说出通用的中文叫法），说一个具体的理由和一个对用户有用的事实（走几分钟、评分、价位、几点关门）。
- 说出来的事实只能来自 found：距离、评分、价位、营业时间一个字都不能编；found 里没有评分或价格就不提。地址、电话、网址不要念，卡片上有。
- 最后一句可以问用户想去哪家、或要不要我帮他看路线，问完就停。
- 用户用什么语言问就用什么语言写。

# picks
- why：这家值得去的一个理由，8 到 16 个字，写给眼睛看，例如「红烧肉甜而不腻」「离你最近，不用排队」。不要写评分和距离（卡片上已经有）。
- q：从 say 里一字不差地抄 4 到 8 个连续的字，取第一次叫到这家名字的地方，名字本身最好包含在里面。`;

const numbered = (cards, from) => cards.map((card, index) => ({n: index + 1, name: card.name,
  ...(from !== 'none' && card.metres !== undefined ? {metres: card.metres, walk: `步行约 ${walkMinutes(card.metres)} 分钟`} : {}),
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

/** The board block for the picks: the lookup's facts, the writer's line of why and its cue. */
// `map`: Amap's browser key and its security code (VOICE_AMAP_JS_KEY / VOICE_AMAP_JS_CODE), for the page to draw a
// real map with Amap's JS API when the places are Amap's (GCJ-02). A browser key, made to be in the page (Tianyi,
// 12-07); never the Web service key the lookup uses.
export function placesBlock({cards, picks, center, from, datum = '', title = '', map = null}) {
  const items = picks.map((pick, index) => {
    const card = cards[pick.n - 1];
    return {id: `p${index + 1}`, h: card.name, lat: card.lat, lng: card.lng, ...(pick.why ? {d: pick.why} : {}), ...(from !== 'none' && card.metres !== undefined ? {metres: card.metres} : {}),
      ...(card.rating ? {rating: card.rating} : {}), ...(card.price ? {price: card.price} : {}), ...(card.hours ? {hours: card.hours} : {}),
      ...(card.phone ? {phone: card.phone} : {}), ...(card.address ? {address: card.address} : {}), ...(card.site ? {site: card.site} : {}),
      ...(card.picture ? {img: `place:${card.key}`} : {}), ...(pick.q ? {q: pick.q} : {})};
  });
  // (No heading of its own: the page's title is the recommendation's.)
  return {id: 'places', t: 'places', ...(datum ? {datum} : {}), ...(datum === 'gcj02' && map?.key && map?.code ? {map: {key: map.key, code: map.code}} : {}), ...(center ? {here: {...center, from}} : {}), items};
}

/**
 * The recommender. `complete` is the lesson writer's model (a stream of text); `director` the call's board;
 * `pin(name, url)` tells the photo finder where a card's picture is. `recommend` answers {say, cards, digest}
 * (`cards`: the picked places in the order they are told) or null when nothing usable was written.
 */
export function createPlaceRecommender({complete, director, pin = () => false, now = Date.now, record = () => {}, totalMs = 12000, map = null} = {}) {
  // What each call was last shown and told, so "the second one" and "something else" have something to refer to.
  const last = new Map();
  return {
    available: Boolean(complete && director),
    async recommend({owner, want = '', ask = '', found, quiet = false, signal} = {}) {
      const started = now(), cards = found.places, before = last.get(owner);
      director.hold?.(owner, totalMs + 2000);
      const messages = [{role: 'system', content: PLACES_INSTRUCTIONS}, {role: 'user', content: JSON.stringify({want: Array.from(String(want)).slice(0, 300).join(''),
        ...(ask ? {ask: Array.from(String(ask)).slice(-300).join('')} : {}), from: found.from, ...(found.anchor ? {anchor: found.anchor} : {}), ...(found.missing ? {missing: found.missing} : {}), found: numbered(cards, found.from),
        ...(before ? {shown: before.cards.map((card, index) => ({n: index + 1, name: card.name})), before: before.say} : {}),
        now: new Date(now()).toLocaleString('sv-SE', {timeZone: 'Asia/Shanghai'}).slice(0, 16) + '（上海时间）'})}];
      const limit = AbortSignal.any([AbortSignal.timeout(totalMs), ...(signal ? [signal] : [])]);
      let text = '', failure = '';
      try { for await (const chunk of complete({messages, signal: limit})) text += chunk; } catch (error) { failure = String(error?.message ?? error).slice(0, 200); }
      const made = parsePicks(text, cards.length);
      const keepQuiet = event => quiet ? Object.fromEntries(Object.entries(event).filter(([key]) => ['type', 'voiceSessionId', 'ok', 'durationMs', 'found', 'picked', 'from', 'failure'].includes(key))) : event;
      record(keepQuiet({type: 'board.places', voiceSessionId: owner, ok: Boolean(made), durationMs: now() - started, found: cards.length, picked: made?.picks.length ?? 0, from: found.from, want, ask, say: made?.say ?? null, picks: made?.picks ?? null, ...(failure ? {failure} : {})}));
      if (!made) { director.release?.(owner); return null; }
      const say = spokenScript(made.say), picked = made.picks.map(pick => cards[pick.n - 1]);
      if (picked.length) {
        for (const card of picked) if (card.picture) pin(`place:${card.key}`, card.picture);
        const block = placesBlock({cards, picks: made.picks, center: found.center, from: found.from, datum: found.datum, title: made.title, map});
        // Held while the script is said (about five characters a second) and a little after.
        // (`lesson`: the page keeps each card back until V names it, as with a lesson's pieces.)
        director.page(owner, [normalizeOp({op: 'scene', title: made.title, lesson: true}), normalizeOp({op: 'put', block})].filter(Boolean), Math.round(Array.from(say).length / 5 * 1000) + 8000);
        last.delete(owner); last.set(owner, {cards: picked, say});
        while (last.size > 200) last.delete(last.keys().next().value);
      } else director.release?.(owner);
      return {say, cards: picked};
    },
    /** The places are being looked up for this call: the director draws nothing from the request meanwhile. */
    hold(owner) { director.hold?.(owner, totalMs + 8000); },
    forget(owner) { last.delete(owner); },
  };
}
