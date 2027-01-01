import test from 'node:test';
import assert from 'node:assert/strict';
import {createConversationFloor} from './conversation-floor.mjs';
import {modelTraits} from './capabilities.mjs';
import {UltraVoiceBridge} from './ultra-voice-provider.mjs';
import {createPlaybackPosition} from './playback-position.mjs';
import {createSpeechEvidence} from './speech-evidence.mjs';
import {interruptedContinuation, overlapContext} from './ultra-overlap.mjs';
import {pcm, vowel} from '../../scripts/candidate/noise-sounds.mjs';

function fixture(t, {model, gpt = false, judge = async () => ({toV: true})} = {}) {
  const events = [];
  const s = {
    id: 'call', playing: true, userSpeaking: false, nativeDuplex: false,
    playbackText: {text: '海豚用回声找鱼。它会听声音从哪边回来。'},
    playback: {drained() {}, snapshot: () => ({scripted: true, responseId: 'first', playedMs: 1000, remainingMs: 4000, totalMs: 5000}),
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

async function ultra(t, chat = async function* () { yield {type: 'text', text: '你说，我听着。'}; }, room, agentFloor = false, speech3, agentYield = false) {
  const f = fixture(t, {model:'ultra', judge:()=>assert.fail('unexpected external judge')});
  const {s, floor, request} = f;
  if (agentYield) { s.agentYield=true; Object.assign(request,floor.callbacks(s)); }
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
  }, {speculateMs: 0, chat, room, agentFloor, speech3,
    createAsr: () => ({connect: async () => {}, append() {}, close() {}}),
    speak: async (_, {onPcm}) => onPcm(Buffer.alloc(960))});
  t.after(() => s.bridge.close());
  await s.bridge.connect();
  s.bridge.playbackState(true);
  return {...f, heard, turns};
}

test('a measured background releases only the matching local pause and never decides the next turn', async t=>{
  let decisions=0, other=false;
  const {s,events,request}=await ultra(t,async function*({maxTokens}){
    if (maxTokens) decisions++;
    yield {type:'text',text:maxTokens?'R':'I can hear you.'};
  },undefined,true);
  const b=s.bridge;
  assert.equal(request.resumePlaying('first'),false);
  assert.equal(request.playbackProbe('stale',0,false),false);
  const released=()=>events.filter(e=>e.type==='input.playback-probe').length;
  b.room={onlyBackground:()=>other,push(){},handoff(){},close(){}};
  b.playbackCursor('first',true,410);
  b.sendAudio(Buffer.alloc(320*32));
  assert.equal(released(),0);
  b.playbackCursor('first',false);
  other=true;
  b.sendAudio(Buffer.alloc(400*32));
  assert.equal(released(),0);
  b.playbackCursor('first',true,620);
  b.sendAudio(Buffer.alloc(200*32));
  assert.equal(released(),0);
  b.sendAudio(Buffer.alloc(120*32));
  b.sendAudio(Buffer.alloc(400*32));
  assert.equal(released(),1);
  assert.deepEqual(events.find(e=>e.type==='input.playback-probe'),
    {type:'input.playback-probe',responseId:'first',playedMs:620,foreground:false});
  assert(!s.floor);
  assert.equal(decisions,0);
  b.room=null;
  b.evidence.push(pcm(vowel(.8,-27,180)));
  b.utteranceEnded('Can you hear me?',{start:1440,end:2240});
  await flush();
  assert.equal(decisions,1);
  assert.equal(events.filter(e=>e.type==='audio.clear').length,1);
});

test('only suppression measured after the matching cursor can release an interruption',async t=>{
  const {s,events}=await ultra(t,undefined,undefined,true);
  const b=s.bridge;
  const starts=[];
  b.room={isolating:()=>true,backgroundProbe:start=>{
    starts.push(start);
    return b.evidence.at()-start>=360;
  },push(){},handoff(){},close(){}};
  const probes=()=>events.filter(e=>e.type==='input.playback-probe');
  b.sendAudio(Buffer.alloc(500*32));
  b.playbackCursor('first',true,720);
  b.sendAudio(Buffer.alloc(200*32));
  assert.equal(probes().length,0);
  b.playbackCursor('first',false);
  b.playbackCursor('first',true,880);
  b.sendAudio(Buffer.alloc(200*32));
  assert.equal(probes().length,0);
  b.sendAudio(Buffer.alloc(160*32));
  assert.deepEqual(starts,[500,700,700]);
  assert.deepEqual(probes(),[{type:'input.playback-probe',responseId:'first',playedMs:880,foreground:false}]);
});

test('a short caller turn cannot be released by returning noise while awaiting ASR',async t=>{
  const {s,events}=await ultra(t,undefined,undefined,true);
  const b=s.bridge;
  let heard=true;
  b.room={isolating:()=>true,audibleProbe:()=>heard,referenceSpeaking:()=>false,
    backgroundProbe:()=>!heard,push(){},handoff(){},close(){}};
  b.playbackCursor('first',true,912);
  b.sendAudio(Buffer.alloc(220*32));
  heard=false;
  b.sendAudio(Buffer.alloc(540*32));
  assert.deepEqual(events.filter(e=>e.type==='input.playback-probe'),[
    {type:'input.playback-probe',responseId:'first',playedMs:912,foreground:true},
  ]);
  assert(!s.floor);
  assert(!events.some(e=>e.type==='audio.clear'));
  b.playbackCursor('first',false);
  b.playbackCursor('first',true,1940);
  b.sendAudio(Buffer.alloc(180*32));
  assert.deepEqual(events.filter(e=>e.type==='input.playback-probe').at(-1),
    {type:'input.playback-probe',responseId:'first',playedMs:1940,foreground:false});
});

test('only a dropped judgement for the same playback may release a later local probe',t=>{
  const {s,request}=fixture(t);
  s.bridge={agentFloor:true};
  const resume=()=>request.playbackProbe('first',1000,false);
  for(const state of ['heard','judging','dropped']){
    s.floor={state,responseId:'stale',held:[]};
    assert.equal(resume(),false);
    s.floor.responseId='first';
    assert.equal(resume(),state==='dropped');
    assert.equal(s.floor.state,state);
  }
  s.playing=false;
  assert.equal(resume(),false);
});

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

test('Ultra pauses on a partial, commits on final, remembers only the played prefix and waits for the caller', async t => {
  const requests = [];
  const {s, floor, heard, events} = await ultra(t, async function* (request) {
    requests.push(request);
    yield {type:'text',text:request.maxTokens ? 'L' : '先说一句。'};
  }, undefined, true);
  const content=s.playbackText.text;
  s.bridge.history.push({role:'assistant',content,playoutId:'first'});
  s.bridge.partial('我还在想');
  await flush();
  assert.deepEqual(requests[0].tools, []);
  assert(events.some(e=>e.paused));
  assert(!events.some(e=>e.type==='audio.clear'));
  s.bridge.utteranceEnded('我还在想。');
  await flush();
  assert.equal(events.filter(e=>e.type==='audio.clear').length,1);
  const said=events.find(e=>e.type==='speech.cut').said;
  assert.ok(said && content.startsWith(said));
  assert.equal(s.bridge.history[0].content,said+'（说到这里被打断了）');
  assert.equal(s.bridge.history[0].unspoken,content.slice(said.length));
  floor.playbackState(s,false);
  await flush();
  assert.equal(events.filter(e=>e.type==='audio.clear').length,1);
  assert(!heard.includes('audio'));
  assert.equal(s.bridge.mergeNext,'我还在想。');
  s.bridge.utteranceEnded('能举个例子吗？');
  await flush();
  const messages=requests.at(-1).messages;
  assert.match(messages.find(m=>m.role==='assistant').content,/未播草稿/u);
  assert.match(messages.at(-1).content,/我还在想.*能举个例子吗/u);
  assert(heard.includes('audio'));
});

for (const [action,cut] of [['K',false],['L',true],['R',true]]) {
  test('Ultra final-only action '+action+' owns a faster provisional tool and voice',async t=>{
    const decision=Promise.withResolvers();
    const {s,heard,events}=await ultra(t,async function*({maxTokens}){
      if (maxTokens) { yield {type:'text',text:await decision.promise}; return; }
      yield {type:'text',text:'现在我可以回答。'};
      yield {type:'tools',calls:[{id:'probe',name:'web_search',arguments:'{}'}]};
    },undefined,true);
    s.bridge.utteranceEnded('海浪有多高');
    await flush();
    assert.deepEqual(heard,[]);
    decision.resolve(action);
    await flush();
    assert.equal(events.some(e=>e.type==='audio.clear'),cut);
    assert.equal(events.some(e=>e.type==='input.speech.ignored'),!cut);
    assert.equal(heard.includes('audio'),action==='R');
    assert.equal(heard.includes('tool'),action==='R');
    assert.equal(Boolean(s.bridge.mergeNext),action==='L');
  });
}

test('Ultra never releases a superseded partial against a new playback id', async t=>{
  const pending=Promise.withResolvers();
  const {s,events}=await ultra(t,async function*(){yield {type:'text',text:await pending.promise};},undefined,true);
  s.bridge.partial('这是什么');
  s.playback.snapshot=()=>({scripted:true,responseId:'new',playedMs:1000,totalMs:5000,remainingMs:4000});
  pending.resolve('K');
  await flush();
  assert(!events.some(e=>e.type==='input.speech.ignored'));
});

test('Ultra revision and close discard late partial actions',async t=>{
  const waits=[Promise.withResolvers(),Promise.withResolvers()];
  let i=0;
  const {s,events}=await ultra(t,async function*(){yield {type:'text',text:await waits[i++].promise};},undefined,true);
  s.bridge.partial('我们接着');
  s.bridge.partial('他接着讲');
  waits[0].resolve('L');
  await flush();
  s.bridge.close();
  waits[1].resolve('L');
  await flush();
  assert.equal(i,2);
  assert(!events.some(e=>e.type==='audio.clear'));
});

test('Ultra can reverse a partial listen when the final is addressed to someone else',async t=>{
  const {s,events,heard}=await ultra(t,async function*({maxTokens,messages}){
    if (maxTokens) yield {type:'text',text:messages.at(-1).content.includes('同学')?'K':'L'};
    else yield {type:'text',text:'这是另一段话。'};
  },undefined,true);
  s.bridge.partial('你看');
  await flush();
  s.bridge.utteranceEnded('同学，你看黑板。');
  await flush();
  assert(!events.some(e=>e.type==='audio.clear'));
  assert(events.some(e=>e.type==='input.speech.ignored' && e.preservedResponseId==='first'));
  assert(!heard.includes('audio'));
  assert.equal(s.bridge.mergeNext,null);
});

test('Ultra never treats a listening action as the beginning of an audible acknowledgement',async t=>{
  const {s,heard,events}=await ultra(t,async function*({maxTokens}){
    if (maxTokens) throw Error('unavailable');
    yield {type:'text',text:'…我听着。'};
  },undefined,true);
  s.bridge.utteranceEnded('还有一个事情');
  await flush();
  assert(!heard.includes('audio'));
  assert(events.some(e=>e.type==='audio.clear'));
  assert.equal(s.bridge.mergeNext,'还有一个事情');
});

test('agent hears an older unfinished thought and the current insert in their original order', async t=>{
  let decision;
  const {s,heard,events}=await ultra(t,async function*({maxTokens,messages}){
    if (maxTokens) {decision=messages;yield {type:'text',text:'P'};}
    else yield {type:'text',text:'再看海龟，它用地磁场导航。'};
  },undefined,true);
  s.bridge.history.push(
    {role:'user',content:'说说动物的方向感。'},
    {role:'assistant',content:'先说候鸟。',unspoken:'海龟用地磁场导航。'},
    {role:'user',content:'海豚呢？'},
    {role:'assistant',content:s.playbackText.text,playoutId:'first'},
    {role:'user',content:'好，后面呢？'});
  s.bridge.utteranceEnded('接回你前面的介绍。');
  await flush();
  assert.match(decision[2].content,/没讲完.*海龟/u);
  assert.equal(decision[4].role,'assistant');
  assert.match(decision[4].content,/来电者之前说：「海豚呢？」.*我刚说到这里：）海豚用回$/u);
  assert.match(decision[5].content,/好，后面呢/u);
  assert.equal(events.filter(e=>e.type==='audio.clear').length,1);
  assert(heard.includes('audio'));
});

test('late keep on an ASR fragment cannot resume underneath its continuation', async t=>{
  const gate=Promise.withResolvers();
  let rounds=0;
  const {s,heard,events}=await ultra(t,async function*({maxTokens}){
    if(maxTokens){
      if(++rounds===1){await gate.promise;yield {type:'text',text:'K'};}
      else yield {type:'text',text:'R'};
    }else yield {type:'text',text:'那就从迁徙开始。'};
  },undefined,true);
  s.bridge.utteranceEnded('我知道了');
  s.bridge.partial('换个话题');
  gate.resolve();
  await flush();
  assert(!events.some(e=>e.type==='input.speech.ignored'));
  assert(!heard.includes('audio'));
  s.bridge.utteranceEnded('换个话题，讲讲鸟类迁徙。');
  await flush();
  assert.equal(events.filter(e=>e.type==='audio.clear').length,1);
  assert(heard.includes('audio'));
});

test('a continuation keeps unfinished words and skips complete spoken clauses',()=>{
  const line='讲讲海豚。它能在水下定位，靠的是回声。接下来是候鸟。';
  assert.equal(interruptedContinuation(line,'讲讲海豚。它能在水下定位'),'靠的是回声。接下来是候鸟。');
  assert.equal(interruptedContinuation(line,'讲讲海豚。它能在水下定位，靠的'),'靠的是回声。接下来是候鸟。');
  assert.equal(interruptedContinuation(line,'讲讲海豚。它能在水下定位，靠的是回声'),'接下来是候鸟。');
  assert.equal(interruptedContinuation(line,'讲讲海豚。它能'),'它能在水下定位，靠的是回声。接下来是候鸟。');
  assert.equal(interruptedContinuation('飞了12,000.5公里。','飞了12,'),'飞了12,000.5公里。');
  assert.equal(interruptedContinuation(line,line.slice(0,-1)),undefined);
  assert.equal(interruptedContinuation(line,'飞了'),undefined);
  assert.equal(interruptedContinuation('还没完'.repeat(201),''),undefined);
});

test('a continuing conversation keeps its earlier request without reactivating an old playback or tool',()=>{
 const history=[{role:'user',content:'读出每一段的法语版本。'},
   {role:'assistant',content:'好。',resumeText:'已经不用的旧话题。'},
   {role:'tool',content:'private result'},
   ...Array.from({length:11},(_,i)=>({role:'user',content:'片段 '+i})),
   {role:'assistant',content:'Bonjour.',playoutId:'live'}];
 const view=overlapContext(history,{responseId:'live',said:'Bon',ahead:'jour.'});
 assert.equal(view.recent[0].content,history[0].content);
 assert.equal(view.bookmark,null);
 assert.equal(view.choices.length,1);
 assert.equal(view.choices[0].原问题,'片段 10');
 assert(!JSON.stringify(view).includes('private result'));
});

test('a different speaker on the exact same words invalidates the partial floor decision',async t=>{
 const reads=[];
 const {s}=await ultra(t,async function*({maxTokens,messages}){
   if(!maxTokens)return;
   reads.push(messages.at(-1).content);
   yield {type:'text',text:reads.length===1?'K':'R'};
 },undefined,true);
 const b=s.bridge, text='你的回答呢';
 const observation={role:'user',content:text};
 const action=b.beginOverlap({said:'你好',ahead:'接下来',responseId:'test'});
 b.room={content:(m,partial)=>(partial?'声线 A':'声线 B')+' '+m.content};
 await action.observe(b.overlapWords(text,true));
 action.close(b.overlapWords(text,true));
 b.history.push(observation);
 const result=await action.decide(b.overlapWords(text),new AbortController().signal);
 b.room=null;
 assert.equal(result,'reply');
 assert.equal(reads.length,2);
 assert.match(reads[0],/声线 A 你的回答呢/);
 assert.match(reads[1],/声线 B 你的回答呢/);
 assert.equal(observation.content,text);
});

test('continued speech stays after an aside in the playback read, including while the reply is still streaming',()=>{
  const question={role:'user',content:'讲讲地铁。'};
  const line={role:'assistant',content:'开头。中段。结尾。还没播出的内容。',playoutId:'now'};
  const user=(content,at,said)=>({role:'user',content,duringPlayback:{id:'now',at,said}});
  const first=user('旁边的话。',3,'开头。'), second=user('前一句的补充。',6,'中段。');
  const position={responseId:'now',playedText:'开头。中段。结尾。',said:'开头。中段。结尾。',ahead:'下一句。'};
  for(const history of [[question,line,first,second],[question,first,second]]){
    const {recent,choices}=overlapContext(history,position);
    assert.equal(choices[0].原问题,question.content);
    assert.equal(recent[1].content,'（来电者之前说：「讲讲地铁。」。我刚说到这里：）开头。');
    assert.deepEqual(recent.map(x=>x.role),['user','assistant','assistant','assistant','assistant','assistant']);
    assert.match(recent[2].content,/先前听到的插话.*旁边的话。/);
    assert.equal(recent[3].content,'中段。');
    assert.equal(recent[5].content,'结尾。');
    assert.doesNotMatch(JSON.stringify(recent),/还没播出的内容|duringPlayback/);
  }
  const bounded=overlapContext([question,line,first,second],{...position,said:'结尾。'});
  assert.doesNotMatch(JSON.stringify(bounded.recent),/开头|中段/);
  assert(bounded.recent.every(m=>m.content));
  assert.deepEqual(bounded.recent.at(-1),{role:'assistant',content:'结尾。'});
  const old=overlapContext([question,line,{role:'user',content:first.content}],position);
  for(const marker of [{...first.duringPlayback,id:'another'},{...first.duringPlayback,said:'不同。'}]){
    const got=overlapContext([question,line,{...first,duringPlayback:marker}],position);
    assert.deepEqual(got,old);
  }
  assert.equal(line.content,'开头。中段。结尾。还没播出的内容。');
});

test('the choices pair each question with its own bounded next words in one place',()=>{
  const previous={role:'assistant',content:'先谈声音。',resumeText:'再说回声。'+'🐋'.repeat(90)+'后续长稿。'};
  const history=[{role:'user',content:'介绍海洋动物。'},previous,
    {role:'tool',content:'private tool response'},{role:'user',content:'海豚怎么定位？'},
    {role:'assistant',content:'海豚用回声。',playoutId:'now'},
    {role:'user',content:'那你接着说。'}];
  const result=overlapContext(history,{responseId:'now',said:'海豚用',ahead:'回声。'});
  assert.deepEqual(result.choices,[
    {动作:'P',原问题:'介绍海洋动物。',接下去:'再说回声。'+'🐋'.repeat(55)},
    {动作:'K',原问题:'海豚怎么定位？',接下去:'回声。'}
  ]);
  assert.equal(result.bookmark,previous);
  assert.doesNotMatch(JSON.stringify([result.recent,result.choices]),/后续长稿|private tool response/u);
  assert.equal(overlapContext(history.slice(2),{responseId:'now',said:'海豚用',ahead:'回声。'}).choices.length,1);
});

test('returning to the last interrupted story starts at a sentence and discards speculative tools',async t=>{
  const {s,heard}=await ultra(t,async function*({maxTokens}){
    if (maxTokens) {yield {type:'text',text:'P'}; return;}
    yield {type:'text',text:'另一段草稿。'};
    yield {type:'tools',calls:[{id:'stale',name:'web_search',arguments:'{}'}]};
  },undefined,true);
  const sent='先说海豚。然后说海龟。它会辨别方向。';
  const old={role:'assistant',content:sent,playoutId:'previous'};
  s.bridge.history.push({role:'user',content:'说说海洋动物。'},old);
  s.bridge.completedReply={id:'previous',message:old,sent};
  s.bridge.floorVerdict('cut',{clearedResponseId:'previous',playedText:'先说海豚。然后说'});
  assert.equal(old.resumeText,'然后说海龟。它会辨别方向。');
  s.bridge.history.push({role:'user',content:'海豚怎么找鱼？'},
    {role:'assistant',content:s.playbackText.text,playoutId:'first'});
  s.bridge.utteranceEnded('接着讲前面那些动物。');
  await flush();
  assert.equal(s.bridge.history.at(-1).content,'然后说海龟。它会辨别方向。');
  assert(heard.includes('audio'));
  assert(!heard.includes('tool'));
  assert.equal(old.resumeText,undefined);
  assert.equal(old.unspoken,undefined);
});

test('an adopted Seed 3 continuation follows the real clause boundary and restores its dialect and language only',async t=>{
  const calls=[];
  const voice=Object.assign(({signal})=>({serial:true,close(){},async speak(text,{render,language,onPcm}){
    if(signal.aborted)return;
    calls.push({text,language,render});
    const ms=text==='先说引子。'?600:2700;
    onPcm(Buffer.alloc(48*100));onPcm(Buffer.alloc(48*(ms-100)));
  }}),{warm(){},release(){}});
  const {s,heard,request}=await ultra(t,async function*({maxTokens}){
    if(maxTokens){yield {type:'text',text:'P'};return;}
    yield {type:'text',text:'[lang:en]This draft cannot speak!'};
    yield {type:'tools',calls:[{id:'not-accepted',name:'web_search',arguments:'{}'}]};
  },undefined,true,{forVoice:()=>voice});
  const b=s.bridge, r=b.beginResponse({openSpeech:voice});
  const first='先说引子。',second='阿拉一道去白相。',third='Bonjour !';
  const sent=first+second+third;
  const old=r.message={role:'assistant',content:sent,playoutId:r.id};
  b.history.push({role:'user',content:'分三段来讲。'},old);
  for(const [text,language] of [[first,'zh'],[second,'zh-CN-x-shanghai'],[third,'fr']])
    r.speech.add({text,render:'[laughs]'+text,language});
  await b.finishResponse(r);
  assert.equal(b.completedReply.parts.length,3);
  assert(b.completedReply.parts.every(p=>p.done));
  const original=s.playback.snapshot;
  s.playbackText.text=sent;
  s.playback.snapshot=()=>({scripted:true,responseId:r.id,playedMs:600,totalMs:7200,remainingMs:6600});
  const position=request.spokenSoFar();
  assert.equal(position.said,first);
  assert.equal(position.playedText,first);
  assert.equal(position.ahead,second+third);
  assert.equal(b.playedCharacters({responseId:'other',playedMs:600},sent),undefined);
  b.floorVerdict('cut',{clearedResponseId:r.id,playedText:position.playedText});
  assert.equal(old.resumeText,second+third);
  s.playback.snapshot=original;
  s.playbackText.text='The answer is yes.';
  b.spokenLanguage='en';
  b.history.push({role:'user',content:'Is it true?'},{role:'assistant',content:s.playbackText.text,playoutId:'first'});
  calls.length=0;heard.length=0;
  b.utteranceEnded('继续讲开头那个故事。');
  await flush();
  assert.equal(b.history.at(-1).content,second+third);
  assert.equal(b.completedReply.parts.map(p=>p.language).join('/'),'zh-CN-x-shanghai/fr');
  assert.equal(calls.filter(c=>c.language==='zh-CN-x-shanghai'&&c.text===second).length,1);
  assert(!calls.some(c=>c.render?.includes('[laughs]')));
  assert(!JSON.stringify(b.history).includes('[lang:'));
  assert(!heard.includes('tool'));
  assert.equal(old.resumeText,undefined);
});

test('a still streaming draft and a stale story are not available to the playback action',async t=>{
  const {s}=await ultra(t,async function*(){},undefined,true);
  const old={role:'assistant',content:'海豚游得快。接着讲海龟。',playoutId:'old'};
  s.bridge.history.push(old);
  s.bridge.floorVerdict('cut',{clearedResponseId:'old',playedText:'海豚游得快。'});
  assert.equal(old.resumeText,undefined);
  old.resumeText='接着讲海龟。';
  s.bridge.history.push({role:'assistant',content:'中间另一个回答。',playoutId:'other'});
  const decision=s.bridge.beginOverlap({responseId:'new',said:'刚说到',ahead:'还有'});
  assert.equal(decision.bookmark,null);
  decision.close();
});

for (const partial of [true,false]) for (const finish of ['P','L','R','K'])
test('an interrupted opening stays private until '+(partial?'a revised':'the first')+' final chooses '+finish,async t=>{
  const gate=Promise.withResolvers();
  let probes=0;
  const {s,heard}=await ultra(t,async function*({maxTokens}){
    if(maxTokens){
      if(partial && ++probes===1) yield {type:'text',text:'P'};
      else {await gate.promise;yield {type:'text',text:finish};}
    } else yield {type:'text',text:'改讲火山。'};
  },undefined,true);
  const b=s.bridge;
  const issued=[];
  b.speak=async(text,{onPcm,signal})=>{
    issued.push({text,signal});
    if (!signal.aborted) onPcm(Buffer.alloc(960));
  };
  b.history.push({role:'assistant',content:'风会搬运沙子。',resumeText:'再说河流。河流会沉积泥沙。'},
    {role:'user',content:'讲讲海豚。'},{role:'assistant',content:s.playbackText.text,playoutId:'first'});
  if(partial) b.partial('接着讲刚才');
  await flush();
  b.utteranceEnded('接着讲刚才那段。');
  await flush();
  const warmed=issued.filter(i=>i.text==='再说河流。');
  assert.equal(warmed.length,1);
  assert(!heard.includes('audio'));
  gate.resolve(finish);
  await flush();
  assert.equal(issued.filter(i=>i.text==='再说河流。').length,1);
  assert.equal(warmed[0].signal.aborted,finish!=='P');
  assert.equal(heard.includes('audio'),finish==='P'||finish==='R');
  if(finish==='P')assert.equal(b.history.at(-1).content,'再说河流。河流会沉积泥沙。');
  if(finish==='R')assert.equal(b.history.at(-1).content,'改讲火山。');
});

test('a settled decision skips synthesis of an unselected opening',async t=>{
  const {s}=await ultra(t,async function*(){ yield {type:'text',text:'L'}; },undefined,true);
  s.bridge.history.push({role:'assistant',content:'风。',resumeText:'河流。'},
    {role:'user',content:'海豚呢？'},{role:'assistant',content:'海豚。',playoutId:'first'});
  const o=s.bridge.beginOverlap({responseId:'first',said:'海',ahead:'豚。'});
  await o.observe('我想想');
  assert.equal(o.possibleContinuation('我想想。'),undefined);
  assert.equal(o.possibleContinuation('我想想，讲回河流。'),'河流。');
  o.close();
});

for (const [final,preview,expected,last='L'] of [
  ['这是什么？','L','reply','R'],['这是什么？','R','reply'],['这是什么？','U','listen'],['这是什么意思？','R','listen']
]) test('an in-flight preview can shorten a matching final only: '+final+preview,async t=>{
  const first=Promise.withResolvers(),second=Promise.withResolvers();
  const signals=[];
  const {s,events}=await ultra(t,async function*({signal}){
    signals.push(signal);
    yield {type:'text',text:await (signals.length===1?first:second).promise};
  },undefined,true);
  const o=s.bridge.beginOverlap({responseId:'first',said:'海豚',ahead:'的回声'});
  void o.observe('这是什么');
  o.close(final);
  const result=o.decide(final,new AbortController().signal);
  first.resolve(preview);
  await flush();
  assert.equal(signals[1].aborted,preview==='R' && expected==='reply');
  second.resolve(last);
  assert.equal(await result,expected);
  assert(!events.some(e=>e.type==='input.speech.ignored'));
});

test('a quiet point replaces an obsolete preview without waiting for it or committing an old action', async t=>{
  const first=Promise.withResolvers(), later=Promise.withResolvers(), signals=[], releases=[];
  const {s}=await ultra(t,async function*({signal}){
    signals.push(signal);
    yield {type:'text',text:await (signals.length===1?first:later).promise};
  },undefined,true);
  s.bridge.request.resumePlaying=id=>{releases.push(id);return true;};
  const o=s.bridge.beginOverlap({responseId:'first',said:'海豚',ahead:'的声音'});
  void o.observe('好');
  void o.observe('好的我');
  void o.observe('好的我想问另外一件事',true);
  assert.equal(signals.length,2);assert(signals[0].aborted);
  first.resolve('K');later.resolve('R');await flush();
  assert.deepEqual(releases,[]);
  o.close('好的我想问另外一件事。');
  assert.equal(await o.decide('好的我想问另外一件事。',new AbortController().signal),'reply');
  assert.equal(signals.length,2);
});

test('the same three-read budget includes the stable pre-final rather than spending all reads mid-sentence', async t=>{
  const signals=[], asked=[];
  const {s}=await ultra(t,async function*({messages,signal}){
    signals.push(signal);asked.push(messages.at(-1).content);
    yield {type:'text',text:signals.length===3?'K':'L'};
  },undefined,true);
  const o=s.bridge.beginOverlap({responseId:'first',said:'海豚',ahead:'的声音'});
  for(const text of ['你','你接着','你接着讲','你接着讲刚刚那段'])await o.observe(text);
  await o.observe('你接着讲刚刚那段',true);
  assert.equal(signals.length,3);
  assert.match(asked[2],/你接着讲刚刚那段/);
  o.close('你接着讲刚刚那段。');
  assert.equal(await o.decide('你接着讲刚刚那段。',new AbortController().signal),'keep');
  assert.equal(signals.length,3);
});

test('speech beyond a split ASR final cannot briefly turn the old audio back on',async t=>{
 const {s,heard,events}=await ultra(t,async function*({maxTokens,messages}){
   const changed=messages.at(-1).content.includes('原来');
   yield {type:'text',text:maxTokens?(changed?'R':'K'):'继续原来的故事。'};
 },undefined,true);
 const b=s.bridge;
 b.evidence.push(pcm(vowel(1.4,-30,165)));
 b.partial('这个我听过',{start:0,end:700});
 await flush();
 assert(!events.some(e=>e.type==='input.speech.ignored'));
 b.utteranceEnded('这个我听过。',{start:0,end:700});
 await flush();
 assert(!events.some(e=>e.type==='input.speech.ignored'));
 b.partial('讲原来那段',{start:900,end:1350});
 await flush();
 assert(!events.some(e=>e.type==='input.speech.ignored'));
 b.utteranceEnded('讲原来那段。',{start:900,end:1400});
 await flush();
 assert(!events.some(e=>e.type==='input.speech.ignored'));
 assert.equal(events.filter(e=>e.type==='audio.clear').length,1);
 assert(heard.includes('audio'));
});
test('actual quiet needs no extra delay and a lost follow-up packet cannot hold the floor indefinitely',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 for(const overhang of [0,500]){
  const {s,events}=await ultra(t,async function*(){yield {type:'text',text:'K'};},undefined,true);
  s.bridge.evidence.push(pcm(vowel((600+overhang)/1000,-30,160)));
  s.bridge.utteranceEnded('你继续。',{start:0,end:600});
  await flush();assert.equal(events.some(e=>e.type==='input.speech.ignored'),!overhang);
  t.mock.timers.tick(1700);await flush();
  assert.equal(events.filter(e=>e.type==='input.speech.ignored').length,1);
 }
});

