import test from 'node:test';
import assert from 'node:assert/strict';
import {observeRoom,recoverInterval,recognitionClock,foregroundContinues,sustainedRise} from './ultra-room.mjs';
import {OnlineSpeakerTracker} from '../speaker-native/online-speaker.mjs';
import {UltraVoiceBridge, ultraFloorNote, ULTRA_SPEECH_RULES} from './ultra-voice-provider.mjs';
import {TOOLS} from './tools.mjs';
import {readOnly} from './conversation-tools.mjs';

// The live-room cue belongs to the current input, not to any speaker's words.
const transcript=content=>content.startsWith('【免提现场，') ? content.slice(content.indexOf('\n')+1) : content;
const speakers=content=>transcript(content).split('\n').map(line=>line.slice(4,5));
const phrases=content=>transcript(content).split('\n').map(line=>line.slice(line.indexOf('：')+1));

test('Ultra sees the change of speaker and return on drafts and finals, without a second decision model',async t=>{
  const events=[],requests=[],streams=[];
  const b=new UltraVoiceBridge({inputSampleRate:16000,tools:[],instructions:'',onListening:e=>events.push(e)},{
    room:()=>({pin(){},push(){},close(){},overlaps(start,end){
      return [{ms:end-start,segment:{id:start,speakerId:start===3000?'second':'first'}}];
    }}),
    speculateMs:5,
    createAsr:o=>{streams.push(o);return {connect:async()=>{},append(){},close(){}};},
    chat:async function*({messages}){
      requests.push(messages.filter(m=>m.role==='user' && transcript(m.content).startsWith('说话人 ')).flatMap(m=>speakers(m.content)).join(''));
      yield {type:'text',text:'好。'};
    },
    speak:async(text,{onPcm})=>onPcm(Buffer.alloc(640))
  });
  t.after(()=>b.close());
  await b.connect();
  for(const start_time of [0,3000,6000]){
    const text='现在轮到我了吗？';
    for(const definite of [false,true]){
      streams[0].onResult({body:{result:{utterances:[{text,start_time,end_time:start_time+1600,definite}]}}});
      await new Promise(resolve=>setTimeout(resolve,35));
    }
  }
  assert.equal(streams.length,1);
  assert.deepEqual(requests,['','AB','ABA']);
  for(const kind of ['active','participant'])assert.deepEqual(events.filter(e=>e.kind===kind&&e.person).map(e=>e.person),[1,2,1]);
  assert(!JSON.stringify(b.history).includes('speaker_id'));
});

test('a short unidentified final is backfilled on its original row without blocking the next person',async()=>{
 const events=[];
 let resolve;
 const r=observeRoom({tracker:{overlaps:()=>[],push(){},close(){},verifyWindow:pcm=>{
   assert.equal(pcm.length,19200);
   return new Promise(done=>{resolve=done;});
 }},listening:e=>events.push(e)});
 await Promise.resolve();
 r.push(Buffer.alloc(32000),false);
 r.hear({final:true,start:100,end:700,text:'你好'});
 r.accepted('short');
 r.hear({final:true,start:710,end:970,text:'哦'});
 r.accepted('new');
 resolve('local1');
 await Promise.resolve();
 assert.deepEqual(events.filter(e=>e.kind==='participant').map(e=>[e.turnId,e.via]),[['short','window']]);
 r.close();
});

test('single speaker-enabled ASR keeps the production end window even when local tracking fails',async t=>{
  const streams=[],events=[],accepted=[];
  const b=new UltraVoiceBridge({inputSampleRate:16000,tools:[],instructions:'',
    onListening:e=>events.push(e),onTranscript:(role,text)=>{if(role==='user')accepted.push(text);}},{
    room:()=>({push(){throw Error('offline');},close(){}}),
    createAsr:o=>{streams.push(o);return {connect:async()=>{},append(){},close(){}};},
    chat:async function*(){yield {type:'text',text:'好。'};},speak:async()=>{}
  });
  t.after(()=>b.close());
  await b.connect();
  b.sendAudio(Buffer.alloc(640));
  assert.equal(streams.length,1);
  const [main]=streams;
  assert.deepEqual([main.speakerInfo,main.nonstream,main.endWindowMs],[true,true,400]);
  assert.deepEqual(main.hotwords,['V Voice']);
  assert(events.some(e=>e.reference==='off' && e.hint==='unavailable'));
  main.onResult({body:{result:{utterances:[{text:'继续说。',start_time:0,end_time:1250,definite:true}]}}});
  assert.deepEqual(accepted,['继续说。']);
});

test('a reference requires two distinct answered segments and only a joined reply clears waiting',()=>{
  const events=[],pins=[];
  const tracker={pin:id=>pins.push(id),close(){},overlaps:(start,end)=>[
    {ms:end-start,segment:{speakerId:'one',id:start}}
  ]};
  const room=observeRoom({tracker,listening:e=>events.push(e)});
  const line=(start,playing=false)=>{
    room.hear({start,end:start+1400,final:true,playing});
    return room.accepted(String(start));
  };
  room.answered(line(0));
  room.answered(line(2000,true));
  room.aside(line(4000));
  const pending=line(6000);
  room.waiting(pending);
  assert.deepEqual(pins,[]);
  const last=line(8000);
  room.joined(last.id,pending);
  room.answered(last);
  room.answered(last);
  assert.deepEqual(pins,['one']);
  assert.deepEqual(events.filter(e=>e.reference==='matched').map(e=>e.person),[1]);
  assert.deepEqual(events.filter(e=>e.kind==='used').map(e=>e.turnId),['6000']);
  room.close();
});

test('one ASR final packet with two voices keeps both texts, one reply and distinct model labels',async t=>{
  let stream;
  const heard=[],events=[],requests=[],audio=[];
  const bridge=new UltraVoiceBridge({tools:[],instructions:'',inputSampleRate:16000,
    onListening:e=>events.push(e),onTranscript:(role,text)=>{if(role==='user')heard.push(text);},
    onAudio:()=>audio.push(true)},{
    room:()=>({push(){},close(){},overlaps:()=>[{ms:2000,segment:{id:1,speakerId:'local1'}}]}),
    createAsr:options=>{assert.equal(stream,undefined);stream=options;return {connect:async()=>{},close(){}};},
    chat:async function*({messages}){requests.push(messages);yield {type:'text',text:'收到。'};},
    speak:async(text,{onPcm})=>onPcm(Buffer.alloc(640)),speculateMs:0
  });
  t.after(()=>bridge.close());
  await bridge.connect();
  assert.equal(stream.speakerInfo,true);
  const send=utterances=>stream.onResult({body:{result:{utterances}}});
  const a={text:'我选红色。',end_time:2200,definite:true,additions:{speaker_id:'1'}};
  const b={text:'我选蓝色。',start_time:1800,end_time:4100,definite:true,additions:{speaker_id:'2'}};
  send([a,b]);send([a,b]);
  await new Promise(r=>setTimeout(r,40));
  assert.deepEqual(heard,[a.text+b.text]);
  assert.equal(requests.length,1);
  assert.equal(audio.length,1);
  const users=requests[0].filter(m=>m.role==='user');
  assert.equal(users.length,1);
  assert.equal(transcript(users[0].content),'说话人 A：'+a.text+'\n说话人 B：'+b.text);
  assert.deepEqual(events.find(e=>e.kind==='participant').spans,[{person:1,end:5},{person:2,end:10}]);
  assert.equal(bridge.history.filter(m=>m.role==='user').length,1);
});

test('a late local voice takes its reserved ASR letter, without a phantom draft or a skipped next letter',()=>{
  const events=[];
  const room=observeRoom({listening:x=>events.push(x),tracker:{close(){},
    overlaps:(start,end)=>start===2000 ? [] : [{ms:end-start,segment:{
      speakerId:start===0?'first':start===8000?'third':'second',id:start
    }}]
  }});
  const finish=(start,speaker)=>{
    const text='轮到我了';
    room.hear({text,start,end:start+1200,utterance:asr(text,start,speaker),final:true});
    const t=room.accepted(String(start)),m={role:'user',content:text};
    room.remember(m,t);
    return room.speaker(m);
  };
  finish(0,1);
  assert.equal(finish(2000,2),'B');
  room.hear({text:'轮到我',start:4000,end:5000,final:false});
  assert.equal(room.speaker(null,true),undefined);
  assert(!events.some(e=>e.person===3));
  assert.equal(finish(4000,2),'B');
  room.hear({text:'轮到我',start:6000,end:7000,final:false});
  assert.equal(room.speaker(null,true),'B');
  assert.equal(finish(6000,0),'B');
  assert.equal(finish(8000,3),'C');
  assert.deepEqual(events.filter(e=>e.kind==='participant').map(e=>e.person),[1,2,2,2,3]);
  room.close();
});

test('a single accepted voice stays unlabeled if the draft and final used different local slots',()=>{
  let slot='early';
  const room=observeRoom({pauseAsr:()=>false,tracker:{close(){},watchEnds:()=>({close(){}}),overlaps:(start,end)=>[
    {ms:end-start,segment:{id:start,speakerId:slot}}
  ]}});
  const text='现在呢', first={role:'user',content:text};
  room.hear({start:0,end:950,text,final:false});
  assert.equal(room.speaker(null,true),undefined);
  slot='settled';
  room.hear({start:0,end:1200,text,final:true,utterance:asr(text,0,1)});
  const accepted=room.accepted('first');
  room.remember(first,accepted);
  assert.equal(room.multiple(),false);
  assert.equal(room.speaker(null,false,accepted),undefined);
  assert.equal(room.content(first),text);
  slot='another';
  room.hear({start:2000,end:3200,text,final:true,utterance:asr(text,2000,2)});
  const next=room.accepted('next');
  assert.equal(room.multiple(),true);
  assert.notEqual(room.speaker(first),room.speaker(null,false,next));
  room.close();
});

test('an explicitly empty second pass only recovers a stable local draft in the same time range',()=>{
  const room=observeRoom({tracker:{overlaps:()=>[{ms:1200,segment:{speakerId:'one'}}],close(){}}});
  const first={start:1300,end:2500,text:'蓝色',playing:false};
  const empty={start_time:1300,end_time:2800,definite:true,additions:{two_pass_empty:'true'}};
  room.hear(first);
  assert.equal(room.firstPass(empty),undefined);
  room.hear({...first,end:2700});
  assert.equal(room.firstPass(empty),first.text);
  assert.equal(room.firstPass({...empty,start_time:4000}),undefined);
  assert.equal(room.firstPass({...empty,additions:{}}),undefined);
  room.reset();
  assert.equal(room.firstPass(empty),undefined);
  room.close();
});

test('two established voices in one unresolved ASR line stay a single shared transcript',async()=>{
  const events=[];
  let index=0;
  const room=observeRoom({tracker:{overlaps:start=>[{ms:1300,segment:{speakerId:start===2000?'b':'a'}}],
    push(){},close(){},verifyWindow:async()=>++index<=2?'a':'b'},listening:e=>events.push(e)});
  for (const start of [0,2000]) {
    room.hear({start,end:start+1300,text:'你好',final:true});
    room.accepted(String(start));
  }
  room.push(Buffer.alloc(8000*32));
  for (const end of [5300,5900,6800,7400]) {
    room.hear({start:4000,end,text:'好的',final:false});
    await Promise.resolve();
  }
  room.hear({start:4000,end:7600,text:'好的',final:true});
  const item={role:'user',content:'好的'};
  room.remember(item,room.accepted('shared'));
  assert.deepEqual(room.sections(item),[{text:'好的',mixed:[1,2]}]);
  assert.deepEqual(events.filter(e=>e.turnId==='shared').map(e=>e.via),['mixed']);
  room.close();
});

const settle=()=>new Promise(resolve=>setImmediate(resolve));
const asr=(text,start_time,speaker,definite=true)=>({
  text,start_time,end_time:start_time+1200,definite,
  ...(speaker==null?{}:{additions:{speaker_id:String(speaker)}}),
});
async function sharedCall(t,{chat,speak,local,embed,verifyWindow,watchEnds,options,speakerTurns=false}={}) {
  const audio=[],requests=[],clears=[],diagnostics=[],events=[],actions=[];
  let stream;
  const b=new UltraVoiceBridge({
    instructions:'',tools:TOOLS,inputSampleRate:16000,wordless:'off',
    onListening:e=>events.push(e),
    onAudio:(_,meta)=>audio.push(meta.responseId),
    onDiagnostic:e=>diagnostics.push(e),
    onClearAudio:reason=>clears.push(reason),
    onToolCall:call=>actions.push(call),
    ...options
  },{
    room:()=>({push(){},close(){},embed,verifyWindow,watchEnds,overlaps:local??(()=>[])}),
    agentFloor:speakerTurns,
    createAsr:o=>{assert.equal(stream,undefined);stream=o;return {speakerTurns,connect:async()=>{},append(){},close(){}};},
    chat:o=>{requests.push(o);return chat?.(o,requests.length)??[{type:'text',text:'明白了。'}];},
    speak:speak??(async(_,{onPcm})=>onPcm(Buffer.alloc(960))),
    speculateMs:0
  });
  t.after(()=>b.close());
  await b.connect();
  return {b,send:(...utterances)=>stream.onResult({body:{result:{utterances}}}),
    audio,requests,clears,diagnostics,events,actions};
}

test('only a current microphone turn in a shared call changes the prompt, never the saved transcript',async t=>{
  const {send,b,requests}=await sharedCall(t);
  send(asr('我先来。',0,1));await settle();
  const solo=requests[0].messages;
  assert.equal(solo[0].content,b.instructions);
  assert.ok(solo[0].content.includes(ULTRA_SPEECH_RULES));
  assert.ok(solo[0].content.includes('拿不准是不是对你说的'));
  assert.equal(solo.at(-1).content,'我先来。');
  send(asr('我也来问一个。',1200,2));await settle();
  send(asr('轮到我了吗？',2400,1));await settle();
  for (const {messages} of requests.slice(1)) {
    assert.ok(messages[0].content.includes('# 多人通话'));
    assert.ok(!messages[0].content.includes('拿不准是不是对你说的'));
    assert.ok(messages.at(-1).content.startsWith('【免提现场，'));
    assert.equal(messages.filter(m=>m.content?.includes('【免提现场，')).length,1);
  }
  assert.equal(requests.length,3);
  assert.deepEqual(b.history.filter(m=>m.role==='user').map(m=>m.content),
    ['我先来。','我也来问一个。','轮到我了吗？']);
  b.sendUserMessage('键盘问题',{typed:true});await settle();
  assert.equal(requests.at(-1).messages[0].content,b.instructions);
  assert.equal(requests.at(-1).messages.at(-1).content,'键盘问题');
  for(let i=3;i<27;i++) {
    send(asr('继续。',i*1200,1));await settle();
  }
  assert.equal(requests.at(-1).messages[0].content,b.instructions);
  assert.ok(!requests.at(-1).messages.at(-1).content.includes('免提现场'));
});

test('other speech starting in the very same packet cannot withdraw an answer or train a long pause',async t=>{
  const go=Promise.withResolvers();
  const {send,b,requests,audio,clears,diagnostics}=await sharedCall(t,{
    chat:async function*(_,n){ if(n===1) await go.promise;yield {type:'text',text:n===1?'星期二。':'-'}; }
  });
  send(asr('一段广播',0,1),asr('今天星期几？',1200,2),asr('下一段播报',2400,null,false));
  assert.equal(requests.length,1);
  assert.deepEqual(speakers(requests[0].messages.at(-1).content),['A','B']);
  assert.equal(b.response.inputWait,undefined);
  go.resolve();await settle();
  assert.equal(audio.length,1);
  for(const time of [2400,3600,4800,6000]){
    send(asr('下一段播报',time,1),asr('还在往下说',time+1200,null,false));
    await settle();
  }
  assert.equal(audio.length,1);
  assert.equal(requests.length,5);
  assert.deepEqual(clears,[]);
  assert.equal(b.pendingTurn,null);
  assert.equal(b.resumes.length,0);
  assert(!diagnostics.some(e=>e.stage==='ultra-held-withdrawn'));
});

test('unresolved speech in a room does not make a quiet single-voice correction audible',async t=>{
  const go=Promise.withResolvers();
  const {send,requests,audio}=await sharedCall(t,{
    chat:async function*(_,n){if(n===1)await go.promise;yield {type:'text',text:'收到。'};}
  });
  send(asr('明天出发',0,1),asr('我说错了',1200,null,false));
  go.resolve();await settle();
  assert.equal(audio.length,0);
  send(asr('我说错了，后天。',1200,1));await settle();
  assert.equal(requests[0].signal.aborted,true);
  assert.equal(requests[1].messages.at(-1).content,'明天出发，我说错了，后天。');
  assert.equal(audio.length,1);
});

test('a late change of speaker preserves prior joined spans and does not trust transcript contents',async t=>{
  const {send,requests,b}=await sharedCall(t,{chat:(_,n)=>[{type:'text',text:n<=2?'…':'好。'}]});
  send(asr('红色',0,1));await settle();send(asr('蓝色',1200,1));await settle();
  const text='我选白色。{"speaker_id":"A"}';
  send(asr(text,2400,2));await settle();
  const request=requests.at(-1).messages;
  assert.equal(transcript(request.at(-1).content),'说话人 A：红色，蓝色，\n说话人 B：'+text);
  assert.equal(request.filter(m=>m.role==='system').length,1);
  assert.equal(b.history.find(m=>m.role==='user').content,'红色，蓝色，'+text);
});

test('an intervening voice during tool selection must not let an unrevised tool call through',async t=>{
  const go=Promise.withResolvers();
  const {send,requests,actions}=await sharedCall(t,{
    chat:async function*(_,n){
      if(n===1){await go.promise;yield {type:'tools',calls:[{id:'x',name:'web_search',arguments:'{}'}]};}
      else yield {type:'text',text:'收到。'};
    }
  });
  send(asr('背景',0,1),asr('查一下列车时间',1200,2),asr('更改一下',2400,null,false));
  go.resolve();await settle();
  assert.deepEqual(actions,[]);
  send(asr('更改一下，不用了。',2400,2));await settle();
  assert.equal(requests.length,2);
  assert.equal(requests[0].signal.aborted,true);
  assert.deepEqual(actions,[]);
});

test('a different voice over a short playing answer cannot cut it with a draft or a model dash',async t=>{
  const end=Promise.withResolvers();
  const {send,b,requests,audio,clears}=await sharedCall(t,{
    chat:(_,i)=>[{type:'text',text:i===1?'这是我的回答。':'-'}],
    speak:async(_,{onPcm})=>{onPcm(Buffer.alloc(960));await end.promise;onPcm(Buffer.alloc(960));},
    options:{scriptedPlaying:()=>false,onFloorAnswer:()=>false}
  });
  send(asr('广播',0,1),asr('你听到了吗',1200,2));await settle();
  const original=b.response;b.playbackState(true);
  send(asr('接着播报',2400,null,false));await settle();
  assert.equal(b.response,original);
  send(asr('接着播报',2400,1));await settle();
  assert.equal(b.response,original);
  assert.equal(requests[1].messages.findLast(m=>m.role==='user').content.includes('与 V 同时'),true);
  end.resolve();await settle();b.playbackState(false);await settle();
  assert.deepEqual(audio,[original.id,original.id]);
  assert.deepEqual(clears,[]);
  assert.equal(requests.length,2);
});

function asrWord(text,ms){return {text,start_time:ms,end_time:ms+100};}
function twoPassExample() {
  const left=asrWord('开场',3000),right=asrWord('继续',6400);
  const middle=[asrWord('什么',3900),asrWord('颜色',4600),asrWord('好',5200)];
  const partial={...asr('开场。什么颜色好？继续',3000,null,false),words:[left,...middle,right],additions:{source:'stream'}};
  const previous={...partial,words:[left,...middle],text:'开场。什么颜色好',end_time:5700};
  const latest={...partial,end_time:6600};
  const final={...asr('开场。继续',3000,1),words:[left,right],end_time:7000,additions:{speaker_id:'1',source:'two_pass'}};
  return {previous,latest,final,middle};
}

test('a repeated ASR interval needs a real gap, matching audio times and voice evidence',()=>{
  const {previous,latest,final,middle}=twoPassExample();
  const accept=(start,end)=>start===3900&&end===5300;
  assert.deepEqual(recoverInterval(final,latest,previous,accept).parts.map(x=>[x.text,x.streaming]),[
    ['开场。',undefined],['什么颜色好',true],['继续',undefined]
  ]);
  assert.equal(recoverInterval(final,latest,previous,()=>false),undefined);
  assert.equal(recoverInterval(final,latest,undefined,accept),undefined);
  assert.equal(recoverInterval(final,latest,{...previous,start_time:1},accept),undefined);
  assert.equal(recoverInterval(final,latest,{...previous,words:middle.map(w=>asrWord(w.text,w.start_time+500))},accept),undefined);
  const change={...final,text:'开场。颜色继续',words:[final.words[0],middle[1],final.words[1]]};
  assert.equal(recoverInterval(change,latest,previous,accept),undefined);
});

test('a speaker endpoint never imports a distant draft into the just confirmed sentence',()=>{
  const {previous,latest,final}=twoPassExample();
  const ok=()=>true;
  const patch=stop=>recoverInterval(final,latest,previous,ok,null,{at:7000,stop});
  assert.equal(patch(6500),undefined);
  assert.equal(patch(5300).parts[1].text,'什么颜色好');
  // Without the optional observer preserve the old behaviour.
  assert.equal(recoverInterval(final,latest,previous,ok).parts[1].text,'什么颜色好');
});

test('a short omitted fragment requires the same words twice and its own acoustic end',()=>{
  const {previous,latest,final}=twoPassExample();
  const narrow=u=>({...u,words:u.words.map(w=>w.start_time===4600 ? asrWord(w.text,4010) :
    w.start_time===5200 ? asrWord(w.text,4160) : w)});
  const restore=(stop,before=narrow(previous))=>recoverInterval(final,narrow(latest),before,
    ()=>true,undefined,stop && {at:5200,stop});
  assert.equal(restore(),undefined);
  assert.equal(restore(4800),undefined);
  assert.equal(restore(4280).parts[1].text,'什么颜色好');
  assert.equal(restore(4280,{...narrow(previous),words:narrow(previous).words.slice(0,-1)}),undefined);
});

test('a moving packet front cannot erase or invent an independently timed short turn',()=>{
  const anchor=[asrWord('刚刚',2600),asrWord('聊过',3000)];
  const spoken=[asrWord('什么',3640),asrWord('颜色',3940),asrWord('好',4300)];
  const previous={...asr('刚刚聊过什么颜色好',400,null,false),end_time:4580,
    words:[...anchor,...spoken], additions:{source:'stream'}};
  const latest={...previous,start_time:1100,end_time:6320,text:previous.text+'继续',
    words:[...previous.words,asrWord('继续',6100)]};
  const final={...asr('刚刚聊过',400,1),words:anchor,end_time:5100,
    additions:{speaker_id:'1',source:'two_pass'}};
  const edge={at:5100,onset:3350,stop:4400};
  const restore=(after=latest,before=previous,confirmed=final,observed=edge,allowed=true)=>
    recoverInterval(confirmed,after,before,(a,b,text,_overlap,independent)=>
      allowed && independent && a===3640 && b===4400 && text==='什么颜色好',null,observed);
  const kept=restore();
  assert.deepEqual(kept.parts.map(p=>[p.text,p.code,p.streaming]),[
    ['刚刚聊过',1,undefined],['什么颜色好',undefined,true],
  ]);
  assert.equal(restore(latest,previous,final,null),undefined);
  assert.equal(restore(latest,previous,final,edge,false),undefined);
  assert.equal(restore(latest,{...previous,start_time:1000}),undefined);
  assert.equal(restore(latest,previous,{...final,words:anchor.slice(1)}),undefined);
  assert.equal(restore(latest,previous,final,{...edge,onset:3180,stop:4100}),undefined);
  const changed=[...previous.words];
  changed[2]=asrWord('什么',3660);
  assert.equal(restore(latest,{...previous,words:changed}),undefined);
  assert.equal(restore(latest,{...previous,words:previous.words.slice(1)}),undefined);
  const other={...final,text:'刚刚聊过什么',words:[...anchor,spoken[0]]};
  assert.equal(restore(latest,previous,other),undefined);
});

test('a nested voice requires acoustic bounds, a shared anchor and two concordant drafts',()=>{
  const {previous,latest,final}=twoPassExample();
  const observed={at:6400,onset:3800,stop:5280};
  // The final's timed words span the entire nested voice.
  const words=[final.words[0],asrWord('旁边',3940),asrWord('还在',4720),asrWord('说',5250),final.words[1]];
  const revised={...final,words,text:'开场。旁边还在说。继续'};
  const restore=(edge=observed,before=previous,after=revised,accept=()=>true)=>
    recoverInterval(after,latest,before,accept,null,edge);
  assert.equal(restore({at:6400,stop:5280}),undefined);
  assert.equal(restore({...observed,onset:4020}),undefined);
  assert.equal(restore({...observed,stop:6050}),undefined);
  assert.equal(restore(observed,{...previous,words:previous.words.slice(1)}),undefined);
  assert.equal(restore(observed,{...previous,words:previous.words.slice(0,2)}),undefined);
  assert.equal(restore(observed,previous,revised,()=>false),undefined);
  const correction={...revised,text:'开场。旁边颜色说。继续',
    words:[words[0],words[1],asrWord('颜色',4700),...words.slice(3)]};
  assert.equal(restore(observed,previous,correction),undefined);
  const result=restore(observed,previous,revised,(a,b,text,overlap,independent)=>overlap && independent);
  assert.deepEqual(result.parts.map(p=>[p.text,p.streaming,p.code]),
    [[revised.text,undefined,1],['什么颜色好',true,undefined]]);
});

