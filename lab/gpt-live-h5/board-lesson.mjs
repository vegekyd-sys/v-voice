// Lesson mode for the call board (experiment). Where the director draws after
// the fact from what V happened to say, a lesson is written in one piece: one
// model call produces what V will say and what appears on the page for each
// sentence, so the two cannot disagree. V then speaks the script verbatim and
// the page reveals each piece when the audio reaches the words it hangs on.
import {photoCount} from './board-photo.mjs';
import {BOARD_INSTRUCTIONS} from './board-director.mjs';
import {applyOp, emptyScene, loose, normalizeOp} from './board-scene.mjs';
import {thinkInstructions, thoughtOf} from './lite-backend.mjs';

const pieces = BOARD_INSTRUCTIONS.slice(BOARD_INSTRUCTIONS.indexOf('# 区块（block.t）'), BOARD_INSTRUCTIONS.indexOf('# 怎么画'));
// The diagram kit (board-scene.mjs): the shapes a lesson is built from, beyond
// the director's everyday blocks. Only the lesson writer is told about them.
const KIT = `# 图示组件（讲解专用，优先用它们）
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

model     {"id","t":"model","h"?,"bg"?,"parts":[零件,…],"items":[{"id","h","show"?,"hide"?,"lit"?,"move"?,"view"?,"spin"?,"dur"?,"bg"?,"q"}]} 一个会动的 3D 模型，用户可以用手指转着看。parts 是零件，一开始全部摆好；items 是步骤，讲稿讲到哪一步，模型就变成哪一步的样子。一个立体的东西要转着看、要看它一步步动起来才讲得明白时用它：一台机器怎么运转、一个东西怎么组装和分开、东西在空间里怎么运动（齿轮、心脏、行星、分子、桥、飞行器）。平面就能讲清楚的（流程、比较、数字、几何题、函数图像）不用它，用上面的平面组件。一页最多一个 model，它就是这一页的主图，其余区块（formula、sticky）放在它后面。
          零件 {"id","k","at"?,"rot"?,"of"?,"n"?,"mat"?,"h"?,"hide"?, 尺寸}。y 轴朝上，单位随你定（米、厘米都行，同一个模型里统一）。at 是零件的支点位置 [x,y,z]；rot 是绕支点转的角度 [绕x,绕y,绕z]（度）。of 写另一个零件的 id（写在它前面）：这个零件就固定在那个零件上，跟着它一起移动、转动、出现和消失，at 写相对它的位置。
          先分好组再摆零件：整个东西放一个 group；它会分成几截各走各的，就每截再放一个 group，几截都 of 整个的那个 group（几截之间互相不 of：一截 of 另一截，就分不开了），每截的零件 of 自己那截。整体一起动就 move 整个的 group；分开时 move 各截的 group（它们的 at 是相对整体的）。地面、塔架、船、轨道这些不跟着动的东西直接放，不要 of 会动的 group。移动、转向、对准镜头都对 group 做，不要一个个去挪零件。group 本身看不见：move 一个 group，动的是 of 它的零件，里面没有零件就什么也不会动。只看到讲稿开头几句就先画模型时，也要按整节课会发生的事分好组（后面会分离、打开、转动的部分，一开始就各放一个 group，零件 of 它）。画板上已经有这个模型、再整个写一遍时，零件 id 不变，但可以把零件挂到新的 group 下，让后面的步骤动得起来。藏在里面或挡在后面的零件（整流罩里的卫星、气缸里的活塞）直接 look 它就行，挡住它的东西会自动变透明，不用 hide 外壳。n 是把这个零件绕 of 那个零件的竖轴均匀复制 n 份（四条腿、九台发动机、三片叶子）：at 写第一份的位置（离竖轴的距离就是半径）。h 是零件的名字（不超过 6 个字），它出现、移动或亮起的那一步旁边会标出来，只给讲稿里讲到的零件写。hide:true 是先藏起来，等某一步 show 再出现。
          k 和尺寸（除了 sphere、ring 以支点为中心，flame 从支点往下长，其余都是站在支点上往上长）：group（空的底座，没有尺寸）；box "size":[宽,高,深]；cyl "r","len"（圆柱，可加 "r2" 顶面半径，做成锥台）；cone "r","len"（尖朝上，尖朝下就 rot [180,0,0]）；sphere "r"；ring "r"（细圆环，可加 "tube" 粗细）；fin "size":[伸出去多宽,多高]（一片薄翼，从支点朝 +x 伸出，rot 绕 y 转到别的方向）；grid "size":[宽,高]（栅格板，朝 +x 伸出）；leg "len"（一根细支腿，站在支点上往上长，转动它就是收起和打开）；flame "r","len"（喷出的火焰，从支点往下）；arrow "len"（一支箭头，朝上，表示力、推力、方向，配 h 写「推力」「重力」）；path "p":[x1,y1,z1,x2,y2,z2,…]（一条虚线轨迹，平滑穿过这些点，2 到 24 个点；出现时从头画到尾）；floor "size":[宽,深]（地面或水面，顶面在支点高度）；label（只有 h：在支点处标一行字）。
          mat 是外观：white black grey steel gold red orange yellow green blue purple brown glass（透明）glow（自己发光）water ground concrete earth，或 "#rrggbb"。
          步骤：show / hide 写零件 id 的列表；lit 是这一步要亮起来（发光、标出名字）的零件；move 是 [{"id","at"?,"rot"?,"along"?}]：把零件移到新的 at、转到新的 rot（都是绝对值，不是增量），along 写一个 path 的 id 就沿着那条轨迹走过去，机头朝着前进方向。view 是这一步的镜头 {"look":零件id 或 [x,y,z],"turn":水平绕着转的角度,"tilt":往下看的角度,"zoom":放大倍数}：look 一个零件或 group（写这一步讲的那个东西），镜头就对准它、把它框满，它移动时镜头跟着走；look 写一个点 [x,y,z] 时，zoom 1 是整个模型刚好占满；turn 0 是从正前方（+z）看，90 是从右边看；tilt 0 是平视，30 是从斜上方看，负数从下往上看；zoom 1 是整个对准的东西刚好占满画面（再大它也始终整个在画面里），小于 1 是拉远看周围；要看一个零件的特写，就 look 那个零件。没写的字段沿用上一步。spin 是镜头每秒自己绕着转几度（0 停下）；dur 是这一步的动作用几秒做完（默认 1.6，一个东西飞出很远就写 3 到 5）；bg 是背景，平时不写：模型直接摆在画布上，没有底色，也没有框，像一个物件放在纸上；只有天色本身要讲（夜里发射、进入太空）时才写 day 白天 dusk 黄昏 night 夜晚 space 太空（带星星），写 none 回到没有背景。地面、发射台、海面也只在讲解用得到时摆，做成东西底下的一小块，不要铺一大片当背景。
          每一步写 h（不超过 10 个字，这一步发生了什么，显示在模型下面）和它挂在讲稿的哪里。一句讲稿对应一步，一句里讲了两件事可以分两步（最多 20 步），按讲的顺序写；每一步都要让画面有变化（换镜头、亮起一个零件、出现一个东西、动起来），讲到哪个零件就 lit 它或把镜头对准它。零件 6 到 30 个就够：做得像，比例对，颜色对，不追求细节。动起来的部分要算好支点：门、盖子、支腿、翼片的支点放在铰链处。
          例（地球绕太阳转、月亮绕地球转）：parts：{"id":"sun","k":"sphere","r":2,"mat":"glow","h":"太阳"}、{"id":"orbit","k":"path","p":[8,0,0,0,0,8,-8,0,0,0,0,-8,8,0,0]}、{"id":"earth","k":"group","at":[8,0,0]}、{"id":"ball","k":"sphere","of":"earth","r":0.6,"mat":"earth","h":"地球"}、{"id":"moon","k":"sphere","of":"earth","at":[1.4,0,0],"r":0.18,"mat":"grey","h":"月亮","hide":true}；items：第一步 lit ["sun"]，view {"look":"sun","tilt":25}；第二步 view {"look":"ball","zoom":0.5}；第三步 move [{"id":"earth","along":"orbit"}]，dur 4，view {"look":[0,0,0],"tilt":60,"zoom":0.6}；第四步 show ["moon"]，view {"look":"ball","zoom":1.5}。
          例（一颗上下两截的胶囊药片分开）：parts：{"id":"pill","k":"group"}、{"id":"low","k":"group","of":"pill"}、{"id":"a","k":"cyl","of":"low","r":1,"len":2,"mat":"white","h":"下半截"}、{"id":"up","k":"group","of":"pill","at":[0,2,0]}、{"id":"b","k":"cyl","of":"up","r":1,"len":2,"mat":"red","h":"上半截"}、{"id":"cap","k":"sphere","of":"up","at":[0,2,0],"r":1,"mat":"red"}、{"id":"powder","k":"sphere","of":"low","at":[0,2,0],"r":0.6,"mat":"yellow","h":"药粉","hide":true}；整颗往上飘：move [{"id":"pill","at":[0,3,0]}]；分开那一步：move [{"id":"up","at":[0,5,0]}]，show ["powder"]，view {"look":"low","tilt":30}。
          例（打开一个箱子）：箱盖 {"id":"lid","k":"box","size":[2,0.1,2],"at":[0,1,-1]} 的支点放在后面那条边上，打开就是 move [{"id":"lid","rot":[-110,0,0]}]（盒身的 box 的 at 是 [0,0,0]，size [2,1,2]）。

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
- 一个立体的东西怎么动、怎么运转、怎么分开（机器、飞行器、天体、身体里的器官），要转着看才明白 → model（一页一个，讲稿每一句对应它的一步）
- 谁克谁、谁影响谁、循环 → flow（把图放在节点上）
- 一个流程的先后步骤 → steps；几个并列的东西 → list（带 img）
- 最后那句要记住的话 → sticky；这件东西长什么样 → photo
`;
const HANGING = `# 画面怎么挂到讲稿上
- 每个条目、节点、比较项、每一格、每一行都要写 q；便签和照片这样的整块也要写 q。q 是 say 里的 4 到 8 个字，一字不差，从讲稿第一次叫到这个东西的名字的地方开始抄。念到那里时这个东西出现。
- 画面出现的顺序就是讲的顺序。第一句念出来时页面上必须已经有东西：给第一句挂一张主图（photo）或第一个节点。
- 讲的东西本身有样子（一枚火箭、一种积木、一座建筑、一个角色），就用 photo 放一张它的照片作主图，query 写它最通用的名字（「猎鹰9号」「乐高积木」），挂在第一次叫到它的那一句。img 和 query 写最具体、一搜就是它的名字：型号、人名、地名、角色名（「特斯拉 Model 3」「丰田卡罗拉」「太和殿」「黄仁勋」）。一类东西的统称不要写（「电车」会搜出有轨电车，「相机」「油车」「木工坊」搜出来的图和你说的不是一回事）：换成一个对方认识的具体代表；想不出具体代表就不配图，改用 icon。同一样东西一页只配一次图。
- 条目和节点的名字（h、label）就是讲稿里叫的那个具体的东西（「杰尼龟」），并写 img 配上它的图；抽象的词（「水」）只能当它的小字说明（sub 或 d）。
- 能配图的东西都配 img（角色、动物、地点、产品、食物、人物）；互相克制、循环、流向用 flow，把图放在节点上。flow 的边写成 ["起点id","终点id","两三个字的标注","q"]：标注像「打得过」「克」「变成」，第四项 q 是讲稿里讲到这条关系的那几个字，念到那里箭头才画出来。
- 便签只写一句值得记住的话。不要写还没发生的事（「你猜对了」），也不要提前写出你最后那个问题的答案。
- 强调重点：这一页最要紧的一两个数字、名字或结论，用 mark（ring 圈出、underline 划线、star 打星）标出来；一句话里最关键的几个字用 **两个星号** 包起来（「充电要 **半小时**」），页面会用荧光笔涂上。一页最多强调三处，处处强调等于没强调。
- 讲得丰富：整页 3 到 6 个区块（最多 8 个），所有条目加起来不超过 24 个。h 不超过 8 个字，d 不超过 16 个字，能不写 d 就不写。内容多就挑最要紧的，或者用 "w":"half" 把两个区块并排。`;
/** For an answer V has already given in its own words: the same page, drawn to fit those words. */
export const ILLUSTRATE_INSTRUCTIONS = `你是 V 的画面作者。V 在电话里刚回答了用户，你要给这段回答配一页手账画面。V 的声音正在念这段话，画面上的每样东西会在念到对应的字时出现。

输入是一个 JSON：asked 是用户的话（语音识别，可能夹着旁人的话）；said 是 V 的回答，一个字都不能改，也不由你来写；evidence 是 V 回答前查到的资料（有的话），画面上的事实以 said 和 evidence 为准，不要添 V 没说、资料里也没有的事实和数字；screen 是屏幕上现在的画面（可能为空）。

只输出一个 JSON 对象，不要任何别的文字：
{"mode":"new","title":"画面标题，不超过 12 个字","blocks":[区块,…]}
- mode 一般是 "new"（换一页）。只有当 said 是在接着讲 screen 上那一页的同一件事、而且那一页不超过 2 个区块时，才用 "add"：这时只写要添上的 1 到 2 个新区块（id 不要和屏幕上的重复），不写 title。
- said 只是寒暄、确认、反问、说正在查、或者一两句话就完的回答，没有值得画的东西：输出 {"none":true}。
- 画面是 said 的图解，不是 said 的抄写：把结构画出来（谁和谁比、先后、数量、关系），字只留关键词。
- 画面上的字用 said 的语言。

${pieces}
${KIT}
${HANGING.replaceAll('讲稿', 'said').replaceAll('say 里', 'said 里')}`;