test('a quiet continuous hum does not hold an answer but a pending ASR onset or current caller still does',async t=>{
 const {s,events}=await ultra(t,async function*(){yield {type:'text',text:'K'};},undefined,true);
 const b=s.bridge, hum=seconds=>Float32Array.from({length:16000*seconds},(_,i)=>48*Math.sin(2*Math.PI*260*i/16000));
 b.evidence.push(pcm(hum(2.5)));
 b.evidence.push(pcm(vowel(.6,-26,135)));
 b.evidence.push(pcm(hum(1.2)));
 assert(b.evidence.between(3120,4300).voice);
 assert.equal(b.speechAfter(3100),false);
 b.asr.pendingAfter=end=>end===3100;
 assert.equal(b.speechAfter(3100),true);
 delete b.asr.pendingAfter;
 b.room={referenceSpeaking:()=>true};
 assert.equal(b.speechAfter(3100),true);
 b.room=null;
 b.utteranceEnded('没事，你接着说。',{start:2500,end:3100});
 await flush();
 assert.equal(events.filter(e=>e.type==='input.speech.ignored').length,1);
});

test('Ultra may renew a keep over continuous competing speech without taking the final away',async t=>{
 for(const mode of ['keep','rewrite','pending','caller','single','other-asr','changed-mind']){
  let i=0;
  const {s,events}=await ultra(t,async function*({maxTokens}){
    yield {type:'text',text:maxTokens ? (i++===0 && mode==='changed-mind'?'R':i>2?'R':'K') : '听见了。'};
  },undefined,true);
  const b=s.bridge;
  b.evidence.push(pcm(vowel(1.8,-28,167)));
  b.asr.speakerTurns=mode!=='other-asr';
  b.asr.pendingAfter=()=>mode==='pending';
  b.partial('两个字',{start:0,end:400});
  const prior=b.room;
  b.room={multiple:()=>mode!=='single',referenceSpeaking:()=>mode==='caller'};
  await flush();
  assert(!events.some(e=>e.type==='input.speech.ignored'));
  b.input.end=900;
  await b.input.overlap.observe(mode==='rewrite'?'另外几个字':'两个字后面还有');
  assert.equal(events.filter(e=>e.type==='input.speech.ignored').length,Number(mode==='keep'),mode);
  assert(!events.some(e=>e.type==='audio.clear'));
  b.room=prior;
  b.utteranceEnded('等等，先别讲。',{start:0,end:1800});
  await flush();
  assert.equal(events.filter(e=>e.type==='audio.clear').length,1,mode);
 }
});

