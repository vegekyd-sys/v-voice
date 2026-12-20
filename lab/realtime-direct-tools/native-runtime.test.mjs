import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createNativeRuntime,DEFAULT_NATIVE_RUNTIME_POLICY,NATIVE_RUNTIME_OPERATIONS,documentPresentation,nativeFeatures} from './native-runtime.mjs';

test('new host interjections use the same audio primitives without native source vocabulary',()=>{
  const runtime=createNativeRuntime({voiceSessionId:'fixture',duplex:true,assisted:true});
  const pcm=Buffer.alloc(960).toString('base64');
  for(const source of ['injected-speech','tool-start','future-contextual-ack']){
    const f=runtime.project({type:'audio',audio:pcm,sampleRate:24000,sequence:1,source,responseId:'answer'});
    assert.equal(f.type,'native.runtime');assert.equal(f.effects[0].op,'audio.append');assert.equal(f.effects[0].localBargeIn,false);
    assert(!JSON.stringify(f).includes(source));
  }
  assert.deepEqual(runtime.project({type:'audio.clear',retiredResponseId:'answer'}).effects,[{op:'audio.clear',retiredResponseId:'answer'}]);
  assert.deepEqual(runtime.project({type:'input.speech.stopped',recognized:false}).effects,[{op:'playback.hold',complete:true,recognized:false}]);
  assert.deepEqual(runtime.project({type:'input.speech.ignored',preservedResponseId:'answer'}).effects,[{op:'playback.release',responseId:'answer'}]);
});
test('partial/final captions and a late speaker decision keep exact row ownership',()=>{
  const r=createNativeRuntime({voiceSessionId:'fixture',speakerRouted:true});
  const first=r.project({type:'transcript',role:'assistant',text:'第一',final:false}).effects[0].row;
  const final=r.project({type:'transcript',role:'assistant',text:'第一句话',final:true}).effects[0].row;
  assert.equal(final.id,first.id);assert.equal(final.text,'第一句话');
  assert.equal(r.project({type:'transcript',role:'user',text:'duplicate provider ASR',final:true}).effects.length,0);
  const utterance=(speakerId,startMs,type='speaker.utterance')=>({type,turn:{speakerId,startMs,endMs:startMs+100,text:'测试'},participants:[{id:'speaker:1',label:'Speaker A'},{id:'speaker:2',label:'Speaker B'}],shouldRespond:false});
  const a=r.project(utterance(1,0)).effects.find(e=>e.row)?.row;
  r.project(utterance(2,200));
  const late=r.project(utterance(1,0,'speaker.decision'));
  assert.equal(late.effects.find(e=>e.row?.id===a.id).row.listenOnly,true);
  assert(!late.effects.some(e=>e.op==='conversation.mode'||e.op==='surface.phase'));
  const invalid=r.project({...utterance(1,-1),turn:{speakerId:1,startMs:40,endMs:0,text:'invalid'}});
  assert.deepEqual(invalid.effects,[]);
});
test('notice wording, action and task titles come from the web-owned display policy',()=>{
  const r=createNativeRuntime({voiceSessionId:'fixture'});
  assert.deepEqual(r.project({type:'speaker.recovery',reason:'mixed-speakers'}).effects,[{op:'surface.notice',text:'声音重叠，请轮流说',kind:'notice',action:'',actionLabel:'',ttlMS:4000}]);
  const n=r.project({type:'speaker.error',fatal:true,message:'连接断开'}).effects[0];
  assert.equal(n.action,'redial');assert.equal(n.actionLabel,'重拨');
  assert.equal(r.project({type:'speaker.end-revoked'}).effects[0].text,'');
  assert.equal(r.project({type:'tool.call',callId:'search',activity:'web'}).effects[0].stage,'查询网页');
  assert.equal(r.project({type:'tool.progress',callId:'search'}).effects[0].stage,null,'missing progress preserves the current label');
});
test('service policy is snapshotted per call; changes need no binary and cannot mutate an active call',()=>{
  const policy=structuredClone(DEFAULT_NATIVE_RUNTIME_POLICY);
  const a=createNativeRuntime({voiceSessionId:'a',policy});
  policy.copy.connected='新一轮已就绪';policy.pause.onsetMS=220;policy.taskLabels.web='搜索新资料';
  const b=createNativeRuntime({voiceSessionId:'b',policy});
  assert.equal(a.descriptor.pause.onsetMS,140);assert.equal(b.descriptor.pause.onsetMS,220);
  assert.equal(b.descriptor.copy.connected,'新一轮已就绪');
  assert.equal(a.project({type:'tool.call',callId:'a',activity:'web'}).effects[0].stage,'查询网页');
  assert.equal(b.project({type:'tool.call',callId:'b',activity:'web'}).effects[0].stage,'搜索新资料');
  assert.equal(a.project({type:'provider.reconnecting'}).effects[0].text,DEFAULT_NATIVE_RUNTIME_POLICY.copy.recovering);
});
test('document metadata, auto-open, limits and duplicate results stay on the service',()=>{
  const r=createNativeRuntime({voiceSessionId:'fixture'}),body='# 测试报告\n实际结果';
  const f=r.project({type:'backend.result',callId:'report',text:body});
  assert.equal(f.effects[1].document.autoOpen,true);assert.equal(f.effects[0].row.documentId,'report');
  assert.equal(r.project({type:'backend.result',callId:'report',text:body}).effects.length,0);
  assert.equal(r.project({type:'backend.result',callId:'cancelled',text:body,cancelled:true}).effects.length,0);
  const preview=documentPresentation('id','https://private.test/SECRET\n'+'字'.repeat(70000));
  assert(!preview.preview.includes('SECRET'));assert.equal(Array.from(preview.text).length,60000);
  for(let i=0;i<200;i++)r.project({type:'transcript',role:'assistant',text:String(i),final:true});
  const after=r.project({type:'speaker.utterance',turn:{speakerId:1,startMs:0,endMs:20,text:'仍可说话'}});
  assert(after.effects.every(e=>NATIVE_RUNTIME_OPERATIONS.includes(e.op)));
});

