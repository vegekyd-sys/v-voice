// Only for older saved cards lacking a provider. Live v_map
// results choose the provider on the server and carry a datum and place ID.
export const inChina = ({lat, lng}) => lat >= 18 && lat <= 54 && lng >= 73 && lng <= 135 && !(lat < 25.5 && lng > 119.3 && lng < 122.2 && lat > 21.8);

export const googlePlaceId = value => typeof value === 'string' && /^[\w-]{8,255}$/u.test(value) ? value : '';
const placeName = p => [p.h || p.name, p.address].filter(Boolean).join(', ') || `${p.lat},${p.lng}`;

export function googleDetailLink(place) {
  const id = googlePlaceId(place?.googlePlaceId);
  return id ? 'https://www.google.com/maps/search/?' + new URLSearchParams({api: '1', query: placeName(place), query_place_id: id}) : '';
}

// Rebuild the public link from typed fields. Never forward URLs or device
// coordinates as an origin. Google Maps starts at the phone's own location.
export function googleRouteLink(to, mode, from) {
  const id = googlePlaceId(to?.googlePlaceId);
  if (!id) return '';
  const query = new URLSearchParams({api: '1', destination: placeName(to), destination_place_id: id});
  if (googlePlaceId(from?.googlePlaceId)) {
    query.set('origin', placeName(from));
    query.set('origin_place_id', from.googlePlaceId);
  }
  if (['walking', 'transit', 'driving', 'bicycling'].includes(mode)) query.set('travelmode', mode);
  return 'https://www.google.com/maps/dir/?' + query;
}

/** Phone and browser use the same provider, including in the iOS H5 shell. */
export function routeLink(place, {metres = place.metres, datum = ''} = {}) {
  const near = Number.isFinite(metres) && metres <= 1500, name = encodeURIComponent(place.h ?? place.name ?? '');
  const {lat, lng} = place;
  if (googlePlaceId(place.googlePlaceId)) return googleRouteLink(place, near ? 'walking' : '');
  if (datum === 'gcj02' || (!datum && (place.mapProvider ? place.mapProvider === 'amap' : inChina(place)))) return `https://uri.amap.com/navigation?to=${lng},${lat},${name}&mode=${near ? 'walk' : 'bus'}&coordinate=${datum === 'gcj02' ? 'gaode' : 'wgs84'}&callnative=1`;
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=${near ? 'walking' : 'transit'}`;
}

/** A tel: link for the place's number (the App opens it too since build 61). */
export function callLink(place) {
  const digits = String(place.phone ?? '').split(/[;,，、/]/u)[0].replace(/[^\d+]/gu, '');
  return digits.replace(/\D/gu, '').length >= 5 ? `tel:${digits}` : '';
}

/** "450 m" or "1.2 km", and about how many minutes on foot when that is a sensible way to go. */
export function distanceLabel(metres, {googlePlaceId} = {}) {
  if (!Number.isFinite(metres)) return '';
  const far = metres >= 1000 ? `${(metres / 1000).toFixed(metres >= 10000 ? 0 : 1)} km` : `${Math.max(10, Math.round(metres / 10) * 10)} m`;
  if (googlePlaceId) return `直线距离 ${far}`;
  const walk = Math.max(1, Math.round(metres * 1.3 / 75));
  return walk <= 30 ? `${far} · 走 ${walk} 分钟` : far;
}

/**
 * Where the map's marks go: the places (and where distances are measured from) laid flat on a sheet `width` by
 * `height`, north up, with room `pad` round the edge; and a scale bar of a round length. Equirectangular, which
 * over a few kilometres is as good as any projection.
 */
export function sketchMap(points, {width = 100, height = 56, pad = 9} = {}) {
  const valid = points.filter(point => Number.isFinite(point?.lat) && Number.isFinite(point?.lng));
  if (!valid.length) return {spots: [], scale: null};
  const lat0 = valid.reduce((sum, point) => sum + point.lat, 0) / valid.length, k = Math.cos(lat0 * Math.PI / 180);
  const flat = valid.map(point => ({x: point.lng * k, y: -point.lat}));
  const xs = flat.map(point => point.x), ys = flat.map(point => point.y);
  // (At least about 300 m across, so one place alone, or two next door, are not blown up to fill the sheet.)
  const least = 300 / 111320;
  const spanX = Math.max(Math.max(...xs) - Math.min(...xs), least), spanY = Math.max(Math.max(...ys) - Math.min(...ys), least);
  const unit = Math.min((width - 2 * pad) / spanX, (height - 2 * pad) / spanY);
  const midX = (Math.max(...xs) + Math.min(...xs)) / 2, midY = (Math.max(...ys) + Math.min(...ys)) / 2;
  const spots = flat.map(point => ({x: Math.round((width / 2 + (point.x - midX) * unit) * 10) / 10, y: Math.round((height / 2 + (point.y - midY) * unit) * 10) / 10}));
  // A round length that takes up to about a quarter of the sheet's width.
  const metresPerUnit = 111320 / unit, most = metresPerUnit * width / 4;
  const round = [50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000, 50000].filter(value => value <= most).at(-1) ?? 50;
  return {spots, scale: {metres: round, length: Math.round(round / metresPerUnit * 10) / 10, label: round >= 1000 ? `${round / 1000} km` : `${round} m`}};
}
