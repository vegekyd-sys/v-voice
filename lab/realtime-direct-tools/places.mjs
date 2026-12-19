// Places for a recommendation told on the board (docs/places.md): restaurants, hotels, cafés, sights
// around the caller or around a place they name. The voice model asks with recommend_places; this module
// looks the places up and hands back plain facts (name, where, rating, price, hours, phone, a picture).
// Which ones to recommend, why, and what "the second one" or "closer" means are the writer model's
// (board-places.mjs) and the voice model's to decide: nothing here ranks by words.
import {createHash} from 'node:crypto';

// Kept short: every call of a model with the trait carries it, and a longer setup made Gemini's first voice slower
// (12-06 A/B). What to do after a recommendation comes with its result (places-call.mjs PLACES_FOLLOW_UP).
export const PLACES_TOOL = Object.freeze({type: 'function', name: 'recommend_places',
  description: '在屏幕上放地图和地点卡，并写好讲稿给你念：按类别查一片地方附近真实的店和场所（名字、距离、评分、营业时间、电话），不知道那里正在办什么活动、展览或演出。用户说了要哪类地方（吃饭、咖啡、住宿、公园、美术馆），或已经说定的场所想看在哪、多远，或要换一批时调用；只说去哪玩、想逛逛，没说哪类（只说了在哪，比如新天地附近、家附近，也不算说了哪类），不要调用，先搜索或问一句。调用后只说一句短话等讲稿，不要自己推荐或编店名。',
  parameters: {type: 'object', additionalProperties: false, required: ['want', 'query', 'near'], properties: {
    want: {type: 'string', description: '用户要什么，用用户的话写全（口味、预算、人数、不要哪几家）；先搜索过的，写上搜到的要点。'},
    query: {type: 'string', description: '地图搜索词：一类地方（川菜、火锅、咖啡、酒店、公园、美术馆）或一个具体场所的名字；境外可用当地名称（如 ラーメン）。“好玩、人少、适合逛”这类要求写进 want，不写这里（地图按词找店，搜不到）；写不出一类地方或店名，就不要调用。'},
    near: {type: 'string', description: '用户说附近、这里、我家附近时写 here（工具自己取位置）；否则写那个地方的当地叫法，带上城市，例如 上海新天地、东京涩谷站。'},
  }}});

// The way somewhere, drawn on the screen's map (places-call.mjs showRoute): looked up by V's map tool, answered to
// the voice model as facts it says in its own words (not a script: SeedRealtime stops a script on echo, 12-07).
export const ROUTE_TOOL = Object.freeze({type: 'function', name: 'show_route',
  description: '查怎么去一个地方，并在屏幕地图上画出路线和导航按钮：用户问怎么去、多远、要多久、帮我导航时调用。结果回来后按结果用自己的话说，不要编路线。',
  parameters: {type: 'object', additionalProperties: false, required: ['to'], properties: {
    to: {type: 'string', description: '去哪：地名带城市（例如 上海浦东国际机场），或屏幕上地点卡里那一家的名字。'},
    from: {type: 'string', description: '从哪出发：用户说了起点才写（地名带城市）；从用户现在的位置出发就不写。'},
    mode: {type: 'string', enum: ['walking', 'transit', 'driving', 'bicycling'], description: '用户指定了怎么去才写；不写就按距离选。'},
  }}});

/** How far apart two points are, in metres (haversine, on WGS84 coordinates). */
export function distanceM(a, b) {
  const rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h))));
}
/** About how long it takes to walk a straight-line distance: streets are about a third longer, at 75 m a minute. */
export const walkMinutes = metres => Math.max(1, Math.round(metres * 1.3 / 75));
/** How far a place is, as said to the caller: metres or kilometres, with the walk only when it is a walk (half an hour
 * at most, as on the cards). Beyond that nobody walks, and "走九十五分钟" (12-08, a place 5 km off) misled. */
export const distanceWords = (metres, {googlePlaceId} = {}) => {
  const far = metres >= 1000 ? `${(metres / 1000).toFixed(metres >= 10000 ? 0 : 1)} 公里` : `${Math.max(10, Math.round(metres / 10) * 10)} 米`, walk = walkMinutes(metres);
  if (googlePlaceId) return `直线距离 ${far}`;
  return walk <= 30 ? `${far}（步行约 ${walk} 分钟）` : far;
};

