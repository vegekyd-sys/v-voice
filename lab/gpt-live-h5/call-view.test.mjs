import test from 'node:test';
import assert from 'node:assert/strict';
import {callCaption, conversationItems, createCallView, phonePresentation, messageDisplay, resolveStatus, roomSpeaker, speakerDisplay, splitTurns, TRANSIENT_MS, voiceChoice, VOICE_SLOTS, workLine} from './call-view.mjs';
import {createAvatarTasks} from './avatar-state.mjs';

const connected = (patch = {}) => {
  const view = createCallView();
  view.set({call: 'connected', voice: 'listening', ...patch});
  return view;
};
const task = (patch = {}) => ({callId: 'c1', activity: 'web', stage: null, step: 0, startedAt: 0, ...patch});

test('one ephemeral work line follows concurrent runs and never invents tasks, speech or completion',()=>{
  const tasks=createAvatarTasks(), view=connected();
  const step=(callId,stage)=>{
    tasks.consume({type:'work.activity',callId,stage},100);
    view.set({work:tasks.work,tasks:tasks.list()});
  };
  step('a','guide');
  assert.equal(workLine(view.get(),200).text,'在看使用说明');
  step('a','video'); step('b','page');
  assert.equal(workLine(view.get(),10500).text,'视频正在生成');
  assert.equal(workLine(view.get(),10500).canTalk,true);
  assert.equal(tasks.size,0);
  step('b','end');
  tasks.consume({type:'tool.call',callId:'native',activity:'web'});
  step('a','end');
  assert.equal(workLine(view.get()).text,'在网上查资料');
  assert.equal(tasks.completion,null);
  tasks.reset(); step('bad','raw secret');
  assert.equal(workLine(view.get()),null);
  assert.deepEqual(view.get().transcript,{current:[],history:[]});
  step('c','run'); view.set({call:'ending'});
  assert.equal(workLine(view.get()),null);
});

test('direct media work keeps its actual stage and never presents itself as a backend task',()=>{
 const tasks=createAvatarTasks();
 const call={type:'tool.call',callId:'media',name:'exec',activity:'background',execution:'foreground',stage:'生成图片'};
 tasks.consume(call,1000);
 tasks.clear();tasks.consume(call,3000);
 const view=connected({tasks:tasks.list(5000)}),status=resolveStatus(view.get(),5000);
 assert.equal(status.text,'生成图片中');assert.equal(status.time,'0:04');assert(!status.full.includes('后台'));assert.equal(status.hint,undefined,'a foreground job ends with the call');
 assert.equal(view.get().tasks[0].execution,'foreground');
 tasks.consume({type:'tool.result',callId:'media'});assert.equal(tasks.size,0);
});

test('status line is one short phrase, picked by priority, never stacked', () => {
  const view = connected({tasks: [task({stage: '上网搜索', startedAt: 0})]});
  assert.deepEqual(['task', '上网搜索中', '0:42'], [resolveStatus(view.get(), 42_000).key, resolveStatus(view.get(), 42_000).text, resolveStatus(view.get(), 42_000).time]);
  view.speakerEvent({type: 'speaker.recovery', reason: 'mixed-speakers'}, 50_000);
  assert.equal(resolveStatus(view.get(), 51_000).text, '声音重叠，请轮流说');
  assert.equal(resolveStatus(view.get(), 50_000 + TRANSIENT_MS + 1).key, 'task', 'a short notice expires back to the task');
  view.message('正在恢复语音连接…', 'info', 60_000);
  assert.equal(resolveStatus(view.get(), 61_000).key, 'warn');
  view.speakerEvent({type: 'speaker.error', fatal: true, message: '识人语音通道暂时断开，请重新拨号。'}, 62_000);
  const fatal = resolveStatus(view.get(), 63_000);
  assert.deepEqual([fatal.key, fatal.text, fatal.action], ['error', '识别断开', 'redial']);
  assert.match(fatal.full, /重新拨号/u, 'the full sentence stays available to screen readers');
});

