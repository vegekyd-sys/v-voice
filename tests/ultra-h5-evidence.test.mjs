import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assessReplay, preflight, reviewControls, reviewReplay, reviewRun, traceReplayTools} from '../scripts/candidate/ultra-h5-evidence.mjs';
import {prepareInput} from '../scripts/candidate/ultra-h5-input.mjs';
import {inputKey, reviewSuite} from '../scripts/candidate/ultra-h5-suite.mjs';
import {isolatedTools, replayBoard} from '../scripts/candidate/ultra-h5-fixtures.mjs';
import {createLessonWriter} from '../lab/gpt-live-h5/board-lesson.mjs';

test('a spoken explanation can deliver partial and final board notes without a second model', ()=>{
  const director = replayBoard(true);
  const writer = createLessonWriter({director,complete:()=>assert.fail('unexpected generation')});
  for (const partial of [true,false]) assert.equal(writer.narrate({
    owner:'test', ask:'光', partial, lines:[{say:'彩虹是光。',show:'photo：彩虹'}]
  }),true);
  assert.equal(director.scene('test').rev,0);
  const still=replayBoard(false);
  assert.equal(still.streams,false);
  still.present('test',[{op:'scene',title:'光'}],100);
  assert.equal(still.scene('test').title,'光');
});

function sample() {
  return {
    epoch: 1000, durationMs: 9000, receivedMs: 17000, streams: 1, errors: [], activity: [[5200,11200]],
    input: [[0, 2000, .999]],
    wire: {clock: Array.from({length: 700}, (_, i) => 20*i), refs: [{id: 'a'}], ended: 10008, events: [
      {type: 'input.codec.ready', codec: 'opus24-v1'},
      {id: 'a', ms: 6000, type: 'audio'}, {id: 'a', ms: 6800, type: 'audio.done'}]},
    stats: [{count: 50, matches: 50, durationMs: 6000, missingStartMs: 0, missingEndMs: 0,
      headMs: 5200, tailMs: 11200}],
    delivery: new Map([['a', {reason: 'done', bytes: 288000, started: 6000, ms: 6800}]]),
    finals: new Map([['a', true]]),
  };
}
const question = {endMs: 4200, byMs: 7600, reply: 1, reviewed: true, relevant: true};
const assess = input => ({...assessReplay(input), events:[]});

test('only independent relevance review plus complete rendered audio can earn credit', () => {
  const e = assess(sample());
  assert.equal(reviewReplay(e, [question]).pass, true);
  assert.equal(reviewReplay(e, [question]).results[0].lagMs, 1000);
  assert.equal(reviewReplay(e, []).pass, false);
  for (const [change, outcome] of [
    [{reviewed: false}, 'unreviewed'], [{relevant: false}, 'wrong-answer'], [{reply: null}, 'no-answer'],
    [{endMs: 5400}, 'outside-window'], [{byMs: 4900}, 'outside-window'], [{silence: true}, 'unexpected-speech'],
  ]) {
    const review = reviewReplay(e, [{...question, ...change}]);
    assert.equal(review.pass, false);
    assert.equal(review.results[0].outcome, outcome);
  }
  assert.equal(reviewReplay(e, [question, question]).results[1].outcome, 'duplicate');
  const combined = reviewReplay(e, [{...question, endMs: 0, byMs: 4000}, question]);
  assert.equal(combined.pass, false);
  assert.deepEqual(combined.results.map(r => r.outcome), ['outside-window', 'answered']);
  assert.equal(reviewReplay(e, [{endMs: 0, byMs: 5000, silence: true, reviewed: true}]).pass, true);
});

test('a delivered audio packet cannot mask a late cut, a dropped tail or an absent transcript', () => {
  for (const edit of [
    r => { r.stats[0].matches = 0; },
    r => { r.stats[0].matches = 47; },
    r => { r.stats[0].missingEndMs = 300; },
    r => { r.stats[0].durationMs -= 240; },
    r => { r.wire.events.pop(); },
    r => { r.wire.refs.length = 0; },
    r => { r.finals.clear(); },
    r => { r.delivery.get('a').reason = 'clear'; },
  ]) {
    const r = sample();
    edit(r);
    assert.equal(reviewReplay(assess(r), [question]).pass, false);
  }
});

