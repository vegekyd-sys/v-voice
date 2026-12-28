// LiveTranslate emits independent source and translation items. Only the
// microphone's original transcription is a possible turn for Ultra.
import {createSpeechEvidence} from './speech-evidence.mjs';

export const LIVE_TRANSLATE = 'qwen3.8-livetranslate-flash-realtime';

export function liveSettings() {
  return {
    input_modalities:['audio'], output_modalities:['text'],
    audio:{input:{format:{type:'pcm',sample_rate:16000},
      // Speaker detection uses the provider's own end window. Sub-second
      // endpoints over continuous speech come from the local room observer.
      turn_detection:{type:'speaker_detection',threshold:0.5}}},
    translation:{language:'zh'},
  };
}

const validMs = n => Number.isSafeInteger(n) && n >= 0;
const original = 'conversation.item.input_audio_transcription.';
const otherVoice=(a,b)=>Boolean(a?.speaker && b?.speaker && a.speaker!==b.speaker);
const JOIN_OTHER_MS=120;

function remember(keys,key) {
  keys.add(key);
  if (keys.size>512) keys.delete(keys.values().next().value);
}

function source(item) {
  return {text:item.text.trim(),start_time:item.start,end_time:item.end,definite:true,
    additions:{source:'livetranslate',...(item.speaker ? {speaker_id:item.speaker} : {})}};
}

// The room already understands a packet with several finalized speaker
// spans. Retain those timestamps, even for two simultaneous voices. A
// split with one label stays a single utterance for that speaker.
function packet(items) {
  const rows=items.map(source);
  const first=rows[0];
  if (rows.length===1) return first;
  const ids = new Set(items.map(item=>item.speaker));
  if (ids.size>1 && !ids.has(undefined)) {
    // The room reconstructs sections by joining the exact spans.
    return rows;
  }
  return {...first,text:rows.map(row=>row.text).join(' '),
    end_time:Math.max(...items.map(i=>i.end)),
    ...(ids.size>1 ? {additions:{source:'livetranslate'}} : {})};
}

export class LiveTranscript {
  constructor(emit, withdraw) {
    this.emit = emit;
    this.withdraw = withdraw;
    this.items = new Map();
    this.seen = new Set();
    this.completed = new Set();
    // This clock includes ASR-only pause frames and may carry separated
    // audio. The original microphone clock cannot answer "still speaking"
    // for these samples. Only frame measurements are kept here.
    this.signal = createSpeechEvidence();
    this.sentBytes = 0;
    this.lastEnd = -1;
    this.acceptFrom = 0;
    this.speakerEnds = new Map();
  }

  sent(pcm) {
    this.signal.push(pcm);
    this.sentBytes+=pcm.length;
  }

  joinMs(end) {
    const now=this.sentBytes/32;
    // The next exact continuation can be announced several frames after
    // a short final. Only wait for it if speech is already on the wire.
    // Never bridge a real gap or wait past the usual caption deadline.
    if (now-end>1600) return 40;
    const after=this.signal.between(end+120,now);
    return after.voice && after.voicedMs>=160 ? 440 : 40;
  }

  accept(event) {
    const {type,item_id:id,event_id:key} = event;
    if (type !== 'input_audio_buffer.speech_started' && type !== 'input_audio_buffer.speech_stopped' &&
        !(typeof type==='string' && type.startsWith(original))) return;
    if (typeof id !== 'string' || !id || id.length>256 || this.completed.has(id)) return;
    if (typeof key==='string' && key.length>0 && key.length<=256) {
      if (this.seen.has(key)) return;
      remember(this.seen,key);
    }
    const item = this.items.get(id);
    if (type === 'input_audio_buffer.speech_started') {
      if (item || !validMs(event.audio_start_ms) || event.audio_start_ms<this.acceptFrom) return;
      if (this.items.size>=16) throw Error('Missing source endpoint');
      const speaker = event.speaker_id;
      this.items.set(id,{id,start:event.audio_start_ms,text:'',
        speaker:Number.isInteger(speaker) && speaker>0 && speaker<=99 ? speaker : undefined});
      this.flush();
      return;
    }
    if (!item) return;
    switch (type) {
      case 'input_audio_buffer.speech_stopped':
        if (!validMs(event.audio_end_ms) || event.audio_end_ms<item.start) throw Error('Invalid source endpoint');
        item.end ??= event.audio_end_ms;
        break;
      case original+'delta':
        if (item.done || typeof event.delta!=='string') return;
        item.text += event.delta;
        break;
      case original+'completed':
        if (item.done || typeof event.transcript!=='string') return;
        item.text = event.transcript;
        item.done = true;
        break;
      case original+'failed':
        throw Error('Source transcription failed');
      default: return;
    }
    if (item.text.length>65536) throw Error('Unbounded source item');
    this.flush();
  }

