import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createStudioDirector} from './studio-director.mjs';
import {createStudioNormalizer} from './studio-events.mjs';
import {createStudioBody} from './studio-body.mjs';

const frames={user:'observer',opening:'opening',reply:'reply'};
const profile={frames:[frames,frames],readings:{
  hello:{intent:'wave',hands:'one',subject:'neutral'},
  hold:{intent:'hold',hands:'none',subject:'neutral'}
}};
const context={glimmer:true,spatial:true,revision:1,turns:[{role:'user',text:'Hello'}],
  studio:{v:1,readings:1,epoch:0,generation:1,near:true,reduced:false,playing:false,playhead:0,
    pose:{untrusted:'never-forward',hand:'not-a-hand'}}};
const owner='test-call';
const decision='["hello",60,"left","accent","flow"]';

test('the visual planner uses bounded facts, no tools and only returns admitted actions',async()=>{
  let sent;
  const director=createStudioDirector({profile,chat:async function*(options){
    sent=options;
    yield {type:'text',text:decision};
  }});
  const result=await director.select({owner,context});
  assert.deepEqual(sent.tools,[]);
  assert.equal(sent.messages[0].content,frames.user);
  assert.doesNotMatch(JSON.stringify(sent.messages),/test-call|never-forward|not-a-hand/);
  assert.equal(result.reason,'selected');
  assert.equal(result.studio.choice.reading,'hello');
  assert.equal(result.studio.choice.strength,.6);
  assert.equal((await director.select({owner,context})).reason,'superseded');
  director.forget(owner);
});

test('reduced motion, invalid input and expired ownership skip the planner',async()=>{
  let requests=0;
  const director=createStudioDirector({profile,chat:async function*(){requests++;}});
  assert.equal((await director.select({owner,context:{...context,studio:{...context.studio,reduced:true}}})).reason,'reduced');
  assert.equal((await director.select({owner,context:{...context,voiceSessionId:'different'}})).reason,'invalid');
  assert.equal((await director.select({owner,context,isCurrent:()=>false})).reason,'superseded');
  assert.equal(requests,0);
});

test('unknown actions, extra text and tool proposals never enter the performance',async()=>{
  for(const packets of [
    [{type:'text',text:'["other",60,"left","accent","flow"]'}],
    [{type:'text',text:decision},{type:'text',text:' extra'}],
    [{type:'text',text:decision},{type:'tool',name:'unavailable'}],
  ]){
    const director=createStudioDirector({profile,chat:async function*(){yield* packets;}});
    const result=await director.select({owner,context});
    assert.equal(result.reason,'invalid');
    assert.equal(result.studio.choice,undefined);
  }
});

test('only a currently visible body can contribute a fixed fact to Ultra',()=>{
  let time=0;
  const body=createStudioBody({poses:{still:''},hands:{left:'left'},expressions:{},instruction:'visible',
    words:{absent:'quiet'}},()=>time);
  const pose={v:1,seq:1,phase:'visible',epoch:0,revision:0,hand:'none',pose:'still'};
  assert.equal(body.note(),'');
  assert.equal(body.accept({...pose,text:'untrusted'}),false);
  assert.equal(body.accept(pose),true);
  assert.match(body.note(),/visible/);
  assert.equal(body.accept(pose),false);
  time+=11000;
  assert.equal(body.note(),'');
  assert.equal(body.accept({...pose,seq:2}),true);
  body.suspend();
  assert.equal(body.note(),'');
});

test('the action log accepts structured timing, never user text or extra fields',()=>{
  const normalize=createStudioNormalizer(profile.readings);
  const event={type:'start',ms:0,seq:1,mode:'studio',near:true,edition:'ensemble'};
  assert.deepEqual(normalize(event),event);
  for(const extra of [{text:'x'},{phone:'x'},{audio:[]},{ms:-1},{seq:0},{mode:'other'}])
    assert.throws(()=>normalize({...event,...extra}),/Invalid studio event/);
});
