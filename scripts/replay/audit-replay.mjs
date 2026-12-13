// Offline replay of a real call (docs/offline-replay.md): the model's event stream, as a call's audit recorded it
// (voice-text-audit-v1), rebuilt and fed in time order into the service's SeedRealtime / SeedDuplex adapter
// (lab/seeduplex-realtime-provider.mjs) on a fake upstream socket under virtual time. No model, no network, no money:
// the same call against the code before and after a change, compared by its watches and decisions — reconnects,
// stuck turns, replaced and cleared answers, V's own voice taken for the caller.
//
//   node audit-replay.mjs extract <audit.jsonl> <voiceSessionId|captureId> <case.private.json>
//   node audit-replay.mjs run <case.private.json> [--source <v-voice checkout>]... [--json [--trace]]   (--trace: each watch's decision, timed)
//
// A case cut from a real call holds what was said: keep it on V or under an ignored private/ directory, never in the
// repository. `--source` (repeatable; default this checkout) is the code replayed, so `--source <main> --source <branch>`
// compares a change with what it replaces.
//
// What the audit does not hold is filled in, the same way for every source: the caller's microphone is silence at
// the call's sample rate (the audit has no audio), V's audio is silence spread over each answer as the delivery
// records measured it, a reply with neither audio nor a recorded end is ended at the next reply, every tool returns
// {ok:true} when the call recorded its delivery, and a task handed to the backend is acknowledged as it started and
// dropped silently when it finished (what V then said of it is in the recorded stream). A replay shows how the code decides on this stream; it is
// not the call itself and not an acceptance.
import fs from 'node:fs';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {mock} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const CASE_SCHEMA = 'voice-replay-case-v1';
const KEEP = new Set(['call.created', 'call.media', 'call.closed', 'provider.event', 'transcript', 'response.done', 'audio.delivery',
  'client.playback-state', 'tool.call', 'tool.delivered', 'call.provider-status', 'audio.clear', 'input.playback-echo', 'input.playback-echo-reply',
  'backend.started', 'backend.completed']);
const FIELDS = ['type', 'providerEventType', 'responseId', 'retiredResponseId', 'reason', 'why', 'stage', 'category', 'attempt', 'openMs', 'role', 'final', 'source',
  'text', 'status', 'phase', 'packets', 'audioMs', 'elapsedMs', 'speaking', 'callId', 'name', 'inputSampleRate', 'nativeDuplex', 'surface'];

/** One call out of an audit file's lines: by voiceSessionId, or by captureId when that run held one call. */
export function extractCall(lines, id) {
  const rows = [];
  for (const line of lines) {
    if (!line.includes(id)) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.schema === 'voice-text-audit-v1' && (e.voiceSessionId === id || e.captureId === id)) rows.push(e);
  }
  const calls = [...new Set(rows.map(e => e.voiceSessionId).filter(Boolean))];
  if (calls.length !== 1) throw Error(calls.length ? `${id} holds ${calls.length} calls; give one voiceSessionId: ${calls.join(' ')}` : `No call ${id} in this audit`);
  rows.sort((a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0));
  const created = rows.find(e => e.type === 'call.created');
  if (!created) throw Error('The audit has no call.created for this call');
  const events = rows.filter(e => KEEP.has(e.type) && !(e.type === 'transcript' && e.final !== true))
    .map(e => Object.fromEntries([['t', e.at - created.at], ...FIELDS.filter(k => e[k] !== undefined).map(k => [k, e[k]])]));
  return {schema: CASE_SCHEMA, voiceSessionId: calls[0], captureId: created.captureId, provider: created.provider, model: created.model,
    startedAt: created.at, durationMs: rows.at(-1).at - created.at, events};
}

const count = (list, key) => list.reduce((out, value) => { const k = key(value); if (k !== undefined) out[k] = (out[k] ?? 0) + 1; return out; }, {});

/** What the call itself did, from its own audit. */
export function originalMetrics(c) {
  const e = c.events;
  return {
    reconnects: e.filter(x => x.type === 'call.provider-status' && x.stage === 'reconnecting').length,
    stages: count(e.filter(x => x.type === 'call.provider-status'), x => x.stage),
    clears: count(e.filter(x => x.type === 'audio.clear'), x => x.reason),
    echoHeard: e.filter(x => x.type === 'input.playback-echo').length,
    echoReplies: e.filter(x => x.type === 'input.playback-echo-reply').length,
    callerTurns: e.filter(x => x.type === 'transcript' && x.role === 'user').length,
    turnsOpened: e.filter(x => x.providerEventType === 'conversation.item.input_audio_transcription.started').length,
  };
}

