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
  let queue = [], until = 0, timer = null, head = 0, closed = false, pumping = false;
  const deliver = (audio, metadata) => {
    send(audio, metadata);
    until = Math.max(now(), until) + audio.length / BYTES_PER_MS;
  };
  // One wake-up for the head of the queue. A burst of audio added behind it cannot
  // change its deadline. Don't reset a timer for every packet of a long explanation.
  const pump = () => {
    if (closed || pumping) return;
    pumping = true;
    try {
      while (head < queue.length && live()) {
        const item = queue[head];
        const delay = until - now() - leadMs;
        if (item.audio && delay > 0) {
          if (!timer) {
            timer = setTimeout(() => { timer = null; pump(); }, Math.max(20, Math.min(250, delay)));
            timer.unref?.();
          }
          return;
        }
        queue[head++] = null;
        if (item.audio) deliver(item.audio, item.metadata);
        else item.run();
      }
      queue = [];
      head = 0;
    } finally {
      pumping = false;
      if (head >= 128) { queue = queue.slice(head); head = 0; }
    }
  };
  return {
    audio(audio, metadata = {}) {
      if (closed || !live()) return;
      if (!paced) { deliver(audio, metadata); return; }
      queue.push({audio, metadata, id: metadata.responseId});
      pump();
    },
    after(id, run) {
      if (closed || !live()) return;
      if (head < queue.length) queue.push({run, id}); else run();
    },
    drop(id) {
      clearTimeout(timer); timer = null;
      queue = id ? queue.slice(head).filter(item => item.id !== id) : [];
      head = 0;
      until = now();
      if (queue.length) pump();
    },
    get heldMs() { return queue.reduce((ms, item) => ms + (item?.audio ? item.audio.length / BYTES_PER_MS : 0), 0); },
    close() { closed = true; clearTimeout(timer); timer = null; queue = []; head = 0; },
  };
}

/**
 * A provider can finish generating many seconds before the last packet is handed
 * to the relay. Position, delivery statistics and the client completion event must
 * cross the same queue boundary. A clear removes all three, along with the sound.
 */
export function createResponsePlayout({playback, delivery, send, complete, floorOverSpeech, ...options}) {
  const link = createPacedDownlink({...options, send(audio, meta) {
    send(audio, meta);
    delivery.packet(audio.length, meta.responseId);
    playback.sent(meta.responseId, audio.length, {scripted: meta.source === 'injected-speech' || floorOverSpeech});
  }});
  return {
    audio(audio, meta = {}) {
      // Bound head-of-line blocking even for a provider sending a whole sentence
      // in one chunk. Leave short packets and signed host audio untouched.
      const max = 400 * BYTES_PER_MS;
      if (!options.paced || !meta.responseId || meta.sha256 || audio.length <= max) return link.audio(audio, meta);
      for (let at = 0; at < audio.length; at += max) link.audio(audio.subarray(at, at + max), meta);
    },
    after: link.after,
    finish({responseId, status}) {
      link.after(responseId, () => {
        delivery.finish('done', responseId);
        if (status !== 'completed') return;
        playback.generated(responseId);
        complete(responseId);
      });
    },
    segment() { link.after(undefined, () => delivery.finish('segment-done')); },
    drop(id) {
      delivery.finish('clear', id);
      playback.cleared(id);
      link.drop(id);
    },
    close() { link.close(); delivery.finish('closed'); },
  };
}
