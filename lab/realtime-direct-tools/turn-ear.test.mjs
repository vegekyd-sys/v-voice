import test from 'node:test';
import assert from 'node:assert/strict';
import {acousticPreview, previewWorker} from './turn-ear.mjs';
import {createSpeechEvidence} from './speech-evidence.mjs';
import {pcm as toPcm, vowel} from '../../scripts/candidate/noise-sounds.mjs';

function harness(rise) {
  const offers=[], windows=[], replies=[];
  let line='a', clock=0, closed=0;
  const evidence=createSpeechEvidence({sampleRate:16000,harmonics:true});
  const preview=acousticPreview({
    worker:{
      submit(block, reply) {
        windows.push(Buffer.from(block));
        replies.push(scores=>reply({roomStop:0,roomEntry:.80,...scores}));
      },
      close(){closed++;},
    },
    evidence,rise,playing:()=>line,offer:v=>offers.push(v),now:()=>clock,
  });
  function send(seconds, active=true, enabled=true, answer) {
    const pcm=active ? toPcm(vowel(seconds,-25,180)) : Buffer.alloc(Math.round(seconds*32000));
    for(let i=0;i<pcm.length;i+=640) {
      const frame=pcm.subarray(i,i+640);
      evidence.push(frame);
      clock+=20;
      preview.push(frame,enabled);
      if (answer) replies.shift()?.(answer);
    }
  }
  send(1.4,false);
  return {send,offers,windows,replies,preview,advance:ms=>clock+=ms,line:id=>line=id,closed:()=>closed};
}

const high={fix:.001,stop:.998}, negative={fix:.02,stop:.01};
test('two windows that favor an aside can veto a reversible pause but cannot silence the next pair',()=>{
  const h=harness();
  const aside={...high,roomEntry:.01,roomStop:.60};
  h.send(.78,true,true,aside);
  assert.equal(h.offers.length,0);
  h.send(.18,true,true,{...high,roomStop:.99,roomEntry:0});
  assert.equal(h.offers.length,1);
  assert.equal(h.offers[0].kind,'stop');
});

test('a clear entry needs type-specific corroboration even on two consecutive readings',()=>{
  for(const [vote,kind] of [
    [{roomStop:.99,roomEntry:0,stop:.84},'stop'],
    [{roomStop:0,roomEntry:.99,fix:.965},'correction'],
    [{roomStop:0,roomEntry:.99,fix:.94},undefined],
    [{roomStop:.99,roomEntry:0,fix:.965},undefined],
    [{roomStop:0,roomEntry:.99,stop:.84},undefined],
    [{roomStop:0,roomEntry:1},undefined],
    [{roomStop:NaN,roomEntry:.90,stop:.99},undefined],
  ]) {
    const h=harness(), answer={fix:0,stop:0,...vote};
    h.send(.42,true,true,answer);
    assert.equal(h.offers.length,0);
    h.send(.14,true,true,answer);
    assert.equal(h.offers[0]?.kind,kind);
  }
});

test('two positive opening reads may only offer once even while speech continues',()=>{
  const h=harness();
  h.send(.44,true,true,high);
  assert.equal(h.windows.length,1);
  assert.deepEqual(h.offers,[]);
  assert.equal(h.windows[0].length,35360);
  assert(!h.windows[0].subarray(0,9000).some(Boolean));
  h.send(2,true,true,high);
  assert.equal(h.offers.length,1);
  assert.equal(h.offers[0].id,'a');
  assert.equal(h.offers[0].kind,'stop');
  assert(!h.offers[0].overBed);
  h.send(.8,false);
  h.send(1,true,true,{fix:.999,stop:0});
  assert.equal(h.offers[1].kind,'correction');
  assert.equal(h.windows.length,4);
});

