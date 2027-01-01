// An isolated trial operator. Start on the existing Voice provider host only.
// Incoming frames cannot select a key, destination, model or network operation.
import {WebSocket} from 'ws';
import {nexusModel, limit, write} from '../../lab/realtime-direct-tools/cloud-wire.mjs';

const endpoint = 'https://api.fireworks.ai/inference/v1/chat/completions';
const path = '/qa/guarded-nexus';
export function connectOperator({
  origin,
  token,
  jwt,
  adapter,
  observe = () => {},
  renew = 44 * 60000,
  retry = 3500,
  Socket = WebSocket,
}) {
  if (
    !/^https:\/\/[a-z0-9.-]+\.run\.app$/.test(origin) ||
    adapter.endpoint !== endpoint ||
    adapter.modelId !== nexusModel ||
    typeof adapter.nexusFetch !== 'function' ||
    !/^[a-f0-9]{64}$/.test(token)
  )
    throw Error('Guarded provider mismatch');
  // A fixed ID token is enough for short probes. Longer trials supply a
  // synchronous reader for the credential refreshed by the identity agent.
  function readInvoker() {
    try {
      const value = typeof jwt === 'function' ? jwt() : jwt;
      if (typeof value === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) {
        const {aud, exp} = JSON.parse(Buffer.from(value.split('.')[1], 'base64url'));
        if (aud === origin && Number.isFinite(exp) && exp * 1000 > Date.now() + 60000) return value;
      }
    } catch {}
    throw Error('Invalid invoker');
  }
  const validModels = [nexusModel, nexusModel.split('/').at(-1)];
  const sockets = new Set();
  let stopped = false,
    timer,
    current,
    pending;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    for (const ws of sockets) ws.close();
  };
  function schedule(ms) {
    clearTimeout(timer);
    if (stopped || pending) return;
    timer = setTimeout(() => {
      let next;
      try {
        next = readInvoker();
      } catch {
        if (typeof jwt === 'function') schedule(retry);
        return;
      }
      connect(next);
    }, ms);
  }
  function connect(invoker) {
    if (stopped || pending) return;
    const requests = new Map();
    const ws = new Socket(origin.replace('https:', 'wss:') + path, {
      handshakeTimeout: 12000,
      maxPayload: limit,
      perMessageDeflate: false,
      followRedirects: false,
      headers: {authorization: 'Bearer ' + token, 'x-serverless-authorization': 'Bearer ' + invoker},
    });
    pending = ws;
    const deadline = setTimeout(() => ws.terminate(), 15000);
    sockets.add(ws);
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(deadline);
      sockets.delete(ws);
      for (const controller of requests.values()) controller.abort();
      if (ws !== pending && ws !== current) return;
      if (ws === pending) pending = undefined;
      if (ws === current) current = undefined;
      schedule(retry);
    });
    ws.on('message', async (data, binary) => {
      let id,
        requestOwner = false;
      try {
        if (stopped || binary) throw Error();
        const m = JSON.parse(data);
        if (m.event === 'ready' && m.model === nexusModel) {
          if (ws !== pending) throw Error();
          clearTimeout(deadline);
          pending = undefined;
          current = ws;
          schedule(renew);
          observe({event: 'operator.ready', model: nexusModel});
          return;
        }
        if (ws === pending) throw Error();
        id = m.id;
        if (typeof id !== 'string' || !/^[\da-f-]{36}$/.test(id)) throw Error();
        if (m.cancel === true) {
          requests.get(id)?.abort();
          return;
        }
        const {model, messages, stream, reasoning_effort, tools, temperature, max_tokens} = m.request;
        if (
          model !== nexusModel ||
          !Array.isArray(messages) ||
          !messages.length ||
          stream !== true ||
          !['low', 'none'].includes(reasoning_effort) ||
          requests.has(id) ||
          requests.size >= 12 ||
          (tools && (!Array.isArray(tools) || !tools.every((t) => t?.type === 'function')))
        )
          throw Error();
        const body = {
          model,
          messages,
          stream,
          reasoning_effort,
          temperature,
          stream_options: {include_usage: true},
          ...(tools?.length ? {tools, tool_choice: 'auto'} : {}),
          ...(Number.isSafeInteger(max_tokens) && max_tokens > 0 ? {max_tokens} : {}),
        };
        const controller = new AbortController();
        requests.set(id, controller);
        requestOwner = true;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(32000)]);
        const response = await adapter.nexusFetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          body: JSON.stringify(body),
          signal,
        });
        if (!response.ok) throw Error();
        let buffer = '',
          seen = false,
          usage,
          done = false;
        const decoder = new TextDecoder();
        for await (const chunk of response.body) {
          buffer += decoder.decode(chunk, {stream: true});
          if (buffer.length > limit) throw Error();
          let p;
          while ((p = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, p).trim();
            buffer = buffer.slice(p + 1);
            if (!line.startsWith('data:')) continue;
            if (line.slice(5).trim() === '[DONE]') {
              done = true;
              continue;
            }
            const event = JSON.parse(line.slice(5));
            if (!validModels.includes(event.model)) throw Error('Model mismatch');
            seen = true;
            if (event.usage) usage = event.usage;
            const clean = {choices: event.choices, usage: event.usage};
            if (
              !write(ws, {
                id,
                chunk: Buffer.from('data: ' + JSON.stringify(clean) + '\n\n').toString('base64'),
              })
            )
              throw Error();
          }
        }
        if (!seen || !done) throw Error();
        observe({
          event: 'model.receipt',
          model: nexusModel,
          effort: reasoning_effort,
          prompt: usage?.prompt_tokens,
          completion: usage?.completion_tokens,
          cached: usage?.prompt_tokens_details?.cached_tokens,
          cost: usage?.cost,
        });
        write(ws, {id, end: true});
      } catch {
        observe({event: 'model.ended', cancelled: requests.get(id)?.signal.aborted ?? false});
        if (id) write(ws, {id, end: false});
        else ws.terminate();
      } finally {
        if (requestOwner) requests.delete(id);
      }
    });
  }
  // A credential rotation may preempt the timer. The old socket still owns
  // its outstanding responses until the server finishes draining them.
  const refresh = () => {
    if (!stopped && !pending) connect(readInvoker());
  };
  refresh();
  return {stop, refresh};
}
