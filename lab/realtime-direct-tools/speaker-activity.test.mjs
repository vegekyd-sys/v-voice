import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {activityLog,speakerActivity} from './speaker-activity.mjs';
import {observeRoom,sustainedRise} from './ultra-room.mjs';

test('one measurement, a long gap or an overlap cannot establish a different speaker',()=>{
  const a=activityLog();
  for (const invalid of [NaN,Infinity,-1,1.01]) a.add(30,invalid);
  a.add(60,.94);
  assert.equal(a.current(0,100),undefined);
  for (let t=120;t<=600;t+=60) a.add(t,.9);
  assert.equal(a.current(0,660),'reference');
  assert.equal(a.current(0,860),undefined);
  assert.equal(a.current(500,660),undefined);
  for (let t=660;t<=1200;t+=60) a.add(t,.08);
  assert.equal(a.current(0,1300),'other');
  assert.equal(a.relation(0,600),'reference');
  assert.equal(a.relation(600,1200),'other');
  assert.equal(a.relation(0,1200),'overlap');
  assert.equal(a.relation(0,5400),undefined);
  a.reset();
  assert.equal(a.relation(0,600),undefined);
});

test('level contrast needs aligned loud samples, no gaps, and sustained agreement with the separated signal',()=>{
  const voiced=Buffer.alloc(60*32,16),soft=Buffer.alloc(60*32,1);
  function balance({score=.92,steps=20,low=0,skip=0,raw=voiced,late=0,cut=0}={}) {
    const a=activityLog();
    for(let i=1;i<=steps;i++)if(i!==skip)a.add(i*60,score,false,i<=low?0:4096**2);
    return a.balance(0,steps*60+late,(start,end)=>{
      assert.equal(start,0);
      assert.equal(end,steps*60);
      return Buffer.concat(Array(steps).fill(raw)).subarray(cut);
    });
  }
  assert.equal(balance(),'clear');
  assert.equal(balance({low:19}),'weak');
  assert.equal(balance({score:.25}),undefined);
  assert.equal(balance({low:10}),undefined);
  assert.equal(balance({low:20,raw:soft}),undefined);
  assert.equal(balance({low:20,steps:10}),undefined);
  assert.equal(balance({skip:13}),undefined);
  assert.equal(balance({late:360}),undefined);
  assert.equal(balance({cut:2}),undefined);
});

test('a quiet room before the first syllable proves nothing about a new playback pause',()=>{
  const a=activityLog();
  for(let ms=60;ms<=600;ms+=60)a.add(ms,.04,true,0);
  assert(a.suppressed(635));
  assert(!a.suppressed(635,500));
  assert(!a.suppressed(635,241));
  assert(a.suppressed(635,240));
  for(let ms=660;ms<=900;ms+=60)a.add(ms,.88,false,1500000);
  assert(!a.suppressed(920,500));
  assert(a.audible(500,920));
  for(let ms=960;ms<=1260;ms+=60)a.add(ms,.01,true,0);
  assert(a.suppressed(1280,900));
  assert(!a.suppressed(1280,1030));
});

test('a short, audible separated voice protects a probe without changing the presence decision',()=>{
  const history=activityLog();
  const add=(ms,db)=>history.add(ms,.36,db<-46,(32768*10**(db/20))**2);
  for(const [i,db] of [-60,-41,-36,-40,-30].entries())add(60+i*60,db);
  assert(!history.audible(0,300));
  add(360,-34);
  assert(history.audible(100,400));
  assert.equal(history.current(100,400),undefined);
  assert(!history.audible(180,400));
  assert(!history.audible(0,359));
  assert(!history.audible(0,530));
  add(480,-20);
  assert(!history.audible(0,510));
  history.reset();
  assert(!history.audible(0,510));
});

test('a physical stop tolerates residual sound without identifying a new speaker',()=>{
  const signal=activityLog();
  for (const [i,score] of [.1,.2,.32,.19,.12,.18].entries()) signal.add(60+i*60,score);
  assert.equal(signal.ended(0,360),true);
  assert.equal(signal.ended(120,360),false);
  assert.equal(signal.ended(0,620),false);
  assert.equal(signal.current(0,360),undefined);
  signal.add(420,.7);
  assert.equal(signal.ended(0,420),false);
  signal.reset();
  for (let at=60;at<=360;at+=60) signal.add(at,.33);
  assert.equal(signal.ended(0,360),false);
});

function meter(t) {
  const child=new EventEmitter(), sent=[], delivered=[], events=[];
  let at=0,killed=0;
  child.stdin=new PassThrough(); child.stdout=new PassThrough();
  child.stdin.on('data',p=>sent.push(p));
  child.kill=()=>{killed++;child.emit('close');};
  const watch=speakerActivity({launch:()=>child,log:e=>events.push(e.via),upload:p=>delivered.push(p)});
  t.after(()=>watch.close());
  const send=(ms,value=1,quiet=false,bypass=false)=>{
    const out=watch.frame(Buffer.alloc(32*ms,value),at,quiet,bypass);
    at+=ms;
    if (out.length) delivered.push(out);
  };
  function answer(value=9,score=.9) {
    const pcm=Buffer.alloc(60*32+4,value);
    pcm.writeFloatLE(score);
    return pcm;
  }
  watch.enroll(Buffer.alloc(32000*3));
  return {watch,send,answer,reply:x=>child.stdout.write(x),sent,delivered,events,killed:()=>killed};
}

test('a low probability without matching output energy never releases playback',t=>{
  const x=meter(t);
  x.reply('OK');
  const frame=(level,score=.10)=>{
    x.send(60);
    x.reply(x.answer(level,score));
  };
  for(let i=0;i<6;i++) frame(9);
  assert.equal(x.watch.suppressed(360),false);
  for(let i=0;i<5;i++) frame(0);
  assert.equal(x.watch.suppressed(660),false);
  frame(0);
  assert.equal(x.watch.suppressed(720),true);
  assert.equal(x.watch.suppressed(880),false);
  frame(0,.8);
  assert.equal(x.watch.suppressed(780),false);
});

test('isolation removes only quiet low-confidence residue with high attenuation, never a soft caller',t=>{
  const x=meter(t);
  x.reply('OK');
  x.send(60); x.reply(x.answer());
  x.watch.overlap(60);
  const inject=(raw,level,score)=>{
    x.send(60,raw);
    const samples=x.answer(0,score);
    for (let i=4;i<samples.length;i+=2) samples.writeInt16LE(level,i);
    x.reply(samples);
    return x.delivered.at(-1).readInt16LE(0);
  };
  assert.equal(inject(9,44,.1),0);
  assert.equal(inject(9,44,.8),44);
  assert.equal(inject(9,500,.1),500);
  inject(1,44,.1);
  assert.equal(inject(1,44,.1),44);
  assert.equal(Buffer.concat([...x.delivered,x.watch.drain()]).length,360*32);
});

test('a short gap gives the mic to a guest until five new caller frames recover a measured overlap',t=>{
  const x=meter(t);
  x.reply('OK');
  function frame(score,quiet=false) {
    x.send(60,2,quiet);
    x.reply(x.answer(7,score));
  }
  for (let i=0;i<6;i++) frame(.95);
  x.watch.reacquire(360);
  assert(!x.watch.isolating(360));
  x.watch.overlap(360);
  frame(.95,true);
  x.watch.reacquire(420);
  assert(!x.watch.isolating(420));
  for (let i=0;i<6;i++) frame(.08);
  x.watch.reacquire(780);
  x.watch.overlap(780,true);
  assert(!x.watch.isolating(780));
  for (let i=0;i<4;i++) frame(.94);
  x.watch.reacquire(1020);
  assert(!x.watch.isolating(1020));
  frame(.98);
  x.watch.reacquire(1080);
  assert(x.watch.isolating(1080));
  assert(!x.watch.isolating(24361));
  frame(.9);
  assert.deepEqual(x.events,['ready','isolate','refocus']);
  const data=Buffer.concat([...x.delivered,x.watch.drain()]);
  assert.equal(data.length,1140*32);
  assert(data.subarray(0,1080*32).equals(Buffer.alloc(1080*32,2)));
  assert(data.subarray(1080*32,1130*32).equals(Buffer.alloc(50*32,7)));
});

test('sustained interference can outlast the original window without extending across a gap',t=>{
 const x=meter(t);
 x.reply('OK');
 x.watch.overlap(0);
 for(let i=0;i<400;i++){
   x.send(60,15);x.reply(x.answer(0,.04));
 }
 assert(!x.watch.isolating(24001));
 x.watch.sustain(24000);
 assert(x.watch.isolating(26000));
 assert(!x.watch.isolating(28000));
 x.send(60,0,true);x.reply(x.answer(0,.04));
 x.watch.sustain(24060);
 assert(!x.watch.isolating(24060));
 for(let i=0;i<6;i++){x.send(60);x.reply(x.answer(1,.95));}
 x.watch.reacquire(24420);
 assert(!x.watch.isolating(24420));
});

test('old overlaps, stream gaps and late estimates cannot arm separation',t=>{
  for(const mode of ['catchup','expired','late']) {
    const x=meter(t);
    x.reply('OK');
    x.watch.overlap(0);
    x.send(60,2,true);x.reply(x.answer());
    if (mode==='catchup') x.send(1400,2);
    const count=mode==='expired'?402:8;
    for(let i=0;i<count;i++){x.send(60,2);x.reply(x.answer());}
    if (mode==='late') x.send(300,2);
    const now=(mode==='catchup'?1400:mode==='late'?300:0)+(count+1)*60;
    x.watch.reacquire(now);
    assert(!x.watch.isolating(now),mode);
    assert(!x.events.includes('refocus'));
  }
});

