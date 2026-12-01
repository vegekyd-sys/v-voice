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
// The model decides when the caller has finished, and waits through a pause in an unfinished
// sentence (call of 12/01: five pauses of about 0.9 s in one request, none taken as its end).
// A turn the caller trails off in, or one the service never closes, is closed after this much
// quiet with input_audio_buffer.commit, the documented forced end of turn; the model then
// answers what was said so far.
const HESITATION_MS = 2000;
const VOICE_RMS = 600;
// V's own lines (results, lesson scripts, progress) wait until the caller has been quiet this long
// and nobody is mid-turn: spoken into the caller's sentence they were canceled at once (12/01, 295 s).
const HOST_QUIET_MS = 800;
// A short result line canceled within its first moment (the caller began to talk as it began) is said again once.
const HOST_RETRY_BYTES = 24000 * 2 * 1.2;
const HOST_RETRY_CHARS = 120;
// After a forced end of turn the model sometimes still says nothing (regression of 12/01: the
// commit acknowledged, then 120 s of silence). V then asks once for the words again.
const UNANSWERED_MS = 4000;
const UNANSWERED_LINE = '刚才那句我没接上，你再说一遍？';
// Opt-in protocol trace for a Candidate: event names, ids and sizes only, never text or audio.
const TRACE = process.env.VOICE_SEED_REALTIME_TRACE === '1';
// The model speaking up on its own (what it sees change, a pause): on in Volcengine's own web
// demo (extension.extra.enable_proactive_speak), off here unless a Candidate opts in for comparison.
const PROACTIVE = process.env.VOICE_SEED_REALTIME_PROACTIVE === '1';
function trace(direction, e) {
  if (!TRACE || e.type === 'input_audio_buffer.append' || e.type === 'input_image_buffer.append' ||
      /\.delta$/u.test(e.type ?? '')) return;
  const ids = Object.fromEntries(Object.entries(e).filter(([k]) => /_id$/u.test(k) && k !== 'event_id'));
  const items = Array.isArray(e.items) ? e.items.map(i => ({role:i.role, name:i.name, call:Boolean(i.call_id), bytes:JSON.stringify(i).length})) : undefined;
  console.error('seedrealtime.trace ' + JSON.stringify({at:Date.now(), direction, type:e.type, ...ids, ...(items ? {items} : {}),
    ...(e.error ? {error:{code:e.error.code, type:e.error.type}} : {})}));
}


// One line V says beside the call, on a short connection of its own: the call's own session never hears it.
// (Sent into the call's session while a function call is pending, a line cancels that reply, and the call's
// result is then never spoken: raw API, 12/01.) Nothing is said on this connection but the line.
// The audio comes faster than real time and ends with output_audio.done; there is no response.done.
export async function sayAsideLine(text,{createWebSocket,apiKey,voice=SEED_REALTIME_VOICE,onAudio,signal,timeoutMs=6000}) {
  signal?.throwIfAborted();
  const socket = await createWebSocket(endpoint,{headers:{'X-Api-Key':apiKey,'X-Api-Connect-Id':randomUUID()},maxPayload:2*1024*1024});
  return await new Promise((resolve,reject) => {
    let bytes = 0, over = false;
    const finish = error => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      try { socket.close(); } catch {}
      if (error && !bytes) reject(error); else resolve(bytes);
    };
    const timer = setTimeout(() => finish(Error('V 的旁白没有声音')),timeoutMs);
    const abort = () => finish(signal.reason ?? Error('已取消'));
    signal?.addEventListener('abort',abort,{once:true});
    const send = message => { if (socket.readyState === 1) socket.send(JSON.stringify({event_id:randomUUID(),...message})); };
    const start = () => send({type:'session.create',session:{model:SEED_REALTIME_MODEL,instructions:'只朗读给定的句子。',
      audio:{input:{format:{type:'pcm',rate:16000}},output:{format:{type:'pcm_s16le',rate:24000},voice}}}});
    socket.on('error',() => finish(Error('V 的旁白连接失败')));
    socket.on('close',() => finish(Error('V 的旁白连接已断开')));
    socket.on('message',raw => {
      let event;
      try { event = JSON.parse(raw); } catch { return finish(Error('V 的旁白消息格式错误')); }
      if (event.type === 'error') return finish(Error('V 的旁白被拒绝'));
      if (event.type === 'session.created') send({type:'speech_text_buffer.commit',text});
      else if (event.type === 'response.output_audio.delta' && typeof (event.audio ?? event.delta) === 'string') {
        const pcm = Buffer.from(event.audio ?? event.delta,'base64');
        bytes += pcm.length;
        onAudio?.(pcm);
      } else if (event.type === 'response.output_audio.done' || event.type === 'response.done' || event.type === 'response.canceled') finish();
    });
    if (socket.readyState === 1) start(); else socket.once('open',start);
  });
}

