// The call's shelf of things that can be seen: every picture or video V made
// (itself, or through its backend) in a call, each with a short id ("a1"), what
// it was made from, how far along it is and what is in it. One shelf per
// service; one row per call. It has three readers:
//   - the page, which shows a made thing on the board the moment it is asked
//     for (a sketch while it is being made, the picture when it is, the video
//     in the picture's own frame when the picture is made to move);
//   - the voice model, which is told in a few lines what is on the caller's
//     screen and may name a thing by its id instead of copying a link;
//   - the board's illustrator, which may put a made thing on a lesson's page
//     and may ask for one to be made.
// Nothing here decides what V does: the shelf records what the call's own
// tools did and tells the same facts to everyone who needs them.
import {mediaReferences} from './media-references.mjs';
import {photoName, scenePictures} from './board-scene.mjs';

const OWNER_TTL_MS = 30 * 60000, MAX_ASSETS = 24;
export const ASSET_ID = /^a[1-9]\d{0,2}$/u;
// A photograph found for the board ("p3"): on the shelf so that V can name it as the picture to work from.
export const SHELF_ID = /^[ap][1-9]\d{0,2}$/u;
// Eight retained pages of six photos. Only metadata, not extra image checks.
const MAX_PHOTOS = 48;
// A photograph found to be the wrong thing is replaced by the next one the search found, at most this many
// times; then it is taken off the board. A call replaces at most MAX_SWAPS photographs in all.
const MAX_TRIES = 3, MAX_SWAPS = 12;
// A picture the call always has ("v": V's own image).
export const STANDING_ID = /^[b-oq-z]$/u;
/**
 * V's own image as the shelf holds it: the avatar V's identity names as its canonical reference
 * (V's workspace, assets/v-avatar.jpg; chosen by Tianyi 2026-10-07, sha256 ffee37c8…; a copy is
 * kept in assets/). `see`: what is in the picture, for the voice model and the script writer.
 */
export const SELF_IMAGE_FILE = 'v-avatar.jpg';
export const SELF_IMAGE = {id: 'v', name: 'V 自己的形象', query: 'standing:v', aliases: ['V', '你自己', '你的形象', '自己的形象', 'V的形象', '你的头像', 'V的头像'],
  see: '银白长发、齐刘海、黑色发圈扎的低马尾，灰蓝色大眼睛，冰蓝色无袖立领上衣，衣领上别着一只橙色小龙虾，3D 动画角色'};
const bounded = (value, limit) => Array.from(String(value ?? '').replace(/\s+/gu, ' ').trim()).slice(0, limit).join('');
const https = value => { try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : ''; } catch { return ''; } };

// What the voice model is told once, wherever a shelf exists for the call.
export const ASSET_POLICY = '屏幕素材：用户屏幕的画面上摆着本通话生成的图片和视频，每个有编号（a1、a2…）。下面「屏幕素材现状」会随时更新，里面写的是图里真实看得到的东西。现状里列出的作品都已经做好、用户已经在屏幕上看到了，不用再查询进度或说“我看看好了没”；写着“正在做”的才是还没好的。用户说“这张”“它”“刚才那张”“那个视频”，指用户正点着的那个；没有点着的就是最新的那个；仍然分不清再问。用户自己从手机发来的图片也列在现状里（名字里写着“我上传的”），描述是替你看过这张图写下的：用户问起它，就按描述回答，不要说你看不到图片或让用户再描述一遍；描述还没写出来时，说正在看，马上回答。用户问图里有什么、谁在哪边，按现状里的描述回答，不编造没写的细节。屏幕上搜到的照片也可以当参考图，现状里列着它们的编号和名字（p1「名字」…）。用户说“把那张海报改成 Q 版”“照这张画一个”，指的是搜到的照片时就用它；写的时候对着名字选，也可以直接写名字（--ref "基格尔德 完全体形态"），不要凭印象写编号。标着“搜错了”的照片不是那样东西，不能当参考：告诉用户这张搜得不对，画面正在换一张；现状里写着“已换过”的是换上来的新图，写着“已撤下”的是没找到对的、已经从画面上拿掉了。换图由画面自己做：用户说画面上哪张图不对、要换一张时，画面也会重新找，你不用调用搜索或别的工具去找图，也不要说“我去搜”。要改图、换风格、让图动起来、拿它当参考时，创作命令里 --image 和 --ref 直接写编号（例如 --image a1 或 --image p2），系统会换成真实链接；不要抄写、朗读或编造链接。编号只写在命令和交给后台的 context 里：对用户说话、写给用户的消息里不说编号，说它的名字，或者“第一张”“刚才那个视频”。交给后台处理屏幕上的东西时，在 context 里写清它的编号。两个以上的角色或东西同框时，每一个都带上它自己的参考图：出图用 --image 写主图、其余每张各写一个 --ref；做视频最稳的是先出一张同框的图，用户认可后让这张图动起来（--image 写这张图），也可以带多个 --image，脚本里用 <<<media_1>>>、<<<media_2>>> 分别指它们。用户认可了一张图后说“做成视频”“动起来”，就是让这张图动：--image 写它。用户说造型不像、不对，就换上或加上屏幕上那张对的照片当参考重做，不要只改文字描述；屏幕上没有对的照片就先找。做视频时 --script 只写一两句话：谁、要发生什么、什么风格、结果如何。不要写分镜、秒数、镜头和运镜，导演会按用户的要求补写成分镜；你写得越长，用户等得越久。completionLine 是事先写的，只说做好了，不说“样子对了”“造型全对”这类你还没看到的话。生成中的东西已经显示在画面上，做好会自己显影，不用另外展示。';
export const ASSET_CONTEXT_EMPTY = '屏幕素材现状：画面上还没有生成的图片或视频。';
// What the illustrator is told (appended to its instructions by the service).
export const ASSET_NOTES = `
# 生成的作品（work）
- 屏幕上的 work 区块是用户让 V 生成的图片或视频（{"id","t":"work","asset":"a1"}），它自己会显影、会动。原样保留：不重画、不改写、不删除，也不要再为同一样东西去找照片。
- 用户这一句是在要 V 画一张、生成一张、做个视频、改图、让图动起来时：输出 none。作品会自己上画面，不要为它开新页、配照片或写「生成中」。
- request 里 workshop 为 true：用户和 V 正在这一页上做作品。他们商量做什么、做哪几张、怎么改、什么风格，V 说「正在弄」「接着做下一张」时，都输出 none：不开新页，不把要做的东西列成清单，不为它们找照片。只有用户明显换了话题、去问一件别的事时才 scene 开新页。
- V 介绍一张作品时（「左边是…，右边是…」），可以在同一页加一个区块写它讲到的要点，挂在讲到的那一段上；不要把作品换成别的图。
- request 里的 photos 是这一页上搜来的照片：img 是它的搜索词，see 是替 V 看过的图里实际是什么，wrong 为 true 表示已看出不是那样东西（系统正在换或已撤下），swapped 为 true 表示已经换过一张。
- 用户最新说的这一句（conversation 里最后一条 user）在说画面上的某张照片不对（不是它、放错了、这是别的、换一张这个的图）时，输出 {"op":"swap","img":"那张照片的搜索词","q":"这一句里说它不对的原话，一字不差抄 4 到 10 个字"}：系统会作废这张图，换上下一张搜到的；换不到就撤下。img 原样抄 photos 里的搜索词，对着用户的话和 see 判断是哪一张；分不清是哪一张时不要换。q 只能抄最新这一句（或 V 正在说的这段话）里的字，抄不出就是没说，不要 swap。只看最新这一句：更早说过的已经处理了，swapped 为 true 的就是换过的，用户这一句没有再说它不对就不要再换。用户要的是另一样东西的图（换个角色、多来几张、换个话题）时不用 swap，照常 put；已经 wrong 的不用再 swap；不要为了换图把同一个 img 再 put 一遍，那样拿回来的还是同一张。
- request 里的 assets 列出了本通话已有的作品（编号、名字、画面里有什么）。讲解正好要用到其中一张、而它还不在任何一页上时，可以把它放上来：{"id":"w1","t":"work","asset":"a1"}，像照片一样挂在讲到它的那一段。只能写 assets 里有的编号。它已经在 canvas 的某一页上时，用户再问起它，就用 zone 回到那一页接着画，不要再放一遍。`;
export const ASSET_MAKE_NOTES = `
- request 里 make 为 true（这是一段讲解的讲稿，notes 里有一句的画面提示写了「现画：…」，而且这一页没有照片）时，照那条提示请 V 现画一张图：{"id":"w1","t":"work","make":"要画的画面，一两句话写清主体、动作、构图和风格","caption":"不超过 10 个字"}。只用在拍不到、搜不到的画面上：想象的场景、比喻、故事里的一幕、两个不同作品的角色同框、给小朋友看的示意画。真实存在的东西（地方、人物、产品、角色本人）仍然用照片。
- 现画一张要十秒左右：把它挂在第三段以后才讲到的内容上，前面几段先用别的东西。一页最多一张，一次回答最多一张；可画可不画时不画。`;