test('unaffected caller and guest go straight through; only a measured overlap enables separation',t=>{
  const x=meter(t);
  x.send(20);
  assert.equal(x.sent.length,1);
  assert.equal(x.sent[0].readUInt32LE(0),96000);
  x.reply('O');x.reply('K');
  x.send(60,2);
  x.reply(x.answer());
  assert.equal(x.delivered.length,2);
  assert(x.delivered[1].equals(Buffer.alloc(60*32,2)));
  x.watch.overlap(80);
  x.send(60,3);
  const pkt=x.answer(5);
  x.reply(pkt.subarray(0,100));
  assert.equal(x.delivered.length,2);
  x.reply(pkt.subarray(100));
  // Each 60 ms output starts 10 ms before its input. Only its unheard
  // suffix belongs to this call. Simulate a second packet in one read.
  assert(x.delivered[2].equals(Buffer.alloc(50*32,5)));
  x.send(120,4);
  x.reply(Buffer.concat([x.answer(6),x.answer(7)]));
  assert(x.delivered[3].equals(Buffer.alloc(60*32,6)));
  assert(x.delivered[4].equals(Buffer.alloc(60*32,7)));
  x.send(20,8,true);
  const last=Buffer.concat([Buffer.alloc(10*32,4),Buffer.alloc(20*32,8)]);
  assert(x.delivered.at(-1).equals(last));
  assert.equal(Buffer.concat(x.delivered).length,280*32);
  assert.deepEqual(x.events,['ready','isolate']);
});

test('a synthetic ASR pause drains raw exactly once and late output before the pause cannot replay',t=>{
  const x=meter(t);
  x.reply('OK');x.watch.overlap(0);
  x.send(80,7);
  const pcm=x.watch.drain();
  assert(pcm.equals(Buffer.alloc(80*32,7)));
  assert.equal(x.watch.drain().length,0);
  x.reply(x.answer(8));x.send(40,3);
  x.reply(x.answer(9));
  assert.equal(x.delivered.length,1);
  assert(x.delivered[0].equals(Buffer.alloc(30*32,9)));
  assert(x.watch.drain().equals(Buffer.alloc(10*32,3)));
  x.watch.close();x.reply(x.answer());
  assert.equal(x.delivered.length,1);
  assert.equal(x.killed(),1);
  assert.deepEqual(x.events,['ready','isolate']);
});

test('a malformed or timed-out isolator falls back to the raw microphone exactly once',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const fail of [x=>x.reply(x.answer(5,NaN)),()=>t.mock.timers.tick(1250)]) {
    const x=meter(t);
    x.reply('OK');x.watch.overlap(0);x.send(80,3);
    fail(x);x.send(20,4);x.reply(x.answer());
    const tail=Buffer.concat(x.delivered);
    assert(tail.subarray(0,80*32).equals(Buffer.alloc(80*32,3)));
    assert(tail.subarray(-20*32).equals(Buffer.alloc(20*32,4)));
    assert.equal(x.killed(),1);
    assert.deepEqual(x.events,['ready','isolate','unavailable']);
    assert.equal(x.watch.current(0,15000),undefined);
  }
});

test('a burst uses the microphone once and then resumes separation without waiting or replaying',t=>{
  const x=meter(t);
  x.reply('OK');x.watch.overlap(0);
  x.send(60,1);x.send(180,2);
  assert(Buffer.concat(x.delivered).equals(Buffer.concat([Buffer.alloc(60*32,1),Buffer.alloc(180*32,2)])));
  x.reply(Buffer.concat(Array.from({length:4},()=>x.answer())));
  assert.equal(x.delivered.length,1);
  x.send(60,3);x.reply(x.answer(4));
  assert(x.delivered[1].equals(Buffer.alloc(50*32,4)));
  assert(x.watch.drain().equals(Buffer.alloc(10*32,3)));
  assert.equal(x.killed(),0);
});

test('a multi-second burst leaves every raw sample on ASR without losing a healthy worker',t=>{
  const x=meter(t);
  x.reply('OK');x.watch.overlap(0);
  x.send(80,1);x.send(1160,2);x.send(3100,3);
  const after=80+1160+3100;
  const raw=Buffer.concat([Buffer.alloc(80*32,1),Buffer.alloc(1160*32,2),Buffer.alloc(3100*32,3)]);
  assert(raw.equals(Buffer.concat(x.delivered)));
  assert(!x.watch.isolating(after));
  x.reply(x.answer(8));
  x.send(40,4);x.reply(x.answer(7));
  assert.equal(x.watch.current(0,after+40),undefined);
  for(let i=0;i<6;i++){x.send(60,5);x.reply(x.answer(7));}
  assert.equal(x.watch.current(after,after+400),'reference');
  x.watch.overlap(after+400);x.send(60,4);x.reply(x.answer(6));
  assert(x.delivered.at(-1).equals(Buffer.alloc(50*32,6)));
  assert.equal(Buffer.concat(x.delivered).length+x.watch.drain().length,(after+460)*32);
  assert.equal(x.killed(),0);
  assert.deepEqual(x.events,['ready','isolate','catchup','isolate']);
});

test('a real silence ends focus and late frames cannot cross that pause',t=>{
  const x=meter(t);
  x.reply('OK');x.watch.overlap(0);x.send(60,1);
  x.send(20,2,true);
  x.reply(x.answer(3));
  assert(Buffer.concat(x.delivered).equals(Buffer.concat([Buffer.alloc(60*32,1),Buffer.alloc(20*32,2)])));
  assert(!x.watch.isolating(90));
  assert.equal(x.watch.drain().length,0);
});

test('an answered long turn needs agreement between two disjoint windows before warming the filter',async t=>{
  for (const both of [false,true]) {
    const enrolled=[], samples=[], events=[];
    const tracker={push(){},close(){},
      overlaps(start,end){return [{ms:end-start,segment:{id:start,speakerId:'first'}}];},
      async verifyWindow(pcm){samples.push(pcm[0]);return both || pcm[0]===1?'first':'guest';},
      watchActivity(){return {enroll:b=>enrolled.push(b),current(){},relation(){},close(){}};}};
    const r=observeRoom({speakerTurns:true,tracker,report:e=>events.push(e)});
    t.after(()=>r.close());
    r.push(Buffer.alloc(1600*32,1),false,false);
    r.push(Buffer.alloc(1600*32,2),false,false);
    r.hear({start:0,end:3200,text:'こんにちは',final:true,utterance:{additions:{source:'livetranslate',speaker_id:1}}});
    const x=r.accepted('full');
    assert.equal(samples.length,0);
    r.answered(x);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(samples,[1,2]);
    assert.equal(enrolled.length,both ? 1 : 0);
    assert.equal(events.some(e=>e.kind==='paired'),false);
  }
});

test('an ASR tail of digital silence is not a verification window and cannot change microphone time',async t=>{
  const enrolled=[], samples=[];
  const tracker={push(){},close(){},
    overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'first'}}],
    async verifyWindow(pcm){samples.push([pcm[0],pcm.at(-1)]);return pcm.at(-1)?'first':undefined;},
    watchActivity(){return {enroll:x=>enrolled.push(x),current(){},relation(){},close(){}};}};
  const evidence={between(a,b){
    return a>=3800||b<=400?{voicedMs:0,peakDb:-90}:{voicedMs:100,peakDb:-32};
  }};
  const r=observeRoom({speakerTurns:true,tracker,evidence});
  t.after(()=>r.close());
  r.push(Buffer.alloc(400*32));
  r.push(Buffer.alloc(3400*32,2));
  r.push(Buffer.alloc(1400*32));
  r.hear({start:0,end:5200,text:'Bonjour',final:true,utterance:{additions:{speaker_id:1}}});
  const x=r.accepted('full'); r.answered(x);
  await new Promise(done=>setImmediate(done));
  assert.deepEqual(samples,[[2,2],[2,2]]);
  assert.deepEqual(enrolled,[Buffer.alloc(3400*32,2)]);
  assert.equal(x.end,5200);
});

test('a louder interjection can warm the meter only after a reply and two samples distinct from the background',async t=>{
  for (const mode of ['match','different','same','unanswered','noise','late','weak','mixed-match','too-close']) {
    const enrolled=[];
    const tracker={push(){},close(){},pin(){assert.fail('cannot pin from a contrast');},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:'one',speakerId:'mix'}}],
      async embed(w){
        const voice=w[w.length/2];
        if (mode==='mixed-match' || mode==='too-close') {
          const score=voice===1 ? (mode==='too-close'?.57:.29) : voice===2 ? 1 : .66;
          return {embedding:[score,Math.sqrt(1-score**2)*(voice===1?-1:1)]};
        }
        const other=voice===1 && mode!=='same'||voice===3 && mode==='different';
        return {embedding:other?[0,1]:[1,0]};
      },
      watchActivity(){return {enroll:x=>enrolled.push(x),current(){},relation(){},close(){}};}};
    const evidence={between(a,b){return {peakDb:a<7000||mode==='weak'?-28:-18,voicedMs:b-a};}};
    const r=observeRoom({speakerTurns:true,tracker,evidence});
    t.after(()=>r.close());
    r.push(Buffer.alloc(7000*32,1));
    r.hear({start:0,end:7000,text:'earlier',final:true,utterance:{additions:{speaker_id:1}}});
    const first=r.accepted('one'); if(mode!=='noise')r.aside(first);
    r.push(Buffer.alloc(1300*32,2));r.push(Buffer.alloc(1300*32,3));
    r.hear({start:7000,end:9600,text:'welcome',final:true,utterance:{additions:{speaker_id:2}}});
    const next=r.accepted('two');
    if(mode!=='unanswered')r.answered(next);
    if(mode==='late')r.reset();
    await new Promise(done=>setImmediate(done));
    assert.equal(enrolled.length,Number(mode==='match'||mode==='mixed-match'),mode);
    if(enrolled.length)assert.deepEqual(enrolled[0],Buffer.concat([Buffer.alloc(1300*32,2),Buffer.alloc(1100*32,3)]));
    assert(!first.used);
  }
});

