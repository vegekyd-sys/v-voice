import {scriptedUltra} from '../../scripts/candidate/scripted-ultra.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createUltraSpeech, ultraChatFromEnv, UltraVoiceBridge, createSpeechChunker, createThoughtFilter, createHintSplitter, chatTools, createUltraChat, ULTRA_SPEECH_RULES, ULTRA_OWN_WORDS_RULES, ULTRA_BOARD_HINT_RULES} from './ultra-voice-provider.mjs';
import {boardSkills} from '../gpt-live-h5/board-director.mjs';
import {modelTraits, RELAY_MODELS} from './capabilities.mjs';

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

// Invented call content only.
const SEARCH = {type: 'function', name: 'web_search', description: '上网查', parameters: {type: 'object', properties: {query: {type: 'string'}}}};
const LESSON = {type: 'function', name: 'explain_on_board', parameters: {type: 'object'}};
function harness({replies = [], playbackEcho = () => false, scripted = () => false, ttsMs = 1, options = {}, tools = [SEARCH, LESSON]} = {}) {
  const events = [], audio = [], transcripts = [], calls = [], clears = [], done = [], requests = [];
  let asrOptions = null;
  const scriptChat = ({messages, tools, signal, maxTokens}) => {
    const script = replies[requests.length] ?? [{type: 'text', text: '好的。'}];
    requests.push({messages, tools, signal, maxTokens});
    return (async function* () {
      for (const item of script) {
        if (item.wait) { await tick(item.wait); continue; }
        if (signal?.aborted) return;
        yield item;
      }
    })();
  };
  const commands = replies.flat().flatMap(item => item.calls ?? []);
  const chat = commands.length ? scriptedUltra(createUltraChat, scriptChat) : scriptChat;
  tools = [...tools, ...[...new Set(commands.map(c => c.name))].filter(name => !tools.some(t => t.name === name)).map(name => ({name}))];
  const speak = async (text, {onPcm, signal}) => { await tick(ttsMs); if (!signal?.aborted) onPcm(Buffer.from(Array.from(text).map((_, i) => i % 256))); };
  const request = {instructions: '你是 V。', tools, ...(options.boardNotes ? {onBoardNotes: options.boardNotes, boardSkills} : {}), ...(options.hintRules ? {boardHintRules: options.hintRules} : {}), ...(options.wordless ? {wordless: options.wordless} : {}), ...(options.floorAnswer ? {onFloorAnswer: options.floorAnswer} : {}),
    inputSampleRate: 16000,
    onEvent: e => events.push(e), onAudio: (pcm, meta) => audio.push({pcm, ...meta}), onTranscript: (role, text, final, source, meta) => transcripts.push({role, text, final, source, ...meta}),
    onToolCall: call => calls.push(call), onClearAudio: (reason, meta) => clears.push({reason, ...meta}), onResponseDone: e => done.push(e),
    isPlaybackEcho: playbackEcho, scriptedPlaying: scripted, onDiagnostic: e => events.push({diagnostic: e})};
  const bridge = new UltraVoiceBridge(request, {chat, speak, speculateMs: 0, now: () => performance.now(), ...options,
    createAsr: o => { asrOptions = o; return {connect: async () => {}, append: () => {}, close: () => {}}; }});
  let end = 0;
  const say = (text, {final = true} = {}) => { end += 1000; bridge.heard({body: {result: {utterances: [{text, definite: final, end_time: final ? end : end + 500}]}}}); if (!final) end -= 1000; };
  return {bridge, events, audio, transcripts, calls, clears, done, requests, say, asrOptions: () => asrOptions};
}

import {rub, vowel, pcm, reseed} from '../../scripts/candidate/noise-sounds.mjs';
test('the chunker says the first clause early and later ones by sentence', () => {
  const chunker = createSpeechChunker();
  assert.deepEqual(chunker.push('好呀，我在'), []);
  assert.deepEqual(chunker.push('呢。今天想聊'), ['好呀，我在呢。']);
  assert.deepEqual(chunker.push('点什么？'), []);
  assert.deepEqual(chunker.flush(), ['今天想聊点什么？']);
  const first = createSpeechChunker();
  assert.deepEqual(first.push('我觉得可以先不推迟，'), ['我觉得可以先不推迟，']);
  assert.deepEqual(createSpeechChunker().push('**先说结论**：可以。'), ['先说结论：']);
  assert.deepEqual(createSpeechChunker().flush(), []);
});

test('speech hard limit does not split a streamed English word across TTS requests', () => {
  for (const chunks of [['The fox was ca','ptured.'],['The fox was captured.']]) {
    const c = createSpeechChunker({max:11});
    assert.deepEqual([...chunks.flatMap(x=>c.push(x)),...c.flush()],['The fox was',' captured.']);
  }
  const c = createSpeechChunker({max:4});
  assert.deepEqual(c.push('这是中文没有空格'),['这是中文','没有空格']);
  assert.deepEqual(c.push('abcdefgh'),['abcd','efgh']);
});

test('ASR tail uses the input clock', async () => {
  const h = harness();
  await h.bridge.connect();
  h.bridge.sendAudio(Buffer.alloc(16000 * 2 * 1.5));
  h.say('还有其他选择吗');
  await settle();
  assert.equal(h.events.find(e=>e.diagnostic?.stage==='ultra-input').diagnostic.asrTailMs,500);
  h.bridge.close();
});

test('tools reach Ultra as chat functions; the speech rules follow the call instructions', () => {
  const [tool] = chatTools([{type: 'function', name: 'end_call', description: '挂断', parameters: {type: 'object'}}]);
  assert.deepEqual([tool.name, tool.description, tool.inputSchema], ['end_call', '挂断', {type: 'object'}]);
  const h = harness();
  assert.ok(h.bridge.instructions.startsWith('你是 V。'));
  assert.ok(h.bridge.instructions.endsWith(ULTRA_SPEECH_RULES));
});

test('without a lesson tool Ultra is told to explain and discuss in its own words', () => {
  const h = harness({tools: [SEARCH]});
  assert.ok(h.bridge.instructions.includes(ULTRA_SPEECH_RULES));
  assert.ok(h.bridge.instructions.endsWith(ULTRA_OWN_WORDS_RULES));
  assert.equal(modelTraits('ultra').explains, 'speech');
});

test('what the page put up on the question reaches the next answer, in order', async () => {
  const h = harness({tools: [SEARCH]});
  await h.bridge.connect();
  h.bridge.boardOpening(['太阳', '月亮', '地球', '', 'x'.repeat(30)]);
  h.say('月亮为什么有圆缺');
  await settle();
  const notes = h.requests[0].messages.filter(m => m.role === 'system').map(m => m.content);
  assert.ok(notes.some(note => note.includes('太阳、月亮、地球') && !note.includes('xxxx')));
  h.bridge.boardOpening([]);
  assert.equal(h.bridge.history.filter(m => m.role === 'system').length, 1);
});

test('a caller turn is answered and said in order, with its words recorded', async () => {
  const h = harness({replies: [[{type: 'reasoning'}, {type: 'text', text: '可以呀，'}, {type: 'text', text: '我们先看看日程。'}, {type: 'usage', usage: {promptTokens: 100, completionTokens: 20}}]]});
  await h.bridge.connect();
  assert.equal(h.asrOptions().endWindowMs, 400);
  h.say('明天下午有空吗', {final: false});
  h.say('明天下午有空吗');
  await settle();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.requests[0].messages.at(-1), {role: 'user', content: '明天下午有空吗'});
  assert.deepEqual(h.transcripts.filter(t => t.role === 'user').map(t => t.text), ['明天下午有空吗']);
  const assistant = h.transcripts.filter(t => t.role === 'assistant');
  assert.deepEqual(assistant.filter(t => !t.final).map(t => t.text), ['可以呀，我们先看看日程。']);
  assert.equal(assistant.find(t => t.final).text, '可以呀，我们先看看日程。');
  assert.ok(h.audio.length >= 1);
  assert.equal(h.done.at(-1).status, 'completed');
  const report = h.events.find(e => e.diagnostic?.stage === 'ultra-turn').diagnostic;
  assert.equal(report.chars, 12);
  assert.ok(Number.isFinite(report.speechEndToFirstAudioMs));
  assert.deepEqual(h.bridge.history.map(m => m.role), ['user', 'assistant']);
});

test('a partial that stays the same starts the answer; a different final starts it again', async () => {
  const h = harness({options: {speculateMs: 5}, replies: [[{type: 'text', text: '第一种。'}], [{type: 'text', text: '第二种。'}]]});
  await h.bridge.connect();
  h.say('周末去哪', {final: false});
  await tick(20);
  assert.equal(h.requests.length, 1);
  h.say('周末去哪？');
  await settle();
  assert.equal(h.requests.length, 1);
  assert.equal(h.events.find(e => e.diagnostic?.stage === 'ultra-turn').diagnostic.speculated, true);

  h.say('那下周呢', {final: false});
  await tick(20);
  assert.equal(h.requests.length, 2);
  h.say('那下周呢去哪里');
  await settle();
  assert.equal(h.requests.length, 3);
  assert.equal(h.requests[1].signal.aborted, true);
  assert.deepEqual(h.events.filter(e=>e.diagnostic?.stage==='ultra-input').map(e=>e.diagnostic.draftsStarted), [1,1]);
  assert.deepEqual(h.requests[2].messages.at(-1), {role: 'user', content: '那下周呢去哪里'});
});

test('the caller speaking over V stops V; a short backchannel and V\'s own echo do not', async () => {
  const h = harness({playbackEcho: text => text === '我们先', replies: [[{type: 'text', text: '我们先说第一件事。'}, {wait: 200}, {type: 'text', text: '然后第二件。'}]]});
  await h.bridge.connect();
  h.say('讲讲计划');
  await tick(20);
  assert.equal(h.bridge.replyOpen(), true);
  h.say('嗯', {final: false});
  h.say('我们先', {final: false});
  assert.equal(h.clears.length, 0);
  h.say('等一下我想', {final: false});
  assert.equal(h.clears.length, 1);
  assert.equal(h.clears[0].reason, 'barge-in');
  await settle();
  assert.equal(h.done[0].status, 'cancelled');
  assert.ok(h.bridge.history.some(m => m.role === 'assistant' && m.content.includes('被打断')) || h.bridge.mergeNext === '讲讲计划');
});

test('a short word over V is never dropped: over V\'s speech Ultra weighs it, V going on meanwhile', async () => {
  const h = harness({scripted: () => true, replies: [[{type: 'text', text: '先说第一件事。'}, {wait: 150}, {type: 'text', text: '然后第二件。'}], [{type: 'text', text: '好，那就这么定。'}]]});
  await h.bridge.connect();
  h.say('讲讲计划');
  await tick(20);
  h.say('可以');
  await tick(10);
  assert.equal(h.clears.length, 0, 'V goes on while it is weighed');
  assert.equal(h.requests.length, 2, 'Ultra is asked about it');
  assert.deepEqual(h.transcripts.filter(t => t.role === 'user').map(t => [t.text, Boolean(t.backchannel || t.playbackEcho)]), [['讲讲计划', false], ['可以', false]]);
});

test('what Ultra made of words over V is recorded by kind, never by its words', async () => {
  for (const [reply, kind] of [['-', 'dash'], ['好，我停下，你说。', 'words'], ['…', 'ellipsis']]) {
    const h = harness({scripted: () => true, replies: [[{type: 'text', text: '先说第一件事。'}, {wait: 200}, {type: 'text', text: '然后第二件。'}], [{type: 'text', text: reply}]]});
    await h.bridge.connect();
    h.say('讲讲计划');
    await tick(20);
    h.say('停一下停一下');
    await settle(); await tick(250);
    const floor = h.events.find(e => e.diagnostic?.stage === 'ultra-floor')?.diagnostic;
    assert.equal(floor?.kind, kind, reply);
    assert.equal(floor.after, false);
    assert.ok(!JSON.stringify(floor).includes('停'));
  }
});

test('a short burst over V said all at once ("嘿嘿嘿") goes to the floor judge, not straight over V', async () => {
  const h = harness({scripted: () => true, replies: [[{type: 'text', text: '先说第一件事。'}, {wait: 200}, {type: 'text', text: '然后第二件。'}], [{type: 'text', text: '-'}]]});
  await h.bridge.connect();
  h.say('讲讲计划');
  await tick(20);
  h.say('嘿嘿嘿');
  await tick(10);
  assert.equal(h.clears.length, 0, 'V is not cut while the judge weighs it');
  assert.equal(h.requests.length, 2);
  h.bridge.floorVerdict('dropped');
  await settle(); await tick(250);
  assert.equal(h.done[0].status, 'completed');
});

test('over V\'s speech, V\'s own reply says whether the words were for it: words for V, or "-" for side talk', async () => {
  for (const [reply, toV] of [['好，换一台蓝色的。', true], ['-', false]]) {
    const answers = [];
    const h = harness({scripted: () => true, options: {floorAnswer: value => answers.push(value)},
      replies: [[{type: 'text', text: '先说第一件事。'}, {wait: 200}, {type: 'text', text: '然后第二件。'}], [{type: 'text', text: reply}]]});
    assert.equal(h.bridge.answersFloor, true);
    await h.bridge.connect();
    h.say('讲讲计划');
    await tick(20);
    h.say('换成蓝色的那台吧');
    await settle();
    assert.deepEqual(answers, [toV]);
  }
  assert.equal(harness().bridge.answersFloor, false);
});

test('words not said to V ("-") are not answered and not joined to the next turn', async () => {
  const h = harness({replies: [[{type: 'text', text: '-'}], [{type: 'text', text: '好的。'}]]});
  await h.bridge.connect();
  h.say('爸爸你看这个');
  await settle();
  assert.equal(h.audio.length, 0);
  assert.equal(h.bridge.mergeNext, null);
  h.say('今天几号');
  await settle();
  assert.deepEqual(h.requests[1].messages.at(-1), {role: 'user', content: '今天几号'});
});

