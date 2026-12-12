import test from 'node:test';
import assert from 'node:assert/strict';
import {createTaskTurnRecovery,createTaskPromiseJudge,followOnContext} from './task-promise.mjs';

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
  await h.at(4100);assert.deepEqual(h.asked,[{request:'帮我把每一代上市时间都找出来，后台来查',said:'',dialogue:'',looked:[],known:''}]);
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
  assert.deepEqual(Object.keys(seen.questions),['handOn','farewell']);assert.equal(seen.questions.handOn.type,'noul');assert.equal(seen.questions.farewell.type,'noul');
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

test('a turn answered after quick lookups alone is still judged, for a follow-up V said it would make', async () => {
  const h=harness();
  h.recovery.user('这几周那个项目进展怎么样，出了多少条');
  h.recovery.started('memory_search');h.recovery.started('memory_search');
  h.recovery.assistant('按我记得的是一百多条，但这是旧记录，我去拉一下实时数。');
  assert.equal(h.recovery.holds(),true);
  await h.at(1600);assert.deepEqual(h.asked[0].looked,['memory_search']);
  await h.at(1700);assert.deepEqual(h.started,[{request:'这几周那个项目进展怎么样，出了多少条',said:'按我记得的是一百多条，但这是旧记录，我去拉一下实时数。',silent:false,looked:['memory_search']}]);
  assert.deepEqual(h.events.map(e=>e.looked),[['memory_search']]);
  assert.deepEqual(h.events.map(e=>e.followOn),[true],'the log tells which question was asked');
});

test('any other tool in the turn still leaves it alone', async () => {
  for(const name of ['delegate_to_v','explain_on_board','exec','show_content']){
    const h=harness();h.recovery.user('讲讲皮卡丘怎么进化');h.recovery.started('web_search');h.recovery.started(name);
    h.recovery.assistant('好，我讲讲。');await h.at(5000);await h.at(6000);
    assert.equal(h.asked.length,0,name);
  }
});

// Calls 0ff21072 and d9ea18f2 (production 12/09): V answered a weekend-trip question and a flight-price question from its own
// web search, and the old question ("was that enough?") handed both on. Whether to dig deeper is the caller's call now.
test('after quick lookups the judge asks only whether V left a follow-up it promised undone, not whether its answer was enough', async () => {
  let seen=null;
  const judge=createTaskPromiseJudge({evaluate:async (state,questions)=>{seen={state,questions};return {answers:{handOn:{type:'noul',noul:0.2}}};}});
  const verdict=await judge({request:'他昨天工作做得怎么样',said:'记录里没有他昨天的产出。',looked:['memory_search','read']});
  assert.equal(verdict.handOn,false);
  assert.match(seen.questions.handOn.predicate,/却没有真的交出去/u);assert.doesNotMatch(seen.questions.handOn.predicate,/够不够/u);
  assert.equal(seen.state.looked,'memory_search、read');
  const rubric=seen.questions.handOn.instructions;
  assert.match(rubric,/由来电者自己决定/u);assert.match(rubric,/拿不准时答否/u);assert.match(rubric,/要不要多花点时间仔细查、查彻底、再深挖/u);
  assert.doesNotMatch(rubric,/会就答是/u);
  // (Review of PR #378: the purpose said "is the answer enough?" too; and the caller's yes to V's offer, met with one more search, is handed on.)
  assert.doesNotMatch(seen.state.purpose,/够不够，/u);assert.match(seen.questions.handOn.predicate,/来电者这一句已经要 V 多花时间仔细查/u);
  assert.match(rubric,/V 刚问过要不要，来电者答“要”/u);
  assert.match(seen.state.facts,/只用了快速查询/u);assert.match(seen.state.said,/记录里没有/u);
  await judge({request:'查一下',said:''});assert.doesNotMatch(seen.questions.handOn.predicate,/却没有真的交出去/u);assert.equal(seen.state.looked,undefined);
});

// Call 4bb41703 (Candidate ask-first, 12/09): V's "好，我去查一下……" before its memory lookup came in one line with the answer;
// the judge said 0.61 and it was handed on as the caller hung up. After quick lookups only a clear promise hands on.
test('after quick lookups a near coin-flip does not hand on; the line said before the lookup is no promise', async () => {
  let seen=null;const judgeAt=value=>createTaskPromiseJudge({evaluate:async (state,questions)=>{seen={state,questions};return {answers:{handOn:{type:'noul',noul:value}}};}});
  const said='好，我去查一下把 V 做成个人助理这个方向的进展。项目是十月立的，电脑上办事已经跑通，手机上还在初期。';
  assert.equal((await judgeAt(0.61)({request:'这个方向现在进展怎么样',said,looked:['memory_search']})).handOn,false);
  assert.match(seen.questions.handOn.instructions,/同一段话里紧接着就讲出了查到的内容，那是这一轮已经查过了/u);
  assert.equal((await judgeAt(0.85)({request:'这个方向现在进展怎么样',said,looked:['memory_search']})).handOn,true);
  assert.equal((await judgeAt(0.61)({request:'帮我查一下',said:''})).handOn,true,'a turn with no lookup keeps its own bar');
});