test('route, clock, provider and alignment failures invalidate even a plausible answer', () => {
  for (const edit of [
    r => { r.wire.ended += 400; },
    r => { r.wire.clock.splice(50, 20); },
    r => { r.wire.clock = []; },
    r => { r.receivedMs = 10500; },
    r => { r.wire.events.push({ms: 9900, type: 'close'}); },
    r => { r.wire.events.shift(); },
    r => { r.streams++; },
    r => { r.errors.push('unhandled-fixture'); },
    r => { r.input.length = 0; },
    r => { r.input.push([12000, 1900, .61]); },
    r => { r.input.push([12000, 2200, .99]); },
    r => { r.delivery.set('lost', {started: 5500, ms: 5600, bytes: 9600}); },
    r => { r.delivery.set('unpaired', {ms: 5600, bytes: 9600}); },
  ]) {
    const r = sample();
    edit(r);
    assert.equal(reviewReplay(assess(r), [question]).pass, false);
  }
});

test('silence needs uninterrupted capture through the end and no untracked output', () => {
  const silent = [{endMs: 0, byMs: 5000, silence: true, reviewed: true}];
  const e = assess(sample());
  for (const edit of [r => {r.activity.push([4200,4600]);}, r => {delete r.activity;},
    r => {r.capturedMs = 4999;}, r => {r.responses[0].state = 'missing';}]) {
    const copy = structuredClone(e);
    edit(copy);
    assert.equal(reviewReplay(copy, silent).pass, false);
  }
});

test('background-only evidence must exclude silent tool execution, including future tools', () => {
  const e = assess(sample());
  const check = events => reviewReplay({...e, events}, [
    {endMs:100, byMs:5000, silence:true, reviewed:true}
  ]);
  const call = {type:'tool.call', name:'future-tool', at:100};
  assert.equal(check([call]).results[0].outcome, 'unexpected-action');
  assert.equal(check([{...call,name:'end_call'}]).pass, false);
  assert.equal(check([{...call,at:99},{type:'tool.delivered',at:700},{...call,at:5000}]).pass, true);
  assert.equal(check().results[0].outcome, 'unverified');
  assert.equal(check([{type:'tool.call'}]).pass, false);
  e.activity.push([401,502]);
  assert.equal(check([call]).results[0].outcome, 'unexpected-action-and-speech');
});

test('a matching phrase spoken by the wrong task never gets credit for the next question', () => {
  const {wire, epoch} = sample();
  const plan = {...question, fromMs:2500, needsResult:true};
  const run = at => {
    const report = traceReplayTools(assess(sample()), wire, epoch, [
      {type:'tool.call', at, callId:'private-key', name:'future-tool'},
      {type:'result.selected', at:5700, callId:'private-key', responseId:'a'},
      {type:'tool.delivered', at:5701, callId:'private-key', name:'future-tool'},
    ]);
    assert.equal(JSON.stringify(report).includes('private-key'), false);
    return report;
  };
  assert.deepEqual(run(3100).responses[0].invokedMs,[2100]);
  assert.equal(reviewReplay(run(3100), [plan]).results[0].outcome,'unrelated-result');
  assert.equal(reviewReplay(run(5000), [plan]).pass,true);
  assert.equal(reviewReplay(run(5000), [question]).results[0].outcome,'unknown-question-start');
  assert.equal(reviewReplay(assess(sample()), [plan]).results[0].outcome,'unverified-result');
  assert.deepEqual(run(500).issues,['tool-before-input']);
  const invalid = traceReplayTools(assess(sample()), wire, epoch,
    [{type:'result.selected', at:5700, callId:'unknown', responseId:'a'}]);
  assert.deepEqual(invalid.issues,['unmatched-tool-result']);
});

test('a new review cannot move the start of the question to absorb an earlier operation', () => {
  const id = {run:'call', source:'recording', context:'history'};
  const plan = {...question, fromMs:2500, needsResult:true};
  const report = {...assess(sample()), ...id, tailMs:3000, checks:[plan]};
  const review = edit => reviewRun(report, {...id, questions:[{...plan,...edit}]});
  assert.throws(() => review({fromMs:100}));
  assert.throws(() => review({needsResult:false}));
  assert.equal(review({}).pass,false);
  for (const edit of [{fromMs:undefined},{fromMs:-1},{fromMs:4900},{needsResult:'true'},{silence:true}])
    assert.throws(() => preflight([{...plan,...edit}], 9000,3000));
});