test('picture hints are split from the words: each closes a line, a leading title names the page', () => {
  const h = createHintSplitter();
  const out = [h.push('〔标题：彩虹〕彩虹是阳光'), h.push('被水滴折射。〔photo：雨后彩'), h.push('虹〕所以是弯的。〔draw：圆弧〕'), h.push('就这样。')];
  assert.equal(out.map(o => o.speech).join(''), '彩虹是阳光被水滴折射。所以是弯的。就这样。');
  assert.deepEqual(out[2].lines, [{say: '彩虹是阳光被水滴折射。', show: 'photo：雨后彩虹'}, {say: '所以是弯的。', show: 'draw：圆弧'}]);
  assert.equal(h.title, '彩虹');
  assert.deepEqual(h.flush().at(-1), {say: '就这样。', show: ''});
  const open = createHintSplitter();
  assert.equal(open.push('好的。〔photo：没写完').speech, '好的。');
  assert.deepEqual(open.flush(), [{say: '好的。', show: ''}]);
});

test('with a board that takes hints, Ultra writes them; they reach the board and are never said', async () => {
  const noted = [];
  const h = harness({tools: [SEARCH], options: {boardNotes: notes => noted.push(notes)},
    replies: [[{type: 'text', text: '彩虹是阳光被水滴折射。〔photo：雨后彩虹〕'}, {wait: 20}, {type: 'text', text: '所以看起来是弯的。〔draw：圆弧〕'}]]});
  assert.ok(h.bridge.instructions.includes(ULTRA_BOARD_HINT_RULES));
  await h.bridge.connect();
  h.say('彩虹为什么是弯的');
  await settle(); await tick(40);
  assert.deepEqual(h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text), ['彩虹是阳光被水滴折射。所以看起来是弯的。']);
  assert.ok(!h.bridge.history.at(-1).content.includes('〔'));
  assert.deepEqual(noted.map(n => [n.partial, n.lines.length, n.ask]), [[true, 1, '彩虹为什么是弯的'], [false, 2, '彩虹为什么是弯的']]);
  // Without such a board (or with a lesson tool) there are no hint rules.
  assert.ok(!harness({tools: [SEARCH]}).bridge.instructions.includes(ULTRA_BOARD_HINT_RULES));
  assert.ok(!harness({options: {boardNotes: () => {}}}).bridge.instructions.includes(ULTRA_BOARD_HINT_RULES));
});

test('an unillustrated long answer gets the main reminder without inheriting the writer policy', async () => {
  const h = harness({tools: [SEARCH], options: {boardNotes: () => {}, hintRules: '虚构的冗长画面说明'},
    replies: [[{type: 'text', text: '火车先是马拉的。后来装上了蒸汽机。再后来用上了电。'}]]});
  assert.ok(h.bridge.instructions.includes('〔model：') && !h.bridge.instructions.includes('虚构的冗长'));
  assert.doesNotMatch(h.bridge.instructions, /〔画面提示〕/);
  assert.match(h.bridge.instructions, /整个讲解就用一个 model 当主图/);
  assert.doesNotMatch(h.bridge.instructions, /八十字以内|只讲三四个|零件的支点/);
  await h.bridge.connect();
  h.say('火车怎么来的');
  await settle();
  assert.deepEqual(h.bridge.history.map(m => m.role), ['user', 'assistant', 'system']);
  assert.equal(h.bridge.history.at(-1).boardReminder, true);
});

test('a short answer with no hints sends the board nothing', async () => {
  const noted = [];
  const h = harness({tools: [SEARCH], options: {boardNotes: notes => noted.push(notes)}, replies: [[{type: 'text', text: '四十二。'}]]});
  await h.bridge.connect();
  h.say('十七加二十五');
  await settle();
  assert.equal(noted.length, 0);
});

test('thinking that leaks into the text is never said', async () => {
  const f = createThoughtFilter();
  assert.deepEqual([f.push('</system用户问的是按钮。'), f.push('我要查。</thi'), f.push('nk我查一下。')].map(o => o.text).join(''), '我查一下。');
  assert.equal(f.leaked, true);
  const open = createThoughtFilter();
  assert.equal(open.push('<think>先想想').text + open.flush(), '');
  assert.equal(open.leaked, true);
  const plain = createThoughtFilter();
  assert.equal(plain.push('一加一<').text + plain.push('二吗？').text + plain.flush(), '一加一<二吗？');
  assert.equal(plain.leaked, false);
  const late = createThoughtFilter();
  assert.equal(late.push('好的。').text, '好的。');
  assert.deepEqual(late.push('我想一下</think>查到了。'), {text: '查到了。', reset: true});
  const h = harness({replies: [[{type: 'text', text: '</system用户问按钮。'}, {type: 'text', text: '要查。</think'}, {type: 'text', text: '我查一下。'}]]});
  await h.bridge.connect();
  h.say('按哪个键');
  await settle();
  assert.deepEqual(h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text), ['我查一下。']);
  assert.equal(h.bridge.history.at(-1).content, '我查一下。');
  assert.ok(h.events.some(e => e.diagnostic?.stage === 'ultra-thought-dropped'));
});

test('a tool round: the short line is said, the call goes out, and the answer follows it without cutting it', async () => {
  const h = harness({replies: [
    [{type: 'text', text: '好，我查一下。'}, {type: 'tools', calls: [{id: 'c1', name: 'web_search', args: {"query":"周末天气"}}]}],
    [{type: 'text', text: '周末是晴天。'}]]});
  await h.bridge.connect();
  h.say('周末天气怎么样');
  await settle();
  assert.deepEqual(h.calls, [{callId: 'c1', name: 'web_search', args: {query: '周末天气'}}]);
  h.bridge.submitToolResult('c1', {result: '晴'});
  await settle();
  assert.equal(h.requests.length, 2);
  const messages = h.requests[1].messages;
  assert.equal(messages.at(-2).tool_calls[0].function.name, 'web_search');
  assert.deepEqual(messages.at(-1), {role: 'tool', tool_call_id: 'c1', content: '{"result":"晴"}'});
  assert.equal(messages.at(-2).content,'好，我查一下。');
  assert.equal(h.clears.length, 0);
  assert.deepEqual(h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text), ['好，我查一下。', '周末是晴天。']);
});

test('words said while a lookup is out are answered once, with its result, not before it and again after', async () => {
  const h = harness({replies: [[{type: 'text', text: '我看看。'}, {type: 'tools', calls: [{id: 'c2', name: 'web_search', args: {}}]}], [{type: 'text', text: '今天晴，明天有雨。'}]]});
  await h.bridge.connect();
  h.say('查一下天气');
  await settle();
  h.say('顺便看看明天');
  await settle();
  assert.equal(h.requests.length, 1, 'waits for the result');
  h.bridge.submitToolResult('c2', {result: '今天晴，明天雨'});
  await settle();
  assert.equal(h.requests.length, 2, 'one round for both');
  const messages = h.requests[1].messages;
  const at = messages.findIndex(m => m.tool_calls);
  assert.equal(messages[at + 1].role, 'tool');
  assert.ok(messages.some(m => m.role === 'user' && m.content === '顺便看看明天'));
});

test('a lookup that does not come back in time: the words are answered without it, sent as running', async () => {
  const h = harness({options: {toolWaitMs: 50}, replies: [[{type: 'text', text: '我看看。'}, {type: 'tools', calls: [{id: 'c3', name: 'web_search', args: {}}]}], [{type: 'text', text: '好的。'}]]});
  await h.bridge.connect();
  h.say('查一下');
  await settle();
  h.say('顺便看看明天');
  await tick(80); await settle();
  const messages = h.requests[1].messages;
  const at = messages.findIndex(m => m.tool_calls);
  assert.match(messages[at + 1].content, /running/);
  assert.deepEqual(messages.at(-1), {role: 'user', content: '顺便看看明天'});
});

test('a tool result after V already answered with the call: "-" says nothing, and nothing is said twice', async () => {
  const h = harness({replies: [[{type: 'text', text: '双击机身的键就行。'}, {type: 'tools', calls: [{id: 'c4', name: 'process', args: {}}]}], [{type: 'text', text: '- 双击机身的键就行。'}]]});
  await h.bridge.connect();
  h.say('怎么切到 USB');
  await settle();
  h.bridge.submitToolResult('c4', {error: 'no such tool'});
  await settle();
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text), ['双击机身的键就行。']);
});

const searchRound = [{type:'tools',calls:[{id:'pending',name:'web_search',args: {"query":"天气"}}]}];
const wordsOf = h => h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text);
const advance = async (t, ms = 0) => {
  t.mock.timers.tick(ms);
  await new Promise(resolve => setImmediate(resolve));
};

test('acoustic pauses start one draft; neither active speech nor a lagging fragment starts a request', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10000});
  const h = harness({options: {now: Date.now, speculateMs: 100}, replies: [searchRound]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  const voice = () => h.bridge.sendAudio(pcm(vowel(0.2, -24, 160)));
  const quiet = () => h.bridge.sendAudio(Buffer.alloc(320 * 20));
  voice();
  h.bridge.partial('查一', {start:0, end:200});
  await advance(t, 100);
  assert.equal(h.requests.length, 0, 'still talking');
  voice();
  quiet();
  await advance(t, 100);
  assert.equal(h.requests.length, 0, 'newer words are already in the audio');
  h.bridge.partial('查一下天气', {start:0, end:400});
  await advance(t, 100);
  assert.equal(h.requests.length, 1);
  assert.equal(h.calls.length, 0);
  h.bridge.utteranceEnded('查一下天气。', {start:0, end:400});
  await advance(t);
  assert.equal(h.calls.length, 1);
  assert.equal(h.requests.length, 1);
});

test('a final during voiced audio always goes through immediately, even on short utterances', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10000});
  const h = harness({options: {now:Date.now, speculateMs:100}});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.bridge.sendAudio(pcm(vowel(0.2, -25, 160)));
  h.bridge.partial('好', {start:0, end:200});
  await advance(t, 100);
  assert.equal(h.requests.length, 0);
  h.bridge.utteranceEnded('好。', {start:0, end:200});
  assert.equal(h.requests.length, 1);
  await advance(t);
  await advance(t, 1);
  h.bridge.sendAudio(Buffer.alloc(6400));
  assert.equal(h.requests.length, 1);
  assert.deepEqual(wordsOf(h), ['好的。']);
});

for (const streaming of [true,false]) test('a correction between written words and first sound retracts the unheard draft, streaming='+streaming, async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h = harness({options:{now:Date.now}, ttsMs:300, replies:[
    [{type:'text',text:'那我先查一查杭州。'}, ...(streaming ? [{wait:200}, ...searchRound] : [])],
    [{type:'text',text:'好，改成成都。'}],
  ]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('查一下杭州。');
  await advance(t);
  await advance(t,100);
  h.say('不',{final:false});
  await advance(t,300);
  assert.deepEqual(wordsOf(h), []);
  assert.equal(h.calls.length, 0);
  assert.equal(h.audio.length, 0);
  h.say('不，改成成都。');
  await advance(t);
  await advance(t,300);
  assert.deepEqual(wordsOf(h), ['好，改成成都。']);
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.requests[1].messages.filter(m=>m.role==='user').map(m=>m.content), ['查一下杭州。不，改成成都。']);
  assert.equal(h.requests[1].messages.some(m=>m.role==='assistant'),false);
  assert.equal(h.calls.length, 0);
});

test('a result arriving in the middle of a follow-up listens to the final, then answers both once', async t => {
  const h = harness({replies:[searchRound, [{type:'text',text:'成都周五晴。'}]]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('查查成都天气');
  await settle();
  h.say('我指', {final:false});
  h.bridge.submitToolResult('pending',{result:'周五晴'});
  await settle();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(wordsOf(h), []);
  h.say('我指周五');
  await settle();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].messages.findLast(m=>m.role==='user').content, '我指周五');
  assert.match(h.requests[1].messages.find(m=>m.role==='tool').content, /周五晴/);
  assert.deepEqual(wordsOf(h), ['成都周五晴。']);
});

