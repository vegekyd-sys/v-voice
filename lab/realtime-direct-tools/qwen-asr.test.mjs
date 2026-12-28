import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as tick} from 'node:timers/promises';
import {LIVE_TRANSLATE} from './qwen-live-transcript.mjs';
import {LiveCall} from './qwen-live-session.mjs';
import {QWEN_STREAMING, QwenAsrStream, qwenUtterance, ultraAsrFromEnv} from './qwen-asr.mjs';
import {UltraVoiceBridge} from './ultra-voice-provider.mjs';
import {recognitionClock} from './ultra-room.mjs';

const workspace = {host:'ws-fixture.ap-southeast-1.maas.aliyuncs.com', apiKey:'private-fixture-only'};
const sample = (id, text, begin, end, final=false) => ({
  sentence_id:id, begin_time:begin, end_time:final ? end : null, sentence_end:final,
  text, words:[{text, begin_time:begin, end_time:end, fixed:true, speaker_id:null}],
});

function harness(extra={}) {
  const socket = new EventEmitter();
  const sent = [], events = [], errors = [], updates = [];
  let connection;
  socket.send = data => sent.push(typeof data === 'string' ? JSON.parse(data) : Buffer.from(data));
  socket.close = () => {socket.closed = true; socket.emit('close');};
  const stream = new QwenAsrStream({...workspace, hotwords:['V Voice'],
    createWebSocket:(url,opts) => {connection={url,opts};return socket;},
    onResult:e => events.push(...e.body.result.utterances),
    onClose:() => updates.push('closed'), onWithdraw:() => updates.push('withdrawn'),
    onError:e => errors.push(e.message), ...extra});
  const receive = (event, sentence, header={}, usage) => socket.emit('message', Buffer.from(JSON.stringify({
    header:{task_id:sent[0]?.header.task_id, event, ...header}, payload:{output:{sentence},usage},
  })));
  const say = row => receive('result-generated', row);
  const start = async () => {
    const ready=stream.connect();
    socket.emit('open');
    receive('task-started');
    await ready;
  };
  return {socket,stream,sent,receive,say,start,errors,events,updates,connection:()=>connection};
}

