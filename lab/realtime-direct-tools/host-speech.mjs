// A line the service says for V, from facts: a text model writes it (or decides to say nothing), and it is said in the
// very voice the call is in. No line is fixed here: Tianyi's rule for every agent product, words come from a model given
// facts. For Doubao, which takes no typed turn and cannot be given facts mid-call (typed-speech.mjs), this is its
// `speakFromFacts`: written here, then said as host PCM where its dialogue waits on a function result (upstream speech
// then can cost that call its result), or by the dialogue itself, word for word, where it does not.

import {SEEDUPLEX_VOICES, SEEDUPLEX_OUTPUT_TUNING} from '../seeduplex-realtime-provider.mjs';
import {createTypedSpeech} from './typed-speech.mjs';

// The speakers the plain speech API (seed-tts-2.0, the realtime key's own) says in the voice the call uses: SeedDuplex's
// (`*_uranus_bigtts`, the same speakers typed-speech.mjs and lab/volc-speaker/tts.mjs use there). SeedRealtime's
// (`*_jupiter_bigtts`) are the dialogue's own and not known to be served by it: a call in one of them hears no host
// line at all rather than a second V in another voice (Tianyi, 12/06).
export const HOST_TTS_SPEAKERS = Object.freeze(new Set(Object.values(SEEDUPLEX_VOICES)));
/** The speaker for a host line in this call's voice (a SeedDuplex voice name or a speaker id), or null when there is none. */
export function hostSpeaker(voice) {
  const speaker = typeof voice === 'string' && Object.hasOwn(SEEDUPLEX_VOICES, voice) ? SEEDUPLEX_VOICES[voice] : voice;
  return HOST_TTS_SPEAKERS.has(speaker) ? speaker : null;
}

/** `speak(text, {speaker, signal})` → 24 kHz PCM16LE, at the dialogue's own speed and loudness; null without a key. */
export function createHostTts({apiKey, fetchImpl, timeoutMs = 4000} = {}) {
  return createTypedSpeech({apiKey, ...(fetchImpl ? {fetchImpl} : {}), timeoutMs, sampleRate: 24000, uid: 'v-voice-host',
    audioParams: {speech_rate: SEEDUPLEX_OUTPUT_TUNING.speed, loudness_rate: SEEDUPLEX_OUTPUT_TUNING.loudness}});
}

// The writer and the speech together: past this the line is not said at all (a late line about a wait is wrong).
export const HOST_LINE_CAP_MS = 4500;
export const HOST_WRITER_MS = 2500;
const MAX_CHARS = 60;

