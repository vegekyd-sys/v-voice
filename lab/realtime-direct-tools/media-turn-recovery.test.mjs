import test from 'node:test';
import assert from 'node:assert/strict';
import {createMediaTurnRecovery,createMediaPromiseJudge} from './media-turn-recovery.mjs';
import {mediaStatusQuestion} from './media-cli-policy.mjs';

test('describing media after playback is not a promise to draw it',()=>{
 let at=0;const sent=[],state={current:true};
 const r=createMediaTurnRecovery({state:()=>state,resume:t=>sent.push(t),now:()=>at});
 for(const text of ['好，来看看画面。远处的画面更亮。','可以，这段动画里有两只小鸟。','好，这幅图画里的树是蓝色的。']){
  r.user('给我看一下。');state.playing=true;r.assistant(text);at+=15000;r.tick();
  state.playing=false;at+=2000;r.tick();assert.equal(sent.length,0,text);
 }
 for(const text of ['好，我来画一张图。','好，我来画这幅画面。','好，我来做一段动画。','就让小鸭子动起来。']){
  const before=sent.length;
  r.user();r.assistant(text);at+=2000;r.tick();r.tick();assert.equal(sent.length,before+1,text);
 }
});

test('only an unfulfilled commitment is nudged once; a real call, new turn or interruption supersedes it',()=>{
 let at=0;const sent=[],state={current:true};
 const r=createMediaTurnRecovery({state:()=>state,resume:t=>sent.push(t),now:()=>at,settleMs:10});
 r.user();r.assistant('好，就让小赛车往前开，做5秒短视频。');at=20;state.playing=true;r.tick();assert.equal(sent.length,0);
 state.playing=false;r.tick();r.tick();assert.equal(sent.length,1);assert.match(sent[0],/不增加授权/);
 r.user();r.assistant('好，我来做这张图片。');r.started();at=40;r.tick();assert.equal(sent.length,1);
 r.user();r.assistant('好，我来做视频。');r.user();at=60;r.tick();assert.equal(sent.length,1);
 for(const text of ['可以，要不要出一张图片？','好，视频做好了。','如果需要的话，我可以做视频。','好，我来解释视频的原理。']){
  r.user();r.assistant(text);at+=20;r.tick();
 }assert.equal(sent.length,1);
 r.user();r.assistant('好，我来做视频。');state.ending=true;at+=20;r.tick();assert.equal(sent.length,1);
});
test('progress questions never authorize another media generation, but edits remain distinct',()=>{
 for(const text of ['做好了吗？','做了没啊？','你有在做吗？','开始了吗','视频怎么样了','好了没','做完了吗'])assert.equal(mediaStatusQuestion(text),true,text);
 for(const text of ['把这张图动起来','换成红色，再做一个','可以，开始吧','这张不好，重做吧','做一个写着“做好了吗”的图片'])assert.equal(mediaStatusQuestion(text),false,text);
});

test('a promise to work from a picture, and "it is being made" when nothing is, are unkept too; something really being made is not',()=>{
 let at=0;const sent=[],state={current:true};
 const r=createMediaTurnRecovery({state:()=>state,resume:t=>sent.push(t),now:()=>at,settleMs:10});
 // Call of 11/22 01:53: both were said, no tool was called.
 r.user();r.assistant('好，就用你说的那张现成的烤鸡扭结图来做，不用重新画。');at+=20;r.tick();assert.equal(sent.length,1);
 r.user();r.assistant('刚启动，正在用你点的那张烤鸡扭结实拍图生成，等几秒就好。');at+=20;r.tick();assert.equal(sent.length,2);
 r.user();state.making=true;r.assistant('还在生成那张图，马上就好。');at+=20;r.tick();assert.equal(sent.length,2);
 state.making=false;
 for(const text of ['好，我讲讲这张图是怎么做出来的。','好，视频做好了，你看看。']){r.user();r.assistant(text);at+=20;r.tick();}
 assert.equal(sent.length,2);
 r.user();r.assistant('好，我找几张图给你看，做个对比。');r.started();at+=20;r.tick();assert.equal(sent.length,2);
});

