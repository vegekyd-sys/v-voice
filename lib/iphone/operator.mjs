// One phone task, start to finish, inside one tool call.
//
// The voice model asks for an outcome (open this app at that search, play this, draft that
// message); this module gets there on the owner's iPhone through Poki and answers with what the
// phone read back. Between reads, a fast model decides the next actions from the screen: Poki's
// numbered elements and its screenshot, so what only shows in the picture (images, icons without a
// label, a video's frame) is seen too.
// Nothing here decides by word lists, fixed coordinates or scripted tap sequences: the model reads
// the screen, Poki finds elements by what they show, and a path that worked once can be replayed
// from Poki's own saved skills, each step checked against the screen.
//
// Every task records where its time went (relay round trips, Poki's own read times, model time),
// without screen content, so the slow leg is measured instead of guessed.
import {pictureBytes, readScreen, screenForModel, screenForVoice} from './screen.mjs';

export const OPERATOR_INSTRUCTIONS = `你在用户本人的 iPhone 上替语音助手 V 完成一件明确的事。每一轮你会看到：目标、你之前做过的动作、手机当前屏幕（前台 App、编号元素；+ 是新出现的，~ 是移动过的），以及一张截图（一个像素就是一个屏幕点，和元素的 [x,y,w,h] 同一坐标）。元素列表里没有、只在截图上看得到的东西，用截图上的点去点。
只输出一个 JSON 对象，不要别的文字：
- 继续操作：{"do":[动作...],"why":"一句话"}。动作格式：{"tap":编号}、{"tap":[x,y]}（截图上的点）、{"type":"文字","ref":编号}、{"key":"return"}、{"scroll_to":"文字"}、{"swipe":"up"}、{"back":true}、{"wait_until":"文字"}、{"run":"技能名"}、{"path":{"goal":"…","steps":[{"tap":"屏幕上的字"},…]}}。能预见的几步放进同一次；屏幕上列出了已保存的技能且正合适时，用 run。
- 完成：{"done":true,"result":"一句话说明手机现在的结果，给语音助手转述，不超过80字"}
- 做不下去：{"stuck":"原因，不超过40字"}。需要用户本人做的（登录、验证码、付款、权限弹窗）也用 stuck。
规则：只做目标要求的事；不付款、不删除、不关注、不点赞、不改设置、不发消息给目标以外的人。编号只用最新屏幕上的。目标写明“停在发送前”时，把文字填进输入框后立即 done，绝不按发送键或回车。`;

const GOALS = {
  open: ({app, query}) => query ? `在「${app}」里搜索「${query}」，停在搜索结果页。` : `打开「${app}」。`,
  play: ({app, what}) => `在「${app}」里找到「${what}」并开始播放。确认已经在播放（例如出现暂停键或正在播放条）再 done。`,
  send: ({app, to, text}) => `在「${app}」里打开和「${to}」的对话，把下面这段文字填进输入框，停在发送前（不要发送）：\n${text}`,
};

/** The first complete JSON object in the reply (a fence, a second object or a trailing note around it is ignored). */
export function parseDecision(text) {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0, quoted = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; continue; }
      if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try { const value = JSON.parse(text.slice(start, i + 1)); if (value && typeof value === 'object' && !Array.isArray(value)) return value; } catch {}
        break;
      }
    }
  }
  return null;
}

/** What kind of answer the model gave, for the timing record (never its words). */
const decisionKind = decision => !decision ? 'unparsed' : decision.done ? 'done' : decision.stuck ? 'stuck'
  : actionsOf(decision).length ? 'do' : 'empty';
const actionsOf = decision => Array.isArray(decision?.do) ? decision.do.filter(a => a && typeof a === 'object' && !Array.isArray(a)).slice(0, 8) : [];

/** A failure of the operator's own model, told apart from the phone link. */
class ModelError extends Error { code = 'model'; }

async function completeText(complete, messages, signal) {
  let text = '';
  for await (const delta of complete({messages, signal})) text += delta;
  return text;
}

/**
 * relay: createPokiRelay(); label: the owner's phone (or a function giving it, when the connector
 * file is read again); complete: a chat-completion stream (fast,
 * no thinking). record(event) receives timing events with no screen content.
 */
