import { createNoiseStormGate } from "./noise-storm-gate.mjs";
import { createSpeechEvidence, FRAME_MS as EVIDENCE_FRAME_MS } from "./realtime-direct-tools/speech-evidence.mjs";
import { randomUUID, createHash } from "node:crypto";
import { TOOL_RESULT_MAX_BYTES } from "./realtime-direct-tools/search-result.mjs";
const BACKGROUND_ACK = "好，我去看看。";

export const SEEDUPLEX_MODEL = "1.2.6.1";
export const SEEDUPLEX_UPSTREAM =
  "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue";
export const SEEDUPLEX_RESOURCE_ID = "volc.speech.dialog";
export const SEEDUPLEX_VOICES = Object.freeze({
  xiaohe: "zh_female_xiaohe_uranus_bigtts",
  companion: "zh_female_jiaochuannv_uranus_bigtts",
  vv: "zh_female_vv_uranus_bigtts",
  taozi: "zh_female_tianmeitaozi_uranus_bigtts",
  linjia: "zh_female_linjianvhai_uranus_bigtts",
  shunv: "zh_female_wenroushunv_uranus_bigtts",
  yunzhou: "zh_male_m191_uranus_bigtts",
});
export const SEEDUPLEX_VOICE = "xiaohe";
// The voices a caller may choose on the call page, in the order shown. Each one answered a short
// real call on this model before it was listed (11/23). A speaker this model does not know is not
// refused upstream: the session opens, the model answers in text, and no audio ever arrives (a
// silent call). So a caller's choice is checked against this list and nothing else is sent.
// A lesson script handed to the model as its tool's result (trait scriptAsResult): how it is to be read. The page was
// drawn sentence by sentence from the script, and its mark follows the words, so it is read word for word (as Gemini is
// told to read a script, gemini-live-provider.mjs flushNotice), only the voice its own.
export const READ_SCRIPT = '这是写好的讲稿，屏幕上的画面是按它一句一句准备的。现在从第一句开始逐字读完：每个字和顺序都照稿，不跳句、不换说法、不加开场白和结束语，不要先说“好”。“一次说一两句”不适用于讲稿，中途不要停下来等对方。语气自然、有轻重和停顿，但字句不改。读完不要再调用讲解工具。';
export const DOUBAO_PERSONAL_GREETING = "天懿，你好，我是 V，在呢。";
export const SEEDUPLEX_VOICE_CHOICES = Object.freeze([
  ["xiaohe", "小何 · 甜美活泼"],
  ["vv", "Vivi · 活泼灵动"],
  ["taozi", "桃子 · 甜美"],
  ["linjia", "邻家女孩 · 亲切"],
  ["shunv", "淑女 · 温柔"],
  ["yunzhou", "云舟 · 沉稳男声"],
].map(([id, label]) => Object.freeze({ id, label })));
export function seeduplexVoice(voice = SEEDUPLEX_VOICE) {
  if (!SEEDUPLEX_VOICE_CHOICES.some(choice => choice.id === voice)) throw new Error("不支持这个豆包音色");
  return voice;
}

const INPUT_FRAME_BYTES = 640;
// Input held back by a stalled uplink (the phone's TCP connection over a lossy route) arrives
// in one burst when the route recovers. What is older than this is stale: the model would hear
// the caller seconds late for half a minute. Keep the newest part and drop the rest, instead of
// ending the call (11/21: a 13 s stall arrived at once, passed the old 10 s limit, call closed).
const MAX_PENDING_INPUT_BYTES = 16_000 * 2 * 4;
// After a recognised utterance taken for V's own voice, the model's answer to it starts within
// a few hundred milliseconds. Only a response that begins inside this window is that answer.
const PLAYBACK_ECHO_REPLY_MS = 4_000;
// Speech read out for us that the service may stop making by itself (haltedSpeech()): kept when this long, taken as
// stopped after this long with no audio once a caller turn has opened (SCRIPT_HALT_MS), or with no turn at all and
// no end (SCRIPT_STALL_MS: it makes speech several times faster than it is played, without pauses, and ends it with
// output_audio.done), resumed only with this much left, at most so often.
const SCRIPT_MIN_CHARS = 40, SCRIPT_HALT_MS = 1_500, SCRIPT_STALL_MS = 3_000, SCRIPT_MIN_REST = 12, SCRIPT_MAX_RESUMES = 3;
const SENTENCE_END = /[。！？!?；;\n]/u;
// The model's own answer begun and then nothing at all from the service for this long, no tool of ours outstanding,
// the caller's audio still arriving: the service has stalled, and the call is reconnected to the same conversation.
// (Call 15376af1, 12-08: 0.8 s of an answer, then 72 s of nothing until the caller hung up; production had four such
// calls end that way in 12-01..12-08. A healthy answer sends audio every few hundred ms until its done.)
const SPEECH_STALL_MS = 15_000;
// A reply the service opened (response.created) and then sent nothing of, not a word, not audio, not a tool call, not its
// done, this long after, while the caller's line is quiet: the service has stalled before the answer began, and the call
// is reconnected as for a stalled answer. A healthy reply sends its first output within about two seconds. (Candidate
// ff23aaa5, 12-09: V's hand-off line stopped after 2 s; every caller turn after it opened a reply that never said a word,
// and a recognised turn every 0.4 s brought phantom words. Production d1b04a4d of 12-08: the caller waited 18 s for such
// a reply and hung up; 7 calls in 12-01..12-09 waited 12–147 s.)
const REPLY_STALL_MS = 8_000;
// A caller turn the service opened over a reply of V's it still held open (its own answer, or speech read out for us),
// and that has not finished this long after: the service has stopped making both, and goes on hearing nothing (12-07..08
// Candidate: such turns finished 4 times in 42, production 4 in 8, never one still open at 15 s; calls e1f64384 and
// 15376af1 of 12-08: 54 s and 72 s of the caller unanswered, in a room with family and a TV). Raw API probes
// (scripts/candidate/seed-halt-probe.mjs) never reach this state: the service cancels the reply at once and the turn
// finishes when the talk stops, so it is not something the caller's room does to the service by itself. The call is
// reconnected to the same conversation, as for a stalled answer. A turn opened while V was quiet is never cut short:
// people talking on for a minute are waited for (f07c7da7: 44 s, answered when they stopped).
const STUCK_TURN_MS = 12_000;
// A model that does not end the caller's turn by itself (request.forcedTurnEnd, SeedRealtime): once the caller's line has
// been quiet this long (no frame of ours above VOICE_RMS), nothing of V is still being heard or made, and no tool is out,
// the turn is ended with input_audio_buffer.commit, the documented forced end of turn, once per turn. SeedDuplex ends
// such turns itself (an empty completed for a turn opened on nothing); SeedRealtime leaves them open, and while one is
// open it neither answers nor goes on with V's line. Its own adapter did this until 12-06 (64 times on production
// 12-02..05; 58 brought the caller's words a median 0.6 s later); SeedDuplex's adapter, which SeedRealtime uses since,
// did not, and such turns were left open until the call ended (12-06..08) or the call was reconnected (12-09: 21
// reconnects in 7 of 10 calls, each cutting V off). The reconnect (STUCK_TURN_MS) stays for a turn this does not end.
// A turn that opened over V's voice (or just after it) may hold nothing but V's own line coming back from a loud phone
// speaker; ended, the model would take it for the caller's and answer it (synthetic App calls of 12-09 at -20 dB echo:
// V answered itself sentence after sentence). Its words, once recognised, are checked against V's line
// (playbackEchoAfterLike): V's own line is echo, as a scrap of it is while it plays, and its answer is never played.
// Speech read out for us (a lesson, a result) that the service stopped as the turn opened is resumed by the session
// once the echo's answer is dropped, from the start if none of it was made (haltedSpeech()).
const TURN_END_QUIET_MS = 2_000;
// V's audio made this recently still counts as V speaking (the phone may not yet have said it is playing). A commit that
// does not end the turn is not sent again until V has spoken since: the stuck-turn watch takes over.
const TURN_END_SPEECH_MS = 2_000;
// A turn that opened over V's line is ended this way once V has stopped too, before it is taken for stuck: the commit is
// sent again if V spoke after the last one, and the reconnect waits this long after it. (Production 12-11: 8 of the 9
// reconnects outside the night's turn storm came within 2 s of the phone finishing V's line, on turns open 19–50 s, before
// any commit had been sent since V stopped; a commit brings the turn back in 72% of cases, ~2.2 s later on average.)
const STUCK_AFTER_COMMIT_MS = 3_000;
// A reply of V's that V dropped itself (retireReply()) is left for the service to finish making. Speech read out while it
// is still being made is not said: the service replaces that reply with it and closes it at once, no audio (SeedRealtime
// raw probe 12-11: a lesson committed 2 s after the drop, the answer still being made, was never heard). So it waits until
// the reply has made nothing for RETIRED_SETTLE_MS (SeedRealtime makes one answer in pieces, the next 20 ms after a done),
// and at most RETIRED_HOLD_MS from the drop.
const RETIRED_SETTLE_MS = 400;
const RETIRED_HOLD_MS = 12_000;
// A turn is only taken for stuck once the caller has stopped speaking this long and the service still has not ended it
// (it ends a finished sentence in about 1–1.6 s). One that stays open longer than STUCK_TURN_HARD_MS goes regardless.
// (Synthetic call ff9ca87b, 12-08 23:2x: a 12-s request was cut by the reconnect as it ended and never heard at all.)
const STUCK_QUIET_MS = 3_000;
const STUCK_TURN_HARD_MS = 45_000;
// A turn not opened over a reply of V's is taken for stuck too once the caller has been quiet this long with it still open
// (synthetic call 5abfd240: "做到哪了" opened a turn while a progress line stood still upstream; the turn stayed open 60 s,
// the question was never heard, and nothing marked it as opened over a reply).
const STUCK_IDLE_MS = 6_000;
// A fifth of a second of audio waiting to be sent is a backlog.
const INPUT_BACKLOG_BYTES = 16_000 * 2 / 5;
const MAX_TOOL_CALLS = 100;
const MAX_TOOL_RESULT_BYTES = TOOL_RESULT_MAX_BYTES;
const MAX_CONSULT_RESULT_CHARS = 8_000;
const MAX_UPSTREAM_MESSAGE_BYTES = 1_048_576;
// How long 主动说话's switch waits for the line to be free before it answers with the setting the call still has.
const SWITCH_WAIT_MS = 8_000;
const CALL_LOG_LINES = 16;
// Speaking up about a change takes a steady two frames a second (raw API 12/03, a rule said once and four digit cards
// shown with nobody talking: at 2 fps 12/12 read in 2.3-4.4 s; at the phone's 1 fps 3/4, 4.8 s). The phone sends at
// most one a second, so with 主动说话 on the newest frame is shown again between the phone's frames (12/12, 3.8 s), not
// past this age (the phone's slowest pace is one in 6 s), so a camera that stopped is not shown on.
const LIVE_REPEAT_MS = 6_500;
const FRAME_GAP_MS = 500;
// A photo is one capture: kept in the video stream this long, while the caller's question about it reaches the model.
const STILL_MS = 10_000;
// With 主动说话 on, a caller turn with fewer voiced 20 ms frames than this since the caller's last turn is one the model
// opened itself (a real utterance has dozens; the model's own turns come on a silent line). Level per frame, not words.
const OWN_TURN_MAX_VOICED = 5;
const VOICE_RMS = 600;
// A caller turn's words are checked against the voice in what the service was sent for it (speech-evidence.mjs): from
// this long before the service said the turn opened (it says so a second or so after the sound) until it completed.
// Judged only over at least WORDLESS_MIN_MS of audio (a turn the line did not carry is not judged).
const WORDLESS_LOOKBACK_MS = 1_500, WORDLESS_MIN_MS = 500;

// The native model sometimes represents "do not join this side conversation"
// as an aside. It is a listening disposition, not a new spoken answer. Keep
// ordinary parenthesized answers and mixed speech intact.
export function nativeListeningAside(text) {
  const value=String(text??'').trim();
  if(value.length>160||!/^[(（][^()（）]+[)）]$/u.test(value))return false;
  return /^(?:继续安静|保持安静|安静(?:等候|等着|等待)|静静倾听|继续倾听|不(?:插话|接话|回应|介入))/u.test(value.slice(1,-1).trim());
}

// Provider messages can contain prompts or credentials. Persist only a code and
// a fixed classification, never an arbitrary upstream message.
export function classifySeeduplexError(event = {}) {
  const detail = event.error ?? event;
  const code = String(detail.code ?? event.code ?? "");
  const upstreamCode = /^\d{3,8}$/.test(code) ? code : undefined;
  const message = typeof detail.message === "string" ? detail.message : "";
  const clientError = /InvalidSpeaker|ExceededConcurrentDurationLimit|invalid.parameter|api.key|unauthoriz/i.test(message);
  const inputTimeout = /NoAudioInputTooLong|stream recv timeout|Abnormal silence audio/i.test(message);
  const recoverable = !clientError && (inputTimeout || /^5\d{2}(?:\d{5})?$/.test(code));
  return { upstreamCode, category: clientError ? "configuration" : inputTimeout ? "input-timeout" : recoverable ? "upstream-transient" : "upstream-rejected", recoverable };
}
// The runtime asks the voice agent for "at most one short natural backchannel
// ... vary it". A single constant defeated that: every delegated turn spoke the
// identical sentence, which is what made the assistant sound canned. Rotate
// instead, so consecutive consults never repeat.
export const SEEDUPLEX_WORKING_SPEECH_VARIANTS = Object.freeze([
  "好，我看一下。",
  "稍等，我查查。",
  "嗯，我来看看。",
  "我找一下啊。",
  "让我确认一下。",
]);
let seeduplexWorkingSpeechCursor = Math.floor(Math.random() * SEEDUPLEX_WORKING_SPEECH_VARIANTS.length);

export function nextSeeduplexWorkingSpeech() {
  const value = SEEDUPLEX_WORKING_SPEECH_VARIANTS[seeduplexWorkingSpeechCursor];
  seeduplexWorkingSpeechCursor =
    (seeduplexWorkingSpeechCursor + 1) % SEEDUPLEX_WORKING_SPEECH_VARIANTS.length;
  return value;
}

function optionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function resolveSeeduplexApiKey(providerConfig = {}, env = process.env) {
  return (
    optionalString(providerConfig.apiKey) ??
    optionalString(env.VOLCENGINE_REALTIME_API_KEY) ??
    optionalString(env.DOUBAO_SPEECH_API_KEY) ??
    optionalString(env.VOLCENGINE_TTS_API_KEY)
  );
}

export function resolveSeeduplexVoice(value) {
  const normalized = optionalString(value)?.toLowerCase() ?? "xiaohe";
  const speaker = SEEDUPLEX_VOICES[normalized];
  if (!speaker) {
    throw new Error(`Unsupported Seeduplex voice: ${normalized}`);
  }
  return { id: normalized, speaker };
}

