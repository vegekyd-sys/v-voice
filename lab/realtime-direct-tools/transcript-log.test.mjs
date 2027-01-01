import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,stat,writeFile,symlink,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createVoiceTranscriptLog} from './transcript-log.mjs';

test('audio delivery and playback diagnostics keep only owned scalar timing metadata',async t=>{
 const f=await fixture(t);f.created();
 assert.equal(f.log.audit({type:'audio.delivery',voiceSessionId:'foreign',phase:'first'}),false);
 assert.equal(f.log.audit({type:'audio.delivery',voiceSessionId:'v1',phase:'SECRET'}),false);
 assert(f.log.audit({type:'audio.delivery',voiceSessionId:'v1',phase:'summary',reason:'done',responseId:'reply',packets:2,bytes:32768,audioMs:683,elapsedMs:1100,maxGapMs:1000,gaps:1,gapMs:-1,audio:'SECRET',text:'SECRET',payload:{token:'SECRET'}}));
 assert(f.log.audit({type:'call.media',voiceSessionId:'v1',surface:'phone',nativeDuplex:true,playbackPolicy:'assisted',inputSampleRate:24000,terminal:'SECRET'}));
 assert(f.log.audit({type:'client.playback-state',voiceSessionId:'v1',speaking:false,audio:'SECRET'}));
 assert.equal(f.log.audit({type:'client.playback-state',voiceSessionId:'v1',speaking:'SECRET'}),false);
 assert(f.log.audit({type:'transcript',voiceSessionId:'v1',role:'assistant',text:'fixture',final:true,responseId:'reply',turnId:'turn',audio:'SECRET'}));
 assert(f.log.audit({type:'client.playback-cursor',voiceSessionId:'v1',responseId:'reply',paused:true,playedMs:140,audio:'SECRET',raw:'SECRET'}));
 assert(!f.log.audit({type:'client.playback-cursor',voiceSessionId:'v1',responseId:'reply',paused:true,playedMs:-1}));
 await f.log.close();const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.equal(rows[1].bytes,32768);assert.equal(rows[1].gapMs,undefined);
 assert.equal(rows[2].playbackPolicy,'assisted');assert.equal(rows[3].speaking,false);
 assert.equal(rows[4].responseId,'reply');assert.equal(rows[4].turnId,'turn');
 assert.equal(rows[5].playedMs,140);assert.equal(rows[5].paused,true);assert.equal(rows[5].responseId,'reply');
});

test('only owned Ultra calls record the two negotiated playback flags',async t=>{
 const f=await fixture(t);f.created('u','ultra');f.created('other');
 for(const voiceSessionId of ['u','other'])assert(f.log.audit({type:'call.media',voiceSessionId,
  surface:'phone',nativeDuplex:false,playbackPolicy:'standard',inputSampleRate:24000,
  agentFloor:true,localProbe:true,transcript:'SECRET'}));
 await f.log.close();
 const rows=(await f.rows()).filter(e=>e.type==='call.media');
 assert.deepEqual(rows.map(e=>[e.agentFloor,e.localProbe]),[[true,true],[undefined,undefined]]);
 assert(!JSON.stringify(rows).includes('SECRET'));
});

async function fixture(t,extra={}) {
  const root=await mkdtemp(path.join(os.tmpdir(),'voice-text-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const directory=path.join(root,'private');
  let clock=Date.parse('2026-10-09T15:59:59Z');
  const errors=[];
  const log=createVoiceTranscriptLog({directory,now:()=>clock,onError:e=>errors.push(e),...extra});
  const created=(id='v1',provider='seeduplex')=>log.audit({type:'call.created',voiceSessionId:id,sessionKey:'personal',provider,model:provider==='grok'?'grok-voice-agent':'1.2.6.1',relayTicket:'SECRET'});
  const speech=(role,text,final=true,id='v1')=>log.audit({type:'transcript',voiceSessionId:id,role,text,final,secret:'SECRET'});
  const rows=async()=>{const files=(await readdir(directory)).sort();return (await Promise.all(files.map(async f=>(await readFile(path.join(directory,f),'utf8')).trim().split('\n').map(JSON.parse)))).flat();};
  return {root,directory,log,created,speech,rows,errors,tick:n=>clock+=n};
}

test('a task verdict keeps which question was asked and the lookup names, nothing V or the caller said',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'task.promise-judged',voiceSessionId:'v1',handOn:true,silent:false,followOn:true,looked:['web_search','SECRET words',7],probability:0.94,farewell:false,farewellProbability:0.12,ms:347,said:'SECRET'}));
 assert(f.log.audit({type:'task.promise-started',voiceSessionId:'v1',callId:'host-task-1',silent:false,followOn:true,request:'SECRET'}));
 await f.log.close();const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.equal(rows[1].followOn,true);assert.deepEqual(rows[1].looked,['web_search']);assert.equal(rows[1].probability,0.94);assert.equal(rows[1].farewell,false);assert.equal(rows[1].farewellProbability,0.12);
 assert.equal(rows[2].followOn,true);
});

test('both models keep exact dialogue, deltas and independent call identities without media or secrets',async t=>{
  const f=await fixture(t);f.created();f.created('v2','grok');
  f.speech('user','你好');f.speech('assistant','很',false);f.speech('assistant','高兴',false);f.speech('assistant','很高兴');f.speech('assistant','hello',true,'v2');
  for(const type of ['audio','provider.protocol','tool.native-result','tool.call'])assert.equal(f.log.audit({type,voiceSessionId:'v1',audio:'SECRET',result:'SECRET'}),false);
  await f.log.close();const rows=await f.rows();
  assert.deepEqual(rows.filter(r=>r.type==='transcript').map(r=>[r.provider,r.role,r.text,r.final]),[['seeduplex','user','你好',true],['seeduplex','assistant','很',false],['seeduplex','assistant','高兴',false],['seeduplex','assistant','很高兴',true],['grok','assistant','hello',true]]);
  assert(!JSON.stringify(rows).includes('SECRET'));
  assert.equal((await stat(f.directory)).mode&0o777,0o700);
  assert.equal((await stat(path.join(f.directory,'2026-10-09.jsonl'))).mode&0o777,0o600);
});
test('Gemini call resumption is auditable without persisting the handle',async t=>{
  const f=await fixture(t);
  assert(f.created('v1','gemini-4-live'));
  assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'session-resumed',handle:'SECRET'}));
  await f.log.close();
  const rows=await f.rows();
  assert.equal(rows[0].provider,'gemini-4-live');
  assert.equal(rows[1].stage,'session-resumed');
  assert(!JSON.stringify(rows).includes('SECRET'));
});
test('the noise gate is auditable by its levels, never the line or the words',async t=>{
  const f=await fixture(t);
  assert(f.created('v1','seedrealtime'));
  assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'noise-gate-on',why:'blocked',callerDb:74.5,noiseDb:65.4,thresholdDb:68.5,gatedPct:0,sinceMs:0,text:'SECRET',audio:'SECRET'}));
  assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'noise-turn',chars:7,why:'SECRET'}));
  await f.log.close();
  const rows=await f.rows();
  assert.deepEqual(rows.slice(1).map(r=>[r.stage,r.why,r.callerDb,r.thresholdDb,r.chars]),[['noise-gate-on','blocked',74.5,68.5,undefined],['noise-turn',undefined,undefined,undefined,7]]);
  assert(!JSON.stringify(rows).includes('SECRET'));
});
test('Shanghai day rollover, process restart and close preserve append-only identities',async t=>{
  const f=await fixture(t);f.created();f.speech('user','before');f.tick(2000);f.speech('assistant','after');f.log.audit({type:'call.closed',voiceSessionId:'v1'});
  assert.equal(f.speech('assistant','late'),false);await f.log.close();
  assert.deepEqual((await readdir(f.directory)).sort(),['2026-10-09.jsonl','2026-10-10.jsonl']);
  const next=createVoiceTranscriptLog({directory:f.directory,now:()=>Date.parse('2026-10-10T00:00:00Z')});next.audit({type:'call.created',voiceSessionId:'v3',provider:'grok',model:'grok-voice-agent',sessionKey:'personal'});await next.close();
  const rows=await f.rows();assert.equal(rows.length,5);assert.equal(new Set(rows.map(r=>`${r.captureId}/${r.sequence}`)).size,5);
});
test('orphan/invalid text cannot create data and storage failure never throws into voice callbacks',async t=>{
  const f=await fixture(t);assert.equal(f.speech('user','orphan'),false);f.created();assert.equal(f.speech('tool','SECRET'),false);assert.equal(f.speech('user',' '),false);
  await f.log.close();assert.equal((await f.rows()).length,1);
  const blocked=path.join(f.root,'file-not-directory');await writeFile(blocked,'existing');
  const bad=createVoiceTranscriptLog({directory:blocked,onError:e=>f.errors.push(e)});
  assert.doesNotThrow(()=>bad.audit({type:'call.created',voiceSessionId:'x',provider:'grok',model:'grok-voice-agent',sessionKey:'personal'}));
  assert.equal((await bad.close()).failed,1);assert.equal(await readFile(blocked,'utf8'),'existing');
});
test('bounded background writes expose dropped text as a durable gap instead of stalling playback',async t=>{
  const f=await fixture(t,{maxPending:1});f.created();assert.equal(f.speech('user','dropped'),false);
  const result=await f.log.close();assert.equal(result.pending,0);assert.equal(result.failed,0);
  assert.equal((await f.rows()).find(r=>r.type==='record.gap').dropped,1);
});
test('existing symlink cannot redirect private transcripts into another file',async t=>{
  const f=await fixture(t);f.created();await f.log.close();
  const target=path.join(f.root,'foreign');await writeFile(target,'preserved');
  await rm(path.join(f.directory,'2026-10-09.jsonl'));await symlink(target,path.join(f.directory,'2026-10-09.jsonl'));
  const logger=createVoiceTranscriptLog({directory:f.directory,now:()=>Date.parse('2026-10-09T01:00:00Z')});logger.audit({type:'call.created',voiceSessionId:'x',provider:'grok',model:'grok-voice-agent',sessionKey:'personal'});
  assert.equal((await logger.close()).failed,1);assert.equal(await readFile(target,'utf8'),'preserved');
});

