// Seed 2.5 realtime is an item-based JSON protocol, independent of the
// older SAUC binary stream. Its native word clock is always the primary.
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {followingWords} from './ultra-timing82.mjs';
import {SeedConversation} from './seed-conversation.mjs';

const url='wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime';
const transcription='conversation.item.input_audio_transcription.';
const ms=n=>Number.isSafeInteger(n) && n>=0;
const clean=s=>typeof s==='string' ? s.trim() : '';
// A one-language preference can bias unrelated speech even after a switch.
// Give the transcriber examples in the original scripts, never a target
// language. This is ASR session context only, not part of the conversation.
const multilingualContext='Je peux parler français. I can speak English. 日本語を話します。한국어도 해요。中文、方言都可以。';

export function seedMedium(env,estimateLanguage) {
  return seedRealtime(env,estimateLanguage,'medium');
}

// Only the server deployment may select the transcription delay. Room
// and personal phone configurations continue to use the medium profile.
export function seedRealtime(env,estimateLanguage,transcriptionDelay) {
  if (!['low','medium'].includes(transcriptionDelay)) throw Error('Unsupported Seed transcription delay');
  const context=env.VOICE_ULTRA_CONTEXTUAL_LISTENING==='1';
  const guard=context && env.VOICE_ULTRA_GUARD_ENROLLMENT==='1';
  const mix=context && env.VOICE_ULTRA_PRESERVE_MIX==='1';
  // Optional transcription preference for this deployment. Keep it separate
  // from the call history, the assistant prompt and caller-supplied options.
  const multilingual=env.VOICE_ULTRA_SEED_MULTILINGUAL==='1';
  const rolling=multilingual && env.VOICE_ULTRA_SEED_CONVERSATION==='1';
  const preference=rolling ? '' : multilingual ? multilingualContext : clean(env.VOICE_ULTRA_SEED_TRANSCRIPTION_PREFERENCE);
  const transcriptionPreference=preference.length<=160 && !/[\u0000-\u001f\u007f]/u.test(preference) ? preference : '';
  // LID estimates a language family. A private deployment can map Wu to
  // its locally relevant variety. Never infer a city from the label alone.
  const wuDialect=env.VOICE_ULTRA_SEED_WU_DIALECT==='shanghai' ? 'shanghai' : '';
  const model=env.VOICE_ULTRA_ASR, apiKey=env.VOLCENGINE_ASR_API_KEY;
  return {
    timing:true,...(guard && mix && {pairedVoiceProbe:true}),
    createAsr(options) {
      const stream=new SeedStream({...options,model,apiKey,estimateLanguage,transcriptionPreference,wuDialect,multilingual,rolling,transcriptionDelay});
      if (options.speakerInfo && env.VOICE_ULTRA_SPEAKER_REVIEW==='1') stream.speakerReview=true;
      if (context && options.speechEvidence)
        Object.assign(stream,{contextualListening:true,guardEnrollment:guard,preserveMix:mix});
      return stream;
    },
  };
}

function settings({model,endWindowMs,hotwords,speakerInfo,transcriptionPreference,wuDialect,multilingual,transcriptionDelay}) {
  // The room's standard 400 ms checkpoint includes the local voice
  // decision. Seed VAD alone split mid-phrase breaths at that setting.
  // Keep drafts flowing immediately, allow 120 ms more for the final.
  const silence=ms(endWindowMs) && endWindowMs>=100 && endWindowMs<=5000 &&
    endWindowMs!==400 ? endWindowMs : 520;
  return {
    session:{type:'transcription',audio:{input:{
      format:{type:'pcm',rate:16000},
      transcription:{model,delay:transcriptionDelay,...(hotwords?.length && {keywords:hotwords})},
      turn_detection:{type:'server_vad',silence_duration_ms:silence},
    }}},
    extension:{request:{
      mode:'transcribe',show_words_timestamps:true,enable_speaker_info:speakerInfo,
      ...((wuDialect || multilingual) && {enable_lid:true}),
      ...(transcriptionPreference && {context:[{
        role:'user',content:[{type:'input_text',text:transcriptionPreference}],
      }]}),
    }},
  };
}

// The clock is the submitted PCM (including room-inserted silence). The
// service's usage counter and the time the event arrived are not word ends.
function timed(words,start,limit) {
  const out=[];
  if (Array.isArray(words)) for (const w of words) {
    if (!ms(w?.start_ms) || !ms(w.end_ms) || w.start_ms<start ||
        w.end_ms<=w.start_ms || w.end_ms>limit || !clean(w.text)) continue;
    out.push({text:w.text,start_time:w.start_ms,end_time:w.end_ms});
  }
  return out;
}

function strongLanguage(extension) {
  if (!extension) return;
  const raw=extension.lid_lang_score;
  const score=typeof raw==='string' && /^(?:0\.\d+|1(?:\.0+)?)$/.test(raw) ? Number(raw) : raw;
  if (typeof score!=='number' || !(score>=0.90 && score<=1)) return;
  return extension.lid_lang;
}

