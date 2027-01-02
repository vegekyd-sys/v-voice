import assert from 'node:assert/strict';
import test from 'node:test';
import {FLOW_MARGIN, applyOp, flowLabelSize, createLineParser, emptyScene, flowArrangement, flowGeometry, flowLayout, flowRoom, focusExists, galleryLayout, namedThings, normalizeOp, normalizeScene, scalePositions, sceneDigest, speaksOf, spokenFocus, spokenProgress, withCuesToCome} from './board-scene.mjs';

const put = block => normalizeOp({op: 'put', block});
const run = (...ops) => ops.reduce((scene, op) => applyOp(scene, normalizeOp(op)), emptyScene());

test('model text is bounded and stripped to plain fields', () => {
  const op = put({id: 's', t: 'steps', h: 'x'.repeat(90), onclick: 'alert(1)', items: [
    {id: 'a', h: '  第一步\n准备  ', d: 'd'.repeat(400), html: '<b>'}, '只有标题', {id: 'bad id!', h: '第三步'}, {d: '没有标题'}]});
  assert.deepEqual(Object.keys(op.block), ['id', 't', 'items', 'h']);
  assert.equal(op.block.h.length, 40);
  assert.deepEqual(op.block.items.map(item => item.id), ['a', 'i2', 'i3']);
  assert.equal(op.block.items[0].h, '第一步 准备');
  assert.equal(op.block.items[0].d.length, 160);
  assert.equal('html' in op.block.items[0], false);
});

test('unknown operations, block types and empty blocks are dropped', () => {
  for (const raw of [null, [], {op: 'eval'}, {op: 'put'}, {op: 'put', block: {id: 'a', t: 'html', text: '<script>'}},
    {op: 'put', block: {id: 'a', t: 'list', items: []}}, {op: 'put', block: {t: 'note', text: '没有 id'}},
    {op: 'put', block: {id: 'c', t: 'compare', cols: [{h: '只有一列'}]}}, {op: 'focus', id: 'a/b/c'}, {op: 'del', id: ''}]) {
    assert.equal(normalizeOp(raw), null);
  }
});

test('every block type keeps its shape', () => {
  assert.deepEqual(put({id: 'n', t: 'note', text: '先定方向'}).block, {id: 'n', t: 'note', text: '先定方向'});
  assert.deepEqual(put({id: 'c', t: 'compare', cols: [{id: 'l', h: '方案 A', tag: '推荐', points: ['快', '', 3]}, {h: '方案 B', points: ['稳']}]}).block.cols,
    [{id: 'l', h: '方案 A', points: ['快', '3'], tag: '推荐'}, {id: 'c2', h: '方案 B', points: ['稳']}]);
  assert.deepEqual(put({id: 'k', t: 'stats', items: [{label: '在产', value: 12, unit: '张'}, {label: '缺值'}]}).block.items,
    [{id: 'n1', label: '在产', value: '12', unit: '张'}]);
  assert.equal(put({id: 'b', t: 'bars', items: [{label: 'A', value: '3'}, {label: 'B', value: 'x'}]}), null);
  assert.deepEqual(put({id: 'b', t: 'bars', unit: '秒', items: [{label: 'A', value: '3'}, {label: 'B', value: 7.5}]}).block.items.map(i => i.value), [3, 7.5]);
  assert.deepEqual(put({id: 't', t: 'table', cols: ['项', '值'], rows: [['a'], ['b', 2, '多余'], '不是行']}).block.rows, [['a', ''], ['b', '2']]);
  const flow = put({id: 'f', t: 'flow', nodes: [{id: 'a', label: '麦克风'}, {id: 'b', label: '模型', sub: '实时'}],
    edges: [['a', 'b', '音频'], ['a', 'x'], ['b', 'b'], {from: 'b', to: 'a'}]}).block;
  assert.deepEqual(flow.edges, [['a', 'b', '音频'], ['b', 'a', '']]);
});

test('duplicate ids inside one block stay addressable', () => {
  const block = put({id: 's', t: 'list', items: [{id: 'a', h: '一'}, {id: 'a', h: '二'}]}).block;
  assert.deepEqual(block.items.map(item => item.id), ['a', 'i2']);
});

test('a scene is edited in place, and only real changes advance the revision', () => {
  let scene = run({op: 'scene', title: '夜班'}, {op: 'put', block: {id: 's', t: 'steps', items: [{id: 'a', h: '一'}, {id: 'b', h: '二'}]}},
    {op: 'put', block: {id: 'n', t: 'note', text: '结论'}}, {op: 'focus', id: 's/b'});
  assert.equal(scene.rev, 4);
  assert.equal(scene.focus, 's/b');
  assert.equal(scene.serial, 1);
  const same = applyOp(scene, put({id: 'n', t: 'note', text: '结论'}));
  assert.equal(same, scene);
  assert.equal(applyOp(scene, normalizeOp({op: 'focus', id: 's/missing'})), scene);
  assert.equal(applyOp(scene, normalizeOp({op: 'none'})), scene);
  scene = applyOp(scene, put({id: 's', t: 'steps', items: [{id: 'a', h: '一'}]}));
  assert.equal(scene.blocks.length, 2);
  assert.equal(scene.blocks[0].items.length, 1);
  assert.equal(scene.focus, '', 'focus on a removed item is cleared');
  scene = applyOp(scene, normalizeOp({op: 'del', id: 'n'}));
  assert.deepEqual(scene.blocks.map(block => block.id), ['s']);
  // A new picture is only announced: the old one stays until a block arrives.
  const before = scene;
  assert.equal(applyOp(scene, normalizeOp({op: 'scene', title: '夜班'})), scene, 're-announcing the picture on screen changes nothing');
  scene = applyOp(scene, normalizeOp({op: 'scene', title: '新话题'}));
  assert.deepEqual([scene.title, scene.blocks, scene.serial, scene.pending, scene.rev], ['夜班', before.blocks, 1, '新话题', before.rev + 1]);
  assert.deepEqual(sceneDigest(scene), {title: '新话题', focus: '', blocks: [], note: '新画面已开，还没有内容；放入第一个区块后屏幕才会换过去'});
  scene = applyOp(scene, put({id: 'n', t: 'note', text: '第一块'}));
  assert.deepEqual([scene.title, scene.blocks.map(block => block.id), scene.serial, scene.pending, scene.focus], ['新话题', ['n'], 2, null, '']);
  scene = applyOp(applyOp(scene, normalizeOp({op: 'scene', title: '又一张'})), normalizeOp({op: 'clear'}));
  assert.deepEqual([scene.title, scene.blocks.length, scene.pending], ['', 0, null]);
});

