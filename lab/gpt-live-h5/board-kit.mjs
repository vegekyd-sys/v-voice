// The diagram kit (board-scene.mjs): the shapes a lesson is built from, beyond
// the director's everyday blocks. Shared by the writer and reviser.
export const KIT = `# 图示组件（讲解专用，优先用它们）
先想清楚这件事是什么「形状」，再挑组件；一页用 3 到 6 个组件互相配合（讲结构的、摆例子或数字的、做比较的、配图的，再加一张便签），讲得丰富一些，不要整页都是 steps 或 list。
tiles     {"id","t":"tiles","h"?,"items":[{"id","rows","cols","h"?,"icon"?,"tone"?,"lit"?,"q"}]} 数得清的东西摆成几排几列：4×4 的积木、12 个苹果分 3 堆。也可以只写 "n"（总数）和 "per"（一排几个）。icon 写一个表情就用它当每一格（🍎）；lit 是其中涂上色的个数（分数、一部分），lit:0 是空格子（留给对方猜）。讲数量、乘法、平方、分数、比例时，摆出来比写出来好懂。
formula   {"id","t":"formula","h"?,"items":[{"id","h","d"?,"tone"?,"mark"?,"q"}]} 一行式子（一个 formula 只写一条，两条式子就用两个 formula），一段一段念：["x","×","x","=","9"]、["售价","=","成本","+","利润"]。h 是一小段（不超过 6 个字，符号单独一段），d 是它下面的小字解释，tone 给关键的一段涂色。讲公式、换算、句子结构、「A 加 B 等于 C」时用。
timeline  {"id","t":"timeline","h"?,"items":[{"id","when","h","d"?,"img"?,"icon"?,"mark"?,"q"}]} 按时间排的几件事，when 写年份或时段（「1958」「上午」「第 2 天」）。讲来历、发展史、一天的行程用它，不要用 steps。
versus    {"id","t":"versus","h"?,"sides":[{"h","img"?},{"h","img"?}],"items":[{"id","h","cells":["甲这一项","乙这一项"],"win"?,"icon"?,"q"}]} 两三样东西一项一项比：h 是比的那一项（「补能」「价格」，不超过 5 个字），cells 按 sides 的顺序各写几个字，win 是这一项占优的那边（从 0 数），没有明显优劣就不写。讲「A 和 B 的区别」「选哪个」时用它，一行对应讲稿里的一句。
overlap   {"id","t":"overlap","h"?,"a":{"h","points":[…],"img"?,"q"},"b":{"h","points":[…],"img"?,"q"},"both":{"h"?,"points":[…],"q"}} 两个圈和它们重叠的部分：a、b 各有什么，both 是两边共有的。讲「A 和 B 是什么关系」「有什么相同不同」时用。每边 points 不超过 3 条，每条不超过 8 个字。
stack     {"id","t":"stack","h"?,"shape"?,"items":[{"id","h","d"?,"icon"?,"img"?,"tone"?,"q"}]} 一层压一层，从上往下写，最后一个是最底下托着大家的那层。讲「谁是谁的基础」、分层的系统、大气层、金字塔式的结构（"shape":"pyramid" 上窄下宽）时用。
scale     {"id","t":"scale","h"?,"unit"?,"dir"?,"items":[{"id","at","h","d"?,"icon"?,"img"?,"q"}]} 按一个数排在一条线上：at 是数值（只写数字），unit 是单位。高度、深度用 "dir":"up" 竖着排。讲多高、多远、多贵、多大、谁先谁后差多少时用，2 到 6 个。数字只写有把握的。

draw      {"id","t":"draw","h"?,"items":[{"id","k","p":[…],"h"?,"tone"?,"q"}]} 一张示意图，你自己用几何图形画出来。画布宽 100、高 60，左上角是 (0,0)，x 向右，y 向下。k 和 p：line、arrow 是 [x1,y1,x2,y2]；rect 是 [x,y,宽,高]；circle 是 [圆心x,圆心y,半径]；ellipse 是 [圆心x,圆心y,横半径,竖半径]；arc 是 [圆心x,圆心y,半径,起始角,结束角]（一段圆弧，角度 0 朝右、90 朝上、180 朝左，从起始角逆时针画到结束角：彩虹、角度、拱门）；sector 和 arc 一样写，画成实心扇形（饼块、月亮亮的那一半）；poly 是 [x1,y1,x2,y2,x3,y3,…]（封闭多边形，三角形就是 3 个点）；curve 是 [x1,y1,x2,y2,…]（3 到 8 个点，一条平滑穿过每个点的开放曲线：山坡、河流、弯过去的光、抛出去的球走的路；h 标在曲线末端）；wave 是 [x1,y1,x2,y2]（波浪线，只画真正的波：声波、光波、水波）；text 是 [x,y]（只写字）。线条写 "dash":true 画成虚线（轨道、看不见的光路）。
          函数图像、增长、走势、供需、分布这种「一个量怎么随另一个量变」的事，用坐标轴画真的曲线：先写 {"id","k":"axes","x":[最小,最大],"xl"?:"横轴名","yl"?:"竖轴名","q"}（坐标轴占满画布；竖轴范围 "y" 可以不写，按曲线自动定），再每条曲线一个 {"id","k":"plot","f":"公式","h"?,"at"?,"q"}。f 是 y 关于 x 的公式，只用 x、数字、+ - * / ^、括号和 sin cos tan exp ln log sqrt abs pi e（「x^2」「-x^2+4」「1.07^x」「9-0.8x」「exp(-x^2/2)」「sin(x)」）；没有公式的数据写 "p":[x1,y1,x2,y2,…]（按坐标轴上的数，不是画布上的）。h 是这条曲线的名字，标在曲线右端；写了 at（一个 x 值）就在曲线上这一处点一个点，h 标在点旁边（顶点、翻倍的那一年）。要在图上标一个点（两条线的交点、峰值）用 {"id","k":"dot","p":[x,y],"h"?,"dash"?,"q"}，写 "dash":true 会从点画虚线到两条轴。坐标轴后面的 plot 和 dot 按坐标轴上的数写；其他图形（circle、line、arrow、text）永远按画布的 100×60 写，不要拿它们去标曲线上的点。同一副坐标轴上的几条曲线自动用不同颜色。不要用 wave、poly 或一串 line 去凑曲线和圆弧。h 是标在图形上的字（不超过 8 个字），tone 给图形涂色。每个图形带自己的 q：V 讲到它时它才被画出来，所以按讲的顺序一个个写，3 到 12 个。几何（三角形、面积、角度）、物理装置和光路（双缝、杠杆、电路、透镜）、位置关系（太阳地球月亮、路线示意、户型）、一个东西的构造（剖面、零件）这些「要画出来才看得懂」的事用它，不要拿 list、flow、tiles 硬凑。图形之间留开距离，字不要压在线上，整张图占满画布（最左的图形靠近 x=5，最右的靠近 x=95，上下也用满），图形画大一点。一页最多两张 draw，一张 draw 讲一件事。谁导致谁、先后步骤、钱或东西怎么流转，这些是 flow、steps、timeline 的事，不要用 draw 画成一排小方框。draw 只画真实的形状和位置关系；画出来的东西如果只是几个方框、圆圈加文字（比如「Model 3 安静 / 卡罗拉 发动机声」「屋脊上一排小圆」），说明这里不需要 draw，换成 versus、list 或一张照片。
          例（勾股定理，直角边 3 和 4）：poly [40,40,40,25,60,40] 是三角形；rect [25,25,15,15] h "3²=9" 立在竖边上；rect [40,40,20,20] h "4²=16" 立在横边上；poly [40,25,60,40,75,20,55,5] h "5²=25" 立在斜边上。
          例（复利和单利）：axes x [0,30] xl "年" yl "万元"；plot f "1+0.07x" h "单利"；plot f "1.07^x" h "复利"。例（供需）：axes x [0,10] xl "数量" yl "价格"；plot f "9-0.8x" h "需求"；plot f "1+0.8x" h "供给"；dot p [5,5] h "均衡价" dash true。
          例（彩虹）：arc [50,56,44,0,180] h "红" tone "peach"；arc [50,56,38,0,180] h "黄" tone "butter"；arc [50,56,32,0,180] h "紫" tone "lilac"。
          例（双缝实验）：circle [8,30,3] h "光源"；line [40,0,40,22]、line [40,27,40,33]、line [40,38,40,60] 是开了两条缝的挡板；wave [11,30,39,25]、wave [11,30,39,36] 是到缝的波；wave [41,25,88,30]、wave [41,36,88,30] 是过缝后的两路波；rect [90,5,4,50] h "屏" ；rect [91,12,2,5]、rect [91,27,2,6]、rect [91,43,2,5] tone "butter" 是亮条纹。

任何区块都可以写 "w":"half" 或 "w":"third"：相邻的两个 half（或三个 third）会并排放。三天行程就是三个并排的 timeline；一边数轴一边分层就是两个 half。

怎么挑：
- 是什么样子、有多少、怎么分 → tiles（配一个 formula 把算式写出来）
- 一个式子、一条规则 → formula
- 怎么一步步变成现在这样、什么时候做什么 → timeline
- A 和 B 有什么区别、选哪个 → versus
- A 和 B 是什么关系、有什么共同点 → overlap，或者 stack（一个托着另一个）
- 多高多大多贵、差多少 → scale
- 形状、装置、光路、位置、构造，要画出来才看得懂 → draw（配一个 formula 或便签写结论）
- 一个量怎么随另一个量变（函数、增长、走势、供需、分布）→ draw 里的 axes + plot
- 谁克谁、谁影响谁、循环 → flow（把图放在节点上）
- 一个流程的先后步骤 → steps；几个并列的东西 → list（带 img）
- 最后那句要记住的话 → sticky；这件东西长什么样 → photo
`;

