import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createPlaybackPosition,splitSpoken,measuredCharacters} from './playback-position.mjs';

test('caption timing follows actual PCM across fast and slow pieces before downlink drain',()=>{
 const parts=[{text:'你好🌊。',bytes:48*400,done:true},{text:'Bonjour!',bytes:48*3200,done:true}];
 const text=parts.map(p=>p.text).join('');
 assert.equal(measuredCharacters(parts,text,0),0);
 assert.equal(measuredCharacters(parts,text,400),4);
 assert.equal(measuredCharacters(parts,text,2000),8);
 assert.equal(measuredCharacters(parts,text,3800),12);
 assert.deepEqual(splitSpoken(text,400,3600,4),{said:'你好🌊。',ahead:'Bonjour!'});
 assert.equal(measuredCharacters(parts,'unrelated',400),undefined);
 assert.equal(measuredCharacters(parts,text,NaN),undefined);
 parts[1]={...parts[1],bytes:48*200,done:false};
 assert.equal(measuredCharacters(parts,text,580),5);
});

test('what is still to play is what was sent less what has played since it started, holds excluded', () => {
  let at = 0;
  const p = createPlaybackPosition({now: () => at, prefillMs: 0});
  assert.equal(p.snapshot(), null);
  p.sent('lesson', 48 * 30000); p.generated('lesson');
  at = 10000; assert.deepEqual(p.snapshot(), {responseId: 'lesson', scripted: false, playedMs: 10000, remainingMs: 20000, totalMs: 30000, generated: true});
  p.paused(true); at = 15000; assert.equal(p.snapshot().remainingMs, 20000, 'a hold does not count as playing');
  p.paused(false); at = 16000; assert.equal(p.snapshot().remainingMs, 19000);
  // The page's own count of its queue, when fresh, is believed over the clock (within a second).
  p.queued(48 * 18500); assert.equal(p.snapshot().remainingMs, 18500);
  p.cleared('other'); assert.notEqual(p.snapshot(), null, 'clearing something else leaves it');
  p.cleared('lesson'); assert.equal(p.snapshot(), null);
});

test('a response still being generated is as long as its words; one queued behind another starts after it', () => {
  let at = 0;
  const p = createPlaybackPosition({now: () => at, prefillMs: 0});
  p.sent('lesson', 48 * 2000);
  assert.equal(p.snapshot({chars: 100}).totalMs, 18000);
  p.drained(); assert.equal(p.snapshot(), null);
  p.sent('a', 48 * 5000); at = 1000; p.sent('b', 48 * 1000);
  assert.equal(p.snapshot().remainingMs, 1000, 'b plays only once a has');
  at = 5500; assert.equal(p.snapshot().remainingMs, 500);
});

test('the words around where playback is', () => {
  assert.deepEqual(splitSpoken('一二三四五六七八九十', 3000, 10000), {said: '一二三', ahead: '四五六七八九十'});
  assert.deepEqual(splitSpoken('', 1, 2), {said: '', ahead: ''});
});

test('a report before the last paced packets does not make the tail disappear', () => {
  let at=0;
  const p=createPlaybackPosition({now:()=>at,prefillMs:0});
  p.sent('a',48*1500);
  at=1000; p.queued(48*500);
  at=1200; p.paused(true);
  at=1900; p.sent('a',48*800); p.paused(false);
  at=2000; p.generated('a');
  assert.equal(p.snapshot().remainingMs,1000);
  p.queued(48*9000);
  assert(p.snapshot().playedMs>=0);
});

test('hold observations use the response actually rendered through ASR and the later decision',()=>{
 let at=0;
 const p=createPlaybackPosition({now:()=>at,prefillMs:0,pendingMs:()=>4000});
 p.sent('old',48*2000,{scripted:true});
 at=1500;
 assert(p.cursor('old',1420,true));at+=700;
 assert(!p.pausedOnDevice());
 assert.equal(p.snapshot().playedMs,1420);
 p.paused(true);p.sent('old',48*4000);p.generated('old');p.queued(48*3900);
 assert(p.pausedOnDevice());
 at+=3200;
 assert.equal(p.snapshot().playedMs,1420);
 p.paused(false);assert(p.cursor('old',1420,false));
 assert(!p.pausedOnDevice());
 at+=300;assert.equal(p.snapshot().playedMs,1720);
 p.sent('next',48*1000);assert(!p.cursor('old',500,true));
 assert.equal(p.snapshot().responseId,'next');
});

test('unconfirmed playback observations expire without changing the service turn or trusting invalid offsets',()=>{
 let at=0;
 const p=createPlaybackPosition({now:()=>at,prefillMs:0});
 p.sent('line',48*6000);p.generated('line');
 for(const args of [['foreign',0,true],['line',-1,true],['line',6001,true],['line',Infinity,true],['line',10,'false'],[null,0,false]])
  assert(!p.cursor(...args));
 at=500;assert(p.cursor('line',410,true));
 at=2900;assert.equal(p.snapshot().playedMs,410);
 at=3500;assert.equal(p.snapshot().playedMs,3500);
 p.paused(true);assert.equal(p.snapshot().playedMs,3500);
 assert(!p.pausedOnDevice());
 assert(p.cursor('line',3500,true));assert(p.pausedOnDevice());
 p.cleared('line');assert(!p.cursor('line',500,true));
 assert(!p.pausedOnDevice());
});

test('a streaming line keeps its cumulative device cursor across an empty buffer, not across an audio clear',()=>{
  let at=0;
  const p=createPlaybackPosition({now:()=>at,prefillMs:100});
  p.sent('line',48*1500,{scripted:true});
  at=1600;
  p.drained('line');
  assert.equal(p.snapshot(),null);
  assert(!p.cursor('line',1500,true));
  at+=3600; // No new audio has played during this delay.
  p.sent('line',48*1100,{scripted:true});
  assert.equal(p.snapshot().playedMs,1500);
  at+=420;
  assert.equal(p.snapshot().playedMs,1820);
  assert(p.cursor('line',1810,true));
  assert.equal(p.snapshot().remainingMs,790);
  assert(!p.cursor('line',2601,true));
  assert(!p.cursor('line',1200,false));
  p.drained('line');
  at+=200;
  p.sent('line',48*400,{scripted:true});
  assert(p.cursor('line',2710,true));
  p.drained('line');
  p.cleared('line');
  p.sent('line',48*300);
  assert(!p.cursor('line',2710,true));
});

test('only the still-streaming script may carry audio duration across a drain',()=>{
  for(const mode of ['ordinary','generated','clear','replaced','finished in gap','unrelated','anonymous']){
    const p=createPlaybackPosition();
    const id=mode==='anonymous'?undefined:'first';
    p.sent(id,48*1300,{scripted:true});
    if(mode==='generated')p.generated(id);
    p.drained(mode==='ordinary'?undefined:mode==='unrelated'?'other':id);
    if(mode==='clear')p.cleared();
    if(mode==='finished in gap')p.generated(id);
    if(mode==='replaced')p.sent('next',48*410);
    p.sent(id,48*460,{scripted:true});
    assert.equal(p.snapshot().totalMs,460,mode);
  }
});
