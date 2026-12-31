import {createVoiceProbe} from './voice-probe.mjs';
import {createTurnReview} from './turn-review.mjs';
import {vowel} from '../../scripts/candidate/noise-sounds.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {build} from 'esbuild';
import {GrokVoiceBridge} from '../realtime-direct-tools/grok-provider.mjs';
import {createRelayAudio,PcmPlaybackQueue,relayWorkletSource,NativeSpeechPause,observeAudioMeters,DUCK_GAIN} from './relay-audio.mjs';

function queue(rate=48000,ms=120){return new PcmPlaybackQueue(rate,ms)}
test('visual meters read actual nodes, publish silence when suspended and detach only their taps',t=>{
 t.mock.timers.enable({apis:['setInterval']});
 const analysers=[],detached=[],levels=[];
 const context={state:'running',createAnalyser(){const node={value:analysers.length?.04:.1,getFloatTimeDomainData(a){a.fill(this.value);},disconnect(){detached.push(this);}};analysers.push(node);return node;}};
 const input={connect(node){this.tap=node;},disconnect(node){assert.equal(node,this.tap);}},output={...input};
 const stop=observeAudioMeters({context,input,output,onLevel:e=>levels.push(e)});
 t.mock.timers.tick(100);assert.ok(Math.abs(levels[0].input-.1)<1e-7);assert.ok(Math.abs(levels[0].output-.04)<1e-7);
 context.state='suspended';t.mock.timers.tick(100);assert.deepEqual(levels[1],{input:0,output:0});
 stop();assert.equal(detached.length,2);t.mock.timers.tick(500);assert.equal(levels.length,2);
});
const pcm=(n,value=8192)=>new Int16Array(n).fill(value);
test('minified shipping target initializes both worklets and renders actual PCM',async()=>{
 const result=await build({entryPoints:[new URL('./relay-audio.mjs',import.meta.url).pathname],bundle:true,
  format:'esm',platform:'browser',target:['safari15','chrome100'],minify:true,write:false});
 const bundled=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
 const processors=new Map();
 vm.runInNewContext(bundled.relayWorkletSource(),{Int16Array,sampleRate:48000,currentTime:0,
  AudioWorkletProcessor:class{constructor(){this.port={postMessage(){}}}},registerProcessor:(name,value)=>processors.set(name,value)});
 assert.equal(processors.size,2);
 const speaker=new(processors.get('v-direct-speaker'))({processorOptions:{prefillMs:0}});
 speaker.port.onmessage({data:{type:'audio',epoch:0,buffer:pcm(480).buffer}});
 const output=new Float32Array(128);speaker.process([],[[output]]);
 assert(output.every(value=>value===.25));
 const mic=new(processors.get('v-direct-mic'))();let captured;
 mic.port.postMessage=value=>captured=value;
 mic.process([[new Float32Array(960).fill(.25)]]);
 assert.equal(new Int16Array(captured).length,480);
 assert(new Int16Array(captured).every(value=>value===8192));
});
function render(q,n=128,at=0){const out=new Float32Array(n);q.render(out,at);return out;}
function replay(rate,arrivals){
 const q=queue(rate),out=[];let index=0,first=null;
 for(let frame=0;frame<rate*.5;frame+=128){const at=frame/rate;
  while(index<arrivals.length&&at>=arrivals[index]){q.push(pcm(480,8192+index*100));index++;if(index===arrivals.length)q.end();}
  const block=render(q,128,at);for(const v of block){if(v!==0&&first===null)first=out.length;out.push(v);}
 }
 const last=out.findLastIndex(v=>v!==0);return {q,out,first,last,zeros:first===null?0:out.slice(first,last+1).filter(v=>v===0).length};
}
test('120ms audio-thread prebuffer absorbs the recorded 50/60ms scheduling holes without replay',()=>{
 const arrivals=[0,.02,.04,.11,.13,.15,.23,.25,.27];
 for(const rate of [24000,44100,48000]){const r=replay(rate,arrivals);assert.equal(r.zeros,0);assert.equal(r.q.consumed,9*480);assert.equal(r.q.underflows,0);assert.ok(r.first/rate<.13);assert.ok(r.first/rate>=.11);}
});
test('starvation produces silence, not the last syllable; new speech resumes once after rebuffer',()=>{
 const q=queue(48000,0);q.push(pcm(480,16384));const heard=render(q,960);assert(heard.every(v=>v===.5));
 assert(render(q).every(v=>v===0));assert.equal(q.underflows,1);assert(render(q).every(v=>v===0));assert.equal(q.underflows,1);
 q.push(pcm(480,8192));const next=render(q,960);assert(next.every(v=>v===.25));assert.equal(q.consumed,960);
});
test('a large first Grok packet cannot bypass the real jitter window',()=>{
 for(const rate of [24000,44100,48000]){
  const q=queue(rate),heard=[];let first=null,second=false;
  q.push(pcm(5872));
  for(let frame=0;frame<rate*.9;frame+=128){const at=frame/rate;if(at>=.3&&!second){q.push(pcm(12000));q.end();second=true;}
   for(const value of render(q,128,at)){if(value&&first===null)first=heard.length;heard.push(value);}
  }
  const last=heard.findLastIndex(v=>v!==0);assert(first/rate>=.11);assert(first/rate<.13);assert.equal(heard.slice(first,last+1).filter(v=>v===0).length,0);assert.equal(q.underflows,0);assert.equal(q.consumed,17872);
 }
});
test('recorded Grok 595ms and late tail cadence plays continuously with the 400ms provider lead',()=>{
 const cases=[[[0,5872],[.595,20552],[.599,3670],[1.167,8074],[1.466,15414],[1.785,11744],[1.885,14680],[1.973,8074],[1.974,1680]],[[0,5872],[.329,15414],[.330,5138],[.332,7340],[1.765,2476]]];
 for(const rate of [24000,44100,48000])for(const arrivals of cases){
  const q=queue(rate,400),heard=[];let index=0,first=null;
  for(let frame=0;frame<rate*5;frame+=128){const at=frame/rate;
   while(index<arrivals.length&&at>=arrivals[index][0]){q.push(pcm(arrivals[index][1]));index++;if(index===arrivals.length)q.end();}
   for(const value of render(q,128,at)){if(value&&first===null)first=heard.length;heard.push(value);}
  }
  const last=heard.findLastIndex(v=>v!==0);assert(first/rate>=.39&&first/rate<.41);assert.equal(heard.slice(first,last+1).filter(v=>v===0).length,0);assert.equal(q.underflows,0);assert.equal(q.consumed,arrivals.reduce((n,x)=>n+x[1],0));
 }
});
test('FIFO retains chunk boundaries, sample order, and legitimate identical frames',()=>{
 const q=queue(24000,0);q.push(Int16Array.from([1,2,3]));q.push(Int16Array.from([4,5]));q.push(Int16Array.from([4,5]));q.end();
 assert.deepEqual([...render(q,7)].map(v=>Math.round(v*32768)),[1,2,3,4,5,4,5]);assert.equal(q.frames,0);assert.equal(q.underflows,0);
});
test('clear discards queued/partly consumed speech, resets resampling, and bounds allocation',()=>{
 const q=new PcmPlaybackQueue(44100,0,1024);q.push(pcm(1000));render(q);assert.throws(()=>q.push(pcm(1000)),/overflow/);
 q.clear();assert.equal(q.frames,0);assert(render(q).every(v=>v===0));q.push(pcm(100,-8192));q.end();const out=render(q);assert(out.every(v=>v===-.25));
});
test('fast long speech releases queue capacity after playback, independently of a 30-second lead',()=>{
 const q=queue(24000,0);for(let i=0;i<70;i++)q.push(pcm(24000));assert.equal(q.frames,70*24000);q.end();
 for(let i=0;i<70*24000;i+=24000)render(q,24000);assert.equal(q.frames,0);assert.equal(q.consumed,70*24000);assert.equal(q.underflows,0);
});

