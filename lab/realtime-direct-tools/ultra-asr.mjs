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
// The same Wu samples can arrive as Mandarin, Wu or Jilu. Keep Cantonese,
// Minnan and unknown regions verbatim instead of accidentally translating them.
const NATIVE_WORDING = new Set(['others','speech_mand','speech_dia_wuu','speech_dia_xina','speech_dia_zgyu','speech_dia_jliu']);
const ALIGN_MS = 20;
const CORRECTION_MS = 220;
const DIALECT_CORRECTION_MS = 350;
const PACKET_MS = 100;
// Two more 100 ms packets acknowledged beyond the end of the live VAD.
const RECOVERY_MARGIN_MS = 2 * PACKET_MS;
const RECOVERY_TIMEOUT_MS = 800;
function canCorrect({language, lid_lang} = {}) {
  return language === 'zh-CN' && (!lid_lang || NATIVE_WORDING.has(lid_lang));
}
// The bilingual language ID sometimes says English for a Han-only
// transcript with a Chinese dialect ID or no specific ID. Treat it as
// unconfirmed. Never replace any English, mixed or third-language text.
function hanOnly(text) {
  return /\p{Script=Han}/u.test(text) && !/[^\p{Script=Han}\p{P}\p{N}\s]/u.test(text);
}
function conflictingLanguage({text, additions}) {
  if (additions?.language !== 'en-US' || !hanOnly(text)) return false;
  const lid = additions.lid_lang;
  return lid === 'others' || (DIALECTS.has(lid) && NATIVE_WORDING.has(lid));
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

// Long gaps containing a very low noise floor also count towards the
// provider's recognition window. Protect even extremely soft structured
// sound. A quiet vowel has strong adjacent correlation, unlike broadband
// hiss. Do not gate on volume alone or modify the samples sent to ASR.
function quietHiss(pcm) {
  // Mono 16 kHz PCM16LE. Require at least 10 ms of evidence. A single
  // transient above -60 dBFS keeps the whole packet.
  if (!Buffer.isBuffer(pcm) || pcm.length < 320 || pcm.length > 3200 || pcm.length % 2) return false;
  let energy = 0, adjacent = 0, previous = 0, crossings = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i);
    if (Math.abs(sample) > 32) return false;
    energy += sample * sample;
    adjacent += previous * sample;
    if (previous * sample < 0) crossings++;
    previous = sample;
  }
  const n = pcm.length / 2;
  // RMS below -68 dBFS, frequent zero crossings and little
  // correlation. Preserve sparse clicks, tone, DC and quiet speech.
  return energy <= n * 13 ** 2 && crossings >= n / 4 && Math.abs(adjacent) * 4 < energy;
}

// Both recognizers get the same packets. Keep the full VAD tail, a 100 ms
// heartbeat every two seconds, and the last 120 ms of low noise before a
// new sound. The bridge always sees the original audio and timestamps.
function microphoneClock(endWindowMs) {
  const bytesPerMs = 32;
  const tail = bytesPerMs * Math.max(1000, endWindowMs + 500);
  const gaps = [], lead = [];
  let sent = 0, skipped = 0, quiet = 0, heartbeat = 0, buffered = 0;
  function skip(size) {
    if (!size) return;
    skipped += size;
    if (gaps.at(-1)?.at !== sent) {
      gaps.push({at:sent});
      // Beyond the two-minute evidence buffer, even in a muted call.
      if (gaps.length > 128) gaps.shift();
    }
    gaps.at(-1).skipped = skipped;
  }
  function forward(pcm, send) {
    sent += pcm.length;
    send(pcm);
  }
  function append(pcm, send) {
    const silent = !pcm.some(byte => byte !== 0);
    let keep = true;
    quiet += pcm.length;
    if (!silent && !quietHiss(pcm)) {
      for (const part of lead) forward(part, send);
      lead.length = buffered = quiet = heartbeat = 0;
    } else if (quiet > tail) {
      if (heartbeat > 0) {
        heartbeat -= pcm.length;
        quiet = tail;
      } else {
        keep = false;
        if (quiet >= tail + 1900 * bytesPerMs) {
          quiet = tail;
          heartbeat = 100 * bytesPerMs;
        }
      }
      // Even during a heartbeat, play from the front of the queue so
      // an onset always gets the most recent samples, in original order.
      if (!silent || lead.length) {
        lead.push(Buffer.from(pcm));
        buffered += pcm.length;
        while (buffered > 120 * bytesPerMs) {
          const part = lead.shift();
          buffered -= part.length;
          if (keep) forward(part, send);
          else skip(part.length);
        }
        return;
      }
    }
    if (keep) forward(pcm, send);
    else skip(pcm.length);
  }
  function original(ms, start = false) {
    // At an omitted interval's boundary an end belongs to the preceding
    // packet, a start to the following one.
    const gap = gaps.findLast(g => start ? g.at <= ms * bytesPerMs : g.at < ms * bytesPerMs);
    return gap ? ms + gap.skipped / bytesPerMs : ms;
  }
  return {append, original, close() { lead.length = buffered = 0; }};
}