/** The upstream events the audit implies, in time order: [{t, event}] for the socket and [{t, act}] for the phone side. */
export function upstreamTimeline(c) {
  const out = [], e = c.events;
  const push = (t, value) => out.push({t, ...value});
  let item = 0, open = null, synthetic = 0;
  const userTexts = e.filter(x => x.type === 'transcript' && x.role === 'user');
  let userIndex = 0;
  // Each reply's id: its own started event, else a made-up one.
  const created = e.filter(x => x.providerEventType === 'response.created');
  const replyIds = new Map();
  for (const [i, r] of created.entries()) {
    const next = created[i + 1]?.t ?? Infinity;
    const started = e.find(x => x.providerEventType === 'response.output_audio.started' && x.t >= r.t && x.t < next && x.responseId);
    replyIds.set(r, started?.responseId ?? `replay-r${++synthetic}`);
  }
  const ended = new Set(e.filter(x => x.type === 'response.done' && x.responseId).map(x => x.responseId));
  const audioOf = new Map();
  for (const x of e) if (x.type === 'audio.delivery' && x.phase === 'summary' && x.responseId) audioOf.set(x.responseId, x);
  const background = new Set(e.filter(x => x.type === 'backend.started' && x.callId).map(x => x.callId));
  let current = null;
  for (const [i, x] of e.entries()) {
    if (x.type === 'provider.event') {
      const type = x.providerEventType;
      if (type === 'conversation.item.input_audio_transcription.started') { open ??= `u${++item}`; push(x.t, {event: {type, item_id: open}}); }
      else if (type === 'conversation.item.input_audio_transcription.completed') {
        // Its words: the caller's line the call wrote down with it.
        const words = userTexts[userIndex] && userTexts[userIndex].t >= x.t - 50 && userTexts[userIndex].t <= x.t + 1_000 ? userTexts[userIndex++].text : '';
        push(x.t, {event: {type, item_id: open ?? `u${++item}`, transcript: words}}); open = null;
      } else if (type === 'response.created') {
        const id = replyIds.get(x); current = id;
        push(x.t, {event: {type, response_id: id}});
        // A reply with no audio and no recorded end is ended at the next reply (or 2 s on).
        if (!audioOf.has(id) && !ended.has(id)) {
          const next = created[created.indexOf(x) + 1]?.t ?? Infinity;
          push(Math.min(next - 1, x.t + 2_000), {event: {type: 'response.done', response_id: id}});
        }
      } else if (type === 'response.output_audio.started') {
        current = x.responseId ?? current;
        push(x.t, {event: {type, response_id: current, tts_type: 'default'}});
        const delivered = audioOf.get(current);
        if (delivered) {
          // Silence for the answer's measured length, spread over the time the service took to send it.
          const packets = Math.max(1, Math.min(200, delivered.packets ?? 1)), span = Math.max(0, delivered.t - x.t);
          const samples = Math.round((delivered.audioMs ?? 0) * 24 / packets);
          for (let p = 0; p < packets; p++) push(x.t + Math.round(span * (p + 1) / packets) - 1, {event: {type: 'response.output_audio.delta', response_id: current}, silenceSamples: samples});
          push(delivered.t, {event: {type: 'response.output_audio.done', response_id: current}});
          if (!ended.has(current)) push(delivered.t + 1, {event: {type: 'response.done', response_id: current}});
        }
      } else if (type === 'input_audio_buffer.speech_stopped' || type === 'response.canceled') push(x.t, {event: {type, ...(x.responseId ? {response_id: x.responseId} : {})}});
    } else if (x.type === 'response.done') push(x.t, {event: {type: 'response.done', response_id: x.responseId, status: x.status ?? 'completed'}});
    else if (x.type === 'transcript' && x.role === 'assistant') push(x.t, {act: 'said', text: x.text});
    else if (x.type === 'client.playback-state') push(x.t, {act: 'playing', speaking: x.speaking === true});
    // A task the host handed on itself (host-…) was never a call of the model's. A task handed to the backend is
    // acknowledged as it starts (beginBackgroundTool); its delivery, minutes later, is not the tool's result.
    else if (x.type === 'tool.call' && x.callId && x.name && !x.callId.startsWith('host-')) push(x.t, {event: {type: 'response.function_call_arguments.done', response_id: current, items: [{call_id: x.callId, name: x.name, arguments: '{}'}]}});
    else if (x.type === 'tool.delivered' && x.callId && !background.has(x.callId)) push(x.t, {act: 'tool-result', callId: x.callId});
    else if (x.type === 'backend.started' && x.callId) push(x.t, {act: 'background', callId: x.callId, host: x.callId.startsWith('host-')});
    else if (x.type === 'backend.completed' && x.callId) push(x.t, {act: 'background-done', callId: x.callId});
    else if (x.type === 'call.closed') push(x.t, {act: 'close'});
    void i;
  }
  return out.sort((a, b) => a.t - b.t);
}

