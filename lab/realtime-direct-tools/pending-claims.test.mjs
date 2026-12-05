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
