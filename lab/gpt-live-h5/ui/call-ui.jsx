// The phone-first call page. V is the subject: a large portrait whose light
// shows speaking, listening and thinking; one short status line; and the
// current turn of the conversation below it. All state comes from call-view.mjs.
import React, {memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {createRoot} from 'react-dom/client';
import {createPortal, flushSync} from 'react-dom';
import {callCaption, clock, conversationItems, phonePresentation, resolveStatus, roomSpeaker, splitTurns, voiceChoice, workLine} from '../call-view.mjs';
import {openAppWithFallback, refreshBindingOnExpiry} from '../app-handoff.mjs';
import {Board, ConversationPhotos} from './board.jsx';
import {ReportReplay} from './board-replay.jsx';
import {autoSharedPhoto, frameJpeg} from '../camera-photo.mjs';
import {previewImageUrl} from '../media-references.mjs';
import {Camera} from './camera.jsx';
import {modelTraits} from '../model-traits.mjs';
import {emptyScene} from '../board-scene.mjs';
const liveOnlyScene = emptyScene();
import {boardNowLine} from '../board-client.mjs';
import {LessonHome, LessonMode} from './lesson-call.jsx';
import {TurnReview} from './turn-review.jsx';

const Icon = ({d, children}) => <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">{d ? <path d={d} /> : children}</svg>;
const PHONE = 'm8.5 3.5 2.1 4.4-2.3 2.3a15.5 15.5 0 0 0 5.5 5.5l2.3-2.3 4.4 2.1v3a2 2 0 0 1-2.2 2C10.4 20 4 13.6 3.5 5.7a2 2 0 0 1 2-2.2h3Z';
const SPEAKER='M11 5 6 9H3v6h3l5 4V5Zm4 3a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14';
const SPEAKER_OFF='M11 5 6 9H3v6h3l5 4V5Zm5 4 5 6m0-6-5 6';
const HANG = 'M3 11.8c5.1-4.4 12.9-4.4 18 0v3.7l-4.5.5-.7-3.2a12.3 12.3 0 0 0-7.6 0l-.7 3.2-4.5-.5v-3.7Z';
const SPARK = 'M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1m0-12.8-2.1 2.1m-8.6 8.6-2.1 2.1';
const GEAR = <Icon><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" /></Icon>;
const CAMERA_ICON = <Icon><path d="M3 8a2 2 0 0 1 2-2h3l2-3h4l2 3h3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><circle cx="12" cy="12.5" r="3.5"/></Icon>;
// A model that does not watch the camera takes one photo at a time: a still camera with its shutter pressed, not the live-share camera.
const PHOTO_ICON = <Icon><path d="M3 8a2 2 0 0 1 2-2h3l2-3h4l2 3h3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><circle cx="12" cy="12.5" r="3.5"/><circle cx="12" cy="12.5" r="1.2" fill="currentColor"/><path d="M17.5 9h1"/></Icon>;
const PHOTO_LABEL = '拍一张给 V 看';
const WAVE = 'M4 10v4m4-7v10m4-13v16m4-12v8m4-6v4';
const DeviceIcon = () => <Icon><rect x="5.4" y="2" width="13.2" height="20" rx="3.2" /><path d="M10 18.7h4" /></Icon>;
const ACTIVITY_ICON = {
  phone: <DeviceIcon />,
  web: <Icon><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z" /></Icon>,
  memory: <Icon d="M12 4.5c-1.6-1.4-4.4-1.2-5.6.7-1.7.2-2.9 1.9-2.4 3.6-1.2 1.2-1.1 3.3.3 4.3-.3 1.9 1.3 3.6 3.2 3.4.9 1.7 3.1 2.3 4.5 1.2m0-13.2c1.6-1.4 4.4-1.2 5.6.7 1.7.2 2.9 1.9 2.4 3.6 1.2 1.2 1.1 3.3-.3 4.3.3 1.9-1.3 3.6-3.2 3.4-.9 1.7-3.1 2.3-4.5 1.2m0-13.2v13.2" />,
  calendar: <Icon><rect x="3.5" y="5" width="17" height="15" rx="3" /><path d="M8 3v4m8-4v4M3.5 10h17" /></Icon>,
  background: <Icon d={SPARK} />,
};
const ACTIVITY_NAME = {memory: '查记忆', web: '查资料', calendar: '查日程', background: '后台处理'};

function useView(view) {
  return useSyncExternalStore(view.subscribe, view.get, view.get);
}
function useNow(active) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}
function useViewport() {
  const read = () => ({width: window.innerWidth, height: window.visualViewport?.height ?? window.innerHeight});
  const [size, setSize] = useState(read);
  useEffect(() => {
    // iOS keeps 100dvh when the keyboard opens; size the page to what is
    // actually visible so the text field and call controls stay above it.
    const update = () => {
      const next = read();
      document.documentElement.style.setProperty('--voice-height', next.height + 'px');
      setSize(next);
    };
    update();
    window.visualViewport?.addEventListener('resize', update);
    window.addEventListener('resize', update);
    return () => { window.visualViewport?.removeEventListener('resize', update); window.removeEventListener('resize', update); };
  }, []);
  return size;
}

// avatar.mjs owns these image elements (decode-before-swap, display reports).
// They render once and React never touches their attributes again.
const Portrait = memo(function Portrait() {
  return (
    <div id="portrait" className="portrait">
      <img id="avatar" width="1024" height="1024" decoding="async" fetchPriority="high" src="./assets/v-operator-home-1024.webp" alt="V" />
      <img id="avatarPrevious" alt="" hidden />
    </div>
  );
});

function Avatar({onTap, tone, label, hidden}) {
  return (
    <div className="avatar" hidden={hidden} data-tone={tone ?? undefined} onClick={onTap} role={onTap ? 'button' : undefined}
      aria-label={label} tabIndex={onTap ? 0 : undefined}
      onKeyDown={onTap ? event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onTap(); } } : undefined}>
      <span className="avatar-aura" aria-hidden="true" />
      <div className="avatar-face"><Portrait /></div>
    </div>
  );
}

function StatusLine({status, onTask, actions}) {
  if (!status) return <div className="status" aria-hidden="true" />;
  const who = status.who;
  // A task is a small card: a pulse while it works, what it is doing and for how long, and under it, when the task
  // goes on after the call, that it does (Tianyi 12/07: the one long line of words read as loose text).
  const task = status.key === 'task';
  if (task && status.phone) return (
    <div id="status" className="status phone-progress" data-tone="task" data-key="task" data-confirm={status.needsApproval || undefined} role="status">
      <button type="button" className="status-open" onClick={onTask} aria-haspopup="dialog" aria-label={status.full}>
        <span className="phone-progress-icon"><DeviceIcon /></span>
        <span className="status-text">{status.text}</span>
        <Icon d="m6 9 6 6 6-6" />
      </button>
    </div>
  );
  const line = (
    <>
      {status.spinner && <span className="status-spinner" aria-hidden="true" />}
      {task && <span className="status-pulse" aria-hidden="true" />}
      <span className="status-text">{status.text}{who && <> <b className="status-who" data-tone={who.tone}>{who.label}</b></>}</span>
      {status.time && <span className="status-time">{status.time}</span>}
      {!task && status.hint && <span className="status-hint">{status.hint}</span>}
      {status.tappable && <span className="status-chevron" aria-hidden="true">›</span>}
    </>
  );
  const content = task ? <span className="status-card"><span className="status-line">{line}</span>{status.hint && <span className="status-note">{status.hint}</span>}</span> : line;
  return (
    <div id="status" className="status" data-tone={status.tone} data-key={status.key} data-note={task && status.hint ? 'true' : undefined} role="status" title={status.full} aria-label={status.full}>
      {status.tappable
        ? <button type="button" className="status-open" onClick={onTask} aria-haspopup="dialog">{content}</button>
        : content}
      {status.action && <button type="button" className="status-action" onClick={event => { event.stopPropagation(); actions[status.action]?.(); }}>{status.actionLabel}</button>}
    </div>
  );
}

// Local to this call. Only explicit attachments enter the conversation,
// never live camera frames, voice transcripts, reports or persistent storage.
function usePhotoMessages(state, actions, inCall) {
  const owner = inCall ? actions.cameraOwner?.() : null;
  const [messages, setMessages] = useState([]);
  const busy = useRef(false), sequence = useRef(0);
  useLayoutEffect(() => { setMessages([]); busy.current = false; }, [owner, state.callStartedAt]);
  const rows = messages.filter(item => item.owner === owner);
  const pending = rows.some(item => item.status === 'sending');
  async function send(file, existing) {
    if (busy.current || !owner || actions.cameraOwner?.() !== owner) return false;
    busy.current = true;
    const key = existing?.key ?? 'photo-' + (++sequence.current);
    const after = splitTurns(state.transcript).now.at(-1)?.key;
    const current = () => actions.cameraOwner?.() === owner;
    const mark = status => setMessages(list => list.map(row => row.key === key ? {...row, status} : row));
    if (existing) mark('sending');
    let sent = false;
    try {
      sent = await actions.uploadReference(file, undefined, photo => {
        if (!existing && current()) setMessages(list => [...list,
          {owner, key, after, role:'user', speaker:'你', complete:true, photo, status:'sending'}]);
      });
      return sent;
    } finally {
      if (current()) { busy.current = false; mark(sent ? 'sent' : 'failed'); }
    }
  }
  return {rows, send, pending, canRetry:state.composer.enabled && !pending,
    remove:key => setMessages(list => list.filter(row => row.key !== key))};
}

