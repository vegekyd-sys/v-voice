# SeedRealtime 走 SeedDuplex 的接入层（2026-12-06）

方向（Tianyi 12/06）：SeedRealtime 等于 SeedDuplex 的接入层加视频帧。SeedRealtime 1.3.0.0 是全双工对话再加画面输入，和 SeedDuplex 同一族协议。11/30 接入时另写了 `seedrealtime-provider.mjs`，后来用补丁把 SeedDuplex 接入层（`lab/seeduplex-realtime-provider.mjs`）早已解决的打断、回声、讲稿问题又做了一遍。这次让 SeedRealtime 直接走 SeedDuplex 的接入层，两者的差别只放进 `MODEL_TRAITS`：画面相关的 trait 和模型 id。

## 结论

- 协议：两个模型是同一套事件，SeedRealtime 可以直接用 SeedDuplex 的接入层，只是多带画面帧。接入层不需要 SeedRealtime 专用的话轮处理。
- 讲解被取消：有人说话或有回声时，两个模型都会停止生成，这是模型的行为。差别在接入层：SeedDuplex 不带节奏地发送，停之前生成的部分都在手机上照播；main 的 SeedRealtime 带节奏发送，手机上只剩约 1.5 s。
- 回归（合成通话，core 6 个场景 × 回声 0/0.05）：走 SeedDuplex 接入层的 SeedRealtime 和 SeedDuplex 基本持平。误打断更少（4 次；现在的 SeedRealtime 8 次，SeedDuplex 13–16 次，其中回声 10 次）。floor judge 的进入率和 SeedDuplex 一样，现在的 SeedRealtime 很少进入。
- 回声 0.05 下，SeedDuplex 的讲解也只有几秒（每段 4–13 s 音频），走 SeedDuplex 接入层的 SeedRealtime 是 1–7 s。现在的 SeedRealtime 有续讲逻辑，是 10–28 s。要在有回声时讲完整段，得另外解决生成被回声停住的问题，这一点和 SeedDuplex 一样。
- SeedRealtime 模型自己的差别：讲解前的确认会说两遍（"好，我讲讲。好，我讲讲。"，回归里 7 次；现在的 SeedRealtime 6 次，SeedDuplex 0 次），接入层两条路都一样，所以是模型行为。
- 主动说话：第一版漏了 12/03 为主动说话调过的部分，Tianyi 真机上反应慢，两次回答间隔 12–15 s。补上后（d1010ef2），数字卡片读对 12/12，1.3–4.1 s；同一时段现在的 SeedRealtime 是 8/12，1.7–4.2 s。
- 可删：试验在真机上通过后，`lab/realtime-direct-tools/seedrealtime-provider.mjs` 整个文件，以及 SeedRealtime 的 `providerTurnEvents`、`selfInterrupts`、`redial` 三个 trait（见 PR 描述第 1 节）。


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
- 主动说话按 12/03 调过的做法补齐（d1010ef2），见第 3 节。
- 候选上用 `VOICE_TRAIT_TRIALS=seedrealtime-on-seeduplex` 打开，生产不设。`seedrealtime-provider.mjs` 暂时保留，用来做 A/B；试验通过后删掉。

## 3. 主动说话：补上 12/03 调过的部分（d1010ef2）

Tianyi 12:47 在真机上测（候选 sr-on-duplex-20261206，97855a3c），讲解可以，但相机加主动说话跟不上：比手指猜数字，V 两次回答间隔 12–15 s。原因是复用时漏了 `seedrealtime-provider.mjs` 里为主动说话调过的部分。现在补进 SeedDuplex 接入层，只在 profile 带画面时生效：
- 主动说话打开时，在手机两帧之间把最新一帧再发一次，保持 2 帧/秒，最多补 6.5 s。12/03 实测：2 帧/秒 12/12，1 帧/秒 3/4。
- 选中的照片在画面流里保留 10 s，直到问题送达模型。
- 主动说话打开时，模型会在静音时自己开一轮"来电者"话轮。判断方法：上一轮之后来电者麦克风有声帧（20 ms 帧电平）少于 5 个，就是模型自己开的。这样的话轮不出草稿字幕，记为 `own`，不算来电者的话和请求；有工具没回结果时，不播它的回答。按电平判断，不看文字。
- 12/03 的其他结论都在：打开时新建对话并带上前面的话；关闭时回到同一个对话；规则要在打开后说出来（页面提示不变）；帧率不超过 2 帧/秒。

