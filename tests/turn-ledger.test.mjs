import test from 'node:test';
import assert from 'node:assert/strict';
import {sealPlan,evaluateCall,pairedLedger} from '../scripts/candidate/turn-ledger.mjs';

const steps=[
  {clip:'private-prompt',when:'drained'},
  {clip:'private-intervention',when:'speaking',voicedMs:550,expected:'listen'},
];
const manifest=extra=>sealPlan({deviceHz:16000,steps,...extra},()=>Buffer.alloc(32000,1));
const trace=()=>{
  const out=[],mic=[];
  for (let t=0;t<=9600;t+=20) {
    out.push([t,t>1800 && t<3520?-22:-100,2]);
    mic.push([t,t>100 && t<1060 || t>3000 && t<3800?-22:-100]);
  }
  const event=(type,at)=>({line:2,type,at});
  return {out,mic,until:9600,media:{speakerHz:16000,micHz:16000},events:[
    event('enqueue',1700),event('held',3500),event('cut',4800),event('clear',4811),
  ]};
};
const attempt=plan=>({clips:steps.map((step,i)=>({...step,hash:plan.clips[i][0],duration:1000,at:[100,3000][i]})),
  trace:trace(),cue:25,tail:5500});

test('delivered clips, plan, both device clocks and observation window must agree',async()=>{
  const p=await manifest();
  const pass=evaluateCall(p,attempt(p));
  assert.equal(pass.openingMs,760);
  assert.equal(pass.turns[0].stopMs,500);
  assert.equal(pass.ok,true);
  assert(!JSON.stringify([p,pass]).includes('private'));
  for(const mutate of [
    v=>v.clips[1].voicedMs=400,v=>v.clips[0].hash='0'.repeat(64),v=>v.cue=40,
    v=>v.trace.media.micHz=24000,v=>v.trace.media.speakerHz=48000,v=>v.tail=2000,
  ]) {
    const d=attempt(p);
    mutate(d);
    assert.throws(()=>evaluateCall(p,d),/Unmatched/);
  }
  const changed=await manifest({maxWait:12000});
  assert.throws(()=>pairedLedger([[pass,evaluateCall(changed,attempt(changed))]]),/Unpaired/);
  p.clips[0][1]=10;
  assert.throws(()=>evaluateCall(p,attempt(p)),/Altered/);
});

test('partial chains, missing runs, returned speech and slow correct stops cannot disappear',async()=>{
  const p=await manifest();
  const good=evaluateCall(p,attempt(p));
  const partial=attempt(p);
  partial.clips.pop();
  const failed=evaluateCall(p,partial);
  assert.equal(failed.status,'incomplete');
  const never=evaluateCall(p,null);
  const missed=attempt(p);
  missed.trace.events.splice(1);
  const miss=evaluateCall(p,missed);
  const slow=attempt(p);
  slow.trace.events[1].at=4300;
  const later=evaluateCall(p,slow);
  const report=pairedLedger([[miss,good],[good,later],[failed,good],[never,miss]]);
  assert.equal(report.plans,4);
  assert.equal(report.unique,1);
  assert.deepEqual(report.calls.changes,{both:1,gained:2,lost:0,neither:1});
  assert.equal(report.intervene.a.stopIfSuccessful.p50,500);
  assert.equal(report.intervene.a.correctStopIncludingMisses.p50,null);
  assert.equal(report.intervene.b.correctStopIncludingMisses.p50,500);
  assert.equal(report.intervene.b.correctStopIncludingMisses.p90,null);
  assert.equal(report.intervene.b.correctInTime,2);
  assert.equal(report.intervene.paired.b.correctInTime,1);
  assert.equal(report.intervene.paired.a.planned,2);
  assert.equal(report.listen.a.reasons.unreached,2);
});

import {compareBook} from '../scripts/candidate/turn-audit.mjs';
import {compareConditions,compareDialogues} from '../scripts/candidate/turn-conditions.mjs';
import {scorePlan} from '../scripts/candidate/duplex-turns.mjs';
import {answerWindow} from '../scripts/candidate/turn-content.mjs';