test('the first separation can close only an older unfinished mix, never the next speaker',async t=>{
  for (const mode of ['old','new','resumed','weak','late','reset','words','competing','one-extra','disagree','same']) {
    const pauses=[],enrolled=[];
    let isolated=false,quiet=true,live;
    const evidence={between:(a,b)=>({peakDb:a<7200?-29:-17,voice:true,voicedMs:b-a})};
    const room=observeRoom({speakerTurns:true,evidence,pauseAsr:(...a)=>pauses.push(a),
      tracker:{push(){},close(){},overlaps:(a,b)=>[{ms:b-a,segment:{id:1,speakerId:'one'}}],
        async embed(pcm) {
          const tag=pcm[0];
          if (tag===4 || mode==='same' && tag===3 || mode==='one-extra' && tag===2)
            return {embedding:[1,0,0]};
          if (tag===3) return {embedding:[.68,Math.sqrt(1-.68**2),0]};
          if (mode==='disagree' && tag===1) return {embedding:[0,0,1]};
          return {embedding:[0,1,0]};
        },
        watchActivity:()=>({enroll:x=>enrolled.push(x),close(){},relation(){},current:()=>live,
          frame:x=>x,isolating:()=>isolated,overlap(){isolated=true;},suppressed:()=>quiet})}});
    t.after(()=>room.close());
    room.push(Buffer.alloc(2700*32,1));
    room.push(Buffer.alloc(1500*32,2));
    room.push(Buffer.alloc(3000*32,3));
    room.hear({start:0,end:7200,text:'room',final:true,utterance:{additions:{speaker_id:1}}});
    room.aside(room.accepted('a'));
    room.push(Buffer.alloc(2400*32,4));
    room.hear({start:7200,end:9600,text:'hello',final:true,utterance:{additions:{speaker_id:2}}});
    room.answered(room.accepted('b'));
    await new Promise(resolve=>setImmediate(resolve));
    const ok=!['same','one-extra','disagree'].includes(mode);
    assert.equal(enrolled.length,Number(ok),mode);
    if (!ok) continue;
    assert(enrolled[0].equals(Buffer.alloc(2400*32,4)));
    room.push(Buffer.alloc(2800*32,1));
    room.focused(Buffer.alloc(640),true,true);
    assert(isolated);
    const start=mode==='new'?12400:9800;
    if (mode==='late'||mode==='new') room.push(Buffer.alloc((mode==='new'?1280:1600)*32,1));
    if (mode==='reset') room.reset();
    if (mode==='resumed') live='reference';
    if (mode==='weak') quiet=false;
    if (mode==='competing') {
      room.hear({start:9920,end:11000,text:'new',final:true,utterance:{additions:{speaker_id:1}}});
      room.accepted('c');
    }
    room.hear({start,end:start+1240,text:'draft',final:false,utterance:{
      text:'draft',start_time:start,end_time:start+1240,words:mode==='words'?[{text:'draft'}]:[],additions:{source:'stream'}}});
    room.beforeUpload(evidence);
    room.beforeUpload(evidence);
    assert.equal(pauses.length,Number(mode==='old'),mode);
    if (pauses.length) assert.deepEqual(pauses[0],[12400,12400,'speaker-end',{measured:true,after:9600}]);
  }
});

test('only the verified return of the ignored voice can corroborate a keep during playback',async t=>{
  for(const mode of ['keep','pending','new-voice','correction','different','old','camera','no-playback']) {
    const flush=()=>new Promise(resolve=>setImmediate(resolve));
    let live,playing=true;
    const r=observeRoom({speakerTurns:true,duringPlayback:()=>playing,
      evidence:{between:(a,b)=>({voicedMs:b-a,peakDb:a<6000?-33:-19})},
      tracker:{push(){},close(){},
        overlaps:(a,b)=>[{ms:b-a,segment:{id:1,speakerId:'mixed'}}],
        async embed(b){return {embedding:b[0]===1?[1,0,0]:b[0]===2?[0,1,0]:[0,0,1]};},
        watchActivity:()=>({enroll(){},current:()=>live,relation(){},close(){}})}});
    t.after(()=>r.close());
    function line(start,end,id,final=true) {
      r.hear({start,end,final,playing:!final,text:'a',utterance:{text:'a',start_time:start,end_time:end,
        additions:final?{source:'livetranslate',speaker_id:id}:{source:'stream'}}});
      if (final)return r.accepted('t'+start);
    }
    r.push(Buffer.alloc(6000*32,1));
    r.aside(line(0,6000,1));
    r.push(Buffer.alloc(2600*32,2));
    const foreground=line(6000,8600,2);
    if (mode!=='pending')r.answered(foreground);
    await flush();
    assert(foreground.contrast);
    r.playbackStarted('v');
    line(8600,8780,null,false);
    const sample=mode==='new-voice'?3:mode==='correction'?2:1;
    r.push(Buffer.alloc(1400*32,sample),false,true);
    await flush();
    if (mode==='camera')r.reset();
    if (mode==='different')live='reference';
    if (mode==='old')r.push(Buffer.alloc(600*32,1),false,true);
    if (mode==='no-playback')playing=false;
    assert.equal(r.asideDuringPlayback(),mode==='keep',mode);
    assert(!r.returningAside(foreground));
  }
});

test('a measured onset can precede the ASR speaker change without moving words or sampling the trailing voice',async t=>{
  const enrolled=[],pauses=[];
  const r=observeRoom({speakerTurns:true,pauseAsr:(...args)=>pauses.push(args),
    evidence:{between(a,b){return {peakDb:a<12400||a>=14800?-33:-15,voicedMs:b-a};}},
    tracker:{push(){},close(){},overlaps:(a,b)=>[{ms:b-a,segment:{id:'s',speakerId:'mix'}}],
      async embed(pcm){return {embedding:pcm[0]===1?[1,0]:[0,1]};},
      watchActivity:()=>({enroll:pcm=>enrolled.push(pcm),isolating:()=>false,current(){},relation(){},close(){}}),
      watchEnds:cb=>({push(){},close(){},beforeUpload(){cb.onEdge({at:12400,stop:12400,rise:true});}})}});
  t.after(()=>r.close());
  function say(start,end,person) {
    r.hear({start,end,text:'line',final:true,utterance:{additions:{speaker_id:person}}});
    return r.accepted('s'+start);
  }
  r.push(Buffer.alloc(6200*32,1));
  r.aside(say(0,6200,1));
  r.push(Buffer.alloc(6200*32,1));
  r.hear({start:6200,end:12400,text:'draft',final:false,utterance:{
    start_time:6200,end_time:12400,text:'draft',additions:{source:'stream'}}});
  r.beforeUpload();
  assert.equal(pauses.length,1);
  r.push(Buffer.alloc(500*32,2));
  r.aside(say(6200,12900,1));
  r.push(Buffer.alloc(1900*32,3));
  r.push(Buffer.alloc(1300*32,1));
  const main=say(12900,16100,2);
  r.answered(main);
  await new Promise(done=>setImmediate(done));
  assert.equal(main.start,12900);assert.equal(main.end,16100);
  assert.equal(main.onset,12400);
  assert.equal(enrolled.length,1);
  assert(enrolled[0].equals(Buffer.concat([Buffer.alloc(500*32,2),Buffer.alloc(1900*32,3)])));
});

test('a long overlapping answer can verify the clean tail against an earlier caller, never enroll playback',async t=>{
  for (const mode of ['good','no-first','new-speaker','short','mixed','reset','late','pair','mismatch','reset-embed','failed','paused','audible','resumed','one-clean','too-short']) {
    const enrolled=[],checked=[];
    const tracker={push(){},close(){},pin(){assert.fail('cannot pin this speaker');},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:1,speakerId:'one'}}],
      async verifyWindow(w){
        if (w.length!==1500*32) return 'one';
        checked.push(w[0]);
        return mode==='mixed'&&checked.length===2?'two':'one';
      },
      watchActivity(){return {enroll:x=>enrolled.push(x),current(){},relation(){},close(){}};}};
    if (['pair','mismatch','reset-embed','failed','paused','audible','resumed','one-clean','too-short'].includes(mode)) tracker.embed=async w=>{
      checked.push(w[0]);
      if(mode==='failed')throw Error('worker unavailable');
      if(mode==='reset-embed')r.reset();
      return {embedding:w[0]===4 && mode==='mismatch' ? [0,1] : [1,0]};
    };
    const r=observeRoom({speakerTurns:true,tracker});
    t.after(()=>r.close());
    const turn=(a,b,id,playing)=>{
      r.hear({start:a,end:b,text:'Hello',final:true,playing,
        utterance:{additions:{source:'livetranslate',speaker_id:id}}});
      return r.accepted('s'+a);
    };
    r.push(Buffer.alloc(1800*32,8),false,false);
    const one=turn(0,1800,1,false);
    if (mode!=='no-first')r.answered(one);
    if (mode==='reset')r.reset();
    r.push(Buffer.alloc(1300*32,7),false,true);
    const held=mode==='paused'||mode==='resumed';
    r.push(Buffer.alloc(700*32,6),false,held,held);
    const clean=mode==='short'?2960:mode==='one-clean'?1500:mode==='too-short'?1480:3200;
    r.push(Buffer.alloc(clean*32,4),false,held||mode==='audible',mode==='paused');
    r.answered(turn(2800,3800+clean,mode==='new-speaker'?2:1,true));
    if(mode==='late')r.reset();
    await new Promise(done=>setImmediate(done));
    assert.equal(enrolled.length,Number(mode==='good'||mode==='pair'||mode==='paused'||mode==='one-clean'),mode);
    if (mode==='pair'||mode==='mismatch'||mode==='paused'||mode==='one-clean')assert.deepEqual(checked,[8,4]);
    else if(mode==='reset-embed'||mode==='failed')assert.deepEqual(checked,[8]);
    else assert(checked.every(x=>x===4));
    if (mode==='pair'||mode==='paused'||mode==='one-clean')assert.deepEqual(enrolled[0],Buffer.concat([Buffer.alloc(1800*32,8),Buffer.alloc(clean*32,4)]));
    if(mode==='good')assert.deepEqual(enrolled[0],Buffer.alloc(clean*32,4));
  }
});