test('every status phrase stays short enough for a 320px line', () => {
  const view = connected({tasks: [task({stage: '安排子任务'}), task({callId: 'c2'})]});
  const texts = [
    resolveStatus(view.get(), 5_000).text,
    ...['声音播放被暂停了，点一下页面恢复声音。', '上一段语音还没确认结束。若仍无声音，请结束通话后重新开始。', '正在恢复语音连接…', '语音尚未确认播完，可以点按钮结束通话。', '补充内容已发送。', '条件已交给原任务，等待后台应用。']
      .map(text => messageDisplay(text, /已发送|已交给/u.test(text) ? 'success' : 'info').text),
    messageDisplay('语音服务报告错误，请结束通话后重试。', 'error').text,
    ...['speaker.recovery', 'speaker.asr-reconnecting', 'speaker.asr-recovered', 'speaker.end-accepted'].map(type => speakerDisplay({type}).text),
  ];
  for (const text of texts) assert.ok([...text].length <= 9, text);
});

test('V state: dialing, speaking, thinking, listen-only aside and who is talking', () => {
  const view = createCallView();
  view.set({call: 'dialing'});
  assert.equal(resolveStatus(view.get(), 0).text, '正在连接');
  view.set({call: 'connected', voice: 'listening'});
  view.speakerEvent({type: 'speaker.utterance', participants: [{id: 'speaker:1', label: 'Speaker A', name: 'Tianyi'}], turn: {speakerId: '1', text: '帮我查', startMs: 0, endMs: 1}}, 1_000);
  const hearing = resolveStatus(view.get(), 1_000);
  assert.deepEqual([hearing.text, hearing.who.label, hearing.who.tone], ['在听', 'Tianyi', 0]);
  view.speakerEvent({type: 'speaker.decision', shouldRespond: true, participants: [], addresseeIds: []}, 2_000);
  assert.equal(resolveStatus(view.get(), 2_500).text, '在想…');
  view.voice('speaking');
  assert.equal(resolveStatus(view.get(), 3_000).text, '在说');
  view.voice('listening');
  view.speakerEvent({type: 'speaker.decision', shouldRespond: false, participants: [], addresseeIds: []}, 4_000);
  assert.equal(resolveStatus(view.get(), 4_000).text, '只听不答');
  view.voice('speaking');
  assert.equal(view.get().speaker.listenOnly, false, 'V answering ends the aside');
});

test('idle has no status line; an idle error becomes a home note', () => {
  const view = createCallView();
  assert.equal(resolveStatus(view.get(), 0), null);
  view.message('请允许麦克风访问后重试。', 'error');
  assert.equal(view.get().homeNote, '请允许麦克风访问后重试。');
  view.message('拨号后，直接说话。');
  assert.equal(view.get().homeNote, null);
});

test('a failed request inside a call is a notice, not a redial prompt', () => {
  const view = connected();
  view.message('steer failed', 'problem');
  const status = resolveStatus(view.get(), Date.now());
  assert.equal(status.key, 'notice');
  assert.equal(status.action, undefined);
});

test('the current turn starts at the latest caller words; earlier turns are quiet', () => {
  const row = (key, role) => ({key, role, text: key, complete: true});
  const turns = splitTurns({history: [row('u1', 'user'), row('v1', 'assistant'), row('u2', 'user'), row('u3', 'user'), row('v2', 'assistant')], current: [row('v3', 'assistant')]});
  assert.deepEqual(turns.earlier.map(r => r.key), ['u1', 'v1']);
  assert.deepEqual(turns.now.map(r => r.key), ['u2', 'u3', 'v2', 'v3']);
  assert.deepEqual(splitTurns({history: [row('g', 'assistant')], current: []}).now.map(r => r.key), ['g']);
  assert.deepEqual(splitTurns({history: [], current: []}), {earlier: [], now: []});
});

test('side talk V did not take up stays inside V\'s turn instead of starting a new one', () => {
  const row = (key, role, extra = {}) => ({key, role, text: key, complete: true, ...extra});
  const lesson = [row('v1', 'assistant'), row('u1', 'user'), row('v2', 'assistant'), row('aside', 'user', {notForV: true}), row('v3', 'assistant')];
  assert.deepEqual(splitTurns({history: lesson, current: []}).now.map(r => r.key), ['u1', 'v2', 'aside', 'v3']);
  // With only side talk so far, the latest caller line still starts the turn, as before.
  assert.deepEqual(splitTurns({history: [row('v1', 'assistant'), row('aside', 'user', {notForV: true}), row('v2', 'assistant')], current: []}).now.map(r => r.key), ['aside', 'v2']);
});

