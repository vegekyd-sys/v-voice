import test from 'node:test';
import assert from 'node:assert/strict';
import {portraitMeaning,portraitChannel} from './portrait-channel.mjs';
import {portraitResponder} from './portrait-response.mjs';

function setup(tone=role=>role==='user'?'soft':'rising'){
  let time=0,key=0,visible=true,active=true;
  const queue=new Map(),sent=[],signals=[],observed=[];
  const set=(f,delay)=>{queue.set(++key,{f,due:time+delay});return key;};
  const advance=async ms=>{
    const end=time+ms;
    await Promise.resolve();
    while(true){
      const first=[...queue].sort((a,b)=>a[1].due-b[1].due)[0];
      if(!first||first[1].due>end)break;
      time=first[1].due;queue.delete(first[0]);
      first[1].f();await Promise.resolve();
    }
    time=end;
    await Promise.resolve();
  };
  const channel=portraitMeaning({
    set,cancel:id=>queue.delete(id),now:()=>time,active:()=>active,visible:()=>visible,
    sink:{signal:value=>signals.push(value),tone},
    observe:value=>observed.push(value),
    request:(body,{signal})=>new Promise(resolve=>{
      sent.push({body,signal,finish:(look,revision=body.revision,gesture)=>resolve({look,revision,movement:'nod',gesture})});
    })
  });
  const send=(type,fields={},mute=false)=>channel.receive({type,...fields},mute);
  const text=(role,text,final=true)=>send('transcript',{role,text,final});
  return {advance,send,text,channel,sent,signals,observed,show:x=>visible=x,attached:x=>active=x};
}

test('only a compact visual constraint crosses the portrait boundary, never arbitrary output',async()=>{
  let state,criteria;
  const responder=portraitResponder(async (s,q)=>{
    state=s;criteria=q;
    return {answers:{look:{type:'choice',choice:'tender'},movement:{type:'choice',choice:'admin'},extra:'untrusted'}};
  });
  const context={revision:1,tone:'soft',turns:Array.from({length:5},(_,i)=>({role:'user',text:String(i).repeat(260),id:'private'})),audio:'excluded'};
  const call={context,owner:'owner',isCurrent:()=>true};
  const answer=await responder.select(call);
  assert.equal(Object.keys(criteria.look.criteria).length,12);
  assert.equal(state.tone,'soft');
  assert.equal(state.turns.length,4);assert.equal(state.turns[0].text,'1'.repeat(220));
  assert.deepEqual(Object.keys(state.turns[0]),['role','text']);
  assert.equal(state.audio,undefined);
  assert.equal(answer.look,'tender');assert.equal(answer.movement,'still');assert.equal(answer.extra,undefined);
  assert.equal((await responder.select(call)).reason,'rate_limited');
  const bad=portraitResponder(async()=>({answers:{look:{type:'choice',choice:'constructor'}}}));
  assert.equal((await bad.select(call)).reason,'invalid');
  assert.equal((await portraitResponder(null).select(call)).reason,'unavailable');
  const failed=portraitResponder(async()=>{throw Error('credentials');});
  assert.equal((await failed.select(call)).reason,'unavailable');
});
test('subsequent selection, hangup and session changes revoke obsolete inferences',async()=>{
  let t=1;
  const waiting=[];
  const responder=portraitResponder((s,q,signal)=>new Promise(resolve=>{
    waiting.push({signal,accept:()=>resolve({answers:{look:{type:'choice',choice:'playful'}}})});
  }),()=>t);
  const call={owner:'sample',context:{turns:[{role:'user',text:'turn'}],revision:1},isCurrent:()=>true};
  const a=responder.select(call);t+=351;
  const b=responder.select(call);
  assert.ok(waiting[0].signal.aborted);
  responder.forget('sample');assert.ok(waiting[1].signal.aborted);
  waiting[0].accept();waiting[1].accept();
  assert.equal((await a).reason,'superseded');assert.equal((await b).reason,'superseded');
  const c=responder.select({...call,isCurrent:()=>false});waiting[2].accept();
  assert.equal((await c).reason,'superseded');
});