test('an unpaired returning voice needs a real answer, a distinct intervening speaker and a second matching sample',async t=>{
  for (const mode of ['match','waiting','weak','unknown','echo','camera','new-socket','no-middle','unanswered','equal']) {
    const enrolled=[];
    const tracker={push(){},close(){},pin(){assert.fail('never pin a continuous segment');},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:1,speakerId:'mix'}}],
      async embed(w){return {embedding:mode==='weak'&&w[0]===3?[.70,.714]:[1,0]};},
      watchActivity(){return {enroll:x=>enrolled.push(x),current(){},relation(){},close(){}};}};
    const evidence={between(a,b){return {peakDb:mode==='equal'||a<4000||a>=5800&&a<10000?-34:-19,voicedMs:b-a};}};
    const r=observeRoom({speakerTurns:true,tracker,evidence});
    t.after(()=>r.close());
    function speak(a,b,id,amplitude,epoch=1){
      r.push(Buffer.alloc((b-a)*32,amplitude),false,mode==='echo'&&a===4000);
      r.hear({start:a,end:b,text:'Hello',final:true,playing:mode==='echo'&&a===4000,
        utterance:{additions:{source:'livetranslate',speaker_epoch:epoch,speaker_id:id}}});
      return r.accepted('s'+a);
    }
    const other=speak(0,4000,1,1);
    r.aside(other);
    const voice=speak(4000,5800,mode==='unknown'?0:2,2);
    if(mode==='waiting')r.waiting(voice);else r.aside(voice);
    if(mode==='camera')r.reset();
    if(mode==='no-middle')r.push(Buffer.alloc(4200*32,1));else r.aside(speak(5800,10000,1,1));
    const answer=speak(10000,11500,2,3,mode==='new-socket'?2:1);
    assert.equal(enrolled.length,0);
    if(mode!=='unanswered')r.answered(answer);
    await new Promise(done=>setImmediate(done));
    assert.equal(enrolled.length,Number(mode==='match'||mode==='waiting'),mode);
    if(enrolled.length)assert.deepEqual(enrolled[0],Buffer.concat([Buffer.alloc(1800*32,2),Buffer.alloc(1500*32,3)]));
    assert(!voice.used);
  }
});

test('a confirmed lookup can prewarm a corroborated voice, never pin, and never reopen from an old request',async t=>{
  for (const mode of ['lookup','unused','stale','unrelated','ambiguous','weak','soft','delay','reset']) {
    const enrolled=[],opened=[];
    const tracker={push(){},close(){},pin(){assert.fail('unanswered lookup');},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:'one',speakerId:'mix'}}],
      async embed(b) {
        if(b[0]===2)return {embedding:mode==='ambiguous'?[1,0,0]:[0,0,1]};
        if(b[0]===3)return {embedding:mode==='weak'?[.50,.866,0]:[.68,.733,0]};
        return {embedding:[1,0,0]};
      },
      watchActivity(){return {enroll:x=>enrolled.push(x),current(){},relation(){},close(){},
        isolating:()=>false,overlap:at=>opened.push(at),frame:x=>x,suppressed:()=>true};}};
    const r=observeRoom({speakerTurns:true,tracker,evidence:{between(a,b){
      return {voice:true,voicedMs:b-a,peakDb:mode==='soft'?-45:-26};
    }}});
    t.after(()=>r.close());
    function turn(a,id,level) {
      r.push(Buffer.alloc(2200*32,level));
      r.hear({start:a,end:a+2200,text:'question',final:true,
        utterance:{additions:{speaker_id:id,source:'livetranslate'}}});
      return r.accepted('s'+a);
    }
    const first=turn(0,1,1);r.waiting(first);
    r.aside(turn(2200,2,2));
    const query=turn(4400,mode==='unrelated'?3:1,3);
    if (mode!=='unused')r.used(query);
    if (mode==='stale')turn(6600,2,2);
    r.lookup(query);
    if (mode==='reset')r.reset();
    await new Promise(done=>setImmediate(done));
    const warmed=['lookup','soft','delay'].includes(mode);
    assert.equal(enrolled.length,Number(warmed),mode);
    assert(!query.answered && !first.answered);
    if(mode==='delay')r.push(Buffer.alloc(8100*32));
    r.focused(Buffer.alloc(640),true,false);
    assert.equal(opened.length,Number(mode==='lookup'),mode);
    if(mode==='soft')assert(r.backgroundProbe());
  }
});

test('audible foreground protects a local pause only while isolated with fresh raw voice',t=>{
  let active=true,filtered=true,voicedMs=180;
  const room=observeRoom({speakerTurns:true,evidence:{between:()=>({voicedMs,peakDb:-22})},
    tracker:{push(){},close(){},pin(){},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'voice'}}],
      watchActivity:()=>({enroll(){},relation(){},current(){},close(){},
        isolating:()=>active,audible:(start,end)=>filtered && end-start>180})}});
  t.after(()=>room.close());
  assert(!room.audibleProbe(-500));
  for(const start of [0,2000]){
    room.push(Buffer.alloc(2000*32,11));
    room.hear({start,end:start+2000,text:'line',final:true,utterance:{additions:{speaker_id:1}}});
    room.answered(room.accepted('q'+start));
  }
  assert(room.audibleProbe(3700));
  assert(!room.referenceSpeaking(3700));
  assert(!room.audibleProbe(3990));
  active=false;
  assert(!room.audibleProbe(3700));
  active=true;filtered=false;
  assert(!room.audibleProbe(3700));
  filtered=true;voicedMs=60;
  assert(!room.audibleProbe(3700));
  voicedMs=200;room.reset();
  assert(!room.audibleProbe(3700));
});

test('a newly confirmed caller can maintain an existing separation, never open one from scratch',t=>{
  let relation='reference', focused=false, ended=false;
  const times=[];
  const tracker={push(){},pin(){},close(){},overlaps(){return [];},
    watchActivity(){return {enroll(){},frame(pcm){return pcm;},isolating:()=>focused,ended:()=>ended,
      overlap:at=>times.push(at),current:()=>relation,relation:()=>relation,close(){}};}};
  const room=observeRoom({speakerTurns:true,tracker});
  t.after(()=>room.close());
  function turn(start){
    room.push(Buffer.alloc(64000),false,false);
    room.hear({start,end:start+1600,text:'a',final:true,utterance:{additions:{source:'livetranslate',speaker_id:1}}});
    const item=room.accepted('s'+start);
    room.retainFocus(item);
    return item;
  }
  const prior=turn(0);
  assert.deepEqual(times,[]);
  focused=true;
  turn(2000);
  assert(room.referenceSpeaking(3600));
  room.retainFocus(prior);
  assert.deepEqual(times,[4000]);
  relation='other';
  turn(4000);
  assert(!room.referenceSpeaking(5600));
  assert(!room.referenceEnded(5600));
  ended=true;
  assert(room.referenceEnded(5600));
  relation='reference';
  const current=turn(6000);
  room.push(Buffer.alloc(70000),false,false);
  room.retainFocus(current);
  assert.deepEqual(times,[4000,8000]);
  focused=false;
  assert(!room.referenceEnded(8000));
});

test('only confirmed, distinct and answered turns supply a reference, never a cloud id or a draft',t=>{
  const enrolled=[];
  let relation,live;
  const tracker={push(){},pin(){},close(){},
    overlaps(start,end){return [{ms:end-start,segment:{id:start,speakerId:'first'}}];},
    watchActivity(){return {enroll:b=>enrolled.push(b),frame(pcm){return pcm;},isolating(){return false;},current:()=>live,relation:()=>relation,
      close(){}};}};
  const room=observeRoom({speakerTurns:true,tracker});
  t.after(()=>room.close());
  const chunk=Buffer.alloc(32000*2,1);
  function next(start,text) {
    room.push(chunk,false,false);
    const v={start,end:start+1600,text,utterance:{additions:{source:'livetranslate',speaker_id:1}}};
    room.hear({...v,final:false});
    room.hear({...v,final:true});
    const r=room.accepted('t'+start);
    const m={role:'user',content:text};
    room.remember(m,r);
    return [r,m];
  }
  const [initial]=next(0,'Hello');
  room.answered(initial);
  const [unused]=next(2000,'Bonjour');
  room.aside(unused);
  assert.deepEqual(enrolled,[]);
  const [accepted]=next(4000,'你好啊');
  room.answered(accepted);
  assert.deepEqual(enrolled.map(b=>b.length),[3200*32]);
  relation='reference';
  const [target,message]=next(6000,'何時ですか？');
  assert.equal(room.content(message),'何時ですか？');
  room.hear({start:8000,end:8800,final:false,text:'Salut'});
  live='other';
  assert(room.changed(target));
  live='reference';
  assert(!room.changed(target));
  relation='other';
  const [,other]=next(8000,'Au revoir.');
  assert(room.changed(target,true));
  assert(room.content(other).includes('声线不同'));
  assert(room.content(other).includes('Au revoir.'));
  assert.equal(other.content,'Au revoir.');
  assert.equal(enrolled.length,1);
});

