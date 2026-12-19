import test from 'node:test';
import assert from 'node:assert/strict';
import {createConversationFloor} from './conversation-floor.mjs';
import {modelTraits} from './capabilities.mjs';
import {UltraVoiceBridge} from './ultra-voice-provider.mjs';
import {pcm, vowel} from '../../scripts/candidate/noise-sounds.mjs';

function fixture(t, {model, gpt = false, judge = async () => ({toV: true})} = {}) {
  const events = [];
  const s = {
    id: 'call', playing: true, userSpeaking: false, nativeDuplex: false,
    playbackText: {text: '海豚用回声找鱼。它会听声音从哪边回来。'},
    playback: {snapshot: () => ({scripted: true, responseId: 'first', playedMs: 1000, remainingMs: 4000, totalMs: 5000}),
      paused: value => events.push({paused: value})},
    replyDelivery: {interrupt() {}, inputStarted: () => events.push({started: true})},
  };
  const floor = createConversationFloor({floorJudge: judge, current: call => !call.closed, nativePlaybackPolicy: 'assisted',
    speechYield: {decisionMs: 3000, judgeMs: 100}, traitsOf: () => model ? modelTraits(model) : gpt ? {} : {providerTurnEvents: true, floorOverSpeech: true},
    audit: () => {}, emit: (_, event) => events.push(event),
    clearReply(call, reason, metadata = {}) {
      floor.endYield(call, metadata.retiredResponseId);
      events.push({type:'audio.clear', reason, ...metadata});
    },
  });
  t.after(() => floor.close(s));
  const request = floor.callbacks(s);
  return {s, floor, events, request, say(text) {
    request.onInputSpeech(true);
    request.onInputSpeech(false, {recognized: true});
    floor.judge(s, text, 'u');
  }};
}

async function ultra(t, chat = async function* () { yield {type: 'text', text: '你说，我听着。'}; }, room) {
  const f = fixture(t, {model:'ultra', judge:()=>assert.fail('unexpected external judge')});
  const {s, floor, request} = f;
  const heard = [], turns = [];
  s.bridge = new UltraVoiceBridge({...request, instructions: '', tools: [], inputSampleRate: 16000,
    onTranscript(role, text, final, _, meta) {
      if (role === 'user' && meta.playbackEcho) floor.dropEcho(s);
      else if (role === 'user' && final) floor.judge(s, text, meta.turnId);
    },
    onEvent(e) {
      if (e.type === 'response.created') floor.gate(s, 'created', e.responseId, () => heard.push('created'));
    },
    onAudio(_, meta) { floor.gate(s, 'audio', meta.responseId, () => heard.push('audio')); },
    onToolCall(call) { floor.gate(s, 'tool', null, () => heard.push('tool'), call); },
    onResponseDone(e) { floor.gate(s, 'done', e.responseId, () => turns.push(e.status)); },
  }, {speculateMs: 0, chat, room,
    createAsr: () => ({connect: async () => {}, append() {}, close() {}}),
    speak: async (_, {onPcm}) => onPcm(Buffer.alloc(960))});
  t.after(() => s.bridge.close());
  await s.bridge.connect();
  s.bridge.playbackState(true);
  return {...f, heard, turns};
}

test('Ultra decides whether to continue even for final-only ASR', async t => {
  let rounds = 0;
  const {s, events} = await ultra(t, async function* () { rounds++; yield {type: 'text', text: '-'}; });
  s.bridge.utteranceEnded('好，海豚用回声找鱼。你继续说呀。');
  await flush();
  assert.equal(events.filter(e => e.type === 'input.speech.ignored').length, 1);
  assert(!events.some(e => e.type === 'audio.clear'));
  assert.equal(s.bridge.history.filter(m => m.role === 'user').length, 1);
  assert.equal(rounds, 1);
});

