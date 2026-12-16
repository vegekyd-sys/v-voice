// The teaching edition: a call that teaches a stored lesson, screen by screen, in V's own voice (Ultra), with a
// big explain / silent switch. A question or a wish ("给我看更多蝴蝶") spoken or typed while a screen is up rewrites that
// screen in place (the page itself changes, marked as edited), V says the rewritten page and then waits on it: the
// lesson goes on from where it was interrupted when the child says to go on (「继续」), as on a call. The page reads this state over SSE; the call's voice is driven
// through the hooks the server attaches (narrate: Ultra writes and says the screen in its own words; speak: a line
// said as written; stop: stop saying it).
// No Node-only imports besides lesson-store / lesson-scene helpers: everything here is testable with fixtures.
import {normalizeScreen, blockReference} from './lesson-store.mjs';
import {pageEdits, screenOps, screenScript} from './lesson-scene.mjs';
import {loose} from './board-scene.mjs';

export const TEACH_MODE_INSTRUCTIONS = `# 课件讲解模式
你正在讲一堂已经准备好的课件。屏幕上的每一页由课件系统放好、跟着你的话出现；你不需要调用任何工具（这通电话也没有工具），不要写画面提示〔〕，不要提“界面”“系统”或讲解板。
- 系统每次给你一屏的标题和讲稿。请用你自己的话、像面对面给小朋友讲课那样自然地把这一屏讲出来：以讲稿为纲，关键名词、例子、数字和比喻都要说到；可以加一点口语衔接，但不要逐字背；不要加开场白，不要自己进入下一屏——讲完这一屏就停下等系统给下一屏。
- 讲稿里本来就有的设问句（比如「你最喜欢的宝可梦是谁？」）照样说出来，说完不要停下等回答，接着往下讲；讲稿以外不要自己加问题。要问小朋友问题时，系统会单独告诉你问哪一句。问完就停下，安静等他回答，不要自问自答。
- 系统把小朋友的回答交给你时：答对了就具体地夸他对在哪里；答错或只对一半，就温柔地说出正确的想法，不批评；然后自然收回来。
- 讲课时有人打断、提问或想多看点什么，课件系统会把当前这一页当场改写，并把改写后的内容交给你讲。这时只讲给你的改写内容，讲完停下，等他说「继续」再接着上课。
- 系统说“回到第 N 屏继续”时，从给你的那几句接着讲，不要重复已经讲过的内容。
- 静音模式下老师自己在讲，你不要主动说话；系统把改写后的内容交给你时才开口。`;

const clean = (value, limit = 400) => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, limit);

// The lesson as a goal on the call (realtime-direct-tools/call-goal.mjs): the call keeps its tools and its conversation,
// V's own model hears every word and decides, and the lesson's tools change the page and move the lesson on.
export const LESSON_GOAL_INSTRUCTIONS = `# 上课目标
你在给小朋友上一堂准备好的课，目标是把它讲完。课件一屏一屏放在讲解画板上，是画板的一页一页，画面跟着你的话出现。这堂课由你自己来上：每一轮最后的【进行中的目标】会告诉你现在在第几屏、这一屏的讲稿、讲到了哪、这一屏要问的问题。
- 讲一屏：以讲稿为纲一口气讲完，讲稿里的关键词句尽量照着说（画面按这些词一样样出现），可以加一点口语。讲稿里的问句照样说，但不停下来等。讲课件这一屏时不要写〔画面提示〕：这一页已经画好了。不要重复已经讲过的内容，不要每屏都打招呼，不说「好，我们接着看」这类过渡套话。
- 讲完一屏：这一屏有要问的问题，就问出来并调用 lesson_ask，然后停下等他回答（不要再追一句「你觉得呢」）；没有就调用 lesson_next，翻到下一屏接着讲。一次只调用一个课件工具，不要同时翻页又提问。你在这一轮问了他什么（要不要歇一会儿、还想看什么、懂了没有），就别在同一轮翻页，等他回答了再决定。
- 他回答了你的问题：答对了具体夸他对在哪，答错了温柔地说出正确的想法，然后调用 lesson_next 接着上课，不用问他要不要继续。
- 讲课时他随时会插话，就像平常打电话一样对待：他问什么就直接回答什么，该配图就照平常写〔画面提示〕，画板会翻到新的一页给他看；该查就用你平常的工具查。回答要短，像老师在课堂上回答一样。
- 插话聊完、他没有新问题或者想接着听（「好」「懂了」「然后呢」「接着讲」）：调用 lesson_continue，画板回到课件这一屏，从停下的地方接着讲。拿不准他还想不想问，就先问一句，再按他的回答决定（问了就等他回答，别在同一轮调用 lesson_continue，否则刚画给他看的东西会被课件盖掉）。不要要求他说某个固定的词。
- 想跳到某一屏：lesson_goto；明确不想上了：lesson_end。
- 「我来讲」模式：老师自己点着课件讲课，你不讲课件、不主动说话。老师开麦跟你说话时，就像平常打电话一样回答（该配图就配图），简短，答完就停，不要接着讲课件；老师让你翻页才用课件工具翻。`;

