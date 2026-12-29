// Synthetic: a fake v-iphone service behind a fake Gateway answers iphone_control the way
// platform apps/v-iphone/README.md ("Voice 的接口") says. Tasks and answers are made up. This proves
// how Voice calls and follows the phone tool, not a real iPhone or the real Gateway.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createIphoneCaller, gatewayInvoke, iphoneAnswer} from '../lib/iphone/worker.mjs';
import {iphoneCall, IPHONE_TOOLS} from '../lib/iphone/tools.mjs';
import {iphoneFromEnv} from '../lib/iphone/from-env.mjs';
import {toolBriefs} from '../lab/realtime-direct-tools/capabilities.mjs';
import {VOICE_UPDATES} from '../lab/gpt-live-h5/changelog.mjs';

const working = (over = {}) => ({status: 'ok', taskId: 't-1', state: 'working', approvalWaiting: false, approvalId: null, steps: 0, ms: 100, text: '', ...over});

/** A fake Gateway whose iphone_control plays `script` (one answer per call; a function may throw). */
function fakeGateway(script) {
  const calls = [];
  return {calls, async request(method, params, options) {
    calls.push({method, params, options});
    const next = script.shift() ?? working();
    const answer = typeof next === 'function' ? next(params.args) : next;
    return answer?.ok === false ? answer : {ok: true, output: {content: [{type: 'text', text: 'made-up'}], details: {structuredContent: answer}}};
  }};
}

const quick = (over = {}) => createIphoneCaller({checkEveryMs: 1, ...over});
const invokeFor = gateway => gatewayInvoke({gateway, agentId: 'agent-fixture', sessionKey: 'agent:fixture:session'});

test('a missing or denied phone tool never retries under another name', async () => {
  for (const code of ['not_found', 'forbidden', 'requires_approval']) {
    const gateway = fakeGateway([{ok: false, error: {code}}]);
    const outcome = await quick().run({task: '仅测试'}, {invoke: invokeFor(gateway)});
    assert.equal(outcome.status, 'failed');
    assert.deepEqual(gateway.calls.map(c => c.params.name), ['iphone_control']);
  }
});

test('a task is handed over through tools.invoke with the call\'s own agent and session, holder voice, and polled until its result', async () => {
  const gateway = fakeGateway([{...working(), status: 'working', steps: 0}, working({steps: 1}), working({state: 'done', steps: 2, text: '示例音乐在放示例歌'})]);
  const records = [];
  const outcome = await quick({record: e => records.push(e)}).run({task: '在示例音乐里放一首示例歌'}, {invoke: invokeFor(gateway)});
  assert.deepEqual([outcome.status, outcome.result], ['done', '示例音乐在放示例歌']);
  assert.deepEqual(gateway.calls.map(c => [c.method, c.params.name, c.params.agentId, c.params.sessionKey]), Array(3).fill(['tools.invoke', 'iphone_control', 'agent-fixture', 'agent:fixture:session']));
  assert.deepEqual(gateway.calls.map(c => c.params.args), [
    {task: '在示例音乐里放一首示例歌', holder: 'voice', details: true},
    {check: true, taskId: 't-1', holder: 'voice', details: true},
    {check: true, taskId: 't-1', holder: 'voice', details: true}]);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'done');
  assert.equal(records[0].timing.checks, 2);
  assert.equal(records[0].timing.steps, 2);
  assert(!JSON.stringify(records).includes('示例'), 'the record holds no task and no answer');
});

test('only a change of state is a stage: an approval waiting on the phone, then settled; steps are a count within it', async () => {
  const gateway = fakeGateway([{...working(), status: 'working'}, working({steps: 1}), working({steps: 2}), working({steps: 2}),
    working({steps: 3, approvalWaiting: true, approvalId: 'a-1'}), working({steps: 3, approvalWaiting: true, approvalId: 'a-1'}),
    working({steps: 4}), working({state: 'done', steps: 4, text: '好了'})]);
  const stages = [];
  const records = [];
  const outcome = await quick({record: e => records.push(e)}).run({task: '给示例联系人写一句示例话'}, {invoke: invokeFor(gateway), onStage: (stage, options) => stages.push([stage, options.step])});
  assert.equal(outcome.status, 'done');
  assert.deepEqual(stages, [
    ['手机操作', 0], ['手机操作', 1], ['手机操作', 2], ['等待本人确认', 3], ['手机操作', 4]]);
  assert.equal(new Set(stages.map(([stage]) => stage)).size, 2);
  assert.equal(records[0].timing.approvals, 1);
  assert(records[0].timing.approvalWaitMs >= 0);
});

