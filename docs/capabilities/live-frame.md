# 通话中的「当前画面」交给工具

2026-12-03。按[模型能力层](../model-capabilities.md)和[更新指南](../UPDATE-GUIDE.md)的约定：写在共用 Voice 服务，按能力判断，不改 iOS、不改平台。

## 要解决的事

能直接看镜头的模型（`directVision`）看得到画面，但工具拿不到。用户说「把我现在看到的东西和你的形象做成一张图」或「查一下画面里这只宝可梦是什么」，出图和后台只能拿到模型的文字描述。现在由服务截取最新一帧，交给这通电话已有的工具。

2026-12-19 候选版中，所有具备实时视觉能力的通话共用 `deliverCameraFrame`，统一处理实时帧、清晰帧、画面不变和音频优先。关闭镜头立即清除当前帧，已交给任务的临时地址保留原有效期。原生工具调用和 GPT Live 委派都通过原有媒体权限检查。合影将镜头和 V 形象分别作为 `camera`、`v` 传给同一创作工具。只有客户端确认显示后才告诉用户图片已上屏。

## 数据流

```text
手机相机 / 选图 ──POST /api/reference-image──▶ server.mjs（visionAllowed 已校验身份与当前通话）
        │
        ▼
directVoice.sendImage(call, jpeg) ──▶ 模型（照旧）
        │
        └──▶ live-frame.mjs：本通话最新一帧（内存，只留一帧；实时相机 20 秒没有新帧即作废，用户选的单张照片 3 分钟）
                    │  模型调用工具时按需取用
                    ├─ create_visual images:["camera","v"] / makaron --image camera
                    │     └─ 服务把 camera 换成出借地址 ──▶ 本通话的媒体执行器（owner 或该飞书会话自己的媒体账号）
                    ├─ delegate_to_v / openclaw_agent_control use_camera_frame=true
                    │     └─ 出借地址写进任务 context ──▶ 既有 voice.product.task.start / control
                    └─ explain_on_board（开着相机时）
                          └─ 这一帧内联交给讲稿写作模型，附「“这个”指画面里的东西」，不出借
挂断：清掉这一帧，撤销本通话所有出借地址
```

- **出借地址**沿用画板照片的私有地址：`/board-shared/<随机 32 位>.jpg`，只存在服务内存，10 分钟有效，挂断立即撤销。仅在有公网 HTTPS 的部署（hosted）开启；没有就不提供这项能力，不上传第三方、不写磁盘。
- **不落日志**：审计只记 `call.live-frame`（用途 create / delegate / lesson、帧龄、是否单张照片），没有图片和地址。
- **参数宽容**：SeedRealtime 会把是/否写成文字（`"True"`），`validateTool` 对所有模型都按是/否接受，和「整数写成文字也接受」同一规则。
- **取用方式和现有通道一致**：出图是 `create_visual` 的 `images` 多一个名字 `camera`，与 `v`（V 的形象）、`a1`、`p2` 写法相同；后台是 `use_camera_frame=true`，与已有的 `use_current_location=true` 同一形式。模型不需要写链接，也不靠关键词替模型猜。

## 各身份能做什么

| 身份 | 有画面吗 | 用画面出图 / 存参考图 | 画面交给后台任务 |
| --- | --- | --- | --- |
| owner（`personal-tianyi`） | 有 | 可以：owner 的媒体执行器；附件存参考图仍走 `referenceAllowed` | 可以：任务跑在 owner 会话 |
| 已确认的飞书来电者（`feishu-current`） | 有 | 可以，和 owner 一样（Tianyi 12-03 确认）：用该群/私聊自己的媒体账号（`mediaAccountScope`）；没有画板素材架时 `v` 由服务出借 V 的头像 | 可以：任务跑在本通话绑定的会话，Gateway 按 actor-scoped 授权决定后台能用哪些工具 |
| 访客 / Public | 没有：看图模型不在列表，拨号 403，上传画面 403 | — | — |

所有判断都在服务端完成（`liveFrameUse`）：模型特征、通话身份、本通话是否有媒体执行器（`create_visual`）和 `delegate_to_v`。网页参数（例如自报 `ownerMedia`、`permissionProfile`）不进入判断。

## 新模型怎么接入

