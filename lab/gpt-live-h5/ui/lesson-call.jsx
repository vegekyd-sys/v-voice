// The classroom (V Voice, teaching edition): a lesson taught in a call, drawn by the same board as the preview
// (board.jsx), with the big explain / silent switch, the question box (the call's own keyboard steer), and the
// screen rail. The live state comes from the lesson service (SSE): the current screen, whether it is being
// rewritten in place, how far the voice has got, and whether the call is explaining or silent.
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Board} from './board.jsx';
import {spokenProgress} from '../board-scene.mjs';
import {screenScene, screenScript} from '../lesson-scene.mjs';

function useLessonPhotos(voiceSessionId) {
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

const PHASE_TEXT = {
  idle: '准备上课…', narrating: 'V 讲解中', rewriting: 'V 正在改写这一页…', answering: 'V 正在回答',
  silent: '静音模式 · 老师在讲', done: '这堂课讲完了',
  prompting: 'V 在提问', listening: '等你回答…', replying: 'V 在回应', paused: '说「继续」接着上课',
};

export function LessonHome({state, actions}) {
  const meta = state.lesson;
  const lesson = meta?.data;
  if (!lesson) return <main className="lc-home"><div className="lc-home-card"><p className="lc-eyebrow">V 课堂</p><h1>正在打开课件…</h1></div></main>;
  const dialing = state.call === 'dialing';
  return (
    <main className="lc-home">
      <div className="lc-home-card">
        <p className="lc-eyebrow">V 课堂 · 讲解模式</p>
        <h1>{lesson.title}</h1>
        {lesson.subtitle && <p className="lc-sub">{lesson.subtitle}</p>}
        <p className="lc-meta">{[lesson.audience, `约 ${lesson.minutes} 分钟`, `${lesson.screens.length} 屏`].filter(Boolean).join(' · ')}</p>
        <ol className="lc-chapters">
          {lesson.screens.map((screen, index) => <li key={screen.id}><b>{String(index + 1).padStart(2, '0')}</b><span>{screen.title}</span></li>)}
        </ol>
        <div className="lc-home-actions">
          <button className="lc-start" type="button" disabled={state.dial.disabled || dialing} onClick={actions.dial}>
            {dialing ? '正在连接…' : state.dial.disabled ? '正在准备…' : '开始上课'}
          </button>
          <a className="lc-preview-link" href={new URL(`lesson/${lesson.id}?k=${encodeURIComponent(meta.key ?? '')}`, document.baseURI).href} target="_blank" rel="noopener">先看课件预览</a>
        </div>
        {state.message && state.message.tone === 'error' && <p className="lc-error" role="alert">{state.message.text}</p>}
        {state.call !== 'idle' && state.call !== 'dialing' && <p className="lc-hint">可以随时开口打断 V 提问，也可以把问题打在下面；V 会当场改写这一页来回答。</p>}
      </div>
    </main>
  );
}

export function LessonCall({state, actions}) {
  const meta = state.lesson;
  const lesson = meta?.data;
  const t = state.lessonState;
  const index = t?.screenIndex ?? 0;
  const screens = lesson?.screens?.length ? lesson.screens : (t?.titles ?? []).map((title, at) => ({id: 'i' + at, title}));
  const screen = t?.screen ?? screens[index];
  const loadPhoto = useLessonPhotos(state.voiceSessionId ?? '');
  const [question, setQuestion] = useState('');
  const [sentAt, setSentAt] = useState(0);
  const inCall = state.call === 'connected' || state.call === 'ending';

  const base = useMemo(() => screen ? screenScene(screen, index + 1) : null, [screen, index]);
  const scene = useMemo(() => base && t?.edits && Object.keys(t.edits).length ? {...base, edits: t.edits, rev: base.rev + (t.seq ?? 1)} : base, [base, t?.edits, t?.seq]);
  const script = useMemo(() => screen ? screenScript(screen) : {text: '', starts: []}, [screen]);
  const spoken = useMemo(() => {
    if (!scene) return null;
    const reveal = t?.reveal ?? 0;
    const upto = reveal <= 0 ? 0 : reveal >= script.starts.length ? Array.from(script.text).length : script.starts[reveal];
    return spokenProgress(scene, script.text, upto);
  }, [scene, script, t?.reveal]);
  const mode = t?.mode ?? 'explain';
  const phase = t?.phase ?? 'idle';
  const rows = [...(state.transcript.history ?? []), ...(state.transcript.current ?? [])];
  const said = [...rows].reverse().find(row => row.role === 'assistant' && String(row.text ?? '').trim());
  const saidText = String(said?.text ?? '').replace(/[\s\S]{160}$/u, '…$&').trim();
  const caption = phase === 'rewriting' ? '别急，我这就把这一页改给你看。' : phase === 'listening' && t?.prompt ? t.prompt : (phase === 'answering' || phase === 'paused') && t?.edits && screen?.say?.length ? screen.say.join('') : phase === 'paused' ? '还想看什么就直接说；说「继续」，V 接着讲这堂课。' : phase === 'silent' || phase === 'idle' ? '' : saidText;
  const ask = async event => {
    event.preventDefault();
    const text = question.trim();
    if (!text || !inCall) return;
    setQuestion('');
    setSentAt(Date.now());
    await actions.steer(text);
  };
  useEffect(() => { if (t?.askedAt && sentAt && t.askedAt >= sentAt - 1500) setSentAt(0); }, [t?.askedAt]);
  const total = t?.screenCount ?? screens.length;
  const go = step => { if (total) actions.lessonGoto(Math.max(0, Math.min(total - 1, index + step))); };
  return (
    <main className="lc" data-mode={mode} data-phase={phase} data-editing={t?.edits && Object.keys(t.edits).length ? 'true' : undefined}>
      <header className="lc-top">
        <div className="lc-heading">
          <span className="lc-kicker">V 课堂</span>
          <h1>{lesson?.title ?? t?.title ?? ''}</h1>
        </div>
        <div className="lc-phase" data-phase={phase} role="status">
          <span className="lc-phase-dot" aria-hidden="true" />
          {PHASE_TEXT[phase] ?? '上课中'}
        </div>
        <div className="lc-count"><b>{String(index + 1).padStart(2, '0')}</b><span>/ {String(t?.screenCount ?? screens.length).padStart(2, '0')}</span></div>
      </header>
      <section className="lc-stage" aria-label="课件画面">
        <div className="lc-board" data-board-grow="1.7">
          {scene && <Board key={screen?.id} scene={scene} spoken={spoken} loadPhoto={loadPhoto} onClose={() => {}} />}
        </div>
        {caption && <p className="lc-caption" aria-live="polite" data-tone={phase === 'rewriting' ? 'thinking' : phase === 'listening' ? 'listen' : undefined}>{phase === 'listening' && <span className="lc-listen" aria-hidden="true"><i /><i /><i /></span>}{caption}</p>}
      </section>
      <section className="lc-dock">
        <div className="lc-mode">
          <button type="button" className="lc-switch" role="switch" aria-checked={mode === 'explain'} aria-label={mode === 'explain' ? '当前：V 讲解。点一下切到静音模式' : '当前：静音模式。点一下切回讲解'} onClick={() => actions.lessonMode(mode === 'silent' ? 'explain' : 'silent')}>
            <span className="lc-switch-side" data-on={mode === 'explain'}>讲解</span>
            <span className="lc-switch-knob" aria-hidden="true"><i /></span>
            <span className="lc-switch-side" data-on={mode === 'silent'}>静音</span>
          </button>
          <span className="lc-mode-hint">{mode === 'silent' ? '老师来讲，随时可以问 V' : 'V 用 Ultra 讲这一屏'}</span>
        </div>
        {phase === 'paused' && <button type="button" className="lc-go-on" onClick={() => actions.lessonResume()}>继续上课 ›</button>}
        <form className="lc-ask" onSubmit={ask}>
          <label className="sr-only" htmlFor="lcQuestion">问 V 一个问题</label>
          <input id="lcQuestion" value={question} onChange={event => setQuestion(event.target.value)} placeholder="问 V 一个课堂问题…" maxLength={600} autoComplete="off" disabled={!inCall} />
          <button type="submit" disabled={!inCall || !question.trim()}>问 V</button>
        </form>
        <div className="lc-buttons">
          <button type="button" className="lc-round" aria-pressed={state.muted} aria-label={state.muted ? '打开麦克风' : '静音麦克风'} onClick={() => actions.mute()}>
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3" /><path d="M6 10v2a6 6 0 0 0 12 0v-2M12 18v4m-4 0h8" />{state.muted && <path d="m3 3 18 18" />}</svg>
          </button>
          <button type="button" className="lc-round lc-hangup" aria-label="结束上课" onClick={actions.hangup}>
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 11.8c5.1-4.4 12.9-4.4 18 0v3.7l-4.5.5-.7-3.2a12.3 12.3 0 0 0-7.6 0l-.7 3.2-4.5-.5v-3.7Z" /></svg>
          </button>
        </div>
      </section>
      <nav className="lc-rail" aria-label="课件分屏">
        <button type="button" className="lc-step" onClick={() => go(-1)} disabled={index <= 0} aria-label="上一屏">‹</button>
        <ol>
          {screens.map((item, at) => (
            <li key={item.id}>
              <button type="button" aria-current={at === index ? 'step' : undefined} title={item.title} onClick={() => actions.lessonGoto(at)}>
                <b>{at + 1}</b><span>{item.title}</span>
              </button>
            </li>
          ))}
        </ol>
        <button type="button" className="lc-step" onClick={() => go(1)} disabled={index >= (t?.screenCount ?? screens.length) - 1} aria-label="下一屏">›</button>
      </nav>
    </main>
  );
}
