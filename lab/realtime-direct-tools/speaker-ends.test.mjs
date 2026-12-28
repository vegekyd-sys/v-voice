import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {matchesSpeakerEnd, speakerExtent, startsOverSpeech, watchSpeakerEnds} from './speaker-ends.mjs';
import {createSpeechEvidence} from './speech-evidence.mjs';
import {UltraVoiceBridge} from './ultra-voice-provider.mjs';
import {observeRoom} from './ultra-room.mjs';

function worker(onOverlap) {
  let time = 0;
  const edges = [], failures = [], child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => child.emit('close');
  const monitor = watchSpeakerEnds({
    launch: () => child, now: () => time, onEdge: e => edges.push(e), onOverlap,
    onUnavailable: () => failures.push(time),
  });
  const ack = (at, lags = []) => child.stdout.write(JSON.stringify([at, lags])+'\n');
  const send = (at, lags) => {
    monitor.push(Buffer.alloc(80*32));
    ack(at, lags);
  };
  return {child, monitor, edges, failures, ack, send, advance(ms) { time += ms; }};
}

test('a fresh pair is neither an endpoint nor a single voice, late pairs are ignored',()=>{
  const pairs=[],w=worker(t=>pairs.push(t));
  for(let ms=80;ms<1280;ms+=80)w.send(ms);
  w.monitor.push(Buffer.alloc(160*32));
  w.child.stdout.write('[1280,[],0,true]\n');
  assert(!w.monitor.covers(1220,1280));
  w.advance(180);
  w.child.stdout.write('[1360,[],0,true]\n');
  assert.deepEqual(pairs,[1280]);
  assert.deepEqual(w.edges,[]);
  assert.deepEqual(w.failures,[]);
  w.monitor.push(Buffer.alloc(80*32));
  w.child.stdout.write('[1440,[],400,true]\n');
  assert.equal(w.failures.length,1);
});

test('an acoustic worker handles arbitrary PCM and pipe boundaries, without a transcript', () => {
  const {child, monitor, edges, failures, send} = worker();
  for (let ms=80; ms<1600; ms+=80) send(ms);
  monitor.push(Buffer.alloc(32*57));
  monitor.push(Buffer.alloc(32*103));
  child.stdout.write('[1600,');
  child.stdout.write('[480]]\n[1680,[]]\n');
  assert.deepEqual(edges,[{at:1600,stop:1120}]);
  monitor.close();
  monitor.close();
  child.stdout.write('invalid\n');
  assert.deepEqual(failures,[]);
});

test('do not act on behind-schedule segmentation, in either wall time or microphone time', () => {
  const {monitor, edges, failures, send, ack, advance} = worker();
  for (let ms=80; ms<1600; ms+=80) send(ms);
  monitor.push(Buffer.alloc(32*80));
  advance(180);
  ack(1600,[480]);
  monitor.push(Buffer.alloc(32*240));
  ack(1680,[480]);
  ack(1760);
  ack(1840,[560]);
  assert.deepEqual(edges,[{at:1840,stop:1280}]);
  assert.deepEqual(failures,[]);
  monitor.close();
});

test('an anonymous continuous voice has to cover the split on the current microphone clock', () => {
  const w = worker();
  for (let at=80;at<1600;at+=80) w.send(at);
  w.monitor.push(Buffer.alloc(80*32));
  w.child.stdout.write('[1600,[],1300]\n');
  assert(w.monitor.covers(320,1600));
  assert(!w.monitor.covers(290,1600));
  assert(!w.monitor.covers(320,1500));
  assert(!w.monitor.covers(320,1760));
  w.advance(160);
  assert(!w.monitor.covers(320,1600));
  w.send(1680);
  assert(!w.monitor.covers(320,1680));
  w.monitor.push(Buffer.alloc(80*32));
  w.child.stdout.write('[1760,[],2000]\n');
  assert.equal(w.failures.length,1);
  assert(!w.monitor.covers(320,1760));
});