test('provider diagnostics persist only fixed classifications and numeric codes, never raw errors or audio',async t=>{
  const f=await fixture(t);f.created();
  f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'upstream-error',category:'input-timeout',upstreamCode:'55000000',sessionAgeMs:72000,attempt:1,message:'SECRET',audio:'SECRET',event:{apiKey:'SECRET'}});
  f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'reconnecting',category:'SECRET',upstreamCode:'SECRET',attempt:-1});
  await f.log.close();const rows=await f.rows();assert(!JSON.stringify(rows).includes('SECRET'));
  assert.equal(rows[1].upstreamCode,'55000000');assert.equal(rows[1].sessionAgeMs,72000);assert.equal(rows[2].category,undefined);assert.equal(rows[2].attempt,undefined);
});

test('a stuck caller turn and the reconnects it and a stalled answer lead to are kept, with how long the turn was open',async t=>{
  const f=await fixture(t);f.created();
  assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'turn-stuck',openMs:12250,sessionAgeMs:50000,text:'SECRET'}));
  assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'upstream-error',category:'turn-stuck',recoverable:true}));
  assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'upstream-error',category:'upstream-stall'}));
  assert(f.log.audit({type:'provider.event',voiceSessionId:'v1',providerEventType:'conversation.item.input_audio_transcription.failed',text:'SECRET'}));
  await f.log.close();const rows=await f.rows();assert(!JSON.stringify(rows).includes('SECRET'));
  assert.equal(rows[1].stage,'turn-stuck');assert.equal(rows[1].openMs,12250);
  assert.deepEqual(rows.slice(2,4).map(row=>row.category),['turn-stuck','upstream-stall']);
  assert.equal(rows[4].providerEventType,'conversation.item.input_audio_transcription.failed');
});

test('connection profiling persists only known stages for the reserved call owner',async t=>{
  const f=await fixture(t);f.created();
  assert.equal(f.log.audit({type:'call.connection-stage',voiceSessionId:'foreign',stage:'provider-ready'}),false);
  assert.equal(f.log.audit({type:'call.connection-stage',voiceSessionId:'v1',stage:'arbitrary SECRET'}),false);
  const stages=['catalog-requested','catalog-ready','context-requested','context-ready','actor-reader-requested','actor-reader-ready','provider-connecting','model-ready','speech-control-connecting','speech-control-ready','provider-ready'];
  for(const [index,stage] of stages.entries()){
    f.tick(10);assert.equal(f.log.audit({type:'call.connection-stage',voiceSessionId:'v1',stage,elapsedMs:index*10,token:'SECRET',text:'SECRET'}),true);
  }
  await f.log.close();const rows=await f.rows();
  const profiling=rows.filter(r=>r.type==='call.connection-stage');
  assert.equal(profiling.length,stages.length);
  assert.deepEqual(profiling.map(r=>r.elapsedMs),stages.map((_,i)=>i*10));
  assert(!JSON.stringify(rows).includes('SECRET'));
  assert(rows.every(r=>r.sessionKey==='personal'));
});

test('admission profiling accepts only scalar timings for an existing call',async t=>{
 const f=await fixture(t);f.created();
 assert.equal(f.log.audit({type:'call.admission-timing',voiceSessionId:'foreign',resolveMs:123}),false);
 f.log.audit({type:'call.admission-timing',voiceSessionId:'v1',resolveMs:123,verificationMs:0,previousCloseMs:2,reservationMs:-1,toReservationMs:150,token:'SECRET',identity:'SECRET'});
 await f.log.close();const rows=await f.rows(),row=rows.find(r=>r.type==='call.admission-timing');
 assert.equal(row.resolveMs,123);assert.equal(row.verificationMs,0);assert.equal(row.previousCloseMs,2);assert.equal(row.toReservationMs,150);assert.equal(row.reservationMs,undefined);
 assert(!JSON.stringify(rows).includes('SECRET'));
});

test('post-hangup delivery receipt survives without accepting late transcript or protocol',async t=>{
 const f=await fixture(t);f.created();f.log.audit({type:'call.closed',voiceSessionId:'v1'});
 assert(f.log.audit({type:'task.delivery-confirmed',voiceSessionId:'v1',runId:'owned-run',kind:'final',receipt:{messageId:'om-real',token:'SECRET'},audio:'SECRET'}));
 assert.equal(f.log.audit({type:'transcript',voiceSessionId:'v1',role:'assistant',text:'late',final:true}),false);
 await f.log.close();const rows=await f.rows();assert.equal(rows.at(-1).messageId,'om-real');assert.equal(rows.at(-1).runId,'owned-run');assert(!JSON.stringify(rows).includes('SECRET'));
});

