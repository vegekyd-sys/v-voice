import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {packetInterval,recordedTurn} from '../scripts/candidate/turn-history.mjs';
import {sealPlan} from '../scripts/candidate/turn-ledger.mjs';

const frame=(type,at,data=Buffer.alloc(0))=>{
  const header=Buffer.alloc(9);
  header[0]=type;
  header.writeUInt32LE(at,1);
  header.writeUInt32LE(data.length,5);
  return Buffer.concat([header,data]);
};
function example(t,extra=[],end='kept.vrec') {
  const dir=mkdtempSync(join(tmpdir(),'turn-history-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const take=join(dir,'anonymous-'+end);
  const frames=[Buffer.from('VREC01\r\n'),frame(0,230,Buffer.alloc(6400,7)),frame(2,270),...extra,
    frame(0,300,Buffer.alloc(3200,10)),frame(1,405,Buffer.alloc(217600,99)),
    frame(0,840,Buffer.alloc(16000,20)),frame(0,1090,Buffer.alloc(6400,30)),
    frame(3,1130),frame(0,1190,Buffer.alloc(6400,40))];
  writeFileSync(take,Buffer.concat(frames),{mode:0o600});
  return {take,fromMs:855,untilMs:1150,onsetMs:970,expected:'listen'};
}
test('the elapsed trigger uses the mic samples at playback, not a different clock or v24 audio',async t=>{
  const {source,step,reference}=await recordedTurn(example(t));
  assert.deepEqual(step,{when:'elapsed',expected:'listen',after:655,onset:115,finish:295});
  assert.deepEqual(reference,{markerMicMs:200,markerRelayMs:270,onsetFromMarkerMs:770,
    onsetPacketFromMarkerMs:820,markerBracketMs:70,maxPacketGapMs:540,quietDuringClipMs:145});
  assert.deepEqual(source,Buffer.concat([Buffer.alloc(145*32,30),Buffer.alloc(150*32,40)]));
  const plan=await sealPlan({steps:[{when:'drained'},step],deviceHz:48000},
    (_,item)=>item===step ? source : Buffer.alloc(640));
  assert.deepEqual(plan.clips[1].slice(1),[295,'listen','elapsed',655,0,false,115,295]);
});
test('a marker, voiced onset and clip must share one playable interval at onset',async t=>{
  const sample=example(t);
  for (const patch of [{onsetMs:1000},{fromMs:799},{onsetMs:970.01},{expected:'wait'},
    {onsetMs:1150},{finishMs:950},{untilMs:1200.0625}]) {
    await assert.rejects(recordedTurn({...sample,...patch}));
  }
  await assert.rejects(recordedTurn(example(t,[frame(2,290)])),/ambiguous/);
  await assert.rejects(recordedTurn(example(t,[],'.part')),/progress/);
  const {source}=await recordedTurn({...sample,fromMs:855.0625});
  assert.equal(source.length,295*32-2);
});
test('a missing or truncated source never becomes a success or exposes its name in CLI output',t=>{
  const {take}=example(t);
  for (const [file,until,status] of [[take,1150,0],[take,1300,1],[take+'.absent',1150,1]]) {
    const p=spawnSync(process.execPath,['scripts/candidate/turn-history.mjs',file,'855',String(until),'reply'],{encoding:'utf8'});
    assert.equal(p.status,status);
    assert.doesNotMatch(p.stdout+p.stderr,/anonymous|Buffer|kept\.vrec|\.absent/);
    if (!status) assert.deepEqual(Object.keys(JSON.parse(p.stdout)),['step','reference']);
  }
});

test('receipt intervals recover exact packet boundaries even when audio arrived in bursts',async t=>{
  const {take}=example(t,[frame(0,290,Buffer.alloc(640,1)),frame(0,290,Buffer.alloc(640,2))]);
  const find=(receivedFromMs,receivedUntilMs)=>packetInterval({take,receivedFromMs,receivedUntilMs});
  assert.deepEqual(await find(290,300),{fromMs:200,untilMs:240});
  assert.deepEqual(await find(500,1190),{fromMs:340,untilMs:1040});
  await assert.rejects(find(291,300),/Empty/);
  await assert.rejects(find(291,1200),/upper/);
  await assert.rejects(find(-1,300),/Invalid/);
});