async function fixture(t,provider,deferReady=false,options={}){
 const old={WebSocket:globalThis.WebSocket,location:globalThis.location,AudioWorkletNode:globalThis.AudioWorkletNode};
 let socket;const sent=[],nodes=[],classes=new Map(),events=[],errors=[],listeners=new Map();
 class Socket{static OPEN=1;readyState=1;bufferedAmount=0;constructor(){socket=this}send(e){sent.push(e)}close(){this.readyState=3;this.onclose?.()}}
 const realm=vm.createContext({Int16Array,Float32Array,sampleRate:options.rate??48000,currentTime:0,registerProcessor:(name,K)=>classes.set(name,K),AudioWorkletProcessor:class{constructor(){this.port={postMessage:e=>this.toHost?.(e)}}}});
 class Worklet{constructor(context,name,options){this.name=name;this.processor=new(classes.get(name))(options);this.port={postMessage:(e,transfer=[])=>this.processor.port.onmessage?.({data:structuredClone(e,{transfer})}),close(){}};this.processor.toHost=e=>this.port.onmessage?.({data:e});nodes.push(this)}connect(){}disconnect(){this.disconnected=true}}
 Object.assign(globalThis,{WebSocket:Socket,location:{href:'https://voice.test/voice/'},AudioWorkletNode:Worklet});
 const ctx={state:'running',sampleRate:realm.sampleRate,resumeCalls:0,async resume(){this.resumeCalls++;if(options.resume)await options.resume(this);},currentTime:0,destination:{},audioWorklet:{addModule:async url=>vm.runInContext(await(await fetch(url)).text(),realm)},addEventListener:(name,cb)=>listeners.set(name,cb),removeEventListener:name=>listeners.delete(name),createMediaStreamSource:()=>({connect(){},disconnect(){}}),createGain:()=>({gain:{value:1},connect(){},disconnect(){}})};
 const relay=createRelayAudio({context:ctx,stream:{},onEvent:e=>events.push(e),onError:e=>errors.push(e.message),onClosed(){},...options,reservation:{voiceSessionId:'fixture',relayTicket:'fixture',provider,...options.reservation}});
 const event=e=>socket.onmessage({data:JSON.stringify({voiceSessionId:'fixture',...e})});const started=relay.start();if(!deferReady){event({type:'ready'});await started;}
 t.after(()=>{relay.dispose();Object.assign(globalThis,old)});
 const speaker=nodes.find(n=>n.name==='v-direct-speaker');const pump=n=>{const output=[];for(let i=0;i<n;i+=128){realm.currentTime=ctx.currentTime;const block=new Float32Array(128);speaker.processor.process([],[[block]]);output.push(...block);ctx.currentTime+=128/realm.sampleRate;}return output;};
 return {relay,event,ctx,speaker,nodes,sent,events,errors,pump,listeners,started,socket:()=>socket};
}
test('actual serialized worklet receives only the selected Grok buffer; Xiaohe stays at 120ms',async t=>{
 const f=await fixture(t,'grok');assert.equal(f.relay.stats.startBufferMs,400);assert.equal(f.speaker.processor.queue.prefill,19200);
});
for(const provider of ['gpt-live-11','gpt-live-12'])test(provider+' starts with a wider window, which grows when the queue runs dry mid-reply',async t=>{
 const f=await fixture(t,provider);assert.equal(f.relay.stats.startBufferMs,320);
 const q=f.speaker.processor.queue;assert.equal(q.prefill,15360);assert.equal(q.maxPrefill,32640);
 // Run dry in the middle of a reply: the next start waits for more.
 const dry=new PcmPlaybackQueue(48000,320,undefined,{growMs:120,maxMs:680});
 dry.push(pcm(24000));for(let i=0;i<2000&&dry.underflows===0;i++)render(dry,128);
 assert.equal(dry.underflows,1);assert.equal(dry.prefill,Math.ceil(48000*.44));
 for(let n=0;n<8;n++){dry.push(pcm(24000));for(let i=0;i<2000&&dry.underflows===n+1;i++)render(dry,128);}
 assert.equal(dry.prefill,dry.maxPrefill,'never beyond the ceiling');
 // The end of a finished reply is not the network: nothing grows; nor does anything for the other voices.
 const done=new PcmPlaybackQueue(48000,320,undefined,{growMs:120,maxMs:680});done.push(pcm(24000));done.end();for(let i=0;i<2000;i++)render(done,128);
 assert.equal(done.prefill,15360);assert.equal(done.underflows,0);
 const plain=queue();plain.push(pcm(24000));for(let i=0;i<2000;i++)render(plain,128);assert.equal(plain.underflows,1);assert.equal(plain.prefill,5760);
});
test('a voice that falls behind has its own pauses held a little longer; a word is never broken for it',async t=>{
 const slow=()=>new PcmPlaybackQueue(48000,320,undefined,{growMs:120,maxMs:680});
 const speech=ms=>pcm(24*ms),quiet=ms=>pcm(24*ms,0);
 const play=(q,ms)=>{let heard=0;for(let i=0;i<ms*48/128;i++)heard+=render(q,128).some(Boolean)?128:0;return heard;};
 // A sentence, a pause, and the next sentence not here yet: the pause is held, nothing runs dry.
 const q=slow();q.push(speech(400));q.push(quiet(300));play(q,320+400+100);
 assert.equal(q.stretched,0,'120 ms of the pause play first');assert.equal(q.underflows,0);
 play(q,40);const left=q.frames;assert.ok(left>=24*170&&left<=24*180,`left ${left/24} ms`);play(q,200);assert.equal(q.frames,left,'then nothing is taken while the next sentence is awaited');assert.ok(q.stretched>=48*210);
 // The next sentence arrives and fills the window: the rest of the pause plays, then the sentence.
 q.push(speech(400));play(q,700);assert.equal(q.frames,0);assert.equal(q.underflows,1);assert.ok(q.stretched<=48*230,`held ${q.stretched/48} ms`);
 // One pause is held half a second at most.
 const long=slow();long.push(speech(400));long.push(quiet(300));play(long,320+400+130+800);assert.equal(long.frames,0);assert.equal(long.stretched,24000+128-24000%128);
 // The short quiet inside a word (a stop consonant) is played straight through.
 const word=slow();word.push(speech(400));word.push(quiet(70));word.push(speech(100));play(word,320+400+70+100+50);assert.equal(word.stretched,0);assert.equal(word.frames,0);
 // With its window full, a pause still puts a little by for a long stretch without one: 200 ms at most.
 const by=slow();by.push(speech(400));by.push(quiet(300));by.push(speech(450));play(by,320+400+300+450+300);assert.equal(by.frames,0);assert.ok(by.stretched>=9600&&by.stretched<9600+128,`held ${by.stretched/48} ms`);
 // Enough waiting, or a reply that is complete: nothing to wait for.
 const full=slow();full.push(speech(400));full.push(quiet(300));full.push(speech(900));play(full,320+400+300+300);assert.equal(full.stretched,0);
 const done=slow();done.push(speech(400));done.push(quiet(300));done.end();play(done,900);assert.equal(done.stretched,0);assert.equal(done.frames,0);
 // The other voices arrive ahead of time and are left alone.
 const plain=queue(48000,320);plain.push(speech(400));plain.push(quiet(300));play(plain,1200);assert.equal(plain.stretched,0);assert.equal(plain.frames,0);
 // The copy that runs in the audio thread is this class's own source and reports what it held.
 assert.doesNotMatch(relayWorkletSource(),/QUIET_SAMPLE|HOLD_MAX_MS/);
 const f=await fixture(t,'gpt-live-11');const bytes=a=>Buffer.from(a.buffer).toString('base64');
 f.event({type:'audio',sequence:1,sampleRate:24000,audio:bytes(speech(400))});f.event({type:'audio',sequence:2,sampleRate:24000,audio:bytes(quiet(300))});
 f.pump(48*1100);assert.ok(f.speaker.processor.queue.stretched>0);assert.ok(f.relay.stats.stretchedMs>0,`stats ${JSON.stringify(f.relay.stats.stretchedMs)}`);
});
test('real Grok bridge audio identity matches its completion and releases the held greeting',async t=>{
 const f=await fixture(t,'grok');let sequence=0;
 const bridge=new GrokVoiceBridge({onAudio:(bytes,metadata)=>f.event({type:'audio',sequence:++sequence,sampleRate:24000,audio:bytes.toString('base64'),...metadata}),
  onResponseDone:e=>f.event({type:'audio.done',responseId:e.responseId})},{apiKey:'LOCAL_FIXTURE_ONLY'});
 bridge.receive({type:'response.created',response:{id:'greeting-1'}});
 bridge.receive({type:'response.output_audio.delta',delta:Buffer.from(pcm(4800,8192).buffer).toString('base64')});
 assert(f.pump(1024).every(v=>v===0));
 bridge.receive({type:'response.done',response:{id:'greeting-1',status:'completed'}});
 const heard=f.pump(12000);assert(heard.some(v=>v===.25));assert.equal(f.relay.stats.queuedOutputBytes,0);
});
test('recorded Grok greeting hole is held to completion; next answer keeps its streaming lead and the microphone',async t=>{
 const f=await fixture(t,'grok');
 // Original R14 greeting packets: a 1.867s mid-response arrival hole,
 // despite the first three packets already containing 1.346s of PCM.
 const arrivals=[[0,5872],[.181,22754],[.181,3670],[2.048,8074],[2.229,14680],[2.231,11744],[2.410,16882],[2.411,8074],[2.411,1850]];
 let index=0;const before=[];
 for(let frame=0;frame<48000*2.5;frame+=128){
  const at=frame/48000;
  while(index<arrivals.length&&at>=arrivals[index][0]){const n=arrivals[index][1];f.event({type:'audio',sequence:index+1,sampleRate:24000,audio:Buffer.from(pcm(n).buffer).toString('base64')});index++;}
  before.push(...f.pump(128));
 }
 assert(before.every(v=>v===0));assert.equal(f.speaker.processor.queue.consumed,0);
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');mic.port.onmessage({data:new Int16Array(480).buffer});assert.equal(f.relay.stats.inputBytes,960);
 f.event({type:'audio.done'});const n=arrivals.reduce((sum,x)=>sum+x[1],0),heard=f.pump(n*2+512);
 assert(heard.slice(0,n*2).every(v=>v===.25));assert(heard.slice(n*2).every(v=>v===0));assert.equal(f.speaker.processor.queue.consumed,n);assert.equal(f.relay.stats.underflows,0);
 f.event({type:'audio',sequence:10,sampleRate:24000,audio:Buffer.from(pcm(24000,-8192).buffer).toString('base64')});
 const next=f.pump(24000);assert(next.some(v=>v===-.25));assert.equal(f.speaker.processor.queue.holdUntilComplete,false);
 f.event({type:'audio.done'});f.pump(48000);assert.equal(f.relay.stats.underflows,0);assert.equal(f.relay.stats.duplicateFrames,0);
});
test('an interrupted held greeting is retired; the next response does not inherit its hold',async t=>{
 const f=await fixture(t,'grok');const audio=value=>Buffer.from(pcm(24000,value).buffer).toString('base64');
 f.event({type:'audio',sequence:1,sampleRate:24000,audio:audio(8192)});assert(f.pump(24000).every(v=>v===0));
 f.event({type:'audio.clear'});f.event({type:'audio',sequence:2,sampleRate:24000,audio:audio(-8192)});
 const out=f.pump(24000);assert(out.some(v=>v===-.25));assert(out.every(v=>v===0||v===-.25));assert.equal(f.speaker.processor.queue.holdUntilComplete,false);
 f.event({type:'audio.done'});f.pump(48000);assert.equal(f.relay.stats.underflows,0);
});
test('serialized production worklet executes; exact relay sequence is consumed once, identical PCM still valid',async t=>{
 const f=await fixture(t),audio=Buffer.alloc(960,1).toString('base64');
 for(const sequence of [1,1,2])f.event({type:'audio',sequence,sampleRate:24000,audio});f.event({type:'audio.done'});f.pump(48000);
 assert.equal(f.relay.stats.duplicateFrames,1);assert.equal(f.relay.stats.outputBytes,1920);assert.equal(f.relay.stats.queuedOutputBytes,0);assert.equal(f.speaker.processor.queue.consumed,960);assert.deepEqual(f.errors,[]);
});
test('first render timing waits for nonzero PCM in the audio thread and never counts silent packets',async t=>{
 const timings=[],f=await fixture(t,'seeduplex',false,{onTiming:name=>timings.push(name)});
 f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.alloc(960).toString('base64')});f.event({type:'audio.done'});f.pump(48000);
 assert.deepEqual(timings,['voice.output.received']);assert.equal(f.relay.stats.dialToFirstRenderObservedMs,undefined);
 f.event({type:'audio',sequence:2,sampleRate:24000,audio:Buffer.from(pcm(480).buffer).toString('base64')});f.event({type:'audio.done'});f.pump(48000);
 assert.deepEqual(timings,['voice.output.received','voice.output.rendered']);assert(f.relay.stats.dialToFirstRenderObservedMs>=f.relay.stats.dialToFirstPcmMs);
});
test('a failing timing observer cannot discard PCM or terminate the call',async t=>{
 const f=await fixture(t,'seeduplex',false,{onTiming(){throw Error('observer unavailable');}});
 f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(480).buffer).toString('base64')});f.event({type:'audio.done'});
 assert(f.pump(48000).some(value=>value===.25));assert.deepEqual(f.errors,[]);
 assert(f.relay.stats.dialToFirstRenderObservedMs>=0);
});
test('Safari interruption buffers audio without ending the call; render-thread playback drains after resume',async t=>{
 const f=await fixture(t);f.ctx.state='interrupted';f.listeners.get('statechange')();f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.alloc(960,1).toString('base64')});
 assert.equal(f.relay.stats.queuedOutputBytes,960);assert(f.events.some(e=>e.type==='playback.blocked'));assert.deepEqual(f.errors,[]);
 f.ctx.state='running';f.listeners.get('statechange')();f.event({type:'audio.done'});f.pump(48000);assert.equal(f.relay.stats.queuedOutputBytes,0);assert(f.events.some(e=>e.type==='playback.resumed'));
});
test('clear retires old audio and late epoch receipts; only new speech is played',async t=>{
 const f=await fixture(t);const frame=value=>Buffer.from(pcm(2400,value).buffer).toString('base64');
 f.event({type:'audio',sequence:1,sampleRate:24000,audio:frame(8192)});f.event({type:'audio.clear'});f.event({type:'audio',sequence:2,sampleRate:24000,audio:frame(-8192)});
 f.speaker.port.onmessage({data:{type:'playback',epoch:0,consumed:90000,lastPlayedAt:0}});assert.equal(f.relay.stats.queuedOutputBytes,4800);
 f.event({type:'audio.done'});const out=f.pump(24000);assert(out.filter(v=>v!==0).every(v=>v===-.25));assert.equal(f.relay.stats.queuedOutputBytes,0);
});
test('farewell acknowledgement waits for actual render and 750ms tail; disposal rejects stale audio',async t=>{
 const f=await fixture(t);f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.alloc(960,1).toString('base64')});f.event({type:'audio.done'});f.event({type:'end.after-playback',callId:'end-1'});
 assert.equal(f.sent.filter(s=>typeof s==='string'&&JSON.parse(s).type==='playback.drained').length,0);
 f.pump(48000);await new Promise(r=>setTimeout(r,120));assert.equal(f.sent.filter(s=>typeof s==='string'&&JSON.parse(s).type==='playback.drained').length,1);
 f.relay.dispose();const bytes=f.relay.stats.outputBytes;f.event({type:'audio',sequence:2,sampleRate:24000,audio:Buffer.alloc(960).toString('base64')});assert.equal(f.relay.stats.outputBytes,bytes);assert(f.nodes.every(n=>n.disconnected));
});
test('worklet source does not perform main-thread per-frame BufferSource scheduling',()=>{
 assert.match(relayWorkletSource(),/registerProcessor\('v-direct-speaker'/);assert.doesNotMatch(createRelayAudio.toString(),/createBufferSource/);
});
test('queued and prebuffering playback reports busy before the first rendered sample',async t=>{
 const f=await fixture(t);f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.alloc(960,1).toString('base64')});
 assert(f.sent.some(raw=>typeof raw==='string'&&JSON.parse(raw).type==='playback.state'&&JSON.parse(raw).speaking));
 f.event({type:'audio.done'});f.pump(48000);assert.equal(JSON.parse(f.sent.filter(raw=>typeof raw==='string'&&JSON.parse(raw).type==='playback.state').at(-1)).speaking,false);
});

