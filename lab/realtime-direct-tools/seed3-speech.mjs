import {randomUUID} from 'node:crypto';
import {lookup} from 'node:dns';
import {createInterface} from 'node:readline';
import {Readable} from 'node:stream';
import {setImmediate as nextIO} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {SEEDUPLEX_VOICES} from '../seeduplex-realtime-provider.mjs';
import {dialectSettings} from './seed3-expression.mjs';
import {seed3OpusSink} from './seed3-ogg.mjs';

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
// Keep a cold handshake off the critical path. On a connected socket allow
// init -> ready its own round trip. Neither deadline applies after text.
const FIRST_CLAUSE_SETUP_MS = 350;
const FIRST_CLAUSE_READY_MS = 750;
const STANDBY_CHECK_MS = 500;
const OPUS_FINAL_GRACE_MS = 650;
const WARM_RTT_MS = FIRST_CLAUSE_SETUP_MS / 2;
const STALL_CHECK_MS = 2000;
const PONG_GRACE_MS = 1500;
const MAX_PLAYBACK_IDLE_MS = 24000;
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

// Measure provider audio events *before* parsing Ogg and playable PCM after.
// This is clause-local supply, not an estimate of what the phone heard: a
// previous clause may still be queued. At most one summary per slow clause.
function speechSink({transport,opus,report},emit) {
  let lastPacket, lastPcm, until, maxProbeMs, bytes=0, packets=0, payloadBytes=0, maxDecodeMs=0;
  let maxPacketGapMs=0, maxPcmGapMs=0, maxDeficitMs=0, completed=false;
  let lastBody, lineStart, bodyChunks=0, maxBodyGapMs=0, maxJsonlSpanMs=0;
  const decoder=(opus ? seed3OpusSink : pcmSink)(pcm=>{
    const at=performance.now();
    maxDecodeMs=Math.max(maxDecodeMs,at-lastPacket);
    if (lastPcm!=null) {
      maxPcmGapMs=Math.max(maxPcmGapMs,at-lastPcm);
      maxDeficitMs=Math.max(maxDeficitMs,at-until);
    }
    until=Math.max(at,until??at)+pcm.length/48;
    lastPcm=at;
    bytes+=pcm.length;
    emit(pcm);
  });
  return {
    probe(ms) {maxProbeMs=Math.max(maxProbeMs??0,ms);},
    // A 2s interval between parsed events may be 2s of no body data or
    // continuous delivery of one large line. Observe before readline, not
    // TCP: a proxy, fetch and the scheduler can all coalesce body chunks.
    bodyChunk(chunk) {
      if (!chunk.length) return;
      const at=performance.now();
      if (lastBody!=null) maxBodyGapMs=Math.max(maxBodyGapMs,at-lastBody);
      lastBody=at;
      bodyChunks++;
      if (lineStart!=null) maxJsonlSpanMs=Math.max(maxJsonlSpanMs,at-lineStart);
      const lf=chunk.lastIndexOf('\n');
      if (lf>=0) lineStart=lf===chunk.length-1 ? undefined : at;
      else lineStart??=at;
    },
    write(audio) {
      if (typeof audio==='string' && audio) {
        payloadBytes+=Buffer.byteLength(audio,'base64');
        const at=performance.now();
        if (lastPacket!=null) maxPacketGapMs=Math.max(maxPacketGapMs,at-lastPacket);
        lastPacket=at;
        packets++;
      }
      decoder.write(audio);
    },
    get opusComplete() {return opus && decoder.complete() && lineStart==null;},
    finish() {decoder.finish(); completed=true;},
    close() {
      decoder.close?.();
      if (!packets) return;
      const finalWaitMs=performance.now()-lastPacket;
      if (Math.max(maxPacketGapMs,maxPcmGapMs,finalWaitMs,maxDecodeMs,maxBodyGapMs,maxJsonlSpanMs)<STANDBY_CHECK_MS) return;
      report({stage:'ultra-tts-flow',transport,codec:opus?'opus':'pcm',packets,completed,
        ...(bodyChunks ? {bodyChunks,maxBodyGapMs:Math.round(maxBodyGapMs),maxJsonlSpanMs:Math.round(maxJsonlSpanMs)} : {}),
        payloadBytes,maxDecodeMs:Math.round(maxDecodeMs),...(maxProbeMs!=null?{maxProbeMs:Math.round(maxProbeMs)}:{}),
        audioMs:Math.round(bytes/48),maxPacketGapMs:Math.round(maxPacketGapMs),
        maxPcmGapMs:Math.round(maxPcmGapMs),maxDeficitMs:Math.round(maxDeficitMs),
        finalWaitMs:Math.round(finalWaitMs)});
    },
  };
}

// The standby was going to take this clause anyway. Pull its start forward
// without racing the same words, switching mid-clause or delaying first PCM.
// Only the ordered queue can adopt the result. Never send an unclaimed prefix.
function prepareClause(socket,piece,report) {
  const pending=[], timing={};
  let receiver, failure, bytes=0;
  const sink=speechSink({transport:'ws',opus:true,report},pcm=>{
    if (receiver) return receiver(pcm);
    bytes+=pcm.length;
    if (bytes>30*48000) throw Error('Seed3 standby limit');
    pending.push(pcm);
  });
  const done=socket.speak(socket.config,piece.render,sink,{mayFallback:false,timing,onSlow(){}})
    .catch(error=>{failure=error;}).finally(()=>sink.close());
  return {
    matches(text,render) {return !failure && text===piece.text && render===piece.render;},
    async deliver(onPcm) {
      receiver=onPcm;
      for (const pcm of pending) receiver(pcm);
      pending.length=0;
      await done;
      if (failure) throw failure;
    },
  };
}