test('causal diagnostics distinguish ASR, tool wait, backend completion and output without retaining payloads',async t=>{
 const f=await fixture(t);f.created();
 for(const row of [
  {type:'provider.event',providerEventType:'conversation.item.input_audio_transcription.started',responseId:'turn'},
  {type:'tool.call',callId:'tool',name:'web_search',args:{query:'SECRET'}},
  {type:'tool.delivered',callId:'tool',result:{text:'SECRET'}},
  {type:'backend.started',callId:'job',ack:{taskId:'owned-task',runId:'owned-run',token:'SECRET'}},
  {type:'response.done',status:'completed',responseId:'response'},
 ])assert(f.log.audit({...row,voiceSessionId:'v1',audio:'SECRET',text:'SECRET'}));
 assert.equal(f.log.audit({type:'provider.event',voiceSessionId:'v1',providerEventType:'response.output_audio.delta',audio:'SECRET'}),false);
 assert(f.log.audit({type:'client.playback-stats',voiceSessionId:'v1',stats:{inputBytes:48000,outputBytes:96000,contextState:'interrupted',echoRemovedFrames:1,captureHz:48000,echoCancellation:true,noiseSuppression:true,autoGainControl:false,captureLossDb:7,captureLossEvents:1,captureTrimDb:7,protectionMs:2850,overlapStarts:2,overlapStops:1,overlapWithinSecond:1,lastOverlapStopMs:816,audibleReturns:0,inputFrames:50,contextTimeMs:1000,trackMuted:false,pageHidden:false,raw:'SECRET',audio:'SECRET'}}));
 f.log.audit({type:'call.closed',voiceSessionId:'v1'});
 assert(f.log.audit({type:'backend.completed',voiceSessionId:'v1',runId:'owned-run',result:'SECRET'}));
 await f.log.close();const rows=await f.rows();assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual(rows.find(r=>r.type==='client.playback-stats').stats,{inputBytes:48000,outputBytes:96000,inputFrames:50,contextTimeMs:1000,trackMuted:false,echoRemovedFrames:1,captureHz:48000,echoCancellation:true,noiseSuppression:true,autoGainControl:false,captureLossDb:7,captureLossEvents:1,captureTrimDb:7,protectionMs:2850,overlapStarts:2,overlapStops:1,overlapWithinSecond:1,lastOverlapStopMs:816,audibleReturns:0,pageHidden:false,contextState:'interrupted'});
 assert.equal(rows.find(r=>r.type==='backend.started').taskId,'owned-task');assert.equal(rows.at(-1).type,'backend.completed');
});
test('a barge-in records which speaker sent it, without any frame payload',async t=>{
  const f=await fixture(t);f.created();
  assert(f.log.audit({type:'client.barge-in',voiceSessionId:'v1',deviceId:'stackchan',confirmed:true,audio:'SECRET'}));
  assert(f.log.audit({type:'client.barge-in',voiceSessionId:'v1',deviceId:'Bad Id!'}));
  await f.log.close();const rows=(await f.rows()).filter(r=>r.type==='client.barge-in');
  assert.deepEqual(rows.map(r=>[r.deviceId,r.confirmed]),[['stackchan',true],[undefined,undefined]]);
  assert(!JSON.stringify(rows).includes('SECRET'));
});
test('upstream cancels and their refusals are kept as event types only',async t=>{
  const f=await fixture(t);f.created();
  for(const providerEventType of ['client.response.cancel','client.response.cancel.rejected','response.canceled','error'])f.log.audit({type:'provider.event',voiceSessionId:'v1',providerEventType,message:'SECRET'});
  await f.log.close();const rows=(await f.rows()).filter(r=>r.type==='provider.event');
  assert.deepEqual(rows.map(r=>r.providerEventType),['client.response.cancel','client.response.cancel.rejected','response.canceled']);
  assert(!JSON.stringify(rows).includes('SECRET'));
});

test('where a background result went is recorded without its content',async t=>{
  const f=await fixture(t);f.created();
  for(const type of ['backend.read-retry','backend.result-held','backend.result-context','backend.result-notice','backend.result-spoken-late','backend.result-answered','backend.result-superseded','backend.result-unspoken'])
    assert.notEqual(f.log.audit({type,voiceSessionId:'v1',callId:'task',error:'SECRET',result:'SECRET'}),false);
  await f.log.close();const rows=await f.rows();
  assert.deepEqual(rows.filter(r=>r.type.startsWith('backend.')).map(r=>r.type),['backend.read-retry','backend.result-held','backend.result-context','backend.result-notice','backend.result-spoken-late','backend.result-answered','backend.result-superseded','backend.result-unspoken']);
  assert(!JSON.stringify(rows).includes('SECRET'));
});

test('ending diagnostics retain only fixed lifecycle stages',async t=>{
 const f=await fixture(t);f.created();
 for(const stage of ['farewell-requested','farewell-unavailable','host-farewell'])assert(f.log.audit({type:'call.ending',voiceSessionId:'v1',stage,text:'SECRET',apiKey:'SECRET'}));
 assert.equal(f.log.audit({type:'call.ending',voiceSessionId:'v1',stage:'SECRET'}),false);
 await f.log.close();const rows=await f.rows();assert.equal(rows.filter(r=>r.type==='call.ending').length,3);assert(!JSON.stringify(rows).includes('SECRET'));
});

test('a search trace keeps the words searched and the titles and dates found, never the passages',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'search.trace',voiceSessionId:'v1',callId:'search',name:'web_search',query:'2026年12月12日赛程',results:[{title:'赛程表',site:'example',published:'2026-12-11',snippet:'SECRET'}],apiKey:'SECRET'}));
 assert.equal(f.log.audit({type:'search.trace',voiceSessionId:'v1',callId:'x',name:'exec',asked:'SECRET'}),false);
 await f.log.close();const row=(await f.rows()).find(r=>r.type==='search.trace');
 assert.equal(row.query,'2026年12月12日赛程');assert.deepEqual(row.results,[{title:'赛程表',site:'example',published:'2026-12-11'}]);
 assert(!JSON.stringify(row).includes('SECRET'));
});

test('search timing keeps bounded scalar metadata without results or arbitrary debug fields',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'tool.search-metrics',voiceSessionId:'v1',callId:'search',name:'memory_search',gatewayMs:2100,searchMs:1975,originalBytes:729,deliveredBytes:269,compacted:true,hits:0,toolMs:-1,managerMs:'SECRET',query:'SECRET',result:{secret:'SECRET'},debug:{text:'SECRET'}}));
 assert.equal(f.log.audit({type:'tool.search-metrics',voiceSessionId:'v1',callId:'wrong',name:'exec'}),false);
 await f.log.close();const rows=await f.rows(),row=rows.at(-1);
 assert.equal(row.searchMs,1975);assert.equal(row.hits,0);assert.equal(row.compacted,true);
 assert.equal(row.toolMs,undefined);assert.equal(row.managerMs,undefined);assert(!JSON.stringify(rows).includes('SECRET'));
});


test('places lookups and the web search beside them keep counts and timing, never where or what',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'places.lookup',voiceSessionId:'v1',callId:'p1',located:'ok',from:'named',found:4,ms:812,via:'relay',near:'SECRET',query:'SECRET'}));
 assert(f.log.audit({type:'places.research',voiceSessionId:'v1',callId:'p1',ok:true,chars:2400,ms:640,words:'SECRET',reference:'SECRET'}));
 assert(f.log.audit({type:'places.empty',voiceSessionId:'v1',callId:'p1',from:'here',retell:false,reference:true}));
 f.log.audit({type:'places.lookup',voiceSessionId:'v1',callId:'p2',located:'SECRET denied at 31.2,121.4',from:'SECRET',found:-1,ms:'SECRET'});
 await f.log.close();const rows=(await f.rows()).filter(r=>r.type?.startsWith('places.'));
 assert.deepEqual(rows.map(r=>[r.type,r.ms??null]),[['places.lookup',812],['places.research',640],['places.empty',null],['places.lookup',null]]);
 assert.equal(rows[1].chars,2400);assert.equal(rows[2].reference,true);assert.equal(rows[3].located,undefined);
 assert(!JSON.stringify(rows).includes('SECRET'));
});

