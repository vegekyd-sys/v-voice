import assert from 'node:assert/strict';
import test from 'node:test';
import {BOARD_PROGRESS_INTERVAL_MS, createBoardClient, createSpokenCursor, readEventStream} from './board-client.mjs';

// Manual clock: timers fire only when the test advances time.
function harness(reply = () => []) {
  let time = 0, sequence = 0;
  const timers = new Map(), requests = [], scenes = [], events = [];
  const client = createBoardClient({
    now: () => time, observe: event => events.push(event), onScene: scene => scenes.push(scene),
    setTimer: (fn, wait) => { const id = ++sequence; timers.set(id, {fn, at: time + wait}); return id; },
    clearTimer: id => timers.delete(id),
    request: async (payload, {signal, onEvent}) => {
      const call = {payload, signal}; requests.push(call);
      const result = reply(payload, call);
      for (const value of Array.isArray(result) ? result : await result) onEvent(value);
    },
  });
  const advance = async ms => {
    const end = time + ms;
    for (;;) {
      // Settle pending promises first: a finished request may arm a timer.
      for (let turn = 0; turn < 12; turn++) await Promise.resolve();
      const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); time = Math.max(time, due[1].at); due[1].fn();
    }
    time = end;
  };
  return {client, requests, scenes, events, advance};
}
const row = (key, role, text, extra = {}) => ({key, role, text, at: Number(key.split('-')[1]), ...extra});
const snap = (history, current = []) => ({snapshot: {history, current}});
const steps = {op: 'put', rev: 2, block: {id: 's', t: 'steps', items: [{id: 'a', h: '拨号'}, {id: 'b', h: '接通'}]}};

test('a settled question asks once and draws what streams back', async () => {
  const h = harness(() => [{op: 'scene', title: '通话', rev: 1}, steps, {op: 'done', reason: 'drawn', durationMs: 900, firstOpMs: 400}]);
  h.client.update(snap([], [row('turn-1', 'user', '电话是怎么')]));
  await h.advance(1000);
  assert.equal(h.requests.length, 0, 'a caption still changing is not a question yet');
  h.client.update(snap([row('turn-1', 'user', '电话是怎么接通的')]));
  h.client.update(snap([row('turn-1', 'user', '电话是怎么接通的')]));
  await h.advance(400);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.requests[0].payload, {trigger: 'user', rev: 0, turns: [{role: 'user', text: '电话是怎么接通的'}]});
  assert.deepEqual(h.scenes.map(scene => [scene.rev, scene.blocks.length]), [[1, 0], [2, 1]]);
  assert.equal(h.client.scene.title, '通话');
  assert.deepEqual(h.events.map(event => event.type), ['requested', 'done', 'finished']);
  await h.advance(5000);
  assert.equal(h.requests.length, 1, 'nothing new was said');
});

test('while V speaks only whole phrases are sent, no faster than the interval', async () => {
  const h = harness();
  const user = row('turn-1', 'user', '讲讲原理');
  h.client.update(snap([user]));
  await h.advance(400);
  h.client.update(snap([user], [row('turn-2', 'assistant', '好的，分三')]));
  await h.advance(400);
  assert.equal(h.requests.length, 1, 'no finished phrase yet');
  h.client.update(snap([user], [row('turn-2', 'assistant', '好的，分三步。第一步是拨')]));
  await h.advance(400);
  assert.deepEqual([h.requests[1].payload.trigger, h.requests[1].payload.turns.at(-1)], ['assistant_progress', {role: 'assistant', text: '好的，分三步。'}]);
  h.client.update(snap([user], [row('turn-2', 'assistant', '好的，分三步。第一步是拨号。第二步')]));
  await h.advance(1000);
  assert.equal(h.requests.length, 2, 'throttled');
  await h.advance(BOARD_PROGRESS_INTERVAL_MS);
  assert.equal(h.requests[2].payload.turns.at(-1).text, '好的，分三步。第一步是拨号。');
  h.client.update(snap([user, row('turn-2', 'assistant', '好的，分三步。第一步是拨号。第二步是接通。')]));
  await h.advance(400);
  assert.deepEqual([h.requests[3].payload.trigger, h.requests[3].payload.turns.at(-1).text], ['assistant_end', '好的，分三步。第一步是拨号。第二步是接通。']);
  await h.advance(10000);
  assert.equal(h.requests.length, 4);
});

