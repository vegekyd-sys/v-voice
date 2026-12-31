import test from 'node:test';
import assert from 'node:assert/strict';
import {alignmentFor,withTiming} from './ultra-timing82.mjs';
import {recognitionClock,roomAnchor,observeRoom} from '../../lab/realtime-direct-tools/ultra-room.mjs';

const span=(tokens,t=100)=>tokens.map((text,i)=>({text,start_time:t+150*i,end_time:t+150*(i+1)}));
const words=span(['我','想','看','书']);
const row={text:'我想看书。',start_time:100,end_time:800,definite:true};
const hint={from:0,to:4,start_time:100,end_time:700,lastStart:550,tokens:4,chars:4,total:4,tail:true};
const packet=r=>({body:{result:{utterances:[r]}}});

test('unique exact endpoints in either stream; precise offsets never point to a repeated first word',()=>{
  assert.deepEqual(alignmentFor(row,[words]),hint);
  assert.deepEqual(alignmentFor({...row,text:'今天我想看书。'},[words]),{...hint,from:2,to:6,total:6});
  assert.equal(alignmentFor({...row,text:'我呀我想看书。'},[words]).from,2);
  assert.deepEqual(alignmentFor({...row,end_time:1100},[[...words,...span(['等等'],700)]]),hint);
  const mid=alignmentFor({...row,text:'我想看书了吗'},[words]);
  assert.deepEqual(mid,{...hint,tail:false,total:6});
  assert.equal(alignmentFor({...row,text:'我 想看，书。'},[words]).to,6);
  for(const text of ['听音乐','我想看画','我想看书我想看书。','je voudrais lire'])
    assert.equal(alignmentFor({...row,text},[words]),undefined);
  for(const change of [{start_time:500},{end_time:500},{words},{text:3},{start_time:-1}])
    assert.equal(alignmentFor({...row,...change},[words]),undefined);
  for (const spans of [[words,words], [words.slice(0,2),words.slice(2)],
      [[words[0],null,...words.slice(1)]], [[words[0],{...words[1],end_time:100},...words.slice(2)]]])
    assert.equal(alignmentFor(row,spans),undefined);
  const en=span(['we','like','art']);
  assert.ok(alignmentFor({...row,text:'we like art!'},[en]));
  assert.equal(alignmentFor({...row,text:'we like artists'},[en]),undefined);
  assert.equal(alignmentFor({...row,text:'awe like art'},[en]),undefined);
  assert.equal(alignmentFor({...row,text:'01234'},[span(['1','2','34'])]),undefined);
});

