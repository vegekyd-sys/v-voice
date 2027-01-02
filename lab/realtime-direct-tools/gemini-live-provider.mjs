import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {TOOL_RESULT_MAX_BYTES} from './search-result.mjs';

export const GEMINI_LIVE_MODEL = 'gemini-4-live';
// How much the model reasons before it answers: MINIMAL (the fast default) or LOW, MEDIUM, HIGH (background reasoning).
export const GEMINI_THINKING_LEVELS = Object.freeze(['MINIMAL','LOW','MEDIUM','HIGH']);
export const geminiThinkingLevel = level => GEMINI_THINKING_LEVELS.includes(String(level ?? '').toUpperCase()) ? String(level).toUpperCase() : 'MINIMAL';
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
const SWITCH_WAIT_MS = 8000;
const LIVE_INSTRUCTIONS = [
  '没有明确的来电者语言时默认说普通话，中文文字用简体中文。每轮跟随来电者当前使用的语言，换语言就自然切换。英语、法语和其他语言都用地道的发音和表达。',
  '工具调用的垫话与回执后的回答都用当前对话语言，工具说明、结果或主机播报的文字语言不改变对话语言。',
  '查询很快就能返回时，直接调用并回答。如果确实需要垫话，每个用户请求最多说一句、只说一次，后续工具调用和等待期间不要重说。',
  '媒体只有拿到已生成的实际结果才可以说做好了。提交成功、排队或渲染中只说正在做，完成状态不明就如实说明。屏幕显示以显示回执为准。',
].join('\n');
const SENTENCE = /[。！？!?]+[”’」』"')\]]*|\.(?=\s|$)/u;
const CHINESE_LANGUAGE = /^(?:zh|cmn|yue)(?:-|$)/iu;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
let captionConverter;
const instruction = text => ({parts:[{text}]});
const blob = (mimeType, bytes) => ({mimeType,data:bytes.toString('base64')});

// Some output transcriptions carry a stray control tag after the audio's
// actual words, then unrelated text. Stop at that boundary, including when
// it straddles two frames. Never stream the extra text to the board or save
// it in the conversation. Audio delivery and ordinary fragments stay live.
function spokenCaption(caption, text, final) {
  if (caption.ended) return '';
  const value = (caption.prefix ?? '') + text;
  caption.prefix = '';
  const at = value.indexOf('<');
  if (at < 0) return value;
  const marker = /<\/?thought>/iu.exec(value);
  if (marker) {
    caption.ended = true;
    return value.slice(0,marker.index);
  }
  const tail = value.slice(value.lastIndexOf('<'));
  if (!final && ['<thought>','</thought>'].some(tag=>tag.startsWith(tail.toLowerCase()))) {
    caption.prefix = tail;
    return value.slice(0,-tail.length);
  }
  return value;
}

// A short, complete spoken answer can also be followed by an untagged
// numbered Markdown block in one transcription frame. Keep that out of
// captions, board prompts and history unless enough PCM actually follows.
// 60 characters per second plus a frame of slack is deliberately generous.
// Ordinary incremental captions and the PCM itself are never held.
function backedByAudio(caption, text, final) {
  if (!caption.unmatched && !(caption.text && !caption.pending.trim() && text.length >= 96 &&
      (text.match(/(?:^|\n)[ \t]*\d{1,2}[.)][ \t]+\*\*[^*\n]{1,80}\*\*/gu)?.length ?? 0) >= 2)) return text;
  const block = (caption.unmatched ?? '') + text;
  const enough = block.length <= 32 + (caption.seconds ?? 0) * 60;
  caption.unmatched = enough || final ? '' : block;
  return enough ? block : '';
}

function appendCaption(caption, text, final = false) {
  caption.pending += backedByAudio(caption,spokenCaption(caption,text,final),final);
  let delta = '';
  for (let end; (end = SENTENCE.exec(caption.pending));) {
    const length = end.index + end[0].length;
    const sentence = caption.pending.slice(0,length);
    const key = sentence.trim().normalize('NFC');
    if (key !== caption.previous || caption.emitted) {
      delta += sentence.slice(caption.emitted);
      caption.text += sentence;
      caption.previous = key;
    }
    caption.pending = caption.pending.slice(length);
    caption.emitted = 0;
  }
  // An isolated "__" after a complete sentence can otherwise replace the
  // real answer on screen. Hold only that possible suffix. More words (e.g.
  // __init__) release it verbatim, as does a preceding Markdown opener.
  if (caption.previous && !caption.emitted && /^\s*_{1,2}\s*$/u.test(caption.pending) && !caption.text.includes('__')) {
    if (!final) return delta;
    if (caption.pending.trim() === '__') caption.pending = '';
  }
  // A prefix matching the previous sentence may be a replay. Hold only that
  // prefix until it diverges, completes, or the provider closes the turn.
  if (final || !caption.previous?.startsWith(caption.pending.trimStart().normalize('NFC'))) {
    delta += caption.pending.slice(caption.emitted);
    caption.emitted = caption.pending.length;
  }
  return delta;
}

