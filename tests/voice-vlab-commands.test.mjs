import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {commandRegistry,ownerCommandServer} from '../scripts/candidate/vlab-commands.mjs';
import {webProviders} from '../scripts/candidate/vlab-providers.mjs';
import {createLibrary} from '../scripts/candidate/vlab-tools.mjs';
import {labGateway} from '../scripts/candidate/vlab-gateway.mjs';
import {createVoiceMediaCli,mediaArgv,mediaCommandFromArgv,validateMediaArgv,mediaCommandUsage} from '../lab/realtime-direct-tools/media-cli.mjs';

const agentId='makaron',sessionKey='agent:makaron:explicit:vlab-dev-voice-d-test';
const shell=fn=>({request:fn,stop(){},ready:true});
const groups=(runtime=true)=>[
  {id:'web',tools:[{id:'web_search',source:'core'},{id:'web_fetch',source:'core'}]},
  {id:'runtime',tools:runtime ? ['exec','process'].map(id=>({id,source:'core'})):[]},
];
const signal=()=>new AbortController().signal;
const offline=()=>assert.fail('Shared mutation or shared lease attempted');
const skill={name:'atlas-print',eligible:true,modelVisible:true,description:'Print a report',requirements:{bins:['printer']},
  source:'openclaw-workspace',filePath:'/lab/workspace/w1/skills/atlas-print/SKILL.md'};
