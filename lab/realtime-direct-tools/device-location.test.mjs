import {test} from 'node:test';import assert from 'node:assert/strict';import {createDeviceLocation} from './device-location.mjs';
const setup=()=>{let t=1_800_000_000_000;const sent=[];const b=createDeviceLocation({voiceSessionId:'call-a',send:e=>sent.push(e),now:()=>t});return {b,sent,advance:ms=>t+=ms,reply:(extra={},result={})=>({type:'device.result',version:1,voiceSessionId:'call-a',requestId:sent.at(-1).requestId,operation:'location.current',status:'ok',result:{latitude:31.2,longitude:121.4,horizontalAccuracyM:15,capturedAt:t,accuracyAuthorization:'full',coordinateSystem:'WGS84',source:'core_location',...result},...extra})};};
test('fresh point preserves device source/accuracy/time and expires',async()=>{const f=setup(),p=f.b.request();f.b.receive(f.reply());assert.equal((await p).ok,true);assert.match(f.b.context(),/core_location/);f.advance(30001);assert.throws(()=>f.b.context());f.b.close();});
test('foreign result and denial cannot be bypassed by another request',async()=>{const f=setup(),p=f.b.request();assert.equal(f.b.receive(f.reply({voiceSessionId:'other'})),false);f.b.receive(f.reply({status:'denied'}));assert.equal((await p).reason,'denied');assert.equal((await f.b.request()).ok,false);assert.equal(f.sent.length,1);f.b.close();});
test('no guessed/stale/converted samples; reduced accuracy remains approximate',async()=>{for(const bad of [{capturedAt:0},{latitude:999},{coordinateSystem:'GCJ02'},{source:'model_guess'}]){const f=setup(),p=f.b.request();f.b.receive(f.reply({},bad));assert.equal((await p).ok,false);assert.throws(()=>f.b.context());f.b.close();}const f=setup(),p=f.b.request();f.b.receive(f.reply({},{accuracyAuthorization:'reduced'}));assert.equal((await p).location.approximate,true);f.b.close();});
// Call 890b35e9 (12-09): a route asked for while the places lookup was still locating was answered "busy".
test('a request made while one is on its way waits for it; a recent fix is reused for a while, then not',async()=>{
 const f=setup(),a=f.b.request(),b=f.b.request();assert.equal(a,b);assert.equal(f.sent.filter(e=>e.type==='device.request').length,1);
 f.b.receive(f.reply());assert.equal((await a).ok,true);
 assert.equal(f.b.recent(120000)?.reused,true);assert.equal(f.b.recent(120000).location.latitude,(await a).location.latitude);
 f.advance(120001);assert.equal(f.b.recent(120000),null);
 const c=f.b.request();assert.notEqual(c,a);
});
test('a position the phone already had, up to two minutes old, is taken as approximate; older is not',async()=>{
 const f=setup(),p=f.b.request();f.b.receive(f.reply({},{capturedAt:1_800_000_000_000-90_000}));const r=await p;
 assert.equal(r.ok,true);assert.equal(r.location.approximate,true);assert.equal(r.location.expiresAt,1_800_000_000_000+30_000);
 const g=setup(),q=g.b.request();g.b.receive(g.reply({},{capturedAt:1_800_000_000_000-121_000}));assert.equal((await q).ok,false);
});
test('waiters share one request, each with its own signal: one giving up does not cancel the other; the phone is told to stop only when all have',async()=>{
 const f=setup(),one=new AbortController(),two=new AbortController(),a=f.b.request(one.signal),b=f.b.request(two.signal);
 one.abort();assert.equal((await a).reason,'cancelled');assert.equal(f.sent.filter(e=>e.type==='device.cancel').length,0);
 f.b.receive(f.reply());assert.equal((await b).ok,true);
 const g=setup(),c=new AbortController(),p=g.b.request(c.signal);c.abort();assert.equal((await p).reason,'cancelled');assert.equal(g.sent.filter(e=>e.type==='device.cancel').length,1);
});
