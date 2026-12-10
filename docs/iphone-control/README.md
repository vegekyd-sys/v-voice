# V 控制本人 iPhone

2026-12-06（上海时间），12-07 改为 V 的工具。方案页：<https://claude.ai/artifact/KbrPwpWwHfPQAPGBFEKqa9>（私有）。

## 结论

**12-06 晚改了方向（Tianyi）。** 手机上的事交给手机上 Poki 自己的智能体去做，把它当成一个 Worker。语音 V 只用一句话把任务交出去，结果回来再告诉用户，所以语音模型的负担很轻。后台 V 另外拿到 Poki 原样的 look/do，再加上同一个交接入口；这套工具接进 OpenClaw、在 VLab 测，由 Monitor 安排。

先前的做法是 V 上跑一个快模型（DeepSeek flash），逐屏驱动 Poki 的 look/do。首次真机测试（放周杰伦，3 次）全部失败，而且这个做法本身上限就低：模型弱，最多 6 步，没有技能和记忆。这套已经删掉。

**12-07 再改（Tianyi）：手机是 V 的工具，Voice 是调用方，和地图一样。** relay、Poki 的任务队列和互斥锁都从 Voice 进程搬到了 V 上一个独立服务 v-iphone，节点上挂 MCP server `iphone`，Gateway 里的工具是 `iphone_look` / `iphone_do` / `iphone_skills` / `iphone_ask_poki`（平台仓库 `apps/v-iphone`，接口以它的 README「Voice 的接口」为准）。手机拨入的公网入口指向这个服务。以后更新手机工具不用重启 Gateway，也不用发 Voice。Voice 进程里只留调用方：`iphone_task` 经 `tools.invoke` 调 `iphone_ask_poki`。发消息、付款、删除之前，Poki 会在手机上请本人确认。

## 现状（12-05 Codex 联动）

上次的链路：

```
飞书 / 语音 → V（新加坡）→ OpenClaw 插件 → SSH 反向隧道 → Mac（上海）→ Poki Setup CLI → USB/Wi-Fi → 手机上的 Poki → testmanagerd
```

真机验收记录里只有两个总时长：

- 打开计算器并读回：3.2 s；
- 从飞书一句话到进入微信视频号：13.5 s。

没有分段数据。按调用结构看，时间花在这几处：

- **跨境加 Mac。** 每个 Poki 调用都要走一次 V→SSH→Mac→CLI→手机。
- **逐次连接检查。** 每个调用前都先问一次 `connection`，调用次数因此翻倍。
- **重复读屏。** `do` 执行完已经会读屏，插件又额外调一次 `look`。打开计算器因此是 3 次串行调用、2 次读屏。
- **多步任务。** 视频号流程是 6–8 次 Poki 调用；按 Poki 文档，每次读屏约 1–1.5 s。

另外，`poki_wechat_channels` 是按“发现 / 视频号 / 推荐”这些字写死的点按流程，违反“不准硬编码”的规则，本方案不沿用。

## 工具

**语音模型：一个工具 `iphone_task`**（`lib/iphone/tools.mjs`），参数只有 `task`：用一句完整的话说清要在手机上做什么。只在本人已识别的个人通话（`ownerMedia`）里，而且服务设了 `VOICE_IPHONE_TOOL=1`（V 的 Gateway 已有 `iphone_ask_poki`）时才声明；访客、actor-scoped 和公开通话都没有。节点工具守卫把 Voice 的 `tools.invoke` 直调当成操作员调用，不按 sessionKey 认本人，所以「只给本人」由 Voice 这一侧守住；Public 访客会话守卫一律拒绝。

- **四个模型都能用。** SeedDuplex、SeedRealtime、Gemini 4 Live 共用 `session.mjs` 的同一张工具表和同一段手机路由说明（`IPHONE_ROUTING`）。SeedRealtime 的参数要在约 1 s 内发完，所以它的 task 限 80 字（`shortToolCalls`）。GPT Live 1.1 靠委派：`TOOL_BRIEFS` 里有一行「手机」，它的路由器在有手机的通话里能选 `iphone_task`。
- **交出去就回话。** 这次调用走后台任务那条路：工具马上回 `working`，V 只说一句已经交给手机；Poki 做完后，结果按后台结果的方式念出来，同样会显示在屏幕上。做的过程中，通话页的任务提示会显示「手机：已交给手机上的 Poki（已做 N 步）」「手机：有一步在等你在手机上确认…」。
- **对比方法。** `scripts/candidate/routing-eval.mjs` 用 `ROUTING_MODEL` 切换模型，`ROUTING_IPHONE=1` 接一台只记录的替身手机；`scripts/candidate/router-eval.mjs` 用 `ROUTER_IPHONE=1`。手机用例都是编造的：`routing-cases-iphone.json`、`router-cases-iphone.json`。

**调用方**（`lib/iphone/worker.mjs`）的做法，接口见平台 `apps/v-iphone/README.md`「Voice 的接口」：

