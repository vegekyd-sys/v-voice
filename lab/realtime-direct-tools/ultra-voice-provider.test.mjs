import test from 'node:test';
import assert from 'node:assert/strict';
import {createUltraSpeech, ultraChatFromNexus, UltraVoiceBridge, createSpeechChunker, createThoughtFilter, createHintSplitter, chatTools, createUltraChat, ULTRA_SPEECH_RULES, ULTRA_OWN_WORDS_RULES, ULTRA_BOARD_HINT_RULES, ULTRA_BOARD_HINT_FRAME} from './ultra-voice-provider.mjs';
import {observeRoom} from './ultra-room.mjs';
import {TOOLS} from './tools.mjs';
import {modelTraits, RELAY_MODELS} from './capabilities.mjs';

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

// Invented call content only.
const SEARCH = {type: 'function', name: 'web_search', description: '上网查', parameters: {type: 'object', properties: {query: {type: 'string'}}}};
const LESSON = {type: 'function', name: 'explain_on_board', parameters: {type: 'object'}};
function harness({replies = [], playbackEcho = () => false, scripted = () => false, ttsMs = 1, options = {}, tools = [SEARCH, LESSON]} = {}) {
  const events = [], audio = [], transcripts = [], calls = [], clears = [], done = [], requests = [];
  let asrOptions = null;
  const chat = ({messages, tools, signal, maxTokens}) => {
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
  const speak = async (text, {onPcm, signal}) => { await tick(ttsMs); if (!signal?.aborted) onPcm(Buffer.from(Array.from(text).map((_, i) => i % 256))); };
  const request = {instructions: '你是 V。', tools, ...(options.boardNotes ? {onBoardNotes: options.boardNotes} : {}), ...(options.hintRules ? {boardHintRules: options.hintRules} : {}), ...(options.wordless ? {wordless: options.wordless} : {}), ...(options.floorAnswer ? {onFloorAnswer: options.floorAnswer} : {}),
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
test('the turn handoff transport stays with an interrupted Ultra answer',()=>{
  for (const [options,mode,expected] of [
    [{floor:true},'agent',true],[{replace:true},'playing',true],[{replace:true},'agent',false],
    [{replace:true,leadIn:true},'playing',false],[{floor:true,source:'script'},'agent',false],
    [{floor:true},'ordinary',false],[{floor:true},'noYield',false],
  ]) {
    const b=new UltraVoiceBridge({instructions:'电话',tools:[],agentYield:mode!=='noYield',onFloorAnswer(){}},
      {agentFloor:mode!=='ordinary',speak:assert.fail});
    b.clientPlaying=mode==='playing';
    let handoff;
    try {
      b.beginResponse({...options,openSpeech:args=>{handoff=Boolean(args.handoff);return {serial:true,close(){}};}});
      assert.equal(handoff,expected);
    } finally {b.close();}
  }
});
test('Ultra limits a negotiated native playback decision to the contextual listener, without exposing tools',async()=>{
  for(const [nativeDisposition,agentFloor,contextualListening] of [
    [true,true,true],[true,true,false],[false,true,true],[true,false,true]]){
    const calls=[];
    const b=new UltraVoiceBridge({tools:[SEARCH],instructions:'',onFloorAnswer(){}},{
      agentFloor,nativeDisposition,chat:async function*(options){
        calls.push(options);
        yield {type:'text',text:'C'};
      }});
    b.asr={contextualListening};
    const o=b.beginOverlap({responseId:'story',said:'山坡上有一只羊',ahead:'在看大海。'});
    o.close('叔叔，帮我把袋子拿一下。');
    assert.equal(await o.decide('叔叔，帮我把袋子拿一下。',new AbortController().signal),'keep');
    const fast=nativeDisposition && agentFloor && contextualListening;
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0].tools,[]);
    assert.equal(calls[0].maxTokens,fast?8:1024);
    assert.equal(!!calls[0].disposition,fast);
    assert.equal(b.request.agentYield,undefined);
    assert.equal(b.history.length,0);
  }
});

for(const end of ['resume','cancel','replace']) {
  test('a paused line defers the next synthesis, leaves its first sample and other answers alone: '+end,async t=>{
    const wait=Promise.withResolvers(), gate=Promise.withResolvers(), playing=Promise.withResolvers();
    const spoken=[],heard=[],deferred=[];
    let old,ready=false;
    const start=new UltraVoiceBridge({
      instructions:'电话',tools:[],agentYield:true,onFloorAnswer(){},
      onAudio:bytes=>heard.push(bytes.toString()),
      synthesisWait:id=>old?.id===id && !ready ? wait.promise : null,
      onDiagnostic:e=>{if(e.kind==='synthesis-wait'){deferred.push(e.kind);gate.resolve();}},
    },{agentFloor:true,speak:assert.fail});
    t.after(()=>{wait.resolve();start.close();});
    const openSpeech=()=>({serial:true,close(){},async speak(text,{onPcm,peekNext}){
      spoken.push(text);
      onPcm(Buffer.from(text));
      if(text==='first'){
        await playing.promise;
        assert.equal(peekNext(),undefined);
      }
    }});
    old=start.beginResponse({openSpeech});
    for(const piece of ['first','second','third'])old.speech.add(piece);
    await tick();
    assert.deepEqual(heard,['first']);
    playing.resolve();await gate.promise;
    old.speech.add('last');
    const closed=start.finishResponse(old);
    await tick();
    assert.deepEqual(spoken,['first']);
    assert.deepEqual(deferred,['synthesis-wait']);
    if(end==='cancel')start.clearResponse('response-replaced');
    if(end==='replace'){
      const next=start.beginResponse({replace:true,openSpeech});
      next.speech.add('new');
      next.speech.add('answer');
      await start.finishResponse(next);
      assert.deepEqual(heard,['first','new','answer']);
    }
    if(end!=='resume')await closed;
    ready=true;
    wait.resolve();
    await closed;
    await tick();
    assert.deepEqual(spoken,end==='resume' ? ['first','second','third','last'] :
      end==='cancel'? ['first'] : ['first','new','answer']);
    assert.deepEqual(heard,spoken);
    assert.equal(start.responses.size,0);
  });
}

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
  const turn=h.events.find(e=>e.diagnostic?.stage==='ultra-turn').diagnostic;
  assert.equal(turn.asrTailMs,500);
  assert.equal(turn.inputEndToFirstAudioMs,500+turn.speechEndToFirstAudioMs);
  h.say('再讲个例子。');
  await settle();
  const next=h.events.filter(e=>e.diagnostic?.stage==='ultra-turn').at(-1).diagnostic;
  assert.notEqual(next,turn);
  assert.equal(next.inputEndToFirstAudioMs,undefined,'no estimate when ASR is ahead of the input clock');
  h.bridge.close();
});

