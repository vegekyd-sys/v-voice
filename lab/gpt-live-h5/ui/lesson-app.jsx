// The lesson preview: one lesson, screen by screen, drawn by the call's own board (board.jsx), so what is shown here
// is what V Voice shows when it teaches the lesson. Beside it, the script of the screen; the rehearsal (预演) says it
// line by line in V's voice and the page follows the voice. The lesson is changed only by talking to V (in the chat
// or on a call), never here: the page follows every change.
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Board} from './board.jsx';
import {spokenProgress} from '../board-scene.mjs';
import {pageEdits, screenScene, screenScript} from '../lesson-scene.mjs';

const boot = JSON.parse(document.getElementById('lesson-boot')?.textContent || '{}');
const api = (path, init) => fetch(new URL(`api/lesson/${boot.id}${path}${path.includes('?') ? '&' : '?'}k=${encodeURIComponent(boot.key)}`, document.baseURI), init);
const CHARS_PER_SECOND = 5.2;
// One line in V's voice: an <audio> per line (its words in the address, so an edited line is fetched anew), kept for
// the visit so the next line is already loaded when the one before it ends.
const lineHash = text => { let hash = 5381; for (const char of text) hash = (hash * 33 + char.codePointAt(0)) >>> 0; return hash.toString(36); };
const voices = new Map();
function voiceOf(screen, line) {
  const text = screen?.say?.[line];
  if (typeof text !== 'string') return null;
  const key = `${screen.id}:${line}:${lineHash(text)}`;
  if (!voices.has(key)) {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.src = new URL(`api/lesson/${boot.id}/speak?s=${encodeURIComponent(screen.id)}&l=${line}&v=${lineHash(text)}&k=${encodeURIComponent(boot.key)}`, document.baseURI).href;
    voices.set(key, audio);
  }
  return voices.get(key);
}
const COVER = new URLSearchParams(location.search).get('cover') === '1';

function usePhotos(rev) {
  const cache = useMemo(() => new Map(), [rev]);
  useEffect(() => () => {
    for (const pending of cache.values()) void pending.then(url => { if (url) URL.revokeObjectURL(url); });
  }, [cache]);
  return useMemo(() => Object.assign(query => {
    if (typeof query !== 'string' || !query) return Promise.resolve(null);
    if (!cache.has(query)) cache.set(query, api(`/image?rev=${rev}&q=${encodeURIComponent(query)}`).then(async response => response.ok ? URL.createObjectURL(await response.blob()) : null).catch(() => null));
    return cache.get(query);
  }, {version: () => rev, missing: () => false}), [cache, rev]);
}