// What the lesson's script writer is told (appended to its instructions by the service).
export const ASSET_SCRIPT_NOTES = `
# 现画的图和已有的作品
- 输入里 make 为 true 时，可以请 V 现画一张图：那一句的画面提示写「现画：要画的画面」，写清主体、动作、构图和风格。只用在整页没有照片的讲解里：这一页只要有一句用了照片（photo、配图、带图、图集），就不要再现画，照片已经够看了；没有照片可放、画面只有文字和图示时，才考虑画一张。只用在拍不到、搜不到的画面上：想象的场景、比喻、故事里的一幕、两个不同作品的角色同框、给小朋友看的示意画；真实存在的东西仍然用照片。现画一张要十秒左右，所以放在第三句以后；一次讲解最多一张，可画可不画时不画。讲稿里只说这幅画要表达的意思，不描述图里的细节（你看不到它最后画成什么样）。
- 输入里的 assets 是这通电话里已经生成的作品（编号、名字、画面里有什么）。用户要你讲这张作品、或者讲解正好用得上它时，画面提示写「作品 a1」把它放上来，并按 see 里写的讲它画了什么；不要为它另外找照片。`;

/**
 * The caller only asked for pictures to be found ("找几张皮卡丘和路飞的图片"): nothing is drawn for
 * that. Call of 11/21: the script for such a request added a drawn picture of the two together,
 * which the caller had not asked for and which is paid for.
 */
export const asksOnlyToFind = text => { const said = String(text ?? ''); return /找|搜|查|来几张|看看有没有|有没有|看(?:一?下|看|一看)|给我看|看几张/u.test(said) && /图(?!鉴|书|灵)|照片|相片|海报|壁纸|截图|[张幅][^，。！？]{0,12}图鉴/u.test(said) && !/画|生成|做一|做个|做张|设计|创作|合成|同框|讲|介绍|解释|为什么|怎么/u.test(said); };

/** What a photograph on the board is called there: its caption, or the words of the item it stands beside. */
export function pictureName(pages, query) {
  const plain = item => String(item.h ?? item.label ?? item.img).replaceAll('*', '');
  const pictures = block => [...(block.items ?? []), ...(block.nodes ?? []), ...(block.cols ?? []), ...(block.sides ?? [])].filter(item => item?.img);
  for (const page of pages ?? []) for (const block of page?.blocks ?? []) {
    if (block.t === 'photo' && block.query === query) return block.caption ?? query;
    for (const item of pictures(block)) if (item.img === query) {
      const name = plain(item);
      // (Two rows each with an "官方立绘": the row's own heading tells them apart — 11/21, 皮卡丘 and 路飞.)
      const twin = (pages ?? []).some(other => (other?.blocks ?? []).some(row => pictures(row).some(peer => peer.img !== query && plain(peer) === name)));
      const head = String(block.h ?? '').replaceAll('*', '').trim();
      return twin && head && !name.includes(head) ? `${head} ${name}` : name;
    }
  }
  return query;
}

const parseOutput = result => {
  if (result == null || result?.cancelled === true || typeof result?.error === 'string') return '';
  if (typeof result === 'string') return result;
  const blocks = Array.isArray(result?.output?.content) ? result.output.content : Array.isArray(result?.content) ? result.content : null;
  if (blocks) return blocks.filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n');
  if (typeof result?.result === 'string') return result.result;
  return '';
};

/**
 * What a creation command asks for, read without running anything: the kind
 * of thing, the words it is made from and the reference it starts from.
 * `null` for a command that makes nothing new (a status query, a save).
 */
export function readCreation(command) {
  const text = String(command ?? '');
  const video = /^\s*makaron\s+video\s+create(?:\s|$)/u.test(text), image = /^\s*makaron\s+edit(?:\s|$)/u.test(text);
  if (!video && !image) return null;
  const tokens = [];
  // (Quotes only; the executor's own parser refuses anything a shell would act on.)
  for (const match of text.matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|(\S+)/gu)) tokens.push({text: match[1] ?? match[2] ?? match[3], quoted: match[3] === undefined});
  const flag = name => { const at = tokens.findIndex(token => !token.quoted && token.text === '--' + name); return at >= 0 ? tokens[at + 1]?.text ?? '' : ''; };
  const flagged = new Set();
  tokens.forEach((token, index) => { if (!token.quoted && token.text.startsWith('--')) { flagged.add(index); flagged.add(index + 1); } });
  const positional = tokens.filter((token, index) => index >= (video ? 3 : 2) && !flagged.has(index)).map(token => token.text).join(' ');
  const words = video ? flag('script').replace(/<<<media_\d+>>>/gu, '').trim() : positional;
  const aspect = /^\d{1,2}:\d{1,2}$/u.test(flag('aspect')) ? flag('aspect') : '';
  return {kind: video ? 'video' : 'image', prompt: bounded(words, 300), reference: flag('image') || flag('ref'), ...(aspect ? {aspect} : {})};
}

// (`parts`: where things are in the picture, for a pointer to go round them. Asked for only where
// something draws them (the canvas's stage): in the call of 11/21 five boxes made the look take
// four to five seconds, and V had announced the picture before it had been seen.)
const lookInstructions = parts => `你是 V 的眼睛。V 正在和用户通话，下面这张图刚刚出现在用户的屏幕上。你替 V 看一眼，让 V 之后能说出图里真实有什么。
只输出一个 JSON 对象，不要任何别的文字，先写 name 再写 see：
{"name":"这张图的名字，不超过 10 个字","see":"两句话：画面里有什么、谁在左谁在右、各自在做什么、什么风格；有文字就抄下来"${parts ? ',"parts":[{"h":"部位或角色的名字，不超过 6 个字","box":[x1,y1,x2,y2]},…]' : ''}}
- 只写看得见的。认不出是谁就按样子说（「橙色衣服的金发少年」），不要猜画面外的事。${parts ? '\n- parts 是图里最值得指给用户看的 2 到 5 处（每个角色、最显眼的道具或文字）。box 是它在图上的位置：左上角 [0,0]，右下角 [1000,1000]，按图的宽和高各自换算成千分比，紧贴着它的边。' : ''}
- name 像给作品起的名字（「鸣人大战路飞海报」「雪夜角楼」），不带标点。`;

// A found photograph, checked: the board asked for it by name and nobody has looked at what came back
// (call of 11/21: "柴犬全身" was a photograph of a rubber stamp, and V gave it as the picture of the dog).
const CHECK_INSTRUCTIONS = `你替 V 核对一张搜来的图。V 按一个名字去搜图，搜回来的图没有人看过，可能根本不是那样东西。
只输出一个 JSON 对象，不要任何别的文字：
{"see":"图里实际是什么，一句话，不超过 30 个字","fits":true 或 false}
- fits：图里的主体就是名字说的那样东西（那个角色、那种动物、那个地方、那件产品）时为 true。是别的东西、只是相关的周边（印章、玩具、文字截图、别的角色）、主体小到看不清、是另一个形态或版本而名字写明了形态时，为 false。
- 认不出具体是谁时，按样子描述，fits 按你能判断的写；拿不准时写 true。`;

const json = text => {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
};
const box = value => Array.isArray(value) && value.length === 4 && value.every(number => Number.isFinite(Number(number)))
  ? (([x1, y1, x2, y2]) => [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)])(value.map(number => Math.round(Math.max(0, Math.min(1000, Number(number)))))) : null;

/**
 * The shelf's eye: one text-and-image call, no thinking, on the board's own
 * model (the same call the canvas's pointer makes, board-eye.mjs: the two are
 * one look at one picture and can share a call when both are on).
 * `see({url, prompt, signal})` resolves {name, see, parts} or null.
 */