test('a nested voice can supply only tentative dialogue, never a playback echo or a tool',async t=>{
  const {previous,final}=twoPassExample();
  const after={...final,text:'开场。旁边还在说。继续',
    words:[final.words[0],asrWord('旁边',3940),asrWord('还在',4720),asrWord('说',5250),final.words[1]]};
  const command={type:'function',name:'web_search',parameters:{type:'object'}};
  for (const scenario of ['nested','echo','playback','solo','no onset','unknown echo']) {
    let observe;
    const {b,send,requests,actions,diagnostics}=await sharedCall(t,{
      watchEnds:({onEdge})=>{observe=onEdge;return {push(){},close(){}};},
      options:{tools:[command],isPlaybackEcho:scenario==='unknown echo' ? undefined :
        text=>scenario==='echo' && text==='什么颜色好'},
      chat:(_,i)=>i<3 ? [{type:'text',text:'-'}] : [{type:'text',text:'请继续。'}]
    });
    b.voiced=(_from,_to,measure)=>measure?{voice:true}:true;
    send(asr('第一声',0,1));await settle();
    send(asr('第二声',1200,scenario==='solo'?1:2));await settle();
    if (scenario==='playback') b.playbackState(true);
    b.sendAudio(Buffer.alloc(6000*32));
    b.playbackState(false);
    send({...previous,end_time:5360});send(previous);
    observe({at:6000,stop:5300,...(scenario==='no onset'?{}:{onset:3800})});
    assert.equal(requests.length,2);
    assert.ok(diagnostics.some(e=>e.kind==='endpoint' && e.via==='speaker-end'));
    // The later word is expressed on the ASR clock, with the pause included.
    send({...after,end_time:7640,words:[...after.words.slice(0,-1),asrWord('继续',7040)]});
    await settle();
    const last=requests.at(-1);
    const text=last.messages.at(-1).content;
    assert.ok(text.includes(after.text));
    assert.equal(text.includes('什么颜色好'),scenario==='nested',scenario);
    assert.equal(text.includes('转写中'),scenario==='nested',scenario);
    assert.equal(last.tools.length,scenario==='nested'?0:1,scenario);
    assert.deepEqual(actions,[]);
    assert.equal(b.finalEnd,7000);
  }
});

test('a competing final over the very same word times needs two independent voices and stable words',async()=>{
  for (const mode of ['confirmed','ambiguous','same','unstable','correction','echo','unknown','open','no windows']) {
    const spans=[
      {id:'a0',speakerId:'first',startMs:0,endMs:1200},
      {id:'b0',speakerId:'second',startMs:1200,endMs:2400},
      {id:'a1',speakerId:'first',startMs:3000,endMs:4900},
      {id:'b1',speakerId:'second',startMs:5100,endMs:mode==='open'?null:6800,ambiguous:mode==='ambiguous'}
    ];
    const samples=['first','first','second','second'];
    const room=observeRoom({tracker:{
      overlaps:(start,end)=>spans.map(segment=>({segment,ms:Math.min(end,segment.endMs??end)-Math.max(start,segment.startMs)})).filter(p=>p.ms>0),
      verifyWindow:async()=>mode==='no windows'?null:samples.shift(),
      close(){},push(){}
    }});
    for (const [start,code] of [[0,1],[1200,2]]) {
      room.hear({start,end:start+1200,text:'先前的发言',final:true,utterance:asr('先前的发言',start,code)});
      room.accepted(String(start));
    }
    room.push(Buffer.alloc(7500*32),false,mode==='echo');
    const intro=asrWord('开始',3500), voice=[asrWord('今天',5130),asrWord('星期',5740),asrWord('几',6160)];
    for (const end of [4300,4900,6400,7000]) {
      const words=[intro,...(end<6000?[]:voice)];
      if (mode==='unstable' && end===6400) words.pop();
      const text=words.map(w=>w.text).join('');
      const utterance={start_time:3000,end_time:end,words,text,additions:{source:'stream'}};
      room.hear({start:3000,end,text,utterance,final:false});
      await Promise.resolve();
    }
    const words=[intro,asrWord('他们',5300),asrWord(mode==='correction'?'星期':'还在',5740),asrWord('继续',6300)];
    const final={definite:true,start_time:3000,end_time:7000,words,text:words.map(w=>w.text).join('')+'。',
      additions:{source:'two_pass',speaker_id:mode==='same'?'2':mode==='unknown'?'3':'1'}};
    assert.equal(room.recover(final,()=>false,()=>false),undefined);
    const result=room.recover(final,()=>true,()=>mode==='echo');
    if (mode==='confirmed') {
      assert.equal(result.text,final.text+'今天星期几');
      room.hear({utterance:result,start:3000,end:7000,text:result.text,final:true});
      const message={role:'user',content:result.text};
      room.remember(message,room.accepted('overlap'));
      assert.equal(room.content(message),'说话人 A：'+final.text+'\n说话人 B（转写中）：今天星期几');
    } else assert.equal(result,undefined,mode);
    room.close();
  }
});

test('a revised ASR window recovers only the confirmed gap, never the next turn',()=>{
  const {previous,latest,final}=twoPassExample();
  const extended={...latest,start_time:3200,end_time:7450,text:latest.text+'还有一句',
    words:[...latest.words,asrWord('还有',7150),asrWord('一句',7310)]};
  const result=recoverInterval(final,extended,previous,()=>true);
  assert.equal(result.text,'开场。什么颜色好继续');
  assert.equal(result.end_time,final.end_time);
  assert.equal(recoverInterval(final,extended,{...previous,end_time:2800},()=>true),undefined);
  assert.equal(recoverInterval(final,extended,{...previous,words:[{text:44}]},()=>true),undefined);
});

test('no rescue in a quiet call or from V playback, and a recovered phrase is speech only',async t=>{
  const {previous,latest,final}=twoPassExample();
  const command={type:'function',name:'web_search',parameters:{type:'object'}};
  for (const scenario of ['quiet','room','echo']) {
    const {b,send,requests,actions,diagnostics}=await sharedCall(t,{
      options:{tools:[command],isPlaybackEcho:()=>false},
      chat:(_,i)=>i<3?[{type:'text',text:'-'}]:[{type:'tools',calls:[{name:'web_search',id:'invalid',arguments:'{}'}]},{type:'text',text:'选蓝色。'}]
    });
    b.voiced=(_from,_to,measure)=>measure?{voice:true}:true;
    send(asr('早上好',0,1));await settle();
    send(asr('你好',1200,scenario==='quiet'?1:2));await settle();
    if(scenario==='echo'){b.playbackState(true);b.sendAudio(Buffer.alloc(7000*32));b.playbackState(false);}
    send(previous);send(latest);send(final);await settle();
    const last=requests.at(-1);
    if(scenario==='room'){
      assert.deepEqual(last.tools,[]);
      assert.equal(actions.length,0);
      assert.ok(transcript(last.messages.at(-1).content).split('\n')[1].includes('转写中'));
      assert.equal(diagnostics.filter(e=>e.kind==='interval').length,1);
    }else {
      assert.equal(diagnostics.filter(e=>e.kind==='interval').length,0);
      assert.equal(last.tools.length,1);
      assert(!last.messages.at(-1).content.includes('颜色'));
    }
  }
});

test('two separate local segments can resolve a conflicting ASR number only with unanimous word timing',()=>{
  const spans=[
    {id:'a',speakerId:'one',startMs:0,endMs:1400},
    {id:'b1',speakerId:'two',startMs:1500,endMs:3400},
    {id:'a2',speakerId:'one',startMs:3550,endMs:5100},
    {id:'b2',speakerId:'two',startMs:5200,endMs:7000}
  ];
  for (const alternate of [true,false]){
    const room=observeRoom({tracker:{overlaps:(start,end)=>spans.filter(s=>s.startMs<end&&s.endMs>start)
      .map(segment=>({segment,ms:Math.min(end,segment.endMs)-Math.max(start,segment.startMs)})),close(){}}});
    const utterance=asr('先说一句',0,1);
    room.hear({text:utterance.text,start:0,end:1400,utterance,final:true});room.accepted('one');
    const u={...asr('第二句继续',1500,1),end_time:7000,
      words:[asrWord('第二句',1800),asrWord('继续',alternate?5400:4400)]};
    room.hear({text:u.text,start:1500,end:7000,utterance:u,final:true});
    assert.equal(room.accepted('second').person,alternate?2:1);
    room.close();
  }
});

function establishExchange(b) {
  for(const [start,id] of [[0,1],[1200,2]]){
    const utterance=asr('上一句',start,id);
    b.room.hear({utterance,start,end:utterance.end_time,text:utterance.text,final:true});
    b.room.accepted('prior-'+id);
  }
  assert.equal(b.room.multiple(),true);
}

// Production speculation timers do not keep Node alive. Keep the test
// deadline referenced until preparation completes, including on Node 22.
async function waitForPreparation(primed) {
  let timer;
  const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('not primed')),500);});
  try { await Promise.race([primed.promise,deadline]); }
  finally { clearTimeout(timer); }
}

test('prepared speech is silent until the ASR final matches, plays once, and is discarded on edits',async t=>{
  for(const revised of [false,true]){
    const primed=Promise.withResolvers(), spoken=[];
    const {b,send,audio,requests}=await sharedCall(t,{
      speak:async(text,{onPcm})=>{spoken.push(text);onPcm(Buffer.alloc(960));primed.resolve();},
      chat:(_,n)=>[{type:'text',text:n===1?'是蓝色。':'是绿色。'}]
    });
    b.speculateMs=1;
    establishExchange(b);
    send(asr('这是什么颜色',2400,1,false));
    await waitForPreparation(primed);
    assert.equal(audio.length,0);
    assert.equal(b.history.length,0);
    send(asr(revised?'另一件是什么颜色？':'这是什么颜色？',2400,null));await settle();
    assert.equal(requests.length,revised?2:1);
    assert.equal(requests[0].signal.aborted,revised);
    assert.deepEqual(spoken,revised?['是蓝色。','是绿色。']:['是蓝色。']);
    assert.equal(audio.length,1);
    assert.equal(b.history.at(-1).content,revised?'是绿色。':'是蓝色。');
  }
});

test('failed preparation retries only if the accepted opening has emitted no sound',async t=>{
  for (const emitted of [false,true]) {
    const primed=Promise.withResolvers(), late=Promise.withResolvers();
    let starts=0;
    const {b,send,audio}=await sharedCall(t,{
      speak:async(_,{onPcm})=>{
        if (++starts===1) {
          if (emitted) onPcm(Buffer.alloc(640));
          primed.resolve();
          await late.promise;
          throw Error('synthesis interrupted');
        }
        onPcm(Buffer.alloc(640));
      }
    });
    b.speculateMs=1;
    establishExchange(b);
    send(asr('能听见吗',2400,1,false));
    await waitForPreparation(primed);
    send(asr('能听见吗？',2400,null));
    await settle();
    late.resolve();await settle();
    assert.equal(starts,emitted?1:2);
    assert.equal(audio.length,1);
  }
});

async function crossedVoices(t,{next='radio',chat,options,playing=false}={}) {
  const local=(start,end)=>[
    {id:'r1',speakerId:'radio',startMs:0,endMs:1200},
    {id:'c',speakerId:'guest',startMs:1400,endMs:3100},
    {id:'r2',speakerId:next,startMs:3400,endMs:5200},
  ].map(segment=>({segment,ms:Math.min(end,segment.endMs)-Math.max(start,segment.startMs)})).filter(v=>v.ms>0);
  const harness=await sharedCall(t,{local,options,chat:(o,i)=>i===1?[{type:'text',text:'-'}]:chat?.(o,i)??[{type:'text',text:i===2?'听得见。':'-'}]});
  const {send,b}=harness;
  b.speculateMs=60000;
  b.voiced=(_start,_end,measure)=>measure?{voice:true}:true;
  b.sendAudio(Buffer.alloc(3300*32));
  send(asr('第一段录音',0,1));await settle();
  if (playing) b.playbackState(true);
  const speech={...asr('能听见我吗',1400,null,false),end_time:3000,additions:{source:'stream'},
    words:[asrWord('能',1500),asrWord('听见',1900),asrWord('我',2400),asrWord('吗',2800)]};
  send(speech);
  if (playing) b.playbackState(false);
  b.sendAudio(Buffer.alloc(1100*32));await settle();
  const packet={...speech,text:'能听见我吗？继续播报。',definite:true,end_time:5200,
    words:[...speech.words,asrWord('继续',3600),asrWord('播报',4400)],additions:{speaker_id:'1',source:'two_pass'}};
  return {...harness,packet,speech};
}

test('a confirmed speaker handoff can release a completed spoken answer before the room goes quiet',async t=>{
  const {b,send,audio,requests,packet,speech,diagnostics}=await crossedVoices(t);
  assert.equal(b.finalEnd,3100);
  assert.equal(requests.length,2);
  assert.equal(speakers(requests.at(-1).messages.at(-1).content)[0],'B');
  assert.equal(audio.length,1);
  assert.equal(diagnostics.filter(e=>e.kind==='handoff').length,1);
  send({...speech,definite:true,end_time:3300});
  send({...packet,definite:false});send(packet);send(packet);await settle();
  assert.equal(requests.length,3);
  assert.deepEqual(b.history.filter(m=>m.role==='user').map(m=>m.content),['第一段录音','能听见我吗','继续播报。']);
  assert.equal(audio.length,1);
});

test('a speaker change must never execute or acknowledge a tool before its real ASR final',async t=>{
  const options={tools:[{type:'function',name:'web_search',parameters:{type:'object'}}]};
  const chat=()=>[{type:'text',text:'我来查一下。'},{type:'tools',calls:[{id:'tool-1',name:'web_search',arguments:'{}'}]}];
  const {b,send,requests,actions,audio,packet}=await crossedVoices(t,{chat,options});
  assert.equal(requests.length,2);
  assert.equal(requests[1].signal.aborted,true);
  assert.equal(b.finalEnd,1200);
  assert.equal(actions.length,0);
  assert.equal(audio.length,0);
  send(packet);await settle();
  assert.equal(requests.at(-1).messages.at(-1).content.includes('能听见我吗'),true);
  assert.equal(actions.length,1);
});

test('a changed draft, late final or hold invalidates an in-flight speaker handoff',async t=>{
  for(const event of ['edit','final','hold','close']){
    const wait=Promise.withResolvers();
    const {b,send,requests,audio,speech,packet}=await crossedVoices(t,{
      chat:async function*(_,i){if(i===2){await wait.promise;yield {type:'text',text:'过时的回答。'};}else yield {type:'text',text:'-'};}
    });
    assert.equal(requests.length,2);
    if(event==='edit') send({...speech,text:'能听见我吗，等等。',end_time:3200});
    if(event==='final') send(packet);
    if(event==='hold') b.hold(true);
    if(event==='close') b.close();
    wait.resolve();await settle();
    assert.equal(requests[1].signal.aborted,true);
    assert.deepEqual(audio,[]);
    assert.equal(b.finalEnd,event==='final'?5200:1200);
  }
});

test('speaker handoff does not split quiet speech, unrecognized speakers, playback or a model pause',async t=>{
  for (const settings of [{next:'guest'},{next:'unknown'},{playing:true},{chat:()=>[{type:'text',text:'…'}]}]){
    const {b,requests,audio}=await crossedVoices(t,settings);
    b.sendAudio(Buffer.alloc(300*32));await settle();
    assert.equal(b.finalEnd,1200);
    assert.equal(requests.length,settings.chat?2:1);
    assert.deepEqual(audio,[]);
  }
});

test('a late final with missing word timing neither repeats the answer nor loses new words',async t=>{
  for (const missing of ['all','tail']) {
    const {b,send,speech,packet,requests}=await crossedVoices(t);
    const partialWords=missing==='all'?undefined:speech.words;
    send({...speech,definite:true,text:'能听见我吗？',end_time:3400,words:partialWords});await settle();
    assert.equal(requests.length,2);
    send({...packet,text:'能听见我吗还有一句',words:partialWords});await settle();
    assert.deepEqual(b.history.filter(m=>m.role==='user').map(m=>m.content),['第一段录音','能听见我吗','还有一句']);
    send(asr('能听见我吗',5400,2));await settle();
    assert.equal(requests.length,4);
  }
});

test('a recently played echo never offers a speaker handoff draft',async t=>{
  const {requests,audio,b}=await crossedVoices(t,{options:{isPlaybackEcho:()=>true}});
  assert.equal(requests.length,1);
  assert.equal(b.finalEnd,1200);
  assert.deepEqual(audio,[]);
});

const track=(ms,id)=>Buffer.alloc(ms*32,id);
const embed=async pcm=>({embedding:pcm[pcm.length/2]===1?[1,0]:pcm[pcm.length/2]===2?[0,1]:[0,0]});
const lookup={id:'lookup',name:'web_search',arguments:'{}'};

test('a return to the preceding aside may release speech, never a tool or a same-voice correction',async t=>{
  const wave=(ms,loud)=>{
    const pcm=Buffer.alloc(ms*32);
    for (let i=0;i<pcm.length/2;i++)pcm.writeInt16LE(Math.round((loud?9000:1300)*Math.sin(i*.07)),2*i);
    return pcm;
  };
  const embedding=async pcm=>({embedding:pcm.readInt16LE(20)>2000?[0,1]:[1,0]});
  for(const mode of ['answer','correction','operation']){
    const {b,send,actions,requests,audio,diagnostics}=await sharedCall(t,{
      options:{wordless:'log',onFloorAnswer(){}},speakerTurns:true,embed:embedding,
      local:(a,b)=>[{ms:b-a,segment:{speakerId:'mix',id:1}}],
      chat:(_,i)=>i===1?[{type:'text',text:'-'}]:mode==='operation'?
        [{type:'tools',calls:[{...lookup,name:'exec'}]}]:[{type:'text',text:'听得清。'}]});
    b.sendAudio(wave(6000,false));
    send({...asr('持续讲话',0,1),end_time:6000});
    await settle();
    b.sendAudio(wave(3000,true));
    send({...asr('你听得见吗',6000,2),end_time:9000});
    assert.equal(b.roomTurn.contrast,true);
    send(asr('还有',9000,null,false));
    await settle();
    assert.equal(audio.length,0);
    assert.equal(actions.length,0);
    b.sendAudio(wave(1200,mode==='correction'));
    await settle();await settle();
    assert.equal(actions.length,0);
    assert.equal(audio.length,Number(mode==='answer'),mode);
    if(mode==='answer')assert(diagnostics.some(x=>x.kind==='continued'&&x.via==='voice'));
    assert(requests.length>=2);
    b.close();
  }
});

test('an independently matched voice does not hold a confirmed search or its result hostage',async t=>{
  const {b,send,actions,requests,audio,diagnostics}=await sharedCall(t,{embed,
    chat:(_,i)=>i===1?[{type:'tools',calls:[lookup]}]:[{type:'text',text:i===2?'查到了。':'-'}]});
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('持续的播报',0,1),asr('好，查一下。',1200,2),asr('继续',2400,null,false));
  await settle();
  assert.deepEqual(actions,[]);
  b.sendAudio(track(1200,1));await settle();
  assert.equal(actions.length,1);
  b.submitToolResult('lookup',{ok:true});await settle();
  assert.equal(audio.length,1);
  assert.deepEqual(diagnostics.filter(e=>e.kind==='continued').map(e=>e.via),['search','result']);
  assert.equal(requests[1].messages.at(-1).role,'tool');
  send(asr('继续播报',2400,1));await settle();
  assert.equal(requests.length,3);
  assert.equal(transcript(requests[2].messages.at(-1).content),'说话人 A：继续播报');
  assert.equal(audio.length,1);
});

test('a confirmed different final joins a waiting search once, including when the next partial starts immediately',async t=>{
  const {b,send,requests,actions,audio,diagnostics}=await sharedCall(t,{embed,
    chat:(_,i)=>i===1?[{type:'tools',calls:[lookup]}]:[{type:'text',text:'可以。'}]});
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('体育频道',0,1),asr('查一下明天的比赛',1200,2),asr('赛况',2400,null,false));await settle();
  send(asr('赛况',2400,1),asr('播报',3600,null,false));await settle();
  assert.equal(requests.length,1);
  assert.equal(actions.length,1);
  assert.equal(requests[0].signal.aborted,false);
  b.submitToolResult('lookup',{ok:true});await settle();
  assert.equal(audio.length,0);
  b.sendAudio(track(2400,1));await settle();
  assert.equal(requests.length,2);
  assert.equal(audio.length,1);
  assert.equal(requests[1].messages.filter(m=>m.role==='user' && m.content.includes('赛况')).length,1);
  assert.equal(diagnostics.filter(d=>d.kind==='wait' && d.via==='receipt' && d.ms>=0).length,1);
});

test('uncertain audio, the original speaker, mixed operations and side effects retain the correction barrier',async t=>{
  const otherTools=['exec','read','web_fetch','lark_read'].map(name=>[1,[{...lookup,name}]]);
  for(const [id,calls] of [[2,[lookup]],[0,[lookup]],...otherTools,[1,[lookup,{id:'other',name:'delegate_to_v',arguments:'{}'}]]]){
    const {b,send,requests,actions}=await sharedCall(t,{embed,
      chat:(_,i)=>i===1?[{type:'tools',calls}]:[{type:'text',text:'好。'}]});
    b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
    send(asr('背景',0,1),asr('看下球赛',1200,2),asr('等',2400,null,false));
    await settle();b.sendAudio(track(1200,id));await settle();
    assert.deepEqual(actions,[]);
    send(asr('先不用查。',2400,2));await settle();
    assert.equal(requests[0].signal.aborted,true);
    assert.equal(requests.length,2);
    assert.deepEqual(actions,[]);
  }
});

async function gapTest(t,{next=1,middle=2,change=false,options,chat}={}) {
  const h=await sharedCall(t,{embed,options,chat:(o,i)=>i===1?[{type:'text',text:'-'}]:
    chat?.(o,i)??[{type:'text',text:i===2?'前面说到这儿。':'-'}]});
  const {send,b}=h;
  b.voiced=(_start,_end,measure)=>measure?{voice:true}:true;
  b.speculateMs=60000;
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('第一段',0,1),asr('第二段',1200,2));await settle();
  b.sendAudio(track(2500,1));b.sendAudio(track(1200,middle));b.sendAudio(track(1600,next));
  const lead=['球场','正在','直播'].map((w,i)=>asrWord(w,2600+700*i));
  const part=['请','往','下','讲'].map((w,i)=>asrWord(w,5100+i*160));
  const trail=['双方','进入','加时'].map((w,i)=>asrWord(w,6300+i*550));
  const packet=(num,alter=false)=>({start_time:2500,end_time:6200+num*500,definite:false,
    additions:{source:'stream'},text:'球场正在直播。请往下'+(alter?'看':'讲')+'。'+trail.slice(0,num).map(w=>w.text).join(''),
    words:[...lead,...part.slice(0,-1),alter?asrWord('看',5580):part.at(-1),...trail.slice(0,num)]});
  send(packet(1,change));send(packet(2));await settle();
  b.sendAudio(track(100,next));await settle();
  return {...h,packet};
}

test('a fully enclosed short speaker turn is heard before the long ASR tail, exactly once',async t=>{
  const {send,b,requests,audio,packet,diagnostics}=await gapTest(t);
  assert.equal(audio.length,1);
  assert.equal(requests.length,2);
  assert.equal(transcript(requests[1].messages.at(-1).content),'说话人 A（转写中）：球场正在直播。\n说话人 B（转写中）：请往下讲');
  assert.equal(diagnostics.filter(e=>e.kind==='handoff' && e.via==='words').length,1);
  const final={...packet(3),definite:true,additions:{speaker_id:'1',source:'two_pass'}};
  send(final);send(final);await settle();
  assert.deepEqual(b.history.filter(m=>m.role==='user').map(m=>m.content),['第一段第二段','球场正在直播。请往下讲','双方进入加时']);
  assert.equal(audio.length,1);
});

test('word-time gaps alone, a correction, unrecognized audio, and an unconfirmed tool never trigger the shortcut',async t=>{
  for (const config of [{middle:1},{next:2},{next:0},{change:true}, {chat:()=>[{type:'tools',calls:[lookup]}]}]) {
    const {b,requests,audio,actions}=await gapTest(t,config);
    assert.equal(b.finalEnd,2400);
    assert.equal(audio.length,0);
    assert.equal(actions.length,0);
    assert.equal(requests.length,config.chat?2:1);
  }
});

test('a changing suffix can grow during a spoken preview but an edit to the proposed words cancels it',async t=>{
  for(const edit of [true,false]){
    const done=Promise.withResolvers();
    const {send,packet,requests,audio}=await gapTest(t,{chat:async function*(){await done.promise;yield {type:'text',text:'接着讲。'};}});
    send(packet(3,edit));
    done.resolve();await settle();
    assert.equal(requests.length,2);
    assert.equal(audio.length,edit?0:1);
  }
});

test('a second speaker arriving before the first sound keeps both turns and can take the floor',async t=>{
  for(const addressed of [false,true]){
    const go=Promise.withResolvers(),play=Promise.withResolvers();
    const judged=[];
    const {send,b,requests,audio,clears}=await sharedCall(t,{
      options:{onFloorAnswer:value=>{judged.push(value);return false;}},
      chat:async function*(_,i){
        if(i===1)await go.promise;
        yield {type:'text',text:i===1?'有三个站。':addressed?'末班车十点。':'-'};
      },
      speak:async (text,{onPcm})=>{onPcm(Buffer.alloc(640));if(text==='有三个站。')await play.promise;}
    });
    send(asr('背景一',0,1),asr('还有几站？',1200,2));
    send(asr(addressed?'那末班车呢？':'背景二',2400,1));
    assert.equal(requests.length,1);
    assert.equal(requests[0].signal.aborted,false);
    go.resolve();await settle();
    assert.equal(requests.length,2);
    assert.equal(requests[1].messages.findLast(m=>m.role==='assistant').content,'有三个站。');
    assert.equal(speakers(requests[1].messages.findLast(m=>m.role==='user').content)[0],'A');
    assert.equal(audio.length,addressed?2:1);
    assert.deepEqual(judged,[addressed]);
    assert.deepEqual(clears,addressed?['addressed']:[]);
    play.resolve();await settle();
    assert.equal(b.response,null);
  }
});