test('a broken, blocked or malformed worker disables only this optional observation, once', () => {
  for (const fault of [
    ({child})=>child.emit('error', Error('spawn')),
    ({child})=>child.stdin.emit('error', Error('pipe')),
    ({child})=>child.emit('close',1),
    ({child})=>child.stdout.write('x'.repeat(129)),
    ({monitor})=>monitor.push(Buffer.alloc(32*2080)),
    ({ack})=>ack(80),
    ({send})=>send(16000),
    ({send})=>send(80,['invalid']),
  ]) {
    const w=worker();
    fault(w);
    w.child.emit('close');
    w.send(80);
    assert.equal(w.failures.length,1);
    assert.equal(w.edges.length,0);
  }
});

test('only a recent timed word near the observed stop can end an unfinished ASR span', () => {
  const edge={at:3600,stop:2900};
  const agrees=end_time=>matchesSpeakerEnd(edge,{end_time:3550,words:[{end_time}]});
  assert(agrees(2700));
  assert(!agrees(2100));
  assert(!agrees(3390));
  assert(!agrees(undefined));
  assert(!matchesSpeakerEnd(edge,{end_time:2900}));
});

test('only bounded anonymous overlap intervals can accompany a speaker stop',()=>{
  for (const extent of [[],[600],[600,1100,1600],[240,900],[320,940],[640,650],
    [640,'1500'],[640,6001],[640,7200],null,{},241,399,1001]) {
    assert.equal(speakerExtent(7200,extent),undefined);
  }
  const {send,monitor,edges}=worker();
  for (let ms=80; ms<2400; ms+=80) send(ms);
  send(2400,[[640,1600]]);
  assert.deepEqual(edges,[{at:2400,stop:1760,onset:800}]);
  assert.deepEqual(speakerExtent(2400,320),{at:2400,stop:2080,gap:true});
  assert.deepEqual(speakerExtent(2400,240),{at:2400,stop:2160,gap:true,brief:true});
  assert.equal(speakerExtent(240,240),undefined);
  monitor.close();
});

function speech(ms,amplitude=5000) {
  const buf=Buffer.alloc(ms*32);
  for (let i=0; i<buf.length/2; i++)
    buf.writeInt16LE(Math.round(amplitude*Math.sin(i*2*Math.PI*240/16000)),i*2);
  return buf;
}

async function bridge(t, {endWindowMs=400, silent=false, unavailable=false, covers,speakerTurns=false,focused=false}={}) {
  const streams=[], uploads=[], local=[], logs=[], actions=[], transcripts=[], gaps=[];
  let receiver;
  const b=new UltraVoiceBridge({
    instructions:'',tools:[],inputSampleRate:16000,onDiagnostic:e=>logs.push(e),
    onTranscript:e=>transcripts.push(e),onToolCall:e=>actions.push(e),
  },{
    endWindowMs, speculateMs:0,
    createAsr(options) {
      streams.push(options);
      return {speakerTurns,connect:async()=>{},append(x,extra){
        uploads.push(x);
        if (extra?.pauseMs) gaps.push(extra.pauseMs);
      },close(){}};
    },
    room:()=>({push:x=>local.push(x),overlaps:()=>[],close(){},
      watchActivity:()=>({isolating:()=>focused,frame:pcm=>pcm,drain:()=>Buffer.alloc(0),
        relation(){},current(){},ended(){return false;},close(){}}),
      watchEnds(cb) {
        if (unavailable) throw Error('unavailable');
        receiver=cb;
        return {push(){},close(){},covers,beforeUpload(evidence){
          const at=evidence.at()-20;
          if (startsOverSpeech(evidence,at)) cb.onEdge({at,stop:at,rise:true});
        }};
      }}),
    chat:async function* () { yield {type:'text',text:'收到。'}; },
    speak:async()=>{},
  });
  await b.connect();
  t.after(()=>b.close());
  const input=silent ? Buffer.alloc(2400*32) : speech(2400);
  for (let i=0; i<input.length; i+=640) b.sendAudio(input.subarray(i,i+640));
  const receive = data=>streams[0].onResult({body:{result:{utterances:[data]}}});
  const draft={start_time:300,end_time:2200,definite:false,text:'到这儿',
    words:[{text:'儿',start_time:1400,end_time:1600}],additions:{source:'stream'}};
  receive(draft);
  return {b, streams, uploads, local, input, logs, actions, transcripts, receive, gaps, draft,
    packet:utterances=>streams[0].onResult({body:{result:{utterances}}}),
    lose:()=>receiver.onUnavailable(),
    signal:(at=2400,stop=1640)=>receiver?.onEdge({at,stop}),
    brief:at=>receiver?.onEdge(speakerExtent(at,240)),
    gap:at=>receiver?.onEdge(speakerExtent(at,320))};
}

