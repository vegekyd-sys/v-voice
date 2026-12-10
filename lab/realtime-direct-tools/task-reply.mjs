// What V says when the host hands a caller's task on for a voice model that made no call itself (task-promise.mjs,
// SeedRealtime and SeedDuplex: they speak only to the caller's audio, so the line is written here and said in V's
// voice). There are no fixed lines: a quick text model writes it from the call as it is, or nothing is said and the
// page's task status is all the caller gets (Tianyi: no hardcoded words in any agent product).
const GUIDE = [
  '你是电话里的 V，正在和来电者通话。来电者刚才要的事，系统已经替你交出去，正在查或在办，结果回来会接着告诉来电者。',
  '写 V 现在接着说的一句话：很短的口语，after 为空时 5 到 16 个字，第一人称，接住对话现场，让来电者知道你在去查或去办这件事。',
  'said 是 V 这一轮已经说过的话。说过的不要重复；V 已经给了一个没核实的答案，这句话就是要去核实它；V 刚问了来电者一个问题，这句话不再追问，而是说先去查。',
  // (Candidate ask-first, call 86d4b442, 12/09: asked to check, the voice model called nothing and said "核对结果出来了，没有新发布".)
  'said 里 V 说已经核过、查到了、结果出来了，可这一轮其实什么都没查，这句话先老实改口（刚才那句还不算真核过），再说现在去仔细核。',
  'after 不为空时，它是这件事交出去以后的情况（事实，不是台词）：这句话还要照 after 说的把来电者该知道的揉进去（让他感到你这就动手去做，并且明白这要一会儿、不用在电话上干等），用这通电话自己的说法，不套用 after 的原话，这时可以说到 50 个字。',
  '不能说已经查到、办好、有结果；不提后台、系统、交接、模型；不报具体分钟数。只输出这一句话本身，不加引号或解释。',
].join('\n');

/**
 * `complete({messages, signal})` yields text (the board's quick text model). `write({request, said, dialogue})`
 * resolves the line, or '' when the model is slow, fails or writes nothing usable: then nothing is said.
 */
export function createTaskReplyWriter({complete, timeoutMs = 2500, audit = () => {}, now = Date.now} = {}) {
  if (!complete) return null;
  // `after`: what happens to the task after the call (call-handoff.mjs handoffFacts), when the caller is to hear it.
  return async function write({request = '', said = '', dialogue = '', after = ''} = {}) {
    const started = now(), controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
    let line = '', why = '';
    try {
      let text = '';
      for await (const chunk of complete({messages: [{role: 'system', content: GUIDE}, {role: 'user', content: JSON.stringify({request: String(request).slice(0, 400), said: String(said).slice(0, 600), dialogue: String(dialogue).slice(-900), ...(after ? {after: String(after).slice(0, 400)} : {})})}], signal: controller.signal})) text += chunk;
      line = text.trim().split(/\n/u)[0].replace(/^["“「『]|["”」』]$/gu, '').trim();
      if (Array.from(line).length > (after ? 70 : 40)) { why = 'too-long'; line = ''; }
    } catch { why = controller.signal.aborted ? 'timeout' : 'failed'; }
    finally { clearTimeout(timer); }
    audit({type: 'task.reply-written', chars: Array.from(line).length, ...(why ? {why} : {}), durationMs: now() - started});
    return line;
  };
}