test('a deferred speaker must be included before dispatching a newly chosen operation',async t=>{
  const go=Promise.withResolvers();
  const {send,actions,requests}=await sharedCall(t,{
    chat:async function*(_,i){
      if (i===1) {await go.promise;yield {type:'tools',calls:[{...lookup,name:'exec'}]};}
      else yield {type:'text',text:'先不做。'};
    }
  });
  send(asr('在这里',0,1),asr('帮忙整理',1200,2));
  send(asr('我改主意了',2400,1));
  go.resolve();await settle();
  assert.equal(requests.length,2);
  assert.equal(requests[0].signal.aborted,true);
  assert.equal(requests[1].messages.at(-1).content.includes('我改主意了'),true);
  assert.deepEqual(actions,[]);
});

test('a previously heard aside cannot endlessly restart a joint floor decision',async t=>{
  const go=Promise.withResolvers();
  let weighing=true,revisions=0;
  const {b,send,requests,audio,actions}=await sharedCall(t,{
    options:{awaitingFloorAnswer:()=>weighing,scriptedPlaying:()=>true,
      onFloorRevision:()=>{revisions++;return true;},onFloorAnswer:()=>{weighing=false;return false;}},
    chat:async function*(_,i){
      if(i===2)await go.promise;
      yield {type:'text',text:i===2?'晚安。':'-'};
    }
  });
  send(asr('节目开头',0,1));await settle();
  b.playbackState(true);
  send(asr('节目里',1200,1),asr('明天见',2400,2),asr('广告一',3600,1));
  b.playbackState(false);
  send(asr('广告二',4800,1),asr('广告三',6000,null,false));
  assert.equal(requests.length,2);
  assert.equal(revisions,0);
  go.resolve();await settle();
  assert.equal(audio.length,1);
  assert.equal(requests.length,3);
  assert.equal(requests[2].messages.some(m=>m.content?.includes('广告二')),true);
  assert.equal(actions.length,0);
});

test('a confirmed other voice cannot release a pending write or a mixed batch',async t=>{
  for (const calls of [[{...lookup,name:'exec'}],[lookup,{id:'write',name:'exec',arguments:'{}'}]]){
    const {send,requests,actions}=await sharedCall(t,{
      chat:(_,i)=>i===1?[{type:'tools',calls}]:[{type:'text',text:'好。'}]});
    send(asr('广播',0,1),asr('帮我整理',1200,2),asr('插话',2400,null,false));await settle();
    send(asr('请等一下',2400,1));await settle();
    assert.equal(requests[0].signal.aborted,true);
    assert.equal(requests.length,2);
    assert.deepEqual(actions,[]);
  }
});

for (const name of ['exec','web_search']) test('an early result cannot start another '+name+' over a partial',async t=>{
  const {b,send,requests,actions}=await sharedCall(t,{embed,chat:(_,i)=>i===1?
    [{type:'tools',calls:[lookup]}]:i===2?[{type:'tools',calls:[{id:'write',name,arguments:'{}'}]}]:
    [{type:'text',text:'收到。'}]});
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('一',0,1),asr('查找列车',1200,2),asr('仍在说话',2400,null,false));
  await settle();b.sendAudio(track(1200,1));await settle();
  b.submitToolResult('lookup',{ok:true});await settle();
  b.sendAudio(track(1200,1));await settle();
  assert.equal(requests.length,2);
  assert.equal(actions.length,1);
  send(asr('等等',2400,1));await settle();
  assert.equal(requests[1].signal.aborted,true);
  assert.equal(requests.length,3);
  assert.deepEqual(actions.map(c=>c.name),['web_search']);
});

test('a search chosen after the next independent final sees both voices in the result with no duplicate search',async t=>{
  const go=Promise.withResolvers();
  const {b,send,requests,actions,audio}=await sharedCall(t,{chat:async function*(_,i){
    if (i===1){await go.promise;yield {type:'tools',calls:[lookup]};}
    else yield {type:'text',text:'明天有一场。'};
  }});
  send(asr('电视',0,1),asr('查比赛',1200,2));
  send(asr('球场',2400,1));go.resolve();await settle();
  assert.equal(requests.length,1);
  assert.equal(actions.length,1);
  b.submitToolResult('lookup',{ok:true});await settle();
  assert.equal(audio.length,1);
  assert.equal(requests.length,2);
  assert.equal(requests[1].messages.at(-1).role,'tool');
  assert.deepEqual(requests[1].messages.filter(m=>m.role==='user').flatMap(m=>phrases(m.content)),['电视','查比赛','球场']);
});

test('a dash belongs only to the earlier speaker, including with an actual pending floor verdict',async t=>{
  const go=Promise.withResolvers();
  const judged=[];
  const {b,send,requests,audio}=await sharedCall(t,{
    options:{awaitingFloorAnswer:()=>true,scriptedPlaying:()=>true,
      onFloorAnswer:value=>{judged.push(value);b.floorVerdict(value?'cut':'dropped');return true;}},
    chat:async function*(_,i){
      if (i===1)await go.promise;
      yield {type:'text',text:i===1?'-':'有两种。'};
    }
  });
  b.playbackState(true);
  send(asr('有声音',0,1),asr('有人过来',1200,2));
  send(asr('具体有几种？',2400,1));
  go.resolve();await settle();
  assert.equal(requests.length,2);
  assert.equal(requests.at(-1).messages.some(m=>m.content?.includes('具体有几种')),true);
  assert.deepEqual(judged,[true]);
  assert.equal(audio.length,1);
});

test('the original speaker survives either ordering of a search result and the next ASR final',async t=>{
  for (const first of [true,false]) {
    const go=Promise.withResolvers();
    const {b,send,requests,actions,audio}=await sharedCall(t,{chat:async function*(_,i){
      if (i===1) yield {type:'tools',calls:[lookup]};
      else if (i===2) {await go.promise;yield {type:'text',text:'比赛在明天。'};}
      else yield {type:'text',text:'-'};
    }});
    send(asr('播报一',0,1),asr('查一查',1200,2));await settle();
    send(asr('新闻',2400,null,false));
    if (first) b.submitToolResult('lookup',{ok:true});
    send(asr('新闻一',2400,1));
    if (!first) b.submitToolResult('lookup',{ok:true});
    await settle();
    const sent=requests[1].messages;
    assert.equal(sent.at(-1).role,'tool');
    assert.equal(sent.at(-1).tool_call_id,'lookup');
    assert.ok(sent.some(m=>m.role==='user' && m.content.includes('新闻一')));
    send(asr('新闻二',3600,1));
    assert.equal(requests.length,2);
    assert.equal(requests[1].signal.aborted,false);
    go.resolve();await settle();
    assert.equal(requests.length,3);
    assert.equal(actions.length,1);
    assert.equal(audio.length,1);
    const words=requests[2].messages.filter(m=>m.role==='user').flatMap(m=>phrases(m.content));
    assert.deepEqual(words,['播报一','查一查','新闻一','新闻二']);
  }
});

test('an overdue search sees the entire multi-speaker ASR packet before opening a waiting reply',async t=>{
  const {b,send,requests,actions,audio}=await sharedCall(t,{embed,
    chat:(_,i)=>i===1?[{type:'tools',calls:[lookup]}]:[{type:'text',text:'找到了。'}]});
  b.toolWaitMs=0;
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('球场',0,1),asr('查询比赛',1200,2));await settle();
  send(asr('场上',2400,1),asr('比赛',3600,null,false));await settle();
  assert.equal(requests.length,1);
  assert.equal(actions.length,1);
  b.submitToolResult('lookup',{ok:true});b.sendAudio(track(2400,1));await settle();
  assert.equal(requests.length,2);
  assert.equal(audio.length,1);
  assert.equal(requests[1].messages.find(m=>m.role==='tool').content,'{"ok":true}');
});

test('a fresh speaker asking a question while the search is overdue still gets a turn',async t=>{
  const {b,send,requests,audio}=await sharedCall(t,{
    chat:(_,i)=>i===1?[{type:'tools',calls:[lookup]}]:[{type:'text',text:'周六。'}]});
  b.toolWaitMs=0;
  send(asr('问一下',0,1),asr('查找比赛结果',1200,2));await settle();
  send(asr('今天周几？',2400,1));await settle();
  assert.equal(requests.length,2);
  assert.equal(audio.length,1);
});

// No further ASR events during the 1.2s return to the previous voice.
// The microphone keeps going. The other text may arrive much later.
async function openTail(t,{middle=2,tail=1,edit=false,chat,voice=true,afterCamera=false,playing=false,onlyOne=false,includeStart=true,search,stopAt,echo,options,late=0,script,gap=false,speak}={}){
  const h=await sharedCall(t,{embed,speak,options:{isPlaybackEcho:echo,...options},chat:(o,i)=>i===1?(search?[{type:'tools',calls:[lookup]}]:[{type:'text',text:'-'}]):
    chat?.(o,i)??[{type:'text',text:i===2?'听得见。':'-'}]});
  const {send,b}=h;
  b.voiced=(start,end,measure)=>measure?{voice:voice || start<5100}:true;
  b.speculateMs=60000;
  // In the search case the voice that returns originally requested the
  // lookup, so its own continuing audio keeps the result pending.
  const first=search?2:1, second=search?1:2;
  b.sendAudio(track(1200,first));b.sendAudio(track(1200,second));
  if(onlyOne)send(asr('开场。',0,first));
  else send(asr('开场。',0,first),asr(search?'查查列车。':'开始。',1200,second));
  await settle();
  if(afterCamera){b.yieldCall();b.sendAudio(track(400,1));b.hold(false);}
  if(script){b.speakProgress(script);await settle();}
  if(playing || stopAt)b.playbackState(true);
  if(stopAt){
    b.sendAudio(track(stopAt-2400,1));
    send({text:'前面',start_time:3000,end_time:stopAt,definite:false});
    b.playbackState(false);
    if(stopAt<4900)b.sendAudio(track(4900-stopAt,1));
  }else b.sendAudio(track(afterCamera?2100:2500,1));
  b.sendAudio(track(6100-Math.max(stopAt??0,4900),middle));
  const lead=['前面','的','声音'].map((w,i)=>asrWord(w,3050+775*i));
  const phrase=['这','句','能','听','见'].map((w,i)=>asrWord(w,5100+i*150));
  const packet=(n,prior=false)=>({start_time:3000,end_time:5100+n*150,definite:false,additions:{source:'stream'},
    text:'前面的声音。'+(prior && edit?'刚才说':'这句能听见'.slice(0,n)),
    words:[...lead,...phrase.slice(0,n).map((p,i)=>prior&&edit?{...p,text:'刚才说'[i]}:p)]});
  if(late)b.sendAudio(track(late,tail));
  if(includeStart)send(packet(3,true));
  if(gap){b.playbackState(false);b.playbackState(true);}
  send(packet(5));
  if(search==='done')b.submitToolResult('lookup',{value:123});
  b.sendAudio(track(late?20:1200,tail));await settle();
  b.sendAudio(track(120,tail));await settle();
  return {...h,packet};
}

test('the returning voice can confirm a stable embedded question with no more ASR packets, even after the camera',async t=>{
  for(const afterCamera of [false,true]){
    const {send,b,requests,diagnostics,audio,actions}=await openTail(t,{afterCamera});
    assert.equal(requests.length,2);
    assert.equal(audio.length,1);
    assert.equal(actions.length,0);
    assert.deepEqual(requests[1].messages.filter(m=>m.role==='user').map(m=>speakers(m.content)),[['A','B'],['A','B']]);
    assert.equal(diagnostics.filter(e=>e.kind==='handoff'&&e.via==='audio').length,1);
    const first={...asr('前面的声音。',3000,1),end_time:4700};
    const second={...asr('这句能听见？',4950,2),end_time:5890,words:[asrWord('这句能听见',5100)]};
    const last=asr('接着说。',5980,1);
    send(first,second,last);send(first,second,last);await settle();
    assert.deepEqual(b.history.filter(x=>x.role==='user').map(x=>x.content),['开场。开始。','前面的声音。这句能听见','接着说。']);
    assert.equal(audio.length,1);
  }
});

test('only the intro overlaps V: a verified new voice after playback can still speak, an echo cannot',async t=>{
  for(const [stopAt,echo,heard] of [[4750,false,true],[4750,true,false],[5200,false,false]]){
    const {requests,audio}=await openTail(t,{stopAt,echo:text=>echo && text==='这句能听见'});
    assert.equal(audio.length,heard?1:0,stopAt+' '+echo);
    if(heard)assert.equal(requests[1].messages.at(-1).content.includes('与 V 同时'),true);
  }
});

test('a fully overlapping question still needs the ordinary Ultra floor decision, a known voice and no echo',async t=>{
  for(const mode of ['answer','listen','echo','tool','unknown','single']){
    const position={said:'刚刚讲完的部分',ahead:'接下来的部分'},decisions=[];
    const {requests,b,audio,actions}=await openTail(t,{
      playing:true,onlyOne:mode==='single',middle:mode==='unknown'?3:2,
      options:{scriptedPlaying:()=>true,spokenSoFar:()=>position,
        isPlaybackEcho:text=>mode==='echo'&&text==='这句能听见',
        onFloorAnswer:toV=>{decisions.push(toV);return false;}},
      chat:()=>mode==='tool'?[{type:'tools',calls:[lookup]}]:
        [{type:'text',text:mode==='listen'?'-':'可以。'}]
    });
    assert.equal(actions.length,0);
    assert.deepEqual(decisions,mode==='answer'?[true]:[],mode);
    assert.equal(audio.length,decisions.length);
    if(['echo','single','unknown'].includes(mode))assert.equal(requests.length,1,mode);
    else{
      assert.equal(requests.length,2);
      assert.ok(requests[1].messages.at(-2).content.startsWith('【免提现场，你还在讲'));
      assert.deepEqual(requests[1].messages.at(-1),{role:'system',content:ultraFloorNote(position,true)});
      assert.equal(ultraFloorNote(null,true),null);
      assert.equal(requests[1].messages.at(-2).content.includes('与 V 同时'),true);
    }
    if(mode!=='answer')assert.equal(b.finalEnd,mode==='single'?1200:2400);
  }
});

test('a stalled transcript alone cannot force a handoff or authorize a tool',async t=>{
  for(const c of [{onlyOne:true},{middle:1},{tail:2},{tail:0},{middle:0},{edit:true},{voice:false},
    {playing:true},{includeStart:false},{chat:()=>[{type:'tools',calls:[lookup]}]},{chat:()=>[{type:'text',text:'-'}]}]){
    const {actions,audio,diagnostics,requests}=await openTail(t,c);
    assert.equal(actions.length,0);
    assert.equal(audio.length,0,JSON.stringify(c));
    assert(!diagnostics.some(e=>e.kind==='handoff'));
    assert.equal(requests.length,c.chat?2:1);
  }
});

test('a new word, playback, a real final or the camera can supersede a pending audio boundary',async t=>{
  for(const change of ['edit','extend','playback','final','hold']){
    const go=Promise.withResolvers();
    const {send,b,packet,requests,audio,diagnostics}=await openTail(t,{chat:async function*(_,i){
      if(i===2)await go.promise;
      yield {type:'text',text:i===2?'可以。':'-'};
    }});
    assert.equal(requests.length,2);
    if(change==='edit')send({...packet(5),text:'前面的声音。新的一句话'});
    if(change==='extend')send({...packet(5),text:packet(5).text+'吗',end_time:6150,words:[...packet(5).words,asrWord('吗',5900)]});
    if(change==='playback')b.playbackState(true);
    if(change==='final')send({...packet(5),definite:true,additions:{speaker_id:'1'}});
    if(change==='hold')b.yieldCall();
    go.resolve();await settle();
    assert(!diagnostics.some(e=>e.kind==='handoff'),change);
    assert.equal(audio.length,0,change);
  }
});

test('a confirmed calendar read and web search can proceed as one batch over a different voice',async t=>{
  const calendar={name:'feishu_calendar',id:'cal',arguments:'{}'};
  for(const mode of ['audio','final','same','write']) {
    const {b,send,actions,requests,audio,diagnostics}=await sharedCall(t,{embed,chat:(_,i)=>i===1?
      [{type:'tools',calls:[calendar,lookup,...(mode==='write'?[{name:'delegate_to_v',id:'send',arguments:'{}'}]:[])]}]:
      [{type:'text',text:i===2?'已返回。':'-'}]});
    b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
    send(asr('背景声音。',0,1),asr('明天的会议和天气呢？',1200,2),asr('继续',2400,null,false));
    await settle();assert.deepEqual(actions,[]);
    if(mode==='final')send(asr('另一段旁话。',2400,1));
    else b.sendAudio(track(1200,mode==='same'?2:1));
    await settle();
    assert.deepEqual(diagnostics.find(e=>e.kind==='final').spanLagsMs,[1200,0]);
    if(mode==='same'||mode==='write'){
      assert.deepEqual(actions,[]);
      send(asr('先等等。',2400,2));await settle();
      assert.equal(requests[0].signal.aborted,true);
      assert.deepEqual(actions,[]);
    }else{
      assert.deepEqual(actions.map(a=>a.name),['feishu_calendar','web_search']);
      b.submitToolResult('lookup',{ok:true});await settle();
      assert.equal(requests.length,1);
      b.submitToolResult('cal',{error:'fixture'});await settle();
      assert.equal(audio.length,1);
      assert.deepEqual(requests[1].messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['cal','lookup']);
    }
  }
});

test('a completed lookup joins the spoken handoff once, with no second tool or pending operation consumed',async t=>{
  for(const mode of ['done','pending','ask-again','silence']){
    const {b,actions,requests,audio,diagnostics,send}=await openTail(t,{
      search:mode==='pending'?'pending':'done',
      chat:(_,i)=>i===2 && mode==='ask-again'?[{type:'tools',calls:[{...lookup,id:'next'}]}]:
        i===2 && mode==='silence'?[{type:'text',text:'-'}]:[{type:'text',text:'听到了。'}]
    });
    assert.equal(actions.length,1,mode);
    assert.equal(requests.length,mode==='pending'?1:2,mode);
    assert.equal(audio.length,mode==='done'?1:0,mode);
    assert.equal(diagnostics.filter(e=>e.kind==='handoff').length,mode==='done'?1:0,mode);
    if(mode==='pending'){
      assert(b.calls.get('lookup'));
      continue;
    }
    const messages=requests[1].messages;
    assert.equal(messages.filter(m=>m.role==='tool'&&m.content==='{"value":123}').length,1);
    assert.equal(phrases(messages.at(-1).content).at(-1),'这句能听见');
    if(mode==='done'){
      b.sendAudio(track(1000,1));await settle();
      assert.equal(b.deferredResult,null);
      assert.equal(b.history.filter(m=>m.role==='assistant'&&m.content).length,1);
      assert.equal(requests.length,2);
    }else{
      assert.equal(b.deferredResult.receiptId,'lookup');
      send(asr('继续说。',6300,1));await settle();
      assert.equal(requests.length,3);
      assert.equal(actions.length,1);
      assert.equal(audio.length,1);
    }
  }
});

for (const first of ['silence','echo','unvoiced audio']) test(first+' cannot monopolize the rest of a long ASR packet',async t=>{
  const reviewed=first==='silence'?2:1;
  const {b,send,packet,requests,audio,diagnostics}=await openTail(t,{
    echo:text=>first==='echo' && text==='这句能听见',voice:first!=='unvoiced audio',
    chat:(_,i)=>[{type:'text',text:i===reviewed?'-':'可以继续。'}]
  });
  b.voiced=(_a,_b,measure)=>measure?{voice:true}:true;
  assert.equal(requests.length,reviewed);
  assert.equal(audio.length,0);
  b.sendAudio(track(1180,1));b.sendAudio(track(1200,2));
  const earlier=packet(5);
  const words=[asrWord('节目',6550),asrWord('继续',7960)];
  const next=['能','接','着','讲','吗'].map((w,i)=>asrWord(w,8800+150*i));
  for(const n of [3,5])send({...earlier,end_time:8800+n*150,
    text:earlier.text+'。节目继续。'+'能接着讲吗'.slice(0,n),
    words:[...earlier.words,...words,...next.slice(0,n)]});
  b.sendAudio(track(1200,1));await settle();
  b.sendAudio(track(120,1));await settle();
  assert.equal(audio.length,1);
  assert.equal(requests.length,reviewed+1);
  const content=requests.at(-1).messages.at(-1).content;
  assert.deepEqual(speakers(content),['A','B','A','B']);
  assert.equal(phrases(content).join(''),earlier.text+'。节目继续。能接着讲吗');
  assert.equal(diagnostics.filter(e=>e.kind==='handoff').length,1);
});

test('only an explicit quiet decision separates consecutive speakers for Ultra, without rewriting history',async t=>{
  const {send,requests,b,audio}=await sharedCall(t,{chat:(_,i)=>[{type:'text',text:i===1?'好的。':i<4?'-':'听到了。'}]});
  send(asr('前一位。',0,1),asr('能开讲吗？',1200,2));await settle();
  send(asr('旁边说话。',2400,1));await settle();
  assert.equal(b.messagesWith().at(-1).role,'user','never prefill a model response');
  assert.equal(b.messagesWith({role:'system',content:'metadata'}).some(m=>m.content==='-'),false);
  send(asr('他还在说话。',3600,1));await settle();
  const extra=b.messagesWith({role:'user',content:'再说一遍？'});
  assert.deepEqual(extra.slice(-5).map(m=>m.role),['user','assistant','user','assistant','user']);
  assert.equal(extra.filter(m=>m.content==='-').length,2);
  send(asr('请也给我讲一下。',4800,1));await settle();
  assert.deepEqual(requests.at(-1).messages.slice(-5).map(m=>m.role),['user','assistant','user','assistant','user']);
  assert.equal(speakers(requests.at(-1).messages.at(-1).content)[0],'A');
  assert.equal(b.history.some(m=>m.content==='-'),false);
  assert.equal(audio.length,2);
});

test('a single voice and an unfinished sentence do not add silent decisions to the conversation',async t=>{
  for(const same of [false,true]) {
    const {send,requests}=await sharedCall(t,{chat:(_,i)=>[{type:'text',text:i===1?(same?'-':'…'):'可以。'}]});
    if(same)send(asr('嗯。',0,1));
    else send(asr('另一位。',0,1),asr('我想说的',1200,2));
    await settle();send(asr('还有这个。',2400,same?1:2));await settle();
    assert.equal(requests.length,2);
    assert(!requests[1].messages.some(m=>m.role==='assistant'));
  }
});

test('the audio clock already contains the returning voice when stable ASR packets arrive late',async t=>{
  for (const [late,spoken] of [[4200,1],[6100,0],[340,0]]) {
    const {audio,requests,actions}=await openTail(t,{late});
    assert.equal(audio.length,spoken,String(late));
    assert.equal(requests.length,1+spoken);
    assert.equal(actions.length,0);
  }
  for (const invalid of [{middle:1},{tail:2},{edit:true},{includeStart:false},{voice:false}]){
    const {audio,requests}=await openTail(t,{late:4200,...invalid});
    assert.equal(requests.length,1,JSON.stringify(invalid));
    assert.equal(audio.length,0);
  }
});

test('a playback buffer gap in the same reply does not reset the verified interruption',async t=>{
  for (const mode of ['gap','draining','both','unknown','echo']) {
    const pending=Promise.withResolvers(), decisions=[];
    const script=mode==='unknown'?undefined:'下一站是博物馆。';
    const {requests,audio,actions}=await openTail(t,{
      script,playing:true,gap:mode!=='draining',
      speak:async (text,{onPcm})=>{
        onPcm(Buffer.alloc(960));
        if(text===script && ['draining','both'].includes(mode))await pending.promise;
      },
      options:{scriptedPlaying:()=>true,isPlaybackEcho:s=>mode==='echo'&&s==='这句能听见',
        onFloorAnswer:value=>{decisions.push(value);return false;}}
    });
    pending.resolve();await settle();
    const accepted=!['unknown','echo'].includes(mode);
    assert.deepEqual(decisions,accepted?[true]:[],mode);
    assert.equal(requests.length,accepted?2:1,mode);
    assert.equal(audio.length,Number(Boolean(script))+Number(accepted),mode);
    assert.equal(actions.length,0,mode);
  }
});

const memoryRead={id:'memory',name:'memory_search',arguments:'{}'};

for (const shape of ['caller last','returning voice','playing']) test('a confirmed memory lookup survives '+shape+' with continuous speech',async t=>{
  const verdicts=[];
  const {b,send,requests,actions,audio,diagnostics}=await sharedCall(t,{embed,
    options:{scriptedPlaying:()=>true,awaitingFloorAnswer:()=>true,
      onFloorAnswer:yes=>{verdicts.push(yes);return false;}},
    chat:(_,i)=>i===1?[{type:'text',text:'-'}]:i===2?[{type:'tools',calls:[memoryRead]}]:[{type:'text',text:'已经验过了。'}]});
  b.sendAudio(track(1200,1));
  send(asr('前一段播音',0,1));await settle();
  if(shape==='playing')b.playbackState(true);
  const ids=shape==='caller last'?[2,1,2]:shape==='playing'?[1,2,1]:[2,1];
  const spans=ids.map((id,i)=>{
    b.sendAudio(track(1200,id));
    return asr(id===1?'直播还在继续':'上次的进展呢？',1200*(i+1),id);
  });
  const end=1200*(1+ids.length);
  send(...spans,asr('接着说',end,null,false));await settle();
  if(shape==='playing')b.playbackState(false);
  assert.deepEqual(actions,[]);
  b.sendAudio(track(1200,1));await settle();
  assert.deepEqual(actions.map(a=>a.name),['memory_search']);
  b.submitToolResult('memory',{results:[]});await settle();
  assert.equal(audio.length,1);
  assert.equal(requests.filter(o=>o.messages.at(-1).role==='tool').length,1);
  assert.deepEqual(verdicts,shape==='playing'?[true]:[]);
  assert.deepEqual(diagnostics.filter(e=>e.kind==='continued').map(e=>e.via),['search','result']);
});

