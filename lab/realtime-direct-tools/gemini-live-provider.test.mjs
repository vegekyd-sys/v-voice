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

async function fixture(request = {}, {sockets = [new Socket()], ...options} = {}) {
  let connections = 0;
  const [ws] = sockets;
  const bridge = new GeminiLiveBridge(request,{
    apiKey:'fixture-key',createWebSocket:async (url,config) => {
      assert.equal(new URL(url).search,'');
      assert.equal(config.headers['x-goog-api-key'],'fixture-key');
      return sockets[connections++];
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
  assert.equal(setup.generationConfig.speechConfig.languageCode,undefined);
  assert.deepEqual(setup.outputAudioTranscription,{});
  assert.match(setup.systemInstruction.parts[0].text,/简体中文/u);
  assert.match(setup.systemInstruction.parts[0].text,/跟随来电者当前使用的语言/u);
  ws.receive({serverContent:{outputTranscription:{text:'正好湊成滿滿的一'}}});
  ws.receive({serverContent:{outputTranscription:{text:'雙手。刚才湊满。'}}});
  ws.receive({serverContent:{turnComplete:true}});
  assert.deepEqual(captions,['正好凑成满满的一','正好凑成满满的一双手。刚才凑满。','正好凑成满满的一双手。刚才凑满。']);
  assert.equal(bridge.lastWords().assistant,captions.at(-1));
  bridge.close();
});

test('Gemini suppresses a repeated streamed sentence in both App captions and the final snapshot',async () => {
  const partials = [], finals = [];
  const {bridge,ws} = await fixture({onTranscript:(role,text,final)=>(final ? finals : partials).push(text)});
  const output = text => ws.receive({serverContent:{outputTranscription:{text}}});
  const done = () => ws.receive({serverContent:{turnComplete:true}});
  output('À demain, ');
  output('garde le reçu !');
  output('À demain, ');
  output('garde le reçu !');
  assert.equal(partials.join(''),'À demain, garde le reçu !');
  output(' Café，記得帶傘。');
  done();
  assert.equal(partials.join(''),'À demain, garde le reçu ! Café，记得带伞。');
  assert.deepEqual(finals,[partials.join('')]);
  output('À demain, garde le reçu !');
  done();
  assert.equal(finals.at(-1),'À demain, garde le reçu !');
  bridge.close();
});

test('Gemini keeps a malformed extra transcript out of live words, the final turn and the next reply',async()=>{
  const partials=[],finals=[];
  const {bridge,ws}=await fixture({onTranscript:(role,text,final)=>(final?finals:partials).push(text)});
  const output=text=>ws.receive({serverContent:{outputTranscription:{text}}});
  const done=()=>ws.receive({serverContent:{turnComplete:true}});
  output('七天。</th'); output('ought>'); output('unspoken extra words'); done();
  assert.equal(partials.join(''),'七天。');
  assert.equal(bridge.lastWords().assistant,'七天。');
  output('2 <'); output(' 3'); done();
  output('好的。</thought>extra'); done();
  assert.deepEqual(finals,['七天。','2 < 3','好的。']);
  assert.equal(partials.join(''),finals.join(''));
  bridge.close();
});

test('Gemini keeps a long unspoken formatted tail out of the board, history and next answer',async()=>{
  const partials=[], finals=[], pcm=[];
  const {bridge,ws}=await fixture({
    onAudio:b=>pcm.push(b.length),
    onTranscript:(role,text,final)=>(final?finals:partials).push(text),
  });
  const send=text=>ws.receive({serverContent:{outputTranscription:{text}}});
  const sound=bytes=>ws.receive({serverContent:{modelTurn:{parts:[{inlineData:{
    mimeType:'audio/pcm;rate=24000',data:Buffer.alloc(bytes).toString('base64'),
  }}]}}});
  const finish=()=>ws.receive({serverContent:{turnComplete:true}});
  const list='Itinerary for tomorrow:\n1. **Morning:** Visit the park and the lake.\n2. **Afternoon:** Walk to the museum and meet at the gate.';
  sound(36000);send('四。');send(list);send('extra');
  assert.deepEqual(pcm,[36000]);
  assert.deepEqual(partials,['四。']);
  assert.equal(bridge.lastWords().assistant,'四。');
  finish();
  assert.deepEqual(finals,['四。']);
  assert.equal(bridge.lastWords().assistant,'四。');
  send('蓝色。');finish();
  assert.deepEqual(finals,['四。','蓝色。']);
  // An actual spoken list releases when its audio arrives, without waiting for turnComplete.
  send('Here is the plan.');send(list);
  assert.equal(partials.at(-1),'Here is the plan.');
  sound(144000);
  assert.equal(partials.at(-1),list);
  finish();
  assert.equal(finals.at(-1),'Here is the plan.'+list);
  assert.deepEqual(pcm,[36000,144000]);
  bridge.close();
});

test('a Gemini lesson already being acknowledged does not ask for another preamble',async()=>{
  const {bridge,ws}=await fixture({tools:[{name:'explain_on_board'},{name:'ask_board'}]});
  ws.receive({serverContent:{outputTranscription:{text:'我来讲一讲。'}}});
  ws.receive({toolCall:{functionCalls:[{id:'intro',name:'explain_on_board',args:{}}]}});
  bridge.beginBackgroundTool('intro','水循环');
  assert.match(ws.sent.at(-1).toolResponse.functionResponses[0].response.instruction,/不再说话/u);
  bridge.close();
});

test('Gemini respects a non-Chinese transcription language even for shared Han characters',async () => {
  const captions = [];
  const {bridge,ws} = await fixture({onTranscript:(role,text,final)=>captions.push({text,final})});
  for (const [word,languageCode] of [['萬年筆。','ja-JP'],['萬年筆。','zh-TW']]) {
    ws.receive({serverContent:{outputTranscription:{text:word,languageCode}}});
    ws.receive({serverContent:{turnComplete:true}});
  }
  assert.deepEqual(captions,[
    {text:'萬年筆。',final:false},{text:'萬年筆。',final:true},
    {text:'万年笔。',final:false},{text:'万年笔。',final:true},
  ]);
  bridge.close();
});

test('Gemini switches the video mode only after setup succeeds and keeps one downstream call',async () => {
  const [first,enabled,failed,disabled] = Array.from({length:4},()=>new Socket());
  let ready = 0, closed = 0;
  const {bridge} = await fixture({onReady:()=>ready++,onClose:()=>closed++},{sockets:[first,enabled,failed,disabled]});
  first.receive({serverContent:{inputTranscription:{text:'What is on the card?',finished:true}}});
  assert.equal(first.sent[0].setup.proactivity,undefined);
  let sent = once(enabled,'sent');
  let setting = bridge.setProactive(true);
  await sent;
  assert.deepEqual(enabled.sent[0].setup.proactivity,{proactiveVideo:true});
  assert.match(enabled.sent[0].setup.systemInstruction.parts[0].text,/What is on the card\?/u);
  assert.equal(first.readyState,1);
  enabled.receive({setupComplete:{}});
  assert.equal(await setting,true);
  assert.equal(first.readyState,3);

  sent = once(failed,'sent');
  setting = bridge.setProactive(false);
  await sent;
  failed.emit('close',1008);
  assert.equal(await setting,true);
  assert.equal(enabled.readyState,1);

  bridge.playbackState(true);
  sent = once(disabled,'sent');
  setting = bridge.setProactive(false);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(disabled.sent.length,0);
  bridge.playbackState(false);
  await sent;
  assert.equal(disabled.sent[0].setup.proactivity,undefined);
  disabled.receive({setupComplete:{}});
  assert.equal(await setting,false);
  assert.equal(ready,1);
  assert.equal(closed,0);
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
  bridge.completeBackgroundTool('two',{result:'编造的后台结果'},{displayedFullResult:true});
  assert.match(ws.sent.at(-1).realtimeInput.text,/编造的后台结果/u);
  assert.match(ws.sent.at(-1).realtimeInput.text,/用来电者当前的语言简短播报/u);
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

// Live API, Thinking: LOW/MEDIUM/HIGH reason in the background and take NON_BLOCKING functions only.
test('Gemini background reasoning declares NON_BLOCKING functions; an unknown level is the fast default',async () => {
  const tools = [{name:'current_time',description:'查时间'}];
  for (const [level, expected, behavior] of [['low','LOW','NON_BLOCKING'],['HIGH','HIGH','NON_BLOCKING'],['xhigh','MINIMAL','BLOCKING'],[undefined,'MINIMAL','BLOCKING']]) {
    const {ws} = await fixture({instructions:'合成通话',tools},{thinkingLevel:level});
    const {setup} = ws.sent[0];
    assert.equal(setup.generationConfig.thinkingConfig.thinkingLevel,expected,String(level));
    assert.equal(setup.tools[0].functionDeclarations[0].behavior,behavior,String(level));
  }
});

test('V\'s reply is open until the service completes the turn, then closed is said once (the turn-end signal every adapter gives)',async () => {
  let closed = 0;
  const {bridge,ws} = await fixture({instructions:'合成通话',onReplyClosed:()=>closed++});
  assert.equal(bridge.replyOpen(),false);
  ws.receive({serverContent:{outputTranscription:{text:'好的。'}}});
  assert.equal(bridge.replyOpen(),true);
  ws.receive({serverContent:{turnComplete:true}});
  assert.equal(bridge.replyOpen(),false);assert.equal(closed,1);
  ws.receive({serverContent:{turnComplete:true}});assert.equal(closed,1,'no reply, nothing to close');
  bridge.close();
});

test('a Gemini lesson with board follow-ups waits for its script without changing other tool replies',async()=>{
  for(const active of [false,true]){
    const {bridge,ws}=await fixture({tools:[{name:'explain_on_board'},...active?[{name:'ask_board'}]:[]]});
    ws.receive({toolCall:{functionCalls:[{id:'lesson',name:'explain_on_board',args:{}}]}});
    bridge.beginBackgroundTool('lesson','水循环');
    const result=ws.sent.at(-1).toolResponse.functionResponses[0].response;
    assert.equal(result.instruction.includes('等讲稿'),active);
    assert.equal(result.status,'working');
    bridge.completeBackgroundTool('lesson',{result:'水受热会蒸发。'});
    assert.match(ws.sent.at(-1).realtimeInput.text,/水受热会蒸发/u);
    bridge.close();
  }
});

test('Gemini does not replace a finished spoken price with an isolated trailing Markdown marker',async()=>{
  const parts=[],finals=[];
  const {bridge,ws}=await fixture({onTranscript:(role,text,final)=>(final?finals:parts).push(text)});
  const send=text=>ws.receive({serverContent:{outputTranscription:{text}}});
  const end=()=>ws.receive({serverContent:{turnComplete:true}});
  send('150。');send('__');
  assert.deepEqual(parts,['150。']);
  assert.equal(bridge.lastWords().assistant,'150。');
  end();
  assert.equal(bridge.lastWords().history.at(-1).text,'150。');
  send('好。_');send('_');end();
  send('代码。');send('__');send('init__');end();
  send('__这是重点。');send('__');end();
  send('变量 foo');send('__');send('bar。');end();
  assert.deepEqual(finals,['150。','好。','代码。__init__','__这是重点。__','变量 foo__bar。']);
  assert.equal(parts.slice(0,4).join(''),'150。好。代码。__init__');
  bridge.close();
});
