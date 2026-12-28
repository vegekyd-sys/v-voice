import test from 'node:test';
import assert from 'node:assert/strict';
import {MODEL_LIMITS, lineage, modelState, modelStep, normalizeModel, pathPoint} from './board-model.mjs';
import {applyOp, emptyScene, normalizeOp, normalizeScene, spokenProgress} from './board-scene.mjs';
import {refineCueOp} from './board-cue.mjs';
import {CANVAS_CUE_INSTRUCTIONS, CANVAS_SCRIPT_INSTRUCTIONS} from './board-cue.mjs';

// An invented model: a two-part capsule that floats up and comes apart.
const capsule = () => ({
  id: 'm', t: 'model', h: '胶囊',
  parts: [
    {id: 'pill', k: 'group'},
    {id: 'low', k: 'group', of: 'pill'},
    {id: 'a', k: 'cyl', of: 'low', r: 1, len: 2, mat: 'white', h: '下半截'},
    {id: 'up', k: 'group', of: 'pill', at: [0, 2, 0]},
    {id: 'b', k: 'cyl', of: 'up', r: 1, len: 2, mat: 'red', h: '上半截'},
    {id: 'powder', k: 'sphere', of: 'low', at: [0, 2, 0], r: .6, mat: 'yellow', h: '药粉', hide: true},
    {id: 'trail', k: 'path', p: [0, 0, 0, 1, 2, 0, 3, 3, 0]},
  ],
  items: [
    {id: 's1', h: '两截合在一起', lit: ['a', 'b'], view: {look: 'pill', tilt: 20}, q: '胶囊分上下两截'},
    {id: 's2', h: '往上飘', move: [{id: 'pill', at: [0, 3, 0]}], dur: 2, q: '它会往上飘'},
    {id: 's3', h: '分开', move: [{id: 'up', at: [0, 5, 0]}], show: ['powder'], view: {look: 'low', zoom: 1.5}, bg: 'space', q: '上下一拉开'},
  ],
});

test('a model keeps its parts and steps, bounded', () => {
  const body = normalizeModel(capsule());
  assert.equal(body.parts.length, 7);
  assert.deepEqual(body.parts.find(part => part.id === 'b'), {id: 'b', k: 'cyl', of: 'up', r: 1, len: 2, mat: 'red', h: '上半截'});
  assert.deepEqual(body.items[2], {id: 's3', h: '分开', show: ['powder'], move: [{id: 'up', at: [0, 5, 0]}], view: {look: 'low', zoom: 1.5}, bg: 'space', q: '上下一拉开'});
});

test('numbers are clamped, unknown things dropped, and nothing written is code', () => {
  const body = normalizeModel({parts: [
    {id: 'x', k: 'box', size: [1e9, -4, 2], at: [1e9, 0, 'a'], rot: [9999, 0, 0], mat: 'javascript:alert(1)', h: '<b>很长很长很长很长的名字</b>'},
    {id: 'y', k: 'teapot', r: 1},
    {id: 'z', k: 'cyl', r: 1},
    {id: 'x', k: 'sphere', r: 1},
    {id: 'w', k: 'sphere', r: 1, of: 'later', n: 99, mat: '#FFAA00'},
    {id: 'later', k: 'group'},
  ], items: [{id: 's', h: '看', show: ['nope', 'w'], move: [{id: 'w', along: 'nope'}, {id: 'w', at: [0, 1e9, 0]}], view: {look: 'nope', tilt: 200, zoom: 0}, spin: 900, dur: 99, bg: 'mars'}]});
  assert.deepEqual(body.parts.map(part => part.id), ['x', 'w', 'later']);
  const box = body.parts[0];
  assert.deepEqual(box.size, [500, .01, 2]);
  // A place that is not three numbers is not kept; a turn is kept within two full turns.
  assert.equal(box.at, undefined);
  assert.deepEqual(box.rot, [720, 0, 0]);
  assert.equal(box.mat, undefined);
  assert.equal(Array.from(box.h).length, 14);
  // A parent must come first (no cycles); copies are capped; a colour is kept as written, lower case.
  assert.deepEqual(body.parts[1], {id: 'w', k: 'sphere', r: 1, mat: '#ffaa00', n: MODEL_LIMITS.copies});
  assert.deepEqual(body.items[0], {id: 's', h: '看', show: ['w'], move: [{id: 'w', at: [0, 500, 0]}], view: {tilt: 85, zoom: .2}, spin: 90, dur: 8});
  // A model with nothing to see is not a model.
  assert.equal(normalizeModel({parts: [{id: 'g', k: 'group'}, {id: 'l', k: 'label', h: '字'}]}), null);
  assert.equal(normalizeModel({parts: []}), null);
});

