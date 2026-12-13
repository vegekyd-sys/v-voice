// Ultra hears and speaks the call, but it cannot see. While the caller shares the camera, a voice model that takes
// the frames itself (SeedRealtime) has the call; once the camera is off, Ultra has it again (Tianyi, 12-12: "摄像头打开时
// 接入 SeedRealtime，并且做到无缝使用").
//
// To the session this is one bridge. What it is asked to do goes to the voice that has the call; a tool's result goes
// back to the voice that asked for it, and a long task's result is said by whichever voice has the call when it comes.
// The other voice is opened when the first frame arrives, with the conversation so far, and given the call only at a
// quiet moment (no one speaking, nothing being said or waited on), so no sentence is cut or answered twice. What was
// said meanwhile is given back to Ultra with the call. Ultra goes on hearing the line while it is held: its recognizer
// stays open, and taking the call back costs nothing.

export const CAMERA_HANDOVER = Object.freeze({
  offMs: 12_000,   // no frame this long: the camera is off (a still picture still sends a thumbnail every 2 s)
  checkMs: 300,    // how often a pending hand-over looks for a quiet moment
  turns: 16,       // how much of the conversation the voice taking over is told
});

/**
 * `primary`: the voice that has the call (UltraVoiceBridge: idle, hold, recentTurns, recall). `openVision(turns)`: a new
 * bridge for the seeing voice, told the conversation's last `turns`; it must report its tool calls and final transcripts
 * through `owns` and `heard`, and its failure through `lost`. `quiet()`: whether the call is quiet enough to hand over
 * (the session's own view: no caller speech, nothing playing). Returns {bridge, owns, heard, lost, active}.
 */
export function createCameraHandover({primary, openVision, quiet = () => true, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  log = () => {}, pace = CAMERA_HANDOVER} = {}) {
  let active = primary, vision = null, visionReady = false, lastFrameAt = -Infinity, timer = null, closed = false, said = [];
  const owners = new Map();
  const cameraOn = () => now() - lastFrameAt < pace.offMs;
  const idle = bridge => quiet() && (typeof bridge.idle === 'function' ? bridge.idle() : !bridge.responseActive);
  const schedule = () => {
    if (closed || timer || !vision) return;
    timer = setTimer(() => { timer = null; check(); }, pace.checkMs);
    timer.unref?.();
  };
  const dropVision = why => {
    const old = vision; vision = null; visionReady = false;
    for (const [id, owner] of owners) if (owner === old) owners.delete(id);
    try { old?.close(); } catch {}
    log({stage: 'camera-handover', step: 'vision-closed', why});
  };
  const giveBack = why => {
    const turns = said; said = [];
    primary.recall?.(turns, turns.length ? '（下面是刚才开着摄像头时的对话，是你看着画面说的，接着往下聊。）' : '');
    primary.hold?.(false);
    active = primary;
    log({stage: 'camera-handover', step: 'to-primary', why, turns: turns.length});
    dropVision(why);
  };
  function check() {
    if (closed || !vision) return;
    if (active === vision) {
      if (!cameraOn() && idle(vision) && idle(primary)) { giveBack('camera-off'); return; }
    } else if (!cameraOn()) { dropVision('camera-off'); return; }
    else if (visionReady && idle(primary)) {
      primary.hold?.(true);
      active = vision;
      log({stage: 'camera-handover', step: 'to-vision'});
    }
    schedule();
  }
  const ownerOf = id => owners.get(id) ?? active;
  const handover = {
    sendAudio(pcm) {
      primary.sendAudio(pcm);
      if (active === vision) vision.sendAudio(pcm);
    },
    sendImage(jpeg, options) {
      if (closed) return false;
      lastFrameAt = now();
      if (!vision) {
        const opened = vision = openVision(primary.recentTurns?.(pace.turns) ?? []);
        log({stage: 'camera-handover', step: 'vision-opening'});
        Promise.resolve(opened.connect()).then(() => {
          if (vision !== opened || closed) return;
          visionReady = true;
          log({stage: 'camera-handover', step: 'vision-ready'});
          check();
        }, () => { if (vision === opened) dropVision('connect-failed'); });
      }
      schedule();
      return vision.sendImage?.(jpeg, options) === true;
    },
    // Any upload from the camera, a still picture's repeat included (session.sendImage): it is still on.
    cameraSeen() { if (!closed) { lastFrameAt = now(); schedule(); } },
    // The same picture again, or a frame held back for the caller's audio: the seeing voice's, whether or not it has the call yet.
    repeatImage(...args) { return vision?.repeatImage?.(...args); },
    holdFrame(...args) { return vision?.holdFrame?.(...args); },
    submitToolResult(id, result) { return ownerOf(id).submitToolResult(id, result); },
    beginBackgroundTool(id, ...rest) { return ownerOf(id).beginBackgroundTool?.(id, ...rest); },
    adoptBackgroundTool(id, ...rest) { owners.set(id, active); return active.adoptBackgroundTool?.(id, ...rest); },
    // A long task's result is said by the voice that has the call now, whichever started it.
    completeBackgroundTool(id, result, options) {
      if (ownerOf(id) !== active) active.adoptBackgroundTool?.(id, '');
      owners.set(id, active);
      return active.completeBackgroundTool(id, result, options);
    },
    close() {
      closed = true; clearTimer(timer); timer = null;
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
