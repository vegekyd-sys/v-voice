import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {GeminiLiveBridge,GEMINI_LIVE_MODEL} from './gemini-live-provider.mjs';
import {createNativeRuntime} from './native-runtime.mjs';

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  send(raw) { this.sent.push(JSON.parse(raw)); this.emit('sent'); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close',1000); }
  receive(event) { this.emit('message',Buffer.from(JSON.stringify(event))); }
}

async function fixture(request = {}, options = {}) {
  const ws = new Socket();
  const bridge = new GeminiLiveBridge(request,{
    apiKey:'fixture-key',createWebSocket:async (url,config) => {
      assert.equal(new URL(url).search,'');
      assert.equal(config.headers['x-goog-api-key'],'fixture-key');
      return ws;
    },...options,
  });
  const setup = once(ws,'sent');
  const opened = bridge.connect();
  await setup;
  ws.receive({setupComplete:{}});
  await opened;
  return {bridge,ws};
}

test('Gemini retains shared tool schema and uses documented PCM, vision and quick setup',async () => {
  let now = 0;
  const parameters = {type:'object',properties:{query:{type:'string'}},additionalProperties:false};
  const {bridge,ws} = await fixture({inputSampleRate:16000,instructions:'合成通话',tools:[{name:'web_search',description:'查公开资料',parameters},{name:'current_time',description:'查时间'}]},{voice:'Leda',now:() => now});
  const {setup} = ws.sent[0];
  assert.equal(setup.model,'models/' + GEMINI_LIVE_MODEL);
  assert.equal(setup.generationConfig.thinkingConfig.thinkingLevel,'MINIMAL');
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,'Leda');
  assert.deepEqual(setup.tools,[{functionDeclarations:[{name:'web_search',description:'查公开资料',behavior:'BLOCKING',parametersJsonSchema:parameters},{name:'current_time',description:'查时间',behavior:'BLOCKING'}]}]);
  assert.deepEqual(setup.sessionResumption,{});
  assert.deepEqual(setup.contextWindowCompression,{slidingWindow:{}});
  assert.equal(bridge.sendImage(Buffer.from('jpeg-a')),true);
  now = 200;
  assert.equal(bridge.sendImage(Buffer.from('jpeg-b')),false);
  now = 1100;
  ws.bufferedAmount = 70 * 1024;
  assert.equal(bridge.sendImage(Buffer.from('jpeg-c'),{still:true}),true);
  bridge.sendAudio(Buffer.from([1,0]));
  assert.equal(ws.sent.at(-1).realtimeInput.audio.mimeType,'audio/pcm;rate=16000');
  ws.bufferedAmount = 0;
  bridge.sendUserMessage('什么颜色？');
  assert.deepEqual(ws.sent.slice(-2),[
    {realtimeInput:{video:{mimeType:'image/jpeg',data:Buffer.from('jpeg-c').toString('base64')}}},
    {realtimeInput:{text:'什么颜色？'}},
  ]);
  bridge.close();
});

test('Gemini maps VAD, incremental captions, interruption and PCM to relay events',async () => {
  const speech = [], turns = [], clears = [], done = [], audio = [], captions = [];
  const {bridge,ws} = await fixture({
    onInputSpeech:(...args)=>speech.push(args),onTranscript:(...args)=>turns.push(args),
    onClearAudio:(...args)=>clears.push(args),onResponseDone:value=>done.push(value),
    onAudio:(...args)=>audio.push(args),onInputCaption:value=>captions.push(value),
  });
  const part = {inlineData:{mimeType:'audio/pcm;rate=24000',data:'AQI='}};
  ws.receive({serverContent:{modelTurn:{parts:[part]},outputTranscription:{text:'先说'}}});
  ws.receive({voiceActivity:{type:'ACTIVITY_START'}});
  ws.receive({serverContent:{interrupted:true,modelTurn:{parts:[part]}}});
  ws.receive({serverContent:{turnComplete:true}});
  ws.receive({serverContent:{interimInputTranscription:{text:'请'}}});
  ws.receive({voiceActivity:{type:'ACTIVITY_END'}});
  ws.receive({serverContent:{inputTranscription:{text:'请停一下。',finished:true}}});
  assert.deepEqual(speech,[[true],[false,{recognized:true}]]);
  assert.deepEqual(captions,['请','请停一下。','']);
  assert.equal(audio.length,1);
  assert.deepEqual(audio[0][0],Buffer.from([1,2]));
  assert.deepEqual(clears,[['barge-in',{retiredResponseId:audio[0][1].responseId}]]);
  assert.deepEqual(done,[{responseId:audio[0][1].responseId,status:'cancelled'}]);
  assert.deepEqual(turns.map(value=>value.slice(0,3)),[['assistant','先说',false],['user','请停一下。',true]]);
  bridge.close();
});