function fixture({late=false,broken=false}={}) {
  const f={delivered:[],left:[],right:[],closed:0,stats:{}};
  f.api=withTiming({options:{onResult:e=>f.delivered.push(e.body.result.utterances[0])},stats:f.stats,
    primary:opts=>{f.main=opts;return {async connect(){},append:x=>f.left.push(x),discardInput(){},close(){}};},
    secondary:opts=>{f.side=opts;return {async connect(){
      if(late)await new Promise(r=>{f.ready=r;});
      if(broken)throw Error('offline');
    },append:x=>f.right.push(x),close(){f.closed++;}};}});
  return f;
}
test('an explicit empty or unusable word snapshot retires only the pending auxiliary preview',async()=>{
  for (const mode of ['empty','punctuation','too long','future','negative','discard','close','failure']) {
    const events=[];
    let side,main;
    const api=withTiming({
      options:{
        onResult:e=>events.push(e),
        onPlaybackDraft:(text,start,end)=>events.push({text,start,end}),
        onPlaybackWithdrawal:()=>events.push('withdraw'),
      },
      primary:opts=>{main=opts;return {async connect(){},append(){},discardInput(){},close(){}};},
      secondary:opts=>{side=opts;return {async connect(){},append(){},close(){}};},
    });
    await api.connect();
    api.append(Buffer.alloc(32000));
    side.onResult({body:{result:{utterances:[]}}});
    side.onResult(packet(row));
    side.onResult({body:{result:{}}});
    assert.deepEqual(events,[{text:row.text,start:100,end:800}],mode);
    if (mode==='discard') api.discardInput();
    if (mode==='failure') side.onError(new Error('unavailable'));
    if (mode==='close') api.close();
    if (mode==='empty') side.onResult({body:{result:{utterances:[]}}});
    if (mode==='negative') side.onResult(packet({...row,start_time:-1}));
    if (mode==='future') side.onResult(packet({...row,end_time:1001}));
    if (mode==='too long') side.onResult(packet({...row,text:'x'.repeat(257)}));
    if (mode==='punctuation') side.onResult(packet({...row,text:'， 。'}));
    side.onResult({body:{result:{utterances:[]}}});
    assert.deepEqual(events.slice(1),['withdraw'],mode);
    if (mode!=='close'){
      const sample=packet(row);
      main.onResult(sample);
      assert.equal(events.at(-1),sample);
      api.close();
    }
  }
});
test('the primary publishes immediately, even on slow startup, synchronous failure or stale auxiliary callbacks',async()=>{
  const f=fixture({late:true});
  await f.api.connect();
  f.api.append(Buffer.alloc(640));
  f.main.onResult(packet(row));
  assert.deepEqual(f.delivered,[row]);
  f.ready();await new Promise(setImmediate);
  f.api.append(Buffer.alloc(1280),{pauseMs:40});
  assert.deepEqual(f.left,f.right);
  f.side.onResult(packet({words,text:'ignored',additions:{speaker_id:7}}));
  assert.equal(f.delivered.length,1);
  f.main.onResult(packet(Object.freeze(row)));
  assert.deepEqual(f.delivered[1],{...row,anchor:hint});
  f.side.onError();
  f.side.onResult(packet({words}));
  f.main.onResult(packet(row));
  assert.deepEqual(f.delivered[2],row);
  assert.equal(f.stats.failed,1);
  assert.equal(f.stats.matchedFinals,1);
  f.api.close();
  assert.equal(f.closed,1);
});
test('bounded queue, camera handback, late connection and cancellation cannot publish stale timing',async()=>{
  for(const mode of ['buffer','close','discard','offline']){
    const f=fixture({late:true,broken:mode==='offline'});
    await f.api.connect();
    f.api.append(Buffer.alloc(mode==='buffer'?64032:32000));
    if(mode==='close') f.api.close();
    if(mode==='discard') f.api.discardInput();
    f.ready();await new Promise(setImmediate);
    f.side.onResult(packet({words}));
    f.main.onResult(packet(row));
    assert.deepEqual(f.delivered,mode==='close'?[]:[row]);
    assert.equal(f.left.length,1);
    assert.equal(f.right.length,mode==='discard'?1:0);
    f.api.close();
  }
});
test('padding removal maps every timestamp and rejects a timing island collapsed into silence',()=>{
  const clock=recognitionClock();
  clock.pause(50,700);
  const [a]=clock.restore([{...row,anchor:hint}],0);
  assert.equal(roomAnchor(a),undefined);
  const [b]=clock.restore([{...row,end_time:1500,anchor:{...hint,start_time:800,lastStart:1250,end_time:1400}}],0);
  assert.deepEqual(roomAnchor(b),hint);
  for(const invalid of [{parts:[{}]},{pendingSplit:true},{words},{anchor:{...hint,to:10}}])
    assert.equal(roomAnchor({...b,...invalid}),undefined);
});

test('only fresh true tails with a local edge can request an earlier ASR pause; no invented final',()=>{
  for(const mode of ['yes','disabled','late','middle','revised','not-yet']){
    let edge; const pauses=[];
    const r=observeRoom({speakerTurns:mode!=='disabled',tracker:{push(){},overlaps:()=>[],close(){},
      watchEnds:({onEdge})=>{edge=onEdge;return {push(){},close(){}};}},
      pauseAsr:(at,end)=>{pauses.push([at,end]);return true;}});
    const at=3000,stop=2500;
    const u={...row,start_time:100,end_time:at,definite:false,additions:{source:'stream'},
      anchor:{...hint,start_time:1800,lastStart:2350,end_time:stop}};
    if(mode==='late') u.anchor=hint;
    if(mode==='middle'){u.text+='后来';u.anchor.tail=false;u.anchor.total=6;}
    if(mode==='not-yet'){u.anchor.lastStart=2550;u.anchor.end_time=2660;}
    r.push(Buffer.alloc(at*32),false,false);
    const draft=x=>r.hear({start:x.start_time,end:x.end_time,text:x.text,utterance:x,playing:false,final:false});
    draft(u);
    if(mode==='revised')draft({...u,text:'已经改口',anchor:undefined});
    edge({at,stop});
    assert.deepEqual(pauses,mode==='yes'?[[at,stop]]:[],mode);
    r.close();
  }
});

