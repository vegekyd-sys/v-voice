// One recognition path per call. Only the phone service selects it.
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {WebSocket} from 'ws';
import {LiveCall} from './qwen-live-session.mjs';
import {LIVE_TRANSLATE, LiveTranscript, liveSettings} from './qwen-live-transcript.mjs';

export const QWEN_STREAMING = 'qwen-audio-3.1-asr-flash-streaming';

// The realtime endpoint uses the same close code for unrelated refusals.
// Preserve only a coarse category, never echo a reason or error identifier.
function rejectionCategory(value) {
  const code=String(value??'').slice(0,256);
  if (/auth|forbidden|access|api.?key|permission/i.test(code)) return 'auth';
  if (/invalid|parameter|format|not found|unsupported/i.test(code)) return 'invalid';
  if (/throttl|rate.?limit|quota|concurrent|too many requests/i.test(code)) return 'quota';
  if (/timeout|timed out/i.test(code)) return 'timeout';
  if (/server|internal|unavailable|overload|busy/i.test(code)) return 'server';
  return code?'rejected':'empty';
}

function endpoint(host, model) {
  // Only the Singapore Model Studio workspace endpoint may receive this key.
  if (typeof host !== 'string' || !/^ws-[a-z0-9-]{1,60}\.ap-southeast-1\.maas\.aliyuncs\.com$/.test(host))
    throw Error('Invalid Qwen ASR workspace');
  return 'wss://' + host + '/api-ws/v1/' +
    (model===LIVE_TRANSLATE ? 'realtime?model='+LIVE_TRANSLATE : 'inference');
}

export async function ultraAsrFromEnv(env) {
  const model = env.VOICE_ULTRA_ASR || 'volc';
  if (model === 'volc') return env.VOLCENGINE_ASR_API_KEY ? {asrKey:env.VOLCENGINE_ASR_API_KEY} : null;
  // Opt in on the server only. Seed provides its own timed source words.
  if (model === 'seed-asr-realtime-2.5-261225') {
    if (!env.VOLCENGINE_ASR_API_KEY) return null;
    const {seedMedium}=await import('./seed-asr.mjs');
    return seedMedium(env,await languageObserver());
  }
  if (![QWEN_STREAMING,LIVE_TRANSLATE].includes(model) || !env.VOICE_QWEN_ASR_CONFIG) return null;
  try {
    const {host, apiKey} = JSON.parse(await readFile(env.VOICE_QWEN_ASR_CONFIG, 'utf8'));
    endpoint(host);
    if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{12,512}$/.test(apiKey)) return null;
    const estimateLanguage = model===LIVE_TRANSLATE ? await languageObserver() : undefined;
    // A witness has its own connection and no authority over the main
    // transcript, speaker, tools or call. Only open one on an explicitly
    // opted-in live call with a shared microphone clock. No default change.
    const live=model===LIVE_TRANSLATE;
    const context=live && env.VOICE_ULTRA_CONTEXTUAL_LISTENING==='1';
    const guard=context && env.VOICE_ULTRA_GUARD_ENROLLMENT==='1';
    const mix=context && env.VOICE_ULTRA_PRESERVE_MIX==='1';
    // Only D can opt in. The shared international endpoint admits ten opens
    // per minute. Reserve at least half of those for real dials by skipping
    // optional standbys after five recent D opens. Never delay a microphone.
    const lab=env.VOICE_LAB_ASR_QUOTA_FALLBACK==='volc' && /^voice-d-[a-z0-9-]+$/.test(env.VOICE_LAB_NAME??'');
    const opened=[];
    const allowStandby=()=>{
      while (opened.length && Date.now()-opened[0]>=60000) opened.shift();
      return opened.length<5;
    };
    let wrap, fresh;
    if (live && env.VOICE_ULTRA_WORD_TIMING==='volc' && env.VOLCENGINE_ASR_API_KEY) {
      try {
        const {withTiming}=await import('./ultra-timing82.mjs');
        const {VolcAsrStream}=await import('../volc-speaker/volc-asr.mjs');
        const secondary=opts=>new VolcAsrStream({...opts,apiKey:env.VOLCENGINE_ASR_API_KEY});
        wrap=(primary,options,stats)=>withTiming({primary,secondary,options,stats});
        if (lab) fresh=secondary;
      } catch { /* Do not make access to the main recognizer conditional on the witness. */ }
    }
    return {...(wrap?{timing:true}:{}),...(guard && mix && {pairedVoiceProbe:true}),createAsr:options => {
      const candidate=Boolean(fresh && options.retryOpening && options.speechEvidence);
      const primary=handlers=>{
        const create=callbacks=>{
          if (candidate) {
            opened.push(Date.now());
            if (opened.length>5) opened.shift();
          }
          return new QwenAsrStream({...handlers, ...callbacks, model, host, apiKey, estimateLanguage});
        };
        return live && handlers.speechEvidence ? new LiveCall(create,candidate?{...handlers,allowStandby}:handlers) : create();
      };
      if (!live || !options.speechEvidence) return primary(options);
      const stats=wrap && {};
      const asr=wrap ? wrap(primary,options,stats) : primary(options);
      // A fresh full recognizer, never the word-timing witness. The bridge
      // can only ask at dial time, before it accepts any microphone audio.
      if (candidate) asr.fallbackOnQuota=error=>
        ['quota','http-429','ws-1007-quota','setup-ws-1007-quota'].includes(error?.openingCategory)
          ? fresh(options) : null;
      if (wrap) asr.timingStats=stats;
      if (context) asr.contextualListening=true;
      if (mix) asr.preserveMix=true;
      if (guard) asr.guardEnrollment=true;
      return asr;
    }};
  } catch {
    // Do not log JSON parse errors: the error may quote credential material.
    return null;
  }
}

