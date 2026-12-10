# One capability, every voice model

A phone call can be spoken by Doubao (`seeduplex` or the `seedrealtime` Candidate), Grok or GPT Live 1.1. They take part in different ways — Doubao and Grok call function tools themselves; GPT Live hands over a sentence and a router picks the tool — but what a call can *do* should be written once and reach every model. This page is the rule for that and the list of what still forks.

## SeedRealtime 1.0 camera candidate

Enable `VOICE_SEED_REALTIME=1` on a Candidate with the Volcengine realtime audio/video service activated. An optional `VOICE_SEED_REALTIME_API_KEY` selects its credential. Otherwise the service uses the existing Doubao speech credential. The personal phone entry offers `seedrealtime` alongside SeedDuplex. Its model is `1.3.0.0` on the realtime audio/video WebSocket. Only the current authenticated call may send JPEGs, up to 1 MiB and two frames per second. Taking one photo or starting/stopping camera sharing is a caller action. Native camera preview requires the updated iOS client.

Audio and images share the upstream session. The provider's cancellation event clears playback. The model makes its own interruption decisions. JPEG pixels reach that model directly. A gallery attachment also becomes a private, editable board reference when the call has that capability. A single photo inserted after an answer waits for the next question. A live camera continues sending frames while sharing is on. Choose SeedDuplex and send the same photograph to compare the existing description path. [Volcengine protocol](https://docs.volcengine.com/docs/doubao-voice/seedrealtime?lang=zh)

The two Doubao adapters share lesson generation, tool permissions, background work, progress speech and board context. Their audio transports and interruption behavior differ. [Matched Candidate calls, 2026-11-30](candidates/seedrealtime-duplex-20261130.md) · [Capability parity and multi-step success rates, 2026-12-01](candidates/seedrealtime-parity-20261201.md)

## What is already shared

