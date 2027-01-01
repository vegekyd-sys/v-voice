// Optional one-site adapter for an existing v1 trial engine. It owns the
// wallet locally and never needs an engine admin key, DB or filesystem.
// Only wire-delivered units are sold. This is not a provider invoice.
import {createServer} from 'node:https';
import {WebSocketServer} from 'ws';
import {limit, nexusModel, readAudio, write} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {spokenPart} from '../lab/realtime-direct-tools/typed-speech.mjs';
import {identify, permitted, siteApi, json} from './http.mjs';
import {relayBoard} from './board.mjs';
import {realtime, isCall} from './catalog.mjs';
import {reactionChannel} from './reactions.mjs';
import {grokTextMeter} from './api-prices.mjs';

const valid = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12;
export function deliveryMeter(model, rate, u) {
  const textItems = model === 'grok' ? grokTextMeter(u) : null;
  const turns = new Set(),
    controls = new Set(),
    synthesized = new Set(),
    spoken = new Set(),
    typing = new Map();
  let missing = false;
  function input(data, binary) {
    if (binary) {
      if (!data.length || data.length % 2 || data.length > 48000) throw Error('Invalid PCM');
      u.inputTicks += (data.length * 24000) / rate;
      if (model === 'ultra') u.audioBytes16k = Math.round((u.inputTicks * 2) / 3);
      return;
    }
    textItems?.(data);
    if (data.op === 'picture') {
      u.frames++;
      if (data.hold) u.heldFrames = (u.heldFrames ?? 0) + 1;
    }
    if (data.op === 'typed' && ['seedrealtime', 'seeduplex'].includes(model) && typeof data.value === 'string') {
      if (typing.size || data.value.length > 4000) throw Error('Invalid speech request');
      typing.set(data.id, Array.from(spokenPart(data.value).text).length);
    }
  }
  function output(data, binary) {
    if (binary) {
      u.outputBytes += readAudio(data)[0].length;
      return;
    }
    if (data.op === 'result' && typing.has(data.id)) {
      if (data.value === true) u.ttsChars += typing.get(data.id);
      else if (data.error) u.ttsFailed++;
      typing.delete(data.id);
    }
    if (model !== 'ultra') return;
    if (data.op === 'onTranscript') {
      const [role, caption, final, , meta] = data.args;
      if (role === 'assistant' && final === false && typeof caption === 'string') {
        // Count each released caption once. Final transcripts overlap them.
        u.ttsChars += Array.from(caption).length;
        const id = meta?.responseId;
        if (typeof id !== 'string' || !id) missing = true;
        else if (meta.synthesisOnly === true) synthesized.add(id);
        else spoken.add(id);
      }
    }
    if (data.op !== 'onDiagnostic') return;
    const [event] = data.args;
    if (event.stage === 'ultra-tts-failed') u.ttsFailed++;
    if (event.stage === 'ultra-failed') missing = true;
    if (event.stage !== 'ultra-turn') return;
    if (!event.responseId || turns.has(event.responseId) || controls.has(event.responseId)) {
      missing = true;
      return;
    }
    // Only a confirmed internal instruction to keep playing or listen can
    // omit an answer receipt. A caption with this ID still fails close().
    if (event.playbackOnly === true && event.usage === null && !event.failed &&
        event.chars === 0 && Array.isArray(event.tools) && !event.tools.length) {
      controls.add(event.responseId);
      return;
    }
    turns.add(event.responseId);
    u.chatRequests++;
    const {prompt, completion, cached} = event.usage ?? {};
    if (event.failed || !valid(prompt) || !valid(completion) || !valid(cached ?? 0) || cached > prompt) return;
    u.receipts++;
    u.prompt += prompt;
    u.completion += completion;
    u.cached += cached ?? 0;
  }
  function close() {
    if (typing.size) u.ttsFailed++;
    // A fixed greeting or site-supplied task status only incurred TTS.
    // A missing, mixed or contradictory classification still needs review.
    if (model === 'ultra' && (missing || (u.outputBytes && !u.ttsChars) ||
        [...spoken].some(id => !turns.has(id)) ||
        [...synthesized].some(id => turns.has(id) || controls.has(id) || spoken.has(id))))
      u.chatRequests++;
  }
  return {input, output, close};
}