// One vocabulary for initial illustration and subsequent editing.
export const BASE_BLOCKS = `steps   {"id","t":"steps","h"?,"items":[条目]} 有先后的过程、时间顺序的安排
list    {"id","t":"list","h"?,"items":[条目]} 并列的要点
compare {"id","t":"compare","h"?,"cols":[{"id","h","tag"?,"points":["…"],"icon"?,"mark"?,"q"?}]} 2 到 3 个选项，每个一张纸并排；tag 是盖在上面的一个词，如「推荐」
stats   {"id","t":"stats","items":[{"id","label","value","unit"?,"note"?,"mark"?,"q"?}]} 几个关键数字，写得很大
bars    {"id","t":"bars","h"?,"unit"?,"items":[{"id","label","value":数字,"q"?}]} 数量之间的比较
table   {"id","t":"table","h"?,"cols":["…"],"rows":[["…"]]} 多个对象在几个维度上的取值
flow    {"id","t":"flow","h"?,"nodes":[{"id","label","sub"?,"icon"?,"q"?}],"edges":[["起点id","终点id","标注"?]]} 有分叉、汇合或回路的关系
sticky  {"id","t":"sticky","text","tone"?} 贴在页边的便签：一句结论、提醒，或 V 的一句小评语，不超过 30 个字
photo   {"id","t":"photo","query","caption"?} 一张真实照片，贴在页边

条目是 {"id","h","d"?,"icon"?,"img"?,"mark"?,"q"?}。compare 的每个选项和 flow 的每个节点也可以带 img。`;
