# iOS 主屏「Relay 用量」

打开 V Voice 一次，保存个人入口后，在主屏添加 V Voice 的「Relay 用量」。2×2 小号用四根等长刻度显示各订阅已用比例和最近一次重置。4×2 用大字显示剩余比例最低的有效窗口，其重置时间用小字标在下方，右侧和小号一样显示各套餐的已用比例及进度条，下方显示对应窗口的重置时间。4×4 按订阅分为四格，每格显示有效窗口的剩余比例和各自的重置时间。中号和大号将 DeepSeek 余额单列在底部。时间使用手机所在时区。窗口重置后等下一次采样，快照满一小时后显示「待更新」。WidgetKit 决定实际刷新时机。

已添加的小组件可能还保留着升级前的快照。新版可点右上角刷新，或打开 V Voice 请求刷新已有小组件。中号和大号右上角显示服务器采集时间。手动刷新只读取快照，定时采集的间隔不变。切换或移除账号后请求立即更新。

服务端按 Codex、Claude Code、Gemini、Fireworks、Grok 的顺序选择最多四个有有效读数的订阅。零用量和已用完的账号都算已接入。无读数、窗口全部过期或采集失败时由下一项补位，下一次读到有效数据后恢复原优先级。不足四个有效账号时保留状态占位。各尺寸统一显示 Fireworks，小号和中号的固定宽度名称栏支持长名称自适应。中号左侧仍突出入选订阅中余量最低的窗口。

V 的独立定时任务每 15 分钟写入一个权限为 0600 的原子快照。Voice 只读取快照。来源如下。

| 来源 | 读取方式 |
| --- | --- |
| Codex | 现有 Codex Relay 的签名 POST /v1/usage，按其实际窗口时长显示 |
| Claude Code | 以 V 上已登录的 Claude Code 运行只读 get_usage 控制请求，读取五小时和周限额。已在 2.1.280 验证，CLI 接口为实验性 |
| Fireworks Nexus | 参照 [Nexus CLI](https://github.com/fw-ai-external/nexus-cli/blob/e9d7094e446377fe7a81a50a44f7a2c54cdfa7fa/packages/setup-cli/lib/fireworks/credit-standing.mjs)，用 verifyApiKey 和精确邮箱过滤定位唯一用户，读取 nexusPlanUsage 的 monthly、rollingWindow 的 usedPercent 和 endTime。只展示套餐额度，超额时剩余为零。usageSavings 的公开标价估算与额外钱包余额均不作为订阅额度 |
| Grok | 复用 V Gateway 的 usage.status，读取 xai 订阅窗口的 usedPercent 与 resetAt（Unix 毫秒）。与 V 的用量显示同源 |
| Gemini | 可选 Scene Gemini Relay 的签名 GET /v1/status，将剩余比例换算为已用比例。未配置显示「待接入」 |
| DeepSeek | 采集器若配置 DEEPSEEK_API_KEY，读取官方 GET /user/balance，否则读取 V Gateway usage.status 的 balance 项。显示账户原币种余额。两个接口都没有今日实际扣费字段 |

服务端仅接受从默认个人入口凭据派生的只读用量令牌。设备授权仍检查到期、撤销和入口变更。App 将令牌与目标地址写入 App 和扩展专用的 Keychain group，删除个人绑定时清理。绑定仍保存在 App 原先的 Keychain group。真机分发时两个 target 均需在 provisioning profile 中启用对应的 Keychain Sharing。

### V 节点配置

正式发布时，在运行个人 Voice 服务的节点从同一发布产物安装采集器及 timer。示例以现有运行用户 openclaw 为准。若安装布局不同，可用 systemd override 调整 EnvironmentFile 和 CLI 路径。

```sh
sudo install -D -m 0755 scripts/relay-usage/collect.py /usr/local/lib/v-voice-usage/collect.py
sudo install -m 0644 scripts/relay-usage/nexus.mjs /usr/local/lib/v-voice-usage/nexus.mjs
sudo install -m 0644 scripts/relay-usage/v-voice-usage.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now v-voice-usage.timer
sudo systemctl start v-voice-usage.service
```

unit 使用现有 Codex、Gemini Relay 的私有 EnvironmentFile，仅向回环地址签名请求。若本机端口不同，可在 root 私有的 /etc/v-voice-usage.env 中配置 VOICE_USAGE_CODEX_PORT。DeepSeek 可在同一文件配置其账户 key。可用 VOICE_RELAY_USAGE_FILE 覆盖 Voice 服务的快照路径，默认 /var/lib/v-voice-usage/snapshot.json。已支持 Relay 用量的客户端沿用 v1 快照，更新 Voice 服务及采集器后即可收到 Fireworks 数据。旧版小号和中号卡片可能截断长名称，完整显示需更新 Widget 扩展。

采集器以 openclaw 用户运行同目录下的 nexus.mjs，复用 Voice Ultra 的 fireworks-nexus 托管凭据和受保护的请求通道，只向 api.fireworks.ai 发起只读 GET。无需另存密钥。适配器绑定当前 OpenClaw db91.6 的模块导出，平台升级后需复验下列命令是否仍输出 ready 及有效窗口。模块不匹配或凭据保护检查失败时仅该项不可用。

```sh
sudo -n -u openclaw node /usr/local/lib/v-voice-usage/nexus.mjs
```

停用采集时停止 v-voice-usage.timer。数据停止更新后组件会显示待更新。回滚原生包不影响原有的个人绑定。
