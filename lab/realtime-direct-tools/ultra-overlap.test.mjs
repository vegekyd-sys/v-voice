import assert from 'node:assert/strict';
import test from 'node:test';
import {createOverlap,overlapContext} from './ultra-overlap.mjs';

function harness({project=false,openRoom=true,paused=true,agentYield=false,answers=[],normalize=v=>v}={}) {
  let tick=0;
  const sent=[],resumed=[],reports=[];
  const overlap=createOverlap({project,openRoom,agentYield,paused:()=>paused,
    chat:async function*({messages,tools}) {
      assert.deepEqual(tools,[]);
      assert.match(messages[0].content,/插话/u);
      sent.push(messages.at(-1).content);
      yield {type:'text',text:await (answers.shift()??'U')};
    },now:()=>tick, recent:[],position:{responseId:'answer'},choices:[],
    normalize, resume:id=>{resumed.push(id);return true;},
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

test('the unnegotiated path can use fast disposition only for reversible previews',async()=>{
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

test('the assisted native player gets a bounded final read, never a browser pause or a changed quiet draft',async()=>{
  for(const openRoom of [false,true]){
    const requests=[];
    const overlap=createOverlap({nativeDisposition:true,openRoom,now:Date.now,report(){},
      position:{responseId:'a'},choices:[],recent:[],normalize:v=>v,
      previewYield:()=>assert.fail('native already handles local holds'),
      chat:async function*(req){
        requests.push(req);
        yield {type:'text',text:requests.length===3?'B':'U'};
      }});
    await overlap.observe('列');
    await overlap.observe('列车',true);
    overlap.close('列车即将到站');
    assert.equal(await overlap.decide('列车即将到站',new AbortController().signal),'keep');
    assert.deepEqual(requests.map(r=>[r.maxTokens,!!r.disposition]),[
      [openRoom?8:1024,openRoom],[1024,false],[openRoom?8:1024,openRoom]]);
    assert(requests.every(r=>!r.tools.length && r.temperature===0));
  }
});

test('a provisional L cannot swallow an identical final question on any playback path',async()=>{
 for(const [nativeDisposition,openRoom] of [[true,true],[true,false],[false,true],[false,false]]){
  for(const [last,action] of [['R','reply'],['L','listen'],['C','keep'],['U',null]]){
    const reads=[];
    const overlap=createOverlap({nativeDisposition,openRoom,now:Date.now,report(){},
      position:{responseId:'a'},choices:[],recent:[],normalize:v=>v,paused:()=>true,
      previewYield:()=>assert.fail(),resume:()=>assert.fail(),
      chat:async function*(options){
        reads.push(options);
        yield {type:'text',text:reads.length===1?'L':last};
      }});
    await overlap.observe('你会怎么决定？');
    overlap.close('你会怎么决定？');
    assert.equal(await overlap.decide('你会怎么决定？',new AbortController().signal),action);
    assert.equal(reads.length,2);
    assert.deepEqual(reads.map(x=>!!x.disposition),[openRoom,nativeDisposition && openRoom]);
    assert.match(reads[1].messages.at(-1).content,/W 或 R/);
  }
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
test('a quiet, complete listen decision is not requested twice',async()=>{
  const {overlap,sent}=harness({agentYield:true,answers:['L','R']});
  await overlap.observe('the same audio',true);
  overlap.close('the same audio');
  assert.equal(await overlap.decide('the same audio',new AbortController().signal),'listen');
  assert.equal(sent.length,1);
});

test('Ultra keeps its released question and does not spend another read on punctuation',async()=>{
  const {overlap,sent}=harness({agentYield:true,normalize:v=>v.replace('。',''),answers:['L']});
  await overlap.observe('等等',true);
  overlap.close('等等。');
  assert.equal(await overlap.decide('等等。',new AbortController().signal),'listen');
  assert.equal(sent.length,1);
  assert.match(sent[0],/听到的这句话属于哪类/);
});

test('a revised final cannot lose its turn to a normalized quiet listen, settled or racing',async()=>{
  const normalize=v=>v.replace(/[\s\p{P}\p{S}]/gu,'');
  for (const racing of [false,true]) {
    const draft=Promise.withResolvers(),final=Promise.withResolvers();
    const {overlap,sent}=harness({project:true,agentYield:true,normalize,answers:[draft.promise,final.promise]});
    const reviewing=overlap.observe('等等 还剩多少',true);
    if (!racing) {draft.resolve('L');await reviewing;}
    const text='等等，还剩多少？';
    await overlap.observe(text,true); // updates latest, no extra request
    overlap.close(text);
    const decision=overlap.decide(text,new AbortController().signal);
    assert.equal(sent.length,2);
    assert.ok(sent[1].includes(text));
    if (racing) {draft.resolve('W');await reviewing;}
    final.resolve('R');
    assert.equal(await decision,'reply');
  }
  for (const [token,expected] of [['K','keep'],['R','reply']]) {
    const {overlap,sent}=harness({project:true,agentYield:true,normalize,answers:[token]});
    await overlap.observe('这边',true);
    overlap.close('这边。');
    assert.equal(await overlap.decide('这边。',new AbortController().signal),expected);
    assert.equal(sent.length,1);
  }
});

test('yielding to an unfinished speaker cannot consume the real end of their turn',async()=>{
  for (const [first, final, quiet, expected] of [
    ['L','R',false,'reply'], ['L','L',false,'listen'], ['L','R',true,'listen'], ['R','L',false,'listen']
  ]) {
    const {overlap,sent}=harness({project:true,agentYield:true,answers:[first,final]});
    await overlap.observe('the same audio',quiet);
    overlap.close('the same audio');
    assert.equal(await overlap.decide('the same audio',new AbortController().signal),expected);
    assert.equal(sent.length,quiet ? 1 : 2);
    if(sent.length===2) {
      assert.match(sent[0],/插话还在变化/u);
      assert.match(sent[1],/按整句话说完后该做的事选择/u);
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

test('a contrary tail on a growing aside waits for confirmation, not for a new utterance',async()=>{
  for (const variant of ['aside','correction','repeat','rewrite','quiet','answer','uncertain']) {
    let now=0;
    const answers=[variant==='uncertain'?'U':'K',variant==='answer'?'R':'L','L'];
    const observations=[],yields=[];
    const overlap=createOverlap({agentYield:true,openRoom:true,position:{responseId:'line'},
      recent:[],choices:[],normalize:x=>x,now:()=>now,previewYield:id=>yields.push(id),
      report:(kind,ms,final,refresh,disputed)=>observations.push({kind,disputed}),
      chat:async function*(){yield {type:'text',text:answers.shift()};}});
    await overlap.observe('他正说');
    now+=430;
    const tail=variant==='rewrite'?'别讲了':'他正说别讲了';
    await overlap.observe(tail,variant==='quiet');
    const conflict=['aside','repeat','correction'].includes(variant);
    assert.deepEqual(yields,conflict?[]:['line'],variant);
    assert.equal(observations.at(-1).disputed,conflict,variant);
    if (variant==='repeat') {
      now+=420;
      await overlap.observe(tail+'，我也想让你停');
      assert.deepEqual(yields,['line']);
    } else if (conflict) {
      // Even the exact same characters get a full final review.
      const same=variant==='aside';
      answers.splice(0,1,same?'C':'R');
      overlap.close(tail);
      assert.equal(await overlap.decide(tail,new AbortController().signal),same?'keep':'reply');
    }
    overlap.close();
  }
});

test('one ambiguous onset stays audible until the addressee resolves, without discarding a real follow-up',async()=>{
  for (const [tail, verdict, expected] of [
    ['把伞拿过来，姐姐。','K','keep'],
    ['解释一下第二步。','R','reply'],
  ]) {
    const heard=[], yields=[];
    const overlap=createOverlap({agentYield:true,openRoom:true,position:{responseId:'recipe'},
      recent:[{role:'assistant',content:'我们先准备材料。'}],choices:[],
      normalize:value=>value, now:Date.now, report:()=>{}, previewYield:id=>yields.push(id),
      chat:async function*({messages,tools}){
        assert.deepEqual(tools,[]);
        heard.push(messages.at(-1).content);
        yield {type:'text',text:heard.length===1?'U':verdict};
      }});
    const prefix='你能帮我', full=prefix+tail;
    await overlap.observe(prefix);
    assert.deepEqual(yields,[]);
    overlap.close(full);
    assert.equal(await overlap.decide(full,new AbortController().signal), expected);
    assert.equal(heard.length,2);
    assert.ok(heard[0].includes(prefix) && !heard[0].includes(tail));
    assert.ok(heard[1].includes(full));
  }
});

test('a yield to unfinished speech is not a decision to wait after a complete question',async()=>{
  for (const final of ['R','K','L']) {
    const heard=[], holds=[];
    const overlap=createOverlap({agentYield:true,openRoom:true,now:()=>0,recent:[],position:{responseId:'line'},choices:[],
      chat:async function*({messages}){
        heard.push(messages.at(-1).content);
        yield {type:'text',text:heard.length===1?'L':final};
      },normalize:v=>v,previewYield:id=>holds.push(id),report:()=>{}});
    const text='不对，我问的是第二步怎么做';
    await overlap.observe(text);
    assert.deepEqual(holds,['line']);
    overlap.close(text);
    assert.equal(await overlap.decide(text,new AbortController().signal),{R:'reply',K:'keep',L:'listen'}[final]);
    assert.equal(heard.length,2);
  }
});

test('bounded fresh reads while still playing catch late corrections without pausing side talk',async()=>{
  for (const verdict of ['L','K','U']) {
    let at=0, reads=0;
    const held=[];
    const overlap=createOverlap({agentYield:true,openRoom:true,now:()=>at,recent:[],position:{responseId:'line'},choices:[],
      paused:()=>held.length>0,normalize:v=>v,report:()=>{},previewYield:id=>held.push(id),
      chat:async function*(){yield {type:'text',text:++reads<=2?'U':verdict};}});
    await overlap.observe('我');
    await overlap.observe('我是');
    at=100;
    await overlap.observe('我是说');
    assert.equal(reads,2);
    at=800;
    await overlap.observe(verdict==='L'?'我是说你刚刚讲错了':'我是说小王去开门');
    assert.deepEqual(held,verdict==='L'?['line']:[]);
    for(let i=1;i<=8;i++){
      at+=2000;
      await overlap.observe('我是说小王去开门'+'啊'.repeat(i));
    }
    assert.ok(reads<=4);
    overlap.close();
  }
});

test('revisit the last ASR correction even if it shrinks and no later packet arrives',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['listen','keep','closed','replaced']){
    let at=0, reads=0, holds=0;
    const overlap=createOverlap({agentYield:true,openRoom:true,now:()=>at,recent:[],position:{responseId:'line'},choices:[],
      paused:()=>false,normalize:v=>v,report:()=>{},previewYield:()=>holds++,
      chat:async function*(){ yield {type:'text',text:++reads<3?'U':mode==='keep'?'K':'L'}; }});
    await overlap.observe('是不是');await overlap.observe('是不是你');
    at=100;await overlap.observe('停');
    if(mode==='closed')overlap.close();
    if(mode==='replaced')overlap.partial('是不是你');
    at=330;t.mock.timers.tick(230);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads,['closed','replaced'].includes(mode)?2:3);
    assert.equal(holds,mode==='listen'?1:0);
    overlap.close();
  }
});

test('classifying the address separately from the action leaves the transport with just three choices',async()=>{
 for(const [token,action] of Object.entries({B:'keep',C:'keep',K:'keep',L:'listen',W:'listen',R:'reply'})){
   const {overlap}=harness({answers:[token]});
   overlap.close('turn');
   assert.equal(await overlap.decide('turn',new AbortController().signal),action);
 }
});

test('a clock-aligned offer can reopen a quiet keep but has no vote over the final meaning',async()=>{
 for(const [result,expected] of [['K','keep'],['L','listen'],['R','reply']]){
   const {overlap,sent}=harness({answers:['K',result]});
   await overlap.observe('same sound',true);
   overlap.close('same sound');
   overlap.corroborate('stop');
   assert.equal(await overlap.decide('same sound',new AbortController().signal),expected);
   assert.equal(sent.length,2);
 }
});

test('a side conversation after playout started cannot become the original question, even while V is still generating',()=>{
  const position={responseId:'live',said:'先说第一点。',ahead:'接下来第二点。'};
  const q={role:'user',content:'讲两点吧。'}, line={role:'assistant',content:'全文',playoutId:'live'};
  const aside={role:'user',content:'“快过来”，他对姐姐说。'};
  const map=new WeakMap([[aside,'live']]);
  for(const history of [[q,line,aside],[q,aside],[q,aside,line]]){
    const copy=structuredClone(history);
    const {recent,choices}=overlapContext(history,position,null,map);
    assert.deepEqual(recent.map(m=>m.role),['user','assistant','assistant']);
    assert(recent[1].content.endsWith(position.said));
    assert.equal(choices[0].原问题,q.content);
    assert(recent[2].content.includes(JSON.stringify(aside.content)));
    assert.deepEqual(history,copy);
  }
  const {choices}=overlapContext([q,line,aside],{...position,responseId:'other'},null,map);
  assert.equal(choices[0].原问题,aside.content);
});

test('a confirmed local pause saves disposable probes without spending the one final decision',async()=>{
  const reads=[];
  const overlap=createOverlap({agentYield:true,openRoom:true,now:Date.now,previewHeld:()=>true,
    position:{responseId:'one'},recent:[],choices:[],normalize:v=>v,report:()=>{},
    chat:async function*({messages,tools}){reads.push(messages);assert.deepEqual(tools,[]);yield {type:'text',text:'R'};}});
  await overlap.observe('等等');
  await overlap.observe('等等，这是什么意思？',true);
  assert.equal(reads.length,0);
  overlap.close('等等，这是什么意思？');
  overlap.corroborate('correction');
  assert.equal(await overlap.decide('等等，这是什么意思？',new AbortController().signal),'reply');
  assert.equal(reads.length,1);
  assert.match(reads[0].at(-1).content,/这是什么意思/);
});

test('the last confirmed segment is shown once on revision, with unrelated turns and tool isolation intact',async()=>{
  for(const mode of ['joined','fresh','adjacent','old','late-cue']){
    const position={responseId:'playing',said:'原来的问题',ahead:'下半句'};
    const earlier={role:'user',content:'开窗户吧'};
    const prior={role:'user',content:'他只说了一句'};
    const history=[{role:'user',content:'给我介绍一下'},earlier,prior];
    const saved=structuredClone(history);
    const active=new WeakMap([[prior,'playing'],[earlier,'playing']]);
    const ctx=overlapContext(history,position,null,active);
    const heard=[];
    const o=createOverlap({...ctx,position,now:Date.now,agentYield:true,
      chat:async function*({tools,messages}){
        assert.deepEqual(tools,[]);
        heard.push(messages);
        yield {type:'text',text:heard.length===1?'L':'K'};
      },report(){},normalize:x=>x});
    const joined=mode==='joined';
    const text=joined?'他只说了一句，等等':'等等';
    await o.observe(text,true);
    o.close(text);
    o.reconcile(mode==='old'?earlier:prior,'等等',joined,['adjacent','old','late-cue'].includes(mode));
    if(mode==='late-cue')o.corroborate('foreground');
    const action=await o.decide(text,new AbortController().signal);
    const review=!['old','fresh'].includes(mode);
    assert.equal(action,review?'keep':'listen',mode);
    assert.equal(heard.length,review?2:1);
    const messages=heard.at(-1);
    assert(messages.some(m=>m.content.includes(earlier.content)));
    const raw=messages.some(m=>m.content.includes('连起来听到'));
    assert.equal(raw,mode==='adjacent',mode);
    assert.equal(messages.filter(m=>m.content.includes(prior.content)).length,1,mode);
    assert(!messages.some(m=>m.role==='system' && m.content.includes(prior.content)));
    assert.deepEqual(history,saved);
  }
});

test('the model retains the final say even after a foreground pause',async()=>{
  for (const kind of [null,'foreground','stop','correction']) {
    for (const [token,expected] of Object.entries({B:'keep',K:'keep',C:'keep',R:'reply',W:'listen',L:'listen'})) {
      const {overlap}=harness({answers:[token]});
      if (kind) overlap.corroborate(kind);
      overlap.close('音频片段');
      assert.equal(await overlap.decide('音频片段',new AbortController().signal),expected,String(kind)+token);
    }
  }
});

test('a language observation goes only to a fresh final read and cannot invalidate an identical fast decision',async()=>{
  const controller=new AbortController();
  const a=harness({answers:['R']});
  a.overlap.close('请等一下。');
  await a.overlap.decide('请等一下。',controller.signal,'[lang:ja]请等一下。');
  assert.equal(a.sent.length,1);
  assert.match(a.sent[0],/\[lang:ja\]请等一下。/);
  const b=harness({answers:['R']});
  await b.overlap.observe('请等一下。',true);
  b.overlap.close('请等一下。');
  await b.overlap.decide('请等一下。',controller.signal,'[lang:ja]请等一下。');
  assert.equal(b.sent.length,1);
});

for (const openRoom of [true,false]) test('two agreeing previews can only pause live audio '+(openRoom?'in a room':'on a single hosted stream'),async()=>{
  for(const mode of ['growing','old','rewrite','label','countervote','ambiguous','closed']) {
    const gates=[Promise.withResolvers(),Promise.withResolvers()];
    const seen=[],sent=[];
    let tick=0,reads=0;
    const overlap=createOverlap({agentYield:true,openRoom,streamingPreviews:true,now:()=>tick,normalize:s=>s,
      ...(mode==='old'?{}:{turnObservation:()=>({summary:'【设备已播到「第一段」】'})}),
      recent:[],position:{responseId:'voice'},choices:[],previewYield:id=>seen.push(id),report(){},
      chat:async function*({messages,tools}) {
        assert.deepEqual(tools,[]);
        sent.push(messages.at(-1).content);
        const i=reads++;
        assert.equal(messages[0].content.includes('转为听众'),!openRoom && i<2);
        yield {type:'text',text:i<2 ? await gates[i].promise : 'C'};
      }});
    const first=overlap.observe('A:我');
    await overlap.observe('A:我想');
    gates[0].resolve(mode==='countervote'?'K':mode==='ambiguous'?'U':'L');
    await first;
    assert.deepEqual(seen,[]);
    assert.equal(reads,2);
    if(mode==='rewrite') await overlap.observe('A:他');
    if(mode==='label') await overlap.observe('B:我想');
    await overlap.observe('A:我想问');
    if(mode==='closed') overlap.close();
    gates[1].resolve('L');
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(seen,mode==='growing'?['voice']:[],mode);
    if(mode==='closed')continue;
    const utterance='A:我想问小林';
    overlap.close(utterance);
    assert.equal(await overlap.decide(utterance,new AbortController().signal),'keep');
    assert.match(sent.at(-1),/最新插话："A:我想问小林"/u);
    assert.equal(sent.at(-1).includes('第一段'),mode!=='old');
    assert.ok(!sent.slice(0,-1).some(x=>x.includes('已播到')));
  }
});

test('confirmed revision separates the new span only if the exact previous turn survives',async()=>{
  for(const mode of ['separate','reworded','adjoining','cue','unrelated']){
    const previous={role:'user',content:'我先想想。'};
    const latest='换你吧。',all=previous.content+latest;
    const reading=mode==='reworded'?'[lang:zh]'+all:all;
    const heard=[];
    const o=createOverlap({position:{responseId:'voice'},agentYield:true,now:Date.now,normalize:x=>x,
      recent:[{role:'assistant',content:'风有点大。'},previous],aside:previous,
      turnObservation:()=>({summary:'【拾音间隔 0.84 秒】',earlier:previous.content,latest}),
      report(){},chat:async function*({messages,tools}){assert.deepEqual(tools,[]);heard.push(messages);yield {type:'text',text:'K'};}});
    o.close(all);
    if(mode==='cue')o.corroborate('foreground');
    o.reconcile(mode==='unrelated'?null:previous,latest,true,mode==='adjoining');
    assert.equal(await o.decide(all,new AbortController().signal,reading),'keep');
    const last=heard[0].at(-1).content;
    assert.ok(last.includes('拾音间隔'));
    if(mode==='separate'){
      assert.equal(heard[0].at(-2).content,previous.content);
      assert.ok(last.includes('最新插话：'+JSON.stringify(latest)));
      assert.ok(!last.includes(previous.content));
    }else assert.ok(last.includes(reading));
  }
});