test('post-call summary failure diagnostics survive call closure without persisting provider secrets',async t=>{
 const f=await fixture(t);f.created();f.log.audit({type:'call.closed',voiceSessionId:'v1'});
 assert.equal(f.log.audit({type:'call.report-error',voiceSessionId:'v1',reportId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',stage:'summary',error:'summary-timeout',providerResponse:'SECRET'}),true);
 f.log.audit({type:'call.report-error',voiceSessionId:'v1',reportId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',stage:'status-start',error:'call-status-target-unconfirmed'});
 f.log.audit({type:'call.report-error',voiceSessionId:'v1',reportId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',stage:'summary',error:'Bearer SECRET'});
 await f.log.close();const rows=await f.rows();assert.equal(rows.at(-3).error,'summary-timeout');assert.equal(rows.at(-2).error,'call-status-target-unconfirmed');assert.equal(rows.at(-1).error,'call-report-operation-failed');assert(!JSON.stringify(rows).includes('SECRET'));
});

test('summary styling diagnostics survive closure and do not retain card content or raw receipts',async t=>{
 const f=await fixture(t);f.created();f.log.audit({type:'call.closed',voiceSessionId:'v1'});
 const fields={voiceSessionId:'v1',reportId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'};
 assert(f.log.audit({...fields,type:'call.report-error',stage:'summary-style',error:'call-card-target-unconfirmed',card:'SECRET'}));
 assert(f.log.audit({...fields,type:'call.summary-styled',messageId:'om_owned',receipt:'SECRET'}));
 await f.log.close();const rows=await f.rows();assert.equal(rows.at(-2).error,'call-card-target-unconfirmed');assert.equal(rows.at(-1).messageId,'om_owned');assert(!JSON.stringify(rows).includes('SECRET'));
});

test('a dropped or skipped conversation record is logged by name only',async t=>{
  const f=await fixture(t);f.created();
  f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'context-dropped',text:'SECRET'});
  f.log.audit({type:'call.record-skipped',voiceSessionId:'v1',reason:'refused-earlier',context:'SECRET'});
  await f.log.close();const rows=await f.rows();assert(!JSON.stringify(rows).includes('SECRET'));
  assert.deepEqual(rows.slice(1).map(row=>[row.type,row.stage??row.reason]),[['call.provider-status','context-dropped'],['call.record-skipped','refused-earlier']]);
});

test('V\'s first words kept before its reply are logged as numbers only',async t=>{
  const f=await fixture(t);f.created();
  f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'media-early',earlyMs:420,lateMs:60,elapsedMs:18200,audio:'SECRET'});
  await f.log.close();const rows=await f.rows();assert(!JSON.stringify(rows).includes('SECRET'));
  assert.deepEqual(rows.slice(1).map(row=>[row.stage,row.elapsedMs,row.earlyMs,row.lateMs]),[['media-early',18200,420,60]]);
});

test('a call dialled again after a cut connection records what the page saw, as numbers and flags only',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'call.resumed',voiceSessionId:'v1',code:1006,clean:false,quietMs:120,heldMs:147500,online:true,hidden:false,net:'4g',note:'SECRET',text:'SECRET'}));
 assert(f.log.audit({type:'call.resumed',voiceSessionId:'v1',code:-1,quietMs:'SECRET',net:'SECRET words'}));
 assert(f.log.audit({type:'call.continuation',voiceSessionId:'v1',turns:3,remainingChars:30,text:'SECRET'}));
 await f.log.close();const rows=(await f.rows()).filter(e=>e.type==='call.resumed');
 const continuation=(await f.rows()).find(e=>e.type==='call.continuation');
 assert.deepEqual([continuation.turns,continuation.remainingChars],[3,30]);
 assert(!JSON.stringify(continuation).includes('SECRET'));
 assert.deepEqual([rows[0].code,rows[0].clean,rows[0].quietMs,rows[0].heldMs,rows[0].online,rows[0].hidden,rows[0].net],[1006,false,120,147500,true,false,'4g']);
 assert.deepEqual([rows[1].code,rows[1].quietMs,rows[1].net],[undefined,undefined,undefined]);assert(!JSON.stringify(rows).includes('SECRET'));
});
test('GPT Live media connection stages are recorded as bare state names',async t=>{
 const f=await fixture(t);assert(f.created('v1','gpt-live-11'));
 for(const stage of ['media-connecting','media-ice-checking','media-connected','media-CONNECTED; token=SECRET'])f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage,elapsedMs:812,candidate:'SECRET'});
 await f.log.close();const rows=(await f.rows()).filter(e=>e.type==='call.provider-status');
 assert.deepEqual(rows.map(e=>e.stage),['media-connecting','media-ice-checking','media-connected']);assert.equal(rows[2].elapsedMs,812);
 assert(!JSON.stringify(rows).includes('SECRET'));
});

test('the record keeps which way a call ended and what the voice service said when it ended it', async t => {
 const f = await fixture(t); f.created();
 f.log.audit({type: 'call.provider-status', voiceSessionId: 'v1', stage: 'upstream-closed', sessionAgeMs: 263000, reason: 'max_duration', 'error.code': 'E1001', 'error.message': 'limit\nreached', 'bad key!': 'x', audio: {x: 1}});
 f.log.audit({type: 'call.closed', voiceSessionId: 'v1', why: 'provider-upstream-closed'});
 await f.log.close(); const rows = await f.rows();
 const said = rows.find(r => r.type === 'call.provider-status' && r.stage === 'upstream-closed');
 assert.deepEqual([said['closed.reason'], said['closed.error.code'], said['closed.error.message'], said.sessionAgeMs, 'closed.bad key!' in said, 'closed.audio' in said], ['max_duration', 'E1001', 'limit reached', 263000, false, false]);
 assert.equal(rows.find(r => r.type === 'call.closed').why, 'provider-upstream-closed');
});

test('a reason for ending that is not one of the service\'s own words is not kept', async t => {
 const f = await fixture(t); f.created();
 f.log.audit({type: 'call.closed', voiceSessionId: 'v1', why: '用户说了 SECRET'});
 await f.log.close(); const rows = await f.rows();
 assert.equal(rows.find(r => r.type === 'call.closed').why, undefined);
});

test('uplink stalls and recognised playback echo keep only their timings, flags and response ids',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'input-burst',stalledMs:13000,arrivedMs:12900,droppedMs:9000,audio:'SECRET'}));
 assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'input-backlog-dropped',droppedMs:-5}));
 assert(f.log.audit({type:'input.playback-echo',voiceSessionId:'v1',responseId:'story',text:'SECRET'}));
 assert(f.log.audit({type:'input.playback-echo-reply',voiceSessionId:'v1',responseId:'echo-answer'}));
 assert(f.log.audit({type:'transcript',voiceSessionId:'v1',role:'user',text:'fixture',final:true,playbackEcho:true}));
 assert(f.log.audit({type:'transcript',voiceSessionId:'v1',role:'user',text:'fixture',final:true,playbackEcho:'SECRET'}));
 await f.log.close();const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual([rows[1].stalledMs,rows[1].arrivedMs,rows[1].droppedMs],[13000,12900,9000]);
 assert.equal(rows[2].stage,'input-backlog-dropped');assert.equal(rows[2].droppedMs,undefined);
 assert.deepEqual([rows[3].type,rows[3].responseId,rows[4].responseId],['input.playback-echo','story','echo-answer']);
 assert.equal(rows[5].playbackEcho,true);assert.equal(rows[6].playbackEcho,undefined);
});

test('floor judgements keep the heard line, probability, timing and outcome, nothing else',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'floor.judged',voiceSessionId:'v1',responseId:'lesson',turnId:'turn',heard:'阿姨，帮我开下灯',toV:false,probability:0.07,ms:512,outcome:'dropped',held:2,said:'SECRET'}));
 assert(f.log.audit({type:'floor.judged',voiceSessionId:'v1',responseId:'lesson',heard:'你为什么这样讲',toV:null,probability:null,ms:null,outcome:'fallback'}));
 assert.equal(f.log.audit({type:'floor.judged',voiceSessionId:'v1',outcome:'SECRET'}),false);
 await f.log.close();const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual({...rows[1],schema:undefined,captureId:undefined,sequence:undefined,at:undefined,sessionKey:undefined,provider:undefined,model:undefined,modelSource:undefined,voiceSessionId:undefined},
  {schema:undefined,captureId:undefined,sequence:undefined,at:undefined,sessionKey:undefined,provider:undefined,model:undefined,modelSource:undefined,voiceSessionId:undefined,type:'floor.judged',outcome:'dropped',toV:false,probability:0.07,ms:512,heard:'阿姨，帮我开下灯',turnId:'turn',responseId:'lesson'});
 assert.equal(rows[2].outcome,'fallback');assert.equal(rows[2].toV,null);assert.equal(rows[2].probability,null);assert.equal(rows[2].ms,undefined);
});

test('SeedRealtime preserves an owner-bound end reason and the provider failure classification',async t=>{
  const f=await fixture(t);
  f.created('camera','seedrealtime');
  f.log.audit({type:'call.provider-status',voiceSessionId:'camera',stage:'upstream-error',upstreamCode:'55000000',category:'upstream-transient'});
  f.log.audit({type:'call.closed',voiceSessionId:'camera',why:'provider-error'});
  await f.log.close();
  const rows=await f.rows();
  assert.deepEqual(rows.map(row=>row.provider),['seedrealtime','seedrealtime','seedrealtime']);
  assert.equal(rows[1].upstreamCode,'55000000');
  assert.equal(rows[2].why,'provider-error');
});