test('a word arriving strictly between draft and edge can corroborate that draft but cannot publish anything',async()=>{
  const f=fixture();
  await f.api.connect();
  const u={...row,start_time:100,end_time:3000,definite:false,additions:{source:'stream'}};
  const clock=recognitionClock();
  clock.pause(1000,1280);
  let edge; const pauses=[],events=[];
  const r=observeRoom({speakerTurns:true,tracker:{push(){},overlaps:()=>[],close(){},
      watchEnds:({onEdge})=>{edge=onEdge;return {push(){},close(){}};}},
    wordSnapshot:draft=>f.api.wordSnapshot(draft,clock.mic),report:e=>events.push(e),
    pauseAsr:(at,end)=>{pauses.push([at,end]);return true;}});
  f.api.append(Buffer.alloc(4280*32));
  r.push(Buffer.alloc(3000*32),false,false);
  f.main.onResult(packet({...u,end_time:4280}));
  r.hear({start:100,end:3000,text:u.text,utterance:u,playing:false,final:false});
  edge({at:3000,stop:2500});
  assert.deepEqual(pauses,[]);
  const latest=span([...row.text.slice(0,4)],3180);
  f.side.onResult(packet({words:latest,additions:{speaker_id:1}}));
  assert.equal(f.delivered.length,1);
  assert.equal(f.delivered[0].anchor,undefined);
  assert.deepEqual(pauses,[]);
  edge({at:3000,stop:2500});
  assert.deepEqual(pauses,[[3000,2500]]);
  assert.ok(events.some(e=>e.via==='endpoint'));
  assert.equal(f.api.wordSnapshot(row,clock.mic),undefined);
  f.side.onResult(packet({words:span([...row.text.slice(0,4)],900)}));
  assert.equal(f.api.wordSnapshot(u,clock.mic),undefined);
  f.side.onResult(packet({words:latest}));
  f.api.discardInput();
  f.side.onResult(packet({words:latest}));
  assert.equal(f.api.wordSnapshot(u,clock.mic),undefined);
  r.close();f.api.close();
});

test('current revision beats an earlier timing island, and no effect survives sidecar loss',async()=>{
  const f=fixture();await f.api.connect();
  const u={...row,definite:false},mic=x=>x;
  f.side.onResult(packet({words}));
  assert.deepEqual(f.api.wordSnapshot(u,mic),hint);
  f.side.onResult(packet({words:span(['今','天','下','雨'])}));
  assert.equal(f.api.wordSnapshot(u,mic),undefined);
  f.side.onResult(packet({words}));
  f.side.onError();
  assert.equal(f.api.wordSnapshot(u,mic),undefined);
  assert.deepEqual(f.delivered,[]);
  f.api.close();
});

test('fresh activity must extend the same exact run; never append shadow words to the draft',async()=>{
  const f=fixture();await f.api.connect();f.api.append(Buffer.alloc(8000*32));
  const u={...row,start_time:2000,end_time:7000,definite:false};
  const a=span(['我','想','看','书','再','说'],5400), mic=t=>t;
  f.main.onResult(packet(u));
  const check=(words,at=6800)=>{
    f.side.onResult(packet({words}));
    return f.api.wordSnapshot(u,mic,at)?.activity;
  };
  assert.deepEqual(check(a),{start_time:6150,end_time:6300});
  assert.equal(check(a,6100),undefined);
  assert.equal(check(a.slice(0,4)),undefined);
  assert.equal(check([...a.slice(0,4),{...a.at(-1),start_time:5900}]),undefined);
  assert.equal(check([...a.slice(0,4),{...a.at(-1),start_time:6500,end_time:6600}]),undefined);
  f.side.onResult({body:{result:{utterances:[{words:a.slice(0,4)},{words:a.slice(-2)}]}}});
  assert.equal(f.api.wordSnapshot(u,mic,6800)?.activity,undefined);
  assert.deepEqual(f.delivered,[u]);f.api.close();
});