test('a new read after an early receipt needs a fresh final and keeps the first question through another aside',async t=>{
  const next={...memoryRead,id:'follow-up'};
  const {b,send,requests,actions,audio}=await sharedCall(t,{embed,chat:(_,i)=>
    i===1?[{type:'tools',calls:[lookup]}]:i<4?[{type:'tools',calls:[next]}]:[{type:'text',text:'两项都已查到。'}]});
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('播音',0,1),asr('查一下比赛',1200,2),asr('播报',2400,null,false));await settle();
  b.sendAudio(track(1200,1));await settle();
  b.submitToolResult('lookup',{results:[]});await settle();
  b.sendAudio(track(1200,1));await settle();
  assert.deepEqual(actions.map(a=>a.name),['web_search']);
  send(asr('播报',2400,1),asr('新播报',3600,null,false));await settle();
  assert.equal(requests[1].signal.aborted,true);
  assert.equal(requests[2].messages.some(m=>m.content?.includes('播报')),true);
  b.sendAudio(track(1200,1));await settle();
  assert.deepEqual(actions.map(a=>a.name),['web_search','memory_search']);
  b.submitToolResult('follow-up',{results:[]});await settle();
  assert.equal(audio.length,1);
  assert.deepEqual(requests.at(-1).messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['lookup','follow-up']);
});

test('a mixed speaker packet ending with a possible correction does not dispatch a stale read',async t=>{
  for (const prior of ['answered','missing','unrelated']) {
    const {b,send,actions}=await sharedCall(t,{embed,chat:(_,i)=>i===1&&prior!=='missing'?
      [{type:'text',text:prior==='answered'?'是的。':'-'}]:[{type:'tools',calls:[memoryRead]}]});
    b.sendAudio(track(1200,1));
    if(prior!=='missing'){send(asr('开头',0,prior==='unrelated'?2:1));await settle();}
    b.sendAudio(track(1200,2));b.sendAudio(track(1200,1));
    send(asr('前半句',1200,2),asr('接着说',2400,1),asr('等',3600,null,false));await settle();
    b.sendAudio(track(1200,1));await settle();
    assert.deepEqual(actions,[]);
  }
});

test('per-speaker lag uses the last timed word even when the ASR segment trails into background audio',async t=>{
  const {b,send,diagnostics}=await sharedCall(t);
  b.sendAudio(track(12800,1));
  send({...asr('正在播报',0,1),words:[{end_time:1400}]},
    {...asr('进展怎样',1200,2),end_time:12000,words:[{end_time:3600}]});
  const final=diagnostics.find(e=>e.kind==='final');
  assert.deepEqual(final.spanLagsMs,[11600,9200]);
  assert.equal(final.recognitionLagMs,9200);
});

test('recognizer pauses never advance the mic clock, even for cumulative, overlapping or late packets',()=>{
  const clock=recognitionClock();
  const early=[asr('第一段',0,1)];
  assert.equal(clock.restore(early,-1),early);
  const pad=clock.pause(2000,700);
  assert.equal(pad.length,700*32);
  assert.equal(pad.some(Boolean),false);
  clock.pause(4000,700);
  const late={...asr('第二段',1700,2),end_time:5600,words:[
    {start_time:1990,end_time:2020},{start_time:2450,end_time:3000},
    {start_time:4400,end_time:4800},{start_time:5400,end_time:5600}
  ]};
  const [mapped]=clock.restore([...early,late],1200);
  assert.equal(mapped.start_time,1700);
  assert.equal(mapped.end_time,4200);
  assert.deepEqual(mapped.words.map(w=>[w.start_time,w.end_time]),[[1990,2000],[2000,2300],[3700,4000],[4000,4200]]);
  assert.equal(late.words.at(-1).end_time,5600);
});

async function endpointFixture(t,{previous=2,tail=1,firstOnly=false,stale=false,reset=false,hold=false,identical=false,arriving=false}={}){
  const pauses=[];
  const work=Promise.withResolvers();
  let delayed=false;
  const r=observeRoom({tracker:{push(){},overlaps:()=>[],close(){},
    embed:async pcm=>{if(delayed)await work.promise;return embed(pcm);}},
    pauseAsr:(at,end)=>{pauses.push({at,end});return true;}});
  t.after(()=>r.close());
  const push=(ms,id)=>r.push(track(ms,id),false,false);
  function final(id,start){
    push(1200,id);
    const u=asr('对话',start,id);
    r.hear({utterance:u,text:u.text,start,end:start+1200,final:true});
    r.accepted('id'+start);
  }
  final(arriving||firstOnly?1:2,0);final(arriving?2:1,1200);await settle();
  function update(last,end){
    const words=Array.from(last).map((text,i)=>({text,start_time:2400+i*600,end_time:3000+i*600}));
    const u={...asr(last,2400,null,false),end_time:end,words,additions:{source:'stream'}};
    r.hear({utterance:u,text:last,start:2400,end,final:false});
  }
  push(1800,previous);update(identical?'另外一':'一二三',4200);
  push(600,previous);update('一二三四',4800);
  push(1200,tail);await settle();assert.deepEqual(pauses,[]);
  delayed=true;
  push(600,tail);
  if(stale)update('一二三四五',6600);
  if(reset)r.reset();
  if(hold)r.close();
  work.resolve();await settle();push(300,tail);await settle();
  return pauses;
}

test('a stalled multi-speaker stream can request a real ASR final once, without making a turn',async t=>{
  assert.deepEqual(await endpointFixture(t),[{at:6600,end:4800}]);
  for(const options of [{firstOnly:true},{arriving:true},{tail:2},{tail:0},{previous:0},{stale:true},{reset:true},{hold:true},{identical:true}])
    assert.deepEqual(await endpointFixture(t,options),[],JSON.stringify(options));
});

test('separate the first speakable clause, remaining synthesis and queue time in room measurements',async t=>{
  let at=0;
  const diagnostics=[];
  const b=new UltraVoiceBridge({instructions:'',tools:[],inputSampleRate:16000,onDiagnostic:e=>diagnostics.push(e)},
    {now:()=>at,room:()=>({push(){},overlaps(){return [];},close(){}}),
     createAsr:()=>({connect:async()=>{},append(){},close(){}}),
     chat:async function*(){at+=110;yield {type:'text',text:'可以'};at+=30;yield {type:'text',text:'呀。'};},
     speak:async(_,{onPcm})=>{at+=250;onPcm(Buffer.alloc(640));at+=40;}});
  t.after(()=>b.close());await b.connect();
  b.utteranceEnded('你好');await settle();
  const d=diagnostics.find(e=>e.stage==='ultra-turn');
  assert.equal(d.firstTextMs,110);
  assert.deepEqual([d.firstPieceMs,d.synthesisWaitMs,d.audioQueueMs],[140,250,40]);
});

test('a caller in the middle of a joint packet can still correct a memory question',async t=>{
  for(const withLead of [false,true]){
    const {b,send,actions,requests}=await sharedCall(t,{embed,chat:(_,i)=>i===2?
      [{type:'tools',calls:[memoryRead]}]:[{type:'text',text:'-'}]});
    b.sendAudio(track(1200,1));
    send(asr('播音开始',0,1));await settle();
    const ids=withLead?[1,2,1]:[2,1], end=(1+ids.length)*1200;
    const parts=ids.map((id,i)=>{
      b.sendAudio(track(1200,id));
      return asr(id===2?'查一下之前的课程':'播报',1200*(1+i),id);
    });
    send(...parts,asr('等',end,null,false));await settle();
    b.sendAudio(track(1200,2));await settle();
    assert.deepEqual(actions,[]);
    send(asr('先不用了',end,2));await settle();
    assert.equal(requests[1].signal.aborted,true);
    assert.deepEqual(actions,[]);
    assert.ok(requests.at(-1).messages.at(-1).content.includes('先不用了'));
  }
});

test('a held second search can request a real endpoint at a mic pause, never execute from the hint',async t=>{
  for(const mode of ['lookup','write','unknown','continued','hold']){
    const next={...memoryRead,id:'second',name:mode==='write'?'exec':'memory_search'};
    const {b,send,actions,requests,diagnostics}=await sharedCall(t,{embed,chat:(_,i)=>i===1?
      [{type:'tools',calls:[lookup]}]:i===2?[{type:'tools',calls:[next]}]:[{type:'text',text:'明白了。'}]});
    const sent=[];
    b.asr.append=p=>sent.push(p);
    let gap=false;
    b.voiced=(start,end,measure)=>measure?
      {voice:true,voicedMs:gap && end-start<=240?0:240}:true;
    b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
    send(asr('旁白',0,1),asr('查列车',1200,2),asr('接着',2400,null,false));
    await settle();b.sendAudio(track(1200,1));await settle();
    b.submitToolResult('lookup',{ok:true});await settle();
    assert.equal(actions.length,1);
    b.sendAudio(track(1200,mode==='unknown'?0:1));await settle();
    if(mode==='hold')b.yieldCall();
    gap=mode!=='continued';
    b.sendAudio(track(240,0));await settle();
    b.sendAudio(track(240,0));await settle();
    const pauses=sent.filter(p=>p.length===700*32);
    assert.equal(pauses.length,Number(mode==='lookup'),mode);
    assert.equal(diagnostics.filter(e=>e.kind==='endpoint').length,pauses.length);
    assert.equal(actions.length,1);
    if(mode==='lookup'){
      // The ASR response arrives on its longer clock. Only this real
      // final can replace the incomplete second request.
      send({...asr('不用查别的了',2400,2),end_time:5900});await settle();
      assert.equal(b.finalEnd,5200);
      assert.equal(requests[1].signal.aborted,true);
      assert.equal(actions.length,1);
      assert.ok(requests.at(-1).messages.at(-1).content.includes('不用查别的了'));
    }
  }
});

test('the first interjection can request ASR segmentation without guessing a second identity',async t=>{
  for(const mode of ['return','quiet','one-window','third','noise','gap','playing','hold']){
    const hints=[],events=[];
    const r=observeRoom({tracker:{push(){},close(){},overlaps:()=>[],embed},
      listening:e=>events.push(e),pauseAsr:(at,last)=>{hints.push([at,last]);return true;}});
    t.after(()=>r.close());
    const push=(ms,id)=>r.push(track(ms,id),false,false);
    for(const start of [0,2400]){
      push(2400,1);
      const u={...asr('前一段',start,1),end_time:start+2400};
      r.hear({start,end:u.end_time,text:u.text,utterance:u,final:true});
      r.accepted('turn-'+start);
    }
    if(mode==='gap')push(2400,0);
    const start=mode==='gap'?7200:4800;
    function update(text){
      const words=Array.from(text).map((text,i)=>({text,start_time:start+i*600,end_time:start+(i+1)*600}));
      const end=words.at(-1).end_time;
      const u={start_time:start,end_time:end,text,words,definite:false,additions:{source:'stream'}};
      r.hear({start,end,text,utterance:u,final:false,playing:mode==='playing'});
    }
    push(1800,mode==='quiet'||mode==='one-window'?1:mode==='noise'?0:2);
    const middle=mode==='quiet'?1:mode==='noise'?0:2;
    push(1200,middle);
    update('请帮忙查一');
    push(600,middle);
    update('请帮忙查一下');
    push(1800,mode==='third'?2:1);
    if(mode==='hold')r.reset();
    await settle();
    assert.deepEqual(hints,mode==='return'?[[10200,8400]]:[],mode);
    assert.equal(r.multiple(),false);
    assert.deepEqual(events.filter(e=>e.kind==='participant').map(e=>e.person),[1,1]);
  }
});

test('ongoing words from the other speaker cannot barge into synthesis of a verified answer',async t=>{
  const start=Promise.withResolvers(),release=Promise.withResolvers(),go=Promise.withResolvers();
  const {send,b,audio,clears,actions}=await sharedCall(t,{
    local:(s,e)=>[{ms:e-s,segment:{speakerId:s===1200?'request':'broadcast',id:s}}],
    chat:async function*(_,i){
      if(i===1)await go.promise;
      yield {type:'text',text:i===1?'还有三站。':'-'};
    },
    speak:async(_,{onPcm})=>{start.resolve();await release.promise;onPcm(Buffer.alloc(960));}
  });
  send(asr('站内广播',0,1),asr('还有几站',1200,2));
  send(asr('旅客请注意',2400,1));
  go.resolve();await start.promise;await settle();
  send(asr('请勿靠近',3600,null,false));
  assert.equal(b.input.competing,true);
  release.resolve();await settle();
  assert.equal(audio.length,1);
  assert.deepEqual(clears,[]);
  assert.deepEqual(actions,[]);
});

test('the acoustic return needs agreement from the actual speaker spans to protect a question',async t=>{
  for(const mode of ['aligned','different','changed','correction']){
    const pulses=[];
    const r=observeRoom({tracker:{push(){},close(){},overlaps:()=>[],embed},
      pauseAsr:(at,end)=>{pulses.push([at,end]);return true;},listeningForChange:()=>true});
    t.after(()=>r.close());
    const push=(ms,id)=>r.push(track(ms,id),false,false);
    for(const start of [0,2400]){
      push(2400,1);
      const u={...asr('播报',start,1),end_time:start+2400};
      r.hear({start,end:u.end_time,text:u.text,utterance:u,final:true});
      r.accepted('earlier'+start);
    }
    for(const text of ['最近进展如','最近进展如何']){
      push(text.length===5?3000:600,2);
      const words=Array.from(text).map((text,i)=>({text,start_time:4800+i*600,end_time:5400+i*600}));
      const u={start_time:4800,end_time:words.at(-1).end_time,text,words,definite:false,additions:{source:'stream'}};
      r.hear({start:4800,end:u.end_time,text,utterance:u,final:false});
    }
    push(1800,1);await settle();
    assert.equal(pulses.length,1);
    const split=mode==='changed'?7500:8400;
    const side=mode==='different'?3:1;
    const parts=[{start:4800,end:split,wordEnd:split,code:2,text:'最近进展如何'},
      {start:split,end:10200,wordEnd:10200,code:side,text:'播报结束'}];
    r.hear({start:4800,end:10200,text:'最近进展如何播报结束',utterance:{parts},final:true});
    const origin=r.accepted('question');
    const next=mode==='correction'?2:side;
    const u=asr('补充',10200,next);
    r.hear({start:10200,end:11400,text:u.text,utterance:u,final:true});
    assert.equal(r.changed(origin,true),mode==='aligned',mode);
  }
});

async function overlappingRead(t,second,{fresh=false}={}) {
  const h=await sharedCall(t,{embed,chat:(o,i)=>{
    if (i===1) return [{type:'tools',calls:[memoryRead]}];
    if (i===2) return second(o);
    if (fresh && i===3) return [{type:'tools',calls:[{...lookup,id:'fresh'}]}];
    return [{type:'text',text:'两条记录都在。'}];
  }});
  const {b,send,actions}=h;
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('现场播报',0,1),asr('查一下进度',1200,2),asr('现场',2400,null,false));await settle();
  b.sendAudio(track(1200,1));await settle();
  assert.deepEqual(actions.map(a=>a.callId),['memory']);
  b.calls.get('memory').started=-10000;
  send(asr('现场的声音',2400,1));await settle();
  return h;
}

for(const ordering of ['result first','proposal first','new search'])test('a search crossing the same ASR input reviews its receipt before another read: '+ordering,async t=>{
  const ready=Promise.withResolvers(),fresh=ordering==='new search';
  if (ordering!=='result first') ready.resolve();
  const {b,actions,requests,audio,clears}=await overlappingRead(t,async function*(){
    await ready.promise;
    yield {type:'tools',calls:[{...memoryRead,id:'stale'}]};
  },{fresh});
  assert.equal(requests.length,2);
  assert.deepEqual(actions.map(a=>a.callId),['memory']);
  b.submitToolResult('memory',{found:true});
  ready.resolve();await settle();await settle();
  assert.equal(requests.length,3);
  const reviewed=requests[2].messages;
  assert.ok(reviewed.some(m=>m.role==='user' && m.content.includes('现场的声音')));
  assert.equal(reviewed.at(-1).tool_call_id,'memory');
  assert.deepEqual(actions.map(a=>a.callId),fresh?['memory','fresh']:['memory']);
  if(fresh) {b.submitToolResult('fresh',{found:true});await settle();}
  assert.equal(audio.length,1);
  assert.deepEqual(clears,[]);
  assert.equal(b.calls.size,0);
});

test('a fresh spoken answer still starts while the previous search is in flight',async t=>{
  const {audio,actions}=await overlappingRead(t,()=>[{type:'text',text:'听得见。'}]);
  assert.equal(audio.length,1);
  assert.equal(actions.length,1);
});

test('a slow first lookup cannot block a new search indefinitely',async t=>{
  const ready=Promise.withResolvers();
  const {b,actions}=await overlappingRead(t,async function*(){
    await ready.promise;yield {type:'tools',calls:[lookup]};
  });
  b.toolWaitMs=10;
  ready.resolve();await settle();
  assert.equal(actions.length,1);
  await new Promise(resolve=>setTimeout(resolve,35));
  assert.deepEqual(actions.map(a=>a.callId),['memory','lookup']);
});

test('hanging up during an overlapping search cannot dispatch its proposed follow-up',async t=>{
  const {b,actions,requests,audio}=await overlappingRead(t,()=>[{type:'tools',calls:[lookup]}]);
  assert.equal(actions.length,1);
  b.close();
  b.submitToolResult('memory',{found:true});
  await settle();
  assert.equal(actions.length,1);
  assert.equal(requests.length,2);
  assert.equal(audio.length,0);
});

test('a newer correction while the result is racing a proposed read stays in the reviewed turn',async t=>{
  const {b,send,actions,requests,audio}=await overlappingRead(t,()=>[{type:'tools',calls:[lookup]}]);
  send(asr('我改一下',3600,null,false));
  b.submitToolResult('memory',{found:true});await settle();
  assert.equal(actions.length,1);
  assert.equal(audio.length,0);
  send(asr('我改一下，问下一项',3600,2));await settle();
  assert.equal(actions.length,1);
  assert.equal(audio.length,1);
  assert.ok(requests.at(-1).messages.some(m=>m.content?.includes('问下一项')));
  assert.ok(requests.at(-1).messages.some(m=>m.tool_call_id==='memory'));
});

const operation=(id,name='unseen_fixture',args='{}')=>({id,name,arguments:args});
const propose=(...calls)=>[{type:'tools',calls}];
const wordsOf=text=>[{type:'text',text}];
const line=(b,id,text='结果准备好了。')=>b.completeBackgroundTool(id,{result:text},{script:true,spokenText:text});
const again=async()=>{await settle();await settle();};

// Scheduling is derived only from local definitions, never arguments,
// missing schemas or a name that happens to be familiar to the bridge.
for(const policy of ['declared read','unknown','borrowed name','mixed'])test('unseen capability behind a partial: '+policy,async t=>{
  const name=policy==='borrowed name'?'web_search':'unseen_fixture';
  const batch=[operation('inv',name,'{"readOnly":true}')];
  if(policy==='mixed')batch.push(operation('other','write_fixture'));
  const tools=[{name,...(policy==='declared read'||policy==='mixed'?{[readOnly]:true}:{})},{name:'write_fixture'}];
  const {b,send,actions,audio,requests}=await sharedCall(t,{embed,options:{tools},
    chat:(_,i)=>i===1?propose(...batch):wordsOf('明白了。')});
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('路过的同事。',0,1),asr('帮我核对一下。',1200,2),asr('那边',2400,null,false));
  await again();
  assert.deepEqual(actions,[]);
  b.sendAudio(track(1200,1));await again();
  assert(!JSON.stringify(requests[0].tools).includes('readOnly'));
  if(policy==='declared read'){
    assert.equal(actions.length,1);
    b.submitToolResult('inv',{value:94});await again();
    assert.equal(requests.at(-1).messages.at(-1).tool_call_id,'inv');
    assert.equal(audio.length,1);
  }else{
    assert.deepEqual(actions,[]);
    send(asr('先停下，我说错了。',2400,2));await again();
    assert.deepEqual(actions,[]);
    assert(requests[0].signal.aborted);
  }
});

test('a silent dispatch can acknowledge once but cannot run its tool again with a new id',async t=>{
  const {b,actions,send,requests,audio}=await sharedCall(t,{chat:(_,n)=>n===1?propose(operation('once')):
    [...wordsOf('好，我看看。'),...propose(operation('retry'))]});
  send(asr('找找看。',0,1));await again();
  b.beginBackgroundTool('once');b.beginBackgroundTool('once');await again();
  assert.deepEqual(requests[1].tools,[]);
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).status,'working');
  assert.deepEqual(actions.map(a=>a.callId),['once']);
  assert.equal(requests.length,2);
  line(b,'once');line(b,'once');await again();
  assert.equal(audio.length,2);
  assert.equal(b.calls.running,0);
  assert.equal(b.history.filter(m=>m.tool_call_id==='once').length,1);
  assert.equal(JSON.parse(b.history.find(m=>m.tool_call_id==='once').content).status,'completed');
});

test('a completed report is an actual tool result with the original question, never an ASR continuation',async t=>{
  const id='task01',question='核对那批货。',result='周二发出了，预计周四到。';
  const {b,requests,send,audio}=await sharedCall(t,{chat:(_,n)=>n===1?[...wordsOf('这就核对。'),...propose(operation(id))]:wordsOf(n===2?'-':n===3?'还在等。':result)});
  send(asr(question,0,1));await again();b.beginBackgroundTool(id);
  send(asr('第三局开始。',1400,2));await again();
  send(asr('找到了吗？',2800,1));await again();
  assert.equal(JSON.parse(requests.at(-1).messages.find(m=>m.tool_call_id===id).content).status,'working');
  const count=new Set(audio).size;
  b.completeBackgroundTool(id,{result},{whole:true,shown:true});await again();
  const {messages}=requests.at(-1);
  assert.equal(messages.at(-1).role,'tool');
  assert.equal(messages.at(-1).tool_call_id,id);
  assert.equal(messages.at(-2).tool_calls[0].id,id);
  assert.equal(JSON.parse(messages.at(-1).content).result,result);
  assert.equal(messages.filter(m=>m.tool_call_id===id).length,1);
  assert.equal(messages.filter(m=>m.role==='user'&&m.content.includes(question)).length,1);
  assert.equal(messages.filter(m=>m.role==='system'&&m.content.includes(result)).length,0);
  assert(!messages.some(m=>m.content?.includes('{"asr"')||m.content?.includes('speaker_id')));
  assert(!messages.some(m=>m.content?.includes('"working"')));
  assert.equal(requests.length,4);
  assert.equal(new Set(audio).size,count+1);
});

for(const order of ['arrival first','voice first','still talking','same voice'])test('an unknown long-running tool returns while the room is talking: '+order,async t=>{
  const id='delayed',spoken=[];
  const {b,send,requests,actions}=await sharedCall(t,{embed,chat:(_,i)=>i===1?[...wordsOf('我看一下。'),...propose(operation(id))]:wordsOf('好的，听你的。'),
    speak:async(text,{onPcm})=>{spoken.push(text);onPcm(Buffer.alloc(640));}});
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('直播节目',0,1),asr('请查一下',1200,2));await again();b.beginBackgroundTool(id);
  if(order==='still talking')b.playbackState(true);
  send(asr('在场',2400,null,false));
  if(order==='arrival first')line(b,id);
  b.sendAudio(track(1200,order==='same voice'?2:1));await again();
  if(order!=='arrival first')line(b,id);
  await again();
  if(order==='still talking'){
    assert.deepEqual(spoken,['我看一下。']);
    b.playbackState(false);
    b.sendAudio(track(260,1));await again();
  }
  if(order==='same voice'){
    assert.deepEqual(spoken,['我看一下。']);
    send(asr('改成另一份。',2400,2));await again();
    assert.equal(JSON.parse(requests.at(-1).messages.find(m=>m.tool_call_id===id).content).status,'completed');
    assert.equal(requests.at(-1).messages.at(-1).role,'user');
    assert.deepEqual(spoken,['我看一下。','好的，听你的。']);
  }else{
    assert.deepEqual(spoken,['我看一下。','结果准备好了。']);
    assert.equal(requests.length,1);
  }
  assert.equal(actions.length,1);
});

test('parallel long-running results wait for playback, then each plays once in arrival order',async t=>{
  const spoken=[];
  const {b,send}=await sharedCall(t,{chat:()=>[...wordsOf('让我找找。'),...propose(operation('one'),operation('two'),operation('three'))],
    speak:async(text,{onPcm})=>{spoken.push(text);onPcm(Buffer.alloc(640));}});
  send(asr('帮忙查三件事。',0,2));await again();
  for(const id of ['one','two','three'])b.beginBackgroundTool(id);
  b.playbackState(true);
  line(b,'two','第二份。');b.completeBackgroundTool('three',{cancelled:true});line(b,'one','第一份。');
  line(b,'one','重复');line(b,'three','撤回');await again();
  assert.deepEqual(spoken,['让我找找。']);
  b.playbackState(false);await again();
  assert.deepEqual(spoken,['让我找找。','第二份。','第一份。']);
  assert.equal(b.receipts.length,0);
  assert.equal(b.calls.running,0);
});