test('task progress keeps its start time across presentation recovery and counts real stages', () => {
  const tasks = createAvatarTasks();
  tasks.consume({type: 'tool.call', callId: 'a', name: 'delegate_to_v'}, 1_000);
  tasks.consume({type: 'tool.progress', callId: 'a', stage: '查记忆'}, 2_000);
  tasks.consume({type: 'tool.progress', callId: 'a', stage: '查记忆'}, 3_000);
  tasks.consume({type: 'tool.progress', callId: 'a', stage: '上网搜索'}, 4_000);
  tasks.clear();
  tasks.consume({type: 'tool.call', callId: 'a', name: 'delegate_to_v'}, 9_000);
  assert.deepEqual(tasks.list(10_000), [{callId: 'a', activity: 'background', startedAt: 1_000, stage: '上网搜索', step: 2}]);
  tasks.consume({type: 'tool.result', callId: 'a'});
  assert.deepEqual(tasks.list(), []);
  tasks.consume({type: 'tool.progress', callId: 'a', stage: '读网页'});
  assert.deepEqual(tasks.list(), [], 'progress for a finished task cannot resurrect it');
});

test('view notifies only on real changes', () => {
  const view = createCallView();
  let calls = 0;
  view.subscribe(() => calls++);
  view.set({badge: view.get().badge});
  view.set({badge: '通话中'});
  view.voice('idle');
  assert.equal(calls, 1);
});

test('completion must not reorder overlapping captions or hide the newest answer', () => {
  const user = {key:'u', role:'user', text:'问题', at:1, complete:false};
  const answer = {key:'a', role:'assistant', text:'答案', at:2, complete:true};
  assert.deepEqual(splitTurns({history:[answer],current:[user]}).now.map(r=>r.key), ['u','a']);
  assert.deepEqual(splitTurns({history:[{...user,complete:true},answer],current:[]}).now.map(r=>r.key), ['u','a']);
});

test('the voice shown and chosen is the selected model\'s own; a model without a choice has an empty list', () => {
  const doubao = [{id: 'xiaohe', label: '小何 · 甜美活泼'}, {id: 'taozi', label: '桃子 · 甜美'}], live = [{id: 'sol', label: 'Sol · 从容松弛'}, {id: 'maple', label: 'Maple · 活泼直率'}];
  const gemini = [{id:'Aoede',label:'Aoede'}, {id:'Sulafat',label:'Sulafat'}];
  const view = createCallView({geminiLive:{voices:gemini,voice:'Sulafat'}, doubao: {voices: doubao, voice: 'taozi'}, live11: {voices: live, voice: 'sol'}, grok: {voices: [{id: 'iris', label: 'Iris'}], voice: 'iris'}});
  assert.deepEqual(voiceChoice(view.get()), {model: 'seeduplex', voices: doubao, current: doubao[1]});
  view.set({model: 'gpt-live-11'});
  assert.deepEqual(voiceChoice(view.get()), {model: 'gpt-live-11', voices: live, current: live[0]});
  view.set({model:'gemini-4-live'});
  assert.deepEqual(voiceChoice(view.get()),{model:'gemini-4-live',voices:gemini,current:gemini[1]});
  // GPT Live One has one voice, and Grok keeps its own trial picker: nothing for Settings to list.
  for (const model of ['gpt-live', 'grok', null]) { view.set({model}); assert.deepEqual(voiceChoice(view.get()), {model, voices: [], current: null}); }
  assert.deepEqual(voiceChoice(createCallView().get()), {model: 'seeduplex', voices: [], current: null});
  assert.deepEqual(Object.values(VOICE_SLOTS).map(slot => slot.storage), ['v.geminiLive.voice', 'v.seedRealtime.voice', 'v.doubao.voice', 'v.gptLive11.voice', 'v.gptLive12.voice']);
});

test('a backend task tells the caller on the status line that hanging up does not stop it',()=>{
 const tasks=createAvatarTasks();
 tasks.consume({type:'tool.call',callId:'look',name:'web_search',activity:'web'},500);
 assert.equal(resolveStatus(connected({tasks:tasks.list(900)}).get(),900).hint,undefined,'a search ends with the call');
 tasks.consume({type:'tool.call',callId:'job',name:'delegate_to_v',activity:'background',afterCall:true},1000);
 const status=resolveStatus(connected({tasks:tasks.list(4000)}).get(),4000);
 assert.equal(status.key,'task');assert.equal(status.hint,'挂断也会继续');assert.match(status.full,/挂断电话也会继续/u);
});

