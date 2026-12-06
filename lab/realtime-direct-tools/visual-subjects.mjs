// Who has to be in a picture the voice model asks create_visual for: V itself, and what the caller's
// camera shows right now. The voice model names them in `images` (`v`, `camera`) and often leaves one
// out: on 12/04 a group photo asked for on the camera came out with neither (Candidate) or without V
// (production, twice in one call, the caller pointing it out). A decision model reads the caller's own
// words and answers each question with a probability; no word list decides it.
// When V works from a picture already on the screen the same model is asked too (12/06 production: another version
// asked for right after a new picture went up was made from the older picture V named, and without V's own look though
// the caller asked for V to change): whether the caller means the newest picture instead, and whether V's own look is
// wanted as well.

const QUESTIONS = Object.freeze({
  withV: {
    predicate: '来电者要做的这张图或这段视频里，是不是要出现 V 自己？',
    instructions: 'V 是通话里的语音助手，有自己的形象。要 V 和来电者或在场的人合影、同框，把 V 放进画面或场景，画 V 或 V 在做某事，都是要出现 V。只让 V 去画、改、做别的东西，画面里不需要 V 本人，是不要。看来电者的原话和前后几句，V 写的 prompt 只作参考。',
  },
  withCamera: {
    predicate: '来电者要做的这张图或这段视频，是不是要用来电者镜头此刻拍到的画面？',
    instructions: '镜头此刻拍到的是来电者面前的真人和东西。要和 V 合影，把“我、我们、这个、眼前的东西”放进图里，照着镜头里的样子做，都是要用镜头画面。只凭文字凭空画，或改屏幕上已经做好的图，是不要。cameraOn 为 false 时镜头没开，回答否。看来电者的原话和前后几句，V 写的 prompt 只作参考。',
  },
  // Asked only when V works from a picture already on the screen (screen.named): whether V's own look is wanted as well.
  selfReference: {
    predicate: '这次除了屏幕上那张图（screen.named），是不是还要拿 V 自己的形象当参考？',
    instructions: 'V 是通话里的语音助手，有自己的形象（常驻参考图）。来电者要的改动和 V 本人有关——把 V 加进这张图，让 V 变成别的样子（比如变成小精灵、换衣服），按 V 自己的样子画——要。只改图里别的东西、换风格、做成视频，图里原来的样子不用动，是不要。看来电者的原话和前后几句，V 写的 prompt 只作参考。',
  },
  // Asked only when V named an older picture than the newest one on the screen (screen.latest).
  latestBase: {
    predicate: '来电者这次要拿来改或接着做的那张图，是不是屏幕上最新的那张（screen.latest），而不是 V 选的那张（screen.named）？',
    instructions: '屏幕上有几张这通电话里做好的图，screen 里写了 V 选的那张和最新的那张各画了什么。来电者让“再做一张”“改一下”“这张”“在这个基础上”，又没有另外指出是哪一张时，指的是他刚看到的最新那张。来电者明确说了是更早的那张（按顺序、按内容点出来），或者他描述要保留的东西只有 V 选的那张里有，才是 V 选的那张。看来电者的原话和前后几句，V 写的 prompt 只作参考。',
  },
  // Asked only when V names no picture on the screen while one is there (screen.latest).
  fromLatest: {
    predicate: '来电者这次要的，是不是在屏幕上最新那张图（screen.latest）的基础上再做的一版？',
    instructions: '屏幕上已经有这通电话里做好的图，screen.latest 写了最新那张画了什么。来电者让“再做一张”“再来一版”“改一下”，要保留图里的人或东西不变、只改其中一处，或者接着刚才那张往下做，是在最新那张上做。要一张和屏幕上的图无关的新图，或者要照镜头此刻的样子重新拍，不是。看来电者的原话和前后几句，V 写的 prompt 只作参考。',
  },
});

export const VISUAL_SUBJECT_PURPOSE = '判断来电者要做的图片或视频里必须出现谁。只做判断，不生成回复，不执行任何操作。';

const picture = item => item && typeof item.id === 'string' ? {id: item.id.slice(0, 12), what: String(item.what ?? '').slice(0, 200)} : null;

/**
 * What the decision model sees: the caller's words, what V asked to have made, whether a camera picture exists, and
 * (`screen`, when V works from a picture on the screen) what the picture V named and the newest one show.
 */
export function visualSubjectState({request = '', recent = [], prompt = '', kind = 'image', cameraOn = false, screen = null} = {}) {
  const named = picture(screen?.named), latest = picture(screen?.latest);
  return {
    purpose: VISUAL_SUBJECT_PURPOSE,
    request: String(request ?? '').slice(0, 300),
    recent: recent.slice(-4).map(turn => ({role: turn.role === 'user' ? '来电者' : 'V', text: String(turn.text ?? '').slice(0, 160)})),
    prompt: String(prompt ?? '').slice(0, 300),
    kind: kind === 'video' ? 'video' : 'image',
    cameraOn: cameraOn === true,
    ...(named || latest ? {screen: {...(named ? {named} : {}), ...(latest ? {latest} : {})}} : {}),
  };
}

/**
 * `evaluate(state, {name: {type:'noul', instructions, predicate}}, signal)`: a Decisions evaluator (floor-judge.mjs
 * createOpenAIDecisionEvaluator, or voice-decision-router.mjs createJevEvaluator). One question per call, those
 * asked (`ask`) in parallel. Resolves to {withV, withCamera, selfReference, latestBase, probabilities, ms}; a question
 * not asked, or with no usable answer in time, is null (nothing is changed for it).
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
    return {...Object.fromEntries(Object.keys(QUESTIONS).map(name => [name, decided(name)])), probabilities, ms: Math.round(now() - started)};
  };
}

/**
 * The images of a create_visual call once the judgement is in. The camera's picture goes first when nothing on the
 * screen is named (it is the scene) and right after the picture worked from when one is; V goes last, as a reference
 * (`withV` for a call working from nothing on the screen, `selfReference` for one that does). With `latest`: `latestBase`
 * puts the newest picture in place of the one named, `fromLatest` puts it first when none is named. At most four.
 * Returns {images, added, base}: `base` is {from, to} when the picture worked from was changed.
 */
export function withVisualSubjects(listed, verdict, {cameraName = 'camera', selfName = 'v', cameraOn = false, latest = null,
  isCamera = name => String(name).trim().toLowerCase() === 'camera', isSelf = name => String(name).trim().toLowerCase() === 'v'} = {}) {
  let out = Array.isArray(listed) ? listed.map(String) : [];
  const other = name => !isCamera(name) && !isSelf(name), added = [];
  let base = null;
  const first = out.findIndex(other);
  if (verdict?.latestBase === true && latest && first >= 0 && out[first] !== latest && !out.includes(latest)) {
    base = {from: out[first], to: latest};
    out[first] = latest;
  } else if (verdict?.fromLatest === true && latest && first < 0) {
    base = {from: null, to: latest};
    out = [latest, ...out];
  }
  const worksFrom = out.some(other);
  if (verdict?.withCamera === true && cameraOn && !out.some(isCamera)) {
    const at = worksFrom ? out.findIndex(other) + 1 : 0;
    out = [...out.slice(0, at), cameraName, ...out.slice(at)]; added.push(cameraName);
  }
  if ((worksFrom ? verdict?.selfReference : verdict?.withV) === true && !out.some(isSelf)) { out = [...out, selfName]; added.push(selfName); }
  return {images: out.slice(0, 4), added, base};
}