const text = (value, limit) => typeof value === 'string' ? Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('') : '';
const point = value => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite) && Math.abs(value[0]) <= 90 && Math.abs(value[1]) <= 180 ? {lat: value[0], lng: value[1]} : null;
// Hours of today, as the place keeps them ("10:00–23:00"), and whether it is open at `now` in its own time zone.
export function hoursToday(hours, timezone, now) {
  const today = Array.isArray(hours?.current_day) ? hours.current_day.filter(slot => /^\d{1,2}:\d{2}$/u.test(slot?.opens ?? '') && /^\d{1,2}:\d{2}$/u.test(slot?.closes ?? '')) : [];
  if (!today.length) return null;
  const span = today.map(slot => `${slot.opens}–${slot.closes}`).join(', ');
  let open;
  try {
    const clock = new Date(now).toLocaleTimeString('en-GB', {timeZone: timezone || 'UTC', hour: '2-digit', minute: '2-digit', hour12: false});
    const minutes = value => { const [h, m] = value.split(':').map(Number); return h * 60 + m; };
    const at = minutes(clock);
    open = today.some(slot => { const from = minutes(slot.opens), to = minutes(slot.closes); return to > from ? at >= from && at < to : at >= from || at < to; });
  } catch { open = undefined; }
  return {span, ...(open === undefined ? {} : {open})};
}

/** One place as the writer and the page see it: facts only, each from the lookup. */
export function placeFromBrave(raw, {now = Date.now()} = {}) {
  const at = point(raw?.coordinates), name = text(raw?.title, 60);
  if (!at || !name) return null;
  const rating = raw.rating && Number.isFinite(raw.rating.ratingValue) && raw.rating.ratingValue > 0
    ? {value: Math.round(raw.rating.ratingValue * 10) / 10, of: Number(raw.rating.bestRating) || 5, ...(Number.isFinite(raw.rating.reviewCount) ? {count: raw.rating.reviewCount} : {}), source: raw.rating.is_tripadvisor ? 'Tripadvisor' : ''} : null;
  const phone = text(raw.contact?.telephone, 24).replace(/[^\d+()\- ]/gu, '');
  const site = [raw.provider_url, raw.url].find(value => typeof value === 'string' && /^https:\/\//u.test(value) && value.length < 400) ?? '';
  const picture = [raw.thumbnail?.src, raw.thumbnail?.original].find(value => typeof value === 'string' && /^https:\/\//u.test(value) && value.length < 1200) ?? '';
  const hours = hoursToday(raw.opening_hours, raw.timezone, now);
  // This fallback has WGS84 coordinates but no provider ID. Use the
  // result's country/time zone rather than guessing from a bounding box.
  const country = text(raw.postal_address?.countryCode ?? raw.country_code, 2).toUpperCase();
  const mainland = country ? country === 'CN' : ['Asia/Shanghai', 'Asia/Urumqi', 'Asia/Chongqing', 'Asia/Harbin', 'PRC'].includes(raw.timezone);
  const kinds = [...(Array.isArray(raw.serves_cuisine) ? raw.serves_cuisine : []), ...(Array.isArray(raw.categories) ? raw.categories : []), raw.description].map(value => text(value, 30)).filter(Boolean);
  return {key: createHash('sha256').update(String(raw.id ?? name + at.lat + at.lng)).digest('hex').slice(0, 12), name, lat: at.lat, lng: at.lng, mapProvider: mainland ? 'amap' : 'google',
    ...(rating ? {rating} : {}), ...(text(raw.price_range, 16) ? {price: text(raw.price_range, 16)} : {}), ...(kinds.length ? {kinds: [...new Set(kinds)].slice(0, 4)} : {}),
    ...(text(raw.postal_address?.displayAddress, 120) ? {address: text(raw.postal_address.displayAddress, 120)} : {}),
    ...(phone.replace(/\D/gu, '').length >= 5 ? {phone} : {}), ...(site ? {site} : {}), ...(picture ? {picture} : {}), ...(hours ? {hours} : {})};
}

// The same place listed twice (once per source, or with its name in two scripts): within 40 m and sharing
// most of a name, or within 8 m. The first one listed is kept.
const sameName = (a, b) => { const x = a.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''), y = b.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); return x && y && (x.includes(y) || y.includes(x)); };
export function distinctPlaces(places) {
  const kept = [];
  for (const place of places) if (!kept.some(other => { const apart = distanceM(other, place); return apart < 8 || apart < 40 && sameName(other.name, place.name); })) kept.push(place);
  return kept;
}

