import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as tick} from 'node:timers/promises';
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
    onResult:e => events.push(e.body.result.utterances[0]),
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
