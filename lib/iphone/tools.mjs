// The phone toolset: four tools the voice model calls once each, and two raw ones for the
// backend V. The voice model decides which tool and what to pass; the tools decide nothing by
// words. Sending is drafted, never pressed: the owner sends it themself.
import {readFileSync, statSync} from 'node:fs';
import {parseConnectorURL} from './poki-relay.mjs';

const object = (properties, required = []) => ({type: 'object', properties, required, additionalProperties: false});
const str = (description, maxLength = 200) => ({type: 'string', description, maxLength});

export const IPHONE_TOOLS = [
  {type: 'function', name: 'iphone_open',
    description: '在用户本人的 iPhone 上打开一个 App，可选直接搜索。例：在大众点评搜附近川菜、打开小宇宙。返回手机读回的结果；用户要看结果时再用 iphone_screen 读屏回答。',
    parameters: object({app: str('App 在手机上显示的名字，如“大众点评”'), query: str('要在 App 里搜索的内容，可省略')}, ['app'])},
  {type: 'function', name: 'iphone_play',
    description: '在用户本人 iPhone 的音乐或播客 App 里找到并播放内容。例：QQ 音乐放某首歌、小宇宙继续听某个播客。用户没说用哪个 App 时先问。',
    parameters: object({what: str('要播放的歌、歌单、专辑或节目'), app: str('App 名字，如“QQ音乐”')}, ['what', 'app'])},
  {type: 'function', name: 'iphone_screen',
    description: '看一次用户 iPhone 当前屏幕（文字和截图），回答“这页上是什么、多少钱、哪家评分高、图里是什么”这类问题。只读，不操作。',
    parameters: object({question: str('用户想从屏幕上知道什么，按用户原意写；只想知道屏幕上有什么时可省略')})},
  {type: 'function', name: 'iphone_send',
    description: '在用户 iPhone 上准备一条消息草稿（微信、短信等），填好后停在发送前，绝不替用户发送。返回 draft_ready 后，把收件人和内容念给用户核对，并请用户本人在手机上点发送。',
    parameters: object({app: str('App 名字，如“微信”'), to: str('联系人或群名，按用户原话'), text: str('消息全文', 1000)}, ['app', 'to', 'text'])},
];
export const IPHONE_TOOL_NAMES = new Set(IPHONE_TOOLS.map(tool => tool.name));

/**
 * For a model that cancels a function call not out within about a second (shortToolCalls, SeedRealtime):
 * the message must be short, and a longer one goes to the backend, which drafts it there.
 */
export function shortIphoneTool(tool) {
  if (tool.name !== 'iphone_send') return tool;
  const properties = {...tool.parameters.properties, text: {...tool.parameters.properties.text, maxLength: 60, description: '消息全文，不超过60字'}};
  return {...tool, description: tool.description + '消息超过60字时不用本工具，交给 delegate_to_v 去写。', parameters: {...tool.parameters, properties}};
}

export const IPHONE_ROUTING = '用户要你在他手机上做事（打开 App、搜索、放歌、看屏幕、写消息）时，直接用 iphone_ 开头的工具，一次调用就会做完并读回结果；不要转交后台。需要边看边找、跨多个 App、或你说不清具体怎么做的手机任务，再交给 delegate_to_v。工具返回 locked 时请用户解锁；返回 unknown 时说明可能已经执行，不要自己重试；付款、转账、下单、删除一律不做，请用户本人操作。';

/** Validates one voice tool call; returns [kind, args] or throws. */
export function iphoneCall(name, args = {}) {
  const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;
  if (name === 'iphone_screen') {
    const question = args.question === undefined || args.question === '' ? undefined : text(args.question, 200);
    if (args.question && !question) throw Error('问题太长');
    return ['screen', question ? {question} : {}];
  }
  if (name === 'iphone_open') {
    const app = text(args.app, 60);
    if (!app) throw Error('需要 App 名字');
    const query = args.query === undefined || args.query === '' ? undefined : text(args.query, 200);
    if (args.query && !query) throw Error('搜索内容太长');
    return ['open', {app, ...(query ? {query} : {})}];
  }
  if (name === 'iphone_play') {
    const app = text(args.app, 60), what = text(args.what, 200);
    if (!app || !what) throw Error('需要 App 和要播放的内容');
    return ['play', {app, what}];
  }
  if (name === 'iphone_send') {
    const app = text(args.app, 60), to = text(args.to, 80), body = text(args.text, 1000);
    if (!app || !to || !body) throw Error('需要 App、收件人和消息内容');
    return ['send', {app, to, text: body}];
  }
  throw Error('未知的手机工具');
}

/** The backend V's operations through its call lease: the four tasks plus raw look and do. */
export function iphoneOperation(operation, args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Invalid arguments');
  if (operation === 'iphone.look') return ['look', {full: args.full === true}];
  if (operation === 'iphone.do') {
    if (!Array.isArray(args.actions) || args.actions.length > 20 || typeof args.intent !== 'string' || !args.intent.trim() || args.intent.length > 200) throw Error('iphone.do takes actions (at most 20) and an intent');
    return ['do', {actions: args.actions, intent: args.intent.trim(), finish: args.finish === true}];
  }
  const tool = {'iphone.open': 'iphone_open', 'iphone.play': 'iphone_play', 'iphone.screen': 'iphone_screen', 'iphone.send': 'iphone_send'}[operation];
  if (!tool) throw Error('Unknown iPhone operation');
  return iphoneCall(tool, args);
}

/**
 * Private config (mode 600): {"phones":[{"owner":"tianyi","connector":"https://<host>/v1/<label>/<secret>/mcp"}]}.
 * The connector URL is the one Poki shows when the owner adds V as a connector.
 */
export function readIphoneConfig(file) {
  if (!file) return null;
  const mode = statSync(file).mode;
  if (mode & 0o077) throw Error('iPhone connector file must be private (chmod 600)');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  const phones = (parsed?.phones ?? []).map(entry => {
    // Preferred: only the label and the secret's hash, so the secret itself never sits on V.
    const connector = entry?.connector ? parseConnectorURL(entry.connector)
      : /^[a-z2-7]{52}$/u.test(entry?.label ?? '') && /^[0-9a-f]{64}$/u.test(entry?.secretHash ?? '') ? {label: entry.label, secretHash: entry.secretHash} : null;
    if (!connector || typeof entry.owner !== 'string' || !entry.owner) throw Error('Invalid iPhone connector entry');
    return {owner: entry.owner, label: connector.label, secretHash: connector.secretHash};
  });
  return {phones};
}