- **Running tools.** Every bridge reports a tool call through `onToolCall`; `session.mjs` validates, authorizes and runs it the same way for every model (Gateway tools, local Feishu reads, media CLI, background tasks, device actions).
- **The board.** `board-director.mjs`, `board-cue.mjs`, `board-lesson.mjs`, the photo finder and the asset shelf follow the call's transcript and the call's tool results, whatever model speaks.
- **Model traits** (`lab/realtime-direct-tools/capabilities.mjs`). Shared code asks a trait, never a model's name:

  | trait | seeduplex | seedrealtime | grok | gpt-live-11 | what it decides |
  |---|---|---|---|---|---|
  | `tools` | function | function | function | delegation | schemas offered directly, or one sentence routed by `gpt-live-router.mjs` |
  | `explains` | lesson | lesson | lesson | speech | `explain_on_board` scripts, or the model explains in its own words and the board follows |
  | `hostToolSpeech` | yes | yes | – | – | cached start/progress lines and the "say one line first" prompt |
  | `typedTurns` | – | – | yes | yes | whether a text message from the service (a nudge, not the caller) can make the model act |
  | `typedInput` | speech | speech | text | text | how a message the caller types reaches the model: as a text turn, or said aloud in a voice not V's as the caller's own turn (`typed-speech.mjs`), with the exact words as text beside it |
  | `compactResults` | yes | yes | – | – | search results compacted by the service (GPT Live's bridge words results itself) |
  | `nativeDuplex` | yes | – | – | – | legacy Duplex playback policy when no speaker routing is in front |
  | `directVision` | – | yes | – | – | the only source of "this model sees the camera" (the model list and the SR profile read it, trials included) |
  | `downlink` | – | – | `{startMs:400}` | `{startMs:320,growMs:120,maxMs:680}` | the page's playback buffer (`relay-audio.mjs`); unset = 120 ms, not growing |
  | `greetingHold` | – | – | yes | – | the page holds the greeting until it is whole |
  | `deviceInput` | yes | – | yes | – | a room device's microphone array may feed it (`device-endpoint.mjs`, `tv-array-capture.mjs`) |
  | `speakerRouting` | yes | – | – | – | who is speaking can be told in front of the model (`speaker-native/stream-service.mjs`, the page's `inputPolicy`) |
  | `echo` | `{answer:'drop'}` | `{lines,answer:'drop',untagged}` | – | – | V's own voice heard back (`echo-guard.mjs`); every model's caller transcripts ask the same judge |

  `capabilities.test.mjs` checks the session, the server, the page scripts and the device code: a model's name may be compared only for its transport, voice, credentials, persona or the offer, and the comparison must say so.

  SeedRealtime uses `providerTurnEvents` for native turn-taking and `directVision` for image input.
  A `directVision` call also keeps its newest camera frame for its tools: `camera` in `create_visual` (the call's own media runner) and `use_camera_frame` on a V task, cleared at hang-up ([live frame](capabilities/live-frame.md)). A new model gets this by declaring the trait.
  A still picture also goes up once as a sharp frame (960 or 1280 px, by the uplink) for the tools; a model that reads it better declares `sharpFrames` and gets it too (SeedRealtime does).
  `proactiveSpeech` (SeedRealtime): the model can speak up on its own about what the camera shows. The caller switches it on the camera («主动说话»); the page asks the service (`/api/proactive`, the App through `/api/page/proactive`), and the bridge opens its session again on the same dialog, since the provider takes the setting only at creation. While it is on, the newest camera frame is sent to the model twice a second between the phone's frames. [Digit eval, 2026-12-03](candidates/proactive-digits-20261203.md)
  `places` (SeedRealtime, Gemini, SeedDuplex, GPT Live 1.1; not Grok): `recommend_places` is offered where there is a screen; restaurants, hotels and cafés are looked up, laid out as a sketched map with cards, and V reads the writer's script ([places](places.md)). Off unless the service runs with `VOICE_PLACES=1`. GPT Live 1.1 hands it over and its router picks the tool.
  `callHandoff` (SeedRealtime, Gemini 4 Live, SeedDuplex, GPT Live 1.1): a `delegate_to_v` task carries the call's own recent words to the backend (both sides, final lines, bounded), the backend is told the caller may already have hung up, and the accepted-task ack gives the voice model the fact that the task continues after hang-up and where its result shows, for it to mention once in its own words; a foreground image/video started on such a call is finished after hang-up and sent to the conversation. GPT Live 1.1 gets the facts in its commentary ack (its delegation goes through the router, the excerpt is added by the service the same way). Grok does not declare it (being retired) ([voice ↔ backend link](voice-backend-link.md)).
  Turn-taking stays the provider's, but what the caller says over V's speech goes through the same yield and floor judge as SeedDuplex (the phone holds V, side talk leaves a lesson playing, words said to V stop it); the service paces SeedRealtime's audio to the phone (`paced-downlink.mjs`).

- **V's own voice heard back** (`echo-guard.mjs`, trait `echo`). A loud phone speaker leaks V into the microphone; telling that echo from the caller is one judge for every model: a scrap of the line V is playing (`playbackEchoLike`), and, where the model needs it, V's whole line after V stopped (`playbackEchoAfterLike`). The session makes the judge (`request.echo`), adapters only ask it. What a model does with echo is the trait, never its name:

  | `echo` | seeduplex | seedrealtime | gemini-4-live | gpt-live-11 / grok |
  |---|---|---|---|---|
  | scraps of the playing line kept out of the caller's captions and turns | yes | yes | yes | yes (since model-unify, 12-11) |
  | `lines`: a turn opened over V compared with V's last lines after V stopped | – | yes | – | – |
  | `answer: 'drop'`: the model's answer to an echo not played | yes | yes | – | – |
  | `untagged`: that answer's audio and tool calls may carry no reply id | – | yes | – | – |

  `turnEnd: 'forced'` needs `lines` (the service ends echo-only turns, which the model would then answer); `echo-guard.test.mjs` keeps that true. Audio-level echo (the browser's echo cancellation, AEC3 on iPhone Safari and the App's uplink gate for `selfInterrupts`) is unchanged. [Echo and per-model forks, 2026-12-10](research/echo-unify-20261210/README.md)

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

1. **Explaining.** Doubao reads a lesson script (researched, with pictures, the board prepared per sentence); GPT Live explains in its own words and the board follows. Tried and dropped (11-24 to 11-26): giving every model the script as material to tell in its own words. The words then no longer match the script, so the board could only wait for names; diagrams, highlights and arrows were all drawn at once, and the sentence-by-sentence follow-along that makes a lesson feel taught was gone. Content also started 1–4 s later than production. Whatever is shared next must keep each picture and highlight tied to the sentence being said, and must not start later than production.
2. **GPT Live's own front prompt.** Its delegation policy (when to hand a sentence over at all) is still its own text; the choice of tool after that is shared.
