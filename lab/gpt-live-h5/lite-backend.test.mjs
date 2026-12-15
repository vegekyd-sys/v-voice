import assert from 'node:assert/strict';
import test from 'node:test';
import {createLessonWriter} from './board-lesson.mjs';
import {THINK_HEAD, createLiteLookups, lessonWriterFromEnv, lookupText, sayAs, thoughtOf} from './lite-backend.mjs';

// Every fixture here is invented.

test('the written answer names its kind, and a hand-off carries its task', () => {
  assert.deepEqual(thoughtOf('{"kind":"discuss","title":"t","lines":[{"say":"a","show":""}]}'), {kind: 'discuss', handoff: null});
  assert.deepEqual(thoughtOf('{"kind":"handoff","title":"t","lines":[],"handoff":{"question":"订周六的餐厅","context":"四个人"}}'),
    {kind: 'handoff', handoff: {question: '订周六的餐厅', context: '四个人'}});
  assert.equal(thoughtOf('{"kind":"handoff","lines":[]}').handoff, null, 'no task, no hand-off');
  assert.equal(thoughtOf('{"title":"t","lines":[]}').kind, 'lesson', 'a reply without a kind is a lesson');
  assert.equal(thoughtOf('{"kind":"discuss","title":"t","lines":[{"say":"a"').kind, 'discuss', 'a reply still being written');
  assert.equal(thoughtOf('{"kind":"other"}').kind, 'lesson');
});

test('each kind is said its own way; an opening asks for the rest', () => {
  assert.match(sayAs('lesson'), /逐字读/u);
  assert.match(sayAs('discuss'), /你自己的/u);
  assert.match(sayAs('handoff'), /delegate_to_v/u);
  assert.match(sayAs('discuss', {more: true}), /再调用一次 explain_on_board/u);
  assert.doesNotMatch(sayAs('discuss'), /再调用一次/u);
  assert.equal(sayAs('unknown'), sayAs('lesson'));
});

test('search results reach the writer as one line per hit', () => {
  const memory = {content: [{type: 'text', text: JSON.stringify({results: [
    {path: 'memory/projects/garden.md', snippet: '# 花园\n\n上周种了番茄，\n浇水改成两天一次。', score: 0.6},
    {path: 'memory/people/friend.md', snippet: '喜欢爬山', score: 0.4}]})}]};
  assert.equal(lookupText(memory), 'memory/projects/garden.md: # 花园 上周种了番茄， 浇水改成两天一次。\nmemory/people/friend.md: 喜欢爬山');
  const frame = (id, body) => `\n<<<EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>\nSource: Web Search\n---\n${body}\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>`;
  const web = {details: {results: [{title: frame('a', '番茄怎么种'), url: 'https://www.example.org/tomato', snippet: frame('b', '番茄喜光。')}]}};
  assert.equal(lookupText(web), '番茄怎么种（example.org）: 番茄喜光。');
  assert.equal(lookupText({details: {results: []}}), '');
  assert.equal(lookupText({events: [{summary: '看牙'}]}), '{"events":[{"summary":"看牙"}]}', 'other shapes stay JSON');
  assert.equal(lookupText('plain words'), 'plain words');
  assert.equal(lookupText(null), '');
});

test('lookups run side by side; the web and memory each wait only up to their own cap', async () => {
  const asked = [], events = [];
  const later = (ms, value) => new Promise(resolve => setTimeout(resolve, ms, value));
  const invoke = (name, args) => {
    asked.push([name, args]);
    if (name === 'memory_search') return later(args.query.includes('最近') ? 5 : 40, {details: {results: [{path: `memory/${args.query.length}.md`, snippet: '片段'}]}});
    if (name === 'web_search') return later(args.query.startsWith('慢') ? 200 : 5, {details: {results: [{title: '网页', url: 'https://example.net/', snippet: '摘要'}]}});
    return later(5, {events: []});
  };
  const lookups = createLiteLookups({invoke, record: event => events.push(event), capMs: 30, memoryCapMs: 80, prefetchMs: 100, today: () => '2030-01-02'});
  assert.match(lookups.background('call'), /^$/u);
  await lookups.prefetch('call');
  // (The conversation record is the call's own context now, call-context.mjs: the background is the lookups alone.)
  assert.match(lookups.background('call'), /^【memory_search】/u);
  assert.equal(events[0].type, 'lesson.prefetch');
  const found = await lookups.gather('call', {topic: '番茄', ask: '番茄怎么种'});
  assert.match(found.memory, /片段/u, 'memory past the web\'s cap but within its own is used');
  assert.match(found.web, /网页（example.net）/u);
  assert.deepEqual(asked.filter(([name]) => name === 'web_search').at(-1)[1], {query: '番茄 2030', count: 5});
  const slow = await lookups.gather('call', {topic: '慢的问题'});
  assert.equal(slow.web, '', 'a late search is left out');
  assert.deepEqual(events.at(-1).lookups.map(item => item.late ?? item.name), ['memory_search', true]);
  // The web waits as long as memory does when memory is looked up too; alone, only its own cap.
  const webOnly = createLiteLookups({invoke: (name, args) => later(50, {details: {results: [{title: args.query, url: 'https://example.net/', snippet: '摘要'}]}}), can: name => name === 'web_search', capMs: 30, memoryCapMs: 80});
  assert.equal((await webOnly.gather('guest', {topic: '番茄'})).web, '');
  const both = createLiteLookups({invoke: (name, args) => later(name === 'web_search' ? 50 : 5, {details: {results: [{title: 't', url: 'https://example.net/', snippet: name}]}}), capMs: 30, memoryCapMs: 80});
  assert.match((await both.gather('owner', {topic: '番茄'})).web, /web_search/u);
  // A caller who may not use a tool gets nothing from it.
  const none = createLiteLookups({invoke, can: () => false, capMs: 10, memoryCapMs: 10});
  assert.deepEqual(await none.gather('guest', {topic: '番茄'}), {memory: '', web: '', background: ''});
});

