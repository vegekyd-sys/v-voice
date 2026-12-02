// SeedRealtime makes a reply several times faster than it plays: a 46 s lesson arrived in 6 s, 2.2 MB of
// PCM pushed at the phone at once (call 21a8ac6e, 12/03 01:13, iOS App over a cross-border tunnel). Everything
// after it queued behind it on the way: the App's pings took 9 s, then 39 s, and the "stop" sent when the
// caller spoke reached the phone 26 s later, after V had read the whole lesson. The web page, on the same
// path, is in the same queue.
//
// The phone only needs to stay a little ahead of what it plays. Audio is sent at most `leadMs` ahead of the
// phone's estimated playback; the rest waits here, where a stop drops it at once. Messages that must follow
// a response's audio (its end) wait behind that audio.

export const DOWNLINK_LEAD_MS = 1500;
const BYTES_PER_MS = 48; // 24 kHz PCM16 mono

export function createPacedDownlink({paced = true, live = () => true, send, now = Date.now, leadMs = DOWNLINK_LEAD_MS} = {}) {
  let queue = [], until = 0, timer = null;
  const deliver = (audio, metadata) => {
    send(audio, metadata);
    until = Math.max(now(), until) + audio.length / BYTES_PER_MS;
  };
  const pump = () => {
    clearTimeout(timer); timer = null;
    if (!live()) { queue = []; return; }
    while (queue.length) {
      const item = queue[0];
      if (item.audio && until - now() > leadMs) break;
      queue.shift();
      if (item.audio) deliver(item.audio, item.metadata); else item.run();
    }
    if (queue.length) {
      timer = setTimeout(pump, Math.max(20, Math.min(250, until - now() - leadMs)));
      timer.unref?.();
    }
  };
  return {
    /** A piece of a response's audio, sent now or once the phone is within `leadMs` of it. */
    audio(audio, metadata = {}) {
      if (!paced) { deliver(audio, metadata); return; }
      queue.push({audio, metadata, id: metadata.responseId});
      pump();
    },
    /** Runs `run` once the audio queued before it has been sent (a response's end follows its audio). */
    after(id, run) {
      if (queue.length) queue.push({run, id}); else run();
    },
    /** The phone's audio was cleared: what is still held here for `id` (all of it, without one) is dropped. */
    drop(id) {
      queue = id ? queue.filter(item => item.id !== id) : [];
      until = now();
      if (!queue.length) { clearTimeout(timer); timer = null; }
      else pump();
    },
    /** Milliseconds of audio held here, not yet sent. */
    get heldMs() { return queue.reduce((ms, item) => ms + (item.audio ? item.audio.length / BYTES_PER_MS : 0), 0); },
    close() { clearTimeout(timer); timer = null; queue = []; },
  };
}
