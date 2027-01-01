import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mediaCommandFromArgv,createVoiceMediaCli,validateMediaArgv,mediaArgv,mediaCommandUsage} from '../lab/realtime-direct-tools/media-cli.mjs';
import {nativeCanvas} from '../lab/realtime-direct-tools/openclaw/canvas.mjs';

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

const result=text=>({ok:true,output:{details:{exitCode:0,status:'completed'},content:[{type:'text',text}]}});
test('fast canvas uses native exec and the exact generated file for storage, no local credentials',async()=>{
  const seen=[];
  let file;
  const canvas=nativeCanvas(async(name,args,signal,options)=>{
    assert.equal(name,'exec');
    seen.push(args.command);
    assert.match(args.command,/^umask 077; 'makaron'/);
    options.onStart();
    if (seen.length===1) {
      file=args.command.match(/'--out' '(\/tmp\/[\w-]+)\.png'/u)[1]+'.webp';
      return result('completed\nVoice image: '+file+'\n');
    }
    assert.ok(args.command.includes("'--image' '"+file+"'"));
    return result('https://example.org/saved.webp');
  });
  await assert.rejects(canvas.forCall({scope:{owner:false}}));
  const runner=await canvas.forCall({scope:{owner:true}});
  const command="makaron edit --image-model gpt-image-2.6-flare \"fox's den; echo hi\"";
  const [first,repeated]=await Promise.all([runner.execute(command),runner.execute(command)]);
  assert.equal(first.media.url,'https://example.org/saved.webp');
  assert.deepEqual(first,repeated);
  assert.equal(seen.length,2);
  assert.ok(seen[0].includes("'fox'\\''s den; echo hi'"));
});

test('fast video follows the same OpenClaw process, never resubmits or switches to local execution',async()=>{
  const steps=[];
  const canvas=nativeCanvas(async(name,args)=>{
    steps.push(name);
    if (name==='process') {
      assert.equal(args.sessionId,'native-job');
      return result('Task ID: gateway-123');
    }
    if (steps.length===1) return {ok:true,output:{details:{status:'running',sessionId:'native-job'}}};
    assert.match(args.command,/'status' 'gateway-123'/);
    return result('https://example.org/result.mp4');
  });
  const runner=await canvas.forCall({scope:{owner:true}});
  const video=await runner.execute("makaron video create --video-model fal-h3-max --script 'a fox' --aspect 16:9");
  assert.equal(video.media.url,'https://example.org/result.mp4');
  assert.deepEqual(steps,['exec','process','exec']);
  const denied=await nativeCanvas(async()=>({ok:false,requiresApproval:true})).forCall({scope:{owner:true}});
  await assert.rejects(denied.execute("makaron edit --image-model gpt-image-2.6-flare 'forest'"),/批准/u);
});
