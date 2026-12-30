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
      return {agentId,groups:[{tools:structuredClone(tools)}]};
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

test('a new Gateway public read needs no Voice definition, is scoped and is rechecked',async()=>{
  const f=setup();
  assert.throws(()=>f.service.openLibrary('foreign'));
  assert.equal((await f.run({query:'books'})).total,0);
  f.tools.push(fresh('new_book_lookup'));
  f.state.time+=61000;
  const discovered=await f.run({query:'book'});
  assert.equal(discovered.matches[0].tool,'new_book_lookup');
  assert.equal(discovered.matches[0].callable,true);
  const input={tool:'new_book_lookup',args:{query:'private words'}};
  assert.equal((await f.run(input)).result.text,'found');
  assert.deepEqual(f.calls.at(-1),['tools.invoke',{sessionKey,agentId,name:input.tool,args:input.args}]);
  assert.doesNotMatch(JSON.stringify(f.audit),/private words|found/);
  for(const key of ['agentId','confirm','sessionKey','callerId','approval','accessToken','method']){
    const b=await f.run({...input,[key]:true});
    assert.equal(b.ok,false);
  }
  for(const args of [{confirm:true},{approval:true},{role:'admin'},{elevated:true},{sessionKey:'new'},{nested:{token:'test'}},{command:'read'},{constructor:'x'}])
    assert.equal((await f.run({...input,args})).ok,false);
  f.tools[0].risk='high';
  assert.equal((await f.run(input)).ok,false);
  assert.equal(f.state.runs,1);
  assert.equal(f.state.leases,f.state.released);
});

test('the web group alone grants no phone access, a declared read needs no adapter',async()=>{
  const f=setup();
  f.state.group='web';
  const next={id:'web_archive',source:'core'};
  f.tools.push(...['web_search','web_fetch'].map(id=>({id,source:'core'})),next);
  const names=async()=> (await f.run({query:'*'})).matches.filter(t=>t.callable).map(t=>t.tool);
  assert.deepEqual(await names(),['web_search','web_fetch']);
  assert.equal((await f.run({tool:next.id})).ok,false);
  assert.equal(f.state.leases,0);
  Object.assign(next,{risk:'low',tags:['public','read-only']});
  f.state.time+=61000;
  assert.deepEqual(await names(),['web_search','web_fetch',next.id]);
  assert.equal((await f.run({tool:next.id,args:{query:'public'}})).ok,true);
  assert.equal(f.state.runs,1);
});

test('an effective-only map does not bypass an explicit or ambiguous catalog decision',async()=>{
  const f=setup();
  const map={id:'v_map',source:'mcp',pluginId:'node-mcp'};
  f.tools.push(map);
  f.state.catalog=[];
  const enabled=async()=> (await f.run({query:map.id})).matches[0].callable;
  assert.equal(await enabled(),true);
  for (const list of [[{...map,risk:'high'}],[map,map],[{...map,pluginId:'unrelated'}]]) {
    f.state.catalog=list;
    assert.equal((await f.run({tool:map.id,args:{action:'find',query:'museum',near:'Shanghai'}})).ok,false);
    assert.equal(f.state.leases,0);
  }
  f.state.catalog=[];
  map.risk='high';
  f.state.time+=61000;
  assert.equal(await enabled(),false);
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
  assert.equal(partial.matches[0].skill,'weekly-review');
  assert.match(partial.skillNames,/weekly-review/);
  const mixed=await f.run({query:'weekly',skill:'weekly-review'});
  assert.equal(mixed.ok,false);
  assert.match(mixed.error,/"skill":"原名"/);
  assert.equal((await f.run({query:'后台会话状态'})).matches[0].tool,'session_status');
  assert.equal(f.service.openLibrary(sessionKey).quick,'session_status, workboard_stats');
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
  assert.equal((await f.run({query:'Rupert'})).similarNames[0].callable,false);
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
  for (const input of [{tool:'read'},{tool:'message'},{tool:'exec'},{tool:'session_status',args:{model:'change'}},
    {tool:'get_goal',args:{sessionKey:'other'}},{tool:'workboard_stats',args:{board:'other'}},
    {tool:'v_map',args:{action:'find',near:'x',query:'y',at:{lat:1,lng:1}}},{tool:'v_map',args:{action:'find',query:'cafe'}},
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
    assert.equal((await f.run({tool:'session_status'})).ok,false);
  }
  assert.equal(f.state.leases,f.state.released);
  await f.service.authorizeMedia(sessionKey);
  await assert.rejects(f.service.authorizeMedia('other'));
  f.tools.pop();f.tools.splice(f.tools.findIndex(x=>x.id==='exec'),1);
  await assert.rejects(f.service.authorizeMedia(sessionKey));
});

test('mis-scoped or ambiguous declarations never grant rights, including after a warm lookup',async()=>{
  const f=setup();
  f.tools.push({id:'exec',source:'core'},{id:'process',source:'core'},fresh('public_read'),
    {...fresh('bad_tags'),tags:'not-public-not-read-only'});
  await f.run({query:'*'});
  await f.service.authorizeMedia(sessionKey);
  assert.equal((await f.run({tool:'bad_tags'})).ok,false);
  f.state.catalog=structuredClone(f.tools);
  f.tools.shift();
  await assert.rejects(f.service.authorizeMedia(sessionKey));
  f.state.catalog.push(fresh('public_read'));
  assert.equal((await f.run({tool:'public_read'})).ok,false);
  f.state.catalog.pop();
  f.state.catalogAgent='foreign';
  assert.equal((await f.run({tool:'public_read'})).ok,false);
  assert.equal(f.state.runs,0);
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
  f.skills.push(guide('colours'),{...guide('staff'),disabled:true});
  f.tools.push(fresh('colour_match'),{...fresh('private_data'),risk:'high'});
  f.state.time+=61000;
  await writeFile(main,linkText+' colour_match private_data [palette](../colours/SKILL.md) [other](../staff/SKILL.md)');
  const paired=await f.run({skill:'design'});
  assert.deepEqual(paired.relatedSkills,['colours']);
  assert.deepEqual(paired.callable.map(item=>item.tool),['colour_match']);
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