test('no replay of stale scores across pause, hold, close, line change or worker backlog',()=>{
  for(const event of ['reset','hold','close','replace','slow','backlog']){
    const h=harness();
    h.send(.42,true,true,high);
    h.send(.16);
    const callback=h.replies.shift();
    assert.equal(typeof callback,'function');
    if(event==='reset') h.preview.reset();
    if(event==='hold') h.send(.04,true,false);
    if(event==='close') {h.preview.close();assert.equal(h.closed(),1);}
    if(event==='replace') h.line('b');
    if(event==='slow') h.advance(241);
    if(event==='backlog') h.send(.28);
    callback(high);
    assert.equal(h.offers.length,0,event);
  }
});

test('a continuous background voice, silence and a late word inside a phrase do not start new probes',()=>{
  const h=harness();
  h.send(2,false);
  h.send(1,true,false);
  h.send(1,true,true,high);
  assert.equal(h.windows.length,0);
  h.send(.8,false);
  h.send(1.2,true,true,negative);
  h.send(1,true,true,high);
  assert(h.windows.length>1 && h.windows.length<=7);
  assert.equal(h.offers.length,0);
});

test('a missing interpreter is optional and cannot queue microphone samples',async()=>{
  const {promise,resolve}=Promise.withResolvers();
  const w=previewWorker({python:'/no-such-voice-interpreter',models:'unused',status:resolve});
  assert.equal(w.submit(Buffer.alloc(35360),assert.fail),false);
  assert.equal(await promise,'unavailable');
  w.close();
});

test('a distinct voiced rise may reopen the beginning over continuous room audio once',()=>{
  let rising=false;
  const h=harness(()=>rising);
  h.send(2,true,true,negative);
  h.send(.5,true,true,high);
  assert.equal(h.offers.length,0);
  rising=true;
  h.send(.7,true,true,high);
  assert.equal(h.offers.length,1);
  assert.equal(h.offers[0].overBed,true);
  h.preview.close();
  h.preview.close();
  h.send(.8,false);
  h.send(1,true,true,high);
  assert.equal(h.offers.length,1);
  assert.equal(h.closed(),1);
});

test('an isolated peak, weak general correction or non-adjacent score never grants a pause',()=>{
  for(const mode of ['weak','single','gap','stop']){
    const h=harness();
    h.send(.42,true,true,mode==='single'?negative:{fix:.81,stop:0});
    if(mode==='gap') { h.send(.12);h.replies.shift(); }
    h.send(.12,true,true,mode==='weak'?{fix:.99,stop:0}:high);
    assert.equal(h.offers.length,mode==='stop'?1:0,mode);
  }
});

test('conversation model needs adjacent confident stops or a correction supported by both reads',()=>{
  for (const [votes,expected] of [
    [[{extraStop:.929},{extraStop:.991}],'stop'],
    [[{extraStop:.65},{extraStop:.999}],null],
    [[{extraFix:.99},{extraFix:.986}],null],
    [[{fix:.83,extraFix:.986},{fix:.77,extraFix:.94}],'correction'],
    [[{fix:.83,extraFix:.986},{fix:.45,extraFix:.94}],null],
    [[{fix:.76,extraStop:.97},{fix:.71,extraFix:.99}],null],
    [[{...high,extraFix:.1},{...high,extraFix:.1}],'stop'],
  ]) {
    const h=harness();
    h.send(.42,true,true,{...negative,...votes[0]});
    h.send(.12,true,true,{...negative,...votes[1]});
    assert.deepEqual(h.offers.map(o=>o.kind),expected?[expected]:[]);
  }
});

test('a preceding ASR final does not erase or approve a newer onset in flight',()=>{
  for (const through of [1100,1800,null]) {
    const h=harness();
    h.send(.42,true,true,high);
    h.send(.16);
    const ack=h.replies.shift();
    h.preview.reset(through);
    assert.equal(h.offers.length,0);
    ack(high);
    assert.equal(h.offers.length,through===1100?1:0);
    h.preview.close();
  }
});

test('two heads can confirm a short stop sooner without acting on one frame',()=>{
  const h=harness();
  h.send(.34,true,true,{fix:.001,stop:.984,extraStop:.95});
  assert.equal(h.offers.length,0);
  h.send(.04,true,true,{fix:.001,stop:.90,extraStop:.92});
  assert.equal(h.offers.length,1);
  assert.equal(h.offers[0].kind,'stop');
  assert.equal(h.offers[0].end-h.offers[0].start,400);
});

