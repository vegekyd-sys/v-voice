// Places in mainland China from Amap (高德, Web service API v5; docs/places.md). Chinese names, a rating, the
// average spend, today's hours, a phone and photos, which the Brave lookup rarely has there. Same answer as the
// Brave lookup (places.mjs createPlaceSearch): {places, center, from, anchor}; Amap's coordinates are GCJ-02
// (`datum: 'gcj02'`), so the caller's own position (WGS84, from the phone) is converted before it is used, and the
// map and the navigation links are drawn in GCJ-02 throughout.
import {createHash} from 'node:crypto';
import {Agent, request} from 'node:https';
import {distanceM, distinctPlaces, hoursToday} from './places.mjs';

// WGS84 to GCJ-02, the published approximation (Krasovsky ellipsoid offsets); within a few metres.
const A = 6378245, EE = 0.006693421622965943;
const outOfChina = ({lat, lng}) => lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
function shift(x, y) {
  const lat = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x)) + (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3
    + (20 * Math.sin(y * Math.PI) + 40 * Math.sin(y / 3 * Math.PI)) * 2 / 3 + (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y * Math.PI / 30)) * 2 / 3;
  const lng = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x)) + (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3
    + (20 * Math.sin(x * Math.PI) + 40 * Math.sin(x / 3 * Math.PI)) * 2 / 3 + (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) * 2 / 3;
  return {lat, lng};
}
/** A WGS84 position (the phone's) as Amap draws it. Outside China the two are the same. */
export function wgs84ToGcj02(point) {
  if (outOfChina(point)) return {lat: point.lat, lng: point.lng};
  const d = shift(point.lng - 105, point.lat - 35), rad = point.lat / 180 * Math.PI, magic = 1 - EE * Math.sin(rad) ** 2, root = Math.sqrt(magic);
  return {lat: point.lat + d.lat * 180 / (A * (1 - EE) / (magic * root) * Math.PI), lng: point.lng + d.lng * 180 / (A / root * Math.cos(rad) * Math.PI)};
}

// Amap is in mainland China and V is not: a connection takes 0.3-2 s to open (SYNs and handshakes lost on the way),
// longer than fetch's 250 ms per address, after which it gives up (12-06, "fetch failed" from V). So the requests go
// on one kept-alive connection, and each address is given 3 s to answer.
const keepAlive = new Agent({keepAlive: true, keepAliveMsecs: 15000, maxSockets: 4});
export function amapFetch(url, {signal} = {}) {
  return new Promise((resolve, reject) => {
    const sent = request(url, {agent: keepAlive, autoSelectFamilyAttemptTimeout: 3000, headers: {accept: 'application/json'}, signal}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8'))}));
      response.on('error', reject);
    });
    sent.on('error', reject);
    sent.end();
  });
}

const text = (value, limit) => typeof value === 'string' ? Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('') : '';
const lngLat = value => { const [lng, lat] = String(value ?? '').split(',').map(Number); return Number.isFinite(lat) && Number.isFinite(lng) ? {lat, lng} : null; };
// "10:00-14:30 17:00-21:30" as the slots places.mjs reads.
const slotsOf = value => [...String(value ?? '').matchAll(/(\d{1,2}:\d{2})\s*[-–~至]\s*(\d{1,2}:\d{2})/gu)].map(([, opens, closes]) => ({opens, closes: closes === '24:00' ? '00:00' : closes}));

