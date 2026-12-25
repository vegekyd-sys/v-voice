import test from 'node:test';
import assert from 'node:assert/strict';
import {createSpeechEvidence, FRAME_MS} from './speech-evidence.mjs';
import {floor, rub, knocks, bang, crinkle, vowel, muffle, pcm, reseed, seconds, RATE} from '../../scripts/candidate/noise-sounds.mjs';

const heard = (samples, options) => { const evidence = createSpeechEvidence(options); evidence.push(pcm(samples)); return evidence.between(0, evidence.at()); };
const join = (...parts) => { const out = new Float64Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };

test('sounds that are not speech carry no voice, however loud: a phone rubbing on cloth, knocks, a bang, crackle, a quiet line', () => {
  for (const harmonics of [false,true]) for (const seed of [1, 2, 3]) {
    reseed(seed);
    for (const [name, sound] of Object.entries({quiet: floor(4), rubSoft: rub(5, -30), rub: rub(5, -20), rubLoud: rub(5, -10), knocks: knocks(5, -8), bang: bang(5, -3), crinkle: crinkle(5, -12)})) {
      const result = heard(sound,{harmonics});
      assert.equal(result.voice, false, `${name} (seed ${seed}): ${JSON.stringify(result)}`);
      assert.ok(result.voicedMs < 100, `${name} (seed ${seed}) voiced ${result.voicedMs} ms`);
    }
  }
});

test('a voice is a voice at a low pitch or a child\'s, spoken softly, through cloth, or over the rubbing', () => {
  reseed(4);
  for (const f0 of [95, 140, 220, 320]) assert.equal(heard(vowel(0.6, -30, f0)).voice, true, `f0 ${f0}`);
  assert.equal(heard(vowel(0.6, -48, 180)).voice, true, 'soft');
  assert.equal(heard(muffle(vowel(0.6, -20, 120), 600)).voice, true, 'through cloth');
  const rubbing = rub(1.2, -20), voiced = vowel(1.2, -24, 160);
  assert.equal(heard(rubbing.map((x, i) => x + voiced[i])).voice, true, 'over the rubbing');
});

test('a single short periodic blip is not a voice: it needs a syllable\'s run', () => {
  reseed(5);
  const blip = vowel(0.04, -20, 150);
  const result = heard(join(floor(1), blip, floor(1)));
  assert.equal(result.voice, false, JSON.stringify(result));
});

test('between() looks at the stretch asked for, on the clock of the audio pushed', () => {
  reseed(6);
  const evidence = createSpeechEvidence();
  evidence.push(pcm(join(rub(2, -15), vowel(1, -26, 150), floor(1))));
  assert.equal(evidence.at(), 4000 - 4000 % FRAME_MS);
  assert.equal(evidence.between(0, 2000).voice, false, 'the rubbing');
  const word = evidence.between(2000, 3000);
  assert.equal(word.voice, true);
  assert.ok(word.voicedMs >= 800, JSON.stringify(word));
  assert.equal(evidence.between(3100, 4000).voice, false, 'the quiet after');
});

test('24 kHz audio, and audio pushed in pieces of any size (odd bytes included), give the same evidence as 16 kHz in one piece', () => {
  reseed(7);
  const sound = join(floor(0.5), vowel(0.8, -26, 130), floor(0.5));
  const whole = heard(sound);
  const evidence = createSpeechEvidence();
  const bytes = pcm(sound);
  for (let at = 0; at < bytes.length; at += 333) evidence.push(bytes.subarray(at, at + 333));
  assert.deepEqual(evidence.between(0, evidence.at()), whole);
  // The same sound at 24 kHz (linear interpolation): the same answer.
  const up = Float64Array.from({length: Math.floor(sound.length * 1.5)}, (_, i) => { const x = i / 1.5, k = Math.floor(x); return sound[k] + (sound[Math.min(k + 1, sound.length - 1)] - sound[k]) * (x - k); });
  const at24 = heard(up, {sampleRate: 24_000});
  assert.equal(at24.voice, true);
  assert.ok(Math.abs(at24.voicedMs - whole.voicedMs) <= 60, `${at24.voicedMs} vs ${whole.voicedMs}`);
  assert.throws(() => createSpeechEvidence({sampleRate: 11_025}), /Unsupported/);
});

test('fast enough to run on every call: a minute of audio in well under a second', () => {
  reseed(8);
  const minute = pcm(join(...Array.from({length: 20}, (_, i) => i % 2 ? rub(3, -20) : vowel(3, -26, 150))));
  const started = performance.now();
  createSpeechEvidence().push(minute);
  assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`);
  assert.equal(seconds(1), RATE);
});