test('a backend task whose result goes to the call\'s Feishu chat says it takes a while and where to look (Tianyi 12/08)',()=>{
 for(const [resultsIn,place] of [['group','飞书群里'],['direct','飞书私聊里']]){
  const tasks=createAvatarTasks();
  tasks.consume({type:'tool.call',callId:'job',name:'delegate_to_v',activity:'background',afterCall:true,resultsIn},1000);
  const status=resolveStatus(connected({tasks:tasks.list(4000)}).get(),4000);
  assert.equal(status.hint,`需要些时间 · 稍后在${place}看结果`);
  assert.match(status.full,new RegExp(`挂断电话也会继续，完成后结果发到${place}`,'u'));
 }
 // A place the page does not know is not shown.
 const tasks=createAvatarTasks();
 tasks.consume({type:'tool.call',callId:'job',name:'delegate_to_v',activity:'background',afterCall:true,resultsIn:'elsewhere'},1000);
 assert.equal(resolveStatus(connected({tasks:tasks.list(4000)}).get(),4000).hint,'挂断也会继续');
});

test('a long document and a created image or video keep independent sheets in either order',()=>{
  const work={serial:2, title:'折纸狐狸', blocks:[{t:'work',asset:'a1'}]};
  for(const board of [null,{serial:2,title:'准备中',blocks:[]},work]){
    const v=connected({board});
    v.boardEvent({action:'document',id:'draft',markdown:'# 分镜稿'},()=>{},100,()=>{});
    v.set({board:work});
    const report=v.get().boardApp.page;
    assert.notEqual(report.serial,work.serial);
    assert.equal(report.title,'分镜稿');
    assert.deepEqual(report.blocks,[]);
    assert.equal(v.get().board,work);
    v.set({board:{...work,serial:3,blocks:[{t:'work',asset:'a2'}]}});
    assert.equal(v.get().boardApp.page,report);
  }
});

test('live Markdown reuses the current sheet without executing markup or acknowledging hidden text',()=>{
  const page={serial:8,title:'眼镜',blocks:[]}, v=connected({board:page}), results=[];
  const receive=(action,id,markdown)=>v.boardEvent({action,id,markdown,html:'bad'},r=>results.push(r),100,
    (node,text)=>{node.text=text;});
  const markdown='# 分镜稿\n\n<script>no()</script>';
  receive('document','doc',markdown);
  const app=v.get().boardApp, node={};
  assert.equal(app.page,page);
  assert.equal(app.title,'分镜稿');
  assert.equal(app.html,undefined);
  app.renderDocument(node);
  assert.equal(node.text,markdown);
  assert.equal(results.length,0);
  receive('preparing','draft');
  receive('discard','draft');
  assert.equal(v.get().boardApp.renderDocument,app.renderDocument);
  receive('document','bad','   ');
  assert.equal(results.at(-1).shown,false);
  assert.equal(v.get().boardApp.serial,'doc');
  receive('document','revision','## 周二对照表\n\n本周比上周少一次');
  assert.equal(v.get().boardApp.title,'周二对照表');
  receive('document','untitled','第二版正文');
  assert.equal(v.get().boardApp.title,page.title);
  receive('open','next');
  assert.equal(v.get().boardApp.renderDocument,undefined);
  assert.deepEqual(page,{serial:8,title:'眼镜',blocks:[]});
});

