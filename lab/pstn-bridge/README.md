# 中国大陆电话外呼桥（原型）

Mac 接力已验证本人测试手机双向通话；SIP、上海座机与餐厅订位尚未真拨。

## 餐厅订位演练（离线）

- Mac 接法接受已登记的上海座机（+8621 加 8 位本地号），按完整号码核对 021 或国际格式；不猜缺失区号。没有新增任何被叫，SIP 仍只支持手机。
- `reservation.mjs` 只接收结构化的虚构店员事件，不识别语音，不调用个人工具，不接入拨号。运行 `node --test lab/pstn-bridge/reservation.test.mjs`。日期、时间均按门店当地时间。只有明确确认与复述内容一致才算订成；确认前断线结果未知，不要重复预订。
- 不能把商家接入当前个人设备会话。实测前需隔离个人历史和工具、验证语音到事件的解释及打断、核对门店号码与本次授权。

## 怎么接

```
指定发起人（飞书 ou_）
  └─ call-policy：已同意的 +86 号码、单线、主叫不可选
  └─ asterisk-ami：AMI Originate → PJSIP/<11位号码>@<运营商 SIP 中继>（主叫号由中继开通时绑定）
        对方接听 → Asterisk 执行 AudioSocket(<uuid>, <桥地址>)
  └─ audiosocket：TCP，8 kHz slin16 双向；只接受本次拨出的 uuid
  └─ bridge：8k⇄16k/24k 重采样，20 ms 实时放音，插话检测，挂断与失败处理
  └─ device-link：作为一台 native 设备连 Voice /device/voice（Bearer 设备令牌）
        → 现有 device-endpoint + session.mjs：模型、工具、会话绑定、结束逻辑全部复用
```

电话是 Voice 的又一台“设备”：设备记录决定绑定哪个飞书会话与权限，桥不传 sessionKey 或身份。Voice 侧零改动；建议设备记录开 `deviceBargeIn:true`（手机端有回声消除，线路上的插话基本是真人声）。

## 行为约定

- 一次 `call()` 最多拨一次。忙线、拒接、拥塞、无人接听、媒体腿未到、Voice 故障都直接给出结果，不重拨、不排队。
- 是否打断由 Voice 决定：桥只在 V 说话时检测到持续人声后发一次 `barge-in`；收到 `audio.clear` 才丢弃未播音频。
- 对方挂断 → `call.end`；V 结束（end_call、空闲等）→ 挂电话。
- Voice 连不上或通话中掉线 → 先给对方播回退提示（`fallbackPcm8k`，实际部署需准备一段“V 暂时连不上，稍后在飞书回复你”的录音），再挂断，结果为 `voice-unavailable`。
- 未拨出的 AudioSocket 连接直接挂断，不进 Voice。

## 验证

```sh
npm run test:pstn-bridge
```

SIP 中继接法的 16 项本地测试：G.711/重采样、AudioSocket 分包、准入策略；端到端用**真实 TCP AudioSocket + 真实 Voice device-endpoint/session + 脚本化模型 socket + 模拟运营商**，覆盖接通、听（对方声音以 16 kHz 进模型）、说（模型 24 kHz 音频以 8 kHz 实时到对方）、插话取消与清空、双向挂断、四种未接通不重拨、Voice 拒绝/掉线回退、陌生腿拒绝、AMI 拨号报文与结果映射。

**未验**：真实运营商/中继/号码、真实 Asterisk（AMI Reason 码按常见定义，部署版本需核）、真实手机听感与延迟、回声、DTMF、长通话、并发。测试通过不代表能打通真实电话。

## 媒体接法二：mac-continuity（Mac + 接力通话）

不要中继和 Asterisk：一台常开的 Mac 经苹果「来自 iPhone 的通话」借旁边一部插卡 iPhone 拨号，通话声音从 Mac 进出。`createMacContinuityLine()` 同时充当桥的 `dialer` 和 `media`，准入、Voice、插话、结束、回退全部沿用上面的 `bridge.mjs`。2026-12-15 起在 macOS 26.1 上验证，实测与未验见 `docs/experiments/pstn-cn-mac-continuity-2026-12-15.md`。

```
bridge.call（准入同上）
  └─ mac-continuity.originate
       readiness：接力通话已开、辅助功能、音频助手两项权限、BlackHole 在
       open tel:+86…  →「电话」App 在通知中心弹确认横幅（FACETIME_NOTIFICATION：号码 / 呼叫 / 取消）
       横幅号码必须与准入号码一致，否则按「取消」走人（dials:0）
       音频路由：电话 App 麦克风保持「使用系统设置」，系统默认输入切到 BlackHole 2ch（结束后还原）
       按一次「呼叫」→ 看通话界面：计时器连续两次读到且递增 = 接通 → emit('leg')
  └─ leg：mac/pstn-mac-audio duplex（8 kHz PCM16）
       上行：Core Audio process tap 抓通话进程输出（并在房间里静音）→ V
       下行：V → BlackHole 2ch 输出 → 通话的麦克风
       挂断：按「结束」并确认消失；不行就退出「电话」App（callservicesd 会断开它的通话）
```

- 屏幕是唯一的接通依据；声音活动不算（大陆运营商的彩铃、忙音、空号提示都是早媒体）。
- 拿不准一律按失败结束并挂断：确认框没出现、号码不符、按下后界面没出现、读屏连续失败、未接通就消失（`ended-before-answer`，不冒充「忙/拒接」）。只有看到失败文字才报 `busy-or-rejected`；响铃到 `ringTimeoutMs` 或 40 s 后才消失报 `no-answer`。
- `mac/pstn-mac-audio` 以自己为责任进程运行（自带 Info.plist），麦克风、系统录音两项授权只给它，不给 OpenClaw；缺授权时直接报错退出，不会弹框。只有 `request-permissions` 会请求。
- 必须从 OpenClaw 节点（图形会话、有辅助功能）启动；SSH 下没有辅助功能，Core Audio 也不给 IO。