class ReplaySocket extends EventEmitter {
  readyState = 0;
  sent = [];
  send(value) { this.sent.push(typeof value === 'string' ? value.slice(0, 200) : '<binary>'); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); }
  deliver(event) { this.emit('message', Buffer.from(JSON.stringify(event)), false); }
}

const floatSilence = samples => Buffer.alloc(Math.max(1, samples) * 4).toString('base64');

/** Replay one case into the adapter of the v-voice checkout at `source`. */
export async function replayCase(c, {source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), stepMs = 20, bridgeOptions = {}, trace = false} = {}) {
  if (!['seedrealtime', 'seeduplex'].includes(c.provider)) throw Error(`No replay for provider ${c.provider} yet (SeedRealtime and SeedDuplex only)`);
  const load = file => import(pathToFileURL(path.join(source, file)).href);
  const [{SeeduplexRealtimeVoiceBridge, SEED_REALTIME_PROFILE}, guard, capabilities] = await Promise.all([
    load('lab/seeduplex-realtime-provider.mjs'), load('lab/realtime-direct-tools/echo-guard.mjs'), load('lab/realtime-direct-tools/capabilities.mjs')]);
  const traits = capabilities.modelTraits(c.provider);
  const timeline = upstreamTimeline(c);
  const media = c.events.find(x => x.type === 'call.media') ?? {};
  const rate = media.inputSampleRate ?? 24_000, frame = Buffer.alloc(rate / 1000 * 2 * 20);
  const tools = [...new Set(c.events.filter(x => x.type === 'tool.call' && x.name).map(x => x.name))]
    .map(name => ({name, description: name, parameters: {type: 'object', properties: {}}}));
  const metrics = {stages: {}, clears: {}, echoHeard: 0, echoReplies: 0, callerTurns: 0, errors: [], droppedUpstream: 0, toolResultsWithoutCall: 0, audioMs: 0};
  const handed = new Set();
  if (trace) metrics.trace = [];
  const sockets = [];
  let playing = false, said = '', recent = '';
  mock.timers.enable({apis: ['setTimeout', 'setInterval', 'Date'], now: c.startedAt});
  try {
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: {apiKey: 'replay', ...(c.provider === 'seedrealtime' ? {model: c.model} : {})}, instructions: 'replay', tools,
      inputSampleRate: rate, nativeDuplex: media.nativeDuplex !== false, forcedTurnEnd: traits.turnEnd === 'forced',
      echo: guard.createEchoJudge({policy: guard.echoPolicy(traits), active: () => media.surface !== 'speaker', playing: () => playing, playback: () => said ? {text: said, recent} : null}),
      onAudio: audio => { metrics.audioMs += audio.length / 48; },
      onClearAudio: reason => { metrics.clears[reason] = (metrics.clears[reason] ?? 0) + 1; },
      onTranscript: (role, _text, final) => { if (role === 'user' && final) metrics.callerTurns++; },
      onEvent: event => { if (event?.type === 'native.playback-echo') metrics.echoHeard++; if (event?.type === 'native.playback-echo-reply') metrics.echoReplies++; },
      onDiagnostic: event => { const k = event.stage ?? event.category; if (k) metrics.stages[k] = (metrics.stages[k] ?? 0) + 1; if (trace && k) metrics.trace.push({t: Date.now() - c.startedAt, ...event}); },
      onToolCall: call => { handed.add(call.callId); }, onClose() {}, onError: error => metrics.errors.push(String(error?.message ?? error)),
    }, {
      ...(c.provider === 'seedrealtime' ? {profile: SEED_REALTIME_PROFILE} : {}), ...bridgeOptions,
      createWebSocket: async () => {
        const socket = new ReplaySocket(); sockets.push(socket);
        // The service answers a new connection within a few hundred ms, resuming the same dialog on a reconnect.
        setTimeout(() => { socket.readyState = 1; socket.emit('open'); setTimeout(() => socket.deliver({type: 'session.created', session: {id: 'replay-dialog'}}), 300); }, 50);
        return socket;
      },
    });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const connecting = bridge.connect();
    for (let i = 0; i < 40 && !bridge.isConnected?.(); i++) { mock.timers.tick(stepMs); await flush(); }
    await connecting;
    let next = 0, closed = false;
    for (let t = 0; t <= c.durationMs + 1_000 && !closed; t += stepMs) {
      while (next < timeline.length && timeline[next].t <= t) {
        const step = timeline[next++];
        if (step.event) {
          const socket = sockets.at(-1);
          if (!socket || socket.readyState !== 1) { metrics.droppedUpstream++; continue; }
          socket.deliver(step.silenceSamples ? {...step.event, delta: floatSilence(step.silenceSamples)} : step.event);
        } else if (step.act === 'playing') { playing = step.speaking; bridge.playbackState(step.speaking); }
        else if (step.act === 'said') { recent = said; said = step.text; }
        // (A call the replay never handed out, its event having fallen in a reconnect, is counted, not answered.)
        else if (step.act === 'tool-result') { if (handed.has(step.callId)) bridge.submitToolResult(step.callId, {ok: true}); else metrics.toolResultsWithoutCall++; }
        else if (step.act === 'background') bridge.beginBackgroundTool(step.callId, 'replayed task', {host: step.host});
        else if (step.act === 'background-done') bridge.completeBackgroundTool(step.callId, {cancelled: true});
        else if (step.act === 'close') closed = true;
        await flush();
      }
      bridge.sendAudio(frame);
      mock.timers.tick(stepMs);
      await flush();
    }
    bridge.close();
    metrics.reconnects = sockets.length - 1;
  } finally { mock.timers.reset(); }
  metrics.audioMs = Math.round(metrics.audioMs);
  return metrics;
}

