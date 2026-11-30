import {randomUUID} from 'node:crypto';
import {Pcm24To16Resampler} from '../seeduplex-realtime-provider.mjs';

export const SEED_REALTIME_MODEL = '1.3.0.0';
export const SEED_REALTIME_VOICE = 'zh_female_xiaohe_jupiter_bigtts';
const endpoint = 'wss://openspeech.bytedance.com/api/v3/realtime';
const frameBytes = 640; // 20 ms of 16 kHz mono PCM16.

// The audio/video service owns turn-taking. Transcription is presentation only.
// A canceled response retires queued audio even if a late packet follows it.
export class SeedRealtimeBridge {
  constructor(request, {createWebSocket, apiKey}) {
    this.request = request;
    this.createWebSocket = createWebSocket;
    this.apiKey = apiKey;
    this.resampler = request.inputSampleRate === 16000 ? null : new Pcm24To16Resampler();
    this.microphone = Buffer.alloc(0);
    this.retired = new Set();
    this.pendingTools = new Set();
    this.pendingQuestions = new Map();
    this.lastImageAt = -Infinity;
    this.ready = false;
  }
  send(message) {
    if (this.socket?.readyState !== 1 || this.closed) return false;
    this.socket.send(JSON.stringify({event_id:randomUUID(),...message}));
    return true;
  }
  async connect() {
    const socket = await this.createWebSocket(endpoint, {headers:{'X-Api-Key':this.apiKey,'X-Api-Connect-Id':randomUUID()}, maxPayload:2*1024*1024});
    if (this.closed) { socket.on('error',()=>{}); socket.close(); throw Error('通话已结束'); }
    this.socket = socket;
    await new Promise((resolve,reject) => {
      const timeout = setTimeout(() => fail('实时音视频连接超时'), 12000);
      const fail = message => {
        clearTimeout(timeout);
        if (this.ready && !this.closed) this.request.onError?.(new Error(message));
        reject(new Error(message));
        this.close();
      };
      socket.on('error', () => fail('实时音视频连接失败，请检查模型权限'));
      socket.on('close', () => fail('实时音视频连接已断开'));
      socket.on('message', raw => {
        if (this.closed) return;
        let event;
        try { event = JSON.parse(raw); } catch { return fail('实时音视频消息格式错误'); }
        if (event.type === 'error') {
          const code = String(event.error?.code ?? '');
          return fail(code.startsWith('55') ? '火山实时音视频服务暂时不可用，请稍后重拨。' : '实时音视频请求被拒绝，请检查模型权限和配置。');
        }
        if (event.type === 'session.created' && !this.ready) {
          clearTimeout(timeout);
          this.ready = true;
          this.clock = setInterval(() => this.tick(), 20);
          resolve();
        } else if (this.ready) this.receive(event);
      });
      socket.once('open', () => this.send({
        type:'session.create',
        session:{model:SEED_REALTIME_MODEL,instructions:this.request.instructions,
          audio:{input:{format:{type:'pcm',rate:16000}},output:{format:{type:'pcm_s16le',rate:24000},voice:SEED_REALTIME_VOICE}},
          tools:(this.request.tools ?? []).map(({name,description,parameters}) => ({type:'function',name,description,parameters}))},
        extension:{video:{frame_format:'JPEG',frame_rate:2},extra:{enable_proactive_speak:true}}
      }));
    });
  }
  sendAudio(pcm) {
    if (!this.ready || this.typed) return;
    const input = this.resampler ? this.resampler.push(pcm) : pcm;
    this.microphone = Buffer.concat([this.microphone,input]).subarray(-16000);
  }
  tick() {
    if (!this.ready || this.socket.bufferedAmount > 256*1024) return;
    // A photo is one capture. Keep it in the video stream while the caller's
    // question is reaching the model, including the time needed to synthesize it.
    if (this.still) {
      const now = performance.now();
      if (now >= this.still.until) this.still = null;
      else if (now - this.lastImageAt >= 500) this.appendImage(this.still.jpeg,now);
    }
    const source = this.typed?.pcm ?? this.microphone;
    const bytes = Buffer.alloc(frameBytes);
    source.copy(bytes,0,0,frameBytes);
    this.send({type:'input_audio_buffer.append',audio:bytes.toString('base64')});
    if (!this.typed) { this.microphone = source.subarray(frameBytes); return; }
    this.typed.pcm = source.subarray(frameBytes);
    if (!this.typed.pcm.length) {
      // Leave end-of-turn detection to the model, just like a microphone utterance.
      this.typed.finish(true);
      this.typed = null;
    }
  }
  async sendTypedSpeech(text, audio) {
    const pcm = await audio;
    if (!this.ready || this.typed || !pcm?.length) return false;
    // The synthesized utterance is the input. A history insertion would add a second user turn.
    this.microphone = Buffer.alloc(0);
    return new Promise(finish => { this.typed = {pcm,finish}; this.typedTranscript = text; });
  }
  sendImage(jpeg, {still = false} = {}) {
    const now = performance.now();
    if (!this.ready) return false;
    // Keep the newest selection for the next video tick even if the previous
    // picture has just been sent. Live video supplies its own next frame.
    this.still = still ? {jpeg,until:now+10000} : null;
    if (this.socket.bufferedAmount > 256*1024 || now-this.lastImageAt < 500) return still;
    return this.appendImage(jpeg,now);
  }
  appendImage(jpeg,now) {
    this.lastImageAt = now;
    return this.send({type:'input_image_buffer.append',frame_id:randomUUID(),image:jpeg.toString('base64')});
  }
  rememberQuestion(id) {
    if (!id || this.pendingQuestions.has(id)) return;
    if (this.pendingQuestions.size >= 8) this.finishQuestion(this.pendingQuestions.keys().next().value);
    this.pendingQuestions.set(id,{chunks:[],timer:null});
  }
  finishQuestion(id) {
    const question = this.pendingQuestions.get(id);
    if (!question) return;
    this.pendingQuestions.delete(id);
    clearTimeout(question.timer);
    for (const chunk of question.chunks) this.request.onTranscript?.('assistant',...chunk);
  }
  receive(e) {
    // The documented created/canceled pair shares question_id. Audio chunks can
    // additionally carry a different synthesis response_id.
    const id = e.question_id || e.response_id || e.response?.id;
    const r = this.request;
    if (e.type === 'response.created') {
      if (id && this.retired.has(id)) return;
      this.audioResponseId = id ?? randomUUID();
      this.responseActive = true;
      r.onProtocolEvent?.({type:e.type,response_id:this.audioResponseId});
      return;
    }
    if (e.type === 'response.canceled') {
      const retiredResponseId = id ?? this.audioResponseId;
      if (retiredResponseId) {
        if (this.retired.has(retiredResponseId)) return;
        this.retired.add(retiredResponseId);
        if (this.retired.size > 128) this.retired.delete(this.retired.values().next().value);
      }
      if (id && this.audioResponseId && this.audioResponseId !== id) return;
      this.responseActive = false;
      r.onClearAudio?.('provider-canceled',{retiredResponseId});
      r.onResponseDone?.({status:'cancelled',responseId:retiredResponseId});
      return;
    }
    if (e.type.startsWith('response.') && id && (this.retired.has(id) || (this.audioResponseId && id !== this.audioResponseId))) return;
    const meta = {responseId:this.audioResponseId};
    const text = e.text || e.transcript || e.delta || e.content;
    const inputItem = e.item_id ?? e.question_id;
    switch (e.type) {
      case 'conversation.item.input_audio_transcription.started':
        this.rememberQuestion(inputItem);
        break;
      case 'conversation.item.input_audio_transcription.delta':
        this.rememberQuestion(inputItem);
        if (!this.typedTranscript && typeof text === 'string') {
          this.captionItem = inputItem;
          r.onInputCaption?.(text);
        }
        break;
      case 'conversation.item.input_audio_transcription.failed':
      case 'conversation.item.input_audio_transcription.completed':
        // A draft is separate from the final chat row. A late final for an
        // earlier item must leave the current draft visible.
        if (!inputItem || !this.captionItem || inputItem === this.captionItem) {
          r.onInputCaption?.('');
          this.captionItem = undefined;
        }
        if (e.type.endsWith('.completed') && !this.typedTranscript && typeof text === 'string') {
          r.onTranscript?.('user',text,true,undefined,{turnId:e.question_id || e.item_id});
        }
        this.typedTranscript = null;
        this.finishQuestion(inputItem);
        break;
      case 'response.output_text.delta':
      case 'response.output_text.done':
        if (this.responseActive && typeof text === 'string') {
          const chunk = [text,e.type.endsWith('.done'),undefined,meta];
          const question = this.pendingQuestions.get(e.question_id);
          if (question) {
            // The provider may return the answer before finishing ASR for its
            // question. Order captions together; audio always plays immediately.
            question.chunks.push(chunk);
            question.timer ??= setTimeout(() => this.finishQuestion(e.question_id),4000);
          } else r.onTranscript?.('assistant',...chunk);
        }
        break;
      case 'response.output_audio.delta':
        if (this.responseActive && typeof (e.audio ?? e.delta) === 'string') r.onAudio(Buffer.from(e.audio ?? e.delta,'base64'),meta);
        break;
      case 'response.done':
        if (this.responseActive) r.onResponseDone?.({status:'completed',...meta});
        this.responseActive = false;
        break;
      case 'response.function_call_arguments.done':
        for (const item of e.items ?? []) {
          if (!item.call_id || this.pendingTools.has(item.call_id)) continue;
          let args;
          try { args = JSON.parse(item.arguments); } catch { continue; }
          this.pendingTools.add(item.call_id);
          r.onToolCall?.({callId:item.call_id,itemId:item.call_id,name:item.name,args});
        }
        break;
    }
  }
  submitToolResult(callId,result) {
    if (this.pendingTools.delete(callId)) this.send({type:'conversation.item.create',items:[{role:'tool',call_id:callId,content:[{type:'input_text',text:JSON.stringify(result)}]}]});
  }
  beginBackgroundTool(callId) { this.submitToolResult(callId,{accepted:true}); }
  completeBackgroundTool(callId,result,options={}) {
    if (this.pendingTools.has(callId)) this.submitToolResult(callId,result);
    else if (options.spokenText) this.speakProgress(options.spokenText);
  }
  speakProgress(text) { if (text) this.send({type:'speech_text_buffer.commit',text}); }
  updateTerminalContext(next,previous) {
    this.request.instructions = this.request.instructions.replace(previous,next);
    this.send({type:'session.update',session:{instructions:this.request.instructions}});
  }
  triggerGreeting() { this.speakProgress(this.request.greetingText ?? '你好，我是 V。'); }
  sendUserMessage(text) { this.send({type:'conversation.item.create',items:[{id:randomUUID(),type:'message',role:'user',content:[{type:'input_text',text}]}]}); }
  close() {
    if (this.closed) return;
    if (this.ready) this.send({type:'session.close'});
    this.closed = true;
    this.ready = false;
    clearInterval(this.clock);
    for (const question of this.pendingQuestions.values()) clearTimeout(question.timer);
    this.pendingQuestions.clear();
    this.still = null;
    this.typed?.finish(false);
    this.typed = null;
    this.microphone = Buffer.alloc(0);
    this.socket?.close();
  }
}