test('the public feed explains the standalone personal build and where to authorize it', () => {
  const note = VOICE_UPDATES.find(entry => entry.version === 'voice-iphone-control.20261229.1');
  assert.equal(note.status, 'released');
  assert.match(note.title, /只用 V Voice.*iPhone/u);
  const body = note.items.join(' ');
  for (const phrase of ['个人版', '手机操控', '无需另装', '本人', '控制这台 iPhone', '允许并保持连接', '解锁', '飞书', '停止并断开'])
    assert.ok(body.includes(phrase), phrase);
});

test('only the phone control name and the actual settings page are presented to callers', () => {
  const briefs = toolBriefs(new Set(['iphone_task']));
  assert.equal(briefs.length, 1);
  for (const text of [JSON.stringify(IPHONE_TOOLS), ...briefs]) {
    assert.match(text, /手机操控/u);
    assert.doesNotMatch(text, /poki/iu);
  }
});

test('busy and offline are said at once and nothing is polled, including with the old relay', async () => {
  for (const status of ['busy', 'offline']) {
    const gateway = fakeGateway([{status, taskId: null, state: status, approvalWaiting: false, approvalId: null, steps: 0, ms: 5, text: ''}]);
    const outcome = await quick().run({task: '打开示例音乐'}, {invoke: invokeFor(gateway)});
    assert.equal(outcome.status, status);
    if (status === 'offline') assert.match(outcome.message, /V Voice.*控制这台 iPhone/u);
    assert.doesNotMatch(outcome.message, /poki/iu);
    assert.equal(gateway.calls.length, 1);
  }
  const gateway = fakeGateway([{...working(), status: 'working'}, working({state: 'unavailable', text: '请打开 Poki 的 ask_poki 工具'})]);
  const outcome = await quick().run({task: '打开示例音乐'}, {invoke: invokeFor(gateway)});
  assert.equal(outcome.status, 'unavailable');
  assert.match(outcome.message, /V Voice.*控制这台 iPhone/u);
  assert.doesNotMatch(outcome.message, /poki/iu);
});

test('not done and failed carry Poki\'s reason; lost and still_working never read as success', async () => {
  for (const [state, text, status] of [['not_done', '示例原因', 'not_done'], ['failed', '', 'failed'], ['lost', '', 'lost'], ['still_working', '', 'still_working'], ['cancelled', '', 'cancelled']]) {
    const gateway = fakeGateway([{...working(), status: 'working'}, working({state, text})]);
    const outcome = await quick().run({task: '打开示例音乐'}, {invoke: invokeFor(gateway)});
    assert.equal(outcome.status, status, state);
    assert(outcome.message, state);
    if (text) assert.equal(outcome.message, text);
  }
});

test('a stalled Gateway is "not known yet": a failed check is skipped and the task followed on; a failed hand-off is unknown, never success', async () => {
  const stall = () => { throw Object.assign(Error('timeout'), {code: 'timeout'}); };
  const gateway = fakeGateway([{...working(), status: 'working'}, stall, stall, working({state: 'done', text: '好了'})]);
  const records = [];
  const outcome = await quick({record: e => records.push(e)}).run({task: '打开示例音乐'}, {invoke: invokeFor(gateway)});
  assert.equal(outcome.status, 'done');
  assert.equal(records[0].timing.checkErrors, 2);
  const lostHandOff = await quick().run({task: '打开示例音乐'}, {invoke: invokeFor(fakeGateway([stall]))});
  assert.equal(lostHandOff.status, 'unknown');
  const refused = await quick().run({task: '打开示例音乐'}, {invoke: invokeFor(fakeGateway([{ok: false, error: {code: 'forbidden'}}]))});
  assert.equal(refused.status, 'failed');
  assert.match(refused.message, /没有开始/u);
});

test('a task given up (the call ended, or cancelled) is cancelled on V so the phone is freed; one that runs too long is still working', async () => {
  const gateway = fakeGateway([{...working(), status: 'working'}]);
  const controller = new AbortController();
  const pending = createIphoneCaller({checkEveryMs: 60_000}).run({task: '打开示例音乐'}, {invoke: invokeFor(gateway), signal: controller.signal});
  await new Promise(resolve => setTimeout(resolve, 5));
  controller.abort();
  assert.equal((await pending).status, 'cancelled');
  assert.deepEqual(gateway.calls.at(-1).params.args, {cancel: true, taskId: 't-1', holder: 'voice', details: true});
  let clock = 0;
  const slow = await createIphoneCaller({checkEveryMs: 1, maxMs: 1000, now: () => (clock += 400)}).run({task: '打开示例音乐'}, {invoke: invokeFor(fakeGateway([{...working(), status: 'working'}]))});
  assert.equal(slow.status, 'still_working');
});