test('corrections and the caller asking to speak stay with the judge', t => {
  for (const text of ['我接着说，你听我讲', '你继续讲，讲短点', '先让我讲完。你继续说。', '你继续吗？', '不要继续']) {
    const {s, events, say, floor, request} = fixture(t);
    const verdicts = [];
    s.bridge = {answersFloor: true, floorVerdict: (...args) => verdicts.push(args)};
    say(text);
    floor.gate(s, 'audio', 'new', () => events.push({type: 'next'}));
    assert.equal(s.floor.state, 'judging', text);
    request.onFloorAnswer(true);
    request.onFloorAnswer(false);
    assert.deepEqual(events.filter(e => ['audio.clear','next'].includes(e.type)).map(e => e.type), ['audio.clear','next']);
    assert.deepEqual(verdicts, [['cut', {clearedResponseId: 'first'}]]);
  }
});

test('closed calls release held output and timers without a late verdict', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let resolve;
  const {s, floor, events, say} = fixture(t, {judge: () => new Promise(ok => { resolve = ok; })});
  say('这一句什么意思');
  floor.gate(s, 'tool', null, () => assert.fail('late tool'));
  await Promise.resolve();
  s.closed = true;
  floor.close(s);
  const count = events.length;
  resolve({toV: true});
  await Promise.resolve();
  t.mock.timers.tick(10000);
  assert.equal(events.length, count);
  assert.equal(s.floor, null);
  assert.equal(s.yieldWait, null);
});

test('GPT speech boundaries block a background reply until the caller finishes, including noise', t => {
  const {s, request, events} = fixture(t, {gpt: true});
  request.onInputSpeech(true);
  assert.equal(s.userSpeaking, true);
  assert.equal(events.filter(e => e.started).length, 1);
  assert(!s.floor);
  request.onInputSpeech(false, {recognized: false});
  assert.equal(s.userSpeaking, false);
  assert(!s.yieldWait);
});

test('an intentional typed turn releases a dropped floor, never the dropped reply', t => {
  const {s, floor, request, say} = fixture(t);
  say('你接着说');
  floor.gate(s, 'created', 'aside', () => assert.fail('an aside cannot own the reply'));
  request.onInputSpeech(true, {typed: true});
  assert.equal(s.floor, null);
  assert.equal(floor.holds(s, 'aside'), true);
  assert.equal(floor.holds(s, 'typed'), false);
});

test('Ultra short final after a go-on is a fresh turn, even with no ASR partial before the tail drains', async t => {
  let round=0;
  const {s, floor, heard} = await ultra(t, async function* () { yield {type:'text',text:++round===1?'-':'你说。'}; });
  s.bridge.utteranceEnded('你继续');
  await flush();
  assert.equal(s.floor.state, 'dropped');
  s.playback.snapshot = () => ({scripted: true, responseId: 'first', playedMs: 4500, remainingMs: 500, totalMs: 5000});
  s.bridge.utteranceEnded('什么？');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, []);
  s.playing = false;
  s.bridge.playbackState(false);
  floor.releaseDropped(s);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(heard, ['created', 'audio']);
});

test('Ultra decides an interruption even when the line ends between the first and third spoken characters', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {s, heard} = await ultra(t);
  s.bridge.partial('我');
  assert.equal(s.floor.state, 'heard');
  s.playing = false;
  s.bridge.playbackState(false);
  s.bridge.partial('我还没');
  s.bridge.utteranceEnded('我还没讲完');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(heard.filter(type => type === 'audio').length, 1, 'no four second fallback');
  assert.equal(s.floor, null);
  t.mock.timers.tick(4050);
  assert.equal(heard.filter(type => type === 'audio').length, 1);
});

const flush = () => new Promise(resolve => setImmediate(resolve));