test('independent word activity only corroborates a short physical gap after a long mixed stretch',async()=>{
  for(const mode of ['yes','no-activity','no-previous','late','brief-draft','disabled','future']){
    let edge;const pauses=[],events=[];
    const r=observeRoom({speakerTurns:mode!=='disabled',tracker:{push(){},overlaps:()=>[],close(){},
      watchEnds:({onEdge})=>{edge=onEdge;return {push(){},close(){}};}},
      wordSnapshot:()=>({...hint,tail:false,total:6,start_time:5100,lastStart:5550,end_time:5700,
        activity:mode==='no-activity'?undefined:mode==='late'?{start_time:5750,end_time:5900}:
          mode==='future'?{start_time:7900,end_time:8200}:{start_time:7400,end_time:7650}}),
      report:e=>events.push(e),pauseAsr:(at,end)=>{pauses.push([at,end]);return true;}});
    r.push(Buffer.alloc(1800*32),false,false);
    if(mode!=='no-previous'){
      r.hear({start:100,end:1600,text:'客厅里',utterance:{text:'客厅里',definite:true,start_time:100,end_time:1600},playing:true,final:true});
      r.accepted('first');
    }
    r.push(Buffer.alloc(6200*32),false,false);
    const u={...row,text:'我想看书好么',start_time:mode==='brief-draft'?4500:2000,end_time:7950,definite:false,additions:{source:'stream'}};
    r.hear({start:u.start_time,end:u.end_time,text:u.text,utterance:u,playing:false,final:false});
    edge({at:8000,stop:7760,gap:true,brief:true});
    assert.deepEqual(pauses,mode==='yes'?[[8000,7760]]:[],mode);
    assert.equal(events.some(e=>e.via==='activity-gap'),mode==='yes',mode);
    r.close();
  }
});

test('following speech is a separate measurement, never a main transcript extension or lookahead',async()=>{
  const f=fixture(),id=ms=>ms;
  await f.api.connect();
  f.api.append(Buffer.alloc(3200*32));
  const a=[{text:'一',start_time:1040,end_time:1220},{text:'二',start_time:1220,end_time:1420}];
  f.side.onResult(packet({words:a}));
  assert.equal(f.api.followingSpeech(1000,id,1600),420);
  assert.equal(f.api.followingSpeech(1000,id,1400),undefined);
  assert.equal(f.api.followingSpeech(600,id,1600),undefined);
  assert.equal(f.api.followingSpeech(1000,x=>x<1260?x:x-100,1600),undefined);
  f.side.onResult(packet({words:[a[0],{...a[1],start_time:1520,end_time:1820}]}));
  assert.equal(f.api.followingSpeech(1000,id,2000),undefined);
  f.side.onResult(packet({words:a}));
  f.api.discardInput();
  assert.equal(f.api.followingSpeech(1000,id,1600),undefined);
  assert.deepEqual(f.delivered,[]);
  f.api.close();
});

test('the fresh microphone cue requires raw corroboration and never changes the turn, the person or the text',()=>{
  for (const mode of ['voice','silent','old','broken','disabled']) {
    const es=[];
    const r=observeRoom({speakerTurns:true,tracker:{push(){},overlaps:()=>[],close(){}},
      followingSpeech:mode==='disabled'?undefined:()=>{if(mode==='broken')throw Error();return 600;},
      evidence:{between:()=>({voice:mode!=='silent'})},report:e=>es.push(e)});
    r.push(Buffer.alloc(3200*32),false,false);
    const text='这个要几份？';
    r.hear({start:100,end:2400,text,utterance:{text,definite:true,start_time:100,end_time:2400},playing:false,final:true});
    const t=r.accepted('u'),m={content:mode==='old'?text+'多一段':text};
    r.remember(m,t);
    const before=r.content(m);
    assert.equal(Boolean(r.scene(m)),mode==='voice',mode);
    assert.equal(es.some(e=>e.kind==='scene' && e.via==='words'),mode==='voice');
    assert.equal(r.content(m),before);
    assert.equal(t.text,text);
    r.close();
    assert.equal(r.scene(m),undefined);
  }
});

test('the actual joined microphone turn can carry a measured boundary, never a fused label or stale evidence',()=>{
  const room=observeRoom({speakerTurns:true,tracker:{push(){},overlaps:()=>[],close(){}},
    followingSpeech:()=>480, evidence:{between:()=>({voice:true})}});
  const add=(id,start,end,text)=>{
    room.hear({start,end,text,utterance:{text,definite:true,start_time:start,end_time:end},playing:false,final:true});
    return room.accepted(id);
  };
  room.push(Buffer.alloc(4800*32),false,false);
  const a=add('a',0,1600,'你去哪里？');
  const b=add('b',1600,4200,'我去书店。');
  const content=room.joined(b.id,a,a.text,(x,y)=>x+y);
  const m={content}, other={content:b.text};
  room.remember(m,b);room.remember(other,b);
  assert.equal(content,'你去哪里？我去书店。');
  assert.match(room.scene(m),/^末段拾音：.*紧接着说话/u);
  assert.equal(room.scene(other),undefined);
  assert.equal(room.content(m),content);
  room.push(Buffer.alloc(1800*32),false,false);
  add('c',4800,6000,'换人了。');
  assert.equal(room.scene(m),undefined);
  room.close();
});

