import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createMediaAccounts,mediaAccountFailure,mediaAccountScope} from './media-accounts.mjs';
import {createVoiceMediaCli,mediaArgv,validateMediaArgv,cameraEdit} from './media-cli.mjs';

test('CLI arguments preserve quoted user content but cannot run shell or other commands',()=>{
  assert.deepEqual(mediaArgv(`makaron edit --image-model gpt-image-2.6-flare 'a cat; $(touch /tmp/bad) "hello"'`),['edit','--image-model','gpt-image-2.6-flare','a cat; $(touch /tmp/bad) "hello"']);
  for(const command of ['makaron edit x; touch /tmp/bad','makaron edit $(whoami)','makaron edit `id`','makaron edit x | cat','makaron edit x\nwhoami','sh -c makaron','makaron edit "unclosed'])assert.throws(()=>mediaArgv(command));
  for(const argv of [['edit','--image-model','gpt-image-2.5-flare','x'],['edit','--image-model','wan2.7-image','x'],['edit','--image-model','gemini-2.1','x'],['chat','hello'],['edit','--image-model','openai','x'],['edit','--image-model','gpt-image-2.6-flare','--out','/tmp/a','x'],['edit','--image-model','gpt-image-2.6-flare','--image','/etc/passwd','x'],['video','create','--video-model','fal-h3-max','--duration','99','--script','x'],['video','status','task','--wait'],['create','--title','empty']])assert.throws(()=>validateMediaArgv(argv));
});
test('image-to-video requires valid media references before any subprocess or charge',async t=>{
 const {runner}=await fixture(t);
 const prefix="makaron video create --video-model fal-h3-max --image 'https://cdn.example/image.png' --script ";
 await assert.rejects(runner.execute(prefix+"'animate <<<media_2>>>'"),error=>{assert.match(error.message,/本地校验未提交、未扣费/);assert.equal(error.submission,'not-submitted');assert.equal(error.code,'invalid_arguments');return true;});
 await assert.rejects(runner.execute("makaron video create --video-model fal-h3-max --script 'animate <<<media_1>>>'"),/本地校验未提交、未扣费/);
 await assert.rejects(runner.execute('makaron video status task-123'),/本通话/);
 assert.equal((await runner.execute(prefix+"'animate <<<media_1>>>'")).isError,false);
 assert.equal((await runner.execute('makaron video status task-123')).isError,false);
});
async function fixture(t,opts={}){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'media-cli-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const binary=path.join(root,'makaron');
 await fs.writeFile(binary,`#!${process.execPath}\n`+`import fs from 'node:fs';\nconst a=process.argv.slice(2);\nif(a.includes('hang')){console.log('started');setInterval(()=>{},100);}\nelse if(a.includes('fail')){console.error(process.env.MAKARON_API_KEY);process.exitCode=2;}\nelse if(a[0]==='edit'){fs.writeFileSync(a[a.indexOf('--out')+1].replace(/png$/, 'jpg'),'image');console.log('image generated');}\nelse if(a[0]==='create')console.log('https://cdn.example/image.png');\nelse if(a[1]==='create')console.log('Task ID: task-123');\nelse console.log('https://cdn.example/video.mp4');\nif(process.env.UNRELATED_SECRET)throw Error('unrelated secret leaked');`,{mode:0o700});
 const cli=createVoiceMediaCli({binary,baseDirectory:root,completeMedia:false,environment:{PATH:process.env.PATH,MAKARON_API_KEY:'fixture-private-key',UNRELATED_SECRET:'must-not-inherit'},...opts});
 return {cli,runner:await cli.forCall(),root};
}
test('real subprocess enforces per-call file/task ownership, idempotency, exit code and secret filtering',async t=>{
 const {runner,cli}=await fixture(t);const other=await cli.forCall();
 const command=`makaron edit --image-model gpt-image-2.6-flare 'moon'`;
 const [one,two]=await Promise.all([runner.execute(command),runner.execute(command)]);
 assert.equal(one,two);assert.equal(one.isError,false);
 const file=one.content[0].text.match(/Image file: (.*)/u)[1];assert(file.endsWith('.jpg'));
 assert.equal((await runner.execute(`makaron create --image '${file}' --title 'Moon'`)).isError,false);
 await assert.rejects(other.execute(`makaron create --image '${file}'`),/本通话/);
 await assert.rejects(runner.execute('makaron create --image /etc/passwd'),/本通话/);
 await runner.execute(`makaron video create --video-model fal-h3-max --duration 5 --script 'rotate'`);
 assert.equal((await runner.execute('makaron video status task-123')).isError,false);
 await assert.rejects(other.execute('makaron video status task-123'),/本通话/);
 const failure=await runner.execute(`makaron edit --image-model gpt-image-2.6-flare 'fail'`);
 assert.equal(failure.isError,true);assert.equal(failure.details.exitCode,2);assert(!JSON.stringify(failure).includes('fixture-private-key'));
 assert.equal(await runner.execute(`makaron edit --image-model gpt-image-2.6-flare 'fail'`),failure);
});
test('cancellation and timeout wait for process exit and do not resubmit uncertain generation',async t=>{
 const {runner}=await fixture(t,{timeoutMs:80});
 const result=await runner.execute(`makaron edit --image-model gpt-image-2.6-flare 'hang'`);
 assert.equal(result.isError,true);assert(result.details.exitSignal);assert.match(result.content[0].text,/超时/);
 assert.equal(result.details.submission,'unknown');assert.equal(result.details.retryable,false);
 const {runner:second}=await fixture(t);const controller=new AbortController();
 const pending=second.execute(`makaron edit --image-model gpt-image-2.6-flare 'hang'`,controller.signal);
 setTimeout(()=>controller.abort(),100);const aborted=await pending;
 assert.equal(aborted.isError,true);assert(aborted.details.exitSignal);assert.match(aborted.content[0].text,/中止/);
});
test('one video status call follows the same rendering task through to its playable result',async t=>{
 const {runner,root}=await fixture(t,{pollIntervalMs:10});
 await runner.execute("makaron video create --video-model fal-h3-max --script 'rotate'");
 const counter=path.join(root,'queries');
 await fs.writeFile(path.join(root,'makaron'),`#!${process.execPath}\n`+`import fs from 'node:fs';const args=process.argv.slice(2);if(JSON.stringify(args)!==JSON.stringify(['video','status','task-123']))process.exit(9);const p=${JSON.stringify(counter)};const n=fs.existsSync(p)?Number(fs.readFileSync(p))+1:1;fs.writeFileSync(p,String(n));console.log(n<3?'FAL H3 Max video is rendering.':'Video ready: https://cdn.example/final.mp4');`,{mode:0o700});
 const result=await runner.execute('makaron video status task-123');
 assert.equal(result.isError,false);assert.match(result.content[0].text,/final.mp4/);assert.equal(await fs.readFile(counter,'utf8'),'3');
});
test('cancelling a pending video wait stops polling without creating another task',async t=>{
 const {runner,root}=await fixture(t,{pollIntervalMs:500});
 await runner.execute("makaron video create --video-model fal-h3-max --script 'rotate'");
 const counter=path.join(root,'queries');
 await fs.writeFile(path.join(root,'makaron'),`#!${process.execPath}\n`+`import fs from 'node:fs';if(process.argv[3]!=='status')process.exit(9);fs.writeFileSync(${JSON.stringify(counter)},'queried');console.log('FAL H3 Max video is rendering.');`,{mode:0o700});
 const controller=new AbortController(),pending=runner.execute('makaron video status task-123',controller.signal);
 while(true){try{await fs.stat(counter);break;}catch{await new Promise(r=>setTimeout(r,5));}}
 setTimeout(()=>controller.abort(),50);
 await assert.rejects(pending,/abort/iu);
});
test('CLI capability requires an explicitly supplied existing key',()=>assert.equal(createVoiceMediaCli({environment:{}}),null));