test('a correct sound onset cannot stand in for the requested answer in another room',async()=>{
  const arms=['A','B'], grid=[['hidden1','hidden2']];
  const book={}, evidence={}, grades=[];
  for(const [n,k]of grid[0].entries()){
    const choices=[steps[0],{...steps[1],expected:'reply'}];
    const plan=book[k]=await manifest({steps:choices,maxWait:16000+100*n});
    grades.push(arms.map(side=>{
      const run={...attempt(plan),side,name:k,mode:'lab',commit:side.toLowerCase().repeat(40),
        sessions:1,denied:403,attempt:200,status:200,closed:true,idle:true,identity:true,sample:true,
        audit:[],packetCount:201,policy:{model:'accounts/fireworks/routers/sample',
          provider:'ultra',paired:true,agent:true}};
      run.clips[1].expected='reply';
      run.trace.events.push({type:'enqueue',line:3,at:5000});
      for(const f of run.trace.out) if(f[0]>5000 && f[0]<6800){f[1]=-22;f[2]=3;}
      evidence[side+k]={run};
      const window=answerWindow(run.trace,scorePlan(run)[0]);
      return {side,key:plan.key+'.0',turn:evaluateCall(plan,run).turns[0],complete:true,window,
        grade:n && side==='B'?'wrong':'correct'};
    }));
  }
  const result=pairs=>compareConditions(book,grid,arms,(t,k)=>evidence[t+k],500,pairs);
  const dialogue=compareDialogues(book,arms,(t,k)=>evidence[t+k],grades,500);
  assert.equal(dialogue.sources,2);
  assert.equal(dialogue.firstAttempt.withinBudget.both,2);
  assert.equal(dialogue.firstAttempt.correctContentAndCleanWithinBudget.both,1);
  assert.equal(dialogue.firstAttempt.correctContentAndCleanWithinBudget.lost,1);
  assert.throws(()=>compareDialogues(book,arms,(t,k)=>evidence[t+k]),/graded/);
  const partial={...book,ungraded:await manifest()};
  assert.throws(()=>compareDialogues(partial,arms,(t,k)=>evidence[t+k],grades),/graded/);
  assert.throws(()=>compareDialogues(book,arms,(t,k)=>evidence[t+k],grades.slice(1)),/Missing/);
  const r=result(grades);
  assert(!JSON.stringify(r).includes('hidden'));
  assert.equal(r.firstAttempt.withinBudget.both,1);
  assert.equal(r.firstAttempt.correctContentAndWhole.lost,1);
  assert.equal(r.firstAttempt.correctContentAndCleanWithinBudget.lost,1);
  for (const alter of [
    a=>a.pop(),a=>a[0].reverse(),a=>a[0][1].window.start++,
    a=>a[1][0].turn.replyMs++,a=>a[1][1].grade='missing',a=>a.push(a[0]),
    a=>a.push(a[0].map(x=>({...x,key:'extra'}))),
  ]){
    const copy=structuredClone(grades);alter(copy);
    assert.throws(()=>result(copy));
  }
});

test('a source must work across all conditions even if a failed first attempt was later repeated',async()=>{
  const grid=[['hidden1','hidden2'],['hidden3','hidden4']];
  const arms=['A','B'], book={};
  for(const [i,k] of grid.flat().entries())book[k]=await manifest({maxWait:16000+100*i});
  let reads=0;
  const read=(side,name)=>{
    reads++;
    if (side==='A' && name==='hidden4') return {};
    const run={...attempt(book[name]),side,name,mode:'lab',commit:side.toLowerCase().repeat(40),
      sessions:1,denied:401,attempt:200,status:200,closed:true,idle:true,identity:true,
      audit:[],packetCount:201,policy:{model:'accounts/fireworks/routers/sample',
        provider:'ultra',paired:true,agent:true}};
    if (side==='B' && name==='hidden1')return {run,preflight:{...run,clips:[],fail:'hello',trace:null}};
    return {run};
  };
  const r=compareConditions(book,grid,arms,read,500);
  assert.equal(reads,8);
  assert.deepEqual(r.firstAttempt.whole,{both:0,gained:1,lost:1,neither:0,a:[0,1,1],b:[0,1,1]});
  assert.deepEqual(r.all.withinBudget,{both:1,gained:1,lost:0,neither:0,a:[0,1,1],b:[0,0,2]});
  assert(!JSON.stringify(r).includes('hidden'));
  assert.equal(compareConditions(book,grid,arms,read,499).all.withinBudget.neither,2);
  assert.throws(()=>compareConditions(book,[grid[0]],arms,read),/matrix/);
  assert.throws(()=>compareConditions(book,[grid[0],grid[0]],arms,read),/matrix/);
  assert.throws(()=>compareConditions({...book,hidden2:book.hidden1},grid,arms,read),/matrix/);
  const changed=await manifest({steps:[steps[0],{...steps[1],expected:'keep'}]});
  assert.throws(()=>compareConditions({...book,hidden2:changed},grid,arms,read),/actions/);
});