test('an island that crosses just part of a clock pause is invalid too',()=>{
  const clock=recognitionClock();
  clock.pause(300,150);
  const [crossed]=clock.restore([{...row,anchor:hint}],0);
  assert.equal(roomAnchor(crossed),undefined);
  assert.equal(crossed.text,row.text);
  assert.equal(crossed.end_time,650);
});

test('finals can carry a second exact, disjoint clock span, never a bridge across gaps or a new tail',()=>{
  const r={...row,text:'我想看书。我们去公园。',end_time:2450};
  const later=span([...'我们去公园'],1500);
  const joined=alignmentFor(r,[words,later]);
  assert.equal(joined.tail,true);
  assert.equal(joined.from,5);
  assert.deepEqual(joined.neighbours,[{...hint,total:9,tail:false}]);
  assert.equal(alignmentFor({...r,definite:false},[words,later]).neighbours,undefined);
  assert.equal(alignmentFor(r,[later,span([...'我想看书'],1800)]).neighbours,undefined);
  assert.equal(alignmentFor(r,[span([...'我想看书'],1510),later]).neighbours,undefined);
  const clock=recognitionClock();
  clock.pause(300,200);
  const [mapped]=clock.restore([{...r,anchor:joined}],0);
  assert.equal(mapped.anchor.start_time,1300);
  assert.equal(mapped.anchor.neighbours,undefined);
  clock.pause(800,100);
  const [good]=clock.restore([{...r,anchor:alignmentFor(r,[span([...'我想看书'],1100),span([...'我们去公园'],1700)])}],0);
  assert.equal(good.anchor.neighbours[0].start_time,800);
  assert.equal(good.anchor.start_time,1400);
});

test('only measured words in one final receive the louder-of-two-ranges note; no identity and no edit',()=>{
  for(const mode of ['left','right','weak','short','click','reverse','other','padding','hidden','off','flat']){
    const evidence={between(s,e){
      const early=s<1300, click=mode==='click'&&s>=200&&s<320;
      const loud=mode==='click'?click:mode==='right'?!early:mode==='flat'?false:early;
      return {voice:true,voicedMs:mode==='hidden'&&!early?0:e-s,peakDb:loud?(mode==='weak'?-23:-15):-24};
    }};
    const room=observeRoom({guardEnrollment:mode!=='off',speakerTurns:true,evidence,
      tracker:{push(){},close(){},overlaps:()=>[]}});
    room.push(Buffer.alloc(3300*32));
    const text='我在看星星呀，中间，我们去公园吧。';
    const utterance={start_time:0,end_time:3000,text,definite:true};
    const anchor=alignmentFor(utterance,[span([...'我在看星星呀'],200),span([...'我们去公园吧'],1700)]);
    const left=anchor.neighbours[0];
    if(mode==='reverse') Object.assign(left,{from:11,to:15});
    if(mode==='short') Object.assign(left,{end_time:600,lastStart:520});
    if(mode==='padding') left.start_time=-100;
    if(mode==='other') utterance.text='全新的句子';
    room.hear({text,start:0,end:3000,playing:false,final:true,utterance:{...utterance,anchor}});
    const t=room.accepted('a'), m={role:'user',content:text}; room.remember(m,t);
    const got=room.content(m);
    if(mode==='left'||mode==='right'){
      const louder=mode==='left'?'我在看星星呀':'我们去公园吧';
      assert.ok(got.includes('比同一句另一时段响约9分贝】'+louder+'【响度标注结束】'),mode);
      assert.equal(t.person,undefined);
      assert.equal(t.used,undefined);
    }else assert.doesNotMatch(got,/响度标注/,mode);
    assert.equal(t.text,text);assert.equal(m.content,text);
    room.close();
  }
});

