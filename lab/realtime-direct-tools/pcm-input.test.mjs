import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pcm24To16Resampler,PcmResampler} from './pcm-input.mjs';

// A scalar reference evaluated once, independently of packet boundaries.
const data = [-32768,32767,-1,0,1,2,-3, ...Array.from({length:8192},(_,i)=>((i*30797+12588)&65535)-32768)];
function compare(codec, expected) {
  const raw = Buffer.alloc(data.length*2+1);
  data.forEach((x,i)=>raw.writeInt16LE(x,i*2+1));
  const chunks=[];
  for (let i=1,n=0;i<raw.length;n++) {
    const size=[0,2,2,4,6,958,22,16,2400,2][n%10];
    chunks.push(codec.push(raw.subarray(i,i+size))); i+=size;
  }
  const result=Buffer.concat(chunks);
  assert.equal(result.length,expected.length*2);
  expected.forEach((v,i)=>assert.equal(result.readInt16LE(i*2),v||0,'sample '+i));
}

test('Seed and Ultra downsampling preserves ties and carry on unaligned packets',()=>{
  const expected=[];
  for(let i=0;i+2<data.length;i+=3) expected.push(data[i],Math.round((data[i+1]+data[i+2])/2));
  compare(new Pcm24To16Resampler(),expected);
});
for (const from of [16000,24000,48000]) for (const to of [24000,48000]) {
  test('GPT PCM is sample-exact across irregular packets '+from+' -> '+to,()=>{
    const expected=[];
    for(let n=0;;n++) {
      const i=Math.floor(n*from/to),f=(n*from%to)/to;
      if(i+1>=data.length) break;
      expected.push(Math.round(data[i]*(1-f)+data[i+1]*f));
    }
    compare(new PcmResampler(from,to),from===to?data:expected);
  });
}
