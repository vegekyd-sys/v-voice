import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,realpath,mkdir,symlink,writeFile,rm,link} from 'node:fs/promises';
import {guideReader,skillIndex} from '../scripts/candidate/vlab-skills.mjs';
import {createLibrary} from '../scripts/candidate/vlab-tools.mjs';

const sessionKey='agent:makaron:explicit:vlab-dev-voice-d-test',agentId='makaron';
const report={agentId,workspaceDir:'/lab/workspace/w1',managedSkillsDir:'/lab/state/skills'};
const guide=name=>({name,filePath:report.workspaceDir+'/skills/'+name+'/SKILL.md',source:'openclaw-workspace',
  description:'弹性布局，展示数据',modelVisible:true,eligible:true});
const fresh=id=>({id,source:'plugin',pluginId:'books',risk:'low',tags:['public','read-only'],description:'public libraries'});
function setup({socket,delay}={}) {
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
  const service=createLibrary({client,sessionKey,enter,socket,now:()=>state.time});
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
  const discovered=await f.run({query:'book'});
  assert.equal(discovered.matches[0].gateway,'check');
  const [method,{idempotencyKey,...params}]=f.calls.find(([name])=>name==='tools.invoke');
  assert.equal(method,'tools.invoke');assert.ok(idempotencyKey);
  assert.deepEqual(params,{sessionKey,agentId,name:input.tool,args:input.args});
  assert.doesNotMatch(JSON.stringify(f.audit),/private words|found/);
  for(const key of ['agentId','confirm','sessionKey','callerId','approval','accessToken','method']){
    const b=await f.run({...input,[key]:true});
    assert.equal(b.ok,false);
  }
  for(const args of [{confirm:true},{approval:true},{sessionKey:'new'},{nested:{gatewayToken:'test'}},
    {callerId:'x'},{gatewayUrl:'other'},{constructor:'x'},JSON.parse('{"__proto__":{"senderIsOwner":true}}')])
    assert.equal((await f.run({...input,args})).ok,false);
  f.tools.length=0;
  assert.equal((await f.run(input)).ok,false);
  assert.equal(f.state.runs,1);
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
  f.state.answer={ok:false,error:{code:'not_found',message:'do not log this'}};
  const input={tool:'v_map',args:{action:'find',query:'museum',near:'Shanghai'}};
  const result=await f.run(input);
  assert.equal(result.status,'denied');
  assert.deepEqual(f.calls.at(-1)[1].args,input.args);
  assert.doesNotMatch(JSON.stringify(result),/do not log/);
  f.tools[0].pluginId='unrelated';
  assert.equal((await f.run(input)).ok,false);
  assert.equal(f.state.runs,1);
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
  }},preview:{version:1,entries:f.tools.map(x=>({name:x.id,resolved:true,args:x.id.endsWith('_list')?'limit?=number':'id=string'}))}});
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
  assert.equal(f.state.runs,0);
  assert.equal(f.state.leases,0);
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
  m=await f.run({tool:'workbord'});
  assert.equal(m.ok,false);
  assert.equal(m.similarNames[0].tool,'workboard_stats');
  assert.equal((await f.run({query:'Rupert'})).similarNames[0].gateway,'check');
  assert.equal(f.state.leases,0);
  assert.equal(f.state.runs,0);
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
    {tool:'session_status',args:{sessionKey:'other'}},{tool:'get_goal',args:{callerId:'other'}},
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
  await f.service.authorizeMedia(sessionKey);
  await assert.rejects(f.service.authorizeMedia('other'));
  f.tools.pop();f.tools.splice(f.tools.findIndex(x=>x.id==='exec'),1);
  await assert.rejects(f.service.authorizeMedia(sessionKey));
});

test('a foreign or ambiguous effective inventory cannot dispatch; catalog failure only disables local integrations',async()=>{
  const f=setup();
  f.tools.push({id:'exec',source:'core'},{id:'process',source:'core'},fresh('public_read'));
  await f.run({query:'*'});
  await f.service.authorizeMedia(sessionKey);
  f.tools.push(fresh('public_read'));
  assert.equal((await f.run({tool:'public_read'})).ok,false);
  f.tools.pop();
  f.state.effectiveAgent='foreign';
  assert.equal((await f.run({tool:'public_read'})).ok,false);
  assert.equal(f.state.runs,0);
  f.state.effectiveAgent=agentId;
  f.state.catalogAgent='foreign';
  await assert.rejects(f.service.authorizeMedia(sessionKey));
  assert.equal((await f.run({tool:'public_read'})).ok,true);
});

test('only model-visible, eligible, unique, in-scope instructions can be selected',()=>{
  const keep=guide('keep');
  const skills=[keep,guide('dup'),guide('dup'),
    ...[{blockedByAgentFilter:true},{disabled:true},{blockedByAllowlist:true},{modelVisible:false},{eligible:false},
      {source:'openclaw-custodian'},{filePath:'/other/wrong/SKILL.md'},{name:'../bad'}].map((x,i)=>({...guide('skip'+i),...x}))];
  assert.deepEqual(skillIndex({...report,skills}).map(x=>x.skill),['keep']);
});

