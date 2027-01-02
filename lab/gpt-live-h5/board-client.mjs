// Page side of the call board. Decides when the conversation has moved enough
// to ask the director for a picture, and applies the operations it streams
// back. Cosmetic like the avatar reactions: nothing here is awaited by speech,
// tools or the call itself, and a failed request only leaves the board as it was.
import {applyOp, emptyScene, loose, reworded, normalizeOp, normalizeScene, normalizeCanvas, speaksOf, spokenProgress, withCuesToCome, zoneId} from './board-scene.mjs';
import {orderedTranscriptRows} from './transcript-presentation.mjs';

export const BOARD_REQUEST_TIMEOUT_MS = 25000;
export const BOARD_PROGRESS_INTERVAL_MS = 1500;
const SETTLE_MS = 350;
// What V has said so far that is worth drawing from: whole sentences, and, of a long
// sentence V is still in, its clauses up to the last comma (a sentence can take seven
// seconds to say, and the page stood still for all of them). This was first done for a
// reply's first sentence only: after a short one ("好呀！") a long second sentence was not
// reported until its end, and on calls of 11/23 the page asked for nothing for 12 to 18 s.
const sentences = text => {
  const whole = text.match(/[^。！？.!?\n]+[。！？.!?\n]+/gu)?.join('').trim() ?? '';
  const clauses = text.match(/[^。！？.!?\n]*$/u)[0].match(/^[\s\S]*[，、：；,:;]/u)?.[0] ?? '';
  return Array.from(clauses.trim()).length >= 14 ? (whole + clauses).trim() : whole;
};
const signature = row => row ? row.key + '\u0000' + row.text : '';

/**
 * How far into V's current reply the audio has got, in characters. A realtime
 * model sends a reply's text and audio together, far ahead of playback, so the
 * share of this reply's received audio that has been played is also the share
 * of its received text that has been heard. Byte counts are cumulative for the
 * call (relay-audio stats); a new reply starts a new baseline.
 */
export const SPOKEN_CHARS_PER_SECOND = 6.4;
// English is counted in letters and spaces, about eighteen a second at a quick pace.
export const SPOKEN_LATIN_CHARS_PER_SECOND = 18;
export const spokenRate = text => { const letters = String(text ?? '').replace(/[^\p{L}]/gu, ''); return letters.length > 0 && letters.replace(/[^A-Za-z]/gu, '').length / letters.length > .6 ? SPOKEN_LATIN_CHARS_PER_SECOND : SPOKEN_CHARS_PER_SECOND; };
export function createSpokenCursor({now = () => performance.now()} = {}) {
  let key = null, base = 0, reached = 0, startedAt = null;
  return {
    index({key: turn, textLength, outputBytes, queuedBytes, charsPerSecond = SPOKEN_CHARS_PER_SECOND}) {
      const played = outputBytes - queuedBytes;
      if (turn !== key) { key = turn; base = played; reached = 0; startedAt = null; }
      const received = outputBytes - base;
      if (!(received > 0)) return reached;
      if (played > base) startedAt ??= now();
      // A script V is made to read arrives as text all at once while its audio
      // streams about as fast as it plays, so the played share is near 1 from
      // the start. Nobody speaks faster than this, whatever the share says.
      const pace = startedAt === null ? 0 : Math.ceil((now() - startedAt) / 1000 * charsPerSecond) + 2;
      // Early in a reply the ratio is noisy (little audio received yet); what
      // has been heard is never un-heard.
      reached = Math.max(reached, Math.min(pace, Math.floor(textLength * Math.min(1, Math.max(0, (played - base) / received)))));
      return reached;
    },
  };
}

/**
 * What of a lesson is on the page. A lesson's picture arrives a moment before
 * V starts reading its script (often while V is still saying "let me think"),
 * and with nothing said yet the page used to show all of it for half a second.
 * Until the script has been heard being spoken, everything waits; afterwards
 * the page follows the voice, and shows everything once V has finished.
 * `progress(text, index)` is spokenProgress for this scene.
 */
const everyPiece = scene => scene.blocks.flatMap(block => [block.id, ...(block.t === 'compare' ? block.cols : block.t === 'flow' ? block.nodes : block.items ?? []).map(item => `${block.id}/${item.id}`)]);
/**
 * A lesson's page as far as its first `lines` lines (`say`, the screen's script): what is still to come of it. The
 * script stands in for V's voice, so a piece lights at the same words it would light at when V says them.
 */
export function scriptProgress(scene, say, lines) {
  const script = (say ?? []).map(line => String(line ?? '').trim()).filter(Boolean);
  const heard = script.slice(0, Math.max(0, lines)).join('');
  return spokenProgress(scene, script.join(''), lines >= script.length ? Array.from(script.join('')).length + 1 : Array.from(heard).length);
}

