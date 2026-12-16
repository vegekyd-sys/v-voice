import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLessonStore, lessonKeyOk, normalizeLesson} from './lesson-store.mjs';
import {pageEdits, screenScene} from './lesson-scene.mjs';
import {chatRow, createLessonRoutes, lessonTurns, publicLesson} from './lesson-routes.mjs';

// An invented lesson (no real call or chat content).
const LESSON = {title: '影子是怎么来的', audience: '小朋友', minutes: 5, screens: [
  {id: 's1', title: '影子', say: ['手电筒一照，墙上就有一只小兔子。', '光被手挡住了，就有了影子。'], blocks: [
    {id: 'f', t: 'flow', nodes: [{id: 'a', label: '手电筒', icon: '🔦'}, {id: 'b', label: '小兔子', icon: '🐰'}], edges: [['a', 'b', '照']]},
    {id: 'n', t: 'sticky', text: '光被挡住 = 影子'}]},
  {id: 's2', title: '影子会变长', say: ['傍晚太阳低，影子就变长。'], blocks: [{id: 'l', t: 'list', items: [{id: 'a', h: '傍晚', d: '影子长'}]}]},
]};
const store = async () => createLessonStore({dir: await mkdtemp(join(tmpdir(), 'lessons-'))});

test('a lesson is checked by the board\'s own rules, and each piece hangs on the words of its script', async () => {
  const lessons = await store();
  const lesson = await lessons.create(LESSON);
  assert.equal(lesson.rev, 1);
  assert.equal(lesson.status, 'draft');
  assert.equal(lesson.screens[0].blocks[0].nodes[0].q.slice(0, 3), '手电筒');
  assert.throws(() => normalizeLesson({title: 'x', screens: [{id: 's1', title: 't', say: ['a'], blocks: [{id: 'b', t: 'nope'}]}]}), /不合格式/u);
  assert.throws(() => normalizeLesson({title: 'x', screens: [{id: 's1', title: 't', say: ['a'], blocks: [{id: 'b', t: 'sticky', text: '1'}, {id: 'b', t: 'sticky', text: '2'}]}]}), /重复/u);
});

test('edits are applied all or nothing, kept for undo, and publishing freezes the copy a class is taught from', async () => {
  const lessons = await store();
  const {id} = await lessons.create(LESSON);
  const edited = await lessons.patch(id, [{op: 'say', screen: 's2', say: ['太阳落山前，影子最长。']}, {op: 'field', screen: 's2', key: 'ask', value: '中午影子长还是短？'}]);
  assert.equal(edited.rev, 2);
  assert.equal(edited.screens[1].ask, '中午影子长还是短？');
  await assert.rejects(lessons.patch(id, [{op: 'say', screen: 's2', say: ['新的一句']}, {op: 'block.del', screen: 's2', id: 'nothing'}]), /没有区块/u);
  assert.equal((await lessons.read(id)).rev, 2);
  const published = await lessons.publish(id);
  assert.equal(published.publishedRev, 2);
  await lessons.patch(id, [{op: 'set', key: 'title', value: '影子的秘密'}]);
  assert.equal((await lessons.published(id)).title, '影子是怎么来的');
  const back = await lessons.undo(id);
  assert.equal(back.title, '影子是怎么来的');
  assert.equal(back.rev, 4);
});

test('a page edit is seen as the pieces that changed, not the anchors that moved', () => {
  const before = screenScene(normalizeLesson(LESSON).screens[0]);
  const after = structuredClone(before);
  after.blocks[0].nodes[0].q = '别的字';
  assert.deepEqual(pageEdits(before, after).edits, {});
  after.blocks[1] = {...after.blocks[1], text: '光被挡住就有影子'};
  after.blocks.push({id: 'x', t: 'sticky', text: '新加的'});
  assert.deepEqual(pageEdits(before, after).edits, {n: 'changed', x: 'new'});
});

test('the preview opens only with the lesson\'s key, and never shows the key or where its chat is', async () => {
  const lessons = await store();
  const lesson = await lessons.create(LESSON, {origin: {channel: 'feishu', to: 'oc_invented', sessionKey: 'agent:x:feishu:group:oc_invented'}});
  assert.equal(lessonKeyOk(lesson, lesson.token), true);
  assert.equal(lessonKeyOk(lesson, lesson.token.slice(1) + 'x'), false);
  const shown = publicLesson(lesson);
  assert.equal('token' in shown || 'origin' in shown, false);
  assert.equal(shown.chat, true);
  const routes = createLessonRoutes({store: lessons});
  const reply = () => { const res = {status: 0, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = String(body ?? ''); }}; return res; };
  const wrong = reply();
  assert.equal(await routes.handle({method: 'GET'}, wrong, {pathname: `/api/lesson/${lesson.id}`, url: new URL(`http://x/api/lesson/${lesson.id}?k=nope`)}), true);
  assert.equal(wrong.status, 404);
  const right = reply();
  await routes.handle({method: 'GET'}, right, {pathname: `/api/lesson/${lesson.id}`, url: new URL(`http://x/api/lesson/${lesson.id}?k=${lesson.token}`)});
  assert.equal(right.status, 200);
  assert.equal(JSON.parse(right.body).title, '影子是怎么来的');
  assert.equal(await routes.handle({method: 'GET'}, reply(), {pathname: '/api/status', url: new URL('http://x/api/status')}), false);
});

test('the side panel shows the chat as words, without the page\'s own label', () => {
  assert.deepEqual(chatRow({role: 'user', content: '小明: （来自课件预览页「影子」，课件 id a-1，第 2 版）第二屏换个例子', __openclaw: {senderName: '小明'}, timestamp: 1}), {role: 'user', text: '第二屏换个例子', at: 1, fromPage: true});
  assert.equal(chatRow({role: 'assistant', content: [{type: 'text', text: 'NO_REPLY'}]}), null);
  assert.equal(chatRow({role: 'tool', content: 'x'}), null);
});

test('the side panel shows only the turns about this lesson, since it was made', () => {
  const lesson = {id: 'shadow-1', title: '影子是怎么来的', createdAt: new Date(1_000_000_000).toISOString(), screens: [{title: '影子会变长'}]};
  const rows = [
    {role: 'user', text: '课件做好了吗', at: 1},
    {role: 'user', text: '明天的会几点', at: 1_000_000_100}, {role: 'assistant', text: '十点', at: 1_000_000_200},
    {role: 'user', text: '第二屏换个例子', at: 1_000_000_300, fromPage: true}, {role: 'assistant', text: '好，**换成**路灯', at: 1_000_000_400},
    {role: 'user', text: '影子会变长那屏再短一点', at: 1_000_000_500}, {role: 'assistant', text: '改好了', at: 1_000_000_600},
  ];
  assert.deepEqual(lessonTurns(rows, lesson).map(row => row.text), ['第二屏换个例子', '好，换成路灯', '影子会变长那屏再短一点', '改好了']);
});
