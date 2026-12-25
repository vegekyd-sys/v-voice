/**
 * Whether a human voice is in the caller's line, frame by frame, from the audio itself: the evidence a recognised
 * utterance is checked against before it counts as something the caller said.
 *
 * Every voice model's recognizer sometimes writes words for sounds that are not speech. The phone rubbing on clothes
 * brought whole sentences on the Ultra candidate (12-12, call 1b2f4566: fluent questions, an English line, scraps of a
 * letter; nobody had said them, and the caller worked out it was the phone in a pocket), and SeedRealtime recognised a
 * fluent answer on a quiet uplink (12-08, d1b04a4d). Such words stop V, are answered, and are weighed by
 * the floor judge as if they were the caller's. The recognizers say nothing that marks them (no confidence; the words
 * read like speech), so what is checked is the sound: was there a voice under the words at all.
 *
 * A voice is periodic: the vocal folds repeat every 2.5–14 ms (F0 70–400 Hz), and a vowel holds that period for tens of
 * milliseconds. Rubbing, knocks, bangs, wind and hiss do not repeat. Per FRAME_MS frame, on a FRAME_MS*2 window at
 * 8 kHz in the voice band (above BAND_HZ: the rumble of a phone handled swings slowly and otherwise looks periodic at
 * every lag, and a knock rings below it):
 *   - the frame is loud enough to be speech at all (MIN_LEVEL_DB), with its energy mostly in the voice band, and
 *   - its normalised autocorrelation has a peak inside the pitch range at least PEAK, with a valley at least VALLEY
 *     below it on the short side (the peak is a repeat, not the slow decay of a low sound).
 * Level is not the test: the recognizers even out the level, and a voice spoken softly is still a voice; a loud bang
 * is not one. A voice from a TV or a radio is a voice too: who is speaking, and to whom, is the floor judge's question,
 * not this one's.
 *
 * Times are the stream's own: milliseconds of audio pushed since the start, which is the clock a streaming
 * recognizer's utterance times are on when it is fed the same audio (Volcengine's start_time/end_time). `at()` says
 * where the stream is now, for a recognizer that only says when (a turn opened, a turn completed).
 */
export const FRAME_MS = 20;
const ANALYSIS_RATE = 8_000;
// dBFS of the frame's voice band. Low on purpose: a caller's soft sentence came in at -51 dBFS (39 dB re one LSB, call
// 3e940b1d of 12-11, noise-storm-gate.mjs) on a line whose own hiss was 7 dB under it; what is not periodic stays out anyway.
const MIN_LEVEL_DB = -64;
const PEAK = 0.55, VALLEY = 0.25;
const MIN_F0 = 70, MAX_F0 = 400;
// A voice: this much voiced audio in all, with at least one run of this length (a syllable's vowel; "嗯" holds one for
// a few hundred ms). A stray periodic frame in noise is neither.
export const VOICE_MIN_MS = 100, VOICE_RUN_MS = 60;
// What is kept: enough for the longest turn a recognizer holds open.
const KEEP_FRAMES = Math.round(120_000 / FRAME_MS);

// The voice band: a second-order high-pass (Butterworth, BAND_HZ at 8 kHz). A frame is looked at only if at least
// BAND_SHARE of its energy is above it: a vowel's energy is mostly in its formants (300 Hz and up), a thud's is almost
// all in its own low ring (a knock on the phone rings at 70–130 Hz, as periodic as a voice).
const BAND_HZ = 200, BAND_SHARE = 0.3;
function highPass(hz) {
  const w = Math.tan(Math.PI * hz / ANALYSIS_RATE), q = Math.SQRT1_2, n = 1 / (1 + w / q + w * w);
  return {b0: n, b1: -2 * n, b2: n, a1: 2 * (w * w - 1) * n, a2: (1 - w / q + w * w) * n};
}
const HIGH_PASS=highPass(BAND_HZ), UPPER=highPass(370);

/** One frame (Int16 samples at 8 kHz, FRAME_MS*2 of them, the newest half being the frame): level (dBFS) and voicing. */
export function analyseFrame(samples, upper=false) {
  const n = samples.length, d = new Float64Array(n), {b0, b1, b2, a1, a2} = upper ? UPPER : HIGH_PASS;
  let raw = 0, energy = 0, mean = 0, x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < n; i++) mean += samples[i] / n;
  for (let i = 0; i < n; i++) {
    const x = samples[i] - mean, y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y; d[i] = y; raw += x * x; energy += y * y;
  }
  const level = 10 * Math.log10(energy / n / 32768 ** 2 + 1e-12);
  if (level < MIN_LEVEL_DB || energy < (upper ? .025 : BAND_SHARE) * raw) return {level, voiced: false, peak: 0};
  const minLag = Math.floor(ANALYSIS_RATE / MAX_F0), maxLag = Math.ceil(ANALYSIS_RATE / MIN_F0);
  const span = d.length - maxLag;
  if (span < minLag * 2) return {level, voiced: false, peak: 0};
  let head = 0;
  for (let i = 0; i < span; i++) head += d[i] ** 2;
  const r = new Float64Array(maxLag + 1);
  for (let lag = 1; lag <= maxLag; lag++) {
    let cross = 0, tail = 0;
    for (let i = 0; i < span; i++) { cross += d[i] * d[i + lag]; tail += d[i + lag] ** 2; }
    r[lag] = cross / Math.sqrt(head * tail + 1e-9);
  }
  let peak = -1, at = 0;
  for (let lag = minLag; lag <= maxLag; lag++) if (r[lag] > peak && r[lag] >= r[lag - 1] && (lag === maxLag || r[lag] >= r[lag + 1])) { peak = r[lag]; at = lag; }
  let valley = Infinity;
  for (let lag = 1; lag < at; lag++) valley = Math.min(valley, r[lag]);
  return {level, voiced: peak >= PEAK && peak - valley >= VALLEY, peak};
}

