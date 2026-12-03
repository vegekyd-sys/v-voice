import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {createCallerVoice} from './caller-voice.mjs';

const frame=level=>{const pcm=Buffer.alloc(960);for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(level,i);return pcm;};

test('a call learns after answered speech and admits only a convincing overlap',async()=>{
 const report=[],sent=[],matches=[];
 let nextEmbedding=[1,0];
 const voice=createCallerVoice({sampleRate:24000,threshold:.66,embed:async()=>({embedding:nextEmbedding,inferenceMs:4}),
  input:{start:()=>sent.push('start'),send:()=>sent.push('audio'),end:()=>sent.push('end')},
  onMatch:turn=>{matches.push(turn.responseId);return true;},onAudit:e=>report.push(e)});
 const speak=async(level,responseId,count=50)=>{
  for(let i=0;i<count;i++)voice.push(frame(level),responseId);
  await flush();
 };
 const end=()=>{for(let i=0;i<16;i++)voice.push(frame(0));};
 await speak(4000);end();
 assert.equal(report.length,0);
 voice.transcribed();voice.reply();await flush();
 await speak(4000);end();voice.transcribed();voice.reply();await flush();
 assert.deepEqual(report.map(e=>e.references),[1,2]);
 sent.length=0;
 nextEmbedding=[.68,Math.sqrt(1-.68**2)];
 await speak(1600,'room',35);end();
 assert.deepEqual(sent,[]);
 assert.deepEqual(matches,[]);
 assert.equal(report.at(-1).matched,false);
 await speak(4000,'caller',35);end();
 assert.equal(sent[0],'start');
 assert.equal(sent.at(-1),'end');
 assert.deepEqual(matches,['caller']);
 voice.close();
});
