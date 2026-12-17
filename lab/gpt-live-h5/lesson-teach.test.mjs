import test from 'node:test';
import assert from 'node:assert/strict';
import {createTeachService, coveredLines} from './lesson-teach.mjs';
import {normalizeLesson} from './lesson-store.mjs';

// An invented lesson: two screens, no real call or chat content.
const LESSON = normalizeLesson({title: '影子是怎么来的', audience: '小朋友', minutes: 5, screens: [
  {id: 's1', title: '影子', say: ['手电筒一照，墙上就有一只小兔子。', '光被手挡住了，就有了影子。'], blocks: [
    {id: 'f', t: 'flow', nodes: [{id: 'a', label: '手电筒', icon: '🔦'}, {id: 'b', label: '小兔子', icon: '🐰'}], edges: [['a', 'b', '照']]},
    {id: 'n', t: 'sticky', text: '光被挡住 = 影子'}]},
  {id: 's2', title: '影子会变长', say: ['傍晚太阳低，影子就变长。', '太阳越高，影子越短。'], blocks: [
    {id: 'l', t: 'list', items: [{id: 'a', h: '傍晚', d: '影子长'}]},
    {id: 'n', t: 'sticky', text: '太阳低，影子长'}]},
]});
LESSON.id = 'shadows';

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

const say = (text, extra = {}) => ({type: 'transcript', role: 'assistant', text, final: false, ...extra});
const done = (status = 'completed') => ({type: 'response.done', status});
const play = speaking => ({type: 'playback.state', speaking});
const user = (text, extra = {}) => ({type: 'transcript', role: 'user', text, final: true, ...extra});

test('coveredLines follows what the voice actually said, tolerating paraphrase', () => {
  const lines = ['手电筒一照，墙上就有一只小兔子。', '光被手挡住了，就有了影子。'];
  assert.equal(coveredLines(lines, '手电筒一照，墙上就有一只小兔子。'), 1);
  assert.equal(coveredLines(lines, '手电筒照一下，墙上就出现一只小兔子。光被手挡住了，就有了影子。'), 2);
  assert.equal(coveredLines(lines, '完全无关的话'), 0);
});

test('a line left out by the voice does not hold the rest of the page dark', () => {
  const lines = ['十二，你最喜欢的宝可梦是谁？', '我们今天先来看皮卡丘一家。', '小小的皮丘，长大以后变成了皮卡丘。'];
  assert.equal(coveredLines(lines, '我们今天先来看看皮卡丘一家。'), 2);
  assert.equal(coveredLines(lines, '今天来看皮卡丘一家。小小的皮丘长大以后，变成了皮卡丘。'), 3);
});