// JSONL can split a UTF-8 character or PCM sample between packets.
async function httpSpeech({voice, headers, config, content, sink, fetchImpl, signal, timeoutMs, recoverOpusTail}) {
  const idle = new AbortController();
  const timer = setTimeout(() => idle.abort(), timeoutMs);
  try {
    await httpStream({voice, headers, config, content, sink, fetchImpl, recoverOpusTail,
      signal:AbortSignal.any([signal, idle.signal]), timer});
  } finally { clearTimeout(timer); }
}

async function httpStream({voice, headers, config, content, sink, fetchImpl, signal, timer, recoverOpusTail}) {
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
  input.prependListener('data',sink.bodyChunk);
  let tail, stalled=false;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      if (frame.event === 'error') throw rejection(frame);
      if (frame.event === 'audio') {
        sink.write(frame.audio);
        if (frame.audio) timer.refresh();
        // A one-clause HTTP rescue can deliver a complete Ogg stream but
        // stall before the JSON close. Do not lose the rest of the reply
        // to the 10s body watchdog or send a second copy of this clause.
        if (recoverOpusTail && sink.opusComplete && !tail) {
          tail=setTimeout(()=>{stalled=true; lines.close();},OPUS_FINAL_GRACE_MS);
        }
      }
      if (frame.event === 'final' && frame.is_final === true && frame.reason === CLOSED) return sink.finish();
      if (frame.event === 'final' && tail) throw Error('Seed3 unexpected final');
    }
    if (stalled && !signal.aborted && sink.opusComplete) return sink.finish();
    throw Error('Seed3 missing final');
  } finally { clearTimeout(tail); input.off('data',sink.bodyChunk); lines.close(); input.destroy(); }
}

// The same hostname can return many edges. Remember only recent transfer
// delays, never cache DNS answers. Reorder the current OS result without
// changing the hostname, TLS checks or the set of available addresses.
export function seed3Routes(resolve = lookup, now = () => performance.now()) {
  const recent = new Map();
  const cost = address => {
    const result = recent.get(address);
    return result && now() - result.at < 60000 ? result.ms : STANDBY_CHECK_MS;
  };
  return {
    record(address, ms) {
      if (!address) return;
      recent.delete(address);
      recent.set(address,{ms, at:now()});
      if (recent.size > 32) recent.delete(recent.keys().next().value);
    },
    lookup(host, options, done, avoid) {
      resolve(host,{...options, all:true},(error, entries) => {
        if (error) return done(error);
        if (!entries?.length) return done(Error('Seed3 DNS returned no addresses'));
        // Leave dual-stack address selection to Node.
        if (entries.every(e => e.family === entries[0].family)) {
          // Two handshakes can start before either DNS result arrives.
          // Resolve the sibling's address here, not when connect() began.
          const other = avoid?.address;
          // Do not divert a fresh connection away from the only proven
          // fast edge just because a related socket is already there.
          const rank = a => a.address === other && cost(other) >= STANDBY_CHECK_MS ? Infinity : cost(a.address);
          entries = entries.toSorted((a,b) => rank(a) - rank(b));
        }
        if (options.all) return done(null,entries);
        done(null,entries[0].address,entries[0].family);
      });
    },
  };
}

// A gap can be slow synthesis or a broken transport. Probe only a silent
// batch. Any new audio, or the pong for this exact ping, rules out a dead
// link. A responsive server keeps its normal synthesis deadline.
function watchLink(socket, onLost, onProbe) {
  if (!socket.ping) return;
  let tag, deadline, sentAt;
  function answered() {
    clearTimeout(deadline);
    socket.off('pong', pong);
    tag = null;
  }
  function pong(data) {
    if (tag && data?.toString() === tag) {
      onProbe(performance.now()-sentAt);
      answered();
    }
  }
  let idle = setTimeout(check, STALL_CHECK_MS);
  function check() {
    idle = null;
    if (socket.readyState !== WebSocket.OPEN) return;
    tag = randomUUID();
    socket.on('pong', pong);
    deadline = setTimeout(onLost, PONG_GRACE_MS);
    sentAt=performance.now();
    socket.ping(tag);
  }
  return {
    progress() {
      if (tag) answered();
      if (idle) idle.refresh();
      else idle = setTimeout(check, STALL_CHECK_MS);
    },
    close() { clearTimeout(idle); answered(); },
  };
}