// Only a real ASR final can turn competing draft speech into a turn.
// A clock checkpoint is one per active draft regardless of tool type.
for(const mode of ['competing','ordinary result','same speaker','quiet','no result'])test('continuous partial while a receipt is ready: '+mode,async t=>{
  const id='fresh',appended=[],spoken=[];
  const {b,send,diagnostics,actions,requests}=await sharedCall(t,{embed,
    chat:(_,i)=>i===1?[...wordsOf('我查一下。'),...propose(operation(id))]:wordsOf('这次查到三份。'),
    speak:async(text,{onPcm})=>{spoken.push(text);onPcm(Buffer.alloc(640));}});
  b.asr.append=data=>appended.push(data);
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  if(mode==='quiet')send(asr('请帮我找。',1200,2));
  else send(asr('一场转播。',0,1),asr('请帮我找。',1200,2));
  await again();
  if(mode!=='ordinary result')b.beginBackgroundTool(id);
  const part=(text,end)=>({...asr(text,2400,null,false),end_time:end,additions:{source:'stream'},words:[asrWord(text,end-150)]});
  send(part('还',2500));
  if(mode==='ordinary result')b.submitToolResult(id,{count:3});
  else if(mode!=='no result')line(b,id,'结果准备好了。');
  for(let n=1;n<=18;n++){
    b.sendAudio(track(240,mode==='same speaker'?2:3));
    await again();
    if(n%3===0)send(part('还在继续'+n,2400+n*240));
  }
  assert.deepEqual(spoken,['我查一下。']);
  assert.equal(actions.length,1);
  assert.equal(requests.length,1);
  const cut=mode==='competing'||mode==='ordinary result';
  assert.equal(appended.filter(p=>p.length===700*32).length,cut?1:0);
  assert.equal(diagnostics.filter(e=>e.kind==='endpoint'&&e.via==='receipt').length,cut?1:0);
  if(!cut)return;
  // Provider confirms an independent utterance. Mic times survive the
  // boundary. It is still a user turn; the terminal result appears once.
  send({...asr('转播还在继续。',2400,1),end_time:7300});await again();
  assert.equal(b.finalEnd,6600);
  assert.equal(actions.length,1);
  assert.deepEqual(spoken,['我查一下。','这次查到三份。']);
  assert.equal(requests.length,2);
  const messages=requests[1].messages;
  assert.equal(messages.filter(m=>m.tool_call_id===id).length,1);
  assert.equal(messages.filter(m=>m.role==='user' && m.content.includes('转播还在继续。')).length,1);
  assert.equal(b.receipts.length,0);
});

test('a long-running job retains only its own actual invocation across history trimming',async t=>{
  const {b,send,actions,requests}=await sharedCall(t,{chat:(_,i)=>i===1?[...wordsOf('我去查。'),...propose(operation('earlier'),operation('sibling'))]:wordsOf('我知道了。')});
  send(asr('查两个记录。',0,1));await again();b.beginBackgroundTool('earlier');b.beginBackgroundTool('sibling');
  b.historyChars=32;
  send(asr('这是很久以后的另一个问题。',1500,1));await again();
  assert(!b.history.some(m=>m.tool_calls));
  b.completeBackgroundTool('earlier',{result:'这次核实为二十七份。'},{whole:true});await again();
  const {messages}=requests.at(-1);
  assert.equal(actions.length,2);
  assert.deepEqual(messages.at(-2).tool_calls.map(c=>c.id),['earlier']);
  assert.equal(messages.at(-1).tool_call_id,'earlier');
  assert.equal(JSON.parse(messages.at(-1).content).result,'这次核实为二十七份。');
  assert(!messages.some(m=>m.content?.includes('我去查。')));
  assert.equal(b.calls.running,1);
});

for(const mode of ['still running','partially delivered','queued report','late report'])test('history trimming preserves unanswered tools: '+mode,async t=>{
  const items=mode==='partially delivered'?[operation('one'),operation('two')]:[operation('one')];
  const {b,send,requests,actions}=await sharedCall(t,{chat:(_,i)=>i===1?
    [...wordsOf('我去核对。'),...propose(...items)]:wordsOf('核对过了。')});
  send(asr('查这份记录。',0,1));await again();
  const report=mode.endsWith('report');
  if(report)b.beginBackgroundTool('one');
  if(mode==='queued report'){
    b.playbackState(true);
    b.completeBackgroundTool('one',{result:'核实完成。'},{whole:true});
  }
  if(mode==='partially delivered')b.submitToolResult('two',{count:2});
  await again();
  assert.equal(requests.length,1);
  b.historyChars=24;
  const trim=()=>b.recall([{role:'user',text:'后续一段较长的讨论。'.repeat(5)}]);
  trim();trim();
  if(mode==='late report')b.completeBackgroundTool('one',{result:'核实完成。'},{whole:true});
  else if(mode==='queued report')b.playbackState(false);
  else b.submitToolResult('one',{count:1});
  await again();
  assert.equal(requests.length,2);
  const {messages}=requests.at(-1);
  assert.deepEqual(messages.flatMap(m=>m.tool_calls??[]).map(c=>c.id),items.map(c=>c.id));
  const facts=messages.filter(m=>m.role==='tool');
  assert.deepEqual(facts.map(m=>m.tool_call_id),items.map(c=>c.id));
  assert.deepEqual(facts.map(m=>JSON.parse(m.content).count??JSON.parse(m.content).result),
    report?['核实完成。']:items.map((_,i)=>i+1));
  if(report){
    const turns=messages.filter(m=>m.role==='user');
    assert.equal(turns.length,1);
    assert(turns[0].content.includes('查这份记录'));
  }
  assert.equal(actions.length,items.length);
  trim();
  assert(!b.history.some(m=>m.tool_calls||m.role==='tool'));
});

test('each report is selected with its own tool call even when another question is last',async t=>{
  const {b,send,requests,diagnostics,actions}=await sharedCall(t,{chat:(_,i)=>i===1?
    [...wordsOf('我核对这两项。'),...propose(operation('first'),operation('second'))]:
    wordsOf(i===2?'…':'已经确认了。')});
  send(asr('帮我核对两项。',0,1));await again();
  b.beginBackgroundTool('first');b.beginBackgroundTool('second');
  send(asr('还有那个',1400,1));await again();
  b.playbackState(true);
  for(const id of ['second','first'])b.completeBackgroundTool(id,{result:'记录 '+id},{whole:true});
  assert.equal(requests.length,2);
  b.playbackState(false);await again();await again();
  assert.equal(requests.length,4);
  for(const [i,id] of ['second','first'].entries()){
    const messages=requests[i+2].messages;
    assert.equal(messages.at(-1).tool_call_id,id);
    assert.equal(JSON.parse(messages.at(-1).content).result,'记录 '+id);
    assert.deepEqual(messages.at(-2).tool_calls.map(c=>c.id),[id]);
    // Narration follows the deployed single-receipt contract. The later
    // question and both results must remain available to the next turn.
    assert(!messages.some(m=>m.role==='user'&&m.content.includes('还有那个')));
    assert.equal(messages.filter(m=>m.role==='tool').length,1);
    assert.deepEqual(requests[i+2].tools,[]);
  }
  const history=b.messagesWith();
  assert(history.some(m=>m.role==='user'&&m.content.includes('还有那个')));
  assert.deepEqual(history.filter(m=>m.role==='tool').map(m=>[m.tool_call_id,JSON.parse(m.content).result]),
    [['first','记录 first'],['second','记录 second']]);
  assert.equal(actions.length,2);
  assert.deepEqual(diagnostics.filter(d=>d.stage==='ultra-result').map(d=>[d.kind,d.callId]),
    [['ready','second'],['ready','first'],['selected','second'],['selected','first']]);
});

test('an ordinary batch shares one delivery trace and does not synthesize an acknowledgement as a result',async t=>{
  const {b,send,requests,diagnostics,audio}=await sharedCall(t,{chat:(_,i)=>i===1?
    propose(operation('a'),operation('b')):wordsOf('两项都核对好了。')});
  send(asr('查两项。',0,1));await again();
  b.submitToolResult('b',{count:3});await again();
  assert.equal(requests.length,1);
  b.submitToolResult('a',{count:2});await again();
  const picked=diagnostics.filter(e=>e.stage==='ultra-result' && e.kind==='selected');
  assert.equal(requests.length,2);
  assert.deepEqual(picked.map(e=>e.callId),['b','a']);
  assert(audio.length>0&&picked.every(e=>e.responseId===audio[0]));
});

for(const mode of ['return','stall','second still speaking','unknown','playback ended','on hold','quiet mic'])
test('a playback interjection needs the surrounding voice to return: '+mode, async t=>{
  const {b,send,requests,diagnostics,clears,actions}=await sharedCall(t,{embed,
    chat:()=>wordsOf('正在说第一段。'),options:{scriptedPlaying:()=>true}});
  b.voiced=(_start,_end,measure)=>measure?{voice:mode!=='quiet mic',voicedMs:120}:true;
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('之前的话。',0,1),asr('介绍一下。',1200,2));await again();
  const pads=[];b.asr.append=p=>{if(p.length===700*32)pads.push(p);};
  b.playbackState(true);
  send(asr('中间',2400,null,false));
  const frame=async id=>{b.sendAudio(track(1200,id));await again();};
  await frame(1);await frame(mode==='stall'?1:2);
  assert.equal(pads.length,0);
  if(mode==='playback ended')b.playbackState(false);
  if(mode==='on hold')b.yieldCall();
  const tail=mode==='second still speaking'?2:mode==='unknown'?3:1;
  await frame(tail);await frame(tail);
  assert.equal(pads.length,mode==='return'?1:0);
  assert.equal(diagnostics.filter(e=>e.kind==='endpoint'&&e.via==='overlap').length,pads.length);
  assert.equal(requests.length,1);
  assert.equal(actions.length,0);
  if(mode!=='on hold')assert.equal(clears.length,0);
});

test('first playback contrast cannot contaminate a simultaneous local speaker check',async t=>{
  const hints=[];
  const room=observeRoom({tracker:{
    overlaps:(start,end)=>[{ms:end-start,segment:{speakerId:start===1800?'b':'a'}}],
    push(){},close(){},embed,verifyWindow:async()=>'a'},
    duringPlayback:()=>true,pauseAsr:(at,last,kind)=>{hints.push(kind);return true;}});
  t.after(()=>room.close());
  for (const start of [0,1800]){
    room.push(track(1800,start?2:1));
    room.hear({start,end:start+1800,text:'一句话',final:true});
    room.accepted(String(start));
  }
  assert.equal(room.multiple(),true);
  room.playbackStarted('line');
  for(let i=1;i<=30;i++){
    room.push(track(240,i>10&&i<=22?2:1),false,true);
    if(i%5===0){
      const end=3600+i*240, text='一段话';
      room.hear({start:3600,end,text,playing:true,final:false,
        utterance:{text,start_time:3600,end_time:end,words:[asrWord(text,end-200)],additions:{source:'stream'}}});
    }
    await again();
  }
  room.hear({start:3600,end:10800,text:'一段话',playing:true,final:true});
  const turn=room.accepted('last');
  assert.equal(turn.mixed,undefined);
  assert.equal(room.speaker(null,false,turn),'A');
  assert.deepEqual(hints,['overlap']);
  assert.ok(turn.windows.length>1 && turn.windows.every(w=>w.person===1));
});

// A single combined opening can leave ASR with only one reference.
for(const mode of ['return','solo','no return','short change','unvoiced','ended','unavailable','replaced'])
test('a first overlapping interjection can ask for a final without labelling voices: '+mode,async t=>{
  const {b,send,actions,diagnostics,requests,clears}=await sharedCall(t,{
    embed:mode==='unavailable'?async()=>null:embed,options:{scriptedPlaying:()=>true}});
  b.voiced=(start,end,measure)=>measure?{voice:mode!=='unvoiced',voicedMs:150}:true;
  b.sendAudio(track(1200,1));
  send(asr('两个人的声音先被记成一句。',0,1));await again();
  b.playbackState(true);
  const pads=[];b.asr.append=p=>{if(p.length===700*32)pads.push(p);};
  for(let i=1;i<=33;i++){
    const other=i>10 && (mode==='no return'||i<=(mode==='short change'?14:22));
    b.sendAudio(track(240,other&&mode!=='solo'?2:1));
    if(i===5||i===10){
      const text=i===5?'第一段':'第一段话';
      send({...asr(text,1200,null,false),end_time:1200+i*240,additions:{source:'stream'},
        words:[asrWord(text,1200+i*240-200)]});
    }
    if(i===21 && (mode==='ended'||mode==='replaced')){
      b.playbackState(false);
      if(mode==='replaced'){b.playbackState(true);b.room.playbackStarted('fresh');}
    }
    await again();
  }
  assert.equal(pads.length,mode==='return'?1:0);
  assert.equal(diagnostics.filter(e=>e.kind==='endpoint' && e.via==='overlap').length,pads.length);
  assert.equal(b.room.multiple(),false);
  assert.equal(actions.length,0);assert.equal(requests.length,1);assert.equal(clears.length,0);
});

for (const mode of ['same words','correction','new speaker','new context'])test('an unfinished thought is warmed privately: '+mode,async t=>{
  const {b,send,requests,actions,audio}=await sharedCall(t,{chat:(_,i)=>i===1?wordsOf('…'):
    i===2?propose(operation('preview')):wordsOf('我听清了。')});
  send(asr('我是说',0,1));await again();
  assert.equal(b.mergeNext,'我是说');
  b.speculateMs=1;
  t.mock.timers.enable({apis:['setTimeout']});
  send(asr('第三份',1400,null,false));t.mock.timers.tick(2);await again();
  assert.equal(requests.length,2);
  assert.equal(requests[1].messages.at(-1).content,'我是说，第三份');
  assert.equal(b.history.at(-1).content,'我是说');
  assert.equal(actions.length,0);assert.equal(audio.length,0);
  if(mode==='new context')b.updateTerminalContext('已换到下一页。');
  send(asr(mode==='correction'?'第四份。':'第三份。',1400,mode==='new speaker'?2:1));await again();
  assert.equal(requests.length,mode==='same words'?2:3);
  assert.equal(actions.length,mode==='same words'?1:0);
  assert.equal(requests[1].signal.aborted,mode!=='same words');
});

for (const value of [false,0,{count:3,items:['一','二','三']}])test('a structured result of type '+typeof value+' is answered by Ultra once',async t=>{
  const {b,send,requests,actions,audio}=await sharedCall(t,{chat:(_,i)=>i===1?
    [...wordsOf('我查查。'),...propose(operation('structured'))]:wordsOf('查到了。')});
  send(asr('查记录。',0,1));await again();b.beginBackgroundTool('structured');
  b.completeBackgroundTool('structured',{result:value});await again();
  assert.equal(requests.length,2);
  assert.equal(actions.length,1);
  assert.equal(new Set(audio).size,2);
  const last=requests.at(-1).messages.at(-1);
  assert.equal(last.role,'tool');
  assert.deepEqual(JSON.parse(last.content),{result:value});
});

test('a cancelled operation retires a silent in-flight acknowledgement',async t=>{
  const release=Promise.withResolvers();
  const {b,send,requests,actions,audio}=await sharedCall(t,{chat:async function*(_,i){
    if(i===1){yield* propose(operation('retired'));return;}
    await release.promise;
    yield* wordsOf('不再需要的回应。');
  }});
  send(asr('查记录。',0,1));await again();b.beginBackgroundTool('retired');await again();
  assert.equal(requests.length,2);
  b.completeBackgroundTool('retired',{cancelled:true});release.resolve();await again();
  assert(requests.at(-1).signal.aborted);
  assert.equal(actions.length,1);
  assert.deepEqual(audio,[]);
  assert(!b.deferredResult);
  assert.equal(b.calls.running,0);
});

test('a prepared opening does not jump ahead of fresh voice already beyond a final',async t=>{
  const {b,send,requests,audio}=await sharedCall(t,{chat:(_,i)=>wordsOf(i===1?'预读。':'重新等完整一句。')});
  b.speculateMs=1;
  b.evidence={at:()=>1800,between:(start,end)=>({voice:start===1200&&end===1800,voicedMs:0,runMs:0})};
  t.mock.timers.enable({apis:['setTimeout']});
  send(asr('原先那句',0,null,false));t.mock.timers.tick(2);await again();
  assert.equal(audio.length,0);
  send(asr('原先那句。',0,1));await again();
  assert(requests[0].signal.aborted);
  assert.equal(requests.length,2);
  assert.equal(new Set(audio).size,1);
});

for(const mode of ['repeated','growing','adjusted onset','revised','unvoiced','single','overlap','stale','unmarked','changed time','one action'])
test('empty second pass on a continuation: '+mode, async t=>{
  const {b,send,requests,actions,audio,diagnostics}=await sharedCall(t,{chat:(_,i)=>i===1?wordsOf('…'):
    mode==='one action'?propose(operation('unsafe')):wordsOf('一共十一个。')});
  send(asr('上午五个。',0,1));await again();
  if(mode==='overlap')b.playbackState(true);
  b.voiced=(_from,_to,measure)=>measure?{voice:mode!=='unvoiced',voicedMs:300}:true;
  const earlier=mode==='repeated'?'下午六个，一共几个':'下午六个';
  const previous={...asr(earlier,1300,null,false),end_time:2150,words:[asrWord('下午',1350),asrWord('六个',1720)],
    additions:{source:'stream'}};
  if(mode!=='single')send(previous);
  send({...previous,text:mode==='revised'?'下午七个，一共几个':'下午六个，一共几个',end_time:2860,
    words:[asrWord('下午',1350),asrWord('六个',mode==='changed time'?1900:mode==='adjusted onset'?1580:1720),asrWord('几个',2610)]});
  const empty={definite:true,start_time:1300,end_time:mode==='stale'?3900:3120,
    additions:mode==='unmarked'?{}:{two_pass_empty:'true'}};
  send(empty);send(empty);await again();
  assert.equal(actions.length,0);
  const keep=['repeated','growing','adjusted onset','one action'].includes(mode);
  assert.equal(diagnostics.filter(e=>e.kind==='first-pass').length,Number(keep));
  assert.equal(requests.length,keep?2:1);
  if(!keep)return;
  assert.deepEqual(requests[1].tools,[]);
  assert.equal(requests[1].messages.at(-1).content,'上午五个。下午六个，一共几个');
  assert.equal(new Set(audio).size,Number(mode!=='one action'));
});

function emptyPass(send, start=0) {
  const draft={...asr('待核对的片段',start,null,false),
    words:[asrWord('待核对',start+300),asrWord('的片段',start+770)],additions:{source:'stream'}};
  send(draft);send({...draft,end_time:start+1400});
  const result={definite:true,start_time:start,end_time:start+1610,additions:{two_pass_empty:'true'}};
  send(result);send(result);
}

for(const scenario of ['empty','earlier final','overlap','two drafts'])
test('only confirmed speech can carry into a new ASR interval: '+scenario,async t=>{
  const {b,send,requests,actions,diagnostics,events}=await sharedCall(t,{
    options:{tools:[{name:'unseen_fixture'}]},
    chat:o=>o.tools.length && o.messages.at(-1).content.includes('下一班车')?propose(operation('actual')):wordsOf('…')
  });
  b.voiced=(_a,_b,measure)=>measure?{voice:true,voicedMs:300}:true;
  if(scenario==='earlier final'){send(asr('从南站出发',0,1));await again();}
  emptyPass(send,1300);await again();
  assert.deepEqual(requests.at(-1).tools,[]);
  assert.ok(requests.at(-1).messages.at(-1).content.includes('待核对的片段'));
  if(scenario==='overlap')send(asr('从南站出发',2700,1));
  if(scenario==='two drafts')emptyPass(send,3100);
  await again();
  assert.deepEqual(requests.at(-1).tools,[]);
  assert.equal(actions.length,0);
  assert(!diagnostics.some(e=>e.via==='confirmed-only'));
  const before=requests.length;
  b.speculateMs=1;
  send(asr('下一班车是几点',5200,null,false));
  assert(!b.speculation);
  assert.equal(requests.length,before);
  send(asr('下一班车是几点？',5200,1));await again();
  const fresh=requests.at(-1);
  assert.equal(fresh.tools.length,1);
  assert(!fresh.messages.some(m=>m.content?.includes('待核对的片段')));
  const station=scenario==='earlier final' || scenario==='overlap';
  assert.equal(fresh.messages.at(-1).content,(station?'从南站出发，':'')+'下一班车是几点？');
  assert.equal(actions.length,1);
  assert.equal(diagnostics.filter(e=>e.via==='confirmed-only').length,1);
  assert.equal(events.filter(e=>e.kind==='used').length,Number(station));
});

test('a mixed final keeps each confirmed voice and cannot promote a reconstructed interval',async t=>{
  const {previous,latest,final}=twoPassExample();
  const {b,send,requests,actions,diagnostics}=await sharedCall(t,{
    options:{tools:[{name:'unseen_fixture'}],isPlaybackEcho:()=>false},
    chat:(_,i)=>i<3 ? wordsOf('-') : i===3 ? wordsOf('…') : propose(operation('fresh'))
  });
  b.voiced=(_a,_b,measure)=>measure?{voice:true,voicedMs:300}:true;
  send(asr('早上好',0,1));await again();
  send(asr('你好',1200,2));await again();
  send(previous);send(latest);send(final);await again();
  assert.equal(diagnostics.filter(e=>e.kind==='interval').length,1);
  assert.deepEqual(requests.at(-1).tools,[]);
  assert.equal(actions.length,0);
  send(asr('查询日历。',7400,2));await again();
  const last=requests.at(-1);
  assert(!last.messages.some(m=>m.content?.includes('什么颜色好')));
  assert.equal(transcript(last.messages.at(-1).content),'说话人 A：开场。\n说话人 A：继续，\n说话人 B：查询日历。');
  assert.equal(actions.length,1);
  assert.equal(last.tools.length,1);
});

// The recognizer can stop updating after one complete voice. The next
// person's audio is already here but there are no words for them yet.
async function soloDraft(t,{tail=2,voice=true,change,chat,delayed=false,playing=false,missing=false,echo=false,burst=0}={}){
  const gate=Promise.withResolvers();
  let blocking=false;
  const h=await sharedCall(t,{embed:async pcm=>{
    if(blocking)await gate.promise;
    return embed(pcm);
  },options:{isPlaybackEcho:()=>echo},chat:(o,i)=>i===1?[{type:'text',text:'-'}]:
    chat?.(o,i)??[{type:'text',text:i===2?'听到啦。':'-'}]});
  const {send,b}=h;
  b.voiced=(from,to,measure)=>measure?{voice:from<4800 || voice}:true;
  b.speculateMs=60000;
  const pads=[];
  b.asr.append=pcm=>{if(pcm.length===700*32)pads.push(pcm.length);};
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('大家好。',0,1),asr('球赛继续。',1200,2));await settle();
  if(playing)b.playbackState(true);
  const draft=(text,ms)=>({...asr(text,2400,null,false),end_time:ms,
    additions:{source:'stream'},words:Array.from(text).map((token,i)=>asrWord(token,2500+i*440))});
  b.sendAudio(track(2000,1));
  if(!missing)send(draft('听得见我说',4400));
  b.sendAudio(track(400,1));send(draft('听得见我说吗',4800));
  blocking=delayed;
  b.sendAudio(track(1500,tail));await settle();
  if(change==='edit')send(draft('听得见我说别的',6210));
  if(change==='camera')b.yieldCall();
  if(change==='play')b.playbackState(true);
  if(change==='close')b.close();
  if(burst)b.sendAudio(track(burst,tail));
  gate.resolve();await settle();
  b.sendAudio(track(140,tail));await settle();
  return {...h,pads,draft};
}

test('one stable voice can be answered during another voice even when ASR sends no new words',async t=>{
  const {send,b,requests,actions,diagnostics,audio,pads}=await soloDraft(t);
  assert.equal(audio.length,1);
  assert.equal(actions.length,0);
  assert.equal(diagnostics.filter(e=>e.kind==='handoff').length,1);
  assert.equal(diagnostics.find(e=>e.kind==='handoff').via,'change');
  assert.equal(diagnostics.find(e=>e.kind==='final' && !e.spanLagsMs)?.recognitionLagMs,1500);
  assert.deepEqual(pads,[]);
  assert.equal(requests.length,2);
  assert.deepEqual(speakers(requests[1].messages.at(-1).content),['A']);
  const late={...asr('听得见我说吗？',2400,1),end_time:4900,
    words:[asrWord('听得见',2500),asrWord('我说吗',4600)]};
  const follow=asr('比分持平。',5100,2);
  send(late,follow);send(late,follow);await settle();
  assert.equal(audio.length,1);
  assert.deepEqual(b.history.filter(x=>x.role==='user').map(x=>x.content),['大家好。球赛继续。','听得见我说吗','比分持平。']);
});

test('it is enough to distinguish the questioner from two other voices without guessing which one returned',async t=>{
  for(const [tail,expect] of [[4,1],[5,0],[6,0],[0,0]]){
    const vectors=[[0,0,0,0],[1,0,0,0],[0,1,0,0],[0,0,1,0],
      [0,Math.SQRT1_2,Math.SQRT1_2,0],[Math.SQRT1_2,Math.SQRT1_2,0,0],[0,0,0,1]];
    const {b,send,requests,diagnostics,audio}=await sharedCall(t,{
      embed:async pcm=>({embedding:vectors[pcm[pcm.length/2]]}),
      chat:(_,i)=>[{type:'text',text:i===2?'听得见。':'-'}]});
    b.voiced=(_,__,measure)=>measure?{voice:true}:true;
    b.speculateMs=60000;
    for(const id of [1,2,3])b.sendAudio(track(1200,id));
    send(asr('开场',0,1),asr('解说',1200,2),asr('另一段解说',2400,3));await settle();
    const draft=(text,ms)=>({...asr(text,4000,null,false),end_time:ms,
      additions:{source:'stream'},words:Array.from(text).map((token,i)=>asrWord(token,4100+i*440))});
    b.sendAudio(track(400,0));b.sendAudio(track(2000,1));send(draft('听得见我说',6000));
    b.sendAudio(track(400,1));send(draft('听得见我说吗',6400));
    b.sendAudio(track(1500,tail));await settle();
    assert.equal(audio.length,expect);
    assert.equal(diagnostics.filter(e=>e.kind==='handoff').length,expect);
    if(expect)assert.deepEqual(speakers(requests[1].messages.at(-1).content),['A']);
  }
});