test('wordless LiveTranslate drafts can use a sustained measured speaker stop without committing text or tools',async t=>{
  for (const speakerTurns of [false,true]) {
    const {b,draft,receive,signal,gaps,actions,transcripts}=await bridge(t,{speakerTurns});
    const preview={...draft,words:undefined,end_time:2400,text:'en cours'};
    receive(preview);
    signal(2400,1880);
    assert.deepEqual(gaps,[]);
    signal(2400,1680);
    signal(2400,1680);
    assert.deepEqual(gaps,speakerTurns?[1280]:[]);
    assert.deepEqual(actions,[]);
    assert.deepEqual(transcripts,[]);
    b.close();
  }
});

function splitPhrase() {
  const span=(code,start,end,last,text)=>({
    start_time:start, end_time:end, text, definite:code!==null,
    additions:code===null?{source:'stream'}:{source:'two_pass',speaker_id:code},
    words:[{text,start_time:Math.max(start,last-360),end_time:last}],
  });
  const prefix=[span('2',100,800,780,'旁声。'),span('1',800,2800,2340,'我想看看')];
  const suffix=span(null,2800,3520,3440,'今天');
  const complete=span('1',2800,4520,4300,'今天的照片。');
  return {prefix,suffix,complete};
}

test('a delayed multi-speaker split inside one continuous voice carries through the genuine ASR final once',async t=>{
  for (const samePacket of [true,false]) {
    const {prefix,suffix,complete}=splitPhrase();
    const r=await bridge(t,{covers:(from,at)=>from<2340 && at===3800});
    r.b.sendAudio(speech(1400));
    r.packet(samePacket?[...prefix,suffix]:prefix);
    assert.equal(r.transcripts.length,0);
    r.packet([...prefix,suffix]);
    assert.equal(r.b.history.length+r.actions.length,0);
    r.b.sendAudio(speech(1500));
    const last=samePacket?[...prefix,complete]:[complete];
    r.packet(last);
    r.packet([...prefix,complete]);
    assert.equal(r.transcripts.length,1);
    assert.equal(r.b.history[0].content,'旁声。我想看看今天的照片。');
    assert.equal(r.b.finalEnd,4520);
    assert.equal(r.gaps.length,0);
  }
});

test('another voice, an ordinary quiet final and a custom VAD never wait for the next packet',async t=>{
  const {prefix,suffix}=splitPhrase();
  for (const cfg of [{covers:()=>false},{silent:true},{endWindowMs:800},{single:true},{unavailable:true}]) {
    const r=await bridge(t,{covers:()=>true,...cfg});
    r.b.sendAudio(cfg.silent?Buffer.alloc(1400*32):speech(1400));
    r.packet([...(cfg.single?prefix.slice(1):prefix),suffix]);
    assert.equal(r.transcripts.length,1);
    assert.equal(r.b.finalEnd,2800);
  }
});

test('use the end of the word for continuity but never wait for a new, unrelated voice or untimed text',async t=>{
  for (const condition of ['voice','untimed','late','short','matched']) {
    const {prefix,suffix}=splitPhrase();
    const r=await bridge(t,{covers:()=>true});
    // The recognizer attached 460 ms of non-word time to the last span.
    r.b.sendAudio(speech(condition==='short'?760:1020));
    if (condition==='voice') suffix.speaker_id=2;
    if (condition==='untimed') suffix.words=[];
    if (condition==='late') suffix.start_time+=300;
    r.packet([...prefix,suffix]);
    assert.equal(r.transcripts.length,condition==='matched'?0:1,condition);
    r.b.close();
  }
});

test('a changed multi-speaker final supersedes all pending words and their deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {prefix,suffix}=splitPhrase();
  const r=await bridge(t,{covers:()=>true});
  r.b.sendAudio(speech(1400));
  r.packet([...prefix,suffix]);
  const corrected={...prefix[1],text:'我去看看。'};
  r.packet([prefix[0],corrected]);
  assert.equal(r.b.history[0].content,'旁声。我去看看。');
  t.mock.timers.tick(4000);
  assert.equal(r.transcripts.length,1);
  r.b.close();
});

