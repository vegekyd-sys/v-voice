import assert from 'node:assert/strict';
import test from 'node:test';
import {createCallContext, earlierRecord, keepsLookup, lookupQuery} from './call-context.mjs';

// (Invented calls only: this repository is public.)
const clockAt = () => { let t = 1_000_000; return {now: () => t, step: ms => { t += ms; }}; };

test('the record keeps what was said in order, with when, and marks a reply that was cut off', () => {
  const c = clockAt(), call = createCallContext({now: c.now});
  c.step(5000); call.add('user', '周末带孩子去哪玩');
  c.step(1000); call.add('assistant', '可以去科技馆，', {responseId: 'r1'});
  call.add('assistant', '可以去科技馆，那里有恐龙展。', {responseId: 'r1'});
  call.done({responseId: 'r1'});
  c.step(9000); call.add('assistant', '还有一个植物园也不错，周末', {responseId: 'r2'});
  call.cut('r2');
  c.step(1000); call.add('user', '植物园太远了');
  const text = call.record();
  assert.equal(text, ['[00:05] 来电者：周末带孩子去哪玩', '[00:06] V：可以去科技馆，那里有恐龙展。', '[00:15] V（说到这里被打断）：还有一个植物园也不错，周末', '[00:16] 来电者：植物园太远了'].join('\n'));
  assert.equal(call.recent({turns: 2}), 'V：还有一个植物园也不错，周末\n来电者：植物园太远了');
  assert.deepEqual(call.callerWords(), ['周末带孩子去哪玩', '植物园太远了']);
  assert.deepEqual(call.lastTurns({turns: 2}), [{role: 'assistant', text: '还有一个植物园也不错，周末'}, {role: 'user', text: '植物园太远了'}]);
});

test('an answer the writer wrote is heard once V says it; one replaced before its first word stays marked unsaid', () => {
  const c = clockAt(), call = createCallContext({now: c.now});
  c.step(3000); call.add('user', '你觉得我该先做哪个');
  c.step(2000); call.wrote({kind: 'discuss', say: '先做会员试点。它三个月就能看到复购数据。'});
  call.add('assistant', '先做会员试点。它三个月就能看到复购数据。', {source: 'V-backend-summary', responseId: 'r1'});
  c.step(20000); call.add('user', '那品牌那边呢');
  c.step(3000); call.wrote({kind: 'discuss', say: '品牌那边先别动，等试点数据出来再谈预算。'});
  c.step(4000); call.add('user', '你怎么不说话');
  const text = call.record();
  assert.doesNotMatch(text, /没有说出来：先做会员试点/u, 'the first answer was heard');
  assert.match(text, /\[00:28\] （V 想好了一段看法，但没有说出来，来电者没听到：品牌那边先别动，等试点数据出来再谈预算。）/u);
  assert.deepEqual({scripts: call.stats().scripts, unsaid: call.stats().unsaid}, {scripts: 2, unsaid: 1});
});

test('a script read by the model in its own turn is matched by its words, whatever the punctuation', () => {
  const c = clockAt(), call = createCallContext({now: c.now});
  call.wrote({kind: 'lesson', say: '光合作用是植物用阳光把水和二氧化碳变成糖。'});
  c.step(500); call.add('assistant', '光合作用 是植物用阳光，把水和二氧化碳变成糖', {responseId: 'r9'});
  assert.equal(call.stats().unsaid, 0);
});

test('what either model looked up is in the call, and older findings lose their text first when the record is long', () => {
  const c = clockAt(), call = createCallContext({now: c.now});
  c.step(1000); call.looked({by: 'V', name: 'web_search', query: '科技馆 开放时间', text: '周一闭馆，周二到周日九点开门'});
  c.step(1000); call.looked({by: '讲解', name: 'memory_search', query: '孩子 喜好', text: 'memory/people/kid.md: 喜欢恐龙'});
  call.looked({by: 'V', name: 'end_call', text: 'x'});
  const text = call.record();
  assert.match(text, /\[00:01\] （V上网搜了「科技馆 开放时间」，看到：周一闭馆，周二到周日九点开门）/u);
  assert.match(text, /\[00:02\] （V 想事情时查了记忆「孩子 喜好」，看到：memory\/people\/kid\.md: 喜欢恐龙）/u);
  assert.doesNotMatch(text, /end_call/u, 'only read-only lookups are kept');
  for (let i = 0; i < 40; i++) { c.step(1000); call.add(i % 2 ? 'assistant' : 'user', `第${i}句`.repeat(20), {responseId: `r${i}`}); }
  const short = call.record({max: 1500});
  assert(Array.from(short).length <= 1500);
  assert.match(short, /第39句/u, 'the latest line stays');
  assert.doesNotMatch(short, /周一闭馆/u, 'old findings go first');
});

test('a task handed to backend V and what it brought back are both in the call, for every model', () => {
  const c = clockAt(), call = createCallContext({now: c.now});
  c.step(2000); call.task({callId: 't1', question: '把下周的会议整理成表'});
  c.step(60000); call.task({callId: 't1', result: '下周三场会：周一产品评审，周三客户拜访，周五复盘。'});
  const backend = call.forBackend();
  assert.match(backend, /^\n【这通电话到现在的经过/u);
  assert.match(backend, /\[00:02\] （交给后台 V 去办：把下周的会议整理成表）\n\[01:02\] （后台 V 办完，结果：下周三场会/u);
  assert.equal(call.excerpt(), backend);
});

test('the record from before the call is apart from it, stamped with when the call began, and cut from its start', () => {
  const startedAt = Date.UTC(2030, 0, 2, 6, 30);
  const record = ['— 01-01 10:00 —', 'V：语音通话纪要：周末先去科技馆。', '人：好', ...Array.from({length: 60}, (_, i) => `人：第${i}条消息，说点别的事情`)].join('\n\n');
  const call = createCallContext({now: () => startedAt, startedAt});
  call.setEarlier(record);
  const view = call.forWriter({earlierMax: 300});
  assert.match(view.earlier, /^（以下是 01-02 14:30 这通电话打来之前，这个会话里的记录/u);
  assert.match(view.earlier, /— 01-01 10:00 —\n…/u, 'the day line the cut left behind is put back');
  assert.match(view.earlier, /第59条消息/u);
  assert.equal(view.call, '');
  assert.equal(earlierRecord('短的记录'), '短的记录');
});

test('which lookups are kept, and what they were for', () => {
  assert.equal(keepsLookup('memory_search'), true);
  assert.equal(keepsLookup('delegate_to_v'), false);
  assert.equal(lookupQuery({query: '天气'}), '天气');
  assert.equal(lookupQuery({url: 'https://example.net/a'}), 'https://example.net/a');
  assert.equal(lookupQuery(null), '');
});