test('a correction crossing the floor deadline owns the only lookup and the only reply', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10000});
  const old = Promise.withResolvers(), prompts = [], issued = [];
  const {s, floor, heard, events} = await ultra(t, async function* ({messages}) {
    const i = prompts.push(messages);
    if (i === 1) await old.promise;
    if (i <= 2) yield {type:'tools', calls:[{id:i === 1 ? 'old' : 'corrected', name:'web_search', arguments:'{}'}]};
    else yield {type:'text',text:'成都周末晴。'};
  });
  s.bridge.request.onToolCall = call => floor.gate(s, 'tool', null, () => issued.push(call.callId), call);
  // Same boundary as a long, split interruption. No intermediate ASR update is required.
  s.bridge.utteranceEnded('查一下周末的天气');
  t.mock.timers.tick(579);
  s.bridge.partial('换');
  old.resolve();
  await flush();
  t.mock.timers.tick(3421);
  await flush();
  assert.deepEqual(issued, []);
  assert.deepEqual(heard, []);
  assert.equal(events.filter(e=>e.type==='audio.clear').length, 0);
  t.mock.timers.tick(291);
  s.bridge.utteranceEnded('换个城市，成都');
  await flush();
  assert.deepEqual(issued, ['corrected']);
  assert.equal(prompts[1].findLast(m=>m.role==='user').content, '查一下周末的天气，换个城市，成都');
  s.bridge.submitToolResult('old', {result:'stale'});
  s.bridge.submitToolResult('corrected', {result:'晴'});
  await flush();
  t.mock.timers.tick(12000);
  await flush();
  assert.equal(prompts.length, 3);
  assert.equal(heard.filter(kind=>kind==='audio').length, 1);
  assert.equal(events.filter(e=>e.type==='audio.clear').length, 1);
});

test('a silent draft outside playback cannot start a tool over a new partial either', async t => {
  const old = Promise.withResolvers(), prompts = [];
  const {s, heard} = await ultra(t, async function* ({messages}) {
    if (prompts.push(messages) === 1) {
      await old.promise;
      yield {type:'tools', calls:[{id:'old', name:'web_search', arguments:'{}'}]};
    } else yield {type:'text',text:'好，先不查。'};
  });
  s.playing = false;
  s.bridge.playbackState(false);
  s.bridge.utteranceEnded('查一下天气');
  s.bridge.partial('等');
  old.resolve();
  await flush();
  assert(!heard.includes('tool'));
  s.bridge.utteranceEnded('等下先别查了');
  await flush();
  assert(!heard.includes('tool'));
  assert.equal(prompts[1].findLast(m=>m.role==='user').content, '查一下天气，等下先别查了');
  assert.equal(heard.filter(kind=>kind==='audio').length, 1);
});

for (const playing of [true,false]) test('a lost ASR final can never authorize an obsolete tool, playing='+playing, async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now: 10000});
  const pending = Promise.withResolvers();
  const {s, heard} = await ultra(t, async function* () {
    await pending.promise;
    yield {type:'tools',calls:[{id:'stale',name:'web_search',arguments:'{}'}]};
  });
  s.playing = playing;
  s.bridge.playbackState(playing);
  s.bridge.now = Date.now;
  s.bridge.utteranceEnded('帮我查一下');
  s.bridge.partial('我');
  const draft = s.bridge.response;
  pending.resolve();
  await flush();
  for (const changed of ['我想', '我想先', '我想先说']) {
    t.mock.timers.tick(3500);
    s.bridge.partial(changed);
    await flush();
    assert.ok(draft.inputWait);
    assert.ok(!heard.includes('tool'));
  }
  t.mock.timers.tick(1501);
  await flush();
  assert.equal(draft.inputWait, null);
  assert.ok(!heard.includes('tool'));
  assert.equal(s.bridge.toolsOut(), false);
});

