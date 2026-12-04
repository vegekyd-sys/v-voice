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

test('a caption-only camera turn gets one voiced rendering and keeps a single caption',async () => {
  const captions=[], audio=[];
  const {bridge,ws}=await fixture({
    onTranscript:(role,text,final)=>{if(final)captions.push(text);},
    onAudio:data=>audio.push(data),
  });
  bridge.proactive=true;
  assert.equal(bridge.sendImage(Buffer.from('camera')),true);
  ws.receive({serverContent:{outputTranscription:{text:'银色'},turnComplete:true}});
  assert.match(ws.sent.at(-1).realtimeInput.text,/银色/u);
  ws.receive({serverContent:{modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000',data:'AQI='}}]},
    outputTranscription:{text:'银色'},turnComplete:true}});
  assert.deepEqual(captions,['银色']);
  assert.equal(audio.length,1);
  bridge.sendUserMessage('另一条问题');
  ws.receive({serverContent:{outputTranscription:{text:'普通回答'},turnComplete:true}});
  assert.deepEqual(captions,['银色','普通回答']);
  assert.equal(ws.sent.at(-1).realtimeInput.text,'另一条问题');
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
  partials.length = 0;
  output('好的。');
  output('好的。');
  done();
  assert.equal(partials.join(''),'好的。好的。');
  assert.equal(finals.at(-1),'好的。好的。');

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
  assert.deepEqual(enabled.sent[0].setup.proactivity,{proactiveAudio:true,proactiveVideo:true});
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
  assert.equal(ws.sent.at(-1).toolResponse.functionResponses[0].scheduling,'SILENT');
  bridge.completeBackgroundTool('two',{result:'编造的后台结果'},{displayedFullResult:true});
  assert.match(ws.sent.at(-1).realtimeInput.text,/编造的后台结果/u);
  assert.match(ws.sent.at(-1).realtimeInput.text,/用来电者当前的语言简短播报/u);
  bridge.close();
});

test('Gemini tool receipt carries the actual caller language with a Chinese result',async () => {
  const {bridge,ws} = await fixture();
  const text = 'What did we call the imaginary lighthouse?';
  ws.receive({serverContent:{inputTranscription:{text,languageCode:'en-US',finished:true}}});
  ws.receive({toolCall:{functionCalls:[{id:'memo',name:'memory_search',args:{query:'imaginary lighthouse'}}]}});
  const result = {result:'没有匹配的结果。'};
  bridge.submitToolResult('memo',result);
  const {response} = ws.sent.at(-1).toolResponse.functionResponses[0];
  assert.equal(response.result,result.result);
  assert.equal(response.voiceReply.callerUtterance,text);
  assert.equal(response.voiceReply.languageCode,'en-US');
  assert.match(response.voiceReply.instruction,/Reply aloud in the language/u);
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
  assert.match(sameVoice.ws.sent.at(-1).realtimeInput.text,/重新连上/u);
  sameVoice.bridge.close();
  const anotherVoice = await fixture({}, {resume,voice:'Sulafat'});
  assert.deepEqual(anotherVoice.ws.sent[0].setup.sessionResumption,{});
  anotherVoice.bridge.close();
});

test('Gemini manually brackets an admitted voice activity to interrupt natively',async()=>{
 const f=await fixture({judgedBargeIn:true,manualVoiceActivity:true});
 const {ws,bridge}=f;
 assert.deepEqual(ws.sent[0].setup.realtimeInputConfig.automaticActivityDetection,{disabled:true});
 assert.equal(ws.sent[0].setup.realtimeInputConfig.activityHandling,'START_OF_ACTIVITY_INTERRUPTS');
 bridge.sendAudio(Buffer.alloc(960));
 assert.equal(ws.sent.length,1);
 assert(bridge.startVoiceActivity());
 bridge.sendAudio(Buffer.alloc(960));
 bridge.endVoiceActivity();
 bridge.sendAudio(Buffer.alloc(960));
 assert.deepEqual(ws.sent.slice(1).map(m=>Object.keys(m.realtimeInput)[0]),['activityStart','audio','activityEnd']);
 bridge.close();
});