test('the answer is read from the structured content; a receipt without it is no answer', () => {
  assert.deepEqual(iphoneAnswer({ok: true, output: {details: {structuredContent: {status: 'ok', state: 'done'}}}}), {status: 'ok', state: 'done'});
  assert.throws(() => iphoneAnswer({ok: true, output: {content: []}}), {code: 'no_answer', message: '手机操控没有返回有效回执'});
  assert.throws(() => iphoneAnswer({ok: false}), {code: 'refused', message: '手机操控未获授权'});
});

test('the voice tool is one task line, checked; the phone is off unless VOICE_IPHONE_TOOL=1', () => {
  assert.deepEqual(IPHONE_TOOLS.map(tool => tool.name), ['iphone_task']);
  assert.deepEqual(iphoneCall('iphone_task', {task: ' 打开示例音乐 '}), {task: '打开示例音乐'});
  assert.throws(() => iphoneCall('iphone_task', {task: ''}), /手机任务/u);
  assert.throws(() => iphoneCall('iphone_open', {app: '示例'}), /未知/u);
  assert.equal(iphoneFromEnv({}), null);
  assert.throws(()=>iphoneFromEnv({VOICE_IPHONE_TOOL:'1'}),/explicit owner/);
  const key='agent:makaron:feishu:direct:ou_fixture';
  const client=iphoneFromEnv({VOICE_IPHONE_TOOL:'1',VOICE_IPHONE_OWNER_SESSION:key},{log:{}});
  assert.equal(typeof client.run,'function');
  assert(client.configured(key,'makaron'));
  assert(!client.configured(key+'2','makaron'));
  assert(!client.configured(key,'other'));
  assert.throws(()=>iphoneCall('iphone_task',{task:'打开计算器',holder:'voice'}));
});
test('a phone task cancelled before dispatch leaves the phone alone',async()=>{
 const gateway=fakeGateway([]);
 const r=await quick().run({task:'打开计算器'},{invoke:invokeFor(gateway),signal:AbortSignal.abort()});
 assert.equal(r.status,'cancelled');
 assert.deepEqual(gateway.calls,[]);
});
test('a hang-up after the phone accepts does not cancel or release it for a second caller',async()=>{
 const c=new AbortController(),gateway=fakeGateway([working({status:'working'})]);
 const task=quick().run({task:'播放播客'}, {invoke:invokeFor(gateway),signal:c.signal,callEnded:()=>true,onStage:()=>c.abort()});
 assert.equal((await task).status,'detached');
 assert.equal(gateway.calls.length,1);
 assert.equal(gateway.calls[0].params.args.task,'播放播客');
});

test('a versioned snapshot waits immediately for changes, advances the cursor and records terminal timing',async()=>{
 const gateway=fakeGateway([working({status:'working',revision:0}),working({revision:4,steps:1}),working({revision:5,state:'done',ms:128})]);
 const records=[];
 const result=await createIphoneCaller({record:e=>records.push(e)}).run({task:'打开测试相册'},{invoke:invokeFor(gateway),turnToInvokeMs:200});
 assert.equal(result.status,'done');
 assert.deepEqual(gateway.calls.slice(1).map(c=>c.params.args),[0,4].map(afterRevision=>({check:true,taskId:'t-1',afterRevision,waitMs:2000,holder:'voice',details:true})));
 assert.equal(records[0].timing.serviceMs,128);
 assert.equal(records[0].timing.turnToInvokeMs,200);
 assert(records[0].timing.lastPollGapMs<1000);
});

test('legacy or invalid revisions use paced plain checks, failed or early waits do not loop',async()=>{
 for(const revision of [undefined,-1,1.5,'2',Number.MAX_SAFE_INTEGER+1]){
  const gateway=fakeGateway([working({revision}),working({state:'done'})]);
  await quick().run({task:'打开测试相册'},{invoke:invokeFor(gateway)});
  assert(!('afterRevision' in gateway.calls[1].params.args));
 }
 for(const response of [()=>{throw Error('unsupported');},working({revision:1}),working({taskId:'someone-else',state:'done'})]){
  const gateway=fakeGateway([working({revision:1}),response,working({revision:3}),working({state:'done'})]);
  const result=await quick({checkEveryMs:20}).run({task:'打开测试相册'},{invoke:invokeFor(gateway)});
  assert(result.ms>=15);
  assert.deepEqual(gateway.calls.slice(1).map(c=>c.params.args.afterRevision),[1,undefined,3]);
 }
});