test('the model as it stands after each step', () => {
  const body = normalizeModel(capsule());
  const before = modelState(body, -1);
  assert.equal(before.parts.get('powder').shown, false);
  assert.deepEqual(before.view, {look: '', turn: 30, tilt: 15, zoom: 1});
  // No sky until a step names one: the model stands on the page itself.
  assert.equal(before.bg, 'none');
  const first = modelState(body, 0);
  assert.deepEqual([...first.lit], ['a', 'b']);
  assert.deepEqual(first.view, {look: 'pill', turn: 30, tilt: 20, zoom: 1});
  const last = modelState(body, 2);
  assert.deepEqual(last.parts.get('pill').at, [0, 3, 0]);
  assert.deepEqual(last.parts.get('up').at, [0, 5, 0]);
  assert.equal(last.parts.get('powder').shown, true);
  // Views carry over what a step leaves out.
  assert.deepEqual(last.view, {look: 'low', turn: 30, tilt: 20, zoom: 1.5});
  assert.equal(last.bg, 'space');
  assert.equal(modelState(normalizeModel({...capsule(), items: capsule().items.map(item => ({...item, bg: item.bg && 'none'}))}), 2).bg, 'none');
  assert.deepEqual([...last.fresh].sort(), ['powder', 'up']);
  assert.equal(last.lit.size, 0);
  assert.deepEqual(lineage(body, 'powder'), ['low', 'pill']);
});

test('a move along a path ends at its end, heading along it', () => {
  const body = normalizeModel({parts: [{id: 'p', k: 'path', p: [0, 0, 0, 0, 5, 0, 5, 10, 0]}, {id: 'r', k: 'cone', r: 1, len: 3}],
    items: [{id: 'go', h: '飞', move: [{id: 'r', along: 'p'}]}, {id: 'turn', h: '转', move: [{id: 'r', rot: [0, 0, 90]}]}]});
  const going = modelState(body, 0).parts.get('r');
  assert.deepEqual(going, {at: [5, 10, 0], rot: [0, 0, 0], shown: true, path: 'p', along: true, heading: true});
  // Once a later step turns it, it keeps that turn and no longer heads along the path.
  assert.deepEqual(modelState(body, 1).parts.get('r'), {at: [5, 10, 0], rot: [0, 0, 90], shown: true, path: 'p', along: false, heading: false});
  assert.deepEqual(pathPoint([0, 0, 0, 0, 5, 0, 5, 10, 0], 0).at, [0, 0, 0]);
  assert.deepEqual(pathPoint([0, 0, 0, 0, 5, 0, 5, 10, 0], 1).at, [5, 10, 0]);
  const middle = pathPoint([0, 0, 0, 10, 0, 0], .5);
  assert.deepEqual(middle.at, [5, 0, 0]);
  assert.deepEqual(middle.heading, [1, 0, 0]);
});

test('a model is a board block whose steps follow the voice', () => {
  const op = normalizeOp({op: 'put', block: capsule()});
  assert.equal(op.block.t, 'model');
  assert.equal(op.block.h, '胶囊');
  const scene = applyOp(applyOp(emptyScene(), {op: 'scene', title: '胶囊', lesson: true}), op);
  // Stored and read back (the page's copy of the scene) it is the same block.
  assert.deepEqual(normalizeScene({...scene, rev: 3}).blocks, scene.blocks);
  const said = '胶囊分上下两截。它会往上飘。上下一拉开，药粉就出来了。';
  const at = words => said.indexOf(words) + words.length;
  assert.equal(modelStep(op.block, new Set(spokenProgress(scene, said, 0).ahead)), -1);
  assert.equal(modelStep(op.block, new Set(spokenProgress(scene, said, at('胶囊分上下')).ahead)), 0);
  assert.equal(modelStep(op.block, new Set(spokenProgress(scene, said, at('它会往上')).ahead)), 1);
  assert.equal(modelStep(op.block, new Set(spokenProgress(scene, said, said.length).ahead)), 2);
});