test('Ultra remains Volc by default, explicit Qwen is server-side only, never a silent fallback', async t => {
  assert.equal(await ultraAsrFromEnv({}),null);
  const base={VOLCENGINE_ASR_API_KEY:'old'};
  assert.deepEqual(await ultraAsrFromEnv(base),{asrKey:'old'});
  assert.equal(await ultraAsrFromEnv({...base,VOICE_ULTRA_ASR:'qwen3-asr-flash-realtime'}),null);
  const dir=await mkdtemp(join(tmpdir(),'voice-asr-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const path=join(dir,'fixture');
  const env={VOICE_ULTRA_ASR:QWEN_STREAMING,VOICE_QWEN_ASR_CONFIG:path};
  assert.equal(await ultraAsrFromEnv({...base,...env}),null);
  for (const cfg of ['bad JSON',{}, {...workspace,apiKey:'invalid\nvalue!'},
    {...workspace,host:workspace.host+'.example.org'}, {...workspace,host:'other@'+workspace.host}]) {
    await writeFile(path,typeof cfg==='string'?cfg:JSON.stringify(cfg));
    assert.equal(await ultraAsrFromEnv({...base,...env}),null);
  }
  await writeFile(path,JSON.stringify(workspace));
  const selected=await ultraAsrFromEnv(env);
  assert.equal(JSON.stringify(selected),'{}');
  assert(selected.createAsr({}) instanceof QwenAsrStream);
  assert.notEqual(selected.createAsr({}).task,selected.createAsr({}).task);
  assert.equal(selected.createAsr({}).estimateLanguage,undefined);
  const live=await ultraAsrFromEnv({...env,VOICE_ULTRA_ASR:LIVE_TRANSLATE});
  const {estimateLanguage}=live.createAsr({});
  assert.equal(estimateLanguage('Hello! How are you today?'),'en');
  assert.equal(estimateLanguage('Bonjour, comment allez-vous ?'),'fr');
  assert.equal(estimateLanguage('明日は何時に会いますか？'),'ja');
  assert.equal(estimateLanguage('안녕하세요. 오늘 기분이 어때요?'),'ko');
  for (const text of ['上海闲话侬会讲伐？','普通话','OK','NBA','[lang:es]','x'.repeat(2049)])
    assert.equal(estimateLanguage(text),undefined);
});

test('a live timing witness is call-local, gated and never a prerequisite for Qwen', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'voice-witness-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const path=join(dir,'fixture');
  await writeFile(path,JSON.stringify(workspace));
  const live={VOICE_ULTRA_ASR:LIVE_TRANSLATE,VOICE_QWEN_ASR_CONFIG:path};
  const enabled={...live,VOICE_ULTRA_WORD_TIMING:'volc',VOICE_ULTRA_CONTEXTUAL_LISTENING:'1',
    VOICE_ULTRA_PRESERVE_MIX:'1',VOLCENGINE_ASR_API_KEY:workspace.apiKey};
  const options={speechEvidence:{}};
  const selected=await ultraAsrFromEnv(enabled);
  assert.equal(selected.timing,true);
  assert.equal(selected.pairedVoiceProbe,undefined);
  assert.equal((await ultraAsrFromEnv({...enabled,VOICE_ULTRA_GUARD_ENROLLMENT:'1'})).pairedVoiceProbe,true);
  assert.equal((await ultraAsrFromEnv({...enabled,VOICE_ULTRA_GUARD_ENROLLMENT:'1',
    VOICE_ULTRA_CONTEXTUAL_LISTENING:'0'})).pairedVoiceProbe,undefined);
  assert.equal(selected.createAsr({}).wordSnapshot,undefined);
  const a=selected.createAsr(options),b=selected.createAsr(options);
  assert.equal(typeof a.wordSnapshot,'function');
  assert.equal(typeof a.followingSpeech,'function');
  assert.notEqual(a.timingStats,b.timingStats);
  assert.equal(a.contextualListening,true);
  assert.equal(a.preserveMix,true);
  assert.equal(a.model,LIVE_TRANSLATE);
  assert.equal(a.timingStats.ready,0);
  a.close(); b.close();
  for (const opts of [live,{...enabled,VOLCENGINE_ASR_API_KEY:undefined},
      {...enabled,VOICE_ULTRA_ASR:QWEN_STREAMING},{...enabled,VOICE_ULTRA_WORD_TIMING:'off'}]) {
    const sel=await ultraAsrFromEnv(opts);
    assert.equal(sel.timing,undefined);
    const base=sel.createAsr(options);
    assert.equal(base.wordSnapshot,undefined);
    if (opts===live || opts.VOICE_ULTRA_ASR!==LIVE_TRANSLATE) {
      assert.equal(base.contextualListening,undefined);
      assert.equal(base.preserveMix,undefined);
    }
    base.close();
  }
});

test('exact 3.1 streaming model on Singapore Workspace, no language lock, wait for task-started', async () => {
  const h=harness(), s=h.stream;
  const ready=s.connect();
  assert.equal(ready,s.connect());
  h.socket.emit('open');
  const {url,opts}=h.connection();
  assert.equal(url,'wss://'+workspace.host+'/api-ws/v1/inference');
  assert.equal(opts.followRedirects,false);
  assert.equal(opts.headers.Authorization,'Bearer '+workspace.apiKey);
  const {header,payload}=h.sent[0];
  assert.equal(header.action,'run-task');
  assert.match(header.task_id,/^[0-9a-f-]{36}$/);
  assert.equal(header.streaming,'duplex');
  assert.equal(payload.model,'qwen-audio-3.1-asr-flash-streaming');
  assert.deepEqual(payload.parameters,{format:'pcm',sample_rate:16000,max_sentence_silence:400,
    keep_dialect:true,vad_model:'far_field_meeting_16k',heartbeat:true,vocabulary:{'V Voice':3}});
  assert.deepEqual(payload.input,{});
  assert(!JSON.stringify(payload).includes(workspace.apiKey));
  h.receive('task-started',null,{task_id:'old'});
  s.append(Buffer.alloc(3200));
  assert.equal(h.sent.length,1);
  h.receive('task-started');
  await ready;
  const chunks=[Buffer.alloc(510,1),Buffer.alloc(640,2),Buffer.alloc(640*2,3),Buffer.alloc(64,4)];
  for(const b of chunks)s.append(b);
  s.finish();s.finish();s.append(Buffer.alloc(10000));
  assert.deepEqual(Buffer.concat(h.sent.filter(Buffer.isBuffer)),Buffer.concat(chunks));
  assert.deepEqual(h.sent.at(-1),{header:{...header,action:'finish-task'},payload:{input:{}}});
  h.say(sample(1,'Salut',0,320,true));
  h.receive('task-finished');
  assert.equal(h.events.length,1);
  assert.deepEqual(h.updates,['closed']);
  assert.equal(h.socket.closed,true);
  assert.deepEqual(h.errors,[]);
});

test('hangup retires the live task once, drops the pending mic frame and only reports cumulative numeric usage',async()=>{
  const log=[],h=harness({onDiagnostic:e=>log.push(e)});
  h.socket.readyState=1;
  await h.start();
  h.receive('result-generated',sample(1,'Salut',0,220,true),{}, {input_tokens:23,output_tokens:5,duration:2,private:workspace.apiKey});
  h.receive('result-generated',sample(2,'Oui',420,770,true),{}, {input_tokens:35,output_tokens:8,duration:3});
  h.receive('result-generated',sample(3,'ok',800,990,true),{}, {input_tokens:-2,output_tokens:8,duration:4});
  h.stream.append(Buffer.alloc(148));
  h.stream.close();h.stream.close();
  h.receive('result-generated',sample(4,'late',1000,1220,true),{}, {input_tokens:40,output_tokens:9,duration:5});
  assert.deepEqual(h.sent.map(x=>x.header.action),['run-task','finish-task']);
  assert.equal(h.events.length,3);
  assert.deepEqual(h.updates,[]);
  assert.deepEqual(log,[
    {stage:'ultra-asr-qwen',kind:'started',model:QWEN_STREAMING},
    {stage:'ultra-asr-qwen',kind:'usage',inputTokens:23,outputTokens:5,seconds:2},
    {stage:'ultra-asr-qwen',kind:'usage',inputTokens:35,outputTokens:8,seconds:3},
  ]);
});

test('word stability, heartbeat, corrections, stash and duplicate finals cannot create extra turns', async () => {
  const h=harness();await h.start();
  h.say({sentence_id:0,heartbeat:true});
  h.say({...sample(1,'',0,100),sentence_begin:true});
  h.say(sample(1,'取问',0,400));
  h.say(sample(1,'Tu veux',240,660));
  h.say({...sample(1,'Tu veux ?',240,720,true),stash:sample(2,'non',720,880)});
  h.say(sample(1,'wrong duplicate',240,750,true));
  h.say(sample(1,'late',240,790));
  h.say(sample(2,'おはよう',850,1250,true));
  h.say(sample(3,'안녕하세요',1300,1700,true));
  h.stream.close();
  h.say(sample(4,'late',1700,2000,true));
  assert.deepEqual(h.events.map(e=>[e.text,e.definite,e.end_time]),[
    ['取问',false,400],['Tu veux',false,660],['Tu veux ?',true,720],
    ['おはよう',true,1250],['안녕하세요',true,1700],
  ]);
  assert.equal(h.events[0].words[0].fixed,true);
  assert.equal(h.events[0].additions.source,'stream');
  assert(h.events.every(e=>!('speaker_id' in e.additions)&&!('speaker_id' in e)));
});

test('partial times follow aligned words, final and words restore to the same room clock', () => {
  const clock=recognitionClock();
  clock.pause(1000,640);
  const utterance=qwenUtterance(sample(2,' 大壶春',1740,2140));
  const [u]=clock.restore([utterance],1000);
  assert.equal(u.start_time,1100);
  assert.equal(u.end_time,1500);
  assert.equal(u.words[0].start_time,1100);
  assert.equal(u.words[0].end_time,1500);
  assert.equal(u.text,'大壶春');
  assert.equal(qwenUtterance({text:'a',begin_time:40,end_time:null,words:[]}),undefined);
  assert.equal(qwenUtterance(sample(1,'a',100,80)),undefined);
});

test('an empty final can withdraw a draft once, never another sentence',async()=>{
  const h=harness();await h.start();
  h.say(sample(1,'',0,120,true));
  h.say(sample(2,'Hello',200,360));
  h.say(sample(2,'',200,480,true));
  h.say(sample(2,'',200,480,true));
  h.say(sample(3,'Hello!',500,750,true));
  assert.deepEqual(h.updates,['withdrawn']);
  assert.equal(h.events.length,2);
  h.stream.close();
});

test('disconnect before ready, timeout, task rejection and late close settle once without leaking headers',async()=>{
  for(const action of ['close','timeout','reject','cancel']){
    const h=harness({setupTimeoutMs:15});
    const pending=h.stream.connect();
    h.socket.emit('open');
    if(action==='close')h.socket.emit('close');
    if(action==='reject')h.receive('task-failed',null,{error_message:workspace.apiKey});
    if(action==='cancel')h.stream.close();
    await assert.rejects(pending,e=>e.message.startsWith('Qwen ASR')&&!e.message.includes(workspace.apiKey));
    assert.deepEqual(h.errors,[]);
    assert.deepEqual(h.updates,[]);
  }
  for(const action of ['ws','rejected','invalid','backlog','close']){
    const h=harness();await h.start();
    if(action==='ws')h.socket.emit('error',Error(workspace.apiKey));
    if(action==='rejected')h.receive('task-failed',null,{error_message:workspace.apiKey});
    if(action==='invalid')h.socket.emit('message',Buffer.from(workspace.apiKey));
    if(action==='backlog'){h.socket.bufferedAmount=300000;h.stream.append(Buffer.alloc(1500));}
    if(action==='close')h.socket.emit('close');
    h.socket.emit('close');h.stream.close();
    assert.equal(h.errors.length+h.updates.length,1);
    assert(!JSON.stringify(h.errors).includes(workspace.apiKey));
  }
});

test('one Ultra session can revise French, withdraw a draft and switch to Japanese without speaking the preview',async t=>{
  const captions=[], input=[], user=[], audio=[], calls=[], requests=[], trackers=[];
  let wire, connections=0;
  const bridge=new UltraVoiceBridge({
    inputSampleRate:16000,wordless:'off',instructions:'fixture',
    tools:[{type:'function',name:'web_search',parameters:{type:'object'}}],
    onInputCaption:text=>captions.push(text),onInputSpeech:(yes,meta)=>input.push([yes,meta?.recognized]),
    onTranscript:(role,text,final)=>{if(role==='user'&&final)user.push(text);},
    onAudio:pcm=>audio.push(pcm),onToolCall:call=>calls.push(call),isPlaybackEcho:()=>false,
  },{
    chat:async function*({messages}){
      const last=messages.findLast(m=>m.role==='user')?.content;
      requests.push(last);
      if (last==='withdraw') yield {type:'tools',calls:[{id:'preview',name:'web_search',arguments:'{}'}]};
      else yield {type:'text',text:'Bonjour.'};
    },
    speak:async(text,{onPcm})=>onPcm(Buffer.from(text)),
    speculateMs:5,roomSpeculateMs:5,
    room:()=>{const tracker={push(){},overlaps:()=>[],close(){tracker.closed=true;}};trackers.push(tracker);return tracker;},
    createAsr:options=>{
      connections++;
      assert.equal(options.speakerInfo,true);
      wire=harness(options);return wire.stream;
    },
  });
  t.after(()=>bridge.close());
  const ready=bridge.connect();
  wire.socket.emit('open');wire.receive('task-started');await ready;
  bridge.sendAudio(Buffer.alloc(32000));
  wire.say(sample(1,'withdraw',0,240));
  await tick(35);
  wire.say(sample(1,'',0,440,true));
  await tick();
  assert.deepEqual(input,[[true,undefined],[false,false]]);
  assert.equal(captions.at(-1),'');
  assert.equal(audio.length+calls.length+user.length,0);
  wire.say(sample(2,'取问',500,700));
  wire.say(sample(2,'Tu veux',500,830));
  assert.deepEqual(captions.slice(-2),['取问','Tu veux']);
  wire.say(sample(2,'Tu veux ?',500,980,true));
  wire.say(sample(2,'Tu veux ?',500,980,true));
  await tick(20);
  bridge.sendAudio(Buffer.alloc(32000));
  wire.say(sample(3,'こんにちは',1050,1480,true));
  await tick(20);
  assert.equal(connections,1);
  assert.equal(trackers.length,1);
  assert.deepEqual(user,['Tu veux ?','こんにちは']);
  assert.equal(calls.length,0);
  assert.ok(requests.length>=1);
  assert.ok(audio.length>=1);
  bridge.close();
  assert.equal(trackers[0].closed,true);
  assert.equal(wire.socket.closed,true);
});

test('a D call retries one lost opening link on the same model, never a rejection or an established session',async t=>{
  for (const mode of ['reset','dropped','twice','cancel','ordinary','auth','configuration','unexpected','provider']) {
    const wires=[],notices=[];
    const call=new LiveCall(callbacks=>{
      const wire=live(callbacks);
      wires.push(wire);
      return wire.stream;
    },{speechEvidence:{at:()=>0},retryOpening:mode!=='ordinary',onDiagnostic:e=>notices.push(e)});
    t.after(()=>call.close());
    const ready=call.connect();
    assert.equal(ready,call.connect());
    const reset=w=>w.socket.emit('error',Object.assign(Error('do not log'),{code:'ECONNRESET'}));
    if(mode==='configuration')wires[0].send('session.created',{session:{model:LIVE_TRANSLATE}});
    if(mode==='dropped')wires[0].socket.emit('close',1006);
    else if(mode==='auth')wires[0].socket.emit('error',Error('Unexpected server response: 403'));
    else if(mode==='provider')wires[0].send('error',{message:'do not log'});
    else if(mode==='unexpected')wires[0].send('session.created',{session:{model:'other'}});
    else reset(wires[0]);
    if(mode==='cancel')call.close();
    if(['reset','dropped','twice'].includes(mode)){
      await Promise.resolve();
      assert.equal(wires.length,2);
      assert.equal(wires[0].socket.closed,true);
      assert.equal(wires[0].sent.length,0);
      assert.deepEqual(notices,[{stage:'ultra-asr-qwen',kind:'opening-retry',
        category: mode==='dropped'?'ws-1006':'transport'}]);
      if(mode==='twice'){
        reset(wires[1]);
        await assert.rejects(ready,/connection failed/);
      }else{
        await wires[1].start();
        assert.equal(await ready,call);
        assert.equal(wires[0].connection().url,wires[1].connection().url);
      }
      assert.equal(wires.length,2);
    }else{
      await assert.rejects(ready,/Qwen ASR/);
      assert.equal(wires.length,1,mode);
      const category={auth:'http-403',configuration:'transport',unexpected:'unexpected-model',provider:'rejected'}[mode];
      assert.deepEqual(notices,category?[{stage:'ultra-asr-qwen',kind:'opening-failed',category}]:[]);
    }
  }
});

test('only a transport close before session creation gets a second link, never policy, overload or hangup',async t=>{
  for (const code of [1000,1001,1005,1006,1011,1012,1002,1007,1008,1013,4001]) {
    for (const configured of [false,true]) {
      const wires=[], events=[];
      const call=new LiveCall(callbacks=>{
        const wire=live(callbacks);
        wires.push(wire);
        return wire.stream;
      },{speechEvidence:{at:()=>0},retryOpening:true,onDiagnostic:e=>events.push(e)});
      t.after(()=>call.close());
      const ready=call.connect();
      if (configured) wires[0].send('session.created',{session:{model:LIVE_TRANSLATE}});
      wires[0].socket.emit('close',code,Buffer.from('Requests rate limit exceeded PRIVATE-CLOSE-REASON'));
      const retry=!configured && [1000,1001,1005,1006,1011,1012].includes(code);
      if (retry) {
        await Promise.resolve();
        assert.equal(wires[0].sent.length,0);
        await wires[1].start();
        assert.equal(await ready,call);
      } else await assert.rejects(ready,/closed before setup/);
      assert.equal(wires.length,retry?2:1);
      assert.equal(events[0].kind,retry?'opening-retry':'opening-failed');
      assert.equal(events[0].category,(configured?'setup-ws-':'ws-')+(code>=4000?'other':code===1007?'1007-quota':code));
      assert(!JSON.stringify(events).includes('PRIVATE'));
    }
  }
});

function live(options={}) {
  const x=harness({...options,model:LIVE_TRANSLATE});
  const send=(type,data={})=>x.socket.emit('message',Buffer.from(JSON.stringify({type,...data})));
  const start=async()=>{
    const ready=x.stream.connect();
    x.socket.emit('open');
    assert.equal(x.sent.length,0);
    send('session.created',{session:{model:LIVE_TRANSLATE}});
    const settings=x.sent[0].session;
    assert.deepEqual(settings.output_modalities,['text']);
    assert.equal(settings.audio.input.format.sample_rate,16000);
    assert.deepEqual(settings.audio.input.turn_detection,{type:'speaker_detection',threshold:.5});
    send('session.updated',{session:{model:LIVE_TRANSLATE,...settings}});
    await ready;
  };
  const begin=(item_id,audio_start_ms,speaker_id)=>send('input_audio_buffer.speech_started',{item_id,audio_start_ms,speaker_id});
  const end=(item_id,audio_end_ms)=>send('input_audio_buffer.speech_stopped',{item_id,audio_end_ms});
  const delta=(item_id,delta,event_id)=>send('conversation.item.input_audio_transcription.delta',{item_id,delta,event_id});
  const done=(item_id,transcript)=>send('conversation.item.input_audio_transcription.completed',{item_id,transcript});
  return {...x,send,start,begin,end,delta,done};
}

test('3.8 negotiates text-only SG realtime, streams one PCM source and ignores translations',async()=>{
  const diagnostics=[];
  const x=live({onDiagnostic:e=>diagnostics.push(e)});
  await x.start();
  assert.equal(x.connection().url,'wss://'+workspace.host+'/api-ws/v1/realtime?model='+LIVE_TRANSLATE);
  assert.equal(x.connection().opts.followRedirects,false);
  assert.deepEqual(diagnostics,[{stage:'ultra-asr-qwen',kind:'started',model:LIVE_TRANSLATE}]);
  const pcm=Buffer.alloc(32002,3);
  x.stream.append(pcm.subarray(0,600));
  x.stream.append(pcm.subarray(600));
  x.begin('a',120,2);
  x.send('response.text.delta',{item_id:'a',delta:'English translation'});
  x.send('conversation.item.created',{previous_item_id:'a',item:{id:'translation'}});
  x.delta('translation','ignored');
  x.delta('a','bon','token-a');
  x.delta('a','bon','token-a');
  x.delta('a','jour ');
  x.end('a',840);
  x.done('a','Bonjour !');
  x.done('a','Duplicate');
  x.send('response.done',{response:{usage:{input_tokens:13,output_tokens:8}}});
  assert.deepEqual(diagnostics.at(-1),{stage:'ultra-asr-qwen',kind:'usage',inputTokens:13,outputTokens:8,seconds:1});
  assert.deepEqual(x.events.map(r=>r.text),['bon','bonjour','Bonjour !']);
  assert.equal(x.events[0].additions.speaker_id,2);
  assert.equal(x.events[0].words,undefined);
  assert.deepEqual(x.events.at(-1),{definite:true,text:'Bonjour !',start_time:120,end_time:840,
    additions:{source:'livetranslate',speaker_id:2}});
  x.stream.finish();
  assert.deepEqual(Buffer.concat(x.sent.filter(e=>e.type==='input_audio_buffer.append').map(e=>Buffer.from(e.audio,'base64'))),pcm);
  assert.equal(x.sent.at(-1).type,'session.finish');
  x.send('session.finished');
  assert.deepEqual(x.updates,['closed']);
  assert.deepEqual(x.errors,[]);
});

test('3.8 holds adjacent items in source order, including empty finals and reordered endpoints',async()=>{
  const x=live();await x.start();x.stream.append(Buffer.alloc(32000*4));
  x.begin('a',0,1);x.delta('a','侬');
  x.begin('b',1200,4);x.delta('b','こんにちは');
  x.end('b',1920);x.done('b','こんにちは。');
  x.done('a','侬好呀。');
  assert.deepEqual(x.events.map(e=>e.text),['侬']);
  x.end('a',1200);
  x.begin('c',2000,1);x.delta('c','stale');x.end('c',2900);x.done('c','');
  x.begin('d',3000,'unsafe');x.end('d',3900);x.done('d','안녕하세요.');
  assert.deepEqual(x.events.filter(e=>e.definite).map(e=>[e.text,e.additions.speaker_id]),
    [['侬好呀。',1],['こんにちは。',4],['안녕하세요.',undefined]]);
  assert.deepEqual(x.updates,['withdrawn']);
  x.stream.close();
  x.delta('d','late');
  assert.equal(x.events.length,5);
});

test('a diarized input can begin with a bystander, and only Ultra chooses whether to answer',async t=>{
  const audio=[],contexts=[];
  let wire;
  const bridge=new UltraVoiceBridge({tools:[],inputSampleRate:16000,wordless:'off',
    onAudio:b=>audio.push(b.toString())},{
    room:()=>({push(){},close(){},overlaps:()=>[]}),speculateMs:0,
    createAsr:options=>{wire=live(options);return wire.stream;},
    chat:async function*({messages}){
      contexts.push(messages);
      yield {type:'text',text:contexts.length===1?'-':'Bonjour !'};
    },speak:async(text,{onPcm})=>onPcm(Buffer.from(text)),
  });
  t.after(()=>bridge.close());
  const ready=bridge.connect();
  await wire.start();
  await ready;
  bridge.sendAudio(Buffer.alloc(32000*3));
  wire.begin('a',120,1);wire.end('a',1300);wire.done('a','旁白。');
  await tick(80);
  assert.deepEqual(audio,[]);
  assert.match(contexts[0].at(-1).content,/免提现场/);
  wire.begin('b',1600,1);wire.end('b',2600);wire.done('b','Bonjour !');
  await tick(80);
  assert.match(contexts[1].at(-1).content,/Bonjour/);
  assert.match(audio.join(''),/Bonjour/);
});

test('camera handback retires queued and late camera speech without losing the first new turn',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const mode of ['frame','voiced','suffix','delayed','mixed','no-evidence']) {
    const turns=[],contexts=[];
    let wire;
    const bridge=new UltraVoiceBridge({
      tools:[],inputSampleRate:16000,wordless:mode==='no-evidence'?'off':'drop',
      onTranscript:(role,text,final)=>{if (role==='user' && final) turns.push(text);},
    },{
      room:()=>({push(){},close(){},overlaps:()=>[]}),
      speculateMs:0,createAsr:o=>{wire=live(o);return wire.stream;},
      chat:async function*({messages}){contexts.push(messages);yield {type:'text',text:'-'};},
      speak:async()=>{},
    });
    const ready=bridge.connect();await wire.start();await ready;
    const voice=Buffer.alloc(2400*32);
    for (let i=0;i<voice.length/2;i++) voice.writeInt16LE(9200*Math.sin(i*Math.PI/45),i*2);
    try {
      bridge.hold(true);
      bridge.sendAudio(voice);
      bridge.sendAudio(mode==='voiced'?voice.subarray(0,620*32):Buffer.alloc(620*32));
      if (mode!=='delayed') {
        wire.begin('a',150,1);wire.end('a',2050);wire.done('a','Camera question');
        if (mode==='suffix') {wire.begin('b',2050,1);wire.delta('b','unfinished');}
      }
      bridge.hold(false);
      if (mode==='delayed') {
        wire.begin('a',150,1);wire.end('a',2050);wire.done('a','Camera question');
      }
      if (mode==='suffix') {wire.end('b',2800);wire.done('b','Camera tail');}
      if (mode==='mixed') {wire.begin('b',2600,2);wire.end('b',3100);wire.done('b','Mixed ownership');}
      t.mock.timers.tick(4000);
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(turns,[],mode);
      assert.equal(contexts.length,0,mode);
      bridge.sendAudio(voice);
      wire.begin('c',3020,1);wire.end('c',5070);wire.done('c','New question');
      t.mock.timers.tick(450);
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(turns,['New question'],mode);
      assert.equal(contexts.length,1,mode);
    } finally {bridge.close();}
  }
});

