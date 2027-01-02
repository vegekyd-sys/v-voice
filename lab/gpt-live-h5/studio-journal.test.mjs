import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {appendFile,chmod,link,lstat,mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {createStudioJournal} from './studio-journal.mjs';

// No server, credential or real log directory. Each test owns one temp tree.
const day=86400000, version='0123abcd';
const owner={voiceSessionId:'fixture-call-A',provider:'ultra',sessionKey:'fixture-session-key'};
const other={...owner,voiceSessionId:'fixture-call-B'};
const fileName=o=>createHash('sha256').update(o.voiceSessionId).digest('hex').slice(0,24)+'.jsonl';
const event=seq=>({seq,type:'started',intent:'care'});
function normalize(e) {
  if(e.type!=='started'||e.intent!=='care')throw Error('fixture-private-detail');
  return event(e.seq);
}
const raw=(seq,at=0)=>JSON.stringify({schema:'studio-action-v1',version,at,event:event(seq)})+'\n';
async function setup(t) {
  const root=await mkdtemp(join(tmpdir(),'studio-journal-fixture-'));
  const directory=join(root,'personal');
  const logs=[];
  let time=100;
  t.after(async()=>{
    for(const log of logs)await log.close();
    await rm(root,{recursive:true,force:true});
  });
  return {
    root,directory,file:(o=owner)=>join(directory,fileName(o)),
    start(overrides={}) {
      const log=createStudioJournal({directory,version,now:()=>time,normalize,...overrides});
      logs.push(log);
      return log;
    },
    advance(ms){time+=ms;},
    records:async(o=owner)=>(await readFile(join(directory,fileName(o)),'utf8')).trim().split('\n').map(x=>JSON.parse(x))
  };
}
const write=(log,seqs,o=owner)=>log.write({owner:o,events:seqs.map(event)});

test('creates a private hashed file and snapshots only projected data before yielding',async t=>{
  const box=await setup(t), log=box.start();
  const events=[{...event(2),text:'fixture-private-transcript',secret:'fixture-private-credential'},event(4)];
  const answer=log.write({owner,events});
  events[0].seq=99;
  events[1].intent='modified';
  assert.deepEqual(await answer,{ok:true,through:4});
  assert.deepEqual(await readdir(box.directory),[fileName(owner)]);
  assert.equal((await lstat(box.directory)).mode & 0o777,0o700);
  assert.equal((await lstat(box.file())).mode & 0o777,0o600);
  const body=await readFile(box.file(),'utf8');
  assert.equal(body,raw(2,100)+raw(4,100));
  assert.doesNotMatch(body,/fixture|transcript|credential/);
});

test('strict batches are atomic, including validation of replayed seq values',async t=>{
  const box=await setup(t), log=box.start();
  assert.throws(()=>box.start({directory:'relative'}));
  assert.throws(()=>box.start({directory:'/'}));
  assert.throws(()=>box.start({version:'not\na commit'}));
  assert.throws(()=>box.start({normalize:null}));
  await write(log,[9]);
  for(const events of [[],null,[event(1),event(1)],[event(6),event(5)],[event(10),event(8)],
    Array.from({length:25},(_,i)=>event(i+1)),[event(10),{...event(11),type:'unknown'}],
    ...[0,-1,1.1,Infinity,NaN,Number.MAX_SAFE_INTEGER+1,'4',null].map(v=>[event(v)])]){
    assert.deepEqual(await log.write({owner,events}),{ok:false,reason:'invalid'});
  }
  for(const bad of [null,{...owner,provider:'other'},{...owner,voiceSessionId:''}]){
    assert.deepEqual(await log.write({owner:bad,events:[event(1)]}),{ok:false,reason:'invalid'});
    assert.deepEqual(await log.erase({owner:bad}),{ok:false,reason:'invalid'});
  }
  assert.deepEqual((await box.records()).map(e=>e.event.seq),[9]);
});

test('the storage boundary refuses a changed seq, oversized rows or private fields in a broken normalizer',async t=>{
  const box=await setup(t);
  for(const value of [null,event(5),{...event(2),debug:'x'.repeat(4097)},{...event(2),info:{text:'private'}},
    {...event(2),info:{sessionKey:'private'}},{...event(2),trace:owner.voiceSessionId}]){
    const log=box.start({normalize:()=>value});
    assert.deepEqual(await write(log,[2]),{ok:false,reason:'invalid'});
    await log.close();
  }
  assert.deepEqual(await readdir(box.directory),[]);
});

test('concurrent overlap, restart and lost responses cannot duplicate or backfill a call',async t=>{
  const box=await setup(t), log=box.start();
  const results=await Promise.all([write(log,[1,3,5]),write(log,[1,3,5]),write(log,[3,5,8]),write(log,[7]),write(log,[1],other)]);
  assert.deepEqual(results.map(r=>r.through),[5,5,8,8,1]);
  await log.close();
  const next=box.start({version:'1234abcd'});
  assert.deepEqual(await write(next,[5,8]),{ok:true,through:8});
  assert.deepEqual(await write(next,[8,11]),{ok:true,through:11});
  const rows=await box.records();
  assert.deepEqual(rows.map(x=>x.event.seq),[1,3,5,8,11]);
  assert.deepEqual(rows.map(x=>x.version),[version,version,version,version,'1234abcd']);
  assert.deepEqual((await box.records(other)).map(x=>x.event.seq),[1]);
});

test('a torn final append is repaired on retry, an unknown suffix is left intact',async t=>{
  const box=await setup(t), log=box.start();
  await write(log,[1,3]);
  await appendFile(box.file(),raw(4,100).slice(0,-7));
  assert.deepEqual(await write(log,[3,4]),{ok:true,through:4});
  assert.equal(await readFile(box.file(),'utf8'),raw(1,100)+raw(3,100)+raw(4,100));
  await appendFile(box.file(),'not an action log');
  const before=await readFile(box.file(),'utf8');
  assert.deepEqual(await write(log,[5]),{ok:false,reason:'unavailable'});
  assert.equal(await readFile(box.file(),'utf8'),before);
});

test('erase outranks pending writes, clears only the target and blocks late retries without a disk marker',async t=>{
  const box=await setup(t), log=box.start();
  await write(log,[1]);
  await write(log,[2],other);
  const pending=Array.from({length:64},()=>write(log,[3]));
  assert.deepEqual(await write(log,[4]),{ok:false,reason:'busy'});
  const erase=log.erase({owner});
  assert.deepEqual(await write(log,[5]),{ok:false,reason:'erased'});
  assert.deepEqual(await log.erase({owner}),{ok:true});
  assert.deepEqual(await erase,{ok:true});
  assert.ok((await Promise.all(pending)).every(r=>r.reason==='erased'));
  assert.deepEqual(await write(log,[6],{...owner}),{ok:false,reason:'erased'});
  assert.deepEqual(await readdir(box.directory),[fileName(other)]);
  assert.deepEqual((await box.records(other)).map(x=>x.event.seq),[2]);
  assert.deepEqual(await log.erase({owner}),{ok:true});
  box.advance(8*day);
  await log.sweep();
  assert.deepEqual(await write(log,[7]),{ok:false,reason:'erased'});
  assert.deepEqual(await readdir(box.directory),[]);
});

test('a full queue responds busy, close drains admitted work and refuses new operations',async t=>{
  const box=await setup(t), log=box.start();
  const results=Array.from({length:65},()=>write(log,[1,2]));
  const closing=log.close();
  const closed={ok:false,reason:'closed'};
  assert.deepEqual(await write(log,[3]),closed);
  assert.deepEqual(await log.erase({owner}),closed);
  assert.deepEqual(await log.sweep(),closed);
  const all=await Promise.all(results);
  assert.ok(all.slice(0,64).every(r=>r.through===2));
  assert.deepEqual(all.at(-1),{ok:false,reason:'busy'});
  await closing;
  assert.deepEqual((await box.records()).map(x=>x.event.seq),[1,2]);
});

test('expiry is seven days from the latest fresh batch, not from a retry or a sweep',async t=>{
  const box=await setup(t), log=box.start();
  await write(log,[1]);
  box.advance(day);
  await write(log,[2]);
  box.advance(7*day-1);
  assert.deepEqual(await write(log,[1,2]),{ok:true,through:2});
  assert.deepEqual(await log.sweep(),{ok:true,removed:0});
  box.advance(1);
  assert.deepEqual(await log.sweep(),{ok:true,removed:1});
  assert.deepEqual(await readdir(box.directory),[]);
  assert.deepEqual(await write(log,[3]),{ok:false,reason:'erased'});
});

test('startup and a later write both sweep expired files even after a service restart',async t=>{
  const box=await setup(t), first=box.start();
  await write(first,[1]);
  await first.close();
  box.advance(7*day);
  const second=box.start();
  await second.close();
  assert.deepEqual(await readdir(box.directory),[]);
  const third=box.start();
  await write(third,[9],other);
  box.advance(7*day+1);
  assert.deepEqual(await write(third,[1]),{ok:true,through:1});
  assert.deepEqual(await readdir(box.directory),[fileName(owner)]);
});

test('scheduled sweep runs when idle and is removed on close',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const box=await setup(t), log=box.start();
  await write(log,[1]);
  box.advance(7*day);
  t.mock.timers.tick(60*60*1000);
  await log.close();
  assert.deepEqual(await readdir(box.directory),[]);
  await writeFile(box.file(),raw(1,0),{mode:0o600});
  t.mock.timers.tick(2*60*60*1000);
  assert.deepEqual(await readdir(box.directory),[fileName(owner)]);
});

