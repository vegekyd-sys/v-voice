# 按模型各写一份的逻辑：逐项处理结果（2026-12-11 CST）

接 [echo-unify-20261210](../echo-unify-20261210/README.md) 的 F1–F16 清单。分支 `claude/model-unify` 叠在 #395（`claude/echo-unify`）上。

原则：
- 每项只提升、不退化：改前改后都有测试，旧行为逐条对照；行为有变化的，要拿出它是改进的证据。
- 差异只进 `MODEL_TRAITS`，不按模型名分支，不新增词表或正则。
- 测试和文档里的话都是编造的。

## 结果表

| 项 | 做了什么 | 行为 | 证据 / 测试 |
|---|---|---|---|
| F1 卡住的轮次 → 重连（只有豆包系有） | **没做，保留现状** | 不变 | 生产 11-25 到 12-10 的审计（只看事件类型和时间，没读对话）：来电者说完 12 s 内没有任何回应的轮次，SR 5/504、SD 3/602（这两个本来就有 TurnWatch），GPT Live 1.1 0/73，Gemini 0/9。给 GPT Live、Gemini 加上没有可救的对象，反而多一条误重连的路，所以不加 |
| F2 断线续接（lastWords 4 种格式） | **没做** | 不变 | 各家续接靠的是各自上游的机制：Gemini 的 session handle、SR 的 dialogId、GPT Live 的 resume。统一成一种格式需要改 iOS 的 `CallCoordinator`（要发 App）。服务端合并记录器属于后续重构 |
| F3 插话 / 取消回复 | **没做，保留现状** | 不变 | 四家对 confirmed 的处理本来就不一样：SD 两段式，Grok 总是 cancel，GPT Live 只静音，Gemini 只在确认时清本地。拆成 clearLocal/cancelUpstream 之后，每家仍要保留自己的调用时机，复用收益为零；要是把 confirmed 的含义收进 session，三家的行为都会变 |
| F4 续讲的切口 | `sentenceStart()`（playback-position.mjs）一份规则，session（按播放进度）、SD（按生成进度）、旧 SR 适配器共用 | 不变 | `model-unify.test.mjs` F4：500 组随机文本与旧循环逐一比对，结果相同。三处"做了多少 / 播了多少"的算法本来就回答不同的问题，保持各自不变 |
| F5 挂断补救 | end_call 之后一个字都没出声的，**所有模型**在同样的 12 s 后结束通话（`farewell-unavailable`）。只有 nativeDuplex 才由主机说一句再见 | **改进** | 以前 Grok、Gemini 在这种情况下会一直卡在「正在结束」（idle 挂断遇到 ending 直接跳过），只能等来电者开口或手动挂断。Grok 和 Gemini 不加主机的再见，因为它们会把这句当成新的一轮来回答，变成两次告别。session.test：Grok 不出声就关、出声就照常播完 |
| F6 「答应了却没做」两套判断 | session 的 nudge 改成主机文字发给 GPT Live（`{host:true}`）：不算来电者的话，不路由，不记忆，本轮也不再催第二次。GPT Live 自己判过（promise-kept/unkept）时，session 的检查本轮让开 | **改进** | 生产里有一通 GPT Live 电话（d9ea18f2）：session 先催了一次，GPT Live 的判断又把这句催促当成来电者的话，路由出一个工具执行了。两边的判断都保留（GPT Live 的那套能更早介入，还会预选工具），只是同一轮只做一次。task-promise.test、gpt-live-provider.test 各 1 例 |
| F7 提示词拼装 | ① `scriptedLessons` 不再用模型名判断，改成 trial `gpt-live-scripted-lessons`（旧开关 `VOICE_GPT_LIVE_SCRIPTED_LESSONS=1` 仍然有效）。② 设备状态替换改成按原文替换：SD、Grok、GPT Live 以前用 `replace(string)`，新文本里的 `$&`、`$1` 会被展开 | ① 不变 ② **修 bug** | model-unify.test F7；grok-provider.test `$&` 一例。**语言规则没动**：SD 指定只说中文，其他模型跟随来电者的语言，这是各家按自己的模型调过的，统一会改变模型收到的内容。`capability-policy` 里的 `'gpt-live'` 指的是旧的 WebRTC 模型（不在 MODEL_TRAITS 里），保留 |
| F8 问候和「接回来了」的话 | SD 两处通话记录的拼接合成 `callLogText()` | 不变 | SD 是直接念出的台词，Gemini、Grok、GPT Live 是给模型的指令，GPT Live 还要重试。统一措辞会改变每个模型收到的内容，所以只合并完全相同的部分 |
| F9 「已受理」的话、并行打包、大小检查 | **没做，保留现状** | 不变 | 5 份「已受理」的文本互不相同，是各家调过的；大小上限已经共用 `TOOL_RESULT_MAX_BYTES`，各家的序列化方式不同；SD 和 Grok 的打包条件不同（Grok 要等 response.done）。抽出来只是把代码挪个位置，没有提升 |
| F10 页面缓冲、设备支持的模型 | 新 trait：`downlink`、`greetingHold`、`deviceInput`；relay-audio、tv-array-capture、device-endpoint 都改成读 trait | 不变 | model-unify.test F10：每个模型的旧公式和新 trait 逐一比对 |
| F11 视觉来源 | `DIRECT_MODELS` 不再写 directVision，只认 trait；server.mjs 改用带 trials 的 `traitsFor` | 不变；开了 trial 时更一致 | model-unify.test F11；session.test：模型列表来自 trait，trial 关掉视觉时列表跟着变 |
| F12 网页和 iOS 的让位、本地打断 | **没做** | 不变 | 要发 iOS、要真机验收（AGENTS 规定以 build 32 为基线） |
| F13 回声后续 | GPT Live、Grok 的来电者转写也去问 `request.echo`（和 SD、SR、Gemini 是同一个判定器） | 统一 | gpt-live-provider.test、grok-provider.test 各 1 例。生产两周 GPT Live 73 轮里没有一条像回声，所以预期线上没有差别。**没做**：Gemini 丢弃回声的回答（没有证据说明需要）；删除旧 SR 适配器（只在 trial `seedrealtime-own-adapter` 下用，属于后续清理）；speaker-native 的 `echoOf`（设备侧，另一套输入） |
| F14 关键词 / 正则 | **保留，说明原因** | 不变 | `EXPLICIT_INTERRUPTION` 不是用来触发行为的，它是回声判定的保险：话里带「停 / 等一下」的就不算回声，宁可当成来电者的话。换成模型判断，等于每一小段话在 V 说话时都要调一次模型，插话会慢几百毫秒；它出错的代价是把真正的「停」吞掉。SD 的 `nativeLiteralRead`（朗读 / 复述…）只决定「嗯」之类的旁白要不要忽略，建议以后交给 floor judge，这次不动 |
| F15 打字消息的入口 | relay 的 `text` 帧改走 `deliverTyped` | **改进** | 以前豆包两家收到的是文字消息，而它们不回答文字。现在豆包念给它听，Grok 等文字模型照旧走文字，并显示来电者的原话。session.test 1 例 |
| F16 「不按模型名分支」的检查 | `capabilities.test` 的检查范围扩到 session、server、页面脚本、设备端和 speaker 路由。每处模型名比较都必须在附近说明理由（transport、声音、凭据、persona、是否提供、默认值、旧 WebRTC）。speaker 路由改读新 trait `speakerRouting` | 不变 | 变异检查：把 app.js 改回 `model==='seeduplex'`，测试就失败 |

