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
  link.finish({responseId:'live',status:'completed'});
  assert.equal(events[0].buf,pcm);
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