for (const playing of [true,false]) for (const line of ['speech','silence','disconnected']) test('ASR deadline during '+line+', playback='+playing, async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now: 10000});
  const pending = Promise.withResolvers(), prompts = [];
  const {s, heard} = await ultra(t, async function* ({messages}) {
    const first = prompts.push(messages) === 1;
    if (first) await pending.promise;
    yield {type:'text',text:first ? '旧回答。' : '成都周五晴。'};
  });
  const bridge = s.bridge;
  s.playing = playing;
  bridge.playbackState(playing);
  bridge.now = Date.now;
  bridge.utteranceEnded('那周五的天气呢');
  bridge.partial('等');
  pending.resolve();
  await flush();
  const speech = pcm(vowel(0.2, -25, 160));
  for (let i = 0; i < 22; i++) {
    if (line === 'speech' || i < 3) bridge.sendAudio(speech);
    else if (line === 'silence') bridge.sendAudio(Buffer.alloc(speech.length));
    t.mock.timers.tick(200);
    await flush();
  }
  assert.equal(heard.filter(x=>x==='audio').length, line === 'speech' ? 0 : 1);
  if (line === 'speech') {
    bridge.utteranceEnded('等一下，说成都的');
    await flush();
    assert.equal(prompts[1].findLast(m=>m.role==='user').content, '那周五的天气呢，等一下，说成都的');
    assert.equal(heard.filter(x=>x==='audio').length, 1);
    assert.equal(bridge.history.some(m=>m.content==='旧回答。'), false);
  }
});

test('handing over a call retires a paused tool draft silently', async t => {
  const pending = Promise.withResolvers();
  const {s, heard} = await ultra(t, async function* () {
    await pending.promise;
    yield {type:'tools',calls:[{id:'stale',name:'web_search',arguments:'{}'}]};
  });
  s.playing = false;
  s.bridge.playbackState(false);
  s.bridge.utteranceEnded('查一下');
  s.bridge.partial('等');
  pending.resolve();
  await flush();
  s.bridge.hold(true);
  await flush();
  s.bridge.hold(false);
  assert.ok(!heard.includes('tool'));
  assert.equal(s.bridge.replyOpen(), false);
});

test('a correction arriving before Ultra has judged the first words cancels that unheard round and its tool', async t => {
  let finishFirst;
  const initial = new Promise(resolve => { finishFirst = resolve; });
  const calls = [];
  const {s, heard, events, turns} = await ultra(t, async function* (call) {
    calls.push(call);
    if (calls.length === 1) {
      await initial;
      yield {type: 'tools', calls: [{id:'old', name:'web_search', arguments:'{}'}]};
    } else yield {type: 'text', text: '好，周五。'};
  });
  s.bridge.utteranceEnded('查一下周四');
  const pending = s.bridge.response;
  s.bridge.utteranceEnded('不，改成周五');
  await flush();
  finishFirst();
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(pending.controller.signal.aborted, true);
  assert.deepEqual(calls[1].messages.filter(m=>m.role==='user').map(m=>m.content), ['查一下周四，不，改成周五']);
  assert.deepEqual(heard, ['created','audio']);
  assert.deepEqual(turns, ['completed']);
  assert.equal(events.filter(e=>e.type==='audio.clear').length, 1);
  assert.equal(s.floor, null);
});

test('a listening verdict that arrives mid-correction cannot dismiss the new question', async t => {
  let finishFirst, calls = 0;
  const initial = new Promise(resolve => { finishFirst = resolve; });
  const {s, heard} = await ultra(t, async function* () {
    if (++calls === 1) { await initial; yield {type: 'text', text: '-'}; }
    else yield {type: 'text', text: '它是用回声找鱼的。'};
  });
  s.bridge.utteranceEnded('嗯');
  s.bridge.partial('你先听');
  finishFirst();
  await flush();
  s.bridge.utteranceEnded('你先听，它怎么找鱼？');
  await flush();
  assert.equal(calls, 2);
  assert.deepEqual(heard, ['created','audio']);
  assert.equal(s.floor, null);
});

