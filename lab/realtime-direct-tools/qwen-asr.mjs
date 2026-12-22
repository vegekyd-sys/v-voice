// One DashScope task per Ultra call. This transport never opens a second
// recognizer or decides what to say. Only the phone service selects it.
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {WebSocket} from 'ws';

export const QWEN_STREAMING = 'qwen-audio-3.1-asr-flash-streaming';

function endpoint(host) {
  // Only the Singapore Model Studio workspace endpoint may receive this key.
  if (typeof host !== 'string' || !/^ws-[a-z0-9-]{1,60}\.ap-southeast-1\.maas\.aliyuncs\.com$/.test(host))
    throw Error('Invalid Qwen ASR workspace');
  return 'wss://' + host + '/api-ws/v1/inference';
}

export async function ultraAsrFromEnv(env) {
  const model = env.VOICE_ULTRA_ASR || 'volc';
  if (model === 'volc') return env.VOLCENGINE_ASR_API_KEY ? {asrKey:env.VOLCENGINE_ASR_API_KEY} : null;
  if (model !== QWEN_STREAMING || !env.VOICE_QWEN_ASR_CONFIG) return null;
  try {
    const {host, apiKey} = JSON.parse(await readFile(env.VOICE_QWEN_ASR_CONFIG, 'utf8'));
    endpoint(host);
    if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{12,512}$/.test(apiKey)) return null;
    return {createAsr:options => new QwenAsrStream({...options, host, apiKey})};
  } catch {
    // Do not log JSON parse errors: the error may quote credential material.
    return null;
  }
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
  constructor({host, apiKey, endWindowMs, hotwords, onResult, onError, onClose, onWithdraw, onDiagnostic,
    createWebSocket = (url, options) => new WebSocket(url, options), setupTimeoutMs = 10000}) {
    this.url = endpoint(host);
    this.speakerInfo = false; // Streaming 3.1 supplies word times but no diarization.
    this.makeSocket = () => createWebSocket(this.url, {
      headers:{Authorization:'Bearer ' + apiKey}, followRedirects:false, perMessageDeflate:false,
      handshakeTimeout:setupTimeoutMs, maxPayload:1024*1024,
    });
    Object.assign(this, {onResult, onError, onClose, onWithdraw, onDiagnostic, setupTimeoutMs});
    this.task = randomUUID();
    this.parameters = parameters(endWindowMs, hotwords);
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
      socket.on('error', () => this.fail('connection failed'));
      socket.on('close', () => {
        if (this.state === 'closed') return;
        if (this.state === 'opening') return this.fail('closed before setup');
        this.state = 'closed';
        this.onClose?.();
      });
      socket.on('open', () => {
        if (this.state === 'opening') this.control('run-task', {
          task_group:'audio', task:'asr', function:'recognition',
          model:QWEN_STREAMING, parameters:this.parameters, input:{},
        });
      });
      socket.on('message', data => {
        if (this.state === 'closed') return;
        try {
          const {header, payload} = JSON.parse(data.toString());
          if (header?.task_id !== this.task) return;
          switch (header.event) {
            case 'task-started':
              if (this.state !== 'opening') return;
              clearTimeout(this.timer);
              this.state = 'running';
              resolve(this);
              this.onDiagnostic?.({stage:'ultra-asr-qwen',kind:'started',model:QWEN_STREAMING});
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
              if (this.state !== 'finishing') return this.fail('unexpected task end');
              this.close();
              this.onClose?.();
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

  result(sentence) {
    const id = sentence?.sentence_id;
    if (!Number.isSafeInteger(id) || id <= this.completed || id < this.draft || sentence.heartbeat) return;
    const row = qwenUtterance(sentence);
    if (sentence.sentence_end === true) {
      this.completed = id;
      if (!row && this.draft === id) this.onWithdraw?.();
      this.draft = 0;
    } else if (row) this.draft = id;
    if (row) this.onResult?.({requestId:this.task, body:{result:{utterances:[row]}}});
  }

  send(data) {
    if (this.state === 'closed') return;
    if (this.socket.bufferedAmount > MAX_QUEUE) return this.fail('audio backlog');
    try { this.socket.send(data); }
    catch { this.fail('send failed'); }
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
      this.send(bytes.subarray(offset, offset + FRAME));
      offset += FRAME;
    }
    if (this.state === 'running') this.pending = Buffer.from(bytes.subarray(offset));
  }

  finish() {
    if (this.state !== 'running') return;
    this.state = 'finishing';
    if (this.pending.length) this.send(this.pending);
    this.pending = Buffer.alloc(0);
    this.control('finish-task', {input:{}});
  }

  fail(reason) {
    if (this.state === 'closed') return;
    const opening = this.state === 'opening';
    const error = Error('Qwen ASR ' + reason);
    this.close(error);
    if (!opening) this.onError?.(error);
  }

  close(error) {
    if (this.state === 'closed') return;
    clearTimeout(this.timer);
    if (this.state === 'opening') this.reject(error ?? Error('Qwen ASR closed'));
    const cancel = !error && this.state === 'running' && this.socket.readyState === WebSocket.OPEN;
    this.state = 'closed';
    this.pending = Buffer.alloc(0);
    // A hangup or hold has no consumer for late text. End the task
    // without flushing the partial microphone frame or waiting for results.
    if (cancel) {
      try { this.socket.send(this.controlFrame('finish-task',{input:{}})); } catch { /* already closing */ }
    }
    this.socket?.close();
  }
}
