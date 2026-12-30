import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createResponsePlayout} from './paced-downlink.mjs';
import {createPlaybackPosition} from './playback-position.mjs';
import {createAudioDeliveryMetrics} from './audio-delivery-metrics.mjs';

function fixture(t, paced=true) {
  t.mock.timers.enable({apis:['setTimeout']});
  let at=0;
  const events=[], now=()=>at;
  const playback=createPlaybackPosition({now, prefillMs:0, pendingMs:id=>link.pendingMs(id)});
  const delivery=createAudioDeliveryMetrics({now,report:e=>events.push(e)});
  const link=createResponsePlayout({paced, playback, delivery, now, send:(buf,meta)=>events.push({type:'packet',buf,...meta}),
    complete:responseId=>events.push({type:'complete',responseId})});
  t.after(()=>link.close());
  return {link,events,playback,advance:ms=>{at+=ms; t.mock.timers.tick(ms);}};
}

test('one first packet and summary, in order, even if generation outruns a long response',t=>{
  const {link,events,playback,advance}=fixture(t);
  const pcm=Buffer.alloc(48*4600);
  for(let i=0;i<pcm.length;i++) pcm[i]=i%251;
  link.audio(pcm,{responseId:'a',source:'injected-speech'});
  link.after('a',()=>events.push({type:'caption'}));
  link.finish({responseId:'a',status:'completed'});
  const packets=()=>events.filter(e=>e.buf).map(e=>e.buf);
  assert(Buffer.concat(packets()).length<=1500*48);
  assert.equal(playback.snapshot().generated,false);
  assert(!events.some(e=>e.type==='complete'||e.phase==='summary'));
  advance(800);
  for(let i=0;i<10;i++)advance(400);
  link.audio(Buffer.alloc(960),{responseId:'b'});
  assert(Buffer.concat(packets().slice(0,-1)).equals(pcm));
  assert.deepEqual(events.filter(e=>!e.buf&&e.responseId==='a').map(e=>e.phase??e.type),['first','gap','summary','complete']);
  assert.equal(events.find(e=>e.phase==='summary').audioMs,4600);
  assert(events.findIndex(e=>e.type==='caption')<events.findIndex(e=>e.type==='complete'));
  link.finish({responseId:'a',status:'cancelled'});
  assert.equal(events.filter(e=>e.phase==='summary').length,1,'a late cancel leaves b alone');
  link.close();
  assert.equal(events.at(-1).reason,'closed');
});

test('a confirmed pause stops spending downlink on the old line, then resumes once in order at normal pace',t=>{
  const {link,events,playback,advance}=fixture(t);
  const pcm=Buffer.alloc(48*4800);
  for (let k=0;k<pcm.length;k++)pcm[k]=k%173;
  const sent=()=>Buffer.concat(events.filter(x=>x.buf).map(x=>x.buf));
  link.audio(pcm,{responseId:'old'});
  link.after('old',()=>events.push({type:'caption'}));
  link.finish({responseId:'old',status:'completed'});
  advance(450);
  assert(playback.cursor('old',450,true));
  playback.paused(true);
  link.devicePause('old',true);
  const before=sent().length;
  assert(before>0 && before<=1950*48);
  advance(2500);
  link.devicePause('other',false);
  advance(1700);
  assert.equal(sent().length,before);
  assert.equal(playback.snapshot().totalMs,4800);
  assert.equal(playback.snapshot().playedMs,450);
  assert(!events.some(e=>e.type==='complete'||e.type==='caption'));
  assert(playback.cursor('old',450,false));
  playback.paused(false);
  link.devicePause('old',false);
  link.devicePause('old',false);
  assert(sent().length<=before+48*200);
  advance(1000);
  assert(sent().length<=before+48*1200);
  assert(sent().length>before+48*600);
  for(let i=0;i<20;i++) advance(200);
  assert(sent().equals(pcm));
  assert.deepEqual(events.map(e=>e.type).filter(k=>['caption','complete'].includes(k)),['caption','complete']);
  assert.equal(link.pendingMs('old'),0);
});

