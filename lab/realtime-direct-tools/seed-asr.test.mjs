import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ultraAsrFromEnv} from './qwen-asr.mjs';
import {recognitionClock,roomUtterances} from './ultra-room.mjs';

const model='seed-asr-realtime-2.5-261225';
const env={VOICE_ULTRA_ASR:model,VOLCENGINE_ASR_API_KEY:'fixture',
  VOICE_ULTRA_CONTEXTUAL_LISTENING:'1',VOICE_ULTRA_GUARD_ENROLLMENT:'1',
  VOICE_ULTRA_PRESERVE_MIX:'1',VOICE_ULTRA_WORD_TIMING:'volc'};
const prefix='conversation.item.input_audio_transcription.';
const w=(text,start_ms,end_ms)=>({text,start_ms,end_ms});

class Wire extends EventEmitter {
  sent=[];
  readyState=0;
  send(bytes) { this.sent.push(JSON.parse(bytes)); }
  open() { this.readyState=1;this.emit('open'); }
  event(type,fields) { this.emit('message',Buffer.from(JSON.stringify({type,...fields}))); }
  start(item_id,audio_start_ms) { this.event('input_audio_buffer.speech_started',{item_id,audio_start_ms}); }
  stop(item_id,audio_end_ms) { this.event('input_audio_buffer.speech_stopped',{item_id,audio_end_ms}); }
  partial(item_id,partial_transcript,words) { this.event(prefix+'partial',{item_id,partial_transcript,words}); }
  final(item_id,transcript,extra) { this.event(prefix+'completed',{item_id,transcript,...extra}); }
  close() { this.readyState=3;this.emit('close'); }
  terminate() { this.close(); }
}

async function make(t,options={},settings=env) {
  const route=await ultraAsrFromEnv(settings);
  const wire=new Wire(),out=[],errors=[],links=[];
  const stream=route.createAsr({speechEvidence:{},speakerInfo:true,endWindowMs:400,hotwords:['V Voice'],
    createWebSocket:(url,props)=>{links.push([url,props]);return wire;},
    onError:e=>errors.push(e.message),onClose:()=>errors.push('closed'),
    onResult:e=>out.push(e.body.result.utterances),onWithdraw:()=>out.push('withdraw'),...options});
  t.after(()=>{stream.close();wire.close();});
  const connected=stream.connect();
  const open=async(ms=2000)=>{
    wire.open();wire.event('session.created');await connected;
    stream.append(Buffer.alloc(ms*32));
  };
  return {stream,wire,errors,route,out,links,connected,open};
}

test('Seed is opt-in, pinned medium, no language lock, only one socket with native timing',async t=>{
  assert.equal(await ultraAsrFromEnv({...env,VOLCENGINE_ASR_API_KEY:''}),null);
  assert.equal(await ultraAsrFromEnv({...env,VOICE_ULTRA_ASR:'seed-asr-guess'}),null);
  assert.deepEqual(await ultraAsrFromEnv({...env,VOICE_ULTRA_ASR:'volc'}),{asrKey:'fixture'});
  const {wire,links,route,stream,connected}=await make(t,{endWindowMs:350});
  assert(route.timing && route.pairedVoiceProbe && stream.guardEnrollment && stream.preserveMix);
  assert(stream.speakerTurns && stream.contextualListening && stream.estimateLanguage);
  assert.equal(connected,stream.connect());
  wire.open();assert.equal(links.length,1);
  assert.equal(links[0][0],'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime');
  assert.deepEqual(links[0][1].headers,{'X-Api-Key':'fixture'});
  const e=wire.sent[0];assert.equal(e.type,'session.create');
  assert.deepEqual(e.session.audio.input,{
    format:{type:'pcm',rate:16000},transcription:{model,delay:'medium',keywords:['V Voice']},
    turn_detection:{type:'server_vad',silence_duration_ms:350}});
  assert(e.extension.request.enable_speaker_info && e.extension.request.show_words_timestamps);
  stream.append(Buffer.alloc(640));assert.equal(wire.sent.length,1);
  wire.event('session.created');await connected;
  const frame=Buffer.alloc(640,7),pause=Buffer.alloc(320*32);
  stream.append(frame);stream.append(pause,{pauseMs:320});
  const uploaded=wire.sent.slice(1).map(e=>Buffer.from(e.audio,'base64'));
  assert(uploaded.every(b=>b.length<=3200));
  assert.deepEqual(Buffer.concat(uploaded),Buffer.concat([frame,pause]));
  stream.close();stream.close();assert.equal(wire.sent.at(-1).type,'session.close');
});