## 需要发 iOS 的

没有。这个分支没改 Swift。改动的 H5 shell（`native-h5.js`）照常经网页更新下发，`check:ios-shell` 通过。F2 的 iOS 部分和 F12 要发 App，都没做。

## 验证

- `npm test` 2007/2007（#395 是 1993，多出来的是本分支新增的测试）
- `npm run check:ios-shell`、`npm run test:speaker-native` 95/95
- `npm run package`、`verify-package`、`release-fleet verify_artifact` 通过
- V 上的合成 A/B：见下节

## V 上的合成 A/B（合成输入，不是真机验收）

两个候选都只绑 1005 群入口，没有隧道，环境复制自 owner-echo-20261211：A 是 #395 head 2cf701dd，B 是本分支 477bbc50。用 `lesson-delivery-eval.mjs`（App 的线路，Opus，96 kbit/s）跑编造的三步：口算、讲彩虹、下雨天做什么。V 自己的声音按 0.2 的增益漏回麦克风。A、B 交替拨号，每个模型各两轮，共 8 通。

| | SR A | SR B | GPT Live 1.1 A | GPT Live 1.1 B |
|---|---|---|---|---|
| 每步首音（s） | 0.7/0.6/0.9，0.8/1.4/0.9 | 0.9/1.0/0.7，0.7/1.0/0.9 | 1.2/1.3/1.2，1.2/1.3/1.2 | 1.1/1.4/1.2，1.0/1.3/1.1 |
| 回声被拦下（标记并丢弃回答） | 3，3 | 4，3 | 0，0 | 0，0 |
| 回声漏成来电者的话 | 3，2 | 2，0 | 0，0 | 0，0 |
| 上游错误、重连、卡住 | 0 | 0 | 0 | 0 |
| explain_on_board | 每通 1 次 | 每通 1 次 | –（自己讲） | –（自己讲） |

- 两边没有差别。SR 的回声路径在 A、B 中是同一份代码（本分支没改 SR 的回声），漏网条数 5 比 2 属于模型本身的波动。
- GPT Live 两边在 0.2 增益下都没听到回声，所以 F13 接上判定器预期不会改变什么。
- 已知问题（A、B 都有，owner-echo 候选上也出现过）：SR 在 0.2 增益下，短的回声（「等于五十一」「好我讲讲」）仍会漏成来电者的话。这需要单独处理，不在本分支范围内。
- F5、F6、F15 改的路径（Grok/Gemini 挂断、GPT Live 双重催促、relay text 帧），这三步合成对话碰不到，靠单元测试和 session 测试覆盖。
- 用量：8 通、约 9.7 分钟（SR 4 通约 4.0 分钟，GPT Live 1.1 4 通约 5.7 分钟），时长按评测记录。12-11 起合成电话暂停，等每日分钟账本上线；本分支其余验证都离线完成（单测和生产审计统计）。
- 两个候选测完已经停掉（transient 单元，`systemctl cat` 存在各自目录的 `units.private.txt`）。
