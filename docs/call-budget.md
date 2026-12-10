# 合成电话的分钟账本与验证顺序

候选上的合成电话会真实调用实时语音模型、按分钟计费。2026-12-11 起，所有会话共用一份每日分钟账本，并按下面的顺序验证改动。

## 验证顺序

1. **单测**：`npm test`，以及改动处的专项单测（编造数据）。
2. **离线回放**：用真实通话的审计记录把模型事件按时间重放进服务端适配器，对比改动前后的指标，见 [离线回放](offline-replay.md)。不调用任何付费模型。
3. **必要时打短电话**：只有要看模型自身反应（说什么、何时说、怎么接话）时才拨。每个场景一通，30–60 秒（`VOICE_CALL_MAX_SECONDS=60`）。
4. **发布分级验收**：按 [更新指南](UPDATE-GUIDE.md) 的发布分级打验收电话，同样记账。

汇报里写明本次打了几通、共几分钟（`call-budget.mjs status` 可查）。

## 每日上限

按 Asia/Taipei 日历日：SeedRealtime（`seedrealtime`）40 分钟、GPT Live 1.1（`gpt-live-11`）15 分钟，其他模型各 10 分钟。所有会话、所有候选共用。

- 拨号前检查「今日已用 + 本通上限」；超出则拒绝，并在账本记一条 `call.refused`。
- 单通硬上限默认 90 秒，到点由脚本挂断，再过 20 秒仍未结束就结束进程。需要更长（相机 3–5 分钟行程、整课讲解）时显式设置 `VOICE_CALL_MAX_SECONDS`（最多 900），账本会标 `raisedCap`。
- 已用分钟同时统计候选自己的审计（`<候选>/transcripts/*.jsonl` 的 `call.created`..`call.closed`）：旧版脚本、未接账本的浏览器 harness、真机拨候选，都会以「audit only」计入同一额度。
- 超限要先问 Tianyi。他同意后记一条授权，再拨：

```bash
sudo -n -u openclaw node /var/lib/v-voice-candidates/call-budget/call-budget.mjs grant --model seedrealtime --minutes 10 --approval "Tianyi 同意（时间、在哪说的）" --session <会话名>
```

## 拨号

账本在 V 上：`/var/lib/v-voice-candidates/call-budget/ledger.jsonl`（openclaw，加锁追加）。以下脚本拨号前都会预约额度：`app-media-eval.mjs`、`lesson-delivery-eval.mjs`、`uplink-lag-eval.mjs`、`places-shots.mjs`、`frame-detail-eval.cjs`、`proactive-digits-eval.cjs`、`board-bench/call.mjs`。

| 环境变量 | 含义 |
| --- | --- |
| `VOICE_CALL_SESSION` | 必填：发起会话的短名 |
| `VOICE_CALL_PURPOSE` | 这通电话验证什么，一句话 |
| `VOICE_CALL_MAX_SECONDS` | 单通上限，默认 90 |
| `VOICE_CALL_CANDIDATE` | 候选名；默认取入口文件所在的候选目录名 |
| `VOICE_CALL_MODEL` | 浏览器 harness 不指定模型时，页面默认模型的 id |

V 上 `/var/lib/v-voice-candidates/call-budget/runner/` 有一份带账本的脚本（`scripts/candidate/…`），自己分支里的脚本还没接账本时用它拨：

```bash
sudo -n -u openclaw env VOICE_TEST_ALLOW_PAID=1 VOICE_CALL_SESSION=<会话名> VOICE_CALL_PURPOSE="<验证什么>" VOICE_CALL_MAX_SECONDS=60 \
  VOICE_TEST_ENTRY_FILE=/var/lib/v-voice-candidates/<候选>/entry-link.private VOICE_TEST_AUDIO_DIR=<音频目录> VOICE_TEST_OUT=<结果.json> \
  node /var/lib/v-voice-candidates/call-budget/runner/scripts/candidate/app-media-eval.mjs seedrealtime opus 96 2
```

本地 fixture（`VOICE_TEST_COOKIE`，无入口文件）不调用模型，不记账。

## 查询

```bash
sudo -n -u openclaw node /var/lib/v-voice-candidates/call-budget/call-budget.mjs status            # 今天
sudo -n -u openclaw node /var/lib/v-voice-candidates/call-budget/call-budget.mjs status --day 2026-12-10 --json
```

输出各模型已用/允许分钟、通数、进行中的通话、被拒次数，按候选和会话分组，以及只在审计里出现的通话和当天的授权。