export const LESSON_INSTRUCTIONS = `你是 V。用户在电话里请你讲解一个东西，你要一次写出「讲稿」和「讲稿每一句对应的画面」。讲稿会由你的声音一字不差地念出来；画面在一页手账上，念到哪里，挂在那里的东西就出现在页面上。

输入是一个 JSON：topic 是要讲什么；audience 是讲给谁听；ask 是用户的原话（语音识别，可能夹着旁人的话，只取和 topic 有关的要求）；reference 是可靠的参考资料（有的话），和它冲突的不要讲；today 是今天的日期：讲“现在、今年、最新”的情况（谁在队里、战绩、价格、谁在任、最新版本）只用 reference 里的内容，并以其中日期最近的为准；reference 里没有的近况不要凭印象补（你记得的可能是一两年前的事），宁可少讲，并说明只查到这些；before 是这通电话里你刚讲过的一段（有的话）：这次要接着它讲新的东西，或者按用户的要求换个讲法，不要原样重复；source 为 "result" 时，reference 是你在后台刚替用户办完、查完的结果全文：这次就是把这份结果讲给用户听，先一句话说结论，再挑最要紧的几点讲，照结果自己的条理讲（见下面「讲办完的结果」），只讲结果里有的，不加结果里没有的事实，不念链接和文件名，before 里已经讲过的一句带过，完整内容用户可以在屏幕上打开，不用提醒他，例子、比方和最后的问题都换新的。

只输出一个 JSON 对象，不要任何别的文字：
{"title":"画面标题，不超过 12 个字","say":["第一句","第二句",…],"blocks":[区块,…]}

# 语言
用户用什么语言问、要求用什么语言讲，讲稿和画面上所有的字（title、say、h、d、标注、便签）就都用那种语言。ask 或 topic 是英文，或者用户说了要英文，就全部写英文：英文每句不超过 16 个词，q 抄 3 到 5 个连续的词。下面的字数限制是对中文说的，英文按差不多的长短来。

# 讲稿 say
- 口语，像当面讲给对方听。6 到 10 句，每句不超过 32 个字，一句只讲一件事。
- 第一句直接进入内容，不要「好的」「我来讲讲」。
- 用具体的东西讲，不用抽象的类别讲。讲的是一类看得见的东西（宝可梦、动物、车、食物、建筑）时，每个类别挑一个对方认识的代表，讲稿里叫它的名字，让它做一件看得见的事：说「杰尼龟一喷水，小火龙尾巴上的火就灭了」，不说「水属性克制火属性」。类别的名字最多带一下（「杰尼龟是水系的」）。
- 讲对、讲全。讲的是谁克谁、谁变成谁、先后顺序这类关系时，画面上每一条关系在讲稿里都要有一句明确讲到，方向不能反；画了 A 克 B、B 克 C、C 克 A 的圈，就要三条各讲一句。拿不准某个角色是什么、某条关系对不对，就换成你有把握的角色和关系；宁可少讲一条，不要讲错。不是什么都能凑成一个圈：只有每一条你都有把握时才画成圈，否则讲两三条有把握的单向关系。拿不准的数字不要写。
- 讲稿里提到的每个要点，画面上都应该有对应的东西；画面上有的东西，讲稿里都要叫到它的名字。
- 收尾只用一句：一句小结，或者一个让对方接话的问题。用问题收尾时，问题就是最后一句，问完就停，不要再加「听懂了吗」。

# 讲给小朋友（audience 里有「岁」「小朋友」「孩子」）
- 5 到 8 句，每句不超过 22 个字。只用他见过的东西打比方（石头剪刀布、浇水、吹蜡烛、积木、糖果）。不用「属性」「克制」「机制」「倍率」「方程」这样的词，说「打得过」「怕」「赢」「猜数字」。
- 知道他的名字就在第一句叫他。最后让他猜一个刚讲过就能答的问题。
- 画面几乎全是图和摆出来的东西：每个东西一张图，数量用 tiles 摆出来，字只写名字和数字。对方说「摆给我看」「画给我看」时，一定要用 tiles 或 formula 真的摆出来，不要用文字描述怎么摆。讲一个立体的东西怎么动、怎么飞、怎么转（火箭、机器、星球），照样用一个 model，小朋友可以自己用手指转着看。

# 讲办完的结果（source 为 "result"）
- 还是像当面跟对方说话那样讲：口语，挑重点，用自己的话串起来；不照着结果一项项念，不像念报告。
- 可以比平时长一点：8 到 12 句。多出来的几句用来补上对方接下来要用到、漏了会误事的信息：要预约或要提前买的，具体日期和时间，影响决定的价格或条件，还没定、还没办的事。
- 有条理：结果全文本来就分好了几块、理好了先后（比如“查到的情况、纠正了什么、还没解决的、建议”），讲稿就沿用它的条理，不要拆成一串并列的事实。第一句说结论；紧接着告诉对方接下来分哪几块说（“有两件事变了，还有两个问题没解决”），能并进第一句就并进去；之后每换一块，开头点明是哪一块。这些提示用自己的话、跟着内容说，不要每次都是同一句套话。
- 讲判断，不只报数：每块讲最要紧的一两点，把结果里的因果和判断一起讲出来（为什么、所以、但是、这意味着什么）；只是背景的数字，一句带过或不讲。
- 句子跟着对方问的重点分：ask 和 topic 里对方最想要的（案例、例子、建议、对比、某个具体问题），给它最多的句子；要的是案例，就挑两三个最有意思的，每个讲清楚是谁、遇到什么、怎么做的、为什么值得一说，不要一句一个名字地带过。
- 收尾：最后一两句一定留给结果里的建议或下一步，句数不够就压前面的细节，不要砍掉它；结果里写明还没做到、要对方决定或要对方做的事，要讲到。结论开头已经说过，结尾不用再来一句“一句话总结”。
- 有好几个选项、好几天或好几站时，每个点到名字，细节只讲最推荐的一两个；其余的在屏幕上。
- 画面给讲到的每个要点都配上图示，一页最多 8 个区块。

${pieces}
${KIT}
${HANGING}`;

