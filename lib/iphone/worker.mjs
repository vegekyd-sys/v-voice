// The owner's iPhone is V's tool (platform apps/v-iphone, the node MCP server `iphone`): the v-iphone
// service on V holds the phone's relay, Poki's queue and the lock. Voice is a caller: a whole task goes to
// Poki's own agent on the phone through Gateway `tools.invoke` `iphone_ask_poki` with the call's own
// agentId and sessionKey, and Voice follows it by asking for its state (see apps/v-iphone/README.md,
// "Voice 的接口"). No model of ours drives the phone's screens: no word lists, no coordinates.
//
//   {task}            → {status: working|busy|offline, taskId, state, approvalWaiting, approvalId, steps, ms, text}
//   {check, taskId}   → {status: ok, taskId, state, approvalWaiting, approvalId, steps, ms, text}
//   {cancel, taskId}  → the same; the task ends as cancelled and the phone is free (Poki's work is not undone)
//
// A check reads the service's own state (it does not call the phone and holds no lock). Progress carries
// only ids and counts; what a step does or an approval is for is never passed on (it can hold the text being
// typed). Content is only in `text`, once a result is in.
//
// Every task records its status, how long it took and how many calls it made, never what was asked or answered.

const UNAVAILABLE = '手机上的 Poki 没有开放「ask_poki 工具」或还没设置模型：请在 Poki 的「设置 › 高级 › 调试 › 测试选项」里打开「ask_poki 工具」，在「设置 › 模型」里选好模型，然后重启 Poki。';
const MESSAGES = {
  offline: '手机上的 Poki 没有连到 V（Poki 需要开着，并已设置 V 的连接）。',
  busy: '手机正在做别的事（文字 V 在用，或上一件还没做完），这件没有开始。',
  not_done: '手机上没做完。',
  failed: 'Poki 没有给出结果。',
  still_working: 'Poki 还在手机上做这件事，结果稍后可以再问。',
  unavailable: UNAVAILABLE,
  lost: '这件事的结果没拿到，手机上可能已经做了，先别重试。',
  cancelled: '这件事已经放弃，手机上做到哪儿不会撤销。',
  unknown: '交给手机时没有收到回答，手机上可能已经开始做了，先别重试。',
};

/** The tool's answer as the service gives it: output.details.structuredContent of the tools.invoke receipt. */
export function iphoneAnswer(receipt) {
  // Gateway refused the call (the node tool guard, or no such tool): nothing started.
  if (receipt?.ok === false) throw Object.assign(Error('iphone_ask_poki was refused'), {code: 'refused'});
  const answer = receipt?.output?.details?.structuredContent ?? receipt?.details?.structuredContent ?? null;
  if (!answer || typeof answer !== 'object') throw Object.assign(Error('iphone_ask_poki gave no structured answer'), {code: 'no_answer'});
  return answer;
}

/**
 * invoke(args) per task: the call's own tools.invoke of iphone_ask_poki (see `gatewayInvoke`).
 * record(event) gets timing events without content. maxMs bounds how long one task is followed; the service
 * itself ends a task at 5 minutes (still_working), so this waits a little longer for it to say so.
 */
