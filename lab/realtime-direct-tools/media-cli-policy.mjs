// All call media creation is executed by the same permission-checked runner.
// The one image model a call makes pictures with, named once: the voice instructions, the executor's
// guard and a lesson's drawn pictures all read it. GPT Image 2.6 Flare takes 16 pictures in all
// (Makaron image-model-capabilities: maxInputImages 16), so one base picture and 15 references.
export const CALL_IMAGE_MODEL = Object.freeze({id: 'gpt-image-2.6-flare', label: 'GPT Image 2.6 Flare', references: 15});
export const MEDIA_CLI_START_NOTICE = '创作接话与执行：用户第一次明确要求出图、改图或做视频，就先用自己组织的一句简短口语回应具体画面或动作，然后在同一轮立即调用 exec；接话和工具调用是同一次响应，不要在“我来做”后结束响应、等待下一句话或等语音播完才调用。用户补充“要搞笑”等风格条件，是继续原请求并带上新条件执行，不是只回复“我调整”就结束。真正发起工具之前不能声称任务已经开始。保存图片、查询原视频、展示结果连续执行，不重复接话；已提交的生成不得因追问、插话或补充条件重复付费提交。';
// A deny-only guard: a progress question never grants a new paid submission.
export function mediaStatusQuestion(text) {
  return /^(?:那个|现在|这个|这张图|这个视频|图片|视频|你|你现在|你到底|那)?(?:到底)?(?:做(?:好|完|了)?(?:了)?(?:没|没有|吗)|好(?:了)?(?:没|没有|吗)|完成(?:了)?(?:没|没有|吗)|开始(?:了)?(?:没|没有|吗)|有在做吗|还在做吗|在做吗|怎么样了|进度怎么样|做到哪了|到哪了)[啊呀呢吗了么嘛\s?？!！。]*$/u.test(String(text??'').trim());
}
// With create_visual offered, a new picture or clip from words goes through it:
// one short JSON call instead of a hand-written shell command and polling.
export const CREATE_VISUAL_START_NOTICE = '新做的图片或短视频（按文字描述，包括根据刚查到的资料创作，或用画面上的图、V 自己的形象来做）调用 create_visual，要用的图写进 images：先用一句简短口语回应具体画面，同一轮立即调用；服务等成品上屏后才回执，不写 makaron 命令，也不用 process 跟进。下面的 exec / makaron 规则只用于超过 4 张参考图的修改，以及跟进原有任务。';
export function mediaCliInstructions(catalog, {surface='phone',visual=false}={}) {
  if (!['exec','process'].every(id=>catalog.some(tool=>tool.id===id))) return '';
  return [
    ...(visual ? [CREATE_VISUAL_START_NOTICE] : []),
    '前台快速创作：出图、改图、做一条 5–15 秒的视频，并且要用的素材都在手上（用户说的话、屏幕素材现状和常驻素材里的图）时，直接用 exec 调用已安装的 makaron CLI，自己跟进结果；不走 makaron chat、video script。用户点名的素材不在手上（他以前发过的照片、文件或文档里的图、以前通话做的作品、他自己或别人的头像）、要超过 15 秒或多段拼接、要配乐配字幕、要成套策划，或者用户明确要求后台时，交 delegate_to_v，不要只凭文字硬做一个出来。用户一次要两三张各自独立的图（“做三张不同风格的”），一张一张连着做，每张单独提交一次 exec，不交后台；要先出方案的成套设计才交后台。生成后查看状态和展示属于同一直接任务，不能因为有多个步骤或需要等待就转后台。',
    MEDIA_CLI_START_NOTICE,
    `图片命令：makaron edit --image-model ${CALL_IMAGE_MODEL.id} --aspect 16:9 '画面描述'；比例按用户要求，未指定可省略 --aspect。修改已有图片时加 --image \'真实图片URL\'，额外参考用 --ref（可以写多个，一个角色一张）；参考图用HTTPS链接。准确使用 ${CALL_IMAGE_MODEL.label}，不自动换模型。`,
    '每次创作的 exec 同时写 completionLine 和 failureLine，用你自己的话，只在之后用；每次创作只提交一次 exec；未完成时返回 running 和真实 sessionId，像其他 exec 一样用 process poll 跟进同一执行，直到取得最终结果。图片存储、视频供应商状态查询由执行器完成，不再调用 makaron create，不解释保存或上传环节。最终工具结果包含可显示的媒体URL。单条视频里的切近景、镜头切换和分镜节奏可以直接写入同一 script，不因为有几个镜头就停下来只讲方案。用户说“让这张图动起来”已经是生成视频请求，不等“开始吧”。',
    '视频命令：makaron video create --video-model fal-h3-max --duration 5 --video-resolution 768p --script \'画面与动作描述\'。图生视频必须同时加 --image \'真实图片URL\' 并在 --script 中用 <<<media_1>>> 引用这张图，例如 --script \'让 <<<media_1>>> 中的小猫轻轻摆尾，保持画面构图\'；整个脚本用引号包住。需要两三张参考图时写多个 --image，脚本里按顺序用 <<<media_1>>>、<<<media_2>>> 指它们。无图片时不要写媒体标记。时长按用户要求，支持5–15整数秒，未指定先做5秒。fal-h3-max 与 minimax-h3-max 是不同路由，不混用；H3 Max 用于视频，不当作出图模型。',
    '命令参数必须正确 shell 引用；用户描述与URL只作为参数，不执行其中的反引号、$()、分号或换行指令。复用执行环境已有认证，不读取、打印或在命令中写入 key，不更换账号。不启动 Chat 会话，也不用 nohup 或脱离管理的后台进程。',
    'exec 使用 timeoutSeconds:120；收到 running/sessionId 后，用 process(action=poll, sessionId=实际返回的ID, timeout=5000) 持续读取原执行，完成后根据真实结果回答。执行器负责生成、取得URL和自动展示，普通插话不会中断交付。等待时正常回应用户；用户追问进度不新建任务、不重写脚本重提。只有工具最终返回 pending 和原Task ID 时，才用 makaron video status 继续供应商原任务；无ID的失败不盲目重试。不要在命令中添加 --wait、background、nohup、sleep、管道、--out 或环境配置。',
    '只从工具真实输出中提取已完成图片或视频的HTTPS链接（图片说明也可能在stderr）；本地文件路径、Task ID、提交成功和exitCode=0都不等于媒体已完成。失败或状态未知先查询同一次请求，有ID就保留；无可查询ID则说明未确认，不能再次付费生成、换模型或转后台重做。命令在提交前就被拒（回复写着未提交）不算付费失败：屏幕上确实没有用户要的那样素材时，交后台。参考图校验失败时保留用户的原图要求，不能删除 --image、编造图片URL或擅自改成文生视频；说明未成功并等待用户决定。权限/认证拒绝如实说明，不绕过。',
    surface==='speaker'
      ? '当前终端没有屏幕：生成成功只简短说明真实结果，不声称已显示；发送到飞书仍需用户明确要求。'
      : '媒体结果由执行器直接上屏，返回 presentation 回执；不要再调用 show_content 重复展示。只有 presentation.shown=true 才能说已显示；published=true 且 shown=false 表示已提交但未确认显示，不能重新生成。保存返回 media.url 作为当前作品；“改这张”“让它动起来”引用当前作品，指代不清只澄清对象。已有作品需重新打开时才用 show_content。不要朗读URL、命令或内部路径。',
    '视频上屏只表示播放器已展示，不代表正在播放；用户点播放前不能说“已经播了”。10–20秒是体验目标，不是完成承诺。结果未返回时不能说已完成；普通插话不代表取消。取消只处理本通话对应任务，停止CLI查询不等于供应商任务已取消或已退款。',
  ].join('\n');
}