test('as a goal on the call, V takes the lesson itself on the call\'s own board: pages go up and turn on its tools', async () => {
  const lesson = structuredClone(LESSON);
  lesson.screens[0].ask = '影子是怎么来的呀？';
  lesson.screens[0].answer = '光被挡住了';
  const calls = [], pages = [];
  const teach = createTeachService({listenMs: 30, settleMs: 20});
  teach.open('g1', lesson);
  teach.attach('g1', {narrate: p => calls.push({...p, type: 'narrate'}), speak: text => calls.push({type: 'speak', text}), stop: () => calls.push({type: 'stop'}), forward: () => calls.push({type: 'forward'}), page: (ops, holdMs) => pages.push({title: ops[0].title, holdMs})});
  const goal = teach.goalOf('g1');
  assert.deepEqual(goal.tools.map(tool => tool.name), ['lesson_next', 'lesson_ask', 'lesson_continue', 'lesson_goto', 'lesson_end']);
  assert.deepEqual(goal.drops, ['play_lesson'], 'the call keeps its own ways of answering and drawing');
  teach.voiceEvent('g1', {type: 'ready'});
  assert.equal(calls.length, 1, 'the lesson only says where to begin');
  assert.match(calls[0].note, /刚才的对话/);
  assert.equal(goal.speechRate(), -8);
  teach.voiceEvent('g1', say('咱们来上一堂光影课吧。'));
  assert.equal(teach.state('g1').reveal, 0, 'a greeting is not a script line');
  assert.deepEqual(pages.map(page => page.title), ['影子'], 'the first screen goes up as a page of the call\'s board');
  assert.ok(pages[0].holdMs > 8000);
  assert.equal(teach.state('g1').listen, false, 'the microphone is closed while V explains');
  assert.match(goal.state(), /这一屏的讲稿：\n1\. 手电筒一照/u);
  teach.voiceEvent('g1', play(true));
  teach.voiceEvent('g1', say('手电筒一照，墙上就有一只小兔子。'));
  assert.equal(teach.state('g1').reveal, 1);
  assert.match(goal.state(), /已经讲到第 1 句，从第 2 句接着讲/u);
  teach.voiceEvent('g1', user('还能变出别的手影吗？'));
  assert.equal(teach.state('g1').phase, 'talking', 'V answers as on any call');
  assert.equal(teach.state('g1').listen, true);
  assert.equal(goal.speechRate(), 0);
  assert.match(goal.state(), /课件暂停/u);
  assert.doesNotMatch(goal.state(), /课件以外|lesson_continue|lesson_next|lesson_ask|影子是怎么来的呀/u);
  teach.voiceEvent('g1', {type: 'response.done', status: 'completed'});
  teach.voiceEvent('g1', play(false));
  const back = await goal.call('lesson_continue', {});
  assert.equal(goal.speechRate(), -8);
  assert.deepEqual(back.remaining, ['光被手挡住了，就有了影子。']);
  assert.deepEqual(pages.map(page => page.title), ['影子', '影子'], 'the board turns back to the lesson\'s screen');
  assert.equal(teach.state('g1').listen, false);
  teach.voiceEvent('g1', say('光被手挡住了，就有了影子。'));
  assert.match(goal.state(), /讲稿已经讲完了/u);
  const asked = await goal.call('lesson_ask', {});
  assert.equal(asked.ok, true);
  assert.equal(asked.ignored, true, 'V has asked: nothing more to say on the tool\'s return');
  assert.equal(teach.state('g1').listen, true, 'V asked: the microphone opens');
  teach.voiceEvent('g1', play(false));
  await tick(60);
  assert.equal(calls.at(-1).kind, 'quiet', 'no answer: V is told once, after a while');
  teach.voiceEvent('g1', play(true));
  let turned = false;
  const next = goal.call('lesson_next', {}).then(result => { turned = true; return result; });
  await tick(10);
  assert.equal(turned, false, 'the page turns when the voice has played out');
  teach.voiceEvent('g1', play(false));
  const brief = await next;
  assert.equal(brief.screen, 2);
  assert.equal(pages.at(-1).title, '影子会变长');
  assert.ok(!calls.some(call => call.type === 'stop'), 'V\'s own turn is never stopped by the page it asked for');
  const early = await goal.call('lesson_next', {});
  assert.equal(early.ok, false, 'a screen not yet said is not turned past');
  assert.equal(teach.state('g1').screenIndex, 1);
  teach.voiceEvent('g1', {type: 'response.done', status: 'completed'});
  teach.voiceEvent('g1', say('傍晚太阳低，影子就变长。'));
  teach.voiceEvent('g1', play(true));
  const held = goal.call('lesson_next', {});
  assert.equal((await goal.call('lesson_next', {})).ignored, true, 'one page turn at a time');
  teach.voiceEvent('g1', user('等一下'));
  teach.voiceEvent('g1', play(false));
  const stayed = await held;
  assert.equal(stayed.ok, false, 'the caller cut in: the page stays');
  assert.equal(stayed.ignored, true, 'and V, who answers the caller anyway, is not set to speak twice');
  // Back from the talk with a line of the screen unsaid: that line first, then the end.
  assert.deepEqual((await goal.call('lesson_next', {})).remaining, ['太阳越高，影子越短。']);
  teach.voiceEvent('g1', say('太阳越高，影子越短。'));
  assert.equal((await goal.call('lesson_next', {})).done, true);
  teach.setMode('g1', 'silent');
  // 「我来讲」: words reach V only through a microphone opened to it, as a turn like any (nothing kept or forwarded).
  assert.equal(goal.ownsTurn(), false);
  assert.equal(teach.state('g1').listen, false);
  const before = calls.length;
  teach.voiceEvent('g1', user('影子为什么是黑的？'));
  await tick(20);
  assert.equal(calls.length, before);
  assert.equal((await goal.call('lesson_end', {})).end, true);
  teach.close('g1');
});