test('Gemini redial carries the playback checkpoint even when the server accepts its resume handle',async()=>{
 const first=await fixture();
 first.ws.receive({sessionResumptionUpdate:{resumable:true,newHandle:'fixture-handle'}});
 first.ws.receive({serverContent:{outputTranscription:{text:'先说明发条如何储存能量。还没讲到齿轮。'}}});
 const resume=first.bridge.lastWords({position:{playedMs:400,totalMs:1700,remainingMs:1300},lastCallerTurn:'说说机械表'});
 first.bridge.close();
 const next=await fixture({}, {resume});
 next.bridge.triggerGreeting('编造的拨号招呼');
 const message=next.ws.sent.at(-1).realtimeInput.text;
 assert.match(message,/发条如何储存能量/u);
 assert.match(message,/"playedMs":400/u);
 assert.match(message,/说说机械表/u);
 next.bridge.close();
});

test('a delegated result keeps the request language when supplied in another language',async () => {
  const {bridge,ws} = await fixture();
  const text='Can you sketch a classroom itinerary?';
  ws.receive({serverContent:{inputTranscription:{text,languageCode:'en-US',finished:true}}});
  ws.receive({toolCall:{functionCalls:[{id:'trip',name:'delegate_to_v',args:{question:text}}]}});
  bridge.beginBackgroundTool('trip');
  bridge.completeBackgroundTool('trip',{result:'完整中文报告'},{spokenText:'先去天文馆。'});
  const delivery=JSON.parse(ws.sent.at(-1).realtimeInput.text);
  assert.equal(delivery.callerUtterance,text);
  assert.equal(delivery.languageCode,'en-US');
  assert.equal(delivery.result,'先去天文馆。');
  assert(!ws.sent.some(message=>message.clientContent?.turns?.some(turn=>JSON.stringify(turn).includes('完整中文报告'))));
  bridge.close();
});

test('Gemini handles background control quietly and speaks a grounded receipt in the caller language',async () => {
  const {bridge,ws}=await fixture();
  const caller='Please add a break to the classroom trip.';
  ws.receive({serverContent:{inputTranscription:{text:caller,languageCode:'en-US',finished:true}}});
  ws.receive({toolCall:{functionCalls:[{id:'control',name:'openclaw_agent_control',args:{mode:'followup'}}]}});
  bridge.submitToolResult('control',{active:false,reason:'no_active_run'});
  assert.equal(ws.sent.at(-2).toolResponse.functionResponses[0].scheduling,'SILENT');
  const context=JSON.parse(ws.sent.at(-1).realtimeInput.text);
  assert.equal(context.callerUtterance,caller);
  assert.equal(JSON.parse(context.result).reason,'no_active_run');
  bridge.close();
});

test('a recognized turn after a cut carries the caller words and the playback checkpoint once',async () => {
  const rows=[];
  const {bridge,ws}=await fixture({onTranscript:(...args)=>rows.push(args)});
  const checkpoint={question:'How are clouds formed?',said:'Warm air rises.',ahead:'Water vapour cools.'};
  assert.equal(bridge.continueFromCut(checkpoint,'Please go on.','cut-fixture'),true);
  const {callerUtterance,interruptedExplanation}=JSON.parse(ws.sent.at(-1).realtimeInput.text);
  assert.equal(callerUtterance,'Please go on.');
  assert.deepEqual(interruptedExplanation,checkpoint);
  assert.deepEqual(rows,[['user','Please go on.',true,undefined,{turnId:'cut-fixture'}]]);
  bridge.close();
});

test('late transcription of retired speech cannot start a second reply after a cut',async () => {
  const rows=[], audio=[];
  const {bridge,ws}=await fixture({
    isStaleCutTranscript:()=>true,
    onTranscript:(...args)=>rows.push(args),onAudio:(...args)=>audio.push(args),
  });
  const sound={inlineData:{mimeType:'audio/pcm;rate=24000',data:'AQIDBA=='}};
  ws.receive({serverContent:{inputTranscription:{text:'An abandoned lecture from the earlier assistant turn.',finished:true},
    modelTurn:{parts:[sound]},outputTranscription:{text:'Echo response'}}});
  assert.equal(audio.length,0);
  assert.equal(rows.length,0);
  const count=ws.sent.length;
  bridge.continueFromCut({said:'Warm air rises.'},'Go on.','fixture-cut');
  assert.equal(ws.sent.length,count);
  ws.receive({serverContent:{turnComplete:true}});
  assert.equal(JSON.parse(ws.sent.at(-1).realtimeInput.text).callerUtterance,'Go on.');
  assert.equal(rows.length,1);
  bridge.close();
});
