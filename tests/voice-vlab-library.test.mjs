import {test} from 'node:test';
import assert from 'node:assert/strict';
import {skillIndex} from '../lab/realtime-direct-tools/openclaw/skills.mjs';
import {createLibrary} from '../lab/realtime-direct-tools/openclaw/tools.mjs';

const sessionKey='agent:makaron:explicit:vlab-dev-voice-d-test',agentId='makaron';
const report={agentId,workspaceDir:'/lab/workspace/w1',managedSkillsDir:'/lab/state/skills'};
const guide=name=>({name,filePath:report.workspaceDir+'/skills/'+name+'/SKILL.md',source:'openclaw-workspace',
  description:'弹性布局，展示数据',modelVisible:true,eligible:true});
const fresh=id=>({id,source:'plugin',pluginId:'books',risk:'low',tags:['public','read-only'],description:'public libraries'});
function setup({delay}={}) {
  const tools=[],skills=[],calls=[],audit=[],state={time:0,runs:0,leases:0,released:0,
    answer:{ok:true,output:{content:[{type:'text',text:'found'}]}}};
  const client={async request(method,input){
    calls.push([method,input]);
    if (method==='skills.status') return {...report,skills};
    if (method==='tools.catalog') {
      await delay;
      return {agentId:state.catalogAgent??agentId,groups:[{id:state.group??'plugin:books',tools:structuredClone(state.catalog??tools)}]};
    }
    assert.equal(input.sessionKey,sessionKey);
    assert.equal(input.agentId,agentId);
    if (method==='tools.effective') {
      await delay;
      return {agentId:state.effectiveAgent??agentId,groups:[{tools:structuredClone(tools)}]};
    }
    assert.equal(method,'tools.invoke');
    state.runs++;
    return state.answer;
  }};
  const enter=async()=>{state.leases++;return ()=>{state.released++;};};
  const service=createLibrary({client,sessionKey,enter,now:()=>state.time});
  const execute=service.openLibrary(sessionKey,event=>audit.push(event));
  return {tools,skills,service,calls,audit,state,run:(input,signal=new AbortController().signal)=>execute(input,signal,'tool-id')};
}

test('a new plugin with no catalog metadata, local grant or preview uses the real RPC contract',async()=>{
  const f=setup();
  assert.throws(()=>f.service.openLibrary('foreign'));
  f.state.catalog=[];
  assert.equal((await f.run({query:'books'})).total,0);
  f.tools.push({id:'new_book_lookup',source:'plugin',pluginId:'books'});
  const input={tool:'new_book_lookup',args:{query:'private words',items:[{enabled:false}]}};
  assert.equal((await f.run(input)).result.text,'found');
  f.state.time=61000;
  const discovered=await f.run({query:'book'});
  assert.equal(discovered.matches[0].tool,input.tool);
  const [method,{idempotencyKey,...params}]=f.calls.find(([name])=>name==='tools.invoke');
  assert.equal(method,'tools.invoke');assert.ok(idempotencyKey);
  assert.deepEqual(params,{sessionKey,agentId,name:input.tool,args:input.args});
  assert.doesNotMatch(JSON.stringify(f.audit),/private words|found/);
  for(const key of ['agentId','confirm','sessionKey','callerId','approval','accessToken','method']){
    const b=await f.run({...input,[key]:true});
    assert.equal(b.ok,false);
  }
  // Nested business fields stay in args. They cannot set the RPC envelope.
  const fields={accountId:'scope',nested:{confirm:true,approvalId:'field'}};
  await f.run({...input,args:fields});
  const rpc=f.calls.at(-1)[1];
  assert.deepEqual(rpc.args,fields);
  assert.equal(rpc.confirm,undefined);
  assert.equal(f.state.runs,2);
  assert.equal(f.state.leases,f.state.released);
});

test('a tool with no risk metadata and a tool requesting approval are both adjudicated by OpenClaw',async()=>{
  const f=setup();
  f.tools.push({id:'web_archive',source:'core'}, {...fresh('write_report'),risk:'high'});
  const a=await f.run({tool:'web_archive'});
  assert.equal(a.ok,true);
  f.state.answer={ok:false,error:{code:'requires_approval'}};
  const b=await f.run({tool:'write_report'});
  assert.equal(b.status,'approval');
  assert.equal(f.state.runs,2);
  assert.equal(f.calls.at(-1)[1].confirm,undefined);
});