test('the backend is told what V already said and to go on from it', () => {
  const context=followOnContext('按记录是一百多条。');
  assert.match(context,/按记录是一百多条/u);assert.match(context,/哪些要更正/u);
});

test('silence after a lookup counts from when the lookup came back, not from the caller\'s words', async () => {
  const h=harness();
  h.recovery.user('今天上海天气怎么样');h.recovery.started('web_search');
  h.live.pending=1;await h.at(1000);await h.at(3500);
  h.live.pending=0;await h.at(4500);await h.at(7000);
  assert.equal(h.asked.length,0,'V is still reading the result');
  h.recovery.assistant('今天多云，五到十二度。');await h.at(8600);
  assert.equal(h.asked[0].said,'今天多云，五到十二度。');
});

test('a lookup that comes back at once still gives V time to speak', async () => {
  const h=harness();
  h.recovery.user('今天上海天气怎么样');await h.at(2500);h.recovery.started('web_search');
  await h.at(4500);await h.at(6000);assert.equal(h.asked.length,0);
  await h.at(6600);assert.equal(h.asked.length,1);
});

test('what V says before a lookup is not taken for its answer', async () => {
  const h=harness();
  h.recovery.user('今天上海天气怎么样');h.recovery.assistant('我查一下上海今天的天气。');
  await h.at(500);h.recovery.started('web_search');
  await h.at(2500);await h.at(4000);assert.equal(h.asked.length,0);
  h.recovery.assistant('今天多云转晴，五到十二度。');await h.at(5600);
  assert.equal(h.asked[0].said,'今天多云转晴，五到十二度。');
});

test('V reading its answer out is not silence, whatever moments its playback flickers off (candidates 0404993a, 31727a38)', async () => {
  const h=harness({verdict:true});
  h.recovery.user('刚才血压计那个，查得怎么样了');
  h.recovery.started('memory_search',{});
  // V's voice plays for 20 s; the page reports it off for a moment every half second.
  for(let ms=1000;ms<=21000;ms+=250){h.live.playing=ms%500!==0;await h.at(ms);}
  assert.deepEqual(h.asked,[],'not judged while V is still heard');
  h.live.playing=false;
  h.recovery.assistant('四款五星，今天的价位是这些。');
  await h.at(21500);assert.deepEqual(h.asked,[],'not before the playback has been quiet a while');
  await h.at(23000);
  assert.equal(h.asked.length,1);assert.equal(h.asked[0].said,'四款五星，今天的价位是这些。','judged on what V said, not as silence');
});

test('a follow-up answered from the result the backend already brought back is judged knowing that result', async () => {
  let seen=null;
  const judge=createTaskPromiseJudge({evaluate:async state=>{seen=state;return {answers:{handOn:{type:'noul',noul:0.1}}};}});
  await judge({request:'那个为什么没过',said:'是测试环境的证书过期了。',known:'还开着一个改动，卡在测试，原因是测试环境的证书过期了。'});
  assert.match(seen.known,/证书过期/u);assert.match(seen.facts,/已经交回过一份结果/u);
  await judge({request:'查一下',said:''});assert.equal(seen.known,undefined);assert.doesNotMatch(seen.facts,/交回过/u);
  let t=0;const asked=[],live={current:true,pending:0};
  const recovery=createTaskTurnRecovery({now:()=>t,state:()=>live,judge:async input=>{asked.push(input);return {handOn:false};},start:()=>{},known:()=>'三周合计三百三十一。'});
  recovery.user('一共多少');recovery.assistant('三周合计三百三十一。');t=2000;recovery.tick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(asked[0].known,'三周合计三百三十一。');
});

test('asking how the backend is doing is a lookup: finding nothing running and promising to redo it is judged (call b293cddc)', async () => {
  const h=harness();
  h.recovery.user('刚才电话断了，那个检查怎么样了');
  h.recovery.started('openclaw_agent_control',{mode:'status'});
  h.recovery.assistant('刚才那轮其实没在跑，我重新去查一遍。');
  await h.at(1600);assert.deepEqual(h.asked[0].looked,['openclaw_agent_control']);
  await h.at(1700);assert.equal(h.started.length,1);
  // Cancelling the backend's task is an action, not a lookup: that turn is left alone.
  const c=harness();c.recovery.user('别做了');c.recovery.started('openclaw_agent_control',{mode:'cancel'});
  c.recovery.assistant('好，停了。');await c.at(5000);await c.at(6000);
  assert.equal(c.asked.length,0);
});

