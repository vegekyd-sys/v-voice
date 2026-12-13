// Exercise the real resamplers and playback queue with the six non-user,
// pre-recorded speech clips already in the repository. No live input or output.
import assert from 'node:assert/strict';
import {readdir,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {modelTraits} from '../../lab/realtime-direct-tools/capabilities.mjs';

const root = resolve(import.meta.dirname,'../..');
if (!process.argv[2]) throw Error('Usage: node scripts/candidate/turn-audio.mjs BASE_CHECKOUT');
const assets = resolve(root, 'lab/realtime-direct-tools/assets');
const files = (await readdir(assets)).filter(f=>/^tool-(?:progress|start)-[\w-]+\.pcm$/u.test(f)).sort();
assert(files.length >= 6);
const versions = await Promise.all([process.argv[2], root].map(async dir => {
  const load = file => import(pathToFileURL(resolve(dir, 'lab', file+'.mjs')));
  const {PcmPlaybackQueue} = await load('gpt-live-h5/relay-audio');
  const {PcmResampler} = await load('realtime-direct-tools/gpt-live-peer');
  const {Pcm24To16Resampler} = await load('seeduplex-realtime-provider');
  return {PcmPlaybackQueue, PcmResampler, Pcm24To16Resampler};
}));

function resample(input, codec) {
  const out = [];
  const sizes = [960, 960, 2, 158, 1640, 66, 1920];
  for (let i=0, n=0; i<input.length; n++) {
    const chunk = input.subarray(i,i+sizes[n%sizes.length]);
    out.push(codec.push(chunk));
    i += chunk.length;
  }
  return Buffer.concat(out);
}

function render(Queue, rate, source, provider, packet, count, next) {
  const gpt = provider==='gpt-live-11';
  const queue = new Queue(rate, gpt?320:120, undefined, {
    growMs:gpt?120:0, maxMs:gpt?680:120, burstStartMs:modelTraits(provider).burstStartMs,
  });
  let sent = 0;
  function push(to) {
    to = Math.min(to,source.length);
    if (to>sent) queue.push(source.subarray(sent,to));
    sent = to;
    if (sent===source.length) queue.end();
  }
  for (let n=1; n<=count; n++) push(24*packet*n);
  const out = new Float32Array(rate*4);
  let start = -1;
  for (let frame=0; frame+128<=out.length; frame+=128) {
    if (frame*1000 >= next*rate && sent<source.length) push(source.length);
    queue.render(out.subarray(frame,frame+128), frame/rate);
    if (queue.consumed && start===-1) start=frame;
    if (queue.consumed===source.length) break;
  }
  assert.equal(queue.underflows,0,provider+' playback gap');
  assert.equal(queue.consumed,source.length,provider+' incomplete');
  assert(start>=0);
  return {start, stretched:queue.stretched, pcm:Buffer.from(out.buffer,start*4,Math.ceil(source.length*rate/24000)*4)};
}

let inputChecks = 0, renders = 0, earlier = 0, equal = 0, changed = 0, changedWait = 0, samples = 0;
for (const file of files) {
  const raw=await readFile(resolve(assets,file));
  assert(raw.length%2===0);
  for (const codec of [
    v=>new v.Pcm24To16Resampler(), v=>new v.PcmResampler(24000,48000),
    v=>new v.PcmResampler(16000,48000), v=>new v.PcmResampler(16000,24000),
    v=>new v.PcmResampler(48000,24000),
  ]) {
    const [a,b]=versions.map(v=>resample(raw,codec(v)));
    assert(a.equals(b), 'resampled PCM differs');
    inputChecks++;
  }
  const clip = Int16Array.from({length:raw.length/2},(_,i)=>raw.readInt16LE(i*2));
  for (const rate of [24000,44100,48000]) for (const plan of [
    ['ultra',375,3,1018], ['ultra',375,2,830],
    ['gpt-live-11',20,48,500], ['gpt-live-11',20,32,820],
    ['seedrealtime',500,4,1780], ['seedrealtime',500,3,1508], ['ultra',500,2,1018], ['seedrealtime',341,2,750],
  ]) {
    const [a,b]=versions.map(v=>render(v.PcmPlaybackQueue,rate,clip,...plan));
    assert(b.start<=a.start, 'start delayed');
    if (b.start===a.start) equal++; else earlier++;
    if (!a.pcm.equals(b.pcm)) changed++;
    if (a.stretched!==b.stretched) changedWait++;
    samples+=a.pcm.length/4;
    renders++;
  }
}
console.log({files:files.length,inputChecks,renders,samples,earlier,equal,changed,changedWait});
assert.equal(changed,0);
assert.equal(changedWait,0);