test('a lost processing slot can only retry fresh audio and a pair of correction votes must agree',()=>{
  for (const extraFix of [.92,.61]) {
    const ev=createSpeechEvidence({sampleRate:16000,harmonics:true});
    const pcm=toPcm(vowel(.9,-25,180)), times=[],offers=[];
    const preview=acousticPreview({evidence:ev,playing:()=>1,offer:o=>offers.push(o),worker:{
      submit(_,cb) {
        times.push(ev.at());
        if(times.length===2)return false;
        if(times.length>3)return false;
        cb({fix:times.length===1?.82:.96,stop:0,extraFix:times.length===1?.89:extraFix,roomStop:0,roomEntry:.8});
        return true;
      },
      close(){},
    }});
    for(let i=0;i<pcm.length;i+=640){
      const v=pcm.subarray(i,i+640);ev.push(v);preview.push(v,true);
    }
    assert.equal(times[2]-times[1],20);
    assert.deepEqual(offers.map(x=>x.kind),extraFix>.9?['correction']:[]);
  }
});

test('adjacent agreement survives a slightly shifted stop peak but still needs both heads',()=>{
  for(const support of [.85,.65]){
    const h=harness();
    h.send(.34,true,true,{stop:.974,fix:0,extraStop:.91});
    h.send(.04,true,true,{stop:.947,fix:0,extraStop:support});
    assert.equal(h.offers.length,support>.8?1:0);
  }
});

test('the two stop heads can peak one fast read apart only on one coherent syllable',()=>{
  for (const mode of ['left','right','weak','middle','room','old','reset','changed','separate']) {
    const h=harness();
    const a={fix:0,stop:.82,extraStop:.89,roomEntry:.58};
    const b={fix:0,stop:.93,extraStop:.90,roomEntry:.64};
    const c={fix:0,stop:.97,extraStop:.74,roomEntry:.93};
    if(mode==='right') {
      Object.assign(a,{stop:.96,extraStop:.77});
      Object.assign(c,{stop:.75,extraStop:.89});
    }
    if(mode==='weak')c.extraStop=.59;
    if(mode==='middle')b.stop=.84;
    if(mode==='room')a.roomEntry=.01;
    if(mode==='old')a.extraStop=.83; // no fast cadence
    if(mode==='separate')b.extraStop=.65;
    h.send(.34,true,true,a);
    const wait=mode==='old'?.12:.08;
    h.send(wait,true,true,b);
    assert.equal(h.offers.length,0,mode);
    if(mode==='reset')h.preview.reset();
    if(mode==='changed')h.line('replacement');
    h.send(.04,true,true,c);
    assert.deepEqual(h.offers.map(v=>v.kind),['left','right'].includes(mode)?['stop']:[],mode);
    h.preview.close();
  }
});

test('over continuous sound a one-frame edge starts reviews but cannot offer without a voiced tail',()=>{
  for (const tail of [true,false]){
    const ev=createSpeechEvidence({sampleRate:16000,harmonics:true});
    const offers=[],reads=[];
    const p=acousticPreview({evidence:ev,playing:()=>1,offer:e=>offers.push(e),
      rise:(_,t)=>t===4060,
      confirmRise:(_,start,t)=>tail && start===3820 && t>=start+440,
      worker:{submit(_,accept){
        reads.push(ev.at());
        accept({roomStop:.8,roomEntry:0,...(ev.at()>4000 ? high : negative)});
        return true;
      },close(){}}});
    for (const pcm of [Buffer.alloc(32000),toPcm(vowel(4.1,-23,186))]){
      for(let k=0;k+640<=pcm.length;k+=640){
        const v=pcm.subarray(k,k+640);ev.push(v);p.push(v,true);
      }
    }
    assert(reads.some(t=>t>4060));
    assert.equal(offers.length,tail?1:0);
    if(tail)assert.equal(offers[0].start,3820);
    p.close();
  }
});
