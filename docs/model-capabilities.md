# One capability, every voice model

Ultra is the default for personal calls in the [December 13 release](releases/voice-ultra-20261213/release.json). SeedRealtime and GPT Live 1.1 remain available. Ultra and the Doubao models call functions directly. GPT Live hands a sentence to the router, which chooses the tool. The service owns permissions and execution for all of them. See [the turn-taking review and offline comparisons](research/natural-turns-20261213.md) for the separate candidate under test.

## GPT Live 1.2

Enable `VOICE_ENABLE_GPT_LIVE_12=1` with `VOICE_GPT_LIVE_AUTH=gateway` or the existing private Codex login file. The phone catalog ID is `gpt-live-12`. Set `VOICE_DEFAULT_MODEL=gpt-live-12` only where it should be the default. When enabled, the 1.2 phone profile supersedes 1.1. Its model ID is independent of the legacy `VOICE_GPT_LIVE_MODEL` override.

The server requests `gpt-live-1.2-codex` on the Codex subscription over WebRTC. It keeps the credentials and relays audio to web and iOS. An audio-only call never falls back to API billing. The existing delegation router, judgments, board and tools keep their separate configuration and billing. Video is off by default. Device permissions are unchanged.

A synthetic Mandarin call with Sol on December 19 reached `session.started` and returned a spoken answer. That event did not echo a model ID. Tanyang and Bailin returned an HTTP 201 followed by a sideband 404, so the picker keeps the established voices.

### Subscription audio with API video

Set `VOICE_GPT_LIVE_12_VIDEO=api` and provide `VOICE_GPT_LIVE_12_VIDEO_API_KEY` in the private service environment. To explicitly reuse the Voice decisions project key instead, set `VOICE_GPT_LIVE_12_VIDEO_KEY_SOURCE=decisions`. Without a video key and API mode, no metered video session can open. Use a project key with Live access. The phone advertises metered video before dialing. The server still requires the usual camera permissions and FFmpeg with libx264. Audio-only calls use the selected Codex voice.