test('a slow upstream connect does not capture or overflow pre-call microphone PCM; first greeting is retained',async t=>{
 const f=await fixture(t,'grok',true);await new Promise(r=>setImmediate(r));
 f.ctx.currentTime=10;assert.equal(f.nodes.length,0);assert.equal(f.relay.stats.inputBytes,0);assert.deepEqual(f.errors,[]);
 f.event({type:'ready'});f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.alloc(960,1).toString('base64')});f.event({type:'audio.done'});
 await f.started;const speaker=f.nodes.find(n=>n.name==='v-direct-speaker');assert(speaker);assert.equal(speaker.processor.queue.frames,480);
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');assert(mic);mic.port.onmessage({data:new Int16Array(480).buffer});
 assert.equal(f.relay.stats.inputBytes,960);assert.equal(f.sent.filter(x=>x instanceof ArrayBuffer).length,1);assert.deepEqual(f.errors,[]);
});
test('closing a connecting call cannot attach late microphone or playback nodes',async t=>{
 const f=await fixture(t,'grok',true);const outcome=assert.rejects(f.started,/关闭/);
 f.relay.dispose();await outcome;f.event({type:'ready'});await new Promise(r=>setImmediate(r));assert.equal(f.nodes.length,0);
});

test('a sustained client utterance retires backend final PCM within four 20ms frames, keeps uploading mic, and rejects old tail',async t=>{
 const f=await fixture(t,'seeduplex'),frame=Buffer.from(pcm(24000).buffer).toString('base64');
 f.event({type:'audio',sequence:1,sampleRate:24000,audio:frame,source:'injected-speech',responseId:'final-1'});
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');
 mic.port.onmessage({data:pcm(480,0).buffer});mic.port.onmessage({data:pcm(480,16000).buffer});mic.port.onmessage({data:pcm(480,0).buffer});
 assert.equal(f.relay.stats.clears,0,'silence and one spike are not a speech onset');
 for(let i=0;i<3;i++)mic.port.onmessage({data:pcm(480,3000).buffer});assert.equal(f.relay.stats.clears,0);
 mic.port.onmessage({data:pcm(480,3000).buffer});
 assert.equal(f.relay.stats.clears,1);assert.equal(f.relay.stats.queuedOutputBytes,0);assert(f.pump(1024).every(v=>v===0));
 assert.equal(f.sent.filter(x=>typeof x==='string'&&JSON.parse(x).type==='barge-in').length,1);
 assert.equal(f.sent.filter(x=>x instanceof ArrayBuffer).length,7,'every mic frame remains uploaded');
 f.event({type:'audio',sequence:2,sampleRate:24000,audio:frame,source:'injected-speech',responseId:'final-1'});
 assert.equal(f.relay.stats.queuedOutputBytes,0);assert(f.pump(1024).every(v=>v===0));
 f.event({type:'audio',sequence:3,sampleRate:24000,audio:Buffer.from(pcm(2400,-8192).buffer).toString('base64'),responseId:'next'});f.event({type:'audio.done'});
 const heard=f.pump(48000);assert(heard.some(v=>v===-.25));assert(heard.every(v=>v===0||v===-.25));assert.deepEqual(f.errors,[]);
});
test('ordinary native speech still uses upstream interruption rather than the fixed-speech detector',async t=>{
 const f=await fixture(t,'seeduplex');f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(24000).buffer).toString('base64'),responseId:'native'});
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');for(let i=0;i<10;i++)mic.port.onmessage({data:pcm(480,3000).buffer});assert.equal(f.relay.stats.clears,0);assert.equal(f.relay.stats.inputBytes,9600);
});


test('speaker-gated input cannot interrupt backend playback before a routing decision',async t=>{
 const f=await fixture(t,'seeduplex',false,{inputGated:true});
 f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(24000).buffer).toString('base64'),source:'injected-speech',responseId:'final-1'});
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');for(let i=0;i<10;i++)mic.port.onmessage({data:pcm(480,3000).buffer});
 assert.equal(f.relay.stats.clears,0);assert.equal(f.relay.stats.inputBytes,9600);
 assert(!f.sent.some(x=>typeof x==='string'&&JSON.parse(x).type==='barge-in'));
 f.event({type:'audio.clear'});assert.equal(f.relay.stats.clears,1);
});
test('speaker routing preserves exact ordered PCM with immediate 20ms uplink frames',async t=>{
 const f=await fixture(t,'seeduplex',false,{inputGated:true});const mic=f.nodes.find(n=>n.name==='v-direct-mic');for(let i=1;i<=5;i++)mic.port.onmessage({data:new Int16Array(480).fill(i).buffer});const sent=f.sent.filter(x=>x instanceof ArrayBuffer);assert.equal(sent.length,5);for(let i=0;i<5;i++){assert.equal(sent[i].byteLength,960);assert(new Int16Array(sent[i]).every(n=>n===i+1));}assert.equal(f.relay.stats.inputBytes,4800);
});
test('capture rechecks Safari context after ready, independently of the fulfilled dial resume',async t=>{
 const f=await fixture(t,'seeduplex',true,{resume:ctx=>{ctx.state='running';}});
 f.ctx.state='interrupted';f.event({type:'ready'});await f.started;
 assert.equal(f.ctx.resumeCalls,1);assert.equal(f.nodes.filter(n=>n.name==='v-direct-mic').length,1);
});
test('foreground context interruption resumes once; disposal removes the old recovery listener',async t=>{
 const f=await fixture(t,'seeduplex',false,{resume:ctx=>{ctx.state='running';}});
 f.ctx.state='interrupted';f.listeners.get('statechange')();await Promise.resolve();
 assert.equal(f.ctx.state,'running');assert.equal(f.ctx.resumeCalls,1);
 const old=f.listeners.get('statechange');f.relay.dispose();old();assert.equal(f.ctx.resumeCalls,1);
});
test('input diagnostics distinguish active frames, muted tracks and absent worklet callbacks without retaining PCM',async t=>{
 const f=await fixture(t);const mic=f.nodes.find(n=>n.name==='v-direct-mic');
 mic.port.onmessage({data:new Int16Array(480).fill(1600).buffer});mic.port.onmessage({data:new Int16Array(480).buffer});
 f.relay.dispose();const stats=f.sent.filter(x=>typeof x==='string').map(x=>JSON.parse(x)).find(x=>x.type==='playback.stats');
 assert.equal(stats.inputFrames,2);assert.equal(stats.inputActiveFrames,1);assert.equal(stats.inputBytes,1920);assert.equal(stats.contextState,'running');
 assert.equal('audio' in stats,false);assert.equal('samples' in stats,false);
});

const voiceFrame=()=>Int16Array.from({length:480},(_,i)=>Math.round(6000*Math.sin(2*Math.PI*220*i/24000))).buffer;
test('native speech courtesy pauses within 140ms without deleting unconsumed samples',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true}});
 f.event({type:'audio',responseId:'old',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(24000,8192).buffer).toString('base64')});
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');
 for(let i=0;i<7;i++)mic.port.onmessage({data:voiceFrame()});
 assert.equal(f.relay.stats.nativePauses,1);const before=f.speaker.processor.queue.frames;
 assert(f.pump(4800).every(x=>x===0));assert.equal(f.speaker.processor.queue.frames,before);
 assert.equal(f.relay.stats.clears,0);assert(!f.sent.some(x=>typeof x==='string'&&JSON.parse(x).type==='barge-in'));
 f.event({type:'input.speech.started'});f.event({type:'input.speech.stopped'});
 f.event({type:'audio',responseId:'next',sequence:2,sampleRate:24000,audio:Buffer.from(pcm(2400,-8192).buffer).toString('base64')});
 f.event({type:'audio',responseId:'old',sequence:3,sampleRate:24000,audio:Buffer.from(pcm(2400,8192).buffer).toString('base64')});
 f.event({type:'audio.done'});const played=f.pump(24000).filter(x=>x!==0);
 assert(played.length>0);assert(played.every(x=>x===-.25),'only the new answer may play');assert.equal(f.relay.stats.clears,1);
 assert.equal(f.relay.stats.queuedOutputBytes,0);assert.deepEqual(f.errors,[]);
});
test('short clicks and broadband noise never acquire a native speech pause',()=>{
 const p=new NativeSpeechPause();
 for(let i=0;i<5;i++)assert.equal(p.observe(voiceFrame(),true,i*20),false);
 assert.equal(p.observe(new Int16Array(480).buffer,true,100),false);
 let seed=1234567;const noise=()=>Int16Array.from({length:480},()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return (seed>>16)*.4}).buffer;
 for(let i=0;i<100;i++)assert.equal(p.observe(noise(),true,120+i*20),false);
});
test('an unconfirmed pause expires but recognized speech waits for model disposition',()=>{
 const p=new NativeSpeechPause();for(let i=0;i<7;i++)p.observe(voiceFrame(),true,i*20);
 assert.equal(p.held,true);assert.equal(p.observe(new Int16Array(480).buffer,true,1920),false);
 assert.equal(p.observe(voiceFrame(),true,1940),false,'an expired probe cannot immediately reacquire');
 for(let i=0;i<20;i++)p.observe(new Int16Array(480).buffer,true,4160+i*20);
 p.nativeStarted(4600);assert.equal(p.observe(new Int16Array(480).buffer,true,5000),true);
 p.nativeStopped(5000);assert.equal(p.observe(new Int16Array(480).buffer,true,6799),true);
 assert.equal(p.observe(new Int16Array(480).buffer,true,6800),true);
 assert.equal(p.observe(voiceFrame(),false,7000),false);
 p.reset();for(let i=0;i<607;i++)p.observe(voiceFrame(),true,i*20);
 assert.equal(p.held,false,'a continuous unconfirmed signal cannot hold playback forever');
});
test('paused audio-thread output resumes at the exact sample rather than repeating or dropping a syllable',()=>{
 const q=queue(24000,0);q.push(Int16Array.from([1,2,3,4,5]));q.end();
 assert.equal(Math.round(render(q,1)[0]*32768),1);q.paused=true;
 assert(render(q,5).every(x=>x===0));assert.equal(q.consumed,1);
 q.paused=false;assert.deepEqual([...render(q,4)].map(x=>Math.round(x*32768)),[2,3,4,5]);assert.equal(q.underflows,0);
});

test('speech already underway before first output pauses before the jitter window can play an early reply',()=>{
 const p=new NativeSpeechPause();for(let i=0;i<30;i++)assert.equal(p.observe(voiceFrame(),false,i*20),false);
 assert.equal(p.observe(voiceFrame(),true,600),true,'ongoing speech is known on the first output frame');
});

