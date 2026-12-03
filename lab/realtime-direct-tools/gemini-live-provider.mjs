import {randomUUID} from 'node:crypto';
import {Converter} from 'opencc-js/t2cn';
import {TOOL_RESULT_MAX_BYTES} from './search-result.mjs';

export const GEMINI_LIVE_MODEL = 'gemini-4-live';
export const GEMINI_LIVE_VOICE = 'Aoede';
export const GEMINI_LIVE_VOICES = Object.freeze([
  {id:'Aoede',label:'Aoede · 轻快亲切（推荐）'},
  {id:'Leda',label:'Leda · 年轻明亮'},
  {id:'Sulafat',label:'Sulafat · 温暖柔和'},
].map(Object.freeze));

const UPSTREAM = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const IMAGE_INTERVAL_MS = 1000;
const IMAGE_QUEUE_BYTES = 64 * 1024;
const MIC_QUEUE_BYTES = 128 * 1024;
const SPEECH_LANGUAGE = 'zh-Hans';
const SIMPLIFIED_CHINESE = '用普通话回答，中文回复和转写一律使用简体中文。';
let simplifyCaption;
const instruction = text => ({parts:[{text}]});
const blob = (mimeType, bytes) => ({mimeType,data:bytes.toString('base64')});

export function geminiLiveVoice(voice = GEMINI_LIVE_VOICE) {
  if (!GEMINI_LIVE_VOICES.some(choice => choice.id === voice)) throw Error('不支持这个 Gemini Live 音色，请从页面列表选择');
  return voice;
}

export class GeminiLiveBridge {
  constructor(request, {createWebSocket, apiKey, voice, resume, connectTimeoutMs = 12000, now = Date.now}) {
    Object.assign(this, {request,createWebSocket,apiKey,voice:geminiLiveVoice(voice),connectTimeoutMs,now});
    this.inputRate = request.inputSampleRate === 16000 ? 16000 : 24000;
    this.resume = resume?.voice === this.voice ? resume : null;
    this.calls = new Map();
    this.backgroundTools = new Set();
    this.notices = [];
    this.instructions = [request.instructions,SIMPLIFIED_CHINESE].filter(Boolean).join('\n');
    simplifyCaption ??= Converter({from:'t',to:'cn'});
    this.lastImageAt = -Infinity;
  }

  connect() {
    return this.connection ??= this.openWithResume();
  }

  async openWithResume() {
    try {
      await this.open(this.resume?.handle);
    } catch (error) {
      if (this.closed || !this.resume?.handle || error.code !== 1008) throw error;
      this.resume = {...this.resume,handle:undefined};
      this.request.onDiagnostic?.({stage:'resume-rejected'});
      await this.open();
    }
  }

  setup(handle) {
    const declarations = (this.request.tools ?? []).map(({name,description,parameters}) => ({
      name,description,behavior:name === 'current_time' ? 'NON_BLOCKING' : 'BLOCKING',...(parameters ? {parametersJsonSchema:parameters} : {}),
    }));
    return {
      model:'models/' + GEMINI_LIVE_MODEL,
      generationConfig:{
        responseModalities:['AUDIO'],
        thinkingConfig:{thinkingLevel:'MINIMAL'},
        speechConfig:{languageCode:SPEECH_LANGUAGE,voiceConfig:{prebuiltVoiceConfig:{voiceName:this.voice}}},
      },
      systemInstruction:instruction(this.instructions),
      ...(declarations.length ? {tools:[{functionDeclarations:declarations}]} : {}),
      realtimeInputConfig:{
        activityHandling:'START_OF_ACTIVITY_INTERRUPTS',
        automaticActivityDetection:{
          startOfSpeechSensitivity:'START_SENSITIVITY_LOW',
          prefixPaddingMs:80,
          silenceDurationMs:350,
        },
        turnCoverage:'TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO',
      },
      inputAudioTranscription:{},
      outputAudioTranscription:{languageCodes:[SPEECH_LANGUAGE]},
      sessionResumption:handle ? {handle} : {},
      contextWindowCompression:{slidingWindow:{}},
    };
  }

