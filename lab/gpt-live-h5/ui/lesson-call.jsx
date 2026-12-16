// The classroom (V Voice, teaching edition). Before the class, the lesson's cover: its pictures, its chapters, and
// the button that dials. In class the call page itself is the classroom (call-ui.jsx): the lesson's screens are the
// board's own pages (its dots), the conversation of both sides runs under it, and this file adds only the explain /
// silent switch. The lesson is a goal of the call: V takes it screen by screen and decides what to do with what the
// caller says, so there is no button to go on.
import React from 'react';

const partsOf = block => [...(block.items ?? []), ...(block.cols ?? []), ...(block.nodes ?? []), ...(block.sides ?? [])];
/** The first picture a screen names (an item's img, a column's or a node's, or a photo), for its chapter card. */
function screenPicture(screen) {
  for (const block of screen?.blocks ?? []) {
    if (block.t === 'photo' && block.query) return block.query;
    for (const part of partsOf(block)) if (part?.img) return part.img;
  }
  return '';
}
/** A screen with no picture shows its pieces' emoji on its card instead (a card left blank looked broken, 12-16). */
const screenIcons = screen => (screen?.blocks ?? []).flatMap(block => partsOf(block).map(part => part?.icon).filter(Boolean)).slice(0, 4);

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
          <p className="lh-hint">上课时随时可以打断 V：问问题、让它多给你看点什么，它会像平常一样回答，画板翻到新的一页给你看。</p>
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
            const query = screenPicture(screen), icons = query ? [] : screenIcons(screen);
            // (A chapter is where the class begins when it is tapped.)
            return (
              <li key={screen.id}>
                <button type="button" className="lh-chapter" disabled={state.dial.disabled || dialing} onClick={() => actions.dialLesson(index)} title={`从第 ${index + 1} 屏开始上课`}>
                  <span className="lh-thumb">{query ? <img src={picture(query)} alt="" loading="lazy" onError={event => { event.currentTarget.remove(); }} /> : icons.length ? <span className="lh-icons" aria-hidden="true">{icons.map((icon, at) => <i key={at}>{icon}</i>)}</span> : null}<b>{index + 1}</b><em>从这里开始 ▶</em></span>
                  <span className="lh-name">{screen.title}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </section>
    </main>
  );
}

/**
 * In class, the one thing the call page does not have: who teaches. Two big choices on the page — the teacher talks
 * and V keeps quiet (a class), or V teaches (homework, a lesson at home) — not a small toggle.
 */
export function LessonMode({state, actions}) {
  const mode = state.lessonState?.mode ?? 'explain';
  return (
    <div className="lesson-mode" role="radiogroup" aria-label="谁来讲这堂课">
      <button type="button" role="radio" aria-checked={mode === 'silent'} onClick={() => mode !== 'silent' && actions.lessonMode('silent')}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="7" r="3.2" /><path d="M3.5 19c.6-3.6 2.8-5.5 5.5-5.5s4.9 1.9 5.5 5.5M15 5h6v7h-4" /></svg>
        <span><b>老师来讲</b><small>V 安静听，有人问才答</small></span>
      </button>
      <button type="button" role="radio" aria-checked={mode === 'explain'} onClick={() => mode !== 'explain' && actions.lessonMode('explain')}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l2.2 4.6 5 .7-3.6 3.5.9 5L12 14.4 7.5 16.8l.9-5L4.8 8.3l5-.7z" /></svg>
        <span><b>V 来讲</b><small>像网课，随时可以打断问</small></span>
      </button>
    </div>
  );
}
