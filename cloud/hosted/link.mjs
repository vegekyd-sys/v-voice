// Only a signed installation request can use the original site's origin,
// cookie paths and owner sign-in. Never forward general V Clone cookies.
import {createHmac, timingSafeEqual} from 'node:crypto';
export const allowedPath = /^(?:admin\/|portal\.(?:js|css)|wave\.webp|brand\.png|(?:api|control)\/[a-z-]+)?$/;
export const sessionCookies = (raw) =>
  String(raw ?? '')
    .split(/;\s*/)
    .filter((v) => /^__Secure-vv_(?:customer|staff)(?:_pending)?=[\w-]{43}$/.test(v))
    .join('; ');
export const sign = (key, values) => createHmac('sha256', key).update(JSON.stringify(values)).digest('hex');
export const matches = (a, b) =>
  typeof a === 'string' &&
  /^[a-f0-9]{64}$/.test(a) &&
  timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
export function signature(key, time, method, path, ip, headers, body) {
  return sign(key, [
    'portal-v1',
    time,
    method,
    path,
    ip,
    sessionCookies(headers.cookie),
    headers['x-voice-view'] || '',
    body.toString('base64'),
  ]);
}
export async function payload(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > 16384) throw Error('Oversized request');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
