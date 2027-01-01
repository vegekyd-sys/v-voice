import {createAudioDeliveryMetrics} from './audio-delivery-metrics.mjs';
import {createResponsePlayout} from './paced-downlink.mjs';
import {splitSpoken} from './playback-position.mjs';

export const DEFAULT_SPEECH_YIELD = Object.freeze({decisionMs:3000,addressedMs:10000,minRemainingMs:2000,judgeMs:3000});

// A changed ASR partial buys quiet time, never an unlimited extension.
// Share the limit between a new answer and one over a playing line.
export function correctionDelay(elapsedMs, judgeMs = 0) {
  const quiet = Math.max(judgeMs, 4000);
  return Math.max(0, Math.min(quiet, 3 * quiet - elapsedMs));
}

// A short "go on" lets the playing line finish. Anything else (including a
// correction, or "let ME continue") must get a real decision. ASR sometimes
// prefixes this request with a fragment of the very line on the speaker.
const continueOnly = /^(?:好[的了]?|嗯+|行)?(?:那)?(?:你|您|请你?)?(?:继续|接着|往下)(?:说|讲|读)?(?:下去)?[呀啊吧哈啦哦]*$/u;
const plain = text => String(text ?? '').replace(/[\s\p{P}\p{S}]/gu, '');
function asksOnlyToGoOn(heard, playback) {
  if (/[?？]/u.test(heard)) return false;
  if (continueOnly.test(plain(heard))) return true;
  const phrases = heard.split(/[，。！、,!.]/u).map(plain).filter(Boolean);
  if (phrases.length < 2 || !continueOnly.test(phrases.pop())) return false;
  const line = plain(playback);
  return phrases.every(part => /^(?:好[的了]?|嗯+|行)$/u.test(part) || part.length >= 3 && line.includes(part));
}

const IGNORED_TURN = Object.freeze({
  ignored: true,
  instruction: '刚才那句话不是对你说的，这次没有执行。保持安静，不要回应，你正在讲的内容会继续播完。',
});

/**
 * The phone may still be speaking for many seconds after synthesis ended.
 * One decision for sound, captions, tools and clears. While the caller speaks,
 * only the original audio may pass. The reply either replaces it or disappears.
 * Each session owns its own decision and timers, including during handover.
 */