// LiveTranslate's source transcript does not provide a reliable language
// field. Give Ultra a local, fallible observation of the original text.
// A Chinese script estimate says nothing about the spoken dialect.
async function languageObserver() {
  const {detectAll}=await import('tinyld');
  return text=>{
    if (typeof text!=='string' || text.length<4 || text.length>2048) return;
    const [best]=detectAll(text);
    if (best?.accuracy>=0.6 && best.lang!=='zh' && /^[a-z]{2}$/.test(best.lang)) return best.lang;
  };
}

function parameters(endWindowMs, hotwords) {
  const silence = Number.isInteger(endWindowMs) && endWindowMs >= 200 && endWindowMs <= 6000 ? endWindowMs : 400;
  return {
    format:'pcm', sample_rate:16000, heartbeat:true,
    keep_dialect:true, vad_model:'far_field_meeting_16k', max_sentence_silence:silence,
    ...(hotwords?.length ? {vocabulary:Object.fromEntries(hotwords.map(word => [word, 3]))} : {}),
    // Omit language_hints: the language can change within the same task.
  };
}

const timestamp = value => Number.isFinite(value) && value >= 0;

// A result is a revision of one sentence, not an append-only token delta.
// Unlike a Volc final, a Qwen partial has no end_time. Use timed audio, never
// the time the packet arrived. The room maps inserted pauses back to mic time.
export function qwenUtterance(sentence) {
  if (!sentence || sentence.heartbeat || typeof sentence.text !== 'string' || !sentence.text.trim()) return;
  const words = [];
  for (const word of Array.isArray(sentence.words) ? sentence.words : []) {
    if (!timestamp(word?.begin_time) || !timestamp(word.end_time) || word.end_time <= word.begin_time ||
        typeof word.text !== 'string' || !word.text.trim()) continue;
    words.push({text:word.text, start_time:word.begin_time, end_time:word.end_time, fixed:word.fixed === true});
  }
  const definite = sentence.sentence_end === true;
  const start = sentence.begin_time ?? words[0]?.start_time;
  const end = sentence.end_time ?? words.at(-1)?.end_time ?? sentence.current_time;
  if (!timestamp(start) || !timestamp(end) || end <= start) return;
  // fixed is word stability, never finality. A stash previews a different
  // sentence. Neither it nor an unassigned speaker is a new caller turn.
  return {text:sentence.text.trim(), start_time:start, end_time:end, words, definite,
    additions:{source:definite ? 'qwen' : 'stream'}};
}

const FRAME = 1280; // 40 ms of mono PCM16, independent of the client chunk size.
const MAX_QUEUE = 16000 * 2 * 5;

export class QwenAsrStream {
  constructor({host, apiKey, model=QWEN_STREAMING, endWindowMs, hotwords, estimateLanguage, onResult, onError, onClose, onWithdraw, onRemoteEnd, onDiagnostic,
    createWebSocket = (url, options) => new WebSocket(url, options), setupTimeoutMs = 10000}) {
    this.model = model;
    this.url = endpoint(host,model);
    if (model===LIVE_TRANSLATE) {
      this.estimateLanguage = estimateLanguage;
      this.live = new LiveTranscript(row=>this.publish(row),onWithdraw);
    }
    this.speakerInfo = Boolean(this.live);
    this.speakerTurns = Boolean(this.live);
    this.makeSocket = () => createWebSocket(this.url, {
      headers:{Authorization:'Bearer ' + apiKey}, followRedirects:false, perMessageDeflate:false,
      handshakeTimeout:setupTimeoutMs, maxPayload:1024*1024,
    });
    Object.assign(this, {onResult, onError, onClose, onWithdraw, onRemoteEnd, onDiagnostic, setupTimeoutMs});
    this.task = randomUUID();
    if (!this.live) this.parameters = parameters(endWindowMs, hotwords);
    this.pending = Buffer.alloc(0);
    this.completed = 0;
    this.draft = 0;
    this.state = 'new';
  }