  async open(handle) {
    if (!this.apiKey || this.closed) throw Error('Gemini Live 语音连接未就绪');
    const socket = await this.createWebSocket(UPSTREAM, {
      headers:{'x-goog-api-key':this.apiKey},handshakeTimeout:this.connectTimeoutMs,
      maxPayload:2 * 1024 * 1024,perMessageDeflate:false,
    });
    if (this.closed) { socket.close(); throw Error('Gemini Live 通话已结束'); }
    this.socket = socket;
    await new Promise((resolve, reject) => {
      const ownsSocket = () => this.socket === socket && !this.closed;
      const fail = (message, code) => {
        clearTimeout(timer);
        if (this.socket !== socket) return;
        this.socket = null;
        socket.close();
        if (this.ready) {
          this.ready = false;
          if (!this.closed) this.request.onClose?.('link-loss');
        } else reject(Object.assign(Error(message),{code}));
      };
      this.abortSetup = () => fail('Gemini Live 通话已结束');
      const timer = setTimeout(() => fail('Gemini Live 连接超时'), this.connectTimeoutMs);
      const setup = () => this.send({setup:this.setup(handle)});
      socket.on('error', () => fail('Gemini Live 上游连接失败'));
      socket.on('unexpected-response', (_, response) => {
        response.resume();
        fail(`Gemini Live 拒绝连接（HTTP ${response.statusCode}）`);
      });
      socket.on('close', code => fail(`Gemini Live 上游连接关闭（${code}）`, code));
      socket.on('message', raw => {
        if (!ownsSocket()) return;
        let event;
        try { event = JSON.parse(raw.toString()); } catch { return fail('Gemini Live 返回了无效事件'); }
        if (event.setupComplete && !this.ready) {
          clearTimeout(timer);
          this.abortSetup = null;
          this.ready = true;
          this.resumed = Boolean(handle);
          if (handle) this.request.onDiagnostic?.({stage:'session-resumed'});
          resolve();
          this.request.onReady?.();
        } else if (this.ready) this.receive(event);
      });
      if (socket.readyState === 1) setup();
      else socket.once('open', setup);
    });
  }

  send(event) {
    if (this.closed || this.socket?.readyState !== 1) return false;
    this.socket.send(JSON.stringify(event));
    return true;
  }

  sendAudio(pcm) {
    if (!this.ready || !this.socket || this.socket.bufferedAmount >= MIC_QUEUE_BYTES) return;
    this.send({realtimeInput:{audio:blob(`audio/pcm;rate=${this.inputRate}`,pcm)}});
  }

  sendUserMessage(text) {
    if (!this.ready) return false;
    this.flushImage(true);
    return this.send({realtimeInput:{text}});
  }

  triggerGreeting(text) {
    if (this.resumed) {
      this.sendUserMessage('电话刚重新接通。若刚才有话没说完，从自然的断点接下去；若已经说完，只简短说一声接上了。');
    } else if (this.resume?.assistant) {
      this.sendUserMessage(`电话刚重新接通。你上一句是：${JSON.stringify(this.resume.assistant)}。如果没有说完，从自然的断点继续。`);
    } else this.sendUserMessage(text);
  }

  speakProgress(text, {source = 'V-backend-summary', script = false} = {}) {
    if (!text || !this.ready) return;
    if (source === 'task-progress') this.notices = this.notices.filter(notice => notice.source !== source);
    this.notices.push({text,source,script});
    this.flushNotice();
  }

  flushNotice() {
    if (this.response || this.input || this.nextNotice || !this.notices.length) return;
    const notice = this.notices.shift();
    this.nextNotice = notice;
    this.send({realtimeInput:{text:'这是 V 的通话播报，请直接逐字说出下面的内容，不要调用工具：' + notice.text}});
  }

  beginBackgroundTool(id) {
    this.adoptBackgroundTool(id);
    this.submitToolResult(id,{accepted:true,status:'working',instruction:'简短确认正在处理。等真实结果回来再说结果。'});
  }