test('a screen put up and then left unsaid (the round that was to say it failed) is taught after a while', async () => {
  const calls = [];
  const teach = createTeachService({settleMs: 10, silenceMs: 30});
  teach.open('s1', LESSON);
  teach.attach('s1', {narrate: p => calls.push(p), page: () => {}, stop: () => {}});
  teach.voiceEvent('s1', {type: 'ready'});
  await tick(60);
  assert.equal(calls.length, 2);
  assert.match(calls[1].note, /第 1 屏「影子」已经在画板上了，还没开始讲/u);
  // Said, or someone speaking: no reminder.
  teach.goto('s1', 1);
  teach.voiceEvent('s1', say('傍晚太阳低，影子就变长。'));
  await tick(60);
  assert.equal(calls.filter(call => /还没开始讲/u.test(call.note ?? '')).length, 1);
  teach.close('s1');
});

test('「我来讲」: the teacher clicks through the lesson like slides, V knows where it is, and switching keeps the place', async () => {
  const calls = [], pages = [];
  const teach = createTeachService({settleMs: 10, silenceMs: 30});
  teach.open('t1', LESSON);
  teach.attach('t1', {narrate: p => calls.push({type: 'narrate', ...p}), stop: () => calls.push({type: 'stop'}), page: ops => pages.push(ops[0])});
  teach.setMode('t1', 'silent');
  teach.voiceEvent('t1', {type: 'ready'});
  assert.equal(pages.length, 1, 'the first screen goes up, and nothing is said');
  assert.equal(calls.filter(call => call.type === 'narrate').length, 0);
  assert.equal(teach.goalOf('t1').speechRate(), 0);
  assert.equal(teach.state('t1').listen, false, 'the microphone starts closed');
  assert.equal(teach.step('t1', 1).shown, 1);
  assert.equal(teach.step('t1', 1).shown, 2);
  let state = teach.step('t1', 1);
  assert.equal(state.screenIndex, 1, 'past the last line: the next screen');
  assert.equal(state.shown, 0);
  assert.equal(pages.length, 2);
  state = teach.step('t1', -1);
  assert.deepEqual([state.screenIndex, state.shown], [0, 2], 'back: the screen before, all shown');
  teach.step('t1', 1); teach.step('t1', 1);
  assert.match(teach.goalOf('t1').state(), /「我来讲」[\s\S]*第 1 句/u, 'V is told where the teacher is');
  const presented = teach.state('t1').presented;
  teach.step('t1', 1, {restore: true});
  assert.equal(teach.state('t1').shown, 1, 'a click on something V drew puts the page back, no step');
  assert.equal(pages.length, 5);
  assert.equal(teach.state('t1').presented, presented + 1, 'and the page knows to fetch it');
  // V answers the teacher and stops: no lesson question, no taking the lesson back.
  assert.equal((await teach.goalOf('t1').call('lesson_ask', {})).ignored, true);
  assert.equal((await teach.goalOf('t1').call('lesson_continue', {})).ignored, true);
  assert.equal(teach.state('t1').phase, 'silent');
  assert.match(teach.goalOf('t1').state(), /不要问课件里的问题/u);
  // To 「V 来讲」: V goes on from the teacher's line.
  teach.setMode('t1', 'explain');
  assert.match(calls.at(-1).note, /前 1 句老师已经讲过了，从第 2 句接着讲/u);
  assert.match(teach.goalOf('t1').state(), /已经讲到第 1 句/u);
  // And back: V stops, the page keeps the line it had.
  teach.setMode('t1', 'silent');
  assert.equal(calls.at(-1).type, 'stop');
  assert.equal(teach.state('t1').shown, 1);
  teach.close('t1');
});