文件：`mac-continuity.mjs`（状态机与读屏判定）、`mac-host.mjs`（真实宿主）、`mac/pstn-mac-ui.swift`（读屏、按键、菜单、默认输入、接力能力）、`mac/pstn-mac-audio.swift`（tap 与 BlackHole）、`mac/build.sh`、`mac-dry-run.mjs`（不拨号的拨号干跑）、`mac-loopback.mjs`（授权后的声音回环测量）。

测试（`npm run test:pstn-bridge`）包括：按实测结构构造的确认横幅解析、最近通话/小组件里的时间不被当成通话计时、接通后双向音频与对方挂断（真实 Voice 端点）、V 结束时按「结束」并确认、「结束」无效时退出「电话」、忙/消失/无人接听各拨一次且不开 Voice、单次计时闪现与响铃声音不算接通、拨号前的三种放弃（未就绪/无横幅/号码不符，dials:0）、读屏失败时挂断、`tel:` 只接受准入格式、回环测量的延迟与电平算法。座机确认横幅目前只验证了模拟界面。

## 部署还需要（SIP 中继接法）

1. 企业主体开通的外呼线路（SIP 中继或厂商 SIP 对接）及其主叫号。
2. 一台 Asterisk（PJSIP 中继 + AMI 账号 + AudioSocket），和桥同机或内网。
3. 一条 Voice 设备记录（私有配置）与回退录音。
4. 发起入口（飞书里谁说“给某号打电话”）尚未实现，属于下一步；现在只有 `bridge.call({initiator,to})`。

## Ultra 订位目标（本人演练）

和教育版 #432 共用 `call-goal.mjs`、Ultra 的 `setGoal`、工具和逐轮状态注入；不加载课程，也不替换共用模型指令。只有服务端私有设备记录可以选择演练。用独立测试设备，唯一允许的模型为 ultra，在该条记录上增加如下字段（虚构示例，不能由 call.start 传入）：

    "reservationRehearsal": {"branch":"模拟餐厅","date":"2027-01-12","times":["18:30","19:00"],"party":4,"alias":"顾先生"}

- 设备沿用已有认证和占线检查，演练不创建个人 Voice 会话，不读历史，不挂 Gateway。仅提供 reservation_update；工具执行端也校验名称。Ultra 不可用时报错，不切回个人通话。完成后保留结束态至挂断，下次连接全新建目标。不要把个人设备当作商家线路。
- reservation-goal.mjs 记录时段排除、满座、收费、候补与复述确认。只有后续发言中匹配的确认才可能在演练内标记 confirmed。goal.closed 只记录结构化演练结果，非商户订单凭据；断线未确认时为 unknown。进度由模型解释，不能把模拟结果当作真实预订，也不能保证模型一定不会复读。
- 运行 npm run test:pstn-bridge。覆盖本地 WebSocket、Ultra 工具往返、模拟语音输入输出、断开和越权工具拒绝；并非真实 ASR、LLM 或运营商验收。没有新增被叫、自动发起、自动重拨或商户授权。

### Origin-bound rehearsal calls

Use the host's phone-order entry point for a reservation, not the standalone
personal mac-call command. Before dialing, the trusted host resolves the actual
initiating entry with phoneReportOrder. On the audio candidate, receiveOrder
stores only the authorized session, device, expiry and brief next to the private
device inventory. Pass its ready reference to mac-call.mjs with --report-ref.
Keep the order process alive through hangup; it waits for a matching answered
and closed call and feeds Voice's existing createConversationCalls pipeline.
The reference does not select the recipient. Never derive a destination from
a transcript, a contact number or the default device session. A failed transfer
is a reporting error, not permission to dial again.

### Per-call outbound Goals and pickup

Use the same authorized host call `phoneReportOrder({origin,brief,ref},deps)` for
different requests. Supply a fresh UUID and either a sentence for `brief` or:

    {"purpose":"问周六参观是否需要预约","preferences":"上午优先，下午也可以","authority":"只询问，不登记","requester":"李先生"}

Only purpose is required. Optionally set contact for a named recipient. The
first line then checks the name before mentioning the requester or the task.
Provide only what can be used on this call. Never paste chat history. These
fields describe the conversation; they do not authorize a caller, a number,
report sharing, a payment or a tool. Route and authorize the caller separately.
Don't infer a reservation rehearsal from wording; only the legacy structured
fixture above opts into it. Each call has fresh history and progress. A stated
alternative is not a commitment. Status is a model observation, not evidence.

Outbound introductions use just the name V. Answer direct questions about
being AI truthfully; never impersonate the requester.
The voice service starts synthesizing the opening while the line is ringing.
The native bridge still waits for the confirmed media leg and sends
`pstn.answered` with the existing report reference. Only then can audio flow,
and the brief is consumed at pickup (not at preconnect). The first line uses
the ordinary Ultra queue, interruption and transcript paths, not a synthetic
user turn. Silence or failed setup produces no fabricated user reply.
`pstn.first-audio.latencyMs` is from the bridge's confirmed pickup to its first
received PCM, not the handpiece's first audible sample. The reports listener
must remain running to close the original Voice minutes in the authorized chat.
