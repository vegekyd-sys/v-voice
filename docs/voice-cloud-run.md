# 在 Cloud Run 运行 V Voice 实时引擎

本版面向一个绑定租户的试用站点。浏览器保留一个电话会话，站点保留一条通话账目。Cloud Run 可以在这通电话期间处理多个接续的 WebSocket 请求。个人 V 和 Mirror V 继续使用同一个连接器，名称和素材按站点配置。

## 一通电话经过哪些服务

1. 客户站点验证飞书登录和来电者身份，在本地选择会话与工具权限。站点的 Gateway 执行任务和记忆查询。需要模型处理的音频、会话提示和工具返回内容会经过语音服务。
2. `portal-main.mjs` 的试用适配器在回环 TLS 端口接听，检查租户、模型和可用积分，创建一次预留。登录、试用充值、查账和异常核对继续使用站点的独立试用库。
3. `run.mjs` 负责识别、推理、合成、模型原生语音和 Ultra 的让话判断。手机端负责拾音、播放、暂停和上报实际播放位置。云端没有客户钱包和任务执行权限。通话中的上下文保留在内存。
4. 适配器按可核实的音频、合成字幕和回答回执计量，在挂断后统一结算。后台可按同一流水核对。内部试算、旁聊判断和丢弃的候选回答可能产生采购开销。没有对外回答的纯播放控制不计为缺回执，实际回答缺回执仍转入核对。详见[公开价表](voice-cloud.md#公开价表与试算)。

## 打包和部署

从干净提交按[现有步骤](voice-cloud.md#构建及验收)构建并验证 `cloud` 和 `connector`。标准服务包带有 `Dockerfile` 和 `.dockerignore`，镜像只装入实时入口和它的运行依赖。先记录两个包的提交、摘要，以及镜像仓库返回的完整 digest。部署选用 digest。

```sh
docker build --platform linux/amd64 --tag "$IMAGE" "$PACK_ROOT/cloud"
docker push "$IMAGE"
```

首尔试用配置如下。用独立的运行身份读取 [Secret Manager 中指定版本的密钥](https://cloud.google.com/run/docs/configuring/services/secrets)。仅允许受信适配器的调用身份访问服务。容器端口不对外提供独立 TLS。

| 设置 | 首尔候选值 |
| --- | --- |
| 区域和资源 | `asia-northeast3`，1 vCPU，512 MiB，请求期间计费 |
| 容量 | 最小实例数 0，最大实例数 1。Cloud Run 并发 16，语音进程上限 8 通。为新旧连接交叠、目录和探测留容量 |
| 请求 | HTTP/1.1，端口 8080，超时 3600 秒，启用会话亲和性 |
| 访问 | 保留 Cloud Run IAM 验证。仅专用调用身份拥有此服务的 `roles/run.invoker` |
| 引擎鉴权 | 适配器生成独立随机 32 字节，编码为 64 位小写十六进制文本。引擎只保存对这段文本做 SHA-256 得到的 `VOICE_RUN_TOKEN_SHA256` |

云端按已配置的供应商开放模型。上线前逐项核对目录和路由。

- `VOLCENGINE_REALTIME_API_KEY` 供 SeedRealtime、SeedDuplex 和语音合成使用。Ultra 可配置单独的 `VOLCENGINE_ASR_API_KEY`。`VOICE_ULTRA_ASR=seed-asr-realtime-2.5-261225` 使用单路 medium 和本通话已确认的短上下文，省略该项时使用已有的 2.0 路径。两者采用[同一流式识别商品](https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh)。
- Ultra 直连需要 `VOICE_RUN_NEXUS_KEY` 和从已知订阅账号独立核对的 `VOICE_RUN_NEXUS_ACCOUNT_SHA256`。摘要的输入是去掉 `accounts/` 前缀的账号 ID，不带换行。启动、接听和推理都会校验，成功结果最多缓存 60 秒。确认月度和 5 小时窗口有效且均未用尽。回答固定走 Fireworks 1214 UltraFast、Low。只判断让话的请求使用同一模型关闭推理。拒绝其他模型的流式回执和 OpenRouter 配置。[Nexus 用量](https://docs.fireworks.ai/nexus/plans)可能延后几分钟更新，单次回执的公开价不能证明订阅实际扣款。
- 按需配置 `GOOGLE_API_KEY` 或 `XAI_API_KEY`。缺少密钥的模型不进入目录。试用适配器可单独提供 V Voice Cloud 的表情判断。此引擎没有搜图端点。切换完整站点前需要保留既有的搜图能力并逐项验证。
- `--guarded-comparison` 构建仅供获准的合成样本对照。它需要独立身份、受限的既有推理接口和单独的测试进程。常规包不含该入口，对照包不带部署配方。`comparison: true` 与 `planVerified: false` 表示只能验证旧接口返回的模型，不能证明引擎离开旧接口后可用。

## 连接站点

保留[试用适配器](voice-cloud.md#沿用现有语音接口的试用站点)的 `site`、`account` 和 `edge` 配置，新增 `edge.worker`，值为 `cloud-run`。已有账本只允许一个进程负责恢复和结算。站点连接器依旧只连接本机回环服务。

网站进程使用 `VOICE_RUN_ORIGIN` 指向受信服务的根地址，`VOICE_RUN_TOKEN` 保存上面的随机文本，`VOICE_RUN_FEDERATION` 指向私有 JSON 文件。浏览器和站点安装包均不携带这些值。

- [工作负载身份联合](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-other-providers)使用专用 OIDC 提供方和上传的公钥集。将 `google.subject` 映射到 `assertion.sub`，限制签发者和主体。只给这个主体授予对专用调用身份的 `roles/iam.serviceAccountOpenIdTokenCreator`。
- 配置文件含 `issuer`、`subject`、`kid`、`key`、`provider`、`invoker`。依次为 HTTPS 签发者、固定主体、公钥编号、仅进程所有者可读的 RSA 私钥绝对路径、以 `//iam.googleapis.com/projects/` 开头的提供方完整资源名、调用身份邮箱。私钥留在站点。适配器用短期签名交换 [Google 身份令牌](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)，按服务受众校验并提前刷新。
- 也可由本机身份代理提供 `VOICE_RUN_ID_FILE`，与联合身份配置二选一。每次续接重新读文件。过期令牌无法续接。
- 电话应用默认通话上限 60 分钟，静默上限 120 秒。首尔隔离长测用 `VOICE_MAX_CALL_MS=5400000`，即 90 分钟，保留静默保护。仅改变 Cloud Run 超时不会改变电话端策略。

## 续接和回退

[Cloud Run 的单请求上限是 60 分钟](https://docs.cloud.google.com/run/docs/configuring/request-timeout)。适配器在接通 45 分钟后建立下一条连接，同时保留旧连接。同实例下先确认旧输入和输出边界，再把待发帧交给新连接。事件 `renewed` 的 `mode` 为 `live`。新连接沿用同一通话的亲和性 Cookie，不把它交给电话端。

[会话亲和性是尽力而为](https://docs.cloud.google.com/run/docs/configuring/session-affinity)。如果命中不同实例，Ultra 只在安静、没有播放、待办工具或待处理回复时接续，最多带入最近 40 条可用的对话文本。事件标为 `recall`。这条路径不会重放问候或工具。原生实时模型的内部状态不能导出，换实例时将重试。进程崩溃、长时间失去亲和性或网络中断仍可能掉线。

回退前检查当前试用站点的在途电话。保留上一份配置、镜像摘要和账本。等电话结束后恢复上一版镜像，或撤去 `edge.worker` 并恢复原来上游连接参数。只重启独立试用进程，复核目录、余额、预留和最后一笔账。不回滚账本，不重启 Gateway。

## 验收

```sh
node --test tests/voice-{run,edge,cloud,nexus,pricing}.test.mjs
node scripts/verify-cloud.mjs "$PACK_ROOT/cloud" "$PACK_ROOT/connector"
```

获得付费合成测试授权后，可对一个模型执行下面的检查。使用本地回环证书 `local.pem` 和 `local.key`，提供一段 24 kHz 单声道 16 位小端 PCM，内容为询问天空为什么是蓝色。执行端只需三项 `VOICE_RUN_` 适配器变量。此检查会建立临时空库，核对一次性登录、重复审批、通话中状态、回复内容和两端账单，退出时清理临时库。不会给已有试用租户记账。

```sh
node scripts/candidate/run-trial-call.mjs "$PACK_ROOT" "$TLS_DIR" "$PCM" --paid-synthetic seedrealtime
```

可单独指定 `seeduplex` 或 `ultra`。这个短测的首音是首个有效 PCM。完整播放器的首音、打断后实际停声、连续 75 分钟和资源成本均需另测。
