import test from 'node:test';
import assert from 'node:assert/strict';
import {createVoiceProbe,secondRiseFloor} from './voice-probe.mjs';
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
