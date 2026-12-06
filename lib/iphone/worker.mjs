// The owner's iPhone as a worker: a whole task goes to Poki's own agent on the phone (`ask_poki`),
// which does it there with the owner's own model, saved skills and approvals, and answers with the
// result. V decides nothing about the phone's screens: no model of ours drives taps, no word lists,
// no coordinates. The voice model only hands the task over and tells the result when it is back.
//
// Poki answers ask_poki within the relay's deadline; a longer task answers "working:" and the result
// is fetched with {check: true} on the same MCP session. Its finished answer reads
//   result: done|not done: <summary>
//   <answer line, if the task asked for one>
//   Poki said: <its last words>
//   error: <why>                       (when it failed)
// Only that structure is read here; what it says goes back to V as it is.
//
// The backend V also gets Poki's raw look and do through its call lease (operations iphone.look,
// iphone.do), and the same hand-off (iphone.ask).
//
// Every task records its status, how long it took and how many relay calls it made, never what
// was asked or answered.
import {pokiText, readScreen} from './screen.mjs';

const UNAVAILABLE = '手机上的 Poki 没有开放「ask_poki 工具」或还没设置模型：请在 Poki 的「设置 › 高级 › 调试 › 测试选项」里打开「ask_poki 工具」，在「设置 › 模型」里选好模型，然后重启 Poki。';

/**
 * Reads Poki's `status` (read-only, outside its one-call gate): the step running now and an approval
 * waiting on the phone. Only the structure is read: `running: <tool>: …` and
 * `approval waiting on the phone: <summary> (<reason>, id <id>)`.
 */
export function readPokiStatus(text) {
  const lines = String(text ?? '').split('\n').map(line => line.trim());
  const running = lines.find(line => /^running: /u.test(line))?.slice(9) ?? null;
  const approval = lines.map(line => /^approval waiting on the phone: (.*) \((.*), id ([^)]+)\)$/u.exec(line)).find(Boolean);
  return {running, approval: approval ? {summary: approval[1], id: approval[3]} : null};
}

/** Reads Poki's hand-off answer: {state, say, text}. */
export function readPokiAnswer(text) {
  const lines = String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  if (/^working:/u.test(lines[0] ?? '')) return {state: 'working', say: '', text};
  if (/^nothing pending:/u.test(lines[0] ?? '')) return {state: 'lost', say: '', text};
  if (/^busy:/u.test(lines[0] ?? '')) return {state: 'busy', say: '', text};
  const result = lines.map(line => /^result: (done|not done): ?(.*)$/u.exec(line)).find(Boolean);
  const said = lines.map(line => /^Poki said: ?(.*)$/u.exec(line)).find(Boolean)?.[1] ?? '';
  const error = lines.map(line => /^error: ?(.*)$/u.exec(line)).find(Boolean)?.[1] ?? '';
  // The answer line is what the task asked to find out: the line right after the result line.
  const at = lines.findIndex(line => /^result: /u.test(line));
  const answer = at >= 0 && lines[at + 1] && !/^(Poki said|error):/u.test(lines[at + 1]) ? lines[at + 1] : '';
  const state = result ? (result[1] === 'done' ? 'done' : 'not_done') : error ? 'failed' : said ? 'answered' : 'empty';
  const say = [answer || result?.[2] || said, state === 'done' || state === 'answered' ? '' : error].filter(Boolean).join(' ');
  return {state, say: say.slice(0, 600), text};
}

/**
 * relay: createPokiRelay(); label: the owner's phone (or a function giving it); record(event) gets
 * timing events without content. maxMs bounds how long one hand-off is followed.
 */