function PhotoTurn({row, attachments, quiet, onLoad}) {
  const image = useRef(null), preview = useRef(null);
  useLayoutEffect(() => {
    const url = URL.createObjectURL(row.photo);
    image.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [row.photo]);
  const open = () => {
    preview.current.querySelector('img').src = image.current.src;
    preview.current.showModal();
  };
  return <article className="turn user photo-turn" data-key={row.key} data-status={row.status}>
    <span className="turn-who">你</span>
    <button type="button" className="photo-bubble" aria-label="放大照片" aria-haspopup="dialog" disabled={quiet} onClick={open}>
      <img ref={image} onLoad={onLoad} alt="你发送的照片" />
    </button>
    {!quiet && <dialog className="photo-preview" ref={preview} aria-label="照片预览"
      onClick={() => preview.current.close()} onClose={event => event.currentTarget.querySelector('img').removeAttribute('src')}>
      <button type="button" aria-label="收起照片"><img alt="你发送的照片" /></button>
    </dialog>}
    {!quiet && <div className="photo-receipt" role="status">
      {row.status === 'failed' ? <>
        <span>未确认送达</span>
        <button type="button" disabled={!attachments.canRetry} onClick={() => void attachments.send(row.photo, row)}>重试上传</button>
        <button type="button" onClick={() => attachments.remove(row.key)}>移除</button>
      </> : row.status === 'sending' ? '发送中…' : '已发送'}
    </div>}
  </article>;
}

function Turn({row, options, settling, quiet}) {
  const text = useRef(null);
  const assistant = row.role === 'assistant';
  useLayoutEffect(() => {
    if (assistant) options.renderAssistant(text.current, row);
    else text.current.textContent = row.text;
  }, [row.text, row.complete, row.key]);
  useEffect(() => { if (row.document && !quiet) options.onDocumentShown?.(row.callId); }, [row.document, row.callId, quiet]);
  // A line V only listened to: side talk in a multi-speaker call, or a line the floor judge heard as
  // not said to V (notForV). Web and the iOS app show both the same way.
  const listenOnly = row.listenOnly || row.notForV;
  const label = row.speaker + (listenOnly ? ' · 仅倾听' : '');
  return (
    <article className={`turn ${row.role}`} data-key={row.key} data-settling={settling || undefined} data-streaming={String(!row.complete)}
      data-tone={row.speakerId ? row.speakerTone : undefined} data-listen-only={listenOnly ? 'true' : undefined}
      data-document={row.document ? 'true' : undefined}>
      <span className="turn-who">{label}</span>
      <div className="turn-text" ref={text} />
    </article>
  );
}

// A filtered utterance stays out of chat history. Only a tap fetches its
// short-lived excerpt over this call's private socket.
function Aside({row,actions}) {
  const [open,toggle]=useState(false), [quote,read]=useState('');
  useEffect(()=>open ? actions.inspectListening?.(row.id,read) : undefined,[open,row.id,actions]);
  return <article className="turn user" data-listen-only="true" data-tone={(row.person-1)%5}>
    <button className="room-aside" type="button" aria-expanded={open} onClick={()=>toggle(!open)}>
      <span>说话人 {String.fromCharCode(64+row.person)} · 已略过</span>
      <span>{open?'收起':'查看'}</span>
    </button>
    {open && <div className="turn-text">{quote||'正在读取…'}</div>}
  </article>;
}

// Give a newly heard line a moment on screen before it joins the disclosure.
// The timer follows the first outstanding line, so continuous background speech
// cannot keep resetting the wait. Opening history never replays the animation.
function FoldedTurns({rows, options, animate, onToggle}) {
  const [open, setOpen] = useState(false);
  const [through, setThrough] = useState(() => animate ? null : rows.at(-1).key);
  const count = open ? rows.length : rows.findIndex(row => row.key === through) + 1;
  const next = rows[count]?.key;
  const latest = useRef();
  useLayoutEffect(() => { latest.current = rows.at(-1).key; });
  useEffect(() => {
    if (!next) return;
    const timer = setTimeout(() => setThrough(latest.current), 1150);
    return () => clearTimeout(timer);
  }, [next]);
  function toggle() {
    onToggle(!open);
    setThrough(rows.at(-1).key);
    setOpen(!open);
  }
  return <>
    {count > 0 && <button type="button" className="fold-label" aria-expanded={open} onClick={toggle}>
      {open ? '收起这 ' : '已收起 '}{count} 句<Icon d="M6 9l6 6 6-6" />
    </button>}
    {rows.slice(open ? 0 : count).map(row =>
      <Turn key={row.key} row={row} options={options} settling={!open} />)}
  </>;
}

// A single ink stroke follows the work, like V's pen on the board. The
// words change in place and are never appended to the transcript.
function WorkLine({work}) {
  // Show the first step immediately. A second tool can return in 35 ms.
  // Let adjacent steps settle without blinking or queuing stale labels.
  const [text, setText] = useState(work.text);
  useEffect(() => {
    if (work.text === text) return;
    const timer = setTimeout(() => setText(work.text), 180);
    return () => clearTimeout(timer);
  }, [text, work.text]);
  const stroke = 'M2 10 C6 10 7 4 9 4 S12 16 15 16 S21 2 25 2 C28 2 22 11 26 11 Q28 11 30 9';
  return <span className="work-line" role="status" aria-atomic="true">
    <svg viewBox="0 0 32 18" aria-hidden="true">
      <path d={stroke} opacity=".28"/><path d={stroke} pathLength="1"/>
    </svg>
    <span className="work-words" key={text}>{text}</span>
    {work.canTalk && <span className="work-hint">可以接着聊</span>}
  </span>;
}

function Conversation({state, options, attachments, history, setHistory, onOverflow, wide, photos,now,actions,work}) {
  const caller=roomSpeaker(state.listening);
  const skipped=state.listening?.missed.filter(r=>r.person && r.reason==='voice' && now-r.at<30000)
    .map(r=>({...r,key:'aside-'+r.id,role:'user',listenOnly:true,skip:true}));
  const turns = splitTurns(skipped?.length ? {...state.transcript,history:[...state.transcript.history,...skipped]} : state.transcript, attachments.rows);
  const scroller = useRef(null), pinned = useRef(true);
  const all = [...turns.earlier, ...turns.now];
  const firstNow = turns.now[0]?.key;
  const latestPhoto = attachments.rows.at(-1)?.key;
  useLayoutEffect(() => { if (latestPhoto) pinned.current = true; }, [latestPhoto]);
  const previous = useRef();
  const animate = previous.current === history;
  useLayoutEffect(() => { previous.current = history; }, [history]);
  function toggleGroup(open) {
    pinned.current = !open && scroller.current?.querySelectorAll('.fold-label[aria-expanded=true]').length === 1;
  }
  function followLatest() {
    const el = scroller.current;
    if (!el) return;
    if (pinned.current) el.scrollTop = el.scrollHeight;
    // Latch: shrinking the portrait makes room, which must not grow it back
    // mid-turn (that would oscillate). A new turn resets it.
    if (!history && el.scrollHeight > el.clientHeight + 2) onOverflow();
  }
  useLayoutEffect(followLatest);
  useEffect(() => { pinned.current = true; }, [firstNow, history]);
  const onScroll = () => {
    const el = scroller.current;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };
  if (!all.length && !state.callerCaption && !work) return <div className="conversation" />;
  return (
    <div className="conversation" data-history={String(history)}>
      {photos}
      {!wide && (all.length > turns.now.length || history)
        ? <button type="button" className="conversation-toggle" onClick={() => setHistory(!history)} aria-expanded={history}>{history ? '收起' : '全部'}</button>
        : null}
      {!history && turns.earlier.length > 0 && (
        <div className="earlier" aria-label="之前的对话">
          {turns.earlier.filter(row => !row.skip && !row.listenOnly && !row.notForV).slice(-3).map(row => row.photo ? <PhotoTurn key={row.key} row={row} quiet /> : <Turn key={row.key} row={row} options={options} quiet />)}
        </div>
      )}
      <div ref={scroller} tabIndex={state.tvHost && state.tvLayout === 'full' ? 0 : undefined} onScroll={onScroll} className={history ? 'turns all' : 'turns now'} role="log" aria-live="polite" aria-label={history ? '全部对话' : '当前这一轮'}>
        {conversationItems(history ? all : turns.now).map(item => Array.isArray(item)
          ? <FoldedTurns key={'fold-' + item[0].key} rows={item} options={options} animate={animate} onToggle={toggleGroup} />
          : item.photo ? <PhotoTurn key={item.key} row={item} attachments={attachments} onLoad={followLatest}/>
          : item.skip ? <Aside key={item.key} row={item} actions={actions}/>
          : <Turn key={item.key} row={item} options={options} />)}
        {state.callerCaption && <article className="turn user" data-streaming="true" data-tone={caller?.tone}><span className="turn-who">{caller?.label ?? (state.listening?.room ? '听辨中' : '你')}</span><div className="turn-text">{state.callerCaption}</div></article>}
        {work && <WorkLine work={work} />}
      </div>
    </div>
  );
}

function Controls({state, actions, attachments, onHeight, children, camera, onCamera, cameraHost, cameraResult}) {
  const input = useRef(null), box = useRef(null);
  const [adding, setAdding] = useState(null);
  const pendingPhoto = useRef(null), sending = useRef(false);
  const album = useRef(null);
  const [sources, setSources] = useState(false);
  const {open, enabled} = state.composer;
  const directVision = state.models?.some(m => m.id === state.model && m.directVision) && state.directVision;
  const liveCamera = directVision && (!state.nativeSettings || state.nativeCamera);
  const canUsePhotos = (directVision || state.referenceUpload) && state.model !== 'gpt-live';
  // iOS's system camera can interrupt the call's audio session before a file
  // even exists. Keep attachment capture video-only, distinct from sharing.
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const inCallCamera = state.nativeSettings ? state.nativeCamera : Boolean(navigator.mediaDevices?.getUserMedia);
  const chooseSource = cameraHost && inCallCamera && (state.nativeSettings || ios);
  const systemCamera = !inCallCamera && (state.nativeSettings || ios || /Android/i.test(navigator.userAgent));
  const attaching = camera === 'attachment';
  const sharing = liveCamera && !attaching;
  const cameraLabel = attaching ? '取消拍照' : liveCamera ? (camera ? '关闭相机分享' : '分享相机') : PHOTO_LABEL;
  useEffect(() => { setSources(false); }, [open,enabled,camera]);
  async function addPhoto(file, ask = false) {
    if (!file || pendingPhoto.current || !input.current) return;
    const field = input.current, draft = open ? field.value : '';
    // (Not "这是什么？": a model without the camera took that as a request for a lesson, seconds more before it answered.)
    const defaultQuestion = directVision ? '请看我刚拍的这张照片，告诉我画面里有什么。' : '你看看我拍的这张照片。';
    const upload = ask ? actions.uploadReference(file, draft.trim() || defaultQuestion) : attachments.send(file);
    pendingPhoto.current = {upload, ask};
    setAdding(ask ? 'camera' : 'gallery');
    try {
      const sent = await upload;
      if (ask && sent && field.value === draft) field.value = '';
    } finally { pendingPhoto.current = null; setAdding(null); }
  }
  const pick = ask => event => {
    const [file] = event.target.files;
    event.target.value = '';
    void addPhoto(file, ask);
  };
  // The page floats these controls over the conversation and reserves their
  // height below the latest line, so text scrolls behind the glass.
  const report = () => { if (onHeight && box.current) onHeight(box.current.getBoundingClientRect().height); };
  // Every render (the text field opening) plus later size changes (fonts).
  useLayoutEffect(report);
  useLayoutEffect(() => {
    if (!onHeight || !box.current || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(report);
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [onHeight]);
  const active = ['connected', 'ending'].includes(state.call);
  // iOS raises the keyboard only for focus() inside the tap itself, so the
  // field is shown synchronously and focused in the same handler.
  const toggleComposer = () => {
    if (actions.composerOpen()) { input.current?.blur(); actions.compose(false); return; }
    flushSync(() => actions.compose(true));
    input.current?.focus({preventScroll: true});
  };
  const submit = async event => {
    event.preventDefault();
    const field = input.current, text = field.value.trim(), photo = pendingPhoto.current;
    if (!text || photo?.ask || (attachments.pending && !photo) || attaching || sending.current) return;
    sending.current = true;
    try {
      if (photo && !await photo.upload) return;
      if (input.current === field && await actions.steer(text) && field.value.trim() === text) field.value = '';
    } finally { sending.current = false; }
  };
  return (
    <div className="controls" ref={box}>
      {open && active && canUsePhotos && !attaching && sources && chooseSource && enabled && (
        <div className="photo-options" role="group" aria-label="图片来源">
          <button type="button" onClick={() => { setSources(false); onCamera('attachment'); }}>{camera ? '停止分享并拍照' : '拍照添加'}</button>
          <button type="button" onClick={() => { setSources(false); album.current?.click(); }}>从相册选择</button>
          <button type="button" onClick={() => setSources(false)}>取消</button>
        </div>
      )}
      <form id="steerForm" className="composer" data-open={String(open && active)} onSubmit={submit}
        onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); actions.compose(false); } }}>
        {canUsePhotos && (
          <>
            <input ref={album} hidden aria-label="选择图片文件" type="file" accept="image/jpeg,image/png,image/webp" disabled={!enabled || attachments.pending || adding} onChange={pick(false)}/>
            <button type="button" className="reference-picker" title="添加图片" aria-label="添加图片" aria-expanded={chooseSource ? sources : undefined}
              disabled={!enabled || attachments.pending || adding || attaching} onClick={() => {
                if (!chooseSource) return album.current?.click();
                input.current?.blur();
                setSources(!sources);
              }}>
                <Icon><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="1.5"/><path d="m4 18 5-5 3 3 4-6 4 6"/></Icon>
            </button>
          </>
        )}
        <label className="sr-only" htmlFor="steerText">补充内容</label>
        <input id="steerText" ref={input} placeholder="补充给 V 的文字…" maxLength={2000} autoComplete="off" disabled={!enabled} />
        <button id="steer" type="submit" aria-label="发送补充内容" disabled={!enabled || (attachments.pending && !pendingPhoto.current) || adding === 'camera' || attaching}><Icon d="m3 3 19 8-9 3-3 9-7-20Zm9 10L22 3" /></button>
      </form>
      <div id="callPill" className="pill" aria-label="通话控制">
        {active && (
          <button id="textToggle" type="button" aria-label={open ? '收起文字输入' : '打开文字输入'} aria-expanded={open} aria-controls="steerForm" onClick={toggleComposer}>
            <Icon><rect x="2" y="5" width="20" height="14" rx="3" /><path d="M6 9h1m3 0h1m3 0h1m3 0h1M6 12h1m3 0h1m3 0h1m3 0h1M7 16h10" /></Icon>
          </button>
        )}
        {active && canUsePhotos && (systemCamera && !liveCamera
          ? <label className="reference-picker" title={PHOTO_LABEL}>
              <input aria-label={PHOTO_LABEL} type="file" accept="image/*" capture="environment" disabled={!enabled || attachments.pending || adding} onChange={pick(true)} />
              {PHOTO_ICON}
            </label>
          : <button type="button" aria-label={cameraLabel} title={cameraLabel} disabled={!enabled || attachments.pending || adding} aria-pressed={Boolean(camera)} onClick={() => onCamera(!camera)}>{liveCamera ? CAMERA_ICON : PHOTO_ICON}</button>
        )}
        {active && (
          <button id="mute" type="button" aria-pressed={state.muted} aria-label={state.muted ? '打开麦克风' : '静音麦克风'} onClick={() => actions.mute()}>
            <Icon><rect x="9" y="2" width="6" height="13" rx="3" /><path d="M6 10v2a6 6 0 0 0 12 0v-2M12 18v4m-4 0h8" />{state.muted && <path d="m3 3 18 18" />}</Icon>
          </button>
        )}
        <button id="stop" className="hangup" type="button" aria-label={state.stopLabel} title={state.stopLabel} onClick={actions.hangup}><Icon d={HANG} /></button>
      </div>
      {children}
      {camera && cameraHost?.current && active && canUsePhotos && enabled && createPortal(<Camera
        key={attaching ? "attachment" : "camera"} attachment={attaching} owner={actions.cameraOwner?.()} nativePreview={state.nativeSettings && state.nativeCamera ? actions.nativePreview : undefined}
        watchShutter={sharing ? actions.watchShutter : undefined}
        onFrame={sharing ? actions.cameraFrame : undefined} onShareEnd={sharing ? actions.cameraOff : undefined}
        setProactive={sharing && modelTraits(state.model).proactiveSpeech ? actions.setProactive : undefined}
        result={sharing ? cameraResult : undefined} onPhoto={photo => void addPhoto(photo, !attaching)} onClose={() => onCamera(false)} />,cameraHost.current)}
      {state.muted && <span className="sr-only" role="status">麦克风已静音</span>}
    </div>
  );
}

