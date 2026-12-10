// Where a call's places come from (docs/places.md). In China: V's own map tool `v_map` (v-openclaw-platform
// apps/v-map), the one text V uses too, called by this service through the Gateway's tools.invoke, not by a
// model. Elsewhere, or for a place the map tool does not know: Brave's local results (places.mjs
// createPlaceSearch). Both answer {places, center, from, anchor?, city?}; the map tool's coordinates are GCJ-02
// (`datum: 'gcj02'`) and the page draws them so.

const text = (value, limit) => typeof value === 'string' ? Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('') : '';
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const https = (value, limit) => typeof value === 'string' && /^https:\/\//u.test(value) && value.length < limit ? value : '';

/** One place of the map tool's answer as the writer and the page see it: its facts only, checked. */
export function placeFromMap(raw) {
  const lat = number(raw?.lat), lng = number(raw?.lng), name = text(raw?.name, 60), key = text(raw?.id, 24);
  if (lat === null || lng === null || !name || !key) return null;
  const rating = number(raw.rating?.value), metres = number(raw.metres), phone = text(raw.phone, 24);
  const kinds = (Array.isArray(raw.kinds) ? raw.kinds : []).map(value => text(value, 30)).filter(Boolean).slice(0, 4);
  const hours = text(raw.hours?.span, 60);
  return {key, name, lat, lng, datum: 'gcj02',
    ...(rating !== null && rating > 0 ? {rating: {value: rating, of: number(raw.rating.of) ?? 5, source: text(raw.rating.source, 20)}} : {}),
    ...(text(raw.price, 30) ? {price: text(raw.price, 30)} : {}), ...(kinds.length ? {kinds} : {}),
    ...(text(raw.address, 120) ? {address: text(raw.address, 120)} : {}), ...(phone ? {phone} : {}),
    ...(https(raw.picture, 1200) ? {picture: raw.picture} : {}),
    ...(hours ? {hours: {span: hours, ...(typeof raw.hours.open === 'boolean' ? {open: raw.hours.open} : {})}} : {}),
    ...(metres !== null ? {metres: Math.round(metres)} : {})};
}

/** Google's encoded polyline (precision 5, lat then lng), as the map tool sends a route's line: [[lng, lat], …]. */
export function decodeLine(encoded) {
  const points = [], line = typeof encoded === 'string' ? encoded.slice(0, 8000) : '';
  let i = 0, lat = 0, lng = 0;
  const take = () => { let result = 0, shift = 0, b; do { b = line.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20 && i < line.length); return result & 1 ? ~(result >> 1) : result >> 1; };
  while (i < line.length && points.length < 400) { lat += take(); lng += take(); points.push([lng / 1e5, lat / 1e5]); }
  return points.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)) ? points : [];
}
const MODES = new Set(['walking', 'bicycling', 'driving', 'transit']);
const end = raw => { const lat = number(raw?.lat), lng = number(raw?.lng), name = text(raw?.name, 60); return lat !== null && lng !== null ? {name, lat, lng} : null; };

/** The map tool's route, checked: {mode, asked?, metres, seconds, from, to, steps, line, open}; null when there is none. */
export function routeFromMap(raw) {
  const from = end(raw?.from), to = end(raw?.to), metres = number(raw?.metres), seconds = number(raw?.seconds);
  if (!from || !to || metres === null || seconds === null || !MODES.has(raw.mode)) return null;
  const open = typeof raw.open === 'string' && /^https:\/\/uri\.amap\.com\/navigation\?/u.test(raw.open) && raw.open.length < 600 ? raw.open : '';
  return {mode: raw.mode, ...(MODES.has(raw.asked) ? {asked: raw.asked} : {}), metres: Math.round(metres), seconds: Math.round(seconds), from, to,
    steps: (Array.isArray(raw.steps) ? raw.steps : []).map(step => text(step?.text, 80)).filter(Boolean).slice(0, 8), line: decodeLine(raw.line), ...(open ? {open} : {})};
}

/**
 * The map tool as a lookup. Each search carries `invoke(name, args)`: the call's own Gateway tools.invoke (the
 * call's agent and session). The caller's position goes in `at` (WGS84) and only from here: the Gateway refuses
 * `at` from a model. An unknown place answers {places: [], from: 'unknown'}, so the caller can ask Brave.
 */
