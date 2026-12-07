# V Voice 更新与接手指南

维护者：Tianyi、Codex、V。2026-10-26 整理，依据 10 月 21–26 日的主线、发布回执、用户验收和既有架构约定。本文是后续更新的工作入口；具体版本以 [生产登记](releases/current.json)、[iOS 版本登记](ios/versions.json) 和对应验收原文为准。旧文档中的 Candidate、未上线和未支持只描述当时状态，须沿后续发布记录核对。

## 电视维护入口

Android TV 原生壳在 `android/tv`；共享 H5、音频与服务仍用本仓库公共实现，首页在独立 family-tv。正式电视阶段发布见 [发布回执](releases/tv-formal-20261030/release.md)，具体部署状态以其 JSON 记录为准。

## 1. 每次开工先做这六件事

1. 读取本仓库 `AGENTS.md` 和本文；恢复相关项目记忆，检查后续纠正。用户当次要求优先，已有授权不重复询问。
2. 核对 main、当前 worktree、未提交改动、实际运行提交、原生安装版本及回滚包；这些版本可能不同。复用适合的独立 worktree，不覆盖其他任务。
3. 写清这次用户路径、故障或目标，以及影响 Web、iOS、机器人、音响中的哪些端。
4. 先决定改动归属：**H5 → 共用 Voice 服务 → 必要的终端执行器 / 平台接口**。这是选择最小合理改动范围，不是绕过权限或强行把所有代码搬进网页。
5. 说明 Candidate 能覆盖什么，是否还需要共享 VLab、真实模型、真实手机或设备验收。缺少证据的格子写“未验”，不要填通过。
6. 先完成可审阅的代码、候选和回归，再报告准确 commit、PR、实际结果与未验项，按已有授权推进合入及发布。仅有开发请求不等于自动获准上线。

## 2. 更新放在哪一层

**优先更新 `v-voice`，尽量少动平台 V；优先通过 H5 和共用服务交付，减少 App 和固件升级。**

| 需求 | 首选归属 | 需要特别核对 |
| --- | --- | --- |
| 布局、字号、文案、Markdown、阅读器、普通动画、网页 Reaction、首页更新日志 | `lab/gpt-live-h5` 共用 H5 | 同步 iOS UI 包；网页与 App 同一套组件 |
| 自然接话、等待提示、多人事件解释、搜索、任务进度、结果归属、挂断后任务继续、模型适配 | `lab/realtime-direct-tools` 等共用 Voice 服务 | 四端行为矩阵；不按 phone/speaker 分叉产品策略 |
| 已有执行能力支持的播放参数、字幕/任务/报告投影、新 PCM relay 模型目录 | Voice 服务及有版本的能力桥 | 每通话固定策略快照，旧客户端兼容，参数有界 |
| AVAudioSession、采集/播放/AEC、WebRTC 驱动、Action Button、Keychain、权限、Widget 布局/编译资源 | iOS 原生执行器 | 新 binary、安装回读、真机验证；网页热更不能替代 |
| 麦克风/扬声器、唤醒、近场门、Opus/PCM、摄像头、舵机、固件协议 | 机器人/音响适配器或固件 | 保留现场输入策略；不为普通服务更新自动刷机 |
| Gateway RPC、Agent/工具授权、Worker、飞书会话核心、平台事件钩子 | `v-openclaw-platform` 独立 PR | 共享 VLab、lease、平台发布/回滚；不能在 Voice 复制或热改 runtime |

例如：改搜索时说什么，在共用服务改；改电话页账号排版，在 H5 改；修 Action Button 或原生播放队列，在 iOS 改。旧电话收藏跳转在 Voice 修；新群/新私聊自动创建菜单的 Feishu 事件钩子在平台修。本次入口更新因此拆成 Voice #148 与平台 #476，两者分别验收。

“少升级终端”不能变成下载任意代码、放宽能力桥校验、把原生后台音频交给 WK 页面，或让旧端假装支持新能力。底层执行器有问题就修执行器。详见 [原生能力桥](ios/NATIVE-CAPABILITY-BRIDGE.md) 和 [网页交付机制](ios/WEB-DELIVERY.md)。

## 3. 多端协同框架

```mermaid
flowchart TB
  H5[共用 H5：电话页、字幕、阅读器、Reaction] --> WEB[Web 音频适配]
  H5 --> IOS[iOS H5 壳与原生能力桥]
  WEB --> VOICE[共用 Voice：会话、模型适配、搜索、任务、结果]
  IOS --> VOICE
  ROBOT[StackChan：音频、摄像头、动作适配] --> VOICE
  SPEAKER[音响：音频、唤醒适配] --> VOICE
  VOICE --> GW[既有 Gateway：身份、会话、工具、Agent 与 Worker]
```

