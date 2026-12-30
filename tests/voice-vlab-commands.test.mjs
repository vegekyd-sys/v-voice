import {test} from 'node:test';
import assert from 'node:assert/strict';
import {commandDirectory} from '../scripts/candidate/vlab-commands.mjs';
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
function library(commands,{catalog=true}={}) {
  const a={enabled:true,granted:true,catalog,logs:[]};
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
const inventory=[{program:'printer',usage:'A project device'}];
const decline=async()=>({ok:false,status:'denied'});
const argv=['printer','send','--title','Private notes','--body','Hello\nworld'];
const call=argv=>({argv});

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
  const a=library(commandDirectory([],decline,terminal));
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
  const a=library(commandDirectory(inventory,decline,terminal));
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
  const restricted=createLibrary({sessionKey,client,enter:offline,commands:commandDirectory([],decline,terminal)});
  const ask=restricted.openLibrary(sessionKey,()=>{},{});
  assert.equal((await ask({query:bin},signal(),'test')).bash,undefined);
  assert.deepEqual(asked,[]);
});

test('terminal completion offers mounted binaries only, never an implicit alias or a host command',async t=>{
  const bins=new Set(['printer','printenv','profile-check','prune','print-file','present','project','program','copy']);
  const a=library(commandDirectory(inventory,decline,bins));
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

test('a multilingual query recovers the program without ever dispatching a mixed request',async()=>{
  let count=0;
  const programs=[{program:'plotter',usage:'画图仪 Plotter'}];
  const a=library(commandDirectory(programs,async()=>{count++;return {ok:true};}));
  const query='画图仪 waveform';
  const reply=await a.ask({query,tool:null,skill:null,argv:[''],args:null,offset:null,separate:null});
  assert.deepEqual(reply.commands.programs,programs);
  assert.equal(reply.ok,true);
  assert.deepEqual((await a.ask({query:'unlisted'})).deviceNames,['plotter']);
  assert.deepEqual((await a.ask({skill:'plotter'})).commands.programs,programs);
  for (const extra of [{argv:['plotter','run']},{tool:'exec'},{args:{private:true}},{separate:true}]) {
    const mixed=await a.ask({query,...extra});
    assert.equal(mixed.ok,false);
    assert.equal(mixed.submission,'not-submitted');
    assert.equal(mixed.retryable,true);
    assert.deepEqual(mixed.commands.programs,programs);
  }
  assert.equal((await a.ask({query,callerId:'other'})).commands,undefined);
  assert.equal((await a.ask({argv:['plotter','run'],tool:null})).ok,false);
  assert.equal(count,0);
  assert.doesNotMatch(JSON.stringify(a.logs),/waveform|plotter|private/u);
  const b=library(commandDirectory(programs,decline),{catalog:false});
  assert.equal((await b.ask({query,tool:'exec'})).commands,undefined);
});

test('the live directory forwards new subcommands, even without a matching guide, and has no action grammar',async()=>{
  const calls=[];
  const a=library(commandDirectory(inventory,async input=>{
    calls.push(input);
    return {ok:true,result:'device answer'};
  }));
  const entry=(await a.ask({query:'printer'})).commands.programs[0];
  assert.deepEqual(entry,inventory[0]);
  assert.match((await a.ask({query:'printer'})).scope,/--help/);
  a.enabled=false;a.turn=1;
  const first=['printer','future','build','--aspect','3x5'];
  const second=[...first.slice(0,-1),'tall'];
  assert.equal((await a.ask(call(first))).ok,true);
  await a.ask({...call(second),separate:true});
  a.turn=2;
  await a.ask(call(second));
  a.turn=3;
  await a.ask({...call(first),separate:true});
  assert.deepEqual(calls.map(c=>c.argv),[first,second,second,first]);
  assert.equal(new Set(calls.slice(0,3).map(c=>c.scope)).size,1);
  assert.notEqual(calls[0].scope,calls[3].scope);
  for (const bad of [{scope:'other'},{account:'me'},{program:'else'},{separate:'true'}])
    assert.equal((await a.ask({...call(first),...bad})).ok,false);
  assert.equal(calls.length,4);
});