test('thinking: the writer is told the call and its lookups, and hands the opening over before the rest', async () => {
  const notes = [], parts = [], asked = [];
  const director = {streams: true, note: (id, value) => notes.push(value), expect: () => {}};
  const written = JSON.stringify({kind: 'discuss', title: '先做哪个', lines: [
    {say: '我觉得先修稳定性。', show: 'versus：稳定 vs 新功能'}, {say: '上周掉线投诉最多。', show: ''},
    {say: '新功能可以等一等。', show: ''}, {say: '你觉得呢？', show: ''}]});
  const writer = createLessonWriter({director, scriptInstructions: '讲解规范', think: {opening: 2},
    complete: async function* ({messages}) { asked.push(messages); for (let at = 0; at < written.length; at += 20) yield written.slice(at, at + 20); }});
  assert.deepEqual(writer.think, {opening: 2});
  const made = await writer.prepare({owner: 'c', topic: '下一步', ask: '下一步做什么好', conversation: '用户：最近怎么样', background: '背景', memory: '记忆', web: '网页',
    onPart: part => parts.push(part)});
  assert.equal(asked[0][0].content, THINK_HEAD + '讲解规范');
  assert.deepEqual(Object.keys(JSON.parse(asked[0][1].content)).filter(key => ['conversation', 'background', 'memory', 'web'].includes(key)), ['conversation', 'background', 'memory', 'web']);
  assert.deepEqual(parts, [{kind: 'discuss', say: '我觉得先修稳定性。上周掉线投诉最多。', sentences: ['我觉得先修稳定性。', '上周掉线投诉最多。']}]);
  assert.equal(made.kind, 'discuss');
  assert.equal(made.opened, 2);
  assert.equal(made.rest, '新功能可以等一等。你觉得呢？');
  assert.equal(notes.at(-1).lines.length, 4, 'the page has the whole answer');
  // A finished task told back is a lesson as before: the plain instructions, nothing handed over early.
  await writer.prepare({owner: 'c', topic: 't', result: true, onPart: part => parts.push(part)});
  assert.equal(asked[1][0].content, '讲解规范');
  assert.equal(parts.length, 1);
  // Opening 0: the answer comes whole.
  const whole = createLessonWriter({director, scriptInstructions: '讲解规范', think: {opening: 0}, complete: async function* () { yield written; }});
  const once = await whole.prepare({owner: 'd', topic: 't', onPart: part => parts.push(part)});
  assert.equal(parts.length, 1);
  assert.equal(once.opened, undefined);
  assert.equal(once.say, '我觉得先修稳定性。上周掉线投诉最多。新功能可以等一等。你觉得呢？');
});

test('with the call\'s own context the writer gets the whole call and the earlier record apart, and no `before`', async () => {
  const asked = [];
  const director = {streams: true, note: () => {}, expect: () => {}};
  const written = JSON.stringify({kind: 'discuss', title: '先做哪个', lines: [{say: '先修稳定性。', show: ''}, {say: '你觉得呢？', show: ''}]});
  const writer = createLessonWriter({director, scriptInstructions: '讲解规范', think: {opening: 0},
    complete: async function* ({messages}) { asked.push(messages); yield written; }});
  const call = '[00:05] 来电者：下一步做什么\n[00:09] V：先修稳定性。';
  await writer.prepare({owner: 'c2', topic: '下一步', ask: '下一步做什么', call, earlier: '（以下是之前的记录）\nV：语音通话纪要：…', background: '背景'});
  await writer.prepare({owner: 'c2', topic: '还有呢', ask: '还有呢', call: call + '\n[00:20] 来电者：还有呢', earlier: '', background: '背景'});
  const first = JSON.parse(asked[0][1].content), second = JSON.parse(asked[1][1].content);
  assert.equal(first.call, call);
  assert.match(first.earlier, /之前的记录/u);
  assert.equal('conversation' in first, false);
  assert.deepEqual(Object.keys(first).slice(-2), ['call', 'ask'], 'what is happening now is nearest to the answer');
  assert.equal('before' in second, false, 'what was said before is in `call`, with whether it was heard');
  assert.match(THINK_HEAD, /call 是这通电话从开头到现在的经过/u);
  assert.match(THINK_HEAD, /earlier 是这通电话打来之前/u);
});