这是职责图，不表示所有模型使用相同网络传输。GPT WebRTC 与小何/Grok relay 的实际链路、可用工具和能力协商须分别验证。

- 对话、搜索、后台任务、进度播报和结果交付由共享引擎决定。适配层只处理传输、硬件、播放回执、唤醒与展示能力；终端不同不应导致不同任务逻辑。
- Web/iOS 和上海机器人/音响由两个 Voice 节点服务；同一已验证 artifact 发布到两端。**同产物只证明版本一致，四端实际行为和硬件体验另验。**
- iOS 页面复用 H5，原生 `CallCoordinator` / 音频执行器拥有通话。页面重载、前后台切换不能新建通话、重复收音或夺走 owner。日常页面更新在空闲前台校验后生效，通话中固定页面版本，失败保留可用版本。
- 原生桥使用版本、call generation/owner、revision、操作白名单和有界参数；不要新增 Swift 的模型名/source/中文关键词分支来解释产品语义。
- 设备能力声明表示当前设备能做什么，不授予账号或工具权限。服务端绑定 actor、session、device 和当前 `voiceSessionId`；请求和回执按 request ID、通话、操作、期限校验。迟到、跨通话、重放回执不恢复已结束操作。
- 有副作用的设备操作若缺少完成证据应返回 `unknown`，不能自动重试。权限撤回、断连、换 owner、结束通话要使相关请求失效。模型“说做了”不等于设备执行成功。
- 设备能力框架存在，不代表所有端、模型和后端部署都已启用。还须核对实际协商、后端 bundle/preflight、安装版本和权限；未配置保持不可用。详见 [设备合同](capabilities/shared-device-contract.md)、[后端部署合同](capabilities/backend-device-deployment.md) 与 [集成证据](capabilities/20261025/integration-status.md)。

源代码入口：`lab/realtime-direct-tools/session.mjs`、`native-runtime.mjs`、`lookup-recovery.mjs`、`device-endpoint.mjs`，以及 `lib/terminal-context.mjs`、`lib/device-requests.mjs`。行为约定见 [共享终端行为](shared-terminal-behavior.md)。

## 4. 必须保持的 UI 与交互标准

### 同一套电话产品

- H5 是电话 UI 的来源，iOS 复用现有 DOM、样式、组件、Markdown 和 Reaction；不要为了原生外观再写一套通话页。原生设置和系统表面保留必要差异。
- 手机以 V 的头像/表情为主角，状态收敛为清楚的一行，当前对话紧随其后，通话控制保持容易触达；电脑保留头像与聊天区的分栏布局。复用现有色彩、字体层级、圆角与间距，不为每个功能新增独立设计系统。
- 打开入口首先看到熟悉的电话页和拨号按钮。飞书确认在原页完成：V 下方给一句简短指引，成功后原页更新姓名与会话。保留拨号主操作，不再用独立鉴权页面或大段技术说明替换电话首页。
- 人名、账号与会话分层表达。只展示已核验身份；账号或会话切换应清楚可见，不能悄悄改变正在进行的电话。Public、已连接账号/会话、设备与权限的展示按各端已发布版本实现，不能用服务发布冒充未安装的原生设置更新。
- 绑定/选择/移除用一致的轻量样式；保留原入口和当前选择。授权失败说明可执行的下一步，Public 恢复必须显式选择，不代用户重新拨号或转交未完成请求。

### 字幕、内容、任务与 Reaction

- 字幕流式更新同一条消息，稳定 ID、原始时间顺序和说话人归属；最终文本不要制造重复气泡。连续多人输入不能只保留最后一人。用户上翻阅读时不强拉到底。
- 长文、方案、表格、代码和媒体用原有阅读器与卡片，保留完整内容；提示、摘要或“已显示”不能替代实际交付。打开本通话结果不新拨电话，旧通话内容不能污染新通话。
- 任务状态来自真实阶段/结果，不编造进度。等待、插话与完成播报遵循共用服务的归属与时机；无屏幕设备不声称“已显示”。挂断与取消后台任务分别处理。
- Reaction 复用已审核资源，保留“人说什么 → V 回什么 → 实际显示什么”的可核对关系。selected 不等于 displayed；Reaction 不参与工具授权、任务决策或挂断路由，不为后台表情额外调用模型。
- 页面状态必须对应真实连接、收音、播放、静音、重连和失败。按钮禁用、错误与恢复路径不能仅靠颜色表达。验证小屏、横竖屏/桌面、长姓名、长内容、键盘、安全区和较大文字；检查控制不遮住内容。

