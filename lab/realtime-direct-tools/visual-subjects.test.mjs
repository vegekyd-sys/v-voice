import test from 'node:test';
import assert from 'node:assert/strict';
import {createVisualSubjectsJudge, visualSubjectState, withVisualSubjects} from './visual-subjects.mjs';
import {createOpenAIDecisionEvaluator, FLOOR_DECISION_PREDICATE} from './floor-judge.mjs';

test('each subject is asked on its own, with its own predicate, and decided by the threshold', async () => {
  const asked = [];
  const judge = createVisualSubjectsJudge({evaluate: async (state, questions) => {
    const [[name, question]] = Object.entries(questions);
    asked.push({name, state, question});
    return {answers: {[name]: {type: 'noul', noul: name === 'withV' ? 0.93 : 0.12}}};
  }});
  const verdict = await judge({request: '来，我们一起拍张照吧', prompt: '两人同框', kind: 'image', cameraOn: true});
  assert.equal(verdict.withV, true);
  assert.equal(verdict.withCamera, false);
  assert.deepEqual(verdict.probabilities, {withV: 0.93, withCamera: 0.12});
  assert.deepEqual(asked.map(a => a.name).sort(), ['withCamera', 'withV']);
  for (const {question, state} of asked) {
    assert.equal(question.type, 'noul');
    assert(question.predicate && question.instructions);
    assert.equal(state.request, '来，我们一起拍张照吧');
    assert.equal(state.cameraOn, true);
  }
});

test('no usable answer in time decides nothing', async () => {
  const judge = createVisualSubjectsJudge({timeoutMs: 30, evaluate: async (state, questions, signal) => {
    const [[name]] = Object.entries(questions);
    if (name === 'withV') return {answers: {withV: {type: 'noul', noul: 'high'}}};
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  }});
  const verdict = await judge({request: '画一只猫'});
  assert.equal(verdict.withV, null);
  assert.equal(verdict.withCamera, null);
});

test('the state is bounded and carries no more than the caller\'s recent words', () => {
  const state = visualSubjectState({request: 'x'.repeat(900), recent: Array.from({length: 9}, (_, i) => ({role: 'user', text: 'r' + i})), prompt: 'p', kind: 'video'});
  assert.equal(state.request.length, 300);
  assert.equal(state.recent.length, 4);
  assert.equal(state.kind, 'video');
  assert.equal(state.cameraOn, false);
});

test('only camera and V are added, the camera first, and never to a call that names something on the screen', () => {
  const both = {withV: true, withCamera: true};
  assert.deepEqual(withVisualSubjects([], both, {cameraOn: true}), {images: ['camera', 'v'], added: ['camera', 'v']});
  assert.deepEqual(withVisualSubjects(['camera'], both, {cameraOn: true}), {images: ['camera', 'v'], added: ['v']});
  // The camera is not on: no camera picture to add.
  assert.deepEqual(withVisualSubjects([], both, {cameraOn: false}), {images: ['v'], added: ['v']});
  // The caller pointed at a made picture: left as the model named it.
  assert.deepEqual(withVisualSubjects(['a1'], both, {cameraOn: true}), {images: ['a1'], added: []});
  // Judged not needed, or not judged: nothing added.
  assert.deepEqual(withVisualSubjects(['camera'], {withV: false, withCamera: null}, {cameraOn: true}), {images: ['camera'], added: []});
  assert.deepEqual(withVisualSubjects(['camera'], null, {cameraOn: true}), {images: ['camera'], added: []});
  // An alias of the camera counts as the camera.
  const isCamera = name => ['camera', '画面'].includes(name);
  assert.deepEqual(withVisualSubjects(['画面'], both, {cameraOn: true, isCamera}), {images: ['画面', 'v'], added: ['v']});
});

test('the OpenAI Decisions evaluator asks a question\'s own predicate, and the floor\'s when it has none', async () => {
  const bodies = [];
  const evaluate = createOpenAIDecisionEvaluator({apiKey: 'test-key', fetchImpl: async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return {ok: true, json: async () => ({answers: [{name: bodies.at(-1).questions[0].name, type: 'predicate', probability: 0.7}]})};
  }});
  await evaluate({}, {withV: {type: 'noul', instructions: 'guidance', predicate: '要出现 V 吗？'}});
  await evaluate({}, {addressedNow: {type: 'noul', instructions: 'guidance'}});
  assert.equal(bodies[0].questions[0].instructions, '要出现 V 吗？');
  assert.equal(bodies[1].questions[0].instructions, FLOOR_DECISION_PREDICATE);
});
