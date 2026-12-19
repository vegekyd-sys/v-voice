// recommend_places in a call (docs/places.md): where to look (the phone's position for "near me", else the place
// the caller named), the lookup, the writer's picks and script, then the script handed to the voice model to say,
// the way a lesson's script is (session.mjs). The voice model is also given the cards' facts, numbered as on the
// screen, so "the second one" or "when does it close" can be answered or asked about again.
import {PLACES_TOOL, ROUTE_TOOL, placesDigest} from './places.mjs';

export {PLACES_TOOL, ROUTE_TOOL};
// One line in the instructions; the rest comes with a recommendation's result (PLACES_FOLLOW_UP), when it applies.
export const PLACES_ROUTING = '找去处：没说要哪类店或场所（只问去哪玩，说了在哪一带也算没说）或要看当下活动、口碑的，先 web_search 查了讲，不调 recommend_places；说了哪类，或要看某处在哪多远，才上地图（附近 near 写 here）；怎么去用 show_route。';
export const PLACES_FOLLOW_UP = '之后：用户问其中某一家（第几个怎么样、几点关门、多远、电话），用这些事实直接回答，不要再调用；要换一批（近一点、便宜点、换一类、再来几家），带着新要求再调用 recommend_places，want 和 query 按新要求重写，near 沿用这次的，除非用户说了新地方；要订位、订房、排号或查某一家的详细评价，用 delegate_to_v，写上那一家的名字和地址。';
// "here": the caller's own position. The voice model writes it as told (PLACES_TOOL); anything else names a place.
const PLACES_NOTE_NONE = '\u0000places-note';
// The city each call was last about (Amap's lookup gives it): a place named again without its city is looked for there.
const regions = new Map();
// The web search waits this long at most (production web_search p50 1.3 s, p90 2.2 s, 12-06…12-09); its text is cut
// to this length.
const RESEARCH_MS = 3_000, REFERENCE_CHARS = 3_000;
// "Close by": within the map tool's own first ring (3 km); fewer than three places there is a thin lookup.
const CLOSE_METRES = 3_000;
// The caller's own position: "here" as the tool asks, nothing written, or coordinates the model copied from
// get_current_location (call c02a2b58, 12-09: the position was fetched first and the lookup found nothing near "it";
// the web, asked about the same words from the server, answered with shops in Singapore).
const COORDINATES = /^\s*-?\d{1,3}(?:\.\d+)?\s*[,，\s]\s*-?\d{1,3}(?:\.\d+)?\s*$/u;
const nearKind = near => { const words = String(near ?? '').trim(); return !words ? 'empty' : /^here$/iu.test(words) ? 'here' : COORDINATES.test(words) ? 'coordinates' : 'named'; };
const nearCaller = near => nearKind(near) !== 'named';
// A position the phone gave in this call this recently is used again for a lookup near the caller (a walk of a
// couple of minutes changes little about what is near), instead of asking the phone for another 7–10 s fix.
const RECENT_FIX_MS = 120_000;
const whereIsCaller = async (location, signal) => location.recent?.(RECENT_FIX_MS) ?? location.request(signal);

/**
 * Run one recommend_places call. `bridge` is the call's voice bridge, `location` the call's device location (or
 * null), `places` = {search, recommender}, `invoke(name, args, options)` the call's own Gateway tools.invoke (the
 * map tool is called through it). `settle()` waits for V to finish the line it is on; `live()` says
 * whether the call and its turn are still the same. Answers the tool's own result.
 */