test('a long packet may include a past reply, but playback near the split still prevents joining',async t=>{
  for(const prior of [true,false]) {
    const r=await bridge(t,{covers:()=>true});
    const {prefix,suffix,complete}=splitPhrase();
    for (const u of [prefix[1],suffix,complete]) {
      u.end_time+=3000;
      if(u!==prefix[1]) u.start_time+=3000;
      for(const word of u.words){word.start_time+=3000;word.end_time+=3000;}
    }
    if(prior)r.b.room.playbackStarted('older-reply');
    r.b.sendAudio(speech(4400));
    if(!prior)r.b.room.playbackStarted('current-reply');
    r.packet([...prefix,suffix]);
    assert.equal(r.transcripts.length,prior?0:1);
    if(prior){
      r.packet([...prefix,complete]);
      assert.equal(r.b.history[0].content,'旁声。我想看看今天的照片。');
    }
    r.b.close();
  }
});

test('duplicate partials never move the deadline for a final and may not become confirmed on timeout',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {prefix,suffix}=splitPhrase();
  const r=await bridge(t,{covers:()=>true});
  r.b.sendAudio(speech(1400));
  r.packet(prefix);
  t.mock.timers.tick(240);
  r.packet([suffix]);
  for(let i=0;i<3;i++){
    t.mock.timers.tick(1000);
    r.packet([...prefix,suffix]);
    assert.equal(r.transcripts.length,0);
  }
  t.mock.timers.tick(200);
  assert.equal(r.transcripts.length,1);
  assert.equal(r.b.history[0].content,'旁声。我想看看');
  r.b.close();
});

test('an unconfirmed continuation releases only committed words and cannot outlive the call',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const why of ['no-draft','stalled','lost-worker','reset','close']) {
    const {prefix,suffix}=splitPhrase();
    const r=await bridge(t,{covers:()=>true});
    r.b.sendAudio(speech(1400));
    r.packet(why==='no-draft'?prefix:[...prefix,suffix]);
    assert.equal(r.transcripts.length,0);
    if (why==='lost-worker') r.lose();
    if (why==='reset') r.b.room.reset();
    if (why==='close') r.b.close();
    t.mock.timers.tick(why==='no-draft'?320:4000);
    const discard=['reset','close'].includes(why);
    assert.equal(r.transcripts.length,discard?0:1,why);
    if (!discard) assert.equal(r.b.history[0].content,'旁声。我想看看');
    assert.equal(r.actions.length,0);
    r.b.close();
  }
});

test('a later word in ongoing speech cannot confirm a previous speaker end',async t=>{
  const r=await bridge(t);
  const word={text:'儿',start_time:1680,end_time:1860};
  r.receive({...r.draft,end_time:2300,words:[word]});
  r.signal(2400,1640);
  r.signal(2400,1680);
  assert.deepEqual(r.gaps,[]);
  assert.deepEqual(Buffer.concat(r.uploads),r.input);
  r.signal(2400,1820);
  assert.deepEqual(r.gaps,[640]);
  assert.equal(r.transcripts.length+r.actions.length,0);
  assert(matchesSpeakerEnd({at:2400,stop:1640,gap:true},{words:[word]}));
});

test('one ASR, one timing hint, zero words or actions until the real final',async t=>{
  const r=await bridge(t);
  assert.equal(r.streams.length,1);
  assert.equal(r.streams[0].packetMs,undefined);
  assert.equal(r.streams[0].speakerInfo,true);
  assert.equal(r.streams[0].endWindowMs,400);
  r.signal(2200);
  r.signal(2500);
  r.signal(2400,980);
  assert.deepEqual(Buffer.concat(r.uploads),r.input);
  r.signal();
  r.signal();
  assert.deepEqual(r.logs.filter(e=>e.via==='speaker-end'),[
    {stage:'ultra-room',kind:'endpoint',via:'speaker-end',basis:'word',ms:760},
  ]);
  assert.equal(r.transcripts.length+r.actions.length,0);
  assert.equal(r.b.history.length,0);
  const next=speech(600);
  r.b.sendAudio(next);
  assert.deepEqual(Buffer.concat(r.local),Buffer.concat([r.input,next]));
  assert.deepEqual(Buffer.concat(r.uploads),Buffer.concat([r.input,Buffer.alloc(640*32),next]));
  r.receive({definite:true,start_time:300,end_time:3000,text:'到这儿来。'});
  assert.equal(r.b.finalEnd,2400);
  assert.equal(r.b.history[0].content,'到这儿来。');
  assert.equal(r.transcripts.length,1);
  r.signal(3000,2380);
  assert.equal(r.logs.filter(e=>e.via==='speaker-end').length,1);
});

