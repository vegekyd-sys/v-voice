import test from 'node:test';
import assert from 'node:assert/strict';
import {createTeachService, coveredLines, parseRewrite, rewriteMessages} from './lesson-teach.mjs';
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

/** A stand-in for the fast rewriter: yields a page, or answers the question judge. */
function fakeComplete({page = null, judgeYes = true, kind = null, onCall = () => {}} = {}) {
  return async function* complete({messages}) {
    onCall(messages);
    const system = String(messages?.[0]?.content ?? '');
    if (system.includes('是不是在向 V')) { yield judgeYes ? '是' : '否'; return; }
    if (system.includes('只输出一个词')) { yield typeof kind === 'function' ? kind(String(messages.at(-1)?.content ?? '')) : kind ?? '回答'; return; }
    yield JSON.stringify(page ?? {title: '影子', say: ['因为傍晚太阳斜斜地照，挡住了更多的光。', '所以影子变得长长的。', '我们接着看。'], blocks: [
      {id: 'n', t: 'sticky', text: '太阳越斜，影子越长', tone: 'sky'},
    ]});
  };
}

function harness({complete = fakeComplete(), screenPauseMs = 0} = {}) {
  const log = [];
  const teach = createTeachService({complete, log: line => log.push(line), screenPauseMs, now: () => Date.now()});
  const calls = [];
  teach.open('v1', LESSON);
  teach.attach('v1', {
    narrate: payload => calls.push({...payload, type: 'narrate'}),
    speak: (text, meta) => calls.push({...meta, type: 'speak', text}),
    stop: () => calls.push({type: 'stop'}),
  });
  return {teach, calls, log};
}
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

test('parseRewrite accepts a valid page and rejects a broken one', () => {
  const screen = parseRewrite(JSON.stringify({title: '影子', say: ['太阳斜斜地照，光被挡得更多。', '影子就变长了。'], blocks: [{id: 'n', t: 'sticky', text: '太阳斜，影子长'}]}), LESSON.screens[0], 0);
  assert.equal(screen.id, 's1');
  assert.equal(screen.say.length, 2);
  assert.ok(screen.blocks[0].q);
  assert.equal(parseRewrite('没有 JSON', LESSON.screens[0], 0), null);
  assert.equal(parseRewrite('{"say":[],"blocks":[]}', LESSON.screens[0], 0), null);
  assert.match(rewriteMessages({lesson: LESSON, screen: LESSON.screens[0], question: '为什么'})[1].content, /为什么/u);
});

test('a screen is narrated, followed by what is said, and the next screen starts when it is done', async () => {
  const {teach, calls} = harness();
  teach.voiceEvent('v1', {type: 'ready'});
  assert.equal(calls.at(-1).type, 'narrate');
  assert.equal(calls.at(-1).kind, 'screen');
  assert.equal(calls.at(-1).index, 0);
  assert.match(calls.at(-1).note, /手电筒一照/u);
  assert.equal(teach.state('v1').phase, 'narrating');
  teach.voiceEvent('v1', play(true));
  teach.voiceEvent('v1', say('手电筒一照，墙上就有一只小兔子。'));
  assert.equal(teach.state('v1').reveal, 1);
  teach.voiceEvent('v1', say('手电筒一照，墙上就有一只小兔子。光被手挡住了，就有了影子。'));
  assert.equal(teach.state('v1').reveal, 2);
  teach.voiceEvent('v1', done());
  assert.equal(teach.state('v1').screenIndex, 0, 'still playing: the next screen waits');
  teach.voiceEvent('v1', play(false));
  await tick();
  assert.equal(teach.state('v1').screenIndex, 1);
  assert.equal(calls.filter(call => call.type === 'narrate').length, 2);
  assert.equal(teach.state('v1').phase, 'narrating');
});

