// The backend V outside a call: the OpenClaw iPhone plugin (v-openclaw-platform apps/v-iphone) reaches
// the owner's Poki through this service's relay, so the phone keeps one relay and one connector.
//
// A call's device lease cannot serve it: a lease is minted per live call (deviceChannels) and dies
// with the call, while the plugin answers Feishu turns with no call at all. This entry offers the
// same three operations as the lease's iphone.* branch (tools.mjs iphoneOperation, worker.mjs run),
// plus iphone.status, to a local caller that holds the backend token:
//
//   POST /internal/iphone-request   Authorization: Bearer <token>
//   {"operation":"iphone.look"|"iphone.do"|"iphone.ask"|"iphone.status","args":{...}}
//   -> {version:1, operation, status:"ok"|"failed"|"unknown"|"offline"|"unavailable"|"busy"|"cancelled", result}
//
// Only from this host: loopback peer, loopback Host, no proxy headers (the public tunnel adds
// cf-connecting-ip / x-forwarded-for), no browser Origin. The token file is private (600) and read
// again when it changes, so it can be rotated without a restart; with no file the entry is closed.
// Who may use the phone (the owner only) is decided by the plugin from the channel's sender; this
// entry only checks that the caller is the local backend. Nothing asked or answered is logged here.
import {readFileSync, statSync} from 'node:fs';
import {timingSafeEqual} from 'node:crypto';
import {iphoneOperation} from './tools.mjs';

export const IPHONE_BACKEND_PATH = '/internal/iphone-request';
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'x-real-ip', 'forwarded'];

/** The backend token, read again when the file changes; '' when missing, not private or too short. */
export function backendTokenFile(file, {now = Date.now, log = console} = {}) {
  let checkedAt = -Infinity, stamp = null, token = '';
  return () => {
    if (!file) return '';
    if (now() - checkedAt < 1000) return token;
    checkedAt = now();
    let next = null, mode = 0;
    try { const stat = statSync(file); next = `${stat.mtimeMs}:${stat.size}:${stat.mode}`; mode = stat.mode; } catch {}
    if (next === stamp) return token;
    stamp = next;
    try { token = next && !(mode & 0o077) ? readFileSync(file, 'utf8').trim() : ''; } catch { token = ''; }
    if (token.length < 32) token = '';
    // Like the connector file: a file that is there but not private or too short keeps the entry closed, said once.
    if (next && !token) log.warn?.(JSON.stringify({type: 'iphone.backend', error: mode & 0o077 ? 'token file must be private (chmod 600)' : 'token must be at least 32 characters'}));
    return token;
  };
}

const sameSecret = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * operator: createPokiWorker() (from-env.mjs); token: backendTokenFile(...). Returns
 * {handles(pathname), handle(req, res)}; handle answers every request itself.
 */
export function createIphoneBackendEntry({operator, token, maxBody = 32_000} = {}) {
  const reply = (res, status, body) => {
    res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
    res.end(JSON.stringify(body));
  };
  return {
    handles: pathname => pathname === IPHONE_BACKEND_PATH,
    async handle(req, res) {
      const expected = token();
      if (!expected || !operator) return reply(res, 404, {error: 'Not found'});
      const hostname = (() => { try { return new URL(`http://${req.headers.host ?? ''}`).hostname.replace(/^\[|\]$/gu, ''); } catch { return ''; } })();
      if (req.method !== 'POST' || req.headers.origin || PROXY_HEADERS.some(h => req.headers[h] !== undefined)
        || !LOOPBACK.has(req.socket.remoteAddress) || !['127.0.0.1', 'localhost', '::1'].includes(hostname)) {
        return reply(res, 403, {error: 'Local backend only'});
      }
      const auth = /^Bearer (\S+)$/u.exec(req.headers.authorization ?? '')?.[1] ?? '';
      if (!sameSecret(auth, expected)) return reply(res, 401, {error: 'Unauthorized'});
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > maxBody) return reply(res, 413, {error: 'Too large'}); }
      let body;
      try { body = JSON.parse(raw); } catch { return reply(res, 400, {error: 'Invalid JSON'}); }
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['operation', 'args'].includes(k))) {
        return reply(res, 400, {error: 'Invalid request'});
      }
      const {operation, args = {}} = body;
      if (operation === 'iphone.status') {
        return reply(res, 200, {version: 1, operation, status: 'ok', result: {configured: operator.configured(), connected: operator.connected()}});
      }
      let parsed;
      try { parsed = iphoneOperation(operation, args); } catch (error) { return reply(res, 400, {error: String(error?.message ?? error)}); }
      // The caller hung up (its own timeout or the turn was stopped): stop following the phone.
      const controller = new AbortController();
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });
      const outcome = await operator.run(...parsed, {signal: controller.signal, holder: 'backend'});
      const status = ['observed', 'done'].includes(outcome.status) ? 'ok'
        : ['unknown', 'offline', 'unavailable', 'cancelled', 'busy'].includes(outcome.status) ? outcome.status : 'failed';
      return reply(res, 200, {version: 1, operation, status, result: outcome});
    },
  };
}
