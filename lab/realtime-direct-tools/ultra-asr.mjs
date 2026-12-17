import {VolcAsrStream} from '../volc-speaker/volc-asr.mjs';

// ASR sometimes transcribes a dialect as standard written Chinese. Give Ultra the
// acoustic evidence, never append it to the transcript or choose its reply for it.
const DIALECTS = new Map([
  ['speech_dia_cant', '粤语'], ['speech_dia_wuu', '吴语（含上海话）'],
  ['speech_dia_nan', '闽南语'], ['speech_dia_xina', '西南官话（含四川话）'],
  ['speech_dia_zgyu', '中原官话'],
]);
// Only the language confirmed by sentence ASR may authorize a correction.
// A mislabeled Chinese partial of foreign speech can be a plausible command.
const NATIVE_WORDING = new Set(['others','speech_mand','speech_dia_wuu','speech_dia_xina','speech_dia_zgyu']);
const ALIGN_MS = 20;
const CORRECTION_MS = 220;
const DIALECT_CORRECTION_MS = 350;
function canCorrect({language, lid_lang} = {}) {
  return language === 'zh-CN' && (!lid_lang || NATIVE_WORDING.has(lid_lang));
}
const LANGUAGES = new Set('ja-JP ko-KR fr-FR es-MX pt-BR de-DE id-ID fil-PH ms-MY th-TH ar-SA it-IT bn-BD el-GR nl-NL ru-RU tr-TR vi-VN pl-PL ro-RO ne-NP uk-UA'.split(' '));

export function speechLanguage(additions) {
  const {language, lid_lang} = additions ?? {};
  if (language === 'yue-CN') return '粤语';
  // lid_lang is unreliable for foreign speech (e.g. Korean tagged as Minnan).
  if (language === 'zh-CN') return DIALECTS.get(lid_lang);
  return LANGUAGES.has(language) ? language : undefined;
}

// Sentence ASR can split a single VAD result into contiguous recognition
// windows (observed after ~25 s of playback). With result_type=single, the
// packet's text joins them. Answering each window would lose the first half.
// Never group distinct packets or intervals separated by a gap.
function sentences(event, through) {
  const result = event.body?.result;
  const lines = result?.utterances ?? [];
  const fresh = lines.filter(u => u.definite === true && Number.isFinite(u.end_time) && u.end_time > through);
  if (fresh.length > 1 && fresh.length === lines.length && result.text?.trim() &&
      fresh.every((u,i) => !i || u.start_time === fresh[i-1].end_time && u.end_time > u.start_time)) {
    return [{...fresh.at(-1), start_time:fresh[0].start_time, text:result.text}];
  }
  return fresh;
}

// Long digital silence counts towards the provider's recognition window. A
// question after 25 seconds of playback could be cut in half and each half
// assigned a different language. Preserve the VAD tail and a 100 ms heartbeat
// every two seconds. No level threshold: even one nonzero sample goes through.
// Both streams see exactly the same packets. The bridge (echo, evidence and
// speculation) always sees positions in the original microphone recording.
function microphoneClock(endWindowMs) {
  const bytesPerMs = 32;
  const tail = bytesPerMs * Math.max(1000, endWindowMs + 500);
  const gaps = [];
  let sent = 0, skipped = 0, quiet = 0, heartbeat = 0;
  function keep(pcm) {
    if (pcm.some(byte => byte !== 0)) { quiet = 0; heartbeat = 0; }
    else {
      quiet += pcm.length;
      if (quiet > tail && heartbeat <= 0) {
        skipped += pcm.length;
        if (gaps.at(-1)?.at !== sent) {
          gaps.push({at:sent});
          // Beyond the two-minute evidence buffer, even in a muted call.
          if (gaps.length > 128) gaps.shift();
        }
        gaps.at(-1).skipped = skipped;
        if (quiet >= tail + 1900 * bytesPerMs) {
          quiet = tail;
          heartbeat = 100 * bytesPerMs;
        }
        return false;
      }
      if (heartbeat > 0) {
        heartbeat -= pcm.length;
        quiet = tail;
      }
    }
    sent += pcm.length;
    return true;
  }
  function original(ms, start = false) {
    // At an omitted interval's boundary an end belongs to the preceding
    // packet, a start to the following one.
    const gap = gaps.findLast(g => start ? g.at <= ms * bytesPerMs : g.at < ms * bytesPerMs);
    return gap ? ms + gap.skipped / bytesPerMs : ms;
  }
  return {keep, original};
}

/**
 * Same 16 kHz mic clock, two different jobs. Only sentence ASR commits turns.
 * The fast zh/en recognizer can invent a completely different command for
 * foreign audio. Its partials can warm a draft, never finalize it, even if the
 * multilingual service fails. Both recognizers run during the same utterance.
 */