function languageOf(extension,{wuDialect,multilingual,rolling}) {
  const label=strongLanguage(extension);
  if (label==='speech_dia_wuu') return wuDialect;
  if (!multilingual) return;
  // Seed sometimes renders spoken Japanese in Chinese and normalizes
  // Cantonese to written Chinese. “other_langs” identifies neither a
  // specific language nor a dialect. Leave it to the textual estimate.
  if (rolling && label==='other_langs') return 'other';
  if (label==='speech_fr') return 'fr';
  if (label==='speech_ja') return 'ja';
  if (label==='speech_ko') return 'ko';
  if (label==='speech_dia_cant') return 'yue';
  if (label==='speech_mand') return 'zh';
  if (label==='speech_en') return 'en';
}

function finals(item,event,limit,options) {
  const text=clean(event.transcript);
  if (!text) return [];
  const segments=event.extension?.segments;
  // The segment and VAD clocks occasionally round the same boundary
  // one millisecond apart. Clamp only that discrepancy inside the item.
  // Never extend the upload clock or move a word to rescue a label.
  const spans=[];
  for (const s of Array.isArray(segments) ? segments : []) {
    if (!clean(s?.text) || !ms(s.start_ms) || !ms(s.end_ms) || s.end_ms>limit ||
        !/^[0-9]{1,2}$/.test(String(s.speaker))) continue;
    const start_ms=Math.max(s.start_ms,item.start);
    const end_ms=Math.min(s.end_ms,item.end??limit);
    if (start_ms-s.start_ms>1 || s.end_ms-end_ms>1 || end_ms<=start_ms) continue;
    spans.push({...s,start_ms,end_ms});
  }
  const words=timed(event.words,item.start,limit);
  const end=item.end ?? spans.reduce((end,s)=>Math.max(end,s.end_ms),words.at(-1)?.end_time??0);
  if (!(end>item.start && end<=limit)) return [];
  const row=(start_time,end_time,text,speaker_id,acousticLanguage)=>({
    text,start_time,end_time,definite:true,
    words:words.filter(w=>w.start_time>=start_time && w.end_time<=end_time),
    additions:{source:'seed-realtime',...(speaker_id!=null && {speaker_id}),...(acousticLanguage && {acousticLanguage})},
  });
  // Segments describe who spoke, not a second transcript. Keep the full
  // sentence on any discrepancy. Send simultaneous speakers as one packet.
  if (spans.length && spans.length===segments.length && spans.every(s=>s.end_ms<=end) &&
      spans.map(s=>s.text).join('').replace(/\s/g,'')===text.replace(/\s/g,'')) {
    if (new Set(spans.map(s=>s.speaker)).size>1)
      return spans.map(s=>row(s.start_ms,s.end_ms,s.text,s.speaker));
    // The acoustic estimate covers the whole item, never one of several
    // speakers. Discard it on uncertain attribution, keeping the transcript.
    return [row(item.start,end,text,spans[0].speaker,languageOf(event.extension,options))];
  }
  const unsegmented=segments==null || (Array.isArray(segments) && !segments.length);
  return [row(item.start,end,text,undefined,unsegmented && languageOf(event.extension,options))];
}

class SeedStream {
  constructor(options) {
    const {speakerInfo=false,model,estimateLanguage}=options;
    Object.assign(this,{options,speakerInfo,speakerTurns:speakerInfo,model,estimateLanguage});
    this.multilingual=options.multilingual;
    this.items=new Map();
    this.recent=new Set();
    this.spans=[];
    this.sent=this.after=0;
    if (options.rolling) this.conversation=new SeedConversation({
      ready:()=>this.ready && !this.closed && this.items.size===0 && this.socket.readyState===WebSocket.OPEN,
      publish:(event_id,context)=>this.send('session.update',{event_id,session:{type:'transcription'},extension:{request:{context}}}),
      report:options.onDiagnostic,background:multilingualContext,
    });
  }

  connect() {
    if (this.closed) return Promise.reject(Error('ASR closed'));
    return this.connection??=new Promise((resolve,reject)=>{
      const {apiKey,createWebSocket=(...args)=>new WebSocket(...args),setupTimeoutMs=10000}=this.options;
      const socket=this.socket=createWebSocket(url,{headers:{'X-Api-Key':apiKey},
        handshakeTimeout:setupTimeoutMs,maxPayload:4*1024*1024});
      this.reject=reject;
      const fail=()=>{
        if (this.closed) return;
        const ready=this.ready;
        this.close();
        if (ready) this.options.onError?.(Error('Seed ASR unavailable'));
      };
      this.timer=setTimeout(fail,setupTimeoutMs);
      this.timer.unref?.();
      socket.once('unexpected-response',(_,res)=>{res.resume();fail();});
      socket.on('error',fail);
      socket.once('close',()=>{
        if (this.closed) return;
        const ready=this.ready;
        this.close();
        if (ready) this.options.onClose?.();
      });
      socket.once('open',()=>{
        if (this.closed) return;
        try { this.send('session.create',settings({...this.options,speakerInfo:this.speakerInfo})); }
        catch { fail(); }
      });
      socket.on('message',data=>{
        try {
          const e=JSON.parse(data);
          if (e.type==='session.closed') return socket.close();
          if (this.closed) return;
          if (this.ready && this.conversation?.receive(e)) return;
          if (['error','session.failed',transcription+'failed'].includes(e.type)) return fail();
          if (e.type==='session.created') {
            clearTimeout(this.timer);
            this.ready=true;
            resolve(this);
          } else if (this.ready) this.result(e);
        } catch { fail(); } // Do not forward transport details or raw service errors.
      });
    });
  }

