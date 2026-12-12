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
  const said = units(heard);
  if (!said.length || said.length > maxUnits || EXPLICIT_INTERRUPTION.test(String(heard))) return false;
  const reply = new Set(units(playing));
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
  const heardUnits = soundUnits(heard), said = heardUnits.map(item => item.unit), line = lineUnits(played);
  // What was heard as it was written: a request to stop is found in the words, not their sounds.
  const written = (from, to) => heardUnits.slice(from, to).map(item => String(heard).toLowerCase().slice(item.index, item.index + item.length));
  // A scrap after V has stopped is the caller's: the end of a sentence the service cut in two (「成的」, 12-09), a 「我」 or
  // a 「好」; compared with V's last lines it would nearly always match.
  if (said.length <= PLAYBACK_ECHO_MAX_UNITS || !line.length) return false;
  const words = line.map(item => item.unit);
  const endsSentence = at => at >= line.length || line[at].sentence;
  // Whether `said[i..i+n)` is in V's lines, and whether it is there as more than a phrase: across a clause, from the
  // start of a clause to the end of its sentence (a unit lost at either edge, as when an echo's first words were lost),
  // or long (「现在是上海时间晚上」 of 「现在是上海时间晚上九点四十六分。」 heard back as 「…晚上9:46」).
  const find = (i, n) => {
    if (n >= PHRASE_MAX_UNITS) return words.some((_, at) => said.slice(i, i + n).every((unit, k) => words[at + k] === unit)) ? 2 : 0;
    let found = false;
    for (let at = 0; at + n <= words.length; at++) {
      let k = 0; while (k < n && words[at + k] === said[i + k]) k++;
      if (k < n) continue;
      found = true;
      if (line.slice(at + 1, at + n).some(item => item.clause) ||
        (line[at].clause || at > 0 && line[at - 1].clause) && (endsSentence(at + n) || endsSentence(at + n + 1))) return 2;
    }
    return found ? 1 : 0;
  };
  let covered = 0, more = false; const rest = [];
  for (let i = 0; i < said.length;) {
    let n = 1, kind = find(i, 1);
    while (i + n < said.length) { const next = find(i, n + 1); if (!next) break; n += 1; kind = next; }
    if (n >= minRun && kind) { covered += n; if (kind === 2) more = true; } else rest.push(...written(i, i + n));
    i += n;
  }
  // A request to stop is the caller's even inside V's words; one that is V's own (「不是蜜，是花蜜」) is not.
  return more && covered / said.length >= minCover && !EXPLICIT_INTERRUPTION.test(rest.join('')) && !EXPLICIT_INTERRUPTION.test(rest.join(' '));
}

/** What V is saying now: a reply as it streams, or the whole caption of speech the service
 * speaks for us (a board lesson, a progress line), which comes with a source and no response id. */
export function createPlaybackText() {
  let current = {responseId: undefined, text: ''}, earlier = '';
  return {
    observe(text, {final = false, source, responseId} = {}) {
      if (typeof text !== 'string' || !final && source) return;
      if (source || current.responseId !== responseId) { earlier = (earlier + current.text).slice(-RECENT_CHARS); current = {responseId, text: ''}; }
      current.text = final ? text : (current.text + text).slice(-8000);
    },
    get text() { return current.text; },
    /** V's last lines, the current one last: what a loud speaker can bring back after V has stopped. */
    get recent() { return (earlier + current.text).slice(-RECENT_CHARS); },
  };
}