/**
 * SeedRealtime (1.3.0.0) is SeedDuplex's full-duplex dialogue with pictures: the same session, events and audio on
 * another address (raw API 12/06, scripts/candidate/seed-protocol-probe.mjs; docs/candidates/seedrealtime-on-seeduplex-20261206.md).
 * This adapter speaks to it with a profile: its address, model, the speaker (its own voices) and the camera's video.
 * Without the resource header it is the documented connection; the header is accepted all the same.
 */
export const SEED_REALTIME_UPSTREAM = "wss://openspeech.bytedance.com/api/v3/realtime";
export const SEED_REALTIME_PROFILE = Object.freeze({upstream:SEED_REALTIME_UPSTREAM,model:"1.3.0.0",resourceId:null,vision:Object.freeze({frameRate:2})});

export function buildSeeduplexSession(providerConfig, request, profile = null) {
  const expected = profile?.model ?? SEEDUPLEX_MODEL;
  const model = optionalString(providerConfig.model) ?? expected;
  if (model !== expected) {
    throw new Error(`Unsupported Seeduplex model: ${model}`);
  }
  // A profile names its speaker itself (SeedRealtime's voices are its own, chosen on the call page).
  const voice = profile?.speaker ? {speaker:profile.speaker} : resolveSeeduplexVoice(providerConfig.voice);
  const language = optionalString(request.language)?.toLowerCase();
  const instructions = [
    optionalString(request.instructions),
    "语言规则：根据用户最近一句话的语言作答。用户说中文时，所有回复都必须使用中文，包括调用工具前的确认、等待提示和最终回答；不要在中文请求后默认使用英文开场白，不要说 Let me check、Sure 或 I will。用户使用其他语言时再跟随该语言。",
    language?.startsWith("zh")
      ? "重要语言规则：本次通话指定中文。整个会话只能使用中文，包括调用工具之前的简短确认、等待提示和最终回答。禁止使用英文开场白；不要说 Let me check、Sure 或 I will。"
      : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
  const tools = (request.tools ?? []).map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
  return {
    type: "session.create",
    session: {
      model,
      instructions,
      audio: {
        input: { format: { type: "pcm", rate: 16_000 } },
        output: {
          format: { type: "pcm", rate: 24_000 },
          voice: voice.speaker,
          speed: 0,
          loudness: 0,
        },
      },
      tools,
    },
    // The camera's frames (input_image_buffer.append) and the model speaking up about them on its own.
    ...(profile?.vision ? {extension: {video: {frame_format: "JPEG", frame_rate: profile.vision.frameRate ?? 2}, extra: {enable_proactive_speak: profile.proactive === true}}} : {}),
  };
}

/** Downsample signed PCM16LE from 24 kHz to 16 kHz while preserving chunk state. */
export class Pcm24To16Resampler {
  #pending = [];

  push(audio) {
    if (!Buffer.isBuffer(audio) || audio.length % 2 !== 0) {
      throw new Error("Seeduplex input must be PCM16LE");
    }
    for (let offset = 0; offset < audio.length; offset += 2) {
      this.#pending.push(audio.readInt16LE(offset));
    }
    const groups = Math.floor(this.#pending.length / 3);
    const output = Buffer.allocUnsafe(groups * 4);
    for (let group = 0; group < groups; group += 1) {
      const base = group * 3;
      output.writeInt16LE(this.#pending[base], group * 4);
      output.writeInt16LE(
        Math.round((this.#pending[base + 1] + this.#pending[base + 2]) / 2),
        group * 4 + 2,
      );
    }
    if (groups) this.#pending.splice(0, groups * 3);
    return output;
  }
}

/** A 16 kHz hardware source already matches the upstream input rate. */
class Pcm16Passthrough {
  push(audio) {
    if (!Buffer.isBuffer(audio) || audio.length % 2 !== 0) {
      throw new Error("Seeduplex input must be PCM16LE");
    }
    return audio;
  }
}

function inputResampler(request) {
  return request.inputSampleRate === 16_000 ? new Pcm16Passthrough() : new Pcm24To16Resampler();
}

/** The pinned service labels output as PCM but sends float32 little-endian. */
export function decodeSeeduplexFloat32Pcm(encoded) {
  if (typeof encoded !== "string") throw new Error("Invalid Seeduplex audio frame");
  const input = Buffer.from(encoded, "base64");
  if (!input.length || input.length % 4 !== 0 || input.length > 480_000) {
    throw new Error("Invalid Seeduplex audio frame");
  }
  const output = Buffer.allocUnsafe(input.length / 2);
  for (let offset = 0; offset < input.length; offset += 4) {
    const sample = input.readFloatLE(offset);
    if (!Number.isFinite(sample)) throw new Error("Invalid Seeduplex audio sample");
    const bounded = Math.max(-1, Math.min(1, sample));
    output.writeInt16LE(
      bounded < 0 ? Math.round(bounded * 32768) : Math.round(bounded * 32767),
      offset / 2,
    );
  }
  return output;
}

async function createDefaultWebSocket(url, options) {
  // production-worker is a sibling of the pinned OpenClaw runtime. Keeping the
  // dependency inside that runtime avoids a second, independently drifting ws.
  const { WebSocket } = await import("ws");
  return new WebSocket(url, options);
}

function serializeToolResult(result) {
  const text = typeof result === "string" ? result : JSON.stringify(result);
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_TOOL_RESULT_BYTES) {
    throw new Error("Seeduplex tool result is too large");
  }
  return text;
}

export function buildSeeduplexAgentConsultPrompt(args = {}) {
  const question =
    optionalString(args.question) ??
    optionalString(args.prompt) ??
    optionalString(args.query) ??
    optionalString(args.task) ??
    optionalString(args.request);
  if (!question) throw new Error("Seeduplex agent consult requires a question");
  const context = optionalString(args.context);
  const responseStyle = optionalString(args.responseStyle);
  const confirmationId = optionalString(args.confirmationId);
  return [
    "Live voice request during a Gateway-relay Talk session.",
    "Act as the configured OpenClaw agent for this user. Use available tools when the request asks you to do work.",
    "Return only the concise terminal result that the realtime voice agent should speak. Preserve failures, limits, numbers, and pending approvals.",
    "Answer in the same language as the user's request. If the user speaks Chinese, the terminal result must be Chinese.",
    responseStyle ? `Spoken style: ${responseStyle}` : undefined,
    context ? `Additional realtime context:\n${context}` : undefined,
    confirmationId ? `Server-issued voice confirmation id: ${confirmationId}` : undefined,
    `User request:\n${question}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildAgentConsultProviderResult(result) {
  const text = optionalString(result?.text);
  if (!text) {
    return {
      error: "The OpenClaw agent consult ended without a confirmed result. Do not claim success.",
    };
  }
  return { result: text.slice(0, MAX_CONSULT_RESULT_CHARS) };
}

function spokenToolResult(result) {
  if (typeof result === "string") return optionalString(result);
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  return (
    optionalString(result.result) ??
    optionalString(result.text) ??
    (optionalString(result.error)
      ? `OpenClaw Agent 没有完成：${optionalString(result.error)}`
      : undefined)
  );
}

function hasChinese(value) {
  return /[\u3400-\u9fff]/u.test(value);
}

export function stripEnglishLeadIn(text, request) {
  if (!hasChinese(request)) return text;
  const paragraphs = text.split(/\n\s*\n/gu).map((value) => value.trim()).filter(Boolean);
  const chineseParagraphs = paragraphs.filter((paragraph) => {
    const chineseCharacters = paragraph.match(/[\u3400-\u9fff]/gu)?.length ?? 0;
    const latinWords = paragraph.match(/[A-Za-z]{2,}/gu)?.length ?? 0;
    return chineseCharacters >= 2 && latinWords <= Math.max(4, chineseCharacters / 3);
  });
  const candidate = chineseParagraphs.length > 0 ? chineseParagraphs.join("\n\n") : text;
  const firstChinese = candidate.search(/[\u3400-\u9fff]/u);
  if (firstChinese < 0) {
    return "处理已完成，但没有返回可播报的中文结果，请再试一次。";
  }
  if (firstChinese === 0) return candidate.trim();
  const prefix = candidate.slice(0, firstChinese);
  if (!/[A-Za-z]/u.test(prefix)) return candidate.trim();
  return candidate.slice(firstChinese).replace(/^[\s:：*#-]+/u, "").trim();
}

export class SeeduplexRealtimeVoiceBridge {
  constructor(request, options = {}) {
    // This voice reads about 150 ms a character (12-08: 141–152); measured again from each script it finishes.
    this.scriptMsPerChar = 150;
    this.request = request;
    this.options = options;
    this.socket = null;
    this.connected = false;
    this.ready = false;
    this.terminal = false;
    this.closeNotified = false;
    this.resampler = inputResampler(this.request);
    // A noisy line (a taxi) whose noise the service keeps taking for the caller: gated while that lasts (noise-storm-gate.mjs).
    this.noiseGate = request.noiseGate ? createNoiseStormGate({ onChange: info => this.#diagnostic({ stage: `noise-gate-${info.state}`, ...info, state: undefined }) }) : null;
    // Whether a voice is in what the service is sent (speech-evidence.mjs): each recognised turn is logged with it, and
    // with trait wordless:'drop' a turn with words and no voice under them (a phone rubbing on clothes, 12-12) is not the
    // caller's: its answer is dropped like the answer to a noise turn.
    this.voiceEvidence = createSpeechEvidence({ sampleRate: 16_000 });
    this.wordlessDrop = request.wordless === "drop";
    this.pendingInput = Buffer.alloc(0);
    this.toolBatches = [];
    this.seenToolCalls = new Map();
    this.seenEvents = new Map();
    this.pendingToolCalls = new Map();
    this.backgroundTools = new Map();
    // Typed messages committed as speech whose recognised words are still to come (sendTypedSpeech).
    this.typedTurns = 0;
    this.typedTranscript = false;
    this.typedFlush = null;
    this.toolNoticeUsed = false;
    this.completedResponses = new Set();
    this.connectPromise = null;
    this.connectResolve = null;
    this.connectReject = null;
    this.connectTimer = null;
    this.abortController = new AbortController();
    this.agentConsultTail = Promise.resolve();
    this.skipNextResponseDone = false;
    this.cancelledOutputPending = false;
    this.outputClosed = false;
    this.bargeInPending = false;
    this.pendingWorkingSpeech = undefined;
    this.responseActive = false;
    this.injectedSpeech = false;
    this.script = null;
    this.greetingRequested = false;
    this.pendingGreeting = null;
    this.retiredResponses = new Set();
    this.inputStall = null;
    this.droppedInputMs = 0;
    this.droppedReportedAt = 0;
    this.playbackEchoAt = null;
    this.injectedCancelPending = false;
    this.audioResponseId = null;
    this.deliveredAudioResponseId = null;
    this.nativeAsideCandidates = new Map();
    this.nativeTextResponses = new Set();
    this.responseOwnerAnnounced = false;
    this.responseOwnerId = undefined;
    this.supportsToolResultContinuation = true;
    this.supportsToolResultSuppression = false;
    this.sessionId = null;
    this.reconnecting = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = [];
    this.producedAudio = false;
    this.contextDropped = false;
    this.greetAfterReconnect = false;
    this.outbox = [];
    this.startedAt = Date.now();
    this.lastInputAt = Date.now();
    this.inputMuted = false;
    this.inputTimer = null;
    this.lastFrameAt = 0;
    this.pacingTimer = null;
    this.cancelEventId = null;
    // A profile other than SeedDuplex's own (SEED_REALTIME_PROFILE): another address and model, and with `vision` the
    // camera's pictures and the switch for speaking up about them.
    this.profile = options.profile ?? null;
    this.proactive = false;
    this.carried = "";
    this.lastImage = null;
    this.lastImageAt = 0;
    this.heldFrame = null;
    this.questionPhoto = null;
    this.liveFrame = null;
    this.still = null;
    this.voicedFrames = 0;
    this.ownAnswerDrop = null;
    this.turnOpen = null;
    this.voiceOwedAt = null;
    this.closedTurn = null;
    // When V's own line, heard again, was recognised: the model's answer to it may call a tool with no id (forcedTurnEnd).
    this.echoAnswerAt = null;
    this.replyWait = null;
    this.upstreamReplyOpen = false;
    this.reopenWaiters = [];
    this.callLog = [];
    // A call the page dialled again after its link was cut (`resume`, from the lost call's lastWords(); trait `redial`):
    // the new dialog starts knowing what was said, the way switching 主动说话 on does, and says no greeting: the caller
    // takes it up where it was (12-08: 8 of 44 web calls on the Candidates' tunnels were cut, 87de3f98 among them, and
    // were dialled again by hand, the caller repeating what was going on).
    const resume = Array.isArray(options.resume?.callLog) ? options.resume : null;
    this.resumedCall = Boolean(resume);
    if (resume) {
      this.callLog = resume.callLog.slice(-CALL_LOG_LINES);
      this.proactive = Boolean(this.profile?.vision && resume.proactive);
      if (this.callLog.length) this.carried = "这通电话刚才断线，又接通了。断线前说过的话（按顺序）：\n" + this.callLog.map(({who, text}) => who + "：" + text).join("\n") +
        "\n接着这些往下说：不重新打招呼，不重复已经说过的话；来电者问起刚才没说完的事，从断开的地方接上。";
    }
    {
      // What was said, kept short, for a new dialog when 主动说话 is switched on (setProactive) or the call is dialled again.
      const said = request.onTranscript;
      request.onTranscript = (role, text, final, ...rest) => {
        if (final !== false && typeof text === "string" && text.trim() && !rest[1]?.own) {
          this.callLog.push({who: role === "user" ? "用户" : "V", text: Array.from(text.trim()).slice(0, 200).join("")});
          if (this.callLog.length > CALL_LOG_LINES) this.callLog.shift();
        }
        return said?.(role, text, final, ...rest);
      };
    }
  }

  /**
   * A picture from the camera (profile.vision). Live frames go at most two a second and never into a full socket; a
   * photo the caller chose while V is answering is the next question's, and waits for the caller to speak.
   */
  sendImage(jpeg, {still = false} = {}) {
    if (!this.profile?.vision || !this.ready || this.terminal || !Buffer.isBuffer(jpeg)) return false;
    if (still && this.responseActive && !this.captionItem) { this.questionPhoto = jpeg; this.still = null; return true; }
    this.questionPhoto = null;
    // The newest picture is kept for the video tick (#videoTick) even when this one is not sent now.
    if (still) { this.still = {jpeg, until: Date.now() + STILL_MS}; this.liveFrame = null; }
    else { this.still = null; this.liveFrame = {jpeg, at: Date.now()}; }
    return this.#appendImage(jpeg, still) || still || this.proactive;
  }

  // Between the phone's pictures: a chosen photo again until its question is in, and with 主动说话 on the newest live
  // frame again, so the model sees a steady two a second.
  #videoTick() {
    if (!this.profile?.vision || !this.ready || this.terminal) return;
    const now = Date.now();
    if (now - this.lastImageAt < FRAME_GAP_MS || (this.socket?.bufferedAmount ?? 0) > 256 * 1024) return;
    if (this.still && now >= this.still.until) this.still = null;
    if (this.still) return void this.#appendImage(this.still.jpeg, false);
    if (this.proactive && this.liveFrame && now - this.liveFrame.at < LIVE_REPEAT_MS) this.#appendImage(this.liveFrame.jpeg, false);
  }

  /** The camera still shows what was last sent: the model is shown it again, as the live stream would. */
  repeatImage() {
    return Boolean(this.lastImage) && this.#appendImage(this.lastImage, false);
  }

  /** A live frame the service held back while the caller's audio was late: shown when they start to speak. */
  holdFrame(jpeg) {
    if (this.profile?.vision && Buffer.isBuffer(jpeg)) this.heldFrame = {jpeg, at: Date.now()};
  }

  #appendImage(jpeg, force) {
    const now = Date.now();
    if (!this.ready || (this.socket?.bufferedAmount ?? 0) > 256 * 1024 || (!force && now - this.lastImageAt < 500)) return false;
    this.lastImageAt = now;
    this.lastImage = jpeg;
    this.heldFrame = null;
    this.#send({type: "input_image_buffer.append", frame_id: randomUUID(), image: jpeg.toString("base64")});
    return true;
  }

  // The caller starts to speak: what they ask about is the photo they chose, or the newest held-back frame.
  #releasePictures() {
    const photo = this.questionPhoto;
    this.questionPhoto = null;
    if (photo) { this.still = {jpeg: photo, until: Date.now() + STILL_MS}; this.liveFrame = null; return void this.#appendImage(photo, true); }
    const held = this.heldFrame;
    if (held && Date.now() - held.at <= 10_000) this.#appendImage(held.jpeg, true);
    else this.heldFrame = null;
  }

  /**
   * The caller's switch for V speaking up on its own about what the camera shows (profile.vision). On: a new dialog,
   * with what was said so far as text (opened again on the same dialog, the model often never spoke up: raw API 12/03,
   * 5 of 18). Off: the same dialog. Switched once the line is free (nobody speaking, no reply or tool under way).
   * Resolves to the setting the call has.
   */
  setProactive(on) {
    if (!this.profile?.vision || this.terminal) return Promise.resolve(false);
    this.wantProactive = on === true;
    const done = new Promise(resolve => {
      this.reopenWaiters.push(resolve);
      setTimeout(() => resolve(this.wantProactive ?? this.proactive), SWITCH_WAIT_MS).unref?.();
    });
    this.#switchProactive();
    return done;
  }

  #switchProactive() {
    clearTimeout(this.switchTimer);
    if (this.terminal || this.wantProactive === undefined) return;
    if (this.wantProactive === this.proactive) { this.wantProactive = undefined; if (!this.reconnecting) this.#settleSwitch(); return; }
    const busy = !this.ready || this.responseActive || this.captionItem || this.pendingToolCalls.size || this.toolBatches.length;
    if (busy) { this.switchTimer = setTimeout(() => this.#switchProactive(), 250); this.switchTimer.unref?.(); return; }
    this.proactive = this.wantProactive;
    this.wantProactive = undefined;
    if (this.proactive) {
      this.sessionId = null;
      this.carried = this.callLog.length ? "这通电话前面说过的话（打开主动说话之前，按顺序）：\n" + this.callLog.map(({who, text}) => who + "：" + text).join("\n") : "";
    }
    this.#diagnostic({stage: "proactive-switch", on: this.proactive});
    this.switching = true;
    this.#reopen();
  }

  #settleSwitch() {
    for (const resolve of this.reopenWaiters.splice(0)) resolve(this.proactive);
  }

  // A new connection asked for by the call (not a lost link): no attempt counted, nothing said again.
  #reopen() {
    this.reconnecting = true;
    this.ready = false;
    this.connected = false;
    this.pendingInput = Buffer.alloc(0);
    this.resampler = inputResampler(this.request);
    clearTimeout(this.pacingTimer); this.pacingTimer = null;
    const old = this.socket; this.socket = null;
    old?.close();
    this.responseActive = false;
    void this.#open();
  }

  connect() {
    if (this.terminal) return Promise.reject(new Error("Seeduplex session is closed"));
    if (this.ready) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
    });
    void this.#open();
    return this.connectPromise;
  }

  async #open() {
    const apiKey = resolveSeeduplexApiKey(this.request.providerConfig, this.options.env);
    if (!apiKey) return this.#fail(new Error("Seeduplex API key missing"));
    try {
      const createWebSocket = this.options.createWebSocket ?? createDefaultWebSocket;
      const socket = await createWebSocket(
        this.options.upstream ?? this.profile?.upstream ?? SEEDUPLEX_UPSTREAM,
        seeduplexSocketOptions(apiKey, this.profile ? this.profile.resourceId : SEEDUPLEX_RESOURCE_ID),
      );
      if (this.terminal) {
        socket.close();
        return;
      }
      this.socket = socket;
      this.connectTimer = setTimeout(
        () => this.#recover({category:"setup-timeout",recoverable:true}),
        this.options.connectTimeoutMs ?? 20_000,
      );
      let opened = false;
      const onOpen = () => {
        if (opened || this.terminal || socket !== this.socket) return;
        opened = true;
        this.connected = true;
        try {
          const event = buildSeeduplexSession(this.request.providerConfig, this.carried ? {...this.request, instructions: this.request.instructions + "\n\n" + this.carried} : this.request,
            this.profile ? {...this.profile, proactive: this.proactive} : null);
          // The live endpoint requires session.create on a new connection;
          // supplying its previous id retains history (verified on the endpoint).
          if (this.sessionId) event.session.id = this.sessionId;
          this.#send(event);
        } catch (error) {
          this.#fail(error instanceof Error ? error : new Error("Invalid Seeduplex session"));
        }
      };
      socket.on("open", onOpen);
      socket.on("message", (data, binary) => { if (socket === this.socket) this.#onMessage(data, binary); });
      socket.on("unexpected-response", (_request, response) => {
        if (socket !== this.socket || this.terminal) return;
        response.resume?.();
        const status = Number(response.statusCode);
        if (status >= 500 && status <= 599) return this.#recover({category:"upstream-transient",upstreamCode:String(status),recoverable:true});
        this.#fail(
          new Error(
            status === 401 || status === 403
              ? "Seeduplex credential is not enabled for volc.speech.dialog"
              : status === 429
                ? "Seeduplex rate limit exceeded"
                : "Seeduplex upstream rejected the session",
          ),
        );
      });
      socket.on("error", () => { if (socket === this.socket) this.#recover({category:"network",recoverable:true}); });
      socket.on("close", () => {
        if (socket !== this.socket) return;
        if (!this.terminal) this.#recover({category:"network",recoverable:true});
        else this.#notifyClose("completed");
      });
      // A socket opened ahead of the call has already emitted "open".
      if (socket.readyState === 1) onOpen();
    } catch {
      this.#recover({category:"network",recoverable:true});
    }
  }

  sendAudio(audio) {
    if (this.terminal) return;
    const now = Date.now(), stalledMs = now - this.lastInputAt;
    // An uplink that was silent for a while: record how long, and how much audio then arrives
    // within a second. About as much as the silence means the phone kept recording and the
    // network held it; a second's worth means the phone itself stopped sending.
    if (this.inputStall && now - this.inputStall.at >= 1_000) {
      this.#diagnostic({stage: "input-burst", stalledMs: this.inputStall.stalledMs, arrivedMs: Math.round(this.inputStall.bytes / 32), droppedMs: this.droppedInputMs});
      this.inputStall = null; this.droppedInputMs = 0;
    }
    if (this.ready && stalledMs >= (this.options.inputIdleMs ?? 2_000)) this.inputStall = {stalledMs, at: now, bytes: 0};
    this.lastInputAt = now;
    // Audio received while reconnecting belongs to an unavailable input stream.
    // Do not replay seconds of stale speech as a burst into the resumed session.
    if (this.reconnecting) return;
    const resampled = this.resampler.push(audio);
    const converted = this.noiseGate ? this.noiseGate.push(resampled) : resampled;
    if (!converted.length) return;
    this.voiceEvidence.push(converted);
    if (this.inputStall) this.inputStall.bytes += converted.length;
    // When the caller last spoke, for the stuck-turn watch: a caller still speaking is never cut off.
    let energy = 0;
    for (let i = 0; i + 1 < converted.length; i += 2) energy += converted.readInt16LE(i) ** 2;
    if (Math.sqrt(energy / Math.max(1, converted.length / 2)) > VOICE_RMS) this.lastVoicedAt = now;
    this.pendingInput = Buffer.concat([this.pendingInput, converted]);
    if (this.pendingInput.length > MAX_PENDING_INPUT_BYTES) {
      const keep = MAX_PENDING_INPUT_BYTES - MAX_PENDING_INPUT_BYTES % INPUT_FRAME_BYTES;
      const droppedMs = Math.round((this.pendingInput.length - keep) / 32);
      this.pendingInput = this.pendingInput.subarray(this.pendingInput.length - keep);
      this.droppedInputMs += droppedMs;
      // Reported with the burst it belongs to; otherwise at most once a second.
      if (!this.inputStall && now - this.droppedReportedAt >= 1_000) {
        this.#diagnostic({stage: "input-backlog-dropped", droppedMs: this.droppedInputMs});
        this.droppedInputMs = 0; this.droppedReportedAt = now;
      }
    }
    this.#pumpInput();
  }

  // Candidate routing may reject a speculative turn before any output or tool
  // is released. Retire its input backlog and generation together.
  cancelPendingResponse() {
    this.pendingInput = Buffer.alloc(0);
    this.#cancelUpstreamResponse();
  }

  #pumpInput() {
    if (!this.ready || this.terminal || this.pendingInput.length < INPUT_FRAME_BYTES) return;
    // One frame every 20 ms; a backlog (the process was busy, a timer was late) is worked off
    // a quarter faster, so what the caller says never reaches the model seconds late.
    const every = this.pendingInput.length > INPUT_BACKLOG_BYTES ? 16 : 20;
    const wait = every - (Date.now() - this.lastFrameAt);
    if (wait > 0) {
      this.pacingTimer ??= setTimeout(() => {this.pacingTimer = null;this.#pumpInput();}, wait);
      this.pacingTimer.unref?.();
      return;
    }
    if (this.inputMuted) {
      this.inputMuted = false;
      this.#send({type:"input_audio_unmute.commit"});
      this.#diagnostic({stage:"input-resumed"});
    }
    const frame = this.pendingInput.subarray(0, INPUT_FRAME_BYTES);
    this.pendingInput = this.pendingInput.subarray(INPUT_FRAME_BYTES);
    this.#send({ type: "input_audio_buffer.append", audio: frame.toString("base64") });
    if (this.profile?.vision) {
      let energy = 0;
      for (let i = 0; i + 1 < frame.length; i += 2) energy += frame.readInt16LE(i) ** 2;
      if (Math.sqrt(energy / (frame.length / 2)) > VOICE_RMS) this.voicedFrames += 1;
      this.#videoTick();
    }
    const now = Date.now(), deadline = this.lastFrameAt + every;
    // A late timer is made up for by the frames after it. (Only lateness of 5 ms or less
    // used to be: every later one was lost for good, about 3% of a busy call. After five
    // minutes the model heard the caller ten seconds late, then "pending input audio
    // overflow" ended the call: e4ce15bb.) A long stall still never emits a burst.
    this.lastFrameAt = Math.abs(now-deadline) <= 120 ? deadline : now;
    if (this.pendingInput.length >= INPUT_FRAME_BYTES) this.#pumpInput();
  }

  #watchInput() {
    this.#videoTick();
    const now = Date.now();
    const turn = this.turnOpen;
    // V has something to say and a caller turn holds it back: speech read out for us that stopped as the turn opened, or a
    // reply the service opened that has not made a sound (taxi call 16450357, 12-11: the lesson's reply opened, its audio
    // started and none came). The gate looks at who is "speaking" in that turn (noise-storm-gate.mjs).
    if (this.noiseGate && turn && !this.reconnecting) {
      const script = this.script, held = script && !script.cancelled && script.turnAt && now - Math.max(script.turnAt, script.lastAudioAt || 0) >= SCRIPT_HALT_MS;
      if (held || (this.voiceOwedAt && now - Math.max(this.voiceOwedAt, turn.at) >= SCRIPT_HALT_MS)) this.noiseGate.blocked();
    }
    // When V was last heard: on the phone, or made upstream.
    const vAt = Math.max(this.phoneQuietAt ?? 0, this.lastOutputAudioAt ?? 0);
    if (this.request.forcedTurnEnd && turn && (!turn.committed || turn.committedAt < vAt) && this.ready && !this.reconnecting && !this.terminal &&
      now - turn.at >= (this.options.turnEndQuietMs ?? TURN_END_QUIET_MS) &&
      now - (this.lastVoicedAt ?? 0) >= (this.options.turnEndQuietMs ?? TURN_END_QUIET_MS) &&
      now - (this.lastOutputAudioAt ?? 0) >= (this.options.turnEndSpeechMs ?? TURN_END_SPEECH_MS) &&
      now - (this.phoneQuietAt ?? 0) >= (this.options.turnEndSpeechMs ?? TURN_END_SPEECH_MS) &&
      !this.phonePlaying && !this.pendingToolCalls.size && !this.toolBatches.length && !this.typedFlush && now - this.lastInputAt < 2_000) {
      turn.committed = true; turn.committedAt = now;
      this.#send({ type: "input_audio_buffer.commit" });
      // Opened over V's voice or just after it: what it heard may be V's own line coming back (checked when it is recognised).
      this.#diagnostic({ stage: "turn-committed", openMs: now - turn.at, overReply: Boolean(turn.overReply), overV: Boolean(turn.overReply || turn.nearV) });
    }
    const stuckMs = this.options.stuckTurnMs ?? STUCK_TURN_MS;
    // (Its own length is no sign: people speak for more than 12 s. The caller has stopped and the turn is still open.)
    const quietMs = now - Math.max(this.lastVoicedAt ?? 0, turn?.at ?? 0);
    const quiet = quietMs > (this.options.stuckQuietMs ?? Math.min(STUCK_QUIET_MS, stuckMs));
    const idle = quietMs > (this.options.stuckIdleMs ?? Math.max(STUCK_IDLE_MS, Math.min(STUCK_QUIET_MS, stuckMs)));
    // (A turn left open while V's speech is made again over it, haltedSpeech() quietTurn, is not held against it: from V's
    // last speech, the commit comes first.)
    const hard = turn && now - Math.max(turn.at, this.request.forcedTurnEnd ? vAt : 0) > (this.options.stuckHardMs ?? STUCK_TURN_HARD_MS);
    // A model whose turns we end (forcedTurnEnd): not stuck until a commit sent since V last spoke has had its time.
    const commitTried = !this.request.forcedTurnEnd || (turn?.committedAt >= vAt && now - turn.committedAt >= (this.options.stuckAfterCommitMs ?? STUCK_AFTER_COMMIT_MS));
    const due = turn && now - turn.at > stuckMs && (commitTried || hard) && (turn.overReply ? quiet || hard : idle);
    // Why a turn that looks stuck is left alone, once per turn (for reading a call afterwards).
    if (due && !turn.held && (this.phonePlaying || this.pendingToolCalls.size || this.toolBatches.length || now - this.lastInputAt >= 2_000)) {
      turn.held = true;
      this.#diagnostic({stage: "turn-stuck-held", openMs: now - turn.at, overReply: Boolean(turn.overReply), phonePlaying: Boolean(this.phonePlaying),
        pendingTools: this.pendingToolCalls.size, toolBatches: this.toolBatches.length, inputIdleMs: now - this.lastInputAt});
    }
    if (this.ready && !this.reconnecting && due &&
      !this.phonePlaying && !this.pendingToolCalls.size && !this.toolBatches.length && now - this.lastInputAt < 2_000) {
      // Never the reconnect that ends the call: a stuck turn with no attempt left is left as it is.
      if (this.reconnectAttempts.filter(at => now - at < 60_000).length >= (this.options.maxReconnectAttempts ?? 3)) return void (turn.overReply = false);
      this.#diagnostic({stage: "turn-stuck", openMs: now - turn.at, overReply: Boolean(turn.overReply)});
      return this.#recover({category: "turn-stuck", recoverable: true});
    }
    if (this.ready && !this.reconnecting && this.modelSpeechOpen && !this.phonePlaying && !this.cancelledOutputPending && !this.pendingToolCalls.size && !this.toolBatches.length &&
      now - (this.lastUpstreamAt ?? now) > (this.options.speechStallMs ?? SPEECH_STALL_MS) && now - this.lastInputAt < 2_000) {
      this.modelSpeechOpen = false;
      return this.#recover({category: "upstream-stall", recoverable: true});
    }
    // Still open, or ended without a word and the caller has spoken again since: a reply the service closed empty once is
    // its own choice (a typed turn's empty answer); every turn after it unanswered too is the service no longer answering
    // (candidate d0a8a370, 12-09: after the hand-off line, a caller turn every second for 30 s, each reply opened and
    // retired by the next, none said a word).
    const wait = this.replyWait;
    if (this.ready && !this.reconnecting && wait && (!wait.closed || wait.turns > 0) && now - wait.at > (this.options.replyStallMs ?? REPLY_STALL_MS) &&
      now - (this.lastVoicedAt ?? 0) > (this.options.stuckQuietMs ?? STUCK_QUIET_MS) &&
      !this.phonePlaying && !this.cancelledOutputPending && !this.pendingToolCalls.size && !this.toolBatches.length && now - this.lastInputAt < 2_000) {
      this.replyWait = null;
      if (this.reconnectAttempts.filter(at => now - at < 60_000).length >= (this.options.maxReconnectAttempts ?? 3)) return;
      this.#diagnostic({stage: "reply-stall", waitMs: now - wait.at});
      return this.#recover({category: "reply-stall", recoverable: true});
    }
    if (!this.ready || this.terminal || this.inputMuted || Date.now() - this.lastInputAt < (this.options.inputIdleMs ?? 2_000)) return;
    // A burst after a stall is still being fed at frame pace. Muting now and unmuting on the
    // next frame, four times a second, cut the caller's utterance into pieces that were never
    // completed (11/21: two utterances started recognition and were never answered).
    if (this.pendingInput.length >= INPUT_FRAME_BYTES) return;
    this.inputMuted = true;
    this.#send({type:"input_audio_mute.commit"});
    this.#diagnostic({stage:"input-paused"});
  }

  #ownTurn() {
    return Boolean(this.profile?.vision && this.proactive && this.voicedFrames < OWN_TURN_MAX_VOICED);
  }

  // The model's own turn while a tool is out: its answer, already playing (with 主动说话 on the model starts answering
  // before the turn is final) or still to come, is not played.
  #dropOwnAnswer() {
    if (this.responseActive && this.audioResponseId && (this.audioStartedAt ?? 0) >= (this.turnStartedAt ?? Infinity) - 500) {
      const retired = this.audioResponseId;
      this.retiredResponses.add(retired);if(this.retiredResponses.size>256)this.retiredResponses.delete(this.retiredResponses.values().next().value);
      this.request.onClearAudio?.("own-turn-while-tool", {retiredResponseId: retired});
      this.#diagnostic({stage: "own-turn-while-tool"});
      return;
    }
    this.ownAnswerDrop = {until: Date.now() + 5_000};
  }

  #diagnostic(value) {
    this.request.onDiagnostic?.({...value,sessionAgeMs:Date.now()-this.startedAt});
  }

  #clearInputCaption() {
    this.captionItem = null;
    if (this.hasInputCaption) this.request.onInputCaption?.('');
    this.hasInputCaption = false;
  }

  #recover(reason) {
    if (this.terminal || this.reconnectTimer) return;
    this.#clearInputCaption();
    this.noiseGate?.reset();
    this.#diagnostic({stage:"upstream-error",...reason});
    if (!reason.recoverable) return this.#fail(new Error("豆包语音连接未完成，请重新拨号。"));
    const now = Date.now();
    this.reconnectAttempts = this.reconnectAttempts.filter(at => now-at < 60_000);
    // Refused before V has said a word: that is Seeduplex refusing the conversation record, not a
    // flaky network (calls in one Feishu group, 11/14: refused three times running, then fine without
    // it). Go without the record at once instead of trying it twice more.
    const refusedAtStart = reason.upstreamCode === "55000000" && !this.producedAudio && now - this.startedAt < 15_000;
    if (refusedAtStart && this.#dropContext(reason)) { /* reconnect below, without the record */ }
    else if (this.reconnectAttempts.length >= (this.options.maxReconnectAttempts ?? 3) && !this.#dropContext(reason)) return this.#fail(new Error("语音连接暂时无法恢复，请重新拨号。"));
    // A greeting asked for but not yet heard is asked for again on the next session.
    if (!this.producedAudio && this.greetingRequested) { this.greetAfterReconnect = true; this.greetingRequested = false; }
    this.reconnectAttempts.push(now);
    this.reconnecting = true;
    this.ready = false;
    this.connected = false;
    this.pendingInput = Buffer.alloc(0);
    this.resampler = inputResampler(this.request);
    clearTimeout(this.connectTimer);
    clearTimeout(this.pacingTimer);this.pacingTimer = null;
    const old = this.socket;this.socket = null;
    old?.terminate?.();if (!old?.terminate) old?.close();
    this.request.onClearAudio?.("reconnecting");
    this.responseActive = false;
    this.modelSpeechOpen = false;
    this.retiredMaking = null;
    this.replyWait = null;
    // What the old connection held open is gone with it: the caller's turn (nothing of it will be recognised now) and
    // V's reply (what waits for it to close, afterReply in session.mjs, need not wait any longer), and an echo's answer.
    this.echoAnswerAt = null;
    if (this.turnOpen) {
      this.turnOpen = null;
      this.voiceOwedAt = null;
      if (this.request.nativeDuplex) this.request.onInputSpeech?.(false, {recognized: false});
      this.request.onEvent?.({direction: "server", type: "input_audio_buffer.speech_stopped"});
    }
    if (this.upstreamReplyOpen) { this.upstreamReplyOpen = false; this.request.onReplyClosed?.(); }
    this.pendingGreeting = null;
    this.pendingSpeechCaption = null;
    this.nativeAsideCandidates.clear();
    if(this.request.nativeDuplex){this.nativeResponseId=undefined;this.nativeTtsResponseId=undefined;this.audioResponseId=undefined;this.deliveredAudioResponseId=undefined;}
    this.#diagnostic({stage:"reconnecting",attempt:this.reconnectAttempts.length});
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.#open();
    }, this.options.reconnectDelayMs ?? Math.min(4_000, 250 * 2 ** (this.reconnectAttempts.length-1)));
    this.reconnectTimer.unref?.();
  }

  // Upstream refuses some chat text with a transient-looking code, every time.
  // Before V has spoken, a plain call beats no call: restart without the record.
  #dropContext(reason) {
    if (reason.category !== "upstream-transient" || this.producedAudio || this.contextDropped) return false;
    const instructions = this.request.withoutContext?.(this.request.instructions);
    if (!instructions || instructions === this.request.instructions) return false;
    this.request.instructions = instructions;
    this.contextDropped = true;
    this.sessionId = null;
    this.reconnectAttempts = [];
    this.greetAfterReconnect ||= this.greetingRequested;
    this.greetingRequested = false;
    this.#diagnostic({stage:"context-dropped"});
    return true;
  }

  setMediaTimestamp(_timestamp) {}

  beginBackgroundTool(callId, question, {facts, host = false, hold = false, instruction = null} = {}) {
    // Finish the native function immediately; the host owns the async job.
    // Keeping a native continuation open suppresses later conversational turns.
    this.backgroundTools.set(callId, question);
    // `host`: the host handed the caller's task on for the model, which made no call (task-promise.mjs). A result for a
    // call it never made is not spoken (raw API 12/07), so the host says the short reply in V's voice itself, once
    // replyOpen() has cleared: said into a reply still open, it cancels that reply.
    if (host) return;
    // (`hold`, trait scriptAsResult: a lesson's call stays open for the few seconds its script takes, and the script
    // is its result, said by the model in its own turn.)
    if (hold) { (this.heldTools ??= new Set()).add(callId); return; }
    // `instruction`: what the model is told while V thinks (discussion.mjs THINKING_ACK): V itself, not someone it waits for.
    if (instruction) { this.submitToolResult(callId, {accepted:true,status:"working",instruction}, {backgroundAck:true}); return; }
    // `facts`: what happens to the task after the call (call-handoff.mjs), only for models with that trait.
    this.submitToolResult(callId, {accepted:true,status:"working",message:BACKGROUND_ACK,instruction:(facts?"用一两句简短的话自然回应，接下这件事，同时照 afterCall 告诉来电者要告诉的；":"只用一句极短的话自然回应（比如“好，我去看看”），")+"不提后台或交接，不复述计划。之后正常回应用户聊天。事情还在做，结果回来之前不能说好了、查到了、有结果了。",...(facts?{afterCall:facts}:{})}, {backgroundAck:true});
  }

  /**
   * Whether the service still holds V's reply open: the turn-end signal every adapter gives in the same shape
   * (`replyOpen()`, then `request.onReplyClosed` once it closes). Not `responseActive`, which ends with V's audio:
   * this service closes the reply itself seconds later, and a line said before then cancels it; the service then
   * left the caller's next turns open and unanswered (eval 12-08 15:48, 3 of 4 host hand-ons).
   */
  replyOpen() { return Boolean(this.upstreamReplyOpen); }

  /** Take over a background task whose native session was replaced for the same audience. */
  adoptBackgroundTool(callId, question) {
    this.backgroundTools.set(callId, question);
  }

  completeBackgroundTool(callId, result, options = {}) {
    const question = this.backgroundTools.get(callId);
    if (question === undefined) return;
    this.backgroundTools.delete(callId);
    if (this.heldTools?.delete(callId)) {
      const script = options.script === true && typeof options.spokenText === 'string' && options.spokenText ? options.spokenText : null;
      // (`sayAs`: how to say it when it is not a lesson read word for word, from the lite backend; `handoff`: the task it
      // offers to hand to the backend, for delegate_to_v if the caller agrees. lab/gpt-live-h5/lite-backend.mjs.)
      this.submitToolResult(callId, script ? {script, instruction: typeof options.sayAs === 'string' && options.sayAs ? options.sayAs : READ_SCRIPT, ...(options.handoff ? {handoff: options.handoff} : {})} : result?.cancelled ? {cancelled: true, instruction: '这件事不用讲了，不要提它。'} : result);
      return;
    }
    if (result?.cancelled) return;
    const text = spokenToolResult(result);
    if (!text) return;
    // Documented paired history, containing the actual delegated request and
    // actual backend answer. This is context, not a new human utterance.
    this.#send({type:"conversation.item.create",event_id:`event_${randomUUID()}`,items:[
      {role:"user",content:[{type:"input_text",text:question}]},
      {role:"assistant",content:[{type:"input_text",text}]},
    ]});
    const spoken = options.spokenText ?? text;
    // A host-provided speaker captions the line when its audio starts.
    if (options.speak) return void options.speak(spoken);
    if (!options.displayedFullResult) this.request.onTranscript?.("assistant", spoken, true, "V-backend");
    this.speakProgress(spoken, { caption: options.displayedFullResult === true });
  }

  speakProgress(text, { caption = false, source = "V-backend-summary", resumes = 0 } = {}) {
    if (this.terminal || (!this.ready && !this.reconnecting)) return;
    if (this.#retiredStillMade()) return void this.#holdSpeech({text, options: {caption, source, resumes}});
    this.heldSpeech = null;
    this.pendingSpeechCaption = caption ? { text, source, started: false, responseId: null } : null;
    // What is read out, kept until all of it has been made into speech (see haltedSpeech()).
    this.script = Array.from(String(text ?? "")).length >= SCRIPT_MIN_CHARS ? { text: String(text), responseId: null, bytes: 0, lastAudioAt: 0, turnAt: 0, cancelled: false, resumes } : null;
    this.injectedSpeech = true;
    this.responseActive = true;
    this.outputClosed = false;
    this.responseOwnerAnnounced = false;
    this.#send({ type: "speech_text_buffer.commit", event_id: `event_${randomUUID()}`, text });
  }

  /**
   * Speech read out for us (a backend result, a lesson) that the service stopped making by itself. It makes such
   * speech several times faster than the phone plays it, and stops for good, with no done and no cancel, as soon as
   * its recognizer opens a caller turn: the phone plays what it already has and then goes quiet, the last third or
   * so never said (calls 70fdf5bb, 505f3ea4 on 12-08; production 0bda9785 on 12-07). It also stops with no turn at all:
   * call 6442feca (12-09, places6), a 194-character places script stopped after 5.9 s of audio, no turn, no done, and
   * the caller sat through 19 s of quiet until he asked why. `{responseId, said, remaining}`:
   * the speech, the end of what was made, and the rest from the sentence where making stopped; or null.
   * `quietTurn`: a model whose turns we end (forcedTurnEnd) and the turn that stopped it has had nothing of the caller's
   * voice on the line (no frame above VOICE_RMS) for TURN_END_QUIET_MS: the rest can be made at once with the turn left
   * open. SeedRealtime makes it in full then (raw probe 12-12), and a turn ended first is answered as the caller's, the
   * rest cancelled unheard (same probe). Call 67f6f929 (12-12, a loud room): a turn opened on nothing 1.1 s into a lesson,
   * the phone went quiet 4 s later and stayed quiet 5 s, until the turn was ended and its answer judged not for V.
   */
  haltedSpeech() {
    const script = this.script, now = Date.now();
    const turn = this.turnOpen;
    const quietTurn = Boolean(this.request.forcedTurnEnd && turn && script?.turnAt &&
      now - Math.max(this.lastVoicedAt ?? 0, turn.at) >= (this.options.turnEndQuietMs ?? TURN_END_QUIET_MS));
    // `callerHeard`: the caller's voice is in that turn (a frame above VOICE_RMS since a second before it opened: the
    // service says a turn has opened a second or so after the sound).
    const callerHeard = Boolean(turn && (this.lastVoicedAt ?? 0) >= turn.at - 1_000);
    // Stopped before any of it was made (SeedRealtime: its recognizer opened a turn as the speech began, synthetic calls of
    // 12-09: 7 lessons of 10 under -20 dB echo, 2 of 10 on production code, never heard at all): all of it is still to
    // be said, unless another answer was heard first. SeedDuplex's speech is left as it was.
    if (script && !script.cancelled && !script.bytes && this.request.forcedTurnEnd && script.turnAt) {
      if (script.overtaken) { this.script = null; return null; }
      return now - script.turnAt < SCRIPT_HALT_MS ? null : { responseId: script.responseId, said: "", remaining: script.text, unheard: true, quietTurn, callerHeard };
    }
    if (!script?.responseId || script.cancelled || !script.bytes || now - script.lastAudioAt < (script.turnAt ? SCRIPT_HALT_MS : SCRIPT_STALL_MS)) return null;
    const chars = Array.from(script.text);
    // How far making got, from the audio made at this voice's pace in this call; a little early, then back to the
    // start of that sentence: a sentence said twice is better than one never said.
    const made = Math.floor(script.bytes / 48 / this.scriptMsPerChar * 0.92);
    let cut = Math.min(made, chars.length);
    while (cut > 0 && !SENTENCE_END.test(chars[cut - 1])) cut -= 1;
    const remaining = chars.slice(cut).join("").trim();
    if (Array.from(remaining).length < SCRIPT_MIN_REST) { this.script = null; return null; }
    return { responseId: script.responseId, said: chars.slice(Math.max(0, cut - 40), cut).join(""), remaining, quietTurn, callerHeard };
  }

  /**
   * The model is told now that halted speech (haltedSpeech()) was cut off, once: the caller's words that stopped it may be
   * answered as soon as they are recognised, and an answer made believing the whole of it was heard took up where it
   * would have ended (call 67f6f929: the caller asked what the lesson was about and was answered its closing question;
   * the note came 0.4 s after the answer began). If it is resumed after all, the rest is said after this note.
   */
  tellHaltedSpeech() {
    const halted = this.haltedSpeech();
    if (!halted || !this.ready || this.script.told) return false;
    this.script.told = true;
    this.#tellHalted(halted);
    return true;
  }

  #tellHalted(halted) {
    this.#send({type:"conversation.item.create",items:[
      {role:"user",content:[{type:"input_text",text:halted.unheard?"讲稿播出情况（不是用户发言，不要求回复）：刚才那段讲稿一句都没有播出，来电者没有听到。":`讲稿播出情况（不是用户发言，不要求回复）：刚才那段讲稿没有讲完，只讲到「${halted.said}」为止，后面的内容来电者没有听到。`}]},
      {role:"assistant",content:[{type:"input_text",text:"知道了。不说那段已经讲完；来电者要听后面的，就接着讲没讲到的部分。"}]},
    ]});
  }

  /** Has the service make the rest of halted speech (haltedSpeech()), as new speech; the number of characters, or 0. */
  resumeHaltedSpeech() {
    const halted = this.haltedSpeech();
    if (!halted) return 0;
    const resumes = this.script.resumes + 1;
    if (resumes > SCRIPT_MAX_RESUMES) { this.dropHaltedSpeech(); return 0; }
    this.speakProgress(halted.remaining, { source: "V-backend-resume", resumes });
    return Array.from(halted.remaining).length;
  }

  /** Whether the phone is playing V's speech (session.mjs): what it still plays is never cleared by a stall reconnect. */
  playbackState(speaking) { if (this.phonePlaying && speaking !== true) this.phoneQuietAt = Date.now(); this.phonePlaying = speaking === true; }

  /** V has gone on to something else: halted speech is not resumed, and the model is told where it ended. */
  dropHaltedSpeech() {
    const halted = this.haltedSpeech(), told = this.script?.told;
    this.script = null;
    if (!halted || !this.ready || told) return;
    this.#tellHalted(halted);
  }

  updateTerminalContext(text, previous, {notice='设备状态通知', reply='后续设备请求以这份当前状态为准；不自动重试此前被拒绝的操作。'} = {}) {
    this.request.instructions=this.request.instructions.replace(previous,text);
    // This provider's existing paired-history event does not trigger speech.
    // (`notice`/`reply`: the same silent update for other standing facts, such as what is on the caller's screen.)
    this.#send({type:'conversation.item.create',items:[
      {role:'user',content:[{type:'input_text',text:notice+'（不是用户发言，不要求回复）：'+text}]},
      {role:'assistant',content:[{type:'input_text',text:reply}]},
    ]});
  }

  sendUserMessage(text) {
    if(this.request.nativeDuplex)this.nativeLiteralRead=/朗读|复述|念出|读出|原样|逐字/u.test(text??'');
    const normalized = optionalString(text);
    if (!normalized || !this.ready) return;
    this.responseOwnerAnnounced = false;
    this.responseOwnerId = undefined;
    this.outputClosed = false;
    this.#send({
      type: "conversation.item.create",
      items: [{ role: "user", content: [{ type: "input_text", text: normalized }] }],
    });
  }

  /**
   * A message the caller typed, as their turn: `audio` is its words said aloud (16 kHz PCM16LE,
   * typed-speech.mjs). This service answers speech only; text items are history and are never
   * answered, and it has no `response.create` (probed 11/27: an unknown event that ends the session).
   * The exact words go first as a documented history pair, so what recognition hears differently
   * (a link, a name) is still there. History added mid-call is read only from the turn after next
   * (probed 11/28: a fact added, then asked about, was unknown; asked again, it was known), so an
   * empty turn is committed first, which the service answers with nothing (about a second); the
   * message's own turn then reads the words and whatever was put on the screen before it. Then the
   * speech is the caller's input, and committing it ends the turn at once, without waiting for
   * silence. Its transcript is the typed text, which the session has already recorded, so the
   * recognised one is not reported again. `audio` may still be on its way (a promise): the empty
   * turn runs meanwhile. Resolves whether the message was given; a failed `audio` rejects.
   */
  async sendTypedSpeech(text, audio) {
    const normalized = optionalString(text);
    if (!normalized || !this.ready || this.terminal) return false;
    this.#send({type:"conversation.item.create",event_id:`event_${randomUUID()}`,items:[
      // (A notice, as the screen's are, not a request: written as the caller asking, it was acted on again
      // in the turns after the real one, 11/28: a typed "画一张" ran the drawing command three times.)
      {role:"user",content:[{type:"input_text",text:`打字原文通知（不是新的请求，不要求回复，也不要为它做任何事）：用户下一句话是打字发来的，念出来给你听。听到的字和这份原文有出入时（链接、名字、数字），以原文为准：${normalized}`}]},
      {role:"assistant",content:[{type:"input_text",text:"好，下一句以这份原文为准，只回应那一句。"}]},
    ]});
    // Typing while V talks is talking over V.
    if (this.responseActive) this.handleBargeIn({ confirmed: true });
    // The microphone's held-back frames would run into the message: they are older than it.
    const quiet = () => { this.pendingInput = Buffer.alloc(0); if (this.inputMuted) { this.inputMuted = false; this.#send({type:"input_audio_unmute.commit"}); } };
    quiet();
    await new Promise(resolve => {
      // (Kept referenced: a message is waiting on it, and it is short.)
      const timer = setTimeout(() => { this.typedFlush = null; resolve(); }, this.options.typedFlushMs ?? 2_500);
      this.typedFlush = {committed: false, done: () => { clearTimeout(timer); this.typedFlush = null; resolve(); }};
      this.#send({ type: "input_audio_buffer.commit" });
    });
    const pcm = await audio;
    if (!this.ready || this.terminal || !Buffer.isBuffer(pcm) || pcm.length < INPUT_FRAME_BYTES) return false;
    if (this.responseActive) this.handleBargeIn({ confirmed: true });
    quiet();
    if(this.request.nativeDuplex)this.nativeLiteralRead=/朗读|复述|念出|读出|原样|逐字/u.test(normalized);
    for (let at = 0; at + 1 < pcm.length; at += INPUT_FRAME_BYTES) {
      this.#send({ type: "input_audio_buffer.append", audio: pcm.subarray(at, Math.min(at + INPUT_FRAME_BYTES, pcm.length - pcm.length % 2)).toString("base64") });
    }
    this.#send({ type: "input_audio_buffer.commit" });
    this.lastFrameAt = Date.now();
    this.typedTurns += 1;
    this.responseOwnerAnnounced = false;
    this.responseOwnerId = undefined;
    this.outputClosed = false;
    return true;
  }

  /** What a call dialled again after this one's link was cut takes up (see `resume` in the constructor). */
  lastWords() { return {callLog: this.callLog.slice(), proactive: this.proactive}; }

  triggerGreeting(instructions) {
    // A call taken up again after a cut link says no greeting: the caller goes on where it was.
    if (this.resumedCall) return;
    if (this.reconnecting && !this.terminal && !this.greetingRequested) return void (this.greetAfterReconnect = true);
    if (!this.ready || this.terminal || this.greetingRequested) return;
    // Seeduplex conversation.item.create injects paired history; it does not
    // trigger an assistant turn. SayHello is the documented speech event.
    const text = this.request.greetingText ?? DOUBAO_PERSONAL_GREETING;
    this.greetingRequested = true;
    this.pendingGreeting = { text, started: false, responseId: null };
    this.#send({type: "speech_text_buffer.commit", event_id: `event_${randomUUID()}`,
      text});
  }

  handleBargeIn({ confirmed = false } = {}) {
    if (!this.ready) return;
    // (Speech held for a dropped reply is not said over the caller either.)
    this.heldSpeech = null;
    const retiredResponseId=confirmed?(this.audioResponseId??this.responseOwnerId):undefined;
    if(retiredResponseId){this.retiredResponses.add(retiredResponseId);if(this.retiredResponses.size>256)this.retiredResponses.delete(this.retiredResponses.values().next().value);}
    // Flushing local playback is the whole barge-in, matching the GPT Live One
    // bridge. A barge-in signal is only ever a guess by input VAD, and during a
    // 30-second Agent consult the provider raises that guess on silence. Making
    // it cheap means a wrong guess costs one flushed buffer instead of the turn:
    // the upstream generation keeps streaming and Gateway output ownership is
    // untouched. The upstream response is cancelled only once the user is
    // confirmed to have actually said something, in #cancelUpstreamResponse.
    this.request.onClearAudio?.("barge-in",retiredResponseId?{retiredResponseId}:undefined);
    this.pendingGreeting = null;
    this.bargeInPending = true;
    // Host-injected backend speech may postpone native ASR until its TTS ends.
    // A client speech onset must retire that playback, not wait for ASREnded.
    // A confirmed barge-in (a speaker whose own echo cancellation heard someone
    // talk over V) is already the evidence: while a long answer is still being
    // generated Seeduplex sends no transcription, so waiting would let it resume.
    // Once generation has finished, leave it to Seeduplex: a cancel then left
    // its ASR starting turns that never completed (device test 2026-10-18).
    if (this.injectedSpeech || (confirmed && this.responseActive)) this.#cancelUpstreamResponse(true);
  }

  /**
   * V's own reply, stopped by us rather than by the caller (session.mjs: a long answer while a lesson is being written, a
   * claim that a task is done before it is): it is dropped here and on the phone, and the service is left to finish making
   * it. response.cancel is not sent: mid-answer, the service takes it as the caller cutting in and opens a caller turn
   * 0.1–0.4 s later that never ends, so the stuck-turn watch reconnected the call once the phone went quiet (production
   * 12-11: all 7 such stops, SeedRealtime and SeedDuplex; raw probes of 12-11, scripts/candidate/seed-preempt-probe.mjs).
   * What V says next (speakProgress) replaces the dropped reply upstream by itself.
   */
  retireReply() {
    if (!this.ready) return;
    const retiredId = this.audioResponseId ?? this.responseOwnerId;
    if (retiredId) { this.retiredResponses.add(retiredId); if (this.retiredResponses.size > 256) this.retiredResponses.delete(this.retiredResponses.values().next().value); }
    // Still being made upstream (its output_audio.started has had no done): what V reads next waits for it (speakProgress).
    const making = Boolean(this.modelSpeechOpen) && (this.modelSpeechOpen === true || !retiredId || this.modelSpeechOpen === retiredId);
    this.retiredMaking = making ? {id: retiredId ?? null, making: true, doneAt: 0, until: Date.now() + (this.options.retiredHoldMs ?? RETIRED_HOLD_MS)} : null;
    this.responseActive = false;
    this.request.onClearAudio?.("reply-retired", retiredId ? {retiredResponseId: retiredId} : undefined);
  }

  // Whether a reply V dropped itself is still being made upstream (retireReply()).
  #retiredStillMade() {
    const r = this.retiredMaking;
    if (!r) return false;
    if (Date.now() > r.until) {
      this.retiredMaking = null;
      this.#diagnostic({stage: "retired-reply-hold-expired"});
      return false;
    }
    if (r.making || Date.now() - r.doneAt < (this.options.retiredSettleMs ?? RETIRED_SETTLE_MS)) return true;
    this.retiredMaking = null;
    return false;
  }

  // Speech read out once the dropped reply is made (the latest only: each replaces the one before, as upstream).
  #holdSpeech(speech) {
    if (!this.heldSpeech) this.#diagnostic({stage: "speech-held-for-retired-reply"});
    this.heldSpeech = speech;
    if (this.heldSpeechTimer) return;
    this.heldSpeechTimer = setInterval(() => {
      if (this.terminal || !this.heldSpeech) { clearInterval(this.heldSpeechTimer); this.heldSpeechTimer = null; this.heldSpeech = null; return; }
      if (this.#retiredStillMade()) return;
      clearInterval(this.heldSpeechTimer); this.heldSpeechTimer = null;
      const held = this.heldSpeech; this.heldSpeech = null;
      this.speakProgress(held.text, held.options);
    }, 100);
    this.heldSpeechTimer.unref?.();
  }

  /**
   * Tear down the upstream generation. Reserved for a confirmed user utterance,
   * a sustained client speech onset during host-injected TTS may cancel immediately.
   */
  #cancelUpstreamResponse(force = false) {
    this.bargeInPending = false;
    this.pendingSpeechCaption = null;
    // (Speech we stopped ourselves is not speech the service stopped: nothing of it is resumed.)
    if (this.script) this.script.cancelled = true;
    if (!this.ready || this.cancelledOutputPending || (!this.responseActive && !force)) return;
    this.cancelledOutputPending = true;
    const retiredId = this.audioResponseId ?? this.responseOwnerId;
    if (retiredId) this.retiredResponses.add(retiredId);
    if (this.retiredResponses.size > 256) this.retiredResponses.delete(this.retiredResponses.values().next().value);
    this.responseActive = false;
    this.cancelEventId = `event_${randomUUID()}`;
    this.#send({ type: "response.cancel", event_id: this.cancelEventId });
    this.request.onEvent?.({ direction: "client", type: "client.response.cancel" });
  }

  submitToolResult(callId, result, options = {}) {
    if (options.suppressResponse) {
      throw new Error("Seeduplex does not support suppressed tool results");
    }
    const batch = this.pendingToolCalls.get(callId);
    if (!batch) {
      const continuing = this.toolBatches.find(
        (candidate) => candidate.continuing && candidate.ids.includes(callId),
      );
      if (continuing) {
        if (options.willContinue || continuing.finalResults.has(callId)) return;
        const text = spokenToolResult(result);
        continuing.finalResults.set(
          callId,
          text ?? "OpenClaw Agent 没有返回可以播报的结果。",
        );
        this.#dispatchContinuedResult(continuing);
        return;
      }
      if (this.seenToolCalls.has(callId)) return;
      throw new Error(`Unknown Seeduplex tool call: ${callId}`);
    }
    if (batch.results.has(callId)) return;
    batch.results.set(callId, {
      call_id: callId,
      role: "tool",
      content: [{ type: "input_text", text: serializeToolResult(result) }],
    });
    batch.continuing = options.willContinue === true;
    this.#flushToolBatch(batch);
  }

  #flushToolBatch(batch) {
    if (batch.results.size !== batch.ids.length) return;
    this.#send({
      type: "conversation.item.create",
      event_id: `event_${randomUUID()}`,
      items: batch.ids.map((id) => batch.results.get(id)),
    });
    for (const id of batch.ids) this.pendingToolCalls.delete(id);
    if (batch.continuing) {
      batch.finalResults = new Map();
      batch.phase = "waiting-working-audio";
    } else {
      this.toolBatches.splice(this.toolBatches.indexOf(batch), 1);
    }
  }

  #dispatchContinuedResult(batch) {
    if (
      batch.phase !== "waiting-finals" ||
      batch.finalResults.size !== batch.ids.length
    ) {
      return;
    }
    const text = batch.ids
      .map((id) => batch.finalResults.get(id))
      .filter(Boolean)
      .join("\n")
      .slice(0, MAX_CONSULT_RESULT_CHARS);
    batch.phase = "waiting-final-audio";
    batch.spokenText = text;
    this.request.onTranscript?.("assistant", text, true);
    this.#send({
      type: "speech_text_buffer.commit",
      event_id: `event_${randomUUID()}`,
      text,
    });
  }

  acknowledgeMark(_markName) {}

  close() {
    this.nativeAsideCandidates.clear();
    clearInterval(this.heldSpeechTimer); this.heldSpeech = null;
    if (this.terminal) return;
    this.noiseGate?.close();
    this.terminal = true;
    this.ready = false;
    this.abortController.abort(new Error("Seeduplex session closed"));
    clearTimeout(this.connectTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.pacingTimer);
    clearInterval(this.inputTimer);
    this.outbox.length = 0;
    if (this.socket?.readyState === 1) {
      this.#send({ type: "session.close" });
      setTimeout(() => this.socket?.close(), 1_000).unref?.();
    } else {
      this.socket?.close();
      this.#notifyClose("completed");
    }
    this.connectResolve?.();
  }

  isConnected() {
    return this.connected && this.ready && !this.terminal;
  }

  #send(event) {
    if (!event.event_id) event = {...event,event_id:`event_${randomUUID()}`};
    if (!this.ready && (this.reconnecting || this.sessionId) && !["session.create","session.close"].includes(event.type)) {
      if (event.type === "input_audio_buffer.append") return;
      if (this.outbox.length >= 128) return this.#fail(new Error("语音恢复中的待处理内容过多，请重新拨号。"));
      this.outbox.push(event);return;
    }
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(event));
  }

  #onMessage(data, binary) {
    if (this.terminal) return;
    if (binary) return this.#fail(new Error("Invalid Seeduplex upstream event"));
    let event;
    try {
      event = JSON.parse(data.toString());
    } catch {
      return this.#fail(new Error("Invalid Seeduplex upstream event"));
    }
    if (typeof event.event_id === 'string' && event.event_id) {
      const signature = createHash('sha256').update(JSON.stringify(event)).digest('hex');
      const previous = this.seenEvents.get(event.event_id);
      if (previous) { if (previous !== signature) this.#fail(new Error('Seeduplex event identity conflict')); return; }
      this.seenEvents.set(event.event_id, signature);
      if (this.seenEvents.size > 2048) this.seenEvents.delete(this.seenEvents.keys().next().value);
    }
    this.request.onProtocolEvent?.(event);
    this.#handleEvent(event);
  }

  #handleEvent(event, replay=false) {
    const type = event?.type;
    const responseId = optionalString(event.response_id) ?? optionalString(event.response?.id);
    // The stall clock runs from the last thing the service sent of a reply (`response.*`), not from any event: a caller
    // turn it opened again and again kept it at zero while V's answer stood still (b293cddc, 12-08 21:59: a fresh
    // transcription.started every 0.4 s for 15 s after the answer stopped at 0.8 s; V silent 25 s).
    // A reply opened is not progress: one opened for each caller turn while the answer before stood still kept the
    // clock at zero all the same (ff23aaa5, 12-09). What does count also answers a reply that was waiting for its first output.
    // The wait runs from the first reply since V last said anything, through every reply opened, cancelled or closed
    // empty after it: only output ends it.
    if (!replay && typeof type === "string" && type.startsWith("response.")) {
      if (type === "response.created") { if (this.replyWait) this.replyWait.closed = false; else this.replyWait = {at: Date.now(), turns: 0, closed: false}; }
      else {
        this.lastUpstreamAt = Date.now();
        if (type === "response.done" || type === "response.canceled") { if (this.replyWait) this.replyWait.closed = true; }
        else this.replyWait = null;
      }
    }
    if (!replay && type === "conversation.item.input_audio_transcription.completed" && this.replyWait) this.replyWait.turns += 1;
    // The model's own answer, from its first audio until *its* done (the stall watch, #watchInput()): its id, or true
    // when it came without one. The done of an answer it replaced, arriving late, leaves it open (call fa27bd3b, 12-08:
    // the answer before a tool call finished 0.3 s into the next, which then stopped after 2.3 s; with the watch closed,
    // the caller talked to a silent V for 113 s).
    if (!replay && type === "response.output_audio.delta") { this.lastOutputAudioAt = Date.now(); this.voiceOwedAt = null; this.noiseGate?.replyAudio(); }
    // A reply opened and silent so far (the noise gate's "V held back"): over at its first sound, or when it ends with no
    // caller turn open (the service chose to say nothing).
    if (!replay && type === "response.created") this.voiceOwedAt ??= Date.now();
    if (!replay && (type === "response.done" || type === "response.canceled") && !this.turnOpen) this.voiceOwedAt = null;
    if (!replay && type === "response.output_audio.started") this.modelSpeechOpen = event.tts_type === "default" && (responseId ?? true);
    // The reply V dropped itself, as the service goes on making it (retireReply()): a piece more, a piece made, closed.
    const retired = this.retiredMaking;
    if (!replay && retired && (!responseId || !retired.id || responseId === retired.id)) {
      if (type === "response.output_audio.started" && event.tts_type === "default") retired.making = true;
      else if (type === "response.output_audio.done") { retired.making = false; retired.doneAt = Date.now(); }
      else if ((type === "response.done" || type === "response.canceled") && responseId) this.retiredMaking = null;
    }
    if (!replay && ["response.output_audio.done", "response.done", "response.canceled"].includes(type) &&
      (!responseId || this.modelSpeechOpen === true || this.modelSpeechOpen === responseId)) this.modelSpeechOpen = false;
    // Whether the service still holds a reply open, whoever's it is (before any reply is filtered out below).
    if (!replay && type === "response.created") {
      this.upstreamReplyOpen = true;
      // A reply begun in the first second of a caller turn was open as that turn began, all the same (15376af1).
      if (this.turnOpen && Date.now() - this.turnOpen.at < 1_000) this.turnOpen.overReply = true;
    }
    // The caller's turn as the service has it: when it opened, and whether a reply of V's was still open then.
    // (V's answer still coming counts as a reply open, whatever late done of another reply closed upstreamReplyOpen: fa27bd3b.)
    // A turn the service opens again before the last one finished is the same turn: it keeps its first opening (b293cddc).
    // V still being heard on the phone counts too: the service had finished the line, a slow link was still playing it (eb6f1e4b,
    // 12-08 22:38: a progress line done upstream in a second, still playing on the page; the turn opened over it never finished,
    // V was silent 130 s and the finished result stayed held).
    // The caller speaking again: a tool call after this is not the echo's answer's (end_call said by the caller, 4 s on).
    if (!replay && type === "conversation.item.input_audio_transcription.started") { this.echoAnswerAt = null; this.noiseGate?.turnStarted(); }
    // A turn the noise gate found was noise, not the caller (noise-storm-gate.mjs): its answer is dropped like an echo's.
    if (!replay && type === "conversation.item.input_audio_transcription.completed") this.noiseTurn = this.noiseGate?.turnCompleted(optionalString(event.transcript) ?? optionalString(event.text) ?? "") === true;
    if (!replay && type === "conversation.item.input_audio_transcription.failed") this.noiseGate?.turnCompleted("");
    if (!replay && type === "conversation.item.input_audio_transcription.started") this.turnOpen ??= {at: Date.now(), heardFrom: Math.max(this.voiceEvidence.at() - WORDLESS_LOOKBACK_MS, this.lastTurnHeardTo ?? 0), overReply: Boolean(this.upstreamReplyOpen || this.modelSpeechOpen || this.phonePlaying),
      nearV: Date.now() - Math.max(this.phoneQuietAt ?? 0, this.lastOutputAudioAt ?? 0) < (this.options.turnEndSpeechMs ?? TURN_END_SPEECH_MS)};
    if (!replay && (type === "conversation.item.input_audio_transcription.completed" || type === "conversation.item.input_audio_transcription.failed")) { this.closedTurn = this.turnOpen; this.turnOpen = null; }
    if (!replay && (type === "response.done" || type === "response.canceled") && this.upstreamReplyOpen) { this.upstreamReplyOpen = false; this.request.onReplyClosed?.(); }
    // The empty turn before a typed message (sendTypedSpeech): committed, then answered with nothing.
    if (this.typedFlush && !replay) {
      if (type === "input_audio_buffer.committed") this.typedFlush.committed = true;
      else if (type === "response.done" && this.typedFlush.committed) this.typedFlush.done();
    }
    if (this.ownAnswerDrop && type === "response.output_audio.started" && responseId && !replay) {
      const drop = this.ownAnswerDrop; this.ownAnswerDrop = null;
      if (Date.now() <= drop.until && responseId !== this.audioResponseId) {
        this.retiredResponses.add(responseId);if(this.retiredResponses.size>256)this.retiredResponses.delete(this.retiredResponses.values().next().value);
        this.#diagnostic({stage: "own-turn-while-tool"});
      }
    }
    if (responseId && this.retiredResponses.has(responseId) && type?.startsWith("response.")) return;
    // SeedRealtime's answer to V's echo can call a tool before any of its events carries an id (12-09: end_call, answering
    // V's own goodbye heard back, began the hang-up again; V said goodbye five times). Such a call is part of that answer.
    if (this.request.forcedTurnEnd && this.echoAnswerAt != null && !replay && !responseId && type?.startsWith("response.function_call")) {
      if (Date.now() - this.echoAnswerAt <= PLAYBACK_ECHO_REPLY_MS) return void this.#diagnostic({stage: "echo-answer-tool-dropped"});
      this.echoAnswerAt = null;
    }
    if(this.request.nativeDuplex){
      // response.done carries usage and can arrive after the next turn starts.
      // An anonymous terminal cannot finish an identified new playback queue.
      if(type==='response.done'&&!responseId)return;
      if(type==='response.canceled'&&!responseId&&!this.cancelledOutputPending)return;
      if(type?.startsWith('response.output_audio.')&&type!=='response.output_audio.started'){
        const owner=responseId??this.nativeTtsResponseId;
        if(!owner||this.retiredResponses.has(owner))return;
      }
    }
    if(this.request.nativeDuplex&&responseId&&!replay&&this.playbackEchoAt!==null&&type?.startsWith('response.')&&!this.#knownNativeResponse(responseId)){
      const echoReply=Date.now()-this.playbackEchoAt<=PLAYBACK_ECHO_REPLY_MS;
      const noise=this.noiseEcho===true;
      this.playbackEchoAt=null;this.noiseEcho=false;
      if(echoReply){
        // V's own voice heard again: its reply is not one the caller waits for (12-08 candidates: left open 13–16 s).
        this.replyWait = null;
        this.retiredResponses.add(responseId);if(this.retiredResponses.size>256)this.retiredResponses.delete(this.retiredResponses.values().next().value);
        // SeedRealtime's audio carries no response id: without this its answer played on as the line before it (12-09).
        if(this.request.forcedTurnEnd)this.nativeTtsResponseId=responseId;
        this.request.onEvent?.({direction:'server',type:'native.playback-echo-reply',responseId,...(noise?{noise:true}:{})});return;
      }
    }
    if(this.request.nativeDuplex&&responseId&&!replay){
      let candidate=this.nativeAsideCandidates.get(responseId);
      if(type==='response.output_text.delta'&&typeof event.delta==='string'){
        if(!this.nativeTextResponses.has(responseId)&&!event.delta.trim())return;
        if(!this.nativeTextResponses.has(responseId)){
          this.nativeTextResponses.add(responseId);
          if(this.nativeTextResponses.size>256)this.nativeTextResponses.delete(this.nativeTextResponses.values().next().value);
          if(/^\s*[(（]/u.test(event.delta)){
            if(this.nativeAsideCandidates.size>=8)return this.#fail(new Error('语音说明积压，请重新拨号。'));
            candidate={text:'',audio:[],bytes:0};this.nativeAsideCandidates.set(responseId,candidate);
          }
        }
        if(candidate){candidate.text+=event.delta;if(candidate.text.length>8000)return this.#fail(new Error('语音说明过长，请重新拨号。'));return;}
      }
      if(type==='response.output_text.done'){
        this.nativeAsideCandidates.delete(responseId);
        if(!this.nativeLiteralRead&&nativeListeningAside(event.text)){
          this.retiredResponses.add(responseId);if(this.retiredResponses.size>256)this.retiredResponses.delete(this.retiredResponses.values().next().value);
          if(this.audioResponseId===responseId)this.audioResponseId=this.deliveredAudioResponseId;
          this.request.onEvent?.({direction:'server',type:'native.listening-aside',responseId});return;
        }
        if(candidate){
          // A normal parenthesized answer remains audible. Replaying bypasses
          // this small output hold, never the event identity/dedup boundary.
          for(const held of candidate.audio)this.#handleEvent(held,true);
        }
      }else if(candidate&&type?.startsWith('response.output_audio.')){
        candidate.bytes+=typeof event.delta==='string'?event.delta.length:0;
        if(candidate.bytes>2_000_000)return this.#fail(new Error('语音说明缓存过大，请重新拨号。'));
        candidate.audio.push(event);return;
      }
    }
    if (this.request.nativeDuplex && responseId && (
      type === "response.output_audio.started" ||
      type === "response.output_text.delta" && typeof event.delta === "string" && event.delta.trim() ||
      type === "response.output_text.done" && typeof event.text === "string" && event.text.trim()
    )) this.#acceptNativeResponse(responseId);
    // This service emits TTSSentenceStart, without response.created. Use its
    // actual response ID as the boundary; an old tail cannot reopen playback.
    if (type === "response.output_audio.started") {
      this.cancelledOutputPending = false;
      this.outputClosed = false;
      this.responseActive = true;
      this.audioResponseId = responseId;
      this.audioStartedAt = Date.now();
      if (this.request.nativeDuplex) this.nativeTtsResponseId = responseId;
      const caption = this.pendingSpeechCaption;
      if (caption) {
        if (event.tts_type === "chat_tts_text" && !caption.started) {
          caption.started = true; caption.responseId = responseId;
        } else if (event.tts_type === "default" || responseId !== caption.responseId) {
          this.pendingSpeechCaption = null;
        }
      }
      if (this.pendingGreeting) {
        if (event.tts_type === "chat_tts_text" && !this.pendingGreeting.started) {
          this.pendingGreeting.started = true;
          this.pendingGreeting.responseId = responseId;
        } else if (event.tts_type === "default" || responseId !== this.pendingGreeting.responseId) {
          this.pendingGreeting = null;
        }
      }
      if (event.tts_type === "default") this.injectedSpeech = false;
      if (this.script && !this.script.responseId && event.tts_type === "chat_tts_text") this.script.responseId = responseId;
    }

    if (type === "error" && this.cancelledOutputPending &&
      (event.error?.event_id === this.cancelEventId || event.event_id === this.cancelEventId)) {
      // response.cancel is documented to return an error when its target ended
      // in the race between local playback and the upstream command. A refused
      // cancel never ends the session; record that it happened, not its text.
      this.request.onEvent?.({ direction: "server", type: "client.response.cancel.rejected" });
      return;
    }
    if (type === "error") return this.#recover(classifySeeduplexError(event));
    if (type === "session.created") {
      const resumed = Boolean(this.sessionId);
      if (resumed && event.session?.id !== this.sessionId) return this.#fail(new Error("语音上下文未能恢复，请重新拨号。"));
      this.sessionId = optionalString(event.session?.id) ?? this.sessionId;
      this.ready = true;
      this.reconnecting = false;
      this.inputMuted = false;
      // A typed message committed on the connection that dropped is never recognised now.
      this.typedTurns = 0;
      this.lastInputAt = Date.now();
      this.cancelledOutputPending = false;
      this.outputClosed = false;
      this.seenEvents.clear();
      clearTimeout(this.connectTimer);
      this.connectResolve?.();
      if (this.switching) { this.switching = false; this.#diagnostic({stage:"proactive-switched",on:this.proactive}); this.#settleSwitch(); }
      else if (resumed || this.contextDropped) this.#diagnostic({stage:"recovered"});
      else this.request.onReady?.();
      if (this.greetAfterReconnect) { this.greetAfterReconnect = false; this.triggerGreeting(); }
      this.inputTimer ??= setInterval(() => this.#watchInput(), 250);
      this.inputTimer.unref?.();
      for (const queued of this.outbox.splice(0)) this.#send(queued);
      this.#pumpInput();
      return;
    }
    if (
      type === "conversation.item.input_audio_transcription.started" ||
      type === "conversation.item.input_audio_transcription.completed"
    ) {
      // Any user transcription means a new turn is underway, so output must
      // reopen even when the provider never announces a Gateway-visible
      // response.created for it. Without this the Gateway loses its turn-bound
      // fallback claim and the next reply is dropped silently. Unlike the
      // owner-announcement reset below, reopening output has no ordering
      // hazard: outputClosed is only ever set once a turn has completed.
      this.outputClosed = false;
    }
    // Seeduplex revises the whole candidate phrase in each delta, including
    // corrections to earlier characters. Only the completed event owns a turn.
    if (type === "conversation.item.input_audio_transcription.delta" && this.request.onInputCaption &&
        this.captionItem && event.item_id === this.captionItem && typeof event.delta === 'string') {
      this.hasInputCaption = true;
      // (A turn the model opened itself is not the caller's: no draft of it, no final words of theirs will replace it.)
      this.request.onInputCaption(this.#ownTurn() ? '' : event.delta.slice(-4000));
    }
    if (type === "conversation.item.input_audio_transcription.completed" || type === "conversation.item.input_audio_transcription.failed") {
      if (!event.item_id || event.item_id === this.captionItem) this.#clearInputCaption();
    }
    if (type === "conversation.item.input_audio_transcription.started") {
      if (this.profile?.vision) { this.#releasePictures(); this.turnStartedAt = Date.now(); }
      if (this.script && !this.script.turnAt && (this.script.responseId || this.request.forcedTurnEnd)) this.script.turnAt = Date.now();
      this.#clearInputCaption();
      // (A typed message is already shown as typed: what recognition makes of its speech is not a caption.)
      this.captionItem = this.typedTurns > 0 ? null : event.item_id;
      this.playbackEchoAt = null;
      if(this.request.nativeDuplex)this.request.onInputSpeech?.(true,this.typedTurns>0?{typed:true}:undefined);
      // Speech the service speaks for us (a board lesson) does not stop for the caller by
      // itself. On a native duplex call the phone already holds playback while someone talks;
      // the speech is cancelled only once the utterance is recognised and is not V's own voice
      // coming back. Cancelling at the first sound cut lessons off after a few seconds whenever
      // a loud speaker's echo started recognition (11/21: 8 s and 11 s of 40 s and 30 s lessons).
      // (`yieldToModel`: the speech is not cancelled for the utterance at all. An answer to it replaces
      // the speech; what the service judges was not said to V (floor-judge.mjs) leaves it playing.)
      if (this.injectedSpeech && this.responseActive) {
        if (this.request.nativeDuplex) this.injectedCancelPending = !this.request.yieldToModel;
        else this.#cancelUpstreamResponse(true);
      }
      this.responseOwnerAnnounced = false;
      this.responseOwnerId = undefined;
    }
    if (type === "conversation.item.input_audio_transcription.completed") {
      // A completed transcription carrying real text is the only evidence that
      // the user actually spoke. Only then does a pending barge-in earn the
      // right to tear the upstream generation down. This runs after the reset
      // above so the fresh suppression is not immediately cleared.
      const spoken = optionalString(event.transcript) ?? optionalString(event.text);
      // The first utterance recognised after a typed message was committed is that message.
      this.typedTranscript = this.typedTurns > 0;
      if (this.typedTranscript) this.typedTurns -= 1;
      // The voice under the words (speech-evidence.mjs): logged with them; with wordless:'drop', words with no voice under
      // them at all are not the caller's (a typed message's speech and a turn the model opened itself are judged elsewhere).
      // (From where the last turn's audio ended at the earliest: the caller's own words just before are not this turn's voice.)
      const heard = !replay && this.closedTurn && spoken ? this.voiceEvidence.between(this.closedTurn.heardFrom, this.voiceEvidence.at()) : null;
      if (!replay) this.lastTurnHeardTo = this.voiceEvidence.at();
      this.turnVoice = heard && !this.typedTranscript ? {voicedMs: heard.voicedMs, runMs: heard.runMs} : null;
      const wordless = Boolean(this.wordlessDrop && this.request.nativeDuplex && heard && !this.typedTranscript && !this.#ownTurn() &&
        heard.frames * EVIDENCE_FRAME_MS >= WORDLESS_MIN_MS && !heard.voice);
      this.turnWordless = wordless;
      if (wordless) this.#diagnostic({stage: "wordless-turn", chars: Array.from(spoken).length, voicedMs: heard.voicedMs, runMs: heard.runMs, frames: heard.frames});
      if(this.request.nativeDuplex)this.request.onInputSpeech?.(false,{recognized:Boolean(spoken?.trim())&&!wordless,...(this.typedTranscript?{typed:true}:{})});
      // V's own voice, heard again from a loud phone speaker while its reply still plays: the
      // reply goes on, and the model's answer to the echo is never played.
      // A turn that opened over V or just after it, for a model that does not tell V's voice from the caller's
      // (forcedTurnEnd; ended by us or by itself): V's whole line heard again is echo too, after V has stopped.
      const overV = this.request.forcedTurnEnd && Boolean(this.closedTurn?.overReply || this.closedTurn?.nearV);
      this.closedTurn = null;
      this.echoAnswerAt = null;
      const noiseTurn = this.noiseTurn; this.noiseTurn = false;
      if(this.request.nativeDuplex&&spoken&&!this.typedTranscript&&(noiseTurn||wordless||this.request.isPlaybackEcho?.(spoken)||overV&&this.request.isPlaybackEcho?.(spoken,{after:true}))){
        this.noiseEcho = noiseTurn || wordless;
        if (noiseTurn) this.#diagnostic({stage: "noise-turn", chars: Array.from(spoken).length});
        this.playbackEchoAt=Date.now();
        if (this.request.forcedTurnEnd) this.echoAnswerAt = this.playbackEchoAt;
        this.request.onEvent?.({direction:'server',type:'native.playback-echo',preservedResponseId:this.audioResponseId});
      }
      if (this.injectedCancelPending) {
        this.injectedCancelPending = false;
        if (spoken?.trim() && this.playbackEchoAt === null && this.injectedSpeech && this.responseActive) this.#cancelUpstreamResponse(true);
      }
      if(this.request.nativeDuplex&&!this.typedTranscript)this.nativeLiteralRead=/朗读|复述|念出|读出|原样|逐字/u.test(spoken??'');
      // A finished utterance after an earlier cancel opens the next turn, whose
      // reply text arrives before its first audio. Retired response ids still
      // filter the cancelled tail.
      if (spoken && this.cancelledOutputPending) this.cancelledOutputPending = false;
      if (spoken && this.bargeInPending && this.playbackEchoAt === null) this.#cancelUpstreamResponse();
      this.bargeInPending = false;
    }
    if(type === "conversation.item.input_audio_transcription.failed"){this.injectedCancelPending = false;this.closedTurn = null;if(this.typedTurns>0)this.typedTurns -= 1;}
    if(type === "conversation.item.input_audio_transcription.failed" && this.request.nativeDuplex)this.request.onInputSpeech?.(false,{recognized:false});
    const continuingBatch = this.toolBatches.find((batch) => batch.continuing);
    const internalContinuationResponse =
      type === "response.created" &&
      (Boolean(continuingBatch) || this.responseOwnerAnnounced);
    if (type === "response.created") {
      // The cancellation suppression exists to swallow the tail of the
      // generation that was cancelled. A new response.created IS the next
      // generation, so it ends the suppression. Clearing on the user
      // transcription instead armed the suppression over the very turn that
      // transcription started, which silenced that turn's whole reply.
      this.cancelledOutputPending = false;
    }
    if (type === "response.created") {
      this.responseActive = true;
      if (!internalContinuationResponse) {
        this.responseOwnerAnnounced = true;
        this.responseOwnerId = optionalString(event.response_id);
        this.outputClosed = false;
      }
    }
    if (
      this.outputClosed &&
      (type === "response.canceled" ||
        type === "response.done" ||
        type.startsWith("response.output_"))
    ) {
      // The continued consult already completed this Gateway output generation.
      // Seeduplex keeps trailing frames on its own internal response after the
      // final speech_text_buffer commit; forwarding them reaches a Gateway that
      // has no live response owner. The next Gateway-visible response.created
      // reopens output.
      return;
    }
    if (
      this.cancelledOutputPending &&
      (type === "response.canceled" ||
        type === "response.done" ||
        type.startsWith("response.output_"))
    ) {
      // Ignore frames from the provider generation that the browser already
      // cancelled. A subsequent response.created opens the next generation.
      return;
    }
    if (type === "session.closed") {
      // The service ending the session itself (not after our session.close) ends the call: what it
      // said is kept, so the next one can be told apart (11/21: a call cut 0.14 s after a turn, no record).
      const ours = this.terminal;
      if (!ours) this.#diagnostic({stage: "upstream-closed", ...closedDetail(event)});
      this.terminal = true;
      this.ready = false;
      clearInterval(this.inputTimer);clearTimeout(this.pacingTimer);
      // (Said before the socket closes: its own close handler reports an ordinary end.)
      this.#notifyClose(ours ? "completed" : "upstream-closed");
      this.socket?.close();
      return;
    }
    if (
      (type === "conversation.item.input_audio_transcription.started" && !this.request.nativeDuplex) ||
      type === "response.canceled"
    ) {
      this.request.onClearAudio?.("barge-in");
    }
    if (type === "conversation.item.input_audio_transcription.completed") {
      const text = optionalString(event.transcript) ?? optionalString(event.text);
      if (this.typedTranscript) { this.typedTranscript = false; this.toolNoticeUsed = false; }
      else if (text && this.#ownTurn()) {
        // With 主动说话 on the model also opens caller turns itself, on a silent line: no voice from the caller since
        // their last turn makes it the model's own. Kept in the log, never the caller's words or request. Its answer is
        // what V says on its own, except while one of V's tools is still out: then it would speak for a result not in
        // yet (12/04: "合影做好了" 10 s before the picture was), so it is not played.
        if (this.pendingToolCalls.size) this.#dropOwnAnswer();
        this.request.onTranscript?.("user", text, true, undefined, {turnId: event.item_id ?? event.turn_id, own: true});
      }
      else if (text) {
        this.toolNoticeUsed = false;
        this.request.onTranscript?.("user", text, true, undefined, {turnId: event.item_id ?? event.turn_id, ...(this.turnVoice ? {voice: this.turnVoice} : {}),
          ...(this.turnWordless ? {wordless: true} : this.playbackEchoAt !== null ? {playbackEcho: true} : {})});
      }
      if (this.profile?.vision) this.voicedFrames = 0;
    }
    const workingBatch = continuingBatch;
    const suppressWorkingTranscript =
      workingBatch?.phase === "waiting-working-audio" ||
      workingBatch?.phase === "waiting-working-tts";
    if (
      type === "response.output_text.delta" &&
      typeof event.delta === "string" &&
      !suppressWorkingTranscript
    ) {
      this.request.onTranscript?.("assistant", event.delta, false, undefined, {responseId});
    }
    if (
      type === "response.output_text.done" &&
      typeof event.text === "string" &&
      !suppressWorkingTranscript
    ) {
      this.request.onTranscript?.("assistant", event.text, true, undefined, {responseId});
    }
    if (
      type === "response.output_audio.delta" &&
      typeof event.delta === "string" &&
      workingBatch?.phase !== "waiting-working-audio"
    ) {
      try {
        const audio = decodeSeeduplexFloat32Pcm(event.delta);
        const caption = this.pendingSpeechCaption;
        if (audio.length && caption?.started &&
          (!responseId || responseId === caption.responseId) &&
          (this.audioResponseId ?? responseId ?? null) === caption.responseId) {
          this.pendingSpeechCaption = null;
          this.request.onTranscript?.("assistant", caption.text, true, caption.source);
        }
        const greeting = this.pendingGreeting;
        if (audio.length && greeting?.started &&
          (!responseId || responseId === greeting.responseId) &&
          (this.audioResponseId ?? responseId ?? null) === greeting.responseId) {
          // SayHello returns PCM but no output_text events. Publish the exact
          // submitted speech only when its first valid audio frame arrives.
          this.pendingGreeting = null;
          this.request.onTranscript?.("assistant", greeting.text, true, "greeting");
        }
        // A packet's own identity is authoritative. Never stamp a late old
        // chunk with the current TTS ID. Anonymous chunks remain owned by the
        // most recent TTS start, not a new answer's earlier text event.
        const deliveredId=responseId??(this.request.nativeDuplex?this.nativeTtsResponseId:this.audioResponseId);
        if(this.request.nativeDuplex&&(!deliveredId||this.retiredResponses.has(deliveredId)))return;
        if(audio.length){this.deliveredAudioResponseId=deliveredId;this.producedAudio=true;}
        if(audio.length&&this.script&&deliveredId===this.script.responseId){this.script.bytes+=audio.length;this.script.lastAudioAt=Date.now();}
        // Another answer heard before any of the speech was made: V has gone on, the speech is not resumed (haltedSpeech()).
        else if(audio.length&&this.script&&!this.script.bytes)this.script.overtaken=true;
        this.request.onAudio(audio, { ...(this.injectedSpeech ? {source:"injected-speech"} : {}), responseId: deliveredId });
        this.request.onMark?.(`seeduplex-audio-${randomUUID()}`);
      } catch {
        return this.#fail(new Error("Invalid Seeduplex audio output"));
      }
    }
    if (type === "response.output_audio.done") {
      const script = this.script;
      if (script?.responseId && (responseId ?? this.nativeTtsResponseId ?? this.audioResponseId) === script.responseId) {
        // All of it was made: its length gives this voice's pace for the next one.
        const ms = script.bytes / 48 / Array.from(script.text).length;
        if (script.bytes && Number.isFinite(ms)) this.scriptMsPerChar = Math.min(220, Math.max(110, ms));
        this.script = null;
      }
      this.pendingGreeting = null;
      this.pendingSpeechCaption = null;
      this.request.onAudioSegmentDone?.();
      const continuing = this.toolBatches.find(
        (batch) =>
          batch.continuing &&
          (batch.phase === "waiting-working-audio" ||
            batch.phase === "waiting-working-tts" ||
            batch.phase === "waiting-final-audio"),
      );
      if (continuing?.phase === "waiting-working-audio") {
        continuing.phase = "waiting-working-tts";
        const spoken = this.pendingWorkingSpeech ?? nextSeeduplexWorkingSpeech();
        this.request.onTranscript?.("assistant", spoken, true);
        this.#send({
          type: "speech_text_buffer.commit",
          event_id: `event_${randomUUID()}`,
          text: spoken,
        });
      } else if (continuing?.phase === "waiting-working-tts") {
        continuing.phase = "waiting-finals";
        this.#dispatchContinuedResult(continuing);
      } else if (continuing?.phase === "waiting-final-audio") {
        continuing.phase = "completed";
        this.toolBatches.splice(this.toolBatches.indexOf(continuing), 1);
        this.skipNextResponseDone = true;
        // A continued consult is one Gateway output generation even though
        // Seeduplex creates separate upstream responses for the working and
        // final speech_text_buffer commits. Complete the exact response id that
        // established Gateway ownership, not the last internal upstream id.
        this.#onResponseDone({
          status: "completed",
          responseId: this.responseOwnerId ?? event.response_id,
        });
        this.outputClosed = true;
      } else {
        this.#onResponseDone({ status: "completed", responseId: responseId??(this.request.nativeDuplex?this.nativeTtsResponseId:undefined) });
      }
      this.responseActive = false;
    } else if (type === "response.done") {
      if (this.skipNextResponseDone) {
        this.skipNextResponseDone = false;
      } else {
        const hasOpenContinuation = this.toolBatches.some(
          (batch) => batch.continuing && batch.phase !== "completed",
        );
        if (!hasOpenContinuation) {
          this.#onResponseDone({
            status: "completed",
            responseId: event.response_id ?? optionalString(event.response?.id),
          });
        }
      }
      this.responseActive = false;
    } else if (type === "response.canceled") {
      this.responseActive = false;
      this.#onResponseDone({
        status: "cancelled",
        responseId: event.response_id,
        reason: "barge-in",
      });
    }
    if (type === "response.function_call_arguments.done") this.#onToolCalls(event.items);
    // Completion is emitted only through the typed onResponseDone callback.
    // Forwarding the same raw events activates OpenClaw's legacy completion
    // fallback and would end a continued Agent turn after the working audio.
    if (
      type !== "response.done" &&
      type !== "response.output_audio.done" &&
      !internalContinuationResponse
    ) {
      this.request.onEvent?.({
        direction: "server",
        type: typeof type === "string" ? type : "unknown",
        responseId: optionalString(event.response_id),
      });
    }
  }

  #onToolCalls(items) {
    if (!Array.isArray(items) || !items.length) return;
    const allowed = new Set((this.request.tools ?? []).map((tool) => tool.name));
    const calls = [];
    for (const item of items) {
      const callId = optionalString(item?.call_id);
      const name = optionalString(item?.name);
      if (!callId || !name || !allowed.has(name)) {
        return this.#fail(new Error("Invalid Seeduplex tool call"));
      }
      let args;
      try {
        args = JSON.parse(item.arguments);
      } catch {
        return this.#fail(new Error("Invalid Seeduplex tool call"));
      }
      const signature = JSON.stringify([name,args]);
      if (this.seenToolCalls.has(callId)) {
        if (this.seenToolCalls.get(callId) !== signature) return this.#fail(new Error("Seeduplex tool identity conflict"));
        continue; // Resumption can redeliver a known call; never execute it twice.
      }
      if (calls.some(call => call.callId === callId)) return this.#fail(new Error("Invalid Seeduplex tool call"));
      calls.push({ callId, name, args });
    }
    if (!calls.length) return;
    if (this.pendingToolCalls.size + this.backgroundTools.size + calls.length > MAX_TOOL_CALLS) {
      return this.#fail(new Error("Seeduplex tool-call session limit exceeded"));
    }
    const batch = {
      ids: calls.map((call) => call.callId),
      results: new Map(),
      continuing: false,
      finalResults: new Map(),
      phase: "collecting",
    };
    this.toolBatches.push(batch);
    // Host-owned cached PCM explains the selected function without injecting
    // another upstream response or delaying its native function result.
    const notice = !this.toolNoticeUsed && this.request.toolStartNotice?.(calls[0]);
    if (notice) {
      this.toolNoticeUsed = true;
      this.request.onToolStartNotice?.(notice, calls[0]);
    }
    for (const call of calls) {
      this.seenToolCalls.set(call.callId, JSON.stringify([call.name,call.args]));
      this.pendingToolCalls.set(call.callId, batch);
      if (
        call.name === "openclaw_agent_consult" &&
        typeof this.request.runAgentConsult === "function"
      ) {
        // Gateway-relay sessions provide runAgentConsult and therefore own the
        // entire delegation. Publishing the same call through onToolCall makes
        // the browser start a second Agent run against the same session.
        const workingSpeech = nextSeeduplexWorkingSpeech();
        this.pendingWorkingSpeech = workingSpeech;
        this.submitToolResult(
          call.callId,
          {
            status: "working",
            language: "zh-CN",
            message: workingSpeech,
            instruction: "只使用中文播报 message 字段，不要说任何英文。",
          },
          { willContinue: true },
        );
        this.agentConsultTail = this.agentConsultTail.then(() =>
          this.#runAgentConsult(call),
        );
      } else {
        this.request.onToolCall?.({
          itemId: call.callId,
          callId: call.callId,
          name: call.name,
          args: call.args,
        });
      }
    }
    // Bound dedup memory without imposing a lifetime limit on healthy calls.
    for (const id of this.seenToolCalls.keys()) {
      if (this.seenToolCalls.size <= 2048) break;
      if (!this.pendingToolCalls.has(id) && !this.backgroundTools.has(id)) this.seenToolCalls.delete(id);
    }
  }

  async #runAgentConsult(call) {
    try {
      const result = await this.request.runAgentConsult({
        prompt: buildSeeduplexAgentConsultPrompt(call.args),
        signal: this.abortController.signal,
      });
      if (this.terminal || this.abortController.signal.aborted) return;
      const normalizedResult = buildAgentConsultProviderResult(result);
      if (typeof normalizedResult.result === "string") {
        normalizedResult.result = stripEnglishLeadIn(
          normalizedResult.result,
          JSON.stringify(call.args ?? {}),
        );
      }
      this.submitToolResult(call.callId, normalizedResult);
    } catch {
      if (this.terminal || this.abortController.signal.aborted) return;
      this.submitToolResult(call.callId, {
        error: "The OpenClaw agent consult failed. Tell the user it did not complete.",
      });
    }
  }

  #knownNativeResponse(responseId) {
    return [this.nativeResponseId,this.audioResponseId,this.deliveredAudioResponseId,this.nativeTtsResponseId].includes(responseId)||this.nativeTextResponses.has(responseId)||this.nativeAsideCandidates.has(responseId);
  }

  #acceptNativeResponse(responseId) {
    const previous=this.nativeResponseId??this.deliveredAudioResponseId;
    if(previous===responseId)return;
    this.nativeResponseId=responseId;
    // Keep speech-control ownership aligned with the accepted response while
    // its first audio is still pending. The old stream is retired locally;
    // no upstream cancellation or background-task cancellation is issued.
    this.audioResponseId=responseId;
    if(previous){
      this.retiredResponses.add(previous);
      if(this.retiredResponses.size>256)this.retiredResponses.delete(this.retiredResponses.values().next().value);
      this.request.onClearAudio?.("response-replaced",{retiredResponseId:previous});
    }
  }

  #onResponseDone(outcome) {
    const key = optionalString(outcome.responseId) ?? "active-response";
    if (this.completedResponses.has(key)) return;
    if (this.completedResponses.size >= MAX_TOOL_CALLS) {
      this.completedResponses.delete(this.completedResponses.values().next().value);
    }
    this.completedResponses.add(key);
    this.request.onResponseDone?.(outcome);
  }

  #fail(error) {
    if (this.terminal) return;
    this.terminal = true;
    this.ready = false;
    this.abortController.abort(error);
    clearTimeout(this.connectTimer);
    clearTimeout(this.reconnectTimer);clearTimeout(this.pacingTimer);clearInterval(this.inputTimer);
    this.outbox.length = 0;
    this.connectReject?.(error);
    try {
      this.request.onError?.(error);
    } finally {
      this.#notifyClose("error");
      this.socket?.close();
    }
  }

  #notifyClose(reason) {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.request.onClose?.(reason);
  }
}

// A few short scalar fields of an upstream close (reason, code, message…), never audio or text.
function closedDetail(event) {
  const detail = {};
  const pick = (source, prefix = '') => {
    for (const [key, value] of Object.entries(source ?? {})) {
      if (Object.keys(detail).length >= 8) return;
      if (['type', 'event_id', 'audio', 'delta', 'transcript', 'text', 'instructions'].includes(key)) continue;
      if (['string', 'number', 'boolean'].includes(typeof value)) detail[prefix + key] = String(value).slice(0, 160);
      else if (value && typeof value === 'object' && !Array.isArray(value) && !prefix) pick(value, key + '.');
    }
  };
  pick(event);
  return detail;
}

const seeduplexSocketOptions = (apiKey, resourceId = SEEDUPLEX_RESOURCE_ID) => ({
  headers: {
    "X-Api-Key": apiKey,
    ...(resourceId ? {"X-Api-Resource-Id": resourceId} : {}),
    "X-Api-Connect-Id": randomUUID(),
  },
  handshakeTimeout: 15_000,
  maxPayload: MAX_UPSTREAM_MESSAGE_BYTES,
  perMessageDeflate: false,
});

// Open the upstream transport before the call's session is known. No session
// is created and nothing is sent; take() hands a still-usable socket to the
// bridge once, and close() drops one that was never needed.
export function preconnectSeeduplex({ apiKey, createWebSocket = createDefaultWebSocket, upstream = SEEDUPLEX_UPSTREAM }) {
  let socket = null, dead = false, taken = false;
  const fail = () => { dead = true; };
  const drop = () => { try { if (socket.terminate) socket.terminate(); else socket.close(); } catch {} };
  Promise.resolve().then(() => createWebSocket(upstream, seeduplexSocketOptions(apiKey))).then(value => {
    socket = value;
    // These listeners stay for the socket's life so an early failure is never unhandled.
    socket.on("error", fail);
    socket.on("close", fail);
    socket.on("unexpected-response", (_request, response) => { fail(); response?.resume?.(); });
    if (dead) drop();
  }, fail);
  return {
    take() {
      if (taken || dead || !socket || socket.readyState > 1) return null;
      taken = true;
      return socket;
    },
    close() {
      if (taken || dead) return;
      dead = true;
      if (socket) drop();
    },
  };
}

export function buildSeeduplexRealtimeVoiceProvider(options = {}) {
  return {
    id: "seeduplex",
    label: "Volcengine Seeduplex 3.0",
    aliases: ["volcengine", "doubao"],
    defaultModel: SEEDUPLEX_MODEL,
    models: [SEEDUPLEX_MODEL],
    voices: Object.keys(SEEDUPLEX_VOICES),
    autoSelectOrder: 30,
    capabilities: {
      transports: ["gateway-relay"],
      inputAudioFormats: [{ encoding: "pcm16", sampleRateHz: 24_000, channels: 1 }],
      outputAudioFormats: [{ encoding: "pcm16", sampleRateHz: 24_000, channels: 1 }],
      supportsBrowserSession: false,
      supportsBargeIn: true,
      handlesInputAudioBargeIn: true,
      supportsToolCalls: true,
      supportsVideoFrames: false,
      supportsSessionResumption: false,
    },
    resolveConfig: ({ rawConfig }) => ({
      ...rawConfig,
      model: optionalString(rawConfig.model) ?? SEEDUPLEX_MODEL,
      voice: optionalString(rawConfig.voice) ?? "xiaohe",
    }),
    isConfigured: ({ providerConfig }) =>
      Boolean(resolveSeeduplexApiKey(providerConfig, options.env)),
    createBridge: (request) => new SeeduplexRealtimeVoiceBridge(request, options),
  };
}
