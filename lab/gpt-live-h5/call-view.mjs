import {orderedTranscriptRows} from './transcript-presentation.mjs';
import {emptyScene} from './board-scene.mjs';
// The page's single view state. app.js (the call engine) writes it; the React
// UI (ui-bundle.mjs) reads it. Pure data: no DOM, no network, no timers.

export const TRANSIENT_MS = 4000;
export const THINKING_MS = 12000;

const NORMAL = new Set(['拨号后，直接说话。', 'V 正在听，直接说话就好', '正在连接 V…']);
export const TASK_LABELS = Object.freeze({memory: '查记忆', web: '查询网页', calendar: '查日程', background: '后台处理'});

const WORK_LABELS = Object.freeze({
  catalog:'在找合适的工具', guide:'在看使用说明', files:'在翻项目文件', read:'在读文件',
  write:'在修改文件', run:'在运行程序', app:'在准备互动页面', use:'在调用工具',
  search:'在网上查资料', page:'在读网页原文', review:'在核对结果',
  document:'在写文档', save:'在保存内容', video:'视频正在生成', image:'图片正在生成',
});

// Keep a long creation visible when the caller asks a second question.
// Native tasks retain their own controls in the status line above the chat.
export function workLine(state, now = Date.now()) {
  if (state.call !== 'connected' || (!state.work?.length && !state.tasks.length)) return null;
  const runs = (state.work ?? []).filter(run => Object.hasOwn(WORK_LABELS,run.stage));
  const run = runs.find(r => r.stage === 'video' || r.stage === 'image') ?? runs.at(-1);
  const task = state.tasks.at(-1);
  if (!run && !task) return null;
  const phone = task && phonePresentation(task);
  const text = run ? WORK_LABELS[run.stage] : phone?.text ??
    (task.stage ? '正在' + task.stage : {web:'在网上查资料', memory:'在翻之前的记录', calendar:'在看日程'}[task.activity] ?? '在后台处理');
  const elapsed = now - (run ?? task).startedAt;
  return {text, canTalk:elapsed >= 10000 && !phone?.needsApproval && !state.muted};
}

/** A page status sentence, reduced to a few words for the one status line. */
export function messageDisplay(text, tone = 'info') {
  if (typeof text !== 'string' || !text || NORMAL.has(text)) return null;
  const full = text;
  if (/^正在结束通话/u.test(text)) return {kind: 'ending', text: '正在结束', spinner: true, full};
  if (/声音播放(被|已)暂停|恢复声音播放/u.test(text)) return {kind: 'action', text: '声音暂停', action: 'resume', actionLabel: '轻点恢复', full};
  if (/上一段语音还没确认结束/u.test(text)) return {kind: 'warn', text: '若无声音，请重拨', full};
  if (/正在恢复语音连接/u.test(text)) return {kind: 'warn', text: '恢复连接中', spinner: true, full};
  if (/语音尚未确认播完/u.test(text)) return {kind: 'notice', text: '可点挂断结束', full};
  if (tone === 'error') {
    const short = /语音服务报告错误/u.test(text) ? '语音服务出错' : /连接已中断/u.test(text) ? '连接已中断'
      : /麦克风/u.test(text) ? '请允许使用麦克风' : text;
    return {kind: 'error', text: short, action: 'redial', actionLabel: '重拨', full};
  }
  // A failed request inside a working call: say so, but the call goes on.
  if (tone === 'problem') return {kind: 'notice', tone: 'warn', text, full};
  if (tone === 'success') {
    const short = /补充内容已发送/u.test(text) ? '已发送' : /条件已交给原任务/u.test(text) ? '已交给后台'
      : /已请求取消/u.test(text) ? '已请求取消' : text;
    return {kind: 'notice', tone: 'success', text: short, transient: true, full};
  }
  return {kind: 'notice', text, full};
}