1. 用这通电话自己的 `agentId` / `sessionKey` 经 Gateway `tools.invoke` 调 `iphone_ask_poki {task, holder:"voice", details:true}`，读 `output.details.structuredContent`。v-iphone 服务马上回 `working` 和 `taskId`，或者直接回 `busy` / `offline`。Poki 在手机上用自己的智能体做：用本人配的模型、存过的技能、操作确认。
2. 之后每 2 秒用 `{check:true, taskId}` 问一次状态。check 只读服务里已有的状态，不调手机、不占锁；服务自己每 5 秒读一次 Poki 的 `status`。一件事最多跟约 5 分钟（服务到 5 分钟回 `still_working`）。
3. **真实进度。** 只有状态切换才是新阶段，交给通话的 `toolStage`：「已交给手机上的 Poki」「有一步在等你在手机上确认，确认前 Poki 不会继续」（`approvalWaiting`，`approvalId` 变了算新的一次）「那一步的确认已经处理了」。新阶段会请写话模型看一眼事实，由它决定说不说、用自己的一句话说，不念固定话术。`steps` 增加只算这一阶段里多做了一步，作为 `detail`（「已做 N 步」）：页面显示，写话模型在按时间提问时（8/20/45/90 秒…）拿到它，但不会因为一步就开口。进度里只有 id 和计数，没有步骤内容和确认摘要（可能含正在输入的文字）。Poki 默认等确认 115 秒，等不到就回 not done；12-06 真机测试中，微信那件事 144 秒后 not done，当时没人提醒本人去看手机。
4. 内容只在结果出来后的 `text` 里，原样交还给 V。
5. **Gateway 卡住**（以前出现过 50–90 s）时，check 失败只算「暂时拿不到」，接着问，任务在 v-iphone 服务里照常跑；交出那一下就没收到回答时记 `unknown`（可能已经开始，不重试）。
6. **放弃。** 任务被取消或通话结束时发 `{cancel:true, taskId}`，手机马上让给文字 V；Poki 在手机上做到哪儿不会撤销。

**结果状态：** `done` 是做完了，把结果告诉用户；`not_done` 和 `failed` 如实转述原因；`busy` 表示手机被占着（文字 V 在用，或上一件还没完）；`offline` 表示 Poki 没有连到 V；`unavailable` 表示 Poki 没有开 ask_poki 或没有设置模型，会告诉用户去哪里打开；`lost` 表示结果没拿到（连接换过、中途断线或服务重启过），手机上可能已经做了，不重试；`unknown` 表示交出时没收到回答；`still_working` 表示 5 分钟还没做完；`cancelled` 表示放弃了。

**后台 V 能用的工具。** 后台 V 在通话内外都直接从 Gateway 拿到 `iphone_look` / `iphone_do` / `iphone_skills` / `iphone_ask_poki`（节点 MCP，守卫只给本人），不再经 Voice 的 device-request 租约转发。

**手机上要做的设置。** `ask_poki` 在 Poki 0.5.2 里默认是关的：

1. 在 Poki 的「设置 › 高级 › 调试 › 测试选项」里，在「智能体」一栏打开「ask_poki 工具」，下次启动 Poki 才生效。
2. 在 Poki 里设置好它自己的模型，比如用 ChatGPT 登录或填一个 API key。

Poki 做事时，屏幕内容会发给这个模型服务商。

**计时。** 每件事记一条 `iphone.task`（`VOICE_IPHONE_LOG_DIR`），只记状态、总耗时、交出耗时、check 次数和失败次数，以及步数、第一步开始的时间、确认次数和等确认的时间，不记任务内容、回答，也不记屏幕。通话审计里，这个工具的参数只记字数，结果只记状态。

## 风险操作

发消息、付款、删除、打电话、输密码之前，Poki 会在手机上请本人批准（实时活动或通知）。V 不绕过这一步，也不替用户点批准。只在电话里说一句「发吧」不算数，要在手机上点。

## 连接方式

手机经 Poki 的 relay 协议拨入 V 上的 v-iphone 服务：Ed25519 签名的 hello、connector 哈希、每次连接现签 nonce、连接器文件热加载、只转发 `/v1/<label>/connect`。这些连同公网入口方案、在手机上连 Poki 的步骤，都在平台 `apps/v-iphone/README.md`，Voice 这边不再有 relay、连接器文件或 relay 主机名。

| 环境变量（Voice） | 作用 |
| --- | --- |
| `VOICE_IPHONE_TOOL` | `1` 时本人通话声明 `iphone_task`；V 的 Gateway 要先有 `iphone_ask_poki` |
| `VOICE_IPHONE_LOG_DIR` | 计时日志（只有耗时）目录，不设时用通话记录目录 |

## 路线图

1. **阶段 1（本 PR）：语音 V 把任务交给手机上的 Poki，不装新包。** 12-07 起 Voice 只是调用方，手机这一侧在平台 `apps/v-iphone`。 需要 Tianyi 做四件事：
   - 在 Poki 设置里填一次 relay 地址；
   - 添加 V 为连接器；
   - 打开 ask_poki，并设置 Poki 的模型；
   - 允许在真机上实测。

   入口域名的配置需要和 Monitor 协调。