test('judged: V describing the camera is no promise; a judged promise not followed by a tool is nudged once',async()=>{
 let at=0;const sent=[],asked=[],state={current:true},audits=[];
 const verdicts={'好，我顺着镜头慢慢说。现在画面切到桌面，正对着一把白色小机械键盘。':0.04,'好，我这就给你画一张Q版的。':0.92};
 const judge=createMediaPromiseJudge({evaluate:async(input,questions)=>{asked.push({input,questions});return {answers:{promised:{type:'noul',noul:verdicts[input.said]}}};}});
 const r=createMediaTurnRecovery({state:()=>state,resume:t=>sent.push(t),judge,audit:e=>audits.push(e),now:()=>at,settleMs:10});
 const settle=async()=>{at+=20;r.tick();await new Promise(resolve=>setImmediate(resolve));r.tick();};
 // Production 12/05 02:16: the words took this for a promise to make a picture.
 r.user('你把你看见的东西说出来就好');r.assistant('好，我顺着镜头慢慢说。现在画面切到桌面，正对着一把白色小机械键盘。');await settle();
 assert.equal(sent.length,0);
 assert.equal(asked[0].input.request,'你把你看见的东西说出来就好');
 assert(asked[0].questions.promised.predicate);
 r.user('给我画一张Q版的');r.assistant('好，我这就给你画一张Q版的。');await settle();
 assert.equal(sent.length,1);
 assert.deepEqual(audits.filter(e=>e.type==='media.promise-judged').map(e=>e.promised),[false,true]);
 // Not again in the same turn; and a tool call started in time is no unkept promise (the judge is not even asked).
 r.assistant('好，我这就给你画一张Q版的。');await settle();assert.equal(sent.length,1);
 r.user('再画一张');r.assistant('好，我这就给你画一张Q版的。');r.started();await settle();assert.equal(sent.length,1);assert.equal(asked.length,2);
});

test('judged: a turn the task check still holds waits for it, and one it handed on is never nudged',async()=>{
 // Call 99c5ff68: "已经在做了，等方案排好" was taken for a picture, and the caller told to say "开始做", three times.
 let at=0;const sent=[],state={current:true,taskHolds:true};
 const judge=async()=>({promised:true,probability:1,ms:1});
 const r=createMediaTurnRecovery({state:()=>state,resume:t=>sent.push(t),judge,now:()=>at,settleMs:10});
 const settle=async()=>{at+=20;r.tick();await new Promise(resolve=>setImmediate(resolve));r.tick();};
 r.user('有做吗？');r.assistant('已经在做了，等方案排好');await settle();await settle();
 assert.equal(sent.length,0);
 r.started();state.taskHolds=false;await settle();assert.equal(sent.length,0);
 // The task check said no: a real promise of a picture is still caught.
 r.user('给我画一张');r.assistant('好，我这就画。');state.taskHolds=true;await settle();assert.equal(sent.length,0);
 state.taskHolds=false;await settle();assert.equal(sent.length,1);
});

test('judged with no answer from the judge: never nudged, the words do not stand in',async()=>{
 let at=0;const sent=[];
 const r=createMediaTurnRecovery({state:()=>({current:true}),resume:t=>sent.push(t),judge:async()=>null,now:()=>at,settleMs:10});
 r.user('做个视频');r.assistant('好，就让小赛车往前开，做5秒短视频。');at+=20;r.tick();await new Promise(resolve=>setImmediate(resolve));r.tick();
 assert.equal(sent.length,0);
 const timedOut=await createMediaPromiseJudge({timeoutMs:20,evaluate:(input,questions,signal)=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))})({said:'x'});
 assert.equal(timedOut.promised,null);
});

test('a judge used only while judging() says so: the voice that has the call decides how a promise is told', async ()=>{
 let at=0,seeing=false;const sent=[],asked=[];
 const r=createMediaTurnRecovery({state:()=>({current:true}),resume:t=>sent.push(t),now:()=>at,settleMs:10,
   judge:async({said})=>{asked.push(said);return {promised:true};},judging:()=>seeing});
 r.user('讲讲琥珀');r.assistant('琥珀是树脂的化石。');at=20;r.tick();
 assert.deepEqual(asked,[],'not judged: the words decide, and these promise nothing');
 seeing=true;r.user('把小鸭子做成一张图');r.assistant('好，马上做这张。');at=40;r.tick();
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(asked,['好，马上做这张。']);
 r.tick();assert.equal(sent.length,1);
});
