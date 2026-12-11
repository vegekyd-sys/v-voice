/**
 * The caller's line in a noisy place (a taxi with the radio and the navigation on, 12-11 call 16450357): the voice
 * service's recognizer takes the noise for someone speaking, opens a caller turn every second or so and recognises
 * scraps of a few words each. It stops whatever V is making as each such turn ends, to answer it, and answers it
 * with nothing before the next one comes. V says nothing at all for as long as the noise lasts: the 12-11 lesson was
 * never heard, 30 scraps in 73 s, until the service failed and the call was reconnected. The service has no setting
 * for this (raw API, 12-11: turn_detection options are ignored; muting the input as V's speech is made cancels it).
 *
 * So the line is gated before it reaches the service, only while such a storm is on: frames well below the caller's
 * own voice (learned from what the caller said earlier in this call) are replaced by a faint hiss, so the noise no
 * longer makes turns and the caller's own words still do. Nothing changes on a quiet line. Turning them down is not
 * enough: the service's recognizer evens out the level, and radio 30 dB down was still recognised word for word
 * (synthetic call e0caf00f, 12-11: every frame gated, three radio sentences recognised, each stopping V again).
 *
 * - A storm: STORM_TURNS caller turns recognised within STORM_WINDOW_MS with no audio of V's in between (V answers a
 *   real caller long before four of their sentences go by).
 *   Or V held back: V has something to say (a lesson the service stopped, a reply that says nothing) while caller turns
 *   keep opening, and BLOCKED_MS of what is "speaking" in them is well below the caller's own voice (a radio that never
 *   pauses long enough for the turn to end: synthetic taxi call 2d480c3a of 12-11, the lesson never heard for 20 s).
 * - The caller's voice: the loud end (CALLER_PERCENTILE) of the frames of each turn recognised with a few words
 *   (CALLER_MIN_CHARS) and answered by V, outside a storm (scraps of noise go unanswered, so a loud radio's scraps
 *   before the storm is noticed never pass for the caller); the loudest of the last few such turns. Not their median:
 *   the service answers some of the radio too, as if the caller had said it, and with three such turns of five the
 *   median was the radio's level (synthetic calls 020828a2, dc863ea0 of 12-11: 66–68 dB for a caller at 74). The
 *   caller is the nearest voice to the phone; a turn's level is its loud end, so one click does not count.
 * - The gate passes a frame at or above the threshold, and the HANG_MS after it (the quieter syllables between).
 *   Threshold: the caller's voice less CALLER_MARGIN_DB; with no voice of the caller's known yet, the noise (the
 *   median frame of the last NOISE_WINDOW_MS) plus NOISE_MARGIN_DB.
 * - Never on a quiet line (by the same measure that ends a storm, below): there nothing but the caller holds V back,
 *   however softly they speak.
 * - The storm is over once the line itself is quiet again: the noise at least QUIET_BELOW_DB under the threshold for
 *   QUIET_MS (the gate measures the line before gating, so it hears the noise go).
 * - In a storm a recognised turn is noise when nothing of it passed the gate for PASSED_RUN_MS on end: its answer is
 *   dropped. The caller's words pass as one run, even inside the radio (e0caf00f: 「现在几点了」 in a turn that was
 *   mostly radio); a peak of the radio passes for a moment. A turn is measured from LOOKBACK_MS before the service
 *   said it opened: it says so a second or so after the sound (7c58e296: a question measured from its last syllable).
 * The hiss is never exact zeros: the service takes a line of exact zeros for a fault.
 */
const STORM_TURNS = 4, STORM_WINDOW_MS = 12_000, BLOCKED_MS = 2_000;
const CALLER_MIN_CHARS = 4, CALLER_PERCENTILE = 0.8, CALLER_TURNS = 6, CALLER_MARGIN_DB = 6;
const NOISE_WINDOW_MS = 6_000, NOISE_MARGIN_DB = 10, QUIET_BELOW_DB = 12, QUIET_MS = 8_000;
const HANG_MS = 200, OPEN_FRAMES = 3, HISS = 12, PASSED_RUN_MS = 400, LOOKBACK_MS = 1_000, FRAME_MS = 20;

/** dB (re one LSB) of a PCM16LE frame. */
export function frameLevel(pcm) {
  let energy = 0;
  const n = Math.floor(pcm.length / 2);
  for (let i = 0; i < n; i++) energy += pcm.readInt16LE(i * 2) ** 2;
  return 10 * Math.log10(energy / Math.max(1, n) + 1e-9);
}