### 灵动岛与锁屏

- 保留已选定的小/中/大交互。中、大展开以真实语音波形为主，Reaction 和必要控制可见；方案用入口进入 H5 全文，不擅自恢复已经被取代的大段字幕布局。
- 波形来自真实输入或实际播放游标对应的输出能量；静音、无声、过期快照必须正确反映，不能用循环假波形表示“正在说”。沿用当前实现的节流与数据预算。
- 系统提醒请求、组件预览、模拟器截图、真实手机自动展开是四种不同证据。专注模式等系统行为要先核实，不能凭“中卡没出现”就改音频或接通逻辑。
- Action Button、静音、结束、返回当前通话和方案入口复用同一个通话 owner。Widget 结构、资源和新系统能力需要原生发版，不能承诺网页可任意热更灵动岛。当前选择及历史纠正见 [灵动岛记录](ios/ISLAND.md)。

### UI 验收方式

网页优先在 Codex 右侧内置浏览器实际打开并操作；iOS 用独立模拟器配合 `ios-simulator-browser` / `serve-sim` 展示真实画面。需要 Chrome 登录态或项目专用测试时再选对应工具。截图说明页面、版本、入口与动作；设计图、DOM 断言和预览组件不能替代实际用户路径。

## 5. 身份、会话与入口不可混用

- 群/DM 动态入口必须由服务端把实际账号与会话交给 Gateway 核验；浏览器参数不能自报 `callerId`、`sessionKey` 或权限。固定私有入口仍按原服务端映射，不被当前浏览器账号替换。
- 未确认身份的 Public/访客使用其受限能力和自己的上下文，不继承来源群历史或 Tianyi 的个人工具身份。语音对话已开放，不等于个人权限开放。
- 同群不同账号分别绑定；每次新拨号创建新的 `voiceSessionId`，原 Feishu session、已有 App 绑定和历史报告保持其原归属。
- 维护范围包括**所有可操作的老群、老 DM，以及新群、新 DM 的自动入口**；仅修改默认生成代码不会自动修复旧菜单和历史收藏。群菜单、DM 页签、平台覆盖链接、旧书签、内部账号、外部联系人、App 绑定需分别检查。
- 飞书内部免登与外部联系人原页卡片确认是不同路径。卡片确认成功、网页进入、App 保存、工具权限与真实音频分别验，不能用其中一步代表全部。
- 批量迁移先盘点与 dry-run，逐项备份、只改可确认属于自己的链接、原位保留菜单 ID/顺序和其他字段，写后回读并保证重跑幂等。重复同名、未知域名、跨账号/会话、权限不足应停止该项，不扩权限凑覆盖率。
- 232024 等权限拒绝、已解散会话、历史缺少 chat ID 分开统计。不得为“全部修复”群发消息探测会话，也不能把不可读取当作不存在或成功。

当前入口事实与验收见 [身份确认发布](releases/feishu-confirm-20261025/release.md) 和 [旧入口发布](releases/entry-release-20261026/release.md)。

## 6. 先 Candidate，再按影响范围上线

**是，功能或行为变化先完成隔离 Candidate 验证；但并不是每次都要部署共享 VLab。** 纯文档更新做事实、链接和 diff 检查即可，不需要部署服务或制造音频测试。

| 改动影响 | 必需的候选/集成范围 |
| --- | --- |
| Voice 内部 UI、Markdown、头像、音频播放、模型适配、使用既有权限接口的入口映射 | 隔离 Candidate，真实 HTTP/WebSocket/渲染路径及相称回归；涉及体验再做已授权真实音频 |
| Gateway/Worker、工具或身份权限、会话核心、共享配置/数据迁移、跨服务协议 | 独立候选先测；再按平台流程取得共享 VLab lease，验证实际集成产物与对应授权路径 |
| iOS 原生执行器、系统入口或固件 | 候选构建/协议与系统测试，加相应真机安装和体验验收；涉及平台时再加共享 VLab |
| 混合变更 | 分 PR、明确依赖/顺序/回滚；各部分按实际影响覆盖，最终验证组合 |

测试从复现问题和相邻回归开始，不用镜像实现的空测试凑数量。发布必需检查见下一节。四端共用策略修改必须覆盖 Web/iOS/StackChan/speaker 的搜索、任务、进度、插话、结果矩阵；协议适配还需设备端点回归。模型差异不能被四端矩阵掩盖。

