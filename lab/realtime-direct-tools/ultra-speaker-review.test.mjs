import test from 'node:test';
import assert from 'node:assert/strict';
import {observeRoom} from './ultra-room.mjs';
import {UltraVoiceBridge} from './ultra-voice-provider.mjs';
import {reviewSpeaker} from './ultra-speaker-review.mjs';
import {seedMedium} from './seed-asr.mjs';

function harness(t,enabled=true) {
  const events=[],report=[];
  let local=[],at=0;
  const room=observeRoom({tracker:{close(){},push(){},overlaps(){return local;}},
    speakerTurns:true,speakerReview:enabled,listening:e=>events.push(e),report:e=>report.push(e)});
  t.after(()=>room.close());
  function say(code,voice,duration=2400,options={}) {
    const start=at,end=at+duration,id='t'+start;
    const text=options.text??'test';
    local=options.local??(voice?[{ms:duration,segment:{id:options.segment??id,speakerId:voice}}]:[]);
    at=end+(options.gap??600);
    room.push(Buffer.alloc((at-start)*32));
    const utterance=options.parts ? {parts:options.parts} :
      {text,start_time:start,end_time:end,additions:{source:'seed-realtime',speaker_id:String(code)}};
    room.hear({start,end,text,utterance,final:true,playing:options.playing});
    const turn=room.accepted(id);
    const message={role:'user',content:text};
    room.remember(message,turn);
    const label=events.find(e=>e.kind==='participant' && e.turnId===id);
    room.sent(turn);
    return {label,turn,message,get content(){return room.content(message);}};
  }
  return {room,say,events,report};
}

test('only the selected Seed stream with speaker info requests review',()=>{
  for (const flag of [undefined,'1','0']) for (const info of [false,true]) {
    const asr=seedMedium({VOICE_ULTRA_SPEAKER_REVIEW:flag}).createAsr({speakerInfo:info});
    assert.equal(!!asr.speakerReview,info && flag==='1');
    asr.close();
  }
});

test('one call, separate acoustic segments. UI and model agree while physical slots stay intact',t=>{
  for (const enabled of [false,true]) {
    const {say,report}=harness(t,enabled);
    const a=say(1,'l'),b=say(2,'r'),c=say(3,'l'),d=say(2,'r');
    assert.deepEqual([a,b,c,d].map(z=>z.turn.person),[1,2,3,2]);
    assert.deepEqual([a,b,c,d].map(z=>z.label.person),enabled?[1,2,1,2]:[1,2,3,2]);
    assert.equal(c.content,enabled?'说话人 A：test':'说话人 C：test');
    assert.equal(c.message.content,'test');
    assert.equal(report.filter(e=>e.review==='linked').length,enabled?1:0);
    assert.deepEqual(report.filter(e=>e.kind==='sent').map(e=>e.people),enabled?[[2],[1],[2]]:[[2],[3],[2]]);
  }
});

test('do not collapse a continuous local segment, separated voices, or uncertain microphone activity',t=>{
  const {say}=harness(t);
  say(1,'l',2400,{segment:'shared'});
  assert.equal(say(2,'l',2400,{segment:'shared'}).label.person,2);
  const c=say(3,null,2600,{local:[{segment:{speakerId:'l',id:'s'},ms:1800},
    {segment:{speakerId:'r',id:'b'},ms:600}]});
  assert(!c.label);
  assert.match(c.content,/未定.*多种声音/);
  const d=say(4,'l',3000,{local:[{ms:3000,segment:{id:'d',speakerId:'l',ambiguous:true}}]});
  assert.match(d.content,/未定/);
});

test('independent support cannot merge a distinct voice in a split packet',t=>{
  const {say}=harness(t);
  say(1,'l');say(3,'l');
  const pair=say(null,'l',2400,{text:'ab',parts:[
    {start:6000,end:7100,code:1,text:'a'},{start:7100,end:8400,code:3,text:'b'}]});
  assert.equal(pair.content,'说话人 A：a\n说话人 B：b');
  assert.deepEqual(pair.label.spans,[{person:1,end:1},{person:2,end:2}]);
  const next=say(3,'l');
  assert.equal(next.label.person,2);
});

test('a newly seen short voice stays unknown, preserving the actual words on a join',t=>{
  const {room,say}=harness(t);
  const a=say(1,'l',2600,{text:'previous'});
  const short=say(2,null,480,{text:'now',playing:true});
  assert(!short.label);
  assert.match(short.content,/说话人 未定.*声线证据不足.*与 V 同时.*now/);
  const merged={role:'user',content:room.joined(short.turn.id,a.turn,a.message.content,(x,y)=>x+' '+y)};
  room.remember(merged,short.turn);
  const text=room.content(merged);
  assert.match(text,/说话人 A.*：previous /);
  assert.match(text,/未定.*now/);
  assert.equal(merged.content,'previous now');
  assert(!JSON.stringify(merged).includes('未定'));
});

test('a suffix can borrow a label, a contradictory segment cannot, and a reset starts fresh',t=>{
  const {room,say}=harness(t);
  say(1,'l');
  assert.equal(say(2,'l',2400,{gap:100}).label.person,1);
  assert.equal(say(2,null,520).label.person,1);
  const other=say(2,'z');
  assert.match(other.content,/声线与分组不一致/);
  assert(!other.label);
  room.reset();
  assert.equal(say(3,'l').label.person,3);
});

