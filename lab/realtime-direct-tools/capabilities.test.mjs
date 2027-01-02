import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {MODEL_TRAITS,TOOL_BRIEFS,UNBRIEFED,modelTraits,toolBriefs,traitsWith} from './capabilities.mjs';
import {TOOLS,BOARD_REQUEST,LESSON_TOOL,SPEAKER_VOLUME_TOOL,LOOK_TOOL} from './tools.mjs';
import {IPHONE_TOOLS} from '../../lib/iphone/tools.mjs';
import {LOCATION_TOOL} from './device-location.mjs';
import {PLACES_TOOL, ROUTE_TOOL} from './places.mjs';
import {DIRECT_MODELS} from './session.mjs';
import {gptLiveDelegationPolicy} from './gpt-live-provider.mjs';

const offerable=[...TOOLS,...IPHONE_TOOLS,BOARD_REQUEST,LESSON_TOOL,SPEAKER_VOLUME_TOOL,LOOK_TOOL,LOCATION_TOOL,PLACES_TOOL,ROUTE_TOOL].map(tool=>tool.name);
const briefed=TOOL_BRIEFS.flatMap(brief=>brief.tools);

test('every model a call can choose has its traits, and every trait has a known value',()=>{
  for(const {id} of DIRECT_MODELS){
    const traits=MODEL_TRAITS[id];
    assert(traits,`${id} has no traits in capabilities.mjs`);
    assert(['function','delegation'].includes(traits.tools));
    assert(['lesson','speech'].includes(traits.explains));
    assert(['text','speech'].includes(traits.typedInput),`${id}.typedInput`);
    for(const key of ['hostToolSpeech','typedTurns','compactResults','nativeDuplex'])assert.equal(typeof traits[key],'boolean',`${id}.${key}`);
  }
  // A model this file does not know takes part in nothing model-specific.
  assert.deepEqual(modelTraits('a-new-model'),{tools:'function',explains:'lesson',hostToolSpeech:false,typedTurns:true,typedInput:'text',compactResults:false,nativeDuplex:false});
});

test('a tool a call can be offered is either told to delegation models or left out on purpose',()=>{
  for(const name of offerable)assert.equal(briefed.includes(name)+UNBRIEFED.includes(name),1,`${name}: add it to TOOL_BRIEFS or UNBRIEFED`);
  for(const name of [...briefed,...UNBRIEFED])assert(offerable.includes(name),`${name} is not a tool any call is offered`);
});

test('a delegation model is told exactly the briefs of the tools its call has',()=>{
  const names=new Set(['web_search','lark_read','show_content','end_call','process']);
  assert.deepEqual(toolBriefs(names),['搜索：上网查新闻、比分、股价、天气、价格、正在办的活动和展览、口碑、公开资料，几秒内回来','飞书：飞书日程和飞书资料（只读）','上屏：把已有的真实内容放到屏幕上','挂断：结束这通电话']);
  assert(!toolBriefs(names,{display:false}).some(line=>line.startsWith('上屏')));
  const policy=gptLiveDelegationPolicy(names);
  for(const line of toolBriefs(names))assert(policy.includes(`- ${line}\n`),line);
  for(const brief of TOOL_BRIEFS)if(!brief.tools.some(name=>names.has(name)))assert(!policy.includes(brief.line),brief.line);
});

