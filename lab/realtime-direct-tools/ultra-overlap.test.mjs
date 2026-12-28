import assert from 'node:assert/strict';
import test from 'node:test';
import {createOverlap} from './ultra-overlap.mjs';

function harness({openRoom=true,paused=true,agentYield=false,confirmYield=false,answers=[]}={}) {
  let tick=0;
  const sent=[],resumed=[],reports=[];
  const overlap=createOverlap({openRoom,agentYield,confirmYield,paused:()=>paused,
    chat:async function*({messages,tools}) {
      assert.deepEqual(tools,[]);
      assert.match(messages[0].content,/插话/u);
      const handoff=confirmYield && agentYield && messages.at(-1).content.endsWith('听完了，请选 K 或 R。');
      assert.match(messages[0].content,handoff ? /由完整对话决定/u : /这句话会和下一句合在一起处理/u);
      if (handoff) assert.doesNotMatch(messages[0].content,/^L /mu);
      sent.push(messages.at(-1).content);
      yield {type:'text',text:await (answers.shift()??'U')};
    },now:()=>tick, recent:[],position:{responseId:'answer'},choices:[],
    normalize:v=>v, resume:id=>{resumed.push(id);return true;},
    report:(...args)=>reports.push(args)});
  return {sent,resumed,reports,overlap,advance:ms=>{tick+=ms;}};
}

test('refresh only a longer, still-paused preview, without consuming quiet or final reads',async()=>{
  for(const setting of [{},{paused:false},{openRoom:false}]){
    const {sent,overlap,advance,reports}=harness(setting);
    for (let i=1;i<=12;i++){
      if (i>3) advance(2000);
      await overlap.observe('a'.repeat(i));
    }
    const count=setting.openRoom===false || setting.paused===false ? 2:4;
    assert.equal(sent.length,count);
    assert.equal(reports.filter(r=>r[3]).length,count-2);
    await overlap.observe('a'.repeat(9),true);
    assert.equal(sent.length,count+1);
    overlap.close('full');
    await overlap.decide('full',new AbortController().signal);
    assert.equal(sent.length,count+2);
  }
});

test('a refresh cannot resume under a revision, take the final away, or resume after close',async()=>{
  for (const mode of ['live','revised','closed']){
    const deferred=Promise.withResolvers();
    const {overlap,advance,resumed}=harness({answers:['U','U',deferred.promise,'R']});
    await overlap.observe('a');await overlap.observe('ab');
    advance(1700);
    const refresh=overlap.observe('abc');
    if(mode==='revised') await overlap.observe('abcd');
    if(mode==='closed') overlap.close('final');
    deferred.resolve('K');
    await refresh;
    assert.deepEqual(resumed,mode==='live'?['answer']:[]);
    overlap.close('final');
    assert.equal(await overlap.decide('final',new AbortController().signal),'reply');
  }
});

test('preview reads the latest burst and never delays the final or the disabled path',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {overlap,sent}=harness();
  for (const draft of ['a','ab','abcd']) {
    overlap.partial(draft);
    t.mock.timers.tick(12);
    assert.equal(sent.length,0);
  }
  t.mock.timers.tick(60);
  assert.equal(sent.length,1);
  assert.ok(sent[0].includes('"abcd"'));
  overlap.partial('abcdef');
  overlap.close('abcdef!');
  const final=overlap.decide('abcdef!',new AbortController().signal);
  assert.equal(sent.length,2);
  assert.ok(sent.at(-1).includes('"abcdef!"'));
  await final;
  t.mock.timers.tick(100);
  assert.equal(sent.length,2);
  const raw=harness({openRoom:false});
  await raw.overlap.partial('a');
  assert.equal(raw.sent.length,1);
  raw.overlap.close();
});

test('a queued newer burst immediately invalidates keep; quiet read goes first',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const deferred=Promise.withResolvers();
  const {overlap,resumed,sent}=harness({answers:[deferred.promise,'R']});
  const pending=overlap.observe('a');
  overlap.partial('abc');
  deferred.resolve('K');
  await pending;
  assert.deepEqual(resumed,[]);
  assert.equal(sent.length,1);
  await overlap.observe('abc',true);
  assert.equal(sent.length,2);
  t.mock.timers.tick(100);
  assert.equal(sent.length,2);
  overlap.close('abc');
  assert.equal(await overlap.decide('abc',new AbortController().signal),'reply');
  assert.deepEqual(resumed,[]);
});

