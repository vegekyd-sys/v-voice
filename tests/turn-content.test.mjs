import test from 'node:test';
import assert from 'node:assert/strict';
import {answerWindow,answerLedger} from '../scripts/candidate/turn-content.mjs';

const turn={expected:'reply',eligible:true,ok:true,start:120,end:1200,line:2,replyLine:3};
test('hear only a fresh rendered answer up to the next intervention or speaker change',()=>{
  const trace={events:[{type:'enqueue',line:2,at:20},{type:'enqueue',line:3,at:420}],
    out:[[260,-10,2],[440,-80,3],[480,-30,3],[940,-18,3],[1200,-12,3]]};
  assert.deepEqual(answerWindow(trace,turn),{start:420,end:1120,voicedMs:40});
  assert.deepEqual(answerWindow(trace,{...turn,end:800}),{start:420,end:660,voicedMs:20});
  assert.equal(answerWindow(trace,{...turn,replyLine:2}),null);
  assert.equal(answerWindow(trace,{...turn,start:430}),null);
  assert.equal(answerWindow(trace,{...turn,end:480}),null);
  trace.events.push({type:'clear',line:3,at:540});
  assert.deepEqual(answerWindow(trace,turn),{start:420,end:540,voicedMs:20});
  assert.throws(()=>answerWindow(trace,{expected:'keep'}));
});
test('only answers with correct content and a valid handoff count, even if nothing was heard',()=>{
  const row=(grade,ok=true)=>({key:'p1',turn:{...turn,ok},complete:true,window:grade!=='missing',grade});
  const r=answerLedger([[row('correct',false),row('correct')],[row('correct'),row('unclear')],
    [row('missing',false),row('wrong')],[row('correct'),{...row('correct'),complete:false}]]);
  assert.equal(r.questions,4);
  assert.equal(r.a.correct,3);
  assert.equal(r.a.pass,2);
  assert.equal(r.b.pass,1);
  assert.equal(r.gained,1);
  assert.equal(r.lost,2);
  assert.equal(r.neither,1);
  assert.throws(()=>answerLedger([[row('correct'),{...row('correct'),key:'other'}]]));
  assert.throws(()=>answerLedger([[row('correct'),{...row('correct'),window:null}]]));
});
