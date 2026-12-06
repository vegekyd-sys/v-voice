import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,stat,mkdir,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createCreationArchive,readCreations,CREATION_ARCHIVE} from './creation-archive.mjs';

const CALL='3f2b9c1e-0000-4000-8000-00000000abcd';
const response=(bytes,type,{status=200,length=bytes.length}={})=>({ok:status<300,status,headers:new Map([['content-type',type],['content-length',String(length)]]),
  body:(async function*(){for(let i=0;i<bytes.length;i+=4)yield bytes.subarray(i,i+4);})()});
const temporary=async t=>{const directory=await mkdtemp(path.join(tmpdir(),'creation-archive-'));t.after(()=>rm(directory,{recursive:true,force:true}));return path.join(directory,'creations');};
const rows=async directory=>(await Promise.all((await readdir(path.join(directory,'log'))).map(name=>readFile(path.join(directory,'log',name),'utf8')))).join('').trim().split('\n').map(line=>JSON.parse(line));

test('each step of a creation is kept privately, and the finished picture is copied beside it',async t=>{
  const directory=await temporary(t),picture=Buffer.from('fixture picture bytes'),fetched=[];
  const archive=createCreationArchive({directory,now:()=>Date.UTC(2026,11,6,12,0,0),fetchImpl:async url=>{fetched.push(url);return response(picture,'image/png');}});
  // Only creation steps; every other audit event is passed by.
  assert.equal(archive.record({type:'tool.call',voiceSessionId:CALL,name:'exec'}),false);
  assert.equal(archive.record({type:'creation.asked',voiceSessionId:'x'}),false,'not a call id');
  archive.record({type:'creation.asked',voiceSessionId:CALL,callId:'c3',tool:'create_visual',model:'seedrealtime',args:{kind:'image',images:['a1'],prompt:'小狐狸'},request:'再来一版'});
  archive.record({type:'creation.filled',voiceSessionId:CALL,callId:'c3',images:['a2','v'],fills:[{step:'visual-subjects',asked:['selfReference','latestBase'],base:{from:'a1',to:'a2'},added:['v']}]});
  archive.record({type:'creation.submitted',voiceSessionId:CALL,callId:'c3',command:"makaron edit --image 'https://cdn.test/a2.png' --ref 'https://lent.test/v.jpg' '小狐狸'",references:[{flag:'image',value:'https://cdn.test/a2.png'},{flag:'ref',value:'https://lent.test/v.jpg'}],asset:'a3',from:'a2',refs:['a2','v']});
  archive.record({type:'creation.made',voiceSessionId:CALL,callId:'c3',asset:'a3',ok:true,kind:'image',url:'https://cdn.test/a3.png'});
  await archive.settled();
  assert.deepEqual(fetched,['https://cdn.test/a3.png']);
  const lines=await rows(directory);
  assert.deepEqual(lines.map(row=>row.type),['creation.asked','creation.filled','creation.submitted','creation.made','creation.archived']);
  assert.deepEqual(JSON.parse(lines[0].args).images,['a1'],'the arguments as the model sent them');
  assert.equal(lines[0].request,'再来一版');
  assert.deepEqual(JSON.parse(lines[1].fills)[0].base,{from:'a1',to:'a2'});
  assert.match(lines[2].command,/--ref 'https:\/\/lent\.test\/v\.jpg'/u);
  const kept=lines[4];
  assert.equal(kept.path,path.join('files','2026-12-06',CALL,'a3.png'));
  assert.equal(kept.sha256,createHash('sha256').update(picture).digest('hex'));
  assert.deepEqual(await readFile(path.join(directory,kept.path)),picture);
  // Private all the way down.
  for(const at of [directory,path.join(directory,'log'),path.join(directory,'files','2026-12-06',CALL)])assert.equal((await stat(at)).mode&0o777,0o700,at);
  for(const at of [path.join(directory,kept.path),path.join(directory,'log','2026-12-06.jsonl')])assert.equal((await stat(at)).mode&0o777,0o600,at);
  // And found again by the call's first characters.
  const [found]=await readCreations(directory,CALL.slice(0,8));
  assert.equal(found.callId,'c3');assert.equal(found.asset,'a3');assert.equal(found.present,true);
  assert.equal(found.file,path.join(directory,kept.path));
});