test('an interactive drawing stays on its sheet and outside the recorded scene through edits and commands',()=>{
  const v=connected(), results=[];
  const receive=(action,id,extra)=>v.boardEvent({action,id,...extra},r=>results.push(r),100);
  v.set({board:{serial:0,title:'',blocks:[]}});
  receive('preparing','d');
  assert.equal(v.get().boardApp.page,null);
  assert.equal(v.get().boardApp.draft,'d');
  assert.equal(v.get().boardApp.html,undefined);
  const page={serial:1,title:'光',blocks:[{id:'a',t:'sticky',text:'重叠'}]};
  v.set({board:page});
  receive('open','a',{title:'三色光',html:'<button>红</button>',saved:true});
  const first=v.get().boardApp;
  assert.equal(first.page,page);
  receive('preparing','e');
  receive('discard','d');
  assert.equal(v.get().boardApp.draft,'e');
  receive('discard','e');
  assert.equal(v.get().boardApp.serial,'a');
  v.set({board:{serial:2,title:'下一页',blocks:[]}});
  receive('click','b',{button:'红'});
  assert.equal(v.get().boardApp.page,page);
  assert.equal(v.get().boardApp.serial,'a');
  assert.equal(v.get().boardApp.until,3600);
  receive('open','new-caption',{title:first.title,html:first.html,note:'再试一次',saved:true});
  assert.equal(v.get().boardApp.id,'new-caption');
  assert.equal(v.get().boardApp.serial,'a');
  assert.equal(v.get().boardApp.page,page);
  assert.equal(v.get().boardApp.note,'再试一次');
  assert.equal(v.get().boardApp.button,undefined);
  receive('preparing','edit',{reading:true});
  v.set({board:{serial:3,title:'插问',blocks:[]}});
  receive('open','edited',{title:first.title,html:'<button>绿</button>',saved:true});
  assert.equal(v.get().boardApp.page,page);
  assert.equal(v.get().boardApp.serial,'edited');
  assert.equal(v.get().board.title,'插问');
  receive('discard','edit');
  assert.equal(v.get().boardApp.serial,'edited');
  receive('open','replacement',{title:first.title,html:'<button>蓝</button>',saved:true});
  assert.equal(v.get().boardApp.serial,'replacement');
  assert.equal(v.get().boardApp.page.serial,3);
  assert.deepEqual(Object.keys(page),['serial','title','blocks']);
  receive('close','c');
  receive('inspect','f');
  assert.equal(v.get().boardApp,null);
  assert.deepEqual(results,[{shown:false,text:'closed'},{shown:false,error:'not-open'}]);
  receive('preparing','g');
  receive('discard','g');
  assert.equal(v.get().boardApp,null);
});

test('a reconsidered phrase leaves the missed list and count just once',()=>{
 const v=connected();
 v.listening({kind:'turn',reason:'voice',person:2,id:1,turnId:'b'},100);
 v.listening({kind:'turn',reason:'context',id:2,turnId:'c'},200);
 for(let i=0;i<2;i++)v.listening({kind:'used',turnId:'c'},250);
 assert.equal(v.get().listening.count,1);
 assert.deepEqual(v.get().listening.missed.map(r=>r.id),[1]);
});

test('Ultra reuses the who status while the active speaker is being transcribed, including while recording',()=>{
 const v=connected({callerCaption:'你好'});
 v.listening({kind:'room',reference:'matched',person:1});
 v.listening({kind:'lab',record:'recording'});
 v.listening({kind:'active',person:2});
 assert.deepEqual(resolveStatus(v.get()).who,{tone:1,label:'说话人 B'});
 v.listening({kind:'active'});
 assert.equal(resolveStatus(v.get()).who,undefined);
 v.listening({kind:'active',person:1});
 assert.equal(resolveStatus(v.get()).who.label,'你');
 assert.equal(v.get().listening.record,'recording');
});

test('listening details use the same caller label as live captions even while another person speaks',()=>{
  const v=connected();
  v.listening({kind:'room',reference:'waiting'});
  v.listening({kind:'participant',person:1});
  v.listening({kind:'room',reference:'matched',person:1});
  v.listening({kind:'active',person:2});
  const data=v.get().listening;
  assert.equal(roomSpeaker(data).label,'说话人 B');
  assert.equal(roomSpeaker(data,1).label,'你');
  assert.equal(roomSpeaker(data,null),null);
  assert.equal(roomSpeaker(data,11),null);
});