test('late room evidence can corroborate only the same, still-live keep',async t=>{
 for (const mode of ['hold','unconfirmed','listen','reply','superseded','pending','caller','sealed','other-asr']) {
  let reads=0, backed=false;
  const {s,events}=await ultra(t,async function*({maxTokens}){
    if (maxTokens) reads++;
    yield {type:'text',text:maxTokens ? (mode==='listen'?'L':mode==='reply'?'R':'K') : '听见了。'};
  },undefined,true);
  const b=s.bridge, original=b.room;
  b.evidence.push(pcm(vowel(2,-24,190)));
  b.asr.speakerTurns=mode!=='other-asr';
  b.asr.pendingAfter=()=>mode==='pending';
  b.partial('另一段声音',{start:0,end:500});
  b.room={multiple:()=>true,referenceSpeaking:()=>mode==='caller',asideDuringPlayback:()=>backed};
  await flush();
  assert(!events.some(e=>e.type==='input.speech.ignored'));
  if(mode==='sealed')b.input.overlap.close();
  if(mode==='superseded'){
    await b.input.overlap.observe('新的内容');
    await b.input.overlap.observe('完全不一样的话');
  }
  const before=reads;
  backed=mode!=='unconfirmed';
  b.resumeRoom();b.resumeRoom();
  assert.equal(reads,before,mode);
  assert.equal(events.filter(e=>e.type==='input.speech.ignored').length,Number(mode==='hold'),mode);
  assert(!events.some(e=>e.type==='audio.clear'));
  b.room=original;
 }
});