/**
 * The evidence of one stream. `push(pcm)`: PCM16 mono at `sampleRate` (8, 16 or 24 kHz), as it is sent on.
 * `between(startMs, endMs)`: {voicedMs, runMs, frames, peakDb, voice} over that stretch of the stream, where `voice`
 * is whether a voice was there (VOICE_MIN_MS voiced in all with a run of VOICE_RUN_MS). `at()`: the stream's length in ms.
 */
export function createSpeechEvidence({sampleRate = 16_000, harmonics=false} = {}) {
  if (![8_000, 16_000, 24_000, 48_000].includes(sampleRate)) throw Error('Unsupported sample rate: ' + sampleRate);
  const step = sampleRate / ANALYSIS_RATE, frame = ANALYSIS_RATE * FRAME_MS / 1000;
  const window = new Int16Array(frame * 2);
  let filled = frame, pending = 0, pendingSum = 0, frames = 0, odd = null;
  const voiced = new Uint8Array(KEEP_FRAMES), levels = new Float32Array(KEEP_FRAMES);
  function sample(value) {
    pendingSum += value; pending += 1;
    if (pending < step) return;
    window[filled++] = Math.round(pendingSum / step); pending = 0; pendingSum = 0;
    if (filled < window.length) return;
    let result = analyseFrame(window);
    // A low fundamental can dominate the broadband level. Look for
    // periodic upper harmonics separately, never count level alone.
    if (harmonics && !result.voiced && result.level>-54) {
      const upper=analyseFrame(window,true);
      if(upper.voiced && upper.level>-54) result={...result,voiced:true};
    }
    voiced[frames % KEEP_FRAMES] = result.voiced ? 1 : 0; levels[frames % KEEP_FRAMES] = result.level;
    frames += 1;
    window.copyWithin(0, frame); filled = frame;
  }
  return {
    // The browser supplies complete 24 kHz frames as signed samples.
    pushSamples(samples) { for (let i=0; i<samples.length; i++) sample(samples[i]); },
    push(pcm) {
      let bytes = pcm;
      if (odd !== null) { bytes = Buffer.concat([Buffer.from([odd]), pcm]); odd = null; }
      const whole = bytes.length - bytes.length % 2;
      for (let i = 0; i < whole; i += 2) sample(bytes.readInt16LE(i));
      if (whole < bytes.length) odd = bytes[whole];
    },
    at: () => frames * FRAME_MS,
    // Only for deciding whether to wait for *another* ASR item. A quiet
    // periodic bed can pass the ordinary vowel check indefinitely. Look
    // for a voiced rise or a syllable's worth of new energy above the
    // recent quiet floor. Never apply this test to recognized words.
    aboveAmbient(startMs) {
      const base=Math.max(0,frames-4000/FRAME_MS);
      if (frames-base<2000/FRAME_MS) return true;
      const recent=[];
      for (let i=base;i<frames;i++) recent.push(Math.round(levels[i%KEEP_FRAMES]));
      recent.sort((a,b)=>a-b);
      const ambient=recent[Math.floor(recent.length*.2)];
      let raised=0;
      for(let i=Math.max(base,Math.floor(startMs/FRAME_MS));i<frames;i++) {
        const slot=i%KEEP_FRAMES, db=Math.round(levels[slot]);
        if (voiced[slot] && db>=Math.min(-50,ambient+6)) return true;
        if (db>=ambient+6 && ++raised*FRAME_MS>=VOICE_RUN_MS) return true;
      }
      return false;
    },
    between(startMs, endMs) {
      const first = Math.max(0, frames - KEEP_FRAMES, Math.floor(startMs / FRAME_MS)), last = Math.min(frames, Math.ceil(endMs / FRAME_MS));
      let count = 0, run = 0, longest = 0, peak = -Infinity;
      for (let index = first; index < last; index++) {
        const slot = index % KEEP_FRAMES;
        peak = Math.max(peak, levels[slot]);
        if (voiced[slot]) { count += 1; run += 1; longest = Math.max(longest, run); } else run = 0;
      }
      const voicedMs = count * FRAME_MS, runMs = longest * FRAME_MS;
      return {voicedMs, runMs, frames: Math.max(0, last - first), peakDb: Number.isFinite(peak) ? Math.round(peak) : null, voice: voicedMs >= VOICE_MIN_MS && runMs >= VOICE_RUN_MS};
    },
  };
}