test('the cue illustrator hangs each step on its clause', () => {
  const said = '胶囊分上下两截。它会往上飘。上下一拉开，药粉就出来了。';
  const raw = {op: 'put', block: {...capsule(), cue: 0, items: capsule().items.map(({q, ...item}, index) => ({...item, cue: index}))}};
  const op = refineCueOp(normalizeOp(raw), {said, trigger: 'assistant_end', raw});
  // (A cue becomes the first eight letters from its clause on, as for any item.)
  assert.deepEqual(op.block.items.map(item => item.q), ['胶囊分上下两截它', '它会往上飘上下一', '上下一拉开药粉就']);
  // The parts are kept as they were written.
  assert.equal(op.block.parts.length, 7);
});

test('3D instructions do not enter regular board requests', () => {
  for (const text of [CANVAS_CUE_INSTRUCTIONS, CANVAS_SCRIPT_INSTRUCTIONS]) assert.doesNotMatch(text, /"t":"model"|visual-3d|零件的支点/u);
});

test('steps beyond the limit fold into their neighbours, so the end of the lesson stays', () => {
  const parts = [{id: 'box', k: 'box', size: [1, 1, 1]}, {id: 'lid', k: 'box', size: [1, .1, 1], at: [0, 1, 0], hide: true}];
  const items = Array.from({length: MODEL_LIMITS.steps + 6}, (_, index) => ({q: `第${index}句`, h: `步${index}`, view: {turn: index}}));
  items[0].show = ['lid']; items[1].hide = ['lid']; items[1].move = [{id: 'box', at: [0, 2, 0]}];
  const model = normalizeModel({parts, items});
  assert.equal(model.items.length, MODEL_LIMITS.steps);
  assert.deepEqual(model.items.at(-1).q, `第${items.length - 1}句`, 'the last step is kept');
  assert.equal(model.items[0].q, '第0句', 'a folded step starts where its first half is anchored');
  assert.deepEqual(model.items[0].hide, ['lid'], 'what the second half hides stays hidden');
  assert.equal(model.items[0].show, undefined);
  assert.deepEqual(model.items[0].move, [{id: 'box', at: [0, 2, 0]}]);
  assert.equal(model.items[0].view.turn, 1, 'and it ends with the second half’s view');
  assert.equal(new Set(model.items.map(item => item.id)).size, model.items.length);
});

test('a line with numbers written as .5 is still read, and strings keep their dots', async () => {
  const {createLineParser} = await import('./board-scene.mjs');
  const got = [];
  const parser = createLineParser(value => got.push(value));
  parser.feed('{"op":"put","block":{"t":"model","h":"半径 .5 米","parts":[{"id":"a","k":"cyl","r":.5,"len":-.25,"at":[.1, -.2,0]}]}}\n');
  parser.end();
  assert.equal(got.length, 1);
  const part = got[0].block.parts[0];
  assert.deepEqual([part.r, part.len, part.at], [0.5, -0.25, [0.1, -0.2, 0]]);
  assert.equal(got[0].block.h, '半径 .5 米');
});

test('a page whose 3D model was cut off is not left blank, with the usual provider budget', async () => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const {CUE_INSTRUCTIONS, cueTurns} = await import('./board-cue.mjs');
  const budgets = [];
  const model = '{"op":"put","block":{"id":"m1","t":"model","parts":[{"id":"core","k":"cyl","r":1,"len":8}],"items":[{"id":"s0","h":"箭体","lit":["core"],"cue":0}]}}';
  const replies = [
    '{"op":"scene","title":"火箭"}\n{"op":"put","block":{"id":"d1","t":"draw","items":[{"id":"a","k":"rect","p":[40,10,20,40],"h":"箭体","cue":-1}]}}\n',
    // Asked for 3D, before V speaks: a new page, and a model that waits for V's answer (only a photograph goes up now).
    `{"op":"scene","title":"3D 火箭"}\n${model}\n`,
    // V's answer: the model again, cut off mid-line.
    `{"op":"scene","title":"3D 火箭"}\n${model.slice(0, 80)}`,
  ];
  const complete = async function* ({budget}) { budgets.push(budget); yield replies[budgets.length - 1]; };
  const director = createBoardDirector({complete, stream: {instructions: CUE_INSTRUCTIONS, refine: refineCueOp, turns: cueTurns, cue: true}});
  const said = '这是一枚火箭，它的箭体又细又长，里面装满了燃料。', again = '好，我用立体的样子再给你讲一遍这枚火箭。';
  const asked = [{role: 'user', text: '画个火箭给我看看'}, {role: 'assistant', text: said}, {role: 'user', text: '用 3D 的方式讲'}];
  await director.run({owner: 'o', trigger: 'assistant_end', turns: asked.slice(0, 2)});
  assert.equal(director.scene('o').blocks[0].id, 'd1');
  await director.run({owner: 'o', trigger: 'user', turns: asked});
  assert.equal(director.scene('o').title, '3D 火箭');
  await director.run({owner: 'o', trigger: 'assistant_end', turns: [...asked, {role: 'assistant', text: again}]});
  const scene = director.scene('o');
  assert.equal(scene.title, '火箭');
  assert.equal(scene.blocks[0].id, 'd1');
  assert.deepEqual(budgets, [undefined, undefined, undefined]);
});

