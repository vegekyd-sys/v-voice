import {MEDIA_CLI_START_NOTICE,SEED_VISUAL_TOOL,seedVisualExecution} from './media-cli-policy.mjs';
import {randomUUID} from 'node:crypto';
import {DOUBAO_PERSONAL_GREETING,Pcm24To16Resampler,classifySeeduplexError} from '../seeduplex-realtime-provider.mjs';

export const SEED_REALTIME_MODEL = '1.3.0.0';
export const SEED_REALTIME_VOICE = 'zh_female_xiaohe_jupiter_bigtts';
export const SEED_REALTIME_VOICES = Object.freeze([
  {id:SEED_REALTIME_VOICE,label:'小何 · 甜美活泼'},
  {id:'zh_female_vv_jupiter_bigtts',label:'Vivi · 活泼灵动'},
  {id:'zh_male_yunzhou_jupiter_bigtts',label:'云舟 · 沉稳男声'},
  {id:'zh_male_xiaotian_jupiter_bigtts',label:'小天 · 男声'}
].map(Object.freeze));
export function seedRealtimeVoice(voice = SEED_REALTIME_VOICE) {
  if (!SEED_REALTIME_VOICES.some(choice => choice.id === voice)) throw Error('不支持这个实时音视频音色');
  return voice;
}
const endpoint = 'wss://openspeech.bytedance.com/api/v3/realtime';
const frameBytes = 640; // 20 ms of 16 kHz mono PCM16.

const visualStartNotice = '用户明确要求用文字描述画图或生成短视频时，下一步直接调用 create_visual。你可以在提交工具的同一轮简短接话。修改已有素材或引用真实图片时使用 exec。按原请求跟进同一次创作；不能因追问或插话再次提交。只在收到成品和展示回执后报告结果。';
const researchInstructions = '用户一次要求多步时逐项完成。记忆里的对象用作查网页的依据，网页里的事实用作下一步输入。用户要根据资料作图或做短视频，收到资料后立即调用 create_visual。单纯问事实就直接答。';

