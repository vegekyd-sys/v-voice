# V Voice Cloud 语音服务候选版

`voice-cloud.20261226.1` 面向已安装 Web 和飞书入口的站点。管理员可开通租户、配置模型、分配试用积分和查账。按管理员填写的成本乘 2 试算，示例价格没有货币换算关系。当前没有支付、自动扣款或正式出账。

## 服务分工

| 位置 | 工作 | 凭据 |
| --- | --- | --- |
| 浏览器 | 麦克风、播放、相机、讲解页 | 原站点登录 |
| 客户站点 | 连接器、飞书身份、会话、工具授权、记忆检索、任务、讲解编排和图片缓存 | 本站 Gateway 和业务配置、独立租户令牌 |
| 语音节点 | 音频流、模型适配、图片检索、计量和账本 | 语音与搜图服务密钥、受限订阅接口 |
| 管理端 | 配置租户、调整试用积分、查看审计和导出 CSV | 受信运维账号的 SSH 连接和管理套接字权限 |

连接器只接受已验证的飞书会话。网页请求不会指定 Gateway 身份、工具权限或账本租户。每通电话建立独立 WSS 连接，握手可与本站加载上下文并行。连接器传送本次通话需要的音频、提示词、历史上下文、工具声明与结果。允许相机的模型还会接收用户分享的画面。相应内容会交给所选模型的上游服务。客户的长期记忆库、工具密钥和 Gateway 连接仍在客户侧。上线前需向客户说明这些数据流。

语音节点只能请求本站在这通电话提供的工具。连接器过滤未知工具和重复调用编号，工具执行和后台任务沿用本站 Gateway 权限。账本只存费用、用量、时间、状态和管理员输入的配置与备注。不要在备注中填写凭据或通话内容。本站仍按原策略保存通话记录。

| 服务 | 条件与用量 |
| --- | --- |
| Ultra | Volc ASR 输入秒数、Fireworks Nexus 订阅的非缓存输入／缓存输入／输出 token、Seed TTS 2.0 成功合成字符数。推理沿用托管 Ultrafast 路线与 Low 设置。没有 OpenRouter 备用线路。 |
| 豆包 SeedDuplex、SeedRealtime | 分模型计输入和输出 PCM 时长。打字转语音计成功合成字符和送入模型的音频时长。 |
| Gemini 4 Live、Grok Voice 3.0 | 分模型计输入和输出 PCM 时长。SeedRealtime 与 Gemini 可上传画面，帧数记录在明细中，本版未单独计价。 |
| 讲解搜图 | 本站讲解板决定查询词。语音节点仅访问固定的 Brave 图片搜索接口。每次成功检索计一次，重试和不同查询分别记录。图片筛选、公开图片获取、缓存和其他来源沿用本站逻辑。浏览器只能读取当前通话画板已经放上的图片。 |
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

验证器核对两端版本、提交和文件摘要，并在临时副本中用模拟 Gateway、模拟上游和真实 TLS 验证安装产物。常规测试使用 `node --test tests/voice-cloud*.test.mjs tests/voice-nexus.test.mjs tests/customer-web.test.mjs`。均无需真实账号或外部模型。

## 启动服务

1. 参考 [私有配置示例](../cloud/config.example.json) 设置 `VOICE_CLOUD_CONFIG`。配置必须使用可写的专用 SQLite 路径、可读的证书和私钥，以及只允许受信进程进入的套接字目录。默认监听回环地址。跨节点时改为内网地址，限制来源并核验证书。不要把目录、环境文件或数据库放在静态资源目录下。
2. 先用获准访问托管订阅的专用身份运行 `node nexus-broker.mjs serve-broker`。`VOICE_CLOUD_NEXUS_ADAPTER` 指向主机维护的 Nexus 模块，`VOICE_CLOUD_NEXUS_SOCKET` 为私有 Unix 套接字绝对路径。只赋予云端语音进程连接权限。该模块与账号凭据由主机管理，构建产物不含凭据。模型、推理设置和目标地址固定，调用失败时返回错误。
3. 在独立低权限进程配置同一 `VOICE_CLOUD_NEXUS_SOCKET`、`VOLCENGINE_ASR_API_KEY`、`VOLCENGINE_REALTIME_API_KEY`，按需配置 `GOOGLE_API_KEY`、`XAI_API_KEY`、`VOICE_BOARD_BRAVE_KEY`。运行 `node main.mjs serve`。移除 `OPENROUTER_API_KEY` 和旧的 OpenRouter 决策配置。跨进程只传模型请求，云端服务不需要客户工具账号。
4. 一个账本只启动一个服务实例。先建好私有运行目录，由进程管理器处理退出时的套接字清理。服务启动并独占监听端口后，会将未结束的记录按上次检查点补记为中断。升级前等待通话、握手和后台任务全部结束，备份原配置、服务单元和 SQLite 数据库（使用数据库备份接口，包含 WAL）。保留原版本以便回滚。回退优先更改流量入口，保留已有账本和租户状态，避免覆盖新产生的流水。
5. `accounts` 仅供旧安装首次导入。每项含 `tenant`、原 64 位十六进制随机令牌的 SHA-256 摘要 `sha256`、`rates`，可选 `name`、`models` 和 `concurrency`。已有租户不会被启动配置覆盖。轮换后旧令牌在重新启动后仍然无效。不要用旧版静态凭据配置恢复已撤销租户。