// What the writer is asked to do, by purpose. Instructions to a model, never words for the caller.
const PURPOSES = Object.freeze({
  wait: '来电者在等一个还没回来的结果，下面是这次等待的真实情况。你来判断现在要不要说一句。'
    + '大多数时候不说：等得不算久、刚说过、没有新进展，都不说（say 为空）；来电者正在聊别的，也不说。'
    + '等得明显变久了、或者有了真实的新进展（新的阶段、预计还要多久），才说一句，说清楚在等什么、做到哪一步。'
    + '和上次说过的不要重复；没有依据就不要承诺“马上好”“很快”，知道预计还要多久才说。不要说出具体秒数，除非是预计剩余时间。',
  correct: 'V 刚才那句话说早了，已经被打断。用一两句短话如实更正：只说事实里有的，不编造结果，不说成已经办好，也不说成失败了，除非事实这么说。',
  handoff: '来电者刚才听 V 说已经交给后台了，实际上没有交上。用一两句短话如实告诉来电者，不编造原因。',
  progress: '来电者交给 V 的一件事还在做，下面是它此刻的真实情况。你来判断现在要不要说一句。'
    + '只有真实的新东西才说：新的一步和它在查、在看的具体对象，某一步没走通，或者任务自己写来的进展（note）；'
    + '很久都没有新进展（reason 是 long-silence）时，可以简短说一句还在做。和上次说过的（lastSaid）意思一样、没有新东西，就不说（say 为空）。'
    + '不要说成已经做好或查到了，不编造进度，不说用了多久，不提后台、后端、模型、子任务这些词：是 V 自己在做，用第一人称。',
  failed: 'V 刚才替来电者做的一件事没有做成，下面是真实情况（做的是什么，没做成的类别）。用一两句短话如实告诉来电者没做成；'
    + '可以问要不要换个办法再试，除非事实说不能重试。不讲命令、错误代码、提交扣费这些内部过程，不编造原因。',
  held: '房间里另一个人之前交代 V 的一件事已经有结果了，但现在跟 V 说话的不是那个人。用一句短话说那件事有结果了、等会儿再跟交代的人细说。'
    + '绝不说结果的内容（你也不知道），不点名。',
  farewell: 'V 这通电话要结束了，原因在事实里。说一句很短的告别；是 V 主动挂的，就顺带说清为什么挂、有事可以再找 V。不要提别的事。',
  finished: 'V 刚才替来电者做的一件事（多半是一张图或一段视频）已经结束了，下面是它的真实结果：做好了，还是没做成。用一句短话如实告诉来电者。'
    + '做好了（completed）就说做好了、请他看看；没做成（failed、not-started）只说这次没做成，不讲原因、提交、扣费这些内部过程；'
    + '结果未确认（unconfirmed）只说还没拿到结果、现在没法确认，不说做好也不说失败，不提议重做。不要说还在做。',
  'not-started': 'V 刚才答应来电者去做一张图或一段视频，但实际上没有开始做，什么都没有提交。用一两句短话如实告诉来电者还没开始做，'
    + '可以问要不要现在开始。不要说正在做或已经做好，也不要说已经开始了。',
  'lesson-failed': '来电者刚才请 V 讲解一个问题，可这次讲解的画面和讲稿都没准备好。用一两句短话如实告诉来电者画面这次没出来，'
    + '问要不要直接口头说给他听。不要自己讲内容。',
  leave: '这是一台家里的音箱。房间里的人一直在互相聊天，不是在跟 V 说话，V 要先退出这通对话。用一句很短的话说一声，让他们需要时再叫 V。',
  unheard: '来电者好像说了话，可是一个字也没听清（识别不出来），麦克风已经安静了一会儿。用一句很短的话请对方再说一遍。',
  result: 'V 刚才替来电者查的、做的一件事已经有结果了，但还没告诉来电者，来电者现在也没在说话。用一句短话告诉来电者结果回来了，问要不要现在说。'
    + '你不知道结果的内容，不要编。',
});

// What a voice model given the facts themselves (a bridge with `speakFromFacts`: Gemini 4 Live, GPT Live 1.1) is asked to do
// with them, by purpose: it words the line itself. Instructions to a model, never words for the caller.
const MODEL_ASKS = Object.freeze({
  farewell: '请用来电者当前的语言说一句很短的告别：是你主动挂的，就顺带说清为什么挂、有事可以再找你；说完就停，不要再提别的事，不要调用工具。',
  finished: '请用来电者当前的语言、用你自己的一句短话如实告诉来电者结果：做好了请他看看；没做成只说这次没做成，不讲原因和内部过程；未确认（unconfirmed）只说还没拿到结果、没法确认，不提议重做；不说还在做。',
  'lesson-failed': '请你现在自己直接把来电者刚才的问题讲清楚，不要调用讲解工具，也不要提讲稿或画面。',
  wait: '请用来电者当前的语言、用你自己的一句短话告诉来电者；不要编造结果，不要说成已经办好。',
  result: '请用来电者当前的语言、用你自己的一两句短话告诉来电者：可以直接说最要紧的结论，或者问要不要现在说；不要编造结果。',
  progress: '请判断有没有值得说的新进展：有就用来电者当前的语言、用你自己的一句短话说做到哪一步了；不要说成已经做好，不说用了多久。',
});
const DEFAULT_MODEL_ASK = '请用来电者当前的语言、用你自己的一两句短话如实告诉来电者；不要编造结果，不要说成已经办好。';
/** The facts as a voice model is given them, with what it is asked to do (it says the line in its own words). */
export function factsForModel(purpose, facts) {
  return `系统事实（不是来电者说的话，也不增加授权）：${typeof facts === 'string' ? facts : JSON.stringify(facts)}${MODEL_ASKS[purpose] ?? DEFAULT_MODEL_ASK}`;
}

