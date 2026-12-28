// LiveTranslate can render new speech in the preceding source language,
// even inside input_audio_transcription.completed. Bound just its acoustic
// context. One socket owns each PCM byte. Ultra and the local room persist.
import {FRAME_MS} from './speech-evidence.mjs';

const WINDOW_MS = 12000;
const PREPARE_MS = 400;
const RESET_GAP_MS = 1400;
const QUIET_MS = 640;
const BACKOFF_MS = 10000;
const DRAIN_MS = 3600;
const QUIET_PEAK_DB = -55;

export class LiveCall {
  constructor(create, options) {
    this.create=create;
    this.options=options;
    this.evidence=options.speechEvidence;
    this.offset=0;
    this.epoch=0;
    this.retryAt=this.checkedAt=0;
    this.next=null;
    this.active=this.open(0);
    this.model=this.active.model;
    this.estimateLanguage=this.active.estimateLanguage;
    this.speakerInfo=this.speakerTurns=true;
  }

  // A late final belongs to the old socket, even if the new one already
  // has a draft. Deliver the two in capture order, never by network timing.
  forward(stream,emit) {
    if (this.closed) return;
    if (this.drain?.stream===stream) emit(this.drain.offset);
    else if (this.active===stream) {
      if (this.drain) this.drain.waiting.push(emit);
      else emit(this.offset);
    }
  }

  open(epoch) {
    const ended=error=>{
      if (this.closed) return;
      if (this.drain?.stream===stream) return this.release();
      if (this.next===stream) return this.failedStandby();
      // Active transport termination is call-wide. Never queue it with
      // transcripts that can be discarded when the camera hands back.
      if (this.active===stream) {
        if (error) this.options.onError?.(error);
        else this.options.onClose?.();
      }
    };
    const stream=this.create({
      onResult:event=>this.forward(stream,offset=>{
        // The room removes inserted endpoint pauses later. Offset by actual
        // provider frames including pauses, never the wall clock.
        if (epoch) for (const row of event.body.result.utterances) {
          row.start_time+=offset;
          row.end_time+=offset;
          if (row.additions?.speaker_id!=null) row.additions.speaker_epoch=epoch;
        }
        this.options.onResult?.(event);
      }),
      onWithdraw:()=>this.forward(stream,()=>this.options.onWithdraw?.()),
      onDiagnostic:event=>{
        if (!this.closed && (this.active===stream || this.drain?.stream===stream))
          this.options.onDiagnostic?.(event);
      },
      onRemoteEnd:(error,tail,withdraw)=>{
        if (!this.closed && this.active===stream && !this.ending && !this.recovery &&
            !this.drain && this.evidence.at()>=(this.recoverAfter??0))
          void this.recover(stream,tail,withdraw);
        else ended(error);
      },
      onError:ended, onClose:()=>ended(),
    });
    return stream;
  }

