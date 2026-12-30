import {strict as assert} from 'node:assert';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {register} from '../scripts/candidate/turn-register.mjs';
import {trial,trialEvents} from '../scripts/candidate/turn-trial.mjs';

test('only keep typed transport evidence from one call',()=>{
  const rows=['tool.call','call.entry','call.closed','transcript','client.playback-stats',
    'call.provider-status','client.playback-cursor'].map((type,at)=>({
    type,at,text:'private',voiceSessionId:'private',stage:'ultra-acoustic',kind:'ready',
    paused:true,stats:{overlapStarts:7,contextSampleRate:'private',inputFrames:12,secret:'private'}}));
  const result=trialEvents([...rows,{type:'tool.call',at:7,voiceSessionId:'another'}],'private');
  assert.deepEqual(result.map(e=>e.type),rows.map(e=>e.type).filter(t=>t!=='transcript'));
  assert.deepEqual(result[3].stats,{overlapStarts:7,inputFrames:12});
  assert.equal(result.at(-1).paused,true);
  assert(!JSON.stringify(result).includes('private'));
  assert.deepEqual(trialEvents(rows,null),[]);
});

async function isolated(t) {
  const dir=mkdtempSync(join(tmpdir(),'trial-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const save=(name,data)=>writeFileSync(join(dir,name),data);
  save('private.pcm',Buffer.alloc(128,3));
  save('plan.json',JSON.stringify({deviceHz:16000,steps:[
    {clip:'private',when:'drained'},{clip:'private',when:'speaking',expected:'listen'}]}));
  await register(dir,dir,['plan'],join(dir,'manifest'));
  const book=JSON.parse(readFileSync(join(dir,'manifest')));
  const events=[];
  const test={browser:{newContext(){events.push('context');return ctx;}},
    origin:'https://localhost:55401',entry:'fixedtest',model:'accounts/fireworks/routers/local-mock',
    side:'Q',commit:'a'.repeat(40),name:'plan',plans:dir,audio:dir,book,
    authorized:true,isolated:true,login:async()=>events.push('login'),
    readAudit:()=>[{voiceSessionId:'private',type:'call.closed',at:20}]};
  const status={defaultModel:'ultra',models:[{id:'ultra',available:true}],
    accessContext:{mode:'connected',entryKind:'fixed'},activeCall:false,preview:false};
  const policy={provider:'ultra',model:test.model,agentYield:true,pairedVoiceProbe:true,voiceSessionId:'private'};
  const trace={media:{micHz:16000,speakerHz:16000},events:[],out:[],mic:[]};
  const respond=(name,data)=>({url:()=>test.origin+'/voice/api/'+name,
    request:()=>({method:()=> 'POST'}),status:()=>200,ok:()=>true,json:async()=>data});
  const page=Object.assign(new EventEmitter(),{
    url:()=>test.origin+'/voice/?entry='+test.entry,
    waitForFunction:async()=>{},waitForTimeout:async()=>{},
    evaluate:async(fn,arg)=>Array.isArray(arg)?Date.now():String(fn).includes('trace()')?trace:true,
    locator:()=>({isVisible:async()=>true}),
    click:async button=>{
      events.push(button);
      if(button==='#stop')return page.emit('response',respond('close'));
      page.emit('response',respond('session',policy));
      const ws=new EventEmitter();
      page.emit('websocket',ws);
      ws.emit('framesent',{payload:JSON.stringify({type:'input.opus',audio:'private'})});
      ws.emit('framereceived',{payload:JSON.stringify({type:'transcript',final:true,role:'assistant',text:'private'})});
    }});
  const ctx={newPage:async()=>page,addInitScript:async()=>{},route:async()=>{},
    request:{get:async()=>({...respond('status',status),status:()=>events.includes('login')?200:403})},
    close:async()=>events.push('closed')};
  return {test,events,page,status,policy,save};
}

test('registration, loopback and operator grants are required before a browser opens',async t=>{
  const {test,events,save}=await isolated(t);
  for(const change of [{authorized:false},{isolated:false},{origin:'https://localhost:55401@host.invalid'},
    {origin:'https://host.invalid'},{entry:'../another'},{model:'fallback'},{book:{}}])
    await assert.rejects(trial({...test,...change}));
  save('private.pcm',Buffer.alloc(128,6));
  await assert.rejects(trial(test),/registration/);
  assert.deepEqual(events,[]);
});

test('a broken greeting route, tool request or unpaired device cannot consume the mic plan',async t=>{
  for(const change of [{model:'fallback'},{agentYield:false},{pairedVoiceProbe:false}]){
    const {test,events,policy}=await isolated(t);
    Object.assign(policy,change);
    const r=await trial(test);
    assert.equal(r.fail,'route');
    assert.deepEqual(r.clips,[]);
    assert.deepEqual(events,['context','login','#start','#stop','closed']);
  }
  const {test,page}=await isolated(t);
  page.on('websocket',ws=>queueMicrotask(()=>ws.emit('framereceived',{payload:'{"type":"tool.started"}'})));
  const r=await trial(test);
  assert.equal(r.fail,'tool');
  assert.deepEqual(r.clips,[]);
});

test('fixed user, render trace, packet count and audited hangup on one session, no payload',async t=>{
  const {test,events}=await isolated(t);
  const r=await trial(test);
  assert.equal(r.fail,undefined);
  assert.equal(r.clips.length,2);
  assert.equal(r.packetCount,1);
  assert.equal(r.idle,true);
  assert.deepEqual(events,['context','login','#start','#stop','closed']);
  assert(!JSON.stringify(r).includes('private'));
  const busy=await isolated(t);
  busy.status.activeCall=true;
  assert.equal((await trial(busy.test)).fail,'identity');
  assert(!busy.events.includes('#start'));
  const missing=await isolated(t);
  assert.equal((await trial({...missing.test,readAudit:()=>[]})).fail,'audit');
});

test('failed second cue preserves the first receipt and closes the call',async t=>{
  const {test,events,page}=await isolated(t);
  let n=0;
  page.waitForFunction=async()=>{if(++n===3)throw Error('secret expected failure');};
  const r=await trial(test);
  assert.equal(r.fail,'play');
  assert.equal(r.clips.length,1);
  assert.deepEqual(events.slice(-2),['#stop','closed']);
  assert(!JSON.stringify(r).includes('secret'));
});
