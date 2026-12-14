#!/usr/bin/env node
// Sound check for the mac-continuity audio path, with NO call. Needs the two
// permissions of pstn-mac-audio (Microphone, System Audio Recording). Run from
// the OpenClaw node on the Mac; writes a JSON report.
//
//   A  V -> BlackHole:        play into BlackHole, read BlackHole back
//   B  V -> "call" -> tap:    play into BlackHole; a stand-in call app
//                             (pstn-mac-relay) reads BlackHole as its mic and
//                             plays it out (muted in the room by the tap); the
//                             tap hands it back. Same route a real call uses.
//   C  as B, but the stand-in runs macOS voice processing (echo cancellation,
//                             noise suppression, AGC) on its mic, like a call.
// Measured: delay (cross-correlation) and level change of a known signal.
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

export const RATE = 8000;

/** Three 300 ms noise bursts (about -17 dBFS RMS each), 700 ms apart. Deterministic. */
export function probeSignal({bursts = 3, burstMs = 300, gapMs = 700, amplitude = 8000, seed = 7} = {}) {
  const per = (burstMs + gapMs) * RATE / 1000, n = per * bursts, out = Buffer.alloc(n * 2);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    const v = i % per < burstMs * RATE / 1000 ? ((x / 0x7fffffff) * 2 - 1) * amplitude : 0;
    out.writeInt16LE(Math.round(v), i * 2);
  }
  return out;
}

const samples = pcm => {const a = new Float64Array(pcm.length >> 1);for (let i = 0; i < a.length; i++) a[i] = pcm.readInt16LE(i * 2);return a;};
export function levelDb(pcm) {const s = samples(pcm);let e = 0;for (const v of s) e += v * v;return s.length && e ? 20 * Math.log10(Math.sqrt(e / s.length) / 32768) : -Infinity;}

/** Delay of `rec` against `ref` (ms) and the level of the aligned copy relative to `ref` (dB). */
export function align(ref, rec, {maxLagMs = 1500} = {}) {
  const a = samples(ref), b = samples(rec), maxLag = Math.min(b.length - 1, maxLagMs * RATE / 1000);
  let best = -Infinity, lag = 0;
  const energy = a.reduce((s, v) => s + v * v, 0);
  for (let L = 0; L <= maxLag; L++) {
    let c = 0;for (let i = 0; i < a.length && i + L < b.length; i++) c += a[i] * b[i + L];
    if (c > best) {best = c;lag = L;}
  }
  let eb = 0;for (let i = 0; i < a.length && i + lag < b.length; i++) eb += b[i + lag] * b[i + lag];
  return {delayMs:lag * 1000 / RATE, gainDb:energy && eb ? 10 * Math.log10(eb / energy) : -Infinity,
    correlation:energy && eb ? best / Math.sqrt(energy * eb) : 0};
}

function start(bin, args, {stdin} = {}) {
  const child = spawn(bin, args, {stdio:['pipe', 'pipe', 'pipe']});
  const chunks = [], events = [];let err = '';
  child.stdout.on('data', d => chunks.push(d));
  child.stderr.on('data', d => {err += d;let at;while ((at = err.indexOf('\n')) >= 0) {try {events.push(JSON.parse(err.slice(0, at)));} catch {}err = err.slice(at + 1);}});
  if (stdin) child.stdin.end(stdin);
  const closed = new Promise(r => child.on('close', code => r(code)));
  return {child, events, closed, out:() => Buffer.concat(chunks), stop:() => {try {child.stdin.end();} catch {}child.kill('SIGTERM');return closed;}};
}
/** Paces PCM into a helper in 20 ms frames, like the bridge does. */
async function feed(proc, pcm) {
  const t0 = Date.now();
  for (let i = 0; i < pcm.length; i += 320) {proc.child.stdin.write(pcm.subarray(i, i + 320));const due = t0 + (i / 320 + 1) * 20;await sleep(Math.max(0, due - Date.now()));}
  return t0;
}

async function run(tools, out) {
  const audio = join(tools, 'pstn-mac-audio'), relay = join(tools, 'pstn-mac-relay'), probe = probeSignal(), report = {at:new Date().toISOString(), rate:RATE, probeLevelDb:levelDb(probe), tests:{}};
  // delayMs: from handing the first frame to the helper until it comes back,
  // so it includes the 20 ms framing on both ends (about +-20 ms).
  const result = (rec, events) => ({...align(probe, rec), recordedLevelDb:levelDb(rec), recordedMs:rec.length / 16,
    events:events.filter(e => e.type !== 'level').map(({t, ...e}) => e), levels:events.filter(e => e.type === 'level').slice(-4).map(({t, ...e}) => e)});
  // A: play -> BlackHole -> record
  {
    const rec = start(audio, ['record', '--device', 'BlackHole 2ch']), play = start(audio, ['play', '--play-device', 'BlackHole 2ch', '--keep-open']);
    await sleep(800);const recStart = rec.out().length;await feed(play, probe);await sleep(1200);
    await play.stop();await rec.stop();
    report.tests.A_blackhole = result(rec.out().subarray(recStart), [...rec.events, ...play.events]);
  }
  for (const [name, vpio] of [['B_tap_roundtrip', false], ['C_tap_voice_processing', true]]) {
    const stand = start(relay, ['relay', '--in', 'BlackHole 2ch', '--out', 'MacBook Air扬声器', ...(vpio ? ['--vpio'] : [])]);
    await sleep(1500);
    const duplex = start(audio, ['duplex', '--play-device', 'BlackHole 2ch', '--tap', 'name:pstn-mac-relay', '--mute', '--keep-open']);
    await sleep(800);const skip = duplex.out().length;await feed(duplex, probe);await sleep(1500);
    await duplex.stop();await stand.stop();
    report.tests[name] = result(duplex.out().subarray(skip), [...stand.events, ...duplex.events]);
  }
  console.log(JSON.stringify(report, null, 2));
  if (out) (await import('node:fs')).writeFileSync(out, JSON.stringify(report, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = name => {const i = process.argv.indexOf(name);return i > 0 ? process.argv[i + 1] : undefined;};
  await run(arg('--tools'), arg('--out'));
}