test('an otherwise identical replay cannot inherit the last review', () => {
  const identity = {run: 'a', source: 'b', context: 'c'};
  const report = {...assess(sample()), ...identity, tailMs: 3000, checks: [question]};
  const review = {...identity, questions: [question]};
  assert.ok(reviewRun(report, review).pass);
  for (const key of Object.keys(identity)) {
    assert.throws(() => reviewRun(report, {...review, [key]: 'other'}));
    assert.throws(() => reviewRun({...report, [key]: ''}, {...review, [key]: ''}));
  }
  assert.equal(reviewRun(report, {...review, questions: [{...question, reviewed: 'false'}]}).pass, false);
});

test('even a relevant, fully heard answer cannot hide an unrelated silent tool', () => {
  const id = {run:'a', source:'b', context:'c'};
  const call = {type:'tool.call', name:'new_tool', at:4682};
  const report = {...assess(sample()), ...id, tailMs:3000, checks:[question], events:[call,call]};
  const audit = {...id, questions:[question]};
  const actions = [1,2].map(index => ({index, at:call.at, name:call.name, reviewed:true, intended:true}));
  assert(!reviewRun(report, audit).pass);
  assert(reviewRun(report, {...audit, actions}).pass);
  assert(!reviewRun(report, {...audit, actions:actions.slice(0,1)}).pass);
  assert(!reviewRun(report, {...audit, actions:[{...actions[0],intended:false},actions[1]]}).pass);
  assert.throws(() => reviewRun(report, {...audit, actions:[actions[1],actions[0]]}));
  assert.throws(() => reviewRun(report, {...audit, actions:[{...actions[0],at:4681}]}));
  assert.throws(() => reviewRun({...report,events:null}, audit));
});

function suiteSample() {
  const pairs = [];
  function pair(source, baseline = false, condition) {
    const id = {run:String(pairs.length+1), source, context:'history'};
    const silence = condition === 'background';
    const questions = silence ? [{endMs:0, byMs:11500, silence:true, reviewed:true}] : [question];
    const report = {...assess(sample()), ...id, model:'m', effort:'low', streams:1, input:sample().input,
      runtime:baseline ? 'production' : 'candidate', mode:baseline ? 'single' : 'room',
      tailMs:3000, checks:questions, fixtures:'f', toolDigest:'tools'};
    if (condition) report.control = {key:'pair',condition,atMs:0};
    if (silence) Object.assign(report, {responses:[],activity:[]});
    pairs.push({report, review:{...id, questions}});
    return inputKey(report);
  }
  const quiet = pair('quiet', true);
  pair('quiet');
  const plan = [
    {kind:'quiet',repeat:1,keys:[quiet]},
    {kind:'noisy',repeat:1,keys:[pair('noisy')]},
    {kind:'controls',repeat:1,keys:['clean','mixed','background'].map(c=>pair(c,false,c))},
  ];
  return {plan, pairs};
}

test('predeclared suite rejects missing calls, mixed deployments and changed baselines', () => {
  const {plan, pairs} = suiteSample();
  assert(reviewSuite(plan, pairs).pass);
  for (const edit of [
    (p,r) => {r.pop();},
    (p,r) => {p.splice(1,1);r.splice(2,1);},
    (p,r) => {p[1].repeat++;},
    (p,r) => {r[1].report.context='foreign';},
    (p,r) => {r[2].report.fixtures='outdated';},
    (p,r) => {r[0].report.mode='room';},
    (p,r) => {r[3].report.runtime='stale';},
    (p,r) => {r[1].report.streams=2;},
    (p,r) => {r[1].report.input=[];},
    (p,r) => {r[0].report.toolDigest='other';},
    (p,r) => {r[0].report.effort='high';},
    (p,r) => {r[2].report.run=r[2].review.run=r[1].report.run;},
    (p,r) => {r[2].report.source=r[2].review.source='quiet';p[1].keys=p[0].keys;},
    (p,r) => {r[0].report.checks=[{...question,byMs:7601}];},
    (p,r) => {r.push(r[1]);},
    (p,r) => {r.reverse();},
  ]) {
    const data = structuredClone({plan,pairs});
    edit(data.plan,data.pairs);
    assert.throws(() => reviewSuite(data.plan,data.pairs));
  }
  for (const edit of [
    r => {r[2].report.issues.push('early-close');},
    r => {r[4].report.responses[0].state='cut';},
    r => {r[5].report.events.push({type:'tool.call',name:'future',at:340});},
    r => {r[3].review.questions=[{...question,relevant:false}];},
  ]) {
    const data = structuredClone(pairs);
    edit(data);
    assert(!reviewSuite(plan, data).pass);
  }
});

