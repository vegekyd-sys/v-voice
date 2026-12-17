import {EventEmitter} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {isDialTarget} from './call-policy.mjs';

// Media leg "mac-continuity": a Mac places the call through a nearby iPhone
// (Continuity "Calls from iPhone") instead of Asterisk + a SIP trunk. It plugs
// into createPstnBridge as both `dialer` and `media`, so admission, Voice,
// barge-in, endings and fallback stay exactly as in bridge.mjs.
//
//   originate: readiness -> open tel: -> confirmation banner (number must match)
//              -> press 呼叫 -> watch the call UI -> connected -> emit 'leg'
//   leg:       8 kHz PCM16 both ways through the host's audio helper
//              (process tap up, BlackHole down); hangup = press 结束, verified,
//              falling back to quitting the Phone app.
//
// The host (mac-host.mjs, or a fake in tests) does the screen reading, pressing
// and audio. Everything here decides from what the screen shows; audio activity
// never counts as "answered" (mainland carriers play ringback and busy/空号
// announcements as early media). Anything uncertain ends the attempt as a
// failure; nothing redials.

const CALL = /^(呼叫|Call)$/u, CANCEL = /^(取消|Cancel)$/u;
// In-call surface as seen on macOS 26.1 (2026-12-16 real calls): a Notification
// Center banner, buttons 拨号键盘 / FaceTime视频 / 静音 / 更多 / 结束, and one
// line of text: "<number>、使用你的iPhone…" while ringing, then
// "<number>、使用你的iPhone - 、0:12" once answered. A bare mm:ss is still taken.
const END = /^(结束|结束通话|挂断|End|End Call|Hang Up)$/u;
const TIMER = /(?:^|、)\s*(\d{1,2}:\d{2}(?::\d{2})?)$/u;
const CALLING = /(正在呼叫|呼叫中|正在拨号|正在连接|Calling|Dialing|Connecting|iPhone…$)/u;
const FAILED = /(忙线|用户忙|通话失败|无法接通|已拒绝|拒接|Busy|Call Failed|Declined|Unavailable)/u;
const ENDED = /(通话结束|已结束|Call Ended)/u;
const NOISE = /(recent|widget|favorites)/iu;

const label = e => e.desc ?? e.title ?? '';
const texts = e => [e.desc, e.title, e.value].filter(v => typeof v === 'string' && v);
const isUnder = (e, root) => e.path.length > root.length && root.every((v, i) => e.path[i] === v);
const digits = s => String(s ?? '').replace(/\D/gu, '');
const seconds = t => t.split(':').map(Number).reduce((s, v) => s * 60 + v, 0);
// Compare the entire number, not a suffix: a foreign prefix or an extension
// must never turn a different banner into permission to press Call.
export function sameNumber(shown, to) {
  if (!isDialTarget(to)) return false;
  const compact = String(shown ?? '').replace(/[\s()\-\u202a-\u202e\u200e\u200f]/gu, '');
  const national = to.startsWith('+8621') ? '0' + to.slice(3) : to.slice(3);
  return compact === to || compact === to.slice(1) || compact === national;
}

/**
 * Reads one accessibility snapshot (see mac/pstn-mac-ui.swift `snapshot`).
 * prompt: the 「点按以呼叫」 banner, observed on macOS 26.1.
 * call:   an end-call button; timer/failed/ended texts from its nearest container.
 */
export function readCallSurfaces(snapshot) {
  let prompt = null, call = null;
  for (const surface of snapshot?.surfaces ?? []) {
    const els = surface.elements ?? [];
    if (surface.surface === 'NotificationCenter') {
      for (const group of els.filter(e => e.id === 'FACETIME_NOTIFICATION')) {
        const inside = els.filter(e => isUnder(e, group.path));
        const callButton = inside.find(e => e.role === 'AXButton' && CALL.test(label(e)));
        const cancelButton = inside.find(e => e.role === 'AXButton' && CANCEL.test(label(e)));
        if (!callButton || !cancelButton) continue;
        const number = inside.flatMap(texts).map(t => t.split('、')[0]).find(t => digits(t).length >= 5) ?? null;
        prompt = {number:digits(number), shown:number, call:target(surface, callButton), cancel:target(surface, cancelButton)};
      }
    }
    // Recents rows and widgets carry clock-like times; nothing under them counts.
    const noise = els.filter(e => NOISE.test(e.id ?? '')).map(e => e.path);
    const clean = els.filter(e => !noise.some(p => e.path.length >= p.length && p.every((v, i) => e.path[i] === v)));
    const end = clean.find(e => e.role === 'AXButton' && END.test(label(e)));
    if (end && !call) {
      // Read only the nearest container around 结束 that carries any text
      // besides button labels, never the rest of the window.
      let scope = [];
      for (let up = 1; up <= 3 && up < end.path.length; up++) {
        const root = end.path.slice(0, -up);
        scope = clean.filter(e => isUnder(e, root));
        if (scope.some(e => e.role !== 'AXButton' && texts(e).length)) break;
      }
      const all = scope.flatMap(texts).map(t => t.replace(/[\u200e\u200f\u202a-\u202e]/gu, '').trim());
      call = {end:target(surface, end), timer:all.map(t => TIMER.exec(t)?.[1]).find(Boolean) ?? null, failed:all.find(t => FAILED.test(t)) ?? null,
        ended:all.some(t => ENDED.test(t)), calling:all.some(t => CALLING.test(t))};
    }
  }
  return {prompt, call};
}
const target = (surface, e) => ({surface:surface.surface, path:e.path, label:label(e)});

