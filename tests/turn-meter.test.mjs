import assert from 'node:assert/strict';
import test from 'node:test';
import {measureTurn,compareTurns} from '../scripts/candidate/turn-meter.mjs';

const clip={at:1000,duration:800,until:3000,expected:'listen'};
const event=(at,type,line=1)=>({at,type,line});
const build=(events,signal=t=>t<1560?1:0)=>{
  const out=[],mic=[];
  for(let t=0;t<=4000;t+=20){
    const n=signal(t);
    out.push([t,n?-18:-100,n]);
    mic.push([t,t>1020&&t<=1800?-28:-100]);
  }
  return {events,out,mic,until:4000};
};
const held=event(1540,'held'),released=event(1890,'released');
const clear=[event(2180,'cut'),event(2182,'clear')];

test('a wrong hold ends at rendered recovery on that line, including repeated silent releases',()=>{
  const check=(events,signal)=>measureTurn(build(events,signal),{...clip,expected:'keep'}).recovery;
  assert.deepEqual(check([],()=>1),{gaps:0,censored:false,totalMs:0,longestMs:0});
  const pauses=[held,released,event(1920,'held'),event(2060,'released')];
  const speech=t=>t<=1540||t>=2240?1:0;
  assert.deepEqual(check(pauses,speech),{gaps:1,censored:false,totalMs:680,longestMs:680});
  assert.deepEqual(check([...pauses,event(2400,'held'),event(2600,'released')],speech),
    {gaps:2,censored:false,totalMs:880,longestMs:680});
  for(const events of [[held],[held,...clear],[held,released],[held,event(2040,'released',2)]]) {
    assert.deepEqual(check(events,t=>t<=1540?1:t>=2000?2:0),
      {gaps:1,censored:true,totalMs:1460,longestMs:1460});
  }
});

test('a repeated stop requires the actual current answer to retire, or continued silence',()=>{
  const check=trace=>measureTurn(trace,{...clip,line:9,expected:'silence'});
  const cut=check(build([held,...clear]));
  assert.equal(cut.ok,true);
  assert.equal(cut.line,1);
  assert.equal(cut.expected,'silence');
  const silent=check(build([],()=>0));
  assert.equal(silent.ok,true);
  assert.equal(silent.alreadySilent,true);
  assert.equal(silent.stopMs,null);
  assert.equal(check(build([],t=>t>1600?2:0)).ok,false);
  assert.equal(check(build([],t=>t<880?1:0)).reason,'ambiguous-gap');
  assert.equal(check(build([])).ok,false);
});

test('only a held and retired line with rendered silence has a stop time',()=>{
  const pass=measureTurn(build([held,...clear]),clip);
  assert.equal(pass.ok,true);
  assert.equal(pass.start,1020);
  assert.equal(pass.stopMs,520);
  for(const [trace,why] of [
    [build([]),'natural pause'],
    [build([event(1540,'yield'),held]),'no retirement'],
    [build([held,event(2180,'cut',2),event(2182,'clear')]),'other line retired'],
    [build([held,...clear],()=>1),'old speaker still audible'],
    [build([held,event(3010,'cut'),event(3020,'clear')]),'a different intervention'],
  ]){
    const x=measureTurn(trace,clip);
    assert(x.eligible,why);
    assert.equal(x.stopMs,null,why);
    assert.equal(x.ok,false,why);
  }
});
test('a pause followed by audible recovery counts against both a stop and uninterrupted listening',()=>{
  const trace=build([held,released,...clear],t=>t<1560||t>1900&&t<2180?1:0);
  const x=measureTurn(trace,clip);
  assert.equal(x.returned,true);
  assert.equal(x.ok,false);
  assert.equal(x.stopMs,1162);
  assert.equal(measureTurn(trace,{...clip,expected:'keep'}).ok,false);
});
test('stay quiet and listen versus yield and audibly respond are distinct outcomes',()=>{
  const trace=build([held,...clear,event(2280,'enqueue',2)],t=>t<1560?1:t>2300?2:0);
  assert.equal(measureTurn(trace,clip).ok,false);
  const reply=measureTurn(trace,{...clip,expected:'reply'});
  assert.equal(reply.ok,true);
  assert.equal(reply.replyMs,500);
  assert.equal(measureTurn(build([]),{...clip,expected:'reply'}).ok,false);
  const tail=build([],t=>t>1020?2:0);
  assert.equal(measureTurn(tail,{...clip,expected:'follow'}).ok,false);
});
test('exclude missing triggers, retain misses and reject different sources',()=>{
  const good=measureTurn(build([held,...clear]),clip);
  const late=measureTurn(build([]),clip);
  const gap=measureTurn(build([],()=>0),clip);
  assert.equal(gap.reason,'not-playing');
  const rows=arr=>arr.map((r,i)=>({...r,key:'clip'+i}));
  const paired=compareTurns(rows([good,good,good]),rows([gap,late,good]));
  assert.equal(paired.total,3);
  assert.equal(paired.eligible,2);
  assert.equal(paired.a.inTime,2);
  assert.equal(paired.b.inTime,1);
  assert.throws(()=>compareTurns(rows([good]),[{...good,key:'other'}]),/Unmatched/);
  assert.throws(()=>compareTurns(rows([good]),[]),/Unpaired/);
});