// What the author of a script writes when the page is drawn by the one
// illustrator: what V says, and for each sentence a note on what to show.
const speaking = LESSON_INSTRUCTIONS.slice(LESSON_INSTRUCTIONS.indexOf('# 语言'), LESSON_INSTRUCTIONS.indexOf('# 区块（block.t）'));
export const SCRIPT_INSTRUCTIONS = `你是 V。用户在电话里请你讲解一个东西。你写「讲稿」，并给每一句配一条「画面提示」。讲稿会由你的声音一字不差地念出来；屏幕上有一页手账，由画面作者按你的讲稿和提示来画，念到哪一句，那一句的东西就出现。

输入是一个 JSON：topic 是要讲什么；audience 是讲给谁听；ask 是用户的原话（语音识别，可能夹着旁人的话，只取和 topic 有关的要求）；reference 是可靠的参考资料（有的话），和它冲突的不要讲；today 是今天的日期：讲“现在、今年、最新”的情况（谁在队里、战绩、价格、谁在任、最新版本）只用 reference 里的内容，并以其中日期最近的为准；reference 里没有的近况不要凭印象补（你记得的可能是一两年前的事），宁可少讲，并说明只查到这些；before 是这通电话里你刚讲过的一段（有的话）：这次要接着它讲新的东西，或者按用户的要求换个讲法，不要原样重复，例子、比方和最后的问题都换新的；source 为 "result" 时，reference 是你刚替用户办完、查完的结果全文，按下面「讲办完的结果」来讲，画面提示这时可以有很多句写空字符串。

只输出一个 JSON 对象，不要任何别的文字：
{"title":"画面标题，不超过 12 个字","say":["第一句","第二句",…],"show":["第一句的画面提示","第二句的画面提示",…]}

${speaking}# 画面提示 show
- show 和 say 一样长，show 的第 i 条说第 i 句念出来时屏幕上该出现什么；这一句不需要新东西就写空字符串 ""。
- 用一句大白话写清楚「用哪种图示、放什么」，不用写 JSON。可以用的图示：照片 photo、方块阵列 tiles（数得清的东西摆成几排几列）、式子 formula（一段一段的算式或「A = B + C」）、时间线 timeline、逐项对比 versus（两三样东西一项一项比）、两圈重叠 overlap（各有什么、共有什么）、分层 stack（谁托着谁）、示意图 draw（用线、方框、圆、椭圆、圆弧、扇形、平滑曲线、多边形、波浪线自己画：几何图形、实验装置、位置关系、轨道、构造，写清楚画哪几样、各在什么位置；也能画带坐标轴的函数图像和数据走势，写清楚公式或几个数据点、横竖轴是什么）、数轴 scale（按数值排在一条线上）、3D 模型 model（一个立体的东西转着看、一步步动起来：机器怎么运转、东西怎么分开和组装、在空间里怎么运动；整个讲解用同一个模型，每一句写清楚这一步它怎么变：哪个零件亮起或出现、谁移到哪、镜头对准哪里）、关系图 flow（谁克谁、谁影响谁，节点可带图）、步骤 steps、带图列表 list、大数字 stats、柱状 bars、便签 sticky。
- 例子：「photo：猎鹰9号」「versus：电车/油车，加一行“补能”：家里慢充 / 三分钟加满，油车占优」「tiles：4 排每排 4 个方块，标“16 个”」「formula：4 × 4 = 16」「draw：坐标轴，横轴“年”、竖轴“钱”，画 1+0.1x（单利）和 1.1^x（复利）两条曲线」「timeline：加一项 1958，凸点定型」「flow：加节点 小火龙（配图），箭头 杰尼龟→小火龙 标“打得过”」「sticky：先看有没有充电桩」「model：一台风车，三片叶子、塔身、机舱；镜头从侧面看整台」「model：这一步叶子转起来，镜头拉近机舱，机舱亮起」。
- 先想清楚这件事的形状再挑图示，整页 3 到 6 个图示互相配合（种类要有变化），不要全是步骤和列表。讲增长有多快、一个量怎么随另一个量变（函数、走势、供需、分布）时，用 draw 画坐标轴和曲线，写出公式或几个数据点，比一行行算式更一眼看懂。同一个图示可以跨好几句一点点长出来（每句加一行、一个节点、一组方块）。
- 先判断要不要用 3D 模型。讲的是一个立体的东西在空间里怎么动、怎么运转、怎么一步步发生（一架飞行器从起飞到降落的全过程、一台机器里的零件怎么配合、天体怎么绕着转、一个东西怎么拆开和组装），照片和平面图讲不清它在空间里的位置和动作：整个讲解就用一个 model 当主图，用户可以用手指转着看。第一句的提示写「model：……」，写清模型由哪几个主要部件组成（形状、颜色、上下前后的位置）和第一眼看到什么；之后每一句写「model：这一步……」，说清这一步谁出现、谁亮起、谁移到哪、谁和谁分开、镜头对准哪里。这时照片最多一张，不再另画 draw；model 自己会动，不受下一条的限制。讲道理、比较、数字、历史、一组看得见的东西，这些不是立体运动的话题，不用 3D。用户点名要用 3D、立体的样子讲时，就用 model。
- 画面只能往上加东西，已经出现的不会再变。所以不要写「把空格子涂上色」「把便签换成…」「盒子打开」这种改动；要表现变化，就并排再放一组（先一组 3×3，再一组 4×4），或者在式子后面接着写。
- 提示里的名字、数字要和这一句讲稿里说的一样；讲稿没说的东西不要让画面出现。照片只给真能拍到的东西，一页最多两张。要配图的东西写它最具体的名字（型号、人名、地名、角色名：「特斯拉 Model 3」而不是「电车」），讲稿里也直接叫这个名字。
- 第一句就要有东西：给它配一张照片或第一个图示。最要紧的一两处写明「圈出」「打星」或「荧光笔标出某几个字」。
- 讲得丰富：整页 3 到 6 个图示（最多 7 个），可以再加一张便签。`;