/** Speaker-routing events that change the status line; null clears it. */
export function speakerDisplay(value) {
  const full = value.message ?? '';
  if (value.type === 'speaker.error') {
    if (value.reason === 'farewell-no-audio') return {kind: 'notice', text: '告别没播出', action: 'hangup', actionLabel: '挂断', full};
    if (value.fatal || /重新拨号|重拨|已关闭|断开/u.test(full)) return {kind: 'error', text: '识别断开', action: 'redial', actionLabel: '重拨', full};
    return {kind: 'notice', text: '没听清，请再说一次', transient: true, full};
  }
  if (value.type === 'speaker.recovery') return {kind: 'notice', text: value.reason === 'mixed-speakers' ? '声音重叠，请轮流说' : '没听清，请再说一次', transient: true, full};
  if (value.type === 'speaker.asr-reconnecting') return {kind: 'warn', text: '识别恢复中', spinner: true, full};
  if (value.type === 'speaker.asr-recovered') return {kind: 'notice', tone: 'success', text: '识别已恢复', transient: true, full};
  if (value.type === 'speaker.end-accepted') return {kind: 'ending', text: '正在道别', spinner: true, full};
  if (value.type === 'speaker.end-revoked') return null;
  return undefined;
}

export const clock = ms => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

// A version-one iOS snapshot may still contain a stage from the first personal
// candidate. Decode only its exact protocol, never the caller's words.
export function phonePresentation(task) {
  const legacy = task.activity === 'background' && /^手机：(已交给手机(?:执行|上的 Poki)|有一步在等你在手机上确认，(?:确认后才能继续|确认前 Poki 不会继续)|那一步的确认已经处理了)(?:（已做 (\d{1,6}) 步）)?$/u.exec(task.stage ?? '');
  if (task.activity !== 'phone' && !legacy) return null;
  const needsApproval = task.stage === '等待本人确认' || Boolean(legacy && legacy[1].startsWith('有一步'));
  const connecting = task.stage === '连接手机';
  const step = legacy ? Number(legacy[2] ?? 0) : (Number.isSafeInteger(task.step) ? Math.max(0, task.step) : 0);
  return {needsApproval, connecting, step, text: needsApproval ? '请在手机上确认' : connecting ? '正在连接手机' : '正在操作手机'};
}

const live = (item, now) => item && (!item.transient || now - item.at < TRANSIENT_MS);

/**
 * One status line. Highest rank wins; nothing is stacked. Background work that
 * loses the line stays visible through the avatar's work pose.
 */
export function resolveStatus(state, now = Date.now()) {
  if (state.call === 'idle') return null;
  const message = live(state.message, now) ? state.message : null;
  const speaker = live(state.speaker.status, now) ? state.speaker.status : null;
  const pick = kind => [message, speaker].find(item => item?.kind === kind);
  for (const kind of ['error', 'warn', 'action']) {
    const item = pick(kind);
    if (item) return {key: kind, tone: kind, ...item};
  }
  if (state.call === 'ending' || pick('ending')) {
    const item = pick('ending') ?? {text: '正在结束', spinner: true, full: '正在结束通话'};
    return {key: 'ending', tone: 'notice', ...item};
  }
  const notice = pick('notice');
  if (notice) return {key: 'notice', tone: notice.tone ?? 'notice', ...notice};
  const tasks = state.tasks;
  if (tasks.length) {
    const approval = tasks.find(item => phonePresentation(item)?.needsApproval);
    const latest = approval ?? tasks.at(-1);
    const phone = phonePresentation(latest);
    if (phone && (tasks.length === 1 || approval)) {
      const full = [phone.text, phone.step ? '收到 ' + phone.step + ' 次进度更新' : '', '点按查看详情'].filter(Boolean).join('，');
      return {key:'task', tone:'task', phone:true, needsApproval:phone.needsApproval, text:phone.text, full, tappable:true};
    }
    const label = latest.stage ?? TASK_LABELS[latest.activity] ?? TASK_LABELS.background;
    const time = clock(now - Math.min(...tasks.map(task => task.startedAt)));
    const text = tasks.length > 1 ? `${tasks.length} 个任务` : `${label}中`;
    // A backend task runs on after the call ends: said where the caller looks, not only inside the task sheet.
    // Only a task handed to V in the backend (tool.call afterCall) goes on; a search or a lesson ends with the call.
    const afterCall = tasks.some(task => task.afterCall);
    // Where its result will be (the service says, from the call's entry): the caller learns here that it takes a while and
    // where to look later, so V need not say it (Tianyi 12/08). Without a place, only that hanging up is fine.
    const place = PLACE_LABELS[tasks.findLast(task => task.afterCall && PLACE_LABELS[task.resultsIn])?.resultsIn];
    const hint = !afterCall ? null : place ? `需要些时间 · 稍后在${place}看结果` : '挂断也会继续';
    return {key: 'task', tone: 'task', text, time, tappable: true, ...(hint ? {hint} : {}),
      full: `${tasks.every(task=>task.execution==='foreground')?'当前任务':'后台任务'}进行中：${tasks.length > 1 ? `${tasks.length} 个任务，最新` : ''}${label}，已进行 ${time}${afterCall?'；需要些时间，挂断电话也会继续'+(place?`，完成后结果发到${place}`:''):''}`};
  }
  return voiceStatus(state, now);
}