test('only an image or a video over HTTPS within its size is copied; anything else is recorded as not kept',async t=>{
  const directory=await temporary(t);
  const answers={'https://cdn.test/page.png':response(Buffer.from('<html>'),'text/html'),'https://cdn.test/huge.png':response(Buffer.alloc(64),'image/png'),
    'https://cdn.test/missing.png':response(Buffer.alloc(0),'image/png',{status:404})};
  const archive=createCreationArchive({directory,limits:{...CREATION_ARCHIVE,maxFileBytes:{image:32,video:32}},fetchImpl:async url=>answers[url]});
  for(const [callId,url] of [['c1','http://cdn.test/plain.png'],['c2','https://cdn.test/page.png'],['c3','https://cdn.test/huge.png'],['c4','https://cdn.test/missing.png']])
    archive.record({type:'creation.made',voiceSessionId:CALL,callId,ok:true,kind:'image',url});
  // Not made: nothing to fetch.
  archive.record({type:'creation.made',voiceSessionId:CALL,callId:'c5',ok:false,why:'generator refused',errorKind:'execution-failed'});
  // Never started (session.mjs: #352's not-made result): its category and the status V was given are kept.
  archive.record({type:'creation.made',voiceSessionId:CALL,callId:'c6',ok:false,errorKind:'authorization-revoked',notMade:'not-made'});
  await archive.settled();
  const outcomes=Object.fromEntries((await rows(directory)).filter(row=>row.type==='creation.made'&&!row.ok).map(row=>[row.callId,[row.errorKind,row.notMade]]));
  assert.deepEqual([outcomes.c5,outcomes.c6],[['execution-failed',undefined],['authorization-revoked','not-made']]);
  const failed=(await rows(directory)).filter(row=>row.type==='creation.archive-failed');
  assert.deepEqual(failed.map(row=>[row.callId,row.why]),[['c1','not-https'],['c2','not-image'],['c3','too-large'],['c4','http-404']]);
  const day=(await readdir(path.join(directory,'files')).catch(()=>[]))[0];
  const left=day?await readdir(path.join(directory,'files',day,CALL)):[];
  assert.deepEqual(left,[],'no partial file is left behind');
});

test('files past their days go, then the oldest until the rest fit; the log keeps its own days',async t=>{
  const directory=await temporary(t),now=Date.UTC(2026,11,6,4,0,0);
  const put=async(day,name,size)=>{const folder=path.join(directory,'files',day,CALL);await mkdir(folder,{recursive:true,mode:0o700});await writeFile(path.join(folder,name),Buffer.alloc(size));};
  await put('2026-10-01','a1.png',10);await put('2026-12-01','a1.png',40);await put('2026-12-05','a2.png',40);await put('2026-12-06','a3.png',40);
  await mkdir(path.join(directory,'log'),{recursive:true,mode:0o700});
  for(const day of ['2026-08-01','2026-10-01'])await writeFile(path.join(directory,'log',day+'.jsonl'),'{}\n',{mode:0o600});
  const archive=createCreationArchive({directory,now:()=>now,limits:{...CREATION_ARCHIVE,maxTotalBytes:90}});
  assert.deepEqual(await archive.prune(),{bytes:80});
  assert.deepEqual((await readdir(path.join(directory,'files'))).sort(),['2026-12-01','2026-12-05','2026-12-06']);
  assert.deepEqual(await readdir(path.join(directory,'files','2026-12-01',CALL)),[],'the oldest left made room');
  assert.deepEqual(await readdir(path.join(directory,'log')),['2026-10-01.jsonl']);
});
