// The classroom (V Voice, teaching edition). Before the class, the lesson's cover: its pictures, its chapters, and
// the button that dials. In class the call page itself is the classroom (call-ui.jsx): the lesson's screen is the
// page, the conversation of both sides runs under it, and this file adds only the thin lesson bar at the top (where
// the lesson is, the explain / silent switch, the screen steps). The lesson is a goal of the call: what to do with
// what the caller says is V's to decide, so there is no button to go on.
import React, {useMemo, useRef} from 'react';

/** Pictures for a lesson in a call: found once (the lesson's own, or looked up) and kept for the call. */
export function useLessonPhotos(voiceSessionId) {
  const cache = useRef(new Map());
  return useMemo(() => Object.assign(query => {
    if (typeof query !== 'string' || !query || !voiceSessionId) return Promise.resolve(null);
    if (!cache.current.has(query)) {
      const url = new URL(`api/teach/image?voiceSessionId=${encodeURIComponent(voiceSessionId)}&q=${encodeURIComponent(query)}`, document.baseURI);
      cache.current.set(query, fetch(url).then(async response => response.ok ? URL.createObjectURL(await response.blob()) : null).catch(() => null));
    }
    return cache.current.get(query);
  }, {version: () => 0, missing: () => false}), [voiceSessionId]);
}

/** The first picture a screen names (an item's img, a column's or a node's, or a photo), for its chapter card. */
function screenPicture(screen) {
  for (const block of screen?.blocks ?? []) {
    if (block.t === 'photo' && block.query) return block.query;
    for (const part of [...(block.items ?? []), ...(block.cols ?? []), ...(block.nodes ?? []), ...(block.sides ?? [])]) if (part?.img) return part.img;
  }
  return '';
}

const PHASE_TEXT = {
  rewriting: '正在改这一页…', answering: '在回答', talking: '在聊', prompting: '在提问', listening: '等你回答',
  replying: '在回应', silent: '静音 · 老师在讲', done: '讲完了',
};

export function LessonHome({state, actions}) {
  const meta = state.lesson;
  const lesson = meta?.data;
  if (!lesson) return <main className="lh"><div className="lh-loading"><span>V 课堂</span><p>正在打开课件…</p></div></main>;
  const picture = query => query ? new URL(`api/lesson/${encodeURIComponent(lesson.id)}/image?q=${encodeURIComponent(query)}&k=${encodeURIComponent(meta.key ?? '')}`, document.baseURI).href : '';
  const dialing = state.call === 'dialing';
  // The cover: the lesson's own picture, then the pictures of its first screens, three on the desk.
  const pictures = [...new Set([lesson.cover, ...lesson.screens.map(screenPicture)].filter(Boolean))].slice(0, 3);
  return (
    <main className="lh">
      <section className="lh-hero">
        <div className="lh-words">
          <p className="lh-eyebrow"><i aria-hidden="true" />V 课堂</p>
          <h1>{lesson.title}</h1>
          {lesson.subtitle && <p className="lh-sub">{lesson.subtitle}</p>}
          <p className="lh-meta">{[lesson.audience, `约 ${lesson.minutes} 分钟`, `${lesson.screens.length} 屏`].filter(Boolean).map(part => <span key={part}>{part}</span>)}</p>
          <div className="lh-actions">
            <button className="lh-start" type="button" disabled={state.dial.disabled || dialing} onClick={actions.dial}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4l10 6-10 6z" /></svg>
              {dialing ? '正在连接…' : state.dial.disabled ? '正在准备…' : '开始上课'}
            </button>
            <a className="lh-preview" href={new URL(`lesson/${lesson.id}?k=${encodeURIComponent(meta.key ?? '')}`, document.baseURI).href} target="_blank" rel="noopener">先看课件</a>
          </div>
          <p className="lh-hint">上课时随时可以打断 V：问问题、让它多给你看点什么，它会当场把这一页改给你看。</p>
          {state.message && state.message.tone === 'error' && <p className="lh-error" role="alert">{state.message.text}</p>}
        </div>
        <div className="lh-desk" aria-hidden="true">
          {pictures.map((query, at) => <figure key={query} className="lh-print" data-at={at}><img src={picture(query)} alt="" onError={event => { event.currentTarget.closest('figure')?.remove(); }} /><figcaption>{query}</figcaption></figure>)}
        </div>
      </section>
      <section className="lh-chapters" aria-label="这堂课的内容">
        <h2>这堂课会讲</h2>
        <ol>
          {lesson.screens.map((screen, index) => {
            const query = screenPicture(screen);
            return (
              <li key={screen.id}>
                <span className="lh-thumb">{query ? <img src={picture(query)} alt="" loading="lazy" onError={event => { event.currentTarget.remove(); }} /> : null}<b>{index + 1}</b></span>
                <span className="lh-name">{screen.title}</span>
              </li>
            );
          })}
        </ol>
      </section>
    </main>
  );
}

/** The lesson bar of a call in class: where the lesson is, what V is doing with it, explain / silent, and the steps. */
export function LessonBar({state, actions}) {
  const t = state.lessonState;
  if (!t) return null;
  const index = t.screenIndex ?? 0, total = t.screenCount ?? t.titles?.length ?? 0;
  const mode = t.mode ?? 'explain', phase = t.phase ?? 'idle';
  const go = at => { if (total) actions.lessonGoto(Math.max(0, Math.min(total - 1, at))); };
  return (
    <div className="lesson-bar" data-phase={phase}>
      <span className="lesson-bar-where" title={t.title}>
        <b>{index + 1}<small>/{total}</small></b>
        <span>{t.titles?.[index] ?? ''}</span>
      </span>
      {PHASE_TEXT[phase] && <span className="lesson-bar-phase" role="status">{PHASE_TEXT[phase]}</span>}
      <span className="lesson-bar-steps">
        <button type="button" onClick={() => go(index - 1)} disabled={index <= 0} aria-label="上一屏">‹</button>
        <button type="button" onClick={() => go(index + 1)} disabled={index >= total - 1} aria-label="下一屏">›</button>
      </span>
      <button type="button" className="lesson-bar-mode" role="switch" aria-checked={mode === 'explain'} onClick={() => actions.lessonMode(mode === 'explain' ? 'silent' : 'explain')}
        aria-label={mode === 'explain' ? '当前：V 讲解。点一下切到静音模式（老师来讲）' : '当前：静音模式。点一下切回 V 讲解'}>
        <span data-on={mode === 'explain'}>讲解</span><span data-on={mode === 'silent'}>静音</span>
      </button>
    </div>
  );
}
