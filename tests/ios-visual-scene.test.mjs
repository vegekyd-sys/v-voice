import test from 'node:test';
import assert from 'node:assert/strict';
import {sceneLines,scenePlayback,sceneWork} from '../ios/H5/visual-scene.mjs';

const row=(role,text,complete=true,key=role)=>({role,text,complete,key});
const snapshot=(callerCaption='',rows=[],muted=false)=>({
  callerCaption,muted,transcript:{history:rows.filter(r=>r.complete),current:rows.filter(r=>!r.complete)}
});
function mockLines(){
  const events=[],timers=new Set();
  const lines=sceneLines(e=>events.push(e),{
    set:fn=>{timers.add(fn);return fn;},cancel:fn=>timers.delete(fn)
  });
  return {lines,events,flush(){for(const f of timers)f();}};
}
test('native caller draft clearing and commit preserve one turn in either order',()=>{
  for (const order of ['same','blank-first','row-first']){
    const {lines,events,flush}=mockLines();
    const committed=[row('user','嗨，微光。')];
    lines.update(snapshot('嗨，微'),true);
    if(order==='blank-first')lines.update(snapshot(),true);
    if(order==='row-first')lines.update(snapshot('嗨，微',committed),true);
    lines.update(snapshot('',committed),true);
    lines.update(snapshot('',committed),true);
    flush();
    assert.deepEqual(events.map(e=>e.type),['input.speech.started','input.caption','transcript'],order);
    assert.equal(events.at(-1).text,'嗨，微光。');
    assert.equal(events.at(-1).final,true);
  }
});
test('withdrawn draft settles once and cannot outlive its page, mute or session',()=>{
  for(const action of ['ignored','muted','hidden','disposed']){
    const {lines,events,flush}=mockLines();
    lines.update(snapshot('一句草稿'),true);lines.update(snapshot(),true);
    if(action==='muted')lines.update(snapshot('',[],true),true);
    if(action==='hidden')lines.update(snapshot(),false);
    if(action==='disposed')lines.dispose();
    flush();flush();
    assert.equal(events.filter(e=>e.type==='input.speech.ignored').length,action==='ignored'?1:0);
  }
});
test('native snapshots produce incremental assistant fragments, skip documents and do not replay hidden speech',()=>{
  const {lines,events}=mockLines();
  const old=[row('user','old'),{...row('user','ambient',true,'b'),listenOnly:true},{...row('assistant','paper',true,'c'),document:true}];
  lines.update(snapshot('',old),false);
  for(const [text,final] of [['好',false],['好呀',false],['好呀',false],['好呀。',true],['好呀。',true]]){
    lines.update(snapshot('',[...old,row('assistant',text,final)]),true);
  }
  assert.deepEqual(events.map(e=>[e.role,e.text,e.final]),[['assistant','好',false],['assistant','呀',false],['assistant','好呀。',true]]);
});
test('native player cursor, never network arrival, advances the portrait and a cut clears the old epoch',()=>{
  const stack=[];
  const sink=Object.fromEntries(['clear','pcm','cursor','tail'].map(key=>[key,(...v)=>stack.push([key,...v])]));
  const feed=scenePlayback(sink,{receive:e=>stack.push([e.type])},()=>17);
  feed({epoch:8,offset:1200,pcm:'AQIDBA==',played:303,playing:true});
  feed({epoch:8,played:303,playing:false,tail:true});
  feed({epoch:9,played:0,playing:false});
  assert.deepEqual(stack,[
    ['clear',8],['pcm',8,1200,new Uint8Array([1,2,3,4])],['cursor',8,303,17,true],
    ['cursor',8,303,17,false],['tail',8],['audio.clear'],['clear',9],['cursor',9,0,17,false],
  ]);
});

