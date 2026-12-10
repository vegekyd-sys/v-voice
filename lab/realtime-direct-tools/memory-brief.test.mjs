import test from 'node:test';
import assert from 'node:assert/strict';
import {briefText,createMemoryBrief,briefQueriesFromEnv} from './memory-brief.mjs';

// Invented people and projects only.
const QIQI={path:'memory/people/qiqi.md',score:0.45,snippet:'# 七七（林子墨）现状：大儿子，今年 5 岁，最喜欢恐龙。详见 https://example.com/x open_id ou_0123456789abcdef0123'};
const XINGHUO={path:'memory/projects/xinghuo.md',score:0.6,snippet:'# 星火系统 现状：已给两家客户上线。'};

test('a brief keeps each memory page once, best first, without addresses or ids', () => {
  const text = briefText([QIQI, XINGHUO, {...QIQI, score: 0.2}]);
  assert.match(text, /用 memory_search 查/u);
  assert.ok(text.indexOf('星火系统') < text.indexOf('七七'));
  assert.equal(text.match(/七七/gu).length, 1);
  assert.doesNotMatch(text, /https?:|ou_0123/u);
  assert.equal(briefText([]), '');
});

test('a brief stays within its budget', () => {
  const many = Array.from({length: 20}, (_, i) => ({path: `p${i}`, score: 1, snippet: '字'.repeat(300)}));
  assert.ok(briefText(many, {maxChars: 1000}).length < 1200);
});

test('without configured searches nothing is searched and the brief is empty', async () => {
  let searched = 0;
  const brief = createMemoryBrief({queries: []});
  assert.equal(brief.enabled, false);
  assert.equal(await brief.get('agent:a:feishu:group:x', async () => { searched++; return [QIQI]; }), '');
  assert.equal(searched, 0);
});

test('a brief is kept per conversation and read with that conversation\'s own search', async () => {
  const brief = createMemoryBrief({queries: ['家人', '项目']});
  const mine = await brief.get('agent:a:feishu:group:mine', async query => query === '家人' ? [QIQI] : [XINGHUO]);
  assert.match(mine, /七七/u);
  // Another conversation of the same agent gets only what its own search returns.
  const theirs = await brief.get('agent:a:feishu:group:theirs', async () => []);
  assert.equal(theirs, '');
});

test('a dial does not wait for a slow first read; the next call has it', async () => {
  let release;
  const slow = new Promise(done => { release = done; });
  const brief = createMemoryBrief({queries: ['家人'], waitMs: 20});
  const search = async () => { await slow; return [QIQI]; };
  assert.equal(await brief.get('k', search), '');
  release();
  await new Promise(done => setTimeout(done, 10));
  assert.match(await brief.get('k', search), /七七/u);
});

test('an old brief is used at once and refreshed behind it; a failed refresh keeps it', async () => {
  let clock = 0, calls = 0;
  const brief = createMemoryBrief({queries: ['家人'], ttlMs: 100, now: () => clock});
  assert.match(await brief.get('k', async () => { calls++; return [QIQI]; }), /七七/u);
  clock = 1000;
  assert.match(await brief.get('k', async () => { calls++; throw Error('down'); }), /七七/u);
  await new Promise(done => setTimeout(done, 10));
  assert.equal(calls, 2);
  assert.match(await brief.get('k', async () => []), /七七/u);
});

test('queries come from the environment as a JSON array of strings', () => {
  assert.deepEqual(briefQueriesFromEnv({}), []);
  assert.deepEqual(briefQueriesFromEnv({VOICE_MEMORY_BRIEF_QUERIES: '["a","b"]'}), ['a', 'b']);
  assert.throws(() => briefQueriesFromEnv({VOICE_MEMORY_BRIEF_QUERIES: '{"a":1}'}));
});