test('pairing after an early mixed segment preserves only a twice corroborated meter and can rearm',async t=>{
  for (const mode of ['both','one','different']){
    const workers=[],pins=[],sent=[];
    let id='early', relation;
    const room=observeRoom({speakerTurns:true,upload:b=>sent.push(b.length),
      tracker:{push(){},pin:v=>pins.push(v),close(){},async verifyWindow(){return id;},
        overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:id}}],
        watchActivity(){
          const w={samples:[],enroll(p){w.samples.push(p.length);},current(){},relation:()=>relation,
            drain:()=>Buffer.alloc(64),close(){w.closed=true;}};
          workers.push(w);return w;
        }}});
    t.after(()=>room.close());
    let end=0;
    async function speak(ms) {
      const start=end;end+=ms;
      room.push(Buffer.alloc(ms*32));
      room.hear({start,end,text:'speech',final:true,utterance:{additions:{speaker_id:id==='early'?1:2}}});
      room.answered(room.accepted('s'+end));
      await new Promise(resolve=>setImmediate(resolve));
    }
    await speak(3600);
    assert.deepEqual(workers[0].samples,[3600*32]);
    id='confirmed';
    relation=mode==='both'?'reference':'other';
    await speak(1900);
    relation=mode==='different'?'other':'reference';
    await speak(2000);
    assert.deepEqual(pins,['confirmed']);
    assert.deepEqual(sent,mode==='both'?[]:[64]);
    assert.equal(workers.length,mode==='both'?1:2);
    assert.equal(Boolean(workers[0].closed),mode!=='both');
    relation=undefined;
    await speak(3200);
    assert.deepEqual(workers.at(-1).samples,[32*(mode==='both'?3600:3200)]);
  }
});

test('re-pairing can warm a fresh reference from the confirmed answer, never the discarded audio',async t=>{
  for (const mode of ['clear','unknown','one-match','short','late','reset','mixed','older','echo','other']) {
    let id='early',relation,level,at=0,checks=0;
    const workers=[],pins=[];
    const room=observeRoom({speakerTurns:true,tracker:{
      push(){},pin:v=>pins.push(v),close(){},async verifyWindow(sample) {
        if (id==='early')return id;
        assert.equal(sample.length,1500*32);
        assert.deepEqual([...new Set(sample)],[3]);
        return ++checks===2 && mode==='one-match'?'early':id;
      },
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:id}}],
      watchActivity(){
        const w={samples:[],enroll:p=>w.samples.push(Buffer.from(p)),current(){},relation:()=>relation,
          balance:()=>level,isolating:()=>true,drain:()=>Buffer.alloc(0),close(){w.closed=true;}};
        workers.push(w);return w;
      }}});
    t.after(()=>room.close());
    const flush=()=>new Promise(done=>setImmediate(done));
    function final(ms,n) {
      const start=at;at+=ms;
      room.push(Buffer.alloc(ms*32,n));
      room.hear({start,end:at,text:'line',final:true,utterance:{additions:{speaker_id:id==='early'?1:2}}});
      return room.accepted('s'+at);
    }
    room.answered(final(3400,1));
    await flush();
    assert.equal(workers[0].samples.length,1);
    id='confirmed';relation='overlap';
    room.answered(final(2000,2));
    relation=mode==='other'?'other':'reference';level=mode==='unknown'?undefined:'clear';
    if (mode==='echo')room.playbackStarted('previous');
    const q=final(mode==='short'?2300:3500,3);
    if (mode==='late')room.push(Buffer.alloc(8100*32));
    if (mode==='mixed')q.sections=[{text:'a'},{text:'b'}];
    if (mode==='older')final(1300,4);
    room.answered(q);
    if (mode==='reset')room.reset();
    await flush();
    assert.deepEqual(pins,['confirmed'],mode);
    assert.equal(workers[0].closed,true);
    assert.equal(workers[1].samples.length,Number(mode==='clear'),mode);
    if (mode==='clear')assert(workers[1].samples[0].equals(Buffer.alloc(3500*32,3)));
  }
});

test('a confirmed overlap reopens focus during an audible reply without a pinned identity',async t=>{
  let relation,level=-22,quiet=true,clock=0;
  const times=[];
  const room=observeRoom({speakerTurns:true,evidence:{between:()=>({peakDb:level,voice:true,voicedMs:200})},
    tracker:{push(){},pin(){assert.fail('no second segment');},close(){},async verifyWindow(){return 'mixed';},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:1,speakerId:'mixed'}}],
      watchActivity:()=>({enroll(){},current(){},relation:()=>relation,suppressed:()=>quiet,
        isolating:()=>false,frame:x=>x,overlap:t=>times.push(t),close(){}})}});
  t.after(()=>room.close());
  function add(id,span=1800){
    const start=clock;
    clock+=span;
    room.push(Buffer.alloc(span*32));
    room.hear({start,end:clock,text:'line',final:true,utterance:{additions:{speaker_id:id}}});
    return room.accepted('q'+clock);
  }
  const frame=Buffer.alloc(20*32);
  room.answered(add(1,3600));
  await new Promise(done=>setImmediate(done));
  room.focused(frame,true,true);
  relation='overlap';
  const guest=add(2);
  room.focused(frame,true,true);
  room.answered(guest);
  room.focused(frame,true,false);
  room.focused(frame,false,true);
  quiet=false;room.focused(frame,true,true);
  quiet=true;level=-48;room.focused(frame,true,true);
  assert.deepEqual(times,[]);
  level=-23;room.focused(frame,true,true);
  assert.deepEqual(times,[5400]);
  relation='other';room.answered(add(2));room.focused(frame,true,true);
  assert.deepEqual(times,[5400]);
});

test('before a pair a first background needs a reference reply and a fresh suppressed second voice',async t=>{
  let live,relation,quiet;
  const calls=[];
  const room=observeRoom({speakerTurns:true,evidence:{between:()=>({peakDb:-24,voice:true,voicedMs:280})},
    tracker:{push(){},close(){},pin(){assert.fail();},async verifyWindow(){return 'one';},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:'a',speakerId:'one'}}],
      watchActivity(){return {enroll(){},current:()=>live,relation:()=>relation,suppressed:()=>quiet,
        frame:x=>x,isolating:()=>false,overlap:t=>calls.push(t),close(){}};}}});
  t.after(()=>room.close());
  const say=(start,end)=>{
    room.push(Buffer.alloc(32*(end-start)));
    room.hear({start,end,text:'line',final:true,utterance:{additions:{speaker_id:1}}});
    room.answered(room.accepted(String(start)));
  };
  say(0,3600);
  await new Promise(done=>setImmediate(done));
  relation='reference';
  say(3600,5100);
  const focus=()=>room.focused(Buffer.alloc(640),true,true);
  assert.equal(room.multiple(),false);
  live='other';quiet=false;focus();
  live='reference';quiet=true;focus();
  live=undefined;focus();
  assert.deepEqual(calls,[]);
  live='other';focus();
  assert.deepEqual(calls,[5100]);
});

test('quiet before a new voice cannot isolate its first words during an Ultra reply',async t=>{
  for (const mode of ['quiet','continuous','clear','hole','late','error','reset','classic']) {
    const history=activityLog(), starts=[];
    let relation,at=0,from=0;
    const room=observeRoom({speakerTurns:true,preserveMix:true,guardEnrollment:mode!=='classic',
      evidence:{between:(a,b)=>{
        const voicedMs=Math.max(0,b-Math.max(a,from));
        return {voice:voicedMs>=100,voicedMs,peakDb:voicedMs?-20:-67};
      }},
      tracker:{push(){},pin(){},close(){},async verifyWindow(){return 'one';},
        overlaps:(a,b)=>[{ms:b-a,segment:{id:'a',speakerId:'one'}}],
        watchActivity:()=>({...history,enroll(){},current:()=> 'other',relation:()=>relation,
          isolating:()=>starts.length>0,frame:x=>x,overlap:now=>starts.push(now),close(){},
          balance(a,b,read) {
            if (mode==='error') throw new Error('audio window expired');
            return history.balance(a,b,read);
          }})}});
    t.after(()=>room.close());
    function say(ms) {
      const start=at;at+=ms;
      room.push(Buffer.alloc(ms*32,12));
      room.hear({start,end:at,text:'line',final:true,utterance:{additions:{speaker_id:1}}});
      room.answered(room.accepted('q'+at));
    }
    say(3600);
    await new Promise(done=>setImmediate(done));
    relation='reference';say(1800);
    room.playbackStarted('reply');
    from=at+1440;
    const duration=mode==='quiet' || mode==='classic'?1560:3000;
    for (let offset=-1440;offset<duration;offset+=20) {
      const raw=Buffer.alloc(640,offset<0?0:12);
      at+=20;
      room.push(raw,mode==='reset' && offset===1260,true);
      if (at%60===0 && !(mode==='hole' && offset===1180) && !(mode==='late' && offset>1300)) {
        const clear=mode==='clear' && offset>=0 && offset<2340;
        history.add(at,clear?.95:.02,!clear,clear?1e7:0);
      }
      assert.equal(room.focused(raw,true,true),raw);
    }
    if (mode==='continuous') assert(starts.length===1 && starts[0]-from>=1700);
    else if (mode==='classic') assert(starts.length===1 && starts[0]-from<=160);
    else assert.deepEqual(starts,[],mode);
  }
});