test('one image operation returns a URL and never exposes a file-save step to the model',async t=>{
 const {runner,root}=await fixture(t,{completeMedia:true});
 const result=await runner.execute("makaron edit --image-model gpt-image-2.6-flare 'moon'");
 assert.deepEqual(result.media,{kind:'image',url:'https://cdn.example/image.png'});
 assert.doesNotMatch(JSON.stringify(result),/Image file:|voice-media-|Saved to:/);
 const dir=(await fs.readdir(root)).find(x=>x.startsWith('voice-media-'));
 const receipts=await Promise.all((await fs.readdir(path.join(root,dir))).filter(x=>x.startsWith('receipt-')).map(x=>fs.readFile(path.join(root,dir,x),'utf8').then(JSON.parse)));
 assert.deepEqual(receipts.map(r=>r.operation).sort(),['create','edit']);
 const reordered=await runner.execute("makaron edit 'moon' --image-model gpt-image-2.6-flare");
 assert.equal(reordered,result);
});
test('one video operation polls its original task; status questions and concurrent rephrasing cannot spend again',async t=>{
 const {runner,root}=await fixture(t,{completeMedia:true,pollIntervalMs:1});
 const log=path.join(root,'invocations');
 await fs.writeFile(path.join(root,'makaron'),`#!${process.execPath}\nimport fs from 'node:fs';const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},a.join(' ')+'\\n');if(a[1]==='create')console.log('Task ID: task-123');else console.log('https://cdn.example/video.mp4');`,{mode:0o700});
 const first=runner.execute("makaron video create --video-model fal-h3-max --script 'animate'");
 const second=runner.execute("makaron video create --video-model fal-h3-max --script 'animate differently'");
 assert.equal(first,second);
 const result=await first;
 assert.deepEqual(result.media,{kind:'video',url:'https://cdn.example/video.mp4',taskId:'task-123'});
 assert.equal(await runner.execute("makaron video create --video-model fal-h3-max --script 'again'",undefined,{reuseExisting:true}),result);
 assert.equal((await fs.readFile(log,'utf8')).trim().split('\n').length,2);
});
test('a status-only question with no original task cannot start a generation',async t=>{
 const {runner}=await fixture(t,{completeMedia:true});
 const result=await runner.execute("makaron video create --video-model fal-h3-max --script 'animate'",undefined,{reuseExisting:true});
 assert.equal(result.isError,true);assert.equal(result.details.status,'not-started');
});