test('a measured dip between two voiced runs can rescue a late whole primary draft once',()=>{
  for(const mode of ['yes','bare-dip','level-step','no-change','music','no-second','not-complete','revision','no-past','single','off','late','no-anchor','decline']){
    let calls=0;const events=[];
    const timing={from:0,to:5,tokens:5,chars:5,total:mode==='not-complete'?7:5,
      start_time:4050,end_time:5050,lastStart:4820,tail:true};
    const evidence={between(a,b){
      const valley=mode!=='no-change' && a>=5240 && b<=5500;
      const before=mode!=='music' && b<=4000;
      // A quiet room and two similarly loud halves of a single
      // utterance are not evidence of a competing pickup.
      if (before && ['bare-dip','level-step'].includes(mode)) return {peakDb:-67,voicedMs:0,voice:false};
      const step=mode==='level-step' && a>=5500;
      return {peakDb:valley||before?-46:step?-27:-18,voicedMs:b-a,voice:!valley&&!(a>=5240&&mode==='no-second')};
    }};
    const r=observeRoom({speakerTurns:true,guardEnrollment:mode!=='off',evidence,
      tracker:{push(){},overlaps:()=>[],close(){}},report:e=>events.push(e),
      wordSnapshot:()=>mode==='revision'?{...timing,end_time:5300}:timing,
      pauseAsr:(at,last,why)=>{calls++; assert.equal(why,'speaker-end'); assert.ok(last>=5240 && last<5500);return mode!=='decline';}});
    r.push(Buffer.alloc(3000*32),false,false);
    if(mode!=='no-past') for(let n=0;n<2;n++){
      const start=n*1400,end=start+1200,text='虚构的测试';
      r.hear({start,end,text,utterance:{start_time:start,end_time:end,text,definite:true,
        additions:{speaker_id:mode==='single'?1:n+1,source:'livetranslate'}},final:true,playing:false});
      r.accepted('source'+n);
    }
    r.push(Buffer.alloc(3300*32),false,false);
    const u={text:'换一本书吧',start_time:4000,end_time:6300,definite:false,additions:{source:'stream'},
      ...(mode!=='no-anchor'?{anchor:timing}:{})};
    r.hear({start:4000,end:6300,text:u.text,utterance:u,final:false,playing:false});
    r.push(Buffer.alloc((mode==='late'?400:80)*32),false,false);
    r.beforeUpload(evidence);r.beforeUpload(evidence);
    assert.equal(calls,['yes','level-step','decline'].includes(mode)?1:0,mode);
    assert.equal(events.some(e=>e.basis==='word-dip'),['yes','level-step'].includes(mode),mode);
    r.close();
  }
});

test('a closed word run is a revocable clock snapshot; it cannot deliver or invent a source turn',async()=>{
  for (const mode of ['ok','discard','missing','empty','new','error','late','close','pad','future','few','reorder']) {
    const f=fixture(); await f.api.connect();await new Promise(setImmediate);
    f.api.append(Buffer.alloc((mode==='future'?600:1100)*32));
    const run=words.map(w=>({...w}));
    if(mode==='few')run.splice(0,2);
    if(mode==='reorder')run[2].start_time=170;
    f.side.onResult(packet({words:run,definite:mode!=='missing'}));
    if(mode==='discard')f.api.discardInput();
    if(mode==='empty')f.side.onResult(packet({definite:true}));
    if(mode==='new')f.side.onResult(packet({words,definite:false}));
    if(mode==='error')f.side.onError();
    if(mode==='close')f.api.close();
    assert.deepEqual(f.api.closedRun(t=>mode==='pad'&&t>600?t-60:t,mode==='late'?1900:1300),
      mode==='ok'?{start:100,end:700}:undefined,mode);
    assert.deepEqual(f.delivered,[]);
    f.api.close();
  }
});