export function createMacContinuityLine({host, audit = () => {}, now = Date.now, pollMs = 250, promptTimeoutMs = 8000,
  callUiTimeoutMs = 10000, noAnswerAfterMs = 40000, hangupVerifyMs = 3000, stateLossLimit = 3}) {
  const media = new EventEmitter(), attempts = new Map();

  async function look(a) {
    try {const s = readCallSurfaces(await host.snapshot());a.misses = 0;return s;}
    catch (error) {a.misses = (a.misses ?? 0) + 1;audit({type:'mac.snapshot-failed', attemptId:a.uuid, misses:a.misses, error:String(error?.message ?? error)});return null;}
  }

  /** Ends whatever is on screen for this attempt; reports how and whether it is gone. */
  async function hangUp(a, why) {
    if (a.hungUp) return a.hungUp;
    a.hungUp = (async () => {
      let method = null;
      for (const step of ['press', 'quit-phone']) {
        const s = await look(a);
        if (s && !s.call && !s.prompt) return {method:method ?? 'already-gone', verified:true};
        if (step === 'press') {
          const t = s?.call?.end ?? s?.prompt?.cancel;
          if (!t) continue;
          method = t === s?.prompt?.cancel ? 'press-cancel' : 'press-end';
          await host.press(t).catch(() => {});
        } else {method = 'quit-phone';await host.quitPhone().catch(() => {});}
        for (const until = now() + hangupVerifyMs; now() < until;) {
          await sleep(pollMs);
          const after = await look(a);
          if (after && !after.call && !after.prompt) {audit({type:'mac.hung-up', attemptId:a.uuid, why, method});return {method, verified:true};}
        }
      }
      audit({type:'mac.hangup-unverified', attemptId:a.uuid, why, method});
      return {method, verified:false};
    })();
    return a.hungUp;
  }

  async function cleanup(a) {
    if (a.cleaned) return;a.cleaned = true;
    try {a.audio?.close();} catch {}
    if (a.route !== undefined) await host.restoreRoute(a.route).catch(error => audit({type:'mac.route-restore-failed', attemptId:a.uuid, error:String(error?.message ?? error)}));
  }

  function originate({to, uuid}) {
    const a = {uuid, to, aborted:null, misses:0};
    attempts.set(uuid, a);
    a.done = dial(a).finally(() => attempts.delete(uuid));
    return a.done;
  }

  async function dial(a) {
    const {uuid, to} = a;
    // Not dialed: nothing has left the phone, so the bridge records dials:0.
    const notDialed = async reason => {audit({type:'mac.not-dialed', attemptId:uuid, reason});await cleanup(a);return {answered:false, reason, dialed:false};};
    const notAnswered = async (reason, extra = {}) => {
      const end = await hangUp(a, reason);
      audit({type:'mac.not-answered', attemptId:uuid, reason, hangup:end.method, verified:end.verified, ...extra});
      await cleanup(a);return {answered:false, reason, hangupVerified:end.verified};
    };
    if (!isDialTarget(to)) return {answered:false, reason:'number-format', dialed:false};
    const ready = await host.readiness().catch(error => ({ok:false, problems:[String(error?.message ?? error)]}));
    if (!ready.ok) {audit({type:'mac.not-ready', attemptId:uuid, problems:ready.problems});return {answered:false, reason:'line-not-ready', dialed:false};}
    try {
      // Route audio before the Phone app starts: it binds its devices at launch
      // (a stale Phone app kept the built-in microphone on 2026-12-16 calls).
      a.route = await host.prepareRoute();
      if (a.aborted) return notDialed(a.aborted);
      await host.openDial(to);
      let prompt = null;
      for (const until = now() + promptTimeoutMs; !prompt && now() < until && !a.aborted;) {prompt = (await look(a))?.prompt;if (!prompt) await sleep(pollMs);}
      if (!prompt) {if (a.aborted) await hangUp(a, a.aborted);return notDialed(a.aborted ?? 'prompt-missing');}
      // The banner must show the number we were admitted to call, or we walk away.
      if (!sameNumber(prompt.shown, to)) {await host.press(prompt.cancel).catch(() => {});return notDialed('prompt-mismatch');}
      if (a.aborted) {await host.press(prompt.cancel).catch(() => {});return notDialed(a.aborted);}
      const pressed = await host.press(prompt.call).catch(error => ({ok:false, reason:String(error?.message ?? error)}));
      a.dialedAt = now();
      audit({type:'mac.dial-pressed', attemptId:uuid, ok:pressed?.ok === true});
      // From here the phone may be ringing: every exit path hangs up.
      let seen = false, lastTimer = null, failedHint = null;
      for (;;) {
        if (a.aborted) return notAnswered(a.aborted);
        const s = await look(a);
        if (!s) {if (a.misses >= stateLossLimit) return notAnswered('state-unknown');await sleep(pollMs);continue;}
        const c = s.call;
        if (!c) {
          if (!seen && now() - a.dialedAt < callUiTimeoutMs) {await sleep(pollMs);continue;}
          if (!seen) return notAnswered(pressed?.ok ? 'dial-unconfirmed' : 'dial-press-failed');
          // The call UI went away before anyone answered.
          const reason = failedHint ? 'busy-or-rejected' : now() - a.dialedAt >= noAnswerAfterMs ? 'no-answer' : 'ended-before-answer';
          return notAnswered(reason, {hint:failedHint ? 'failure-text' : 'timing'});
        }
        if (!seen) {seen = true;audit({type:'mac.dialing', attemptId:uuid});a.audio = await host.openAudio({attemptId:uuid});a.audio.on?.('error', () => {});}
        if (c.failed) {failedHint = c.failed;return notAnswered('busy-or-rejected', {hint:'failure-text'});}
        if (c.ended) return notAnswered(failedHint ? 'busy-or-rejected' : 'ended-before-answer');
        // Immediately verify the first timer with a second fresh snapshot.
        if (c.timer) {
          if (lastTimer !== null && seconds(c.timer) >= lastTimer) return connected(a);
          lastTimer = seconds(c.timer);
          continue;
        } else lastTimer = null;
        await sleep(pollMs);
      }
    } catch (error) {
      audit({type:'mac.error', attemptId:uuid, error:String(error?.message ?? error)});
      return notAnswered('line-error');
    }
  }

  function connected(a) {
    const leg = new EventEmitter();leg.ended = false;
    audit({type:'mac.connected', attemptId:a.uuid, ringMs:now() - a.dialedAt});
    const end = (reason, local) => {
      if (leg.ended) return;leg.ended = true;
      leg.emit('hangup', reason);
      (local ? hangUp(a, reason) : Promise.resolve()).finally(() => cleanup(a));
    };
    a.audio.on('audio', pcm => {if (!leg.ended) leg.emit('audio', pcm);});
    // A wideband host (the duplex helper) states its rates and owns playout timing.
    if (a.audio.rates) leg.rates = a.audio.rates;
    a.audio.once('closed', info => {if (!leg.ended) {audit({type:'mac.audio-lost', attemptId:a.uuid, ...info});end('remote-error', true);}});
    Object.assign(leg, {
      sendAudio(pcm) {return !leg.ended && a.audio.write(pcm);},
      clearAudio() {a.audio.flush?.();},
      hangup(reason = 'local-hangup') {end(reason, true);},
    });
    // Watch for the far end going away (or the screen becoming unreadable).
    (async () => {
      while (!leg.ended) {
        await sleep(pollMs);
        if (leg.ended) break;
        const s = await look(a);
        if (!s) {if (a.misses >= stateLossLimit) {audit({type:'mac.state-lost', attemptId:a.uuid});end('remote-error', true);}continue;}
        if (!s.call || s.call.ended) {audit({type:'mac.remote-hangup', attemptId:a.uuid});end('remote-hangup', false);}
      }
    })();
    media.emit('leg', leg, a.uuid);
    return {answered:true};
  }

  return {
    // The bridge releases the line once cancel() returns, so wait for the hang-up.
    dialer:{originate, async cancel(uuid) {const a = attempts.get(uuid);if (!a) return;a.aborted ??= 'no-answer';await a.done;}},
    media,
    pending:() => attempts.size,
  };
}