共享 VLab 的源码分支测试、安装目录和 Gateway 真正加载的模块必须对应。此次入口修复曾发现 Candidate 覆盖的 `openclaw/node_modules` 并非实际 Feishu npm generation 路径：修正到真实加载文件后才做 installed-module 回归。以后先确认加载路径与 hash，不能拿同名文件或 overlay 测试冒充运行产物验收。

共享 VLab 按平台当前 `lab/README.md` / `lab/AGENT-QUICKSTART.md` 执行，先查状态与占用、获取 lease，保留其他工作和配置，完成后还原自己的临时改动并释放 lease。本地离线通过、共享集成通过、ALIGNED、生产运行正常、真人体验接受是不同结论。

### 音频稳定基线

build 32 / `af6c0da` 是用户明确保留的连续播放与正常打断回归基线，不表示它仍是最新分发包。音频、VPIO、队列、打断、分类器、事件解释和调度修改按 [稳定基线要求](ios/stable-baseline-build32.md) 比较轻声短句、回声、持续播放与完整打断；保留包和同条件数据，不放宽门槛来获得通过。build 39 的接受也不自动取消这份基线。

真机音频验收注意屏幕共享曾造成麦克风全零；有上传帧不等于有效收音。模拟器合成 PCM、模型文本 fixture、健康检查、手机上出现页面均不能证明实际听感。真实拨号、付费模型、原始录音和刷机按当前明确授权执行，不自动扩大范围。

## 7. 正式发布和回滚

### Voice 日常发布

1. 发布前更新用户可见 `lab/gpt-live-h5/changelog.mjs` 的正式 `VOICE_UPDATES`、`CHANGELOG.md` 与版本登记。Candidate 项不能混入正式历史；文档指南变更不伪装成新产品功能发布。
2. H5 修改后运行 `npm run build:ui`，从同一份源码生成网页、电视入口与 iOS 共用 H5 资源，检查生成差异并一并提交。只有原生壳适配修改时可单独运行 `npm run build:ios-shell`。特别核对 `ios/VVoice/Resources/H5Shell/native-h5.js`、`source-manifest.json` 和 `lab/gpt-live-h5/ios-shell-release.json`；漏交生成物会使源码、包与 CI 不一致。网页 bundle 以内容 hash 更新缓存地址，身份入口与 API 始终不缓存。
3. 通过相称测试以及发布必需检查：

   ```sh
   npm run check:ios-shell
   npm test
   npm run test:speaker-native
   python3 -m unittest discover -s tests -p 'release_fleet_test.py'
   ```

4. 按授权通过 PR 合入 `v-voice/main`，确认合入提交的 CI，通过后从干净的已合入源码打包并验证。未合入分支只能作 Candidate。README/文档提交与当前生产 commit 不必相同。
5. 用唯一发布入口 `scripts/release-fleet.py`，按 [统一发布流程](unified-release.md) 同时覆盖 web/iOS 与上海 devices。核对原服务身份、私有配置、Gateway 基线和活动工作，由原子 hold 保护通话/建连/后台交付；忙碌端记 pending 并等待，不强杀或只报完成的一端。
6. 两节点实际 commit、filesSha256、ready、hold 和 iOS UI revision 验证后，再检查正式 HTTPS 资源与浏览器用户路径；打开首页更新日志核对实际展示。相关真人/设备验收单列。
7. 更新 `docs/releases/<release>/` 与 `docs/releases/current.json`，保留旧 artifact、启动参数、私有环境和回滚回执。失败回滚同样要保护新版本已接入的通话，不删除绑定或业务数据。

### 只有平台改动才走平台发布

Voice 发布本身不重启 Gateway。平台改动单独按平台 PR、指定 dev 合入授权、共享 VLab、accept/promote、捕获归档/漂移检查、对齐与回滚流程执行。需要激活平台变更时使用规定的 `v-self-restart` 空闲保护与就绪验证；本次授权中的必要重启不重复询问。不能把一次平台重启授权扩展为以后日常 Voice 更新都重启 V。

生产平台只用 `ssh v` 的 Tailscale IPv6；别名失败先排查连接/身份，不回退公网。运行组件的 hash、配置、streams/workers 和实际链路都要核对；ALIGNED 只证明所比较产物对齐，不独立证明语音或工具功能可用。平台归档、tag 和 Voice 版本登记各记各的版本。

### 原生与固件单独登记

