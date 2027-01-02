import test from 'node:test';
import assert from 'node:assert/strict';
import {sceneLines,scenePlayback} from '../ios/H5/visual-scene.mjs';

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