test('a lesson\'s draft model put up before V reads the script starts at its first step', async () => {
  const {createLessonGate} = await import('./board-client.mjs');
  const {speaksOf, unspoken, withCuesToCome} = await import('./board-scene.mjs');
  const script = '火箭立在发射台上。点火后九台发动机一起喷火。火箭慢慢离地。';
  const model = {id: 'm1', t: 'model', parts: [{id: 'core', k: 'cyl', r: 1, len: 8}],
    items: [{id: 's0', h: '立着', q: '火箭立在发射台'}, {id: 's1', h: '点火', q: '点火后九台发动'}, {id: 's2', h: '离地', q: '火箭慢慢离地'}]};
  // The director's lesson pages are drawn "late" (for words V may already be saying).
  const scene = [{op: 'scene', title: '火箭', lesson: true, late: true}, {op: 'put', block: model}].reduce(applyOp, emptyScene());
  const gate = createLessonGate({now: () => 0});
  const view = (text, speaking, index, complete = true) => gate.view({scene, text, speaking, speaksOf, unspoken,
    progress: () => spokenProgress(scene, complete ? text : withCuesToCome(scene, text), index)});
  const step = spoken => modelStep(scene.blocks[0], new Set(spoken?.ahead ?? []));
  assert.equal(step(view('好，我讲讲。', true, 3)), -1, 'V is still saying it will explain');
  assert.equal(step(view(script, false, 0)), -1, 'the script is in, not a sound of it yet');
  assert.equal(step(view(script, true, 6)), 0);
  assert.equal(step(view(script, true, 18)), 1);
  assert.equal(step(view(script, false, 18)), 1, 'a pause in the voice');
  assert.equal(step(view(script, false, Array.from(script).length)), 2, 'said: the last step');
  assert.equal(step(view('还有什么想问的？', true, 4)), 2, 'a later reply takes no step back');
  // A page drawn after V has said its words shows them at once.
  const late = createLessonGate({now: () => 0});
  assert.equal(late.view({scene, text: script, speaking: false, speaksOf, unspoken, progress: () => spokenProgress(scene, script, Array.from(script).length)}), null);
});

test('a word caught from the room does not cut off the script\'s page; the caller\'s own picture does', async () => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const {CUE_INSTRUCTIONS, cueTurns} = await import('./board-cue.mjs');
  const page = '{"op":"put","block":{"id":"m1","t":"model","parts":[{"id":"core","k":"cyl","r":1,"len":8}],"items":[{"id":"s0","h":"箭体","lit":["core"],"cue":0}]}}\n';
  let drawing, drawnFor = 0;
  const complete = async function* ({messages}) {
    const asked = JSON.parse(messages[1].content);
    if (asked.trigger === 'user') { if (messages[1].content.includes('金字塔')) yield '{"op":"scene","title":"金字塔"}\n{"op":"put","block":{"id":"p1","t":"photo","query":"金字塔"}}\n'; return; }
    drawnFor++;
    drawing.started.resolve();
    await drawing.finish.promise;
    yield page;
  };
  const make = () => createBoardDirector({complete, stream: {instructions: CUE_INSTRUCTIONS, refine: refineCueOp, turns: cueTurns, cue: true}});
  const script = '火箭立在发射台上，九台发动机一起点火。';
  const lesson = director => director.note('o', {title: '火箭', ask: '讲讲火箭', script, lines: [{say: script, show: 'model：火箭'}]});
  const begin = async director => {
    drawing = {started: Promise.withResolvers(), finish: Promise.withResolvers()};
    lesson(director);
    await drawing.started.promise;
  };
  const finish = async director => {
    drawing.finish.resolve();
    await director.run({owner:'o', trigger:'assistant_end', turns:[{role:'assistant', text:script}]});
  };
  // "这": nothing drawn for it, and the script's page is still drawn.
  const one = make(); await begin(one);
  assert.notEqual((await one.run({owner: 'o', trigger: 'user', turns: [{role: 'user', text: '这'}]})).reason, 'drawn');
  await finish(one);
  assert.equal(one.scene('o').blocks.find(block => block.t === 'model')?.id, 'm1');
  // A new question with its own picture: the script's page stops there.
  const two = make(); await begin(two);
  await two.run({owner: 'o', trigger: 'user', turns: [{role: 'user', text: '金字塔是怎么建起来的'}]});
  await finish(two);
  assert.equal(two.scene('o').blocks.some(block => block.t === 'model'), false);
  assert.equal(drawnFor, 2);
});