/** The numbers compared: the call itself, then each source replayed. */
export function compareTable(original, runs) {
  const rows = [
    ['reconnects', m => m.reconnects],
    ['turn-stuck', m => m.stages['turn-stuck'] ?? 0],
    ['turn-stuck-held', m => m.stages['turn-stuck-held'] ?? 0],
    ['upstream-stall', m => m.stages['upstream-stall'] ?? 0],
    ['reply-stall', m => m.stages['reply-stall'] ?? 0],
    ['turn-committed', m => m.stages['turn-committed'] ?? 0],
    ['clear: response-replaced', m => m.clears['response-replaced'] ?? 0],
    ['clear: reconnecting', m => m.clears.reconnecting ?? 0],
    ['clear: other', m => Object.entries(m.clears).filter(([k]) => !['response-replaced', 'reconnecting'].includes(k)).reduce((n, [, v]) => n + v, 0)],
    ['echo heard (playback-echo)', m => m.echoHeard],
    ['echo answer held (echo-reply)', m => m.echoReplies],
    ['caller turns recognised', m => m.callerTurns],
  ];
  const head = ['metric', 'call', ...runs.map(r => r.label)];
  const body = rows.map(([name, get]) => [name, String(get(original)), ...runs.map(r => String(get(r.metrics)))]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map(b => b[i].length)));
  const line = cells => cells.map((v, i) => v.padEnd(widths[i])).join('  ');
  return [line(head), ...body.map(line)].join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'extract' && rest.length === 3) {
    const [file, id, out] = rest;
    if (!/private/u.test(path.basename(out)) && !out.split(path.sep).includes('private')) throw Error('A case cut from a real call is private: name it *.private.json or put it under private/');
    const c = extractCall(fs.readFileSync(file, 'utf8').split('\n'), id);
    fs.writeFileSync(out, JSON.stringify(c), {mode: 0o600});
    console.log(JSON.stringify({out, voiceSessionId: c.voiceSessionId, provider: c.provider, durationS: Math.round(c.durationMs / 1000), events: c.events.length}));
  } else if (command === 'run' && rest.length >= 1) {
    const sources = [], json = rest.includes('--json'), trace = rest.includes('--trace');
    for (let i = 1; i < rest.length; i++) if (rest[i] === '--source') sources.push(path.resolve(rest[++i]));
    const c = JSON.parse(fs.readFileSync(rest[0], 'utf8'));
    if (c.schema !== CASE_SCHEMA) throw Error('Not a replay case');
    const original = originalMetrics(c), runs = [];
    for (const source of sources.length ? sources : [undefined]) {
      const label = source ? path.basename(source) : 'this checkout';
      runs.push({label, source: source ?? null, metrics: await replayCase(c, {source, trace})});
    }
    if (json) console.log(JSON.stringify({voiceSessionId: c.voiceSessionId, provider: c.provider, durationS: Math.round(c.durationMs / 1000), original, runs}, null, 2));
    else {
      console.log(`${c.provider} call ${c.voiceSessionId.slice(0, 8)}, ${Math.round(c.durationMs / 1000)} s, replayed offline (no model, no network)\n`);
      console.log(compareTable(original, runs));
      for (const r of runs) if (r.metrics.errors.length || r.metrics.droppedUpstream) console.log(`\n${r.label}: ${r.metrics.droppedUpstream} upstream events fell in a reconnect; errors: ${r.metrics.errors.join('; ') || 'none'}`);
    }
  } else {
    console.error('usage: audit-replay.mjs extract <audit.jsonl> <voiceSessionId|captureId> <case.private.json>\n       audit-replay.mjs run <case.private.json> [--source <checkout>]... [--json [--trace]]');
    process.exit(2);
  }
}
