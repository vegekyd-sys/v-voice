// recommend_places in a call (docs/places.md): where to look (the phone's position for "near me", else the place
// the caller named), the lookup, the writer's picks and script, then the script handed to the voice model to say,
// the way a lesson's script is (session.mjs). The voice model is also given the cards' facts, numbered as on the
// screen, so "the second one" or "when does it close" can be answered or asked about again.
import {PLACES_TOOL, placesDigest} from './places.mjs';

export {PLACES_TOOL};
export const PLACES_ROUTING = '推荐地方（吃饭、住宿、咖啡、去哪玩）用 recommend_places：它会查真实的店、在屏幕上放地图和卡片、写好讲稿，你照着念，不要自己先推荐，不要编店名，也不要为此调用 explain_on_board、web_search 或 delegate_to_v。用户问屏幕上的某一家（第几个怎么样、几点关门、多远、电话），用工具结果里那几家的事实直接回答，不要为此再调用。用户要换一批（近一点、便宜点、换一类、再来几家）时，带着新要求再调用一次，near 沿用上一次的，除非用户说了新的地方。用户要你去订位、订房、排号，或者查某一家的详细评价时，用 delegate_to_v，把那一家的名字和地址写进去。';
// "here": the caller's own position. The voice model writes it as told (PLACES_TOOL); anything else names a place.
const PLACES_NOTE_NONE = '\u0000places-note';
const nearCaller = near => /^\s*here\s*$/iu.test(String(near ?? ''));

/**
 * Run one recommend_places call. `bridge` is the call's voice bridge, `location` the call's device location (or
 * null), `places` = {search, recommender}. `settle()` waits for V to finish the line it is on; `live()` says
 * whether the call and its turn are still the same. Answers the tool's own result.
 */
export async function recommendPlaces({call, owner, bridge, location, places, ask = '', quiet = false, signal, audit = () => {}, settle = async () => {}, live = () => true}) {
  const {want, query, near} = call.args, started = Date.now();
  bridge.beginBackgroundTool(call.callId, want);
  places.recommender.hold?.(owner);
  // The phone's position, asked for only when the caller wants somewhere near them, and only for this call.
  let here = null, located = 'not-asked';
  if (nearCaller(near)) {
    if (!location) located = 'unavailable';
    else {
      const answer = await location.request(signal).catch(error => ({ok: false, reason: String(error?.message ?? error).slice(0, 60)}));
      located = answer?.ok ? 'ok' : answer?.reason ?? 'failed';
      if (answer?.ok) here = {lat: answer.location.latitude, lng: answer.location.longitude};
    }
  }
  let found = {places: [], center: here, from: here ? 'here' : 'none'}, failure = '';
  try { found = await places.search.search({query, near: nearCaller(near) ? '' : near, here, signal}); }
  catch (error) { failure = String(error?.message ?? error).slice(0, 120); }
  // (Where the caller is is not written down: only whether it was known, and how far the lookup got.)
  audit({type: 'places.lookup', voiceSessionId: owner, callId: call.callId, located, from: found.from, found: found.places.length, ms: Date.now() - started, ...(failure ? {failure} : {})});
  // Nothing found is the writer's to say too: it knows what was asked and asks back.
  const made = await places.recommender.recommend({owner, want, ask, found, quiet, signal}).catch(() => null);
  if (made) await settle();
  if (!live()) return {placesDelivered: false, stale: true};
  if (!made) {
    bridge.completeBackgroundTool(call.callId, {cancelled: true});
    bridge.sendUserMessage?.(`（找地方的工具这次没有准备好。请你直接告诉我没查到，不要编店名，问我要不要换个说法或者换个地方再找：${Array.from(String(ask || want)).slice(-200).join('')}）`);
    return {placesDelivered: false};
  }
  const cards = made.cards.length ? `屏幕上的地点卡，按顺序编号；用户说“第几个”指这里。卡片上的事实只能用这里的，没有的不要编：\n${placesDigest(made.cards)}` : '';
  // The cards also go to the model as a standing note of what is on the screen, beside V's own turn: when the
  // caller cuts in while V is reading, that turn is kept only as far as it was heard, and "the second one" would
  // have nothing to point at. (No instructions line is replaced: PLACES_NOTE_NONE is never in them.)
  if (cards) bridge.updateTerminalContext?.(cards, PLACES_NOTE_NONE, {notice: '屏幕地点卡通知', reply: '好，之后说第几家、哪一家，以这份为准。'});
  bridge.completeBackgroundTool(call.callId, {result: made.say + (cards ? `\n\n（${cards}）` : '')}, {spokenText: made.say, displayedFullResult: true, script: true});
  return {placesDelivered: true, cards: made.cards.length};
}
