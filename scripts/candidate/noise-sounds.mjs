// Made-up sounds that are not speech, for the noise probes and the speech-evidence tests: a phone rubbing on cloth,
// knocks on it, a bang, and the faint hiss of a quiet line. 16 kHz samples (Float64Array, PCM16 scale), from a fixed
// seed, so a test hears the same sound every run.
export const RATE = 16000;
let seed = 11;
/** Start the made-up sounds again from a seed. */
export const reseed = value => { seed = value; };
export const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff * 2 - 1; };
export const db = level => 32767 * 10 ** (level / 20);
export const seconds = s => Math.round(s * RATE);
/** A quiet line: a faint hiss, never exact zeros. */
export const floor = (s, level = -62) => Float64Array.from({length: seconds(s)}, () => rnd() * db(level));
/** A phone rubbing on cloth: a deep rumble and a scratch, in strokes of 0.2–0.6 s. */
export function rub(s, level) {
  const out = floor(s); let at = seconds(0.6), low = 0, prev = 0;
  while (at < out.length - seconds(0.7)) {
    const len = seconds(0.2 + Math.abs(rnd()) * 0.4);
    for (let i = 0; i < len && at + i < out.length; i++) {
      const env = Math.sin(Math.PI * i / len) ** 0.6 * (0.7 + 0.3 * Math.sin(2 * Math.PI * 23 * i / RATE));
      const white = rnd(); low = 0.985 * low + 0.015 * white; const scratch = white - prev; prev = white;
      out[at + i] += env * db(level) * (3.2 * low + 0.45 * scratch);
    }
    at += len + seconds(0.12 + Math.abs(rnd()) * 0.3);
  }
  return out;
}
/** Knocks on the phone: a short thud (low sine, fast decay) with a click on top. */
export function knocks(s, level) {
  const out = floor(s);
  for (let at = seconds(0.7); at < out.length - seconds(0.5); at += seconds(0.45 + Math.abs(rnd()) * 0.5)) {
    const f = 70 + Math.abs(rnd()) * 60;
    for (let i = 0; i < seconds(0.25); i++) out[at + i] += db(level) * Math.exp(-i / (RATE * 0.035)) * (Math.sin(2 * Math.PI * f * i / RATE) + 0.4 * rnd() * Math.exp(-i / (RATE * 0.004)));
  }
  return out;
}
/** A bang: a loud burst and a long rumbling decay. */
export function bang(s, level) {
  const out = floor(s); let low = 0;
  const at = seconds(1);
  for (let i = 0; at + i < out.length - seconds(0.3); i++) { low = 0.97 * low + 0.03 * rnd(); out[at + i] += db(level) * Math.exp(-i / (RATE * 0.6)) * (4 * low + 0.6 * rnd() * Math.exp(-i / (RATE * 0.05))); }
  return out;
}
export const pcm = samples => { const b = Buffer.alloc(samples.length * 2); samples.forEach((x, i) => b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x))), i * 2)); return b; };
/** A made-up voiced sound: a glottal-like pulse train at f0 (gliding a little) with formant-ish harmonics, as in vowels. */
export function vowel(s, level, f0 = 180) {
  const out = floor(s); let phase = 0;
  for (let i = 0; i < out.length; i++) {
    const f = f0 * (1 + 0.08 * Math.sin(2 * Math.PI * 3 * i / RATE)); phase += f / RATE;
    let x = 0; for (let h = 1; h <= 12; h++) x += Math.sin(2 * Math.PI * h * phase) / h * (h >= 3 && h <= 5 ? 2 : 1);
    out[i] += x * db(level) * 0.5 * Math.min(1, i / 800, (out.length - i) / 800);
  }
  return out;
}
/** Cloth crinkling right on the microphone: dense sharp crackles, in bursts. */
export function crinkle(s, level) {
  const out = floor(s);
  for (let at = seconds(0.5); at < out.length - seconds(0.8); at += seconds(0.5 + Math.abs(rnd()) * 0.6)) {
    const len = seconds(0.25 + Math.abs(rnd()) * 0.35);
    for (let i = 0; i < len; i++) if (Math.abs(rnd()) > 0.93) { const amp = db(level) * (0.3 + Math.abs(rnd())); for (let k = 0; k < 24 && at + i + k < out.length; k++) out[at + i + k] += amp * Math.exp(-k / 4) * rnd(); }
  }
  return out;
}
/** What a phone's noise suppressor leaves of loud noise: short tonal blips at random pitches ("musical noise"). */
export function warble(s, level) {
  const out = floor(s);
  for (let at = seconds(0.5); at < out.length - seconds(0.3); at += seconds(0.03 + Math.abs(rnd()) * 0.12)) {
    const f = 250 + Math.abs(rnd()) * 1800, len = seconds(0.02 + Math.abs(rnd()) * 0.05);
    for (let i = 0; i < len && at + i < out.length; i++) out[at + i] += db(level) * Math.sin(Math.PI * i / len) * Math.sin(2 * Math.PI * f * i / RATE);
  }
  return out;
}
/** Sound heard through cloth: a one-pole low-pass at `hz`, run four times. */
export function muffle(samples, hz = 450) {
  const out = Float64Array.from(samples), a = Math.exp(-2 * Math.PI * hz / RATE);
  for (let pass = 0; pass < 4; pass++) { let y = 0; for (let i = 0; i < out.length; i++) { y = (1 - a) * out[i] + a * y; out[i] = y; } }
  return out;
}
