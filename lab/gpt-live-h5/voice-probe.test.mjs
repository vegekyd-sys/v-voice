import test from 'node:test';
import assert from 'node:assert/strict';
import {createVoiceProbe,createCaptureProtection,secondRiseFloor} from './voice-probe.mjs';
import {floor, rub, knocks, bang, crinkle, warble, vowel, reseed} from '../../scripts/candidate/noise-sounds.mjs';

function onset(mic, render=[], rate=48000) {
 const probe=createVoiceProbe();
 const sample=(source,j)=>{
   const at=Math.floor(j),t=j-at;
   return (source[at]??0)*(1-t)+(source[at+1]??0)*t;
 };
 for(let j=0;j<mic.length;j+=320){
  probe.render(Float32Array.from({length:rate/50},(_,i)=>sample(render,j+i*16000/rate)/32768).buffer);
  const block=Int16Array.from({length:480},(_,i)=>Math.max(-32768,Math.min(32767,Math.round(sample(mic,j+i*2/3)))));
  if(probe.observe(block))return j/16+20;
 }
 return null;
}

test('voice can be soft and can start on top of a different voice',()=>{
 reseed(18);
 for(const pitch of [110,160,220,320]){
   const mic=vowel(.6,-34,pitch);
   const at=onset(mic,vowel(.6,-18,255));
   assert.ok(at!==null&&at<=300, JSON.stringify({pitch,at}));
 }
});

test('a click, steady tone, narrow chirps, rustle, knocks and a bang never take the local pause',()=>{
 for(const seed of [1,2,3,4,5]){
   reseed(seed);
   for(const [kind,input] of Object.entries({hiss:floor(5),cloth:rub(4,-9),knock:knocks(4,-8),bang:bang(4,-5),
     crackle:crinkle(4,-9),warble:warble(4,-18),tone:Float32Array.from({length:16000},(_,i)=>2000*Math.sin(2*Math.PI*i*220/16000))}))
     assert.equal(onset(input),null,kind+' seed '+seed);
 }
});

test('a delayed, attenuated render is not a new voice, even after resampling and with reflections',()=>{
 reseed(42);
 const out=vowel(1.2,-20,180);
 for(const rate of [24000,44100,48000])for(const delay of [34,117,310]){
   const offset=delay*16+1;
   const leak=Float32Array.from({length:out.length+offset},(_,i)=>.15*(out[i-offset]??0)+.035*(out[i-offset-45]??0));
   assert.equal(onset(leak,out,rate),null,rate+' Hz, '+delay+' ms');
   const other=vowel(1.2,-25,259);
   assert.notEqual(onset(leak.map((x,i)=>x+(other[i]??0)),out,rate),null);
 }
});

test('only a separated second burst above a steady bed can borrow the paired probe',()=>{
 const db=(n,v)=>Array(n).fill(v);
 function read({bed=db(100,-38),first=db(30,-27),gap=db(10,-40),second=db(8,-25),at=2800}={}) {
   const x=bed.concat(first,gap,second);
   return secondRiseFloor({between:(a,b)=>({peakDb:Math.max(...x.slice(a/20,b/20))})},at);
 }
 assert.equal(read(),-31);
 assert.equal(read({at:2000}),undefined);
 assert.equal(read({bed:db(100,-70)}),undefined);
 assert.equal(read({bed:db(75,-38).concat(db(25,-23))}),undefined);
 assert.equal(read({first:db(30,-38)}),undefined);
 assert.equal(read({gap:db(10,-25)}),undefined);
 assert.equal(read({second:db(7,-38).concat([-20])}),undefined);
 assert.equal(read({second:db(8,-34)}),undefined);
});

test('a shared syllable is not a whole echo when the caller takes over',()=>{
 const probe=createVoiceProbe();
 let seed=1729;
 const noise=()=>((seed=Math.imul(16807,seed)>>>0)/2**32-.5)*.3;
 const reference=Array.from({length:40},()=>Float32Array.from({length:80},noise));
 for (const frame of reference) probe.render(frame.buffer);
 const feed=(leak,i)=>{
   const x=leak?reference[i]:Float32Array.from({length:80},noise);
   probe.remember(Int16Array.from({length:480},(_,j)=>Math.round(x[Math.floor(j/6)]*(leak?12000:16500))));
 };
 // Shifted, quieter echo followed by louder independent speech.
 for (let i=0;i<20;i++) feed(i<8,12+i);
 assert.equal(probe.echo(),false);
 // Real leak despite a lost 20 ms frame and a polarity change.
 for (let i=0;i<20;i++) probe.remember(Int16Array.from({length:480},(_,j)=>
   Math.round(reference[11+i+(i>=8?1:0)][Math.floor(j/6)]*(i<8?7000:-5000))));
 assert.equal(probe.echo(),true);
 probe.reset();
 assert.equal(probe.echo(),false);
 for (let i=0;i<20;i++) feed(true,i);
 assert.equal(probe.echo(),true);
});

function channel() {
 const guard=createCaptureProtection(), reference=new Float32Array(320).fill(.12);
 let seed=4871;
 const sound=db=>Int16Array.from({length:480},()=>Math.round(((seed=Math.imul(seed,1664525)+1013904223|0)/2147483648)*56756*10**(db/20)));
 const feed=(count,db,playing,render=playing)=>{
   const levels=[];
   for(let i=0;i<count;i++){
     if(render)guard.render(reference.buffer);
     const value=guard.input(sound(db),playing);
     if(value)levels.push(value);
   }
   return levels;
 };
 return {feed,guard};
}

test('three minutes of playout cannot expire a verified loss or react to interleaved voices',()=>{
 const {feed,guard}=channel();
 assert.deepEqual(feed(75,-53,false),[]);
 assert.deepEqual([...new Set(feed(55,-61,true))],[8]);
 // The corrected capture floor has recovered. Do not oscillate in response.
 for(let second=0;second<185;second++){
   const levels=feed(50,second%3===0?-21:-53,true);
   assert.deepEqual([...new Set(levels)],[8]);
 }
 assert.equal(guard.snapshot().captureLossEvents,1);
 assert.deepEqual(feed(85,-53,false),[]);
 assert.deepEqual(feed(120,-53,true),[]);
 assert.equal(guard.snapshot().captureTrimDb,0);
});

test('no double-talk trim for zeros, a steady noisy room, a rise, a short dip or an empty render queue',()=>{
 for(const [base,under,render] of [[-53,-120,true],[-120,-65,true],[-62,-60,true],[-54,-56,true],[-40,-50,true],[-50,-63,false]]){
   const {feed,guard}=channel();
   feed(80,base,false);
   assert.deepEqual(feed(80,under,true,render),[]);
   assert.deepEqual(feed(20,-25,true),[]);
   assert.equal(guard.snapshot().captureLossEvents,0);
 }
 const {feed}=channel();
 feed(70,-53,false);
 assert.deepEqual(feed(13,-65,true),[]);
 assert.deepEqual(feed(110,-53,true),[]);
});