const PLACE_LABELS = {group: '飞书群里', direct: '飞书私聊里'};

export function roomSpeaker(data,n=data?.active) {
  if (!data?.room || !Number.isInteger(n) || n<1 || n>10) return null;
  return {label:n===data.primary?'你':'说话人 '+String.fromCharCode(64+n),tone:(n-1)%5};
}

function voiceStatus(state, now) {
  const who=!state.muted && state.callerCaption && roomSpeaker(state.listening);
  if (who && state.call==='connected' && state.voice!=='speaking')
    return {key:'voice',tone:'voice',text:'在听',who,full:'V 在听 '+who.label};
  if (state.call === 'dialing') return {key: 'voice', tone: 'voice', text: '正在连接', spinner: true, full: '正在连接 V'};
  if (state.voice === 'speaking') return {key: 'voice', tone: 'voice', text: '在说', full: 'V 在说话'};
  if (state.thinkingAt != null && now - state.thinkingAt < THINKING_MS) return {key: 'voice', tone: 'voice', text: '在想…', thinking: true, full: 'V 在想'};
  const speaker = state.speaker;
  if (speaker.listenOnly) return {key: 'voice', tone: 'voice', text: '只听不答', full: '旁聊，V 只听不答'};
  const person = speaker.lastSpeakerId && speaker.people.find(p => p.id === speaker.lastSpeakerId);
  if (person) return {key: 'voice', tone: 'voice', text: '在听', who: person, full: `V 在听 ${person.label}`};
  return {key: 'voice', tone: 'voice', text: '在听', full: 'V 在听，直接说话就好'};
}

/**
 * Earlier turns stay quiet; the current turn starts at the latest caller words
 * said to V. Side talk V did not take up (notForV, listenOnly) stays inside V's turn, so a
 * lesson keeps its place on screen instead of dropping into the quiet history.
 */
export function splitTurns(snapshot, photos = []) {
  const rows = orderedTranscriptRows(snapshot);
  // Native snapshots use call start + row index, not wall-clock time.
  // Anchor a photo to the last visible line without changing the transcript.
  for (let i = photos.length - 1; i >= 0; i--) {
    const photo = photos[i];
    const index = photo.after ? rows.findLastIndex(row => row.key === photo.after) + 1 : 0;
    rows.splice(index, 0, photo);
  }
  let start = rows.findLastIndex(row => row.role === 'user' && !row.notForV && !row.listenOnly);
  if (start < 0) start = rows.findLastIndex(row => row.role === 'user');
  if (start < 0) start = Math.max(0, rows.length - 1);
  while (start > 0 && rows[start - 1].role === 'user') start--;
  return {earlier: rows.slice(0, start), now: rows.slice(start)};
}