test('a question stops the narration, rewrites this screen in place, says it, waits there, and goes on when told to', async () => {
  const {teach, calls, log} = harness();
  teach.voiceEvent('v1', {type: 'ready'});
  teach.voiceEvent('v1', play(true));
  teach.voiceEvent('v1', say('手电筒一照，墙上就有一只小兔子。'));
  teach.voiceEvent('v1', user('为什么傍晚影子会变长？'));
  assert.equal(calls.at(-1).type, 'stop');
  assert.equal(teach.state('v1').phase, 'rewriting');
  await tick(20);
  const state = teach.state('v1');
  assert.equal(state.phase, 'answering');
  assert.equal(state.screenIndex, 0, 'never another screen');
  assert.match(state.screen.say.join(''), /太阳斜斜地照/u);
  assert.ok(Object.keys(state.edits ?? {}).length > 0, 'the changed pieces are marked');
  const spoken = calls.find(call => call.type === 'speak');
  assert.match(spoken.text, /太阳斜斜地照/u);
  const changed = log.find(item => item.type === 'teach.page-changed');
  assert.ok(changed && Number.isFinite(changed.ms), 'the time from question to page change is logged');
  // The rewritten page is said, and reaches its marks as it is said.
  teach.voiceEvent('v1', play(true));
  teach.voiceEvent('v1', say('因为傍晚太阳斜斜地照，挡住了更多的光。所以影子变得长长的。'));
  assert.ok(teach.state('v1').reveal >= 2);
  teach.voiceEvent('v1', done());
  teach.voiceEvent('v1', play(false));
  await tick();
  const waiting = teach.state('v1');
  assert.equal(waiting.phase, 'paused', 'V waits on the answer page, as on a call');
  assert.match(waiting.screen.say.join(''), /太阳斜斜地照/u, 'the answer stays up');
  assert.equal(calls.filter(call => call.type === 'narrate').length, 1, 'the lesson does not go on by itself');
  teach.voiceEvent('v1', user('好的，继续吧'));
  await tick();
  const back = teach.state('v1');
  assert.equal(back.edits, null, 'the original screen is back');
  assert.match(back.screen.say.join(''), /手电筒一照/u);
  const resume = calls.filter(call => call.type === 'narrate').at(-1);
  assert.equal(resume.kind, 'resume');
  assert.equal(resume.from, 1, 'goes on from the line it was interrupted at');
  assert.match(resume.note, /光被手挡住了/u);
});

test('silent mode stops the voice, ignores the teacher talking, and still answers a question', async () => {
  const {teach, calls} = harness({complete: fakeComplete({judgeYes: false})});
  teach.voiceEvent('v1', {type: 'ready'});
  teach.setMode('v1', 'silent');
  assert.equal(teach.state('v1').phase, 'silent');
  teach.voiceEvent('v1', user('我们接着看下一页的内容。'));
  await tick(20);
  assert.equal(teach.state('v1').phase, 'silent', 'a line that was not a question does not wake V');
  teach.voiceEvent('v1', user('影子为什么是黑的？', {typed: true}));
  await tick(20);
  assert.equal(teach.state('v1').phase, 'answering', 'a typed question is answered');
  assert.ok(calls.some(call => call.type === 'speak'));
  teach.voiceEvent('v1', done());
  teach.voiceEvent('v1', play(false));
  await tick();
  assert.equal(teach.state('v1').phase, 'silent', 'after answering it stays quiet');
  assert.ok(teach.state('v1').edits, 'the answer stays on the page for the teacher');
  teach.setMode('v1', 'explain');
  assert.equal(teach.state('v1').edits, null);
  assert.equal(calls.filter(call => call.type === 'narrate').at(-1).type, 'narrate');
  assert.equal(calls.filter(call => call.type === 'narrate').at(-1).index, 0);
});

test('going to a screen and the end of the lesson', async () => {
  const {teach, calls} = harness();
  teach.voiceEvent('v1', {type: 'ready'});
  teach.goto('v1', 1);
  assert.equal(teach.state('v1').screenIndex, 1);
  assert.equal(calls.filter(call => call.type === 'narrate').at(-1).index, 1);
  teach.voiceEvent('v1', play(true));
  teach.voiceEvent('v1', say('傍晚太阳低，影子就变长。太阳越高，影子越短。'));
  teach.voiceEvent('v1', done());
  teach.voiceEvent('v1', play(false));
  await tick();
  assert.equal(teach.state('v1').phase, 'done');
});

test('a failing rewriter falls back to V answering in its own words, then goes on when told to', async () => {
  const broken = async function* () { yield '这不是一页课件'; };
  const {teach, calls, log} = harness({complete: broken});
  teach.voiceEvent('v1', {type: 'ready'});
  teach.voiceEvent('v1', user('为什么影子会变长？'));
  await tick(60);
  assert.ok(log.some(item => item.type === 'teach.rewrite-invalid'));
  const fallback = calls.filter(call => call.type === 'narrate').at(-1);
  assert.match(fallback.note, /为什么影子会变长/u);
  assert.equal(teach.state('v1').phase, 'answering');
  teach.voiceEvent('v1', done());
  teach.voiceEvent('v1', play(false));
  await tick();
  assert.equal(teach.state('v1').edits, null);
  assert.equal(teach.state('v1').phase, 'paused');
  assert.equal(teach.resume('v1').phase, 'narrating', 'the page\'s 继续 button');
});

