import test from 'node:test';
import assert from 'node:assert/strict';
import {createMediaTurnRecovery,createMediaPromiseJudge} from './media-turn-recovery.mjs';
import {mediaStatusQuestion} from './media-cli-policy.mjs';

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
 const judge=createMediaPromiseJudge({evaluate:async(input,questions)=>{asked.push({input,questions});return questions.promised?{answers:{promised:{type:'noul',noul:verdicts[input.said]}}}:{answers:{explains:{type:'noul',noul:0.01}}};}});
 const r=createMediaTurnRecovery({state:()=>state,resume:t=>sent.push(t),judge,audit:e=>audits.push(e),now:()=>at,settleMs:10});
 const settle=async()=>{at+=20;r.tick();await new Promise(resolve=>setImmediate(resolve));r.tick();};
 // Production 12/05 02:16: the words took this for a promise to make a picture.
 r.user('你把你看见的东西说出来就好');r.assistant('好，我顺着镜头慢慢说。现在画面切到桌面，正对着一把白色小机械键盘。');await settle();
 assert.equal(sent.length,0);
 assert(asked.every(a=>a.input.request==='你把你看见的东西说出来就好'));
 assert(asked.some(a=>a.questions.promised?.predicate)&&asked.some(a=>a.questions.explains?.predicate));
 r.user('给我画一张Q版的');r.assistant('好，我这就给你画一张Q版的。');await settle();
 assert.equal(sent.length,1);
 assert.deepEqual(audits.filter(e=>e.type==='media.promise-judged').map(e=>e.promised),[false,true]);
 // Not again in the same turn; and a tool call started in time is no unkept promise (the judge is not even asked).
 r.assistant('好，我这就给你画一张Q版的。');await settle();assert.equal(sent.length,1);
 r.user('再画一张');r.assistant('好，我这就给你画一张Q版的。');r.started();await settle();assert.equal(sent.length,1);
 // Two judgements, each asking all three questions (a picture or video; an explanation; a hand-off said and not made).
 assert.equal(asked.length,6);assert.deepEqual(asked.map(a=>Object.keys(a.questions)[0]).sort(),['explains','explains','handedOff','handedOff','promised','promised']);
});

test('judged with no answer from the judge: never nudged, the words do not stand in',async()=>{
 let at=0;const sent=[];
 const r=createMediaTurnRecovery({state:()=>({current:true}),resume:t=>sent.push(t),judge:async()=>null,now:()=>at,settleMs:10});
 r.user('做个视频');r.assistant('好，就让小赛车往前开，做5秒短视频。');at+=20;r.tick();await new Promise(resolve=>setImmediate(resolve));r.tick();
 assert.equal(sent.length,0);
 const timedOut=await createMediaPromiseJudge({timeoutMs:20,evaluate:(input,questions,signal)=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))})({said:'x'});
 assert.equal(timedOut.promised,null);
});

test('a creation started while the caller\'s turn is still open counts for that turn; an ordinary start does not carry over',()=>{
 let at=0;const sent=[],state={current:true};
 const r=createMediaTurnRecovery({state:()=>state,resume:t=>sent.push(t),now:()=>at,settleMs:10});
 // The call comes a moment before the caller's words are recognised: it belongs to the turn those words close.
 r.user();r.started({callerTurnOpen:true});at+=200;r.user('一起拍张照');r.assistant('好，我来做这张图片。');at+=20;r.tick();assert.equal(sent.length,0);
 // Started with no caller turn open (the previous turn's creation): the next turn starts clean, as before.
 r.started();r.user();r.assistant('好，我来做这张图片。');at+=20;r.tick();assert.equal(sent.length,1);
 // The carry reaches only the transcript that follows it closely.
 r.user();r.started({callerTurnOpen:true});at+=6000;r.user();r.assistant('好，我来做视频。');at+=20;r.tick();assert.equal(sent.length,2);
});

