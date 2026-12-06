import test from 'node:test';
import assert from 'node:assert/strict';
import {createPendingClaimJudge} from './pending-claims.mjs';

test('the judge asks one question about V\'s line and the task, and decides by the threshold', async () => {
  const asked = [];
  const judge = createPendingClaimJudge({evaluate: async (state, questions) => {
    asked.push({state, questions});
    return {answers: {claims: {type: 'noul', noul: state.said.includes('4个') ? 0.9 : 0.1}}};
  }});
  assert.equal((await judge({task: '查本周会议', said: '对，是4个。'})).claims, true);
  assert.equal((await judge({task: '查本周会议', said: '还在查。'})).claims, false);
  assert.equal(asked[0].state.task, '查本周会议');
  assert(asked[0].questions.claims.predicate && asked[0].questions.claims.instructions);
});

test('no usable answer in time decides nothing', async () => {
  const slow = createPendingClaimJudge({timeoutMs: 20, evaluate: (state, questions, signal) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))});
  assert.equal((await slow({said: 'x'})).claims, null);
  const odd = createPendingClaimJudge({evaluate: async () => ({answers: {claims: {type: 'noul', noul: 'high'}}})});
  assert.equal((await odd({said: 'x'})).claims, null);
});

test('the repeat judge reads the result, the caller\'s words and V\'s line', async () => {
  const {createRepeatJudge} = await import('./pending-claims.mjs');
  let state;
  const judge = createRepeatJudge({evaluate: async (s, questions) => { state = s; assert(questions.repeats.predicate); return {answers: {repeats: {type: 'noul', noul: 0.8}}}; }});
  assert.equal((await judge({result: '三场会', caller: '好的', said: '一共三场'})).repeats, true);
  assert.deepEqual([state.result, state.caller, state.said], ['三场会', '好的', '一共三场']);
});