// The audio/video service owns turn-taking. Transcription is presentation only.
// A canceled response retires queued audio even if a late packet follows it.
export class SeedRealtimeBridge {
  constructor(request, {createWebSocket, apiKey}) {
    this.request = request;
    this.dialogId = request.previousDialog;
    this.createWebSocket = createWebSocket;
    this.apiKey = apiKey;
    this.resampler = request.inputSampleRate === 16000 ? null : new Pcm24To16Resampler();
    this.microphone = Buffer.alloc(0);
    this.retired = new Set();
    this.retiredOutput = new Set();
    this.pendingTools = new Map();
    this.backgroundTools = new Map();
    this.pendingQuestions = new Map();
    this.hostQueue = [];
    this.lastImageAt = -Infinity;
    this.ready = false;
  }
  send(message) {
    if (this.socket?.readyState !== 1 || this.closed) return false;
    trace('out', message);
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
        trace('in', event);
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
      const instructions = [this.request.instructions ?? '','日常聊天和简短看图问题，先说能确定的第一句话。需要查资料才能确定的事实等回执再答。',
        // (Call of 12/01: a request that trailed off was answered as small talk about the thing named.)
        // (Synthetic calls of 12/01: "对吧？我直接给你做一张" and then no tool call, 2 of 4.)
        '来电者话没说完就停住（“就是那个……”“你可不可以用你的形象跟那个……”），不要接着聊他提到的东西：用一句短话说出你猜他想让你做什么，问一句对不对，然后停下等他回答，这一轮不调用工具，也不说“我这就做”“直接给你做”。他说对了再做，做的时候在同一轮调用工具。猜不出就说“你慢慢说，我听着”。',
        '闲聊一次说一两句，口语、直接：不复述对方刚说的话，不堆形容词。'];
      const tools = this.request.tools ?? [];
      socket.once('open', () => this.send({
        type:'session.create',
        session:{...(this.dialogId ? {id:this.dialogId} : {}),model:SEED_REALTIME_MODEL,instructions:instructions.join('\n'),
          audio:{input:{format:{type:'pcm',rate:16000}},output:{format:{type:'pcm_s16le',rate:24000},voice:this.request.voice ?? SEED_REALTIME_VOICE}},
          tools:tools.map(({name,description,parameters}) => ({type:'function',name,description,parameters}))},
        extension:{video:{frame_format:'JPEG',frame_rate:2},extra:{enable_proactive_speak:PROACTIVE}}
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
    this.watchTurn(bytes);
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
  // Microphone level per 20 ms frame: closes a turn the caller trailed off in, and lets V's own
  // queued lines out once the line is quiet.
  watchTurn(frame) {
    const now = performance.now();
    let energy = 0;
    for (let i = 0; i + 1 < frame.length; i += 2) energy += frame.readInt16LE(i) ** 2;
    const rms = Math.sqrt(energy / (frame.length / 2));
    if (rms > VOICE_RMS && !this.typed) { this.voiceAt = now; if (this.turn) this.turn.voiced = true; }
    if (TRACE) {
      // Microphone level as the model hears it: one line per 200 ms window, peak RMS.
      this.levelPeak = Math.max(this.levelPeak ?? 0, rms);
      if (now - (this.levelAt ?? 0) >= 200) {
        if ((this.levelPeak > 100) || this.levelLoud) console.error('seedrealtime.trace ' + JSON.stringify({at:Date.now(),direction:'mic',type:'level',rms:Math.round(this.levelPeak),buffered:this.microphone.length}));
        this.levelLoud = this.levelPeak > 100;
        this.levelPeak = 0; this.levelAt = now;
      }
    }
    // (A turn opened the moment the model canceled its own reply, with nobody talking, never
    // closes either: regression of 12/01, 120 s of silence until the idle hang-up.)
    const turn = this.turn;
    if (turn && (turn.voiced || turn.afterCancel && now - turn.at >= HESITATION_MS) && !turn.committed && !this.responseActive && !this.typed &&
        now - (this.voiceAt ?? -Infinity) >= HESITATION_MS) {
      turn.committed = true;
      this.send({type:'input_audio_buffer.commit'});
      this.request.onDiagnostic?.({stage:'turn-committed'});
      this.unanswered = {at:now};
    }
    if (this.unanswered && now - this.unanswered.at >= UNANSWERED_MS && !this.responseActive && !this.typed) {
      this.unanswered = null;
      if (!this.turn?.voiced && now - (this.voiceAt ?? -Infinity) >= HESITATION_MS) {
        this.request.onDiagnostic?.({stage:'turn-unanswered'});
        this.speakProgress(UNANSWERED_LINE,{caption:true,source:'turn-unanswered'});
      }
    }
    this.flushSpeech(now);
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
      this.outputId = null;
      // With V's line just sent and nobody mid-turn, this response is that line.
      this.hostResponse = this.hostSent && !this.turn?.voiced && performance.now() - this.hostSent.at < 3000 ? {...this.hostSent,id:this.audioResponseId,bytes:0} : null;
      this.hostSent = null;
      this.turn = null;
      this.unanswered = null;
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
      // Text and audio of the canceled reply carry their own synthesis id; retire
      // that too. A reply that continues the same question after a tool result
      // keeps the question id but gets a new synthesis id, and must not be lost.
      if (this.outputId) this.retiredOutput.add(this.outputId);
      if (this.retiredOutput.size > 128) this.retiredOutput.delete(this.retiredOutput.values().next().value);
      this.outputId = null;
      this.responseActive = false;
      this.speechCaption = null;
      this.canceledAt = performance.now();
      const host = this.hostResponse;
      this.hostResponse = null;
      if (host?.again && host.bytes < HOST_RETRY_BYTES) this.hostQueue.unshift({...host,again:false});
      r.onClearAudio?.('provider-canceled',{retiredResponseId});
      r.onResponseDone?.({status:'cancelled',responseId:retiredResponseId});
      return;
    }
    if (e.type.startsWith('response.output_') && e.response_id) {
      // Output of the reply being played is matched by its synthesis id
      // (question_id stays the caller's question across tool continuations).
      if (this.retiredOutput.has(e.response_id)) return;
      if (this.responseActive) this.outputId = e.response_id;
    } else {
      if (e.type.startsWith('response.') && id && this.retired.has(id)) return;
      if (e.type.startsWith('response.') && e.type !== 'response.function_call_arguments.done' && id && this.audioResponseId && id !== this.audioResponseId) return;
    }
    const meta = {responseId:this.audioResponseId};
    const text = e.text || e.transcript || e.delta || e.content;
    const inputItem = e.item_id ?? e.question_id;
    switch (e.type) {
      case 'input_audio_buffer.speech_started':
        this.receivingSpeech = true;
        this.releaseQuestionPhoto();
        break;
      case 'conversation.item.input_audio_transcription.started':
        this.inputOpen = inputItem;
        if (!this.turn || this.turn.item !== inputItem) this.turn = {item:inputItem,at:performance.now(),voiced:false,committed:false,afterCancel:performance.now() - (this.canceledAt ?? -Infinity) < 600};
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
        if (e.type.endsWith('.completed') && !this.typedTranscript && typeof text === 'string') {
          r.onTranscript?.('user',text,true,undefined,{turnId:e.question_id || e.item_id});
        }
        this.typedTranscript = null;
        this.receivingSpeech = false;
        if (!inputItem || this.turn?.item === inputItem) this.turn = null;
        if (!inputItem || this.inputOpen === inputItem) this.inputOpen = undefined;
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
          const pcm = Buffer.from(e.audio ?? e.delta,'base64');
          if (this.hostResponse) this.hostResponse.bytes += pcm.length;
          r.onAudio(pcm,meta);
        }
        break;
      case 'response.done':
        if (this.responseActive) r.onResponseDone?.({status:'completed',...meta});
        this.responseActive = false;
        this.hostResponse = null;
        break;
      case 'response.function_call_arguments.done': {
        const calls = [];
        const results = new Map();
        for (const item of e.items ?? []) {
          if (!item.call_id || this.pendingTools.has(item.call_id)) continue;
          let args;
          try { args = JSON.parse(item.arguments); } catch { args = null; }
          if (args === null) r.onDiagnostic?.({stage:'tool-arguments-invalid',tool:item.name});
          calls.push({callId:item.call_id,itemId:item.call_id,name:item.name,args});
          this.pendingTools.set(item.call_id,results);
          results.set(item.call_id,null);
        }
        // A call carries no question id. With proactive speaking the reply and its calls can come
        // before the caller's words are final (12/01: a new picture request was answered with the
        // previous request's picture); the call then waits for the words still being transcribed.
        const question = e.question_id ?? this.inputOpen;
        for (const call of calls) {
          if (call.args === null) this.submitToolResult(call.callId,{error:'工具参数格式有误'});
          else this.afterQuestion(question,()=>r.onToolCall?.(call));
        }
        break;
      }
      default:
        // Names only: which upstream events this adapter has not been taught (diagnostics).
        this.seenTypes ??= new Set();
        if (!this.seenTypes.has(e.type) && this.seenTypes.size < 40) {
          this.seenTypes.add(e.type);
          r.onDiagnostic?.({stage:'provider-event',eventType:e.type});
        }
    }
  }
  submitToolResult(callId,result) {
    const batch = this.pendingTools.get(callId);
    if (!batch || batch.get(callId)) return;
    const text = typeof result==='string' ? result : JSON.stringify(result);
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
    if (!this.backgroundTools.delete(callId) || result?.cancelled) return;
    const spoken = options.spokenText || result?.result || result?.text || result?.error;
    if (typeof spoken !== 'string' || !spoken) return;
    // SeedRealtime keeps what it speaks in its own history. A user item here
    // would be taken as a new question (it called the lesson tool again and its
    // turn state stalled), so only a longer written result is added, as V's note.
    const full = [result?.result, result?.text].find(value => typeof value === 'string' && value) ?? spoken;
    if (full !== spoken) this.note('（刚才这件事的完整结果，屏幕上也有）' + full.slice(0,6000));
    if (options.speak) options.speak(spoken);
    // (A finished piece of work said into the caller's first word is said again; a lesson script is not.)
    else this.speakProgress(spoken,{caption:true,again:Array.from(spoken).length <= HOST_RETRY_CHARS});
  }
  /** A line said beside this call, never into its session (sayAsideLine). */
  sayAside(text,{onAudio,signal}={}) {
    return sayAsideLine(text,{createWebSocket:this.createWebSocket,apiKey:this.apiKey,voice:this.request.voice ?? SEED_REALTIME_VOICE,onAudio,signal});
  }
  speakProgress(text,{caption=false,source='V-backend-summary',again=false}={}) {
    if (!text || !this.ready) return;
    // Only the newest progress line is worth saying; results and scripts all are.
    if (source === 'task-progress') this.hostQueue = this.hostQueue.filter(line => line.source !== 'task-progress');
    this.hostQueue.push({text,caption,source,again});
    this.flushSpeech(performance.now());
  }
  // A completed tool has no open generation to replace, so V's line is a standalone spoken
  // turn, as for the greeting (speech_text_buffer.commit; .replacement.* says nothing outside a
  // reply). It goes out once the caller is not mid-turn and the model is not speaking.
  flushSpeech(now) {
    const line = this.hostQueue[0];
    if (!line || !this.ready || this.closed || this.typed || this.responseActive) return;
    if (this.hostSent && now - this.hostSent.at < 3000) return;
    if (this.turn && (this.turn.voiced || now - this.turn.at < 1500) || now - (this.voiceAt ?? -Infinity) < HOST_QUIET_MS) return;
    this.hostQueue.shift();
    if (line.caption) this.speechCaption = {text:line.text,source:line.source};
    this.hostSent = {...line,at:now};
    this.send({type:'speech_text_buffer.commit',text:line.text});
  }
  note(text) {
    this.send({type:'conversation.item.create',items:[{role:'assistant',content:[{type:'input_text',text}]}]});
  }
  updateTerminalContext(next,previous,{notice='设备状态通知'}={}) {
    this.request.instructions = this.request.instructions.replace(previous,()=>next);
    // Silent context: V's own note, never a user turn. The screen changes many
    // times during a lesson; only the latest state is sent, while the model is
    // idle and at most every few seconds.
    this.pendingContext = notice + '（当前状态）：' + next;
    this.flushContext();
  }
  flushContext() {
    if (!this.pendingContext || !this.ready || this.closed) return;
    const now = performance.now();
    if (this.responseActive || this.receivingSpeech || this.typed || [...this.pendingTools.values()].some(batch => [...batch.values()].some(item => !item)) ||
        now - (this.contextAt ?? -Infinity) < 5000) {
      this.contextTimer ??= setTimeout(() => { this.contextTimer = null; this.flushContext(); }, 1000);
      return;
    }
    this.contextAt = now;
    const text = this.pendingContext;
    this.pendingContext = null;
    this.note(text);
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
    this.still = null;
    this.turn = null;
    this.hostQueue = [];
    clearTimeout(this.contextTimer);
    this.pendingContext = null;
    this.questionPhoto = null;
    this.typed?.finish(false);
    this.typed = null;
    this.microphone = Buffer.alloc(0);
    this.socket?.close();
  }
}