test('the App is told the web page\'s rule for a stalled uplink: shed microphone frames, end only after a long stall', async () => {
  const {UPLOAD_BACKPRESSURE} = await import('../gpt-live-h5/upload-backpressure.mjs');
  const runtime = createNativeRuntime({voiceSessionId: 'upload-fixture', duplex: true, assisted: true});
  assert.deepEqual(runtime.descriptor.upload, UPLOAD_BACKPRESSURE);
  assert(UPLOAD_BACKPRESSURE.resumeBytes < UPLOAD_BACKPRESSURE.shedBytes && UPLOAD_BACKPRESSURE.stallMS >= 10_000);
});

test('a caller line the floor judge heard as not said to V becomes a listen-only row in the app',()=>{
  const runtime=createNativeRuntime({voiceSessionId:'fixture',duplex:true,assisted:true});
  const said=runtime.project({type:'transcript',role:'user',text:'可以啊。',final:true,turnId:'t1'}).effects.find(e=>e.op==='conversation.row').row;
  assert.equal(said.listenOnly,undefined);assert.equal('turnId' in said,false,'the service turn ID stays on the server');
  const effects=runtime.project({type:'input.speech.ignored',reason:'not-addressed',turnId:'t1',text:'可以啊。',preservedResponseId:'lesson'}).effects;
  assert.deepEqual(effects[0],{op:'playback.release',responseId:'lesson'});
  const row=effects.find(e=>e.op==='conversation.row').row;
  assert.equal(row.id,said.id);assert.equal(row.listenOnly,true);assert.equal(row.speakerId,'caller');assert.equal(row.speakerLabel,'');
  // A timed release or V's own echo carries no reason and marks nothing.
  runtime.project({type:'transcript',role:'user',text:'讲慢一点',final:true,turnId:'t2'});
  assert.equal(runtime.project({type:'input.speech.ignored',turnId:'t2',preservedResponseId:'lesson'}).effects.some(e=>e.op==='conversation.row'),false);
  // The judgement can arrive before the caller's final words; the row is marked when they come.
  assert.equal(runtime.project({type:'input.speech.ignored',reason:'not-addressed',turnId:'t3',text:'我也要'}).effects.some(e=>e.op==='conversation.row'),false);
  const late=runtime.project({type:'transcript',role:'user',text:'我也要',final:true,turnId:'t3'}).effects.find(e=>e.op==='conversation.row').row;
  assert.equal(late.listenOnly,true);
});

test('web parity: V softens instead of pausing, live caption only when declared, a failed chat sync is said',()=>{
  // Duck is the web page's rule for an assisted call; an older App ignores the field and keeps pausing.
  assert.equal(createNativeRuntime({voiceSessionId:'fixture',duplex:true,assisted:true,speechYield:'duck'}).descriptor.playback.speechYield,'duck');
  assert.equal('speechYield' in createNativeRuntime({voiceSessionId:'fixture',duplex:true,assisted:false,speechYield:'duck'}).descriptor.playback,false);
  assert.equal('speechYield' in createNativeRuntime({voiceSessionId:'fixture',duplex:true,assisted:true}).descriptor.playback,false);
  // The caller's words while speaking reach only an App that declared `caption`: an older one would reject the frame.
  const old=createNativeRuntime({voiceSessionId:'fixture'});
  assert.deepEqual(old.project({type:'input.caption',text:'帮我看一下'}).effects,[]);
  const parity=createNativeRuntime({voiceSessionId:'fixture',features:nativeFeatures('caption,resume,unknown')});
  assert.deepEqual([...parity.features],['caption','resume']);
  assert.deepEqual(parity.project({type:'input.caption',text:'帮我看一下'}).effects,[{op:'conversation.caption',text:'帮我看一下'}]);
  assert.deepEqual(parity.project({type:'input.caption',text:''}).effects,[{op:'conversation.caption',text:''}],'cleared as on the web');
  assert.equal(parity.project({type:'input.caption',text:'x'.repeat(900)}).effects[0].text.length,500);
  const routed=createNativeRuntime({voiceSessionId:'fixture',speakerRouted:true,features:nativeFeatures('caption')});
  assert.deepEqual(routed.project({type:'input.caption',text:'别人'}).effects,[],'routed speakers keep their admitted captions');
  // Every App already knows `surface.notice`; a sent reply says nothing.
  assert.deepEqual(old.project({type:'reply.sync',status:'sent'}).effects,[]);
  const [notice]=old.project({type:'reply.sync',status:'failed',message:'这条主要回复暂未同步到飞书，语音聊天可以继续。'}).effects;
  assert.equal(notice.op,'surface.notice');assert.equal(notice.kind,'warn');assert.equal(notice.text,'这条主要回复暂未同步到飞书，语音聊天可以继续。');assert(notice.ttlMS>0);
});

