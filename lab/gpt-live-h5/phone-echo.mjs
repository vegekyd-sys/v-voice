// Safari can leave residual loudspeaker audio in an echoCancellation-enabled
// track. Feed the actual rendered signal to AEC3 before sending PCM to Seed.
import {modelTraits} from './model-traits.mjs';
// Only for a model that stops itself on whatever it hears (the `selfInterrupts` trait, capabilities.mjs); every other
// model keeps the browser's own echo cancellation exactly as before. (The App's counterpart is session.mjs's uplink gate.)
export function iphoneBrowserEcho(provider, navigator) {
  return modelTraits(provider).selfInterrupts === true && (/iPhone|iPad|iPod/.test(navigator?.userAgent || '') ||
    (navigator?.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
}

export function openPhoneEcho(onCapture) {
  const worker = new Worker(new URL('./phone-echo-worker.js', import.meta.url));
  const pending = new Map();
  let settle;
  const initialized = new Promise(resolve => { settle = resolve; });
  let ready = false, closed = false, sequence = 0;
  const timer = setTimeout(fallback, 3000);
  function close() {
    closed = true;
    settle();
    clearTimeout(timer);
    worker.terminate();
    pending.clear();
  }
  function fallback() {
    if (closed) return;
    const frames = Array.from(pending.values());
    close();
    for (const frame of frames) onCapture(frame);
  }
  worker.onerror = fallback;
  worker.onmessage = ({data}) => {
    if (closed) return;
    if (data.type === 'ready') { clearTimeout(timer); ready = true; settle(); return; }
    if (data.type !== 'capture' || !pending.delete(data.sequence)) { fallback(); return; }
    onCapture(data.buffer);
  };
  return {
    initialized,
    render(buffer, sampleRate) {
      if (ready && !closed) worker.postMessage({type:'render', buffer, sampleRate}, [buffer]);
    },
    capture(buffer) {
      // Hold at most 100 ms and retain the originals for an ordered fallback.
      if (pending.size >= 5) fallback();
      if (!ready || closed) { onCapture(buffer); return; }
      pending.set(++sequence, buffer);
      const copy = buffer.slice(0);
      worker.postMessage({type:'capture', sequence, buffer:copy}, [copy]);
    },
    close,
  };
}
