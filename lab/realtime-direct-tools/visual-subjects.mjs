// Who has to be in a picture the voice model asks create_visual for: V itself, and what the caller's
// camera shows right now. The voice model names them in `images` (`v`, `camera`) and often leaves one
// out: on 12/04 a group photo asked for on the camera came out with neither (Candidate) or without V
// (production, twice in one call, the caller pointing it out). A decision model reads the caller's own
// words and answers each question with a probability; no word list decides it.

const QUESTIONS = Object.freeze({
  withV: {
    predicate: '来电者要做的这张图或这段视频里，是不是要出现 V 自己？',
    instructions: 'V 是通话里的语音助手，有自己的形象。要 V 和来电者或在场的人合影、同框，把 V 放进画面或场景，画 V 或 V 在做某事，都是要出现 V。只让 V 去画、改、做别的东西，画面里不需要 V 本人，是不要。看来电者的原话和前后几句，V 写的 prompt 只作参考。',
  },
  withCamera: {
    predicate: '来电者要做的这张图或这段视频，是不是要用来电者镜头此刻拍到的画面？',
    instructions: '镜头此刻拍到的是来电者面前的真人和东西。要和 V 合影，把“我、我们、这个、眼前的东西”放进图里，照着镜头里的样子做，都是要用镜头画面。只凭文字凭空画，或改屏幕上已经做好的图，是不要。cameraOn 为 false 时镜头没开，回答否。看来电者的原话和前后几句，V 写的 prompt 只作参考。',
  },
});

export const VISUAL_SUBJECT_PURPOSE = '判断来电者要做的图片或视频里必须出现谁。只做判断，不生成回复，不执行任何操作。';

/** What the decision model sees: the caller's words, what V asked to have made, and whether a camera picture exists. */
export function visualSubjectState({request = '', recent = [], prompt = '', kind = 'image', cameraOn = false} = {}) {
  return {
    purpose: VISUAL_SUBJECT_PURPOSE,
    request: String(request ?? '').slice(0, 300),
    recent: recent.slice(-4).map(turn => ({role: turn.role === 'user' ? '来电者' : 'V', text: String(turn.text ?? '').slice(0, 160)})),
    prompt: String(prompt ?? '').slice(0, 300),
    kind: kind === 'video' ? 'video' : 'image',
    cameraOn: cameraOn === true,
  };
}

/**
 * `evaluate(state, {name: {type:'noul', instructions, predicate}}, signal)`: a Decisions evaluator (floor-judge.mjs
 * createOpenAIDecisionEvaluator, or voice-decision-router.mjs createJevEvaluator). One question per call,
 * the two in parallel. Resolves to {withV, withCamera, probabilities, ms}; a question with no usable answer
 * in time is null (nothing is added for it).
 */
export function createVisualSubjectsJudge({evaluate, threshold = 0.6, timeoutMs = 1500, now = () => performance.now()} = {}) {
  if (typeof evaluate !== 'function') throw Error('a decision evaluator is required');
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) throw Error('invalid threshold');
  return async function judge(input, {ask = ['withV', 'withCamera']} = {}) {
    const started = now(), state = visualSubjectState(input);
    const probabilities = Object.fromEntries(await Promise.all(ask.filter(name => QUESTIONS[name]).map(async name => {
      // Its own timer as well as the signal's: an evaluator that does not stop on the signal still gives up in time.
      const controller = new AbortController();
      let timer;
      try {
        const raw = await Promise.race([
          evaluate(state, {[name]: {type: 'noul', ...QUESTIONS[name]}}, controller.signal),
          new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs); }),
        ]);
        const answer = raw?.answers?.[name];
        const value = answer?.type === 'noul' ? answer.noul : null;
        return [name, Number.isFinite(value) && value >= 0 && value <= 1 ? value : null];
      } catch { return [name, null]; } finally { clearTimeout(timer); }
    })));
    const decided = name => probabilities[name] == null ? null : probabilities[name] >= threshold;
    return {withV: decided('withV'), withCamera: decided('withCamera'), probabilities, ms: Math.round(now() - started)};
  };
}

/**
 * The images of a create_visual call once the judgement is in. Only a call that names nothing else (no picture
 * made or found on the screen: one named means the caller pointed at it) is filled in; the camera's picture goes
 * first (it is the scene), V after it as a reference. At most four, as create_visual takes.
 */
export function withVisualSubjects(listed, verdict, {cameraName = 'camera', selfName = 'v', cameraOn = false,
  isCamera = name => String(name).trim().toLowerCase() === 'camera', isSelf = name => String(name).trim().toLowerCase() === 'v'} = {}) {
  const images = Array.isArray(listed) ? listed.map(String) : [];
  if (images.some(name => !isCamera(name) && !isSelf(name))) return {images, added: []};
  const added = [];
  let out = images.slice();
  if (verdict?.withCamera === true && cameraOn && !out.some(isCamera)) { out = [cameraName, ...out]; added.push(cameraName); }
  if (verdict?.withV === true && !out.some(isSelf)) { out = [...out, selfName]; added.push(selfName); }
  return {images: out.slice(0, 4), added};
}