test('leaves configured endpointing, quiet audio, handovers and unavailable workers alone',async t=>{
  for (const opt of [{endWindowMs:800},{silent:true},{reset:true},{close:true},{unavailable:true}]) {
    const r=await bridge(t,opt);
    if (opt.reset) r.b.room.reset();
    if (opt.close) r.b.close();
    r.signal();
    assert.deepEqual(Buffer.concat(r.uploads),r.input);
    assert.equal(r.logs.some(e=>e.kind==='end-unavailable'),!!opt.unavailable);
    assert(!r.logs.some(e=>e.kind==='bypass'));
  }
});

test('a missed pause in an open ASR segment re-arms only for subsequent speech',async t=>{
  const r=await bridge(t);
  r.signal();
  r.b.sendAudio(speech(2400));
  const word={text:'儿',start_time:2400+640,end_time:4000+640};
  r.receive({...r.draft,words:[word],end_time:4300+640});
  r.signal(4800,4010);
  assert.deepEqual(r.gaps,[640]); // the same word still straddles the first pause
  r.receive({...r.draft,words:[{...word,start_time:3800+640}],end_time:4500+640});
  r.signal(4800,4010);
  r.signal(4800,4010);
  assert.deepEqual(r.gaps,[640,640]);
  assert.equal(r.transcripts.length+r.actions.length,0);
  // This delayed final precedes the second insertion; only the first
  // pause is included in its timestamp.
  r.receive({...r.draft,definite:true,end_time:4640+640});
  assert.equal(r.b.finalEnd,4640);
  assert.equal(r.transcripts.length,1);
});

test('a shorter pause advances only the recognizer clock and never confirms a draft',async t=>{
  const r=await bridge(t);
  r.receive({...r.draft,end_time:2260,words:[{text:'儿',start_time:1880,end_time:2210}]});
  r.gap(2400);
  assert.deepEqual(r.gaps,[320]);
  assert.equal(r.b.history.length,0);
  assert.deepEqual(Buffer.concat(r.local),r.input);
  r.b.sendAudio(speech(400));
  r.receive({...r.draft,definite:true,end_time:2740+320});
  assert.equal(r.b.finalEnd,2740);
});

test('a brief pause requires two recently accepted ASR speakers and a pending timed word',async t=>{
  for (const mode of ['split','separate','zero','same','quiet','draftless','untimed','old','reset','short','stale']) {
    const r=await bridge(t);
    const {prefix}=splitPhrase();
    if (mode!=='quiet') {
      if (mode==='same') prefix[0].additions.speaker_id='1';
      if (mode==='zero') prefix[0].additions.speaker_id='0';
      r.b.sendAudio(speech(600));
      if (mode==='separate') prefix.forEach(r.receive);
      else r.packet(prefix);
    }
    if (mode==='reset') r.b.room.reset();
    if (mode==='old') r.b.sendAudio(Buffer.alloc(12000*32));
    const now=mode==='old'?17400:5400;
    r.b.sendAudio(speech(mode==='quiet'?3000:2400));
    const draft={...r.draft,start_time:now-(mode==='short'?1300:2250),end_time:now-200,
      words:mode==='untimed'?[]:[{text:'儿',start_time:now-680,end_time:now-400}]};
    if (mode!=='draftless') r.receive(draft);
    const count=r.transcripts.length;
    r.brief(mode==='stale'?now-160:now);
    r.brief(mode==='stale'?now-160:now);
    assert.deepEqual(r.gaps,['split','separate'].includes(mode)?[320]:[],mode);
    assert.equal(r.logs.filter(e=>e.basis==='exchange').length,r.gaps.length,mode);
    assert.equal(r.transcripts.length,count,mode);
    assert.equal(r.actions.length,0,mode);
    assert.equal(r.streams.length,1,mode);
  }
});