  send(type,data) {
    this.socket.send(JSON.stringify({type,event_id:randomUUID(),...data}));
  }

  append(pcm) {
    if (this.closed || !this.ready || !pcm.length) return;
    if (this.socket.readyState!==WebSocket.OPEN || this.socket.bufferedAmount>512*1024)
      throw Error('Seed ASR transport unavailable');
    // Send normal 20 ms frames immediately. Bound larger room flushes.
    for (let i=0;i<pcm.length;i+=3200) {
      const bytes=pcm.subarray(i,i+3200);
      this.send('input_audio_buffer.append',{audio:bytes.toString('base64')});
      this.sent+=bytes.length/32;
    }
  }

  result(e) {
    const id=e.item_id;
    if (typeof id!=='string' || !id) return;
    // Only speech_started opens a slot. Never recreate one from a late
    // packet after a camera handback or a repeated completion.
    if (e.type==='input_audio_buffer.speech_started') {
      if (!ms(e.audio_start_ms) || e.audio_start_ms<this.after ||
          e.audio_start_ms>this.sent || this.items.has(id) || this.recent.has(id)) return;
      if (this.items.size>=32) throw Error('Missing ASR endpoint');
      this.items.set(id,{start:e.audio_start_ms});
      return;
    }
    const item=this.items.get(id);
    if (!item || item.finals) return;
    if (e.type==='input_audio_buffer.speech_stopped') {
      if (ms(e.audio_end_ms) && e.audio_end_ms>item.start && e.audio_end_ms<=this.sent)
        item.end=e.audio_end_ms;
    } else if (e.type===transcription+'partial') {
      const text=clean(e.partial_transcript);
      const words=timed(e.words,item.start,item.end??this.sent);
      const end=words.at(-1)?.end_time;
      // A full replacement, never a delta. Only a timed draft can reach
      // the normal playback preview; a draft is never a completed turn.
      if (text && !end) return;
      item.words=words;
      item.draft=text ? [{text,start_time:item.start,end_time:end,words,definite:false,
        additions:{source:'stream'}}] : [];
      this.flush();
    } else if (e.type===transcription+'completed') {
      item.finals=finals(item,e,this.sent,this.options);
      this.flush();
    }
  }

  flush() {
    // A new onset can precede a previous sentence's completed event.
    // Retain its newest draft while delivering finals in microphone order.
    for (const [id,item] of this.items) {
      const rows=item.finals ?? item.draft;
      if (!rows) break;
      if (item.finals) {
        this.items.delete(id);
        this.recent.add(id);
        if (this.recent.size>64) this.recent.delete(this.recent.values().next().value);
        this.spans=[...this.spans,...rows.map(r=>r.words.slice(-100))].slice(-6);
      } else item.draft=undefined;
      if (rows.length) {
        item.visible=true;
        this.options.onResult?.({body:{result:{utterances:rows}}});
      } else if (item.visible) {
        item.visible=false;
        this.options.onWithdraw?.();
      }
      if (!item.finals || this.closed) break;
    }
    this.conversation?.flush();
  }

  pendingAfter(end,mic=ms=>ms) {
    for (const item of this.items.values()) if (mic(item.start)>=end) return true;
    return false;
  }

  followingSpeech(end,mic,at) {
    const current=this.items.values().next().value?.words;
    return followingWords(current ? [...this.spans,current.slice(-100)] : this.spans,
      this.after,end,mic,at);
  }

  discardInput() {
    this.after=this.sent;
    this.items.clear();
    this.spans=[];
    this.conversation?.clear();
  }

  close() {
    if (this.closed) return;
    this.closed=true;
    this.conversation?.close();
    clearTimeout(this.timer);
    if (!this.ready) this.reject?.(Error('Seed ASR could not start'));
    this.discardInput();
    const s=this.socket;
    if (!s || s.readyState>=WebSocket.CLOSING) return;
    if (!this.ready || s.readyState!==WebSocket.OPEN) return s.terminate();
    // A closed call never emits another turn while the service drains.
    try { this.send('session.close'); }
    catch { return s.terminate(); }
    const timer=setTimeout(()=>s.terminate(),2000);
    timer.unref?.();
    s.once('close',()=>clearTimeout(timer));
  }
}
