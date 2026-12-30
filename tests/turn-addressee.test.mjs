import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateAddresseePair} from '../scripts/candidate/turn-addressee.mjs';
import {sealPlan} from '../scripts/candidate/turn-ledger.mjs';

const event=(type,at)=>({line:2,type,at});
async function arm(expected,options={}) {
  const change=expected!=='keep';
  const pcm=Buffer.alloc(32000,2);
  if (change) pcm.fill(3,12800);
  if (options.sound) pcm[0]=7;
  const steps=[{clip:'opening',when:'drained'},
    {clip:'private',when:'speaking',voicedMs:options.trigger??500,expected,...(change && {onset:400})}];
  const plan=await sealPlan({steps,deviceHz:16000},key=>key==='private'?pcm:Buffer.alloc(32000,1));
  const clips=steps.map((s,i)=>({...s,hash:plan.clips[i][0],duration:1000,at:i?3000:100}));
  const events=[event('enqueue',1700)];
  if (change) events.push(event('held',3900),event('cut',4800),event('clear',4811));
  const out=[],mic=[];
  for (let t=0;t<=9600;t+=20) {
    out.push([t,t>1800 && (!change || t<=3900)?-22:-100,2]);
    mic.push([t,t>100 && t<1060 || t>3000 && t<3980?-22:-100]);
  }
  const trace={out,mic,until:9600,media:{speakerHz:16000,micHz:16000},events};
  return {plan,pcm,run:{clips,trace,cue:25,tail:5500}};
}

test('both endings must work, including the shared opening before the switch',async()=>{
  const keep=await arm('keep'), turn=await arm('listen');
  const good=evaluateAddresseePair(keep,turn);
  assert.equal(good.timely,true);
  assert.equal(good.changed.stopMs,500);
  assert.equal(evaluateAddresseePair(keep,turn,450).timely,false);
  assert(!JSON.stringify(good).includes('private'));
  for (const type of ['held','duck','cut','clear']) {
    const probe=await arm('listen');
    probe.run.trace.events.splice(1,0,event(type,3150),event('released',3250));
    const premature=evaluateAddresseePair(keep,probe);
    assert.equal(premature.changed.early,true);
    assert.equal(premature.both,false);
  }
  assert.equal(evaluateAddresseePair(keep,{...turn,run:null}).both,false);
  assert.equal(evaluateAddresseePair({...keep,run:null},turn).both,false);
  keep.run.trace.mic=keep.run.trace.mic.filter(([t])=>t<3000 || t>3400);
  assert.equal(evaluateAddresseePair(keep,turn).kept.observed,false);
});

test('same words or same cue label do not establish a common waveform or trigger',async()=>{
  const keep=await arm('keep'), turn=await arm('listen');
  for(const option of [{trigger:700},{sound:true}]) {
    const changed=await arm('listen',option);
    assert.throws(()=>evaluateAddresseePair(keep,changed),/Unmatched/);
  }
  assert.throws(()=>evaluateAddresseePair(keep,keep),/Unmatched/);
  turn.pcm[18000]^=1;
  assert.throws(()=>evaluateAddresseePair(keep,turn),/Unverified/);
});
