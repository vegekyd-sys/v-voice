# V 控制本人 iPhone

2026-12-06（上海时间）。方案页：<https://claude.ai/artifact/KbrPwpWwHfPQAPGBFEKqa9>（私有）。

## 结论

**12-06 晚改了方向（Tianyi）。** 手机上的事交给手机上 Poki 自己的智能体去做，把它当成一个 Worker。语音 V 只用一句话把任务交出去，结果回来再告诉用户，所以语音模型的负担很轻。后台 V 另外拿到 Poki 原样的 look/do，再加上同一个交接入口；这套工具接进 OpenClaw、在 VLab 测，由 Monitor 安排。

先前的做法是 V 上跑一个快模型（DeepSeek flash），逐屏驱动 Poki 的 look/do。首次真机测试（放周杰伦，3 次）全部失败，而且这个做法本身上限就低：模型弱，最多 6 步，没有技能和记忆。这套已经删掉。

V 仍然自己充当 Poki 的 relay，手机直接连到 V，不经过 Mac。发消息、付款、删除之前，Poki 会在手机上请本人确认。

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

**语音模型：一个工具 `iphone_task`**（`lib/iphone/tools.mjs`），参数只有 `task`：用一句完整的话说清要在手机上做什么。只在本人已识别的个人通话（`ownerMedia`）里，而且连接器文件里有本人的手机时才声明；访客、actor-scoped 和公开通话都没有。

- **四个模型都能用。** SeedDuplex、SeedRealtime、Gemini 4 Live 共用 `session.mjs` 的同一张工具表和同一段手机路由说明（`IPHONE_ROUTING`）。SeedRealtime 的参数要在约 1 s 内发完，所以它的 task 限 80 字（`shortToolCalls`）。GPT Live 1.1 靠委派：`TOOL_BRIEFS` 里有一行「手机」，它的路由器在有手机的通话里能选 `iphone_task`。
- **交出去就回话。** 这次调用走后台任务那条路：工具马上回 `working`，V 只说一句已经交给手机；Poki 做完后，结果按后台结果的方式念出来，同样会显示在屏幕上。做的过程中，通话页的任务提示会显示「手机：已交给手机上的 Poki（已做 N 步）」「手机：有一步在等你在手机上确认…」。
- **对比方法。** `scripts/candidate/routing-eval.mjs` 用 `ROUTING_MODEL` 切换模型，`ROUTING_IPHONE=1` 接一台只记录的替身手机；`scripts/candidate/router-eval.mjs` 用 `ROUTER_IPHONE=1`。手机用例都是编造的：`routing-cases-iphone.json`、`router-cases-iphone.json`。

**Worker**（`lib/iphone/worker.mjs`）的做法：

1. 经 relay 调用 Poki 的 `ask_poki {task}`。Poki 用自己的智能体在手机上做：用本人配的模型、存过的技能、操作确认，必要时用手机上的小模型做判断。
2. 超过 relay 的等待时间时，Poki 会先回 `working:`，Worker 就在同一个 MCP 会话里用 `{check: true}` 继续等结果，一件事最多跟 5 分钟。
3. **真实进度。** 交接期间，Worker 每 5 秒读一次 Poki 的 `status`（只读，不占 Poki 一次一个调用的闸门）。只有状态切换才是新阶段，交给通话的 `toolStage`：「已交给手机上的 Poki」「有一步在等你在手机上确认，确认前 Poki 不会继续」「那一步的确认已经处理了」。新阶段会请写话模型看一眼事实，由它决定说不说、用自己的一句话说，不念固定话术。`running:` 换了只算这一阶段里多做了一步，作为 `detail`（「已做 N 步」）：页面显示，写话模型在按时间提问时（8/20/45/90 秒…）拿到它，但不会因为一步就开口。阶段里不带这一步做了什么或确认的内容（可能含正在输入的文字）。Poki 默认等确认 115 秒，等不到就回 not done；12-06 真机测试中，微信那件事 144 秒后 not done，当时没人提醒本人去看手机。
4. 只按结构读 Poki 的回答：`result: done|not done: 摘要`、紧跟其后的答案行、`Poki said:`、`error:`。读出来的内容原样交还给 V。

**结果状态：** `done` 是做完了，把结果告诉用户；`not_done` 和 `failed` 如实转述原因；`busy` 表示 Poki 正在做别的事；`offline` 表示 Poki 没有连到 V；`unavailable` 表示 Poki 没有开 ask_poki 或没有设置模型，会告诉用户去哪里打开；`unknown` 表示连接中途断了，这件事可能已经做了，不重试；`still_working` 表示 5 分钟还没做完。

**后台 V 能用的操作。** 通话中经已有的 `/internal/device-request` 租约使用：`iphone.look`、`iphone.do`（必须带 intent），以及 `iphone.ask {task}` / `iphone.ask {check:true}`，后者就是同一个交接入口。用法写在 `skills/device-use/SKILL.md`。通话外、飞书里的后台 V，由 Monitor 做成 OpenClaw 工具（见路线图第 3 条）。

**手机上要做的设置。** `ask_poki` 在 Poki 0.5.2 里默认是关的：