test('a successful CLI exit without a confirmed media URL cannot mean generation completed',async t=>{
 const {runner,root}=await fixture(t,{completeMedia:true});
 await fs.writeFile(path.join(root,'makaron'),`#!${process.execPath}\n`+`if(process.argv[3]==='create')console.log('Task ID: task-123');else console.log('Received');`,{mode:0o700});
 const result=await runner.execute("makaron video create --video-model fal-h3-max --script 'animate'");
 assert.equal(result.details.status,'unconfirmed');
 assert.equal(result.details.taskId,'task-123');
 assert.equal(result.media,undefined);
});

test('a failed reference cannot become a second text-to-video submission in the same human turn',async t=>{
 const {runner,root}=await fixture(t,{completeMedia:true});
 const log=path.join(root,'submissions');
 await fs.writeFile(path.join(root,'makaron'),`#!${process.execPath}\nimport fs from 'node:fs';fs.appendFileSync(${JSON.stringify(log)},'submit\\n');console.log('[NON_RETRYABLE:INVALID_INPUT_IMAGE] No generation was submitted');process.exitCode=1;`,{mode:0o700});
 const requestToken={};
 const first=await runner.execute("makaron video create --video-model fal-h3-max --image 'https://cdn.example/missing.jpg' --script 'animate <<<media_1>>>'",undefined,{requestToken});
 assert.equal(first.isError,true);
 const fallback=await runner.execute("makaron video create --video-model fal-h3-max --script 'recreate it from words'",undefined,{requestToken});
 assert.equal(fallback,first);assert.equal((await fs.readFile(log,'utf8')).trim().split('\n').length,1);
 // A later explicit human request can authorize a different submission.
 await runner.execute("makaron video create --video-model fal-h3-max --script 'recreate it from words'",undefined,{requestToken:{}});
 assert.equal((await fs.readFile(log,'utf8')).trim().split('\n').length,2);
});
test('a forgotten image marker is supplied, other marker mistakes still stop before submission',()=>{
 const argv=mediaArgv("makaron video create --video-model fal-h3-max --image 'https://cdn.example/a.jpg' --script 'animate'");
 validateMediaArgv(argv);
 assert.equal(argv[argv.indexOf('--script')+1],'<<<media_1>>> animate');
 assert.throws(()=>validateMediaArgv(mediaArgv("makaron video create --video-model fal-h3-max --image 'https://cdn.example/a.jpg' --script 'animate <<<media_2>>>'")),/本地校验未提交/);
 assert.throws(()=>validateMediaArgv(mediaArgv("makaron video create --video-model fal-h3-max --script 'animate <<<media_1>>>'")),/本地校验未提交/);
});