function speakerSuiteSample() {
  const {plan, pairs} = suiteSample();
  for (const {report, review} of pairs.slice(0,2)) {
    report.events = [{type:'user',at:4650,text:'private input'}];
    review.questions = [{...question,recognition:'full',submission:1,fragmented:false}];
  }
  return {plan,pairs};
}

test('a timely right answer cannot hide a lost, incomplete or newly fragmented quiet question', () => {
  const {plan, pairs} = speakerSuiteSample();
  const inspect = () => reviewSuite(plan,pairs,{quietReception:true});
  assert(inspect().pass);
  const check = () => inspect().results[0].rounds[0].reception;
  assert.deepEqual(check(), [{question:1,pass:true,
    reference:{recognition:'full',submissionMs:450,fragmented:false},
    trial:{recognition:'full',submissionMs:450,fragmented:false}}]);
  assert(!JSON.stringify(check()).includes('private input'));
  const q = pairs[1].review.questions[0];
  q.fragmented = true;
  assert(!inspect().pass);
  assert(reviewSuite(plan,pairs).pass); // the original playback check is independent
  pairs[0].review.questions[0].fragmented = true;
  assert(inspect().pass);
  q.recognition = 'partial';
  assert(!inspect().pass);
  Object.assign(q,{recognition:'missing',submission:null,fragmented:null});
  assert(!inspect().pass);
  assert.equal(check()[0].trial.submissionMs,null);
  Object.assign(q,{recognition:'full',submission:2,fragmented:false});
  assert.throws(inspect);
  q.submission = 1;
  delete q.fragmented;
  assert.throws(inspect);
  assert.throws(() => {
    const unreviewed = suiteSample();
    reviewSuite(unreviewed.plan,unreviewed.pairs,{quietReception:true});
  });
});

test('quiet reception is evaluated in every planned pair alongside playout and all other checks', () => {
  const {plan,pairs} = speakerSuiteSample();
  const extra = structuredClone(pairs.slice(0,2));
  for (const x of extra) x.report.run = x.review.run = 'extra' + x.report.run;
  pairs.splice(2,0,...extra);
  plan[0].repeat++;
  const inspect = () => reviewSuite(plan,pairs,{quietReception:true});
  assert(inspect().pass);
  pairs[3].review.questions[0].recognition = 'partial';
  assert(!inspect().pass);
  assert(inspect().results[0].timing[0].pass);
  pairs[3].review.questions[0].recognition = 'full';
  pairs[3].report.responses[0].headMs += 100;
  assert(!inspect().pass);
  pairs[3].report.responses[0].headMs -= 100;
  pairs.at(-1).report.events.push({type:'tool.call',name:'future',at:340});
  assert(!inspect().pass);
});

function inCallSample() {
  const {plan,pairs} = speakerSuiteSample();
  const {report,review} = pairs[2];
  const earlier = {endMs:700,byMs:3700};
  report.checks = [earlier, question];
  report.events = [{type:'user',at:900},{type:'user',at:4400}];
  report.responses.push({...report.responses[0],id:2,headMs:1200,tailMs:2400});
  review.questions = [
    {...earlier,reviewed:true,recognition:'full',submission:1,reply:2,relevant:true},
    {...question,recognition:'full',submission:2,fragmented:false}
  ];
  const baseline = structuredClone(pairs[2]);
  Object.assign(baseline.report,{run:'whole baseline',runtime:'production',mode:'single'});
  baseline.review.run = baseline.report.run;
  // The old build cannot answer the first, noisy question.
  baseline.review.questions[0].relevant = false;
  pairs.splice(2,0,baseline);
  Object.assign(plan[1],{keys:[inputKey(report)],inCallQuiet:[2]});
  return {plan,pairs};
}