test('3.8 keeps adjacent speakers together, preserves equal endings and ignores redelivered items',async()=>{
  const packets=[];
  const x=live({onResult:({body})=>packets.push(body.result.utterances)});
  await x.start();
  x.stream.append(Buffer.alloc(32000*5));
  x.begin('a',80,1);x.end('a',800);x.done('a','Bonjour.');
  x.begin('b',800,2);x.end('b',1800);x.done('b','Un café.');
  assert.equal(packets.length,0);
  x.begin('c',1400,3);x.end('c',1800);x.done('c','Et vous ?');
  assert.equal(packets.length,1);
  assert.deepEqual(packets[0].map(r=>[r.text,r.additions.speaker_id,r.start_time,r.end_time]),
    [['Bonjour.',1,80,800],['Un café.',2,800,1800],['Et vous ?',3,1400,1800]]);
  x.begin('c',1400,3);x.end('c',2100);x.done('c','duplicate');
  x.begin('d',1700,1);x.end('d',4500);x.done('d','New ending');
  assert.equal(packets.length,2);
  assert.equal(packets.at(-1)[0].text,'New ending');
  x.stream.close();
});

test('a long voice cannot consume another speaker at an earlier or equal end, in either completion order',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const room of [true,false]) for (const end of [3550,4000])
    for (const order of ['outer','inner','late text','late start','continuous']) {
      const turns=[],contexts=[];
      let wire;
      const bridge=new UltraVoiceBridge({
        tools:[],inputSampleRate:16000,wordless:'drop',
        onTranscript:(role,text,final)=>{if(role==='user' && final) turns.push(text);},
      },{
        ...(room && {room:()=>({push(){},close(){},overlaps:()=>[]})}),
        speculateMs:0,createAsr:o=>{wire=live(o);return wire.stream;},
        chat:async function*({messages}){contexts.push(messages);yield {type:'text',text:'-'};},
        speak:async()=>{},
      });
      const ready=bridge.connect();await wire.start();await ready;
      const pcm=Buffer.alloc(5000*32);
      for (let i=0;i<pcm.length/2;i++) pcm.writeInt16LE(9200*Math.sin(i*Math.PI/45),i*2);
      bridge.sendAudio(pcm);
      // Exercise the mapped microphone clock as well as the direct one.
      const offset=room ? 320 : 0;
      if (room) bridge.asrClock.pause(2000,offset);
      try {
        wire.begin('A',0,1);
        const inner=()=>{wire.begin('B',2300+offset,2);wire.end('B',end+offset);};
        if (order!=='late start') inner();
        if (order==='continuous') {
          wire.delta('A','long');
          wire.done('B','Short reply.');
          t.mock.timers.tick(125);
          assert.deepEqual(turns,['Short reply.']);
          wire.end('A',4000+offset);wire.done('A','Long phrase.');
        } else {
          wire.end('A',4000+offset);
          if (order==='inner') wire.done('B','Short reply.');
          wire.done('A','Long phrase.');
          if (order==='late start') inner();
          if (order.startsWith('late')) t.mock.timers.tick(300);
          if (order!=='inner') wire.done('B','Short reply.');
        }
        wire.done('B','Duplicate');
        t.mock.timers.tick(3400);
        await new Promise(resolve=>setImmediate(resolve));
        const msg=JSON.stringify({room,end,order,turns});
        for (const text of ['Short reply.','Long phrase.'])
          assert.equal(turns.join('').split(text).length,2,msg);
        assert.equal(bridge.finalEnd,4000,msg);
        assert(contexts.some(messages=>messages.some(m=>m.role==='user' && m.content.includes('Short reply.'))),msg);
        if (order==='outer'||order==='inner') assert.equal(turns.length,1,msg);
        wire.begin('new-id',2300+offset,2);wire.end('new-id',end+offset);wire.done('new-id','Duplicate');
        t.mock.timers.tick(3400);
        assert(!turns.join('').includes('Duplicate'),msg);
      } finally {bridge.close();}
    }
});