// The rule that keeps capabilities shared: session.mjs asks a trait. A model's name is compared only
// where the model itself is meant: its bridge, its voices, its connection and its own persona.
test('shared call code asks traits; a model name is compared only for transport, voice or persona',()=>{
  const source=readFileSync(new URL('./session.mjs',import.meta.url),'utf8').split('\n');
  const named=source.map((line,index)=>({line,at:index+1})).filter(({line})=>/model\s*[!=]==\s*['"]/u.test(line));
  assert(named.length>0);
  for(const {line,at} of named)assert.match(line,/Bridge\(|Voice\(|voice:|preconnect|GPT_LIVE_IDENTITY|scriptedLessons|grokSpeed/u,`session.mjs:${at} compares a model name for shared behaviour; add a trait in capabilities.mjs instead`);
});

test('the tool-choice policy a function-tool model reads is the text a delegation model\'s router reads',async()=>{
  const {toolChoicePolicy,routerNotes,directInstructions}=await import('./session.mjs');
  const {LESSON_ROUTING}=await import('./tools.mjs');
  for(const sessionBound of [false,true]){
    const policy=toolChoicePolicy({sessionBound});
    assert(directInstructions([],'','seeduplex',{sessionBound}).includes(policy));
    assert(directInstructions([],'','grok',{sessionBound}).includes(policy));
    assert(routerNotes({sessionBound}).startsWith(policy));
  }
  assert(routerNotes({lessons:true}).includes(LESSON_ROUTING));assert(!routerNotes({}).includes(LESSON_ROUTING));
  // How pictures on the screen are named: in a function-tool model's instructions, and in the router's notes.
  const {ASSET_POLICY}=await import('../gpt-live-h5/board-assets.mjs');
  assert(routerNotes({screen:ASSET_POLICY}).endsWith(ASSET_POLICY));assert(!routerNotes({}).includes(ASSET_POLICY));
  assert(routerNotes({publicVoice:true}).startsWith(toolChoicePolicy({publicVoice:true})));
});

test('the router is given each tool\'s whole description, as a function-tool model is',async()=>{
  const {createRouterCompletion}=await import('./gpt-live-router.mjs');
  const {TOOLS}=await import('./tools.mjs');
  let sent;
  const complete=createRouterCompletion({apiKey:'k',endpoint:'https://router.example/v1',model:'m',fetchImpl:async(url,init)=>{sent=JSON.parse(init.body);return {ok:true,json:async()=>({choices:[{message:{tool_calls:[{function:{name:'web_search',arguments:'{"query":"q"}'}}]}}]})};}});
  await complete({system:'s',user:'u',tools:TOOLS});
  for(const tool of TOOLS)assert.equal(sent.tools.find(item=>item.function.name===tool.name).function.description,tool.description);
});

test('tool wording follows the tools trait: the same text for today\'s models, and a new model is not refused',async()=>{
  const {voiceCapabilityInstructions,VOICE_CAPABILITY_POLICY}=await import('../gpt-live-h5/capability-policy.mjs');
  const fn=`${VOICE_CAPABILITY_POLICY}\n本模型通过 delegate_to_v({question, context}) 实际委派后台，question 保留完整当前目标，context 带上已有资料、约束和失败状态。挂断调用 end_call；本地飞书只读工具不能发送或修改。`;
  for(const model of ['seeduplex','seedrealtime','grok'])assert.equal(voiceCapabilityInstructions(model),fn);
  assert.deepEqual(modelTraits('gpt-live-12'),{...modelTraits('gpt-live-11'),videoInput:'h264'});
  assert.equal(voiceCapabilityInstructions('gpt-live-12'),voiceCapabilityInstructions('gpt-live-11'));
  assert.equal(voiceCapabilityInstructions('gpt-live-11'),`${VOICE_CAPABILITY_POLICY}\n本模型用自己的话把要办的事委派给后台；短查询由本通电话的直接工具当场办完，长任务和写操作交后台 V。`);
  assert.match(voiceCapabilityInstructions('gpt-live'),/native client delegation/u);
  assert.equal(voiceCapabilityInstructions('a-new-function-model'),fn);
});
test('who redials a lost call, who sees pictures and who gets the extra browser echo stage are traits',async()=>{
  const {iphoneBrowserEcho}=await import('../gpt-live-h5/phone-echo.mjs');
  const iphone={userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'};
  assert.deepEqual(Object.keys(MODEL_TRAITS).filter(m=>iphoneBrowserEcho(m,iphone)),['gemini-4-live']);
  // (Ultra through SeedRealtime, which has its call while the camera is shared: camera-handover.mjs.)
  assert.deepEqual(Object.keys(MODEL_TRAITS).filter(m=>modelTraits(m).directVision),['seedrealtime','gemini-4-live','ultra','x']);
  // A model only reads sharp frames if it looks at frames at all.
  for(const m of Object.keys(MODEL_TRAITS))if(modelTraits(m).sharpFrames)assert.equal(modelTraits(m).directVision,true,m);
  assert.deepEqual(Object.keys(MODEL_TRAITS).filter(m=>modelTraits(m).proactiveSpeech),['seedrealtime','gemini-4-live','ultra','x']);
  // A model that cannot see hands the call to one that can, whose traits are the call's meanwhile.
  for(const m of Object.keys(MODEL_TRAITS))if(modelTraits(m).seeingVoice)assert.equal(modelTraits(modelTraits(m).seeingVoice).directVision,true,m);
  assert.deepEqual(Object.keys(MODEL_TRAITS).filter(m=>modelTraits(m).seeingVoice),['ultra','x']);
  // Stable models (SeedDuplex, GPT Live 1.1) keep what their own model names in a picture.
  assert.deepEqual(Object.keys(MODEL_TRAITS).filter(m=>modelTraits(m).visualSubjects==='judged'),['seedrealtime','gemini-4-live']);
  assert.deepEqual(Object.fromEntries(Object.keys(MODEL_TRAITS).map(m=>[m,modelTraits(m).redial??null])),{seeduplex:'link-loss',seedrealtime:'link-loss','gemini-4-live':'link-loss',grok:null,'gpt-live-11':'any','gpt-live-12':'any',ultra:'link-loss',x:'link-loss'});
});

test('X inherits the Ultra audio transport and is the only workspace route',()=>{
  assert.deepEqual(modelTraits('x'),{...modelTraits('ultra'),workspace:true});
  assert.deepEqual(Object.keys(MODEL_TRAITS).filter(id=>modelTraits(id).workspace),['x']);
});

test('a Candidate sets only the lesson traits, and only to their values; unset is production',()=>{
  assert.equal(traitsWith(undefined),modelTraits);
  assert.equal(traitsWith(''),modelTraits);
  const traits=traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:true},seeduplex:{explains:'speech'}}));
  assert.equal(traits('seedrealtime').scriptAsResult,true);assert.equal(traits('seedrealtime').directVision,true,'the rest is kept');
  assert.equal(traits('seeduplex').explains,'speech');
  assert.deepEqual(traits('gpt-live-11'),modelTraits('gpt-live-11'));
  assert.equal(modelTraits('seedrealtime').scriptAsResult,true,'SeedRealtime reads its scripts');
  for(const m of ['seeduplex','gemini-4-live','gpt-live-11','grok'])assert.equal(modelTraits(m).scriptAsResult,undefined,m+' is untouched');
  assert.equal(traitsWith(JSON.stringify({seedrealtime:{scriptAsResult:false}}))('seedrealtime').scriptAsResult,false,'the way back');
  assert.throws(()=>traitsWith(JSON.stringify({seedrealtime:{tools:'delegation'}})),/cannot be set/u);
  assert.throws(()=>traitsWith(JSON.stringify({seedrealtime:{explains:'retell'}})),/cannot be set/u);
  assert.throws(()=>traitsWith(JSON.stringify({doubao:{explains:'speech'}})),/Unknown model/u);
});

test('Ultra and X own their tool turns, including when another voice takes the camera',()=>{
  assert.deepEqual(Object.keys(MODEL_TRAITS).filter(id=>modelTraits(id).ownsToolTurns),['ultra','x']);
  for(const id of ['seedrealtime','seeduplex','gpt-live-11','gemini-4-live']){
    assert.equal(modelTraits(id).taskPromise,'judged',id);
  }
  const camera=modelTraits(modelTraits('ultra').seeingVoice);
  assert.equal(camera.mediaPromise,'judged');
  assert.equal(camera.visualSubjects,'judged');
  assert.ok(!camera.ownsToolTurns);
  for(const id of ['seeduplex','grok','seedrealtime'])assert.equal(modelTraits(id).explains,'lesson',id);
});

test('delegation receives the original definitions before the first board and the board tool afterwards',async()=>{
  const {withBoardRoute}=await import('./tools.mjs');
  const input={tools:[BOARD_REQUEST,...TOOLS],notes:'常规任务',screen:'已有照片'};
  const normal=withBoardRoute(input,false);
  assert.deepEqual(normal,{...input,tools:TOOLS});
  assert.equal(withBoardRoute(normal,true),normal);
  const active=withBoardRoute(input,true);
  assert(active.notes.includes('ask_board'));
  assert(active.tools.find(t=>t.name==='show_content').description.includes('ask_board'));
  assert.equal(active.tools.filter(t=>t.name==='ask_board').length,1);
  assert(!normal.tools.find(t=>t.name==='show_content').description.includes('ask_board'));
});
