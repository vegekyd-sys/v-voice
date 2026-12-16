// The lesson preview: one lesson, screen by screen, drawn by the call's own board (board.jsx), so what is shown here
// is what V Voice shows when it teaches the lesson. Beside it, the script of the screen and a conversation with V,
// the same conversation as the chat the lesson was made in: V edits the lesson there and the page follows.
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Board} from './board.jsx';
import {spokenProgress} from '../board-scene.mjs';
import {pageEdits, screenScene, screenScript} from '../lesson-scene.mjs';

const boot = JSON.parse(document.getElementById('lesson-boot')?.textContent || '{}');
const api = (path, init) => fetch(new URL(`api/lesson/${boot.id}${path}${path.includes('?') ? '&' : '?'}k=${encodeURIComponent(boot.key)}`, document.baseURI), init);
const CHARS_PER_SECOND = 5.2;
const COVER = new URLSearchParams(location.search).get('cover') === '1';

function usePhotos() {
  const cache = useRef(new Map());
  return useMemo(() => Object.assign(query => {
    if (typeof query !== 'string' || !query) return Promise.resolve(null);
    if (!cache.current.has(query)) cache.current.set(query, api(`/image?q=${encodeURIComponent(query)}`).then(async response => response.ok ? URL.createObjectURL(await response.blob()) : null).catch(() => null));
    return cache.current.get(query);
  }, {version: () => 0, missing: () => false}), []);
}