export async function recommendPlaces({call, owner, bridge, location, places, invoke, research = null, researchMs = RESEARCH_MS, ask = '', retell = false, quiet = false, signal, audit = () => {}, settle = async () => {}, live = () => true}) {
  const {want, query, near} = call.args, started = Date.now();
  bridge.beginBackgroundTool(call.callId, want);
  places.recommender.hold?.(owner);
  // The web, asked beside the map (`research(words, signal)` answers a few lines of text, or null): the map finds
  // kinds of places and says nothing of what is worth doing, so "去哪玩，就在新天地附近" found only whatever its
  // search word matched (12-09). The search goes out with the map lookup (a named place; near the caller, the city
  // this call was last about), so it is not added after it. When the map found little close by, the writer gets both
  // and decides which answers the caller; when it found plenty, the map answers alone. Near the caller with no city
  // known yet, the web is asked once the map has said which city, and only when it found little.
  const lookAround = place => {
    if (typeof research !== 'function') return null;
    const at = Date.now(), limit = AbortSignal.any([AbortSignal.timeout(researchMs), ...(signal ? [signal] : [])]);
    return research(`${place} ${want}`.trim(), limit).catch(() => null).then(text => {
      const reference = typeof text === 'string' ? text.trim().slice(0, REFERENCE_CHARS) : '';
      audit({type: 'places.research', voiceSessionId: owner, callId: call.callId, ok: Boolean(reference), chars: reference.length, ms: Date.now() - at});
      return reference;
    });
  };
  const named = nearCaller(near) ? '' : String(near ?? '').trim();
  const known = nearCaller(near) ? regions.get(owner) ?? '' : '';
  let searching = named ? lookAround(named) : known ? lookAround(known) : null;
  // The phone's position, asked for only when the caller wants somewhere near them, and only for this call.
  let here = null, located = 'not-asked';
  if (nearCaller(near)) {
    if (!location) located = 'unavailable';
    else {
      const answer = await whereIsCaller(location, signal).catch(error => ({ok: false, reason: String(error?.message ?? error).slice(0, 60)}));
      located = answer?.ok ? answer.reused ? 'reused' : 'ok' : answer?.reason ?? 'failed';
      if (answer?.ok) here = {lat: answer.location.latitude, lng: answer.location.longitude};
    }
  }
  let found = {places: [], center: here, from: here ? 'here' : 'none'}, failure = '';
  try {
    found = await places.search.search({query, near: nearCaller(near) ? '' : near, here, region: regions.get(owner) ?? '', invoke, signal});
    if (found.city) { regions.delete(owner); regions.set(owner, found.city); while (regions.size > 200) regions.delete(regions.keys().next().value); }
  }
  catch (error) { failure = String(error?.message ?? error).slice(0, 120); }
  // "Near me" without the phone's position: the writer asks for a place instead of saying nothing was found.
  if (nearCaller(near) && !here) found = {...found, missing: 'location'};
  // (Where the caller is is not written down: only whether it was known, and how far the lookup got.)
  audit({type: 'places.lookup', voiceSessionId: owner, callId: call.callId, near: nearKind(near), located, from: found.from, found: found.places.length, ms: Date.now() - started, ...(found.via ? {via: found.via} : {}), ...(failure ? {failure} : {})});
  const close = found.places.filter(place => place.metres === undefined || place.metres <= CLOSE_METRES).length;
  const thin = close < 3;
  if (!searching && !failure && found.from === 'here' && thin && found.city) searching = lookAround(found.city);
  // Only a thin lookup is given the web: beside a map that found what was asked, the writer added the web's shops
  // (no card, open or not unknown: 2 of 5 runs, 12-09), so there the map answers alone and nothing waits for the web.
  // A place the map looked for and could not put anywhere, with nothing found, is not searched for on the web either:
  // asked from the server, the web answers for the server's own country (c02a2b58: shops in Singapore). The writer
  // asks the caller where instead. (A map that failed, or found places it could not measure, still has the web.)
  const reference = searching && thin && !(!failure && found.from === 'none' && !found.places.length) ? await searching : '';
  // The map looked and found nothing for this word (12-08, call d1b04a4d: 「明天去哪玩」 written as the search word,
  // twice). The map finds kinds of places, not wishes. A model that acts on a note from the service (`retell`: Gemini,
  // GPT Live) is told so and chooses again itself: a search, the map with a kind, or a question. SeedRealtime and
  // SeedDuplex answer speech only (a text item is history, never answered), so for them the writer says it, told the
  // search word, and offers a search or asks for a kind; the caller's answer is the next turn.
  const empty = !failure && !found.missing && !found.places.length && ['here', 'named'].includes(found.from);
  if (empty) audit({type: 'places.empty', voiceSessionId: owner, callId: call.callId, from: found.from, retell: Boolean(retell), reference: Boolean(reference)});
  if (empty && retell && !reference) {
    places.recommender.release?.(owner);
    if (!live()) return {placesDelivered: false, stale: true};
    bridge.completeBackgroundTool(call.callId, {cancelled: true});
    const where = found.from === 'named' ? found.anchor || near : '我附近';
    bridge.sendUserMessage?.(`（地图在${where}按「${Array.from(String(query)).slice(0, 40).join('')}」一家也没找到。地图只按一类地方或店名找（火锅、咖啡、公园、美术馆），找不了“好玩、适合逛”这类要求。你自己判断：我要的是去处、正在办的活动或口碑，就用 web_search 查了再讲；要的是某一类店，换成那一类再调用 recommend_places；拿不准就问我想要哪一类。不要编店名。我刚才说的是：${Array.from(String(ask || want)).slice(-200).join('')}）`);
    return {placesDelivered: false, empty: true};
  }
  // Nothing found where the map could not look (no position, an unknown place): the writer says so and asks back.
  // (With a reference the writer may recommend from the web alone: places with no card, the map offered next.)
  // Use the same authorized map tool for the active destination on this call's board.
  const previewRoute = found.source === 'google' && places.search.route
    ? async request => (await places.search.route({...request, invoke})).route : null;
  const made = await places.recommender.recommend({owner, want, ask, query, found, reference, quiet, signal, previewRoute}).catch(() => null);
  if (made) await settle();
  if (!live()) return {placesDelivered: false, stale: true};
  if (!made) {
    bridge.completeBackgroundTool(call.callId, {cancelled: true});
    bridge.sendUserMessage?.(`（找地方的工具这次没有准备好。请你直接告诉我没查到，不要编店名，问我要不要换个说法或者换个地方再找：${Array.from(String(ask || want)).slice(-200).join('')}）`);
    return {placesDelivered: false};
  }
  const cards = made.cards.length ? `屏幕上的地点卡，按顺序编号；用户说“第几个”指这里。卡片上的事实只能用这里的，没有的不要编：\n${placesDigest(made.cards, {anchor: found.from === 'named' ? found.anchor ?? '' : ''})}\n${PLACES_FOLLOW_UP}` : '';
  // The cards also go to the model as a standing note of what is on the screen, beside V's own turn: when the
  // caller cuts in while V is reading, that turn is kept only as far as it was heard, and "the second one" would
  // have nothing to point at. (No instructions line is replaced: PLACES_NOTE_NONE is never in them.)
  if (cards) bridge.updateTerminalContext?.(cards, PLACES_NOTE_NONE, {notice: '屏幕地点卡通知', reply: '好，之后说第几家、哪一家，以这份为准。'});
  bridge.completeBackgroundTool(call.callId, {result: made.say + (cards ? `\n\n（${cards}）` : '')}, {spokenText: made.say, displayedFullResult: true, script: true});
  return {placesDelivered: true, cards: made.cards.length};
}