  adoptBackgroundTool(id) { this.backgroundTools.add(id); }

  completeBackgroundTool(id, result, options = {}) {
    if (!this.backgroundTools.delete(id) || result?.cancelled) return;
    const full = result?.result ?? result?.text ?? result?.error;
    const spoken = options.spokenText ?? full;
    if (typeof spoken !== 'string' || !spoken) return;
    if (typeof full === 'string' && full !== spoken) {
      this.send({clientContent:{turns:[{role:'model',parts:[{text:'刚才工具的完整结果：' + full.slice(0,6000)}]}],turnComplete:false}});
    }
    if (options.speak) options.speak(spoken);
    else this.speakProgress(spoken,{script:options.displayedFullResult === true});
  }

  updateTerminalContext(text, previous) {
    if (previous && this.instructions.includes(previous)) this.instructions = this.instructions.replace(previous, () => text);
    else this.instructions += '\n' + text;
    this.send({contextUpdate:{systemInstruction:instruction(this.instructions)}});
  }

  sendImage(jpeg, {still = false} = {}) {
    if (!this.ready) return false;
    if (still) this.still = {jpeg,expires:this.now() + 10000};
    else this.still = null;
    this.heldFrame = {jpeg,expires:this.now() + 10000};
    return this.flushImage() || still;
  }

  holdFrame(jpeg) {
    this.still = null;
    this.heldFrame = {jpeg,expires:this.now() + 10000};
  }

  flushImage(forQuestion = false) {
    const now = this.now();
    const image = this.heldFrame?.expires > now ? this.heldFrame.jpeg : forQuestion && this.still?.expires > now ? this.still.jpeg : null;
    if (!image || now - this.lastImageAt < IMAGE_INTERVAL_MS || this.socket?.bufferedAmount >= IMAGE_QUEUE_BYTES) return false;
    if (!this.send({realtimeInput:{video:blob('image/jpeg',image)}})) return false;
    this.lastImageAt = now;
    this.heldFrame = null;
    return true;
  }

  beginResponse() {
    if (this.response) return this.response;
    // A turn can finish generating while its PCM is still playing. If Google
    // answers the caller's new turn, retire only that old audio still on the phone.
    if (this.clientPlaying) this.clearResponse('response-replaced');
    const response = {id:randomUUID(),text:'',caption:'',notice:this.nextNotice};
    this.nextNotice = null;
    this.response = response;
    this.audioResponseId = response.id;
    this.request.onEvent?.({type:'response.created',responseId:response.id});
    return response;
  }

  clearResponse(reason) {
    const id = this.response?.id ?? this.audioResponseId;
    if (!id || id === this.clearedResponseId) return;
    this.clearedResponseId = id;
    this.request.onClearAudio?.(reason,{retiredResponseId:id});
  }

  playbackState(speaking) { this.clientPlaying = speaking === true; }

  handleBargeIn({confirmed = false} = {}) {
    if (!confirmed) return;
    this.clearResponse('barge-in');
  }

  cancelPendingResponse() { this.clearResponse('cancelled'); }

  startInput() {
    if (this.input) return;
    this.input = {id:randomUUID(),text:''};
    this.flushImage(true);
    this.request.onEvent?.({type:'input_audio_buffer.speech_started'});
    this.request.onInputSpeech?.(true);
  }

  finishInput() {
    if (!this.input) return;
    const {id,text} = this.input;
    this.input = null;
    const recognized = Boolean(text.trim());
    this.request.onInputCaption?.('');
    this.request.onInputSpeech?.(false,{recognized});
    this.request.onEvent?.({type:'input_audio_buffer.speech_stopped'});
    if (recognized) this.request.onTranscript?.('user',text,true,undefined,{turnId:id,playbackEcho:this.request.isPlaybackEcho?.(text) === true});
  }

