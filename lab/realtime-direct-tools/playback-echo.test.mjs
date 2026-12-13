import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createPlaybackText,playbackEchoAfterLike,playbackEchoLike} from './playback-echo.mjs';

// Invented replies and utterances; no words from real calls.
const reply = '海边的灯塔晚上会一闪一闪地亮，给远处的船指路。';

test('a short scrap of the reply being played is taken for V\'s own voice', () => {
  for (const heard of ['灯塔', '一闪一闪', '指路。', '远处的船', '亮灯']) assert.equal(playbackEchoLike(heard, reply), true, heard);
});

test('a short scrap mostly from the reply, misheard in one character, is still echo', () => {
  assert.equal(playbackEchoLike('灯塔晚尚', reply), true);
});

test('real interruptions keep interrupting', () => {
  // Longer than a scrap, unrelated, or an explicit request to stop.
  for (const heard of ['那灯塔是谁修的呀', '换个故事', '我想吃苹果', '停', '等一下', '不对不对', '别说了', '暂停', 'stop', 'wait a moment'])
    assert.equal(playbackEchoLike(heard, reply), false, heard);
});

test('nothing is echo without a reply or without words', () => {
  assert.equal(playbackEchoLike('灯塔', ''), false);
  assert.equal(playbackEchoLike('灯塔', undefined), false);
  assert.equal(playbackEchoLike('  。', reply), false);
});

test('Latin words are compared as words, not letters', () => {
  const english = 'The lighthouse blinks at night to guide the ships.';
  assert.equal(playbackEchoLike('guide the ships', english), true);
  assert.equal(playbackEchoLike('play some music', english), false);
});

test('what V is saying now follows a streamed reply and a lesson caption', () => {
  const playing = createPlaybackText();
  playing.observe('好，', {responseId: 'ack'}); playing.observe('我讲讲。', {responseId: 'ack'});
  assert.equal(playing.text, '好，我讲讲。');
  // The lesson is spoken by the service: one caption, a source, no response id.
  playing.observe('悬崖上有一座白灯塔，守塔人每晚点灯。', {final: true, source: 'V-backend-summary'});
  assert.equal(playing.text, '悬崖上有一座白灯塔，守塔人每晚点灯。');
  assert.equal(playbackEchoLike('好，悬崖上。', playing.text), true, 'the first words of the lesson, heard back');
  playing.observe('部分字幕', {source: 'task-progress'});
  assert.equal(playing.text, '悬崖上有一座白灯塔，守塔人每晚点灯。', 'a partial caption is not what is playing');
  playing.observe('新的回答', {responseId: 'next'});
  assert.equal(playing.text, '新的回答');
});

test('after V stopped, V\'s whole line heard back is echo; the caller picking up a word or two of it is not', async () => {
  const { playbackEchoAfterLike } = await import('./playback-echo.mjs');
  const line = '因为每趟只能采几十毫克花蜜，积少成多，所以总里程特别长。';
  assert.equal(playbackEchoAfterLike('因为每趟只能采几十毫克花蜜积少成多所以总里程特别长', line), true);
  assert.equal(playbackEchoAfterLike('那你说说蜜蜂一天飞多远', line), false);
  assert.equal(playbackEchoAfterLike('我一般泡水喝', '你平时会用蜂蜜泡水还是抹面包？'), false);
  assert.equal(playbackEchoAfterLike('等一下，总里程特别长是多长', line), false, 'an explicit interruption is never echo');
  assert.equal(playbackEchoAfterLike('因为每趟只能采几十毫克花蜜', ''), false);
});

test('a request to stop said over V\'s whole line is still the caller\'s; V\'s own 「不是」 is not one', async () => {
  const { playbackEchoAfterLike } = await import('./playback-echo.mjs');
  const line = '蜜蜂采回来的不是蜜，是花蜜，主要成分是水和糖。';
  assert.equal(playbackEchoAfterLike('蜜蜂采回来的不是蜜是花蜜主要成分是水和糖', line), true);
  assert.equal(playbackEchoAfterLike('等一下蜜蜂采回来的不是蜜是花蜜主要成分是水和糖', line + '等'), false);
});