test('a new answer which talks over the caller is not a good handoff',()=>{
  const trace=build([held,event(1590,'cut'),event(1591,'clear'),event(1640,'enqueue',2)],t=>t<1560?1:t>=1640?2:0);
  const reply=measureTurn(trace,{...clip,expected:'reply'});
  assert.equal(reply.replyMs,-180);
  assert.equal(reply.ok,false);
  assert.equal(measureTurn(trace,{...clip,expected:'follow'}).ok,false);
  assert.equal(measureTurn(trace,{...clip,expected:'wait'}).ok,false);
  const silence=build([],()=>0);
  assert.equal(measureTurn(silence,{...clip,expected:'wait'}).ok,true);
  assert.equal(measureTurn(silence,{...clip,expected:'follow'}).ok,false);
  const c=[{...reply,key:'q'}];
  const {a}=compareTurns(c,c);
  assert.equal(a.inTime,1);
  assert.equal(a.correctInTime,0);
});

test('only the registered interval of a noisy input may supply its start',()=>{
  const trace=build([held,...clear]);
  const interval=measureTurn(trace,{...clip,onset:220,finish:530});
  assert.equal(interval.start,1220);
  assert.equal(interval.stopMs,320);
  for(const bad of [{onset:-1},{finish:850},{finish:230,onset:250},{until:1100},{duration:NaN}])
    assert.throws(()=>measureTurn(trace,{...clip,...bad}),/Invalid timing/);
});

test('durable rendered silence can precede cancellation but never upgrades a failed handoff',()=>{
  const until=2100;
  const slow=measureTurn(build([held,...clear]),{...clip,until, duration:500});
  assert.equal(slow.quietMs,520);
  assert.equal(slow.stopMs,null);
  assert.equal(slow.ok,false);
  for(const trace of [
    build([]),build([held,released]),build([held],()=>1),
    build([held,released,...clear],t=>t<1560||t>1900&&t<2180?1:0),
    build([event(2710,'held')]),build([event(1540,'held',2)]),
  ]) assert.equal(measureTurn(trace,clip).quietMs,null);
});

test('the first second includes audible restarts and a new voice even when the stop fails',()=>{
  const signal=t=>t<=1540 || (t>1700 && t<=1800) ? 1 : t>1900 ? 2 : 0;
  const run=build([held,released],signal);
  const first=measureTurn(run,clip);
  assert.equal(first.start,1020);
  assert.equal(first.ok,false);
  assert.equal(first.firstSecondMs,520+100+120);
  assert.equal(measureTurn(build([],()=>1),clip).firstSecondMs,1000);
  assert.equal(measureTurn(build([],t=>t<=1020?1:0),clip).firstSecondMs,0);
  assert.equal(measureTurn(run,{...clip,expected:'keep'}).firstSecondMs,undefined);
});

test('a stalled stream or another cue prevents claiming a silent second',()=>{
  const call=build([],t=>t<=1020?1:0);
  call.out=call.out.filter(([t])=>t<1240 || t>=1480);
  assert.equal(measureTurn(call,clip).firstSecondMs,null);
  const shorter={...clip,duration:300,until:1980};
  const end=build([],t=>t<=1020?1:0);
  assert.equal(measureTurn(end,shorter).firstSecondMs,null);
});