// One ordered stream per pronunciation. Connect while Ultra is still
// thinking. A flush completes only the current clause, not the reply.
function socketSpeech({voice, headers, createWebSocket, timeoutMs, openingSetupMs, onDenied, routes, avoid}) {
  const started = performance.now();
  const ready = Promise.withResolvers();
  let address;
  const lookup = (host, options, done) => routes.lookup(host,options,(error, result, family) => {
    avoid = null; // a retained socket must not keep previous streams alive
    if (!error) address = options.all ? result[0]?.address : result;
    done(error,result,family);
  },avoid);
  const socket = createWebSocket('wss://' + HOST + voice + '/streaming-input',
    {headers, handshakeTimeout: timeoutMs, maxPayload: 4 * 1024 * 1024, lookup});
  let state = 'connecting', pending, failure, init, submitted = false;
  let openMs = Infinity, roundTripMs = Infinity, largestGap = 0, initAt;
  let pingAt, observedAt = -Infinity;
  // A ping alone can look fast on a path which stalled on larger TLS
  // records. Budget for TCP, TLS and the upgrade before trusting a warm link.
  const latency = () => Math.max(Number.isFinite(roundTripMs) ? Math.max(roundTripMs, openMs / 4) : openMs,
    pingAt == null ? 0 : performance.now() - pingAt);
  function probe() {
    if (!socket.ping || socket.readyState !== WebSocket.OPEN || pending || pingAt != null ||
        performance.now() - observedAt < 1500) return;
    pingAt = performance.now();
    socket.once('pong', () => {
      const ms = performance.now() - pingAt;
      // An init can have completed since this ping. Keep the slower
      // observation for that handshake, and allow newer probes to recover.
      roundTripMs = observedAt >= pingAt ? Math.max(roundTripMs, ms) : ms;
      observedAt = performance.now();
      pingAt = null;
      if (state !== 'closed' && latency() > WARM_RTT_MS) routes.record(address, 3 * latency());
    });
    socket.ping();
  }
  socket.once('upgrade', response => { address = response.socket?.remoteAddress; });
  const send = event => socket.send(JSON.stringify(event));
  function stop(error) {
    if (state === 'closed') return;
    failure = error;
    if (/^Seed3 HTTP (401|403)$/u.test(error?.message)) onDenied();
    if (error?.message?.endsWith('timeout')) routes.record(address,timeoutMs);
    const connected = socket.readyState === WebSocket.OPEN;
    const initialized = state === 'ready';
    state = 'closed';
    ready.resolve(false);
    if (pending) { pending.reject(error ?? Error('Seed3 stopped')); pending = null; }
    if (connected) {
      if (initialized && submitted) send({event:error ? 'interrupt' : 'close'});
      socket.close();
    } else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
  }
  function pump() {
    if (state === 'open' && init) {
      state = 'initializing';
      initAt = performance.now();
      send({event:'init', ...init});
    } else if (state === 'ready' && pending && !pending.sent) {
      pending.sent = true;
      pending.lastPacket = pending.timing.sentAt = performance.now();
      // Start the empty handshake during a gap. A returning packet may
      // already be the last one before the next clause is ready to send.
      pending.watch = setTimeout(pending.slow, STANDBY_CHECK_MS);
      pending.link = watchLink(socket, () => stop(Object.assign(Error('Seed3 link timeout'),
        {code:'SEED3_LINK_TIMEOUT'})), pending.sink.probe);
      submitted = true;
      send({event:'text', content:pending.content});
      const more = pending.continueText?.();
      if (more) send({event:'text', content:more});
      send({event:'flush'});
    }
  }
  socket.once('open', () => {
    if (state === 'closed') { socket.close(); return; }
    openMs = performance.now() - started;
    state = 'open';
    if (!init) probe();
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
      if (frame.event === 'ready' && state === 'initializing') {
        // Keep the slower of ping and init. A healthy ping can precede
        // a stalled ready, and a quick ready can mask a lossy connection.
        roundTripMs = Math.max(Number.isFinite(roundTripMs) ? roundTripMs : 0, performance.now() - initAt);
        observedAt = performance.now();
        state = 'ready';
        ready.resolve(true);
        pump();
      }
      if (frame.event === 'audio' || frame.event === 'final') {
        if (!pending?.sent) throw Error('Seed3 unexpected frame');
        if (frame.event === 'audio') {
          if (frame.audio) {
            const at = performance.now();
            pending.timing.audioAt ??= at;
            const gap = at - pending.lastPacket;
            largestGap = Math.max(largestGap, gap);
            if (gap > STANDBY_CHECK_MS) pending.slow();
            else pending.watch?.refresh();
            pending.lastPacket = at;
            pending.timer.refresh();
            pending.link?.progress();
          }
          pending.sink.write(frame.audio);
        } else {
          if (frame.is_final !== true || frame.reason !== FLUSHED) throw Error('Seed3 unexpected final');
          pending.sink.finish();
          routes.record(address, largestGap);
          pending.resolve();
          pending = null;
        }
      }
    } catch { stop(Error('Seed3 invalid stream')); }
  });
  return {
    get closed() { return state === 'closed'; },
    get address() { return address; },
    probe,
    get initialized() { return state === 'ready'; },
    get config() { return init; },
    handoffDelay(standby) {
      if (!standby?.initialized) return Infinity;
      // Keep the existing route score: a cold path must be faster than
      // the current one; a warm path can cover a gap of four RTTs.
      const rtt=standby.latency;
      if (rtt > FIRST_CLAUSE_SETUP_MS && rtt >= latency()) return Infinity;
      const threshold=rtt<=WARM_RTT_MS ? 0 : 4*rtt;
      if (largestGap>STANDBY_CHECK_MS && largestGap>=threshold) return 0;
      // During a drought the next packet cannot tell us when to switch.
      if (!pending?.sent) return Infinity;
      const gap=performance.now()-pending.lastPacket;
      return Math.max(0,Math.ceil(Math.max(STANDBY_CHECK_MS+1,threshold)-gap));
    },
    ready:ready.promise,
    get reusable() {
      return state === 'ready' && init.enable_inline_tag && submitted && !pending && largestGap < STANDBY_CHECK_MS &&
        performance.now() - started < 60000;
    },
    get latency() { return latency(); },
    // A measured cross-region connection can still initialize within the
    // first-clause budget. Let the new probe run before retiring it.
    get responsive() {
      // Keep the handshake cost in primary selection. It is already paid
      // for an open backup, so only its measured RTT and probe age matter.
      return state === 'open' && roundTripMs <= FIRST_CLAUSE_SETUP_MS &&
        (pingAt == null || performance.now() - pingAt <= FIRST_CLAUSE_SETUP_MS);
    },
    get stale() {
      // Do not throw away the only initialized path while waiting for
      // a confirmation. A normal cross-region RTT can exceed WARM_RTT_MS.
      return state === 'closed' || (state !== 'ready' &&
        performance.now()-started >= 2 * STANDBY_CHECK_MS && latency() > WARM_RTT_MS);
    },
    prepare(config) { init ??= config; pump(); },
    async speak(config, content, sink, {mayFallback, onSlow, continueText, timing}) {
      if (state === 'closed') throw failure ?? Error('Seed3 closed');
      if (pending) throw Error('Seed3 overlap');
      const done = Promise.withResolvers();
      init ??= config;
      // A long but active stream is not a stall. The independent setup
      // deadlines only bound time before the first submission.
      const timer = setTimeout(() => stop(Error('Seed3 timeout')), timeoutMs);
      const request = {...done, content, sink, timer, continueText, timing, slow() {
        if (pending !== request || !request.watch) return;
        clearTimeout(request.watch);
        request.watch = null;
        onSlow();
      }};
      pending = request;
      const cold = mayFallback && state === 'connecting' ? setTimeout(() => {
        if (state === 'connecting') stop(Error('Seed3 setup timeout'));
      }, openingSetupMs) : null;
      const ready = mayFallback && state !== 'ready' ? setTimeout(() => {
        if (pending && !pending.sent) stop(Error('Seed3 setup timeout'));
      }, FIRST_CLAUSE_READY_MS) : null;
      try { pump(); await done.promise; } finally {
        clearTimeout(timer); clearTimeout(cold); clearTimeout(ready); clearTimeout(request.watch);
        request.link?.close();
      }
    },
    stop,
  };
}

