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

test('only camera and V are added, the camera first, and to a call naming a picture on the screen only by its own questions', () => {
  const both = {withV: true, withCamera: true};
  assert.deepEqual(withVisualSubjects([], both, {cameraOn: true}), {images: ['camera', 'v'], added: ['camera', 'v'], base: null});
  assert.deepEqual(withVisualSubjects(['camera'], both, {cameraOn: true}), {images: ['camera', 'v'], added: ['v'], base: null});
  // The camera is not on: no camera picture to add.
  assert.deepEqual(withVisualSubjects([], both, {cameraOn: false}), {images: ['v'], added: ['v'], base: null});
  // A made picture is named: `withV` (asked of a picture made anew) does not add V to it; `selfReference` does.
  assert.deepEqual(withVisualSubjects(['a1'], {withV: true}, {cameraOn: false}), {images: ['a1'], added: [], base: null});
  assert.deepEqual(withVisualSubjects(['a1'], {selfReference: true}, {cameraOn: false}), {images: ['a1', 'v'], added: ['v'], base: null});
  // The camera's picture goes after the picture worked from, never before it.
  assert.deepEqual(withVisualSubjects(['a1'], {withCamera: true, selfReference: true}, {cameraOn: true}), {images: ['a1', 'camera', 'v'], added: ['camera', 'v'], base: null});
  // Judged not needed, or not judged: nothing added.
  assert.deepEqual(withVisualSubjects(['camera'], {withV: false, withCamera: null}, {cameraOn: true}), {images: ['camera'], added: [], base: null});
  assert.deepEqual(withVisualSubjects(['camera'], null, {cameraOn: true}), {images: ['camera'], added: [], base: null});
  assert.deepEqual(withVisualSubjects(['a1'], null, {cameraOn: true, latest: 'a2'}), {images: ['a1'], added: [], base: null});
  // An alias of the camera counts as the camera.
  const isCamera = name => ['camera', '画面'].includes(name);
  assert.deepEqual(withVisualSubjects(['画面'], both, {cameraOn: true, isCamera}), {images: ['画面', 'v'], added: ['v'], base: null});
  // At most four, as create_visual takes.
  assert.equal(withVisualSubjects(['a1', 'p1', 'p2', 'p3'], {selfReference: true}, {}).images.length, 4);
});

test('the newest picture takes the place of an older one V named only when the judge says the caller means it', () => {
  assert.deepEqual(withVisualSubjects(['a1'], {latestBase: true, selfReference: true}, {latest: 'a2'}), {images: ['a2', 'v'], added: ['v'], base: {from: 'a1', to: 'a2'}});
  // Only the picture worked from changes; the references after it stay.
  assert.deepEqual(withVisualSubjects(['v', 'a1', 'p2'], {latestBase: true}, {latest: 'a3'}).images, ['v', 'a3', 'p2']);
  // Not judged so, no newest picture, or the newest already named: as V named it.
  assert.deepEqual(withVisualSubjects(['a1'], {latestBase: false}, {latest: 'a2'}).images, ['a1']);
  assert.deepEqual(withVisualSubjects(['a1'], {latestBase: true}, {}).images, ['a1']);
  assert.deepEqual(withVisualSubjects(['a1', 'a2'], {latestBase: true}, {latest: 'a2'}).images, ['a1', 'a2']);
});

test('another version of the newest picture puts it first when V named none, V staying as a reference', () => {
  assert.deepEqual(withVisualSubjects(['v'], {fromLatest: true}, {latest: 'a3'}), {images: ['a3', 'v'], added: [], base: {from: null, to: 'a3'}});
  // V named nothing at all: V's own look goes in by the question for a picture worked from (selfReference), not withV.
  assert.deepEqual(withVisualSubjects([], {fromLatest: true, withV: true, selfReference: false}, {latest: 'a3'}).images, ['a3']);
  assert.deepEqual(withVisualSubjects([], {fromLatest: true, withV: false, selfReference: true}, {latest: 'a3'}).images, ['a3', 'v']);
  // Not another version: as before.
  assert.deepEqual(withVisualSubjects([], {fromLatest: false, withV: true}, {latest: 'a3'}).images, ['v']);
  // The camera's picture, wanted too, follows the picture worked from.
  assert.deepEqual(withVisualSubjects(['v'], {fromLatest: true, withCamera: true}, {latest: 'a3', cameraOn: true}).images, ['a3', 'camera', 'v']);
});

test('only the questions asked are asked, and the pictures on the screen are shown to the judge by what they show', async () => {
  const asked = [];
  const judge = createVisualSubjectsJudge({evaluate: async (state, questions) => {
    const [[name, question]] = Object.entries(questions);
    asked.push({name, state, question});
    return {answers: {[name]: {type: 'noul', noul: 0.8}}};
  }});
  const verdict = await judge({request: '再来一版，把你自己换成一只小狐狸，其他人别动', prompt: '把 V 变成小狐狸',
    screen: {named: {id: 'a1', what: '三个人在草地上，头顶一只小精灵'}, latest: {id: 'a2', what: '三个人和 V 站在一起'}}}, {ask: ['selfReference', 'latestBase']});
  assert.deepEqual(asked.map(a => a.name).sort(), ['latestBase', 'selfReference']);
  assert.equal(verdict.selfReference, true); assert.equal(verdict.latestBase, true);
  assert.equal(verdict.withV, null); assert.equal(verdict.withCamera, null);
  assert.deepEqual(asked[0].state.screen, {named: {id: 'a1', what: '三个人在草地上，头顶一只小精灵'}, latest: {id: 'a2', what: '三个人和 V 站在一起'}});
  for (const {question} of asked) assert(question.predicate && question.instructions);
  // Without a picture on the screen the judge is shown none.
  assert.equal(visualSubjectState({request: '画一只猫'}).screen, undefined);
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