test('the 3D skill recreates the complete accepted cue prompt, only on a matching script', async () => {
  const {createHash} = await import('node:crypto');
  const {createBoardDirector, modelInstructions} = await import('./board-director.mjs');
  const {cueTurns} = await import('./board-cue.mjs');
  // Pin the approved 3D vocabulary independently of the evolving gallery
  // and place instructions. Both sections must reach the illustrator intact.
  const {readFile} = await import('node:fs/promises');
  const {stripFrontmatter} = await import('../voice-ai.mjs');
  const skill = await readFile(new URL('./skills/visual-3d/SKILL.md',import.meta.url),'utf8');
  assert.equal(createHash('sha256').update(skill).digest('hex'), 'd72f3547cb12f8cfa344b2117476147460883fa96b66c40f85b11eae6130c8cb');
  const [kit,guidance] = stripFrontmatter(skill).trim().split('\n\n');
  const expected = await modelInstructions(CANVAS_CUE_INSTRUCTIONS);
  assert.ok(expected.includes(kit+'\n\n任何区块都可以写'));
  assert.ok(expected.includes(guidance+'\n- 谁克谁、谁影响谁'));
  assert.equal(expected.replace(kit+'\n\n','').replace(guidance+'\n',''), CANVAS_CUE_INSTRUCTIONS);
  const wire = [];
  const complete = async function* ({messages, budget}) {
    wire.push({messages,budget});
    if(messages[0].content !== expected) { yield '{"op":"none"}';return; }
    yield JSON.stringify({op:'scene',title:'胶囊'})+'\n';
    yield JSON.stringify({op:'put',block:{...capsule(),items:capsule().items.map((item, cue)=>({...item, cue}))}})+'\n';
  };
  const board = createBoardDirector({complete, stream:{instructions:CANVAS_CUE_INSTRUCTIONS,refine:refineCueOp,turns:cueTurns,cue:true}});
  const script = '胶囊分上下两截。它会往上飘。上下一拉开，药粉就出来了。';
  for (const partial of [true,false]) {
    const text = partial ? '胶囊分上下两截。' : script;
    board.note('o', {title:'胶囊',script:text,partial,lines:[{say:text,show:'model：胶囊打开'}]});
    await board.run({owner:'o',trigger:'assistant_end',turns:[{role:'assistant',text}]});
  }
  assert.equal(board.scene('o').blocks[0].t,'model');
  assert.equal(wire.length,2);
  assert.ok(wire.every(x=>x.messages[0].content===expected && x.budget === undefined));
  await board.run({owner:'o',trigger:'user',turns:[{role:'user',text:'model：不是工具名，换个话题吧'}]});
  assert.equal(wire.at(-1).messages[0].content,CANVAS_CUE_INSTRUCTIONS);
  assert.ok(!wire.at(-1).messages[1].content.includes('"parts"'));
  await board.run({owner:'different',trigger:'assistant_end',turns:[{role:'assistant',text:'刚才聊到了胶囊，现在我们来聊一下天气。'}]});
  assert.equal(wire.at(-1).messages[0].content,CANVAS_CUE_INSTRUCTIONS);
});

