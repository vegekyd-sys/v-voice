import {VolcAsrStream} from '../volc-speaker/volc-asr.mjs';

// ASR sometimes transcribes a dialect as standard written Chinese. Give Ultra the
// acoustic evidence, never append it to the transcript or choose its reply for it.
const DIALECTS = new Map([
  ['speech_dia_cant', '粤语'], ['speech_dia_wuu', '吴语（含上海话）'],
  ['speech_dia_nan', '闽南语'], ['speech_dia_xina', '西南官话（含四川话）'],
  ['speech_dia_zgyu', '中原官话（含陕西话）'],
]);
const LANGUAGES = new Set('ja-JP ko-KR fr-FR es-MX pt-BR de-DE id-ID fil-PH ms-MY th-TH ar-SA it-IT bn-BD el-GR nl-NL ru-RU tr-TR vi-VN pl-PL ro-RO ne-NP uk-UA'.split(' '));

export function speechLanguage({language, lid_lang} = {}) {
  if (language === 'yue-CN') return '粤语';
  // lid_lang is unreliable for foreign speech (e.g. Korean tagged as Minnan).
  if (language === 'zh-CN') return DIALECTS.get(lid_lang);
  return LANGUAGES.has(language) ? language : undefined;
}

/**
 * Same 16 kHz mic clock, two different jobs. Only sentence ASR commits turns.
 * The fast zh/en recognizer can invent a completely different command for
 * foreign audio. Its partials can warm a draft, never finalize it, even if the
 * multilingual service fails. Never hold up the call waiting for the helper.
 */
export function multilingualAsr(options, create = o => new VolcAsrStream(o)) {
  const {onResult, onDiscard, onPreviewUnavailable, ...common} = options;
  const endWindowMs = Math.max(300, common.endWindowMs ?? 400);
  let closed = false, previewReady = false, previewLost = false;
  const boundaries = new Map();
  let bytes = 0, offset = 0, through = -1, provisionalEnd = -1, expiry;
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
    discardLater();
    onPreviewUnavailable?.();
    preview.close();
  }
  const preview = create({...common, endWindowMs, nonstream: false,
    onError: losePreview, onClose: losePreview,
    onResult(event) {
      if (closed || !previewReady || previewLost) return;
      for (const u of event.body?.result?.utterances ?? []) {
        const end = u.end_time + offset;
        // The two recognizers round the same boundary a few milliseconds apart.
        if (!Number.isFinite(end) || end <= through + 20) continue;
        if (u.definite === true) {
          if (u.text?.trim()) {
            boundaries.set(end, {start: (u.start_time ?? 0) + offset, text: u.text});
            if (boundaries.size > 8) boundaries.delete(boundaries.keys().next().value);
          }
          if (end >= provisionalEnd && !expiry) discardLater();
          continue;
        }
        if (!u.text?.trim() || end < provisionalEnd) continue;
        provisionalEnd = end;
        clearTimeout(expiry);
        expiry = null;
        onResult({body: {result: {utterances: [{text: u.text, start_time: (u.start_time ?? 0) + offset, end_time: end}]}}});
      }
    }});
  const final = create({...common, endWindowMs, multilingual: true,
    onResult(event) {
      if (closed) return;
      for (const u of event.body?.result?.utterances ?? []) {
        if (u.definite !== true || !Number.isFinite(u.end_time) || u.end_time <= through) continue;
        // Automatic language ASR can turn Shanghainese into unrelated Mandarin.
        // Only a confirmed Chinese dialect may use the live recognizer's native
        // wording, and only for this same VAD interval. Never wait for it.
        const previous = through;
        through = u.end_time;
        let text = u.text;
        const dialect = u.additions?.language === 'yue-CN' ||
          (u.additions?.language === 'zh-CN' && DIALECTS.has(u.additions.lid_lang));
        for (const [end, live] of boundaries) {
          if (end > through + 20) continue;
          boundaries.delete(end);
          if (dialect && end >= through - 20 && live.start >= previous - 20 && u.text?.trim()) text = live.text;
        }
        clearTimeout(expiry);
        expiry = null;
        provisionalEnd = -1;
        if (!u.text?.trim()) { onDiscard?.(); continue; }
        onResult({body: {result: {utterances: [{...u, text}]}}});
      }
    }});
  return {
    async connect() {
      preview.connect().then(() => {
        if (closed || previewLost) return;
        offset = bytes / 32;
        previewReady = true;
      }, losePreview);
      try { await final.connect(); }
      catch (error) { this.close(); throw error; }
    },
    append(pcm) {
      if (closed) return;
      bytes += pcm.length;
      final.append(pcm);
      if (previewReady && !previewLost) preview.append(pcm);
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(expiry);
      preview.close();
      final.close();
    },
  };
}