The first shared JPEG (including a shared still) opens a separate [Live WebRTC session](https://developers.openai.com/api/docs/guides/voice-webrtc) with `gpt-live-1.2`. The original subscription session keeps the microphone, selected voice, conversation and all tool calls throughout. A camera connection can open or close mid-sentence without transferring an unfinished turn. Its WebRTC audio input carries silence. The API receives the video and up to 300 characters of each new user transcript to focus its observations. No prior conversation or tool results are copied into the API session. Only visual observations are passed back as silent context. Closing the camera discards pending observations.

Camera off, hangup, failure or 12 seconds without a delivered picture releases the API session. A refusal blocks automatic attempts until camera off. API startup and active time may both incur charges. Disable by unsetting the video mode.

The hybrid web phone uses the existing speech detector to lower playback to one quarter amplitude after 140 ms of sustained speech. Only a confirmed interruption clears the current answer. Quiet restores the level after 320 ms. A new answer starts at normal volume.

On December 19 the same H.264 sender and synthetic cards failed via Codex and succeeded via API. One synthetic Mandarin phone call verified a spoken passphrase, two API camera sessions with different cards, and both subscription follow-ups. A subsequent test opened video mid-utterance, then again during a long answer. The caller interrupted, asked for a number in the picture and verified it again after closing the camera. A separate spoken request produced a real image using a synthetic camera frame and V’s portrait. No personal camera, physical-device permissions or long-call recovery were tested.

### Experimental subscription-only video transport

`VOICE_GPT_LIVE_12_VIDEO=1` adds H.264 to the same upstream WebRTC session as Opus. It requires `VOICE_ENABLE_GPT_LIVE_12=1` and FFmpeg with libx264 on the service host. The existing web and App camera relay supplies adaptive JPEG frames. The server encodes independent keyframes, repeats a sharp frame on a still-scene heartbeat and stops on camera close or inactivity. It never hands the call to SeedRealtime. Disabling the switch restores the audio-only profile.

**Keep the switch off for normal calls.** On December 19 the Codex endpoint accepted a receive-only H.264 answer and reported receipt of video packets. Two WebRTC implementations failed a synthetic digit-reading check. Treat a successful upload as transport evidence only. Before enabling, require the model to identify two different unseen test cards across camera stop and restart on one call. Verify speech continues with the camera off and that earlier frames are treated as history. See the [WebRTC video guide](https://developers.openai.com/api/docs/guides/voice-webrtc) and [ChatGPT Voice availability](https://help.openai.com/en/articles/20001274-chatgpt-voice).

## SeedRealtime camera and transport

The service offers SeedRealtime with `VOICE_SEED_REALTIME=1` and an activated Volcengine realtime audio/video service. An optional `VOICE_SEED_REALTIME_API_KEY` selects its credential. Otherwise the service uses the existing Doubao speech credential. The personal phone entry offers `seedrealtime` alongside SeedDuplex. Its model is `1.3.0.0` on the realtime audio/video WebSocket. Only the current authenticated call may send JPEGs, up to 1 MiB and two frames per second. Taking one photo or starting/stopping camera sharing is a caller action. Native camera preview requires the updated iOS client.

Audio and images share the upstream session. The provider's cancellation event clears playback. The model makes its own interruption decisions. JPEG pixels reach that model directly. A gallery attachment also becomes a private, editable board reference when the call has that capability. A single photo inserted after an answer waits for the next question. A live camera continues sending frames while sharing is on. Choose SeedDuplex and send the same photograph to compare the existing description path. [Volcengine protocol](https://docs.volcengine.com/docs/doubao-voice/seedrealtime?lang=zh)

Since December 6 the default SeedRealtime profile uses the SeedDuplex adapter with its own endpoint, model, video settings and quiet-turn timeout. Both profiles share tool permissions, background work, progress speech and board context. SeedRealtime receives a [lesson as the tool result](candidates/doubao-lesson-delivery-20261206.md). The older camera trials below used separate adapters. [Matched Candidate calls, 2026-11-30](candidates/seedrealtime-duplex-20261130.md) · [Capability parity and multi-step success rates, 2026-12-01](candidates/seedrealtime-parity-20261201.md)

## What is already shared

- **Running tools.** Every bridge reports a tool call through `onToolCall`; `session.mjs` validates, authorizes and runs it the same way for every model (Gateway tools, local Feishu reads, media CLI, background tasks, device actions).
- **The board.** `board-director.mjs`, `board-cue.mjs`, `board-lesson.mjs`, the photo finder and the asset shelf follow the call's transcript and the call's tool results, whatever model speaks.
- **Model traits** (`lab/realtime-direct-tools/capabilities.mjs`). Shared code asks a trait, never a model's name:

  | trait | ultra | seeduplex | seedrealtime | grok | gpt-live-11 / gpt-live-12 | what it decides |
  |---|---|---|---|---|---|---|
  | `tools` | function | function | function | function | delegation | direct function schemas or one sentence for the router |
  | `explains` | speech | lesson | lesson | lesson | speech | speaking in the model's own words or reading an `explain_on_board` script |
  | `hostToolSpeech` | – | yes | yes | – | – | cached lines and cues around tool work |
  | `typedTurns` | yes | – | – | yes | yes | whether a service nudge can make the model act |
  | `typedInput` | text | speech | speech | text | text | the caller's text directly, or said in a different voice alongside the exact words (`typed-speech.mjs`) |
  | `compactResults` | yes | yes | yes | – | – | service compaction of search results |
  | `nativeDuplex` | – | yes | yes | – | – | native full-duplex turn handling |
  | `providerTurnEvents` | yes | – | – | – | – | turn events reported directly by the bridge |
  | `ownsToolTurns` | yes | – | – | – | – | voice chooses tool calls, arguments and continuation without host recovery |
  | effective pacing | yes | – | yes | – | – | the relay limits generated audio sent ahead of playback |

  `paceOutput` overrides the relay's default of following `providerTurnEvents`. Both routes share the call's playback position and yield handling. The SeedRealtime profile keeps `nativeDuplex` and `directVision`. The `seedrealtime-own-adapter` trial is the older transport.

  Ultra (`VOICE_ULTRA=1`, `OPENROUTER_API_KEY`) runs `deepseek/deepseek-v4.1-flash-1214` via OpenRouter with Fireworks Ultrafast and provider fallback disabled. The live board and standalone script writer retain their own credentials and routes. Ultra combines streaming ASR, a direct text model with the call's function tools, and V's voice from TTS 2.0. It judges interruptions over its own speech and explains in its own words while the board follows. `VOICE_MODEL_TRAITS` can still set `explains` to `lesson` to compare with the lesson tool. Defaults are `VOICE_ULTRA_END_WINDOW_MS=400`, `VOICE_ULTRA_SPECULATE_MS=100` and `VOICE_ULTRA_REASONING=low`. See [Ultra as the voice model](research/ultra-voice-20261212.md) for the design and first timings.

  With `ownsToolTurns`, Ultra receives tool receipts and chooses what to say next. A wait (…)
  ends on caller input. The host does not infer a new task, goodbye, creation reference or video
  script, subscribe a group automatically, or speak timed notices. Permission checks, explicit
  delivery consent, paid job reuse, reference validation, media presentation, interruption and
  idle limits still apply. Camera handover resets pending recovery and uses the active voice’s traits.

  A `directVision` call also keeps its newest camera frame for its tools: `camera` in `create_visual` (the call's own media runner) and `use_camera_frame` on a V task, cleared at hang-up ([live frame](capabilities/live-frame.md)). A new model gets this by declaring the trait.
  A still picture also goes up once as a sharp frame (960 or 1280 px, by the uplink) for the tools; a model that reads it better declares `sharpFrames` and gets it too (SeedRealtime does).
  `proactiveSpeech` (SeedRealtime): the model can speak up on its own about what the camera shows. The caller switches it on the camera («主动说话»); the page asks the service (`/api/proactive`, the App through `/api/page/proactive`), and the bridge opens its session again on the same dialog, since the provider takes the setting only at creation. While it is on, the newest camera frame is sent to the model twice a second between the phone's frames. [Digit eval, 2026-12-03](candidates/proactive-digits-20261203.md)
  `places` (SeedRealtime, Gemini, SeedDuplex, GPT Live 1.1; not Grok): `recommend_places` is offered where there is a screen; restaurants, hotels and cafés are looked up, laid out as a sketched map with cards, and V reads the writer's script ([places](places.md)). Off unless the service runs with `VOICE_PLACES=1`. GPT Live 1.1 hands it over and its router picks the tool.
  `callHandoff` (SeedRealtime, Gemini 4 Live, SeedDuplex, GPT Live 1.1): a `delegate_to_v` task carries the call's own recent words to the backend (both sides, final lines, bounded), the backend is told the caller may already have hung up, and the accepted-task ack gives the voice model the fact that the task continues after hang-up and where its result shows, for it to mention once in its own words; a foreground image/video started on such a call is finished after hang-up and sent to the conversation. GPT Live 1.1 gets the facts in its commentary ack (its delegation goes through the router, the excerpt is added by the service the same way). Grok does not declare it (being retired) ([voice ↔ backend link](voice-backend-link.md)).
  Turn-taking stays the provider's, but what the caller says over V's speech goes through the same yield and floor judge as SeedDuplex (the phone holds V, side talk leaves a lesson playing, words said to V stop it); the service paces SeedRealtime's audio to the phone (`paced-downlink.mjs`).

- **Tool briefs.** What each tool lets V do, in one line, for a model that never sees schemas, is `TOOL_BRIEFS`. GPT Live's "Backend tools" list is built from it.

`capabilities.test.mjs` keeps this true: every model in `DIRECT_MODELS` has traits; every tool a call can be offered is either briefed or listed in `UNBRIEFED` with its reason; and `session.mjs` compares a model's name only for its bridge, voices, connection or own persona.

## Adding something

- **A tool:** its schema in `tools.mjs`, its execution in `session.mjs` (shared), and one line in `TOOL_BRIEFS` — or its name in `UNBRIEFED` if delegation models must not be told. Function-tool models get it from the schema; GPT Live gets it from the brief and the router.
- **A behaviour that depends on how a model takes part:** add or reuse a trait; do not test `s.model`.
- **A model:** its bridge (transport, audio, persona), an entry in `DIRECT_MODELS`, and its traits. Everything above then applies to it.

## What has been unified since

- **Result wording (budget).** Every model is given a tool result whole up to `TOOL_RESULT_MAX_BYTES` (32 KB, `search-result.mjs`); GPT Live used to get 2,400 characters (#268, released 11-24). Doubao and Grok keep their JSON; GPT Live keeps plain text — the format follows the `tools` trait, the amount does not.
- **Tool-choice policy.** `toolChoicePolicy` in `session.mjs` (task routing and hand-off, task control, consent, calendar service) is what a function-tool model reads in its instructions *and* what GPT Live's router reads as notes (`routerNotes`, with `LESSON_ROUTING` when the call has the lesson tool). The router prompt keeps only its own job — one tool, its arguments — and is given each tool's whole description (it used to be cut at 320 characters).
- **The screen.** How pictures on the screen are named and used (`screenPolicy()`) is in a function-tool model's instructions and in the router's notes; the screen's current list (a1, p2…) is in the model's context and is given to the router each time it routes.
- **Creating from a description.** `create_visual` (`media-cli-policy.mjs`) is offered to every function-tool model that has the call's media runner: Doubao (both transports) and Grok. It becomes the same permission-checked `exec` of the media runner; the service follows that job and answers the call with the finished work and its presentation receipt, so no model polls or writes CLI arguments. Editing an existing picture still uses `exec`. A lookup (`memory_search`, `web_search`, `web_fetch`) answered during such a call carries the caller's recent words back with its result (`withOriginalRequest`), and `RESEARCH_CHAIN_POLICY` is in the instructions, so a multi-step request is finished by the model that heard it. Before 12-01 this lived only in the SeedRealtime bridge.
- **Looking up the caller's own world.** The "认人认事" part of `VOICE_HANDOFF_RULE` (people by name, nickname or relation, the caller's company, projects and plans, and advice that needs them) reaches a function-tool model in its instructions and GPT Live's router in its notes; GPT Live's own delegation policy says the same, and `memory_search`'s description says it is quick (p50 2.1 s in production calls) and how to write a query that finds a person (the name as said, plus what it is). A quick lookup is "on hand"; the speed rule only keeps V from handing work to the backend unasked. A name or call word V does not understand is looked up before V asks what it means. Check: `scripts/candidate/lookup-cases.json` (routing-eval, invented people and projects) and `lookup-router-cases.json` (router-eval, `ROUTER_EVAL_CHOOSER=1` adds the quick chooser).
- **Argument types.** A whole number a model sends as text ("120") is accepted for an integer parameter, for every model (`validateTool`).
- **Check.** `scripts/candidate/router-eval.mjs` runs the real routing model over invented cases (`router-cases.json`) for the production version and a candidate side by side; a router change ships only if it chooses at least as well.

## What still forks (next steps)

1. **Explaining.** Doubao reads a lesson script (researched, with pictures, the board prepared per sentence); Ultra and GPT Live explain in their own words and the board follows. Tried and dropped (11-24 to 11-26): giving every model the script as material to tell in its own words. The words then no longer match the script, so the board could only wait for names; diagrams, highlights and arrows were all drawn at once, and the sentence-by-sentence follow-along that makes a lesson feel taught was gone. Content also started 1–4 s later than production. Whatever is shared next must keep each picture and highlight tied to the sentence being said, and must not start later than production.
2. **GPT Live's own front prompt.** Its delegation policy (when to hand a sentence over at all) is still its own text; the choice of tool after that is shared.
