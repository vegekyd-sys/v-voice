// Ultra hears and speaks the call, but it cannot see. While the caller shares the camera, a voice model that takes
// the frames itself (SeedRealtime) has the call; once the camera is off, Ultra has it again (Tianyi, 12-12: "摄像头打开时
// 接入 SeedRealtime，并且做到无缝使用").
//
// To the session this is one bridge. What it is asked to do goes to the voice that has the call; a tool's result goes
// back to the voice that asked for it, and a long task's result is said by whichever voice has the call when it comes.
// The other voice is opened when the first frame arrives, with the conversation so far, and given the call at a quiet
// moment (no one speaking, nothing being said or waited on), or as soon as the caller speaks: with the camera on, what
// they say is about what it shows. Whatever Ultra was saying then stops (12-13: Ultra went on with a story for 33 s
// while the camera was on, and said twice that it could not see), and the seeing voice hears the caller's words from
// their start (the last moment of their audio is kept for it). What was said meanwhile is given back to Ultra with the
// call. Ultra goes on hearing the line while it is held: its recognizer stays open, and taking the call back costs nothing.

export const CAMERA_HANDOVER = Object.freeze({
  offMs: 12_000,   // no frame this long: the camera is off (a still picture still sends a thumbnail every 2 s)
  checkMs: 300,    // how often a pending hand-over looks for a quiet moment
  turns: 16,       // how much of the conversation the voice taking over is told
  prerollMs: 1500, // the caller's audio just before the hand-over, given to the voice taking the call
  lateMs: 2000,    // after the page says the camera is closed, a frame already on its way is not the camera on again
});

/**
 * `primary`: the voice that has the call (UltraVoiceBridge: idle, hold, recentTurns, recall). `openVision(turns)`: a new
 * bridge for the seeing voice, told the conversation's last `turns`; it must report its tool calls and final transcripts
 * through `owns` and `heard`, and its failure through `lost`. `quiet()`: whether the call is quiet enough to hand over
 * (the session's own view: no caller speech, nothing playing). `callerSpeaking()`: the caller is speaking now.
 * `switched(to, why)`: the call has just gone to 'vision' or 'primary' (the session drops what the other voice left
 * playing or waiting). `bytesPerMs`: of the caller's audio as sendAudio gets it. Returns {bridge, owns, heard, lost, active}.
 */