test('an early reply arriving between syllables still yields before playing',()=>{
 const p=new NativeSpeechPause();for(let i=0;i<20;i++)p.observe(voiceFrame(),false,i*20);
 for(let i=0;i<9;i++)assert.equal(p.observe(new Int16Array(480).buffer,false,400+i*20),false);
 assert.equal(p.observe(new Int16Array(480).buffer,true,580),true,'a 200ms syllable gap is not a completed caller turn');
});

test('unconfirmed speech gets a bounded handover; an ignored acknowledgment cannot wait for a whole generation',()=>{
 const p=new NativeSpeechPause();for(let i=0;i<8;i++)p.observe(voiceFrame(),true,i*20,false);
 assert.equal(p.observe(new Int16Array(480).buffer,true,2500,false),true);
 assert.equal(p.observe(new Int16Array(480).buffer,true,2600,false),false);
 p.generationDone(4000);assert.equal(p.observe(new Int16Array(480).buffer,true,4020,true),false,'a late terminal cannot revive a rejected pause');
 p.nativeStarted(4050);p.nativeStopped(4800);assert.equal(p.observe(new Int16Array(480).buffer,true,6500,true),true);
 assert.equal(p.observe(new Int16Array(480).buffer,true,6600,true),true);
});

test('a confirmed speech stop retires an already-generated response as well as its queued playback',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true}}),frame=value=>Buffer.from(pcm(2400,value).buffer).toString('base64');
 f.event({type:'audio',responseId:'old',sequence:1,sampleRate:24000,audio:frame(8192)});f.event({type:'audio.done'});
 f.event({type:'audio.clear',retiredResponseId:'old'});
 f.event({type:'audio',responseId:'old',sequence:2,sampleRate:24000,audio:frame(8192)});
 assert(f.pump(24000).every(x=>x===0),'a late old tail cannot reacquire playback');
 f.event({type:'audio',responseId:'new',sequence:3,sampleRate:24000,audio:frame(-8192)});f.event({type:'audio.done'});
 assert(f.pump(24000).filter(x=>x!==0).every(x=>x===-.25));
});

for(const nativePlaybackPolicy of ['provider'])test(nativePlaybackPolicy+' turns keep background speech onset from muting the live answer',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true,nativePlaybackPolicy}});
 f.event({type:'audio',responseId:'story',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(24000,8192).buffer).toString('base64')});
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');for(let i=0;i<25;i++)mic.port.onmessage({data:voiceFrame()});
 f.event({type:'input.speech.started'});f.event({type:'input.speech.stopped'});
 assert.equal(f.relay.stats.nativePauses,0);assert.equal(f.relay.stats.clears,0);
 assert(f.pump(9600).some(x=>x===.25));assert.equal(f.relay.stats.inputBytes,25*960);
 assert(!f.sent.some(x=>typeof x==='string'&&JSON.parse(x).type==='barge-in'));
});

for(const nativePlaybackPolicy of ['provider','assisted'])test(nativePlaybackPolicy+' replacement retires the old tail even when local VAD never paused it',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true,nativePlaybackPolicy}}),frame=value=>Buffer.from(pcm(2400,value).buffer).toString('base64');
 f.event({type:'audio',responseId:'old',sequence:1,sampleRate:24000,audio:frame(8192)});
 f.event({type:'audio',responseId:'new',sequence:2,sampleRate:24000,audio:frame(-8192)});
 f.event({type:'audio',responseId:'old',sequence:3,sampleRate:24000,audio:frame(8192)});f.event({type:'audio.done'});
 const played=f.pump(24000).filter(x=>x!==0);assert(played.length>0);assert(played.every(x=>x===-.25));assert.equal(f.relay.stats.clears,1);
});

test('assisted pause needs both local speech and service confirmation',()=>{
 const p=new NativeSpeechPause({minRms:.035,consecutiveOnset:true,trustNativeOnset:false,requireConfirmation:true});
 const quiet=new Int16Array(480).buffer,background=()=>{const a=new Int16Array(voiceFrame());for(let i=0;i<a.length;i++)a[i]*=.2;return a.buffer;};
 p.nativeStarted(0);assert.equal(p.held,false);p.nativeStopped(1,false);
 for(let i=0;i<100;i++)assert.equal(p.observe(i%6===5?quiet:background(),true,i*20),false);
 for(let i=0;i<7;i++)p.observe(voiceFrame(),true,2000+i*20);assert.equal(p.held,false);p.nativeStarted(2140);assert.equal(p.held,true);
 p.ignored();assert.equal(p.observe(voiceFrame(),true,2160),false);
 for(let i=0;i<20;i++)p.observe(quiet,true,2200+i*20);
 for(let i=0;i<7;i++)p.observe(voiceFrame(),true,2600+i*20);assert.equal(p.held,false);p.nativeStarted(2740);assert.equal(p.held,true);
});
test('assisted ignored-turn release is scoped to the preserved response',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true,nativePlaybackPolicy:'assisted'}});
 f.event({type:'audio',responseId:'story',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(24000,8192).buffer).toString('base64')});
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');for(let i=0;i<8;i++)mic.port.onmessage({data:voiceFrame()});
 assert.equal(f.relay.stats.nativePauses,0);
 f.event({type:'input.speech.started'});assert.equal(f.relay.stats.nativePauses,1);
 f.event({type:'input.speech.ignored',preservedResponseId:'stale'});assert.equal(f.relay.stats.nativeResumes,0);
 f.event({type:'input.speech.ignored',preservedResponseId:'story'});assert.equal(f.relay.stats.nativeResumes,1);
 assert(f.pump(9600).some(x=>x===.25));assert.equal(f.relay.stats.clears,0);
});

test('scoped server replacement clears a generated old queue before new PCM and ignores its late completion',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true,nativePlaybackPolicy:'assisted'}}),frame=(count,value)=>Buffer.from(pcm(count,value).buffer).toString('base64');
 f.event({type:'audio',responseId:'old',sequence:1,sampleRate:24000,audio:frame(120000,8192)});f.event({type:'audio.done',responseId:'old'});
 assert(f.pump(9600).some(x=>x===.25));
 // Legacy cached notice may still arrive from an older server.
 f.event({type:'audio',source:'cached-native-tool-start',sequence:2,sampleRate:24000,audio:frame(24000,8192)});
 f.event({type:'audio.clear',reason:'response-replaced',retiredResponseId:'old'});
 assert(f.pump(24000).every(x=>x===0),'old audio stops while the next answer has no PCM yet');
 f.event({type:'audio',responseId:'next',sequence:3,sampleRate:24000,audio:frame(2400,-8192)});
 f.event({type:'audio.done',responseId:'old'});assert.equal(f.speaker.processor.queue.complete,false);
 f.event({type:'audio',responseId:'old',sequence:4,sampleRate:24000,audio:frame(2400,8192)});
 f.event({type:'audio.done',responseId:'next'});
 const heard=f.pump(24000).filter(x=>x!==0);assert(heard.length>0);assert(heard.every(x=>x===-.25));assert.deepEqual(f.errors,[]);
});

test('a delayed scoped clear for a retired response leaves the current browser queue intact',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true,nativePlaybackPolicy:'assisted'}}),frame=value=>Buffer.from(pcm(24000,value).buffer).toString('base64');
 f.event({type:'audio',responseId:'old',sequence:1,sampleRate:24000,audio:frame(8192)});
 f.event({type:'audio',responseId:'next',sequence:2,sampleRate:24000,audio:frame(-8192)});
 f.event({type:'audio.clear',retiredResponseId:'old'});f.event({type:'audio.done',responseId:'next'});
 const heard=f.pump(48000).filter(x=>x!==0);assert(heard.length>0);assert(heard.every(x=>x===-.25));
});

for(const ended of [true,false])test('recognized interruption stays silent through a delayed replacement; generationComplete='+ended,async t=>{
 let now=0;const oldPerformance=globalThis.performance;
 globalThis.performance={now:()=>now};t.after(()=>{globalThis.performance=oldPerformance;});
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true,nativePlaybackPolicy:'assisted'}});
 const audio=(id,n,value,sequence)=>f.event({type:'audio',responseId:id,sequence,sampleRate:24000,audio:Buffer.from(pcm(n,value).buffer).toString('base64')});
 audio('old',120000,8192,1);if(ended)f.event({type:'audio.done',responseId:'old'});
 assert(f.pump(9600).some(x=>x===.25));
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');
 for(let i=0;i<8;i++){now+=20;mic.port.onmessage({data:voiceFrame()});}
 f.event({type:'input.speech.started'});f.event({type:'input.speech.stopped',recognized:true});
 const consumed=f.speaker.processor.queue.consumed;
 for(const at of [2500,5000,16000,60000]){
  now=at;mic.port.onmessage({data:new Int16Array(480).buffer});
  assert(f.pump(9600).every(x=>x===0),'old answer must not resume while awaiting a response at '+at);
  assert.equal(f.speaker.processor.queue.consumed,consumed);
 }
 f.event({type:'input.speech.ignored',preservedResponseId:'stale'});
 assert(f.pump(9600).every(x=>x===0));
 f.event({type:'audio.clear',retiredResponseId:'old'});
 audio('next',2400,-8192,2);f.event({type:'audio.done',responseId:'next'});
 const heard=f.pump(24000).filter(x=>x!==0);assert(heard.length>0);assert(heard.every(x=>x===-.25));
});
test('recognized speech can still be ignored; failed or empty recognition remains bounded',()=>{
 const quiet=new Int16Array(480).buffer;
 for(const recognized of [true,false]){
  const p=new NativeSpeechPause({trustNativeOnset:false});for(let i=0;i<8;i++)p.observe(voiceFrame(),true,i*20);
  p.nativeStarted(160);p.nativeStopped(400,recognized);
  assert.equal(p.observe(quiet,true,20000),recognized);
  if(recognized){p.nativeStarted(20020);p.nativeStopped(20040,false);assert.equal(p.observe(quiet,true,23000),true,'a later failed probe cannot release a pending recognized turn');}
  p.ignored();assert.equal(p.observe(quiet,true,20020),false);
  p.reset();assert.equal(p.observe(quiet,true,20040),false);
 }
});

test('assisted sustained unconfirmed sound never pauses queued speech',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true,nativePlaybackPolicy:'assisted'}});
 f.event({type:'audio',responseId:'story',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(24000,8192).buffer).toString('base64')});
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');
 for(let i=0;i<3000;i++)mic.port.onmessage({data:voiceFrame()});
 assert.equal(f.relay.stats.nativePauses,0);assert.equal(f.relay.stats.clears,0);
 assert(f.pump(9600).some(x=>x===.25));
});

test('assisted service onset may precede local corroboration but cannot survive expiration or stop',()=>{
 for(const delay of [0,3000]){
  const p=new NativeSpeechPause({trustNativeOnset:false,requireConfirmation:true});p.nativeStarted(0);
  for(let i=0;i<8;i++)p.observe(voiceFrame(),true,delay+i*20);
  assert.equal(p.held,delay===0);
 }
 const p=new NativeSpeechPause({trustNativeOnset:false,requireConfirmation:true});p.nativeStarted(0);p.nativeStopped(10,false);
 for(let i=0;i<8;i++)p.observe(voiceFrame(),true,20+i*20);
 assert.equal(p.held,false);
});