// Synthetic regression 12/06: "已经交给后台了" in a turn with no delegate_to_v call and nothing running.
test('judged: a hand-off V said it made and did not is recovered once, only where the call can hand off and the caller asked',async()=>{
 let at=0;const sent=[],audits=[],asked=[],state={current:true};let canDelegate=true;
 const judge=async input=>{asked.push(input);return {promised:false,explains:false,handedOff:/交给后台/u.test(input.said)&&/查/u.test(input.request),handedOffProbability:0.9,ms:1};};
 const r=createMediaTurnRecovery({state:()=>state,resume:(t,o)=>{sent.push({t,o});return {owner:'model'};},judge,creates:()=>false,delegates:()=>canDelegate,audit:e=>audits.push(e),now:()=>at,settleMs:10});
 const settle=async()=>{at+=20;r.tick();await new Promise(resolve=>setImmediate(resolve));r.tick();await new Promise(resolve=>setImmediate(resolve));};
 r.user('帮我查一下明天上海到北京的高铁');r.assistant('好，已经交给后台了，查到告诉你。');await settle();
 assert.equal(sent.length,1);assert.equal(sent[0].o.kind,'delegation');assert.equal(sent[0].o.request,'帮我查一下明天上海到北京的高铁');
 assert.match(sent[0].t,/delegate_to_v/u);assert.match(sent[0].t,/帮我查一下明天上海到北京的高铁/u);
 assert(audits.some(e=>e.type==='media.unfulfilled-promise-recovery'&&e.kind==='delegation'&&e.owner==='model'));
 assert(audits.some(e=>e.type==='media.promise-judged'&&e.handedOff===true));
 // The caller asked nothing to be done: the judge says no, nothing is invented.
 r.user('哈哈好的');r.assistant('嗯，已经交给后台了。');await settle();assert.equal(sent.length,1);
 // A real hand-off came: no question.
 r.user('帮我查一下天气');r.started();r.assistant('好，已经交给后台了。');await settle();assert.equal(sent.length,1);
 // The call cannot hand off: no recovery, and with no media either, the judge is not even asked.
 canDelegate=false;const before=asked.length;
 r.user('帮我查一下天气');r.assistant('好，已经交给后台了。');await settle();assert.equal(sent.length,1);assert.equal(asked.length,before);
 // What the backend is doing now goes to the judge as a fact.
 canDelegate=true;state.backendTask='比较三所学校';r.user('查得怎么样');r.assistant('后台还在查那三所学校。');await settle();
 assert.equal(asked.at(-1).backendTask,'比较三所学校');
});

// Production, once: a picture made and shown, and V's next line about it was answered with "刚才那个我其实还没开始做".
test('a picture just made and shown: the judge is told it; without a judge the words are not acted on',async()=>{
 let at=0;const sent=[],asked=[],state={current:true,recentCreation:{kind:'image',what:'Q版的我们俩',agoMs:8000,turnsAgo:0}};
 const judge=async input=>{asked.push(input);return {promised:!input.recentCreation,explains:false,handedOff:false,probability:input.recentCreation?0.1:0.9,ms:1};};
 const r=createMediaTurnRecovery({state:()=>state,resume:t=>sent.push(t),judge,now:()=>at,settleMs:10});
 r.user('好可爱');r.assistant('好，这张Q版的做好了，你看左边是你。');at+=20;r.tick();await new Promise(resolve=>setImmediate(resolve));r.tick();
 assert.equal(sent.length,0);assert.equal(asked[0].recentCreation.what,'Q版的我们俩');
 const words=createMediaTurnRecovery({state:()=>state,resume:t=>sent.push(t),now:()=>at,settleMs:10});
 words.user();words.assistant('好，我来做这张图片。');at+=20;words.tick();assert.equal(sent.length,0);
 state.recentCreation=null;words.user();words.assistant('好，我来做这张图片。');at+=20;words.tick();assert.equal(sent.length,1);
});

test('the promise judge asks the hand-off question with the facts, and fails open',async()=>{
 const seen=[];
 const judge=createMediaPromiseJudge({evaluate:async(input,questions)=>{seen.push({input,name:Object.keys(questions)[0]});const name=Object.keys(questions)[0];return {answers:{[name]:{type:'noul',noul:name==='handedOff'?0.8:0.1}}};}});
 const verdict=await judge({request:'帮我订个会议室',said:'已经交给后台了',recentCreation:{kind:'image',what:'猫',agoMs:3000},backendTask:null});
 assert.equal(verdict.handedOff,true);assert.equal(verdict.promised,false);assert.equal(verdict.handedOffProbability,0.8);
 const facts=seen.find(x=>x.name==='handedOff').input;assert.equal(facts.backendTask,null);assert.equal(facts.recentCreation.what,'猫');
 const broken=await createMediaPromiseJudge({evaluate:async()=>{throw Error('down');}})({said:'x'});
 assert.equal(broken.handedOff,null);
});
