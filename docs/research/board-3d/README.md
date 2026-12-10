# 讲解里的 3D 模型

讲解时，如果一个话题用立体的东西演示最清楚（火箭怎么分级、齿轮怎么咬合、地球月亮怎么转），讲稿模型可以在讲解板上放一个 3D 模型。模型一步一步动，和 V 讲到的句子同步。手机网页、电脑网页和 iOS App 的 WebView 都用 Three.js 画同一个模型。

要不要用 3D、怎么搭、每一步看哪里，全部由讲稿模型自己决定。代码里没有关键词或题材规则。

## 怎么做的

### 场景格式（`lab/gpt-live-h5/board-model.mjs`）

模型写的是一段声明式 JSON，不是代码。页面和服务共用同一个纯函数模块来校验和推演。

- `parts`：最多 40 个零件。种类有 `group box cyl cone sphere ring fin grid leg flame arrow path floor label`，都是参数化的低多边形几何体。`of` 把零件固定在先出现的零件上，`n` 可以绕轴复制（最多 12 份），材质用命名材质或 `#rrggbb`，`h` 是零件旁边显示的名字。
- `items`：最多 24 步，一句讲稿一到两步（`q` 锚定到那句话）。写多了就把前面相邻的两步合成一步，讲稿最后几句的画面不会丢。一步可以 `show / hide / lit` 零件，`move` 零件到新位置或沿一条 `path` 飞，`view` 让镜头看向某个零件或某个点（`turn / tilt / zoom`），`spin` 慢慢转，`bg` 换天空（白天 / 黄昏 / 夜晚 / 太空）。
- 所有数值都会夹在安全范围内：位置 ±500、角度 ±720、zoom 0.2–6、每步时长 0.2–8 秒。引用了不存在的零件就丢掉那一项；除了 group、label、path 之外什么都看不见的模型直接作废，不上板。

`board-scene.mjs` 把 `model` 加进讲解板的块类型。它和现有的块一样，跟着 `spokenProgress` 一句一句往前走。

### 渲染（`lab/gpt-live-h5/board-three.mjs` → `board-three.js`）

- 单独打包成一个 IIFE（压缩后 592 KB，gzip 152 KB）。讲解板上出现模型块时才加载，通话页本身的体积不变（ui-bundle 只多了约 3 KB）。服务端带内容哈希，可以长期缓存。iOS 壳的 CSP 是 `script-src 'self'`，所以这个文件也复制进 App（`ios-shell-release.json` 从 3.1 MB 涨到 3.9 MB）。
- 像素比上限：手机 1.75，其它 2。只在需要时渲染。滚出屏幕或切到后台就暂停，离开屏幕 8 秒后释放 WebGL。
- 镜头：每一步自动转到这一步要看的东西。镜头按这个东西的高度和宽度分别对照视野来取景，看整体时留 15% 边距，看某个零件时留 55%，让它连着的部分也露出来。zoom 小于 1 往后拉；大于 1 只对整体或某个点起作用，看零件时那个零件始终完整在画面里。手指左右拖动可以转，双指缩放，双击复位。竖着滑仍然是滚动页面。
- 这一步看的、新出现的、被点亮的零件如果被别的零件挡住或包在里面（整流罩里的卫星、气缸里的活塞、前一排挡住后一排），挡住它的零件会渐渐变透明，这一步结束再恢复。
- 同一个模型被重写一遍（导演先按讲稿开头画个草稿，讲稿写完再画完整的），已经在画面上的零件留在原处，镜头接着走，不重新开始。
- 名字标签用 HTML 叠在画面上，只给这一步新出现、被点亮的零件和 label 零件显示，最多 4 个，同名的只标一次，互相避让。
- 没有 WebGL 或上下文丢失时，退回成 2D 的步骤列表。

### 讲稿模型的提示（`board-lesson.mjs`、`board-director.mjs`）

- 讲稿模型先判断要不要用 3D：讲的是有形状、有结构、有运动的实物或空间关系，并且立体地看比平面图清楚，才用 3D。抽象话题不用。整节课只用一个模型，每句的画面备注写成「model：这一步……」。
- 画图模型的 KIT 里加了 `model` 的完整格式说明和三个与火箭无关的例子（地月日、胶囊分离、开箱子），还写了怎么分组：整体放一个 group，各级是同一层的兄弟 group，互相不 `of`；地面、塔架、船这些不动的东西不挂在会动的 group 上。
- 讲稿流的 `max_tokens` 提到 3000（`SCRIPT_BUDGET`），因为带 3D 备注的讲稿更长。