test('Gemini sends two simplified fragments without duplicating the App caption',async () => {
  const captions = [];
  const runtime = createNativeRuntime({voiceSessionId:'synthetic-call'});
  const {bridge,ws} = await fixture({instructions:'合成通话',onTranscript:(role,text,final)=>{
    const {effects} = runtime.project({type:'transcript',role,text,final});
    captions.push(effects.find(e=>e.op==='conversation.row').row.text);
  }});
  const {setup} = ws.sent[0];
  assert.equal(setup.generationConfig.speechConfig.languageCode,'zh-Hans');
  assert.deepEqual(setup.outputAudioTranscription.languageCodes,['zh-Hans']);
  assert.match(setup.systemInstruction.parts[0].text,/简体中文/u);
  ws.receive({serverContent:{outputTranscription:{text:'正好湊成滿滿的一'}}});
  ws.receive({serverContent:{outputTranscription:{text:'雙手。刚才湊满。'}}});
  ws.receive({serverContent:{turnComplete:true}});
  assert.deepEqual(captions,['正好凑成满满的一','正好凑成满满的一双手。刚才凑满。','正好凑成满满的一双手。刚才凑满。']);
  assert.equal(bridge.lastWords().assistant,captions.at(-1));
  bridge.close();
});

test('Gemini forwards PCM before converting captions from the same event',async () => {
  const order = [];
  const {bridge,ws} = await fixture({onAudio:()=>order.push('audio'),onTranscript:()=>order.push('caption')});
  const simplify = bridge.simplifyCaption;
  bridge.simplifyCaption = text => { order.push('convert'); return simplify(text); };
  const part = {inlineData:{mimeType:'audio/pcm;rate=24000',data:'AQI='}};
  ws.receive({serverContent:{modelTurn:{parts:[part]},outputTranscription:{text:'等於五。'}}});
  assert.deepEqual(order,['audio','convert','caption']);
  bridge.close();
});

test('Gemini preserves tool call IDs, suppresses cancelled responses and lets a background result speak',async () => {
  const called = [];
  const {bridge,ws} = await fixture({onToolCall:call=>called.push(call)});
  const call = (id,name) => ({toolCall:{functionCalls:[{id,name,args:{}}]}});
  ws.receive(call('one','current_time'));
  ws.receive(call('one','current_time'));
  assert.deepEqual(called,[{callId:'one',name:'current_time',args:{}}]);
  ws.receive({toolCallCancellation:{ids:['one']}});
  bridge.submitToolResult('one',{time:'虚构时间'});
  assert.equal(ws.sent.length,1);
  ws.receive(call('clock','current_time'));
  bridge.submitToolResult('clock',{now:'2030-01-02 03:04:00',timezone:'Asia/Shanghai'});
  assert.deepEqual(ws.sent.at(-1).toolResponse.functionResponses,[{
    id:'clock',name:'current_time',response:{now:'2030-01-02 03:04:00',timezone:'Asia/Shanghai'},
  }]);
  ws.receive(call('two','delegate_to_v'));
  bridge.beginBackgroundTool('two');
  assert.equal(ws.sent.at(-1).toolResponse.functionResponses[0].name,'delegate_to_v');
  assert.equal(ws.sent.at(-1).toolResponse.functionResponses[0].scheduling,undefined);
  bridge.completeBackgroundTool('two',{result:'编造的后台结果'});
  assert.match(ws.sent.at(-1).realtimeInput.text,/编造的后台结果/u);
  bridge.close();
});

test('Gemini redial passes a server-held handle only for the same voice',async () => {
  const first = await fixture();
  first.ws.receive({sessionResumptionUpdate:{resumable:true,newHandle:'fixture-handle'}});
  first.ws.receive({sessionResumptionUpdate:{resumable:false}});
  const resume = first.bridge.lastWords();
  first.bridge.close();
  const sameVoice = await fixture({}, {resume});
  assert.deepEqual(sameVoice.ws.sent[0].setup.sessionResumption,{handle:'fixture-handle'});
  sameVoice.bridge.triggerGreeting('编造的拨号招呼');
  assert.match(sameVoice.ws.sent.at(-1).realtimeInput.text,/重新接通/u);
  sameVoice.bridge.close();
  const anotherVoice = await fixture({}, {resume,voice:'Sulafat'});
  assert.deepEqual(anotherVoice.ws.sent[0].setup.sessionResumption,{});
  anotherVoice.bridge.close();
});