function App() {
  const [lesson, setLesson] = useState(null);
  const [failed, setFailed] = useState('');
  const [at, setAt] = useState(() => Math.max(0, Number(new URLSearchParams(location.search).get('s') ?? 1) - 1));
  const [line, setLine] = useState(-1); // the sentence being "said" (-1: the whole screen, as written)
  const [playing, setPlaying] = useState(false);
  const [railOpen, setRailOpen] = useState(false);
  const [mute, setMute] = useState(false);
  const previous = useRef(null);
  const [edits, setEdits] = useState({});
  const loadPhoto = usePhotos(lesson?.rev);

  const load = useCallback(async () => {
    const response = await api('');
    if (!response.ok) { setFailed(response.status === 404 ? '这堂课不存在，或者链接已经失效。' : '暂时打不开这堂课。'); return; }
    const next = await response.json();
    setLesson(old => {
      // An edit to the screen being looked at is shown being made: the pieces that changed are marked.
      if (old && old.rev !== next.rev) {
        const changed = next.screens.findIndex((screen, index) => JSON.stringify(screen) !== JSON.stringify(old.screens.find(item => item.id === screen.id) ?? null));
        const here = old.screens[Math.min(at, old.screens.length - 1)]?.id;
        const target = next.screens.findIndex(screen => screen.id === here);
        const look = changed >= 0 && (target < 0 || JSON.stringify(next.screens[target]) === JSON.stringify(old.screens.find(item => item.id === here))) ? changed : Math.max(0, target);
        const before = old.screens.find(item => item.id === next.screens[look]?.id);
        setAt(look); setLine(-1); setPlaying(false);
        setEdits({serial: next.rev, ...pageEdits(before, next.screens[look])});
      }
      return next;
    });
  }, [at]);
  useEffect(() => { void load(); }, []);
  // Live: the page follows every edit (the server says when the lesson's file changed).
  useEffect(() => {
    let stop = false, timer = null, last = -1;
    const tick = async () => {
      try {
        const response = await api('/rev');
        if (response.ok) {
          const {mtime} = await response.json();
          if (last >= 0 && mtime !== last) await load();
          last = mtime;
        }
      } catch {}
      if (!stop) timer = setTimeout(tick, 1500);
    };
    timer = setTimeout(tick, 300);
    return () => { stop = true; clearTimeout(timer); };
  }, [load]);

  const screens = lesson?.screens ?? [];
  const screen = screens[Math.min(at, screens.length - 1)];
  const base = useMemo(() => screen ? screenScene(screen, at + 1) : null, [screen, at]);
  const scene = useMemo(() => base && edits.edits && Object.keys(edits.edits).length ? {...base, edits: edits.edits, rev: base.rev + edits.serial} : base, [base, edits]);
  const script = useMemo(() => screen ? screenScript(screen) : {text: '', starts: []}, [screen]);
  // Playing: the page as it is when the voice has reached the end of sentence `line`.
  const spoken = useMemo(() => {
    if (!scene || line < 0) return null;
    const upto = line + 1 < script.starts.length ? script.starts[line + 1] : Array.from(script.text).length;
    return spokenProgress(scene, script.text, upto);
  }, [scene, line, script]);
  // The rehearsal: each line said in V's voice (the page reaching it as it starts), the next when it ends; at the end
  // of a screen a breath, then the next screen. A line that cannot be heard (no sound, muted) takes its reading time.
  useEffect(() => {
    if (!playing || !screen) return;
    if (line < 0) { const timer = setTimeout(() => setLine(0), 350); return () => clearTimeout(timer); }
    if (line >= screen.say.length) {
      const timer = setTimeout(() => { if (at + 1 < screens.length) { setAt(at + 1); setLine(-1); setEdits({}); } else { setPlaying(false); setLine(-1); } }, 1100);
      return () => clearTimeout(timer);
    }
    let over = false, timer = null;
    const next = () => { if (!over) { over = true; setLine(line + 1); } };
    const silently = () => { clearTimeout(timer); timer = setTimeout(next, Math.max(1600, Array.from(screen.say[line]).length / CHARS_PER_SECOND * 1000)); };
    const audio = mute ? null : voiceOf(screen, line);
    if (audio) {
      audio.onended = next;
      audio.onerror = silently;
      try { audio.currentTime = 0; } catch {}
      audio.play().catch(silently);
    } else silently();
    // The line after this one (or the next screen's first) is loaded while this one is said.
    if (!mute) voiceOf(screen, line + 1) ?? voiceOf(screens[at + 1], 0);
    return () => { over = true; clearTimeout(timer); if (audio) { audio.onended = null; audio.onerror = null; audio.pause(); } };
  }, [playing, line, at, screen, mute]);
  useEffect(() => {
    const key = event => {
      if (event.target.closest?.('input,textarea')) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown') { go(at + 1); event.preventDefault(); }
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') { go(at - 1); event.preventDefault(); }
      if (event.key === ' ') { setPlaying(value => !value); event.preventDefault(); }
      if (event.key === 'Escape') setRailOpen(false);
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  });
  useEffect(() => { if (lesson) { const url = new URL(location.href); url.searchParams.set('s', String(at + 1)); history.replaceState(null, '', url); } }, [at, lesson]);
  const go = index => { if (!screens.length) return; setAt(Math.max(0, Math.min(screens.length - 1, index))); setLine(-1); setPlaying(false); setEdits({}); };
  const rehearse = () => { if (playing) { setPlaying(false); return; } if (line < 0 || line >= screen.say.length) setLine(-1); setPlaying(true); };

  if (failed) return <main className="lp-empty"><p>{failed}</p></main>;
  if (!lesson || !screen) return <main className="lp-empty"><p>正在打开课件…</p></main>;
  // The cover (?cover=1): the lesson's first screen as the board draws it, under its title: the picture on its card.
  if (COVER) return (
    <div className="lp-cover">
      <header><span>V 课件</span><h1>{lesson.title}</h1>{lesson.subtitle && <p>{lesson.subtitle}</p>}</header>
      <div className="lp-board" data-board-grow="1.5"><Board scene={scene} spoken={scene ? spokenProgress(scene, script.text, Array.from(script.text).length) : null} loadPhoto={loadPhoto} onClose={() => {}} /></div>
    </div>
  );
  const status = lesson.status !== 'published' ? {tone: 'draft', text: '草稿'} : lesson.publishedRev === lesson.rev ? {tone: 'live', text: '已发布'} : {tone: 'changed', text: '有修改未发布'};
  return (
    <div className="lp" data-rail={railOpen || undefined}>
      <header className="lp-top">
        <button type="button" className="lp-rail-toggle" aria-expanded={railOpen} aria-controls="lp-rail" onClick={() => setRailOpen(value => !value)}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M3 10h14M3 15h9" /></svg><span>目录</span>
        </button>
        <div className="lp-heading">
          <h1>{lesson.title}</h1>
          <p>{[lesson.audience, lesson.minutes ? `约 ${lesson.minutes} 分钟` : '', `${screens.length} 屏`].filter(Boolean).join(' · ')}</p>
        </div>
        {!boot.key ? <a className="lp-ghost" href="./lessons">全部课程</a> : <span className="lp-status" data-tone={status.tone}>{status.text} · v{lesson.rev}{lesson.publishedRev && lesson.publishedRev !== lesson.rev ? '（上课用 v'+lesson.publishedRev+'）' : ''}</span>}
        <div className="lp-actions">
          {boot.playUrl && lesson.status === 'published' && <a className="lp-ghost" href={!boot.key ? boot.playUrl : `${boot.playUrl}${boot.playUrl.includes("?") ? "&" : "?"}k=${encodeURIComponent(boot.key ?? "")}`} target="_blank" rel="noopener">在 V Voice 里讲</a>}
          {boot.key && <Publish lesson={lesson} onDone={load} />}
        </div>
      </header>
      <div className="lp-scrim" hidden={!railOpen} onClick={() => setRailOpen(false)} />
      <nav className="lp-rail" id="lp-rail" aria-label="课件目录" hidden={!railOpen}>
        <p className="lp-rail-head">目录 <small>{screens.length} 屏</small></p>
        {screens.map((item, index) => (
          <button type="button" key={item.id} aria-current={index === at ? 'page' : undefined} onClick={() => { go(index); setRailOpen(false); }}>
            <b>{index + 1}</b><span>{item.title}</span>
          </button>
        ))}
      </nav>
      <main className="lp-stage">
        <div className="lp-board" data-board-grow="1.7">
          <Board key={screen.id} scene={scene} spoken={spoken} loadPhoto={loadPhoto} onClose={() => {}} />
        </div>
      </main>
      <aside className="lp-script" aria-label="这一屏的讲稿">
        <div className="lp-script-head">
          <div className="lp-where"><span>第 {at + 1} / {screens.length} 屏</span><h2>{screen.title}</h2></div>
          <div className="lp-pager"><button type="button" onClick={() => go(at - 1)} disabled={at === 0} aria-label="上一屏">‹</button><button type="button" onClick={() => go(at + 1)} disabled={at >= screens.length - 1} aria-label="下一屏">›</button></div>
        </div>
        <div className="lp-play">
          <button type="button" className="lp-play-main" data-on={playing || undefined} onClick={rehearse}>
            {playing ? <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4h3v12H6zM11 4h3v12h-3z" /></svg> : <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4l10 6-10 6z" /></svg>}
            {playing ? '暂停预演' : line >= 0 && line < screen.say.length ? '接着预演' : '预演这一屏'}
          </button>
          <button type="button" className="lp-mute" aria-pressed={mute} aria-label={mute ? '打开声音' : '关掉声音'} onClick={() => setMute(value => !value)}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 8h3l4-3v10l-4-3H3z" />{mute ? <path d="M13 8l4 4m0-4l-4 4" /> : <path d="M13.5 7.5a3.5 3.5 0 0 1 0 5M15.5 5.5a6.5 6.5 0 0 1 0 9" />}</svg>
          </button>
        </div>
        <ol className="lp-lines">
          {screen.say.map((text, index) => <li key={index} data-now={index === line || undefined} data-done={line >= 0 && index < line || undefined}><button type="button" title="从这一句开始预演" onClick={() => { setLine(index); setPlaying(true); }}>{text}</button></li>)}
        </ol>
        <p className="lp-hint">点任意一句，从那里开始听。V 上课时以讲稿为纲现场讲，不逐字念。</p>
        {(screen.goal || screen.ask || screen.misconception) && (
          <dl className="lp-notes">
            {screen.goal && <div><dt>这一屏要讲清</dt><dd>{screen.goal}</dd></div>}
            {screen.ask && <div><dt>V 会问</dt><dd>{screen.ask}</dd></div>}
            {screen.misconception && <div><dt>容易想错</dt><dd>{screen.misconception}</dd></div>}
          </dl>
        )}
        <p className="lp-footnote">要改这堂课，直接跟 V 说（飞书里或者打电话时），这一页会自动跟着变。</p>
      </aside>
    </div>
  );
}

function Publish({lesson, onDone}) {
  const [busy, setBusy] = useState(false);
  const fresh = lesson.status === 'published' && lesson.publishedRev === lesson.rev;
  return <button type="button" className="lp-primary" disabled={busy || fresh} onClick={async () => {
    setBusy(true);
    try { const response = await api('/publish', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({rev: lesson.rev})}); if (!response.ok) alert((await response.json().catch(() => ({}))).error ?? '发布没有成功'); await onDone(); } finally { setBusy(false); }
  }}>{busy ? '发布中…' : fresh ? '已发布' : lesson.status === 'published' ? '发布修改' : '发布'}</button>;
}

createRoot(document.getElementById('lesson-app')).render(<App />);
