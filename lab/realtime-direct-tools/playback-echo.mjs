// A phone on loudspeaker at high volume in a quiet room can leak a little of V's own voice
// past its echo canceller. The duplex model has long finished generating that reply (it
// arrives several times faster than it plays), so it takes the leak for a new utterance and
// answers it, and V cuts itself off after almost every sentence (11/21, iOS: the
// interrupting "utterances" were two to four characters of what V was saying right then).
//
// Recognised echo is a scrap of the reply being played: very short, and most of its
// characters are in that reply. A real interruption is longer, unrelated, or an explicit
// request to stop, which always interrupts.

/** Units: each CJK character on its own, other letters/digits as words. */
function units(text) {
  return String(text ?? '').toLowerCase().match(/\p{Script=Han}|[\p{L}\p{N}]+/gu) ?? [];
}

const EXPLICIT_INTERRUPTION = /停|等等|等一下|等会|别说|不对|不是|暂停|闭嘴|打住|够了|行了|算了|不用了|\bstop\b|\bwait\b|hold on/iu;

export const PLAYBACK_ECHO_MAX_UNITS = 4;

/** True when `heard` looks like V's own `playing` reply picked up again by the microphone. */
export function playbackEchoLike(heard, playing, {maxUnits = PLAYBACK_ECHO_MAX_UNITS, minShare = 0.5} = {}) {
  const said = units(heard);
  if (!said.length || said.length > maxUnits || EXPLICIT_INTERRUPTION.test(String(heard))) return false;
  const reply = new Set(units(playing));
  if (!reply.size) return false;
  return said.filter(unit => reply.has(unit)).length / said.length >= minShare;
}

/** What V is saying now: a reply as it streams, or the whole caption of speech the service
 * speaks for us (a board lesson, a progress line), which comes with a source and no response id.
 * A reply's words stream in well before it plays: `textAt` gives what was audible when an utterance
 * began, which is the reply before one whose audio had not yet gone to the phone (12/06: the end of the
 * caller's sentence, begun a second before V's next reply played, was taken for its echo because that
 * reply's text, which repeated those words, was already in). */
export function createPlaybackText() {
  let current = {responseId: undefined, text: ''}, previous = '';
  const sent = new Map();
  const audibleSince = reply => reply.responseId === undefined ? -Infinity : sent.get(reply.responseId);
  return {
    observe(text, {final = false, source, responseId} = {}) {
      if (typeof text !== 'string' || !final && source) return;
      if (source || current.responseId !== responseId) {
        if (audibleSince(current) !== undefined) previous = current.text;
        current = {responseId, text: ''};
      }
      current.text = final ? text : (current.text + text).slice(-8000);
    },
    /** A reply's first audio went to the phone. */
    audible(responseId, at = Date.now()) {
      if (responseId === undefined || sent.has(responseId)) return;
      sent.set(responseId, at);
      if (sent.size > 32) sent.delete(sent.keys().next().value);
    },
    get text() { return current.text; },
    /** What could be heard when an utterance began at `startedAt` (same clock as `audible`); without it, `text`. */
    textAt(startedAt) {
      if (!Number.isFinite(startedAt)) return current.text;
      const since = audibleSince(current);
      return since !== undefined && since <= startedAt ? current.text : previous;
    },
  };
}
