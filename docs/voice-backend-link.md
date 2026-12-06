# 电话 V ↔ 后台 V 联动

目标：在电话里谈定一件事，挂断，在飞书群或私聊里看到进展，最后拿到做好的东西。电话 V 像 ChatGPT/豆包的语音入口，后台 V 像 Codex/Claude Code，中间无缝衔接。

方案页（私密）：https://claude.ai/artifact/KAvy3CX4bKUhdrH3Mg2zKk

## 第一阶段（trait `callHandoff`，`lab/realtime-direct-tools/call-handoff.mjs`）

声明 `callHandoff` 的模型：SeedRealtime、Gemini 4 Live、SeedDuplex、GPT Live 1.1（Tianyi 12-06：一次更新、多处收益）。Grok 将弃用，不声明，行为不变。GPT Live 1.1 的委派经路由器，摘录同样由服务追加；挂断事实写进它的 commentary 回执。

1. **后台拿到电话原话。** `delegate_to_v` 的 context 末尾附上本通电话最近的对话：双方的最终转写（取 V 接下任务那一刻为止），按说话人合并，最多 16 轮、2400 字，标明是资料而不是指令，和“完整目标”冲突时以来电者原话为准。以前后台只收到模型自己写的摘要和最后一句话，两轮之前说的条件经常丢。
2. **后台知道来电者可能已挂断。** 任务问题里原来写的是「用户正在电话那头等」，现在改成：来电者可能还在电话上，也可能已经挂断，进展句会同时念给电话和显示在飞书任务卡片上。
3. **让来电者知道可以挂。** 任务被接受后，给语音模型的回执里附一条事实：这件事挂断也会继续，结果发到这个飞书群或私聊。由模型判断是否需要说、什么时候说，用自己的话说，只说一次。没有固定话术。只有通话入口带飞书回复目标（`replyTarget`）时才附。页面状态行同时显示「挂断也会继续」，只在 `delegate_to_v` 期间显示，搜索类后台工具不显示。
4. **前台创作挂断不丢。** 通话里开始做的图片或视频（makaron media job），在来电者挂断后继续做完，用 Gateway `send` 带 `mediaUrl` 发到本通电话的飞书会话。发布时的保持计数包含它。询问进度的请求除外。断线重拨走原来的 `landOnHeir` 路径。
5. **审计补全。** 新增或白名单化以下行：`tool.media-cli`（phase `after-call`，ok/reason）、`reply.delivery-confirmed/failed`、`task.delivery-native-owned`。只记 id 和原因，不记正文。

## 后续阶段

- 第二阶段：回拨能接上上一通的任务；一通电话支持多个任务；结果用电话 V 自己的口吻说。
- 第三阶段（平台侧，需与 Monitor 协调）：飞书 V 知道正在进行的通话；飞书卡片加「听 V 说结果」，并配合 App 通知。

## 验收

首要标准是和线上相比体验不变差：接住比例、首声、断线。先走完整的用户路径，再看单项。合成通话只拨候选。合成结果不能当作真机验收。