test('a made picture keeps how long making, storing and the page receipt took, never a path or address',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'make',phase:'start'}));
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'make',phase:'result',ok:true,exitCode:0,generateMs:10840.6,storeMs:1150,bytes:347610,format:'jpg',file:'/tmp/SECRET.jpg',url:'https://cdn.example/SECRET.jpg'}));
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'make',phase:'published',shown:true,ackMs:420}));
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'other',phase:'result',ok:false,exitCode:2,generateMs:-5,format:'../SECRET'}));
 assert.equal(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'make',phase:'SECRET'}),false);
 await f.log.close();const rows=(await f.rows()).filter(row=>row.type==='tool.media-cli');
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual(rows.map(({phase,ok,exitCode,generateMs,storeMs,bytes,format,shown,ackMs})=>({phase,ok,exitCode,generateMs,storeMs,bytes,format,shown,ackMs})),[
  {phase:'start',ok:undefined,exitCode:undefined,generateMs:undefined,storeMs:undefined,bytes:undefined,format:undefined,shown:undefined,ackMs:undefined},
  {phase:'result',ok:true,exitCode:0,generateMs:10841,storeMs:1150,bytes:347610,format:'jpg',shown:undefined,ackMs:undefined},
  {phase:'published',ok:undefined,exitCode:undefined,generateMs:undefined,storeMs:undefined,bytes:undefined,format:undefined,shown:true,ackMs:420},
  {phase:'result',ok:false,exitCode:2,generateMs:undefined,storeMs:undefined,bytes:undefined,format:undefined,shown:undefined,ackMs:undefined},
 ]);
});

test('a camera picture lent to a tool is logged by use and age only, never the picture or its address',async t=>{
  const f=await fixture(t);f.created();
  f.log.audit({type:'call.live-frame',voiceSessionId:'v1',use:'create',ageMs:812.4,still:false,url:'https://SECRET.example/f.jpg',bytes:'SECRET'});
  f.log.audit({type:'call.live-frame',voiceSessionId:'v1',use:'other',ageMs:1});
  await f.log.close();const rows=await f.rows();assert(!JSON.stringify(rows).includes('SECRET'));
  assert.deepEqual(rows.slice(1).map(row=>[row.type,row.use,row.ageMs,row.still]),[['call.live-frame','create',812,false]]);
});

test('Feishu delivery times and after-call creations are kept for a closed call, as ids and short words only',async t=>{
 const f=await fixture(t);f.created();f.log.audit({type:'call.closed',voiceSessionId:'v1'});
 assert(f.log.audit({type:'reply.delivery-confirmed',voiceSessionId:'v1',kind:'result',id:'run-1:final',receipt:{messageId:'om_1',raw:'SECRET'},text:'SECRET'}));
 assert(f.log.audit({type:'reply.delivery-failed',voiceSessionId:'v1',kind:'SECRET',id:7,error:'timeout'}));
 assert(f.log.audit({type:'task.delivery-native-owned',voiceSessionId:'v1',runId:'run-1',kind:'final'}));
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'make',phase:'after-call',ok:true,url:'SECRET'}));
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'make2',phase:'after-call',ok:false,reason:'SECRET'}));
 assert.equal(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'late',phase:'start'}),true,'a late phase row of an owned call is kept');
 await f.log.close();const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 const confirmed=rows.find(r=>r.type==='reply.delivery-confirmed');assert.equal(confirmed.kind,'result');assert.equal(confirmed.id,'run-1:final');assert.equal(confirmed.messageId,'om_1');
 const failed=rows.find(r=>r.type==='reply.delivery-failed');assert.equal(failed.kind,undefined);assert.equal(failed.id,'7');
 assert.equal(rows.find(r=>r.type==='task.delivery-native-owned').runId,'run-1');
 const after=rows.filter(r=>r.phase==='after-call');assert.deepEqual(after.map(r=>[r.ok,r.reason]),[[true,undefined],[false,undefined]]);
});

test('what V made, sent on to the conversation during the call, is logged as whether it went and why not, never the address',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'make',phase:'to-chat',ok:true,url:'https://SECRET.example/a.png'}));
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'again',phase:'to-chat',ok:true,reason:'already-sent'}));
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'none',phase:'to-chat',ok:false,reason:'no-target'}));
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'fail',phase:'to-chat',ok:false,reason:'send-failed',error:'SECRET'}));
 assert(f.log.audit({type:'tool.media-cli',voiceSessionId:'v1',callId:'odd',phase:'to-chat',ok:'yes',reason:'SECRET'}));
 await f.log.close();const rows=await f.rows();assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual(rows.filter(r=>r.phase==='to-chat').map(r=>[r.callId,r.ok,r.reason]),
   [['make',true,undefined],['again',true,'already-sent'],['none',false,'no-target'],['fail',false,'send-failed'],['odd',false,undefined]]);
});

test('a status answer is logged as a line count and whether a step was known, never the words',async t=>{
  const f=await fixture(t);f.created();
  f.log.audit({type:'backend.status-answered',voiceSessionId:'v1',callId:'where',lines:2,step:true,recent:['SECRET'],text:'SECRET'});
  await f.log.close();const rows=await f.rows();assert(!JSON.stringify(rows).includes('SECRET'));
  assert.deepEqual(rows.slice(1).map(row=>[row.type,row.callId,row.lines,row.step]),[['backend.status-answered','where',2,true]]);
});

test('the lite backend keeps its timings and kinds, never a query or what was found',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'lesson.lookups',voiceSessionId:'v1',ms:2101.4,query:'SECRET',lookups:[{name:'memory_search',ms:2100,chars:900,text:'SECRET'},{index:1,late:true},{name:'web_search',ms:40,failed:'SECRET reason'}]}));
 assert(f.log.audit({type:'lesson.opening',voiceSessionId:'v1',callId:'c1',kind:'discuss',chars:42,say:'SECRET'}));
 assert(f.log.audit({type:'lesson.continued',voiceSessionId:'v1',callId:'c2',from:'c1',kind:'secret',waitMs:120.6,chars:80}));
 await f.log.close();const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual(rows[1].lookups,[{name:'memory_search',ms:2100,chars:900},{late:true},{name:'web_search',ms:40,failed:true}]);assert.equal(rows[1].ms,2101);
 assert.deepEqual([rows[2].kind,rows[2].chars],['discuss',42]);
 assert.deepEqual([rows[3].from,rows[3].kind,rows[3].waitMs],['c1',undefined,121]);
});

test('the camera hand-over keeps its step and why, never words',async t=>{
  const f=await fixture(t);f.created('v1','ultra');
  assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'camera-handover',step:'to-primary',why:'camera-off',turns:2,text:'SECRET'}));
  await f.log.close();const rows=await f.rows();
  assert(!JSON.stringify(rows).includes('SECRET'));
  const row=rows.find(r=>r.stage==='camera-handover');
  assert.equal(row.step,'to-primary');assert.equal(row.why,'camera-off');assert.equal(row.turns,2);
});

test('what Ultra made of words over V keeps its kind and timing, never words',async t=>{
  const f=await fixture(t);f.created('v1','ultra');
  assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-floor',kind:'dash',after:false,ms:640,text:'SECRET'}));
  assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-floor',kind:'SECRET',ms:-1}));
  await f.log.close();const rows=(await f.rows()).filter(r=>r.stage==='ultra-floor');
  assert(!JSON.stringify(rows).includes('SECRET'));
  assert.deepEqual([rows[0].kind,rows[0].after,rows[0].ms],['dash',false,640]);
  assert.equal(rows[1].kind,undefined);
});

test('what the writer was given from the call context is kept as sizes and counts, never words',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'lesson.context',voiceSessionId:'v1',callId:'c1',callChars:5200,earlierChars:1800,backgroundChars:3000,memoryChars:2400,webChars:0,turns:22,callerTurns:11,cut:2,scripts:2,unsaid:1,lookups:4,tasks:0,call:'SECRET',ask:'SECRET'}));
 await f.log.close();const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual([rows[1].type,rows[1].callChars,rows[1].unsaid,rows[1].lookups],['lesson.context',5200,1,4]);
});