test('a step reached by slightly reworded speech survives a pause', async () => {
  const {createLessonGate} = await import('./board-client.mjs');
  const {speaksOf, unspoken} = await import('./board-scene.mjs');
  const scene = [{op:'scene',title:'火箭',lesson:true,late:true},{op:'put',block:{...capsule(),items:[
    {id:'s1',h:'点火',q:'发射台上点火'}, {id:'s2',h:'离地',q:'火箭慢慢离开地面'}]}}].reduce(applyOp,emptyScene());
  const gate = createLessonGate();
  const view = (text, speaking) => gate.view({scene,text,speaking,speaksOf,unspoken,progress:()=>spokenProgress(scene,text,text.length)});
  const step = state => modelStep(scene.blocks[0],new Set(state?.ahead ?? []));
  assert.equal(step(view('好，我讲讲。',true)), -1);
  assert.equal(step(view('发射台上点火。',true)), 0);
  assert.equal(step(view('发射台上点火，火箭慢慢地离开地面。',true)), 1);
  assert.equal(step(view('',false)), 1);
});

test('a stalled title-only draft yields to the complete 3D script without another request', {timeout:3000}, async () => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const {cueTurns} = await import('./board-cue.mjs');
  const opened = Promise.withResolvers(), requests = [];
  const complete = async function* ({messages,signal}) {
    requests.push({messages,signal});
    if (requests.length === 1) {
      yield '{"op":"scene","title":"胶囊"}\n';
      opened.resolve();
      await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}));
      return;
    }
    yield JSON.stringify({op:'put',block:{...capsule(),items:capsule().items.map((item,cue)=>({...item,cue}))}})+'\n';
  };
  const board = createBoardDirector({complete, hedgeMs:25, stream:{
    instructions:CANVAS_CUE_INSTRUCTIONS, refine:refineCueOp, turns:cueTurns, cue:true, canvas:true}});
  const lines = ['胶囊分上下两截。','它会往上飘。','上下一拉开，药粉就出来了。'].map(say=>({say,show:'model：胶囊'}));
  board.note('a',{partial:true,script:lines[0].say,lines:lines.slice(0,1)});
  await opened.promise;
  const script = lines.map(line=>line.say).join('');
  board.note('a',{script,lines});
  await board.run({owner:'a',trigger:'assistant_end',turns:[{role:'assistant',text:script}]});
  assert.equal(requests.length,2);
  assert.ok(requests[0].signal.aborted);
  assert.ok(!requests[1].signal.aborted);
  assert.ok(requests[1].messages[1].content.includes(lines.at(-1).say));
  assert.equal(board.scene('a').blocks[0].items.length,capsule().items.length);
});

test('the whole long 3D narration reaches one model even when the writer renumbers the draft', async () => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const {createLessonWriter} = await import('./board-lesson.mjs');
  const {cueTurns} = await import('./board-cue.mjs');
  const received=[];
  const complete = async function* ({messages}) {
    const {notes} = JSON.parse(messages[1].content);
    received.push(notes);
    const draft=received.length===1;
    if (draft) yield '{"op":"scene","title":"火箭"}\n';
    yield JSON.stringify({op:'put',block:{id:draft?'m1':'renumbered',t:'model',parts:[{id:'body',k:'cyl',r:2,len:12}],
      items:draft?[{id:'draft',h:'点火',cue:0}]:[{id:'s1',h:'点火',cue:0},{id:'s2',h:'着陆',cue:23},{id:'s3',h:'入轨',cue:24}]}})+'\n';
  };
  const board=createBoardDirector({complete,stream:{instructions:CANVAS_CUE_INSTRUCTIONS,refine:refineCueOp,turns:cueTurns,cue:true,canvas:true}});
  const lesson=createLessonWriter({complete,director:board});
  const lines=Array.from({length:23},(_,n)=>({say:`现在飞到第${n+1}秒。`,show:'model：上升'}));
  lines.push({say:'一级在海上着陆。',show:'model：支腿打开。'}, {say:'二级带着卫星入轨。',show:'model：二级入轨。'});
  for (const partial of [true,false]) {
    const spoken=partial?lines.slice(0,2):lines;
    assert.equal(lesson.narrate({owner:'a',lines:spoken,partial}),true);
    await board.run({owner:'a',trigger:'assistant_end',turns:[{role:'assistant',text:spoken.map(x=>x.say).join('')}]});
  }
  assert.deepEqual(received.map(r=>r.lines.length),[2,25]);
  assert.deepEqual(received[1].lines.at(-1),lines.at(-1));
  const {blocks}=board.scene('a');
  assert.deepEqual(blocks.map(b=>b.id),['m1']);
  assert.equal(blocks[0].items.at(-1).h,'入轨');
  assert.match(blocks[0].items.at(-1).q,/二级/);
});