export function multilingualAsr(options, create = o => new VolcAsrStream(o)) {
  const {onResult, onDiscard, onPreviewUnavailable, onPreviewEnd, ...common} = options;
  const endWindowMs = Math.max(300, common.endWindowMs ?? 400);
  const clock = microphoneClock(endWindowMs);
  function deliver(u, recognition) {
    const line = {text:u.text, definite:u.definite, additions:u.additions,
      start_time:clock.original(u.start_time ?? 0, true), end_time:clock.original(u.end_time)};
    onResult({body:{result:{utterances:[line]}}, recognition});
  }
  let closed = false, previewReady = false, previewLost = false;
  const boundaries = new Map();
  let pending;
  // Either result can win the race. Hold at most one confirmed Chinese
  // sentence, only while the live recognizer is working on this interval.
  // A following utterance, stream failure or expiry releases it immediately.
  function commit(native) {
    if (!pending) return;
    const {line, timer, at, previous} = pending;
    pending = null;
    clearTimeout(timer);
    let {text, additions} = line;
    let corrected = false;
    if (native && native.start >= previous - ALIGN_MS && canCorrect(additions)) {
      if ((!additions.lid_lang || additions.lid_lang === 'others') && DIALECTS.has(native.lid)) {
        additions = {...additions, lid_lang:native.lid};
      }
      if (canCorrect(additions)) {
        text = native.text;
        corrected = true;
      }
    }
    deliver({...line, text, additions}, {corrected, waitMs:Math.round(performance.now()-at)});
  }
  function confirm(line) {
    if (line.end_time <= through) return;
    commit();
    const previous = Math.max(through, line.start_time ?? 0);
    through = line.end_time;
    let match, split = false;
    for (const [end, live] of boundaries) {
      if (end > through + ALIGN_MS) continue;
      boundaries.delete(end);
      if (end < through - ALIGN_MS) {
        if (end > previous + ALIGN_MS) split = true;
      } else match = live;
    }
    clearTimeout(expiry);
    const inProgress = provisionalEnd > previous && provisionalEnd <= through + ALIGN_MS;
    provisionalEnd = -1;
    if (!line.text?.trim()) { onDiscard?.(); return; }
    pending = {line, previous, at:performance.now()};
    if (split || !canCorrect(line.additions) || !previewReady || previewLost) return commit();
    if (match || !inProgress || boundaries.size) return commit(match);
    // For a dialect (often reported without a lid) the two transcripts
    // can differ completely. Allow a little more time for the second pass.
    const limit = line.additions.lid_lang === 'speech_mand' ? CORRECTION_MS : DIALECT_CORRECTION_MS;
    pending.timer = setTimeout(() => commit(), limit);
    pending.timer.unref?.();
  }
  let queued = [], bytes = 0, through = -1, provisionalEnd = -1, expiry;
  function discardLater() {
    if (provisionalEnd < 0 || closed) return;
    clearTimeout(expiry);
    // A noise-only partial may have no corresponding multilingual final.
    expiry = setTimeout(() => {
      provisionalEnd = -1;
      onDiscard?.();
    }, endWindowMs + 1500);
    expiry.unref?.();
  }
  function losePreview() {
    if (closed || previewLost) return;
    previewLost = true;
    commit();
    queued = [];
    discardLater();
    onPreviewUnavailable?.();
    preview.close();
  }
  // Keep the production second pass, return only the current sentence and
  // ask for language identification once, on the multilingual connection.
  const preview = create({...common, endWindowMs, nonstream: true, single: true,
    onError: losePreview, onClose: losePreview,
    onResult(event) {
      if (closed || !previewReady || previewLost) return;
      for (const u of event.body?.result?.utterances ?? []) {
        const end = u.end_time;
        // The two recognizers round the same boundary a few milliseconds apart.
        if (!Number.isFinite(end)) continue;
        if (pending && end > pending.previous + ALIGN_MS) {
          if (end > through + ALIGN_MS) commit();
          else if (u.definite === true) {
            const aligned = end >= through - ALIGN_MS && u.text?.trim();
            commit(aligned ? {start:u.start_time ?? 0, text:u.text, lid:u.additions?.lid_lang} : null);
          }
        }
        if (end <= through + ALIGN_MS) continue;
        if (u.definite === true) {
          if (u.text?.trim()) {
            boundaries.set(end, {start: u.start_time ?? 0, text: u.text, lid: u.additions?.lid_lang});
            if (boundaries.size > 8) boundaries.delete(boundaries.keys().next().value);
            // A native final can refine the time of an existing draft, never
            // introduce a turn or finalize the words on its own.
            if (provisionalEnd >= 0 && end > provisionalEnd) onPreviewEnd?.(u.text, clock.original(end));
          }
          continue;
        }
        if (!u.text?.trim() || end < provisionalEnd) continue;
        provisionalEnd = end;
        discardLater();
        deliver({text:u.text, start_time:u.start_time, end_time:end});
      }
    }});
  const final = create({...common, endWindowMs, multilingual: true,
    onResult(event) {
      if (closed) return;
      for (const u of sentences(event, through)) confirm(u);
    }});
  return {
    async connect() {
      preview.connect().then(() => {
        if (closed || previewLost) return;
        previewReady = true;
        for (const pcm of queued) preview.append(pcm);
        queued = [];
      }, losePreview);
      try { await final.connect(); }
      catch (error) { this.close(); throw error; }
    },
    append(pcm) {
      if (closed || !pcm.length || !clock.keep(pcm)) return;
      final.append(pcm);
      if (previewLost) return;
      if (previewReady) preview.append(pcm);
      // Give both VADs the very same frame zero. One second of 16 kHz PCM
      // bounds initialization backlog. A slow helper never stalls the main ASR.
      else if ((bytes += pcm.length) <= 32000) queued.push(Buffer.from(pcm));
      else losePreview();
    },
    close() {
      if (closed) return;
      closed = true;
      queued = [];
      clearTimeout(expiry);
      clearTimeout(pending?.timer);
      pending = null;
      preview.close();
      final.close();
    },
  };
}