test('a quiet follow-up in a noisy call retains the full history and its own speed check', () => {
  const {plan,pairs} = inCallSample();
  const inspect = () => reviewSuite(plan,pairs,{quietReception:true});
  const group = inspect().results[1];
  assert(group.pass);
  assert.equal(group.rounds[0].reference.results[0].outcome,'wrong-answer');
  assert.deepEqual(group.rounds[0].reception.map(x => x.question),[2]);
  assert.deepEqual(group.timing,[{question:2,referenceMs:1000,trialMs:1000,pass:true}]);
  pairs[3].report.responses[0].headMs += 50;
  assert(!inspect().pass);
  assert(inspect().results[0].pass,'standalone clip is unaffected');
  const again = structuredClone(pairs.slice(2,4));
  for (const x of again) x.report.run = x.review.run = 'second' + x.report.run;
  again[1].report.responses[0].headMs -= 100;
  pairs.splice(4,0,...again);
  plan[1].repeat++;
  assert(inspect().pass);
  for (const edit of [
    p => {p[2].report.issues.push('microphone-alignment');},
    p => {p[2].review.questions[1].relevant = false;},
    p => {p[3].review.questions[1].fragmented = true;},
    p => {p[5].review.questions[1].recognition = 'partial';},
    p => {p[5].report.responses[0].state = 'cut';},
    p => {p[3].review.questions[0].relevant = false;},
    p => {p[3].report.events.push({type:'tool.call',name:'future',at:915});}
  ]) {
    const copy = structuredClone(pairs);
    edit(copy);
    assert(!reviewSuite(plan,copy,{quietReception:true}).pass);
  }
});

test('the standalone quiet case and in-call comparison cannot be swapped or silently skipped', () => {
  const {plan,pairs} = inCallSample();
  assert.throws(() => reviewSuite(plan,pairs));
  for (const edit of [
    (p,r) => {r.splice(2,1);},
    (p,r) => {r[2].report.context='different';},
    (p,r) => {r[2].report.runtime='other release';},
    (p,r) => {delete r[2].review.questions[1].fragmented;},
    (p,r) => {r[3].review.questions[1].reply=2;},
    p => {p[0].inCallQuiet=[1];},
    p => {p[2].inCallQuiet=[1];},
    p => {p[1].inCallQuiet=[2,2];},
    p => {p[1].inCallQuiet=[3];},
    p => {p[1].inCallQuiet=[];},
    p => {p[1].inCallQuiet=[0];},
    p => {p[1].inCallQuiet='2';}
  ]) {
    const copy = structuredClone({plan,pairs});
    edit(copy.plan,copy.pairs);
    assert.throws(() => reviewSuite(copy.plan,copy.pairs,{quietReception:true}));
  }
});

test('quiet timing compares matched questions without dropping a failed repetition', () => {
  const {plan,pairs} = suiteSample();
  pairs[1].report.responses[0].headMs += 100;
  let result = reviewSuite(plan, pairs);
  assert(!result.pass);
  assert.deepEqual(result.results[0].timing, [{question:1,referenceMs:1000, trialMs:1100, pass:false}]);
  plan[0].repeat++;
  const more = structuredClone(pairs.slice(0,2));
  for (const x of more) x.report.run=x.review.run='extra'+x.report.run;
  more[1].report.responses[0].headMs -= 200;
  pairs.splice(2,0,...more);
  result = reviewSuite(plan,pairs);
  assert(result.pass);
  assert.equal(result.results[0].timing[0].trialMs,1000);
  pairs[1].report.responses[0].state='missing';
  result = reviewSuite(plan,pairs);
  assert(!result.pass);
  assert.equal(result.results[0].timing[0].trialMs,null);
});