test('V cut off mid-screen: the lesson goes on from the lines heard, and the page is put back with them lit', async () => {
  const teach = createTeachService({settleMs: 10, silenceMs: 1000});
  teach.open('c1', LESSON);
  teach.attach('c1', {narrate: () => {}, stop: () => {}, page: () => {}});
  teach.voiceEvent('c1', {type: 'ready'});
  // V's text runs ahead of its voice: the whole screen is written, only the first line has been heard.
  teach.voiceEvent('c1', say('手电筒一照，墙上就有一只小兔子。光被手挡住了，就有了影子。'));
  assert.equal(teach.state('c1').reveal, 2);
  teach.voiceEvent('c1', user('小兔子是真的吗？'));
  teach.voiceEvent('c1', {type: 'response.done', status: 'completed'});
  // The cut voice is gone: the page goes back once V's answer has been heard, not at once.
  teach.voiceEvent('c1', play(true));
  let back = null;
  const going = teach.goalOf('c1').call('lesson_continue', {}).then(result => { back = result; });
  teach.voiceEvent('c1', {type: 'speech.cut', said: '手电筒一照，墙上就有一只小兔子。光'});
  teach.voiceEvent('c1', play(false));
  await tick(30);
  assert.equal(back, null, 'the answer has not been heard yet');
  teach.voiceEvent('c1', play(true)); teach.voiceEvent('c1', play(false));
  await going;
  assert.deepEqual(back.remaining, ['光被手挡住了，就有了影子。']);
  assert.equal(teach.state('c1').shown, 1, 'the line heard before the talk is lit on the page put back');
  teach.close('c1');
});

test('back from a talk, a screen not finished is finished before the next one, unless the next was asked for', async () => {
  const teach = createTeachService({settleMs: 10, silenceMs: 1000});
  teach.open('k1', LESSON);
  teach.attach('k1', {narrate: () => {}, stop: () => {}, page: () => {}});
  teach.voiceEvent('k1', {type: 'ready'});
  teach.voiceEvent('k1', say('手电筒一照，墙上就有一只小兔子。光被手挡住了，就有了影子。'));
  teach.voiceEvent('k1', {type: 'speech.cut', said: '手电筒一照，墙上就有一只小兔子。'});
  teach.voiceEvent('k1', user('小兔子是真的吗？'));
  // (V's answer in the talk uses the screen's own words: it is not the screen being said.)
  teach.voiceEvent('k1', {type: 'response.done', status: 'completed'});
  teach.voiceEvent('k1', say('不是真兔子哦，光被手挡住了，就有了影子。'));
  teach.voiceEvent('k1', user('好，接着讲吧'));
  const back = await teach.goalOf('k1').call('lesson_next', {});
  assert.deepEqual(back.remaining, ['光被手挡住了，就有了影子。'], 'the rest of the screen, not the next one');
  assert.equal(teach.state('k1').screenIndex, 0);
  teach.voiceEvent('k1', {type: 'speech.cut', said: ''});
  teach.voiceEvent('k1', user('讲下一页吧'));
  await teach.goalOf('k1').call('lesson_continue', {});
  teach.voiceEvent('k1', user('下一页'));
  assert.equal((await teach.goalOf('k1').call('lesson_next', {})).screen, 2);
  teach.close('k1');
});

test('a lesson step V asked for is dropped when who teaches changes while it waits for V\'s voice', async () => {
  const lesson = structuredClone(LESSON);
  lesson.screens[0].ask = '影子是怎么来的呀？';
  const teach = createTeachService({settleMs: 10, silenceMs: 1000});
  teach.open('w1', lesson);
  teach.attach('w1', {narrate: () => {}, stop: () => {}, page: () => {}});
  teach.voiceEvent('w1', {type: 'ready'});
  teach.voiceEvent('w1', say('手电筒一照，墙上就有一只小兔子。光被手挡住了，就有了影子。影子是怎么来的呀？'));
  teach.voiceEvent('w1', play(true));
  const asked = teach.goalOf('w1').call('lesson_ask', {});
  teach.setMode('w1', 'silent');
  teach.voiceEvent('w1', play(false));
  assert.equal((await asked).ignored, true);
  assert.equal(teach.state('w1').phase, 'silent');
  teach.close('w1');
});