2. **阶段 2：V Voice 原生快路径（build 60+，安装前先问）。**
   - App 声明 `iphone.*` 能力；
   - V Voice 在前台时用链接直接打开 App；
   - 接入 MusicKit 和系统短信面板；
   - 用 `AVAudioSession.isOtherAudioPlaying` 作为“已在播放”的证据；
   - 在灵动岛加确认按钮。
3. **阶段 3：后台 V 在通话外（飞书）也能用。** 12-07 起即平台 `apps/v-iphone`（节点 MCP，和地图同一做法，节点工具守卫已合入 dev，更新不用重启 Gateway）。以下为原计划： OpenClaw 工具插件提供 Poki 的 look/do 和 ask_poki，只开放给已确认的本人。新的或难的手机任务由后台 V 自己用 look/do 做，做成后存成 Poki 的技能，以后交给 Poki 一步重放。这个阶段由 Monitor 安排，在 VLab 测。这是平台 PR，由 Monitor 把关；需要重启 Gateway 时先问 Tianyi。Monitor 12-06 给出的平台注意事项：
   - **身份**：照抄 V Browser 插件的做法，按发起人过滤设备，只给发起人自己的设备。`/vcc` 回环路径不带 requesterSenderId，桌面接管插件是靠 owner 兜底才跑通的。worker、vcodex、vds、vcc 四个 harness 都要实测，不能只测一个。
   - **参数**：用显式参数，不要靠 before_tool_call hook 改写参数。Codex 的 PreToolUse 会拦下这种 hook。
   - **配置**：插件要同时写进主 openclaw.json 和 worker 子进程读的 `experiments/agent-worker-isolation-v1/worker-openclaw.json`。只改主配置的话，worker 回合里看不到这个工具。
   - **上线**：不要在运行中的 Gateway 上写 plugins.* 配置，插件代码在 9.1 上也不能热换。用 `v-self-restart --while-stopped`：先在副本上准备好配置，停机后一次替换，重启时间由 Monitor 按重启守则安排。
   - **工具描述预算**：/neon 的工具声明预算约 5 万字符，现在已经压在线内，新增工具的描述要尽量短。另外，agy 自带的 shell 不经过 OpenClaw 的审批和 hook，这个缺口还没补。
   - **顺序**：先在 VLab 验证（candidate 或拿 lease 用共享 VLab）→ Tianyi 明确批准后合入 dev → 用插件自己的安装脚本装到 V → 最后跑 align（插件属于 sidecar，要在 align 之前装好）。
   - **旧路径**：以前的“Mac 的 iPhone 镜像 + MacBook Pro 的 computer 工具”（见记忆 iphone-via-mac-mirroring）要么留作兜底，要么明确废弃，在阶段 3 决定。
4. **阶段 4：把 Poki 并入 App，改名为 V standalone。**
   - 按这个顺序搬进 App：PokiCore（读屏、点按、技能）、启动器、回环 VPN。
   - 保留 bundle id，只改显示名，这样绑定、Action Button、小组件都不受影响。
   - Siri 短语改成固定的“和 V 通话”。
   - 开发者自动化接口多半过不了 TestFlight 检查（待核实），所以可能要分成两条分发渠道。
   - Poki 是 AGPL-3.0-only，编进 App 前要和作者确认授权。

## 已验证与未验证

**首次真机测试（12-06，旧做法）：** 用 SeedRealtime 说「用手机放一首周杰伦的歌」，3 次全部报失败。第 1 次是冷启动用了 15.5 s，Poki 回来的结果里没有屏幕，被误判成没打开；第 2、3 次是快模型没给出能执行的动作。旧做法因此换掉。

**已验证（合成测试）：**

- `tests/iphone-control.test.mjs`：假 Gateway 后面放一个按接口回答的假 v-iphone 服务。覆盖：用通话自己的 agentId/sessionKey、`holder:"voice"` 交出并 check 到出结果；只有等确认及其结束是新阶段，步数只是计数；busy/offline 立刻回且不轮询；unavailable 说明怎么打开；not_done/failed 带原因，lost/still_working 不当成功；Gateway 卡住时 check 失败接着问、交出没回答记 unknown、守卫拒绝记 failed；放弃时发 cancel；记录里没有任务和回答。
- `lab/realtime-direct-tools/session.test.mjs`：只有本人通话会声明 `iphone_task`；它经这通电话的 Gateway 调 `iphone_ask_poki`；工具马上回 working，阶段（含等确认）经 `toolStage` 作为事实交给写话模型，不原样念出；结果回来后再交给 V；审计日志里没有任务、阶段和回答。
- 手机一侧（relay、队列、锁、cancel 释放手机）的测试在平台 `apps/v-iphone`。

**未验证：**

- 经 Gateway 和 v-iphone 服务的端到端（VLab 假手机由平台会话在测）；
- 真机上 ask_poki 的速度和成功率（要先开 ask_poki 并设置 Poki 的模型，手机的服务地址改指 v-iphone）；
- 入口域名的部署。

以上都不能说成真机验收。