const MODE_WORDS = {walking: '步行', transit: '公交地铁', driving: '开车', bicycling: '骑车'};
const far = metres => metres >= 1000 ? `${(metres / 1000).toFixed(metres >= 10000 ? 0 : 1)} 公里` : `${Math.max(10, Math.round(metres / 10) * 10)} 米`;
const minutes = seconds => seconds >= 3600 ? `${Math.floor(seconds / 3600)} 小时${Math.round(seconds % 3600 / 60) ? ` ${Math.round(seconds % 3600 / 60)} 分钟` : ''}` : `${Math.max(1, Math.round(seconds / 60))} 分钟`;
/** What the voice model is told of a route: the map tool's facts only, for it to say in its own words. */
export function routeFacts(route) {
  const provider = route.source === 'google' ? 'Google Maps' : '高德';
  if (route.linkOnly) return `${provider} 未返回到${route.to.name}的${MODE_WORDS[route.mode]}路线或时间。只告诉用户可以点 Google Maps 查看${MODE_WORDS[route.mode]}，不要估算时间、班次或换乘，也不要说地图上已有路线。`;
  const also = (route.also ?? []).map(way => `${MODE_WORDS[way.mode]} ${far(way.metres)}，约 ${minutes(way.seconds)}`);
  return [`路线（${provider}）：${route.from.name || '你这里'} → ${route.to.name}，${MODE_WORDS[route.mode]} ${far(route.metres)}，约 ${minutes(route.seconds)}`
    + (route.asked ? `（${route.source === 'google' ? '暂未查到' : '没有'}${MODE_WORDS[route.asked]}的路线，这是${MODE_WORDS[route.mode]}的）` : '') + '。',
    route.alternateOpen ? `Google Maps 未返回公交地铁时间，可点公交入口查看。这里的时间只适用于${MODE_WORDS[route.mode]}。` : '',
    also.length ? `另外：${also.join('；')}。` : '',
    route.steps.length ? `${MODE_WORDS[route.mode]}怎么走：${route.steps.slice(0, 5).join('；')}。` : '',
    route.source === 'google' && !route.line?.length ? '地图没有返回路线图形，可点导航查看。不要说图上已画线。' :
    `屏幕上的地图已画出${also.length ? `${MODE_WORDS[route.mode]}的` : '这条'}路线，下面有导航按钮（用户自己点）。用一两句话告诉用户多远、多久${also.length ? '（几种走法的时间都说）' : ''}、大致怎么走；没给的信息不要编。`].filter(Boolean).join('\n');
}
// Beyond a walk the map tool picks public transport; the caller may as well drive, so the drive is asked alongside
// (12-08, Tianyi: 远的只有公共交通). Only when the caller did not say how they go.
const ALSO = {transit: 'driving', bicycling: 'driving'};

