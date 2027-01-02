import {readOnly,statusProbe} from './conversation-tools.mjs';
import {IMPROV_TOOL} from './improv-live.mjs';
import {LOCATION_TOOL} from './device-location.mjs';
import {PLACES_TOOL, ROUTE_TOOL} from './places.mjs';
import {buildLarkReadArgv,calendarReadArgs} from './lark-readonly.mjs';
import {VOICE_TASK_CONTROL_TOOL,validateVoiceTaskControl} from '../../lib/voice-task-control.mjs';
const object=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const str={type:'string'};
// A local capability of the current call only. Never goes into TOOLS, the
// backend's generic executor, or the tools of a screenless call.
export const BOARD_REQUEST={type:'function',name:'ask_board',
  description:'对已有讲解页查、改、增删、补图换图、合并重画、指圈、翻页、撤销。不改外部数据。先定用户想听什么，再把绘制交给原作者。',
  parameters:object({
    answer:{type:'string',enum:['explain','ack','silent'],description:'默认 explain 接着聊，尤其加入新对象、重新比较、讲原理。仅纯操作如改字、换图、圈选用 ack。明确不要出声才 silent。'},
    scope:{type:'string',enum:['part','related','page'],description:'只动指定区块 part，增删对象默认同步相关位置 related，重排整页 page。'},
    request:{type:'string',description:'将连着说的要求合为一句，保留目标、范围和新事实。画法交给原作者。'},
  },['request'])};
// Only a committed, purely visual change may finish without a spoken turn.
// Treat every other receipt (including malformed and failed ones) normally.
export const isVisualBoardReceipt=(name,r)=>name==='ask_board' && r?.visualOnly===true && r.changed===true &&
  typeof r.result==='string' && Boolean(r.result.trim()) && !r.error && !r.isError && !r.failed &&
  !r.cancelled && !r.ignored && !r.newLesson && r.ok!==false;
