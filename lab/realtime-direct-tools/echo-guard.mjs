// V's own voice heard back by the microphone, once, for every model.
//
// A phone on loudspeaker leaks some of V past its echo canceller. What the model's recognizer then makes of it is
// the same for every model: a scrap of the line V is playing, or (on a loud speaker, for a turn opened over V) one of
// V's last lines whole. Telling it from the caller is text against text (playback-echo.mjs) and knows no model.
// What differs is only what a model does with that echo, and that is the `echo` trait (capabilities.mjs):
//
//   lines:    a turn the model opened over V's voice (or just after it) may hold V's whole line, and the model answers
//             it as the caller's: such a turn's words are compared with V's last lines after V has stopped too.
//             (A model whose turns the service ends itself, turnEnd 'forced', ends echo-only turns: SeedRealtime.)
//   answer:   'drop' — the model answers an echo with a reply of its own, which is not played (the adapter's next
//             unknown reply inside ECHO_ANSWER_MS is the echo's). Absent: what the model does is left as it is
//             (a model that stops itself on what it hears, selfInterrupts, has no such answer to hold back).
//   untagged: the model's answer may come with no reply id on its audio and tool calls (SeedRealtime): a tool call
//             with no id inside the window is the echo's too, and the answer's audio is retired by the id it got.
//
// No word lists and no model names here: the text judge is playback-echo.mjs, the rest is time and the trait.

import {playbackEchoLike, playbackEchoAfterLike} from './playback-echo.mjs';

// After a recognised utterance taken for V's own voice, the model's answer to it starts within a few hundred
// milliseconds. Only a reply (or, untagged, a tool call) that begins inside this window is that answer.
export const ECHO_ANSWER_MS = 4_000;

/** The `echo` trait of a model's traits, with what it leaves out filled in. */
export function echoPolicy(traits = {}) {
  const echo = traits?.echo ?? {};
  return Object.freeze({
    lines: echo.lines === true,
    answer: echo.answer === 'drop' ? 'drop' : 'keep',
    untagged: echo.untagged === true,
    answerMs: Number.isFinite(echo.answerMs) && echo.answerMs > 0 ? echo.answerMs : ECHO_ANSWER_MS,
  });
}

/**
 * The call's judge: whether recognised words are V's own voice heard back. One per call, made by the session, which
 * knows what V is saying and whether the phone is playing it; handed to every adapter as `request.echo`.
 * `active()`: whether this call is guarded at all (a phone; the guard not switched off). `playing()`: V's voice is
 * being played on the phone now. `playback()`: the call's createPlaybackText(), V's current line and last lines.
 */
export function createEchoJudge({policy = echoPolicy(), active = () => true, playing = () => false, playback = () => null} = {}) {
  return Object.freeze({
    policy,
    /** `overV`: the turn these words close was opened over V's voice or just after it (the adapter knows its turns).
     *  `startedAt`: when that turn began; words begun before a line reached the phone are not that line's echo. */
    isEcho(text, {overV = false, startedAt} = {}) {
      const lines = text && active() ? playback() : null;
      if (!lines) return false;
      if (playing() && playbackEchoLike(text, lines.textAt?.(startedAt) ?? lines.text)) return true;
      return policy.lines && overV && playbackEchoAfterLike(text, lines.recent);
    },
  });
}

/** A judge for a call with no guard (an adapter made without one, a speaker endpoint): nothing is echo. */
export const NO_ECHO = createEchoJudge({active: () => false});

/**
 * An adapter's memory of the last echo, so that the model's answer to it is held back (policy.answer 'drop').
 * Each adapter keeps its own (its connection's replies), all of them this one. `now` is for tests.
 */
export function createEchoAnswers(policy = echoPolicy(), {now = () => Date.now()} = {}) {
  let heardAt = null, untaggedAt = null;
  return {
    /** Echo was just recognised: what the model starts next is its answer. */
    heard() { heardAt = now(); if (policy.untagged) untaggedAt = heardAt; },
    /** The caller's own turn opened: nothing after this is the echo's answer. */
    callerTurn() { heardAt = null; untaggedAt = null; },
    /** Only the untagged window is forgotten (a new turn's words being judged, a lost connection's replies). */
    forgetUntagged() { untaggedAt = null; },
    /** An echo heard and its answer not yet seen. */
    get pending() { return heardAt !== null; },
    /** The first reply the model starts after an echo (one the adapter does not know): whether it is the echo's
     * answer and is to be dropped. Asked once; the echo is then forgotten either way. */
    takeAnswer() {
      if (heardAt === null) return false;
      const inside = now() - heardAt <= policy.answerMs; heardAt = null;
      return inside && policy.answer === 'drop';
    },
    /** A tool call with no reply id: whether it belongs to the echo's answer (only for an untagged model). */
    untaggedCall() {
      if (untaggedAt === null || policy.answer !== 'drop') return false;
      if (now() - untaggedAt <= policy.answerMs) return true;
      untaggedAt = null; return false;
    },
  };
}