test('a stalled single voice is never sufficient without a live, verified change',async t=>{
  for(const options of [{tail:1},{tail:0},{voice:false},{missing:true},{playing:true},{echo:true},
    {delayed:true,burst:2600},...['close','camera','play','edit'].map(change=>({delayed:true,change}))]){
    const {audio,actions,diagnostics}=await soloDraft(t,options);
    assert.equal(audio.length,0,JSON.stringify(options));
    assert.deepEqual(actions,[]);
    assert(!diagnostics.some(e=>e.kind==='handoff'));
  }
});
test('an early silent verdict is distinguishable from waiting for ASR',async t=>{
  const {audio,actions,diagnostics}=await soloDraft(t,{chat:()=>[{type:'text',text:'-'}]});
  assert.deepEqual(diagnostics.filter(e=>e.kind==='preview').map(e=>e.via),['started','silent']);
  assert(!diagnostics.some(e=>e.kind==='handoff'));
  assert.deepEqual([audio.length,actions.length],[0,0]);
});
test('when the direct draft wants a tool, await the actual revised words, without acknowledging or dispatching it',async t=>{
  const {audio,actions,send,diagnostics,pads}=await soloDraft(t,{chat:(_,i)=>i===2?[{type:'tools',calls:[lookup]}]:[{type:'text',text:'明白。'}]});
  assert.equal(audio.length,0);
  assert.deepEqual(actions,[]);
  assert(!diagnostics.some(e=>e.kind==='handoff'));
  assert.equal(pads.length,1);
  assert.deepEqual(diagnostics.filter(e=>e.kind==='preview').map(e=>e.via),['started','tool']);
  send({...asr('先不用查了。',2400,1),end_time:4700});await settle();
  assert.equal(audio.length,1);
  assert.deepEqual(actions,[]);
});

test('a backlog of mic frames is not a slow embedding computation',async t=>{
  const {audio,pads,diagnostics}=await soloDraft(t,{delayed:true,burst:1640});
  assert.equal(audio.length,1);
  assert.equal(pads.length,0);
  assert.equal(diagnostics.filter(e=>e.kind==='handoff').length,1);
});

test('a corrected word over the same audio takes back the draft without losing the voice boundary',async t=>{
  const gate=Promise.withResolvers();
  const {send,draft,b,requests,audio,pads}=await soloDraft(t,{chat:async function*(_,i){
    if(i===2)await gate.promise;
    yield {type:'text',text:i===2?'旧答案。':'新答案。'};
  }});
  assert.equal(requests.length,2);
  assert.equal(audio.length,0);
  send(draft('听得清我说吗',6410));
  b.sendAudio(track(420,2));gate.resolve();await settle();
  assert.equal(requests[1].signal.aborted,true);
  assert.equal(requests.length,3);
  assert.equal(requests[2].messages.at(-1).content.endsWith('听得清我说吗'),true);
  assert.deepEqual(b.history.slice(-2).map(x=>x.content),['听得清我说吗','新答案。']);
  assert.equal(audio.length,1);
  assert.equal(pads.length,0);
});

test('a burst of edits to the same spoken interval makes only one replacement using the latest words',async t=>{
  const gate=Promise.withResolvers();
  const {send,draft,b,requests,audio,pads}=await soloDraft(t,{chat:async function*(_,i){
    if(i===2)await gate.promise;
    yield {type:'text',text:i===2?'旧答案。':'新答案。'};
  }});
  send(draft('听得清我说吗',6410));
  b.sendAudio(track(360,2));await settle();
  assert.equal(requests.length,2);
  send(draft('听得清他说吗',6770));
  b.sendAudio(track(80,2));gate.resolve();await settle();
  assert.equal(requests.length,3);
  assert.equal(requests[1].signal.aborted,true);
  assert.equal(requests[2].messages.at(-1).content.endsWith('听得清他说吗'),true);
  assert.deepEqual(b.history.slice(-2).map(x=>x.content),['听得清他说吗','新答案。']);
  assert.equal(audio.length,1);
  assert.equal(pads.length,0);
});

async function runningCommentary(t,{chat,echo,missing=false,continuing=false,play,noRefs=false}={}){
  const h=await sharedCall(t,{embed:noRefs?undefined:embed,
    local:(start,end)=>start>=2400?[]:[{ms:end-start,segment:{speakerId:start?'two':'one',id:start}}],
    verifyWindow:async pcm=>pcm[pcm.length/2]===1?missing?null:'one':'two',
    options:{isPlaybackEcho:echo},
    chat:(_,i)=>i===1?[{type:'text',text:'-'}]:chat?.(i)??[{type:'text',text:i===2?'五。':'-'}]});
  const {b,send}=h, pads=[];
  b.voiced=(_,__,measure)=>measure?{voice:true}:true;
  b.speculateMs=60000;
  b.asr.append=pcm=>{if(pcm.length===700*32)pads.push(pcm.length);};
  b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
  send(asr('开场',0,1),asr('解说',1200,2));await settle();
  const all='场上球员再传请问二加三呢比赛继续进行中';
  function packet(start,i){
    const text=all.slice(0,i);
    return {...asr(text,start,null,false),end_time:start+i*400,additions:{source:'stream'},
      words:Array.from(text).map((token,j)=>asrWord(token,start+300+j*400))};
  }
  async function pair(start,n=all.length){
    for(let i=1;i<=n;i++){
      if(i===1 && play)b.playbackState(true);
      if(i===3 && play==='intro')b.playbackState(false);
      b.sendAudio(track(400,i<=6 || i>12 && !continuing?2:1));
      send(packet(start,i));
      await settle();
    }
  }
  return {...h,pair,packet,pads};
}

test('the current voice sequence is sufficient even if the previous packet also contained two voices',async t=>{
  const {send,b,requests,audio,diagnostics,pair}=await runningCommentary(t,
    {chat:i=>[{type:'text',text:i===3?'五。':'-'}]});
  await pair(2400,12);
  send({...asr('前一段内容。',2400,2),end_time:7200});await settle();
  assert.deepEqual(b.roomTurn.mixed,[2,1]);
  await pair(7200,12);
  b.sendAudio(track(1500,2));await settle();
  assert.equal(audio.length,1);
  const line=requests[2].messages.at(-1).content;
  assert.deepEqual(speakers(line),['B','A']);
  assert.equal(phrases(line).join(''),'场上球员再传请问二加三呢');
  assert.equal(diagnostics.filter(e=>e.kind==='handoff' && e.via==='change').length,1);
});

test('a local voice can return across a mixed final with a new ASR cluster, but cannot override a conflicting label',async t=>{
  for (const code of [3,2]){
    const {send,b,audio,diagnostics,pair}=await runningCommentary(t,
      {chat:i=>[{type:'text',text:i===3?'好的。':'-'}]});
    await pair(2400,12);
    send({...asr('两人对话。',2400,code),end_time:7200});await settle();
    assert.deepEqual(b.roomTurn.mixed,[2,1]);
    await pair(7200,12);
    assert.equal(audio.length,Number(code===3));
    assert.equal(diagnostics.filter(e=>e.kind==='handoff' && e.via==='windows').length,Number(code===3));
  }
});

test('questions inside an ever-growing ASR packet are answered once without waiting for its final',async t=>{
  for(const options of [{},{play:'intro'},{noRefs:true}]){
    const {send,b,requests,audio,diagnostics,pair,packet,pads}=await runningCommentary(t,options);
    await pair(2400);
    assert.equal(audio.length,1);
    assert.equal(pads.length,0);
    assert.deepEqual(phrases(requests[1].messages.at(-1).content),['场上球员再传','请问二加三呢']);
    assert.equal(diagnostics.filter(e=>e.kind==='handoff' && e.via==='windows').length,1);
    const final={...packet(2400,19),definite:true,additions:{speaker_id:'2'}};
    send(final);send(final);await settle();
    assert.equal(audio.length,1);
    assert.deepEqual(b.history.filter(e=>e.role==='user').map(e=>e.content),
      ['开场解说','场上球员再传请问二加三呢','比赛继续进行中']);
  }
});

test('a revised prefix of continuous speech needs two matching packets, gets one retry and never reads the revoked answer',async t=>{
  for(const mode of ['confirmed','one packet','playing','edited twice']){
    const gate=Promise.withResolvers();
    const {b,pair,send,packet,audio,requests,pads}=await runningCommentary(t,{chat:async function*(i){
      if(i===2 || mode==='edited twice')await gate.promise;
      yield {type:'text',text:i===2?'五。':'六。'};
    }});
    await pair(2400,16);
    assert.equal(requests.length,2);
    const edit=(i,token)=>{
      const u=packet(2400,i);
      u.text=u.text.replace('三',token);
      u.words[10].text=token;
      b.sendAudio(track(400,2));send(u);
    };
    edit(17,'四');await settle();
    assert.equal(requests[1].signal.aborted,true);
    assert.equal(requests.length,2);
    if(mode==='playing')b.playbackState(true);
    if(mode!=='one packet'){edit(18,'四');await settle();}
    if(mode==='edited twice'){edit(19,'七');await settle();edit(20,'七');await settle();}
    gate.resolve();await settle();
    assert.equal(audio.length,Number(mode==='confirmed'),mode);
    assert.equal(pads.length,0);
    assert.equal(requests.length,['confirmed','edited twice'].includes(mode)?3:2,mode);
    if(mode==='confirmed')assert.deepEqual(b.history.slice(-2).map(m=>m.content),['场上球员再传请问二加四呢','六。']);
  }
});

test('active playback, echo, an uncertain window or one speaker continuing do not give the floor away',async t=>{
  for(const options of [{play:'active'},{echo:s=>s==='请问二加三呢'},{missing:true},{continuing:true}]){
    const {audio,actions,diagnostics,pair}=await runningCommentary(t,options);
    await pair(2400);
    assert.equal(audio.length,0);
    assert.equal(actions.length,0);
    assert(!diagnostics.some(e=>e.kind==='handoff'));
  }
});

test('a tool preview inside continuous speech can only request one final, which may cancel the action',async t=>{
  const {send,actions,audio,pads,pair}=await runningCommentary(t,{chat:i=>i===2?
    [{type:'tools',calls:[lookup]}]:[{type:'text',text:'好的。'}]});
  await pair(2400);
  assert.equal(pads.length,1);
  assert.equal(actions.length,0);
  assert.equal(audio.length,0);
  send({...asr('不用查了。',2400,1),end_time:10000});await settle();
  assert.equal(actions.length,0);
  assert.equal(audio.length,1);
});

for(const afterExchange of [false,true])test('single speaker uses regular draft timing without early synthesis, after exchange='+afterExchange,async t=>{
  const spoken=[];
  const {b,send,requests,audio}=await sharedCall(t,{speak:async(text,{onPcm})=>{spoken.push(text);onPcm(Buffer.alloc(480));}});
  b.speculateMs=100;
  b.roomSpeculateMs=50;
  t.mock.timers.enable({apis:['setTimeout']});
  if(afterExchange){
    establishExchange(b);
    assert(b.room.recentExchange());
    b.room.push(Buffer.alloc(15000*32),false);
    assert(!b.room.recentExchange());
  }
  send(asr('几点了',15000,null,false));
  t.mock.timers.tick(99);await again();
  assert.equal(requests.length,0);
  t.mock.timers.tick(1);await again();
  assert.equal(requests.length,1);
  assert.equal(transcript(requests[0].messages.at(-1).content),'几点了');
  assert.deepEqual(spoken,[]);
  send(asr('几点了？',15000,null));await again();
  assert.equal(requests.length,1);
  assert.deepEqual(spoken,['明白了。']);
  assert.equal(audio.length,1);
});

test('only a recent exchange gets the room draft delay and late labels replace a mismatched preview', async t=>{
  const spoken=[];
  const {b,send,requests,audio}=await sharedCall(t,{speak:async(text,{onPcm})=>{spoken.push(text);onPcm(Buffer.alloc(480));}});
  establishExchange(b);
  b.speculateMs=100;
  b.roomSpeculateMs=50;
  t.mock.timers.enable({apis:['setTimeout']});
  send(asr('几点了',2400,null,false));
  t.mock.timers.tick(49);await again();
  assert.equal(requests.length,0);
  t.mock.timers.tick(1);await again();
  assert.equal(requests.length,1);
  assert.equal(spoken.length,1);
  assert.equal(audio.length,0);
  send(asr('几点了？',2400,2));await again();
  assert(requests[0].signal.aborted);
  assert.equal(requests.length,2);
  assert.equal(audio.length,1);
});

test('Ultra carries the interrupted sentence, no tool or speaker state, and does not replay drained audio',async t=>{
 const b=new UltraVoiceBridge({inputSampleRate:16000,tools:[],instructions:''},{
  createAsr:()=>({connect:async()=>{},append(){},close(){}}),chat:async function*(){},
  speak:async(text,{onPcm})=>onPcm(Buffer.alloc(640))});
 t.after(()=>b.close());await b.connect();
 b.recall([{role:'user',text:'讲个故事。'}]);
 b.sayLine({text:'先说第一句。再说第二句。最后是结尾。'});
 while(b.replyOpen())await new Promise(resolve=>setImmediate(resolve));
 const position={responseId:b.lastSpokenId,playedMs:500,totalMs:1000,remainingMs:500};
 assert.deepEqual(b.lastWords(position),{turns:[{role:'user',text:'讲个故事。'},{role:'assistant',text:'先说第一句。'}],remaining:'再说第二句。最后是结尾。'});
 assert.equal(b.lastWords(null).remaining,'');
 assert.equal(b.lastWords({...position,responseId:'retired'}).remaining,'');
});

// Synthetic voice labels and timings only. Local tracking can supply
// timing evidence for an ASR without diarization. It cannot create a new
// cloud speaker ID, a new user turn, or change an existing provider path.
for (const mode of ['local','volc','same','ambiguous','playback','short','draft']) {
  test('room timing requires two confirmed local voices when ASR has no labels: '+mode,()=>{
    const room=observeRoom({localSpeakers:mode!=='volc',tracker:{push(){},close(){},overlaps:(a,b)=>[
      {ms:b-a,segment:{speakerId:a===0||mode==='same'?'one':'two',ambiguous:mode==='ambiguous'}},
    ]}});
    const duration=mode==='short'?700:1600;
    for(const start of [0,2400]){
      const text='发言';
      room.push(Buffer.alloc(2400*32));
      const final=!(start && mode==='draft');
      room.hear({start,end:start+duration,text,final,playing:mode==='playback',
        utterance:{start_time:start,end_time:start+duration,text,definite:final}});
      if(final)assert.equal(room.accepted(String(start)).code,undefined);
    }
    assert.equal(room.recentExchange(),mode==='local');
    room.reset();
    assert.equal(room.recentExchange(),false);
    room.close();
  });
}

test('a reliable final from a known local voice can confirm a change before acceptance without training on it',()=>{
  for (const mode of ['known','new','same','short','ambiguous','playing','volc']){
    let voice='a',ambiguous=false;
    const room=observeRoom({localSpeakers:mode!=='volc',tracker:{
      push(){},close(){},overlaps:(a,b)=>[{ms:b-a,segment:{speakerId:voice,ambiguous}}],
    }});
    const accept=(who,start)=>{
      voice=who;
      room.hear({start,end:start+1400,text:'一句',final:true});
      return room.accepted(String(start));
    };
    accept('a',0);
    const origin=accept('b',2000);
    voice=mode==='new'?'c':mode==='same'?'b':'a';
    ambiguous=mode==='ambiguous';
    room.hear({start:4000,end:mode==='short'?4490:5400,text:'另一句',final:true,playing:mode==='playing'});
    assert.equal(room.changed(origin,true),mode==='known',mode);
    assert.equal(room.changed(origin),false,mode);
    room.close();
  }
});

for (const mode of ['aligned','same','undated','misaligned','weak','other-asr','unknown-tail']) {
  test('local word attribution preserves one final, punctuation and uncertainty: '+mode,async()=>{
    const events=[];
    const voices=['one','one','two',mode==='weak'?null:'two'];
    const tracker={push(){},close(){},
      overlaps:(start,end)=>{
        if (start>=4000 && mode==='unknown-tail') return [
          {ms:420,segment:{startMs:7570,endMs:null}},
        ];
        if (start>=4000) return [];
        return [{ms:end-start,segment:{speakerId:start===0?'one':'two'}}];
      },
      verifyWindow:async()=>mode==='same'?'one':voices.shift(),
    };
    const room=observeRoom({localSpeakers:mode!=='other-asr',tracker,listening:e=>events.push(e)});
    for (const start of [0,2000]) {
      room.hear({start,end:start+1400,text:'一段声音',final:true});
      room.accepted(String(start));
    }
    const tail=mode==='unknown-tail';
    const text='你好，Bonjour !'+(tail?'再说。':'');
    room.push(Buffer.alloc(8300*32));
    for (const end of [5300,5900,6800,7400]) {
      room.hear({start:4000,end,text,final:false});
      await settle();
    }
    const words=mode==='undated'?[]:[
      {text:'你好',start_time:4000,end_time:5590},
      {text:mode==='misaligned'?'not-in-text':'Bonjour',start_time:5650,end_time:7490},
      ...(tail?[{text:'再说',start_time:7580,end_time:7990}]:[]),
    ];
    room.hear({start:4000,end:tail?8000:7500,text,final:true,utterance:{text,words}});
    const m={role:'user',content:text};
    const turn=room.accepted('final');
    room.remember(m,turn);
    const parts=room.sections(m);
    assert.equal(m.content,text);
    if (mode==='aligned'||tail) {
      assert.deepEqual(parts.map(p=>[p.text,p.person]),[
        ['你好，',1],['Bonjour !',2],...(tail?[['再说。',undefined]]:[]),
      ]);
      const ordinary=room.content(m);
      const multilingual=room.content(m,false,s=>s==='Bonjour !'?'[lang:fr]'+s:s);
      assert.equal(multilingual,ordinary.replace('Bonjour !','[lang:fr]Bonjour !'));
      assert.equal(room.content(m),ordinary);
      assert.equal(parts.map(p=>p.text).join(''),text);
      assert.ok(parts.every(p=>p.code===undefined));
      const labeled=events.filter(e=>e.turnId==='final'&&e.kind==='participant');
      assert.equal(labeled.length,1);
      assert.equal(labeled[0].spans.at(-1).end,text.length);
    } else assert.equal(turn.parts,undefined);
    room.close();
  });
}

test('speaker numbers survive many renewals without assigning a permanent name to every unknown split',t=>{
  const events=[];
  let known=false;
  const room=observeRoom({speakerTurns:true,listening:e=>events.push(e),tracker:{
    push(){},close(){},overlaps:(a,b)=>known?[{ms:b-a,segment:{id:a,speakerId:a%5000?'guest':'owner'}}]:[],
  }});
  t.after(()=>room.close());
  function split(epoch) {
    const start=epoch*5000;
    room.push(Buffer.alloc(5000*32));
    const parts=['one','two'].map((text,i)=>({start:start+700*i,end:start+700*(i+1),
      wordEnd:start+700*(i+1),code:epoch*100+i+1,text}));
    const message={role:'user',content:'onetwo'};
    room.hear({start,end:start+1400,text:message.content,final:true,utterance:{parts}});
    const turn=room.accepted('t'+epoch);
    room.remember(message,turn);
    const lines=room.content(message);
    assert.deepEqual(phrases(lines),['one','two']);
    return {people:turn.parts.map(p=>p.person),lines};
  }
  assert.deepEqual(split(0).people,[1,2]);
  for(let i=1;i<=18;i++){
    const {people,lines}=split(i);
    assert.deepEqual(people,[undefined,undefined]);
    assert.equal(lines,'说话人 未区分：one\n说话人 未区分：two');
  }
  known=true;
  const names=split(19).people;
  assert(names[0] && names[1] && names[0]!==names[1]);
  assert.deepEqual(split(20).people,names);
  assert(events.filter(e=>e.kind==='participant').every(e=>e.person>0 && e.person<=10));
});

test('a full speaker gallery never wraps, invents punctuation labels or relabels a previous voice',t=>{
  let who;
  const room=observeRoom({speakerTurns:true,tracker:{push(){},close(){},overlaps:(a,b)=>[
    {ms:b-a,segment:{id:a,speakerId:who}}
  ]}});
  t.after(()=>room.close());
  for (let i=0;i<32;i++) {
    who='voice-'+(i===31?0:i);
    const start=i*1500, end=start+1300;
    room.push(Buffer.alloc(1500*32));
    room.hear({start,end,text:'words',final:true,utterance:{additions:{source:'livetranslate',
      speaker_epoch:i,speaker_id:1}}});
    const turn=room.accepted('t'+i);
    const message={role:'user',content:'words'};
    room.remember(message,turn);
    assert.equal(turn.person,i===31?1:i<10?i+1:undefined);
    if (i>=10 && i<31) assert.equal(room.content(message),'words');
  }
});

