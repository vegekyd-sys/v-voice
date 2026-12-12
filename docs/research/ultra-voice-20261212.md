# Ultra as the voice model (12-12)

Idea (Tianyi, 12-12): drop the speech-to-speech model and let Ultra, the lesson writer's model, answer every turn. A call opens straight onto it.

Ultra = `deepseek/deepseek-v4.1-flash-1017-ultrafast` through Vercel AI Gateway, the same key as the lesson writer (`VOICE_LESSON_THINK_GATEWAY_API_KEY`).

## The first attempt and why it stopped

- **When:** Candidate `ds-ultra-20261113`, branch `codex/ds-ultra-voice-candidate-20261113`, doc `docs/candidates/ds-ultra-20261113.md` on that branch.
- **How it worked:** each turn ran as a normal persisted V session turn through the Gateway (`agent`, thinking high), with the session's whole history, memory and tools. ASR was Volcengine streaming; TTS was Xiaohe (TTS 2.0).
- **Why it was slow:** the per-turn input was about 480k tokens (99.99 % cache hits). First text took 5.3-6.0 s. From the end of speech to V's first sound was 5.4-6.0 s; a tool turn took 11.5 s.
- **The decision:** 11-13, Tianyi accepted that 5-7 s to first words was the Gateway's limit. 11-19 he paused it: "速度有点慢 暂不继续尝试". Correctness was fine: barge-in, tools and multi-turn all worked.

## What is different now

- **One direct request per turn.** A turn is a chat completion with the call's own instructions and tools, about 5k tokens, built the way the lesson writer builds its request. It is not a Gateway session turn.
- **Ultra is fast with a small prompt.** First words come in 0.43-0.67 s with thinking `low`.
- **The slow parts overlap:**
  - The ASR end window is 400 ms instead of the service default.
  - The answer starts on the recognizer's partial once it has held still for 100 ms. It is kept only if the final text has the same words.
  - The first clause is spoken while the rest is still being written.

## Design

The model id is `ultra` (`lab/realtime-direct-tools/ultra-voice-provider.mjs`). It speaks the same bridge contract as the Gemini adapter.

### Hearing the caller

- `VolcAsrStream` with `end_window_size` (new `endWindowMs` option) and `enable_nonstream`, the ASR key the native interrupt lane already uses. Partials become `onInputCaption` and `onInputSpeech(true)`. A final utterance becomes the caller's turn.
- V's own voice heard back is dropped with the call's `isPlaybackEcho`, as for Gemini.
- **Barge-in:** V stops once the caller has said 3 or more characters over it, so a short 「嗯」 does not stop V.
- **Over a lesson script:** the floor judge decides, as for SeedRealtime. The bridge reports its own turns (`providerTurnEvents`), so `session.mjs` holds the answer and the bridge's `floorVerdict` either stops the script (`cut`) or drops the answer (`dropped`).
- **Half a sentence:** the model replies 「…」 when the caller clearly has not finished. Nothing is said, and the next utterance is answered together with it. This is the model's judgment, not a word list.

### Answering

- The call's own instructions (persona, routing, screen, the shared context) are followed by `ULTRA_SPEECH_RULES`, which say how to write for being read aloud. It gets the call's function tools.
- Tool calls go to `session.mjs` like any function-tool model's. The next round's speech follows the short line instead of cutting it.
- **Lessons and discussions:** `explain_on_board`, the lite backend. Its script comes back through `completeBackgroundTool` and is said word for word: no model sits between the writer and the voice.

### Speaking

- TTS 2.0 (`seed-tts-2.0`, the realtime key) with the caller's chosen V voice, the same speakers as SeedDuplex (`SEEDUPLEX_VOICES`, Xiaohe by default). Output is 24 kHz PCM.
- Pieces are cut at the first pause, then at sentence ends. Up to two are synthesized ahead, and they play strictly in order.
- Audio is paced to the phone by the existing paced downlink (`providerTurnEvents`).

### Traits and switches