test('during a long wait, hang-up detaches and only explicit cancellation sends cancel',async()=>{
 for(const hangup of [false,true]){
  const c=new AbortController(),calls=[],wait=Promise.withResolvers();
  const pending=quick().run({task:'打开测试相册'},{signal:c.signal,callEnded:()=>hangup,invoke:async args=>{
    calls.push(args);
    if(args.check){c.abort();return wait.promise;}
    return working({revision:7});
  }});
  assert.equal((await pending).status,hangup?'detached':'cancelled');
  assert.equal(calls.filter(a=>a.cancel).length,hangup?0:1);
  wait.resolve(working({state:'done'}));
 }
});

test('no working stage on missing, refused, malformed, busy, offline or instant terminal receipts',async()=>{
 for(const answer of [null,{status:'busy'},{status:'offline'},{status:'working'},working({status:'refused'}),working({state:'done'})]){
  const stages=[];
  const outcome=await quick().run({task:'打开测试相册'},{invoke:async()=>answer,onStage:stage=>stages.push(stage)});
  assert.deepEqual(stages,[]);
  if(answer?.state!=='done')assert.notEqual(outcome.status,'done');
 }
});

test('phone choices are bounded, confidence checked and can never supply task arguments',async()=>{
 const {phoneJudge}=await import('../lib/iphone/turns.mjs');
 const input={request:'示例任务',last:null,signal:new AbortController().signal};
 assert.equal(phoneJudge({}),null);
 const judge=choose=>phoneJudge({choose,timeoutMs:10})(input);
 assert.equal(await judge(async()=>({name:'dispatch',confidence:0.4})),'clarify');
 assert.equal(await judge(async()=>({name:'dispatch',confidence:0.99,args:{task:'改变范围'}})),'dispatch');
 assert.equal(await judge(async()=>({name:'other',confidence:0.98})),'other');
 assert.equal(await judge(async()=>({name:'unknown'})),'unavailable');
 assert.equal(await judge(async()=>{throw Error('failed');}),'unavailable');
 assert.equal(await judge(()=>new Promise(()=>{})),'unavailable');
 assert.equal(await phoneJudge({complete:async()=>({name:'follow'})})(input),'follow');
});

test('a delayed floor verdict cannot activate an old, superseded or cancelled iPhone turn',async()=>{
 const {phoneTurns}=await import('../lib/iphone/turns.mjs');
 const held=[],requests=[];
 const turns=phoneTurns({admit:run=>held.push(run),job:()=>null,live:()=>true,
   judge:async({request})=>{requests.push(request);return 'other';},audit(){}});
 const callbacks=turns.bind({onTranscript(){}});
 callbacks.onTranscript('user','过期示例',true);
 callbacks.onTranscript('user','当前示例',true);
 held[0]();held[1]();
 callbacks.onTranscript('user','取消示例',true);
 turns.retire();held[2]();
 assert.deepEqual(requests,['当前示例']);
});

test('native, ambiguous and unavailable judgements cannot invent tasks or override normal dialogue',async()=>{
 const {phoneTurns}=await import('../lib/iphone/turns.mjs');
 const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 for(const verdict of ['native','clarify','other','unavailable',null]){
  const lines=[],audio=[],calls=[],repairs=[],interjections=[];
  const turns=phoneTurns({judge:async()=>verdict??new Promise(()=>{}),nativeGraceMs:1,outputWaitMs:10,
   live:()=>true,admit:fn=>fn(),job:()=>null,dispatch:t=>repairs.push(t),say:t=>interjections.push(t),
   handled(){},audit(){},refuse(){assert.fail('independent call was vetoed');}});
  const callbacks=turns.bind({onTranscript:(role,text)=>lines.push(text),onAudio:b=>audio.push(b),onToolCall:c=>calls.push(c)});
  callbacks.onTranscript('user','合成请求',true);
  callbacks.onTranscript('assistant','请问你指的是哪一项？',true);
  callbacks.onAudio('ordinary');
  await sleep(20);
  assert.deepEqual(lines,['合成请求','请问你指的是哪一项？']);
  assert.deepEqual(audio,['ordinary']);
  assert.deepEqual(interjections,[]);
  assert.deepEqual(repairs,[]);
  callbacks.onToolCall({callId:'native',name:'iphone_task',args:{task:'完整任务'}});
  assert.equal(calls.length,1);
  callbacks.onAudio('pending');
  assert.deepEqual(audio,['ordinary']);
  turns.retire();
 }
});