export function createAssetEye({complete, fetchImpl = fetch, maxBytes = 4 * 1024 * 1024, timeoutMs = 12000, parts: wanted = false} = {}) {
  if (!complete) return null;
  // `check`: a photograph the board found under a name ({name, query}). The answer is short: what is
  // really in it, and whether that is the thing it is named for. `bytes`/`type`: the picture itself, when held.
  return async function see({url = '', bytes = null, type = '', prompt = '', check = null, uploaded = false, signal} = {}) {
    const controller = new AbortController(), abort = () => controller.abort();
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, {once: true});
    const timer = setTimeout(abort, timeoutMs);
    try {
      // The picture is read here and handed over as bytes: the model's host may not reach the media host quickly.
      let image = url;
      if (bytes?.length && bytes.length <= maxBytes && /^image\/(png|jpe?g|webp|gif)$/u.test(type)) image = `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
      else if (url) try {
        const response = await fetchImpl(url, {signal: controller.signal, redirect: 'follow'});
        const kind = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim();
        if (response.ok && /^image\/(png|jpe?g|webp|gif)$/u.test(kind)) {
          const body = Buffer.from(await response.arrayBuffer());
          if (body.length && body.length <= maxBytes) image = `data:${kind};base64,${body.toString('base64')}`;
        }
      } catch { /* The link itself is still worth a try. */ }
      if (!image) return null;
      if (check) {
        let answer = '';
        for await (const chunk of complete({messages: [{role: 'system', content: CHECK_INSTRUCTIONS}, {role: 'user', content: [{type: 'image_url', image_url: {url: image}},
          {type: 'text', text: `这张图是按「${bounded(check.query, 60)}」搜到的，页面上叫它「${bounded(check.name, 24)}」。`}]}], signal: controller.signal})) answer += chunk;
        const told = json(answer), shows = bounded(told?.see, 40);
        return shows ? {see: shows, fits: told.fits !== false} : null;
      }
      const content = [{type: 'image_url', image_url: {url: image}},
        {type: 'text', text: prompt ? `这张图是按这段要求生成的（图里实际画成什么样，以你看到的为准）：${bounded(prompt, 300)}` : uploaded ? '用户发来的原片。准确清点人数、由左到右描述衣着与相对位置，说明背景、光源、视角和不挡人的空位。不要猜身份。' : '这张图是 V 的后台刚做出来的。'}];
      let text = '';
      for await (const chunk of complete({messages: [{role: 'system', content: lookInstructions(wanted)}, {role: 'user', content}], signal: controller.signal})) text += chunk;
      const value = json(text);
      const name = bounded(value?.name, 14).replace(/[，。！？、；：,.!?;:"'“”‘’《》]/gu, ''), seen = bounded(value?.see, 220);
      if (!seen) return null;
      const parts = (Array.isArray(value.parts) ? value.parts : []).slice(0, 5).map(part => ({h: bounded(part?.h, 8), box: box(part?.box)})).filter(part => part.h && part.box);
      return {name, see: seen, parts};
    } catch { return null; }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  };
}

// The pictures a creation command names after --image / --ref, as written.
const REFERENCE = /(--(?:image|ref)\s+)(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|(\S+))/gu;
const plainName = value => String(value ?? '').replace(/[\s，。！？、；：,.!?;:"'“”‘’（）()\-—*·「」《》]/gu, '').toLowerCase();
// How well a name written in a command fits the name a picture goes by: one within the other, or shared pairs of characters.
function nameFit(wanted, name) {
  const want = plainName(wanted), have = plainName(name);
  if (want.length < 2 || !have) return 0;
  if (have.includes(want) || want.includes(have)) return 1 + Math.min(want.length, have.length) / 100;
  const pairs = text => new Set(Array.from({length: text.length - 1}, (_, index) => text.slice(index, index + 2)));
  const a = pairs(want), b = pairs(have);
  let both = 0;
  for (const pair of a) if (b.has(pair)) both++;
  return a.size ? both / a.size : 0;
}

/**
 * `director`: the board (board-director.mjs), asked to hang a made thing on
 * the call's canvas. `see`: createAssetEye. `watch`ers are told whenever what
 * the voice model should know has changed.
 */
export function createAssetShelf({director = null, see = null, now = Date.now, audit = () => {}, maxOwners = 64, lookWaitMs = 0, makeLimit = 3, setTimer = setTimeout, standing = []} = {}) {
  const owners = new Map();
  // Never cache a call's search capability on the shared photo finder or
  // include it in the board, a saved lesson or a lent picture.
  const searches = new WeakMap();
  // A call whose connection was lost goes on under another session (`adopt`): what was begun under the
  // first finishes on the shelf where the call is now.
  const heirs = new Map(), heirOf = id => { let at = id; for (let step = 0; step < 8 && heirs.has(at); step++) at = heirs.get(at); return at; };
  // Pictures every call has at hand from its first moment (V's own image): named in a command like a
  // found photograph ("--image v"), lent out the same way, never crowded off the shelf.
  const kept = (Array.isArray(standing) ? standing : []).filter(item => STANDING_ID.test(item?.id ?? '') && item.name).slice(0, 4);
  const pictures = value => [...value.standing, ...value.photos];
  const row = id => {
    let value = owners.get(id);
    if (!value) {
      for (const [key, old] of owners) if (now() - old.touched >= OWNER_TTL_MS) owners.delete(key);
      while (owners.size >= maxOwners) owners.delete(owners.keys().next().value);
      value = {standing: kept.map(item => ({id: item.id, kind: 'image', state: 'ready', query: item.query ?? `standing:${item.id}`, name: bounded(item.name, 24), aliases: item.aliases ?? [], see: bounded(item.see, 160), url: '', source: 'search', standing: true})), assets: [], photos: [], shots: 0, checks: 0, swaps: 0, lanes: [Promise.resolve(), Promise.resolve()], count: 0, picked: '', watchers: new Set(), turns: new Map(), maker: null, made: 0, making: Promise.resolve(), touched: now(), stamp: 0};
      owners.set(id, value);
    }
    value.touched = now();
    return value;
  };
  const notify = (value, displayOnly = false) => {
    for (const reader of value.watchers) {
      if (displayOnly && !reader.displayReceipt) continue;
      try { reader.watcher(displayOnly); } catch { /* A reader's failure is its own. */ }
    }
  };
  const changed = (owner, value, {quiet = false} = {}) => {
    value.stamp++;
    if (!quiet) notify(value);
  };
  const find = (value, ref) => {
    const text = String(ref ?? '').trim().replace(/^@/u, '');
    if (STANDING_ID.test(text.toLowerCase())) return value.standing.find(item => item.id === text.toLowerCase()) ?? null;
    if (SHELF_ID.test(text)) return value.assets.find(asset => asset.id === text) ?? value.photos.find(photo => photo.id === text) ?? null;
    const url = https(text);
    return url ? value.assets.find(asset => asset.url === url) ?? pictures(value).find(photo => photo.url === url) ?? null : null;
  };
  const add = (value, asset) => {
    value.assets.push(asset);
    // The oldest finished things make room; one still on a page of the canvas is only forgotten by the shelf.
    while (value.assets.length > MAX_ASSETS) value.assets.splice(value.assets.findIndex(item => item.state !== 'making') >= 0 ? value.assets.findIndex(item => item.state !== 'making') : 0, 1);
    return asset;
  };
  const fresh = (value, fields) => ({id: `a${++value.count}`, kind: 'image', state: 'ready', url: '', name: '', prompt: '', from: '', refs: [], source: 'made', see: '', parts: [], shown: false, at: now(), readyAt: 0, ...fields});
  // What the page shows of a thing.
  const card = asset => ({id: asset.id, kind: asset.kind, state: asset.state, ...(asset.url ? {url: asset.url} : {}), ...(asset.name ? {name: asset.name} : {}),
    ...(asset.prompt ? {prompt: bounded(asset.prompt, 80)} : {}), ...(asset.from ? {from: asset.from} : {}), ...(asset.refs?.length ? {refs: asset.refs} : {}), source: asset.source, ...(asset.aspect ? {aspect: asset.aspect} : {}), at: asset.at});
  const look = (owner, value, asset) => {
    if (!see || asset.kind !== 'image' || !asset.url) return Promise.resolve(null);
    const started = now();
    // (A picture the caller sent is looked at from the bytes in hand: nothing waits for it to be stored or fetched back.)
    const held = asset.bytes ? {bytes: asset.bytes, type: asset.type} : {};
    delete asset.bytes; delete asset.type;
    asset.looking = Promise.resolve().then(() => see({url: asset.url, prompt: asset.prompt, uploaded: asset.source === 'upload', ...held})).then(found => {
      asset.looking = null;
      audit({type: 'board.asset-look', voiceSessionId: owner, asset: asset.id, found: Boolean(found), parts: found?.parts.length ?? 0, durationMs: now() - started});
      owner = heirOf(owner);
      if (!found || !owners.get(owner)?.assets.includes(asset)) return null;
      asset.see = found.see; asset.parts = found.parts;
      if (found.name && !asset.named) { asset.name = found.name; director?.retitle?.(owner, asset.id, found.name); }
      changed(owner, value);
      return found;
    }, () => { asset.looking = null; return null; });
    return asset.looking;
  };
  const wait = (promise, ms) => new Promise(resolve => { const timer = setTimer(() => resolve(null), ms); Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(null); }); });
  // Every version of one thing (a picture, the same picture changed, the video made of it) shares a frame on the board.
  const family = (value, asset) => {
    let root = asset;
    for (let step = 0; step < 12 && root.from; step++) { const parent = value.assets.find(item => item.id === root.from); if (!parent) break; root = parent; }
    const ids = [root.id];
    for (let grew = true; grew;) { grew = false; for (const item of value.assets) if (item.from && ids.includes(item.from) && !ids.includes(item.id)) { ids.push(item.id); grew = true; } }
    return ids.filter(id => id !== asset.id);
  };
  // (`gone`: things that were not made. Their empty frames leave the page when the next thing goes up.)
  const place = (owner, asset, extra = {}) => { try { director?.place?.(owner, {asset: asset.id, family: family(owners.get(owner), asset), title: asset.name, gone: owners.get(owner).assets.filter(item => item.state === 'failed').map(item => item.id), ...extra}); } catch { /* The shelf still holds it. */ } };
  const describe = asset => {
    const kind = asset.kind === 'video' ? '视频' : '图片', origin = asset.from ? `，由 ${asset.from} 做成` : '';
    const what = asset.see || (asset.prompt ? `按这段要求生成：${bounded(asset.prompt, 90)}` : '');
    return `${asset.id} ${kind}${asset.name ? `「${asset.name}」` : ''}${origin}${asset.source === 'backend' ? '（后台做的）' : ''}${what ? `：${what}` : ''}`;
  };
  // The picture the caller's words point at: "那个烤鸡的图片", "这张…". By the name it goes by, or the one picked.
  const pointedAt = (value, said) => {
    const words = String(said ?? '');
    if (!words || /(?:不用|不要|别用|不需要)[^，。,.]{0,6}(?:图|照片)|重新(?:画|生成|做)一张|另外/u.test(words)) return null;
    const usable = item => item.fits !== false && (item.kind === 'image' && item.state === 'ready');
    const here = [...value.photos, ...value.assets].filter(usable);
    if (/(?:你自己|你的|小何的|V的)(?:的)?(?:形象|头像|照片|图片)/iu.test(words)) return value.standing.find(item=>item.id==='v') ?? null;
    if (/(?:我(?:刚刚?|刚才)?上传的[^，。]{0,6}(?:图|照片)|我自己的(?:照片|图片)|我的(?:照片|图片))/u.test(words)) return here.filter(item=>item.source==='upload').at(-1) ?? null;
    for (const match of words.matchAll(/[那这]\s*(?:个|张|幅|只|份)?\s*([^，。,.！？!?、那这]{2,12}?)的?\s*(?:那张|这张)?\s*(?:图片|照片|图|海报)/gu)) {
      const named = here.filter(item => nameFit(match[1], item.name) >= 1 || item.query && nameFit(match[1], item.query) >= 1).at(-1);
      if (named) return named;
    }
    if (/这张|这个图|这幅/u.test(words) && value.picked) return here.find(item => item.id === value.picked) ?? null;
    // (Call of 12/02 01:04: "第二张做一个5秒的小视频" and "再生成一张类似的" were made from words alone.)
    const made = value.assets.filter(usable);
    const ordinal = words.match(/第\s*([一二三四五六七八九十]|\d{1,2})\s*(?:张|个|幅)/u);
    if (ordinal) {
      const n = /\d/u.test(ordinal[1]) ? Number(ordinal[1]) : '一二三四五六七八九十'.indexOf(ordinal[1]) + 1;
      // In a photo-only view the caller counts in screen order, not download order.
      if (value.visible?.length && value.visible.every(id => id.startsWith('p'))) {
        const photo = value.photos.find(item => item.id === value.visible[n - 1]);
        if (photo && usable(photo)) return photo;
      }
      const list = made.length >= n ? made : here;
      if (list[n - 1]) return list[n - 1];
    }
    if (/上一张|刚才(?:那|这)?(?:张|个图|幅)|刚才的(?:图|那张)|刚(?:做|画|生成)的|类似的|同样的|一样的|这张|那张|这个图|那个图|这幅|把它|用它|拿它/u.test(words))
      return (value.picked && made.find(item => item.id === value.picked)) || made.at(-1) || null;
    // V itself in the picture: "做一张你在玩PS5的图片" (1 of 3 times the model passed V's own look for it).
    if (/你(?:在|正在)(?!吗|哪|不|说|讲|问|听|看我)|(?:画|做|生成)(?:一张|一个|个)?你(?!们|觉得|想|看|说)/u.test(words)) return value.standing.find(item => item.id === 'v') ?? null;
    return null;
  };
  // The photographs found for the board lately, as V is told of them (by name, in the order they went up).
  // Which thing on the shelf a picture named in a command is: by its id, or by the name it goes by
  // on the board ("基格尔德 完全体形态"). A name is what V means; an id is easily the wrong one (call of
  // 11/21: "after p10's Zygarde", and p10 was a photograph of Luffy). `link`: already an address.
  const meant = (value, token) => {
    const text = String(token ?? '').trim().replace(/^@/u, '');
    if (https(text)) return {link: true};
    if (STANDING_ID.test(text.toLowerCase())) return {id: text.toLowerCase(), item: value.standing.find(item => item.id === text.toLowerCase()) ?? null};
    if (SHELF_ID.test(text)) return {id: text, item: value.assets.find(item => item.id === text) ?? value.photos.find(item => item.id === text) ?? null};
    let best = null, fit = 0;
    for (const item of [...value.standing, ...value.photos, ...value.assets.filter(asset => asset.kind === 'image' && asset.state === 'ready')]) {
      const score = Math.max(nameFit(text, item.name), item.query && !item.standing ? nameFit(text, item.query) : 0, ...(item.aliases ?? []).map(alias => plainName(alias) === plainName(text) ? 2 : 0));
      // (Of two that fit alike, the later one: the one last put before the caller.)
      if (score >= fit && score > 0) { best = item; fit = score; }
    }
    return {name: text, item: fit >= .5 ? best : null};
  };
  // Those on the page V is on come first and in the order they stand there, so "the second one" is the
  // second in the line (ids go by when each photograph arrived, which is no order the caller can see).
  const photosLine = (value, owner, displayReceipt) => {
    if (!value.photos.length) return '';
    // The voice may still be on the first page of a preloaded album, or
    // the caller may have scrolled back. Prefer the client's display order.
    let here = value.visible?.map(id => value.photos.find(photo => photo.id === id)).filter(Boolean) ?? [];
    if (displayReceipt) here = here.filter(photo => !photo.gone);
    else if (!value.visible) {
      const scene = director?.state?.(owner)?.scene;
      if (scene) here = [...scenePictures(scene)].map(query => value.photos.find(photo => photo.query === query)).filter(Boolean);
    }
    // (One that is not what it was searched for is said to be so, with what it really shows: not a picture to work from.)
    const others = here.length >= 8 ? [] : value.photos.filter(photo => !here.includes(photo)).slice(here.length - 8);
    const say = photo => `${photo.id}「${photo.name}」${photo.gone ? '（搜错了，没找到对的，已撤下）' : photo.fits === false ? `（搜错了，图里其实是：${photo.see || '别的东西'}${photo.replacing ? '；正在换一张' : ''}）` : photo.swapped ? `（已换过${photo.see ? `，现在图里是：${photo.see}` : ''}）` : ''}`;
    if (displayReceipt) return (here.length ? `讲解页已显示的原图（按顺序）：${here.map(say).join('、')}。` : '') +
      (others.length ? `已找到、当前未确认显示的原图：${others.map(say).join('、')}。` : '');
    return here.length
      ? `这一页上搜到的照片（按画面上的先后，可当参考图）：${here.map(say).join('、')}。${others.length ? `之前页上的：${others.map(say).join('、')}。` : ''}`
      : `搜到的照片（可当参考图）：${others.map(say).join('、')}。`;
  };
  // A photograph that is not the thing: the next result of its search takes its place on the page (each looked at
  // before it is shown); with none that is right, it is taken off the page. Before 11/29 a photograph found wrong
  // only told V so, and the page and every later call kept showing it. `why`: 'check' (looked at) or 'asked'
  // (the caller or V said it is wrong, through the board's director: `swap`).
  const replace = (owner, photo, why) => {
    const value = owners.get(heirOf(owner));
    if (!value || !api.again || photo.replacing || photo.gone || value.swaps >= MAX_SWAPS) return null;
    value.swaps++;
    const started = now(), key = photo.query;
    photo.fits = false;
    // Remove locations on the rejected image before searching for a substitute.
    if (director?.dialogue) director.unpin?.(heirOf(owner), key);
    photo.replacing = (async () => {
      let tries = 0, outcome = 'gone', reason = why, holdingWrong = false;
      try {
        while (tries < MAX_TRIES) {
          tries++;
          const search = searches.get(photo);
          const next = await api.again(key, {why: reason, ...(search && {search,subject:photo.name})});
          holdingWrong = false;
          if (!next?.bytes?.length) break;
          const told = see ? await see({bytes: next.bytes, type: next.type, check: {query: key, name: photo.name}}).catch(() => null) : null;
          if (told && !told.fits) { photo.see = told.see; reason = 'check'; holdingWrong = true; continue; }
          photo.see = told?.see ?? ''; photo.fits = told ? true : undefined; photo.swapped = true; outcome = 'replaced';
          if (told) await Promise.resolve(api.confirm?.(key)).catch(() => {});
          break;
        }
        // (The last one looked at was wrong too: it is dropped, and nothing more is looked for.)
        if (holdingWrong) await api.again(key, {why: 'check', look: false});
      } catch { outcome = 'gone'; }
      if (outcome === 'gone') { photo.gone = true; photo.fits = false; }
      // (A lent address was the old picture's.)
      photo.url = ''; delete photo.until;
      photo.v = (photo.v ?? 0) + 1;
      photo.replacing = null;
      try { director?.unpin?.(heirOf(owner), key); } catch { /* Only the marks stay. */ }
      audit({type: 'board.photo-swap', voiceSessionId: owner, photo: photo.id, why, outcome, tries: Math.min(tries, MAX_TRIES), durationMs: now() - started});
      const at = owners.get(heirOf(owner));
      if (at?.photos.includes(photo)) changed(heirOf(owner), at);
      return outcome;
    })();
    changed(heirOf(owner), value);
    return photo.replacing;
  };
  const api = {
    available: true,
    canLook: Boolean(see),
    /**
     * Lends a found photograph out under a private address for a while (set by the service: it
     * holds the pictures). `share(query)` resolves the address, or '' where none can be given.
     */
    share: null,
    /** The picture itself, for looking at (set by the service): `picture(query)` resolves {bytes, type} or null. */
    picture: null,
    /**
     * Set by the service (board-photo.mjs): `again(query, {why, look})` drops the picture held for a query as
     * not the thing and resolves the next one ({bytes, type}) or null; `confirm(query)` keeps the one held,
     * as looked at and right.
     */
    again: null,
    alternative: null,
    // Unlike a rejected search hit, a request for another illustration
    // leaves the current one valid. Stage the bytes before changing any
    // reference. The director commits only while the turn still owns the page.
    async prepareSwap(owner,{query,name,words,exclude,signal}) {
      if(!api.alternative || signal?.aborted)return null;
      const value=row(owner), previous=value.photos.find(photo=>photo.query===query);
      const search=previous && searches.get(previous);
      const subject=bounded(name || previous?.name || photoName(query),24);
      // On “another one” don't just cycle back to the picture the user
      // replaced last. Keep this history on this call's bounded shelf.
      const seen=value.photos.filter(p=>p.name===subject || photoName(p.query)===photoName(query));
      const skip=[...new Set([...(exclude ?? []), ...seen.map(p=>p.query)])];
      const started=now(),rejected=[];
      for(let attempt=0;attempt<2 && !signal?.aborted;attempt++) {
        const staged=await api.alternative(query,{words,signal,subject,exclude:skip,rejected,...search && {search}});
        if (!staged?.picture?.bytes?.length || signal?.aborted || value!==owners.get(owner))break;
        const {picture}=staged;
        const checked=see ? await see({bytes:picture.bytes,type:picture.type,check:{query:words||photoName(query),name:subject},signal}).catch(()=>null) : null;
        if (signal?.aborted || value!==owners.get(owner)) break;
        if (checked && !checked.fits){rejected.push(picture);continue;}
        return {query:staged.query,fingerprint:staged.fingerprint,commit(){
          staged.commit();
          api.found(owner,{query:staged.query,name:subject,search,checked:checked || false});
          if(checked)void Promise.resolve(api.confirm?.(staged.query)).catch(()=>{});
          const replacement=value.photos.find(photo=>photo.query===staged.query);
          audit({type:'board.photo-swap',voiceSessionId:owner,photo:replacement?.id,why:'asked',outcome:'replaced',
            tries:attempt+1,durationMs:now()-started});
        }};
      }
      audit({type:'board.photo-swap',voiceSessionId:owner,photo:previous?.id,why:'asked',outcome:'retained',
        tries:Math.min(2,rejected.length+1),durationMs:now()-started});
      return null;
    },
    confirm: null,
    /**
     * The caller or V said a photograph on the board is not the thing (the board's director heard it): it is
     * replaced as one found wrong by looking is. False when no such photograph is on the shelf.
     */
    swap(owner, query, {why = 'asked'} = {}) {
      const value = owners.get(heirOf(owner)), key = bounded(query, 60);
      const photo = value?.photos.find(item => item.query === key);
      return Boolean(photo && replace(owner, photo, why));
    },
    /** For the board's director: what is known of the photographs it names (by search). */
    photoFacts(owner, queries) {
      const value = owners.get(owner), wanted = new Set(queries ?? []);
      return (value?.photos ?? []).filter(photo => wanted.has(photo.query)).slice(-8).map(photo => ({img: photo.query, ...(photo.see ? {see: bounded(photo.see, 40)} : {}), ...(photo.fits === false ? {wrong: true} : {}), ...(photo.swapped ? {swapped: true} : {})}));
    },
    /** The page has been given a photograph the board asked for: it is something V can now work from. */
    found(owner, {query, name = '', search, checked} = {}) {
      const value = row(owner), key = bounded(query, 60);
      if (!key || value.photos.some(photo => photo.query === key)) return;
      const photo = {id: `p${++value.shots}`, kind: 'image', state: 'ready', query: key, name: bounded(name || key, 24), url: '', source: 'search'};
      if (checked!==undefined) {
        photo.swapped=true;
        if(checked){photo.fits=checked.fits;photo.see=checked.see;}
      }
      if (typeof search==='function') searches.set(photo,search);
      value.photos.push(photo);
      while (value.photos.length > MAX_PHOTOS) value.photos.shift();
      changed(owner, value);
      // Looked at once, two at a time: V is told when what came back is not the thing it was searched for.
      if (checked===undefined && see && api.picture && value.checks < 40) {
        const lane = value.checks++ % 2, started = now();
        const check = async () => {
          let found = null;
          try { const picture = await api.picture(key); if (picture?.bytes?.length) found = await see({bytes: picture.bytes, type: picture.type, check: {query: key, name: photo.name}}); } catch { found = null; }
          audit({type: 'board.photo-check', voiceSessionId: owner, photo: photo.id, checked: Boolean(found), fits: found?.fits ?? null, durationMs: now() - started});
          owner = heirOf(owner);
          if (!found || !owners.get(owner)?.photos.includes(photo)) return;
          photo.see = found.see; photo.fits = found.fits;
          if (found.fits) { try { await api.confirm?.(key); } catch { /* Only not kept. */ } return; }
          if (!replace(owner, photo, 'check')) changed(owner, value);
        };
        photo.checking = value.lanes[lane] = value.lanes[lane].then(check, check);
      }
    },
    /**
     * Before a creation command is read: the photographs it names (or, with no command, the latest
     * few, for V's backend) are given addresses a generator can fetch them from.
     */
    async lend(owner, command = null) {
      const value = owners.get(owner);
      if (!value || !api.share) return;
      const named = command === null ? value.photos.slice(-6) : [...new Set([...String(command).matchAll(REFERENCE)].map(match => meant(value, match[2] ?? match[3] ?? match[4]).item).filter(item => item && pictures(value).includes(item)))];
      await Promise.all(named.filter(photo => !photo.url || photo.until < now()).map(async photo => {
        let ok = false;
        try { const lent = await api.share(photo.query); if (lent?.url) { photo.url = lent.url; photo.until = lent.until ?? Infinity; ok = true; } } catch { /* It stays without an address. */ }
        audit({type: 'board.asset-lend', voiceSessionId: owner, photo: photo.id, ok});
      }));
    },
    // Reserve before any asynchronous upload or vision work. A failed capture is a barrier.
    reserveShot(owner) {
      const value=row(owner);
      value.shot={id:null,number:(value.shot?.number??0)+1};
      value.focus=null;
      return value.shot;
    },
    shot(owner) { return owners.get(owner)?.shot; },
    byUrl(owner,url) {
      const row=owners.get(owner);
      return row&&[...row.standing,...row.assets,...row.photos].find(x=>x.url===url);
    },
    originals(owner,shot) {
      return (owners.get(owner)?.assets??[]).filter(x=>x.source==='upload'&&x.sequence<=shot?.number)
        .sort((a,b)=>a.sequence-b.sequence);
    },
    describeFrame(frame,signal) {return see?.({bytes:frame.bytes,type:frame.type,uploaded:true,signal});},
    // The asset may cross a reconnect; its camera handle never may.
    clearCamera(owner) {
      const value=owners.get(owner);
      if(!value)return;
      // Keep identity for delivery of an already submitted result, not for editing.
      for(const portrait of [value.focus,...value.assets.map(asset=>asset.portrait)]){
        if(portrait?.source.id!=='camera')continue;
        portrait.source={id:'camera'};
        delete portrait.detail;
      }
    },
    focus(owner) { return owners.get(owner)?.focus; },
    /** A creation command is about to run. Ids in it become links; a new thing gets its place on the board. */
    begin(owner, {command, turn = null, inferReference = true, portrait = null} = {}) {
      const value = row(owner), text = String(command ?? '');
      // (--image a1 / --ref p3 / --ref '基格尔德 完全体形态': something on the shelf, by id or by name.)
      let missing = null;
      const used = [];
      const resolved = text.replace(REFERENCE, (whole, lead, single, double, bare) => {
        const found = meant(value, single ?? double ?? bare);
        if (found.link) return whole;
        // A video is not a reference picture; the picture it was made from is.
        const source = found.item?.kind === 'video' && found.item.from ? value.assets.find(item => item.id === found.item.from) : found.item;
        if (source?.fits === false) { missing ??= {...found, wrong: source}; return whole; }
        if (!source?.url || source.kind !== 'image' || source.until !== undefined && source.until < now()) { missing ??= {...found, held: Boolean(source)}; return whole; }
        if (!used.includes(source.id)) used.push(source.id);
        return `${lead}'${source.url}'`;
      });
      if (portrait && (missing || !used.includes('v') || portrait.source.id!=='camera' && used[0]!==portrait.source.id)) return {command:text,error:'合影原片或V参考不可用，未提交。不要重画。'};
      if (missing) {
        const have = [...value.photos.filter(photo => photo.fits !== false).slice(-8), ...value.assets.filter(asset => asset.kind === 'image' && asset.state === 'ready').slice(-4)].map(item => `${item.id}「${item.name || item.id}」`).join('、');
        // (Looked at, and not the thing it is named for: used as the reference it would make the thing wrong again.)
        if (missing.wrong) return {command: text, error: `「${missing.wrong.name}」这张搜到的图不对：图里其实是${missing.wrong.see}。本次没有提交。换一张对的当参考；屏幕上没有对的就重新找一张，或者告诉用户后只按文字来画。${have ? `现有：${have}。` : ''}`};
        return {command: text, error: missing.held
          ? `「${missing.item.name || missing.id}」这张这次没能取到，不能当参考图；本次没有提交。可以换一张，或者告诉用户后只按文字来画。`
          : `屏幕上没有${missing.name ? `叫「${bounded(missing.name, 20)}」的图片` : `可用的图片 ${missing.id}`}；本次没有提交。${have ? `现有：${have}。` : ''}用户指的是其中一张就对着名字重写命令；用户要的那张本来就不在屏幕上（他以前发的照片、文件里的图、以前做的作品），就用 delegate_to_v 交后台，不要换一张顶替。`};
      }
      const creation = readCreation(resolved);
      if (!creation) return {command: resolved};
      // The caller pointed at a picture that is here ("那个烤鸡的图片，做个视频") and the command works from
      // none: what would be made is another thing (call of 11/22 01:53: a roast chicken made from words).
      if (inferReference && !used.length && !/--(?:image|ref)\s/u.test(resolved)) {
        const pointed = pointedAt(value, turn?.text);
        if (pointed) return {command: text, error: `用户指的是画面上的 ${pointed.id}「${pointed.name || pointed.id}」，这条命令没有用它；本次没有提交、未扣费。带上 --image ${pointed.id}${creation.kind === 'video' ? '，并在 --script 里用 <<<media_1>>> 指它' : ''}，重写命令再提交（用 create_visual 时把 ${pointed.id} 写进 images）。`};
      }
      // One request of the caller's makes one thing of a kind (the executor answers a repeat with
      // the first submission's result): the repeat shares the first one's place on the board.
      const key = turn ?? value, kinds = value.turns.get(key) ?? {};
      const known = kinds[creation.kind] && value.assets.find(asset => asset.id === kinds[creation.kind]);
      // (A command refused before it was submitted and written again starts the same thing anew.)
      if (known && (known.portrait || portrait)) return {command:text,error:'本轮已绑定合影任务，不重复提交；如失败请用户确认后另起一轮重试。'};
      if (known) { if (known.state === 'failed') { known.state = 'making'; known.prompt = creation.prompt; known.refs = used; known.at = now(); changed(owner, value, {quiet: true}); } return {command: resolved, id: known.id}; }
      const origin = find(value, creation.reference);
      const parent = origin ? (origin.kind === 'video' && origin.from ? value.assets.find(item => item.id === origin.from) ?? origin : origin) : null;
      // (A version goes by the name its picture was given: "the video of X", not a nameless video.)
      const asset = add(value, fresh(value, {kind: creation.kind, state: 'making', prompt: creation.prompt, from: parent?.id ?? '', refs: used, ...(parent?.name && creation.kind === 'video' ? {name: parent.name, named: true} : {}), ...(creation.aspect ? {aspect: creation.aspect} : parent?.aspect ? {aspect: parent.aspect} : {})}));
      if (portrait) {
        asset.portrait=portrait;
        if(value.shot===portrait.shot && (!value.focus || value.focus.order<portrait.order)) value.focus=portrait;
      }
      value.turns.set(key, {...kinds, [creation.kind]: asset.id});
      if (value.turns.size > 64) value.turns.delete(value.turns.keys().next().value);
      audit({type: 'board.asset', voiceSessionId: owner, asset: asset.id, kind: asset.kind, state: 'making', from: asset.from || null, ...(used.length ? {refs: used} : {})});
      // (`turn`: asked for by the caller just now. The turn's picture is this thing.)
      if (!portrait || value.focus===portrait) place(owner, asset, {turn: true});
      changed(owner, value, {quiet: true});
      return {command: resolved, id: asset.id};
    },
    /**
     * The command has finished. Resolves what the voice model is told about the
     * thing: its id, and (when the eye is quick enough) what is in the picture.
     */
    async finish(owner, id, output) {
      owner = heirOf(owner);
      const value = owners.get(owner);
      const media = output?.media && !output.isError ? output.media : null, url = https(media?.url);
      if (!value) return url ? api.add(owner, {kind: media.kind, url, source: 'made'}) : null;
      // (No id: a question about a task already submitted. Its answer belongs to the thing still being made.)
      const asset = value.assets.find(item => item.id === id) ?? (url ? value.assets.find(item => item.url === url) ?? value.assets.find(item => item.state === 'making' && item.kind === (media.kind === 'video' ? 'video' : 'image')) : null);
      if (!asset) return url ? api.add(owner, {kind: media.kind, url, source: 'made'}) : null;
      // (A wait that ended with the video still rendering leaves its place as it is: the same task is asked about again.)
      if (!url) {
        if (output?.details?.status === 'pending' || asset.state !== 'making') return null;
        // (Why, in the executor's own words without any address: a refusal by the generator and a command written wrongly are different things to fix.)
        const said = output?.why ?? (output?.isError ? parseOutput(output) || output?.error : '');
        asset.state = 'failed'; audit({type: 'board.asset', voiceSessionId: owner, asset: asset.id, kind: asset.kind, state: 'failed', ...(said ? {why: bounded(String(said).replace(/https?:\/\/\S+/gu, '<链接>'), 240)} : {})});
        changed(owner, value, {quiet: true});
        return null;
      }
      if (asset.state === 'ready' && asset.url === url) { await wait(asset.looking, lookWaitMs); return api.facts(owner, asset.id); }
      asset.state = 'ready'; asset.url = url; asset.kind = media.kind === 'video' ? 'video' : 'image'; asset.readyAt = now();
      if ((!asset.portrait || value.focus===asset.portrait) && asset.kind === 'image' && value.picked && asset.refs?.includes(value.picked)) value.picked = asset.id;
      audit({type: 'board.asset', voiceSessionId: owner, asset: asset.id, kind: asset.kind, state: 'ready', madeMs: asset.readyAt - asset.at});
      changed(owner, value);
      await wait(look(owner, value, asset), lookWaitMs);
      return api.facts(owner, asset.id);
    },
    /** A finished thing from elsewhere (V's backend): on the shelf and on the board as it is. */
    /** `bytes`/`type`: the picture itself, when the service holds it (a caller's upload): looked at from these. */
    add(owner, {kind = 'image', url, name = '', source = 'backend', shot = null, from = '', describe = true, bytes = null, type = ''} = {}) {
      const value = row(owner), link = https(url);
      if (!link) return null;
      const known = value.assets.find(asset => asset.url === link);
      if (source==='upload') {
        shot??=api.reserveShot(owner);
        if (known && known.source==='upload') shot.id=known.id;
      }
      if (known && (source!=='upload'||known.source==='upload')) return api.facts(owner, known.id);
      const asset = add(value, fresh(value, {kind: kind === 'video' ? 'video' : 'image', url: link, name: bounded(name, 14), named: Boolean(name), source, from: find(value, from)?.id ?? '', readyAt: now(), ...(describe && bytes?.length ? {bytes, type} : {})}));
      if (shot) {shot.id=asset.id;asset.sequence=shot.number;asset.origin=shot.origin??'upload';}
      audit({type: 'board.asset', voiceSessionId: owner, asset: asset.id, kind: asset.kind, state: 'ready', source});
      if (!shot || value.shot===shot) place(owner, asset);
      changed(owner, value);
      if (describe) void look(owner, value, asset);
      return api.facts(owner, asset.id);
    },
    /**
     * A thing put up under a short-lived address (a caller's upload, before it is stored) is given its lasting one.
     * Quietly: the picture is the same, only where it can be fetched from changes.
     */
    relink(owner, id, url) {
      const value = owners.get(heirOf(owner)), link = https(url), asset = value?.assets.find(item => item.id === id);
      if (!asset || !link) return false;
      asset.url = link; changed(heirOf(owner), value, {quiet: true});
      return true;
    },
    /** Tap on the service audit stream: what V's backend made comes back as links in its result. */
    observe(event) {
      if (event?.type !== 'tool.delivered' || event.name !== 'delegate_to_v' || typeof event.voiceSessionId !== 'string') return;
      const text = parseOutput(event.result);
      if (!text) return;
      // (Not the media host's own page links or avatars: only files that are pictures or videos.)
      for (const item of mediaReferences(text).slice(0, 4)) api.add(event.voiceSessionId, {kind: item.kind, url: item.url, name: /^(图片|视频|生成图片|生成视频)$/u.test(item.title) ? '' : item.title, source: 'backend'});
    },
    /**
     * What the pictures a command is made from are, in the command's order, for whoever writes its
     * script (media-script.mjs): [{name, see, url}]. A link the shelf does not know is only its link.
     */
    sources(owner, urls) {
      const value = owners.get(owner);
      return (Array.isArray(urls) ? urls : []).slice(0, 9).map(url => { const item = value ? find(value, url) : null; return {url, name: item?.name ?? '', see: item?.see ?? ''}; });
    },
    /** The script a video was really made from (the director's pass over the voice model's draft). */
    scripted(owner, id, {draft = '', script = ''} = {}) {
      const asset = owners.get(owner)?.assets.find(item => item.id === id);
      if (!asset || !script) return;
      asset.prompt = bounded(script.replace(/<<<media_\d+>>>/gu, ''), 300);
      audit({type: 'board.asset-script', voiceSessionId: owner, asset: asset.id, draft: bounded(draft, 240), script: bounded(script, 1200)});
    },
    /** What the voice model is given back with a tool result. */
    facts(owner, id) {
      const asset = owners.get(owner)?.assets.find(item => item.id === id);
      const value = owners.get(owner), called = id => { const item = value.assets.find(other => other.id === id) ?? value.photos.find(other => other.id === id); return item?.name || id; };
      // (`references`: what it was really made from, by name, so a wrong picture is noticed and not repeated.)
      return asset ? {id: asset.id, kind: asset.kind, ...(asset.name ? {name: asset.name} : {}), ...(asset.from ? {from: asset.from} : {}), ...(asset.refs?.length ? {references: asset.refs.map(called)} : {}), ...(asset.see ? {see: asset.see} : {}), onBoard: Boolean(director)} : null;
    },
    /** The few lines the voice model keeps about the caller's screen. */
    /**
     * What the call always has at hand, said once beside the policy (not with every change of the
     * screen: said with each, "…不在画面上" was read as nothing being on the screen).
     */
    standingNote() {
      return kept.length ? `常驻素材（一直在你手上，随时可当参考图）：${kept.map(item => `${item.id}「${item.name}」${item.see ? `（${bounded(item.see, 60)}）` : ''}`).join('、')}。用户说“用你的形象”“你自己”“把你放进去”，创作命令里写 --image v（要它和别的图一起出现就写 --ref v）。` : '';
    },
    context(owner, {displayReceipt = false} = {}) {
      const value = owners.get(owner), ready = (value?.assets ?? []).filter(asset => asset.state === 'ready').slice(-8);
      const coming = (value?.assets ?? []).filter(asset => asset.state === 'making').map(asset => `${asset.kind === 'video' ? '视频' : '图片'}${asset.from ? `（由 ${asset.from} 做成）` : ''}`);
      const making = coming.length ? `正在做、还没好：${coming.join('、')}。` : '';
      const photo = value?.photos.find(item => item.id === value.picked);
      const originals = value ? photosLine(value, owner, displayReceipt) : '';
      if (!ready.length) {
        if (!originals && !making) return ASSET_CONTEXT_EMPTY;
        const empty = displayReceipt && originals ? '' : '还没有做好的图片或视频。';
        return `屏幕素材现状：${empty}${making}${photo ? `用户正点着 ${photo.id}「${photo.name}」。` : ''}${originals}`;
      }
      const picked = ready.find(asset => asset.id === value.picked);
      return `屏幕素材现状：${value.shot ? "最新原片："+(value.shot.id??"未就绪")+"。用户要求与V合影时调用 create_visual，默认用最新原片，明确回旧图才用 previous，同张调整用 continue。原片已收到，描述稍后补齐。":""}${ready.map(describe).join('；')}。${making}${picked ? `用户正点着 ${picked.id}。` : photo ? `用户正点着 ${photo.id}「${photo.name}」。` : `最新的是 ${ready.at(-1).id}。`}${originals}`;
    },
    /** What V has at hand to make things from, by name: what was made, what was found, what it always has. */
    names(owner) {
      const value = owners.get(owner);
      return [...kept.map(item => item.name), ...(value?.assets ?? []).filter(asset => asset.state === 'ready').slice(-8).map(asset => `${asset.name || (asset.kind === 'video' ? '视频' : '图片')}（${asset.kind === 'video' ? '做好的视频' : '做好的图'}）`), ...(value?.photos ?? []).filter(photo => photo.fits !== false).slice(-8).map(photo => `${photo.name}（搜到的照片）`)];
    },
    /** For V's backend: the same things with their links (it has no screen to look at). */
    backendContext(owner) {
      const ready = (owners.get(owner)?.assets ?? []).filter(asset => asset.state === 'ready').slice(-6);
      const lent = (owners.get(owner)?.photos ?? []).filter(photo => photo.url && photo.until >= now()).slice(-6);
      const made = ready.length ? `通话屏幕上的素材（用户用编号或“这张”指它们）：${ready.map(asset => `${describe(asset)} 链接 ${asset.url}`).join('；')}。${owners.get(owner).picked ? `用户正点着 ${owners.get(owner).picked}。` : ''}` : '';
      const found = lent.length ? `屏幕上搜到的照片（用户说“那张海报”“第二张”可能指它们，可当参考图，链接半小时内有效）：${lent.map(photo => `${photo.id}「${photo.name}」 链接 ${photo.url}`).join('；')}。` : '';
      return made || found ? `\n${made}${found}` : '';
    },
    /** What the illustrator is told is there to use. */
    digest(owner) {
      return (owners.get(owner)?.assets ?? []).filter(asset => asset.state !== 'failed').slice(-8).map(asset => ({id: asset.id, kind: asset.kind, ...(asset.name ? {name: asset.name} : {}), ...(asset.see ? {see: bounded(asset.see, 100)} : asset.prompt ? {asked: bounded(asset.prompt, 60)} : {}), ...(asset.state === 'making' ? {making: true} : {})}));
    },
    /** Waits, at most `ms`, for the pictures still being looked at: a question about one is asked once V knows what is in it. */
    async settled(owner, ms = 0) {
      const looking = (owners.get(owner)?.assets ?? []).map(asset => asset.looking).filter(Boolean);
      if (looking.length && ms > 0) await wait(Promise.all(looking), ms);
    },
    /** Whether something the caller asked for is still being made. */
    /** The picture the caller's words point at, for a creation that names none: its id, or null. */
    pointed(owner, said) { return pointedAt(row(owner), said)?.id ?? null; },
    /** The picture "it" is when nothing else is said: the one the caller picked, else the newest one made. */
    current(owner) {
      const value = owners.get(owner), made = (value?.assets ?? []).filter(asset => asset.kind === 'image' && asset.state === 'ready' && asset.fits !== false);
      return (value?.picked && made.find(asset => asset.id === value.picked)?.id) || made.at(-1)?.id || null;
    },
    busy(owner) { return Boolean(owners.get(owner)?.assets.some(asset => asset.state === 'making' && asset.source === 'made')); },
    has(owner, id) { return Boolean(owners.get(owner)?.assets.some(asset => asset.id === id && asset.state !== 'failed')); },
    get(owner, id) { return owners.get(owner)?.assets.find(asset => asset.id === id) ?? null; },
    /** The page's view: every thing, the one picked, and whether anything is still coming. */
    page(owner) {
      const value = owners.get(owner);
      // (`call`: which session's shelf this is, so a page whose call went on as another takes it anew.)
      if (!value) return {call: String(owner).slice(0, 8), assets: [], photos: [], picked: '', busy: false, stamp: 0};
      // (With the found photographs things were made from, so a frame can show what it is being made of.)
      const sources = pictures(value).filter(photo => photo.url && value.assets.some(asset => asset.from === photo.id || asset.refs?.includes(photo.id))).map(photo => ({id: photo.id, kind: 'image', state: 'ready', url: photo.url, name: photo.name, source: 'search', at: 0}));
      // (`photos`: every found photograph by what the board calls for it, so the page can say which one was tapped.)
      return {call: String(owner).slice(0, 8), assets: [...sources, ...value.assets.map(card)], photos: value.photos.map(photo => ({id: photo.id, query: photo.query, name: photo.name, ...(photo.v ? {v: photo.v} : {}), ...(photo.gone ? {gone: true} : {}), ...(director?.dialogue && photo.fits === false ? {wrong: true} : {})})), picked: value.picked, busy: value.assets.some(asset => asset.state === 'making') || value.photos.some(photo => photo.replacing), stamp: value.stamp};
    },
    /** The caller tapped a thing: "this one" is that one until another is tapped. */
    pick(owner, id) {
      const value = owners.get(owner);
      if (!value || id !== '' && !value.assets.some(asset => asset.id === id && asset.state === 'ready') && !value.photos.some(photo => photo.id === id) || value.picked === id) return false;
      value.picked = id; changed(owner, value);
      return true;
    },
    async openingImage(owner, reference, position) {
      const value = owners.get(owner);
      if (!value) return '';
      const visible=value.visible?.map(id=>find(value,id)).filter(Boolean);
      const selected=value.picked && find(value,value.picked);
      let item=find(value,reference);
      if(position!==undefined)item=visible?.[position-1];
      else if(reference==='current'){
        if(selected && (!visible || visible.includes(selected)))item=selected;
        else if(visible)item=visible.length===1?visible[0]:null;
        else item=value.assets.at(-1);
      }
      if (item?.kind !== 'image' || item.state !== 'ready' || item.fits === false) return '';
      return https(await api.address(owner, item.id));
    },
    /** Where a thing can be fetched from outside the call (to save it): a made thing's own link, a found photograph lent out. */
    async address(owner, id) {
      const value = owners.get(owner), asset = value?.assets.find(item => item.id === id && item.state === 'ready');
      if (asset) return asset.url;
      if (!value || !pictures(value).some(photo => photo.id === id)) return '';
      await api.lend(owner, `--image ${id}`);
      const photo = pictures(value).find(item => item.id === id);
      return photo?.url && photo.until >= now() ? photo.url : '';
    },
    // A lookup can start before the browser gets its first picture. Revision
    // zero identifies that first image, null means no mark is permissible.
    photoVersion(owner, query) {
      const photo = owners.get(owner)?.photos.find(p => p.query === query);
      return photo?.gone || photo?.replacing || photo?.fits === false ? null : photo?.v ?? 0;
    },
    /** A search hit alone says nothing about whether the phone could display it. */
    photoShown(owner, query) {
      const value = owners.get(owner), photo = value?.photos.find(p => p.query === query);
      return Boolean(photo && !photo.gone && photo.fits !== false && !photo.replacing && value.visible?.includes(photo.id));
    },
    /** The page has the thing on screen (its picture loaded). */
    visible(owner,ids) {
      const value=row(owner);
      const visible=[...new Set(ids.slice(0,16))].filter(id=>typeof id==='string' && SHELF_ID.test(id) && find(value,id));
      if (value.visible?.length === visible.length && visible.every((id,i) => value.visible[i] === id)) return;
      value.visible=visible;
      // A page receipt can change the voice's context, never the page revision itself.
      if (value.photos.length) notify(value, true);
    },
    openingName(owner,url) {
      const value=owners.get(owner);return value && [...value.assets,...pictures(value)].find(item=>item.url===url)?.name || '';
    },
    openingAspect(owner,url) {
      const value=owners.get(owner), asset=value && [...value.assets,...pictures(value)].find(item=>item.url===url && item.kind==='image');
      if(!asset)return '';
      const [w,h]=String(asset.aspect??'').split(':').map(Number);
      const ratio=asset.displayRatio || w/h;
      if(!Number.isFinite(ratio) || ratio<=0)return '';
      const threshold=4/3;
      return ratio>threshold?'16:9':ratio<1/threshold?'9:16':'1:1';
    },
    seen(owner, ids, shapes) {
      const value = owners.get(owner);
      for (const id of Array.isArray(ids) ? ids.slice(0, 12) : []) { const asset = value && find(value,id); if (asset && asset.state === 'ready') {
        // (The first time the page says the picture itself is on screen: from ready to here is the phone fetching it.)
        if (!asset.shown && asset.readyAt) audit({type: 'board.asset-shown', voiceSessionId: owner, asset: asset.id, kind: asset.kind, shownMs: now() - asset.readyAt});
        asset.shown=true;const ratio=shapes?.[id];if(Number.isFinite(ratio)&&ratio>0&&ratio<100)asset.displayRatio=ratio;} }
    },
    shown(owner, id) { return owners.get(owner)?.assets.find(asset => asset.id === id)?.shown === true; },
    watch(owner, watcher, {displayReceipt = false} = {}) {
      const value = row(owner), reader = {watcher, displayReceipt};
      value.watchers.add(reader);
      return () => value.watchers.delete(reader);
    },
    /** The call's own way of making a picture (its creation executor), offered to lessons. */
    attach(owner, maker) { row(owner).maker = typeof maker === 'function' ? maker : null; },
    canMake(owner) { const value = owners.get(owner); return Boolean(value?.maker) && value.made < makeLimit; },
    /**
     * A lesson asks for a picture to be drawn. The place is on the shelf at once
     * (the caller sees the sketch); the picture arrives when the executor has it.
     * Returns the new id, or '' when this call may not make one.
     */
    make(owner, {prompt, caption = '', aspect = '4:3'} = {}) {
      const value = owners.get(owner), words = bounded(prompt, 300);
      if (!value?.maker || value.made >= makeLimit || !words) return '';
      value.made++;
      const asset = add(value, fresh(value, {state: 'making', prompt: words, name: bounded(caption, 14), named: Boolean(caption), source: 'lesson', aspect}));
      audit({type: 'board.asset', voiceSessionId: owner, asset: asset.id, kind: 'image', state: 'making', source: 'lesson'});
      changed(owner, value, {quiet: true});
      const maker = value.maker;
      // One at a time: the executor answers a second picture asked for meanwhile with the first.
      value.making = value.making.then(() => maker({prompt: words, aspect})).then(output => api.finish(owner, asset.id, output), () => api.finish(owner, asset.id, {isError: true})).catch(() => {});
      return asset.id;
    },
    /**
     * The call of session `from` goes on as session `to`: its shelf with it, the things still being made
     * included. Not when the new session already has things of its own. True when it was carried over.
     */
    adopt(to, from) {
      const old = owners.get(from), fresh = owners.get(to);
      if (!old || to === from || fresh && (fresh.assets.length || fresh.photos.length)) return false;
      api.clearCamera(from);
      if(old.focus)old.focus.order=0; // New session starts numbering requests from one.
      old.watchers = fresh?.watchers ?? new Set(); old.maker = fresh?.maker ?? null; old.turns = new Map(); old.touched = now();
      owners.delete(from); owners.set(to, old);
      heirs.set(from, to);
      while (heirs.size > 64) heirs.delete(heirs.keys().next().value);
      changed(to, old);
      return true;
    },
    /** The session a call goes on as (itself, where it was not lost). */
    heir: heirOf,
    forget(owner) { owners.delete(owner); },
  };
  return api;
}