1. 在 Poki 的「设置 › 高级 › 调试 › 测试选项」里，在「智能体」一栏打开「ask_poki 工具」，下次启动 Poki 才生效。
2. 在 Poki 里设置好它自己的模型，比如用 ChatGPT 登录或填一个 API key。

Poki 做事时，屏幕内容会发给这个模型服务商。

**计时。** 每件事记一条 `iphone.task`，只记状态、总耗时、relay 调用次数和等待次数，以及读状态的次数、步数、第一步开始的时间、确认次数和等确认的时间，不记任务内容、回答，也不记屏幕。通话审计里，这个工具的参数只记字数，结果只记状态。

## 风险操作

发消息、付款、删除、打电话、输密码之前，Poki 会在手机上请本人批准（实时活动或通知）。V 不绕过这一步，也不替用户点批准。只在电话里说一句「发吧」不算数，要在手机上点。

## 连接方式

Poki 自带 relay 协议（`docs/ios-core.md` §1，见 Poki 仓库）：手机主动建立 WebSocket 连接，用 Ed25519 签名的 hello 自报身份，并带上 connector secret 的哈希。这里由 V 自己充当 relay（`lib/iphone/poki-relay.mjs`）：

- 只接受私有配置里的 label，并且要求 hello 里的 access 列表包含 V 这个 connector 的哈希；
- secret 只放在私有配置里，不出现在其他地方；
- Poki 要求 relay 在自己域名的根路径（`/v1/<label>/connect`），所以只在 relay 主机名上提供服务：`VOICE_IPHONE_RELAY_HOST`，不设时取服务自己的公开地址（候选就是它的 quick tunnel 主机）。
- 连接器文件会重新读取（最多每秒检查一次）：手机加进文件后，下一次拨入就能连上，不用重启；从文件里删掉的手机会被断开。文件里没有手机（或文件还不存在）时 relay 是关着的：`/v1/` 路径完全不接管，和没有 relay 的服务一样。把本人的手机写进文件就打开，删掉就关上，都不用重启；电话里的 iphone_task 也要等文件里有本人的手机才会提供。

| 环境变量 | 作用 |
| --- | --- |
| `VOICE_IPHONE_CONNECTOR_FILE` | 私有 JSON（600）：`{"phones":[{"owner":"tianyi","label":"…","secretHash":"…"}]}`，由 `scripts/iphone-connector-entry.mjs` 从 Poki 显示的连接器 URL 换算得到，不存密钥本身 |
| `VOICE_IPHONE_RELAY_HOST` | 手机拨入的主机名；反向代理把这个主机的 `/v1/` 转发到 Voice 服务。不设时用 `RTC_H5_PUBLIC_ORIGIN` 的主机 |
| `VOICE_IPHONE_BACKEND_TOKEN_FILE` | 私有令牌文件（600，至少 32 字符）。有它才开 `POST /internal/iphone-request`：通话外的后台 V（OpenClaw 的 v-iphone 插件）经这里用 `iphone.look`/`iphone.do`/`iphone.ask`/`iphone.skills`/`iphone.status`。`iphone.skills` 只放行 list/show/save/edit/forget（export/import、remember/write_page 不开）；`iphone.do` 可以不带动作只 `finish`。后台使用期间（最后一次调用后 2 分钟内，或直到带 finish 的 do）语音交给 Poki 的任务回 busy，语音任务进行中后台也回 busy：同一台手机、同一个 Poki 会话，交错会互相干扰，存技能也会混进别人的步骤。只接受本机回环、回环 Host、不带代理头和 Origin 的请求；谁能用手机由插件按发起人判断（只限本人）。见 `lib/iphone/backend-entry.mjs` |
| `VOICE_IPHONE_LOG_DIR` | 计时日志（只有耗时）目录 |

## 验收：在手机上把 Poki 连到候选

验收用候选自己的 quick tunnel 当 relay 主机（`https://<随机名>.trycloudflare.com`，根路径就是它自己），不新开 V 的入口。候选起来时连接器文件不存在，relay 是关着的；它一打开，公网上就多了一个能操作手机的入口，所以要 Tianyi 验收时当面同意才写入（Monitor 12-06 的要求），验完 `--stop` 关掉候选。步骤按 Poki 0.5.2（build 2927）的中文界面写：

1. 打开 Poki，点右上角齿轮「设置」，在「安全与访问」里点「外部连接」。
2. 点「服务地址」。如果这里已经填了别的地址，先停下：改了以后，原来那些外部智能体都会断开。没有填就输入候选地址（只要 `https://` 加主机名，不要路径），然后返回。
3. 回到「外部连接」，点「添加智能体」，在新出现的页面点「拷贝地址」。这个地址里带着密钥，不要发到聊天里。
4. 在 Mac 上，用 `pbpaste | node scripts/iphone-connector-entry.mjs tianyi` 把剪贴板里的地址（通用剪贴板会同步过来）换算成 `{owner, label, secretHash}`，写进候选的连接器文件（600），然后清空剪贴板。stderr 里打印的 relay host 应该就是候选的主机。
5. 保持 Poki 开着。「远程连接服务」那一行显示「在线」就说明握手通过了（之前会是「正在连接」或「离线」）；一分钟还没变，就把开关关掉再打开。

