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

export function createPacedDownlink({paced = true, live = () => true, send, now = Date.now, leadMs = DOWNLINK_LEAD_MS, chunkAudio = false} = {}) {
  let queue = [], until = 0, timer = null, head = 0, closed = false, pumping = false;
  const pending = new Map();
  let lastSentId;
  const deliver = (audio, metadata) => {
    lastSentId = metadata.responseId;
    if (paced) {
      const left = pending.get(lastSentId) - audio.length;
      if (left > 0) pending.set(lastSentId, left);
      else pending.delete(lastSentId);
    }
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
        // Fill the initial reserve in at most half-second writes. Once it is
        // full, feed 200 ms at a time: a 500 ms timer would look like a
        // network stall and leave little room for control traffic. Cut only
        // the head on demand, so cancelling a long sentence stays cheap.
        const ahead = until - now();
        const split = chunkAudio && item.audio && item.id && !item.metadata.sha256;
        let bytes = split ? Math.min(item.audio.length, 500 * BYTES_PER_MS) : 0;
        if (split && ahead + bytes / BYTES_PER_MS > leadMs) {
          bytes = Math.min(bytes, 200 * BYTES_PER_MS);
        }
        const delay = ahead + Math.min(leadMs, bytes / BYTES_PER_MS) - leadMs;
        if (item.audio && delay > 0) {
          if (!timer) {
            timer = setTimeout(() => { timer = null; pump(); }, Math.max(20, Math.min(250, delay)));
            timer.unref?.();
          }
          return;
        }
        if (split && bytes < item.audio.length) {
          const packet = item.audio.subarray(0, bytes);
          item.audio = item.audio.subarray(bytes);
          deliver(packet, item.metadata);
          continue;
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
      const id = metadata.responseId;
      pending.set(id, (pending.get(id) ?? 0) + audio.length);
      queue.push({audio, metadata, id});
      pump();
    },
    after(id, run) {
      if (closed || !live()) return;
      if (head < queue.length) queue.push({run, id}); else run();
    },
    drop(id, sendClear) {
      clearTimeout(timer); timer = null;
      queue = id ? queue.slice(head).filter(item => item.id !== id) : [];
      head = 0;
      if (id) pending.delete(id); else pending.clear();
      // A late clear of A must not release B's entire queue in one burst.
      if (!id || id === lastSentId) until = now();
      // Clear the device before a queued successor is allowed to play.
      sendClear?.();
      if (queue.length) pump();
    },
    pendingMs(id) { return (pending.get(id) ?? 0) / BYTES_PER_MS; },
    get heldMs() { return [...pending.values()].reduce((total, bytes) => total + bytes, 0) / BYTES_PER_MS; },
    close() { closed = true; clearTimeout(timer); timer = null; queue = []; pending.clear(); head = 0; },
  };
}

/**
 * A provider can finish generating many seconds before the last packet is handed
 * to the relay. Position, delivery statistics and the client completion event must
 * cross the same queue boundary. A clear removes all three, along with the sound.
 */
export function createResponsePlayout({playback, delivery, send, complete, floorOverSpeech, ...options}) {
  const link = createPacedDownlink({...options, chunkAudio: true, send(audio, meta) {
    send(audio, meta);
    delivery.packet(audio.length, meta.responseId);
    playback.sent(meta.responseId, audio.length, {scripted: meta.source === 'injected-speech' || (typeof floorOverSpeech === 'function' ? floorOverSpeech() : floorOverSpeech)});
  }});
  return {
    audio: link.audio,
    pendingMs: link.pendingMs,
    after: link.after,
    finish({responseId, status}) {
      link.after(responseId, () => {
        delivery.finish('done', responseId);
        if (status !== 'completed') return;
        playback.generated(responseId);
        complete(responseId);
      });
    },
    segment(id) { link.after(id, () => delivery.finish('segment-done', id)); },
    drop(id, sendClear) {
      delivery.finish('clear', id);
      playback.cleared(id);
      link.drop(id, sendClear);
    },
    close() { link.close(); delivery.finish('closed'); },
  };
}
