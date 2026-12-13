// Offline, no API calls. Pass a clean baseline checkout (with npm ci) as the argument.
import {performance} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';
import {readFile,readdir} from 'node:fs/promises';
import {modelTraits} from '../../lab/realtime-direct-tools/capabilities.mjs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '../..');
if (!process.argv[2]) throw Error('Usage: node scripts/candidate/turn-bench.mjs BASE_CHECKOUT');
async function load(path) {
  const module = file => import(pathToFileURL(resolve(path,'lab',file+'.mjs')));
  const {Pcm24To16Resampler} = await module('seeduplex-realtime-provider');
  const {PcmResampler} = await module('realtime-direct-tools/gpt-live-peer');
  const echo = await module('realtime-direct-tools/playback-echo');
  const {PcmPlaybackQueue} = await module('gpt-live-h5/relay-audio');
  return {Pcm24To16Resampler,PcmResampler,echo,PcmPlaybackQueue};
}
const versions = await Promise.all([load(process.argv[2]),load(root)]);
const median = a => [...a].sort((x,y)=>x-y)[Math.floor(a.length/2)];
function measure(label,build,count) {
  const runs = versions.map(build);
  const times = [[],[]];
  function sample(i) {
    const fn = runs[i];
    let sum = 0;
    const start = performance.now();
    for (let n=0;n<count;n++) sum += fn(n);
    times[i].push(performance.now()-start);
    return sum;
  }
  for(let i=0;i<8;i++) assert.equal(sample(i%2),sample(1-i%2));
  const [before,after] = times.map(t=>median(t.slice(1)));
  console.log(label,{count,beforeMs:+before.toFixed(2),afterMs:+after.toFixed(2),speedup:+(before/after).toFixed(2)});
}
const pcm=Buffer.alloc(960);
for(let j=0;j<pcm.length;j+=2)pcm.writeInt16LE(Math.round(Math.sin(j/32)*22000),j);
for(const [label,codec] of [
  ['Seed/Ultra 24->16',v=>new v.Pcm24To16Resampler()],
  ['GPT 24->48',v=>new v.PcmResampler(24000,48000)]
]) measure(label,v=>{
  const c=codec(v);
  return ()=>c.push(pcm).readInt16LE(120);
},20000);

const cases = [];
const files = (await readdir(import.meta.dirname)).filter(f => f.endsWith('-cases.json')).sort();
for(const file of files) {
  const rows = JSON.parse(await readFile(resolve(import.meta.dirname,file),'utf8'));
  for (const row of rows) {
    const phrase = row.say ?? row.said ?? row.ask;
    if (typeof phrase === 'string' && phrase) cases.push(phrase);
  }
}
console.log('case files',files.length);
const partials = cases.flatMap(text=>Array.from(text,(_,i)=>Array.from(text).slice(0,i+1).join('')));
if(!cases.length) throw Error('no scripted utterances');
console.log('scripted phrases',cases.length,'synthetic prefix steps',partials.length);
for(const repetitions of [1,12]) measure('echo / '+repetitions+' sentences',({echo:e})=>{
  const call=e.createPlaybackText();
  call.observe('把白纸放到窗边，再把小镜子斜着靠在杯子上，试试看墙上的光有什么变化。'.repeat(repetitions),{final:true});
  return n=>Number(call.echo ? call.echo(partials[n],{after:true}) : e.playbackEchoAfterLike(partials[n],call.recent));
},partials.length);

for(const [model,wait,packet,burst] of [['gpt-live-11',320,20,48],['seedrealtime',120,500,3],['ultra',120,375,3]]){
  const delays=versions.map(({PcmPlaybackQueue})=>{
    const q=new PcmPlaybackQueue(48000,wait,undefined,{burstStartMs:modelTraits(model).burstStartMs,...(wait===320?{growMs:120,maxMs:680}:{})});
    const out=new Float32Array(128);
    for(let j=0;j<burst;j++)q.push(new Int16Array(24*packet).fill(9000));
    for(let j=0;j<48000;j+=128){
      q.render(out,j/48000);
      if(out[0]) return +(j/48).toFixed(2);
    }
    throw Error('no sound');
  });
  console.log(model,'already queued ms',packet*burst,'first render block ms',delays);
}