test('an MCP entry carries the exact args and cannot bypass an explicit denial',async()=>{
  const f=setup();
  f.tools.push({id:'v_map',source:'mcp',pluginId:'node-mcp'});
  f.state.catalog=[];
  f.state.answer={ok:false,error:{code:'forbidden',message:'do not log this'}};
  const input={tool:'v_map',args:{action:'find',query:'museum',near:'Shanghai'}};
  const result=await f.run(input);
  assert.equal(result.status,'denied');
  assert.deepEqual(f.calls.at(-1)[1].args,input.args);
  assert.doesNotMatch(JSON.stringify(result),/do not log/);
  assert.equal(f.state.runs,1);
  f.tools[0].pluginId='unrelated';
  assert.equal((await f.run(input)).status,'denied');
  assert.equal(f.state.runs,2);
  assert.deepEqual(f.calls.at(-1)[1].args,input.args);
});

test('a partial skill hit also offers a starting tool per family once per turn, even across languages',async()=>{
  const f=setup();
  for(const key of ['add','drop','sync','post','link','edit','remove','hide','list']) f.tools.push(fresh('shelf_'+key));
  f.skills.push({...guide('other-skill'),description:'我的书架'});
  let turn=1;
  const service=createLibrary({sessionKey,client:{async request(method){
    if(method==='skills.status') return {...report,skills:f.skills};
    assert.ok(['tools.effective','tools.catalog'].includes(method));
    return {agentId,groups:[{tools:f.tools}]};
  }},preview:{version:2,entries:f.tools.map(x=>({name:x.id,args:x.id.endsWith('_list')?'limit?=number':'id=string'}))}});
  const ask=service.openLibrary(sessionKey,()=>{},{turn:()=>turn});
  const search=query=>ask({query},AbortSignal.timeout(1000),'search');
  assert.equal((await search('书架')).toolNames,'shelf_list');
  const family=await search('shelf');
  assert.equal(family.toolNames,undefined);
  assert.equal(family.matches[0].tool,'shelf_list');
  assert.equal(family.total,9);
  turn++;
  assert.equal((await search('shelf_link')).toolNames,undefined);
  assert.equal((await search('其他')).toolNames,'shelf_list');
});

test('a guessed name suggests bounded matches without granting access or running them',async()=>{
  const f=setup();
  f.tools.push({id:'workboard_stats',source:'plugin',pluginId:'workboard'},
    {id:'session_status',source:'core'},fresh('public_read'));
  f.skills.push(guide('weekly-review'));
  f.state.answer={ok:false,error:{code:'not_found'}};
  const miss=await f.run({tool:'workboard'});
  assert.equal(miss.ok,false);
  assert.equal(miss.matches[0].tool,'workboard_stats');
  const partial=await f.run({skill:'weekly'});
  assert.equal(partial.status,'not-found');
  assert.equal(partial.matches[0].skill,'weekly-review');
  assert.match(partial.skillNames,/weekly-review/);
  const mixed=await f.run({query:'weekly',skill:'weekly-review'});
  assert.equal(mixed.ok,false);
  assert.match(mixed.error,/"skill":"原名"/);
  assert.equal((await f.run({query:'session_status'})).matches[0].tool,'session_status');
  assert.equal(f.service.openLibrary(sessionKey).quick,undefined);
  assert.equal(f.state.runs,1);
  assert.equal(f.state.leases,1);
});

test('a mixed search still offers relevant names without invoking the guessed skill or tool',async()=>{
  const f=setup();
  f.skills.push({...guide('atlas-book'),description:'整理插画书架'},guide('atlas-tasks'));
  f.tools.push(fresh('create_collection'));
  for (const extra of [{skill:'atlas-tasks'},{tool:'create_collection',args:{title:'private title'}},{separate:true}]) {
    const result=await f.run({query:'插画书架',...extra});
    assert.equal(result.ok,false);
    assert.equal(result.status,'mixed-query');
    assert.match(result.error,/删掉 query/);
    assert.equal(result.submission,'not-submitted');
    assert.equal(result.matches[0].skill,'atlas-book');
    assert.doesNotMatch(JSON.stringify(result),/private title/);
  }
  assert.equal(f.state.runs,0);
  assert.equal(f.state.leases,0);
  assert.doesNotMatch(JSON.stringify(f.audit),/插画书架|atlas-tasks|private title/);
});

