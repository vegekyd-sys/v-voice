import test from 'node:test';
import assert from 'node:assert/strict';
import {DISCUSSION_NONE,THINKING_ACK,createDiscussionJudge,createDiscussionWatch,discussionContext} from './discussion.mjs';

test('the discussion line names the topic, cut short, and V as the one who thinks', () => {
  assert.match(discussionContext('  产品\n下一步 '), /正在讨论「产品 下一步」/u);
  assert.equal(Array.from(discussionContext('长'.repeat(200)).match(/「(.*)」/u)[1]).length, 80);
  assert.match(discussionContext('x'), /调用 explain_on_board/u);
  assert.doesNotMatch(DISCUSSION_NONE + THINKING_ACK, /它/u);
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