整链路数字卡片（`scripts/candidate/proactive-digits-eval.cjs`，无头 Chrome，合成规则录音和画出来的数字卡，各 3 通）：

| 路径 | 读对 | 卡片出现到 V 开口 |
| --- | --- | --- |
| 走 SeedDuplex 接入层（d1010ef2） | 12/12 | 1.3–4.1 s，中位约 2.4 s |
| 现在的 SeedRealtime（97855a3c，未开试验） | 8/12（一通 0/4） | 1.7–4.2 s |
| 参考：12/03 现在的 SeedRealtime | 12/12 | 约 3.8 s |

这 3 通里，模型没有开自己的空话轮：每通只有 1 个来电者话轮，就是说规则那句。

回归的相机和看图场景（d1010ef2）：camera-proactive 和 images 各 2 通（回声 0/0.05）。误打断 1 次，被吞 0 次，作品展示 5 次，作品失败后说做好 0 次，首字 p50 1.0–1.3 s。

## 4. 回归：三组对比

回归线的 core 场景（讲解插话、连讲、旁人说话、任务追问、看图、相机主动说话），回声 0 和 0.05，每组 12 通合成通话，打分用回归线 6f4dd371。代码都是 97855a3c。SeedDuplex 在两个候选上各跑了一批，两批代码相同、结果相近，都列出来，方便看波动。

| 指标（12 通合计） | SR 走 SeedDuplex 接入层（B） | 现在的 SR（A） | SeedDuplex（A） | SeedDuplex（B） |
| --- | --- | --- | --- | --- |
| 讲解播完 / 开始 | 6 / 8 | 6 / 9 | 8 / 10 | 7 / 8 |
| 讲解被打断 | 2 | 3 | 2 | 1 |
| 所有误打断 | 4 | 8 | 16（回声 10） | 13（回声 10） |
| 讲解前确认说两遍 | 7 | 6 | 0 | 0 |
| 来电者问题被吞（其中听到了） | 4（1） | 4（1） | 3（1） | 0 |
| 旁人说话被接话 / 旁人句数 | 2 / 5 | 5 / 6 | 1 / 4 | 3 / 5 |
| "刚才那句我没接上" | 0 | 2 | 0 | 0 |
| 后台未完成就报结果 | 1 | 2 | 1 | 0 |
| 作品展示 | 4 | 3 | 5 | 8 |
| 首字延迟 p50 / p90 ms | 1280 / 2246 | 1227 / 1786 | 1668 / 3167 | 1876 / 3591 |
| 没说出的台词（超时） | 7 | 0 | 9 | 2 |

"播完"是指发到手机的部分都播完了。回声下讲稿本身就短，所以另列每段讲解实际发到手机的音频长度：

| 每段讲解的音频 | SR 走 SeedDuplex 接入层 | 现在的 SR | SeedDuplex（A） | SeedDuplex（B） |
| --- | --- | --- | --- | --- |
| 回声 0 | 29–35 s | 5–26 s | 8–38 s | 12–40 s |
| 回声 0.05 | 0.8–7.2 s | 11–28 s | 4–10 s | 4–13 s |

floor judge：讲解还在手机上播时有人说话，统计进入 floor 的次数、判断结果，以及 dropped 之后讲解有没有播完。

| | SR 走 SeedDuplex 接入层 | 现在的 SR | SeedDuplex（A） | SeedDuplex（B） |
| --- | --- | --- | --- | --- |
| 讲解期间的台词（不是对 V 说 / 对 V 说） | 15（7 / 8） | 14（10 / 4） | 15（7 / 8） | 16（10 / 6） |
| 进入 floor | 8 | 3 | 7 | 7 |
| dropped / cut / fallback | 4 / 4 / 0 | 2 / 1 / 0 | 4 / 3 / 0 | 5 / 2 / 0 |
| dropped 后讲解播完 / 没播完 | 2 / 1 | 0 / 1 | 3 / 1 | 4 / 0 |
| 模型自己取消讲解（`provider-canceled`） | 0 | 3 | 0 | 0 |

试验下 `providerTurnEvents` 是关的，floor judge 判为 fallback 时不会停讲解，和 SeedDuplex 一样；这几批里也没有出现 fallback。现在的 SeedRealtime 因为节奏发送，手机上剩的不到 2 s，`stillPlaying` 不成立，所以 floor 很少进入。讲解有 3 次是模型自己取消的，接入层收到取消就停了讲解。

合成通话不代表真机：手机回声消除、真人语速、真实相机都要真机验收。

