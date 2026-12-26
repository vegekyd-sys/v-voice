# 独立语音服务 Candidate

这次用已安装网页与飞书入口的测试站点验证 Ultra。原有个人版、原站点服务和 Gateway 可以继续独立运行。本文只描述测试版，尚未开放客户购买。

## 数据与权限

1. 浏览器照常连本站。本站完成飞书登录、会话准入与工具目录读取。开通服务的账号只标识费用归属。
2. Connector 在本站向独立语音节点建立 WSS。准入后可与加载会话并行握手。没有浏览器接入时不发送会话、不启动模型。每通电话单独连接。
3. 语音节点接收 PCM、提示词、会话需要的上下文、工具声明和结果，运行流式识别、Ultra 和语音合成。上游模型会收到相应内容。服务不复制客户的长期记忆库。账本只存计量字段，站点本身仍按原配置保存通话记录。
4. 语音服务请求工具时，Connector 只转交已提供工具的名称、调用编号和参数，重复编号忽略。执行沿用客户 Gateway 核实的身份、原会话和原工具权限。客户模型、工具和后台任务不进入语音账本。已交给 Agent 的任务沿用现有挂断处理。
5. 当前音频走浏览器、站点、语音节点三段。普通对话的识别、推理、合成在同一节点完成。工具请求需额外往返。相机、访客、原生端、多人及课件不在本次验证范围。断线时不会切换到客户自付的语音模型。

## 在隔离环境运行

使用 Node 22.23 或兼容版本，先执行 `npm ci`。服务与站点分开部署。私网内也要正确验证 TLS，端口只监听内部地址。

- 服务端通过 `VOICE_CLOUD_CONFIG` 指向私有 JSON。配置含 `host`、`port`、`cert`、`key`、`db`、`accounts`。证书、私钥、SQLite 文件只在服务端。每个账号含唯一的 `tenant`、64 个十六进制字符的随机站点令牌对应的 `sha256` 摘要，以及 `rates`。摘要输入是令牌原文，不含换行。
- 服务进程加载 `OPENROUTER_API_KEY`、`VOLCENGINE_ASR_API_KEY`、`VOLCENGINE_REALTIME_API_KEY`。无需本站飞书、Gateway 或工具密钥。启动 `node cloud/main.mjs serve`。默认使用 Volc ASR、Ultra 的 OpenRouter 路由及 Seed TTS 2.0。
- 在干净的提交上运行 `node scripts/package.mjs --connector <输出目录>`。该构建沿用 Web 和飞书分发配置，移除本地 Ultra 引擎。按锁文件安装依赖。仅使用已配置 HTTPS、飞书 OAuth、本站 Gateway 和会话目录的站点。设置 `VOICE_DEPLOYMENT=web-feishu`、`VOICE_GUEST_CALLS=0`、`VOICE_LESSON_AGENT=0`。站点私有环境设置 `VOICE_CLOUD_URL` 为以 `/v1/ultra` 结尾的 WSS 地址，以及 `VOICE_CLOUD_TOKEN`。私有 CA 使用 `VOICE_CLOUD_CA` 文件，按地址连接时可用 `VOICE_CLOUD_SERVER_NAME` 明确核验的证书名称。
- 另设回环端口、运行目录、通话记录目录与管理 socket，启动 `node lab/gpt-live-h5/server.mjs`。入口只做分流，仍需本人正常登录。不要以管理员账号或链接代替会话鉴权。回退先将新访问切回原入口，等候选通话和任务结束后再停用候选服务。

## 测试账本

试用管理员在服务端以账本所有者身份运行下列命令。充值编号在同一租户内幂等。参数为测试积分最小单位的正整数。

```sh
node cloud/main.mjs credit "$TENANT" "$RECEIPT_ID" "$AMOUNT"
node cloud/main.mjs statement "$TENANT"
```

按租户隔离，每个进程每个租户同时一通。余额不足时拒绝新连接。挂断时按每秒识别音频、每个成功合成字符、每个非缓存输入、缓存输入和输出 token 的单价试算。字段依次为 `asrSeconds`、`ttsChars`、`prompt`、`cached`、`completion`。合计向上取整后乘二。缺价、未收到推理回执、合成失败分别记录。OpenRouter 返回的美元费用另计，不叠加到测试积分。

当前为单进程试算。没有实际支付、通话中预留、异常退出补账、跨实例锁或供应商对账。可能产生负试用余额。被放弃的推理可能没有最终用量，成功预合成也可能未播放。对客计费前要区分平台重试成本和可收费用，并核对供应商用量及正式价表。

## 验证方式

- `node --test tests/voice-cloud.test.mjs tests/customer-web.test.mjs` 使用模拟供应商和 Gateway。覆盖 TLS、站点会话、记忆工具、任务派发和取回、凭据边界、试算及拒绝路径。
- `node cloud/probe.mjs` 从站点发送 150 个合成 PCM 包，逐包核对顺序和内容，不连接模型。结果包含握手及往返时间。
- 只有获准跑真实模型时才运行 `node cloud/latency.mjs direct <合成音频> --paid-synthetic` 或 `remote`。使用同一个 24 kHz、单声道、16 位小端 PCM 文件。direct 在模型节点运行，remote 在站点运行。没有客户上下文、真实工具或飞书发送。额外计时标记测量同一次请求从语音结束到第一个音频包的两端耗时差，无需同步时钟。首个有声片段另按振幅统计，未包含手机播放延迟。