test('a repeated opening in a long explanation does not skip the intervening 3D steps', () => {
  const text='二级发动机喷口在这里。一级伸出着陆腿。二级发动机关机入轨。';
  const scene=[{op:'scene',title:'火箭',lesson:true,late:true},{op:'put',block:{...capsule(),items:[
    {id:'a',h:'喷口',q:'二级发动机喷口'}, {id:'b',h:'回收',q:'一级伸出着陆腿'}, {id:'c',h:'入轨',q:'二级发动机关机'},
  ]}}].reduce(applyOp,emptyScene());
  const step=at=>modelStep(scene.blocks[0],new Set(spokenProgress(scene,text,at).ahead));
  assert.equal(step(6),0);
  assert.equal(step(17),1);
  assert.equal(step(text.length),2);
});

test('a reused draft step id waits for the new narration cue in the complete 3D model', async () => {
  const {createLessonGate} = await import('./board-client.mjs');
  const {speaksOf, unspoken} = await import('./board-scene.mjs');
  const text = '心脏分成四个房间。血液从全身跑回来。先回到右边的小房间。';
  const page = q => [{op: 'scene', title: '心脏', lesson: true, late: true},
    {op: 'put', block: {...capsule(), items: [{id: 's1', h: '四个房间', q: '心脏分成四个房间'}, {id: 's2', h: '回流', q}]}}]
    .reduce(applyOp, emptyScene());
  const gate = createLessonGate();
  const step = (scene, index, speaking = true) => {
    const view = gate.view({scene, text, speaking, speaksOf, unspoken, progress: () => spokenProgress(scene, text, index)});
    return modelStep(scene.blocks[0], new Set(view?.ahead));
  };
  const at = text.indexOf('先回到');
  assert.equal(step(page('血液从全身跑回来'), at), 1);
  const full = page('先回到右边的小房');
  assert.equal(step(full, at), 0);
  assert.equal(step(full, at, false), 0);
  assert.equal(step(full, text.length), 1);
});

test('two 3D movements on the same spoken phrase can both be seen', () => {
  const text = '左心房，再往下流进左心室。';
  const scene = [{op: 'scene', title: '血流', lesson: true, late: true}, {op: 'put', block: {...capsule(), items: [
    {id: 'a', h: '左心房', q: '左心房再往下流进'}, {id: 'b', h: '进入左心室', q: '左心房再往下流进'},
  ]}}].reduce(applyOp, emptyScene());
  const step = count => modelStep(scene.blocks[0], new Set(spokenProgress(scene, text, count).ahead));
  assert.equal(step(0), -1);
  assert.equal(step(5), 0);
  assert.equal(step(9), 1);
});

test('manual slides and resumed lectures keep only the 3D steps already shown', async () => {
  const {createLessonGate} = await import('./board-client.mjs');
  const {speaksOf, unspoken} = await import('./board-scene.mjs');
  const say = ['船停在河口。','接着离开码头。','最后驶向大海。'];
  const model = {id:'boat', t:'model', parts:[{id:'body', k:'box', size:[2,1,4]}],
    items: say.map((q,i) => ({id:'s'+i,h:'第'+(i+1)+'步',q}))};
  const scene = [{op:'scene', title:'航行', lesson:true}, {op:'put', block:model}].reduce(applyOp, emptyScene());
  const gate = createLessonGate({now:() => 0});
  const view = (shown, manual, text = '', speaking = false) => {
    const result = gate.view({scene, lesson:{say,shown,manual}, speaksOf, unspoken, text, speaking,
      progress:() => spokenProgress(scene,text,Array.from(text).length)});
    return modelStep(scene.blocks[0],new Set(result?.ahead ?? []));
  };
  assert.equal(view(1,true,say.join(''),true), 0, 'teacher controls the slide');
  assert.equal(view(2,true), 1);
  assert.equal(view(1,false), 0, 'restored bookmark');
  assert.equal(view(1,false,'再讲一遍。',true), 0, 'an aside cannot finish the model');
  assert.equal(view(1,false,say.slice(0,2).join(''),true), 1, 'the next spoken line advances one step');
  assert.equal(view(1,false,say.join(''),true), 2);
});