test('redelivery under a new id inside the join window is unique per speaker and interval',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const [start,who,expected] of [[0,1,['Oui.']],[0,2,['Oui.','Oui.']],[1200,1,['Oui. Oui.']]]) {
    const x=live();await x.start();
    const vowel=Buffer.alloc(32000*2);
    for (let i=0;i<32000;i++) vowel.writeInt16LE(8000*Math.sin(2*Math.PI*170/16000*i),2*i);
    x.stream.append(vowel);
    x.begin('a',0,1);x.end('a',1200);x.done('a','Oui.');
    t.mock.timers.tick(80);
    assert.deepEqual(x.events,[]);
    x.begin('b',start,who);x.end('b',start+1200);x.done('b','Oui.');
    t.mock.timers.tick(500);
    assert.deepEqual(x.events.map(e=>e.text),expected);
    x.stream.close();
  }
});

test('3.8 waits for a late continuation only when speech already follows a short clause',async t=>{
  const x=live();await x.start();
  t.mock.timers.enable({apis:['setTimeout']});
  x.stream.append(Buffer.alloc(32000*2));
  const vowel=Buffer.alloc(32000);
  for (let i=0;i<16000;i++) vowel.writeInt16LE(8000*Math.sin(2*Math.PI*170/16000*i),2*i);
  x.stream.append(vowel);
  x.begin('a',0,1);x.end('a',2000);x.done('a','Combien ?');
  t.mock.timers.tick(320);
  assert.deepEqual(x.events,[]);
  x.begin('b',2000,1);
  x.stream.append(Buffer.alloc(32000*2));
  x.end('b',3200);x.done('b','En anglais.');
  assert.deepEqual(x.events.map(e=>e.text),['Combien ? En anglais.']);
  x.begin('c',3400,1);x.end('c',4200);x.done('c','Again.');
  t.mock.timers.tick(40);
  assert.equal(x.events.at(-1).text,'Again.');
  x.stream.append(vowel);
  x.begin('d',4600,1);x.end('d',5200);x.done('d','Once more.');
  t.mock.timers.tick(450);
  assert.equal(x.events.at(-1).text,'Once more.');
  x.stream.close();
});