test('a soft voice rising from quiet still protects a split final',async t=>{
 const {s}=await ultra(t,undefined,undefined,true);
 const b=s.bridge;
 b.evidence.push(Buffer.alloc(32000*3));
 b.evidence.push(pcm(vowel(.6,-53,175)));
 assert(b.evidence.between(3020,3600).peakDb < -50);
 assert.equal(b.speechAfter(3000),true);
});

test('confirmed local cursor reaches the new voice extractor before there is a server yield',async t=>{
  const {s,request}=await ultra(t,async function*(){assert.fail('a cursor never calls the model');},undefined,true);
  const seen=[],b=s.bridge;
  b.room={focused(p,_a,_b,q){seen.push(q);return p;},push(){},handoff(){},close(){}};
  b.asr.contextualListening=true;
  const send=ms=>b.sendAudio(Buffer.alloc(ms*32));
  b.playbackCursor('first',true,390);
  send(60);
  b.asr.preserveMix=true;
  send(140);
  assert.equal(request.pausedOnDevice(),false);
  b.playbackCursor('first',false);
  send(80);
  b.playbackCursor('first',true,503);
  send(200);
  send(900);
  assert.deepEqual(seen,[false,true,false,true,false]);
  assert.equal(request.resumePlaying('first'),false);
});

