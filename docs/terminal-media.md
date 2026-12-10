# Terminal media contract

One call has one set of rules, and they live in the service. A terminal (the web page, the iOS App, later a
speaker) only moves audio and pictures and reports what it plays. Both terminals speak the same messages, so a
change to how calls behave is made once, on the service, and reaches every terminal without a new build.

This page covers the audio part, version 1. Fictional values only.

## Who decides

The service decides per call which media a terminal uses, and says so in the reservation. A terminal declares
what it can do; it never turns a feature on by itself.

- The web page sends `input.codec` / `output.codec` after `ready`. Every page asks for both once its libopus loads (output was TV-only until 12-08: a slow link carried a third of the 384 kbit/s PCM and V broke up every second, call eb6f1e4b); a page whose libopus fails keeps PCM.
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

## Encoding note (service side)

The decoders' contract above stays as it is; what fills those 636 samples is the service's choice
(`opus-downlink.mjs`). libopus at 24 kHz and 24 kbit/s VOIP delays its output by 154 samples, so the encoder
is primed with 482 samples and the chunk's first sample lands exactly at the cut. The primer is what really
came before the chunk: the end of the previous chunk of the same reply, or silence for a new one. GPT Live
hands V's voice on in 20 ms pieces, one chunk each; primed with a copy of each piece's own onset and two
samples early, every seam was a step, heard as a hiss (12/09: PESQ-WB 1.9 → 3.8 on a replayed GPT Live call).

## Compatibility

- An App without `nativeMediaVersion` gets exactly what it got before: PCM both ways, no `uplink.lag`.
- An App rejects a native-runtime operation it does not know (by design), so the service sends a new operation
  such as `uplink.lag` only to an App that declared the version that has it.
- If Opus fails on the App (no encoder), it keeps sending binary PCM; the service accepts both in the same call.

## Same behaviour as the web page (`nativeFeatures`)

The App's call screen is the web page itself; what differed was what the App does with the service's events.
The service closes those gaps here, once, and an App takes each piece only when it says it knows it. Fictional
values only.

- The service's status lists what it offers: `"nativeFeatures":["caption","resume"]`. An App dials with the ones
  it also knows: `nativeFeatures=caption,resume`. An older service has no such list, and the App sends nothing
  (an older service refuses a dial with a parameter it does not know). The web page never sends it.
- `caption`: the caller's words while they are still speaking reach the App as the
  `{"op":"conversation.caption","text":"帮我查"}` effect (500 characters at most; `""` clears it), from the same
  `input.caption` events the web page shows. Calls with several speakers keep their own captions and get none.
- `resume`: after a lost connection the App dials again by itself with
  `resumed={"previousCall":"<voice session id>","heldMs":900,"online":true,"clean":false}`, as the web page does,
  so V goes on from the words it was cut off at. The web page's own `resumed` was refused by the one-socket dial
  until this change; both dials now accept it (at most 1000 characters).

Two web behaviours need no declaration, because every App already understands the form they take:

- While the caller speaks over V, the web page softens V to a quarter (about −12 dB) instead of pausing. The
  runtime policy says so with `"playback":{…,"speechYield":"duck"}`; an older App ignores the field and keeps
  pausing.
- When the main reply could not be copied to the conversation's chat, the web page says so; the App gets the
  same words as a `surface.notice` (`kind:"warn"`, 8 s).
