# V 控制本人 iPhone

2026-12-06（上海时间）。方案页：<https://claude.ai/artifact/KbrPwpWwHfPQAPGBFEKqa9>（私有）。

## 结论

语音 V 和后台 V 共用一套手机工具。语音模型一次调用就把事做完。能用系统能力（链接、Apple Music、短信面板）的就不点屏幕。必须点屏幕时，由手机上的 Poki 执行，并且由 V 直接连到手机，不再经过 Mac。发消息只准备草稿，由用户本人点发送；付款等操作一律交给用户本人。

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

**语音模型能用的 4 个工具**（`lib/iphone/tools.mjs`）。只在本人已识别的个人通话（`ownerMedia`）里声明；访客、actor-scoped 和公开通话都没有。

**四个模型都能用**（Tianyi 12-06：一次更新，多处收益；Grok 不管）。
- SeedDuplex、SeedRealtime、Gemini 4 Live 都是函数调用模型，共用 `session.mjs` 里同一张工具表，所以都会声明这 4 个工具，也都带上同一段手机路由说明。
- SeedRealtime 有个限制：函数调用约 1 s 内没发完参数就会被自己取消（`shortToolCalls`）。所以它的 `iphone_send` 消息限 60 字，更长的交给 `delegate_to_v`。
- GPT Live 1.1 没有函数工具，靠委派。它的委派说明里多了一行「手机」（`TOOL_BRIEFS`），知道后台能操作手机；它的路由器在有手机的通话里会拿到 `IPHONE_ROUTING`，并在这 4 个工具里挑。
- 对比方法：`scripts/candidate/routing-eval.mjs` 用 `ROUTING_MODEL` 切换模型，`ROUTING_IPHONE=1` 表示本人通话，接一台只记录的替身手机；`scripts/candidate/router-eval.mjs` 用 `ROUTER_IPHONE=1`。另外有两组编造的手机用例：`routing-cases-iphone.json`、`router-cases-iphone.json`。

| 工具 | 参数 | 目标（调用 → 完成） |
| --- | --- | --- |
| `iphone_open` | app，query（可选） | 只打开：一次 Poki 调用；带搜索：≤ 6 s |
| `iphone_play` | what，app | ≤ 4 s 出声（阶段 2 加系统信号后可达） |
| `iphone_screen` | question（可选） | 只读文字 ≤ 2 s；带问题时看截图作答 ≤ 4 s |
| `iphone_send` | app，to，text | 草稿 ≤ 6 s，不发送 |

**后台 V 能用的操作。** 通话中经已有的 `/internal/device-request` 租约使用：`iphone.open`、`iphone.play`、`iphone.screen`、`iphone.send`，以及 Poki 原样的 `iphone.look` / `iphone.do`（`do` 必须带 intent）。用法写在 `skills/device-use/SKILL.md`。

**执行器**（`lib/iphone/operator.mjs`）的步骤：

1. 用 Poki 的 `launch` 打开 App。
2. 由一个快模型（默认 DeepSeek flash，不开思考）同时看编号元素和 Poki 的截图（一个像素就是一个屏幕点），决定下一批动作。截图让只在画面里的东西（图片、没有文字标签的图标、视频画面）也看得到，元素列表里没有的可以按截图上的点去点。动作可以是 Poki 的 `path`、技能回放 `run`，也可以是点按和输入。只打开 App、不搜索时不用模型，也不要截图。`VOICE_IPHONE_PICTURES=0` 可以只用元素，用来对比速度。
3. 每步都用 `do` 自带的读屏作为证据，不再另调 `look`。
4. 最多 6 步，整件事 25 s 封顶。
5. 完成的判定只看读回：前台 App 必须是开头打开的那个；草稿必须由 Poki 读回输入框里确实是这段文字。

**结果状态：**

- `observed` / `draft_ready`：完成；
- `locked`：手机锁着，请用户解锁；
- `unknown`：连接中途断了，动作可能已经执行，不重试；
- `needs_owner`：需要本人登录、输验证码或付款；
- `offline` / `busy` / `unfinished` / `unconfirmed`：如实转述，不算完成。

**计时。** 每件事记一条 `iphone.task`：Poki 调用次数，每次调用的往返时间，其中手机自己读屏的时间和传输时间分开记，再加模型时间和每张截图的字节数。日志里不写屏幕内容，也不存截图。

**截图给后台 V（待做）。** 后台 V 的 `iphone.look` / `iphone.do` 现在只回文字：结果经 `scripts/device-call.mjs` 原样打到后台的标准输出，base64 放进去只会撑大上下文。要让后台也看图，得让 device-call 把截图存成私有文件、只回路径，这会改后台设备包，单独做。

## 风险操作

`iphone_send` 走草稿模式，代码层有三条结构规则，不依赖关键词：

- 一批动作里，输入文字是最后一个动作，之后的动作会被截掉；
- 草稿模式下永远不发送回车；
- 文字填进去之后，任何后续动作都会被拒绝。

确认方式依次是：

1. 用户本人在 App 里点发送（默认）；
2. 阶段 2 在灵动岛加“确认发送”按钮，需要 Face ID；
3. 只口头说“发吧”不算数。

此外，Poki 对外部 Agent 发起的发送、支付、删除步骤，自己还会在手机上再要一次批准。

## 连接方式

Poki 自带 relay 协议（`docs/ios-core.md` §1，见 Poki 仓库）：手机主动建立 WebSocket 连接，用 Ed25519 签名的 hello 自报身份，并带上 connector secret 的哈希。这里由 V 自己充当 relay（`lib/iphone/poki-relay.mjs`）：

