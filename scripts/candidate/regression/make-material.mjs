#!/usr/bin/env node
// Builds the regression calls' material from scenarios.json, on a Mac: every line spoken by macOS `say` (made-up
// words, synthetic voices), every camera scene drawn by ffmpeg (grey background, coloured blocks), and one
// app-media-eval.mjs itinerary per scenario. Nothing here is recorded from a person; the output is not committed.
//
//   node scripts/candidate/regression/make-material.mjs <out dir>
// Output: <out>/audio/<line>.pcm (24 kHz mono s16le), <out>/camera/fixtures.json + jpg, <out>/itineraries/<scenario>.json,
// <out>/material.json (a hash of scenarios.json, to tell which material a run used).
import {execFileSync} from 'node:child_process';
import {mkdirSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';

const out = process.argv[2];
if (!out) throw Error('usage: make-material.mjs <out dir>');
const source = readFileSync(new URL('./scenarios.json', import.meta.url));
const spec = JSON.parse(source);
for (const dir of ['audio', 'camera', 'itineraries', 'tmp']) mkdirSync(join(out, dir), {recursive: true});

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
function speak(voice, gainDb, text) {
  const aiff = join(out, 'tmp', 'line.aiff');
  execFileSync('say', ['-v', spec.voices[voice] ?? voice, '-o', aiff, text]);
  const pcm = ffmpeg('-i', aiff, '-af', `volume=${gainDb ?? 0}dB`, '-ar', '24000', '-ac', '1', '-f', 's16le', 'pipe:1');
  // A voice name `say` does not know in this language speaks nothing (an English "Reed" reads no Chinese).
  if (pcm.length < 24000 * 2 * 0.25) throw Error(`say -v ${voice} made no speech; name a zh_CN voice in full`);
  return pcm;
}
const gap = Buffer.alloc(24000 * 2 * 0.4);
for (const [name, line] of Object.entries(spec.lines)) {
  const parts = typeof line === 'string' ? [{voice: 'caller', text: line}] : line;
  const pcm = Buffer.concat(parts.flatMap((part, i) => [...(i ? [gap] : []), speak(part.voice, part.gainDb, part.text)]));
  writeFileSync(join(out, 'audio', name + '.pcm'), pcm);
}

// Camera scenes: a 640×480 live frame, a 960×720 detail, and a 16×16 grey signature (as camera-photo.mjs compares).
const frames = {};
for (const [name, scene] of Object.entries(spec.scenes)) {
  const draw = (scene.boxes ?? []).map(([color, x, y, w, h]) => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}:t=fill`).join(',') || 'null';
  const live = `${name}-live.jpg`, detail = `${name}-detail.jpg`;
  ffmpeg('-f', 'lavfi', '-i', `color=c=${scene.background}:s=640x480`, '-vf', draw, '-frames:v', '1', '-q:v', '5', join(out, 'camera', live));
  ffmpeg('-i', join(out, 'camera', live), '-vf', 'scale=960:720', '-q:v', '4', join(out, 'camera', detail));
  const signature = [...ffmpeg('-i', join(out, 'camera', live), '-vf', 'scale=16:16,format=gray', '-f', 'rawvideo', 'pipe:1')];
  frames[name] = {signature, live, detail, same: live};
}
writeFileSync(join(out, 'camera', 'fixtures.json'), JSON.stringify({frames}));

for (const [name, scenario] of Object.entries(spec.scenarios)) {
  for (const step of scenario.actions) {
    if (step.voice && !spec.lines[step.voice]) throw Error(`${name}: unknown line ${step.voice}`);
    if (step.voice && !spec.labels[step.label]) throw Error(`${name}: unknown label ${step.label}`);
    if (step.scene && !spec.scenes[step.scene]) throw Error(`${name}: unknown scene ${step.scene}`);
  }
  writeFileSync(join(out, 'itineraries', name + '.json'), JSON.stringify({scenario: name, durationMs: scenario.durationMs, ...(scenario.writes ? {writes: true} : {}), actions: scenario.actions}));
}
rmSync(join(out, 'tmp'), {recursive: true, force: true});
const material = {scenariosSha256: createHash('sha256').update(source).digest('hex').slice(0, 12), lines: Object.keys(spec.lines).length, scenarios: Object.keys(spec.scenarios)};
writeFileSync(join(out, 'material.json'), JSON.stringify(material));
console.log(JSON.stringify(material));