test('an independent closed run needs a real quiet mic tail to suggest one reversible checkpoint',()=>{
  for (const mode of ['ok','observed','active','short','voiced','bed','missing','noise','decline','off','late','expired','error']) {
    const notes=[],calls=[];
    const evidence={between(a,b){
      if(a<1500)return {voice:mode!=='noise',voicedMs:500,peakDb:-19};
      return {voice:false,voicedMs:mode==='voiced'?140:20,peakDb:mode==='missing'?null:mode==='bed'?-24:-44};
    }};
    const room=observeRoom({speakerTurns:true,guardEnrollment:mode!=='off',evidence,
      tracker:{push(){},overlaps:()=>[],close(){},
        ...(mode==='observed' && {watchEnds:()=>({push(){},close(){}})})},
      report:e=>notes.push(e),
      closedRun:()=>{if(mode==='error')throw Error('disconnected');return {start:780,end:mode==='expired'?-20:1500};},
      pauseAsr:(...args)=>{calls.push(args);return mode!=='decline';}});
    room.push(Buffer.alloc((mode==='late'?2650:mode==='short'?1900:2100)*32),false,false);
    if (mode==='active') {
      const text='翻到下一页';
      room.hear({start:720,end:2000,text,utterance:{start_time:720,end_time:2000,text,
        definite:false,additions:{source:'stream'}},final:false,playing:false});
    }
    room.beforeUpload(evidence);room.beforeUpload(evidence);
    assert.equal(calls.length,['ok','observed','active','decline'].includes(mode)?1:0,mode);
    if(calls.length)assert.deepEqual(calls[0],[2100,1500,'speaker-end',{closedRun:true,unreported:mode!=='active',after:0}]);
    assert.equal(notes.some(e=>e.basis==='word-quiet'),mode==='ok'||mode==='active'||mode==='observed');
    room.close();
  }
});

test('a closed word run over persistent audio needs foreground silence on BOTH the detector and the ASR wire',()=>{
  for (const mode of ['quiet','late','voice','pending','unconfirmed','raw','returning','refresh','missing','playing']) {
    const notes=[],calls=[];
    const evidence={between(a,b){return {voice:true,voicedMs:b-a,peakDb:a<1500?-19:-24};}};
    let wall=2120;
    const room=observeRoom({speakerTurns:true,guardEnrollment:true,evidence,
      tracker:{push(){},overlaps:()=>[],close(){},watchActivity:()=>({
        close(){},drain(){},isolating:()=>mode!=='raw',returning:()=>mode==='returning',
        suppressed:(at,since)=>mode!=='voice' && since===1500,
        ended:()=>mode!=='unconfirmed'
      })},
      report:e=>notes.push(e),
      closedRun:()=>({start:780,end:1500}),
      focusedEnd:mode==='missing'?undefined:end=>{
        assert.equal(end,1500);
        if(mode==='refresh') throw Error('renewal');
        return mode!=='pending' && (mode!=='late'||wall>=2260);
      },
      pauseAsr:(...args)=>{calls.push(args);return true;}});
    room.push(Buffer.alloc(wall*32),false,mode==='playing');
    room.beforeUpload(evidence);
    assert.equal(calls.length,mode==='quiet'?1:0,mode);
    room.push(Buffer.alloc(140*32),false,mode==='playing');
    wall+=140;
    room.beforeUpload(evidence);room.beforeUpload(evidence);
    assert.equal(calls.length,['quiet','late'].includes(mode)?1:0,mode);
    if(calls.length){
      assert.deepEqual(calls[0],[wall-(mode==='late'?0:140),1500,'speaker-end',{closedRun:true,unreported:true,after:0}]);
      assert.ok(notes.some(e=>e.basis==='word-focused'));
    }
    room.close();
  }
});

test('a measured pause on the selected track belongs only to its matching caller final',()=>{
  for(const mode of ['match','revised','other','rejected','gap','late','reset','playing','next','simultaneous','uncertain','ambient','draft']){
    const evidence={between(a,b){return {voice:mode!=='ambient'||a<5500,voicedMs:b-a,peakDb:-20};}};
    const seen=[];
    const room=observeRoom({speakerTurns:true,guardEnrollment:true,evidence,followingSpeech:()=>0,
      tracker:{push(){},close(){},overlaps:()=>[],watchActivity:()=>({
        close(){},drain(){},push(){},isolating:()=>true,returning:()=>false,
        suppressed:()=>true,ended:()=>true,
        relation:()=>mode==='other'?'other':mode==='uncertain'?undefined:'reference'
      })},report:e=>seen.push(e),
      closedRun:()=>({start:4780,end:5500}),focusedEnd:()=>true,pauseAsr:()=>mode!=='rejected'});
    room.push(Buffer.alloc(6120*32));room.beforeUpload(evidence);
    if(mode==='reset')room.reset();
    room.push(Buffer.alloc((mode==='late'?3600:1200)*32),false,mode==='playing');
    const text='How many hours of sunlight?',start=mode==='next'?5600:0,
      end=mode==='gap'?6810:6120;
    room.hear({text,start,end,final:true,playing:mode==='simultaneous',
      utterance:{text,start_time:start,end_time:end,speaker_id:2}});
    const t=room.accepted('q'),m={role:'user',content:mode==='revised'?'A different turn.':text};
    room.remember(m,t);
    const content=room.content(m,mode==='draft');
    if(mode==='match'){
      assert.match(content,/分离通道.*620毫秒/);
      assert.equal(room.scene(m),undefined);
      assert.equal(t.activity,'reference');
      assert.equal(t.answered,undefined);
      assert.equal(t.used,undefined);
      assert.equal(t.text,text);
      assert.ok(seen.some(e=>e.kind==='alignment'&&e.via==='focused-gap'));
      const n={role:'user',content:'Thank you.'};
      room.hear({text:n.content,start:6150,end:6700,final:true,playing:false});
      room.accepted('n');
      assert.doesNotMatch(room.content(m),/分离通道/);
      assert.doesNotMatch(room.content(n),/分离通道/);
    } else assert.doesNotMatch(content,/分离通道/,mode);
    room.close();
  }
});