- 只接受私有配置里的 label，并且要求 hello 里的 access 列表包含 V 这个 connector 的哈希；
- secret 只放在私有配置里，不出现在其他地方；
- Poki 要求 relay 在自己域名的根路径（`/v1/<label>/connect`），所以只在 relay 主机名上提供服务：`VOICE_IPHONE_RELAY_HOST`，不设时取服务自己的公开地址（候选就是它的 quick tunnel 主机）。
- 连接器文件会重新读取（最多每秒检查一次）：手机加进文件后，下一次拨入就能连上，不用重启；从文件里删掉的手机会被断开。文件里没有手机（或文件还不存在）时 relay 是关着的：`/v1/` 路径完全不接管，和没有 relay 的服务一样。把本人的手机写进文件就打开，删掉就关上，都不用重启；电话里的 iphone_ 工具也要等文件里有本人的手机才会提供。

| 环境变量 | 作用 |
| --- | --- |
| `VOICE_IPHONE_CONNECTOR_FILE` | 私有 JSON（600）：`{"phones":[{"owner":"tianyi","label":"…","secretHash":"…"}]}`，由 `scripts/iphone-connector-entry.mjs` 从 Poki 显示的连接器 URL 换算得到，不存密钥本身 |
| `VOICE_IPHONE_RELAY_HOST` | 手机拨入的主机名；反向代理把这个主机的 `/v1/` 转发到 Voice 服务。不设时用 `RTC_H5_PUBLIC_ORIGIN` 的主机 |
| `VOICE_IPHONE_MODEL` / `VOICE_IPHONE_API_KEY` | 执行器使用的模型；不设时使用 DeepSeek / OpenRouter 现有的 key |
| `VOICE_IPHONE_LOG_DIR` | 计时日志（只有耗时）目录 |

## 验收：在手机上把 Poki 连到候选

验收用候选自己的 quick tunnel 当 relay 主机（`https://<随机名>.trycloudflare.com`，根路径就是它自己），不新开 V 的入口。候选起来时连接器文件不存在，relay 是关着的；它一打开，公网上就多了一个能操作手机的入口，所以要 Tianyi 验收时当面同意才写入（Monitor 12-06 的要求），验完 `--stop` 关掉候选。步骤按 Poki 0.5.2（build 2927）的中文界面写：

1. 打开 Poki，点右上角齿轮「设置」，在「安全与访问」里点「外部连接」。
2. 点「服务地址」。如果这里已经填了别的地址，先停下：改了以后，原来那些外部智能体都会断开。没有填就输入候选地址（只要 `https://` 加主机名，不要路径），然后返回。
3. 回到「外部连接」，点「添加智能体」，在新出现的页面点「拷贝地址」。这个地址里带着密钥，不要发到聊天里。
4. 在 Mac 上，用 `pbpaste | node scripts/iphone-connector-entry.mjs tianyi` 把剪贴板里的地址（通用剪贴板会同步过来）换算成 `{owner, label, secretHash}`，写进候选的连接器文件（600），然后清空剪贴板。stderr 里打印的 relay host 应该就是候选的主机。
5. 保持 Poki 开着。「远程连接服务」那一行显示「在线」就说明握手通过了（之前会是「正在连接」或「离线」）；一分钟还没变，就把开关关掉再打开。

之后的真机测速只做草稿：iphone_send 停在发送前，由本人决定发不发。测完在 Poki 的「外部连接」里撤销这个智能体，或者把「服务地址」改回原来的值。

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
- **带宽**：Tianyi 12-06 定：截图要传，不传会压低上限。Poki 的截图按屏幕点（约 393×852 的 JPEG），通常几十 KB 到一两百 KB；relay 单个回包封顶 4 MiB，与 Poki 自己的 Worker relay 一致。一件事最多约 8 次调用，按每次 150 KB 估算约 1.2 MB；截图还要再发给模型一次，V 的出口合计约 2.4 MB。就算每分钟 10 件事，也只有约 3 Mbps，约为 50 Mbps 出口的 6%。只打开 App、只读文字时不带截图。实际字节数记在计时里，真机测时核对。保活是每 25 s 一个 `ping`，可以忽略。

## 路线图

1. **阶段 1（本 PR）：服务端工具，V 直接连 Poki，不装新包。** 需要 Tianyi 做三件事：
   - 在 Poki 设置里填一次 relay 地址；
   - 添加 V 为连接器；
   - 允许在真机上实测。

   入口域名的配置需要和 Monitor 协调。
2. **阶段 2：V Voice 原生快路径（build 60+，安装前先问）。**
   - App 声明 `iphone.*` 能力；
   - V Voice 在前台时用链接直接打开 App；
   - 接入 MusicKit 和系统短信面板；
   - 用 `AVAudioSession.isOtherAudioPlaying` 作为“已在播放”的证据；
   - 在灵动岛加确认按钮。
3. **阶段 3：后台 V 在通话外（飞书）也能用。** OpenClaw 工具插件调用 Voice 服务的同一套工具，只开放给已确认的本人。这是平台 PR，由 Monitor 把关；需要重启 Gateway 时先问 Tianyi。Monitor 12-06 给出的平台注意事项：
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

**已验证（合成测试）：**

- `tests/iphone-control.test.mjs`：假 Poki 手机（本地 Ed25519 密钥、编造的屏幕）经真实 WebSocket 拨入，覆盖握手、拒绝错误的密钥或 connector、打开加搜索、草稿不发送、锁屏、断线返回 unknown、前台不符不算完成，以及计时不含屏幕内容；
- `lab/realtime-direct-tools/session.test.mjs`：只有本人通话会声明这些工具，调用直达执行器，不经过 Gateway；
- 全量 `npm test`：1837 项。

**未验证：**

- 真机速度和成功率；
- 真实 Poki 0.5.2 与本 relay 的握手；
- 快模型在真实 App 界面上的判断质量；
- 入口域名的部署。

以上都不能说成真机验收。