test('simultaneous voices start focus during the question only with a fresh independent caller match',t=>{
  let events,live,relation,voiced=true,isolating=false;
  const started=[],pauses=[];
  const r=observeRoom({speakerTurns:true,evidence:{between:()=>({voice:voiced,voicedMs:200})},
    pauseAsr:(...args)=>pauses.push(args),tracker:{push(){},pin(){},close(){},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'p'}}],
      watchActivity(){return {current:()=>live,relation:()=>relation,isolating:()=>isolating,
        overlap:at=>started.push(at),enroll(){},close(){}};},
      watchEnds:e=>{events=e;return {close(){},push(){}};}}});
  t.after(()=>r.close());
  function turn(start){
    r.push(Buffer.alloc(1800*32));
    r.hear({start,end:start+1800,text:'line',final:true,utterance:{additions:{speaker_id:1}}});
    r.answered(r.accepted('s'+start));
  }
  turn(0);live='reference';events.onOverlap(1800);
  turn(1800);
  r.push(Buffer.alloc(1800*32));
  events.onOverlap(5200);events.onOverlap(5420);
  voiced=false;events.onOverlap(5400);
  voiced=true;isolating=true;events.onOverlap(5400);
  isolating=false;live=undefined;events.onOverlap(5400);
  live='other';relation='reference';events.onOverlap(5400);
  assert.deepEqual(started,[]);
  live=undefined;events.onOverlap(5340);
  live='reference';relation=undefined;events.onOverlap(5400);
  assert.deepEqual(started,[5400,5400]);
  r.reset();events.onOverlap(5400);
  assert.deepEqual(started,[5400,5400]);
  assert.deepEqual(pauses,[]);
});

test('one presence score cannot fold a distinct ASR voice into a paired caller',t=>{
  const events=[];
  let clock=0, relation;
  const room=observeRoom({speakerTurns:true,report:e=>events.push(e),
    tracker:{push(){},pin(){},close(){},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'sameLocal'}}],
      watchActivity:()=>({enroll(){},current(){},relation:()=>relation,close(){}})}});
  t.after(()=>room.close());
  function add(code) {
    const start=clock;
    room.push(Buffer.alloc(2000*32));clock+=2000;
    room.hear({start,end:clock,text:'hello',final:true,utterance:{
      additions:{source:'livetranslate',speaker_id:code}}});
    return room.accepted('s'+start);
  }
  room.answered(add(1));room.answered(add(1));
  assert(events.some(e=>e.kind==='paired'));
  relation='reference';
  const visitor=add(2);
  assert.equal(visitor.person,2);
  assert.equal(visitor.activity,undefined);
  const msg={role:'user',content:'hello'};
  room.remember(msg,visitor);
  assert.match(room.content(msg),/说话人 B：hello/);
  assert.equal(msg.content,'hello');
  assert.equal(add(1).activity,'reference');
  assert.equal(events.filter(e=>e.via==='conflict').length,1);
});

test('a local level contrast accompanies the affected words without changing speaker numbers or authority',t=>{
  for(const mode of ['pair','early','same','open','stale','partial','late','reset','unrelated']){
    let clock=0,relation,level,isolating=true;
    const room=observeRoom({speakerTurns:true,tracker:{push(){},pin(){},close(){},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'local'}}],
      watchActivity:()=>({enroll(){},current(){},relation:()=>relation,close(){},
        isolating:()=>isolating,balance:(a,b,read)=>{
          assert.equal(read(a,b).length,(b-a)*32);
          return level;
        }})}});
    t.after(()=>room.close());
    function add(code,text,delay=0){
      const start=clock;clock+=1800;
      room.push(Buffer.alloc((1800+delay)*32,1));
      const u={start,end:clock,text,utterance:{additions:{speaker_id:code}}};
      room.hear({...u,final:false});
      assert(!['weak','clear'].includes(room.activityCue(true)));
      clock+=delay;
      room.hear({...u,final:true});
      const v=room.accepted('s'+clock),m={role:'user',content:text};
      room.remember(m,v);return [v,m];
    }
    room.answered(add(1,'a')[0]);room.answered(add(1,'b')[0]);
    isolating=mode!=='open';
    level=mode==='early'?undefined:'weak';relation='overlap';
    const [prev,p]=add(1,'bonjour',mode==='stale'?2600:0);
    assert.equal(prev.person,1);
    assert.equal(room.content(p).includes('参考声线很弱'),!['early','open','stale'].includes(mode));
    if(mode==='reset')room.reset();
    if(mode==='unrelated'){room.push(Buffer.alloc(32000));clock+=1000;}
    level=mode==='partial'?undefined:'clear';relation='reference';
    const [now,m]=add(mode==='same'?1:2,'你好',mode==='late'?2600:0);
    assert.equal(now.person,mode==='same'?1:2);
    assert.equal(room.content(m).includes('参考声线清晰'),mode==='pair',mode);
    assert.equal(m.content,'你好');
    if(mode==='pair'){
      const joined={role:'user',content:room.joined(now.id,prev,p.content,(a,b)=>a+' '+b)};
      room.remember(joined,now);
      assert.match(room.content(joined),/未区分.*参考声线很弱.*bonjour.*\n说话人 B.*参考声线清晰.*你好/);
      assert.equal(joined.content,'bonjour 你好');
    }
  }
});

test('a kept continuation preserves the acoustic reference only for its original playing reply',t=>{
  for (const mode of ['kept','pending','new-playback','wrong-id','unrelated','prior-voice','unverified',
    'no-mix','quiet','outside-playback','old','handoff','other','reset','stopped','no-id']) {
    const openings=[];
    let at=0,live,quiet=false;
    const room=observeRoom({speakerTurns:true,evidence:{between:()=>({
      voice:mode!=='quiet',voicedMs:mode==='quiet'?0:240,peakDb:-24})},
      tracker:{push(){},pin(){},close(){},
        overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'caller'}}],
        watchActivity:()=>({enroll(){},current(){},relation:()=>live,close(){},frame:x=>x,
          suppressed:()=>quiet,isolating:()=>false,overlap:t=>openings.push(t)})}});
    t.after(()=>room.close());
    function turn(playing=false) {
      const start=at;
      at+=2000;room.push(Buffer.alloc(2000*32));
      room.hear({start,end:at,playing,text:'line',final:true,utterance:{additions:{speaker_id:1}}});
      return room.accepted('t'+at);
    }
    room.answered(turn());room.answered(turn());
    live='overlap';
    const prior=turn();
    room.answered(prior,mode==='wrong-id'?'another':mode==='no-id'?undefined:'reply');
    if(mode==='prior-voice')prior.person=2;
    room.playbackStarted('reply');
    if(mode==='unrelated')room.aside(turn(true));
    live=mode==='unverified'?undefined:mode==='other'?'other':'reference';
    const last=turn(mode!=='outside-playback');
    if(mode==='handoff')last.handoff=true;
    if(mode!=='pending')room.aside(last);
    if(mode==='old')room.push(Buffer.alloc(13000*32));
    if(mode==='new-playback')room.playbackStarted('next');
    if(mode==='reset')room.reset();
    quiet=mode!=='no-mix';
    room.focused(Buffer.alloc(640),true,mode!=='stopped');
    assert.equal(openings.length,Number(mode==='kept'),mode);
    assert.ok(!last.answered);
  }
});

test('conflicting names do not erase a fresh presence signal when playback outlasts a gap',t=>{
  for (const mode of ['ready','quiet','open','ignored','paused','stale','cold']) {
    const openings=[];
    let at=0,live,inMix=false;
    const room=observeRoom({speakerTurns:true,evidence:{between:(a,b)=>({
      voice:mode!=='quiet',voicedMs:mode==='quiet'?0:b-a,peakDb:-24})},
      tracker:{push(){},pin(){},close(){},
        overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'same'}}],
        watchActivity:()=>({enroll(){},current(){},relation:()=>live,close(){},frame:x=>x,
          suppressed:()=>mode!=='open',isolating:()=>inMix,overlap:t=>openings.push(t)})}});
    t.after(()=>room.close());
    function turn(id) {
      const start=at;
      at+=2000;room.push(Buffer.alloc(2000*32));
      if (mode==='stale' && id===2)room.push(Buffer.alloc(2500*32));
      room.hear({start,end:at,text:'line',final:true,utterance:{additions:{speaker_id:id}}});
      return room.accepted('t'+at);
    }
    room.answered(turn(1));room.answered(turn(1));
    live='reference';inMix=mode!=='cold';
    const last=turn(2);
    const m={role:'user',content:'line'};
    room.remember(m,last);
    const present=!['cold','stale'].includes(mode);
    assert.equal(room.activityCue(false,last),present?'present':undefined,mode);
    assert.equal(room.content(m).includes('同一段也检测到参考声线，文字归属不确定'),present,mode);
    assert.match(room.content(m),/^说话人 B/);
    assert.doesNotMatch(room.content(m),/声线相符|声线清晰/);
    assert.equal(m.content,'line');
    if (mode==='ignored')room.aside(last);else room.answered(last);
    assert.equal(last.person,2);
    assert.equal(last.activity,undefined);
    inMix=false;
    room.focused(Buffer.alloc(640),true,mode!=='paused');
    assert.equal(openings.length,Number(mode==='ready'),mode);
  }
});