test('speaker mute silences rendered audio and AEC reference while microphone and FIFO keep running',async t=>{
 const references=[];
 const f=await fixture(t,'seeduplex',false,{renderReference:buffer=>references.push(new Float32Array(buffer))});
 f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(24000,8192).buffer).toString('base64')});
 assert(f.pump(12000).some(value=>value!==0));
 const consumed=f.speaker.processor.queue.consumed;
 f.relay.setOutputMuted(true);references.length=0;
 assert(f.pump(2400).every(value=>value===0));
 assert(f.speaker.processor.queue.consumed>consumed,'muting must consume rather than queue stale speech');
 assert(references.length>0);assert(references.at(-1).every(value=>value===0),'AEC sees the sound actually rendered');
 const mic=f.nodes.find(n=>n.name==='v-direct-mic'),before=f.relay.stats.inputBytes;
 mic.port.onmessage({data:pcm(480,3000).buffer});assert.equal(f.relay.stats.inputBytes,before+960);
 f.relay.setOutputMuted(false);assert(f.pump(2400).some(value=>value!==0));
});

test('hardware PCM uses the existing relay once, without an output-clock recapture, and respects mute and teardown',async t=>{
 let receive,unsubscribed=0;const track={enabled:true,readyState:'live'};
 const f=await fixture(t,'seeduplex',false,{stream:{getAudioTracks:()=>[track]},subscribePcm:fn=>{receive=fn;return ()=>unsubscribed++;},startCapture:()=>{assert.equal(typeof receive,'function');}});
 assert.equal(f.nodes.filter(n=>n.name==='v-direct-mic').length,0);
 const first=new Int16Array(480).fill(3210);receive(first.buffer);
 let binary=f.sent.filter(x=>x instanceof ArrayBuffer);assert.equal(binary.length,1);assert.deepEqual(new Int16Array(binary[0]),first);
 track.enabled=false;receive(new Int16Array(480).fill(3210).buffer);binary=f.sent.filter(x=>x instanceof ArrayBuffer);assert(new Int16Array(binary[1]).every(x=>x===0));
 track.enabled=true;receive(new Int16Array(480).fill(-4321).buffer);binary=f.sent.filter(x=>x instanceof ArrayBuffer);assert(new Int16Array(binary[2]).every(x=>x===-4321));
 f.relay.dispose();receive(first.buffer);assert.equal(unsubscribed,1);assert.equal(f.sent.filter(x=>x instanceof ArrayBuffer).length,3);
});

test('parallel device preparation buffers early model output and starts input only after both are ready',async t=>{
 let release,begin=0,sink;const prepared=new Promise(r=>release=r);
 const f=await fixture(t,'seeduplex',true,{stream:undefined,prepareCapture:()=>prepared});
 f.event({type:'ready'});f.event({type:'audio',sequence:1,sampleRate:24000,audio:Buffer.alloc(960,1).toString('base64')});f.event({type:'audio.done'});
 await new Promise(r=>setImmediate(r));assert.equal(f.nodes.length,0);assert.equal(begin,0);
 release({stream:{},subscribePcm:listener=>{sink=listener;return()=>{};},startCapture:()=>{begin++;}});await f.started;
 assert.equal(begin,1);assert.equal(f.nodes.length,1);assert.equal(f.nodes[0].processor.queue.frames,480);
 sink(new Int16Array(480).buffer);assert.equal(f.relay.stats.inputBytes,960);
});
test('a cancelled call releases late prepared hardware without attaching playback or starting capture',async t=>{
 let release,disposed=0,begin=0;const prepared=new Promise(r=>release=r);
 const f=await fixture(t,'seeduplex',true,{stream:undefined,prepareCapture:()=>prepared});f.event({type:'ready'});await new Promise(r=>setImmediate(r));f.relay.dispose();
 release({stream:{},dispose:()=>{disposed++;},startCapture:()=>{begin++;}});await f.started;
 assert.equal(disposed,1);assert.equal(begin,0);assert.equal(f.nodes.length,0);
});

test('a congested uplink sheds microphone frames and only a stuck one ends the call',async t=>{
 const f=await fixture(t,'grok'),mic=f.nodes.find(n=>n.name==='v-direct-mic'),sock=f.socket();
 const realNow=performance.now;let clock=1000;performance.now=()=>clock;t.after(()=>{performance.now=realNow});
 const frame=()=>{clock+=20;mic.port.onmessage({data:new Int16Array(480).buffer});};
 sock.bufferedAmount=96001;frame();frame();assert.equal(f.relay.stats.droppedInputFrames,2);assert.deepEqual(f.errors,[]);
 sock.bufferedAmount=30000;frame();assert.equal(f.relay.stats.droppedInputFrames,3);
 sock.bufferedAmount=1000;frame();assert.equal(f.relay.stats.droppedInputFrames,3);assert.deepEqual(f.errors,[]);
 sock.bufferedAmount=96001;frame();clock+=31000;frame();assert.deepEqual(f.errors,['音频上传积压，请重新拨号']);assert(f.events.some(e=>e.type==='upload.backpressure'));
});

test('marks go out behind the microphone audio, and audio the service reports seconds late is held until that queue drains',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 const f=await fixture(t,'seeduplex'),mic=f.nodes.find(n=>n.name==='v-direct-mic');
 const binary=()=>f.sent.filter(e=>e instanceof ArrayBuffer).length,frame=()=>mic.port.onmessage({data:new Int16Array(480).buffer});
 t.mock.timers.tick(1000);t.mock.timers.tick(1000);
 const marks=f.sent.filter(e=>typeof e==='string'&&JSON.parse(e).type==='uplink.mark').map(JSON.parse);
 assert.equal(marks.length,2);assert.ok(marks.every(m=>Number.isFinite(m.at)));
 frame();assert.equal(binary(),1);
 f.event({type:'uplink.lag',behind:true,lagMs:2400});frame();frame();
 assert.equal(binary(),1);assert.equal(f.relay.stats.lagShedFrames,2);assert.equal(f.relay.stats.uplinkLagMs,2400);assert.deepEqual(f.errors,[]);
 f.event({type:'uplink.lag',behind:false,lagMs:300});frame();assert.equal(binary(),2);assert.equal(f.relay.stats.lagShedFrames,2);
 f.relay.dispose();const before=f.sent.length;t.mock.timers.tick(3000);assert.equal(f.sent.length,before,'no marks after the call');
});

test('one TV hardware batch reaches the relay in order without waiting for another packet',async t=>{
 let receive;const f=await fixture(t,'seeduplex',false,{stream:{getAudioTracks:()=>[]},subscribePcm:fn=>{receive=fn;}});
 for(let i=1;i<=3;i++)receive(new Int16Array(480).fill(i).buffer,i===3);
 const sent=f.sent.filter(frame=>frame instanceof ArrayBuffer);assert.equal(sent.length,1);
 const pcm=new Int16Array(sent[0]);assert.equal(pcm.length,1440);
 for(let i=0;i<3;i++)assert(pcm.subarray(i*480,(i+1)*480).every(v=>v===i+1));
 f.relay.dispose();
});

test('when the service asks for it, speech over V softens V instead of stopping it, and comes back when V goes on',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true,nativeSpeechYield:'duck'}});
 f.event({type:'audio',responseId:'lesson',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(48000,8192).buffer).toString('base64')});
 assert(f.pump(9600).some(x=>x===.25),'full volume before anyone speaks');
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');
 for(let i=0;i<7;i++)mic.port.onmessage({data:voiceFrame()});
 f.event({type:'input.speech.started'});
 assert.equal(f.relay.stats.nativePauses,1);assert(f.events.some(e=>e.type==='playback.duplex-paused'&&e.mode==='duck'));
 const before=f.speaker.processor.queue.frames,ducked=f.pump(9600);
 assert(f.speaker.processor.queue.frames<before,'the speech keeps playing');
 assert(Math.abs(ducked.at(-1)-.25*DUCK_GAIN)<1e-3,'at a quarter of its volume');assert(ducked.every(x=>x>0),'never silent, never a click');
 f.event({type:'input.speech.stopped',recognized:true});
 f.event({type:'input.speech.ignored',preservedResponseId:'lesson'});
 const after=f.pump(9600);assert(Math.abs(after.at(-1)-.25)<1e-3,'back to full volume');
 assert.equal(f.relay.stats.clears,0);
 // V does answer: the answer replaces the speech, at full volume.
 for(let i=0;i<7;i++)mic.port.onmessage({data:voiceFrame()});
 f.event({type:'input.speech.started'});f.event({type:'input.speech.stopped',recognized:true});
 f.event({type:'audio',responseId:'answer',sequence:2,sampleRate:24000,audio:Buffer.from(pcm(4800,-8192).buffer).toString('base64')});
 const answer=f.pump(9600).filter(x=>x!==0);assert.equal(f.relay.stats.clears,1);assert(answer.length>0&&answer.every(x=>x<0));assert(Math.abs(answer.at(-1)+.25)<1e-3);
});
test('without the service asking, speech over V still pauses it (iOS and older pages unchanged)',async t=>{
 const f=await fixture(t,'seeduplex',false,{reservation:{nativeDuplex:true}});
 f.event({type:'audio',responseId:'lesson',sequence:1,sampleRate:24000,audio:Buffer.from(pcm(24000,8192).buffer).toString('base64')});
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');for(let i=0;i<7;i++)mic.port.onmessage({data:voiceFrame()});
 assert(f.events.some(e=>e.type==='playback.duplex-paused'&&e.mode==='pause'));assert(f.pump(4800).every(x=>x===0));
});
test('a link that goes silent is reported as cut once the service has shown it sends keepalives',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 let now=0;const closes=[];
 const f=await fixture(t,'seedrealtime',false,{clock:()=>now,onClosed:c=>closes.push(c)});
 const tick=ms=>{for(let i=0;i<ms/1000;i++){now+=1000;t.mock.timers.tick(1000);}};
 // No keepalive yet (an older service): a quiet call is never judged.
 tick(30000);assert.equal(closes.length,0);
 f.socket().onmessage({data:'{"type":"keepalive"}'});
 tick(11000);assert.equal(closes.length,0,'a keepalive every 5 s keeps the call');
 f.socket().onmessage({data:'{"type":"keepalive"}'});tick(12000);assert.equal(closes.length,0);
 tick(1000);assert.equal(closes.length,1,'13 s of nothing: the link is gone');
 assert.equal(closes[0].clean,false);assert.equal(closes[0].dead,true);
 f.socket().close();assert.equal(closes.length,1,'the late close of the dead socket is not reported again');
});
test('after the phone said it was offline, a silent link is given up sooner; a suspended page is not a dead link',async t=>{
 t.mock.timers.enable({apis:['setInterval']});
 let now=0;const closes=[],handlers=new Map(),old={add:globalThis.addEventListener,remove:globalThis.removeEventListener};
 globalThis.addEventListener=(name,cb)=>handlers.set(name,cb);globalThis.removeEventListener=name=>handlers.delete(name);
 t.after(()=>{globalThis.addEventListener=old.add;globalThis.removeEventListener=old.remove;});
 const f=await fixture(t,'seedrealtime',false,{clock:()=>now,onClosed:c=>closes.push(c)});
 f.socket().onmessage({data:'{"type":"keepalive"}'});
 // The page is frozen for 40 s and wakes up: the check restarts the count rather than calling the link dead.
 now+=40000;t.mock.timers.tick(1000);assert.equal(closes.length,0);
 for(let i=0;i<5;i++){now+=1000;t.mock.timers.tick(1000);}assert.equal(closes.length,0);
 handlers.get('offline')();
 for(let i=0;i<3&&!closes.length;i++){now+=1000;t.mock.timers.tick(1000);}
 assert.equal(closes.length,1);assert.equal(closes[0].offline,true);
 f.relay.dispose();assert(!handlers.has('offline'),'the listener goes with the call');
});