test('cleanup requires a private, single-link regular file with the expected name and valid rows',async t=>{
  const box=await setup(t), log=box.start();
  await write(log,[1]);
  const untouched=[
    ['unrelated.jsonl',raw(1,0),0o600],
    ['a'.repeat(24)+'.jsonl','{"schema":"another-app"}\n',0o600],
    ['b'.repeat(24)+'.jsonl',raw(1,0),0o644],
    ['c'.repeat(24)+'.jsonl',raw(1,0)+'not my data\n',0o600]
  ];
  for(const [name,contents,mode] of untouched){
    const file=join(box.directory,name);
    await writeFile(file,contents);
    await chmod(file,mode);
  }
  const nested=join(box.directory,'nested');
  await mkdir(nested);
  await writeFile(join(nested,fileName(owner)),raw(1,0),{mode:0o600});
  const outside=join(box.root,'unrelated');
  await writeFile(outside,raw(1,0),{mode:0o600});
  await symlink(outside,join(box.directory,'d'.repeat(24)+'.jsonl'));
  await link(outside,join(box.directory,'e'.repeat(24)+'.jsonl'));
  box.advance(8*day);
  assert.deepEqual(await log.sweep(),{ok:true,removed:1});
  for(const [name,contents] of untouched)assert.equal(await readFile(join(box.directory,name),'utf8'),contents);
  assert.equal((await readdir(box.directory)).length,untouched.length+3);
  assert.equal(await readFile(outside,'utf8'),raw(1,0));
  assert.equal(await readFile(join(nested,fileName(owner)),'utf8'),raw(1,0));
});

