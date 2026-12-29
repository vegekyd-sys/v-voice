// The owner's iPhone is V's tool (platform apps/v-iphone, the node MCP server `iphone`): the v-iphone
// service on V holds the phone's relay, Poki's queue and the lock. Voice is a caller: a whole task goes to
// Poki's own agent on the phone through Gateway `tools.invoke` `iphone_control` with a verified
// owner binding (for group calls, only this tool uses the private device binding), and Voice follows it by asking for its state (see apps/v-iphone/README.md,
// "Voice 的接口"). No model of ours drives the phone's screens: no word lists, no coordinates.
//
//   {task}            → {status: working|busy|offline, taskId, state, approvalWaiting, approvalId, steps, ms, text}
//   {check, taskId, afterRevision?, waitMs?} → {status: ok, taskId, state, approvalWaiting, approvalId, steps, ms, text}
//   {cancel, taskId}  → the same; the task ends as cancelled and the phone is free (Poki's work is not undone)
//
// A check reads the service's own state (it does not call the phone and holds no lock). Progress carries
// only ids and counts; what a step does or an approval is for is never passed on (it can hold the text being
// typed). Content is only in `text`, once a result is in.
//
// Every task records its status, how long it took and how many calls it made, never what was asked or answered.

// The operator client reads only the registered descriptor before the first
// dispatch. A device identifier or tool name never comes from a caller. Keep
// the chosen spelling for the whole task, including status and cancellation.
// The per-conversation Gateway still authorizes every actual invocation.
const PHONE_TOOLS = new Set(['iphone_control', 'iphone_ask_poki']);
async function registeredTool(directory) {
  const {nodes} = await directory.request('node.list', {}, {timeoutMs: 4000});
  const entries = nodes.filter(n => n.connected === true).flatMap(node =>
    (node.nodePluginTools ?? []).filter(t => PHONE_TOOLS.has(t.name)).map(t => ({node, name:t.name})));
  if (entries.length !== 1 || entries[0].node.paired !== true || entries[0].node.pendingRequestId) return null;
  return entries[0].name;
}

const UNAVAILABLE = '手机操控暂不可用。请在 V Voice 的「设置 → 控制这台 iPhone」里检查登录和授权状态。';
const MESSAGES = {
  offline: '手机操控未连接。请打开 V Voice，在「设置 → 控制这台 iPhone」里查看连接状态。',
  busy: '手机正在做别的事（文字 V 在用，或上一件还没做完），这件没有开始。',
  not_done: '手机上没做完。',
  failed: '手机没有返回结果。',
  still_working: '还没收到手机的最终结果，先别重试。',
  unavailable: UNAVAILABLE,
  lost: '这件事的结果没拿到，手机上可能已经做了，先别重试。',
  cancelled: '这件事已经放弃，手机上做到哪儿不会撤销。',
  unknown: '交给手机时没有收到回答，手机上可能已经开始做了，先别重试。',
};

/** The tool's answer as the service gives it: output.details.structuredContent of the tools.invoke receipt. */
export function iphoneAnswer(receipt) {
  // Gateway refused the call (the node tool guard, or no such tool): nothing started.
  if (receipt?.ok === false) throw Object.assign(Error('手机操控未获授权'), {code: 'refused'});
  const answer = receipt?.output?.details?.structuredContent ?? receipt?.details?.structuredContent ?? null;
  if (!answer || typeof answer !== 'object') throw Object.assign(Error('手机操控没有返回有效回执'), {code: 'no_answer'});
  return answer;
}

/**
 * invoke(args) per task: the call's own tools.invoke of iphone_control (see `gatewayInvoke`).
 * record(event) gets timing events without content. maxMs bounds how long one task is followed; the service
 * itself ends a task at 5 minutes (still_working), so this waits a little longer for it to say so.
 */
