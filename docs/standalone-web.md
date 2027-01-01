# 独立安装包中的 V Voice

`voice-web-feishu.20261220.1` 是 v-distro 的网页与飞书构建。用户可见的更新放在 `lab/gpt-live-h5/web-feishu/changelog.mjs` 的 `WEB_FEISHU_UPDATES`。版本号随导出写入 `voice/manifest.json`。安装包按 Voice 提交和内容摘要固定版本，线上电话节点继续使用独立发布流程。

## 从干净的 Voice 提交导出

使用锁定的依赖和 Node 22，在受信任的构建机上执行以下命令。完整回归在专用测试环境运行。

```bash
npm ci
npm test
npm run test:speaker-native
node scripts/package.mjs --web "$OUTPUT"
```

在 Platform 工作树运行 `node distro/build/voice.mjs "$OUTPUT"`。检查 `distro/runtime/voice` 的两个文件和两端提交，再按 `distro/RELEASING.md` 打包。构建只读版本库和锁文件，不需要登录生产节点或访问任何客户资料。`node scripts/package.mjs "$FLEET_OUTPUT"` 仍导出原产品。

## 站点名称与头像

安装器读取 `V_AGENT_NAME` 和 `V_AGENT_AVATAR`，可用 `V_VOICE_AGENT_NAME` 单独指定电话名称。服务从安装器写入的 `VOICE_AGENT_NAME`、`VOICE_AGENT_AVATAR` 和 `VOICE_AGENT_AVATAR_SHA256` 加载本站名称和已校验的静态图片。浏览器只读取转义后的名称和固定的 `./assets/agent-avatar`，不会拿到原图文件名。个人图片不进入构建。

独立构建在打包时移除表情资源、选择器、上报和请求。`scripts/web-agent.mjs` 在 JSX 编译后、压缩前处理源代码里的称呼，服务端提示词也使用同一站点名称。保持工具名、传输协议、调用者内容和历史原文。新加展示文字时同时测中英文名称、旧通话卡片、长名字和无配置场景。平台入口验证使用 `distro/build/smoke/voice.mjs`，其中包含真实安装文件与模拟会话。

## 运行边界

- 同一份 H5、通话引擎、课件和 Gateway 插件。网页导出步骤在编译时移除原生绑定界面。网页服务不加载固定电话、设备入口、iOS 绑定或电视客户端。浏览器仍可使用受支持的网页相机、麦克风和屏幕能力。通用编解码器、手机回声消除 Worker、WebRTC AEC3 和许可证独立打包。发布前运行安装版的离线测试，校验 HTTP 资源、WebAssembly 初始化与合成音频帧。
- 每个站点有独立的私密目录、签名密钥、飞书应用和模型账号。登录回调只建立身份。Gateway 根据当前身份和会话重新校验成员关系、路由和授权。进入群聊不会获得本机主人单聊的私人工具。网页访客与课件链接不能进入飞书会话。
- 安装器通过私有 Unix socket 核验服务，确认当前进程、提交、网页内容和 Gateway 后写入准入文件。升级先等通话和任务结束，用同一进程的短时锁关闭新拨号，再切换服务。
- `v-ctl voice-status` 检查本地状态。`v-ctl voice-check --feishu` 由操作员显式调用，用已登录的本机主人单聊只读验证路由，不会拨号或发消息。客户域名、OAuth、模型授权与正式通话验收见安装包的 `RUNBOOK.md`。