export function geminiLiveVoice(voice = GEMINI_LIVE_VOICE) {
  if (!GEMINI_LIVE_VOICES.some(choice => choice.id === voice)) throw Error('不支持这个 Gemini Live 音色，请从页面列表选择');
  return voice;
}

export class GeminiLiveBridge {
  constructor(request, {createWebSocket, apiKey, voice, resume, connectTimeoutMs = 12000, now = Date.now, thinkingLevel = 'MINIMAL'}) {
    Object.assign(this, {request,createWebSocket,apiKey,voice:geminiLiveVoice(voice),connectTimeoutMs,now,thinkingLevel:geminiThinkingLevel(thinkingLevel)});
    this.inputRate = request.inputSampleRate === 16000 ? 16000 : 24000;
    this.resume = resume?.voice === this.voice ? resume : null;
    this.calls = new Map();
    this.backgroundTools = new Set();
    this.notices = [];
    this.instructions = [request.instructions,LIVE_INSTRUCTIONS].filter(Boolean).join('\n');
    this.proactive = this.resume?.proactive === true;
    this.history = this.resume?.history?.slice() ?? [];
    this.lastImageAt = -Infinity;
  }

  connect() {
    return this.connection ??= this.openWithResume();
  }

  async openWithResume() {
    const convert = await (captionConverter ??= import('opencc-js/t2cn').then(({Converter}) => Converter({from:'t',to:'cn'})));
    this.simplifyCaption = (text, language) => {
      if (language && language !== 'und' && !CHINESE_LANGUAGE.test(language)) return text;
      return text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu,phrase=>KANA.test(phrase) ? phrase : convert(phrase));
    };
    try {
      await this.open(this.resume?.handle);
    } catch (error) {
      if (this.closed || !this.resume?.handle || error.code !== 1008) throw error;
      this.resume = {...this.resume,handle:undefined};
      this.request.onDiagnostic?.({stage:'resume-rejected'});
      await this.open();
    }
  }

  setup(handle, proactive = this.proactive, history = []) {
    // Background reasoning (thinkingLevel LOW/MEDIUM/HIGH) takes NON_BLOCKING functions only: the model may go on speaking
    // while a tool runs and answers when its result comes (Live API, Thinking). MINIMAL, the fast default, keeps BLOCKING.
    const behavior = this.thinkingLevel === 'MINIMAL' ? 'BLOCKING' : 'NON_BLOCKING';
    const declarations = (this.request.tools ?? []).map(({name,description,parameters}) => ({
      name,description,behavior,...(parameters ? {parametersJsonSchema:parameters} : {}),
    }));
    return {
      model:'models/' + GEMINI_LIVE_MODEL,
      generationConfig:{
        responseModalities:['AUDIO'],
        thinkingConfig:{thinkingLevel:this.thinkingLevel},
        speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName:this.voice}}},
      },
      systemInstruction:instruction(history.length
        ? this.instructions + '\n以下是本通电话的近期对话，继续沿用语境和来电者语言：\n' + JSON.stringify(history)
        : this.instructions),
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
      outputAudioTranscription:{},
      ...(proactive ? {proactivity:{proactiveVideo:true}} : {}),
      sessionResumption:handle ? {handle} : {},
      contextWindowCompression:{slidingWindow:{}},
    };
  }

  async open(handle, {proactive = this.proactive, replace = false} = {}) {
    if (!this.apiKey || this.closed) throw Error('Gemini Live 语音连接未就绪');
    const socket = await this.createWebSocket(UPSTREAM, {
      headers:{'x-goog-api-key':this.apiKey},handshakeTimeout:this.connectTimeoutMs,
      maxPayload:2 * 1024 * 1024,perMessageDeflate:false,
    });
    if (this.closed) { socket.close(); throw Error('Gemini Live 通话已结束'); }
    await new Promise((resolve, reject) => {
      let established = false;
      let failed = false;
      const fail = (message, code) => {
        if (failed) return;
        failed = true;
        clearTimeout(timer);
        if (!established) this.abortSetup = null;
        socket.close();
        if (!established) reject(Object.assign(Error(message),{code}));
        else if (this.socket === socket) {
          this.socket = null;
          this.ready = false;
          if (!this.closed) this.request.onClose?.('link-loss');
        }
      };
      this.abortSetup = () => fail('Gemini Live 通话已结束');
      const timer = setTimeout(() => fail('Gemini Live 连接超时'), this.connectTimeoutMs);
      const setup = () => socket.send(JSON.stringify({setup:this.setup(handle,proactive,handle ? [] : this.history)}));
      socket.on('error', () => fail('Gemini Live 上游连接失败'));
      socket.on('unexpected-response', (_, response) => {
        response.resume();
        fail(`Gemini Live 拒绝连接（HTTP ${response.statusCode}）`);
      });
      socket.on('close', code => fail(`Gemini Live 上游连接关闭（${code}）`, code));
      socket.on('message', raw => {
        if (failed || this.closed || established && this.socket !== socket) return;
        let event;
        try { event = JSON.parse(raw.toString()); } catch { return fail('Gemini Live 返回了无效事件'); }
        if (event.setupComplete && !established) {
          if (replace && (!this.ready || !this.canSwitchProactive())) return fail('Gemini Live 正在交谈，请稍后切换');
          clearTimeout(timer);
          this.abortSetup = null;
          const previous = this.socket;
          this.socket = socket;
          established = true;
          this.ready = true;
          this.proactive = proactive;
          if (replace) {
            this.handle = null;
            this.resume = null;
            this.heldFrame = null;
            this.lastImageAt = -Infinity;
          }
          this.resumed = Boolean(handle);
          previous?.close();
          if (handle) this.request.onDiagnostic?.({stage:'session-resumed'});
          resolve();
          if (!replace) this.request.onReady?.();
        } else if (established) this.receive(event);
      });
      if (socket.readyState === 1) setup();
      else socket.once('open', setup);
    });
  }

  canSwitchProactive() {
    return !this.input && !this.response && !this.clientPlaying && !this.calls.size && !this.backgroundTools.size && !this.nextNotice;
  }

  setProactive(on) {
    if (!this.ready || this.proactive === on && !this.proactiveSwitch) return Promise.resolve(this.proactive);
    const previous = this.proactiveSwitch ?? Promise.resolve();
    const next = previous.then(async () => {
      const deadline = performance.now() + SWITCH_WAIT_MS;
      while (this.ready && this.proactive !== on && !this.canSwitchProactive() && performance.now() < deadline) {
        await delay(100);
      }
      if (!this.ready || this.proactive === on || !this.canSwitchProactive()) return this.proactive;
      try {
        // Proactive video is a setup setting. Keep the old connection alive
        // until the new setup succeeds, and carry over recent dialogue.
        await this.open(undefined,{proactive:on,replace:true});
      } catch {
        if (!this.closed) this.request.onDiagnostic?.({stage:'proactivity-switch-failed'});
      }
      return this.proactive;
    }).finally(() => {
      if (this.proactiveSwitch === next) this.proactiveSwitch = null;
    });
    this.proactiveSwitch = next;
    return next;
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
    const wording = notice.script ? '用来电者当前的语言朗读稿件。稿件本来就是当前语言时逐字读' : '用来电者当前的语言简短播报这条消息';
    this.send({realtimeInput:{text:'这是 V 的通话播报。请' + wording + '，不要调用工具：' + notice.text}});
  }

  beginBackgroundTool(id, _question, {facts, host = false} = {}) {
    this.adoptBackgroundTool(id);
    // (A task the host handed on for the model has no call of the model's to answer.)
    if (host) return;
    if (this.calls.get(id) === 'explain_on_board' && this.request.tools?.some(t=>t.name==='ask_board')) {
      const instruction = this.response
        ? '已经回应过了。结束本轮，不再说话，等讲稿返回后再讲正文。'
        : '正在准备讲稿。尚未回应时只简短应一声。等讲稿返回后再讲正文，不要先讲一遍。';
      this.submitToolResult(id,{accepted:true,status:'working',instruction});
      return;
    }
    this.submitToolResult(id,{accepted:true,status:'working',instruction:'如果本轮还没说过垫话，用当前对话语言简短确认正在处理'+(facts?'，同时照 afterCall 告诉来电者要告诉的':'')+'。等真实结果回来再说结果。',...(facts?{afterCall:facts}:{})});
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
    else this.speakProgress(spoken,{script:options.script === true});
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

  /** V's reply is open until the service's turnComplete (the turn-end signal every adapter gives, see SeedDuplex's). */
  replyOpen() { return Boolean(this.response); }
  beginResponse() {
    if (this.response) return this.response;
    // A turn can finish generating while its PCM is still playing. If Google
    // answers the caller's new turn, retire only that old audio still on the phone.
    if (this.clientPlaying) this.clearResponse('response-replaced');
    const response = {id:randomUUID(),caption:{text:'',pending:'',emitted:0},notice:this.nextNotice};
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
    const {id,text,language} = this.input;
    this.input = null;
    const recognized = Boolean(text.trim());
    this.request.onInputCaption?.('');
    this.request.onInputSpeech?.(false,{recognized});
    this.request.onEvent?.({type:'input_audio_buffer.speech_stopped'});
    if (recognized) {
      const playbackEcho = this.request.isPlaybackEcho?.(text) === true;
      const caption = this.simplifyCaption(text,language);
      if (!playbackEcho) this.recordTurn('user',caption);
      this.request.onTranscript?.('user',caption,true,undefined,{turnId:id,playbackEcho});
    }
  }

  recordTurn(role,text) {
    this.history.push({role,text:text.slice(-800)});
    if (this.history.length > 8) this.history.shift();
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
      if (input?.languageCode) this.input.language = input.languageCode;
      this.request.onInputCaption?.(partial || this.input.text);
    }
    if (input?.finished || this.input?.ended && input?.text) this.finishInput();
    if (content.interrupted) {
      this.clearResponse('barge-in');
      this.interrupted = true;
    }
    const {text:output,languageCode} = content.outputTranscription ?? {};
    const audio = (content.modelTurn?.parts ?? []).filter(part => !part.thought && part.inlineData?.mimeType?.startsWith('audio/pcm') && part.inlineData.data);
    if (!this.interrupted && (output || audio.length)) {
      this.finishInput();
      const response = this.beginResponse();
      const metadata = {responseId:response.id};
      if (response.id !== this.clearedResponseId) {
        for (const part of audio) {
          const pcm = Buffer.from(part.inlineData.data,'base64');
          this.request.onAudio?.(pcm,response.notice?.script ? {...metadata,source:'injected-speech'} : metadata);
          const rate = Number(/rate=(\d+)/u.exec(part.inlineData.mimeType)?.[1]) || 24000;
          response.caption.seconds = (response.caption.seconds ?? 0) + pcm.length / (2 * rate);
        }
        if (output || response.caption.unmatched && audio.length) {
          if (languageCode) response.caption.language = languageCode;
          const delta = appendCaption(response.caption,output ?? '');
          if (delta) this.request.onTranscript?.('assistant',this.simplifyCaption(delta,response.caption.language),false,response.notice?.source,metadata);
        }
      }
    }
    if (content.turnComplete) {
      const response = this.response;
      this.response = null;
      if (response) {
        const cancelled = this.interrupted || response.id === this.clearedResponseId;
        if (!cancelled) {
          const {caption:parts} = response;
          appendCaption(parts,'',true);
          const caption = this.simplifyCaption(parts.text + parts.pending,parts.language);
          if (caption) {
            this.assistant = caption.slice(-800);
            this.recordTurn('assistant',caption);
            this.request.onTranscript?.('assistant',caption,true,response.notice?.source,{responseId:response.id});
          }
        }
        this.request.onResponseDone?.({responseId:response.id,status:cancelled ? 'cancelled' : 'completed'});
      }
      this.interrupted = false;
      this.nextNotice = null;
      if (!this.input?.ended) this.flushNotice();
      if (response) this.request.onReplyClosed?.();
    }
  }

  submitToolResult(id, result) {
    const name = this.calls.get(id);
    if (!name) return;
    const response = result && typeof result === 'object' && !Array.isArray(result) ? result : {result};
    if (Buffer.byteLength(JSON.stringify(response)) > TOOL_RESULT_MAX_BYTES) throw Error('Gemini Live 工具结果过大');
    this.calls.delete(id);
    this.send({toolResponse:{functionResponses:[{id,name,response}]}});
  }

  lastWords() {
    const parts = this.response?.caption;
    const partial = parts ? this.simplifyCaption(parts.text + parts.pending.slice(0,parts.emitted),parts.language).slice(-800) : '';
    return {voice:this.voice,handle:this.handle ?? this.resume?.handle,assistant:partial || this.assistant || this.resume?.assistant,proactive:this.proactive,history:this.history.slice()};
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
