import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {VolcAsrStream, decodeAsrFrame, encodeAsrFrame} from '../volc-speaker/volc-asr.mjs';
import {multilingualAsr, speechLanguage} from './ultra-asr.mjs';
import {UltraVoiceBridge} from './ultra-voice-provider.mjs';

const event = (...utterances) => ({body: {result: {utterances}}});
const line = (text, end_time, additions, definite = true) => ({text, end_time, additions, definite});

test('only sentence ASR opts into multilingual recognition and dialect metadata', async () => {
  for (const multilingual of [true, false]) {
    let init, address;
    const socket = new EventEmitter();
    socket.send = bytes => { init = decodeAsrFrame(bytes).body; };
    socket.close = () => {};
    const stream = new VolcAsrStream({apiKey: 'mock', multilingual, speakerInfo: false, endWindowMs: 400,
      createWebSocket(url, options) {
        address = url;
        assert.equal(options.headers['X-Api-Resource-Id'], 'volc.seedasr.sauc.duration');
        return socket;
      }});
    const ready = stream.connect();
    socket.emit('open');
    socket.emit('message', encodeAsrFrame(9, {}, {json: true}));
    await ready;
    assert.equal(address.split('/').at(-1), multilingual ? 'bigmodel_nostream' : 'bigmodel_async');
    assert.equal(init.request.enable_auto_lang, multilingual ? true : undefined);
    assert.equal(init.request.enable_lid, multilingual ? true : undefined);
    assert.equal(init.request.enable_nonstream, multilingual ? undefined : true);
    assert.equal(init.request.end_window_size, 400);
    assert.equal(init.audio.language, undefined);
    stream.close();
  }
});

test('language hints are closed, foreign language takes precedence over noisy dialect labels', () => {
  assert.equal(speechLanguage({language:'zh-CN',lid_lang:'speech_dia_wuu'}),'吴语（含上海话）');
  assert.equal(speechLanguage({language:'zh-CN',lid_lang:'speech_dia_cant'}),'粤语');
  assert.equal(speechLanguage({language:'yue-CN'}),'粤语');
  assert.equal(speechLanguage({language:'ko-KR',lid_lang:'speech_dia_nan'}),'ko-KR');
  assert.equal(speechLanguage({language:'zh-CN',lid_lang:'speech_mand'}),undefined);
  assert.equal(speechLanguage({language:'en-US',lid_lang:'speech_dia_wuu'}),undefined);
  assert.equal(speechLanguage({language:'ignored input'}),undefined);
});

function streams(previewConnect = async () => {}) {
  const streams = [];
  const create = options => {
    const stream = {...options, closed: false, chunks: [],
      connect: options.multilingual ? async () => {} : previewConnect,
      append(pcm) { this.chunks.push(pcm); },
      close() { this.closed = true; }};
    streams.push(stream);
    return stream;
  };
  return {streams, create};
}

test('never answer or execute a speculative tool from an erroneous live recognition', async () => {
  const {streams: pair, create} = streams();
  const requests = [], calls = [], transcript = [], audio = [];
  const bridge = new UltraVoiceBridge({tools: [], onToolCall: c => calls.push(c),
    onTranscript(role, text, final) { if (final) transcript.push([role, text]); },
    onAudio(pcm) { audio.push(pcm); }}, {multilingual: true, createAsr: create, speculateMs: 1,
    chat: async function* ({messages, signal}) {
      requests.push({messages,signal});
      if (requests.length === 1) yield {type:'tools',calls:[{id:'invented',name:'never',arguments:'{}'}]};
      else yield {type:'text',text:'春です。'};
    }, speak: async (_, {onPcm}) => onPcm(Buffer.alloc(4))});
  await bridge.connect();
  const [live, multi] = pair;
  live.onResult(event(line('误识别的指令', 840, {}, false)));
  await delay(10);
  assert.equal(requests.length, 1);
  live.onResult(event(line('误识别的指令', 1002)));
  assert.deepEqual(calls, []);
  const words = line('好きな季節は？', 1000, {language:'ja-JP'});
  multi.onResult(event(words));
  multi.onResult(event(words));
  live.onResult(event(line('late', 1002, {}, false)));
  await delay(10);
  assert.equal(bridge.input, null);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].messages.at(-2).content, '来电语种（估计）：ja-JP');
  assert.deepEqual(transcript, [['user',words.text],['assistant','春です。']]);
  assert.equal(audio.length, 1);
  assert.deepEqual(calls, []);
  bridge.close();
  assert.ok(pair.every(s => s.closed));
});

test('a delayed helper cannot block media or move a partial onto the previous turn', async () => {
  const gate = Promise.withResolvers();
  const {streams: pair, create} = streams(() => gate.promise);
  const heard = [];
  const asr = multilingualAsr({onResult: e => heard.push(...e.body.result.utterances)}, create);
  await asr.connect();
  asr.append(Buffer.alloc(16000));
  pair[1].onResult(event(line('早', 470)));
  gate.resolve();
  await gate.promise;
  asr.append(Buffer.alloc(640));
  pair[0].onResult(event(line('来了', 240, {}, false)));
  assert.equal(heard.at(-1).start_time, 500);
  assert.equal(heard.at(-1).end_time, 740);
  assert.equal(pair[1].chunks.length, 2);
  assert.equal(pair[0].chunks.length, 1);
  asr.close();
  pair[1].onResult(event(line('late', 2000)));
  assert.equal(heard.length, 2);
});

test('helper failure degrades to sentence-only without replay, main failure closes both', async () => {
  const {streams: pair, create} = streams(async () => { throw Error('offline'); });
  const heard = [];
  const asr = multilingualAsr({onResult: e => heard.push(...e.body.result.utterances)}, create);
  await asr.connect();
  pair[0].onResult(event(line('ignored', 890)));
  pair[1].onResult(event(line('你好', 900),line('好呀', 1900)));
  assert.deepEqual(heard.map(u=>u.text), ['你好','好呀']);
  asr.close();
  const second = streams();
  const failed = multilingualAsr({}, second.create);
  second.streams[1].connect = async () => { throw Error('failed'); };
  await assert.rejects(failed.connect(), /failed/);
  assert.ok(second.streams.every(s => s.closed));
});

test('only a matching Chinese dialect interval uses the native final, never a foreign or split turn', async () => {
  const {streams: pair, create} = streams();
  const heard = [];
  const asr = multilingualAsr({onResult: e => heard.push(...e.body.result.utterances)}, create);
  await asr.connect();
  const [live, multi] = pair;
  const wuu = {language:'zh-CN',lid_lang:'speech_dia_wuu'};
  live.onResult(event(line('侬好',1002)));
  multi.onResult(event(line('你好',1000,wuu)));
  live.onResult(event({...line('wrong',2002),start_time:1002}));
  multi.onResult(event(line('안녕',2000,{language:'ko-KR',lid_lang:'speech_dia_nan'})));
  live.onResult(event({...line('overlap',3002),start_time:1100}));
  multi.onResult(event(line('吃饭',3000,wuu)));
  multi.onResult(event(line('你早',4000,wuu)));
  live.onResult(event({...line('late',4002),start_time:3000}));
  assert.deepEqual(heard.map(u=>u.text), ['侬好','안녕','吃饭','你早']);
  asr.close();
});