// Candidate ask-first calls aca33230 and 7701768f (12/09).
test('the judge with no lookup: a question only the caller can answer waits; V saying work runs when none does is handed on', async () => {
  let seen=null;
  const judge=createTaskPromiseJudge({evaluate:async (state,questions)=>{seen={state,questions};return {answers:{handOn:{type:'noul',noul:0.1}}};}});
  await judge({request:'从我家去古镇要多少时间',said:'你家在哪，告诉我我马上帮你查。'});
  const rubric=seen.questions.handOn.instructions;
  assert.match(rubric,/哪怕顺口说了“告诉我我马上帮你查”，也是在等来电者回答，是否/u);
  assert.match(rubric,/不管来电者这句话识别成了什么（语音识别会错），都是是/u);
  assert.match(seen.state.facts,/没有调用任何工具/u);
});

// Made-up words only.
function farewellHarness({handOn=false,farewell=true}={}) {
  let t=0;const started=[],ended=[],events=[],asked=[];
  const live={current:true,ending:false,routed:false,background:false,pending:0,playing:false,userSpeaking:false};
  const recovery=createTaskTurnRecovery({now:()=>t,state:()=>live,
    judge:async input=>{asked.push(input);return {handOn,probability:handOn?0.9:0.1,farewell,farewellProbability:farewell?0.95:0.05,ms:280};},
    start:input=>started.push(input),end:input=>ended.push(input),audit:event=>events.push(event)});
  const at=async ms=>{t=ms;recovery.tick();await new Promise(resolve=>setImmediate(resolve));};
  return {recovery,started,ended,events,asked,live,at};
}

test('a goodbye V answered without ending the call is ended by the host, once', async () => {
  const h=farewellHarness();
  h.recovery.user('好，那先这样吧，回头聊。');h.recovery.assistant('好，那计划就先定这样。');
  await h.at(1600);await h.at(1700);
  assert.deepEqual(h.ended,[{request:'好，那先这样吧，回头聊。',said:'好，那计划就先定这样。'}]);assert.equal(h.started.length,0);
  await h.at(5000);assert.equal(h.ended.length,1);
  const judged=h.events.find(e=>e.type==='task.promise-judged');assert.equal(judged.farewell,true);assert.equal(judged.farewellProbability,0.95);
});

test('V ending the call itself is never judged; a turn that is no goodbye is not ended', async () => {
  const a=farewellHarness();a.recovery.user('那就这样，再见');a.recovery.started('end_call');await a.at(5000);await a.at(6000);
  assert.equal(a.asked.length,0);assert.equal(a.ended.length,0);
  const b=farewellHarness({farewell:false});b.recovery.user('这个话题先这样，我们聊下一个');b.recovery.assistant('好，你说。');await b.at(1600);await b.at(1700);
  assert.equal(b.ended.length,0);
});

test('a task asked for with the goodbye is still handed on before the call ends', async () => {
  const h=farewellHarness({handOn:true});
  h.recovery.user('帮我把明天的会议整理一下，拜拜');h.recovery.assistant('好的。');
  await h.at(1600);await h.at(1700);
  assert.equal(h.started.length,1);assert.equal(h.ended.length,1);
});

test('without an end hook a goodbye verdict does nothing', async () => {
  let t=0;const started=[];
  const recovery=createTaskTurnRecovery({now:()=>t,state:()=>({current:true,pending:0}),judge:async()=>({handOn:false,farewell:true,farewellProbability:0.9}),start:input=>started.push(input)});
  recovery.user('拜拜');recovery.assistant('好。');t=1600;recovery.tick();await new Promise(resolve=>setImmediate(resolve));t=1700;recovery.tick();
  assert.equal(started.length,0);
});

test('the goodbye question is answered beside the hand-on question and has its own threshold', async () => {
  const judgeAt=value=>createTaskPromiseJudge({evaluate:async()=>({answers:{handOn:{type:'noul',noul:0.1},farewell:{type:'noul',noul:value}}})});
  assert.equal((await judgeAt(0.85)({request:'那先这样，拜拜'})).farewell,true);
  assert.equal((await judgeAt(0.7)({request:'先这样'})).farewell,false);
  const missing=await createTaskPromiseJudge({evaluate:async()=>({answers:{handOn:{type:'noul',noul:0.1}}})})({request:'x'});
  assert.equal(missing.farewell,false);assert.equal(missing.farewellProbability,null);
});