test('a reference in the mix does not attribute the words to the reference or an invented guest',()=>{
  const t={start:100,end:2600,person:2,code:4},local=[{segment:{id:'s',speakerId:'caller'},ms:2300}];
  for (const cue of [{referenceConflict:true},{presentInMix:true}])
    assert.deepEqual(reviewSpeaker({...t,...cue},[],local,1),{reason:'presence'});
  for (const cue of [{activity:'other'},{balance:'weak'},{filteredFor:2}])
    assert.deepEqual(reviewSpeaker({...t,...cue},[],local,2),{reason:'conflict'});
  assert.deepEqual(reviewSpeaker({...t,activity:'overlap'},[],local),{reason:'mixed'});
  for (const cue of [{timed:true},{handoff:true},{streaming:true},{mixed:[1,2]},{parts:[{},{}]}])
    assert.equal(reviewSpeaker({...t,...cue},[],local),undefined);
});

test('only accepted turns count. A long call cannot resurrect a discarded link',t=>{
  const {say}=harness(t);
  say(1,'l');
  for (let i=0;i<24;i++) say(2,'r');
  assert.equal(say(3,'l').label.person,3);
  assert.equal(harness(t).say(3,'l').label.person,1);
});

test('one recognizer, no new audio request. Ultra sees uncertainty in both reads, raw speech stays clean',async t=>{
  const requests=[],streams=[],seen=[],captions=[];
  const bridge=new UltraVoiceBridge({inputSampleRate:16000,tools:[],instructions:'',
    onListening:e=>seen.push(e),onTranscript:(role,text,final)=>{if(role==='user'&&final)captions.push(text);}},{
    room:()=>({push(){},close(){},overlaps(a,b){return a>=9000?[]:[
      {ms:b-a,segment:{id:a,speakerId:a===3000?'r':'l'}}];}}),
    createAsr:o=>{streams.push(o);return {speakerInfo:true,speakerTurns:true,speakerReview:true,
      connect:async()=>{},append(){},close(){}};},
    chat:async function*({messages}){requests.push(messages.filter(m=>m.role==='user').at(-1)?.content);yield {type:'text',text:'好。'};},
    speak:async(text,{onPcm})=>onPcm(Buffer.alloc(640))
  });
  t.after(()=>bridge.close());
  await bridge.connect();
  assert.equal(streams.length,1);
  for (let i=0;i<4;i++) {
    const text='utterance '+i;
    streams[0].onResult({body:{result:{utterances:[{text,start_time:i*3000,
      end_time:i*3000+(i===3?500:2400),definite:true,additions:{source:'seed-realtime',speaker_id:String(i+1)}}]}}});
    await new Promise(r=>setImmediate(r));
  }
  assert.equal(streams.length,1);
  assert.deepEqual(captions,['utterance 0','utterance 1','utterance 2','utterance 3']);
  assert.deepEqual(seen.filter(e=>e.kind==='participant').map(e=>e.person),[1,2,1]);
  assert.match(requests[2],/说话人 A：utterance 2/);
  assert.match(requests[3],/未定.*utterance 3/);
  assert.match(bridge.overlapWords('utterance 3'),/未定.*utterance 3/);
  assert(!JSON.stringify(bridge.history).includes('未定'));
});

test('a sparse isolated fragment does not inherit a familiar label or invalidate the next clear sound',t=>{
  const weak=[{segment:{id:'brief'},ms:340}];
  const {say}=harness(t);
  const a=say(1,'l',2600);
  say(2,'r',3000);
  const b=say(1,null,1800,{local:weak,text:'quiet',playing:true});
  assert.equal(b.turn.person,a.turn.person);
  assert(!b.label);
  assert.match(b.content,/说话人 未定.*声线证据不足.*quiet/);
  const c=say(1,'l',900);
  assert.equal(c.label.person,a.label.person);
  assert.equal(say(2,null,1800).label.person,2);
});

test('a short contiguous suffix is distinct from reusing a linked identity after a break',t=>{
  const {say}=harness(t);
  const weak=[{segment:{id:'brief'},ms:160}];
  say(1,'l');say(2,'r');
  assert.equal(say(3,'l',2400,{gap:120}).label.person,1);
  assert.equal(say(3,null,650,{local:weak}).label.person,1);
  assert.equal(say(3,'l',2400).label.person,1);
  assert.match(say(3,null,1750,{local:weak}).content,/未定/);
  assert(!say(3,null,500).label);
  assert.equal(say(3,'l').label.person,1);
});

test('an already separated packet protects contrast but cannot prove a later isolated fragment',t=>{
  const {say}=harness(t);
  const pair=say(null,'l',2400,{text:'ab',parts:[
    {start:0,end:1100,code:1,text:'a'},{start:1100,end:2400,code:2,text:'b'}]});
  assert.equal(pair.label.spans.length,2);
  const d=say(1,null,2000,{local:[{segment:{id:'brief'},ms:460}]});
  assert.match(d.content,/未定/);
  assert.equal(say(1,'l',2000).label.person,1);
});