test('an unfinished caller caption counts once V has started answering', async () => {
  const h = harness();
  h.client.update(snap([], [row('turn-1', 'user', '今天有什么安排'), row('turn-2', 'assistant', '我看一下。')]));
  await h.advance(400);
  assert.equal(h.requests[0].payload.trigger, 'user');
});

test('a new question aborts the picture still being drawn for the old one', async () => {
  let release;
  const h = harness((payload, call) => call.payload.turns.at(-1).text === '第一个问题'
    ? new Promise(resolve => { release = () => resolve([{op: 'scene', title: '旧', rev: 1}]); }) : [{op: 'scene', title: '新', rev: 1}]);
  const first = row('turn-1', 'user', '第一个问题');
  h.client.update(snap([first]));
  await h.advance(400);
  h.client.update(snap([first, row('turn-2', 'user', '换个问题')]));
  assert.equal(h.requests[0].signal.aborted, true);
  release();
  await h.advance(400);
  assert.deepEqual(h.scenes.map(scene => scene.title), ['新']);
  assert.equal(h.events.some(event => event.type === 'finished' && event.run === 1), true);
});

test('a delivered document and a finished lookup both ask with the evidence trigger', async () => {
  const h = harness();
  const rows = [row('turn-1', 'user', '查一下'), row('turn-2', 'assistant', '查到了。')];
  h.client.update(snap(rows));
  await h.advance(400);
  await h.advance(400);
  assert.deepEqual(h.requests.map(call => call.payload.trigger), ['user', 'assistant_end']);
  h.client.update(snap([...rows, row('document-3', 'assistant', '# 报告\n\n' + '长'.repeat(3000), {document: true})]));
  await h.advance(400);
  assert.equal(h.requests[2].payload.trigger, 'evidence');
  assert.deepEqual([h.requests[2].payload.turns.at(-1).role, h.requests[2].payload.turns.at(-1).text.length], ['document', 2000]);
  h.client.evidence();
  await h.advance(400);
  assert.equal(h.requests[3].payload.trigger, 'evidence');
});

test('a full scene replaces the page copy and the next request carries its revision', async () => {
  const scene = {rev: 7, serial: 2, title: '同步', focus: 's/b', blocks: [steps.block, {id: 'x', t: 'iframe'}]};
  const h = harness(payload => payload.rev === 0 ? [{op: 'sync', scene}, {op: 'focus', id: 's/a', rev: 8}, {op: 'bogus'}] : []);
  h.client.update(snap([row('turn-1', 'user', '继续')]));
  await h.advance(400);
  assert.deepEqual([h.client.scene.rev, h.client.scene.focus, h.client.scene.blocks.length], [8, 's/a', 1]);
  h.client.update(snap([row('turn-1', 'user', '继续'), row('turn-2', 'user', '再来')]));
  await h.advance(400);
  assert.equal(h.requests[1].payload.rev, 8);
});

test('a failed request leaves the board as it was; dispose stops everything', async () => {
  const h = harness(() => { throw Error('offline'); });
  h.client.update(snap([row('turn-1', 'user', '你好')]));
  await h.advance(400);
  assert.deepEqual(h.events.map(event => event.type), ['requested', 'failed']);
  assert.equal(h.scenes.length, 0);
  h.client.update(snap([row('turn-1', 'user', '你好'), row('turn-2', 'user', '在吗')]));
  h.client.dispose();
  await h.advance(5000);
  assert.equal(h.requests.length, 1);
});

test('the event stream is parsed across chunk boundaries', async () => {
  const parts = ['data: {"op":"scene","title":"a","rev":1}\n\nda', 'ta: {"op":"focus","id":""}\n\n: keepalive\n\ndata: not json\n\ndata: {"op":"done"}'];
  const encoder = new TextEncoder();
  const body = {getReader() { let index = 0; return {read: async () => index < parts.length ? {done: false, value: encoder.encode(parts[index++])} : {done: true}}; }};
  const seen = [];
  await readEventStream({body}, value => seen.push(value.op));
  assert.deepEqual(seen, ['scene', 'focus', 'done']);
});