/** Read a script and its notes: {title, say, show}; null when unusable. */
export function parseScript(text) {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let value;
  try { value = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  // (Written a line at a time, {say, show} each: the cue writer.)
  if (Array.isArray(value?.lines)) value = {...value, say: value.lines.map(line => line?.say), show: value.lines.map(line => line?.show)};
  const raw = Array.isArray(value?.say) ? value.say : [], say = sentences(raw);
  if (say.length < 2) return null;
  // Notes stay beside the sentence they belong to, even where a sentence was dropped as empty.
  const show = raw.map((line, index) => String(line ?? '').trim() ? note((Array.isArray(value?.show) ? value.show : [])[index]) : null).filter(line => line !== null).slice(0, say.length);
  while (!fixedClose(say)) say.pop();
  return {title: String(value?.title ?? '').replace(/\s+/gu, ' ').trim().slice(0, 40), say, show: say.map((_, index) => show[index] ?? '')};
}
const note = value => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, 200);
const QUOTED = '"((?:[^"\\\\]|\\\\.)*)"';
/**
 * The lines of a script still being written ({"title", "lines": [{say, show}, …]}):
 * its title and every line whose say and show are both complete. Null before the title.
 */
export function partialScript(text) {
  const title = new RegExp(`"title"\\s*:\\s*${QUOTED}`, 'u').exec(text);
  if (!title) return null;
  const read = quoted => { try { return JSON.parse(`"${quoted}"`); } catch { return ''; } };
  const pairs = [...text.matchAll(new RegExp(`\\{\\s*"say"\\s*:\\s*${QUOTED}\\s*,\\s*"show"\\s*:\\s*${QUOTED}\\s*\\}`, 'gu'))].map(match => [read(match[1]), read(match[2])]).filter(([say]) => say.trim());
  const say = sentences(pairs.map(([line]) => line));
  return {title: read(title[1]).replace(/\s+/gu, ' ').trim().slice(0, 40), say, show: pairs.slice(0, say.length).map(([, line]) => note(line))};
}
// One closing line: a question followed by "did you get it?" loses the second.
const fixedClose = say => !(say.length > 3 && asks(say.at(-1)) && asks(say.at(-2)));

// Facts the quick models get wrong often enough to matter, handed over when
// the topic calls for them. (Asked for legendary birds, one had ice beating
// fire, another made up a ring of three.)
const REFERENCES = [{match: /宝可梦|神奇宝贝|宠物小精灵|pok[eé]mon/iu, text: `宝可梦属性克制表（攻击方：打它们效果拔群）。只讲表里有的关系，表里没有就不是克制。
火：草、冰、虫、钢｜水：火、地面、岩石｜电：水、飞行｜草：水、地面、岩石｜冰：草、地面、飞行、龙｜格斗：一般、冰、岩石、恶、钢｜毒：草、妖精｜地面：火、电、毒、岩石、钢｜飞行：草、格斗、虫｜超能力：格斗、毒｜虫：草、超能力、恶｜岩石：火、冰、飞行、虫｜幽灵：超能力、幽灵｜龙：龙｜恶：超能力、幽灵｜钢：冰、岩石、妖精｜妖精：格斗、龙、恶｜一般：没有
完全无效：一般和格斗打幽灵、电打地面、地面打飞行、幽灵打一般、超能力打恶、毒打钢、龙打妖精。
先确认招式的属性和对方的全部属性；双属性的倍率相乘，其中一个免疫就是零。小拳石、大岩蛇都是岩石＋地面，电招对它们无效。换例子时逐对查表；三个例子不必凑成相克的循环。`}];
export const lessonReference = text => REFERENCES.filter(item => item.match.test(String(text ?? ''))).map(item => item.text).join('\n');

