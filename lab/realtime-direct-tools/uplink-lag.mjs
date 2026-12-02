// How late the caller's microphone audio reaches this service, and whether the page should stop
// adding to it.
//
// The page sends raw or Opus audio over one TCP connection. On a lossy route (the home link at
// night loses 5–25 % of packets to Singapore) TCP carries less than the page sends, and what does
// not fit waits in the phone's own socket buffer. The browser's `bufferedAmount` does not count that
// buffer, so the page's byte limit never fired: in production calls the audio reached the model
// 5–20 s late, growing as the call went on (11/14, 11/25), and every answer came that much later.
//
// The page stamps a small mark with its own monotonic clock every second; the mark waits in the same
// queue as the audio. Here the earliest mark sets the call's baseline (the two clocks' offset plus the
// shortest trip), and how far a mark arrives after that baseline is the audio's delay. Above
// `shedMS` the page is told to send no audio until the delay is down to `resumeMS`, so the queue
// drains and what the model hears is current again. If the delay stays up for `rebaseMS` while the
// page sends nothing, it is not a queue (a phone that slept stops its clock): the baseline moves up
// to it. A baseline set too high corrects itself, because any later mark that arrives sooner lowers it.
import {UPLINK_LAG} from '../gpt-live-h5/upload-backpressure.mjs';
export {UPLINK_LAG};

export function createUplinkLag({policy = UPLINK_LAG, now = () => performance.now()} = {}) {
  let base = null, lagMs = 0, maxLagMs = 0, marks = 0, behindSince = null, behindMs = 0, episodes = 0, rebased = 0;
  const lags = [];
  return {
    /** `at`: the page's clock when it sent the mark. Returns a change of state for the page, or null. */
    mark(at) {
      if (!Number.isFinite(at) || at < 0) return null;
      const t = now(), offset = t - at;
      marks++;
      if (base === null || offset < base) base = offset;
      lagMs = Math.round(offset - base);
      maxLagMs = Math.max(maxLagMs, lagMs);
      if (lags.length < 4096) lags.push(lagMs);
      if (behindSince === null) {
        if (lagMs < policy.shedMS) return null;
        behindSince = t; episodes++;
        return {behind: true, lagMs};
      }
      const caughtUp = lagMs <= policy.resumeMS, stuck = t - behindSince >= policy.rebaseMS;
      if (!caughtUp && !stuck) return null;
      behindMs += t - behindSince; behindSince = null;
      if (stuck && !caughtUp) { base = offset; rebased++; return {behind: false, lagMs, rebased: true}; }
      return {behind: false, lagMs};
    },
    get lagMs() { return lagMs; },
    get behind() { return behindSince !== null; },
    summary() {
      const sorted = [...lags].sort((a, b) => a - b);
      const pick = q => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
      return {marks, medianLagMs: pick(.5), p90LagMs: pick(.9), maxLagMs, episodes, rebased,
        behindMs: Math.round(behindMs + (behindSince === null ? 0 : now() - behindSince))};
    },
  };
}