const percentile = (values, p) => { if (!values.length) return null; const s = [...values].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const round = value => value == null ? null : Math.round(value * 10) / 10;

export function createNoiseStormGate({ now = Date.now, onChange = () => {}, sampleRate = 16_000 } = {}) {
  const frameBytes = sampleRate / 1000 * FRAME_MS * 2;
  let held = Buffer.alloc(0), meter = Buffer.alloc(0); // a storm's part of a frame not yet sent; the part not yet measured
  const levels = []; // [at, dB] of the line before gating, the last NOISE_WINDOW_MS
  let turn = null; // the caller turn open now: {levels, run, longest} (in a storm, the frames passed on end)
  const recent = []; // [at, dB, passed] of the last LOOKBACK_MS: a turn begins a little before the service says so
  const caller = []; // the caller's voice, per turn
  let unanswered = null; // the level of the last turn recognised with words, until V answers it
  let silentTurns = []; // when caller turns were recognised since V's audio last came
  let storm = null; // {since, quietSince, frames, gated}
  let heldBack = null; // the levels heard in caller turns since V was first held back, until V's audio comes again
  let openUntil = 0, loudRun = 0, seed = 1;
  const callerDb = () => caller.length ? Math.max(...caller) : null;
  const noiseDb = () => percentile(levels.map(([, db]) => db), 0.5);
  const threshold = () => { const voice = callerDb(); if (voice != null) return voice - CALLER_MARGIN_DB; const noise = noiseDb(); return noise == null ? null : noise + NOISE_MARGIN_DB; };
  const state = () => ({ storm: Boolean(storm), callerDb: round(callerDb()), noiseDb: round(noiseDb()), thresholdDb: round(threshold()),
    ...(storm ? { gatedPct: storm.frames ? Math.round(storm.gated / storm.frames * 100) : 0, sinceMs: now() - storm.since } : {}) });
  // A line that is quiet by the gate's own measure (the one that ends a storm) has no noise to gate: whatever holds V
  // back there is the caller (12-11 TV test 3e940b1d: a soft sentence of the caller's own, 39 dB on a 32 dB line, was
  // dropped as noise). Said once until V's audio comes, for the log.
  const quietLine = () => { const limit = threshold(), noise = noiseDb(); return limit != null && noise != null && noise <= limit - QUIET_BELOW_DB; };
  let quietTold = false;
  const begin = why => { if (storm) return;
    if (quietLine()) { if (!quietTold) { quietTold = true; onChange({ state: 'held', why: 'quiet-line', ...state() }); } return; }
    if (turn) { turn.storm = true; turn.run = 0; } storm = { since: now(), quietSince: null, frames: 0, gated: 0 }; meter = Buffer.alloc(0); openUntil = 0; loudRun = 0; onChange({ state: 'on', why, ...state() }); };
  const end = why => { if (!storm) return; const was = state(); storm = null; silentTurns = []; onChange({ state: 'off', why, ...was }); };

  // A frame of the open turn: how long the gate has passed it on end, and the longest such run.
  const note = (t, passed) => { t.run = passed ? t.run + 1 : 0; if (passed) t.storm = true; if (t.run > t.longest) t.longest = t.run; if (passed === false) t.storm = true; };

  function gateFrame(frame) {
    const at = now(), db = frameLevel(frame);
    levels.push([at, db]);
    while (levels.length && at - levels[0][0] > NOISE_WINDOW_MS) levels.shift();
    const count = passed => { recent.push([at, db, passed]); while (recent.length && at - recent[0][0] > LOOKBACK_MS) recent.shift(); if (turn) note(turn, passed); return passed; };
    if (turn) { turn.levels.push(db); heldBack?.push(db); }
    if (!storm) { count(null); return frame; }
    const limit = threshold();
    storm.frames += 1;
    if (limit == null) { count(null); return frame; }
    // Over once the line is quiet again (the noise well under the threshold for a while).
    const noise = noiseDb();
    if (noise != null && noise <= limit - QUIET_BELOW_DB) { storm.quietSince ??= at; if (at - storm.quietSince >= QUIET_MS) { end('quiet'); count(null); return frame; } }
    else storm.quietSince = null;
    loudRun = db >= limit ? loudRun + 1 : 0;
    if (loudRun >= OPEN_FRAMES || (loudRun && at < openUntil)) openUntil = at + HANG_MS;
    if (count(at < openUntil)) return frame;
    storm.gated += 1;
    const out = Buffer.alloc(frame.length);
    for (let i = 0; i + 1 < frame.length; i += 2) { seed = (seed * 1103515245 + 12345) >>> 0; out.writeInt16LE((seed >>> 16) % (2 * HISS + 1) - HISS, i); }
    return out;
  }

  return {
    /** The caller's audio (16 kHz PCM16LE, any length) as it should reach the service. */
    push(pcm) {
      // Outside a storm the line goes on exactly as it came; it is only measured (whole frames, the rest kept for next time).
      if (!storm) {
        const out = held.length ? Buffer.concat([held, pcm]) : pcm;
        held = Buffer.alloc(0);
        meter = meter.length ? Buffer.concat([meter, pcm]) : pcm;
        const whole = meter.length - meter.length % frameBytes;
        for (let at = 0; at < whole; at += frameBytes) gateFrame(meter.subarray(at, at + frameBytes));
        meter = meter.subarray(whole);
        return out;
      }
      held = held.length ? Buffer.concat([held, pcm]) : pcm;
      const whole = held.length - held.length % frameBytes;
      const out = [];
      for (let at = 0; at < whole; at += frameBytes) out.push(gateFrame(held.subarray(at, at + frameBytes)));
      held = held.subarray(whole);
      return Buffer.concat(out);
    },
    /** The service opened a caller turn (a turn opened again before it finished is the same turn). */
    turnStarted() {
      if (turn) return;
      turn = { levels: [], run: 0, longest: 0, storm: false };
      for (const [, , passed] of recent) note(turn, passed); // its levels (the caller's voice, held back) are its own
    },
    /**
     * The service recognised the caller's turn (`text`, possibly empty). True when the turn was noise, not the caller: in a
     * storm (begun before it ended), hardly any of it passed the gate. Its answer is not one anybody waits for.
     */
    turnCompleted(text) {
      const open = turn, frames = open?.levels; turn = null;
      const limit = threshold();
      const noise = Boolean(storm && limit != null && open?.storm && open.longest < PASSED_RUN_MS / FRAME_MS);
      // The caller themselves spoke while V was held back (at their own voice): the count of held-back noise starts over.
      const voice = callerDb();
      if (heldBack && voice != null && frames?.length && percentile(frames, CALLER_PERCENTILE) >= voice - CALLER_MARGIN_DB) heldBack = null;
      const words = Array.from(String(text ?? '').replace(/[\s\p{P}]/gu, '')).length;
      if (process.env.VOICE_NOISE_GATE_TRACE) onChange({ state: 'trace', turnDb: round(frames?.length ? percentile(frames, CALLER_PERCENTILE) : null), frames: frames?.length ?? null, words, callers: caller.length, heldBack: heldBack?.length ?? null, ...state() });
      if (!words) return noise;
      const at = now();
      // Its level counts as the caller's voice only once V answers it (replyAudio()): scraps of noise go unanswered.
      unanswered = !storm && words >= CALLER_MIN_CHARS && frames?.length >= 10 ? percentile(frames, CALLER_PERCENTILE) : null;
      silentTurns = silentTurns.filter(t => at - t <= STORM_WINDOW_MS);
      silentTurns.push(at);
      if (silentTurns.length >= STORM_TURNS) begin('scraps');
      return noise;
    },
    /**
     * V has something to say and the open caller turn holds it back: a storm once BLOCKED_MS of turns heard since V was
     * held back (one long turn, or many short ones: the taxi's opened every 0.4 s) is quieter than the caller.
     */
    blocked() {
      const voice = callerDb();
      if (storm || !turn || voice == null) return;
      // Counted from now, not from the turn's start: while V still played, the phone's echo canceller turns the caller down.
      heldBack ??= [];
      if (heldBack.length < BLOCKED_MS / FRAME_MS) return;
      const heard = percentile(heldBack, CALLER_PERCENTILE);
      if (heard < voice - CALLER_MARGIN_DB) { begin('blocked'); return; }
      // Held back by something as loud as the caller (they, or noise the gate cannot tell from them): said once, for the log.
      if (!heldBack.told) { heldBack.told = true; onChange({ state: 'held', heardDb: round(heard), ...state() }); }
    },
    /** V's audio came: the turns before it were answered. */
    replyAudio() {
      silentTurns = []; heldBack = null; quietTold = false;
      if (unanswered != null && !storm) { caller.push(unanswered); if (caller.length > CALLER_TURNS) caller.shift(); }
      unanswered = null;
    },
    /** The line is a new session's (a reconnect): what was being measured of a turn is gone. */
    reset() { turn = null; heldBack = null; held = Buffer.alloc(0); meter = Buffer.alloc(0); },
    /** Ends a storm now (the call ends). */
    close() { end('closed'); },
    state,
  };
}

export const NOISE_STORM = Object.freeze({ STORM_TURNS, STORM_WINDOW_MS, BLOCKED_MS, CALLER_MIN_CHARS, CALLER_MARGIN_DB, NOISE_MARGIN_DB, QUIET_BELOW_DB, QUIET_MS, HANG_MS, HISS, PASSED_RUN_MS, LOOKBACK_MS });