test('the spoken position is the played share of the reply\'s own audio, never ahead of a speaking pace', () => {
  let time = 0;
  const cursor = createSpokenCursor({now: () => time});
  // An earlier reply played out completely.
  assert.equal(cursor.index({key: 'turn-1', textLength: 10, outputBytes: 96000, queuedBytes: 0}), 0);
  // A model reply: text and audio arrive far ahead of playback; the share governs.
  assert.equal(cursor.index({key: 'turn-2', textLength: 40, outputBytes: 96000 + 480000, queuedBytes: 480000}), 0);
  time = 20000;
  assert.equal(cursor.index({key: 'turn-2', textLength: 100, outputBytes: 96000 + 960000, queuedBytes: 720000}), 2, 'playback only starts now');
  time = 30000;
  assert.equal(cursor.index({key: 'turn-2', textLength: 100, outputBytes: 96000 + 960000, queuedBytes: 720000}), 25);
  assert.equal(cursor.index({key: 'turn-2', textLength: 100, outputBytes: 96000 + 1920000, queuedBytes: 1680000}), 25, 'more audio arriving never moves the position back');
  time = 60000;
  assert.equal(cursor.index({key: 'turn-2', textLength: 100, outputBytes: 96000 + 1920000, queuedBytes: 0}), 100);
  // A script read aloud: the whole text is there and the audio streams as it plays, so the share says "all of it".
  const base = 96000 + 1920000;
  assert.equal(cursor.index({key: 'turn-3', textLength: 120, outputBytes: base, queuedBytes: 0}), 0);
  time = 61000;
  assert.equal(cursor.index({key: 'turn-3', textLength: 120, outputBytes: base + 48000, queuedBytes: 4000}), 2, 'first audio');
  time = 63000;
  assert.equal(cursor.index({key: 'turn-3', textLength: 120, outputBytes: base + 144000, queuedBytes: 4000}), 15, 'about two seconds of speech, not 97% of the script');
});

test('a lesson shows nothing until V starts reading its script, follows the voice, then shows it all', async () => {
  const {createLessonGate} = await import('./board-client.mjs');
  const {applyOp, emptyScene, speaksOf, spokenProgress, unspoken} = await import('./board-scene.mjs');
  let time = 0;
  const gate = createLessonGate({now: () => time});
  const script = '杰尼龟喷水。小火龙怕水。';
  const lesson = [{op: 'scene', title: '谁怕谁', lesson: true}, {op: 'put', block: {id: 'f', t: 'flow', nodes: [{id: 'a', label: '杰尼龟', q: '杰尼龟喷水'}, {id: 'b', label: '小火龙', q: '小火龙怕水'}], edges: [['a', 'b', '打得过']]}}].reduce(applyOp, emptyScene());
  const view = (text, speaking, index = 0) => gate.view({scene: lesson, text, speaking, speaksOf, unspoken, progress: () => spokenProgress(lesson, text, index)});
  const all = ['f/a', 'f/b', 'f/a>b'];
  assert.deepEqual(view('好，我想想怎么讲', true).ahead, all, 'V is still saying it will explain');
  assert.deepEqual(view('好，我想想怎么讲', false).ahead, all, 'and in the pause before the script');
  assert.deepEqual(view(script, false).ahead, all, 'the script has arrived but not a sound of it');
  assert.deepEqual(view(script, true, 4), {focus: 'f/a', ahead: ['f/b', 'f/a>b']});
  assert.deepEqual(view(script, true, 11).ahead, []);
  assert.equal(view(script, false), null, 'said: everything stays');
  assert.deepEqual(view('对啦，小火龙怕水', true, 3).ahead, [], 'a later reply hides nothing that was shown');
  // A lesson whose script is never spoken does not stay blank for ever.
  const stuck = createLessonGate({now: () => time});
  assert.deepEqual(stuck.view({scene: lesson, text: '', speaking: false, speaksOf, unspoken, progress: () => null}).ahead, all);
  time += 16000;
  assert.equal(stuck.view({scene: lesson, text: '', speaking: false, speaksOf, unspoken, progress: () => null}), null);
  // A drawn (not lesson) scene is untouched: nothing held back unless V is speaking.
  const drawn = [{op: 'scene', title: 'x'}, {op: 'put', block: {id: 'l', t: 'list', items: [{id: 'a', h: '杰尼龟', q: '杰尼龟喷水'}]}}].reduce(applyOp, emptyScene());
  assert.equal(createLessonGate().view({scene: drawn, text: script, speaking: false, speaksOf, unspoken, progress: () => 'p'}), null);
  assert.equal(createLessonGate().view({scene: drawn, text: script, speaking: true, speaksOf, unspoken, progress: () => 'p'}), 'p');
});

