// A call-local acoustic preview. A held playout cursor is reversible. Only
// the ordinary, transcribed turn can take the floor or start a response.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {FRAME_MS} from './speech-evidence.mjs';

const WINDOW = 17680 * 2; // the frozen encoder accepts exactly 1105 ms, mono 16 kHz PCM16
const script = fileURLToPath(new URL('./turn-ear.py', import.meta.url));

// One in-flight window, no queue. Missing graphs, cold starts, backpressure
// and timeouts leave both recognition and semantic previews untouched.
export function previewWorker({python, models, status}) {
  const child = spawn(python, ['-IB', script, models], {
    stdio:['pipe','pipe','ignore'],
    env:{PATH:'/usr/bin:/bin', OPENBLAS_NUM_THREADS:'1', OMP_NUM_THREADS:'1'},
  });
  let ready = false, closed = false, pending, rest = Buffer.alloc(0);
  let timer = setTimeout(fail, 10000);
  timer.unref?.();
  function close() {
    if (closed) return;
    closed = true;
    pending = null;
    clearTimeout(timer);
    child.stdin.destroy();
    child.kill();
  }
  function fail() {
    if (closed) return;
    close();
    status?.('unavailable');
  }
  child.on('error', fail);
  child.on('exit', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.stdout.on('data', data => {
    if (closed) return;
    const bytes = rest.length ? Buffer.concat([rest,data]) : data;
    const size = ready ? 24 : 2;
    if (bytes.length < size) { rest = bytes; return; }
    if (bytes.length !== size) return fail();
    rest = Buffer.alloc(0);
    clearTimeout(timer);
    if (!ready) {
      if (bytes.toString() !== 'OK') return fail();
      ready = true;
      status?.('ready');
      return;
    }
    const fix = bytes.readFloatLE(0), stop = bytes.readFloatLE(4);
    const extraFix = bytes.readFloatLE(8), extraStop = bytes.readFloatLE(12);
    const roomStop = bytes.readFloatLE(16), roomEntry = bytes.readFloatLE(20);
    if (!(roomStop>=0 && roomEntry>=0 && roomStop+roomEntry<=1.00001)) return fail();
    if (!(extraFix>=0 && extraStop>=0 && extraFix+extraStop<=1.00001)) return fail();
    if (!pending || !(fix >= 0 && stop >= 0 && fix+stop <= 1.00001)) return fail();
    const reply = pending;
    pending = null;
    reply({fix,stop,extraFix,extraStop,roomStop,roomEntry});
  });
  return {
    submit(pcm, reply) {
      if (!ready || closed || pending || pcm.length !== WINDOW) return false;
      pending = reply;
      timer = setTimeout(fail, 800);
      timer.unref?.();
      child.stdin.write(Buffer.from(pcm));
      return true;
    },
    close,
  };
}

export function acousticPreview({worker, evidence, playing, offer, rise, confirmRise, now = () => performance.now()}) {
  const window = Buffer.alloc(WINDOW);
  let current, armed = true, dirty = false, closed = false;
  let lastVoice = -Infinity, lastStart = -Infinity;

  function reset(through = Infinity) {
    // An ASR final can trail an independent onset, even both of its
    // positive reads. Do not erase a later, still live window.
    if (current && Number.isFinite(through) && current.start >= through) return;
    current = null;
    if (dirty) window.fill(0);
    dirty = false;
  }
  function begin(start, enabled, overBed = false) {
    armed = false;
    lastStart = start;
    const id = enabled && playing();
    current = id ? {id, start, overBed, next:start+(overBed?320:360)} : null;
  }
  function push(pcm, enabled) {
    if (closed || !pcm.length) return;
    const at = evidence.at();
    if (!enabled) reset();
    else {
      if (pcm.length >= WINDOW) pcm.copy(window, 0, pcm.length-WINDOW);
      else {
        window.copyWithin(0,pcm.length);
        pcm.copy(window,WINDOW-pcm.length);
      }
      dirty = true;
    }
    const frame = evidence.between(at-2*FRAME_MS,at);
    // Reset sooner after a short false start than after sustained speech.
    // Keep the onset clock warm even while the assistant is silent.
    if (at-lastVoice > 560 || (at-lastVoice > 340 && lastVoice-lastStart < 300)) {
      current = null;
      armed = true;
    }
    if (frame.voicedMs && frame.peakDb >= -54) {
      lastVoice = at;
      if (armed) begin(at-2*FRAME_MS,enabled);
      else if (enabled && rise && at-lastStart > 1550) {
        // A person can enter over continuous broadcast audio. Reuse the
        // room's 240 ms voiced rise over its established 3.2 second bed.
        // A valid edge can be only two frames wide. Check each voiced
        // tick. Only an actual onset can schedule the larger neural read.
        if (rise(evidence,at)) begin(at-240,true,true);
      }
    }
    const run = current;
    if (!run || at < run.next || at-lastVoice > 320 || at-run.start > 1100 ||
        !evidence.between(run.start,at).voice || !evidence.aboveAmbient(run.start)) return;
    run.next = at+(run.overBed?80:120);
    const sent = now();
    const submitted = worker.submit(window, ({fix,stop,extraFix=0,extraStop=0,roomStop,roomEntry}) => {
      if (closed || run !== current || evidence.at()-at > 240 || now()-sent > 240) return;
      const score = fix+stop;
      const previous = run.previous;
      const earlier = run.earlier;
      run.earlier = previous;
      run.previous = {at,score,fix,stop,extraStop,extraFix,roomStop,roomEntry};
      // Spend the faster cadence on promising syllables. Recognition
      // of a brief imperative can peak between two ordinary reads.
      if (!run.overBed && !run.fastCheck && stop>=.90 && extraStop>=.78) {
        // One early confirmation before a short peak can fade. A busy
        // worker still accepts no queue and the call never waits for it.
        run.fastCheck=true;
        run.next=at+40;
      } else if (Math.max(stop,extraStop)>=.85 && Math.min(stop,extraStop)>=.45) {
        run.next=at+80;
      }
      // A vowel may yield one very high reading. Require two adjacent
      // windows. General corrections are easier to confuse with other
      // speech than a short request to stop, so require stronger support.
      if (!previous || at-previous.at > 200) return;
      // Recheck each pair against speech directed elsewhere. This vote
      // is local to two windows. It cannot veto ASR or a model decision.
      const entry = roomStop+roomEntry, prior = previous.roomStop+previous.roomEntry;
      if (!(Math.max(entry,prior)>=.70)) return;
      const high = Math.max(score,previous.score), low = Math.min(score,previous.score);
      // A natural self-interruption may start with hesitations and
      // repeated syllables. The conversational head can only add a
      // pair of strong stop votes or corroborate a correction. Its
      // unrestricted question score cannot stop the player.
      const repeated = Math.min(extraStop,previous.extraStop)>=.92 &&
        Math.max(extraStop,previous.extraStop)>=.98;
      const correction = low>=.70 && Math.max(extraFix,previous.extraFix)>=.98 &&
        Math.min(extraFix,previous.extraFix)>=.86;
      const strongStop = Math.max(stop,previous.stop) >= .95;
      const short = strongStop ? high>=.98 && low>=.79 : high>=.985 && low>=.90;
      const agreed = Math.min(fix,previous.fix)>=.80 && Math.max(fix,previous.fix)>=.95 &&
        Math.min(extraFix,previous.extraFix)>=.86 && Math.max(extraFix,previous.extraFix)>=.90;
      // The same syllable can peak one read earlier on the other head.
      // Require two consecutive confirmations *on each head* within the
      // fast cadence, sharing the middle read. No extra inference, delay,
      // isolated peaks, weak trailing vote, or crossing a fresh onset.
      const shortPair = a => Math.min(a,previous.stop)>=.90 && Math.max(a,previous.stop)>=.94;
      const spokenPair = a => Math.min(a,previous.extraStop)>=.82 && Math.max(a,previous.extraStop)>=.86;
      const shifted = !run.overBed && earlier && at-previous.at<=80 && previous.at-earlier.at<=80 &&
        Math.min(prior,entry,earlier.roomStop+earlier.roomEntry)>=.50 &&
        Math.min(stop,extraStop,earlier.stop,earlier.extraStop)>=.70;
      const jointStop = shortPair(stop) && spokenPair(extraStop) ||
        shifted && (shortPair(stop) && spokenPair(earlier.extraStop) ||
          spokenPair(extraStop) && shortPair(earlier.stop));
      const ordinary = short || repeated || correction || agreed || jointStop;
      // A strong rising entry still needs matching evidence from a
      // specialist. An unrestricted question alone must never pause V.
      const clear = Math.min(entry,prior)>=.88 && Math.max(entry,prior)>=.96;
      const clearStop = clear && Math.min(roomStop,previous.roomStop)>.80 &&
        Math.max(stop,previous.stop,extraStop,previous.extraStop)>=.80;
      const clearChange = clear && Math.min(roomEntry,previous.roomEntry)>.88 &&
        Math.max(fix,previous.fix,extraFix,previous.extraFix)>=.96;
      if (!(ordinary || clearStop || clearChange)) return;
      if (run.overBed && confirmRise && !confirmRise(evidence,run.start,at)) return;
      if (playing() !== run.id) return;
      current = null;
      const stopping = ordinary ? strongStop || repeated || jointStop : clearStop;
      offer({id:run.id, start:run.start, end:at, kind:stopping ? 'stop' : 'correction',
        ...(run.overBed && {overBed:true})});
    });
    // A delayed worker accepts no queue. The next microphone frame
    // may try the newest window without waiting another full interval.
    if (submitted===false) run.next=at+20;
  }
  return {
    push, reset,
    close() {
      if (closed) return;
      closed = true;
      reset();
      worker.close();
    },
  };
}