test('a stable partial can lift the eyes, never a head gesture. A changed ending retracts it',async()=>{
  const {advance,send,text,sent,signals}=setup();
  send('input.speech.started');
  send('input.caption',{text:'这段对话用于测试眼神'});
  await advance(805);
  assert.equal(sent.length,1);assert.equal(sent[0].body.tone,'soft');
  sent[0].finish('curious');await advance(1);
  assert.equal(signals.at(-1).movement,'still');assert.equal(signals.at(-1).look,'curious');
  text('user','纠正后的内容');
  assert.ok(signals.some(x=>x.kind==='revise'));
  await advance(500);sent[1].finish('concerned');await advance(10);
  assert.equal(signals.at(-1).look,'concerned');
  assert.equal(signals.at(-1).movement,'nod');
  assert.equal(sent[1].body.turns.length,1);
  assert.equal(sent[1].body.partial,false);
});
test('a rapid answer preserves the final user reaction before the reply is selected',async()=>{
  const {advance,text,sent,signals}=setup();
  text('user','第一段');text('assistant','第一句回答');
  await advance(0);assert.equal(sent[0].body.turns.at(-1).role,'user');
  sent[0].finish('delighted');await advance(450);
  assert.equal(signals.at(-1).look,'delighted');
  assert.equal(sent[1].body.turns.length,2);
  assert.equal(sent[1].body.tone,'rising');
  sent[1].finish('playful');await advance(0);
  assert.equal(signals.at(-1).look,'playful');
});
test('captions corrected in flight, ignored speech, mute and hangup cannot leak expressions',async()=>{
  const {advance,send,sent,signals,channel,text}=setup();
  send('input.speech.started');send('input.caption',{text:'一个即将被更正的字幕'});
  await advance(880);
  send('input.caption',{text:'换成另一段稳定的话'});
  assert.ok(sent[0].signal.aborted);sent[0].finish('delighted');
  await advance(560);assert.equal(sent.length,2);
  send('input.speech.ignored');sent[1].finish('delighted');await advance(10);
  assert.equal(signals.at(-1).kind,'aside');
  send('input.speech.started');send('input.caption',{text:'关闭麦克风前未完成'});
  channel.mute();await advance(1100);assert.equal(sent.length,2);
  send('input.speech.started',{},true);
  send('input.caption',{text:'处于静音状态的音频'},true);
  send('input.speech.started',{prior:true});
  await advance(1200);assert.equal(sent.length,2);
  text('user','契约测试');await advance(0);channel.dispose();
  sent[2].finish('curious');await advance(1);
  assert.equal(signals.filter(x=>x.kind==='meaning').length,0);
});
test('a real cut takes precedence over a delayed assistant cue. Hiding the page suppresses requests',async()=>{
  const {advance,send,sent,signals,text,show}=setup();
  text('assistant','很长的开场回复');await advance(1);
  send('audio.clear',{reason:'interrupted'});
  assert.ok(sent[0].signal.aborted);
  sent[0].finish('delighted');await advance(500);assert.equal(signals.at(-1).kind,'cut');
  show(false);text('user','不可见');await advance(600);assert.equal(sent.length,1);
  show(true);text('user','重新开始');await advance(10);
  sent[1].finish('delighted',99);await advance(10);
  assert.ok(!signals.some(x=>x.kind==='meaning'));
});
test('a delayed final can use the last in-turn cadence without attaching it to a typed message',async()=>{
  let tone='falling';
  const {advance,send,text,sent}=setup(()=>tone);
  send('input.speech.started');
  send('input.caption',{text:'短句'});
  tone=undefined;await advance(1950);
  text('user','完整句子');await advance(0);
  assert.equal(sent[0].body.tone,'falling');
  sent[0].finish('curious');await advance(460);
  tone='bright';
  send('transcript',{role:'user',text:'另一场景',typed:true,final:true});await advance(20);
  assert.equal(sent[1].body.tone,undefined);
});

test('old sessions do not receive a new audio signal or microphone window',async()=>{
  const seen=[],c=portraitChannel();
  await c.load(()=>({face:id=>({signal:v=>seen.push([id,v.kind]),tone:()=>id,hear:(_a,_b,_c,s)=>seen.push([id,s.length])})}));
  const old=c.attach('old'),live=c.attach('new');
  old.signal({kind:'cut'});old.hear(1,true,.07,new Int16Array(480));
  assert.equal(old.tone('user'),undefined);
  live.signal({kind:'yield'});live.hear(.12,true,.07,new Int16Array(480));
  assert.equal(live.tone('user'),'new');
  assert.deepEqual(seen,[['new','yield'],['new',480]]);
});