// A 3D model's steps (board-model.mjs), with the words each waits for.
const stepsOf = scene => new Map(scene.blocks.filter(block => block.t === 'model').flatMap(block => block.items.filter(item => item.q).map(item => [`${block.id}/${item.id}`, loose(item.q)])));
export function createLessonGate({now = () => Date.now(), patienceMs = 15000} = {}) {
  let serial = null, spoke = false, since = 0, shown = new Map();
  return {
    /**
     * `lesson` (the page is the screen the class is on): `say` its script, `shown` how many of its lines are on the page
     * whatever V says (heard before V was cut off and the page was put back; clicked through by the teacher), `manual`
     * the teacher is clicking through it (「我来讲」): the page shows those lines and nothing V says lights more.
     */
    view({scene, text, speaking, progress, speaksOf, unspoken, lesson = null}) {
      if (!scene.lesson || !scene.blocks.length) return speaking && scene.blocks.length ? progress() : null;
      if (lesson?.manual) return scriptProgress(scene, lesson.say, lesson.shown);
      // A picture drawn for words V is already saying has nothing to wait for:
      // what has been said shows at once, the rest as the voice gets there.
      if (scene.serial !== serial) { serial = scene.serial; spoke = scene.late === true; since = now(); shown = new Map(); }
      const pieces = unspoken(scene).ahead, steps = stepsOf(scene), said = loose(String(text ?? ''));
      // (Put back after a talk: what was said before stays lit, instead of waiting dark for V to say it again — 12-17.)
      if (lesson?.shown > 0) { const left = scriptProgress(scene, lesson.say, lesson.shown).ahead; for (const id of everyPiece(scene)) if (!left.includes(id)) shown.set(id, steps.get(id)); }
      // The full model may reuse a draft step id for different words.
      const seen = id => shown.has(id) && shown.get(id) === steps.get(id);
      // A model's steps are the voice's alone: a step is taken once its words have been heard, never because the
      // page came up late or in a pause. (A lesson's draft model, drawn from the script's first lines, came up while
      // V was still saying "好，我讲讲", and its five steps were all taken at once: every model of the call of 12/10
      // began at step 5.) Words that are not in what V is saying are not heard either.
      const unheard = at => [...steps].filter(([id, quote]) => !seen(id) && (at?.ahead?.includes(id) || !said.includes(quote) && reworded(quote, said) < 0)).map(([id]) => id);
      // What has appeared stays: a later reply that happens to use a piece's
      // words again ("对啦，小火龙怕水") must not take it off the page. Nor is a piece that
      // was up before V's words came to it (a picture put up on the caller's question, hung
      // on nothing) taken off when V's text, which runs ahead of the voice, names it.
      const visible = ahead => { for (const id of [...pieces, ...everyPiece(scene)]) if (!ahead.includes(id)) shown.set(id, steps.get(id)); };
      const following = () => {
        const at = progress(), ahead = [...new Set([...at.ahead, ...unheard(at)])].filter(id => !seen(id));
        visible(ahead);
        return {...at, ahead};
      };
      if (speaking && (spoke || speaksOf(scene, text))) { spoke = true; return following(); }
      // Not begun (and not given up on): nothing is shown yet.
      if (!spoke && now() - since < patienceMs) { const waiting = unspoken(scene); return {...waiting, ahead: waiting.ahead.filter(id => !seen(id))}; }
      if (!spoke) { visible([]); return speaking ? following() : null; }
      // A pause in the voice: what has been said shows, a model's steps wait for their words.
      const at = said && steps.size ? progress() : null, wait = unheard(at);
      visible(wait);
      return wait.length ? {focus: '', ahead: wait} : null;
    },
  };
}

/**
 * The page on the screen for a script that had no room on its page and went on on pages beside it
 * (`more`, board-director.mjs: each drawn before V reads it). The screen is on the newest of those pages
 * V's voice has come to; before it has come to any, on the script's first page; and it never turns back
 * to one it has left, so a pause in the voice or a page drawn ahead of it does not turn it there and back.
 * Once the reply that reads the script has been said in full, it is on the last page.
 * (Otherwise the screen turned before V had said what was on the page, or ran two pages ahead.)
 */
export function createPageFollower() {
  let script = '', furthest = -1;
  return {
    /** `over`: the reply being given has been said in full. */
    page({scene, canvas, text = '', index = 0, complete = false, over = false}) {
      const chain = [scene];
      for (let page = scene; page?.more && page.from;) {
        page = canvas?.zones?.find(zone => zoneId(zone) === page.from && !chain.some(seen => seen.serial === zone.serial));
        if (!page) break;
        chain.push(page);
      }
      if (chain.length < 2) return scene;
      const key = zoneId(chain.at(-1));
      if (key !== script) { script = key; furthest = -1; }
      const on = page => Boolean(text) && spokenProgress(page, page.lesson && !complete ? withCuesToCome(page, text) : text, index).focus !== '';
      let at = over && chain.some(page => speaksOf(page, text)) ? 0 : chain.findIndex(on);
      if (at < 0) at = chain.length - 1;
      const was = chain.findIndex(page => page.serial === furthest);
      if (was >= 0 && was < at) at = was;
      furthest = chain[at].serial;
      return chain[at];
    },
  };
}

