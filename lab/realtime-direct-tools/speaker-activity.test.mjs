import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {activityLog,speakerActivity} from './speaker-activity.mjs';
import {observeRoom} from './ultra-room.mjs';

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
  const send=(ms,value=1,quiet=false)=>{
    const out=watch.frame(Buffer.alloc(32*ms,value),at,quiet);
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