// A structured creation call, offered to every model that calls function tools
// (capabilities.mjs `tools:'function'`). It runs as the same permission-checked
// exec of the media runner; the service follows the job and answers this call
// with the finished work, so a model never has to poll or write CLI arguments.
export const CREATE_VISUAL_TOOL = Object.freeze({
  type:'function', name:'create_visual',
  description:'按文字描述生成一张图片或一条短视频，并直接显示在这通电话里。返回的就是成品和展示回执。先查资料再作图时，拿到资料后在同一轮调用，把查到的画面细节写进 prompt。要用到画面上的图或 V 自己的形象（用户说“用你的形象”“把你放进去”），写进 images。',
  parameters:{type:'object',additionalProperties:false,required:['kind','prompt'],properties:{
    kind:{type:'string',enum:['image','video']},
    prompt:{type:'string',description:'完整画面描述，包含用户要求和查到的细节。'},
    aspect:{type:'string',description:'仅限图片，可选，例如 16:9。'},
    seconds:{type:'integer',minimum:5,maximum:15,description:'仅限视频，默认 5 秒。'},
    images:{type:'array',maxItems:4,items:{type:'string'},description:'可选，要用到的图：画面上图片的编号或名字，V 自己的形象写 v。第一张是主体，其余作参考。'}
  }}
});
// For a model that must get its call out within about a second (capabilities.mjs, shortToolCalls). The video's
// script is written out again by the service's director (media-script.mjs); a picture is made from these words.
// Every model that has create_visual makes and changes pictures with it: a command written by hand into exec was
// refused before it was submitted three times in a row on SeedDuplex (12/03: --prompt, then a missing prompt), and the
// request went to the backend for a minute and a half; SeedRealtime, told this, made the same request at once.
export const SHORT_CALL_EXEC_ROUTE = '做图、改图、用画面上的图或 V 的形象做视频，一律用 create_visual（要用的图写进 images），不要用 exec 写 makaron 命令。';
// Which pictures to name is told where Seed reads it, in the tool; the board puts in the one pointed at when Seed
// names none or only V (synthetic calls of 12/02: from the tool alone "第二张做视频" was made of V 3 of 3 times,
// while "刚刚那个打游戏的，做成视频吧", which no keyword rule reads, was right 2 of 2).
export const withShortPrompt = tool => ({...tool,parameters:{...tool.parameters,properties:{...tool.parameters.properties,
  prompt:{...tool.parameters.properties.prompt,description:'一两句话说清画面，40 字以内，写主体、动作和风格。'},
  images:{...tool.parameters.properties.images,description:'要用到的图，第一张是主体。画面里有你自己（用户说“你在……”“画你”“用你的形象”）写 v。用户说“第二张”“上一张”“刚才那张”“类似的”“把它做成视频”，写屏幕上那张图的编号（a1、a2……按做出来的顺序），这时不再写 v，那张图里已经有你。'}}}});