export const LESSON_GOAL_TOOLS = [
  {type: 'function', name: 'lesson_next', description: '翻到课件的下一屏。讲完一屏（这一屏的问题也问过、他也回答了）时调用；返回下一屏的讲稿，接着把它讲完。', parameters: {type: 'object', properties: {}}},
  {type: 'function', name: 'lesson_ask', description: '你刚把这一屏要问的问题问出来了：调用它，麦克风会打开等他回答。调用后停下，不要再说话。', parameters: {type: 'object', properties: {}}},
  {type: 'function', name: 'lesson_continue', description: '插话聊完了，回到课件：画板翻回课件这一屏，从停下的地方接着讲。返回还没讲的那几句。', parameters: {type: 'object', properties: {}}},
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

/** 「继续」「接着讲」「下一页」: the child wants the lesson to go on. */
export const GO_ON = /^(?:小\s*[vV微薇威维][，,、\s]*)?(?:好的?|嗯+|好了|行|知道了|明白了|看完了|可以了|ok)?[，,。！!\s]*(?:继续|接着(?:讲|说|上课|往下)?|往下讲|讲下去|下一[页屏个]|go on|continue)/iu;

/** 「下一页」「跳过」: the caller wants the next screen, whatever is left of this one. */
const SKIP = /下一[页屏个张]|翻页|跳过|换一[页屏个]|讲下一|后面的|next/iu;

/** The block vocabulary for the rewrite writer: the lesson writer's own, cut to the block types and fields. */
export function blockNotes() {
  const text = blockReference(), end = text.indexOf('给小朋友讲、或者用户说');
  return (end > 0 ? text.slice(0, end) : text).slice(0, 3200).trim();
}

export const REWRITE_HEAD = `你是 V 的课件改写作者。V 正在上一堂课，屏幕上正放着一屏课件；有人打断，问了一个问题，或者想多看点什么（「给我看更多蝴蝶」）。请就在当前这一屏上就地改写，把他要的东西给他——不是另起一屏，也不是弹出一个问答框。

规则：
- 只输出一个 JSON 对象：{"title": "...", "say": [...], "blocks": [...]}，前后不要任何别的话。
- title 用原来的标题（最多 12 个字），不要改屏的 id。
- say 是接下来 V 要念出来的话：3 到 6 句，每句不超过 34 个字，口语、短句、像给 5 岁小朋友讲课；第一句直接回应他，最后一句自然收住，留个口子（比如「你最喜欢哪一只？」「还想看什么就告诉我。」），不要让他说某个固定的词；不要提问句留给用户回答。
- blocks 用讲解板的区块格式（见下方）。是提问：尽量保留原来的区块，内容仍然合适的区块原样保留（同 id、同内容），只改动需要改的地方，或新增 1 个区块把这个问题讲明白。是想多看某样东西（「更多」「还有哪些」「给我看看」）：这一页就换成他想看的，用 list（或 steps）摆 4 到 6 个条目，每个条目的 img 写一个具体、搜得到图的名字（如「凤蝶」「蓝闪蝶」「枯叶蝶」，不要都写成同一个词），h 只写名字，say 里每个条目说一句、按顺序讲到；原来的区块最多留 1 个。整屏区块不超过 5 个。区块的 q 是从 say 里原样抄的一段话（4 到 10 个字），用来让画面跟着声音出现；改写过的区块要写新的 q，也可以不写（系统会自动对上）。
- 给小朋友讲：字少、图多；能用原来的图就用原来的；不要生造不存在的宝可梦或事实。
- 不要说“好问题”“这个问题很好”之类的客套，不要提到系统或改写。
- 如果给你的 screen 已经是刚才为上一个问题改写过的，就在它的基础上接着改（「再多一点」就再换一批没出现过的）。
`;

/** Build the rewrite prompt for one screen and one question. */
export function rewriteMessages({lesson, screen, question, history = []}) {
  const past = history.slice(-6).map(turn => `${turn.role === 'user' ? '问' : '答'}：${clean(turn.text, 120)}`).join('\n');
  return [
    {role: 'system', content: `${REWRITE_HEAD}\n\n${blockNotes()}`},
    {role: 'user', content: JSON.stringify({
      lesson: clean(lesson.title, 60),
      audience: clean(lesson.audience || '小朋友', 40),
      screen: {id: screen.id, title: screen.title, say: screen.say, blocks: screen.blocks},
      question: clean(question, 300),
      ...(past ? {earlier: past} : {}),
    })},
  ];
}

/** Read the rewrite writer's reply into a valid screen (blocks normalized and anchored to its script); null if unusable. */
export function parseRewrite(text, original, index = 0) {
  const raw = String(text ?? ''), start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let value;
  try { value = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  try {
    const screen = normalizeScreen({
      id: original.id,
      title: clean(value.title, 40) || original.title,
      say: Array.isArray(value.say) ? value.say.map(line => clean(line, 120)).filter(Boolean).slice(0, 8) : [],
      blocks: Array.isArray(value.blocks) ? value.blocks : [],
    }, index);
    const changed = JSON.stringify(screen.say) !== JSON.stringify(original.say) || JSON.stringify(screen.blocks) !== JSON.stringify(original.blocks);
    return changed ? screen : null;
  } catch { return null; }
}

const DEFAULT_JUDGE = /\?|？|为什么|为什么呀|怎么|是不是|对吗|对不对|吗[。！!]?$|呢[。！!]?$|什么|哪|谁|多少|几个|能不能|会不会|可不可以|有没有|小V|小 v/iu;

function lessonSnapshot(lesson) {
  return {
    id: lesson.id, title: lesson.title, subtitle: lesson.subtitle || '', audience: lesson.audience || '',
    minutes: lesson.minutes ?? 10, images: structuredClone(lesson.images ?? {}),
    screens: structuredClone(lesson.screens ?? []),
  };
}

/**
 * `complete({messages, signal})`: the fast text model (the board's DeepSeek Flash) that rewrites the page and answers
 * whether a line in silent mode was a question. `now`, `log`: clock and the private call record.
 */
export function createTeachService({complete = null, now = () => Date.now(), log = () => {}, rewriteTimeoutMs = 7000, judgeTimeoutMs = 2500, screenPauseMs = 800, listenMs = 14000, agent = false, settleMs = 2500, silenceMs = 9000} = {}) {
  // `agent`: the lesson is a goal on the call (goalOf): the call's own model hears the caller and decides; the lesson
  // narrates, rewrites pages on its tools and moves on when told. Otherwise the lesson part judges the caller's words.
  const sessions = new Map();
  const watchers = new Map();  // voice calls watching for a lesson to begin (or change) on them

  function notify(id, value) {
    const set = watchers.get(id);
    if (set) for (const listener of set) { try { listener(value); } catch {} }
  }

  function snapshot(t) {
    const screen = t.patch ? t.patch.screen : t.lesson.screens[t.index];
    return {
      lessonId: t.lesson.id, title: t.lesson.title, subtitle: t.lesson.subtitle, audience: t.lesson.audience, minutes: t.lesson.minutes,
      rev: t.rev, seq: t.seq,
      screenIndex: t.index, screenCount: t.lesson.screens.length, titles: t.lesson.screens.map(item => item.title),
      screen, edits: t.patch?.edits ?? null, original: t.patch ? t.lesson.screens[t.index] : null,
      question: t.patch?.question ?? t.asking ?? null,
      prompt: t.phase === 'prompting' || t.phase === 'listening' || t.phase === 'replying' ? (t.prompt ?? null) : null,
      listenUntil: t.phase === 'listening' ? (t.listenUntil ?? null) : null,
      mode: t.mode, phase: t.phase, reveal: t.reveal, speaking: t.speaking,
      // How many lines of the screen are on the page already, whatever V says next: the lines the teacher has clicked
      // through (我来讲), or the lines heard before V was cut off and the page was put back (no waiting for V to say them again).
      shown: t.shown ?? 0,
      // (Each time the lesson's page is put on the board: the page fetches the board then, not when someone next speaks —
      // 「我来讲」 clicked six times on a page put back and never fetched, 12-17 00:56.)
      presented: t.presented ?? 0,
      restored: Boolean(t.restoredAt && !t.patch && now() - t.restoredAt < 2500),
      askedAt: t.askedAt ?? null, revisedAt: t.patch?.at ?? null,
      startedAt: t.startedAt ?? null,
      // (A lesson that is a goal: whether the microphone should be open: closed while V explains, open when V asks,
      // when the caller has cut in, and in silent mode. Its screens are pages of the call's own board.)
      // (我来讲: closed; the teacher opens it to talk to V.)
      ...(agent ? {listen: t.mode !== 'silent' && !['narrating', 'idle'].includes(t.phase)} : {}),
    };
  }
  function publish(t) {
    if (!current(t)) return;
    t.seq += 1;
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
    const t = {
      id, lesson: lessonSnapshot(lesson), index: 0, mode: 'explain', phase: 'idle', reveal: 0, speech: '',
      patch: null, asking: null, askedAt: null, restoreAt: 0, restoredAt: 0, resumeAt: 0,
      turn: null, speechDone: false, speaking: false, started: false, startedAt: 0, seq: 0, rev: 0,
      hooks: null, listeners: new Set(), log: [], pause: 0, applied: false, eventHook: null,
      lastState: null, commit: null, prompt: null, prompted: new Set(), listenUntil: 0, heard: 0, drained: [], heardAt: 0, asked: null,
    };
    sessions.set(id, t);
    publish(t);
    return snapshot(t);
  }
  function close(id) {
    const t = sessions.get(id);
    if (!t) return;
    clearTimeout(t.pauseTimer);
    clearTimeout(t.speechTimer);
    clearTimeout(t.listenTimer);
    clearTimeout(t.quietTimer);
    clearTimeout(t.silenceTimer);
    for (const waiter of t.drained?.splice(0) ?? []) waiter(false);
    t.rewriteAbort?.abort();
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

  /** The narration note for one screen: the title and the script lines to cover, in V's own words. */
  function screenNote(t, from = 0) {
    const screen = t.lesson.screens[t.index], total = t.lesson.screens.length;
    const lines = screen.say.slice(from);
    const intro = from > 0
      ? `【课件｜回到第 ${t.index + 1}/${total} 屏「${screen.title}」接着讲】\n刚才被打断了，下面是还没讲的几句。请从被打断的地方接着说，不要重复已经讲过的内容；讲完就停下等系统给下一屏。`
      : `【课件｜第 ${t.index + 1}/${total} 屏「${screen.title}」】\n请现在讲这一屏。用你自己的话自然地说给小朋友听：以讲稿为纲，关键名词、例子、数字都要说到；不要逐字背，不要加开场白；讲稿里的设问句照样说出来，但不要停下等回答，讲稿以外不要加问题；只讲这一屏，讲完停下来等系统给下一屏。`;
    return `${intro}\n\n讲稿：\n${lines.map((line, at) => `${from + at + 1}. ${line}`).join('\n')}`;
  }

  function narrate(t, from = 0) {
    if (!current(t)) return;
    const screen = t.lesson.screens[t.index];
    if (!screen) return;
    clearTimeout(t.pauseTimer);
    t.pause += 1;
    t.patch = null; t.asking = null; t.askedAt = null;
    t.reveal = Math.min(from, screen.say.length);
    t.resumeAt = t.reveal;
    t.speech = ''; t.speechDone = false; t.turn = 'narrate'; t.phase = 'narrating';
    t.voiceKind = 'narrate';
    record(t, {type: 'teach.narrate', id: t.id, index: t.index, from});
    t.hooks?.narrate?.({kind: from > 0 ? 'resume' : 'screen', index: t.index, from, note: screenNote(t, from)});
    publish(t);
  }

  function start(id) {
    const t = get(id);
    if (!t || t.started) return;
    t.started = true; t.startedAt = now();
    record(t, {type: 'teach.start', id: t.id, mode: t.mode});
    if (t.mode === 'silent') { t.phase = 'silent'; t.shown = 0; if (agent) present(t); publish(t); return; }
    // A goal: V takes the lesson from here, screen by screen; the lesson only says where to begin.
    if (agent) { t.phase = 'narrating'; t.turnedAt = now(); t.saidOnScreen = 0; present(t); publish(t); t.hooks?.narrate?.({kind: 'start', index: t.index, note: `【开始上课】课件已经在画板上了，从第 ${t.index + 1} 屏「${t.lesson.screens[t.index].title}」讲起。`}); return; }
    narrate(t, 0);
  }

  /** The rewrite model returned a new version of the current screen: show it, at once, then have V say it. */
  function applyRewrite(t, screen, question) {
    if (!current(t)) return;
    const original = t.lesson.screens[t.index];
    const edits = pageEdits(original, screen).edits;
    const at = now();
    t.patch = {screen, edits, question: t.asking ?? t.patch?.question ?? question, askedAt: t.askedAt ?? at, at};
    t.phase = 'answering'; t.turn = 'answer'; t.voiceKind = 'answer';
    t.reveal = 0; t.speech = ''; t.speechDone = false;
    t.restoredAt = 0;
    record(t, {type: 'teach.page-changed', id: t.id, index: t.index, ms: t.askedAt ? Math.max(0, at - t.askedAt) : null});
    publish(t);
    const text = screen.say.join('');
    record(t, {type: 'teach.answer', id: t.id, chars: Array.from(text).length});
    if (agent) return; // (V's own model says it: the tool's result.)
    if (t.hooks?.speak) t.hooks.speak(text, {kind: 'answer'});
    else if (t.hooks?.narrate) t.hooks.narrate({kind: 'answer', index: t.index, note: `请只讲下面这几句，自然地用你自己的话说出来，讲完停下：\n${screen.say.join('\n')}`});
  }

  /** The rewrite writer's page for a question on the screen up now (a follow-up builds on the page an answer left up); null if none. */
  async function pageFor(t, question) {
    // A follow-up ("再多一点") builds on the page the last answer left up; otherwise the screen as written.
    const base = t.patch?.screen ?? t.lesson.screens[t.index];
    if (!complete) return null;
    t.rewriteAbort?.abort();
    const controller = new AbortController();
    t.rewriteAbort = controller;
    const timer = setTimeout(() => controller.abort(), rewriteTimeoutMs);
    try {
      let text = '';
      for await (const chunk of complete({messages: rewriteMessages({lesson: t.lesson, screen: base, question, history: t.history ?? []}), signal: controller.signal})) text += chunk;
      clearTimeout(timer);
      let parsed = parseRewrite(text, base, t.index);
      if (!parsed && !controller.signal.aborted) {
        // One more try, told what was wrong: the writer answered something that was not a valid page.
        const retry = new AbortController();
        t.rewriteAbort = retry;
        const retryTimer = setTimeout(() => retry.abort(), Math.max(2000, rewriteTimeoutMs - 2500));
        let again = '';
        for await (const chunk of complete({messages: [...rewriteMessages({lesson: t.lesson, screen: base, question, history: t.history ?? []}), {role: 'assistant', content: text.slice(0, 1200)}, {role: 'user', content: '上面这份输出没法当作一屏可用的页面（需要是 JSON：title、say、blocks，区块格式正确，至少 2 句 say，至少 1 个区块）。请只重新输出这个 JSON 对象本身。'}], signal: retry.signal})) again += chunk;
        clearTimeout(retryTimer);
        parsed = parseRewrite(again, base, t.index);
        text = again;
      }
      if (!parsed) record(t, {type: 'teach.rewrite-invalid', id: t.id, head: text.slice(0, 160)});
      else t.history = [...(t.history ?? []), {role: 'user', text: question}, {role: 'assistant', text: parsed.say.join('')}].slice(-8);
      return parsed;
    } catch (error) {
      clearTimeout(timer);
      record(t, {type: 'teach.rewrite-failed', id: t.id, error: String(error?.message ?? error).slice(0, 140)});
      return null;
    } finally {
      if (t.rewriteAbort === controller) t.rewriteAbort = null;
    }
  }

  async function rewrite(t, question, askedAt) {
    const parsed = await pageFor(t, question);
    if (!current(t) || t.phase !== 'rewriting' || t.asking !== question) return;
    if (parsed) { applyRewrite(t, parsed, question); return; }
    // No usable rewrite: V answers the question in its own words instead, then goes back to the lesson.
    t.turn = 'narrate'; t.voiceKind = 'answer'; t.phase = 'answering';
    t.voiceKind = 'answer';
    record(t, {type: 'teach.rewrite-fallback', id: t.id, ms: now() - askedAt});
    t.hooks?.narrate?.({kind: 'answer', index: t.index, note: `小朋友刚才提问：「${clean(question, 120)}」。请用两三句很短、很简单的话直接回答，不要离题，也不要说“好问题”；说完停下。`});
    publish(t);
  }

  /** Whether a line said in silent mode (when the teacher is talking) was a question for V. */
  async function isQuestion(t, text) {
    if (!complete) return DEFAULT_JUDGE.test(text);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), judgeTimeoutMs);
    try {
      let answer = '';
      const screen = t.lesson.screens[t.index];
      for await (const chunk of complete({messages: [
        {role: 'system', content: '判断这句话是不是在向 V（讲课助手）提问。老师在正常讲课时说的话不算提问；包含真正的疑问、问为什么/是什么/对不对之类要 V 回答的问题才算。只回答「是」或「否」，不要输出别的。'},
        {role: 'user', content: `当前这一屏：${screen.title}\n这句话：「${clean(text, 300)}」`},
      ], signal: controller.signal})) answer += chunk;
      clearTimeout(timer);
      const trimmed = clean(answer, 20);
      if (/^是/u.test(trimmed)) return true;
      if (/^否/u.test(trimmed)) return false;
    } catch { clearTimeout(timer); }
    return DEFAULT_JUDGE.test(text);
  }

  /**
   * What a line said while V waits for the child (its question asked, or a page it rewrote left up) is: 'answer' to
   * V's question, 'request' (a question or a wish for V: 「为什么」「给我看更多蝴蝶」), 'go' (go on with the lesson), or
   * 'chat' (anything else: 「哇」「好漂亮」). The fast model decides; without it, or when it is slow, the words do.
   */
  async function kindOf(t, text, waiting) {
    if (GO_ON.test(text)) return 'go';
    const fallback = DEFAULT_JUDGE.test(text) || /给我看|看看|再来|再多|更多|还有|换一?个|讲讲|说说|想看|想知道/u.test(text) ? 'request' : waiting === 'answer' ? 'answer' : 'chat';
    if (!complete) return fallback;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), judgeTimeoutMs);
    try {
      let answer = '';
      const screen = t.patch?.screen ?? t.lesson.screens[t.index];
      const asked = waiting === 'answer' && t.prompt ? `V 刚问了小朋友：「${clean(t.prompt, 120)}」，正在等他回答。` : `V 刚讲完这一页，停在这里等他说「继续」。`;
      for await (const chunk of complete({messages: [
        {role: 'system', content: '一个小朋友在跟讲课助手 V 上课。判断他刚说的这句话属于哪一类，只输出一个词：\n回答 = 在回答 V 刚问的问题（哪怕答错、答非所问的猜测）\n要求 = 向 V 提问，或者想看、想听别的东西（「为什么」「给我看更多蝴蝶」「换一个例子」「那青蛙呢」）\n继续 = 让 V 接着往下讲\n闲聊 = 别的（感叹、嗯嗯、跟旁人说话）'},
        {role: 'user', content: `${asked}\n当前这一页：${screen?.title ?? ''}\n他说：「${clean(text, 300)}」`},
      ], signal: controller.signal})) answer += chunk;
      clearTimeout(timer);
      const word = clean(answer, 20);
      if (/^回答/u.test(word)) return waiting === 'answer' ? 'answer' : 'chat';
      if (/^要求/u.test(word)) return 'request';
      if (/^继续/u.test(word)) return 'go';
      if (/^闲聊/u.test(word)) return 'chat';
    } catch { clearTimeout(timer); }
    return fallback;
  }

  /** Someone asked (voice or keyboard). Stop the narration, rewrite this screen, say it, then go back. */
  function ask(t, text, kind) {
    if (!current(t)) return;
    const at = now();
    // One question heard as two finals (「小V，」 then the rest): the second, within a few seconds, joins the
    // first instead of starting over. The page rewritten so far stays up until the joined question is rewritten.
    const joining = kind === 'voice' && t.asking && t.askedAt && at - t.askedAt < 5000 && (t.phase === 'rewriting' || t.phase === 'answering');
    const question = clean(joining ? `${t.asking} ${text}` : text, 300);
    if (!question) return;
    record(t, {type: 'teach.ask', id: t.id, kind, text: question, phase: t.phase, index: t.index, reveal: t.reveal, at});
    clearTimeout(t.pauseTimer);
    clearTimeout(t.listenTimer);
    t.pause += 1;
    if (t.phase === 'narrating') t.resumeAt = t.reveal;
    if (t.phase === 'prompting' || t.phase === 'listening' || t.phase === 'replying' && t.voiceKind === 'reply') { t.resumeAt = t.lesson.screens[t.index].say.length; t.prompt = null; t.promptAnswer = null; }
    t.asking = question; t.askedAt = joining ? t.askedAt : at;
    t.phase = 'rewriting'; t.turn = null; t.speech = ''; t.speechDone = false;
    t.hooks?.stop?.();
    publish(t);
    void rewrite(t, question, at);
  }

  function userSaid(t, text, kind) {
    const cleanText = clean(text, 300);
    if (!cleanText) return;
    // V is waiting: for the answer to its question, or on a page it rewrote. What was said decides what comes next
    // (a wish for something else used to be taken for the answer, and V talked about its own question instead).
    if (['listening', 'prompting', 'paused'].includes(t.phase)) {
      // 「嗯」「哦」 on a waiting page is listening, not a turn: V does not answer it.
      if (t.phase === 'paused' && /^[嗯哦噢啊呃额哈唔]+[。！!，,~～]*$/u.test(cleanText)) { record(t, {type: 'teach.ignored', id: t.id}); return; }
      const waiting = t.phase === 'paused' ? 'go' : 'answer', phase = t.phase, token = ++t.heard;
      if (waiting === 'answer') { clearTimeout(t.listenTimer); t.pause += 1; }
      void kindOf(t, cleanText, waiting).then(what => {
        if (!current(t) || t.heard !== token || t.phase !== phase) return;
        record(t, {type: 'teach.heard', id: t.id, phase, what, kind, chars: cleanText.length});
        if (what === 'answer') { t.hooks?.stop?.(); reply(t, cleanText); return; }
        if (what === 'request') { ask(t, cleanText, kind); return; }
        if (what === 'go') { if (phase === 'paused') goOn(t); else { t.hooks?.stop?.(); reply(t, null); } return; }
        if (phase === 'paused') chat(t, cleanText);
        else { t.hooks?.stop?.(); reply(t, cleanText); }
      });
      return;
    }
    if (t.mode === 'silent' && kind !== 'typed') {
      record(t, {type: 'teach.heard-silent', id: t.id, chars: cleanText.length});
      void isQuestion(t, cleanText).then(yes => {
        if (!current(t) || t.mode !== 'silent') return;
        if (yes) ask(t, cleanText, kind);
        else record(t, {type: 'teach.ignored', id: t.id});
      });
      return;
    }
    ask(t, cleanText, kind);
  }

  /** V finished saying what it was saying (and the phone has played it out): move on. */
  function finished(t) {
    if (!current(t)) return;
    clearTimeout(t.speechTimer);
    t.speechDone = false;
    const turn = t.turn, kind = t.voiceKind;
    t.turn = null; t.speechDone = false;
    if (kind === 'answer' || kind === 'chat') {
      // The answer stays on the page, all of it shown, and the lesson waits there: it goes on when the child says
      // so (「继续」 or the button), or a teacher in silent mode does. A further question builds on this page.
      t.asking = null; t.askedAt = null;
      if (t.patch) t.reveal = t.patch.screen.say.length;
      record(t, {type: 'teach.waiting', id: t.id, index: t.index, edited: Boolean(t.patch)});
      t.phase = t.mode === 'silent' ? 'silent' : agent ? 'talking' : 'paused';
      publish(t);
      return;
    }
    if (kind === 'narrate') {
      if (t.mode === 'silent') { t.phase = 'silent'; publish(t); return; }
      if (t.reveal < t.lesson.screens[t.index].say.length) t.reveal = t.lesson.screens[t.index].say.length;
      const item = pendingPrompt(t);
      if (item) { prompt(t, item); return; }
      publish(t);
      advanceScreen(t);
      return;
    }
    if (kind === 'ask') {
      if (t.mode === 'silent') { t.phase = 'silent'; publish(t); return; }
      listen(t);
      return;
    }
    if (kind === 'reply') {
      t.prompt = null; t.promptAnswer = null;
      if (t.mode === 'silent') { t.phase = 'silent'; publish(t); return; }
      publish(t);
      advanceScreen(t);
    }
  }

  /** The child said to go on: the screen as written comes back and the lesson goes on from where it was interrupted. */
  function goOn(t) {
    if (!current(t)) return;
    clearTimeout(t.pauseTimer); clearTimeout(t.listenTimer);
    const screen = t.lesson.screens[t.index];
    t.patch = null; t.asking = null; t.askedAt = null; t.restoredAt = now();
    t.reveal = Math.min(t.resumeAt, screen.say.length);
    record(t, {type: 'teach.restored', id: t.id, index: t.index, reveal: t.reveal});
    if (t.mode === 'silent') { t.phase = 'silent'; publish(t); return; }
    if (t.resumeAt >= screen.say.length) {
      const item = pendingPrompt(t);
      if (item) { prompt(t, item); return; }
      advanceScreen(t); return;
    }
    narrate(t, t.resumeAt);
  }

  /** Something said on a waiting page that is neither a wish nor 「继续」 (「哇，好漂亮」): a word back, and it waits on. */
  function chat(t, text) {
    if (!current(t)) return;
    t.turn = 'chat'; t.voiceKind = 'chat'; t.phase = 'replying'; t.speech = ''; t.speechDone = false;
    record(t, {type: 'teach.chat', id: t.id, index: t.index});
    t.hooks?.narrate?.({kind: 'reply', index: t.index, note: `【小朋友在这一页上说了一句话】\n他说：「${clean(text, 200)}」\n请用一句很短的话自然地接一下，然后告诉他：还想看什么就说，说「继续」我们就接着上课。不要提新问题。`});
    publish(t);
  }

  /** The screen's question for the child, if it has one and it has not been asked on this visit. */
  function pendingPrompt(t) {
    const screen = t.lesson.screens[t.index];
    const ask = clean(screen?.ask, 120);
    if (!ask || t.prompted.has(screen.id)) return null;
    return {ask, answer: clean(screen.answer, 240)};
  }

  /** V asks the child the screen's question, then the lesson waits for the answer (or, after a while, gives it). */
  function prompt(t, item) {
    if (!current(t)) return;
    const screen = t.lesson.screens[t.index];
    t.prompted.add(screen.id);
    t.prompt = item.ask; t.promptAnswer = item.answer;
    t.turn = 'ask'; t.voiceKind = 'ask'; t.phase = 'prompting'; t.speech = ''; t.speechDone = false;
    record(t, {type: 'teach.prompt', id: t.id, index: t.index});
    t.hooks?.narrate?.({kind: 'prompt', index: t.index, note: `【课件｜第 ${t.index + 1} 屏讲完了，现在问小朋友一个问题】\n请用一两句很自然的话把下面这个问题问出来（可以叫他的名字），问完就停下，安静地等他回答，不要自己回答：\n${item.ask}`});
    publish(t);
  }

  function listen(t) {
    if (!current(t)) return;
    const token = ++t.pause;
    t.phase = 'listening'; t.turn = null;
    t.listenUntil = now() + listenMs;
    record(t, {type: 'teach.listen', id: t.id, index: t.index});
    publish(t);
    clearTimeout(t.listenTimer);
    t.listenTimer = setTimeout(() => {
      if (!current(t) || t.pause !== token || t.phase !== 'listening') return;
      reply(t, null);
    }, listenMs);
    t.listenTimer.unref?.();
  }

  /** The child answered (or did not): V says something back, then the lesson goes on. */
  function reply(t, answer) {
    if (!current(t)) return;
    clearTimeout(t.listenTimer);
    t.pause += 1;
    t.turn = 'reply'; t.voiceKind = 'reply'; t.phase = 'replying'; t.speech = ''; t.speechDone = false;
    const key = t.promptAnswer ? `\n参考答案：${t.promptAnswer}` : '';
    const note = answer
      ? `【小朋友回答了】\n你刚才问：${t.prompt}\n他说：「${clean(answer, 200)}」${key}\n请用两三句短话回应：答对了就具体地夸他对在哪里；答错或只对一半，就温柔地把正确的想法说出来，不批评；如果他其实是在提问，就简短回答。不要再提新问题，最后一句自然地收回来（比如“我们接着看”）。`
      : `【小朋友没有回答】\n你刚才问：${t.prompt}${key}\n请用两三句短话，温柔地把答案说出来（可以说“没关系，我们一起想”），不要再提新问题，最后一句自然地收回来。`;
    record(t, {type: 'teach.reply', id: t.id, index: t.index, answered: Boolean(answer)});
    t.hooks?.narrate?.({kind: 'reply', index: t.index, note});
    publish(t);
  }

  function advanceScreen(t) {
    const token = ++t.pause;
    t.phase = 'narrating';
    t.pauseTimer = setTimeout(() => {
      if (!current(t) || t.pause !== token || t.mode === 'silent') return;
      if (t.index + 1 >= t.lesson.screens.length) { t.phase = 'done'; record(t, {type: 'teach.done', id: t.id}); publish(t); return; }
      t.index += 1; t.reveal = 0; t.resumeAt = 0; t.restoredAt = 0;
      record(t, {type: 'teach.next', id: t.id, index: t.index});
      narrate(t, 0);
    }, screenPauseMs);
    t.pauseTimer.unref?.();
  }

  function setMode(id, mode, {restore = false} = {}) {
    const t = get(id);
    if (!t || !['explain', 'silent'].includes(mode) || t.mode === mode) return t ? snapshot(t) : null;
    t.mode = mode;
    record(t, {type: 'teach.mode', id: t.id, mode, phase: t.phase});
    if (agent) return switchMode(t, restore);
    if (mode === 'silent') {
      clearTimeout(t.pauseTimer); clearTimeout(t.listenTimer); t.pause += 1; t.prompt = null; t.promptAnswer = null;
      t.hooks?.stop?.();
      t.turn = null; t.speechDone = false; t.phase = 'silent';
      publish(t);
      return snapshot(t);
    }
    // Back to explaining: go on from where the screen's script stands (or start this screen).
    if (t.started) {
      const from = t.patch ? t.resumeAt : t.reveal;
      narrate(t, Math.min(from, t.lesson.screens[t.index].say.length));
    }
    return snapshot(t);
  }

  /**
   * A lesson that is a goal, switched between 「V 来讲」 and 「我来讲」 mid-class: the screen and how far into it the class
   * is are kept. To 我来讲: V stops, and the page keeps what has been said on it. To V 来讲: V goes on from the line the
   * teacher (or V before) had got to, on the lesson's page (put back if something else was drawn meanwhile).
   */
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
    clearTimeout(t.pauseTimer); clearTimeout(t.listenTimer); t.pause += 1;
    // (A turn V itself asked for goes on in V's own reply: nothing to stop.)
    if (!(agent && t.byTool)) t.hooks?.stop?.();
    t.patch = null; t.asking = null; t.askedAt = null; t.turn = null; t.speechDone = false; t.prompt = null; t.promptAnswer = null; t.speech = '';
    t.prompted.delete(t.lesson.screens[Math.max(0, Math.min(t.lesson.screens.length - 1, Number(index) | 0))]?.id);
    t.index = at; t.reveal = 0; t.resumeAt = 0; t.restoredAt = 0; t.turnedAt = now(); t.saidOnScreen = 0; t.shown = 0; t.lineBase = 0;
    record(t, {type: 'teach.goto', id: t.id, index: at});
    if (agent) {
      clearTimeout(t.quietTimer); t.awaiting = null;
      t.phase = t.mode === 'explain' ? 'narrating' : 'silent'; present(t); publish(t);
      if (t.mode === 'explain' && !t.byTool) t.hooks?.narrate?.({kind: 'screen', index: at, note: `【翻页】屏幕翻到了第 ${at + 1} 屏「${t.lesson.screens[at].title}」，从这一屏讲起。`});
      return snapshot(t);
    }
    if (t.mode === 'explain') narrate(t, 0); else { t.phase = 'silent'; publish(t); }
    return snapshot(t);
  }

  /** Events from the voice layer: ready, transcript (assistant/user), response.done, playback.state. */
  function voiceEvent(id, event) {
    const t = get(id);
    if (!t || !event) return;
    if (agent) { agentEvent(t, event); return; }
    if (event.type === 'ready') { start(id); return; }
    if (event.type === 'playback.state') {
      t.speaking = event.speaking === true;
      if (!t.speaking && t.speechDone && ['narrating', 'answering', 'prompting', 'replying'].includes(t.phase)) finished(t);
      return;
    }
    if (event.type === 'response.done') {
      if (event.status && event.status !== 'completed') return;
      if (!t.turn) return;
      t.speechDone = true;
      // The audio plays on after the voice finished writing it: the phone says when it has drained
      // (playback.state), and if that word never comes the length of what was said is the backstop.
      clearTimeout(t.speechTimer);
      const chars = Array.from(t.speech ?? '').length;
      t.speechTimer = setTimeout(() => { if (current(t) && t.turn) { t.speechDone = false; t.speaking = false; finished(t); } }, Math.min(90000, 3500 + chars * 230));
      t.speechTimer.unref?.();
      if (!t.speaking) finished(t);
      return;
    }
    if (event.type === 'transcript') {
      if (event.role === 'assistant') {
        const text = String(event.text ?? '');
        if (event.final) t.speech = text; else t.speech = t.speech + text;
        t.speaking = true;
        if (t.turn === 'narrate' || t.turn === 'answer') {
          const screen = t.patch ? t.patch.screen : t.lesson.screens[t.index];
          if (!screen) return;
          const covered = coveredLines(screen.say, t.speech);
          if (covered > t.reveal) { t.reveal = covered; publish(t); }
        }
        return;
      }
      if (event.role === 'user' && event.final) {
        if (agent) heard(t, event.text, event.typed || event.source === 'typed' ? 'typed' : 'voice');
        else userSaid(t, event.text, event.typed || event.source === 'typed' ? 'typed' : 'voice');
      }
    }
  }

  /**
   * A lesson that is a goal (agent): V's own model takes it screen by screen and decides on every word; the lesson only
   * follows. What V says lights the page up as far as it has got; what the caller says opens the floor (and stops the
   * screen where it was); a question V asked and no answer comes to is noted to V once, after a while.
   */
  function agentEvent(t, event) {
    if (event.type === 'ready') { start(t.id); return; }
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
      if (t.mode === 'silent' || t.patch) return;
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
      const screen = t.patch ? t.patch.screen : t.lesson.screens[t.index];
      const covered = screen ? coveredLines(screen.say, t.speech) : 0;
      if (covered > t.reveal) { t.reveal = covered; if (!t.patch) t.resumeAt = Math.max(t.resumeAt, covered); publish(t); }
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
    if (agent && t.mode === 'silent') { record(t, {type: 'teach.heard-silent', id: t.id, chars: said.length}); return; }
    if (t.mode === 'silent' && kind !== 'typed') {
      record(t, {type: 'teach.heard-silent', id: t.id, chars: said.length});
      void isQuestion(t, said).then(yes => {
        if (!current(t) || t.mode !== 'silent') return;
        if (yes) { record(t, {type: 'teach.forwarded', id: t.id}); t.hooks?.forward?.(said); }
        else record(t, {type: 'teach.ignored', id: t.id});
      });
      return;
    }
    if (t.mode === 'silent') return;
    clearTimeout(t.quietTimer);
    if (t.phase === 'asking') t.awaiting = t.asked ? {ask: t.lesson.screens[t.index].ask ?? '', answer: t.lesson.screens[t.index].answer ?? ''} : null;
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
  function drained(t, _since, capMs = 30000) {
    const since = t.heardSeq ?? 0;
    return new Promise(resolve => {
      let started = t.speaking, idle = null;
      const finish = ok => { clearTimeout(cap); clearTimeout(idle); t.drained = t.drained.filter(item => item !== waiter); resolve(ok); };
      const settle = () => { clearTimeout(idle); idle = setTimeout(() => finish((t.heardSeq ?? 0) === since), started ? 150 : settleMs); };
      // (The caller speaking ends the wait at once: a tool still waiting holds V's answer to them back — the call of
      // 23:39, a question asked over a screen's narration answered only when its 25 s of audio had played out.)
      const waiter = speaking => { if (speaking === 'heard') finish(false); else if (speaking) { started = true; clearTimeout(idle); } else settle(); };
      const cap = setTimeout(() => finish((t.heardSeq ?? 0) === since), capMs);
      t.drained.push(waiter);
      if (!t.speaking) settle();
    });
  }

  /** The lesson as a goal on the call (realtime-direct-tools/call-goal.mjs). */
  function goalOf(id) {
    const t0 = get(id);
    if (!t0) return null;
    return {
      kind: 'lesson', title: `把《${t0.lesson.title}》这堂课讲完`,
      instructions: LESSON_GOAL_INSTRUCTIONS, tools: LESSON_GOAL_TOOLS,
      drops: ['play_lesson'],
      ownsTurn: () => false,
      state: () => goalState(get(id)),
      call: (name, args) => goalTool(get(id), name, args),
    };
  }

  const numbered = (lines, from = 0) => lines.map((line, at) => `${from + at + 1}. ${line}`).join('\n');

  function goalState(t) {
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
    if (t.phase === 'done') { lines.push('整堂课讲完了。简单总结一两句，问他还有没有想问的；他要下课就调用 lesson_end。'); return lines.join('\n'); }
    const len = screen.say.length, said = Math.min(t.resumeAt, len);
    lines.push(`这一屏的讲稿：\n${numbered(screen.say)}`);
    lines.push(said >= len ? '这一屏的讲稿已经讲完了，不要再重复。' : said > 0 ? `已经讲到第 ${said} 句，从第 ${said + 1} 句接着讲，前面讲过的不要重复。` : '这一屏还没开始讲。');
    if (screen.ask) lines.push(`这一屏讲完后要问他：「${screen.ask}」${screen.answer ? `（参考答案：${screen.answer}）` : ''}。${t.asked === screen.id ? '这个问题已经问过了。' : '问出来后调用 lesson_ask。'}`);
    else lines.push('这一屏没有要问的问题：讲完就调用 lesson_next。');
    if (t.phase === 'asking') lines.push('你已经问了问题，正在等他回答。');
    if (t.awaiting) lines.push(`你刚问了他「${t.awaiting.ask}」。他要是在回答，就回应（答对具体夸，答错温柔说出正确想法），然后调用 lesson_next。`);
    if (t.phase === 'talking') lines.push('他插话了，你们在聊课件以外的东西（画板可能翻到了新的一页）。聊完调用 lesson_continue 回到课件。');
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
  const switched = (t, mode) => t.mode !== mode;
  const SWITCHED = {ok: false, ignored: true, note: '换了人讲课，这一步不做了。'};

  async function goalTool(t, name, args = {}) {
    if (!t || !current(t)) return {ok: false, error: '这堂课已经结束了'};
    record(t, {type: 'teach.tool', id: t.id, name});
    const calledAt = now(), mode = t.mode;
    // (`ignored`: a result that is no reason for V to speak again. The caller's words get their own reply; a second one
    // from the tool's return said the same thing twice — the call of 18:53: "是不是困啦" twice, "你觉得呢？" after every question.)
    if (name === 'lesson_next') {
      if (t.turning) return {ok: false, ignored: true, note: '已经在翻页了'};
      t.turning = true;
      let heard;
      try { heard = await drained(t, calledAt); } finally { t.turning = false; }
      // The page turns when the voice has finished the screen, not when its words were written.
      if (!heard) return {ok: false, ignored: true, note: '他插话了，这一屏还没翻；回应完他再翻。'};
      if (!current(t)) return {ok: false, error: '这堂课已经结束了'};
      if (switched(t, mode)) return SWITCHED;
      // A screen turned to and not yet said is not turned past (two page turns in one breath skipped a screen).
      // (Not in 「我来讲」: the teacher shows the screen, and asking V to turn it is no cue for V to teach it.)
      if (t.mode !== 'silent' && t.phase !== 'done' && (t.saidOnScreen ?? 0) < 12 && t.turnedAt && now() - t.turnedAt < 60000) return {ok: false, ...screenBrief(t), instruction: `第 ${t.index + 1} 屏还没讲，先把它讲完。`};
      // Back from a talk with the screen not finished: its rest first, unless they asked for the next one (00:33 probe:
      // 「好，接着讲吧」 after a question cut the first screen at its 4th line, and V turned to the second, three lines unsaid).
      if (t.phase === 'talking' && t.resumeAt < t.lesson.screens[t.index].say.length && !SKIP.test(t.lastHeard ?? '')) return goalTool(t, 'lesson_continue');
      clearTimeout(t.quietTimer);
      t.patch = null; t.asking = null; t.askedAt = null; t.awaiting = null;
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
      if (!await drained(t, calledAt)) return {ok: false, ignored: true, note: '他已经开口了。'};
      if (!current(t)) return {ok: false, error: '这堂课已经结束了'};
      if (switched(t, mode)) return SWITCHED;
      const screen = t.lesson.screens[t.index];
      if ((t.saidOnScreen ?? 0) < 12 && t.turnedAt && now() - t.turnedAt < 60000) return {ok: false, instruction: `第 ${t.index + 1} 屏还没讲，先把它讲完再问。`};
      t.asked = screen.id; t.phase = 'asking'; t.awaiting = {ask: screen.ask ?? '', answer: screen.answer ?? ''};
      t.prompted.add(screen.id);
      record(t, {type: 'teach.prompt', id: t.id, index: t.index});
      publish(t);
      if (!t.speaking) quietLater(t);
      return {ok: true, ignored: true, note: '麦克风开着，在等他回答。'};
    }
    if (name === 'lesson_continue') {
      // The answer is heard (and drawn) before the board turns back: called with the answer, it took the page back at
      // once and held it, and the butterflies asked for came up turns later (Tianyi's call of 23:12).
      if (!await drained(t, calledAt)) return {ok: false, ignored: true, note: '他又说话了，还没回到课件。'};
      if (!current(t)) return {ok: false, error: '这堂课已经结束了'};
      if (switched(t, mode)) return SWITCHED;
      const screen = t.lesson.screens[t.index];
      clearTimeout(t.quietTimer);
      t.patch = null; t.asking = null; t.askedAt = null; t.restoredAt = now(); t.awaiting = null;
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

  /** The page's 「继续」 button: as if the child said it. */
  function resume(id) {
    const t = get(id);
    if (!t) return null;
    if (t.phase === 'paused' || t.mode === 'silent' && t.patch) goOn(t);
    return snapshot(t);
  }

  return {open, close, attach, get, state, subscribe, watch, waitFor, logOf, start, startFrom, setMode, step, goto, resume, voiceEvent, snapshot, rewriteMessages, goalOf};
}