test('an independently confirmed new mix only extends an existing cursor, without resolving the floor',async t=>{
  const {s,events}=await ultra(t,undefined,undefined,true);
  const b=s.bridge;
  b.asr.contextualListening=b.asr.preserveMix=true;
  b.room={freshMixProbe:start=>b.evidence.at()-start>=360,push(){},handoff(){},close(){}};
  b.playbackCursor('first',true,1400);
  b.sendAudio(Buffer.alloc(400*32));
  assert.deepEqual(events.filter(e=>e.type==='input.playback-probe'),[
    {type:'input.playback-probe',responseId:'first',playedMs:1400,foreground:true,sustained:true},
  ]);
  assert(!s.floor);
  assert(!events.some(e=>e.type==='audio.clear'));
});

test('a guest speaks between two audio pieces: a late listen cuts the same reply, never its successor',t=>{
  for(const mode of ['listen','keep','successor','done','disabled']){
    const {s,events,request,floor}=fixture(t,{model:'ultra',judge:()=>assert.fail('Ultra decides')});
    const decisions=[];
    const line={live:true,id:'first',firstAudioAt:0,streamingVoice:true};
    s.bridge=Object.assign(Object.create(UltraVoiceBridge.prototype),{
      enableAgentFloor:true,answersFloor:true,clientPlaying:true,playbackWaiters:new Set(),
      now:Date.now,responses:new Set([line]),flushResult(){},asr:{preserveMix:mode!=='disabled',speakerTurns:true,contextualListening:true},
      response:line,room:{playbackStarted(){}},floorVerdict:(decision,detail)=>decisions.push([decision,detail]),
    });
    s.playback=createPlaybackPosition();
    s.playback.sent('first',48*1400,{scripted:true});
    if(mode==='done')s.playback.generated('first');
    floor.playbackState(s,false);
    assert.equal(s.playback.snapshot(),null);
    if(mode==='done'||mode==='disabled'){
      assert.equal(request.spokenSoFar(),null,mode);
      continue;
    }
    assert.equal(request.spokenSoFar()?.responseId,'first',mode);
    request.onInputSpeech(true);
    const next=mode==='successor'?'second':'first';
    s.playback.sent(next,48*2200,{scripted:true});
    floor.playbackState(s,true);
    request.onInputSpeech(false,{recognized:true,roomOverlap:true});
    floor.judge(s,'An interjection','user');
    assert.equal(request.onFloorAnswer(mode!=='keep'),true,mode);
    const clears=events.filter(e=>e.type==='audio.clear').map(e=>e.retiredResponseId);
    assert.deepEqual(clears,mode==='listen'?['first']:[],mode);
    assert.equal(decisions[0][0],mode==='keep'?'dropped':'cut',mode);
  }
});

