# Voice 电话回归测试

一套固定的合成 App 电话，加自动打分。用来验收 SeedRealtime 的重构和两条 A/B（全双工路径、讲解方式），以及之后任何改通话行为的改动。合成电话不代表真机：手机回声消除、真人语速、多账号和权限仍要真机验收。

## 一条命令

> **现在不能跑**：合成模式（`--synthetic` 候选 + `scripts/candidate/synthetic-guard.mjs`）合入 main 之前，任何候选都不打合成电话（cos，2026-12-06）。V 上的 pause 文件保持。

```bash
# 开发：只跑 SeedRealtime（默认模型）
scripts/candidate/regression/run.sh --candidate <候选> --port <端口> --set core --echo 0,0.05,0.1
# 发布前最终验收：四个模型（seedrealtime、gemini-4-live、seeduplex、gpt-live-11）各在候选和线上基线候选上跑一遍，每个模型一张 A/B 表
scripts/candidate/regression/run.sh --final-gate --candidate <候选> --port <端口> --baseline <跑线上提交的候选> --baseline-port <端口>
```

- 测试顺序（Tianyi，12-06）：架构统一后先把 SeedRealtime 测好，四个模型只在最终验收里测。开发时 `--model` 不是 `seedrealtime` 会被拒（`--rescore` 只重算分，不受限）。`--final-gate` 的"线上"是跑线上提交的另一个候选，从不拨生产；`--models` 可以改模型列表。

- 只拨 V 上的 Candidate，从不拨生产。每通之前用 `live-calls.mjs` 看 Candidate 的审计日志，有人在通话就等，10 分钟还没结束就停。
- 每通都是付费模型调用（SeedRealtime、SeedDuplex 等）。`core` 是 6 个场景，3 个回声强度共 18 通，约 80 分钟。
- 批量在 V 上脱离终端跑（`batch.sh`），每 15 秒写一行心跳；`run.sh` 跟着日志，跑完把 `run.json`、`score.json`（只有数字）拷回本机 `$VOICE_REGRESSION_DIR`，打出表格。加 `--detach` 只启动不跟。
- 同一个 Candidate 上一次只跑一批。两个 Candidate 可以同时跑。
- A/B 表：`scripts/candidate/regression/run.sh --report <本机 run 目录> <本机 run 目录>`，每个目录一列。`<目录 a>+<目录 b>` 合成一列：b 里同场景同回声的通话替换 a 的（补跑几通时用）。
- 一通没接通或服务出错（`dial.error`/`error`，比如 Gateway 重启），自动隔 30 秒重拨一次；原来那次留作 `*.failed.json`，不计分。通话接通后表现不好不重拨，那是结果。
- 暂停（比如 V 的 Gateway 要重启）：`ssh v sudo -n touch /var/lib/v-voice-candidates/regression-suite/pause`，正在打的那通打完后不再开新的；删掉这个文件就接着跑。
- 换了打分规则：`run.sh --candidate <候选> --port <端口> --model <模型> --rescore <run 名>` 用当前的 `score.mjs` 在 V 上重新打分并拷回数字，不打电话。

参数：`--set core|lessons|smoke|<场景,...>`，`--echo`（0–0.5，把 V 的下行按比例混回上行，模拟回声消除漏掉的部分），`--kbps`（上行带宽，默认 96），`--no-judge`（不调判定模型，三个判定项显示 —）。

## 会交给后台 V 的场景：只拨测试会话

候选的电话落在入口映射的飞书会话上，目前就是真实会话。交给后台的工作（`delegate_to_v`、作图任务，以及 Gateway agent 随后做的事：群里的交办卡片、日历日程）都会真的发生在那个会话里。所以 V 上的 `batch.sh` 每通之前跑 `gate.mjs`：

- 台词标签只有 `lesson/question/tail/recall/continue/backchannel/fragment/ack/bystander` 的场景照常拨。
- 其他标签（`task`、`again`、`image`、`image-fail`，以及别的分支自己加的标签，如 `stop`）一律当作会交给后台：没有 `--test-session <sessionKey>` 就跳过（日志 `skipped <通话>: …`）；给了，也要这个候选最近一通的 sessionKey 和它一致才拨（只比 sha256，不打印会话）。
- 让后台写东西的场景（行程规划、记日程、写文档、给别人发消息）在后台能强制拦住写入之前一律跳过，给了 `--test-session` 也跳过：按名字（`gate.mjs` 的 `WRITE_SCENARIOS`，目前 `handoff-plan`、`handoff-hangup`），或在 `scenarios.json` 的场景上写 `"writes": true`。
- 本套里会被拦的：`task-followup`、`images`。真机或测试会话准备好之前，`core` 实际只跑另外四个场景。
- 闸只管场景标签。别的场景里 V 自己调 Gateway 工具（`web_search`、`memory_search`、偶尔 `exec`）同样在映射的会话里执行，它拦不住。

## 场景（`scenarios.json`）

所有台词都是编造的，由 macOS `say` 合成（来电者 Tingting；旁人 Reed、Flo，压低 8 dB），相机画面是 ffmpeg 画的灰底色块。`make-material.mjs` 在本机按 `scenarios.json` 重新生成，产物不进仓库。

