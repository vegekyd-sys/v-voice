import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, chmodSync, readdirSync, readFileSync, writeFileSync, rmSync, statSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {privateLab, readTake, streamTake} from './ultra-replay.mjs';

test('private replay requires a protected lab and an explicit start, keeps playback timing, expires',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ultra-test-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'replay-lab');
  assert.equal(privateLab(root),null);
  mkdirSync(dir);
  chmodSync(dir,0o755);
  assert.equal(privateLab(root),null);
  chmodSync(dir,0o700);
  let now=Date.now();
  const lab=privateLab(root,{clock:()=>now});
  t.after(()=>lab.dispose());
  assert.deepEqual(readdirSync(dir),[]);
  const states=[];
  const rec=lab.start(x=>states.push(x));
  assert.equal(lab.start(()=>{}),null);
  const buf=Buffer.from([3,4]);
  rec.write('mic16',buf);
  buf.fill(1);
  rec.write('playing');
  rec.write('v24',buf);
  rec.write('quiet');
  await rec.stop();
  rec.write('mic16',buf);
  await rec.stop();
  assert.deepEqual(states,['saving','saved']);
  const path=join(dir,readdirSync(dir)[0]);
  assert.equal(statSync(path).mode & 0o777,0o600);
  const take=readFileSync(path);
  const rows=[...readTake(take)];
  assert.deepEqual(rows.map(r=>r.type),['mic16','playing','v24','quiet']);
  assert.deepEqual([...rows[0].data],[3,4]);
  assert.throws(()=>[...readTake(take.subarray(0,-1))]);
  now=Math.ceil(statSync(path).mtimeMs)+86400001;
  const fresh=privateLab(root,{clock:()=>now});
  fresh.dispose();
  assert.deepEqual(readdirSync(dir),[]);
});

test('a confirmed long-term recording survives restarts and cleanup of legacy and unfinished files',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ultra-test-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'replay-lab');mkdirSync(dir,{mode:0o700});
  let now=Date.now();
  const lab=privateLab(root,{clock:()=>now,available:()=>true});
  const states=[];
  const rec=lab.start(state=>states.push(state),{keep:true});
  assert.ok(readdirSync(dir).every(f=>f.endsWith('.part')));
  rec.write('mic16',Buffer.from([1,2]));
  rec.write('v24',Buffer.from([3,4]));
  await lab.dispose();
  assert.deepEqual(states,['saving','saved']);
  const [name]=readdirSync(dir);
  assert.ok(name.endsWith('.kept.vrec'));
  const file=join(dir,name);
  assert.equal(statSync(file).mode&0o777,0o600);
  const take=readFileSync(file);
  writeFileSync(join(dir,name.replace('.kept.vrec','.vrec.part')),take);
  writeFileSync(join(dir,name.replace('.kept.vrec','.vrec')),take);
  now+=365*86400000;
  const fresh=privateLab(root,{clock:()=>now,available:()=>false});
  assert.equal(fresh.start(()=>{},{keep:true}),null);
  await fresh.dispose();
  assert.deepEqual(readdirSync(dir),[name]);
  assert.deepEqual(readFileSync(file),take);
  assert.deepEqual([...readTake(take)].map(f=>f.type),['mic16','v24']);
});

test('full calls stream past the old time, frame and byte limits and save at hangup',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ultra-test-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'replay-lab');mkdirSync(dir,{mode:0o700});
  let ms=0;
  const lab=privateLab(root,{elapsed:()=>ms,available:()=>true});
  const states=[],rec=lab.start(x=>states.push(x));
  for(let i=0;i<45000;i++){
    ms=i*20;
    rec.write('mic16',Buffer.alloc(640,1));
    if(i%250===0)await new Promise(r=>setTimeout(r,1));
  }
  assert.equal(lab.busy,true);
  assert.deepEqual(states,[]);
  ms=3600000;rec.write('v24',Buffer.alloc(480));
  await lab.dispose();
  assert.deepEqual(states,['saving','saved']);
  const file=join(dir,readdirSync(dir)[0]);
  assert(file.endsWith('.vrec'));
  assert(statSync(file).size>21*1024**2);
  let frames=0,last;
  for await(const frame of streamTake(file)){frames++;last=frame;}
  assert.equal(frames,45001);
  assert.equal(last.ms,3600000);
  assert.equal(lab.start(()=>{}),null);
});

test('low disk or a failed write never announces a saved recording',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'ultra-test-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'replay-lab');mkdirSync(dir,{mode:0o700});
  let space=false;
  const lab=privateLab(root,{available:()=>space});
  assert.equal(lab.start(()=>{}),null);space=true;
  const states=[],rec=lab.start(x=>states.push(x));
  rec.write('mic16',Buffer.alloc(5));
  await rec.stop();
  assert.deepEqual(states,['saving','error']);
  assert.deepEqual(readdirSync(dir),[]);
  await lab.dispose();
});
