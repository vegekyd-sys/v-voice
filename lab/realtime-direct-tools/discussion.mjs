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
// on is judged by a decision model and logged with whether it went to the writer.
//
// The next candidate call (12-12, 13:01) showed two things. The voice model said its short line before calling and then a
// second one when the tool's result told it to "短短应一声": every thought was announced twice. So the line it gets
// depends on whether it already spoke this turn (THINKING_QUIET). And twice it said it would think about a discussion turn
// and called nothing: once the backend took the turn instead (31 s against the writer's 4), once there were 17 s of
// silence. The judge had both right (0.98). So when the judge says a turn carries the discussion on and V's reply closed
// having said no more than a short line, the host starts the writer with the caller's words (`start`): V has already
// said its line, so nothing is held and no pause is made. A reply that answered at length is left alone.

/** The line in the voice model's instructions while nothing is being discussed. */
export const DISCUSSION_NONE = '讨论：现在没有正在讨论的话题。';

/** The same line once V has thought a topic through with explain_on_board. */
// (The call comes first: "先……想一想，开口只用……应一声" was read by the voice model as a line to say, and twice it said
// the line and called nothing, 12-12 13:01.)
export const discussionContext = topic => `讨论：你和用户正在讨论「${Array.from(String(topic ?? '').replace(/\s+/gu, ' ').trim()).slice(0, 80).join('')}」，刚才那段是你调用 explain_on_board 想好了再说的。他接着这件事追问、反驳、说出自己的看法、要你多想一点、换个角度时，不要自己先回答：调用 explain_on_board 去想，调用前只应一声。确认、闲聊、查一个事实、告别，照常直接回答。`;

/** What a model that takes typed turns is told when it said it would think and called nothing (not the caller speaking). */
export const DISCUSSION_NUDGE = '系统执行检查（不是新的用户请求）：来电者刚才是在接着讨论往下谈，你还没有调用 explain_on_board 去想。现在调用它，topic 写来电者刚才的话；不用再说话。';

/** A reply this short is a line said while thinking, not an answer (a thinking line said twice was 29-58 characters, 12-12). */
export const SHORT_REPLY_CHARS = 60;

/**
 * What V said of its own while the writer worked, past which the writer's answer is not said after it: the caller
 * would hear the same thing twice (12-12 14:06). A line said while thinking is far shorter.
 */
export const OWN_ANSWER_CHARS = 80;

/**
 * What the voice model is told while V thinks: no one else it waits for, and nothing for it to answer itself.
 * (A synthetic call on the candidate, 12-12 14:06: told "你正在自己想这件事……由你接着说", SeedRealtime acted the thinking
 * out in the same reply, "……想清楚了，……", and answered the question itself; the writer's answer was then read after it,
 * 25-38 s late, and once it called the tool a second time. It is told plainly that the answer will be said for it.)
 */
export const THINKING_ACK = '想好的话几秒后会用你的声音直接说给用户。现在只用你自己的话短短应一声（不说内容），然后停下：不要自己回答这个问题，也不要再调用工具。';
/** The same when V has already said its line this turn: it says nothing more until the answer is back. */
export const THINKING_QUIET = '想好的话几秒后会用你的声音直接说给用户。你已经应过一声了：现在停下，不要再说话，不要自己回答这个问题，也不要再调用工具。';
/** The result of a second call for the same turn (the voice model called twice, 12-12 14:06, then answered itself). */
export const THINKING_AGAIN = '这件事已经在想了，想好的话几秒后会用你的声音直接说给用户。不要再调用，也不要自己回答这个问题；现在不用再说话。';
/** For a model that has already said its line before calling (GPT Live). */
export const THINKING_NOTE = '想好的话几秒后就给你。在那之前不要自己讲内容，也不用再说话。';