test('a thing may be made from several pictures: one of each character',()=>{
 const A='https://cdn.example/luffy.png',B='https://cdn.example/zygarde.jpg',C='https://cdn.example/poster.png';
 // An image: the base picture and further references.
 const edit=validateMediaArgv(mediaArgv(`makaron edit --image-model gpt-image-2.6-flare --image '${C}' --ref '${A}' --ref '${B}' '两人对战'`));
 assert.equal(edit.flags.image,C);assert.equal(edit.flags.ref,A+' '+B);
 assert.throws(()=>validateMediaArgv(mediaArgv(`makaron edit --image-model gpt-image-2.6-flare --image '${C}' --image '${A}' 'x'`)),/--image 只能写一次/u);
 assert.throws(()=>validateMediaArgv(mediaArgv(`makaron edit --image-model gpt-image-2.6-flare ${Array(16).fill(`--ref '${A}'`).join(' ')} 'x'`)),/最多 15 个/u);
 assert.throws(()=>validateMediaArgv(mediaArgv(`makaron edit --image-model gpt-image-2.6-flare --ref '${A}' --ref 'http://plain.example/b.png' 'x'`)),/HTTPS/u);
 // A video: several pictures, each named in the script by its place; a forgotten marker is put in.
 // A length it cannot make is refused in words the caller can be told.
 assert.throws(()=>validateMediaArgv(mediaArgv(`makaron video create --video-model fal-h3-max --duration 30 --script 'a cat'`)),/最长 15 秒[^]*delegate_to_v/u);
 assert.throws(()=>validateMediaArgv(mediaArgv(`makaron video create --video-model fal-h3-max --duration 3 --script 'a cat'`)),/5 到 15/u);
 const argv=mediaArgv(`makaron video create --video-model fal-h3-max --duration 5 --image '${A}' --image '${B}' --script '<<<media_1>>> 的路飞和 <<<media_2>>> 的基格尔德对战'`);
 assert.equal(validateMediaArgv(argv).flags.image,A+' '+B);
 const loose=mediaArgv(`makaron video create --video-model fal-h3-max --image '${A}' --image '${B}' --script '<<<media_2>>> 的基格尔德飞起来'`);
 validateMediaArgv(loose);assert.equal(loose[loose.indexOf('--script')+1],'<<<media_1>>> <<<media_2>>> 的基格尔德飞起来');
 assert.throws(()=>validateMediaArgv(mediaArgv(`makaron video create --video-model fal-h3-max --image '${A}' --script '<<<media_2>>> 动起来'`)),/未提交、未扣费/u);
 assert.throws(()=>validateMediaArgv(mediaArgv(`makaron video create --video-model fal-h3-max --script '<<<media_1>>> 动起来'`)),/未提交、未扣费/u);
});