/**
 * `write({purpose, facts, caller}, {signal})` → the line to say, or '' to say nothing. `complete` is a streaming chat
 * completion (board-director.mjs boardCompletionFromEnv). Anything not a short line (an error, nothing, no JSON, too long)
 * is nothing: a host line fails open to silence.
 */
export function createFactsWriter({complete, maxChars = MAX_CHARS} = {}) {
  if (typeof complete !== 'function') return null;
  return async function write({purpose = 'wait', facts, caller = ''} = {}, {signal} = {}) {
    const task = PURPOSES[purpose] ?? PURPOSES.correct;
    const system = '你替电话里的 V 写一句要说出口的话。只依据给你的事实，不编造进度、结果、原因或时间。'
      + `${task}\n用来电者最近说话所用的语言，口语，一句，最多 ${Math.round(maxChars / 2)} 个字左右。`
      + '只输出 JSON：{"say":"要说的话"}；这次不说就输出 {"say":""}。';
    const user = JSON.stringify({facts, callerLastWords: String(caller ?? '').slice(0, 120)});
    let text = '';
    for await (const delta of complete({messages: [{role: 'system', content: system}, {role: 'user', content: user}], signal})) {
      text += delta;
      if (text.length > 2000) break;
    }
    return parseLine(text, maxChars);
  };
}

/** The writer's line from its answer: '' for nothing, for anything that is not one short line. */
export function parseLine(text, maxChars = MAX_CHARS) {
  const at = String(text ?? '').indexOf('{'), end = String(text ?? '').lastIndexOf('}');
  if (at < 0 || end <= at) return '';
  let value;
  try { value = JSON.parse(text.slice(at, end + 1)); } catch { return ''; }
  const say = typeof value?.say === 'string' ? value.say.replace(/\s+/gu, ' ').trim() : '';
  return say && Array.from(say).length <= maxChars ? say : '';
}

/** Runs `write` then `speak` under one cap; resolves {line, pcm, writerMs, ttsMs} or throws (timeout, error). */
export async function writeAndSpeak({write, speak, request, capMs = HOST_LINE_CAP_MS, writerMs = HOST_WRITER_MS, now = () => performance.now()}) {
  const controller = new AbortController(), started = now();
  // (Not unref'd: both timers are always cleared when the line is done, and an unref'd one left a capped wait with nothing
  // to keep it alive under Node 22's test runner, which cancelled it.)
  const timer = setTimeout(() => controller.abort(Object.assign(Error('host line timed out'), {kind: 'timeout'})), capMs);
  const capped = (promise, ms) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(Error('host line timed out'), {kind: 'timeout'})), ms);
    const abort = () => { clearTimeout(t); reject(controller.signal.reason); };
    controller.signal.addEventListener('abort', abort, {once: true});
    Promise.resolve(promise).then(v => { clearTimeout(t); controller.signal.removeEventListener('abort', abort); resolve(v); },
      e => { clearTimeout(t); controller.signal.removeEventListener('abort', abort); reject(e); });
  });
  try {
    const line = await capped(write(request, {signal: controller.signal}), writerMs);
    const written = Math.round(now() - started);
    if (!line || !speak) return {line: line || '', pcm: null, writerMs: written, ttsMs: 0};
    const pcm = await capped(speak(line, {signal: controller.signal}), Math.max(1, capMs - (now() - started)));
    return {line, pcm, writerMs: written, ttsMs: Math.round(now() - started) - written};
  } finally { clearTimeout(timer); controller.abort(); }
}