export function createCameraHandover({primary, openVision, quiet = () => true, callerSpeaking = () => false, switched = () => {}, bytesPerMs = 48,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {}, pace = CAMERA_HANDOVER} = {}) {
  let active = primary, vision = null, visionReady = false, lastFrameAt = -Infinity, timer = null, closed = false, said = [];
  let recent = [], recentBytes = 0, frame = null, proactive = false, offAt = -Infinity;
  const late = () => now() - offAt < (pace.lateMs ?? 2000);
  const owners = new Map();
  const cameraOn = () => now() - lastFrameAt < pace.offMs;
  const idle = bridge => quiet() && (typeof bridge.idle === 'function' ? bridge.idle() : !bridge.responseActive);
  const schedule = () => {
    if (closed || timer || !vision) return;
    timer = setTimer(() => { timer = null; check(); }, pace.checkMs);
    timer.unref?.();
  };
  function finishFrame(accepted) {
    const pending = frame;
    frame = null;
    pending?.finish?.(accepted);
  }
  const dropVision = why => {
    const old = vision; vision = null; visionReady = false; recent = []; recentBytes = 0; finishFrame(false);
    for (const [id, owner] of owners) if (owner === old) owners.delete(id);
    try { old?.close(); } catch {}
    log({stage: 'camera-handover', step: 'vision-closed', why});
  };
  const giveBack = why => {
    const turns = said; said = [];
    primary.recall?.(turns, turns.length ? '（下面是刚才开着摄像头时的对话，是你看着画面说的，接着往下聊。）' : '');
    primary.hold?.(false);
    active = primary;
    switched('primary', why);
    log({stage: 'camera-handover', step: 'to-primary', why, turns: turns.length});
    dropVision(why);
  };
  function check() {
    if (closed || !vision) return;
    if (active === vision) {
      // Off, found from the frames stopping: at a quiet moment, or at once when the caller speaks (it is Ultra they
      // speak to now; 12-13: children talking on for 37 s kept the seeing voice on the call, and its filter answered).
      if (!cameraOn() && (idle(vision) && idle(primary) || callerSpeaking())) { giveBack('camera-off'); return; }
    } else if (!cameraOn()) { dropVision('camera-off'); return; }
    else if (visionReady && (idle(primary) || callerSpeaking())) {
      const why = idle(primary) ? 'quiet' : 'caller';
      if (why === 'caller' && typeof primary.yieldCall === 'function') primary.yieldCall(); else primary.hold?.(true);
      active = vision;
      switched('vision', why);
      for (const pcm of recent) vision.sendAudio(pcm);
      recent = []; recentBytes = 0;
      log({stage: 'camera-handover', step: 'to-vision', why});
    }
    schedule();
  }
  const ownerOf = id => owners.get(id) ?? active;
  const handover = {
    sendAudio(pcm) {
      primary.sendAudio(pcm);
      if (active === vision) vision.sendAudio(pcm);
      else if (vision && Buffer.isBuffer(pcm)) {
        // Until it has the call, the seeing voice hears a quiet line `prerollMs` behind: its input runs on without a gap,
        // and once it has the call the caller's last moment is said into it in place of that quiet (12-13: opened with
        // nothing for 9 s, then 2.5 s at once, its turns came late: one opened over each answer it began, and stopped it).
        recent.push(pcm); recentBytes += pcm.length;
        while (recent.length > 1 && recentBytes - recent[0].length >= pace.prerollMs * bytesPerMs) {
          const old = recent.shift(); recentBytes -= old.length;
          if (visionReady) vision.sendAudio(Buffer.alloc(old.length));
        }
      }
    },
    sendImage(jpeg, options) {
      // The late-frame guard is for an old live stream, not an explicit
      // shutter tap after stopping sharing. Never replace an unacknowledged still.
      const still = options?.still === true;
      const attachment = still && options.attachment === true;
      if (closed || (!attachment && late()) || frame?.finish) return false;
      lastFrameAt = now();
      if (visionReady) return vision.sendImage?.(jpeg, options) === true;
      if (!vision) {
        const opened = vision = openVision(primary.recentTurns?.(pace.turns) ?? [], {proactive});
        log({stage: 'camera-handover', step: 'vision-opening'});
        let connecting;
        try { connecting = opened.connect(); }
        catch { dropVision('connect-failed'); return false; }
        Promise.resolve(connecting).then(() => {
          if (vision !== opened || closed) return;
          visionReady = true;
          // The frame it opened for came before it was ready: it is shown now (12-13: a camera opened on a still scene
          // sent nothing more, and the seeing voice said to point the camera at the thing).
          if (frame) {
            let accepted = false;
            try { accepted = opened.sendImage?.(frame.jpeg, frame.options) === true; }
            finally { finishFrame(accepted); }
          }
          log({stage: 'camera-handover', step: 'vision-ready'});
          check();
        }).catch(() => { if (vision === opened) dropVision('connect-failed'); });
      }
      schedule();
      frame = {jpeg, options};
      // A live frame can be replaced by the next tick. A photo has one
      // request: hold its receipt until the seeing voice actually accepts it.
      if (still) return new Promise(resolve => {
        const deadline = setTimer(() => dropVision('photo-timeout'), pace.offMs);
        deadline.unref?.();
        frame.finish = accepted => { clearTimer(deadline); resolve(accepted); };
      });
      return vision.sendImage?.(jpeg, options) === true;
    },
    // The phone's playback is the call's, whichever voice it is of: Ultra hears of it while held too, or it would wait
    // for the end of speech it was told was playing when it gave the call up (12-13: the call never came back to it).
    playbackState(speaking) {
      primary.playbackState?.(speaking);
      if (vision && active === vision) vision.playbackState?.(speaking);
    },
    // 主动说话 (the camera's switch, on by default while it is shared): the seeing voice's, now or once it is opened.
    // (12-13, Tianyi's call: asked to call out the digits he held up, it said it would, and answered only when asked.)
    async setProactive(on) {
      proactive = on === true;
      if (!vision?.setProactive) return proactive;
      const now = await vision.setProactive(proactive);
      return now === true;
    },
    // Any upload from the camera, a still picture's repeat included (session.sendImage): it is still on.
    cameraSeen() { if (!closed && !late()) { lastFrameAt = now(); schedule(); } },
    // The page says the camera is closed: Ultra has the call again now, over whatever the seeing voice was saying, and
    // the seeing voice is closed (Tianyi, 12-13: with the camera closed, SeedRealtime still answered for 37 s).
    cameraOff() {
      if (closed) return false;
      lastFrameAt = -Infinity; offAt = now();
      if (!vision) return false;
      if (active === vision) giveBack('camera-closed'); else dropVision('camera-closed');
      return true;
    },
    // The same picture again, or a frame held back for the caller's audio: the seeing voice's, whether or not it has the call yet.
    repeatImage(...args) { return vision?.repeatImage?.(...args); },
    holdFrame(...args) { return vision?.holdFrame?.(...args); },
    submitToolResult(id, ...rest) { return ownerOf(id).submitToolResult(id, ...rest); },
    beginBackgroundTool(id, ...rest) { return ownerOf(id).beginBackgroundTool?.(id, ...rest); },
    adoptBackgroundTool(id, ...rest) { owners.set(id, active); return active.adoptBackgroundTool?.(id, ...rest); },
    // A long task's result is said by the voice that has the call now, whichever started it.
    completeBackgroundTool(id, result, options) {
      if (ownerOf(id) !== active) active.adoptBackgroundTool?.(id, '');
      owners.set(id, active);
      return active.completeBackgroundTool(id, result, options);
    },
    close() {
      closed = true; finishFrame(false); clearTimer(timer); timer = null;
      try { vision?.close(); } catch {}
      return primary.close();
    },
  };
  const bridge = new Proxy(handover, {
    get(target, key) {
      if (Object.hasOwn(target, key)) return target[key];
      if (key === 'connect') return (...args) => primary.connect(...args);
      const value = active[key];
      return typeof value === 'function' ? value.bind(active) : value;
    },
    set(_, key, value) { active[key] = value; return true; },
  });
  return {
    bridge,
    /** A tool call made by `by`: its result goes back to it. */
    owns(id, by) { if (id) owners.set(id, by); },
    /** A final line of the seeing voice's (role, text), kept for Ultra when it has the call again. */
    heard(role, text) { if (active === vision && typeof text === 'string' && text.trim()) said.push({role, text}); },
    /** The seeing voice failed: the call is Ultra's again at once. */
    lost(by, why = 'vision-lost') { if (by !== vision) return; if (active === vision) giveBack(why); else dropVision(why); },
    isActive: by => by === active,
    get active() { return active === primary ? 'primary' : 'vision'; },
  };
}