for (const echo of [true,false]) test('an Ultra tool waits while an interruption may be revised, echo='+echo, async t => {
  const pending = Promise.withResolvers();
  let calls = 0;
  const {s, heard} = await ultra(t, async function* () {
    if (++calls === 1) {
      await pending.promise;
      yield {type: 'tools', calls: [{id:'lookup', name:'web_search', arguments:'{}'}]};
    } else yield {type:'text', text:'那就不查了。'};
  });
  s.bridge.request.isPlaybackEcho = text => text === '海豚用回声找鱼';
  s.bridge.utteranceEnded('帮我查一下');
  s.bridge.partial('海豚');
  pending.resolve();
  await flush();
  assert.deepEqual(heard, [], 'no call, caption or sound before the next final');
  s.bridge.utteranceEnded(echo ? '海豚用回声找鱼' : '海豚这个先别查了');
  await flush();
  assert.deepEqual(heard, echo ? ['created','tool'] : ['created','audio']);
  assert.equal(calls, echo ? 1 : 2);
  assert.equal(s.floor, null);
});

for (const hangup of [false,true]) test('a missing second final is bounded by shutdown or the original decision deadline, hangup='+hangup, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const pending = Promise.withResolvers();
  const {s, floor, heard} = await ultra(t, async function* () {
    await pending.promise;
    yield {type:'text', text:'我听着。'};
  });
  s.bridge.utteranceEnded('等我一下');
  s.bridge.partial('先');
  const draft=s.bridge.response;
  pending.resolve();
  await flush();
  assert.deepEqual(heard, []);
  if (hangup) { s.closed=true; floor.close(s); s.bridge.close(); }
  t.mock.timers.tick(4050);
  await flush();
  assert.equal(draft.inputWait, null);
  assert.deepEqual(heard, hangup ? [] : ['created','audio']);
  assert.equal(s.floor, null);
});

test('a bridge without an outstanding session decision never waits on an unbounded ASR partial', async t => {
  const ready = Promise.withResolvers();
  const {s, floor} = await ultra(t, async function* () {
    await ready.promise;
    yield {type:'text', text:'我听着。'};
  });
  s.bridge.utteranceEnded('先让我说');
  const draft = s.bridge.response;
  assert.ok(s.bridge.request.awaitingFloorAnswer());
  floor.open(s);
  assert.equal(s.bridge.request.awaitingFloorAnswer(), false);
  s.bridge.partial('我');
  assert.ok(!draft.inputWait);
  ready.resolve();
  await flush();
  assert.equal(draft.live, false);
});

test('a voice handover retires the whole playout and a pending decision, including held calls', t => {
  const {s, request, floor, events, say} = fixture(t);
  const ignored = [], states = [];
  s.bridge = {answersFloor: true, submitToolResult: (id, value) => ignored.push([id, value.ignored]),
    playbackState: playing => states.push(playing)};
  say('帮我看一下。');
  assert.ok(request.awaitingFloorAnswer());
  floor.gate(s, 'tool', null, () => assert.fail('stale call'), {callId:'old'});
  floor.gate(s, 'audio', 'next', () => assert.fail('stale audio'));
  s.userSpeaking = true;
  floor.switched(s);
  assert.equal(request.onFloorAnswer(true), false);
  assert.deepEqual(ignored, [['old', true]]);
  assert.deepEqual(states, [false]);
  assert.equal(s.userSpeaking, false);
  assert.equal(s.playing, false);
  assert.ok(floor.holds(s, 'first') && floor.holds(s, 'next'));
  assert.ok(!floor.holds(s, 'fresh'));
  assert.deepEqual(events.filter(e => e.type === 'audio.clear'), [{type:'audio.clear', reason:'handover'}]);
});

