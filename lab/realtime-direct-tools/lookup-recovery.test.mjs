import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLookupRecovery} from './lookup-recovery.mjs';
// (`spoken`: lines said as written, an execution's own words; `told`: facts given to be told, a model words them.)
function fixture({tells=true}={}){let at=10000;const spoken=[],told=[],events=[],s={pending:0,lastUserAt:0};const r=createLookupRecovery({now:()=>at,state:()=>s,progress:()=>true,say:text=>{spoken.push(text);return true;},tell:facts=>{told.push(facts);return tells;},audit:e=>events.push(e)});return {r,s,spoken,told,events,advance:ms=>{at+=ms;r.tick();}};}
for(const failed of [false,true])test(`shared recovery: ${failed?'failure':'result'} is told from its facts once, only after idle, never as a fixed line`,()=>{
 const f=fixture(),call={callId:'lookup',name:'web_search',args:{query:'勇士赛程'}};f.r.started(call);f.r.finished(call,failed?{error:'failed'}:{answer:'fact'},true,failed?{errorKind:'gateway-error'}:{});
 f.s.playing=true;f.advance(9000);assert.equal(f.told.length,0);assert(f.r.waiting());f.s.playing=false;f.advance(1);
 assert.deepEqual(f.told,[{name:'web_search',args:{query:'勇士赛程'},failed,...(failed?{errorKind:'gateway-error'}:{})}]);assert.deepEqual(f.spoken,[],'no fixed line');
 f.advance(10000);assert.equal(f.told.length,1);assert(!f.r.waiting());
 const silent=fixture({tells:false});silent.r.finished(call,{error:'failed'},true);silent.advance(9000);
 assert.equal(silent.events.find(e=>e.type==='lookup.failure-notice').spoken,false,'nothing to say it with: audited unspoken');assert(!silent.r.waiting());
});
test('answered, cancelled, retired and routed lookups never speak stale recovery',()=>{
 for(const mode of ['answered','cancelled','retired','routed']){const f=fixture(),call={callId:'a',name:'memory_search'};f.r.started(call);f.r.finished(call,mode==='cancelled'?{cancelled:true}:{answer:'private'},mode!=='retired');if(mode==='answered')f.r.answered();if(mode==='routed')f.s.routed=true;f.advance(9000);assert.deepEqual([f.spoken,f.told],[[],[]],mode);}
});
test('pending lookup keeps its native turn: never injected TTS; asked only at growing points of the wait',()=>{
 const f=fixture(),call={callId:'a',name:'memory_search'};f.r.started(call);f.s.pending=1;
 // A tick every second for five minutes: no talking every few seconds.
 for(let i=0;i<300;i++)f.advance(1000);
 const asks=f.events.filter(e=>e.type==='lookup.progress');
 assert.deepEqual(asks.map(e=>e.reason),Array(6).fill('elapsed'));
 assert.deepEqual(asks.map(e=>Math.round(e.waitedMs/1000)),[8,20,45,90,180,300].map(n=>n),'asked at 8, 20, 45, 90, 180, 300 s only');
 assert.deepEqual(f.spoken,[]);
});
test('a real stage of the work asks at once (after a floor), and nothing new asks nothing',()=>{
 const f=fixture(),call={callId:'a',name:'iphone'};f.r.started(call);f.s.pending=1;
 f.advance(1000);f.r.staged('a');f.advance(200);
 assert.deepEqual(f.events.filter(e=>e.type==='lookup.progress').map(e=>e.reason),['stage'],'a new stage asks');
 f.r.staged('a');f.advance(1000);
 assert.equal(f.events.filter(e=>e.type==='lookup.progress').length,1,'not twice within the floor');
 f.advance(6000);assert.deepEqual(f.events.filter(e=>e.type==='lookup.progress').map(e=>e.reason),['stage','stage'],'the held stage asks after it');
 f.advance(1000);f.r.staged('other');f.advance(7000);
 assert.equal(f.events.filter(e=>e.type==='lookup.progress').length,2,'a stage of no running lookup asks nothing');
 // Someone is speaking: nothing is asked, whatever is due.
 f.s.userSpeaking=true;f.s.lastUserAt=Infinity;f.r.staged('a');f.advance(7000);f.advance(20000);
 assert.equal(f.events.filter(e=>e.type==='lookup.progress').length,2);
});
test('recovery expires instead of holding an unavailable receiver forever',()=>{
 const f=fixture(),call={callId:'a',name:'web_search'};f.r.started(call);f.r.finished(call,{answer:'fact'},true);f.s.playing=true;f.advance(30000);assert(!f.r.waiting());assert.deepEqual(f.spoken,[]);assert.deepEqual(f.told,[]);
});

test('a running poll is not a result; an execution speaks its own line once',()=>{
 const f=fixture();
 f.r.finished({callId:'a',name:'process'},{status:'running',details:{status:'running'}},true);f.advance(30000);assert.deepEqual(f.spoken,[]);assert(!f.r.waiting());
 f.r.finished({callId:'b',name:'process'},{isError:false},true,{quiet:true});f.advance(30000);assert.deepEqual(f.spoken,[]);
 f.r.finished({callId:'c',name:'process'},{isError:false},true,{line:'视频好了'});f.advance(9000);assert.deepEqual(f.spoken,['视频好了']);
});