/** Read `data:` events from a streamed response body. */
export async function readEventStream(response, onEvent) {
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '';
  const drain = () => {
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1);
      if (!line.startsWith('data:')) continue;
      try { onEvent(JSON.parse(line.slice(5))); } catch { /* One unreadable event does not end the stream. */ }
    }
  };
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, {stream: true}); drain();
  }
  buffer += '\n'; drain();
}

export function createBoardClient({request, onScene = () => {}, isCurrent = () => true, now = Date.now, observe = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout} = {}) {
  let scene = emptyScene(), canvas = null, closed = false, busy = false, timer = null, controller = null, latest = null, runs = 0;
  let lastUser = '', lastAssistantKey = '', lastAssistantText = '', lastAssistantAt = -Infinity, lastEnd = '', documents = 0, evidence = false;
  const schedule = (wait = SETTLE_MS) => {
    if (closed || busy || !latest) return;
    clearTimer(timer); timer = setTimer(run, wait);
  };
  // Returns the next reason to ask, how long to wait for it, or nothing.
  function candidate() {
    if (!latest) return null;
    const {rows, user, assistant} = latest;
    // The caption of the caller's turn must have stopped changing: it is
    // final, or V has already started answering it.
    if (user && signature(user) !== lastUser && (user.complete || rows.at(-1) !== user))
      return {trigger: 'user', wait: 0, mark: () => { lastUser = signature(user); }};
    const documentCount = rows.filter(row => row.document).length;
    if (evidence || documentCount > documents)
      return {trigger: 'evidence', mark: () => { evidence = false; documents = documentCount; }};
    // V's greeting before the caller has said anything is not worth a picture.
    if (!assistant || !user && !scene.blocks.length) return null;
    if (assistant.complete) {
      if (signature(assistant) === lastEnd) return null;
      return {trigger: 'assistant_end', mark: () => { lastEnd = signature(assistant); lastAssistantKey = assistant.key; lastAssistantText = assistant.text; }};
    }
    const spoken = sentences(assistant.text);
    if (!spoken || assistant.key === lastAssistantKey && spoken === lastAssistantText) return null;
    // (A reply that arrives in one piece, as after a search, is drawn at once rather than at the next tick.)
    const grew = Array.from(spoken).length - Array.from(lastAssistantText).length >= 40;
    const wait = assistant.key === lastAssistantKey && !grew ? BOARD_PROGRESS_INTERVAL_MS - (now() - lastAssistantAt) : 0;
    if (wait > 0) return {wait};
    return {trigger: 'assistant_progress', spoken, mark: () => { lastAssistantKey = assistant.key; lastAssistantText = spoken; lastAssistantAt = now(); }};
  }
  function apply(value) {
    if (value?.op === 'done') { observe({type: 'done', reason: value.reason, durationMs: value.durationMs, firstOpMs: value.firstOpMs}); return; }
    // (A photograph said to be wrong is being replaced on the call's shelf: nothing on the page changes until it is in.)
    if (value?.op === 'swap') { observe({type: 'swap'}); return; }
    // A shelf refresh and the streaming illustrator arrive independently.
    // A late snapshot cannot roll back a more recent edit on this call.
    if (value?.op === 'sync' && value.scene?.rev < scene.rev) return;
    let next = scene;
    let pages = canvas;
    if (value?.op === 'sync') { next = normalizeScene(value.scene) ?? scene; pages = value.canvas ? normalizeCanvas(value.canvas) ?? canvas : null; }
    else { const op = normalizeOp(value); if (op) next = applyOp(scene, op); }
    if (next === scene && pages === canvas) return;
    scene = next; canvas = pages; onScene(scene, canvas);
  }
  async function run() {
    timer = null;
    if (closed || busy || !isCurrent()) return;
    const next = candidate();
    if (!next?.trigger) { if (next?.wait > 0) schedule(next.wait); return; }
    next.mark();
    const turns = latest.rows.slice(-8).map((row, index, all) => ({
      role: row.document ? 'document' : row.role,
      // V may still be speaking: send only what is already a whole phrase.
      text: (next.spoken && index === all.length - 1 && row.role === 'assistant' ? next.spoken : row.text).slice(row.document ? -2000 : -800),
    })).filter(turn => turn.text.trim());
    if (!turns.length) return;
    busy = true;
    const own = controller = new AbortController(), started = now(), id = ++runs;
    const timeout = setTimer(() => own.abort('timeout'), BOARD_REQUEST_TIMEOUT_MS);
    observe({type: 'requested', run: id, trigger: next.trigger});
    try {
      await request({trigger: next.trigger, rev: scene.rev, turns}, {signal: own.signal,
        onEvent: value => { if (!closed && !own.signal.aborted && isCurrent()) apply(value); }});
      observe({type: 'finished', run: id, trigger: next.trigger, durationMs: now() - started});
    } catch {
      observe({type: own.signal.aborted ? 'aborted' : 'failed', run: id, trigger: next.trigger, reason: own.signal.aborted ? own.signal.reason : 'request_failed'});
    } finally {
      clearTimer(timeout); busy = false;
      if (!closed && candidate()) schedule(0);
    }
  }
  return {
    get scene() { return scene; },
    /** Every page drawn in this call and which one V is on; null where the service keeps a single page. */
    get canvas() { return canvas; },
    /** Called with every transcript snapshot the page renders. */
    update({snapshot}) {
      if (closed) return;
      const rows = orderedTranscriptRows({history: (snapshot?.history ?? []).map(row => ({...row, complete: row.complete ?? true})), current: snapshot?.current ?? []})
        .filter(row => ['user', 'assistant'].includes(row.role) && typeof row.text === 'string' && row.text.trim());
      const spoken = rows.filter(row => !row.document);
      const user = spoken.filter(row => row.role === 'user').at(-1) ?? null;
      const assistant = spoken.at(-1)?.role === 'assistant' ? spoken.at(-1) : null;
      // A new question retires a picture still being drawn for the last one.
      if (busy && user && latest?.user && user.key !== latest.user.key) controller?.abort('new_user_turn');
      latest = {rows, user, assistant};
      const next = candidate();
      if (next) schedule(next.wait ?? SETTLE_MS);
    },
    /** The whole board as the service has it, received outside a run (with the shelf of made things). */
    sync(value) { if (!closed && value?.scene) apply({op: 'sync', scene: value.scene, canvas: value.canvas}); },
    /** A lookup finished on the service; its result may be worth showing. */
    evidence() { if (closed) return; evidence = true; if (latest) schedule(); },
    dispose() { closed = true; clearTimer(timer); controller?.abort('call_closed'); latest = null; },
  };
}