test('tools reach Ultra as chat functions; the speech rules follow the call instructions', () => {
  assert.deepEqual(chatTools([{type: 'function', name: 'end_call', description: '挂断', parameters: {type: 'object'}}]), [{type: 'function', function: {name: 'end_call', description: '挂断', parameters: {type: 'object'}}}]);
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
  const h = harness({replies: [[{type: 'reasoning'}, {type: 'text', text: '可以呀，'}, {type: 'text', text: '我们先看看日程。'}, {type: 'usage', usage: {prompt_tokens: 100, completion_tokens: 20}}]]});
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

test('Ultra decides a room interruption between streaming clauses, even with an empty playout buffer', async t=>{
  for(const addressed of [false,true]){
    const gate=Promise.withResolvers(), waiting=Promise.withResolvers(), verdicts=[];
    const voice=Object.assign(({signal})=>({serial:true,close(){},async speak(text,{onPcm}){
      if(text==='第二句。'){waiting.resolve();await gate.promise;}
      if(!signal.aborted)onPcm(Buffer.from(text));
    }}),{warm(){},release(){}});
    const h=harness({replies:[
      [{type:'text',text:'[lang:fr]Bonjour ![lang:zh]第二句。'}],
      [{type:'text',text:addressed?'好，停下。':'-'}],
      [{type:'text',text:'-'}],
    ],options:{room:()=>({push(){},close(){},overlaps:()=>[]}),speech3:{forVoice:()=>voice},
      floorAnswer:answer=>{verdicts.push(answer);return false;}}});
    t.after(()=>{gate.resolve();h.bridge.close();});
    await h.bridge.connect();
    h.say('讲两句');
    await waiting.promise;
    await tick();
    assert.equal(h.audio.length,1);
    const first=h.bridge.response;
    h.say('有人说话了',{final:false});
    assert.equal(h.clears.length,0);
    assert.equal(first.live,true);
    h.say('有人说话了。');
    await settle();
    assert.deepEqual(verdicts,[addressed]);
    if(!addressed)assert.equal(h.bridge.response,first);
    gate.resolve();await settle();
    assert.deepEqual(h.audio.map(e=>e.pcm.toString()),['Bonjour !',addressed?'好，停下。':'第二句。']);
    assert.equal(h.clears.length,Number(addressed));
    if(addressed)assert.equal(h.clears[0].reason,'addressed');
    h.bridge.close();
  }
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

test('a names-only album speaks its labels, not queries, and keeps notes in spoken order', async () => {
  const noted = [];
  const h = harness({tools: [SEARCH], options: {boardNotes: n => noted.push(n)}, replies: [[
    {type:'text', text:'〔标题：海洋〕〔图集：加一张 海'},
    {type:'text', text:'豚（搜 dolphin 海面）〕\n〔图集：加一张 鲸鱼（搜 whale）〕'},
  ]]});
  await h.bridge.connect();
  h.say('再多找一点图片，每张只说名字');
  await settle();
  assert.deepEqual(noted.map(n => n.lines.map(l => l.say)), [['海豚。','鲸鱼。']]);
  assert.equal(noted[0].title, '海洋');
  assert.equal(noted[0].lines[0].show, '图集：加一张 海豚（搜 dolphin 海面）');
  assert.equal(h.transcripts.find(t => t.role==='assistant' && t.final).text, '海豚。鲸鱼。');
  assert.ok(h.audio.length);
  h.bridge.close();
});

test('silence, mixed instructions, unfinished hints and existing narration stay untouched', async () => {
  const note = '〔图集：加一张 海豚（搜 dolphin）〕';
  for (const text of ['〔标题：海洋〕', note+'〔draw：圆〕', note+'〔图集：加', note+'海豚。', '〔图集：加一张 <tag>（搜 dolphin）〕']) {
    const h = createHintSplitter();
    h.push(text);
    assert.deepEqual(h.album(), []);
  }
  const h = harness({tools:[SEARCH],options:{boardNotes:()=>{}},replies:[[{type:'text',text:'…'+note}]]});
  await h.bridge.connect();
  h.say('我想看');
  await settle();
  assert.equal(h.audio.length, 0);
  h.bridge.close();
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

test('the board\'s own hint rules, when the call has them, follow the frame in place of the short ones', () => {
  const h = harness({tools: [SEARCH], options: {boardNotes: () => {}, hintRules: '# 画面提示 show\n- 虚构的规则'}});
  assert.ok(h.bridge.instructions.includes(`${ULTRA_BOARD_HINT_FRAME}\n# 画面提示 show\n- 虚构的规则`));
  assert.ok(!h.bridge.instructions.includes(ULTRA_BOARD_HINT_RULES));
});

test('a long answer written without hints gets Ultra a reminder for the answers after it', async () => {
  const h = harness({tools: [SEARCH], options: {boardNotes: () => {}}, replies: [[{type: 'text', text: '火车先是马拉的。后来装上了蒸汽机。再后来用上了电。'}], [{type: 'text', text: '好的。'}]]});
  await h.bridge.connect();
  h.say('火车怎么来的');
  await settle();
  assert.equal(h.bridge.history.at(-1).role, 'system');
  assert.match(h.bridge.history.at(-1).content, /画面提示/u);
  h.say('谢谢');
  await settle();
  assert.equal(h.bridge.history.filter(m => m.role === 'system').length, 1, 'a short answer is not reminded');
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
    [{type: 'text', text: '好，我查一下。'}, {type: 'tools', calls: [{id: 'c1', name: 'web_search', arguments: '{"query":"周末天气"}'}]}],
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
  const h = harness({replies: [[{type: 'text', text: '我看看。'}, {type: 'tools', calls: [{id: 'c2', name: 'web_search', arguments: '{}'}]}], [{type: 'text', text: '今天晴，明天有雨。'}]]});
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
  const h = harness({options: {toolWaitMs: 50}, replies: [[{type: 'text', text: '我看看。'}, {type: 'tools', calls: [{id: 'c3', name: 'web_search', arguments: '{}'}]}], [{type: 'text', text: '好的。'}]]});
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
  const h = harness({replies: [[{type: 'text', text: '双击机身的键就行。'}, {type: 'tools', calls: [{id: 'c4', name: 'process', arguments: '{}'}]}], [{type: 'text', text: '- 双击机身的键就行。'}]]});
  await h.bridge.connect();
  h.say('怎么切到 USB');
  await settle();
  h.bridge.submitToolResult('c4', {error: 'no such tool'});
  await settle();
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text), ['双击机身的键就行。']);
});

const searchRound = [{type:'tools',calls:[{id:'pending',name:'web_search',arguments:'{"query":"天气"}'}]}];
const wordsOf = h => h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text);
const advance = async (t, ms = 0) => {
  t.mock.timers.tick(ms);
  await new Promise(resolve => setImmediate(resolve));
};

test('a silent lookup learns only on its own audible receipt, and never after a turn change',async t=>{
  for (const stale of [false,true]) {
    const h=harness({options:{agentFloor:true,floorAnswer(){},room:()=>({push(){},close(){},overlaps:()=>[]})},
      replies:[searchRound,[{type:'text',text:'周五有雨。'}]]});
    const b=h.bridge;
    t.after(()=>b.close());
    await b.connect();
    b.sendAudio(pcm(vowel(1.6,-24,160)));
    b.heard({body:{result:{utterances:[{text:'查查周五天气',definite:true,start_time:0,end_time:1600}]}}});
    await settle();
    const origin=b.roomTurn;
    assert.ok(origin?.used);
    assert(!origin.answered);
    assert.equal(h.audio.length,0);
    if(stale)b.roomTurn={id:'another'};
    b.submitToolResult('pending',{result:'周五有雨'});
    await settle();
    assert.ok(h.audio.length>0);
    assert.equal(Boolean(origin.answered),!stale);
  }
});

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

test('only a repeated partial covering the newer speech may retry an unstarted draft', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10000});
  for (const which of ['caught up','repeated','short','moved','voice resumed','playing','disabled']) {
    const h = harness({options:{now:Date.now, speculateMs:50, room:()=>({
      push(){},close(){},overlaps:()=>[],
      watchEnds:which==='disabled'?undefined:()=>({push(){},close(){}}),
    })},replies:[searchRound]});
    await h.bridge.connect();
    const stream=(end_time,start_time=0)=>h.asrOptions().onResult({body:{result:{utterances:[{
      text:'查一下天气', start_time, end_time, definite:false, additions:{source:'stream'},
    }]}}});
    const voice=()=>h.bridge.sendAudio(pcm(vowel(0.2,-24,160)));
    const quiet=()=>h.bridge.sendAudio(Buffer.alloc(200*32));
    voice();voice();
    stream(200);
    await advance(t,50);
    assert.equal(h.requests.length,0);
    if (which==='playing') h.bridge.room.playbackStarted('new');
    quiet();
    const end=which==='repeated'?200:which==='short'?360:600;
    stream(end,which==='moved'?120:0);
    if (which==='voice resumed') voice();
    await advance(t,50);
    assert.equal(h.requests.length,Number(which==='caught up'),which);
    if (which==='caught up') {
      quiet();stream(800);
      await advance(t,50);
      assert.equal(h.calls.length+h.audio.length+h.transcripts.length,0);
      assert.equal(h.requests.length,1);
      h.bridge.utteranceEnded('查一下天气。',{start:0,end:800});
      await advance(t);
      assert.equal(h.calls.length,1);
      assert.equal(h.requests.length,1);
    }
    h.bridge.close();
  }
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
    [{type:'tools',calls:[{id:'image', name:'create_visual', arguments:'{}'}]}],
    [{type:'tools',calls:['today','tomorrow'].map(id=>({id, name:'web_search', arguments:'{}'}))}],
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
    [{type:'tools', calls: ['a', 'b'].map(id => ({id, name:'memory_search', arguments:'{}'}))}],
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
    [{type:'tools', calls:[{id:'a', name:'memory_search', arguments:'{}'}]}],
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
    [{type:'text',text:'好，换成蓝色。'},{type:'tools',calls:[{id:'a',name:'create_visual',arguments:JSON.stringify({kind})}]}],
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
  const h = harness({replies: [[{type: 'text', text: '我想想怎么讲。'}, {type: 'tools', calls: [{id: 'L1', name: 'explain_on_board', arguments: '{"topic":"彩虹"}'}]}]]});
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
const taskRequest = {id: 'task1', name: 'delegate_to_v', arguments: '{"question":"核对评审记录"}'};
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
  const lookup = {id: 'lookup', name: 'web_search', arguments: '{"query":"天气"}'};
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
    [{type: 'text', text: '好，我去查。'}, {type: 'tools', calls: [{id: 'T1', name: 'delegate_to_v', arguments: '{"question":"虚构小镇两日游"}'}]}],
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

test('only a continuation of a yielded question tells both answer paths that V already stopped',async t=>{
  let speaking=true;
  const h=harness({scripted:()=>speaking,options:{agentFloor:true,floorAnswer:()=>false}});
  const b=h.bridge,requests=[];
  t.after(()=>b.close());
  Object.assign(b.request,{agentYield:true,
    spokenSoFar:()=>({responseId:'line',said:'这艘船刚离开港口。',ahead:'风很大。'})});
  b.chat=async function*({messages,disposition,tools}){
    if (disposition) {
      assert.deepEqual(tools,[]);
      yield {type:'text',text:'L'};
      return;
    }
    requests.push(messages);
    const text=messages.at(-1).content;
    yield {type:'text',text:text.includes('先别说')&&!text.includes('怎么看')?'…':'该往回开，风太大了。'};
  };
  await b.connect();
  b.playbackState(true);
  h.say('先别说');
  await settle();
  speaking=false;
  b.playbackState(false);
  const before=b.messagesWith({role:'user',content:'让我想一会儿'});
  assert.match(before[0].content,/已经停下，把话让给对方/);
  assert.doesNotMatch(b.messagesWith(null,'unrelated-result')[0].content,/已经停下，把话让给对方/);
  h.say('让我想一会儿');
  await settle();
  assert.equal(h.audio.length,0);
  assert.equal(requests.at(-1)[0].content,before[0].content);
  assert.match(requests.at(-1).at(-1).content,/先别说.*让我想/);
  h.say('那你怎么看');
  await settle();
  assert.match(requests.at(-1)[0].content,/已经停下，把话让给对方/);
  assert.deepEqual(wordsOf(h),['该往回开，风太大了。']);
  h.say('再讲个故事');
  await settle();
  assert.doesNotMatch(requests.at(-1)[0].content,/已经停下，把话让给对方/);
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
  const chat = createUltraChat({effort: 'low', fetchImpl: async (url, init) => { sent = {url, body: JSON.parse(init.body), auth: init.headers.authorization}; return new Response(lines); }});
  const items = [];
  for await (const item of chat({messages: [{role: 'user', content: '嗨'}], tools: chatTools([{name: 'web_search'}])})) items.push(item);
  assert.equal(sent.url, 'https://api.fireworks.ai/inference/v1/chat/completions');
  assert.equal(sent.body.model, 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast');
  assert.equal(sent.body.reasoning_effort, 'low');
  assert.ok(!('reasoning' in sent.body));
  assert.ok(!('provider' in sent.body));
  assert.ok(!('max_tokens' in sent.body));
  assert.equal(sent.body.stream, true);
  assert.equal(sent.auth, undefined);
  assert.deepEqual(items.map(i => i.type), ['reasoning', 'text', 'usage', 'tools']);
  assert.deepEqual(items.at(-1).calls, [{id: 'x1', name: 'web_search', arguments: '{"q":1}'}]);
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
    replies:[[{type:'text',text:'可以，去河边。〔照片：河岸〕'},{type:'tools',calls:[{id:'map',name:'web_search',arguments:'{}'}]}]]});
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
    [{type:'text',text:'先看看火车。〔照片：火车〕'},{type:'tools',calls:[{id:'train',name:'web_search',arguments:'{}'}]}],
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
  const h = harness({tools: TOOLS, options: {toolWaitMs: 50}, replies: [
    [{type: 'text', text: '行，我做一张。'}, {type: 'tools', calls: [{id: 'p1', name: 'exec', arguments: '{}'}]}],
    [{type: 'tools', calls: [{id: 'p2', name: 'process', arguments: '{}'}]}],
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
    [{type: 'text', text: '行，我做一张。'}, {type: 'tools', calls: [{id: 'q1', name: 'exec', arguments: '{}'}]}],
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
    [{type: 'text', text: '行，我做一张。'}, {type: 'tools', calls: [{id: 's1', name: 'exec', arguments: '{}'}]}],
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
    [{type:'text',text:'好，我来画。'},{type:'tools',calls:[{id:'art',name:'exec',arguments:'{}'}]}],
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

// Mirror the interface of the host module, without a credential or network.
function managedNexus(nexusFetch, overrides = {}) {
  return {
    nexusFetch,
    voiceRoute(create, standard) {
      const model = standard ? 'deepseek-v4p1-flash-1214' : 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast';
      const options = {apiKey:'managed', model, effort:'low', endpoint:'https://api.fireworks.ai/inference/v1/chat/completions', fetchImpl:nexusFetch, ...overrides};
      return {model, effort:'low', chat:create(options)};
    },
  };
}

test('Ultra requires the host-managed Nexus route even if a legacy key is available', async () => {
  const attempts = [];
  const transport = async (url, init) => {
    attempts.push({url, init});
    return new Response('data: [DONE]\n\n');
  };
  assert.equal(createUltraChat({apiKey:'legacy'}), null);
  await assert.rejects(ultraChatFromNexus({load:async()=>{throw Error('Nexus unavailable');}}), /Nexus unavailable/);
  for (const wrong of [{endpoint:'https://openrouter.ai/api/v1/chat/completions'}, {model:'legacy'}, {effort:'high'}, {fetchImpl:fetch}]) {
    await assert.rejects(ultraChatFromNexus({load:()=>managedNexus(transport, wrong)}),/Unexpected Ultra Nexus/);
  }
  assert.equal(attempts.length, 0);
  const route = await ultraChatFromNexus({load:()=>managedNexus(transport)});
  for await (const _ of route.chat({messages:[], disposition:true})) {}
  assert.equal(attempts.length, 1);
  const [{url,init}] = attempts;
  assert.equal(url, 'https://api.fireworks.ai/inference/v1/chat/completions');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.authorization, undefined);
  assert.equal(JSON.parse(init.body).reasoning_effort, 'none');
});

test('Ultra propagates subscription errors without changing provider or retrying through a router', async () => {
  for (const status of [401, 429, 503]) {
    const sent = [];
    const route = await ultraChatFromNexus({load:()=>managedNexus(async url=>{
      sent.push(url);
      return new Response('fixture',{status});
    })});
    await assert.rejects(route.chat({messages:[]}).next(), {status});
    assert.deepEqual(sent,['https://api.fireworks.ai/inference/v1/chat/completions']);
  }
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
  assert.deepEqual(sent.tools.map(tool => tool.function.name), ['web_search', 'lesson_continue'], 'the call\'s own tools stay; the one the goal stands in for is put away');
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
  assert.deepEqual(h.bridge.tools.map(tool => tool.function.name), ['web_search', 'explain_on_board'], 'the call is as it was');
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

test('Ultra fallback carries only the current piece pronunciation, including after a dialect switch', async () => {
  const requests=[];
  const fetchImpl=async (_,request)=>{
    requests.push(JSON.parse(request.body).req_params);
    return new Response(JSON.stringify({data:'AQI='})+'\n');
  };
  const pcm=[];
  const options={speaker:'test',speechRate:-8,onPcm:p=>pcm.push(p)};
  const speak=createUltraSpeech({apiKey:'fixture',multilingual:true,fetchImpl});
  for (const [language,expected] of [
    ['fr',{explicit_language:'fr'}],['zh',null],['ja',{explicit_language:'ja'}],
    ['zh-CN-x-shanghai',{explicit_dialect:'shanghai'}],['en',null],
    ['yue',{explicit_dialect:'yue'}],['zh-CN-x-sichuan',{explicit_dialect:'sichuan'}],
    ['ko',{explicit_language:'ko'}],['auto',null],['zh-CN-x-unknown',null],
    ['fr][lang:ja',null],['constructor',null],[undefined,null],
  ]) {
    await speak('same [lang:fr] text',{...options,language});
    assert.deepEqual(requests.at(-1),{text:'same [lang:fr] text',speaker:'test',
      ...(expected && {additions:JSON.stringify(expected)}),
      audio_params:{format:'pcm',sample_rate:24000,speech_rate:-8}});
  }
  const original=createUltraSpeech({apiKey:'fixture',fetchImpl});
  await original('Bonjour.',{...options,language:'fr'});
  assert.equal(Object.hasOwn(requests.at(-1),'additions'),false);
  assert.equal(pcm.length,requests.length);
  assert.ok(pcm.every(p=>p.equals(Buffer.from([1,2]))));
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
    [{type:'text',text:'查到了。'}, {type:'usage',usage:{prompt_tokens:50_000}}],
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
  const h=harness({replies:[[{type:'text',text:'收到。'},{type:'usage',usage:{prompt_tokens:699_999}}]]});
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
  assert.ok(h.bridge.messagesWith().some(m=>m.content.includes('刚才这段回答没有写画面提示')));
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

test('an audible fallback to an overloaded model is never a successful turn in latency data',async t=>{
  const chat=createUltraChat({fetchImpl:async()=>new Response('fixture only',{status:503})});
  const h=harness({options:{chat}});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  assert.equal(h.asrOptions().hotwords,undefined);
  h.say('可以听见吗？');
  await settle();
  assert.equal(h.audio.length,1);
  const turn=h.events.find(e=>e.diagnostic?.stage==='ultra-turn')?.diagnostic;
  assert.equal(turn.failed,true);
  assert.equal(turn.status,503);
  assert.equal(JSON.stringify(turn).includes('fixture only'),false);
});

for (const room of [false,true]) for (const typed of [false,true]) {
  test(`a report between words cannot swallow the next ${typed?'typed':'spoken'} question (room=${room})`,async t=>{
    const question='三加五是多少';
    const h=harness({tools:[DELEGATE],options:room?{room:()=>({push(){},close(){},overlaps:()=>[]})}:{},
      replies:[accepted,[{type:'text',text:'八。'}],[{type:'text',text:taskReply.spokenSummary}]]});
    t.after(()=>h.bridge.close());
    await h.bridge.connect();
    h.say('请核对评审记录');await settle();
    h.bridge.beginBackgroundTool('task1','核对评审记录');
    if(typed) h.bridge.playbackState(true);
    else h.say('三加五',{final:false});
    h.bridge.completeBackgroundTool('task1',taskReply,{whole:true});
    if(typed) {
      h.bridge.sendUserMessage(question,{typed:true});
      h.bridge.playbackState(false);
    } else h.say(question);
    await settle();
    assert.equal(h.requests.length,3);
    assert.equal(h.requests[1].messages.at(-1).content,question);
    assert.equal(h.requests[2].messages.at(-1).tool_call_id,'task1');
    assert(!h.requests[2].messages.some(m=>m.content?.includes(question)));
    assert.deepEqual(h.requests[2].tools,[]);
    assert.equal(h.calls.length,1);
    assert.deepEqual(wordsOf(h),['好，我去查。','八。',taskReply.spokenSummary]);
  });
}

test('owner iPhone selects standard on the same Nexus subscription and retains Low effort',async()=>{
  const bodies=[];
  for(const standard of [false,true]){
    const route=await ultraChatFromNexus({standard,load:()=>managedNexus(async(url,init)=>{
      assert.equal(url,'https://api.fireworks.ai/inference/v1/chat/completions');
      bodies.push(JSON.parse(init.body));
      return new Response('data: [DONE]\n\n');
    })});
    for await(const _ of route.chat({messages:[]})){}
  }
  const [fast,standard]=bodies;
  assert.equal(fast.model,'accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast');
  assert.deepEqual(standard,{...fast,model:'deepseek-v4p1-flash-1214'});
  assert.equal(standard.reasoning_effort,'low');
  assert.equal(standard.provider,undefined);
});

test('agent holds an unrelated report while another voice continues across the end of playback',async t=>{
  const h=harness({tools:[DELEGATE],options:{agentFloor:true,floorAnswer:()=>false},
    replies:[accepted,[{type:'text',text:'八。'}],[{type:'text',text:taskReply.spokenSummary}]]});
  const b=h.bridge;
  t.after(()=>b.close());
  await b.connect();
  h.say('请核对评审记录');await settle();
  b.beginBackgroundTool('task1','核对评审记录');
  b.playbackState(true);
  b.completeBackgroundTool('task1',taskReply,{whole:true});
  b.partial('三加');
  b.input.competing=true;
  b.room={changed:()=>true,reset(){},close(){}};
  b.playbackState(false);
  await settle();
  b.room=null;
  assert.equal(h.requests.length,1);
  b.utteranceEnded('三加五呢？');
  await settle();
  assert.deepEqual(wordsOf(h),['好，我去查。','八。',taskReply.spokenSummary]);
  assert.equal(h.calls.length,1);
});

test('a failed or empty read leaves even a short, aligned, still-held final to the ordinary model',async t=>{
  for(const mode of ['brief','empty','released','ended','other','late','long','correction','mixture','new voice','reply','keep','off']){
    const verdicts=[];
    const h=harness({scripted:()=>true,options:{agentFloor:true,floorAnswer:v=>{verdicts.push(v);return false;}}});
    const b=h.bridge;
    t.after(()=>b.close());
    let reads=0, held=true;
    b.chat=async function*({disposition,tools}){
      if (disposition) {
        reads++;
        assert.deepEqual(tools,[]);
        if (mode==='released') held=false;
        if (mode==='empty') return;
        if (mode==='keep'||mode==='reply') yield {type:'text',text:mode==='keep'?'K':'R'};
        else throw Error('disposition unavailable');
      } else yield {type:'text',text:'下面我再讲一段。'};
    };
    Object.assign(b.request,{
      agentYield:mode!=='off',awaitingFloorAnswer:()=>mode!=='ended',previewHeld:id=>id==='line' && held,
      spokenSoFar:()=>({responseId:'line',said:'从前有一只鸟。',ahead:'它飞到了山顶。'}),
    });
    await b.connect();
    b.playbackState(true);
    b.speechAfter=()=>mode==='new voice';
    b.acousticCue={id:mode==='other'?'else':'line',start:100,end:680,sent:b.now(),
      overBed:mode==='mixture',kind:mode==='correction'?'correction':'stop'};
    b.utteranceEnded('停一下',{start:mode==='late'?650:100,end:mode==='long'?2000:900});
    await settle();
    assert.equal(reads,Number(mode!=='off'),mode);
    const waits=h.events.filter(e=>e.diagnostic?.stage==='ultra-acoustic' && e.diagnostic.kind==='wait');
    assert.equal(waits.length,0,mode);
    if (mode==='brief'||mode==='empty') {
      assert.deepEqual(wordsOf(h),['下面我再讲一段。']);
      assert.equal(h.calls.length,0);
      assert.ok(h.audio.length,mode);
    }
    if(mode==='reply')assert.ok(h.audio.length,mode);
    if(mode==='keep')assert.deepEqual(verdicts,[false]);
    b.close();
  }
});

test('a provisional speaker change cannot publish a draft over the same caller finishing a question',async t=>{
  const h=harness({options:{agentFloor:true,floorAnswer:()=>false},
    replies:[[{wait:6},{type:'text',text:'这是一座城市。'}],[{type:'text',text:'这里的人通常骑车。'}]]});
  const b=h.bridge;
  t.after(()=>b.close());
  await b.connect();
  b.utteranceEnded('说说这座城');
  b.room={competing:()=>true,close(){}};
  b.partial('这里的居民');
  b.room=null;
  await settle();
  assert.deepEqual(h.audio,[]);
  b.utteranceEnded('这里的居民怎么通勤？');
  await settle();
  assert.equal(h.requests.at(-1).messages.at(-1).content,'说说这座城，这里的居民怎么通勤？');
  assert.deepEqual(wordsOf(h),['这里的人通常骑车。']);
});

test('only the first confirmed foreground turn can leave a wholly declined opening out of the request',t=>{
  for (const mode of ['opening','same voice','no rise','older voice','waiting','overlap','draft','mixed',
    'changed','answered','played','lookup','tool','reset','provider','floor','closed']) {
    const b=harness({options:{agentFloor:mode!=='floor',floorAnswer(){}}}).bridge;
    const evidence={between(a,c){return {voicedMs:c-a,peakDb:a<10000||mode==='no rise'?-34:-19};}};
    const room=b.room=observeRoom({speakerTurns:mode!=='provider',evidence,
      tracker:{push(){},close(){},overlaps:(a,c)=>[{ms:c-a,segment:{id:'x',speakerId:'mix'}}]}});
    t.after(()=>b.close());
    b.asr={speakerTurns:true,close(){}};
    b.history.push({role:'assistant',content:'早安。'});
    const add=(start,end,person,text,playing=false)=>{
      room.push(Buffer.alloc((end-start)*32));
      room.hear({start,end,text,playing,final:true,utterance:{additions:{source:'livetranslate',speaker_id:person}}});
      const turn=room.accepted('t'+start),m={role:'user',content:text};
      b.history.push(m);
      room.remember(m,turn);
      return turn;
    };
    const a=add(0,5000,mode==='older voice'?3:1,'first');
    if (mode==='answered') room.answered(a,'x');
    else if(mode!=='waiting')room.aside(a);
    if(mode==='mixed')a.mixed=[1,2];
    if(mode==='changed')b.history.at(-1).content+=' changed';
    if(mode==='played')b.history.push({role:'assistant',content:'yes'});
    if(mode==='tool')b.history.push({role:'assistant',content:'',tool_calls:[{id:'q',type:'function',function:{name:'web_search',arguments:'{}'}}]},
      {role:'tool',tool_call_id:'q',content:'value'});
    const muted=add(5000,10000,1,'second');
    room.aside(muted);
    const front=add(10000,12500,mode==='same voice'?1:2,'bonjour',mode==='overlap');
    if (mode==='reset')room.reset();
    if (mode==='closed')room.close();
    const initial=structuredClone(b.history);
    const request=b.messagesWith(mode==='draft'?{role:'user',content:'next'}:null,mode==='lookup'?'lookup':undefined);
    assert.deepEqual(b.history,initial,mode);
    assert.ok(request.some(m=>m.content==='早安。'),mode);
    const users=request.filter(m=>m.role==='user').map(m=>m.content);
    assert.ok(users.some(x=>x.includes('bonjour')),mode);
    assert.equal(users.some(x=>x.includes('first')),mode!=='opening',mode);
    assert.equal(users.some(x=>x.includes('second')),mode!=='opening',mode);
    if(mode==='tool')assert.ok(request.some(m=>m.role==='tool'&&m.content==='value'));
    if(mode==='opening'){
      assert.equal(users.length,1);
      assert.match(users[0],/前景人声.*bonjour/);
      room.answered(front,'play');
      const later=b.messagesWith().filter(m=>m.role==='user');
      assert.equal(later.length,3);
      assert.match(later[0].content,/first/);
      assert.match(later[1].content,/second/);
    }
  }
});

test('a late final in a busy room does not start another entire correction window', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const b=Object.create(UltraVoiceBridge.prototype);
  b.asr={contextualListening:true};
  b.evidence={at:()=>5200};
  b.room={multiple:()=>true,referenceSpeaking:()=>false};
  const fresh=()=>({controller:new AbortController()});
  let r=fresh();
  const stale=b.nextRecognition(r,3200);
  assert.equal(r.nextWords,undefined);
  await stale;
  r=fresh();
  const middle=b.nextRecognition(r,4000);
  t.mock.timers.tick(399);
  assert.equal(typeof r.nextWords,'function');
  t.mock.timers.tick(1);
  assert.equal(r.nextWords,undefined);
  await middle;
  // A genuine reference continuing, a single voice and the old path
  // retain the full correction opportunity, including across an epoch.
  for(const reason of ['reference','single','disabled','invalid','absent']) {
    b.asr.contextualListening=reason!=='disabled';
    b.room.multiple=()=>reason!=='single';
    b.room.referenceSpeaking=()=>reason==='reference';
    r=fresh();
    const p=b.nextRecognition(r,reason==='invalid'?6400:reason==='absent'?null:3200);
    t.mock.timers.tick(1599);
    assert.equal(typeof r.nextWords,'function',reason);
    r.controller.abort();
    assert.equal(r.nextWords,undefined);
    await p;
  }
});

test('a raw provider onset only warms a spare transport before the delayed first word',()=>{
  const b=Object.create(UltraVoiceBridge.prototype),opens=[];
  let pending=false;
  const mic=x=>x-100;
  b.ready=true; b.asrClock={mic}; b.finalEnd=240;
  b.asr={contextualListening:true,append(){},pendingAfter(t,clock){
    assert.equal(t,240);assert.equal(clock,mic);return pending;
  }};
  b.openSpeech={warm:e=>opens.push(e)};
  const send=()=>b.sendAudio(Buffer.alloc(640));
  send();
  pending=true;
  send();send();
  assert.deepEqual(opens,[{speaking:true}]);
  pending=false;send();
  pending=true;send();
  assert.equal(opens.length,2);
  for(const reason of ['held','closed','input','disabled','speaking']){
    pending=false;send();
    b.held=reason==='held';b.closed=reason==='closed';
    b.clientPlaying=reason==='speaking';
    b.asr.contextualListening=reason!=='disabled';
    b.input=reason==='input'?{}:null;
    pending=true;send();
    b.held=b.closed=b.clientPlaying=false;b.input=null;b.asr.contextualListening=true;
  }
  assert.equal(opens.length,2);
  assert.equal(b.response,undefined);
  assert.equal(b.floor,undefined);
  // A probe failure is not a media failure and never retries every frame.
  pending=false;send();
  b.openSpeech.warm=()=>{opens.push(false);throw Error('unavailable')};
  pending=true;send();send();
  assert.equal(opens.length,3);
});

test('an isolated arrival is not talked over on a stale fast keep; a second keep or a final remains authoritative',async()=>{
  // The first draft is all that the recognizer has emitted at 1520ms.
  // Someone new can be speaking loudly without matching the last caller.
  for (const mode of ['new','extended','other activity','floor ended','quiet read','old path','no device pause','prior in progress','no recent voice','late']) {
    const resumed=[],answers=['K',mode==='extended'?'K':'R'];
    let at=2230;
    const b=Object.create(UltraVoiceBridge.prototype);
    Object.assign(b,{history:[],input:{start:450,end:1520},clientPlaying:mode!=='floor ended',
      asr:{contextualListening:mode!=='old path',speakerTurns:true,preserveMix:true},
      chat:async function*(){yield {type:'text',text:answers.shift()};},now:()=>at,
      request:{pausedOnDevice:()=>mode!=='no device pause',resumePlaying:id=>{resumed.push(id);return true;}},
      room:{multiple:()=>true,backgroundTail:()=>mode==='other activity',referenceSpeaking:()=>false},
      evidence:{at:()=>mode==='late'?7000:at,aboveAmbient:()=>true,
        between:(lo,hi)=>{
          const active=hi<=450 ? mode==='prior in progress' : mode!=='no recent voice'||lo<=500;
          return {frames:Math.floor((hi-lo)/20),voice:active,voicedMs:active?200:0,peakDb:active?-18:-63};
        }}});
    const x=b.beginOverlap({responseId:'line',said:'Some background',ahead:'More follows'});
    await x.observe('One idea',mode==='quiet read');
    const wait=['new','extended','old path'].includes(mode);
    assert.deepEqual(resumed,wait?[]:['line'],mode);
    if (!wait) continue;
    x.retryKeep();
    assert.deepEqual(resumed,[],mode);
    if (mode==='extended') {
      at+=360;
      await x.observe('One idea is to return');
      assert.deepEqual(resumed,['line']);
    } else {
      x.close('Can I ask something else?');
      assert.equal(await x.decide('Can I ask something else?',new AbortController().signal),'reply');
      assert.deepEqual(resumed,[]);
    }
  }
});

test('a fast keep for a bed cannot restart over a new voice straddling this cursor',async()=>{
  for (const mode of ['arrival','second keep','earlier line','stale','flat','impulse','went quiet',
    'no cursor','already playing','closed','old path','final','took floor']) {
    const calls=[];
    let at=5200;
    const b=Object.create(UltraVoiceBridge.prototype);
    Object.assign(b,{enableAgentFloor:true,history:[],clientPlaying:true,playbackWaiters:new Set(),flushResult(){},
      input:{start:3210,end:5140},asr:{contextualListening:true,speakerTurns:true,preserveMix:mode!=='old path'},
      chat:async function*(){yield {type:'text',text:'K'};},now:()=>at,
      request:{pausedOnDevice:()=>mode!=='already playing',resumePlaying:id=>{calls.push(id);return true;}},
      room:{multiple:()=>true,backgroundTail:()=>true,referenceSpeaking:()=>false},
      evidence:{at:()=>at,aboveAmbient:()=>true,between(a,z){
        const quiet=mode==='went quiet' && a>=5220;
        const strong=a>=4740 && mode!=='flat' && (mode!=='impulse'||a<4840);
        return {frames:Math.floor((z-a)/20),voice:!quiet,voicedMs:quiet?0:z-a,peakDb:quiet?-70:strong?-14:-30};
      }}});
    if(mode!=='no cursor') b.playbackCursor(mode==='earlier line'?'old':'line',true,520);
    if(mode==='closed') b.playbackCursor('line',false,520);
    if(mode==='took floor') { b.playbackState(false);b.clientPlaying=true; }
    // A pending ASR input retires a courtesy probe, not the cursor.
    if (b.courtesy) b.checkCourtesy();
    at+=mode==='stale'?1800:600;
    const x=b.beginOverlap({responseId:'line',said:'A garden',ahead:'There is a stream.'});
    await x.observe('The forecast',mode==='final');
    const pending=['arrival','second keep'].includes(mode);
    assert.deepEqual(calls,pending?[]:['line'],mode);
    x.retryKeep();
    assert.deepEqual(calls,pending?[]:['line'],mode);
    if(mode==='second keep') {
      await x.observe('The forecast is out');
      assert.deepEqual(calls,['line']);
    }
    if(mode==='arrival') {
      x.close('The forecast');
      assert.equal(await x.decide('The forecast',new AbortController().signal),'keep');
    }
  }
});

test('a late first draft covering an independent paused voice waits for a full read, not a stale pause',async()=>{
  for (const mode of ['bed','quiet start','second read','later stress','short vowel','scattered','one click','quiet review','no longer paused','wrong line',
    'flat bed','no intervening speech','too early','expired','stale end','ongoing bed','disabled']) {
    const calls=[], s=5200;
    let at=s;
    const b=Object.create(UltraVoiceBridge.prototype);
    Object.assign(b,{enableAgentFloor:true,history:[],clientPlaying:true,playbackWaiters:new Set(),flushResult(){},
      input:{start:3100,end:s+(mode==='too early'?-80:mode==='expired'?4000:2600)},
      asr:{contextualListening:true,speakerTurns:true,preserveMix:mode!=='disabled'},
      chat:async function*(){yield {type:'text',text:'K'};},now:()=>at,
      request:{pausedOnDevice:()=>mode!=='no longer paused',resumePlaying:id=>{calls.push(id);return true;}},
      room:{multiple:()=>true,backgroundTail:()=>true,referenceSpeaking:()=>false},
      evidence:{at:()=>at,aboveAmbient:()=>true,between(a,z){
        const rest=mode==='quiet start' && z<=s-340;
        const quiet=rest || (mode==='no intervening speech' && a>=s+900);
        const strong=a>=s-340 && mode!=='flat bed' && (mode==='ongoing bed'||a<s+2600);
        const later=mode==='later stress'||mode==='one click';
        const stressed=a<s+(mode==='one click'?960:1120) && z>s+880;
        const peakDb=quiet?-70:!later?(strong?-14:-29):
          stressed?-13:strong?-20:a>=s+2600?-24:-29;
        if ((mode==='short vowel'||mode==='scattered') && a===s+2000 && z===s+2600)
          return {frames:30,voice:mode==='short vowel',voicedMs:120,runMs:mode==='short vowel'?80:20,peakDb};
        return {frames:Math.floor((z-a)/20),voice:!quiet,voicedMs:quiet?0:z-a,peakDb};
      }}});
    b.playbackCursor(mode==='wrong line'?'old':'line',true,520);
    if(b.courtesy) b.checkCourtesy();
    at+=mode==='expired'||mode==='stale end'?4600:3200;
    const x=b.beginOverlap({responseId:'line',said:'A garden',ahead:'There is a stream.'});
    await x.observe('The forecast',mode==='quiet review');
    const wait=['bed','quiet start','second read','later stress','short vowel'].includes(mode);
    assert.deepEqual(calls,wait?[]:['line'],mode);
    x.retryKeep();
    assert.deepEqual(calls,wait?[]:['line'],mode);
    if(mode==='second read'){
      await x.observe('The forecast continues');
      assert.deepEqual(calls,['line']);
    } else if(wait) {
      x.close('The forecast');
      assert.equal(await x.decide('The forecast',new AbortController().signal),'keep');
    }
  }
});

test('a late verdict predating an independent paused arrival leaves a bounded chance for the pending words',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const scenario of ['partial','expiry','abort','same bed','before only','no item','played','earlier','covered','stale','not a keep','disabled']) {
    const start=5600, at=start+(scenario==='stale'?4800:3000);
    const b=Object.create(UltraVoiceBridge.prototype);
    Object.assign(b,{
      enableAgentFloor:true,clientPlaying:true,
      asr:{contextualListening:true,speakerTurns:true,preserveMix:scenario!=='disabled',
        pendingAfter:()=>scenario!=='no item'},
      room:{multiple:()=>true,referenceSpeaking:()=>false},
      request:{pausedOnDevice:()=>scenario!=='played'},
      pauseCursor:{id:scenario==='earlier'?'other':'line',start},
      evidence:{at:()=>at,between(a,z){
        const strong=scenario!=='same bed' && a>=start-240 && z<=start+(scenario==='before only'?0:800);
        return {voice:true,voicedMs:z-a,peakDb:strong?-15:-29};
      }},
    });
    const r={controller:new AbortController()};
    const p=b.nextRecognition(r,scenario==='covered'?start+500:start-240,scenario==='not a keep'?undefined:'line');
    if(['partial','expiry','abort'].includes(scenario)) {
      assert.equal(typeof r.nextWords,'function',scenario);
      if(scenario==='partial')r.nextWords();
      if(scenario==='abort')r.controller.abort();
      if(scenario==='expiry')t.mock.timers.tick(1600);
    }
    assert.equal(r.nextWords,undefined,scenario);
    await p;
  }
});

const lookupWithVoice = (id, voice) => ({id, name:'web_search', arguments:JSON.stringify({voice,query:id})});
const finalSpeech = h => h.transcripts.filter(t => t.role === 'assistant' && t.final).map(t => t.text);

test('parallel actions share one voice; action schema, dispatch and history stay native', async () => {
  const h = harness({replies:[[{type:'tools',calls:[lookupWithVoice('a','我看看。'),lookupWithVoice('b','重复。')]}]]});
  await h.bridge.connect();
  h.say('查两地的天气');
  await settle();
  assert.deepEqual(h.calls.map(c => c.args), [{query:'a'},{query:'b'}]);
  assert.equal(SEARCH.parameters.properties.voice, undefined);
  assert.ok(h.requests[0].tools[0].function.parameters.required.includes('voice'));
  assert.deepEqual(finalSpeech(h), ['我看看。']);
  const message = h.bridge.history.find(m => m.tool_calls);
  assert.deepEqual(message.tool_calls.map(c => JSON.parse(c.function.arguments)), [{query:'a'},{query:'b'}]);
  h.bridge.close();
});

test('last receipt wins over an unsent preface, never leaves phantom text', async () => {
  const h = harness({ttsMs:90,replies:[[{type:'tools',calls:[lookupWithVoice('a','我看看。'),lookupWithVoice('b','')]}],
    [{type:'text',text:'都晴。'}]]});
  await h.bridge.connect();
  h.say('查两地的天气');
  await settle();
  h.bridge.submitToolResult('a',{result:'晴'});
  assert.equal(h.requests.length,1);
  assert.equal(h.bridge.history.find(m=>m.tool_calls).content,'我看看。');
  h.bridge.submitToolResult('b',{result:'晴'});
  await tick(130);
  assert.deepEqual(finalSpeech(h),['都晴。']);
  assert.equal(h.requests[1].messages.find(m=>m.tool_calls).content,'');
  h.bridge.close();
});

test('no duplicate preface after ordinary speech or on subsequent search', async () => {
  const h = harness({replies:[[{type:'text',text:'我查一下。'},{type:'tools',calls:[lookupWithVoice('a','重复。')]}],
    [{type:'tools',calls:[lookupWithVoice('b','再查。')]}]]});
  await h.bridge.connect();
  h.say('查天气');
  await settle();
  h.bridge.submitToolResult('a',{error:'retry'});
  await settle();
  assert.deepEqual(finalSpeech(h),['我查一下。']);
  assert.equal(h.calls.length,2);
  h.bridge.close();
});

test('silent and cancelled actions produce no leaked reply', async () => {
  for (const voice of ['', '我来看看。']) {
    const h = harness({ttsMs:90,replies:[[{type:'tools',calls:[lookupWithVoice('x',voice)]}]]});
    await h.bridge.connect();
    h.say('查天气');
    await settle();
    h.bridge.submitToolResult('x',{cancelled:true});
    await tick(110);
    assert.deepEqual(finalSpeech(h),[]);
    assert.equal(h.audio.length,0);
    assert.equal(h.requests.length,1);
    h.bridge.close();
  }
});

test('voice as a native tool parameter is not a preface', async () => {
  const h = harness({tools:[{name:'set_voice',parameters:{type:'object',properties:{voice:{type:'string'}}}}],
    replies:[[{type:'tools',calls:[{id:'x',name:'set_voice',arguments:'{"voice":"alto"}'}]}]]});
  await h.bridge.connect();
  h.say('换音色');
  await settle();
  assert.deepEqual(h.calls[0].args,{voice:'alto'});
  assert.equal(h.audio.length,0);
  h.bridge.close();
});

test('a receipt between two opening audio packets preserves both before the answer', async t => {
  const release = Promise.withResolvers();
  const h = harness({replies:[
    [{type:'tools',calls:[lookupWithVoice('a','我查一下。')]}],
    [{type:'text',text:'晴天。'}],
  ],options:{async speak(text,{onPcm,signal}) {
    if (text==='我查一下。') {
      onPcm(Buffer.alloc(4800,1));
      await release.promise;
      if (!signal.aborted) onPcm(Buffer.alloc(4800,2));
    } else onPcm(Buffer.alloc(4800,3));
  }}});
  t.after(()=>{release.resolve();h.bridge.close();});
  await h.bridge.connect();
  h.say('查天气');
  await settle();
  assert.equal(h.calls.length,1);
  assert.deepEqual(h.audio.map(x=>x.pcm[0]),[1]);
  h.bridge.submitToolResult('a',{result:'晴'});
  await settle();
  release.resolve();
  await settle();
  assert.deepEqual(h.audio.map(x=>x.pcm[0]),[1,2,3]);
  assert.deepEqual(finalSpeech(h),['我查一下。','晴天。']);
});

test('D keeps a third playback read for the settled revision without acting on old decisions',async t=>{
  // The settle deadline and its timer must advance on the same clock.
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  for(const mode of ['hold','continue','closed','other reply','older revision']) {
    const b=Object.create(UltraVoiceBridge.prototype), held=[], gates=[];
    let id='r1';
    Object.assign(b,{workspace:{},enableAgentFloor:true,clientPlaying:true,history:[],finalEnd:0,playingSince:10,
      asrClock:{mic:t=>t},now:Date.now,evidence:{at:()=>2300,between:()=>({voice:true})},
      request:{agentYield:true,spokenSoFar:()=>({responseId:id,said:'A',ahead:'B'}),
        previewYield:target=>target===id && held.push(target)},
      chat:async function*(req){
        const g=Promise.withResolvers();gates.push({...g,req});
        yield {type:'text',text:await g.promise};
      }});
    const flush=()=>new Promise(resolve=>setImmediate(resolve));
    b.playbackDraft('one',500,1450);
    b.playbackDraft('one two',500,1510);
    b.playbackDraft('one two three',500,1640);
    assert.equal(gates.length,2);
    for(const g of gates)g.resolve('L');
    await flush();
    assert.deepEqual(held,[]);
    t.mock.timers.tick(250);
    b.playbackDraft('newest',500,1990);
    t.mock.timers.tick(299);
    assert.equal(gates.length,2);
    if(mode==='closed')b.cancelRead();
    if(mode==='other reply')id='r2';
    t.mock.timers.tick(1);
    if(mode==='closed'||mode==='other reply')assert.equal(gates.length,2);
    else {
      assert.equal(gates.length,3);
      assert.match(gates[2].req.messages.at(-1).content,/newest/);
      if(mode==='older revision')b.playbackDraft('change',500,2110);
      gates[2].resolve(mode==='continue'?'K':'L');
    }
    await flush();
    t.mock.timers.tick(500);
    assert.deepEqual(held,mode==='hold'?['r1']:[],mode);
    assert(gates.length<=3);
    b.cancelRead();
  }
});

test('only a fresh keep on the same extended draft can withdraw a D preview before primary recognition',async t=>{
  for (const mode of ['extend','unknown','reaffirm','revised','cancelled','changed','separate','standard']) {
    const b=Object.create(UltraVoiceBridge.prototype),holds=[],probes=[];
    let id='voice';
    Object.assign(b,{workspace:mode!=='standard'?{openclaw:{}}:undefined,enableAgentFloor:true,clientPlaying:true,
      history:[],finalEnd:0,playingSince:10,now:Date.now,asrClock:{mic:t=>t},
      evidence:{at:()=>2000,between:()=>({voice:true})},
      request:{agentYield:true,spokenSoFar:()=>({responseId:id,said:'A',ahead:'B'}),
        previewYield:(target,on=true)=>target===id && holds.push(on)},
      chat:async function*(req){const gate=Promise.withResolvers();probes.push({...gate,req});yield {type:'text',text:await gate.promise};}});
    const flush=()=>new Promise(resolve=>setImmediate(resolve));
    b.playbackDraft('first',500,1300);
    probes[0].resolve('L');
    await flush();
    assert.deepEqual(holds,[true]);
    b.playbackDraft('first part',mode==='separate'?1700:500,1900,0);
    if(mode==='standard'||mode==='separate') assert.equal(probes.length,1);
    else {
      assert.equal(probes.length,2);
      if(mode==='revised')b.playbackDraft('first part again',500,1970);
      if(mode==='cancelled')b.cancelRead();
      if(mode==='changed')id='another';
      probes[1].resolve(mode==='unknown'?'U':mode==='reaffirm'?'L':'K');
      await flush();
    }
    assert.deepEqual(holds,mode==='extend'?[true,false]:[true],mode);
    assert.deepEqual(b.history,[]);
    assert(probes.every(p=>!p.req.tools.length));
    b.cancelRead();
  }
});

test('D counts time already queued behind two reads when a revision settles',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const b=Object.create(UltraVoiceBridge.prototype), gates=[], held=[];
  let now=0;
  Object.assign(b,{workspace:{},enableAgentFloor:true,clientPlaying:true,history:[],finalEnd:0,playingSince:10,
    asrClock:{mic:t=>t},now:()=>now,evidence:{at:()=>2200,between:()=>({voice:true})},
    request:{agentYield:true,spokenSoFar:()=>({responseId:'r'}),previewYield:id=>held.push(id)},
    chat:async function*(req){const gate=Promise.withResolvers();gates.push({...gate,req});yield {type:'text',text:await gate.promise};}});
  b.playbackDraft('a',500,1400);
  b.playbackDraft('ab',500,1500);
  b.playbackDraft('abc',500,1600);
  now=330;
  b.playbackDraft('abc',500,1600);
  gates[0].resolve('L');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(held,[]);
  assert.equal(gates.length,3);
  assert.match(gates[2].req.messages.at(-1).content,/abc/);
  gates[1].resolve('K');
  gates[2].resolve('L');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(held,['r']);
  b.cancelRead();
});

test('playback hints: only a current voiced, non-echo, unequivocal decision can affect its own reply',async()=>{
  for(const mode of ['L','K','U','malformed','retired','revised','echo','ambiguous','unvoiced','cancelled','disabled','old']){
    const b=Object.create(UltraVoiceBridge.prototype), gate=Promise.withResolvers(), held=[], probes=[];
    let id='r1';
    Object.assign(b,{enableAgentFloor:true,clientPlaying:true,history:[],finalEnd:0,playingSince:10,
      asrClock:{mic:t=>t},now:Date.now,evidence:{at:()=>2400,between:()=>({voice:mode!=='unvoiced'})},
      request:{agentYield:mode!=='disabled',isPlaybackEcho:()=>mode==='echo',
        spokenSoFar:()=>({responseId:id,said:'A',ahead:'B'}),
        previewYield:target=>target===id && held.push(target)},
      chat:async function*(req){
        const index=probes.push(req);await gate.promise;
        yield {type:'text',text:index>1?'K':['K','U'].includes(mode)?mode:'L'};
        if(mode==='malformed')yield {type:'text',text:' and more'};
        if(mode==='ambiguous')yield {type:'tools',calls:[]};
      }});
    b.playbackDraft('hold on',500,mode==='old'?850:1900);
    if(mode==='retired')id='r2';
    if(mode==='cancelled')b.cancelRead();
    if(mode==='revised'){b.playbackDraft('keep going',500,2050);assert.equal(probes.length,2);}
    gate.resolve();await tick();
    for(const p of probes){assert.deepEqual(p.tools,[]);assert.equal(p.disposition,true);}
    if(['disabled','old','echo','unvoiced'].includes(mode))assert.equal(probes.length,0,mode);
    assert.deepEqual(held,mode==='L'?['r1']:[],mode);
    assert.deepEqual(b.history,[]);
  }
});

test('D can change recognizers before ready, never on the standard phone or after hangup',async()=>{
  for(const mode of ['workspace','ordinary','ended','rejected','backup-failed']){
    const counts=[], gate=Promise.withResolvers();
    const backup={connect:async()=>{counts.push('connect');if(mode==='backup-failed')throw Error('unavailable');},
      append:()=>counts.push('audio'),close:()=>counts.push('closed')};
    const primary={connect:()=>gate.promise,close:()=>counts.push('retire'),
      fallbackOnQuota:()=>{counts.push('check');return mode==='rejected'?null:backup;}};
    const chat=()=>{};chat.withWorkspace=()=>chat;
    const bridge=new UltraVoiceBridge({tools:[],instructions:'test',inputSampleRate:16000,
      onDiagnostic:e=>counts.push(e.kind),onReady:()=>counts.push('ready')},{
        chat,workspace:mode==='ordinary'?null:{close(){}},speak(){},createAsr:()=>primary});
    const ready=bridge.connect();
    bridge.sendAudio(Buffer.alloc(640));
    if (mode==='ended') bridge.close();
    gate.reject(Error('quota'));
    if(mode==='workspace'){
      await ready;bridge.sendAudio(Buffer.alloc(640));
      assert.deepEqual(counts,['check','retire','connect','quota-fallback-volc','ready','audio']);
    }else{
      await assert.rejects(ready);
      assert(!counts.includes('ready'));
      assert.equal(counts.includes('connect'),mode==='backup-failed');
      assert(!counts.includes('audio'));
    }
    bridge.close();
  }
});

test('withdrawn playback reads cannot pause on a late vote or refill the budget on every edit',async()=>{
  const b=Object.create(UltraVoiceBridge.prototype),gates=[],holds=[];
  const input={id:'main'},cue={id:'different'};
  Object.assign(b,{enableAgentFloor:true,clientPlaying:true,history:[],input,acousticCue:cue,
    finalEnd:0,playingSince:5,asrClock:{mic:t=>t},now:Date.now,
    evidence:{at:()=>1450,between:()=>({voice:true})},
    request:{agentYield:true,spokenSoFar:()=>({responseId:'a',said:'',ahead:''}),
      previewYield:id=>holds.push(id)},
    chat:async function*({signal}) {
      const gate=Promise.withResolvers();
      gates.push({...gate,signal});await gate.promise;
      yield {type:'text',text:'L'};
    }});
  b.playbackDraft('one',500,900);
  b.playbackDraft('two',500,1050);
  b.playbackDraft('queued',500,1150);
  assert.equal(gates.length,2);
  b.withdrawPlaybackDraft();
  for(const gate of gates){assert(gate.signal.aborted);gate.resolve();}
  await tick();
  assert.equal(gates.length,2);
  assert.deepEqual(holds,[]);
  assert.equal(b.input,input);
  assert.equal(b.acousticCue,cue);
  b.playbackDraft('current',500,1220);
  assert.equal(gates.length,3);
  b.withdrawPlaybackDraft();
  b.playbackDraft('fourth',500,1290);
  gates[2].resolve();
  await tick();
  assert.equal(gates.length,3);
  assert.deepEqual(holds,[]);
  b.earlyHold={id:'a',at:b.now()};
  b.withdrawPlaybackDraft();
  assert.equal(b.holdingForRead('a'),true);
  b.cancelRead();
});

test('a vanished auxiliary hint cannot suppress the next interruption on the same line',async()=>{
  for(const mode of ['timeout','withdrawn','pending','still-paused','missing-ack']) {
    const b=Object.create(UltraVoiceBridge.prototype), gate=Promise.withResolvers();
    const hints=[],reads=[],speech=[];
    let at=1200,paused=false;
    Object.assign(b,{enableAgentFloor:true,clientPlaying:true,history:[],finalEnd:0,playingSince:0,
      asrClock:{mic:t=>t},now:()=>at,evidence:{at:()=>at,between:()=>({voice:true})},
      request:{agentYield:true,spokenSoFar:()=>({responseId:'line',said:'A',ahead:'B'}),
        onInputSpeech:active=>speech.push(active),previewHeld:id=>id==='line' && paused,
        previewYield:id=>hints.push(id)},
      chat:async function*(req){reads.push(req);await gate.promise;yield {type:'text',text:'L'};}});
    if(mode==='missing-ack') delete b.request.previewHeld;
    b.playbackDraft('wait please',500,1200);
    if(mode==='pending') b.withdrawRecognition();
    gate.resolve();await tick();
    assert.equal(hints.length,mode==='pending'?0:1,mode);
    if(mode==='withdrawn') b.withdrawRecognition();
    if(mode==='pending'||mode==='withdrawn') {
      at+=500;
      assert.equal(reads[0].signal.aborted,true);
    } else {
      at+=2499;
      assert.equal(b.holdingForRead('line'),true);
      at+=1;
      if(mode==='still-paused'){
        paused=true;
        b.playbackDraft('hold on',at-500,at);
        assert.equal(reads.length,1);
        paused=false;
        at+=220;
      }
    }
    assert.equal(b.holdingForRead('line'),false,mode);
    b.playbackDraft('please pause',at-450,at);
    await tick();
    assert.equal(reads.length,2,mode);
    assert.equal(hints.length,mode==='pending'?1:2,mode);
    assert.deepEqual(speech,[]);
    b.cancelRead();
  }
});

test('withdrawing an announced turn closes just its reader and preserves an independent acoustic cue',()=>{
  const b=Object.create(UltraVoiceBridge.prototype), calls=[];
  const cue={id:'line',start:1800};
  Object.assign(b,{request:{onInputSpeech:(active,x)=>calls.push([active,x.recognized])},
    flushQueue(){},acousticCue:cue,input:{overlap:{close:()=>calls.push('discard')},
      releaseDraft:()=>calls.push('draft')},earlyHold:{id:'line',at:1800}});
  b.withdrawRecognition();
  b.withdrawRecognition();
  assert.deepEqual(calls,['discard','draft',[false,false]]);
  assert.equal(b.holdingForRead('line'),false);
  assert.equal(b.acousticCue,cue);
});

test('a tool continuation speaks only changed sentences of a repeated long reply, not another copy',async t=>{
  const intro='这里是本周开放时间的安排。', date='周一开放时间是上午九点。', change='周一开放时间是上午九点半。',
    tail='周末请记得提前一天预约。', a=intro+date+tail;
  for(const [next,expected] of [[a,''],[intro+change+tail,change],[a+'另外请带上门票。','另外请带上门票。'],
      [intro+'以下是另一项安排。',intro+'以下是另一项安排。'],['时间改到下午三点。','时间改到下午三点。']]){
    const h=harness({replies:[[{type:'text',text:a},{type:'tools',calls:[{id:'update',name:'web_search',arguments:'{}'}]}],
      Array.from(next,text=>({type:'text',text}))]});
    t.after(()=>h.bridge.close());
    await h.bridge.connect();
    h.say('讲一下开放时间');
    await settle();await settle();
    const before=h.audio.length;
    h.bridge.submitToolResult('update',{answer:'ok'});
    await settle();await settle();
    assert.deepEqual(finalSpeech(h),expected?[a,expected]:[a]);
    assert.equal(h.audio.length>before,!!expected);
    assert(!h.bridge.mergeNext);
    h.bridge.close();
  }
});

test('an explicit new turn can request the same long answer again',async t=>{
  const line='请到大厅左侧的服务台。确认好你的入场场次。再沿着指示牌前往入口。';
  const h=harness({replies:[[{type:'text',text:line}],[{type:'text',text:line}]]});
  t.after(()=>h.bridge.close());
  await h.bridge.connect();
  h.say('怎么入场');await settle();
  h.say('再讲一遍');await settle();
  assert.deepEqual(finalSpeech(h),[line,line]);
});

test('only an acknowledged acoustic preview on the same live response suppresses an auxiliary read',async()=>{
  for(const [id,held] of [['same',true],['same',false],['old',true]]) {
    const b=Object.create(UltraVoiceBridge.prototype), calls=[];
    Object.assign(b,{enableAgentFloor:true,clientPlaying:true,history:[],finalEnd:0,playingSince:0,
      asrClock:{mic:t=>t},now:Date.now,evidence:{at:()=>1800,between:()=>({voice:true})},
      acousticCue:{id},request:{agentYield:true,spokenSoFar:()=>({responseId:'same',said:'A',ahead:'B'}),
        previewHeld:r=>r==='same' && held},
      chat:async function*(req){calls.push(req);yield {type:'text',text:'U'};}});
    b.playbackDraft('我来说',1100,1780);
    assert.equal(calls.length,id==='same' && held ? 0 : 1);
    b.cancelRead();
  }
});

test('two final prefix votes can pause continuous speech after the third draft, never across a revision',async()=>{
  for (const mode of ['growing','reverse','one','rewrite','gap','old','echo','cancelled']) {
    const b=Object.create(UltraVoiceBridge.prototype), held=[], reads=[];
    let at=1000;
    Object.assign(b,{enableAgentFloor:true,clientPlaying:true,history:[],finalEnd:0,playingSince:10,
      asrClock:{mic:t=>t},now:()=>at,evidence:{at:()=>at,between:()=>({voice:true})},
      request:{agentYield:true,isPlaybackEcho:t=>t.endsWith('echo'),
        spokenSoFar:()=>({responseId:2,said:'A',ahead:'B'}),previewYield:id=>held.push(id)},
      chat:async function*({tools}){
        assert.deepEqual(tools,[]);
        const gate=Promise.withResolvers();
        reads.push(gate);
        yield {type:'text',text:await gate.promise};
      }});
    b.playbackDraft('我想',500,900);
    b.playbackDraft('我想知道',500,at=1200);
    b.playbackDraft('我想知道为什么',500,at=1500);
    assert.equal(reads.length,2);
    reads[0].resolve('U');await tick();
    assert.equal(reads.length,3);
    const tail=mode==='rewrite'?'我是告诉孩子':mode==='echo'?'我想知道为什么echo':'我想知道为什么会这样';
    b.playbackDraft(tail,500,at=mode==='gap'?2250:1700);
    if (mode==='old') at=2900;
    if (mode==='cancelled') b.cancelRead();
    const second=mode==='reverse'?2:1;
    reads[second].resolve(mode==='one'?'K':'L');await tick();
    assert.deepEqual(held,[],mode);
    reads[3-second].resolve('L');await tick();
    assert.deepEqual(held,['growing','reverse'].includes(mode)?[2]:[],mode);
    assert.equal(reads.length,3);
    assert.deepEqual(b.history,[]);
  }
});

test('turn observations follow real microphone finals, stay out of ASR and never schedule speech', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const h=harness({options:{floorAnswer:()=>false,agentFloor:true,turnContext:true,now:Date.now},
    replies:[[{type:'text',text:'…'}],[{type:'text',text:'从岸边开始。'}]]});
  t.after(()=>h.bridge.close());await h.bridge.connect();
  const asr=[], say=(text,start_time,end_time)=>h.bridge.heard({body:{result:{utterances:[
    {text,start_time,end_time,definite:true,additions:{source:'seed-realtime'}}]}}});
  h.bridge.asr.conversation={caller:text=>asr.push(text)};
  say('让我想想。',100,1100);await advance(t);await advance(t,30000);
  assert.equal(h.requests.length,1);assert.equal(h.audio.length,0);
  say('你来开个头。',29100,30100);await advance(t);await advance(t,1);
  assert.equal(h.requests.length,2);
  const current=h.requests[1].messages.at(-1);
  assert.match(current.content,/静听[\s\S]+间隔 28\.00 秒/u);
  assert.equal(h.bridge.history.find(m=>m.role==='user').content,'让我想想。你来开个头。');
  assert.deepEqual(asr,['让我想想。','你来开个头。']);
  assert.deepEqual(h.transcripts.filter(m=>m.role==='user').map(m=>m.text),asr);
  assert.deepEqual(wordsOf(h),['从岸边开始。']);
});

test('a delayed floor review passes its wait to the same joined caller, including with different source estimates',async t=>{
  const h=harness({options:{floorAnswer:()=>false,agentFloor:true,turnContext:true},
    replies:[[{type:'text',text:'…'}]]});
  const b=h.bridge;
  t.after(()=>b.close());await b.connect();
  const msg={role:'user',content:'慢点。'};
  b.history.push(msg);
  b.turnContext.remember(msg,null,msg.content,{start:700,end:1400});
  await b.runTurn({floor:true});
  assert.equal(b.yieldedMessage,msg);
  const last={role:'user',content:'慢点。好了。'};
  b.turnContext.remember(last,msg,'好了。',{start:6500,end:7200});
  b.history=[last];b.yieldedMessage=last;
  b.room={multiple:()=>true,microphoneTurn:()=>'turn',listened:()=>false,
    content:()=> '说话人 C：慢点。\n说话人 A：好了。',
    sections:()=>[{text:'慢点。'},{text:'好了。'}],close(){}};
  const request=b.messagesWith();
  assert.doesNotMatch(request[0].content,/已经停下，把话让给对方/u);
  assert.equal(request.at(-2).role,'system');
  assert.match(request.at(-2).content,/已经停下，把话让给对方/u);
  assert.match(request[0].content,/设备估计.*不代表在对谁说话/u);
  assert.match(request.at(-1).content,/静听.*说话人 C：慢点。[\s\S]*新收到[\s\S]*间隔 5\.10 秒.*说话人 A：好了。/u);
  assert.equal(b.history[0].content,'慢点。好了。');
  assert.equal(h.audio.length,0);
});

test('a single silent board lookup may read a trusted page line without a second model request', async t => {
  for (const mode of ['exact', 'question', 'parallel', 'wrongTool', 'error']) {
    const call = {id:'b', name:mode === 'wrongTool' ? 'web_search' : 'ask_board', arguments:'{}'};
    const h = harness({tools:[SEARCH, {type:'function', name:'ask_board', parameters:{type:'object'}}],
      replies:[[{type:'tools',calls:mode === 'parallel' ? [call,{id:'b2',name:'web_search',arguments:'{}'}] : [call]}],
        [{type:'text', text:'我再说明一下。'}], [{type:'text', text:'下一题。'}]]});
    const b = h.bridge;
    t.after(() => b.close());
    await b.connect();
    h.say('照着读一下，别加解释。');
    await settle();
    assert.equal(h.calls.length, mode === 'parallel' ? 2 : 1);
    if (mode === 'parallel') b.submitToolResult('b2', {result:'其他结果'});
    b.submitToolResult('b', mode === 'error' ? {error:'过期'} : {result:'原文“喝牛奶”',changed:false},
      mode === 'question' ? undefined : {boardRead:'喝牛奶'});
    await settle();
    assert.deepEqual(wordsOf(h), mode === 'exact' ? ['喝牛奶'] : ['我再说明一下。'], mode);
    assert.equal(b.toolsOut(), false);
    assert.equal(h.requests.length, mode === 'exact' ? 1 : 2);
    assert.equal(b.history.filter(m => m.tool_call_id === 'b').length, 1);
    if (mode === 'exact') {
      h.say('下面说说别的。');
      await settle();
      assert.equal(h.requests.length, 2);
      assert.deepEqual(wordsOf(h), ['喝牛奶','我再说明一下。']);
    }
  }
});

test('a new question cancels a literal board reading even while its audio is being prepared', async t => {
  const call = {id:'title',name:'ask_board',arguments:'{}'};
  let resume, reading;
  const pending = new Promise(resolve => {resume = resolve;});
  const h = harness({tools:[{type:'function',name:'ask_board',parameters:{type:'object'}}],
    options:{speak:async (text, {signal,onPcm}) => {
      if (text.includes('旧页面')) {
        reading = signal;
        await pending;
      }
      if (!signal.aborted) onPcm(Buffer.alloc(480));
    }},
    replies:[[{type:'tools',calls:[call]}], [{type:'text',text:'十二。'}]]});
  t.after(() => {resume(); h.bridge.close();});
  await h.bridge.connect();
  h.say('照着读一下。');
  await settle();
  h.bridge.submitToolResult('title',{result:'原文“旧页面”',changed:false},{boardRead:'旧页面'});
  await settle();
  assert.equal(reading?.aborted,false);
  h.say('先停一下，七加五是多少？');
  await settle();
  assert.equal(reading.aborted,true);
  resume();
  await settle();
  assert.deepEqual(wordsOf(h),['十二。']);
  assert.equal(h.requests.length,2);
  assert.equal(h.audio.length,1);
  assert.equal(h.bridge.toolsOut(), false);
});

test('a visible board edit finishes without a spoken preface or a second turn and still informs the next answer', async t => {
  const tools=[{type:'function',name:'ask_board',parameters:{type:'object'}}];
  const call={id:'edit',name:'ask_board',arguments:JSON.stringify({voice:'好，我来改。',request:'把图改成清单'})};
  const h=harness({tools,replies:[[{type:'tools',calls:[call]}],[{type:'text',text:'第三步是烘干。'}]]});
  const b=h.bridge;
  t.after(()=>b.close());
  await b.connect();
  h.say('把图改成清单');
  await settle();
  assert.deepEqual(h.calls[0].args,{request:'把图改成清单'});
  assert.deepEqual(wordsOf(h),[]);
  b.submitToolResult('edit',{result:'清单：浸泡、清洗、烘干',changed:true,visualOnly:true});
  await settle();
  assert.equal(b.toolsOut(),false);
  assert.equal(h.requests.length,1);
  assert.deepEqual(wordsOf(h),[]);
  assert.equal(h.audio.length,0);
  assert.equal(b.history.filter(m=>m.tool_call_id==='edit').length,1);
  h.say('第三步是什么？');
  await settle();
  assert.equal(h.requests.length,2);
  assert.match(h.requests[1].messages.find(m=>m.tool_call_id==='edit').content,/烘干/u);
  assert.deepEqual(wordsOf(h),['第三步是烘干。']);
});

test('a board edit cannot silence an explanation, failure, waiting question, other tool or batch', async t => {
  for(const mode of ['question','failed','uncommitted','mixed','other','waiting']){
    const call={id:'edit',name:mode==='other'?'web_search':'ask_board',arguments:'{"visualOnly":true}'};
    const h=harness({tools:[SEARCH,{type:'function',name:'ask_board',parameters:{type:'object'}}],
      replies:[[{type:'tools',calls:mode==='mixed'?[{id:'a',name:'web_search',arguments:'{}'},call]:[call]}],
        [{type:'text',text:'这是回答。'}]]});
    const b=h.bridge;
    t.after(()=>b.close());
    await b.connect();
    h.say(mode==='question'?'圈出来，再讲讲为什么。':'帮我改一下。');
    await settle();
    if(mode==='mixed')b.submitToolResult('a',{result:'另外的查询'});
    if(mode==='waiting'){h.say('再告诉我第三项的意思。');await settle();}
    b.submitToolResult('edit',{changed:mode!=='uncommitted',result:'第三项',...mode!=='question'&&{visualOnly:true},
      ...mode==='failed'&&{error:'画面未改'}});
    await settle();
    assert.equal(h.requests.length,2,mode);
    assert.equal(b.toolsOut(),false,mode);
    assert.deepEqual(wordsOf(h),['这是回答。'],mode);
    if(mode==='waiting')assert(h.requests[1].messages.some(m=>m.role==='user' && m.content.includes('第三项的意思')));
    b.close();
  }
});

test('one short board receipt uses the speech queue without a second completion or repeating a preface',async t=>{
  for(const said of [false,true]){
    const call={id:'edit',name:'ask_board',arguments:'{"request":"换图","voice":"我去找图。"}'};
    const h=harness({tools:[{type:'function',name:'ask_board',parameters:{type:'object'}}],
      replies:[[...(said?[{type:'text',text:'我换一张。'}]:[]),{type:'tools',calls:[call]}],[{type:'text',text:'下一句。'}]]});
    t.after(()=>h.bridge.close());
    await h.bridge.connect();h.say('换张配图');
    await settle();
    h.bridge.submitToolResult('edit',{changed:true,visualOnly:true,result:'图已替换',ack:'换好了。'});
    await settle();
    assert.equal(h.requests.length,1);
    assert.deepEqual(wordsOf(h),[said?'我换一张。':'换好了。']);
    assert.equal(h.audio.length,1);
    h.say('接下来呢？');await settle();
    assert.equal(h.requests.length,2);
    assert.match(h.requests[1].messages.find(m=>m.tool_call_id==='edit').content,/已替换/u);
    h.bridge.close();
  }
});

test('a board call selected on the floor acknowledges a slow swap once and leaves explanations to the speaker',async t=>{
  for(const answer of ['ack','explain','silent']){
    const args=JSON.stringify({voice:'',answer,request:'换照片'});
    const h=harness({tools:[{type:'function',name:'ask_board',parameters:{type:'object'}}],replies:[
      [{type:'tools',calls:[{id:'a',name:'ask_board',arguments:args}]}],
      [{type:'text',text:'主光来自右边。'}],
    ]});
    const b=h.bridge;
    t.after(()=>b.close());await b.connect();
    b.request.boardAction=()=>({request:'不应直接调用',opening:'好，我换一下。'});
    b.history.push({role:'user',content:'把图片换一下。'});
    await b.runTurn({floor:true});await settle();
    assert.equal(h.calls.length,1);
    assert.equal(h.requests.length,1);
    assert.equal(h.calls[0].args.request,'换照片');
    assert.deepEqual(wordsOf(h),answer==='ack'?['好，我换一下。']:[]);
    b.submitToolResult('a',{changed:true,result:'图已替换',...answer!=='explain'&&{visualOnly:true},...answer==='ack'&&{ack:'换好了。'}});
    await settle();
    assert.deepEqual(wordsOf(h),answer==='ack'?['好，我换一下。']:answer==='explain'?['主光来自右边。']:[]);
    assert.equal(h.requests.length,answer==='explain'?2:1);
    b.close();
  }
});