export function createIphoneCaller({record = () => {}, now = () => performance.now(), maxMs = 310_000, checkEveryMs = 2000} = {}) {
  function finish(trace, outcome) {
    const totalMs = Math.round(now() - trace.started), seen = trace.seen;
    record({type: 'iphone.task', status: outcome.status, timing: {totalMs, handOffMs: trace.handOffMs ?? null, checks: seen.checks, checkErrors: seen.checkErrors,
      steps: seen.steps, firstStepMs: seen.firstStepMs, approvals: seen.approvals, approvalWaitMs: seen.approvalWaitMs}});
    return {...outcome, ms: totalMs};
  }

  /** The end of a task, by its state. */
  function outcome(answer) {
    const state = answer.state ?? answer.status;
    const text = String(answer.text ?? '').trim();
    if (state === 'done') return {status: 'done', result: text || '手机上做完了。'};
    if (state === 'not_done' || state === 'failed') return {status: state, message: text || MESSAGES[state]};
    return {status: MESSAGES[state] ? state : 'failed', message: state === 'unavailable' ? text || UNAVAILABLE : MESSAGES[state] ?? MESSAGES.failed};
  }

  /**
   * One task: handed over, then its state read every few seconds. Only a change of state is a new stage (onStage):
   * an approval waiting on the phone (12/06: a WeChat task ended "not done" after 144 s, Poki's approval wait
   * being 115 s, with nobody told to look at the phone), and Poki going on once it is settled. Steps only count
   * within a stage ({detail}): a fact for the call's writer when it asks, not a reason to speak.
   */
  async function run({task}, {invoke, signal, onStage = () => {}} = {}) {
    const trace = {started: now(), seen: {checks: 0, checkErrors: 0, steps: 0, firstStepMs: null, approvals: 0, approvalWaitMs: 0}};
    const seen = trace.seen;
    let stageNow = '已交给手机上的 Poki', approvalId = null, approvalSince = null;
    const stage = (text, options = {}) => { try { onStage(`手机：${text}`, options); } catch {} };
    const steps = () => seen.steps ? {detail: `已做 ${seen.steps} 步`} : {};
    const follow = answer => {
      const count = Number.isInteger(answer.steps) ? answer.steps : 0;
      const stepped = count > seen.steps;
      if (stepped) { seen.steps = count; seen.firstStepMs ??= Math.round(now() - trace.started); }
      if (answer.approvalWaiting && answer.approvalId !== approvalId) {
        approvalId = answer.approvalId; approvalSince = now(); seen.approvals++;
        stage(stageNow = '有一步在等你在手机上确认，确认前 Poki 不会继续', steps());
      } else if (!answer.approvalWaiting && approvalSince != null) {
        seen.approvalWaitMs += Math.round(now() - approvalSince); approvalSince = null; approvalId = null;
        stage(stageNow = '那一步的确认已经处理了', steps());
      } else if (stepped) stage(stageNow, steps());
    };
    const settle = () => { if (approvalSince != null) { seen.approvalWaitMs += Math.round(now() - approvalSince); approvalSince = null; } };

    let first;
    try { first = await invoke({task}); }
    catch (error) {
      if (signal?.aborted) return finish(trace, {status: 'cancelled', message: MESSAGES.cancelled});
      if (error?.code === 'refused') return finish(trace, {status: 'failed', message: '这通电话没有开放手机工具，这件事没有开始。'});
      // Gateway did not answer (it has stalled for 50–90 s before): the task may have started on V.
      return finish(trace, {status: 'unknown', message: MESSAGES.unknown, reason: error?.code ?? 'gateway'});
    }
    trace.handOffMs = Math.round(now() - trace.started);
    if (first.status === 'busy' || first.status === 'offline' || !first.taskId) return finish(trace, outcome({...first, state: first.status === 'working' ? 'failed' : first.status}));
    stage(stageNow);
    const taskId = first.taskId;
    let answer = first;
    while ((answer.state ?? 'working') === 'working') {
      follow(answer);
      if (now() - trace.started > maxMs) { settle(); return finish(trace, {status: 'still_working', message: MESSAGES.still_working}); }
      const aborted = await new Promise(resolve => {
        if (signal?.aborted) return resolve(true);
        const timer = setTimeout(() => resolve(false), checkEveryMs);
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(true); }, {once: true});
      });
      if (aborted) {
        // Given up (the call ended or the task was cancelled): the phone is freed for the text V; Poki's work stays.
        settle();
        try { await invoke({cancel: true, taskId}); } catch {}
        return finish(trace, {status: 'cancelled', message: MESSAGES.cancelled});
      }
      // A check that fails (Gateway stalled) is "not known yet", not a failure: the task goes on in the service.
      try { answer = await invoke({check: true, taskId}); seen.checks++; }
      catch { seen.checkErrors++; }
    }
    settle();
    // The last steps are counted for the record; the result itself is the next thing said, not a stage.
    if (Number.isInteger(answer.steps) && answer.steps > seen.steps) { seen.firstStepMs ??= Math.round(now() - trace.started); seen.steps = answer.steps; }
    return finish(trace, outcome(answer));
  }

  return {run};
}

/** The call's own tools.invoke of iphone_ask_poki: its agentId and sessionKey, holder voice, the structured answer. */
export function gatewayInvoke({gateway, agentId, sessionKey, timeoutMs = 20_000}) {
  return async args => iphoneAnswer(await gateway.request('tools.invoke',
    {agentId, sessionKey, name: 'iphone_ask_poki', args: {...args, holder: 'voice', details: true}}, {timeoutMs}));
}