test('class interruption projects the playback cursor during floor judgement and after the cut', async t => {
  const seen = [];
  const {s} = await ultra(t, async function* ({messages}) {
    seen.push(messages);
    yield {type:'text',text:'说的是行星。'};
  });
  s.goal = {preparedSlides:true, tools:[], dialogue:()=>true};
  s.bridge.setGoal(s.goal);
  const prefix = '我介绍一下月球。'.repeat(7);
  s.playbackText.text = prefix + '还未提问。'.repeat(10);
  s.playback.snapshot = () => ({scripted:true,responseId:'first',playedMs:prefix.length*150,
    remainingMs:7500,totalMs:s.playbackText.text.length*150});
  s.bridge.history.push({role:'assistant',content:s.playbackText.text,playoutId:'first'});
  s.bridge.utteranceEnded('地球属于哪种星球？');
  await flush();
  assert.equal(seen.length,1);
  assert.equal(seen[0].find(m=>m.role==='assistant').content,prefix);
  assert.doesNotMatch(JSON.stringify(seen),/还未提问/);
  assert.equal(s.bridge.history[0].content,prefix+'（说到这里被打断了）');
});

test('Ultra hears both voices over playback, preserves the old line for a dash and cuts once for a real question',async t=>{
  const prompts=[];
  const {s,events,heard}=await ultra(t,async function*({messages}){
    prompts.push(messages);
    yield {type:'text',text:prompts.length===1?'-':'法国的首都是巴黎。'};
  },()=>({push(){},close(){},overlaps:()=>[]}));
  const send=(text,start_time,end_time,speaker,definite=true)=>({text,start_time,end_time,definite,additions:{speaker_id:String(speaker)}});
  const pass=(...utterances)=>s.bridge.heard({body:{result:{utterances}}});
  pass(send('这边的广播。',0,1500,1),send('那边的音乐。',1500,3000,2));
  await flush();
  assert(!heard.includes('audio'));
  assert.equal(events.filter(e=>e.type==='input.speech.ignored').length,1);
  pass(send('法国的首都',3000,3800,2,false));
  assert(!events.some(e=>e.type==='audio.clear'));
  pass(send('法国的首都在哪里？',3000,4700,2),send('下一节节目',4700,5100,1,false));
  await flush();
  const turns=prompts.map(list=>list.findLast(m=>m.role==='user').content);
  assert.ok(turns.every(turn=>turn.startsWith('【免提现场，你还在讲')));
  assert.deepEqual(turns.map(turn=>turn.slice(turn.indexOf('\n')+1)),[
    '说话人 A（与 V 同时）：这边的广播。\n说话人 B（与 V 同时）：那边的音乐。',
    '说话人 B（与 V 同时）：法国的首都在哪里？'
  ]);
  assert.equal(events.filter(e=>e.type==='audio.clear').length,1);
  assert.equal(heard.filter(x=>x==='audio').length,1);
});

for(const decision of ['answer','aside','new playback','echo'])test('late room ASR after wordless release: '+decision,async t=>{
  const {s,request,events,floor}=fixture(t,{model:'ultra',judge:()=>assert.fail('unexpected external judge')});
  const verdicts=[];
  s.bridge={answersFloor:true,floorVerdict:v=>verdicts.push(v)};
  request.onInputSpeech(true);
  assert.equal(s.floor?.state,'heard');
  // Simulate the session releasing its empty queue during a long ASR pause.
  floor.open(s);
  assert.equal(s.floor,null);
  if(decision==='new playback')s.playback.snapshot=()=>({scripted:true,responseId:'later',remainingMs:5000});
  request.onInputSpeech(false,{recognized:decision!=='echo',roomOverlap:true});
  if(decision==='echo'||decision==='new playback'){
    assert.equal(s.floor,null);
    assert.deepEqual(verdicts,[]);
    return;
  }
  floor.judge(s,'完整的一句','late');
  request.onInputSpeech(true);
  const out=[];
  floor.gate(s,'audio','answer',()=>out.push('pcm'));
  assert.equal(request.onFloorAnswer(decision==='answer'),true);
  assert.deepEqual(verdicts,[decision==='answer'?'cut':'dropped']);
  assert.deepEqual(out,decision==='answer'?['pcm']:[]);
  assert.equal(events.filter(e=>e.type==='audio.clear').length,decision==='answer'?1:0);
});