需要原生升级时，记录源码、build、签名 archive/IPA hash、安装回读、用户绑定保留和实际验收；测试包上传、Apple 处理、内部可测、外测审核、外测可安装分别记录。公开 TestFlight 链接存在不代表审核已过。固件同样记录具体设备版本与实体结果；只发布服务时不重装 App、不刷设备。

## 8. 最近几天形成这些规则的实际更新

以下是有日期的复盘，不是永远不变的“当前版本”。

| 时间 | 更新与经验 | 后续要坚持的规则/证据 |
| --- | --- | --- |
| 10/21 | 移动电话收音、恢复、自然接话与请求连续性 | [发布记录](releases/voice-mobile-turn-20261021/README.md)；浏览器可拨号与真实手机音频分验 |
| 10/22 | H5 页面复用、网页资源更新、字幕连续性与灵动岛整合 | [网页交付](ios/WEB-DELIVERY.md)、[字幕修复](ios/CAPTION-CONTINUITY.md)；一次更新要核对网页、生成包和已安装壳兼容 |
| 10/23 | 原生能力桥、自然查询接话、群/DM 通话与绑定 | [能力桥](ios/NATIVE-CAPABILITY-BRIDGE.md)、[原生运行发布](releases/voice-native-runtime-20261023/README.md)；内容/策略上移服务，硬件执行留原生 |
| 10/24 | build 32 稳定基线、四端行为统一、安静拨号与入口身份 | [基线](ios/stable-baseline-build32.md)、[共享终端](shared-terminal-behavior.md)、[入口发布](releases/unified-entry-20261024/acceptance.md)；不破坏打断，不为终端复制任务策略 |
| 10/25 | build 39、Public 与绑定体验；内外部飞书账号原页确认 | [build 39 登记](releases/ios-testflight39-20261025/release.json)、[确认发布](releases/feishu-confirm-20261025/release.md)；真人接受、外测审批与服务部署分别记 |
| 10/26 | 老群/DM 菜单、旧书签与新入口自动化闭环 | [入口发布](releases/entry-release-20261026/release.md)；421 群+56 DM 已核验，4 权限拒绝、1 已解散、13 历史用户缺 chat ID 保留例外 |

写本文时生产登记为 `entry-release-20261026`，Voice 双节点运行 `9ae49f5`，平台入口修复 #476 已激活并完成 VLab/V 对齐。最近原生登记为 build 39 已获 Tianyi 内测接受；10/25 最后核验仍等 Apple 外测审核，本文不重新声明审核实时状态。更新指南本身不部署服务，不重启 V，也不改变原生/固件版本。

## 9. V / Codex 接手与记忆维护

接手先读本指南和 current.json，再沿相关专题读实际源码、最新发布回执及未完成项。不要根据旧记忆里的候选标题推断今天的生产状态；遇到矛盾保留旧结论为历史，并补上带日期的纠正和证据。

每次交接使用以下短模板：

```text
目标与用户路径：
改动归属 / 为什么无需或需要平台、终端升级：
源码仓库、分支、准确 commit、PR：
Candidate 环境 / 产物与测试 / 真实模型、设备验收：
共享 VLab 是否需要、实际结果与 lease 清理：
已获授权与下一步动作：
生产两节点实际 commit/hash、iOS UI revision：
原生/固件实际安装版本及未验项：
首页日志 / 版本登记 / 回滚位置：
遗留问题、权限例外与复验条件：
```

GitHub 本文是完整流程的维护入口，`AGENTS.md` 和 README 指向它；记忆保存高信号规则、主文链接、日期与版本，避免多份长文各自漂移。用户授权记忆更新时，Codex 原生记忆只写规定的 ad_hoc 更新入口，Universal Memory 只写自己的 contributor namespace；V 更新自己的项目记忆和入口索引。同步消息必须拿到发送回执，V 是否已阅读/记入须另有回复或回读证据。

本次用户明确授权将指南放入 GitHub 和双方记忆；这项文档交接不授予未来任意生产发布、付费测试或对外消息权限。后续更新遵循当次人类授权及项目规则，不因“指南说可以”越过实际任务范围。

## 10. 2026 年 11 月补充：Claude Code 与 V 共用的更新方法

2026-11-26 起 V 也直接更新本仓库。以下是 11 月实际在用、和前面几节一起遵守的做法；Claude Code、Codex 和 V 按同一套来。

### 写一次，所有模型受益