test('sparse word times require the microphone to bridge each hole and to go quiet at the end',async()=>{
  for(const mode of ['ok','weak','absent','thin','whisper','resumed','noisy','inverted','gap','pad','missing','short','revoked']) {
    const f=fixture();await f.api.connect();await new Promise(setImmediate);
    const times=[[100,180],[580,660],[820,900],[1300,1380],[1540,1620]];
    const sequence=times.map(([start_time,end_time])=>({text:'la',start_time,end_time}));
    if(mode==='inverted')sequence[2].start_time=620;
    if(mode==='gap')Object.assign(sequence[3],{start_time:1400,end_time:1480});
    if(mode==='short')sequence.splice(0,2);
    f.api.append(Buffer.alloc(2300*32));
    f.side.onResult(packet({words:sequence,definite:true}));
    if(mode==='revoked')f.side.onResult(packet({words:sequence,definite:false}));
    const clock=t=>mode==='pad'&&t>=1000?t-80:t;
    const evidence={between(a,b){
      if(a>=1620)return {voice:false,voicedMs:mode==='resumed'?20:0,peakDb:mode==='noisy'?-34:-68};
      if(b-a===400){
        if(mode==='missing')throw Error('expired');
        return {voice:mode!=='absent',voicedMs:a>400&&mode==='thin'?60:260,peakDb:-20};
      }
      return {voice:true,voicedMs:mode==='weak'?180:500,peakDb:mode==='whisper'?-55:-20};
    }};
    const hints=[],requests=[];
    const room=observeRoom({speakerTurns:true,guardEnrollment:true,evidence,
      tracker:{push(){},overlaps:()=>[],close(){}},report:e=>hints.push(e),
      closedRun:at=>f.api.closedRun(clock,at),pauseAsr:(...args)=>{requests.push(args);return true;}});
    room.push(Buffer.alloc(2300*32),false,false);
    room.beforeUpload(evidence);room.beforeUpload(evidence);
    assert.equal(requests.length,mode==='ok'?1:0,mode);
    assert.equal(hints.some(e=>e.basis==='word-bridged'),mode==='ok',mode);
    if(requests.length)assert.equal(requests[0][1],1620);
    assert.deepEqual(f.delivered,[]);
    room.close();f.api.close();
  }
});

test('untimed space separators are not missing words; a missing lexical clock still breaks a run',async()=>{
  for (const mode of ['space','lexical','empty','no-time','punctuation','reversed','too-long']) {
    const f=fixture();await f.api.connect();await new Promise(setImmediate);
    const s={text:' ',start_time:-1,end_time:-1};
    if(mode==='lexical')s.text='x';
    if(mode==='empty')s.text='';
    if(mode==='no-time')delete s.start_time;
    if(mode==='punctuation')s.text=',';
    if(mode==='reversed')s.start_time=100;
    if(mode==='too-long')s.text=' '.repeat(256);
    const phrase=span(['look','at','the','map','now']);
    f.api.append(Buffer.alloc(1500*32));
    f.side.onResult(packet({words:phrase.flatMap((w,i)=>i?[s,w]:[w]),definite:true}));
    assert.deepEqual(f.api.closedRun(t=>t,1500),mode==='space'?{start:100,end:850}:undefined,mode);
    assert.equal(f.api.followingSpeech(200,t=>t,1200),mode==='space'?650:undefined,mode);
    assert.deepEqual(f.delivered,[]);
    f.api.close();
  }
});
