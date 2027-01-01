import test from 'node:test';
import assert from 'node:assert/strict';
import {TurnContext} from './ultra-turn-context.mjs';
import {UltraVoiceBridge} from './ultra-voice-provider.mjs';

function clock() {
  let ms = 60000;
  const now = () => ms;
  return {ctx:new TurnContext(now),now,at:t=>{ ms=60000+t; }};
}

test('orders playback between labelled utterances, preserving text and the two independent clocks', () => {
  const {ctx,at}=clock();
  const first={content:'我想想。'}, second={content:'我想想。换你了。'};
  at(1200); ctx.remember(first,null,first.content,{start:100,end:800});
  ctx.sent('old'); at(1500); ctx.playback('old',true);
  at(1880); ctx.cursor('old',true,380); ctx.waiting(first);
  at(2100); ctx.cut('old','那条小'); at(2300);ctx.playback('old',false);
  at(7200); ctx.remember(second,first,'换你了。',{start:5600,end:6100});
  const raw='说话人 A：我想想。\n说话人 B：[lang:zh]换你了。';
  const text=ctx.render(raw,{message:second,parts:[{text:'我想想。'},{text:'换你了。'}]});
  assert.match(text,/1\.20 秒.*我想想。[\s\S]*1\.50 秒开始播放.*380 毫秒.*2\.30 秒停播.*那条小[\s\S]*7\.20 秒.*4\.80 秒.*B：\[lang:zh\]换你了。/u);
  assert.match(text,/静听/u);
  assert.match(text,/已.*处理.*新收到/u);
  assert.equal(second.content,'我想想。换你了。');
  assert.equal(ctx.render(raw,{message:{...second}}),raw);
});

test('a stale pause, resumed cursor, new line or handoff cannot invent a heard prefix', () => {
  const {ctx,at}=clock();
  ctx.sent('old');
  assert.match(ctx.playout().text,/起播未确认/u);
  ctx.playback('old',true); at(540); ctx.cursor('old',true,252);
  ctx.cursor('old',false,252); ctx.cursor('stale',true,660);
  assert.doesNotMatch(ctx.playout().text,/暂停/u);
  ctx.cut('old','车站'); ctx.playback('old',false,'车站的尽头');
  assert.doesNotMatch(ctx.playout().text,/尽头/u);
  ctx.sent('new');ctx.cut('stale','前文');ctx.playback('old',false,'车站');
  assert.equal(ctx.playout({responseId:'old'}),undefined);
  assert.doesNotMatch(ctx.playout().text,/前文|车站|停播/u);
  ctx.playback('new',true);ctx.playback('new',false,'说完了');
  assert.match(ctx.playout().text,/说完了/u);
  ctx.reset();
  assert.equal(ctx.playout(),undefined);
});

test('a pending preview is read-only, overlap is signed, rewritten or unaligned words do not inherit old partitions', () => {
  const {ctx,at}=clock();
  const a={content:'先说一半。'}, b={content:'另一句。'};
  ctx.remember(a,null,a.content,{start:10,end:1000});
  at(3000);ctx.waiting(a);
  const trial=ctx.render('改口',{draft:{start:820,end:1500},prior:a});
  assert.match(trial,/暂稿.*重叠 0\.18 秒/u);
  assert.equal(ctx.last.end,1000);
  ctx.remember(b,a,b.content,{start:1800,end:2400});
  const raw='A：另\nB：一句。';
  const result=ctx.render(raw,{message:b,parts:[{text:'另'},{text:'一句。'}]});
  assert.ok(result.endsWith(raw));
  assert.doesNotMatch(result,/静听|先说|暂稿/u);
  assert.match(result,/0\.80 秒/u);
});

function bridge(enabled=true) {
  const {now,at}=clock();
  const cleared=[];
  let live;
  const b=new UltraVoiceBridge({inputSampleRate:16000,instructions:'通话',tools:[],
    onFloorAnswer:()=>false,spokenSoFar:()=>live,onClearAudio:(_, {retiredResponseId})=>cleared.push(retiredResponseId)},
    {now,agentFloor:true,turnContext:enabled});
  return {b,at,cleared,position:p=>{live=p;}};
}

