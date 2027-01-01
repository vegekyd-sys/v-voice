# Changelog

## 候选版本 · 讲解、搜图和通话总结分别计费（voice-cloud.20270102.1）

- 两种私测电话共用同一安装包，讲解、看图、专用图片检索和通话总结都通过 V Voice Cloud。站点继续负责权限、讲解编排、图片缓存和回看。
- 使用 DeepSeek Flash 的实际输入、缓存和输出回执。专用图片检索只对返回非空结果的成功请求计费。三项在客户明细和管理后台分开列账，统一按 API 原价 × 2 试算。
- 修复同时查看多份账单时偶发的查询超时。已打开的页面遇到新服务时会提示刷新，避免将未知用量显示成通话秒数。
- [管理与核验方法](docs/voice-cloud-run.md#私测电话的实时讲解)和[首尔实测](docs/releases/voice-cloud-20270102-board/acceptance.md)。新请求不占用通话并发，不追扣旧通话。

## 候选版本 · 恢复通话中的实时讲解（voice-cloud.20270101.4）

- 首尔两个私测电话恢复实时讲解和新通话的总结。发布检查分别核对已登录来电者能否使用讲解板、流式绘板和通话总结。
- 修复 SeedDuplex 接收讲解任务时可选参数被传成空值、语音连接可能中断的问题。
- 租户未开通专用搜图时跳过该接口，保留按主题匹配的百科照片。合成电话验收会检查客户端收到的内容，只有空图片框时不会通过。
- [首尔私测配置和验证](docs/voice-cloud-run.md#私测电话的实时讲解)。原有历史记录保持不变。

## 候选版本 · 电话和网站共用同一本账（voice-cloud.20270101.3）

- 独立网站和管理后台支持受保护的 Vercel Preview。登录、租户配置、邀请、试用充值、审批、审计和通话详单存放在 Supabase 的私有 PostgreSQL 表中。
- 试用可选模拟支付或申请审批。套餐由服务端定价，订单、积分变动和审批记录一起提交。模拟支付不接入真实商户。
- 管理后台重新打开时优先显示本站绑定的租户。客户页只列出共用该账本的个人 V 和 Mirror V 电话入口。
- 首尔试用接入点可使用独立的计量身份。开通、占用额度和结算按租户串行核对，失败的最终回执保存在站点，恢复后按原通话 ID 重交。通话音频继续通过 Cloud Run。
- [候选部署与验收](docs/voice-trial-preview.md)。仅限试用，未改动正式电话或 Gateway。

## 候选版本 · Ultra 直连和长通话响应（voice-cloud.20270101.2）

- 首尔候选的 Ultra 可以从 Cloud Run 直连 Fireworks Nexus。通话中提前核对套餐并复用加密连接。额度耗尽、身份不符或复核失败时，禁止使用上一次校验结果继续推理。
- 首次握手在两秒内收到 HTTP 500、502、503 或 504 时，仅在建立通话前再试一次。鉴权失败不重试，已开始的语音和工具请求不重放。
- [首尔候选配置与订阅复测](docs/voice-cloud-run.md)。客户账单继续依据公开 API 价计算并乘以二。

## 候选版本 · 长通话续接与 Ultra 插话处理（voice-cloud.20270101.1）

- 独立语音引擎支持在首尔 Cloud Run 运行。站点在连接到期前尝试续接，沿用原有电话入口、配置和试用账本。
- 同实例续接时保留实时语音状态。Ultra 切换实例时只在交谈间隙尝试接续最近对话，通话用量按一次拨号结算。
- Ultra 可选用火山 2.5 流式识别。播放过程中可以根据插话内容提前暂停，听完再决定是否回答。仅控制播放且没有对外回答的判断，不会因缺少回答回执而冻结账单。
- Ultra 的固定问候和任务提示按实际播报的合成字符计费。普通回答缺失回执、用量冲突或合成失败时，账单仍需核对。
- [首尔 Cloud Run 配置与回退](docs/voice-cloud-run.md)。试用适配器继续在站点结算，通话时长上限由电话端单独配置。

## 候选版本 · 同一套电话，自选头像与表情（voice-cloud.20261231.4）

- 个人 V 和 Mirror V 使用同一份 Web 和飞书安装包。站点可单独设置名称、默认模型、音色、头像和表情素材。配置不改变账号、权限、记忆和后台任务。
- V Voice Cloud 在通话内提供可选的表情判断，使用云端管理的 DeepSeek 直连凭据。按普通输入、缓存输入和输出回执分别计量，随通话结算。静态头像不调用此服务。
- 已配置的试用站点可以在客户网站对比两种电话，切换对话示例、打开电话或复制飞书入口。[部署与更新说明](docs/voice-cloud.md#一份安装包与站点配置)。

## 候选版本 · 按模型核对语音费用（voice-cloud.20261231.3）

- 独立网站支持按公开 API 价表计费。管理员可以核对原币单价、两倍售价和积分，调整用量试算费用。客户可以查看各计费项的积分单价。
- Ultra 根据 Fireworks Ultra-fast 的输入、缓存输入、输出单价计算推理费用，另计语音识别与合成。语音模型分别按接通时长或音视频用量试算，讲解搜图按成功检索计数。
- 保留历史费率与账单。单笔服务合计原价后再取整，避免微小单价逐项取整导致多扣。[计价范围与来源](docs/voice-cloud.md#公开价表与试算)。

## 候选版本 · 飞书电话与通话账单（voice-cloud.20261231.2）

- 试用站点支持将飞书的常规电话入口切换到连接器。切换后按飞书原会话权限读取本站保留的旧纪要、画板和图片。
- 网站自动刷新通话状态和账单，详情展示本地通话时间和时长。可登记切换前的直连通话，单列为未计费并支持筛选和导出，保留原余额与用量。
- [切换、核对与回退](docs/voice-cloud.md#飞书默认入口切换)。

## 候选版本 · V Voice 客户网站与管理后台（voice-cloud.20261231.1）

- 同步主线至 #510，修复网页版打包遗漏的 Opus 预加载模块。已开通的连接器可以从电话设置进入独立网站。正式电话、iOS、电视版本登记保持不变。
- 可邀请客户设置密码，独立域名和客户电话之间可按租户跳转，已绑定的同源站点可选择飞书所有者登录。客户可查用量、单价、充值和导出 CSV，管理员可开通租户、核对异常账单、审批与调账。
- 试用与正式账本隔离。试用走积分申请，另提供 Stripe Checkout 支付与退款核对。首尔接入旧语音接口，按接入点的用量试算，不收真钱。
- [操作与验收说明](docs/voice-cloud.md)。

## 候选版本 · 独立语音服务（voice-cloud.20261226.1）

- 只在 Cloud 连接器版本提供。签入飞书后可选择已开通的 Ultra、豆包 SeedDuplex、SeedRealtime、Gemini 4 Live 和 Grok Voice 3.0。GPT Live 保留本站登录。讲解配图可通过语音节点搜图。
- 管理员可开通租户、轮换密钥、配置服务和单价、调整试用积分、核对并导出账单。Ultra 推理使用托管的 Fireworks Nexus 订阅。试算按成本的两倍记账，未接入支付。
- [部署、数据边界和验收](docs/voice-cloud.md)。个人版与原安装包的发布版本保持不变。

## 2027-01-01 — iPhone 上也能选 X（voice-x.20270101.3）

- 仅已开通的本人「我的 V」入口可手动选 X。沿用原设备绑定和网页同一套 OpenClaw 会话、工具、技能与工作区，默认保持 Ultra。
- 现有 App 在通话中展示工作进度和互动讲解。页面按需取回互动内容，只在实际打开或点按后回传结果。无需重新安装或绑定。

## 2027-01-01 — 个人网页电话选用 X（voice-x.20270101.2）

- 个人网页入口手动选 X 时，直接通过 OpenClaw 使用同一会话的工具、技能和工作区，电话和后台可以接力修改项目。查工具、编辑、运行、展示都有进度提示。
- X 沿用 Ultra 的单路收音和插话处理，支持多轮工具调用、查询和改需求。互动网页按版本保存，重新打开时核对文件内容。
- 默认模型仍是 Ultra。未开通的电话、公共入口、原生设备与课程入口不开放 X。网页服务可独立关闭试用。

## 2027-01-01 — X 同步网页电话的收音和插话处理（voice-x.20270101.1，仅 VLab）

- X 与同入口 Ultra 使用单路火山 2.5 识别。判断插话时结合最近的对话和已播放的进度，已完成的工具结果仍可用于续接。

## 2026-12-31 — X 在旁话后接回多步任务（voice-x.20261231.12，仅 VLab）

- 工具返回后，若下一步被新声音打断，X 保留已完成的结果。等说话人讲完，判为旁话后再决定下一步。识别撤回也能续接，不重放中断前的草稿。

## 2026-12-31 — X 核对正在显示的程序版本（voice-x.20261231.11，仅 VLab）

- 程序改版后可直接按文件路径展示，核对当前页和实际显示的画布宽高。重复打开同一版或反复检查相同结果时使用现有空转检测。

## 2026-12-31 — X 保留后续工具调用（voice-x.20261231.10，仅 VLab）

- 环境忙、服务明确拒绝、工具名写错或查询进度后，X 可以在这轮电话里继续。并发操作按各自的输入防重，复用历史回执时会明确标记。未变更 OpenClaw 授权。

## 2026-12-31 — X 工具出错后可以继续核查（voice-x.20261231.9，仅 VLab）

- 同一条指令的结果不明时继续防重。已排队的同批操作会明确提示未提交，后续独立查询能正常执行。

## 2026-12-31 — X 明确长任务的执行方式（voice-x.20261231.8，仅 VLab）

- 分开工具入口后，恢复明确的电话内长任务执行提示。保留按需查找工具和读取 Skill 的说明。

## 2026-12-31 — X 分开检索、读指南与执行（voice-x.20261231.7，仅 VLab）

- X 用独立的参数格式按需检索工具、读取技能、执行操作。TanStack 在调用前检查参数，执行和权限仍由 OpenClaw 负责。
- 等待同一进程时保留界面反馈，运行中的轮询不再触发进度提示。通话中只简述新增结果，插话后沿用已经完成的工作。

## 2026-12-31 — X 插话后继续播报进展（voice-x.20261231.6，仅 VLab）

- 插话后继续原任务时，保留在已有请求中简短说明新进展的机会。工具很快返回时不再取消还没开口的进度语音，最终答案可先于尚未播出的进度播放。

## 2026-12-31 — X 识别真正重复的操作（voice-x.20261231.5，仅 VLab）

- 连续出现不同的查询错误、命令失败或参数修正时仍可继续。只在操作和回执反复相同的情况下结束空转。查询混入执行参数时明确说明仅查了目录，未执行操作。

## 2026-12-31 — X 连续执行长任务（voice-x.20261231.4，仅 VLab）

- 取消电话工具循环的固定步数上限。不同操作收到相同的成功回执、长进程暂时没有新输出，都能继续。保留主动取消和重复空转保护。
- 统一语音和带画面通话的任务说明。默认由 X 直接完成多步工作，在用户指定后台或要求挂断后继续时才委托。没有运行回执时不承诺稍后通知。

## 2026-12-31 — X 按需查找技能（voice-x.20261231.3，仅 VLab）

- X 在检索时即使同时猜了一个工具名，也能看到当前 OpenClaw 目录的匹配项。混合请求不执行操作，读指南和调用工具仍须分别提交。

## 2026-12-31 — X 共用项目路径与工具环境（voice-x.20261231.2，仅 VLab）

- 告诉 X 讲解和工作文件各自的目录。按需查询能显示批量参数结构。OpenClaw 明确拒绝或要求审批后，用户下一轮重新提出请求可由 OpenClaw 重新判断。
- 快速画布和命令行都使用当前 OpenClaw 环境中的 CLI，撤掉试用服务的二进制路径覆盖。

## 2026-12-31 — X 直接使用 OpenClaw（voice-x.20261231.1，仅 VLab）

- X 通过电话当前绑定的 OpenClaw 会话按需找工具和技能。读文件、执行命令、查网页、处理长任务和电话画布的创作都使用原生工具调用，无需另开一轮后台对话。
- 去除专用设备、独立程序清单、Mac 登录代理和并行的网页服务。工作区里的互动页及媒体可在讲解中打开并存版。Ultra 仍是默认选项。

## 2026-12-30 — X 独立试用（voice-x.20261230.3，仅 VLab）

- 本人试用页可单独选 X，普通电话仍默认 Ultra。试用服务没有实时看图时仍可拨打纯语音。只有 X 搭载 TanStack、共享项目和按需使用的 OpenClaw 工具与技能。
- X 在工具请求里先接话，长任务有新进展时可继续用一句话说明下一步。快速返回的首个工具不会提前吞掉接话，连续小步骤合并提示。
- 读取指南也接受空占位参数。混合操作只返回只读建议，查询失败只记有限的原因分类，不记录参数。
- 收尾优先讲新结果。共享测试环境忙时，告知这一轮未提交、未排队，下一次请求会重新检查。

## 2026-12-30 — 通话内延续任务与保存媒体（voice-d-company-tools.20261230.24，仅 Candidate D）

- 设备命令通过 VLab 独立 OpenClaw 工具执行，按需查询程序帮助。Voice 端不再声明程序子命令和参数表。设备授权仍由账号持有端执行。
- 用中英文组合检索已连接的程序。检索和执行字段混用时返回只读建议，留给模型纠正，避免直接中止本轮。
- 连续追问和改写正文时复用同一笔提交。多步工具执行与语音打断分开，保留真实回执，迟到的最终字幕归入原响应。
- 进度查询与通话界面共用执行状态。进行中的任务负责后续步骤和完成播报，查询本身只回答进度。新问题不再携带上一次读过的整页命令行帮助。
- 边听边插话时，若正式转写有变化，V 会重新判断是否要安静等候，避免漏答后半句。普通对话没有增加请求。
- 原互动页面可附加工具产出的媒体，保留旧版本。重新打开可播放或暂停。未调整普通电话的模型、语音识别和合成设置。

## 2026-12-30 — 电话按需使用 V 的工具（voice-d-company-tools.20261230.19，仅 Candidate D）

- 首次宽泛检索时按实时工具名提示同类入口，优先不需要资源编号的选项，避免中英文不同导致多次查询。区分工具依赖暂时不可用与权限拒绝。
- D 移除电话侧的后台工具白名单。按需查找工具及参数，调用时由 OpenClaw 核对当前会话和授权并返回结果。分开设备账号命令和原生工具，保留网页、讲解和快速创作入口。
- 同步主线至 #510，沿用新版 Ultra 的网页收音和插话判断，保留 D 对已播放内容的断点记录。
- 多图任务一次返回全部缺图位置，只保留上一批未提交的可用图片。补齐后再次核对权限，整批提交时释放缓存。
- 在已授权的工具中按当前会话和来源匹配后台能力，打开 Skill 时可看到相关工具和同来源指南。账号命令可按授权携带图片，准备好全部素材才提交。创建私有图文后，授权设备按返回的资源编号核对原文与实际图片数。回读不完整时保留原链接，不自动再建一份。
- 修复同轮不同内容沿用首个成功回执。重排参数的相同请求只提交一次，结果不明时保留原状态。

- 修复宽屏讲解追加单张配图后，文档正文和链接被挤成一字一行的问题。配图未加载时释放空栏，宽屏文档与讲解笔记可并排阅读。

- 聊天和讲解字幕区显示工具当前在做的事。一次工作只占一行，极短的中间步骤不闪屏，结束即收起，不写进聊天记录。长任务按实际进展给 V 一次简短接话机会，沿用本轮请求和语音播放队列。下一步已经有结果时，跳过还没开口的进度播报。

- VLab 专属电话可在检索工具或指南时找到已授权命令，复核会话权限后直接执行，保留默认快速作图、视频与 3D 讲解。
- 复用 VLab 安装的 OpenClaw 网页提供方查询公开资料，独立于共享集成租约。后台委托和共享工具调用仍受租约约束。
- 已安装的本地命令可随 Skill 一起被发现，也能单独按名称或开头字母检索。候选项忽略大小写，执行仍需准确名称。诊断日志单列可用本地命令数。修复隔离工作区缺失的系统库链接。按软件包清单校验独立的静态资源和模板，再只读挂载。带账号的命令按授权执行，可在授权设备在线时新建私人飞书文档。
- 目录和帮助按本次授权列出命令。说明设备授权范围时不加载完整工具目录。校验拒绝后允许修正参数，不重发结果未知的任务。修正期间保留 V 自己的接话。命令没有同名指南时仍能继续执行。
- 网页图片按屏幕主题和来源查找，支持主题名在类别词之后，核对带编号的图鉴原图，错图可在原通话权限内继续查找。图源过慢时用完整描述查其他来源，超时后仍可重试。搜索同时找到同一篇文章的不同版本时，核对原文、标题和首图后可采用另一个版本。参数不匹配时在提交前给出目录中的可用选项。通过技能创作视频时由命令行等待原任务完成。
- 讲解给同一组图片补标签时保留图集，两张图有足够空间时并排呈现。按页面回执区分已显示的原图和还没显示的素材。快速创作声明会消耗积分。
- 只在独立实验入口启用，未上线。权限边界与版本登记见 [实验说明](docs/candidates/voice-shared-project-20261219.md)。
## 2027-01-01 — Ultra 多人聊天时更容易认出同一个人（voice-ultra-speakers.20270101.1）

- 几个人轮流说话时，V 会用这通电话里听过的声音核对说话人，减少同一个人说着说着换了编号的情况。
- 有人只说了几个字，或人声和电视声混在一起时，V 会参考上下文判断这句话是谁说的。听不清时会保留不确定性。
- 修复了分段时间取整相差 1 毫秒时漏掉说话人编号的问题。复核只使用本通已有的声音片段，不增加语音识别连接。多人同时说话、远处人声和连续电视声仍可能影响归属。

## 2027-01-01 — Ultra 插话后接着聊（voice-ultra-turns.20270101.1）

- 你叫停后再请 V 继续，它会参考你停顿了多久、上一句播到了哪里，再决定从哪儿接着讲。
- 你接连补充几句话时，V 可以分开看前面说过的话和刚补充的内容。多人聊天时，说话人标记只作参考，偶尔仍会认错人。
- Ultra 改用单路火山 2.5 语音识别，参考最近三轮对话和原声语种。突然切换语言或方言时仍可能听错。
- 拨号首页不再显示测试用的「回看打断」和重叠次数。普通录音入口不变。

## 2026-12-31 — 飞书里的电话纪要更紧凑了（voice-minutes-chat.20261231.1）

- 用蓝色电话图标和「电话纪要」标识通话记录，主题标题与正文同行，去掉大块底色。点击底部「查看完整对话」整行即可打开对应记录。
- 首次投递也去掉紫色标题栏。样式更新失败时仍保留摘要和原对话入口。后续通话可以读取新旧两种纪要。

## 2026-12-30 — Ultra 网页电话更容易插话了（voice-ultra-duplex.20261230.3）

- 在已连接的 Ultra 网页电话里，播放中听到插话时可以先暂停。AI 根据对话判断该继续听、回答还是从原处续讲。模型判断为背景声时保留原回答，临时信号本身不能取消回答或调用工具。
- 修复浏览器使用 16 kHz 音频时上行语速过快的问题。符合条件的外放设备上，如果 V 出声期间收音持续变弱，网页会暂时降低自身播放音量。不会调节系统音量或提高麦克风增益。
- 减少安静之后刚开口时的漏字，避免上一段回答的清音消息抹掉下一次插话的计时。网页可提前加载语音编解码资源。
- 本次发布更新共用 Voice 服务及网页资源。打断回听仍限私人验收页，未发布新的原生安装包或设备固件。

## 2026-12-30 — Ultra 保留外放时的插话开头（voice-ultra-duplex.20261230.2，私人 Candidate）

- V 说话时，如果前面一直很安静，先把刚开口的话送到语音识别。启动基于持续旁聊的声音隔离前，按同一时段核对话筒和分离后的声音。独立检测到的多人重叠仍可隔离。
- 短促的叫停允许两个声学模型的置信度峰值相差一次快速采样。各自仍需两次连续确认，沿用原有的回声检查和临时暂停。没有增加模型请求或等待时间。

## 2026-12-30 — Ultra 外放收音保护（voice-ultra-duplex.20261230.1，私人 Candidate）

- 16 kHz 网页外放时，如果实际播放期间麦克风底噪持续下降，网页平滑调低 V 的播放电平。麦克风音频保持原样，不额外排队。是否暂停、接话和回答仍由原模型判断。
- 挂断后的「回看打断」单列收音保护时长。保护不产生暂停记录。生产版本、Gateway、工具与记忆策略未改。

## 2026-12-29 — 只用 V Voice 就能操作 iPhone（voice-iphone-control.20261229.1）

- 在手机与网页的更新日志补充个人版已交付的单应用操作、首次授权、飞书后台接单条件和停用入口。小组件手动刷新注明从个人版 74 开始提供。
- 语音工具、任务详情和连接提示统一使用「手机操控」。保留原任务权限、手机绑定和模型设置。普通安装包不包含个人手机执行器。

## 2026-12-29 — iOS 订阅用量刷新（个人开发版 74，voice-ios-personal-phone.20261229.5）

- 三种尺寸都可点右上角刷新，直接读取最新可用的用量快照。
- 个人入口未变时，打开 App 也会请求更新。短时间内反复切回前台会合并请求，切换或删除绑定时立即刷新。

## 2026-12-29 — iPhone 小组件显示 Fireworks 用量（voice-relay-usage.20261229.1）

- 「Relay 用量」显示 Fireworks 套餐 5 小时和月度额度与重置时间。优先列出有有效用量的四项订阅，DeepSeek 余额单独显示。
- 完整显示 Fireworks 名称需要更新原生扩展。现有客户端继续使用同一份只读用量数据。
- 个人开发版本 73（voice-ios-personal-phone.20261229.4）保留 72 的后台接单、离线恢复和停止授权。手机执行能力仅限本人开发安装，普通版本不包含执行引擎。

## 2026-12-29 — 个人版 iOS 后台恢复修复候选 72（voice-ios-personal-phone.20261229.3）

- 修复接单后旧执行器的停止回调覆盖新执行器的状态，避免恢复时空等并报未启动。保持原授权、签名校验和模型不变。
- 模拟器后台接单测试改用与真机相同的启动器，覆盖异步停止和重新启动。

## 2026-12-29 — 个人版 iOS 后台接单候选 71（voice-ios-personal-phone.20261229.2）

- 支持本人选择保持连接，正常打开 V Voice 后恢复同一绑定，手机解锁时可以切到其他应用接收新任务。可随时停止，原先的一次性授权不会自动延长。
- 修复 iOS 27 重新打开后可能已经连上却读不到屏幕的问题。系统许可仍有效时，启动后会先准备好读屏。
- 先在前台完成系统授权。任务耗时较长时，手机会提前返回进度，V 继续跟踪同一项任务。
- 后台等待使用混音静音音频，会增加耗电。优先让出音频给通话和试听。不新增权限、不更改手机任务模型。仅供个人开发验证。

## 2026-12-28 — 视频通话里，和 V 拍张合影（voice-portrait.20261228.1）

- Ultra 视频通话按说话时的画面选取原片，区分重拍、续改与指定旧图。标准 V 独立作为人物参考。
- 网页分享相机时，新拍取帧后显示「已定格」，不中断视频。此提示不是出图成功，不覆盖 iOS 原生相机层。
- 通话记录补充编辑工具、模型回执、原片编号和客户端展示状态，不记录媒体内容或完整提示词。

## 2026-12-27 — 通话中拍照添加图片（voice-photo.20261227.1）

- iPhone 添加图片可选通话内单张拍照，不启动连续分享或自动提问。保留相册与旧壳的文件选择入口。
- 附件先在本地压缩。iOS 从选择器返回时等待同一通话恢复再投递，Ultra 等待视觉连接完成再确认首图。
- 照片和发送状态随当前通话对话展示，点击放大，未确认时原位重试。

## 2026-12-27 — 讲解按内容配图（voice-gallery.20261227.3）

- 讲解按内容选图，列表、步骤、时间线和图集共用分页；六张是单页布局，不是整段讲解上限。
- Ultra 仅返回图集提示、没有口播时可读出展示名，不朗读搜索词。

## 2026-12-27 — 多图讲解跟着话音翻页（voice-gallery.20261227.2）

- 保留语音讲解的整组图集提示。图名和搜索词完整且对应原话时，直接复用分页逻辑，不再请画板模型重排。普通讲解、混合提示仍走原流程。
- 图集后能继续说「再来三张不同的」，追加时排除旧搜索词，允许同一对象换角度。

## 2026-12-27 — 讲解图集分页（voice-gallery.20261227.1）

- 明确点图时每批最多 24 张，每页最多 6 张。保留最近 8 页，支持讲解跟页、手动回看和同通话追加。
- 修复中文数量、锁定期同步和跨页引用。普通讲解仍使用原预算，不增加作品生成额度。

## 2026-12-26 — 电话里的后台任务跟随会话模型（voice-session-model.20261226.1）

- 保留原来的 Voice 派单、进度、控制和交付路径。平台在每次新任务执行前读取绑定会话的模型和推理设置。通话前台、图解、客户端与设备固件保持不变。
- 停止和后台完成同时发生时，按原任务回执保留已完成的结果。原任务结束后才到的补充指令回执不会用于下一单。
- 群选择 Ultra 时，后台任务使用群的 Fireworks Nexus 模型与思考设置。接电话仍使用原有 Nexus Low。网页、iPhone 和验收脚本共用托管订阅入口，路由不可用时不会改用 OpenRouter。

## 2026-12-25 — Ultra｜边说边听（voice-ultra-listen-through.20261225.1）

- Ultra 网页电话启用语义让话：本地人声和转写开始不再直接暂停或降音。流式判断可暂时停住对应回答，最终判断决定继续或清除。
- 辅助转写仅用于无工具的让话预判，不写入对话；补充高频谐波证据，减少短句漏检。保留旧策略回退（VOICE_ULTRA_AGENT_YIELD=0）。
- 仍可能遇到数秒让话延迟、先停后续播或纠正被误判。未改 iOS 原生音频策略、设备固件或工具权限。

## 2026-12-25 — Ultra｜边说边做（voice-ultra-speak-act.20261225.1）

- 查资料需要等时，Ultra 可以用当前对话语言先回应，同时执行查询；也可以选择安静等待。
- 同批多个工具只用第一条接话。结果先到时撤回尚未送出首包的接话，不截断已开始的语音。
- 接话字段在执行前剥离，保留工具原有参数和权限。此次没有改变打断、多人判断和后台取消机制。

## 2026-12-24 — Ultra｜长回答，少一点说说停停（voice-ultra-continuity.20261224.1）

听一段故事或行程介绍，最扫兴的是刚讲几个字就停一下。这次从声音传过来的过程入手，不给所有回答一律增加开口前的等待。

- **连接变慢时，先准备下一句。** 当前分句已经开始播放，且备用连接状态合适时，可以提前合成一句已经写好的同语种、同语气内容。声音和字幕仍按原顺序送出。
- **备用路径也用压缩语音。** 开启 Opus 时，连接异常后转用 HTTP 也保持压缩，减少带宽紧张时的断续。每个分句独立解码，已经播出的开头不会因重试而再念一遍。
- **插话仍然优先。** 取消回答时，同时丢弃尚未播放的预备内容。没有改动谁在说话、何时打断或如何切换语言的判断。
- **仍有边界。** 如果正在播放的句子中途收不到新音频，单靠下一句提前就绪不能补齐这一句。新增慢分句的传输与解码耗时诊断，不记录语音或正文。

## 2026-12-24 — Ultra｜换种语言，换个人，接着聊（voice-ultra-multilingual.20261224.1）

以前，几个人围着一部手机和 V 聊天，最容易乱的时刻是换人、换语言、两个人同时开口。这次更新让 Ultra 在这些时刻更能跟上对话。

### 同一通电话里，语言和方言可以来回换

- 可以先用普通话问路线，再用法语追问时间，旁边的人也能换葡萄牙语继续问。切换语言不用重拨，前面聊过的事还在。
- 除普通话和粤语外，合成端还提供上海话、四川话、闽南语、东北话等 16 种地方发音选项。查到外语资料时，回答用什么语言仍由对话决定。
- 说方言、夹普通话，或者直接说“换普通话吧”，Ultra 会参考当前说话人的原话、语种和前后文来回答。很短的词、相近的方言和重叠的人声仍可能听错；并非每种方言都能还原地道口音。

### 换人、插话和背景声

- 不锁定第一个开口的人。结合每个人开口、停顿和词句结束的时刻，减少把两个人的问题拼在一起、或沿用上一个人的语言。
- 有人插话时先暂停，再根据听到的内容决定是接新问题，还是从实际播到的位置继续。改进连续插问时旧回答突然恢复、短暂停顿后重复播放的问题。
- 区分近处的追问、旁聊和持续的视频声。听到、显示字幕和决定回答是三件不同的事，减少对背景解说的误答与误搜索。

### 语音链路与录音

- Ultra 使用千问 3.8 实时原声转写、火山并行词时序和 Seed TTS 3.0。主转写不等待辅助时序；辅助结果只提供时间线索，不替换原文，也不决定是否调用工具。
- 改进长通话中识别连接交接、分段合成与中途打断的衔接。复杂叠声仍可能漏答，合成超时仍会造成等待；本版不承诺所有场景首声都更快。
- 网页录音确认移到独立弹窗，避免字幕滚动造成误触。开始、保存和失败状态分别显示。通话身份与工具权限不变。


## 2026-12-22 — iOS 挂断后恢复默认模型（voice-ios-default.20261222.1）

- App 使用原生已确认可用的模型列表，不再误过滤 Ultra。打开通话页和每次挂断后跟随服务默认模型，手动选择只用于下一通。

## 2026-12-20 — 多人通话旁话收起与讲解界面（voice-conversation.20261220.1）

- 通话记录中连续的旁话淡出后合并收起，可展开回看。后续被采纳的原句恢复正常显示。
- 网页、电视与 iOS 共用页面同步优化讲解、视频和课堂字幕，简化讲解人切换。
- 视频通话默认选择前置摄像头，拍照保持后置。沿用现有说话人判断和回答策略。

## 2026-12-20 — Ultra 多人通话的 iOS 字幕和断句恢复（voice-ultra-room.20261220.1）

- iOS 复用现有通话协议，展示声线数量、分人字幕和「仅倾听」。后续采纳时同步恢复原句，无法可靠拆分的片段标为「多人 · 未分句」。
- 音频积压或声学检测进程退出时保留原 ASR 连接。输入恢复平稳后，在原麦克风时间线上恢复断句检测，无需重新拨号。

## 2026-12-20 — 从飞书群聊电话使用自己的 iPhone（voice-iphone-groups.20261220.1）

- 已登记的本人可从已获准的飞书群聊电话操作自己的 iPhone，无需给每个群单独开通。
- 仅手机工具按本人身份调用。聊天记录、其他工具及通话回执仍归原群。

## 2026-12-20 — 私人通话操作本人 iPhone（voice-iphone.20261220.1）

- 支持飞书同一私聊重新进入和 iOS 重新绑定。只恢复本人手机工具，其他工具仍按当前账号授权。
- 仅为已绑定的本人电话开放 Poki，和飞书共享手机任务。按实际回执反馈进度，区分个人手机与 V 专用机。
- 支持手机状态变化唤醒和旧版查询。仅本人开通的 Ultra 电话可指定常规 Fireworks 线路。

## 2026-12-20 — 海外地图路线（voice-google-routes.20261220.1）

- Google 地图选店自动查路线，3 公里内优先步行，更远优先驾车。卡片及语音区分直线距离与实际路程。
- 同一通话短时间内追问同起终点的公交，Google 只返回换乘入口时保留已查到的路线，标明实际方式与用时。

## 2026-12-20 — iOS 1.0.0（63）通话时听音乐（voice-ios-music.20261220.1）

- 在 iPhone 上听歌时拨给 V，或在通话中打开音乐 App 播放，音乐和对话可以同时继续。修复恢复通话时让音乐暂停的问题。
- 两种原生通话路径都启用混音。保留回声消除和耳机断开后的暂停保护，已选择耳机时不强制外放。

## 2026-12-19 — 境外地点与导航（voice-google-places.20261219.1）

- V Voice 和文字 V 共用 `v_map`。查询地点在中国大陆以外时接入 Google Places 与 Google Maps，支持附近、指定地点、按分店继续查路线。中国大陆保留高德。
- 网页与 iOS 白板上可点编号或滑卡选店、放大、打开 Google Maps 分店详情和导航。卡片显示当地营业时间和币种。没有公交路线数据时提供 Google Maps 换乘入口。
- Google 底图由通话服务器获取。通话回放仅保留地点编号和详情入口，省去定位、底图、路线与易过期的商户数据。

## 2026-12-19 — 电视和宽屏讲解（voice-tv-board.20261219.1）

- 普通通话和课堂共用画板按可用宽高放大图片，宽屏对比图文并排呈现，增大课堂字幕。

## 2026-12-19 — Ultra 多人接话与通话录音长期保存（voice-ultra-room-focus.20261219.1）

- 识别到多人后，Ultra 结合上下文判断发言对象，减少误接旁聊、误停讲解和误替旁人办事。参与者可以随时加入对话。单人通话沿用原有提示和接话方式。
- 机主私人网页在录音前提示长期保存，每通单独开启。新页面授权的录音在停止或挂断后长期保留，供排查和复现问题。旧页面仍按原提示保存 24 小时。

## 2026-12-19 — 精简 GPT Live 1.2 模型名称（voice-gpt-live-12.20261219.2）

- 首页选中模型和展开菜单都只显示「GPT Live 1.2」。保留模型切换和更新日志中的费用说明，语音订阅和视频 API 计费方式不变。

## 2026-12-19 — GPT Live 1.2 视频通话（voice-gpt-live-12.20261219.1）

- 正式入口用 GPT Live 1.2 替换 1.1，保留默认模型 Ultra。首次切换沿用已保存且仍可用的 GPT 音色，之后独立保存。
- 麦克风、对话和发声保留在同一条 Codex 订阅连接。开镜头或共享照片时，按量计费的 GPT Live API 接收画面和当前发言的文字提示，把观察结果传回对话。关闭共享会释放视频连接。
- 网页检测到持续插话时先降低播放音量。视频通话共用取帧和创作流程，合影可同时参考当前画面和 V 的形象。小字仍可能看不清，必要时可交给后台细看。
## 独立安装包候选版 2026-12-20（voice-web-feishu.20261220.1）

- 网页、飞书电话、模型自我介绍、字幕、讲解板和通话卡片统一使用本站助手的名字。未取名时显示「助手」。
- 电话全程使用一张静态头像，支持安装时提供客户图片，缺省使用中性语音图标。安装包不带个人角色图库、表情选择或表情上报。
- 兼容改名前的飞书通话卡片。问答原文、原会话和权限边界保持不变。此版本只登记独立安装包。

## 独立安装包候选版 2026-12-19（voice-web-feishu.20261219.1）

- 网页和飞书电话复用现有服务与模型。安装版按站点生成入口，沿用客户自己的身份、机器人、会话权限、工具账号与持久化目录。
- 支持已验证的单聊与群聊、独立访客、讲解板和课件。只有本机主人通过飞书单聊完成验证后，才能使用本机已授权的个人工具及显式开启的诊断录音。
- 手机浏览器保留本地回声消除，独立打包共享的音频编解码与处理组件。
- 提供单独的网页构建和安装检查。原生客户端、站点凭据和个人链接都不进入该构建。此条登记安装包，线上节点版本继续以 `docs/releases/current.json` 为准。

## 2026-12-19 — Ultra 短暂断线自动续接（voice-ultra-reconnect.20261219.2）

- Ultra 在通话页面仍打开时复用已有的断线重拨机制，最多等待 30 秒。可取消重连，主动挂断后不重拨。保留麦克风和播放静音。
- 同一已验证入口、访客、会话与原通话编号可一次性取回近期文字。按实际播放进度估算中断句，继续播报已生成的回答。重连不会重新执行工具、恢复摄像头、录音授权或声纹。
- 服务重启、页面退出、没有可续播文本等情况下无法保证恢复。播放位置可能有半句误差。本次不包含实验中的声纹绑定调整。

## 2026-12-19 — Ultra 多人识别与接话（voice-ultra-room-ends.20261219.2）

- 网页、手机、电视和飞书共用单路 ASR，结合通话内的声线特征和停声检测，尝试在另一个人仍说话时接住已经说完的问题。无需设置，安静环境沿用原来的接话节奏。
- 字幕按说话人区分，后续上下文用到先前的「仅倾听」片段时恢复普通气泡。声线参考只在本次通话内使用，不能作为身份或权限凭证。
- 工具与后台结果沿用原问题归属。通话时长和声线状态移到挂断按钮下方，私人网页支持主动录音与排查回放，默认关闭，录音保留 24 小时。相似声线和持续重叠仍可能误识别。

## 2026-12-18 — Outbound connection reuse (voice-phone-transport.20261218.1)

- Allow HTTP/2 on the phone model origin so cancelled drafts can retain their connection. Pair recognition tail and first audio per turn. No guarantee of lower end-to-end latency.

## 2026-12-18 — Leaner call context (voice-direct-context.20261218.1)

- Remove the generic OpenClaw tool and catalog from model input. Keep the dedicated tools, server-side permission checks and V handoff.
- Keep marked analysis out of Ultra speech and captions and preserve the tool receipt at the end of late turns.

## 2026-12-18 — Classroom intent and English speech (voice-classroom.20261218.2)

- Distinguish explicit requests for prepared lessons from casual conversation. Prefer English word boundaries for long Ultra synthesis requests. Restore character images in the two Pokémon lessons via versioned catalog updates.

## 2026-12-18 — Ultra report delivery (voice-ultra-report.20261218.1)

- Speak the completed task's findings when the full report arrives. Keep intervening conversation available for follow-up without answering it again during narration.

## 2026-12-18 — Voice Classroom and Ultra on TV (voice-classroom.20261218.1)

- Start a published lesson inside a call, interrupt and follow up without losing the bookmark, or take over the slides. Use Ultra for TV home and quick dial; open the presentation when a lesson starts.
- Share the long conversation budget and keep the live dialogue separate from prepared slides. Preserve the isolated outbound goal and shared playback arbitration.

## 2026-12-18 — Goal-based outbound calls (voice-outbound.20261218.1)

- Owner-authorized, single-use phone mandates, greeting on answer, shared Ultra turn-taking and call reports to the verified origin. Requires a provisioned private phone bridge.

## 2026-12-17 — Classroom conversation (voice-edu-dialog.20261217.1)

- Use the prepared slide script instead of the free-form board brief. Keep question context separate from navigation and scope quiz references to the immediate reply.

## 2026-12-17 — Ultra long calls (voice-ultra-context.20261217.1)

- Replace the default 24,000-character roll-off with a 700,000-token input target calibrated by provider prompt usage, shared across Ultra calls and lessons.

## 2026-12-17 — Responsive classroom (voice-edu-layout.20261217.1)

- Dock the phone presenter switch in the header, separate captions from call controls, and fit the tablet and desktop classroom to the available space.

## 2026-12-17 — Spoken handoff (voice-edu-opening.20261217.2)

- Separate the conversational introduction from the first narrated screen on mid-call requests.

## 2026-12-17 — Classroom opening and reading pace (voice-edu-opening.20261217.1)

- Give the voice agent conversational context for its opening turn, without a scripted announcement. Slow narrated material slightly and preserve normal conversational pacing outside narration.

## 2026-12-17 — Chat to classroom (voice-edu-phone.20261217.1)

- Support an explicitly enabled standalone Public phone without Feishu login; prefer Ultra to keep the same call when opening a named lesson. Normalize spoken lesson requests including the learner and the course name.

## 2026-12-17 — Public course catalog (voice-edu-catalog.20261217.1)

- Enable the teaching store with `v-lesson config --catalog public`. List and teach only published editions, with direct guest links and no author access. Withdrawing a course hides it. Keep the owner desk at `lessons?manage=1`. Other stores stay private.

## 2026-12-17 — Stable gallery rows when resizing the lesson board (`voice-board-resize.20261217.1`)

- Measure galleries together before fitting the page. Resizing still changes row breaks, while the resulting zoom no longer changes them back.
- Share available height across gallery rows and restore the fitted size once the new rows have rendered.

## 2026-12-16 — Ultra handles tool turns and spoken results directly (`voice-ultra-direct.20261216.1`)

- Route Ultra via OpenRouter to DeepSeek Flash 1214, Fireworks Ultrafast, low reasoning. The board and standalone script writer keep their providers. Remove default output token budgets for Ultra, scripts and live board operations.
- Let Ultra choose when to look up information, call tools and speak. Pair late tool receipts with their calls after intervening questions. Keep authorization, cancellation and paid job reuse.
- Keep other voices' existing host recovery, reference handling and progress rules, including SeedRealtime during camera handover.

## 2026-12-13 — Smoother turns and follow-ups during lookups and image generation (`voice-natural-turns.20261213.1`)

- Ultra keeps the playback position from the moment the caller starts speaking. It can prepare an answer during a short tail and withdraw unheard replies and undispatched actions when the caller revises a request. Fresh microphone speech still counts when recognition stalls.
- Follow-ups can proceed while another tool is running. Ultra groups results from the same model turn and can briefly acknowledge long waits or a confirmed image display. Everyday answers leave more room for the caller while requested explanations and stories can run to completion.
- During an Ultra call, SeedRealtime can take over while the caller is speaking with the camera open. Camera close returns the conversation to Ultra, retires queued speech and ignores frames still in flight. The camera view supports proactive speech. The last camera frame remains available in the call for up to three minutes, unless superseded.
- A picture that finishes during a long explanation can be announced at a sentence boundary. An interruption or camera handover clears outdated speech, including queued replies. A rejected image request can be corrected without duplicating jobs that actually started.
- GPT Live 1.1 isolates late events by reply. SeedRealtime discards interrupted audio based on playback progress. Shared delivery, echo matching and PCM conversion reduce redundant work. Web playback can start early with sufficient audio in reserve.
- The board saves rapid picture corrections in order and publishes complete snapshots for later calls.

## 2026-12-13 — Ultra is V's voice: streaming ASR → Ultra → TTS in V's voice (`voice-ultra.20261213.1`)

#417. A new model `ultra` (DeepSeek v4.1 flash ultrafast through the AI Gateway, thinking low) that hears through Volc streaming ASR, answers and explains in its own words with picture hints for the board, and speaks through the realtime key's TTS in V's voice. Trait `explains:'speech'`: no lesson writer and no `explain_on_board`; backend work still goes to V. Checked by unit tests (2128), cloud probes and synthetic calls on the candidate, and by Tianyi on about a dozen real web calls (12-12 to 12-13).

- Turn-taking: answers are prepared in the caller's pauses and held (1.5 s while they are telling something, 3 s after an unfinished sentence), and withdrawn unheard if they go on.
- Words over V's speech: Ultra's own reply is the verdict. "-" lets V's speech play on (backchannel, side talk); words stop it and are said instead. Words that got "-" are weighed again once V has finished. `ultra-floor` records the kind of each verdict, never words.
- Lookups: words said while a lookup is out wait for its result (up to 6 s) and are answered once; a result round after V already answered says only what is new.
- Noise: speech evidence (#423, trait `wordless:'drop'`); playback echo compared by toneless pinyin (new dependency `pinyin-pro`).
- Camera: Ultra cannot see, so while the camera is shared SeedRealtime takes the call with the recent turns, and hands it back after 12 s without frames.
- Production config: `VOICE_ULTRA=1` and `VOICE_DEFAULT_MODEL=ultra` (was `seedrealtime`, still in the menu). Ultra uses the lesson writer's gateway key, the ASR key and the realtime key already set.
- Not yet tried: Ultra in the iOS App (all real calls so far were on the web page); Ultra on speakers and StackChan.

## 2026-12-12 — Discussions stay with the writer; one acknowledgement; dated searches; goodbye ends the call (`voice-discussion.20261212.1`)

Combines #408, #409, #410, #411, #412, #413, #414, #415, #416 and #418 in `claude/combined-20261212`. Checked on the combined candidate with synthetic SeedRealtime and GPT Live 1.1 calls (questions only) and by Tianyi on a real phone (12-12 13:01, 14:59).

- Discussion mode (#412, #418): the writer is V thinking for itself, with the call's own context. Once a discussion has started, the voice model gets a silent note to hand follow-ups back to the writer; if the voice model only acknowledged a discussion turn without calling it, the host starts the writer (`discussion.started`). The begin result tells the model to say one short line and not answer itself; a model that answers anyway (80+ characters) has the script dropped (`lesson.superseded`). Synthetic SR call: 5/5 discussion turns went to the writer, script about 8 s after the question, no doubles.
- Lessons are never cut for V's own answer (#408, #411); a lesson halted by a wordless turn resumes at once and the model is told it was not finished (#415).
- Search (#414): the voice prompt carries the Shanghai date and time and asks for concrete dates in time-sensitive queries; web results carry a note to convert foreign local dates to Beijing time. `search.trace` logs queries and result titles.
- Goodbye (#416): the per-turn judge also asks whether the caller is saying goodbye (0.8); if the model did not end the call, the host does (`host-farewell`). The Decisions evaluator now asks each question in its own request (it only ever sent the first).
- Board (#409, #410): no flicker between two zoom levels; a call's board is kept with its report and replayed beside the conversation.
- Call minutes on DeepSeek's own API without thinking (#413).
- Production config: `VOICE_LESSON_THINK_GATEWAY_API_KEY` set and `VOICE_LESSON_THINK_REASONING=high`, as on the candidate.
- Known issues: background TV speech can be taken as the caller; memory can steer a discussion's angle; the host can start the writer after V asked the caller a question; foreign sports schedules can still be mixed up across dates; a places lookup ignored a location that had been found.

## 2026-12-11 — In a noisy place, SeedRealtime no longer silences V: noise storm gate (`voice-noise-gate.20261211.1`)

On a production call from a taxi (12-11 09:48) SeedRealtime took the radio and navigation for the caller, opened a turn about every second and stopped V's speech each time to answer it: a lesson was never heard for 73 s, then the session failed. The service has no setting for this (raw protocol: `turn_detection` and `push_to_talk` ignored; muting or turning the line down cancels V's speech), so #406 gates the line in the Doubao adapter, only while noise holds V back (`lab/noise-storm-gate.mjs`, trait `noiseGate:'storm'` for SeedRealtime and SeedDuplex, `'off'` by `VOICE_MODEL_TRAITS`):

- The caller's voice is learned from turns V answered (the loudest recent one). The gate starts after four unanswered scraps in 12 s, or when V is held back by 2 s of sound 6 dB under the caller — never on a quiet line (background at least 18 dB under the caller).
- Frames under the threshold become a faint hiss (turning down is not enough: the recognizer evens out levels). A turn that passed nothing for 0.4 s on end is noise; its answer is dropped like an echo's and halted speech resumes at once.
- The call log keeps the gate's stages (`noise-gate-on/off/held`, `noise-turn`; levels only).

Synthetic App calls with made-up radio (questions only): without the gate 2/2 lessons never heard; with it lessons resumed within 0.3 s and played in full; quiet calls unchanged. Tianyi tested the candidate on a real phone with a TV on (12-11 13:49, 14:14): the first build dropped a soft sentence of the caller's, so the quiet-line rule was added; on the second call nothing was dropped and both lessons were told in full (the gate did not start). Not yet tested in a real taxi. Known issue, not from this change: on a quiet line SR sometimes opens a turn every 0.4 s for ~10 s (as on 12-08), and a resumed result can go unheard.

## 2026-12-11 — SeedRealtime stops re-answering the same sentence: #395 (one echo judge) reverted (`voice-lookup.20261211.2`)

After `voice-lookup-echo.20261211.1` went live (00:51), production SeedRealtime calls began re-transcribing the same user sentence several times in a row (none on 12-09 and 12-10, 28 in the first hour), each one starting the reply again; the 01:10 call's periodic one-word inputs appeared in the same window. This release reverts the #395 merge (echo-guard.mjs and its use in the SeedDuplex adapter, session and Gemini provider) and keeps #391, #392, #394 and #351 as released. The root cause is being found with offline replay of those calls before #395 comes back.

Tianyi accepted it on a real iPhone call to the candidate (12-11 02:35, SeedRealtime, seven turns): no repeated transcriptions or reconnects, and the discussion was solid (「讨论也非常扎实」). The earlier known issue that discussions argued from stale project memory is closed; the homepage entry says so.

## 2026-12-11 — V looks things up first and thinks with you; owner-link call reports; one echo judge (`voice-lookup-echo.20261211.1`)

Combines #394, #395 and #396 (#391 + #392, with #351 underneath) in `claude/voice-lookup-echo-release`. Tianyi accepted the lookup candidate (`lookup-combined-20261210`) on a real phone on 12-10; the combined candidate `owner-echo-20261211` was checked with synthetic SR and GPT Live 1.1 calls on the release config.

- Look things up first (#391): `memory_search` and the voice prompt tell the model to look up a person, nickname, project or plan the caller mentions, and what it needs to know about the caller before advising, instead of guessing or asking back. Shared 10-question eval: SR 15/20, GPT Live 1.1 16/20 (13 and 12 with the lite backend alone).
- Lite backend for discussion (#392, `VOICE_LESSON_THINK=1`): the lesson tool also takes "what do you think / what next" questions; a writer looks up memory and the web in parallel (1.2–1.9 s), hands over its first two sentences, then the rest. Real content starts 7–10 s after the question. Discussion pictures are kept to simple comparisons and notes. GPT Live 1.1 explains with lessons (`VOICE_MODEL_TRAITS` `{"gpt-live-11":{"explains":"lesson"}}`).
- A spoken line over the 60-character limit is cut where a clause ends, and discussion lines up to 120 characters are kept whole (was cut mid-word).
- Owner-link call reports (#394): `conversation-calls.mjs` `begin()` no longer skips the owner entry, so a call from the owner link with a confirmed reply target gets the same status card and call report as group-entry calls instead of one card per turn. Its "full conversation" link is `/voice/?call=<id>` and opens only where the owner link is signed in.
- One echo judge (#395): `echo-guard.mjs` is built once per call and asked by every adapter; model differences are only the `echo` trait (`lines`, `answer`, `untagged`). Behaviour is unchanged. Sixteen other per-model forks are listed in `docs/research/echo-unify-20261210/README.md` for later.
- SeedRealtime reading its own lesson scripts (#351) ships with the trait switched off in production (`"seedrealtime":{"scriptAsResult":false}`): with the phone on speaker the first lesson of a call was silent for 15–50 s on synthetic calls. Lessons on SR stay inserted as before; the switch is turned on by config once that is fixed. #351's notes:
  - `MODEL_TRAITS.seedrealtime` gets `scriptAsResult:true`: the `explain_on_board` call is held until the script is written and is answered with the script, which the model reads word for word (`READ_SCRIPT` in `seeduplex-realtime-provider.mjs`). Before, the service spoke the script as an inserted turn (`speech_text_buffer.commit`), which SeedDuplex's protocol stops generating the moment anyone, or V's own echo, is heard: with echo, 1-7 s of a 30 s script was played while the caption showed all of it. Accepted by Tianyi on Candidate `lesson-b-accept-20261206` (12/06). The way back: `VOICE_MODEL_TRAITS='{"seedrealtime":{"scriptAsResult":false}}'`.
  - SeedDuplex is unchanged: on it the caller waited 4.9-6.7 s for a lesson's first sound against 3.0-3.9 s on production, and a bystander's line cut the reading (8 synthetic calls each side, `docs/candidates/doubao-lesson-delivery-20261206.md`). It gets the trait once both are fixed and A/B'd again.
  - The board's mark follows what V actually said: when the quote, name and figure of a step are not found, a bigram match of the spoken sentence finds the step (`board-scene.mjs` `reworded()`), for every model.
  - A script is flagged as one to read (`script:true`) only on a held call, so Gemini 4 Live announces lessons with production's wording. GPT Live 1.1, Gemini 4 Live and Grok send the model word-for-word what production sends.
- Known issues, not fixed here: project memory that has not been updated in a while is discussed as it was; V sometimes says a task is under way a few seconds before handing it on; a backend result is sometimes read as a long report; SR answers some "讲讲…" questions in its own words instead of calling the lesson tool; on SR a lesson's first sound comes about 9.5 s after the question on synthetic calls; with heavy synthetic echo SR can go quiet after dropping its answer to its own echo (as on production since #385).

## 2026-12-10 — SeedRealtime turns that end; fuller lessons with visible arrows (`voice-turns-lessons.20261210.1`)

Combines #385, #386, #387 and #388 in `claude/voice-turns-lessons-release`; Tianyi accepted both candidates on a real phone on 12-10, and the release review's fixes were added after.

- SeedRealtime turns (#385): since 12-06 SR runs on SeedDuplex's adapter, which never ends a caller turn; SR leaves turns it opened on V's own echo or room noise open, and the 12 s `turn-stuck` watchdog then reconnects and cuts V off. New SR-only trait `turnEnd:'forced'`: once per turn, after 2 s of caller silence with V not speaking and no tool running, the adapter sends `input_audio_buffer.commit` (as SR's own adapter did before 12-06). A line heard over or just after V that repeats V's recent words across a clause (`playbackEchoAfterLike`) is V's echo: SR's answer to it, its anonymous audio and tool calls are dropped, and a lesson SR stopped is resumed once SR is not answering and the caller has been quiet 1.2 s. An answer that picks an option from V's question stays the caller's. Prompt size, tool count and tool-result size were ruled out with a raw-protocol A/B. Synthetic calls, production → this release: -30 dB echo 7 → 0–2 reconnects, -20 dB 21 → 1–3. Other models are unchanged. A forced end that does not bring the turn back (about 5%) still falls back to the watchdog.
- Lesson arrows (#386): flow arrows run from node edge to node edge using measured node sizes, layer spacing fits the tallest node and its label, arrows draw above the nodes in real pixels and ignore clicks, and a label too long for its arrow is set clear of both nodes. Local web 1280 and phone 390 cases: 0% of any arrow covered (was up to 88%).
- One page per lesson, eight blocks (#387): only a task's result spills onto a page beside it (regression from #378); `PAGE_BLOCKS` = `BOARD_LIMITS.blocks` = 8, and the lesson writers are asked for 3–6 blocks.
- Pictures in diagrams (#388): only lists drop a picture already on the page; flow nodes, steps and comparisons keep it. A chain whose arrow skips a node is laid out around a circle.

## 2026-12-09 — GPT Live 1.1 without the hiss (`voice-clear-voice.20261209.1`)

- Opus downlink (#382): each self-contained `opus24-v1` chunk is primed with the end of the previous chunk of the same reply (silence for a new reply), aligned to the encoder's measured delay. GPT Live 1.1 hands audio on in 20 ms pieces, so every piece used to start the encoder cold with a copy of its own onset. A replayed GPT Live call scores PESQ-WB 1.91 → 3.77. The wire format and the web, TV and App decoders are unchanged.
- GPT Live's Opus is decoded straight to 24 kHz mono by libopus instead of 48 kHz stereo averaged in pairs.
- Tianyi accepted the candidate on a real phone on 12-09.

## 2026-12-09 — Places near the caller; V answers first and asks before digging deeper (`voice-link-fixes.20261209.2`)

Combines #375 (registration of `voice-link-places.20261209.1`), #376, #377, #378 and #379, each reviewed and fixed, in `claude/voice-link-fixes-release`.

- SeedRealtime stall at the hand-off (#376): a reply that has said nothing for 8 s, with the caller quiet 3 s and no tool out, reconnects to the same conversation (`reply-stall`); an opened reply no longer counts as progress. GPT Live 1.1 after a redial tells the task's result instead of running it again. The hand-on judge waits for V to stop; a service marker is not a caller line.
- GPT Live 1.1 results (#377): with no script, a screen and `explains:'speech'`, the whole result goes to the model to tell in its own words. A tool the router chose is started for the caller's words while a task runs or V is telling a result (not task-control tools); the same request is not run twice. While a task runs, a router answer that failed (most often its 3.5 s limit) is asked for once more, since the agent would refuse a second task. A result after a picture is drawn on the board.
- Answer first, ask before digging deeper (#378): `VOICE_HANDOFF_RULE` answers from what V has and asks before `delegate_to_v` when unsure; the host no longer hands on after V's own lookups (`task-promise` follow-on only for a promise not kept or a caller's yes). Results open a page of their own; the board follows the page V's voice has reached along the whole chain and only turns forward.
- Places near the caller (#379): `near` written as here, coordinates or nothing means the caller's position; a position under 2 minutes old is reused (approximate after 10 s); one phone request is shared by every waiter; a place the map could not put anywhere gets no web answer. The web page asks for a cached position up to 110 s old without high accuracy. The App (`DeviceLocation.swift`: 100 m accuracy, an at-once recent fix, 1.5 s settle) needs a new build after this release.
- Known issues, not fixed here: GPT Live 1.1 sometimes runs the same places lookup twice; GPT Live 1.1 does not resume a result the caller cut off on every call; `session.test.mjs` "a burst of the caller's audio after an uplink stall" is timing-flaky on main too.

## 2026-12-09 — Phone V and backend V as one; places search first (`voice-link-places.20261209.1`)

Combines #357, #364, #368, #370 (in #371), #369, #372, #373 and the places web search beside the map (`claude/places-web-beside-map`).

- Hand-off (#357/#364): a task the voice model answered only in part, or promised without handing on, is judged (`task-promise.mjs`) and handed on by the host; the line that takes it is written from the call with `handoffFacts` (it starts now, it takes a while, no need to wait on the line; where the result goes only when asked on a screen). The pill reads 「需要些时间 · 稍后在飞书群里看结果」. Asking how the backend is doing is a lookup: finding nothing running and promising to redo it hands it on again.
- Results are told in the full report's order (`board-lesson.mjs`): conclusion first, the parts named, each part flagged, the last lines kept for the advice.
- Media (#370): pictures and videos voice V makes go to the call's own Feishu group or DM, once each.
- SeedRealtime/SeedDuplex resilience (#368, #373 and this branch): a dropped link redials and carries on without a greeting; a script the service stops with no caller turn resumes after 3 s of quiet; a caller turn the service never ends is reconnected once the caller has been quiet 3 s (over V's reply) or 6 s (otherwise), never while they still speak, and 45 s at most; a watch held back writes `turn-stuck-held` with the reason; the late done of a replaced answer no longer switches the watchdogs off.
- Web calls ask for `output.codec` `opus24-v1` too: V's voice reaches every page as Opus (about 24 kbit/s instead of 384 kbit/s PCM).
- Places search first (#372): `recommend_places`, its `query` and the routing line now say what the map tool knows (places of a kind around a point: names, distance, rating, hours, phone; nothing of what is on there), and `web_search` says it finds what is on and what people say. The model chooses: what is on, what is worth it or what people think is searched first and talked through, with no map when that answers it; a kind of place, or a settled place the caller wants to see, goes on the map. Wishes such as 好玩、人少、适合逛 go in `want`, not the map's search word. Production call d1b04a4d (12-08 22:09): 「明天去哪里玩」 went straight to the map twice and found nothing (a wish as the search word: 「逛逛」「人少的地方」 find no place around 新天地, 「景点」「美术馆」 find twelve). When the map still finds nothing for the word: Gemini and GPT Live are told so and choose again (search, a kind, or a question); on SeedRealtime and SeedDuplex, which never answer a text note, the writer is given the search word and offers a search or asks for a kind. No keyword lists; every model gets the same text (the GPT Live router through its notes and tool list).
- Places, the web beside the map (this branch): the service also runs the call's own `web_search` alongside the map lookup (a named place at once, in parallel; near the caller only when fewer than three places are within 3 km), as a lesson does. Only a thin lookup (fewer than three places within 3 km) gives the writer the web as `reference`: when the map has nothing that fits, the writer recommends two or three places or what is on from the web, with no cards, and offers the map or a route next. When the map found plenty it answers alone and nothing waits for the web (given both, the writer added web shops beside the map's picks in 2 of 5 runs). An empty lookup with a reference goes to the writer on every model.
- Place strip (#369): The place strip slides to the card V is talking about with its own frame-by-frame animation (snapping off while it slides) instead of `scrollTo({behavior: 'smooth'})`. WebKit dropped the smooth sideways scroll whenever the board scrolled up or down at the same moment — in the App, with Amap's map making the page taller than the panel — so the named card lit up off the screen (Tianyi's call 12-08). A swipe still stops the slide and snaps.
- Known issues, not fixed here: SeedRealtime on SeedDuplex's connection sometimes hears phantom speech and freezes (since 12-06); SeedRealtime may stop its own long narration after about 6 s; 「去哪玩」 followed by 「新天地附近」 still goes to the map first on SeedRealtime (the caller now hears places from the web, not an empty answer); the floor judge can take a clear request spoken over a progress line for side talk; a follow-up about an earlier call's result can be handed on again. Released with known issues (acceptance 2026-12-09): SeedRealtime can stall or mishear (phantom caller speech) right at the hand-off moment; GPT Live 1.1, asked after a redial about an earlier task, runs it again instead of recalling the result; after a GPT Live 1.1 redial the call summary can stay pending; a GPT Live 1.1 call can show a stray `stream_start` caller line.

## 2026-12-08 — Place cards call the place; the App opens any outside link (`voice-place-actions.20261208.1`, App build 61)

- Place cards end in a foot under a dashed line: a blush call pill with only its icon on the right, a `tel:` link wherever the place has a number, in the App too (`place-links.mjs` `callLink`, first of several numbers), and 导航 as a quiet grey link on the left. Each card is as tall as its own words. The route row under the map keeps a light 导航 pill.
- App build 61: links the page opens outside the App go to iOS whatever their kind (`H5WebHost.outside`: tel:, sms:, other apps, the web); only script, local and in-page addresses, the App's own pages and URLs with credentials are refused. The native document view follows the same rule. Tianyi 12/08: the App must not narrow what the page can open.

## 2026-12-08 — Amap's map in the App (`voice-places.20261208.2`)

- The App's page policy (`ios/scripts/sync-h5-shell.mjs`) lets Amap's JS map load: scripts from `https://*.amap.com` with `'unsafe-eval'`, workers from blobs, data from `*.amap.com`/`*.autonavi.com`. Inline scripts and frames stay closed. Before, the App drew only the sketch (first production call, 12/08). Server-delivered shell; no App build.

## 2026-12-08 — Places: real places on a map, and the way there (`voice-places.20261208.1`)

- `recommend_places` (PR #356, `docs/places.md`): a caller asking where to eat, drink or stay gets real places looked up through V's own map tool `v_map` (Amap, called by the voice service through the call's Gateway `tools.invoke`, the phone's position sent as `at` only by the service; Brave local results abroad or as a fallback), a recommendation written for them by the lesson writer, and a page with a `map` block (Amap's JS map, a sketch when it does not load) and swipeable `places` cards that follow V's words. The voice service has no Amap code or key of its own; production adds `VOICE_PLACES=1` and the Amap browser key and code (`/etc/openclaw-voice-places.env`).
- `show_route`: "怎么去、多远、导航" draws the map tool's route on a page of its own with time, distance and Amap's navigation link; the facts go back as an ordinary tool result for the model to say in its own words. With no way said and beyond a walk, the drive is told beside public transport. Distances from a place the caller named say where they are from.
- A lesson or recommendation cut off: "接着说/继续说" says the rest of the same script for every model (`keepCutRest`), and "继续说" said over a script still playing lets it play on.
- Offered to every model kept up to date (SeedRealtime, Gemini 4 Live, SeedDuplex, GPT Live 1.1 through its router), on calls with a screen, for identified callers. Accepted by Tianyi on Candidate `places6-20261208` (bc54f484) on a real phone, 12/08.

## 2026-12-06 — SeedRealtime runs on SeedDuplex's adapter (`voice-seedrealtime-duplex.20261206.1`)

- SeedRealtime 1.3.0.0 is spoken to through SeedDuplex's adapter (`lab/seeduplex-realtime-provider.mjs`, `SEED_REALTIME_PROFILE`) with SeedDuplex's traits plus the camera: `MODEL_TRAITS.seedrealtime` is now `nativeDuplex:true`, `transport:'seeduplex'`, with `directVision`, `sharpFrames`, `proactiveSpeech`, `visualSubjects`/`mediaPromise:'judged'`, `shortToolCalls`; `providerTurnEvents`, `selfInterrupts` and `redial` are off. Lessons, interruptions, echo and the floor judge behave as on SeedDuplex (PR #350; raw protocol probe and regression in `docs/candidates/seedrealtime-on-seeduplex-20261206.md`).
- 主动说话 as tuned on 12/03: a steady 2 fps (the newest frame repeated between the phone's frames for up to 6.5 s), a chosen photo kept for 10 s, a turn the model opens on a silent line counted as its own (fewer than 5 voiced caller frames).
- Accepted by Tianyi on Candidate `sr-on-duplex-20261206` (d1010ef2; lessons and finger digits on a real iPhone, 12/06). The trial `seedrealtime-on-seeduplex` is retired. The old path stays as a way back: `VOICE_TRAIT_TRIALS=seedrealtime-own-adapter` runs SeedRealtime on `seedrealtime-provider.mjs` with its old traits; both go once the new path has run on production. On iPhone Safari (web, not the App) SeedRealtime no longer adds the browser echo stage, and the page no longer redials it after a lost link, as for SeedDuplex. SeedDuplex, GPT Live 1.1, Gemini and Grok are unchanged.

## 2026-12-05 — Describing the camera is no promise to make a picture (`voice-media-promise.20261205.1`)

- Models with the new `mediaPromise:'judged'` trait (SeedRealtime, Gemini 4 Live): whether V's line promised a picture or a video it then did not start is decided by the Decisions model (`createMediaPromiseJudge`, `media-turn-recovery.mjs`), not by its words. With 主动说话 on, SeedRealtime's description of the camera ("现在画面切到桌面…") matched the word check, and V said 「刚才那个我其实还没开始做。你说一声“开始做”」 for a picture never asked for (production, 12/05 02:16). No answer or no key: never nudged. SeedDuplex and GPT Live 1.1 keep the word check unchanged.
- Transcript log: `media.promise-judged` (verdict, probability, ms) and `media.unfulfilled-promise-recovery`, never words.
- `app-media-eval.mjs` logs every live caption and caller row of a camera run.

## 2026-12-04 — Calls with the camera on stay usable; a group photo has V in it (`voice-calls-steady.20261204.1`)

Rebuilt from `main` with PRs #320, #336, #334, #332, #330, #329 and #335 merged one at a time (the integration branch of 12/03–04 is not used: its floor-judge and frame changes dropped 20 of 63 of the caller's turns on the App and cut live frames to about 2 KB).

- Live camera frames are sized to the uplink (`camera-photo.mjs` `liveFrameSize`): the largest of 640–320 px and JPEG 0.55–0.35 that the link drains in about 0.6 s, from the camera's own upload times; never under 320 px. Synthetic App-wire calls at 96 kbit/s: the caller's audio waited at most 595 ms (main: 3553 ms, with the caller's words shed by the App).
- A live frame is not held back for the audio gap its own upload made (`uploadMs`); before, every frame at 96 kbit/s was held back and the model saw the camera only when the caller spoke.
- `create_visual` for models with `visualSubjects:'judged'` (SeedRealtime, Gemini 4 Live): a decision model weighs from the caller's words whether V and the camera's picture must be in it, and adds `camera`/`v` when the voice model left them out (`visual-subjects.mjs`). Stable models are unchanged.
- 主动说话 is on by default whenever the camera is shared (SeedRealtime and Gemini 4 Live), shown as a green dot in the viewfinder's upper left (only the dot is cut out of the App's live picture); 停止分享 is gone (the call bar's camera button stops sharing); what is made shows as a thumbnail in the lower right, in the picture's shape, and counts as shown; the line under the camera is two lines high, so the viewfinder no longer moves.
- Resized previews ask the CDN for `resize=contain` (a width alone kept the original height and squeezed the picture).
- The App, and so the island, starts on the service's default model unless the caller picked another; then on their last pick, kept by the service per caller (`/api/page/model-choice`, a private file beside the App bindings). No App update.
- Gemini 4 Live is offered on production (`/etc/openclaw-voice-gemini.env`, a new root-only env file and drop-in; reasoning stays MINIMAL: HIGH wrote no better image arguments, called later and asked for a video twice).
- With 主动说话 on: the rest of the question V is answering no longer cuts V; a turn the model opens on a silent line (no caller voice since their last turn) is not the caller's; a creation needs a new caller turn; such a turn's answer is stopped while a tool call is out.
- `create_visual` without `kind` makes a picture; the picture judge gives up on its own timer.
- From the merged PRs: redial after a link lost for seconds (#334, App build 60), a video of a picture just made from the camera (#332), a sharp frame of a still picture on fast links (#330), SeedRealtime 主动说话 (#329), Gemini 4 Live (#335), the App and island following the service's default model (#336), heartbeats in the regression scripts (#320). `opencc-js` is a new dependency (Gemini captions).
- An exec that completes without a usable media result is reported as unconfirmed, not done (#335; all models).

## 2026-12-04 — A finished background task is never shown as cancelled (`voice-task-timeout.20261204.1`)

- `createBackendDelegation` no longer stops a task with a fixed 10-minute clock from admission. A task that outlived its call (for example two videos) was cancelled while still working; the stop aborted its run as it finished, the task card read "cancelled", and the voice side sent nothing.
- A task is stopped only after a real timeout: no Gateway event of its runs, no new run and no new progress for 20 minutes, or more than 2 hours in total. Its status is read before any clock, so a finished task always wins; if a timeout stop races a finish and the task reports `completed`, its result is read back and delivered as completed.
- A timeout is reported on the failure card as a timeout, never as the caller's cancellation. Cancel requests carry `reason` (`user` / `timeout` / `failure`); audit event `backend.timeout`. The Gateway plugin records the reason on the task once the Gateway loads this plugin version; the older plugin ignores it.
## 2026-12-03 — The App behaves like the web page during a call (`voice-app-web-parity.20261203.1`)

- New App behaviour is declared per dial: `/status` lists `nativeFeatures` (`caption`, `resume`); the App sends back only what was offered, and the native runtime emits only declared ops. Older Apps send nothing and see no new ops; a new App against an older service sends nothing either.
- Assisted calls (SeedDuplex, SeedRealtime) carry `playback.speechYield:'duck'` in the runtime policy: the App lowers V to a quarter of its volume while the caller speaks instead of pausing, as the web page does. Older Apps ignore the key and keep pausing. GPT Live 1.1 is not assisted and is unchanged on both.
- `conversation.caption` shows the caller's words while they speak (not while muted, not on speaker-routed calls); `reply.sync` failures become a notice.
- The one-socket dial accepts `resumed` (at most 1000 characters) on both dial versions. The web page's own auto-redial sent it and was refused with 400, so a dropped web call could not reconnect; the App now sends it too, so V continues the interrupted sentence after a redial.
- When the App reconnects a dropped call it no longer sends a close request for it first. That request ended the old call as a hang-up, so its board and V's last words were kept only when the service had already noticed the drop; now the new dial closes it as a redial, as the web page's does. A redial that never connects still has the old ID saved and is closed later.
- App build 56 is needed for the App side; the service side changes nothing for builds up to 55.

## 2026-12-03 — SeedRealtime starts without a conversation record upstream refuses (`voice-live-frame.20261203.3`)

- After `.2` every SeedRealtime call on the owner's busy Feishu group failed with 55000000 just after the greeting (production and candidate alike; a bare session on the same key worked). Upstream refuses some conversation-record text with a transient-looking code every time. As SeedDuplex already does, SeedRealtime now starts a new dialog without the record before V has spoken and greets again; the session leaves that record out of later calls (`context-dropped`, `call.record-skipped`). Checked on the candidate: the first call recovered, the next skipped the record from the start, both answered.

## 2026-12-03 — SeedRealtime is the phone's default model (`voice-live-frame.20261203.2`)

- The web node's `VOICE_DEFAULT_MODEL` is `seedrealtime` (its drop-in, backed up, was `seeduplex`), published with the release service's admission hold. The page and an App whose last model is unavailable start on it; an App keeps the model its caller chose; an entry that may not dial it (a guest's) falls back to the caller's own choice or SeedDuplex. The devices' node is unchanged.

## 2026-12-03 — What the camera shows goes to the call's tools; photos are faster and the shape they were seen in (`voice-live-frame.20261203.1`)

- A call whose model looks at the camera itself (`directVision`) keeps its newest frame in memory until hang-up (`live-frame.mjs`). `camera` in `create_visual` images makes or changes a picture from it (with `v`, V's own look); `use_camera_frame` on `delegate_to_v` / `openclaw_agent_control` hands it to the call's own V task; an `explain_on_board` writer is shown it inline. The frame is lent under a private in-memory address for at most ten minutes and revoked at hang-up; the audit log records only `call.live-frame` (use, age). The owner and confirmed Feishu callers alike; guests and Public have no picture. A new model gets it by declaring the trait.
- A live frame lapses 20 s after the camera stops sending; a chosen photo counts for three minutes. A yes or no written as text (`"True"`) is accepted for every model, as a number written as text already was: SeedRealtime's `use_camera_frame` had been refused.
- Every model with `create_visual` is told to make and change pictures with it; SeedDuplex had written edits by hand into `exec` and they were refused before submission (`--prompt` is now also read as the description).
- On a model without the live camera the camera button takes one photo (拍一张给 V 看) with an inviting hint; the viewfinder is 3:4 and a photo or live frame is exactly what it shows. A photo goes up on the board at once, is looked at from its bytes while stored behind, and every upload is a bounded JPEG first: shutter to V's first words fell from about 10.6 s to about 6 s on SeedDuplex, and a phone original no longer takes half a minute and fails. A typed question's voice is made while the picture is being looked at.
- A picked picture can be let go of: its 这张 × mark, or a tap on the page.
- `seedrealtime` is accepted as the service's default model; a node that does not offer it defaults to SeedDuplex.

## 2026-12-03 — The CLI shows who is calling, recent calls and what was said (`voice-cli-calls.20261203.1`)

- `v-voice calls active`: calls in progress or connecting (entry kind, the conversation and caller names the service already holds, model, terminal, start and duration) and the background task count. `calls list`: recent calls grouped by sessionKey, like a session list, filtered by time and entry kind. `calls messages --session|--call`: what was said, in order, with tool names and outcomes (#321).
- Read only, from the service's memory, the existing `voice-text-audit-v1` log and call reports; `--table` for a person, JSON otherwise. New calls record `call.entry` (entry kind and terminal, no names).
- Access control for call content depends on the agent layer: the CLI does not restrict by person. V's voice-cli skill answers these questions only when Tianyi asks.

## 2026-12-03 — SeedRealtime stops when asked and the App shares the web's media path (`voice-seedrealtime-interrupt.20261203.1`)

- SeedRealtime now takes part in SeedDuplex's yield and floor judge: when the caller starts talking V ducks first, and stops only when the words are meant for V, so a bystander no longer cuts a lesson short (#317).
- Lesson audio reaches the phone at the pace it plays (at most 1.5 s ahead) instead of as one ~2 MB burst over the cross-border link, so 「停」 takes effect at once; it had arrived up to 10.6 s late. A stopped lesson resumes on 「继续」, and a backlog of the caller's audio is caught up instead of replayed late.
- The web page's microphone goes up as Opus with an uplink-lag guard (#303), and App builds that send `nativeMediaVersion=1` (build 55 onward) use the same Opus path and report uplink backlog and playback; older App builds keep PCM unchanged (#316).
- Vision, redial and the iPhone echo stage are chosen from one trait list shared by the service and the page instead of by model name, so a new model gets them by declaring traits.

## 2026-12-02 — SeedRealtime on every Feishu group and DM phone (`voice-seedrealtime-feishu.20261202.1`)

- SeedRealtime 1.0 and its live camera were offered only on the owner's fixed entry (`visionAllowed`: `personal-tianyi`); a Feishu group or DM phone, even dialled by the owner, had no SeedRealtime. They are now offered to every caller Gateway admitted on a Feishu group or DM phone (`feishu-current`) (#314).
- Unidentified guests and Public still cannot see or dial it (403). Making pictures and videos (`ownerMedia`) and saving reference images (`referenceAllowed`) stay with the owner, as for SeedDuplex on those phones; camera frames go only to the call's model. A group call does not take up another caller's lost camera call.

## 2026-12-02 — Calls with the camera on stay smooth (`voice-camera-smooth.20261202.1`)

- On 12/02 (build 51) turning the camera on stalled the App's audio for 12 s and the call reconnected: two full-quality VGA frames a second (90–170 KB each) went up the phone's cross-border uplink. Frames for the model are now 640 px JPEG 0.55 (about 30–50 KB), at most one a second, waiting four times as long as the last upload took (up to 6 s); the service does not take a live frame while the caller's audio is 400 ms or more late (`frame-yield`); a chosen photo is always taken (#313).
- Opening or flipping a lens shows the last picture (or nothing yet) under frosted glass instead of the words 正在打开相机, on the web and in the App.
- A bound App at rest no longer shows 就绪 under the model, as on the web (decided in the served page).
- On the App, SeedRealtime hears silence from the caller until its greeting has played on the phone (8 s at most, new model trait `selfInterrupts`): the phone's echo canceller had not yet heard V, V's own voice leaked back and Seed cancelled the greeting about a second in (2 of 3 App calls).
- iOS build 53 (TestFlight): the camera is a live native preview layer under the page (`cameraLayer`) instead of a JPEG every 500 ms; a live frame waits while more than 16 KB of the call's audio is queued; each lens is turned upright by `AVCaptureDevice.RotationCoordinator` (the iPhone 17's front camera came out sideways after a flip). Older Apps keep the JPEG preview.
- Checked by Tianyi on the Candidate with build 53 (12/02): smooth preview, no uplink stall or reconnect in the logs, greeting not cut off, front camera upright.

## 2026-12-02 — SeedRealtime 1.0 on the personal entry (`voice-seedrealtime.20261202.1`)

- SeedRealtime 1.0 (camera, live vision) is offered on the personal entry; Duplex stays the default model (`VOICE_DEFAULT_MODEL=seeduplex` unchanged). Enabled with `VOICE_SEED_REALTIME=1`; other entries are still refused the model (`visionAllowed`).
- Seed cancels a reply whose function call is not out within about 1 s. Seed is offered creation only through `create_visual` with a prompt of 40 characters or fewer (`shortToolCalls`); the service builds the Makaron command.
- `create_visual` `images`: Seed is told in the tool which picture to name (`v` for itself, `a1`, `a2`… for pictures on screen); the board's rules fill in only when Seed names none or only `v`. Synthetic regression: 12/12 references right.
- Proactive speaking off; the "guess and ask" line removed. Known gap: no line before a creation call; V speaks when the result is back (about 10–15 s). Asked Volcengine about the 1-s limit.
- Includes main up to #309 (merge of `codex/seedrealtime-vision`, PR #300).

## 2026-12-02 — A picture V makes shows on the phone sooner (`voice-image-speed.20261202.1`)

- The board was told a made picture was ready only after the conversation row's receipt; a page showing the board has no such row, so 15 of 30 pictures (11/21–12/01) waited out the whole 2.5 s. The board is now told at once (#307).
- Frames, version thumbnails and the conversation row show Makaron storage's resized copy (1080 px wide, about 160–220 KB instead of 300–600 KB, 2 MB for the PNGs before 12/01) and fall back to the original if it fails; enlarging and saving keep the original. While something is being made the page keeps the connection to that CDN warm (a 37-byte request every 8 s, at most 90 s): from China a new connection cost 0.2–2.2 s plus up to 3.7 s of TLS on a lossy line. The develop animation is 0.7 s (was 1.5 s). The Makaron CLI no longer runs its npm update check before every command (#307).
- Measured on the Candidate (12/02, two pictures, Doubao): board ready to the page reporting the picture on screen 1.55 s and 1.25 s; before, an estimated 4–15 s from the parts. Generation itself is unchanged (about 11 s for GPT Image 2.6 Flare plus 1.1–1.3 s to store).
- The call log keeps generating/storing time, image size and format (`tool.media-cli` result) and the page receipt (`tool.media-cli` published); the board log has `board.asset-shown` (#307, #308).
- Already running since `524cf6a0` (released as `voice-feishu-entry-speed.20261202.1`, which contained #307); this release adds #308 and the entry on the home page.

## 2026-12-02 — Reopening the phone inside Feishu is faster (`voice-feishu-entry-speed.20261202.1`)

- Inside Feishu, every entry asked the H5 SDK for a login code and Gateway for admission before the page could dial (3.8–5.4 s measured on desktop). A login this browser already made for this conversation is now used at once, once Gateway admits it; the SDK login still runs, in the background. Another account reloads the page; a Feishu refusal ends the remembered login (a confirmed card still survives it, as before); a check Feishu cannot run (no SDK in a desktop conversation tab, script or time out) keeps it.
- A successful Gateway admission for one caller and conversation is reused for 3 minutes (`ADMISSION_REUSE_MS`), so opening the page and dialling no longer ask the same question twice. A refusal is never kept; someone removed from a conversation can keep calling it for at most those 3 minutes.

## 2026-12-01 — Calls from Feishu desktop conversation tabs open in a Feishu window (`voice-feishu-mac-window.20261201.1`)

- Feishu desktop shows a conversation's top tab in an embedded view whose user agent has no `WebApp/` token: the H5 SDK never defines `h5sdk` there (every load was logged as `sdk-missing`) and `getUserMedia` is refused without a prompt, so a dial only ever said to allow the microphone. A Feishu web window (the `web_url` AppLink, `mode=window`) has both.
- In that tab the SDK is no longer loaded (the failed step is logged as `desktop-tab`), and a dial without a microphone grant opens this conversation's phone page in a Feishu window. Phones, browsers and Feishu web windows are unchanged.
- A refused microphone inside desktop Feishu says Feishu refused it instead of asking to allow access.

## 2026-12-01 — The owner's own devices are remembered (`voice-remember-device.20261201.1`)

- The personal page removes the access token from its address as soon as it has been exchanged, and the cookie lasted seven days without renewal: a bookmark stopped working a week after the full link was opened, however often it was used. The owner's entry (only `tianyi`) now lasts a year and is renewed, same visitor, at most once a day while in use. An expired cookie is never renewed; rotating the entry's token ends every device. Guests, temporary grants and every other entry are unchanged.
- A Feishu browser login lasts a year for the registered owner only (30 days for everyone else, as before, and still not extended by use). The long grant ends at once when the owner is taken off the private list; Gateway admission is still checked on every entry. Inside Feishu nothing is loosened: an ordinary login is still confirmed each time.
- A saved address of a Feishu phone also needed the seven-day visit cookie, so it was refused after a week although the login was still good. The page's own status request now issues a new one to the registered owner, signed in and allowed that entry at that moment; a cookie that still works is kept, and no other caller, phone, API or site gets one.
- A failed in-Feishu login is logged with the step it failed at (script, sdk-missing, sdk-error, request, timeout).

## 2026-11-30 — Lesson boards draw real curves (`voice-board-curves.20261130.1`)

- The lesson's `draw` canvas had one bent line, `wave` (a fixed sine between two points), so rainbows, orbits and every function graph came out as wavy lines or triangles. New shapes: `curve` (open centripetal Catmull-Rom through 3–8 points), `arc` / `sector` (centre, radius, degrees), `ellipse`, and `"dash":true` on any line.
- New `axes` / `plot` / `dot`: a plot is a formula (`1.1^x`, parsed by a small recursive-descent parser in `board-plot.mjs`, never `eval`) or data points, on the axes before it; the y range is fitted and written by the service when omitted; curves break at asymptotes; a dot is a point in the graph's numbers with optional dashed guides to the axes. Other shapes still draw on the same canvas.
- Curves, arcs and plots are traced by the pen when V reaches them; plots on one pair of axes change colour; labels near each other step apart. The lesson KIT (shared by Doubao and GPT Live 1.1) and the script writer's hints describe the new shapes.

## 2026-11-30 — Lesson photos found or said to be wrong are replaced (`voice-board-photo-swap.20261130.1`)

- A photo the checker finds is not the thing is replaced by the next search result (checked first), at most 3 times a photo and 12 a call; none right and it is taken down. Only checked photos are kept on disk (14 days, was 365), and a wrong one is remembered so the same name never picks it again; sites whose photos are often wrong rank lower.
- When the caller says a photo is wrong, the board director swaps it (`{"op":"swap"}`, bounded to this call's photos and to the caller's own words); the page fetches the new one at once.
## 2026-11-30 — SeedRealtime 1.0 实时看图（Candidate）

- 在个人候选入口可选豆包 SeedRealtime 1.0，通话时发照片或打开相机边看边聊，由模型决定何时打断。原有 SeedDuplex 可在同一入口选择。
- `create_visual`、多步查询续接和整数参数容错移到共用能力层：SeedDuplex、SeedRealtime、Grok 拿到同一套创作工具和多步指引（`media-cli-policy.mjs`、`session.mjs`）。
- `create_visual` 可以带画面上的图和 V 自己的形象（`images`，按编号或名字，看板换成链接）。以前用户说「用你的形象」时，看板要求带上 `--image v`，结构化调用却没法带，作图被拒。
- SeedRealtime：V 自己的话（结果、讲解稿、进度、道别）等来电者说完、模型说完再说；结果刚开口就被打断（1.2 秒内）补说一次，讲解稿不重讲。一轮说过话、或者紧跟着模型取消自己的回复而开出来的一轮，安静满 2 秒仍没结束（来回打断一两次后，或者模型自己取消后，都会出现这种情况），就用 `input_audio_buffer.commit` 结束它。原来那个 1.2 秒的取消后兜底，由这条规则取代。强制结束后 4 秒模型仍不回答，V 会说一次「刚才那句我没接上，你再说一遍？」，不再一直沉默到空闲挂断。`create_visual` 的 `images` 写成 JSON 文本或逗号分隔的名字，也按同一组图处理。
- 生成失败的原因不再被 makaron-cli 的升级提示盖住。
- 开着镜头时作品做好，画面上会出现「做好了 · 查看」，点一下回到看板。
- SeedRealtime 作图、做视频前先说一句：12-01 晚试了三种做法（写进工具说明、调用后马上回「已开工」、另开连接说 Seed 自己写的开工语），真人实测都让对话变乱，已全部撤回。候选回到 7bcc3230：等作品做好再说话，主动说话关闭。
- SeedRealtime「自己取消回复」查清了：回复如果约 1 秒内没把工具调用整个发出，就会被服务端取消，而且取消时什么都没说。原因是画面描述写得长、先说一句再调用，或者在 exec 里写 makaron 命令，都会超过这个时间。现在 Seed 作图、改图、用图做视频一律走 `create_visual`，要用的图写进 `images`，画面描述限 40 字以内，视频脚本仍由服务端导演模块重写（`capabilities.mjs` 的 `shortToolCalls`）。Duplex 不变。
- 来电者指着某张图说话，模型却没带上这张图时，由服务端补上。看板现在认得「你在玩……」（画的是 V 自己）、「类似的」「上一张」（上一张做好的图），以及「第二张」这类序号。说「第二张做个视频」而模型只填了 V 的形象时，换成第二张。
- 去掉 Seed 的「话说一半先猜、先问」提示词：它会让 V 把普通的作图请求描述一遍、不去画。
- 候选关闭主动说话：真实画面里拿东西给 V 看、换画面，它都没有主动开口。

## 2026-11-28 — 通话中拍照提问（voice-camera-question.20261128.1）

- 开放参考图的通话可直接点通话栏的相机拍照，聊天框内只保留选图入口。拍照时使用输入框的问题或默认“这是什么？”提问。桌面只采集一帧视频，移动端使用系统相机。iOS App 通过绑定的当前通话上传照片。

## 2026-11-28 — 电视回复连续播放（voice-tv-reply-audio.20261128.1）

- 在电视原生音频时钟上提前排入已收到的语音，减少 WebView 忙于更新讲解和聊天时的断音。

## 2026-11-28 — GPT Live 1.1 edits the picture on the screen (`voice-gpt-live-screen.20261128.1`)

- GPT Live's router writes the tool arguments but was never told what is on the screen, so "把刚才这张改成夜晚" became an edit command with no picture, which the executor's material check refused before submitting (nothing charged).
- The router now reads what a function-tool model reads: the screen policy (`ASSET_POLICY` and V's standing pictures, via `screenPolicy()` and `routerNotes({screen})`), and the screen's current list (`屏幕素材现状`, a1, p2…) each time it routes (`screen` in `route()`).

## 2026-11-28 — Call images back on GPT Image 2.6 Flare (`voice-call-images-flare.20261128.1`)

- Images made in the call (asked for, edited, and a lesson's drawn pictures) use Makaron `gpt-image-2.6-flare` again instead of `gemini-2.1` (Nano Banana 2.1). The model is named once (`CALL_IMAGE_MODEL` in `media-cli-policy.mjs`): the voice instructions, the executor guard (which accepts only it) and the lesson picture maker read it.
- Up to 15 `--ref` pictures besides the base (Flare takes 16 inputs in all, per Makaron's image model capabilities; Nano Banana 2.1 took 14).
- The live broadcast's own frames are made by the Makaron Director with its own models and are not changed here; a broadcast opening on a call picture opens on a Flare picture.

## 2026-11-28 — Typed messages and pictures reach both models (`voice-typed-input.20261128.1`)

- Doubao (Seeduplex) answers speech only: a text item is history and is never answered, and `response.create` is an unknown event that ends its session (probed on its endpoint). A typed message is now said in a voice that is not V's (Seed TTS 2.0, same key) and committed as the caller's own turn (`input_audio_buffer.commit`), with the exact words beside it as a documented history pair; Doubao answers in its own words with all of the call's tools. Doubao reads history added mid-call only from the turn after next (probed: a fact added and then asked about was unknown, asked again it was known), so an empty turn is committed first (answered with nothing, ~1.2 s); the message's turn then reads its exact words and a picture's description.
- New trait `typedInput` (`text` for GPT Live 1.1 and Grok, `speech` for Doubao); `typedTurns` keeps meaning a service nudge, which Doubao still does not take.
- Shared for every model: a typed message is recorded and shown as the caller's line at once; a picture still being looked at is waited for (at most 5 s) and its description reaches V before the question; a message that cannot be delivered is reported instead of shown as sent. Typed turns are never weighed as side talk by the floor judge.
- The asset eye is told an uploaded picture is the caller's own, not something V's backend made; the shared screen policy tells V the caller's own pictures are listed and described there (Doubao used to answer "I cannot see pictures").
- The page sends a message typed while a picture is still uploading only once the picture is on the board.
- GPT Live 1.1 does not delegate for typed words (a typed weather question twice got "好,我去看看" and nothing; spoken, it was delegated). A typed message is now a finished caller turn in the bridge (remembered and routed ahead like a spoken one), and the tool the router chose for it is started when the model has not delegated within 2.5 s, as was already done for lessons (`typed-unprompted`); chat is left to the model.

## 2026-11-28 — 电视头像拨号跟随网页的语音模式（voice-tv-dial-policy.20261128.1）

- 桌面快速拨号与普通网页共用拨号参数，保留预热、当前豆包输入模式及所选声音。

## 2026-11-28 — 电视讲解跟页和语音通话（voice-tv-lessons.20261128.1）

- 电视与网页共用讲解分页、标题与正文。电视接通后可一键全屏，支持流式字幕、压缩音频双向传输与重复道别挂断。





## 2026-11-28 — A lesson draws a picture only where it has no photographs; a slow photo is no longer a missing one (`voice-board-photos.20261128.1`)

- A lesson's script may still ask for a picture to be drawn (「现画：…」), but only for a page with nothing to show: not where the script shows a photograph, a pictured item or a page of pictures, not where a photograph has gone up on the page since the script arrived (a print put up on the caller's question before there was a script does not count: a bedtime story told in drawn scenes was otherwise left with that print alone), and not where the page is already full (four blocks). The illustrator is told it may draw only then (`make`), and the director checks the same before anything is made (`mayDraw`). Of the ten pictures drawn for the owner's lessons on 11/21–27, nine went up beside one to six photographs, and two more were made for a full page and never shown.
- `board-photo.mjs`: a picture whose files did not arrive in time, or whose server failed (5xx, timeout, the lookup's own limit), is "not just now", not "no picture": it is no longer kept as an answer, and the page is told 503, not 404. Before, the page took the 404 as final and left the item without its picture for the rest of the call. Of the 23 board lookups that ended "none" on 11/21–11/27, 15 found a picture when asked again on 11/28.
- A result whose file another thing on the board already has no longer ends the search: the next results are tried (each still passes the same "not another thing's file" test).
- Every "none" is logged with why (`no-results`, `unranked`, `no-file`, `taken`, `unreachable`, `timeout`) and whether it is settled; each picture the page is refused is logged as `board.image` with its status and reason (no picture contents, no chat text).
- The page asks again twice (after 2.5 s and 6 s) before it gives a picture up.

## 2026-11-26 — One capability layer for every voice model (`voice-shared-model-layer.20261126.1`)

- `capabilities.mjs`: what differs between Doubao, Grok and GPT Live is a trait table (`MODEL_TRAITS`), not model-name checks; tool briefs are written once (`TOOL_BRIEFS`).
- GPT Live's router reads the same tool-choice policy (`toolChoicePolicy`: task routing and hand-off, task control, consent, calendar service) that Doubao and Grok read in their instructions, and each tool's whole description. Router eval over 38 invented cases on V: 185/190 vs 180/190 for production; median routing time up 20–140 ms.
- Doubao's and Grok's instructions are unchanged byte for byte.
- The experiment that had every model retell lessons in its own words (`VOICE_LESSON_RETELL`) was reverted before release: the board's sentence-by-sentence follow-along was lost.

## 2026-11-26 — A line not said to V reads 「仅倾听」 on web and iOS (`voice-listen-only.20261126.1`)

- The native runtime marks a caller line the floor judge heard as not said to V as a listen-only row, so the iOS app shows it the same way as web without an app release; the shared UI shows it as 「你 · 仅倾听」, faded, instead of web's own caption.
- Released together with the homepage changelog entries for 11/26 (#277, #279).

## 2026-11-26 — Side talk no longer cuts a lesson (`voice-lesson-barge.20261126.1`)

- While a lesson still plays, an utterance is judged by OpenAI's Decisions API (direct, threshold 0.6) as said to V or not — by meaning, no word lists. Not to V: the lesson plays on. To V: it stops in about 1.5 s (production median was 3.6 s).
- The judge reads the lesson actually playing and the request it answers, not a reply it dropped; a long joined utterance is read by whom it opens to.
- A recognised utterance no longer holds playback with no limit; web lowers V's voice instead of pausing while someone speaks; each judgement is logged as `floor.judged`.
- Outside callers can dial after confirming the card; sending work to another group goes to background V (#275).

## 2026-11-25 — Live broadcast recordings upload in parts (`voice-makaron-director.20261125.1`)

- A full-flow production check found the 15-minute relay limit was not enough: Cloudflare ends a request whose origin has not answered in about 100 s (HTTP 524), so a single recording upload over the slow tunnel never finished.
- The Makaron player now uploads 512 KB parts while the show runs (Makaron dev, `x-recording-offset`, with `x-recording-final` on the part that closes the file). The Voice relay passes those two headers on, numeric only, for the recording upload.

## 2026-11-25 — The owner's entries pay for media with the owner's account (`voice-owner-media.20261125.1`)

- A call from Tianyi's own entry (`permissionProfile` `personal-tianyi`) mapped to a group whose self-registered Makaron account had 2 credits. Since 2026-11-22 the call paid for media with that group binding, while the same session's background tasks pay with the account the Gateway injects (the owner's, 34k credits). An image request on the call reported insufficient credits.
- The owner's entries now reserve with `ownerMedia`: the media runner uses the owner's account (the same store the explicit company binding reads) and never registers a group account for them. Its credit message names the owner's account.
- Other confirmed callers keep their session binding.

## 2026-11-24 — Live broadcast recordings reach the server on a slow uplink (`voice-makaron-director.20261124.5`)

- Online acceptance found the recording upload cut off: through the production tunnel it arrived at about 70 KB/s, and the Voice relay gave every Director player request 95 s. The recording upload alone now gets 15 minutes; other player requests keep 95 s.
- The Makaron player records at 0.9 Mbps video and 64 kbps audio (Makaron dev), about half the earlier size.

## 2026-11-24 — Live broadcast on the lesson board released (`voice-makaron-director.20261124.4`)

- The Candidate work below (2026-11-23 to 11-24) goes to production: the voice model opens, steers and ends a Makaron Director broadcast with `improv_live`, the show advances its own story, and the recording is archived on the board.
- It is offered only to the personal entry (`permissionProfile` `personal-tianyi`) on a service with `VOICE_IMPROV_LIVE=1`, a Director CLI path and a Director address; other callers, the App's native runtime, robots and speakers do not get the tool.
- The Director runs beside the Voice service on the same host (Makaron `services/director/start-host.mjs`), accepting only that service's Makaron key. Provider costs are that deployment's own; Makaron credits are not charged.
- The Gateway is not restarted by this release.

## 2026-11-24 — The live broadcast advances its own story (Candidate)

- Makaron Director runs a showrunner on DeepSeek flash for shows opened with `--story`: it plans a 6–10 beat arc when the show starts and releases one beat once the current direction has held on screen (8 s after the opening, 7 s after its own beat, 12 s after the caller's).
- The opening goes to the provider unchanged and the first plan runs beside connection setup, so the start is not held by planning.
- A shot the voice model wrote is sent with `--ready`: it skips Makaron's spoken-draft cleanup and its 650 ms pacing. The live player keeps one poll open, so a new direction leaves for the provider as soon as it exists. The showrunner then drops its queued beats and replans around the caller's direction.
- Each showrunner beat carries a short audience caption, shown under the picture like the host's captions.
- When the voice model gives no caption, the caller's whole request is shown under the picture with spoken fillers (「好」「然后呢」) dropped, instead of only its first phrase.

## 2026-11-24 — Live broadcast review (Candidate)

- The Director worker runs beside the Voice service, so signaling, directions and recording uploads no longer cross a long relay.
- A broadcast survives brief relay errors, retries one failed WebRTC offer, and reports why it ended (time limit, lost connection, caller).
- The model receives Makaron's own error text and the end reason, and writes a short audience caption for each shot instead of showing the Director prompt.
- The live picture and its recording use the board's work frame, REC timer, lesson-hand caption and one end control.

## 2026-11-23 — Makaron Director on the lesson board (Candidate)

The web call uses the private Makaron CLI Director session. Scene directions and requests to end the broadcast use the active session. The board shares its existing space with the live picture and keeps the call connected.
## 2026-11-24 — GPT Live 1.1 is given whole results, as Doubao is

- GPT Live 1.1 was given every tool result except a search cut at 2,400 characters: a day of six meetings showed it three, and a page or a background task's result stopped mid-way, so it said what it had and seemed cut off. Doubao is given the same results whole up to 32 KB.
- Every result now reaches GPT Live whole up to that same budget (`TOOL_RESULT_MAX_BYTES` in `search-result.mjs`, now also the bound Doubao and Grok check), and only past it is cut. Search and memory digests keep every passage as returned instead of six cut to 520 and 1,200 characters.
- Doubao and Grok receive exactly what they did.

## 2026-11-24 — iOS App calls no longer end five seconds in

- The relay's keepalive line (`{"type":"keepalive"}` every 5 s, added 11-24 for web pages behind middleboxes that drop pings) went to every client. The released iOS App reads each line of a native-runtime call as a runtime frame and fails the call on one it does not know ("当前服务的语音协议尚不支持"), so every App call ended about five seconds after connecting, whatever the model. The line now goes only to phone web pages; the App and speakers get the protocol ping alone, as before.

## 2026-11-24 — GPT Live 1.1 released; GPT Live One retired (`voice-gpt-live-11.20261124.1`)

- GPT Live 1.1 (below, from the Candidate of 2026-11-20 to 11-24) goes to production. It is offered on the phone where the service has `VOICE_ENABLE_GPT_LIVE_11=1` and a login; robot and speaker endpoints are not offered it.
- GPT Live One leaves the phone catalog (it stays available only with `VOICE_ENABLE_GPT_LIVE_ONE=1`); a page or App that still asks for it is told to choose again.
- The default model and Doubao are unchanged. The Gateway is not restarted by this release.

## 2026-11-20 — GPT Live 1.1 with this call's own tools (Candidate)

- New relay model `gpt-live-11` (`gpt-live-1.1-codex`) on the ChatGPT (Codex) login. That login is admitted over WebRTC only, so the Voice service is the media peer (`gpt-live-peer.mjs`, werift + Opus) and the phone, app and page keep the existing relay; no Gateway change or restart.
- GPT Live has no function tools: it delegates, and the application works out from the conversation what is wanted. A delegation that one of the call's own tools can answer becomes that tool call (`gpt-live-router.mjs`: one fast function-calling request that is given the last turns and whether a task is running; with no usable answer, the backend). The choice starts when the caller stops speaking and is used by the delegation that follows. Only real work reaches `delegate_to_v`.
- The ChatGPT login ignores `session.instructions` and answers as "ChatGPT" from its own prompt (measured on `gpt-live-1.1-codex` and `gpt-live-1-codex`). The instructions therefore travel as developer messages in `initial_items`, in the structure OpenAI documents for gpt-live-1.1 (Backchannel / Interruption / Delegation policy), with V's name and tone first.
- Greeting: asked for when the call is ready and again until V speaks; withdrawn when the caller speaks first. Search and memory results are given to the model as plain facts (no external-content wrappers, no links); the first version cut wrapped JSON at 1,800 characters.
- Explain mode: "讲解/解释/讲讲" becomes `explain_on_board`; the lesson script is given back with the documented read-as-written wording and the board follows the voice. A running image or video creation is followed on its own execution and only the outcome is told.
- After the first real call (2026-11-20 evening):
  - The caller's unfinished words were passed on as transcripts; the page shows every unfinished transcript as V speaking and the board draws from it, so the caller's words appeared in V's bubble and on the board. They are now passed on once, whole.
  - A script the model reads was captioned with the model's own text (other punctuation, split by interruptions), which the board did not recognise as the script: it drew a second page from the speech, without the lesson's pictures. The caption is now the script as written, as far as the voice has got (`V-backend-summary`, as with Doubao), and the board takes any part of the script being read for the same page.
  - A finished task turned into a script was handed over with "tell the user this" and paraphrased, with nothing drawn; it is now read as a script. While the script is written the model is told the result is in. Results are no longer held back while the caller speaks: the model waits for the end of the caller's turn by itself.
  - Memory records are given at the length the search returned them (they were cut to 520 characters each; Doubao received them whole), with where each comes from. Stories and requests for pictures go to the lesson tool; names are kept as spoken (a nickname transcribed as a number is not an age).
  - The page showed a lesson's pieces at once when the caption grows as the script is read (a cue not yet in the caption counted as tied to nothing): they now wait for the voice. A lesson with pictures counts as the promise of pictures kept; the unkept-promise check used to nudge the model to start a creation, and clear the phone's audio, as the script began.
  - V's character on this model is written as sunny, sweet and gentle, and the page offers the model's voices (nine; `marin` is refused on the ChatGPT login).
- After the second real call: a long result is asked about once, when all of it has arrived, and says nothing else is running; "let me think" / "I'll check" with nothing delegated is called out once; V's own goodbye without a hang-up delegated ends the call, and the caller's goodbye over it neither clears the audio nor cancels the hang-up (GPT Live 1.1 only; for the other models any speech cancels a hang-up, as released); a cough transcribed as a marker is not a turn, and a caller's turn that draws nothing leaves the script's page in place; V's character is sweeter, at a normal pace.
- "It sounds like reading": the call is created like GPT Live One's and the audio path was clean; V's answers were twenty-second finished paragraphs because the instructions (which on GPT Live One never reach the model) carried pages of style rules. The instructions now start with how to speak (a live call, one or two sentences, then listen), keep only who V is and how V thinks from the shared persona, and results are told the same way.
- Halting playback: GPT Live's voice arrives at the speed it plays, and the page started with 120 ms in hand; on a real call the queue ran dry 61 times in 167 s of speech. For this model the page starts with 320 ms and widens (to 680 ms at most) each time the queue runs dry mid-reply. The media peer counts packets it gave up on. Pace is asked for as calm and unhurried (about 5 letters a second measured, from 5-6.4).
- Lessons about something current (all models): the search made for a lesson names the year and month ("今年…" returned last season's pages), its results reach the writer as dated plain lines instead of wrapped JSON cut at 8,000 characters, and the writer is told today's date and to take the newest dated source for what is true now. GPT Live: pace back to conversational; a script is said to its end.
- GPT Live answered a lookup with far less than Doubao from the same six passages: its copy was cut at 2,400 characters (the last two results lost) and the short-turn rule stopped every answer after two items. The whole result is given and a lookup is told in full.
- A stronger model behind the voice: gpt-live-1.1's hosted delegation is refused on the ChatGPT login (HTTP 401 from the backend call). A stand-in on the same subscription (`web_answer`, a second answer from a model that reads the pages) was tried for one build and removed: short tasks here are answered by the call's own tools, without a backend model.
- GPT Live explains and tells stories itself: the lesson tool (a script by another model, read out) is no longer offered to this model unless `VOICE_GPT_LIVE_SCRIPTED_LESSONS=1`; what needs facts is looked up first, and the page draws along with the speech. An explanation begins when the question ends (a script began 7 s later).
- No fixed patterns in front of the routing model: which tool is the model's judgement (they decided 7 of 49 choices on real calls and could only be wrong by keyword). Measured on V, 24 sentences twice: `deepseek-flash` direct 48/48 right, median 652 ms; `openai/gpt-6-luna` through OpenRouter 48/48, 1,088 ms. OpenAI's Decisions API, measured with a platform key: 48/48, median 297 ms, the tool only, no arguments. It is asked beside the function-calling request (`VOICE_GPT_LIVE_DECISIONS_API_KEY`, off without it) and settles tools that take no arguments; the rest wait for the arguments as before.
- The two repairs behind the model are judged, not matched: whether V's short reply is a goodbye nobody acted on, an empty "let me think", and whether the caller's words during a hang-up are only a goodbye were word lists; they are three yes/no questions to a model now (one Decisions request with three predicates, or the routing model through a function call; nothing is repaired without either). Measured on V, 23 invented exchanges twice: Decisions 46/46, median 307 ms; `deepseek-flash` 46/46, median 844 ms. The session keeps no list of farewells: it asks the voice path (`keepsEnding`), which only GPT Live 1.1 has.
- Driven through its own page with synthetic speech as the microphone (2026-11-23), which found: audio that arrived late in a burst stayed late for the rest of the call, up to two seconds (frames of a pause are now skipped until it has caught up; speech never is); "wait, don't hang up" said over V's goodbye was never heard in time (the page is not told to hang up while the caller is audibly speaking or their words are being judged); a lookup the model promised and never delegated was only pointed out to it (it is now made for the model when the caller's words call for one); a plain goodbye the model answered without delegating took 5.7 s to end the call (now half a second after its reply). Measured against Doubao on the same page: the tools start as early, V begins to speak sooner, and the answer itself comes later (the time 5.3 s against 3.1 s, a search result 8.5-11.9 s against 4.6 s); see the Candidate note.
- A real call ended in mid-sentence when the phone's socket closed without a close frame (the page's statistics were regular up to 0.7 s before; nothing on the service's side ended it). A GPT Live 1.1 call whose relay socket is cut is now dialled again by the page itself (twice in a row at most, no ring, the audio context of the first tap kept), the service keeps for two minutes what was being said, and V says it is back and goes on from where it stopped; the dial carries what the page saw of the lost call (`call.resumed`).
- Settings: the top-right entry opens a sheet with V's voice for the selected model and iOS binding as a row; the inline voice select has left the home screen. Doubao offers six voices instead of one, each checked with a real session before being listed (an unknown speaker id is accepted upstream and then yields a silent call, so the service refuses one it does not list). Speakers, robots and the iOS App's native dial are unchanged.
- Pictures for what V explains in its own words: the board's illustrator first reads what the answer is about (a set of things one can see becomes a gallery with a photograph an item; how something works keeps diagrams and no photographs), a call without scripts may open with three or four photographs when the caller stops speaking, a page without a script holds six at most, and a thing rewritten keeps its search term. The page reports a long sentence as it is spoken (after a short first sentence nothing was asked for 12-18 s). "I'd like to see more pictures" is no longer routed to the creation tool. Replayed through the real illustrator: items with a picture 0 of 9-11 → 6, 5-7 of 16-17 → all; explanations of how something works 0 photographs before and after; scripted lesson pages unchanged.
- The login: GPT Live 1.1 can take the Gateway's own ChatGPT login, the one its GPT Live One uses, instead of a copied token file. The `v-voice-gpt-live` plugin answers `voice.product.gpt-live-auth` (admin scope) by the host's own profile call, and with `VOICE_GPT_LIVE_AUTH=gateway` the service asks for it, held in memory ten minutes at most; the agent whose login it is is named (`VOICE_GPT_LIVE_AUTH_AGENT`). Tried on the host: a token good for 215 hours that a GPT Live 1.1 call accepted. The method runs only once the Gateway has loaded the released plugin.
- The mark keeps with what V tells: the model's captions arrive in step with its voice, so a thing could only be drawn after it was said and the mark was a step behind. The page now leads: what the caller's question put up is told to V (with "say it yourself", or in passing when it is already answering) so that it names those things in that order, and an item takes the mark when V says its whole name, two characters included. On the Candidate's page, name in the caption to mark on the item: 0.6-2.3 s in seven of nine, 3.5 s and 5.3 s around a pointer on a picture (6.9 s and 7.8 s before for two-character names).
- The home page no longer says which voice is on (Settings does). GPT Live One leaves the phone catalog unless `VOICE_ENABLE_GPT_LIVE_ONE=1`; a dial for it is told to choose again and the default moves to GPT Live 1.1 where offered, else Doubao.
- The page is written in the language V is speaking: the rule was the lesson writer's only, so a page drawn from speech (everything GPT Live 1.1 explains; Doubao's answers outside a lesson) stayed in Chinese when the call moved into French. The illustrator now writes in V's language (the caller's before V speaks; what was found is no measure; a page written earlier is rewritten). On the Candidate, GPT Live 1.1 in French: 22 of 24 texts French. Doubao's lesson asked for in French was and is French; asked in French without saying so it was twice given in Chinese (its recognition of the French, not changed here).
- V's speech broke up in long answers (one to three stops each in a real call). Measured: OpenAI sends the voice a little slower than it plays (46 to 50 packets a second where 50 are due, none lost, timestamps whole), so the page's queue was eaten until it ran dry in mid-word. For GPT Live 1.1 the page's player now holds the pauses V makes anyway (after 120 ms of quiet, while less than its window is waiting, half a second at most for one pause), so the sound catches up between sentences; other voices are unchanged, and the held time is reported as `stretchedMs`. An earlier change that filled late packets with quiet by the clock put silence into words and is removed. On the Candidate's own page: one call with answers of 53 s and 47 s had no stop and never ran dry (1.9 s of pauses held in all); a second call, where an answer of 74.5 s came 4.6% slow, had two stops, both in its first 23 s, and none in the 100 s after. With a pause also putting sound by (up to 200 ms more of one pause once the window is full, until 680 ms are waiting; `bab6732`): two more calls, four answers of 45 to 64 s that each came 1.7 to 3.8 s slow, no stop and the queue never dry; 5.6 and 7.7 s of pauses held in a call, which is about the time the sound was late.. Not listened to on a phone.
- The page and the labels on its pictures follow the language V speaks. A call that came back after a French conversation had its pages written in French while V and the caller spoke Chinese, and the labels pinned on photographs were Chinese on a French page: the director went on in the language of the page that was up (French 10 times of 10 on invented turns), and the eye that labels pictures had no language rule. The board's own model now names the language from V's words, once for each reply and beside the run; the name goes to the director (rewrites such a page 9 of 10) and to the eye. A `title` operation writes a page's title again. On the Candidate's own page a page opened in French was Chinese with its title on the second run after V's first Chinese words. The relay socket sends a line of data with each ping (a second call was cut 16 s after V's last word with pings on) and the page reports `silentMs`.
- The first characters of every reply are no longer cut off: GPT Live's voice for a reply arrives before the event that announces it and was dropped until then; it is now kept from where V begins after a pause and goes out first (`media-early`). Whether to look something up is V's own call: a lookup started on the caller's words and given to the model after its reply (tried the same day) is removed, and the delegation policy looks a follow-up up again when the results do not cover the detail asked, and looks up the caller's own or recent matters when unsure. It gives V no words to say: a stricter wording with a sample opener ("我对一下记录") had V open most follow-ups with it and say where its facts came from, and was replaced the same day. On the Candidate (synthetic speech, the same four calls) follow-ups looked up went from 5 of 10 to 9 of 10, first questions from 4 of 5 to 5 of 5, and replies naming the checking or the records stayed where they were before (5 of 21 against 5 of 20; 19 of 47 on the stricter wording). A delegation on this login carries the caller's own words, so the model decides whether and the routing model which tool; the sentence is kept in the call's private record. A call that comes back gives the new call the lost call's last results and its routing model the lost call's last words. On the Candidate the follow-up asked on a call that came back was answered in line with the search made before the cut.
- The relay socket is pinged every five seconds: a call was cut after the service had sent nothing down for 20 s of quiet (no close frame at either end; the page reported it with its next dial). The line V says when a call comes back is in the caller's language.
- Standby (`wake_policy`, `idle_timeout_s`, the lower standby rate) is a public-API WebRTC feature: a call created with either field on the ChatGPT login never starts (no media, sideband 404), so it is not used here. Idle calls are already ended by the 120 s silence hang-up.
- Off unless `VOICE_ENABLE_GPT_LIVE_11=1` and `VOICE_GPT_LIVE_AUTH_FILE` are set. The service reads the access token from that private file and never refreshes it. Robot and speaker endpoints are not offered this model.
- Released 2026-11-24 (above). Measurements and what is not verified: `docs/candidates/gpt-live-11-20261120.md`.

## 2026-11-22 — 语音创作使用当前飞书会话的 Makaron 账号

- 已核验的群聊和私聊使用各自绑定的账号生成图片和视频。首次使用时先注册并确认绑定，图片保存与视频查询沿用原提交账号。
- 积分不足时，V 在通话中说明回原群或私聊认领和充值，到账后由用户明确继续。

## 2026-11-22 — A video does not cut an iPhone call; a call connected again keeps its board

- A page's sound takes the phone's audio from the call: production 11/22 00:33:52 the microphone stopped after a video was played with sound; after #251, which started the viewer's video with sound inside the tap, 01:46:42 and 01:48:15 the call was cut and connected again. In the App, nothing on the page is heard during a call: every media element is muted, its own controls included. The App plays a video's sound instead (build 50, `capabilities.film`: `FilmSound.swift`, the `film` bridge command, `ios/H5/film-sound.mjs`), through the call's own engine beside V's voice, following the silent picture: it starts, stops, jumps and goes round with it, and is put back within 0.12 s. A silent video may start by itself (`mediaTypesRequiringUserActionForPlayback = .audio`), so a made video moves and is heard once as on the web page; the viewer has its own controls. In the simulator's log the web view's GPU process activates a `MediaPlayback` audio session for a video with sound, and none through the whole of the new flow. An older App shows a play mark and plays it silent.
- A call whose connection is lost (not hung up) goes on as another session with its board and its shelf (two minutes; a hang-up lets them go). What it was making is finished, not cancelled, goes up where the call is now, and V there says so.
- The page gave up on the shelf for the whole call after two refusals in a gap; it now goes on asking, and takes another session's shelf whole (ids and stamps may coincide).
- A picture the caller points at ("那个烤鸡的图片") must be what the command works from; a promise to make something that started nothing is caught in more words, and with Doubao (which takes no typed turn) the caller is told the truth; "给我看一下现场的图片" draws nothing.

## 2026-11-22 — A video shows in the iOS App; one close button over the viewer

- The iOS App's web view lets nothing play before a tap (`mediaTypesRequiringUserActionForPlayback = .all`: a silent video too). A made video's frame waited for the video's first frame before it showed or could be tapped, and the first frame waited for a tap: it stayed on "马上就动" (production 11/22 00:44, the first video of a call; a later one showed because the caller had tapped the page). A video that is refused now shows the picture it was made from with a play mark, can be tapped, and is started inside the tap; the viewer starts its video as it comes up. The video starts silent and takes its sound once it is moving, where the page may start sound by itself (not in the App, whose call audio is its own).
- The App lays its settings button over the top right corner of the page, above the viewer's close button: both showed, and a tap there opened the settings. The viewer tells the App it is open the way a document being read does, and the App takes its button away.

## 2026-11-22 — V is not cut off by its own voice on a loud phone speaker; an uplink stall no longer ends the call

- Echo: on iOS speakerphone at high volume in a quiet room (11/21), a little of V's playback got past the phone's echo canceller. The reply had been generated 1–2 s earlier (it arrives about six times faster than it plays), so the duplex model took 2–4 recognised characters of what V was saying for a new utterance, answered it, and its answer replaced and cleared the reply still playing (five of the call's cuts). The iOS audio path is unchanged since build 32 and V's playback is the canceller's reference; this is residual echo, not a missing reference. Now, on the phone, while the client still reports V's reply playing, a final utterance of at most four characters (or words), most of which are in that reply, is V's own voice: the reply goes on, the client's local hold is released (`input.speech.ignored`), the model's answer to it is never played or captioned, and the words are kept in the call log as `playbackEcho`. Explicit requests to stop (停, 等一下, 不对, …) always interrupt. Replayed over a month of phone calls: 9 of 510 caller turns would have been treated as echo, all short scraps 2–5 s into a reply. `VOICE_PLAYBACK_ECHO_GUARD=0` turns it off.
- Board lessons: on a native duplex call the lesson (speech the service speaks for us) was cancelled at the first sound the model heard, so a loud speaker's echo stopped lessons after 8 s and 11 s of 40 s and 30 s (11/21). It is now cancelled only when the utterance is recognised and is not V's own voice; the lesson's caption is what the echo guard compares with. The model itself still holds a lesson while it thinks someone is talking, so echo that reaches it at a lesson's start can still delay it: only less echo from the phone fixes that.
- iOS App on a stalled uplink: the App ended the call once 96 KB (two seconds) of microphone audio waited to be sent; the web page sheds new frames instead and ends the call only after 30 s without draining. On 11/21 the App's connection (through the phone's proxy) stopped answering pings for up to 21 s and the App hung up (`audio.upload-overflow`, `call.failed`), while capture and the main thread were on time (frames every 23 ms, at most 36 ms late). The App now follows the web page's rule, and takes the numbers from the call's native runtime policy (`upload`, from `lab/gpt-live-h5/upload-backpressure.mjs`, shared with the web page), so they can be changed on the service for every client. Older Apps ignore the field. Takes effect with the next App build.
- Uplink stalls: the gaps (`input-paused`, up to 14 s) were the phone's connection stalling on the route to V, not pictures, the page or the service (24 s of CPU in two hours; the phone's own 1.3 s capture and 2 s send limits never tripped, and the audio arrived afterwards in one burst). After a 13 s stall the burst passed the 10 s input limit and the call closed as provider-error; the input is now kept to its newest 4 s and older audio is dropped. While a burst is still being fed the input is no longer paused and resumed four times a second, which cut an utterance into pieces that were never answered. New `input-burst` (how long the uplink was silent, how much audio then arrived within a second, how much was dropped) tells a network stall from a phone that stopped sending.

## 2026-11-21 — What V makes goes up on the board; one rule for what V does itself; places ringed on photographs

- Both are on wherever the call board is on (`VOICE_BOARD_ASSETS=0` / `VOICE_BOARD_CANVAS=0` turn one off): no change to production's private configuration.
- The shelf of made things: a picture or video V makes in a call is on the board from the moment it is asked for (a sketch, then the picture, then the video in the picture's own frame); the voice model is told what is on the caller's screen and names things by id or by name; found photographs can be the reference of what is made (lent under private half-hour addresses, small ones enlarged); several references; one viewer for found and made pictures, with save; V says a thing is ready the moment it is on the screen.
- A video's script is rewritten by a director's pass on the board's model, shown the reference pictures (`VOICE_MEDIA_SCRIPT`): shots that add up, an ending the caller named, one take for a quiet picture; 32 cases run by rule and filmed.
- V's own image is a standing picture of the shelf (`--image v`): V's canonical avatar.
- One rule for what the voice model does itself and what goes to the backend, in place of a rule per kind of task: is everything at hand, can it be done in one go, does it touch only this call (`VOICE_HANDOFF_RULE`). Backed by code in four places: a request that names something not at hand is not drawn from words (`material-check.mjs`), a reference that is not on the screen, a lookup refused for lack of access, and a video over fifteen seconds all point to the backend. 62 routing cases on the real voice model with stand-in tools: 104/124 before, 125/130 after (`docs/research/voice-routing/handbook.md`).
- The canvas (from `claude/board-canvas-live`): what can be seen goes up as a large photograph and the places V talks about are ringed on it as V reaches them.
- Nothing is drawn for a request that only asks for pictures to be found; found photographs of the same name go by their row.

## 2026-11-21 — No more blank call page from a gallery

- A gallery measured its names' height from the page as drawn and set its rows from it: a narrow picture's name went to two lines with smaller pictures and back to one with larger ones, every render, until React stopped ("Maximum update depth exceeded") and the whole call page went blank (production 11/21 15:28, after #242 made pictures arrive together; Tianyi had seen it before). The names' height now only grows for one set of pictures, and a gallery takes at most a few size changes a frame.
- The board is guarded: a piece that fails to draw takes only itself away (then the page, then the board), and is tried again on the next change; the call page, conversation and controls stay (#243).

## 2026-11-21 — Pictures of a page arrive sooner and in order

- The image search (free plan: one request a second, 2000 a month) is queued by arrival: the next request waits for the answer to the one before; a single refusal no longer doubles the gap for a minute, and the refused search takes the next turn so pictures come in the order V speaks of them.
- A small picture (the search's own thumbnail) is taken over a large original that arrived a moment before it (1-2.5 MB originals took seconds more to reach a phone); each file has 3.5 s before the next results are tried.
- Candidate probe, six searches of one page: last picture 16.6 s → 7.7 s, files 15-170 KB (#242).

## 2026-11-21 — The call record keeps why a call ended

- The call record (transcript log) kept only the call's identity on call.closed and dropped provider-status stages it did not know: the reason added in #239 and the voice service's own "upstream-closed" never reached production records. They are now kept: `why` (one of the service's own words) and up to six short fields of what the service said (#240).

## 2026-11-21 — A call records why it ended; picture search tries past dead links

- call.closed records which way the call ended (client-closed:<code>, provider-upstream-closed, provider-error, host-ending, …); a SeeDuplex session.closed we did not ask for is reported as call.provider-status "upstream-closed" with what the service said. (Call 9caf5e1b ended 0.14 s after the caller's turn with no record of why.)
- When the three best image-search results cannot be fetched (a site that refuses other sites), the next ones are tried, up to nine (轰鸣月, 波荡水) (#239).

## 2026-11-21 — Picture searches the image search answered are no longer thrown away

- Results qualify on their own score (their place in the list only orders them); words the search asks for (海报, 同人, mega) are not held against a title; guide, data and download pages are; a Chinese title must name the thing (half its characters: 超夢 for 超梦), and an English title sharing no word with a several-word search for a Chinese name does not count for it.
- A search that finds nothing worth fetching is tried without its kind-of-picture words (截图, 官方宣传图, fan art…), then without its last word (GTA6 searches like "GTA6 预告片 露西娅 杰森 同框 截图" found nothing at all).
- An encyclopedia redirect to an article about something else is not the thing's picture (凯路迪欧 → 第五世代寶可夢列表 gave the Pokemon logo).
- Rerun of the 77 searches made in production on 11/20: 77 found (was 65), none of the 65 lost (#237).

## 2026-11-20 — A gallery drawn again keeps the pictures that were found

- Asked for "more pictures", the director redraws the gallery under the same item ids; the gallery remembered failed pictures by id and hid new pictures that had been found (production call dfbb0ead: V described six, the page showed two). Failed pictures are now remembered by search, and tried again when the gallery is drawn with other searches.
- The service answers 503 for a picture it could not look for just now (the image search refused or timed out) and 404 for one there is none of; the page tries a 503 once more after 2.5 s and does not keep it.
- A request the image search refused (429) is asked again through the one-a-second queue, twice at most, with twice the gap for a minute: the retry used to go out beside the next queued request and be refused again (#234).

## 2026-11-20 — Gallery pictures whole and large; pages drawn smaller fit; pictures open large

- Gallery pages (`look: "gallery"`) show each picture whole, at its own shape, in rows of one height that fill the page's width (`galleryLayout`: the breaks that make the pictures largest within the height the page has, none made tiny for another). On a wide page the gallery takes the whole width and the notes go under it side by side; once a picture shows, the page's lead print steps aside. Wide page, 4 pictures: ~245 px tall, whole (were ~160 px, cropped to 4:3, in the left half).
- A page drawn smaller to fit (`useFit`) no longer grows taller than the panel: its min-height was `100% / zoom`, which in Chromium and WebKit made a page at 0.62 1.6 panels tall, its content low and its bottom cut off. A long page on a wide panel now fits at ~0.83.
- Every picture on the page opens over the whole window when tapped or clicked, with its name under it; a tap, the close button or Escape puts it back (#232).

## 2026-11-18 — "Show me some pictures" is a gallery of real photos

- Picture requests go to the lesson tool (real photos), not to the backend (which generated one in call 7f8f18da); V does not say it is finding something without calling a tool. The lesson writer shows the pictures instead of explaining where to find them and, since it cannot see them, says only what each is of. The illustrator draws a list with `look: "gallery"`: 4-6 pictures, each its own specific search, large, two to a row, appearing as the voice reaches them; a picture not found is removed with its name (#229).
- `scripts/candidate/photo-compare.mjs` compares the board's picture sources on the same queries (Brave image search vs Wikipedia plus web_search share pictures).

## 2026-11-15 — Lessons start sooner; the phone's line shows nothing ahead of the voice

- The lesson's holding line is "好，我讲讲。": the script waits for it to be said, and Doubao's longer lines took 2-3 s. A lesson starting no longer cancels the title and print being drawn for the question. The cue writer writes a line at a time ({say, show}) and its first two lines start the page while the rest is written (`VOICE_BOARD_EARLY=0` turns it off). Candidate: V starts 4.3-5.1 s after the question (was 5.1-6.7 s), the page is ready before V speaks in 4 of 5 lessons. Timing per lesson: `scripts/candidate/first-content.py` (#225).
- The line under a phone's cue page shows the caller's question until V's voice reaches the reply, stays on the last sentence heard when the voice stops, and shows a long sentence in pieces cut at semicolons and commas (#226).

## 2026-11-15 — The board follows cues the illustrator writes

- V's words reach the streaming illustrator cut into numbered clauses at punctuation, and every piece, arrow and pen mark it draws says which clause it hangs on (`cue`; -1: shown at once, while V is still saying it will explain). The service turns a cue into that clause's own words, so the page shows each piece when the voice gets there; nothing is moved by name matching any more (`board-cue.mjs`). `VOICE_BOARD_FOLLOW=word` keeps the old way. Offline comparison and call measurements: `docs/research/board-follow-by-model/`.
- On a cue page what V has not reached is hidden rather than drawn pale, and V's text is not put on an empty page.
- The lesson writer tells every listed thing as fully as the others, and things that can be seen get their own pictures (a list with images) rather than drawings.
- Phone: under a cue page one line of what V is saying at this moment (from the voice cursor; the caller's question until V answers); a tap opens the whole conversation, and the board's report button opens it there.

## 2026-11-14 — iPhone: the board follows the voice as on the web

- The iOS App reports how far its own audio has got (`audioProgress`: received and still-queued PCM bytes, build 46, `capabilities.audioProgress`), and the page follows the voice with the web page's cursor. An App without it (build 45) follows the voice by time from when V began the reply, instead of showing every piece at once.

## 2026-11-13 — The call board: V draws as it explains

- With `VOICE_BOARD=1` a call has a board beside the conversation: a canvas of pages drawn by one streaming illustrator (DeepSeek, `DEEPSEEK_API_KEY` directly or through OpenRouter), each piece shown when V's voice reaches it. Blocks: photo, list, steps, compare, stats, bars, table, flow, tiles, formula, timeline, versus, overlap, stack, scale and `draw` (a sketch of plain shapes). Pages stay for the whole call; a follow-up opens a page from the one it came from, or returns to it.
- With `VOICE_BOARD_LESSON=1` the voice model has `explain_on_board`: a script is written for the request (after a search or memory lookup when the request needs one), V says it once, and the page is drawn from it. V finishes the line it is on before the lesson starts.
- A finished background task is told the same way: one script written from its result, drawn as it is said, with the full report one tap away on the board. `VOICE_BOARD_RESULT_LESSON=0` keeps the old read-out.
- `VOICE_BOARD_AUDIENCE=all` opens the board to Feishu, public and guest callers (default: the owner's entry). A lesson looks things up only with a tool that caller was given, and calls that are not the owner's keep no words or pictures in the board record.
- Photographs: `VOICE_BOARD_BRAVE_KEY` for image search, a disk library under `VOICE_BOARD_PHOTO_DIR`.
- Old functions are unchanged with the board off, and with it on the model's own choice of tool stands (`VOICE_BOARD_REROUTE=1` restores rerouting other tools into a lesson). `scripts/candidate/board-bench/` measures reply, picture and lesson times, the kinds of picture drawn, and whether the old functions still go where they went.
- iOS: the App relays page features through one bridge command, `service` → `/api/page/<name>` (build 45, `capabilities.pageRequests`). The board is the first; later page features ship with the service and the page, without an App update. Older Apps keep working without the board.
- Seeduplex input pacing: a frame whose timer fired late used to move the schedule back for good; on a busy process the model heard the caller up to ten seconds late and the call ended with "pending input audio overflow". Lateness is now made up, and a backlog is worked off faster.

## 2026-11-13 — 中号小组件显示套餐已用进度

- iPhone build 44 的 4×2 左侧显示最低剩余额度，右侧用和 2×2 相同的已用数字和进度条显示其他套餐，每项下方保留重置时间。

## 2026-11-12 — iPhone 主屏订阅用量

- V Voice 1.0.0 build 43 可在主屏查看个人套餐用量和重置时间。中号突出余量最低的套餐，大号显示各套餐的有效窗口，中号和大号也显示 DeepSeek 余额。

## 2026-11-12 — Call images use Nano Banana 2.1; no empty minutes card

- Images made in the call now use Makaron `gemini-2.1` (Nano Banana 2.1) instead of `gpt-image-2.6-flare`. The voice instructions name the new model and the executor guard only accepts it.
- A call that ends with no saved turns and no pending tasks no longer sends a Feishu minutes card. The status card is still edited to ended; the report is saved with `summaryState: 'empty'` and audit `call.summary-skipped`.

## 2026-11-12 — Dial overlaps admission, reads and the Doubao connect

- A dial starts the tool catalog read, the history read and the Doubao socket while Gateway admission is still in flight, using the conversation this identity was last admitted to as a non-authorizing hint. The reads are adopted only if admission returns the same session and agent; otherwise they are discarded. Admission, per-request membership checks and the one-second handoff window are unchanged.
- The greeting is requested when the page owns the dial connection and spoken at ready. With microphone permission already granted, capture starts alongside the dial; GPT Live session creation gets the same overlap.
- Stage audit adds `admitted` and `prefetch-failed`. With overlap, `elapsedMs` counts from the dial, so it includes admission.
- Measured on V below the HTTP entry, 6 alternating real Doubao dials per tree against `9eb75eb`: ready median 2.36 s → 1.06 s, first greeting audio 2.84 s → 1.49 s. Not measured: real phones, the web page, GPT Live, speakers. The remaining floor and the tail are one platform membership check. See `docs/experiments/dial-overlap-20261112.md`.

## 2026-11-12 — Call images use GPT Image 2.6

- Images made in the call now use Makaron `gpt-image-2.6-flare` instead of `wan2.7-image`. The voice instructions name the new model, and the executor's model guard only accepts it, so Wan 2.7 requests are refused.
- Video (fal-h3-max), the exec/process flow, timeouts and presentation are unchanged.

## 2026-11-05 — StackChan back on the Shanghai node; natural reactions

- StackChan moves from the private V candidate (trycloudflare, Singapore) back to the Shanghai devices node. Over the international tunnel the xiaozhi handshake took about 9.6 s against the firmware's 10 s server-hello timeout, and some wakes dropped about 1 s after `ready`.
- Merges vegekyd-sys/v-voice#135: the camera stays a foreground `look` tool, and photos must match the current call and capture. Nod and shake come from the shared reaction selector (`headGesture`) instead of backend robot tasks. H5 output is unchanged.
- Firmware `1.5.3-v20261105` (v-stackchan PRs #1 and #2) is flashed separately. Device config and volume are unchanged.

## 2026-11-02 — Personal Feishu reads, dial limit, save to Photos

- The personal main entry reads Feishu through the owner's verified identity. The shared private profile had been rejected by the identity guard, so its calendar and `lark_read` calls failed.
- Identified entries allow 30 dials per 10 minutes per IP. Anonymous entries stay at 6.
- iOS build 41 saves generated media to Photos with add-only access. Older shells keep sharing the link.

## 2026-11-02 — Images and videos made in the call

- On the personal main entry, simple images (Wan 2.7) and short videos (fal-h3-max) are generated by the call agent through a bounded Makaron CLI executor. Other entries keep the background flow. Gateway admission is unchanged.
- Long jobs use exec, running/sessionId and process. The model writes its completion and failure lines when submitting; if nobody is following up, the line is spoken once when the call is idle.
- A still-running poll no longer counts as a found result, which removes the early "要我现在说说吗" for executions.
- On the phone, generated media opens in the reader and stays in the conversation as media. A result waits for a playing video to end. TV keeps cards.
- Videos load metadata only. A congested uplink sheds microphone frames for all phone calls and ends the call only after a 30 s stall.
- The iOS shell shows generated media in the conversation too, and media with a short caption can be opened again from the conversation.
- PR #191. Accepted by Tianyi on candidate calls. Not covered: dynamic Feishu entries, fixed group and DM entries, guests, speakers.

## 2026-11-01 — Calls continue from earlier conversation

- Doubao and Grok now read up to 60 history rows at connect and keep the dialogue: 16 messages, 800 characters each, 8000 total, 14 days, at most 2 call summaries. Tool results, status cards and host prompts no longer use up the window. GPT Live is unchanged.
- Speakers stay distinct, open IDs and Feishu markers are removed, and day lines date old messages so "today" is read as the day it was sent.
- The record states its boundary once: other people's requests are not authorization and vague replies are not consent. Outside the record V says it will look and does not guess.
- When Seeduplex keeps refusing a session before V has spoken, the call reconnects once without the record. That call then has no record until the refused message ages out.
- PR #190. Candidate, real models with synthetic speech and recorded-only tools: older details 0/15→15/15 before the prompt tuning; final prompt invented nothing outside the record 0/6, delegated other people's requests 0/12 on Doubao. Doubao still hands 4/6 older-detail questions to the background. One real call by Tianyi on an earlier build. Group entries end to end and backend task handling were not tested.

## 2026-10-30 — Formal television integration

- Consolidate accepted Android TV shell 0.3.11 under `android/tv`; preserve the installed binary and its rollback. Pair with family-tv 0.4.19.
- Integrate TV array capture, clock-correct buffered playback, companion reaction, immediate entry and focus handoff with current Voice mainline startup, narration and authorization fixes.
- Shared Voice deployment and endpoint migration receipts are recorded separately after verification; native focus/cue fixes were user-confirmed. Physical far-field/echo and STR are not newly accepted by this release.

## 2026-10-30 — One V while a task runs

- First person throughout: instructions, task acknowledgement, progress and failure lines no longer name a backend. Real-call evidence: `aac5631f`, `a6216417`.
- Results are heard from their conclusion: the backend writes spoken lines as V, and the host strips process openings and second-party words. The whole result stays on screen and in model context. Seeduplex cannot phrase a result itself: on the live endpoint `response.create` is rejected and a late tool result produces no reply.
- No spoken durations: a real step or finding, or after 45 s of silence at most two plain lines. Timing stays on screen.
- A model reply claiming the job is done while it is running is cut from its text and corrected (`ca2433b7`: "整理好了" 16 s before the task ended). Synthetic call: V declined when pushed; the cut itself has not fired in a real call and is covered by unit tests only.
- PR #186, deployed to both Voice nodes as `899ed2f`; Gateway unchanged. Production synthetic regression: a 39 s real task with no second-party words or durations and its result spoken; 3/3 native lookups answered. Tianyi approved after a real Candidate call. Devices checked by version only; see `docs/releases/one-voice-20261030/release.json`.

## 2026-10-28 — Retired-call cleanup acknowledgement released

- Acknowledge a recently completed call only within its original authenticated visitor context. Existing iOS binaries can clear the pending call after relay-first shutdown, avoiding another HTTP cleanup request before redial; failed cleanup and unrelated IDs remain protected.
- Physical Candidate ABBA: six warm redials per side, cleanup median 271.5→0ms and native transport connected median 1807.5→1485ms; restored Release40. Public transport short test, not Action Button/lock-screen or long-interruption reacceptance. Merged #180 and deployed 4f06888 to both nodes. Production probe removes all three redundant cleanup requests, but total connected median is 1264→1629ms; no end-to-end speed claim. One transient disconnect followed by two successful calls is retained in the release record.
- Same compiled iOS test product, fixed 500ms close delay: three warm-redial samples change from 765/675/672ms to 231/226/200ms, with one redundant request becoming zero. Local protocol evidence only; [acceptance and limits](docs/acceptance/redial-cleanup-20261028.md).

## 2026-10-28 — iOS post-call model catalog released

- Refresh the service catalog through the existing H5 bridge after a cold fast-dial call ends and its page is visible. This replaces the stale native fallback label and options without adding a status request before dialing.
- PR #178 merged and `0d97329` deployed to both Voice nodes; Gateway unchanged. Production HTTPS resources match the artifact and the homepage changelog is verified.
- Eighteen simulator H5/delivery tests pass, including foreground/background hangup, same-binary updates, rollback and redial waiting for cleanup. Corrected an outdated legacy-hangup test, also failing with pre-fix resources, to the already-shipped build40 behavior. Physical iPhone is disconnected, so installed-page receipt remains pending; no native binary update. [Release registration](docs/releases/ios-post-call-catalog-20261028/release.json).

## 2026-10-28 — Call response release / iOS 1.0.0 (40)

- Deployed `a1146b3` to both Voice nodes without restarting Gateway. USB-installed build 40 and internal TestFlight are available. Three physical audio regressions passed; Tianyi confirmed hangup and 20-second insertion normal. Same-session speed comparison did not establish stable end-to-end improvement.
- Release the merged #174 browser one-connection dial and #170/#161/#173 native initial feedback, immediate local hangup, and persistent interruption suppression through integration PR #175.
- Update the visible homepage notes and generated H5 resources. Native changes require build 40; server deployment alone does not deliver them.
- Release validation and physical speed comparison are tracked in `docs/releases/voice-functional-20261028/release.json`. Keep build 32 as the accepted interruption baseline and build 39 as the current before/after phone comparison; no unmeasured speed claim.

## 2026-10-28 — Browser one-connection dialing (candidate, unreleased)

- Use an explicitly advertised web v2 dial socket for SeedDuplex/Grok, keeping live admission, cookie/origin checks and the original input policy. Preserve native v1 and GPT WebRTC behavior. Cancellation closes the allocation; failures never trigger an ambiguous automatic second dial.
- Retain ready/audio frames across reservation handoff. Record bounded timing for upstream ready, first relay PCM and the first nonzero audio-thread render observation; pickup cues do not count.
- Original production baselines and comparison conditions: [experiment record](docs/experiments/entry-latency-20261028.md). No platform dependency, Gateway restart or native binary change. Real end-to-end benefit is pending validation.

## 2026-10-27 — iOS GPT Live One transport contract (candidate, unreleased)

- Preserve the validated `webrtc` transport in the shared GPT session response so the native call owner can select its existing WebRTC backend. Provider secrets and SDP endpoint credentials remain server-side.
- Add a native integration regression through the actual shared HTTP service and two local WebRTC peers, with synthetic PCM, mute/unmute, captions and owner cleanup. Retain the existing native playback and interruption implementations.
- Validation, compatibility and proposed rollout: [candidate acceptance](docs/acceptance/ios-gpt-transport-20261027.md). No merge, deployment, TestFlight upload or paid model call performed.

## 2026-10-27 — Platform-free connection preparation overlap (candidate, unreleased)

- Keep Gateway and platform modules unchanged. Coalesce only outstanding same-subject/conversation admission reads in Voice, with a bounded join window and immediate deletion on success/failure; each request receives its own binding.
- An admitted actor-scoped call starts read-only environment preparation during reservation, overlapping relay handoff. Only that call may consume the one-use snapshot within one second; delayed/failed handoffs read again. Live socket ownership/membership and actual tool authorization still use the existing Gateway checks.
- No provider connection or microphone starts during this preparation. Closing before attachment cannot open a provider later. Voice 1017, speaker 95 and fleet 11 regressions pass; real phone/provider acceptance remains separate.
- See [platform-free acceptance](docs/acceptance/no-platform-latency-20261027/acceptance.md). Platform #499 remains a deferred alternative, not a dependency or a required release.

## 2026-10-27 — Call connection preparation reduction (candidate, unreleased)

- Benchmark against production `b4ed555`: current-release passive connection timings and three live read-only admission/environment probes. These exclude client startup and do not establish end-to-end phone latency.
- Prepare the actor's local read accessor without running CLI identity probes before connection. Validate the installed guard, app and user before every actual read, alongside the existing live Gateway tool-policy check; never use the service owner's account as fallback.
- Connect the speech model and auxiliary interruption lane concurrently, retaining the requirement that both succeed before ready and closing both on failure. Controlled replay with fixed 650/800/600/200ms dependencies: 1605→1405ms median. No claim of physical audio acceptance.
- Add monotonic connection-stage diagnostics. Platform chat/member read parallelism has separate owning-repository changes and live read-only API A/B evidence. See [connection acceptance](docs/acceptance/connect-latency-20261027/acceptance.md).

## 2026-10-27 — Further startup latency reduction (candidate, unreleased)

- Deliver the independent identity bootstrap in the HTML, avoiding a network module round trip before Feishu SDK initialization. The call bundle shares the same startup promise and cannot exchange identity twice.
- Web and native one-connection dialing consume their own just-resolved Feishu admission once; the next request still re-admits, and a request delayed after resolution rechecks before reservation. No cross-request identity cache or actor policy change.
- Controlled 500ms-request browser comparison: 3347→2826ms to dial-ready. Native device-grant protocol fixture: two membership RPCs become one, 1104→553ms to reservation with a 550ms simulated Gateway. These are not physical-phone or provider/audio results. See [candidate acceptance](docs/acceptance/startup-latency-20261027/acceptance.md).

## 2026-10-27 — iOS initial call feedback (candidate, unreleased)

- Create new call feedback without waiting for retired Live Activities; wait and retry only for ActivityKit activity-limit errors. Move shortcut metadata refresh to the rendered, idle foreground scene and move bounded lifecycle JSON I/O off the main actor.
- Add monotonic stages for App/Coordinator initialization, Intent entry, activity request and shortcut refresh. Account binding, Gateway authorization and audio executors retain their existing behavior.
- Native candidate requires a new App binary. Simulator/fixture results and physical-device limitations: [acceptance](docs/acceptance/ios-intent-feedback-20261027/acceptance.md). No device installation, TestFlight or production deployment.

## 2026-10-27 — Voice entry and CLI deployed

- PRs #158, #160, #163, #164 and #165 merged through #167 and deployed at `b4ed555` to both Voice nodes. Main CI passed; matching artifacts, readiness, admission release and unchanged Gateway identity verified.
- V CLI 0.1.0 and the model-visible voice-cli skill installed. Production HTTPS guest authorization/revocation and access boundaries passed; test grant revoked and entry disabled.
- Production logged-in homepage, two-model menu, App binding sheet, visible changelog and immutable code/no-store identity caching verified. No real voice calls, native binary/firmware update or physical App installation acceptance.
- [Production receipt](docs/releases/voice-release-20261027/release.md).


## 2026-10-27 — Voice entry and CLI release preparation

- Integrate approved PRs #158, #160, #163, #164 and #165. Production phone catalog hides Grok, entry bootstrap and code caching improve repeat loading, hangup restores local UI immediately, and the App handoff includes TestFlight fallback.
- Install the private Voice CLI and skill for V. Only the web node enables the managed registry/socket; guest grants and Feishu invitations retain existing authorization boundaries.
- Resolve shared server parameters and regenerate combined browser/iOS resources. No Gateway restart, native binary or firmware update. Candidate measurements are not production performance guarantees.
- Release and post-deployment evidence: [voice-release-20261027](docs/releases/voice-release-20261027/release.md).

## 2026-10-27 — Phone entry latency (candidate, unreleased)

- Prebuild the browser call engine and prioritize its independent Feishu identity bootstrap. Cache only content-versioned application code; HTML, identity exchanges, API status and membership checks retain their existing authorization and no-store behavior.
- Controlled browser comparison: Feishu first/return paths improve by about 25–27%, and an authenticated external-browser revisit by about 42%. These are local simulated-service measurements, not production phone acceptance.
- Candidate homepage notes and validation: [entry latency](docs/acceptance/entry-latency-20261027/acceptance.md). No production, Gateway, native App, firmware or model-list change.

## 2026-10-27 — V Voice CLI candidate (not deployed)

- Add a zero-dependency, discoverable JSON CLI and private Unix control service for managed guest conversations and Feishu login invitations. Support exact binding metadata, bounded expiry, revocation, readback, idempotent retries and private link files.
- Reuse existing Voice access cookies, Public tools and Feishu actor admission. Temporary guest capabilities cannot become independent long-lived device grants; no personal identity is delegated by an invitation.
- Candidate validation and production integration requirements are tracked in [CLI guide](docs/voice-cli.md). No main merge, production activation, real calls or external delivery is implied.

## Candidate — voice-grok-visibility.20261027.1

- Web/H5 与 iOS 服务端模型目录默认隐藏 Grok，测试服务通过 `VOICE_ENABLE_GROK=1` 明确启用。
- 网页采用服务端目录；旧 Grok 偏好在空闲刷新时回退，旧缓存拨号得到重新选择提示，保留当前通话。
- 保留 Grok provider、机器人/音响已有私有白名单和测试能力；无原生 App/固件升级。未合入、未部署。


## 2026-10-27 — Calendar consent policy deployed to Voice services

- PR #155 deployed at `7ce20a2` to both Voice nodes; both ready with identical artifact hashes and admission released. Gateway and private configuration retained.
- SeedDuplex/Grok use the new explicit-request consent and Feishu calendar service rules. GPT Live source is merged, but its Gateway-loaded plugin remains on the previous artifact; not counted as activated.
- Main CI, runtime policy checks, public readiness, browser dial-ready state and visible homepage update passed. Real voice/model/calendar-write acceptance remains untested. See [production receipt](docs/releases/calendar-consent-20261027/release.md).

## 2026-10-27 — Calendar consent and service selection release preparation

- User approved PR #155 for merge and production deployment. Explicit action requests reuse existing consent across backend delegation; retain exact service and request constraints.
- Publish the matching homepage update. Bound Feishu personal calendar tasks retain Feishu service and existing account/tool authorization boundaries.
- Local checks: 968 Voice tests, 95 speaker tests, 11 release tests; no actual calendar write or paid voice call. Production cutover and browser verification are recorded separately after deployment.

## 2026-10-26 — External Feishu login persistence deployed

- Published PR #152 at `0aae20e` to both Voice nodes with matching artifact hashes; both ready and admission released. Gateway and private configuration retained.
- Production account-switch UI and homepage update notes verified. Old unmarked grants need one confirmation; Tianyi confirmed the reported external-login bug fixed on 2026-10-26; individual steps and other terminal/audio acceptance were not enumerated.
- Main CI, 963 Voice tests, 95 speaker tests, 11 release tests and isolated read-only real Gateway admission passed. See [release receipt](docs/releases/login-persistence-20261026/release.md).

## 2026-10-26 — External Feishu login persistence release preparation

- User approved PR #152 for production acceptance. Publish homepage notes for persistent external login, visible account switching and explicit return from Public.
- Deploy the same verified artifact to both Voice nodes under idle/drain protection. No Gateway, native App or firmware update.
- Shared VLab is occupied by an unrelated platform candidate. This Voice-only change keeps the existing authorization protocol; isolated candidate verification against the production Gateway is read-only, with provider/card operations simulated and no calls or messages.
- Production cutover and exact artifact receipts are recorded separately after verification.

## 2026-10-26 — External Feishu login persistence (candidate, unreleased)

- Preserve explicit card-confirmed browser identity across Feishu SDK refusal and page reopening; recheck Gateway admission without extending the existing 30-day expiry.
- Show account settings and identity connection on the dial-ready page. Public remains isolated and offers an explicit route back to the remembered conversation.
- Retain ordinary OAuth rejection, account switching, expiry and membership-revocation boundaries. Old unmarked grants need one new confirmation because their issuer cannot be distinguished safely.
- All 963 tests and local browser login/reopen/Public/switching paths passed with simulated identities. Shared Gateway verification is pending: its integration lease was occupied. No production or TestFlight deployment. See [candidate acceptance](docs/releases/login-persistence-candidate-20261026/acceptance.md).
## 2026-10-29 — TV startup and PCM output clock (isolated candidate)

## 2026-10-30 — TV portrait expands at click (isolated candidate)

- Launcher 0.4.17 immediately animates the existing local portrait to the shared overlay's large bounds while the page prepares. First committed shared frame keeps those bounds, without repeating the small-to-large animation.
- Shared compact entry expands before requesting the call. The large portrait omits status/help text and retains the two connected-call controls; failed calls retain the retry button and accessible action labels.
- Existing audio, call owner, Home and hangup behavior remain; native voice shell stays 0.3.7. Local slow-page fixture verifies expansion before the page and model are ready.

- Bundle the TV entry modules and preload/cache versioned AEC assets. Personalized HTML and dynamic code keep their existing cache policy; the startup owner and entry identity remain singular.
- TV native-array calls render PCM with short-horizon AudioBufferSource scheduling. Twelve real-TV cold-context probes stayed at 0.961–1.009 audio/wall ratio; the previous AudioWorklet path intermittently fell to 0.60–0.63. Pause reclaims unplayed samples; clear invalidates the epoch. Other terminal output paths remain on their existing renderer.
- Track audio/wall clock ratio and missed scheduling deadlines, including when complete PCM remains queued. Earlier no-underflow silence tests did not prove continuous reply quality.
- Native shell and launcher require no binary update. Real model speech and startup measurements are recorded in the installation receipt separately from human acoustic acceptance.

## 2026-10-29 — TV persistent companion (isolated candidate)

- TV overlay mode keeps one fixed companion canvas and scales the existing avatar with a compositor transform through connect, fold and hangup. Native first paint waits for the shared host instead of briefly displaying a full-page fallback.
- Shared owner/generation and call state remain intact while native foreground service hosts the WebView across Home and other applications. Boundary navigation releases focus; Home entry reopens the existing call. A compact persistent reaction provides visible call presence.
- The Android shell owns overlay permission, microphone foreground service and screen-off cleanup. Conversation, audio DSP, avatar reactions and controls remain in shared H5. Compact mode omits waveform subscriptions and native diagnostics are throttled.
- Installed TV candidate uses shell 0.3.7 and launcher 0.4.16. The shell keeps a software-rendered WebView for this TV graphics compatibility; shared waveform paint uses integer pixels. Final six-minute microphone/app-switching and visible-return checks passed; human speech, echo, physical remote and STR acceptance remain separate.

## 2026-10-29 — TV worker audio transport (isolated candidate)

- TV shell 0.2.10 transfers a per-capture message port directly to the shared audio Worker. Native array frames no longer depend on synchronous JavaScript-interface polling or main-thread base64 decoding.
- Keep the existing 25-frame native queue and eight-frame processing/output window. Acknowledgements follow PCM consumption; stale owners and unordered acknowledgements cannot grant credit. Every frame retains its sequence and the existing AEC/gain processing.
- Android instrumented tests exercise the real native message channel, shared Worker and capture controller with synthetic input and repeated main-thread stalls. Hardware installation and sustained-call evidence are recorded separately.

## 2026-10-28 — TV portrait readiness (isolated candidate)

- TV shell 0.2.9 independently acknowledges shared-page presentation after legacy fallback; late initialization can no longer leave the enlarged portrait and controls paused at their first animation frame.
- The local fixture delays host readiness to reproduce the failure; delayed initialization, full/medium/compact navigation and Home cleanup are verified on the named emulator.
- Audio behavior remains at 85d51d1. Tianyi reports live human speech recognition works well; computer-speaker results must not be treated as human-speech acceptance or failure.

## 2026-10-28 — TV call recovery (local candidate)

- Prewarm array AEC before capture; use a versioned prepare/begin/pull hardware bridge with bounded batches and visible failure codes. No PCM is saved.
- Preserve errors before asynchronous teardown, allow immediate retry, and release idle directional/Back navigation to Home. Replace the dialing handset with a cancel label; center connected controls across the portrait base.
- Local simulator and synthetic input only; device installation and acoustic acceptance remain pending.

## 2026-10-27 — TV idle portrait cleanup

- Remove the call-settings shortcut below the idle Reaction portrait and omit its empty glass action group. Active speaker/hangup controls and existing document access remain available.
- Shared H5 update for the authorized installed TV candidate; native APKs unchanged.

## 2026-10-27 — TV first-paint correction (local candidate)

- Render TV layout and transparency in initial HTML before module loading. Hold the native WebView until its committed visual frame and pause entrance motion until presentation is ready.
- Preserve legacy shell/full-page behavior; presentation requires the current owner/generation and never starts a call.
- Local simulator only; no physical TV or online service update.

## 2026-10-27 — TV portrait refinement (local candidate)

- Center the existing Reaction portrait, preserve headroom, remove connector/badge clutter and use the same natural crop in native Home and shared H5.
- Add focus lift/breathing with lifecycle and reduced-motion handling; grow from the Home position on dial and place controls in a separate glass group.
- Provide a true speaker-output toggle in the TV dock. Muted output is consumed without backlog; rendered AEC reference and audible meters reflect silence while microphone upload stays active.
- Local-only verification; physical-TV installation and acoustic acceptance remain pending.

## 2026-10-26 — TV Reaction dock and array capture (local candidate)

- Select Doubao for TV entries; native home actions wait for readiness and dial once without a second confirmation panel.
- Attach the existing Reaction portrait below Settings, enlarge it 3x in a call, show measured orbital audio and keep the same owner through compact/full modes.
- Add an explicit, foreground-only built-in array capability and local WebRTC AEC3 render-reference processing; unsupported array input fails closed. Keep conversation/models/tools in shared H5/Voice.
- Local emulator and synthetic audio validation only. Real TV acoustic acceptance, installation and service rollout remain pending; no Gateway or formal production change.

## 2026-10-26 — Legacy Feishu entry release preparation

- Prepare the authorized release of historical group/DM bookmark redirects and the matching platform menu/tab repair.
- Publish user-visible homepage notes; preserve current-account admission, fixed custom entries, device grants and existing report access.
- Production cutover and runtime receipts remain pending until the shared platform gate and both Voice nodes verify the merged artifact.

## 2026-10-25 — Legacy Feishu browser entries (candidate, unreleased)

- Redirect registered historical group and DM bookmarks to the same canonical conversation before rendering; subsequent browser API requests use that address.
- Authenticate the current visitor; retain fixed custom entries, device grants, callback state and protected API access.
- Validate aliases, unknown/foreign mappings, card admission and browser entry behavior with 36 focused tests. Platform menus/tabs are maintained in a separate PR.

## 2026-10-25 — Feishu confirmation deployed

- Deployed main `ccebd660` to both Voice nodes with matching file hashes; the production page confirms identity in the original Feishu conversation and stays on the same page.
- Real production card confirmation, expired retry, iOS Simulator binding and homepage release notes verified. Shared VLab internal/external accounts in one group and both iOS bindings passed.
- Separate platform PR #473 activated through `v-self-restart`; streams/workers healthy, VLab/V ALIGNED. No new native binary, firmware or paid voice call. See [production receipt](docs/releases/feishu-confirm-20261025/release.md).

## 2026-10-25 — Feishu identity confirmation release preparation

- Place the short confirmation instruction directly below V and above the retained phone button, as V saying “回飞书确认一下，我等你”. Keep the comparison marker visible and the guest action secondary.
- Release the verified card-to-browser identity flow with platform PR #473; internal and external group members retain their own identity and conversation when binding iOS. Server/Web H5 delivery is separate from native Settings styling in a future App build.
- Production authorization received. Use the shared VLab gate, the same platform bytes, `v-self-restart` with busy-abort protection and final alignment; publish the merged Voice artifact to both service nodes. Runtime acceptance is recorded after cutover.

## 2026-10-25 — Feishu card identity confirmation (Candidate)

- Keep the original phone button on arrival. For unresolved identity, clicking it sends the confirmation card, shows an existing V guidance Reaction and a compact return-to-Feishu prompt while retaining the phone button. Apply the verified entry without navigation and invalidate cancelled requests.
- Reduce confirmation to one guidance sentence, a visible comparison marker and a secondary guest action.
- Refine account/conversation hierarchy across Web and iOS; Web top-right opens iOS binding directly, with compact in-page account settings.
- Add opt-in signed Feishu card confirmation for internal and external members using the same conversation URL; retain organization OAuth as an alternative.
- Bind the callback actor to the initiating browser with a short-lived, single-use proof; recheck native Gateway admission and chat membership before accepting identity.
- Reuse existing iOS principal grants so account name, actor identity and group context persist independently per binding.
- Validated with two actual Feishu identities and the installed iOS Simulator app; no real audio acceptance or production release is claimed. Platform callback receiver is a separate dependent PR.

## 2026-10-25 — Unified access modes (candidate, unreleased)

- Group entry presentation into Public, connected accounts/conversations and device permissions. Preserve server-configured fixed caller/account/session mappings and old native grants; devices may reference the same fixed entry.
- Enable the existing Public tool contract for authenticated browser guests, without adding a memory store. Offer explicit Public recovery when private admission fails; never replace a missing/revoked native grant with a browser cookie or replay a private operation.
- Show the selected entry in the actual iOS H5 home and native settings, keeping local removal separate from server revocation. Add HTTP/WebSocket, native and real read-only VLab verification; no production or TestFlight release.

## 2026-10-25 — TestFlight 39: Public and unified saved entries

- Release approved PR #136 after bound-session, native call and switching regression. Preserve existing selected bindings; Public stays first in the common settings list. First-use system preparation can foreground the app; prepared calls retain the Action Button path.
- Public reuses the existing Voice search, memory and task integration. Enable the iOS Public entry on the web/iOS service only; no OpenClaw, Gateway or firmware update.
- Native regression covers local simulator audio/transport and binding state. Physical Action Button, lock-screen, audio and Public acceptance remain pending Tianyi's TestFlight test. Build32 remains the accepted audio baseline; build38 remains available for rollback.
- Stabilize the caption regression by waiting for its actual target caption and explicitly exercising the intent call path for capture, mute, repeated trigger, hangup and redial.

## 2026-10-25 · iOS Public Candidate（未发布）

- Public 复用 V 原有 web_search、memory_search 和后台任务；前后台共用个人内容红线，不创建访客记忆或新任务系统，不更新 OpenClaw。
- Public 后台短结果也沿用原有报告卡片，语音与原生屏幕都可收到正文。搜索、记忆、挂断续跑和取消已通过模拟器实测；子任务等待在原任务内沿用已有工具，通过 Voice 提示词兼容当前 SDK；子任务结果回传和再次挂断续跑均通过，未宣称真机或发布验收。

- 设置页统一通话入口列表，Public 固定第一；保留其他入口的相对顺序与当前选择，整理选中态、账号标签、添加/移除与下方通话设置。
- 新安装使用设备独立的 Public guest 会话；凭证先写钥匙串再请求，超时重试复用同一访客。
- 保留旧入口/当前选择，显示可信账号标签；显式移除本机额外入口，当前入口移除后回 Public。
- 通话期间保留 owner；首次系统权限可转前台，已授权操作按钮仍支持后台。
- 服务端默认关闭 `VOICE_IOS_PUBLIC_ENTRY`；Candidate 与正式部署/真机验收分开登记。

## 2026-10-25 — TestFlight 38: on-demand location and quiet icon startup

- Integrate approved PR #88 and #134. Remove automatic icon mutation; add current-call, one-shot location for authenticated SeedDuplex calls on Web and native iOS.
- Preserve build32 as the accepted audio baseline. Version 1.0.0 (38) is a TestFlight acceptance build; no new physical-device acceptance is claimed. Existing bindings remain compatible.
- Ship the matching Voice service through the dual-node release flow. Leave backend-device bundle configuration unset; do not merge platform #470 or update/restart Gateway. GPT location, background/lock-screen behavior, Feishu WebView and the full DiDi quote flow remain pending.
- User authorized merging and TestFlight delivery while away from the phone. Release and Apple-side processing/group availability are recorded separately in docs/releases/ios-testflight38-20261025/release.json.

## 2026-10-23 — Stop automatic iOS icon changes (candidate)

- Remove the icon-selection call from launch and foreground activation. The previous cache-refresh workaround could show the system's icon-change alert when opening the app.
- Keep both portrait icon sets and shortcut metadata refresh, preserving existing alternate-icon selections and notification/Spotlight/home-screen assets.
- Simulator build, four cold launches and foreground return passed without the alert. Candidate only; no phone installation, server release or new voice acceptance. See `docs/ios/icon-startup-prompt-candidate.json`. Add the user-visible homepage note when packaging the approved native release.
## Unreleased — iOS on-demand location candidate

- Add call-scoped, one-shot Core Location over the authenticated native relay. Attach fresh WGS84 / accuracy / timestamp metadata to the existing V task start or steer/followup context only when requested. Preserve native audio, Intents, H5 delivery and existing tool identity.
- Candidate only; no production/Gateway change, phone install or ride order. Physical background/lock-screen acceptance remains pending. See `docs/ios/LOCATION-PROTOTYPE.md`.

## 2026-10-24 — iOS caller identity, direct calendar and stale content notice

- Persist verified Feishu profile fields into matching, active device grants when the browser prepares a binding. Existing device credentials, expiry and actor permissions remain unchanged.
- Scope new native destinations by conversation and verified account, preventing the installed App from reusing a guest or different account's saved credential during rebind. Preserve old URLs and cookies.
- Show the verified account name in the web binding panel. Version `voice-ios-bound-identity.20261024.2`; approved for production release; no Gateway or native binary change.

- Restore local calendar and allowlisted Feishu reads for verified conversation callers through the installed per-user credential router, with signed Gateway capability revalidation for every query and no personal-account fallback.
- Clear old H5 notices on call ownership changes and ignore late document failures from prior calls. Update the downloadable iOS shell; no native App release required.

## 2026-10-24 — Unified phone entry and App binding

- Render the phone UI at the registered Feishu callback URL and resolve client identity in place. Remove the standalone recognition screen and avoid navigating to a second guest login page.
- Normalize configured App-ID/account-key aliases for both group and verified DM entries. Revalidate existing device grants against unchanged private legacy records, retain their cookie compatibility, and expose one management list under canonical identity.
- Keep the iOS entry available for guests; device grants retain only the isolated guest conversation, with no Feishu identity, group history or account tools.
- Preserve historical report access only for the configured legacy actor. Version `voice-unified-entry.20261024.1`; Human Candidate acceptance passed; approved for unified Voice release. No Gateway or native App change.

## 2026-10-24 — Faster Feishu entry and restored iOS/status paths

- Serve the client handshake in the entry response, inline its bootstrap, reuse expiring app tokens and provider-returned basic identity, and consume the verified one-use admission without repeating Gateway resolution. Publish numeric entry-stage timings without codes or identity fields.
- Restore iOS binding for verified dynamic conversations. Short server aliases remain compatible with installed native clients; one-use/device grants retain the original actor and conversation and recheck Gateway admission.
- Update only server-owned status/minutes receipts through the existing host message contract. Caller sends and tools stay actor scoped. Persist final status delivery state.
- Version: `voice-entry-speed-status.20261024.1`. No Gateway or native App code changes.

## 2026-10-24 — Verified group caller identity within Voice

- Unify old group aliases with dynamic group entries; use the current Feishu client identity or verified browser OAuth. Failed identity falls back to isolated temporary voice without retaining a previous account.
- Supply verified display context to all three models. GPT uses its existing WebRTC developer context channel and waits for acknowledgement before greeting/input; Gateway code and authorization remain unchanged.
- Remove the top-right account name/switch link, preserve the iOS App entry and move optional account connection below the dial area.
- Version: `voice-caller-identity.20261024.1`. Three-model synthetic-speech Candidate acceptance passed; no native App/firmware release or physical-client acceptance is claimed.

## 2026-10-24 — Conversation phone entries without chat-code login

- Remove private-chat verification pages, issuance/status APIs and Gateway challenge handling. Rotate the untagged browser identity format so removed-flow cookies cannot retain account access; fresh OAuth and legacy personal/device bindings remain supported.
- Keep direct temporary voice for unidentified callers, with an optional Feishu account connection. Enforce isolated temporary context and no account tools in the service; naming the caller does not grant identity.
- Use bottom chat menus for new groups and top tabs for DMs. Preserve authenticated native conversation capabilities, signed actor checks and current main's call minutes and shared terminal behavior.
- Version: `voice-feishu-conversations.20261024.1`. Deployment evidence is recorded separately after shared platform integration and the unified fleet release.

## 2026-10-24 — Feishu phone/text capability parity (independent Candidate)

- Use the authenticated caller's effective Gateway tool catalog for phone shortcuts. Keep original Agent skills and CLI access through native tools or backend delegation; no telephone-specific reduced capability profile.
- Verify native tool parity separately in the platform Candidate. New-group and first-ever DM entry acceptance is pending; shared VLab and production are unchanged.

## 2026-10-24 — Durable private-call card targets

- Bind native DM chat IDs in private phone entries and Gateway-authorized OAuth admissions, so status/minutes edits survive mutable session-origin metadata being replaced during real calls. Conflicting receipt chat IDs fail closed; provider message ownership checks remain in place.
- Persist summary delivery state and retain safe post-call styling diagnostics. Cover the real iOS binding/dial/close paths with missing receipt and session chat IDs.
- Operators must verify each legacy DM nativeChatId against an owned message and the exact bot/user before adding it to private configuration. No private IDs or credentials are shipped in source.

## 2026-10-24 — Concise call minutes

- Use the accepted pale-purple 电话纪要 card with topic sections and a lightweight transcript link.
- Generate validated structured summaries without a fixed opening; keep brief checks short, distinguish suggestions from decisions, and preserve disputed facts as unverified.
- Preserve readable report text, historical cards, pending-task notices, failure fallback and quiet iPhone call starts. Recover minutes text from cards for subsequent conversation context.

## 2026-10-24 — Stable build 32 and TestFlight packaging

- Pin the accepted continuous-playback/interruption baseline and retain verified rollback artifacts with explicit regression requirements.
- Include an accurate camera-purpose declaration required by the bundled WebRTC SDK; this audio-only app does not request camera access.
- Prepare build 33 with unchanged native behavior and required-reason privacy metadata for local preferences and elapsed-time measurement. TestFlight availability is tracked separately from packaging. The existing homepage release note still describes the delivered build 32 behavior; distribution preparation adds no user-facing capability.

## 2026-10-24 — Responsive confirmed interruption · iOS build 32

- Separate confirmed-speech corroboration from the old loudness/onset gate. Quiet syllables can acquire a reversible hold after local acoustic or provider confirmation; energy alone still cannot pause playback.
- Add bounded service policy for corroboration RMS and duration, with backward-compatible defaults, and numeric speech-classifier diagnostics. Retain ignored-turn resume, old-tail replacement and stale-result protection.
- Supersedes build 31 after user feedback that interruption was difficult. Physical short/quiet speech and echo validation is recorded in `docs/ios/responsive-interruption-build32.md`; Tianyi accepted build 32 and authorized production release.

## 2026-10-24 — Confirmed assisted interruption · iOS build 31 candidate

- Require local speech evidence plus on-device acoustic confirmation or a service onset before pausing assisted playback. Unconfirmed room sound no longer causes repeated 1.8–2.6 second pauses. Preserve recognized interruption, ignored-turn resume and old-tail replacement; handle either signal ordering with a bounded confirmation window.
- Guard duplicate WebSocket ping callbacks during teardown. Keep build 30 rollback material and record physical-device validation separately in `docs/ios/confirmed-interruption-build31.md`.
- Candidate only; server deployment and user acceptance remain separate.
## 2026-10-24 — Shared terminal behavior

- Share natural search acknowledgments, native dialogue policy, background progress and result recovery across Web, iOS, StackChan and speakers. Keep microphone routing, playback, display and physical-device capabilities in adapters.
- Add receiver-matrix regression coverage and include shared lookup recovery in the fleet artifact. Candidate regression verified; physical-device audio acceptance is separate.

## 2026-10-24 — Quiet iPhone call start

- Recognize verified iOS device grants on HTTP and fast-socket dialing. Skip the live Feishu status card for App calls, including Action Button, while preserving transcript storage and the hangup summary.
- Browser calls retain the live timer. No native App install, Gateway change, or chat notification setting change is required.

## 2026-10-24 — iPhone handoff dialog production release

- Ship PR #105 on the existing production baseline: a compact phone illustration, explicit destination conversation, and one primary “在 iPhone 上继续” action.
- Fold installation, manual link copy/regeneration and bound-device management into secondary disclosures. Keep explicit App verification and existing bindings unchanged.
- Native audio candidate PR #106 and the separate multiuser candidate are outside this server release.

## 2026-10-23 — Private-call status card repair

- Use the native Feishu chat ID for timer and hangup edits: take it from the exact send receipt, or resolve the canonical session and verify its agent, bot and direct-user identity when older adapters omit it. DM delivery still uses its original user ID, bot and canonical session. Missing or mismatched receipt targets fail closed; the transcript and summary remain available.
- Verify the actual DM send/edit contract, elapsed updates and final duration, and retain group behavior. This hotfix is based on production `594e3c5`; unrelated multiuser candidates and native audio changes are separate releases.

## 2026-10-23 — Feishu multiuser phone, shared VLab validation

## Candidate — 2026-10-23 · iPhone handoff polish

- Redesign the web iOS App dialog to match the native binding journey: a compact phone illustration, explicit destination conversation, and one primary “在 iPhone 上继续” action.
- Collapse installation, manual link copy/regeneration, and bound-device management into secondary disclosures. Keep explicit App verification, existing-session retention, and all binding authorization unchanged.
- Candidate only (`voice-ios-handoff.20261023.1`); no production deployment or native installation in this change.


- Add OAuth-authenticated dynamic conversation entries and signed actor-scoped Gateway requests, preserving current Feishu text routing and tool policies. Disable personal host shortcuts for these callers.
- Apply the same server-owned identity checks to HTTP and one-connection native dialing. Preserve PR97/98/101 startup improvements.
- This version is authorized for shared VLab validation only. Production and real multiuser audio acceptance remain unchanged/pending.

## 2026-10-23 — iOS guided binding and saved conversations · 2026-10-23

- Replace the binding form with a three-step native journey: connect a conversation, configure the Action button, then “替代 Siri 的第一步：enjoy”. Show the journey on first launch without a binding; existing users enter the phone directly. Prefilled handoffs use a focused confirmation state and fixed primary actions.
- Save multiple verified destinations in the device-only Keychain. Validate before switching, reuse saved grants without replaying a handoff, preserve other destinations on refresh/removal, and block changes during a live call. Existing single records import automatically; the selected record remains readable by build 25 for rollback.
- Keep conversation management in the top-right settings. The existing “和 V 通话” intent follows the selected conversation; Action button assignment remains the user's system setting. No automatic dialing during onboarding.
- Native build 29 combines this setup with build 28 fast dialing. Simulator validation, installation and physical acceptance are recorded separately.

## 2026-10-23 — One-connection native phone dial

- Add an authenticated, versioned WebSocket dial path that shares the existing exact-session check, admission lock, rate limits and per-conversation ownership with HTTP dialing. Reserve and attach on the same connection; cancellation releases only its own reservation.
- iOS build 28 remembers the advertised capability per binding, accepts the owned reservation before provider events, and waits for real provider readiness. Definite pre-reservation authorization/unsupported-endpoint failures can use the legacy refresh path; ambiguous failures do not automatically double-dial. GPT and older clients remain on their existing transport.
- Load the tool catalog and current conversation context concurrently. No idle provider prewarming, microphone recording or VPN changes.

## 2026-10-23 — Remove full-store reads from phone dialing

- Verify each configured conversation with the existing exact `sessions.describe` read, replacing `sessions.resolve` which reads the entire agent store. Live read-only comparison: resolve 5134 ms; describe 178 ms, then 8 ms with derived titles/last message disabled.
- Keep verification uncached and reject missing sessions, canonical-key mismatches and wrong/missing agent identity before creating media.

## 2026-10-23 — Background dial startup and Feishu entry latency

- iOS build 26 prepares SeedDuplex/Grok capture while the user-triggered recording intent is fresh, before waiting on network setup; pre-connect PCM is discarded and setup failure releases capture.
- Authenticated explicit Feishu phone links render the phone page and its initial status directly, preserving identity checks while removing one redirect.
- Persist bounded audio startup failure stage/error codes for device diagnosis.

## 2026-10-23 — Production binding and all-group rollout verified

- Release PR #95 to both Voice nodes at `8e8dc76`; verify writable private state in each running service namespace and preserve the prior call report. The same App now binds the designated production group successfully and retains it after relaunch. Physical-phone retry remains separate.
- Install and read back all 417 current group menus with unique URLs and exact canonical sessions; install the current-user DM tab and verify native Feishu UI. Future first-entry auto-tab handler activation still awaits an idle Gateway restart.

## 2026-10-23 — Repair production App binding persistence

- Return a storage-unavailable error when the device grant cannot be saved, instead of reporting an expired handoff. Failed persistence leaves the previous App session unchanged; retry after storage recovery is covered by the HTTP regression test.
- Store production App bindings and call reports in the service's private writable StateDirectory, preserving the read-only application and OpenClaw directories.

## 2026-10-23 — Make App session switching explicit

- Name the target conversation and the exact native “验证并绑定” action in the browser handoff. Opening the App alone keeps its previous binding; the page now makes that state visible before the user dials.
- Prepare per-group production entry expansion without changing native credentials, session authorization or existing bindings. Group installation and actual device acceptance are tracked separately from this UI change.

## 2026-10-23 — Session phone production release

- Publish the accepted PR #2 session phone path and PR #90 DM/status/summary fixes together. Each registered group has its own server-owned session and public login URL; V Backup is the acceptance group, never a shared fallback for other groups.
- Update the actual homepage release notes for session context, one live status card, first-person call summaries, durable Feishu login and build 25 binding. Existing native build 25 needs no reinstall; a candidate-bound device must bind the production entry separately.
- Roll out one verified artifact through the dual-node Voice release controller. The separate platform phone-tab event handler requires its own Gateway integration/restart; the Voice service switch itself does not.

## Candidate history — DM call lifecycle and summary reliability · 2026-10-23

- Apply the existing compact status/summary flow to explicit DM phone entries. Keep same-message elapsed/ended updates and suppress per-turn Q&A cards during calls.
- Use “V正在电话通话” and “V电话通话已结束” consistently.
- Set Grok 4.7 short-summary reasoning to low, retry transient/truncated responses once, and preserve safe failure diagnostics after the call ends. No native iOS change.

## Unreleased — Refined call status and summaries · 2026-10-23

## Unreleased — Session phone access and iOS handoff · 2026-10-23

- Keep Feishu browser identity in an authenticated encrypted 30-day cookie across service restarts; revalidate current allowed actors and entries on each request. Provider tokens remain transient.
- Align the iOS App link with the changelog; open native Settings with a validated Deep Link and prefilled handoff. Verify and reuse an existing same-session grant instead of replaying a consumed link.
- Configure real TestFlight/App Store download destinations when available; TestFlight distribution remains pending user acceptance.


- Update one compact Feishu status card in place from 正在通话 to 通话已结束, using small grey annotation text and the original message receipt. Show an elapsed clock while connected and retain the final duration after hangup; serialize updates and stop the timer before closing. Use the existing authenticated Gateway operator edit contract; no platform runtime or permission changes.
- Remove summary-card call statistics. Have V introduce and synthesize the conversation as a first-person assistant recap, preserving the distinction between suggestions, agreed decisions and completed work. Keep the full transcript link. Candidate only.

## Unreleased — Voice Q&A cards · 2026-10-23

- Present paired Voice questions and answers as native Feishu cards with a soft purple header, literal question, divider and rich answer. Preserve the existing delivery queue, session routing and duplicate protection. Oversized answers use the existing text delivery path without truncation.
- Decode mirrored cards into dialogue for subsequent Voice context. Candidate only.

## Unreleased — Paired voice questions and answers · 2026-10-23

- Combine the admitted final user question and completed substantive answer in one Feishu message across session and personal entries. Bind responses and background results to the originating question, suppress duplicate completions and retain detached task pairing after hangup. Candidate only.

## Unreleased — Unified personal/session replies · 2026-10-22

- Route the legacy personal entry through the same server-owned reply target and delivery queue as session phones, with an explicit bot-account opt-in. Preserve its fixed session, personal tools, authentication and default disabled setting.
- Remove the visible conversation/reply-sync banner. Candidate playback uses the release's assisted pause setting; the observed call had 23 pauses and zero recorded buffer underflows, so device listening acceptance is still required.

## Unreleased — Session replies in Feishu candidate · 2026-10-22

- Opt-in private conversation entries mirror completed substantive Voice replies and full backend results into their bound Feishu session through the existing Gateway send API. Resolve the configured bot account explicitly and retain the original session key for transcript mirroring.
- Keep audio independent of sends; deduplicate response segments and ambiguous retry keys, omit greetings/progress/interrupted text, and surface delivery failures. Only VLab pilot entries are enabled; production and arbitrary-caller permissions are unchanged.

## 2026-10-23 — Service-only query status update for installed build 24

- Use the shared Web task label 查询网页, so the call status reads 查询网页中. The runtime projects that service-owned label to installed build 24; existing native source and signing inputs remain unchanged. PR #83 / main c009c5b passed CI and was deployed to both nodes with public resource hashes verified. No second native install. Tianyi accepted the query test; phone readback confirms changed policy fingerprint, unchanged installed bundle identity, and the exact published 114-file Web archive confirmed good after an idle app relaunch.

## 2026-10-23 — iOS build 24 native capability bridge

- Delivery: PR #82 / main `b8b71ac` passed CI; both Voice nodes run the same verified 208-file artifact. Signed build 24 was cover-installed and read back, preserving signing/Keychain identity and original build 22/23 rollback packages. Tianyi accepted voice, interruption, Action Button, locked-screen voice and Island controls; phone readback confirms policy cb418111e71a187b and valid microphone input. Follow-up service-only phone proof also passed on the same installed bundle; see the release record for idle update timing.

- Move relay caption/speaker interpretation, notices, task/report presentation and bounded playback policy into the shared Voice service. Negotiate a versioned data-only runtime; native executes existing media and system primitives even without a WK page.
- Discover relay models by declared transport instead of adding a Swift enum case for each service model. Preserve old clients and the separate GPT WebRTC transport.
- Prepare build 24 for the authorized merge, dual-node release and private-device installation. Preserve signed build 22/23 rollback packages and Keychain identity. Bounded local diagnostics record only runtime policy fingerprints and numeric parameters so a later service-only update can be verified without reinstalling.
- Synthetic same-binary acceptance changes service policy between calls; physical installation/background/Action Button/Island acceptance is recorded separately. See `docs/ios/NATIVE-CAPABILITY-BRIDGE.md`.

## 2026-10-23 — Native search acknowledgment shared by web and iOS

- Enable contextual SeedDuplex acknowledgment for phone web_search and memory_search, followed by tool execution in the same turn. No cached start audio, injected TTS or additional model. Explicit VOICE_SEARCH_ACK=off retains the silent lookup rollback.
- Clarify that factual answers require records while a short acknowledgment can precede them. Keep native duplex/multi-person instructions, response ownership, native iOS audio and build 23 island changes.
- Remove strictly duplicate text/details search wrappers without dropping citations or other content; persist bounded numeric timing diagnostics only. Include the new module in release artifacts.
- Candidate evidence, failed iterations and timing limits: docs/acceptance/search-natural-ack-20261023/README.md. Production deployment is recorded separately in docs/releases.

- Delivery: PR #80 merged; main CI passed. Both server nodes run 08eaecf with matching artifacts, public assets and iOS UI distribution verified. Existing native build 23 retained; no reinstallation or post-release physical call. Release approved after the documented identity/TV limitations were disclosed. See docs/releases/voice-search-natural-ack-20261023/release.json.

## 2026-10-23 — iOS build 23 natural speech waveform

- Integrate the user-accepted build 22 baseline with waveform-only medium and large island cards. Keep the native interruption wait fix, Reaction, report entry, mute/end and background Action Button behavior.
- Display 24 measured speech-energy windows with fixed loudness mapping, fast attack and short release; silence settles to a quiet line. No decorative waveform loop or conversation text in either card.
- Tianyi confirmed build 22 acceptance. The missing initial medium card was traced by the user to Sleep Focus; the proposed connection timing change was withdrawn.
- Native private-device release; server deployment and new physical waveform acceptance are recorded separately in docs/ios/versions.json.

## 2026-10-23 — Keep interrupted playback paused while awaiting a reply

- Web and iOS build 22 keep a recognized utterance paused until native disposition or response replacement. The 1.8-second courtesy timer can no longer resume the old answer while a new one is pending.
- Distinguish nonempty completed recognition from empty/failed recognition without sending transcript content in control events. Acoustic-only probes remain bounded; explicit ignored speech resumes retained samples. A later failed probe cannot release an earlier pending recognized utterance.
- Preserve native identity/name context, response ownership, microphone capture, captions, island and farewell drain. No extra model, speaker chain or Gateway changes.
- Validation and release state are recorded in `docs/acceptance/duplex-wait-20261023/README.md`; synthetic fixtures do not establish physical speaker attribution or human listening acceptance.

- Delivery: PR #75 merged and main CI passed. Both Voice nodes run 8136b20 with matching artifact hashes; signed iOS build 22 installed, read back and normally launched on the requested iPhone. Public assets and homepage verified; physical listening remains pending.

## 2026-10-22 — Shared native duplex repair and iOS build 21

- Retire the previous native response when accepted replacement text or TTS starts; send a scoped playback clear before replacement PCM. Preserve listening-aside decisions, ongoing microphone capture, names and background tasks.
- Honor each PCM packet’s own response ID. Reject old/anonymous retired tails and late terminal events instead of relabeling them as the new response. Scope completion and clear events in both web and native playback.
- Remove fixed lookup-start and waiting speech from phone calls, including legacy notice configurations. Existing task UI, real backend progress/results/errors and household-device notices remain.
- Preserve build 20 ownership repair, build 19 captions and accepted island/Reaction behavior. An accepted farewell remains eligible to drain and hang up after response replacement.
- Local simulated-upstream acceptance reproduces failure on the pre-fix shared pipeline in both Chromium and native iOS. The repaired browser becomes silent 37 ms after replacement confirmation, rejects the delayed five-second old tone and hangs up; native shared pipeline passes with capture continuing. No real provider request or recording. Full native 67, core 29, Node 727, Speaker 95 and fleet 10 pass; physical speech-onset sensitivity and model judgment remain separate acceptance.

- Delivery: PR #72/#73 merged; main CI passed; both Voice nodes run 56cfc608 from one hash-verified artifact. Signed iOS build 21 installed and read back on the requested iPhone. Normal launch was blocked by the physical lock screen; human real-call acceptance remains pending. Gateway and original private settings unchanged. See `docs/releases/voice-duplex-shared-20261022/release.json`.

## 2026-10-22 — iOS build 20 playback ownership repair

- Keep native response ownership across host tool notices without a provider response ID, so a new reply replaces the old queued tail.
- Honor confirmed retiredResponseId on audio.clear so late frames cannot restart cancelled speech.
- Both cases fail against build 19 source and pass with the fix; 10 native playback/H5 regressions and 29 core checks pass. Real microphone interruption timing remains a physical acceptance boundary.
- Follow-up delivery to the authorized caption repair; preserve the signed build 19 rollback. See `docs/ios/INTERRUPTION-OWNERSHIP.md` for evidence and limits.

## 2026-10-22 — Caption continuity and iOS build 19

- Keep GPT captions in one stable message when fragments arrive before their native turn identity; attach late fragment finals to their original turn.
- Accumulate Xiaohe/Grok relay text deltas in iOS instead of replacing preceding words, then reconcile the full final caption.
- Preserve original message order across completion in the shared web/iOS UI, Reaction context and display receipts.
- Verified with synthetic native WebRTC, WKWebView and core/web regressions. Merged through PR #68, deployed to the production web entry with asset hashes verified, and installed as signed build 19 on the requested iPhone. Physical real-call caption acceptance remains pending. See `docs/ios/CAPTION-CONTINUITY.md`.

## 2026-10-22 — Accepted iOS build 18 integration

- Integrate the installed and human-accepted joint iPhone build: native background Action Button calls, medium/expanded measured waveform, report links, purple system portrait icons and default/live locked-screen Reaction, alongside native SeedDuplex duplex and GPT Live One WebRTC.
- Tianyi confirmed the three physical island/icon/Reaction checks, then explicitly accepted the version and authorized main integration. Keep the tested/signature-verified build18 artifact and rollback baseline; this merge does not replace the installed binary or deploy the web service.
- Update the owning homepage changelog and generated H5 history. GPT Live incremental-text presentation remains under diagnosis in the separate GPT session, with no fix commit included or claimed here.
- Validation: Core25, native/H5/island62 and service91 passed for the installed code; integration checks and merge identities are recorded separately.

## Unreleased — iOS build 18 joint candidate

- Integrate native SeedDuplex reversible pause/response replacement from main, GPT Live One native WebRTC, and the latest waveform/report island without replacing existing call ownership.
- Supply the exact purple portrait for all system icon roles and register it with the public alternate-icon API only while idle in foreground; refresh App Shortcuts after registration. No uninstall or binding reset.
- Show a default Reaction while connecting, including the shared lock-screen component. Continue semantic Reaction decisions in background using the existing H5 endpoint/catalog, carry forward actual foreground frames and approved continuations, and return control to H5 on foreground entry.
- Keep server Reaction revisions monotonic across H5 reloads while preserving each renderer's requested revision. Foreground and background loops do not run together; stale call/user responses remain rejected.
- Joint simulation and physical delivery are recorded separately in `docs/ios/joint-build18.json`. Physical cache/lock-screen/acoustic acceptance is pending; no automatic real model calls or online release.

## 2026-10-22 — iOS build 17 waveform candidate

- Reuse the medium card's measured waveform in expanded and lock-screen call controls; remove scrolling conversation captions, while unread reports retain the existing title and open-full-report affordance during speech.
- Publish bounded audio snapshots for both card layouts, preserving native capture, playback, Action Button ownership and background report attention.
- Move App Shortcuts icon colors into the documented primary-icon metadata for both iPhone and iPad; request registration again on idle foreground entry. Physical launch-icon cache refresh remains pending, with no uninstall or binding reset.
- Local candidate only; no automatic real calls, main integration or server deployment.

## Unreleased — iOS build 17 GPT Live One candidate

- Add GPT Live One to native/H5 model selection, using the existing authenticated GPT Live SDP and native input policy. One CallCoordinator owns the call; VoiceAudio selects mutually exclusive WebRTC or PCM audio engines. Action Button remembers the selected model.
- Bring GPT caption fragments, native turn ownership, semantic Reaction, backend tasks/results and background report attention into the existing island/H5 presentation. Preserve mute, manual hangup, owned cleanup/reconnect and bounded host-authorized end guards.
- Pin native WebRTC 154.0.0, retain its license/privacy manifest, and preserve the signed build 16 rollback. Local synthetic peer-to-peer audio, system audio backend switching and regression checks pass. Physical GPT/provider audio acceptance remains pending; no paid call, main merge, Gateway change or online web release.
- Public homepage changelog remains at the accepted shipped baseline. The candidate is not advertised as a shipped or human-accepted capability; the prepared release note is in `docs/ios/GPT-LIVE.md` for the approved release.

## Unreleased — iOS build 16 live caption and launch branding candidate

- Show the latest three wrapped lines of V’s current reply in the expanded and Lock Screen presentation while V speaks. Keep Reaction, mute/end and a stable report link; opening text continues the same native call.
- Sanitize URLs before taking the trailing caption window, keep speech captions scoped to the current exchange, and retain the caption privacy setting. This follows incoming transcript updates rather than claiming word-level audio alignment or a manually scrollable widget.
- Register the existing purple portrait under the distinct VVoiceAppIcon resource, set App Shortcut brand colors and use the same artwork in the app-owned connecting card. The system-owned Action Button launch hint and its cache still require physical verification.
- Local candidate only; retains the build 15 signed rollback and existing audio/Intent behavior. No production web deployment or automatic real call.

## Unreleased — SeedDuplex full-duplex phone candidate · 2026-10-22

## 2026-10-22 — Native duplex release and iOS build 16

- Promote the human-reviewed native SeedDuplex candidate: reversible listening pause, response-owned playback replacement, per-call name-binding instructions and accepted-hangup fallback.
- Advertise the preferred phone input policy; capable web/iOS clients explicitly opt in. Legacy clients retain Speaker routing until upgraded.
- Add iOS native reversible AVAudioPlayerNode pause without stopping microphone capture, response retirement and matching ignored-speech recovery. Preserve build 15 report/Live Activity and web-delivered H5 behavior.
- Continuous television and bystander audio can still cause long pauses or unwanted model replies; synthetic tests do not replace physical iPhone acoustic acceptance.


- Native Candidate: after successful end_call, request a native TTS farewell if no audio follows; wait for matching real playback, cancel ending on a continued question, and bound an unavailable farewell instead of waiting forever.
- 原生全双工 Candidate 完成 9 通合成音频整链复测：正常插话可快速停声，但背景误暂停、持续电视抢答、小声迟缓和姓名互换串信息仍未通过验收；未上线。

- Compare provider-owned playback without local pauses against assisted native playback with reversible foreground yielding. Keep a single continuous model session and retire superseded response audio without resetting speaker context. Pure provider playback remains a diagnostic option; measured interruption latency is not accepted yet.
- Tighten the existing opt-in control ASR: partial standalone stop words cannot cancel playback; explicit V-addressed or speech-targeted controls can act early. Final standalone controls settle briefly and are revoked by continuing dialogue, a changed response owner, disconnect or call closure. No new Speaker/Decision chain or account authority.
- Clarify per-call voice/name/fact binding, corrections and other-person addressees in the native phone instructions. Real interference and binding acceptance is tracked separately; no blanket success claim.
- Opt-in native continuous phone audio with `VOICE_PHONE_INPUT_POLICY=native`; keep the current multi-speaker path as the default configuration and explicit comparison mode. Gateway, Worker and tool/account permissions are unchanged.
- Yield browser playback reversibly on sustained speech, retain the exact unplayed queue for noise/acknowledgments, and retire old response IDs when the native replacement arrives. Track speech before the first output and across syllable gaps; bound acknowledgment pauses and recognize explicit stop commands with an opt-in independent streaming ASR while native recognition is behind generation. Keep background work running and discard late audio from the stopped response.
- Verify real SeedDuplex and actual Chromium/WebKit audio output with synthetic input; physical microphone/echo, real-room interference and human acceptance remain pending. Candidate homepage notes and version/evidence are registered under `docs/releases/seeduplex-duplex-candidate-20261022/`. No main merge or production release.
## 2026-10-22 — iOS build 15 background report island

- Present new background reports as the conversation island with a full-text link. Wait for the actual background scene instead of consuming the alert during the inactive transition; treat changed report content as a new delivery after a manual fold.
- Protect the report alert briefly from cosmetic caption/waveform refreshes; explicit mute, fold, end and safety states remain immediate. Recover missed relay deliveries through the existing presentation endpoint while the call runs in background.
- Preserve the build 14 native capture path, remote H5 update shell and original call owner. The system still controls the expanded island's duration; build 15 is installed on the requested iPhone, with physical report acceptance recorded separately.

## 2026-10-22 — iOS web delivery · build 14 physical acceptance

- Add a complete, versioned H5 presentation package to web release artifacts. The new native shell validates, caches and loads compatible updates without recompiling Swift for everyday shared H5 UI changes.
- Pin resources during calls/reading; retain native audio and call ownership across page reloads. Reject stale documents, incompatible/corrupt packages and redirects; fall back to the last ready cache or bundled UI.
- Tianyi authorized merge, production Voice release and a binding-preserving iPhone upgrade. PR #58 and main checks passed; the homepage entry and public UI package are deployed. Build 12 overwrite installation preserved binding and confirmed the published resource handshake. Physical voice acceptance failed (greeting audible, no microphone response); build 13 signal diagnostics reproduced zero input on Bluetooth and built-in routes. At the user’s request the phone was restored to the previously accepted signed build 10, with further repair isolated from that device baseline. See `docs/ios/WEB-DELIVERY.md`.
- With physical Device Hub sharing stopped, build 14 passed user acceptance of Action Button start, lock-screen two-way voice and Dynamic Island mute/resume/end. A cold public UI download reached ready with the published revision. Added bounded signal/upload diagnostics and nonzero conversion/relay tests; core 16, native 46 and service 80 checks passed. PR #59 main checks passed; the main-sourced signed build 14 was overwrite-installed with identical accepted native inputs and binding retained. Delivery hashes are recorded separately.


## 2026-10-22 — V Voice iOS milestone integration · build 11

- Integrate the iOS app into main after user acceptance of real iPhone connection and two-way conversation. Preserve the background Action Button audio path, original embedded H5 UI and current-call Dynamic Island content links.
- Replace the iOS AppIcon with Tianyi's supplied purple headset portrait, imported as an opaque 1024×1024 asset without re-generating the artwork.
- Add the user-visible homepage milestone entry, retaining explicit acceptance limits for new island details and system scenarios. Native capabilities still require binary updates; remotely synchronized H5 delivery is a separate follow-up task.

## 2026-10-22 — iOS build 10 local device candidate

- Package the existing H5 shell with background connection / long-reply attention requests, explicit calling state and wider measured waveform from the separate island candidate.
- Preserve build 9 signed rollback; keep native audio and background Action Button lifecycle unchanged. Device installation and human acceptance are tracked separately in docs/ios/versions.json.
- No web/server production release is included; the bundled H5 update history remains the owning web version.

## Unreleased — iOS island calling and waveform candidate

- Show “呼叫中” in the compact island and “正在呼叫 V” with a cancel action in the connecting card. Keep the existing background Action Button intent and audio lifecycle.
- Stretch the audio waveform across the card using 27 fine columns, real energy history interpolation, tapered edges and short update transitions. Silence, stale snapshots and Always-On stay calm; reduced motion disables transitions.
- Include the prior connection/long-reply attention fixes from `b858899`. Local source candidate only; the physical iPhone still has build 9.

## 2026-10-22 — iOS build 9 local candidate: embedded H5 and Dynamic Island

- Preserve native build 8 as tag `ios-native-build8-20261022`, with its signed archive and IPA retained for overwrite rollback.
- Run the actual bundled H5 DOM, CSS, conversation components, reader, Reaction and sample comparison inside WKWebView. Keep binding/settings and the existing native call/audio owner; page reloads and content navigation cannot dial another call.
- Integrate the separate Dynamic Island candidate: compact status, audio card with measured energy snapshots, conversation/Reaction card, inline mute/end/fold, and a current-call link to the original H5 report reader. Respect lock-screen privacy and stale state.
- Verify source hashes, all 52 compiled widget images, bounded payloads, trusted-frame/current-owner bridge checks and unchanged background recording intent metadata. GPT Live native transport and physical build 9 acceptance remain pending. No web/server release, merge or deployment.

## 2026-10-22 — iOS build 8 local candidate: H5 interaction parity audit

- Restore human captions for speaker-routed calls by consuming speaker.utterance / speaker.decision on the existing relay. Keep consecutive speakers in the current round, stable per-utterance rows, participant names, uncertain-name labels, five colors and listen-only state.
- Restore scroll pinning, compact-portrait latch, recognition recovery notices, bounded thinking hint, task steps and accurate queued-supplement feedback.
- Share the H5 GFM lexer between conversation and report views; give ordinary long replies and media a reader card, retain their Reaction context, resolve relative media and deduplicate assets. Only actual backend documents receive content-shown receipts.
- Add server-driven model availability, Grok voice selection and pre-generated sample comparison with blind listening. A live call takes audio ownership from sample playback. Bundle the owning H5 update history and verify source parity.
- Preserve the existing background Action Button intent, capture engine and PCM relay. GPT Live native transport, the new Dynamic Island Reaction/waveform design and physical multi-speaker acceptance remain incomplete; see docs/ios/H5-PARITY.md. No web/server release, merge or deployment is included.

## 2026-10-21 — Mobile pickup, latency and accepted-turn continuity

- Recheck the current AudioContext before attaching capture/playback worklets, resume a foreground interruption, and replace a system-muted cached microphone on redial.
- Preserve an admitted question, its output gate and recovery deadline until a later request is confirmed. Quiet or undecided acoustic segments cannot cancel its search or spoken reply.
- Wait for the ASR application initialization response before announcing readiness; an initial retry cannot expose an uninitialized listening call. Record bounded ASR response counters.
- Retain only bounded audio lifecycle counters and states for physical-phone diagnosis. No raw audio or device identifiers are added.
- Distinguish active telephone dialogue from far-field room speech. Topic reactions and elliptical task supplements can continue the admitted conversation; heard side speech remains separate from that context. No extra Decision request or tool authorization is introduced.
- Keep uncertain new finals from replacing an accepted reply or lookup. The permissive idle-conversation fallback does not authorize interruption when both addressing and action evidence remain weak; clear requests and confirmed farewells can still interrupt. Retain the bounded addressing probability and interruption state in decision diagnostics.
- Bounded opt-in lookahead (`VOICE_STREAM_LOOKAHEAD=1`): one bounded speculative native lane can hear a new phone turn while the accepted reply continues. Only confirmed semantic admission promotes it and releases queued captions, audio and tools; quiet, stale, expired or overflowing lanes are discarded. Incompatible child/adult treatment retains the conservative fallback. No Gateway or tool identity change.
- On phone pickup, acoustic onset and an unconfirmed identity no longer cancel the welcome. Confirmed caller speech (including farewell) supersedes it; a staged first request can be promoted without replay. Household-device onset behavior is unchanged.
- Physical iPhone acceptance of the preceding candidate confirmed successful conversation, three delivered searches and zero whole-sentence fallback. One mixed-speaker notice corresponded to actual television/background voices, as confirmed by the caller. Fast stop-on-interruption remains a known limitation; this release does not claim it fixed.
- Release scope and candidate/production evidence are tracked in `docs/releases/voice-mobile-turn-20261021/README.md`. Homepage updates are maintained in `lab/gpt-live-h5/changelog.mjs`.

## Candidate - Home entry guidance

- Present missing/expired personal-link guidance under the home portrait, with concise copy and no unusable dial controls.
- Give temporary connection failures a manual reconnect action; keep call-time status separate and preserve existing entry authorization.
- Source integration only; no production activation is included.

## Candidate - Compact multi-speaker status

- Keep the current person and active search/background work on one line; shorten Speaker notices and truncate long names without expanding the footer.
- Show recovery/errors in place of routine work text while preserving the task cancel control and full accessible text.
- Source integration only; this PR does not activate a production release.

## 2026-10-20 - Pickup greeting and retired call ownership

- Retain already streamed audio on a name-only update; speaker, role and addressee changes still prepare a new native persona.
- Correct the personal name to Tianyi / 天懿 in native voice prompts, greetings and tool descriptions; entry IDs and account permissions stay unchanged.
- Restore the native Seeduplex welcome without requiring a registered voice or first utterance; caller speech supersedes a pending greeting.
- Reconcile web entry ownership with the direct transport registry before admission, releasing fully closed calls while preserving live and cleanup-pending sessions.
- Safari latency/redial diagnosis remains separate in PR #33; this change does not claim a fix for it.

# Voice release log

## 2026-10-22 — Unified four-client release

One verified main artifact now targets both the web/iOS and domestic robot/speaker services. Private Unix release control atomically holds new call admission only when calls, creation, delivery and device operations are idle; expiring holds, exact service/configuration checks and guarded rollback protect ongoing work. Legacy bootstrap refuses any existing client connection. The fleet command stages both nodes, retains pending targets, and records runtime hashes plus the iOS UI/client compatibility matrix. Native apps and firmware still require separate installation evidence. See [deployment contract](docs/unified-release.md); production delivery is verified on both nodes at `42ff625` and registered in `docs/releases/voice-unified-release-20261022/release.json`.


## Voice · 20261020 phone stage UI, task progress and held results · source main

- 手机通话界面用 React 重做，V 为主体，一行状态，当轮对话跟在状态下；桌面保持左头像右聊天两栏（#49）。
- 后台任务进行中按真实阶段播报，不在已放行的提问和 V 的回答之间插话（#47）。
- 后台结果交给提问人；提问人不在场时上屏并扣住，他回来后补播，结果不丢（#46、#52）。
- 后台状态读取失败在 120 s 内重试，不再把进行中的任务取消（#52）。
- 手机外放漏回的 V 自己的声音不算另一个人，一次拜拜即可挂断（#51）。

## Voice · 20261020 long calls and robot multi-speaker · source main

- 长通话：工具等待期间不挂断，结果回来后重新计时；慢查询播进度提示，查询失败、结果未播、识别卡住各说一次（#34）。
- 机器人/音箱接入流式多人识别，设备级开关；StackChan 使用固件近场门，服务端门关闭（#35）。
- 一周断线审计与插话回归测试（#36）；本地飞书未配置时不声明日历/飞书工具（#37）。
- Gateway 重启期间启动等待，不再崩溃重启（#38）；设备可配置追问窗口（#39）。
- 网页电话恢复 10-19 的豆包流式多人路由（10-20 02:44 曾回滚到 d37ac851）。

## Voice · 20261019 streaming multi-speaker · source 931c30e

- 豆包流式匿名 Speaker、对话关联姓名和角色、语义接话与原生语音并行；不改变工具身份。
- 主机确认自然告别并等待真实播放回执；挂断和后台任务分别管理。
- 保留正式入口记忆、搜索、Reaction、后台交付和发布空闲检查，GPT Live/Grok 不启用 Speaker 路由。
- 正式公网保留原生20ms上传；云端ASR独立聚合有界100ms，逐字节保持输入顺序及末尾数据。
- 首轮混合验收失败后实际回滚，修正版通过正式产品页混合恢复与后台取消、告别闭环。
- Linux 独立声线进程和模型 SHA256 校验；通过配置关闭，保留原正式产物及独立服务回滚。

## 2026-10-16 — Homepage notes and safe Voice entry publication

Restore the missing October 16 homepage release notes and make product-facing notes a release preflight requirement. Authenticated status now exposes whether active calls, session creation, or pending backend delivery prevents an entry cutover. Persist only bounded causal event metadata and numeric playback counters to distinguish received speech, tool waits and missing output; no tool arguments, result bodies or audio are added.

Production entry `d37ac851` is active, registered in [current.json](docs/releases/current.json). [Platform #396](https://github.com/vegekyd-sys/v-openclaw-platform/pull/396) adds the entry publication guard and verified legacy graceful-drain migration. The old H5 exited normally; no forced kill, Gateway restart or config change. All 177 package hashes and the unchanged plugin bytes match. Candidate checks: 80 Voice and 12 controller tests. The public homepage shows October 16 notes with no browser console errors. Late-result replies and busy natural hangup remain separate unresolved tasks; physical iPhone Safari was not retested.

## 2026-10-16 — Voice #23 farewell wording

GPT Live may say “再见，下次再聊” after an accepted caller hangup request. The page now recognizes that equivalent variant alongside “再见，下次聊”, while retaining host authority, current-user ownership, a terminal assistant turn and actual audio drain.

Production entry commit: `bcb82987c7cc6c61e87ecc9f28c320df6bfb470b`. Gateway plugin stays at `a9ac516860a8856470262957ad6ea0cc2670cb0e`, byte-identical to the new package for plugin/lib/server files; only frontend app.js changed. No Gateway restart or config change.

Both GPT Live and SeedDuplex synthetic natural calls automatically returned to idle with reset transcript and no browser errors. The recorded alternate farewell passes exact replay; live GPT used canonical wording. Physical iPhone Safari and unrelated backend/media tasks were not retested. First entry activation was rolled back after a controller receipt failure; the second passed all original guards. See [registration](docs/releases/voice-bcb82987-20261016/manifest.json), [current version](docs/releases/current.json), and [PR #23](https://github.com/vegekyd-sys/v-voice/pull/23).

## 2026-10-16 — Task continuity baseline

The earlier accepted task-continuity baseline uses Voice `a9ac5168` and the platform core release `v2026.9.1-db91.6-voice-task-continuity-20261016-r3`. Its five core file changes, shared VLab and production child-task/Feishu delivery acceptance, full captures and Voice registration are recorded in [platform release #394](https://github.com/vegekyd-sys/v-openclaw-platform/pull/394).

## Candidate development history

## Candidate · speaker-stream-linux.20261019.5

- 修复后台任务进行中、刚与孩子或另一人物聊天时，自然告别被旧对话重心压住的问题。
- 仅对已选中结束但不够确定的候选追加当前话语确认；普通对话仍为一次Decision请求。
- 告别确认不可用时保持通话；不改变工具权限或取消后台任务。
- 关闭流式多人模式中原生模型抢先挂断的旧路径，主机未确认时不能结束电话。
- 明确取消后台任务或切换话题仍可接话，不被静默门控拦截。

状态：独立 Candidate，未合入及未发布线上。

## Candidate · speaker-stream-linux.20261019.4

- 自然告别优先于多人静默判断；小何原生告别音频实际播放完后才挂断。
- 对旁人道别、引用、否定挂断、告别后继续提问保持通话；新语音可撤销挂断。
- 防止提前、错误或过时的播放回执结束电话；无告别音频时保留电话并允许重试。
- 增加真实语义、浏览器告别、长时重连、媒体并发隔离和重叠后恢复的验证工具。

状态：独立 Candidate，未合入及未发布线上。

## Candidate · speaker-stream-linux.20261019.3

- 修复 ASR 首句零时间戳被省略时漏句，短暂断连自动恢复并校正时间轴。
- Speaker 致命错误及时关闭音频通道，避免继续上传到失效路由；保留已受理后台任务。
- 候选音频按100ms合批，减少消息开销，并记录上传峰值及后台生命周期。
- 独立产品 Gateway/Worker 恢复 Memory Search、Web Search 和真实后台处理，使用私有记忆快照。
- 增加两声线在真实后台运行期间及完成后继续对话的端到端验证。

状态：独立 Candidate，未合入及未发布线上。验收见 `docs/experiments/speaker-background-2026-10-19.md`。

## Candidate · speaker-stream-linux.20261019.2

- 修正跨通话累计判断/音频预算和五分钟静默过期；每通独立限制，最长三十分钟。
- 不确定声线、混合语音和判断失败采用简短澄清；原生已获准问题增加无输出恢复。
- 自动多人静默增加置信度与明确向 V 发问的交叉检查，交接请求简短确认。
- 同人物连接准备复用；较早判断不再取消更新的已定稿问题。
- 新声线需要两个一致窗口，片段内身份不来回改号；已知声线使用有限高置信参考样本。
- 增加有界、无音频/声纹/聊天正文的分阶段诊断，仅用于独立 Candidate。

状态：Candidate，未合入及未发布线上。

## Candidate · speaker-stream-linux.20261019.1

- 将豆包流式多人候选部署到独立 Linux 服务，服务端识人、ASR、Decision 和原生语音不依赖 Mac 或浏览器推理。
- 增加受保护的 HTTPS 候选入口，沿用既有入口鉴权与服务端会话绑定。
- 改善 ASR 漏掉被叫人姓名时，对人际生活实物协作的安静判断；明确向 V 询问能力仍可回应。
- 验证脚本复用授权 Cookie，并逐项检查多人对象、旁话、排他和真实原生音频；失败收据保留。
- 候选首页日志仅在该独立入口展示，正式已发布列表不加入实验能力。

状态：独立 Candidate 已部署，未合入、未发布生产。版本元数据见 `lab/speaker-native/linux-release.mjs`，实际验收见 `docs/experiments/speaker-stream-linux-2026-10-19.md`。
## 2026-10-27 — Background task Feishu visibility release preparation

- Route GPT Live native consultation and shared Voice background tasks through the bound session's unified native Feishu presentation. Preserve the calling identity, task correlation, public progress and result return to the call.
- Keep ordinary speech outside this background-task flow. Integrate the current external-login fixes and publish homepage notes.
- Shared VLab and production acceptance, exact artifact and dual-node deployment receipts will be recorded after validation; this entry does not claim deployment.

## 2026-10-27 — Combined connection and audio release

- Deployed at `7baa878` through #171 to both Voice nodes after main CI passed. Three actual desktop Feishu calls connected and ended; dial-to-connected median 4.862 s. Homepage changelog and HTTPS artifact parity verified; Gateway identity/private configuration preserved. See [production receipt](docs/releases/voice-combined-release-20261027/release.md).

- Integrate Voice-only startup preparation from #169, the shared GPT `webrtc` response correction, and bounded server audio-delivery diagnostics. No Gateway restart or platform update, native binary or firmware change.
- Fix the AudioWorklet syntax error discovered in a real Feishu call: minification serializes the queue as an anonymous class. Bind the serialized expression explicitly inside the worklet and exercise minified microphone/playback processors in regression.
- Candidate suite: 1,023 Voice, 95 speaker and 11 fleet checks. Earlier candidate records below remain historical; physical native audio and Action Button changes are excluded.
- Production versions, real Feishu benchmarks and post-deployment evidence are recorded in `docs/releases/voice-combined-release-20261027/` after rollout.


## TV immediate dial candidate (2026-10-30)

- Home 0.4.18 starts a bounded local dialing cue in the click handler, before the WebView is ready. Shell 0.3.8 hands it off to the shared call sound and stops it on abort/teardown.
- Reassert a transparent native backing canvas at navigation commit and first reveal; keep the overlay root/body/app explicitly transparent. The reported brief white frame has not yet been reproduced in captured baseline videos; this is a first-paint safeguard pending user confirmation.
- Xiaomi remote voice key resolves through its proprietary VoiceControlService. No system key mapping or Xiaoai service changed.

- Shell 0.3.9 provisions the page microphone capability at commit, at most once per navigation, and gates native auto-dial on its acknowledgement. This removes the window where shared startup could select browser capture before the array capability was published.
