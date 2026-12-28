# 长插话与音频停顿诊断候选

共享 Voice 服务的私有诊断已由主线集成；本 PR 补入下述 iOS 暂停状态机候选。原生改动仍等待独立真机验收与二进制发布，未替换 build 32 稳定基线。诊断和本候选均不修改 Gateway、工具权限、共享配置或媒体协议。

## 可复现的旧尾音错误续播

当播放器保留旧回复尾音、服务端已经确认用户开始发言，而用户连续说话超过 `nativeHoldMS`（默认 15 秒）时，原状态机会在固定超时到达后恢复旧回复，即使本地仍持续收到经服务确认的发言。

`confirmedLongUtteranceCannotResumeAnOldAudioTailAtFifteenSeconds` 以合成帧复现此行为，覆盖上游音频已生成完和仍在生成两种情况。候选将该超时改为对已确认发言的静默看门狗：持续的本地发言证据延长既有暂停；新响应、明确忽略、重置、无缓存的释放行为保持原样。未确认的声音仍不能仅凭能量取得暂停。若没有服务端结束/忽略事件，本地安静超过看门狗期限仍恢复，避免永久挂起。

这修复的是长插话期间旧尾音错误恢复，不是减少真实插话的暂停时间，也不能单凭此修复证明网络、ASR 或模型时延改善。实机 AEC、短/轻声、电视旁聊、连续播放及完整打断改答仍须按 `ios/stable-baseline-build32.md` 单独验收。

## 诊断数据的含义与限制

- `audio.delivery`：只观察已交给 Voice relay 的 PCM 长度和单调时钟；每段记首包/汇总，超过 500 ms 的包间隔最多记 8 条，其余仍计入汇总。包含音频时长、包数、最大间隔、结束原因；不保存 PCM、base64、正文或 provider 原始帧。
- 汇总的 `audioMs` 按现有输出 PCM16/24 kHz/单声道计算。`elapsedMs` 是交付窗口，不能当作真实播音时长；包间隔也可能被客户端既有缓存遮盖。
- `client.playback-state` 保留现有客户端上报的 speaking 布尔量。该值包含有排队缓存的情况，不能当作物理渲染游标或直接解释为“用户听到了”。
- `call.media` 记录既有终端类别、双工/播放策略与输入采样率；不记录身份、入口或设备凭据。
- 字幕补上 provider 已提供的 response/turn ID，便于与工具和音频对齐；不会为匿名 PCM 推测响应归属。

指标只能区分 Voice 交付侧的节奏；模型生成与模型到 Voice 的网络仍需要上游证据。手机收包、播放器暂停/续播、真实渲染游标继续以已留存的本地诊断或另经授权的实机验收为准。跨机器墙钟差只作近似，不将服务端首音当成用户说完到真实首音。

## 验证

```sh
swift test --package-path ios/VVoiceCore
node --test lab/realtime-direct-tools/audio-delivery-metrics.test.mjs lab/realtime-direct-tools/transcript-log.test.mjs lab/realtime-direct-tools/session.test.mjs
```

真实生产日志、正文和设备生命周期记录仅放在任务私有证据目录，不进入仓库。不得为了验证本候选自动拨打付费电话或采集原始音频。

## Ultra 合成供音：如何区分句内缺包和句间等待

先把同一段的三个观测点对齐，再判断停顿发生在哪里：

1. `ultra-tts-seed3` 的 `transport`（ws/http）和 `codec`（opus/pcm）标明当前分句真正解出第一帧的路径。`ultra-tts-fallback` 只是一次转路决定，不等于备用路径已经有声。标有 `prefetched` 的 `firstPcmMs` 是排到该句后交出缓存的耗时，不代表上游生成速度。
2. Seed 3 的 `ultra-tts-flow` 在音频事件、可播 PCM、解码、HTTP 收包/拆行或末包到结束间隔达到 500 ms 时，每个分句最多报一次。只记格式、计数、时长和结束状态。并行准备的分句也会有统计，不能把所有统计累加成用户听到的音频。
   - `payloadBytes` 不含 base64、JSON 和传输开销。`maxPacketGapMs` 是完整音频事件之间的最大间隔，不是 TCP 包。对照 `maxPcmGapMs` 和 `maxDecodeMs`，能区分等待上游、Ogg 分页不完整和本地解码耗时。
   - `maxDeficitMs` 按 24 kHz 单声道 PCM16 从首帧开始抵扣已到音频，取最大一次供音缺口；不含前一句、客户端预缓冲、主动暂停或自然静音。`finalWaitMs` 是末包到收尾的时间；只有 `completed` 为真才收到并通过完整性校验，取消和失败不能算正常结束。
   - HTTP 的 `bodyChunks` 是读到的响应体块数；`maxBodyGapMs` 是相邻块最大间隔；`maxJsonlSpanMs` 是一行从首块到末块的最大跨度。若整行耗时长而块间隔短，说明数据陆续到达；块间隔也很长则存在可见停发。这些最大值未必来自同一行。观测点在 fetch 之后、拆行之前，不能单独区分供应商、网络、代理缓冲或本地事件循环。
   - `maxProbeMs` 只取停发期间现有 WS 保活探针匹配到的往返时间。不发额外探针；缺值不代表网络正常，及时回包也不能排除大包丢失。
3. 对照 `audio.delivery` 和播放游标：有供音缺口不等于实际断流，判定用户听感还需要播放器证据。只有供音稳定而播放游标停滞时，才优先检查下行、暂停或设备。

开启 Opus 时，WS 失败后的同音色 HTTP 恢复也按 Opus 传输；服务端仍交出相同规格的 PCM。共享备线只有在前一句已有实际输出、连接评分通过且下一分句同语言同语气时才能提前合成一段。前句完成前不交付结果或字幕，取消时一并丢弃；不重读已播前缀。首句自身的停发、各通道同时停发或下一句尚未写出时，此优化不能补出缺失的声音。

回归：`node --test lab/realtime-direct-tools/{seed3-speech,ultra-voice-provider,transcript-log}.test.mjs`。另在隔离浏览器对照同源音频，分别模拟带宽受限和与字节数无关的停发；同时检查开口、总采样数、打断后旧尾音。离线注入不等于在线供应商或真机验收。
