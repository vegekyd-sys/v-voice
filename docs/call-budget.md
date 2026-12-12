# 合成电话的分钟账本与验证顺序

候选上的合成电话会真实调用实时语音模型，按分钟计费。所有会话共用一份分钟账本：记下谁、在哪个候选、为什么打了几通、多少分钟，并按下面的顺序验证改动。账本只记录，不设每日上限，也不拦截。

## 验证顺序

1. **单测**：`npm test` 和改动处的专项单测，用编造数据。
2. **离线回放**：用真实通话的审计，把模型事件按时间重放进服务端适配器，对比改动前后的指标，见 [离线回放](offline-replay.md)。不调用任何付费模型。
3. **必要时打短电话**：只有要看模型自身怎么反应（说什么、何时说、怎么接话）时才拨。每个场景一通，30–60 秒（`VOICE_CALL_MAX_SECONDS=60`）。
4. **发布分级验收**：按 [更新指南](UPDATE-GUIDE.md) 的发布分级打验收电话，同样记账。

**合成电话只问问题，不让后台真办事。** 后台连着 Tianyi 真实的日历、消息和账号：「交给后台」「帮我安排 / 排出来」「发给…」「预订」「提醒我」这类话会真的建日程、发消息、下单。合成来电者的台词只问问题、聊天、看画面。regression-suite `places-ab` 里的 `handoff-plan`、`task-followup`、`handoff-hangup` 行程不要再用。要验证交接后台的流程，用单测和离线回放；需要真实电话时，先问 Tianyi。

汇报里写明打了几通、共几分钟（用下面的 `status` 查）。

## 账本记什么

- 每通拨号前记一条 `call.start`：时间、候选、模型、会话、用途、脚本、单通上限。结束时记 `call.end`，含实际秒数和结果。脚本异常退出也会补记；完全没记到结束的，按单通上限计。
- 单通硬上限默认 90 秒，到点由脚本挂断，再过 20 秒仍未结束就结束进程。需要更长（相机 3–5 分钟行程、整课讲解）时显式设置 `VOICE_CALL_MAX_SECONDS`（最多 900），账本会标 `raisedCap`。
- 查询时也读各候选自己的审计（`<候选>/transcripts/*.jsonl` 的 `call.created`..`call.closed`，按 voiceSessionId）。没有账本记录的通话单独列成「audit only」：旧版脚本、未接账本的浏览器 harness、真机拨候选。

## 拨号

账本在 V 上：`/var/lib/v-voice-candidates/call-budget/ledger.jsonl`（openclaw）。以下脚本拨号前都会记账：`app-media-eval.mjs`、`lesson-delivery-eval.mjs`、`uplink-lag-eval.mjs`、`places-shots.mjs`、`frame-detail-eval.cjs`、`proactive-digits-eval.cjs`、`board-bench/call.mjs`。

| 环境变量 | 含义 |
| --- | --- |
| `VOICE_CALL_SESSION` | 必填：发起会话的短名 |
| `VOICE_CALL_PURPOSE` | 这通电话验证什么，一句话 |
| `VOICE_CALL_MAX_SECONDS` | 单通上限，默认 90 |
| `VOICE_CALL_CANDIDATE` | 候选名；默认取入口文件所在的候选目录名 |
| `VOICE_CALL_MODEL` | 浏览器 harness 不指定模型时，页面默认模型的 id |

如果自己分支里的脚本还没接账本，就用 V 上 `/var/lib/v-voice-candidates/call-budget/runner/` 里接好账本的那份（`scripts/candidate/…`）拨号：

```bash
sudo -n -u openclaw env VOICE_TEST_ALLOW_PAID=1 VOICE_CALL_SESSION=<会话名> VOICE_CALL_PURPOSE="<验证什么>" VOICE_CALL_MAX_SECONDS=60 \
  VOICE_TEST_ENTRY_FILE=/var/lib/v-voice-candidates/<候选>/entry-link.private VOICE_TEST_AUDIO_DIR=<音频目录> VOICE_TEST_OUT=<结果.json> \
  VOICE_TEST_BASE=http://127.0.0.1:<候选端口> node /var/lib/v-voice-candidates/call-budget/runner/scripts/candidate/app-media-eval.mjs seedrealtime opus 96 2
```

本地 fixture（`VOICE_TEST_COOKIE`，无入口文件）不调用模型，不记账。

## 查询

```bash
sudo -n -u openclaw node /var/lib/v-voice-candidates/call-budget/call-budget.mjs status            # 今天（Asia/Taipei）
sudo -n -u openclaw node /var/lib/v-voice-candidates/call-budget/call-budget.mjs status --day 2026-12-10 --json
```

输出各模型的分钟数、通数、进行中的通话，按候选和会话分组，以及只在审计里出现的通话。
