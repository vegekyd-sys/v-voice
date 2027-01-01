// A private, server-to-server dialer. No IAM tokens, affinity cookies, or
// continuation tickets pass to the installed connector. The edge owns the one
// logical call and measures delivery before/after renewals exactly once.
import {readFileSync} from 'node:fs';
import {EventEmitter} from 'node:events';
import {WebSocket} from 'ws';
import {limit, write} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {isCall} from './catalog.mjs';
import {federation, issuerConfig} from './run-identity.mjs';

const validId = (id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const bytes = (data) => Buffer.byteLength(data);
const kind = (frame) => typeof frame?.op === 'string' && frame.op.startsWith('run.');
const nextMs = 45 * 60 * 1000;

export class RunCall extends EventEmitter {
  constructor({connect, model, observe = () => {}, renewMs = nextMs, retryMs = 12000}) {
    super();
    this.model = model;
    this.connect = connect;
    this.observe = observe;
    this.renewMs = renewMs;
    this.retryMs = retryMs;
    this.readyState = 0;
    this.reset();
    this.current = this.open({firstAttempt: true});
  }
  reset() {
    this.holding = false;
    this.queue = [];
    this.output = [];
    this.size = 0;
  }
  get bufferedAmount() {
    return this.size + this.current.ws.bufferedAmount;
  }
  send(data) {
    // Only this dialer may ask the worker to seal or return conversation state.
    if (!Buffer.isBuffer(data)) {
      const frame = JSON.parse(data);
      if (kind(frame) || Object.hasOwn(frame, 'continuation')) return this.terminate();
      if (frame.op === 'open') this.initial = frame;
      if (frame.op === 'state') this.state = frame;
    } else if (this.model === 'ultra') {
      for (let i = 0; i < data.length - 1; i += 2) {
        if (Math.abs(data.readInt16LE(i)) > 400) {
          this.noise = Date.now();
          break;
        }
      }
    }
    if (this.holding) return this.buffer(this.queue, data, bytes(data));
    this.current.ws.send(data);
  }
  buffer(list, data, length) {
    if ((this.size += length) > limit || list.length >= 4096) return this.terminate();
    list.push(data);
  }
  schedule(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.renew(), ms);
    this.timer.unref();
  }
  renew() {
    if (this.readyState !== 1 || this.next || !this.initial || !this.ready) return;
    try {
      this.next = this.open({renew: this.current.id, cookie: this.current.cookie});
      this.timeout = setTimeout(() => this.retry(), 11000);
    } catch {
      this.retry();
    }
  }
  retry() {
    if (this.readyState !== 1) return;
    // Once the fence is sent we cannot replay unacknowledged PCM to either
    // worker. Only an explicit retry from the original worker can unlock it.
    if (this.sealing) return this.terminate();
    const candidate = this.next;
    this.next = null;
    clearTimeout(this.timeout);
    candidate?.ws.close();
    const {queue} = this;
    this.reset();
    for (const item of queue) if (!this.flush(item)) return;
    this.observe({event: 'retry'});
    this.schedule(this.retryMs);
  }
  flush(item) {
    const {ws} = this.current;
    if (ws.readyState !== 1 || ws.bufferedAmount > limit) {
      this.terminate();
      return false;
    }
    ws.send(item);
    return true;
  }
  end(code, force) {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    clearTimeout(this.timer);
    clearTimeout(this.timeout);
    for (const c of [this.current, this.next]) {
      if (!c || c.ws.readyState >= 2) continue;
      if (force) c.ws.terminate();
      else c.ws.close();
    }
    this.reset();
    this.state = this.initial = null;
    this.emit('close', code);
  }
  close() {
    this.end(1000, false);
  }
  terminate() {
    this.end(1006, true);
  }
  open({renew, cookie, firstAttempt = false} = {}) {
    const ws = this.connect(renew, cookie);
    const link = {ws};
    // Cloud Run can reject the first upgrade just after a cold catalog GET.
    // Only retry a fast HTTP failure before a link (and before any call data).
    // A lost 101, auth rejection, renewal or second failure is never replayed.
    if (firstAttempt) {
      const began = performance.now();
      ws.once('unexpected-response', (_request, response) => {
        if ([500, 502, 503, 504].includes(response.statusCode) && performance.now() - began < 2000)
          link.retryStatus = response.statusCode;
        ws.terminate();
      });
    }
    ws.on('upgrade', (res) => {
      // Google sends GAESA on the WebSocket upgrade. Keep only that
      // affinity hint for this call, never the complete Set-Cookie header.
      const item = res.headers['set-cookie']
        ?.map((v) => v.split(';')[0])
        .find((s) => /^(?:GAESA|GOOGAPPUID)=[a-zA-Z0-9+/_=.-]{1,4096}$/.test(s));
      link.cookie = item ?? cookie;
    });
    ws.on('ping', () => {
      if (this.current === link) this.emit('ping');
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', (code) => {
      if (this.readyState >= 2) return;
      if (this.current === link && link.retryStatus && this.readyState === 0 && !link.id && !this.initial) {
        this.observe({event: 'handshake-retry', status: link.retryStatus});
        try {
          this.current = this.open();
        } catch {
          this.end(code, true);
        }
        return;
      }
      if (this.current === link && !link.sealed) this.end(code, true);
      else if (this.next === link) this.retry();
    });
    ws.on('message', (data, binary) => {
      if (this.readyState >= 2) return;
      try {
        const frame = binary ? null : JSON.parse(data);
        if (this.current === link) this.receive(link, frame, data, binary);
        else if (this.next === link) this.candidate(link, frame, data, binary);
      } catch {
        this.terminate();
      }
    });
    return link;
  }
  receive(link, frame, data, binary) {
    if (kind(frame)) {
      if (frame.op === 'run.link' && !link.id && validId(frame.id) && !frame.nonce) {
        link.id = frame.id;
        this.readyState = 1;
        this.emit('open');
        return;
      }
      if (frame.op === 'run.sealed' && this.sealing) {
        link.sealed = true;
        return this.swap();
      }
      if (frame.op === 'run.retry' && this.holding) {
        this.sealing = false;
        return this.retry();
      }
      if (
        frame.op === 'run.turns' &&
        this.next?.portable &&
        !this.next.opening &&
        Array.isArray(frame.turns)
      ) {
        this.next.opening = true;
        const copy = {...this.initial, resume: undefined, continuation: frame.turns};
        if (bytes(JSON.stringify(copy)) > limit || !write(this.next.ws, copy)) this.retry();
        return;
      }
      throw Error('Unexpected worker response');
    }
    if (this.next?.portable && this.holding && frame?.op !== 'onDiagnostic') this.retry();
    if (frame?.op === 'onReady') {
      this.ready = true;
      this.schedule(this.renewMs);
    }
    this.emit('message', data, binary);
  }
  candidate(link, frame, data, binary) {
    if (frame?.op === 'run.link' && !link.id && validId(frame.id)) {
      link.id = frame.id;
      if (link.id === this.current.id && validId(frame.nonce)) {
        this.holding = this.sealing = true;
        if (!write(this.current.ws, {op: 'run.seal', nonce: frame.nonce})) this.terminate();
      } else if (
        this.model === 'ultra' &&
        link.id !== this.current.id &&
        Date.now() - (this.noise ?? 0) > 1800
      ) {
        link.portable = this.holding = true;
        if (!write(this.current.ws, {op: 'run.checkpoint'})) this.terminate();
      } else this.retry();
      return;
    }
    if (link.portable && link.opening) {
      if (frame?.op === 'onDiagnostic') return;
      if (frame?.op !== 'onReady') return this.retry();
      link.active = true;
      if (this.state && !write(link.ws, this.state)) return this.retry();
      return this.swap();
    }
    if (frame?.op === 'run.active' && this.sealing && !link.active) {
      link.active = true;
      return this.swap();
    }
    if (!link.active || kind(frame)) throw Error('Unordered renewal');
    this.buffer(this.output, [data, binary], data.length);
  }
  swap() {
    if (!this.next?.active || (!this.next.portable && !this.current.sealed)) return;
    const old = this.current;
    this.current = this.next;
    this.next = null;
    this.sealing = false;
    clearTimeout(this.timeout);
    old.ws.close();
    const {queue, output} = this;
    this.reset();
    for (const item of queue) if (!this.flush(item)) return;
    for (const args of output) this.emit('message', ...args);
    this.observe({event: 'renewed', mode: this.current.portable ? 'recall' : 'live', queued: queue.length});
    this.schedule(this.renewMs);
  }
}

