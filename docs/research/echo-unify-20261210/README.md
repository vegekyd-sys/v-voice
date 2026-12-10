# 回声去重与「按模型各写一份」盘点（2026-12-10）

分支 `claude/echo-unify`，基于 main `590dd30d`（含 #385）。只读盘点 + 回声文本层收拢；其他项只列清单，未改动。
文中例句均为编造。行号以本分支为准。缩写：**S** = `lab/realtime-direct-tools/session.mjs`，**SD** = `lab/seeduplex-realtime-provider.mjs`（SeedDuplex 与 SeedRealtime 共用的适配器），**GL / GM / GK / SR** = `lab/realtime-direct-tools/` 下 `gpt-live-provider.mjs` / `gemini-live-provider.mjs` / `grok-provider.mjs` / `seedrealtime-provider.mjs`（SR 是旧版 SeedRealtime 适配器，只在 trial `seedrealtime-own-adapter` 下使用）。

## 一句话结论

- **判断「这是不是 V 自己的声音」本来就只有一份文本算法**（`playback-echo.mjs`）。但「什么时候问它、问哪一种、听出回声后怎么处理」散在 SD、GM、SR 和 S 里。其中 SeedRealtime 的特殊处理借用了 `forcedTurnEnd`（「这个模型要我们替它结束轮次」）这个标志。GPT Live 和 Grok 的适配器根本不问。
- 本 PR 把服务端文本层的回声收成一个模块：`echo-guard.mjs`。session 为每通电话建一个判定器（`request.echo`），适配器只负责问。模型之间的差别只体现在一个 trait 上：`echo: {lines, answer, untagged}`。代码里不再按模型名分支，也不再借用 `forcedTurnEnd`。现有行为逐条保持不变（见第 3 节对照表）。
- 声学层（浏览器 AEC、iPhone Safari 上的 AEC3、App 上行门控）本来就是靠 trait 或服务端字段控制的，这次没动。但网页和 iOS 各写了一份，而且阈值不一致，列在第 4 节。

## 1. 回声相关逻辑盘点（服务端 + 客户端）