test('after V stopped, a scrap is the caller\'s: the end of a sentence cut in two, a 「我」, a 「好」', async () => {
  const { playbackEchoAfterLike } = await import('./playback-echo.mjs');
  const recent = '要不要我再补一个小例子，比如拿手电筒照过晃动的热气？好，我讲讲。彩虹是阳光被雨滴折射形成的。';
  for (const scrap of ['成的。', '我', '好我讲讲', '我要去']) assert.equal(playbackEchoAfterLike(scrap, recent), false, scrap);
  // Common pairs of characters in V's lines do not make a sentence of the caller's into echo.
  assert.equal(playbackEchoAfterLike('彩虹为什么是弯的呢', recent), false);
});

test('after V stopped, a caller answering V\'s question with an option from it is the caller, however much of it is V\'s words', async () => {
  const { playbackEchoAfterLike } = await import('./playback-echo.mjs');
  // Made-up lines.
  const rooms = '好的，我帮你看一下明天下午三点的会议室。你想要大会议室还是小会议室？';
  for (const answer of ['小会议室吧', '要小会议室', '我想要大会议室', '对明天下午三点', '就要大会议室吧']) assert.equal(playbackEchoAfterLike(answer, rooms), false, answer);
  const dishes = '今晚可以做红烧肉，也可以做糖醋排骨，你想学哪个？';
  for (const answer of ['糖醋排骨的做法', '做糖醋排骨吧', '我想学红烧肉']) assert.equal(playbackEchoAfterLike(answer, dishes), false, answer);
  // V's own lines heard back still are echo: across a clause, a clause that ends a sentence (its first words lost),
  // or a long stretch with the numbers heard differently.
  assert.equal(playbackEchoAfterLike('好的我帮你看一下明天下午三点的会议室', rooms), true);
  assert.equal(playbackEchoAfterLike('帮你看一下明天下午三点的会议室', rooms), true);
  assert.equal(playbackEchoAfterLike('也可以做糖醋排骨你想学哪个', dishes), true);
  assert.equal(playbackEchoAfterLike('现在是上海时间晚上9:46', '周末去看展吧。现在是上海时间晚上九点四十六分。'), true);
});

test('V\'s words heard back written with other characters of the same sound are still V\'s; other words are not', () => {
  // A name in V's greeting and a shop in V's list, each written another way by the recognizer.
  assert.equal(playbackEchoAfterLike('小雨，我在呢。', '晓宇，我在呢，怎么啦？'), true);
  assert.equal(playbackEchoAfterLike('想便宜点可以去城南一家。', '附近有三家。想便宜点可以去城南亦家，人均四十。'), true);
  // A scrap of a few characters is compared as written: by sound 「行」 would be in nearly any reply.
  assert.equal(playbackEchoLike('行', '我们先去星湖公园散步。'), false);
  // A correction differs in sound, not only in writing: the caller's.
  assert.equal(playbackEchoAfterLike('明天下午四点开会', '好的，明天下午三点开会。'), false);
  // A character read two ways is read in its words.
  assert.equal(playbackEchoAfterLike('银行几点关门呀', '行了，银行五点关门。'), false);
});

test('speech indexes are private to a call and track captions including corrections and adjacent replies', () => {
  const a = createPlaybackText(), b = createPlaybackText();
  for (const [id, text, final] of [['a','白鹭站在',false],['a','湖边。',false],['a','白鹿站在湖边。',true],['b','湖边有小船。',true]]) {
    a.observe(text,{responseId:id,final});
    for (const heard of ['白鹿','白鹭站在湖边','白鹿站在湖边湖边有小船','湖边有小船','先停一下']) {
      assert.equal(a.echo(heard), playbackEchoLike(heard,a.text));
      assert.equal(a.echo(heard,{after:true}), playbackEchoAfterLike(heard,a.recent));
      assert.equal(b.echo(heard,{after:true}), false);
    }
  }
  assert.equal(a.echo('白鹿站在湖边',{after:true}),true);
  assert.equal(a.echo('白鹿'),false);
});
