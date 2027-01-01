// This module only runs behind the authenticated Cloud Run ingress. One phone
// call can outlive several HTTP requests. A second socket never owns a second
// wallet. An in-instance switch preserves even streaming ASR, tools and TTS.
import {createServer} from 'node:http';
import {EventEmitter} from 'node:events';
import {randomBytes} from 'node:crypto';
import {write} from '../lab/realtime-direct-tools/cloud-wire.mjs';

const ticket = () => randomBytes(32).toString('hex');
const reference = /^[a-f0-9]{64}$/;
const validText = (t) =>
  ['user', 'assistant'].includes(t?.role) &&
  typeof t.text === 'string' &&
  t.text.length > 0 &&
  t.text.length <= 8192;

class CallSocket extends EventEmitter {
  constructor(raw, tenant, model) {
    super();
    this.tenant = tenant;
    this.model = model;
    this.id = ticket();
    this.listen(raw);
    write(raw, {op: 'run.link', id: this.id});
  }
  get readyState() {
    return this.socket.readyState;
  }
  get bufferedAmount() {
    return this.socket.bufferedAmount;
  }
  send(data) {
    this.socket.send(data);
  }
  ping() {
    this.socket.ping();
  }
  close(...args) {
    this.socket.close(...args);
  }
  terminate() {
    this.socket.terminate();
  }

  listen(raw) {
    this.socket = raw;
    raw.once('close', (code) => {
      if (this.socket !== raw) return;
      this.next?.socket.close();
      this.emit('close', code);
    });
    raw.on('pong', () => {
      if (raw === this.socket) this.emit('pong');
    });
    raw.on('message', (data, binary) => {
      if (this.socket !== raw) return;
      if (!binary) {
        let frame;
        try {
          frame = JSON.parse(data);
        } catch {
          return raw.terminate();
        }
        if (frame?.op === 'run.seal') {
          const pending = this.next;
          if (!pending || pending.nonce !== frame.nonce || pending.socket.readyState !== 1)
            return write(raw, {op: 'run.retry'});
          // All prior input has been dispatched. All prior output precedes
          // this fence on the old stream. The edge waits for both markers.
          if (!write(raw, {op: 'run.sealed'})) return;
          this.next = null;
          pending.detach();
          this.listen(pending.socket);
          write(this, {op: 'run.active'});
          raw.close(1000, 'renewed');
          return;
        }
      }
      this.emit('message', data, binary);
    });
  }
  stage(socket) {
    socket.on('error', () => socket.terminate());
    if (this.next || this.readyState !== 1) return socket.close(1013, 'busy');
    const nonce = ticket();
    const reject = () => socket.terminate();
    const expiry = setTimeout(reject, 12000);
    socket.on('message', reject);
    this.next = {
      socket,
      nonce,
      detach() {
        clearTimeout(expiry);
        socket.off('message', reject);
      },
    };
    socket.once('close', () => {
      clearTimeout(expiry);
      if (this.next?.socket === socket) this.next = null;
    });
    write(socket, {op: 'run.link', id: this.id, nonce});
  }
}

export function runTransport() {
  const live = new Map();
  return {
    createServer,
    wrap(raw, tenant, model) {
      const link = new CallSocket(raw, tenant, model);
      live.set(link.id, link);
      link.once('close', () => live.delete(link.id));
      return link;
    },
    join({tenant, model, req, socket, head, sockets}) {
      const id = req.headers['x-voice-renew'];
      if (id === undefined) return false;
      const target = live.get(id);
      if (!reference.test(id) || (target && (tenant !== target.tenant || model !== target.model))) {
        socket.destroy();
        return true;
      }
      // A fresh instance can take over a quiet Ultra conversation. Native
      // providers have opaque state. Retry affinity instead of restarting them.
      if (!target) return false;
      sockets.handleUpgrade(req, socket, head, (raw) => target.stage(raw));
      return true;
    },
    checkpoint(ws, model, bridge, state, pending) {
      if (
        model !== 'ultra' ||
        pending ||
        state.paused ||
        state.waiting ||
        state.scripted ||
        state.backlog ||
        bridge.input ||
        bridge.speaking() ||
        bridge.replyOpen() ||
        bridge.held ||
        bridge.floor ||
        bridge.calls.size ||
        bridge.pendingTurn ||
        bridge.deferredResult
      )
        return write(ws, {op: 'run.retry'});
      const turns = bridge.history
        .slice(-40)
        .map(({role, content}) => ({role, text: content}))
        .filter(validText);
      return write(ws, {op: 'run.turns', turns});
    },
    restore(bridge, model, turns) {
      if (model !== 'ultra' || !Array.isArray(turns) || turns.length > 40 || !turns.every(validText))
        throw Error('Invalid continuation');
      bridge.recall(turns);
    },
  };
}
