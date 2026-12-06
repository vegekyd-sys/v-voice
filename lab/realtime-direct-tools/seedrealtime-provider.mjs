import {randomUUID} from 'node:crypto';
import {DOUBAO_PERSONAL_GREETING,Pcm24To16Resampler,classifySeeduplexError} from '../seeduplex-realtime-provider.mjs';
import {playbackEchoLike} from './playback-echo.mjs';
import {SPOKEN_MS_PER_CHAR} from './playback-position.mjs';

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
const BACKLOG_BYTES = frameBytes * 3; // more than 60 ms waiting is a backlog
const CATCH_UP_FRAMES = 3;
// A burst longer than this is cut from its oldest end (caught up at four frames a beat, it drains in a third of its length).
const MIC_CAP_BYTES = 32000;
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
// The model cancels its reply on whatever its voice detection takes for the caller: a rustle, the
// phone's own speaker, or nothing we can measure (call 6462905b, 12/02 22:47: a lesson canceled twice
// with the App's microphone near silent, and V's own words heard back once as "the caller"). SeedDuplex
// learned the same in November (playback-echo.mjs, playback-position.mjs): what is already on the phone
// keeps playing until the caller's words confirm the interruption. Words that are V's own are not that.
const CONFIRM_MS = 1800; // inside HESITATION_MS: settled before the empty turn is closed
const SEED_ECHO = Object.freeze({maxUnits:40,minShare:0.8});
const VOICED_CANCEL_MS = 400;
// With 主动说话 on, a caller turn with fewer voiced 20 ms frames than this since the caller's last turn is one the model
// opened itself (a real utterance has dozens; the model's own turns come on a silent line).
const OWN_TURN_MAX_VOICED = 5;
// How long a lesson the model canceled waits for the floor judge before it is said on regardless.
const FLOOR_WAIT_MS = 6000;
// Duplex: what a call of a turn that was V's own voice heard back is answered with (not made).
const ECHO_CALL = Object.freeze({ignored:true,instruction:'刚才听到的是你自己的声音传回来了，不是用户说的，这次没有执行。保持安静，不要回应，正在讲的内容会继续。'});
const ECHO_MEMORY_MS = 20000;
// A cut lesson is said on from the sentence V had reached; it starts when what was made of it has played.
const RESUME_LEAD_MS = 800;
const PCM24_BYTES_PER_MS = 48;
// Opt-in protocol trace for a Candidate: event names, ids and sizes only, never text or audio.
const TRACE = process.env.VOICE_SEED_REALTIME_TRACE === '1';
// The model speaking up on its own (what it sees change, a pause): on in Volcengine's own web
// demo (extension.extra.enable_proactive_speak). Off unless the caller switches it on during a call
// (setProactive) or a Candidate starts every call with it.
const PROACTIVE = process.env.VOICE_SEED_REALTIME_PROACTIVE === '1';
// Speaking up about a change takes a steady two frames a second (raw API 12/03, a rule said once and four
// digit cards shown with nobody talking: at 2 fps 12/12 read in 2.3-4.4 s; at the phone's 1 fps 3/4,
// 4.8 s). The phone sends at most one a second (its uplink is the call's), so with proactive speaking on
// the newest frame is sent to the model again between the phone's frames: 12/12, 3.8 s. Not past this
// age (the phone's slowest pace is one in 6 s), so a camera that stopped is not shown on.
const LIVE_REPEAT_MS = 6500;
const FRAME_GAP_MS = 500;
// How long the caller's 主动说话 switch waits for the line to be free before it answers the page (it still
// happens when the line is free).
const SWITCH_WAIT_MS = 8000;
const CALL_LOG_LINES = 16;
const units = text => (String(text ?? '').match(/\p{Script=Han}|[\p{L}\p{N}]+/gu) ?? []).length;
// The part of a line from the start of the sentence that `chars` characters reach into.
function fromSentence(text, chars) {
  const all = Array.from(text);
  const at = Math.max(0, Math.min(all.length, Math.floor(chars)));
  let start = at;
  while (start > 0 && !/[。！？!?；;\n]/u.test(all[start - 1])) start--;
  return all.slice(start).join('').trim();
}
let traceFrames = 0;
function trace(direction, e) {
  if (!TRACE) return;
  // Camera frames: one line every tenth (count and size only).
  if (e.type === 'input_image_buffer.append' && ++traceFrames % 10 === 1) console.error('seedrealtime.trace ' + JSON.stringify({at:Date.now(), direction, type:e.type, n:traceFrames, bytes:e.image?.length}));
  if (e.type === 'input_audio_buffer.append' || e.type === 'input_image_buffer.append' ||
      /\.delta$/u.test(e.type ?? '')) return;
  const ids = Object.fromEntries(Object.entries(e).filter(([k]) => /_id$/u.test(k) && k !== 'event_id'));
  const items = Array.isArray(e.items) ? e.items.map(i => ({role:i.role, name:i.name, call:Boolean(i.call_id), bytes:JSON.stringify(i).length})) : undefined;
  console.error('seedrealtime.trace ' + JSON.stringify({at:Date.now(), direction, type:e.type, ...ids, ...(items ? {items} : {}),
    ...(e.error ? {error:{code:e.error.code, type:e.error.type}} : {})}));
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
    this.said = [];
    this.ignoredQuestions = new Set();
    this.passedOver = new Set();
    this.proactive = request.proactive ?? PROACTIVE;
    this.callLog = [];
    // On SeedDuplex's full-duplex path (a Candidate's trait trial, capabilities.mjs): the model's own cancel never clears
    // what the phone has; an answer replaces it, as SeedDuplex's does, and what is said over a lesson is the floor judge's.
    this.duplex = request.nativeDuplex === true;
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
        // Upstream refuses some conversation-record text with a transient-looking code, every time (as for SeedDuplex,
        // seeduplex-realtime-provider.mjs #dropContext). Before V has said anything, a call without the record beats
        // no call: a new dialog, the greeting again. (12/03: every SeedRealtime call on one busy Feishu group failed with
        // 55000000 just after the greeting was asked for, while a bare session on the same key worked.)
        const plain = detail.category === 'upstream-transient' && !this.spoke && !this.contextDropped ? this.request.withoutContext?.(this.request.instructions) : null;
        if (plain && plain !== this.request.instructions) {
          const wasReady = this.ready, greet = this.greeted;
          this.request.instructions = plain;
          this.contextDropped = true;
          this.dialogId = null;
          this.ready = false;
          this.greeted = false;
          this.hostQueue = this.hostQueue.filter(line => line.source !== 'greeting');
          this.hostSent = null;
          this.speechCaption = null;
          clearTimeout(this.clock);
          this.responseActive = false;
          this.microphone = Buffer.alloc(0);
          this.request.onDiagnostic?.({stage:'context-dropped'});
          socket.close();
          const again = this.connect();
          if (!wasReady) again.then(resolve, reject);
          else again.then(() => { if (!this.closed && greet) this.triggerGreeting(); }).catch(() => { if (!this.closed) this.request.onError?.(new Error(message)); });
          return;
        }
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
        // (A line telling Seed to guess and ask when the caller trailed off also made it describe instead of
        // drawing a plain request, call of 12/02 00:54; Seed's own "你慢慢说，我听着" is left to it.)
        '闲聊一次说一两句，口语、直接：不复述对方刚说的话，不堆形容词。',...(this.carried ? [this.carried] : [])];
      const tools = this.request.tools ?? [];
      socket.once('open', () => this.send({
        type:'session.create',
        session:{...(this.dialogId ? {id:this.dialogId} : {}),model:SEED_REALTIME_MODEL,instructions:instructions.join('\n'),
          audio:{input:{format:{type:'pcm',rate:16000}},output:{format:{type:'pcm_s16le',rate:24000},voice:this.request.voice ?? SEED_REALTIME_VOICE}},
          tools:tools.map(({name,description,parameters}) => ({type:'function',name,description,parameters}))},
        extension:{video:{frame_format:'JPEG',frame_rate:2},extra:{enable_proactive_speak:this.proactive}}
      }));
    });
  }
  // One 20 ms frame from the front of the caller's audio (a backlog being caught up).
  sendFrame(source) {
    const bytes = source.subarray(0,frameBytes);
    this.send({type:'input_audio_buffer.append',audio:Buffer.from(bytes).toString('base64')});
    this.watchTurn(bytes);
    this.microphone = source.subarray(frameBytes);
  }
  sendAudio(pcm) {
    if (!this.ready || this.typed) return;
    const input = this.resampler ? this.resampler.push(pcm) : pcm;
    this.microphone = Buffer.concat([this.microphone,input]).subarray(-MIC_CAP_BYTES);
  }
  tick() {
    if (!this.ready || this.socket.bufferedAmount > 1024*1024) return;
    // The caller's audio can arrive in a burst after the phone's uplink stalls (camera frames, cross-border
    // Wi-Fi), and a late timer skips a beat that is never made up. One frame a beat then kept a backlog for
    // the rest of the call: half a second behind, the oldest audio dropped at the cap, and the model no
    // longer heard where a sentence ended (App calls of 12/02: the buffer was full 65% of a camera call,
    // nearly every turn was closed by our own two-second commit). Catch up a few frames a beat instead.
    if (!this.typed) for (let extra = 0; extra < CATCH_UP_FRAMES && this.microphone.length >= frameBytes + BACKLOG_BYTES; extra++) this.sendFrame(this.microphone);
    const source = this.typed?.pcm ?? this.microphone;
    const bytes = Buffer.alloc(frameBytes);
    source.copy(bytes,0,0,frameBytes);
    this.send({type:'input_audio_buffer.append',audio:bytes.toString('base64')});
    this.watchTurn(bytes);
    // A photo is one capture. Keep it in the video stream while the caller's
    // question is reaching the model, including the time needed to synthesize it.
    const now = performance.now();
    if (this.still) {
      if (now >= this.still.until) this.still = null;
      else if ((this.socket.bufferedAmount ?? 0) <= 256*1024 && now - this.lastImageAt >= 500) this.appendImage(this.still.jpeg,now);
    } else if (this.proactive && this.liveFrame && now - this.liveFrame.at < LIVE_REPEAT_MS && now - this.lastImageAt >= FRAME_GAP_MS &&
               (this.socket.bufferedAmount ?? 0) <= 256*1024) this.appendImage(this.liveFrame.jpeg,now);
    if (this.wantProactive !== undefined) this.switchProactive(now);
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
    if (rms > VOICE_RMS && !this.typed) { this.voiceAt = now; this.voicedFrames = (this.voicedFrames ?? 0) + 1; if (this.turn) { this.turn.voiced = true; this.reportSpeech(this.turn); } }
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
      // A turn that opened on nothing the caller said is closed quietly: V goes on with its own line.
      this.unanswered = turn.phantom ? null : {at:now};
    }
    if (this.unanswered && this.duplex) this.unanswered = null;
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
    this.liveFrame = still ? null : {jpeg,at:now};
    // (With proactive speaking on, a live frame that comes just after a repeat is still the newest: it goes next.)
    if (this.socket.bufferedAmount > 256*1024 || now-this.lastImageAt < 500) return still || this.proactive;
    return this.appendImage(jpeg,now);
  }
  appendImage(jpeg,now) {
    this.lastImageAt = now;
    this.lastImage = jpeg;
    this.heldFrame = null;
    return this.send({type:'input_image_buffer.append',frame_id:randomUUID(),image:jpeg.toString('base64')});
  }
  // The camera still shows what was last sent (the page sends a thumbnail instead of the same picture again):
  // the model is shown that picture again, as the live stream would have.
  repeatImage() {
    const now = performance.now();
    if (!this.ready || !this.lastImage || this.socket.bufferedAmount > 256*1024 || now - this.lastImageAt < 500) return false;
    return this.appendImage(this.lastImage,now);
  }
  rememberQuestion(id) {
    if (!id || this.pendingQuestions.has(id)) return;
    if (this.pendingQuestions.size >= 8) this.finishQuestion(this.pendingQuestions.keys().next().value);
    this.pendingQuestions.set(id,{deliveries:[],drops:[],timer:null,echo:false});
  }
  finishQuestion(id) {
    const question = this.pendingQuestions.get(id);
    if (!question) return;
    this.pendingQuestions.delete(id);
    clearTimeout(question.timer);
    // Duplex: the calls of a turn that was V's own voice heard back are not made (a lesson asked for again by its own
    // echo was put on the board again, 12/06); what the model says on after being told so is dropped as well.
    if (question.echo && question.drops.length) {
      this.ignoredQuestions.add(id);
      for (const drop of question.drops) drop();
      return;
    }
    for (const deliver of question.deliveries) deliver();
  }
  afterQuestion(id,deliver,drop) {
    const question = this.pendingQuestions.get(id);
    if (!question) return deliver();
    question.deliveries.push(deliver);
    if (drop) question.drops.push(drop);
    question.timer ??= setTimeout(() => this.finishQuestion(id),4000);
  }
  receive(e) {
    // The documented created/canceled pair shares question_id. Audio chunks can
    // additionally carry a different synthesis response_id.
    const id = e.question_id || e.response_id || e.response?.id;
    const r = this.request;
    if (e.type === 'response.created') {
      if (id && this.retired.has(id)) return;
      // The model's answer to V's own voice heard back, or to a turn that opened on nothing: never played.
      if (id && this.ignoredQuestions.has(id)) {
        this.ignoredQuestions.delete(id);
        this.retire(id);
        this.send({type:'response.cancel'});
        r.onDiagnostic?.({stage:'echo-reply-dropped'});
        // Its calls carry no id of theirs: on the duplex path, a call before the next reply is this one's (12/06: each echo
        // of a lesson asked for the lesson again, and it restarted).
        if (this.duplex) this.droppedReply = id;
        return;
      }
      this.droppedReply = null;
      this.audioResponseId = id ?? randomUUID();
      this.outputId = null;
      // With V's line just sent and nobody mid-turn, this response is that line.
      this.hostResponse = this.hostSent && !this.turn?.voiced && performance.now() - this.hostSent.at < 3000 ? {...this.hostSent,id:this.audioResponseId,bytes:0} : null;
      this.spoken = {id:this.audioResponseId,text:this.hostResponse?.text ?? '',host:this.hostResponse,generated:false};
      if (this.hostResponse) this.remember(this.hostResponse.text);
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
      // What is already on the phone plays on until the caller's words confirm the interruption.
      const spoken = this.spoken?.id === retiredResponseId ? this.spoken : null;
      const line = spoken?.host ?? host ?? null;
      // A lesson still playing is the floor judge's (session.mjs): said to V it stops, side talk does not.
      // On the duplex path every cancel is held so: what is on the phone plays on, an answer replaces it.
      const scripted = Boolean(r.scriptedPlaying?.());
      if (scripted || this.duplex) {
        clearTimeout(this.floorHold?.timer);
        const held = this.floorHold = {retiredResponseId,host:line,generated:spoken?.generated === true,scripted,items:new Set(this.turn?.item ? [this.turn.item] : [])};
        // No verdict (nobody spoke, so the judge was never asked): the lesson is said on all the same.
        held.timer = setTimeout(() => { if (this.floorHold === held) this.floorVerdict('timeout'); },FLOOR_WAIT_MS);
      }
      else this.holdInterruption({retiredResponseId,host:line,retry:Boolean(line?.again && line.bytes < HOST_RETRY_BYTES),generated:spoken?.generated === true});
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
        this.releaseHeldFrame();
        break;
      case 'conversation.item.input_audio_transcription.started':
        this.inputOpen = inputItem;
        if (!this.turn || this.turn.item !== inputItem) this.turn = {item:inputItem,at:performance.now(),voiced:false,committed:false,afterCancel:performance.now() - (this.canceledAt ?? -Infinity) < 600};
        this.receivingSpeech = true;
        this.releaseQuestionPhoto();
        this.releaseHeldFrame();
        this.interruption?.items.add(inputItem);
        this.floorHold?.items.add(inputItem);
        this.rememberQuestion(inputItem);
        break;
      case 'conversation.item.input_audio_transcription.delta':
        this.receivingSpeech = true;
        this.releaseQuestionPhoto();
        this.rememberQuestion(inputItem);
        if (!this.typedTranscript && typeof text === 'string') {
          this.captionItem = inputItem;
          // The draft is the whole phrase so far: a few characters of it that are not V's own confirm the caller.
          const echo = this.echo(text);
          if (!echo && units(text) >= 1 && this.turn?.item === inputItem) this.reportSpeech(this.turn);
          if (this.interruption && !echo && units(text) >= 3) this.confirmInterruption();
          // The model has finished making V's line and does not cancel it, but it is still playing: the
          // caller's own words stop it (call 21a8ac6e: a 46 s lesson had been made in 6 s).
          // (While a lesson plays, the floor judge decides: the caller may be talking to someone else.)
          // (Not the words of the question V is answering: with 主动说话 on SeedRealtime starts its answer before the caller's
          // words are final, and the rest of them cut V after a few words, every turn — App call of 12/05 00:23.)
          else if (!this.duplex && !this.interruption && this.clientPlaying && this.spoken && (e.question_id ?? inputItem) !== this.spoken.id && !echo && units(text) >= 3 && !this.typed && !r.scriptedPlaying?.()) this.interruptPlayback('caller-speech');
          // (With 主动说话 on, no caller voice since their last turn means the model opened this turn itself; such a turn may
          // never be finished, and its draft would stay up as the caller's words: "你 来" under the camera, 12/05.)
          const ownDraft = this.proactive && (this.voicedFrames ?? 0) < OWN_TURN_MAX_VOICED;
          r.onInputCaption?.(echo || ownDraft ? '' : text);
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
          const question = e.question_id || e.item_id;
          const echo = Boolean(text.trim()) && this.echo(text);
          // (The caller's voice since their last turn: what tells their turns from the ones the model opens itself.)
          const voiced = this.voicedFrames ?? 0; this.voicedFrames = 0;
          if (this.turn && this.turn.item === inputItem && this.turn.reported) r.onInputSpeech?.(false,{recognized:Boolean(text.trim()) && !echo});
          if (echo) {
            // V's own voice heard back: not the caller's turn (the service keeps it as such), and the model's
            // answer to it is dropped.
            if (question) this.ignoredQuestions.add(question);
            if (this.ignoredQuestions.size > 64) this.ignoredQuestions.delete(this.ignoredQuestions.values().next().value);
            const pending = this.duplex && this.pendingQuestions.get(inputItem);
            if (pending) pending.echo = true;
            r.onDiagnostic?.({stage:'playback-echo'});
            if (this.turn?.item === inputItem) this.turn.phantom = true;
            r.onTranscript?.('user',text,true,undefined,{turnId:question,playbackEcho:true});
          } else if (this.proactive && voiced < OWN_TURN_MAX_VOICED) {
            // With 主动说话 on the model also opens caller turns itself, on a silent line ("好", "我", "你" on 12/04 with the
            // microphone quiet): no voice from the caller since their last turn makes it the model's own, not the caller's.
            // (Not the time since the voice: with 主动说话 on, a caller's final words came more than 1.5 s after they spoke.)
            // Its answer is what V says on its own, except while one of V's tool calls is still out: then it speaks for a
            // result not in yet (12/04: "合影做好了" 10 s before the picture was), and is stopped or never played.
            if ([...this.pendingTools.values()].some(batch => [...batch.values()].some(item => !item))) {
              if (question && this.responseActive && this.audioResponseId === question) this.interruptPlayback('own-turn-while-tool');
              else if (question) { this.ignoredQuestions.add(question); if (this.ignoredQuestions.size > 64) this.ignoredQuestions.delete(this.ignoredQuestions.values().next().value); }
            }
            // (Its draft caption goes too: it is not the caller's, and no final words of theirs will replace it.)
            r.onInputCaption?.(''); this.captionItem = undefined;
            r.onTranscript?.('user',text,true,undefined,{turnId:question,own:true});
          } else {
            if (text.trim()) {
              if (this.interruption) this.confirmInterruption();
              else if (this.phantom && question && this.phantom.items.has(question)) this.confirmLate();
            }
            r.onTranscript?.('user',text,true,undefined,{turnId:question});
            this.logTurn('来电者',text);
          }
        }
        if (e.type.endsWith('.failed') && this.turn && this.turn.item === inputItem && this.turn.reported) r.onInputSpeech?.(false,{recognized:false});
        // Duplex: a held cancel that came to nothing (V's own voice heard back, or no words) is let go at once; with words,
        // the model's answer replaces V's line, or its silence lets it go when the hold runs out.
        if (this.duplex && this.floorHold && !this.floorHold.scripted && this.floorHold.items.has(inputItem) &&
            (e.type.endsWith('.failed') || !(typeof text === 'string' && text.trim()) || this.echo(text))) this.floorVerdict('none');
        if (e.type.endsWith('.completed') && this.interruption && !(typeof text === 'string' && text.trim())) this.releaseInterruption('no-words');
        this.typedTranscript = null;
        this.receivingSpeech = false;
        if (!inputItem || this.turn?.item === inputItem) this.turn = null;
        if (!inputItem || this.inputOpen === inputItem) this.inputOpen = undefined;
        this.finishQuestion(inputItem);
        break;
      case 'response.output_text.delta':
      case 'response.output_text.done':
        if (this.responseActive && typeof text === 'string' && this.spoken && !this.spoken.host) {
          this.spoken.text = e.type.endsWith('.done') ? text : this.spoken.text + text;
          this.remember(this.spoken.text,this.spoken.id);
        }
        if (this.responseActive && typeof text === 'string' && e.type.endsWith('.done')) this.logTurn('V',text);
        if (this.responseActive && typeof text === 'string') {
          const chunk = [text,e.type.endsWith('.done'),undefined,meta];
          this.afterQuestion(e.question_id,()=>r.onTranscript?.('assistant',...chunk));
        }
        break;
      case 'response.output_audio.done':
        if (this.responseActive) this.audioDone = this.audioResponseId;
        break;
      case 'response.output_audio.delta':
        if (typeof (e.audio ?? e.delta) === 'string') this.spoke = true;
        if (this.responseActive && typeof (e.audio ?? e.delta) === 'string') {
          if (this.speechCaption) {
            const {text,source} = this.speechCaption;
            this.speechCaption = null;
            r.onTranscript?.('assistant',text,true,source,meta);
            this.logTurn('V',text);
          }
          const pcm = Buffer.from(e.audio ?? e.delta,'base64');
          if (this.duplex) this.replaceOnPhone();
          if (this.hostResponse) { this.hostResponse.firstAudioAt ??= performance.now(); this.hostResponse.bytes += pcm.length; }
          // V's own line (a lesson, a result) is speech read out from a script, as on SeedDuplex: the service
          // tracks where the phone is in it and lets the floor judge weigh what the caller says over it.
          r.onAudio(pcm,this.hostResponse ? {...meta,source:'injected-speech'} : meta);
        }
        break;
      case 'response.done':
        if (this.spoken?.id === this.audioResponseId) this.spoken.generated = true;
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
          else if (this.droppedReply) this.submitToolResult(call.callId,ECHO_CALL);
          else this.afterQuestion(question,()=>r.onToolCall?.(call),this.duplex ? () => this.submitToolResult(call.callId,ECHO_CALL) : undefined);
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
  speakProgress(text,{caption=false,source='V-backend-summary',again=false}={}) {
    // (A line that comes while the session is opened again for the proactive switch waits for it.)
    if (!text || !this.ready && !this.reopening) return;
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
    if (line.notBefore && now < line.notBefore) return;
    if (this.turn && !this.turn.phantom && (this.turn.voiced || now - this.turn.at < 1500) || now - (this.voiceAt ?? -Infinity) < HOST_QUIET_MS) return;
    this.hostQueue.shift();
    if (line.caption) this.speechCaption = {text:line.text,source:line.source};
    this.hostSent = {...line,at:now};
    this.send({type:'speech_text_buffer.commit',text:line.text});
  }
  // What V has said lately, to tell its own voice heard back from the caller.
  remember(text,id) {
    if (!text) return;
    const now = performance.now();
    this.said = this.said.filter(item => now - item.at < ECHO_MEMORY_MS && (!id || item.id !== id));
    this.said.push({text,at:now,id});
  }
  // Only while V's voice is on the phone (or just was): an answer that borrows V's words after it
  // finished ("用水的" to "它用火还是用水？") is the caller's.
  echo(text) {
    const now = performance.now();
    if (!this.clientPlaying && !this.interruption && now - (this.clientStoppedAt ?? -Infinity) > 1500) return false;
    const said = this.said.filter(item => now - item.at < ECHO_MEMORY_MS).map(item => item.text).join('');
    return Boolean(said) && playbackEchoLike(text,said,SEED_ECHO);
  }
  retire(id) {
    this.retired.add(id);
    if (this.retired.size > 128) this.retired.delete(this.retired.values().next().value);
  }
  holdInterruption({retiredResponseId,host,retry,generated}) {
    if (this.interruption) this.confirmInterruption();
    const items = new Set(this.turn?.item ? [this.turn.item] : []);
    this.interruption = {retiredResponseId,host,retry,generated,items,timer:setTimeout(() => this.releaseInterruption('no-words'),CONFIRM_MS)};
    // A voice in the caller's audio as the model cancels is the caller: no need to wait for the words.
    // (The phantom cancels came with the App's microphone silent.)
    if (performance.now() - (this.voiceAt ?? -Infinity) < VOICED_CANCEL_MS) this.confirmInterruption();
  }
  // The caller is speaking in this turn (a voice in the uplink, or words that are not V's): told once, as
  // SeedDuplex tells it, so the phones hold V's speech and the service weighs the turn.
  reportSpeech(turn) {
    if (!turn || turn.reported || this.typed) return;
    turn.reported = true;
    this.request.onInputSpeech?.(true);
  }
  /** What the floor judge made of the caller's words over a lesson: 'cut', 'dropped' or 'none' (no words). */
  floorVerdict(outcome) {
    const held = this.floorHold;
    clearTimeout(held?.timer);
    this.floorHold = null;
    if (outcome === 'cut') {
      // (The session has cleared the phone itself: the answer that follows has nothing left to replace.)
      if (this.duplex) this.playingId = null;
      const spoken = held?.host ? {host:held.host} : this.spoken;
      this.spoken = null;
      this.hostQueue = this.hostQueue.filter(line => !line.resume);
      const rest = spoken?.host && this.hostRemainder(spoken.host,{heard:true});
      if (rest) this.cutLine = {text:rest,source:spoken.host.source,at:performance.now()};
      return;
    }
    if (!held) return;
    // Not for V (or nothing said): the lesson plays on, and what the model had not yet made of it is said on.
    if (outcome === 'none') for (const item of held.items) this.ignoredQuestions.add(item);
    // Duplex: the model's answer to what was not for V does not replace V's line, nor take the rest of it off the queue.
    if (this.duplex && (outcome === 'none' || outcome === 'dropped')) for (const item of held.items) this.passedOver.add(item);
    if (this.passedOver.size > 32) this.passedOver.delete(this.passedOver.values().next().value);
    if (held.host && !held.generated && held.host.text) {
      const rest = this.hostRemainder(held.host);
      if (rest) {
        const playsUntil = (held.host.firstAudioAt ?? performance.now()) + held.host.bytes / PCM24_BYTES_PER_MS;
        this.hostQueue.unshift({text:rest,caption:false,source:held.host.source,again:false,resume:true,notBefore:playsUntil - RESUME_LEAD_MS});
        this.request.onDiagnostic?.({stage:'host-resumed',chars:Array.from(rest).length});
      }
    }
  }
  // Duplex: the model's answer (not one of V's own lines) replaces what the phone still plays of an earlier reply, as a
  // new response replaces the speech on SeedDuplex. A lesson still playing is left to the floor judge: said to V, the
  // session stops it itself; not for V, it plays on and this answer is dropped there. (Cleared here as well, it was
  // cleared twice, the second time after the answer had begun; and a lesson the judge did not weigh was cut by a remark.)
  replaceOnPhone() {
    const id = this.audioResponseId, previous = this.playingId;
    if (this.playingId === id || this.passedOver.has(id)) return;
    this.playingId = id;
    if (this.hostResponse || !previous) return;
    // The model answered: V's line it had stopped making is not said on (kept for "go on").
    const held = this.floorHold;
    if (held && !held.scripted) {
      clearTimeout(held.timer);
      this.floorHold = null;
      const rest = held.host && this.hostRemainder(held.host,{heard:true});
      if (rest) this.cutLine = {text:rest,source:held.host.source,at:performance.now()};
    }
    if (!held?.scripted) this.hostQueue = this.hostQueue.filter(line => !line.resume);
    if (held?.scripted || this.request.scriptedPlaying?.()) return;
    if (!(this.clientPlaying || performance.now() - (this.clientStoppedAt ?? -Infinity) < 300)) return;
    this.request.onDiagnostic?.({stage:'response-replaced'});
    this.request.onClearAudio?.('response-replaced',{retiredResponseId:previous});
  }
  // Stop what V is saying for the caller, whether or not the model still makes it.
  interruptPlayback(reason) {
    const spoken = this.spoken;
    if (!spoken) return;
    this.spoken = null;
    if (this.responseActive && this.audioResponseId === spoken.id) {
      this.retire(spoken.id);
      if (this.outputId) this.retiredOutput.add(this.outputId);
      this.outputId = null;
      this.responseActive = false;
      this.hostResponse = null;
      this.send({type:'response.cancel'});
      this.request.onResponseDone?.({status:'cancelled',responseId:spoken.id});
    }
    this.hostQueue = this.hostQueue.filter(line => !line.resume);
    this.phantom = null;
    const rest = spoken.host && this.hostRemainder(spoken.host,{heard:true});
    if (rest) this.cutLine = {text:rest,source:spoken.host.source,at:performance.now()};
    this.request.onDiagnostic?.({stage:'caller-interrupted',reason});
    this.request.onClearAudio?.('provider-canceled',{retiredResponseId:spoken.id});
  }
  // How far into a host line V got: what was made of it (generated) or what has played (heard).
  hostRemainder(host,{heard=false}={}) {
    if (!host?.text) return '';
    let ms = host.bytes / PCM24_BYTES_PER_MS;
    if (heard) ms = Math.min(ms, host.firstAudioAt ? performance.now() - host.firstAudioAt : 0);
    return fromSentence(host.text, ms / SPOKEN_MS_PER_CHAR);
  }
  confirmInterruption() {
    const held = this.interruption;
    if (!held) return;
    clearTimeout(held.timer);
    this.interruption = null;
    // A short result cut at its first word is said again once after the caller; a lesson is kept for "go on".
    if (held.retry) this.hostQueue.unshift({...held.host,again:false,notBefore:undefined});
    else {
      const rest = held.host && this.hostRemainder(held.host,{heard:true});
      if (rest) this.cutLine = {text:rest,source:held.host.source,at:performance.now()};
    }
    this.request.onClearAudio?.('provider-canceled',{retiredResponseId:held.retiredResponseId});
  }
  // No words from the caller: the line plays on, and a lesson the model stopped making is said on.
  releaseInterruption(reason) {
    const held = this.interruption;
    if (!held) return;
    clearTimeout(held.timer);
    this.interruption = null;
    this.request.onDiagnostic?.({stage:'cancel-unconfirmed',reason});
    // A turn with sound in it may still be the caller (slow words): it stays theirs, and V asks again if
    // the model then says nothing. One on silence is closed quietly and the model's answer to it dropped.
    const silent = !this.turn?.voiced;
    if (this.turn && held.items.has(this.turn.item)) {
      this.turn.phantom = silent;
      if (silent && this.turn.committed) this.unanswered = null;
    }
    if (silent) for (const item of held.items) this.ignoredQuestions.add(item);
    this.phantom = {retiredResponseId:held.retiredResponseId,items:held.items,host:held.host};
    if (held.host && !held.generated && held.host.text) {
      const rest = this.hostRemainder(held.host);
      if (rest) {
        const playsUntil = (held.host.firstAudioAt ?? performance.now()) + held.host.bytes / PCM24_BYTES_PER_MS;
        this.hostQueue.unshift({text:rest,caption:false,source:held.host.source,again:false,resume:true,notBefore:playsUntil - RESUME_LEAD_MS});
        this.request.onDiagnostic?.({stage:'host-resumed',chars:Array.from(rest).length});
      }
    }
  }
  // The caller's words arrive after the line was let go on: it stops now, and is not said on.
  confirmLate() {
    const phantom = this.phantom;
    this.phantom = null;
    for (const item of phantom.items) this.ignoredQuestions.delete(item);
    this.hostQueue = this.hostQueue.filter(line => !line.resume);
    const rest = phantom.host && this.hostRemainder(phantom.host,{heard:true});
    if (rest) this.cutLine = {text:rest,source:phantom.host.source,at:performance.now()};
    this.request.onClearAudio?.('provider-canceled',{retiredResponseId:phantom.retiredResponseId});
  }
  /** The rest of V's line the caller stopped, when they ask for it within `maxAgeMs`. */
  takeCutLine(maxAgeMs = 90000) {
    const cut = this.cutLine;
    this.cutLine = null;
    return cut && performance.now() - cut.at <= maxAgeMs ? cut.text : null;
  }
  /** What the phone reports: V's voice is still playing there. */
  playbackState(speaking) {
    if (this.clientPlaying && speaking !== true) this.clientStoppedAt = performance.now();
    this.clientPlaying = speaking === true;
    if (!this.clientPlaying) this.flushContext();
  }
  /**
   * The caller's switch for the model speaking up on its own about what it sees. The service takes it only
   * when a session is created (session.update leaves it as it was, raw API 12/03), so the session is opened
   * again, once nobody is speaking and no tool is waiting for its result:
   * - on: a new dialog. Opened again on the same dialog, the model often never spoke up at all (raw API,
   *   5 of 18 sessions; through the service 0 of 5), while a dialog created with it on always did (17/17).
   *   What was said so far in this call goes with it as text; a rule given that way is not acted on (0/3),
   *   so the caller says what to watch for once it is on (the camera says so).
   * - off: the same dialog, which keeps what was said.
   * Resolves to the setting the call has (or will have, if the line is not free within SWITCH_WAIT_MS).
   */
  setProactive(on) {
    if (this.closed) return Promise.resolve(false);
    this.wantProactive = on === true;
    const done = new Promise(resolve => {
      this.switchWaiters ??= [];
      this.switchWaiters.push(resolve);
      setTimeout(() => resolve(this.wantProactive ?? this.proactive), SWITCH_WAIT_MS).unref?.();
    });
    this.switchProactive(performance.now());
    return done;
  }
  switchSettled() {
    const waiters = this.switchWaiters ?? [];
    this.switchWaiters = [];
    for (const resolve of waiters) resolve(this.wantProactive ?? this.proactive);
  }
  switchProactive(now) {
    if (this.wantProactive === this.proactive) { this.wantProactive = undefined; if (!this.reopening) this.switchSettled(); return; }
    // (A line V says for the service ends with its audio: no response.done follows it.)
    const speaking = this.responseActive && this.audioDone !== this.audioResponseId;
    if (!this.ready || this.closed || speaking || this.receivingSpeech || this.typed || this.clientPlaying || this.interruption ||
        this.floorHold || this.turn || this.hostQueue.length || this.hostSent && now - this.hostSent.at < 3000 ||
        now - (this.voiceAt ?? -Infinity) < HOST_QUIET_MS || [...this.pendingTools.values()].some(batch => [...batch.values()].some(item => !item))) return;
    this.proactive = this.wantProactive;
    this.wantProactive = undefined;
    if (this.proactive) {
      this.dialogId = null;
      this.carried = this.callLog.length ? '这通电话前面说过的话（打开主动说话之前，按顺序）：\n' + this.callLog.map(({who,text}) => who + '：' + text).join('\n') : '';
    }
    const old = this.socket;
    this.ready = false;
    this.reopening = true;
    this.responseActive = false;
    clearTimeout(this.clock);
    // Out of this bridge's hands before it closes: its close is not a lost link.
    this.socket = null;
    this.microphone = Buffer.alloc(0);
    this.unanswered = null;
    old?.close();
    this.request.onDiagnostic?.({stage:'proactive-switch',on:this.proactive});
    void this.connect().then(() => {
      this.reopening = false;
      if (!this.closed) this.request.onDiagnostic?.({stage:'proactive-switched',on:this.proactive});
      this.switchSettled();
    }).catch(error => {
      this.reopening = false;
      this.switchSettled();
      if (!this.closed) this.request.onError?.(error);
    });
  }
  // What was said in this call, kept short, for a new dialog (setProactive).
  logTurn(who, text) {
    const line = String(text ?? '').trim();
    if (!line) return;
    this.callLog.push({who,text:Array.from(line).slice(0,200).join('')});
    if (this.callLog.length > CALL_LOG_LINES) this.callLog.shift();
  }
  /** A live frame the service held back while the caller's audio was late: shown when they start to speak. */
  holdFrame(jpeg) { this.heldFrame = {jpeg,at:performance.now()}; }
  releaseHeldFrame() {
    const held = this.heldFrame;
    if (!held || !this.ready) return;
    const now = performance.now();
    if (now - held.at > 10000) { this.heldFrame = null; return; }
    if ((this.socket?.bufferedAmount ?? 0) <= 256*1024 && now - this.lastImageAt >= 500) this.appendImage(held.jpeg,now);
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
    // (Nor while the phone still plays what the model has finished making: a note then was followed, 2-3 s
    // later, by the model canceling that line and opening a turn on silence, 12/01 Candidate trace.)
    if (this.responseActive || this.clientPlaying || this.interruption || this.receivingSpeech || this.typed || [...this.pendingTools.values()].some(batch => [...batch.values()].some(item => !item)) ||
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
    clearTimeout(this.interruption?.timer);
    this.interruption = null;
    clearTimeout(this.floorHold?.timer);
    this.floorHold = null;
    this.phantom = null;
    this.heldFrame = null; this.lastImage = null;
    this.pendingContext = null;
    this.questionPhoto = null;
    this.typed?.finish(false);
    this.typed = null;
    this.microphone = Buffer.alloc(0);
    this.socket?.close();
  }
}