// Group only neighbouring, final, displayable lines. A private excerpt (skip)
// still requires an explicit tap. Recompute from the snapshot so a late
// listening.state/used puts the original line back in chronological order.
export function conversationItems(rows) {
  const items = [];
  for (const row of rows) {
    if (row.role === 'user' && row.complete && !row.skip && (row.listenOnly || row.notForV)) {
      if (!Array.isArray(items.at(-1))) items.push([]);
      items.at(-1).push(row);
    } else items.push(row);
  }
  return items;
}

export function callCaption(state, rows, spoken, allowTranscript = false) {
  if (state.callerCaption) return {
    who: 'user', text: state.callerCaption,
    label: roomSpeaker(state.listening)?.label ?? (state.listening?.room ? '听辨中' : '你'),
  };
  if (spoken?.who === 'v' && spoken.text) return { ...spoken, label: 'V' };
  // Cameras and stored lessons can run without a playback cursor.
  const last = rows.at(-1);
  if (allowTranscript && last?.role === 'assistant') return {who:'v', text:last.text, label:'V'};
  const row = rows.findLast(r => r.role === 'user');
  if (!row) return null;
  return {who: 'user', text: row.text, label: row.speaker || '你', ambient: Boolean(row.listenOnly || row.notForV)};
}

const speakerId = id => String(id).startsWith('speaker:') ? String(id) : 'speaker:' + id;

// The models whose voice the caller chooses in Settings: where each choice is kept in the view and
// in this browser. (Grok is a trial with its own picker on the home page; GPT Live One has one voice.)
export const VOICE_SLOTS = Object.freeze({
  'gemini-4-live': Object.freeze({state:'geminiLive',storage:'v.geminiLive.voice'}),
  seedrealtime: Object.freeze({state:'seedRealtime',storage:'v.seedRealtime.voice'}),
  seeduplex: Object.freeze({state: 'doubao', storage: 'v.doubao.voice'}),
  'gpt-live-11': Object.freeze({state: 'live11', storage: 'v.gptLive11.voice'}),
  'gpt-live-12': Object.freeze({state: 'live12', storage: 'v.gptLive12.voice'}),
});
/** The selected model's voices and the one that is on; an empty list where there is nothing to choose. */
export function voiceChoice(state) {
  const slot = VOICE_SLOTS[state.model], value = slot ? state[slot.state] : null, voices = value?.voices ?? [];
  return {model: state.model, voices, current: voices.find(voice => voice.id === value?.voice) ?? null};
}

export const INITIAL_VIEW = Object.freeze({
  call: 'idle', voice: 'idle', thinkingAt: null, callStartedAt: null,
  dial: {disabled: true, label: '拨号'}, stopLabel: '结束通话', badge: '连接中',
  statusText: '拨号后，直接说话。', statusTone: 'info', message: null, entry: null, homeNote: null, homeNoteTone: 'info',
  speaker: {multi: false, people: [], lastSpeakerId: null, listenOnly: false, status: null},
  tasks: [], work: [], cancelEnabled: false,
  transcript: {history: [], current: []},
  callerCaption: '', listening:null,
  composer: {enabled: false, open: false}, muted: false, outputMuted: false,
  models: [], model: 'seeduplex', modelDisabled: false,
  grok: {voices: [], voice: null, hint: '', listenHref: './compare', listenAvailable: false},
  live11: {voices: [], voice: null},
  live12: {voices: [], voice: null},
  geminiLive: {voices: [], voice: null},
  seedRealtime: {voices: [], voice: null},
  doubao: {voices: [], voice: null},
  reading: false,
  // The call board (board-scene.mjs); null until the director draws something.
  board: null,
  boardApp: null, // Live relay only. Never part of the recorded board.
  // Where V's voice is on the board (board-scene.mjs spokenProgress); null when V is not speaking.
  // Every page of the call's canvas ({zones, active}); null where there is only the one page.
  boardCanvas: null,
  boardSpoken: null,
  // The call's shelf of made things ({assets: Map by id, picked}; board-assets-client.mjs); null until there is one.
  boardAssets: null,
});

