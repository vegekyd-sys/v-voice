# 大陆外呼：Mac + 接力通话接法（2026-12-15）

目标：不走 SIP 中继，用家里一台常开的 MacBook Air（macOS 26.1，Apple Silicon）经「来自 iPhone 的通话」借一部插了新卡的 iPhone 拨号，通话声音从 Mac 进出，接进现有 Voice。代码见 `lab/pstn-bridge/README.md`「媒体接法二」。

**本次没有拨出任何真实电话。** 机制只摸到「确认横幅」为止：对一个未分配号段打开 `tel:`，读横幅结构，只按「取消」。

## 拨号

| 结论 | 状态 |
|---|---|
| macOS 26 把 `tel:` 交给新的「电话」App（`com.apple.mobilephone`），不是 FaceTime | 已验证 |
| 确认方式是通知中心横幅：组 `AXIdentifier=FACETIME_NOTIFICATION`，文字「<号码>、主号、点按以呼叫」，按钮「呼叫」「取消」；「主号」是 iPhone 的线路名 | 已验证 |
| 辅助功能 `AXPress`「取消」可关掉横幅，不拨出 | 已验证（3 次） |
| 干跑（`mac-dry-run.mjs`）：`open tel:` 后约 2.1 s 读到横幅、号码核对一致；按「取消」后 0.5 s 横幅消失 | 已验证 |
| 按「呼叫」后真的经 iPhone 拨出 | **未验证**（不得拨号） |
| 挂断：按通话界面「结束」 | **未验证**（界面结构未见过） |
| 兜底挂断：退出「电话」App。callservicesd 日志里看到客户端退出时 `Disconnecting all calls because wantsCallDisconnectionOnInvalidation=YES` | 日志证据，未在通话中验证 |
| 读屏一次（通知中心 + 电话 + FaceTime 三处，Swift AX）约 0.5 s，含进程启动 | 已测 |

## 通话状态

| 来源 | 结论 |
|---|---|
| 私有接口 `TUCallCenter` | 不可用：callservicesd 拒绝，`lacks the access-calls capability`；返回的空列表不可信 |
| `TUCallCapabilities`（能力查询） | 可用，作拨号前自检：`isRelayCallingEnabled=true`、`supportsTelephonyRelayCalling=true`、`relayCallingAvailability=1`；外呼主叫号目前未知（新卡号码尚未就绪） |
| 统一日志 callservicesd | 能读，但通话内容是 `<private>`；只留作首通校准 |
| 通话记录库 CallHistoryDB | 受 TCC 保护，读不了 |
| 「电话」App「最近通话」列表 | 能读到方向、线路（「主号」）、是否未接，可做事后核对（未接入） |
| 声音活动 | 不用作接通依据：大陆运营商彩铃、忙音、空号提示都是早媒体 |

采用：读屏。计时器连续两次读到且递增才算接通；通话界面在接通前消失 → 有失败文字报 `busy-or-rejected`，40 s 以上报 `no-answer`，否则 `ended-before-answer`（按失败处理，不冒充忙/拒接）；读屏连续 3 次失败 → 挂断并失败。通话中界面的文字（「结束」「正在呼叫…」「mm:ss」「忙线」等）是按惯例写的假设，**首通要核对并修正**。

## 音频

结构：上行用 Core Audio process tap 抓通话进程（默认 `avconferenced`、`Phone`、`callservicesd`）的输出并在房间里静音；下行把 V 写进 BlackHole 2ch 输出，通话以 BlackHole 为麦克风。8 kHz PCM16 进出，沿用桥里现成的 8k⇄16k/24k 转换。