test('a page drawn for words V is already saying shows what has been said at once', async () => {
  const {createLessonGate} = await import('./board-client.mjs');
  const {applyOp, emptyScene, speaksOf, spokenProgress, unspoken} = await import('./board-scene.mjs');
  const said = '胶卷相机靠胶卷感光。数码相机靠电子传感器。';
  const scene = [{op: 'scene', title: 't', lesson: true, late: true}, {op: 'put', block: {id: 'l', t: 'list', items: [{id: 'a', h: '胶卷', q: '胶卷相机靠'}, {id: 'b', h: '传感器', q: '数码相机靠'}]}}].reduce(applyOp, emptyScene());
  const view = (gate, speaking, index) => gate.view({scene, text: said, speaking, speaksOf, unspoken, progress: () => spokenProgress(scene, said, index)});
  assert.deepEqual(view(createLessonGate(), true, 8).ahead, ['l/b'], 'V is on the first sentence');
  assert.equal(view(createLessonGate(), false, 0), null, 'V had already finished: all of it is there');
});

test('a script captioned piece by piece as it is read shows each part of the page when its words arrive', async () => {
  // GPT Live reads the script itself: the relay sends the script's own text as far as the voice
  // has got, and the page takes each unfinished transcript as more of V's current reply.
  const {createLessonGate} = await import('./board-client.mjs');
  const {createTranscriptPresentation} = await import('./transcript-presentation.mjs');
  const {applyOp, emptyScene, speaksOf, spokenProgress, unspoken, withCuesToCome} = await import('./board-scene.mjs');
  const lesson = [{op: 'scene', title: '谁怕谁', lesson: true}, {op: 'put', block: {id: 'f', t: 'flow', nodes: [{id: 'a', label: '杰尼龟', q: '杰尼龟喷水'}, {id: 'b', label: '小火龙', q: '小火龙怕水'}], edges: [['a', 'b', '打得过']]}}].reduce(applyOp, emptyScene());
  const presentation = createTranscriptPresentation(), gate = createLessonGate({now: () => 0});
  const all = ['f/a', 'f/b', 'f/a>b'];
  const hear = delta => {
    const snapshot = presentation.consume({type: 'output_transcript.delta', turn_id: 'reply', delta}, 1);
    const row = [...snapshot.history, ...snapshot.current].at(-1);
    return gate.view({scene: lesson, text: row.text, speaking: true, speaksOf, unspoken, progress: () => spokenProgress(lesson, row.complete ? row.text : withCuesToCome(lesson, row.text), Array.from(row.text).length)});
  };
  assert.deepEqual(hear('杰尼').ahead, all, 'not a cue of the page has been said yet');
  assert.deepEqual(hear('龟喷水。'), {focus: 'f/a', ahead: ['f/b', 'f/a>b']});
  assert.deepEqual(hear('小火龙').ahead, ['f/b', 'f/a>b']);
  assert.deepEqual(hear('怕水。').ahead, []);
});