| # | 位置 | 端 | 做什么 | 属于哪个模型 / 怎么分支 | 重复或不一致 |
|---|---|---|---|---|---|
| E1 | `playback-echo.mjs` `playbackEchoLike` | 服务端 | V 正在播的这句里出现的短碎片（不超过 4 个字/词，至少一半在 V 这句里）判为回声 | 不分模型 | SR 另有一组参数 `SEED_ECHO`（40 字 / 0.8），见 E6 |
| E2 | `playback-echo.mjs` `playbackEchoAfterLike` | 服务端 | V 停下以后，听到的话如果是 V 最近几句的整句或跨从句片段，判为回声 | 本来只有 SeedRealtime 会问（SD 里写成 `forcedTurnEnd && overV`） | 借用了轮次结束的标志 → 本 PR 改为 `echo.lines` |
| E3 | S `isPlaybackEcho`（旧，本 PR 已替换） | 服务端 | 只在电话端、守卫开着时判：播放中问 E1，`after` 时问 E2 | 不分模型 | 用不用 `after` 由适配器自己决定 |
| E4 | SD 回声处理：`transcription.completed` 时判定、丢掉 4 s 内的回答、不取消注入稿、不按插话取消 | 服务端 | 听出回声后：转写标为 `playbackEcho`，V 的回复继续播，模型对回声的回答不播 | SeedDuplex 和 SeedRealtime 共用；SeedRealtime 另有 `forcedTurnEnd` 分支：整句比对、无 id 工具调用丢弃、无 id 音频归到被丢的回答 | SR 的三处特例都挂在 `forcedTurnEnd` 上，本该是另一个概念 |
| E5 | GM `finishInput` | 服务端 | 播放中的碎片判为回声，不记进模型历史，转写标 `playbackEcho` | Gemini | 不丢回声的回答（Gemini 是 `selfInterrupts`，会自己停下） |
| E6 | SR `echo()` + `ignoredQuestions` | 服务端 | 自己记 V 说过的话（`said` 列表），V 停播后 1.5 s 内也算；按 question_id 丢回答 | 旧版 SeedRealtime 适配器（只在 trial 下用） | 第三份：记忆窗口、阈值、丢回答的方式都不同 |
| E7 | GL / GK | 服务端 | 不做文本回声判断，也不发 `onInputCaption`；GL 的 `handleBargeIn` 注释里承认回声也会触发 | GPT Live 1.1、Grok | 回声完全靠手机 AEC 和模型自身 |
| E8 | `speaker-native/stream-service.mjs` `echoOf` | 服务端（说话人路由 / 音箱） | 用二元组重合率（≥0.7，至少 4 个字）判 V 最近的回复，远场时 20 s 内都算 | 只有走 speaker 策略的 seeduplex | 第四份文本判定，算法完全不同 |
| E9 | S 上行门 `PLAYBACK_GATE_*` + `greetingQuiet` | 服务端，只对 App | V 播放时 RMS 低于阈值的上行帧换成静音；问候期间静音，最长 8 s | trait `selfInterrupts`（目前只有 Gemini） | 网页对同一问题用的是 E10 |
| E10 | `gpt-live-h5/phone-echo.mjs` + worker | 网页 | iPhone/iPad Safari 上，浏览器 AEC 之后再接一级 WASM AEC3，参考信号用真实播出的 PCM | trait `selfInterrupts` | 安卓和桌面网页上，这类模型两层都没有；注释写成了 SeedRealtime（本 PR 已改） |
| E11 | `microphone-capture.mjs` | 网页 | getUserMedia 要求 `echoCancellation` 为 exact true；浏览器报告 AEC 被关就拒绝开麦 | 不分模型 | — |
| E12 | `ios/VVoice/App/VoiceAudio.swift` | iOS | `.voiceChat`、`setVoiceProcessingEnabled(true)`、默认外放 | 不分模型 | — |
| E13 | 让位 / 压低（NativeSpeechPause） | 网页 `relay-audio.mjs`、iOS `NativeSpeechPause.swift` | 来电者说话时把 V 暂停，或压低到 0.25 | 由服务端字段 `nativeDuplex` 和 playback 策略决定 | **两份实现，阈值不同**：网页默认策略下只凭本地能量（0.018 / 140 ms）就能暂停，iOS 只在 assisted 下启用（0.006 加分类器） |
| E14 | 本地打断（注入稿播放时） | 网页 `relay-audio.mjs`、iOS `CallCoordinator.swift` | RMS ≥ 0.025、持续 80 ms 就清空播放并发 `barge-in` | 由服务端字段决定 | 网页把阈值写死，iOS 读服务端参数；说话人路由时网页会关掉，iOS 不关 |
| E15 | 回声判定挂靠的讲稿续播（SD `haltedSpeech` 的 `unheard`，S 的续播） | 服务端 | SeedRealtime 因回声开轮次停掉讲稿，回声的回答被丢掉后，从头重讲 | 挂在 `forcedTurnEnd` 上 | 属于轮次和讲稿领域，本 PR 不动，见 F4 |
| E16 | `EXPLICIT_INTERRUPTION` 正则（`playback-echo.mjs`） | 服务端 | 「停 / 等等 / 不对 …」一律不算回声 | 不分模型 | **关键词表，违背「不硬编码」原则**；本 PR 原样保留，见 F14 |

## 2. 本 PR：一套通用回声实现

**新模块 `lab/realtime-direct-tools/echo-guard.mjs`**

- `echoPolicy(traits)`：从 trait `echo` 读出 `{lines, answer, untagged, answerMs}`，没写的取默认值。
- `createEchoJudge({policy, active, playing, playback})`：每通电话一个，由 session 创建。
  - `isEcho(text, {overV})`：正在播时，碎片算回声（E1）。
  - 如果 `policy.lines` 为真，且这个轮次是在 V 说话时或刚说完时开的（`overV`），再和 V 最近几句比整句（E2）。