for(const [provider,ms,count] of [['gpt-live-11',20,48],['seedrealtime',500,4],['ultra',375,3]]) {
 test(provider+' worklet uses a burst already present, preserving every sample through a half-second delivery stall',async t=>{
  const f=await fixture(t,provider);
  const packet=(sequence,ms)=>f.event({type:'audio',sequence,sampleRate:24000,audio:Buffer.from(pcm(24*ms).buffer).toString('base64')});
  for(let i=1;i<=count;i++)packet(i,ms);
  const q=f.speaker.processor.queue;
  const first=f.pump(48*500);
  assert(first.every(v=>v>0));
  assert.equal(f.relay.stats.burstStarts,1);
  assert.equal(f.relay.stats.burstUnderflows,0);
  packet(count+1,200);f.event({type:'audio.done'});f.pump(48*(ms*count+200));
  assert.equal(q.consumed,24*(ms*count+200));
  assert.equal(q.underflows,0);
 });
}
test('one large packet, starvation and a subsequent clear keep the full jitter window',()=>{
 const q=new PcmPlaybackQueue(48000,120,undefined,{burstStartMs:800});
 q.push(pcm(24*800));assert(render(q,128).every(v=>v===0));
 for(let i=0;i<400;i++)render(q,128);
 assert.equal(q.underflows,1);
 q.clear();q.push(pcm(24*400));q.push(pcm(24*400));
 assert(render(q,128).every(v=>v===0));
});

// An unconditional 640 ms start would underrun where the original window
// would have bridged the next gap. Use real audio-thread message handlers.
for (const [provider, packet, count, gap] of [
  // Observed gap lengths, deliberately paired with the early candidate's
  // exact startup reserves. The previous candidate underruns in both cases.
  ['seedrealtime', 500, 3, 1508], ['ultra', 500, 2, 1018],
  ['seedrealtime', 341, 2, 750], ['ultra', 375, 2, 830], ['gpt-live-11', 20, 32, 820],
]) test(provider+' retains its original jitter protection across a '+gap+' ms gap', async t => {
  const f=await fixture(t,provider);
  const push=(sequence,ms)=>f.event({type:'audio',sequence,sampleRate:24000,audio:Buffer.from(pcm(24*ms).buffer).toString('base64')});
  for(let i=1;i<=count;i++)push(i,packet);
  const before=f.pump(gap*48);
  assert(before[0]===0 && before.at(-1)>0);
  assert.equal(f.relay.stats.burstStarts,0);
  push(count+1,300);
  f.event({type:'audio.done'});
  f.pump(48000);
  const q=f.speaker.processor.queue;
  assert.equal(q.consumed,24*(packet*count+300));
  assert.equal(q.underflows,0);
});

test('a gap after an early start is counted through clears and disables early starts for this call', async t => {
  const f=await fixture(t,'ultra');
  let sequence=0;
  const burst=()=>{
    for(let n=0;n<3;n++)f.event({type:'audio',sequence:++sequence,sampleRate:24000,audio:Buffer.from(pcm(24*375).buffer).toString('base64')});
  };
  burst();
  f.pump(48*1250);
  assert.deepEqual([f.relay.stats.burstStarts,f.relay.stats.burstUnderflows],[1,1]);
  f.event({type:'audio.clear'});
  burst();
  assert(f.pump(48*60).every(x=>x===0));
  f.event({type:'audio.done'});
  f.pump(48*1250);
  assert.deepEqual([f.relay.stats.burstStarts,f.relay.stats.burstUnderflows],[1,1]);
});

test('local speech softens a relayed answer before confirmation without losing samples or muting its successor',async t=>{
 const f=await fixture(t,'gpt-live-12',false,{reservation:{localSpeechYield:'duck'}});
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');
 const frame=value=>Buffer.from(pcm(48000,value).buffer).toString('base64');
 f.event({type:'audio',responseId:'long',sequence:1,sampleRate:24000,audio:frame(8192)});
 assert(f.pump(19200).some(x=>x===.25));
 for(let i=0;i<6;i++)mic.port.onmessage({data:voiceFrame()});
 assert.equal(f.relay.stats.nativePauses,0);
 mic.port.onmessage({data:voiceFrame()});
 assert.equal(f.relay.stats.nativePauses,1);
 assert(Math.abs(f.pump(19200).at(-1)-.25*DUCK_GAIN)<1e-3);
 for(let i=0;i<16;i++)mic.port.onmessage({data:new Int16Array(480).buffer});
 assert(Math.abs(f.pump(19200).at(-1)-.25)<1e-3);
 assert.equal(f.relay.stats.clears,0);
 assert(!f.sent.some(x=>typeof x==='string'&&JSON.parse(x).type==='barge-in'));
 for(let i=0;i<7;i++)mic.port.onmessage({data:voiceFrame()});
 f.event({type:'audio.clear',reason:'barge-in',retiredResponseId:'long'});
 f.event({type:'audio',responseId:'next',sequence:2,sampleRate:24000,audio:frame(-8192)});
 assert.equal(f.pump(19200).at(-1),-.25);
});

for(const [provider,armed] of [['ultra',true],['ultra',false],['grok',true]])test('one-call recording before greeting '+provider+' '+armed,async t=>{
 const f=await fixture(t,provider,false,{recordOnConnect:armed});
 f.event({type:'ready'});
 const messages=f.sent.filter(v=>typeof v==='string').map(v=>JSON.parse(v));
 const start=messages.filter(v=>v.type==='listening.record'&&v.start);
 assert.equal(start.length,Number(armed&&provider==='ultra'));
 if(start.length){
  assert.equal(start[0].retention,'keep');
  assert(messages.indexOf(start[0])<messages.findIndex(v=>v.type==='greeting'));
 }
});

test('recorder shows a request before acknowledgement, including on a late availability event',async t=>{
  const f=await fixture(t,'ultra',false,{recordOnConnect:true});
  const states=()=>f.events.filter(e=>e.kind==='lab').map(e=>e.record);
  const update=record=>f.event({type:'listening.state',kind:'lab',record});
  assert.deepEqual(states(),['requested']);
  update('available');
  f.relay.recordListening(true);
  assert.deepEqual(states(),['requested']);
  assert.equal(f.sent.filter(s=>typeof s==='string' && JSON.parse(s).type==='listening.record').length,1);
  update('recording');update('saving');update('saved');
  assert.deepEqual(states(),['requested','recording','saving','saved']);
});

test('an in-call recording that fails to start is never shown as recording',async t=>{
  const f=await fixture(t,'ultra');
  f.relay.recordListening(true);
  const request=f.sent.filter(s=>typeof s==='string').map(s=>JSON.parse(s)).find(e=>e.type==='listening.record');
  assert.deepEqual(request,{type:'listening.record',start:true,retention:'keep'});
  f.event({type:'listening.state',kind:'lab',record:'unavailable'});
  assert.deepEqual(f.events.filter(e=>e.kind==='lab').map(e=>e.record),['requested','unavailable']);
});

// A phone's local foreground pause is a reversible hint only. No keywords,
// ticket changes, early retirements or call actions are allowed here.
const probeReservation={nativeDuplex:true,nativePlaybackPolicy:'assisted',providerTurnEvents:true,localSpeechYield:'pause'};
const softFrames=(seconds=.6)=>{
 const v=vowel(seconds,-33,180);
 return Array.from({length:Math.floor(v.length/320)},(_,frame)=>Int16Array.from({length:480},(_,i)=>Math.round(v[frame*320+Math.floor(i*2/3)])).buffer);
};
function feedLocal(f,frames=softFrames()) {
 const mic=f.nodes.find(n=>n.name==='v-direct-mic');
 for(const frame of frames)mic.port.onmessage({data:frame});
}
const sampleLine=(f,id,n,sequence)=>f.event({type:'audio',responseId:id,sequence,sampleRate:24000,audio:Buffer.from(pcm(n,8192).buffer).toString('base64')});
const cursors=f=>f.sent.filter(x=>typeof x==='string').map(x=>JSON.parse(x)).filter(x=>x.type==='playback.cursor');

test('an acoustic release keeps the exact audio and cannot overrule a subsequent real onset',async t=>{
 const f=await fixture(t,'ultra',false,{reservation:probeReservation});
 sampleLine(f,'line',48000,1);f.pump(9600);feedLocal(f);
 assert.equal(cursors(f).at(-1).paused,true);
 const release={type:'input.playback-probe',responseId:'line',playedMs:cursors(f).at(-1).playedMs,foreground:false};
 f.event({...release,responseId:'old'});
 f.event({...release,playedMs:release.playedMs-40});
 assert(f.pump(1280).every(x=>x===0));
 f.event(release);
 assert.equal(cursors(f).at(-1).paused,false);
 assert(f.pump(1280).every(x=>x===.25));
 f.event({type:'input.speech.started'});
 assert.equal(cursors(f).at(-1).paused,true);
 f.event(release);
 assert(f.pump(1280).every(x=>x===0));
 f.event({type:'input.speech.ignored',preservedResponseId:'line'});
 assert(f.pump(1280).every(x=>x===.25));
 assert.equal(f.relay.stats.clears,0);
});

test('a current caller extends only the matching probe and it remains bounded if ASR never arrives',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 // Advance the timer and its monotonic deadline together. Otherwise
 // the second timeout is scheduled from an arbitrary fractional real
 // clock, and can miss the test's exact boundary under load.
 let ms=0;
 t.mock.method(performance,'now',()=>ms);
 const advance=delta=>{ms+=delta;t.mock.timers.tick(delta);};
 const f=await fixture(t,'ultra',false,{reservation:probeReservation});
 sampleLine(f,'line',48000,1);f.pump(9600);feedLocal(f);
 const {responseId,playedMs}=cursors(f).at(-1);
 f.event({type:'input.playback-probe',responseId,playedMs,foreground:true});
 advance(1050);
 f.event({type:'input.playback-probe',responseId,playedMs,foreground:false});
 assert(f.pump(1280).every(x=>x===0));
 advance(1349);
 assert(f.pump(1280).every(x=>x===0));
 advance(1);
 assert(f.pump(1280).every(x=>x===.25));
 assert.equal(f.relay.stats.nativeResumes,1);
});

test('Ultra local voice pauses an already playing second line, reports its exact cursor and keeps the original samples',async t=>{
 const f=await fixture(t,'ultra',false,{reservation:probeReservation});
 sampleLine(f,'earlier',4800,1);f.event({type:'audio.done',responseId:'earlier'});
 f.pump(9600);sampleLine(f,'story',48000,2);f.pump(9600);
 feedLocal(f);
 assert.deepEqual(cursors(f),[{type:'playback.cursor',responseId:'story',paused:true,playedMs:200}]);
 assert.equal(f.relay.stats.voiceProbes,1);
 const before=f.speaker.processor.queue.frames;
 assert(f.pump(9600).every(x=>x===0));assert.equal(f.speaker.processor.queue.frames,before);
 f.event({type:'input.speech.started'});f.event({type:'input.speech.stopped',recognized:true});
 f.event({type:'input.speech.ignored',preservedResponseId:'earlier'});assert(f.pump(1280).every(x=>x===0));
 f.event({type:'input.speech.ignored',preservedResponseId:'story'});
 assert.deepEqual(cursors(f).at(-1),{type:'playback.cursor',responseId:'story',paused:false,playedMs:200});
 assert(f.pump(9600).every(x=>x===.25));assert.equal(f.relay.stats.clears,0);
 assert(!f.sent.some(x=>typeof x==='string'&&JSON.parse(x).type==='barge-in'));
 assert.deepEqual(f.errors,[]);
});

