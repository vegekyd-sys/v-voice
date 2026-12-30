import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,symlinkSync,rmSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {prepareCase,register} from '../scripts/candidate/turn-register.mjs';

function fixtures(t) {
  const dir=mkdtempSync(join(tmpdir(),'turn-register-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const save=(name,data)=>writeFileSync(join(dir,name),data);
  const base={deviceHz:16000,cue:25,tail:1000,steps:[
    {clip:'local-opening',when:'drained'},
    {clip:'local-question',when:'speaking',voicedMs:780,expected:'reply',mark:true,gainDb:-6},
    {clip:'local-question',when:'clock',after:900,expected:'follow'},
  ]};
  for (const id of ['x','y']) save(id+'.json',JSON.stringify(base));
  save('local-opening.pcm',Buffer.alloc(64,1));
  save('local-question.pcm',Buffer.alloc(64,2));
  return {dir,save,base,out:join(dir,'sealed')};
}

test('a repeat may follow a question on the caller clock without requiring the phone to start talking',async t=>{
  const {dir,save,base}=fixtures(t);
  base.steps[2].expected='silence';
  save('repeat.json',JSON.stringify(base));
  const {plan}=await prepareCase(dir,dir,'repeat');
  assert.equal(plan.clips[2][2],'silence');
  base.steps[1].expected='silence';
  save('wrong.json',JSON.stringify(base));
  await assert.rejects(prepareCase(dir,dir,'wrong'),/trigger/);
});

test('elapsed time and voiced duration cannot select different anchors on the two builds',async t=>{
  const {dir,save,base}=fixtures(t);
  const prepare=()=>{
    save('clock.json',JSON.stringify(base));
    return prepareCase(dir,dir,'clock');
  };
  Object.assign(base.steps[1],{when:'elapsed',after:1450});
  await assert.rejects(prepare(),/Elapsed/);
  delete base.steps[1].voicedMs;
  const {plan}=await prepare();
  assert.deepEqual(plan.clips[1].slice(3,6),['elapsed',1450,0]);
  base.steps[1].after=20;
  await assert.rejects(prepare(),/Elapsed/);
});

test('the next-answer trigger requires an answerable predecessor and audible time',async t=>{
  const {dir,save,base}=fixtures(t);
  const prepare=()=>{
    save('chain.json',JSON.stringify(base));
    return prepareCase(dir,dir,'chain');
  };
  base.steps.push({clip:'local-question',when:'answer',voicedMs:850,expected:'listen'});
  const {plan}=await prepare();
  assert.equal(plan.clips.at(-1)[3],'answer');
  base.steps.at(-1).voicedMs=200;
  await assert.rejects(prepare(),/measurable/);
  base.steps.at(-1).voicedMs=850;
  base.steps[2].expected='wait';
  await assert.rejects(prepare(),/measurable/);
});

test('seal the exact post-gain bytes and clock, including repeated cases, without source names',async t=>{
  const {dir,save,base,out}=fixtures(t);
  const report=await register(dir,dir,['x','y'],out);
  assert.equal(report.unique,1);
  assert.equal(report.count,2);
  assert.equal(statSync(out).mode&0o077,0);
  const raw=readFileSync(out,'utf8');
  assert.ok(!raw.includes('local-'));
  const book=JSON.parse(raw);
  assert.notEqual(book.x.clips[1][0],book.x.clips[2][0]);
  await assert.rejects(register(dir,dir,['x'],out),{code:'EEXIST'});
  const run=await prepareCase(dir,dir,'x',book.x);
  const pending=await prepareCase(dir,dir,'y');
  assert.throws(()=>pending.play({}),/Register/);
  base.steps[1].gainDb=-7;
  save('x.json',JSON.stringify(base));
  await assert.rejects(prepareCase(dir,dir,'x',book.x),/changed/);
  save('local-question.pcm',Buffer.alloc(64));
  await assert.rejects(prepareCase(dir,dir,'y',book.y),/changed/);
  const played=[];
  const page={waitForTimeout:async()=>{},waitForFunction:async()=>{},
    evaluate:async(_,args)=>args?Date.now():{events:[]}};
  const result=await run.play(page,played);
  assert.deepEqual(result.clips.map(x=>x.hash),book.x.clips.map(x=>x[0]));
  assert.equal(played.length,3);
});

test('invalid ranges, gain, access outside the clip directory and missing cues fail before registration',async t=>{
  const {dir,save,base,out}=fixtures(t);
  symlinkSync('local-opening.pcm',join(dir,'alias.pcm'));
  save('odd.pcm',Buffer.alloc(3));
  for(const change of [{clip:'../outside'},{clip:'alias'},{clip:'odd'},{after:-1},{onset:1,finish:9},
    {when:'drained'},{expected:'wait'},{snr:-3},{gainDb:4},{mark:'yes'}]){
    const changed=structuredClone(base);
    Object.assign(changed.steps[1],change);
    save('x.json',JSON.stringify(changed));
    await assert.rejects(register(dir,dir,['x'],out),/Invalid|Ambiguous|Truncated|invalid/);
  }
  base.steps[2].after=1;
  save('x.json',JSON.stringify(base));
  await assert.rejects(register(dir,dir,['x'],out),/Overlapping/);
  await assert.rejects(register(dir,dir,['y','y'],out),/duplicate/);
});
