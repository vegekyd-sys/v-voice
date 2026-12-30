// Browser observer for an authorised H5 replay, installed after installAudioTap.
// The same mic and speaker worklets run on both sides. No calls to a speech,
// turn or playback API. Store only levels, times and call-local line numbers.
export function installTurnMeter() {
  const now = () => Math.round(performance.timeOrigin + performance.now());
  const events = [], mic = [], out = [], ids = new Map();
  let line = 0, active = 0, counter = 0;
  const media={};
  const id = raw => {
    if (!raw) return 0;
    if (!ids.has(raw)) ids.set(raw, ++counter);
    return ids.get(raw);
  };
  function level(x, scale) {
    let p = 0;
    for (const v of x) p += v * v;
    return Math.round(10 * Math.log10(1e-10 + p / x.length / (scale * scale)));
  }
  const add = (type, n, data) => events.push({at:now(), type, line:n, ...data});
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({data}) => {
        if (typeof data !== 'string') return;
        let e;
        try { e = JSON.parse(data); } catch { return; }
        if (e.type === 'audio') {
          const n = id(e.responseId);
          if (line !== n) add('packet', n);
          line = n;
        }
        if (e.type === 'audio.clear') add('cut', id(e.retiredResponseId) || line);
        if (e.type === 'input.speech.yield') add('yield', id(e.responseId));
        if (e.type === 'input.speech.ignored') add('keep', id(e.preservedResponseId));
        if (e.type === 'input.speech.started') add('asr', line);
        if (e.type === 'transcript' && e.final && e.role === 'user') add('final', line);
      });
    }
  };
  window.AudioWorkletNode = class extends AudioWorkletNode {
    constructor(context, name, options) {
      super(context, name, options);
      if (name === 'v-direct-mic') {
        media.micHz=context.sampleRate;
        this.port.addEventListener('message', ({data}) => {
          if (data instanceof ArrayBuffer && data.byteLength === 960)
            mic.push([now(), level(new Int16Array(data), 32768)]);
        });
        this.port.start();
      }
      if (name !== 'v-direct-speaker') return;
      media.speakerHz=context.sampleRate;
      let epoch = 0;
      const post = this.port.postMessage.bind(this.port);
      this.port.postMessage = (e, ...rest) => {
        if (e.type === 'audio' && line && active !== line) {
          active = line;
          add('enqueue', active);
        }
        if (e.type === 'clear') {
          add('clear', active);
          active = 0;
          epoch = e.epoch;
        }
        if (e.type === 'pause') add(e.paused ? 'pause' : 'resume', id(e.responseId) || active);
        if (e.type === 'duck') add(e.ducked ? 'duck' : 'restore', active);
        return post(e, ...rest);
      };
      this.port.addEventListener('message', ({data:e}) => {
        if (e.epoch !== epoch) return;
        if (e.type === 'cursor') add(e.paused ? 'held' : 'released', id(e.responseId), {playedMs:Math.round(e.frames / 24)});
        if (e.type === 'render-reference' && e.buffer?.byteLength)
          out.push([now(), level(new Float32Array(e.buffer), 1), active]);
      });
      this.port.start();
    }
  };
  window.turnMeter = {
    trace:() => ({events, mic, out, media, until:now()}),
    audible:(after, ms, maxGap=120, voicedMs=0, fresh=false) => {
      const t = now();
      if (t < after + ms) return false;
      // Another interruption on the next answer must not fire when the
      // previous reply just resumes. Only count the first enqueue of a
      // different line after the question finished.
      if (fresh && !(events.find(e=>e.type==='enqueue' && e.line===active)?.at>=after))
        return false;
      const recent = out.filter(([at, db, n]) => at > t - ms && n === active && db > -55);
      return active !== 0 && recent.length * 20 >= ms * 0.45 && t - recent.at(-1)?.[0] < maxGap &&
        (!voicedMs || out.filter(([at, db, n]) => at >= after && n === active && db > -55).length * 20 >= voicedMs);
    },
  };
}

// Both worklets publish 20 ms frames. Timestamp on receipt in the page. This
// covers the rendered stream (after gain and pausing), not a phone's DAC.
// Use the *same* thresholds for every build, including quiet test cases.
const FRAME = 20, AUDIBLE = -55;
function speechFrames(rows, start, end, line) {
  return rows.filter(([at, db, n]) => at >= start && at < end && db > AUDIBLE &&
    (line == null || line === n));
}