test('a board never grows past its block limit', () => {
  let scene = emptyScene();
  for (let index = 0; index < 12; index++) scene = applyOp(scene, put({id: 'n' + index, t: 'note', text: '第' + index}));
  assert.equal(scene.blocks.length, 8);
});

test('a full scene from the service is revalidated before it is shown', () => {
  const source = run({op: 'scene', title: '对比'}, {op: 'put', block: {id: 'c', t: 'compare', cols: [{id: 'l', h: 'A', points: []}, {id: 'r', h: 'B', points: []}]}}, {op: 'focus', id: 'c/r'});
  const copy = normalizeScene(JSON.parse(JSON.stringify({...source, blocks: [...source.blocks, {id: 'x', t: 'iframe', src: 'https://example.invalid'}]})));
  assert.deepEqual(copy, source);
  assert.equal(normalizeScene({rev: 'x', blocks: []}), null);
  assert.equal(sceneDigest(emptyScene()), null);
  assert.deepEqual(Object.keys(sceneDigest(source)), ['title', 'focus', 'blocks']);
  assert.equal(focusExists(source, 'c'), true);
});

test('streamed lines apply as they complete; fences and prose are ignored', () => {
  const seen = [], parser = createLineParser(value => seen.push(value));
  parser.feed('```json\n{"op":"scene","ti');
  assert.equal(seen.length, 0);
  parser.feed('tle":"a"}\n好的，下面是画面：\n{"op":"put",broken}\n{"op":"focus","id":"s"},\n{"op":"none"}');
  assert.deepEqual(seen, [{op: 'scene', title: 'a'}, {op: 'focus', id: 's'}]);
  parser.end();
  assert.deepEqual(seen.at(-1), {op: 'none'});
});

