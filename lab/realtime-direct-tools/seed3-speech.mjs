import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {Readable} from 'node:stream';
import {WebSocket} from 'ws';
import {SEEDUPLEX_VOICES} from '../seeduplex-realtime-provider.mjs';
import {dialectSettings} from './seed3-expression.mjs';

// The vendor's v3 catalogue does not reuse v2 speaker IDs. Never substitute
// a different character for a selected voice which has no v3 counterpart.
const VOICES = new Map([
  [SEEDUPLEX_VOICES.xiaohe, 'multi_female_xiaohe_taiwan_v3_uranus_bigtts'],
  [SEEDUPLEX_VOICES.shunv, 'multi_female_wenroushunv_v3_uranus_bigtts'],
  [SEEDUPLEX_VOICES.yunzhou, 'multi_male_m191_v3_uranus_bigtts'],
]);
const HOST = 'voice.cn-beijing.volces.com/api/v3/text-to-speech/';
const FLUSHED = 'TTS_STREAM_FINAL_REASON_FLUSHED';
const CLOSED = 'TTS_STREAM_FINAL_REASON_CLOSED';
// Usually already ready after the ASR and text streams. If not, spend at
// most one typical legacy first-packet interval on an *unsent* first clause.
const FIRST_CLAUSE_SETUP_MS = 350;
function rejection(frame) {
  const error = frame.error;
  return Error(error?.type === 'authorization_error' || error?.code === 'forbidden' ? 'Seed3 HTTP 403' : 'Seed3 rejected');
}

// V2 auto-language can start with ~140 ms of low-level padding. Look only
// inside the first packet already in hand. Keep 50 ms of attack, never trim
// an all-quiet packet, later pauses, dialect takes, or Seed 3 expression.
function legacyOpening(pcm) {
  const step = 480; // 10 ms of 24 kHz s16le mono
  for (let at = 0; at + step <= Math.min(pcm.length, 25 * step); at += step) {
    // A small DC offset is common. Protect even a quiet onset with actual
    // variation and leave the entire packet alone when no onset is found.
    let low = 32767, high = -32768;
    for (let i = at; i < at + step; i += 2) {
      const sample = pcm.readInt16LE(i);
      low = Math.min(low, sample);
      high = Math.max(high, sample);
    }
    if (high <= 200 && low >= -200 && high - low < 140) continue;
    return pcm.subarray(Math.max(0, Math.min(12 * step, at - 5 * step)));
  }
  return pcm;
}

function pcmSink(onPcm) {
  let carry = Buffer.alloc(0), sent = false;
  return {
    write(audio) {
      if (typeof audio !== 'string') throw Error('Seed3 missing audio');
      const bytes = Buffer.concat([carry, Buffer.from(audio, 'base64')]);
      const even = bytes.length - bytes.length % 2;
      carry = bytes.subarray(even);
      if (even) { sent = true; onPcm(bytes.subarray(0, even)); }
    },
    finish() {
      if (!sent || carry.length) throw Error('Seed3 incomplete PCM');
    },
  };
}

// JSONL can split a UTF-8 character or PCM sample between packets.
async function httpSpeech({voice, headers, config, content, sink, fetchImpl, signal}) {
  const response = await fetchImpl('https://' + HOST + voice + '/streaming', {
    method:'POST', signal, headers: {...headers, 'Content-Type':'application/json'},
    body: JSON.stringify({...config, text:content, voice_settings:{...config.voice_settings, fidelity_boost:false}}),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error('Seed3 HTTP ' + response.status);
  }
  const input = Readable.fromWeb(response.body);
  const lines = createInterface({input, crlfDelay: Infinity});
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      if (frame.event === 'error') throw rejection(frame);
      if (frame.event === 'audio') sink.write(frame.audio);
      if (frame.event === 'final' && frame.is_final === true && frame.reason === CLOSED) return sink.finish();
    }
    throw Error('Seed3 missing final');
  } finally { lines.close(); input.destroy(); }
}

