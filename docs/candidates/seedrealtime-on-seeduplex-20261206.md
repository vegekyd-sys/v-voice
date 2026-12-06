# SeedRealtime 走 SeedDuplex 的接入层（2026-12-06）

方向（Tianyi 12/06）：SeedRealtime 等于 SeedDuplex 的接入层加视频帧。SeedRealtime 1.3.0.0 是全双工对话再加画面输入，和 SeedDuplex 同一族协议。11/30 接入时另写了 `seedrealtime-provider.mjs`，后来用补丁把 SeedDuplex 接入层（`lab/seeduplex-realtime-provider.mjs`）早已解决的打断、回声、讲稿问题又做了一遍。这次让 SeedRealtime 直接走 SeedDuplex 的接入层，两者的差别只放进 `MODEL_TRAITS`：画面相关的 trait 和模型 id。

<!-- CONCLUSION -->

## 1. 协议探针：同一套事件，两个地址

`scripts/candidate/seed-protocol-probe.mjs`：用 SeedDuplex 接入层的发法（`session.create`、20 ms 一帧的 16 kHz 音频、`speech_text_buffer.commit`、`response.cancel`、`input_audio_mute/unmute.commit`、工具结果 `conversation.item.create`、`input_audio_buffer.commit`、`session.close`），分别连 SeedDuplex（1.2.6.1，`/api/v3/duplex/realtime/dialogue`）和 SeedRealtime（1.3.0.0，`/api/v3/realtime`），对比收到的事件。V 上直连火山，不经过 Gateway，每次约 60 s，共 8 次。音频是编造的合成语音，画面是一张编造的数字卡片。

| 项目 | SeedDuplex 1.2.6.1 | SeedRealtime 1.3.0.0 | 接入层要做的 |
| --- | --- | --- | --- |
| 地址、鉴权 | `X-Api-Key` + `X-Api-Resource-Id: volc.speech.dialog` | `X-Api-Key`；带上同样的 Resource-Id 也接受 | 地址、要不要 Resource-Id 进 profile |
| `session.create` / `session.created` | 同 | 同；多接受 `extension.video`（`frame_format`、`frame_rate`）和 `extension.extra.enable_proactive_speak` | profile 带画面时加 `extension` |
| 音色 | `*_uranus_bigtts` | `*_jupiter_bigtts`（通话页现有的 SeedRealtime 音色） | profile 带 speaker |
| 输出音频 | 要 `pcm`，实际发 float32 | 要 `pcm` 时同样发 float32；要 `pcm_s16le` 才发 16 位 | 不用改：沿用 SeedDuplex 的解码 |
| 主持台词（`speech_text_buffer.commit`） | `output_audio.started/done`、`response.done` | 同，另外先发一个 `response.created`（question_id 与音频的不同） | 不用改：接入层本来就处理 `response.created` |
| 工具调用 | `function_call_arguments.done` → 交结果 → 续说 | 同 | 不用改 |
| 我们发 `response.cancel` | `response.canceled`（无 id）+ `response.done` | `response.canceled`（只带 question_id）+ `response.done` | 不用改 |
| 有人在 V 说话时开口 | 正在生成的那段停下，只发 `response.done` | 正在生成的那段停下，发 `response.canceled` + `response.done` | 不用改：接入层在全双工下忽略不是自己要的、无 response_id 的 canceled，手机上已有的音频照播 |
| `input_audio_mute/unmute.commit` | 接受 | 接受 | 不用改 |
| `input_image_buffer.append` | 不报错（看不到效果） | 接受 | profile 带画面时才发 |
| 静音时 `input_audio_buffer.commit` | 只回 `committed` | 回 `committed`，并开一轮空转写和一个回答 | 接入层不在静音时 commit，不涉及 |
| `session.close` | `55000000 the stream is done` + `session.closed` | 同 | 不用改 |

讲解被截断，两个模型一样：
- 一段约 53 s 的讲稿，没人说话时，两个模型都在约 5 s 内全部生成完（SeedDuplex 57.7 s 音频，SeedRealtime 56.4 s）。
- 讲稿开始 1 s 后有人说话：两个模型都在约 0.7 s 后停止生成，只生成出约 15 s。
- 所以生成会不会停，两个模型一样：有人说话（包括回声）就停。差别在接入层：
  - SeedDuplex 接入层不带节奏地发送，生成停之前已生成的部分都在手机上照播。没人说话时整段讲稿几秒内就全部到了手机。
  - main 上的 SeedRealtime 按约 1.5 s 的提前量带节奏发送，生成一停，手机上只剩约 1.5 s。
- 回声在讲稿一开始播放时就出现，所以有回声时两条路都讲不完整段：SeedDuplex 接入层能播到停之前已生成的约 15 s，main 的 SeedRealtime 只剩约 1.5 s。要讲完整段，得让生成不被回声或插话停住，换接入层解决不了。

## 2. 改动

- `lab/seeduplex-realtime-provider.mjs`：`SEED_REALTIME_PROFILE`（地址、模型、不带 Resource-Id、画面 2 fps）。`buildSeeduplexSession` 和桥接受 profile：
  - 画面帧（`sendImage` / `repeatImage` / `holdFrame`）：实时画面最多每秒两帧，socket 积压时不发；V 正在回答时选的照片，留给下一句话。
  - 主动说话开关（`setProactive`）：打开时开一个新对话，带上前面说过的话；关闭时回到同一个对话。
  - 这些只在 profile 带画面时生效。SeedDuplex 自己不传 profile，行为不变。
- `lab/realtime-direct-tools/capabilities.mjs`：新 trait `transport:'seeduplex'`，以及试验 `seedrealtime-on-seeduplex`。试验打开时，SeedRealtime 的 traits 就是 SeedDuplex 的，再加上画面相关的（`directVision`、`sharpFrames`、`proactiveSpeech`、`visualSubjects`、`mediaPromise`）和它自己的模型行为（`shortToolCalls`）。SeedRealtime 专用的话轮处理全部不用：`providerTurnEvents`、`selfInterrupts`、`redial`。
- `lab/realtime-direct-tools/session.mjs`：`transport:'seeduplex'` 的模型由 SeedDuplex 接入层带 profile 接上，用 SeedRealtime 的 key。服务端的画面部分（live-frame、sharpFrames、相机给工具）原样复用。
- 候选上用 `VOICE_TRAIT_TRIALS=seedrealtime-on-seeduplex` 打开，生产不设。`seedrealtime-provider.mjs` 暂时保留，用来做 A/B；试验通过后删掉。

<!-- RESULTS -->