export function createPokiWorker({relay, label, record = () => {}, now = () => performance.now(), maxMs = 300_000, callTimeoutMs = 60_000, statusEveryMs = 5000, backendHoldMs = 120_000} = {}) {
  const labelNow = typeof label === 'function' ? label : () => label;
  let busy = false;
  // The backend V (holder 'backend') works the screen step by step; a voice task in between would
  // move the same screen, and Poki records both into one task, so a saved skill could mix them. So
  // the two exclude each other: the backend holds the phone until backendHoldMs after its last call
  // (maxMs while a task it handed to Poki is still working), or until a do with finish.
  let backendUntil = 0;

  function finish(trace, outcome) {
    const totalMs = Math.round(now() - trace.started);
    const seen = trace.seen ?? {};
    record({type: 'iphone.task', task: trace.kind, status: outcome.status, timing: {totalMs, pokiCalls: trace.calls, waits: trace.waits,
      ...(trace.seen ? {statusReads: seen.reads, steps: seen.steps, firstStepMs: seen.firstStepMs ?? null, approvals: seen.approvals, approvalWaitMs: seen.approvalWaitMs} : {})}});
    return {...outcome, ms: totalMs};
  }

  async function call(trace, name, args, signal) {
    trace.calls++;
    return relay.callTool(labelNow(), name, args, {signal, timeoutMs: callTimeoutMs});
  }

  /**
   * While Poki works, its status is read every few seconds. Only a change of state is a new stage of the task
   * (onStage): an approval waiting on the phone (12/06: a WeChat task ended "not done" after 144 s, Poki's
   * approval wait being 115 s, with nobody told to look at the phone), and Poki going on once it is settled.
   * Steps only count within a stage ({detail}), a fact for the call's writer when it asks, not a reason to
   * speak. What a step does or an approval is for is not passed on: they can hold the text being typed.
   */
  function follow(trace, signal, stage) {
    const seen = trace.seen = {reads: 0, steps: 0, approvals: 0, approvalWaitMs: 0, firstStepMs: null};
    const stop = new AbortController(), both = AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]);
    let last = null, approvalId = null, approvalSince = null, stageNow = '已交给手机上的 Poki';
    const steps = () => seen.steps ? {detail: `已做 ${seen.steps} 步`} : {};
    const loop = (async () => {
      while (!both.aborted) {
        await new Promise(resolve => { const timer = setTimeout(resolve, statusEveryMs); both.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, {once: true}); });
        if (both.aborted) break;
        let status;
        try { status = readPokiStatus(pokiText(await relay.callTool(labelNow(), 'status', {}, {signal: both, timeoutMs: 8000}))); seen.reads++; }
        catch { continue; }
        const stepped = Boolean(status.running && status.running !== last);
        if (stepped) { seen.steps++; seen.firstStepMs ??= Math.round(now() - trace.started); }
        last = status.running;
        // A change of state is a new stage; a step within one only updates its count.
        if (status.approval && status.approval.id !== approvalId) {
          approvalId = status.approval.id; approvalSince = now(); seen.approvals++;
          stage(stageNow = '有一步在等你在手机上确认，确认前 Poki 不会继续', steps());
        } else if (!status.approval && approvalSince != null) {
          seen.approvalWaitMs += Math.round(now() - approvalSince); approvalSince = null; approvalId = null;
          stage(stageNow = '那一步的确认已经处理了', steps());
        } else if (stepped) stage(stageNow, steps());
      }
      if (approvalSince != null) seen.approvalWaitMs += Math.round(now() - approvalSince);
    })();
    return async () => { stop.abort(); await loop; };
  }

  /** The hand-off: the task to Poki, then its answer, waiting while it says it is still working. */
  async function handOff(trace, task, signal, stage) {
    stage('已交给手机上的 Poki');
    const done = follow(trace, signal, stage);
    try { return await handOffAnswer(trace, task, signal, stage); } finally { await done(); }
  }

  async function handOffAnswer(trace, task, signal, stage) {
    const first = await call(trace, 'ask_poki', {task}, signal);
    // Poki lists ask_poki only when its own agent is switched on and has a model.
    if (first.isError && /^unknown tool /u.test(pokiText(first))) return {status: 'unavailable', message: UNAVAILABLE};
    let answer = readPokiAnswer(pokiText(first));
    while (answer.state === 'working') {
      if (now() - trace.started > maxMs) return {status: 'still_working', message: 'Poki 还在手机上做这件事，结果稍后可以再问。'};
      trace.waits++;
      answer = readPokiAnswer(pokiText(await call(trace, 'ask_poki', {check: true}, signal)));
    }
    if (answer.state === 'busy') return {status: 'busy', message: '手机上的 Poki 正在做别的事，这件没有开始。'};
    if (answer.state === 'lost') return {status: 'unknown', message: '和手机的连接换过，这件事的结果没拿到；手机上可能已经做了。'};
    if (answer.state === 'done' || answer.state === 'answered') return {status: 'done', result: answer.say || '手机上做完了。'};
    if (answer.state === 'not_done') return {status: 'not_done', message: answer.say || '手机上没做完。'};
    return {status: 'failed', message: answer.say || 'Poki 没有给出结果。'};
  }

  /**
   * kind: 'task' {task} | 'look' {full} | 'do' {actions, intent, finish} | 'ask' {task} or {check}
   * | 'skills' {action, ...}. holder 'backend': the backend V's entry (see backendUntil).
   */
  async function run(kind, args = {}, {signal, onStage = () => {}, holder = null} = {}) {
    if (kind === 'task' && busy) return {status: 'busy', message: '手机上一件事还没做完。'};
    if (kind === 'task' && now() < backendUntil) return {status: 'busy', message: '后台的 V 正在用手机，这件没有开始。'};
    if (holder === 'backend' && busy) return {status: 'busy', message: '手机正在做通话里交代的事，稍后再试。'};
    if (!relay.connected(labelNow())) return {status: 'offline', message: '手机上的 Poki 没有连到 V（Poki 需要开着，并已设置 V 的连接）。'};
    if (holder === 'backend') backendUntil = now() + backendHoldMs;
    const trace = {kind, started: now(), calls: 0, waits: 0};
    const stage = (text, options = {}) => { try { onStage(`手机：${text}`, options); } catch {} };
    if (kind === 'task') busy = true;
    try {
      if (kind === 'task') return finish(trace, await handOff(trace, args.task, signal, stage));
      // The backend V's raw access: Poki's own answer, as an agent expects it.
      const result = kind === 'look' ? await call(trace, 'look', {picture: false, ...(args.full ? {full: true} : {})}, signal)
        : kind === 'do' ? await call(trace, 'do', {actions: args.actions, picture: false, intent: args.intent, ...(args.finish ? {finish: true} : {})}, signal)
          : kind === 'skills' ? await call(trace, 'skills', args, signal)
            : await call(trace, 'ask_poki', args.check ? {check: true} : {task: args.task}, signal);
      if (holder === 'backend' && kind === 'do' && args.finish && !result.isError) backendUntil = 0;
      // A task handed to Poki's own agent runs on after this call (up to maxMs): while Poki says it is
      // still working, the backend keeps the phone; the answer coming back leaves the usual hold.
      if (holder === 'backend' && kind === 'ask' && !result.isError && readPokiAnswer(pokiText(result)).state === 'working') backendUntil = now() + maxMs;
      const screen = readScreen(result);
      return finish(trace, {status: result.isError ? 'failed' : 'observed', ...(screen.app ? {front: screen.app} : {}), text: screen.text});
    } catch (error) {
      // A phone that does not list ask_poki: Poki's own agent is off there.
      if (error?.code === 'rpc_error') return finish(trace, {status: 'unavailable', message: UNAVAILABLE});
      const status = error?.code === 'cancelled' || signal?.aborted ? 'cancelled' : error?.code === 'phone_offline' ? 'offline' : 'unknown';
      return finish(trace, {status, message: status === 'unknown' ? '和手机的连接中断了，这件事可能已经在手机上做了，先别重试。' : String(error?.message ?? '')});
    } finally {
      if (kind === 'task') busy = false;
    }
  }

  // configured: the owner's phone is in the connector file (it may still be offline).
  return {run, connected: () => relay.connected(labelNow()), configured: () => Boolean(labelNow())};
}