export function runRelay(env, {observe, renewMs} = {}) {
  const url = new URL(env.VOICE_RUN_ORIGIN);
  const token = env.VOICE_RUN_TOKEN;
  if (
    url.protocol !== 'https:' ||
    url.href !== url.origin + '/' ||
    url.port ||
    !url.hostname.endsWith('.run.app') ||
    !validId(token) ||
    Boolean(env.VOICE_RUN_ID_FILE) === Boolean(env.VOICE_RUN_FEDERATION) ||
    (env.VOICE_RUN_ID_FILE && !env.VOICE_RUN_ID_FILE.startsWith('/')) ||
    env.OPENROUTER_API_KEY
  )
    throw Error('Invalid Cloud Run relay settings');
  const identity = env.VOICE_RUN_FEDERATION
    ? federation(issuerConfig(env.VOICE_RUN_FEDERATION), url.origin, {observe})
    : null;
  function headers() {
    // A workload identity agent or an operator supplies short lived ID tokens.
    // Re-read on every dial so rotation never requires restarting a call.
    const jwt = identity ? identity.current() : readFileSync(env.VOICE_RUN_ID_FILE, 'utf8').trim();
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)) throw Error('Invalid invoker token');
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
    if (claims.aud !== url.origin || !Number.isFinite(claims.exp) || claims.exp * 1000 < Date.now() + 15000)
      throw Error('Expired or mismatched invoker token');
    return {authorization: 'Bearer ' + token, 'x-serverless-authorization': 'Bearer ' + jwt};
  }
  async function request(path, data, signal) {
    const writer = path === '/v1/board' || path === '/v1/summary';
    const post = writer || path === '/v1/deepseek-images';
    if ((!post && path !== '/v1/catalog') || post !== Boolean(data)) throw Error('Unknown worker resource');
    await identity?.ready();
    const res = await fetch(new URL(path, url), {
      headers: {...headers(), ...(post && {'content-type':'application/json'})},
      ...(post && {method:'POST', body:JSON.stringify(data)}),
      redirect: 'error',
      signal: signal ?? AbortSignal.timeout(12000),
    });
    if (writer && res.ok) return {status:res.status, stream:res.body};
    return {status: res.status, data: await res.json()};
  }
  function dial(probe = false, model = 'ultra') {
    if (!probe && !isCall(model)) throw Error('Invalid worker model');
    const target = new URL(probe ? '/v1/probe' : '/v1/call/' + model, url);
    target.protocol = 'wss:';
    const connect = (id, cookie) =>
      new WebSocket(target, {
        headers: {...headers(), ...(id && {'x-voice-renew': id}), ...(cookie && {cookie})},
        maxPayload: limit,
        perMessageDeflate: false,
        handshakeTimeout: 10000,
        followRedirects: false,
      });
    return probe ? connect() : new RunCall({connect, model, observe, renewMs});
  }
  return {request, dial, dispose: () => identity?.close()};
}