test('discussion mode is kept as flags and numbers, never words',async t=>{
 const f=await fixture(t);f.created();
 assert(f.log.audit({type:'discussion.on',voiceSessionId:'v1',chars:120,topic:'SECRET'}));
 assert(f.log.audit({type:'discussion.turn',voiceSessionId:'v1',turn:2,discussion:true,probability:0.9,ms:300,toWriter:false,turnText:'SECRET'}));
 assert(f.log.audit({type:'discussion.started',voiceSessionId:'v1',callId:'host-lesson-1',said:true,turn:'SECRET'}));
 await f.log.close();const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual([rows[1].type,rows[1].chars],['discussion.on',120]);
 assert.deepEqual([rows[2].turn,rows[2].discussion,rows[2].probability,rows[2].ms,rows[2].toWriter],[2,true,0.9,300,false]);
 assert.deepEqual([rows[3].type,rows[3].callId,rows[3].said],['discussion.started','host-lesson-1',true]);
});

test('Ultra model receipts contain only model, timing and cumulative counts, never client or provider payloads', async t=>{
 const f=await fixture(t); f.created('v1','ultra');
 const row={type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-asr-qwen',text:'SECRET',raw:'SECRET',apiKey:'SECRET'};
 assert(f.log.audit({...row,kind:'started',model:'qwen-audio-3.1-asr-flash-streaming'}));
 assert(f.log.audit({...row,kind:'usage',seconds:12,inputTokens:125,outputTokens:24}));
 assert.equal(f.log.audit({...row,kind:'usage',seconds:12,inputTokens:-1,outputTokens:24}),false);
 assert(f.log.audit({...row,stage:'ultra-tts-seed3',transport:'ws',firstPcmMs:239,language:'fr',expressive:true}));
 assert(f.log.audit({...row,stage:'ultra-tts-fallback',transport:'SECRET',reason:'SECRET',language:'SECRET'}));
 assert(f.log.audit({...row,kind:'started',model:'qwen3.8-livetranslate-flash-realtime'}));
 for(const kind of ['renewed','renewal-failed','drain-failed']) assert(f.log.audit({...row,kind}));
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.equal(rows[1].model,'qwen-audio-3.1-asr-flash-streaming');
 assert.equal(rows[2].inputTokens,125);
 assert.equal(rows[3].firstPcmMs,239);
 assert.equal(rows[3].language,'fr');
 assert.equal(rows[4].stage,'ultra-tts-fallback');
 assert.equal(rows[5].model,'qwen3.8-livetranslate-flash-realtime');
 assert.deepEqual(rows.slice(6).map(e=>e.kind),['renewed','renewal-failed','drain-failed']);
});

test('ASR opening diagnostics accept a status or a fixed label without server errors or addresses',async t=>{
 const f=await fixture(t); f.created('v1','ultra');
 const row={type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-asr-qwen',kind:'opening-failed',error:'SECRET'};
 for(const category of ['http-429','http-503','transport','http-403 SECRET','http-401\nSECRET',['auth']])
   assert(f.log.audit({...row,category}));
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual(rows.slice(1).map(r=>r.category),['http-429','http-503','transport',undefined,undefined,undefined]);
});

for (const provider of ['ultra','x']) test(provider+' context receipts contain only status and latency, never dialogue',async t=>{
 const f=await fixture(t); f.created('v1',provider);
 const row={type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-asr-seed-context',
   text:'SECRET',alternative:'SECRET',raw:'SECRET',language:'SECRET'};
 for(const kind of ['sent','applied','disabled']) assert(f.log.audit({...row,kind,ms:510}));
 assert.equal(f.log.audit({...row,kind:'SECRET'}),false);
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual(rows.slice(1).map(r=>r.ms),[510,510,510]);
});

test('room isolation and dialect receipts retain only bounded labels',async t=>{
 const f=await fixture(t); f.created('v1','ultra');
 const event={type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-room',kind:'activity',
   text:'SECRET',raw:'SECRET',sample:'SECRET',voice:'SECRET',score:.92,vector:['SECRET'],reason:'SECRET'};
 for(const via of ['ready','isolate','reference','other','overlap','conflict','catchup','unavailable','SECRET'])
   assert(f.log.audit({...event,via}));
 for(const language of ['zh-CN-x-sichuan','yue','zh-CN-x-constructor','zh-CN-x-SECRET','SECRET',42])
   assert(f.log.audit({...event,stage:'ultra-tts-seed3',transport:'ws',language}));
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert(!rows.some(r=>'score'in r||'vector'in r||'sample'in r));
 assert.deepEqual(rows.filter(r=>r.stage==='ultra-room').map(r=>r.via),
   ['ready','isolate','reference','other','overlap','conflict','catchup','unavailable',undefined]);
 assert.deepEqual(rows.filter(r=>r.stage==='ultra-tts-seed3').map(r=>r.language),
   ['zh-CN-x-sichuan','yue',undefined,undefined,undefined,undefined]);
});

test('input costs include abandoned drafts, never the words or audio', async t => {
 const f=await fixture(t); f.created('v1','ultra');
 const row={type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-input',draftsStarted:4,asrTailMs:463,
   pausedDraft:true,toolPending:'SECRET',recognized:false,text:'SECRET',raw:'SECRET',pcm:'SECRET'};
 assert(f.log.audit(row));
 for(const n of [-1,1001,2.5,'4',null])assert.equal(f.log.audit({...row,draftsStarted:n}),false);
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.equal(rows.length,2);
 assert.equal(rows[1].draftsStarted,4);
 assert.equal(rows[1].asrTailMs,463);
 assert.equal(rows[1].pausedDraft,true);
 assert.equal(rows[1].recognized,false);
 assert.equal(rows[1].toolPending,undefined);
});

test('only scalar turn and playback measurements survive, including withdrawn Ultra drafts',async t=>{
 const f=await fixture(t);f.created('v1','ultra');
 const status={type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-turn',tailOverlap:true,
   asrTailMs:300,inputEndToFirstAudioMs:1205,firstTextMs:490,firstPieceMs:590,synthesisWaitMs:310,audioQueueMs:5,finalToSynthesisMs:560,synthesisToPcmMs:345,speechEndToFirstAudioMs:905,tailWaitMs:400,piecesPrepared:1,speculated:false,
   usage:{secret:'SECRET'},tool:'SECRET',responseId:'SECRET',text:'SECRET',speculatedBeforeEndMs:-1};
 assert(f.log.audit(status));
 assert(f.log.audit({...status,stage:'ultra-held-withdrawn',piecesPrepared:3,inputEndToFirstAudioMs:'SECRET',asrTailMs:-1,speechEndToFirstAudioMs:'SECRET',tailWaitMs:900000}));
 assert(f.log.audit({type:'client.playback-stats',voiceSessionId:'v1',stats:{burstStarts:2,burstUnderflows:1,raw:'SECRET'}}));
 assert(f.log.audit({...status,failed:true,status:503,message:'SECRET'}));
 assert(f.log.audit({...status,failed:true,status:123456789}));
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.equal(rows[1].finalToFirstPcmMs,905);
 assert.equal(rows[1].asrTailMs,300);
 assert.equal(rows[1].inputEndToFirstAudioMs,1205);
 assert.equal(rows[2].inputEndToFirstAudioMs,undefined);
 assert.equal(rows[2].asrTailMs,undefined);
 assert.equal(rows[1].finalToSynthesisMs,560);
 assert.equal(rows[1].synthesisToPcmMs,345);
 assert.deepEqual([rows[1].firstPieceMs,rows[1].synthesisWaitMs,rows[1].audioQueueMs],[590,310,5]);
 assert.equal(rows[1].tailWaitMs,400);
 assert.equal(rows[1].piecesPrepared,1);
 assert.equal(rows[1].speculatedBeforeEndMs,undefined);
 assert.equal(rows[2].piecesPrepared,undefined);
 assert.equal(rows[2].finalToFirstPcmMs,undefined);
 assert.equal(rows[2].tailWaitMs,undefined);
 assert.deepEqual(rows[3].stats,{burstStarts:2,burstUnderflows:1});
 assert.deepEqual([rows[4].failed,rows[4].status,rows[5].status],[true,503,undefined]);
});

test('room audit retains only anonymous recognition and admission evidence',async t=>{
 const f=await fixture(t);f.created('v1','ultra');f.created('v2','seeduplex');
 const log=(kind,voiceSessionId='v1')=>f.log.audit({type:'call.provider-status',voiceSessionId,stage:'ultra-room',kind,local:true,cloud:false,matched:false,playing:true,recognitionLagMs:123,prior:'SECRET',speakerId:'SECRET',text:'SECRET',vector:['SECRET']});
 const record=(kind,voiceSessionId='v1')=>f.log.audit({type:'call.provider-status',voiceSessionId,stage:'ultra-recording',kind,path:'SECRET',text:'SECRET'});
 assert.equal(record('saved','v2'),false);
 assert.equal(record('SECRET'),false);
 for(const kind of ['recording','saving','saved'])assert(record(kind));
 assert.equal(log('final','v2'),false);
 assert.equal(log('SECRET'),false);
 for(const k of ['ready','final','paired','recovered','bypass','interval'])assert(log(k));
 const sent=people=>f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-room',kind:'sent',people,playing:true,text:'SECRET'});
 const timing=(kind,via,spanLagsMs)=>f.log.audit({type:'call.provider-status',voiceSessionId:'v1',
   stage:'ultra-room',kind,via,spanLagsMs,words:['SECRET'],text:'SECRET'});
 assert(timing('final','SECRET',[8250,1190]));
 assert(timing('final','SECRET',[790,'SECRET']));
 assert(timing('final','SECRET',[-1,180001]));
 assert(timing('final','SECRET',Array(25).fill(10)));
 const wait=(via,ms)=>f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-room',
   kind:'wait',via,ms,arguments:'SECRET',audio:'SECRET',text:'SECRET'});
 assert(wait('result',500));
 assert(wait('receipt',1200));
 const result=(kind,responseId,voiceSessionId='v1')=>f.log.audit({type:'call.provider-status',voiceSessionId,
   stage:'ultra-result',kind,callId:'job',responseId,arguments:'SECRET',text:'SECRET',audio:'SECRET'});
 assert(!result('ready',undefined,'v2'));
 assert(!result('SECRET'));
 assert(!result('selected'));
 assert(result('ready','SECRET'));
 assert(result('selected','reply'));
 assert(timing('endpoint','receipt',[10]));
 assert(!wait('SECRET',300));
 assert(!wait('search',-1));
 assert(timing('endpoint','SECRET',[10]));
 assert(timing('endpoint','switch',[10]));
 const hint=(basis,ms)=>f.log.audit({type:'call.provider-status',voiceSessionId:'v1',
   stage:'ultra-room',kind:'endpoint',via:'speaker-end',basis,ms,text:'SECRET',speaker:'SECRET'});
 assert(hint('word',740));
 assert(hint('exchange',260));
 assert(hint('onset',0));
 assert(hint('SECRET',2001));
 assert(log('end-unavailable'));
 assert(log('end-recovered'));
 assert(timing('continued','result',[10]));
 for(const via of ['split','joined','released','confirmed-only'])assert(timing('continued',via,[10]));
 assert(timing('continued','SECRET',[10]));
 assert(timing('handoff','audio',[10]));
 assert(timing('handoff','windows',[10]));
 assert(timing('handoff','change',[10]));
 assert(timing('preview','silent',[10]));
 assert(!timing('preview','SECRET',[10]));
 assert(sent([2,1,2]));
 assert.equal(sent(['SECRET']),false);
 assert.equal(sent([1,999]),false);
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.equal(rows.find(r=>r.kind==='final').recognitionLagMs,123);
 assert.equal(rows.find(r=>r.kind==='paired').local,undefined);
 assert.equal(rows.find(r=>r.stage==='ultra-result'&&r.kind==='selected').responseId,'reply');
 assert(rows.some(r=>r.kind==='endpoint'&&r.via==='receipt'));
 assert.deepEqual(rows.find(r=>r.kind==='sent').people,[2,1,2]);
 assert.deepEqual(rows.filter(r=>r.spanLagsMs).map(r=>r.spanLagsMs),[[8250,1190]]);
 assert.deepEqual(rows.filter(r=>r.kind==='continued').map(r=>r.via),['result','split','joined','released','confirmed-only',undefined]);
 assert.equal(rows.find(r=>r.kind==='wait').ms,500);
 assert.deepEqual(rows.filter(r=>r.kind==='endpoint').map(r=>r.via),['receipt',undefined,'switch','speaker-end','speaker-end','speaker-end','speaker-end']);
 assert.deepEqual(rows.filter(r=>r.via==='speaker-end').map(r=>[r.basis,r.ms]),[['word',740],['exchange',260],['onset',0],[undefined,undefined]]);
 assert.deepEqual(rows.filter(r=>r.kind==='end-unavailable').map(r=>r.via),[undefined]);
 assert.equal(rows.find(r=>r.via==='receipt').ms,1200);
 assert.deepEqual(rows.filter(r=>r.kind==='handoff').map(r=>r.via),['audio','windows','change']);
 assert.equal(rows.find(r=>r.kind==='preview').via,'silent');
});