test('3.8 a different speaker still talking cannot keep a completed question in the join queue',async t=>{
  const x=live();await x.start();x.stream.append(Buffer.alloc(32000*6));
  t.mock.timers.enable({apis:['setTimeout']});
  x.begin('a',20,1);x.end('a',1800);x.done('a','Le prochain ?');
  x.begin('b',1800,2);x.delta('b','別の話');
  assert.deepEqual(x.events,[]);
  t.mock.timers.tick(125);
  assert.deepEqual(x.events.map(r=>[r.text,r.definite,r.additions.speaker_id]),
    [['Le prochain ?',true,1],['別の話',false,2]]);
  x.end('b',5860);x.done('b','別の話です。');
  assert.equal(x.events.filter(r=>r.definite).length,2);
  x.stream.close();
});

test('3.8 never publishes a hanging suffix, paused microphone or stale draft as a second answer',async t=>{
  const x=live();await x.start();x.stream.append(Buffer.alloc(32000*6));
  t.mock.timers.enable({apis:['setTimeout']});
  x.begin('a',0,1);x.end('a',1200);x.done('a','First');
  x.begin('b',1200,1);x.delta('b','unfinished');
  assert.equal(x.events.length,0);
  t.mock.timers.tick(3201);
  assert.deepEqual(x.events.map(r=>[r.text,r.definite]),[['First',true],['unfinished',false]]);
  x.end('b',4800);x.done('b','Done.');
  x.begin('c',4900,1);x.end('c',5500);x.done('c','Cancelled');
  x.stream.close();
  t.mock.timers.tick(1000);
  assert.deepEqual(x.events.filter(e=>e.definite).map(e=>e.text),['First','Done.']);
});

test('3.8 coalesces continuous short segments with one label and never bridges a pause',async()=>{
  const x=live();await x.start();x.stream.append(Buffer.alloc(32000*5));
  x.begin('a',0,1);x.end('a',720);x.done('a','How');
  x.begin('b',720,1);x.end('b',2000);x.done('b','are you?');
  x.begin('c',2400,1);x.end('c',4000);x.done('c','Later.');
  x.stream.finish();x.send('session.finished');
  assert.deepEqual(x.events.filter(e=>e.definite).map(e=>[e.text,e.additions.speaker_id]),
    [['How are you?',1],['Later.',1]]);
});