test('a long-running tool leaves the conversation open and its late result follows, never races, a reply', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h = harness({options:{now:Date.now},replies:[searchRound,
    [{wait:550},{type:'text', text:'带把伞就行。'}], [{type:'text', text:'对了，成都周五有雨。'}]]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('查一下成都的天气');
  await advance(t);
  await advance(t, 5000);
  h.say('那我现在怎么收拾行李？');
  await advance(t);
  assert.equal(h.requests.length, 2, 'the tool is already slow, no additional wait');
  assert.match(h.requests[1].messages.find(m=>m.role==='tool').content, /running/);
  await advance(t,100);
  h.bridge.submitToolResult('pending',{result:'周五有雨'});
  await advance(t);
  assert.equal(h.requests.length, 2, 'do not run two simultaneous answers');
  await advance(t,450);
  await advance(t,1);
  await advance(t,1);
  assert.equal(h.requests.length, 3);
  assert.ok(h.requests[2].messages.some(m=>m.role==='assistant'&&m.content==='带把伞就行。'));
  assert.deepEqual(wordsOf(h), ['带把伞就行。','对了，成都周五有雨。']);
  assert.equal(h.calls.length, 1);
  await advance(t, 12000);
  assert.equal(h.requests.length, 3);
});

test('a fast result can join the new question, but cannot hold it for seconds', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h = harness({options:{now:Date.now},replies:[searchRound,[{type:'text',text:'当然。'}]]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('查一下天气');
  await advance(t);
  h.say('能聊点别的吗？');
  await advance(t, 150);
  assert.equal(h.requests.length, 1);
  await advance(t, 350);
  assert.equal(h.requests.length, 2);
  await advance(t, 1);
  assert.deepEqual(wordsOf(h), ['当然。']);
});

test('an interruption and the result that came while hearing it produce one answer, not another result turn', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h = harness({options:{now: Date.now}, scripted:()=>true, replies:[
    [{type:'text',text:'我查一下天气。'}, ...searchRound], [{type:'text',text:'周五下雨。'}],
  ]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('那天气呢？');
  await advance(t);
  await advance(t,1);
  h.bridge.playbackState(true);
  h.say('等等',{final:false});
  h.bridge.submitToolResult('pending', {result:'周五下雨'});
  await advance(t);
  h.say('等等，我是说周五。');
  await advance(t);
  h.bridge.playbackState(false);
  await advance(t,1);
  await advance(t,1);
  assert.equal(h.requests.length, 2);
  assert.deepEqual(wordsOf(h), ['我查一下天气。','周五下雨。']);
});

test('a fresh lookup answers while an earlier picture is still rendering; each parallel set answers once', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10000});
  const h = harness({options: {now: Date.now}, replies: [
    [{type:'tools',calls:[{id:'image', name:'create_visual', args: {}}]}],
    [{type:'tools',calls:['today','tomorrow'].map(id=>({id, name:'web_search', args: {}}))}],
    [{type:'text',text:'今天晴，明天有雨。'}],
    [{type:'text',text:'好，图也出来了。'}],
  ]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('画一只小猫。');
  await advance(t);
  await advance(t, 5000);
  h.say('顺便查一下今明两天的天气？');
  await advance(t);
  h.bridge.submitToolResult('tomorrow', {result:'雨'});
  await advance(t);
  assert.equal(h.requests.length, 2);
  h.bridge.submitToolResult('today', {result:'晴'});
  await advance(t);
  await advance(t, 1);
  assert.deepEqual(wordsOf(h), ['今天晴，明天有雨。']);
  assert.equal(h.bridge.toolsOut(), true);
  h.bridge.submitToolResult('image', {result:'图片已显示'});
  await advance(t);
  await advance(t, 1);
  assert.deepEqual(wordsOf(h), ['今天晴，明天有雨。','好，图也出来了。']);
  assert.equal(h.requests.length, 4);
  assert.equal(h.calls.length, 3);
  assert.equal(h.bridge.toolsOut(), false);
});

test('repeated in-flight call IDs do not dispatch twice or strand the original answer', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h = harness({options:{now:Date.now}, replies:[
    [{type:'tools', calls:[...searchRound[0].calls,...searchRound[0].calls]}],
    searchRound, [{type:'text',text:'查到了，周五晴。'}],
  ]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('查个天气。');
  await advance(t);
  await advance(t, 2000);
  h.say('查到了吗？');
  await advance(t);
  assert.equal(h.calls.length, 1);
  h.bridge.submitToolResult('pending', {result:'晴'});
  await advance(t);
  await advance(t, 1);
  assert.deepEqual(wordsOf(h), ['查到了，周五晴。']);
  assert.equal(h.bridge.toolsOut(), false);
  assert.equal(h.requests[2].messages.filter(m=>m.role==='tool').length, 1);
});

test('a wait expiring during an echo still answers the real question exactly once', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h = harness({options:{now:Date.now}, playbackEcho:text=>text==='扬声器回声', replies:[
    searchRound, [{type:'text',text:'好，先聊别的。'}], [{type:'text',text:'- 好，先聊别的。'}],
  ]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('查个天气。');
  await advance(t);
  h.say('可以先聊别的吗？');
  await advance(t, 200);
  h.bridge.playbackState(true);
  h.say('扬', {final:false});
  await advance(t, 300);
  h.bridge.playbackState(false);
  h.say('扬声器回声');
  await advance(t);
  await advance(t, 1);
  assert.deepEqual(wordsOf(h), ['好，先聊别的。']);
  h.bridge.submitToolResult('pending', {result:'晴'});
  await advance(t);
  await advance(t, 1);
  assert.deepEqual(wordsOf(h), ['好，先聊别的。']);
});

test('parallel memory lookups have one model reply and no host speech', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10000});
  const h = harness({options: {now: Date.now}, replies: [
    [{type:'tools', calls: ['a', 'b'].map(id => ({id, name:'memory_search', args: {}}))}],
    [{type:'text', text:'之前选的是周五。'}],
  ]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('我们上次约的是哪天？');
  await advance(t);
  await advance(t, 1000);
  assert.equal(h.audio.length, 0);
  await advance(t, 400);
  await advance(t, 1);
  assert.equal(h.audio.length, 0);
  h.bridge.submitToolResult('a', {result:'周五'});
  h.bridge.submitToolResult('b', {result:'周五'});
  await advance(t);
  await advance(t, 1);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].messages.at(-1).role, 'tool');
  assert.deepEqual(wordsOf(h),['之前选的是周五。']);
  assert.deepEqual(h.clears, []);
});

for (const event of ['fast', 'ready', 'talk', 'close', 'held']) test('a late lookup has no host speech: '+event, async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10000});
  const h = harness({options: {now: Date.now}, ttsMs: 500, replies: [
    [{type:'tools', calls:[{id:'a', name:'memory_search', args: {}}]}],
    [{type:'text', text:'约的是周五。'}],
  ]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('上次约的是哪天？');
  await advance(t);
  await advance(t, event === 'fast' ? 300 : 1400);
  if (event === 'talk') h.say('等一下', {final:false});
  if (event === 'close') h.bridge.close();
  if (event === 'held') h.bridge.hold(true);
  h.bridge.submitToolResult('a', {result:'周五'});
  await advance(t);
  await advance(t, 500);
  assert.deepEqual(wordsOf(h), ['fast','ready'].includes(event) ? ['约的是周五。'] : []);
  assert.equal(h.bridge.recentTurns().some(m=>m.role==='assistant' && /记录/u.test(m.text)), false);
  assert.deepEqual(h.clears, []);
  assert.ok(!h.audio.some(a => a.source === 'tool-progress'));
});

