import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLessonStore, lessonKeyOk, normalizeLesson} from './lesson-store.mjs';
import {pageEdits, screenScene} from './lesson-scene.mjs';
import {createLessonRoutes, publicLesson} from './lesson-routes.mjs';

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

test('the preview says a line of a screen in V\'s voice, once, and nothing that is not in the lesson', async () => {
  const lessons = await store();
  const lesson = await lessons.create(LESSON, {});
  const said = [];
  const routes = createLessonRoutes({store: lessons, speech: async text => { said.push(text); return {audio: Buffer.from('mp3'), mime: 'audio/mpeg'}; }});
  const reply = () => ({status: 0, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = String(body ?? ''); }});
  const ask = async (s, l) => { const res = reply(); await routes.handle({method: 'GET'}, res, {pathname: `/api/lesson/${lesson.id}/speak`, url: new URL(`http://x/api/lesson/${lesson.id}/speak?s=${s}&l=${l}&k=${lesson.token}`)}); return res; };
  const first = lesson.screens[0];
  assert.equal((await ask(first.id, 0)).status, 200);
  assert.equal((await ask(first.id, 0)).status, 200);
  assert.deepEqual(said, [first.say[0]], 'said once, then kept');
  assert.equal((await ask(first.id, 99)).status, 404);
  assert.equal((await ask('nope', 0)).status, 404);
});

test('trial approval is browser, lesson and published revision specific; it never grants publish', async()=>{
  const {trial}=await import('./lesson-trial.mjs');
  const db=await store(), {id}=await db.create(LESSON);
  const v=await db.publish(id), gate=trial(db,id);
  await gate.enable();
  let cookie;
  await gate.handle({method:'POST',headers:{}},{setHeader(k,v){if(k==='Set-Cookie')cookie=v.split(';')[0]},writeHead(){},end(){}},'', '/voice', v);
  const req={headers:{cookie},method:'GET'};
  assert.ok(!await gate.allowed(req,v));
  const [row]=await gate.pending();
  await gate.pending(row.at);
  assert.ok(await gate.allowed(req,v));
  assert.ok(!await gate.allowed({headers:{}},v));
  assert.ok(!await trial(db,'other').allowed(req,v));
  const routes=createLessonRoutes({store:db,grantLessonVisitor(){}});
  const status=async(method,suffix)=>{
    const pathname='/api/lesson/'+id+suffix;
    let code;
    await routes.handle({...req,method},{writeHead(s){code=s},end(){}},{pathname:pathname.split('?')[0],url:new URL('https://test.invalid'+pathname)});
    return code;
  };
  assert.equal(await status('GET',''),200);
  assert.equal(await status('POST','/publish'),404);
  assert.equal(await status('GET','/image?q=other'),403);
  assert.equal(await gate.allowed(req,{...v,publishedAt:'changed'}),false);
  await db.unpublish(id);
  assert.equal(await status('GET',''),404);
});

test('explicit open trial takes no login and cannot publish or access a different edition',async()=>{
  const {trial}=await import('./lesson-trial.mjs');
  const db=await store(), {id}=await db.create(LESSON);
  const v=await db.publish(id), gate=trial(db,id);
  const req={headers:{},method:'GET'};
  assert.equal(await gate.allowed(req,v),false);
  await gate.enable({open:true});
  assert.equal(await gate.allowed(req,v),true);
  assert.equal(await gate.allowed(req,{...v,id:'other'}),false);
  assert.equal(await gate.allowed(req,{...v,publishedAt:'later'}),false);
  const routes=createLessonRoutes({store:db,grantLessonVisitor(){}});
  for(const [method,part,status] of [['GET','',200],['POST','/publish',404],['GET','/teach',403]]){
    const pathname='/api/lesson/'+id+part;
    let code;
    await routes.handle({...req,method},{writeHead(c){code=c},end(){}},{pathname,url:new URL('https://test.invalid'+pathname)});
    assert.equal(code,status);
  }
  await gate.enable();
  assert.equal(await gate.allowed(req,v),false);
});

test('publish pins the approved bytes even when the same image path changes in the draft',async()=>{
  const db=await store(), {id}=await db.create(LESSON);
  const save=word=>db.saveImage(id,'diagram',{bytes:Buffer.from(word),type:'image/png'});
  const file=await save('first');
  await db.replace(id,{...LESSON,images:{diagram:{file}}});
  const first=await db.publish(id,2);
  await save('second');
  await db.patch(id,[{op:'set',key:'title',value:'新版影子'}]);
  await assert.rejects(db.publish(id,2),{code:'LESSON_STALE'});
  const read=async edition=>(await db.readImage(id,'diagram',edition)).bytes.toString();
  assert.equal(await read(await db.published(id)),'first');
  assert.equal(await read(),'second');
  await db.publish(id,3);
  assert.equal(await read(await db.published(id)),'second');
  assert.equal(await read(first),'first');
  await db.unpublish(id);
  await save('third');
  await db.publish(id,3);
  assert.equal(await read(await db.published(id)),'second');
  assert.equal(await read(await db.edition(id,2)),'first');
});

test('voice only resolves unique published editions, never empty subtitles or drafts',async()=>{
  const {resolvePublishedLesson}=await import('./lesson-store.mjs');
  const db=await store(),{id}=await db.create(LESSON);
  const find=q=>resolvePublishedLesson(db,q);
  assert.equal(await find(LESSON.title),null);
  await db.publish(id);
  assert.equal(await find('火星探测'),null);
  const match=await find('现在我们开始上影子是怎么来的这一课');
  assert.equal(match.id,id);
  assert.ok(!('token' in match));
  const other=await db.create(LESSON,{id:'other-copy'});
  await db.publish(other.id);
  assert.equal(await find(LESSON.title),null);
  await db.unpublish(id);
  assert.equal((await find(LESSON.title)).id,other.id);
});