test('the writer is DeepSeek\'s own API, never OpenRouter, thinking only when an effort is named', async () => {
  const requests = [], fetchImpl = async (url, init) => { requests.push({url, body: JSON.parse(init.body), key: init.headers.authorization}); return {ok: false, status: 500}; };
  const drain = async complete => { try { for await (const _ of complete({messages: [{role: 'user', content: 'x'}]})); } catch {} };
  assert.equal(lessonWriterFromEnv({OPENROUTER_API_KEY: 'router'}, {fetchImpl}), null, 'no OpenRouter, whatever is configured');
  // Production's settings today name an OpenRouter model: on DeepSeek's API that is deepseek-flash.
  await drain(lessonWriterFromEnv({OPENROUTER_API_KEY: 'router', VOICE_BOARD_API_KEY: 'board', VOICE_LESSON_THINK_MODEL: 'deepseek/deepseek-v4.1-flash', VOICE_LESSON_THINK_REASONING: 'none'}, {fetchImpl}));
  await drain(lessonWriterFromEnv({VOICE_LESSON_THINK_API_KEY: 'own', VOICE_BOARD_API_KEY: 'board', VOICE_LESSON_THINK_REASONING: 'low', VOICE_BOARD_ENDPOINT: 'https://elsewhere.invalid/chat'}, {fetchImpl}));
  await drain(lessonWriterFromEnv({DEEPSEEK_API_KEY: 'ds', VOICE_LESSON_THINK_MODEL: 'deepseek-pro'}, {fetchImpl, maxTokens: 1600}));
  assert.deepEqual(requests.map(r => [new URL(r.url).host, r.body.model, r.key, r.body.thinking?.type, r.body.reasoning_effort ?? null, r.body.max_tokens]), [
    ['api.deepseek.com', 'deepseek-flash', 'Bearer board', 'disabled', null, undefined],
    ['api.deepseek.com', 'deepseek-flash', 'Bearer own', 'enabled', 'low', undefined],
    ['api.deepseek.com', 'deepseek-pro', 'Bearer ds', 'disabled', null, 1600]]);
});

test('with a gateway key the writer is the gateway\'s ultrafast model, and its fallback stays on DeepSeek\'s own API', async () => {
  const requests = [], fetchImpl = async (url, init) => { requests.push({url, body: JSON.parse(init.body), key: init.headers.authorization}); return {ok: false, status: 500}; };
  const drain = async complete => { try { for await (const _ of complete({messages: [{role: 'user', content: 'x'}]})); } catch {} };
  // Production's settings name an OpenRouter-style model for DeepSeek; the gateway does not take it.
  const env = {OPENROUTER_API_KEY: 'router', VOICE_LESSON_THINK_GATEWAY_API_KEY: 'gw', VOICE_BOARD_API_KEY: 'board', VOICE_LESSON_THINK_MODEL: 'deepseek/deepseek-v4.1-flash', VOICE_LESSON_THINK_REASONING: 'low'};
  await drain(lessonWriterFromEnv(env, {fetchImpl}));
  await drain(lessonWriterFromEnv({...env, VOICE_LESSON_THINK_REASONING: 'none'}, {fetchImpl, route: 'deepseek'}));
  await drain(lessonWriterFromEnv({VOICE_LESSON_THINK_GATEWAY_API_KEY: 'gw', VOICE_LESSON_THINK_GATEWAY_MODEL: 'vendor/other'}, {fetchImpl}));
  assert.ok(requests.every(({body}) => !('max_tokens' in body)));
  assert.equal(lessonWriterFromEnv({VOICE_LESSON_THINK_GATEWAY_API_KEY: 'gw'}, {route: 'deepseek'}), null, 'no DeepSeek key: no fallback');
  assert.deepEqual(requests.map(r => [new URL(r.url).host, r.body.model, r.key, r.body.reasoning_effort ?? null, r.body.thinking?.type ?? null]), [
    ['ai-gateway.vercel.sh', 'deepseek/deepseek-v4.1-flash-1017-ultrafast', 'Bearer gw', 'low', null],
    ['api.deepseek.com', 'deepseek-flash', 'Bearer board', null, 'disabled'],
    ['ai-gateway.vercel.sh', 'vendor/other', 'Bearer gw', null, null]]);
});