test('a broadcast hold released before the annotated interruption remains a failure',async()=>{
  const lead=[steps[0],{...steps[1],onset:300}];
  const book={a:await manifest({steps:lead}),b:await manifest({steps:lead,maxWait:20000})};
  const result=compareConditions(book,[['a','b']],['A','B'],(side,name)=>{
    const run={...attempt(book[name]),side,name,mode:'lab',commit:side.toLowerCase().repeat(40),
      sessions:1,denied:403,attempt:200,status:200,closed:true,idle:true,identity:true,
      audit:[],packetCount:201,policy:{model:'accounts/fireworks/routers/sample',
        provider:'ultra',paired:true,agent:true}};
    run.clips[1].onset=300;
    if (name==='a' && side==='A') {
      run.trace.events.splice(1,0,{line:2,type:'held',at:3020},{line:2,type:'released',at:3100});
      for(const f of run.trace.out)if(f[0]>=3020 && f[0]<3100)f[1]=-100;
    }
    return {run};
  });
  assert.deepEqual(result.leadIn.map(s=>s.interrupted),[1,0]);
  assert.equal(result.firstAttempt.withinBudget.both,1);
  assert.equal(result.firstAttempt.uninterruptedLeadInAndWithinBudget.gained,1);
});

test('a pre-mic failure remains in first-attempt results and repeatability uses the full family',async()=>{
  const p=await manifest();
  const run=(side,name)=>({...attempt(p),side,name,mode:'lab',commit:(side==='A'?'a':'b').repeat(40),
    sessions:1,denied:403,attempt:200,status:200,closed:true,idle:true,identity:true,
    audit:[],packetCount:230,turns:[{text:'hidden'}],
    policy:{model:'accounts/fireworks/routers/sample',provider:'ultra',paired:true,agent:true}});
  const book={hidden1:p,hidden2:p};
  const results=compareBook(book,['A','B'],(tag,key)=>{
    const v=run(tag,key);
    if(tag==='B'&&key==='hidden2')return {run:v,preflight:{...v,clips:[],fail:'hello',trace:null}};
    return {run:v};
  });
  assert.equal(results.all.calls.b.ok,2);
  assert.equal(results.firstAttempt.calls.b.ok,1);
  assert.deepEqual(results.preflightFailures,[0,1]);
  assert.equal(results.unique.plans,1);
  assert.deepEqual(results.repeatability,{sets:1,runs:2,allPassed:[1,1]});
  assert(!JSON.stringify(results).includes('hidden'));
  for (const mutate of [
    r=>r.side='C', r=>r.policy.model+='x', r=>r.mode='personal', r=>r.policy.paired=false,
    r=>r.commit='c'.repeat(40), r=>r.closed=false, r=>r.sessions=2, r=>r.identity=false,
    r=>r.audit.push({type:'tool.call'}), r=>r.turns.push({type:'tool.started'}),
    r=>r.packetCount=0,
  ]) {
    assert.throws(()=>compareBook(book,['A','B'],(tag,k)=>{
      const r=run(tag,k);
      if(tag==='B'&&k==='hidden2')mutate(r);
      return {run:r};
    }));
  }
  assert.throws(()=>compareBook(book,['A','B'],(tag,k)=>({run:run(tag,k),preflight:run(tag,k)})),/replaced/);
  assert.throws(()=>compareBook(book,['A','A'],()=>({})),/arms/);
  assert.throws(()=>compareBook(book,['A','B'],()=>({}),['hidden1','hidden1']),/list/);
  assert.throws(()=>compareBook(book,['A','B'],()=>({}),['..']),/list/);
  const missing=compareBook(book,['A','B'],()=>({}));
  assert.equal(missing.all.calls.b.status.missing,2);
  assert.equal(missing.all.intervene.b.eligible,0);
});