test('a long sentence after a short one is reported clause by clause, not only at its end', async () => {
  const h = harness();
  const user = row('turn-1', 'user', '老城怎么逛');
  h.client.update(snap([user]));
  await h.advance(400);
  const said = text => h.client.update(snap([user], [row('turn-2', 'assistant', text)]));
  said('好呀！');
  await h.advance(400);
  assert.equal(h.requests.at(-1).payload.turns.at(-1).text, '好呀！');
  // (Until 11/23 nothing more was asked before this sentence ended: 12 to 18 s of a page standing still.)
  said('好呀！第一次去的话，我建议你早上从南门进，顺着河一');
  await h.advance(BOARD_PROGRESS_INTERVAL_MS);
  assert.equal(h.requests.at(-1).payload.turns.at(-1).text, '好呀！第一次去的话，我建议你早上从南门进，');
  said('好呀！第一次去的话，我建议你早上从南门进，顺着河一路往北走。然后');
  await h.advance(BOARD_PROGRESS_INTERVAL_MS);
  assert.equal(h.requests.at(-1).payload.turns.at(-1).text, '好呀！第一次去的话，我建议你早上从南门进，顺着河一路往北走。');
  // A few words after a comma are not yet worth a request.
  said('好呀！第一次去的话，我建议你早上从南门进，顺着河一路往北走。然后，再');
  await h.advance(BOARD_PROGRESS_INTERVAL_MS);
  assert.equal(h.requests.length, 4);
});

test('a picture up before V spoke stays up when V\'s text, ahead of the voice, comes to name it', async () => {
  const {createLessonGate} = await import('./board-client.mjs');
  const {applyOp, emptyScene, speaksOf, spokenProgress, unspoken} = await import('./board-scene.mjs');
  const gate = createLessonGate({now: () => 0});
  const opening = [{op: 'scene', title: '老城', lesson: true, late: true}, {op: 'put', block: {id: 'g', t: 'list', look: 'gallery', items: [{id: 'a', h: '钟楼', img: '老城 钟楼'}, {id: 'b', h: '石桥', img: '老城 石桥'}]}}].reduce(applyOp, emptyScene());
  const view = (scene, text, speaking, index) => gate.view({scene, text, speaking, speaksOf, unspoken, progress: () => spokenProgress(scene, text, index)});
  assert.equal(view(opening, '', false, 0), null, 'put up on the question: all of it shows');
  // V's text has reached both names; the voice is still on the first sentence.
  const said = '老城不大。先到钟楼，再走到石桥。';
  assert.deepEqual(view(opening, said, true, 3).ahead, []);
  // The illustrator then hangs them on V's words and adds a third thing: only that one waits for the voice.
  const told = applyOp(opening, {op: 'put', block: {id: 'g', t: 'list', look: 'gallery', items: [{id: 'a', h: '钟楼', img: '老城 钟楼', q: '先到钟楼'}, {id: 'b', h: '石桥', img: '老城 石桥', q: '再走到石桥'}, {id: 'c', h: '码头', img: '老城 码头', q: '最后是码头'}]}});
  const more = said + '最后是码头。';
  assert.deepEqual(view(told, more, true, 3).ahead, ['g/c']);
  assert.deepEqual(view(told, more, true, 10), {focus: 'g/a', ahead: ['g/c']}, 'the mark still follows the voice from one to the next');
  assert.deepEqual(view(told, more, true, Array.from(more).length).ahead, []);
});

test('a photograph said to be wrong changes nothing on the page yet: the page is only told, to ask the shelf again', async () => {
  const h = harness(() => [{op: 'swap', img: '小狐 立绘'}, {op: 'done', reason: 'drawn', durationMs: 300, firstOpMs: 100}]);
  h.client.update(snap([row('turn-1', 'user', '这张图不对')]));
  await h.advance(400);
  assert.deepEqual(h.scenes, []);
  assert.deepEqual(h.events.map(event => event.type), ['requested', 'swap', 'done', 'finished']);
});

