import {EventEmitter} from 'node:events';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import * as ws from 'ws';
import {createDirectVoiceService} from '../realtime-direct-tools/session.mjs';
import {createDeviceEndpoint,parseDeviceEntries} from '../realtime-direct-tools/device-endpoint.mjs';

// Shared by the line tests: the real Voice device endpoint and session with a
// scripted model socket. None of it proves a real carrier, handset or audio.
export const TOKEN = 'pstn-bridge-fixture-token-0123456789abcdef';
export const SESSION = 'agent:makaron:feishu:group:oc_pstn_fixture';
export const ME = 'ou_designated0001', CALLEE = '+8613800000000';
export const NOON = Date.parse('2026-11-25T04:00:00Z');  // 12:00 Asia/Shanghai
export const policyConfig = (extra = {}) => ({initiators:[ME], callees:[{number:CALLEE, label:'本人测试机', consent:{by:'本人', at:'2026-11-25T02:00:00Z'}}], ...extra});
export const floatAudio = (n, v = 0.3) => {const b = Buffer.alloc(n * 4);for (let i = 0; i < n; i++) b.writeFloatLE(v * Math.sin(i / 6), i * 4);return b.toString('base64');};
export const until = async (predicate, label, ms = 5000) => {for (let i = 0; i < ms / 10 && !predicate(); i++) await delay(10);assert(predicate(), label);};

export async function voiceFixture(record = {}, {ultra = null, phoneOrder = null,conversation = {},log = null} = {}) {
  const peers = [], audit = [];
  class ProviderSocket extends EventEmitter {
    constructor(url) {super();this.url = url;this.readyState = 1;this.sent = [];peers.push(this);setImmediate(() => this.emit('open'));}
    send(raw) {const value = JSON.parse(raw);this.sent.push(value);
      if (value.type === 'session.update') queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify({type:'session.updated'})), false));
      if (value.type === 'session.create') queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify({type:'session.created',session:{id:'fixture-dialog'}})), false));}
    close() {this.readyState = 3;this.emit('close');}
  }
  const gateway = {request:async method => method === 'tools.catalog' ? {groups:[{tools:[{id:'web_search'}]}]} : {ok:true}};
  const directVoice = createDirectVoiceService({...conversation,gateway,wsModule:{WebSocket:ProviderSocket,WebSocketServer:class {close() {}}},apiKeys:{seeduplex:'k',grok:'k'},...(ultra ? {ultra} : {}),audit:v => audit.push(v)});
  const endpoint = createDeviceEndpoint({directVoice,conversation,ultra,phoneOrder,wsModule:ws,devices:parseDeviceEntries([{id:'pstn-line',token:TOKEN,sessionKey:SESSION,agentId:'makaron',callerId:'tianyi',permissionProfile:'personal-tianyi',model:'seeduplex',deviceBargeIn:true,outboundOnly:!!phoneOrder,...record}]),
    audit:v => {audit.push(v);log?.audit(v);},tickMs:10,idleMs:20000,initialIdleMs:20000,followUpMs:20000,chatterMs:20000});
  const server = createServer((_req, res) => {res.writeHead(404);res.end();});
  server.on('upgrade', (req, socket, head) => endpoint.handleUpgrade(req, socket, head, {dialect:'native'}));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {peers, audit, directVoice, endpoint, url:`ws://127.0.0.1:${server.address().port}/device/voice`,
    close:async () => {await endpoint.dispose();await directVoice.dispose();await new Promise(resolve => server.close(resolve));}};
}

// Drive the same 16 kHz input and speech evidence as a device before issuing
// a recognition result. A transcript alone must not count as audible speech.
export function fixtureMic() {
  let asr, samples;
  return {
    createAsr(options) {
      asr = options;
      samples = 0;
      return {async connect(){}, append(pcm){samples += pcm.length / 2;}, close(){}};
    },
    async say(link, text, {silent = false} = {}) {
      const start = samples, pcm = Buffer.alloc(12800);
      if (!silent) for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(8500 * Math.sin(i * Math.PI / 32)), i * 2);
      link.sendAudio(pcm);
      await until(() => samples >= start + pcm.length / 2, 'ASR received microphone frame');
      asr.onResult({body:{result:{utterances:[{text,definite:true,start_time:start/16,end_time:samples/16}]}}});
    },
  };
}