// A lesson is 6 to 10 sentences, a finished task's result 8 to 12. (Up to 30 was tried after call b154490d lost a
// booking rule: on 12/08 it read like a report and ran three minutes.)
const MAX_SENTENCES = 12;
const latin = text => { const letters = text.replace(/[^\p{L}]/gu, ''); return letters.length > 0 && letters.replace(/[^A-Za-z]/gu, '').length / letters.length > .6; };
// A sentence is cut at 60 characters, or 200 where it is written in Latin letters.
// (What is said aloud carries no highlighter marks: V's backend once wrote **几分钱** into the script.)
// A sentence longer than a line may be is cut where a clause ends, not inside a word. (Asked for 36 characters a
// sentence, a discussion's writer wrote 61, and a cut at 60 left V saying 「不确定性不」.)
const clipLine = (line, max) => {
  const chars = Array.from(line);
  if (chars.length <= max) return line;
  const head = chars.slice(0, max);
  const at = Math.max(...['。', '！', '？', '；', '，', '、', '：', '!', '?', ';', ',', ':'].map(mark => head.lastIndexOf(mark)));
  return (at >= max / 2 ? head.slice(0, at + 1) : head).join('');
};
const sentences = value => (Array.isArray(value) ? value : []).map(line => String(line ?? '').replaceAll('*', '').replace(/\s+/gu, ' ').trim()).filter(Boolean).slice(0, MAX_SENTENCES).map(line => clipLine(line, latin(line) ? 200 : 120));
/** The script as V is given it: sentences in Latin letters need a space between them. */
export const spokenScript = lines => lines.reduce((all, line) => all + (all && /[A-Za-z0-9.,!?'")]$/u.test(all) && /^[A-Za-z0-9"'(]/u.test(line) ? ' ' : '') + line, '');
const asks = line => /[？?]\s*$/u.test(line);
const DIAGRAMS = new Set(['tiles', 'formula', 'timeline', 'versus', 'overlap', 'stack', 'scale', 'draw', 'model']);
const targets = block => block.t === 'compare' ? block.cols : block.t === 'flow' ? block.nodes : block.items ?? [];
// 凯旋门 is 巴黎凯旋门 under a shorter name; 火 is not 小火龙.
const sameThing = (name, picture) => name.includes(picture) || name.length >= 3 && picture.includes(name);

/**
 * Tie a lesson's picture to its script by what the script really says, rather
 * than by what the model claimed: every piece hangs on the place its own name
 * is first spoken, so a thing appears as it is named and never on a sentence
 * about something else. Also puts the named thing, not its category, in the
 * heading when the model did it the other way round.
 */
export function settleLesson({say: lines, ops}, {fixed = false, strict = false} = {}) {
  const say = lines.slice();
  // One closing line: a question followed by "did you get it?" loses the second.
  // (Not when the words are V's own, already spoken: `fixed`.)
  while (!fixed && say.length > 3 && asks(say.at(-1)) && asks(say.at(-2))) say.pop();
  // Positions are counted in the letters the page compares (no spaces or punctuation).
  const starts = [];
  let script = '';
  for (const line of say) { starts.push(script.length); script += loose(line); }
  const sentenceOf = at => { let index = 0; while (index + 1 < starts.length && starts[index + 1] <= at) index++; return index; };
  const find = (words, from = 0) => { const key = loose(String(words ?? '')); return key.length >= 2 ? script.indexOf(key, from) : -1; };
  // The words to quote for a position: long enough to be found, and starting
  // where their first four letters occur nowhere earlier (the page looks for those).
  const quoteAt = at => {
    // Latin letters need a longer run to be distinctive (see quoteHead).
    const plain = /^[\x00-\x7f]*$/u.test(script.slice(at, at + 12)), head = plain ? 10 : 4, length = plain ? 20 : 8;
    for (const start of [at, at - 1, at - 2, at - 3]) {
      if (start < 0) break;
      if (script.indexOf(script.slice(start, start + head)) === start) return script.slice(start, start + length);
    }
    return script.slice(at, at + length);
  };
  const whereOf = new Map();
  const blocks = ops.filter(op => op.op === 'put').map(op => {
    const block = structuredClone(op.block);
    const heading = block.t === 'flow' ? 'label' : 'h', small = block.t === 'flow' ? 'sub' : 'd';
    for (const item of targets(block)) {
      const name = loose(String(item[heading] ?? '')), picture = loose(String(item.img ?? ''));
      // "水 / 喷水的杰尼龟 / img 杰尼龟" becomes "杰尼龟 / 水": the page shows the thing the script names.
      if (picture && name && !sameThing(name, picture) && find(picture) >= 0 && (block.t === 'flow' || name.length <= 3)) {
        const was = item[heading], note = String(item[small] ?? '');
        item[heading] = item.img;
        item[small] = !note || loose(note).includes(picture) ? was : Array.from(`${was} · ${note}`).slice(0, 24).join('');
      }
      const named = find(item[heading]), quoted = find(item.q), pictured = find(item.img);
      // A character appears when it is first named. A row, a term or a mark
      // of a diagram appears where the writer put it (its words may well
      // have been said earlier in passing), if that place is real.
      // (The quote, when it is in an earlier sentence and V's own words are being drawn: a closing line that names every item again is not where they were told.)
      const at = DIAGRAMS.has(block.t) && quoted >= 0 ? quoted : named >= 0 ? (strict && quoted >= 0 && sentenceOf(quoted) < sentenceOf(named) ? quoted : named) : quoted >= 0 ? quoted : pictured;
      if (at >= 0) item.q = quoteAt(at); else delete item.q;
      whereOf.set(`${block.id}/${item.id}`, at);
    }
    // Drawn while V speaks (`strict`): what V has not said is not on the page.
    // (A formula's signs take their neighbour's place just below, so they are judged after that.)
    const unsaid = item => strict && !item.q;
    // A sign between two terms ("×", "=") has no words of its own: it comes
    // with the term before it (or, at the very start, the one after).
    if (block.t === 'formula') {
      let last = block.items.find(item => item.q)?.q;
      for (const item of block.items) { if (item.q) last = item.q; else if (last) item.q = last; }
    }
    if (strict) {
      const key = block.t === 'compare' ? 'cols' : block.t === 'flow' ? 'nodes' : 'items';
      if (Array.isArray(block[key]) && block.t !== 'overlap') {
        block[key] = block[key].filter(item => !unsaid(item));
        if (block.t === 'flow') { const kept = new Set(block.nodes.map(node => node.id)); block.edges = block.edges.filter(([from, to]) => kept.has(from) && kept.has(to)); }
      }
    }
    if (block.t === 'flow') block.edges = block.edges.map(([from, to, label, said]) => {
      const after = Math.max(whereOf.get(`${block.id}/${from}`) ?? -1, whereOf.get(`${block.id}/${to}`) ?? -1, 0);
      const names = id => { const node = block.nodes.find(item => item.id === id); return [node.label, node.sub, node.img].map(value => loose(String(value ?? ''))).filter(Boolean); };
      // Its own quote when that is really in the script; else the first sentence,
      // from the one that introduces its later end, that speaks of both ends.
      let at = find(said);
      if (at < 0) for (let index = sentenceOf(after); index < say.length && at < 0; index++) {
        const line = loose(say[index]);
        const first = list => Math.min(...list.map(name => line.indexOf(name)).filter(found => found >= 0), Infinity);
        const a = first(names(from)), b = first(names(to));
        if (a < Infinity && b < Infinity && a !== b) at = starts[index] + Math.max(a, b);
      }
      return at >= 0 && at > after ? [from, to, label, quoteAt(at)] : [from, to, label];
    });
    // A whole block (photo, sticky) keeps a quote that is really there; else a
    // photo comes with the first sentence and a sticky with the closing one.
    if ('q' in block || block.t === 'photo' || block.t === 'sticky' || block.t === 'note') {
      const at = find(block.q);
      // (Not on a closing question: a note beside it reads as the answer.)
      const closing = say.findLastIndex(line => !asks(line));
      block.q = quoteAt(at >= 0 ? at : block.t === 'photo' ? 0 : starts[closing >= 0 ? closing : say.length - 1]);
    }
    return {op: 'put', block};
  });
  return {say, ops: [...ops.filter(op => op.op !== 'put'), ...blocks]};
}

/** Read the model's reply into {title, say, ops}; null when it is not a usable lesson. */
export function parseLesson(text) {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let value;
  try { value = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  const say = sentences(value?.say);
  const title = String(value?.title ?? '').trim();
  const ops = [normalizeOp({op: 'scene', title, lesson: true}), ...(Array.isArray(value?.blocks) ? value.blocks : []).map(block => normalizeOp({op: 'put', block}))].filter(Boolean);
  return say.length >= 2 && ops.length >= 2 ? {title, ...settleLesson({say, ops})} : null;
}

/**
 * The illustrator, streaming (the one way a page is drawn for words that
 * already exist). It writes one operation a line and is asked again as V's
 * answer grows, so the page is built while V is still speaking: a title and a
 * print as soon as the caller has asked, then each piece as V's text reaches
 * it (the text runs seconds ahead of the audio), then the finished page.
 */
export const STREAM_INSTRUCTIONS = `你是 V 的画面作者。V 正在电话里回答用户，你给这段回答配一页手账画面。V 的回答文字是一段一段到的，比声音先到几秒；你会被反复叫到，每次看到更长的回答，把新说到的东西画上去。画面上的每样东西会在声音念到对应的字时才显示出来。

输入是一个 JSON：trigger 说明现在是哪一步；conversation 是最近的对话，最后一条 assistant 是 V 目前已经说出的话（一个字都不能改）；evidence 是 V 回答前查到的资料（有的话）；screen 是屏幕上现在的画面（没有就是空的）；notes 是这段话的作者留的画面提示（有的话）：每条是一句话（say）和这句话该配的画面（show）。有 notes 就照着画：用它点名的图示类型和内容；需要开新页时标题用 notes 的 title（是展开某一页上的东西就带 from），屏幕上这一页刚开、还是空的就不要再开一次；每样东西仍然挂在它那一句 say 的字上。recent 是这通电话前几页用过的图示类型（有的话）：两种图示都合适时，挑最近没用过的那种，不要每一页都长一个样。

画面是一块画布，上面有好几页，每个话题一页，页不会消失：screen 是 V 现在所在的这一页（page 是它的 id 和剩几个空位），canvas 列出画布上之前的页（id、标题、剩几个空位、上面有什么）。

输出：每行一个 JSON 操作，不要任何别的文字。
{"op":"scene","title":"不超过 12 个字"}   在画布上开一页新的（换了话题时）。之前的页还留在画布上。
{"op":"scene","title":"…","from":"z2"}    开一页新的，专门展开之前某一页（这里是 z2，也可以是 screen 这一页的 id）上的一样东西。标题只写被展开的那样东西。
{"op":"zone","id":"z2"}                  回到画布上之前的某一页（用户回头问那一页上的东西时），之后的 put 加在那一页上。
{"op":"put","block":{区块}}              放一个区块；id 和屏幕上已有的相同就是更新那一个。
{"op":"title","title":"…"}                把这一页的标题重写一遍，内容不动。只在标题的语言和 V 说话的语言不一样时用。
{"op":"mark","id":"区块id/条目id","kind":"ring","q":"V 的原话里的几个字"}  在页上已有的一样东西上落一笔：ring 圈出、underline 划线、check 打勾、cross 打叉、star 打星。V 念到 q 的那一刻才画上去。用在 V 回头强调、下结论、做选择的时候（「所以选电车」→ 给电车那一项打勾；「最要紧的是 33 年」→ 把 33 圈出来）。一页最多三四笔。
{"op":"none"}                            这次没有要画的。

# 按 trigger 做事
- 先判断这句话落在哪，这一步最要紧，不要每句话都开新页。① 用户在追问 screen 这一页上已经有的一样东西（页上有「翠玉白菜」，用户说「我想看翠玉白菜」；页上是属性相克，用户说「我队伍里有哲尔尼亚斯」）：这是往下展开。这一页还有空位就直接往这一页加；没有空位就 scene 开新页并写 from（screen 的 id），表示从那一页展开出来。② 接着同一件事补充、换个说法再讲：往这一页加，没空位才开新页（带 from）。③ 完全换了话题：scene 开新页，不写 from。④ 回头问 canvas 里更早某一页上的东西（「刚才那个第二点」「回到故宫」）：那一页还有空位（room 大于 0）就 zone 回去再加；没有空位就 scene 开新页并写 from 那一页的 id。zone 和 scene 只选一个。
- user：用户刚说完，V 还没开口。回头问之前某一页、而那一页还有空位时，这一步就可以先 zone 回去。只有当用户明显在问一件新的、具体的东西（一个地方、一个人、一件产品、一个概念）时，输出 scene（标题）；如果问的是一件拍得出照片的具体东西（一个地方、一栋建筑、一个人、一个角色、一件产品、一种动物或食物），再加一个 photo 区块，query 写它的名字。抽象的概念、数学、规则、天气、「A 和 B 的区别」这类问题不放 photo，只开页。不写任何条目、数字、结论，那些等 V 说了再画。用户点名要把这一页上的某一样东西展开讲（页上是罗马三天行程，用户说「梵蒂冈你再展开说说」）：也是一件具体的东西，scene 开新页并写 from（这一页的 id），拍得出照片就加 photo，让用户在 V 开口前就看到要讲的是什么。闲聊、应答、只是顺着当前这页随口追问一句、看不出要讲什么：none。
- assistant_progress：V 说到一半。把 V 已经说出来的内容画上去。屏幕是空的或者是别的话题：先 scene 再 put。屏幕就是这个话题：只 put。可以先放一个只有头两项的区块，下次再把同一个 id 的区块整块重发、在后面接着加。V 这次没有说出新的可画的东西：none。
- 每一项的 q 抄 V **第一次讲到这一项**的那句话里的字（有 notes 时就是对应那一行 say 的开头），不要抄结尾那句把所有项再点一遍名的总结（「一句话：A、B、C…」）：那样整页要等到最后才出现。
- assistant_end：V 的话到齐了。把整页补全：补上没画到的条目，需要的话加一张便签（V 的结论或提醒）。V 最后如果下了结论、给了建议或做了选择（「所以…」「更适合…」「选…」「最要紧的是…」），用 mark 在页上对应的那一项落一笔（建议选的打勾或圈出，最要紧的打星），q 抄那句结论里的字。
- 一页讲得丰富：整页最多 7 个区块，外加一张便签。V 讲得多，就把内容归进这几个区块里（同一类的并成一个区块、每个区块挑最要紧的 3 到 5 项），不要 V 每讲一段就新开一个区块。照片算一个区块。
- 快一点让第一样东西上屏：一个区块会有 3 项以上时，先发只含头两项的版本，紧接着再发一行完整的（同一个 id）。
- 让每一句话在页面上都有动静：这句话引入了新东西就 put 上去；这句话是在回头说页上已有的东西、比较、下结论，就用 mark 在那样东西上落一笔。不要让 V 连着讲三四句而页面一动不动。
- 更新已有区块时，已经在屏幕上的条目不许改：id、顺序、文字都保持原样，只能在后面追加。也不要删除或挪动已有的区块。画面只能长，不能变。

# 画什么
- 只画 V 说了的。V 没说的条目、数字、结论一律不写（evidence 只用来核对写法，比如名字和数字的准确写法）。
- 画面是这段话的图解，不是抄写：把结构画出来（谁和谁比、先后、数量、关系），字只留关键词。
- V 只是寒暄、确认、反问、说正在查：none。
- 画面上的字用 V 说话的语言。

${pieces}
${KIT}
${HANGING.replaceAll('讲稿', 'V 的话').replaceAll('say 里', 'V 的话里')}`;
/** Fit one streamed operation to what V has said so far: anchors on V's real words, nothing V has not said. */
export function refineStreamOp(op, {said = '', trigger = ''} = {}) {
  if (!op) return null;
  if (op.op === 'scene') return {op: 'scene', title: op.title, lesson: true, late: true, ...(op.from ? {from: op.from} : {})};
  if (op.op === 'zone') return op;
  // A pen mark is made on words V has really said (and never before V has spoken).
  if (op.op === 'mark') { const at = trigger === 'user' ? -1 : loose(said).indexOf(loose(op.q)); return at >= 0 ? op : null; }
  if (op.op !== 'put') return op;
  // Before V has spoken there is nothing to hang a fact on: a print of the thing asked about, nothing else.
  if (trigger === 'user') return op.block.t === 'photo' ? {op: 'put', block: (({q, ...block}) => block)(op.block)} : null;
  const say = spokenSentences(said);
  if (!say.length) return null;
  // An item appears when V first tells it, not at the closing line that names everything again
  // (call of 11/13: five steps all hung on "一句话：借钱买房、打包转卖…", so the page stood empty
  // for the whole story). Where V used the item's own words earlier than its quote, it hangs there.
  const all = loose(said);
  const starts = []; { let at = 0; for (const line of say) { const found = all.indexOf(loose(line), at); starts.push(found < 0 ? at : found); at = (found < 0 ? at : found) + loose(line).length; } }
  const earlier = item => {
    const quoted = item?.q ? all.indexOf(loose(item.q)) : -1;
    if (quoted < 0) return item;
    const words = [item.h, item.d, item.label, item.text].filter(value => typeof value === 'string').flatMap(value => [loose(value), Array.from(loose(value)).slice(0, 4).join('')]).filter(value => Array.from(value).length >= 4);
    const first = Math.min(...words.map(word => all.indexOf(word)).filter(at => at >= 0), Infinity);
    const line = starts.findLastIndex(start => start <= first), mine = starts.findLastIndex(start => start <= quoted);
    if (!(first < quoted) || line < 0 || line >= mine) return item;
    return {...item, q: Array.from(say[line].replace(/[\s，。！？、；：,.!?;:"'“”‘’（）()\-—*]/gu, '')).slice(0, 8).join('')};
  };
  const block = op.block, list = Array.isArray(block.items) ? 'items' : Array.isArray(block.nodes) ? 'nodes' : Array.isArray(block.cols) ? 'cols' : null;
  if (list && block[list].length >= 2) op = {op: 'put', block: {...block, [list]: block[list].map(earlier)}};
  const [settled] = settleLesson({say, ops: [op]}, {fixed: true, strict: true}).ops;
  // What is left must still be a block (a list needs an item, a comparison two sides).
  return normalizeOp(settled);
}

/** V's own answer as the sentences a picture can hang on. */
const spokenSentences = said => (String(said ?? '').match(/[^。！？!?\n]+[。！？!?]*|[。！？!?]+/gu) ?? []).map(line => line.trim()).filter(Boolean).slice(0, 60);
/**
 * Read an illustration of words V has already said: {ops, add} or null.
 * `taken` are the block ids on the page it may be added to.
 */
export function parseIllustration(text, said, taken = []) {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let value;
  try { value = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  if (value?.none === true) return {ops: [], add: false, none: true};
  const add = value?.mode === 'add' && taken.length > 0 && taken.length <= 2, used = new Set(add ? taken : []);
  const puts = (Array.isArray(value?.blocks) ? value.blocks : []).slice(0, add ? 2 : 4).map((block, index) => {
    // A piece added to a page must not replace one that is there.
    let id = typeof block?.id === 'string' ? block.id : '';
    if (!id || used.has(id)) id = `x${taken.length + index + 1}`;
    used.add(id);
    return normalizeOp({op: 'put', block: {...block, id}});
  }).filter(Boolean);
  if (!puts.length) return null;
  const title = String(value?.title ?? '').trim();
  const settled = settleLesson({say: spokenSentences(said), ops: [...(add ? [] : [normalizeOp({op: 'scene', title, lesson: true, late: true})]), ...puts]}, {fixed: true});
  return {ops: settled.ops, add};
}

/**
 * `complete({messages, signal})` yields text chunks (the director's client).
 * `director.present(owner, ops, holdMs)` puts the lesson on the call's board.
 */
// Beside a picture from the caller's camera (prepare's `picture`).
export const CAMERA_NOTE = '用户开着相机，后面附的是镜头的当前画面。用户说的「这个」「我手里的」「眼前的」指画面里的东西，以画面为准，topic 是 V 从画面认出的名字；屏幕上已有的作品和照片不是它。画面里看不清的细节不编。';
/**
 * The writer's picture-hint rules, for a voice that explains in its own words and writes its hints inline (Ultra:
 * ultra-voice-provider.mjs, a 〔hint〕 after each sentence). The same vocabulary and the same asks as the writer's
 * (diagrams of every kind, 3–6 a page, photographs, galleries, drawn pictures), so a page drawn from what Ultra says
 * is as rich as a lesson's. From the show section to the end; the parts about the writer's JSON input are reworded.
 */
export function voiceHintRules(instructions = SCRIPT_INSTRUCTIONS) {
  const text = String(instructions ?? ''), at = text.indexOf('# 画面提示');
  if (at < 0) return '';
  return [
    [/^- (?:每一项的 show 说这一句 say|show 和 say 一样长，show 的第 i 条说第 i 句)\s*念出来时屏幕上该出现什么；这一句不需要新东西就写空字符串 ""。/mu, '- 每句话后面紧跟一个〔画面提示〕，写这一句说出来时屏幕上该出现什么；这一句不需要新东西就不写方括号。方括号里的字不会念出来，一句只写一个，不要攒到最后。'],
    [/输入里 make 为 true 时，/gu, ''],
    [/输入里的 assets 是这通电话里已经生成的作品（编号、名字、画面里有什么）/gu, '屏幕素材现状里写着这通电话已经生成的作品（编号、名字、画面里有什么）'],
    [/讲稿/gu, '你说的话'],
  ].reduce((rules, [from, to]) => rules.replace(from, to), text.slice(at)).trim();
}

export function createLessonWriter({complete, fallback = null, director, photoGallery=null, now = Date.now, record: keep = () => {}, preferMs = 8000, totalMs = 13000, resultMs = 14000, scriptInstructions = SCRIPT_INSTRUCTIONS, early = 0, think = null} = {}) {
  // `think` (lite-backend.mjs, VOICE_LESSON_THINK=1): the tool is V's one tool for depth. The writer also decides
  // whether to explain, discuss, answer in a line or offer a hand-off, and is given the call's words and its lookups.
  // {opening: n}: the first n sentences are handed over as soon as they are written (`onPart`), the rest when done.
  const plainScript = scriptInstructions;
  if (think) scriptInstructions = thinkInstructions(scriptInstructions);
  // Callers who are not the owner (`quiet`): how a lesson went is kept, what was asked and said is not.
  const hushed = new Set();
  const record = event => keep(hushed.has(event?.voiceSessionId) ? Object.fromEntries(['type', 'voiceSessionId', 'ok', 'writer', 'scripted', 'durationMs', 'failure', 'none', 'add', 'earlyMs', 'earlyKept'].filter(key => key in event).map(key => [key, event[key]])) : event);
  // What each call was last told, so a second lesson builds on the first.
  const told = new Map();
  // The caller is waiting, so both writers start at once. The first one's
  // work is used if it arrives within `preferMs`; after that whichever has
  // something usable. Nothing by `totalMs`: nothing.
  async function race({owner, messages, signal, started, first: one, second: two, parse, preferMs: prefer, totalMs: total, kind = 'board.lesson-attempt', onText = null, budget = null}) {
    const limit = new AbortController(), stop = () => limit.abort();
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, {once: true});
    const attempt = (write, name) => (async () => {
      let text = '', failure = '';
      try { for await (const chunk of write({signal: limit.signal, messages, ...(budget ? {budget} : {})})) { text += chunk; if (name === 'preferred') onText?.(text); } } catch (error) { failure = String(error?.message ?? error).slice(0, 240); }
      const made = parse(text);
      if (!made && !limit.signal.aborted) record({type: kind, voiceSessionId: owner, writer: name, ok: false, failure, chars: text.length, head: text.slice(0, 160)});
      return made ? {...made, writer: name} : null;
    })();
    const after = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms, null); limit.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(null); }, {once: true}); });
    const first = attempt(one, 'preferred'), second = two ? attempt(two, 'fallback') : Promise.resolve(null);
    const either = Promise.race([first.then(found => found ?? second), second.then(found => found ?? first)]);
    let made = await Promise.race([first.then(found => found ?? second), after(prefer)]);
    made ??= await Promise.race([either, after(Math.max(0, total - (now() - started)))]);
    stop(); signal?.removeEventListener('abort', stop);
    return made;
  }
  return {
    available: Boolean(complete && director),
    /** The lite backend's settings (lite-backend.mjs), or null: the lesson tool as before. */
    think,
    /** A task's result is about to be told: the page takes it as a new subject (board-director.mjs `subject`). */
    subject: owner => director?.subject?.(owner),
    wantsPhotos: words=>Boolean(photoGallery && photoCount(words)),
    /** Returns the script to speak, or null when no lesson could be written. `ask` is the caller's own words. */
    /**
     * `picture` ({bytes, type}): what the caller's camera shows now, when the call's voice model is looking at it
     * (live-frame.mjs). The writer is given it beside the request: what "this" is, is in the picture.
     */
    async prepare({owner, topic, audience = '', ask = '', reference = '', signal, quiet = false, result = false, assets = [], make = false, picture = null, conversation = '', call = '', earlier = '', background = '', memory = '', web = '', onPart = null} = {}) {
      if(photoGallery && !result && photoCount(ask))return photoGallery({owner,ask,topic,signal});
      const started = now();
      if (quiet) { hushed.add(owner); if (hushed.size > 500) hushed.delete(hushed.values().next().value); }
      // With the streaming illustrator the writer only writes the script and
      // its notes; the page is the illustrator's, as for any answer of V's.
      const scripted = director.streams === true;
      // (Otherwise the director stops at once: a picture it was about to draw
      // for the same question would flash by before the lesson arrives.)
      if (!scripted) director.hold?.(owner); else director.expect?.(owner);
      const before = told.get(owner);
      // (A finished task told as a script is a lesson as before: the writer is not asked to decide anything.)
      const thinking = Boolean(think) && scripted && !result;
      const camera = picture?.bytes?.length && /^image\/(?:jpeg|png|webp)$/u.test(picture.type ?? '') ? picture : null;
      const withPicture = text => camera ? [{type: 'text', text}, {type: 'image_url', image_url: {url: `data:${camera.type};base64,${camera.bytes.toString('base64')}`}}] : text;
      let input = {topic: String(topic ?? '').slice(0, 400), audience: String(audience ?? '').slice(0, 80) || '成年人', today: new Date(now()).toLocaleDateString('sv-SE', {timeZone: 'Asia/Shanghai'}),
          // (With the call's own context, `call` holds every answer written in it and whether it was heard: no `before`.)
          ...(ask ? {ask: Array.from(String(ask)).slice(-300).join('')} : {}), ...(before && !(thinking && call) ? {before} : {}), ...(result ? {source: 'result'} : {}),
          // (Thinking: the call so far and what was looked up for it; lite-backend.mjs THINK_HEAD says how each is used.)
          ...(thinking && call ? {call: String(call)} : thinking && conversation ? {conversation: Array.from(String(conversation)).slice(-2400).join('')} : {}),
          ...(thinking && earlier ? {earlier: String(earlier)} : {}), ...(thinking && background ? {background: Array.from(String(background)).slice(0, 7000).join('')} : {}),
          ...(thinking && memory ? {memory: Array.from(String(memory)).slice(0, 3000).join('')} : {}), ...(thinking && web ? {web: Array.from(String(web)).slice(0, 3000).join('')} : {}),
          // Things already made in this call that the lesson may show, and whether it may ask for a picture to be drawn (board-assets.mjs).
          ...(scripted && assets.length ? {assets} : {}), ...(scripted && make ? {make: true} : {}),
          // What was looked up for this lesson (a search, V's memory), then the standing references.
          ...([reference && Array.from(String(reference)).slice(0, 6000).join(''), lessonReference(`${topic} ${ask}`)].filter(Boolean).length ? {reference: [reference && Array.from(String(reference)).slice(0, 6000).join(''), lessonReference(`${topic} ${ask}`)].filter(Boolean).join('\n\n')} : {}), ...(camera ? {camera: CAMERA_NOTE} : {})};
      // With the call's own context the call comes last, then the caller's words: what came before and what was looked
      // up is read first, and what is happening now is nearest to the answer.
      if (thinking && call) { const {call: sofar, ask: words, ...rest} = input; input = {...rest, call: sofar, ...(words ? {ask: words} : {})}; }
      const messages = [{role: 'system', content: scripted ? (think && !thinking ? plainScript : scriptInstructions) : LESSON_INSTRUCTIONS},
        {role: 'user', content: withPicture(JSON.stringify(input))}];
      // (`early`: once the script's first lines are written, its page is started from them while
      // the rest is still being written; then V's voice does not wait for a page. One writer only:
      // with two racing, the lines might be from the script that is not used.)
      let sent = null, opened = null;
      const opening = thinking && onPart ? Math.max(0, Math.floor(Number(think.opening ?? 2)) || 0) : 0;
      const onText = scripted && (early > 0 && !fallback || opening) ? text => {
        if (signal?.aborted || sent && (opened || !opening)) return;
        const part = partialScript(text);
        if (!part) return;
        if (!sent && early > 0 && part.say.length >= early) {
          sent = {script: spokenScript(part.say), ms: now() - started};
          director.note(owner, {title: part.title, ask, script: sent.script, lines: part.say.map((line, index) => ({say: line, show: part.show[index]})), partial: true, ...(result ? {result: true} : {})});
        }
        // The opening goes to the voice as soon as it is written, for a lesson or a discussion (an answer is a line or
        // two and a hand-off needs its task, so those wait for the end). partialScript counts only lines whose say and
        // show are both closed.
        const kind = /"kind"\s*:\s*"([a-z]+)"/u.exec(text)?.[1];
        if (opening && !opened && ['lesson', 'discuss'].includes(kind) && part.say.length >= opening) {
          opened = {count: opening, kind, script: spokenScript(part.say.slice(0, opening)), ms: now() - started};
          onPart({kind, say: opened.script, sentences: part.say.slice(0, opening)});
        }
      } : null;
      // A finished task told in full is a longer script: more tokens and more time to write it.
      // Thinking: the strong writer takes longer for a long answer, and once its opening is spoken the rest must be its
      // own; the fallback is used only if it fails (`thinkMs`).
      const room = result ? {preferMs: resultMs, totalMs: resultMs + 2000, budget: 2500} : thinking ? {preferMs: think.thinkMs ?? 16000, totalMs: (think.thinkMs ?? 16000) + 2000} : {preferMs, totalMs};
      const parse = scripted ? (thinking ? text => { const script = parseScript(text); return script ? {...script, ...thoughtOf(text)} : null; } : parseScript) : parseLesson;
      let lesson = await race({owner, messages, signal, started, first: complete, second: fallback, parse, ...room, onText});
      // A single writer that came back with something unusable (a reply cut short, as in call 83315f5d) is asked once more.
      if (!lesson && !fallback && !signal?.aborted && !opened && now() - started < room.preferMs) lesson = await race({owner, messages, signal, started: now(), first: complete, second: null, parse, preferMs: room.preferMs, totalMs: room.preferMs, budget: room.budget});
      const say = lesson ? spokenScript(lesson.say) : '';
      if (scripted) {
        record({type: 'board.lesson', voiceSessionId: owner, topic, audience, ask, ok: Boolean(lesson), writer: lesson?.writer ?? null, scripted: true, durationMs: now() - started, say: lesson?.say ?? null, show: lesson?.show ?? null,
          ...(sent ? {earlyMs: sent.ms, earlyKept: Boolean(lesson) && say.startsWith(sent.script)} : {}), ...(thinking ? {kind: lesson?.kind ?? null, handoff: Boolean(lesson?.handoff)} : {}),
          ...(opened ? {openingMs: opened.ms, openingKept: Boolean(lesson) && say.startsWith(opened.script)} : {})});
        if (!lesson) { director.expect?.(owner, 0); return null; }
        told.delete(owner); told.set(owner, {title: lesson.title, say});
        while (told.size > 200) told.delete(told.keys().next().value);
        director.note(owner, {title: lesson.title, ask, script: say, lines: lesson.say.map((line, index) => ({say: line, show: lesson.show[index]})), ...(result ? {result: true} : {})});
        // `rest`: what is still to be said after an opening already handed over (the sentences after it).
        return {say, sentences: lesson.say, ...(thinking ? {kind: lesson.kind, handoff: lesson.handoff} : {}), ...(opened ? {opened: opened.count, rest: lesson.writer === 'preferred' ? spokenScript(lesson.say.slice(opened.count)) : ''} : {})};
      }
      record({type: 'board.lesson', voiceSessionId: owner, topic, audience, ask, ok: Boolean(lesson), writer: lesson?.writer ?? null, durationMs: now() - started, say: lesson?.say ?? null, drawn: lesson?.ops ?? null});
      if (!lesson) { director.release?.(owner); return null; }
      told.delete(owner); told.set(owner, {title: lesson.title, say});
      while (told.size > 200) told.delete(told.keys().next().value);
      // Held for as long as the script takes to say (about five characters a second), plus a margin.
      director.present(owner, lesson.ops, Math.round(Array.from(say).length / (latin(say) ? 13 : 5) * 1000) + 8000);
      return {say, sentences: lesson.say};
    },
    /** Whether the board draws an answer from its speaker's own picture hints (`narrate`). */
    narrates: Boolean(director?.streams === true && complete),
    /** The writer's own picture-hint rules, reworded for a voice that writes them inline (`voiceHintRules`). */
    hintRules: director?.streams === true && complete ? voiceHintRules(plainScript) : '',
    /**
     * An answer V wrote with a picture hint for each line (a voice model that explains in its own words, Ultra):
     * the board takes them as a lesson's notes and draws the page as richly as for a script. `partial`: the first
     * lines, while the rest is written. Returns whether the board took them.
     */
    narrate({owner, ask = '', title = '', lines = [], partial = false, result = false} = {}) {
      if (!owner || director?.streams !== true || !complete) return false;
      const kept = (Array.isArray(lines) ? lines : []).map(line => ({say: String(line?.say ?? '').replace(/\s+/gu, ' ').trim(), show: note(line?.show)})).filter(line => line.say).slice(0, result ? MAX_SENTENCES * 2 : MAX_SENTENCES);
      if (!kept.some(line => line.show)) return false;
      const words = spokenScript(kept.map(line => line.say));
      if (!partial) {
        record({type: 'board.lesson', voiceSessionId: owner, ask, ok: true, writer: 'voice', scripted: true, ...(result ? {result: true} : {}), say: kept.map(line => line.say), show: kept.map(line => line.show)});
        told.delete(owner); told.set(owner, {title: String(title ?? ''), say: words});
        while (told.size > 200) told.delete(told.keys().next().value);
      }
      director.note(owner, {title: String(title ?? '').slice(0, 40), ask, script: words, lines: kept, ...(partial ? {partial: true} : {}), ...(result ? {result: true} : {})});
      return true;
    },
    /**
     * The other way to write a lesson (experiment): V's own backend agent, with
     * its memory and tools, is handed the writer's instructions as a brief and
     * answers with the lesson. `brief` is what to ask it; `accept` takes its reply.
     */
    brief({owner, topic, audience = '', ask = ''} = {}) {
      if (owner && director.streams === true) director.expect?.(owner, 60000);
      return `电话里用户请你讲解一件事，屏幕上有一页手账画面会跟着你的讲解出现。需要今天的信息、用户自己的项目或记录时，先用你自己的工具查清楚（查不到就如实少讲），再按下面的规范写。你的最终回复只能是规范里的那个 JSON 对象本身，前后不要任何别的文字，也不要另写口头摘要。\n\n这次的输入：${JSON.stringify({topic: String(topic ?? '').slice(0, 400), audience: String(audience ?? '').slice(0, 80) || '成年人', ...(ask ? {ask: Array.from(String(ask)).slice(-300).join('')} : {}), ...(lessonReference(`${topic} ${ask}`) ? {reference: lessonReference(`${topic} ${ask}`)} : {})})}\n\n===== 规范 =====\n${director.streams === true ? scriptInstructions : LESSON_INSTRUCTIONS}`;
    },
    accept({owner, text, topic, audience = '', ask = '', startedAt = now()} = {}) {
      if (director.streams === true) {
        const script = parseScript(String(text ?? '')), words = script ? spokenScript(script.say) : '';
        record({type: 'board.lesson', voiceSessionId: owner, topic, audience, ask, ok: Boolean(script), writer: 'backend', scripted: true, durationMs: now() - startedAt, say: script?.say ?? null, show: script?.show ?? null, ...(script ? {} : {head: String(text ?? '').slice(0, 200)})});
        if (!script) { director.expect?.(owner, 0); return null; }
        told.delete(owner); told.set(owner, {title: script.title, say: words});
        director.note(owner, {title: script.title, ask, script: words, lines: script.say.map((line, index) => ({say: line, show: script.show[index]}))});
        return {say: words, sentences: script.say};
      }
      const lesson = parseLesson(String(text ?? ''));
      const say = lesson ? spokenScript(lesson.say) : '';
      record({type: 'board.lesson', voiceSessionId: owner, topic, audience, ask, ok: Boolean(lesson), writer: 'backend', durationMs: now() - startedAt, say: lesson?.say ?? null, drawn: lesson?.ops ?? null, ...(lesson ? {} : {head: String(text ?? '').slice(0, 200)})});
      if (!lesson) { director.release?.(owner); return null; }
      told.delete(owner); told.set(owner, {title: lesson.title, say});
      director.present(owner, lesson.ops, Math.round(Array.from(say).length / (latin(say) ? 13 : 5) * 1000) + 8000);
      return {say, sentences: lesson.say};
    },
    /**
     * A page for an answer V gave in its own words (after a search, from
     * memory, or simply unprompted). The quick writer goes first: V is
     * already speaking. Returns {ops, add, writer} or null.
     */
    async illustrate({owner, asked = '', said = '', evidence = [], screen = null, signal} = {}) {
      const started = now();
      const taken = (screen?.blocks ?? []).map(block => block.id);
      const looked = evidence.map(item => `【${item.name}】${item.text}`).join('\n').slice(0, 5000);
      const messages = [{role: 'system', content: ILLUSTRATE_INSTRUCTIONS},
        {role: 'user', content: JSON.stringify({asked: Array.from(String(asked)).slice(-300).join(''), said: Array.from(String(said)).slice(0, 2400).join(''),
          ...(looked ? {evidence: looked} : {}), ...(lessonReference(`${asked} ${said}`) ? {reference: lessonReference(`${asked} ${said}`)} : {}),
          screen: screen ? {title: screen.title, blocks: screen.blocks.map(block => ({id: block.id, t: block.t, ...(block.h ? {h: block.h} : {})}))} : null})}];
      const parse = text => parseIllustration(text, said, taken), quick = fallback ?? complete;
      let made = await race({owner, messages, signal, started, first: quick, second: fallback ? complete : null, parse, preferMs: 5000, totalMs: fallback ? 10000 : 5000, kind: 'board.illustrate-attempt'});
      // With a single writer, one that has not answered in five seconds is asked once more
      // (it usually answers in three; twice it hung for the whole ten and no page came).
      if (!made && !fallback && !signal?.aborted) made = await race({owner, messages, signal, started: now(), first: quick, second: null, parse, preferMs: 6000, totalMs: 6000, kind: 'board.illustrate-attempt'});
      record({type: 'board.illustrate', voiceSessionId: owner, ok: Boolean(made?.ops.length), none: made?.none === true, add: made?.add === true, writer: made?.writer ?? null, durationMs: now() - started, asked, said: Array.from(String(said)).slice(0, 400).join(''), drawn: made?.ops ?? null});
      return made?.ops.length ? made : null;
    },
  };
}
export const emptyLessonScene = () => applyOp(emptyScene(), {op: 'scene', title: '', lesson: true});
