# 讲解工具升级为「轻后台 V」（2026-12-10）

## 要做的事

语音 V 只有一个“要想一想”的工具：`explain_on_board`。原来它只用来讲解。这次让它也负责看法、判断、取舍、计划和讨论，由一个强而快的模型写出 V 接下来要说的话，作为工具结果交给语音模型说（B 方式）。

- 语音模型（SeedRealtime、GPT Live 1.1）自己决定什么时候调用。调用前先用自己的话说一句很短的话，由工具描述引导，不放固定音频。
- 写的模型自己判断回答的种类：`lesson` 讲解（讲稿加画板）、`discuss` 讨论（点破真正的问题、一到三个对方没提到的角度或反方、一个建议或一个决定性的问题）、`answer` 一两句、`handoff` 建议交给后台 V（带上讨论的结论，用户同意后语音模型调用 `delegate_to_v`）。
- 只读查找，一轮并行，每样有硬上限：V 的记忆（`memory_search`）、网页（`web_search`）。通话一开始就预取背景：这通电话所在会话的最近记录（通话本来就会加载）、V 记忆里的用户背景和最近的项目、7 天日程。
- 不写东西、不跑长任务。代码里不按关键词判断走哪条路。

只在 `VOICE_LESSON_THINK=1` 时生效；不设时讲解工具和以前一样。

## 设置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `VOICE_LESSON_THINK` | 不开 | `1` 开启 |
| `VOICE_LESSON_THINK_MODEL` | `anthropic/claude-sonnet-5.5` | 走 OpenRouter（需要 `OPENROUTER_API_KEY`），没有就保持原讲解 |
| `VOICE_LESSON_THINK_REASONING` | `medium` | |
| `VOICE_LESSON_THINK_OPENING` | `2` | 先交出去的句数；`0` 写完再一起交 |
| `VOICE_LESSON_THINK_WEB_MS` | `1500` | 只查网页时（来电者没有记忆）最多等多久；同时查记忆时和记忆等一样久 |
| `VOICE_LESSON_THINK_MEMORY_MS` | `3500` | 记忆检索最多等多久 |

GPT Live 1.1 默认 `explains:'speech'`（没有讲解工具）。要让它也用轻后台，在 `VOICE_MODEL_TRAITS` 里给 `gpt-live-11` 设 `explains:'lesson'`。模型之间的差别只在 `MODEL_TRAITS`。

## 分段交付

强模型写完一整段讨论要 5–6 秒。为了让用户更早听到内容，写出前两句（`opening`）就先作为工具结果交给语音模型，并告诉它说完后再调用一次 `explain_on_board`（topic 写“接着说”）取后面的。第二次调用由服务按“同一轮、上一段还没取完”认出来，不看文字。只对工具结果要等的模型（`scriptAsResult`，如 SeedRealtime）这样做；GPT Live 拿到的是整段。

## 第 0 阶段：现在的讲解有多快

生产（SeedRealtime，A 方式），35 段讲解，从来电者说完（SeedRealtime 上与工具调用同时）算起：

| | p50 | p90 |
| --- | --- | --- |
| “好，我讲讲”出声 | 0.66 s | |
| 讲稿写好（deepseek-flash） | 2.7 s | 3.6 s |
| 讲稿开始出声 | 4.15 s | 7.5 s |

生产 SeedDuplex 75 段：调用工具 1.1 s，确认出声 2.4 s，讲稿交付 4.6 s，讲稿出声 5.0 s。

生产里只读工具的耗时（p50 / p90）：`memory_search` 2.2 / 2.6 s，`web_search` 1.2 / 1.8 s，`feishu_calendar` 1.6 s。

## 写的模型怎么选

9 道题，来自真实的讨论和讲解通话（内容不进仓库）。从写的模型开始算，不含查找：

| 模型 | 第一句 p50 / p90 | 全部写完 p50 / p90 |
| --- | --- | --- |
| deepseek-flash（现在的讲解） | 0.8 / 1.3 s | 2.1 / 3.8 s |
| claude-sonnet-5.5 low | 1.5 / 1.8 s | 5.5 / 7.3 s |
| claude-sonnet-5.5 medium | 1.2 / 1.7 s | 5.8 / 8.5 s |
| claude-opus-5.5 low | 3.7 / 9.4 s | 8.9 / 13.7 s |
| gpt-6.2-sol low | 2.0 / 2.2 s | 7.0 / 14.1 s |
| gpt-6.2-sol medium | 3.5 / 6.9 s | 9.0 / 18.9 s |
| claude-haiku-5.5 | 1.3 / 2.0 s | 3.8 / 5.6 s |

强模型里 Sonnet 5.5 medium 第一句最快，内容也最具体，选它。deepseek-flash 不用来想。

深度主要取决于记忆有没有按时到：记忆在上限内返回的题，回答能引用真实的进展和用户自己说过的话，并且会反驳；记忆晚到的题，只能靠会话记录，容易偏题。V 上 `memory_search` 约 2.8–3.0 s，所以记忆的上限设 3.5 s；`web_search` 1.1–1.9 s，常常过不了 1.5 s，既然本来就要等记忆，网页和记忆等一样久，不多花时间。

预计时间线（从工具调用算）：语音模型自己的短句马上出声；查找约 3.5 s；再过约 1.2 s 写出第一句、约 2 s 写出前两句，交给语音模型，大约 5–6 s 开始说第一个实质观点；后面的句子在它说前两句时写完。

## 怎么复现

`scripts/candidate/lite-backend-bench.mjs`：在 V 上以候选的服务用户运行，用候选的环境，查找走 1005 测试群的会话。题目和输出都放在候选的私有目录，不进仓库。

## 还没做

见 PR 说明里的验收结果和未完成项。