function ModelPicker({state, actions}) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  const current = state.models.find(model => model.id === state.model);
  useEffect(() => {
    if (!open) return;
    const close = event => { if (!box.current?.contains(event.target)) setOpen(false); };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  if (!state.models.length) return null;
  return (
    <div className="model-picker" ref={box}>
      <button id="modelTrigger" type="button" aria-haspopup="menu" aria-expanded={open} aria-label="选择语音模型" disabled={state.modelDisabled}
        onClick={() => setOpen(!open)}><span id="modelName">{current?.label ?? '选择模型'}</span><span aria-hidden="true">⌄</span></button>
      {open && (
        <div id="modelMenu" className="model-menu" role="menu" aria-label="语音模型"
          onKeyDown={event => {
            if (event.key === 'Escape') { event.preventDefault(); setOpen(false); }
            if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
              event.preventDefault();
              const items = [...event.currentTarget.querySelectorAll('button:not(:disabled)')], index = items.indexOf(document.activeElement);
              items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
            }
          }}>
          {state.models.map(model => (
            <button key={model.id} type="button" role="menuitemradio" aria-checked={model.id === state.model} disabled={!model.available}
              onClick={() => { actions.chooseModel(model.id); setOpen(false); }}>{model.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function GrokPicker({state, actions}) {
  const {grok} = state;
  if (state.model !== 'grok' || !grok.voices.length) return null;
  return (
    <label id="grokVoicePicker" className="grok-voice-picker">
      <span>候选女声</span>
      <select id="grokVoice" aria-label="选择 Grok 女声" aria-describedby="grokVoiceHint" value={grok.voice ?? ''} onChange={event => actions.chooseGrokVoice(event.target.value)}>
        {grok.voices.map(voice => <option key={voice.id} value={voice.id}>{voice.label}</option>)}
      </select>
      <small id="grokVoiceHint">{grok.hint || '选好声音，再拨号试聊'}</small>
      {grok.listenAvailable && <a id="grokListen" className="grok-listen-link" href={grok.listenHref}>先听一组表达对比 →</a>}
    </label>
  );
}

// V's voice is half of its character, and only the listener can pick it: in Settings, the same place for
// every model. (The home page does not say which one is on: nothing but V and the dial.)

// Settings: the voice of the model chosen on the home page, and the way to the iPhone App.
// A voice is fixed when a call is set up (both models take it in the session they open), so a
// choice made here is for the next dial; during a call the list can be read, not changed.
const recordingNote='录音包含麦克风收音、周围声音和 V 的回复。服务器会长期保存，用于复现和排查问题。请先征得在场人同意。';
function SettingsSheet({state, actions, onClose}) {
  const dialog = useRef(null), {model, voices, current} = voiceChoice(state);
  const label = state.models.find(item => item.id === model)?.label, busy = state.call !== 'idle';
  useEffect(() => { dialog.current?.showModal(); return () => dialog.current?.close(); }, []);
  const move = event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const rows = [...event.currentTarget.querySelectorAll('button:not(:disabled)')], index = rows.indexOf(document.activeElement);
    rows[(index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
  };
  return createPortal(<dialog ref={dialog} id="settingsDialog" className="session-dialog access-dialog settings-dialog" aria-labelledby="settingsTitle" onCancel={onClose}>
    <header><div><span className="session-eyebrow">V Voice</span><h2 id="settingsTitle">设置</h2></div><button type="button" aria-label="关闭" onClick={onClose}>×</button></header>
    <div className="session-dialog-body">
      {!busy && state.canReviewAudio && modelTraits(state.model).transport==='ultra' && state.turnReview && <TurnReview report={state.turnReview}/>}
      {state.canReviewAudio && modelTraits(state.model).transport==='ultra' && <section className="settings-section">
        <label className="record-next">下一通回听插话<input type="checkbox" checked={!!state.localNext} disabled={busy}
          aria-describedby="clipNotice" onChange={event=>actions.armLocalReview(event.target.checked)}/></label>
        <p id="clipNotice" className="settings-note">通话时可点「记下刚才」，挂断后在设置里点「回看打断」分开听话筒和 V。最近 12 段各约 8 秒，只留在本页，重拨、离开或刷新即清空。包含周围声音，请先征得在场人同意。</p>
      </section>}
      {state.ultraRecording && modelTraits(state.model).transport==='ultra' && <section className="settings-section">
        <label className="record-next">{state.canReviewAudio?'服务器录下一通全程':'仅录下一通电话'}<input type="checkbox" checked={!!state.recordNext} disabled={busy}
          aria-describedby="recordNotice" onChange={event=>actions.armRecording(event.target.checked)}/></label>
        <p id="recordNotice" className="settings-note">{recordingNote}挂断或断线即停止。</p>
      </section>}
      <section className="settings-section" aria-labelledby="settingsVoiceTitle">
        <h3 id="settingsVoiceTitle">V 的声音{label && <small>{label}</small>}</h3>
        {voices.length > 1 ? <>
          <div className="voice-options" role="radiogroup" aria-labelledby="settingsVoiceTitle" aria-describedby="settingsVoiceNote" onKeyDown={move}>
            {voices.map(voice => {
              const [name, ...trait] = voice.label.split(' · '), on = voice.id === current?.id;
              return (
                <button key={voice.id} type="button" role="radio" className="voice-option" aria-checked={on} disabled={busy} data-voice={voice.id}
                  onClick={() => actions.chooseVoice(model, voice.id)}>
                  <span className="voice-option-mark" aria-hidden="true" />
                  <span className="voice-option-copy"><strong>{name}</strong>{trait.length > 0 && <small>{trait.join(' · ')}</small>}</span>
                </button>
              );
            })}
          </div>
          <p id="settingsVoiceNote" className="settings-note">{busy ? '通话中不能换声音，挂断后再选。' : '选好会记住，下次拨号起用这个声音。'}</p>
        </> : <p className="settings-note settings-single">{
          model === 'grok' ? 'Grok 是试用模型，候选女声在首页选择。'
          : voices.length === 1 ? `${label ?? '这个模型'}目前只有「${voices[0].label}」这一种声音。`
          : label ? `${label} 只有一种声音，不能更换。换一个模型可以选别的声音。` : '当前没有可以选择的声音。'}</p>}
      </section>
      <section className="settings-section" aria-labelledby="settingsDeviceTitle">
        <h3 id="settingsDeviceTitle">设备</h3>
        <div className="access-options">
          <button className="access-option" type="button" disabled={!state.iosBindingAvailable || Boolean(state.confirmation) || busy} onClick={() => { onClose(); actions.openBinding(); }}>
            <span>iOS 绑定<small>{state.iosBindingAvailable ? '把当前身份与会话带到 iPhone' : '这个入口暂不支持绑定 iPhone'}</small></span><span aria-hidden="true">↗</span>
          </button>
        </div>
      </section>
    </div>
  </dialog>, document.body);
}

function EntryNotice({entry}) {
  return (
    <section id="entryNotice" className="entry-notice" data-kind={entry.kind} role="status" aria-live="polite" aria-atomic="true">
      <span className="entry-notice-icon" aria-hidden="true">
        {entry.kind === 'link'
          ? <Icon d="M8 10V7a4 4 0 0 1 8 0v3M7 10h10a2 2 0 0 1 2 2v7H5v-7a2 2 0 0 1 2-2Zm5 4v2" />
          : <Icon d="M4 8a12 12 0 0 1 16 0M7 12a7.5 7.5 0 0 1 10 0m-7 4a3 3 0 0 1 4 0m-2 4h.01" />}
      </span>
      <div className="entry-notice-copy">
        <h2>{entry.title}</h2>
        <p>{entry.description}</p>
        {entry.publicHref && <a className="session-primary" href={entry.publicHref}>使用 Public</a>}
        {entry.retry && <button type="button" onClick={() => window.location.reload()}>重新连接</button>}
      </div>
    </section>
  );
}

function TaskSheet({state, now, actions, onClose}) {
  const ref = useRef(null);
  const phoneOnly=state.tasks.length===1&&phonePresentation(state.tasks[0]);
  const foregroundOnly=state.tasks.length>0&&state.tasks.every(task=>task.execution==='foreground');
  useEffect(() => {
    ref.current?.focus();
    const key = event => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  useEffect(() => { if (!state.tasks.length) onClose(); }, [state.tasks.length]);
  return (
    <>
      <div className="sheet-veil" onClick={onClose} />
      <section className="sheet" role="dialog" aria-modal="true" aria-labelledby="taskSheetTitle" tabIndex={-1} ref={ref}>
        <h2 id="taskSheetTitle">{phoneOnly?'手机操控':foregroundOnly?'当前任务':'后台任务'}
          {!phoneOnly && <small>{foregroundOnly?'停止等待不会撤销已经提交的生成':'挂断后也会继续'}</small>}
          {phoneOnly && <button type="button" className="phone-sheet-close" aria-label="关闭手机任务详情" onClick={onClose}><Icon d="m6 6 12 12M6 18 18 6" /></button>}
        </h2>
        {state.tasks.map(task => {
          const phone = phonePresentation(task);
          return <div className="task-row" key={task.callId}>
            <span className="task-icon">{phone ? ACTIVITY_ICON.phone : ACTIVITY_ICON[task.activity] ?? ACTIVITY_ICON.background}</span>
            <div className="task-copy">
              <strong>{phone?.text ?? task.stage ?? ACTIVITY_NAME[task.activity] ?? ACTIVITY_NAME.background}</strong>
              <small>{phone ? (phone.step ? `${phone.step} 次进度更新 · ` : '') : task.step > 0 ? `第 ${task.step} 步 · ` : ''}已进行 {clock(now - task.startedAt)}</small>
            </div>
          </div>;
        })}
        {phoneOnly && <p className="phone-sheet-help">{phoneOnly.needsApproval ? '在 iPhone 上确认后，才能继续。' : phoneOnly.connecting ? '连接成功后，手机才会开始操作。' : '挂断不影响手机继续操作。已做的步骤无法撤销。'}</p>}
        <button id="cancel" type="button" className="sheet-cancel" disabled={!state.cancelEnabled} onClick={async () => { await actions.cancelTasks(); onClose(); }}>{phoneOnly?'取消手机任务':foregroundOnly?'停止等待':'取消后台任务'}</button>
      </section>
    </>
  );
}

function SessionSheet({state,actions}) {
 const value=state.sessionSheet,dialog=useRef(null),handoff=useRef(null);
 useEffect(()=>{if(!value)return;dialog.current?.showModal();return()=>dialog.current?.close();},[Boolean(value)]);
 useEffect(()=>()=>{handoff.current?.();handoff.current=null;},[value?.key,value?.appUrl]);
 useEffect(()=>{if(value?.kind==='binding'&&value.appUrl)return refreshBindingOnExpiry({expiresAt:value.expiresAt,refresh:actions.createBinding});},[value?.key,value?.appUrl,value?.expiresAt,actions.createBinding]);
 if(!value)return null;
 const report=value.report, binding=value.kind==='binding';
 const conversation=value.conversation??state.conversation;
 return createPortal(<dialog ref={dialog} className={`session-dialog${binding?' binding-dialog':''}${value.board?' report-replay-dialog':''}`} aria-labelledby="sessionSheetTitle" onCancel={actions.closeSessionSheet}>
  <header><div><span className="session-eyebrow">{binding?'V Voice for iPhone':'通话记录'}</span><h2 id="sessionSheetTitle">{binding?'在 iPhone 继续。':report?.name??'完整对话'}</h2></div><button type="button" aria-label="关闭" onClick={actions.closeSessionSheet}>×</button></header>
  <div className="session-dialog-body">
   {value.error&&<p role="alert" className="session-error">{value.error}</p>}
   {binding?<>
    <p className="binding-intro">{value.unidentified?'换到 iPhone，继续和 V 聊聊。':'换到 iPhone，这段对话接着聊。'}</p>
    <div className="binding-scene" aria-hidden="true">
     <div className="binding-phone"><span className="binding-island"/><img src="./assets/v-operator-home-1024.webp" alt=""/><span className="binding-wave"><i/><i/><i/><i/><i/></span></div>
     <div className="binding-scene-copy"><span>长按一下</span><strong>V 就在。</strong></div>
    </div>
    <div className="binding-conversation"><span className="binding-conversation-icon"><Icon d={conversation?.kind==='group'?'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.9M15 3.1a4 4 0 0 1 0 7.8M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8':'M20 21v-2a7 7 0 0 0-14 0v2M13 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8'} /></span><div><strong>{value.unidentified?'Public':state.accountLabel??conversation?.accountLabel??'当前账号'}</strong><span>{conversation?.name??'当前会话'}</span></div><span className="binding-context">{value.unidentified?'访客':'已确认'}</span></div>
    {value.unidentified&&<p className="session-muted">{state.accessContext?.capabilities?.includes('web_search')?'连接这段 Public 访客对话，可继续使用搜索、V 记忆和后台任务；不会连接原飞书群或个人账号。':'连接这段访客对话；当前服务尚未开放 Public 工具。'}</p>}
    <div className="binding-action">
     {value.appUrl?<a className="session-primary" href={value.appUrl} onClick={event=>{if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;event.preventDefault();handoff.current?.();handoff.current=openAppWithFallback({appUrl:value.appUrl,downloadUrl:value.appDownload?.url});}}><Icon d="M8 2.5h8a2 2 0 0 1 2 2v15a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-15a2 2 0 0 1 2-2Zm2 16h4"/>在 iPhone 上继续</a>:<button type="button" className="session-primary" disabled={value.busy} onClick={actions.createBinding}>{value.busy?'正在准备链接…':'准备绑定链接'}</button>}
     <p className="binding-confirm">{value.appDownload?'已安装将打开 App；未安装将前往 TestFlight 下载。':'在 App 中点「验证并绑定」，即可继续。'}</p>
    </div>
    <div className="binding-help">
     {!value.appDownload&&<details className="binding-install"><summary>还没有安装 V Voice？</summary><div><p className="session-muted">TestFlight 下载即将开放。现在也可以用网页和 V 聊天。</p><button type="button" className="binding-web" onClick={actions.closeSessionSheet}>先在网页聊</button></div></details>}
     {value.bindingUrl&&<details className="binding-fallback"><summary>没有跳转？复制链接</summary><div><p className="session-muted">在 App 设置中粘贴。链接 5 分钟内有效，过期后可重新生成。</p><div className="binding-link"><textarea aria-label="iOS 绑定链接" readOnly value={value.bindingUrl}/><div><button type="button" onClick={actions.copyBinding}>{value.copied?'已复制':'复制链接'}</button><button type="button" disabled={value.busy} onClick={actions.createBinding}>重新生成</button></div></div></div></details>}
     {value.devices?.length>0&&<details className="binding-devices"><summary>管理已绑定的 App（{value.devices.length}）</summary>{value.devices.map(device=><div key={device.id}><span>{new Date(device.createdAt).toLocaleString('zh-CN')} 绑定</span><button type="button" disabled={value.busy} onClick={()=>actions.revokeBinding(device.id)}>撤销此设备访问</button></div>)}</details>}
    </div>
   </>:<>
    {value.busy&&<p role="status">正在读取通话…</p>}
    {report&&(value.board?<ReportReplay report={report} record={value.board} loadPhoto={value.loadPhoto}><p className="session-muted">{new Date(report.startedAt).toLocaleString('zh-CN')} · {clock(report.durationMs)} · {report.endedAt?'通话已结束':'通话进行中'}</p>
     <section className="call-report-summary"><h3>这通电话聊了什么</h3><p>{report.summary}</p>{report.pendingTasks&&<p className="session-muted">部分任务仍在后台处理，请以会话后续结果为准。</p>}</section>
     </ReportReplay>:<><p className="session-muted">{new Date(report.startedAt).toLocaleString('zh-CN')} · {clock(report.durationMs)} · {report.endedAt?'通话已结束':'通话进行中'}</p>
     <section className="call-report-summary"><h3>这通电话聊了什么</h3><p>{report.summary}</p>{report.pendingTasks&&<p className="session-muted">部分任务仍在后台处理，请以会话后续结果为准。</p>}</section>
     <h3 className="report-transcript-heading">完整对话</h3><div className="report-transcript">{report.turns.map(row=><article key={row.id} data-role={row.role}><span>{row.role==='user'?'你':'V'}{row.interrupted?' · 被打断':''}</span><p>{row.text}</p></article>)}{!report.turns.length&&<p className="session-muted">没有可保存的对话。</p>}</div>
    </>)}
   </>}
  </div>
 </dialog>,document.body);
}

const GROUP_ICON='M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.9M15 3.1a4 4 0 0 1 0 7.8M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8';
function IdentitySummary({context,onClick}) {
 if(!context)return null;
 const content=<><strong>{context.mode==='public'?'Public':context.accountLabel}</strong><span><Icon d={context.mode==='public'?'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c4 5 4 13 0 18-4-5-4-13 0-18':GROUP_ICON}/>{context.mode==='public'?'独立访客':context.conversationLabel}</span></>;
 return onClick?<button className="access-summary" type="button" aria-label="查看账号与会话" onClick={onClick}>{content}</button>:<div className="access-summary">{content}</div>;
}
function InlineConfirmation({value,actions}) {
 const waiting=value.phase==='waiting',failed=value.phase==='failed',cancelling=value.phase==='cancelling';
 return <section className="identity-confirmation" aria-labelledby="confirmationTitle">
  <h2 id="confirmationTitle" role="status">{cancelling?'正在取消…':failed?'请重新确认':waiting?'回飞书确认一下，我等你':'正在发送确认…'}</h2>
  {failed&&<p className="confirmation-description" role="alert">{value.error}</p>}
  {waiting&&value.label&&<p className="confirmation-marker"><span>核对</span><strong>{value.label}</strong></p>}
 </section>;
}

function AccessSheet({state,actions,onClose}) {
 const dialog=useRef(null),context=state.accessContext,connected=context?.mode==='connected';
 useEffect(()=>{dialog.current?.showModal();return()=>dialog.current?.close();},[]);
 return createPortal(<dialog ref={dialog} className="session-dialog access-dialog" aria-labelledby="accessTitle" onCancel={onClose}>
  <header><div><span className="session-eyebrow">V Voice</span><h2 id="accessTitle">账号与会话</h2></div><button type="button" aria-label="关闭" onClick={onClose}>×</button></header>
  <div className="session-dialog-body">
   <div className="access-identity"><span className="access-monogram" aria-hidden="true">{connected?Array.from(context.accountLabel)[0]:'V'}</span><div><span className="access-kicker">当前使用</span><strong>{connected?context.accountLabel:'Public'}</strong><span>{connected?context.conversationLabel:'独立访客会话'}</span></div><span className="access-check" aria-label="已选择">✓</span></div>
   <p className="access-scope">{connected?(context.replySync?'通话与结果同步到这个飞书会话。':'使用这个账号获准的会话与工具。'):'无需连接个人账号，直接和 V 聊聊。'}</p>
   <div className="access-options">
    {state.returnToAccountHref&&<a className="access-option" href={state.returnToAccountHref}><span>返回已连接账号<small>打开上次确认的飞书会话</small></span><span aria-hidden="true">↗</span></a>}
    {state.accountLoginHref&&(state.confirmationAvailable?<button type="button" className="access-option" onClick={()=>{onClose();actions.connectIdentity();}}><span>{connected?'切换飞书身份':'连接飞书身份'}<small>在原飞书会话确认</small></span><span aria-hidden="true">↗</span></button>:<a className="access-option" href={state.accountLoginHref}><span>连接飞书身份</span><span aria-hidden="true">↗</span></a>)}
    {connected&&state.publicHref&&<a className="access-option" href={state.publicHref}><span>Public<small>开启独立访客会话</small></span><span aria-hidden="true">↗</span></a>}
    {state.iosBindingAvailable&&<button className="access-option" type="button" disabled={Boolean(state.confirmation)} onClick={()=>{onClose();actions.openBinding();}}><span>iOS 绑定<small>把当前身份与会话带到 iPhone</small></span><span aria-hidden="true">↗</span></button>}
   </div>
   <details className="access-permissions"><summary>权限与隐私</summary><p>{context?.scopeNote}</p><p>麦克风、定位由浏览器与系统管理，只在需要时请求。</p></details>
  </div>
 </dialog>,document.body);
}

const MIC = 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8';
const MIC_OFF = 'm3 3 18 18M9 9v3a3 3 0 0 0 5.2 2M9 5a3 3 0 0 1 6 1v4M5 10v2a7 7 0 0 0 11.5 5.4M19 10v2m-7 7v3m-4 0h8';
function TvWaveform({orbit=false}) {
  const api = window.vVoiceTV;
  const audio = useSyncExternalStore(api.subscribe, api.getAudio, api.getAudio);
  const values = [...Array(Math.max(0,24-audio.levels.length)).fill(0),...audio.levels];
  return <span className={`tv-wave ${orbit?'tv-wave-orbit':''}`} role="img" aria-label={audio.source==='output'?'V 的语音波形':audio.source==='input'?'你的语音波形':'当前安静'}>
    {values.map((value,index)=><i key={index} style={{height:(orbit?Math.round(2+value*.18):2+value*.42)+'px',opacity:.38+.62*index/23,...orbit?{'--angle':((index<12?58:238)+(index%12)*5.45)+'deg'}:{}}} />)}
  </span>;
}
function TvIsland({state,actions,status}) {
  const api=window.vVoiceTV, layout=state.tvLayout;
  const documentRequested=useRef(false), previousCall=useRef(state.call);
  const connected=state.call==='connected', active=state.call!=='idle';
  const latestDocument=[...state.transcript.history,...state.transcript.current].some(row=>row.document);
  const change=value=>api.setLayout(value,api.snapshot);
  useEffect(()=>{const before=previousCall.current;previousCall.current=state.call;
    if(state.call==='idle'&&state.homeNoteTone==='error')change('medium');
    else if(before!==state.call){if(state.call==='idle')change('compact');else if(before==='idle'&&layout==='compact')change('medium');}
  },[state.call,state.homeNoteTone]);
  const expand=(openDocument=false)=>{documentRequested.current=openDocument===true;change('full');};
  useEffect(()=>{if(layout==='full'&&documentRequested.current){documentRequested.current=false;requestAnimationFrame(()=>[...document.querySelectorAll('.content-card')].at(-1)?.click());}},[layout]);
  useEffect(()=>{const id=requestAnimationFrame(()=>api.focusPrimary());return()=>cancelAnimationFrame(id);},[layout,state.call,state.dial.disabled]);
  if(layout==='full')return state.reading?null:<button type="button" className="tv-return" data-tv-control="return"
    data-tv-primary={active||undefined} aria-label="收起到桌面" onClick={()=>change('compact')}><Icon d="m7 10 5 5 5-5"/><span>收起</span></button>;
  if(layout==='compact')return <button type="button" className="tv-compact tv-avatar-action" data-tv-control="compact" data-tv-primary aria-label={!active?'和 V 直接通话':`展开 V，${api.snapshot.label}`} onClick={()=>{if(!active){change('medium');actions.dial();}else expand();}}/>;
  const error=status&&['error','warn','action'].includes(status.kind)||state.homeNoteTone==='error';
  return <section className="tv-island tv-avatar-dock" aria-label="V 通话">
    {connected&&<TvWaveform orbit/>}
    <button type="button" className="tv-avatar-action tv-avatar-large" data-tv-control={active?'expand':'dial'} data-tv-primary={!active&&!error||undefined} aria-label={connected?'展开对话':state.dial.disabled?'正在准备连接':error?'重新呼叫 V':'和 V 直接通话'} disabled={active&&!connected||!active&&state.dial.disabled} onClick={connected?expand:actions.dial}/>
    {(active||latestDocument||error)&&<div className="tv-dock-actions">
      {connected&&<button type="button" className="tv-round" data-tv-control="expand" data-tv-primary aria-label="进入全屏" onClick={()=>expand()}><Icon d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/></button>}
      {connected&&<button type="button" className={`tv-round tv-speaker ${state.outputMuted?'is-muted':''}`} data-tv-control="speaker" aria-label={state.outputMuted?'恢复 V 的声音':'关闭 V 的声音'} aria-pressed={state.outputMuted} onClick={actions.speaker}><Icon d={state.outputMuted?SPEAKER_OFF:SPEAKER}/></button>}
      {connected&&<button className="tv-round tv-call tv-end" type="button" data-tv-control="end" aria-label="挂断通话" onClick={actions.hangup}><Icon d={HANG}/></button>}
      {active&&!connected&&<button className="tv-text-action" type="button" data-tv-control="end" data-tv-primary onClick={actions.hangup}>取消呼叫</button>}
      {!active&&error&&<button className="tv-text-action" type="button" data-tv-control="dial" data-tv-primary disabled={state.dial.disabled} onClick={actions.dial}>重新呼叫</button>}
      {!active&&latestDocument&&<button type="button" className="tv-expand" data-tv-control="expand" onClick={()=>expand(true)}><span>查看方案</span><Icon d="M8 5h11v11M19 5 5 19"/></button>}
    </div>}
  </section>;
}

const mmss = seconds => String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
// A live broadcast is one more work on the board: the same frame, sketch and caption as a
// picture or a video being made, with REC on the picture and the shot that is playing under it.
function ImprovStage({show, actions}) {
  const video = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [waited, setWaited] = useState(0);
  const [blocked, setBlocked] = useState(false);
  const [caption, setCaption] = useState(null);
  const [shape, setShape] = useState(16 / 9);
  const nextCue = useRef(null);
  useLayoutEffect(() => { nextCue.current = show.cue; }, [show.cue]);
  // A cue's words can arrive after its frame (a host caption follows the receipt).
  useEffect(() => { if (caption && show.cue?.version === caption.version && show.cue.text !== caption.text) setCaption(show.cue); }, [show.cue]);
  useEffect(() => {
    if (playing) return;
    const since = Date.now(), timer = setInterval(() => setWaited(Math.floor((Date.now() - since) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [playing]);
  useEffect(() => {
    const element = video.current;
    let active = true, frame, version = 0;
    setPlaying(false); setBlocked(false);
    element.srcObject = show.stream ?? null;
    if (!show.stream) return;
    // The embedded peer and this visible video share the RTP clock. A cue
    // arriving between two paints stays hidden until its frame reaches here.
    const present = (_now, metadata) => {
      if (!active || !element.videoWidth) return;
      setPlaying(true); setSeconds(Math.floor(metadata?.mediaTime ?? element.currentTime)); setBlocked(false); setShape(element.videoWidth / element.videoHeight);
      const cue = nextCue.current;
      if (cue && cue.version > version && (cue.rtp == null || metadata?.rtpTimestamp == null ||
          ((metadata.rtpTimestamp - cue.rtp) >>> 0) < 0x80000000)) {
        version = cue.version; setCaption(cue);
      }
    };
    const tick = (time, metadata) => { present(time, metadata); if (active) frame = element.requestVideoFrameCallback(tick); };
    const fallback = () => { if (element.readyState >= 2 && !element.paused) present(); };
    if (element.requestVideoFrameCallback) frame = element.requestVideoFrameCallback(tick);
    else element.addEventListener('timeupdate', fallback);
    element.play().catch(() => { if (active) setBlocked(true); });
    return () => {
      active = false;
      if (frame != null) element.cancelVideoFrameCallback(frame);
      element.removeEventListener('timeupdate', fallback);
      element.srcObject = null;
    };
  }, [show.stream]);
  return <figure className="board-work improv-stage" data-kind="live" data-state={playing ? 'live' : 'making'} aria-label="即兴直播">
    <div className="board-work-frame" style={{'--shape': shape}}>
      {show.imageUrl && !playing && <img className="board-work-under" src={show.imageUrl} alt="" decoding="async"
        onLoad={e => { if (!video.current?.videoWidth) setShape(e.target.naturalWidth / e.target.naturalHeight); }} />}
      {!playing && <div className="board-work-sketch" data-over={show.imageUrl ? 'true' : undefined}>
        <i /><i /><i />
        {blocked ? <button type="button" className="board-report" onClick={() => video.current.play().catch(() => setBlocked(true))}>点一下开始播放</button>
          : <p>{show.stream ? '第一幕马上到' : '正在连线直播'}<span> · {waited} 秒</span></p>}
      </div>}
      <video ref={video} id="improvVideo" className="board-work-print" data-loaded={playing || undefined} playsInline muted autoPlay />
      {playing && <span className="improv-rec" role="timer" aria-label={'正在直播，已录制 ' + mmss(seconds)}><i />REC <time>{mmss(seconds)}</time></span>}
      {playing && <button type="button" className="board-work-sound" data-quiet={show.muted || undefined} aria-pressed={!show.muted}
        aria-label={show.muted ? '恢复直播声音' : '静音直播声音'} onClick={actions.toggleImprovSound}>
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" />{show.muted ? <path d="m16 9.5 5 5M21 9.5l-5 5" /> : <path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11" />}</svg>
      </button>}
    </div>
    <figcaption>
      {show.name && <span className="board-work-name">{show.name}</span>}
      <small>{playing ? 'V 主持的直播 · 说下一幕就能改' : '用这张开场'}</small>
      <button type="button" className="improv-end" onClick={actions.endImprov}>收播</button>
    </figcaption>
    <p className="improv-cue" aria-live="polite" key={caption?.version ?? 0}>{playing && caption?.text ? caption.text : show.note || ''}</p>
  </figure>;
}

const skipLabels = {context:'疑似旁话', voice:'其他声线', aside:'连续旁话', unconfirmed:'未确认', unavailable:'未能判断'};
// The transcript and the list of recently heard phrases reflow during a
// call. Keep the consent buttons outside the moving list, and never treat
// a tap on the conversation as a recording decision.
function RecordingConsent({onCancel, onStart}) {
  const dialog=useRef(null);
  useLayoutEffect(()=>{
    const node=dialog.current;
    node.showModal();
    return ()=>node.close();
  },[]);
  return createPortal(<dialog ref={dialog} className="session-dialog recording-consent"
      aria-labelledby="recordTitle" aria-describedby="recordTerms" onCancel={onCancel}>
    <h2 id="recordTitle">开始录制本次通话？</h2>
    <p id="recordTerms">{recordingNote}</p>
    <p className="record-hint">当前未录音。确认后，看到「录音中」才算开启。挂断或断线时自动保存。</p>
    <div className="record-choices">
      <button type="button" onClick={onCancel}>取消</button>
      <button type="button" className="record-start" onClick={onStart}>同意并开始录音</button>
    </div>
  </dialog>,document.body);
}

function Listening({data, now, actions, muted, duration}) {
  const [open,setOpen]=useState(false);
  const [peek,setPeek]=useState(null);
  const host=useRef(null), trigger=useRef(null);
  const rows=data.missed.filter(row=>now-row.at<30000);
  const selected=rows.find(row=>row.id===peek?.id);
  const matched=data.reference==='matched';
  const sample=!matched && data.reference==='sample' && data.until>now;
  const absent=data.lane==='absent'||data.hint==='unavailable';
  const [confirm,setConfirm]=useState(false);
  const recording=data.record==='recording', requested=data.record==='requested';
  const recordingLabel=recording?'录音中':requested?(now-data.recordAt<4000?'正在开启录音':'录音未确认'):
    ({saving:'正在保存录音',saved:'录音已保存',unavailable:'录音不可用',error:'录音未保存',empty:'未录到声音'})[data.record];
  const recent=data.ignored!=null && now-data.ignored<3200;
  const status=muted?'已静音':absent?'普通收音':recent?'略过一句':
    data.room && data.people>1 ? data.people+' 条声线' :
    matched?'声线已识别':data.room?'识别声线中':sample?'正在匹配':'收音';
  const title=(recordingLabel?recordingLabel+'，':'')+status;
  const close=()=>{setOpen(false);trigger.current?.focus();};
  useEffect(()=>{if(data.record!=='available')setConfirm(false);},[data.record]);
  useEffect(()=>{
    if(!open)return;
    function away(e){if(!host.current?.contains(e.target))setOpen(false);}
    function escape(e){if(e.key==='Escape'){setOpen(false);trigger.current?.focus();}}
    function hide(){if(document.hidden)setOpen(false);}
    document.addEventListener('pointerdown',away);
    document.addEventListener('focusin',away);
    document.addEventListener('keydown',escape);
    document.addEventListener('visibilitychange',hide);
    return ()=>{
      document.removeEventListener('pointerdown',away);
      document.removeEventListener('focusin',away);
      document.removeEventListener('keydown',escape);
      document.removeEventListener('visibilitychange',hide);
    };
  },[open]);
  useEffect(()=>{
    if(!open||!selected){setPeek(null);return;}
    const id=selected.id;
    const cancel=actions.inspectListening?.(id,text=>setPeek({id,text}));
    const timer=setTimeout(()=>setPeek(null),Math.max(0,Math.min(8000,selected.at+30000-Date.now())));
    return ()=>{cancel?.();clearTimeout(timer);};
  },[open,selected?.id,actions]);
  return <div className="ear" ref={host}>
    <button className="ear-toggle" ref={trigger} type="button" aria-expanded={open}
      aria-label={'通话时长 '+duration+'，'+title+'，收音详情'} aria-controls={open?'ear-details':undefined}
      data-tone={muted||absent?'quiet':matched?'teal':'iris'} onClick={()=>setOpen(!open)}>
      <time className="call-clock">{duration}</time>
      {recordingLabel && <span className="ear-live" role="status">{recording && <i className="record-dot"/>}{recordingLabel}</span>}
      <span className="ear-state"><Icon d={WAVE}/>{status}</span>
      <svg viewBox="0 0 12 12" aria-hidden="true" className="ear-chevron" fill="none"><path d="m2 4 4 4 4-4"/></svg>
    </button>
    {confirm && data.record==='available' && <RecordingConsent
      onCancel={()=>setConfirm(false)}
      onStart={()=>{setConfirm(false);actions.recordListening(true);}}/>}
    {open && <section id="ear-details" className="ear-panel" aria-label="本次通话的收音详情">
      <header><h2>通话收音</h2><button type="button" aria-label="关闭收音详情" onClick={close}>×</button></header>
      {data.lane!=='absent' && <>{data.reference!=='off' && <div className="ear-line"><span>{data.room?'你的声线':'声线'}</span><strong>{muted?'已静音':absent?'暂不可用':matched?'已识别':data.room&&data.people?'正在确认':sample?'正在匹配':'等待识别'}</strong></div>}
      {data.room && <div className="ear-line"><span>说话人</span><strong>{absent?'普通收音':data.people?data.people+' 条声线':'正在区分'}</strong></div>}
      {data.listeningRows!=null
        ? <div className="ear-line"><span>仅倾听</span><strong>{data.listeningRows?'当前记录中 '+data.listeningRows+' 句':'暂无'}</strong></div>
        : <div className="ear-line"><span>旁话</span><strong>{data.filtered!=null && now-data.filtered<1800?'分离中':recent?'刚略过一句':data.count?'已略过 '+data.count+' 句':'暂无略过'}</strong></div>}
      {rows.map(row=><button className="ear-row" key={row.id} type="button"
        aria-expanded={selected===row} onClick={()=>setPeek(selected===row?null:{id:row.id})}>
        <time>{row.time}</time><span>{roomSpeaker(data,row.person ?? null)?.label ?? skipLabels[row.reason]??'未接话'}</span><small>{selected===row?'收起':'查看'}</small>
        {selected===row && <span className="ear-quote">{peek.text||'正在读取…'}</span>}
      </button>)}
      {rows.length>0 && <p>仅展示最近 30 秒内的三句。</p>}</>}
      {data.record && <div className="ear-record">
        {data.record==='available' ? <button className="ear-action" type="button" aria-haspopup="dialog"
          onClick={()=>{close();setConfirm(true);}}><i className="record-dot"/>录制本次通话…</button>
        : requested ? <><span role="status">等待服务器确认，显示“录音中”后才算开启。</span>
          <button type="button" className="ear-action" onClick={()=>actions.recordListening(false)}>停止录音请求</button></>
        : recording ? <button className="ear-action" type="button" onClick={()=>actions.recordListening(false)}><i className="record-stop"/>停止并保存<time>{clock(now-data.recordAt)}</time></button>
        : <span role="status">{{saving:'录音保存中…',saved:'已保存 · 长期保留',empty:'没有录到声音',error:'录音未保存',unavailable:'录音暂不可用'}[data.record]}</span>}
      </div>}
    </section>}
  </div>;
}

function CallPage({view, actions, options}) {
  const state = useView(view);
  const active = state.call !== 'idle';
  // Dialing keeps the home scene: the same red circle turns into "cancel".
  const dialing = state.call === 'dialing', inCall = active && !dialing;
  const now = useNow(active);
  const viewport = useViewport();
  const [history, setHistory] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [accessOpen,setAccessOpen]=useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [controlsHeight, setControlsHeight] = useState(0);
  // The caller can put one picture away; the next new picture comes back.
  const [boardHidden, setBoardHidden] = useState(null);
  const main = useRef(null);
  const status = resolveStatus(state, now);
  const working = state.tasks.length > 0;
  const work = workLine(state,now);
  const attachments = usePhotoMessages(state, actions, inCall);
  const firstNow = splitTurns(state.transcript, attachments.rows).now[0]?.key;
  useEffect(() => { if (!active) { setHistory(false); setSheet(false); setBoardHidden(null); } }, [active]);
  useEffect(() => { setOverflow(false); }, [firstNow]);
  useEffect(() => { if (main.current) main.current.inert = state.reading; }, [state.reading]);
  // Long replies borrow room from the portrait; the keyboard does the same.
  // Desktop keeps the two-column page: V's stage on the left, the full
  // conversation in a chat panel on the right. Phones get the stacked stage.
  const wide = viewport.width >= 701;
  const width = Math.min(viewport.width, 560), {height} = viewport;
  const compact = inCall && !wide && (overflow || height < 560 || state.composer.open && height < 700);
  // A lesson on the call (a goal of the call's): its screens are pages of the call's own board, drawn and followed as
  // any page is; the page adds only the explain / silent switch.
  const lessonState = inCall ? state.lessonState : null;
  const scene = inCall && (!state.tvHost || state.tvLayout === 'full') && (state.board?.blocks.length || state.board?.title) ? state.board : null;
  const app = inCall ? state.boardApp : null;
  useEffect(()=>{ if (app) { setBoardHidden(null); setHistory(false); } },[app?.id]);
  const currentScene = scene || (inCall && (app || state.improv || state.recordings?.length) ? liveOnlyScene : null);
  // On phones the board normally leaves just a one-line caption. Reveal
  // the conversation for a newly attached photo, not on each board update.
  const latestPhoto = attachments.rows.at(-1)?.key;
  useLayoutEffect(() => {
    if (latestPhoto && currentScene && !wide) setHistory(true);
  }, [latestPhoto]);
  const board = !boardHidden && !(history && !wide) ? currentScene : null;
  const [cameraOpen,setCameraOpen] = useState(false);
  const cameraHost = useRef(null), historyBeforeCamera = useRef(false);
  const cameraVisible = cameraOpen && inCall && state.composer.enabled && state.cameraForeground !== false && !state.reading;
  useEffect(() => { setCameraOpen(false); }, [state.callStartedAt]);
  useEffect(() => { if (!inCall || state.cameraForeground === false || state.reading || !state.composer.enabled) setCameraOpen(false); }, [inCall,state.cameraForeground,state.reading,state.composer.enabled]);
  const showCamera = open => {
    if (open && state.reading) document.getElementById('readerBack')?.click();
    if (open) { if (!cameraOpen) historyBeforeCamera.current = history; setHistory(false); }
    else setHistory(historyBeforeCamera.current);
    setCameraOpen(open);
  };
  // A picture or clip that finishes while the camera covers the board: a chip on the camera, and a
  // tap returns to the board where it is (call of 12/01: a video went up behind the camera, unseen).
  // (12/04: shown on the viewfinder itself, in its lower right corner, from the moment it is being made.)
  const works = state.boardAssets ? [...state.boardAssets.assets.values()].filter(item => (item.state === 'ready' || item.state === 'making') && (item.kind === 'image' || item.kind === 'video')) : [];
  const worksAtCamera = useRef(null);
  useEffect(() => { if (!cameraVisible) worksAtCamera.current = null; else worksAtCamera.current ??= new Set(works.filter(item => item.state === 'ready').map(item => item.id)); }, [cameraVisible, works.map(item => item.id + item.state).join(' ')]);
  const newWork = cameraVisible && worksAtCamera.current ? works.findLast(item => !worksAtCamera.current.has(item.id)) ?? null : null;
  // The result's document row: shown once its picture is on the viewfinder, as the conversation would show it.
  const workDocument = newWork?.state === 'ready' ? [...state.transcript.history, ...state.transcript.current].findLast(row => row.document && row.callId)?.callId : undefined;
  const cameraResult = newWork ? {id:newWork.id, kind:newWork.kind, state:newWork.state, url:newWork.url,
    poster:newWork.kind === 'image' ? newWork.url && previewImageUrl(newWork.url, 240) : state.boardAssets.assets.get(newWork.from)?.url && previewImageUrl(state.boardAssets.assets.get(newWork.from).url, 240),
    open:() => { options.boardWorks?.pick?.(newWork.id); setBoardHidden(null); showCamera(false); },
  } : null;
  // Shown once the card for the finished work is up and its result row has come (either may come first), as a row in
  // the conversation counts as shown once it is rendered (the service waits 2.5 s; the picture may load later).
  const acked = useRef(new Set());
  useEffect(() => {
    if (!workDocument || newWork?.state !== 'ready' || acked.current.has(workDocument)) return;
    acked.current.add(workDocument); options.onDocumentShown?.(workDocument);
  }, [workDocument, newWork?.id, newWork?.state]);
  const owner = inCall && state.directVision && state.models.some(m => m.id === state.model && m.directVision) ? actions.cameraOwner?.() : null;
  const viewPhoto = useCallback((query,src) => {
    if (!owner || cameraOpen || state.cameraForeground === false) return;
    let current = true;
    const send = async () => {
      const url = src || await options.loadBoardPhoto?.(query);
      if (!current || !url || actions.cameraOwner?.() !== owner) return;
      const image = new Image();
      image.src = url;
      await image.decode();
      if (!current) return;
      const jpeg = await frameJpeg(image,image.naturalWidth,image.naturalHeight);
      if (current && actions.cameraOwner?.() === owner) await actions.cameraFrame?.(jpeg,owner,{still:true});
    };
    void send().catch(() => {});
    return () => { current = false; };
  },[owner,cameraOpen,state.cameraForeground,options.loadBoardPhoto,actions]);
  const focusedPhoto = autoSharedPhoto(scene, modelTraits(state.model));
  const lastBoardFocus = useRef(null);
  useEffect(() => {
    if (!owner || !focusedPhoto) { lastBoardFocus.current = null; return; }
    if (lastBoardFocus.current?.owner === owner && lastBoardFocus.current.query === focusedPhoto) return;
    lastBoardFocus.current = {owner,query:focusedPhoto};
    return viewPhoto(focusedPhoto);
  }, [owner,focusedPhoto,viewPhoto]);
  useEffect(() => { if (state.improv?.id) setBoardHidden(null); }, [state.improv?.id, state.improv?.focus]);
  // What V is saying in answer to the caller's latest words: shown on a page that has nothing on it yet.
  const replyRows = [...state.transcript.history, ...state.transcript.current].filter(row => !row.document && row.text?.trim()).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const lastUser = replyRows.findLastIndex(row => row.role === 'user' && !row.listenOnly && !row.notForV);
  const caption = replyRows.slice(lastUser + 1).filter(row => row.role === 'assistant').map(row => row.text.trim()).join(' ');
  // Where the voice last was in a reply (the line stays there once V stops speaking).
  const heard = useRef(null);
  if (state.boardSpoken?.reply && Number.isFinite(state.boardSpoken.said)) heard.current = {reply: state.boardSpoken.reply, said: state.boardSpoken.said};
  // Keep the sentence under playback when a bystander finishes mid-reply.
  const captionRows = state.voice === 'speaking' ? replyRows.filter(row => !row.listenOnly && !row.notForV) : replyRows;
  const spokenLine = boardNowLine(captionRows, state.boardSpoken, heard.current);
  const line = callCaption(state, captionRows, spokenLine, cameraVisible || Boolean(lessonState) || !board?.cue);
  const shortCaption = !wide && !history && (cameraVisible || Boolean(board));
  // The report's card is in the conversation; under a cue page on a phone the conversation is one line,
  // so it is opened first (11/15: the button did nothing).
  const openReport = () => {
    const card = () => [...document.querySelectorAll('.content-card')].at(-1);
    if (card()) { card().click(); return; }
    setHistory(true);
    // (Back to the page once the report is open: closing it returns to the picture, not the list.)
    requestAnimationFrame(() => requestAnimationFrame(() => { card()?.click(); setHistory(false); }));
  };
  // With a picture up, the picture is the subject and V sits beside it.
  // (In class on a wide screen V is the page's second subject, beside the lesson: large, under it at the left.)
  const size = !inCall ? Math.min(width * .72, height * .4, 300)
    : lessonState && !cameraVisible ? (wide ? Math.min(164, viewport.width * .135, height * .21) : 44)
    : (cameraVisible || board) ? (wide ? Math.min(92, height * .13) : 48)
    : wide ? Math.min(viewport.width * .26, height * .48, 360)
    : history ? 52 : compact ? Math.min(width * .38, height * .2, 150) : Math.min(width * .62, height * .3, 250);
  const openTasks = working ? () => setSheet(true) : undefined;
  const latchOverflow = useCallback(() => setOverflow(true), []);
  const voice = state.call === 'dialing' ? 'dialing' : status?.key === 'voice' ? (status.thinking ? 'thinking' : state.voice === 'speaking' ? 'speaking' : status.who ? 'hearing' : 'listening') : state.voice === 'speaking' ? 'speaking' : 'listening';
  const showListening = Boolean(state.call==='connected' && state.listening && !state.tvHost && (!cameraVisible || !wide) && !state.reading);
  const duration = state.callStartedAt ? clock(now-state.callStartedAt) : '0:00';
  const callInfo = showListening && <Listening data={state.listening} now={now} duration={duration} muted={state.muted} actions={actions} />;
  const dock = (
    <>
      {inCall && <StatusLine status={status} onTask={openTasks} actions={actions} />}
      {inCall && <Controls attachments={attachments} key={state.callStartedAt} state={state} actions={actions} camera={false} onCamera={showCamera} />}
    </>
  );
  return (
    <>
      {state.tvHost&&<TvIsland state={state} actions={actions} status={status}/>}
      <SessionSheet state={state} actions={actions}/>
      {accessOpen&&!active&&<AccessSheet state={state} actions={actions} onClose={()=>setAccessOpen(false)}/>}
      {/* The iOS App has its own native settings (and dials natively): no page settings there. */}
      {settingsOpen && !state.nativeSettings && <SettingsSheet state={state} actions={actions} onClose={() => setSettingsOpen(false)} />}
      {!active && !state.nativeSettings && <button id="settingsOpen" className="settings-trigger" type="button" aria-haspopup="dialog" onClick={() => setSettingsOpen(true)}>{GEAR}设置</button>}
      <button id="changelogOpen" className="changelog-trigger" type="button" aria-haspopup="dialog" aria-controls="changelogDialog" aria-expanded="false" hidden={active}>
        <Icon d={SPARK} />更新日志
      </button>
      <main ref={main} className="call-page" data-call={state.call} data-confirmation={Boolean(state.confirmation)} data-voice={voice} data-work={String(working || Boolean(work))}
        data-alert={status && ['error', 'warn'].includes(status.key) ? status.key : undefined} data-history={String(!wide && history)} data-compact={String(compact)}
        data-camera={cameraVisible || undefined} data-app-page={app && board && !cameraVisible ? "true" : undefined} data-board={cameraVisible || board ? 'true' : undefined} data-lesson={lessonState ? 'true' : undefined}
        style={{'--avatar-size': Math.round(size) + 'px', '--controls-height': Math.ceil(controlsHeight) + 'px'}}>
        {state.call==='connected' && state.listening?.record==='recording' && ((cameraVisible && !showListening) || state.reading) &&
          <button type="button" className="ear-recording" aria-label="录音中，停止并保存" onClick={()=>actions.recordListening(false)}>● 录音中 · 停止</button>}
        {state.call==='connected' && state.localListening && <>
          <button type="button" className="review-bookmark" aria-label="记下刚才的声音，挂断后回听" onClick={actions.bookmarkLocalReview}>
            <Icon d="M6 5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16l-6-4-6 4Z"/>
            记下刚才{state.localBookmarks>0 && <span aria-live="polite">{state.localBookmarks}</span>}
          </button>
          <button type="button" className="ear-recording review-capturing" aria-label="本页回听已开启，停止并清空插话片段" onClick={actions.discardLocalReview}>● 回听 · 清空停用</button>
        </>}
        <header className="topbar" data-footer={showListening || undefined} aria-live="off">
          {!showListening && (state.call==='connected' || state.call==='ending') && <time className="call-clock">{duration}</time>}
          {currentScene && !board && !cameraVisible && !history && <button type="button" className="board-open" onClick={() => setBoardHidden(null)}>{lessonState ? '看课件' : '看画面'}</button>}
        </header>
        {lessonState && wide && <LessonMode state={state} actions={actions} />}
        {lessonState && wide && <div className="lesson-captions" aria-live="polite"><SpokenCaption line={line} /></div>}
        <section className="stage" aria-label="V">
          <Avatar key="portrait" onTap={openTasks} tone={voice === 'hearing' ? status.who.tone : null} label={working ? state.tasks.every(task=>task.execution==='foreground')?'查看当前任务':'查看后台任务' : 'V'} />
          {!inCall && (
            <div className="home">
              <a className="avatar-name" href={`./${window.location.search}`} aria-label="V 通话首页">V</a>
              <h1 className="sr-only">和 V 通话</h1>
              {dialing ? (
                <>
                  <button id="stop" className="dial dialing" type="button" aria-label={state.stopLabel} title={state.stopLabel} onClick={actions.hangup}><Icon d={HANG} /></button>
                  <span id="badge" className="home-badge dialing-note" role="status">{state.badge}</span>
                </>
              ) : state.entry&&!state.confirmation ? <EntryNotice entry={state.entry} /> : (
                <>
                  {state.confirmation?<InlineConfirmation value={state.confirmation} actions={actions}/>:<><GrokPicker state={state} actions={actions} /></>}
                  <button id="start" className={`dial${state.confirmation?' confirmation-dial':''}`} type="button" disabled={state.confirmation?state.confirmation.phase!=='failed':state.dial.disabled} aria-label={state.confirmation?(state.confirmation.phase==='failed'?'重试身份确认':'等待飞书确认'):state.dial.label} title={state.dial.label} onClick={state.confirmation?actions.connectIdentity:actions.dial}><Icon d={PHONE} /></button>
                  {state.confirmation?<div className="confirmation-actions"><button type="button" disabled={state.confirmation.phase==='cancelling'} onClick={actions.skipConfirmation}>访客通话</button></div>:<>
                  <ModelPicker state={state} actions={actions} />
                  {state.localNext && modelTraits(state.model).transport==='ultra' && <button className="record-armed" type="button" onClick={()=>actions.armLocalReview(false)}>● 下一通本页回听 · 取消</button>}
                  {state.recordNext && modelTraits(state.model).transport==='ultra' && <button className="record-armed" type="button" onClick={()=>actions.armRecording(false)}>● 下一通将录音 · 取消</button>}
                  {/* (Ready to dial is what the dial itself says: the line is kept for when something is not ready.) */}
                  {state.badge !== '可以拨号' && <span id="badge" className="home-badge" role="status">{state.badge}</span>}
                  <IdentitySummary context={state.accessContext} onClick={state.nativeSettings?undefined:()=>setAccessOpen(true)}/>
                  {state.nativeSettings&&!state.accessContext&&state.entrySummary&&<span className="access-summary">{state.entrySummary}</span>}
                  {state.accountLoginHref&&!state.accountLabel&&(state.confirmationAvailable?<button type="button" className="home-note identity-connect" onClick={actions.connectIdentity}>连接飞书身份</button>:<a className="home-note" href={state.accountLoginHref}>连接飞书账号</a>)}
                  {state.homeNote && <p className="home-note" data-tone={state.homeNoteTone} role="status">{state.homeNote}</p>}
                  </>}
                </>
              )}
            </div>
          )}
          {inCall && !state.reading && <StatusLine status={status} onTask={openTasks} actions={actions} />}
          {lessonState && !wide && <LessonMode state={state} actions={actions} />}
        </section>
        {inCall && <div className="camera-slot" ref={cameraHost} hidden={!cameraVisible}>
        </div>}
        {(app || board && !cameraVisible) && <Board app={app} hidden={Boolean(app && (!board || cameraVisible || state.reading))} tv={state.tvHost} scene={currentScene} recordings={state.recordings} liveId={state.improv?.id} liveFocus={state.improv?.focus} liveMedia={state.improv && <ImprovStage key={state.improv.id} show={state.improv} actions={actions}/>} canvas={state.boardCanvas} spoken={state.boardSpoken} caption={caption} loadPhoto={options.loadBoardPhoto} onClose={() => setBoardHidden(true)}
          works={state.boardAssets ? {...state.boardAssets, viewPhoto, visible:options.boardWorks?.visible, pick: options.boardWorks?.pick, shown: options.boardWorks?.shown, save: options.boardWorks?.save, viewing: options.boardWorks?.viewing, autoSound: options.boardWorks?.autoSound, film: options.boardWorks?.film, inline: options.boardWorks?.inline, act: state.composer.enabled ? text => void actions.steer(text) : null}
            : options.boardWorks?.save || options.boardWorks?.visible ? {viewPhoto,visible:options.boardWorks.visible,save: options.boardWorks.save, viewing: options.boardWorks.viewing, autoSound: options.boardWorks.autoSound, film: options.boardWorks.film} : null}
          onReport={[...state.transcript.history, ...state.transcript.current].some(row => row.document) ? openReport : null} />}
        {inCall && (
          <aside className="chat-panel" aria-label="聊天内容">
            {shortCaption
              ? <button type="button" className="board-now" data-working={work ? true : undefined} onClick={() => setHistory(true)} aria-label="查看全部对话">
                  <SpokenCaption line={line} />
                  {work && <WorkLine work={work} />}
                </button>
              : <Conversation attachments={attachments} now={now} actions={actions} work={work} photos={!wide && history && scene ? <ConversationPhotos scene={scene} canvas={state.boardCanvas} loadPhoto={options.loadBoardPhoto} works={{...state.boardAssets,...options.boardWorks,viewPhoto}} /> : null} state={state} options={options} history={wide || history} setHistory={setHistory} onOverflow={latchOverflow} wide={wide} />}
            {!state.reading && <Controls attachments={attachments} key={state.callStartedAt} state={state} actions={actions} camera={cameraVisible && cameraOpen} cameraHost={cameraHost} cameraResult={cameraResult} onCamera={showCamera} onHeight={setControlsHeight}>{callInfo}</Controls>}
          </aside>
        )}
      </main>
      {state.reading && document.getElementById('readerDock') && createPortal(dock, document.getElementById('readerDock'))}
      {sheet && working && <TaskSheet state={state} now={now} actions={actions} onClose={() => setSheet(false)} />}
    </>
  );
}

function SpokenCaption({line}) {
  return line && <span className="spoken-caption" data-who={line.who} data-ambient={line.ambient || undefined}>
    <b>{line.label}</b><span>{line.text}</span>
  </span>;
}

/** Renders synchronously so the call engine can bind its elements right after. */
function CallRoot({view, actions, options}) {
  const state = useView(view);
  // Before the class: the lesson's own cover. In class: the call page itself, with the lesson on it.
  if (state.lesson && (state.call === 'idle' || state.call === 'dialing') && !state.lessonState) return <LessonHome state={state} actions={actions} />;
  return <CallPage view={view} actions={actions} options={options} />;
}

export function mountCallUi(document, view, {actions, renderAssistant, onDocumentShown, loadBoardPhoto, boardWorks}) {
  const root = createRoot(document.getElementById('app'));
  flushSync(() => root.render(<CallRoot view={view} actions={actions} options={{renderAssistant, onDocumentShown, loadBoardPhoto, boardWorks}} />));
  return root;
}