  connect() {
    if (this.connection) return this.connection;
    if (this.state !== 'new') return Promise.reject(Error('Qwen ASR closed'));
    const {promise, resolve, reject} = Promise.withResolvers();
    this.connection = promise;
    this.reject = reject;
    this.state = 'opening';
    this.timer = setTimeout(() => this.fail('setup timeout'), this.setupTimeoutMs);
    try {
      const socket = this.socket = this.makeSocket();
      socket.on('error', e => {
        // ws embeds the upgrade status in an Error. Do not retain the
        // original error, response headers or endpoint.
        const status=/^Unexpected server response: ([45]\d\d)$/.exec(e?.message)?.[1];
        const transient=['ECONNRESET','EPIPE','EAI_AGAIN','ENETUNREACH','ETIMEDOUT'].includes(e?.code);
        this.fail('connection failed', transient, status ? 'http-'+status : transient ? 'transport' : 'socket');
      });
      socket.on('close', (code,reason) => {
        if (this.state === 'closed') return;
        if (this.state === 'opening') {
          // A peer may end even a successful upgrade cleanly before creating
          // an ASR session. Protocol, policy, capacity and application close
          // codes are not transient. Never include the peer's reason text.
          const status=Number.isInteger(code) && code>=1000 && code<=1015 ? code : 'other';
          return this.fail('closed before setup',[1000,1001,1005,1006,1011,1012].includes(status),
            (this.configured?'setup-ws-':'ws-')+status+(status===1007?'-'+rejectionCategory(reason):''));
        }
        this.state = 'closed';
        this.live?.close();
        this.onClose?.();
      });
      socket.on('open', () => {
        if (!this.live && this.state === 'opening') this.control('run-task', {
          task_group:'audio', task:'asr', function:'recognition',
          model:QWEN_STREAMING, parameters:this.parameters, input:{},
        });
      });
      socket.on('message', data => {
        if (this.state === 'closed') return;
        try {
          const message = JSON.parse(data.toString());
          if (this.live) return this.realtime(message,resolve);
          const {header, payload} = message;
          if (header?.task_id !== this.task) return;
          switch (header.event) {
            case 'task-started':
              this.started(resolve);
              break;
            case 'result-generated':
              if (this.state === 'running' || this.state === 'finishing') {
                const sentence=payload?.output?.sentence;
                this.result(sentence);
                // Each usage report is a running total. Never accumulate it across packets.
                if (sentence?.sentence_end && !sentence.heartbeat && payload?.usage) {
                  const {input_tokens,output_tokens,duration}=payload.usage;
                  if ([input_tokens,output_tokens,duration].every(v=>Number.isSafeInteger(v)&&v>=0)) {
                    this.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'usage',inputTokens:input_tokens,
                      outputTokens:output_tokens,seconds:duration});
                  }
                }
              }
              break;
            case 'task-finished':
              this.finished();
              break;
            case 'task-failed':
              this.fail('task rejected');
              break;
          }
        } catch { this.fail('invalid result'); }
      });
    } catch { this.fail('connection failed'); }
    return promise;
  }

  started(resolve) {
    if (this.state !== 'opening') return;
    clearTimeout(this.timer);
    this.state = 'running';
    resolve(this);
    this.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'started',model:this.model});
  }

  finished() {
    if (this.state !== 'finishing') return this.fail('unexpected task end');
    this.close();
    this.onClose?.();
  }

  realtime(message,resolve) {
    const {type,session,response} = message;
    if (type==='error') return this.fail('session rejected',false,rejectionCategory(message.error?.code??'rejected'));
    if (type==='session.finished') {
      if (this.state==='running' && this.live.sentBytes && this.onRemoteEnd) {
        // A clean provider end is not a protocol error. Keep only unsent
        // PCM; never replay accepted frames or promote partial text.
        this.live.flush(true);
        if (this.state!=='running') return;
        const ended=Error('Qwen ASR unexpected task end');
        const tail=this.pending;
        const withdraw=[...this.live.items.values()].some(item=>item.preview);
        this.close(ended);
        this.onRemoteEnd(ended,tail,withdraw);
        return;
      }
      if (this.state==='finishing') this.live.flush(true);
      return this.finished();
    }
    if (this.state==='opening') {
      if (type==='session.created') {
        if (session?.model!==this.model || this.configured) return this.fail('unexpected model');
        this.configured=true;
        return this.send(this.liveFrame('session.update',{session:liveSettings()}));
      }
      if (type!=='session.updated') return;
      const input=session?.audio?.input;
      if (!this.configured || session?.model!==this.model || input?.format?.sample_rate!==16000 ||
          input.format.type!=='pcm' || input.turn_detection?.type!=='speaker_detection' ||
          session.output_modalities?.length!==1 || session.output_modalities[0]!=='text')
        return this.fail('unexpected session');
      return this.started(resolve);
    }
    if (type==='response.done') {
      // Singapore reports cumulative counters including the translated text.
      const {input_tokens,output_tokens}=response?.usage??{};
      if ([input_tokens,output_tokens].every(n=>Number.isSafeInteger(n)&&n>=0))
        this.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'usage',inputTokens:input_tokens,
          outputTokens:output_tokens,seconds:Math.floor(this.live.sentBytes/32000)});
      return;
    }
    this.live.accept(message);
  }

  publish(row) {
    const utterances=Array.isArray(row)?row:[row];
    if (this.state!=='closed') this.onResult?.({requestId:this.task, body:{result:{utterances}}});
  }

  result(sentence) {
    const id = sentence?.sentence_id;
    if (!Number.isSafeInteger(id) || id <= this.completed || id < this.draft || sentence.heartbeat) return;
    const row = qwenUtterance(sentence);
    if (sentence.sentence_end === true) {
      this.completed = id;
      if (!row && this.draft === id) this.onWithdraw?.();
      this.draft = 0;
    } else if (row) this.draft = id;
    if (row) this.publish(row);
  }

  send(data) {
    if (this.state === 'closed') return;
    if (this.socket.bufferedAmount > MAX_QUEUE) return this.fail('audio backlog');
    try { this.socket.send(data); }
    catch { this.fail('send failed'); }
  }

  liveFrame(type, fields) {
    return JSON.stringify({type,event_id:randomUUID(),...fields});
  }

  audio(bytes) {
    if (!this.live) return this.send(bytes);
    this.live.sent(bytes);
    this.send(this.liveFrame('input_audio_buffer.append',{audio:bytes.toString('base64')}));
  }

  endFrame() {
    return this.live ? this.liveFrame('session.finish') : this.controlFrame('finish-task',{input:{}});
  }

  controlFrame(action, payload) {
    return JSON.stringify({header:{action, task_id:this.task, streaming:'duplex'}, payload});
  }

  control(action, payload) {
    this.send(this.controlFrame(action,payload));
  }

  append(pcm) {
    if (this.state !== 'running' || !pcm?.length) return;
    const bytes = this.pending.length ? Buffer.concat([this.pending,pcm]) : pcm;
    let offset = 0;
    while (offset + FRAME <= bytes.length && this.state === 'running') {
      this.audio(bytes.subarray(offset, offset + FRAME));
      offset += FRAME;
    }
    if (this.state === 'running') this.pending = Buffer.from(bytes.subarray(offset));
  }

  discardInput() {
    this.live?.discardInput(this.pending.length);
  }

  finish() {
    if (this.state !== 'running') return;
    this.state = 'finishing';
    if (this.pending.length) this.audio(this.pending);
    this.pending = Buffer.alloc(0);
    this.send(this.endFrame());
  }

  fail(reason, transient=false, category) {
    if (this.state === 'closed') return;
    const opening = this.state === 'opening';
    const error = Error('Qwen ASR ' + reason);
    // Only transport failure before a service session exists. Never carry
    // opaque socket errors, API messages or server URLs into diagnostics.
    if (opening && this.live) {
      error.openingCategory=category ?? reason.replaceAll(' ','-');
      if (!this.configured && transient) error.retryOpening=true;
    }
    this.close(error);
    if (!opening) this.onError?.(error);
  }

  close(error) {
    if (this.state === 'closed') return;
    clearTimeout(this.timer);
    if (this.state === 'opening') this.reject(error ?? Error('Qwen ASR closed'));
    const cancel = !error && this.state === 'running' && this.socket.readyState === WebSocket.OPEN;
    this.state = 'closed';
    this.live?.close();
    this.pending = Buffer.alloc(0);
    // A hangup or hold has no consumer for late text. End the task
    // without flushing the partial microphone frame or waiting for results.
    if (cancel) {
      try { this.socket.send(this.endFrame()); } catch { /* already closing */ }
    }
    this.socket?.close();
  }
}
