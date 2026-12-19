// Text V and Voice use the same v_map node. It decides by device fix, named
// anchor or saved ID. Brave remains the existing fallback on failure.
import {googlePlaceId, googleRouteLink} from '../gpt-live-h5/place-links.mjs';

const text = (value, limit) => typeof value === 'string' ? Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('') : '';
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const https = (value, limit) => typeof value === 'string' && /^https:\/\//u.test(value) && value.length < limit ? value : '';

/** One place of the map tool's answer as the writer and the page see it: its facts only, checked. */
export function placeFromMap(raw, google = false) {
  const lat = number(raw?.lat), lng = number(raw?.lng), name = text(raw?.name, 80), key = text(raw?.id, 24);
  const id = google && googlePlaceId(raw?.googlePlaceId);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180 || !name || !key || (google && !id)) return null;
  const rating = number(raw.rating?.value), metres = number(raw.metres), phone = text(raw.phone, 24);
  const kinds = (Array.isArray(raw.kinds) ? raw.kinds : []).map(value => text(value, 30)).filter(Boolean).slice(0, 4);
  const hours = text(raw.hours?.span, 60);
  const attributions = Array.isArray(raw.attributions) ? raw.attributions.map(v => text(v, 64)).filter(Boolean).slice(0, 5) : [];
  return {key, name, lat, lng, datum: google ? 'wgs84' : 'gcj02',
    ...(google ? {googlePlaceId: id} : {}), ...(google && attributions.length ? {attributions} : {}),
    ...(rating !== null && rating > 0 ? {rating: {value: rating, of: number(raw.rating.of) ?? 5, source: google ? 'Google Maps' : text(raw.rating.source, 20),
      ...(Number.isSafeInteger(raw.rating.count) && raw.rating.count > 0 ? {count: raw.rating.count} : {})}} : {}),
    ...(text(raw.price, 30) ? {price: text(raw.price, 30)} : {}), ...(kinds.length ? {kinds} : {}),
    ...(text(raw.address, 120) ? {address: text(raw.address, 120)} : {}), ...(phone ? {phone} : {}),
    ...(!google && https(raw.picture, 1200) ? {picture: raw.picture} : {}),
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
function end(raw, google) {
  const lat = number(raw?.lat), lng = number(raw?.lng), name = text(raw?.name, 80);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return {name, lat, lng, ...(google && googlePlaceId(raw.googlePlaceId) ? {googlePlaceId: raw.googlePlaceId} : {})};
}

/** Only Google may return a link without directions, e.g. train coverage in Japan. */
export function routeFromMap(raw, {google = false, fromHere = false} = {}) {
  const from = end(raw?.from, google && !fromHere), to = end(raw?.to, google), metres = number(raw?.metres), seconds = number(raw?.seconds);
  const linkOnly = google && raw?.linkOnly === true;
  if (!from || !to || (!linkOnly && (metres === null || seconds === null)) || !MODES.has(raw.mode)) return null;
  if (google && (!to.googlePlaceId || (!fromHere && !from.googlePlaceId))) return null;
  const open = google ? googleRouteLink(to, raw.mode, from)
    : typeof raw.open === 'string' && /^https:\/\/uri\.amap\.com\/navigation\?/u.test(raw.open) && raw.open.length < 600 ? raw.open : '';
  return {mode: raw.mode, ...(MODES.has(raw.asked) ? {asked: raw.asked} : {}),
    ...(google ? {source: 'google', datum: 'wgs84'} : {}),
    ...(google && MODES.has(raw.asked) ? {alternateOpen: googleRouteLink(to, raw.asked, from)} : {}),
    ...(linkOnly ? {linkOnly: true} : {metres: Math.round(metres), seconds: Math.round(seconds)}), from, to,
    steps: (Array.isArray(raw.steps) ? raw.steps : []).map(step => text(step?.text, 100)).filter(Boolean).slice(0, 8),
    line: linkOnly ? [] : decodeLine(raw.line), ...(open ? {open} : {})};
}

function googleSource(found) {
  if (found.source === 'google' && found.datum === 'wgs84') return true;
  if ((found.source && found.source !== 'amap') || (found.datum && found.datum !== 'gcj02')) throw Error('map tool: unknown coordinates');
  return false;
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
      const google = googleSource(found);
      const places = (Array.isArray(found.places) ? found.places : []).map(p => placeFromMap(p, google)).filter(Boolean);
      const offset = found.places?.[0]?.utcOffsetMinutes;
      return {places, center, datum: google ? 'wgs84' : 'gcj02',
        ...(google && Number.isInteger(offset) && Math.abs(offset) <= 840 ? {utcOffsetMinutes: offset} : {}), from: found.from === 'here' ? 'here' : found.from === 'named' ? 'named' : 'none',
        ...(text(found.anchor, 80) ? {anchor: text(found.anchor, 80)} : {}), ...(text(found.city, 20) ? {city: text(found.city, 20)} : {}),
        ...(found.missing === 'location' ? {missing: 'location'} : {}), source: google ? 'google' : 'amap', ...(found.via === 'relay' || found.via === 'direct' ? {via: found.via} : {})};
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
      const route = routeFromMap(found.route, {google: googleSource(found), fromHere: found.from === 'here' || !!args.at});
      return route ? {route, ...(found.via === 'relay' || found.via === 'direct' ? {via: found.via} : {})} : {route: null, unknown: true};
    },
  };
}

/** Ask v_map first everywhere. A blank "near me" never becomes a search around the server. */
export function createPlaceLookup({map = null, brave = null} = {}) {
  const has = lookup => Boolean(lookup?.available);
  return {
    available: has(map) || has(brave),
    async search(request = {}) {
      // Neither where the caller is nor a place: nothing to look around (a search with no place finds anywhere).
      if (!request.here && !String(request.near ?? '').trim()) return {places: [], center: null, from: 'none'};
      if (has(map)) {
        const found = await map.search(request).catch(error => (has(brave) ? {places: [], from: 'unknown', failure: error} : Promise.reject(error)));
        if (found.from !== 'unknown' || !has(brave)) return found.from === 'unknown' ? {places: [], center: null, from: 'none'} : found;
      }
      if (!has(brave)) return {places: [], center: null, from: 'none'};
      return {...await brave.search(request), source: 'brave'};
    },
    /** A route, from the map tool. */
    route: map?.route ? request => map.route(request) : null,
  };
}