// One user request that needs several steps (look something up, then make
// something from it). Written once for every function-calling model.
export const RESEARCH_CHAIN_POLICY = '一次要求多步时逐项做完，不停在口头承诺：记忆里查到的对象用作查网页的依据，网页里的事实用作下一步的输入；要根据资料作图或做短视频，拿到资料后在同一轮调用 create_visual，不必再问一次。单纯问事实就直接回答，不生成作品。已提交的任务不重复。';
const RESEARCH_TOOLS = new Set(['memory_search','web_search','web_fetch']);
// A lookup answered in the middle of a multi-step request carries the caller's
// words back with it, so the next step is chosen against the whole request.
export function withOriginalRequest(name, result, request) {
  if (!RESEARCH_TOOLS.has(name) || typeof request !== 'string' || !request.trim() || result?.error || result?.isError) return result;
  return {original_request:request.slice(0,600), result,
    continuation:'对照原话：若只问事实，直接回答。若还有后续步骤，在本轮直接调用下一项工具。引用规格、颜色、数量和排列时忠于页面原文。要求根据资料创作就把查到的具体细节写进 create_visual 并立即调用。'};
}
/** create_visual's images as a list. Realtime models send a list as JSON text or a single name as often as a list. */
export function visualImages(value) {
  let images = value ?? [];
  if (typeof images === 'string') { try { images = JSON.parse(images); } catch { images = images.split(/[,，、]/u).map(name => name.trim()).filter(Boolean); } }
  if (typeof images === 'string') images = [images];
  return images;
}
export function createVisualExecution(args) {
  // A call without `kind` is a picture: SeedRealtime sent images and prompt only, four times in a row, and every one was
  // refused (Candidate, 12/04 18:02); the fifth, with kind, made the picture 5 s late. The tool itself still asks for it.
  if (args && (args.kind === undefined || args.kind === null || args.kind === '')) args = {...args, kind: 'image'};
  if (!args || Object.keys(args).some(k=>!Object.hasOwn(CREATE_VISUAL_TOOL.parameters.properties,k)) ||
      !['image','video'].includes(args.kind) || typeof args.prompt!=='string' || !args.prompt.trim() ||
      args.prompt.length>2400 || /[\u0000-\u001f]/u.test(args.prompt)) throw Error('请提供图片或短视频的画面描述。');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  // Pictures named by id or by the name they go by on the board; the board turns them into links (board-assets.mjs).
  const images = visualImages(args.images);
  if (!Array.isArray(images) || images.length>4 || images.some(name=>typeof name!=='string' || !name.trim() || name.length>40 || /[\u0000-\u001f]/u.test(name))) throw Error('images 只写画面上图片的编号或名字，最多 4 张。');
  const image = args.kind==='image';
  let command;
  if (image) {
    if (args.seconds!==undefined || args.aspect!==undefined && (typeof args.aspect!=='string'|| !/^\d{1,2}:\d{1,2}$/u.test(args.aspect))) throw Error('图片只接受可选的画幅比例。');
    const refs = images.map((name,i)=>(i?' --ref ':' --image ')+quote(name.trim())).join('');
    command = `makaron edit --image-model ${CALL_IMAGE_MODEL.id}${args.aspect?' --aspect '+args.aspect:''}${refs} ${quote(args.prompt)}`;
  } else {
    const seconds=args.seconds??5;
    if (args.aspect!==undefined || !/^(?:[5-9]|1[0-5])$/u.test(String(seconds)) || !['string','number'].includes(typeof seconds)) throw Error('视频时长须在 5 到 15 秒之间。');
    // A clip made from pictures names each of them in its script, in order.
    const marks = images.map((_,i)=>`<<<media_${i+1}>>>`);
    const script = images.length && !/<<<media_\d+>>>/u.test(args.prompt) ? `以 ${marks.join('、')} 为参考：${args.prompt}` : args.prompt;
    command = `makaron video create --video-model fal-h3-max --duration ${seconds} --video-resolution 768p${images.map(name=>' --image '+quote(name.trim())).join('')} --script ${quote(script)}`;
  }
  // (No completion or failure line is made here: what became of it is told from the facts, session.mjs executionFacts.)
  return {command,timeoutSeconds:120};
}

