import test from 'node:test';
import assert from 'node:assert/strict';
import {compareRenderedPrefix} from '../scripts/candidate/turn-reference.mjs';

function capture({rate=48000,offset=0,scale=1,other=false}={}) {
  let seed=other?91:64;
  const signal=Int16Array.from({length:24000},()=>{
    seed=(Math.imul(1664525,seed)+1013904223)>>>0;
    return Math.round((seed/2**31-1)*9500);
  });
  const samples=Int16Array.from({length:3*rate},(_,i)=>
    (signal[Math.floor(i*8000/rate)-offset*8]??0)*scale);
  const times=Array.from({length:150},(_,i)=>20000+(i+1)*20+i%5);
  return {rate,samples,times,at:22002};
}

test('check the actual signal and loudness on the same relative sample clock',()=>{
  const x=capture();
  const pair=compareRenderedPrefix(x,capture({rate:16000,offset:23,scale:.9}));
  assert(pair.matched);
  assert.equal(pair.offsetMs,23);
  assert(Math.abs(pair.gainDb+.91)<.2);
  for(const changed of [{other:true},{offset:75},{scale:.4}])
    assert.equal(compareRenderedPrefix(x,capture(changed)).matched,false);
});

test('silence and incomplete renders cannot qualify as matching prefixes',()=>{
  const x=capture({scale:0});
  assert.equal(compareRenderedPrefix(x,x).reason,'quiet');
  const y=capture();
  y.at=20500;
  assert.equal(compareRenderedPrefix(y,y).reason,'missing-clock');
  y.times.pop();
  assert.throws(()=>compareRenderedPrefix(y,y),/timestamp/);
});
