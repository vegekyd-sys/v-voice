// While a task V handed to its backend is still running, V's own reply must not say it is done or give its result:
// the voice model has none yet. On 12/05 (Candidate, SeedRealtime) the caller said "对，是这样" during a calendar
// lookup and V answered "对，是4个，刚才那个数已经对上了", then "后台查到的结果是4个会议", with the task still at work.
// The words of the reply decided this before (result-presentation.mjs claimsCompletion), and missed it. For models
// with the `taskClaims: 'judged'` trait a decision model reads V's line and the task, and answers with a probability.

const QUESTION = Object.freeze({
  predicate: '后台任务还在做、结果还没回来。V 这句话是不是在说这件事已经做完，或者说出了它的结果（具体内容、数量、结论）？',
  instructions: 'V 是通话里的语音助手，把一件事交给了后台，后台还没给结果。说“做好了、查到了、结果是……”，或直接报出一个数、一个结论、一份内容，都是是。说还在做、等一下、正在查、马上告诉你，聊别的事，回答和这件事无关的问题，都是否。只看 V 这句话和这件事本身。',
});

export const PENDING_CLAIM_PURPOSE = '判断语音助手 V 的一句话是不是在后台任务完成之前就说了它的结果。只做判断，不生成回复，不执行任何操作。';

/** `evaluate(state, {claims: question}, signal)`: a Decisions evaluator (floor-judge.mjs createOpenAIDecisionEvaluator). */
export function createPendingClaimJudge({evaluate, threshold = 0.6, timeoutMs = 1500, now = () => performance.now()} = {}) {
  if (typeof evaluate !== 'function') throw Error('a decision evaluator is required');
  return async function judge({task = '', said = ''} = {}) {
    const started = now(), controller = new AbortController();
    let timer;
    try {
      const raw = await Promise.race([
        evaluate({purpose: PENDING_CLAIM_PURPOSE, task: String(task ?? '').slice(0, 300), said: String(said ?? '').slice(0, 300)}, {claims: {type: 'noul', ...QUESTION}}, controller.signal),
        new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs); }),
      ]);
      const answer = raw?.answers?.claims, value = answer?.type === 'noul' ? answer.noul : null;
      const probability = Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
      return {claims: probability == null ? null : probability >= threshold, probability, ms: Math.round(now() - started)};
    } catch { return {claims: null, probability: null, ms: Math.round(now() - started)}; } finally { clearTimeout(timer); }
  };
}

/** How much of V's reply is enough to judge: a few words, or the whole line once it is final. */
export const PENDING_CLAIM_MIN_CHARS = 8;
