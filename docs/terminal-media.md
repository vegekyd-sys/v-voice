# Terminal media contract

One call has one set of rules, and they live in the service. A terminal (the web page, the iOS App, later a
speaker) only moves audio and pictures and reports what it plays. Both terminals speak the same messages, so a
change to how calls behave is made once, on the service, and reaches every terminal without a new build.

This page covers the audio part, version 1. Fictional values only.

## Who decides

The service decides per call which media a terminal uses, and says so in the reservation. A terminal declares
what it can do; it never turns a feature on by itself.

- The web page sends `input.codec` / `output.codec` after `ready` (as today).
- The App (native runtime) sends `nativeMediaVersion: 1` with the dial. A service that knows it answers with
  `nativeMedia` in the reservation; an older service sends nothing and the App keeps PCM.

```json
{"nativeMedia": {"version": 1, "input": "opus24-v1", "output": "opus24-v1", "markMS": 1000, "statsMS": 2000, "shed": true}}
```

- `input` / `output`: `opus24-v1` or `pcm16`. Which models get Opus is the service's choice: every relay model by
  default (Tianyi agreed 12/03 that all models may use Opus); `VOICE_APP_MEDIA_MODELS=seedrealtime,grok` narrows it,
  and a model left out goes back to PCM with no App build.
- `markMS` / `statsMS`: how often the terminal sends `uplink.mark` and `playback.stats`. These only measure; they
  change nothing the caller hears, so every App call sends them.
- `shed`: whether the service may tell this terminal to stop sending microphone audio while the uplink is behind
  (`uplink.lag`). Same model list as `input`.

## Messages

| Direction | Message | Meaning |
|---|---|---|
| terminal → service | `{"type":"input.opus","audio":"<base64 packet>"}` | One Opus packet, 20 ms of 24 kHz mono (40/60 ms accepted). Replaces a binary PCM frame. |
| service → terminal | audio with `{"codec":"opus24-v1","packets":[…],"samples":N}` | One self-contained chunk. Decode every packet with a fresh decoder state; the first 636 samples (one 20 ms primer frame + 156 samples of encoder lookahead) are not speech; the next `N` samples are. On the App this arrives as the `audio.append` effect with the same three fields instead of `audio`. |
| terminal → service | `{"type":"uplink.mark","at":<terminal monotonic ms>}` | Sent every `markMS`, queued behind the microphone audio. The service works out how late the audio arrives (`uplink-lag.mjs`). |
| service → terminal | `{"type":"uplink.lag","behind":true,"lagMs":2300}` | The audio is more than 2 s late: send none until `behind:false`. On the App this is the `uplink.lag` effect, sent only when `shed` is true. |
| terminal → service | `{"type":"playback.state","speaking":true}` | Unchanged: the terminal is (not) playing V's voice. |
| terminal → service | `{"type":"playback.stats", …}` | Every `statsMS`. Same keys on both terminals: `contextTimeMs` (playback clock), `inputFrames`, `inputBytes`, `inputOpusPackets`, `outputBytes`, `queuedOutputBytes`, `underflows`, `lagShedFrames`, `uplinkLagMs`. |

## Decoding note for Apple's Opus decoder

AudioToolbox's Opus decoder (`kAudioFormatOpus`, 480 frames per packet) leaves out the first 60 samples that
libopus returns, so on the App a chunk's speech starts at sample 576, not 636. `OpusChunkDecoderTests` checks this
against a chunk made by the service's own encoder.

## Compatibility

- An App without `nativeMediaVersion` gets exactly what it got before: PCM both ways, no `uplink.lag`.
- An App rejects a native-runtime operation it does not know (by design), so the service sends a new operation
  such as `uplink.lag` only to an App that declared the version that has it.
- If Opus fails on the App (no encoder), it keeps sending binary PCM; the service accepts both in the same call.
