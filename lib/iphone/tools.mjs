// The phone toolset: one tool for the voice model, which hands a whole task to Poki's own agent on
// the owner's iPhone (worker.mjs), and raw look/do plus the same hand-off for the backend V. The
// voice model decides what to ask for; nothing here decides by words. Poki asks the owner on the
// phone before it sends, pays or deletes.
import {readFileSync, statSync} from 'node:fs';
import {parseConnectorURL} from './poki-relay.mjs';

const object = (properties, required = []) => ({type: 'object', properties, required, additionalProperties: false});
const str = (description, maxLength = 200) => ({type: 'string', description, maxLength});

export const IPHONE_TOOLS = [
  {type: 'function', name: 'iphone_task',
    description: '把一件要在用户本人 iPhone 上做的事交给手机上的 Poki 去办：打开 App 搜索、放歌或播客、看屏幕回答问题、写消息等。task 写成一句完整的话，包含 App、名字和要输入的原文；Poki 不能反问。调用后用一句话告诉用户已经交给手机，结果回来会自动告诉你，在那之前不要说已经办好。Poki 发消息、付款、删除前会在手机上请用户本人确认。',
    parameters: object({task: str('要在手机上做的事，一句完整的话，例如“在QQ音乐里放一首周杰伦的歌”', 300)}, ['task'])},
];
export const IPHONE_TOOL_NAMES = new Set(IPHONE_TOOLS.map(tool => tool.name));

/** For a model that cancels a function call not out within about a second (shortToolCalls, SeedRealtime): a short task line. */
export function shortIphoneTool(tool) {
  const task = tool.parameters.properties.task;
  return {...tool, parameters: {...tool.parameters, properties: {task: {...task, maxLength: 80, description: task.description + '，不超过80字'}}}};
}

export const IPHONE_ROUTING = '用户要你在他手机上做事（打开 App、搜索、放歌、看屏幕、写消息等）时，用 iphone_task 交给手机上的 Poki，把要做的事写成一句完整的话。交出去后只说一句已经交给手机，结果会自动回来；不要说已经做完，也不要自己重试。需要查资料、写长内容或在电脑和后台办的事，用 delegate_to_v。';

/** Validates one voice tool call; returns [kind, args] or throws. */
export function iphoneCall(name, args = {}) {
  if (name !== 'iphone_task') throw Error('未知的手机工具');
  const task = typeof args.task === 'string' ? args.task.trim() : '';
  if (!task || task.length > 300) throw Error('需要一句不超过300字的手机任务');
  return ['task', {task}];
}

/** The backend V's operations through its call lease: Poki's raw look and do, and the hand-off. */
export function iphoneOperation(operation, args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Invalid arguments');
  if (operation === 'iphone.look') return ['look', {full: args.full === true}];
  if (operation === 'iphone.do') {
    // No actions only to finish: Poki then goes back to the app the task began in.
    if (!Array.isArray(args.actions) || args.actions.length > 20 || (!args.actions.length && args.finish !== true) || typeof args.intent !== 'string' || !args.intent.trim() || args.intent.length > 200) throw Error('iphone.do takes actions (1 to 20, or none with finish) and an intent');
    return ['do', {actions: args.actions, intent: args.intent.trim(), finish: args.finish === true}];
  }
  if (operation === 'iphone.ask') {
    if (args.check === true) return ['ask', {check: true}];
    if (typeof args.task !== 'string' || !args.task.trim() || args.task.length > 1000) throw Error('iphone.ask takes a task (at most 1000 characters) or check: true');
    return ['ask', {task: args.task.trim()}];
  }
  if (operation === 'iphone.skills') return ['skills', skillsArgs(args)];
  throw Error('Unknown iPhone operation');
}

// Poki's skills tool, limited to the skill library. export/import move the whole memory, and
// remember/write_page write the owner's memory pages: not offered.
const SKILL_ACTIONS = new Set(['list', 'show', 'save', 'edit', 'forget']);
function skillsArgs(args) {
  if (!SKILL_ACTIONS.has(args.action)) throw Error('iphone.skills takes action list, show, save, edit or forget');
  const out = {action: args.action};
  for (const [key, max] of [['name', 80], ['description', 300], ['rename', 80], ['steps', 20_000]]) {
    if (args[key] === undefined) continue;
    if (typeof args[key] !== 'string' || args[key].length > max) throw Error(`iphone.skills ${key} is a string of at most ${max} characters`);
    out[key] = args[key];
  }
  for (const key of ['expect', 'read']) {
    if (args[key] === undefined) continue;
    if (!Array.isArray(args[key]) || args[key].length > 20 || args[key].some(x => typeof x !== 'string' || x.length > 200)) throw Error(`iphone.skills ${key} is a list of at most 20 short texts`);
    out[key] = args[key];
  }
  if (args.action !== 'list' && !out.name?.trim()) throw Error(`iphone.skills ${args.action} needs a name`);
  return out;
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