test('a slow link can carry a verdict promptly without starving resumed audio',t=>{
  // A finite-rate FIFO downstream. Match the phone's 1.5 s initial
  // headroom, reduce the link to 60% of the audio rate while on hold,
  // and return to real time for the rest of this deterministic replay.
  t.mock.timers.enable({apis:['setTimeout']});
  let at=0;
  const makePath=ack=>{
    let queued=0, available=0, blocked=0, paused=false, drained=0, wants=0;
    const link=createResponsePlayout({
      playback:{sent(){},done(){}},delivery:{packet(){},finish(){}},now:()=>at,
      send:buf=>{queued+=buf.length/48;},
    });
    link.audio(Buffer.alloc(12000*48),{responseId:'story'});
    t.after(()=>link.close());
    available=queued; queued=0;
    return {
      pause(){paused=true;if(ack)link.devicePause('story',true);},
      resume(){
        blocked=queued;
        if(ack)link.devicePause('story',false);
        paused=false;
        return blocked;
      },
      tick(){
        const sent=Math.min(queued,paused?12:20);
        available+=sent;queued-=sent;
        if(!paused){
          if(blocked>0){blocked-=sent;return;}
          wants+=20;
          const played=Math.min(20,available);
          drained+=played;available-=played;
        }
      },
      stats:()=>({drained,wants,queued,available}),
    };
  };
  const control=makePath(false),held=makePath(true);
  function drive(ms){
    for(let i=0;i<ms;i+=20){
      at+=20; t.mock.timers.tick(20);
      control.tick();held.tick();
    }
  }
  drive(1600);
  assert.deepEqual(held.stats(),control.stats());
  control.pause();held.pause();
  drive(4000);
  assert(control.resume()>=1400,'at least 1.4 seconds in front of a control frame');
  assert.equal(held.resume(),0);
  drive(10400);
  assert.deepEqual(held.stats(),{drained:12000,wants:12000,queued:0,available:0});
  assert(control.stats().drained<11000);
});

test('a provisional pause fills a short reserve at a synthesis gap and a real interruption clears before its successor',t=>{
  const {link,events,advance}=fixture(t);
  link.audio(Buffer.alloc(48*150),{responseId:'a'});
  advance(500);
  link.devicePause('a',true);
  advance(600);
  link.audio(Buffer.alloc(48*9800),{responseId:'a'});
  assert.equal(link.pendingMs('a'),8300);
  link.finish({responseId:'a',status:'completed'});
  link.audio(Buffer.alloc(48*600),{responseId:'b'});
  advance(3600);
  assert.equal(link.pendingMs('a'),8300);
  const at=events.length;
  link.drop('a',()=>events.push({type:'clear'}));
  link.devicePause('a',false);
  link.devicePause('a',true);
  link.finish({responseId:'b',status:'completed'});
  advance(8000);
  assert.deepEqual(events.slice(at).filter(x=>['clear','packet','complete'].includes(x.type))
    .map(x=>x.type==='clear'?'clear':x.type+' '+x.responseId),['clear','packet b','packet b','complete b']);
});

test('an absent release cannot deadlock delivery and duplicated cursors never extend the watchdog',t=>{
  const {link,events,advance}=fixture(t);
  link.audio(Buffer.alloc(48*5000),{responseId:'a'});
  link.devicePause('a',true);
  advance(4800);
  link.devicePause('a',true);
  advance(1200);
  assert.equal(link.pendingMs('a'),3500);
  for(let i=0;i<4;i++) advance(200);
  assert.equal(link.pendingMs('a'),2700);
  link.devicePause('a',true);
  link.close();
  const n=events.length;
  advance(10000);
  assert.equal(events.length,n);
});

for (const finish of ['release','cut','close','expiry']) {
  test('defer unstarted clauses only behind a full reserve, wake on '+finish,async t=>{
    const {link,advance}=fixture(t);
    link.audio(Buffer.alloc(1500*48),{responseId:'r'});
    link.devicePause('r',true);
    link.audio(Buffer.alloc(780*48),{responseId:'r'});
    assert.equal(link.synthesisWait('r'),undefined);
    link.audio(Buffer.alloc(20*48),{responseId:'r'});
    const wait=link.synthesisWait('r');
    assert(wait instanceof Promise);
    assert.equal(link.synthesisWait('r'),wait);
    assert.equal(link.synthesisWait('q'),undefined);
    link.drop('q');
    link.devicePause('q',false);
    let ready=false;
    void wait.then(()=>{ready=true;});
    advance(5500);
    await Promise.resolve();
    assert(!ready);
    if(finish==='release') link.devicePause('r',false);
    if(finish==='cut') link.drop('r');
    if(finish==='close') link.close();
    if(finish==='expiry') advance(500);
    await Promise.resolve();
    assert(ready);
    assert.equal(link.synthesisWait('r'),undefined);
  });
}