test('group and DM commands run with their own keys, including image save and video polling',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'voice-scope-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=path.join(root,'store.json'),binary=path.join(root,'makaron');
  await fs.writeFile(store,JSON.stringify({'chat:oc_room':{api_key:'fixture-group'},'user:ou_peer':{api_key:'fixture-dm'}}),{mode:0o600});
  await fs.writeFile(binary,`#!${process.execPath}
import fs from 'node:fs';
const args=process.argv.slice(2),key=process.env.MAKARON_API_KEY.replace(/^fixture-/,'');
if(args[0]==='edit'){fs.writeFileSync(args[args.indexOf('--out')+1],key);}
else if(args[0]==='create'){if(fs.readFileSync(args[args.indexOf('--image')+1],'utf8')!==key)process.exit(9);console.log('https://example.test/'+key+'.png');}
else if(args[1]==='create')console.log('Task ID: '+key);
else if(args[2]===key)console.log('https://example.test/'+key+'.mp4');
else process.exit(8);
`,{mode:0o700});
  const accounts=createMediaAccounts(store);
  const cli=createVoiceMediaCli({binary,baseDirectory:root,accounts,environment:{MAKARON_API_KEY:'owner'}});
  const group=await cli.forCall({scope:mediaAccountScope('agent:makaron:feishu:group:oc_room')});
  const dm=await cli.forCall({scope:mediaAccountScope('agent:makaron:feishu:direct:ou_peer','oc_verified')});
  for(const [runner,name] of [[group,'group'],[dm,'dm']]){
    const image=await runner.execute("makaron edit --image-model gpt-image-2.6-flare 'moon'");
    assert.equal(image.media.url,'https://example.test/'+name+'.png');
    const video=await runner.execute("makaron video create --video-model fal-h3-max --script 'moon'");
    assert.equal(video.media.url,'https://example.test/'+name+'.mp4');
  }
  await assert.rejects(dm.execute('makaron video status group'),/本通话/);
  await assert.rejects(cli.forCall({scope:mediaAccountScope('voice:guest:abc')}),/绑定/);
});

test('new session registration is single-flight and must write a usable binding; damaged stores never register',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'voice-register-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=path.join(root,'store.json'),accounts=createMediaAccounts(store);
  const scope=mediaAccountScope('agent:makaron:feishu:dm:ou_peer','oc_verified');
  await assert.rejects(accounts.resolve(scope,async()=>({api_key:'ignored'})),/尚未确认/);
  let calls=0;
  const register=async chat=>{
    assert.equal(chat,'oc_verified');calls++;
    await new Promise(resolve=>setTimeout(resolve,30));
    await fs.writeFile(store,JSON.stringify({'chat:oc_verified':{api_key:'new',claimed:false},ou_peer:{api_key:'other'}}),{mode:0o600});
  };
  const results=await Promise.all([accounts.resolve(scope,register),accounts.resolve(scope,register)]);
  assert.equal(calls,1);assert.deepEqual(results,[{key:'new',claimed:false},{key:'new',claimed:false}]);
  for(const contents of ['{','[]',JSON.stringify({'chat:oc_verified':{}})]){
    await fs.writeFile(store,contents);
    await assert.rejects(accounts.resolve(scope,register),error=>error.submission==='not-submitted');
  }
  await fs.chmod(store,0o644);
  await assert.rejects(accounts.resolve(scope,register),/读不到/);
  assert.equal(calls,1);
});

test('explicit billing rejection can resume only on a new request after recharge',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'voice-billing-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const binary=path.join(root,'makaron');
  await fs.writeFile(binary,`#!${process.execPath}
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(path.join(root,'submissions'))},'1');
if(process.env.MAKARON_API_KEY==='empty'){
  console.error('MCP tool failed: Insufficient credits. Need 100, have 2.');process.exit(1);
}
console.log('https://example.test/paid.png');
`,{mode:0o700});
  let account={key:'empty',claimed:false};
  const cli=createVoiceMediaCli({binary,baseDirectory:root,accounts:{resolve:async()=>account},environment:{MAKARON_API_KEY:'owner'}});
  const runner=await cli.forCall({scope:{chat:'oc_room'}});
  const command="makaron edit --image-model gpt-image-2.6-flare 'moon'";
  const first=await runner.execute(command,undefined,{requestToken:'first'});
  assert.equal(first.accountIssue.code,'insufficient_credits');
  assert.match(first.accountIssue.message,/认领/);
  assert.match(first.accountIssue.message,/回到原飞书群/);
  assert.equal(first.accountIssue.link,undefined);
  account={key:'recharged',claimed:true};
  assert.equal(await runner.execute(command,undefined,{reuseExisting:true}),first);
  assert.equal(await runner.execute(command,undefined,{requestToken:'first'}),first);
  assert.equal((await runner.execute(command,undefined,{requestToken:'next'})).media.url,'https://example.test/paid.png');
  assert.equal(await fs.readFile(path.join(root,'submissions'),'utf8'),'11');
});