test('iPhone progress crosses the native bridge without a spoken status string or false success', () => {
  const r = createNativeRuntime({voiceSessionId:'phone-test'});
  const frame = (type,data) => r.project({type,callId:'p',name:'iphone_task',...data}).effects[0];
  const initial=frame('tool.call',{activity:'phone',stage:'连接手机'});
  assert.equal(initial.activity,'phone');
  assert.equal(initial.stage,'连接手机');
  const update=frame('tool.progress',{activity:'phone',stage:'等待本人确认',step:3});
  assert.equal(update.op,'task.upsert');
  assert.equal(update.stage,'等待本人确认');
  assert.equal(update.step,3);
  assert.equal(frame('tool.result',{failed:true}).outcome,'error');
  assert.equal(frame('tool.result',{cancelled:true}).outcome,'error');
  assert.equal(frame('tool.result',{}).outcome,'success');
});

test('Ultra split, late match and recovered context update the original iOS rows only',()=>{
  const runtime=createNativeRuntime({voiceSessionId:'room'});
  const rows=new Map();
  const apply=value=>{
    const effects=runtime.project(value).effects;
    assert(effects.length<=128);
    for(const e of effects)if(e.row) {
      assert(!('turnId' in e.row));
      rows.set(e.row.id,e.row);
    }
    return effects;
  };
  const state=(kind,options={})=>apply({type:'listening.state',kind,...options});
  const say=(turnId,text)=>apply({type:'transcript',role:'user',final:true,text,turnId});
  state('room',{reference:'waiting'});
  const id=say('first','好。行。')[0].row.id;
  assert.equal(rows.get(id).speakerLabel,'未区分');
  state('waiting',{turnId:'first'});
  const split={person:2,turnId:'first',spans:[{person:2,end:2},{person:1,end:4}]};
  state('participant',split);
  state('participant',split);
  assert.equal(rows.get(id).text,'好。');
  assert.deepEqual([...rows.values()].map(r=>[r.speakerLabel,r.speakerTone,r.text,r.listenOnly]),
    [['说话人 B',1,'好。',true],['说话人 A',0,'行。',true]]);
  const next=say('second','行。')[0].row.id;
  state('participant',{turnId:'second',person:1});
  state('room',{reference:'matched',person:2});
  assert.equal(rows.get(id).speakerLabel,'你');
  assert.equal(rows.get(next).speakerLabel,'说话人 A');
  state('turn',{turnId:'second',reason:'context'});
  state('used',{turnId:'first'});
  const late=state('turn',{turnId:'first',reason:'context'});
  assert(!late.some(e=>e.op==='surface.phase'));
  assert.deepEqual([...rows.values()].map(r=>r.listenOnly),[false,false,true]);
  assert.equal(state('active',{person:1})[0].lastSpeakerId,'room:1');
  assert.equal(state('active')[0].lastSpeakerId,null);
  assert.deepEqual(state('lab',{record:'available'}),[]);
});

test('Ultra ambiguous, late and oversized splits cannot move words past later replies or exceed the native frame',()=>{
  const runtime=createNativeRuntime();
  const project=e=>runtime.project(e).effects;
  project({type:'listening.state',kind:'room',reference:'waiting'});
  for(const [i,extra] of [{mixed:[1,2],via:'mixed'},{spans:[{person:1,end:2},{person:2,end:4}]},
    {spans:Array.from({length:129},(_,j)=>({person:j%2+1,end:j+1}))}].entries()){
    const text=i===2?'好'.repeat(129):'嗯。好。';
    const turnId=String(i);
    const {id}=project({type:'transcript',role:'user',turnId,text,final:true})[0].row;
    if(i===1)project({type:'transcript',role:'assistant',text:'好。',final:true});
    const result=project({type:'listening.state',kind:'participant',person:1,turnId,...extra});
    assert.deepEqual(result.filter(e=>e.row).map(e=>[e.row.id,e.row.speakerLabel,e.row.text]),[[id,'多人 · 未分句',text]]);
  }
});
