// What the caller types, said aloud for a voice model that takes no typed turn.
//
// Doubao (Seeduplex) answers only speech: its documented events can add text to the conversation's
// history, but nothing written makes it answer (probed 11/27: `conversation.item.create` alone is never
// answered and `response.create` is an unknown event that ends the session). So a typed message is
// spoken in a voice that is not V's and handed to the model as the caller's own turn; the model then
// answers it the way it answers anything the caller says, with all of the call's tools. The exact words
// go along as text, so what speech recognition hears differently (a link, a name, a number) is not lost.

import {randomUUID} from 'node:crypto';

const ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
// The speech model the realtime key also serves (`seed-tts-1.0` refuses these speakers).
const RESOURCE = 'seed-tts-2.0';
// The caller's words in a voice V never speaks with, so they are never taken for V's own echo.
const CALLER_SPEAKERS = Object.freeze(['zh_male_m191_uranus_bigtts', 'zh_female_vv_uranus_bigtts']);
// About half a minute of speech. A longer message is said up to here; the whole of it goes as text.
export const TYPED_SPOKEN_CHARS = 160;

/** The speaker for the caller's typed words: one that is not V's. */
export function callerSpeaker(vSpeaker) {
  return CALLER_SPEAKERS.find(speaker => speaker !== vSpeaker) ?? CALLER_SPEAKERS[0];
}

/** What is said of a typed message: all of it, or its first sentences and a word that more was written. */
export function spokenPart(text, limit = TYPED_SPOKEN_CHARS) {
  const words = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (Array.from(words).length <= limit) return {text: words, whole: true};
  const head = Array.from(words).slice(0, limit).join('');
  const cut = Math.max(...['。', '！', '？', '!', '?', '；', '\n'].map(mark => head.lastIndexOf(mark)));
  return {text: `${cut > limit / 3 ? head.slice(0, cut + 1) : head}……后面还有，我打字发给你了。`, whole: false};
}

// One Seed TTS transport. Ultra consumes PCM as it arrives. A typed caller
// instead needs a single buffer to insert into the other end of the call.
export function createPcmSpeech({apiKey, fetchImpl = fetch, timeoutMs, sampleRate, uid, randomId = randomUUID}) {
  if (!apiKey) return null;
  return async function speak(text, {speaker, signal, onPcm, speechRate = 0, dispatcher}) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(ENDPOINT, {method: 'POST', ...(dispatcher && {dispatcher}), signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: {'Content-Type': 'application/json', 'X-Api-Key': apiKey, 'X-Api-Resource-Id': RESOURCE, 'X-Api-Request-Id': randomId()},
      body: JSON.stringify({user: {uid}, req_params: {text, speaker, audio_params: {format: 'pcm', sample_rate: sampleRate, ...(speechRate ? {speech_rate: speechRate} : {})}}})});
    if (!response.ok || !response.body) throw Error(`TTS HTTP ${response.status}`);
    let pending = '', carry = Buffer.alloc(0);
    const line = raw => {
      if (!raw.trim()) return;
      let frame;
      try { frame = JSON.parse(raw); } catch { throw Error('语音合成返回无效'); }
      if (frame.code && frame.code !== 20000000) throw Error(`TTS ${frame.code}`);
      if (!frame.data) return;
      const bytes = Buffer.concat([carry, Buffer.from(frame.data, 'base64')]), even = bytes.length - bytes.length % 2;
      carry = bytes.subarray(even);
      if (even) onPcm(bytes.subarray(0, even));
    };
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      lines.forEach(line);
    }
    line(pending);
  };
}

export function createTypedSpeech({apiKey, fetchImpl, timeoutMs = 8000, sampleRate = 16000, randomId} = {}) {
  const say = createPcmSpeech({apiKey, fetchImpl, timeoutMs, sampleRate, randomId, uid: 'v-voice-typed'});
  return say && (async (text, {speaker = CALLER_SPEAKERS[0], signal} = {}) => {
    const pieces = [];
    await say(text, {speaker, signal, onPcm: pcm => pieces.push(pcm)});
    if (!pieces.length) throw Error('语音合成没有声音');
    return Buffer.concat(pieces);
  });
}