test('a retracted preview releases only its own advisory pause before the main recognizer starts',t=>{
  const {s,floor,events}=fixture(t);
  s.agentYield=true;
  s.bridge={agentFloor:true};
  const {previewYield}=floor.callbacks(s);
  assert.equal(previewYield('first'),true);
  assert.equal(previewYield('other',false),false);
  assert.equal(previewYield('first',false),true);
  assert.equal(events.at(-1).type,'input.speech.ignored');
  assert.equal(events.at(-1).preservedResponseId,'first');
  const count=events.length;
  s.yieldWait={responseId:'first'};
  assert.equal(previewYield('first',false),false);
  s.floor={responseId:'first',state:'judging'};
  assert.equal(previewYield('first',false),false);
  assert.equal(events.length,count);
});

test('a synthesis deferral belongs to one live Ultra web response with a measured pause',t=>{
  const {s,floor,request}=fixture(t,{model:'ultra'});
  assert.equal(request.synthesisWait,undefined);
  s.agentYield=true;
  s.bridge={agentFloor:true};
  s.playback=createPlaybackPosition({prefillMs:0});
  s.downlink=floor.playout(s,{send(){},complete(){}});
  t.after(()=>s.downlink.close());
  const {synthesisWait,previewYield}=floor.callbacks(s);
  s.downlink.audio(Buffer.alloc(3400*48),{responseId:'one'});
  assert.equal(previewYield('one'),true);
  assert.equal(synthesisWait('one'),undefined);
  assert(s.playback.cursor('one',50,true));
  s.downlink.devicePause('one',true);
  assert(synthesisWait('one') instanceof Promise);
  assert.equal(synthesisWait('another'),undefined);
  s.nativeRuntime={};
  assert.equal(synthesisWait('one'),undefined);
  s.nativeRuntime=null;
  s.bridge.agentFloor=false;
  assert.equal(synthesisWait('one'),undefined);
  s.bridge.agentFloor=true;
  s.downlink.devicePause('one',false);
  assert.equal(synthesisWait('one'),undefined);
});

test('semantic preview is scoped to an active opted-in playback, not a final cut', t => {
  const {s, floor, request, events} = fixture(t);
  assert.equal(request.previewYield, undefined);
  s.agentYield = true;
  s.bridge = {agentFloor:true};
  const {previewYield} = floor.callbacks(s);
  assert.equal(previewYield('old'), false);
  assert.equal(previewYield('first'), true);
  s.yieldWait = {responseId:'first'};
  assert.equal(previewYield('first'), true);
  s.floor = {state:'judging',responseId:'first',held:[]};
  assert.equal(previewYield('first'), false);
  s.floor = null;
  s.playing = false;
  assert.equal(previewYield('first'), false);
  assert.deepEqual(events, [
    {type:'input.speech.yield',responseId:'first',awaitingOnset:true},
    {type:'input.speech.yield',responseId:'first'},
  ]);
});