1. 在 `capabilities.mjs` 的 `MODEL_TRAITS` 给它写 `directVision:true`，`DIRECT_MODELS` 照常登记，并写好 bridge 的 `sendImage`。
2. 不用改别处。镜头入口、画面保存、工具说明、出借和清理都只看 `directVision`。bridge 暂时没有 `sendImage` 也不会出错：画面照常保存给工具，只是模型自己看不到。

没有 `directVision` 的模型（例如 SeedDuplex）不看实时画面。拍摄按钮因此是「拍一张给 V 看」，用快门图标，取景框里用正向引导：「给 V 拍张照，让 V 看看你在看什么」。拍下的照片走原有的看图流程，先描述再交给模型。

取景框固定为 3:4，在剩余空间里取能放下的最大尺寸。拍照和实时帧都截取取景框里显示的那一块，所以看到什么就发什么。

传图（拍照按钮和键盘里选图）：
- 手机上先压成有限尺寸的 JPEG。
- 服务端立刻把照片放上画板，地址是服务内存里的私有地址，同时用照片的原始数据看图。
- 转存图库在后台进行，存好后换成图库地址。
- 打字提问的语音（Duplex 只听语音）和看图同时准备。

以上适用于自己调用函数工具的模型（`tools:'function'`）。委派型模型（`tools:'delegation'`，例如 GPT Live）由 `gpt-live-router.mjs` 选工具，目前还不会传 `camera` 或 `use_camera_frame`。到时要在路由说明里补一条，不需要改别处。

单测「a model that only declares directVision…」用 Grok 的传输、只在能力表声明 `directVision`，验证出图和后台都能拿到画面。

## 静止时的清晰帧（2026-12-03）

实时流的帧是 640 px、JPEG 0.55（App 采集本身只有 480×640）。工具拿到的也是这一帧。用编造的卡片测下来，文字低于画面高约 1.1–1.5% 时，SeedRealtime 和 Agent 的看图模型（grok-4.6）都会读错。数据见[验收记录](../candidates/frame-detail-20261203.md)。

不提高实时流本身：一直发大帧会把语音挤慢（12/02 出过事）。改成画面停下来时补发一张清晰帧：

- **页面**（`camera-photo.mjs` 的 `createFramePlanner`，网页和 App 同一份）：
  - 每秒看一次画面，算 16×16 亮度指纹，变化超过 5% 算新画面。
  - 画面在动：照旧发 640 px 小帧，约每秒一张，上行慢时按原规则放慢。
  - 画面停下约 1 秒：补发一张清晰帧。大小看上一张小帧的实测速度：
    - ≥1.5 Mbit/s：1280 px q0.75，封顶 320 KB；
    - ≥0.6 Mbit/s：960 px q0.8；
    - 更慢：不发。
  - 清晰帧最多 4 秒一张。发完后只要画面不变，就不再发小帧，每 2 秒发一张 96 px 缩略图（约 2 KB），表示相机还开着、画面没变。
  - 语音上行有积压或落后时，画面帧不上传：App 本来就有 `uplinkBusy`，网页补上了同样的 `relay.uplinkBusy()`。拍照（still）不受影响。
- **帧的种类写在 JPEG 里**（`frame-mark.mjs`）：开头加一个注释段 `v-frame:detail` / `v-frame:same`，不加的就是小帧。App 把页面给的字节原样转发，但 URL 是 App 自己拼的，参数带不过去，字节可以。所以不用改原生。服务端读出种类后先去掉标记，再往下传。旧页面和旧 App 不加标记，行为不变。
- **服务端**（`session.mjs` 的 `sendImage`）：
  - 清晰帧存为本通话的当前画面（`sharp`），工具取的就是它。
  - 缩略图只刷新这张清晰帧的时间（`touch`），不替换它，并让模型再看一次它上一张看到的画面（Seed 桥的 `repeatImage`）。
  - 画面一变，新的小帧就替换掉清晰帧。
  - 模型自己要不要也收清晰帧，看能力表的 `sharpFrames`。SeedRealtime 实测读得更准，所以开着。
  - 审计 `call.live-frame` 多记 `sharp` 和字节数。
- **App 的上限**：App 的相机是 VGA（`CameraPreview.swift` 的 `.vga640x480`）。不改原生时，App 的清晰帧就是手机上 0.8 编码的那一张原图，直接发、不再压一遍。比现在 0.8 再压 0.55 读得准，但到不了 960/1280。要更清楚得另发原生版本，把采集格式提到 4:3 的 1280×960 以上。这一步要真机验收，见验收记录的后续一节。

