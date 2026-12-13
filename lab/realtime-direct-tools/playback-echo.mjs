// A phone on loudspeaker at high volume in a quiet room can leak a little of V's own voice
// past its echo canceller. The duplex model has long finished generating that reply (it
// arrives several times faster than it plays), so it takes the leak for a new utterance and
// answers it, and V cuts itself off after almost every sentence (11/21, iOS: the
// interrupting "utterances" were two to four characters of what V was saying right then).
//
// Recognised echo is a scrap of the reply being played: very short, and most of its
// characters are in that reply. A real interruption is longer, unrelated, or an explicit
// request to stop, which always interrupts.

import {pinyin} from 'pinyin-pro';

// The recognizer writes what it heard, and a loud speaker's echo is heard well enough to be written with other
// characters of the same sound: a name in V's greeting, a shop's name in V's reading of places, each came back with
// one character of the same sound written another way (12-12), and neither was taken for V's own voice. So a Chinese
// character is compared by its sound (toneless
// pinyin, read in its run so 银行 and 行了 differ), never by how it was written: 三点 and 四点 still differ.

/** V's or the caller's words as units, each with where it starts in the text: a CJK character's toneless sound on its
 * own (or the character, `written`), other letters/digits as words. */
function soundUnits(text, {written = false} = {}) {
  const raw = String(text ?? '').toLowerCase(), out = [];
  for (const m of raw.matchAll(/\p{Script=Han}+|[\p{L}\p{N}]+/gu)) {
    if (!/\p{Script=Han}/u.test(m[0])) { out.push({unit: m[0], index: m.index, length: m[0].length}); continue; }
    const chars = Array.from(m[0]), sounds = written ? chars : pinyin(m[0], {type: 'array', toneType: 'none'});
    let at = m.index;
    chars.forEach((char, i) => { out.push({unit: sounds.length === chars.length && sounds[i] ? sounds[i] : char, index: at, length: char.length}); at += char.length; });
  }
  return out;
}

/** Units: each CJK character on its own, as written, other letters/digits as words. A scrap of a few characters is
 * compared by how it was written: by sound, 「行」 or 「可以」 would be in nearly any reply of V's. */
function units(text) {
  return soundUnits(text, {written: true}).map(item => item.unit);
}

const EXPLICIT_INTERRUPTION = /停|等等|等一下|等会|别说|不对|不是|暂停|闭嘴|打住|够了|行了|算了|不用了|\bstop\b|\bwait\b|hold on/iu;

export const PLAYBACK_ECHO_MAX_UNITS = 4;
// How much of V's earlier lines an echo heard after V stopped is compared with (a turn left open can hold two lines).
const RECENT_CHARS = 600;

/** True when `heard` looks like V's own `playing` reply picked up again by the microphone. */
export function playbackEchoLike(heard, playing, {maxUnits = PLAYBACK_ECHO_MAX_UNITS, minShare = 0.5} = {}) {
  return shortEcho(heard, () => new Set(units(playing)), maxUnits, minShare);
}

function shortEcho(heard, playing, maxUnits = PLAYBACK_ECHO_MAX_UNITS, minShare = 0.5) {
  const said = units(heard);
  if (!said.length || said.length > maxUnits || EXPLICIT_INTERRUPTION.test(String(heard))) return false;
  const reply = playing();
  if (!reply.size) return false;
  return said.filter(unit => reply.has(unit)).length / said.length >= minShare;
}

/** V's line as units, each with where it sits: whether a clause (，。？…) or a sentence (。？！…) ends before it. */
function lineUnits(text) {
  const out = [], raw = String(text ?? '').toLowerCase(); let last = 0;
  for (const {unit, index, length} of soundUnits(raw)) {
    const gap = raw.slice(last, index);
    out.push({unit, clause: !out.length || CLAUSE_END.test(gap), sentence: !out.length || SENTENCE_END.test(gap)});
    last = index + length;
  }
  return out;
}
// A run of V's words this long is more than an option the caller picks from V's question.
const PHRASE_MAX_UNITS = 8;
const CLAUSE_END = /[，。！？；：、,.!?;:\n]/u, SENTENCE_END = /[。！？!?；;\n]/u;