test('an abandoned Ultra probe releases with a stalled microphone, but a delayed ASR onset is still respected',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=await fixture(t,'ultra',false,{reservation:probeReservation});
 sampleLine(f,'story',48000,1);f.pump(9600);feedLocal(f);
 assert.equal(f.relay.stats.nativePauses,1);t.mock.timers.tick(1001);
 assert.equal(f.relay.stats.nativeResumes,1);assert(f.pump(1280).some(x=>x===.25));
 f.event({type:'input.speech.started'});assert.equal(f.relay.stats.nativePauses,2);
 assert(f.pump(1280).every(x=>x===0));f.event({type:'audio.clear',retiredResponseId:'story'});
 sampleLine(f,'answer',48000,2);f.event({type:'audio.done',responseId:'answer'});
 assert(f.pump(9600).every(x=>x===.25));assert.deepEqual(f.errors,[]);
});

test('an Ultra ASR confirmation owns the pause even after the local deadline',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=await fixture(t,'ultra',false,{reservation:probeReservation});
 sampleLine(f,'story',48000,1);f.pump(9600);feedLocal(f);
 f.event({type:'input.speech.started'});f.event({type:'input.speech.stopped',recognized:true});
 t.mock.timers.tick(1500);assert(f.pump(1280).every(x=>x===0));
 assert.equal(f.relay.stats.nativeResumes,0);
 f.event({type:'audio.clear',retiredResponseId:'story'});
 sampleLine(f,'new',24000,2);f.event({type:'audio.done',responseId:'new'});
 assert(f.pump(9600).every(x=>x===.25));
});

test('a new response, disabled output and a retired probe cannot leak a hold across epochs',()=>{
 const pause=new NativeSpeechPause({probe:createVoiceProbe(),minRms:.035,consecutiveOnset:true,trustNativeOnset:false,requireConfirmation:true});
 const frames=softFrames();let now=0;
 for(const x of frames)assert(!pause.observe(x,false,now+=20));
 assert(!pause.observe(frames[0],true,now+=20));
 for(const x of frames)pause.observe(x,true,now+=20);
 assert(pause.held);pause.nativeStopped(now,false);assert(!pause.held);
 pause.reset();assert(!pause.held);pause.nativeStarted(now);assert(!pause.held);
 for(const x of frames)pause.observe(x,true,now+=20);
 assert(pause.held&&pause.native&&!pause.probing);
});

test('a service ignore cannot repeatedly pause the rest of a quiet sustained utterance',()=>{
 const pause=new NativeSpeechPause({probe:createVoiceProbe(),minRms:.035,consecutiveOnset:true,trustNativeOnset:false,requireConfirmation:true});
 let at=0;const frames=softFrames(3);
 for(const x of frames.slice(0,20))pause.observe(x,true,at+=20);
 assert(pause.held);pause.nativeStarted(at);pause.ignored();
 for(const x of frames.slice(20))assert(!pause.observe(x,true,at+=20));
 for(let i=0;i<25;i++)pause.observe(new ArrayBuffer(960),true,at+=20);
 for(const x of frames.slice(0,20))pause.observe(x,true,at+=20);
 assert(pause.held);
});

function localPause(){
 return new NativeSpeechPause({probe:createVoiceProbe(),minRms:.035,consecutiveOnset:true,trustNativeOnset:false,requireConfirmation:true});
}

test('continuing speech bridges a late ASR onset, a short sound still releases on time',()=>{
 const frames=softFrames(1.3);
 for(const [length,stillHeld] of [[16,false],[42,true],[65,true]]){
  const p=localPause();let at=0,first;
  for(const x of frames.slice(0,length))if(p.observe(x,true,at+=20))first??=at;
  assert.equal(first,160);
  const arrival=length===65?2060:1340;
  while(at<first+arrival)p.observe(new ArrayBuffer(960),true,at+=20);
  assert.equal(p.held,stillHeld);
  if(stillHeld){
   p.nativeStarted(at);assert(p.held&&!p.probing);
   p.nativeStopped(at,true);assert(p.held);p.ignored();assert(!p.held);
  }
 }
});

test('a continuous background does not borrow each reply, a new voice or confirmed speech still can',()=>{
 const p=localPause(),q=localPause();let at=0;
 for(const frame of softFrames(4)){
  at+=20;
  for(const state of [p,q])assert(!state.observe(frame,at>2200,at));
 }
 p.nativeStarted(at);assert(p.held&&!p.probing);
 for(const frame of softFrames(.4)){
  const louder=Int16Array.from(new Int16Array(frame),x=>x*4);
  q.observe(louder.buffer,true,at+=20);
 }
 assert(q.probing);
});

test('an extended local pause has a wall-clock timeout even if microphone delivery stops',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=await fixture(t,'ultra',false,{reservation:probeReservation});
 sampleLine(f,'story',48000,1);f.pump(9600);
 const origin=performance.now();
 let at=0;
 t.mock.method(performance,'now',()=>origin+at);
 for(const frame of softFrames(1.2)){at+=20;t.mock.timers.tick(20);feedLocal(f,[frame]);}
 assert.equal(f.relay.stats.nativePauses,1);assert.equal(f.relay.stats.nativeResumes,0);
 at+=1500;t.mock.timers.tick(1500);
 assert.equal(f.relay.stats.nativeResumes,1);assert(f.pump(1280).some(x=>x===.25));
});

test('an articulated interruption can bridge a late first word only after a quiet onset',()=>{
 const frames=softFrames(4), quiet=new ArrayBuffer(960);
 for(const mode of ['late','absent','room','vowel','gap','consonant','reset']){
  const p=localPause();let at=0,first,released;
  for(const x of frames.slice(0,100))p.observe(mode==='room'?x:quiet,false,at+=20);
  for(const [i,x] of frames.entries()){
   const mic=mode==='room'?Int16Array.from(new Int16Array(x),v=>v*4).buffer:x;
   const silent=(mode!=='vowel'&&i%25>=19)||(mode==='gap'&&i>=41&&i<82);
   const hiss=mode==='consonant'&&i>=68&&i<95;
   const unvoiced=hiss?Int16Array.from({length:480},(_,j)=>j%2?900:-900).buffer:undefined;
   const held=p.observe(unvoiced??(silent?quiet:mic),true,at+=20);
   if(held)first??=at;
   if(first&&!held){released=at-first;break;}
   if(first&&at-first===2900&&mode==='late'){
    assert(p.probing&&held);
    p.nativeStarted(at);
    assert(p.native&&!p.probing);
   }
   if(first&&at-first===2700&&mode==='reset'){
    assert(held);
    p.reset();
    assert(!p.held&&!p.probing);
    assert.equal(p.probe.continuingPhrase(),false);
    break;
   }
  }
  assert(first,mode);
  if(mode==='absent'||mode==='consonant')assert.equal(released,3300);
  else if(mode==='late')assert(p.native&&p.held&&!released);
  else if(mode!=='reset')assert(released<=2400,mode);
 }
});

test('a long unrecognized vowel gets one bounded probe, and late service speech can still take over',()=>{
 const pause=new NativeSpeechPause({probe:createVoiceProbe(),minRms:.035,consecutiveOnset:true,trustNativeOnset:false,requireConfirmation:true});
 let at=0, holds=0;
 for(const x of softFrames(3)){
  const was=pause.held;
  if(pause.observe(x,true,at+=20)&&!was)holds++;
 }
 assert.equal(holds,1);assert.equal(pause.held,false);
 pause.nativeStarted(at);assert.equal(pause.held,true);
 pause.nativeStopped(at,false);assert.equal(pause.held,false);
});

test('an independently measured guest phrase protects only a matching unconfirmed probe from its original onset',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=await fixture(t,'ultra',false,{reservation:probeReservation});
 sampleLine(f,'guest',48000,1);f.pump(9600);feedLocal(f);
 const {responseId,playedMs}=cursors(f).at(-1);
 t.mock.timers.tick(700);
 const confirm={type:'input.playback-probe',responseId,playedMs,foreground:true,sustained:true};
 f.event(confirm);
 t.mock.timers.tick(300);
 t.mock.timers.tick(1550);
 assert(f.pump(1280).every(x=>x===0));
 f.event(confirm);
 t.mock.timers.tick(800);
 assert(f.pump(1280).every(x=>x===.25));
 assert.equal(f.relay.stats.nativeResumes,1);
 assert.equal(f.relay.stats.clears,0);
});

test('an expired room probe leaves one bounded chance for a louder entrant, never after a service ignore',()=>{
  for(const mode of ['new','flat','blip','ignored','disabled','rendered']){
    let at=0;
    const probe=createVoiceProbe({pairedRise:mode!=='disabled'});
    const pause=new NativeSpeechPause({probe,minRms:.035,consecutiveOnset:true,trustNativeOnset:false,requireConfirmation:true});
    const frames=softFrames(5);
    function feed(count,gain,enabled=true){
      let held=0;
      for(let n=0;n<count;n++){
        const x=Int16Array.from(new Int16Array(frames[at/20]),v=>v*gain);
        if (mode==='rendered'&&gain>1) probe.render(Float32Array.from(x,v=>v/32768).buffer);
        if(pause.observe(x,enabled,at+=20))held++;
      }
      return held;
    }
    assert(feed(20,1)>0);
    if(mode==='ignored'){pause.nativeStarted(at);pause.ignored();}
    else pause.expireProbe();
    assert(!pause.held);
    assert.equal(feed(100,1),0);
    const hits=mode==='blip'?feed(2,5)+feed(18,1):feed(20,mode==='flat'?1:5);
    assert.equal(hits>0,mode==='new',mode);
    if(mode==='new'){
      assert(pause.probing&&!pause.native);
      pause.expireProbe();
      assert.equal(feed(50,2)+feed(20,14),0);
      pause.nativeStarted(at);
      assert(pause.held&&pause.native);
    }
  }
});

test('a voice during a live paired synthesis gap protects the next packet of that line only',async t=>{
  const original=globalThis.performance;let now=3000;
  globalThis.performance={now:()=>now};t.after(()=>{globalThis.performance=original;});
  for(const mode of ['same','probe','stale probe','ignore','expired','legacy','done','new line','no voice','clear']){
    const f=await fixture(t,'ultra',false,{reservation:{...probeReservation,pairedVoiceProbe:mode!=='legacy'}});
    sampleLine(f,'line',9600,1);
    if(mode==='done')f.event({type:'audio.done',responseId:'line'});
    f.pump(48000);assert.equal(f.relay.stats.queuedOutputBytes,0);
    now+=800;
    for(const frame of softFrames()){now+=20;feedLocal(f,[mode==='no voice'?new ArrayBuffer(frame.byteLength):frame]);}
    if(mode!=='probe'&&mode!=='stale probe')f.event({type:'input.speech.started'});
    if(mode==='ignore')f.event({type:'input.speech.ignored',preservedResponseId:'line'});
    if(mode==='clear')f.event({type:'audio.clear',retiredResponseId:'line'});
    assert.equal(cursors(f).length,0,'no cursor or synthetic playback for an empty queue');
    now+=mode==='expired'?4000:mode==='stale probe'?1300:60;
    sampleLine(f,mode==='new line'||mode==='clear'?'second':'line',24000,2);
    const hold=mode==='same'||mode==='probe';
    assert.equal(f.pump(14400).some(x=>x!==0),!hold,mode);
    if (hold){
      assert.deepEqual(cursors(f).at(-1),{type:'playback.cursor',responseId:'line',paused:true,playedMs:400});
      f.event({type:'input.speech.ignored',preservedResponseId:'line'});
      assert(f.pump(14400).some(x=>x===.25));
    }
    f.relay.dispose();
  }
});
test('opted-in clips hear the rendered speaker, respect muted input and never send extra messages',async t=>{
 const original=globalThis.performance;let now=2000;
 globalThis.performance={now:()=>now};t.after(()=>{globalThis.performance=original;});
 const track={enabled:true};
 const turnReview=createTurnReview(now,{localAudio:true});
 const f=await fixture(t,'ultra',false,{turnReview,stream:{getAudioTracks:()=>[track]},
   reservation:{...probeReservation,pairedVoiceProbe:true,agentYield:true}});
 sampleLine(f,'line',96000,1);
 for(let i=0;i<150;i++){
   now+=20;
   if(i===88)track.enabled=false;
   if(i===93)f.event({type:'input.speech.yield',responseId:'line'});
   f.pump(960);
   feedLocal(f,[new Int16Array(480).fill(i<75?0:3596).buffer]);
 }
 f.relay.dispose();
 const report=f.relay.review();
 assert.equal(report.rows.length,1);
 const view=lane=>new Int16Array(report.audition.playData(report.rows[0].ms,lane),44);
 const m=view('mic'),v=view('voice');
 assert(m.includes(3596));
 assert(m.slice(-24000).every(x=>!x));
 assert(v.includes(8192));
 assert(v.slice(-18000).every(x=>!x));
 assert(!f.sent.some(e=>typeof e==='string' && /audition|localAudio|listening.record/.test(e)));
 assert.equal(f.errors.length,0);
});

