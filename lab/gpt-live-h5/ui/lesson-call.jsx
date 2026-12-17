// The classroom (V Voice, teaching edition). Before the class, the lesson's cover: its pictures, its chapters, who
// teaches, and the button that dials. In class the call page itself is the classroom (call-ui.jsx): the lesson's screens
// are the board's own pages (its dots), the conversation of both sides runs under it, and this file adds who teaches.
// 「V 来讲」: the lesson is a goal of the call, V takes it screen by screen and decides what to do with what the caller
// says. 「我来讲」: the teacher clicks through it like slides, and V answers only when the microphone is opened to it.
import React, {useEffect} from 'react';

/** Who teaches: the same two choices on the cover and in class. */
export const LESSON_MODES = [
  {mode: 'explain', name: 'V 来讲', note: 'V 讲给孩子听，点开麦克风就能插话'},
  {mode: 'silent', name: '我来讲', note: '像放 PPT，点一下走一步；开麦就能问 V'},
];
const MODE_ICONS = {
  explain: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l2.2 4.6 5 .7-3.6 3.5.9 5L12 14.4 7.5 16.8l.9-5L4.8 8.3l5-.7z" /></svg>,
  silent: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="11" rx="1.6" /><path d="M12 16v4M8.5 20h7M10.5 8.5l3.5 2-3.5 2z" /></svg>,
};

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
  const picture = query => query ? new URL(`api/lesson/${encodeURIComponent(lesson.id)}/image?edition=live&q=${encodeURIComponent(query)}&k=${encodeURIComponent(meta.key ?? '')}`, document.baseURI).href : '';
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
          <div className="lh-who" role="radiogroup" aria-label="谁来讲这堂课">
            {LESSON_MODES.map(({mode, name, note}) => (
              <button key={mode} type="button" role="radio" aria-checked={(state.lessonPick ?? 'explain') === mode} onClick={() => actions.lessonPick(mode)}>
                {MODE_ICONS[mode]}<span><b>{name}</b><small>{note}</small></span>
              </button>
            ))}
          </div>
          <div className="lh-actions">
            <button className="lh-start" type="button" disabled={state.dial.disabled || dialing} onClick={actions.dial}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4l10 6-10 6z" /></svg>
              {dialing ? '正在连接…' : state.dial.disabled ? '正在准备…' : '开始上课'}
            </button>
            <a className="lh-preview" href={new URL(!meta.key ? `lesson/${lesson.id}` : `lesson/${lesson.id}?k=${encodeURIComponent(meta.key ?? '')}`, document.baseURI).href} target="_blank" rel="noopener">先看课件</a>
          </div>
          <p className="lh-hint">{(state.lessonPick ?? 'explain') === 'silent' ? '点画板（或按 → 空格）走下一步，← 退一步。想让 V 帮忙，就打开麦克风问它，它知道你讲到了哪。' : '讲解时默认静音，点开麦克风就能打断 V：问问题、让它多给你看点什么，它会像平常一样回答，画板翻到新的一页给你看。'}</p>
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
 * In class, who teaches (the cover's two choices, switchable at any point: the class stays on the screen and the line it
 * had got to). In 「我来讲」 the board is the slides: a click on it (or →, space; ← back) is one step.
 */
export function LessonMode({state, actions}) {
  const mode = state.lessonState?.mode ?? 'explain';
  useEffect(() => {
    if (mode !== 'silent') return undefined;
    const typing = target => target?.closest?.('input, textarea, select, [contenteditable="true"]');
    const key = event => {
      if (event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
      const dir = ['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp', 'PageUp'].includes(event.key) ? -1 : 0;
      if (!dir || (event.key === 'Enter' || event.key === ' ') && event.target?.closest?.('button, a, [role="button"]')) return;
      event.preventDefault(); actions.lessonStep(dir);
    };
    const click = event => {
      const target = event.target;
      if (!target?.closest?.('.board') || target.closest('button, a, input, textarea, [role="button"], [role="tab"], [data-enlarge]')) return;
      actions.lessonStep(1);
    };
    window.addEventListener('keydown', key);
    document.addEventListener('click', click);
    return () => { window.removeEventListener('keydown', key); document.removeEventListener('click', click); };
  }, [mode, actions]);
  const lesson = state.lessonState, len = lesson?.screen?.say?.length ?? 0;
  return (
    <div className="lesson-mode" role="radiogroup" aria-label="谁来讲这堂课" data-mode={mode}>
      {mode === 'silent' && lesson && (
        <div className="lesson-steps">
          <button type="button" aria-label="上一步" onClick={() => actions.lessonStep(-1)}>‹</button>
          <span>{lesson.screenIndex + 1}/{lesson.screenCount} 屏 · {Math.min(lesson.shown ?? 0, len)}/{len}</span>
          <button type="button" aria-label="下一步" onClick={() => actions.lessonStep(1)}>›</button>
        </div>
      )}
      {LESSON_MODES.map(({mode: value, name, note}) => (
        <button key={value} type="button" role="radio" aria-checked={mode === value} onClick={() => mode !== value && actions.lessonMode(value)}>
          {MODE_ICONS[value]}
          <span><b>{name}</b><small>{note}</small></span>
        </button>
      ))}
    </div>
  );
}
