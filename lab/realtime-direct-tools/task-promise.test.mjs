import test from 'node:test';
import assert from 'node:assert/strict';
import {createTaskTurnRecovery,createTaskPromiseJudge} from './task-promise.mjs';

// Made-up words only.
function harness({verdict=true,state={},dialogue=()=>''}={}) {
  let t=0;const asked=[],started=[],events=[];
  const base={current:true,ending:false,routed:false,background:false,pending:0,playing:false,userSpeaking:false};
  const live={...base,...state};
  const recovery=createTaskTurnRecovery({now:()=>t,state:()=>live,dialogue,
    judge:async input=>{asked.push(input);return {handOn:verdict,probability:verdict?0.9:0.1,ms:300};},
    start:input=>started.push(input),audit:event=>events.push(event)});
  const at=async ms=>{t=ms;recovery.tick();await new Promise(resolve=>setImmediate(resolve));};
  return {recovery,asked,started,events,live,at};
}

test('a request met with silence is judged after a pause, and handed on once', async () => {
  const h=harness();
  h.recovery.user('帮我把每一代上市时间都找出来，后台来查');
  await h.at(3000);assert.equal(h.asked.length,0);
  await h.at(4100);assert.deepEqual(h.asked,[{request:'帮我把每一代上市时间都找出来，后台来查',said:'',dialogue:''}]);
  await h.at(4300);assert.deepEqual(h.started,[{request:'帮我把每一代上市时间都找出来，后台来查',said:'',silent:true}]);
  await h.at(9000);assert.equal(h.started.length,1);
  assert.deepEqual(h.events.map(e=>e.type),['task.promise-judged']);
});

test('a promise without a tool call is judged once V has stopped', async () => {
  const h=harness();
  h.recovery.user('查一下下周的天气');
  h.recovery.assistant('好，我这就去查。');
  await h.at(1000);assert.equal(h.asked.length,0);
  await h.at(1600);assert.equal(h.asked[0].said,'好，我这就去查。');
  await h.at(1700);assert.equal(h.started.length,1);assert.equal(h.started[0].silent,false);
});

test('a turn answered with any tool, or while a task runs, is left alone', async () => {
  const a=harness();a.recovery.user('查一下天气');a.recovery.started();await a.at(5000);await a.at(6000);
  assert.equal(a.asked.length,0);
  const b=harness({state:{background:true}});b.recovery.user('再查一下酒店');await b.at(5000);await b.at(6000);
  assert.equal(b.asked.length,0);
});

test('a "no" verdict does nothing; a new turn starts over', async () => {
  const h=harness({verdict:false});
  h.recovery.user('你听得见吗');
  await h.at(4100);await h.at(4200);assert.equal(h.started.length,0);
  h.recovery.user('那帮我查一下航班');
  await h.at(8200);assert.equal(h.asked.length,2);
});

test('nothing is judged while the caller speaks, V plays audio or a tool is pending', async () => {
  for(const state of [{userSpeaking:true},{playing:true},{pending:1}]){
    const h=harness({state});h.recovery.user('查一下');await h.at(5000);assert.equal(h.asked.length,0,JSON.stringify(state));
  }
});

test('the judge asks one probability question and keeps the words out of its verdict', async () => {
  let seen=null;
  const judge=createTaskPromiseJudge({evaluate:async (state,questions)=>{seen={state,questions};return {answers:{handOn:{type:'noul',noul:0.8}}};}});
  const verdict=await judge({request:'帮我查一下',said:''});
  assert.equal(verdict.handOn,true);assert.equal(verdict.probability,0.8);
  assert.deepEqual(Object.keys(seen.questions),['handOn']);assert.equal(seen.questions.handOn.type,'noul');
  assert.equal((await createTaskPromiseJudge({evaluate:async()=>{throw Error('down');}})({request:'x'})).handOn,null);
});

test('a short reply is judged with the turns before it, and the picture check waits for the verdict', async () => {
  const h=harness({dialogue:()=>'来电者：再按冬天重新做一下\nV：刚才那个我其实还没开始做。你说一声“开始做”\n来电者：开始做。\nV：好，已经按冬天重新做。'});
  h.recovery.user('开始做。');h.recovery.assistant('好，已经按冬天重新做。');
  assert.equal(h.recovery.holds(),true);
  await h.at(1600);assert.match(h.asked[0].dialogue,/冬天重新做/u);
  assert.equal(h.recovery.holds(),true);
  await h.at(1700);assert.equal(h.started.length,1);assert.equal(h.recovery.holds(),false);
  const no=harness({verdict:false});no.recovery.user('你听得见吗');await no.at(4100);await no.at(4200);
  assert.equal(no.recovery.holds(),false);
});

test('the judge is told what the host knows and reads the dialogue', async () => {
  let seen=null;
  const judge=createTaskPromiseJudge({evaluate:async state=>{seen=state;return {answers:{handOn:{type:'noul',noul:0.9}}};}});
  await judge({request:'做吧。',said:'好，已经在做了。',dialogue:'来电者：按冬天重新排佛罗伦萨\nV：好'});
  assert.match(seen.facts,/没有把任何事交出去/u);assert.match(seen.dialogue,/佛罗伦萨/u);
});
