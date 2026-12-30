import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {pcm as toPcm,vowel} from '../scripts/candidate/noise-sounds.mjs';
import {spawnSync} from 'node:child_process';
import {micFrames,replayPhases,runPhase,summarizeOffers,validateTake} from '../scripts/candidate/turn-frame-replay.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
function input() {
  const pcm=Buffer.alloc(1320*32);
  let s=73;
  for(let i=0;i<pcm.length;i+=2) {
    s=(Math.imul(1664525,s)+1013904223)>>>0;
    pcm.writeInt16LE((s>>>18)-8192,i);
  }
  const intervals=[{fromMs:220,onsetMs:440,untilMs:1300,expected:'take'}];
  return {pcm,plan:{sha256:hash(pcm),intervals}};
}

test('bind raw mono bytes and check monotone annotations, pre-roll and full tail',()=>{
  const {pcm,plan}=input(), [item]=plan.intervals;
  validateTake(pcm,plan);
  assert.throws(()=>validateTake(pcm.subarray(2),plan));
  const bad=pcm.subarray(1);
  assert.throws(()=>validateTake(bad,{...plan,sha256:hash(bad)}));
  for(const intervals of [[],[item,item],...[{expected:'bad'},{fromMs:0},{fromMs:223.5},{onsetMs:100},
    {untilMs:1301},{onsetMs:1300}].map(p=>[{...item,...p}])])
    assert.throws(()=>validateTake(pcm,{...plan,intervals}));
});

test('one continuous Opus stream per phase, unmodified input, exact 20 ms clock',()=>{
  const {pcm,plan}=input();
  const collect=(p,m)=>Buffer.concat([...micFrames(pcm,p,m)]);
  assert.deepEqual(collect(0,'capture'),pcm);
  const coded=collect(0,'opus');
  assert.equal(coded.length,pcm.length);
  assert.notDeepEqual(coded,pcm);
  assert.deepEqual(coded,collect(0,'opus'));
  for(const p of [1,7,19]) {
    assert.deepEqual(collect(p,'capture').subarray(p*32),pcm.subarray(0,-p*32));
    const next=collect(p,'opus');
    assert.equal(next.length,pcm.length);
    assert.notDeepEqual(next,coded);
    // Cutting the stream loses the encoder and decoder history.
    assert.notDeepEqual(next.subarray(640,1280),Buffer.concat([...micFrames(
      collect(p,'capture').subarray(640,1280),0,'opus')]));
  }
  for(const p of [-1,1.5,20])assert.throws(()=>collect(p,'opus'));
  assert.throws(()=>collect(0,'unknown'));
  assert.equal(hash(pcm),plan.sha256);
});

test('keep misses, premature and late proposals separate for every phase of one recording',()=>{
  const intervals=[{fromMs:50,onsetMs:100,untilMs:2100,expected:'keep'},
    {fromMs:2200,onsetMs:2600,untilMs:4000,expected:'take'}];
  const rows=Array.from({length:20},(_,k)=>[k===0?-3:null,[0,1000,1001,null][k%4]]);
  const [neg,pos]=summarizeOffers(intervals,rows);
  assert.equal(neg.before,1);
  assert.equal(neg.withinSecond,0);
  assert.equal(neg.none,19);
  assert.equal(pos.withinSecond,10);
  assert.equal(pos.later,5);
  assert.equal(pos.none,5);
  assert.deepEqual(pos.firstMs.slice(-4),[0,1000,1001,null]);
  assert.throws(()=>summarizeOffers(intervals,rows.slice(1)));
  for(const bad of [[null],[-51,null],[0,1400],[NaN,undefined]])assert.throws(()=>summarizeOffers(intervals,[bad,...rows.slice(1)]));
});

test('a whole silent recording has no offers, partial input cannot pass as silence',async()=>{
  const {plan}=input(), silent=Buffer.alloc(1320*32);
  const score=async()=>{throw Error('unexpected read')};
  const d=await replayPhases(silent,{...plan,sha256:hash(silent)},score);
  assert.equal(d.recordings,1);
  assert.equal(d.phaseCount,20);
  assert.equal(d.opus[0].none,20);
  assert.deepEqual(d.capture,d.opus);
  await assert.rejects(runPhase([silent.subarray(0,640)],plan.intervals,0,score),/Incomplete/);
  await assert.rejects(runPhase([silent.subarray(0,637)],plan.intervals,0,score),/Partial/);
});

test('an invalid plan emits no paths, samples or partial scores',()=>{
  const q=spawnSync(process.execPath,['scripts/candidate/turn-frame-replay.mjs','absent-private-plan','fake-interpreter','fake-ear'],{encoding:'utf8'});
  assert.equal(q.status,1);
  assert.equal(q.stdout,'');
  assert.doesNotMatch(q.stderr,/absent-private|fake-|\.mjs|Buffer/);
});

test('reported offsets follow the external cue, failed inference cannot be counted as a miss',async()=>{
  const pcm=Buffer.concat([Buffer.alloc(1400*32),toPcm(vowel(1,-25,180)),Buffer.alloc(400*32)]);
  const periods=[{fromMs:500,onsetMs:1400,untilMs:2500,expected:'take'}];
  const score=async()=>({fix:.001,stop:.998,roomEntry:.80,roomStop:0});
  for(const codec of ['capture','opus']) {
    const at=p=>runPhase(micFrames(pcm,p,codec),periods,p,score);
    const [zero]=await at(0),[delay]=await at(7);
    assert.ok(zero>0 && zero<1000 && delay>0 && delay<1000);
    assert.equal((delay+7)%20,0);
    const [moved]=await runPhase(micFrames(pcm,7,codec),[{...periods[0],onsetMs:1500}],7,score);
    assert.equal(moved,delay-100);
    await assert.rejects(runPhase(micFrames(pcm,0,codec),periods,0,async()=>{throw Error('model failed')}),/model failed/);
  }
});