test('a flow is laid out as a ring, a row or layers, whichever its edges describe', () => {
  const n = (...ids) => ids.map(id => ({id, label: id}));
  const ring = flowLayout(n('w', 'f', 'g'), [['w', 'f'], ['f', 'g'], ['g', 'w']]);
  assert.equal(ring.shape, 'ring');
  assert.deepEqual([Math.round(ring.position.w.x), Math.round(ring.position.w.y)], [50, 6], 'the first node is at the top');
  assert.equal(ring.position.f.x > 50 && ring.position.g.x < 50, true, 'going round clockwise');
  const extra = flowLayout(n('e', 'w', 'f', 'g'), [['w', 'f'], ['f', 'g'], ['g', 'w'], ['e', 'w']]);
  assert.deepEqual([extra.shape, extra.layers], ['ring', [['w', 'f', 'g', 'e']]], 'a node that only points into the loop joins the circle after it');
  const chain = flowLayout(n('a', 'b', 'c'), [['a', 'b'], ['b', 'c']]);
  assert.deepEqual([chain.shape, chain.position.a.y, chain.position.a.x < chain.position.b.x], ['row', 50, true]);
  // (12-10: 基格尔德 → 哲尔尼亚斯 → 伊裴尔塔尔, and 基格尔德 → 伊裴尔塔尔 too: in a row that arrow ran through the middle node.)
  const leap = flowLayout(n('x', 'y', 'z'), [['x', 'y'], ['z', 'x'], ['z', 'y']]);
  assert.deepEqual([leap.shape, leap.layers], ['ring', [['z', 'x', 'y']]], 'an arrow that would leap a node: the chain goes round a circle');
  const phone = flowLayout(n('a', 'b', 'c', 'd'), [['a', 'b'], ['b', 'c'], ['c', 'd']], {narrow: true});
  assert.deepEqual([phone.shape, phone.layers], ['ring', [['a', 'b', 'c', 'd']]], 'on a phone a long chain goes round a circle, in order, so all of it is in view');
  const seven = n('a', 'b', 'c', 'd', 'e', 'f', 'g');
  assert.equal(flowLayout(seven, seven.slice(1).map((node, index) => [seven[index].id, node.id]), {narrow: true}).shape, 'layers', 'too many for a circle: it stands up');
  const {shape, layers, position} = flowLayout(n('a', 'b', 'c', 'd'), [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']]);
  assert.deepEqual([shape, layers], ['layers', [['a'], ['b', 'c'], ['d']]]);
  assert.deepEqual([position.a.y, position.d.y, position.b.x < position.c.x], [0, 100, true]);
  assert.deepEqual(flowLayout(n('a', 'b'), []).layers, [['a', 'b']]);
});

// Pictured nodes are about 102 x 126 on screen: taller than the fixed distance the arrows used to stop
// short of a node's centre, so on a phone, where the nodes stand in a column, pictures hid the arrows (12-10).
test('a flow\'s arrows run between the edges of the nodes they join, never under a picture', () => {
  const n = (...ids) => ids.map(id => ({id, label: id, img: id}));
  const inside = (point, centre, size) => Math.abs(point.x - centre.x) < size.w / 2 && Math.abs(point.y - centre.y) < size.h / 2;
  const check = (nodes, edges, width, sizes) => {
    const {shape, layers, position} = flowArrangement(nodes, edges, width);
    const geometry = flowGeometry({shape, layers, position, edges, width, sizes, pictured: true});
    for (const item of geometry.arrows) {
      const a = geometry.at(item.from), b = geometry.at(item.to);
      for (const [point, centre, id] of [[item.start, a, item.from], [item.end, b, item.to], [item.start, b, item.to], [item.end, a, item.from]])
        assert.equal(inside(point, centre, sizes[id]), false, `${shape}: the arrow ${item.from}>${item.to} ends outside ${id}`);
      assert.ok(Math.hypot(item.end.x - item.start.x, item.end.y - item.start.y) >= 16, `${shape}: ${item.from}>${item.to} can be seen`);
    }
    return {shape, layers, geometry};
  };
  const size = {w: 102, h: 126};
  // A column on a phone: each layer as tall as its node, and an arrow's room (with its words) between.
  const column = n('a', 'b', 'c');
  const tall = {a: size, b: {w: 102, h: 150}, c: size};
  const {shape: upright, geometry: stood} = check(column, [['a', 'b', '浇水'], ['b', 'c']], 340, tall);
  assert.equal(upright, 'layers', 'on a phone a short chain of pictures stands in a column');
  assert.equal(stood.at('b').y - stood.at('a').y, 126 / 2 + FLOW_MARGIN * 2 + flowRoom('浇水') + 150 / 2);
  assert.equal(stood.at('c').y - stood.at('b').y, 150 / 2 + FLOW_MARGIN * 2 + flowRoom('') + 126 / 2);
  for (const item of stood.arrows) assert.ok(item.free >= flowRoom(item.label) - 1e-9);
  assert.equal(stood.height, Math.round(stood.at('c').y + 126 / 2 + FLOW_MARGIN * 2));
  // Layers with two sources above one node, on a desktop.
  const sizes = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(id => [id, size]));
  assert.equal(check(n('a', 'b', 'c', 'd'), [['a', 'c', '带着'], ['b', 'c'], ['c', 'd', '落到花上']], 600, sizes).shape, 'layers');
  // Rings, on a phone and on a desktop: all arrows clear of the pictures, and a pair side by side does
  // not make the block grow without end (a taller block cannot part them).
  for (const [ids, width] of [[['a', 'b', 'c'], 340], [['a', 'b', 'c'], 600], [['a', 'b', 'c', 'd', 'e'], 400], [['a', 'b', 'c', 'd', 'e'], 700]]) {
    const edges = ids.map((id, index) => [id, ids[(index + 1) % ids.length], '克']);
    const {shape, geometry} = check(n(...ids), edges, width, sizes);
    assert.equal(shape, 'ring');
    assert.ok(geometry.height < (300 + ids.length * 60) * 2.2, 'the ring stays within reason');
  }
  // Five round a circle in a very narrow column: the two at the bottom touch, and their arrow is a short one
  // between them (drawn over the nodes, so it is still seen).
  const crowded = ['a', 'b', 'c', 'd', 'e'], squeezed = flowArrangement(n(...crowded), crowded.map((id, index) => [id, crowded[(index + 1) % 5]]), 340);
  const short = flowGeometry({...squeezed, edges: [['c', 'd']], width: 340, sizes, pictured: true}).arrows[0];
  assert.ok(short.free < 16 && Math.round(Math.hypot(short.end.x - short.start.x, short.end.y - short.start.y)) === 16);
  // Before the nodes are measured, a typical pictured node is assumed.
  const {shape, layers, position} = flowArrangement(column, [['a', 'b'], ['b', 'c']], 340);
  assert.ok(flowGeometry({shape, layers, position, edges: [['a', 'b'], ['b', 'c']], width: 340, pictured: true}).arrows.every(item => item.free >= flowRoom('')));
});

test('a flow arrow too short to show past its words has them beside it', () => {
  const nodes = ['a', 'b'].map(id => ({id, label: id}));
  const position = {a: {x: 0, y: 50, layer: 0}, b: {x: 100, y: 50, layer: 1}}, sizes = {a: {w: 100, h: 40}, b: {w: 100, h: 40}};
  const near = flowGeometry({shape: 'row', layers: [['a'], ['b']], position, edges: [['a', 'b', '变成']], width: 140, sizes});
  const [item] = near.arrows;
  assert.ok(item.free < flowRoom('变成'));
  assert.ok(item.mid.y < near.at('a').y - 10, 'the words stand above a short level arrow');
  const far = flowGeometry({shape: 'row', layers: [['a'], ['b']], position, edges: [['a', 'b', '变成']], width: 500, sizes});
  assert.equal(far.arrows[0].mid.y, far.at('a').y, 'on a long one they sit on the arrow');
  assert.equal(nodes.length, 2);
});


// Review of #386 (12-10): the words of a short arrow moved a fixed 15px aside, less than half their width,
// and (drawn over the nodes) covered a node's name or picture. The flows of the twelve phone/web checks,
// with their measured widths and node sizes, and a chain whose arrow leaps a node: no words on a node,
// none on other words, all inside the block.
test('a flow\'s arrow words never cover a node or each other', () => {
  const n = (spec, pictured = true) => spec.split(' ').map(id => ({id, label: id, ...(pictured ? {img: id} : {})}));
  const all = (ids, size) => Object.fromEntries(ids.map(id => [id, size]));
  const flows = {
    ring: {nodes: n('a b c'), edges: [['a', 'b', '剪开'], ['b', 'c', '包住'], ['c', 'a', '砸坏']]},
    chain: {nodes: n('a b c d'), edges: [['a', 'b', '浇水'], ['b', 'c', '长大'], ['c', 'd', '授粉']]},
    layers: {nodes: n('a b c d'), edges: [['a', 'b', '带着'], ['c', 'b', '长出'], ['b', 'd', '落到花上']], sizes: {a: {w: 102, h: 143}, b: {w: 102, h: 125}, c: {w: 102, h: 125}, d: {w: 102, h: 143}}},
    three: {nodes: n('a b c'), edges: [['a', 'b', '浇水'], ['b', 'c', '长大']]},
    plain: {nodes: n('a b c d', false), edges: [['a', 'b', '升上去'], ['b', 'c', '变重'], ['c', 'd'], ['d', 'a', '流回海里']], sizes: {a: {w: 88, h: 36}, b: {w: 43, h: 36}, c: {w: 58, h: 36}, d: {w: 58, h: 36}}},
    five: {nodes: n('a b c d e'), edges: [['a', 'b', '浇水'], ['b', 'c', '长大'], ['c', 'e', '引来'], ['e', 'd', '授粉'], ['d', 'a', '落地']], phone: 378},
    leap: {nodes: n('x y z'), edges: [['x', 'y', '一给一收'], ['z', 'x', '平衡'], ['z', 'y', '平衡']], sizes: all(['x', 'y', 'z'], {w: 102, h: 140})},
    level: {nodes: n('a b', false), edges: [['a', 'b', '慢慢变成']], sizes: all(['a', 'b'], {w: 100, h: 40}), phone: 150, web: 230},
  };
  const overlap = (a, b) => Math.abs(a.x - b.x) * 2 < a.w + b.w - 1 && Math.abs(a.y - b.y) * 2 < a.h + b.h - 1;
  for (const [name, flow] of Object.entries(flows)) for (const width of [flow.phone ?? 336, flow.web ?? 720]) {
    const ids = flow.nodes.map(node => node.id), sizes = flow.sizes ?? all(ids, {w: 102, h: 125});
    const {shape, layers, position} = flowArrangement(flow.nodes, flow.edges, width);
    const {height, at, arrows} = flowGeometry({shape, layers, position, edges: flow.edges, width, sizes, pictured: flow.nodes.some(node => node.img)});
    const nodes = ids.map(id => ({...at(id), ...sizes[id]})), words = arrows.filter(item => item.label).map(item => ({...item.mid, ...flowLabelSize(item.label), label: item.label}));
    for (const box of words) {
      const where = `${name} at ${width}px (${shape}): 「${box.label}」`;
      assert.equal(nodes.some(node => overlap(box, node)), false, `${where} covers no node`);
      assert.equal(words.some(other => other !== box && overlap(box, other)), false, `${where} covers no other words`);
      assert.ok(box.y - box.h / 2 >= 0 && box.y + box.h / 2 <= height && box.x - box.w / 2 >= 0 && box.x + box.w / 2 <= width, `${where} is inside the block`);
    }
  }
});

test('the focus mark follows what V has said aloud, by each item\'s quote', () => {
  const said = '好，分三步。第一步是拨号，页面要一个名额。第二步是建立连接，声音转给模型。第三步直接说话。';
  const scene = run({op: 'scene', title: '接通'}, {op: 'put', block: {id: 's', t: 'steps', items: [
    {id: 'a', h: '拨号', q: '第一步是拨号'}, {id: 'b', h: '建立连接', q: '第二步是 建立连接，'}, {id: 'c', h: '直接说话', q: '第三步直接说话'}, {id: 'd', h: '没讲到'}, {id: 'e', h: '抄错了', q: '第四步是挂断'}]}});
  assert.equal(scene.blocks[0].items[1].q, '第二步是 建立连接，');
  const at = phrase => Array.from(said).join('').indexOf(phrase);
  assert.equal(spokenFocus(scene, said, 3), '', 'V has not reached any item');
  assert.equal(spokenFocus(scene, said, at('第一步') + 4), 's/a', 'counts as soon as V starts the quote');
  assert.equal(spokenFocus(scene, said, at('第二步') - 1), 's/a');
  assert.equal(spokenFocus(scene, said, at('第二步') + 5), 's/b', 'punctuation and spaces in a quote do not matter');
  assert.equal(spokenFocus(scene, said, 999), 's/c');
  assert.equal(spokenFocus(emptyScene(), said, 999), '');
  const repeated = run({op: 'put', block: {id: 's', t: 'steps', items: [{id: 'a', h: 'Server Hello', q: 'Server Hello本身'}, {id: 'b', h: '证书链', q: '然后发证书链'}]}});
  assert.equal(spokenFocus(repeated, '第一，Server Hello本身。然后发证书链。最后是Server Hello Done。', 999), 's/b', 'a later mention does not pull the mark back');
  const columns = run({op: 'put', block: {id: 'c', t: 'compare', cols: [{id: 'l', h: 'A', q: '第一步是拨号', points: []}, {id: 'r', h: 'B', points: []}]}});
  assert.equal(spokenFocus(columns, said, 999), 'c/l');
});

test('icons, marks, paper colours, notes and photographs are kept only in their allowed forms', () => {
  const block = put({id: 'l', t: 'list', tone: 'butter', items: [{id: 'a', h: '塔高', icon: '📏', mark: 'ring'}, {id: 'b', h: '字不是图标', icon: 'abc', mark: 'explode'}, {id: 'c', h: '太长', icon: '🎡🎡🎡🎡🎡'}]}).block;
  assert.deepEqual(block.items, [{id: 'a', h: '塔高', mark: 'ring', icon: '📏'}, {id: 'b', h: '字不是图标'}, {id: 'c', h: '太长'}]);
  assert.equal(block.tone, 'butter');
  assert.equal('tone' in put({id: 'l', t: 'list', tone: 'green', items: [{h: 'x'}]}).block, false);
  assert.deepEqual(put({id: 'n', t: 'sticky', tone: 'blush', text: '先做讲解画面', html: '<b>'}).block, {id: 'n', t: 'sticky', text: '先做讲解画面', tone: 'blush'});
  assert.deepEqual(put({id: 'p', t: 'photo', query: ' 埃菲尔铁塔 ', caption: '巴黎', src: 'https://evil.example/x.jpg'}).block, {id: 'p', t: 'photo', query: '埃菲尔铁塔', caption: '巴黎'});
  assert.equal(put({id: 'p', t: 'photo', caption: '没有查询词'}), null);
  assert.deepEqual(put({id: 'k', t: 'stats', items: [{label: '等你确认', value: 2, mark: 'ring'}]}).block.items, [{id: 'n1', label: '等你确认', value: '2', mark: 'ring'}]);
});

test('items V has written about but not yet said are reported as ahead', () => {
  const said = '在产十二张卡，今晚已经交付三十一条，有两条在等你确认。';
  const scene = run({op: 'put', block: {id: 'k', t: 'stats', items: [{id: 'a', label: '在产', value: 12, q: '在产十二张卡'}, {id: 'b', label: '已交付', value: 31, q: '已经交付三十一条'}, {id: 'c', label: '等确认', value: 2, q: '有两条在等你'}, {id: 'd', label: '没讲', value: 0}, {id: 'e', label: '抄错', value: 1, q: '并不存在的话'}]}});
  assert.deepEqual(spokenProgress(scene, said, 0), {focus: '', ahead: ['k/a', 'k/b', 'k/c']});
  // Without quotes the items still follow the voice where V used their own words.
  const bare = run({op: 'put', block: {id: 's', t: 'steps', items: [{id: 'a', h: 'Client Hello'}, {id: 'b', h: '验证证书，发预主密钥'}, {id: 'c', h: '画面上才有的词'}]}},
    {op: 'put', block: {id: 'k', t: 'stats', items: [{id: 'n', label: '咖啡因', value: 96, unit: '毫克'}, {id: 'm', label: '杯', value: 1}]}});
  const reply = '首先客户端发Client Hello，然后客户端验证证书真假，冲泡咖啡平均96毫克。';
  assert.deepEqual(spokenProgress(bare, reply, 0), {focus: '', ahead: ['s/a', 's/b', 'k/n']});
  assert.deepEqual(spokenProgress(bare, reply, 22), {focus: 's/a', ahead: ['s/b', 'k/n']});
  assert.deepEqual(spokenProgress(bare, reply, 999), {focus: 'k/n', ahead: []});
  assert.deepEqual(spokenProgress(scene, said, 6), {focus: 'k/a', ahead: ['k/b', 'k/c']});
  assert.deepEqual(spokenProgress(scene, said, said.indexOf('已经') + 5), {focus: 'k/b', ahead: ['k/c']});
  assert.deepEqual(spokenProgress(scene, said, 999), {focus: 'k/c', ahead: []});
});

test('the diagram kit: every shape keeps its form, bounded, and survives being read back', () => {
  const put = block => normalizeOp({op: 'put', block})?.block;
  const kit = [
    {id: 't', t: 'tiles', items: [{id: 'a', rows: 4, cols: 4, h: '16 块', tone: 'sky', q: '十六块'}, {n: 25, lit: 0}, {n: 500, per: 99}, {n: 0}]},
    {id: 'f', t: 'formula', parts: ['x', '×', {h: 'x', d: '藏起来的数', tone: 'butter'}, '=', {h: '9', mark: 'ring', q: '等于九'}]},
    {id: 'm', t: 'timeline', w: 'third', items: [{when: '1932', h: '木工坊'}, {when: '1949', h: '塑料积木', img: '乐高积木'}]},
    {id: 'v', t: 'versus', sides: ['电动车', {h: '油车', img: '丰田卡罗拉'}], items: [{h: '补能', cells: ['过夜充', '几分钟'], win: 1, q: '补能'}, {h: '长途', cells: ['要规划'], win: 7}, {h: '', cells: ['x', 'y']}]},
    {id: 'o', t: 'overlap', a: {h: '电动车', points: ['地上跑']}, b: {h: '飞行器', points: ['天上飞']}, both: ['电池', '电机']},
    {id: 's', t: 'stack', shape: 'pyramid', layers: ['飞行器', {h: '电控'}, {h: '电池和电机', d: '最底下'}]},
    {id: 'k', t: 'scale', unit: '米', dir: 'up', marks: [{at: 120, h: '无人机'}, {at: 10000, h: '客机'}, {at: 'x', h: '不算'}]},
  ].map(put);
  assert.deepEqual(kit.map(block => block?.t), ['tiles', 'formula', 'timeline', 'versus', 'overlap', 'stack', 'scale']);
  assert.deepEqual(kit[0].items.map(item => [item.n, item.per, item.lit]), [[16, 4, undefined], [25, 5, 0], [60, 10, undefined]]);
  assert.deepEqual(kit[1].items.map(item => item.h).join(' '), 'x × x = 9');
  assert.equal(kit[2].w, 'third');
  assert.deepEqual(kit[3].items.map(item => [item.h, item.cells, item.win]), [['补能', ['过夜充', '几分钟'], 1], ['长途', ['要规划', ''], undefined]]);
  assert.deepEqual(kit[4].items.map(item => [item.id, item.h, item.points]), [['a', '电动车', ['地上跑']], ['both', undefined, ['电池', '电机']], ['b', '飞行器', ['天上飞']]]);
  assert.equal(kit[5].shape, 'pyramid');
  assert.deepEqual(kit[6].items.map(item => item.at), [120, 10000]);
  // The page validates what the service sends again: the stored form must read back unchanged.
  for (const block of kit) assert.deepEqual(put(block), block);
  for (const bad of [{id: 'x', t: 'formula', parts: ['x']}, {id: 'x', t: 'versus', sides: ['只有一边'], items: []}, {id: 'x', t: 'overlap', a: {h: 'a'}, b: {h: 'b'}}, {id: 'x', t: 'scale', items: [{at: 1, h: 'a'}]}]) assert.equal(put(bad), undefined);
  // Marks far apart in magnitude are spaced by their logarithm.
  assert.deepEqual(scalePositions([{at: 100}, {at: 1000}, {at: 10000}, {at: 1000000}]), [0, 25, 50, 100]);
  assert.deepEqual(scalePositions([{at: 0}, {at: 5}, {at: 10}]), [0, 50, 100]);
  // The pieces of a kit block wait for V's words like any item.
  const scene = [{op: 'scene', title: 't'}, {op: 'put', block: kit[0]}, {op: 'put', block: kit[1]}].reduce(applyOp, emptyScene());
  assert.deepEqual(spokenProgress(scene, '先摆十六块。四乘四等于九。', 2).ahead, ['t/a', 'f/p5']);
});

test('a wide comparison survives redraw and client normalization without shifting or silently dropping an option',()=>{
  const make=n=>({id:'wide',t:'versus',sides:Array.from({length:n},(_,i)=>'款式'+i),
    items:[{id:'first',h:'价格',cells:Array.from({length:n},(_,i)=>i+'元'),win:n-1}]});
  for(const n of [3,4,8]){
    const op=put(make(n));
    assert.equal(op.block.sides.length,n);
    assert.equal(op.block.items[0].cells[n-1],(n-1)+'元');
    assert.equal(op.block.items[0].win,n-1);
    assert.deepEqual(put(op.block),op);
  }
  assert.equal(put(make(9)),null);
  assert.equal(put({...make(4),sides:['甲','','丙','丁']}),null);
  assert.equal(put({...make(4),sides:['甲','乙','丙']}),null);
  const plain={id:'plain',t:'table',cols:['项目',...make(8).sides],rows:[['价格',...make(8).items[0].cells]]};
  assert.deepEqual(put(plain).block,plain);
  assert.equal(put({...plain,cols:[...plain.cols,'多出一列']}),null);
});

test('every picture a page asks for may be fetched, the sides of a comparison included', async () => {
  const {scenePictures} = await import('./board-scene.mjs');
  const scene = [{op: 'scene', title: 't'}, {op: 'put', block: {id: 'v', t: 'versus', sides: [{h: '胶卷相机', img: '胶卷相机'}, {h: '数码相机', img: '数码相机'}], items: [{h: '感光', cells: ['胶卷', '传感器']}]}},
    {op: 'put', block: {id: 'm', t: 'timeline', items: [{when: '1888', h: '柯达', img: '柯达相机'}, {when: '1975', h: '数码'}]}}].reduce(applyOp, emptyScene());
  assert.deepEqual([...scenePictures(scene)].sort(), ['数码相机', '柯达相机', '胶卷相机']);
});

test('a pen mark is made on something already on the page when V says its words', async () => {
  const {markedBlocks} = await import('./board-scene.mjs');
  const versus = {id: 'v', t: 'versus', sides: ['电车', '油车'], items: [{id: 'a', h: '补能', cells: ['慢充', '三分钟'], q: '补能上'}]};
  let scene = [{op: 'scene', title: 't'}, {op: 'put', block: versus}].map(normalizeOp).reduce(applyOp, emptyScene());
  const mark = normalizeOp({op: 'mark', id: 'v/a', kind: 'check', q: '所以选油车'});
  assert.deepEqual(mark, {op: 'mark', id: 'v/a', kind: 'check', q: '所以选油车'});
  scene = applyOp(scene, mark);
  assert.equal(applyOp(scene, mark), scene, 'one mark on a thing');
  assert.equal(applyOp(scene, normalizeOp({op: 'mark', id: 'v/zz', kind: 'ring', q: 'x'})), scene, 'only on what is there');
  for (const bad of [{op: 'mark', id: 'v', kind: 'ring', q: 'x'}, {op: 'mark', id: 'v/a', kind: 'blob', q: 'x'}, {op: 'mark', id: 'v/a', kind: 'ring'}]) assert.equal(normalizeOp(bad), null);
  const said = '补能上油车快。所以选油车。';
  const before = spokenProgress(scene, said, 7), after = spokenProgress(scene, said, said.length);
  assert.deepEqual([before.ahead, after.ahead], [['mark:0'], []]);
  assert.equal(markedBlocks(scene, new Set(before.ahead))[0].items[0].mark, undefined);
  assert.equal(markedBlocks(scene, new Set(after.ahead))[0].items[0].mark, 'check');
  assert.deepEqual(normalizeScene(JSON.parse(JSON.stringify(scene))).marks, scene.marks, 'and survives being sent to the page');
});

test('draw: a sketch of plain shapes, each with its numbers checked', async () => {
  const {normalizeOp} = await import('./board-scene.mjs');
  const op = normalizeOp({op: 'put', block: {id: 'g', t: 'draw', h: '勾股', items: [
    {id: 'a', k: 'poly', p: [40, 40, 40, 25, 60, 40], q: '直角三角形'}, {id: 'b', k: 'rect', p: [25, 25, 15, 15], h: '3²=9', tone: 'butter'},
    {id: 'c', k: 'circle', p: [8, 30]}, {id: 'd', k: 'blob', p: [1, 2, 3, 4]}, {id: 'e', k: 'text', p: [5, 5]}, {id: 'f', k: 'wave', p: [0, 0, 500, 'x']}, {id: 'h', k: 'arrow', p: [0, 0, 500, 30]}]}});
  assert.deepEqual(op.block.items.map(item => item.id), ['a', 'b', 'h']);
  assert.deepEqual(op.block.items[2].p, [0, 0, 105, 30]);
  assert.equal(op.block.items[1].tone, 'butter');
});

test('draw: curves, arcs, orbits and graphs from a formula', async () => {
  const {normalizeOp} = await import('./board-scene.mjs');
  const op = normalizeOp({op: 'put', block: {id: 'g', t: 'draw', h: '复利', items: [
    {id: 'r', k: 'arc', p: [50, 58, 40, 0, 180], h: '红', tone: 'peach', q: '红在外'},
    {id: 'o', k: 'ellipse', p: [50, 30, 40, 22], dash: true}, {id: 'm', k: 'sector', p: [16, 30, 6, -90, 90], dash: true},
    {id: 'c', k: 'curve', p: [5, 15, 50, 45, 95, 15]}, {id: 'c2', k: 'curve', p: [5, 15, 50]},
    {id: 'ax', k: 'axes', x: [0, 40], xl: '年', yl: '万元', q: '横着是年'},
    {id: 's', k: 'plot', f: '1+0.07x', h: '单利', q: '单利'}, {id: 'k', k: 'plot', f: '1.07^x', at: 10, h: '复利', q: '复利'},
    {id: 'bad', k: 'plot', f: 'require("fs")'}]}});
  const byId = Object.fromEntries(op.block.items.map(item => [item.id, item]));
  assert.deepEqual(op.block.items.map(item => item.id), ['r', 'o', 'm', 'c', 'ax', 's', 'k']);
  // Angles are kept as written; only `dash` on a line that can be dashed (a wedge is a filled shape).
  assert.deepEqual(byId.r.p, [50, 58, 40, 0, 180]);
  assert.equal(byId.o.dash, true);
  assert.equal(byId.m.dash, undefined);
  // The writer left out the y range: fitted once, from what is plotted, and kept.
  assert.deepEqual(byId.ax, {id: 'ax', k: 'axes', p: [12, 4, 82, 48], x: [0, 40], y: [0, 16], xl: '年', yl: '万元', q: '横着是年'});
  assert.deepEqual(byId.k, {id: 'k', k: 'plot', f: '1.07^x', at: 10, h: '复利', q: '复利'});
  // The same page again (as sent to the screen) is unchanged.
  assert.deepEqual(normalizeOp({op: 'put', block: JSON.parse(JSON.stringify(op.block))}).block, op.block);
  // With the ranges written out, a formula with nothing to show in them is left off.
  const off = normalizeOp({op: 'put', block: {id: 'h', t: 'draw', items: [{id: 'ax', k: 'axes', x: [0, 10], y: [0, 10]}, {id: 'a', k: 'plot', f: 'x'}, {id: 'b', k: 'plot', f: 'x-100'}]}});
  assert.deepEqual(off.block.items.map(item => item.id), ['ax', 'a']);
  // A dot after the axes keeps the graph's numbers; one before any axes is on the sheet.
  const dots = normalizeOp({op: 'put', block: {id: 'i', t: 'draw', items: [{id: 'a', k: 'dot', p: [500, 3]}, {id: 'ax', k: 'axes', x: [0, 1000], y: [0, 1000]}, {id: 'b', k: 'dot', p: [500, 500], h: '均衡价', dash: true}]}});
  assert.deepEqual(dots.block.items.map(item => item.p), [[105, 3], [12, 4, 82, 48], [500, 500]]);
  assert.equal(dots.block.items[2].dash, true);
});

test('draw: a plot without axes gets its own, shown when the plot is', async () => {
  const {normalizeOp} = await import('./board-scene.mjs');
  const op = normalizeOp({op: 'put', block: {id: 'g', t: 'draw', items: [
    {id: 'p', k: 'plot', f: 'y = x²', x: [-3, 3], h: '抛物线', q: '平方'},
    {id: 'd', k: 'plot', p: [1, 3, 2, 4, 3, 3.5, 4, 6], h: '销量', q: '销量'}]}});
  const [axes, parabola, sales] = op.block.items;
  assert.equal(axes.k, 'axes');
  assert.deepEqual([axes.x, axes.y, axes.q], [[-3, 3], [0, 10], '平方']);
  assert.equal(parabola.f, 'y = x²');
  // Data points stay in the graph's own numbers, not the sheet's.
  assert.deepEqual(sales.p, [1, 3, 2, 4, 3, 3.5, 4, 6]);
});

test('gallery pictures keep their shape in level rows that fit the room', () => {
  const room = {height: 380, floor: 150, gap: 14, label: 56};
  const flat = rows => rows.flat();
  // Two wide shots, a tall one and a film still (Tianyi's 超梦 page, 11/20): two rows of two, order kept.
  const mewtwo = galleryLayout([4 / 3, 4 / 3, 7 / 11, 16 / 9], 710, {...room, budget: 583});
  assert.deepEqual(mewtwo.rows, [[0, 1], [2, 3]]);
  // Within the budget: every row at its own fill height or the cap, names included.
  const fills = [[4 / 3, 4 / 3], [7 / 11, 16 / 9]].map(row => (710 - 14 * (row.length - 1)) / row.reduce((sum, shape) => sum + shape, 0));
  assert.ok(fills.reduce((sum, fill) => sum + Math.min(mewtwo.height, fill), 0) + 2 * 56 <= 583 + 1);
  assert.ok(mewtwo.height >= 230, 'large pictures on a wide page');
  // No picture is made tiny to make another huge (a 6-picture page on a phone).
  const phone = galleryLayout([1.5, 2 / 3, 0.56, 2.34, 1, 0.75], 336, {height: 260, floor: 90, gap: 14, label: 44, budget: 440});
  assert.deepEqual(flat(phone.rows), [0, 1, 2, 3, 4, 5]);
  assert.ok(phone.rows.every(row => (336 - 14 * (row.length - 1)) / row.reduce((sum, at) => sum + [1.5, 2 / 3, 0.56, 2.34, 1, 0.75][at], 0) >= 90));
  // With room to spare a row stops at the cap rather than growing without end.
  assert.deepEqual(galleryLayout([0.7, 1.5], 1400, {...room}).height, 380);
  // Keep a pair together across the first caption update, provided both pictures fit.
  const pair = (width, label) => galleryLayout([1200 / 630, 1], width, {height: 260, floor: 110, gap: 14, label, budget: 528});
  for (const label of [22, 46]) {
    assert.deepEqual(pair(336, label).rows, [[0, 1]]);
    assert.deepEqual(pair(250, label).rows, [[0], [1]]);
  }
  // Before the width is known: two to a row.
  assert.deepEqual(galleryLayout([1, 1, 1], 0).rows, [[0, 1], [2]]);
  assert.deepEqual(galleryLayout([], 500).rows, []);
});

test('the things named on a page are listed in the order they are laid out, once each, six at most', () => {
  const scene = {blocks: [
    {id: 'p', t: 'photo', query: 'a harbour'},
    {id: 'g', t: 'list', look: 'gallery', items: [{id: 'a', h: '灯塔', img: 'x'}, {id: 'b', h: '码头'}, {id: 'c', h: ''}, {id: 'd', h: '灯塔'}]},
    {id: 's', t: 'steps', items: [{id: 'e', h: '先买票'}, {id: 'f', h: '一个很长很长很长很长很长很长很长很长很长很长的说明不算名字'}]},
    {id: 'n', t: 'sticky', text: '傍晚去'},
  ]};
  assert.deepEqual(namedThings(scene), ['灯塔', '码头', '先买票']);
  assert.deepEqual(namedThings({blocks: [{id: 'l', t: 'list', items: Array.from({length: 9}, (_, i) => ({id: 'i' + i, h: '第' + i + '样'}))}]}).length, 6);
  assert.deepEqual(namedThings(null), []);
});

test('an item with only a name takes the mark when V says the whole name, two characters included', () => {
  const scene = {blocks: [{id: 'g', t: 'list', look: 'gallery', items: [{id: 'a', h: '白灼虾', img: 'x'}, {id: 'b', h: '虾饺', img: 'y'}, {id: 'c', h: '叉烧', img: 'z'}]}]};
  const said = '先说白灼虾,清水一烫就很鲜。虾饺呢,皮薄。';
  const at = phrase => Array.from(said.slice(0, said.indexOf(phrase) + phrase.length)).length;
  assert.equal(spokenProgress(scene, said, at('先说白灼虾')).focus, 'g/a');
  assert.equal(spokenProgress(scene, said, at('虾饺')).focus, 'g/b');
  // Not yet said: still to come, and never by a single character of its name.
  assert.deepEqual(spokenProgress(scene, said, at('虾饺')).ahead, []);
  assert.equal(spokenProgress(scene, '虾仁很嫩,叉子别用。', 10).focus, '');
});

test('the title of a page can be written again without touching what is on it', () => {
  let scene = emptyScene();
  for (const op of [{op: 'scene', title: 'La vieille ville'}, {op: 'put', block: {id: 'a', t: 'list', items: [{id: 'a1', h: '老城'}]}}]) scene = applyOp(scene, normalizeOp(op));
  const renamed = applyOp(scene, normalizeOp({op: 'title', title: '老城'}));
  assert.equal(renamed.title, '老城');assert.equal(renamed.serial, scene.serial);assert.deepEqual(renamed.blocks, scene.blocks);assert.equal(renamed.rev, scene.rev + 1);
  assert.equal(applyOp(renamed, normalizeOp({op: 'title', title: '老城'})), renamed, 'the same title changes nothing');
  assert.equal(normalizeOp({op: 'title', title: ''}), null);
  assert.equal(applyOp(emptyScene(), normalizeOp({op: 'title', title: '老城'})).title, '', 'an empty page is not given a title this way');
});

// A model that reads the script it was handed says a phrase its own way now and then; the pictures' quotes were
// copied from the script (Doubao lessons with the script as the tool's result, 12/06).
const reworded = () => run({op: 'scene', title: '彩虹', lesson: true}, {op: 'put', block: {id: 'd', t: 'list', items: [
  {id: 'a', h: '阳光', q: '彩虹是阳光被雨滴'}, {id: 'b', h: '散开', q: '再散开来的白光看'}, {id: 'c', h: '颜色', q: '其实混着红橙黄绿'}]}});
const said = '彩虹是阳光被雨滴拐了个弯，又散开来的。白光看着白，其实混着红橙黄绿蓝紫。';

test('a quote said in other words takes the mark when the voice gets to it, not before and not never', () => {
  const scene = reworded(), at = words => Array.from(said).indexOf(words[0], said.indexOf(words));
  assert.equal(spokenProgress(scene, said, at('又散') + 2).focus, 'd/a');
  assert.deepEqual(spokenProgress(scene, said, at('又散') + 2).ahead, ['d/b', 'd/c']);
  assert.equal(spokenProgress(scene, said, at('又散') + 5).focus, 'd/b');
  assert.equal(spokenProgress(scene, said, Array.from(said).length).focus, 'd/c');
  // A caption still on its way: the cue said in other words is not put after it again, where it would be found first.
  const half = said.slice(0, said.indexOf('其实'));
  assert.ok(!withCuesToCome(scene, half).split('\n')[1].includes('再散开来的白光看'));
  assert.ok(withCuesToCome(scene, half).split('\n')[1].includes('其实混着红橙黄绿'));
  assert.equal(speaksOf(scene, '彩虹，阳光被雨滴拐了个弯'), true);
});

test('quotes said word for word follow the voice exactly as before, and unlike words take nothing', () => {
  const scene = reworded(), exact = '彩虹是阳光被雨滴拐了个弯，再散开来的白光看着白，其实混着红橙黄绿蓝紫。';
  assert.equal(spokenProgress(scene, exact, exact.indexOf('再散') + 4).focus, 'd/b');
  assert.equal(spokenProgress(scene, exact, exact.indexOf('再散') + 3).focus, 'd/a');
  assert.deepEqual(withCuesToCome(scene, exact).split('\n')[1].split('。'), ['彩虹是阳光被雨滴', '再散开来的白光看', '其实混着红橙黄绿']);
  // Other words altogether: nothing is found, the piece is not held back (as a miscopied quote always was).
  const other = '天空是蓝的，因为空气把蓝光散得到处都是。';
  assert.equal(spokenProgress(scene, other, Array.from(other).length).focus, '');
  assert.equal(speaksOf(scene, other), false);
});