  connect() {
    return this.connection??=this.active.connect().catch(error=>{
      if (this.closed || this.ending || !this.options.retryOpening || !error?.retryOpening) throw error;
      // The failed link never got a session or audio. Stay on the same
      // recognizer and microphone clock. Concurrent callers share one retry.
      this.options.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'opening-retry',category:error.openingCategory});
      this.active=this.open(0);
      return this.active.connect();
    }).then(()=>this,error=>{
      if (!this.closed && !this.ending && this.options.retryOpening && error?.openingCategory)
        this.options.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'opening-failed',category:error.openingCategory});
      throw error;
    });
  }

  // An onset can precede its first word. Compare on the microphone clock
  // across both a renewal and any room-inserted endpoint padding.
  pendingAfter(end, mic=ms=>ms) {
    if (this.closed) return false;
    const pending=(stream,offset)=>{
      for (const item of stream.live.items.values()) {
        if (mic(offset+item.start)>=end) return true;
      }
      return false;
    };
    return pending(this.active,this.offset) || Boolean(this.drain && pending(this.drain.stream,this.drain.offset));
  }

  focusedQuiet(start,mic=ms=>ms) {
    if (this.closed || this.drain || !this.options.separating?.()) return false;
    const {signal}=this.active.live, end=signal.at(), heard=mic(this.offset+end);
    const span=heard-start, from=end-span;
    // Count only contiguous, recent microphone time. A renewal midway,
    // a lagging worker or even one injected pause cannot prove silence.
    if (span<400 || this.evidence.at()-heard>300 || from<0 || mic(this.offset+from)!==start) return false;
    const tail=signal.between(from,end);
    return !tail.voicedMs && tail.peakDb!=null && tail.peakDb<=-47;
  }

  quiet(windowMs) {
    const {live,state}=this.active;
    if (this.closed || this.ending || this.drain || state!=='running' ||
        live.lastEnd<0) return false;
    const now=this.evidence.at();
    // After a verified overlap the microphone can stay loud for minutes.
    // Once, at a real pause in the separated stream, let the new stream
    // hear that voice without carrying over the preceding background.
    // Measure both clocks. Injected ASR padding is never a reason to renew.
    if (this.focusedAt!=null && now>=this.retryAt && now-this.focusedAt>=RESET_GAP_MS &&
        this.options.separating?.()) {
      const end=live.signal.at();
      const tail=live.signal.between(end-1000,end);
      if (tail.frames===1000/FRAME_MS && !tail.voicedMs && tail.peakDb!=null &&
          tail.peakDb<=-47) {
        // If the only voice has already finished, a new nearby voice
        // needs the existing diarization context. A separation-only gap
        // is useful for flushing an old mix, not a clean, completed turn.
        // Real room silence can still renew for a language change below.
        if (live.items.size || live.speakerEnds.size>1 ||
            live.signal.between(Math.max(live.lastEnd,live.acceptFrom),end).voice) return true;
      }
    }
    // A short, complete turn can already bias the next language. During
    // a longer low-energy gap, do not wait for the usual twelve seconds.
    // A short pause or an unfinished thought stays on its existing socket.
    const early=live.sentBytes/32<WINDOW_MS;
    if (early && (live.items.size || live.sentBytes/32<4800)) return false;
    const span=early ? RESET_GAP_MS : windowMs;
    if (now<this.retryAt || now<span) return false;
    const recent=this.evidence.between(now-span,now);
    if (recent.frames!==span/FRAME_MS || recent.voicedMs) return false;
    if (early && !(Number.isFinite(recent.peakDb) && recent.peakDb<=QUIET_PEAK_DB)) return false;
    // Server endpoints can trail speech by over a second. Drain an open
    // item only in a low-energy gap, never on unvoiced audio alone. If a
    // new voice hasn't even received a start yet, wait for that as well.
    if (!live.items.size) return this.awaitingEnd!==live.lastEnd;
    const {peakDb}=this.evidence.between(now-320,now);
    return Number.isFinite(peakDb) && peakDb<=QUIET_PEAK_DB;
  }

  append(pcm,{pauseMs}={}) {
    if (this.closed || this.ending || !pcm?.length) return;
    if (this.recovery) {
      if (this.recovery.bytes+pcm.length>32000*3) {
        this.close();
        this.options.onError?.(Error('ASR recovery backlog'));
        return;
      }
      this.recovery.frames.push(Buffer.from(pcm));
      this.recovery.bytes+=pcm.length;
      return;
    }
    this.active.append(pcm);
    const now=this.evidence.at();
    const focused=Boolean(this.options.separating?.());
    if (!focused) this.focusedAt=undefined;
    else if (!this.focused || (this.focusedAt!=null && pauseMs)) this.focusedAt=now;
    this.focused=focused;
    if (now>this.checkedAt && this.evidence.between(this.checkedAt,now).voicedMs)
      this.awaitingEnd=this.active.live.lastEnd;
    this.checkedAt=now;
    if (!this.quiet(PREPARE_MS)) return this.cancelNext();
    if (!this.next) {
      if (!this.options.allowStandby || this.options.allowStandby()) void this.prepare();
    }
    else if (this.next.state==='running') this.switchIfQuiet();
  }

  // Recover only an explicit session.finished on the established
  // active stream. No retry on a rejection, malformed result or failed
  // setup. Keep the microphone clock running through one handshake.
  async recover(previous,tail,withdraw) {
    this.cancelNext();
    this.recoverAfter=this.evidence.at()+BACKOFF_MS;
    this.offset+=previous.live.sentBytes/32;
    this.awaitingEnd=this.focusedAt=undefined;
    const queue=this.recovery={frames:[tail],bytes:tail.length};
    try {
      if (withdraw) this.options.onWithdraw?.();
      if (this.recovery!==queue) return;
      const stream=this.active=this.open(++this.epoch);
      await stream.connect();
      if (this.recovery!==queue) return;
      if (stream.state!=='running') throw Error('ASR recovery failed');
      this.recovery=null;
      stream.append(Buffer.concat(queue.frames,queue.bytes));
      if (stream.state==='running')
        this.options.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'recovered',model:this.model});
    } catch {
      if (this.recovery!==queue) return;
      this.recovery=null;
      this.options.onError?.(Error('ASR recovery failed'));
    }
  }

  async prepare() {
    let next=null;
    try {
      next=this.next=this.open(this.epoch+1);
      await next.connect();
      if (next.state!=='running') throw Error('Standby ASR closed');
    } catch (error) {
      if (this.next===next) this.failedStandby(error?.openingCategory);
      return;
    }
    if (this.next===next) this.switchIfQuiet();
  }

  failedStandby(category) {
    this.cancelNext();
    this.retryAt=this.evidence.at()+BACKOFF_MS;
    this.options.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'renewal-failed',
      ...(this.options.retryOpening && category && {category})});
  }

  switchIfQuiet() {
    if (!this.quiet(PREPARE_MS)) return this.cancelNext();
    if (!this.quiet(QUIET_MS)) return;
    const prev=this.active, offset=this.offset;
    this.offset+=prev.live.sentBytes/32;
    this.epoch++;
    this.focusedAt=undefined;
    this.awaitingEnd=undefined;
    // A short tail has not gone on the wire yet. Keep it exactly once.
    this.next.pending=prev.pending;
    prev.pending=Buffer.alloc(0);
    this.active=this.next;
    this.next=null;
    // A late final for A can arrive after B has spoken but before the
    // provider announces B. An empty item queue is then insufficient.
    // Both timestamps refer to audio actually sent on the old socket,
    // including ASR-only pauses and excluding the pending PCM fragment.
    const {signal,lastEnd}=prev.live;
    const uncovered=signal.between(Math.max(lastEnd,prev.live.acceptFrom),signal.at()).voice;
    if (prev.live.items.size || uncovered) {
      this.drain={stream:prev,offset,waiting:[],ids:[...prev.live.items.keys()],
        uncovered:uncovered ? lastEnd : null,
        timer:setTimeout(()=>this.release(),DRAIN_MS)};
      prev.finish();
    } else prev.close();
    this.options.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'renewed',model:this.model});
  }

  discardInput() {
    // Drop both old results and active-stream callbacks waiting behind
    // them. The active stream keeps the same PCM clock and pending bytes.
    if (this.drain) this.release(true);
    if (this.recovery) {
      this.offset+=this.recovery.bytes/32;
      this.recovery.frames=[];
      this.recovery.bytes=0;
    } else this.active.discardInput();
  }

  release(discard=false) {
    const {stream,timer,waiting,ids,uncovered}=this.drain;
    this.drain=null;
    clearTimeout(timer);
    stream.close();
    if (this.closed || discard) return;
    if (ids.some(id=>!stream.live.completed.has(id)) ||
        (uncovered!=null && stream.live.lastEnd<=uncovered)) {
      this.options.onWithdraw?.();
      this.options.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'drain-failed'});
    }
    for (const emit of waiting) if (!this.closed) emit(this.offset);
  }

  finish() {
    if (this.recovery) {
      this.close();
      this.options.onClose?.();
      return;
    }
    this.ending=true;
    this.cancelNext();
    this.active.finish();
  }

  cancelNext() {
    const next=this.next;
    this.next=null;
    next?.close();
  }

  close() {
    this.closed=true;
    this.recovery=null;
    this.cancelNext();
    this.active.close();
    if (this.drain) this.release();
  }
}