test('native room projects typed tasks, not progress text, and discards an obsolete lookup',async()=>{
 const drawn=[],requests=[];
 let stamp=1;
 const work=sceneWork({workStamp:()=>stamp,work:(rows,turn)=>drawn.push({rows,turn})},
   ids=>new Promise(resolve=>requests.push({ids,resolve})));
 const direct={callId:'a',activity:'memory'};
 const parent={callId:'b',activity:'background',stage:'web_search',step:0};
 work.update([direct,parent]);
 assert.deepEqual(drawn.at(-1).rows.map(r=>r.activity),['memory','background']);
 const key=drawn.at(-1).rows[1].key;
 assert.equal(requests.length,1);
 requests.shift().resolve({steps:[null]});await Promise.resolve();
 work.update([{...parent,step:1}]);
 stamp++;
 work.update([{...parent,step:2}]);
 assert.deepEqual(requests[1].ids,['b']);
 requests[1].resolve({steps:[{activity:'web',sequence:2}]});await Promise.resolve();
 const current=drawn.at(-1);
 assert.equal(current.turn,2);
 assert.equal(current.rows[0].activity,'web');
 assert.equal(current.rows[0].parent,key);
 assert.deepEqual(Object.keys(current.rows[0]).sort(),['activity','key','parent']);
 requests[0].resolve({steps:[{activity:'memory',sequence:1}]});await Promise.resolve();
 assert.equal(drawn.at(-1),current);
 work.update([{...parent,step:3}]);
 requests[2].resolve({steps:[null]});await Promise.resolve();
 assert.deepEqual(drawn.at(-1).rows,[{activity:'background',key}]);
 work.update([{...parent,step:4}]);work.update([]);
 requests[3].resolve({steps:[{activity:'memory',sequence:3}]});await Promise.resolve();
 assert.deepEqual(drawn.at(-1).rows,[]);
 work.dispose();
});

test('a recovered delegate without a step refreshes once after a transient page error',async()=>{
 let reads=0,last;
 const work=sceneWork({work:rows=>last=rows},async()=>{
  if(++reads===1)throw Error('offline');
  return {steps:[{activity:'memory',sequence:1}]};
 });
 const tasks=[{callId:'b',activity:'background'}];
 work.update(tasks);
 work.update(tasks);
 await new Promise(resolve=>setTimeout(resolve,250));
 assert.equal(reads,2);
 assert.equal(last[0].activity,'memory');
 work.dispose();
});

for(const fresh of [false,true])for(const reverse of [false,true]){
 test('a late native child stays on its original side of an interruption, fresh='+fresh+', reverse='+reverse,async()=>{
  let turn=0;
  const events=[],pending=[];
  const work=sceneWork({workStamp:()=>turn,work:rows=>events.push(rows[0]?.activity)},()=>new Promise(resolve=>pending.push(resolve)));
  const step=n=>work.update([{callId:'p',activity:'background',step:n}]);
  step(0);pending.shift()({steps:[null]});await Promise.resolve();
  step(3);
  turn++;step(4);
  const before={activity:'web',sequence:1,since:3};
  const after=fresh?{activity:'memory',sequence:2,since:4}:before;
  for(const i of reverse?[1,0]:[0,1]){
   pending[i]({steps:[i?after:before]});await Promise.resolve();
  }
  assert(!events.includes('web'));
  assert.equal(events.includes('memory'),fresh);
  work.dispose();
 });
}

test('an old read cannot consume a new query before its native update arrives',async()=>{
 let turn=0;
 const events=[],pending=[];
 const work=sceneWork({workStamp:()=>turn,work:(rows,stamp)=>events.push([rows[0].activity,stamp])},()=>new Promise(resolve=>pending.push(resolve)));
 const step=n=>work.update([{callId:'p',activity:'background',step:n}]);
 const current={steps:[{activity:'web',sequence:1,since:1}]};
 step(0);turn++;pending.shift()(current);await Promise.resolve();
 step(1);pending.shift()(current);await Promise.resolve();
 assert.deepEqual(events.filter(([activity])=>activity==='web'),[['web',1]]);
 work.dispose();
});
