# 在 Cloud Run 运行 V Voice 实时引擎

最新试用网站和账本可按[独立网站与云端账本](voice-trial-preview.md)部署，兼容下文的语音接口。下文的本地账本配置适用于未迁移的站点。

本版面向一个绑定租户的试用站点。浏览器保留一个电话会话，站点保留一条语音账目。讲解、专用搜图和总结按请求分别记账。Cloud Run 可以在这通电话期间处理多个接续的 WebSocket 请求。个人 V 和 Mirror V 继续使用同一个连接器，名称和素材按站点配置。

[首尔订阅直连实测](releases/voice-cloud-20270101-nexus/acceptance.md)记录当前候选的模型、播放器首音、套餐复核和单笔结算。[首轮对照](releases/voice-cloud-20270101/acceptance.md)保留使用原有 Ultra 订阅接口的长测与成本数据。

## 一通电话经过哪些服务

1. 客户站点验证飞书登录和来电者身份，在本地选择会话与工具权限。站点的 Gateway 执行任务和记忆查询。需要模型处理的音频、会话提示和工具返回内容会经过语音服务。
2. `portal-main.mjs` 的试用适配器在回环 TLS 端口接听，检查租户、模型和可用积分，创建一次预留。已迁移的首尔候选通过站点计量身份访问 Supabase，登录、试用充值、查账和异常核对由 Vercel Preview 处理。未迁移站点继续使用本地试用库。
3. `run.mjs` 负责识别、推理、合成、模型原生语音和 Ultra 的让话判断。手机端负责拾音、播放、暂停和上报实际播放位置。云端没有客户钱包和任务执行权限。通话中的上下文保留在内存。
4. 适配器按可核实的音频、合成字幕和回答回执计量，在挂断后结算这通语音。讲解和搜图在请求完成时各自结算，通话总结在挂断后另行处理。后台可按服务和时间核对流水。内部试算、旁聊判断和丢弃的候选回答可能产生采购开销。没有对外回答的纯播放控制不计为缺回执，实际回答缺回执仍转入核对。详见[公开价表](voice-cloud.md#公开价表与试算)。

## 打包和部署

从干净提交按[现有步骤](voice-cloud.md#构建及验收)构建并验证 `cloud` 和 `connector`。标准服务包带有 `Dockerfile` 和 `.dockerignore`，镜像只装入实时入口和它的运行依赖。先记录两个包的提交、摘要，以及镜像仓库返回的完整 digest。部署选用 digest。

```sh
docker build --platform linux/amd64 --label "org.opencontainers.image.revision=$SOURCE_COMMIT" --tag "$IMAGE" "$PACK_ROOT/cloud"
docker push "$IMAGE"
```

测试前从这次推送的结果中取得 `IMAGE_DIGEST`。用部署前记录的摘要、预期修订版名称和安装包提交检查实际流量。仅从当前服务反查摘要会漏掉部署了旧镜像的情况。以下检查只读，适用于由单个修订版承接全部流量的候选服务。选择专用的 `PROJECT`、`REGION`、`SERVICE` 和 `REVISION`。标准镜像和临时对照镜像各自核对。

```sh
set -eu
node --input-type=module - "$PACK_ROOT" "$SOURCE_COMMIT" <<'JS'
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const [root, expected] = process.argv.slice(2);
assert.match(expected, /^[0-9a-f]{40}$/);
for (const dir of ['connector','cloud']) {
  const manifest = JSON.parse(readFileSync(join(root,dir,'manifest.json'),'utf8'));
  assert.equal(manifest.commit,expected);
}
JS
traffic=$(gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" \
  --format='value(status.traffic[0].revisionName,status.traffic[0].percent)')
test "$traffic" = "$(printf '%s\t100' "$REVISION")"
actual=$(gcloud run revisions describe "$REVISION" --project="$PROJECT" --region="$REGION" \
  --format='value(status.imageDigest)')
test -n "$IMAGE_DIGEST"
test "${actual##*@}" = "$IMAGE_DIGEST"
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
- 仅对 Seed 2.5 可选 `VOICE_RUN_ASR_DELAY=low`，默认 `medium`。这是[火山转写档位](https://docs.volcengine.com/docs/doubao-voice/real-time-speech-recognition-best-practice?lang=zh)，与 Fireworks 推理强度相互独立。切换前比较相同双人样本的旁话误停、停声时间、改题和续讲。
- Ultra 直连需要 `VOICE_RUN_NEXUS_KEY` 和从已知订阅账号独立核对的 `VOICE_RUN_NEXUS_ACCOUNT_SHA256`。摘要的输入是去掉 `accounts/` 前缀的账号 ID，不带换行。启动、接听和推理都会校验，成功结果最多缓存 60 秒。确认月度和 5 小时窗口有效且均未用尽。回答固定走 Fireworks 1214 UltraFast、Low。只判断让话的请求使用同一模型关闭推理。拒绝其他模型的流式回执和 OpenRouter 配置。[Nexus 用量](https://docs.fireworks.ai/nexus/plans)可能延后几分钟更新，单次回执的公开价不能证明订阅实际扣款。
- 按需配置 `GOOGLE_API_KEY` 或 `XAI_API_KEY`。缺少密钥的模型不进入目录。试用适配器可单独提供 V Voice Cloud 的表情判断。此引擎没有搜图端点。切换完整站点前需要保留既有的搜图能力并逐项验证。
- `--guarded-comparison` 构建用于获准的合成样本对照，或本人明确同意将转写和回答上下文交给既有订阅接口的限时私测。它需要独立身份、受限的既有推理接口和单独的测试进程。常规包不含该入口，对照包不带部署配方。`comparison: true` 与 `planVerified: false` 表示只能验证旧接口返回的模型，不能证明引擎离开旧接口后可用。
- 长时间私测时，`connectOperator` 的 `jwt` 参数传入读取当前短效身份令牌的函数。每次建连重新检查受众和有效期，身份代理换发后可调用 `refresh()`。新连接就绪后接收新请求，旧请求仍在原连接上完成。短测可以传固定令牌，过期后无法重新连接。试用到期应停止转接进程，避免空闲长连接持续占用实例。

## 连接站点

### Ultra 订阅直连

为候选单独签发 Nexus 密钥。独立核对订阅账号，将密钥通过标准输入存为新的 Secret Manager 版本。引擎只引用固定版本，只有此候选的运行身份需要读取该版本所在的机密。不要给对照服务或站点授予读取权限。签发时核对到期时间。使用 [Nexus CLI](https://docs.fireworks.ai/nexus/cli-reference) 时需要在七天有效期内安排轮换。校验用量不会续签密钥。

1. 将新版本部署为没有默认流量的私有修订版。检查 IAM、编译产物的摘要和服务账号。只在引擎配置订阅凭据，清除对照通道的设置。确认启动日志中 `voice.nexus` 的 `planVerified` 为真、`comparison` 为假。核对模型与识别档位。原生语音和 Ultra 共用进程，订阅校验失败会阻止这个修订版启动。
2. 先验证目录与回声，再经授权使用下方 `refresh` 样本，核对声音、模型、回执与独立测试账本。通过后仅在试用电话空闲、无待结算或待核对账单时切换。保留上一版的访问权限和回退路径。
3. `voice.nexus.check` 仅记录校验阶段、成功与否和耗时。启动、接听、通话间提前复核和推理时补查分别记为 `startup`、`admission`、`advance`、`inference`。有 Ultra 电话接通时，进程共享一次提前复核，通常在上次成功约 45 秒后发起。旧结果最多使用 60 秒，且不越过任何套餐窗口。提前复核失败立即失效。额度耗尽时不会换供应商。
4. 适配器只对拨号时两秒内返回的 500、502、503、504 握手拒绝重试一次。此时还没有发送通话初始化信息。已建立的连接使用下方的续接机制。

### 试用适配器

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

为 `ultra` 追加 `--fixed-status` 可以在回复后播报一条固定的任务失败提示。它不调用 Gateway。测试校验两段语音都有声音、总合成字符数吻合、仅一张回答回执、挂断后预留归零。固定提示由引擎标记，仅凭文案或站点传入的来源不能免除回执检查。新引擎和计量端需配套使用。

### 私测电话的实时讲解

实时语音、讲解和看图推理、DeepSeek 专用图片检索、通话总结都由 Cloud Run 处理。讲解编排、图片筛选、缓存、回看和发送权限留在电话站点。计量服务只保存用量和费率，不在账本保存通话文字、搜索词、图片或链接。切换站点或账本时分别核对两种电话配置。只给下列功能已获授权的飞书私测站点设置这些项。

- 仅在私有引擎中通过 Secret Manager 的固定版本注入 `VOICE_RUN_DEEPSEEK_KEY`。新引擎不分配流量时先确认启动和权限，再在空闲时切换。清除两套电话的 `VOICE_BOARD_API_KEY`、`VOICE_CALL_SUMMARY_API_KEY`、`DEEPSEEK_API_KEY` 和 `VOICE_BOARD_BRAVE_KEY`。站点只需自己的租户令牌。Ultra 继续直连独立的 Fireworks Nexus 订阅。
- 在试用数据库依序应用迁移，包括 `20270101162400_voice_board.sql`。在后台为目标租户选择公开 API 价表，分别勾选 `board`、`deepseek-images` 和 `summary`。切换计量服务和电话程序前，检查无进行中的通话和待结算请求，备份私有配置、部署地址和启动参数。回退时先恢复上一套电话、计量程序和凭据，再撤销新功能。已入账流水不回滚。
- `VOICE_BOARD=1` 和 `VOICE_BOARD_LESSON=1` 同时启用。保留默认的流式绘板，`VOICE_BOARD_STREAM=0` 会关闭它。讲解走流式 `/v1/board`，默认关闭思考。租户未开通时不使用本机模型兜底。
- 这两个入口只允许登录后通过会话校验的来电者。使用 `VOICE_GUEST_CALLS=0` 和 `VOICE_BOARD_AUDIENCE=all`。其他站点按各自的用户范围配置，不能把仅限主人的画板自动开放给其他账号。`VOICE_LESSON_AGENT=0` 只关闭独立课件代理。
- 新通话总结需要记录目录、`VOICE_CALL_SUMMARY_MODEL=deepseek-flash`，可用 `VOICE_CALL_SUMMARY_REASONING_EFFORT=low`。总结走独立的 `/v1/summary`，保留结构化输出并按实际用量独立计费。总结服务会在通话后处理转写，因此仅在已获准的站点打开。旧通话不自动补交。
- `/v1/deepseek-images` 只接受查询词，固定调用 DeepSeek `text_to_image`。每次有结果的成功检索只计一次。历史 `images` 仍对应 Brave。两项都未开通时只尝试与讲解主题匹配的百科配图，不会通过用户的搜索账号补查。图示和文字讲解可照常使用。

每个私测电话启动后，通过本站私有发布套接字执行下列检查。任一能力缺失都要单独核对。此检查不发起通话，也不能证明下游凭据可用。

```sh
set -o pipefail
curl --fail --silent --unix-socket "$RELEASE_SOCKET" http://localhost/status | node scripts/candidate/check-phone-lessons.mjs
```

### 在安装包上复测首音、讲解、插话和长通话

同样需要付费合成测试授权。`scripts/candidate/run-phone-probe.mjs` 只接回环测试站和选定的 Cloud Run 服务。用空白内存账本、固定的合成人员身份和拒绝真实任务的 Gateway。它运行安装包的接听逻辑、播放队列和实际 AudioWorklet 代码。用 48 kHz 模拟音频设备时钟，每 20 毫秒送一帧 24 kHz 麦克风输入。此测试不验证手机权限、扬声器回声、飞书真实登录或任务执行。

从运行本次验收的干净源码目录执行。先验证安装包的摘要和来源。传入的素材目录只包含获准的合成语音，格式为单声道 24 kHz、16 位小端 PCM，每条最多 15 秒。每个场景单独拨一次，测试程序不会自动重拨。

```sh
node scripts/candidate/run-phone-probe.mjs "$PACK_ROOT" "$TLS_DIR" "$PCM_DIR" --paid-synthetic seedrealtime first
node scripts/candidate/run-phone-probe.mjs "$PACK_ROOT" "$TLS_DIR" "$PCM_DIR" --paid-synthetic seeduplex board
node scripts/candidate/run-phone-probe.mjs "$PACK_ROOT" "$TLS_DIR" "$PCM_DIR" --paid-synthetic ultra refresh
node scripts/candidate/run-phone-probe.mjs "$PACK_ROOT" "$TLS_DIR" "$PCM_DIR" --paid-synthetic ultra interrupt
node scripts/candidate/run-phone-probe.mjs "$PACK_ROOT" "$TLS_DIR" "$PCM_DIR" --paid-synthetic ultra long
```

| 场景 | 需要的 .pcm 文件 | 验收内容 |
| --- | --- | --- |
| first | sky | 问白天天空为什么是蓝色的。分别计时到接通和到播放器首次出声。可选三个模型中任意一个 |
| photo | eiffel | 用合成语音要求在讲解板展示巴黎埃菲尔铁塔的实景照片并简要介绍。必须从本次讲解板选图中取得 DeepSeek 图片字节，单独记录首图时延。挂断后用本次合成对话生成总结，核对语音、绘板、搜图和总结四类回执。没有额外的固定搜图步骤。 |
| board | sky | 需要专用的试用站点权限和公开合成问题。运行安装包的字幕、讲解编排、绘板与客户端逻辑。核对问答、首声、第一块内容及与播放的重叠。单张照片需实际取回图片，空标题、空图片框和服务端成功信号不计。挂断后另用固定公开问题验收专用搜图、图片字节、缓存和总结，并逐笔核对账单。该项单独报告，不能当作通话中自动选图的证据。这个测试没有手机屏幕和真实用户的飞书会话 |
| refresh | sky、math | 在接通后 0.5 秒询问天空，20 秒和 58.5 秒各问一次 1 + 8。检查三次实际播放、三张回执、一笔结算。对照 `timing` 和同一实例的套餐校验事件，确认复核是否与回答重叠。用新实例或等待前次校验超过一分钟后再开始 |
| interrupt | long、aside、cut、more | Ultra 讲一个较长的狐狸故事。第二人请身边的人拿水杯。第一人要求停下、改答 3 + 4、只说答案，随后要求续讲。检查旁话未暂停、确实停声、回答 7 和重新出声。故事衔接仍需听录音 |
| long | mark、recall、sky、math、sun、ice、china、cat、check | 约定暗号「白云765」并询问，穿插天空、1 + 8、太阳升起方向、融冰、中国首都、猫叫和简短应答。第 45、60 分钟附近及结束前复述并再问暗号，测试本通对话内衔接。共 62 个问题，运行 75 分 4 秒 |

可以在命令末尾追加一个未占用的输出路径，左声道为合成输入，右声道为播放器输出，双声道 24 kHz、16 位小端 PCM。长测只写入 0–38、2660–2744、3560–3640、4460–4504 秒四段，按顺序拼接。默认不录音。控制台只输出时序、匹配结果和汇总账目，不输出对话文字。

`result.playbackLatency` 统计合成问题的输入结束到播放器第一次输出有声样本的时间。取中间一次或中间两次的均值为中位数，按升序第 ⌈0.95 × 次数⌉ 个值为 P95，`slowestReply` 从 1 开始编号。排除无需回答的旁话，保留重复问题。响应不全时返回 `null`。这项计时不包含拨号、开场问候或实体手机扬声器的额外延迟。

`long` 会检查一次连接续接、每帧输入、回答次数、语音播放异常和单笔结算。第 61 分钟在音频循环外重新请求一次模型目录，检查初始身份令牌过期后能否发出新请求。通过需要进程成功退出且末条 `result.ok` 为真。录音断言、计费回执和供应商套餐核对分别报告。