test('interrupt after five audible lines: light those five and resume on line six, not a new page', async t => {
  const lesson = structuredClone(LESSON);
  const lines = ['打开手电筒。','把手举起来。','墙上有只小兔子。','试着移动手指。','兔子的耳朵动了。','现在把灯关掉吧。'];
  lesson.screens[0].say = lines;
  const teach = createTeachService({settleMs: 5});
  teach.open('cut', lesson);
  t.after(() => teach.close('cut'));
  teach.attach('cut', {narrate() {}, stop() {}, page() {}});
  teach.voiceEvent('cut', {type: 'ready'});
  teach.voiceEvent('cut', say(lines.join('')));
  teach.voiceEvent('cut', user('为什么会动？'));
  teach.voiceEvent('cut', {type: 'speech.cut', said: lines.slice(0, 5).join('')});
  teach.voiceEvent('cut', done());
  teach.voiceEvent('cut', say('因为你移动了手指。'));
  teach.voiceEvent('cut', user('你刚才说什么？'));
  teach.voiceEvent('cut', {type:'speech.cut', said:'因为你'});
  teach.voiceEvent('cut', user('接着讲吧。'));
  const back = await teach.goalOf('cut').call('lesson_continue', {});
  assert.deepEqual(back.remaining, lines.slice(5));
  assert.equal(teach.state('cut').shown, 5);
  assert.equal(teach.state('cut').screenIndex, 0);
});

test('an interruption keeps page context without assigning the quiz to every follow-up', async () => {
  const lesson = structuredClone(LESSON);
  lesson.screens[0].ask = '手影是怎么形成的？';
  lesson.screens[0].answer = '挡住了光';
  const teach = createTeachService({settleMs: 1});
  teach.open('aside', lesson);
  teach.attach('aside', {narrate() {}, page() {}});
  const goal = teach.goalOf('aside');
  assert.equal(goal.preparedSlides, true);
  const send = event => teach.voiceEvent('aside', event);
  send({type:'ready'});
  assert.doesNotMatch(goal.state({incoming:true}), /手影是怎么形成的|lesson_ask|lesson_next/u);
  assert.match(goal.state(), /手影是怎么形成的/u, 'previewing a partial cannot change actual progress');
  send(say(lesson.screens[0].say.join('')));
  await goal.call('lesson_ask', {});
  send(user('月亮和太阳哪个离地球近？'));
  assert.match(goal.state(), /上轮互动题：手影/u);
  send(user('他还在想。'));
  assert.match(goal.state(), /自由对话/u);
  assert.doesNotMatch(goal.state(), /手电筒|挡住了光/u);
  assert.doesNotMatch(goal.state(), /互动题：|手影是怎么形成的|lesson_next|lesson_continue|lesson_ask|聊课件以外/u);
  teach.close('aside');
});

test('chat handoff supplies only the current screen and the correct page action', () => {
  for (const ask of ['', '影子是怎么来的？']) {
    const teach=createTeachService(), lesson=structuredClone(LESSON);
    lesson.screens[0].ask=ask;
    teach.open('handoff',lesson);
    let opening;
    teach.attach('handoff',{narrate:p=>{opening=p.leadIn;},page(){}});
    teach.voiceEvent('handoff',{type:'ready',fromChat:true});
    assert.ok(opening.current());
    assert.doesNotMatch(opening.note,/手电筒/);
    const {valid,...prepared}=opening.prepared();
    assert.ok(valid());
    assert.deepEqual(prepared,{text:[...lesson.screens[0].say,ask].filter(Boolean).join('\n'),after:ask?'lesson_ask':'lesson_next'});
    teach.voiceEvent('handoff',user('等一下'));
    assert.equal(opening.current(),false);
  }
});

test('switching back reads the next unpublished-to-the-listener line, never the stage directions', () => {
  const teach=createTeachService(), calls=[];
  teach.open('mode',LESSON);
  teach.attach('mode',{narrate:p=>calls.push(p),page(){},stop(){}});
  teach.voiceEvent('mode',{type:'ready'});
  assert.ok(calls[0].leadIn.current());
  teach.setMode('mode','silent');
  assert.equal(calls[0].leadIn.current(),false);
  teach.step('mode',1);
  teach.setMode('mode','explain');
  const goal=teach.goalOf('mode'), speech=goal.preparedTurn();
  assert.equal(speech.text,LESSON.screens[0].say[1]);
  assert.equal(speech.after,'lesson_next');
  teach.voiceEvent('mode',user('为什么？'));
  assert.equal(speech.valid(),false);
  assert.equal(goal.preparedTurn(),null);
});
