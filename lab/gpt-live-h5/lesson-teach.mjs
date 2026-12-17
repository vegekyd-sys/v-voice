// A stored lesson is a goal on an ordinary voice call. The voice owns the conversation;
// this service owns only the published screen, playback checkpoint and teacher controls.
import {screenOps} from './lesson-scene.mjs';
import {loose} from './board-scene.mjs';

const clean = (value, limit = 400) => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, limit);

// The lesson as a goal on the call (realtime-direct-tools/call-goal.mjs): the call keeps its tools and its conversation,
// V's own model hears every word and decides, and the lesson's tools change the page and move the lesson on.
export const LESSON_GOAL_INSTRUCTIONS = `# 上课目标
你和孩子一起上课。课堂进度是书签，当前对话优先。像平常说话一样，只说给听众听的内容。
- 讲解时沿用本页讲稿，按顺序自然讲，保留画面对应的关键词，从未讲的地方接着讲。现成课件自动同步。讲稿里的问句顺着讲；讲完一屏有互动题就问一次并调用 lesson_ask 等回答，没有就用 lesson_next。每次只做一个课件动作，问了就等。
- 听到新声音，结合最近几轮判断在跟谁说话、讨论什么。以实际说出口的话为准，课件上的问题不等于已经问过。旁人互评不代表孩子在答题或要求翻页。正在查证或只讲了一半的问题仍是当前话题，优先把它答完；指代不清时围绕最近的问题简短确认。若确实是在回答互动题，具体点评，再用 lesson_next。
- 答疑先给结论和依据，比较时说清双方。结合已有资料判断是否需要查证，遇到可能随版本变化的说法，先核实再否定对方，孩子纠正时重新核实。资料够用就回答，没把握就说明不确定之处。被问进度时交代正在处理的问题和已有发现。
- 自己判断答疑是否结束、听众是否想继续。要恢复讲解时调用 lesson_continue 取回书签，再按返回内容继续。若先询问意愿，等对方回答后再行动。
- 想跳到某一屏：lesson_goto；明确不想上了：lesson_end。
- 「我来讲」模式：老师自己点着课件讲课，你不讲课件、不主动说话。老师开麦跟你说话时，就像平常打电话一样回答（该配图就配图），简短，答完就停，不要接着讲课件；老师让你翻页才用课件工具翻。`;

export const LESSON_GOAL_TOOLS = [
  {type: 'function', name: 'lesson_next', description: '翻到课件的下一屏。讲完一屏（这一屏的问题也问过、他也回答了）时调用；返回下一屏的讲稿，接着把它讲完。', parameters: {type: 'object', properties: {}}},
  {type: 'function', name: 'lesson_ask', description: '登记课堂互动题，只有讲解时已向听众完整提出本页互动题才调用。成功后等待回答。', parameters: {type: 'object', properties: {}}},
  {type: 'function', name: 'lesson_continue', description: '需要继续讲课时，恢复暂停的课件和讲稿。继续回答用户的问题不需要这个操作。', parameters: {type: 'object', properties: {}}},
  {type: 'function', name: 'lesson_goto', description: '跳到课件的第几屏。返回那一屏的讲稿，接着把它讲完。', parameters: {type: 'object', properties: {screen: {type: 'integer', description: '第几屏，从 1 开始'}}, required: ['screen']}},
  {type: 'function', name: 'lesson_end', description: '结束这堂课，回到平常的通话。他明确说不上了、下课、先到这里时调用。', parameters: {type: 'object', properties: {}}},
];

/** Bigrams of the letters alone (no spaces, punctuation or symbols), used to tell whether a script line was said. */
function grams(value) {
  const chars = [...loose(String(value ?? ''))], set = new Set();
  if (chars.length === 1) set.add(chars[0]);
  for (let at = 0; at + 1 < chars.length; at++) set.add(chars[at] + chars[at + 1]);
  return set;
}

/**
 * How many lines of a screen's script have been said, judged by what the voice actually said (it is told the script,
 * and says it in its own words): a line counts once about half of its bigrams were heard, and every line before the
 * last one heard counts as said. (A line the voice left out, as a question it was told not to stop on, or one said
 * too freely to recognise, used to hold the whole page dark until the screen was over.)
 */
export function coveredLines(say, spoken) {
  const heard = grams(spoken);
  let covered = 0;
  (Array.isArray(say) ? say : []).forEach((line, at) => {
    const wanted = [...grams(line)];
    let hit = 0;
    for (const gram of wanted) if (heard.has(gram)) hit++;
    if (wanted.length && hit / wanted.length >= 0.45) covered = at + 1;
  });
  return covered;
}

/** 「下一页」「跳过」: the caller wants the next screen, whatever is left of this one. */
const SKIP = /下一[页屏个张]|翻页|跳过|换一[页屏个]|讲下一|后面的|next/iu;

