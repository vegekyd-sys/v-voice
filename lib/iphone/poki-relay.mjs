// V as the relay for the owner's own Poki app.
//
// Poki (JosssphZhou/poki) runs its screen engine on the iPhone and dials out to a relay over a
// WebSocket (docs/ios-core.md §1, "Relay frames, v1"). The usual relay is a Cloudflare Worker in
// front of an MCP client; here the Voice service is both: the phone dials V, and V's own tools are
// the MCP client. No Mac, no SSH tunnel, one hop from V to the phone.
//
// Trust: a phone is accepted only when its Ed25519 key matches a configured label (base32 of the
// key) and its signed hello lists the configured connector secret's hash, i.e. the owner created
// that connector in Poki for V. The secret itself never leaves the private config. Nothing the
// phone sends (screens, elements) is logged here.
import {createHash, createPublicKey, randomBytes, verify} from 'node:crypto';
import {WebSocketServer} from 'ws';

const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const PROTOCOL_VERSION = '2025-06-18';

/** RFC 4648 base32, lowercase, no padding: Poki's phone label. */
export function base32(bytes) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let out = '', buffer = 0, bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte; bits += 8;
    while (bits >= 5) { out += alphabet[(buffer >> (bits - 5)) & 31]; bits -= 5; }
    buffer &= (1 << bits) - 1;
  }
  return bits > 0 ? out + alphabet[(buffer << (5 - bits)) & 31] : out;
}

export const secretHash = secret => createHash('sha256').update(String(secret), 'utf8').digest('hex');

/** Parses a Poki connector URL (https://host/v1/<label>/<secret>/mcp) into what V keeps. */
export function parseConnectorURL(text) {
  let url;
  try { url = new URL(String(text).trim()); } catch { return null; }
  const match = /^\/v1\/([a-z2-7]{52})\/([A-Za-z0-9_-]{32,128})\/mcp\/?$/u.exec(url.pathname);
  return match ? {label: match[1], secretHash: secretHash(match[2]), origin: url.origin} : null;
}

export function verifyHello({label, nonce, frame}) {
  if (frame?.t !== 'hello' || frame.v !== 1 || typeof frame.key !== 'string' || typeof frame.sig !== 'string') return false;
  const raw = Buffer.from(frame.key, 'base64');
  if (raw.length !== 32 || base32(raw) !== label) return false;
  const message = Buffer.concat([Buffer.from(`poki-relay-v1:${label}:`, 'utf8'), nonce]);
  try {
    const key = createPublicKey({key: Buffer.concat([SPKI_ED25519, raw]), format: 'der', type: 'spki'});
    return verify(null, message, key, Buffer.from(frame.sig, 'base64'));
  } catch { return false; }
}

class RelayError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/**
 * phones: [{label, secretHash}] from the private config, or a function returning them (read again
 * when an unknown label dials, so a phone added to the file is accepted without a restart). Returns
 * the upgrade handler for `/v1/<label>/connect` and an MCP client per label.
 */