export async function edgeService({tls, ledger, tenant, request, dial, reactions, accepting = () => true}) {
  await ledger.refresh?.();
  if (!ledger.trial || !ledger.profile(tenant)) throw Error('An isolated trial account is required');
  const services = [];
  let loading,
    last = 0;
  const providers = {native: {}, upstreamFunded: false, reactions};
  async function refresh() {
    if (Date.now() - last < 5000) return;
    if (loading) return loading;
    loading = (async () => {
      const {status, data} = await request('/v1/catalog');
      if (status !== 200 || data?.trial !== true || !Array.isArray(data.models))
        throw Error('Unverified voice upstream');
      const list = data.enabled ? data.models : [];
      const ultra = list.includes('ultra') && data.ultraModel === nexusModel;
      Object.assign(providers, {
        ...relayBoard(request, list),
        ultraModel: ultra ? nexusModel : undefined,
        chat: ultra,
        createAsr: ultra,
        speak: ultra,
        upstreamFunded: data.funded === true,
        native: Object.fromEntries(realtime.filter(id => list.includes(id)).map(id => [id, true])),
        search: list.includes('images')
          ? async (query, signal) => {
              const r = await request('/v1/images', {query}, signal);
              if (r.status !== 200 || !Array.isArray(r.data?.results))
                throw Object.assign(Error('Search unavailable'), {status: r.status});
              return r.data;
            }
          : null,
      });
      services.splice(
        0,
        services.length,
        ...(ultra ? ['ultra'] : []),
        ...Object.keys(providers.native),
        ...(providers.search ? ['images'] : []),
        ...['board', 'deepseek-images', 'summary'].filter(id => providers[id]),
        ...(reactions ? ['reactions'] : [])
      );
      last = Date.now();
    })()
      .catch(e => {
        providers.upstreamFunded = false;
        services.length = 0;
        throw e;
      })
      .finally(() => {
        loading = null;
      });
    return loading;
  }
  // An upstream outage cannot take down login, statements or reconciliation.
  await refresh().catch(() => {});
  const allowed = req => {
    const account = identify(ledger, req);
    return account?.tenant === tenant ? account : null;
  };
  const api = siteApi(ledger, providers, 'delivered');
  const server = createServer(tls, async (req, res) => {
    if (!accepting()) return json(res, 503, {});
    if (ledger.refresh) {
      try {await ledger.refresh();} catch {return json(res, 503, {});}
    }
    if (!allowed(req)) return json(res, 401, {});
    try {
      await refresh();
    } catch {
      return json(res, 503, {});
    }
    if (req.url !== '/v1/catalog' && !providers.upstreamFunded) return json(res, 402, {});
    return api(req, res);
  });
  const sockets = new WebSocketServer({noServer: true, maxPayload: limit, perMessageDeflate: false});
  let active = 0;
  server.on('upgrade', async (req, socket, head) => {
    if (!accepting()) return socket.destroy();
    if (ledger.refresh) {
      const abort = () => socket.destroy();
      socket.on('error', abort);
      try {await ledger.refresh();} catch {return socket.destroy();}
      finally {socket.off('error', abort);}
      if (socket.destroyed) return;
    }
    const account = allowed(req);
    const probe = req.url === '/v1/probe';
    const model = req.url === '/v1/ultra' ? 'ultra' : /^\/v1\/call\/([a-z0-9-]+)$/.exec(req.url)?.[1];
    const ok = a =>
      a?.enabled &&
      providers.upstreamFunded &&
      services.includes(model) &&
      isCall(model) &&
      permitted(a, providers).includes(model) &&
      ledger.available(tenant) > 0;
    if (!account?.enabled || (!probe && (!ok(account) || active >= account.concurrency))) return socket.destroy();
    sockets.handleUpgrade(req, socket, head, ws => {
      socket.setMaxSendFragment(2048);
      if (!probe) active++;
      let upstream,
        call,
        channel,
        meter,
        opening,
        ready = false,
        outcome;
      const probeQueue = [];
      const setup = setTimeout(() => stop('setup-failed'), 16000);
      let checking = false;
      const progress = setInterval(async () => {
        if (checking || outcome) return;
        checking = true;
        try {
          if (!call && ledger.refresh) await ledger.refresh();
          if (!allowed(req)?.enabled) return stop('revoked', 4003);
          if (call && !(await call.checkpoint())) stop('balance', 4002);
          if (!allowed(req)?.enabled) stop('revoked', 4003);
        } catch {
          stop('accounting');
        } finally {
          checking = false;
        }
      }, 1000);
      function stop(reason, code = 1011) {
        outcome ??= reason;
        if (ws.readyState === 1) ws.close(code, reason);
        if (upstream?.readyState < 2) upstream.close();
      }
      ws.on('error', () => stop('interrupted'));
      ws.once('close', async code => {
        clearInterval(progress);
        clearTimeout(setup);
        // A logical Cloud Run socket can acknowledge close synchronously.
        // Freeze the phone's outcome before closing the upstream, otherwise
        // a clean hangup is reclassified as a failed provider receipt.
        outcome ??= !ready ? 'setup-failed' : code === 1006 ? 'interrupted' : 'complete';
        if (!probe) active--;
        channel?.close();
        if (upstream?.readyState < 2) upstream.close();
        try {
          meter?.close();
          await call?.settle(outcome);
        } catch {
          console.error('Trial settlement pending', call?.id);
        }
      });
      try {
        // Start upstream TLS during the same warm-up as the direct connector.
        // An idle warm socket never opens a meter or starts a model.
        upstream = dial(probe, model);
      } catch {
        return stop('setup-failed');
      }
      upstream.on('error', () => stop(ready ? 'interrupted' : 'setup-failed'));
      upstream.on('close', code =>
        stop(
          code === 4002 ? 'balance' : code === 4003 ? 'revoked' : 'provider-error',
          [4002, 4003].includes(code) ? code : 1011
        )
      );
      upstream.on('ping', () => {
        if (ws.readyState === 1) ws.ping();
      });
      upstream.on('message', (data, binary) => {
        if (ws.readyState !== 1 || outcome) return;
        try {
          const frame = binary ? data : JSON.parse(data);
          if (!binary && frame?.op === 'reactionResult') return;
          if (!probe) {
            if (!meter) throw Error();
            if (frame.op === 'onReady') {
              // The old speech interface never receives the pose channel or
              // its prompts. Advertise only the capability owned by this edge.
              delete frame.reactions;
              if (channel) frame.reactions = 1;
              clearTimeout(setup);
              call.connected();
              ready = true;
            }
            if (!ready && frame.op !== 'onDiagnostic') throw Error();
            meter.output(frame, binary);
          }
          if (!write(ws, frame)) stop('interrupted');
        } catch {
          stop('provider-error');
        }
      });
      let admitting = false;
      const sendOpen = async () => {
        if (admitting || !opening || !upstream || upstream.readyState !== 1 || ws.readyState !== 1 || outcome) return;
        admitting = true;
        try {
          const a = allowed(req);
          if (!ok(a) || active > a.concurrency) return stop('revoked', 4003);
          call = await ledger.open(
            tenant,
            a.rates,
            model,
            a.revision,
            model === 'ultra' ? nexusModel : model,
            'delivered',
            a.tariff
          );
          if (outcome || ws.readyState !== 1 || upstream.readyState !== 1) {
            await call.settle('setup-failed');
            return stop('setup-failed');
          }
          meter = deliveryMeter(model, opening.inputSampleRate, call.usage);
          if (permitted(a, providers).includes('reactions'))
            channel = reactionChannel({
              call,
              provider: reactions,
              send: frame => write(ws, frame),
              enabled: () => {
                const a = allowed(req);
                return !!a?.enabled && permitted(a, providers).includes('reactions');
              },
            });
          if (!write(upstream, opening)) stop('setup-failed');
          opening = null;
        } catch {
          stop('setup-failed');
        }
      };
      if (!probe) upstream.once('open', sendOpen);
      else
        upstream.once('open', () => {
          for (const frame of probeQueue) write(upstream, frame);
          probeQueue.length = 0;
        });
      ws.on('message', (data, binary) => {
        if (outcome || ws.readyState !== 1) return;
        try {
          if (probe) {
            if (!binary || data.length !== 960) throw Error();
            if (upstream.readyState === 1) write(upstream, data);
            else if (probeQueue.length < 150) probeQueue.push(data);
            else throw Error();
            return;
          }
          const frame = binary ? data : JSON.parse(data);
          if (
            !meter &&
            !opening &&
            frame.op === 'open' &&
            frame.version === 1 &&
            [16000, 24000].includes(frame.inputSampleRate)
          ) {
            opening = frame;
            return sendOpen();
          }
          if (!binary && frame.op === 'reaction') {
            if (ready) void channel?.receive(frame);
            return;
          }
          if (!ready || frame.op === 'open' || !write(upstream, frame)) throw Error();
          meter.input(frame, binary);
        } catch {
          stop('interrupted');
        }
      });
    });
  });
  return {server, services};
}