// If neither warm path was healthy, choose the first actual provider ready.
// Both connections contain only a voice configuration. Exactly one is ever
// given text, and only that session may supply context for the next clause.
async function firstReady(a,b) {
  let timer;
  const deadline = new Promise((_,reject) => {
    timer = setTimeout(() => reject(Error('Seed3 setup timeout')), FIRST_CLAUSE_READY_MS);
  });
  const first = Promise.any([a,b].map(async socket => {
    if (!await socket.ready || socket.closed) throw Error('Seed3 unavailable');
    return socket;
  }));
  try { return await Promise.race([first,deadline]); }
  finally { clearTimeout(timer); }
}

export function createSeed3Speech({apiKey, transport, retryHttp = false, recoverOpusTail = false, shareStandby = false, opus = true, timeoutMs = 10000, openingRetryMs = timeoutMs, openingSetupMs = FIRST_CLAUSE_SETUP_MS, fetchImpl = fetch,
  createWebSocket = (url, options) => new WebSocket(url, options)} = {}) {
  if (!apiKey || !['ws','http'].includes(transport)) return null;
  // May share more of the *same* 750ms ready budget with the TCP
  // handshake where opening a second transport is slower. Do not change
  // standby scoring or start a second synthesis as a race.
  openingSetupMs=Number.isFinite(openingSetupMs) && openingSetupMs>0 ?
    Math.min(openingSetupMs,FIRST_CLAUSE_READY_MS) : FIRST_CLAUSE_SETUP_MS;
  const routes = seed3Routes();
  return {
    forVoice(speaker, legacy, report = () => {}) {
      const voice = VOICES.get(speaker);
      // Keep a denied project off the critical path for the rest of this call.
      let denied = false, spare, alternate, expiry, retry, retained, idle;
      const pauseMs = Math.min(timeoutMs, 8000);
      // A completed stream can stay with the same caller for a short pause.
      // It never joins the empty standby pool, even after a language change.
      const withdraw = () => {
        const previous = retained;
        clearTimeout(idle);
        retained = null;
        return previous;
      };
      const discard = () => withdraw()?.stream.stop();
      const headers = () => ({'X-Api-Key':apiKey, 'X-Request-Id':randomUUID()});
      const connect = avoid => socketSpeech({voice, headers:headers(), createWebSocket, timeoutMs, openingSetupMs, routes, avoid,
        onDenied:()=>{ denied = true; }});
      const take = () => {
        clearTimeout(expiry);
        clearTimeout(retry);
        const pool = [spare,alternate].filter(s => s && !s.closed);
        spare = alternate = null;
        return pool.sort((a,b) => a.latency - b.latency);
      };
      const release = () => { discard(); for (const socket of take()) socket.stop(); };
      // A warm socket has no transcript or voice context. At call startup
      // a greeting can arrive before the slow-setup timer has fired.
      const warm = ({opening = false, speaking = false, playbackMs = 0, forecast = false} = {}) => {
        if (!voice || denied || transport !== 'ws') return;
        // A long input can outlive the first warm transport, and another
        // turn may have taken it already. Cover that gap as the model
        // starts its draft. No pronunciation, session or text is bound.
        // Never displace a warm path or renew its lifetime on every edit.
        if (forecast) {
          if (!shareStandby || (spare && !spare.closed) || (alternate && !alternate.closed)) return;
          clearTimeout(retry);
          alternate=null;
          spare=connect();
          clearTimeout(expiry);
          expiry=setTimeout(() => {
            if (spare) spare.stop();
            spare=null;
          },timeoutMs);
          expiry.unref?.();
          return;
        }
        if (retained?.stream.closed) discard();
        if (spare?.closed) spare = null;
        if (alternate?.closed) alternate = null;
        if (!spare && alternate) { spare = alternate; alternate = null; }
        if (!spare) {
          spare = connect();
          clearTimeout(retry);
          retry = setTimeout(() => {
            if (!denied && !alternate && !retained && spare.latency > WARM_RTT_MS) alternate = connect(spare);
          }, STANDBY_CHECK_MS);
          retry.unref?.();
        }
        if (speaking) {
          // Playback can leave a socket idle for seconds. Recheck idle
          // links during ASR, without delaying text or pinging active audio.
          retained?.stream.probe();
          spare.probe();
          alternate?.probe();
        }
        if ((opening || speaking) && !retained) {
          // A short question can end while both handshakes are still stuck.
          // Check once more while hearing the caller. Always keep the better
          // path, with at most two concurrent connections, neither with text.
          const refresh = () => {
            if (denied || !spare) return;
            // If both were responsive, keep the second pronunciation path.
            // An unanswered probe ages past the budget by the next refresh.
            if (alternate && (alternate.closed || spare.closed ||
                (spare.stale && alternate.stale && !(spare.responsive && alternate.responsive)))) {
              if (spare.closed || (!alternate.closed && alternate.latency < spare.latency)) [spare,alternate] = [alternate,spare];
              alternate.stop();
              alternate = null;
            }
            alternate ??= connect(spare.latency > WARM_RTT_MS ? spare : null);
          };
          clearTimeout(retry);
          refresh();
          retry = setTimeout(refresh, 2 * STANDBY_CHECK_MS);
          retry.unref?.();
        }
        // Count the caller's pause from playout, not the last server packet.
        // Foreign speech may have no partial to warm a replacement before
        // the final arrives. Bound both timers even without a playback stop.
        const tail = Math.min(MAX_PLAYBACK_IDLE_MS, Math.max(0, playbackMs) + pauseMs);
        if (retained && tail > pauseMs) {
          clearTimeout(idle);
          idle = setTimeout(discard,tail);
          idle.unref?.();
        }
        clearTimeout(expiry);
        expiry = setTimeout(release, Math.max(timeoutMs,tail));
        expiry.unref?.();
      };
      // Japanese and Chinese can have identical written forms. Seed 3
      // sometimes reads even explicitly Japanese Kanji as Mandarin.
      // Use only the voice language selected by Ultra, never user text.
      const settingsFor = language => language==='ja'
        ? {voice_settings:{instructions:['日本語の発音で自然に話してください。']}}
        : dialectSettings(language);
      const baseSettings = (id, language, inline) => ({model_id:'doubao-seed-tts-3.0', session_id:id, language_code:language,
        output_format:opus ? {format:'ogg_opus',sample_rate:48000,bit_rate:64000} : {format:'pcm',sample_rate:24000},
        enable_inline_tag:inline, ...settingsFor(language)});
      // A speculative answer can already be waiting when ASR confirms the
      // turn. Prepare auto during the draft. Reserve one unbound socket for
      // a different language. The draft itself must never reach the vendor.
      function prime() {
        if (retained || denied || !spare || !alternate || spare.closed || alternate.closed ||
            spare.config || alternate.config) return;
        // An early guess must not bind the only fast path. When both are
        // healthy the better one remains free for an explicit language.
        if (Math.max(spare.latency, alternate.latency) > WARM_RTT_MS) return;
        const second = spare.latency >= alternate.latency ? spare : alternate;
        second.prepare(baseSettings(randomUUID(),'auto',true));
      }
      function begin({signal, canContinue, hasQueuedSwitch, speechRate = 0, preview = false, handoff = false}) {
        // Lesson pacing is fixed for the reply. Seed 2 receives a percentage
        // change and Seed 3 receives a multiplier in the voice settings.
        const settings = (session,language,inline,soft=false) => {
          const config = baseSettings(session,language,inline);
          if (soft) {
            // Soft is voiced, unlike the inline whisper effect. These are
            // fixed adapter instructions, never arbitrary model text.
            const voice = config.voice_settings ?? {};
            config.voice_settings = {...voice, volume:0.78, speed:0.94,
              instructions:[...(voice.instructions ?? []),'用温柔放松的轻声自然地说，保持清晰的正常嗓音']};
          }
          if (speechRate) config.voice_settings = {...config.voice_settings, speed:1 + speechRate / 100};
          return config;
        };
        let previous = withdraw();
        if (previous && (speechRate || denied || !previous.stream.reusable || !canContinue?.())) {
          previous.stream.stop();
          previous = null;
        }

        let closed = false, old = !voice || denied, httpOnly = false, started = false, activeLanguage, activeSoft=false, switching = false, legacyPieces = 0;
        const pool = take().filter(socket => {
          if (!speechRate || !socket.config) return true;
          socket.stop();
          return false;
        });
        // A primed socket is bound to one pronunciation. Never let it be
        // mistaken for the general-purpose reserve after a latency reorder.
        if (pool[1]?.config) {
          if (pool[1].latency > FIRST_CLAUSE_SETUP_MS && pool[0].latency <= WARM_RTT_MS) pool.pop().stop();
          else pool.reverse();
        }
        // A recently stalled idle connection can cost much more than
        // starting a new context. Only switch if there is a verified spare.
        if (previous && previous.stream.latency > FIRST_CLAUSE_SETUP_MS && pool[0]?.latency <= WARM_RTT_MS) {
          previous.stream.stop();
          previous = null;
        }
        let stream = !old && transport === 'ws' ? previous?.stream ?? pool.shift() ?? connect() : null;
        let reserve = stream ? pool.shift() : null;
        for (const s of pool) s.stop();
        let id = previous?.id ?? stream?.config?.session_id ?? randomUUID();
        let anticipated = previous?.language ?? stream?.config?.language_code, competing, otherId, backupId, prepared, reconsider;
        function cancelNext() {
          if (!prepared) return;
          reserve.stop(Error('Seed3 standby cancelled'));
          prepared=reserve=backupId=null;
        }
        const stop = error => { cancelNext(); competing?.stop(); reserve?.stop(); stream?.stop(error); };
        const interrupt = () => {
          // A second voice can replace a draft while its new warm pool
          // is still connecting. Keep a *transport* ready, never a prior
          // session. Only swap a cold slot; don't repopulate a released
          // pool, extend the timer, or open another connection.
          if (shareStandby && !closed && !denied && !started && !activeLanguage &&
              !retained && !speechRate && reserve && !reserve.closed && !reserve.config &&
              (reserve.responsive || reserve.latency <= FIRST_CLAUSE_SETUP_MS)) {
            const cold = s => s && !s.config && !s.closed && !Number.isFinite(s.latency);
            if (cold(alternate)) [reserve,alternate] = [alternate,reserve];
            else if (cold(spare)) [reserve,spare] = [spare,reserve];
          }
          stop(Error('Seed3 interrupted'));
        };
        function changePronunciation(language, inline, soft=false) {
          stream.stop();
          // A reserve prepared from the caller's language is still only
          // a prediction. A third language or a script must get a fresh init.
          if (reserve?.config && (soft || !inline || reserve.config.language_code !== language)) reserve.stop();
          stream = reserve && !reserve.closed ? reserve : connect();
          reserve = !stream.initialized && stream.latency > WARM_RTT_MS ? connect(stream) : null;
          id = stream.config?.session_id ?? randomUUID();
          anticipated = previous = null;
        }
        function select(language,inline,soft=false) {
          if (!stream || activeLanguage || denied) return;
          if (anticipated && (soft || language !== anticipated || !inline || stream.closed)) {
            changePronunciation(language,inline,soft);
          } else if (reserve?.config) {
            // Ultra kept the original pronunciation. Do not race a bound
            // alternate against a stream in another language.
            reserve.stop();
            reserve = null;
          } else if (!anticipated && reserve && !reserve.closed && (stream.closed || reserve.latency < stream.latency)) {
            [stream,reserve] = [reserve,stream];
          }
          activeLanguage = language;
          activeSoft = soft;
          const config = settings(id,language,inline,soft);
          stream.prepare(config);
          if (!stream.initialized && stream.latency > WARM_RTT_MS && reserve && !reserve.closed) {
            competing = reserve;
            otherId = randomUUID();
            competing.prepare({...config, session_id:otherId});
            reserve = null;
          } else if (handoff && shareStandby && !preview && !speechRate && inline && !stream.initialized &&
                     reserve && !reserve.closed && !reserve.config && reserve.latency <= FIRST_CLAUSE_SETUP_MS) {
            // A switch from a long reply cannot inherit its pronunciation
            // session. A quick pong, however, can hide a stalled init. Keep
            // the already-open, unbound spare until the first actual clause.
            competing=reserve;
            otherId=randomUUID();
            reserve=null;
          } else if (shareStandby && preview && !canContinue && !spare && !alternate && !retained &&
                     reserve && !reserve.closed && !reserve.config && reserve.latency<=FIRST_CLAUSE_SETUP_MS) {
            // A partial can be revised milliseconds after we say a draft.
            // Save only its unused, open companion for the final reply.
            // No init, submitted text, decoder, pronunciation or abort
            // signal crosses replies, even if the draft is cancelled.
            spare=reserve;
            reserve=null;
            clearTimeout(expiry);
            expiry=setTimeout(release,timeoutMs);
            expiry.unref?.();
            report({stage:'ultra-tts-standby',reason:'draft-reserve'});
          } else if (reserve && (!canContinue?.() || !inline || reserve.latency > FIRST_CLAUSE_SETUP_MS)) {
            reserve.stop();
            reserve = null;
          }
        }
        function warmSwitch() {
          // Never add a third socket during a ready race. Revisit the
          // switch as soon as its loser has closed. Keep init and text on
          // the ordered path after the previous flush.
          switching = true;
          if (competing || prepared) return;
          if (backupId) { reserve.stop(); reserve = null; backupId = null; }
          if (!reserve || reserve.closed) reserve = connect();
        }
        signal.addEventListener('abort', interrupt, {once:true});
        return {
          serial:!old, cancelNext,
          queued() {reconsider?.();},
          // A pronunciation hint can start init while Ultra is thinking.
          // It never selects the actual voice language or submits text.
          // During an overlap the ordered queue is created first, but
          // the preview submits the first clause. Keep ONE unbound
          // transport available to it while Ultra writes. Do not submit
          // a forecast, transfer an initialized session or race content.
          offerPreview() {
            if (!shareStandby || preview || closed || old || started || denied || signal.aborted ||
                speechRate || !stream || stream.closed || activeLanguage || competing ||
                spare || alternate || retained || reserve?.config || switching) return;
            const existing=reserve && !reserve.closed;
            spare=existing ? reserve : connect(stream);
            reserve=null;
            clearTimeout(expiry);
            expiry=setTimeout(release,timeoutMs);
            expiry.unref?.();
            report({stage:'ultra-tts-standby',reason:existing?'offer-preview':'warm-preview'});
          },
          anticipate(language) {
            if (closed || denied || activeLanguage || signal.aborted) return;
            // The writer can choose a third pronunciation or leave a
            // foreign-language reply on auto. Do not leave both connections
            // pinned to different explicit languages until the first word.
            if (anticipated && anticipated !== language) {
              if (reserve && !reserve.closed && reserve.latency <= FIRST_CLAUSE_SETUP_MS) {
                if (anticipated === 'auto' || language === 'auto') {
                  reserve.prepare(settings(randomUUID(),language,true));
                } else {
                  stream.stop();
                  previous = null;
                  stream = reserve;
                  reserve = connect();
                  anticipated = language;
                  id = randomUUID();
                  stream.prepare(settings(id,language,true));
                }
                return;
              }
              changePronunciation();
              if (!reserve) reserve = connect(stream);
              // Even if both transports are connecting, let one send init
              // right on open instead of paying the RTT after the first word.
            }
            // Never tie up the only live socket with an estimate. A model
            // can deliberately switch languages or let the vendor detect it.
            if (!stream || stream.closed || !reserve || reserve.closed || anticipated) return;
            // Leave a uniquely healthy path available for a language switch.
            // If neither is healthy, overlap the first init RTT with writing.
            if (stream.latency <= WARM_RTT_MS && reserve.latency > WARM_RTT_MS) {
              // An already-open reserve can still take the forecast while
              // the healthy transport remains available for a change.
              if (reserve.latency > FIRST_CLAUSE_SETUP_MS) return;
              [stream,reserve] = [reserve,stream];
            }
            anticipated = language;
            stream.prepare(settings(id,language,true));
          },
          prepare(language,soft=false) {
            if (closed || old || signal.aborted || denied || !stream) return;
            if (activeLanguage && (language !== activeLanguage || soft!==activeSoft)) warmSwitch();
            else select(language,true,soft);
          },
          async speak(text, {render, language = 'auto', soft=false, onPcm, takeNext, peekNext}) {
            signal.throwIfAborted();
            if (closed) throw Error('Seed3 session closed');
            const start = performance.now();
            let expressive = soft || (render != null && render !== text), joined = false;
            const fallback = async () => {
              let sent = false;
              const opening = legacyPieces++ === 0 && language === 'auto';
              await legacy(text, {speaker, speechRate, language, signal, onPcm(pcm) {
                if (signal.aborted || !pcm.length) return;
                if (!sent) {
                  const length = pcm.length;
                  if (opening) pcm = legacyOpening(pcm);
                  report({stage:'ultra-tts-legacy', codec:'pcm', reason:denied ? 'denied' : !voice ? 'voice' : 'before-audio',
                    language, expressive:false, firstPcmMs:Math.round(performance.now()-start), padRemovedMs:(length-pcm.length)/48});
                }
                sent = true;
                onPcm(pcm);
              }});
              if (!sent) throw Error('Legacy TTS returned no audio');
            };
            if (!old && denied && !started) {
              old = true;
              stop();
              report({stage:'ultra-tts-fallback', transport, reason:'denied', language, requestedExpression:expressive});
            }
            // A slow WS handshake must not erase an explicit language or
            // expression. Use an independent v3 context, never replay PCM.
            const retry = async () => {
              const first = !started;
              let emitted = false;
              // A lost WS setup has already consumed its own deadline. Bound
              // the *silent* HTTP retry separately. After the first sample
              // only the ordinary stream timeout applies. Never splice two
              // voices or allow a late response after abort.
              const retryDeadline = new AbortController();
              const limit = first && openingRetryMs>0 && openingRetryMs<timeoutMs ?
                setTimeout(()=>retryDeadline.abort(),openingRetryMs) : undefined;
              const retrySignal = limit ? AbortSignal.any([signal,retryDeadline.signal]) : signal;
              // The recovery path is most likely to run on a congested link.
              // Use the same format and decoder as direct HTTP and WS. Each
              // request owns its own Ogg sequence, pre-skip and final trim.
              const sink=speechSink({transport:'http',opus,report},pcm=>{
                if (retrySignal.aborted) return;
                if (!emitted) clearTimeout(limit);
                if (!emitted) report({stage:'ultra-tts-seed3',transport:'http',codec:opus?'opus':'pcm',language,expressive,
                  firstPcmMs:Math.round(performance.now()-start)});
                emitted = started = true;
                onPcm(pcm);
              });
              const config=settings(randomUUID(),language,render!=null,soft);
              try {
                await httpSpeech({voice,headers:headers(),config,content:render??text,sink,fetchImpl,signal:retrySignal,timeoutMs,recoverOpusTail});
                retrySignal.throwIfAborted();
              } catch (error) {
                if (signal.aborted || !first || emitted) throw error;
                httpOnly = false;
                if (retryDeadline.signal.aborted) report({stage:'ultra-tts-silent-retry',
                  language, ms:Math.round(performance.now()-start)});
                return fallback();
              } finally { clearTimeout(limit); sink.close(); }
            };
            if (httpOnly) return retry();
            if (old) return fallback();
            select(language, render != null,soft);
            const content = render ?? text;
            let first = true;
            const timing = {};
            // Only elapsed durations leave the adapter. Separating an empty
            // handshake from text-to-audio includes transport in both phases.
            const elapsed = () => ({
              ...(timing.handoffReady && {handoffReady:timing.handoffReady}),
              ...(timing.sentAt == null ? {} : {setupMs:Math.round(timing.sentAt - start)}),
              ...(timing.audioAt == null ? {} : {textToAudioMs:Math.round(timing.audioAt - timing.sentAt)}),
            });
            let sink, recheck, prefetched=false, active=true;
            // At ready the caller may still be deciding, or a slow spare
            // may not yet be worth using. Re-evaluate as the gap grows and
            // the queue releases text; never poll or hold up the main path.
            const tryPrepareNext = () => {
              clearTimeout(recheck);
              if (!active || !backupId || prepared || closed || denied || signal.aborted || first || switching) return;
              const piece=peekNext();
              if (!piece?.render || piece.language!==language || Boolean(piece.soft)!==soft) return;
              const delay=stream.handoffDelay(reserve);
              if (delay===0) prepared=prepareClause(reserve,piece,report);
              else if (delay<timeoutMs) recheck=setTimeout(tryPrepareNext,delay);
            };
            const mayPrepare=shareStandby && opus && peekNext && !preview && render!=null && !takeNext;
            const receive = pcm => {
              if (signal.aborted) return;
              started = true;
              if (first) {
                first = false;
                report({stage:'ultra-tts-seed3', transport, codec:opus?'opus':'pcm', language, expressive, joined,
                  ...(prefetched?{prefetched:true}:elapsed()),
                  firstPcmMs:Math.round(performance.now()-start)});
              }
              onPcm(pcm);
              if (mayPrepare && backupId && !prepared) queueMicrotask(tryPrepareNext);
            };
            try {
              if (prepared) {
                const ready=prepared;
                if (language===activeLanguage && soft===activeSoft && ready.matches(text,render)) {
                  prepared=null;
                  stream.stop();
                  stream=reserve;
                  id=backupId;
                  reserve=backupId=null;
                  if (switching) warmSwitch();
                  prefetched=true;
                  return await ready.deliver(receive);
                }
                cancelNext();
              }
              sink=speechSink({transport,opus,report},receive);
              if (competing) {
                const primary=stream, backup=competing;
                let watcher;
                const prepareSpare=()=>{
                  clearTimeout(watcher);
                  if (primary.initialized || backup.closed ||
                      backup.config || competing!==backup) return;
                  if (denied || signal.aborted || closed) {backup.stop();return;}
                  timing.handoffReady='waiting';
                  try { backup.prepare({...primary.config,session_id:otherId}); }
                  catch { backup.stop(); }
                };
                if (!backup.config && !primary.initialized) {
                  watcher=setTimeout(prepareSpare,WARM_RTT_MS);
                  void primary.ready.then(ready=>{if (!ready) prepareSpare();});
                }
                // Same ready deadline. Only the winner ever gets text.
                let winner;
                try { winner=await firstReady(primary,backup); }
                finally { clearTimeout(watcher); }
                signal.throwIfAborted();
                if (timing.handoffReady) timing.handoffReady=winner===primary?'primary':'spare';
                if (winner === competing) { stream.stop(); stream = winner; id = otherId; }
                else competing.stop();
                competing = null;
              }
              const config = settings(id,language, render != null,soft);
              if (stream) {
                const changing = activeLanguage !== language || soft!==activeSoft;
                activeSoft = soft;
                if (changing) switching = false;
                if (changing || stream.closed || stream.handoffDelay(reserve)===0) {
                  // Never retire a working stream in favour of an unconfirmed
                  // backup. Switching pronunciation requires a fresh init.
                  if (changing && backupId) { reserve.stop(); reserve = null; }
                  stream.stop();
                  if (reserve && !reserve.closed) {
                    stream = reserve;
                    if (backupId) config.session_id = id = backupId;
                  } else stream = connect();
                  reserve = backupId = null;
                }
                activeLanguage = language;
                // The first spare was just consumed. Ultra may have finished
                // writing the entire reply, so no further prepare() will run.
                if (!denied && (switching || (changing && hasQueuedSwitch?.(language)))) warmSwitch();
                // Use a single flush for a short opening and its already
                // available continuation. Keep separate text events, so Seed
                // can start speaking at the first cut. Give the current IO
                // cycle a chance to finish; never wait for another delta.
                const short = text.length <= (/\p{Script=Han}/u.test(text) ? 12 : 35);
                const continueText = takeNext && short ? () => {
                  const more = takeNext();
                  if (!more) return;
                  expressive ||= more.render !== more.text.slice(text.length);
                  text = more.text; // clean fallback before the first sample
                  joined = true;
                  return more.render;
                } : undefined;
                if (continueText && stream.initialized) await nextIO(undefined,{signal});
                const onSlow = () => {
                  if (denied || signal.aborted || backupId || switching) return;
                  // The provider can reject concurrent init on one context.
                  // Validate an independent session. A stalled *audible*
                  // clause may overlap one already-written successor, but
                  // only after a positive ready on a better route.
                  backupId = randomUUID();
                  if (!reserve || reserve.closed) reserve = connect(stream);
                  reserve.prepare({...config, session_id:backupId});
                  if (mayPrepare) {
                    reconsider=tryPrepareNext;
                    void reserve.ready.then(tryPrepareNext);
                  }
                };
                await stream.speak(config, content, sink, {mayFallback:!started, onSlow, continueText, timing});
              } else {
                await httpSpeech({voice, headers:headers(), config, content, sink, fetchImpl,
                  signal, timeoutMs});
              }
            } catch (error) {
              stop(error);
              // A completed flush belongs to the preceding clause. Recover
              // only a new, still silent clause, using the identical v3 voice.
              // Never replay a sample or switch to v2 mid-reply.
              const lost = error.code === 'SEED3_LINK_TIMEOUT';
              if (signal.aborted || !first) {
                if (lost) throw error;
                throw Error('Seed3 interrupted or incomplete');
              }
              denied ||= /^Seed3 HTTP (401|403)$/u.test(error.message);
              const canRetry = retryHttp && transport==='ws' && !joined && !denied &&
                (opus || started || language!=='auto' || expressive);
              if (started && !canRetry) throw error;
              old = true;
              const reason = denied ? 'denied' : lost ? 'link-timeout' :
                error.message === 'Seed3 setup timeout' ? 'setup-timeout' : 'before-audio';
              report({stage:'ultra-tts-fallback', transport, reason, language, requestedExpression:expressive,
                ...elapsed(), fallbackMs:Math.round(performance.now()-start)});
              if (canRetry) {
                httpOnly = true;
                return retry();
              }
              return fallback();
            } finally { active=false; reconsider=null; clearTimeout(recheck); sink?.close(); }
          },
          close() {
            // The model can keep writing after an audible stream fails.
            // No later delta may open an unowned standby for this reply.
            if (closed) return;
            closed = true;
            signal.removeEventListener('abort', interrupt);
            if (started && !activeSoft && !speechRate && !old && !denied && !signal.aborted && stream?.reusable && canContinue?.()) {
              release();
              retained = {stream, id, language:activeLanguage};
              stream = null;
              // Reuse an unbound standby across a short caller pause. This
              // avoids a new TCP/TLS handshake each turn. A prepared backup
              // is tied to its pronunciation and can never enter this pool.
              if (reserve && !reserve.closed && !reserve.config && reserve.latency <= FIRST_CLAUSE_SETUP_MS) {
                spare = reserve;
                reserve = null;
                expiry = setTimeout(release,timeoutMs);
                expiry.unref?.();
              }
              idle = setTimeout(discard, pauseMs);
              idle.unref?.();
            }
            stop();
          },
        };
      }
      return Object.assign(begin,{warm,prime,discard,release});
    },
  };
}
