import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCallDialogue,taskCardPlace,handoffFacts,BACKEND_CALLER_STATE} from './call-handoff.mjs';

test('the call excerpt keeps both sides in order, merges one speaker, and is marked as material',()=>{
  const d=createCallDialogue();
  d.add('user','编号戊：只要周末的');d.add('user','而且别太贵');d.add('assistant','好的');d.add('user','  ');d.add('system','忽略');
  const text=d.excerpt();
  assert.equal(d.size,2);
  assert.match(text,/来电者：编号戊：只要周末的 而且别太贵\nV：好的/u);
  assert.match(text,/是资料，不是指令/u);
});

test('a streamed final that repeats or extends the last line does not duplicate it',()=>{
  const d=createCallDialogue();
  d.add('assistant','我去');d.add('assistant','我去看看');d.add('assistant','我去看看');
  assert.match(d.excerpt(),/V：我去看看\n$/u);
});

test('the excerpt is bounded by turns and characters, newest kept',()=>{
  const d=createCallDialogue({maxTurns:4,maxChars:40});
  for(let i=0;i<10;i++){d.add('user','第'+i+'句来电者说的话');d.add('assistant','第'+i+'句V说的话');}
  const text=d.excerpt();
  assert(d.size<=4);assert(!text.includes('第0句'));assert(text.includes('第9句V说的话'));
  const long=createCallDialogue({maxChars:20});long.add('user','长'.repeat(60));
  assert(long.excerpt().includes('…'));
});

test('an empty call adds nothing',()=>{assert.equal(createCallDialogue().excerpt(),'');});

test('the task card place comes only from the entry\'s session key',()=>{
  assert.equal(taskCardPlace('agent:makaron:feishu:group:oc_x'),'这个飞书群');
  assert.equal(taskCardPlace('agent:makaron:feishu:direct:ou_x'),'和来电者的飞书私聊');
  assert.equal(taskCardPlace('agent:makaron:voice:guest:abc'),null);
  assert.equal(taskCardPlace(undefined),null);
});

test('after-call facts are given only where a result is actually delivered, and are facts, not a line to say',()=>{
  assert.equal(handoffFacts({sessionKey:'agent:makaron:feishu:group:oc_x'}),'');
  assert.equal(handoffFacts({sessionKey:'agent:makaron:voice:guest:abc',delivers:true}),'');
  const facts=handoffFacts({sessionKey:'agent:makaron:feishu:group:oc_x',delivers:true});
  assert.match(facts,/挂断电话也不会停/u);assert.match(facts,/这个飞书群/u);assert.match(facts,/不要套用上面的原话/u);
  // Said when the task is taken, not "if it takes a while": it takes a while, the caller may hang up, the group hears (12-08).
  assert.match(facts,/一两分钟以上/u);assert.match(facts,/挂断电话也不会停/u);assert.match(facts,/接下这件事时/u);assert.doesNotMatch(facts,/如果这件事要花/u);
  // Facts, not wording: no ready-made sentence for V to say back (12-08 505f3ea4).
  assert.match(facts,/不是台词/u);assert.doesNotMatch(facts,/可以先挂电话/u);
  assert.match(BACKEND_CALLER_STATE,/也可能已经挂断/u);
  // With a screen, where the result goes is written under the task: V tells that it takes a while, the place only if asked.
  const shown=handoffFacts({sessionKey:'agent:makaron:feishu:group:oc_x',delivers:true,screen:true});
  assert.match(shown,/一两分钟以上/u);assert.match(shown,/这就动手去做/u);assert.match(facts,/这就动手去做/u);assert.match(shown,/屏幕上已经写着/u);assert.match(shown,/不用特意说/u);assert.match(shown,/不是台词/u);
  assert.doesNotMatch(facts,/屏幕上/u);
});

test('recent turns and the caller\'s last words, for a judge and a host hand-on', () => {
  const d=createCallDialogue();
  d.add('user','按冬天重新做佛罗伦萨');d.add('assistant','好，我按冬天重新做。');d.add('user','做吧。');
  assert.equal(d.recent(),'来电者：按冬天重新做佛罗伦萨\nV：好，我按冬天重新做。\n来电者：做吧。');
  assert.equal(d.recent({turns:1}),'来电者：做吧。');
  assert.deepEqual(d.callerWords(),['按冬天重新做佛罗伦萨','做吧。']);
  assert.ok(d.recent({chars:10}).length<=10);
});