test('the iPhone summary remains one short action, independent of duration and poll count',()=>{
 const a=createAvatarTasks(), id='ph';
 a.consume({type:'tool.call',callId:id,name:'iphone_task',stage:'连接手机'},100);
 const current=()=>resolveStatus(connected({tasks:a.list()}).get(),84100);
 assert.equal(current().text,'正在连接手机');assert.equal(a.pose,'background');
 for(const step of [0,1,3,3,2]){
  a.consume({type:'tool.progress',callId:id,stage:'手机操作',step});
  const s=current();
  assert.equal(s.text,'正在操作手机');assert.equal(s.time,undefined);assert(s.phone);
  assert(!s.text.includes('Poki'));
 }
 assert.equal(a.list()[0].step,3);assert.equal(a.list()[0].startedAt,100);
 a.consume({type:'tool.progress',callId:id,stage:'等待本人确认',step:3});
 assert.equal(current().text,'请在手机上确认');
 const combined=connected({tasks:[...a.list(),task()]});
 assert.equal(resolveStatus(combined.get()).needsApproval,true);
 combined.message('声音播放被暂停了，点一下页面恢复声音。');
 assert.equal(resolveStatus(combined.get()).action,'resume');
 a.consume({type:'tool.progress',callId:id,stage:'手机操作',step:4});
 assert(!current().needsApproval);
 a.consume({type:'tool.result',callId:id,failed:true});
 assert.equal(a.size,0);assert.equal(a.completion.ok,false);
});
test('the older bound shell snapshot is compacted only for the exact known handoff shape',()=>{
 const before=task({activity:'background',stage:'手机：已交给手机上的 Poki（已做 3 步）',step:7});
 assert.equal(phonePresentation(before).step,3);
 assert.equal(phonePresentation({...before,stage:'手机：已交给手机执行（已做 12 步）'}).step,12);
 assert.equal(phonePresentation({...before,stage:'手机：有一步在等你在手机上确认，确认后才能继续'}).needsApproval,true);
 assert.equal(phonePresentation({...before,stage:'手机：有一步在等你在手机上确认，确认前 Poki 不会继续'}).needsApproval,true);
 assert.equal(resolveStatus(connected({tasks:[before]}).get(),84000).text,'正在操作手机');
 assert.equal(phonePresentation({...before,stage:'手机：调查使用趋势'}),null);
 assert.equal(phonePresentation({...before,stage:'手机：已交给手机上的 Poki（已做 3 步） other'}),null);
});

test('collapse only adjacent final side speech and restore used lines in place', () => {
  const side = key => ({key, role:'user', complete:true, listenOnly:true});
  const rows = [side('a'), {...side('b'), listenOnly:false, notForV:true}, side('c')];
  assert.deepEqual(conversationItems(rows), [rows]);
  const used = {...rows[1],notForV:false};
  assert.deepEqual(conversationItems([rows[0], used, rows[2]]), [[rows[0]], used, [rows[2]]]);
  for (const patch of [{skip:true}, {complete:false}, {role:'assistant'}]) {
    const keep = {...side('keep'), ...patch};
    assert.deepEqual(conversationItems([rows[0],keep,rows[2]]), [[rows[0]], keep, [rows[2]]]);
  }
});

test('short captions use the live participant, final speaker and the sentence under playback', () => {
  const row = {role:'user',text:'好呀',speaker:'说话人 B',listenOnly:true};
  const state = {listening:{room:true,active:2,primary:1}};
  assert.equal(callCaption({...state,callerCaption:'你好'},[],null).label,'说话人 B');
  assert.equal(callCaption({...state,callerCaption:'你好',listening:{room:true}},[],null).label,'听辨中');
  assert.equal(callCaption(state,[row],null).ambient,true);
  assert.equal(callCaption(state,[{...row,listenOnly:false}],null).ambient,false);
  const rows = [row,{role:'assistant',text:'甲。乙。'}];
  assert.equal(callCaption(state,rows,{who:'v',text:'甲。'},true).text,'甲。');
  assert.equal(callCaption(state,rows,null,true).label,'V');
  assert.equal(callCaption(state,rows,null).label,'说话人 B');
});

test('photos stay in capture order between the original line and a later reply, outside the transcript', () => {
  const photo = (key, after) => ({key, after, role:'user', photo:true, complete:true});
  const empty = {history:[], current:[]};
  assert.equal(splitTurns(empty, [photo('first')]).now[0].key, 'first');
  const history = [{key:'hello', role:'assistant', at:1}, {key:'reply', role:'assistant', at:2}];
  const photos = [photo('a','hello'), photo('b','hello')];
  const {earlier, now} = splitTurns({history, current:[]}, photos);
  assert.deepEqual(earlier.map(r=>r.key), ['hello']);
  assert.deepEqual(conversationItems(now).map(r=>r.key), ['a','b','reply']);
  assert.equal(history.length, 2);
});