  receive(event) {
    if (event.sessionResumptionUpdate?.resumable && event.sessionResumptionUpdate.newHandle) {
      this.handle = event.sessionResumptionUpdate.newHandle;
    }
    if (event.goAway) this.request.onDiagnostic?.({stage:'go-away'});
    if (event.voiceActivity?.type === 'ACTIVITY_START') this.startInput();
    if (event.voiceActivity?.type === 'ACTIVITY_END' && this.input) this.input.ended = true;
    for (const id of event.toolCallCancellation?.ids ?? []) this.calls.delete(id);
    const content = event.serverContent;
    if (content) this.receiveContent(content);
    for (const call of event.toolCall?.functionCalls ?? []) {
      if (!call.id || !call.name || this.calls.has(call.id) || this.calls.size >= 128) continue;
      this.finishInput();
      this.calls.set(call.id,call.name);
      this.request.onToolCall?.({callId:call.id,name:call.name,args:call.args ?? {}});
    }
  }

  receiveContent(content) {
    const partial = content.interimInputTranscription?.text;
    const input = content.inputTranscription;
    if (partial || input?.text) {
      this.startInput();
      if (input?.text) this.input.text += input.text;
      this.request.onInputCaption?.(partial || this.input.text);
    }
    if (input?.finished || this.input?.ended && input?.text) this.finishInput();
    if (content.interrupted) {
      this.clearResponse('barge-in');
      this.interrupted = true;
    }
    const output = content.outputTranscription?.text;
    const audio = (content.modelTurn?.parts ?? []).filter(part => !part.thought && part.inlineData?.mimeType?.startsWith('audio/pcm') && part.inlineData.data);
    if (!this.interrupted && (output || audio.length)) {
      this.finishInput();
      const response = this.beginResponse();
      const metadata = {responseId:response.id};
      if (response.id !== this.clearedResponseId) {
        if (output) {
          response.text += output;
          // Convert the accumulated output so phrases split across WebSocket parts use the same dictionary.
          response.caption = simplifyCaption(response.text);
          this.request.onTranscript?.('assistant',response.caption,false,response.notice?.source,metadata);
        }
        for (const part of audio) this.request.onAudio?.(Buffer.from(part.inlineData.data,'base64'),response.notice?.script ? {...metadata,source:'injected-speech'} : metadata);
      }
    }
    if (content.turnComplete) {
      const response = this.response;
      this.response = null;
      if (response) {
        const cancelled = this.interrupted || response.id === this.clearedResponseId;
        if (!cancelled && response.caption) {
          this.assistant = response.caption.slice(-800);
          this.request.onTranscript?.('assistant',response.caption,true,response.notice?.source,{responseId:response.id});
        }
        this.request.onResponseDone?.({responseId:response.id,status:cancelled ? 'cancelled' : 'completed'});
      }
      this.interrupted = false;
      this.nextNotice = null;
      if (!this.input?.ended) this.flushNotice();
    }
  }

  submitToolResult(id, result) {
    const name = this.calls.get(id);
    if (!name) return;
    const response = result && typeof result === 'object' && !Array.isArray(result) ? result : {result};
    if (Buffer.byteLength(JSON.stringify(response)) > TOOL_RESULT_MAX_BYTES) throw Error('Gemini Live 工具结果过大');
    this.calls.delete(id);
    // Only the immediate, local clock lookup should interrupt generation to read its result.
    // An ignored aside is still acknowledged to Google without prompting an answer.
    const reply = {id,name,response};
    if (name === 'current_time') {
      if (response.ignored) reply.scheduling = 'SILENT';
      else if (typeof response.now === 'string') reply.scheduling = 'INTERRUPT';
    }
    this.send({toolResponse:{functionResponses:[reply]}});
  }

  lastWords() {
    return {voice:this.voice,handle:this.handle ?? this.resume?.handle,assistant:this.response?.caption.slice(-800) || this.assistant || this.resume?.assistant};
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.abortSetup?.();
    this.ready = false;
    this.socket?.close();
    this.socket = null;
    this.calls.clear();
    this.backgroundTools.clear();
    this.notices = [];
  }
}