test('final-only correction holds the current player before answer text; side talk never holds',async t=>{
  for (const choice of ['R','K']) {
    const answer=Promise.withResolvers();
    const {s,events,heard}=await ultra(t,async function*({maxTokens}){
      yield {type:'text',text:maxTokens?choice:await answer.promise};
    },undefined,true,undefined,true);
    s.bridge.utteranceEnded(choice==='R'?'不对，我问的是它怎么听':'小王你去拿一下');
    await flush();
    const holds=events.filter(e=>e.type==='input.speech.yield');
    answer.resolve('它靠回声。');
    assert.deepEqual(holds,choice==='R'?[{type:'input.speech.yield',responseId:'first'}]:[]);
    assert(!heard.includes('audio'));
    assert(!events.some(e=>e.type==='audio.clear'));
    await flush();
    assert.equal(heard.includes('audio'),choice==='R');
    assert.equal(events.some(e=>e.type==='audio.clear'),choice==='R');
  }
});

test('a late positive disposition cannot pause another turn, a replaced line or an already held player',t=>{
  const {s,floor,request}=fixture(t);
  s.agentYield=true;
  s.bridge={agentFloor:true,answersFloor:true};
  const {finalYield}=floor.callbacks(s);
  request.onInputSpeech(true);
  assert.equal(finalYield('first','turn'),false);
  request.onInputSpeech(false,{recognized:true});
  floor.judge(s,'请停一下','turn');
  assert.equal(finalYield('first','previous'),false);
  assert.equal(finalYield('other','turn'),false);
  s.playback.pausedOnDevice=()=>true;
  assert.equal(finalYield('first','turn'),false);
  s.playback.pausedOnDevice=()=>false;
  assert.equal(finalYield('first','turn'),true);
  request.onFloorAnswer(false);
  assert.equal(finalYield('first','turn'),false);
});

test('a provisional hold can still become a reply, a stop, or an exact resume on final review',async t=>{
  for(const [text,choice] of [['这一步为什么','R'],['先停一下','L'],['小李先停一下','K']]){
    let decisions=0;
    const {s,events,heard}=await ultra(t,async function*({maxTokens}){
      yield {type:'text',text:maxTokens?(++decisions===1?'L':choice):'因为声音会反射。'};
    },undefined,true,undefined,true);
    s.bridge.partial(text);
    await flush();
    assert.equal(events.filter(e=>e.type==='input.speech.yield').length,1);
    s.playback.pausedOnDevice=()=>true;
    s.bridge.utteranceEnded(text);
    await flush();
    assert.equal(decisions,2);
    assert.equal(events.filter(e=>e.type==='input.speech.yield').length,1);
    assert.equal(events.some(e=>e.type==='input.speech.ignored' && e.preservedResponseId==='first'),choice==='K');
    assert.equal(events.some(e=>e.type==='audio.clear'),choice!=='K');
    assert.equal(heard.includes('audio'),choice==='R');
    assert.equal(Boolean(s.bridge.mergeNext),choice==='L');
  }
});

test('an old background judgment cannot block or release the next spoken interruption',async t=>{
  for (const follow of ['L','K']) {
    const slow=Promise.withResolvers();
    let reads=0,paused=false;
    const {s,events,request}=await ultra(t,async function*({maxTokens}){
      yield {type:'text',text:maxTokens?(++reads===1?await slow.promise:follow):'好。'};
    },undefined,true,undefined,true);
    const b=s.bridge;
    s.playback.pausedOnDevice=()=>paused;
    b.utteranceEnded('广告之后马上回来',{start:100,end:600});
    await flush();
    assert.equal(s.floor.state,'judging');
    assert.equal(request.previewYield('first',true),false);
    b.finalEnd=600;
    b.offerPreview({id:'first',start:800,end:1520,kind:'stop'});
    assert.deepEqual(events.at(-1),{type:'input.speech.yield',responseId:'first',acoustic:true,awaitingOnset:true});
    paused=true;
    assert.equal(request.resumePlaying('first'),false);
    slow.resolve('B');
    await flush();
    assert.equal(events.find(e=>e.type==='input.speech.ignored')?.prior,true);
    assert(!events.some(e=>e.type==='audio.clear'||e.paused===false));
    b.finalEnd=1840;
    b.utteranceEnded(follow==='L'?'等我一下':'前方到站',{start:810,end:1840});
    await flush();
    assert.equal(b.acousticCue,null);
    assert.equal(events.some(e=>e.type==='audio.clear'),follow==='L');
    assert.equal(events.some(e=>e.type==='input.speech.ignored'&&!e.prior),follow==='K');
  }
});

async function echoOnPause(t,{voice=true,confirmed=true,age=860,finalEnd=940,partial=false,choice='K'}={}) {
  const {s,events,request}=await ultra(t,async function*({maxTokens}){
    yield {type:'text',text:maxTokens?choice:'一段新回答。'};
  },undefined,true,undefined,true);
  const b=s.bridge;
  b.asr.contextualListening=true;
  b.request.isPlaybackEcho=text=>text==='旧音频';
  b.evidence=createSpeechEvidence({sampleRate:16000,harmonics:true});
  b.evidence.push(voice?pcm(vowel(1.2,-24,165)):Buffer.alloc(1200*32));
  let now=500;
  b.now=()=>now;
  if (partial) request.onInputSpeech(true);
  b.offerPreview({id:'first',start:600,end:1200,kind:'stop'});
  s.playback.pausedOnDevice=()=>confirmed;
  now+=age;
  b.evidence.push(Buffer.alloc(age*32));
  b.finalEnd=finalEnd;
  b.utteranceEnded('旧音频',{start:0,end:finalEnd});
  await flush();
  assert(!b.acousticCue);
  assert(!events.some(e=>e.type==='audio.clear'));
  return {s,b,events};
}

test('an echo ending inside the onset cannot reopen the speaker over the next item',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const choice of ['L','K','R']) {
    const {s,b,events}=await echoOnPause(t,{partial:choice!=='K',choice});
    assert(events.find(e=>e.type==='input.speech.stopped').prior);
    assert.equal(s.yieldWait.echoTail,true);
    t.mock.timers.tick(600);
    assert(!events.some(e=>e.type==='input.speech.ignored'||e.paused===false));
    b.finalEnd=1290;
    b.utteranceEnded('另一句话',{start:940,end:1290});
    await flush();
    // A kept turn can both release the cursor and report an ignored
    // transcript. Neither event may be caused by the old expiry.
    const releases=()=>events.filter(e=>e.type==='input.speech.ignored').length;
    const count=releases();
    assert.equal(count>0,choice==='K');
    t.mock.timers.tick(1500);
    assert.equal(releases(),count);
    assert.equal(events.filter(e=>e.type==='audio.clear').length,choice==='K'?0:1);
    assert(!events.some(e=>e.type==='input.speech.started'&&e.prior));
    assert(!s.yieldWait);
  }
});