test('a screen with a question for the child: V asks, waits, replies to the answer, then moves on', async () => {
  const lesson = structuredClone(LESSON);
  lesson.screens[0].ask = '影子是怎么来的呀？';
  lesson.screens[0].answer = '光被挡住了';
  const calls = [];
  const teach = createTeachService({complete: fakeComplete(), screenPauseMs: 0, listenMs: 60000});
  teach.open('v2', lesson);
  teach.attach('v2', {narrate: p => calls.push({...p, type: 'narrate'}), speak: () => {}, stop: () => calls.push({type: 'stop'})});
  teach.voiceEvent('v2', {type: 'ready'});
  teach.voiceEvent('v2', say('手电筒一照，墙上就有一只小兔子。光被手挡住了，就有了影子。'));
  teach.voiceEvent('v2', done());
  teach.voiceEvent('v2', play(false));
  assert.equal(teach.state('v2').phase, 'prompting');
  assert.equal(teach.state('v2').prompt, '影子是怎么来的呀？');
  assert.equal(calls.at(-1).kind, 'prompt');
  teach.voiceEvent('v2', say('十二，影子是怎么来的呀？', {final: true}));
  teach.voiceEvent('v2', done());
  teach.voiceEvent('v2', play(false));
  assert.equal(teach.state('v2').phase, 'listening');
  teach.voiceEvent('v2', user('因为光被挡住了'));
  await tick(10);
  assert.equal(teach.state('v2').phase, 'replying');
  assert.equal(calls.at(-1).kind, 'reply');
  assert.match(calls.at(-1).note, /因为光被挡住了/u);
  assert.match(calls.at(-1).note, /参考答案：光被挡住了/u);
  teach.voiceEvent('v2', say('对啦，光被挡住就有影子。我们接着看。', {final: true}));
  teach.voiceEvent('v2', done());
  teach.voiceEvent('v2', play(false));
  await tick(10);
  assert.equal(teach.state('v2').screenIndex, 1);
  assert.equal(teach.state('v2').phase, 'narrating');
  teach.close('v2');
});

test('no answer within the wait: V gives the answer kindly and the lesson goes on', async () => {
  const lesson = structuredClone(LESSON);
  lesson.screens[0].ask = '影子是怎么来的呀？';
  const calls = [];
  const teach = createTeachService({complete: fakeComplete(), screenPauseMs: 0, listenMs: 30});
  teach.open('v3', lesson);
  teach.attach('v3', {narrate: p => calls.push({...p, type: 'narrate'}), speak: () => {}, stop: () => {}});
  teach.voiceEvent('v3', {type: 'ready'});
  teach.voiceEvent('v3', done()); teach.voiceEvent('v3', play(false));
  teach.voiceEvent('v3', done()); teach.voiceEvent('v3', play(false));
  assert.equal(teach.state('v3').phase, 'listening');
  await tick(60);
  assert.equal(teach.state('v3').phase, 'replying');
  assert.match(calls.at(-1).note, /没有回答/u);
  teach.close('v3');
});

test('a question heard as two voice finals is rewritten once, as one question', async () => {
  const asked = [];
  const complete = fakeComplete({onCall: messages => { const user = String(messages.at(-1)?.content ?? ''); if (user.includes('question')) asked.push(JSON.parse(user).question); }});
  const {teach} = harness({complete});
  teach.voiceEvent('v1', {type: 'ready'});
  teach.voiceEvent('v1', say('手电筒一照'));
  teach.voiceEvent('v1', user('小V，'));
  teach.voiceEvent('v1', user('影子为什么会变长呀？'));
  await tick(20);
  assert.equal(teach.state('v1').phase, 'answering');
  assert.equal(teach.state('v1').question, '小V， 影子为什么会变长呀？');
  assert.ok(asked.length >= 1 && asked.at(-1) === '小V， 影子为什么会变长呀？', JSON.stringify(asked));
  teach.close('v1');
});

test('a line left out by the voice does not hold the rest of the page dark', () => {
  const lines = ['十二，你最喜欢的宝可梦是谁？', '我们今天先来看皮卡丘一家。', '小小的皮丘，长大以后变成了皮卡丘。'];
  assert.equal(coveredLines(lines, '我们今天先来看看皮卡丘一家。'), 2);
  assert.equal(coveredLines(lines, '今天来看皮卡丘一家。小小的皮丘长大以后，变成了皮卡丘。'), 3);
});