test('3.8 does not accept an unsolicited session acknowledgement',async()=>{
  const x=live();const ready=x.stream.connect();
  x.socket.emit('open');
  x.send('session.updated',{session:{model:LIVE_TRANSLATE,output_modalities:['text'],
    audio:{input:{format:{sample_rate:16000,type:'pcm'},turn_detection:{type:'speaker_detection'}}}}});
  await assert.rejects(ready,/unexpected session/);
  assert.equal(x.sent.length,0);
});

test('3.8 never sends microphone audio before config and fails closed on mismatched or broken sessions',async()=>{
  const x=live();
  const promise=x.stream.connect();
  x.socket.emit('open');
  x.send('session.created',{session:{model:LIVE_TRANSLATE}});
  x.stream.append(Buffer.alloc(3200));
  x.send('session.updated',{session:{...x.sent[0].session,model:LIVE_TRANSLATE,output_modalities:['text','audio']}});
  await assert.rejects(promise,/unexpected session/);
  assert.equal(x.sent.length,1);
  const y=live();await y.start();
  y.send('error',{error:{message:'sensitive'}});
  assert.deepEqual(y.errors,['Qwen ASR session rejected']);
  assert.equal(y.socket.closed,true);
  const z=live();await z.start();
  z.begin('a',200,1);
  z.send('conversation.item.input_audio_transcription.failed',{item_id:'a',error:{message:'sensitive'}});
  assert.deepEqual(z.errors,['Qwen ASR invalid result']);
});

// Exercise the actual LiveTranslate transport with a deterministic microphone
// clock. Only a completed provider handshake can become the active consumer.
async function liveCall(t) {
  const sockets=[], events=[], notices=[], errors=[], chunks=[];
  let now=0, lastVoice=-Infinity;
  const call=new LiveCall(callbacks=>{
    const wire=live(callbacks);
    wire.socket.readyState=1;
    sockets.push(wire);
    return wire.stream;
  },{
    speechEvidence:{at:()=>now,between:(a,b)=>({frames:(b-a)/20,
      voicedMs:lastVoice>a && lastVoice<=b ? 20 : 0})},
    onResult:e=>events.push(...e.body.result.utterances),
    onError:e=>errors.push(e.message),onClose:()=>notices.push('closed'),
    onDiagnostic:e=>notices.push(e.kind),
  });
  t.after(()=>call.close());
  const ready=call.connect();
  await sockets[0].start();
  await ready;
  function push(ms,voiced=false,tail=0,vowel=false) {
    now+=ms;
    if (voiced) lastVoice=now;
    const pcm=Buffer.alloc(ms*32+tail,chunks.length+1);
    if (vowel) for (let i=0;i<ms*16;i++) pcm.writeInt16LE(9000*Math.sin(2*Math.PI*187*i/16000),i*2);
    chunks.push(pcm);
    call.append(pcm);
  }
  function checkAudio() {
    const actual=sockets.flatMap(w=>w.sent.filter(e=>e.type==='input_audio_buffer.append')
      .map(e=>Buffer.from(e.audio,'base64')));
    assert.deepEqual(Buffer.concat(actual),Buffer.concat(chunks));
    assert.deepEqual(errors,[]);
  }
  function phrase(w,id='a',start=100,end=4000) {
    w.begin(id,start,1);
    w.end(id,end);
    w.done(id,'原声');
  }
  return {call,sockets,events,notices,errors,push,phrase,checkAudio};
}

test('a focused quiet tail cannot erase a new syllable, span a clock gap or outlive fresh audio',async t=>{
  const {call,push}=await liveCall(t);
  push(1200);
  assert.equal(call.focusedQuiet(0),false);
  call.options.separating=()=>true;
  assert.equal(call.focusedQuiet(0),true);
  assert.equal(call.focusedQuiet(1000),false);
  const shifted=ms=>ms>=700 ? ms-200 : Math.min(ms,500);
  assert.equal(call.focusedQuiet(0,shifted),false);
  assert.equal(call.focusedQuiet(500,shifted),true);
  push(200,true,0,true);
  push(500);
  assert.equal(call.focusedQuiet(1150),false);
  assert.equal(call.focusedQuiet(1480),true);
  call.evidence.at=()=>3000;
  assert.equal(call.focusedQuiet(1480),false);
});

test('3.8 renews at rest with one PCM consumer, a continuous clock and distinct speaker namespaces',async t=>{
  const {call,sockets,events,notices,push,phrase,checkAudio}=await liveCall(t);
  const first=sockets[0];
  push(5000,true);
  phrase(first);
  push(6960);
  assert.equal(sockets.length,1);
  push(40,false,376);
  const second=sockets[1];
  push(100);
  assert.equal(second.sent.length,0);
  assert.ok(!first.socket.closed);
  await second.start();
  assert.equal(first.socket.closed,true);
  assert.equal(first.sent.at(-1).type,'session.finish');
  phrase(first,'stale',5000,10000);
  push(6000,true,22);
  second.begin('a',200,1);
  // The renewed socket begins after 12080 ms of provider audio.
  assert.equal(call.pendingAfter(12280),true);
  assert.equal(call.pendingAfter(12281),false);
  assert.equal(call.pendingAfter(12280,ms=>ms-640),false);
  assert.equal(call.pendingAfter(11640,ms=>ms-640),true);
  second.delta('a','日');
  second.end('a',4200);
  second.done('a','日本語');
  assert.equal(call.pendingAfter(11640,ms=>ms-640),false);
  assert.deepEqual(events.map(e=>[e.start_time,e.end_time,e.definite,e.additions.speaker_epoch]),[
    [100,4000,true,undefined],[12280,18080,false,1],[12280,16280,true,1]]);
  push(14000);
  await sockets[2].start();
  push(5000);
  phrase(sockets[2]);
  assert.equal(events.at(-1).start_time,32180);
  assert.equal(events.at(-1).additions.speaker_epoch,2);
  call.finish();
  sockets[2].send('session.finished');
  assert.deepEqual(notices,['started','renewed','renewed','closed']);
  checkAudio();
});

test('3.8 retires an uncovered second voice in order even when its start arrives after the switch',async t=>{
  for (const pause of [0,1280]) {
    const {call,sockets,push,events,notices,checkAudio}=await liveCall(t);
    const first=sockets[0];
    if (pause) push(pause);
    push(11800,true);
    first.begin('A',7800+pause,1);
    first.end('A',11800+pause);
    push(300);
    push(460,true,0,true);
    push(140);
    first.done('A','前一句。');
    push(600);
    await sockets[1].start();
    assert.equal(first.stream.state,'finishing');
    assert.equal(first.sent.at(-1).type,'session.finish');
    push(3600,true);
    sockets[1].begin('C',100,1);sockets[1].end('C',3400);sockets[1].done('C','后一句。');
    assert.deepEqual(events.map(r=>r.text),['前一句。']);
    first.begin('B',12100+pause,2);
    first.end('B',12560+pause);
    first.done('B','还有。');
    first.send('session.finished');
    assert.deepEqual(events.map(r=>r.text),['前一句。','还有。','后一句。']);
    assert.equal(events[1].end_time,12560+pause);
    assert.equal(events[2].start_time,13380+pause);
    assert.deepEqual(notices,['started','renewed']);
    call.finish();
    checkAudio();
  }
});