/** True when `heard`, recognised after V's line ended (a turn opened over V's voice or just after it), is V's last
 * lines heard again. A whole sentence can come back on a loud speaker (synthetic App calls of 12-09 at -20 dB: the
 * model took each of V's sentences for the caller's and answered it, call after call). It must be V's words in V's
 * order: runs of at least `minRun` units found in V's lines, covering
 * `minCover` of what was heard; and one of the runs must be more than a phrase of V's: across a clause of V's, a clause
 * that ends a sentence, or longer than an option of a question is. A caller picking up a word or two of V's is not echo, nor is one answering V's question
 * with an option from it (「你想要大会议室还是小会议室？」 → 「我想要大会议室」, 「小会议室吧」): a phrase inside a clause. */
export function playbackEchoAfterLike(heard, played, {minCover = 0.8, minRun = 3} = {}) {
  return phraseEcho(heard, () => indexLine(played), minCover, minRun);
}

// The same few seconds of V's voice are compared with many partials. Keep the pronunciation and
// offsets with the call, never in a shared cache. A repeated syllable may have several valid starts.
function indexLine(played) {
  const line = lineUnits(played), starts = new Map();
  for (const [i, {unit}] of line.entries()) {
    if (!starts.has(unit)) starts.set(unit, []);
    starts.get(unit).push(i);
  }
  return {line, starts};
}

function phraseEcho(heard, recent, minCover = 0.8, minRun = 3) {
  const raw = String(heard ?? '').toLowerCase();
  // Short scraps are never a phrase. Avoid even phonetic conversion on this very frequent path.
  if (raw.length <= PLAYBACK_ECHO_MAX_UNITS) return false;
  const said = soundUnits(raw);
  if (said.length <= PLAYBACK_ECHO_MAX_UNITS) return false;
  const {line, starts} = recent();
  if (!line.length) return false;
  const endsSentence = at => at >= line.length || line[at].sentence;
  let covered = 0, more = false;
  const rest = [];
  for (let i = 0; i < said.length;) {
    // Same greedy longest match as before. Only matches tied at that length count as a clause.
    let length = 0, clause = false;
    for (const at of starts.get(said[i].unit) ?? []) {
      let n = 1, crosses = false;
      while (i + n < said.length && line[at + n]?.unit === said[i + n].unit) {
        crosses ||= line[at + n].clause;
        n++;
      }
      if (n < length) continue;
      if (n > length) { length = n; clause = false; }
      clause ||= n >= PHRASE_MAX_UNITS || crosses ||
        ((line[at].clause || line[at - 1]?.clause) && (endsSentence(at + n) || endsSentence(at + n + 1)));
      if (clause && i + length === said.length) break;
    }
    if (length > 0 && length >= minRun) {
      covered += length;
      more ||= clause;
    } else {
      // Check an explicit request to stop in the unmatched words as written, never by sound.
      for (let j = i; j < i + Math.max(1, length); j++) rest.push(raw.slice(said[j].index, said[j].index + said[j].length));
    }
    i += Math.max(1, length);
  }
  return more && covered / said.length >= minCover && !EXPLICIT_INTERRUPTION.test(rest.join('')) && !EXPLICIT_INTERRUPTION.test(rest.join(' '));
}

/** What V is saying now: a reply as it streams, or the whole caption of speech the service
 * speaks for us (a board lesson, a progress line), which comes with a source and no response id. */
export function createPlaybackText() {
  let current = {responseId: undefined, text: ''}, earlier = '';
  let written, spoken;
  return {
    echo(heard, {after = false} = {}) {
      return after
        ? phraseEcho(heard, () => spoken ??= indexLine((earlier + current.text).slice(-RECENT_CHARS)))
        : shortEcho(heard, () => written ??= new Set(units(current.text)));
    },
    observe(text, {final = false, source, responseId} = {}) {
      if (typeof text !== 'string' || !final && source) return;
      written = spoken = undefined;
      if (source || current.responseId !== responseId) { earlier = (earlier + current.text).slice(-RECENT_CHARS); current = {responseId, text: ''}; }
      current.text = final ? text : (current.text + text).slice(-8000);
    },
    get text() { return current.text; },
    /** V's last lines, the current one last: what a loud speaker can bring back after V has stopped. */
    get recent() { return (earlier + current.text).slice(-RECENT_CHARS); },
  };
}