/**
 * The one line under a phone's page (cue pages): what V is saying at this
 * moment, not the whole reply, whose text arrives long before its voice.
 * `rows` are the call's spoken rows in order; `spoken` the board's follow
 * state ({said, reply}: characters of reply `reply` heard so far). Before V
 * answers it is the caller's question. Returns {who, text} or null.
 */
// A sentence of more than two lines on a phone is cut at its commas, into pieces of at least a dozen characters.
const shorter = part => {
  if (Array.from(part).length <= 40) return [part];
  const pieces = [];
  for (const clause of part.match(/[^，,、]+[，,、]*|[，,、]+/gu) ?? [part]) {
    if (pieces.length && Array.from(pieces.at(-1)).length < 12) pieces[pieces.length - 1] += clause; else pieces.push(clause);
  }
  if (pieces.length > 1 && Array.from(pieces.at(-1)).length < 12) pieces[pieces.length - 2] += pieces.pop();
  return pieces;
};
export function boardNowLine(rows, spoken, heard = null) {
  const list = (rows ?? []).filter(row => !row.document && row.text?.trim());
  const lastUser = list.findLastIndex(row => row.role === 'user');
  const reply = list.slice(lastUser + 1).filter(row => row.role === 'assistant').at(-1);
  const asked = lastUser >= 0 ? {who: 'user', text: list[lastUser].text.trim()} : null;
  if (!reply) return asked;
  // A sentence at a time, and a long one cut at its semicolons too (call of 11/15: one
  // "sentence" of memory notes ran to six lines).
  const text = reply.text.trim(), parts = (text.match(/[^。！？!?；;\n]+[。！？!?；;\n]*|[。！？!?；;\n]+/gu) ?? [text]).flatMap(shorter);
  const at = said => { let end = 0; for (const part of parts) { end += Array.from(part).length; if (said <= end) return part.trim(); } return parts.at(-1).trim(); };
  if (spoken?.reply === reply.key && Number.isFinite(spoken?.said)) return {who: 'v', text: at(spoken.said)};
  // Not being followed now: where the voice last was in this reply (it has stopped there),
  // or, if the voice has not reached this reply yet, the question still: its text arrives
  // seconds ahead of the audio, and showing it was showing what V had not said (11/15).
  if (heard?.reply === reply.key && Number.isFinite(heard?.said)) return {who: 'v', text: at(heard.said)};
  return asked ?? {who: 'v', text: ''};
}