test('an explicit company binding never silently bills the group key',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'voice-company-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=path.join(root,'store'),company=path.join(root,'company'),scope={chat:'oc_room'};
  await fs.writeFile(store,JSON.stringify({'chat:oc_room':{api_key:'personal',agent_default:'company'}}),{mode:0o600});
  const accounts=createMediaAccounts(store,company);
  await assert.rejects(accounts.resolve(scope),/公司账号/);
  await fs.writeFile(company,'company-key\n',{mode:0o600});
  assert.equal((await accounts.resolve(scope)).key,'company-key');
});

test('the owner entry pays with the owner account, never the group self-registered one',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'voice-owner-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=path.join(root,'store'),company=path.join(root,'company');
  await fs.writeFile(store,JSON.stringify({'chat:oc_room':{api_key:'group-key',claimed:false}}),{mode:0o600});
  const accounts=createMediaAccounts(store,company);
  const owner={...mediaAccountScope('agent:makaron:feishu:group:oc_room'),owner:true};
  await assert.rejects(accounts.resolve(owner,()=>assert.fail('the owner never registers a group account')),/主账号/);
  await fs.writeFile(company,'owner-key\n',{mode:0o600});
  const account=await accounts.resolve(owner,()=>assert.fail());
  assert.equal(account.key,'owner-key');
  assert.equal((await accounts.resolve({chat:'oc_room'})).key,'group-key','other callers keep the session binding');
  assert.match(mediaAccountFailure('Error: insufficient credits',account,owner).message,/主账号积分不足/);
  assert.doesNotMatch(mediaAccountFailure('Error: insufficient credits',account,owner).message,/飞书群|认领/);
});

// The call's image model is named once (CALL_IMAGE_MODEL); every place that makes a picture reads it.
test('call pictures are made with GPT Image 2.6 Flare, with up to its 15 references besides the base',async()=>{
  const {CALL_IMAGE_MODEL,mediaCliInstructions}=await import('./media-cli-policy.mjs');
  assert.deepEqual({...CALL_IMAGE_MODEL},{id:'gpt-image-2.6-flare',label:'GPT Image 2.6 Flare',references:15});
  const A='https://cdn.example/a.png';
  assert.doesNotThrow(()=>validateMediaArgv(mediaArgv(`makaron edit --image-model gpt-image-2.6-flare --image '${A}' ${Array(15).fill(`--ref '${A}'`).join(' ')} 'x'`)));
  assert.throws(()=>validateMediaArgv(mediaArgv(`makaron edit --image-model gemini-2.1 'x'`)),/指定的创作模型/u);
  const told=mediaCliInstructions([{id:'exec'},{id:'process'}]);
  assert(told.includes('makaron edit --image-model gpt-image-2.6-flare'));assert(told.includes('GPT Image 2.6 Flare'));
  assert(!/gemini|Nano Banana/u.test(told));
});