- **一次更新、多处收益**（Tianyi，2026-12-06，取代此前“一个模型的补丁只给这个模型”的做法）：产品功能通过共用代码和 traits 同时给在用的四个模型：SeedRealtime、Gemini 4 Live、SeedDuplex、GPT Live 1.1。例如任务和结果的判定（不抢报、不复述）、作图诚实与作图参数、Gateway 慢时的作图、讲解与高亮、说话风格。不要因为某个模型“稳定”就把它排除在新功能之外。
- 只有用来补某个模型自身短板的机制，才用 trait 按模型开关，例如 Seed 的回声保护放宽、下行限速、页面重拨、自带打断（`selfInterrupts`）、能不能看相机（`directVision`）。写 trait 时在 `capabilities.mjs` 注明它属于哪一类：产品功能默认四个模型都开；补短板的只开有这个短板的模型。
- Grok 已弃用，不再为它开发新功能，并会从模型菜单和代码里移除。在移除之前，Grok 保持现状，不用为它补新功能。
- 每个模型在发布前都要过第“标准：只能比线上更好”小节的检查。这是门槛，不是把某个模型排除在外的理由：哪个模型在候选上比线上差，就先修到不差再一起发布。
- 豆包、GPT Live、Grok 之间的差别写在模型能力表里（`lab/realtime-direct-tools/capabilities.mjs` 的 `MODEL_TRAITS`），不要在代码里新增 `model==='…'` 判断；有测试把关，只有连接、声音、人设这类确实属于单个模型的地方才按名字区分。说明见 [模型能力层](model-capabilities.md)。
- 工具“什么时候用”只写一份：选工具规则在 `toolChoicePolicy`，豆包和 Grok 从指令读，GPT Live 的路由从 `routerNotes` 读同一段；工具简介在 `TOOL_BRIEFS`。新加工具要么写简介，要么列进 `UNBRIEFED`。
- 靠模型判断，不加关键词规则；提示词不替 V 规定台词。

### 标准：只能比线上更好

- 行为改动的验收标准是“不比线上差”。同一组输入，候选和线上各跑一遍，对比数字，而不是只看候选自己通过。
- 提示词：改动若声称不影响某个模型，就把新旧代码各模型、各场景的指令逐字比对（只去掉时间戳），全部相同才算。
- 路由：`scripts/candidate/router-eval.mjs` 用编造的句子（`router-cases.json`）同时跑线上和候选的真实路由模型，结果不比线上差才能合入；密钥从运行中服务的环境读取，不打印。
- 通话体验：在 V 上用无头浏览器和合成麦克风拨候选页面，同样几通电话分别打线上代码和候选代码，按审计日志对比第一声、调用工具、结果到达和正文开讲的毫秒数，以及说了什么、画面怎么跟。合成通话只说明服务链路，不等于真手机或真人听感；报告里分开写。
- 默认关闭的实验开关可以先进主线，但达不到标准就撤掉，并在相关文档写下“试过、为什么放弃”。例：11 月让所有模型用自己的话讲讲稿（`VOICE_LESSON_RETELL`），画面逐句跟随丢失、开讲变慢，已撤回，经验写在模型能力层文档。

### 候选环境

- 候选是 V 上独立的临时服务单元，不碰线上服务和 Gateway。停掉临时单元前先保存 `systemctl cat` 的内容，因为一停单元定义就没了。
- 换候选代码：从已提交的源码 `npm run package`，用 vrelay 传到 V，用发布工具的 `verify_artifact` 校验，再整目录替换；旧目录留作回滚。
- 候选链接只发给用户本人，不写进提交、PR 或文档。

### 合成测试 Candidate

脚本拨的电话（合成语音、假摄像头、批量 A/B）只能拨**合成测试 Candidate**；验收 Candidate 只给 Tianyi 本人拨，脚本永远不拨，生产入口也不拨。

