// The voice model's phone tool: one tool, which hands a whole task to Poki's own agent on the owner's
// iPhone through V's iphone_ask_poki (worker.mjs). The backend V has the phone's own tools (iphone_look,
// iphone_do, iphone_skills, iphone_ask_poki) from Gateway directly. The voice model or a scoped turn decision requests a task. Poki asks the owner on the phone before it sends, pays or deletes.

const object = (properties, required = []) => ({type: 'object', properties, required, additionalProperties: false});
const str = (description, maxLength = 200) => ({type: 'string', description, maxLength});

export const IPHONE_TOOLS = [
  {type: 'function', name: 'iphone_task',
    description: '仅用于用户本人的 iPhone。V 的专用机用后台的 tianyi-iphone，不能用此工具或在两台设备之间自动切换。把一件事交给本人手机上的 Poki 去办：打开 App 搜索、放歌或播客、看屏幕回答问题、写消息等。task 写成一句完整的话，包含 App、名字和要输入的原文；Poki 不能反问。accepted:true 表示已接单，执行结果另行返回。Poki 发消息、付款、删除前会在手机上请用户本人确认。',
    parameters: object({task: str('要在手机上做的事，一句完整的话，保留用户指定的对象和限制', 300)}, ['task'])},
];
export const IPHONE_TOOL_NAMES = new Set(IPHONE_TOOLS.map(tool => tool.name));

/** For a model that cancels a function call not out within about a second (shortToolCalls, SeedRealtime): a short task line. */
export function shortIphoneTool(tool) {
  const task = tool.parameters.properties.task;
  return {...tool, parameters: {...tool.parameters, properties: {task: {...task, maxLength: 80, description: task.description + '，不超过80字'}}}};
}

export const IPHONE_ROUTING = '用户明确要求在自己的 iPhone 上操作时，本轮立即调用 iphone_task，先调用再回应。用户让你挑就直接交给手机选，不追问可选偏好。只有缺少执行必需的信息才问一句。不得改用联网、后台或其他工具。只有工具明确返回 accepted:true 才能说手机已接单。无回执不能说已交、已开始或已完成。进度只按回执说，不能猜测屏幕、步骤、时间或效果。追问、复述、催促和补充偏好都不再下单，不能声称已修改原任务。结果自动回来，只按终态如实说，未知不重试。不要改动已有笔记、购买或绕过本人的操作确认。';

/** Validates one voice tool call; returns {task} or throws. */
export function iphoneCall(name, args = {}) {
  if (name !== 'iphone_task' || !args || Object.keys(args).some(key=>key!=='task')) throw Error('未知的手机工具');
  const task = typeof args.task === 'string' ? args.task.trim() : '';
  if (!task || task.length > 300) throw Error('需要一句不超过300字的手机任务');
  return {task};
}