/**
 * Same 16 kHz microphone clock. Sentence ASR determines the language. The
 * live recognizer's second pass can rescue missing sentences for voice only.
 * A partial can warm a draft, never supply words for a completed turn.
 */
export function multilingualAsr(options, create = o => new VolcAsrStream(o)) {
  const {onResult, onDiscard, onLateSentence, onPreviewUnavailable, onPreviewEnd, ...common} = options;
  const endWindowMs = Math.max(300, common.endWindowMs ?? 400);
  const clock = microphoneClock(endWindowMs);
  function deliver(u, recognition) {
    const line = {text:u.text, definite:u.definite, additions:u.additions,
      start_time:clock.original(u.start_time ?? 0, true), end_time:clock.original(u.end_time)};
    onResult({body:{result:{utterances:[line]}}, recognition});
  }
  let closed = false, previewReady = false, previewLost = false;
  const boundaries = new Map();
  // The service can acknowledge more audio before sending a delayed final.
  // Observe duplicate endpoints without holding words, timers or audio, or
  // letting a late sentence start another response.
  const recoveryTimes = new Map();
  function measureLate(event) {
    if (!recoveryTimes.size) return;
    for (const u of event.body?.result?.utterances ?? []) {
      if (u.definite !== true || !Number.isFinite(u.end_time)) continue;
      for (const [end,at] of recoveryTimes) {
        if (Math.abs(u.end_time-end)>ALIGN_MS) continue;
        recoveryTimes.delete(end);
        const language=u.additions?.language;
        const kind=!u.text?.trim() ? 'empty' : LANGUAGES.has(language) ? 'foreign' :
          ['zh-CN','yue-CN','en-US'].includes(language) ? 'bilingual' : 'unknown';
        onLateSentence({kind,lateMs:Math.round(performance.now()-at)});
        break;
      }
    }
  }
  let pending, rescue, acknowledged = -1, recoveredThrough = -1;
  function clearRescue() {
    clearTimeout(rescue?.timer);
    rescue = null;
  }
  // Live ASR sometimes supplies only a final (notably on foreign audio).
  // Keep it for split detection if a sentence later spans both intervals.
  // It cannot veto a new, independent preview and final a full pause later.
  function isolated(end, native) {
    if (boundaries.get(end) !== native) return false;
    const from = Math.min(provisionalStart, native.start);
    for (const [other, line] of boundaries) {
      if (other !== end && !(line.unpaired && from >= other + endWindowMs)) return false;
    }
    return true;
  }
  // In auto-language mode the provider can acknowledge every audio packet
  // across a pause without returning the sentence at all. Its next sentence
  // starts at the skipped boundary. Never make normal turns wait for this.
  function recover(reason) {
    if (!rescue || closed || pending) return;
    const {end, native, at} = rescue;
    if (reason === 'passed' && acknowledged < end + RECOVERY_MARGIN_MS) return;
    clearRescue();
    if (end <= through + ALIGN_MS || native.start < through - ALIGN_MS ||
        !isolated(end, native) ||
        provisionalEnd < native.start || provisionalEnd > end + ALIGN_MS) return;
    boundaries.clear();
    through = end;
    clearTimeout(expiry);
    provisionalEnd = -1;
    if (onLateSentence) {
      recoveryTimes.set(end,performance.now());
      if (recoveryTimes.size>8) recoveryTimes.delete(recoveryTimes.keys().next().value);
    }
    recovered(end, native, at, reason);
  }
  function recovered(end, native, at, reason) {
    // Ignore a late copy (the two clocks can differ by a few ms).
    recoveredThrough = end + ALIGN_MS;
    const additions = DIALECTS.has(native.lid) ? {language:'zh-CN', lid_lang:native.lid} : undefined;
    deliver({text:native.text, start_time:native.start, end_time:end, definite:true, additions},
      {corrected:true, recovered:reason, waitMs:Math.round(performance.now()-at)});
  }
  // Either result can win the race. Hold at most one confirmed Chinese
  // sentence, only while the live recognizer is working on this interval.
  // A following utterance, stream failure or expiry releases it immediately.
  function commit(native) {
    if (!pending) return;
    const {line, timer, at, previous, conflict} = pending;
    pending = null;
    clearTimeout(timer);
    let {text, additions} = line;
    if (!text?.trim()) {
      if (native && native.start >= previous - ALIGN_MS) return recovered(line.end_time,native,at,'empty');
      return onDiscard?.('empty');
    }
    let corrected = false;
    if (conflict && native && hanOnly(native.text) && native.start >= previous - ALIGN_MS) {
      additions = {...additions, language:'zh-CN'};
    }
    if (native && native.start >= previous - ALIGN_MS && canCorrect(additions)) {
      if ((!additions.lid_lang || additions.lid_lang === 'others') && DIALECTS.has(native.lid)) {
        additions = {...additions, lid_lang:native.lid};
      }
      if (canCorrect(additions)) {
        text = native.text;
        corrected = true;
      }
    }
    // Written Chinese is not a dialect decision. Distinguish an absent
    // acoustic label from explicit Mandarin, English or another language.
    const dialectMissing = corrected && !conflict && additions?.language === 'zh-CN' && !additions.lid_lang;
    deliver({...line, text, additions}, {corrected, ...(dialectMissing ? {dialectMissing} : {}),
      ...(conflict ? {recovered:'conflict'} : {}),
      waitMs:Math.round(performance.now()-at)});
  }
  function confirm(line) {
    if (line.end_time <= Math.max(through, recoveredThrough)) return;
    commit();
    // A delayed sentence for an earlier interval must not retire the
    // caller's next preview, its expiry timer or its pending second pass.
    const earlier = provisionalEnd >= 0 && provisionalStart >= line.end_time + endWindowMs;
    if (!earlier) clearRescue();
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
    const inProgress = !earlier && provisionalEnd > previous && provisionalEnd <= through + ALIGN_MS;
    const remaining = inProgress ? Math.abs(through - provisionalEnd) : Infinity;
    if (!earlier) {
      clearTimeout(expiry);
      provisionalEnd = -1;
    }
    const empty = !line.text?.trim();
    if (empty && earlier) return;
    if (empty && line.additions?.language && !canCorrect(line.additions)) return onDiscard?.('empty');
    const conflict = !empty && conflictingLanguage(line);
    pending = {line, previous, conflict, at:performance.now()};
    if (split || (!empty && !conflict && !canCorrect(line.additions)) || !previewReady || previewLost) return commit();
    if (match || !inProgress || boundaries.size) return commit(match);
    // Near the same sentence end, corrections with no language ID
    // sometimes arrived just beyond the 350 ms window.
    let limit = DIALECT_CORRECTION_MS;
    if (conflict) {
      // A sentence after a long pause had no specific language
      // ID. When both recognizers already agree on the endpoint, give
      // the correction its usual window. Either result remains speech only.
      limit = line.additions.lid_lang === 'others' && remaining <= ALIGN_MS
        ? CORRECTION_MS : PACKET_MS;
    } else if (line.additions?.lid_lang === 'speech_mand') limit = CORRECTION_MS;
    else if (!empty && remaining <= PACKET_MS) {
      // A dialect correction arrived 499 ms after the sentence result.
      // Only a confirmed, correctable dialect with an aligned live preview
      // gets a fifth packet. Arrival, new input or a fault ends the wait.
      limit = (DIALECTS.has(line.additions?.lid_lang) ? 5 : 4) * PACKET_MS;
    }
    pending.timer = setTimeout(() => commit(), limit);
    pending.timer.unref?.();
  }
  let queued = [], bytes = 0, through = -1, provisionalStart = -1, provisionalEnd = -1, expiry;
  function discardLater() {
    if (provisionalEnd < 0 || closed) return;
    clearTimeout(expiry);
    // A noise-only partial may have no corresponding multilingual final.
    expiry = setTimeout(() => {
      // A late second pass has its own bounded wait for the other socket.
      // Do not retire that turn on the older partial's clock.
      if (rescue) return;
      boundaries.clear();
      provisionalEnd = -1;
      onDiscard?.('missing');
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
            if (boundaries.has(end)) continue;
            const native = {start:u.start_time ?? 0, text:u.text, lid:u.additions?.lid_lang, unpaired:provisionalEnd < 0};
            boundaries.set(end, native);
            if (boundaries.size > 8) boundaries.delete(boundaries.keys().next().value);
            if (provisionalEnd >= 0 && end > provisionalEnd) onPreviewEnd?.(u.text, clock.original(end));
            clearRescue();
            if (Number.isFinite(native.start) && native.start >= 0 && native.start >= through - ALIGN_MS &&
                end > native.start && provisionalEnd >= native.start && provisionalEnd <= end + ALIGN_MS &&
                isolated(end, native)) {
              // A stalled transport may not provide audio_info. Give a late
              // foreign final priority without holding the caller indefinitely.
              rescue = {end, native, at:performance.now()};
              rescue.timer = setTimeout(() => recover('timeout'), RECOVERY_TIMEOUT_MS);
              rescue.timer.unref?.();
            }
          }
          continue;
        }
        if (!u.text?.trim() || end < provisionalEnd) continue;
        if (rescue && end > rescue.end + ALIGN_MS) {
          clearRescue();
        }
        const start = Number.isFinite(u.start_time) && u.start_time <= end ? u.start_time : 0;
        provisionalStart = provisionalEnd < 0 ? start : Math.min(provisionalStart, start);
        provisionalEnd = end;
        discardLater();
        deliver({text:u.text, start_time:u.start_time, end_time:end});
      }
      // A split native packet must never commit its first fragment alone.
      recover('passed');
    }});
  const final = create({...common, endWindowMs, multilingual: true,
    onResult(event) {
      if (closed) return;
      measureLate(event);
      for (const u of sentences(event, through)) confirm(u);
      // Always process all words in this packet before advancing its clock.
      const duration = event.body?.audio_info?.duration;
      if (Number.isSafeInteger(duration) && duration > acknowledged) {
        acknowledged = duration;
        recover('passed');
      }
    }});
  function send(pcm) {
    if (closed) return;
    final.append(pcm);
    if (previewLost) return;
    if (previewReady) preview.append(pcm);
    // Give both VADs the very same frame zero. One second of 16 kHz PCM
    // bounds initialization backlog. A slow helper never stalls the main ASR.
    else if ((bytes += pcm.length) <= 32000) queued.push(Buffer.from(pcm));
    else losePreview();
  }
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
      if (!closed && pcm.length) clock.append(pcm, send);
    },
    close() {
      if (closed) return;
      closed = true;
      clock.close();
      recoveryTimes.clear();
      queued = [];
      clearTimeout(expiry);
      clearRescue();
      clearTimeout(pending?.timer);
      pending = null;
      preview.close();
      final.close();
    },
  };
}