test('structured visual calls preserve a single literal prompt and use validated call media options', async () => {
  const {createVisualExecution} = await import('./media-cli-policy.mjs');
  const prompt = "小机器人的外壳上写着 V's studio；细节为 $(one) 和 two";
  const image = createVisualExecution({kind:'image',prompt,aspect:'16:9'});
  assert.equal(image.timeoutSeconds,120);
  assert.deepEqual(validateMediaArgv(mediaArgv(image.command)).positionals,[prompt]);
  const video = createVisualExecution({kind:'video',prompt,seconds:'5'});
  assert.equal(validateMediaArgv(mediaArgv(video.command)).flags.script,prompt);
  assert.throws(()=>createVisualExecution({kind:'video',prompt,seconds:'16'}));
  assert.throws(()=>createVisualExecution({kind:'image',prompt,image:'unknown'}));
  // Pictures on screen and V's own look go in by id or name; the board turns them into links.
  // (Checked as links only after the board has replaced them.)
  const withMe = createVisualExecution({kind:'image',prompt:'V 站在轨道旁',images:['v']}).command.replace("'v'","'https://cdn.example/v.png'");
  assert.deepEqual(validateMediaArgv(mediaArgv(withMe)).positionals,['V 站在轨道旁']);
  assert.match(createVisualExecution({kind:'image',prompt:'x',images:['v','风火轮轨道']}).command,/--image 'v' --ref '风火轮轨道' 'x'$/u);
  const clip = createVisualExecution({kind:'video',prompt:'V 在轨道边挥手',images:['v','p1']}).command;
  assert.match(clip,/--image 'v' --image 'p1' --script '以 <<<media_1>>>、<<<media_2>>> 为参考：V 在轨道边挥手'$/u);
  assert.match(createVisualExecution({kind:'video',prompt:'让 <<<media_1>>> 挥手',images:['v']}).command,/--script '让 <<<media_1>>> 挥手'$/u);
  // A list sent as JSON text, or one name as text, is the same list.
  for (const images of ['["v","p1"]','v，p1','v, p1']) assert.match(createVisualExecution({kind:'image',prompt:'x',images}).command,/--image 'v' --ref 'p1' 'x'$/u);
  assert.match(createVisualExecution({kind:'image',prompt:'x',images:'v'}).command,/--image 'v' 'x'$/u);
  // No kind (SeedRealtime, 12/04: four calls in a row): a picture. Any other kind is still refused.
  assert.match(createVisualExecution({prompt:'x',images:['camera','v']}).command,/^makaron edit [^]*--image 'camera' --ref 'v' 'x'$/u);
  assert.throws(()=>createVisualExecution({kind:'audio',prompt:'x'}));
  for (const images of [['a','b','c','d','e'],[''],['x\n'],'[1]',[1],{}]) assert.throws(()=>createVisualExecution({kind:'image',prompt:'x',images}),/images/u);
});

test('an image reports how long making and storing took, and the CLI skips its update check',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'media-cli-timing-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const binary=path.join(root,'makaron'),seen=path.join(root,'update-check');
 // (An invented generator: 120 ms to make a small JPEG, then a store that answers with an invented address.)
 await fs.writeFile(binary,`#!${process.execPath}\nimport fs from 'node:fs';\nconst a=process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(seen)},(process.env.MAKARON_DISABLE_UPDATE_CHECK??'unset')+'\\n');\nif(a[0]==='edit'){const out=a[a.indexOf('--out')+1].replace(/\\.png$/u,'.jpg');setTimeout(()=>{fs.writeFileSync(out,Buffer.alloc(2048,1));console.log(out);},120);}\nelse if(a[0]==='create')console.log('URL: https://cdn.example/storage/made.jpg');\n`,{mode:0o700});
 const cli=createVoiceMediaCli({binary,baseDirectory:root,environment:{PATH:process.env.PATH,MAKARON_API_KEY:'fixture-private-key'}});
 const runner=await cli.forCall();
 const result=await runner.execute("makaron edit --image-model gpt-image-2.6-flare 'moon'");
 assert.deepEqual(result.media,{kind:'image',url:'https://cdn.example/storage/made.jpg'});
 const {timings}=result.details;
 assert(timings.generateMs>=100,'making took at least the generator\'s 120 ms');
 assert(Number.isFinite(timings.storeMs)&&timings.storeMs>=0);
 assert.equal(timings.bytes,2048);assert.equal(timings.format,'jpg');
 assert.doesNotMatch(JSON.stringify(timings),/voice-media-|\//u);
 assert.deepEqual((await fs.readFile(seen,'utf8')).trim().split('\n'),['1','1']);
});

test('a picture described as --prompt, as models write it, is the description',()=>{
 const argv=mediaArgv("makaron edit --image-model gpt-image-2.6-flare --image 'https://cdn.example/a.jpg' --ref 'https://cdn.example/v.jpg' --prompt '把 V 做成小玩偶放在桌上'");
 const parsed=validateMediaArgv(argv);
 assert.deepEqual(parsed.positionals,['把 V 做成小玩偶放在桌上']);
 assert.equal(argv.at(-1),'把 V 做成小玩偶放在桌上');assert(!argv.includes('--prompt'));
 assert.throws(()=>validateMediaArgv(mediaArgv("makaron edit --image-model gpt-image-2.6-flare --prompt 'a' 'b'")),/创作参数不完整/u);
});

