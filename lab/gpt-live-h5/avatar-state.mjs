import { APPROVED_REACTION_ADDITIONS } from './avatar-approved-reactions.mjs';
// Only a coarse visual category crosses the wire; never arguments or results.
export const AVATAR_POSES = Object.freeze({
  idle: 'v-operator-idle-512.webp',
  listen: 'v-operator-square-listen-0-512.webp',
  memory: 'v-operator-square-memory-0-512.webp',
  web: 'v-operator-square-web-0-512.webp',
  calendar: 'v-operator-square-calendar-0-512.webp',
  background: 'v-operator-square-background-0-512.webp',
  complete: 'v-operator-square-complete-0-512.webp',
  reaction: 'v-operator-square-reaction-0-512.webp',
});
export const AVATAR_SEQUENCES = Object.freeze(Object.fromEntries(Object.keys(AVATAR_POSES).map(pose => [pose,
  Object.freeze(pose === 'idle' ? [AVATAR_POSES.idle] : Array.from({length:pose==='reaction'?APPROVED_REACTION_ADDITIONS.length:6}, (_,i)=>`v-operator-square-${pose}-${i}-512.webp`))])));
export const HOME_AVATAR_FILE = 'v-operator-home-1024.webp';
export const AVATAR_FILES = [HOME_AVATAR_FILE, ...Object.values(AVATAR_SEQUENCES).flatMap(files => files.flatMap(file => [file,file.replace('-512.webp','-256.webp')]))];
export const ACTIVITY_LABELS = Object.freeze({phone:'正在操作手机', memory:'正在查记忆', web:'正在查资料', calendar:'正在查日程', background:'后台处理中'});
export function taskActivity(name, args = {}) {
  if (name === 'iphone_task') return 'phone';
  if (['end_call','openclaw_end_call','openclaw_live_call_control','cancel_task','current_time','set_speaker_volume'].includes(name)) return 'control';
  if (['memory_search','memory_get'].includes(name)) return 'memory';
  if (['web_search','web_fetch'].includes(name)) return 'web';
  if (name === 'feishu_calendar') return 'calendar';
  // An actual read-only calendar CLI invocation, not a guess from the user prompt.
  if (name === 'exec' && typeof args?.command === 'string' && !/[;&|`\n$]/u.test(args.command) && /^\s*['"]?lark-cli['"]?\s+['"]?calendar['"]?\s+['"]?\+agenda(?:['"]?\s|['"]?$)/u.test(args.command)) return 'calendar';
  return 'background';
}
// A purely local identity, with no task ID, user data or payload. The same
// object survives replay of the presentation snapshot. A new root or an
// explicitly identified subquery gets a fresh one, even for the same activity.
const visualKey = () => Object.freeze({});
function lookupStep(detail, event) {
  if (!detail?.delegate || (event.name !== undefined && event.name !== 'delegate_to_v')) return;
  if (event.revision !== undefined) {
    if (!Number.isSafeInteger(event.revision) || event.revision < (detail.revision ?? 0)) return;
    detail.revision = event.revision;
  }
  if (!Object.hasOwn(event,'lookup')) return;
  const step = event.lookup;
  if (step === null) {
    // Keep the high-water mark so that a delayed progress packet cannot
    // reopen an already finished step, even on the same parent.
    detail.lookup = undefined;
    return;
  }
  if (!step || typeof step !== 'object' || Array.isArray(step) ||
      !['memory','web'].includes(step.activity) || !Number.isSafeInteger(step.sequence) ||
      step.sequence <= (detail.sequence ?? 0)) return;
  detail.sequence = step.sequence;
  detail.lookup = {activity:step.activity, key:visualKey()};
}
export function createAvatarTasks() {
  const pending = new Map();
  // Display-only runs. Never count them as another job, enable Cancel or
  // trigger the avatar's "success" reaction for a single internal step.
  const work = new Map();
  // Start time and backend stage outlive clear(): presentation recovery
  // replays the same pending calls, which must not restart their clocks.
  const details = new Map();
  let completion = null;
  return {
    consume(event, now = Date.now()) {
      if (typeof event?.callId !== 'string' || !event.callId) return;
      if (event.type === 'work.activity') {
        if (event.stage === 'end') work.delete(event.callId);
        else {
          const old = work.get(event.callId);
          work.set(event.callId, {callId:event.callId, stage:event.stage, startedAt:old?.startedAt ?? now});
        }
      } else if (event.type === 'tool.call') {
        const activity = Object.hasOwn(ACTIVITY_LABELS, event.activity) || event.activity === 'control'
          ? event.activity : taskActivity(event.name);
        if (activity !== 'control' && !pending.has(event.callId)) pending.set(event.callId, activity);
        if (activity !== 'control' && !details.has(event.callId)) details.set(event.callId, {
          key:visualKey(), delegate:event.name==='delegate_to_v'&&activity==='background',
          startedAt: now, stage: (activity==='phone'||event.execution==='foreground')&&typeof event.stage==='string'?event.stage.slice(0,80):null, step: 0,...(event.afterCall===true?{afterCall:true}:{}),...(['group','direct'].includes(event.resultsIn)?{resultsIn:event.resultsIn}:{}),...(event.execution==='foreground'?{execution:'foreground'}:{})});
        if (pending.has(event.callId)) lookupStep(details.get(event.callId),event);
      } else if (event.type === 'tool.progress' && pending.has(event.callId)) {
        const detail = details.get(event.callId);
        lookupStep(detail,event);
        if (typeof event.stage !== 'string' || !event.stage) return;
        if (detail && pending.get(event.callId) === 'phone') {
          detail.stage = event.stage.slice(0, 80);
          if (Number.isSafeInteger(event.step) && event.step <= 1_000_000) detail.step = Math.max(detail.step, event.step);
        } else if (detail && detail.stage !== event.stage) { detail.stage = event.stage; detail.step++; }
      } else if (['tool.result','tool.error'].includes(event.type) && pending.delete(event.callId)) {
        details.delete(event.callId);
        completion = {id:event.callId, ok:event.type === 'tool.result' && !event.failed && !event.cancelled};
      }
    },
    clear() { pending.clear(); work.clear(); completion = null; },
    reset() { pending.clear(); work.clear(); details.clear(); completion = null; },
    get work() { return [...work.values()]; },
    // This stays inside H5. The task UI and stickers keep the real parent
    // activity. Only attention sees a confirmed child in the parent's place.
    attention() {
      return [...pending].map(([id,activity]) => {
        const {key,lookup} = details.get(id);
        return lookup ? {activity:lookup.activity,key:lookup.key,parent:key} : {activity,key};
      });
    },
    list(now = Date.now()) {
      return [...pending].map(([callId, activity]) => ({callId, activity, startedAt: details.get(callId)?.startedAt ?? now,
        stage: details.get(callId)?.stage ?? null, step: details.get(callId)?.step ?? 0,...(details.get(callId)?.afterCall?{afterCall:true}:{}),...(details.get(callId)?.resultsIn?{resultsIn:details.get(callId).resultsIn}:{}),...(details.get(callId)?.execution?{execution:details.get(callId).execution}:{})}));
    },
    get completion() { return completion; },
    get size() { return pending.size; },
    get pose() { const activity = [...pending.values()].at(-1); return activity === 'phone' ? 'background' : activity ?? 'idle'; },
  };
}