test('feedback is part of the pair and cannot be inferred from a recorded speaker sample',async()=>{
  const p=await manifest({feedback:[85,-18]});
  const run=attempt(p);
  assert.throws(()=>evaluateCall(p,run),/Unmatched/);
  run.feedback=[85,-17];
  assert.throws(()=>evaluateCall(p,run),/Unmatched/);
  run.feedback=[85,-18];
  assert.equal(evaluateCall(p,run).ok,true);
  assert.throws(()=>evaluateCall({...p,feedback:[70,-18]},run),/Altered/);
  const plain=await manifest();
  assert.notEqual(p.key,plain.key);
  assert.throws(()=>evaluateCall(plain,run),/Unmatched/);
  for (const feedback of [[85,1],[0,-14],[80,-12,1],{},[Infinity,-12]])
    await assert.rejects(manifest({feedback}),/feedback/);
});
test('lock all reflection delays and their combined gain before a call',async()=>{
  const feedback=[[41.7,-14],[44,-24],[56,-26]];
  const p=await manifest({feedback});
  const run=attempt(p);
  run.feedback=feedback;
  assert.equal(evaluateCall(p,run).ok,true);
  feedback[2][0]++;
  assert.equal(p.feedback[2][0],56);
  assert.throws(()=>evaluateCall(p,run),/Unmatched/);
  for (const invalid of [[[60,-6],[100,-6]],[[60,-21],[55,-30]],[[55,-22]],[[85,-18],null],
    [[40,-22],[62,-22],[78,-22],[80,-22],[85,-22]]])
    await assert.rejects(manifest({feedback:invalid}),/feedback/);
});

test('a right-censored break in a keep case never improves the late tail',()=>{
  const result=recovery=>({key:'case',status:'complete',turns:[
    {expected:'keep',eligible:true,ok:!recovery.gaps,recovery}]});
  const clean=result({gaps:0,censored:false,totalMs:0,longestMs:0});
  const brief=result({gaps:1,censored:false,totalMs:140,longestMs:140});
  const lost=result({gaps:2,censored:true,totalMs:1660,longestMs:1420});
  const m=pairedLedger([[clean,lost],[brief,brief]]).keep;
  assert.equal(m.a.recovery.totalObservedMs,140);
  assert.deepEqual(m.paired.b.recovery,{measured:2,held:2,stillMissing:1,atLeastOneSecond:1,
    totalObservedMs:1800,longestUntilHeard:{count:2,p50:140,p90:null,p95:null}});
});

test('an already silent repeat is excluded from active intervention totals',()=>{
  const live={expected:'silence',eligible:true,ok:true,stopMs:610,quietMs:610};
  const quiet={expected:'silence',eligible:true,ok:true,alreadySilent:true,stopMs:null};
  const call={key:'pair',turns:[live,quiet],status:'complete',ok:true};
  const r=pairedLedger([[call,call]]);
  assert.equal(r.intervene,undefined);
  assert.equal(r.silence.a.ok,2);
  assert.equal(r.silence.a.stopped,1);
  assert.equal(r.silence.a.stayedSilent,1);
  assert.equal(r.silence.a.correctStopIncludingMisses.count,1);
});

test('voice in the first second compares the same windows, including failed stops on both sides',()=>{
  const call=t=>({key:'x',status:'complete',turns:[{
    expected:'listen',ok:false,eligible:t!==undefined,firstSecondMs:t}]});
  const pair=(x,y)=>[call(x),call(y)];
  const group=pairedLedger([pair(1000,800),pair(820,0),pair(20,20),pair(0,40),
    pair(740,null),pair(undefined,0)]).intervene;
  assert.equal(group.a.ok+group.b.ok,0);
  assert.deepEqual(group.firstSecond,{
    planned:6,measured:[5,5],compared:4,totalMs:[1840,860],
    deltaMs:{count:4,p50:-200,p90:40,p95:40},less:2,equal:1,more:1});
});