// One ordered stream per response and language. Connect while Ultra is still
// thinking. A flush completes only the current clause, not the reply.
function socketSpeech({voice, headers, createWebSocket, timeoutMs, onDenied}) {
  const socket = createWebSocket('wss://' + HOST + voice + '/streaming-input',
    {headers, handshakeTimeout: timeoutMs, maxPayload: 4 * 1024 * 1024});
  let state = 'connecting', pending, failure, init;
  const send = event => socket.send(JSON.stringify(event));
  function stop(error) {
    if (state === 'closed') return;
    failure = error;
    if (/^Seed3 HTTP (401|403)$/u.test(error?.message)) onDenied();
    const connected = socket.readyState === WebSocket.OPEN;
    const initialized = state === 'ready';
    state = 'closed';
    if (pending) { pending.reject(error ?? Error('Seed3 stopped')); pending = null; }
    if (connected) {
      if (initialized) send({event:error ? 'interrupt' : 'close'});
      socket.close();
    } else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
  }
  function pump() {
    if (state === 'open' && init) {
      state = 'initializing';
      send({event:'init', ...init});
    } else if (state === 'ready' && pending && !pending.sent) {
      pending.sent = true;
      send({event:'text', content:pending.content});
      send({event:'flush'});
    }
  }
  socket.once('open', () => {
    if (state === 'closed') { socket.close(); return; }
    state = 'open';
    pump();
  });
  socket.once('unexpected-response', (_request, response) => {
    response.resume();
    stop(Error('Seed3 HTTP ' + response.statusCode));
  });
  socket.on('error', () => stop(Error('Seed3 connection error')));
  socket.once('close', () => stop(Error('Seed3 connection closed')));
  socket.on('message', bytes => {
    if (state === 'closed') return;
    try {
      const frame = JSON.parse(bytes.toString());
      if (frame.event === 'error') return stop(rejection(frame));
      if (frame.event === 'ready' && state === 'initializing') { state = 'ready'; pump(); }
      if (frame.event === 'audio' || frame.event === 'final') {
        if (!pending?.sent) throw Error('Seed3 unexpected frame');
        if (frame.event === 'audio') pending.sink.write(frame.audio);
        else {
          if (frame.is_final !== true || frame.reason !== FLUSHED) throw Error('Seed3 unexpected final');
          pending.sink.finish();
          pending.resolve();
          pending = null;
        }
      }
    } catch { stop(Error('Seed3 invalid stream')); }
  });
  return {
    get closed() { return state === 'closed'; },
    prepare(config) { init ??= config; pump(); },
    async speak(config, content, sink, mayFallback) {
      if (state === 'closed') throw failure ?? Error('Seed3 closed');
      if (pending) throw Error('Seed3 overlap');
      const done = Promise.withResolvers();
      init ??= config;
      pending = {...done, content, sink};
      const timer = setTimeout(() => stop(Error('Seed3 timeout')), timeoutMs);
      const setup = !mayFallback || state === 'ready' ? null : setTimeout(() => {
        if (pending && !pending.sent) stop(Error('Seed3 setup timeout'));
      }, FIRST_CLAUSE_SETUP_MS);
      try { pump(); await done.promise; } finally { clearTimeout(timer); clearTimeout(setup); }
    },
    stop,
  };
}