export function createIphoneOperator({relay, label, complete, now = () => performance.now(), record = () => {},
  maxSteps = 6, deadlineMs = 25_000, pictures = true} = {}) {
  const labelNow = typeof label === 'function' ? label : () => label;
  let busy = false;

  async function poki(trace, step, name, args, signal) {
    const started = now();
    const result = await relay.callTool(labelNow(), name, args, {signal, timeoutMs: Math.max(1000, trace.deadline - now())});
    const screen = readScreen(result);
    const ms = Math.round(now() - started);
    trace.segments.push({step, kind: 'poki', tool: name, ms, phoneReadMs: screen.readMs, transportMs: screen.readMs == null ? null : Math.max(0, ms - screen.readMs),
      pictureBytes: pictureBytes(screen), ...(screen.app ? {} : {noScreen: true}), ...(screen.isError ? {pokiError: true} : {})});
    return screen;
  }

  const withPicture = (text, screen) => screen.picture
    ? [{type: 'text', text}, {type: 'image_url', image_url: {url: `data:${screen.picture.mimeType};base64,${screen.picture.data}`}}] : text;

  async function ask(trace, step, messages, signal) {
    const started = now();
    let text;
    try { text = await completeText(complete, messages, signal); }
    catch (error) {
      trace.segments.push({step, kind: 'model', ms: Math.round(now() - started), error: error?.name === 'AbortError' ? 'timeout' : 'failed'});
      if (signal?.aborted) throw error;
      throw new ModelError(String(error?.message ?? error));
    }
    return {text, ms: Math.round(now() - started)};
  }

  // One decision; a reply that is not an action, a finish or a stop is asked for once more.
  async function decide(trace, step, goal, history, screen, signal) {
    const messages = [
      {role: 'system', content: OPERATOR_INSTRUCTIONS},
      {role: 'user', content: withPicture([`目标：${goal}`, history.length ? `之前的动作：\n${history.join('\n')}` : '', `当前屏幕：\n${screenForModel(screen)}`].filter(Boolean).join('\n\n'), screen)},
    ];
    for (let attempt = 0; ; attempt++) {
      const {text, ms} = await ask(trace, step, messages, signal);
      const decision = parseDecision(text), kind = decisionKind(decision);
      trace.segments.push({step, kind: 'model', ms, decision: kind, chars: text.length});
      if (!['unparsed', 'empty'].includes(kind) || attempt) return kind === 'empty' ? {...decision, do: []} : decision;
      messages.push({role: 'assistant', content: text.slice(0, 600) || '（空）'},
        {role: 'user', content: kind === 'unparsed' ? '上一条不是一个 JSON 对象。按格式只输出一个 JSON 对象：继续操作、完成或做不下去。' : '上一条没有可执行的动作。已经达到目标就输出 done，做不下去就输出 stuck，否则给出动作。'});
    }
  }

  function finish(trace, outcome) {
    const total = Math.round(now() - trace.started);
    const sum = kind => trace.segments.filter(s => s.kind === kind).reduce((a, s) => a + s.ms, 0);
    const timing = {totalMs: total, pokiMs: sum('poki'), modelMs: sum('model'), pokiCalls: trace.segments.filter(s => s.kind === 'poki').length,
      phoneReadMs: trace.segments.reduce((a, s) => a + (s.phoneReadMs ?? 0), 0)};
    record({type: 'iphone.task', task: trace.kind, app: trace.app ?? null, status: outcome.status, steps: trace.steps, timing, segments: trace.segments});
    return {...outcome, steps: trace.steps, ms: total};
  }

  function blocked(screen) {
    if (screen.locked) return {status: 'locked', message: '手机锁着，请用户解锁后再说一次。'};
    return null;
  }

  /** One question about the screen, answered by the model from the elements and the screenshot. */
  async function answer(trace, question, screen, signal) {
    const started = now();
    const messages = [
      {role: 'system', content: '你在替语音助手 V 看用户本人 iPhone 的当前屏幕。根据元素列表和截图回答问题，只说屏幕上确实有的内容，看不清或没有就直说。用口语，不超过120字，只输出回答。'},
      {role: 'user', content: withPicture(`问题：${question}\n\n当前屏幕：\n${screenForModel(screen)}`, screen)},
    ];
    const {text} = await ask(trace, 1, messages, signal);
    trace.segments.push({step: 1, kind: 'model', ms: Math.round(now() - started), chars: text.length});
    return text.trim().slice(0, 240);
  }

  async function launch(trace, app, signal, picture) {
    let screen = await poki(trace, 0, 'do', {actions: [{launch: app}], picture, intent: `打开${app}`}, signal);
    trace.steps++;
    // A cold start can outlast Poki's own wait (12/06: QQ Music opened, the answer had no screen and
    // V said it had failed): what the phone shows now decides, not the launch's answer.
    if (screen.isError || !screen.app) screen = await poki(trace, 0, 'look', {picture}, signal);
    const stop = blocked(screen);
    if (stop) return {stop};
    if (!screen.app) return {stop: {status: 'not_opened', message: `没能打开「${app}」，可能手机上没装或名字不对。`}};
    return {screen, front: screen.app};
  }

  async function operate(trace, goal, screen, front, {draft, text}, signal) {
    const history = [];
    let typedDraft = false;
    for (let step = 1; step <= maxSteps; step++) {
      if (now() > trace.deadline) return {status: 'timeout', message: '这一步超时了，手机上可能停在中途。'};
      const decision = await decide(trace, step, goal, history, screen, signal);
      if (!decision) return {status: 'failed', message: '操作手机的模型这一步没给出能执行的动作，手机停在当前页面。', front: screen.app};
      if (decision.done) {
        if (screen.app !== front) return {status: 'unconfirmed', message: `最后看到前台不是「${front}」。`, front: screen.app};
        if (draft && !typedDraft) return {status: 'unconfirmed', message: '还没确认文字已经填进输入框。'};
        return {status: draft ? 'draft_ready' : 'observed', result: String(decision.result ?? '').slice(0, 120), front: screen.app};
      }
      if (decision.stuck) return {status: 'needs_owner', message: String(decision.stuck).slice(0, 80)};
      let actions = actionsOf(decision);
      if (!actions.length) return {status: 'failed', message: '操作手机的模型没给出下一步，手机停在当前页面。', front: screen.app};
      // While drafting, typing is the last thing a batch may do.
      if (draft) { const at = actions.findIndex(a => typeof a.type === 'string'); if (at >= 0) actions = actions.slice(0, at + 1); }
      // A draft ends when its text is in the field: nothing may be pressed after that, and Return,
      // which sends in most messaging apps, is never pressed while drafting.
      if (draft && (typedDraft || actions.some(a => a.key === 'return' || a.path))) {
        return typedDraft ? {status: 'draft_ready', result: '文字已填好，停在发送前。', front: screen.app}
          : {status: 'failed', message: '草稿模式下不允许这一步。'};
      }
      trace.stage(String(decision.why ?? '').slice(0, 40) || `第 ${step} 步`);
      screen = await poki(trace, step, 'do', {actions, picture: pictures, intent: String(decision.why ?? goal).slice(0, 80)}, signal);
      trace.steps++;
      const stop = blocked(screen);
      if (stop) return stop;
      // Poki reads the field back after typing ("the field now reads …"): the draft counts only when
      // the readback holds the text.
      if (draft && actions.some(a => typeof a.type === 'string') && screen.text.includes(text.slice(0, 12))) typedDraft = true;
      history.push(`${step}. ${JSON.stringify(actions)}（${String(decision.why ?? '').slice(0, 40)}）`);
    }
    return {status: 'unfinished', message: `做了 ${maxSteps} 步还没完成，停在当前页面。`};
  }

  /** onStage(text): what the phone is doing now, for the call's task display (no screen content). */
  async function run(kind, args, {signal, onStage = () => {}} = {}) {
    if (busy) return {status: 'busy', message: '手机上一件事还没做完。'};
    if (!relay.connected(labelNow())) return {status: 'offline', message: '手机上的 Poki 没有连到 V（Poki 需要开着，并已设置 V 的连接）。'};
    busy = true;
    const trace = {kind, app: args?.app, started: now(), deadline: now() + deadlineMs, segments: [], steps: 0,
      stage: text => { try { onStage(`手机：${text}`); } catch {} }};
    try {
      if (kind === 'screen') {
        trace.stage('看屏幕');
        // With a question the model answers it from the screenshot too; without one, the labels.
        const asking = Boolean(args?.question && complete);
        const screen = await poki(trace, 0, 'look', {picture: asking && pictures}, signal);
        trace.steps++;
        const stop = blocked(screen);
        if (stop) return finish(trace, stop);
        if (!asking) return finish(trace, {status: 'observed', front: screen.app, screen: screenForVoice(screen)});
        return finish(trace, {status: 'observed', front: screen.app, answer: await answer(trace, args.question, screen, signal), screen: screenForVoice(screen, 800)});
      }
      if (kind === 'look' || kind === 'do') {
        // The backend V's raw access: Poki's own answer, as an agent expects it.
        const screen = kind === 'look' ? await poki(trace, 0, 'look', {picture: false, ...(args.full ? {full: true} : {})}, signal)
          : await poki(trace, 0, 'do', {actions: args.actions, picture: false, intent: args.intent, ...(args.finish ? {finish: true} : {})}, signal);
        trace.steps++;
        return finish(trace, {status: screen.isError ? 'failed' : 'observed', front: screen.app, text: screen.text});
      }
      // Only opening an app needs no model, so it needs no picture either.
      const driven = !(kind === 'open' && !args.query);
      if (driven && !complete) return finish(trace, {status: 'unavailable', message: '没有配置操作手机的模型。'});
      trace.stage(`打开${args.app}`);
      const opened = await launch(trace, args.app, signal, driven && pictures);
      if (opened.stop) return finish(trace, opened.stop);
      if (!driven) return finish(trace, {status: 'observed', front: opened.front, result: `已打开${args.app}`});
      const goal = GOALS[kind](args);
      const outcome = await operate(trace, goal, opened.screen, opened.front, {draft: kind === 'send', text: args.text ?? ''}, signal);
      return finish(trace, kind === 'send' && outcome.status === 'draft_ready'
        ? {...outcome, to: args.to, text: args.text, next: '草稿已在手机上，请用户本人看一眼后自己点发送。V 不会替用户发送。'} : outcome);
    } catch (error) {
      if (error?.code === 'model') return finish(trace, {status: 'failed', message: '操作手机的模型这一步没有回应，手机停在当前页面。'});
      const status = error?.code === 'cancelled' ? 'cancelled' : error?.code === 'phone_offline' ? 'offline' : 'unknown';
      return finish(trace, {status, message: status === 'unknown' ? '和手机的连接中断了，这一步可能已经执行，先别重试。' : String(error?.message ?? '')});
    } finally {
      busy = false;
    }
  }

  // configured: the owner's phone is in the connector file (it may still be offline).
  return {run, connected: () => relay.connected(labelNow()), configured: () => Boolean(labelNow())};
}