test('a retiring stream with unannounced speech cannot hold the next turn indefinitely',async t=>{
  const {sockets,push,events,notices,phrase}=await liveCall(t);
  const first=sockets[0];
  push(11800,true);
  push(480,true,0,true);
  phrase(first,'A',6800,11800);
  t.mock.timers.enable({apis:['setTimeout']});
  push(800);
  await sockets[1].start();
  assert.equal(first.stream.state,'finishing');
  push(4000);
  phrase(sockets[1],'B');
  assert.equal(events.length,1);
  t.mock.timers.tick(3601);
  assert.equal(first.socket.closed,true);
  assert.equal(events.length,2);
  assert.deepEqual(notices,['started','renewed','drain-failed']);
  first.begin('late',11800,1);
  first.end('late',12280);first.done('late','late');
  assert.equal(events.length,2);
});

test('a separation-only gap keeps one completed voice on its socket, but can flush two or an open mix',async t=>{
  for (const mode of ['one','open','two']) {
    const {call,sockets,push,phrase}=await liveCall(t);
    push(5200,true);
    phrase(sockets[0]);
    if (mode!=='one') {
      sockets[0].begin('another',4100,2);
      if (mode==='two') {
        sockets[0].end('another',4900);
        sockets[0].done('another','second');
      }
    }
    call.options.separating=()=>true;
    push(20,true);
    push(1400,true);
    assert.equal(sockets.length,mode==='one'?1:2,mode);
    if (mode==='one') {
      // The raw room clock saw more speech. Complete that turn first.
      phrase(sockets[0],'continued',4100,6300);
      const between=call.evidence.between;
      call.evidence.between=(...a)=>({...between(...a),peakDb:-75});
      push(1500);
      assert.equal(sockets.length,2);
    }
  }
});

test('3.8 can shed the old mix once, only in a real pause after isolation',async t=>{
  const {call,sockets,push,phrase,notices}=await liveCall(t);
  let focus=false;
  call.options.separating=()=>focus;
  push(5000,true);
  phrase(sockets[0]);
  focus=true;
  push(20,true);
  // The speaker-end hint must not count as 1.28 s of voice absence.
  call.append(Buffer.alloc(1280*32),{pauseMs:1280});
  push(1300,true);
  assert.equal(sockets.length,1);
  const sample=Buffer.alloc(1000*32);
  for(let i=0;i<16000;i++)sample.writeInt16LE(10000*Math.sin(i*Math.PI/40),i*2);
  call.append(sample);
  push(200,true);
  assert.equal(sockets.length,1);
  push(1000,true);
  assert.equal(sockets.length,2);
  await sockets[1].start();
  // The voiced sample on the old ASR clock still has no item. It must
  // complete on that socket, including the 1.28 s of endpoint padding.
  assert.equal(sockets[0].stream.state,'finishing');
  assert.equal(call.active,sockets[1].stream);
  phrase(sockets[0],'isolated',7600,8600);
  sockets[0].send('session.finished');
  assert.equal(sockets[0].socket.closed,true);
  assert.deepEqual(notices,['started','renewed']);
  push(5000,true);phrase(sockets[1]);
  push(2400,true);
  assert.equal(sockets.length,2);
  assert.equal(notices.filter(x=>x==='renewed').length,1);
  focus=false;
  push(2400,true);
  assert.equal(sockets.length,2);
});

test('3.8 can clear language context after a short complete turn and a sustained real silence',async t=>{
  const {call,sockets,notices,push,phrase,checkAudio}=await liveCall(t);
  const observe=call.evidence.between;
  let peakDb=-23;
  call.evidence.between=(a,b)=>({...observe(a,b),peakDb});
  push(4200,true);
  phrase(sockets[0]);
  push(1600);
  assert.equal(sockets.length,1); // Ongoing sound.
  peakDb=-75;
  push(20,true);
  phrase(sockets[0],'again',4090,5740);
  push(1380);
  assert.equal(sockets.length,1);
  push(20);
  assert.equal(sockets.length,2);
  await sockets[1].start();
  assert.deepEqual(notices,['started','renewed']);
  push(6000);
  assert.equal(sockets.length,2); // An unused socket cannot keep refreshing.
  call.finish();
  checkAudio();
});

test('3.8 keeps the live source during a partial, a resumed voice or a delayed onset',async t=>{
  const {call,sockets,notices,push,phrase,checkAudio}=await liveCall(t);
  const first=sockets[0];
  push(18000,true);
  phrase(first,'a',8000,15000);
  first.begin('b',15100,2);
  push(3000);
  assert.equal(sockets.length,1);
  first.end('b',19300);
  push(1000);
  assert.equal(sockets.length,1);
  first.done('b','A');
  push(40);
  assert.equal(sockets.length,2);
  push(120,true);
  assert.equal(sockets[1].socket.closed,true);
  // Even after quiet has returned, the first speaker's old final is
  // insufficient evidence that the new speaker's turn is complete.
  push(1800);
  assert.equal(sockets.length,2);
  phrase(first,'c',19900,23200);
  push(100);
  assert.equal(sockets.length,3);
  first.begin('d',23400,1);
  await sockets[2].start();
  assert.equal(sockets[2].socket.closed,true);
  assert.ok(!first.socket.closed);
  call.finish();
  assert.deepEqual(notices,['started']);
  checkAudio();
});

test('3.8 ignores a failed or abandoned handshake and backs off without losing audio',async t=>{
  for (const stop of ['finish','close']) {
    const {call,sockets,notices,push,phrase,checkAudio}=await liveCall(t);
    push(16000,true);
    phrase(sockets[0]);
    push(4100);
    sockets[1].socket.emit('error',Error('transient'));
    await tick(0);
    push(9900);
    assert.equal(sockets.length,2);
    push(100);
    assert.equal(sockets.length,3);
    call[stop]();
    assert.equal(sockets[2].socket.closed,true);
    await tick(0);
    assert.deepEqual(notices,['started','renewal-failed']);
    if (stop==='finish') checkAudio();
    else assert.equal(sockets[0].socket.closed,true);
  }
});

test('a quiet local endpoint can precede a late final without losing or reordering speech',async t=>{
  const {call,sockets,events,notices,push,phrase,checkAudio}=await liveCall(t);
  const first=sockets[0];
  push(8000,true);
  phrase(first);
  first.begin('old',7000,1);
  push(4100,true);
  const observe=call.evidence.between;
  let peakDb=-41;
  call.evidence.between=(a,b)=>({...observe(a,b),peakDb});
  push(1000);
  assert.equal(sockets.length,1); // Unvoiced sound alone is not a safe boundary.
  push(300,true);
  peakDb=-80;
  push(440,false,64);
  const second=sockets[1];
  await second.start();
  assert.equal(first.stream.state,'running'); // Handshake only.
  push(200);
  assert.equal(first.stream.state,'finishing');
  assert.equal(first.sent.at(-1).type,'session.finish');
  assert.ok(!first.socket.closed);
  push(5000,true);
  phrase(second,'new');
  assert.equal(events.length,1); // New text is queued behind the old final.
  first.end('old',13200);
  first.done('old','前一句');
  first.send('session.finished');
  assert.deepEqual(events.map(e=>[e.text,e.start_time,e.additions.speaker_epoch]),[
    ['原声',100,undefined],['前一句',7000,undefined],['原声',14140,1]]);
  assert.deepEqual(notices,['started','renewed']);
  call.finish();
  checkAudio();
});