/**
 * The place lookup. Brave's local results (the board's image-search key): coordinates, a picture, and often
 * hours and a phone; a rating and a price for some. `search` answers {places, center, from}: `center` is
 * where the places are measured from (the caller, or the place they named), `from` says which of the two.
 */
export function createPlaceSearch({braveKey = '', fetchImpl = fetch, now = Date.now, timeoutMs = 6000, limit = 12} = {}) {
  const fetchBody = async (q, {at = null, signal, locations = true} = {}) => {
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    url.searchParams.set('q', q); url.searchParams.set('count', locations ? '20' : '5');
    if (locations) url.searchParams.set('result_filter', 'locations');
    const timer = AbortSignal.timeout(timeoutMs), both = signal ? AbortSignal.any([signal, timer]) : timer;
    const response = await fetchImpl(url, {signal: both, headers: {'x-subscription-token': braveKey, accept: 'application/json',
      ...(at ? {'x-loc-lat': at.lat.toFixed(5), 'x-loc-long': at.lng.toFixed(5)} : {})}});
    if (!response.ok) throw Object.assign(Error(`place search HTTP ${response.status}`), {status: response.status});
    return response.json();
  };
  const placesOf = body => (Array.isArray(body?.locations?.results) ? body.locations.results : []).map(raw => placeFromBrave(raw, {now: now()})).filter(Boolean);
  const ask = async (q, options) => placesOf(await fetchBody(q, options));
  // Where a named place is: a landmark or a station is rarely a "local result" of its own, so this is an ordinary
  // search, whose answer box carries the coordinates of a place, else its first local result.
  const locate = async (named, {signal} = {}) => {
    const body = await fetchBody(named, {signal, locations: false});
    const box = body?.infobox?.results?.find?.(result => result?.subtype === 'location' && Array.isArray(result.coordinates));
    if (box) { const [lat, lng] = box.coordinates.map(Number); if (Number.isFinite(lat) && Number.isFinite(lng)) return {key: '', name: text(box.title, 80) || named, lat, lng}; }
    return placesOf(body)[0] ?? null;
  };
  return {
    available: Boolean(braveKey),
    /** `here`: the caller's position ({lat, lng}, WGS84) when they asked for somewhere near them; else `near` names the place. */
    async search({query, near = '', here = null, signal} = {}) {
      const words = text(query, 80);
      if (!words) throw Error('没有搜索词');
      const named = here ? '' : text(near, 80);
      // A named place is looked up beside the places, so they can be measured from it.
      const [found, anchor] = await Promise.all([ask(named ? `${words} near ${named}` : words, {at: here, signal}),
        named ? locate(named, {signal}).catch(() => null) : Promise.resolve(null)]);
      const center = here ?? (anchor ? {lat: anchor.lat, lng: anchor.lng} : null);
      let places = distinctPlaces(found).filter(place => !anchor || (anchor.key ? place.key !== anchor.key : distanceM(anchor, place) > 8));
      if (center) {
        places = places.map(place => ({...place, metres: distanceM(center, place)}));
        // "Near" is the closest ring that still has a few places in it (2, 5, then 15 km), the lookup's order kept
        // inside it; a far-off namesake (a chain's branch across town) is not near. Nothing that close: the nearest.
        const ring = [2000, 5000, 15000].find(radius => places.filter(place => place.metres <= radius).length >= 3);
        places = ring ? places.filter(place => place.metres <= ring) : [...places].sort((a, b) => a.metres - b.metres).slice(0, limit);
      }
      return {places: places.slice(0, limit), center, from: here ? 'here' : anchor ? 'named' : 'none', ...(anchor ? {anchor: anchor.name} : {})};
    },
  };
}

/** What the voice model is told about the cards on the screen, numbered as the caller sees them. */
export function placesDigest(cards, {anchor = ''} = {}) {
  // Measured from a place the caller named, the distance says so: "走 12 分钟" from 浦东's middle was heard as from home (12-08).
  return cards.map((card, index) => [`${index + 1}. ${card.name}`, card.metres !== undefined ? `${anchor ? `离${anchor} ` : ''}${distanceWords(card.metres, card)}` : '',
    card.rating ? `评分 ${card.rating.value}${card.rating.count ? `（${card.rating.count} 条）` : ''}` : '', card.price ? `价位 ${card.price}` : '',
    card.hours ? `今天 ${card.hours.span}${card.hours.open === false ? '，现在没开' : card.hours.open ? '，现在开着' : ''}` : '', card.phone ? `电话 ${card.phone}` : '',
    card.address ? `地址 ${card.address}` : ''].filter(Boolean).join('；')).join('\n');
}