// The audio/video service owns turn-taking. Transcription is presentation only.
// A canceled response retires queued audio even if a late packet follows it.
export class SeedRealtimeBridge {
  constructor(request, {createWebSocket, apiKey}) {
    this.request = request;
    this.visualTool = request.mediaCliAvailable && ['exec','process'].every(name=>request.tools?.some(tool=>tool.name===name));
    this.dialogId = request.previousDialog;
    this.createWebSocket = createWebSocket;
    this.apiKey = apiKey;
    this.resampler = request.inputSampleRate === 16000 ? null : new Pcm24To16Resampler();
    this.microphone = Buffer.alloc(0);
    this.retired = new Set();
    this.pendingTools = new Map();
    this.researchTurns = new Map();
    this.backgroundTools = new Map();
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
      this.abortConnect = () => {
        clearTimeout(timeout);
        reject(new Error('通话已结束'));
      };
      let failed = false;
      const fail = (message, detail = {category:'network',recoverable:true}) => {
        if (failed || this.closed || socket !== this.socket) return;
        failed = true;
        this.abortConnect = null;
        clearTimeout(timeout);
        this.request.onDiagnostic?.({stage:'upstream-error',category:detail.category,upstreamCode:detail.upstreamCode});
        if (this.ready && detail.recoverable && !this.recoveryAttempted && this.dialogId) {
          this.recoveryAttempted = true;
          this.ready = false;
          this.speechCaption = null;
          clearTimeout(this.clock);
          this.request.onDiagnostic?.({stage:'reconnecting',attempt:1});
          this.request.onClearAudio?.('provider-reconnecting',{retiredResponseId:this.audioResponseId});
          this.responseActive = false;
          this.microphone = Buffer.alloc(0);
          socket.close();
          void this.connect().then(() => {
            if (!this.closed) this.request.onDiagnostic?.({stage:'recovered',attempt:1});
          }).catch(() => { if (!this.closed) this.request.onError?.(new Error(message)); });
          return;
        }
        if (this.ready) this.request.onError?.(new Error(message));
        reject(new Error(message));
        if (!this.recoveryAttempted || this.ready) this.close();
        else socket.close();
      };
      socket.on('error', () => fail('实时音视频连接失败'));
      socket.on('close', code => {
        if (this.closed || socket !== this.socket || failed) return;
        this.request.onDiagnostic?.({stage:'upstream-closed',code});
        fail('实时音视频连接已断开');
      });
      socket.on('message', raw => {
        if (this.closed || failed || socket !== this.socket) return;
        let event;
        try { event = JSON.parse(raw); } catch { return fail('实时音视频消息格式错误'); }
        if (event.type === 'error') {
          const code = String(event.error?.code ?? '');
          return fail(code.startsWith('55') ? '火山实时音视频服务暂时不可用，请稍后重拨。' : '实时音视频请求被拒绝，请检查模型权限和配置。',classifySeeduplexError(event));
        }
        if (event.type === 'session.created' && !this.ready) {
          clearTimeout(timeout);
          this.abortConnect = null;
          this.ready = true;
          this.dialogId = event.session?.id || this.dialogId;
          // A fresh 20 ms delay after each callback slowly falls behind a
          // continuously recording microphone. Pace against the monotonic clock.
          let deadline = performance.now() + 20;
          const step = () => {
            if (!this.ready || this.closed || this.socket !== socket) return;
            this.tick();
            const now = performance.now();
            deadline = Math.max(deadline + 20, now + 4);
            this.clock = setTimeout(step, deadline - now);
          };
          this.clock = setTimeout(step, 20);
          resolve();
        } else if (this.ready) this.receive(event);
      });
      const adapt = text => this.visualTool ? text.replaceAll(MEDIA_CLI_START_NOTICE,visualStartNotice) : text;
      const instructions = [adapt(this.request.instructions ?? ''),'日常聊天和简短看图问题，先说能确定的第一句话。需要查资料才能确定的事实等回执再答。'];
      const tools = [...(this.request.tools ?? [])];
      if (this.visualTool) {
        instructions.push(researchInstructions,visualStartNotice);
        tools.push(SEED_VISUAL_TOOL);
      }
      socket.once('open', () => this.send({
        type:'session.create',
        session:{...(this.dialogId ? {id:this.dialogId} : {}),model:SEED_REALTIME_MODEL,instructions:instructions.join('\n'),
          audio:{input:{format:{type:'pcm',rate:16000}},output:{format:{type:'pcm_s16le',rate:24000},voice:this.request.voice ?? SEED_REALTIME_VOICE}},
          tools:tools.map(({name,description,parameters}) => ({type:'function',name,description:adapt(description ?? ''),parameters}))},
        extension:{video:{frame_format:'JPEG',frame_rate:2},extra:{enable_proactive_speak:false}}
      }));
    });
  }
  sendAudio(pcm) {
    if (!this.ready || this.typed) return;
    const input = this.resampler ? this.resampler.push(pcm) : pcm;
    this.microphone = Buffer.concat([this.microphone,input]).subarray(-16000);
  }
  tick() {
    if (!this.ready || this.socket.bufferedAmount > 1024*1024) return;
    const source = this.typed?.pcm ?? this.microphone;
    const bytes = Buffer.alloc(frameBytes);
    source.copy(bytes,0,0,frameBytes);
    this.send({type:'input_audio_buffer.append',audio:bytes.toString('base64')});
    // A photo is one capture. Keep it in the video stream while the caller's
    // question is reaching the model, including the time needed to synthesize it.
    if (this.still) {
      const now = performance.now();
      if (now >= this.still.until) this.still = null;
      else if ((this.socket.bufferedAmount ?? 0) <= 256*1024 && now - this.lastImageAt >= 500) this.appendImage(this.still.jpeg,now);
    }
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
    this.releaseQuestionPhoto();
    return new Promise(finish => { this.typed = {pcm,finish}; this.typedTranscript = text; });
  }
  sendImage(jpeg, {still = false} = {}) {
    if (!this.ready) return false;
    // Selecting an attachment while V is answering isn't another question.
    // Keep one JPEG locally until the caller speaks or sends the typed question.
    this.questionPhoto = null;
    if (still && this.hasResponded && !this.receivingSpeech && !this.typed) {
      this.still = null;
      this.questionPhoto = jpeg;
      return true;
    }
    return this.queueImage(jpeg,still);
  }
  releaseQuestionPhoto() {
    const jpeg = this.questionPhoto;
    if (!jpeg) return;
    this.questionPhoto = null;
    this.queueImage(jpeg,true);
  }
  queueImage(jpeg,still) {
    const now = performance.now();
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
    this.pendingQuestions.set(id,{deliveries:[],timer:null});
  }
  finishQuestion(id) {
    const question = this.pendingQuestions.get(id);
    if (!question) return;
    this.pendingQuestions.delete(id);
    clearTimeout(question.timer);
    for (const deliver of question.deliveries) deliver();
  }
  afterQuestion(id,deliver) {
    const question = this.pendingQuestions.get(id);
    if (!question) return deliver();
    question.deliveries.push(deliver);
    question.timer ??= setTimeout(() => this.finishQuestion(id),4000);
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
      this.hasResponded = true;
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
      this.speechCaption = null;
      r.onClearAudio?.('provider-canceled',{retiredResponseId});
      r.onResponseDone?.({status:'cancelled',responseId:retiredResponseId});
      return;
    }
    if (e.type.startsWith('response.') && id && this.retired.has(id)) return;
    if (e.type.startsWith('response.') && e.type !== 'response.function_call_arguments.done' && id && this.audioResponseId && id !== this.audioResponseId) return;
    const meta = {responseId:this.audioResponseId};
    const text = e.text || e.transcript || e.delta || e.content;
    const inputItem = e.item_id ?? e.question_id;
    switch (e.type) {
      case 'input_audio_buffer.speech_started':
        this.receivingSpeech = true;
        this.releaseQuestionPhoto();
        break;
      case 'conversation.item.input_audio_transcription.started':
        this.receivingSpeech = true;
        this.releaseQuestionPhoto();
        this.rememberQuestion(inputItem);
        break;
      case 'conversation.item.input_audio_transcription.delta':
        this.receivingSpeech = true;
        this.releaseQuestionPhoto();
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
        if (e.type.endsWith('.completed')) {
          this.latestQuestion = {id:e.question_id ?? inputItem,text:this.typedTranscript ?? text};
        }
        if (e.type.endsWith('.completed') && !this.typedTranscript && typeof text === 'string') {
          r.onTranscript?.('user',text,true,undefined,{turnId:e.question_id || e.item_id});
        }
        this.typedTranscript = null;
        this.receivingSpeech = false;
        this.finishQuestion(inputItem);
        break;
      case 'response.output_text.delta':
      case 'response.output_text.done':
        if (this.responseActive && typeof text === 'string') {
          const chunk = [text,e.type.endsWith('.done'),undefined,meta];
          this.afterQuestion(e.question_id,()=>r.onTranscript?.('assistant',...chunk));
        }
        break;
      case 'response.output_audio.delta':
        if (this.responseActive && typeof (e.audio ?? e.delta) === 'string') {
          if (this.speechCaption) {
            const {text,source} = this.speechCaption;
            this.speechCaption = null;
            r.onTranscript?.('assistant',text,true,source,meta);
          }
          r.onAudio(Buffer.from(e.audio ?? e.delta,'base64'),meta);
        }
        break;
      case 'response.done':
        if (this.responseActive) r.onResponseDone?.({status:'completed',...meta});
        this.responseActive = false;
        break;
      case 'response.function_call_arguments.done': {
        const calls = [];
        const results = new Map();
        for (const item of e.items ?? []) {
          if (!item.call_id || this.pendingTools.has(item.call_id)) continue;
          let args;
          try { args = JSON.parse(item.arguments); } catch { args = null; }
          calls.push({callId:item.call_id,itemId:item.call_id,name:item.name,args});
          this.pendingTools.set(item.call_id,results);
          results.set(item.call_id,null);
        }
        for (const call of calls) {
          if (call.args === null) this.submitToolResult(call.callId,{error:'工具参数格式有误'});
          else if (call.name===SEED_VISUAL_TOOL.name) {
            try {
              if (!this.visualTool) throw Error('本通话未开放创作。');
              const args = seedVisualExecution(call.args);
              this.afterQuestion(e.question_id,()=>r.onToolCall?.({...call,name:'exec',args,awaitMediaResult:true}));
            } catch (error) { this.submitToolResult(call.callId,{error:error.message}); }
          } else this.afterQuestion(e.question_id,()=>{
            const question = this.latestQuestion;
            if (this.visualTool && ['memory_search','web_search','web_fetch'].includes(call.name) &&
                question?.text && (!e.question_id || e.question_id===question.id)) {
              this.researchTurns.set(call.callId,{question,name:call.name});
            }
            // For our media runner the timeout is service-owned. Seed may
            // serialize a timeout as a string or supply milliseconds.
            if (this.visualTool && call.name==='exec' && /^\s*makaron(?:\s|$)/u.test(call.args?.command ?? '')) {
              r.onToolCall?.({...call,awaitMediaResult:true,args:{...call.args,timeoutSeconds:120}});
            } else {
              r.onToolCall?.(call);
            }
          });
        }
        break;
      }
    }
  }
  submitToolResult(callId,result) {
    const batch = this.pendingTools.get(callId);
    if (!batch || batch.get(callId)) return;
    const research = this.researchTurns.get(callId);
    this.researchTurns.delete(callId);
    let text = typeof result==='string' ? result : JSON.stringify(result);
    if (research && research.question===this.latestQuestion) {
      // The audio model resumes from this tool message. Keep the caller's
      // full request alongside the evidence across successive tool calls.
      text = JSON.stringify({
        original_request:research.question.text, tool:research.name, result,
        continuation:'对照原话：若只问事实，直接回答。若有后续步骤，在本轮直接调用下一项工具。要求基于官网时优先选厂商主域的产品页或文档，用 web_fetch 读取。引用规格、颜色、数量和排列时忠于页面原文；只有镜像或分销页面就如实说明。要求根据资料创作就将查到的具体细节写入 create_visual，立即调用。不要停在口头承诺。遵守权限、查询错误和用户取消。'
      });
    }
    batch.set(callId,{role:'tool',call_id:callId,content:[{type:'input_text',text}]});
    if ([...batch.values()].some(item => !item)) return;
    for (const id of batch.keys()) this.pendingTools.delete(id);
    this.send({type:'conversation.item.create',items:[...batch.values()]});
  }
  beginBackgroundTool(callId,question) {
    this.adoptBackgroundTool(callId,question);
    this.submitToolResult(callId,{accepted:true,status:'working',instruction:'只用一句短话确认已开始，结果稍后播报。不要先自行讲解或复述问题。'});
  }
  adoptBackgroundTool(callId,question) { this.backgroundTools.set(callId,question); }
  completeBackgroundTool(callId,result,options={}) {
    const question = this.backgroundTools.get(callId);
    if (!this.backgroundTools.delete(callId) || result?.cancelled) return;
    const text = options.spokenText || result?.result || result?.text || result?.error;
    if (typeof text !== 'string' || !text) return;
    if (question) this.send({type:'conversation.item.create',items:[
      {role:'user',content:[{type:'input_text',text:question}]},
      {role:'assistant',content:[{type:'input_text',text}]}
    ]});
    if (options.speak) options.speak(text);
    else this.speakProgress(text,{caption:true});
  }
  speakProgress(text,{caption=false,source='V-backend-summary'}={}) {
    if (!text || !this.ready) return;
    if (caption) this.speechCaption = {text,source};
    // A completed tool has no open generation to replace. Start a standalone
    // spoken turn, just as for the live provider's greeting.
    this.send({type:'speech_text_buffer.commit',text});
  }
  updateTerminalContext(next,previous,{notice='设备状态通知',reply='后续使用当前设备信息。'}={}) {
    this.request.instructions = this.request.instructions.replace(previous,()=>next);
    // A change on the board is silent context, not a new model configuration
    // or a request to speak during the current answer.
    this.send({type:'conversation.item.create',items:[
      {role:'user',content:[{type:'input_text',text:notice+'（状态更新，无需回复）：'+next}]},
      {role:'assistant',content:[{type:'input_text',text:reply}]}
    ]});
  }
  // The shared tool lifecycle can withdraw a premature claim of completion.
  // Microphone/VAD events never call this method on this provider.
  handleBargeIn({confirmed=false}={}) {
    if (!confirmed || !this.responseActive) return;
    this.send({type:'response.cancel'});
  }
  triggerGreeting() {
    if (!this.ready || this.greeted) return;
    this.greeted = true;
    this.speakProgress(this.request.greetingText ?? DOUBAO_PERSONAL_GREETING,{caption:true,source:'greeting'});
  }
  sendUserMessage(text) { this.send({type:'conversation.item.create',items:[{id:randomUUID(),type:'message',role:'user',content:[{type:'input_text',text}]}]}); }
  lastWords() { return {dialogId:this.dialogId}; }
  close() {
    if (this.closed) return;
    if (this.ready) this.send({type:'session.close'});
    this.closed = true;
    this.abortConnect?.();
    this.abortConnect = null;
    this.ready = false;
    clearTimeout(this.clock);
    for (const question of this.pendingQuestions.values()) clearTimeout(question.timer);
    this.pendingQuestions.clear();
    this.researchTurns.clear();
    this.still = null;
    this.questionPhoto = null;
    this.typed?.finish(false);
    this.typed = null;
    this.microphone = Buffer.alloc(0);
    this.socket?.close();
  }
}