const BOARD_DELIVERY='补充半句话、要保留或恢复素材、反馈没显示也要调用，没回执不能说在改或已改。结合上下文判断。比较、追问、引入新对象都在继续讲解，即便没说“讲”，用 explain 拿到结果后直接讲新信息，详略听用户的。只动画面才简短应声一次。失败不重试不猜原因。';
const ON_BOARD='改已有页、补图、换画法、指圈或撤销必须调用 ask_board，带上页名和上文。'+BOARD_DELIVERY+'问原文照读最新页，页顶只读页顶大标题原文，缺信息再查。直播仅限明确要求开播。';
export const BOARD_FOLLOW_UP='新主题自己讲，即使用现有讲解页也不查旧页，图表随讲解画，不另做图片。用户只要哪几项就只讲这几项，不额外推算。'+ON_BOARD;
export const BOARD_LESSON_FOLLOW_UP='讲新内容、另起主题做表格、清单或流程图，一律直接调用 explain_on_board，保留形式与范围，绝不先查旧页。只说一句“好，我来讲。”，等讲稿到了再讲正文。不要预讲，不重复讲，不另做图片或卡片。'+ON_BOARD;
// The native duplex providers already have LESSON_ROUTING for the short
// preamble. Repeating a literal example can elicit that line alone.
export const NATIVE_BOARD_LESSON_FOLLOW_UP='另起主题讲解、做表或清单直接调用 explain_on_board，保留用户的形式与范围，不查旧页、不另做卡片。发起讲解后再简短应声，不要自己再讲一遍。改已有页、补图、换画法、指圈或撤销必须调用 ask_board。问当前页的标题或原文，先用 ask_board 查当前页，只照读回执，不猜旧页。带上页名和上文。'+BOARD_DELIVERY+'直播仅限明确要求开播。';
export const withBoardRequest=tool=>tool.name==='show_content'?{...tool,description:tool.description.replace('用户要求放屏幕时必须实际调用','只放独立报告卡片。编辑、重画或指向已有讲解只能用 ask_board，讲新内容按正常讲解方式')}:tool;
// A router that has no page to act on sees exactly the old tool definitions
// and instructions. The live call and the offline comparison share this gate.
export function withBoardRoute(input, active) {
  if (!input.tools.some(t=>t.name===BOARD_REQUEST.name)) return input;
  if (!active) return {...input,tools:input.tools.filter(t=>t.name!==BOARD_REQUEST.name)};
  return {...input,tools:input.tools.map(withBoardRequest),notes:[input.notes,BOARD_FOLLOW_UP].filter(Boolean).join('\n')};
}
export const TOOLS=[
 VOICE_TASK_CONTROL_TOOL,
 {type:'function',name:'read',description:'直接读取工作目录中的文件。文件名区分大小写，AGENTS.md 是指引文件；可用 offset/limit 分页。',parameters:object({path:str,offset:{type:'integer',minimum:1,maximum:100000},limit:{type:'integer',minimum:1,maximum:300}},['path'])},
 {type:'function',name:'exec',description:'短、明确的原生执行操作。command 是完整命令，timeoutSeconds 是超时秒数。简单图片和短视频可直接执行 makaron edit / video create，并查询原任务；其他长任务或用户明确要求后端模型执行时用 delegate_to_v；本工具不调用后端语言模型。返回 running/sessionId 时用 process 跟进。外部写入需用户授权。',parameters:object({command:str,timeoutSeconds:{type:'integer',minimum:1,maximum:300}},['command'])},
 {[statusProbe]:true,type:'function',name:'process',description:'跟进本通电话发起的执行会话。poll 查询，timeout 最大5000毫秒；直接创作的生成或状态查询继续跟进原 sessionId，不因等待转后台。用户明确取消时用 cancel_task。不可管理其他电话的进程。',parameters:object({action:{type:'string',enum:['poll','log']},sessionId:str,timeout:{type:'integer',minimum:1,maximum:5000}},['action','sessionId'])},
 {type:'function',name:'memory_search',[readOnly]:true,description:'查天懿的个人记忆：V 记下的人（家人、同事、朋友、客户，按名字、小名或称呼都能查）、他的公司和项目、计划和安排、偏好、以前聊过和定过的事。一两秒就回来。来电者提到你在这通电话里还不知道的人、项目或安排，先查再答，不凭印象猜；听不懂来电者说的某个叫法（听着像数字、代号或一个普通的词），也先查，不先反问。query 写被问到的名字或称呼，照来电者说的原样（转写可能把名字写成数字或同音字），再加一两个说明它是什么的词（是谁、家人、项目、进展、行程）；只写一个名字常常搜不准。没查到可以换个说法再查一次。',parameters:object({query:str,maxResults:{type:'integer',minimum:1,maximum:8}},['query'])},
 {type:'function',name:'web_search',[readOnly]:true,description:'通过 OpenClaw 搜索互联网，查询当前新闻、价格、正在办的活动和展览、口碑和公开资料。',parameters:object({query:str,count:{type:'integer',minimum:1,maximum:5}},['query'])},
 {type:'function',name:'web_fetch',description:'通过 OpenClaw 读取搜索结果的公开网页，核对原文。',parameters:object({url:str},['url'])},
 {type:'function',name:'feishu_calendar',[readOnly]:true,description:'查询天懿本人的飞书日程。默认查今天；不是微信日历。start/end 是上海时区 ISO 时间或 YYYY-MM-DD。只查询，不创建或修改。',parameters:object({start:str,end:str})},
 {type:'function',name:'lark_read',description:'在语音服务本地查询本人的飞书资料。只读白名单：calendar +agenda/+get/+search-event/+freebusy、contact +search-user、im +chat-search/+messages-search、drive +search、task +get-my-tasks。argv 是命令参数数组，不含 lark-cli；不传 --as/--format，系统固定 user/json。支持 --help 查询这些命令用法。禁止写入、发送、删除、授权或输出文件；写操作需用户明确授权后交 delegate_to_v。',parameters:object({argv:{type:'array',items:str,minItems:2,maxItems:42}},['argv'])},
 {type:'function',name:'current_time',[readOnly]:true,description:'获取当前上海时间，用于解释今天、明天和周末。',parameters:object({})},
 {type:'function',name:'show_content',description:'将已有的真实结果以完整Markdown提交到当前电话屏幕，形成可展开阅读的卡片。用户要求放屏幕时必须实际调用，不用重新检索同一结果。不能编造资料；需要调研时先delegate_to_v。只有返回shown=true才能说屏幕已显示，published只代表提交。支持Markdown中的图片和视频HTTPS链接。',parameters:object({markdown:str},['markdown'])},
 {type:'function',name:'delegate_to_v',description:'真正调用个人 V 的后端语言模型。没有合适直接工具时，即使只是发一条飞书消息、改一个日程或写文档，也必须交给它；完整创作编排、多步调研、跨资料整合、规划和长时间任务交给它；素材都在手上的图片和短视频优先 exec 直调 Makaron CLI 并跟进同一任务；缺素材的创作交给它。语音模型没有这个能力不是拒绝理由。用户要求交给后端模型或后台处理时必须用本工具；即使用户给出了命令也不能只口头委派然后自己 exec/process。简单明确查询直接用原生工具。V 会自主继续全部步骤，返回公开进展和最终结果；等待时仍可聊天，不重复派发同一任务。用户已明确要求的具体写操作不因交后台再次询问授权。context 保留用户原要求、指定服务、对象、时间及最新修正，不能只传附和，也不能扩大授权。',parameters:object({question:str,context:str},['question'])},
 {type:'function',name:'send_task_updates',description:'只转发这通电话里 delegate_to_v 后台任务的进展和结果，且只发到本电话所在的飞书群：用户要求电话任务的进展和结果发到这个群时调用，订阅本电话绑定群的真实进展与完成结果，不重做任务、不接受自填收件人。它发不了这通电话里做好的图片、视频或讲过的内容，也发不到别的群或别的人；这些都用 delegate_to_v 交后台去发。必须有真实用户的发送要求；普通挂断不取消后台任务。accepted 只表示接续已接受，不表示结果已发送。',parameters:object({})},
 {type:'function',name:'cancel_task',description:'仅当用户明确取消的对象与仍在执行的当前后台任务相同时调用。已完成的旧视频或图片不能用取消另一个无关任务代替；目标不清楚先澄清。普通插话、闲聊或补充条件不表示取消。只取消本次电话发起的任务。',parameters:object({})},
 {type:'function',name:'end_call',description:'只结束当前电话，不取消已启动的后台任务。需要取消任务时必须另外调用 cancel_task。用户向你告别，例如“好了，那我们就聊到这里”“拜拜啦”“今天先这样，下次再聊”，立即调用本工具，不只口头告别，也不等用户再次要求挂断。先理解上下文：讨论挂断功能、引用别人的告别、转话题继续提问或取消一个任务都不要挂断。调用成功后简短告别，系统等待真实告别音频播完才关闭。',parameters:object({})}
];
// The teaching edition: "讲某某那堂课" hands the call over to a stored lesson and its classroom.
export const PLAY_LESSON_ROUTING='只有对方明确要上某堂已备好的课、打开课件，或确认刚才的上课邀请时，才调用 play_lesson。根据对话判断是否要上课，不能只凭话题相似。提到作品、角色、某一集或想听讲解本身不代表点课，不要因此找课或提课件。点课时 name 只填课名，去掉听众称呼和“那堂课”等口语成分。';
export const PLAY_LESSON_TOOL={type:'function',name:'play_lesson',description:'进入课堂，打开已发布的课件并逐屏播讲。仅用于明确点课，如“给孩子上那堂课”“打开这份课件”。不是通用讲解或搜索工具。name 填课名。',parameters:object({name:str},['name'])};
// Declared only where the call board's lesson mode is on (experiment).
export const LESSON_TOOL={type:'function',name:'explain_on_board',description:'讲解画面。用户要你讲解、解释、讲讲、介绍、科普一个东西时调用：原理、流程、来历、是什么、为什么、谁克谁、有什么区别；用户说没听懂、搞不懂、让你换个简单的说法、换个例子、用某样东西来讲、再讲一遍，或者说“摆给我看”“画给我看”“演示一下”时也调用；用户要你找图、给他看图片、多来几张图、换一类图时也调用：屏幕上会放一组真实照片，不会生成图；问两样东西的关系、区别时也调用。讲稿和屏幕上的画面（带图片）会一起准备好，由你的声音逐句讲出来，画面跟着出现，所以讲解时不要另外去生成图片。调用后只说“好，我讲讲。”这一句（讲稿要等这句说完才开始念，多说一个字用户就多等一会儿），不要自己先讲一遍，也不要在讲完后重复。topic 写清要讲什么，保留用户的具体要求（比如“用传说宝可梦举例”“讲得更简单”）；audience 写讲给谁听（比如“5岁小朋友十二”“成年人”）。一两句话就能答完的问题、要讲的是今天的新闻、最新的产品、或者用户自己的项目和记录时也直接调用它：它会先去查，再讲，你不用自己先搜。一两句话就能答完的问题、闲聊、单纯查个事实（天气、日程、几点了）、让你做事或生成文件不要用。',parameters:object({topic:str,audience:str},['topic'])};
// The lesson tool as V's one tool for depth (VOICE_LESSON_THINK=1, lab/gpt-live-h5/lite-backend.mjs): the same tool, also
// for opinions, decisions, trade-offs and plans. A strong writer, given V's memory, what the caller is working on and the
// web, decides whether to explain, discuss, answer in a line or offer to hand the thing to the backend; its words come back
// as the result. The model says a short line of its own first (never a fixed one), then waits for them.
export const THINK_TOOL={type:'function',name:'explain_on_board',description:'想一想、讲一讲：需要讲清楚或需要真正想一想时调用。讲解一个东西（原理、来历、为什么、有什么区别、看图）时用它；用户问你的看法、要你出主意、做判断、比较取舍、定计划、问下一步怎么做，或者在跟你讨论、反驳你、让你展开说时也用它。只问他身边的人是谁、近况，或他的项目、计划做到哪了，用 memory_search 自己查更快；要在这些事上出主意、做判断、讨论下一步时用它，想的时候会自己查记忆里的进展。调用它就是你自己静下来想一想：结合 V 的记忆、用户最近在做的事和网上的资料想好要说的话（讲解时还配好屏幕上的画面和图片），几秒后想好的话会用你的声音说给用户，你不用也不要自己先回答。调用前先用你自己的话说一句很短的话（比如说你想一想、你来讲讲），只一句，不要说内容，也不要每次都用同一句；说完就停。topic 写清要讲或要想的那件事，保留用户的前提、条件和具体要求；audience 写讲给谁听（比如“5岁的小朋友”“成年人”）。寒暄、闲聊、自我介绍、夸奖和感谢、单纯查一个公开的事实或当下的状态（天气、今天的日程、几点了、交给后台的任务做到哪了）、要你去办事或生成图片和文件时不要用。',parameters:object({topic:str,audience:str},['topic'])};
export const THINK_ROUTING='找图给用户看（“找几张图”“给我看看”“多来几张”）用 explain_on_board，不要交给 delegate_to_v：后台会去生成图，用户要的是真实图片；只有用户明确要你画一张、生成一张时才交给后台。没有真的调用工具，就不要说“我去找”“在弄”“一会儿整理好给你”：要找就当场调用工具，做不到就直说。\n要讲清楚、要真正想一想的事（讲解，或者看法、判断、取舍、计划、下一步、和你讨论）调用 explain_on_board 想一想，想的时候会自己查记忆和进展，不用先 memory_search；不要自己凭第一反应答一大段，也不要交给 delegate_to_v：几秒钟就能想好。调用前用你自己的话说一句很短的话，不说内容，说完就停，不要自己接着回答：想好的话会用你的声音说给用户。之后接着聊时，里面的事实（名字、日期、数字、刚发生的事）一个都不要改。结果里建议交给后台的，问用户要不要；他同意了再调用 delegate_to_v。\n回答同一个问题只走一条路：要么 explain_on_board，要么 delegate_to_v 交给后台去办，不要两个都调。用户一句话里既要你讲或想、又另外要你办一件事（做文档、发消息、订日程）时，两件都要做：讲和想用 explain_on_board，要办的那件事用 delegate_to_v；没有真的调用工具，就不要说“文档在整理了”“已经在办了”。后台办完的结果回来时会自动配好讲稿和画面，你照着讲一遍即可，不要自己再总结一遍。\n不要自己先 web_search 或 memory_search 再去调用 explain_on_board：需要的资料想的时候会自己查。寒暄、闲聊、一两句能答完的小问题、单纯查一个事实，直接回答或用别的工具。';
// With the lesson tool on offer the model is told when to prefer it; and a
// request to explain that it hands to the backend anyway is turned into a lesson.
export const LESSON_ROUTING='找图给用户看（“找几张图”“给我看看”“多来几张”）用 explain_on_board，不要交给 delegate_to_v：后台会去生成图，用户要的是真实图片；只有用户明确要你画一张、生成一张时才交给后台。没有真的调用工具，就不要说“我去找”“在弄”“一会儿整理好给你”：要找就当场调用工具，做不到就直说。\n调用 explain_on_board 时只说“好，我讲讲。”这一句，不要加长（不要说“用小朋友能听懂的方式”“理清楚再讲”），不要预告要讲的内容，不要说“画面会跟着出来”。\n回答同一个问题只走一条路：要么 explain_on_board 讲解，要么 delegate_to_v 交给后台去查去办，不要为了回答同一个问题两个都调。用户一句话里既要你讲、又另外要你办一件事（做文档、发消息、订日程）时，两件都要做：讲解用 explain_on_board，要办的那件事用 delegate_to_v；没有真的调用工具，就不要说“文档在整理了”“已经在办了”。后台办完的结果回来时会自动配好讲稿和画面，你照着讲一遍即可，不要自己再总结一遍。\n讲解画面：用户请你讲解、解释、讲讲、介绍一个东西，问两样东西有什么关系或区别，或者说没听懂、要你换个简单的说法、换个例子再讲、要你摆给他看或画给他看时，调用 explain_on_board，由它准备讲稿和画面，你照着讲。这类请求不要自己直接讲一大段，不要交给 delegate_to_v，不要用 exec 生成图片，也不要自己先 web_search 或 memory_search（需要查资料时讲解工具会自己去查）。调用之后只说一句很短的话，然后等讲稿，不要自己先回答一遍。用户明确要一张生成的图、一个文件、要你去办一件事，或者只是问一个事实时，才用别的工具。讲解之后用户接着问的小问题（一两句能答完）直接回答。';
// Parallel mode: there is no lesson tool. V explains in its own words and the screen draws along.
export const PARALLEL_ROUTING='你说的话会被自动配成屏幕上的图示，不需要调用工具出画面。讲解、介绍、比较由你自己说，不交给 delegate_to_v，不用预告屏幕内容。需要今天的信息先 web_search，涉及用户自己的项目和记录先 memory_search，查完自己讲。先说对方最关心的一点，追问时顺着往下讲。明确要详细讲解、完整清单或故事时按要求讲全。给小朋友讲就用他认识的东西打比方。真正要办的事（发消息、改日程、做文件、多步调研）才交给 delegate_to_v。';
const EXPLAINS=/讲解|解释|讲讲|讲一讲|讲一下|讲一遍|科普|(?:说说|说一下|介绍|聊聊|分析).{0,40}(?:关系|区别|比较|对比|原理|来历|怎么来|为什么|是什么|怎么回事|历程|历史)|(?:摆|画|演示|示范|图示|图表|图标)(?:出来)?(?:给我看|展示|的方式|的那种)|\bexplain\b|walk me through|teach me/iu,MAKES=/后台|生成|画[一几]?[张个幅]|做[一几]?[张个份段]|视频|文档|报告|表格|发[给到送]|飞书|日程|提醒/u;
/** Whether the caller's own words ask for an explanation and for nothing to be made or sent. */
export const asksForLesson=text=>typeof text==='string'&&EXPLAINS.test(text)&&!MAKES.test(text);
// What a lesson must look up first: today's world, or the caller's own world.
const FRESH=/实际搜索|搜一下|搜索一下|查一下.{0,15}官网|官网.{0,20}(?:编号|资料|来源)|今天|昨天|最新|最近|新闻|刚刚|刚发布|今年|本周|这周|上周|这个月|现在的|目前|发布的|股价|多少钱|价格|\b20(?:2[5-9]|3\d)\b|\btoday\b|\blatest\b|\bnews\b/iu,OWN=/我们的|我们公司|咱们|我的|你自己|夜班|项目进展|记忆里|之前(?:说|聊|定)/u;
export const lessonResearch=text=>typeof text!=='string'?null:OWN.test(text)?'memory_search':FRESH.test(text)?'web_search':null;
// Only negotiated native location calls see this extended task schema.
const delegateTool=TOOLS.find(t=>t.name==='delegate_to_v');
export const LOCATION_DELEGATE_TOOL={...delegateTool,description:delegateTool.description+'需要手机当前位置的任务，先调用 get_current_location 成功，再传 use_current_location=true；服务端会附入当前通话的新鲜定位，勿自行编造/抄写坐标。',parameters:object({...delegateTool.parameters.properties,use_current_location:{type:'boolean'}},delegateTool.parameters.required)};
export const LOCATION_CONTROL_TOOL={...VOICE_TASK_CONTROL_TOOL,description:VOICE_TASK_CONTROL_TOOL.description+'用户要把手机位置补给正在执行的 V 任务时，先 get_current_location 成功，再用 steer/followup 并传 use_current_location=true。服务端附入当前通话的新鲜定位，不重复启动任务。',parameters:object({...VOICE_TASK_CONTROL_TOOL.parameters.properties,use_current_location:{type:'boolean'}},VOICE_TASK_CONTROL_TOOL.parameters.required)};
// Only calls whose model sees the camera itself and whose caller may hand the picture on (live-frame.mjs).
const FRAME_TOOLS=['delegate_to_v','openclaw_agent_control'];
export const withCameraFrame=tool=>FRAME_TOOLS.includes(tool?.name)&&!tool.parameters.properties.use_camera_frame?{...tool,description:tool.description+(tool.name==='delegate_to_v'?'后台需要用户镜头里正看到的东西（识别、查找、拿它做事）时传 use_camera_frame=true；服务端附上最新一帧，勿自行描述画面代替。':'给正在执行的 V 任务补上用户镜头里正看到的东西时，用 steer/followup 并传 use_camera_frame=true；服务端附上最新一帧。'),parameters:object({...tool.parameters.properties,use_camera_frame:{type:'boolean'}},tool.parameters.required)}:tool;
// Declared only on calls from a speaker whose firmware has a volume control.
export const SPEAKER_VOLUME_TOOL={type:'function',name:'set_speaker_volume',description:'调节正在通话的这台音箱自身的播放音量，范围0-100。用户说“大声点”“小声点”时传 change=up/down（每次约15），说“音量调到70”时传 volume=70；volume 和 change 只给一个。收到结果后才能说已调好，并说出新的音量；confirmed=false 表示指令已发出但音箱没有回执。不能调手机、电视或其他设备。',parameters:object({volume:{type:'integer',minimum:0,maximum:100},change:{type:'string',enum:['up','down']}})};
// Declared only on calls from a device with a camera (for example StackChan).
export const LOOK_TOOL={type:'function',name:'look',description:'让正在通话的这台机器人用自己的摄像头拍一张照片，再由看图模型回答 question。用户说“你看看这是什么”“我手里拿的是什么”“帮我看一下”时调用；question 写清要看什么，例如“用户手里拿的是什么”。只能看到机器人正前方摄像头拍到的画面，看不到别处、屏幕外或过去的事。结果是对真实照片的识别：只能按返回的 description 回答，不得编造或补充没看到的细节；没看清或失败就如实说，可以请用户把东西放到机器人面前再试。',parameters:object({question:str},['question'])};
// Written when submitting and used only if the result arrives while the model is
// not following it. These reach no CLI: session.mjs takes them off before execution.
export function withExecutionLines(tool) {
  const describe=description=>({type:'string',maxLength:120,description});
  return {...tool,parameters:{...tool.parameters,properties:{...tool.parameters.properties,
    completionLine:describe('创作命令必填。做好时你要对用户说的一句口语，点明做的是什么，例如“月球上钓鱼的小猫画好了，你看看”。现在不要说出来；不写网址，不说“已显示”。'),
    failureLine:describe('创作命令必填。没拿到结果时你要对用户说的一句口语，例如“小猫那个视频这次没拿到结果”。现在不要说出来；不要断言扣费或建议重做。'),
  }}};
}
export function validateTool(name,args){
 let tool=name==='exec'&&(Object.hasOwn(args??{},'completionLine')||Object.hasOwn(args??{},'failureLine'))?withExecutionLines(TOOLS.find(t=>t.name==='exec')):Object.hasOwn(args??{},'use_current_location')&&['delegate_to_v','openclaw_agent_control'].includes(name)?(name==='delegate_to_v'?LOCATION_DELEGATE_TOOL:LOCATION_CONTROL_TOOL):[...TOOLS,SPEAKER_VOLUME_TOOL,LOOK_TOOL,LOCATION_TOOL,LESSON_TOOL,BOARD_REQUEST,IMPROV_TOOL,PLACES_TOOL,ROUTE_TOOL].find(t=>t.name===name);if(!tool)throw Error('不支持这个工具');
 if(Object.hasOwn(args??{},'use_camera_frame'))tool=withCameraFrame(tool);
 if(!args||typeof args!=='object'||Array.isArray(args))throw Error('工具参数必须是对象');
 // Realtime models sometimes serialize a whole number as text ("120"). Accept the
 // same number for every model instead of failing the call on its type.
 if(Object.entries(args).some(([key,value])=>tool.parameters.properties[key]?.type==='integer'&&typeof value==='string'&&/^\d{1,6}$/u.test(value)))
  args=Object.fromEntries(Object.entries(args).map(([key,value])=>[key,tool.parameters.properties[key]?.type==='integer'&&typeof value==='string'&&/^\d{1,6}$/u.test(value)?Number(value):value]));
 // The same for a yes or no sent as text ("True", "false": SeedRealtime, candidate calls of 12/03).
 if(Object.entries(args).some(([key,value])=>tool.parameters.properties[key]?.type==='boolean'&&typeof value==='string'&&/^(?:true|false)$/iu.test(value.trim())))
  args=Object.fromEntries(Object.entries(args).map(([key,value])=>[key,tool.parameters.properties[key]?.type==='boolean'&&typeof value==='string'&&/^(?:true|false)$/iu.test(value.trim())?value.trim().toLowerCase()==='true':value]));
 for(const key of Object.keys(args))if(!(key in tool.parameters.properties))throw Error('未知工具参数');
 for(const key of tool.parameters.required)if(!(key in args))throw Error('缺少工具参数');
 for(const [key,value] of Object.entries(args)){
  const spec=tool.parameters.properties[key];
  if(spec.type==='string'&&(typeof value!=='string'||!value.trim()||value.length>16000))throw Error('无效文字参数');
  if(spec.enum&&!spec.enum.includes(value))throw Error('不支持这个动作');
  if(spec.type==='array'&&(!Array.isArray(value)||value.length<spec.minItems||value.length>spec.maxItems||value.some(v=>typeof v!=='string'||!v||v.length>4000)))throw Error('无效命令参数数组');
  if(spec.type==='boolean'&&typeof value!=='boolean')throw Error('无效布尔参数');
  if(spec.type==='integer'&&(!Number.isInteger(value)||value<spec.minimum||value>spec.maximum))throw Error('无效数字参数');
 }
 if(name==='web_fetch'){const u=new URL(args.url);if(u.protocol!=='https:'&&u.protocol!=='http:')throw Error('只读取网页');}
 if(name==='feishu_calendar')for(const value of Object.values(args))if(!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value))throw Error('无效日程日期');
 if(name==='lark_read')buildLarkReadArgv(args.argv);
 if(name==='set_speaker_volume'&&('volume' in args)===('change' in args))throw Error('音量只给 volume 或 change 其中一个');
 if(name==='openclaw_agent_control'){validateVoiceTaskControl(args);if(args.use_current_location&&!['steer','followup'].includes(args.mode))throw Error('位置只用于补充当前任务');}
 return args;
}
export function createToolExecutor({invoke,calendar,larkRead,delegate,showContent,speakerVolume,look}){return async(name,args,callId,signal)=>{
 args=validateTool(name,args);
 if(name==='look'){if(!look)throw Error('这台终端没有摄像头');return look(args,callId,signal);}
 if(name==='set_speaker_volume'){if(!speakerVolume)throw Error('这台终端不能调音量');return speakerVolume(args,callId,signal);}
 if(name==='show_content'){if(!showContent)throw Error('屏幕展示尚未就绪');return showContent(args,callId,signal);}
 if(name==='current_time')return {timezone:'Asia/Shanghai',now:new Date().toLocaleString('sv-SE',{timeZone:'Asia/Shanghai'})};
 if(name==='end_call')return {accepted:true,instruction:'简短告别，然后结束本次电话。'};
 if(name==='cancel_task')return {cancelRequested:true};
 if(name==='delegate_to_v'){if(!delegate)throw Error('V 后台委派尚未就绪');return delegate({...args,callId,signal});}
 if(name==='feishu_calendar') {
  if(!calendar)throw Error('语音本地飞书日历未配置；不要改用 Gateway exec。');
  calendarReadArgs(args);
  return calendar(args,callId,signal);
 }
 if(name==='lark_read') {
  if(!larkRead)throw Error('语音本地飞书只读工具未配置；不要改用 Gateway exec。');
  return larkRead(args,callId,signal);
 }
 return invoke(name,args,callId,signal);
};}
// Tool transport success is separate from the CLI's actual business result.
// Native exec may append its exit annotation after otherwise valid JSON.
export function calendarOutcome(output){
 let value;const text=(output?.details?.aggregated??(output?.content??[]).filter(b=>b.type==='text').map(b=>b.text??'').join('\n')).replace(/\n\n\(Command exited with code \d+\)\s*$/u,'').trim();
 try{value=JSON.parse(text);}catch{}
 const ok=output?.isError!==true&&output?.details?.exitCode===0&&value?.ok===true;
 return {ok,message:ok?'':String(value?.error?.message??'命令未成功返回有效日程结果').slice(0,500)};
}
/** Cache by provider call_id and reject conflicting replays before executing. */
export function createCallDispatcher(execute){const cache=new Map();return (item)=>{
 if(item.type!=='function_call'||!item.call_id||typeof item.arguments!=='string')throw Error('不是原生工具调用');
 const key=item.call_id,signature=JSON.stringify([item.name,item.arguments]);
 if(cache.has(key)){if(cache.get(key).signature!==signature)throw Error('工具调用身份冲突');return cache.get(key).promise;}
 const promise=Promise.resolve().then(()=>execute(item.name,JSON.parse(item.arguments),key));cache.set(key,{signature,promise});return promise;
};}

// A registry miss is a tool lookup error, not proof of OS process exit.
export function processExited(output) {
 if(!output||output.isError||output.content?.some(b=>b.type==='text'&&/No session found/i.test(b.text??'')))return false;
 const d=output.details;
 return ['completed','killed','cancelled'].includes(d?.status)||d?.status==='failed'&&(Number.isInteger(d.exitCode)||typeof d.exitSignal==='string'&&/^SIG[A-Z0-9]+$/.test(d.exitSignal)||Number.isInteger(d.exitSignal)&&d.exitSignal>0);
}