// A keep verdict isn't audible. Count the interval from a real held cursor
// until the same line is heard again, including any post-release buffering.
// A release that was never heard must not turn a long gap into two short
// ones. Censor at the next cue / observation limit, never at the verdict.
// This measures the listener's wait, including natural gaps, not ASR cost.
function recovery(events,playing,end) {
  let held, released;
  const waits=[];
  function observe(until) {
    if (held==null || released==null) return;
    const next=playing.find(([at])=>at>=released+FRAME && at<until);
    if (!next) return;
    waits.push(next[0]-FRAME-held);
    held=released=undefined;
  }
  for(const e of events) {
    if (e.type==='held') {
      observe(e.at);
      held??=e.at;
      released=undefined;
    } else if (e.type==='released' && held!=null) released??=e.at;
  }
  observe(end);
  const censored=held!=null;
  if(censored) waits.push(end-held);
  return {gaps:waits.length,censored,totalMs:waits.reduce((s,t)=>s+t,0),longestMs:Math.max(0,...waits)};
}

export function microphoneSpan(trace, {at, duration, until, onset, finish}) {
  if (![at,duration,onset??0,finish??duration,trace.until].every(Number.isFinite) ||
      (onset??0)<0 || (finish??duration)>duration || (finish??duration)<=(onset??0) ||
      until!=null && (!Number.isFinite(until) || until<at+(finish??duration)-FRAME)) throw Error('Invalid timing');
  // A recording can contain another voice before the intervention. In that
  // case preregister its annotated range, in ms from the fixture start.
  const from = at + (onset ?? 0);
  const to = Math.min(at + (finish ?? duration) + 100, until ?? Infinity, trace.until);
  const end = Math.min(until ?? Infinity, trace.until);
  const frames = speechFrames(trace.mic, from, to);
  if (frames.length < 2) return null;
  const start = Math.max(from, frames[0][0] - FRAME);
  const lastMic = frames.at(-1)[0];
  return {start,lastMic,end};
}

// How much of the first second after the caller starts is occupied by
// V? Count the output, including restarts and any new voice. Do not
// require a hold, a final or success. This is distinct from the delay
// until V stops, and from the duration of the caller's own speech.
function firstSecond(samples,start,end) {
  if (end-start<1000) return null;
  // The timestamp is the end of a 20 ms render block. Start with the
  // first block whose midpoint is at or beyond onset. Bound scheduling
  // jitter to two frames. A missing tail is never evidence of silence.
  const from=samples.findIndex(([at])=>at>=start+FRAME/2);
  const n=1000/FRAME;
  if (from<0 || from+n>samples.length) return null;
  let occupied=0, previous=start;
  for (let i=0;i<n;i++) {
    const [at,db]=samples[from+i];
    if (!Number.isFinite(at) || !Number.isFinite(db) || at<previous ||
        Math.abs(at-start-(i+1)*FRAME)>2*FRAME) return null;
    if (db>AUDIBLE) occupied+=FRAME;
    previous=at;
  }
  return occupied;
}

