// Discussion mode: once V has thought something through with explain_on_board in this call, the voice model is told so.
//
// A candidate call (12-12, SeedRealtime, lessons on the ultrafast writer): in a seven-minute discussion the writer gave
// four answers, but the caller's follow-ups (asking for more, a new angle, a push back) were all answered by the voice
// model on its own, from what it had just read out; Tianyi wanted to go on talking with the writer. The tool's result
// had said the result would be "播报" later, and so the voice model spoke of the writer as someone else it was waiting
// for ("等它……").
//
// Tianyi (12-12): no host-made pause, no audio held while a model decides. The voice model is told, in its context,
// that a discussion is on and that it is V who thinks: it answers a follow-up by thinking again, saying only a short
// line of its own while it does. Whether that works is measured, not assumed: each caller turn while a discussion is
// on is judged afterwards by a decision model (observation only) and logged with whether it went to the writer.

/** The line in the voice model's instructions while nothing is being discussed. */
export const DISCUSSION_NONE = '讨论：现在没有正在讨论的话题。';

/** The same line once V has thought a topic through with explain_on_board. */
export const discussionContext = topic => `讨论：你和用户正在讨论「${Array.from(String(topic ?? '').replace(/\s+/gu, ' ').trim()).slice(0, 80).join('')}」，刚才那段是你调用 explain_on_board 想好了再说的。他接着这件事追问、反驳、要你多想一点、换个角度时，也先调用 explain_on_board 想一想再答，开口只用你自己的话短短应一声；确认、闲聊、查一个事实、告别，照常直接回答。`;

/** What the voice model is told while V thinks: it is V thinking, not someone it waits for. */
export const THINKING_ACK = '你正在自己想这件事，几秒后想好的话会回到这里，由你接着说。现在只用你自己的话短短应一声，不说内容，说完就停。';
/** For a model that has already said its line before calling (GPT Live). */
export const THINKING_NOTE = '你正在自己想这件事，几秒后想好的话会回到这里，由你接着说。在那之前不要自己讲内容，也不用再说话。';

const QUESTION = Object.freeze({
  predicate: '来电者这句话是不是在接着 V 刚才想好说出来的那段看法往下讨论（追问、反驳、要 V 多想一点、换个角度、提出新的条件），需要 V 再想一想才答得好？确认、附和、闲聊、只查一个事实、叫停、告别都答否。',
  instructions: 'V 是通话里的语音助手。topic 是 V 刚才想好并说出来的那段看法所讲的事，turn 是来电者刚说的话（语音识别，可能有错字），dialogue 是最近几轮对话。只判断来电者这一句，不评价 V 怎么答的。',
});

/** `evaluate(state, {discussion: question}, signal)`: a Decisions evaluator (floor-judge.mjs createOpenAIDecisionEvaluator). */
export function createDiscussionJudge({evaluate, threshold = 0.5, timeoutMs = 2500, now = () => performance.now()} = {}) {
  if (typeof evaluate !== 'function') throw Error('a decision evaluator is required');
  return async function judge({topic = '', turn = '', dialogue = ''} = {}) {
    const started = now(), controller = new AbortController();
    let timer;
    try {
      const raw = await Promise.race([
        evaluate({purpose: '判断来电者这一句是不是在接着刚才的讨论往下谈、需要 V 再想一想。只做判断，不生成回复，不执行任何操作。',
          topic: String(topic).slice(0, 200), turn: String(turn).slice(0, 400), dialogue: String(dialogue).slice(-900)},
        {discussion: {type: 'noul', ...QUESTION}}, controller.signal),
        new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs); }),
      ]);
      const answer = raw?.answers?.discussion, value = answer?.type === 'noul' ? answer.noul : null;
      const probability = Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
      return {discussion: probability == null ? null : probability >= threshold, probability, ms: Math.round(now() - started)};
    } catch { return {discussion: null, probability: null, ms: Math.round(now() - started)}; } finally { clearTimeout(timer); }
  };
}

/**
 * The call's discussion: what is being discussed, and an observation of each caller turn while it is on. Nothing here
 * holds, drops or routes anything. `user(text)` for each final caller turn, `thought()` when explain_on_board is called,
 * `discussed(topic)` when V has said what it thought, `close()` at the end of the call. Each turn is logged once both
 * its verdict and its outcome are known: `discussion.turn` {discussion, probability, ms, toWriter}.
 */
export function createDiscussionWatch({judge = null, audit = () => {}, dialogue = () => ''} = {}) {
  let topic = null, open = null, turns = 0;
  const report = entry => {
    if (entry.reported || !entry.done || entry.verdict === undefined) return;
    entry.reported = true;
    audit({type: 'discussion.turn', turn: entry.n, discussion: entry.verdict?.discussion ?? null, probability: entry.verdict?.probability ?? null, ms: entry.verdict?.ms ?? null, toWriter: entry.toWriter});
  };
  const finish = () => { if (!open) return; open.done = true; report(open); open = null; };
  return {
    get topic() { return topic; },
    discussed(next) { const value = String(next ?? '').trim(); if (value) topic = value; },
    user(text) {
      finish();
      const value = String(text ?? '').trim();
      if (!topic || !value) return;
      const entry = open = {n: ++turns, toWriter: false, done: false, verdict: judge ? undefined : null};
      if (!judge) return;
      Promise.resolve().then(() => judge({topic, turn: value, dialogue: String(dialogue() ?? '')})).catch(() => null)
        .then(verdict => { entry.verdict = verdict ?? null; report(entry); });
    },
    thought() { if (open) open.toWriter = true; },
    close() { finish(); },
  };
}