/**
 * Run one show_route call: the caller's position when they start from where they are, the map tool's route, the
 * way drawn on a page of its own. Answers the facts for the voice model to say (an ordinary tool result).
 */
export async function showRoute({call, owner, location, places, invoke, signal, record = () => {}}) {
  const started = Date.now(), {to, mode = ''} = call.args ?? {}, from = nearCaller(call.args?.from) ? '' : String(call.args.from).trim();
  let here = null, located = 'not-asked';
  if (!from) {
    if (!location) located = 'unavailable';
    else {
      const answer = await whereIsCaller(location, signal).catch(error => ({ok: false, reason: String(error?.message ?? error).slice(0, 60)}));
      located = answer?.ok ? answer.reused ? 'reused' : 'ok' : answer?.reason ?? 'failed';
      if (answer?.ok) here = {lat: answer.location.latitude, lng: answer.location.longitude};
    }
  }
  // A place on the screen goes by the map tool's own id, so "the second one" is that very place.
  const shelf = places.recommender.shelf, toId = shelf?.idOf?.(owner, to) || '', fromId = from ? shelf?.idOf?.(owner, from) || '' : '';
  let found = null, failure = '';
  const request = {to: toId || to, from: fromId || from, here, region: regions.get(owner) ?? '', invoke};
  // The drive is asked at the same time, not after, and its failure is only a fact less.
  const drive = mode ? null : places.search.route({...request, mode: 'driving'}).catch(() => null);
  try { found = await places.search.route({...request, mode}); }
  catch (error) { failure = String(error?.message ?? error).slice(0, 120); }
  const other = drive && found?.route && ALSO[found.route.mode] ? (await drive)?.route : null;
  if (other && !other.linkOnly && !found.route.linkOnly && other.mode === ALSO[found.route.mode]) found = {...found, route: {...found.route, also: [{mode: other.mode, metres: other.metres, seconds: other.seconds}]}};
  // (Where the caller is is not written down: only whether it was known and how the lookup went.)
  record({type: 'board.route', voiceSessionId: owner, located, ok: Boolean(found?.route), ...(found?.route ? {mode: found.route.mode, ...(found.route.linkOnly ? {linkOnly: true} : {metres: found.route.metres, seconds: found.route.seconds}), ...(found.route.also ? {also: found.route.also} : {})} : {}),
    ...(found?.missing ? {missing: found.missing} : {}), ...(found?.unknown ? {unknown: true} : {}), ...(found?.via ? {via: found.via} : {}), ms: Date.now() - started, ...(failure ? {failure} : {})});
  if (failure) return {error: '这次没查到路线。告诉用户没查到，不要编路线，可以问要不要换个说法再查。'};
  if (found?.missing === 'location') return {error: '拿不到用户现在的位置。请用户说一个出发的地方（地名或地标），再查。'};
  if (!found?.route) return {error: '这两个地方有一个没找到，或者它们之间没有路线。请用户把地名说得具体一点（带上城市）。'};
  const displayed = places.recommender.showRoute?.({owner, route: found.route, fromCaller: !from && Boolean(here), other});
  return {route: routeFacts(displayed?.mode ? displayed : found.route)};
}