test('only a server preference can supply Seed transcription context and it never becomes an utterance',async t=>{
  const text='Retain the original dialect spelling.';
  const options={transcriptionPreference:'untrusted',context:[{role:'user',content:'untrusted'}]};
  const baseline=await make(t,options);
  const candidate=await make(t,options,{...env,VOICE_ULTRA_SEED_TRANSCRIPTION_PREFERENCE:' '+text+' '});
  for (const {open,links,wire,out} of [baseline,candidate]) {
    await open();
    assert.equal(links.length,1);
    assert.deepEqual(out,[]);
    wire.start('u',0);
    wire.final('u','Bonjour.',{words:[w('Bonjour',100,800)]});
    assert.equal(out[0][0].text,'Bonjour.');
  }
  const base=baseline.wire.sent[0],actual=candidate.wire.sent[0];
  assert(!Object.hasOwn(base.extension.request,'context'));
  assert.deepEqual(actual.session,base.session);
  assert.deepEqual(actual.extension.request,{...base.extension.request,
    context:[{role:'user',content:[{type:'input_text',text}]}]});
  assert.deepEqual(candidate.out,baseline.out);
  const frames=wire=>wire.sent.slice(1).map(({event_id,...frame})=>frame);
  assert.deepEqual(frames(candidate.wire),frames(baseline.wire));
});

test('empty or unsafe deployment preferences leave automatic transcription unchanged',async t=>{
  for (const value of ['   ','x'.repeat(161),'line\nbreak',null]) {
    const {open,wire}=await make(t,{}, {...env,VOICE_ULTRA_SEED_TRANSCRIPTION_PREFERENCE:value});
    await open();
    assert(!Object.hasOwn(wire.sent[0].extension.request,'context'));
  }
});

test('multilingual recognition replaces a local spelling preference without changing the audio route',async t=>{
  const settings={...env,VOICE_ULTRA_SEED_MULTILINGUAL:'1',VOICE_ULTRA_SEED_TRANSCRIPTION_PREFERENCE:'old spelling preference'};
  const base=await make(t,{multilingual:true});
  const active=await make(t,{multilingual:false,transcriptionPreference:'untrusted'},settings);
  for (const run of [base,active]) await run.open();
  const first=base.wire.sent[0],second=active.wire.sent[0];
  assert.equal(first.extension.request.context,undefined);
  assert.equal(second.extension.request.enable_lid,true);
  assert.deepEqual(first.session,second.session);
  assert.equal(second.session.audio.input.transcription.delay,'medium');
  assert.equal(second.session.audio.input.transcription.language,undefined);
  const [{role,content}]=second.extension.request.context;
  assert.equal(role,'user');
  assert.equal(content[0].type,'input_text');
  for (const script of ['français','English','日本語','한국어','中文']) assert(content[0].text.includes(script));
  assert.doesNotMatch(content[0].text,/old spelling preference|untrusted/);
  assert.deepEqual(active.out,[]);
});

test('spoken language is evidence for one complete, unambiguous item, never a sticky language',async t=>{
  const {wire,open,out}=await make(t,{}, {...env,VOICE_ULTRA_SEED_MULTILINGUAL:'1'});
  await open();
  const text='明天上午几点出发？';
  for (const [lid_lang,lid_lang_score,expected] of [
    ['speech_ja',0.999,'ja'],['speech_ja',0.88],['speech_ko','0.952','ko'],['speech_ko',.87],
    ['speech_dia_cant','0.99','yue'],
    ['speech_dia_wuu',1],['speech_mand',1,'zh'],['speech_mand',.7],['speech_en',.96,'en'],
    ['other_langs',1],['speech_ja][lang:fr',1],
    ['speech_ja',NaN],['speech_ja',1.1],
  ]) {
    const id=String(out.length);
    wire.start(id,0);wire.stop(id,1200);
    wire.final(id,text,{extension:{lid_lang,lid_lang_score}});
    assert.equal(out.at(-1)[0].text,text);
    assert.equal(out.at(-1)[0].additions.acousticLanguage,expected);
  }
});