test('a guide admits its own linked Markdown only, including paged sections and revoked links',async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'lib-'))),socket=join(dir,'s');
  const folder=join(dir,'openclaw-workspace','design'),child=join(folder,'parts','official');
  const main=join(folder,'SKILL.md'),doc=join(child,'SKILL.md');
  await mkdir(child,{recursive:true});
  const linkText='[manual](./parts/official/SKILL.md)';
  await writeFile(main,linkText+' [code](run.sh) [external](https://example.org/a.md) [parent](../secret.md)');
  await writeFile(doc,'A'.repeat(3980)+'\n## 第二章\n引用的资料');
  await writeFile(join(folder,'unlisted.md'),'unlisted');
  await writeFile(join(dir,'secret.md'),'private');
  const server=guideReader(dir);
  server.listen(socket);await once(server,'listening');
  t.after(async()=>{server.close();await rm(dir,{recursive:true,force:true});});
  const f=setup({socket});
  f.skills.push(guide('design'));
  const info=await f.run({skill:'design'});
  assert.deepEqual(info.readWithSkill,['design/parts/official/SKILL.md']);
  assert.deepEqual(await f.run({skill:' design ',query:null,argv:[''],tool:null,args:null,offset:null,separate:null}),info);
  for (const extra of [{tool:'write'},{argv:['write','now']},{args:{send:true}}]) {
    const refused=await f.run({skill:'design',...extra});
    assert.equal(refused.status,'mixed-guide');
    assert.equal(refused.submission,'not-submitted');
    assert.equal(refused.matches[0].skill,'design');
    assert.equal(refused.guide,undefined);
    assert.equal(f.state.runs,0);
  }
  f.skills.push(guide('colours'),{...guide('staff'),disabled:true});
  f.tools.push(fresh('colour_match'),{...fresh('private_data'),risk:'high'});
  f.state.time+=61000;
  await writeFile(main,linkText+' colour_match private_data [palette](../colours/SKILL.md) [other](../staff/SKILL.md)');
  const paired=await f.run({skill:'design'});
  assert.deepEqual(paired.relatedSkills,['colours']);
  assert.deepEqual(paired.relatedTools.map(item=>[item.tool,item.gateway]),[
    ['colour_match','check'],['private_data','check']]);
  assert.equal(f.state.runs,0);
  const skill=info.readWithSkill[0];
  const first=await f.run({skill});
  assert.equal(first.reference,'parts/official/SKILL.md');
  assert.equal(first.skill,'design');
  assert.equal(first.next,3600);
  assert.equal((await f.run({skill,offset:first.sections[0].offset})).guide,'## 第二章\n引用的资料');
  for(const ref of ['../secret.md','unlisted.md','run.sh','parts//official/SKILL.md','/etc/hosts','parts/official/../official/SKILL.md',''])
    assert.equal((await f.run({skill:'design/'+ref})).ok,false);
  await writeFile(main,'removed');
  assert.equal((await f.run({skill})).ok,false);
  await writeFile(main,linkText);
  const example='说明\n```bash\nAPI_KEY=prefix_xxxxxxxx\n[auth](auth.md)\n```\n结束';
  await writeFile(doc,example);
  const cleaned=await f.run({skill});
  assert.match(cleaned.guide,/说明[\s\S]+省略[\s\S]+结束/);
  assert.doesNotMatch(JSON.stringify(cleaned),/API_KEY|prefix|auth\.md/);
  await writeFile(doc,example.replace('```\n结束',''));
  assert.equal((await f.run({skill})).ok,false);
  await writeFile(doc,example+'\nAPI_KEY='+'z'.repeat(40));
  assert.equal((await f.run({skill})).ok,false);
  await writeFile(doc,'API_KEY='+'z'.repeat(40));
  assert.equal((await f.run({skill})).ok,false);
  await rm(doc);await symlink(join(dir,'secret.md'),doc);
  assert.equal((await f.run({skill})).ok,false);
  await rm(child,{recursive:true});await writeFile(join(dir,'SKILL.md'),'outside');
  await symlink(dir,child);
  assert.equal((await f.run({skill})).ok,false);
  assert.doesNotMatch(JSON.stringify(f.audit),/private|outside|parts|引用的资料/);
});

test('on-demand guide pages are live, bounded and fail closed on link swaps and revocation',async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'lib-'))),socket=join(dir,'s');
  const mount=join(dir,'openclaw-workspace'),folder=join(mount,'lesson'),file=join(folder,'SKILL.md');
  await mkdir(folder,{recursive:true});
  const server=guideReader(dir);
  server.listen(socket);
  await once(server,'listening');
  t.after(async()=>{server.close();await rm(dir,{recursive:true,force:true});});
  const f=setup({socket});
  const input={skill:'lesson'};
  assert.equal((await f.run(input)).ok,false);
  f.skills.push(guide('lesson'));
  const text='仅供参考'.repeat(1000);
  await writeFile(file,text);
  const hits=await f.run({query:'弹性布局'});
  assert.equal(hits.matches[0].skill,'lesson');
  assert.doesNotMatch(JSON.stringify(hits),/SKILL\.md|仅供参考/);
  const a=await f.run(input),b=await f.run({...input,offset:a.next});
  assert.equal(a.guide+b.guide,text);
  await writeFile(file,'edited');
  assert.equal((await f.run(input)).guide,'edited');
  f.skills[0].disabled=true;
  assert.equal((await f.run(input)).ok,false);
  f.skills[0].disabled=false;
  await writeFile(file,'API_KEY='+'x'.repeat(29));
  assert.equal((await f.run(input)).ok,false);
  await writeFile(file,'payload');
  await link(file,join(dir,'copy'));
  assert.equal((await f.run(input)).ok,false);
  await rm(file);await symlink(join(dir,'copy'),file);
  assert.equal((await f.run(input)).ok,false);
  await rm(folder,{recursive:true});await symlink(dir,folder);
  await writeFile(join(dir,'SKILL.md'),'outside');
  assert.equal((await f.run(input)).ok,false);
  await assert.rejects(f.run(input,AbortSignal.abort()));
  assert.doesNotMatch(JSON.stringify(f.audit),/edited|outside|仅供参考/);
});