- `createEchoAnswers(policy)`：每个适配器连接一个，记住最近一次回声。
  - `heard()` / `callerTurn()` / `forgetUntagged()`：记下回声、来电者开口时清掉、只清「无 id」窗口。
  - `takeAnswer()`：4 s 内出现的第一个陌生回复，是否作为回声的回答丢掉。
  - `untaggedCall()`：没有 id 的工具调用是否属于回声的回答。

**trait `echo`**（`capabilities.mjs`）

| 模型 | `echo` | 含义 |
|---|---|---|
| seeduplex | `{answer:'drop'}` | 播放中的碎片算回声；模型对回声的回答不播 |
| seedrealtime | `{lines:true, answer:'drop', untagged:true}` | 另外：开在 V 上的轮次要比整句；回答的音频和工具调用可能不带 id |
| gemini-4-live / gpt-live-11 / grok | 不写 | 碎片判定照旧（只有 Gemini 的适配器会问）；回复不拦 |

**调用方的改动**

- session 不再给适配器 `isPlaybackEcho(text,{after})`，改为给 `request.echo`。字幕隐藏和 SD、GM 用的是同一个判定器。
- SD 去掉了 `playbackEchoAt`、`echoAnswerAt`、`PLAYBACK_ECHO_REPLY_MS`，回声相关的 `forcedTurnEnd` 判断全部删掉。`forcedTurnEnd` 只剩轮次本身的用途：强制 commit 和讲稿的 `turnAt` / `unheard`。

## 3. 行为对照（保证不退化）

| 旧条件 | 新条件 | 对现有模型的结果 |
|---|---|---|
| `isPlaybackEcho(spoken)`：`s.playing && playbackEchoLike` | `echo.isEcho(spoken)`，播放分支相同 | 相同 |
| `forcedTurnEnd && overV && isPlaybackEcho(spoken,{after:true})` | `policy.lines && overV && playbackEchoAfterLike` | SeedRealtime 的 `lines` 为真、SeedDuplex 为假，与旧条件逐一对应 |
| 听出回声后，4 s 内第一个陌生回复一律丢掉（SD 只要是 nativeDuplex 就丢） | `takeAnswer()`，要求 `policy.answer==='drop'` | SeedDuplex 和 SeedRealtime 都是 drop，结果相同 |
| `forcedTurnEnd && echoAnswerAt` 窗口内，丢掉无 id 的工具调用 | `untaggedCall()`，要求 `policy.untagged` | 只有 SeedRealtime，相同 |
| `forcedTurnEnd` 时 `nativeTtsResponseId = 被丢回答的 id` | 改为 `policy.untagged` 时 | 相同 |
| 重连时清 `echoAnswerAt`，不清 `playbackEchoAt` | `forgetUntagged()` | 相同 |
| Gemini：`isPlaybackEcho?.(text)` | `echo?.isEcho(text)` | 相同 |

不变式写进测试（`echo-guard.test.mjs`）：
- `turnEnd:'forced'` 的模型必须带 `echo.lines`。否则我们替它结束的纯回声轮次会被它当成来电者的话回答，就是 12-09 那种「V 自问自答」。
- `untagged` 必须配合 `answer:'drop'`。

## 4. 其他「本该通用、却按模型各写一份」的逻辑（只列清单，未改动；按收益排序）

