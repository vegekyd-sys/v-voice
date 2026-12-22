// LiveTranslate emits independent source and translation items. Only the
// microphone's original transcription is a possible turn for Ultra.
export const LIVE_TRANSLATE = 'qwen3.8-livetranslate-flash-realtime';

export function liveSettings() {
  return {
    input_modalities:['audio'], output_modalities:['text'],
    audio:{input:{format:{type:'pcm',sample_rate:16000},
      turn_detection:{type:'speaker_detection',threshold:0.5,silence_duration_ms:240}}},
    translation:{language:'zh'},
  };
}

const validMs = n => Number.isSafeInteger(n) && n >= 0;
const original = 'conversation.item.input_audio_transcription.';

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
    this.sentBytes = 0;
    this.lastEnd = -1;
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
      if (item || !validMs(event.audio_start_ms)) return;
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

  // Source deltas append, the final replaces them. Use only the sent
  // PCM cursor for a preview with no end. Never invent word timestamps.
  // There can be only one draft on the floor at any given time.
  flush(release=false) {
    while (this.items.size) {
      const [a,...rest] = this.items.values();
      const text = a.text.trim();
      if (!a.done || a.end==null) {
        const end = a.end ?? Math.floor(this.sentBytes/32);
        if (text && !a.done && text!==a.preview && end>Math.max(a.start,this.lastEnd)) {
          a.preview = text;
          this.emit({text,start_time:a.start,end_time:end,definite:false,additions:{source:'stream'}});
        }
        return;
      }
      if (!text || a.end<=Math.max(a.start,this.lastEnd)) {
        this.remove(a);
        if (a.preview) this.withdraw?.();
        release=false;
        continue;
      }
      // The server can send the next start immediately AFTER completing
      // a short prefix, e.g. a greeting in the middle of a single breath.
      // Wait one audio frame for an exact continuation. Preserve every
      // speaker span. Do not let a continuous room renew the deadline.
      const items=[a];
      for (let tail=a; items.length<3; tail=items.at(-1)) {
        const next=rest.shift();
        if (next && (next.start<tail.start || next.start>tail.end)) break;
        const short=tail.end-a.start<=2400 && this.sentBytes/32>=tail.end+400;
        if (!next || !next.done || next.end==null) {
          if (!short || release) break;
          a.deadline ??= performance.now()+3200;
          if (a.waiting!==items.length || a.neighbour!==next) {
            a.waiting=items.length;
            a.neighbour=next;
            this.waitFor(Math.min(next?3200:40, a.deadline-performance.now()));
          }
          return;
        }
        if (!next.text.trim() || next.end<=next.start) break;
        items.push(next);
      }
      for (const item of items) this.remove(item);
      this.lastEnd = Math.max(...items.map(i=>i.end));
      this.emit(packet(items));
      release=false;
    }
  }
}
