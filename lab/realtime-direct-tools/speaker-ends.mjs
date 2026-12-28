// This worker measures microphone time. It never labels someone, writes a
// transcript, decides who to answer, or participates in permission checks.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {FRAME_MS} from './speech-evidence.mjs';

const step = 80; // ms of 16 kHz PCM16 per acknowledgement
const delayLimit = 160;
const path = fileURLToPath(new URL('./speaker-ends.py', import.meta.url));

// Distant speech may keep a segment open without any recognised words.
// A voiced attack well above both recent peaks can expose the boundary
// at the *start* of the new voice. Reuse the existing microphone analysis.
// The next frame has been measured, but has not been uploaded to ASR yet.
export const BACKGROUND_MS = 2400;
export function startsOverSpeech(evidence, at) {
  // Each voicing measurement spans two frames. Keep its leading half
  // out of both baselines, including when an attack straddles a packet.
  const until = at - FRAME_MS;
  if (!evidence || until < BACKGROUND_MS || evidence.at() !== at + FRAME_MS) return false;
  const frame = evidence.between(at, at + FRAME_MS);
  if (frame.voicedMs !== FRAME_MS || frame.peakDb == null) return false;
  const recent = evidence.between(until - 640, until);
  if (!recent.voice || recent.voicedMs < 280 || recent.peakDb == null || frame.peakDb - recent.peakDb < 8) return false;
  const prior = evidence.between(until - BACKGROUND_MS, until);
  return prior.voicedMs >= 1000 && prior.peakDb != null && frame.peakDb - prior.peakDb >= 3;
}

// A channel number has no meaning outside one analysis window. Only
// transmit times. A pair bounds a voice inside another continuous voice.
export function speakerExtent(at, extent) {
  const pair = Array.isArray(extent);
  if (pair && extent.length !== 2) return;
  const lag = pair ? extent[0] : extent;
  // A 240 ms gap is only a hint for a timed word in a recent exchange.
  // Only a 320 ms gap after overlap may flush audio without a draft.
  if (!pair && lag === 240 && at > lag) return {at, stop:at-lag, gap:true, brief:true};
  if (!pair && lag === 320 && at > lag) return {at, stop:at-lag, gap:true};
  if (!Number.isInteger(lag) || lag >= at || lag > 1000 || lag < 400) return;
  if (!pair) return {at, stop:at-lag};
  const start = extent[1];
  if (!Number.isInteger(start) || start > 6000 || start >= at || start-lag < 400) return;
  return {at, stop:at-lag, onset:at-start};
}

export function watchSpeakerEnds({python, model, onEdge, onOverlap, onUnavailable, onReady, offsetMs = 0, launch = spawn,
  now = () => performance.now()}) {
  const child = launch(python, ['-u', path, model], {
    stdio: ['pipe','pipe','ignore'],
    env: {PATH:process.env.PATH, HOME:process.env.HOME, PYTHONDONTWRITEBYTECODE:'1',
      OPENBLAS_NUM_THREADS:'1', MKL_NUM_THREADS:'1', OMP_NUM_THREADS:'1'},
  });
  let closed = false, bytes = 0, read = 0, buffer = '';
  let span = 0, observed = -Infinity;
  const pending = [];
  function close() {
    if (closed) return;
    closed = true;
    pending.length = 0;
    child.stdin.destroy();
    child.kill();
  }
  function unavailable() {
    if (closed) return;
    close();
    onUnavailable();
  }
  child.on('error', unavailable);
  child.on('close', unavailable);
  child.stdin.on('error', unavailable);
  child.stdout.on('error', unavailable);
  child.stdout.on('data', chunk => {
    if (closed) return;
    buffer += chunk.toString('ascii');
    try {
      let end;
      while (!closed && (end = buffer.indexOf('\n')) >= 0) {
        const row = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (!Array.isArray(row) || row.length<2 || row.length>4) return unavailable();
        const [at, lags, single = 0] = row;
        if (row.length===4 && (row[3]!==true || single!==0 || at<1280)) return unavailable();
        if (!Number.isInteger(single) || single < 0 || single > Math.min(6000, at)) return unavailable();
        if (!pending.length || at !== read + step || !Array.isArray(lags) || lags.length > 3)
          return unavailable();
        const edges = lags.map(value => speakerExtent(at,value));
        if (edges.some(edge => !edge)) return unavailable();
        read = at;
        observed = pending.shift();
        span = 0;
        const elapsed = now() - observed;
        // Audio can arrive in a burst or stop while a worker is busy.
        if (bytes / 32 - at >= delayLimit || elapsed >= delayLimit) continue;
        if (onReady) {
          onReady();
          onReady = null;
        }
        span = single;
        if (row[3]) onOverlap?.(at+offsetMs);
        for (const edge of edges) {
          edge.at += offsetMs;
          edge.stop += offsetMs;
          if (edge.onset != null) edge.onset += offsetMs;
          onEdge(edge);
        }
      }
      if (buffer.length > 128) unavailable();
    } catch { unavailable(); }
  });
  function covers(start, at) {
    start -= offsetMs;
    at -= offsetMs;
    return !closed && span > 0 && read <= at && at - read < delayLimit && now() - observed < delayLimit &&
      start >= read - span && start < read;
  }
  function beforeUpload(evidence) {
    const at = bytes / 32;
    if (closed || at - read >= delayLimit || observed == null || now() - observed >= delayLimit) return;
    if (at >= BACKGROUND_MS && startsOverSpeech(evidence, at + offsetMs))
      onEdge({at:at + offsetMs, stop:at + offsetMs, rise:true});
  }
  return {close, covers, beforeUpload, push(pcm) {
    if (closed || !pcm.length) return;
    bytes += pcm.length;
    // Never backpressure the actual ASR or build a second audio backlog.
    if (bytes / 32 - read > 2000) return unavailable();
    const time = now();
    while (read + (pending.length + 1) * step <= bytes / 32) pending.push(time);
    try { child.stdin.write(pcm); } catch { unavailable(); }
  }};
}

// Use word times, never the recognizer's advancing partial end (which
// includes background). Both clocks exclude synthetic recognizer pauses.
export function matchesSpeakerEnd({at, stop, gap}, utterance) {
  const word = utterance?.words?.at(-1);
  // With ongoing speech, a word that began after the speaker stopped
  // cannot confirm that ending. A measured pause in the entire mix is
  // independent of a word boundary. Both clocks exclude ASR padding.
  if (!gap && Number.isFinite(word?.start_time) && word.start_time >= stop) return false;
  return Number.isFinite(word?.end_time) && word.end_time > 0 &&
    at-word.end_time >= (gap ? 240 : 400) && Math.abs(stop-word.end_time) <= (gap ? 720 : 480);
}