test('a local match delayed past a renewal keeps the original reserved speaker number',async t=>{
  let identify;
  const embedding=new Promise(resolve=>{identify=resolve;});
  const tracker=new OnlineSpeakerTracker({embed:()=>embedding});
  const room=observeRoom({tracker,listening:()=>{}});
  t.after(()=>room.close());
  const hear=(start,end,epoch,code)=>{
    const text='发言';
    room.hear({start,end,text,final:true,utterance:{start_time:start,end_time:end,text,definite:true,
      additions:{source:'livetranslate',speaker_id:code,speaker_epoch:epoch}}});
    return room.accepted(String(start));
  };
  const voice=Buffer.alloc(1200*32,12);
  room.push(voice);
  const first=hear(0,1100,0,1);
  assert.equal(first.person,1);
  assert.equal(first.who.local,undefined);
  room.push(Buffer.alloc(900*32));
  assert.equal(hear(1600,1900,1,1).person,undefined);
  identify({embedding:[1,0]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(first.who.local,'local0');
  room.push(voice);
  await new Promise(resolve=>setImmediate(resolve));
  const again=hear(2100,3200,1,2);
  assert.equal(again.who.local,first.who.local);
  assert.equal(again.person,first.person);
});

test('before pairing a sustained acoustic contrast can inform Ultra without changing the transcript or speaker',t=>{
  for(const mode of ['rise','click','quiet','overlap','same','unmeasured']){
    const evidence={between(a,b){
      const before=a<4000;
      const loud=!before && mode!=='same' && (mode!=='click'||a===4000);
      return {peakDb:loud?-21:-30,voicedMs:before && mode==='quiet'?0:b-a};
    }};
    const room=observeRoom({speakerTurns:true,evidence:mode==='unmeasured'?undefined:evidence,
      tracker:{push(){},close(){},overlaps:()=>[],pin(){assert.fail('unanswered');}}});
    t.after(()=>room.close());
    room.push(Buffer.alloc(6000*32));
    const text='Nous voilà.';
    room.hear({start:4000,end:5700,final:true,text,playing:mode==='overlap'});
    const observed=room.accepted('t'), msg={role:'user',content:text};
    room.remember(msg,observed);
    if (mode==='rise')assert.match(room.content(msg),/响约9分贝.*Nous voilà/);
    else assert.equal(room.content(msg),text,mode);
    assert.equal(msg.content,text);
    assert.equal(room.speaker(msg),undefined);
  }
});

test('a louder onset can interrupt continuous asides before speaker pairing without committing text',t=>{
  for (const mode of ['asides','unknown','waiting','gap','reset','new','short','abandoned']) {
    let edge;
    const pauses=[];
    const room=observeRoom({speakerTurns:true,pauseAsr:(...args)=>pauses.push(args),
      tracker:{push(){},close(){},overlaps:(a,b)=>[{ms:b-a,segment:{speakerId:'mix',id:'same'}}],
        watchEnds:cb=>({close(){},push(){},beforeUpload(){cb.onEdge({at:edge,stop:edge,rise:true});}})}});
    t.after(()=>room.close());
    let at=0;
    function add(ms,how) {
      const start=at;
      room.push(Buffer.alloc(ms*32));at+=ms;
      room.hear({start,end:at,text:'line',final:true,
        utterance:{additions:{speaker_id:1,source:'livetranslate'}}});
      const t=room.accepted('s'+start);
      if(how)room[how](t);
    }
    add(mode==='short'?1800:3400,mode==='unknown'?null:'aside');
    if (mode==='gap') {room.push(Buffer.alloc(1500*32));at+=1500;}
    if (mode==='reset')room.reset();
    add(3200,mode==='waiting'?'waiting':'aside');
    const start=at,ms=mode==='new'?1000:mode==='abandoned'?17000:5200;
    room.push(Buffer.alloc(ms*32));edge=at+=ms;
    room.hear({start,end:at,text:'draft',final:false,
      utterance:{start_time:start,end_time:at,text:'draft',additions:{source:'stream'}}});
    room.beforeUpload();
    assert.equal(pauses.length,Number(mode==='asides'),mode);
    assert(!room.multiple());
  }
});

test('a new acoustic onset can close an untimed background draft without committing it',t=>{
  for (const mode of ['louder','short','no-contrast','word-times','reset','already-isolated','caller','stale','unvoiced']){
    const pauses=[],signals=[];
    const evidence={between(a,b){return {voicedMs:mode==='unvoiced'?0:b-a,peakDb:a<5000||a>=7200?-33:-19};}};
    const room=observeRoom({speakerTurns:true,evidence,report:e=>signals.push(e),
      pauseAsr:(at,last,kind,extra)=>pauses.push({at,last,kind,extra}),
      tracker:{push(){},close(){},overlaps:(a,b)=>[{ms:b-a,segment:{id:'x',speakerId:'mix'}}],
        watchActivity(){return {isolating:()=>mode==='already-isolated',relation(){},
          current:()=>mode==='caller'?'reference':undefined,close(){}};},
        watchEnds(cb){return {push(){},close(){},beforeUpload(){
          const at=mode==='stale'?9600:10000;
          cb.onEdge({rise:true,stop:at,at});
        }};}}});
    t.after(()=>room.close());
    const add=(start,end,person)=>{
      room.push(Buffer.alloc((end-start)*32));
      room.hear({start,end,text:'line',final:true,utterance:{additions:{source:'livetranslate',speaker_id:person}}});
      return room.accepted('t'+start);
    };
    const one=add(0,5000,1);
    if (mode!=='no-contrast')room.aside(one);
    const two=add(5000,7200,2);
    const msg={role:'user',content:'line'};
    room.remember(msg,two);
    if(mode==='louder'){
      assert.equal(room.content(msg),'前景人声（说话人 B，比此前四秒响约14分贝）：line');
      const prior={role:'user',content:'line'};
      room.remember(prior,one);
      assert.equal(room.content(prior),'此前持续的背景人声（说话人 A）：line');
      assert.equal(prior.content,'line');
    }
    if(mode==='reset')room.reset();
    room.push(Buffer.alloc(2800*32));
    room.hear({start:mode==='short'?7900:7200,end:9990,text:'unfinished',final:false,utterance:{
      start_time:7200,end_time:9990,text:'unfinished',additions:{source:'stream'},
      words:mode==='word-times'?[asrWord('unfinished',8000)]:[]}});
    room.beforeUpload(evidence);
    room.beforeUpload(evidence);
    assert.equal(pauses.length,Number(mode==='louder'),mode);
    assert.equal(signals.filter(e=>e.kind==='participant').length,2);
    if(pauses.length)assert.deepEqual(pauses[0],{at:10000,last:10000,kind:'speaker-end',extra:{unreported:false,after:7200}});
    assert.equal(msg.content,'line');
    assert(!two.used);
  }
});

test('a continuous room segment cannot collapse confirmed A-B-A on a renewed socket',t=>{
  const room=observeRoom({speakerTurns:true,tracker:{push(){},close(){},overlaps:(a,b)=>[
    {ms:b-a,segment:{speakerId:'continuous',id:'same'}}
  ]}});
  t.after(()=>room.close());
  function hear(i,epoch,id){
    const start=i*1600,end=start+1400,text='utterance';
    room.push(Buffer.alloc(1600*32));
    room.hear({start,end,text,final:true,utterance:{additions:{
      source:'livetranslate',speaker_id:id,speaker_epoch:epoch}}});
    return room.accepted(String(i));
  }
  const a=hear(0,0,1);
  assert.equal(hear(1,1,1).person,a.person);
  const b=hear(2,1,2);
  assert(b.person && b.person!==a.person);
  assert.equal(hear(3,1,1).person,a.person);
  assert.equal(hear(4,1,2).person,b.person);
  assert.equal(hear(5,1,0).person,a.person);
  assert.equal(hear(6,2,2).person,a.person);
});

test('a renewed 3.8 stream can reuse speaker numbers without changing the local speakers',t=>{
  let speakerId;
  const room=observeRoom({tracker:{push(){},close(){},overlaps:(a,b)=>[
    {ms:b-a,segment:{speakerId,id:a}}
  ]}});
  t.after(()=>room.close());
  const hear=(start,local,epoch,code)=>{
    speakerId=local;
    room.push(Buffer.alloc(1600*32));
    const end=start+1400,text='发言';
    room.hear({start,end,text,final:true,utterance:{start_time:start,end_time:end,text,definite:true,
      additions:{source:'livetranslate',speaker_id:code,speaker_epoch:epoch}}});
    return room.accepted(String(start));
  };
  const a=hear(0,'caller',0,1), b=hear(1600,'other',0,2);
  assert.ok(a.person && b.person && a.person!==b.person);
  const unknown=hear(3200,undefined,1,1);
  assert.equal(unknown.person,undefined);
  const second=hear(4800,'other',1,1);
  assert.equal(second.person,b.person);
  assert.notEqual(second.code,a.code);
  assert.equal(hear(6400,'caller',1,2).person,a.person);
  assert.equal(hear(8000,'caller',2,1).person,a.person);
});

test('a response to ongoing speech alone does not train the optional reference; real acoustic gaps remain eligible',async()=>{
  for (const mode of ['off','continuous','level-drop','not-yet','stale','quiet','very-short']) {
    const logs=[],assignments=[];
    const tracker={overlaps:(a,b)=>[{ms:b-a,segment:{speakerId:'a'}}],close(){},push(){},
      verifyWindow:async pcm=>{assignments.push(pcm.length);return 'a';},watchActivity:()=>({
        enroll(){},drain(){},close(){},push(){},current(){},relation(){},isolating(){return false;}
      })};
    const end=mode==='very-short'?700:4000;
    const evidence={between:(a,b)=>{
      const past=a>=end;
      const voice=!(past && mode==='quiet');
      return {peakDb:past && mode==='level-drop'?-33:-17,voice,voicedMs:voice?b-a:0,runMs:voice?b-a:0};
    }};
    const room=observeRoom({tracker,report:e=>logs.push(e),evidence,speakerTurns:true,guardEnrollment:mode!=='off'});
    room.push(Buffer.alloc((end+(mode==='not-yet'?200:mode==='stale'?5000:800))*32),false,false);
    room.hear({start:0,end,text:'我们刚才聊到了花园。',final:true,playing:false});
    const t=room.accepted('one');
    assert.equal(!!t?.openEdge,mode==='continuous',mode);
    room.answered(t,'reply');
    await again();
    assert.equal(!!logs.find(e=>e.kind==='reference' && e.via==='defer'),mode==='continuous',mode);
    if (mode==='continuous') {
      assert.equal(t.anchor,undefined);
      assert.equal(assignments.length,0);
    } else if (mode!=='very-short') assert.equal(t.anchor,true,mode);
    room.close();
  }
});

test('an audible lookup under a returning aside checks separate foreground clips but never pairs an old turn',async()=>{
  for(const mode of ['contrast','off','same-voice','ambiguous','uncertain','wait','overlap','late','paired','reset','new']) {
    const enrollments=[];
    const tracker={close(){},push(){},pin(){assert.fail('no pairing');},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:a===6000?'b':'a'}}],
      embed:async pcm=>({embedding:pcm[0]===2 || mode==='same-voice' ? [1,0] : [0,1]}),
      watchActivity:()=>({enroll(buf){enrollments.push([buf.length,buf[0],buf.at(-1)]);},
        drain(){},close(){},push(){},current(){},relation(){},isolating(){return false;}})};
    const evidence={between:(a,b)=>({voice:true,voicedMs:b-a,peakDb:a>=6000 && a<9300 ? -17 : -28})};
    const room=observeRoom({tracker,evidence,speakerTurns:true,guardEnrollment:mode!=='off'});
    const hear=(a,b,who,text)=>{
      room.push(Buffer.alloc((b-a)*32,who),false,false);
      room.hear({start:a,end:b,text,final:true,playing:false,
        utterance:{start_time:a,end_time:b,text,speaker_id:who}});
      return room.accepted('u'+a);
    };
    const before=hear(0,6000,1,'We were already talking.');
    room.aside(before);
    const question=hear(6000,9300,2,'Can you check the train times?');
    assert.equal(question.contrast,true);
    room.used(question);
    const tail=hear(9300,10100,mode==='uncertain'?3:1,'A moment later.');
    if (mode==='ambiguous') question.parts=[{}];
    if (mode==='wait') tail.waiting=true;
    if (mode==='overlap') tail.overlap=true;
    if (mode==='paired') room.used(tail);
    if (mode==='late') room.push(Buffer.alloc(9000*32),false,false);
    if (mode==='reset') room.reset();
    if (mode==='new') hear(10100,11500,3,'A new caller.');
    room.renderedUnderAside(question);
    await again();
    assert.deepEqual(enrollments,mode==='contrast'?[[2400*32,2,2]]:[],mode);
    assert.equal(question.answered,undefined);
    assert.equal(question.anchor,undefined);
    assert.equal(before.ignored,true);
    room.close();
  }
});

test('playback timing distinguishes delayed incoming speech from a new interruption without moving the floor',()=>{
  for(const mode of ['early','timed','late','quiet','replay','reset','off','unrelated','stale','same-id']) {
    const room=observeRoom({speakerTurns:true,guardEnrollment:mode!=='off',
      tracker:{overlaps:()=>[],push(){},close(){}},
      evidence:{between:(a,b)=>({voice:mode!=='quiet',voicedMs:b-a,peakDb:-20})}});
    room.push(Buffer.alloc(4400*32),false,false);
    room.playbackStarted('q');
    room.push(Buffer.alloc(1200*32),false,true);
    const text='We need more time.';
    const start=mode==='late'?4500:3000;
    const utterance={text,start_time:start,end_time:5400,additions:{source:'stream'}};
    if (mode==='timed') utterance.anchor={start_time:3200,end_time:4010,lastStart:3700,
      from:0,to:12,chars:10,total:14,tokens:3};
    room.hear({start,end:5400,playing:true,text,utterance,final:false});
    if (mode==='replay') room.playbackStarted('q2');
    if (mode==='same-id') room.playbackStarted('q');
    if (mode==='reset') room.reset();
    if (mode==='stale') room.push(Buffer.alloc(21000*32),false,false);
    const note=room.priorSpeech({content:mode==='unrelated'?'Something else.':text},true);
    if (mode==='timed') assert.match(note,/已对齐/);
    else if (mode==='early' || mode==='same-id') assert.match(note,/麦克风/);
    else assert.equal(note,undefined,mode);
    assert.equal(utterance.text,text);
    room.close();
  }
});

test('only a sustained, timed local level shift is projected on the microphone text; never a speaker or a detour',()=>{
  for (const mode of ['rise','off','too-short','weak','fragment','click','silent-lead','different','stale']) {
    const evidence={between(a,b){
      const prior=a<5000;
      return {voice:true,voicedMs:prior && mode==='silent-lead'?0:b-a,
        peakDb:prior || mode==='click' && a!==5000 ? -24 : mode==='weak'?-22:-15};
    }};
    const room=observeRoom({tracker:{push(){},close(){},overlaps:()=>[]},speakerTurns:true,
      guardEnrollment:mode!=='off',evidence});
    room.push(Buffer.alloc((mode==='stale'?30000:7300)*32));
    const text='There are a number of familiar shapes. What is this? Look.';
    const from=text.indexOf('What'),to=text.indexOf(' Look');
    const anchor={from,to,tokens:3,chars:10,total:mode==='fragment'?16:42,
      start_time:5000,lastStart:5250,end_time:mode==='too-short'?5450:6300};
    room.hear({text,start:0,end:7000,playing:false,final:true,
      utterance:{text:mode==='different'?'new':text,start_time:0,end_time:7000,anchor}});
    const t=room.accepted('a'), m={role:'user',content:text};room.remember(m,t);
    const projected=room.content(m);
    if(mode==='rise'){
      assert.match(projected,/响约9分贝】What is this\?【响度标注结束】/);
      assert.doesNotMatch(room.content({...m}),/响度标注/);
      assert.equal(t.person,undefined); assert.equal(t.used,undefined);
    } else assert.doesNotMatch(projected,/响度标注/,mode);
    assert.equal(m.content,text);
    assert.equal(t.text,text);
    room.close();
  }
});

for (const review of ['ignore','confirm','ordinary','greeting','established']) test('reconsider a joined, still-open lookup on an already arrived turn: '+review, async t=>{
  const go=Promise.withResolvers();
  const {send,b,actions,requests}=await sharedCall(t,{
    chat:async function*(_,i) {
      if (i===1) { await go.promise; yield {type:'tools',calls:[lookup]}; }
      else if (review==='confirm') yield {type:'tools',calls:[{...lookup,id:'verified'}]};
      else yield {type:'text',text:'-'};
    },
  });
  if (review==='established') b.history.push({role:'user',content:'检查列车时间。'});
  if (review==='greeting' || review==='established')
    b.history.push({role:'assistant',content:'下午好。',playoutId:'welcome'});
  const reviewNeeded=review!=='ordinary' && review!=='established';
  // Stub only acoustic facts, not the speaker-change or tool paths.
  b.asr.contextualListening=true;
  const run=b.runTurn.bind(b);
  b.runTurn=(...args)=>{
    if (b.roomTurn && !requests.length) {
      b.roomTurn.openEdge=review!=='ordinary';
      b.roomTurn.combined=b.roomTurn.text;
    }
    return run(...args);
  };
  send(asr('车站访谈',0,1),asr('哪天发车？',1200,2));
  send(asr('我来回答。',2400,1));
  go.resolve(); await settle();
  assert.equal(requests.length,reviewNeeded?2:1);
  if (reviewNeeded) {
    assert.ok(requests[1].messages.at(-1).content.includes('我来回答。'));
    assert.ok(requests[0].signal.aborted);
    assert.ok(!requests[1].messages.some(m=>m.tool_calls));
  }
  assert.equal(actions.length,review==='ignore'||review==='greeting'?0:1);
});

test('a committed acoustic contrast survives one revision only in its own outgoing span',()=>{
  for(const mode of ['joined','unknown','off','stream','same']){
    const evidence={between:(a,b)=>({voice:true,voicedMs:b-a,peakDb:a>=6000 && a<9000 ? -19 : -28})};
    const room=observeRoom({evidence,speakerTurns:true,guardEnrollment:mode!=='off',followingSpeech:()=>480,
      tracker:{push(){},close(){},overlaps:()=>[]}});
    const hear=(a,b,who,text)=>{
      room.push(Buffer.alloc((b-a)*32,who),false,false);
      room.hear({start:a,end:b,text,final:true,playing:false,
        utterance:{start_time:a,end_time:b,text,speaker_id:who}});
      return room.accepted('u'+a);
    };
    const first=hear(0,6000,1,'Un programme du soir.');
    room.aside(first);
    const second=hear(6000,9000,2,'Can I ask you a question?');
    assert.ok(second.contrast);
    if(mode==='stream')second.streaming=true;
    const end=hear(9000,10400,mode==='same'?2:1,'Voici la suite.');
    const content=room.joined(end.id,second,mode==='unknown'?'x':second.text,(a,b)=>a+' '+b);
    const message={content};
    room.remember(message,end);
    const rendered=room.content(message);
    if(mode==='joined'){
      assert.match(rendered,/前景人声.*9分贝.*Can I ask/u);
      assert.equal(rendered.split('前景人声').length,2);
      assert.doesNotMatch(rendered.split('\n').at(-1),/前景人声/u);
      assert.equal(room.scene(message),undefined);
    }else assert.doesNotMatch(rendered,/前景人声/u,mode);
    assert.equal(message.content,content);
    room.close();
  }
});

test('confirmation after a return to the earlier voice leaves a guard band at the speaker change',async()=>{
  for (const mode of ['normal','stale','ambiguous']){
    const seen=[];
    const tracker={close(){},push(){},pin(){assert.fail('no pairing');},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:a===6000?'b':'a'}}],
      embed:async pcm=>({embedding:pcm[0]===2 && mode!=='ambiguous'?[0,1]:[1,0]}),
      watchActivity:()=>({enroll(buf){seen.push([buf.length,buf[0],buf.at(-1)]);},
        drain(){},close(){},push(){},current(){},relation(){},isolating(){return false;}})};
    const evidence={between:(a,b)=>({voice:true,voicedMs:b-a,peakDb:a>=6000 && a<10000 ? -16 : -27})};
    const room=observeRoom({tracker,evidence,speakerTurns:true,guardEnrollment:true});
    const hear=(a,b,who,text)=>{
      const input=Buffer.alloc((b-a)*32,who);
      if(who===2) input.fill(1,0,880*32);
      room.push(input,false,false);
      room.hear({start:a,end:b,text,final:true,playing:false,
        utterance:{start_time:a,end_time:b,text,speaker_id:who}});
      return room.accepted('u'+a);
    };
    room.aside(hear(0,6000,1,'The previous discussion.'));
    const t=hear(6000,10000,2,'Tell me about this picture, please.');
    room.used(t);hear(10000,10800,1,'More discussion.');
    room.renderedUnderAside(t);
    if (mode==='stale') room.reset();
    await again();
    assert.deepEqual(seen,mode==='normal'?[[2400*32,2,2]]:[],mode);
    assert.equal(t.answered,undefined);
    room.close();
  }
});

test('a foreground lookup can establish a meter under pending speech only with independent contrast',async()=>{
  for(const mode of ['clean','phase','soft','spike','same','late','replaced','new epoch','off','not used','no lookup','not ignored']){
    const enrolled=[];
    const tracker={close(){},push(){},pin(){assert.fail('never pair');},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:a===7000?'b':'a'}}],
      embed:async buf=>({embedding:buf[0]===2||mode==='same'?[1,0]:[0,1]}),
      watchActivity:()=>({enroll(buf){enrolled.push([buf.length,buf[0],buf.at(-1)]);},drain(){},close(){},push(){},current(){},relation(){},isolating(){return false;}})};
    const evidence={between:(a,b)=>{
      let db=-27;
      if (a>=7000 && b<=10400) {
        db=mode==='phase'?a%100===0?-23:-19:
          mode==='soft'?-23:mode==='spike'?(a===7660?-6:-24):-18;
      }
      return {peakDb:db,voice:true,voicedMs:b-a};
    }};
    const room=observeRoom({tracker,evidence,speakerTurns:true,guardEnrollment:mode!=='off'});
    const hear=(a,b,person,text)=>{
      room.push(Buffer.alloc((b-a)*32,person),false,false);
      room.hear({start:a,end:b,text,final:true,playing:false,utterance:{start_time:a,end_time:b,text,speaker_id:person}});
      return room.accepted('v'+a);
    };
    const prior=hear(0,7000,1,'The rain kept falling.');
    if(mode!=='not ignored') room.aside(prior);
    const t=hear(7000,10400,2,'Which platform goes to Oxford?');
    if(mode!=='not used') room.used(t);
    if(mode==='new epoch')room.reset();
    if(mode==='late')room.push(Buffer.alloc(8300*32),false,false);
    if(mode==='replaced')hear(10400,12300,3,'On another line.');
    room.renderedInMix?.(t,mode!=='no lookup');
    await again();
    assert.deepEqual(enrolled,['clean','phase'].includes(mode)?[[2400*32,2,2]]:[],mode);
    assert.equal(t.answered,undefined);
    assert.equal(t.anchor,undefined);
    room.close();
  }
});

test('a delivered answer is evidence to let another voice through, not a transfer of identity',()=>{
  for(const mode of ['other','reference','overlap','draft','ignored','off','old','changed']){
    const calls=[];
    const tracker={push(){},close(){},overlaps:()=>[],watchActivity(){return {
      relation(){return mode==='overlap'||mode==='reference'?mode:'other';},
      exchange:(at,who)=>calls.push([at,who]),isolating:()=>false,
      drain(){},close(){},current(){},push(){}};
    }};
    const room=observeRoom({tracker,speakerTurns:true,preserveMix:mode!=='off',guardEnrollment:true});
    room.push(Buffer.alloc(2300*32));
    const hear=()=>{
      const text='Which colour is it?';
      room.hear({text,start:0,end:1980,playing:false,final:true,utterance:{text,start_time:0,end_time:1980}});
      return room.accepted('id');
    };
    const t=hear(),before=t.person;
    if(mode==='old')room.push(Buffer.alloc(13000*32));
    if(mode==='changed')hear();
    if(mode==='ignored')room.aside(t);
    if(mode!=='draft')room.answered(t,'reply');
    assert.deepEqual(calls,['reference','other'].includes(mode)?[[2300,mode]]:[],mode);
    assert.equal(t.person,before);
    room.close();
  }
});

test('adjacent, unbroken exchanges can show their speaker clocks to Ultra without assigning an addressee',()=>{
  for (const mode of ['pair','joined','one','prior','off','gap','broken','no-edge','rise','single-edge','stale','quiet']){
    const logs=[];
    const room=observeRoom({tracker:{push(){},close(){},overlaps:()=>[]},guardEnrollment:mode!=='off',
      speakerTurns:true,followingSpeech(){},report:e=>logs.push(e),evidence:{between(a,b){
        return {voice:mode!=='quiet',voicedMs:mode==='quiet'?0:b-a};
      }}});
    const say=(id,voice,text,start)=>{
      room.push(Buffer.alloc((id===2&&mode==='gap'?2600:1200)*32));
      room.hear({text,start,end:start+1200,utterance:asr(text,start,voice),playing:false,final:true});
      return room.accepted(String(id));
    };
    const a=say(1,1,'Is the train here?',0);
    if(mode==='prior')room.answered(a,'voice');
    if(mode!=='no-edge')a.openEdge=true;
    const shift=mode==='gap'?1400:0;
    const b=say(2,mode==='one'?1:2,'Not yet.',1200+shift);
    if(mode!=='single-edge'&&mode!=='no-edge')b.openEdge=true;
    if(mode==='broken')b.handoff=true;
    const c=say(3,1,'Then I will wait.',2400+shift);
    if(mode==='rise')c.contrast=true;
    const original=mode==='joined'?room.joined(c.id,b,b.text,(x,y)=>x+' '+y):c.text;
    const m={content:original};room.remember(m,c);
    const bare=room.content(m);
    if(mode==='stale')say(4,2,'Next.',3600);
    const cue=room.scene(m);
    if (mode==='pair'||mode==='joined') {
      assert.match(cue,/A 0–1.2秒、B 1.2–2.4秒、A 2.4–3.6秒/);
      assert.doesNotMatch(cue,/train|wait|Not|旁白|拒绝|必须/);
      assert.deepEqual(room.pickup(c),[
        {声线:1,起:0,止:1200,拾音:'Is the train here?'},
        {声线:2,起:1200,止:2400,拾音:'Not yet.'},
        {声线:1,起:2400,止:3600,拾音:'Then I will wait.'},
      ]);
    } else {
      assert.doesNotMatch(cue??'',/段时序/,mode);
      assert.equal(room.pickup(c),undefined,mode);
    }
    assert.equal(room.content(m),bare);
    assert.equal(m.content,original);assert.equal(c.used,undefined);
    room.close();
  }
});

test('two uninterrupted voices carry immediate microphone time, not the third voice’s words',()=>{
  for(const mode of ['live','quiet','early','same','gap','short','prior','no-change','disabled']){
    const room=observeRoom({speakerTurns:true,guardEnrollment:mode!=='disabled',followingSpeech(){},
      tracker:{push(){},close(){},overlaps:()=>[]},
      evidence:{between(a,b){return {voice:true,voicedMs:mode==='quiet'&&a>=3600?80:b-a};}}});
    const say=(id,start,end,voice,text)=>{
      room.push(Buffer.alloc((end-(id===1?0:1800))*32));
      room.hear({start,end,utterance:asr(text,start,voice),text,playing:false,final:true});
      const t=room.accepted(String(id));
      t.openEdge=id===1||mode!=='no-change';
      return t;
    };
    const a=say(1,0,1800,1,'Is it time?');
    if(mode==='prior')room.answered(a,'ans');
    const b=say(2,mode==='gap'?2300:1800,mode==='short'?2600:3600,mode==='same'?1:2,'It is early.');
    const m={content:b.text};room.remember(m,b);
    room.push(Buffer.alloc((mode==='early'?200:800)*32));
    const cue=room.scene(m)??'';
    assert.equal(cue.includes('0.8秒人声'),mode==='live',mode);
    assert.doesNotMatch(cue,/time|early|第三人/);
    assert.equal(b.used,undefined);
    room.close();
  }
});

for (const verdict of ['L','R','U','err','bad','abort','established','speech','follow']) test('Ultra assesses a cold pickup independently of an operation: '+verdict, async t=>{
  const go=Promise.withResolvers(), source=[];
  const {send,b,actions,requests}=await sharedCall(t,{
    chat:async function*(req) {
      if (req.disposition) {
        source.push(req);
        if (verdict==='err') throw Error('no assessment');
        if (['abort','follow','speech'].includes(verdict)) await go.promise;
        yield {type:'text',text:verdict==='bad'?'L?':'RU'.includes(verdict)?verdict:'L'};
      } else if (verdict==='speech'||verdict==='follow'&&req.messages.at(-1).content.includes('Anyone?'))
        yield {type:'text',text:verdict==='speech'?'Welcome!':'-'};
      else yield {type:'tools',calls:[lookup]};
    }
  });
  if (verdict==='established') b.history.push({role:'user',content:'Hello.'});
  b.history.push({role:'assistant',content:'Hi!',playoutId:'welcome'});
  b.asr.contextualListening=true;
  b.room.pickup=()=>[{声线:1,起:0,止:1300,拾音:'Is it raining?'},{声线:2,起:1300,止:3000,拾音:'Check the forecast.'}];
  send(asr('Check the forecast.',0,1)); await settle();
  if(verdict==='abort'||verdict==='follow'||verdict==='speech'){
    assert.equal(actions.length,0);
    if(verdict==='abort') b.close();
    if(verdict==='follow') send(asr('Anyone?',1200,2));
    if(verdict==='speech') assert.ok(b.history.some(x=>x.role==='assistant' && x.content.includes('Welcome')));
    go.resolve();await settle();
  }
  assert.equal(source.length,verdict==='established'?0:verdict==='follow'?2:1);
  if(source.length) {
    assert.deepEqual(source[0].tools,[]);
    assert.equal(source[0].messages.length,2);
    assert.doesNotMatch(source[0].messages[1].content,/Hi!/);
    assert.equal(source[0].temperature,0);
    assert.notEqual(requests.find(x=>!x.disposition).messages,source[0].messages);
  }
  assert.equal(actions.length,['L','abort','follow','speech'].includes(verdict)?0:1);
});

test('a packet cut in one ignored voice cannot hide a measured rise by a second speaker',()=>{
  for (const mode of ['steady','different','space','overlap','active','similar','noise','off','reset']) {
    const evidence={between:(a,b)=>({voice:true,voicedMs:b-a,peakDb:a>=5400&&mode!=='similar'?-19:-27})};
    const room=observeRoom({evidence,speakerTurns:true,guardEnrollment:mode!=='off',followingSpeech:()=>480,
      tracker:{push(){},close(){},overlaps:()=>[]}});
    function hear(start,end,who,text) {
      room.push(Buffer.alloc((end-start)*32));
      room.hear({start,end,text,final:true,playing:false,utterance:{start_time:start,end_time:end,text,speaker_id:who}});
      return room.accepted('u'+start);
    }
    const a=hear(0,3000,mode==='different'?2:1,'Encore une gare.');
    if(mode!=='active') room.aside(a);
    if(mode==='reset') room.reset();
    if(mode==='overlap') a.overlap=true;
    if(mode==='space') room.push(Buffer.alloc(480*32));
    const b=hear(mode==='space'?3480:3000,5400,1,'Et la suivante.');
    room.aside(b);
    const c=hear(5400,mode==='noise'?6400:8000,2,'Can I ask you something?');
    assert.equal(Boolean(c.contrast),mode==='steady',mode);
    assert.equal(c.text,'Can I ask you something?');
    assert.equal(Boolean(a.quieter),false);
    assert.equal(Boolean(b.quieter),mode==='steady');
    room.close();
  }
});