for(const kind of ['image','video'])test(kind+' completion reaches Ultra once without a canned notice or a new instruction',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h=harness({options:{now:Date.now},replies:[
    [{type:'text',text:'好，换成蓝色。'},{type:'tools',calls:[{id:'a',name:'create_visual',args:{kind}}]}],
    [{type:'text',text:'屋顶现在是深蓝色的。'}],
  ]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('把屋顶改成蓝色');
  await advance(t);await advance(t,12000);
  assert.deepEqual(wordsOf(h),['好，换成蓝色。']);
  const result={media:{kind,id:'a1'},presentation:{shown:true}};
  h.bridge.submitToolResult('a',result);h.bridge.submitToolResult('a',result);
  await advance(t);await advance(t,1);
  assert.deepEqual(wordsOf(h),['好，换成蓝色。','屋顶现在是深蓝色的。']);
  assert.equal(h.requests.length,2);
  assert.deepEqual(h.requests[1].messages.at(-1),{role:'tool',tool_call_id:'a',content:JSON.stringify(result)});
});

test('a lesson: V says its short line, nothing more until the script, which is said word for word', async () => {
  const h = harness({replies: [[{type: 'text', text: '我想想怎么讲。'}, {type: 'tools', calls: [{id: 'L1', name: 'explain_on_board', args: {"topic":"彩虹"}}]}]]});
  await h.bridge.connect();
  h.say('彩虹是怎么来的');
  await settle();
  h.bridge.beginBackgroundTool('L1', '彩虹');
  await settle();
  assert.equal(h.requests.length, 1);
  h.bridge.completeBackgroundTool('L1', {result: '阳光照进小水滴。光在里面拐了个弯，就分成了七种颜色。'}, {spokenText: '阳光照进小水滴。光在里面拐了个弯，就分成了七种颜色。', script: true});
  await settle();
  assert.equal(h.requests.length, 1);
  const lesson = h.transcripts.filter(t => t.role === 'assistant' && t.final).at(-1);
  assert.equal(lesson.text, '阳光照进小水滴。光在里面拐了个弯，就分成了七种颜色。');
  assert.equal(lesson.source, 'injected-speech');
  assert.ok(h.audio.some(a => a.source === 'injected-speech'));
  assert.equal(h.bridge.history.at(-1).content, '阳光照进小水滴。光在里面拐了个弯，就分成了七种颜色。');
});

const DELEGATE = {type: 'function', name: 'delegate_to_v', parameters: {type: 'object', properties: {question: {type: 'string'}}}};
const meeting = '## 评审记录\n周四下午三点，松林厅，十七人。';
const taskReply = {result: meeting, spokenSummary: '周四下午三点在松林厅开会，共十七人。'};
const taskRequest = {id: 'task1', name: 'delegate_to_v', args: {question: '核对评审记录'}};
const accepted = [{type: 'text', text: '好，我去查。'}, {type: 'tools', calls: [taskRequest]}];

test('a completed delegation replaces the working receipt, even across another exchange, and is spoken once', async t => {
  const h = harness({tools: [DELEGATE], replies: [
    accepted, [{type: 'text', text: '十二。'}],
    [{type: 'text', text: taskReply.spokenSummary}], [{type: 'text', text: '松林厅。'}],
  ]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('帮我核对一下评审记录');
  await settle();
  h.bridge.beginBackgroundTool('task1', '核对评审记录', {facts: '需要等一会儿。'});
  await settle();
  h.say('七加五等于几');
  await settle();
  const pending = h.requests[1].messages.find(m => m.tool_call_id === 'task1');
  assert.equal(JSON.parse(pending.content).status, 'working');
  const before = h.audio.length;
  for (let i = 0; i < 2; ++i) h.bridge.completeBackgroundTool('task1', taskReply, {whole: true, shown: false});
  await settle();
  assert.deepEqual(wordsOf(h), ['好，我去查。', '十二。', taskReply.spokenSummary]);
  assert.ok(h.audio.length > before);
  assert.equal(h.calls.length, 1);
  assert.equal(h.requests.length, 3);
  const {messages, tools} = h.requests[2];
  assert.deepEqual(tools ?? [], []);
  assert.deepEqual(messages.map(m => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal(messages[1].content, '帮我核对一下评审记录');
  assert.ok(!JSON.stringify(messages).includes('七加五'));
  assert.equal(messages.at(-2).tool_calls[0].id, 'task1');
  assert.equal(messages.at(-1).tool_call_id, 'task1');
  assert.deepEqual(JSON.parse(messages.at(-1).content), {status: 'completed', shown: false, result: meeting});
  assert.equal(JSON.parse(pending.content).status, 'working', 'in-flight requests are immutable');
  h.say('在哪里');
  await settle();
  const next = h.requests[3];
  assert.equal(next.tools.length, 1);
  assert.deepEqual(next.messages.filter(m => m.role === 'user').map(m => m.content), ['帮我核对一下评审记录', '七加五等于几', '在哪里']);
  assert.deepEqual(next.messages.filter(m => m.role === 'assistant' && m.content).map(m => m.content),
    ['好，我去查。', '十二。', taskReply.spokenSummary]);
  assert.equal(next.messages[0].content, h.requests[0].messages[0].content);
  assert.equal(next.messages.filter(m => m.tool_call_id === 'task1').length, 1);
  assert.equal(JSON.parse(next.messages.find(m => m.tool_call_id === 'task1').content).result, meeting);
  assert.ok(!JSON.stringify(next.messages).includes('需要等一会儿'));
});

test('a report arriving with the admission acknowledgement cannot restart the waiting turn', async t => {
  const h = harness({tools: [DELEGATE], replies: [accepted, [{type: 'text', text: taskReply.spokenSummary}]]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('请核对评审记录');
  await settle();
  h.bridge.beginBackgroundTool('task1', '核对评审记录');
  h.bridge.completeBackgroundTool('task1', taskReply, {whole: true});
  await settle();
  assert.equal(h.requests.length, 2);
  assert.equal(JSON.parse(h.requests[1].messages.at(-1).content).status, 'completed');
  assert.deepEqual(wordsOf(h), ['好，我去查。', taskReply.spokenSummary]);
});

test('report narration keeps another tool in the same batch paired with its own result', async t => {
  const lookup = {id: 'lookup', name: 'web_search', args: {query: '天气'}};
  const h = harness({tools: [SEARCH, DELEGATE], replies: [
    [{type: 'tools', calls: [taskRequest, lookup]}],
    [{type: 'text', text: '今天多云。'}], [{type: 'text', text: taskReply.spokenSummary}],
  ]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('请核对评审记录，再看一下天气');
  await settle();
  h.bridge.beginBackgroundTool('task1', '核对评审记录');
  h.bridge.submitToolResult('lookup', {result: '多云'});
  await settle();
  h.bridge.completeBackgroundTool('task1', taskReply, {whole: true});
  await settle();
  assert.deepEqual(h.requests.at(-1).messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['task1']);
  const messages = h.bridge.messagesWith();
  assert.deepEqual(messages.flatMap(m => m.tool_calls?.map(c => c.id) ?? []), ['task1', 'lookup']);
  assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content).result), [meeting, '多云']);
  assert.deepEqual(wordsOf(h), ['今天多云。', taskReply.spokenSummary]);
});

test('a report interrupted by the caller does not replay or speak its fallback over the new answer', async t => {
  const h = harness({tools: [DELEGATE], replies: [accepted, [{wait: 100}, {type: 'text', text: taskReply.spokenSummary}], [{type: 'text', text: '十二。'}]]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('请核对评审记录');
  await settle();
  h.bridge.beginBackgroundTool('task1', '核对评审记录');
  await settle();
  h.bridge.completeBackgroundTool('task1', taskReply, {whole: true});
  await tick(10);
  h.say('等一下先回答七加五是多少');
  await tick(160);
  assert.deepEqual(wordsOf(h), ['好，我去查。', '十二。']);
  assert.equal(h.requests.length, 3);
  assert.equal(h.requests.at(-1).tools.length, 1);
});

test('a handed-over report has a paired receipt even without the original history', async t => {
  const h = harness({tools: [DELEGATE], replies: [[{type: 'text', text: taskReply.spokenSummary}]]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.bridge.adoptBackgroundTool('handover', '核对评审记录');
  h.bridge.completeBackgroundTool('handover', taskReply, {whole: true, shown: false});
  await settle();
  const {messages} = h.requests[0];
  assert.equal(messages.at(-2).tool_calls[0].id, 'handover');
  assert.equal(JSON.parse(messages.at(-2).tool_calls[0].function.arguments).question, '核对评审记录');
  assert.equal(JSON.parse(messages.at(-1).content).result, meeting);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(wordsOf(h), [taskReply.spokenSummary]);
});

test('a silent or invalid report turn uses the supplied conclusion without dispatching another task', async t => {
  for (const reply of [[{type: 'text', text: '…'}], [{type: 'tools', calls: [{...taskRequest, id: 'again'}]}]]) {
    const h = harness({tools: [DELEGATE], replies: [accepted, reply]});
    t.after(() => h.bridge.close());
    await h.bridge.connect();
    h.say('请核对一下评审记录');
    await settle();
    h.bridge.beginBackgroundTool('task1', '核对评审记录');
    await settle();
    h.bridge.completeBackgroundTool('task1', taskReply, {whole: true});
    await settle();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(wordsOf(h), ['好，我去查。', taskReply.spokenSummary]);
    assert.equal(h.bridge.history.at(-1).content, taskReply.spokenSummary);
    assert.ok(!h.bridge.mergeNext);
  }
});

test('a failed report retelling uses source facts and never reads code, links or a silence marker', async t => {
  for (const [text, expected] of [
    [meeting + '\nhttps://example.org', '周四下午三点，松林厅，十七人。'],
    ['```js\nconsole.log(0)\n```', '结果收到了，这部分我没能念出来。'],
  ]) {
    const h = harness({options: {chat: async function* () { throw Error('unavailable'); }}});
    t.after(() => h.bridge.close());
    await h.bridge.connect();
    h.bridge.adoptBackgroundTool('offline', '核对评审记录');
    h.bridge.completeBackgroundTool('offline', {result: text}, {whole: true, shown: false});
    await settle();
    assert.deepEqual(wordsOf(h), [expected]);
    assert.ok(!h.bridge.mergeNext);
  }
});

test('retired, cancelled or already delivered task IDs cannot trigger report speech', async t => {
  const h = harness({tools: [DELEGATE]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.bridge.adoptBackgroundTool('cancelled');
  h.bridge.completeBackgroundTool('cancelled', {cancelled: true}, {whole: true});
  for (const id of ['cancelled', 'foreign']) h.bridge.completeBackgroundTool(id, taskReply, {whole: true});
  await settle();
  assert.equal(h.requests.length, 0);
  assert.equal(h.audio.length, 0);
  assert.equal(h.bridge.history.length, 0);
});

test('a report to tell whole: Ultra tells it in its own words with hints, and the board takes it as a result', async () => {
  const notes = [];
  const h = harness({tools: [DELEGATE], options: {boardNotes: n => notes.push(n)}, replies: [
    [{type: 'text', text: '好，我去查。'}, {type: 'tools', calls: [{id: 'T1', name: 'delegate_to_v', args: {"question":"虚构小镇两日游"}}]}],
    [{type: 'text', text: '两天就够了。〔timeline：第一天 / 第二天〕第一天看老街。〔photo：虚构小镇 老街〕'}]]});
  await h.bridge.connect();
  h.say('帮我排个两天的行程');
  await settle();
  h.bridge.beginBackgroundTool('T1', '两日游');
  await settle();
  h.bridge.completeBackgroundTool('T1', {result: '## 第一天\n- 08:30 老街'}, {spokenText: '## 第一天\n- 08:30 老街', displayedFullResult: true, whole: true, shown: true});
  await settle();
  assert.equal(h.requests.length, 2);
  const last = h.requests.at(-1);
  assert.equal(last.maxTokens, undefined);
  assert.deepEqual(last.tools ?? [], []);
  const report = last.messages.at(-1);
  assert.equal(report.role, 'tool');
  assert.equal(report.tool_call_id, 'T1');
  assert.deepEqual(JSON.parse(report.content), {status: 'completed', shown: true, result: '## 第一天\n- 08:30 老街'});
  assert.equal(last.messages.at(-2).tool_calls[0].id, 'T1');
  assert.equal(last.messages.filter(m => m.tool_call_id === 'T1').length, 1);
  assert.ok(!last.messages.some(m => m.role === 'system' && m.content.includes('老街')));
  const said = h.transcripts.filter(t => t.role === 'assistant' && t.final).at(-1);
  assert.equal(said.text, '两天就够了。第一天看老街。');
  assert.equal(said.source, undefined, 'said as V\'s own answer, not read out');
  assert.deepEqual(notes.at(-1).lines.map(line => line.show), ['timeline：第一天 / 第二天', 'photo：虚构小镇 老街']);
  assert.equal(notes.at(-1).result, true);
  assert.equal(notes.at(-1).ask, '两日游');
  assert.ok(notes.every(n => n.result === true));
});

test('wordless drop: words with no voice under them neither stop V nor are answered; words with a voice are', async () => {
  reseed(7);
  const h = harness({options: {wordless: 'drop'}, replies: [[{type: 'text', text: '海豚用回声找鱼，声音碰到鱼会弹回来，它们就知道鱼在哪。'}], [{type: 'text', text: '好的。'}]], ttsMs: 40});
  await h.bridge.connect();
  h.bridge.sendAudio(pcm(vowel(1.2, -24, 160)));
  h.bridge.heard({body: {result: {utterances: [{text: '海豚怎么找鱼', start_time: 100, end_time: 1100, definite: true}]}}});
  await tick(5);
  assert.ok(h.bridge.speaking());
  const utterance = (text, start, end, definite) => h.bridge.heard({body: {result: {utterances: [{text, start_time: start, end_time: end, definite}]}}});
  h.bridge.sendAudio(pcm(rub(2, -20)));
  utterance('你看这个怎么样', 1300, 2700, false);
  assert.equal(h.clears.length, 0, 'rubbing does not stop V');
  utterance('你看这个怎么样啊', 1300, 3100, true);
  await settle();
  assert.equal(h.requests.length, 1, 'and is not answered');
  const dropped = h.transcripts.find(t => t.role === 'user' && t.text === '你看这个怎么样啊');
  assert.equal(dropped.wordless, true);
  assert.ok(h.events.some(e => e.diagnostic?.stage === 'wordless-turn' && e.diagnostic.voicedMs < 100));
  assert.ok(dropped.voice && dropped.voice.voicedMs < 100);
  h.bridge.sendAudio(pcm(vowel(1.2, -24, 160)));
  utterance('那它们晚上呢', 3300, 4300, true);
  await settle();
  assert.equal(h.requests.length, 2, 'a voice is answered');
  assert.ok(h.transcripts.find(t => t.role === 'user' && t.text === '那它们晚上呢').voice.voicedMs >= 100);
});

test('words over V\'s speech already made but still playing are weighed as said over it, not answered as a new turn', async () => {
  const answers = [];
  const h = harness({scripted: () => true, options: {}, replies: [[{type: 'text', text: '先说第一件事。然后第二件。'}], [{type: 'text', text: '好，那我接着说。'}]]});
  h.bridge.request.onFloorAnswer = toV => { answers.push(toV); return true; };
  await h.bridge.connect();
  h.say('讲讲计划');
  await settle();
  assert.equal(h.bridge.response?.live ?? false, false, 'V\'s reply is all made');
  h.bridge.playbackState(true);
  h.say('可以');
  await settle();
  assert.deepEqual(answers, [true], 'Ultra\'s reply is its word on them, at once');
  assert.equal(h.clears.filter(c => c.reason === 'response-replaced').length, 0, 'V is not cut before the session rules');
});

test('words over V\'s speech reach Ultra with where V was in it', async () => {
  const h = harness({scripted: () => true, replies: [[{type: 'text', text: '先说第一件事。然后第二件。'}], [{type: 'text', text: '-'}]]});
  h.bridge.request.spokenSoFar = () => ({said: '先说第一件事。', ahead: '然后第二件。'});
  h.bridge.request.onFloorAnswer = () => {};
  await h.bridge.connect();
  h.say('讲讲计划');
  await settle();
  h.bridge.playbackState(true);
  h.say('嗯', {final: false});
  h.say('嗯');
  await settle();
  const note = h.requests[1].messages.at(-1);
  assert.equal(note.role, 'system');
  assert.match(note.content, /你刚说到「先说第一件事。」，后面「然后第二件。」还没说出口/u);
  assert.equal(h.clears.length, 0);
});

test('a reply to words over V that starts with "-" is "-": nothing of what follows is said or kept', async () => {
  const answers = [];
  const h = harness({scripted: () => true, replies: [[{type: 'text', text: '先说第一件事。然后第二件。'}], [{type: 'text', text: '-'}, {type: 'text', text: ' 先说第一件事。然后第二件。'}]]});
  h.bridge.request.onFloorAnswer = toV => answers.push(toV);
  await h.bridge.connect();
  h.say('讲讲计划');
  await settle();
  const before = h.audio.length;
  h.bridge.playbackState(true);
  h.say('嗯', {final: false});
  h.say('嗯');
  await settle();
  assert.deepEqual(answers, [false]);
  assert.equal(h.audio.length, before, 'nothing said again');
  assert.equal(h.bridge.history.filter(m => m.role === 'assistant').length, 1);
});

test('a short word as V\'s speech ends waits for it to end, then is answered: V is neither cut nor repeats', async () => {
  const h = harness({replies: [[{type: 'text', text: '这就是全部了。'}], [{type: 'text', text: '-'}], [{type: 'text', text: '好，那我们接着聊。'}]]});
  await h.bridge.connect();
  h.say('讲讲计划');
  await settle();
  h.bridge.playbackState(true);
  h.say('对');
  await settle();
  assert.equal(h.clears.length, 0, 'V is not cut');
  assert.equal(h.requests.length, 1, 'nothing answered while V still speaks');
  h.bridge.playbackState(false);
  await settle();
  assert.equal(h.requests.length, 2);
  assert.match(h.requests[1].messages.at(-1).content, /快说完的时候/u);
  assert.equal(h.bridge.history.filter(m => m.role === 'assistant').length, 1, 'a listener\'s 「对」 gets nothing');
  // With V quiet, words are answered at once.
  h.say('可以');
  await settle();
  assert.equal(h.requests.length, 3);
});

test('a caller telling something with pauses: the answer is made in the pause, heard once it lasts, withdrawn if they go on', async () => {
  let clock = 0;
  const h = harness({options: {now: () => clock}, replies: [[{type: 'text', text: '嗯。'}], [{type: 'text', text: '嗯。'}], [{type: 'text', text: '翻牌是什么？'}], [{type: 'text', text: '同花听牌了？'}], [{type: 'text', text: '三条。'}]]});
  await h.bridge.connect();
  const piece = async (text, gap) => { clock += gap; h.say(text, {final: false}); h.say(text); await settle(); };
  await piece('今天有一手牌', 0);
  await piece('我拿到两张', 800);
  // Telling: twice gone on within a moment. The answer to this piece is made, and held.
  const heard = h.audio.length;
  await piece('然后翻牌出来', 900);
  assert.equal(h.requests.length, 3);
  assert.match(h.requests[2].messages.at(-1).content, /一段一段地/u);
  assert.equal(h.audio.length, heard, 'held');
  // They go on: it is withdrawn unheard, and the pieces are answered together.
  await piece('又是一张同花', 700);
  assert.equal(h.requests.length, 4);
  assert.ok(h.requests[3].messages.filter(m => m.role === 'user').at(-1).content.endsWith('然后翻牌出来，又是一张同花'));
  assert.ok(!h.requests[3].messages.some(m => m.role === 'assistant' && m.content.includes('翻牌是什么')));
  assert.equal(h.audio.length, heard);
  // The pause lasts: the answer is heard.
  await tick(1600); await settle();
  assert.ok(h.audio.length > heard);
  assert.ok(h.transcripts.some(line => line.role === 'assistant' && line.final && line.text === '同花听牌了？'));
  // A question is answered at once.
  clock += 500;
  const asked = h.audio.length;
  h.say('你说这是什么牌？', {final: false}); h.say('你说这是什么牌？');
  await settle();
  assert.equal(h.requests.length, 5);
  assert.ok(h.audio.length > asked);
});

test('words over V that Ultra let be are weighed again once V has finished, and answered if they were to V', async () => {
  let scripted = true;
  const h = harness({scripted: () => scripted, replies: [[{type: 'text', text: '-'}], [{type: 'text', text: '那河牌你跟了吗？'}]]});
  await h.bridge.connect();
  h.bridge.playbackState(true);
  h.say('河牌出了张A', {final: false}); h.say('河牌出了张A');
  await settle();
  assert.equal(h.requests.length, 1);
  assert.equal(h.audio.length, 0);
  scripted = false; h.bridge.playbackState(false);
  await settle();
  assert.equal(h.requests.length, 2);
  assert.match(h.requests[1].messages.at(-1).content, /已经说完了/u);
  assert.equal(h.audio.length, 0, 'held a moment');
  await tick(1300); await settle();
  assert.ok(h.audio.length > 0);
});

test('an ellipsis waits for the caller without generating a timed reply', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h=harness({replies:[[{type:'text',text:'…'}],[{type:'text',text:'诈唬成功了？'}]]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('然后河牌是一张A');
  await advance(t);await advance(t,10000);
  assert.equal(h.requests.length,1);
  assert.equal(h.audio.length,0);
  h.say('他就弃牌了');
  await advance(t);await advance(t,1);
  assert.equal(h.requests.length,2);
  assert.equal(h.requests[1].messages.at(-1).content,'然后河牌是一张A，他就弃牌了');
  assert.deepEqual(wordsOf(h),['诈唬成功了？']);
});

test('a clause of V\'s heard back over its voice is V\'s, partials and final', async () => {
  const h = harness({playbackEcho: (text, {after = false} = {}) => after && text.startsWith('声音碰到鱼会弹回来')});
  await h.bridge.connect();
  h.bridge.playbackState(true);
  h.bridge.heard({body: {result: {utterances: [{text: '声音碰到鱼会弹回来', end_time: 900, definite: false}]}}});
  h.bridge.heard({body: {result: {utterances: [{text: '声音碰到鱼会弹回来了', end_time: 1000, definite: true}]}}});
  await settle();
  assert.equal(h.requests.length, 0);
  assert.equal(h.transcripts.find(t => t.role === 'user').playbackEcho, true);
});

test('a clause of V\'s heard back over V or just after it is V\'s: V is not stopped and nothing answers it', async () => {
  const after = (text, {after: last = false} = {}) => last && text.startsWith('想便宜点可以去城南');
  const h = harness({playbackEcho: after});
  await h.bridge.connect();
  h.bridge.playbackState(true);
  h.bridge.heard({body: {result: {utterances: [{text: '想便宜点可以去城南', end_time: 900, definite: false}]}}});
  h.bridge.heard({body: {result: {utterances: [{text: '想便宜点可以去城南一家', end_time: 1000, definite: true}]}}});
  await settle();
  assert.equal(h.requests.length, 0);
  assert.equal(h.clears.length, 0, 'V goes on');
  assert.equal(h.transcripts.find(t => t.role === 'user').playbackEcho, true);
  // Just after V stopped, the same.
  h.bridge.playbackState(false);
  h.bridge.heard({body: {result: {utterances: [{text: '想便宜点可以去城南亦家', end_time: 2000, definite: true}]}}});
  await settle();
  assert.equal(h.requests.length, 0);
  // Long after V stopped, the same words are the caller's (V's last lines are not compared).
  const late = harness({playbackEcho: after, options: {now: () => 0}});
  await late.bridge.connect();
  late.bridge.playbackState(true);
  late.bridge.playbackState(false);
  late.bridge.now = () => 5000;
  late.bridge.heard({body: {result: {utterances: [{text: '想便宜点可以去城南一家', end_time: 1000, definite: true}]}}});
  await settle();
  assert.equal(late.requests.length, 1);
  // Begun over V but going on well after V stopped: the caller's, even in V's words (a child saying them again).
  let clock = 0;
  const longer = harness({playbackEcho: after, options: {now: () => clock}});
  await longer.bridge.connect();
  longer.bridge.playbackState(true);
  longer.bridge.heard({body: {result: {utterances: [{text: '想便宜点可以去城南', end_time: 900, definite: false}]}}});
  longer.bridge.playbackState(false);
  clock = 900;
  longer.bridge.heard({body: {result: {utterances: [{text: '想便宜点可以去城南一家', end_time: 1000, definite: true}]}}});
  await settle();
  assert.equal(longer.requests.length, 1);
});

test('held while another voice has the call: nothing heard is answered; given back, it knows what was said', async () => {
  const h = harness({replies: [[{type: 'text', text: '是一只杯子。'}]]});
  await h.bridge.connect();
  assert.equal(h.bridge.idle(), true);
  h.bridge.hold(true);
  h.say('你看这是什么');
  await settle();
  assert.equal(h.requests.length, 0);
  h.bridge.recall([{role: 'user', text: '你看这是什么'}, {role: 'assistant', text: '这是一只陶瓷杯。'}], '（开着摄像头时的对话）');
  h.bridge.hold(false);
  h.say('它是什么颜色');
  await settle();
  assert.equal(h.requests.length, 1);
  const sent = h.requests[0].messages.map(m => m.content);
  assert.ok(sent.includes('这是一只陶瓷杯。') && sent.includes('（开着摄像头时的对话）'));
  assert.ok(h.bridge.recentTurns(16).some(t => t.role === 'assistant' && t.text === '这是一只陶瓷杯。'), 'and tells the next voice too');
});

test('a half-said sentence is waited on and answered with what follows', async () => {
  const h = harness({replies: [[{type: 'text', text: '…'}], [{type: 'text', text: '可以，下午三点。'}]]});
  await h.bridge.connect();
  h.say('帮我约一下那个');
  await settle();
  assert.equal(h.audio.length, 0);
  h.say('明天下午的会');
  await settle();
  assert.deepEqual(h.requests.at(-1).messages.filter(m => m.role === 'user').map(m => m.content), ['帮我约一下那个，明天下午的会']);
  assert.ok(!h.transcripts.some(line => line.text?.includes('约什么')));
});

test('over a script the floor judge decides: dropped words leave it playing, words for V cut it', async () => {
  let scripted = false;
  const h = harness({scripted: () => scripted, ttsMs: 40, replies: [[{wait: 50}, {type: 'text', text: '你说。'}], [{wait: 50}, {type: 'text', text: '好的，你说。'}]]});
  await h.bridge.connect();
  h.bridge.speakProgress('从前有一座山。山上有一座庙。庙里有个老和尚。', {source: 'injected-speech'});
  scripted = true;
  const script = h.bridge.response;
  h.say('你看这个颜色', {final: false});
  assert.equal(h.clears.length, 0);
  h.say('你看这个颜色');
  await tick(5);
  h.bridge.floorVerdict('dropped');
  await settle();
  assert.equal(h.clears.length, 0);
  assert.equal(h.bridge.history.at(-1).role, 'system');

  await tick(200);
  h.bridge.speakProgress('第二段讲稿。接着往下讲。', {source: 'injected-speech'});
  const second = h.bridge.response;
  assert.equal(second.source, 'injected-speech');
  h.say('停一下我有个问题', {final: false});
  h.say('停一下我有个问题');
  await tick(5);
  h.bridge.floorVerdict('cut');
  assert.equal(second.live, false);
  assert.equal(h.clears.at(-1).reason, 'addressed');
  assert.ok(script);
});

test('a host line waits for V\'s reply, and progress lines replace each other', async () => {
  const h = harness({replies: [[{type: 'text', text: '我在听。'}, {wait: 30}]]});
  await h.bridge.connect();
  h.say('你好');
  await tick(2);
  h.bridge.speakProgress('第一步做完了。', {source: 'task-progress'});
  h.bridge.speakProgress('第二步做完了。', {source: 'task-progress'});
  await settle(); await tick(40); await settle();
  assert.deepEqual(h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text), ['我在听。', '第二步做完了。']);
});

test('Ultra streams text and gathers tool calls from the gateway\'s chunks', async () => {
  const lines = [
    {choices: [{delta: {reasoning: '想'}}]},
    {choices: [{delta: {content: '好，'}}]},
    {choices: [{delta: {tool_calls: [{index: 0, id: 'x1', function: {name: 'web_', arguments: '{"q'}}]}}]},
    {choices: [{delta: {tool_calls: [{index: 0, function: {name: 'search', arguments: '":1}'}}]}}]},
    {usage: {prompt_tokens: 9, completion_tokens: 3}, choices: []},
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
  let sent = null;
  const chat = createUltraChat({apiKey: 'test-key', effort: 'low', fetchImpl: async (url, init) => { sent = {url, body: JSON.parse(init.body), auth: init.headers.authorization}; return new Response(lines); }});
  const items = [];
  for await (const item of chat({messages: [{role: 'user', content: '嗨'}], tools: chatTools([{name: 'web_search'}])})) items.push(item);
  assert.equal(sent.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(sent.body.model, 'deepseek/deepseek-v4.1-flash-1214');
  assert.deepEqual(sent.body.reasoning, {effort: 'low'});
  assert.deepEqual(sent.body.provider, {only: ['fireworks/ultrafast'], allow_fallbacks: false});
  assert.ok(!('reasoning_effort' in sent.body));
  assert.ok(!('max_tokens' in sent.body));
  assert.equal(sent.body.stream, true);
  assert.equal(sent.auth, 'Bearer test-key');
  assert.deepEqual(sent.body.messages, [{role: 'user', content:'嗨'}]);
  assert.deepEqual(items.map(i => i.type), ['reasoning', 'text', 'usage', 'tools']);
  assert.deepEqual(items.at(-1).calls, [{id:'x1',type:'function',function:{name:'web_search',arguments:'{"q":1}'}}]);
  items.at(-1).confirm();
  assert.equal(createUltraChat({}), null);
});

test('ultra is a relay model that reports its own turns and takes tools as functions', () => {
  assert.ok(RELAY_MODELS.includes('ultra'));
  const traits = modelTraits('ultra');
  assert.equal(traits.tools, 'function');
  assert.equal(traits.explains, 'speech');
  assert.equal(traits.floorOverSpeech, true);
  assert.equal(traits.providerTurnEvents, true);
  assert.equal(traits.typedTurns, true);
  assert.equal(traits.hostToolSpeech, false);
  assert.equal(traits.nativeDuplex, false);
});

test('Ultra tail overlap prepares speech now but releases no external effect before drain',async t=>{
  const board=[],synth=[];
  const h=harness({tools:[SEARCH],options:{boardNotes:n=>board.push(n),speak:async(text,{onPcm})=>{synth.push(text);onPcm(Buffer.alloc(960));}},
    replies:[[{type:'text',text:'可以，去河边。〔照片：河岸〕'},{type:'tools',calls:[{id:'map',name:'web_search',args: {}}]}]]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.bridge.playbackState(true);
  h.say('去哪');
  await settle();
  assert.equal(h.requests.length,1);
  assert(synth.length>0);
  assert.deepEqual([h.calls.length,h.audio.length,board.length,h.clears.length],[0,0,0,0]);
  assert(!h.bridge.history.some(m=>m.role==='assistant'));
  h.bridge.playbackState(false);
  await settle();
  assert.deepEqual([h.requests.length,h.calls.length,h.audio.length,board.length,h.clears.length],[1,1,1,1,0]);
  const turn=h.events.find(e=>e.diagnostic?.stage==='ultra-turn').diagnostic;
  assert.equal(turn.tailOverlap,true);
  assert.equal(turn.piecesPrepared,1);
  assert(turn.speechEndToFirstAudioMs>=turn.tailWaitMs && turn.tailWaitMs>=0);
});

test('Ultra tail overlap can be withdrawn without leaking a draft to the board, tool or audio',async t=>{
  const board=[];
  const h=harness({tools:[SEARCH],options:{boardNotes:n=>board.push(n)},replies:[
    [{type:'text',text:'先看看火车。〔照片：火车〕'},{type:'tools',calls:[{id:'train',name:'web_search',args: {}}]}],
    [{type:'text',text:'好，换成飞机。'}]]});
  t.after(()=>h.bridge.close());await h.bridge.connect();
  h.bridge.playbackState(true);h.say('火车');await settle();
  assert.equal(h.requests.length,1);
  h.say('改坐飞机',{final:false});h.bridge.playbackState(false);h.say('改坐飞机');await settle();
  assert.equal(h.requests[0].signal.aborted,true);
  assert.deepEqual([h.calls.length,board.length,h.audio.length],[0,0,1]);
  assert(!h.transcripts.some(m=>m.role==='assistant'&&m.text.includes('火车')));
  const withdrawn=h.events.find(e=>e.diagnostic?.stage==='ultra-held-withdrawn').diagnostic;
  assert.equal(withdrawn.tailOverlap,true);
  assert.equal(withdrawn.piecesPrepared,1);
});

test('Ultra cancellation during synthesis aborts speech and retracts the unheard answer from history',async t=>{
  const pending=[];
  const h=harness({options:{speak:(text,{signal})=>new Promise(resolve=>{
    pending.push(signal); signal.addEventListener('abort',()=>resolve(),{once:true});
  })},replies:[[{type:'text',text:'还没有说出来的答案。'}]]});
  t.after(()=>h.bridge.close());await h.bridge.connect();h.say('讲讲昨天');
  await settle();assert.equal(pending.length,1);
  h.say('等等改一下',{final:false});await settle();
  assert(pending[0].aborted);
  assert.deepEqual(h.done.map(d=>d.status),['cancelled']);
  assert(!h.bridge.history.some(m=>m.role==='assistant'));
  assert.equal(h.bridge.mergeNext,'讲讲昨天');
});

test('Ultra final-only speech opens the same floor before a verdict as a partial',async t=>{
  const phases=[];
  const h=harness({scripted:()=>true,options:{floorAnswer:v=>phases.push(v?'answer':'listen')},replies:[[{type:'text',text:'-'}]]});
  h.bridge.request.onInputSpeech=active=>phases.push(active?'open':'end');
  t.after(()=>h.bridge.close());await h.bridge.connect();h.bridge.playbackState(true);h.say('嗯');
  await settle();
  assert.deepEqual(phases,['open','end','listen']);
});

test('Ultra releases a waiting host only when speech finishes, even if writing was instant',async t=>{
  let release,closed=0;
  const h=harness({options:{speak:async(text,{onPcm})=>{await new Promise(resolve=>{release=resolve;});onPcm(Buffer.alloc(960));}}});
  h.bridge.request.onReplyClosed=()=>closed++;
  t.after(()=>h.bridge.close());await h.bridge.connect();h.say('说一声');await settle();
  assert.equal(closed,0);assert(h.bridge.replyOpen());release();await settle();
  assert.equal(closed,1);assert(!h.bridge.replyOpen());
});

test('closing Ultra with an answer over a script aborts both streams and no late output escapes',async()=>{
  const pending=[];
  const h=harness({scripted:()=>true,options:{speak:async(text,{signal,onPcm})=>{pending.push(signal);await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));onPcm(Buffer.alloc(960));}}});
  await h.bridge.connect();h.bridge.speakProgress('有一条蜿蜒的小河。',{source:'injected-speech'});h.say('换成大海');await settle();
  assert.equal(pending.length,2);h.bridge.close();await settle();
  assert(pending.every(signal=>signal.aborted));
  assert.equal(h.audio.length,0);assert.equal(h.done.length,0);
});

test('a held Ultra answer only prepares its first two pieces, then drains the entire answer in order', async t => {
  const sentence = i => '第' + i + '段换一种做法再来试一遍。';
  const pieces = Array.from({length: 24}, (_,i) => sentence(i+1));
  const made = [];
  const h = harness({options: {speak: async (text, {onPcm}) => {
    made.push(text);
    onPcm(Buffer.from([made.length, 0]));
    onPcm(Buffer.from([made.length, 1]));
  }}, replies: [[{type:'text', text: pieces.join('')}]]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.bridge.playbackState(true);
  h.say('怎么做');
  await settle();
  assert.deepEqual(made, pieces.slice(0, 2));
  assert.equal(h.audio.length, 0);
  h.bridge.playbackState(false);
  await settle();
  assert.deepEqual(made, pieces);
  assert.deepEqual(h.audio.map(e => [...e.pcm]), pieces.flatMap((_,i) => [[i+1, 0], [i+1, 1]]));
  assert.equal(h.done.length, 1);
});

test('words left unanswered while a picture is made (only a status check): the picture\'s round answers them as well', async () => {
  const h = harness({options: {toolWaitMs: 50}, replies: [
    [{type: 'text', text: '行，我做一张。'}, {type: 'tools', calls: [{id: 'p1', name: 'exec', args: {}}]}],
    [{type: 'tools', calls: [{id: 'p2', name: 'process', args: {}}]}],
    [{type: 'text', text: '做好了。刚才讲到琥珀，接着讲。'}]]});
  await h.bridge.connect();
  h.say('做张合影');
  await settle();
  h.say('你继续讲吧');
  await tick(80); await settle();
  h.bridge.submitToolResult('p2', {error: 'no such session'});
  await settle();
  assert.equal(h.requests.length, 2, 'the picture is still being made');
  h.bridge.submitToolResult('p1', {result: 'ok'});
  await settle();
  const messages = h.requests[2].messages;
  assert.equal(messages.at(-1).role, 'tool');
  assert.ok(messages.some(m => m.content === '你继续讲吧'));
});

test('a picture\'s result after the caller\'s words were answered: only what is new, or "-"', async () => {
  const h = harness({options: {toolWaitMs: 50}, replies: [
    [{type: 'text', text: '行，我做一张。'}, {type: 'tools', calls: [{id: 'q1', name: 'exec', args: {}}]}],
    [{type: 'text', text: '好，接着讲：后来富兰克林放了风筝。'}],
    [{type: 'text', text: '-'}]]});
  await h.bridge.connect();
  h.say('做张合影');
  await settle();
  h.say('你继续讲吧');
  await tick(80); await settle();
  h.bridge.submitToolResult('q1', {result: 'ok'});
  await settle();
  const messages=h.requests[2].messages;
  assert.equal(messages.at(-1).tool_call_id,'q1');
  assert.equal(messages.at(-2).tool_calls[0].id,'q1');
  assert.equal(messages.filter(m=>m.tool_call_id==='q1').length,1);
  assert.deepEqual(messages.filter(m=>m.role==='assistant'&&m.content).map(m=>m.content),wordsOf(h));
});

test('a picture done while V is telling a story with more to go: the story stops after its sentence, the result is said, and the story goes on', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const story = ['最早是古希腊人拿琥珀在毛皮上蹭，发现它能吸起羽毛。', '后来吉尔伯特写了一本书，给这种现象起了名字。', '再后来富兰克林在雷雨天放了一只风筝。', '伽伐尼看见青蛙腿在金属上抽动。', '伏打把铜片锌片摞起来，做出了第一块电池。'];
  const h = harness({ttsMs: 100, options: {toolWaitMs: 50, now: Date.now}, replies: [
    [{type: 'text', text: '行，我做一张。'}, {type: 'tools', calls: [{id: 's1', name: 'exec', args: {}}]}],
    [{type: 'text', text: story.join('')}],
    [{type: 'text', text: '合影做好了，你看看。接着说，伏打后来做出了电池。'}]]});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('做张合影');
  await advance(t);
  h.say('你继续讲吧');
  // Deliver the picture after speech has started but before the next pair
  // of sentences, independent of how busy the test runner is.
  await advance(t, 50);
  await advance(t, 100);
  assert.ok(h.transcripts.filter(x => x.role === 'assistant' && !x.final).map(x => x.text).join('').includes(story[0]));
  assert.ok(!wordsOf(h).some(text => text.includes(story.at(-1))));
  h.bridge.submitToolResult('s1', {result: 'ok'});
  await advance(t); // Deliver SDK receipts before advancing the TTS clock.
  for (let i = 0; i < 8; i++) await advance(t, 100);
  assert.equal(h.requests.length, 3);
  const messages = h.requests[2].messages;
  assert.equal(messages.at(-1).role,'tool');
  const told = messages.find(m => m.role === 'assistant' && m.content?.includes(story[0]));
  assert.ok(told, 'the story is in the conversation as far as it was said');
  assert.ok(!told.content.includes(story.at(-1)));
  const finals = h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text);
  assert.ok(!finals.some(text => text.includes(story.at(-1))), 'the rest of the story was not said');
  assert.equal(finals.at(-1), '合影做好了，你看看。接着说，伏打后来做出了电池。');
});

test('words for V over a reply the session saw no playing of stop that reply: the two are not played over each other', async () => {
  const answers = [];
  const h = harness({scripted: () => true, ttsMs: 150, replies: [[{type: 'text', text: '第一件事说来话长。第二件事也不短。第三件事还要讲。第四件事最后说。'}], [{type: 'text', text: '好，那换一个大家一起玩的。'}]]});
  // The session is not weighing these words (it saw nothing playing yet): it says so.
  h.bridge.request.onFloorAnswer = toV => { answers.push(toV); return false; };
  await h.bridge.connect();
  h.say('讲讲计划');
  await tick(250);
  const first = h.audio[0]?.responseId;
  assert.ok(first && h.bridge.response?.live, 'the first reply is being said');
  h.bridge.playbackState(true);
  h.say('不能一个人那种');
  await settle();
  assert.deepEqual(answers, [true]);
  assert.ok(h.clears.some(c => c.retiredResponseId === first), 'the first reply is stopped');
  await tick(400);
  const at = h.audio.findIndex(a => a.responseId !== first);
  assert.ok(at > 0, 'the answer is said');
  assert.equal(h.audio.slice(at).filter(a => a.responseId === first).length, 0, 'nothing more of the first reply once the answer is said');
});

test('words over V the session is weighing wait on its ruling: V is not stopped here', async () => {
  const h = harness({scripted: () => true, ttsMs: 150, replies: [[{type: 'text', text: '第一件事说来话长。第二件事也不短。第三件事还要讲。'}], [{type: 'text', text: '好，你说。'}]]});
  h.bridge.request.onFloorAnswer = () => true;
  await h.bridge.connect();
  h.say('讲讲计划');
  await tick(250);
  const first = h.audio[0]?.responseId;
  h.bridge.playbackState(true);
  h.say('等一下');
  await tick(100);
  assert.equal(h.clears.filter(c => c.retiredResponseId === first).length, 0);
});

test('a result arriving before the first syllable waits for just one story sentence', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const lines=['第一段说的是小猫。','第二段讲一只小狗。','第三段说一只狐狸。','第四段说一只松鼠。'];
  const h=harness({ttsMs:100,options:{toolWaitMs:50,now:Date.now},replies:[
    [{type:'text',text:'好，我来画。'},{type:'tools',calls:[{id:'art',name:'exec',args: {}}]}],
    [{type:'text',text:lines.join('')}],
    [{type:'text',text:'画好了。'}],
  ]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('画一只小猫。');
  await advance(t);await advance(t,120);
  h.say('顺便再讲个故事。');
  await advance(t,60);
  assert.equal(h.requests.length,2);
  h.bridge.submitToolResult('art',{result:'ok'});
  await advance(t); // Deliver SDK receipts before advancing the TTS clock.
  for (let i=0;i<8;i++) await advance(t,100);
  assert.deepEqual(wordsOf(h),['好，我来画。',lines[0],'画好了。']);
  assert.equal(h.requests[2].messages.at(-1).role,'tool');
});

test('a quick camera round trip retires a tail decision still waiting on the phone', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h=harness({options:{now:Date.now}});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.bridge.playbackState(true);
  h.say('嗯');
  await advance(t);
  assert.equal(h.requests.length,0);
  h.bridge.yieldCall();
  h.bridge.hold(false);
  h.bridge.playbackState(false);
  await advance(t,5000);
  assert.equal(h.requests.length,0,'the previous voice must not answer a stale tail');
  h.say('继续说。');
  await advance(t,20);
  assert.equal(h.requests.length,1);
});

test('typed question and returning tool share a single model round without a trailing assistant prefill',async()=>{
  const h=harness({replies:[searchRound,[{type:'text',text:'周五和周六都有雨。'}]]});
  await h.bridge.connect();
  h.say('查周五天气');
  await settle();
  h.bridge.sendUserMessage('周六呢？');
  h.bridge.submitToolResult('pending',{result:'周五和周六有雨'});
  await settle();
  assert.equal(h.requests.length,2);
  assert.equal(h.requests[1].messages.at(-1).content,'周六呢？');
  assert.deepEqual(wordsOf(h),['周五和周六都有雨。']);
  h.bridge.close();
});

test('Ultra only authenticates with the OpenRouter credential, independently of the script writer', async () => {
  const env = {VOICE_LESSON_THINK_GATEWAY_API_KEY:'lesson', VOICE_ULTRA_GATEWAY_API_KEY:'legacy'};
  assert.equal(ultraChatFromEnv(env), null);
  const seen = [];
  const route = ultraChatFromEnv({...env, OPENROUTER_API_KEY:'test-router'}, async (url, init) => {
    seen.push([new URL(url).hostname, init.headers.authorization, JSON.parse(init.body)]);
    return new Response('data: [DONE]\n\n');
  });
  for await (const _ of route.chat({messages:[]})) {}
  assert.equal(seen.length, 1);
  const [[host, auth, body]] = seen;
  assert.equal(host, 'openrouter.ai');
  assert.equal(auth, 'Bearer test-router');
  assert.equal(body.model, route.model);
  assert.equal(body.reasoning.effort, 'low');
  assert.equal(body.max_tokens, undefined);
});

test('a goal on the call: its rules and tools join the call\'s own, its state ends every request, and the words are ours unless it owns them', async () => {
  const h = harness({replies: [[{type: 'text', text: '好的，我们看看。'}], [{type: 'text', text: '嗯。'}]]});
  await h.bridge.connect?.();
  let owns = false;
  h.bridge.setGoal({kind: 'lesson', title: '把《影子》讲完', instructions: '# 上课目标\n讲完它。', tools: [{type: 'function', name: 'lesson_continue', parameters: {type: 'object', properties: {}}}],
    drops: ['explain_on_board'], state: () => '第 2 屏，讲到第 1 句。', ownsTurn: () => owns});
  h.say('影子为什么是黑的');
  await settle(); await tick(500); await settle();
  const sent = h.requests.at(-1);
  assert.ok(sent, 'the caller\'s words were a turn of ours');
  assert.deepEqual(sent.tools.map(tool => tool.name), ['web_search', 'lesson_continue'], 'the call\'s own tools stay; the one the goal stands in for is put away');
  assert.match(sent.messages[0].content, /# 目标模式/u);
  assert.match(sent.messages[0].content, /# 上课目标/u);
  assert.equal(sent.messages.at(-1).role, 'system');
  assert.match(sent.messages.at(-1).content, /【进行中的目标】把《影子》讲完\n第 2 屏/u);
  const before = h.requests.length;
  owns = true;
  h.say('同学们看黑板');
  await settle(); await tick(500); await settle();
  assert.equal(h.requests.length, before, 'words the goal owns are not a turn of ours');
  assert.equal(h.transcripts.filter(row => row.role === 'user').at(-1).text, '同学们看黑板');
  h.bridge.setGoal(null);
  assert.deepEqual(h.bridge.tools.map(tool => tool.name), ['web_search', 'explain_on_board'], 'the call is as it was');
  assert.doesNotMatch(h.bridge.instructions, /目标模式/u);
  h.bridge.close();
});

test('goal notes wait for pending tools and cancellation preserves other work and new terminal context',()=>{
  const h=harness({replies:[]}), b=h.bridge;
  b.updateTerminalContext('old-terminal');
  b.setGoal({instructions:'example',tools:[]});
  b.updateTerminalContext('new-terminal','old-terminal');
  b.toolsOut=()=>true;
  b.queueGoalNote('page one');
  assert.equal(b.queue.length,1);
  b.queue.push({turn:true,typed:true},{turn:true,result:true});
  b.setGoal(null);
  assert.deepEqual(b.queue,[{turn:true,typed:true},{turn:true,result:true}]);
  assert.match(b.instructions,/new-terminal/);
  assert.doesNotMatch(b.instructions,/old-terminal/);
  b.close();
});

test('Ultra sends the relative rate only for a paced utterance', async () => {
  const audio = [];
  const speak = createUltraSpeech({apiKey:'fixture', fetchImpl:async (_, request) => {
    audio.push(JSON.parse(request.body).req_params.audio_params);
    return new Response('{}');
  }});
  for (const speechRate of [undefined,-8,0]) await speak('今天的课。', {speechRate, speaker:'test', onPcm() {}});
  assert.deepEqual(audio.map(item=>item.speech_rate), [undefined,-8,undefined]);
  assert.deepEqual(audio.map(item=>item.sample_rate), [24000,24000,24000]);
});

test('a handoff waits for speech, and a changed goal or an interrupted opening cannot start the script', async () => {
  for (const change of ['exit','interrupt','silent','none']) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const h = harness({options:{speak: async (_, {onPcm}) => {
      await gate;
      if (change !== 'silent') onPcm(Buffer.alloc(4800,1));
    }}});
    const b = h.bridge;
    b.setGoal({instructions:'teach',tools:[],state:()=> 'first page'});
    let current = true;
    b.queueGoalNote('begin', {note:'introduce',current:()=>current});
    await settle();
    assert.equal(h.requests.length,1);
    if (change === 'exit') b.setGoal(null);
    if (change === 'interrupt') current = false;
    release();
    await settle();
    assert.equal(h.requests.length,change === 'none' ? 2 : 1,change);
    b.close();
  }
});

test('isolated mandates cannot take over personal tools, history or a running lesson', () => {
  const isolated = {isolated:true, tools:[], instructions:'仅沟通这次委托'};
  const personal = harness().bridge;
  assert.throws(() => personal.setGoal(isolated), /fresh/);
  assert.equal(personal.tools.length, 2);
  personal.close();
  const clean = harness({tools:[]}).bridge;
  clean.setGoal({kind:'lesson',tools:[]});
  assert.throws(() => clean.setGoal(isolated), /fresh/);
  assert.equal(clean.goal.kind, 'lesson');
  clean.setGoal(null);
  clean.history.push({role:'user',content:'前一轮'});
  assert.throws(() => clean.setGoal(isolated), /fresh/);
  clean.close();
});

test('an isolated goal can warm speech but releases audio and history once, on pickup only', async () => {
  const h = harness({tools:[]});
  h.bridge.setGoal({isolated:true,tools:[],instructions:'仅沟通这次委托'});
  assert.doesNotMatch(h.bridge.instructions, /# 目标模式/);
  const pickup = h.bridge.prepareGreeting('您好，我是 V。');
  await settle();
  assert.equal(h.audio.length, 0);
  assert.equal(h.bridge.history.length, 0);
  pickup(); pickup();
  await settle();
  assert.equal(h.audio.length, 1);
  assert.equal(h.bridge.history.length, 1);
  h.bridge.close();
});

for (const lesson of [false, true]) test('Ultra preserves a long lookup on the next caller turn: '+(lesson?'classroom':'ordinary'), async () => {
  const ids = Array.from({length: 16}, (_,i)=>'query-'+i);
  const h = harness({replies: [
    [{type:'tools',calls:ids.map(id=>({id,name:'web_search',arguments:'{}'}))}],
    [{type:'text',text:'查到了。'}, {type:'usage',usage:{promptTokens:50_000}}],
    [{type:'text',text:'比较第二组。'}],
  ]});
  await h.bridge.connect();
  if (lesson) h.bridge.setGoal({kind:'lesson',title:'光学',instructions:'解释观察结果',tools:[],state:()=> '折射'});
  assert.equal(h.bridge.contextTokens,700_000);
  h.say('比较两种玻璃');
  await settle();
  for (const id of ids) h.bridge.submitToolResult(id,{snippet:'光'.repeat(2100)});
  await settle();
  h.say('刚才第二组呢');
  await settle();
  const sent = h.requests.at(-1);
  assert.ok(sent.messages.some(m=>m.content==='比较两种玻璃'));
  assert.deepEqual(sent.messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),ids);
  assert.ok(sent.tools.some(t=>t.function.name==='web_search'));
  assert.equal(h.bridge.promptSample.tokens,50_000);
  h.bridge.close();
});

test('Ultra uses reported prompt tokens rather than a 700k character cutoff and retires complete turns', async () => {
  const h=harness({replies:[[{type:'text',text:'收到。'},{type:'usage',usage:{promptTokens:699_999}}]]});
  await h.bridge.connect();
  const history=h.bridge.history;
  history.push({role:'user',content:'之前的问题'},{role:'assistant',content:'',tool_calls:[{id:'a'}]},
    {role:'tool',tool_call_id:'a',content:'data'.repeat(200_000)});
  h.say('下一题');
  await settle();
  assert.equal(h.requests[0].messages.filter(m=>m.role==='tool').length,1);
  h.say('再看一眼');
  await settle();
  const sent=h.requests.at(-1).messages;
  assert.equal(sent.filter(m=>m.role==='tool'||m.tool_calls).length,0);
  assert.deepEqual(sent.filter(m=>m.role==='user').map(m=>m.content),['下一题','再看一眼']);
  h.bridge.close();
});

test('Ultra over budget preserves the in-flight question and honors a supplied character budget', () => {
  const {bridge}=harness({options:{historyChars:24}});
  bridge.history.push({role:'user',content:'旧题'},{role:'assistant',content:'旧回答'},
    {role:'user',content:'新题'},{role:'assistant',content:'',tool_calls:[{id:'b'}]},{role:'tool',tool_call_id:'b',content:'x'.repeat(120)});
  bridge.trimHistory();
  assert.equal(bridge.history[0].content,'新题');
  assert.equal(bridge.history.length,3);
  bridge.close();
});

test('prepared slides replace ordinary board obligations but keep optional diagrams and restore the call', async () => {
  const notes = [];
  const plain = [{type:'text', text:'月亮绕地球转。地球绕太阳转。它们都在动。'}];
  const h = harness({tools:[SEARCH], options:{boardNotes:n=>notes.push(n),hintRules:'custom board brief'},
    replies:[plain, plain, [{type:'text',text:'月亮在这里。〔photo：月球〕'}]]});
  await h.bridge.connect();
  h.say('介绍月亮'); await settle();
  assert.equal(h.bridge.history.at(-2).content, plain[0].text);
  assert.equal(h.bridge.history.at(-1).boardReminder, true);
  const original = h.bridge.instructions;
  h.bridge.setGoal({kind:'lesson', preparedSlides:true, instructions:'按讲稿上课', state:({incoming})=>incoming?'插话中':'课件书签', tools:[]});
  const draft = h.bridge.messagesWith({role:'user',content:'临时问题'});
  assert.match(draft[1].content, /插话中/);
  assert.equal(draft.at(-1).role, 'user');
  h.say('开始讲'); await settle();
  assert.equal(h.requests.at(-1).messages.at(-1).role, 'user');
  const prompt = h.requests.at(-1).messages.map(m=>m.content).join(' ');
  assert.match(prompt, /按讲稿上课/);
  assert.doesNotMatch(prompt, /没有讲稿|custom board brief|刚才这段回答没有写画面提示|目标模式/);
  assert.equal(h.bridge.history.filter(m=>m.boardReminder).length, 1);
  h.say('月亮是什么样？'); await settle();
  assert.ok(notes.length);
  h.bridge.updateTerminalContext('新终端');
  h.bridge.setGoal(null);
  assert.equal(h.bridge.instructions, original+'\n新终端');
  assert.ok(h.bridge.messagesWith()[0].content.includes(ULTRA_BOARD_HINT_RULES));
  h.bridge.close();
});

test('a classroom interruption sees the delivered prefix, not the unsaid question or the navigation brief', async () => {
  const h = harness({tools:[SEARCH]});
  const b = h.bridge;
  const message = {role:'assistant',content:'这是月球。下一题，太阳离我们多远？'};
  const response = {live:true, message, said:['这是月球。']};
  b.history.push({role:'user', content:'卫星与行星的区别是什么？'}, message);
  b.responses.add(response);
  b.setGoal({preparedSlides:true, instructions:'讲课和提问', dialogue:incoming=>incoming,dialogueRules:'自由讨论',tools:[]});
  const draft = b.messagesWith({role:'user',content:'我想换个角度理解。'});
  assert.match(draft[0].content,/自由讨论/);
  assert.deepEqual(draft.filter(m=>m.role==='user').map(m=>m.content), ['卫星与行星的区别是什么？','我想换个角度理解。']);
  assert.doesNotMatch(draft.filter(m=>m.role==='system').map(m=>m.content).join(''),/卫星与行星/);
  assert.equal(b.history[0].content,'卫星与行星的区别是什么？');
  assert.doesNotMatch(JSON.stringify(draft),/下一题|讲课和提问/);
  assert.equal(draft.find(m=>m.role==='assistant').content,'这是月球。');
  b.responses.delete(response);
  assert.equal(b.messagesWith().at(-1).content, message.content);
  b.close();
});

test('class playback cut survives completed synthesis and preserves unrelated tool pairs', () => {
  const {bridge:b} = harness();
  const call = (id,name) => ({id,type:'function',function:{name,arguments:'{}'}});
  b.setGoal({preparedSlides:true,dialogue:()=>true,tools:[{type:'function',name:'lesson_ask',parameters:{type:'object'}}]});
  const draft = {role:'assistant',playoutId:'speech',content:'月亮。未播题目？',
    tool_calls:[call('a','lesson_ask'),call('b','web_search')]};
  b.history.push(draft,{role:'tool',tool_call_id:'a',content:'已取消的题目'},
    {role:'tool',tool_call_id:'b',content:'搜索证据'},{role:'user',content:'火星有几颗卫星？'});
  const before = b.messagesWith(null,null,true,{responseId:'speech',playedText:'月亮。'});
  assert.doesNotMatch(JSON.stringify(before),/题目|playoutId/);
  assert.match(draft.content,/未播/);
  b.floorVerdict('cut',{clearedResponseId:'speech',playedText:'月亮。'});
  const after = b.messagesWith();
  assert.doesNotMatch(JSON.stringify(after),/题目|playoutId/);
  assert.match(after.find(m=>m.role==='assistant').content,/月亮。.*打断/);
  assert.deepEqual(after.find(m=>m.tool_calls).tool_calls.map(c=>c.id),['b']);
  assert.deepEqual(after.filter(m=>m.role==='tool').map(m=>m.content),['搜索证据']);
  assert.equal(draft.tool_calls.length,2);
  b.close();
});

test('a classroom lookup exposes elapsed time to the agent, without a budget or transcript changes', async () => {
  let now = 500;
  const h = harness({options:{now:()=>now},tools:[SEARCH],replies:[
    [{type:'tools',calls:[{id:'w',name:'web_search',arguments:'{}'}]}],
    [{type:'tools',calls:[{id:'retry',name:'web_search',arguments:'{}'}]}],
    [{type:'text',text:'有结果了。'}]]});
  const b = h.bridge;
  await b.connect();
  b.setGoal({preparedSlides:true,dialogue:()=>true,tools:[]});
  h.say('最近一次日食？'); await settle();
  now+=13000;
  b.submitToolResult('w',{error:'timeout'}); await settle();
  assert.match(h.requests.at(-1).messages.at(-1).content,/1次失败.*13秒/);
  assert.equal(h.calls.at(-1).callId,'retry');
  now+=2000;
  b.submitToolResult('retry',{result:'找到资料'}); await settle();
  const messages = h.requests.at(-1).messages;
  assert.match(messages.at(-1).content,/2次联网.*1次失败.*15秒/);
  assert.doesNotMatch(JSON.stringify(messages),/lookupAt|lookupError/);
  assert.equal(messages.filter(m=>m.role==='tool').length,2);
  assert.doesNotMatch(JSON.stringify(b.history),/距首次查询/);
  assert.doesNotMatch(JSON.stringify(b.messagesWith({role:'user',content:'下一个问题'})),/距首次查询/);
  h.say('月球有多大？'); await settle();
  assert.equal(b.lookupProgress(),'');
  b.close();
});

test('prepared handoff reads the approved lines, without a second model introduction', async () => {
  const h = harness({replies:[[{type:'text',text:'今天来认识影子。'}],[{type:'text',text:'No, wait. 重新开场。'}]]});
  const b = h.bridge;
  b.setGoal({preparedSlides:true, instructions:'teach', tools:[{...LESSON,name:'lesson_ask'}], state:()=> 'slide'});
  b.queueGoalNote('begin', {note:'introduce', current:()=>true, prepared:()=>({text:'光被挡住了。你看见了什么？',after:'lesson_ask'})});
  await settle();
  assert.equal(h.requests.length,1);
  assert.deepEqual(h.transcripts.filter(t=>t.final).map(t=>t.text),['今天来认识影子。','光被挡住了。你看见了什么？']);
  assert.deepEqual(h.calls.map(c=>c.name),['lesson_ask']);
  b.close();
});

test('typed classroom question cuts speech, reports the user turn and retains only the heard prefix', async () => {
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const h = harness({replies:[[{type:'text',text:'光被挡住了。后面没有听见。'}],[{type:'text',text:'因为不透光。'}]],
    options:{speak:async(text,{onPcm})=>{onPcm(Buffer.alloc(4800,1));await gate;}}});
  const b=h.bridge;
  b.setGoal({preparedSlides:true, instructions:'teach', tools:[], state:()=> 'slide'});
  b.queueGoalNote('begin');
  await settle();
  assert.ok(h.audio.length);
  const responseId=b.response.id;
  b.sendUserMessage('为什么？',{typed:true,position:{responseId,playedText:'光被挡住了。'}});
  release();
  await settle();
  assert.equal(h.transcripts.filter(t=>t.role==='user'&&t.typed).length,1);
  assert.equal(h.requests.length,2);
  assert.equal(h.clears.length,1);
  assert.doesNotMatch(JSON.stringify(h.requests[1].messages),/没有听见/);
  assert.match(JSON.stringify(h.requests[1].messages),/光被挡住了/);
  b.close();
});

test('a late result after an unillustrated answer ends with its tool receipt, not the board reminder', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h = harness({tools:[SEARCH], options:{now:Date.now, boardNotes:()=>{}}, replies:[searchRound,
    [{type:'text', text:'先带伞。早上冷。多穿点。'}], [{type:'text', text:'周五有雨。'}]]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('查天气');
  await advance(t);
  await advance(t, 5000);
  h.say('带什么好？');
  await advance(t);
  for (let i=0;i<4;i++) await advance(t,1);
  assert.equal(h.bridge.history.at(-1).boardReminder, true);
  h.bridge.submitToolResult('pending',{result:'周五有雨'});
  await advance(t);
  const messages = h.requests.at(-1).messages;
  assert.equal(messages.at(-1).tool_call_id, 'pending');
  assert.equal(messages.at(-2).tool_calls[0].id, 'pending');
  assert.equal(messages.filter(m=>m.tool_call_id==='pending').length, 1);
  assert.equal(messages.filter(m=>m.role==='system' && m.content.includes('刚才这段回答没有写画面提示')).length, 1);
  await advance(t,1);
  assert.deepEqual(wordsOf(h), ['先带伞。早上冷。多穿点。','周五有雨。']);
});

test('split analysis markers stay out of speech, captions, board notes and the next user turn', async t => {
  const notes = [], speech = [];
  const h = harness({tools:[SEARCH], options:{boardNotes:note=>notes.push(note), speak:async text=>speech.push(text)},
    replies:[[' \n','<','|ana','lysis|>','PRIVATE。〔图片：PRIVATE〕','PRIVATE。'].map(text=>({type:'text',text}))]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('查天气');
  await settle();
  assert.deepEqual(speech, []);
  assert.deepEqual(notes, []);
  assert.equal(h.transcripts.some(t=>t.role==='assistant'), false);
  assert.equal(h.bridge.history.some(m=>m.content?.includes('PRIVATE')), false);
  assert.ok(h.events.some(e=>e.diagnostic?.stage==='ultra-thought-dropped'));
  h.say('讲故事');
  await settle();
  assert.equal(h.requests.at(-1).messages.at(-1).content,'讲故事');
});

test('marked internal spans are filtered regardless of stream boundaries', () => {
  for (const [raw,expected] of [
    ['\n<analysis>PRIVATE</analysis>答案。','答案。'],
    ['好。<analysis>PRIVATE</analysis>答案。','好。答案。'],
    ['好。<|analysis|>PRIVATE','好。'],
    ['好。<think>PRIVATE</think>答案。','好。答案。'],
    ['一<二，五>四。','一<二，五>四。'],
    ['Here is my analysis of the trip.','Here is my analysis of the trip.'],
  ]) {
    for (let i=0;i<=raw.length;i++) {
      const f=createThoughtFilter();
      assert.equal(f.push(raw.slice(0,i)).text+f.push(raw.slice(i)).text+f.flush(),expected);
    }
  }
});
const frameResponse = (deltas, finish_reason = 'stop') => new Response([...deltas.map(delta => ({delta})), {delta: {}, finish_reason}].map(
  choice => 'data: ' + JSON.stringify({choices: [choice]}) + '\n\n').join('') + 'data: [DONE]\n\n', {headers:{'content-type':'text/event-stream'}});

test('the real harness continues a two-tool batch once, with the original roles, ids and schemas', async t => {
  const wire = [], calls = [], spoken = [], errors = [];
  const chat = createUltraChat({apiKey:'unit', fetchImpl:async (_, init)=>{
    wire.push(JSON.parse(init.body));
    if(wire.length===1) return frameResponse([{content:'我查查。'}, {tool_calls:['一','二'].map((query,index)=>({
      id:'call-'+index, index, type:'function', function:{name:'web_search', arguments:JSON.stringify({query})}}))}], 'tool_calls');
    return frameResponse([{content:'结果都到了。'}]);
  }});
  const h = harness({tools:[SEARCH],options:{chat}});
  h.bridge.request.onToolCall = c => calls.push(c);
  h.bridge.request.onDiagnostic = e => { if(e.stage==='ultra-failed')errors.push(e.message); };
  h.bridge.request.onTranscript = (role, text, final) => { if(role==='assistant' && final) spoken.push(text); };
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('两地天气呢');
  await settle();
  assert.equal(calls.length, 2, JSON.stringify(errors));
  assert.deepEqual(wire[0].tools,[{type:'function',function:{name:SEARCH.name,description:SEARCH.description,parameters:SEARCH.parameters}}]);
  assert.deepEqual(wire[0].messages.map(m=>m.role),['system','user']);
  assert.deepEqual(calls.map(c=>c.args.query),['一','二']);
  h.bridge.submitToolResult('call-1', {result:'雨'});
  await tick(5);
  assert.equal(wire.length,1);
  h.bridge.submitToolResult('call-0', {result:'晴'});
  await settle();
  assert.deepEqual(errors,[]);
  assert.equal(wire.length,2);
  assert.deepEqual(wire[1].messages.map(m=>m.role),['system','user','assistant','tool','tool']);
  assert.deepEqual(wire[1].messages.slice(-2).map(m=>[m.tool_call_id, JSON.parse(m.content).result]),[['call-0','晴'],['call-1','雨']]);
  assert.deepEqual(spoken,['我查查。','结果都到了。']);
});

test('the real harness discards a completed speculative tool when the final question changes', async t => {
  const wire=[];
  const chat=createUltraChat({apiKey:'unit',fetchImpl:async (_,init)=>{
    wire.push(JSON.parse(init.body));
    return wire.length===1?frameResponse([{tool_calls:[{id:'stale',index:0,type:'function',function:{name:'web_search',arguments:'{"query":"旧话"}'}}]}],'tool_calls')
      :frameResponse([{content:'新话题。'}]);
  }});
  const h=harness({tools:[SEARCH],options:{chat,speculateMs:1}});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('帮我查一下天气',{final:false});await settle();
  assert.equal(wire.length,1);
  assert.equal(h.calls.length,0);
  h.say('不对我想讲别的');await settle();
  assert.equal(wire.length,2);
  assert.equal(h.calls.length,0);
  assert.equal(h.bridge.history.at(-1).content,'新话题。');
  assert.ok(!JSON.stringify(wire[1].messages).includes('旧话'));
});

test('a cancelled or timed-out harness operation stops the HTTP stream and leaves the next caller alone', {timeout: 4000}, async () => {
  for (const mode of ['caller', 'timeout']) {
    const started = Promise.withResolvers();
    const controller = new AbortController();
    let pending, attempts = 0;
    const chat = createUltraChat({apiKey: 'unit', timeoutMs: mode === 'timeout' ? 100 : 1800, fetchImpl: async (_, init) => {
      if (++attempts > 1) return frameResponse([{content:'听到了。'}]);
      pending = init.signal;
      started.resolve();
      return new Promise((_, reject) => pending.addEventListener('abort', () => reject(pending.reason), {once:true}));
    }});
    const messages = [{role:'user',content:'一个问题'}];
    const first = Array.fromAsync(chat({messages, signal:controller.signal}));
    await started.promise;
    const second = Array.fromAsync(chat({messages}));
    if (mode === 'caller') controller.abort();
    await assert.rejects(first, {name:mode === 'caller' ? 'AbortError' : 'TimeoutError'});
    assert.ok(pending.aborted);
    assert.deepEqual(await second, [{type:'text', text:'听到了。'}]);
    assert.equal(attempts, 2);
  }
});

test('the harness fails closed on malformed tools, suppresses raw diagnostics and never retries a provider failure', async t => {
  const logged = [];
  for (const method of ['log','error','warn','debug','info']) t.mock.method(console, method, (...args) => logged.push(args));
  const bad = 'private-unparseable';
  let attempts = 0;
  const ask = fetchImpl => Array.fromAsync(createUltraChat({apiKey:'unit',fetchImpl})({
    messages:[{role:'user',content:'一个问题'}],tools:chatTools([SEARCH]),
  }));
  await assert.rejects(ask(async () => {
    attempts++;
    return Response.json({error:{message:bad}},{status:503});
  }), {message:'Ultra HTTP 503'});
  assert.equal(attempts,1);
  for (const args of ['{' + bad,'[1]']) {
    const items = await ask(async () => frameResponse([{tool_calls:[{id:'rejected', index:0, type:'function',
      function:{name:'web_search', arguments:args}}]}], 'tool_calls'));
    assert.ok(!items.some(item => item.type === 'tools'));
  }
  assert.ok(!JSON.stringify(logged).includes(bad));
});

test('the SDK refuses unknown names, including a complete offered name followed by another fragment', async () => {
  for (const parts of [['unavailable'], ['web_'], ['web_search', '_private']]) {
    const invoked = [], messages = [{role:'user',content:'试一下'}];
    const chat = createUltraChat({apiKey:'offline', fetchImpl:async () => frameResponse(parts.map((name,i) => ({
      tool_calls:[{index:0, ...(i === 0 && {id:'denied',type:'function'}), function:{name,arguments:i === 0 ? '{}' : ''}}],
    })), 'tool_calls')});
    const items = await Array.fromAsync(chat({messages,tools:chatTools([SEARCH], call => invoked.push(call))}));
    const denied = items.find(item => item.type === 'tools');
    assert.equal(denied.calls[0].function.name, parts.join(''));
    const {promise, resolve} = Promise.withResolvers();
    denied.confirm(receipts => { resolve(receipts); return false; });
    const [receipt] = await promise;
    assert.equal(receipt.tool_call_id, 'denied');
    assert.deepEqual(JSON.parse(receipt.content), {ok:false,reason:'not-available'});
    assert.deepEqual(invoked, []);
  }
});

test('Ultra uses the call transport for both model and speech, without sharing it with the next call', async () => {
  const dispatcher = {}, model = [], audio = [];
  const chat = createUltraChat({apiKey:'offline', fetchImpl:async (_, init) => {
    model.push(init.dispatcher);
    return frameResponse([{content:'好。'}]);
  }});
  const speak = createUltraSpeech({apiKey:'fixture', fetchImpl:async (_, init) => {
    audio.push(init.dispatcher);
    return new Response('{}');
  }});
  for (const transport of [dispatcher, undefined]) {
    await Array.fromAsync(chat({messages:[{role:'user',content:'你好'}], dispatcher:transport}));
    await speak('好。', {speaker:'unit', onPcm() {}, dispatcher:transport});
  }
  for (const seen of [model, audio]) {
    assert.equal(seen.length, 2);
    assert.equal(seen[0], dispatcher);
    assert.equal(seen[1], undefined);
  }
});

test('an isolated picture label never causes the model directions to be read out', () => {
  const split = createHintSplitter();
  const feed = '这是第一级。〔画面提示〕 model：完整火箭。现在分开。〔model：拉远镜头〕看这里。〔画面提示〕draw：轨迹';
  const spoken = [...feed].map(ch => split.push(ch).speech).join('');
  assert.equal(spoken, '这是第一级。现在分开。看这里。');
  assert.deepEqual(split.flush().map(({show}) => show), ['model：完整火箭。','model：拉远镜头','draw：轨迹']);
});

test('Ultra streams the first PCM sample before EOF and carries split samples across TTS frames', async () => {
  const {createUltraSpeech} = await import('./ultra-voice-provider.mjs');
  const first = Promise.withResolvers(), chunks = [];
  let body;
  const synth = createUltraSpeech({apiKey:'k', fetchImpl:async (_,init)=>{
    const req = JSON.parse(init.body);
    assert.equal(req.user.uid,'v-voice-ultra');
    assert.equal(req.req_params.audio_params.sample_rate,24000);
    return new Response(new ReadableStream({start(stream){body=stream;}}));
  }});
  const task = synth('第一步。',{speaker:'test',onPcm:pcm=>{chunks.push([...pcm]);first.resolve();}});
  const frame = data => JSON.stringify({code:0,data:Buffer.from(data).toString('base64')});
  const opening = Buffer.from(frame([1,2,3])+'\n');
  body.enqueue(opening.subarray(0,5)); body.enqueue(opening.subarray(5));
  await first.promise;
  assert.deepEqual(chunks,[[1,2]]);
  body.enqueue(Buffer.from(frame([4,5,6])));
  body.close(); await task;
  assert.deepEqual(chunks,[[1,2],[3,4,5,6]]);
});

test('the harness forwards individual deltas before the provider closes a sentence or a stream', async () => {
  const sent = Promise.withResolvers(), first = Promise.withResolvers();
  let stream;
  const frame = content => Buffer.from('data: ' + JSON.stringify({choices:[{delta:{content}}]}) + '\n\n');
  const chat = createUltraChat({apiKey:'unit',fetchImpl:async () => new Response(new ReadableStream({
    start(s) { stream=s; s.enqueue(frame('第一段。')); sent.resolve(); },
  }), {headers:{'content-type':'text/event-stream'}})});
  const reading = (async () => {
    const text=[];
    for await (const event of chat({messages:[{role:'user',content:'你好'}]})) {
      if (event.type === 'text') { text.push(event.text); first.resolve(event.text); }
    }
    return text;
  })();
  await sent.promise;
  // Send the next delta on the next event-loop turn. A 100 ms coalescing
  // buffer would return both at EOF and the first text would be wrong.
  await new Promise(resolve=>setImmediate(resolve));
  stream.enqueue(frame('第二段。'));
  stream.enqueue(Buffer.from('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
  stream.close();
  assert.deepEqual(await reading, ['第一段。','第二段。']);
  assert.equal(await first.promise,'第一段。');
});

// Assertions below exercise the real harness, mocking only HTTP and speaker I/O.
const functionCall = (id, query, index = 0) => ({id, index, type:'function',
  function:{name:SEARCH.name, arguments:JSON.stringify({query})}});

test('one harness operation runs parallel search, a dependent search, then one spoken answer', async t => {
  const wire = [], dispatched = [];
  let operations = 0;
  const chat = createUltraChat({apiKey:'offline', fetchImpl:async (_, init) => {
    const request = JSON.parse(init.body);
    wire.push(request);
    if (wire.length === 1) return frameResponse([{content:'好，我查查。'}, {tool_calls:[functionCall('x','甲'),functionCall('y','乙',1)]}], 'tool_calls');
    if (wire.length === 2) return frameResponse([{tool_calls:[functionCall('z','丙')]}], 'tool_calls');
    return frameResponse([{content:'三项都查完了。'}]);
  }});
  const h = harness({tools:[SEARCH],options:{chat:args => { operations++; return chat(args); }}});
  t.after(() => h.bridge.close());
  h.bridge.request.onToolCall = ({callId}) => {
    dispatched.push(callId);
    if (callId === 'y') {
      h.bridge.submitToolResult('y', {result:'乙'});
      h.bridge.submitToolResult('x', {result:'甲'});
    }
    if (callId === 'z') h.bridge.submitToolResult('z', {result:'丙'});
  };
  await h.bridge.connect();
  h.say('对比三项数据');
  await settle();
  assert.equal(operations, 1);
  assert.deepEqual(dispatched,['x','y','z']);
  assert.deepEqual(wire.map(w => w.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)), [[],['x','y'],['x','y','z']]);
  assert.deepEqual(wordsOf(h),['好，我查查。','三项都查完了。']);
  assert.ok(!JSON.stringify(wire).includes('receipts'));
  assert.equal(h.bridge.toolsOut(),false);
});

test('model budget leaves a last answer and a fresh caller gets a fresh budget', async t => {
  const wire = [];
  const chat = createUltraChat({apiKey:'offline', fetchImpl:async (_, init) => {
    wire.push(JSON.parse(init.body));
    return wire.length < 8 ? frameResponse([{tool_calls:[functionCall('x'+wire.length,'独立资料'+wire.length)]}], 'tool_calls')
      : frameResponse([{content:wire.length === 8 ? '先说已经确认的。' : '我还在。'}]);
  }});
  const h = harness({tools:[SEARCH],options:{chat}});
  t.after(() => h.bridge.close());
  h.bridge.request.onToolCall = ({callId}) => h.bridge.submitToolResult(callId,{result:callId});
  await h.bridge.connect();
  h.say('需要好多步的事');
  await settle();
  assert.equal(wire.length,8);
  assert.equal(wire[7].tools,undefined);
  assert.equal(wire[7].messages.filter(m => m.role === 'tool').length,7);
  h.say('还在吗');
  await settle();
  assert.equal(wire.length,9);
  assert.equal(wire[8].tools.length,1);
  assert.deepEqual(wordsOf(h),['先说已经确认的。','我还在。']);
});

test('a preempted draft does not even start its HTTP request; no side effect escapes', async t => {
  const wire = [];
  const chat = createUltraChat({apiKey:'offline', fetchImpl:async (_, init) => {
    wire.push(JSON.parse(init.body));
    return frameResponse([{content:'听清了。'}]);
  }});
  const h = harness({tools:[SEARCH],options:{chat}});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('查一下周四');
  h.say('改成周五');
  await settle();
  assert.equal(wire.length,1);
  assert.match(wire[0].messages.at(-1).content,/周四.*周五/u);
  assert.deepEqual(h.calls,[]);
  assert.deepEqual(wordsOf(h),['听清了。']);
});

test('a slow tool survives the model deadline; the next model step has a new timeout', async t => {
  const wire = [];
  const chat = createUltraChat({apiKey:'offline', timeoutMs:120, fetchImpl:async (_, init) => {
    wire.push(JSON.parse(init.body));
    return wire.length === 1 ? frameResponse([{tool_calls:[functionCall('slow','慢查询')]}], 'tool_calls')
      : frameResponse([{content:'查询结束。'}]);
  }});
  const h = harness({tools:[SEARCH],options:{chat}});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('慢一点的查询');
  await tick(180);
  assert.equal(h.calls.length,1);
  h.bridge.submitToolResult('slow',{result:'查到了'});
  await settle();
  assert.equal(wire.length,2);
  assert.equal(wire[1].messages.at(-1).tool_call_id,'slow');
  assert.deepEqual(wordsOf(h),['查询结束。']);
});

test('a closed call and an abandoned correction never start a new step from late tool results', async t => {
  const wire = [];
  const chat = createUltraChat({apiKey:'offline', fetchImpl:async (_, init) => {
    wire.push(JSON.parse(init.body));
    return frameResponse([{tool_calls:[functionCall('q','查询')]}], 'tool_calls');
  }});
  const h = harness({tools:[SEARCH],options:{chat}});
  t.after(() => h.bridge.close());
  await h.bridge.connect();
  h.say('查个资料');
  await settle();
  assert.equal(h.calls.length,1);
  h.say('我还有',{final:false});
  h.bridge.submitToolResult('q',{result:'资料'});
  await settle();
  h.bridge.close();
  await settle();
  assert.equal(wire.length,1);
  assert.equal(h.bridge.calls.size,0);
  assert.deepEqual(h.audio,[]);
});
