// Where the phone is in V's speech. SeedDuplex generates speech (a board lesson most of all) two to
// three times faster than it plays, so upstream believes V has finished while half a minute still
// plays on the phone (11/24–25: lessons of 25–48 s were generated in 3–15 s). Anything said in the
// room then reaches the model as a new turn after V's finished answer, and its own duplex judgement
// (stay quiet for side talk, keep the answer for a backchannel) has nothing left to keep.
//
// This keeps, per call, how much of the response now on the phone has been sent and roughly how much
// of it has played: from the time its audio started plus the phone's own reports (playback.state;
// the page's playback.stats queue size where it sends them). It is an estimate for telling the model
// the state it is in; it never decides anything about the caller's speech itself.

const BYTES_PER_MS = 48; // 24 kHz PCM16 mono
const PREFILL_MS = 150;
const LOCAL_CURSOR_FRESH_MS = 2900; // maximum 2400 ms local probe plus relay transit
// Chinese speech of this voice: about 180 ms a character (11/24–25 lessons: 162–191).
export const SPOKEN_MS_PER_CHAR = 180;

export function createPlaybackPosition({now = Date.now, prefillMs = PREFILL_MS, pendingMs = () => 0} = {}) {
  let current = null;
  let gap = null;
  const reset = () => { current = gap = null; };
  const elapsed = (at, c) => Math.max(c.priorMs, at - c.startAt - c.pausedMs - (c.pausedAt === null ? 0 : at - c.pausedAt));
  const position = {
    /** `bytes` of 24 kHz PCM16 of `responseId` were sent to the phone; `scripted`: speech V reads out (a lesson). */
    sent(responseId, bytes, {scripted = false} = {}) {
      const at = now();
      if (!current || current.responseId !== (responseId ?? null)) {
        // A response queued behind one still playing starts when that one ends.
        const before = current ? current.startAt + current.pausedMs + current.sentMs : 0;
        // The device counts frames from the start of this response. A
        // synthesis gap adds neither played frames nor a new response.
        const priorMs = scripted && responseId && gap?.responseId === responseId ? gap.sentMs : 0;
        gap = null;
        current = {responseId: responseId ?? null, scripted, priorMs, sentMs: priorMs, startAt: Math.max(at + prefillMs, before) - priorMs, pausedMs: 0, pausedAt: null, generated: false, queued: null};
      }
      current.sentMs += bytes / BYTES_PER_MS;
    },
    /** Upstream finished generating `responseId`: everything of it is on the phone. */
    generated(responseId) {
      if (gap && (responseId === undefined || gap.responseId === responseId)) gap = null;
      if (current && (responseId === undefined || current.responseId === responseId)) current.generated = true;
    },
    // A local pause can precede recognition. This is only a position
    // observation for the current line, never a turn or a command to stop.
    cursor(responseId, playedMs, paused) {
      if (!current || !responseId || responseId !== current.responseId || typeof paused !== 'boolean' ||
          !Number.isSafeInteger(playedMs) || playedMs < Math.round(current.priorMs) || playedMs > Math.ceil(current.sentMs)) return false;
      const at = now();
      current.cursor = paused ? {at, playedMs} : null;
      if (!paused) {
        current.startAt = at - playedMs;
        current.pausedMs = 0;
        current.queued = null;
        if (current.pausedAt !== null) current.pausedAt = at;
      }
      return true;
    },
    // A mic sample is only clear of playback when both the audio
    // worklet and the service agree on the current pause.
    pausedOnDevice() { return Boolean(current?.cursor && current.pausedAt!==null); },
    /** The phone holds (pauses) or resumes playback. */
    paused(value) {
      if (!current) return;
      const at = now();
      if (value && current.pausedAt === null) {
        if (current.cursor && at-current.cursor.at > LOCAL_CURSOR_FRESH_MS) current.cursor = null;
        current.pausedAt = at;
      }
      if (!value) current.cursor = null;
      if (!value && current.pausedAt !== null) { current.pausedMs += at - current.pausedAt; current.pausedAt = null; }
    },
    /** The page's own count of what it has not played yet. */
    queued(bytes) { if (current && Number.isFinite(bytes) && bytes >= 0) current.queued = {ms: bytes / BYTES_PER_MS, at: now(), sentMs: current.sentMs, playedMs: elapsed(now(),current)}; },
    /** The phone reports it has nothing left to play, or its queue was cleared. */
    drained(continuingId) {
      if (!continuingId) return reset();
      if (!current && gap?.responseId === continuingId) return;
      gap = current?.responseId === continuingId && current.scripted && !current.generated
        ? {responseId: continuingId, sentMs: current.sentMs} : null;
      current = null;
    },
    // Only the owner of the same, still-live stream may attach a floor
    // decision here. Normal playback snapshots stay empty during the gap.
    intermission(continuingId) {
      if (!gap || gap.responseId !== continuingId) return null;
      const playedMs = Math.round(gap.sentMs);
      return {responseId: continuingId, scripted: true, playedMs, totalMs: playedMs, remainingMs: 0, generated: false};
    },
    cleared(retiredResponseId) {
      if (!retiredResponseId || current?.responseId === retiredResponseId || gap?.responseId === retiredResponseId) reset();
    },
    /**
     * What is still to play: {responseId, scripted, playedMs, remainingMs, totalMs, generated}, or null.
     * `chars`: the length of the text being said, for a response still being generated.
     */
    snapshot({chars = 0} = {}) {
      if (!current) return null;
      const at = now(), c = current;
      // The relay may have a whole line queued after the phone's lead. Its
      // audio is known even if the caption is short or has not arrived yet.
      const totalMs = c.generated ? c.sentMs : Math.max(c.sentMs + pendingMs(c.responseId), chars * SPOKEN_MS_PER_CHAR);
      let remainingMs = Math.max(0, totalMs - elapsed(at, c));
      // The page counts its own queue every two seconds; a fresh count is better than the clock.
      if (c.generated && c.queued && at - c.queued.at <= 2500) {
        // The last queue report predates some of this reply. Count the audio sent since then
        // and only time actually spent playing. A hold or a previous reply cannot make playedMs negative.
        const since = c.sentMs - c.queued.sentMs;
        const played = elapsed(at, c) - c.queued.playedMs;
        remainingMs = Math.max(0, Math.min(totalMs, remainingMs + 1000, c.queued.ms + since - played));
      }
      // Ignore an orphaned local hold. Service-confirmed pauses last until
      // the existing decision or its watchdog releases this response.
      if (c.cursor && (c.pausedAt !== null || at-c.cursor.at <= LOCAL_CURSOR_FRESH_MS))
        remainingMs = Math.max(0, totalMs - c.cursor.playedMs);
      return {responseId: c.responseId, scripted: c.scripted, playedMs: Math.round(totalMs - remainingMs), remainingMs: Math.round(remainingMs), totalMs: Math.round(totalMs), generated: c.generated};
    },
  };
  return position;
}