test('a continuously growing draft still gets a preview read at the burst bound',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {overlap,advance,sent}=harness();
  for(let i=1;i<=12;i++) {
    overlap.partial('a'.repeat(i));
    advance(20);t.mock.timers.tick(20);
  }
  assert.equal(sent.length,1);
  assert.ok(sent[0].includes('"aaaaaaaaaaaa"'));
  overlap.close();
});

test('only live, reversible overlap previews can ask the same Ultra for fast disposition',async()=>{
  for (const openRoom of [false,true]){
    const asks=[];
    const x=createOverlap({openRoom,chat:async function*(req){
      asks.push(req);
      yield {type:'text',text:'U'};
    },recent:[],choices:[],normalize:v=>v,now:()=>0,position:{responseId:'answer'},
    report:()=>{},resume:()=>assert.fail('uncertain')});
    await x.observe('a');
    await x.observe('ab',true);
    await x.decide('abc',new AbortController().signal);
    assert.deepEqual(asks.map(x=>x.maxTokens),[openRoom?8:1024,1024,1024]);
    assert.deepEqual(asks.map(x=>!!x.disposition),[openRoom,false,false]);
    assert.ok(asks.every(x=>!x.tools.length && x.temperature===0));
    x.close();
  }
});

test('one streaming packet burst can contain a 40ms hole without making the first syllable decide',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {overlap,sent,advance}=harness();
  const progress=ms=>{advance(ms);t.mock.timers.tick(ms);};
  overlap.partial('le');
  progress(44);
  overlap.partial('le train');
  progress(29);
  overlap.partial('le train arrive');
  progress(24);
  overlap.partial('le train arrive demain');
  assert.equal(sent.length,0);
  progress(60);
  assert.equal(sent.length,1);
  assert.ok(sent[0].includes('"le train arrive demain"'));
  overlap.close();
});

test('a reversible fast keep is not a final instruction to discard the utterance',async()=>{
  for (const mode of ['quick','pending','quiet','legacy']) {
    const late=Promise.withResolvers();
    const {overlap,sent,resumed}=harness({openRoom:mode!=='legacy',answers:[mode==='pending'?late.promise:'K','R']});
    const preview=overlap.observe('Would you explain?',mode==='quiet');
    if (mode!=='pending') await preview;
    overlap.close('Would you explain?');
    const result=overlap.decide('Would you explain?',new AbortController().signal);
    late.resolve('K');
    const review=mode==='quick'||mode==='pending';
    assert.equal(await result,review?'reply':'keep');
    await preview;
    assert.equal(sent.length,review?2:1);
    assert.equal(resumed.length,mode==='pending'?0:1);
  }
});
test('the standard phone preserves its prompt and single listen decision',async()=>{
  const {overlap,sent}=harness({agentYield:true,answers:['L','R']});
  await overlap.observe('the same audio',false);
  overlap.close('the same audio');
  assert.equal(await overlap.decide('the same audio',new AbortController().signal),'listen');
  assert.equal(sent.length,1);
});

test('yielding to an unfinished speaker cannot consume the real end of their turn',async()=>{
  for (const [first, final, quiet, expected] of [
    ['L','R',false,'reply'], ['L','L',false,'listen'], ['L','R',true,'listen'], ['R','L',false,'reply']
  ]) {
    const {overlap,sent}=harness({agentYield:true,confirmYield:true,answers:[first,final]});
    await overlap.observe('the same audio',quiet);
    overlap.close('the same audio');
    assert.equal(await overlap.decide('the same audio',new AbortController().signal),expected);
    assert.equal(sent.length,first==='L' && !quiet ? 2 : 1);
    if(sent.length===2) {
      assert.match(sent[0],/还在说/u);
      assert.match(sent[1],/听完了/u);
    }
  }
});
test('only a live matching positive preview can ask to yield; keep and uncertain leave transport alone',async()=>{
 for(const answer of ['K','U','R','L','stale','closed']){
  const gate=Promise.withResolvers(),yielded=[];
  const overlap=createOverlap({agentYield:true,openRoom:true,now:()=>0,recent:[],position:{responseId:'line'},choices:[],
   chat:async function*(){yield {type:'text',text:await gate.promise};},normalize:v=>v,
   previewYield:id=>yielded.push(id),resume:()=>true,report:()=>{}});
  const pending=overlap.observe('a');
  if(answer==='stale')overlap.partial('ab');
  if(answer==='closed')overlap.close();
  gate.resolve(['stale','closed'].includes(answer)?'R':answer);
  await pending;overlap.close();
  assert.deepEqual(yielded,['R','L'].includes(answer)?['line']:[]);
 }
});