test('only the configured Wu variety and a confident, attributable final can annotate a transcript',async t=>{
  const settings={...env,VOICE_ULTRA_SEED_WU_DIALECT:'shanghai'};
  const candidate=await make(t,{},settings);
  const baseline=await make(t,{wuDialect:'shanghai',enable_lid:true});
  const invalid=await make(t,{}, {...env,VOICE_ULTRA_SEED_WU_DIALECT:'shanghai][lang:en'});
  const certain={lid_lang:'speech_dia_wuu',lid_lang_score:'0.998'};
  const text='你今天忙吗？';
  const segment={...w(text,0,1500),speaker:'1'};
  for (const run of [candidate,baseline,invalid]) {
    const {open,wire,out,links}=run;
    await open();
    assert.equal(links.length,1);
    assert.equal(wire.sent[0].extension.request.enable_lid,run===candidate?true:undefined);
    wire.start('a',0);
    wire.event(prefix+'partial',{item_id:'a',partial_transcript:text,words:[w(text,0,1200)],extension:certain});
    wire.stop('a',1500);
    wire.final('a',text,{extension:{...certain,segments:[segment]}});
    wire.start('b',1500);wire.stop('b',1900);
    wire.final('b',text);
    assert.deepEqual(out.map(([u])=>[u.text,u.additions.acousticLanguage]),[
      [text,undefined],[text,run===candidate?'shanghai':undefined],[text,undefined]]);
  }
  assert.deepEqual(candidate.wire.sent[0].session,baseline.wire.sent[0].session);
  const {wire,out}=candidate;
  for (const [n,extra] of [{lid_lang:'speech_mand'},{lid_lang:'speech_dia_wuu][lang:en'},
    ...[0.899,-1,'1.01','0x1',true,['1'],undefined].map(lid_lang_score=>({lid_lang_score})),
    {segments:[{...segment,text:'wrong'}]},{segments:[null]},
    {segments:[{...w('你今天',0,650),speaker:'1'},{...w('忙吗？',650,1200),speaker:'2'}]}].entries()) {
    wire.start(String(n),0);wire.stop(String(n),1500);
    wire.final(String(n),text,{extension:{...certain,...extra}});
    assert(out.at(-1).every(u=>!u.additions.acousticLanguage));
  }
  assert.equal(out.at(-1).length,2);
  wire.start('single',0);wire.stop('single',1500);
  wire.final('single',text,{extension:{...certain,lid_lang_score:0.90}});
  assert.equal(out.at(-1)[0].additions.acousticLanguage,'shanghai');
});

test('language-changing revisions remain tentative until the definitive replacement',async t=>{
  const {stream,wire,out,open}=await make(t);await open();
  assert.equal(wire.sent[0].session.audio.input.turn_detection.silence_duration_ms,520);
  wire.start('a',0);assert(stream.pendingAfter(0));
  wire.partial('a','ex',[w('ex',0,220)]);
  wire.partial('a','exclusive',[w('exclusive',0,520)]);
  wire.stop('a',1200);
  wire.final('a','Excusez-moi.',{words:[w('Excusez-moi',120,760)],
    extension:{segments:[{...w('Excusez-moi.',0,1200),speaker:'1'}]}});
  wire.start('a',0);wire.final('a','duplicate');
  assert.deepEqual(out.map(([x])=>[x.text,x.definite]),[['ex',false],['exclusive',false],['Excusez-moi.',true]]);
  assert.equal(out[2][0].additions.speaker_id,'1');
  assert(!stream.pendingAfter(0));
});

test('a later item waits for the earlier final and empty drafts retract exactly once',async t=>{
  const {wire,out,open}=await make(t);await open();
  wire.start('a',30);wire.partial('a','abc',[w('abc',90,320)]);wire.stop('a',550);
  wire.start('b',580);wire.partial('b','東',[w('東',600,700)]);wire.stop('b',1400);
  wire.final('b','東京駅');assert.equal(out.length,1);
  wire.final('a','');wire.final('a','');
  assert.deepEqual(out.map(x=>x[0]?.text??x),['abc','withdraw','東京駅']);
  wire.start('c',1500);wire.final('c','');assert.equal(out.length,3);
});

test('one packet preserves two voices and retains the original text if attribution is incomplete',async t=>{
  const {wire,out,open}=await make(t);await open();
  const segments=[{...w('等一下。',20,640),speaker:'1'},{...w('你说。',560,1000),speaker:'2'}];
  wire.start('a',20);wire.stop('a',1050);
  wire.final('a','等一下。你说。',{extension:{segments},words:[w('等',40,100),w(' ',110,110),w('说',770,880)]});
  const [u]=roomUtterances(out[0],0);
  assert.deepEqual(u.parts.map(p=>[p.code,p.text,p.wordEnd]),[[1,'等一下。',100],[2,'你说。',880]]);
  wire.start('b',1100);wire.stop('b',1950);
  wire.final('b','続けて。',{extension:{segments:[{...w('wrong',1100,1850),speaker:'1'}]}});
  assert.equal(out[1][0].text,'続けて。');assert.equal(out[1][0].additions.speaker_id,undefined);
});