  discardInput(pendingBytes) {
    // Vision already owns these samples. A source item may arrive after
    // handback, even without an earlier draft. Without word times there
    // is no safe way to attribute a phrase that spans the boundary.
    this.acceptFrom=(this.sentBytes+pendingBytes)/32;
    for (const item of this.items.values()) this.remove(item);
    this.latest=undefined;
    clearTimeout(this.timer);
  }

  close() {
    clearTimeout(this.timer);
    this.items.clear();
  }

  waitFor(ms) {
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.flush(true),ms);
    this.timer.unref?.();
  }

  remove(item) {
    this.items.delete(item.id);
    remember(this.completed,item.id);
    clearTimeout(this.timer);
  }

  // Item ids prevent redelivery. An end time alone cannot do so: a
  // different speaker can finish entirely inside the last delivered span.
  parallel(item) {
    return item.end<=this.lastEnd && otherVoice(item,this.latest) &&
      item.start<this.lastEnd && item.end>this.latest.start &&
      item.end>(this.speakerEnds.get(item.speaker)??-1);
  }

  publish(items) {
    // A provider retry may give the same span a new id before the batch
    // has advanced speakerEnds. Retire both ids but deliver it only once.
    const spans=items.filter((item,index)=>!item.speaker || items.findIndex(other=>
      other.speaker===item.speaker && other.start===item.start && other.end===item.end)===index);
    const rows=packet(spans);
    if (items.some(i=>this.parallel(i))) {
      for (const row of [rows].flat()) row.additions.parallel=true;
    }
    for (const item of items) {
      this.remove(item);
      if (item.speaker) this.speakerEnds.set(item.speaker,Math.max(item.end,this.speakerEnds.get(item.speaker)??-1));
      if (item.end>this.lastEnd) {
        this.lastEnd=item.end;
        this.latest={start:item.start,speaker:item.speaker};
      }
    }
    this.emit(rows);
  }

  // Source deltas append, the final replaces them. Use only the sent
  // PCM cursor for a preview with no end. Never invent word timestamps.
  // There can be only one draft on the floor at any given time.
  flush(release=false) {
    while (this.items.size) {
      const [a,...rest] = this.items.values();
      const text = a.text.trim();
      if (!a.done || a.end==null) {
        // If a second voice completes first over continuous audio, give
        // both finals a short chance to form a single turn, then release
        // the completed question even if the first voice is still active.
        const b=rest[0];
        if (otherVoice(a,b) && b.done && b.text.trim() && b.start>=a.start &&
            b.start<(a.end??Infinity) && b.end>b.start && (b.end>this.lastEnd || this.parallel(b))) {
          if (release) {
            if (a.preview) this.withdraw?.();
            this.publish([b]);
            release=false;
            continue;
          }
          if (a.pending!==b) {
            a.pending=b;
            this.waitFor(JOIN_OTHER_MS);
          }
        }
        const end = a.end ?? Math.floor(this.sentBytes/32);
        if (text && !a.done && text!==a.preview && end>Math.max(a.start,this.lastEnd)) {
          a.preview = text;
          this.emit({text,start_time:a.start,end_time:end,definite:false,additions:{source:'stream',...(a.speaker && {speaker_id:a.speaker})}});
        }
        return;
      }
      if (!text || a.end<=a.start || (a.end<=this.lastEnd && !this.parallel(a))) {
        this.remove(a);
        if (a.preview) this.withdraw?.();
        release=false;
        continue;
      }
      // The server can send the next start immediately AFTER completing
      // a short prefix, e.g. a greeting in the middle of a single breath.
      // Normally wait one frame for an exact continuation. Preserve every
      // speaker span. Do not let a continuous room renew the deadline.
      const items=[a];
      for (let tail=a; items.length<3; tail=items.at(-1)) {
        const next=rest.shift();
        if (next && (next.start<tail.start || next.start>tail.end)) break;
        const short=tail.end-a.start<=2400 && this.sentBytes/32>=tail.end+400;
        if (!next || !next.done || next.end==null) {
          const changing=otherVoice(tail,next);
          if (release || (!short && !(changing && next.start<tail.end))) break;
          a.deadline ??= performance.now()+3200;
          if (a.waiting!==items.length || a.neighbour!==next) {
            a.waiting=items.length;
            a.neighbour=next;
            // Give simultaneous finals a chance to arrive together. An
            // open item from a different voice must not hold the one
            // that finished for the duration of that speaker's sentence.
            const wait=!next ? this.joinMs(tail.end) : changing ? JOIN_OTHER_MS : 3200;
            this.waitFor(Math.min(wait,a.deadline-performance.now()));
          }
          return;
        }
        if (!next.text.trim() || next.end<=next.start ||
            (next.end<=this.lastEnd && !this.parallel(next))) break;
        items.push(next);
      }
      this.publish(items);
      release=false;
    }
  }
}
