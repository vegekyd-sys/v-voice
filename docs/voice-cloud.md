# V Voice Cloud 语音服务候选版

`voice-cloud.20270102.1` 在[首尔网站和账本候选](releases/voice-cloud-20270101-portal/acceptance.md)上接入[云端讲解、专用搜图和独立计费的总结](voice-cloud-run.md#私测电话的实时讲解)。[首尔实测记录](releases/voice-cloud-20270102-board/acceptance.md)列出了三种模型的首图时间和每项扣费。客户从「用量与充值」进入网站，用自己的账号查账、模拟充值、申请试用积分和导出明细。管理员从 `admin/` 进入后台，开通租户、邀请客户、配置模型、核对公开单价与售价、审批订单和复核异常账单。候选环境只用试用积分，未开通真实收款。

| 运行方式 | 计量和账本 | 可用范围 |
| --- | --- | --- |
| [首尔独立网站](voice-trial-preview.md) | Vercel Preview 处理网站请求，Supabase 存储账本。站点计量进程核对和提交用量，Cloud Run 负责实时音频 | 网站支持多租户。两种电话配置绑定同一个试用租户，其他租户需独立接入 |
| 新建语音节点 | `main.mjs` 和 `portal-main.mjs` 在同一主机共享运营方的私有数据库，由语音节点记录调用 | 多租户，默认试用。启用正式支付必须使用专用商户配置和全新正式账本 |
| [Cloud Run 实时语音](voice-cloud-run.md) | `run.mjs` 处理语音、讲解推理、搜图和总结。站点的 `portal-main.mjs` 负责接入、续接和分项结算 | 绑定一个试用站点。Cloud Run 端不保存客户钱包、登录和历史数据库 |
| 已有 v1 语音接口 | 站点所在主机运行 `portal-main.mjs`，通过本地适配器记录接口可见的用量。上游原有额度独立保留 | 仅一个绑定的试用站点。其他租户可以开户、登录和查账，不能使用该站点的上游凭据 |

## 服务分工

| 位置 | 工作 | 凭据 |
| --- | --- | --- |
| 浏览器 | 麦克风、播放、相机、讲解页 | 原站点登录 |
| 客户站点 | 连接器、飞书身份、会话、工具授权、记忆检索、任务、讲解编排和图片缓存 | 本站 Gateway 和业务配置、独立租户令牌 |
| 语音节点 | 音频流、模型适配、讲解推理、图片检索、总结、表情判断与计量 | 语音、搜图与表情服务密钥、受限订阅接口 |
| 独立网站 | 登录、服务与接入、账单、充值、订单、管理与审计 | 客户账号和管理设备分别登录。只有网站服务端可选配支付密钥 |

连接器只接受已验证的飞书会话。网页请求不会指定 Gateway 身份、工具权限或账本租户。每通电话建立独立 WSS 连接，握手可与本站加载上下文并行。连接器传送本次通话需要的音频、提示词、历史上下文、工具声明与结果。允许相机的模型还会接收用户分享的画面。相应内容会交给所选模型的上游服务。客户的长期记忆库、工具密钥和 Gateway 连接仍在客户侧。上线前需向客户说明这些数据流。

语音节点只能请求本站在这通电话提供的工具。连接器过滤未知工具和重复调用编号，工具执行和后台任务沿用本站 Gateway 权限。网站数据库保存账户与会话校验信息、计费与订单记录、配置和审计记录。它不保存通话正文、音频、银行卡或客户的记忆库。不要在备注中填写凭据或通话内容。本站仍按原策略保存通话记录。

| 服务 | 条件与用量 |
| --- | --- |
| Ultra | Volc ASR 输入秒数、Fireworks Nexus 订阅的非缓存输入／缓存输入／输出 token、Seed TTS 2.0 成功合成字符数。推理沿用托管 Ultrafast 路线与 Low 设置。没有 OpenRouter 备用线路。 |
| 豆包 SeedDuplex、SeedRealtime | 公开价表下，前者按上下行音频估算 token，后者区分纯语音和含语音的视频时长。另计独立合成字符。 |
| Gemini 4 Live、Grok Voice 3.0 | 公开价表下，前者按音视频时长，后者按通话时间及文本事件估算。旧版自定义费率仍按上下行音频时长计费。 |
| 动态表情 | 仅限已开通的云端语音通话。语音节点通过 DeepSeek 官方直连选择站点已安装的表情。费用并入同一条语音账单。 |
| 实时讲解 | 站点决定何时绘板、如何展示和保存。Cloud 通过固定 DeepSeek Flash 接口生成讲解并看图。每次请求独立结算，流式文字先到先显示。 |
| 讲解搜图 | 本站讲解板决定查询词。优先使用 Cloud 的 DeepSeek 文搜图，图片筛选和缓存沿用本站逻辑。未开通时兼容原有 Brave 权限。没有付费搜图权限时可以匹配百科图片。浏览器只能读取当前画板上已授权的图片。 |
| 通话总结 | 挂断后，站点把需总结的本次通话转写交给 Cloud 生成摘要。Cloud 只返回总结，本站校验和保存。独立计费，不重放结果不明的请求。 |
| GPT Live | 需要本站另行启用并提供可用的 ChatGPT 登录。登录暂不可用时不列出，之后会在读取目录时重新检查。不使用平台个人账号，不计入云端语音账单。 |

Ultra 云端版暂不切换相机。访客、原生端、设备、互动课件及双向跨站通话不在连接器范围内。讲解编排、站点工具、记忆和后台任务的其他费用仍由本站承担。

## 构建及验收

在干净的提交上使用 Node 22.23 或兼容版本。准备全新的输出目录。服务构建包含运行依赖、私有管理页和订阅适配进程。交付给站点的产物只有连接器，保留原先的中性头像和客户助手名称。

```sh
npm ci --ignore-scripts
node scripts/package-cloud.mjs "$CLOUD_DIR"
node scripts/package.mjs --connector "$SITE_DIR"
node scripts/verify-cloud.mjs "$CLOUD_DIR" "$SITE_DIR"
```

验证器核对两端版本、提交和文件摘要。在空的临时目录启动打包后的网站，建立两个租户并验证两类登录、一次性授权、重复审批和跨租户隔离。另用模拟 Gateway、模拟上游和真实 TLS 验证连接器。常规测试使用 `node --test tests/voice-{cloud,cloud-admin,nexus,portal,edge,payment}.test.mjs tests/customer-web.test.mjs`。模拟支付测试使用本地签名和模拟支付记录，均无需真实账号或外部模型。

## 启动独立网站

1. 复制[网站配置示例](../cloud/portal.example.json)到专用服务账号的私有目录，设置 `VOICE_PORTAL_CONFIG` 为该文件绝对路径。选择 `publicURL`，支持 HTTPS 站点的 `/`、`/console/` 或 `/voice/console/`，保留末尾斜线。本机试用可用 HTTP 回环地址。`services` 填写实际可用服务。`defaultRates` 仅为自定义价表的示例，填整数成本，每单位为百万分之一积分。公开价表由服务端统一提供。
2. 启动 `node portal-main.mjs serve`。服务仅监听 `127.0.0.1`。由受信反向代理终止 TLS，保留完整路径和 Host，重写 `X-Real-IP` 为可信来源地址，去掉来访者提供的 Authorization。登录、API、回调和资源均禁止代理缓存。只让运维人员访问配置、数据库和本地管理命令。给每位管理员设置可辨认的 `VOICE_OPERATOR`，格式为 @ 加英文、数字、下划线或短横线。
3. 在网站的 `admin/` 点击「验证管理设备」。核实设备与操作者后，在网站进程相同的私有服务环境执行 `node portal-main.mjs approve "$CODE"`。短码有效 3 分钟，仅能批准原设备。客户设备码需另加租户 ID，即 `node portal-main.mjs approve "$CODE" "$TENANT"`。设备码不能跨角色使用。
4. 在「全部租户」创建租户并保存仅显示一次的接入密钥。「客户账号」可生成有效 24 小时的一次性激活链接。私下交付给本人，由客户设置至少 12 字符的密码。重设密码或停用账号会撤销原会话。密码会话有效 7 天，客户设备与飞书会话 8 小时，管理员 2 小时。计费账号不能用于拨号或调用客户工具。
5. `node portal-main.mjs status` 可核对账本模式和租户数量。`node portal-main.mjs ticket` 给管理员生成单次登录链接，带租户 ID 时用于对应客户。仅通过管道传给可信本机浏览器，禁止写入日志、聊天或共享文档。页面会清除地址栏中的一次性票据。

### 试用积分与支付

- 默认 `trial: true` 且 `VOICE_STRIPE_MODE=off`。客户申请固定或自定义整数积分，可撤销待审申请。管理员在「充值订单」核对租户、金额和备注，通过后一次入账，拒绝需说明原因。独立账本不使用其他产品的账号、余额或密钥。
- 可选支付需要 V Voice 专用的 `VOICE_STRIPE_KEY` 和 `VOICE_STRIPE_WEBHOOK`，只给网站进程。`test` 仅配试用库，`live` 仅配新的正式库，两边配置的 `trial` 都须为 `false` 才能正式结算。旧试用库不能改成正式库。正式模式禁用客户的人工试用申请，管理员手工调账单独记录原因和单号。
- `offers` 的每一项含 `id`、`cents`（美元分）和 `credits`（整数积分）。网站服务端确定套餐、金额和回跳地址。上线前替换示例套餐，核实各模型成本和订阅使用范围。客户只在 Stripe 托管页面填写支付信息。
- 将回调设为 `publicURL` 后接 `stripe/webhook`，完整转发原始请求体和 `Stripe-Signature`。订阅 `checkout.session.completed`、`checkout.session.expired`、`checkout.session.async_payment_succeeded`、`checkout.session.async_payment_failed`、`charge.refunded` 和 `charge.dispute` 下的 `created`、`updated`、`closed`、`funds_withdrawn`、`funds_reinstated`。
- 支付成功跳转本身不入账。签名通过后由服务端重新读取订单、商品和扣款回执。客户或管理员也可在订单详情重新核对。重复通知不会增加余额。退款和争议按累计差额记反向流水，争议解除后重算。若已消耗的积分不足抵扣，负余额会阻止新消费。

### 沿用现有语音接口的试用站点

1. 使用独立的新试用库、独立的站点令牌和回环 TLS 证书。网站配置中 `site` 包含 `tenant`、同源的 `phone`（固定路径 `/voice/cloud/`），可选 `key`。在 `account` 中配置同一租户的首次导入资料。`edge` 填相同的 `tenant`、独立的回环 `port`、`cert` 和 `key` 文件路径。适配器仅接受该租户的本地令牌。
2. 在空库执行一次 `node portal-main.mjs init-trial`。需要保留历史时改用 `init-trial opening`，从标准输入读取 `cloud/trial-import.mjs` 中 `openingStatement` 生成的单租户、完整、去标识化试用流水。导入会核验逐笔数量和余额，不持续同步，不含原通话 ID 或内容。
3. 仅网站进程持有上游的 `VOICE_CLOUD_URL`、`VOICE_CLOUD_TOKEN` 和私有 CA 配置。连接器的同名变量指向本机适配器及本地令牌。启动网站后核对上游模型、订阅路由、搜图与额度。原接口和新账本分别校验可用额度。给本地试用租户充值不会补足上游额度。
4. 适配器按送达的 PCM、返回的字幕、推理用量回执和成功搜图次数试算。上游内部预合成、丢弃的请求和没有传回的费用无法据此还原。旧节点没有协商的新打断协议继续走原版本。正式计费应在有完整回执的语音节点完成。
5. 可选的同源飞书登录需要站点已配置飞书所有者，给连接器设置 `VOICE_PORTAL_PATH` 和仅双方可见、与 `site.key` 相同的 `VOICE_PORTAL_SITE_KEY`（独立随机 32 字节，64 位十六进制）。只将 `/voice/portal-owner` 交给对应的站点连接器。站点重新核验登录与所有者权限，签名回答一次性挑战。网站只签发绑定租户的客户会话。独立域名或多租户可直接用邀请账号，无需该配置。

## 新建语音节点

1. 参考 [私有配置示例](../cloud/config.example.json) 设置 `VOICE_CLOUD_CONFIG`。配置必须使用可写的专用 SQLite 路径、可读的证书和私钥，以及只允许受信进程进入的套接字目录。默认监听回环地址。跨节点时改为内网地址，限制来源并核验证书。不要把目录、环境文件或数据库放在静态资源目录下。
2. 先用获准访问托管订阅的专用身份运行 `node nexus-broker.mjs serve-broker`。`VOICE_CLOUD_NEXUS_ADAPTER` 指向主机维护的 Nexus 模块，`VOICE_CLOUD_NEXUS_SOCKET` 为私有 Unix 套接字绝对路径。只赋予云端语音进程连接权限。该模块与账号凭据由主机管理，构建产物不含凭据。模型、推理设置和目标地址固定，调用失败时返回错误。
3. 在独立低权限进程配置同一 `VOICE_CLOUD_NEXUS_SOCKET`、`VOLCENGINE_ASR_API_KEY`、`VOLCENGINE_REALTIME_API_KEY`，按需配置 `GOOGLE_API_KEY`、`XAI_API_KEY`、`VOICE_CLOUD_DEEPSEEK_KEY` 或旧版 `VOICE_BOARD_BRAVE_KEY`。运行 `node main.mjs serve`。移除 `OPENROUTER_API_KEY` 和旧的 OpenRouter 决策配置。跨进程只传模型请求，云端服务不需要客户工具账号。
4. 语音进程和网站进程使用同一 `db` 和 `trial`。每个账本只启动一个计量进程，不能同时开启适配器。先建好私有运行目录，由进程管理器处理退出时的套接字清理。服务启动并独占监听端口后，会将未结束的记录按上次检查点补记为中断。升级前等待通话、握手和后台任务全部结束，备份原配置、服务单元和 SQLite 数据库（使用数据库备份接口，包含 WAL）。保留原版本以便回滚。回退优先更改流量入口，保留已有账本和租户状态，避免覆盖新产生的流水。
5. `accounts` 仅供旧安装首次导入。每项含 `tenant`、原 64 位十六进制随机令牌的 SHA-256 摘要 `sha256`、`rates`，可选 `name`、`models` 和 `concurrency`。已有租户不会被启动配置覆盖。轮换后旧令牌在重新启动后仍然无效。不要用旧版静态凭据配置恢复已撤销租户。

## 旧版私有管理工具（可选）

独立网站不依赖旧管理页。新安装建议从语音节点配置移除 `adminSocket` 和 `adminPort`。保留旧工具时，该工具仅监听 `adminSocket`。将其访问权单独授予管理员，在受信电脑上做 SSH 回环转发。`adminPort` 是浏览器访问的本地端口。

```sh
ssh -N -L 127.0.0.1:37910:/run/voice-cloud/admin.sock "$VOICE_CLOUD_SSH"
```

打开 `http://127.0.0.1:37910/`。管理请求核对 Host、Origin 和专用请求头。该电脑上可连接本地端口的进程具有同等权限，仅在受信电脑上开启隧道，用完关闭。不要通过租户入口反代管理端。

1. 点击「新建租户」，填写名称和稳定的租户 ID，选择同时通话上限、服务及各单位成本。至少选一个语音模型。金额输入框中 1 表示百万分之一积分。缺价时无法启用对应服务，免费项明确填 0。
2. 将仅显示一次的令牌通过安全配置渠道写入对应站点的 `VOICE_CLOUD_TOKEN`。服务器只存摘要。若遗失则轮换。停用和轮换会撤销旧授权并断开该授权的通话。并发和单价调整按新通话生效。
3. 在「充值与调整」输入积分，核对方向、金额、租户和单号后确认。一个租户的同一单号只记一次，同单号不同金额拒绝。网络中断后先查账，再用原单号重试。误操作用新单号做反向调整。控制台不发起任何支付。
4. 在「账单流水」按 UTC 日期筛选，「按服务对账」查看汇总，「详情」核对每次调用的数量、费率版本及未扣差额。「导出 CSV」导出筛选范围内全部分页数据。「配置记录」保留最近 25 次变更的查看入口，完整记录保存在数据库。不同窗口并行编辑时，以配置版本阻止旧页面覆盖新设置。
5. 也可由账本所有者使用 `node main.mjs statement "$TENANT"` 或 `node main.mjs credit "$TENANT" "$RECEIPT_ID" "$AMOUNT"`。命令行金额使用最小积分单位，单号与管理页共用。请勿在每次启动时自动充值。

## 连接客户站点

如果多个客户站点共用独立网站，只需在每个连接器设置 `VOICE_PORTAL_URL=https://voice.example.com/`。该配置与同源飞书登录用的 `VOICE_PORTAL_SITE_KEY`、`VOICE_PORTAL_PATH` 二选一。通过「用量与充值」前往网站时不会携带当前电话的身份、会话或令牌。网站可在私有配置里按租户填写 `"phones": {"demo": "https://customer.example.com/voice/"}`，让已登录的客户从「服务与接入」返回自己的网页电话。只接受固定的 HTTPS 电话入口，不允许查询参数或链接票据。电话仍需独立登录授权。

- 按原 Web 和飞书部署配置 HTTPS、飞书登录、本站 Gateway、会话目录、助手名和可选静态头像。使用 `VOICE_DEPLOYMENT=web-feishu`、`VOICE_GUEST_CALLS=0` 和 `VOICE_LESSON_AGENT=0`。配置 `VOICE_CLOUD_URL` 为以 `/v1/ultra` 结尾的 WSS 地址，`VOICE_CLOUD_TOKEN` 只给站点服务进程。私有 CA 使用 `VOICE_CLOUD_CA` 文件，必要时通过 `VOICE_CLOUD_SERVER_NAME` 指定证书主机名。站点无需云端的模型或搜图密钥。
- 讲解需要本站启用 `VOICE_BOARD=1`，给租户开通云端讲解并按原站点授权设置 `VOICE_BOARD_AUDIENCE`。可选 GPT Live 1.2 需本站启用 `VOICE_ENABLE_GPT_LIVE_12=1`、`VOICE_GPT_LIVE_AUTH=gateway`，并设置本站的 `VOICE_GPT_LIVE_AUTH_AGENT`。仅本站登录有效时显示。移除 `OPENROUTER_API_KEY`、`VOICE_JEV_API_KEY`、`VOICE_CALL_CONTROL_API_KEY` 和旧 OpenRouter 地址。
- 按锁文件安装运行依赖，配置隔离的端口、记录目录和发布控制套接字，再启动 `node lab/gpt-live-h5/server.mjs`。挂载原有登录入口。每次通话由站点验证身份，云端重新检查租户、凭据、余额、并发和模型权限。用站点私有发布接口 `GET /status` 的 `gateway.voiceCloud` 查看模型列表、绘板和搜图可用性。
- 非付费网络探测在源码目录中以站点身份运行 `node cloud/probe.mjs`，核验 150 个有序音频包。只有获准的付费验收才能运行 `node cloud/acceptance.mjs "$PCM" --paid-synthetic ultra seeduplex seedrealtime gemini-4-live grok images`。对比本地和跨节点时分别运行 `node cloud/latency.mjs direct "$PCM" --paid-synthetic` 和 `remote`。使用相同的 24 kHz 单声道 S16LE 合成问题「为什么天空是蓝色的」。脚本不使用客户上下文、真实工具、麦克风或飞书发送。

## 一份安装包与站点配置

个人 V 和 Mirror V 都安装同一份 `--connector`。一次发布共用一个版本和提交。先升级云端，再在通话空闲时替换站点程序，保留配置、素材、历史目录和租户令牌。v1 连接只有收到 `onReady.reactions=1` 才发送表情请求，旧版本仍能使用原有能力。飞书、Gateway 和工具协议保持原样。

在站点私有目录单独生成配置。以下命令分别新建目录，返回清单绝对路径和摘要。内置图库只供已授权站点单独导出。发行包中没有这套图库。

```sh
node scripts/export-voice-role.mjs "$PRIVATE/neutral" "工作助手"
node scripts/export-voice-role.mjs "$PRIVATE/portrait" "工作助手" "$PRIVATE/my-portrait.png"
node scripts/export-voice-role.mjs "$PRIVATE/animated" "V" --gallery
```

1. 将一份清单的 `VOICE_AGENT_ROLE` 和 `VOICE_AGENT_ROLE_SHA256` 设置在连接器私有环境中。移动目录后更新绝对路径。清单 v1 包含 `name`、`defaultModel`、按模型 ID 配置的 `voices`、可选的 `portrait` 和 `frames`。音色须在当前模型可选列表内，用户已选音色优先。仅可引用同目录图片，图片和清单分别校验 SHA-256。修改后更新清单摘要并重启空闲的连接器。没有清单时兼容原有的 `VOICE_AGENT_NAME` 与静态头像。清单不接收租户、身份、权限、提示词、密钥或远程地址。
2. 将 `VOICE_CLOUD_REACTION_KEY` 通过私有环境文件注入独立语音节点的 `main.mjs`。接入旧版语音接口时，仅在试用适配器 `portal-main.mjs` 配置此项。在后台给租户勾选「动态表情判断」并保存价表。连接器沿用站点服务令牌，不读取本地表情模型凭据。静态头像和没有开通服务的租户均不调用判断。可在私有发布套接字的 `gateway.voiceCloud` 检查 `role` 摘要前缀、`frames` 数量和 `reactions` 状态。
3. 语音和表情使用同一条已鉴权连接。表情请求仅发送最后至多 6 段对话（每段至多 600 字符）、当前语句片段、活动状态和允许的表情编号。模型只选择一张已安装的表情，后续动作来自审核过的搭配。响应超时、通话变化或已有新话轮时，界面放弃旧结果。表情不能调用工具，不影响打断与记忆。账本只记录用量，不存对话或选图。未收到完整回执的判断不收取表情费用。

同机单租户试用可在网站私有配置启用 `trialLooks` 数组。每项使用 `id`、`label`、本站只读清单 `file` 和 `sha256`。仅向该租户登录用户展示首页图和三个示例。本站反代将 `/voice/try/<id>/` 接到相应配置，保留原有飞书授权和回调。当前页面的相对资源、接口和 WebSocket 需固定到同一配置。两套配置共用程序目录与租户，各有独立端口、套接字和记录目录。正常接入无需向云端提供图库。

## 飞书默认入口切换

1. 确认站点授权、试用租户与余额，保留原进程和代理配置。沿用本站原飞书应用、站点密钥和会话目录。若要保留旧卡片，在连接器设置 `VOICE_PREVIOUS_REPORT_DIRS`，用冒号分隔本站以前的通话报告目录绝对路径。仅授予读取权限。新报告仍写入独立目录。旧纪要、画板与图片均需通过原飞书会话权限校验，网站进程不需要读取这些目录。
2. 等待旧版和新版电话都空闲，临时暂停接听。将站点的默认电话路径、飞书登录和回调、资源、API 和 WebSocket 一起指向新连接器，保留网站单独的代理规则。不要依赖试用链接或浏览器 Cookie 来决定是否计费。检查代理配置，平滑重载后解除暂停。用无 Cookie 和旧 Cookie 请求首页脚本与更新记录，对照新产物摘要并检查飞书授权回调。回退时恢复原代理配置，保留新账本和新通话记录。
3. 从飞书进入电话，云端服务接通后可在「用量与账单」查看进行中的通话数量。页面可见时每 12 秒更新，回到页面立即更新。挂断后展开流水查看本地时间，筛选与导出仍按 UTC。通话内容从本站的飞书纪要打开。使用本站登录的 GPT Live 不经云端计量。
4. 切换前由站点直连且无云端回执的电话，只能在绑定单站点的适配器试用库离线登记。先在本站核实报告与模型记录属于同一通话，再将只含 `tenant`、`receipt`、`model`、`startedAt`、`endedAt` 的 JSON 通过标准输入传给 `node portal-main.mjs note-direct`。`receipt` 在本站对 `vvoice-direct-v1|租户|原报告ID` 的 UTF-8 内容求 SHA-256，传 64 位小写十六进制摘要。起止时间使用 Unix 毫秒。重复提交相同记录无操作，冲突会拒绝。只记录模型与时间，不根据时长补算用量、成本或扣款。管理员可在配置记录查看操作。

## 公开价表与试算

在管理后台打开「全部租户 → 租户配置 → 计费方式」，选择「API 公开价 × 2」并保存。新建租户时，如果所有充值档位均按 1 美元兑换 100 积分，默认选择公开价表。已有租户需要显式切换。更改只影响新请求，在途通话和已入账流水沿用原价表。选「计费单价」可按实际用量试算，试算不会调用模型或改动余额。客户在「服务与接入」查看积分单价。

[价表 `api-20261231`](../cloud/api-prices.mjs) 固定使用 [2026 年 12 月 31 日人民币中间价](https://www.cnstock.com/commonDetail/850351)，1 美元折合 6.6988 元人民币。原价按模型的公开按量计费标准折算，售价为原价的两倍，加价率 100%。这是一份日期固定的定价依据，实际订阅成本、采购折扣、税费和服务器开销另算。上游价格、模型版本或汇率变化时要核对并发布新版本，不能原地改写历史账单。

| 服务 | 公开单价 | 核算方式 |
| --- | --- | --- |
| [Ultra 推理](https://fireworks.ai/pricing) | 每百万 token 的非缓存输入 $0.375、缓存输入 $0.0075、输出 $1.50 | DeepSeek V4.1 Flash 1214 Ultra-fast。输入拆分后只计一次。[Nexus](https://docs.fireworks.ai/nexus/plans) 按订阅额度使用，客户计价不分摊月费。 |
| [豆包流式识别 2.0、2.5 与语音合成 2.0](https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh) | 识别每小时 ¥1，合成每万字符 ¥3 | 两个识别版本同价。Ultra 按上行音频和送出的合成字符另计。其他模型调用独立合成时只计额外合成量。 |
| [豆包 SeedRealtime](https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh) | 语音每分钟 ¥0.20，视频含语音每分钟 ¥0.40 | 只计接通时长。每张发送的画面最多折合 2 秒视频，合计不超过通话时长。语音和视频不重复计时。 |
| [豆包 SeedDuplex](https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh) | 每百万音频 token 输入 ¥80、输出 ¥300 | 每秒输入约 6.25、输出约 25 个音频 token。当前未收到完整文本、缓存与上下文回执，只按传输的音频估算。 |
| [Gemini 4 Live](https://ai.google.dev/gemini-api/docs/pricing#gemini-4-live) | 每分钟输入音频 $0.005、输出音频 $0.018、视频 $0.002 | 按传输的媒体估算，视频最多每秒 1 帧。未包含[多轮上下文](https://ai.google.dev/gemini-api/docs/live-api/best-practices#pricing-billing)、转写、思考及其他文本费用。 |
| [Grok Voice 3.0](https://docs.grok.com/developers/models/speech-to-speech) | 每分钟 $0.08，每个文本事件 $0.004 | 现有自动断句模式按接通时长计费。根据调用事件估算文本条数，开场问候可能计一条。音频与工具结果免计文本。 |
| [DeepSeek Flash 表情判断](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) | 每百万 token 空闲普通输入 ¥1、缓存输入 ¥0.02、输出 ¥4。高峰原价各为两倍 | 以北京时间调用起点选择费率。工作日 9–12 时和 14–18 时为高峰，周末及[节假日](https://www.forestry.gov.cn/lyj/1/szxx/20261105/695102.html)除外。高峰日历核至 2027 年底，此后按空闲价，续期前复核。售价在各时段原价基础上乘 2。 |
| [DeepSeek Flash 讲解和总结](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) | 同上。包含看图送入的 token 和总结的推理输出 | 分别按每次请求的回执核算。以推理服务发起请求的北京时间定档，输入扣除缓存命中数，推理输出已含在输出量中。缺少有效回执时不估算扣费。 |
| [DeepSeek 文搜图](https://api-docs.deepseek.com/zh-cn/guides/search/) | 每千次 ¥5 | HTTP 200 且结果非空，每次原价 ¥0.005，售 ¥0.01，扣 0.149282 积分。按上游返回结果计，筛选和下载不另收费。请求失败、空结果、本地缓存命中均不计。 |
| [Brave 图片检索](https://api-dashboard.search.brave.com/documentation/pricing) | 每千次 $5 | 每次成功检索收 1 积分，可包含多张图片。 |

举例，Ultra 上行 60 秒、合成 120 字、非缓存输入 10,000、缓存输入 20,000、输出 300 个 token，原价约 ¥0.081806，售价约 ¥0.163613，扣 2.442422 积分。纯语音 SeedRealtime 接通 60 秒，原价 ¥0.20，售价 ¥0.40，扣 5.971220 积分。客户自带登录的 GPT Live 不经本账本扣费。

## 试算边界

每笔服务按开始时的费率快照计算。1 积分等于 1,000,000 个最小单位。先将各项原价合计、向上取整到最小单位，再乘 2。单个 token 的价格可以小于一个最小单位。按音频量计价时包含已送达的静音和未播放的合成内容。上游未返回用量的 Ultra 推理标记待核对。当前接入点看到的用量只能用于试算，供应商的实际扣费以其账单为准。

语音约每秒更新预留，搜图发起前全额预留，失败和 DeepSeek 空结果释放。讲解、总结与搜图合计最多同时运行 8 个请求，不占用通话并发。账户余额耗尽时拒绝新通话并停止继续消费。语音用量超过可用积分的部分单列，不透支。崩溃可能丢失最近一次检查点之后的用量。回执不全的新记录先保留可核算的金额，管理员在「异常账单」填写依据，确认扣除或免收。历史已扣记录可确认原金额或退回，不重复扣款。按服务筛选时会包含该服务的核对变动。变动按实际入账日期汇总，不改变原扣记录或通话笔数。