test('direct camera edit uses the structured reference checks without accepting shells, credential overrides or arbitrary models',()=>{
  const base='makaron edit --image-model gpt-image-2.6-flare';
  assert.deepEqual(cameraEdit({command:base+" --image v '和镜头里的小家伙合影'"}),{kind:'image',images:['v'],prompt:'和镜头里的小家伙合影'});
  assert.deepEqual(cameraEdit({command:base+" --ref v --aspect 3:2 --image camera '合影'"}).images,['camera','v']);
  for(const command of ["makaron edit --image-model unknown '合影'",base+" --image 'https://example.org/a' '合影'",base+" 'x' && exit",base+" --other x 'y'",base+" 'a' 'b'"]){
    assert.equal(cameraEdit({command}),null);
  }
  assert.equal(cameraEdit({command:base+" 'a'",env:{}}),null);
});

test('concurrent portrait jobs keep distinct files while retry and status share their own job',async t=>{
 const {runner}=await fixture(t);
 const edit=id=>"makaron edit --image-model gpt-image-2.6-flare --image 'https://fixture.test/"+id+".jpg' --ref 'https://fixture.test/V.jpg' 'portrait'";
 const first={},second={};
 const a=runner.execute(edit('A'),undefined,{requestToken:first,photoJob:true});
 const b=runner.execute(edit('B'),undefined,{requestToken:second,photoJob:true});
 assert.equal(runner.execute(edit('C'),undefined,{requestToken:first,photoJob:true}),a);
 assert.equal(runner.execute(edit('C'),undefined,{reuseExisting:true}),b);
 assert.notEqual(a,b);
 const results=await Promise.all([a,b]);
 assert.notEqual(results[0].content[0].text,results[1].content[0].text);
});

test('discovered video commands use the CLI wait protocol without parsing provider-specific progress',async t=>{
 const catalog={video:[{model:'independent',resolutions:['480p'],minSeconds:5,maxSeconds:10}]};
 const {runner,cli,root}=await fixture(t,{completeMedia:true,catalog,pollIntervalMs:1});
 const log=path.join(root,'submitted');
 await fs.writeFile(path.join(root,'makaron'),'#!'+process.execPath+'\n'+
   "import fs from 'node:fs';const a=process.argv.slice(2);fs.appendFileSync("+JSON.stringify(log)+",a.join(' ')+'\\n');"+
   "if(a[1]==='create')console.log('Task ID: ticket-1');"+
   "else if(a.join(' ')==='video status ticket-1 --wait')console.log('https://example.test/complete.mp4');"+
   "else console.log('External provider processing')",{mode:0o700});
 const a="makaron video create --video-model independent --duration 5 --script 'track'";
 const requestToken={};
 const result=await runner.execute(a,undefined,{fromLibrary:true,requestToken});
 assert.deepEqual(result.media,{kind:'video',url:'https://example.test/complete.mp4',taskId:'ticket-1'});
 const retry=await runner.execute(a.replace('track','repeat'),undefined,{fromLibrary:true,requestToken});
 assert.equal(retry,result);
 await assert.rejects((await cli.forCall()).execute('makaron video status ticket-1',undefined,{fromLibrary:true}),/本通话/u);
 await assert.rejects(runner.execute('makaron video status ticket-1 --wait',undefined,{fromLibrary:true}));
 assert.deepEqual((await fs.readFile(log,'utf8')).trim().split('\n'),[a.slice(8).replaceAll("'",""),'video status ticket-1 --wait']);
});

test('optional video aspect requires the catalogue-backed project and cannot inject another argument',async()=>{
 const {createVisualExecution}=await import('./media-cli-policy.mjs');
 const args={kind:'video',prompt:'waves',aspect:'16:9',seconds:5};
 assert.throws(()=>createVisualExecution(args));
 assert.match(createVisualExecution(args,{videoAspect:true}).command,/--aspect 16:9 /u);
 for(const aspect of ['16:9 --out','0:4',[],null])assert.throws(()=>createVisualExecution({...args,aspect},{videoAspect:true}));
});