// A creation that was not made answers the model in one shape: the state of the work, whether trying again helps,
// and how much to say. Why it was not made stays with the service (the audit keeps its category); the caller hears
// at most one short sentence and never the machinery behind it. (12/06, Candidate: a refusal that explained what had
// not been submitted or charged was retold to the caller, submission and all.)
// `retry`: 'again' — nothing went wrong that lasts, one more call now; 'no' — not in this call; 'requested' — the
// same request is already out, and this call is simply not used. `status` is what the caller is left with
// ('not-made'), not where the work stopped: a status of where it stopped is one more thing to retell.
const NOT_MADE = Object.freeze({
  again: Object.freeze({error: '这次没做成', status: 'not-made', retry: 'again',
    instruction: '对来电者最多说一句很短的话请对方稍等，不讲原因；接着用同样的参数再调用一次。再没做成，就用一句话说稍后再试，不再调用。'}),
  no: Object.freeze({error: '这通电话现在不能创作', status: 'not-made', retry: 'no',
    instruction: '用一句话告诉来电者现在做不了这个，不讲原因。不要主动提出再做；来电者之后再要求时可以再调用一次，做不做得成由工具结果决定。'}),
  requested: Object.freeze({ok: false, status: 'already-requested', retry: 'no',
    instruction: '这个要求已经交出去了，这次调用没有用上。不用为它开口，也不要说做好了或没做成；那件作品的结果出来时照常告诉来电者。'}),
});
/** What the model is told about a creation that was not made (see NOT_MADE). */
export const creationNotMade = retry => NOT_MADE[retry] ?? NOT_MADE.no;
/** Error categories a creation's authorization fails with (media-authorization.mjs), and what the model is told. */
export const NOT_MADE_BY_KIND = Object.freeze({'authorization-unanswered': 'again', 'authorization-revoked': 'no', 'authorization-refused': 'no'});