## 测试：讲解一下 SpaceX Falcon 9 的发射原理

`scripts/board-model-eval.mjs` 按线上顺序跑一次：讲稿模型先写讲稿和画面备注（`CANVAS_SCRIPT_INSTRUCTIONS`），画图模型再按整份讲稿写出讲解板（`CANVAS_CUE_INSTRUCTIONS`）。结果只写进 `--out` 指定的 JSON 文件。

```bash
node scripts/board-model-eval.mjs --topic "SpaceX 猎鹰9号的发射原理" --writer direct:deepseek-flash --illustrator direct:deepseek-flash --out ds.json
node scripts/board-model-eval.mjs --topic "SpaceX 猎鹰9号的发射原理" --writer openrouter:openai/gpt-6.2-sol@low --illustrator openrouter:openai/gpt-6.2-sol@low --out sol.json
```

两边都在 V 的候选环境里用同一份提示跑（2026-12-10）：

| | DeepSeek（deepseek-flash，不思考，线上默认） | GPT-6.2 sol（OpenRouter，reasoning low） |
|---|---|---|
| 选了 3D | 6/6 | 4/4 |
| 零件 | 10–18 | 26–29 |
| 步数 | 7–16 | 12–16 |
| 讲稿写完 | 3.5–4.9 s | 12.7–14.1 s |
| 模型块写完（讲稿之后） | 3.8–5.8 s | 17.0–29.3 s |
| 从提问到模型上板 | 7.4–10.3 s | 29.8–43.4 s |

**DeepSeek**：够快，能赶上现在的讲解节奏。结构偏简单：箭体是几段同样粗细的圆柱，只有两级分离、一级回收、二级入轨这条主线。看局部时因为各段一样粗，画面像一根被裁掉的长筒。加了分组规则以后，"一级带着二级一起翻"这类错误没再出现，但偶尔还会把镜头推得太近，现在由渲染端兜底。

**GPT-6.2 sol**：概念明显更完整，有推力和重量的箭头、重力转弯的轨迹、地球和轨道、整流罩分成两半、一二级是兄弟 group、"入轨要横着飞得够快"。问题是太慢：线上画图模型的超时是 20 秒，sol 的模型块要 17–29 秒，大多会超时。要用它，得给画图阶段更长的超时，或者先用 DeepSeek 出一版、sol 的到了再替换。

结论：默认继续用 DeepSeek，3D 讲解已经可用。sol 留作质量上限的参照；以后有更快的强模型，只要换 `VOICE_BOARD_MODEL`，代码不用改。

### 截图

每张图是一次讲解的全部步骤，按顺序排列（第一张是讲之前）。用真实的 `Board` 组件和打包好的 `board-three.js` 渲染，没有经过语音通话。

手机 390×844（Chromium）：

![DeepSeek 手机](phone-deepseek.jpg)
![GPT-6.2 sol 手机](phone-gpt-6.2-sol.jpg)

电脑 1280×800（Chromium）：

![DeepSeek 电脑](desktop-deepseek.jpg)
![GPT-6.2 sol 电脑](desktop-gpt-6.2-sol.jpg)

手机 390×844（WebKit，接近 iOS 的 WebView）：

![GPT-6.2 sol WebKit](phone-webkit-gpt-6.2-sol.jpg)

## 从 HeyClicky 学到的

只借鉴了思路，没有用它的代码和素材。HeyClicky 让模型写 JavaScript（在 JavaScriptCore 里跑，用 Metal 画）。这里改成声明式 JSON，模型写不出能执行的东西，校验也简单。借鉴的点：

- 零件用 `at / rot / of` 组成层级，`n` 绕轴复制，命名材质。
- 每一拍只写变化（位置、旋转、发光、显示），由渲染端补间。
- 镜头用 `turn / tilt / zoom` 这种人话描述，不让模型算坐标。
- 标签跟着零件走，默认慢慢转。
- 用讲到的句子驱动步骤（我们用现有的 `q` 锚点）。

## 还没验证的

- 没有在真手机或 iOS App 里打过电话看 3D 讲解。截图来自 Playwright（Chromium 和 WebKit，软件渲染）。
- 低端安卓机上的帧率和发热没测。