| # | 领域 | 现在几份实现 | 差异 | 建议收成的通用接口 | 风险 |
|---|---|---|---|---|---|
| F1 | 卡住的轮次、上游卡死、回复卡死 → 重连（`STUCK_TURN_MS`、`SPEECH_STALL_MS`、`REPLY_STALL_MS`、`#recover`） | 1 份，只在 SD；SR 有自己的 `watchTurn`；GM、GL、GK 都没有 | 只有豆包系有这层保护；Gemini 收到 goAway 只记日志 | session 统一做 `TurnWatch`：根据 `onInputSpeech`、回复开合和音频时间判断，再调 `bridge.commitTurn()` / `bridge.recover(reason)`；阈值放进 trait | 12 / 3 / 6 / 45 s 这几个阈值是从线上数据调出来的，挪动时时序一变，SeedDuplex 就可能回退。要做 A/B 合成通话 |
| F2 | 断线后续接（lastWords / resume）和重拨策略 | lastWords 有 4 种格式：SD `{callLog}`、GM `{handle,history}`、GL `{user,reply,found}`、SR `{dialogId}`；对话记录器 3 份（SD、GM、GL），而 S 的 `s.dialogue` 已经记了一份；网页看 `redial` trait，iOS 在 `CallCoordinator.swift` 里固定 `[1,2,2,3…]` 一直重连，不看 trait | iOS 对 `redial:'link-loss'` 的模型也会在正常关闭后重连 | 续接内容由 session 从 `s.dialogue` 统一生成；bridge 只交出 `resumeToken()`（例如 Gemini 的 handle）；重拨策略写进 reservation，网页和 iOS 共用 | iOS 要发版；GPT Live 的 `found`（已查到的资料）语义要保留 |
| F3 | 插话 / 取消回复 | SD、GM、GK、GL、SR 各一份；入口是 S 的 `barge-in` | GK 一律 `response.cancel`；GM 只在确认插话时清本地；SD 先清本地，确认后才取消上游；GL 是静音 | 拆成 `bridge.clearLocal(id)` 和 `bridge.cancelUpstream()`，什么时候取消由 session 决定（和 floor judge 合并） | 一旦误判就会取消真回复（SD 的注释里记过设备测试时的教训） |
| F4 | 讲稿停讲后续讲、切口计算 | 续讲只有 SD 有（`haltedSpeech`）；切口计算 3 份：S、SD、`playback-position.mjs` `splitSpoken`，SR 另有 `takeCutLine` | `forcedTurnEnd` 被当成「是不是 SeedRealtime」用（SD 的 `haltedSpeech` 和 `script.turnAt`）；GM、GL 被模型自己停掉的讲稿不会续讲 | 共用一个 `ScriptTracker`（文字、已生成 / 已播放毫秒数、`cutAt()`），「模型会悄悄停掉讲稿」做成单独的 trait | 别的模型没有静默停讲的问题，套用后可能讲两遍 |
| F5 | 挂断的补救 | 「end_call 后不说再见」的补救和「挂断途中改主意」的判断，只在 `s.nativeDuplex` 时启用；GL 另有 `endingHeld`、主动告别判断 | Gemini、Grok 调了 end_call 却不说话时没有补救 | 去掉 nativeDuplex 这个前提，`endingHeld` 改由 session 根据 `userSpeaking` 判断 | 本来会自己道别的模型可能说两遍再见 |
| F6 | 「答应了却没做」 | GL 的 `afterReply`（promise-kept / unkept）和 S 的 `taskPromise:'judged'` 同时作用于 GPT Live | 同一件事有两个判断模型 | 只保留 session 的 `taskRecovery` | GL 的判断会提前选好工具，删掉后 GPT 补做事可能慢一点 |
| F7 | 提示词拼装 | S:619 `traitsOf` 用模型名判断 `scriptedLessons`；`capability-policy.mjs` 写死 `'gpt-live'`；语言规则 SD 写的是「只说中文」，GM 是「用来电者的语言」；`updateTerminalContext` 有 5 份（SD、GM、GK、GL、SR） | 语言规则因模型而不同 | `scriptedLessons` 改成一个 TRAIT_TRIAL；语言规则放进共用 policy；bridge 只提供 `setInstructions(full)` | 改提示词要重跑 router-eval 和合成通话 |
| F8 | 问候和「接回来了」的话术 | SD、GM、GL（重试 3 次）、GK、SR 各一份；续接话术 3 份 | — | session 拼好问候和续接的话，重试由 session 负责 | 低 |
| F9 | 工具「已受理，正在做」的话、并行结果打包、结果大小检查 | 受理的话 4 份（SD、GM、GK、GL）；打包 2 份（SD、GK）；大小检查 2 份（GM、GK）；GL 自己轮询 exec，用不上 session 的 `create_visual` 跟进 | — | session 生成 `workingAck({facts})`，抽一个共用的 `ToolBatch` | 低到中 |
| F10 | 页面播放缓冲、设备支持的模型 | `relay-audio.mjs` 按 `provider==='grok'` / `'gpt-live-11'` 定缓冲；`tv-array-capture.mjs` 和 `device-endpoint.mjs` 各写一遍 `['seeduplex','grok']` | 页面上按模型名分支 | 新增 trait `downlinkBuffer`，通过 reservation 下发；设备支持哪些模型改成一个 trait | 低 |
| F11 | 视觉来源 | MODEL_TRAITS、S 的 `DIRECT_MODELS.directVision`、SD 的 `profile.vision`，3 个来源；`server.mjs` 用的是不带 trials 的 `modelTraits` | 开了 trial 时，服务和页面看到的 trait 不一致 | 只认 trait；server 也改用 `traitsFor` | 低 |
| F12 | 网页和 iOS 的让位、本地打断（E13、E14） | 各两份 | 阈值和启用条件不同（见 E13、E14） | 阈值统一由服务端下发；网页按 iOS 的方式读 `bargeIn` 和 `localPause` | 要真机验收（AGENTS：iOS 播放和打断以 build 32 为基线） |
| F13 | 回声的后续（本 PR 有意没做） | GL、GK 不问判定器；GM 不丢回声的回答；SR 旧适配器自己一套（E6）；speaker-native `echoOf` 一套（E8） | — | GL / GK 的转写和字幕也接 `request.echo`；GM 如果需要就设 `answer:'drop'` 并接上 `takeAnswer`；**删掉旧 SR 适配器**（SeedRealtime 在 SeedDuplex 适配器上已经跑了生产）；`echoOf` 并入 `playback-echo.mjs`，远场参数放进 surface 配置 | GPT Live 接入后会改变它的转写，要做合成 A/B；`echoOf` 涉及音箱，要真机验收 |
| F14 | 关键词 / 正则判定 | `EXPLICIT_INTERRUPTION`（「停 / 等等 / 不对…」不算回声）；SD 的 `nativeLiteralRead=/朗读|复述|…/` | 违背「不硬编码」原则 | 交给 floor judge 这类模型判断（它本来就在判断来电者的话对 V 的作用） | 去掉正则后，真正的「停」如果恰好和 V 的话重字，会被当成回声；要先让模型判断接上 |
| F15 | 打字消息的入口 | S 里 relay 的 `text` 帧直接调 `bridge.sendUserMessage`，绕过了 `typedInput` / `deliverTyped`；网页有 `sendText` | 豆包不会回答文字消息 | 统一走 `deliverTyped`（先确认页面是否还在用这个帧） | 低 |
| F16 | 检查「不按模型名分支」的测试太窄 | `capabilities.test.mjs` 只在 S 里查 `model===` 后面紧跟引号的写法 | 查不到 `s.model===GEMINI_LIVE_MODEL`、`.includes(model)`，也不查适配器、页面和 iOS | 放宽正则，把适配器和页面脚本也纳入检查 | 低 |

建议顺序：先做 F13（回声收尾，GPT Live 接判定器，删旧 SR 适配器）和 F16，这两项最便宜。F1 和 F2 收益最大，但都要做合成 A/B，F2 还要 iOS 发版。F4 最好和 F1 一起做。F12 必须真机验收。

## 5. 验证范围

- 单元测试：`npm test` 全量（见 PR 描述里的数字），另外跑了 `check:ios-shell` 和 `test:speaker-native`。
- 新增单测：
  - `echo-guard.test.mjs`：5 个模型的 policy；两条不变式；每个模型的碎片判定；整句判定只在 `lines` 模型上成立；丢回答的窗口；untagged 窗口和重连后的清除。
  - `session.test.mjs`：端到端用例，SeedRealtime 对 V 刚说完的整句判为回声、它的回答不播，SeedDuplex 对同样的话判为来电者的话。把 SeedRealtime 的 `lines` 去掉后，这两组测试会失败（做过变异检查）。
- **没有做合成通话，也没有真机验收。** 本 PR 声明行为逐条不变，没有新行为可测。如果需要做，按任务约定：只在 V 上起 1005 群专用的合成候选，SR 和 GPT Live 1.1 各打一通，并注明是合成输入。