| 结论 | 状态 |
|---|---|
| 助手编译运行；BlackHole 2ch 在，48 kHz，设备报告延迟单向约 10.7 ms（latency+safety+buffer） | 已验证 |
| 播放链路（AUHAL、重采样、取数时钟）：向内置扬声器写 2 s 全零，设备实际取数 47 917 Hz（标称 48 kHz），设备报告延迟 33.75 ms | 已验证（无声） |
| **在 macOS 26.1 上，往 BlackHole 输出（即使关掉输入 IO 的纯输出 AUHAL）也会让 coreaudiod 为该进程申请麦克风权限**；向只有输出的扬声器写则不会。所以下行也需要麦克风授权 | 已验证（tccd 日志） |
| 「电话」App「视频」菜单里把麦克风选成 BlackHole 2ch，输出会被一起切到 BlackHole；单独改回输出无效 | 已验证（选完已还原） |
| 因此路由改为：电话 App 麦克风保持「使用系统设置」，通话期间把**系统默认输入**切到 BlackHole，结束还原。切换与还原在干跑中实测成功 | 切换已验证；电话 App 是否按此取麦克风**未验证** |
| 助手用 disclaim 方式自己当责任进程：经 OpenClaw 启动时辅助功能从 true 变 false，证明授权归属已切到助手本身 | 已验证 |
| SSH 会话里 Core Audio 不给 IO（建 IOProc 卡约 2 分钟后 `0x10000003`），也没有辅助功能；必须从 OpenClaw 节点启动 | 已验证 |
| process tap 抓到通话声音；抓的是哪个进程 | **未验证**（缺系统录音授权，也没有通话） |
| BlackHole 回环、tap 回环的电平与延迟 | **未测**（缺两项授权）；`mac-loopback.mjs` 已备好 |
| macOS 语音处理（回声消除/降噪/AGC）对 V 声音的压低 | **未测**；`mac-loopback.mjs` 的 C 项专测此事 |

## 本次对 Air 的副作用

- 两次误触发了「“mac”想访问麦克风」（助手在 BlackHole 上起 IO 时由 coreaudiod 发起），都按了「不允许」。拒绝只绑在当时的二进制上；重编译后复查为「未询问」。之后加了闸门，缺授权直接退出。
- 一次 `defaults read` 电话 App 偏好触发了「“OpenClaw”想访问其他 App 的数据」，**保留未点**，留给本人决定（桥用不到这项权限）。
- 干跑时把系统默认输入切到 BlackHole 又切回，「电话」App 被启动；菜单麦克风、输出都已还原为「使用系统设置」。

## 第一通真拨前要做

1. 本人在 Air 前，用 OpenClaw 节点运行 `mac/pstn-mac-audio request-permissions`，两次弹框（麦克风、系统录音）都点「允许」；再跑 `preflight` 确认两项 `granted`。每次重编译助手都要重来一次。
2. 跑 `node lab/pstn-bridge/mac-loopback.mjs --tools <mac目录> --out <报告>`，记下 A/B/C 三项的延迟与电平差。B 项的替身进程输出被 tap 静音；若静音失效会从扬声器发出约 3 s 噪声，白天跑。
3. 确认新卡号码出现（`relay-status` 的 `outgoingCallerIdKnown` 变 true、手机「本机号码」不空）。
4. 首通只打本人手机，白天，准入策略里只登记这一个号码。全程开 `log stream`（callservicesd、Phone、avconferenced）并用 `mac/pstn-mac-ui watch` 存读屏快照（含联系人与号码，只留在 Air 本机，不进仓库），结束后用来核对「结束」按钮、计时器、失败文字，以及 `pstn-mac-audio procs` 里通话时到底哪个进程在出声。

## 2026-12-15 首通事故与补丁：主叫线路闸门

- 02:32 经本人同意试拨本人手机一通：拨号链路（确认横幅 → 号码核对 → 按「呼叫」→ 通话界面「结束」）实测走通，但**来电显示是本人主力机号码**，约 5 秒后接力会话被对端结束。原因：卡所在 iPhone 的号码尚未在 Apple 账户（FaceTime/iMessage）激活，`outgoingRelayCallerID` 为空，接力通话退回到同一账户下另一部仍允许此 Mac 的 iPhone。
- 补丁：`pstn-mac-ui relay-status` 增报 `outgoingCallerIdTail`（只给末四位）；`createMacHost({callerTail})` 的 readiness 在尾号缺配置（`caller-line-unconfigured`）或不一致（`caller-line-mismatch`，含主叫号未知）时拒绝，拨号前即失败、记 0 次拨号。尾号从本机配置传入，不进仓库。
- 修复激活：卡所在 iPhone 设置 → App → FaceTime 通话，点空白的「主号」→ 同意发送激活短信；之后号码出现并打勾，Mac 端随后弹「添加到 iMessage 和 FaceTime」→ 是。同一账户下其他 iPhone 的「在其他设备上通话」里应关闭此 Mac。

## 2026-12-16 首次真接通（本人手机，本人在场同意）