test('while V waits for an answer, a wish for something else rewrites the page instead of being taken for the answer', async () => {
  const lesson = structuredClone(LESSON);
  lesson.screens[0].ask = '影子是怎么来的呀？';
  const calls = [], asked = [];
  const complete = fakeComplete({kind: content => content.includes('蝴蝶') ? '要求' : '回答', onCall: messages => { const last = String(messages.at(-1)?.content ?? ''); if (last.includes('"question"')) asked.push(JSON.parse(last).question); },
    page: {title: '影子', say: ['你看，这是凤蝶。', '这是蓝闪蝶。', '还想看什么就告诉我，说继续我们就接着上课。'], blocks: [{id: 'b', t: 'list', items: [{id: 'a', h: '凤蝶', img: '凤蝶'}, {id: 'c', h: '蓝闪蝶', img: '蓝闪蝶'}]}]}});
  const teach = createTeachService({complete, screenPauseMs: 0, listenMs: 60000});
  teach.open('v4', lesson);
  teach.attach('v4', {narrate: p => calls.push({...p, type: 'narrate'}), speak: text => calls.push({type: 'speak', text}), stop: () => calls.push({type: 'stop'})});
  teach.voiceEvent('v4', {type: 'ready'});
  teach.voiceEvent('v4', done()); teach.voiceEvent('v4', play(false));
  teach.voiceEvent('v4', done()); teach.voiceEvent('v4', play(false));
  assert.equal(teach.state('v4').phase, 'listening');
  teach.voiceEvent('v4', user('小V，把更多的蝴蝶给我看。'));
  await tick(20);
  assert.equal(teach.state('v4').phase, 'answering', 'the page was rewritten, not the question answered');
  assert.deepEqual(asked, ['小V，把更多的蝴蝶给我看。']);
  assert.match(calls.find(call => call.type === 'speak').text, /凤蝶/u);
  assert.ok(!calls.some(call => call.kind === 'reply'), 'V does not talk about its own question');
  teach.voiceEvent('v4', done()); teach.voiceEvent('v4', play(false));
  await tick();
  assert.equal(teach.state('v4').phase, 'paused');
  assert.equal(teach.state('v4').screen.blocks[0].items[0].img, '凤蝶');
  teach.voiceEvent('v4', user('嗯嗯'));
  await tick(20);
  assert.equal(teach.state('v4').phase, 'paused', '「嗯嗯」 is not a turn');
  // A word on the page that is no wish: a word back, and it still waits.
  teach.voiceEvent('v4', user('哇，好漂亮'));
  await tick(20);
  assert.equal(calls.at(-1).type, 'narrate');
  assert.match(calls.at(-1).note, /好漂亮/u);
  teach.voiceEvent('v4', done()); teach.voiceEvent('v4', play(false));
  await tick();
  assert.equal(teach.state('v4').phase, 'paused');
  teach.voiceEvent('v4', user('继续'));
  await tick(10);
  assert.equal(teach.state('v4').screenIndex, 1, 'the question was asked already: the lesson goes to the next screen');
  assert.equal(teach.state('v4').edits, null);
  teach.close('v4');
});

test('as a goal on the call, V takes the lesson itself on the call\'s own board: pages go up and turn on its tools', async () => {
  const lesson = structuredClone(LESSON);
  lesson.screens[0].ask = '影子是怎么来的呀？';
  lesson.screens[0].answer = '光被挡住了';
  const calls = [], pages = [];
  const teach = createTeachService({complete: fakeComplete(), screenPauseMs: 0, listenMs: 30, agent: true, settleMs: 20});
  teach.open('g1', lesson);
  teach.attach('g1', {narrate: p => calls.push({...p, type: 'narrate'}), speak: text => calls.push({type: 'speak', text}), stop: () => calls.push({type: 'stop'}), forward: () => calls.push({type: 'forward'}), page: (ops, holdMs) => pages.push({title: ops[0].title, holdMs})});
  const goal = teach.goalOf('g1');
  assert.deepEqual(goal.tools.map(tool => tool.name), ['lesson_next', 'lesson_ask', 'lesson_continue', 'lesson_goto', 'lesson_end']);
  assert.deepEqual(goal.drops, ['play_lesson'], 'the call keeps its own ways of answering and drawing');
  teach.voiceEvent('g1', {type: 'ready'});
  assert.equal(calls.length, 1, 'the lesson only says where to begin');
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
  assert.match(goal.state(), /聊完调用 lesson_continue/u);
  teach.voiceEvent('g1', {type: 'response.done', status: 'completed'});
  const back = await goal.call('lesson_continue', {});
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
  const teach = createTeachService({complete: fakeComplete(), agent: true, settleMs: 10, silenceMs: 30});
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
  const teach = createTeachService({complete: fakeComplete(), agent: true, settleMs: 10, silenceMs: 30});
  teach.open('t1', LESSON);
  teach.attach('t1', {narrate: p => calls.push({type: 'narrate', ...p}), stop: () => calls.push({type: 'stop'}), page: ops => pages.push(ops[0])});
  teach.setMode('t1', 'silent');
  teach.voiceEvent('t1', {type: 'ready'});
  assert.equal(pages.length, 1, 'the first screen goes up, and nothing is said');
  assert.equal(calls.filter(call => call.type === 'narrate').length, 0);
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
  const teach = createTeachService({complete: fakeComplete(), agent: true, settleMs: 10, silenceMs: 1000});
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
  const teach = createTeachService({complete: fakeComplete(), agent: true, settleMs: 10, silenceMs: 1000});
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
  const teach = createTeachService({complete: fakeComplete(), agent: true, settleMs: 10, silenceMs: 1000});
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