- 启动：`start-relay-candidate.py --synthetic`（`start-gpt-live-11.py` / `start-board.py` 同样有 `--synthetic`，`deploy-*.sh` 用 `SYNTHETIC=1`）。服务以 `VOICE_SYNTHETIC=1` 运行，只绑定生产的「接电话」群（`VOICE_PERSONAL_GROUP_CHAT_ID`，即 `GPT_LIVE_PERSONAL_SESSION_KEY` 那个群）；入口文件、设备、飞书登录、Public 入口一律去掉，配了就拒绝启动。首页顶部显示「合成测试 · 只连接电话群」，`release.json` 带 `synthetic: true` 和 `syntheticSession`（会话 key 的 sha256，不含原始 ID），候选目录有 `synthetic.json` 标记。`start-location-https.py` 的冻结源码早于此模式，不能做合成测试。
- 服务端唯一关口是 `lib/synthetic-gateway.mjs`：每个 Gateway RPC 的 sessionKey、发送目标（send、message 卡片、task.*、chat.history 等）都必须是这个群，否则拒绝并记 `synthetic.target-refused`；`tools.invoke` 只放行只读工具（搜索、抓取、记忆、日历读、飞书只读 argv）和发到本群的卡片，日历写、发给别人或别的群、文档写、exec、process 拒绝并记 `synthetic.tool-refused`；其他 Gateway 方法默认拒绝（`synthetic.rpc-refused`），包括 GPT Live One 的原生 talk 通道。付费的 makaron 媒体 CLI 只有 `--synthetic-media` 才开。
- 后台 V 是真的，在这个群里执行，但它在平台侧拥有 Tianyi 的全部工具，语音仓库管不住：委派的问题末尾会附上「合成测试：只在本群回复；不要写日历…只说明会做什么，不执行」。这是提示层面的**软约束**，不是强制；要完全不碰后台，用 `--env VOICE_SYNTHETIC_BACKEND=dry-run`（模拟结果）。
- 拨号前必须过 `scripts/candidate/synthetic-guard.mjs`（`--entry-file` / `--entry-env`）：它读候选页面里的 release，只有 `synthetic: true` 且 `syntheticSession` 等于接电话群时才放行，生产域名和非 `*.trycloudflare.com/voice/` 一律拒绝。现有拨号脚本（`app-media-eval.mjs`、`uplink-lag-eval.mjs`、`proactive-digits-eval.cjs`、`frame-detail-eval.cjs`、`board-bench`）已接入；新脚本同样先调用它。

### 提交、PR 和公开仓库

- 每件事一个分支、一个 PR；PR 说明写清动机、改了什么、怎么验的（单测 / 候选合成通话 / 真机）和还没验的。
- 本仓库公开：提交、PR、文档、测试样例里只用编造的例子，不放主机地址、密钥、设备标识、个人信息或真实通话内容。提交前检查暂存区里没有密钥。
- 合入要等 CI 通过；发布从合入后的干净源码打包。

### 发布

- 按第 7 节和 [统一发布流程](unified-release.md) 走；私有 inventory 里网页节点用 `vrelay`，设备节点用 `vrelay-link`（设备节点不装 vrelay）。
- 同一批发布要带上首页 `changelog.mjs` 和 `CHANGELOG.md` 的条目；改了首页日志要跑 `npm run build:ui` 和 `npm run build:tv`，提交生成的打包文件。
- 发布后提交 `docs/releases/<release>/release.json` 并更新 `current.json`，单独开一个 PR。
- 发布不重启 Gateway；需要重启必须先问用户。

## 11. 2026 年 12 月补充：网页和 App 一套行为，接新模型的清单

### 网页和 App 一套行为

- App 的通话界面就是共用 H5 页面（WKWebView），服务端发布的页面包在 App 空闲、前台时更新，通话中不换。网页界面改了，App 不用重新打包。
- 声音、麦克风、连接、灵动岛、锁屏、Siri 是原生的。服务端事件给 App 时，先由 `lab/realtime-direct-tools/native-runtime.mjs` 翻译成指令，`NativeRuntime.swift` 校验后执行。网页目前还在 `app.js` / `relay-audio.mjs` 里自己解释同样的事件；之后让网页也改用这套指令，只留一份解释。
- 给 App 加网页已有的行为：在服务端共用层实现，在 `native-runtime.mjs` 加指令，再写 Swift 执行。**不要写只属于 App 的产品逻辑**，也不要在 Swift 里按模型名或中文关键词分支。
- 新指令必须走 `nativeFeatures` 声明（见 [终端媒体](terminal-media.md)）：旧 App 遇到不认识的指令会拒掉整帧，旧服务端会拒掉不认识的拨号参数。`/status` 列出服务端提供的项，App 只回报其中自己认识的，服务端只给声明过的 App 发新指令。运行规则里多出的字段（例如 `playback.speechYield`）旧 App 会忽略，可以直接加。
- 先发服务端，再发 App。服务端上线不影响已安装的 App；新 App 打包只是加执行。
- 用哪个模型：网页每次加载、App 页面每次加载（空闲时）都从服务端默认模型开始，规则同一份（`model-options.mjs`）；当次在菜单里改选的保留到页面下次加载。App 页面经 `/api/page/default-model` 取默认（`ios/H5/default-model.mjs`），灵动岛、操作按钮、控制中心、Siri 拨号用的是 App 当前选中的模型，所以跟着一起变。改默认只改服务端 `VOICE_DEFAULT_MODEL`，不用发 App。
- 改了行为，不要放宽已有断言：老规则保留原测试（必要时在测试里显式设成老规则），新规则另加测试（见 `docs/ios/stable-baseline-build32.md`）。
- App 测试用的假服务（`ios/scripts/fixture-server.mjs`）要和真实服务端一致。曾经它对已有通话一律回 409，掩盖了“App 重连前先挂断旧通话、讲解板和 V 最后几句都丢”的问题。
- 真机验收先确认测的是哪一端：候选审计里 `call.entry` 的 `terminal` 是 `web` 还是 `ios`。绑定 App 要先在 Safari 打开链接，测试很容易不知不觉在网页上打了电话。