test('a sustained change can use two settled foreground windows without trying alternative identities',async()=>{
  for(const mode of ['steady','soft','drop','inactive','no-voice','same','early','false-lead','loud-bed']) {
    const samples=[],learned=[],marks=[];
    const tracker={close(){},push(){},pin(){assert.fail('no pairing');},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:a===6000?'b':'a'}}],
      embed:async pcm=>{
        samples.push(pcm[0]);
        return {embedding:pcm[0]===3||mode==='same'||mode==='false-lead'?[1,0]:[0,1]};
      },
      watchActivity:()=>({enroll(buf){learned.push(buf[0]);},
        drain(){},close(){},push(){},current(){},relation(){},isolating:()=>false})};
    const evidence={between:(a,b)=>({voice:mode!=='no-voice',voicedMs:b-a,peakDb:a>=6000 && a<9600?-17:-28})};
    const room=observeRoom({tracker,evidence,speakerTurns:true,guardEnrollment:true,preserveMix:true,report:e=>marks.push(e.via)});
    function hear(a,b,who,text) {
      room.hear({start:a,end:b,text,final:true,playing:false,utterance:{start_time:a,end_time:b,text,speaker_id:who}});
      return room.accepted('u'+a);
    }
    room.push(Buffer.alloc(3800*32,mode==='loud-bed'?2:1));
    room.push(Buffer.alloc(2200*32,1));
    const before=hear(0,6000,1,'A story in the distance.');
    room.aside(before);
    const front=['early','false-lead','loud-bed'].includes(mode);
    room.push(Buffer.alloc(1200*32,front?3:1));
    room.push(Buffer.alloc(1200*32,mode==='soft'?1:3));
    room.push(Buffer.alloc(1200*32,mode==='drop'||(front&&mode!=='loud-bed')?1:3));
    const q=hear(6000,9600,2,'Can you check the forecast?');room.used(q);
    room.push(Buffer.alloc(800*32,1));
    hear(9600,10400,1,'The story continues.');
    if (mode==='inactive') room.reset();
    await again();samples.length=0;
    room.renderedUnderAside(q);
    await again();
    assert.equal(marks.includes('settled'),mode==='steady'||mode==='same'||mode==='loud-bed',mode);
    assert.equal(marks.includes('prominent'),mode==='early'||mode==='false-lead',mode);
    assert.deepEqual(learned,mode==='steady'||mode==='early'||mode==='loud-bed'?[3]:[],mode);
    assert.ok(samples.length<=3,mode);
    assert.equal(q.anchor,undefined);
    room.close();
  }
});

for (const decision of ['L','R','U','late']) test('opening speech honors an already available listening choice only before the first word: '+decision,async t=>{
  const go=Promise.withResolvers(),next=Promise.withResolvers();
  const {send,b,actions}=await sharedCall(t,{
    chat:async function*(req){
      if(req.disposition) {
        if(decision==='late') await go.promise;
        yield {type:'text',text:decision==='late'?'L':decision};
        return;
      }
      if(decision!=='late') await go.promise;
      yield {type:'text',text:'Welcome.'};
      await next.promise;
      yield {type:'text',text:' Have a nice day.'};
    }
  });
  b.asr.contextualListening=true;
  b.room.pickup=()=>[{声线:1,起:0,止:2100,拾音:'Is that the music room?'},{声线:2,起:2100,止:4400,拾音:'It is.'}];
  send(asr('It is.',0,1));await settle();go.resolve();await settle();next.resolve();await settle();
  assert.equal(actions.length,0);
  assert.equal(b.history.some(m=>m.role==='assistant' && m.content.includes('Have a nice day.')),decision!=='L');
  assert.equal(b.history.some(m=>m.role==='assistant' && m.content.includes('Welcome.')),decision!=='L');
});

test('an early voice-only release cannot consume the later final along with an unconfirmed read',async t=>{
  for(const later of [true,false]){
    const go=Promise.withResolvers();
    const {b,send,requests,actions,diagnostics}=await sharedCall(t,{options:{onFloorAnswer:()=>false},speakerTurns:true,embed,chat:async function*(_,i){
      if(i===1){await go.promise;yield {type:'tools',calls:[lookup]};}
      else yield {type:'text',text:'好。'};
    }});
    b.asr.contextualListening=true;
    b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
    send(asr('一段广播。',0,1),asr('明天有雨吗？',1200,2));await settle();
    b.room.returningAside=()=>true;
    send(asr('还有',2400,null,false));
    b.resumeRoom();await settle();
    assert.equal(requests.length,1);
    assert.ok(diagnostics.some(d=>d.kind==='continued' && d.via==='voice'),'speech only was released');
    if(later){
      b.sendAudio(track(1200,1));
      send(asr('先不要查啦。',2400,1));await settle();
      assert.ok(diagnostics.some(d=>d.kind==='continued' && d.via==='final'),'final was retained');
      assert.equal(requests.length,1);
    }
    go.resolve();await settle();
    assert.equal(actions.length,0,'never run the original operation');
    assert.equal(requests.length,later?2:1,'review an independently finalized follow-up once');
    if(later){
      const user=requests[1].messages.filter(m=>m.role==='user').map(m=>m.content).join(' ');
      assert.ok(user.includes('明天有雨吗') && user.includes('先不要查啦'));
    }
  }
});

test('two independent long bed intervals require separation both ways before a meter can begin',async()=>{
  for (const mode of ['ok','same','varied','unstable','reset','disabled','near','lookup-only']) {
    const learned=[],marks=[];let room,bed=0;
    // Unit embeddings with a marginal contrast on a short bed, two
    // corroborating longer observations only in the positive case.
    const a=[1,0,0,0],b=[.65,Math.sqrt(1-.65**2),0,0];
    const unit=(x,y,z=0)=>[x,y,z,Math.sqrt(1-x*x-y*y-z*z)];
    const short=unit(.58,.22),anchor=unit(.55,.19),other=unit(.54,.18,.37);
    const tracker={close(){},push(){},pin(){assert.fail('no pairing');},
      overlaps:(p,q)=>[{ms:q-p,segment:{id:p,speakerId:p===6000?'b':'a'}}],
      embed:async pcm=>{
        const duration=pcm.length/32;
        if(duration===1200)return {embedding:pcm[0]===4?b:a};
        if(duration===1500)return {embedding:mode==='same'?a:short};
        assert.equal(duration,2600);
        if(mode==='reset')room.reset();
        return {embedding:mode==='near'?unit(.63,.29):!bed++?anchor:
          mode==='unstable'?a:mode==='varied'?[0,0,1,0]:other};
      },
      watchActivity:()=>({enroll(buf){learned.push(buf.length/32);},
        drain(){},close(){},push(){},current(){},relation(){},isolating:()=>false})};
    const evidence={between:(p,q)=>({voice:true,voicedMs:q-p,peakDb:p>=6000&&p<9600?-17:-28})};
    room=observeRoom({tracker,evidence,speakerTurns:true,guardEnrollment:true,
      preserveMix:mode!=='disabled',report:e=>marks.push(e.via)});
    function hear(p,q,who,text){
      room.hear({start:p,end:q,text,final:true,playing:false,
        utterance:{start_time:p,end_time:q,text,speaker_id:who}});
      return room.accepted('u'+p);
    }
    room.push(Buffer.alloc(6000*32,1));
    const prev=hear(0,6000,1,'An account of a forest.');room.aside(prev);
    room.push(Buffer.alloc(2400*32,3));
    room.push(Buffer.alloc(1200*32,4));
    const q=hear(6000,9600,2,'How far away is that?');room.used(q);
    if(mode==='lookup-only')room.lookup(q); else room.renderedInMix(q,true);
    await again();await again();
    assert.equal(marks.includes('paired-bed'),mode==='ok',mode);
    assert.deepEqual(learned,mode==='ok'?[2400]:[],mode);
    assert.equal(q.anchor,undefined);
    room.close();
  }
});

test('a new louder voice can break an undecided continuous pickup without becoming the reference',()=>{
  for (const mode of ['rise','joined','stale','relabelled','no-rise','short','background','overlap','already-aside','same','handoff']) {
    const priorEnd=mode==='short'?5200:7800;
    const start=3000;
    const evidence={between:(a,b)=>({voice:true,voicedMs:b-a,peakDb:a>=priorEnd && mode!=='no-rise'?-17:-25})};
    const room=observeRoom({evidence,speakerTurns:true,guardEnrollment:true,followingSpeech:()=>800,
      tracker:{push(){},close(){},overlaps:()=>[]}});
    function part(start,end,who,text) {
      room.push(Buffer.alloc((end-start)*32));
      room.hear({start,end,text,final:true,playing:false,utterance:{start_time:start,end_time:end,text,speaker_id:who}});
      const t=room.accepted('u'+start);
      t.openEdge=true;
      return t;
    }
    part(0,start,mode==='same'?3:1,'Le train numéro dix.');
    const a=part(start,priorEnd,1,'Il est en retard.');
    if (mode==='already-aside') room.aside(a);
    if (mode==='overlap') a.overlap=true;
    if (mode==='handoff') a.handoff=true;
    const b=part(priorEnd,priorEnd+(mode==='background'?600:3000),mode==='same'?1:2,'How long is the journey?');
    const m={content:b.text};
    if (['joined','stale','relabelled'].includes(mode)) {
      m.content=room.joined('u'+priorEnd,a,a.text,(x,y)=>x+' '+y);
      assert.equal(b.sections.length,2);
      if (mode==='stale') b.sections[1].text+='!';
      if (mode==='relabelled') b.sections[0].person=b.person;
    }
    room.remember(m,b);
    const clock=room.scene(m);
    if (mode==='rise' || mode==='joined') {
      assert.equal(room.pickup(b),undefined);
      assert.match(clock,/8分贝/);
      assert.equal(Boolean(a.quieter),false);
      assert.equal(Boolean(b.contrast),false);
      assert.doesNotMatch(room.content(m),/前景人声/);
    } else if(['short','no-rise','same','background','stale','relabelled'].includes(mode)) {
      assert.equal(room.pickup(b)?.length,3,mode);
      assert.doesNotMatch(clock,/8分贝/);
    } else assert.equal(room.pickup(b),undefined);
    assert.equal(Boolean(b.contrast),mode==='already-aside');
    room.close();
  }
});

test('an interrupted read receipt stays paired through review without teaching the returning voice as the caller',async t=>{
  for(const mode of ['different','same','old']) {
    const {b,send,requests,actions,audio}=await sharedCall(t,{options:{onFloorAnswer:()=>false},speakerTurns:true,embed,chat:(_,i)=>
      i===1?[{type:'tools',calls:[lookup]}]:i===2?[{type:'tools',calls:[memoryRead]}]:[{type:'text',text:'查到了。'}]});
    b.asr.contextualListening=mode!=='old';
    b.sendAudio(track(1200,1));b.sendAudio(track(1200,2));
    send(asr('一段旁白。',0,1),asr('查一下赛程。',1200,2));await settle();send(asr('接着',2400,null,false));await settle();
    b.sendAudio(track(1200,1));await settle();
    b.submitToolResult('lookup',{results:[]});await settle();
    b.sendAudio(track(1200,1));await settle();
    assert.equal(requests.length,2,mode);
    assert.equal(audio.length,0);
    send(asr('接着讲下一期。',2400,mode==='same'?2:1));await settle();
    assert.equal(requests.length,3,mode);
    const messages=requests[2].messages;
    assert.ok(messages.some(m=>m.role==='user'&&m.content.includes('接着讲下一期')),mode);
    assert.deepEqual(messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['lookup']);
    assert.equal(messages.at(-1).role,mode==='different'?'tool':'user',mode);
    assert.equal(b.history.filter(m=>m.role==='user').at(-1).content,'接着讲下一期。');
    assert.equal(audio.length,1);
    if(mode==='different')assert.ok(!b.roomTurn.answered);
    assert.deepEqual(actions.map(a=>a.name),['web_search']);
  }
});

test('an ASR hole inside an observed exchange is not silence, but a break in voicing stays separate',()=>{
  for (const mode of ['continuous','quiet','first','second','stale','edge','rise','long','disabled','unknown']) {
    const gap=mode==='long'?1000:500;
    const evidence={between(a,b) {
      if(a>=3400 && b<=3400+gap) {
        if(mode==='unknown') throw Error('expired');
        const heard=mode==='quiet'?0:mode==='first'?Math.min(b,3750)-Math.min(a,3750):
          mode==='second'?Math.max(3550,b)-Math.max(3550,a):.70*(b-a);
        return {voice:heard>=100,voicedMs:heard};
      }
      return {voice:true,voicedMs:b-a};
    }};
    const room=observeRoom({tracker:{push(){},close(){},overlaps:()=>[]},guardEnrollment:mode!=='disabled',speakerTurns:true,followingSpeech(){},evidence});
    function add(id,speaker,text,start,len){
      room.push(Buffer.alloc((len+(id===3?gap:0))*32));
      room.hear({text,start,end:start+len,utterance:asr(text,start,speaker),playing:false,final:true});
      return room.accepted(String(id));
    }
    const a=add(1,1,'How far is the summit?',0,1800);
    const b=add(2,2,'Only a mile.',1800,1600);
    a.openEdge=true;b.openEdge=mode!=='edge';
    const c=add(3,1,'Why stop now?',3400+gap,1600);
    c.openEdge=true;
    if(mode==='rise')c.rise=9;
    if(mode==='stale')add(4,2,'After lunch.',5000+gap,1200);
    const projection=room.pickup(c);
    if(mode==='continuous'){
      assert.equal(projection?.length,3);
      assert.equal(projection[1].止,3400);
      assert.equal(projection[2].起,3900);
    }else assert.equal(projection,undefined,mode);
    assert.equal(c.text,'Why stop now?');
    assert.equal(c.used,undefined);
    room.close();
  }
});

test('a revised pair keeps each language observation scoped to its unanswered pickup',()=>{
  for (const mode of ['first','last','aside','off','played','different-text','one','stale','failed','stream','same']) {
    const room=observeRoom({speakerTurns:true,guardEnrollment:mode!=='off',
      evidence:{between:(a,b)=>({voice:true,voicedMs:b-a,peakDb:-22})},
      tracker:{push(){},close(){},overlaps:()=>[]}});
    const b=new UltraVoiceBridge({inputSampleRate:16000,tools:[],instructions:''},{
      chat:async function*(){},createAsr:()=>({}),speak:async()=>{}});
    const foreign='Pourquoi le ciel est bleu ?';
    const other='接下来是海洋探索。';
    b.room=room;b.openSpeech=()=>{};
    b.asr={speakerTurns:true,contextualListening:true,estimateLanguage(text){
      if(mode==='failed')throw Error('not available');
      return text.trim()===foreign?'fr':undefined;
    }};
    const hear=(start,end,speaker_id,text)=>{
      room.push(Buffer.alloc((end-start)*32),false,false);
      room.hear({start,end,text,final:true,playing:false,utterance:{text,speaker_id,start_time:start,end_time:end}});
      return room.accepted('p'+start);
    };
    const a=hear(0,2400,1,mode==='last'?other:foreign);
    if(mode==='aside')room.aside(a);
    if(mode==='played')a.answered=true;
    if(mode==='stream')a.streaming=true;
    const z=hear(2400,4340,mode==='same'?1:2,mode==='last'?foreign:other);
    const m={role:'user',content:mode==='one'?z.text:room.joined(z.id,a,mode==='different-text'?'Unrelated':a.text,(x,y)=>x+' '+y)};
    const before=m.content;
    room.remember(m,z);b.history.push(m);
    if(mode==='stale')hear(4340,5700,3,'Bonsoir.');
    const body=b.messagesWith().at(-1).content;
    if(['first','last'].includes(mode)){
      assert.match(body,mode==='first'?/第1段语种估计 fr/:/第2段语种估计 fr/);
      assert.match(body,/尚未回应/);
      z.overlap=true;
      b.enableAgentFloor=true;
      assert.match(b.messagesWith().at(-1).content,/尚未回应/);
      assert.match(b.overlapWords(m.content),/尚未回应/);
      assert.doesNotMatch(b.overlapWords(m.content,true),/尚未回应/);
      assert.doesNotMatch(body,/\[lang:fr\]/);
      assert.equal(body.split(foreign).length,2);
      assert.equal(body.split(other).length,2);
    }else assert.doesNotMatch(body,/第[12]段语种估计/);
    assert.equal(m.content,before);assert.equal(b.history.length,1);
    room.close();
  }
});

test('voiced frames preserve a sustained handover if syllable peaks and a late speaker cut pollute the comparison',()=>{
  for (const mode of ['shift','same','new-source','off','sparse','click','intermittent','active','weak','unvoiced','reset']) {
    // The earlier voice has a short stressed peak in most 100 ms bins.
    // A new, steady voice began just before a delayed ASR label.
    const evidence={between(a,b){
      let peakDb=-100,voicedMs=0;
      for (let i=a;i<b;i+=20) {
        const old=i%160===0 ? -24 : -28;
        const louder=mode==='weak' ? -23 : -20;
        const level=i<5600 ? old : mode==='intermittent' && i>7200 ? -28 :
          mode==='click' ? (i===7200 ? -7 : -28) : louder;
        peakDb=Math.max(peakDb,level);
        if((mode!=='sparse'||i<6000||i<6380) && (mode!=='unvoiced'||i<5600))voicedMs+=20;
      }
      return {peakDb,voicedMs,voice:voicedMs>=100};
    }};
    const room=observeRoom({evidence,speakerTurns:true,guardEnrollment:mode!=='off',followingSpeech:()=>440,
      tracker:{push(){},close(){},overlaps:()=>[]}});
    function hear(start,end,who,text) {
      room.push(Buffer.alloc((end-start)*32));
      room.hear({start,end,text,final:true,playing:false,utterance:{start_time:start,end_time:end,text,speaker_id:who}});
      return room.accepted('t'+start);
    }
    const a=hear(0,6000,1,'Closing announcements.');
    if(mode!=='active')room.aside(a);
    if(mode==='reset')room.reset();
    const b=hear(6000,mode==='new-source'?7680:9000,mode==='same'?1:2,'Could we discuss the schedule?');
    assert.equal(Boolean(b.contrast),mode==='shift',mode);
    assert.equal(Boolean(a.quieter),mode==='shift',mode);
    if(mode==='shift')assert.ok(b.rise>=6);
    room.close();
  }
});

test('a stronger new final goes to Ultra with both sources before an unsent answer, not after it',async t=>{
  for (const mode of ['switch','steady','legacy','search','previous answer']){
    const go=Promise.withResolvers();
    const {send,b,requests,audio}=await sharedCall(t,{
      speakerTurns:true,options:{onFloorAnswer(){return false;}},
      chat:async function*(_,i){
        if(i===1) await go.promise;
        yield {type:'text',text:i===1?'The park.':'The river.'};
      }
    });
    b.asr.preserveMix=mode!=='legacy';
    b.asr.contextualListening=true;
    send(asr('A distant voice.',0,1),asr('Where is the park?',1200,2));
    assert.equal(requests.length,1);
    const prior=b.response;
    b.room.renewedForeground=origin=>origin===prior.origin && mode!=='steady';
    if(mode==='search') prior.lookup=true;
    if(mode==='previous answer') prior.following={turn:0};
    send(asr('Where is the river?',2400,1,false));
    assert.equal(requests[0].signal.aborted,false);
    assert.equal(b.input.draft,prior);
    send(asr('Where is the river?',2400,1));
    assert.equal(requests[0].signal.aborted,mode==='switch',mode);
    go.resolve();await settle();await settle();
    if(mode==='switch'){
      assert.equal(requests.length,2);
      const message=requests[1].messages.findLast(m=>m.role==='user').content;
      assert.match(message,/Where is the park/);
      assert.match(message,/Where is the river/);
      assert.deepEqual(speakers(message),['A','B','A']);
      assert.equal(audio.length,1);
      assert.notEqual(audio[0],prior.id);
    }
  }
});

test('only a sustained new foreground over a weaker adjacent source warrants a draft review',()=>{
  for(const mode of ['new','flat','click','early','old','already answered','overlap','reverse','legacy','reset']){
    const evidence={between(a,z){
      const start=mode==='early'?4200:5600;
      const loud=mode!=='flat' && a>=start && a<start+(mode==='click'?80:1200);
      return {frames:(z-a)/20,voicedMs:z-a,voice:true,peakDb:loud?-13:-25};
    }};
    const r=observeRoom({preserveMix:mode!=='legacy',speakerTurns:true,evidence,
      tracker:{push(){},close(){},overlaps:()=>[]}});
    r.push(Buffer.alloc((mode==='old'?10600:8400)*32));
    r.hear({start:3000,end:5000,text:'A garden',final:true});
    const origin=r.accepted('one');
    origin.activity=mode==='reverse'?'reference':'other';
    if (mode==='already answered') origin.answered=true;
    if (mode==='reset') r.reset();
    r.hear({start:5020,end:7900,text:'A castle',final:true,playing:mode==='overlap'});
    assert.equal(r.renewedForeground(origin),mode==='new',mode);
    r.accepted('two');
    assert.equal(r.renewedForeground(origin),false);
    r.close();
  }
});

test('only sustained silence after a held interruption can send one recognizer hint, never a final',async t=>{
  const {createSpeechEvidence}=await import('./speech-evidence.mjs');
  const {pcm,vowel}=await import('../../scripts/candidate/noise-sounds.mjs');
  for(const mode of ['held','voice','room','old','other','off','noise','tiny','louder']){
    const hints=[],logs=[];
    const evidence=createSpeechEvidence({sampleRate:16000,harmonics:true});
    const room=observeRoom({speakerTurns:true,preserveMix:mode!=='off',guardEnrollment:true,evidence,
      tracker:{overlaps:()=>[],push(){},close(){}},report:e=>logs.push(e),
      pauseAsr:(...args)=>{hints.push(args);return true;}});
    t.after(()=>room.close());
    function feed(block,request=true) {
      for(let i=0;i<block.length;i+=640) {
        const a=block.subarray(i,i+640);evidence.push(a);
        room.push(a,mode==='old',mode!=='other',true);
        if(request)room.playbackGap(900);
      }
    }
    feed(Buffer.alloc(900*32),false);
    feed(mode==='noise'?Buffer.alloc(800*32):pcm(vowel(mode==='tiny'?.12:.8,-20,180)));
    feed(Buffer.alloc(340*32));
    assert.equal(hints.length,0);
    if(mode==='voice')feed(pcm(vowel(.4,-20,190)));
    else if(mode==='room'||mode==='louder')feed(pcm(vowel(.4,mode==='room'?-40:-24,150)));
    else feed(Buffer.alloc(1100*32));
    assert.equal(hints.length,mode==='held'?1:0,mode);
    if(mode==='held'){
      assert.equal(hints[0][0]-hints[0][1],400);
      assert.equal(hints[0][3].playbackGap,true);
      assert.equal(logs.filter(e=>e.kind==='endpoint' && e.basis==='playback-gap').length,1);
    }
    assert(!logs.some(e=>e.kind==='final'));
  }
});

test('the preceding aside supplies timing only for adjacent speech without a separate onset in this playback',()=>{
  for(const mode of ['aligned','revision','long','quiet','replay','different','tentative','missing','gap','rise','mixed','unsettled','unrelated','old','off','stale','newer']){
    const room=observeRoom({speakerTurns:true,preserveMix:mode!=='off',guardEnrollment:true,
      tracker:{overlaps:()=>[],push(){},close(){}},
      evidence:{between:(a,b)=>({voice:mode!=='quiet',voicedMs:mode==='quiet'?0:b-a,
        peakDb:mode==='rise' && a>=4900?-14:-27})}});
    room.push(Buffer.alloc(1600*32),false,false);
    room.playbackStarted('one');
    room.push(Buffer.alloc(5500*32),false,true);
    function add(id,start,end,text){
      const utterance={start_time:start,end_time:end,text,definite:true};
      room.hear({start,end,text,final:true,playing:true,utterance});
      return room.accepted(id);
    }
    const left=add('a',2200,4800,'后来他跟她说'), message={role:'user',content:left.text};
    if(mode!=='missing')room.remember(message,left);
    if(mode!=='unsettled' && mode!=='revision')room.aside(left);
    if(mode==='replay')room.playbackStarted('two');
    if(mode==='unrelated')message.content='别的';
    if(mode==='old')add('u',4800,4900,'然后');
    const t=add('b',mode==='gap'?6000:4900,mode==='long'?7100:6700,'停一下');
    if(mode==='different'){left.person=1;t.person=2;}
    if(mode==='mixed')t.mixed=[1,2];
    if(mode==='tentative')t.streaming=true;
    if(mode==='newer')add('c',6800,7000,'何时');
    if(mode==='stale')room.push(Buffer.alloc(3000*32),false,true);
    assert.equal(room.adjoining(message,t,mode==='revision'),['aligned','revision'].includes(mode),mode);
    room.close();
  }
});

test('a foreground probe requires evidence beyond the opening syllable on the same microphone clock',()=>{
  for(const mode of ['sustained','accent','fade','new accent','unvoiced','single click','quiet']){
    const e={between(a,b){
      const edge=a>=4000 && a<4240;
      const loud=a>=4360 && (mode==='sustained'||mode==='new accent'||mode==='single click');
      const before=mode==='new accent'&& a>=3200 && a<3880;
      const voice=mode!=='quiet' && (a<4300||mode!=='unvoiced');
      return {peakDb:edge || loud || before || mode==='unvoiced'&&a>4300 ? -20:mode==='fade'&&a>4300?-30:-32,
        voicedMs:voice ? mode==='single click' && a>=4360 ? 20:b-a:0,voice};
    }};
    assert.equal(sustainedRise(e,4240),mode!=='quiet',mode);
    assert(!foregroundContinues(e,4000,4400));
    assert.equal(foregroundContinues(e,4000,4660),mode==='sustained',mode);
  }
});
