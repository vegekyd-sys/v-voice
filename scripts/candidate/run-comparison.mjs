// Compiled only with --guarded-comparison. No cross-account fallback. The
// comparison role may only return SSE from the fixed Voice Ultra adapter.
import {createHash, randomUUID, timingSafeEqual} from 'node:crypto';
import {WebSocketServer} from 'ws';
import {nexusModel, limit, write} from '../../lab/realtime-direct-tools/cloud-wire.mjs';
import {ULTRA_ENDPOINT, createUltraChat} from '../../lab/realtime-direct-tools/ultra-voice-provider.mjs';

export function guardedComparison(digest, record) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('Comparison identity missing');
  const expected = Buffer.from(digest, 'hex');
  const sockets = new WebSocketServer({noServer: true, maxPayload: limit, perMessageDeflate: false});
  const jobs = new Map();
  let active;
  function close(id, ok) {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    job.signal.removeEventListener('abort', job.cancel);
    if (!ok) job.out.error(Error('Guarded inference interrupted'));
    else job.out.close();
  }
  function attach(socket) {
    socket.on('error', () => socket.terminate());
    const last = active;
    active = socket;
    if (last && !Array.from(jobs.values()).some((j) => j.socket === last)) last.close();
    const heartbeat = setInterval(() => {
      if (socket.readyState === 1) socket.ping();
    }, 14000);
    socket.once('close', () => {
      clearInterval(heartbeat);
      if (active === socket) active = null;
      for (const [id, job] of jobs) if (job.socket === socket) close(id, false);
    });
    socket.on('message', (data, binary) => {
      try {
        if (binary) throw Error();
        const {id, chunk, end} = JSON.parse(data);
        const job = jobs.get(id);
        if (!job || job.socket !== socket) return;
        if (typeof chunk === 'string') {
          const bytes = Buffer.from(chunk, 'base64');
          if ((job.size += bytes.length) > 8 * limit) throw Error();
          job.out.enqueue(bytes);
        } else {
          close(id, end === true);
          if (socket !== active && ![...jobs.values()].some((j) => j.socket === socket)) socket.close();
        }
      } catch {
        socket.terminate();
      }
    });
    write(socket, {model: nexusModel, event: 'ready'});
    record({event: 'voice.guard.attached', model: nexusModel});
  }
  function validation(req, socket, head) {
    if (req.url !== '/qa/guarded-nexus') return false;
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
    if (
      req.headers.origin ||
      !token ||
      !timingSafeEqual(expected, createHash('sha256').update(token).digest())
    )
      socket.destroy();
    else sockets.handleUpgrade(req, socket, head, attach);
    return true;
  }
  const chat = createUltraChat({
    model: nexusModel,
    effort: 'low',
    fetchImpl: async (url, {body, method, signal}) => {
      const socket = active,
        request = JSON.parse(body);
      if (
        !socket ||
        socket.readyState !== 1 ||
        jobs.size >= 12 ||
        url !== ULTRA_ENDPOINT ||
        method !== 'POST' ||
        request.model !== nexusModel ||
        !['low', 'none'].includes(request.reasoning_effort) ||
        signal.aborted
      )
        throw Error('Comparison unavailable');
      const id = randomUUID();
      const cancel = () => {
        close(id, false);
        write(socket, {id, cancel: true});
      };
      const stream = new ReadableStream({
        start(out) {
          jobs.set(id, {socket, signal, cancel, out, size: 0});
          signal.addEventListener('abort', cancel, {once: true});
          if (!write(socket, {id, request})) close(id, false);
        },
        cancel() {
          jobs.delete(id);
          signal.removeEventListener('abort', cancel);
          write(socket, {id, cancel: true});
        },
      });
      return new Response(stream);
    },
  });
  async function ready() {
    if (active?.readyState !== 1) throw Error('Comparison unavailable');
  }
  return {model: nexusModel, chat, validation, ready};
}