- 10:52 第五次试拨接通：来电显示经本人确认为卡所在 iPhone 的号码；回铃约 6 s 后接通，tap 抓到对端声音（72 s 录音，接通后有明显人声段）；脚本按通话界面「结束」挂断并核实已断。
- 前两次失败原因：① 号码未在 Apple 账户激活，接力退回同账户另一部 iPhone；② IDS 会话走蓝牙数据链路后被重置（`IDSUTun 5031 resetting all connections` → `idssessionerror 10`），本人重启 iPhone、两端蓝牙关开、确认同一 Wi-Fi 后恢复。
- `outgoingRelayCallerID` 在成功接力后仍为 nil，`lastKnownOutgoingCallerID` 未更新；`kLastKnownOutgoingCallerDeviceIdentifier` 换成了卡所在 iPhone。闸门改为：有主叫号尾号时比尾号，否则比 `callerDevice`（同一设备 id），都不满足则拒拨。
- 通话中界面没有 `mm:ss` 计时器可读，接通判定未生效（按超时挂断）；下一通转储界面文字校准。测试音（嘟声）本人反馈难以辨认，下一通改放一句 TTS 中文。

## 2026-12-16 双向通话打通与接入 Ultra

- 16:36 本人手机确认听到 V 的测试语音。之前对方一直听不到的根因：默认输出留在内置扬声器时，avconferenced 的语音处理聚合设备也把对方的声音写进 BlackHole 2ch（逐进程设备列表 `outDev` 含 BlackHole），对方的声音回环进麦克风，回声消除就把整条上行压掉了。修法：通话期间把默认输出切到另一个独立的虚拟设备（BlackHole 16ch），先退出「电话」App 再拨（它在启动时绑定设备），音量设到 100（process tap 抓到的是调完音量之后的声音），挂断后全部恢复。以上已写进 `mac-host.mjs` 的 `prepareRoute`/`restoreRoute`。
- 通话中界面：通知中心横幅，按钮依次是「拨号键盘 / FaceTime视频 / 静音 / 更多 / 结束」，文字振铃时为「号码、使用你的iPhone…」，接通后为「号码、使用你的iPhone - 、0:12」。`readCallSurfaces` 从这行文字末尾读计时器。
- 接力链路偶发两种失败：IDS 会话错误 10（蓝牙数据链路被重置）和原因 4（iPhone 没回应邀请）。对方手机都没响。紧接着再拨一次通常能接通。
- 设备通道开放 `ultra`（`DEVICE_MODELS`）。测试 fixture 里，电话设备走 Ultra 能听到对方，V 的回答也能下行。Ultra 会丢掉没有语音能量的识别结果（wordless），所以测试必须送有声的音频。
- Candidate：`start-relay-candidate.py --devices FILE` 只为候选版挂载这份设备清单，令牌不得与线上设备重复，也不能认领 MAC 地址（OTA）。线上设备永远不会挂到候选版上。
- `mac-call.mjs`：在 Mac 上发起一通电话并接进 Voice。私有配置（号码、设备 id、令牌、同意记录）只存在本机文件里；每个号码每天的拨打次数记在本地账本里，进程重启也不会清零。

## 2026-12-17: where the phone line's Voice should run

Recorded calls (`mac-call.mjs --record DIR`: both directions as PCM plus the
arrival time of every chunk) against a Candidate hosted overseas showed the
downlink arriving in ~0.7 s clumps 1-3 s apart while the server paced it in real
time: the overseas path from the Mac's home connection lost ~18% of packets, so
TCP stalled. One reply took over 10 s to play; the callee heard it as stutter and
hiss. The helper-to-BlackHole leg alone, recorded locally, was clean (43.7 dB SNR).

The same branch as a Candidate in a domestic region, next to the speaker's
Voice ("audio stays domestic"), reached over a forward-only SSH key that may open
just the Candidate's port: ~28 ms hello round trip, downlink chunks every ~13 ms
(median), 8 helper underruns in 197 s (837 in 90 s before), and the callee
reported it fast and smooth. The session opened while ringing was ready when the
callee answered (0 ms). What remains is the model's first text (1.1-2.4 s from
the domestic host vs ~0.5 s overseas).

Bugs these calls found and the branch fixes: the flush signal killed the helper's
launcher; a session that receives no audio is closed after ~8 s, so the bridge
sends silence while it rings; Voice ending the call first left the Mac route
unrestored; device records can now set `initialIdleMs`.