const QUESTION = Object.freeze({
  predicate: '来电者这句话是不是在接着 V 刚才想好说出来的那段看法往下讨论（追问、反驳、要 V 多想一点、换个角度、提出新的条件），需要 V 再想一想才答得好？确认、附和、闲聊、只查一个事实、叫停、告别都答否。',
  instructions: 'V 是通话里的语音助手。topic 是 V 刚才想好并说出来的那段看法所讲的事，turn 是来电者刚说的话（语音识别，可能有错字），dialogue 是最近几轮对话。只判断来电者这一句，不评价 V 怎么答的。',
});

/** `evaluate(state, {discussion: question}, signal)`: a Decisions evaluator (floor-judge.mjs createOpenAIDecisionEvaluator). */
// (Threshold 0.4: on the 12-12 calls and probes, discussion turns scored 0.43-0.99 and "哎。" 0.05; two plain follow-ups,
// "有没有更厉害的" and "还有什么人群可以去试", scored 0.44 and 0.43.)
export function createDiscussionJudge({evaluate, threshold = 0.4, timeoutMs = 2500, now = () => performance.now()} = {}) {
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
 * The call's discussion: what is being discussed, and each caller turn while it is on. `user(text)` for each final
 * caller turn, `said(text)` for what V says in its own reply, `thought()` when explain_on_board is called, `discussed(topic)`
 * when V has said what it thought, `tick()` often, `close()` at the end of the call. `start({turn})` (optional) is called at
 * most once a turn, when the turn was judged to carry the discussion on, V's reply has closed (`state().replyOpen` false),
 * it said no more than a short line and nothing called the writer. Each turn is logged once its verdict and its outcome
 * are known: `discussion.turn` {discussion, probability, ms, toWriter, started}.
 */
export function createDiscussionWatch({judge = null, audit = () => {}, dialogue = () => '', start = null, state = () => ({}), shortChars = SHORT_REPLY_CHARS} = {}) {
  let topic = null, open = null, turns = 0;
  const report = entry => {
    if (entry.reported || !entry.done || entry.verdict === undefined) return;
    entry.reported = true;
    audit({type: 'discussion.turn', turn: entry.n, discussion: entry.verdict?.discussion ?? null, probability: entry.verdict?.probability ?? null, ms: entry.verdict?.ms ?? null, toWriter: entry.toWriter, ...(entry.started ? {started: true} : {})});
  };
  const finish = () => { if (!open) return; open.done = true; report(open); open = null; };
  return {
    get topic() { return topic; },
    discussed(next) { const value = String(next ?? '').trim(); if (value) topic = value; },
    user(text) {
      finish();
      const value = String(text ?? '').trim();
      if (!topic || !value) return;
      const entry = open = {n: ++turns, text: value, said: '', toWriter: false, started: false, done: false, verdict: judge ? undefined : null};
      if (!judge) return;
      Promise.resolve().then(() => judge({topic, turn: value, dialogue: String(dialogue() ?? '')})).catch(() => null)
        .then(verdict => { entry.verdict = verdict ?? null; report(entry); });
    },
    thought() { if (open) open.toWriter = true; },
    /** V used another tool this turn (a lookup, a hand-on): its reply is its own, and is left alone. */
    acted() { if (open) open.acted = true; },
    said(text) { if (open && !open.toWriter) open.said += String(text ?? '').trim(); },
    /** Whether this turn may still be taken by the writer: another check (task-promise.mjs) waits for it. */
    holds() { return Boolean(start && open && !open.toWriter && !open.started && !open.acted && open.verdict === undefined); },
    tick() {
      const entry = open;
      if (!start || !entry || entry.toWriter || entry.started || entry.acted || entry.verdict?.discussion !== true) return;
      const now = state() ?? {};
      if (now.current === false || now.ending || now.busy || now.replyOpen || now.userSpeaking) return;
      if (Array.from(entry.said).length > shortChars) return;
      entry.started = entry.toWriter = true;
      start({turn: entry.text, said: entry.said});
    },
    close() { finish(); },
  };
}