test('a same-number continuation keeps uncertain presence on the exact span that was measured',t=>{
  let at=0, isolated=false;
  const room=observeRoom({speakerTurns:true,tracker:{push(){},pin(){},close(){},
    overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'same'}}],
    watchActivity:()=>({enroll(){},current(){},relation:()=>isolated?'reference':undefined,
      close(){},isolating:()=>isolated})}});
  t.after(()=>room.close());
  function turn(code,text){
    const start=at;at+=2000;
    room.push(Buffer.alloc(64000));
    room.hear({start,end:at,text,final:true,utterance:{additions:{speaker_id:code}}});
    return room.accepted('t'+at);
  }
  room.answered(turn(1,'one'));room.answered(turn(1,'two'));
  isolated=true;
  const first=turn(2,'bonjour');
  isolated=false;
  const next=turn(2,'hello');
  const msg={role:'user',content:room.joined(next.id,first,'bonjour',(a,b)=>a+' '+b)};
  room.remember(msg,next);
  assert.match(room.content(msg),/^说话人 B.*文字归属不确定.*bonjour *\n说话人 B：hello$/);
  assert.equal(msg.content,'bonjour hello');
  assert.equal(next.activity,undefined);
  assert.equal(next.person,2);
});

test('the filtered source cue stays with the other speaker, including a rejoined span',t=>{
  for (const mode of ['focus','gap','late','same','unknown']) {
    let at=0;
    const room=observeRoom({speakerTurns:true,
      tracker:{push(){},close(){},pin(){},
        overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'local'}}],
        watchActivity:()=>({enroll(){},current(){},relation(){},close(){},isolating:()=>mode!=='gap'})}});
    t.after(()=>room.close());
    function span(code,text,late=false){
      const start=at;at+=1800;
      room.push(Buffer.alloc((1800+(late?2500:0))*32));
      room.hear({start,end:at,text,final:true,utterance:{
        additions:{source:'livetranslate',speaker_id:code}}});
      return room.accepted('t'+at);
    }
    room.answered(span(1,'a'));room.answered(span(1,'b'));
    const earlier=span(1,'bonjour');
    const now=span(mode==='same'?1:mode==='unknown'?undefined:2,'hello',mode==='late');
    const part={role:'user',content:'hello'};
    room.remember(part,now);
    assert.equal(room.content(part).includes('分离主讲人 A'),mode==='focus',mode);
    assert.equal(part.content,'hello');
    const msg={role:'user',content:room.joined(now.id,earlier,'bonjour',(a,b)=>a+' '+b)};
    room.remember(msg,now);
    const value=room.content(msg);
    assert.equal(value.includes('分离主讲人 A'),mode==='focus',mode);
    if(mode==='focus')assert.match(value,/bonjour.*\n说话人 B.*分离主讲人 A.*hello/);
    assert.equal(msg.content,'bonjour hello');
    assert(!room.activityCue(true));
  }
});

test('a continuing background can release a keep, never a caller correction or a stale decision',t=>{
  let voice, tail, local='caller', voicedMs=280, clock=0;
  const tracker={push(){},pin(){},close(){},
    overlaps:(start,end)=>[{ms:end-start,segment:{id:start,speakerId:local}}],
    watchActivity(){return {enroll(){},current:()=>tail,relation:()=>voice,close(){}};}};
  const room=observeRoom({tracker,speakerTurns:true,evidence:{between:()=>({voicedMs})}});
  t.after(()=>room.close());
  function turn(text,final=true) {
    const start=clock;
    room.push(Buffer.alloc(1600*32,1),false,false);
    clock+=1600;
    room.hear({start,end:clock,text,final,utterance:{additions:{speaker_id:local==='caller'?1:2}}});
    if (final) return room.accepted(String(start));
  }
  room.answered(turn('one'));
  room.answered(turn('two'));
  local='guest';
  voice=tail='other';
  const prior=turn('other voice');
  assert.equal(room.backgroundTail(prior),true);
  voicedMs=0;
  assert.equal(room.backgroundTail(prior),false);
  voicedMs=300;
  tail='reference';
  assert.equal(room.backgroundTail(prior),false);
  tail='other';
  local='caller';voice='reference';
  turn('a correction',false);
  assert.equal(room.backgroundTail(),false);
  assert.equal(room.backgroundTail(prior),false);
  const caller=turn('a correction');
  assert.equal(room.backgroundTail(caller),false);
  assert.equal(room.backgroundTail(prior),false);
  const content=room.joined(caller.id,prior,prior.text,(a,b)=>a+' '+b);
  const msg={role:'user',content};
  room.remember(msg,caller);
  assert.match(room.content(msg),/声线不同.*other voice[\s\S]*声线相符.*a correction/);
  assert.equal(msg.content,'other voice a correction');
  room.reset();
  assert.equal(room.backgroundTail(prior),false);
});

test('after a camera handoff fresh caller audio can enroll again, never old samples or camera speech',t=>{
  for (const paired of [false,true]) {
    const enrolled=[],closed=[],pinned=[];
    let id=0,at=0,local='caller';
    const tracker={push(){},pin:l=>pinned.push(l),close(){},
      overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:local}}],
      watchActivity(){
        const generation=++id;
        return {enroll:pcm=>enrolled.push([generation,...new Set(pcm)]),
          relation(){},current(){},close:()=>closed.push(generation)};
      }};
    const room=observeRoom({tracker,speakerTurns:true});
    t.after(()=>room.close());
    const say=value=>{
      room.push(Buffer.alloc(1600*32,value),false,false);
      room.hear({start:at,end:at+1600,text:'spoken',final:true,
        utterance:{additions:{source:'livetranslate',speaker_id:local==='caller'?1:2}}});
      room.answered(room.accepted('turn-'+at));
      at+=1600;
    };
    say(1);
    if (paired) say(2);
    assert.equal(enrolled.length,paired?1:0);
    room.reset();
    room.push(Buffer.alloc(2400*32,9),true,false);at+=2400;
    if (paired) {
      local='guest';say(3);say(4);local='caller';
      assert.equal(enrolled.length,1);
    }
    say(5);
    assert.equal(enrolled.length,paired?1:0);
    say(6);
    assert.deepEqual(enrolled.at(-1),[2,5,6]);
    assert.deepEqual(pinned,['caller']);
    assert.deepEqual(closed,[1]);
    room.close();
    assert.deepEqual(closed,[1,2]);
  }
});

test('an old pending verification cannot enroll the replacement camera generation',async t=>{
  const enrolled=[],checks=[];
  const tracker={push(){},close(){},pin(){},
    overlaps:(a,b)=>[{ms:b-a,segment:{id:a,speakerId:'caller'}}],
    verifyWindow(){const check=Promise.withResolvers();checks.push(check);return check.promise;},
    watchActivity:()=>({enroll:b=>enrolled.push(b[0]),current(){},relation(){},close(){}})};
  const r=observeRoom({tracker,speakerTurns:true});
  t.after(()=>r.close());
  for (const start of [0,3500]) {
    if (start) r.reset();
    r.push(Buffer.alloc(3500*32,start?2:1),false,false);
    r.hear({start,end:start+3400,text:'spoken',final:true,utterance:{additions:{speaker_id:1}}});
    r.answered(r.accepted(String(start)));
  }
  assert.equal(checks.length,2);
  checks[0].resolve('caller');checks[1].resolve('caller');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(checks.length,3);
  checks[2].resolve('caller');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(enrolled,[2]);
});

test('a room failure with audio in flight flushes raw exactly once before direct passthrough',()=>{
  const raw=Buffer.alloc(32*40,7), uploads=[];
  const room=observeRoom({speakerTurns:true,upload:pcm=>uploads.push(pcm),tracker:{
    watchActivity:()=>({frame:()=>Buffer.alloc(0),isolating:()=>true,drain:()=>raw,close(){}}),
    push(){throw Error('offline');},close(){},
  }});
  assert.equal(room.focused(raw).length,0);
  room.push(raw);
  const next=Buffer.alloc(640,3);
  assert.equal(room.focused(next),next);
  room.push(next);
  room.close();
  assert.deepEqual(uploads,[raw]);
});

test('only the speaker-aware recognizer can attach a configured isolator',()=>{
  let enabled=0;
  const tracker={watchActivity:()=>{enabled++;return {close(){}};},close(){},push(){}};
  for (const speakerTurns of [undefined,false,true]) {
    const room=observeRoom({speakerTurns,tracker});
    room.close();
    assert.equal(enabled,Number(!!speakerTurns));
  }
});

test('the near-voice probe needs several voiced bins and a sustained lower baseline',()=>{
  for (const mode of ['clean','spike','quiet','low','missing','thin']) {
    const evidence={between:(a,b)=>{
      const loud=a>=(mode==='spike'?3920:3760);
      const voiced=mode==='quiet' && !loud ? 0 : mode==='thin' ? 20 : b-a;
      return {voice:voiced>=100,voicedMs:voiced,peakDb:mode==='missing'?null:loud ? (mode==='low'?-24:-20) : -28};
    }};
    assert.equal(sustainedRise(evidence,4000),mode==='clean');
    assert.equal(sustainedRise(evidence,3500),false);
  }
});
test('temporary raw mic probe keeps time through delayed separator estimates and never doubles the mic',t=>{
  const x=meter(t);
  x.reply('OK');
  x.send(60,3);x.reply(x.answer());
  x.watch.overlap(60);
  x.send(60,4);
  x.send(60,5,false,true);
  x.reply(Buffer.concat([x.answer(7,.1),x.answer(7,.1)]));
  x.send(60,6,false,true);x.reply(x.answer(7,.1));
  const a=Buffer.concat(x.delivered);
  assert.deepEqual(a,Buffer.concat([3,4,5,6].map(n=>Buffer.alloc(60*32,n))));
  assert.equal(x.watch.isolating(240),true);
  x.send(60,3);x.reply(x.answer(9,.96));
  const b=Buffer.concat([...x.delivered,x.watch.drain()]);
  assert.equal(b.length,300*32);
  assert.equal(b[242*32],9);
});

