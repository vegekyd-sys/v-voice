import test from 'node:test';
import assert from 'node:assert/strict';
import {DISCUSSION_NONE,THINKING_ACK,createDiscussionJudge,createDiscussionWatch,discussionContext} from './discussion.mjs';

test('the discussion line names the topic, cut short, and V as the one who thinks', () => {
  assert.match(discussionContext('  产品\n下一步 '), /正在讨论「产品 下一步」/u);
  assert.equal(Array.from(discussionContext('长'.repeat(200)).match(/「(.*)」/u)[1]).length, 80);
  assert.match(discussionContext('x'), /调用 explain_on_board/u);
  assert.doesNotMatch(DISCUSSION_NONE + THINKING_ACK, /它/u);
  assert.doesNotMatch(THINKING_ACK, /由你接着说|你正在自己想/u);
});

test('the judge asks one question and reads its probability; a failure or a timeout is no verdict', async () => {
  const asked = [];
  const judge = createDiscussionJudge({evaluate: async (state, questions) => { asked.push({state, questions}); return {answers: {discussion: {type: 'noul', noul: 0.8}}}; }});
  assert.deepEqual((({discussion, probability}) => ({discussion, probability}))(await judge({topic: 't', turn: '为什么', dialogue: 'x'.repeat(2000)})), {discussion: true, probability: 0.8});
  assert.equal(asked[0].state.dialogue.length, 900);
  assert.equal(asked[0].questions.discussion.type, 'noul');
  assert.equal((await createDiscussionJudge({evaluate: async () => { throw Error('down'); }})({turn: 'x'})).discussion, null);
  assert.equal((await createDiscussionJudge({timeoutMs: 10, evaluate: () => new Promise(() => {})})({turn: 'x'})).discussion, null);
});

test('the watch judges turns only after a discussion, and logs each once with whether it went to the writer', async () => {
  const audit = [], verdicts = [];
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const watch = createDiscussionWatch({audit: e => audit.push(e), dialogue: () => 'd', judge: async ({turn}) => { verdicts.push(turn); if (turn === '慢') await slow; return {discussion: turn !== '好', probability: 0.7, ms: 3}; }});
  watch.user('之前');
  watch.thought();
  assert.equal(verdicts.length, 0);
  watch.discussed('话题');
  watch.user('为什么');
  watch.thought();
  watch.user('慢');
  watch.user('好');
  await new Promise(resolve => setImmediate(resolve));
  // The slow verdict is logged when it comes, after the turns that followed it.
  assert.deepEqual(audit.map(e => [e.turn, e.discussion, e.toWriter]), [[1, true, true]]);
  release();
  await new Promise(resolve => setImmediate(resolve));
  watch.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(audit.map(e => [e.turn, e.discussion, e.toWriter]), [[1, true, true], [2, true, false], [3, false, false]]);
  watch.close();
  assert.equal(audit.length, 3);
});

test('without a judge, nothing is logged', () => {
  const audit = [];
  const watch = createDiscussionWatch({audit: e => audit.push(e)});
  watch.discussed('t'); watch.user('x'); watch.close();
  assert.deepEqual(audit, [{type: 'discussion.turn', turn: 1, discussion: null, probability: null, ms: null, toWriter: false}]);
});

test('the host takes a discussion turn V only acknowledged, once its reply has closed; not one it answered, or where it looked something up', async () => {
  const started = [], audit = [];
  let replyOpen = true;
  const watch = createDiscussionWatch({audit: e => audit.push(e), judge: async () => ({discussion: true, probability: 0.9, ms: 1}), state: () => ({replyOpen}), start: input => started.push(input)});
  watch.discussed('t');
  watch.user('还有呢');
  assert.equal(watch.holds(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(watch.holds(), false);
  watch.said('我再想想。');
  watch.tick();
  assert.equal(started.length, 0, 'not while the reply is open');
  replyOpen = false;
  watch.tick(); watch.tick();
  assert.deepEqual(started, [{turn: '还有呢', said: '我再想想。'}]);
  watch.user('那为什么');
  await new Promise(resolve => setImmediate(resolve));
  watch.said('因为'.repeat(40));
  watch.tick();
  watch.user('查一下');
  await new Promise(resolve => setImmediate(resolve));
  watch.acted();
  watch.tick();
  watch.close();
  assert.equal(started.length, 1);
  assert.deepEqual(audit.map(e => [e.turn, e.toWriter, e.started ?? false]), [[1, true, true], [2, false, false], [3, false, false]]);
});

test('only an unfulfilled spoken board promise needs an extra check, once the reply closes',async()=>{
  const asked=[],started=[];
  let score=0.99;
  const judge=createDiscussionJudge({evaluate:async(state,questions)=>{
    asked.push(Object.keys(questions));
    return {answers:{discussion:{type:'noul',noul:0},newLesson:{type:'noul',noul:score}}};
  }});
  const watch=createDiscussionWatch({judge,recoverBoard:true,start:x=>started.push(x)});
  const next=()=>new Promise(resolve=>setImmediate(resolve));
  const ask='给小朋友讲讲洗手的步骤，在讲解页上列出来。';
  watch.user(ask);await next();assert.equal(asked.length,0);
  watch.discussed('天气');
  watch.user('一周几天');await next();watch.said('七天。');watch.replyDone('completed');watch.tick();
  assert.deepEqual(asked,[['discussion']]);
  for(const attempt of ['unresolved','interrupted','tool','writer','answer','silent','question','low','cancelled']){
    score=attempt==='low'?0.84:0.99;
    watch.user(ask);await next();
    if(attempt!=='silent')watch.said(attempt==='question'?'要我接着讲吗？':attempt==='answer'?'好，我来讲。第一步，打湿双手。':'好，我来讲。');
    if(attempt==='interrupted')watch.interrupt();
    if(attempt==='tool')watch.acted();
    if(attempt==='writer')watch.thought();
    if(attempt!=='unresolved')watch.replyDone(attempt==='cancelled'?'cancelled':'completed');
    watch.tick();await next();watch.tick();assert.equal(started.length,0,attempt);
  }
  watch.user(ask);await next();watch.said('好，我按这三步给小朋友讲。');watch.tick();
  assert.equal(started.length,0);
  watch.replyDone('completed');watch.tick();await next();watch.tick();watch.tick();
  assert.equal(started.length,1);
  const {valid,...result}=started[0];
  assert.deepEqual(result,{turn:ask,said:'好，我按这三步给小朋友讲。',newLesson:true});
  assert.equal(asked.filter(([name])=>name==='newLesson').length,2);
  assert.equal(asked.filter(([name])=>name==='discussion').length,11);
  assert(valid());watch.interrupt();assert(!valid());
  watch.close();
});