function lessonSnapshot(lesson) {
  return {
    id: lesson.id, rev: lesson.rev, publishedAt: lesson.publishedAt, title: lesson.title, subtitle: lesson.subtitle || '', audience: lesson.audience || '',
    minutes: lesson.minutes ?? 10, images: structuredClone(lesson.images ?? {}),
    screens: structuredClone(lesson.screens ?? []),
  };
}

export function createTeachService({now = () => Date.now(), log = () => {}, listenMs = 14000, settleMs = 2500, silenceMs = 9000} = {}) {
  let sequence = 0;
  const sessions = new Map();
  const watchers = new Map();  // voice calls watching for a lesson to begin (or change) on them

  function notify(id, value) {
    const set = watchers.get(id);
    if (set) for (const listener of set) { try { listener(value); } catch {} }
  }

  function snapshot(t) {
    const screen = t.lesson.screens[t.index];
    return {
      lessonId: t.lesson.id, title: t.lesson.title, subtitle: t.lesson.subtitle, audience: t.lesson.audience, minutes: t.lesson.minutes,
      rev: t.lesson.rev, seq: t.seq,
      screenIndex: t.index, screenCount: t.lesson.screens.length, titles: t.lesson.screens.map(item => item.title),
      screen, listen: t.mode !== 'silent' && !['narrating', 'idle'].includes(t.phase),
      mode: t.mode, phase: t.phase, reveal: t.reveal, speaking: t.speaking,
      // How many lines of the screen are on the page already, whatever V says next: the lines the teacher has clicked
      // through (我来讲), or the lines heard before V was cut off and the page was put back (no waiting for V to say them again).
      shown: t.shown ?? 0,
      // (Each time the lesson's page is put on the board: the page fetches the board then, not when someone next speaks —
      // 「我来讲」 clicked six times on a page put back and never fetched, 12-17 00:56.)
      presented: t.presented ?? 0,
      restored: Boolean(t.restoredAt && now() - t.restoredAt < 2500),
      startedAt: t.startedAt ?? null,
    };
  }
  function publish(t) {
    if (!current(t)) return;
    t.seq = ++sequence;
    const state = snapshot(t);
    t.lastState = state;
    for (const listener of t.listeners) { try { listener(state); } catch {} }
    notify(t.id, state);
  }
  const current = t => Boolean(t) && sessions.get(t.id) === t;
  const record = (t, event) => {
    const line = {at: now(), ...event};
    t.log.push(line);
    if (t.log.length > 400) t.log.shift();
    log(line);
  };

  function open(id, lesson) {
    close(id);
    const t = {
      id, lesson: lessonSnapshot(lesson), index: 0, mode: 'explain', phase: 'idle', reveal: 0, speech: '',
      hooks: null, listeners: new Set(), log: [], lastState: null, drained: [],
      resumeAt: 0, started: false, speaking: false, asked: null, generation: 0,
    };
    sessions.set(id, t);
    publish(t);
    return snapshot(t);
  }
  function close(id) {
    const t = sessions.get(id);
    if (!t) return;
    clearTimeout(t.quietTimer);
    clearTimeout(t.silenceTimer);
    for (const waiter of t.drained?.splice(0) ?? []) waiter('heard');
    sessions.delete(id);
    notify(id, null);
  }
  function attach(id, hooks) {
    const t = sessions.get(id);
    if (!t || !hooks) return;
    t.hooks = hooks;
  }
  function get(id) { return sessions.get(id) ?? null; }
  function state(id) { const t = get(id); return t ? t.lastState ?? snapshot(t) : null; }
  function subscribe(id, listener) {
    const t = get(id);
    if (!t || typeof listener !== 'function') return () => {};
    t.listeners.add(listener);
    return () => t.listeners.delete(listener);
  }
  function logOf(id) { return get(id)?.log ?? []; }

  /** Wait until the lesson on this call changes (its seq moved on) or the wait runs out: the page's long poll. */
  function waitFor(id, since, timeoutMs = 8000) {
    return new Promise(resolve => {
      let settled = false, timer = null, unwatch = null;
      const done = value => { if (settled) return; settled = true; if (timer) clearTimeout(timer); unwatch?.(); resolve(value ?? null); };
      const current = state(id);
      if (current && current.seq !== since) { resolve(current); return; }
      // (A lesson already gone answers at once; the watcher is removed then too, not left behind — PR #432 review.)
      if (!current && since >= 0) { resolve(null); return; }
      unwatch = watch(id, value => { if (!value) { if (since >= 0) done(null); } else if (value.seq !== since) done(value); });
      if (settled) unwatch();
      timer = setTimeout(() => done(state(id)), Math.max(100, Math.min(12000, timeoutMs)));
      timer.unref?.();
    });
  }

  /** Watch one voice call for a lesson (null when none is on it), as the classroom page does before and during a class. */
  function watch(id, listener) {
    if (typeof listener !== 'function') return () => {};
    if (!watchers.has(id)) watchers.set(id, new Set());
    watchers.get(id).add(listener);
    try { listener(state(id)); } catch {}
    return () => { const set = watchers.get(id); if (set) { set.delete(listener); if (!set.size) watchers.delete(id); } };
  }

  // The agent decides whether to resume, navigate, or keep talking. Once
  // a screen is chosen, only its published words belong on the audio track.
  function preparedTurn(t) {
    const {generation, index, heardSeq} = t;
    const valid = () => current(t) && t.generation === generation && t.index === index &&
      t.heardSeq === heardSeq && t.mode === 'explain' && t.phase === 'narrating';
    if (!valid()) return null;
    const screen = t.lesson.screens[index], lines = screen.say.slice(t.resumeAt);
    const ask = screen.ask && t.asked !== screen.id;
    if (ask && !lines.at(-1)?.endsWith(screen.ask)) lines.push(screen.ask);
    return {text:lines.join('\n'), after:ask ? 'lesson_ask' : 'lesson_next', valid};
  }

  function start(id, fromChat = false) {
    const t = get(id);
    if (!t || t.started) return;
    t.started = true; t.startedAt = now();
    record(t, {type: 'teach.start', id: t.id, mode: t.mode});
    if (t.mode === 'silent') { t.phase = 'silent'; t.shown = 0; present(t); publish(t); return; }
    // A goal: V takes the lesson from here, screen by screen; the lesson only says where to begin.
    t.phase = 'narrating'; t.turnedAt = now(); t.saidOnScreen = 0;
    present(t); publish(t);
    if (fromChat) {
      // Introduce the class in conversation, without giving the agent a script to read yet.
      const {generation, index, heardSeq} = t;
      const leadIn = {
        prepared: () => preparedTurn(t),
        note: `【聊天转课堂】刚才点的《${t.lesson.title}》找到了。听课的人可能和点课的人不同。接住刚才的请求，用一两句自然的话把听课的人从聊天带入课里，让他听出现在开始上什么课。知道称呼就亲切地叫他，不确定就不猜。这里只做开场，先不讲内容、不提问、不写画面提示。讲稿随后才到。`,
        current: () => current(t) && t.generation === generation && t.index === index &&
          t.heardSeq === heardSeq && t.mode === 'explain' && t.phase === 'narrating',
      };
      t.hooks?.narrate?.({kind: 'start', index, leadIn, note: '开场已经说过了，顺着刚才的话直接讲当前屏的讲稿，不重复开场。'});
      return;
    }
    // Direct lesson links have no preceding conversation to hand off.
    const note = `【开始上课】课件已在画板上。想想刚才谁在说话、接下来谁听课。结合刚才的对话，用简短、亲切的话把听课的人从聊天带入课里，让他知道课要开始了、要一起探索什么。称呼只用已经确定的。如果刚才或讲稿本身已经自然开场了，就顺势往下讲，不重复报幕。稍留一点气口，接上第 ${t.index + 1} 屏的讲稿。`;
    const opening = preparedTurn(t);
    t.hooks?.narrate?.({kind: 'start', index: t.index, note, leadIn: {
      note: `【开始上课】听众打开了《${t.lesson.title}》。用一两句亲切的话自然引入这堂课，不提问，不写画面提示。正文随后开始。`,
      current: opening.valid, prepared: () => opening,
    }});
  }

  function setMode(id, mode, {restore = false} = {}) {
    const t = get(id);
    if (!t || !['explain', 'silent'].includes(mode) || t.mode === mode) return t ? snapshot(t) : null;
    t.generation++; t.mode = mode;
    record(t, {type: 'teach.mode', id: t.id, mode, phase: t.phase});
    return switchMode(t, restore);
  }

  function switchMode(t, restore) {
    const screen = t.lesson.screens[t.index], len = screen?.say.length ?? 0;
    clearTimeout(t.quietTimer); clearTimeout(t.silenceTimer); t.awaiting = null;
    if (t.mode === 'silent') {
      t.hooks?.stop?.();
      t.shown = Math.min(len, Math.max(t.shown ?? 0, t.resumeAt));
      t.phase = 'silent';
      if (t.started && restore) present(t);
      publish(t);
      return snapshot(t);
    }
    const from = Math.min(len, t.shown ?? 0);
    t.resumeAt = from; t.lineBase = from; t.reveal = from;
    // (Lines the teacher has shown count as said: V is not stopped from turning past them.)
    if (from > 0) t.saidOnScreen = Math.max(t.saidOnScreen ?? 0, 12);
    if (!t.started) { publish(t); return snapshot(t); }
    t.phase = 'narrating';
    if (restore) present(t);
    publish(t);
    const rest = from >= len
      ? `这一屏老师已经讲完了${screen.ask && t.asked !== screen.id ? `，把这一屏的问题问出来并调用 lesson_ask` : '，调用 lesson_next 翻到下一屏接着讲'}。`
      : from > 0 ? `前 ${from} 句老师已经讲过了，从第 ${from + 1} 句接着讲，前面的不要重复。` : '这一屏还没讲，从头讲。';
    t.hooks?.narrate?.({kind: 'resume', index: t.index, note: `【换成 V 来讲】现在在第 ${t.index + 1} 屏「${screen.title}」。${rest}`});
    return snapshot(t);
  }

  /**
   * 「我来讲」: the teacher clicks through the lesson like slides. One step shows the next line of the screen (what hangs
   * on it lights up); past its last line, the next screen. Back goes the other way. `restore`: the board is on something
   * V drew meanwhile; the click puts the lesson's page back first, as it was.
   */
  function step(id, dir = 1, {restore = false} = {}) {
    const t = get(id);
    if (!t) return null;
    if (t.mode !== 'silent') return snapshot(t);
    if (restore) { record(t, {type: 'teach.step', id: t.id, restore: true}); present(t); publish(t); return snapshot(t); }
    const len = t.lesson.screens[t.index].say.length, shown = t.shown ?? 0;
    if (dir < 0) {
      if (shown > 0) { t.shown = shown - 1; publish(t); }
      else if (t.index > 0) { goto(id, t.index - 1); t.shown = t.lesson.screens[t.index].say.length; publish(t); }
    } else if (shown < len) { t.shown = shown + 1; publish(t); }
    else if (t.index + 1 < t.lesson.screens.length) goto(id, t.index + 1);
    record(t, {type: 'teach.step', id: t.id, index: t.index, shown: t.shown});
    return snapshot(t);
  }

  function goto(id, index) {
    const t = get(id);
    if (!t) return null;
    const at = Math.max(0, Math.min(t.lesson.screens.length - 1, Number(index) | 0));
    // (A turn V itself asked for goes on in V's own reply: nothing to stop.)
    if (!t.byTool) t.hooks?.stop?.();
    t.generation++; t.speech = ''; t.asked = null;
    t.index = at; t.reveal = 0; t.resumeAt = 0; t.restoredAt = 0; t.turnedAt = now(); t.saidOnScreen = 0; t.shown = 0; t.lineBase = 0;
    record(t, {type: 'teach.goto', id: t.id, index: at});
    clearTimeout(t.quietTimer); t.awaiting = null;
    t.phase = t.mode === 'explain' ? 'narrating' : 'silent'; present(t); publish(t);
    if (t.mode === 'explain' && !t.byTool) t.hooks?.narrate?.({kind: 'screen', index: at, note: `【翻页】屏幕翻到了第 ${at + 1} 屏「${t.lesson.screens[at].title}」，从这一屏讲起。`});
    return snapshot(t);
  }

  /** Events from the voice layer: ready, transcript (assistant/user), response.done, playback.state. */
  function voiceEvent(id, event) {
    const t = get(id);
    if (!t || !event) return;
    if (event.type === 'ready') { start(t.id, event.fromChat); return; }
    if (event.type === 'playback.state') {
      t.speaking = event.speaking === true;
      for (const waiter of [...t.drained]) waiter(t.speaking);
      if (!t.speaking) { if (t.phase === 'asking') quietLater(t); }
      else clearTimeout(t.quietTimer);
      return;
    }
    if (event.type === 'response.done') { t.speech = ''; return; }
    // V cut off by the caller (conversation-floor.mjs): the lines heard are those its voice got through, not those its
    // text, written seconds ahead, had reached. The lesson goes on from there and the page keeps only those lit.
    if (event.type === 'speech.cut') {
      // (The voice that was playing is gone: a page turn waits for the answer's own voice, not the cut one's end — 00:54,
      // the page went back to the lesson before V's answer to the question had been heard.)
      t.speaking = false;
      // A second interruption can cut the answer, not the narration. Its
      // unrelated words must not rewind the stored slide bookmark.
      if (t.mode === 'silent' || (t.phase === 'talking' && !t.firstReply)) return;
      const screen = t.lesson.screens[t.index];
      if (!screen || typeof event.said !== 'string') return;
      const heardLines = Math.max(t.lineBase ?? 0, coveredLines(screen.say, event.said));
      if (heardLines < t.resumeAt) { record(t, {type: 'teach.cut', id: t.id, index: t.index, from: t.resumeAt, to: heardLines}); t.resumeAt = heardLines; t.reveal = Math.min(t.reveal, heardLines); }
      return;
    }
    if (event.type !== 'transcript') return;
    if (event.role === 'assistant') {
      const text = String(event.text ?? '');
      t.speech = event.final ? text : t.speech + text;
      t.saidOnScreen = Math.max(t.saidOnScreen ?? 0, Array.from(t.speech).length);
      // (Only V teaching the screen moves the lesson on: its answer in a talk, about the screen's own things, read as the
      // screen's lines and the screen was taken as said — a probe of 00:42, three lines skipped after a question.)
      if (t.mode === 'silent' || t.phase !== 'narrating') return;
      const screen = t.lesson.screens[t.index];
      const covered = screen ? coveredLines(screen.say, t.speech) : 0;
      if (covered > t.reveal) { t.reveal = covered; t.resumeAt = Math.max(t.resumeAt, covered); publish(t); }
      return;
    }
    if (event.role === 'user' && event.final) heard(t, event.text, event.typed || event.source === 'typed' ? 'typed' : 'voice');
  }

  function heard(t, text, kind) {
    if (!current(t) || !t.started) return;
    const said = clean(text, 300);
    if (!said) return;
    t.heardAt = now(); t.heardSeq = (t.heardSeq ?? 0) + 1; t.lastHeard = said;
    for (const waiter of [...t.drained]) waiter('heard');
    // (我来讲: the microphone is closed while the teacher teaches; open, the words are for V, a turn like any.)
    if (t.mode === 'silent') { record(t, {type: 'teach.heard-silent', id: t.id, chars: said.length}); return; }
    clearTimeout(t.quietTimer);
    // Only the first reply is adjacent to our quiz. Later turns have their own referents.
    t.firstReply = t.phase !== 'talking';
    if (t.phase !== 'asking') t.awaiting = null;
    if (['narrating', 'asking', 'answering', 'done'].includes(t.phase)) t.phase = 'talking';
    record(t, {type: 'teach.heard', id: t.id, kind, chars: said.length, awaiting: Boolean(t.awaiting)});
    publish(t);
  }

  /** V asked and nothing comes back: once, after a while, V is told so (and gives the answer, and goes on). */
  function quietLater(t) {
    clearTimeout(t.quietTimer);
    const asked = t.asked;
    t.quietTimer = setTimeout(() => {
      if (!current(t) || t.phase !== 'asking' || t.asked !== asked || t.speaking) return;
      record(t, {type: 'teach.quiet', id: t.id, index: t.index});
      t.phase = 'narrating'; t.awaiting = null; publish(t);
      t.hooks?.narrate?.({kind: 'quiet', index: t.index, note: '【课件】他十几秒没出声。温柔地把答案说出来（可以说「没关系，我们一起想」），然后调用 lesson_next 接着上课。'});
    }, listenMs);
    t.quietTimer.unref?.();
  }

  /**
   * Until what V is saying has been played out: V's words are written seconds ahead of its voice, and a tool it calls
   * at their end (turn the page, open the microphone for its question) is for when they have been heard. Speech that
   * has not started yet is waited for a moment (`settleMs`). False when the caller spoke meanwhile.
   */
  function drained(t, capMs = 90000) {
    const since = t.heardSeq ?? 0;
    return new Promise(resolve => {
      let started = t.speaking, idle = null;
      const finish = ok => { clearTimeout(cap); clearTimeout(idle); t.drained = t.drained.filter(item => item !== waiter); resolve(ok); };
      const settle = () => { clearTimeout(idle); idle = setTimeout(() => finish((t.heardSeq ?? 0) === since), started ? 150 : settleMs); };
      // (The caller speaking ends the wait at once: a tool still waiting holds V's answer to them back — the call of
      // 23:39, a question asked over a screen's narration answered only when its 25 s of audio had played out.)
      const waiter = speaking => { if (speaking === 'heard') finish(false); else if (speaking) { started = true; clearTimeout(idle); } else settle(); };
      const cap = setTimeout(() => finish(false), capMs);
      t.drained.push(waiter);
      if (!t.speaking) settle();
    });
  }

  /** The lesson as a goal on the call (realtime-direct-tools/call-goal.mjs). */
  function goalOf(id) {
    const t0 = get(id);
    if (!t0) return null;
    return {
      kind: 'lesson', preparedSlides: true, title: `课堂《${t0.lesson.title}》`,
      instructions: LESSON_GOAL_INSTRUCTIONS, tools: LESSON_GOAL_TOOLS,
      drops: ['play_lesson'],
      // A live exchange is not a request to narrate or administer another quiz.
      dialogue: incoming => current(t0) && t0.mode === 'explain' &&
        (incoming || t0.phase === 'talking') && !(incoming ? t0.phase === 'asking' : t0.awaiting),
      dialogueRules: `# 现场问答
像平常通话一样接着聊。课件停在书签处，当前没有等待作答的课件题。用户最近提出的问题才是正在讨论的事。
- 多个人说话时，把相邻的语音片段连起来理解。评价别人、旁人代说、听众随口应声都不等于在答课件题。正在说话时按通话规则判断是否需要停下；若要帮忙，就围绕当前问题换个更容易懂的说法。
- 从最近的提问和已讲到的部分判断省略的指代。用户要求继续刚才的问题时，优先找最近由用户提出的问题，不要与恢复讲课混为一谈。指代不明时用刚聊的主题简短确认。
- 对比先说双方结论再解释。尊重听众说的名称，不熟悉的可能是新版内容，先核实再纠正。科学问题先区分直接证据、类比和推测。不能用近亲或同类的特点断言某个物种一定如此；证据有限时先说还不确定，即使要求简答也要保留这个区别。需要查证时边查边沟通有用的发现，不要为了凑出精确数字让听众空等。用听众的语言回答。
- 当对方想接着听课或你判断问答已经结束，用 lesson_continue 恢复进度再讲。可以自然停下等回应。想跳页用 lesson_goto，下课用 lesson_end。`,
      preparedTurn: () => preparedTurn(t0),
      ownsTurn: () => false,
      speechRate: () => current(t0) && t0.mode === 'explain' && t0.phase === 'narrating' ? -8 : 0,
      state: options => goalState(current(t0) ? t0 : null, options),
      call: (name, args) => goalTool(t0, name, args),
    };
  }

  const numbered = (lines, from = 0) => lines.map((line, at) => `${from + at + 1}. ${line}`).join('\n');

  function goalState(t, {incoming = false} = {}) {
    if (!t) return '';
    const total = t.lesson.screens.length, screen = t.lesson.screens[t.index];
    const lines = [`课：《${t.lesson.title}》${t.lesson.audience ? `（${t.lesson.audience}）` : ''}，共 ${total} 屏。现在在第 ${t.index + 1} 屏「${screen.title}」。`];
    if (t.mode === 'silent') {
      const shown = Math.min(t.shown ?? 0, screen.say.length);
      lines.push(`「我来讲」模式：老师自己点着课件在讲，你不讲课件、不翻页、不主动说话。老师已经讲到这一屏第 ${shown} 句（共 ${screen.say.length} 句）。`);
      lines.push(`这一屏的讲稿：\n${numbered(screen.say)}`);
      lines.push('老师开麦跟你说话（问你问题、让你补充、让你画个图），就像平常一样回答，结合这一屏的内容，简短，答完就停。不要接着讲课件，不要问课件里的问题（前面屏没回答的谜题也不要再问），不要说「回到我们的案子」这类把话题拉回课件的话。老师让你翻页，才用 lesson_next / lesson_goto。');
      return lines.join('\n');
    }
    // A speculative ASR turn is composed before heard(). Give it the same
    // conversation context as a final, without moving the actual bookmark.
    if (incoming || t.phase === 'talking') {
      const first = incoming ? t.phase !== 'talking' : t.firstReply;
      const adjacentQuiz = incoming ? t.phase === 'asking' : Boolean(t.awaiting);
      const bookmark = `课件暂停在第 ${t.index + 1} 屏，第 ${t.resumeAt} 句之后。`;
      if (!first) return bookmark + '现在是自由对话。结合相邻语音片段和刚才实际说到的内容，接续对方的问题。';
      lines.push(bookmark);
      // The transcript carries the actual words. The reveal cursor can run ahead of playback.
      if (adjacentQuiz && t.awaiting) lines.push(`上轮互动题：${t.awaiting.ask}（参考答案：${t.awaiting.answer}）。仅在对方确实答题时点评。`);
      return lines.join('\n');
    }
    if (t.phase === 'done') { lines.push('整堂课讲完了。简单总结一两句，问他还有没有想问的；他要下课就调用 lesson_end。'); return lines.join('\n'); }
    const len = screen.say.length, said = Math.min(t.resumeAt, len);
    lines.push(`这一屏的讲稿：\n${numbered(screen.say)}`);
    lines.push(said >= len ? '这一屏的讲稿已经讲完了，不要再重复。' : said > 0 ? `已经讲到第 ${said} 句，从第 ${said + 1} 句接着讲，前面讲过的不要重复。` : '这一屏还没开始讲。');
    if (screen.ask) lines.push(`这一屏讲完后要问他：「${screen.ask}」${screen.answer ? `（参考答案：${screen.answer}）` : ''}。${t.asked === screen.id ? '这个问题已经问过了。' : '问出来后调用 lesson_ask。'}`);
    else lines.push('这一屏没有要问的问题：讲完就调用 lesson_next。');
    if (t.phase === 'asking') lines.push('你已经问了问题，正在等他回答。');
    if (t.index + 1 < total) lines.push(`下一屏：「${t.lesson.screens[t.index + 1].title}」。`);
    else lines.push('这是最后一屏，讲完调用 lesson_next 结束课程。');
    return lines.join('\n');
  }

  /** Put a screen on the call's own board, as a page of it (the board's pages and dots), held while it is said. */
  function present(t) {
    const screen = t.lesson.screens[t.index];
    if (!screen) return;
    t.hooks?.page?.(screenOps(screen), Math.round(Array.from(screen.say.join('')).length / 5 * 1000) + 8000);
    t.onBoard = true; t.presented = (t.presented ?? 0) + 1;
    watchSilence(t);
  }

  /**
   * A screen put up and then nothing said about it: the round that was to say it failed (Eric's call of 22:11, "抱歉，我
   *这边刚才卡了一下" right after a page turn, and the screen was never taught). Once, after a while of silence on it with
   * nobody speaking, V is told to teach it.
   */
  function watchSilence(t) {
    clearTimeout(t.silenceTimer);
    const index = t.index, seq = t.heardSeq ?? 0, said = t.saidOnScreen ?? 0;
    t.silenceTimer = setTimeout(() => {
      if (!current(t) || t.index !== index || t.mode !== 'explain' || t.phase !== 'narrating' || t.speaking || (t.heardSeq ?? 0) !== seq || (t.saidOnScreen ?? 0) > said) return;
      record(t, {type: 'teach.silent-screen', id: t.id, index});
      t.hooks?.narrate?.({kind: 'screen', index, note: `【课件】第 ${index + 1} 屏「${t.lesson.screens[index].title}」已经在画板上了，还没开始讲：现在把它讲完。`});
    }, silenceMs);
  }

  /** What V is told on turning to a screen: its script, and what to do at its end. */
  function screenBrief(t) {
    const screen = t.lesson.screens[t.index];
    return {screen: t.index + 1, title: screen.title, say: screen.say, ...(screen.ask ? {ask: screen.ask} : {}),
      instruction: `现在在第 ${t.index + 1} 屏。马上把这一屏讲完（不要过渡套话，直接讲内容）${screen.ask ? '，讲完把问题问出来并调用 lesson_ask' : '，讲完调用 lesson_next'}。`};
  }

  // (Who teaches changed while a tool waited for V's voice: what V asked for belonged to the other mode — 01:08, V's
  // question from 「V 来讲」 opened 「我来讲」 waiting on an answer.)
  const switched = (t, generation) => t.generation !== generation;
  const SWITCHED = {ok: false, ignored: true, note: '换了人讲课，这一步不做了。'};

  async function goalTool(t, name, args = {}) {
    if (!t || !current(t)) return {ok: false, error: '这堂课已经结束了'};
    record(t, {type: 'teach.tool', id: t.id, name});
    const generation = t.generation;
    // (`ignored`: a result that is no reason for V to speak again. The caller's words get their own reply; a second one
    // from the tool's return said the same thing twice — the call of 18:53: "是不是困啦" twice, "你觉得呢？" after every question.)
    if (name === 'lesson_next') {
      if (t.turning) return {ok: false, ignored: true, note: '已经在翻页了'};
      t.turning = true;
      let heard;
      try { heard = await drained(t); } finally { t.turning = false; }
      // The page turns when the voice has finished the screen, not when its words were written.
      if (!heard) return {ok: false, ignored: true, note: '有人插话，翻页未执行。'};
      if (!current(t)) return {ok: false, error: '这堂课已经结束了'};
      if (switched(t, generation)) return SWITCHED;
      // A screen turned to and not yet said is not turned past (two page turns in one breath skipped a screen).
      // (Not in 「我来讲」: the teacher shows the screen, and asking V to turn it is no cue for V to teach it.)
      if (t.mode !== 'silent' && t.phase !== 'done' && (t.saidOnScreen ?? 0) < 12 && t.turnedAt && now() - t.turnedAt < 60000) return {ok: false, ...screenBrief(t), instruction: `第 ${t.index + 1} 屏还没讲，先把它讲完。`};
      // Back from a talk with the screen not finished: its rest first, unless they asked for the next one (00:33 probe:
      // 「好，接着讲吧」 after a question cut the first screen at its 4th line, and V turned to the second, three lines unsaid).
      if (t.phase === 'talking' && t.resumeAt < t.lesson.screens[t.index].say.length && !SKIP.test(t.lastHeard ?? '')) return goalTool(t, 'lesson_continue');
      clearTimeout(t.quietTimer);
      t.awaiting = null;
      if (t.index + 1 >= t.lesson.screens.length) {
        t.phase = 'done'; record(t, {type: 'teach.done', id: t.id}); publish(t);
        return {ok: true, done: true, instruction: '整堂课讲完了。用一两句话总结，问他还有没有想问的。'};
      }
      t.byTool = true; try { goto(t.id, t.index + 1); } finally { t.byTool = false; }
      return {ok: true, ...screenBrief(t)};
    }
    // 「我来讲」: the teacher teaches. V answers what it is asked and stops; it does not ask the lesson's questions or take
    // the lesson back (12-17 00:56: after each answer to the teacher V asked screen 1's riddle again, on screens 3 and 4).
    if (t.mode === 'silent' && ['lesson_ask', 'lesson_continue'].includes(name)) return {ok: false, ignored: true, note: '「我来讲」模式：老师在讲课。答完老师的话就停，不要问课件的问题，也不要把话题拉回课件。'};
    if (name === 'lesson_ask') {
      // (The microphone opens when the question has been heard.)
      if (!await drained(t)) return {ok: false, ignored: true, note: '播报中途被打断，提问未完成，没有进入等待答题状态。'};
      if (!current(t)) return {ok: false, error: '这堂课已经结束了'};
      if (switched(t, generation)) return SWITCHED;
      const screen = t.lesson.screens[t.index];
      if ((t.saidOnScreen ?? 0) < 12 && t.turnedAt && now() - t.turnedAt < 60000) return {ok: false, instruction: `第 ${t.index + 1} 屏还没讲，先把它讲完再问。`};
      t.asked = screen.id; t.phase = 'asking'; t.awaiting = {ask: screen.ask ?? '', answer: screen.answer ?? ''};

      record(t, {type: 'teach.prompt', id: t.id, index: t.index});
      publish(t);
      if (!t.speaking) quietLater(t);
      return {ok: true, ignored: true, note: '麦克风开着，在等他回答。'};
    }
    if (name === 'lesson_continue') {
      // The answer is heard (and drawn) before the board turns back: called with the answer, it took the page back at
      // once and held it, and the butterflies asked for came up turns later (Tianyi's call of 23:12).
      if (!await drained(t)) return {ok: false, ignored: true, note: '他又说话了，还没回到课件。'};
      if (!current(t)) return {ok: false, error: '这堂课已经结束了'};
      if (switched(t, generation)) return SWITCHED;
      const screen = t.lesson.screens[t.index];
      clearTimeout(t.quietTimer);
      t.restoredAt = now(); t.awaiting = null;
      t.reveal = Math.min(t.resumeAt, screen.say.length); t.phase = 'narrating';
      // What was said of the screen before the talk is on the page at once; only the rest waits for V's voice.
      t.shown = t.reveal; t.lineBase = t.reveal;
      record(t, {type: 'teach.restored', id: t.id, index: t.index, reveal: t.reveal});
      // The board turns back to the lesson's screen (a page of its own, after whatever was drawn while they talked).
      present(t);
      publish(t);
      if (t.reveal >= screen.say.length) return {ok: true, instruction: screen.ask && t.asked !== screen.id ? '画板回到课件这一屏了。这一屏讲完了，把这一屏的问题问出来并调用 lesson_ask。' : '画板回到课件这一屏了。这一屏已经讲完，调用 lesson_next。'};
      return {ok: true, remaining: screen.say.slice(t.reveal), instruction: `画板回到课件这一屏了。从第 ${t.reveal + 1} 句接着讲（前面讲过的别重复）。`};
    }
    if (name === 'lesson_goto') {
      const screen = Number(args.screen);
      if (!Number.isInteger(screen) || screen < 1 || screen > t.lesson.screens.length) return {ok: false, error: `没有第 ${args.screen} 屏（共 ${t.lesson.screens.length} 屏）`};
      t.byTool = true; try { goto(t.id, screen - 1); } finally { t.byTool = false; }
      return {ok: true, ...screenBrief(t)};
    }
    if (name === 'lesson_end') {
      clearTimeout(t.quietTimer);
      record(t, {type: 'teach.end', id: t.id});
      return {ok: true, end: true, instruction: '课结束了，回到平常的通话。用一句话收尾这堂课，然后就像平常一样聊。'};
    }
    return {ok: false, error: '没有这个工具'};
  }

  /** A class begun at another screen than the first (a chapter tapped on the cover): before it starts. */
  function startFrom(id, index) {
    const t = get(id);
    if (!t || t.started) return;
    t.index = Math.max(0, Math.min(t.lesson.screens.length - 1, Number(index) | 0));
    publish(t);
  }

  return {open, close, attach, get, state, subscribe, watch, logOf, waitFor, start, startFrom, setMode, step, goto, voiceEvent, goalOf};
}