test('one millisecond of speaker boundary rounding stays inside the original item',async t=>{
  const {wire,out,open}=await make(t);await open();
  wire.start('a',121);wire.stop('a',990);
  wire.final('a','ab',{extension:{segments:[
    {...w('a',120,540),speaker:'1'},{...w('b',540,991),speaker:'2'},
  ]}});
  assert.deepEqual(out[0].map(u=>[u.start_time,u.end_time,u.additions.speaker_id]),[[121,540,'1'],[540,990,'2']]);
  for (const [i,[start,end,expected]] of [[999,1900,'3'],[998,1900],[1000,1902],[999,1000],[1000,2001]].entries()) {
    const id='b'+i;
    wire.start(id,1000);wire.stop(id,1900);
    wire.final(id,'x',{extension:{segments:[{...w('x',start,end),speaker:'3'}]}});
    const [row]=out.at(-1);
    assert.deepEqual([row.text,row.start_time,row.end_time,row.additions.speaker_id],['x',1000,1900,expected]);
  }
});

test('timing excludes room padding and stale camera audio and never accepts future words',async t=>{
  const {stream,wire,out,open}=await make(t);await open(1000);
  const clock=recognitionClock();stream.append(clock.pause(1000,400));stream.append(Buffer.alloc(32000));
  wire.start('a',1400);
  wire.partial('a','下次',[w('下',1450,1610),w('次',1680,1840),w('?',1910,2600)]);
  assert.equal(stream.followingSpeech(1000,clock.mic,1800),440);
  assert(stream.pendingAfter(1000,clock.mic));assert(!stream.pendingAfter(1100,clock.mic));
  assert.equal(clock.restore(out[0],0)[0].end_time,1440);
  stream.discardInput();wire.final('a','下次');
  stream.append(Buffer.alloc(16000));wire.start('old',1200);wire.stop('old',2800);wire.final('old','old');
  assert.equal(out.length,1);assert(!stream.pendingAfter(0));
  assert.equal(stream.followingSpeech(1000,clock.mic,1800),undefined);
  stream.close();wire.start('c',2450);wire.stop('c',2850);wire.final('c','late');assert.equal(out.length,1);
});

test('setup rejection and post-connect failure cannot echo provider data or silently fall back',async t=>{
  const a=await make(t);a.wire.open();
  a.wire.event('session.failed',{error:{message:'private'}});
  await assert.rejects(a.connected,{message:'Seed ASR could not start'});
  const b=await make(t);await b.open();
  b.wire.event('error',{error:{message:'private'}});b.wire.close();
  assert.deepEqual(b.errors,['Seed ASR unavailable']);assert.equal(b.links.length,1);
});

const rollingEnv={...env,VOICE_ULTRA_SEED_MULTILINGUAL:'1',VOICE_ULTRA_SEED_WU_DIALECT:'shanghai',
  VOICE_ULTRA_SEED_CONVERSATION:'1',VOICE_QWEN_ASR_CONFIG:'/does-not-exist',VOICE_ULTRA_SEED_LANGUAGE_CHECK:'qwen3.8-livetranslate-flash-realtime'};
const updates=wire=>wire.sent.filter(x=>x.type==='session.update');

test('single Seed: async ordered context never gates audio, never observes drafts, and coalesces across a new onset',async t=>{
  const receipts=[];
  const {wire,stream,open,out,links,errors}=await make(t,{onDiagnostic:e=>receipts.push(e)},rollingEnv);
  await open();
  assert.equal(links.length,1);
  assert.equal(stream.check,undefined);
  assert.equal(wire.sent[0].extension.request.enable_lid,true);
  const openConfig=wire.sent[0].session.audio.input;
  assert.equal(openConfig.transcription.delay,'medium');
  assert.equal(openConfig.turn_detection.silence_duration_ms,520);
  wire.start('a',20);wire.partial('a','in flight',[w('draft',20,300)]);
  assert.equal(updates(wire).length,0);
  wire.stop('a',550);
  wire.final('a','Bonjour',{extension:{lid_lang:'speech_fr',lid_lang_score:0.96}});
  assert.equal(out.at(-1)[0].additions.acousticLanguage,'fr');
  assert.equal(updates(wire).length,0); // has not passed echo/room screening
  stream.conversation.caller('Bonjour');
  assert.equal(updates(wire).length,0);
  stream.conversation.played('Salut !');
  assert.equal(updates(wire).length,1);
  stream.conversation.caller('まだ');
  stream.conversation.caller('続きます。');
  stream.append(Buffer.alloc(640));
  assert.equal(wire.sent.at(-1).type,'input_audio_buffer.append');
  wire.start('b',601);wire.event('session.updated');
  assert.equal(updates(wire).length,1);
  wire.stop('b',1400);wire.final('b','明天出发吗？');
  const msg=updates(wire).at(-1);
  assert.equal(updates(wire).length,2);
  assert.deepEqual(msg.session,{type:'transcription'});
  assert.deepEqual(msg.extension.request.context.slice(1,3),[
    {role:'user',content:[{type:'input_text',text:'Bonjour'}]},
    {role:'assistant',content:[{type:'text',text:'Salut !'}]}]);
  assert(!JSON.stringify(msg).includes('draft'));
  wire.event('session.updated');
  stream.discardInput();
  assert.deepEqual(updates(wire).at(-1).extension.request.context,[]);
  wire.event('session.updated');
  assert.deepEqual(receipts.map(e=>e.kind),['sent','applied','sent','applied','sent','applied']);
  assert(!JSON.stringify(receipts).includes('Bonjour'));
  assert.equal(links.length,1);assert.deepEqual(errors,[]);
});

