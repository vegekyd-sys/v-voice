// The voice model's phone tool: one tool, which hands a whole task to Poki's own agent on the owner's
// iPhone through V's iphone_ask_poki (worker.mjs). The backend V has the phone's own tools (iphone_look,
// iphone_do, iphone_skills, iphone_ask_poki) from Gateway directly. The voice model decides what to ask
// for; nothing here decides by words. Poki asks the owner on the phone before it sends, pays or deletes.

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

/** Validates one voice tool call; returns {task} or throws. */
export function iphoneCall(name, args = {}) {
  if (name !== 'iphone_task') throw Error('未知的手机工具');
  const task = typeof args.task === 'string' ? args.task.trim() : '';
  if (!task || task.length > 300) throw Error('需要一句不超过300字的手机任务');
  return {task};
}