## 改动位置

- `lab/realtime-direct-tools/live-frame.mjs`：画面存储、能力判断、命令替换、模型说明。
- `session.mjs`：`sendImage` 保存、挂断清理与撤销、工具描述、出图和后台取用。另有 `traitsFor` 参数，供测试换能力表，默认就是 `modelTraits`。
- `tools.mjs`：`withCameraFrame`；`validateTool` 认 `use_camera_frame`，并接受文字形式的是/否。
- `board-lesson.mjs`：`prepare` 的 `picture`，讲稿写作模型看得到镜头。
- `transcript-log.mjs`：`call.live-frame` 进审计白名单。
- `scripts/package.mjs`：打包 `live-frame.mjs`。
- `server.mjs`：hosted 时登记出借函数，复用 `lentPictures` 与 `/board-shared/` 路由。
- iOS / Swift、H5、Gateway、平台：不改。
- 清晰帧（12-03 补）：`camera-photo.mjs`、`ui/camera.jsx`、`frame-mark.mjs`、`app.js`、`relay-audio.mjs`（`uplinkBusy`）、`ios/H5/native-h5.mjs`、`server.mjs`、`live-frame.mjs`（`touch`）、`session.mjs`、`seedrealtime-provider.mjs`（`repeatImage`）、`capabilities.mjs`（`sharpFrames`）。Swift 不改。

## 平台改动

不需要平台 PR。后台用既有的 `voice.product.task.start` 文本 context 收到画面地址；Candidate 上后台 Agent 自己下载了链接，读出了切换后那张卡的编号和颜色。

只有以后换的后台模型不会自己取图时，才需要在 `v-openclaw-platform` 另开 PR，给 `voice.product.task.start` / `control` 加有界的图片附件（JPEG、≤1 MiB、一张）。

## Candidate 验收

已在独立候选上跑过，结果、修掉的问题和未验项见 [验收记录](../candidates/live-frame-20261203.md)。要在手机上复验：用私人 SeedRealtime 候选（`VOICE_SEED_REALTIME=1`、`VOICE_MEDIA_CLI=1`、画板开启、hosted HTTPS），build 53 的 App 或网页都可以，不用更新。

| # | 入口 / 操作 | 说的话 | 预期 |
| --- | --- | --- | --- |
| 1 | owner，打开相机对准一个玩偶或卡牌 | 「把我现在看到的东西和你的形象做成一张图」 | `create_visual` 的 images 含 `camera` 和 `v`；审计 `call.live-frame use=create`；新图里同时有该物件和 V |
| 2 | owner，关掉相机超过 20 秒（或新拨号不开相机） | 同上 | V 说镜头没有画面、请打开相机；不提交、不扣费 |
| 3 | owner，对准一张宝可梦卡 | 「这只宝可梦是什么」 | 直接回答；若调了讲解，讲稿说的是画面里那只（审计 `use=lesson`） |
| 4 | owner，同一张卡 | 「交给后台查查这只宝可梦的资料和招式」 | `delegate_to_v` 带 `use_camera_frame`；审计 `use=delegate`；后台结果符合画面 |
| 5 | 已确认的飞书群来电，打开相机 | 第 1 句和第 4 句 | 和 owner 一样：图用该群自己的媒体账号做，任务落在该群会话 |
| 6 | 访客入口 | — | 模型列表没有 SeedRealtime；拨号和上传画面都是 403 |
| 7 | 任一通话挂断后 | — | 服务数据目录没有新增图片文件 |

服务层按身份对照可重跑：`scripts/candidate/live-frame-eval.mjs`（真实语音模型，工具全是记录桩，用例在 `live-frame-cases.json`）。

## 和机器人视觉的关系

StackChan 的 `look` 是按需拍一张交给看图模型描述，照片不保存（`device-vision.mjs`）。它的语音模型没有 `directVision`，所以本版不对它开放。以后要让机器人拍的照片也能交给出图或后台，可以把 `look` 拍到的照片放进同一个 `createLiveFrames`，把判断条件从「模型能看」放宽到「本通话有画面来源」。工具接口（`camera`、`use_camera_frame`）不用变。