test('an incoming voice is measured against disjoint background windows before upload',()=>{
  const w=worker(), evidence=createSpeechEvidence();
  for(let at=80;at<=2560;at+=80) w.send(at);
  const sound=Buffer.concat([speech(2540,400),speech(40)]);
  evidence.push(sound);
  w.monitor.beforeUpload(evidence);
  assert.deepEqual(w.edges,[{at:2560,stop:2560,rise:true}]);
  w.advance(200);
  w.monitor.beforeUpload(evidence);
  assert.equal(w.edges.length,1);
  w.monitor.close();
  assert(!startsOverSpeech(evidence,2540));
  for(const prior of [Buffer.alloc(2560*32),speech(2560),Buffer.concat([speech(2400),speech(160,400)])]){
    const quiet=createSpeechEvidence();
    quiet.push(Buffer.concat([prior,speech(20)]));
    assert(!startsOverSpeech(quiet,2560));
  }
});

test('an onset can flush undrafted speech before the new frame with no change to audio or permissions',async t=>{
  for (const mode of ['valid','one','unknown','active','silent','level','reset','lost','disabled','short','held']) {
    const r=await bridge(t,mode==='disabled'?{endWindowMs:800}:{});
    const {prefix}=splitPhrase();
    r.b.sendAudio(speech(600));
    if (mode==='one') prefix[0].additions.speaker_id='1';
    if (mode==='unknown') prefix[0].additions.speaker_id='0';
    r.packet(prefix);
    const prior=mode==='silent'?Buffer.alloc(2600*32):speech(mode==='short'?1200:2600,mode==='level'?5000:400);
    r.b.sendAudio(prior);
    if (mode==='active') r.receive({...r.draft,start_time:3050,end_time:5300});
    if (mode==='reset') r.b.room.reset();
    if (mode==='held') r.b.held=true;
    if (mode==='lost') r.lose();
    const count=r.transcripts.length, mark=r.uploads.length;
    const next=speech(20);
    r.b.sendAudio(next);
    assert.deepEqual(r.gaps,mode==='valid'?[640]:[],mode);
    assert.deepEqual(r.uploads.slice(mark),mode==='valid'?[Buffer.alloc(640*32),next]:[next],mode);
    if(mode!=='held') assert.deepEqual(r.local.at(-1),next,mode);
    assert.equal(r.transcripts.length,count,mode);
    assert.equal(r.actions.length,0,mode);
    assert.equal(r.streams.length,1,mode);
    if(mode==='valid'){
      r.b.sendAudio(speech(20));
      assert.deepEqual(r.gaps,[640]);
      assert.deepEqual(r.logs.filter(e=>e.basis==='onset'),[
        {stage:'ultra-room',kind:'endpoint',via:'speaker-end',basis:'onset',ms:0}]);
      r.b.sendAudio(speech(700));
      r.receive({start_time:5600+640,end_time:6300+640,text:'下一位。',definite:true,additions:{speaker_id:'1'}});
      assert.equal(r.b.finalEnd,6300);
    }
  }
});

test('a rise in the raw mix cannot split a new word when ASR hears separated audio',async t=>{
  for(const focused of [false,true]){
    const r=await bridge(t,{speakerTurns:true,focused});
    r.b.sendAudio(speech(600));
    r.packet(splitPhrase().prefix);
    r.b.sendAudio(speech(2600,400));
    const next=speech(20);
    r.b.sendAudio(next);
    assert.deepEqual(r.gaps,focused ? []:[1280]);
    assert.deepEqual(r.uploads.at(-1),next);
    assert.equal(r.streams.length,1);
  }
});

test('brief gaps do not bypass the minimum interval or borrow the last utterance',async t=>{
  const r=await bridge(t);
  r.b.sendAudio(speech(700));
  r.packet(splitPhrase().prefix);
  r.b.sendAudio(speech(2400));
  r.receive({...r.draft,start_time:2800,end_time:5300,words:[{text:'儿',start_time:4830,end_time:5100}]});
  r.signal(5500,5110);
  assert.deepEqual(r.gaps,[640]);
  r.receive({definite:true,start_time:2800,end_time:5350,text:'第一段。',additions:{speaker_id:'1'}});
  r.b.sendAudio(speech(1800));
  r.receive({...r.draft,start_time:5990,end_time:7650,words:[{text:'儿',start_time:7210,end_time:7480}]});
  r.brief(7300);
  assert.deepEqual(r.gaps,[640]);
  r.b.sendAudio(speech(1400));
  r.brief(8700);
  assert.deepEqual(r.gaps,[640]); // no current word near the pause
});