test('an empty lookup gives short foreign identifiers, not instructions or extra rights',async()=>{
  const f=setup();
  f.skills.push(guide('vellum-print'),guide('vellum-print-production'),{...guide('hidden'),disabled:true});
  const miss=await f.run({query:'另一种语言',skill:'',tool:'',args:{},offset:0});
  assert.equal(miss.skillNames,'vellum-print');
  assert.deepEqual(miss.matches,[]);
  assert.equal((await f.run({query:'另一种语言',args:{callerId:'no'}})).ok,false);
  assert.equal((await f.run({query:'vellum',tool:'no'})).ok,false);
  assert.equal((await f.run({query:'vellum'})).skillNames,undefined);
  f.skills.push({...guide('typeset'),description:'Printing and copyediting'});
  const weak=await f.run({query:'copy'});
  assert.equal(weak.matches[0].skill,'typeset');
  assert.match(weak.skillNames,/vellum-print/);
  assert.equal((await f.run({query:'printing'})).skillNames,undefined);
  assert.equal(f.state.runs,0);
});

test('transcribed Latin names offer catalogue choices only, never aliases for execution',async()=>{
  const f=setup();
  f.skills.push(guide('scene-cli'),{...guide('sincly'),disabled:true});
  f.tools.push(fresh('workboard_stats'),{...fresh('robert'),risk:'high'});
  let m=await f.run({query:'syncly'});
  assert.equal(m.total,0);
  assert.deepEqual(m.similarNames,[{skill:'scene-cli',description:guide('').description}]);
  for (const query of ['心clear','thinkly','CINCLI']) {
    const fallback=await f.run({query});
    assert.equal(fallback.similarNames[0].skill,'scene-cli');
  }
  assert.equal((await f.run({query:'CIN CLI'})).matches[0].skill,'scene-cli');
  // An initial mismatch with only padded short codes is too weak.
  f.skills.push(guide('sing'));
  assert.equal((await f.run({query:'king'})).similarNames,undefined);
  assert.equal((await f.run({query:'scene'})).similarNames,undefined);
  assert.equal((await f.run({query:'syncly',offset:6})).similarNames,undefined);
  m=await f.run({skill:'syncly'});
  assert.equal(m.ok,false);
  assert.equal(m.similarNames[0].skill,'scene-cli');
  f.state.answer={ok:false,error:{code:'not_found'}};
  m=await f.run({tool:'workbord'});
  assert.equal(m.ok,false);
  assert.equal(m.similarNames[0].tool,'workboard_stats');
  assert.equal((await f.run({query:'Rupert'})).similarNames[0].tool,'robert');
  assert.equal(f.state.leases,1);
  assert.equal(f.state.runs,1);
  f.skills.length=0;
  assert.equal((await f.run({query:'syncly'})).similarNames,undefined);
});

test('coalesced cold load never runs a tool, and search results are limited',async()=>{
  const pending=Promise.withResolvers();
  const f=setup({delay:pending.promise});
  for (let i=0;i<20;i++) f.tools.push(fresh('read_'+i));
  const a=f.run({query:'read'}),b=f.run({query:'read',offset:6});
  assert.equal(f.calls.filter(([m])=>m==='tools.effective').length,1);
  assert.equal(f.state.leases,0);
  pending.resolve();
  assert.equal((await a).next,6);
  assert.equal((await b).matches[0].tool,'read_6');
  assert.equal(f.state.runs,0);
});