test('no transcript after a split echo: release once at the earlier of the two deadlines',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const age of [750,2340]) {
    const {s,events}=await echoOnPause(t,{age});
    t.mock.timers.tick(Math.min(800,2500-age)-1);
    assert(!events.some(e=>e.type==='input.speech.ignored'));
    t.mock.timers.tick(1);
    assert(!s.yieldWait);
    t.mock.timers.tick(5000);
    assert.equal(events.filter(e=>e.type==='input.speech.ignored').length,1);
    assert(!events.some(e=>e.type==='audio.clear'));
  }
});

test('no extra wait for quiet, a released speaker, an expired preview, or a full-length echo',async t=>{
  for(const config of [{voice:false},{confirmed:false},{age:2520},{finalEnd:1160},{finalEnd:1340}]){
    const {s,events}=await echoOnPause(t,config);
    assert(!events.find(e=>e.type==='input.speech.stopped').prior);
    assert(!s.yieldWait);
  }
});

test('a delayed, disjoint final cannot borrow a fresh preview or keep a stale one alive',async t=>{
  const {s,events}=await ultra(t,async function*(){yield {type:'text',text:'B'};},undefined,true,undefined,true);
  const b=s.bridge;
  let at=100;
  b.now=()=>at;
  b.offerPreview({id:'first',start:1400,end:1900,kind:'stop'});
  s.playback.pausedOnDevice=()=>true;
  b.finalEnd=1200;
  b.utteranceEnded('前方到站',{start:620,end:1200});
  await flush();
  assert.equal(b.pendingAcoustic('first'),true);
  assert.equal(b.pendingAcoustic('second'),false);
  assert.equal(events.find(e=>e.type==='input.speech.started')?.prior,true);
  assert.equal(events.find(e=>e.type==='input.speech.ignored')?.prior,true);
  at+=2501;
  assert.equal(b.pendingAcoustic('first'),false);
  b.playbackState(false);
  assert.equal(b.acousticCue,null);
});

test('an unresolved acoustic rise follows only an adjacent joined final on the same device pause',async t=>{
  for(const mode of ['held','background','keep','released','expired','new segment','ordinary','replayed']){
    const first=Promise.withResolvers(), reviews=[];
    let at=100, paused=true;
    const {s,events}=await ultra(t,async function*({messages,maxTokens}){
      if(!maxTokens) {
        assert(!JSON.stringify(messages).includes('两个声源'));
        yield {type:'text',text:'好。'};
        return;
      }
      const foreground=messages.some(m=>m.role==='system' && m.content.includes('两个声源'));
      reviews.push(foreground);
      const answer=reviews.length===1 ? await first.promise :
        mode==='keep'?'K':foreground && mode==='held'?'L':'B';
      yield {type:'text',text:answer};
    },undefined,true,undefined,true);
    const b=s.bridge;
    b.now=()=>at;
    b.offerPreview({id:'first',start:800,end:1520,kind:'stop',overBed:mode!=='ordinary'});
    s.playback.pausedOnDevice=()=>paused;
    b.utteranceEnded('先在外面',{start:780,end:1550});
    await flush();
    assert.equal(s.floor.state,'judging',mode);
    if(mode==='expired') at+=2501;
    if(mode==='released') paused=false;
    if(mode==='replayed') b.playingSince=1500;
    const start=mode==='new segment'?2200:1550;
    b.utteranceEnded('等等',{start,end:start+480});
    await flush();
    first.resolve('R');
    await flush();
    assert.deepEqual(reviews,[mode!=='ordinary',['held','background','keep'].includes(mode)],mode);
    assert.equal(events.some(e=>e.type==='audio.clear'),mode==='held',mode);
  }
});

test('a confirmed Ultra pause survives a slow verdict until the same bounded judge resolves',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  for(const mode of ['timeout','keep','cut','unconfirmed','different','corrected']) {
    const {s,floor,events}=fixture(t,{model:'ultra'});
    s.agentYield=true;
    s.bridge={answersFloor:true,agentFloor:true,floorVerdict(){}};
    const request=floor.callbacks(s);
    s.playback.pausedOnDevice=()=>mode!=='unconfirmed';
    request.onInputSpeech(true);
    request.onInputSpeech(false,{recognized:true});
    floor.judge(s,'插话','t');
    if(mode==='different') s.playback.snapshot=()=>({responseId:'next'});
    const count=kind=>events.filter(e=>e.type===kind).length;
    t.mock.timers.tick(2700);
    if(mode==='corrected') request.onFloorInputProgress();
    t.mock.timers.tick(400);
    assert.equal(count('audio.clear'),0,mode);
    assert.equal(count('input.speech.ignored'),mode==='unconfirmed'?1:0,mode);
    assert.equal(Boolean(s.yieldWait),!['unconfirmed','different'].includes(mode),mode);
    if(['keep','cut'].includes(mode)) request.onFloorAnswer(mode==='cut');
    t.mock.timers.tick(1100);
    if(mode==='corrected'){
      assert.equal(count('audio.clear'),0);
      assert.equal(count('input.speech.ignored'),0);
      t.mock.timers.tick(2600);
    }
    assert.equal(count('audio.clear'),['keep','different'].includes(mode)?0:1,mode);
    assert.equal(count('input.speech.ignored'),['unconfirmed','keep'].includes(mode)?1:0,mode);
    assert.equal(s.yieldWait,null,mode);
    floor.close(s);
  }
});

test('a device drain can identify only the completed reply on the active playback clock',t=>{
  const {s,request}=fixture(t,{model:'ultra'});
  const pos={responseId:'playing',generated:true,totalMs:2400,remainingMs:0};
  s.playback.snapshot=()=>pos;
  assert.equal(request.completedPlayout(),undefined);
  s.playing=false;
  assert.equal(request.completedPlayout(),'playing');
  for (const state of [{generated:false},{remainingMs:1500},{totalMs:0}]) {
    s.playback.snapshot=()=>({...pos,...state});
    assert.equal(request.completedPlayout(),undefined);
  }
  s.playback.snapshot=()=>null;
  assert.equal(request.completedPlayout(),undefined);
});

test('hosted Ultra can keep side speech out of the playing reply without a local judge key',t=>{
  const {s,events,request,say}=fixture(t,{model:'ultra',judge:null});
  s.agentFloor=true;
  const outcomes=[];
  s.bridge={agentFloor:true,answersFloor:true,floorVerdict:outcome=>outcomes.push(outcome)};
  assert.equal(request.scriptedPlaying(),true);
  say('这句话是跟旁边的人说的');
  assert.equal(request.onFloorAnswer(false),true);
  assert.equal(events.some(e=>e.type==='audio.clear'),false);
  assert.deepEqual(outcomes,['dropped']);
  const other=fixture(t,{model:'ultra',judge:null});
  other.s.bridge={answersFloor:true};
  assert.equal(other.request.scriptedPlaying(),false);
  other.say('普通通话');
  assert.equal(other.request.onFloorAnswer(true),false);
});