之后做真机测试前，先按上面「手机上要做的设置」打开 ask_poki。发消息由 Poki 在手机上请本人批准。测完在 Poki 的「外部连接」里撤销这个智能体，或者把「服务地址」改回原来的值。

## 公网入口方案（开之前需要 Tianyi 明确同意）

Poki 的 relay 必须放在一个独立域名的根路径上，所以要新开一个对外入口。这里不写具体域名和凭据，它们只放在 V 的私有配置里。

- **域名**：一个专用主机名，只给 Poki 拨入用，由 Tianyi 来定。Voice 服务只在 `VOICE_IPHONE_RELAY_HOST` 等于这个主机名时接受 relay 连接。
- **鉴权**：凭据是手机的 Ed25519 私钥。连接器哈希只用来标识是哪个连接器，不能当凭据用。
  - **公钥在登记时就固定了。** label 就是手机公钥的 base32 编码（32 字节，编码后 52 个字符）。在 V 上登记 label，就等于登记了公钥，不需要另外存一份。
  - **每次连接都要现签。** relay 每次连接先发一个 32 字节的随机 nonce，手机用私钥对 `poki-relay-v1:<label>:` + nonce 签名。V 先确认 hello 里带的公钥编码后等于登记的 label，再用这把公钥验签。验签不过就以 4401 关闭。
  - **连接器哈希是第二道条件。** 签名验证通过后，还要求 hello 的 access 列表里有 V 这个连接器的哈希，这代表本人在 Poki 里把 V 加成了连接器。只拿到哈希的人没有私钥，过不了第一道。
  - **截获重放无效。** 截获一次完整的 hello 再原样重放，会因为 nonce 已经换了而被拒；用别的密钥配上同一个哈希也会被拒（`tests/iphone-control.test.mjs` 有对应测试）。
  - **V 上不存密钥。** 连接器密钥由 Poki 生成，只出现在 Tianyi 手机上显示的连接器 URL 里。在 Mac 上用 `scripts/iphone-connector-entry.mjs` 从标准输入把这个 URL 换算成 `{owner, label, secretHash}`，V 上只存这一条（600 权限）。
- **作废**：在 Poki 里删掉这个连接器后，手机会马上发出新的 access 列表，relay 当场断开；在 Poki 里关掉 relay 也会断开。另一种做法是删掉 V 上的配置条目，一秒内生效，不用重启。
- **转发规则**：反向代理在这个主机上只转发 `GET /v1/<52位label>/connect` 的 WebSocket 升级，其余路径一律返回 404。服务端自己也再检查一遍主机名和路径。
- **限流**：
  - 代理层：按 IP 限制新连接频率，建议每分钟不超过 10 次。
  - 服务端：每个 label 只保留一个连接，新连接会替换旧连接；还没发 hello 的连接最多同时保留 3 个，超出的直接拒绝（4429）；10 s 内不发 hello 就关闭；90 s 没有任何消息就断开。
- **日志**：Voice 服务只记连接、断开的状态和原因，以及每件事的计时，不记屏幕内容。代理的访问日志建议只保留状态码和时间；路径里的 label 是手机公钥指纹，不是密钥。
- **带宽**：现在 V 只交任务、拿结果，截图留在手机和本人配置的模型之间，不经过 V，带宽可以忽略。保活是每 25 s 一个 `ping`。

## 路线图

1. **阶段 1（本 PR）：语音 V 把任务交给手机上的 Poki，V 直接连 Poki，不装新包。** 需要 Tianyi 做四件事：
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
3. **阶段 3：后台 V 在通话外（飞书）也能用。** OpenClaw 工具插件提供 Poki 的 look/do 和 ask_poki，只开放给已确认的本人。新的或难的手机任务由后台 V 自己用 look/do 做，做成后存成 Poki 的技能，以后交给 Poki 一步重放。这个阶段由 Monitor 安排，在 VLab 测。这是平台 PR，由 Monitor 把关；需要重启 Gateway 时先问 Tianyi。Monitor 12-06 给出的平台注意事项：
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

- `tests/iphone-control.test.mjs`：假 Poki 手机（本地 Ed25519 密钥、编造的回答）经真实 WebSocket 拨入。覆盖握手、拒绝错误的密钥或 connector、重放、连接器文件热加载；交接任务、用 check 跟进到出结果、按结构读回答；跟读 status：只有等确认及其结束是新阶段，步数只是阶段里的计数，阶段和记录里都没有内容；Poki 没开 ask_poki、Poki 正忙、手机离线、中途断线；以及计时不含任务和回答；
- `lab/realtime-direct-tools/session.test.mjs`：只有本人通话会声明 `iphone_task`；工具马上回 working，Poki 的阶段（含等确认）经 `toolStage` 作为事实交给写话模型，不原样念出；结果回来后再交给 V；审计日志里没有任务、阶段和回答。

**未验证：**

- 真机上 ask_poki 的速度和成功率（要先开 ask_poki 并设置 Poki 的模型）；
- 入口域名的部署。

以上都不能说成真机验收。