test('reservation rehearsal minutes are scoped to the server call owner, not tool fields', async t=>{
  const f=await fixture(t); f.created();
  const event={type:'goal.closed',voiceSessionId:'v1',kind:'reservation',status:'not-booked',time:'19:00',fee:true,amount:150,sessionKey:'foreign',privateNote:'do-not-log'};
  assert.equal(f.log.audit({...event,voiceSessionId:'missing'}),false);
  assert(f.log.audit(event));
  assert(f.log.audit({type:'call.closed',voiceSessionId:'v1'}));
  assert.equal(f.log.audit(event),false);
  await f.log.close();
  const rows=await f.rows(), saved=rows.find(e=>e.type==='goal.closed');
  assert.equal(saved.sessionKey,rows[0].sessionKey);
  assert.equal(saved.rehearsal,true);assert.equal(saved.amount,150);
  assert.equal(saved.time,undefined);
  assert(!JSON.stringify(saved).includes('do-not-log'));
});

test('iPhone decision and delivery retain timings and real failure state, never arguments or output',async t=>{
 const f=await fixture(t);f.created();
 const event={voiceSessionId:'v1',args:'SECRET',result:{result:'SECRET'},name:'iphone_task'};
 assert(f.log.audit({...event,type:'iphone.route',route:'follow',decisionMs:201}));
 assert.equal(f.log.audit({...event,type:'tool.arguments'}),false);
 assert(f.log.audit({...event,type:'tool.delivered',status:'not_done',invokeToResultMs:303,resultToBridgeMs:0}));
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.equal(rows[1].decisionMs,201);
 assert.equal(rows[2].status,'not_done');
 assert.equal(rows[2].invokeToResultMs,303);
 assert.equal(rows[2].resultToBridgeMs,0);
});

test('Ultra overlap decisions store timing but never speech, prompts or plans',async t=>{
 const f=await fixture(t);
 f.created('v1','ultra');
 const event={type:'call.provider-status',stage:'ultra-listen',voiceSessionId:'v1',ms:512,kind:'keep',final:true,text:'SECRET',draft:'SECRET'};
 assert(f.log.audit(event));
 assert(f.log.audit({...event,kind:'resume',resumeText:'SECRET'}));
 assert(f.log.audit({...event,kind:'listen',final:false,disputed:true}));
 assert(f.log.audit({...event,kind:'listen',final:false,disputed:'SECRET'}));
 assert(f.log.audit({...event,kind:'listen',final:true,disputed:true}));
 assert.equal(f.log.audit({...event,kind:'SECRET'}),false);
 await f.log.close();
 const rows=await f.rows();
 assert.equal(rows[1].kind,'keep');
 assert.equal(rows[2].kind,'resume');
 assert.equal(rows[3].disputed,true);
 assert.equal(rows[4].disputed,undefined);
 assert.equal(rows[5].disputed,undefined);
 assert.equal(rows[1].ms,512);
 assert(!JSON.stringify(rows).includes('SECRET'));
});