test('suite CLI distinguishes failed evidence from a missing run without exporting the private review', async t => {
  const dir = await mkdtemp(join(tmpdir(),'ultra-suite-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const {plan,pairs} = speakerSuiteSample();
  const cli = fileURLToPath(new URL('../scripts/candidate/ultra-h5-review.mjs',import.meta.url));
  const files = [plan, ...pairs.flatMap(x=>[x.report,x.review])];
  const names = files.map((_,i)=>String(i));
  const run = (mode='--suite') => spawnSync(process.execPath,[cli,mode,...names],{cwd:dir,env:{},encoding:'utf8'});
  pairs[1].report.responses[0].text='private-response';
  await Promise.all(files.map((data,i)=>writeFile(join(dir,names[i]),JSON.stringify(data))));
  const ok=run();
  assert.equal(ok.status,0,ok.stderr);
  assert.equal(ok.stdout.includes('private-response'),false);
  const speech = run('--speaker-suite');
  assert.equal(speech.status,0,speech.stderr);
  assert(!speech.stdout.includes('private'));
  const review = pairs[1].review;
  review.questions[0].fragmented = true;
  await writeFile(join(dir,names[4]),JSON.stringify(review));
  assert.equal(run('--speaker-suite').status,1);
  assert.equal(run().status,0);
  delete review.questions[0].fragmented;
  await writeFile(join(dir,names[4]),JSON.stringify(review));
  assert.equal(run('--speaker-suite').status,2);
  pairs[1].report.responses[0].state='cut';
  await writeFile(join(dir,names[3]),JSON.stringify(pairs[1].report));
  assert.equal(run().status,1);
  names.pop(); names.pop();
  assert.equal(run().status,2);
});

test('an on-time answer cannot hide extra speech, a second answer or a bystander interruption', () => {
  const identity = {run: 'a', source: 'b', context: 'c'};
  const report = {...assess(sample()), ...identity, tailMs: 3000, checks: [question]};
  const extra = {...report.responses[0], id: 2};
  report.responses.push(extra);
  const check = other => reviewRun(report, {...identity, questions: [question], other});
  const ack = {id:2, reviewed:true, kind:'acknowledgment'};
  assert(!check().pass);
  assert(!check([{...ack, reviewed:false}]).pass);
  assert(!check([{...ack, kind:'wrong-speaker'}]).pass);
  assert.throws(() => check([ack,ack]));
  assert.throws(() => check([{...ack,id:1}]));
  assert(check([ack]).pass);
  extra.state = 'cut';
  assert(!check([ack]).pass);
  assert(check([{...ack,kind:'expected-interruption'}]).pass);
  extra.state = 'missing';
  assert(!check([{...ack,kind:'expected-interruption'}]).pass);
});

test('a failing question cannot be omitted, reassigned to silence, or given extra time', () => {
  const second = {endMs: 8200, byMs: 11500, silence: true};
  const checks = [question, second];
  const id = {run: 'r', source: 's', context: 'c'};
  const report = {...assess(sample()), ...id, tailMs: 3000, checks};
  const review = questions => reviewRun(report, {...id, questions});
  assert.throws(() => review([question]));
  assert.throws(() => review([question, {...second, byMs: 12000}]));
  assert.throws(() => review([question, {...second, silence: false}]));
  assert.equal(review(checks).pass, false);
  for (const bad of [undefined, [], [second, question], [question, question],
    [{...second, endMs: -1}], [{...second, byMs: 12001}], [{...second, silence: 'yes'}]]) {
    assert.throws(() => preflight(bad, 9000, 3000));
  }
});

test('no fixture can turn recognized speech into an external action', async () => {
  let blocked = 0;
  const {gateway} = isolatedTools({web_search: {output: {results: []}}, exec: {output: 'unsafe'},
    background: {output: 'fixture'}}, () => blocked++);
  assert.deepEqual((await gateway.request('tools.invoke', {name: 'web_search'})).output, {results: []});
  for (const name of ['exec', 'process', 'toString', 'memory_search'])
    await assert.rejects(gateway.request('tools.invoke', {name}), /No fixture/);
  await assert.rejects(gateway.request('chat.send'), /No fixture/);
  const first = await gateway.request('voice.product.task.start');
  const second = await gateway.request('voice.product.task.start');
  await gateway.request('voice.product.task.cancel', first);
  assert.equal((await gateway.request('voice.product.task.read', first)).status, 'cancelled');
  assert.equal((await gateway.request('voice.product.task.read', second)).text, 'fixture');
  assert.equal(blocked, 5);
});

test('controlled microphone mixtures leave the prefix intact and never use the previous V track', async t => {
  const root = await mkdtemp(join(tmpdir(), 'voice-test-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  async function create(name, vals) {
    const chunks = [Buffer.from('VREC01\r\n')];
    for (const [i, value] of vals.entries()) {
      for (const [kind, level] of [[1, 20000], [0, value]]) {
        const frame = Buffer.alloc(9 + 32);
        frame[0] = kind;
        frame.writeUInt32LE(i, 1);
        frame.writeUInt32LE(32, 5);
        for (let j = 9; j < frame.length; j += 2) frame.writeInt16LE(level, j);
        chunks.push(frame);
      }
    }
    const path = join(root, name);
    await writeFile(path, Buffer.concat(chunks));
    return path;
  }
  const a = await create('a', [10, 30, 44, -70, 32767]);
  const b = await create('b', [42, -10, 25]);
  const plan = {take:a, fromMs:1, untilMs:4};
  const control = {take:b, fromMs:1, atMs:1, condition:'mixed'};
  const plain = await prepareInput(plan);
  const keys = new Set();
  for (const [condition, values] of [['clean',[30,44,-70]], ['mixed',[30,34,-45]], ['background',[30,-10,25]]]) {
    const combo = await prepareInput({...plan, control:{...control,condition}});
    assert.equal(combo.source.length, 96);
    values.forEach((value,i) => assert.equal(combo.source.readInt16LE(i*32), value));
    if (condition === 'clean') assert.deepEqual(combo.source, plain.source);
    keys.add(combo.control.key);
  }
  assert.equal(keys.size,1);
  const file=join(root,'plan.json');
  const cli=fileURLToPath(new URL('../scripts/candidate/ultra-h5-replay.mjs',import.meta.url));
  const describe=async (mode,delayMs)=>{
    await writeFile(file,JSON.stringify({...plan,mode,fixtures:{mock:{delayMs}},
      checks:[{endMs:1,byMs:3}],history:[]}));
    const r=spawnSync(process.execPath,[cli,file,'--describe'],{cwd:root,env:{},encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    const data=JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(data),['key']);
    return data.key;
  };
  assert.equal(await describe('single',10),await describe('room',10));
  assert.notEqual(await describe('single',10),await describe('single',11));
  const other = await prepareInput({...plan,control,fixtures:{test:1}});
  assert(!keys.has(other.control.key));
  for (const edit of [{fromMs:2}, {atMs:3}, {fromMs:-1}, {condition:'unknown'}])
    await assert.rejects(prepareInput({...plan, control:{...control, ...edit}}));
  await assert.rejects(prepareInput({...plan, untilMs:6}));
  await assert.rejects(prepareInput({...plan, fromMs:2, untilMs:5, control}), /clip/);
});

test('one mismatched, late, unanswered or noisy control blocks acceptance of the entire set', () => {
  const pairs = ['clean','mixed','background'].map((condition, i) => {
    const identity = {run:'r'+i, source:'s'+i, context:'c'};
    const questions = i < 2 ? [{...question}] : [{endMs:0, byMs:11500, silence:true, reviewed:true}];
    const report = {...assess(sample()), ...identity, tailMs:3000, model:'m', mode:'room', runtime:'build',
      checks:questions, toolDigest:'tools', control:{key:'same',condition,atMs:0}};
    if (i === 2) Object.assign(report,{responses:[],activity:[]});
    return {report, review:{...identity,questions}};
  });
  assert(reviewControls(pairs).pass);
  assert.throws(() => reviewControls(pairs.slice(0, 2)));
  for (const edit of [
    p => {p[2].report.control.key = 'other';},
    p => {p[1].report.control.atMs++;},
    p => {p[1].report.checks[0].byMs++;},
    p => {p[1].report.model = 'other';},
    p => {p[1].report.runtime = 'other';},
    p => {for (const x of p) delete x.report.runtime;},
    p => {p[2].report.checks[0].byMs = 8999;},
    p => {p[2].report.toolDigest = 'other';},
    p => {p[1].report.source = p[0].report.source;},
    p => {p[2].report.context = 'different';},
    p => {p[2].report.run = p[1].report.run;},
  ]) {
    const copy = structuredClone(pairs);
    edit(copy);
    assert.throws(() => reviewControls(copy));
  }
  for (const edit of [
    p => {p[0].report.responses[0].headMs = 8000;},
    p => {p[1].report.responses = [];},
    p => {p[2].report.activity = [[7000,7050]];},
    p => {p[2].report.capturedMs = 10900;},
  ]) {
    const copy = structuredClone(pairs);
    edit(copy);
    assert.equal(reviewControls(copy).pass, false);
  }
});