test('a native tool or cancellation before the repair deadline prevents concurrent or delayed submission',async()=>{
 const {phoneTurns}=await import('../lib/iphone/turns.mjs');
 for(const name of ['end_call','cancel_task','delegate_to_v','web_search','iphone_task']){
  const calls=[],repairs=[];
  const turns=phoneTurns({judge:async()=>'dispatch',nativeGraceMs:15,live:()=>true,admit:fn=>fn(),job:()=>null,
   dispatch:t=>repairs.push(t),handled(){},audit(){},refuse(){assert.fail('should not veto');}});
  const callbacks=turns.bind({onTranscript(){},onToolCall:c=>calls.push(c.name)});
  callbacks.onTranscript('user','模拟请求',true);
  await new Promise(resolve=>setImmediate(resolve));
  callbacks.onToolCall({callId:'native',name,args:{task:'模拟任务'}});
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.deepEqual(calls,[name]);
  assert.deepEqual(repairs,[]);
  turns.retire();
 }
});

test('a new call from the verified owner DM requires the same registered phone and chat',async()=>{
 const {registeredPhoneDm}=await import('../lib/iphone/from-env.mjs');
 const owner={agentId:'makaron',sessionKey:'agent:makaron:feishu:direct:ou_test',kind:'dm',nativeChatId:'oc_test',permissionProfile:'personal-tianyi'};
 const binding={...owner,permissionProfile:'feishu-current',actorPrincipal:{appId:'app',tenantKey:'tenant',openId:'ou_test'},legacyBindings:[owner],gateway:{}};
 assert.equal(registeredPhoneDm(binding),true);
 for(const diff of [{gateway:null},{legacyBindings:[]},{legacyBindings:[{...owner,disabled:true}]},{kind:'group'},{nativeChatId:'oc_other'},{agentId:'other'},{actorPrincipal:{...binding.actorPrincipal,openId:'ou_other'}},{actorPrincipal:null},{permissionProfile:'unidentified'}]){
  assert.equal(registeredPhoneDm({...binding,...diff}),false);
 }
});

test('the owner call selects one paired node tool before dispatch and pins that name across status and cancel', async () => {
  const ready = (name, fields={}) => ({connected:true, paired:true, nodePluginTools:[{name}], ...fields});
  const current = ready('iphone_control'), old = ready('iphone_ask_poki');
  const directory = nodes => ({async request(method, args) {
    assert.equal(method, 'node.list');
    assert.deepEqual(args, {});
    return {nodes};
  }});
  for (const node of [old, current]) {
    const nodes = [node, ready('v_map'), {...current,connected:false}];
    const gateway = fakeGateway([() => {nodes.push(node);return working({status:'working',revision:1});}, working({state:'done',text:'OK'})]);
    const client = iphoneFromEnv({VOICE_IPHONE_TOOL:'1',VOICE_IPHONE_OWNER_SESSION:'agent:makaron:feishu:direct:ou_fixture'}, {directory:directory(nodes),log:{}});
    const outcome = await client.run({task:'read'},{invoke:invokeFor(gateway)});
    assert.equal(outcome.status,'done');
    assert.deepEqual(gateway.calls.map(x=>x.params.name), Array(2).fill(node.nodePluginTools[0].name));
    const stop = new AbortController();
    const cancelling = fakeGateway([() => {stop.abort();return working({status:'working'});},working({state:'cancelled'})]);
    const result = await quick({directory:directory([node])}).run({task:'read'}, {invoke:invokeFor(cancelling),signal:stop.signal});
    assert.equal(result.status,'cancelled');
    assert.equal(cancelling.calls.at(-1).params.args.cancel,true);
    assert.deepEqual(cancelling.calls.map(x=>x.params.name), Array(2).fill(node.nodePluginTools[0].name));
  }
  for (const nodes of [[],[current,old],[current,current],[{...old,connected:false}],[{...old,paired:false}],
    [{...old,pendingRequestId:'changed'}],[ready('iphone_control_other')],undefined]) {
    const gateway = fakeGateway([]);
    const result = await quick({directory:directory(nodes)}).run({task:'read'}, {invoke:invokeFor(gateway)});
    assert.equal(result.status,'unavailable');
    assert.equal(gateway.calls.length,0);
  }
  const gateway = fakeGateway([]);
  const aborted = new AbortController();
  const stop = {async request(){aborted.abort();return {nodes:[current]};}};
  const result = await quick({directory:stop}).run({task:'read'}, {invoke:invokeFor(gateway),signal:aborted.signal});
  assert.equal(result.status,'cancelled');
  await assert.rejects(invokeFor(gateway)({task:'read'},'exec'), {code:'refused'});
  assert.equal(gateway.calls.length,0);
});
