// Amap looked up from a machine in mainland China (docs/places.md, "从上海机器查高德"). V is in Singapore, and the
// way into China loses a fifth of its packets in the evening (12-06 23:37: 16-34% of pings, a quarter of a
// tunnel's bytes sent twice); each lost packet costs a 0.3 s wait, so a lookup of two or three Amap requests took
// 3-5 s from V. From the Shanghai machine Amap answers in 25 ms. So the whole lookup (the named place, then the
// places around it) runs there, and V asks for it once: one small request, one small compressed answer. V asks
// over two kept-open SSH tunnels at once and takes the first answer; the machine looks up each request once.
//
// The machine keeps no key and writes nothing down: V sends the key with each request (inside the tunnel), and
// neither the request (it may hold the caller's position) nor the answer is logged.
import {createHash, randomUUID} from 'node:crypto';
import {Agent, createServer, request} from 'node:http';
import {gunzipSync, gzipSync} from 'node:zlib';
import {createAmapSearch} from './amap.mjs';

const MAX_BODY = 4096;
const fields = request => ({query: String(request.query ?? ''), near: String(request.near ?? ''), region: String(request.region ?? ''),
  here: Number.isFinite(request.here?.lat) && Number.isFinite(request.here?.lng) ? {lat: request.here.lat, lng: request.here.lng} : null});

/** The Shanghai machine's end: POST /search {query, near, here, region} with the key in `x-amap-key`. */
export function createAmapRelayServer({lookup = key => createAmapSearch({key}), now = Date.now} = {}) {
  const searches = new Map(), running = new Map();
  const searchFor = key => {
    const id = createHash('sha256').update(key).digest('hex');
    if (!searches.has(id)) { searches.set(id, lookup(key)); while (searches.size > 4) searches.delete(searches.keys().next().value); }
    return searches.get(id);
  };
  const answer = (response, status, value) => {
    const body = gzipSync(Buffer.from(JSON.stringify(value)));
    response.writeHead(status, {'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': body.length, 'cache-control': 'no-store'});
    response.end(body);
  };
  return createServer((incoming, response) => {
    if (incoming.method === 'GET' && incoming.url === '/health') return answer(response, 200, {ok: true});
    if (incoming.method !== 'POST' || incoming.url !== '/search') return answer(response, 404, {ok: false, error: 'not found'});
    const key = String(incoming.headers['x-amap-key'] ?? '');
    if (!/^[\w-]{8,64}$/u.test(key)) return answer(response, 401, {ok: false, error: 'no key'});
    const chunks = [];
    let size = 0;
    incoming.on('data', chunk => { size += chunk.length; if (size > MAX_BODY) incoming.destroy(); else chunks.push(chunk); });
    incoming.on('end', async () => {
      let asked;
      try { asked = fields(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { return answer(response, 400, {ok: false, error: 'bad request'}); }
      // The same request on both tunnels is looked up once.
      const id = `${createHash('sha256').update(key).digest('hex').slice(0, 8)}:${String(incoming.headers['x-request-id'] ?? randomUUID()).slice(0, 64)}`;
      if (!running.has(id)) {
        running.set(id, searchFor(key).search({...asked, signal: AbortSignal.timeout(8000)}));
        setTimeout(() => running.delete(id), 20000).unref();
      }
      const started = now();
      try { answer(response, 200, {ok: true, found: await running.get(id), ms: now() - started}); }
      catch (error) { answer(response, 502, {ok: false, error: String(error?.message ?? error).slice(0, 120)}); }
    });
  });
}

const tunnelAgent = new Agent({keepAlive: true, keepAliveMsecs: 10000, maxSockets: 4});
function post(base, body, headers, signal) {
  return new Promise((resolve, reject) => {
    const sent = request(new URL('/search', base), {method: 'POST', agent: tunnelAgent, signal, headers: {'content-type': 'application/json', 'content-length': body.length, ...headers}}, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        try {
          const raw = Buffer.concat(chunks), value = JSON.parse((response.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
          value?.ok ? resolve(value.found) : reject(Error(`amap relay ${value?.error ?? response.statusCode}`));
        } catch (error) { reject(error); }
      });
      response.on('error', reject);
    });
    sent.on('error', reject);
    sent.end(body);
  });
}

/**
 * V's end: the same `search` as createAmapSearch, asked of the relay at each of `urls` at once (the first answer
 * wins); when none answers in `timeoutMs`, `fallback` (Amap asked from V) is asked instead.
 */
export function createAmapRelaySearch({urls = [], key = '', fallback = null, timeoutMs = 4000, postImpl = post} = {}) {
  const bases = urls.map(url => String(url).trim()).filter(Boolean);
  return {
    available: Boolean(key && (bases.length || fallback?.available)),
    async search({signal, ...asked} = {}) {
      if (!bases.length) return fallback.search({...asked, signal});
      // (The slower answer is let finish rather than cut off: cutting it would close that tunnel's kept-open connection.)
      const body = Buffer.from(JSON.stringify(fields(asked))), id = randomUUID();
      const limit = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
      try {
        return await Promise.any(bases.map(base => postImpl(base, body, {'x-amap-key': key, 'x-request-id': id}, limit)));
      } catch (error) {
        if (signal?.aborted || !fallback?.available) throw error.errors?.[0] ?? error;
        return fallback.search({...asked, signal});
      }
    },
  };
}