/** One Amap POI as the writer and the page see it: facts only, each from Amap. */
export function placeFromAmap(poi, {now = Date.now()} = {}) {
  const at = lngLat(poi?.location), name = text(poi?.name, 60);
  if (!at || !name) return null;
  const business = poi.business ?? {}, rating = Number(business.rating), cost = Number(business.cost);
  const phone = text(String(business.tel ?? '').split(/[;；]/u)[0], 24).replace(/[^\d+()\- ]/gu, '');
  const picture = (Array.isArray(poi.photos) ? poi.photos : []).map(photo => String(photo?.url ?? '').replace(/^http:\/\//u, 'https://')).find(url => /^https:\/\//u.test(url) && url.length < 1200) ?? '';
  const hours = hoursToday({current_day: slotsOf(business.opentime_today)}, 'Asia/Shanghai', now);
  const kinds = [...String(poi.type ?? '').split(';').slice(-1), ...String(business.tag ?? '').split(/[,，]/u).slice(0, 3)].map(value => text(value, 30)).filter(Boolean);
  const metres = Number(poi.distance);
  return {key: createHash('sha256').update(String(poi.id ?? name + poi.location)).digest('hex').slice(0, 12), name, lat: at.lat, lng: at.lng, datum: 'gcj02',
    ...(Number.isFinite(rating) && rating > 0 ? {rating: {value: Math.round(rating * 10) / 10, of: 5, source: '高德'}} : {}),
    ...(Number.isFinite(cost) && cost > 0 ? {price: `人均 ¥${Math.round(cost)}`} : {}), ...(kinds.length ? {kinds: [...new Set(kinds)].slice(0, 4)} : {}),
    ...(text(poi.address, 120) ? {address: text(poi.address, 120)} : {}), ...(phone.replace(/\D/gu, '').length >= 5 ? {phone} : {}),
    ...(picture ? {picture} : {}), ...(hours ? {hours} : {}), ...(Number.isFinite(metres) && poi.distance !== '' ? {metres: Math.round(metres)} : {})};
}

/**
 * The Amap lookup. `search` answers as places.mjs's does, or {places: [], from: 'unknown'} when Amap does not
 * know the place the caller named (somewhere abroad), so the caller can ask the other lookup.
 */
export function createAmapSearch({key = '', fetchImpl = amapFetch, now = Date.now, timeoutMs = 6000, limit = 12} = {}) {
  const get = async (path, query, signal, again = true) => {
    const url = new URL(`https://restapi.amap.com${path}`);
    for (const [name, value] of Object.entries({...query, key})) url.searchParams.set(name, value);
    const timer = AbortSignal.timeout(timeoutMs), both = signal ? AbortSignal.any([signal, timer]) : timer;
    const response = await fetchImpl(url, {signal: both, headers: {accept: 'application/json'}});
    if (!response.ok) throw Object.assign(Error(`amap HTTP ${response.status}`), {status: response.status});
    const body = await response.json();
    // (Amap answers 200 with status "0" and an `info` code for a bad key, a used-up quota and the like.)
    if (String(body?.status) !== '1') {
      // Too many requests this second (a personal key allows a few a second; 12-06, lookups in quick succession
      // from the Shanghai machine): once more, a little later.
      if (again && /CUQPS|QPS_HAS_EXCEEDED/u.test(String(body?.info))) { await new Promise(resolve => setTimeout(resolve, 400)); return get(path, query, signal, false); }
      throw Error(`amap ${text(String(body?.info ?? 'error'), 40)}`);
    }
    return body;
  };
  // A named place: the first point of interest that answers to the name, anywhere in China.
  const anchors = new Map();
  // `region`: the city the call was last about, so "新天地" said in a call about Shanghai is Shanghai's (12-06: it was
  // Beijing's, 25 minutes from a Burger King).
  const locate = async (named, region, signal) => {
    const cached = `${region}\u0000${named}`;
    if (anchors.has(cached)) return anchors.get(cached);
    const body = await get('/v5/place/text', {keywords: named, page_size: '1', ...(region ? {region} : {})}, signal);
    const poi = body?.pois?.[0], at = lngLat(poi?.location);
    const anchor = at ? {key: poi.id ? createHash('sha256').update(String(poi.id)).digest('hex').slice(0, 12) : '', name: text(poi.name, 80) || named, city: text(poi.cityname, 20), ...at} : null;
    anchors.set(cached, anchor); while (anchors.size > 300) anchors.delete(anchors.keys().next().value);
    return anchor;
  };
  // Around a point: within 3 km in Amap's own order (how well each fits and is thought of), else the nearest
  // within 15 km. Amap measures each one's distance from the point.
  const around = async (center, words, signal) => {
    const ask = (radius, sortrule) => get('/v5/place/around', {location: `${center.lng.toFixed(6)},${center.lat.toFixed(6)}`, keywords: words, radius: String(radius), sortrule,
      page_size: '20', show_fields: 'business,photos'}, signal).then(body => ({city: text(body?.pois?.[0]?.cityname, 20), places: (body?.pois ?? []).map(poi => placeFromAmap(poi, {now: now()})).filter(Boolean)}));
    const near = await ask(3000, 'weight');
    return near.places.length >= 3 ? near : ask(15000, 'distance');
  };
  return {
    available: Boolean(key),
    async search({query, near = '', here = null, region = '', signal} = {}) {
      const words = text(query, 40);
      if (!words) throw Error('没有搜索词');
      const named = here ? '' : text(near, 60);
      if (!here && !named) return {places: [], center: null, from: 'unknown'};
      const anchor = named ? await locate(named, text(region, 20), signal) : null;
      if (named && !anchor) return {places: [], center: null, from: 'unknown'};
      const center = here ? wgs84ToGcj02(here) : {lat: anchor.lat, lng: anchor.lng};
      const nearby = await around(center, words, signal);
      const found = distinctPlaces(nearby.places).filter(place => !anchor?.key || place.key !== anchor.key)
        .map(place => ({...place, metres: place.metres ?? distanceM(center, place)}));
      const city = anchor?.city || nearby.city;
      return {places: found.slice(0, limit), center, datum: 'gcj02', from: here ? 'here' : 'named', ...(anchor ? {anchor: anchor.name} : {}), ...(city ? {city} : {}), source: 'amap'};
    },
  };
}

/**
 * The lookup a call uses: Amap where the caller is (or the place they named is) in China, Brave elsewhere or when
 * Amap does not know the place. Either may be missing.
 */
export function createPlaceLookup({amap = null, brave = null, inChina = () => false} = {}) {
  const has = lookup => Boolean(lookup?.available);
  return {
    available: has(amap) || has(brave),
    async search(request = {}) {
      // Neither where the caller is nor a place: nothing to look around (a search with no place finds anywhere).
      if (!request.here && !String(request.near ?? '').trim()) return {places: [], center: null, from: 'none'};
      const amapFirst = has(amap) && (request.here ? inChina(request.here) : true);
      if (amapFirst) {
        const found = await amap.search(request).catch(error => (has(brave) ? {places: [], from: 'unknown', failure: error} : Promise.reject(error)));
        if (found.from !== 'unknown' || !has(brave)) return found.from === 'unknown' ? {places: [], center: null, from: 'none'} : found;
      }
      if (!has(brave)) return {places: [], center: null, from: 'none'};
      return {...await brave.search(request), source: 'brave'};
    },
  };
}