test('Ultra handoff setup reports only its disposition on the WS voice',async t=>{
 const f=await fixture(t);f.created('v1','ultra');
 for(const [transport,handoffReady] of [['ws','primary'],['ws','waiting'],['http','primary'],['ws','SECRET']]){
   assert(f.log.audit({type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-tts-fallback',
     reason:'setup-timeout',language:'zh',transport,handoffReady,text:'SECRET'}));
 }
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.deepEqual(rows.filter(x=>x.stage==='ultra-tts-fallback').map(x=>x.handoffReady),['primary','waiting',undefined,undefined]);
});

test('Ultra clause flow admits only bounded timings, counts and codec, never audio, host or text',async t=>{
 const f=await fixture(t);f.created('v1','ultra');f.created('other');
 const event={type:'call.provider-status',voiceSessionId:'v1',stage:'ultra-tts-flow',transport:'http',codec:'opus',
  packets:8,completed:true,payloadBytes:21543,bodyChunks:42,maxBodyGapMs:210,maxJsonlSpanMs:517,maxDecodeMs:2,maxProbeMs:93,audioMs:2900,maxPacketGapMs:540,maxPcmGapMs:1210,maxDeficitMs:810,finalWaitMs:17,
  address:'SECRET',text:'SECRET',audio:'SECRET',url:'SECRET'};
 assert(f.log.audit(event));
 for(const invalid of [{voiceSessionId:'other'},{transport:'SECRET'},{codec:'SECRET'},{packets:0},{packets:1e9},
   {maxPcmGapMs:-2},{maxPacketGapMs:1.5},{audioMs:700000},{maxDeficitMs:NaN},{finalWaitMs:'SECRET'}])
   assert.equal(f.log.audit({...event,...invalid}),false);
 assert(f.log.audit({...event,stage:'ultra-tts-seed3',transport:'ws',prefetched:true,handoffReady:'spare'}));
 assert(f.log.audit({...event,bodyChunks:1000001,maxBodyGapMs:'SECRET'}));
 assert(f.log.audit({...event,transport:'ws'}));
 assert(f.log.audit({...event,maxBodyGapMs:-5,maxJsonlSpanMs:Infinity}));
 await f.log.close();
 const rows=await f.rows();
 assert(!JSON.stringify(rows).includes('SECRET'));
 assert.equal(rows.length,7);
 for(const k of ['stage','transport','codec','packets','completed','payloadBytes','bodyChunks','maxBodyGapMs','maxJsonlSpanMs','maxDecodeMs','maxProbeMs','audioMs','maxPacketGapMs','maxPcmGapMs','maxDeficitMs','finalWaitMs'])
   assert.equal(rows[2][k],event[k]);
 assert.equal(rows[3].codec,'opus');
 assert.equal(rows[3].prefetched,true);
 assert.equal(rows[3].handoffReady,'spare');
 assert.equal(rows[3].packets,undefined);
 for(const row of rows.slice(4,6)){
   assert.equal(row.bodyChunks,undefined);
   assert.equal(row.maxBodyGapMs,undefined);
   assert.equal(row.maxJsonlSpanMs,undefined);
 }
 assert.equal(rows[6].bodyChunks,42);
 assert.equal(rows[6].maxBodyGapMs,undefined);
 assert.equal(rows[6].maxJsonlSpanMs,undefined);
});

test('on-demand catalog records hit counts and approved identifiers, no queries or results',async t=>{
 const f=await fixture(t);f.created();
 for(const [operation,ok,name] of [['search',true,'SECRET'],['guide',true,'project-skill'],['invoke',false,'SECRET']])
   assert(f.log.audit({type:'tool.library',voiceSessionId:'v1',callId:'demo',operation,ok,name,ms:36,matchCount:0,localCount:1,query:'SECRET',args:{key:'SECRET'},result:'SECRET'}));
 for(const [ok,program,status] of [[false,'SECRET','denied'],[true,'printer','SECRET'],[true,'/path/SECRET','SECRET'],[true,'printer','running']])
   assert(f.log.audit({type:'tool.library',voiceSessionId:'v1',callId:'demo',operation:'invoke',name:'exec',ok,program,status,route:ok?'rpc':'SECRET'}));
 await f.log.close();
 const rows=(await f.rows()).filter(row=>row.type==='tool.library');
 assert.equal(rows[0].matchCount,0);
 assert.equal(rows[0].localCount,1);
 assert(rows.slice(1).every(r=>r.localCount===undefined && r.matchCount===undefined));
 assert.deepEqual(rows.map(r=>r.name),[undefined,'project-skill',undefined,undefined,'exec','exec','exec']);
 assert.deepEqual(rows.slice(-4).map(r=>r.route),[undefined,'rpc','rpc','rpc']);
 assert.deepEqual(rows.slice(-4).map(r=>[r.status,r.program]),[['denied',undefined],[undefined,'printer'],[undefined,undefined],['running','printer']]);
 assert(!JSON.stringify(rows).includes('SECRET'));
});

test('catalog failures keep a bounded reason only, never the query, selector or raw error',async t=>{
 const f=await fixture(t);f.created();
 for (const status of ['invalid-input','mixed-query','mixed-guide','not-found','unavailable','SECRET'])
   assert(f.log.audit({type:'tool.library',voiceSessionId:'v1',callId:'demo',operation:status==='mixed-query'?'search':'guide',
     status,ok:false,name:'SECRET',query:'SECRET',error:'SECRET'}));
 await f.log.close();
 const rows=(await f.rows()).filter(row=>row.type==='tool.library');
 assert.deepEqual(rows.map(r=>r.status),['invalid-input','mixed-query','mixed-guide','not-found','unavailable',undefined]);
 assert(!JSON.stringify(rows).includes('SECRET'));
});

test('acoustic offers expose aggregate timing only on Ultra',async t=>{
 const f=await fixture(t); f.created('v1','ultra');f.created('v2');
 const event={type:'call.provider-status',stage:'ultra-acoustic',voiceSessionId:'v1',ms:570,
   kind:'offer',text:'SECRET',score:'SECRET',audio:'SECRET',speakerId:'SECRET'};
 assert(f.log.audit({...event,kind:'wait'}));
 assert(f.log.audit(event));
 assert.equal(f.log.audit({...event,voiceSessionId:'v2'}),false);
 assert.equal(f.log.audit({...event,kind:'SECRET'}),false);
 await f.log.close();
 const rows=await f.rows();
 assert.equal(rows.at(-1).ms,570);
 assert(!JSON.stringify(rows).includes('SECRET'));
});

test('program receipts retain dimensions without code, filename, button labels or page text',async t=>{
 const f=await fixture(t);f.created();
 for (const shown of [true,false]) assert(f.log.audit({type:'tool.app',voiceSessionId:'v1',action:'open',mode:'file',
   shown,canvas:{width:640,height:360,html:'SECRET'},path:'SECRET',text:'SECRET',error:'SECRET',buttons:['SECRET']}));
 await f.log.close();
 const rows=(await f.rows()).filter(r=>r.type==='tool.app');
 assert.deepEqual(rows.map(r=>[r.shown,r.width,r.height]),[[true,640,360],[false,undefined,undefined]]);
 assert.doesNotMatch(JSON.stringify(rows),/SECRET/);
});

test('speaker review keeps only the bounded result, never local voice evidence',async t=>{
  const f=await fixture(t);f.created('r1','ultra');
  for (const review of ['linked','presence','weak','conflict','mixed','SECRET']) {
    assert(f.log.audit({type:'call.provider-status',voiceSessionId:'r1',stage:'ultra-room',
      kind:'participant',review,local:'SECRET',score:.55,segments:['SECRET'],linked:'SECRET',via:'asr'}));
  }
  await f.log.close();
  const rows=await f.rows();
  assert(!JSON.stringify(rows).includes('SECRET'));
  assert.deepEqual(rows.filter(e=>e.kind==='participant').map(e=>e.review),
    ['linked','presence','weak','conflict','mixed',undefined]);
});