test('a script gone on on pages beside its own: the screen turns as the voice comes to each, never ahead of it and never back (call 22fea285, review of PR #378)', async () => {
  const {createPageFollower} = await import('./board-client.mjs');
  const text = '核对好了。服务在跑。版本是十二月八号的。首字两秒四。还有两件待办。正式服和测试服不一样。数据都在。备份每天一次。';
  const list = (id, h, q) => ({id, t: 'list', items: [{id: 'a', h, q}]});
  const page = (serial, blocks, more) => ({rev: serial, serial, title: '项目核对', blocks, focus: '', pending: null, lesson: true, late: true, ...(more ? {from: `z${serial - 1}`, more: true} : {})});
  const first = page(1, [list('s1', '服务在跑', '服务在跑'), list('s2', '十二月八号', '版本是十二月八号的')]);
  const second = page(2, [list('s3', '两件待办', '还有两件待办'), list('s4', '正式服和测试服', '正式服和测试服不一样')], true);
  const third = page(3, [list('s5', '数据都在', '数据都在'), list('s6', '每天备份', '备份每天一次')], true);
  const canvas = {zones: [first, second, third], active: 'z3'};
  const at = words => Array.from(text.slice(0, text.indexOf(words) + words.length)).length;
  const pages = createPageFollower(), on = (index, more = {}) => pages.page({scene: third, canvas, text, index, ...more});
  // (Drawn before V has said a word of it: the script's first page, not the last one drawn.)
  assert.equal(pages.page({scene: third, canvas, text: '好，我去核对一下。', index: 9, complete: true, over: true}), first, 'before the script is read');
  assert.equal(on(2), first, 'before V has come to any page');
  assert.equal(on(at('服务在跑')), first);
  assert.equal(on(at('首字两秒四')), first, 'three pages: not two ahead of the voice');
  assert.equal(on(at('还有两件待办')), second);
  assert.equal(on(2), second, 'a voice that seems to go back does not turn the screen back');
  assert.equal(on(at('数据都在')), third);
  // The reply said in full: on its last page, whatever the voice clock says.
  const again = createPageFollower();
  assert.equal(again.page({scene: third, canvas, text, index: at('服务在跑')}), first);
  assert.equal(again.page({scene: third, canvas, text, index: Array.from(text).length, complete: true, over: true}), third);
  // A page opened by the illustrator to go into a thing on an earlier one turns at once, as before.
  const {more, ...opened} = second;
  assert.equal(createPageFollower().page({scene: opened, canvas, text, index: at('服务在跑')}), opened);
});

test('a lesson page put back after a talk keeps lit what was said; clicked through by the teacher, it shows line by line', async () => {
  const {createLessonGate} = await import('./board-client.mjs');
  const {applyOp, emptyScene, speaksOf, spokenProgress, unspoken} = await import('./board-scene.mjs');
  const say = ['杰尼龟喷水。', '小火龙怕水。'];
  const scene = [{op: 'scene', title: '谁怕谁', lesson: true}, {op: 'put', block: {id: 'f', t: 'flow', nodes: [{id: 'a', label: '杰尼龟', q: '杰尼龟喷水'}, {id: 'b', label: '小火龙', q: '小火龙怕水'}], edges: [['a', 'b', '打得过']]}}].reduce(applyOp, emptyScene());
  const gate = createLessonGate({now: () => 0});
  const view = (text, speaking, index, lesson) => gate.view({scene, text, speaking, speaksOf, unspoken, lesson, progress: () => spokenProgress(scene, text, index)});
  // Put back with one line said: that line is up before V has said a word, the rest waits for V.
  assert.deepEqual(view('', false, 0, {say, shown: 1}).ahead, ['f/b', 'f/a>b']);
  assert.deepEqual(view('小火龙怕水。', true, 1, {say, shown: 1}).ahead, ['f/b', 'f/a>b']);
  assert.deepEqual(view('小火龙怕水。', true, 6, {say, shown: 1}).ahead, []);
  // 「我来讲」: only the lines clicked through, whatever is said.
  const manual = createLessonGate({now: () => 0});
  const step = shown => manual.view({scene, text: '小火龙怕水。', speaking: true, speaksOf, unspoken, progress: () => null, lesson: {say, shown, manual: true}});
  assert.deepEqual(step(0).ahead, ['f/a', 'f/b', 'f/a>b']);
  assert.equal(step(1).focus, 'f/a');
  assert.deepEqual(step(2).ahead, []);
});