test('a real gap after overlap can finish an unreported interval without inventing a turn',async t=>{
  const r=await bridge(t);
  r.receive({definite:true,start_time:300,end_time:2200,text:'第一段。'});
  r.gap(2400); // pre-dates the latest final
  assert.deepEqual(r.gaps,[]);
  r.b.sendAudio(speech(1200));
  r.gap(3600);
  r.gap(3600);
  assert.deepEqual(r.gaps,[320]);
  assert.equal(r.transcripts.length,1);
  assert.equal(r.b.history.filter(x=>x.role==='user').length,1);
  r.b.sendAudio(Buffer.alloc(1600*32));
  r.gap(5200);
  assert.deepEqual(r.gaps,[320]);
  assert.deepEqual(r.actions,[]);
});

test('a delayed first final cannot strand a second voice that ASR never drafted',async t=>{
  const r=await bridge(t);
  r.b.sendAudio(speech(1500));
  r.receive({definite:true,start_time:300,end_time:2200,text:'第一段。'});
  r.signal(3900,2500); // too little new microphone time
  r.signal(3900,3500); // a brief dip
  assert.deepEqual(r.gaps,[]);
  r.b.sendAudio(speech(900));
  r.signal(4800,4080);
  r.signal(4800,4080);
  assert.deepEqual(r.gaps,[640]);
  assert.equal(r.transcripts.length,1);
  assert.deepEqual(r.actions,[]);
  r.receive({definite:true,start_time:2200,end_time:4010,text:'第二段。'});
  assert.equal(r.b.finalEnd,4010);
  // This bridge joins consecutive caller spans until V has spoken.
  assert.deepEqual(r.b.history.filter(x=>x.role==='user').map(x=>x.content),['第一段。第二段。']);
  r.b.sendAudio(Buffer.alloc(3200*32));
  r.signal(8000,7220);
  assert.deepEqual(r.gaps,[640]);
});

test('an unmatched ASR draft is not an unreported interval',async t=>{
  const r=await bridge(t);
  r.receive({definite:true,start_time:300,end_time:2200,text:'第一段。'});
  r.b.sendAudio(speech(2300));
  r.receive({...r.draft,start_time:2200,end_time:4600,words:[{text:'儿',end_time:4500}]});
  r.signal(4700,3880);
  assert.deepEqual(r.gaps,[]);
});

test('a gap just after a successful flush cannot start a second flush between utterances',async t=>{
  const r=await bridge(t);
  r.signal();
  r.receive({definite:true,start_time:300,end_time:3040,text:'先说第一段。'});
  assert.equal(r.b.finalEnd,2400);
  r.b.sendAudio(speech(1440));
  r.gap(3840);
  assert.deepEqual(r.gaps,[640]);
  assert.equal(r.transcripts.length,1);
  // No draft arrived and the next pause is independent of the request.
  r.b.sendAudio(speech(640));
  r.gap(4480);
  assert.deepEqual(r.gaps,[640,320]);
  assert.equal(r.transcripts.length,1);
  assert.deepEqual(r.actions,[]);
});

test('a second utterance with its own ASR draft still gets its own short gap',async t=>{
  const r=await bridge(t);
  r.signal();
  r.receive({definite:true,start_time:300,end_time:3040,text:'先说第一段。'});
  r.b.sendAudio(speech(1440));
  r.receive({...r.draft,start_time:3040,end_time:4240,
    words:[{text:'儿',start_time:3810,end_time:4050}]});
  r.gap(3840);
  assert.deepEqual(r.gaps,[640,320]);
  assert.equal(r.transcripts.length,1);
  assert.deepEqual(r.actions,[]);
});