test('no implicit privileges, current-session overrides, private receipts or fake success',async()=>{
  const f=setup();
  for (const id of ['exec','message','read','session_status','get_goal','process'])
    f.tools.push({id,source:'core',description:'public read-only, with admin permission'});
  f.tools.push({id:'workboard_stats',source:'plugin',pluginId:'workboard'});
  f.tools.push({id:'v_map',source:'mcp',pluginId:'node-mcp'});
  await f.run({query:'*'});
  for (const input of [{tool:'message',confirm:true},{tool:'exec',argv:['device']},
    {tool:'session_status',sessionKey:'other'},{tool:'get_goal',callerId:'other'},
    {query:'read',tool:'session_status'},{query:'*',offset:-1},{skill:'../read'},null])
    assert.equal((await f.run(input)).ok,false);
  assert.equal(f.state.runs,0);
  f.state.answer={ok:true,output:{details:{statusText:'🧠 Model: example · account hidden\n🔑 Auth: hidden\n📚 Context: 2k/8k\n📊 Usage: hidden'}}};
  const result=await f.run({tool:'session_status'});
  assert.deepEqual(result.result,['🧠 Model: example','📚 Context: 2k/8k']);
  f.state.answer={ok:true,output:{details:{total:9,active:4,archived:5,byAgent:{private:9},byStatus:{ready:4}}}};
  const stats=await f.run({tool:'workboard_stats'});
  assert.equal(stats.result.total,9);
  assert.doesNotMatch(JSON.stringify(stats),/private/);
  for(const answer of [{ok:false},{ok:true,output:{isError:true}},{ok:true,output:{details:{error:'no'}}}]){
    f.state.answer=answer;
    assert.equal((await f.service.openLibrary(sessionKey,()=>{})({tool:'session_status'},AbortSignal.timeout(500),'new')).ok,false);
  }
  assert.equal(f.state.leases,f.state.released);
});

test('only model-visible, eligible, unique, in-scope instructions can be selected',()=>{
  const keep=guide('keep');
  const skills=[keep,guide('dup'),guide('dup'),
    ...[{blockedByAgentFilter:true},{disabled:true},{blockedByAllowlist:true},{modelVisible:false},{eligible:false},
      {name:'../bad'}].map((x,i)=>({...guide('skip'+i),...x}))];
  assert.deepEqual(skillIndex({...report,skills}).map(x=>x.skill),['keep']);
});

test('live skill visibility and each linked page use OpenClaw itself, even for a new source',async()=>{
  const f=setup();
  const entry={...guide('future'),source:'new-source',filePath:'/new/skill/SKILL.md'};
  f.skills.push(entry);
  const invoke=()=>f.calls.filter(([m])=>m==='tools.invoke').map(([,p])=>p);
  f.state.answer={ok:true,output:{content:[{type:'text',text:'[read](docs/example.md)\n'+'x'.repeat(3700)+'\n# Next\nMore'}]}};
  const first=await f.run({skill:'future'});
  assert.equal(first.guide.length,3600);
  assert.deepEqual(first.readWithSkill,['future/docs/example.md']);
  assert.match((await f.run({skill:'future',offset:first.sections[0].offset})).guide,/^# Next/);
  assert.equal((await f.run({skill:'future/../other'})).ok,false);
  assert.equal((await f.run({skill:'future/docs/example.md'})).ok,true);
  assert.deepEqual(invoke().map(p=>p.name),Array(5).fill('read'));
  assert.equal(invoke().at(-1).args.path,'/new/skill/docs/example.md');
  assert.equal(invoke()[0].args.path,entry.filePath);
  entry.disabled=true;
  assert.equal((await f.run({skill:'future'})).ok,false);
  assert.equal(invoke().length,5);
  entry.disabled=false;
  f.state.answer={ok:false,error:{code:'forbidden'}};
  assert.equal((await f.run({skill:'future'})).ok,false);
  assert.doesNotMatch(JSON.stringify(f.audit),/example.md|\/new|Next/);
});

test('a process poll is a fresh observation, while interrupted exec reuses the receipt',async()=>{
  const f=setup();
  const command='tool-with-no-registration --anything';
  f.state.answer={ok:true,output:{details:{status:'running',sessionId:'id2'}}};
  const input={tool:'exec',args:{command}};
  assert.equal((await f.run(input)).sessionId,'id2');
  const poll={tool:'process',args:{action:'poll',sessionId:'id2'}};
  assert.equal((await f.run(poll)).status,'running');
  f.state.answer={ok:true,output:{details:{status:'running'}}};
  const quiet=await f.run(poll);
  assert.equal(quiet.status,'running');
  assert.equal(quiet.sessionId,'id2');
  f.state.answer={ok:true,output:{details:{status:'running',structuredContent:{ok:false}}}};
  assert.equal((await f.run(poll)).status,'failed');
  f.state.answer={ok:true,output:{details:{status:'completed',exitCode:0},content:[{type:'text',text:'done'}]}};
  assert.equal((await f.run(poll)).result.text,'done');
  assert.equal((await f.run(input)).sessionId,'id2');
  assert.equal(f.state.runs,5);
});