export function createCallView(initial = {}) {
  let state = {...INITIAL_VIEW, ...initial};
  const listeners = new Set();
  const set = patch => {
    const next = typeof patch === 'function' ? patch(state) : patch;
    if (!next || Object.keys(next).every(key => Object.is(state[key], next[key]))) return;
    state = {...state, ...next};
    // A drawing can follow the component. Bind to the first real sheet
    // once, without writing executable content into its scene or replay.
    const {boardApp, board} = state;
    // A whole report mustn't push a new image or film several screens
    // down. Keep the document on a neighbouring sheet in either order.
    if (boardApp?.renderDocument && (!boardApp.page || boardApp.page.serial === board?.serial) &&
        board?.blocks?.some(block => block.t === 'work')) {
      const page = {...emptyScene(), serial:'doc-' + boardApp.serial, title:boardApp.title};
      state.boardApp = {...boardApp, page};
    } else if (boardApp && !boardApp.page && (board?.title || board?.blocks?.length))
      state.boardApp = {...boardApp, page:board};
    for (const listener of listeners) listener();
  };
  return {
    get: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    set,
    boardEvent(value, receipt, now, renderMarkdown) {
      const {boardApp:old} = state;
      const board = state.board?.title || state.board?.blocks?.length ? state.board : null;
      const {action, id} = value;
      if (action === 'preparing') {
        const base = old ?? {id, title:'一起试试', page:board, fromBlank:!board};
        set({boardApp:{...base, draft:id, reading:value.reading}});
      } else if (action === 'discard') {
        if (old?.draft === id) set({boardApp:old.html || old.renderDocument ? {...old, draft:null, reading:false} : null});
      } else if (action === 'close') {
        set({boardApp:null});
        receipt({shown:false, text:'closed'});
      } else if (action === 'document' && typeof renderMarkdown === 'function' &&
                 typeof value.markdown === 'string' && value.markdown.trim()) {
        const title=value.markdown.trim().match(/^#{1,3}[ \t]+([^\n]+)/u)?.[1].trim().slice(0,48) || board?.title || '讲解资料';
        set({boardApp:{id,serial:id,page:board,fromBlank:!board,title,receipt,
          renderDocument:node=>renderMarkdown(node,value.markdown)}});
      } else if (action === 'open' && typeof value.html === 'string') {
        // A second open may only refine the caption. Acknowledge it with
        // the live state, without remounting the program or replaying a tap.
        const sameTitle = old?.title === value.title;
        const same = sameTitle && old?.html === value.html;
        // An aside can open another sheet while V is editing. Keep the
        // revised program on the sheet where the edit was announced.
        const keepSheet = same || old?.draft && (!old.html || sameTitle);
        const page = keepSheet ? old.page : board;
        const fromBlank = !page || old?.fromBlank && old.page?.serial === page.serial;
        set({boardApp:{id, serial:same ? old.serial : id, page, fromBlank, title:value.title, note:value.note,
          html:value.html, saved:value.saved, receipt,
          ...(value.asset && {asset:value.asset,loadAsset:value.loadAsset,film:value.film})}});
      } else if (old?.html && (action === 'click' || action === 'inspect')) {
        set({boardApp:{...old, id, button:value.button, until:now+3500, receipt}});
      } else receipt({shown:false,error:'not-open'});
    },
    listening(event, at = Date.now()) {
      const current = state.listening ?? {lane:'starting', missed:[], count:0};
      const {kind, reference, reason, id, via, voice, hint, left} = event;
      if (kind==='room') {
        set({listening:{...current,room:true,reference,hint,primary:event.person,
          ...(reference==='off'||reference==='waiting'?{active:null}:{})}});
      } else if (kind==='active') {
        set({listening:{...current,active:event.person??null}});
      } else if (kind==='participant') {
        let people=current.people??0;
        for(const n of [event.person,...(event.mixed??[]),...(event.spans??[]).map(s=>s.person)])
          if(Number.isInteger(n)&&n>0&&n<=10)people=Math.max(people,n);
        if(people) set({listening:{...current,people}});
      } else if (kind === 'lab') {
        set({listening:{...current,record:event.record,recordAt:event.record==='requested' ? at :
          event.record==='recording' ? (current.record==='recording' ? current.recordAt : at) : null}});
      } else if (kind==='used' && event.turnId) {
        const missed=current.missed.filter(x=>x.turnId!==event.turnId);
        if (missed.length!==current.missed.length) set({listening:{...current,missed,
          count:Math.max(0,current.count-1),ignored:missed[0]?.at ?? null}});
      } else if (kind === 'turn') {
        const missed = current.missed.filter(x => at-x.at < 30000);
        if (reason && Number.isSafeInteger(id)) missed.unshift({at, id, reason, ...(event.turnId?{turnId:event.turnId}:{}), ...(event.person?{person:event.person}:{}), time:clock(at-(state.callStartedAt ?? at))});
        set({listening:{...current, reference, until:at+(left || 0), hint, via, voice,
          ...(event.person?{people:Math.max(current.people??0,event.person)}:{}), count:current.count + (reason ? 1 : 0), missed:missed.slice(0,3), ignored:reason ? at : null}});
      } else if (kind === 'filtered') {
        if (['ready','observing'].includes(current.lane)) set({listening:{...current, filtered:at}});
      } else if (['raw','starting','absent','observing','ready','reset','failed'].includes(kind)) {
        set({listening:{...current, lane:kind, ...(reference ? {reference} : {}), filtered:null}});
      }
    },
    message(text, tone = 'info', now = Date.now()) {
      const display = messageDisplay(text, tone);
      set({statusText: text, statusTone: tone, message: display && {...display, at: now}, homeNote: state.call === 'idle' && display ? display.full : null, homeNoteTone: display?.kind === 'error' ? 'error' : 'info'});
    },
    voice(voice) {
      if (voice === state.voice) return;
      // V answering ends both "thinking" and an earlier listen-only aside.
      set(voice === 'speaking' ? {voice, thinkingAt: null, speaker: {...state.speaker, listenOnly: false}} : {voice});
    },
    thinking(now = Date.now()) { if (state.voice !== 'speaking') set({thinkingAt: now}); },
    speakerEvent(value, now = Date.now()) {
      const speaker = {...state.speaker, multi: true};
      if (Array.isArray(value.participants)) {
        const people = [...speaker.people];
        for (const person of value.participants) {
          if (!person?.id) continue;
          const id = speakerId(person.id), label = person.name ?? person.label ?? '说话人';
          const index = people.findIndex(p => p.id === id);
          if (index >= 0) people[index] = {...people[index], label};
          else people.push({id, label, tone: people.length % 5});
        }
        speaker.people = people;
      }
      let thinkingAt = state.thinkingAt;
      if (value.type === 'speaker.utterance' && value.turn?.speakerId !== undefined) {
        const id = speakerId(value.turn.speakerId);
        if (!speaker.people.some(p => p.id === id)) speaker.people = [...speaker.people, {id, label: 'Speaker ' + String.fromCharCode(65 + speaker.people.length), tone: speaker.people.length % 5}];
        speaker.lastSpeakerId = id;
        speaker.listenOnly = false;
      }
      if (value.type === 'speaker.decision') {
        speaker.listenOnly = value.shouldRespond === false;
        if (value.shouldRespond && state.voice !== 'speaking') thinkingAt = now;
      }
      const display = speakerDisplay(value);
      if (display !== undefined) speaker.status = display && {...display, at: now};
      set({speaker, thinkingAt});
    },
  };
}