export function createMapToolSearch({name = 'v_map', timeoutMs = 9000} = {}) {
  return {
    available: true,
    async search({query, near = '', here = null, region = '', invoke} = {}) {
      if (typeof invoke !== 'function') throw Error('map tool: no Gateway');
      const args = {action: 'find', query: text(query, 40), details: true,
        ...(here ? {at: {lat: here.lat, lng: here.lng}} : {near: text(near, 60)}), ...(text(region, 20) ? {region: text(region, 20)} : {})};
      const answer = await invoke(name, args, {timeoutMs});
      const found = answer?.output?.details?.structuredContent;
      if (answer?.ok === false || answer?.output?.isError || !found || typeof found !== 'object') throw Error(`map tool: ${text(String(answer?.error?.message ?? 'no answer'), 60)}`);
      if (found.ok !== true) throw Error(`map tool: ${text(String(found.error ?? 'failed'), 40)}`);
      if (found.from === 'unknown') return {places: [], center: null, from: 'unknown'};
      const center = number(found.center?.lat) !== null && number(found.center?.lng) !== null ? {lat: found.center.lat, lng: found.center.lng} : null;
      const places = (Array.isArray(found.places) ? found.places : []).map(placeFromMap).filter(Boolean);
      return {places, center, datum: 'gcj02', from: found.from === 'here' ? 'here' : found.from === 'named' ? 'named' : 'none',
        ...(text(found.anchor, 80) ? {anchor: text(found.anchor, 80)} : {}), ...(text(found.city, 20) ? {city: text(found.city, 20)} : {}),
        ...(found.missing === 'location' ? {missing: 'location'} : {}), source: 'amap', ...(found.via === 'relay' || found.via === 'direct' ? {via: found.via} : {})};
    },
    /**
     * The way from `from` (a place's name or id; missing: the caller, at `here`) to `to` (a name or a place id from a
     * lookup). Answers {route} or {route: null, missing: 'location' | unknown: true}.
     */
    async route({from = '', to, mode = '', here = null, region = '', invoke} = {}) {
      if (typeof invoke !== 'function') throw Error('map tool: no Gateway');
      const args = {action: 'route', to: text(to, 60), details: true, ...(text(from, 60) ? {from: text(from, 60)} : here ? {at: {lat: here.lat, lng: here.lng}} : {}),
        ...(MODES.has(mode) ? {mode} : {}), ...(text(region, 20) ? {region: text(region, 20)} : {})};
      const answer = await invoke(name, args, {timeoutMs});
      const found = answer?.output?.details?.structuredContent;
      if (answer?.ok === false || answer?.output?.isError || !found || typeof found !== 'object') throw Error(`map tool: ${text(String(answer?.error?.message ?? 'no answer'), 60)}`);
      if (found.ok !== true) {
        // A place it could not find at either end is the caller's to say again, not a failure.
        if (['unknown-id', 'not-found', 'no-route'].includes(found.error)) return {route: null, unknown: true};
        throw Error(`map tool: ${text(String(found.error ?? 'failed'), 40)}`);
      }
      if (found.missing === 'location') return {route: null, missing: 'location'};
      const route = routeFromMap(found.route);
      return route ? {route, ...(found.via === 'relay' || found.via === 'direct' ? {via: found.via} : {})} : {route: null, unknown: true};
    },
  };
}

/**
 * The lookup a call uses: the map tool where the caller is (or for any place they named), Brave elsewhere or when
 * the map tool does not know the place or fails. Either may be missing.
 */
export function createPlaceLookup({map = null, brave = null, inChina = () => false} = {}) {
  const has = lookup => Boolean(lookup?.available);
  return {
    available: has(map) || has(brave),
    async search(request = {}) {
      // Neither where the caller is nor a place: nothing to look around (a search with no place finds anywhere).
      if (!request.here && !String(request.near ?? '').trim()) return {places: [], center: null, from: 'none'};
      const mapFirst = has(map) && (request.here ? inChina(request.here) : true);
      if (mapFirst) {
        const found = await map.search(request).catch(error => (has(brave) ? {places: [], from: 'unknown', failure: error} : Promise.reject(error)));
        if (found.from !== 'unknown' || !has(brave)) return found.from === 'unknown' ? {places: [], center: null, from: 'none'} : found;
      }
      if (!has(brave)) return {places: [], center: null, from: 'none'};
      return {...await brave.search(request), source: 'brave'};
    },
    /** A route, from the map tool (in China; elsewhere it does not know the places and says so). */
    route: map?.route ? request => map.route(request) : null,
  };
}
