import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {voiceCliFixture} from './helpers/voice-cli-fixture.mjs';
import {dayFiles} from '../lib/voice-calls.mjs';
import {renderActive,renderList,renderMessages} from '../lib/voice-calls-render.mjs';

// Invented fixtures only: no real chat IDs, names or call content.
const GROUP='agent:demo:feishu:group:oc_fixturegroup02';
const CALL='55555555-5555-4555-8555-555555555555';

async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'vvoice-calls-'));
  const transcripts=join(dir,'transcripts'),reports=join(dir,'reports');
  await mkdir(transcripts,{mode:0o700});await mkdir(reports,{mode:0o700});
  const at=Date.now()-120000,row=(offset,type,extra)=>JSON.stringify({schema:'voice-text-audit-v1',captureId:'fixture',sequence:0,at:at+offset,voiceSessionId:CALL,sessionKey:GROUP,type,...extra});
  const rows=[row(0,'call.created',{provider:'seeduplex',model:'demo-duplex'}),row(1,'call.entry',{entryKind:'feishu-group',terminal:'web'}),
    row(1000,'transcript',{role:'user',text:'编造的问题',final:true}),row(2000,'transcript',{role:'assistant',text:'编造的回答',final:true,responseId:'r1'}),
    row(3000,'tool.call',{name:'memory_search',callId:'k1'}),row(3500,'tool.delivered',{name:'memory_search',callId:'k1',status:'ok'}),
    row(60000,'call.closed',{why:'end-played'})];
  for(const day of new Set(dayFiles(at,at+60000)))await writeFile(join(transcripts,day),rows.join('\n')+'\n',{mode:0o600});
  const f=await voiceCliFixture({directory:dir,history:{transcriptsDirectory:transcripts,reportsDirectory:reports}});t.after(()=>f.close());return f;
}

test('calls commands read live calls, the session list and messages through the socket, without a call or Gateway request',async t=>{
  const f=await fixture(t);
  const active=await f.cli('calls','active');
  assert.equal(active.code,0);assert.deepEqual(active.value.result.calls,[]);assert.equal(typeof active.value.result.backgroundTasks,'number');
  const list=await f.cli('calls','list','--since','1d');
  assert.equal(list.code,0);const [session]=list.value.result.sessions;
  assert.deepEqual([session.sessionKey,session.entryKind,session.calls,session.totalMs,session.lastCall.ended],[GROUP,'feishu-group',1,60000,'end-played']);
  assert.equal((await f.cli('calls','list','--entry-kind','device')).value.result.sessions.length,0);
  const messages=await f.cli('calls','messages','--session',GROUP);
  assert.equal(messages.code,0);
  assert.deepEqual(messages.value.result.messages.map(m=>m.text??m.tool.name+':'+m.tool.status),['编造的问题','编造的回答','memory_search:ok']);
  assert.equal((await f.cli('calls','messages','--call','66666666-6666-4666-8666-666666666666')).code,4);
  assert.equal((await f.cli('status')).value.result.configuration.callHistory,true);
  assert.deepEqual(f.accessLog.map(e=>Object.keys(e).sort().join()),Array(5).fill('command,type'),'the access log names the command only');
  assert.equal(f.calls.filter(c=>c.method!=='tools.catalog').length,0);
});

test('calls arguments are checked before connecting',async t=>{
  const f=await fixture(t);
  for(const args of [['calls','messages'],['calls','messages','--session',GROUP,'--call',CALL],['calls','list','--entry-kind','wechat'],['calls','list','--limit','ten'],['calls','list','--since','40d'],['calls','messages','--call','bad id!']]){
    const result=await f.cli(...args);assert.equal(result.code,2,args.join(' '));assert.equal(result.value.error.code,'INVALID_ARGUMENT');
  }
  assert.equal((await f.cli('status','--table')).code,2);
});

test('--table prints a readable table for calls commands',async t=>{
  const f=await fixture(t);
  const table=async(...args)=>(await promisify(execFile)(process.execPath,[resolve(import.meta.dirname,'../bin/v-voice.mjs'),'--socket',f.socketPath,...args])).stdout;
  const list={stdout:await table('calls','list','--since','1d','--table')};
  assert.match(list.stdout,/1 个会话 · 1 通电话/u);assert.match(list.stdout,/飞书群/u);assert(list.stdout.includes(GROUP));
  const messages=await table('calls','messages','--call',CALL,'--table');
  assert.match(messages,/对方 +编造的问题/u);assert.match(messages,/memory_search → ok/u);
});

test('text rendering lays out invented results',()=>{
  const now=Date.parse('2030-01-02T12:00:00+08:00');
  const active=renderActive({calls:[{startedAt:now-65000,durationMs:65000,entryKind:'feishu-group',label:'示例群',caller:'示例同学',model:'demo-duplex',terminal:'ios',connecting:false},{startedAt:now-2000,durationMs:2000,entryKind:'public',label:null,caller:null,model:'demo-duplex',terminal:'web',connecting:true}],backgroundTasks:2},now);
  assert.match(active,/现在 1 通在打，1 通正在建连 · 后台任务 2/u);assert.match(active,/11:58:55 +1:05 +飞书群 +示例群 +示例同学/u);
  const list=renderList({window:{since:now-86400000},total:1,truncated:false,sessions:[{sessionKey:GROUP,entryKind:'feishu-direct',label:null,calls:3,totalMs:3723000,models:['demo-duplex'],lastCall:{startedAt:now-600000,ended:'requested'}}]},now);
  assert.match(list,/1 个会话 · 3 通电话/u);assert.match(list,/1:02:03/u);assert.match(list,/飞书私聊/u);
  const messages=renderMessages({total:2,truncated:false,calls:[{voiceSessionId:CALL,startedAt:now-60000,entryKind:'fixed',model:'demo-duplex',durationMs:60000,ended:'requested'}],
    messages:[{at:now-59000,voiceSessionId:CALL,role:'user',text:'编造'},{at:now-58000,voiceSessionId:CALL,role:'assistant',text:'回答',partial:true},{at:now-57000,voiceSessionId:CALL,role:'tool',tool:{name:'web_search',status:'error'}}]},now);
  assert.match(messages,/本人固定入口/u);assert.match(messages,/对方 +编造/u);assert.match(messages,/回答（未说完）/u);assert.match(messages,/web_search → error/u);
});