test('an unsafe directory, symlinked parent or unsafe file never changes its target',async t=>{
  const box=await setup(t);
  await mkdir(box.directory,{mode:0o700});
  const ext=join(box.root,'fixture-other');
  await mkdir(ext,{mode:0o700});
  const alias=join(box.root,'alias');
  await symlink(ext,alias);
  const insecure=join(box.root,'insecure');
  await mkdir(insecure);
  await chmod(insecure,0o755);
  for (const directory of [alias,join(alias,'logs'),insecure]) {
    const log=box.start({directory});
    assert.deepEqual(await write(log,[1]),{ok:false,reason:'unavailable'});
    assert.deepEqual(await log.erase({owner}),{ok:false,reason:'unavailable'});
    await log.close();
  }
  assert.deepEqual(await readdir(ext),[]);
  assert.deepEqual(await readdir(insecure),[]);
  const target=join(ext,'protected');
  await writeFile(target,raw(1,0),{mode:0o600});
  for(const make of [symlink,link]){
    await make(target,box.file());
    const log=box.start(), call={...owner};
    assert.deepEqual(await write(log,[2],call),{ok:false,reason:'unavailable'});
    assert.deepEqual(await log.erase({owner:call}),{ok:false,reason:'unavailable'});
    assert.deepEqual(await write(log,[3],call),{ok:false,reason:'erased'});
    assert.equal(await readFile(target,'utf8'),raw(1,0));
    await log.close();
    await rm(box.file());
  }
  await writeFile(box.file(),raw(1));
  await chmod(box.file(),0o644);
  const bad=box.start();
  assert.deepEqual(await write(bad,[2]),{ok:false,reason:'unavailable'});
  assert.deepEqual(await write(bad,[2],other),{ok:true,through:2});
  assert.equal(await readFile(box.file(),'utf8'),raw(1,0));
});

test('the per-call count is based on persisted rows, not a client-supplied seq or a retry',async t=>{
  const box=await setup(t);
  await mkdir(box.directory,{mode:0o700});
  const lines=Array.from({length:20_000},(_,i)=>raw(i+1,1)).join('');
  await writeFile(box.file(),lines,{mode:0o600});
  const log=box.start();
  assert.deepEqual(await write(log,[20_000]),{ok:true,through:20_000});
  assert.deepEqual(await write(log,[20_001]),{ok:false,reason:'quota'});
  assert.equal((await lstat(box.file())).size,Buffer.byteLength(lines));
  assert.deepEqual(await write(log,[500_000],other),{ok:true,through:500_000});
  assert.deepEqual(await log.erase({owner}),{ok:true});
});

test('the byte cap rejects the entire added batch without partial writes',async t=>{
  const box=await setup(t);
  await mkdir(box.directory,{mode:0o700});
  const payload='x'.repeat(3970);
  const row=seq=>JSON.stringify({schema:'studio-action-v1',version,at:0,event:{seq,payload}})+'\n';
  const n=Math.floor(16*1024*1024 / Buffer.byteLength(row(9999)));
  const content=Array.from({length:n},(_,i)=>row(i+1)).join('');
  await writeFile(box.file(),content,{mode:0o600});
  const log=box.start({normalize:e=>({seq:e.seq,payload})});
  assert.deepEqual(await write(log,[n+1,n+2]),{ok:false,reason:'quota'});
  assert.equal((await lstat(box.file())).size,Buffer.byteLength(content));
});

test('a writer reopened during one authenticated owner lifetime cannot revive an erased call',async t=>{
  const box=await setup(t), first=box.start();
  assert.deepEqual(await first.write(null),{ok:false,reason:'invalid'});
  assert.deepEqual(await first.erase(null),{ok:false,reason:'invalid'});
  await write(first,[1]);
  assert.deepEqual(await first.erase({owner}),{ok:true});
  await first.close();
  const second=box.start();
  assert.deepEqual(await write(second,[1,2]),{ok:false,reason:'erased'});
  assert.deepEqual(await write(second,[1],other),{ok:true,through:1});
  assert.deepEqual(await readdir(box.directory),[fileName(other)]);
});