test('a new voiced interval can end before the previous speaker’s refractory period',async t=>{
  const r=await bridge(t);
  r.signal();
  r.b.sendAudio(speech(600));
  r.gap(3000);
  assert.deepEqual(r.gaps,[640]);
  r.b.sendAudio(speech(520));
  r.gap(3520);
  assert.deepEqual(r.gaps,[640,320]);
  r.b.room.reset();
  r.b.sendAudio(speech(400));
  r.gap(3920);
  assert.deepEqual(r.gaps,[640,320]);
  assert.equal(r.transcripts.length+r.actions.length,0);
});

test('a 106 + 206 frame catch-up burst falls back without starving audio and recovers on the mic clock',()=>{
  let time=0, frames=0;
  const children=[], logs=[], pauses=[];
  const room=observeRoom({
    now:()=>time,report:e=>logs.push(e.kind),
    pauseAsr:(at,stop)=>{pauses.push([at,stop]);return true;},
    tracker:{push(){frames++;},close(){},watchEnds(options){
      const child=new EventEmitter();
      child.stdin=new PassThrough();child.stdout=new PassThrough();
      child.kill=()=>child.emit('close');
      children.push(child);
      return watchSpeakerEnds({...options,launch:()=>child,now:()=>time});
    }},
  });
  const send=(count,ms)=>{
    const start=time;
    for(let i=1;i<=count;i++){
      time=start+i*ms/count;
      room.push(Buffer.alloc(640));
    }
  };
  send(106,120);
  send(206,580);
  assert.deepEqual(logs,['ready','end-unavailable']);
  assert.equal(children.length,1);
  send(30,600);
  assert.equal(children.length,2);
  assert(!logs.includes('end-recovered'),'a spawn is not proof of recovery');
  children[0].stdout.write('[80,[]]\n');
  children[0].emit('error',Error('late failure'));
  const live=children[1];
  let read=0;
  const acknowledge=()=>{
    while(live.stdin.readableLength>=80*32){
      live.stdin.read(80*32);
      read+=80;
      live.stdout.write(JSON.stringify([read,read===1200?[320]:[]])+'\n');
    }
  };
  acknowledge();
  for(let i=0;i<60 && read<1200;i++){send(1,20);acknowledge();}
  assert.deepEqual(logs,['ready','end-unavailable','end-recovered','endpoint']);
  assert.deepEqual(pauses,[[frames*20,frames*20-320]]);
  assert.equal(frames,392); // 312 burst frames + 20 during fallback + 60 observed.
  room.close();
  send(100,2000);
  assert.equal(children.length,2);
  assert(!logs.includes('bypass'));
});

test('a restarted observer reports absolute onset, stop, coverage and rise without claiming pre-restart speech',()=>{
  const child=new EventEmitter(), edges=[];
  child.stdin=new PassThrough();child.stdout=new PassThrough();child.kill=()=>{};
  const base=7540;
  const monitor=watchSpeakerEnds({offsetMs:base,launch:()=>child,now:()=>0,onEdge:e=>edges.push(e),onUnavailable:assert.fail});
  for(let at=80;at<=2480;at+=80){
    monitor.push(Buffer.alloc(80*32));
    child.stdout.write(JSON.stringify([at,at===2480?[[480,1080]]:[],at])+'\n');
  }
  assert(!monitor.covers(base-20,base+2480));
  assert(monitor.covers(base,base+2480));
  monitor.beforeUpload({at:()=>base+2500,between:(a,b)=>({voice:true,voicedMs:b-a,peakDb:a===base+2480?-5:-20})});
  assert.deepEqual(edges,[{at:base+2480,stop:base+2000,onset:base+1400},{at:base+2480,stop:base+2480,rise:true}]);
  monitor.close();
});

test('a broken optional observer retries with backoff only on input and never revives a closed call',()=>{
  let time=0, attempts=0, frames=0;
  const room=observeRoom({now:()=>time,pauseAsr(){},tracker:{
    watchEnds(){attempts++;throw Error('unavailable');},
    push(){frames++;},close(){},
  }});
  const send=at=>{time=at;room.push(Buffer.alloc(640));};
  send(990);send(1000);send(2500);send(2999);
  assert.equal(attempts,2);
  send(3000);
  assert.equal(attempts,3);
  assert.equal(frames,5);
  room.close();
  send(60000);
  assert.equal(attempts,3);
});