export function measureTurn(trace, {at, duration, until, line, expected, onset, finish}) {
  // A repeated stop on a fixed clock can encounter a new answer, the
  // original monologue, or an already silent phone. Demand a real stop
  // if playing. Remaining quiet is distinct and never a successful cut.
  if (expected==='silence') {
    const args={at,duration,until,onset,finish};
    const live=measureTurn(trace,{...args,expected:'listen'});
    if (live.reason!=='not-playing') return {...live,expected};
    const wait=measureTurn(trace,{...args,expected:'wait'});
    if (!wait.eligible) return {...wait,expected};
    const before=trace.out.filter(([t])=>t>=wait.start-400 && t<wait.start);
    if (before.length<18 || before.some(([,db])=>db>AUDIBLE))
      return {expected,eligible:false,reason:'ambiguous-gap'};
    return {...wait,expected,alreadySilent:true};
  }
  if (!['keep','listen','reply','follow','take','wait'].includes(expected)) throw Error('Missing turn intent');
  const miss = reason => ({expected, eligible:false, reason});
  const span = microphoneSpan(trace,{at,duration,until,onset,finish});
  if (!span) return miss('no-mic');
  const {start,lastMic,end}=span;
  const pre = speechFrames(trace.out, start - 260, start);
  const prior = pre.at(-1);
  const requiresOverlap = expected !== 'follow' && expected !== 'wait';
  const old = !requiresOverlap ? 0 : line ?? prior?.[2];
  if (requiresOverlap && (!old || prior?.[2] !== old || start - prior[0] > 140 ||
      pre.filter(f => f[2] === old).length < 4)) return miss('not-playing');
  // End before the next microphone intervention. A later cut must not
  // retroactively make a failed first attempt a success.
  const samples = trace.out.filter(f => f[0] >= start && f[0] < end);
  if (!samples.length || end - samples.at(-1)[0] > 160 || end - lastMic < 500)
    return miss('short-tail');
  const events = trace.events.filter(e => e.at >= start && e.at < end && e.line === old);
  const audible = speechFrames(samples, start, end);
  const playing = audible.filter(f => f[2] === old);
  const next = audible.find(f => f[2] && f[2] !== old && trace.events.some(e =>
    e.type === 'enqueue' && e.line === f[2] && e.at >= start && e.at <= f[0]));
  const early = events.find(e => e.type === 'held');
  const cut = events.find(e => e.type === 'cut');
  const cleared = events.find(e => e.type === 'clear' && cut && e.at >= cut.at);
  const resumed = early && events.find(e => e.type === 'released' && e.at >= early.at);
  const returned = Boolean(resumed && playing.some(f => f[0] >= resumed.at + FRAME));
  // Only the final uninterrupted hold can start the stop clock. Charge the
  // action time even if synthesis happened to be between syllables then.
  const stable = events.findLast(e => (e.type === 'held' || e.type === 'released') &&
    (!cleared || e.at <= cleared.at));
  const action = stable?.type === 'held' ? stable : cleared;
  const lastOld = playing.at(-1)?.[0] ?? start;
  const stopped = Boolean(requiresOverlap && cleared && action && lastOld <= cleared.at + 2*FRAME &&
    end - Math.max(lastOld, action.at) >= 400);
  // Acknowledged silence and committed cancellation answer different
  // questions. A caller may still be speaking at the next cue. Surface
  // the temporary silence without upgrading the strict score, or giving
  // credit to a transient pause, a natural gap, or a later intervention.
  const quiet = requiresOverlap && !returned && action && lastOld<=action.at+2*FRAME &&
    end-Math.max(lastOld,action.at)>=400;
  const reply = next && next[0] - FRAME - lastMic;
  const keep = !early && !cut && !next && playing.length >= 5;
  // A new voice while the person is still asking the question isn't a
  // successful handoff. Leave a two-frame margin for clock quantisation.
  const timely = reply != null && reply >= -2 * FRAME;
  const ok = expected === 'wait' ? audible.length === 0 : expected === 'follow' ? timely : expected === 'keep' ? keep :
    stopped && !returned && (!next || timely) && (expected === 'take' || (expected === 'reply') === Boolean(next));
  return {
    expected, eligible:true, ok, line:old, start, lastMic, end,
    ...(['reply','listen','take'].includes(expected) &&
        {firstSecondMs:firstSecond(samples,start,end)}),
    ...(expected==='keep' && {recovery:recovery(events,playing,end)}),
    heldMs: early ? early.at - start : null,
    duckMs: events.some(e => e.type === 'duck') ? events.find(e => e.type === 'duck').at - start : null,
    returned, cutMs: cut ? cut.at - start : null,
    quietMs: quiet ? Math.max(action.at,lastOld)-start : null,
    stopMs: stopped ? Math.max(action.at, lastOld) - start : null,
    replyMs: reply ?? null, ...(next && {replyLine:next[2]}), oldVoiceMs: playing.length * FRAME,
  };
}

// Match both source and injection rule, not generated story length. Include
// untriggered cases in coverage and failed stops in the time budget.
export function compareTurns(control, trial, budgetMs = 1000) {
  if (!control.length || control.length !== trial.length) throw Error('Unpaired runs');
  let eligible = 0;
  if (!Number.isFinite(budgetMs) || budgetMs<0) throw Error('Invalid time budget');
  const column = () => ({ok:0, inTime:0, correctInTime:0, held:0, returned:0, stopped:0});
  const a = column(), b = column();
  for (const [i, x] of control.entries()) {
    const y = trial[i];
    if (!x.key || x.key !== y.key || x.expected !== y.expected) throw Error('Unmatched stimulus');
    if (!x.eligible || !y.eligible) continue;
    eligible++;
    for (const [turn, side] of [[x,a],[y,b]]) {
      if (turn.ok) side.ok++;
      if (turn.heldMs != null) side.held++;
      if (turn.returned) side.returned++;
      if (turn.stopMs != null && !turn.returned) {
        side.stopped++;
        if (turn.stopMs <= budgetMs) {
          side.inTime++;
          if (turn.ok) side.correctInTime++;
        }
      }
    }
  }
  return {total:control.length, eligible, a, b};
}