test('agent yield keeps full level through local and service noise; only a matching decision can stop this line',async t=>{
 const f=await fixture(t,'ultra',false,{reservation:{...probeReservation,pairedVoiceProbe:true,agentYield:true}});
 sampleLine(f,'line',48000,1);f.pump(9600);
 feedLocal(f);
 const full=()=>assert(f.pump(4096).every(v=>v===.25));
 full();
 f.event({type:'input.speech.started'});full();
 f.event({type:'input.speech.yield',responseId:'old'});full();
 f.event({type:'input.speech.ignored',preservedResponseId:'line'});full();
 assert.equal(cursors(f).length,0);
 f.event({type:'input.speech.started'});
 f.event({type:'input.speech.yield',responseId:'line'});
 assert(f.pump(128).every(v=>v===0));
 const pos=cursors(f).at(-1).playedMs;
 f.event({type:'input.speech.ignored',preservedResponseId:'other'});
 assert(f.pump(512).every(v=>v===0));
 f.event({type:'input.speech.ignored',preservedResponseId:'line'});
 full();assert.equal(cursors(f).at(-1).playedMs,pos);
 f.event({type:'input.speech.yield',responseId:'line'});
 f.event({type:'audio.clear',retiredResponseId:'line'});
 sampleLine(f,'line',48000,2);assert(f.pump(1280).every(v=>v===0));
 sampleLine(f,'next',48000,3);f.event({type:'audio.done',responseId:'next'});full();
 assert.equal(f.relay.stats.underflows,0);
});
test('agent decision during a live paired synthesis gap protects the next packet of that line only',async t=>{
  const original=globalThis.performance;let now=3000;
  globalThis.performance={now:()=>now};t.after(()=>{globalThis.performance=original;});
  for(const mode of ['same','probe','ignore','done','new line','clear']){
    const f=await fixture(t,'ultra',false,{reservation:{...probeReservation,pairedVoiceProbe:true,agentYield:true}});
    sampleLine(f,'line',9600,1);
    if(mode==='done')f.event({type:'audio.done',responseId:'line'});
    f.pump(48000);assert.equal(f.relay.stats.queuedOutputBytes,0);
    now+=800;
    for(const frame of softFrames()){now+=20;feedLocal(f,[mode==='no voice'?new ArrayBuffer(frame.byteLength):frame]);}
    if(mode!=='probe'){
      f.event({type:'input.speech.started'});
      f.event({type:'input.speech.yield',responseId:'line'});
    }
    if(mode==='ignore')f.event({type:'input.speech.ignored',preservedResponseId:'line'});
    if(mode==='clear')f.event({type:'audio.clear',retiredResponseId:'line'});
    assert.equal(cursors(f).length,0,'no cursor or synthetic playback for an empty queue');
    now+=60;
    sampleLine(f,mode==='new line'||mode==='clear'?'second':'line',24000,2);
    const hold=mode==='same';
    assert.equal(f.pump(14400).some(x=>x!==0),!hold,mode);
    if (hold){
      assert.deepEqual(cursors(f).at(-1),{type:'playback.cursor',responseId:'line',paused:true,playedMs:400});
      f.event({type:'input.speech.ignored',preservedResponseId:'line'});
      assert(f.pump(14400).some(x=>x===.25));
    }
    f.relay.dispose();
  }
});

test('agent yield: three long ignored utterances do not move gain or cursor; no automatic restart at 3.3s',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=await fixture(t,'ultra',false,{reservation:{...probeReservation,pairedVoiceProbe:true,agentYield:true}});
  sampleLine(f,'story',48000,1); f.pump(9600);
  for (const ms of [3400,3600,2200]){
    feedLocal(f);
    f.event({type:'input.speech.started'});
    f.event({type:'input.speech.match',responseId:'story'});
    t.mock.timers.tick(ms);
    assert(f.pump(2048).every(v=>v===.25));
    f.event({type:'input.speech.ignored',preservedResponseId:'story'});
  }
  assert.equal(cursors(f).length,0);
  f.event({type:'input.speech.yield',responseId:'story'});
  t.mock.timers.tick(4440);
  assert(f.pump(2048).every(v=>v===0));
  f.event({type:'audio.clear',retiredResponseId:'story'});
  assert(f.pump(2048).every(v=>v===0));
});

test('an orphaned hint releases, while an acknowledged long interruption stays silent',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=await fixture(t,'ultra',false,{reservation:{...probeReservation,pairedVoiceProbe:true,agentYield:true}});
  sampleLine(f,'a',48000,1); f.pump(9600);
  for (const acknowledged of [false,true]) {
    f.event({type:'input.speech.yield',responseId:'a',awaitingOnset:true});
    assert(f.pump(256).every(x=>x===0));
    if (acknowledged) f.event({type:'input.speech.started'});
    t.mock.timers.tick(4400);
    assert(f.pump(1024).every(x=>x===(acknowledged?0:.25)));
  }
});

for (const [provider,paired,enabled] of [['ultra',true,true],['ultra',false,false],['gpt-live-12',true,false]]) {
 test('only paired agent Ultra removes delayed speaker samples, with no new input buffer: '+provider+' '+paired,async t=>{
  const f=await fixture(t,provider,false,{reservation:{...probeReservation,pairedVoiceProbe:paired,agentYield:true}});
  const mic=f.nodes.find(n=>n.name==='v-direct-mic').processor;
  let seed=1337,sample=0;
  const line=Int16Array.from({length:48000},()=>{
    seed=(Math.imul(1664525,seed)+1013904223)>>>0;
    sample=.89*sample+((seed/2147483648)-1)*3400;
    return sample;
  });
  f.event({type:'audio',responseId:'a',sequence:1,sampleRate:24000,audio:Buffer.from(line.buffer).toString('base64')});
  const delayed=[new Float32Array(1920),new Float32Array(1920)];
  for(let i=0;i<48;i++){
    delayed.push(Float32Array.from(f.pump(1920),x=>x/8));
    mic.process([[delayed.shift()]]);
    assert.equal(f.relay.stats.inputFrames,(i+1)*2);
  }
  if(enabled)assert(f.relay.stats.echoRemovedFrames>=50);
  else assert.equal(f.relay.stats.echoRemovedFrames,undefined);
  assert.equal(cursors(f).length,0);
  assert.deepEqual(f.errors,[]);
 });
}

test('a rendered echo veto applies only to the early acoustic offer, never to a semantic yield',async t=>{
 const f=await fixture(t,'ultra',false,{reservation:{...probeReservation,pairedVoiceProbe:true,agentYield:true}});
 sampleLine(f,'line',48000,1);
 f.pump(28800);
 // A quieter copy of the constant sample line after the browser AEC.
 feedLocal(f,Array.from({length:20},()=>new Int16Array(480).fill(4096).buffer));
 f.event({type:'input.speech.yield',responseId:'line',acoustic:true,awaitingOnset:true});
 assert.equal(cursors(f).length,0);
 assert(f.pump(512).every(v=>v===.25));
 f.event({type:'input.speech.yield',responseId:'line'});
 assert(f.pump(512).every(v=>v===0));
 const position=cursors(f).at(-1).playedMs;
 f.event({type:'input.speech.ignored',preservedResponseId:'line'});
 assert.equal(cursors(f).at(-1).playedMs,position);
 assert(f.pump(512).every(v=>v===.25));
 feedLocal(f);
 f.event({type:'input.speech.yield',responseId:'line',acoustic:true,awaitingOnset:true});
 assert(f.pump(512).every(v=>v===0));
});

test('late events for the preceding voice cannot resume or extend a newer acoustic pause',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=await fixture(t,'ultra',false,{reservation:{...probeReservation,pairedVoiceProbe:true,agentYield:true}});
 sampleLine(f,'a',48000,1);f.pump(9600);
 f.event({type:'input.speech.yield',responseId:'a',acoustic:true,awaitingOnset:true});
 assert(f.pump(512).every(v=>v===0));
 t.mock.timers.tick(1800);
 f.event({type:'input.speech.started',prior:true});
 f.event({type:'input.speech.stopped',recognized:false,prior:true});
 f.event({type:'input.speech.ignored',preservedResponseId:'a',prior:true});
 assert(f.pump(512).every(v=>v===0));
 t.mock.timers.tick(701);
 assert(f.pump(512).every(v=>v===.25));
});

// A repeatable room floor, not a turn. Exercise the shipping worklet and
// the actual 16 kHz speaker clock. The user stream must remain byte-identical.
for (const rate of [16000,48000]) test('Ultra '+rate+' Hz protects input without a local floor decision', async t=>{
 const settings={sampleRate:48000,deviceId:'not-for-audit',groupId:'not-for-audit',echoCancellation:true,noiseSuppression:true,autoGainControl:true};
 const track={enabled:true,muted:false,readyState:'live',getSettings:()=>settings};
 const f=await fixture(t,'ultra',false,{rate,stream:{getAudioTracks:()=>[track]},
   reservation:{...probeReservation,pairedVoiceProbe:true,agentYield:true}});
 let seed=779;
 const noise=db=>Int16Array.from({length:480},()=>Math.round(((seed=Math.imul(seed,1664525)+1013904223|0)/2147483648)*56756*10**(db/20)));
 const send=frame=>{
   const before=frame.slice();
   feedLocal(f,[frame.buffer]);
   assert.deepEqual(frame,before);
 };
 for(let i=0;i<65;i++)send(noise(-52));
 sampleLine(f,'story',24_000*5,1);
 const pump=i=>f.pump(rate===16000?(i%2?384:256):i%2?1024:896);
 for(let i=0;i<80;i++){pump(i);send(noise(-64));}
 const gain=rate===16000?10**(-9/20):1;
 const samples=f.pump(2048);
 assert(samples.every(x=>Math.abs(x-.25*gain)<.001),String(samples.at(-1)));
 const position=f.speaker.processor.queue.consumed;
 feedLocal(f);
 assert(f.pump(1024).every(x=>Math.abs(x-.25*gain)<.001));
 assert(f.speaker.processor.queue.consumed>position);
 assert.equal(f.relay.stats.nativePauses,0);
 assert.equal(cursors(f).length,0);
 // No more mic callbacks. Never leave a render thread stuck at reduced gain.
 assert.equal(f.pump(rate*1.4).at(-1),.25);
 f.event({type:'input.speech.yield',responseId:'story'});
 assert(f.pump(512).every(x=>x===0));
 assert.equal(cursors(f).length,1);
 f.event({type:'input.speech.ignored',preservedResponseId:'story'});
 assert.equal(f.pump(512).at(-1),.25);
 assert(!JSON.stringify(f.sent).includes('not-for-audit'));
 assert.equal(f.errors.length,0);
});
