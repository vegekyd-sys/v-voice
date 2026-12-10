import assert from 'node:assert/strict';
import test from 'node:test';
import {ECHO_ANSWER_MS,NO_ECHO,createEchoAnswers,createEchoJudge,echoPolicy} from './echo-guard.mjs';
import {MODEL_TRAITS,RELAY_MODELS,modelTraits} from './capabilities.mjs';
import {createPlaybackText} from './playback-echo.mjs';

// Every line here is invented.
const V_LINE='海边的灯塔晚上会一闪一闪地亮，船看见它就知道离岸不远了。';
const judgeFor=(model,{playing=false,active=true}={})=>{
  const playback=createPlaybackText();playback.observe(V_LINE,{final:true,responseId:'r1'});
  return createEchoJudge({policy:echoPolicy(modelTraits(model)),active:()=>active,playing:()=>playing,playback:()=>playback});
};

test('every model gets an echo policy from its traits, and only from them',()=>{
  for(const model of RELAY_MODELS){
    const policy=echoPolicy(modelTraits(model));
    assert.equal(typeof policy.lines,'boolean',model);assert.ok(['drop','keep'].includes(policy.answer),model);
    assert.equal(policy.answerMs,ECHO_ANSWER_MS,model);
  }
  assert.deepEqual({...echoPolicy(modelTraits('seeduplex'))},{lines:false,answer:'drop',untagged:false,answerMs:ECHO_ANSWER_MS});
  assert.deepEqual({...echoPolicy(modelTraits('seedrealtime'))},{lines:true,answer:'drop',untagged:true,answerMs:ECHO_ANSWER_MS});
  for(const model of ['gemini-4-live','gpt-live-11','grok'])
    assert.deepEqual({...echoPolicy(modelTraits(model))},{lines:false,answer:'keep',untagged:false,answerMs:ECHO_ANSWER_MS},model);
  // A model this service does not know takes no part, and odd values fall back to the defaults.
  assert.deepEqual({...echoPolicy(modelTraits('no-such-model'))},{lines:false,answer:'keep',untagged:false,answerMs:ECHO_ANSWER_MS});
  assert.deepEqual({...echoPolicy({echo:{lines:'yes',answer:'mute',answerMs:-1}})},{lines:false,answer:'keep',untagged:false,answerMs:ECHO_ANSWER_MS});
});

test('the traits that go together stay together: a forced turn end compares whole lines, an untagged answer is dropped',()=>{
  for(const [model,traits] of Object.entries(MODEL_TRAITS)){
    const policy=echoPolicy(traits);
    // The service ends turns this model leaves open, echo-only ones too: without lines it would answer V's own line.
    if(traits.turnEnd==='forced')assert.equal(policy.lines,true,model);
    if(policy.untagged)assert.equal(policy.answer,'drop',model);
  }
});

test('a scrap of the line V is playing is echo for every model, and only while it plays on a guarded call',()=>{
  for(const model of RELAY_MODELS){
    assert.equal(judgeFor(model,{playing:true}).isEcho('灯塔'),true,model);
    assert.equal(judgeFor(model,{playing:false}).isEcho('灯塔'),false,model+': V has stopped, a scrap is the caller\'s');
    assert.equal(judgeFor(model,{playing:true,active:false}).isEcho('灯塔'),false,model+': guard off (not a phone)');
    assert.equal(judgeFor(model,{playing:true}).isEcho('明天去看电影吧'),false,model+': words of the caller\'s own');
    assert.equal(judgeFor(model,{playing:true}).isEcho(''),false,model);
  }
  assert.equal(NO_ECHO.isEcho('灯塔'),false);assert.equal(NO_ECHO.policy.answer,'keep');
});

test('V\'s whole line heard back after V stopped is echo only for a model whose turns over V can hold it',()=>{
  const heard='船看见它就知道离岸不远了';
  for(const model of RELAY_MODELS){
    const lines=echoPolicy(modelTraits(model)).lines;
    assert.equal(judgeFor(model).isEcho(heard,{overV:true}),lines,model);
    assert.equal(judgeFor(model).isEcho(heard),false,model+': a turn opened while V was quiet is the caller\'s');
  }
  // The caller picking up a word or two of V's, or answering with V's own words, stays the caller's.
  assert.equal(judgeFor('seedrealtime').isEcho('灯塔为什么会闪',{overV:true}),false);
});

test('an echo\'s answer: the next reply inside the window is dropped where the trait says so, once',()=>{
  let now=1000;const clock={now:()=>now};
  const drop=createEchoAnswers(echoPolicy(modelTraits('seeduplex')),clock);
  assert.equal(drop.pending,false);assert.equal(drop.takeAnswer(),false);
  drop.heard();assert.equal(drop.pending,true);now+=300;
  assert.equal(drop.takeAnswer(),true);assert.equal(drop.pending,false,'asked once');assert.equal(drop.takeAnswer(),false);
  drop.heard();now+=ECHO_ANSWER_MS+1;assert.equal(drop.takeAnswer(),false,'too late to be the echo\'s answer');
  drop.heard();drop.callerTurn();assert.equal(drop.pending,false,'the caller spoke again');
  // A model whose reply is left alone: the echo is noted (its words are not the caller's), its reply is played.
  for(const model of ['gemini-4-live','gpt-live-11','grok']){
    const keep=createEchoAnswers(echoPolicy(modelTraits(model)),clock);
    keep.heard();assert.equal(keep.pending,true,model);assert.equal(keep.takeAnswer(),false,model);
    keep.heard();assert.equal(keep.untaggedCall(),false,model);
  }
});

test('an untagged model\'s tool call with no reply id is the echo\'s answer inside the window, until the caller speaks or the link is lost',()=>{
  let now=0;const clock={now:()=>now};
  const sr=createEchoAnswers(echoPolicy(modelTraits('seedrealtime')),clock),sd=createEchoAnswers(echoPolicy(modelTraits('seeduplex')),clock);
  sr.heard();sd.heard();now+=500;
  assert.equal(sr.untaggedCall(),true);assert.equal(sr.untaggedCall(),true,'every such call in the window');
  assert.equal(sd.untaggedCall(),false,'SeedDuplex tags its answers');
  now+=ECHO_ANSWER_MS;assert.equal(sr.untaggedCall(),false,'window over');
  sr.heard();sr.forgetUntagged();assert.equal(sr.untaggedCall(),false,'a lost connection or new words forget it');
  assert.equal(sr.pending,true,'…but the reply drop is still due');
  sr.callerTurn();assert.equal(sr.pending,false);
});
