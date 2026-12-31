import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recordedOpening} from '../scripts/candidate/turn-source.mjs';

function sample(t,options={}){
  const dir=mkdtempSync(join(tmpdir(),'turn-speaker-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const take=join(dir,'part.kept.vrec');
  const frame=(id,ms,b=Buffer.alloc(0))=>{
    const header=Buffer.alloc(9);header[0]=id;
    header.writeUInt32LE(ms,1);header.writeUInt32LE(b.length,5);
    return Buffer.concat([header,b]);
  };
  const pcm=Buffer.alloc(120000);
  for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(Math.round(6500*Math.sin(i*.039+i*i*.000001)),i);
  const start=170;
  writeFileSync(take,Buffer.concat([Buffer.from('VREC01\r\n'),frame(1,10,Buffer.alloc(200,5)),
    frame(1,100,pcm.subarray(0,48000)),frame(2,start),frame(0,200,Buffer.alloc(200,23)),
    frame(1,options.last??340,pcm.subarray(48000,96000)),frame(1,options.last??340,pcm.subarray(96000)),
    frame(3,options.quiet??2400),frame(1,2700,Buffer.alloc(1600,20))]));
  const epochMs=2100;
  const events=[
    {type:'audio.delivery',phase:'first',at:102},
    ...[100,options.caption??341].map((at,i)=>({type:'transcript',role:'assistant',at,text:'private'+i})),
    {type:'audio.delivery',phase:'summary',at:2495},
    ...(options.extra??[]),
  ].map(e=>({voiceSessionId:'session',responseId:'a',...e,at:e.at+epochMs}));
  return {pcm,input:{take,events,epochMs,reference:{markerRelayMs:start,onsetFromMarkerMs:1500}}};
}

test('capture host binds one paced line to v24 without leaking it into the manifest',async t=>{
  const {input,pcm}=sample(t);
  const value=await recordedOpening(input);
  assert.deepEqual(JSON.parse(JSON.stringify(value)),{phrases:2,generatedMs:2500,skewMs:1,waitMs:0});
  const {samples,spans}=value.source();
  assert.ok(pcm.equals(samples));
  assert.deepEqual(spans.map(x=>x.blocks),[[[0,48000]],[[240,48000],[240,24000]]]);
  const render={rate:24000,at:1500,times:Array.from({length:125},(_,i)=>20*(i+1)),
    samples:new Int16Array(pcm.buffer,pcm.byteOffset,pcm.length/2)};
  assert.equal(value.compare(render).matched,true);
  render.samples.fill(0);
  assert.equal(value.compare(render).matched,false);
});

test('generation delay is evidence, never an adjustment of the scored moment',async t=>{
  const {input}=sample(t,{last:1420,caption:1420});
  const r=await recordedOpening(input);
  assert.equal(r.waitMs,320);
  assert.equal(r.generatedMs,2500);
});

test('ambiguous speakers, mismatched clauses, tasks, previous cuts or mixed calls fail closed',async t=>{
  for(const options of [{caption:377},{caption:103},{quiet:900},
    {extra:[{type:'audio.delivery',phase:'first',at:92}]},
    {extra:[{type:'audio.clear',at:320}]},{extra:[{type:'tool.call',at:299}]},
    {extra:[{type:'other',voiceSessionId:'b',at:399}]}]){
    const {input}=sample(t,options);
    await assert.rejects(recordedOpening(input),/Incomplete or ambiguous/);
  }
});
