// LiveTranslate can render new speech in the preceding source language,
// even inside input_audio_transcription.completed. Bound just its acoustic
// context. One socket owns each PCM byte. Ultra and the local room persist.
import {FRAME_MS} from './speech-evidence.mjs';

const WINDOW_MS = 12000;
const PREPARE_MS = 400;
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
      this.forward(stream,()=>error ? this.options.onError?.(error) : this.options.onClose?.());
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
      onError:ended, onClose:()=>ended(),
    });
    return stream;
  }

  connect() {
    return this.connection??=this.active.connect().then(()=>this);
  }

  quiet(windowMs) {
    const {live,state}=this.active;
    if (this.closed || this.ending || this.drain || state!=='running' ||
        live.lastEnd<0 || live.sentBytes/32<WINDOW_MS) return false;
    const now=this.evidence.at();
    if (now<this.retryAt || now<windowMs) return false;
    const recent=this.evidence.between(now-windowMs,now);
    if (recent.frames!==windowMs/FRAME_MS || recent.voicedMs) return false;
    // Server endpoints can trail speech by over a second. Drain an open
    // item only in a low-energy gap, never on unvoiced audio alone. If a
    // new voice hasn't even received a start yet, wait for that as well.
    if (!live.items.size) return this.awaitingEnd!==live.lastEnd;
    const {peakDb}=this.evidence.between(now-320,now);
    return Number.isFinite(peakDb) && peakDb<=QUIET_PEAK_DB;
  }

  append(pcm) {
    if (this.closed || this.ending || !pcm?.length) return;
    this.active.append(pcm);
    const now=this.evidence.at();
    if (now>this.checkedAt && this.evidence.between(this.checkedAt,now).voicedMs)
      this.awaitingEnd=this.active.live.lastEnd;
    this.checkedAt=now;
    if (!this.quiet(PREPARE_MS)) return this.cancelNext();
    if (!this.next) void this.prepare();
    else if (this.next.state==='running') this.switchIfQuiet();
  }

  async prepare() {
    let next=null;
    try {
      next=this.next=this.open(this.epoch+1);
      await next.connect();
      if (next.state!=='running') throw Error('Standby ASR closed');
    } catch {
      if (this.next===next) this.failedStandby();
      return;
    }
    if (this.next===next) this.switchIfQuiet();
  }

  failedStandby() {
    this.cancelNext();
    this.retryAt=this.evidence.at()+BACKOFF_MS;
    this.options.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'renewal-failed'});
  }

  switchIfQuiet() {
    if (!this.quiet(PREPARE_MS)) return this.cancelNext();
    if (!this.quiet(QUIET_MS)) return;
    const prev=this.active, offset=this.offset;
    this.offset+=prev.live.sentBytes/32;
    this.epoch++;
    this.awaitingEnd=undefined;
    // A short tail has not gone on the wire yet. Keep it exactly once.
    this.next.pending=prev.pending;
    prev.pending=Buffer.alloc(0);
    this.active=this.next;
    this.next=null;
    if (prev.live.items.size) {
      this.drain={stream:prev,offset,waiting:[],ids:[...prev.live.items.keys()],
        timer:setTimeout(()=>this.release(),DRAIN_MS)};
      prev.finish();
    } else prev.close();
    this.options.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'renewed',model:this.model});
  }

  release() {
    const {stream,timer,waiting,ids}=this.drain;
    this.drain=null;
    clearTimeout(timer);
    stream.close();
    if (this.closed) return;
    if (ids.some(id=>!stream.live.completed.has(id))) {
      this.options.onWithdraw?.();
      this.options.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'drain-failed'});
    }
    for (const emit of waiting) if (!this.closed) emit(this.offset);
  }

  finish() {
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
    this.cancelNext();
    this.active.close();
    if (this.drain) this.release();
  }
}