function App() {
  const [lesson, setLesson] = useState(null);
  const [failed, setFailed] = useState('');
  const [at, setAt] = useState(() => Math.max(0, Number(new URLSearchParams(location.search).get('s') ?? 1) - 1));
  const [line, setLine] = useState(-1); // the sentence being "said" (-1: the whole screen, as written)
  const [playing, setPlaying] = useState(false);
  const [chatOpen, setChatOpen] = useState(() => matchMedia('(min-width: 1100px)').matches);
  const previous = useRef(null);
  const [edits, setEdits] = useState({});
  const loadPhoto = usePhotos();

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
  useEffect(() => {
    if (!playing || !screen) return;
    const now = screen.say[line + 1];
    if (now === undefined) {
      const timer = setTimeout(() => { if (at + 1 < screens.length) { setAt(at + 1); setLine(-1); setEdits({}); } else { setPlaying(false); setLine(-1); } }, 1400);
      return () => clearTimeout(timer);
    }
    const timer = setTimeout(() => setLine(line + 1), line < 0 ? 600 : Math.max(1600, Array.from(screen.say[line]).length / CHARS_PER_SECOND * 1000));
    return () => clearTimeout(timer);
  }, [playing, line, at, screen]);
  useEffect(() => {
    const key = event => {
      if (event.target.closest?.('input,textarea')) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown') { go(at + 1); event.preventDefault(); }
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') { go(at - 1); event.preventDefault(); }
      if (event.key === ' ') { setPlaying(value => !value); event.preventDefault(); }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  });
  useEffect(() => { if (lesson) { const url = new URL(location.href); url.searchParams.set('s', String(at + 1)); history.replaceState(null, '', url); } }, [at, lesson]);
  const go = index => { if (!screens.length) return; setAt(Math.max(0, Math.min(screens.length - 1, index))); setLine(-1); setPlaying(false); setEdits({}); };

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
    <div className="lp" data-chat={chatOpen || undefined}>
      <header className="lp-top">
        <div className="lp-heading">
          <h1>{lesson.title}</h1>
          <p>{[lesson.audience, lesson.minutes ? `约 ${lesson.minutes} 分钟` : '', `${screens.length} 屏`].filter(Boolean).join(' · ')}</p>
        </div>
        <span className="lp-status" data-tone={status.tone}>{status.text}</span>
        <div className="lp-actions">
          <button type="button" className="lp-ghost" onClick={() => { setPlaying(value => !value); if (line >= screen.say.length - 1) setLine(-1); }}>{playing ? '暂停' : '▶ 预演'}</button>
          {boot.playUrl && lesson.status === 'published' && <a className="lp-ghost" href={`${boot.playUrl}${boot.playUrl.includes("?") ? "&" : "?"}k=${encodeURIComponent(boot.key ?? "")}`} target="_blank" rel="noopener">在 V Voice 里讲</a>}
          <Publish lesson={lesson} onDone={load} />
          <button type="button" className="lp-chat-toggle" aria-pressed={chatOpen} onClick={() => setChatOpen(value => !value)}>和 V 改课</button>
        </div>
      </header>
      <nav className="lp-rail" aria-label="课件分屏">
        {screens.map((item, index) => (
          <button type="button" key={item.id} aria-current={index === at ? 'page' : undefined} onClick={() => go(index)}>
            <b>{index + 1}</b><span>{item.title}</span>
          </button>
        ))}
      </nav>
      <main className="lp-stage">
        <div className="lp-board" data-board-grow="1.7">
          <Board key={screen.id} scene={scene} spoken={spoken} loadPhoto={loadPhoto} onClose={() => {}} />
        </div>
        <section className="lp-script" aria-label="这一屏的讲稿">
          <div className="lp-script-head">
            <h2>讲稿 <small>第 {at + 1} 屏 · V 以它为准现场讲，不逐字念</small></h2>
            <div className="lp-pager"><button type="button" onClick={() => go(at - 1)} disabled={at === 0} aria-label="上一屏">‹</button><button type="button" onClick={() => go(at + 1)} disabled={at >= screens.length - 1} aria-label="下一屏">›</button></div>
          </div>
          <ol>
            {screen.say.map((text, index) => <li key={index} data-now={index === line || undefined} data-done={line >= 0 && index < line || undefined}><button type="button" onClick={() => { setPlaying(false); setLine(index); }}>{text}</button></li>)}
          </ol>
          {(screen.goal || screen.ask || screen.misconception) && (
            <dl className="lp-notes">
              {screen.goal && <><dt>这一屏要讲清</dt><dd>{screen.goal}</dd></>}
              {screen.ask && <><dt>提问</dt><dd>{screen.ask}</dd></>}
              {screen.misconception && <><dt>容易想错</dt><dd>{screen.misconception}</dd></>}
            </dl>
          )}
        </section>
      </main>
      {chatOpen && <Chat lesson={lesson} onClose={() => setChatOpen(false)} />}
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

// The conversation with V about this lesson: the chat it was made in (its last turns), and a box to write to V there.
function Chat({lesson, onClose}) {
  const [rows, setRows] = useState([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const list = useRef(null);
  const refresh = useCallback(async () => {
    const response = await api('/chat').catch(() => null);
    if (response?.ok) { const body = await response.json(); setRows(body.messages ?? []); setNote(body.note ?? ''); }
    else if (response?.status === 409) setNote('这堂课没有关联的对话，只能看，不能在这里改。');
  }, []);
  useEffect(() => { void refresh(); const timer = setInterval(refresh, busy ? 2500 : 8000); return () => clearInterval(timer); }, [refresh, busy, lesson.rev]);
  useEffect(() => { list.current?.scrollTo?.({top: list.current.scrollHeight}); }, [rows.length]);
  const send = async event => {
    event.preventDefault();
    const words = text.trim();
    if (!words || busy) return;
    setBusy(true); setText('');
    setRows(old => [...old, {role: 'user', text: words, pending: true}]);
    try {
      const response = await api('/chat', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({text: words})});
      if (!response.ok) setNote((await response.json().catch(() => ({}))).error ?? '没有发出去');
      await refresh();
    } finally { setBusy(false); }
  };
  return (
    <aside className="lp-chat" aria-label="和 V 改课件">
      <header><h2>和 V 改这堂课</h2><button type="button" onClick={onClose} aria-label="收起">×</button></header>
      <p className="lp-chat-where">{note || '和飞书里是同一段对话。说「第二屏换成…」，改好这里会马上刷新。'}</p>
      <ol ref={list}>
        {rows.map((row, index) => <li key={index} data-role={row.role} data-pending={row.pending || undefined}>{row.text}</li>)}
        {busy && <li data-role="assistant" data-pending>V 正在改…</li>}
      </ol>
      <form onSubmit={send}>
        <textarea value={text} rows={2} placeholder="比如：第 3 屏多讲一句为什么蛋是遗传" onChange={event => setText(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) send(event); }} />
        <button type="submit" disabled={busy || !text.trim()}>发送</button>
      </form>
    </aside>
  );
}

createRoot(document.getElementById('lesson-app')).render(<App />);
