# Candidate D · 电话与 VLab 共用项目

基线为 Candidate C 的 `11ff7f13`。保留 Ultra、TanStack、语音链路和整套 3D 讲解。实验只接 VLab 的 `makaron`，不部署 Gateway，不绑定飞书或生产 V。

## 如何接着做

每个独立 Candidate 有一个专属项目。后台在自己的工作区用 `projects/<候选名称>/`，电话里的 `/workspace` 挂载同一个目录。项目包含三类文件。

| 目录 | 使用方式 |
| --- | --- |
| `work/` | 双方都能编辑、执行、核对的普通项目文件 |
| `skills/` | 可复用的脚本、测试和技能说明，沿用 C 的按需读取 |
| `widgets/` | 互动讲解。后台可直接创建 `名称.html`，名称用中英文、数字、空格、下划线或短横线，最长 40 个字符。每页最多 64 KiB，使用内联样式和脚本 |

电话打开讲解后，委托会附上原件在后台工作区内的准确位置。后台将修改写入该次委托专用的隐藏草稿。只有匹配会话和运行编号的完成事件才能发布。发布时检查基准文件，保存新版本并保留旧版。冲突时保留草稿。当前画面已关闭、已切换或电话已挂断时不抢回画面。重新拨号可按名称打开最新版。页面运行中的计时、动画和按钮状态不会自动跨通话恢复。

## VLab 的运行边界

- 仅在专用 VLab 实例用独立 Voice 服务和私有入口。按 `vlab-dev/lab/README.md` 取得集成租约后创建项目。核对 `makaron` 实际工作区和 Gateway 进程所见的挂载一致。项目使用专属有限容量文件系统，禁止设备和提权，设置共享组与默认 ACL。不要改动上层目录权限。
- 从同一提交生成 Voice 包和 `scripts/candidate/` 下的实验启动文件。后者不加入常规 Voice 发行包。用 `start-workspace.py --vlab-owner <租约所有者>` 启动独立沙箱。挂载单个项目，单独只读绑定 `widgets/`。沙箱没有网络、产品密钥和上层账户文件。
- Web 用户只需能访问沙箱套接字和发布目录。将同一个 `widgets/` 挂到 `/run/<候选名称>-web/widgets`，用独立状态目录、讲解目录和服务凭据，运行 `start-vlab.mjs`。设置 `VOICE_LAB_NAME` 及匹配的 `VOICE_LAB_SESSION`，只允许 `agent:makaron:explicit:vlab-dev-<候选名称>-<后缀>`。入口和工作区都由服务端指定。
- 实验适配器使用 VLab 本机 Gateway 的 `chat.send` 且 `deliver=false`，只接收本项目任务，拒绝任意工具转发。后台仍使用 VLab 自身的 Agent 权限。不要把电话 Bash 的隔离范围当作后台权限范围。
- `vlab-lease.py` 是 VLab 专用的本机租约服务。使用独立运行目录、独立所有者和受限套接字，按后台任务申请与释放租约。集成环境忙时拒绝新委托。普通语音和项目内编辑不占共享 Gateway 的集成租约。
- 停止前确认没有通话和后台任务，依次停止专属 Web、临时隧道、沙箱与租约服务，再卸载项目并保留镜像。不要重启共享 Gateway。实验用的会话与租约适配器不能直接用于线上。

## 验收

先运行 `node --test tests/voice-vlab-project.test.mjs lab/realtime-direct-tools/voice-workspace.test.mjs`，再运行 `npm test` 与 `npm run check:ios-shell`。在独立入口分别验证后台创建后电话改版、电话创建后后台改版、挂断后续做与新通话打开、后台结果播报。页面以实际按钮回执为准，跨通话以文件内容一致为准。合成音频验收不代表真机麦克风或真人抢话验收。