- **Traits:** `tools:'function'`, `explains:'lesson'`, `typedTurns`, `typedInput:'text'`, `compactResults`, `providerTurnEvents`, `callHandoff`, `taskPromise:'judged'`, `places`.
- **Not set:**
  - `scriptAsResult`: the opening hand-over would need a second model round to fetch the rest.
  - `directVision`: photos are described by the vision model, as for Grok.
  - SeedRealtime's compensations (`visualSubjects`, `mediaPromise`).
- **Switches:** `VOICE_ULTRA=1`, plus the gateway, realtime and ASR keys. `VOICE_ULTRA_END_WINDOW_MS`, `VOICE_ULTRA_SPECULATE_MS` and `VOICE_ULTRA_REASONING` tune it. The model is listed only where it is configured.

## Measured (12-12, on V, real APIs, invented sentences, synthetic caller voice)

These are cloud-PCM measurements. They are not a call and not a phone or speaker check.

| stage | measured |
|---|---|
| ASR: speech end → final text, default window | 1.0-2.2 s (6 runs) |
| ASR: speech end → final text, `end_window_size` 400 / 300 | 0.80-0.82 s / 0.57-0.66 s |
| ASR: partial already equals the final words | 0.0-0.43 s after speech end |
| Ultra first text, ~1.2k-token prompt, effort default / low / high | 0.99-1.06 / 0.43-0.58 / 0.52-0.69 s |
| Ultra first text, ~5k-token call prompt with tools, effort low | 0.46-0.67 s (cold first request up to 1.18 s) |
| TTS 2.0 first audio (Xiaohe, 7-27 characters) | 0.40-0.48 s |
| **Speech end → V's first audio, through the bridge, no speculation** | **1.87-2.09 s** (6 turns) |
| **The same with speculation after 100 ms** | **1.32-1.97 s** (3 turns, all speculated) |
| The 11-12 attempt, for comparison | 5.4-6.0 s |

- **Tool turns:** a web search turn says its short line at about the same time as a plain answer, and the result follows it. A discussion handed to `explain_on_board` does the same, and the script follows when it is written.
- **Prefix cache:** after the first turn of a call it covered about 97 % of the prompt.
- **Probes:** `scripts/candidate/ultra-voice-probe.mjs` (the bridge) and `scripts/candidate/ultra-asr-window-probe.mjs` (ASR windows).

## Not done yet

- **No real call yet.** It has not been tried with a real voice, a phone's echo canceller, a speaker, or the iOS App.
- **The end window is a trade-off.** 400 ms ends turns sooner but cuts people who pause mid-thought. The 「…」 rule covers some of that; it has not been measured on real speech.
- **Lessons arrive whole.** The opening hand-over (the first two sentences while the rest is written) is not wired for this model yet.
- **No redial or resume after a lost link.**
- **No camera frames to the model itself.**
- **Cost per call:**
  - ASR runs for the whole call (`volc.seedasr.sauc.duration`), as the native interrupt lane already does.
  - Ultra runs once per turn, with cached prefixes.
  - TTS is billed per character.
  - It has not been measured against SeedRealtime's per-minute price.


## Ultra explains in its own words (12-12)

Tianyi's aim is two layers, not three: Ultra is both the voice and the one who explains, and backend V does the work.
The first candidate still handed lessons to `explain_on_board` and a second writer, so a lesson was two model calls
and a wait for the whole script. Now `ultra` has `explains:'speech'`:

- the call offers no `explain_on_board`; Ultra explains, gives opinions and plans in its own words (`ULTRA_OWN_WORDS_RULES`);
- the board draws along with what V says (the page's `assistant_progress` / `assistant_end` runs), as for a model
  that explains itself; what the page puts up on the question is told to Ultra (`boardOpening`) so it names those things in order;
- lookups are Ultra's own `memory_search` / `web_search` calls; `delegate_to_v` only for real tasks.

Probe (cloud PCM, invented lines, stubbed tools): an explanation of about eleven sentences started 1.34 s after the
caller stopped; an opinion question made two `memory_search` calls and was then discussed.