test('a failed active connection cannot be discarded with old camera transcripts during drain',async t=>{
  for (const failure of ['error','close']) {
    const {call,sockets,push,notices,errors,phrase}=await liveCall(t);
    push(11800,true);
    push(760,true,0,true);
    phrase(sockets[0],'pre',7800,11800);
    push(760);
    await sockets[1].start();
    assert.equal(sockets[0].stream.state,'finishing');
    sockets[1].socket.emit(failure,Error('link lost'));
    call.discardInput();
    assert.equal(errors.length,failure==='error'?1:0);
    assert.equal(notices.filter(n=>n==='closed').length,failure==='close'?1:0);
    assert(sockets[0].socket.closed);
  }
});

test('camera handback also clears a retiring socket and the callbacks queued behind it',async t=>{
  const {call,sockets,events,push,phrase,notices}=await liveCall(t);
  const first=sockets[0];
  const observe=call.evidence.between;
  call.evidence.between=(a,b)=>({...observe(a,b),peakDb:-85});
  push(10000,true);phrase(first);
  first.begin('old',7000,2);
  push(4000);
  await sockets[1].start();
  const second=sockets[1];
  push(5000,true,320);
  phrase(second,'held');
  assert.equal(first.stream.state,'finishing');
  call.discardInput();
  first.end('old',12700);first.done('old','old');
  first.send('session.finished');
  phrase(second,'late',4150,5000);
  assert.equal(events.length,1);
  assert(first.socket.closed);
  push(4000,true);
  phrase(second,'next',5010,8800);
  assert.equal(events.length,2);
  assert.equal(events[1].start_time,19010);
  assert.deepEqual(notices,['started','renewed']);
});

test('a retiring 3.8 source cannot close the successor or leave a stale draft',async t=>{
  const {call,sockets,events,notices,push,phrase,checkAudio}=await liveCall(t);
  const first=sockets[0];
  call.options.onWithdraw=()=>notices.push('withdraw');
  const observe=call.evidence.between;
  call.evidence.between=(a,b)=>({...observe(a,b),peakDb:-85});
  push(10000,true);
  phrase(first);
  first.begin('draft',7000,2);
  first.delta('draft','临时');
  push(4000);
  await sockets[1].start();
  push(5000,true);
  phrase(sockets[1]);
  first.socket.emit('error',Error('old stream disconnected'));
  assert.deepEqual(notices,['started','renewed','withdraw','drain-failed']);
  assert.equal(events.at(-1).additions.speaker_epoch,1);
  call.finish();
  checkAudio();
});

test('remote finish renews the active recognizer without dropping pending bytes or reusing a speaker',async t=>{
  const {call,sockets,push,events,notices,phrase,checkAudio}=await liveCall(t);
  push(5000,true,256);
  phrase(sockets[0]);
  sockets[0].send('session.finished');
  assert.equal(sockets.length,2);
  assert.ok(sockets[0].socket.closed);
  push(240,true);
  assert.equal(sockets[1].sent.length,0);
  await sockets[1].start();
  push(4000,true);
  phrase(sockets[1]);
  call.finish();
  sockets[1].send('session.finished');
  assert.deepEqual(events.map(e=>[e.start_time,e.additions.speaker_epoch]),[[100,undefined],[5100,1]]);
  assert.deepEqual(notices,['started','started','recovered','closed']);
  checkAudio();
});

test('remote finish withdraws unfinished text and refuses a recovery loop',async t=>{
  const {call,sockets,push,events,errors}=await liveCall(t);
  let withdrawn=0;
  call.options.onWithdraw=()=>withdrawn++;
  push(3000,true);
  sockets[0].begin('partial',100,1);
  sockets[0].delta('partial','unconfirmed');
  sockets[0].send('session.finished');
  assert.equal(withdrawn,1);
  assert.equal(events.some(e=>e.definite),false);
  await sockets[1].start();
  push(300,true);
  sockets[1].send('session.finished');
  assert.equal(sockets.length,2);
  assert.equal(errors.length,1);
});

test('remote finish does not retain input across camera ownership or hangup',async t=>{
  for (const action of ['discardInput','close','finish','overflow','reject']) {
    const {call,sockets,push,errors,notices}=await liveCall(t);
    push(5000,true,64);
    sockets[0].send('session.finished');
    push(400,true);
    if (action==='overflow') push(4000,true);
    else if (action==='reject') sockets[1].socket.emit('error',Error('unavailable'));
    else call[action]();
    if (action==='discardInput') {
      await sockets[1].start();
      assert.equal(sockets[1].sent.length,1);
      assert.equal(call.offset,5402);
    } else {
      await new Promise(resolve=>setImmediate(resolve));
      assert.ok(sockets[1].socket.closed);
      assert.equal(errors.length,Number(action==='overflow'||action==='reject'));
      assert.equal(notices.includes('closed'),action==='finish');
    }
  }
});

test('D limits optional rotations across calls and offers a fresh Volc recognizer only on confirmed quota',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'voice-quota-'));
  t.after(()=>rm(dir,{force:true,recursive:true}));
  const path=join(dir,'fixture');
  await writeFile(path,JSON.stringify(workspace));
  const env={VOICE_ULTRA_ASR:LIVE_TRANSLATE,VOICE_QWEN_ASR_CONFIG:path,VOICE_ULTRA_WORD_TIMING:'volc',
    VOLCENGINE_ASR_API_KEY:workspace.apiKey,VOICE_LAB_NAME:'voice-d-test',VOICE_LAB_ASR_QUOTA_FALLBACK:'volc'};
  const options={speechEvidence:{},retryOpening:true,speakerInfo:true};
  for(const disabled of [{VOICE_LAB_NAME:''},{VOICE_LAB_ASR_QUOTA_FALLBACK:''},{VOICE_ULTRA_WORD_TIMING:''},{VOLCENGINE_ASR_API_KEY:''}]) {
    const asr=(await ultraAsrFromEnv({...env,...disabled})).createAsr(options);
    assert.equal(asr.fallbackOnQuota,undefined);asr.close();
  }
  const factory=await ultraAsrFromEnv(env);
  const ordinary=factory.createAsr({...options,retryOpening:false});
  assert.equal(ordinary.fallbackOnQuota,undefined);ordinary.close();
  for (let i=1;i<=6;i++){
    const asr=factory.createAsr(options);
    assert.equal(asr.options.allowStandby(),i<5);
    for(const openingCategory of ['http-401','auth','ws-1007-auth','setup-ws-1007-invalid','socket','server','rejected'])
      assert.equal(asr.fallbackOnQuota({openingCategory}),null);
    for(const openingCategory of ['quota','http-429','setup-ws-1007-quota','ws-1007-quota']){
      const secondary=asr.fallbackOnQuota({openingCategory});
      assert.equal(secondary.nonstream,true);assert.equal(secondary.speakerInfo,true);
      secondary.close();
    }
    asr.close();
  }
});

test('skipping a standby keeps the microphone on the live recognizer without losing speech',async t=>{
  const {call,sockets,push,phrase,checkAudio}=await liveCall(t);
  call.options.allowStandby=()=>false;
  push(5000,true);phrase(sockets[0]);push(7000);push(5000);
  assert.equal(sockets.length,1);
  checkAudio();
  call.options.allowStandby=()=>true;
  push(40);
  assert.equal(sockets.length,2);
  await sockets[1].start();checkAudio();
});