// 4 MiB, as Poki's own Worker relay: a screenshot at screen points is far below it.
export function createPokiRelay({phones = [], requestTimeoutMs = 60_000, maxBody = 4 * 1024 * 1024,
  silenceMs = 90_000, maxWaiting = 3, clientName = 'V', clientVersion = '1', now = Date.now, onState = () => {}} = {}) {
  const valid = list => new Map((list ?? []).filter(p => /^[a-z2-7]{52}$/u.test(p?.label ?? '') && /^[0-9a-f]{64}$/u.test(p?.secretHash ?? ''))
    .map(p => [p.label, p.secretHash]));
  let allowed = valid(typeof phones === 'function' ? phones() : phones);
  // Read on every dial, connection check and tool call, and every 15 s while a phone is connected
  // (the phones function throttles the file reads): a phone taken out of the file, or whose hash
  // changed, is refused and dropped.
  const refresh = () => {
    if (typeof phones !== 'function') return;
    allowed = valid(phones());
    for (const link of links.values()) if (allowed.get(link.label) !== link.secretHash) retire(link, 'removed from config');
  };
  const wss = new WebSocketServer({noServer: true, maxPayload: maxBody + 64 * 1024});
  const links = new Map(); // label -> live link
  // Sockets that have not said hello yet: few at once, so a stranger who learns a label cannot
  // pile up connections (the Worker relay keeps the same bound).
  const waiting = new Set();
  let sequence = 0;

  function retire(link, reason) {
    if (link.closed) return;
    link.closed = true;
    clearInterval(link.watch);
    for (const [, waiter] of link.pending) waiter.reject(new RelayError('phone_disconnected', `the phone went away (${reason}); the request may have run`));
    link.pending.clear();
    if (links.get(link.label) === link) { links.delete(link.label); onState({label: link.label, connected: false, reason}); }
    try { link.ws.close(); } catch {}
  }

  function accept(ws, label) {
    const nonce = randomBytes(32);
    const link = {label, ws, ready: false, closed: false, pending: new Map(), session: null, access: new Set(), heardAt: now(), secretHash: allowed.get(label)};
    if (waiting.size >= maxWaiting) { ws.close(4429, 'busy'); return; }
    waiting.add(ws);
    ws.send(JSON.stringify({t: 'challenge', nonce: nonce.toString('base64')}));
    const hello = setTimeout(() => { if (!link.ready) ws.close(4408, 'no hello'); }, 10_000);
    ws.on('message', (data, binary) => {
      link.heardAt = now();
      if (binary) return;
      const text = data.toString('utf8');
      if (text === 'ping') { if (link.ready) ws.send('pong'); return; }
      let frame;
      try { frame = JSON.parse(text); } catch { return; }
      if (!link.ready) {
        clearTimeout(hello);
        waiting.delete(ws);
        if (!verifyHello({label, nonce, frame}) || !Array.isArray(frame.access)) { ws.close(4401, 'unauthorized'); return; }
        link.access = new Set(frame.access.slice(0, 8).filter(x => typeof x === 'string'));
        if (!link.access.has(link.secretHash)) { ws.close(4401, 'unauthorized'); return; }
        link.ready = true;
        link.app = typeof frame.app === 'string' ? frame.app.slice(0, 40) : '';
        const older = links.get(label);
        if (older) { try { older.ws.close(4000, 'replaced'); } catch {} retire(older, 'replaced'); }
        links.set(label, link);
        ws.send(JSON.stringify({t: 'ready', max_body: maxBody, req_timeout_ms: requestTimeoutMs}));
        // Also notices a phone taken out of the config while it stays connected.
        link.watch = setInterval(() => { refresh(); if (now() - link.heardAt > silenceMs) retire(link, 'silent'); }, Math.min(silenceMs, 15_000));
        onState({label, connected: true, app: link.app});
        return;
      }
      if (frame.t === 'access' && Array.isArray(frame.access)) {
        link.access = new Set(frame.access.slice(0, 8).filter(x => typeof x === 'string'));
        ws.send(JSON.stringify({t: 'ready', max_body: maxBody, req_timeout_ms: requestTimeoutMs}));
        if (!link.access.has(link.secretHash)) retire(link, 'connector revoked');
        return;
      }
      if (frame.t === 'res' && typeof frame.id === 'string') {
        const waiter = link.pending.get(frame.id);
        if (waiter) { link.pending.delete(frame.id); waiter.resolve(frame); }
      }
    });
    ws.on('close', () => { clearTimeout(hello); waiting.delete(ws); retire(link, 'closed'); });
    ws.on('error', () => retire(link, 'error'));
  }

  /** One HTTP-shaped request to the phone, answered once. */
  function send(label, {method = 'POST', headers = {}, body = ''}, {signal, timeoutMs = requestTimeoutMs} = {}) {
    const link = links.get(label);
    if (!link?.ready || link.closed) return Promise.reject(new RelayError('phone_offline', 'Poki on the phone is not connected to V'));
    if (Buffer.byteLength(body, 'utf8') > maxBody) return Promise.reject(new RelayError('too_large', 'request too large'));
    const id = `v${++sequence}`;
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); link.pending.delete(id); fn(value); };
      const cancel = () => { try { link.ws.send(JSON.stringify({t: 'cancel', id})); } catch {} };
      const abort = () => { cancel(); finish(reject, new RelayError('cancelled', 'cancelled; the request may have run')); };
      const timer = setTimeout(() => { cancel(); finish(reject, new RelayError('timeout', 'the phone did not answer in time; the request may have run')); }, timeoutMs);
      if (signal?.aborted) { finish(reject, new RelayError('cancelled', 'cancelled')); return; }
      signal?.addEventListener('abort', abort, {once: true});
      link.pending.set(id, {resolve: frame => finish(resolve, frame), reject: error => finish(reject, error)});
      try {
        link.ws.send(JSON.stringify({t: 'req', id, method, headers, body, s: link.secretHash}));
      } catch { finish(reject, new RelayError('phone_disconnected', 'the phone went away')); }
    });
  }

  async function rpc(label, message, options) {
    const link = links.get(label);
    const headers = {'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL_VERSION};
    if (link?.session && message.method !== 'initialize') headers['mcp-session-id'] = link.session;
    const res = await send(label, {headers, body: JSON.stringify(message)}, options);
    if (res.status === 202) return {reply: null, res};
    if (res.status !== 200) throw new RelayError('http_' + res.status, `Poki answered HTTP ${res.status}`);
    let reply;
    try { reply = JSON.parse(res.body); } catch { throw new RelayError('bad_reply', 'Poki answered something that is not JSON'); }
    return {reply, res};
  }

  async function ensureSession(label, options) {
    const link = links.get(label);
    if (!link?.ready) throw new RelayError('phone_offline', 'Poki on the phone is not connected to V');
    if (link.session) return link;
    link.opening ??= (async () => {
      const {reply, res} = await rpc(label, {jsonrpc: '2.0', id: `init-${++sequence}`, method: 'initialize',
        params: {protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: {name: clientName, version: clientVersion}}}, options);
      const session = res.headers?.['mcp-session-id'];
      if (reply?.error || typeof session !== 'string') throw new RelayError('init_failed', 'Poki did not open an MCP session');
      link.session = session;
      await rpc(label, {jsonrpc: '2.0', method: 'notifications/initialized'}, options).catch(() => {});
    })().finally(() => { link.opening = null; });
    await link.opening;
    return link;
  }

  return {
    // With no phone in the config the relay is closed: its paths are not taken at all, the same
    // as a service without it. Adding the owner's phone to the file opens it (read again here).
    handles(pathname) {
      if (!/^\/v1\/[a-z2-7]{52}\/connect$/u.test(pathname)) return false;
      refresh();
      return allowed.size > 0;
    },
    handleUpgrade(req, socket, head) {
      const label = /^\/v1\/([a-z2-7]{52})\/connect$/u.exec(new URL(req.url, 'http://relay.invalid').pathname)?.[1];
      refresh();
      // Unknown labels look the same as a refused hello: nothing tells a stranger which labels exist.
      if (!label || !allowed.has(label)) { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
      wss.handleUpgrade(req, socket, head, ws => accept(ws, label));
    },
    connected(label) { refresh(); return Boolean(links.get(label)?.ready); },
    labels() { refresh(); return [...allowed.keys()]; },
    /** MCP tools/call on the phone. Resolves to {content, isError, ms}. */
    async callTool(label, name, args = {}, options = {}) {
      const started = now();
      refresh();
      await ensureSession(label, options);
      const message = {jsonrpc: '2.0', id: `call-${++sequence}`, method: 'tools/call', params: {name, arguments: args}};
      let {reply} = await rpc(label, message, options);
      if (reply?.error?.code === -32001 || reply?.error?.message?.includes('session')) {
        const link = links.get(label); if (link) link.session = null;
        await ensureSession(label, options);
        ({reply} = await rpc(label, message, options));
      }
      if (reply?.error) throw new RelayError('rpc_error', String(reply.error.message ?? 'Poki error').slice(0, 200));
      return {...reply.result, ms: now() - started};
    },
    close() {
      for (const link of links.values()) retire(link, 'shutdown');
      wss.close();
    },
  };
}
