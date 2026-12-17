import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,chmod,utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readCalls,readMessages,groupSessions,parseSince,sessionKeyEntryKind,bindingEntryKind,dayFiles} from '../lib/voice-calls.mjs';

// Invented fixtures only: no real chat IDs, names or call content.
const GROUP='agent:demo:feishu:group:oc_fixturegroup01';
const DIRECT='agent:demo:feishu:direct:ou_fixturepeer01';
const T0=Date.parse('2030-01-02T10:00:00+08:00');
const row=(at,voiceSessionId,type,extra={})=>({schema:'voice-text-audit-v1',captureId:'fixture',sequence:0,at,voiceSessionId,type,...extra});
const CALL_A='11111111-1111-4111-8111-111111111111',CALL_B='22222222-2222-4222-8222-222222222222',CALL_C='33333333-3333-4333-8333-333333333333';

async function fixture() {
  const root=await mkdtemp(join(tmpdir(),'voice-calls-'));
  const transcripts=join(root,'transcripts'),reports=join(root,'reports');
  await mkdir(transcripts,{mode:0o700});await mkdir(reports,{mode:0o700});
  const rows=[
    row(T0,CALL_A,'call.created',{sessionKey:GROUP,provider:'seeduplex',model:'demo-duplex'}),
    row(T0+1,CALL_A,'call.media',{sessionKey:GROUP,surface:'phone'}),
    row(T0+2,CALL_A,'call.entry',{sessionKey:GROUP,entryKind:'feishu-group',terminal:'ios'}),
    row(T0+1000,CALL_A,'transcript',{sessionKey:GROUP,role:'user',text:'今天的示例问题',final:true}),
    row(T0+1100,CALL_A,'transcript',{sessionKey:GROUP,role:'user',text:'回声',final:true,playbackEcho:true}),
    row(T0+1500,CALL_A,'transcript',{sessionKey:GROUP,role:'assistant',text:'示例',final:false,responseId:'r1'}),
    row(T0+1600,CALL_A,'transcript',{sessionKey:GROUP,role:'assistant',text:'示例回答',final:true,responseId:'r1'}),
    row(T0+2000,CALL_A,'tool.call',{sessionKey:GROUP,name:'web_search',callId:'c1'}),
    row(T0+2600,CALL_A,'tool.delivered',{sessionKey:GROUP,name:'web_search',callId:'c1',status:'ok'}),
    row(T0+3000,CALL_A,'transcript',{sessionKey:GROUP,role:'assistant',text:'被打',final:false,responseId:'r2'}),
    row(T0+3100,CALL_A,'transcript',{sessionKey:GROUP,role:'assistant',text:'断的话',final:false,responseId:'r2'}),
    row(T0+60000,CALL_A,'call.closed',{sessionKey:GROUP,why:'requested'}),
    row(T0+120000,CALL_B,'call.created',{sessionKey:DIRECT,provider:'gpt-live-11',model:'demo-live'}),
    row(T0+121000,CALL_B,'transcript',{sessionKey:DIRECT,role:'user',text:'私聊示例',final:true}),
    row(T0+150000,CALL_B,'call.closed',{sessionKey:DIRECT,why:'client-closed:1005'}),
    row(T0+200000,CALL_C,'call.created',{sessionKey:GROUP,provider:'seeduplex',model:'demo-duplex'}),
    row(T0+200001,CALL_C,'call.media',{sessionKey:GROUP,surface:'speaker'}),
  ];
  const file=join(transcripts,dayFiles(T0,T0)[0]);
  await writeFile(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\nnot json\n',{mode:0o600});
  await writeFile(join(reports,'44444444-4444-4444-8444-444444444444.json'),JSON.stringify({id:'44444444-4444-4444-8444-444444444444',entry:'feishu_fixture',name:'示例群',ownerId:CALL_A}),{mode:0o600});
  await utimes(join(reports,'44444444-4444-4444-8444-444444444444.json'),new Date(T0+61000),new Date(T0+61000));
  return {root,transcripts,reports};
}

test('session keys and bindings map to entry kinds',()=>{
  assert.equal(sessionKeyEntryKind(GROUP),'feishu-group');
  assert.equal(sessionKeyEntryKind(DIRECT),'feishu-direct');
  assert.equal(sessionKeyEntryKind('voice:guest:abc'),'guest');
  assert.equal(sessionKeyEntryKind(undefined),'other');
  assert.equal(bindingEntryKind({cliManaged:true,permissionProfile:'unidentified'}),'cli');
  assert.equal(bindingEntryKind({id:'public',permissionProfile:'unidentified'}),'public');
  assert.equal(bindingEntryKind({id:'x',permissionProfile:'personal-tianyi'}),'fixed');
  assert.equal(bindingEntryKind({permissionProfile:'feishu-current',kind:'group'}),'feishu-group');
  assert.equal(bindingEntryKind({permissionProfile:'feishu-current',kind:'direct'}),'feishu-direct');
});

test('--since accepts relative and ISO forms, bounded to 31 days',()=>{
  const now=T0;
  assert.equal(parseSince('24h',now),now-86400000);
  assert.equal(parseSince('90m',now),now-5400000);
  assert.equal(parseSince('2030-01-01',now),Date.parse('2030-01-01T00:00:00+08:00'));
  assert.throws(()=>parseSince('40d',now),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>parseSince('yesterday',now),{code:'INVALID_ARGUMENT'});
});

test('calls and session list: entry kind, label, duration, how it ended, device surface',async()=>{
  const f=await fixture();
  const calls=await readCalls({directory:f.transcripts,reportsDirectory:f.reports,since:T0-1000,until:T0+300000});
  assert.equal(calls.length,3);
  const a=calls.find(c=>c.voiceSessionId===CALL_A);
  assert.deepEqual([a.entryKind,a.terminal,a.label,a.durationMs,a.ended,a.userTurns,a.assistantTurns,a.toolCalls],['feishu-group','ios','示例群',60000,'requested',1,1,1]);
  assert.deepEqual([a.model,a.modelVersion],['seeduplex','demo-duplex'],'the id a caller picks, with the provider version beside it');
  const c=calls.find(x=>x.voiceSessionId===CALL_C);
  assert.deepEqual([c.entryKind,c.terminal,c.ended],['device','device',null]);
  const list=groupSessions(calls);
  assert.deepEqual(list.sessions.map(s=>[s.sessionKey,s.calls]),[[GROUP,2],[DIRECT,1]]);
  assert.equal(list.sessions[0].label,'示例群');
  assert.equal(list.sessions[0].lastCall.voiceSessionId,CALL_C);
  assert.deepEqual(groupSessions(calls,{entry:'feishu-direct'}).sessions.map(s=>s.sessionKey),[DIRECT]);
  assert.equal(groupSessions(calls,{limit:1}).truncated,true);
});

test('messages: finals in order, echo dropped, cut-off speech kept as partial, tool status merged',async()=>{
  const f=await fixture();
  const bySession=await readMessages({directory:f.transcripts,reportsDirectory:f.reports,since:T0-1000,until:T0+300000,sessionKey:GROUP});
  assert.deepEqual(bySession.calls.map(c=>c.voiceSessionId),[CALL_A,CALL_C]);
  assert.deepEqual(bySession.messages.map(m=>[m.role,m.text??m.tool.name,m.partial??m.tool?.status??null]),[
    ['user','今天的示例问题',null],['assistant','示例回答',null],['tool','web_search','ok'],['assistant','被打断的话',true]]);
  const byCall=await readMessages({directory:f.transcripts,reportsDirectory:f.reports,since:T0-1000,until:T0+300000,voiceSessionId:CALL_B});
  assert.deepEqual(byCall.messages.map(m=>m.text),['私聊示例']);
  assert.equal(byCall.calls[0].entryKind,'feishu-direct');
  const limited=await readMessages({directory:f.transcripts,reportsDirectory:f.reports,since:T0-1000,until:T0+300000,sessionKey:GROUP,limit:2});
  assert.equal(limited.truncated,true);assert.equal(limited.messages.length,2);
});

test('a log file readable by others is not read',async()=>{
  const f=await fixture();
  await chmod(join(f.transcripts,dayFiles(T0,T0)[0]),0o644);
  assert.equal((await readCalls({directory:f.transcripts,reportsDirectory:f.reports,since:T0-1000,until:T0+300000})).length,0);
});

test('group minutes use the intersection of call and session, not either selector',async()=>{
  const {transcripts:directory}=await fixture();
  const scope={directory,since:T0,until:T0+300000,sessionKey:GROUP};
  const other=await readMessages({...scope,voiceSessionId:CALL_B});
  assert.equal(other.calls.length,0);
  assert.equal(other.messages.length,0);
  const event = row(T0+201000,CALL_C,'goal.closed',{sessionKey:GROUP,kind:'reservation',rehearsal:true,status:'unknown',fee:true,amount:120,waitlist:true});
  await writeFile(join(directory,dayFiles(T0,T0)[0]),JSON.stringify(event)+'\n',{flag:'a'});
  const own=await readMessages({...scope,voiceSessionId:CALL_C});
  assert.equal(own.calls.length,1);
  assert.match(own.calls[0].minutes,/非实际订单.*结果未确认.*120 元.*未代排队/);
});