test('a final that predates first audio uses the latest playback cursor without swallowing the local clear', () => {
  const {b,at,cleared,position}=bridge();
  const msg={role:'assistant',content:'小溪流向山谷。',playoutId:'r'};
  const old={id:'r',live:true,controller:new AbortController(),said:[msg.content],message:msg,
    announced:true,speech:{abort(){},async close(){}}};
  const next={id:'s',floor:true,behind:old,live:true};
  b.history.push(msg);b.response=next;b.responses.add(old);b.responses.add(next);
  b.lastSpokenId='r';b.turnContext.sent('r');b.playbackState(true);
  at(900);position({responseId:'r',playedText:'小溪'});
  b.floorAnswer(next,true);
  assert.deepEqual(cleared,['r']);
  assert.equal(msg.content,'小溪（说到这里被打断了）');
  assert.equal(msg.unspoken,'流向山谷。');
  assert.equal(next.live,true);assert.equal(next.floor,false);
  assert.match(b.turnContext.playout().text,/「小溪」/u);
});

test('annotations do not cross a typed turn, tool response, goal, handoff or disabled flag', () => {
  const {b}=bridge(), msg={role:'user',content:'海边。'};
  b.history.push(msg);b.turnContext.remember(msg,null,msg.content,{});
  assert.match(b.messagesWith().at(-1).content,/定稿/u);
  assert.doesNotMatch(b.messagesWith(null,'receipt').at(-1).content,/定稿/u);
  assert.doesNotMatch(b.messagesWith({role:'user',content:'文字'}).at(-1).content,/定稿/u);
  b.goal={};assert.equal(b.agentFloor,false);b.goal=null;
  b.hold(true);b.hold(false);
  assert.equal(b.messagesWith().at(-1).content,'海边。');
  assert.equal(bridge(false).b.turnContext,undefined);
});

test('elapsed generation time alone cannot withdraw a speaker handoff but new playback evidence can',async()=>{
  for(const changed of [false,true]){
    const {b,at}=bridge();
    const events=[];
    b.room={multiple:()=>false,speaker:()=>2,sections:()=>undefined,content:m=>m.content,close(){}};
    b.input={text:'有风吗',start:500,end:1400,id:'in'};
    b.speak=async()=>{};
    b.chat=async function*({messages}){
      events.push(messages.at(-1).content);
      at(2100);
      if(changed){b.turnContext.sent('second');b.turnContext.playback('second',true)}
      yield {type:'text',text:'有风。'};
    };
    b.utteranceEnded=text=>events.push(text);
    at(1510);
    await b.tryHandoff({text:'有风吗',start:500,end:1400,claim(){events.push('claim');return true;},
      release(){events.push('release')}});
    assert.match(events[0],/暂稿 1\.51/u);
    assert.deepEqual(events.slice(1),changed?['release']:['claim','有风吗']);
    b.input=null;
    b.close();
  }
});

test('one still-playing line uses the existing spoken prefix, a real hold adds the device position',()=>{
  const {ctx,at}=clock();
  const m={content:'轮到你了'}, p={responseId:'a',said:'从前',playedText:'从前'};
  ctx.sent('a');ctx.playback('a',true);at(1150);
  ctx.remember(m,null,m.content,{start:100,end:700});
  assert.equal(ctx.render(m.content,{message:m,position:p,lead:'提示',progressIncluded:true}),'提示'+m.content);
  assert.match(ctx.observation(m,p,m.content).summary,/声源.*估计.*定稿/u);
  ctx.cursor('a',true,860);
  assert.match(ctx.render(m.content,{message:m,position:p,progressIncluded:true}),/暂停在 860.*从前/u);
});

test('only two exact separate microphone spans can be shown as old and latest caller text',()=>{
  for (const start of [900,1000,1245]) {
    const {ctx,at}=clock();
    const a={content:'说到一半。'}, b={content:'说到一半。请继续。'};
    ctx.remember(a,null,a.content,{start:250,end:1000});at(1700);
    ctx.remember(b,a,'请继续。',{start,end:1600});
    const v=ctx.observation(b,null,b.content);
    if(start>1000)assert.deepEqual([v.earlier,v.latest],['说到一半。','请继续。']);
    else assert.equal(v.latest,undefined);
    assert.equal(ctx.observation(b,null,'说话人 A：'+b.content).latest,undefined);
    assert.equal(ctx.observation(b,null,'[lang:zh]'+b.content).latest,undefined);
  }
});