test('the same visual request selects a face, a head cue and a permitted hand gesture',async()=>{
  const samples=[];
  const choose=async(role,gesture,partial=false)=>{
    const responder=portraitResponder(async(state,questions)=>{
      samples.push({state,questions});
      return {answers:{look:{type:'choice',choice:'curious'},movement:{type:'choice',choice:'nod'},
        gesture:{type:'choice',choice:gesture},freeText:'ignore'}};
    });
    return responder.select({owner:'fixture',context:{turns:[{role,text:'上下文'}],revision:1,partial,tone:'animated'},isCurrent:()=>true});
  };
  const answer=await choose('assistant','balance');
  assert.equal(samples.length,1);
  assert.equal(samples[0].state.tone,'animated');
  assert.equal(Object.keys(samples[0].questions.gesture.criteria).length,9);
  assert.equal(answer.gesture,'balance');assert.equal(answer.movement,'nod');assert.equal(answer.look,'curious');
  assert.equal(answer.freeText,undefined);
  for(const invalid of [undefined,'thumbsUp','constructor','__proto__','',true,['offer']]){
    assert.equal((await choose('assistant',invalid)).gesture,'rest');
  }
  assert.equal((await choose('user','offer')).gesture,'rest');
  assert.equal((await choose('user','listen',true)).gesture,'listen');
  assert.equal((await choose('user','heart',true)).gesture,'rest');
  assert.equal((await choose('user','heart',false)).gesture,'heart');
});

test('closed hand cues reach the scene without conversation text or a second classification call',async()=>{
  const {advance,sent,signals,text}=setup();
  text('user','第一句');text('assistant','第二句');
  await advance(0);sent[0].finish('attend',1,'point');await advance(450);
  assert.equal(signals.at(-1).gesture,'rest');
  sent[1].finish('explain',2,'offer');await advance(500);
  assert.equal(sent.length,2);
  assert.deepEqual(signals.at(-1),{kind:'meaning',role:'assistant',look:'explain',movement:'nod',partial:false,revision:2,gesture:'offer'});
});

test('a streamed thought keeps growing while the previous facial cue resolves, without a token loop',async()=>{
  const {advance,sent,text,signals}=setup();
  text('user','对比一下');text('assistant','可以从这里开始',false);
  await advance(0);
  text('assistant','。另一种',false);await advance(113);
  text('assistant','办法也可以。',false);
  sent[0].finish('consider',1,'rest');
  await advance(320);
  assert.equal(sent[1].body.turns.at(-1).text,'可以从这里开始。另一种办法也可以。');
  assert.equal(sent[1].body.partial,true);
  sent[1].finish('explain',2,'balance');
  for(let n=0;n<18;n++){text('assistant','甲乙',false);await advance(75);}
  assert.equal(sent.length,2);
  assert.equal(signals.at(-1).gesture,'balance');
});

test('incomplete speech can invite listening, without acting out a tentative claim',async()=>{
  const {advance,sent,signals,send}=setup();
  send('input.speech.started');send('input.caption',{text:'你能听见我的声音吗'});
  await advance(525);sent[0].finish('curious',1,'heart');await advance(20);
  assert.equal(signals.at(-1).gesture,'rest');assert.equal(signals.at(-1).movement,'still');
  await advance(1790);send('input.caption',{text:'你能听见我的声音吗我很小声'});
  await advance(400);sent[1].finish('curious',2,'listen');await advance(10);
  assert.equal(signals.at(-1).gesture,'listen');
  assert.equal(signals.at(-1).partial,true);
});

test('a replaced or interrupted draft cannot move the arms of its successor',async()=>{
  for(const reason of ['response-replaced','interrupted']){
    const {advance,sent,signals,send,text}=setup();
    text('assistant','前一轮尚未回答完',false);await advance(200);
    send('audio.clear',{reason});
    assert.equal(sent[0].signal.aborted,true);
    sent[0].finish('delighted',1,'wave');
    await advance(350);
    assert.equal(signals.at(-1).kind,reason==='response-replaced'?'replacement':'cut');
    text('assistant','最后的回复');await advance(15);
    assert.equal(sent[1].body.turns.at(-1).text,'最后的回复');
    sent[1].finish('attend',2,'answer');await advance(15);
    assert.equal(signals.at(-1).gesture,'answer');
    assert.ok(!signals.some(x=>x.gesture==='wave'));
  }
});