## 管理租户

管理页仅监听 `adminSocket`。将其访问权单独授予管理员，在受信电脑上做 SSH 回环转发。`adminPort` 是浏览器访问的本地端口，服务器不开放管理 TCP 端口。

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

- 按原 Web 和飞书部署配置 HTTPS、飞书登录、本站 Gateway、会话目录、助手名和可选静态头像。使用 `VOICE_DEPLOYMENT=web-feishu`、`VOICE_GUEST_CALLS=0` 和 `VOICE_LESSON_AGENT=0`。配置 `VOICE_CLOUD_URL` 为以 `/v1/ultra` 结尾的 WSS 地址，`VOICE_CLOUD_TOKEN` 只给站点服务进程。私有 CA 使用 `VOICE_CLOUD_CA` 文件，必要时通过 `VOICE_CLOUD_SERVER_NAME` 指定证书主机名。站点无需云端的模型或搜图密钥。
- 讲解需要本站启用 `VOICE_BOARD=1`，配置绘板模型并按原站点授权设置 `VOICE_BOARD_AUDIENCE`。可选 GPT Live 1.2 需本站启用 `VOICE_ENABLE_GPT_LIVE_12=1`、`VOICE_GPT_LIVE_AUTH=gateway`，并设置本站的 `VOICE_GPT_LIVE_AUTH_AGENT`。仅本站登录有效时显示。移除 `OPENROUTER_API_KEY`、`VOICE_JEV_API_KEY`、`VOICE_CALL_CONTROL_API_KEY` 和旧 OpenRouter 地址。
- 按锁文件安装运行依赖，配置隔离的端口、记录目录和发布控制套接字，再启动 `node lab/gpt-live-h5/server.mjs`。挂载原有登录入口。每次通话由站点验证身份，云端重新检查租户、凭据、余额、并发和模型权限。用站点私有发布接口 `GET /status` 的 `gateway.voiceCloud` 查看模型列表、绘板和搜图可用性。
- 非付费网络探测在源码目录中以站点身份运行 `node cloud/probe.mjs`，核验 150 个有序音频包。只有获准的付费验收才能运行 `node cloud/acceptance.mjs "$PCM" --paid-synthetic ultra seeduplex seedrealtime gemini-4-live grok images`。对比本地和跨节点时分别运行 `node cloud/latency.mjs direct "$PCM" --paid-synthetic` 和 `remote`。使用相同的 24 kHz 单声道 S16LE 合成问题「为什么天空是蓝色的」。脚本不使用客户上下文、真实工具、麦克风或飞书发送。

## 试算边界

每笔服务按开始时的费率快照计算。1 积分等于 1,000,000 个最小单位。先将各项成本相加、向上取整到最小单位，再乘 2。识别、合成和实时音频按服务端实际处理的文本或 PCM 计量，包含已送达的静音和未播放的预合成内容。订阅 token 按运营配置分摊成本。上游没有返回用量的推理标记待核对，不凭空填补。

语音约每秒更新预留，搜图发起前全额预留，失败释放。账户余额耗尽时拒绝新通话并停止继续消费。当次超出可用积分的部分单列，账本不会扣成负数。崩溃可能丢失最近一次检查点之后的用量。真实商业结算还需确认订阅使用范围、各供应商实际成本、计价规则与对账方式。