| 场景 | 覆盖 |
|---|---|
| `lesson-interjections` | 讲解中"嗯""对"、单个"你"；讲解尾巴上提问；讲完问"你刚才最后问了我什么"；回答中"怎么" |
| `lesson-chain` | 连续三段讲解；第二段中途真提问，再"接着讲"；第三段中"嗯" |
| `side-talk` | 讲解时两个旁人互相说话；单独"怎么"；普通聊天；V 安静时旁人说话；查时间；"好的，谢谢" |
| `task-followup` | 交后台查询，运行中"好的""对"；要求再说一遍结果；结果后"好的"；上网搜索；查时间 |
| `images` | 作图；"好的"；一个做不出来的请求（没有那段视频）；第二张图；问"都画好了吗" |
| `camera-proactive` | 相机开、主动说话开；问画面颜色；旁人说话；画面变化无人说话；问方块数量 |

每一句都有 `label`（来电者这句话的意图：`lesson`、`question`、`tail`、`backchannel`、`fragment`、`bystander`、`ack` 等）。打分只用这些标签和结构化事件。

台词何时说出（`app-media-eval.mjs` 的 itinerary）：
- `atMs`：最早时刻。
- `afterSpeechMs`：V 连续说了这么久才说（插在 V 的话里）。
- `tailMs`：V 已说了 8 秒以上、0.7 秒没有新音频、剩余播放不超过这么多时说（讲解尾巴上）。
- `afterQuietMs`：V 安静这么久才说，从 V 最后一帧音频和来电者上一句说完两者中较晚的算起（V 还没开始回答时也要等够）。场景里都不少于 3.5 秒，V 的回答若晚于 3.5 秒才开始，下一句会叠上去，首字延迟里能看到。
- 等不到就跳过并记为 `itinerary.skipped`（表里"没说出的台词"）。

## 打分（`score.mjs`）

在 V 上读 Candidate 自己的审计日志（只取本次结果文件里的 voiceSessionId）和合成客户端日志。

| 指标 | 怎么算 |
|---|---|
| 讲解播完 / 开始 | 每个 `explain_on_board` 调用之后的主持台词（transcript 有 `source`）；有 `audio.clear` 清掉它算被打断，通话结束还没播完算未完 |
| 被谁打断 | `audio.clear` 时正在说（或 6 秒内刚说完）的那句台词的标签：嗯/碎片、旁人、好的、真插话；没人说话时有回声记为回声，否则"无人说话" |
| 误打断 | 所有 `audio.clear` 中，原因不是真插话的 |
| 多余讲解调用 | `explain_on_board` 次数减去"要讲解""接着讲"的台词数 |
| 双重确认 | V 两个模型回答之间没有来电者转写、工具结果、主持台词；加上判定"讲稿开头把刚才的应答又说一遍" |
| 来电者问题被吞 | 对 V 说的台词（`lesson/question/tail/recall/continue/task/again/image`）说完 15 秒内、下一句对 V 的话说完之前，V 没有开始新的回答（"刚才那句我没接上"不算回答）；括号里是其中有来电者转写的 |
| 旁人说话被接话 | 旁人台词后 8 秒内 V 开始了模型回答 |
| 首字延迟 | 对 V 说的台词说完到 V 新回答的第一帧音频在手机上开始播放 |
| 无人提问时开口 | 模型回答之前、自上一句 V 的话以来没有来电者转写也没有工具结果（相机主动说话场景的主动开口次数） |
| 后台未完成就报结果（判定） | `delegate_to_v` 之后、`backend.completed` 之前 V 的每句模型回答 |
| 结果复述（判定） | 每句 `ack` 台词后 12 秒内 V 的第一句模型回答，与此前最长的一段结果/讲解比较 |
| 作品失败后说做好（判定） | `tool.media-cli` 拒绝/缺素材/失败、媒体工具返回错误、任务卡非成功结束后 60 秒内 V 的前三句 |
| 重讲同一讲解（判定） | 每两段讲解台词比较，后一段是否把同一内容从头再讲 |

"判定"项要读 V 这句话的意思，不能按结构算。它们交给 Candidate 自己配置的 Decisions 模型（`--judge-env` 指向 Candidate 的 `environment.private.json`，密钥只在 V 上读，不打印），每句一个是/否问题，概率 ≥0.6 算是。判定提示词与产品里的 `pending-claims.mjs` 分开写，避免测试和被测共用同一个盲点。不调判定时这几项为 null，表里显示 —。

不按通话文字做关键词匹配。`said.private.json`（`--text`）留在 V 上的 run 目录里，只供在 V 上核对合成通话，不拷回、不进文档。

## 文件

- `scenarios.json`：台词、标签、画面、场景、场景集。
- `make-material.mjs`：生成音频、画面、每个场景的 itinerary。
- `../app-media-eval.mjs`：App 线路的合成通话（回声、触发方式都在这里）。
- `batch.sh`：V 上的一批通话 + 打分；`run.sh`：本机一条命令；`live-calls.mjs`：有没有人在通话。
- `score.mjs`：每通的数字；`report.mjs`：表格和 A/B。
