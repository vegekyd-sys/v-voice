# 离线回放：用真实通话的审计验证改动

`scripts/replay/audit-replay.mjs` 把一通真实电话的模型事件流，按审计（`voice-text-audit-v1`）记录的时间顺序重放进服务端的 SeedRealtime / SeedDuplex 适配器（`lab/seeduplex-realtime-provider.mjs`）。上游是假 socket，时间是虚拟时钟：不调用任何模型，不联网，不花钱，一通 10 分钟的电话约 0.5 秒回放完。

同一通电话分别用改动前、改动后的代码回放，对比重连、卡住的轮次、被替换和被清掉的回答、回声判定等指标。验证顺序见 [分钟账本](call-budget.md#验证顺序)：单测 → 回放 → 必要时短电话 → 发布分级验收。

## 用法

在 V 上以 openclaw 身份运行。回放用例截自真实通话，含原话：只放在 V 上 `/var/lib/v-voice-candidates/replay-cases/`（0700）或本机被忽略的 `private/` 下，不进仓库；`extract` 要求文件名含 `private`。

```bash
R=/var/lib/v-voice-candidates/call-budget/runner   # 或任一 v-voice checkout
C=/var/lib/v-voice-candidates/replay-cases

# 1. 截取一通电话。生产审计在 /var/lib/openclaw-voice-h5/transcripts/<日期>.jsonl，候选在 <候选>/transcripts/。
#    用 voiceSessionId；captureId 是一次服务运行，候选上通常含多通电话。
sudo -n cat /var/lib/openclaw-voice-h5/transcripts/2026-12-11.jsonl | sudo -n -u openclaw sh -c "cat > $C/.audit.tmp"
sudo -n -u openclaw node $R/scripts/replay/audit-replay.mjs extract $C/.audit.tmp <voiceSessionId> $C/<名字>.private.json
sudo -n -u openclaw rm $C/.audit.tmp

# 2. 回放并对比：每个 --source 是一份 v-voice 源码（改动前、改动后）。
sudo -n -u openclaw node --no-warnings $R/scripts/replay/audit-replay.mjs run $C/<名字>.private.json --source <main 源码> --source <分支源码>

# 每个判定的时间线：
sudo -n -u openclaw node --no-warnings $R/scripts/replay/audit-replay.mjs run $C/<名字>.private.json --source <分支源码> --json --trace
```

`--source` 的目录要有 `lab/` 和可用的 `node_modules`（如候选目录下的 `voice/`）。输出第一列是原通话审计里的数字，之后每列是一份源码的回放：

| 指标 | 含义 |
| --- | --- |
| reconnects | 重连次数 |
| turn-stuck / turn-stuck-held | 卡住的来电者轮次被重连 / 本该重连但因放音、工具未返回等被按住 |
| upstream-stall / reply-stall | 回答中途停住 / 开了回复却一个字没说，被重连 |
| turn-committed | 强制结束来电者轮次（SeedRealtime） |
| clear: response-replaced / reconnecting / other | 播放被清：被新回答替换 / 重连 / 其他 |
| echo heard / echo answer held | 把 V 自己的声音判为回声 / 扣下对回声的回答 |
| caller turns recognised | 识别出的来电者轮次 |

## 回放补了什么

审计不含音频和全部上游事件，缺的部分对每份源码都按同样方式补：来电者麦克风是静音（按通话采样率）；V 的音频按每个回答实测的时长和发送耗时铺成静音分片；既没有音频也没记结束的回复在下一个回复前结束；工具在审计记下交付时返回 `{ok:true}`；交给后台的任务在 `backend.started` 时确认、完成时静默撤下（V 之后说的话在原事件流里）；`host-…` 任务是宿主自己发起的，不当作模型的工具调用。

所以回放看的是「这份代码在这条事件流上怎么判」，不是复现那通电话，也不是验收。改动要看模型自己怎么反应时，再按账本打短电话。

## 第一个用例

生产 12-11 01:10 那通（voiceSessionId `3ea435cb…`，captureId `9dee4baa…`，SeedRealtime，613 s）：后台任务期间上游每 0.4 s 重开一次来电者轮次，6 次 turn-stuck 重连、约 40 次 response-replaced。用例在 V 上 `replay-cases/prod-20261211-0110-3ea435cb.private.json`。回放生产代码（main `2e7c9816`）：

| 指标 | 原通话 | 回放 |
| --- | --- | --- |
| reconnects | 6 | 8 |
| turn-stuck | 6 | 6（其中 5 次与原通话相差 2 s 内） |
| reply-stall | 0 | 2 |
| turn-committed | 8 | 16 |
| clear: response-replaced | 40 | 40 |
| echo heard | 1 | 2 |
| caller turns recognised | 50 | 50 |

与原通话的差异（reply-stall、turn-committed 偏多）来自上面补的部分：静音麦克风让「来电者已安静」的条件更早成立，补出的回复结束也不完全等于真实的。对比改动前后时看两列回放之间的差，不要拿回放和原通话的绝对数比。

## 范围

现在支持 SeedRealtime 与 SeedDuplex（同一适配器）。GPT Live 等其他模型的适配器和 `session.mjs` 整条链路尚未接入；接入方式相同：从审计重建该模型的上游事件，喂给它的适配器。
