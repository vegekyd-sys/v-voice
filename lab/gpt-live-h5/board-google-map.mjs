import {readFile, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {googleViewport} from './google-viewport.mjs';

// This is not a public map proxy. The client can choose only an existing map
// of this call, or zoom in on one of its numbered places. No client location,
// URL, dimensions, key or arbitrary zoom is accepted here.
export function boardMapRequest(query, pages) {
  const match = /^(gmap:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?::([1-8]))?$/u.exec(query);
  if (!match) return null;
  const block = pages.flatMap(page => page?.blocks ?? []).find(b => b.t === 'map' && b.datum === 'wgs84' && b.mapRef === match[1]);
  const focus = Number(match[2] ?? 0) - 1;
  if (!block?.spots?.length || focus >= block.spots.length || (focus >= 0 && block.route)) return null;
  return {block, focus};
}

export async function boardGoogleMap({block, focus}, {
  keyFile = process.env.VOICE_GOOGLE_MAPS_KEY_FILE || join(homedir(), '.openclaw', 'secrets', 'google-maps-server-key'),
  fetchImpl = globalThis.fetch,
} = {}) {
  try {
    const info = await stat(keyFile);
    if (!info.isFile() || info.mode & 0o077 || info.size > 512) return null;
    const key = (await readFile(keyFile, 'utf8')).trim();
    if (!key) return null;
    const {width, height, zoom, center} = googleViewport(block, focus);
    const params = new URLSearchParams({size: `${width}x${height}`, scale: '2', language: 'zh-CN', zoom, center, key});
    const result = await fetchImpl(`https://maps.googleapis.com/maps/api/staticmap?${params}`, {
      redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    const type = result.headers.get('content-type')?.split(';')[0];
    if (!result.ok || !['image/png', 'image/jpeg'].includes(type)) return null;
    const bytes = Buffer.from(await result.arrayBuffer());
    return bytes.length && bytes.length <= 1400 * 1024 ? {bytes, type} : null;
  } catch { return null; } // Never log an exception with the Google URL.
}