export function createIphoneCaller({directory, record = () => {}, now = () => performance.now(), maxMs = 310_000, checkEveryMs = 2000} = {}) {
  function finish(trace, outcome) {
    const totalMs = Math.round(now() - trace.started), seen = trace.seen;
    record({type: 'iphone.task', status: outcome.status, timing: {totalMs, turnToInvokeMs: trace.turnToInvokeMs,
      serviceMs: trace.serviceMs ?? null, lastCheckMs: trace.lastCheckMs ?? null,
      lastPollGapMs: trace.lastPollGapMs ?? null, handOffMs: trace.handOffMs ?? null, checks: seen.checks, checkErrors: seen.checkErrors,
      steps: seen.steps, firstStepMs: seen.firstStepMs, approvals: seen.approvals, approvalWaitMs: seen.approvalWaitMs}});
    return {...outcome, ms: totalMs};
  }

  /** The end of a task, by its state. */
  function outcome(answer) {
    const state = answer.state ?? answer.status;
    const text = String(answer.text ?? '').trim();
    if (state === 'done') return {status: 'done', result: text || '手机上做完了。'};
    if (state === 'not_done' || state === 'failed') return {status: state, message: text || MESSAGES[state]};
    return {status: MESSAGES[state] ? state : 'failed', message: MESSAGES[state] ?? MESSAGES.failed};
  }

  /**
   * Follow an accepted task until a terminal snapshot. A user approval
   * changes the visible stage. Step counts alone make no claim of success.
   */
  async function run({task}, {invoke: dispatch, signal, turnToInvokeMs = null, callEnded = () => false, onStage = () => {}} = {}) {
    const trace = {started: now(), turnToInvokeMs, seen: {checks: 0, checkErrors: 0, steps: 0, firstStepMs: null, approvals: 0, approvalWaitMs: 0}};
    const seen = trace.seen;
    let stageNow = '手机操作', approvalId = null, approvalSince = null;
    // Report activity and observed changes separately. The count is not a percentage
    // or a guarantee that individual gestures have succeeded.
    const stage = label => { try { onStage(label, {step: seen.steps}); } catch {} };
    const follow = answer => {
      const count = Number.isInteger(answer.steps) ? answer.steps : 0;
      const stepped = count > seen.steps;
      if (stepped) { seen.steps = count; seen.firstStepMs ??= Math.round(now() - trace.started); }
      if (answer.approvalWaiting && (approvalSince == null || answer.approvalId !== approvalId)) {
        approvalId = answer.approvalId; approvalSince = now(); seen.approvals++;
        stage(stageNow = '等待本人确认');
      } else if (!answer.approvalWaiting && approvalSince != null) {
        seen.approvalWaitMs += Math.round(now() - approvalSince); approvalSince = null; approvalId = null;
        stage(stageNow = '手机操作');
      } else if (stepped) stage(stageNow);
    };
    const settle = () => { if (approvalSince != null) { seen.approvalWaitMs += Math.round(now() - approvalSince); approvalSince = null; } };

    if(signal?.aborted) return finish(trace, {status:'cancelled',message:MESSAGES.cancelled});
    const name = directory ? await registeredTool(directory).catch(() => null) : 'iphone_control';
    if (signal?.aborted) return finish(trace, {status:'cancelled', message:MESSAGES.cancelled});
    if (!name) return finish(trace, {status:'unavailable', message:'手机操控暂时不可用，任务没有开始。'});
    const invoke = args => dispatch(args, name);
    let first;
    try { first = await invoke({task}); }
    catch (error) {
      if (signal?.aborted) return finish(trace, {status: 'cancelled', message: MESSAGES.cancelled});
      if (error?.code === 'refused') return finish(trace, {status: 'failed', message: '这通电话没有开放手机工具，这件事没有开始。'});
      // A missing receipt does not exclude execution. Never resubmit.
      return finish(trace, {status: 'unknown', message: MESSAGES.unknown, reason: error?.code ?? 'gateway'});
    }
    trace.handOffMs = Math.round(now() - trace.started);
    if (['busy','offline','unavailable','failed'].includes(first?.status)) return finish(trace, outcome({state:first.status}));
    if (!['working','ok'].includes(first?.status) || typeof first.taskId !== 'string' || !first.taskId.trim() ||
        (first.state !== 'working' && first.state !== 'done' && !(first.status === 'working' && first.state == null))) {
      return finish(trace, {status:'unknown', message:MESSAGES.unknown});
    }
    if (first.state === 'done') {
      if (Number.isFinite(first.ms) && first.ms >= 0) trace.serviceMs = Math.round(first.ms);
      return finish(trace, outcome(first));
    }
    stage(stageNow);
    const taskId = first.taskId;
    let answer = first, fallback = false;
    while ((answer.state ?? 'working') === 'working') {
      follow(answer);
      if (now() - trace.started > maxMs) { settle(); return finish(trace, {status: 'still_working', message: MESSAGES.still_working}); }
      // Only a versioned snapshot advertises the wait protocol. A legacy,
      // failed or prematurely returned wait gets a paced plain check next.
      const revision = answer.revision;
      const wait = !fallback && answer.state === 'working' && Number.isSafeInteger(revision) && revision >= 0;
      const beforeWait = now();
      let timer, abort;
      const aborted = new Promise(resolve => { abort = () => resolve(null); });
      signal?.addEventListener('abort', abort, {once:true});
      try {
        if (!wait && !signal?.aborted)
          await Promise.race([new Promise(resolve => {timer = setTimeout(resolve, checkEveryMs);}), aborted]);
        if (!signal?.aborted) {
          const checking = now();
          trace.lastPollGapMs = Math.round(checking - beforeWait);
          const next = await Promise.race([
            invoke({check:true, taskId, ...(wait ? {afterRevision:revision, waitMs:2000} : {})}), aborted
          ]);
          trace.lastCheckMs = Math.round(now() - checking);
          if (!signal?.aborted) {
            if (next?.status !== 'ok' || !next.state ||
                (next.taskId !== taskId && !(next.state === 'lost' && next.taskId == null))) throw Error('invalid snapshot');
            fallback = wait && next.revision <= revision && trace.lastCheckMs < 1900;
            answer = next;
            seen.checks++;
          }
        }
      } catch { seen.checkErrors++; fallback = true; }
      finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
      if (signal?.aborted) {
        // Detach even during an outstanding wait. Only explicit cancellation
        // should release the platform lock or attempt to stop the phone.
        settle();
        if (callEnded()) return finish(trace, {status:'detached'});
        try { await invoke({cancel:true, taskId}); } catch {}
        return finish(trace, {status:'cancelled', message:MESSAGES.cancelled});
      }
    }
    settle();
    // The last steps are counted for the record; the result itself is the next thing said, not a stage.
    if (Number.isInteger(answer.steps) && answer.steps > seen.steps) { seen.firstStepMs ??= Math.round(now() - trace.started); seen.steps = answer.steps; }
    if (Number.isFinite(answer.ms) && answer.ms >= 0) trace.serviceMs = Math.round(answer.ms);
    return finish(trace, outcome(answer));
  }

  return {run};
}

/** The call's own tools.invoke of iphone_control: its verified device binding, holder voice, the structured answer. */
export function gatewayInvoke({gateway, agentId, sessionKey, timeoutMs = 20_000}) {
  return async (args, name = 'iphone_control') => {
    if (!PHONE_TOOLS.has(name)) throw Object.assign(Error('手机操控未获授权'), {code:'refused'});
    return iphoneAnswer(await gateway.request('tools.invoke',
      {agentId, sessionKey, name, args: {...args, holder: 'voice', details: true}}, {timeoutMs}));
  };
}