### 接新模型的清单

目标是：一个新模型 = 一个连接适配 + 一条能力声明，四端自动用上，通常不用发 App。

0. **先找同一家协议已有的适配，能复用就复用，不要重写一个**。同一厂商的新模型（例如同一套事件协议的新版本，或旧模型加上画面）用已有适配加一个 profile：地址、模型 id、音色这些差别放在 profile 里，行为差别写进 `MODEL_TRAITS`。新写的适配要把打断、回声、讲解、断线重连都重做一遍，而且通常做得比已有的差。教训：11 月底 SeedRealtime 单独写了 `seedrealtime-provider.mjs`，前后修了两天讲解还是不稳；12/06 改用 SeedDuplex 的适配（`seeduplex-realtime-provider.mjs` 的 `SEED_REALTIME_PROFILE`）加画面帧，验收一次通过。只有协议真的不同（例如 GPT Live 的 WebRTC、Gemini、Grok）才写新适配。动手之前先用协议探针（`scripts/candidate/seed-protocol-probe.mjs` 这一类）对照两边的事件，把结论写进 PR。
1. **连接适配**：放在 `lab/realtime-direct-tools/`，负责连接、音频格式和事件，输出共用的事件：文字、来电者实时字幕（`input.caption`）、音频、`audio.clear`、工具调用、`reply.sync`。
2. **能力声明**：在 `capabilities.mjs` 的 `MODEL_TRAITS` 加一条。差别都写在这里，不写 `model==='…'`。常用字段：
   - `tools`（自己调工具还是交给后台）、`explains`（讲稿还是自己讲）、`hostToolSpeech`、`typedTurns`、`typedInput`、`compactResults`；
   - `nativeDuplex` / `providerTurnEvents`：决定是不是“辅助播放”，也就决定了来电者开口时网页和 App 是否都压低 V；
   - `directVision`（模型自己看相机画面和照片）、`shortToolCalls`、`selfInterrupts`；
   - `redial`（`link-loss` 或 `any`）：断线后要接着说，适配还要提供 `lastWords()`。
   - 没写的模型按 `PLAIN` 处理。
3. **工具说明只写一份**：`toolChoicePolicy` 和 `TOOL_BRIEFS`；新工具写简介或列进 `UNBRIEFED`。
4. **状态里的模型条目**：App 只从 `/status` 的 `models`（`id`、`label`、`nativeTransport`）知道有哪些模型。走 relay 的模型 App 不用改；新的传输方式（像 GPT Live 的 WebRTC）才需要原生版本。App 内置的备用模型列表只在 `/status` 还没回来时显示，不能当作模型清单。
5. **什么时候要发 App**：只有新指令或新传输。新指令按上一节走 `nativeFeatures`，并用 `ios/scripts/runtime-contract-fixture.mjs` 重新生成 `ios/Fixtures/native-runtime-v1.json`。

验收按第 10 节“只能比线上更好”：

- 合成输入：候选和线上跑同一组，对比第一声、工具耗时、喊停多久停下等数字；声称不影响的模型，指令逐字比对；路由评测不低于线上；`session.test.mjs` 的四端矩阵通过。
- 真机网页和 App 各测一遍（先看 `terminal`）。至少过一遍：喊停和继续、旁边有人说话不打断、压低音量、实时字幕、飞行模式几秒后接回、开相机作图、出图后接着要视频。
- 新功能四个模型一起上（见第 10 节“写一次，所有模型受益”）。每个模型都要和线上 A/B，至少对比来电者的话被接住的比例、第一声和掉线；哪个模型比线上差，就先修好再发布，不能用 trait 把它排除在外。只有补某个模型自身短板的机制才按模型开关。

还缺的结构：网页改用 `native-runtime` 指令（只留一份解释）；一套新适配必须通过、网页和 App 连接方式各跑一遍的统一测试；断线重连在两端都可测、与模型无关。