/** The part of `text` already said and the part still to come, at `played` of `total`. */
export function splitSpoken(text, playedMs, totalMs, measured) {
  const chars = Array.from(String(text ?? ''));
  if (!chars.length || !(totalMs > 0)) return {said: '', ahead: ''};
  const at = Math.max(0, Math.min(chars.length, measured ?? Math.round(chars.length * playedMs / totalMs)));
  return {said: chars.slice(Math.max(0, at - 40), at).join(''), ahead: chars.slice(at, at + 60).join('')};
}

// Ultra can finish synthesizing a clause long before the paced relay
// delivers it. Count finished clauses exactly, estimating only *within*
// the one under the phone's cursor. No waveform or word alignments kept.
export function measuredCharacters(parts, text, playedMs) {
  if (!parts?.length || !Number.isFinite(playedMs) || playedMs<0 ||
      parts.map(p=>p.text).join('')!==text) return;
  let remaining=playedMs*BYTES_PER_MS, offset=0;
  for (const part of parts) {
    const chars=Array.from(part.text).length;
    const bytes=part.done ? part.bytes : Math.max(part.bytes,chars*SPOKEN_MS_PER_CHAR*BYTES_PER_MS);
    if (!(bytes>0)) return;
    if (remaining<bytes) return offset+Math.round(chars*remaining/bytes);
    remaining-=bytes;
    offset+=chars;
  }
  return offset;
}
