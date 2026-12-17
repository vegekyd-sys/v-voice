import {VolcAsrStream} from '../volc-speaker/volc-asr.mjs';

// ASR sometimes transcribes a dialect as standard written Chinese. Give Ultra the
// acoustic evidence, never append it to the transcript or choose its reply for it.
const DIALECTS = new Map([
  ['speech_dia_cant', '粤语'], ['speech_dia_wuu', '吴语（含上海话）'],
  ['speech_dia_nan', '闽南语'], ['speech_dia_xina', '西南官话（含四川话）'],
  ['speech_dia_zgyu', '中原官话'],
]);
// On matching Chinese intervals the realtime recognizer preserves more
// regional words and place names. Cantonese is better on sentence ASR.
const NATIVE_WORDING = new Set(['others','speech_dia_wuu','speech_dia_xina','speech_dia_zgyu']);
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
 * multilingual service fails. Never hold up the call waiting for the helper.
 */
export function multilingualAsr(options, create = o => new VolcAsrStream(o)) {
  const {onResult, onDiscard, onPreviewUnavailable, onPreviewEnd, ...common} = options;
  const endWindowMs = Math.max(300, common.endWindowMs ?? 400);
  const clock = microphoneClock(endWindowMs);
  function deliver(u) {
    const line = {text:u.text, definite:u.definite, additions:u.additions,
      start_time:clock.original(u.start_time ?? 0, true), end_time:clock.original(u.end_time)};
    onResult({body:{result:{utterances:[line]}}});
  }
  let closed = false, previewReady = false, previewLost = false;
  const boundaries = new Map();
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
    queued = [];
    discardLater();
    onPreviewUnavailable?.();
    preview.close();
  }
  const preview = create({...common, endWindowMs, nonstream: false, languageId: true,
    onError: losePreview, onClose: losePreview,
    onResult(event) {
      if (closed || !previewReady || previewLost) return;
      for (const u of event.body?.result?.utterances ?? []) {
        const end = u.end_time;
        // The two recognizers round the same boundary a few milliseconds apart.
        if (!Number.isFinite(end) || end <= through + 20) continue;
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
      for (const u of sentences(event, through)) {
        if (u.end_time <= through) continue;
        // Automatic language ASR can turn Shanghainese into unrelated Mandarin.
        // Only confirmed Chinese on the same VAD interval can use the native
        // recognizer's wording. Never wait for it or infer an unknown dialect.
        const previous = Math.max(through, u.start_time ?? 0);
        through = u.end_time;
        let text = u.text, additions = u.additions, split = false;
        for (const [end, live] of boundaries) {
          if (end > through + 20) continue;
          boundaries.delete(end);
          if (end < through - 20) { if (end > previous + 20) split = true; continue; }
          if (split || live.start < previous - 20 || additions?.language !== 'zh-CN') continue;
          const unknown = !additions.lid_lang || additions.lid_lang === 'others';
          if (unknown && DIALECTS.has(live.lid)) additions = {...additions, lid_lang:live.lid};
          if (!additions.lid_lang || NATIVE_WORDING.has(additions.lid_lang)) text = live.text;
        }
        clearTimeout(expiry);
        expiry = null;
        provisionalEnd = -1;
        if (!u.text?.trim()) { onDiscard?.(); continue; }
        deliver({...u, text, additions});
      }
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
      preview.close();
      final.close();
    },
  };
}
