import {VolcAsrStream} from '../volc-speaker/volc-asr.mjs';

// ASR sometimes transcribes a dialect as standard written Chinese. Give Ultra the
// acoustic evidence, never append it to the transcript or choose its reply for it.
const DIALECTS = new Map([
  ['speech_dia_cant', '粤语'], ['speech_dia_wuu', '吴语（含上海话）'],
  ['speech_dia_nan', '闽南语'], ['speech_dia_xina', '西南官话（含四川话）'],
  ['speech_dia_zgyu', '中原官话（含陕西话）'],
]);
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
          }
          continue;
        }
        if (!u.text?.trim() || end < provisionalEnd) continue;
        provisionalEnd = end;
        discardLater();
        onResult({body: {result: {utterances: [{text: u.text, start_time: u.start_time ?? 0, end_time: end}]}}});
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
          // Sentence ASR retains Cantonese wording better. Native live ASR
          // preserves dialect words even when LID is absent after long pauses.
          if (!additions.lid_lang || ['others','speech_dia_wuu','speech_dia_xina'].includes(additions.lid_lang)) text = live.text;
        }
        clearTimeout(expiry);
        expiry = null;
        provisionalEnd = -1;
        if (!u.text?.trim()) { onDiscard?.(); continue; }
        onResult({body: {result: {utterances: [{...u, text, additions}]}}});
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
      if (closed) return;
      final.append(pcm);
      if (previewLost || !pcm.length) return;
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