test('optional context failures degrade locally, ordinary ASR errors still fail closed',async t=>{
  for (const kind of ['ack-error','send-error','other']) {
    const {wire,stream,open,errors,out}=await make(t,{},rollingEnv);await open();
    const send=wire.send.bind(wire);
    if (kind==='send-error') wire.send=x=>{
      if(JSON.parse(x).type==='session.update') throw Error('ignored optional failure');
      send(x);
    };
    stream.conversation.caller('test');
    stream.conversation.played('reply');
    if (kind==='other') {
      wire.event('error',{error:{event_id:'unrelated'}});
      assert.equal(errors.length,1);
      continue;
    }
    if (kind==='ack-error') wire.event('error',{error:{event_id:updates(wire)[0].event_id}});
    assert(stream.conversation.disabled);
    stream.conversation.caller('second');
    stream.append(Buffer.alloc(640));
    wire.start('a',10);wire.stop('a',800);wire.final('a','本句仍能听清');
    assert.equal(out[0][0].text,'本句仍能听清');assert.deepEqual(errors,[]);
    assert.equal(wire.sent.at(-1).type,'input_audio_buffer.append');
  }
});

test('per-call window is bounded by the latest utterances and bytes, with no cross-call carry',async t=>{
  const a=await make(t,{},rollingEnv),b=await make(t,{},rollingEnv);
  const off=await make(t,{rolling:true,conversation:true},env);
  for (const x of [a,b,off]) await x.open();
  assert.equal(off.stream.conversation,undefined);
  for (const text of ['first secret','こんにちは','今朝冷伐？','Bonjour !']) {
    a.stream.conversation.caller(text);a.wire.event('session.updated');
    a.stream.conversation.played('OK');a.wire.event('session.updated');
  }
  const context=()=>updates(a.wire).at(-1).extension.request.context;
  assert(!JSON.stringify(context()).includes('secret'));
  assert.equal(updates(b.wire).length,0);
  a.stream.conversation.caller('🌃'.repeat(400));a.wire.event('session.updated');
  a.stream.conversation.played('晚'.repeat(900));
  assert(context().reduce((n,m)=>n+Buffer.byteLength(m.content[0].text),0)<=640);
  assert(context().every(m=>m.content[0].text.isWellFormed()));
  const before=a.wire.sent.length;
  a.stream.close();a.stream.conversation.caller('closed');
  assert.equal(a.wire.sent.length,before+1);
  assert.equal(a.stream.conversation.turns.length,0);
});

test('a lost session.updated disables only refreshes and a late acknowledgment cannot revive them',async t=>{
  const notes=[];
  const {stream,wire,open,errors,out,links}=await make(t,{onDiagnostic:e=>notes.push(e)},rollingEnv);
  await open();
  t.mock.timers.enable({apis:['setTimeout']});
  stream.conversation.caller('Bonjour');
  stream.conversation.played('Salut');
  t.mock.timers.tick(2499);
  assert(!stream.conversation.disabled);
  stream.append(Buffer.alloc(640));
  t.mock.timers.tick(1);
  assert(stream.conversation.disabled);
  wire.event('session.updated');
  stream.conversation.caller('次は？');
  stream.conversation.played('はい');
  assert.deepEqual(notes.map(e=>e.kind),['sent','disabled']);
  assert.equal(updates(wire).length,1);
  stream.append(Buffer.alloc(640));
  wire.start('b',10);wire.stop('b',800);wire.final('b','もう一度');
  assert.equal(out[0][0].text,'もう一度');
  assert.equal(links.length,1);
  assert.deepEqual(errors,[]);
});