test('a hold on a finished line cannot suspend a successor',t=>{
  const {link,advance}=fixture(t);
  link.audio(Buffer.alloc(100*48),{responseId:'one'});
  link.devicePause('one',true);
  link.audio(Buffer.alloc(4500*48),{responseId:'two'});
  for(let i=0;i<23;i++) advance(200);
  assert.equal(link.pendingMs('two'),0);
});

test('clear drops old audio, captions and completion together, close disarms the rest',t=>{
  const {link,events}=fixture(t);
  link.audio(Buffer.alloc(48*8000),{responseId:'old'});
  link.after('old',()=>assert.fail('stale caption'));
  link.finish({responseId:'old',status:'completed'});
  link.audio(Buffer.alloc(960),{responseId:'new'});
  link.drop('old');
  assert.equal(events.find(e=>e.phase==='summary').reason,'clear');
  assert.equal(events.at(-1).responseId,'new');
  assert(!events.some(e=>e.type==='complete'));
  link.close();
  const n=events.length;
  link.finish({responseId:'new',status:'completed'});
  link.audio(Buffer.alloc(960),{responseId:'late'});
  assert.equal(events.length,n);
});

test('unpaced realtime streams pass PCM through synchronously',t=>{
  const {link,events}=fixture(t,false);
  const pcm=Buffer.alloc(48*5000);
  link.audio(pcm,{responseId:'live'});
  link.devicePause('live',true);
  link.audio(pcm,{responseId:'live'});
  link.finish({responseId:'live',status:'completed'});
  assert.equal(events[0].buf,pcm);
  assert.equal(events.filter(e=>e.buf===pcm).length,2);
  assert.equal(events.at(-1).type,'complete');
});

test('clearing a paced response releases its successor strictly after the clear', t => {
  const {link, events} = fixture(t);
  link.audio(Buffer.alloc(48 * 4000), {responseId: 'old'});
  link.audio(Buffer.alloc(960), {responseId: 'new'});
  link.finish({responseId: 'new', status: 'completed'});
  events.length = 0;
  link.drop('old', () => events.push({type: 'clear'}));
  const order = events.filter(e => ['clear', 'packet', 'complete'].includes(e.type));
  assert.deepEqual(order.map(e => e.type), ['clear', 'packet', 'complete']);
  assert.equal(order[1].responseId, 'new');
});

test('position sees the unsent part of a long reply and excludes a different reply', t => {
  const {link, playback, advance} = fixture(t);
  link.audio(Buffer.alloc(48*5100), {responseId:'a', source:'injected-speech'});
  link.audio(Buffer.alloc(48*650), {responseId:'b'});
  assert.equal(link.pendingMs('a'), 3600);
  assert.equal(link.pendingMs('b'), 650);
  assert.equal(playback.snapshot().totalMs, 5100);
  advance(1000);
  assert.equal(playback.snapshot().remainingMs, 4100);
  assert.equal(playback.snapshot().playedMs, 1000);
  link.drop('a');
  assert.equal(link.pendingMs('a'), 0);
  assert.equal(playback.snapshot().totalMs, 650);
  assert.equal(playback.snapshot().responseId, 'b');
});

test('a late clear or segment end cannot flush a new reply or close its metrics', t => {
  const {link, events, advance} = fixture(t);
  link.audio(Buffer.alloc(48*4000), {responseId:'new'});
  const before = events.filter(e=>e.buf).length;
  link.segment('old');
  link.drop('old');
  assert.equal(events.filter(e=>e.buf).length, before);
  assert.equal(link.pendingMs('new'), 2500);
  for (let i = 0; i < 20; i++) advance(200);
  assert.equal(link.pendingMs('new'), 0);
  link.segment('old');
  assert(!events.some(e=>e.phase==='summary'));
  link.finish({responseId:'new',status:'completed'});
  assert.deepEqual(events.filter(e=>e.phase==='summary').map(e=>e.reason), ['done']);
});