test('a reply to a different live voice suspends isolation, drains once and requires a new overlap',t=>{
  const x=meter(t);
  x.reply('OK');
  x.watch.overlap(0); x.send(60,3);
  assert.equal(x.delivered.length,0);
  x.watch.exchange(60,'other');
  assert.equal(x.watch.isolating(60),false);
  x.watch.overlap(60);x.send(60,4);
  assert.deepEqual(Buffer.concat(x.delivered),Buffer.concat([Buffer.alloc(60*32,3),Buffer.alloc(60*32,4)]));
  x.reply(x.answer()); x.reply(x.answer());
  x.watch.overlap(120);
  assert.equal(x.watch.isolating(120),false);
  x.watch.exchange(120,'reference');
  assert.equal(x.watch.isolating(120),false);
  x.watch.overlap(120);
  assert.equal(x.watch.isolating(120),true);
  x.watch.exchange(120,'other');
  x.watch.overlap(6000);
  assert.equal(x.watch.isolating(6000),false);
  assert.equal(x.watch.isolating(13000),false);
  x.watch.overlap(13000);assert.equal(x.watch.isolating(13000),true);
  assert.equal(Buffer.concat(x.delivered).length,120*32);
});

test('a foreground burst in a weak bed stays isolated only if it is already audible on the reference channel',()=>{
  for(const mode of ['present','absent','returns','disabled']){
    const passes=[],markers=[];
    let confirmed=mode==='present';
    const room=observeRoom({speakerTurns:true,preserveMix:true,guardEnrollment:mode!=='disabled',
      evidence:{between(a,b){return {voice:true,voicedMs:b-a,peakDb:a>=3760?-15:-27};}},
      tracker:{push(){},close(){},watchActivity(){return {isolating:()=>true,balance:()=>'weak',
        returning:()=>confirmed,frame(p,at,quiet,pass){passes.push(pass);return p;},current(){},close(){}};}},
      report:e=>markers.push(e.via)});
    room.push(Buffer.alloc(4000*32));
    room.focused(Buffer.alloc(20*32));
    assert.equal(passes[0],mode!=='present',mode);
    if(mode==='returns'||mode==='disabled')confirmed=true;
    room.push(Buffer.alloc(160*32));room.focused(Buffer.alloc(20*32));
    assert.equal(passes[1],mode==='absent'||mode==='disabled',mode);
    assert.equal(markers.includes('near-return'),mode==='returns');
    room.close();
  }
});

test('fresh reference confirmation uses contiguous, audible, independently positive frames',()=>{
  for(const mode of ['yes','late','stale','blank','low','gap','few','inaudible']){
    const h=activityLog();
    for(let k=0;k<3;k++){
      if(mode==='few'&&k===0)continue;
      h.add(120+60*k+(mode==='gap'&&k===2?20:0),mode==='low'&&k===1?.25:.87,
        mode==='blank',mode==='inaudible'?1:500000);
    }
    assert.equal(h.returning(mode==='stale'?440:mode==='late'?200:300),mode==='yes',mode);
  }
});

test('during playback only a device yield with independent rise and weak extraction can expose a new voice',()=>{
  for(const mode of ['yield','rendering','unknown','same','single','echo','disabled','level']){
    const passes=[],markers=[];
    const room=observeRoom({speakerTurns:true,preserveMix:true,guardEnrollment:mode!=='disabled',
      evidence:{between(a,b){return {voice:true,voicedMs:b-a,peakDb:a>=3760 && mode!=='level'?-15:-27};}},
      tracker:{push(){},close(){},watchActivity(){return {isolating:()=>true,
        balance:()=>mode==='unknown'?undefined:mode==='single'?'clear':'weak',
        returning:()=>mode==='same',frame(p,at,q,pass){passes.push(pass);return p;},current(){},close(){}};}},
      report:e=>markers.push(e.via)});
    const before=mode==='echo'?60:240;
    room.push(Buffer.alloc((4000-before)*32),false,true,false);
    room.push(Buffer.alloc(before*32),false,true,true);
    room.focused(Buffer.alloc(20*32),true,true,mode!=='rendering');
    assert.equal(passes[0],mode==='yield',mode);
    assert.equal(markers.includes('yield-mix'),mode==='yield');
    room.push(Buffer.alloc(200*32),false,true,false);
    room.focused(Buffer.alloc(20*32),true,true,false);
    assert.equal(passes[1],mode==='yield');
    room.push(Buffer.alloc(1000*32),false,true,false);
    room.focused(Buffer.alloc(20*32),true,true,false);
    assert.equal(passes[2],false);
    room.close();
  }
});

test('a short guest burst can straddle a fresh device pause without replaying a sample',()=>{
  for(const mode of ['straddle','old','absent','seam']){
    let sent=0,pass=false;
    const room=observeRoom({speakerTurns:true,preserveMix:true,guardEnrollment:true,
      evidence:{between(a,b){return {voice:true,voicedMs:b-a,peakDb:a>=3520 && b<=3760?-13:-28};}},
      tracker:{push(){},close(){},watchActivity(){return {isolating:()=>true,balance:()=>'weak',
        frame(p,at,q,on){pass=on;sent+=p.length;return p;},current(){},close(){}};}}});
    const delay=mode==='old'?360:200;
    if(mode==='seam'){room.push(Buffer.alloc(2400*32));room.reset();}
    room.push(Buffer.alloc((4000-delay-(mode==='seam'?2400:0))*32),false,true,false);
    room.push(Buffer.alloc(delay*32),false,true,true);
    const p=Buffer.alloc(640);
    assert.equal(room.focused(p,true,true,mode!=='absent'),p);
    assert.equal(pass,mode==='straddle',mode);
    assert.equal(sent,640);
    room.close();
  }
});

test('a fresh interrupted pickup protects only its own reversible device probe, with post-AEC voice',()=>{
  for (const mode of ['fresh','late','stale','new','resumed','short','wave','return']) {
    let voice=true,returning=false;
    const room=observeRoom({speakerTurns:true,preserveMix:true,guardEnrollment:true,
      evidence:{between(a,b){return {voice,voicedMs:voice?b-a:0,peakDb:a>=3760?-15:-29};}},
      tracker:{push(){},close(){},watchActivity(){return {isolating:()=>true,balance:()=>'weak',
        returning:()=>returning,frame:p=>p,current(){},close(){}};}}});
    room.push(Buffer.alloc(3760*32),false,true,false);
    room.push(Buffer.alloc(240*32),false,true,true);
    room.focused(Buffer.alloc(20*32),true,true,true);
    const start=mode==='stale'?3600:mode==='new'?4020:3760;
    assert.equal(room.freshMixProbe(3760),false);
    voice=mode!=='wave';returning=mode==='return';
    room.push(Buffer.alloc((mode==='short'?40:mode==='late'?720:240)*32),false,true,mode!=='resumed');
    room.focused(Buffer.alloc(20*32),true,true,true);
    assert.equal(room.freshMixProbe(start),mode==='fresh',mode);
    room.close();
    assert.equal(room.freshMixProbe(start),false);
  }
});

test('a new foreground speaker can finish over a suppressed bed without pinning the mic open',()=>{
  for (const mode of ['sustained','drops','isolated','stale','reference','playing','disabled','spike','gap','breath','abandoned']) {
    const passes=[],events=[];
    let back=false,removed=true;
    const room=observeRoom({speakerTurns:true,preserveMix:true,guardEnrollment:mode!=='disabled',
      evidence:{between(a,b){
        const loud=a>=3760 && (a<4480 || mode==='spike' && a>=5760 && a<5840 ||
          mode!=='drops' && mode!=='spike' && (mode!=='gap' || a<5200 || a>=6120) &&
          (!['breath','abandoned'].includes(mode) || a<6480 || mode==='breath' && a>=7800));
        return {voice:true,voicedMs:b-a,peakDb:loud?-16:-27};
      }},
      tracker:{push(){},close(){},watchActivity(){return {isolating:()=>true,
        balance:()=>removed?'weak':mode==='stale'?undefined:'clear',
        returning:()=>back,frame(p,at,quiet,pass){passes.push(pass);return p;},current(){},close(){}};}},
      report:e=>events.push(e.via)});
    room.push(Buffer.alloc(4000*32));
    const mic=Buffer.alloc(20*32);
    room.focused(mic);
    assert.equal(passes.at(-1),true,mode);
    for (let n=20;n<=8400;n+=20) {
      if(n>=1800) {
        back=mode==='reference';
        removed=!['isolated','stale'].includes(mode);
      }
      room.push(mic);room.focused(mic,false,mode==='playing'&&n>=1800);
      if(n===2200 || n===4500) assert.equal(passes.at(-1),
        ['sustained','gap','breath'].includes(mode) || mode==='abandoned' && n===2200,mode);
    }
    assert.equal(passes.at(-1),false,mode);
    assert.equal(events.filter(v=>v==='near-continued').length,Number(['sustained','gap','breath','abandoned'].includes(mode)),mode);
    room.close();
  }
});
