# V Voice 独立试用网站

本版只用于受保护的 Preview。[首尔验收记录](releases/voice-cloud-20270101-portal/acceptance.md)包括三种模型的实测和对账方法。网站、电话和账本在同一分支维护。兼容的网页修复可以单独发布，保留站点使用的 Preview 版本和回退地址。客户安装包只有连接器，个人 V 和 Mirror V 由站点配置和素材区分。普通电话、Gateway、正式支付及其他产品的数据库均不参与。

| 部分 | 职责 |
| --- | --- |
| Vercel Preview | 客户登录、账户激活、设备配对、模拟支付、充值审批、租户配置、明细导出和异常核对 |
| Supabase PostgreSQL | 私有租户、价表版本、登录凭证摘要、订单、追加式流水、预留、复核和审计 |
| 站点试用服务 | 验证原有电话身份、把站内账单入口转到固定 Preview、计量和补交未确认的最终回执 |
| Cloud Run | 语音处理、打断和现有模型调用。与客户的数据库和网站登录凭据隔离 |

## 建立试用环境

1. 建独立数据库和仅 Preview 可用的项目配置。按时间顺序执行 `supabase/migrations/*voice*.sql`，每份迁移在一个事务内执行。私有 schema `voice_trial` 不加入 Data API 的暴露列表，不给匿名或已认证的浏览器角色授权。执行迁移的数据库管理员与运行身份分开。
2. 在受保护的终端为 `voice_web` 设置独立登录口令，使用 `\password`，启用 LOGIN。计量采用每站一个继承 `voice_meter` 的独立 LOGIN，名字以 `voice_meter_` 开头。`voice_meter` 本身保持 NOLOGIN。站点用各自的登录名连接，不能通过 SET ROLE 模拟站点。仅授予计量函数的执行权。两个角色都应设置短的 statement_timeout。
3. 取得 [Supabase 根证书](https://supabase.com/docs/guides/platform/ssl-enforcement)。网站和计量服务分别使用自己的 `host`、`ref`、`password`、`ca`。连接走 Supavisor 事务端口，校验证书和主机名，禁用预编译缓存。站点的 `database.principal` 填该站专用的计量登录名。不要把项目默认数据库连接串放入程序配置或浏览器。
4. 用全新目录运行 `node scripts/package-voice-preview.mjs "$WEB"`。只上传该目录中的一个编译后函数、部署配置与包信息。在 Vercel 将 `VOICE_TRIAL_WEB` 配为 Preview 的敏感 JSON 变量，除网站数据库四项外填入 `tenant`、`origin`（安装站点的 HTTPS 源）、`services` 和 `proxy`（独立随机 32 字节十六进制）。保持登录保护。部署用 `vercel deploy --environment preview`，确认实际运行区域与数据库同区。函数会拒绝非 Preview 环境。仅在配对的引擎已接入云端讲解、专用搜图和总结后，使用部署级变量 `VOICE_TRIAL_BOARD=deepseek` 显示这三项可用服务。是否启用由各租户的配置决定。模型密钥不进入网站或数据库。
5. 连接器和云端服务仍按[构建及验收](voice-cloud.md#构建及验收)操作。站点在原有 `VOICE_PORTAL_CONFIG` 外设置 `VOICE_TRIAL_HOSTED_FILE`，指向私有 JSON 文件。其字段为 `database`、`proxy`、`deployment`（当前不可变的 Preview HTTPS 源）和 `protection`（项目专用的 Vercel 自动化访问凭据）。配置文件只允许服务身份读取。该模式只接受 `trial=true` 和 `edge.worker=cloud-run`，同时配置 Stripe 会拒绝启动。
6. 站点沿用 `/console/` 的本机反代，保留安装站点的 Host、HTTPS 来源和可信代理覆盖的真实 IP。私测入口如使用子路径，应同时重写 HTML 基础路径、同源飞书授权路径和 Cookie Path。转发程序只接受固定资源和接口，过滤无关 Cookie，签名绑定路径、时间、会话、视图和请求内容。飞书所有者证明在站点验证。独立网站登录仍需账号或设备配对，登录本身不赋予拨号权限。
7. 通过管理后台邀请用户。用户激活后可使用密码登录、改密和退出。管理员在 `/admin/` 发起设备配对，运营人员确认本人设备后运行下述批准命令。设备码有效期三分钟且只能使用一次。确认客户设备必须额外指定租户，不能让用户自己选租户。

## 导入与绑定

网站和计量端通过事务池访问数据库时，单条连接只允许一条在途查询（`max_pipeline: 1`）。并发靠不同连接处理。复验时同时查账和刷新概览，逐项核对带编号的应答，不能只看请求是否返回成功。网络错误后只允许自动重试读取，写操作须按原流水号核对。

`scripts/voice-trial-operator.mjs` 只供离线操作，禁止部署到网站。操作端设置 `VOICE_TRIAL_PROJECT` 为刚创建的目标项目标识、`VOICE_TRIAL_CA` 为根证书路径、`VOICE_TRIAL_ADMIN_FILE` 为对应项目的私有环境文件（权限 0600，仅需 `SUPABASE_PROJECT_REF` 和 `POSTGRES_URL_NON_POOLING`）。`VOICE_OPERATOR` 使用独立的操作人标识。数据库管理凭据不下发到站点。

```sh
umask 077
node scripts/voice-trial-operator.mjs extract "$SOURCE_PORTAL_CONFIG" > "$PRIVATE_SNAPSHOT"
node scripts/voice-trial-operator.mjs restore "$SITE" < "$PRIVATE_SNAPSHOT"
node scripts/voice-trial-operator.mjs status "$SITE"
node scripts/voice-trial-operator.mjs bind "$SITE" "$METER_ROLE"
node scripts/voice-trial-operator.mjs approve "$STAFF_DEVICE_CODE"
node scripts/voice-trial-operator.mjs approve "$CUSTOMER_DEVICE_CODE" "$SITE"
```

提取只在旧站点或其私有备份上运行。导入只支持单租户、无未决款、无旧账号和订单、仅有期初积分和已确认公开价通话的早期试用账本。遇到其他数据应中止迁移并单独对账。登录态、授权码、记忆、音频和对话内容不随账本导入。重复导入必须与每笔原始流水和版本完全相符，禁止覆盖后来的变动。新站点可通过后台创建并单独绑定。

## 结算与回退

- 每个站点只有一个活动计量进程，在占有端口、补交最终回执和核对未完成会话后才允许新通话。通话开始核对凭据、租户状态、配置版本、并发和积分。按秒更新预留，音频帧不等待数据库请求。
- 充值、审批、扣费和异常处理按租户锁定。微积分使用整数。公开价表按用量汇总原价后乘二，不把订阅套餐摊销当成客户单价。模拟支付只按服务端套餐入账。真实扣款、退款和清算不在本次范围内。
- 最终用量先保存在站点私有的 `.outbox`，云端按通话 ID 只结算一次，成功后清除本地回执。未交清时拒绝新增通话。若进程在生成最终回执前中止，用最近检查点生成待核对记录。管理员可确认或免收。
- 切换前确认两种配置的通话与后台任务均为空，关闭新会话准入，备份原进程定义、版本、配置和账本，核对最终快照。新服务启动后查验两套目录、网站入口、余额和预留，再开放准入。保留原包和原私有配置。若切换失败且云端还没有新增交易，可在准入关闭时恢复原进程。产生新交易后不能直接启用旧 SQLite 余额，必须保留云账本，回退到兼容版本或先逐笔对平。
- 验证使用 `VOICE_PG_BIN="$(pg_config --bindir)" node --test tests/voice-postgres.test.mjs`，需要非 root 身份及本机 PostgreSQL 服务端工具。测试自建临时 Unix socket 集群，使用合成数据。实模型验收另见[通话复测](voice-cloud-run.md)，只在获准的独立测试租户中设置 `VOICE_PROBE_TRIAL_FILE`，其内容为测试租户、专用站点令牌、计量配置和独立 outbox 路径。测试通过同一 PostgreSQL 计量接口核对实际回执。