export function createConversationFloor({floorJudge, now = Date.now, speechYield, nativePlaybackPolicy, traitsOf, current, audit, emit, clearReply}) {
  const ownsDecision=s=>traitsOf(s).floorOverSpeech===true && s.bridge?.answersFloor===true;
  const canDecide=s=>Boolean(floorJudge || s.agentFloor && ownsDecision(s));
  function stillPlaying(s) {
    if (!s.playing) return s.playback.intermission?.(s.bridge?.continuingLine?.()) ?? null;
    const position = s.playback.snapshot({chars: Array.from(s.playbackText.text).length});
    // A paused tail cannot drain itself. It needs a disposition too.
    const minimum = s.bridge?.agentFloor ? 0 : speechYield?.minRemainingMs ?? 2000;
    return position?.scripted && position.remainingMs >= minimum ? position : null;
  }

  // The device may duck or hold even if no judge is configured. Always bound
  // this wait independently of the judge and provider.
  function endYield(s, retiredId) {
    const wait = s.yieldWait;
    if (!wait || retiredId && retiredId !== wait.responseId) return;
    clearTimeout(wait.timer);
    s.yieldWait = null;
  }

  function newerPreview(s, id = s.yieldWait?.responseId) {
    return Boolean(s.agentYield && id && s.playing && s.bridge?.pendingAcoustic?.(id) &&
      s.playback.snapshot()?.responseId===id);
  }

  function armYield(s, ms) {
    const wait = s.yieldWait;
    if (!wait) return;
    clearTimeout(wait.timer);
    if (ms) wait.ms = ms;
    wait.timer = setTimeout(() => {
      if (s.yieldWait !== wait || !current(s)) return;
      if (newerPreview(s)) {
        // The device has its own 2.5 s watchdog. Retire the old wait
        // without changing the new cursor or assigning it to a turn.
        s.yieldWait = null;
        return;
      }
      // Ultra's final can still be in flight at the generic 3 s release.
      // On a confirmed pause the bounded floor judge owns that same
      // cursor. Releasing here would play up to another second of the
      // retired line before the judge's 4 s fallback. Keep its existing
      // deadline, including the hard limit on speech corrections.
      const floor=s.floor;
      if (s.agentYield && s.playing && floor?.state==='judging' && floor.answer && !floor.resolved &&
          floor.responseId===wait.responseId && traitsOf(s).providerTurnEvents===true &&
          s.playback.pausedOnDevice?.() && s.playback.snapshot()?.responseId===wait.responseId) return;
      s.yieldWait = null;
      s.playback.paused(false);
      const position = s.playback.snapshot();
      if (position?.responseId !== wait.responseId) return;
      emit(s, {type: 'input.speech.ignored', preservedResponseId: wait.responseId});
      audit({type: 'input.speech.release', voiceSessionId: s.id, responseId: wait.responseId, remainingMs: position.remainingMs});
    }, wait.ms ?? speechYield.decisionMs ?? 3000);
    wait.timer.unref?.();
  }

  function begin(s) {
    endYield(s);
    const position = stillPlaying(s);
    if (position && speechYield) {
      s.yieldWait = {responseId: position.responseId, timer: null};
      if (nativePlaybackPolicy === 'assisted' && !s.agentYield) s.playback.paused(true);
    }
    if (!canDecide(s) || s.speakerRouting || s.floor && s.floor.state !== 'dropped') return;
    s.floor = position ? {state: 'heard', responseId: position.responseId, position, held: []} : null;
  }

  function end(s, recognized, echoTail) {
    // A verdict on the preceding "mm" can arrive in the middle of the next
    // utterance. Its suppression must end before this final is judged.
    if (recognized && s.floor?.state === 'dropped' && s.bridge?.answersFloor === true) begin(s);
    const floor = s.floor;
    if (floor?.state === 'heard') {
      if (recognized) {
        // Some providers announce the end before they send the words.
        clearTimeout(floor.timer);
        floor.timer = setTimeout(() => {
          if (current(s) && s.floor === floor && floor.state === 'heard') open(s);
        }, 2500);
        floor.timer.unref?.();
      } else {
        open(s);
        s.bridge?.floorVerdict?.('none');
      }
    }
    if (!recognized && echoTail?.id && s.agentYield && !s.nativeRuntime && s.playing &&
        !s.floor && (!s.yieldWait || s.yieldWait.responseId===echoTail.id) &&
        s.playback.pausedOnDevice?.() && s.playback.snapshot()?.responseId===echoTail.id &&
        Number.isSafeInteger(echoTail.ms) && echoTail.ms>0 && echoTail.ms<=800) {
      endYield(s);
      s.yieldWait={responseId:echoTail.id,echoTail:true};
      armYield(s,echoTail.ms);
      return true;
    }
    if (!s.yieldWait) return;
    if (recognized) armYield(s);
    else if (!newerPreview(s)) { endYield(s); s.playback.paused(false); }
  }

  function reset(s) {
    clearTimeout(s.floor?.timer);
    s.floor = null;
  }

  function releaseDropped(s) {
    if (s.floor?.state === 'dropped') reset(s);
  }

  function open(s) {
    const floor = s.floor;
    if (!floor) return;
    reset(s);
    for (const item of floor.held) item.deliver();
  }

  function retire(s, id) {
    if (id == null) return;
    const retired = s.droppedReplies ??= new Set();
    retired.add(id);
    if (retired.size > 8) retired.delete(retired.values().next().value);
  }

  // Keep the unread part from the beginning of the interrupted sentence.
  function keepCutRest(s, position, measured) {
    const chars = Array.from(s.playbackText?.text ?? '');
    if (!chars.length || !(position?.totalMs > 0)) { s.cutRest = null; return; }
    let at = measured ?? Math.min(chars.length, Math.round(chars.length * position.playedMs / position.totalMs));
    while (at > 0 && !/[。！？!?；;\n]/u.test(chars[at - 1])) at--;
    const text = chars.slice(Math.max(0, at)).join('').trim();
    s.cutRest = text ? {text, at: Date.now()} : null;
  }

  function cut(s, floor) {
    const id = floor.responseId;
    if (s.bridge?.agentFloor) {
      // Refresh against any newer queue report, never clear a successor.
      const live = s.playback.snapshot({chars:Array.from(s.playbackText.text).length});
      if (live?.responseId === id) floor.position = live;
      else {
        endYield(s,id);
        open(s);
        s.bridge.floorVerdict('cut', {clearedResponseId:id});
        return;
      }
    }
    // What of the line had been heard when it was cut (a lesson goes on from there, not from where its text had got).
    const position = floor.position, chars = Array.from(s.playbackText?.text ?? '');
    const measured=s.bridge?.playedCharacters?.(position,s.playbackText?.text);
    keepCutRest(s, position, measured);
    const playedText = chars.length && position?.totalMs > 0
      ? chars.slice(0, measured ?? Math.round(chars.length * Math.min(1, position.playedMs / position.totalMs))).join('') : undefined;
    if (playedText !== undefined) emit(s, {type: 'speech.cut', responseId: id, said: playedText});
    retire(s, id);
    clearReply(s, 'addressed', {retiredResponseId: id});
    open(s);
    s.bridge?.floorVerdict?.('cut', {clearedResponseId: id, ...(s.goal?.preparedSlides || s.bridge?.agentFloor ? {playedText} : {})});
  }

  function ignore(s, call) {
    if (!call) return;
    try { s.bridge.submitToolResult(call.callId, IGNORED_TURN); } catch {}
  }

  function drop(s) {
    const floor = s.floor;
    if (!floor || floor.state === 'dropped') return;
    floor.state = 'dropped';
    clearTimeout(floor.timer);
    for (const item of floor.held) {
      retire(s, item.responseId);
      ignore(s, item.call);
    }
    floor.held = [];
    const prior = newerPreview(s,floor.responseId);
    if (!prior) { endYield(s); s.playback.paused(false); }
    s.bridge?.floorVerdict?.('dropped');
    const event = {type: 'input.speech.ignored', preservedResponseId: floor.responseId, ...(prior && {prior:true})};
    if (floor.heard) Object.assign(event, {reason: 'not-addressed', text: floor.heard, turnId: floor.turnId});
    emit(s, event);
  }

  function judge(s, heard, turnId) {
    const floor = s.floor;
    if (floor?.state !== 'heard') return;
    clearTimeout(floor.timer);
    Object.assign(floor, {state: 'judging', heard, turnId});
    if (floor.followed && s.playing) {
      floor.position = s.playback.snapshot({chars: Array.from(s.playbackText.text).length}) ?? floor.position;
    }
    const {responseId, position} = floor;
    if (s.floorAsked?.responseId !== responseId) {
      s.floorAsked = {responseId, request: s.latestUserTurn?.text ?? '', passed: []};
    }
    const asked = s.floorAsked;
    function rule(verdict) {
      if (floor.resolved) return;
      floor.resolved = true;
      clearTimeout(floor.timer);
      const stale = !current(s) || s.floor !== floor || floor.state !== 'judging';
      const outcome = stale ? 'stale' : verdict?.toV === true ? 'cut' : verdict?.toV === false ? 'dropped' : 'fallback';
      audit({type: 'floor.judged', voiceSessionId: s.id, responseId, turnId, heard,
        toV: verdict?.toV ?? null, probability: verdict?.probability ?? null, ms: verdict?.ms ?? null,
        outcome, held: floor.held.length, ...(verdict?.reason ? {reason: verdict.reason} : {})});
      if (stale) return;
      if (outcome === 'cut' || outcome === 'fallback' && traitsOf(s).providerTurnEvents === true) {
        cut(s, floor);
      } else if (outcome === 'fallback') {
        open(s);
        armYield(s, speechYield?.addressedMs);
      } else {
        asked.passed = [...asked.passed, heard].slice(-3);
        drop(s);
      }
    }

    if (!traitsOf(s).ownsToolTurns && asksOnlyToGoOn(heard, s.playbackText.text)) {
      rule({toV: false, ms: 0, reason: 'go-on'});
      return;
    }
    // Ultra can answer this from its own conversation. All other providers
    // use the independent judge. Either route has one cancellable deadline.
    const own = ownsDecision(s);
    const timeout = speechYield?.judgeMs ?? 3000;
    if (own) {
      const started = Date.now();
      // A model deadline is not the caller's deadline. Each changed partial of
      // a correction gets the same quiet window. Bound even a broken stream
      // that keeps rewriting the partial, and never change the other judges.
      floor.extend = () => {
        clearTimeout(floor.timer);
        floor.timer = setTimeout(() => rule(null), correctionDelay(Date.now() - started, timeout));
        floor.timer.unref?.();
      };
      floor.extend();
      floor.answer = toV => rule({toV, ms: Date.now() - started});
      return;
    }
    floor.timer = setTimeout(() => rule(null), timeout);
    floor.timer.unref?.();
    const {said, ahead} = splitSpoken(s.playbackText.text, position.playedMs, position.totalMs);
    const recent = [asked.request, ...asked.passed].filter(Boolean).slice(-4).map(text => ({role: 'user', text}));
    void Promise.resolve().then(() => floorJudge({said, ahead, heard, recent})).then(rule, () => rule(null));
  }

  function holds(s, responseId) {
    if (responseId != null && s.droppedReplies?.has(responseId)) return true;
    return Boolean(s.floor && (responseId == null || responseId !== s.floor.responseId));
  }

  function gate(s, kind, responseId, deliver, call) {
    if (!holds(s, responseId)) return deliver();
    if (s.floor?.state === 'dropped' || s.droppedReplies?.has(responseId)) {
      ignore(s, call);
      retire(s, responseId);
      audit({type: 'floor.dropped', voiceSessionId: s.id, kind, responseId: responseId ?? null});
      return;
    }
    s.floor.held.push({deliver, responseId, call});
  }

  // An interrupted line may be resumed with a new ID while the caller speaks.
  function follow(s, metadata) {
    const floor = s.floor;
    if (!floor?.follows || metadata?.source !== 'injected-speech' || metadata.responseId == null ||
        metadata.responseId === floor.responseId) return;
    Object.assign(floor, {responseId: metadata.responseId, follows: false, followed: true});
  }

  function callbacks(s) {
    let interruptedId;
    const awaitingFloorAnswer = () => current(s) && s.floor?.state === 'judging' && Boolean(s.floor.answer) && !s.floor.resolved;
    return {
      awaitingFloorAnswer,
      ...(s.agentYield && {agentYield:true, previewYield(id, acoustic) {
        if (!id || !current(s) || !s.bridge?.agentFloor || !s.playing ||
            s.playback.snapshot()?.responseId!==id ||
            (s.floor?.state==='heard' || s.floor?.state==='judging') && s.floor.responseId!==id) return false;
        const earlier = s.floor?.state==='judging';
        if (earlier && !(acoustic===true && newerPreview(s,id))) return false;
        // Only undo an advisory pause before the primary recognizer opens
        // its own turn. Its decision and timers remain authoritative.
        if (acoustic===false) {
          if (s.yieldWait || s.floor?.state==='heard') return false;
          emit(s,{type:'input.speech.ignored',preservedResponseId:id});
          return true;
        }
        // One advisory hold, never a new user turn or an irreversible clear.
        emit(s,{type:'input.speech.yield',responseId:id,...(acoustic===true && {acoustic:true}),...((earlier || !s.yieldWait) && {awaitingOnset:true})});
        return true;
      }, previewHeld(id) {
        // The cursor can arrive before the first ASR word (and yieldWait).
        // Scope this observation to its response. No floor state change.
        return Boolean(id && current(s) && s.playing && s.playback.pausedOnDevice?.() &&
          s.playback.snapshot()?.responseId===id);
      }, synthesisWait(id) {
        if (id && current(s) && s.playing && !s.nativeRuntime && s.bridge?.agentFloor)
          return s.downlink?.synthesisWait?.(id);
      }, finalYield(id,turnId) {
        if (!id || !turnId || !awaitingFloorAnswer() || !s.bridge?.agentFloor ||
            s.floor.turnId!==turnId || s.floor.responseId!==id || s.yieldWait?.responseId!==id ||
            !s.playing || s.playback.snapshot()?.responseId!==id || s.playback.pausedOnDevice?.()) return false;
        emit(s,{type:'input.speech.yield',responseId:id});
        return true;
      }}),
      pausedOnDevice:()=>current(s) && Boolean(s.yieldWait && s.playback.pausedOnDevice?.()),
      onFloorInputProgress() { if (awaitingFloorAnswer()) s.floor.extend(); },
      // Releasing a reversible pause never settles the floor. The caller
      // can still change direction and only a final can retire the audio.
      resumePlaying(id) {
        if (!current(s) || !s.bridge?.agentFloor || !id || s.floor?.responseId !== id ||
            s.yieldWait?.responseId !== id || !s.playing || s.playback.snapshot()?.responseId !== id ||
            newerPreview(s,id)) return false;
        endYield(s,id);
        s.playback.paused(false);
        emit(s,{type:'input.speech.ignored',preservedResponseId:id});
        return true;
      },
      // A browser-only pause may follow an earlier keep on the same line.
      // Never change the judge, a pending ASR hold or the playback clock.
      playbackProbe(responseId,playedMs,foreground,sustained) {
        if (!current(s) || !s.bridge?.agentFloor || !responseId || !s.playing ||
            s.playback.snapshot()?.responseId!==responseId || s.yieldWait ||
            s.floor && (s.floor.state!=='dropped' || s.floor.responseId!==responseId)) return false;
        emit(s,{type:'input.playback-probe',responseId,playedMs,foreground,
          ...(foreground===true && sustained===true && {sustained:true})});
        return true;
      },
      scriptedPlaying: () => Boolean(canDecide(s) && current(s) && !s.speakerRouting && stillPlaying(s)),
      // The bridge receives the client's quiet transition immediately
      // before drained() resets this clock. A cut invalidates its id.
      completedPlayout() {
        if (!current(s) || s.playing) return;
        const pos=s.playback.snapshot();
        if (pos?.generated && pos.totalMs>0 && pos.remainingMs<=120) return pos.responseId;
      },
      spokenSoFar() {
        const position = current(s) && stillPlaying(s);
        if (!position) return null;
        const measured=s.bridge?.playedCharacters?.(position,s.playbackText.text);
        const excerpt = splitSpoken(s.playbackText.text, position.playedMs, position.totalMs, measured);
        if ((!s.goal?.preparedSlides && !s.bridge?.agentFloor) || !s.playbackText.text || !(position.totalMs > 0)) return excerpt;
        const chars = Array.from(s.playbackText.text);
        return {...excerpt, responseId: position.responseId,
          playedText: chars.slice(0, measured ?? Math.round(chars.length * Math.min(1, position.playedMs / position.totalMs))).join('')};
      },
      // Ultra heard a correction before it had decided whether to speak.
      // Keep the original line and playback position, forget only the
      // uncommitted reply and give the joined utterance a fresh decision.
      onFloorRevision(id) {
        const old = s.floor;
        if (!awaitingFloorAnswer() || !id || id === old.responseId) return false;
        clearTimeout(old.timer);
        old.resolved = true;
        retire(s, id);
        s.floor = {state: 'heard', responseId: old.responseId, position: old.position,
          held: old.held.filter(item => item.responseId !== id)};
        return true;
      },
      onFloorAnswer(toV) {
        // Without a pending decision the bridge must cut its own old line.
        if (!awaitingFloorAnswer()) return false;
        s.floor.answer(typeof toV === 'boolean' ? toV : null);
        return true;
      },
      onInputSpeech(active, detail) {
        if (!current(s)) return;
        let retained=false;
        const recognized = detail?.recognized === true;
        if (active && detail?.typed) releaseDropped(s);
        if (!detail?.typed && (s.nativeDuplex || (s.seeing && traitsOf(s).nativeDuplex) || traitsOf(s).providerTurnEvents === true)) {
          if (active) {
            begin(s);
            interruptedId = s.floor?.state === 'heard' ? s.floor.responseId : undefined;
          } else {
            // The wordless timeout may already have released a long room
            // partial. Its final can still interrupt the same playing line.
            if (recognized && detail?.roomOverlap && !s.floor && interruptedId != null &&
                stillPlaying(s)?.responseId === interruptedId) begin(s);
            interruptedId = undefined;
            retained=end(s, recognized, detail?.echoTail);
          }
        }
        // GPT reports speech boundaries here before sending a final transcript.
        // Don't let background speech start while the caller is still talking.
        if (!detail?.typed && !s.speakerRouting && s.userSpeaking !== active) {
          if (active) s.replyDelivery?.inputStarted();
          s.userSpeaking = active;
          s.lastUserAt = now();
        }
        const prior = s.agentYield && (active ? detail?.prior===true :
          !recognized && (retained || newerPreview(s,s.playback.snapshot()?.responseId)));
        emit(s, {type: active ? 'input.speech.started' : 'input.speech.stopped',
          ...(!active && {recognized}), ...(prior && {prior:true})});
      },
    };
  }

  // Both the time left to speak and the cut point use this same queue.
  function playout(s, {traits = traitsOf(s), send, complete}) {
    return createResponsePlayout({
      now, live:()=>current(s), playback:s.playback,
      paced:traits.paceOutput ?? (traits.providerTurnEvents === true),
      floorOverSpeech:()=>traitsOf(s).floorOverSpeech === true,
      delivery:createAudioDeliveryMetrics({report:event=>audit({...event,voiceSessionId:s.id})}),
      send, complete,
    });
  }

  // One turn policy across surfaces. Only delivery, authorization and context
  // belong to the host. A held turn must not leak audio, captions or tool calls.
  const goalOwnsTurn=s=>{try{return s?.goal?.ownsTurn?.()===true;}catch{return false;}};
  function bind(s, request, {traits = traitsOf(s), routeOutput = (_kind, _value, send) => send(), playbackEchoGuard = true, guardReply, logIgnored = true} = {}) {
    const {wordless} = traits;
    return {...request, ...callbacks(s), ...(wordless ? {wordless} : {}),
      isPlaybackEcho: (text, {after = false} = {}) => playbackEchoGuard && s.surface === 'phone' &&
        (after || s.playing === true) && s.playbackText.echo(text, {after}),
      onToolCall: call => gate(s, 'tool', null, () => {
        if (s.yieldWait?.timer && !s.yieldWait.echoTail) armYield(s);
        routeOutput('tool', call, () => request.onToolCall(call));
      }, call),
      onAudio(audio, metadata) {
        follow(s, metadata);
        gate(s, 'audio', metadata?.responseId, () => routeOutput('audio', audio, () => request.onAudio(audio, metadata)));
      },
      onClearAudio: (reason, metadata) => gate(s, 'clear', null, () => routeOutput('clear', null, () => request.onClearAudio(reason, metadata))),
      onResponseDone: e => gate(s, 'done', e?.responseId, () => routeOutput('done', e, () => request.onResponseDone(e))),
      onTranscript(role, text, final, source, metadata = {}) {
        if (!current(s)) return;
        if (role === 'user') {
          const ignored = ['playbackEcho', 'own', 'backchannel', 'wordless'].find(key => metadata[key]);
          if (ignored) {
            s.userSpeaking = false;
            if (ignored === 'playbackEcho') dropEcho(s);
            if (logIgnored) audit({type:'transcript',voiceSessionId:s.id,role,text,final,[ignored]:true,turnId:metadata.turnId,
              ...(ignored === 'wordless' && metadata.voice ? {voice:metadata.voice} : {})});
            return;
          }
          if (final && text.trim()) s.callerTurns = (s.callerTurns ?? 0) + 1;
        }
        s.activityAt = now();
        let observed = false;
        const observe = () => {
          if (role !== 'assistant' || observed) return;
          observed = true;
          s.playbackText.observe(text, {final,source,responseId:metadata.responseId});
        };
        if (source || !holds(s,metadata.responseId)) observe();
        if (role === 'assistant' && !source && !traitsOf(s).ownsToolTurns && guardReply?.(s,text,final,metadata.responseId)) return;
        if (role === 'user' && s.speakerRouting) { s.lastUserAt = now(); s.userSpeaking = !final; return; }
        if (role === 'user' && final && text.trim() && !metadata.typed && !goalOwnsTurn(s)) judge(s,text,metadata.turnId);
        const deliver = () => { observe(); request.onTranscript(role,text,final,source,metadata); };
        if (role !== 'assistant') return deliver();
        const send = () => routeOutput('transcript',{role,text,final,source},deliver);
        if (source) send(); else gate(s,'transcript',metadata.responseId,send);
      },
    };
  }

  function bargeIn(s, event, traits = traitsOf(s)) {
    // A device loudness event cannot override provider-owned turn detection.
    if (traits.providerTurnEvents) return;
    const device = s.surface === 'speaker' && typeof event.deviceId === 'string' ? event.deviceId : null;
    const confirmed = Boolean(device && event.confirmed === true);
    s.bridge.handleBargeIn({confirmed});
    audit({type:'client.barge-in',voiceSessionId:s.id,...(device ? {deviceId:device,confirmed} : {})});
  }

  function playbackState(s, speaking) {
    if (s.playing !== speaking) s.playbackStateAt = now();
    s.playing = speaking;
    s.bridge?.playbackState?.(speaking);
    if (s.greetingQuiet) {
      if (speaking) s.greetingQuiet.heard = true;
      else if (s.greetingQuiet.heard) s.greetingQuiet = null;
    }
    if (!speaking) { s.playback.drained(s.bridge?.continuingLine?.()); releaseDropped(s); }
  }

  // A later echo cannot veto an interruption already awaiting a verdict.
  function dropEcho(s) {
    if (s.floor?.state === 'judging' && s.floor.answer) return;
    drop(s);
  }

  return {
    callbacks, open, releaseDropped, judge, holds, gate, follow, endYield,
    // A camera handover invalidates the entire outgoing playout, including
    // a queued successor whose first packet has not reached the phone yet.
    switched(s) {
      const previous = s.floor;
      reset(s);
      endYield(s);
      s.playback.paused(false);
      s.floorAsked = s.cutRest = null;
      for (const item of previous?.held ?? []) {
        retire(s, item.responseId);
        ignore(s, item.call);
      }
      const position = s.playback.snapshot();
      for (const id of [previous?.responseId, position?.responseId, s.activeResponseId]) retire(s, id);
      if (s.responseActive || s.playing || position || previous) clearReply(s, 'handover');
      // The outgoing recognizer may never report a stop after being held.
      // The incoming voice starts with its own speech and playback events.
      s.userSpeaking = false;
      if (s.playing) {
        s.playing = false;
        s.playbackStateAt = now();
        s.bridge?.playbackState?.(false);
      }
    },
    bind, playout, playbackState, bargeIn, dropEcho,
    close(s) { reset(s); endYield(s); },
  };
}