const report={agentId,workspaceDir:'/lab/workspace/w1',managedSkillsDir:'/lab/state/skills'};
async function install(t) {
  const home=await mkdtemp(join(tmpdir(),'voice-printer-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const program=join(home,'printer');
  await writeFile(program,'#!/usr/bin/env node\n'+
    "const fs=require('fs');const input=fs.readFileSync(0,'utf8');"+
    "console.log(JSON.stringify({identity:'lab',data:{title:process.argv[4],size:input.length,role:process.argv.at(-1),"+
    "isolated:process.cwd()===fs.realpathSync(process.env.HOME)&&!process.env.VOICE_WORKSPACE_SOCKET&&!process.env.MAKARON_API_KEY,hidden:'internal'}}))",
    {mode:0o700});
  return {program,usage:'printer send --title TEXT --body MARKDOWN',rules:[{
    prefix:['send'],flags:{'--title':'text','--body':'markdown'},fixed:{'--as':'lab'},required:['--title','--body'],
    write:true,identity:'lab',returns:['data.title','data.role','data.size','data.isolated'],requiredReturns:['data.title']
  }]};
}
function library(commands) {
  const a={enabled:true,granted:true,catalog:true,logs:[]};
  const client=shell(async(method,scope)=>{
    assert.equal(scope.agentId,agentId);
    if (method==='skills.status') return {...report,skills:a.enabled?[skill]:[]};
    if (method==='tools.catalog') return {agentId,groups:groups(a.catalog)};
    assert.equal(method,'tools.effective');
    assert.equal(scope.sessionKey,sessionKey);
    return {agentId,groups:groups(a.granted)};
  });
  const service=createLibrary({sessionKey,client,enter:offline,commands});
  a.steps=[];
  const open=()=>service.openLibrary(sessionKey,log=>a.logs.push(log),{turn:()=>a.turn,progress:(id,stage)=>a.steps.push([id,stage])});
  const invoke=open();
  return Object.assign(a,{open,service,ask:input=>invoke(input,signal(),'test')});
}
const argv=['printer','send','--title','Private notes','--body','Hello\nworld'];
const call=argv=>({argv});

test('new binary named by a live skill is discoverable and executable with no Voice tool schema',async t=>{
  const a=library(await commandRegistry([await install(t)]));
  assert.equal(a.service.openLibrary(sessionKey,()=>{}),undefined);
  assert.throws(()=>a.service.openLibrary('foreign',()=>{},{}));
  const hit=await a.ask({query:'atlas-print'});
  assert.equal(hit.commands.programs[0].program,'printer');
  assert.ok(hit.commands.argv);
  const result=await a.ask(call(argv));
  assert.deepEqual(result,{ok:true,result:{'data.title':'Private notes','data.size':11,'data.role':'lab','data.isolated':true}});
  assert.doesNotMatch(JSON.stringify(a.logs),/Private notes|Hello|internal/);
  assert.doesNotMatch(JSON.stringify(result),/internal/);
  for (const key of ['granted','catalog','enabled']) {
    a[key]=false;
    assert.equal((await a.ask(call(argv))).ok,false,key);
    a[key]=true;
  }
  assert.equal((await a.ask({tool:'printer',args:{argv}})).ok,false);
  assert.deepEqual(a.steps,[['test','document']]);
});

test('command grants reject authority fields, shell input, disguised file access and other operations',async t=>{
  let calls=0;
  const grant=await install(t);
  const a=library(await commandRegistry([grant],async()=>{calls++;return {ok:true,raw:{}};}));
  for (const input of [
    {argv,tool:'exec'},{argv,env:{HOME:'/'}},
    {...call(argv),sessionKey:'foreign'},call([...argv,'--as','someone']),call([...argv,'--title','test']),
    call(['sh','-c','other']),call(['printer','undeclared','--help']),call([grant.program,...argv.slice(1)]),
    call([...argv,'--output','x']),call([...argv,'--profile','other']),call(['printer','send']),
    ...['@./config','![local](file:///a)','<img src="x">','A\0B',''].map(x=>call([...argv.slice(0,-1),x]))
  ]) assert.equal((await a.ask(input)).ok,false);
  assert.equal(calls,0);
  await assert.rejects(commandRegistry([{...grant,credential:{source:'app',file:'../oops'}}]));
  await assert.rejects(commandRegistry([grant,grant]));
});

test('a lost write receipt cannot count as success or spend another write on the same request',async t=>{
  let count=0;
  const a=library(await commandRegistry([await install(t)],async()=>{
    count++;
    return {ok:true,raw:{identity:'lab',data:{size:10}}};
  }));
  a.turn=1;
  const other=call([...argv.slice(0,-1),'Different']);
  const replies=await Promise.all([a.ask(call(argv)),a.ask(other)]);
  assert.equal(count,1);
  assert.ok(replies.every(r=>!r.ok && r.status==='unknown'));
  a.turn=2;
  await a.ask(call(argv));
  assert.equal(count,1);
  await a.ask(other);
  assert.equal(count,2);
});

test('one turn can write distinct bodies, never reusing the receipt of a different payload',async t=>{
  const bodies=[];
  const a=library(await commandRegistry([await install(t)],async(_,p)=>{
    bodies.push(p.body);
    return {ok:true,raw:{identity:'lab',data:{title:'receipt '+bodies.length}}};
  }));
  a.turn=12;
  const other=call([...argv.slice(0,-1),'Complete version']);
  const retry=call([...argv.slice(0,2),'--as','lab',...argv.slice(4),...argv.slice(2,4)]);
  const receipts=await Promise.all([call(argv),other,retry,other].map(a.ask));
  assert.deepEqual(receipts.map(r=>r.result['data.title']),['receipt 1','receipt 2','receipt 1','receipt 2']);
  assert.deepEqual(bodies,[argv.at(-1),'Complete version']);
  a.turn++;
  assert.deepEqual(await a.ask(other),receipts[1]);
  assert.equal(bodies.length,2);
  assert.equal((await a.open()(other,signal(),'fresh')).result['data.title'],'receipt 3');
});

test('only a known non-submission is retryable, even when a queued write loses its receipt',async t=>{
  let calls=0;
  const a=library(await commandRegistry([await install(t)],async()=>{
    if (++calls===1) return {ok:false,status:'not-started',submission:'not-submitted'};
    if (calls===2) return {ok:true,raw:{identity:'lab',data:{title:'first'}}};
    throw Error('timed out');
  }));
  a.turn=1;
  assert.equal((await a.ask(call(argv))).ok,false);
  const other=call([...argv.slice(0,-1),'Second']);
  const [first,lost]=await Promise.all([a.ask(call(argv)),a.ask(other)]);
  assert.equal(first.result['data.title'],'first');
  assert.equal(lost.status,'unknown');
  a.turn++;
  assert.equal((await a.ask(other)).status,'unknown');
  assert.equal(calls,3);
});

test('search and fetch use the registered OpenClaw provider with a busy lab, and lose access on live denial',async()=>{
  let allowed=true,calls=0,attempts=0,submissions=0;
  const provider={id:'example',createTool:()=>({execute:async ({query})=>{
    calls++;
    return {query,results:[{title:'reference',url:'https://example.com'}]};
  }})};
  const plugin={register(api){api.registerWebSearchProvider(provider);api.registerWebFetchProvider(provider);}};
  const providers=webProviders(plugin,{web_search:'example',web_fetch:'example'});
  const connect=async()=>shell(async(method,input)=>{
    if (method==='tools.invoke') submissions++;
    if (method==='tools.catalog') return {agentId,groups:groups()};
    assert.equal(method,'tools.effective');
    assert.equal(input.sessionKey,sessionKey);
    return {agentId,groups:allowed?groups():[]};
  });
  const lease=async()=>{attempts++;throw Error('busy');};
  const lab=await labGateway({port:24993,sessionKey,token:'test',lookups:true,library:'test',projects:{},connect,lease,providers});
  const lookup=()=>lab.request('tools.invoke',{agentId,sessionKey,name:'web_search',args:{query:'example'}});
  const r=await lookup();
  assert.equal(r.output.details.externalContent.untrusted,true);
  assert.deepEqual(JSON.parse(r.output.content[0].text),r.output.details);
  const ask=lab.openLibrary(sessionKey,()=>{});
  const q={tool:'web_search',args:{query:'example'}};
  // The standard web operation can work while the shared lab is busy.
  // An explicit OpenClaw invocation must still go to the Gateway.
  assert.equal(attempts,0);
  assert.equal((await ask(q,signal(),'search')).submission,'not-submitted');
  assert.deepEqual([attempts,submissions],[1,0]);
  for (const url of ['http://example.com','https://127.0.0.1','https://user@example.com','https://[::1]/','https://a.local/']) {
    assert.equal((await ask({tool:'web_fetch',args:{url}},signal(),'fetch')).ok,false);
  }
  allowed=false;
  assert.equal((await lookup()).ok,false);
  assert.equal((await ask(q,signal(),'search')).ok,false);
  assert.equal(calls,1);
  lab.stop();
});

test('only the explicitly configured media runner accepts live catalog options, with references still bound',()=>{
  const model='new-model';
  const catalog={video:[{model,resolutions:['720p'],minSeconds:5,maxSeconds:10}]};
  const args=['makaron','video','create','--image','v','--video-model',model,'--duration','5',
    '--video-resolution','720p','--script',"Let's go <<<media_1>>>"];
  const command=mediaCommandFromArgv(args);
  const decoded=mediaArgv(command);
  assert.deepEqual(decoded,args.slice(1));
  assert.throws(()=>validateMediaArgv(decoded));
  assert.throws(()=>validateMediaArgv(decoded,catalog),/HTTPS/);
  decoded[3]='https://cdn.test/picture.jpg';
  assert.equal(validateMediaArgv(decoded,catalog).flags['video-model'],model);
  for (const option of ['1080p','--account','other']) assert.throws(()=>validateMediaArgv(decoded.map(x=>x==='720p'?option:x),catalog));
  for (const id of ['https://example.com','camera','/etc/hosts']) assert.throws(()=>mediaCommandFromArgv(args.map(x=>x==='v'?id:x)));
});

test('a workstation enforces its own command grant and returns only the projected receipt',async t=>{
  const grant=await install(t);
  const socket=join(await mkdtemp(join(tmpdir(),'vc-')),'s.sock');
  t.after(()=>rm(dirname(socket),{recursive:true,force:true}));
  const calls=[];
  const server=await ownerCommandServer(grant,async(b,p)=>{
    assert.equal(b,grant);
    calls.push(p);
    return {ok:true,raw:{identity:'lab',data:{title:'Receipt',size:3,password:'SECRET'}}};
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(socket,resolve));
  t.after(()=>server.close());
  const client=async binding=>library(await commandRegistry([{...binding,socket}]));
  const scoped=await commandRegistry([{...grant,socket,usage:'仅可创建私有文件。参数说明。'}]);
  assert.equal(scoped.limits,'仅可创建私有文件');
  const {service}=library(scoped);
  assert.equal(service.openLibrary(sessionKey,()=>{},{turn:()=>1}).limits,scoped.limits);
  assert.equal((await commandRegistry([{...grant,socket,usage:'项目'.repeat(60)}])).limits,'');
  assert.equal((await commandRegistry([grant])).limits,'');
  const a=await client(grant);
  const [one,two]=await Promise.all([a.ask(call(argv)),a.ask(call(argv))]);
  assert.deepEqual(one,{ok:true,result:{'data.title':'Receipt','data.size':3}});
  assert.deepEqual(two,one);
  assert.equal(calls.length,1);
  assert.equal(calls[0].body,'Hello\nworld');
  assert(!JSON.stringify([a.logs,one]).includes('SECRET'));
  // An accidental wider grant on the caller cannot add a new operation.
  const changed=await client({...grant,rules:[{...grant.rules[0],prefix:['read']}]});
  assert.equal((await changed.ask(call(['printer','read',...argv.slice(2)]))).ok,false);
  assert.equal(calls.length,1);
  await new Promise(resolve=>server.close(resolve));
  assert.equal((await (await client(grant)).ask(call(argv))).status,'offline');
  await assert.rejects(client({...grant,credential:{variable:'ACCOUNT_KEY',source:'other'}}));
  await assert.rejects(ownerCommandServer({...grant,socket},()=>{}));
});

test('the device and the caller must both approve the identity and the receipt',async t=>{
  const grant=await install(t);
  const socket=join(await mkdtemp(join(tmpdir(),'vc-')),'s.sock');
  t.after(()=>rm(dirname(socket),{recursive:true,force:true}));
  const server=await ownerCommandServer(grant,async()=>({ok:true,raw:{identity:'other',data:{title:'wrong'}}}));
  await new Promise((resolve,reject)=>server.once('error',reject).listen(socket,resolve));
  t.after(()=>server.close());
  const a=library(await commandRegistry([{...grant,socket}]));
  assert.equal((await a.ask(call(argv))).status,'unknown');
});

test('read-only subcommand discovery is separately authorized and never admits arbitrary argv',async t=>{
  const grant=await install(t);
  const ran=[];
  const a=library(await commandRegistry([{...grant,subcommandHelp:true}],async(g,p,s,help)=>{
    ran.push({args:p.args,help});return {ok:true,result:'doc'};
  }));
  assert.equal((await a.ask(call(['printer','layout','size','--help']))).ok,true);
  for(const args of [['layout'],['layout','admin=1','--help'],['--profile','other','--help'],['../exec','--help']])
    assert.equal((await a.ask(call(['printer',...args]))).ok,false);
  assert.deepEqual(ran,[{args:['layout','size','--help'],help:true}]);
});

test('the live catalog rejects a mismatched option before creating a board job, with the available values',()=>{
  const model='new-video';
  const catalog={video:[{model,minSeconds:4,maxSeconds:10,resolutions:['480p','1080p']}]};
  const runner=createVoiceMediaCli({environment:{MAKARON_API_KEY:'fixture'},catalog});
  const command=['makaron','video','create','--video-model',model,'--duration','5','--image','v','--script','Start'];
  assert.throws(()=>runner.prepare([...command,'--video-resolution','720p']),/480p、1080p/u);
  assert.throws(()=>runner.prepare(command.map(x=>x==='5'?'12':x)),/4 到 10/u);
  assert.throws(()=>runner.prepare(command.map(x=>x==='v'?'https:\/\/example.com':x)));
  assert.match(runner.prepare([...command,'--video-resolution','480p']),/--image v/u);
  assert.equal(createVoiceMediaCli({environment:{MAKARON_API_KEY:'fixture'}}).prepare,undefined);
});

test('a newly discovered local dependency runs only through the isolated terminal',async()=>{
  const terminal=new Set(['printer']);
  const a=library(await commandRegistry([],()=>assert.fail('unexpected host launch'),terminal));
  const reply=await a.ask({query:'printer'});
  assert.equal(reply.matches[0].skill,skill.name);
  assert.deepEqual(reply.bash.programs,['printer']);
  assert.equal(reply.commands,undefined);
  assert.equal((await a.ask(call(argv))).ok,false);
  a.enabled=false;
  const after=await a.ask({query:'printer'});
  assert.deepEqual(after.matches,[]);
  assert.deepEqual(after.bash.programs,['printer']);
  assert.equal((await a.ask({query:skill.name})).bash,undefined);
  terminal.delete('printer');
  assert.equal((await a.ask({query:'printer'})).bash,undefined);
});

test('a valid option uses the catalog limits, including a duration outside the fast preset',()=>{
  const argv=['video','create','--script','draft','--video-model','new-provider','--duration','3'];
  const row={model:'new-provider',minSeconds:3,maxSeconds:20,resolutions:['720p']};
  for (const seconds of ['3','20']) assert.equal(validateMediaArgv([...argv.slice(0,-1),seconds],{video:[row]}).flags.duration,seconds);
  for (const seconds of ['2','21','3.5','NaN','1e1']) assert.throws(()=>validateMediaArgv([...argv.slice(0,-1),seconds],{video:[row]}));
  assert.throws(()=>validateMediaArgv(argv,{video:[{model:row.model}]}));
  assert.throws(()=>validateMediaArgv(argv.map(x=>x===row.model?'fal-h3-max':x)));
});

test('grant scope is visible with the skill, on help and on refusal without launching the full program',async t=>{
  const grant=await install(t);
  const a=library(await commandRegistry([grant],()=>assert.fail('help must not invoke this account')));
  const hit=await a.ask({query:'atlas-print'});
  const offered=hit.commands.programs[0];
  assert.match(hit.scope,/commands\.programs\[\]\.allowed/u);
  assert.deepEqual(offered.allowed,['send --title text --body markdown']);
  assert.doesNotMatch(JSON.stringify(hit),/--as|--profile/);
  const help=await a.ask(call(['printer','send','--help']));
  assert.deepEqual(help.result.allowed,offered.allowed);
  const fail=await a.ask(call(['printer','send','--title','A']));
  assert.equal(fail.submission,'not-submitted');
  assert.deepEqual(fail.allowed,offered.allowed);
  assert.equal(fail.retryable,true);
});

test('a command handler owns its option schema, never the retry policy for an unknown result',async t=>{
  const grant=await install(t);
  const binding={...grant,rules:[{prefix:['poster'],handler:'render'}]};
  const commands=await commandRegistry([binding],()=>assert.fail('unexpected launch'),new Set(),{render:([name])=>name+' --format VALUE'});
  const options=commands.list([{skill:'atlas-print',bins:['printer']}])[0].allowed;
  assert.deepEqual(options,['poster --format VALUE']);
  for (const sent of [true,false]) {
    const invoke=commands.forCall({render:async()=>sent?{ok:false,status:'unknown'}:
      {ok:false,status:'not-started',submission:'not-submitted',error:'Choose a format'}});
    const r=await invoke({argv:['printer','poster']},[{bins:['printer']}],signal());
    assert.equal(r.retryable,sent?undefined:true);
    assert.deepEqual(r.allowed,sent?undefined:options);
  }
});

test('catalogue creation exposes only validated output options, never arbitrary audio or input files',()=>{
  const catalog={video:[{model:'new-video',minSeconds:4,maxSeconds:8,resolutions:['480p']}]};
  const command=['video','create','--video-model','new-video','--script','waves','--aspect','16:9'];
  const usage=mediaCommandUsage(['video','create']);
  for (const flag of ['--generated-audio','--no-generated-audio']) {
    const r=validateMediaArgv([...command,flag],catalog);
    assert(usage.includes(flag));
    assert.equal(r.flags.aspect,'16:9');
    assert.equal(r.flags[flag.slice(2)],true);
    assert.throws(()=>validateMediaArgv([...command,flag,flag],catalog));
  }
  for (const extra of [['--audio','file'],['--generated-audio','true'],['--no-generated-audio','--generated-audio'],
    ['--wait'],['--out','elsewhere']]) assert.throws(()=>validateMediaArgv([...command,...extra],catalog));
  assert.throws(()=>validateMediaArgv(command.map(x=>x==='16:9'?'0:9':x),catalog));
  assert.throws(()=>validateMediaArgv(command.map(x=>x==='new-video'?'fal-h3-max':x)));
});

test('an exact project CLI lookup works without a matching skill or a new host permission',async t=>{
  const bin='unlisted-utility';
  const asked=[];
  const terminal={has(n){asked.push(n);return [bin,'printer'].includes(n)}};
  const a=library(await commandRegistry([await install(t)],offline,terminal));
  await a.ask({query:'制作图表'});
  assert.deepEqual(asked,[]);
  const hit=await a.ask({query:bin});
  assert.deepEqual(hit.bash.programs,[bin]);
  assert.equal(hit.commands,undefined);
  assert.equal(hit.skillNames,undefined);
  assert.match(hit.bash.usage,/无网络/);
  assert.equal((await a.ask(call([bin,'--help']))).ok,false);
  for(const query of ['../'+bin,bin+' --help','/'+bin,'*','printer']){
    const r=await a.ask({query});
    assert.equal(r.bash,undefined);
  }
  // A broad search can independently surface the guide's declared name.
  assert.deepEqual(asked.filter(n=>n!==skill.name),[bin]);
  asked.length=0;
  const client=shell(async method=>method==='skills.status'?{...report,skills:[]}:{agentId,groups:groups(false)});
  const restricted=createLibrary({sessionKey,client,enter:offline,commands:await commandRegistry([],offline,terminal)});
  const ask=restricted.openLibrary(sessionKey,()=>{},{});
  assert.equal((await ask({query:bin},signal(),'test')).bash,undefined);
  assert.deepEqual(asked,[]);
});

test('terminal completion offers mounted binaries only, never an implicit alias or a host command',async t=>{
  const bins=new Set(['printer','printenv','profile-check','prune','print-file','present','project','program','copy']);
  const a=library(await commandRegistry([await install(t)],offline,bins));
  const r=await a.ask({query:'pr'});
  assert.equal(r.bash.programs.length,6);
  assert.ok(r.bash.programs.includes('printenv'));
  assert.ok(!r.bash.programs.includes('printer'));
  assert.equal(a.logs.at(-1).localCount,6);
  assert.equal((await a.ask(call(['pr','--help']))).ok,false);
  assert.equal((await a.ask({query:'c'})).bash,undefined);
  assert.deepEqual((await a.ask({query:'copy'})).bash.programs,['copy']);
  assert.equal((await a.ask({query:'../pr'})).bash,undefined);
  assert.deepEqual((await a.ask({query:'PR'})).bash, r.bash);
  assert.deepEqual((await a.ask({query:'CoPY'})).bash.programs, ['copy']);
  assert.equal((await a.ask(call(['CoPY','--help']))).ok,false);
});