test('a spatial renderer asks once for visual meaning, with no clip, vectors or arbitrary text',async()=>{
  const sent=[];
  const responder=portraitResponder(async (state,q)=>{
    sent.push([state,Object.keys(q)]);
    const choice=value=>({type:'choice',choice:value});
    return {answers:{look:choice('consider'),movement:choice('still'),gesture:choice('wave'),
      subject:choice('second'),direction:choice('gather'),extent:choice('clear'),extra:choice('ignored')}};
  });
  const result=await responder.select({owner:'fixture',context:{turns:[{role:'assistant',text:'一段文字'}],
    revision:42,tone:'rising',spatial:true},isCurrent:()=>true});
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0][1],['look','movement','subject','direction','extent']);
  assert.deepEqual(result.space,{subject:'second',direction:'gather',extent:'clear'});
  assert.equal(result.gesture,undefined);
  assert.equal(result.extra,undefined);
  assert.equal(result.revision,42);
});

test('spatial clipping, late delivery and the listening role survive the client boundary',async()=>{
  const out=[],calls=[];
  const channel=portraitChannel();
  const sink=channel.attach({});
  assert.equal(sink.spatial,false);
  await channel.load(()=>({visible:true,face:()=>({spatial:true,signal:e=>out.push(e)})}));
  assert.equal(sink.spatial,true);
  const requests=[];
  const stream=portraitMeaning({sink,visible:()=>true,active:()=>true,now:()=>10000,
    set:(fn,delay)=>{if(!delay)requests.push(fn);return fn;},cancel:()=>{},
    request:async params=>{
      calls.push(params);
      return {revision:params.revision,look:'curious',movement:'still',gesture:'wave',
        space:{subject:'first',direction:'outward',extent:'broad',text:'unused'}};
    }});
  stream.receive({type:'transcript',role:'user',text:'一段文字',final:true});
  await requests.shift()();
  assert.equal(calls.length,1);
  assert.equal(calls[0].spatial,true);
  assert.deepEqual(out.at(-1),{kind:'meaning',role:'user',look:'curious',movement:'still',
    partial:false,revision:1,space:{subject:'partner',direction:'stay',extent:'quiet'}});
  stream.dispose();sink.end();
});
test('a malformed scene description never becomes an emphatic action',async()=>{
  for(const bad of [null,'injected',{},'constructor','__proto__',false,['broad']]){
    const responder=portraitResponder(async()=>({answers:{
      look:{type:'choice',choice:'curious'},direction:{type:'choice',choice:bad},
      subject:{type:'choice',choice:bad},extent:{type:'choice',choice:bad}
    }}));
    const cue=await responder.select({owner:'example',context:{revision:1,spatial:true,turns:[{role:'assistant',text:'内容'}]},isCurrent:()=>true});
    assert.deepEqual(cue.space,{subject:'neutral',direction:'stay',extent:'quiet'});
  }
});


test('an incomplete spatial result stays still without losing the expression',async()=>{
  const choice=value=>({type:'choice',choice:value});
  for(const missing of ['subject','direction','extent',null]){
    const answers={look:choice('welcome'),movement:choice('nod'),subject:choice('pair'),
      direction:choice('spread'),extent:choice('broad')};
    if(missing)delete answers[missing];
    const responder=portraitResponder(async()=>({answers}));
    const result=await responder.select({owner:'fixture',isCurrent:()=>true,
      context:{turns:[{role:'assistant',text:'两种选择'}],partial:true,revision:1,spatial:true}});
    assert.equal(result.space.extent,missing?'quiet':'clear');
    assert.equal(result.look,'welcome');
    assert.equal(result.movement,'nod');
    assert.equal(result.gesture,undefined);
  }
});

test('a changed character or cleared response drops an old spatial decision',async()=>{
  for(const reason of ['character','stop','response-replaced']){
    const ready=[],signals=[];
    const sink={spatial:true,signal:msg=>signals.push(msg)};
    let finish;
    const stream=portraitMeaning({sink,visible:()=>true,active:()=>true,now:()=>4000,
      set:(fn,delay)=>{if(!delay)ready.push(fn);return fn;},cancel:()=>{},
      request:()=>new Promise(resolve=>{finish=resolve;})});
    stream.receive({type:'transcript',role:'assistant',text:'两种选择',final:true});
    const task=ready.shift()();
    if(reason==='character')sink.spatial=false;
    else stream.receive({type:'audio.clear',reason});
    finish({revision:1,look:'welcome',space:{subject:'pair',direction:'spread',extent:'clear'}});
    await task;
    assert.deepEqual(signals.map(e=>e.kind),reason==='character'?[]:[reason==='stop'?'cut':'replacement']);
    stream.dispose();
  }
});