export function createSeed3Speech({apiKey, transport, timeoutMs = 10000, fetchImpl = fetch,
  createWebSocket = (url, options) => new WebSocket(url, options)} = {}) {
  if (!apiKey || !['ws','http'].includes(transport)) return null;
  return {
    forVoice(speaker, legacy, report = () => {}) {
      const voice = VOICES.get(speaker);
      // Keep a denied project off the critical path for the rest of this call.
      let denied = false, spare, expiry;
      const headers = () => ({'X-Api-Key':apiKey, 'X-Request-Id':randomUUID()});
      const connect = () => socketSpeech({voice, headers:headers(), createWebSocket, timeoutMs,
        onDenied:()=>{ denied = true; }});
      const release = () => {
        clearTimeout(expiry);
        spare?.stop();
        spare = null;
      };
      // No text, session or audio on standby. At most one idle handshake,
      // bounded in time and owned by this call alone.
      const warm = () => {
        if (!voice || denied || transport !== 'ws' || (spare && !spare.closed)) return;
        release();
        spare = connect();
        expiry = setTimeout(release, timeoutMs);
        expiry.unref?.();
      };
      function begin({signal}) {
        const id = randomUUID();
        const settings = (language, inline) => ({model_id:'doubao-seed-tts-3.0', session_id:id, language_code:language,
          output_format:{format:'pcm',sample_rate:24000}, enable_inline_tag:inline, ...dialectSettings(language)});
        let old = !voice || denied, started = false, activeLanguage, legacyPieces = 0;
        let stream = !old && transport === 'ws' ? (spare && !spare.closed ? spare : connect()) : null;
        if (stream === spare) spare = null;
        release();
        const interrupt = () => stream?.stop(Error('Seed3 interrupted'));
        signal.addEventListener('abort', interrupt, {once:true});
        return {
          serial:!old,
          // Negotiate the language as soon as the first spoken token arrives,
          // while the model is still writing the rest of the first clause.
          prepare(language) {
            if (stream && !activeLanguage && !signal.aborted) {
              activeLanguage = language;
              stream.prepare(settings(language,true));
            }
          },
          async speak(text, {render, language = 'auto', onPcm}) {
            signal.throwIfAborted();
            const start = performance.now();
            const expressive = render != null && render !== text;
            const fallback = async () => {
              let sent = false;
              const opening = legacyPieces++ === 0 && language === 'auto';
              await legacy(text, {speaker, language, signal, onPcm(pcm) {
                if (signal.aborted || !pcm.length) return;
                if (!sent) {
                  const length = pcm.length;
                  if (opening) pcm = legacyOpening(pcm);
                  report({stage:'ultra-tts-legacy', reason:denied ? 'denied' : !voice ? 'voice' : 'before-audio',
                    language, expressive:false, firstPcmMs:Math.round(performance.now()-start), padRemovedMs:(length-pcm.length)/48});
                }
                sent = true;
                onPcm(pcm);
              }});
              if (!sent) throw Error('Legacy TTS returned no audio');
            };
            if (old) {
              return fallback();
            }
            const config = settings(language, render != null);
            const content = render ?? text;
            let first = true;
            const sink = pcmSink(pcm => {
              if (signal.aborted) return;
              started = true;
              if (first) {
                first = false;
                report({stage:'ultra-tts-seed3', transport, language, expressive,
                  firstPcmMs:Math.round(performance.now()-start)});
              }
              onPcm(pcm);
            });
            try {
              if (stream) {
                if (activeLanguage && activeLanguage !== language) { stream.stop(); stream = connect(); }
                activeLanguage = language;
                await stream.speak(config, content, sink, !started);
              } else {
                await httpSpeech({voice, headers:headers(), config, content, sink, fetchImpl,
                  signal:AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])});
              }
            } catch (error) {
              stream?.stop(error);
              // Never replay partial audio or mix voices halfway through a reply.
              if (signal.aborted || started) throw Error('Seed3 interrupted or incomplete');
              old = true;
              denied ||= /^Seed3 HTTP (401|403)$/u.test(error.message);
              const reason = denied ? 'denied' : error.message === 'Seed3 setup timeout' ? 'setup-timeout' : 'before-audio';
              report({stage:'ultra-tts-fallback', transport, reason, language, requestedExpression:expressive});
              return fallback();
            }
          },
          close() {
            signal.removeEventListener('abort', interrupt);
            stream?.stop();
          },
        };
      }
      return Object.assign(begin,{warm,release});
    },
  };
}
