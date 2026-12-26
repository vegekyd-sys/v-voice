import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {voiceService} from '../cloud/service.mjs';
import {ledger} from '../cloud/ledger.mjs';
import {cloudConnection,cloudUltra} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {SEEDUPLEX_VOICES} from '../lab/seeduplex-realtime-provider.mjs';
import {readAudio} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {createDirectVoiceService} from '../lab/realtime-direct-tools/session.mjs';

const rates={asrSeconds:100,ttsChars:3,prompt:2,cached:1,completion:4};
test('Trial credits are tenant-scoped and idempotent, markup applied once and missing data explicit',()=>{
  const db=ledger(':memory:');
  assert.throws(()=>db.open('a',rates));
  assert.equal(db.credit('a','first',1000),1);
  assert.equal(db.credit('a','first',1000),0);
  const call=db.open('a',rates);
  Object.assign(call.usage,{audioBytes16k:32000,ttsChars:2,prompt:10,cached:4,completion:5,chatRequests:1});
  assert.equal(call.settle().unconfirmed,1);
  call.settle();
  assert.equal(db.balance('a'),1000-2*(100+6+16+20));
  assert.equal(db.balance('b'),0);
  const next=db.open('a',{});
  next.usage.ttsChars=3;
  assert.deepEqual(next.settle().missing,['ttsChars']);
  db.close();
});
test('Cloud only accepts private hosted phones and encrypted endpoints',async()=>{
  assert.throws(()=>cloudConnection({VOICE_CLOUD_URL:'ws://localhost/v1/ultra',VOICE_CLOUD_TOKEN:'1'.repeat(64)}));
  const service=createDirectVoiceService({gateway:{},wsModule:await import('ws'),ultra:{bridge(){}}});
  assert.deepEqual(service.models().map(m=>m.id),['ultra']);
  await assert.rejects(service.reserve({model:'ultra',sessionKey:'guest',unidentified:true}),/飞书/);
  await service.dispose();
});
test('Real TLS, PCM, Ultra and local tool roundtrip with synthetic providers, no external calls',{timeout:10000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'voice-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','key','-out','cert','-days','1'],{cwd:dir,stdio:'ignore'});
  const token=randomBytes(32).toString('hex');
  const accounts=new Map([[createHash('sha256').update(token).digest('hex'),{tenant:'test',rates}]]);
  const db=ledger(':memory:');
  let turns=0,bytes=0;
  const calls=[],failures=[],received=[];
  const providers={
    createAsr:()=>({async connect(){},append(pcm){bytes+=pcm.length;},close(){}}),
    async *chat({messages}){
      received.push(messages.map(m=>({...m})));
      yield {type:'usage',usage:{prompt_tokens:10,completion_tokens:5,prompt_tokens_details:{cached_tokens:2}}};
      if (++turns===1) yield {type:'tools',calls:[{name:'memory_search',id:'test-call',arguments:'{"query":"sample"}'}]};
      else yield {type:'text',text:'查询到了。'};
    },
    async speak(text,{onPcm}){onPcm(Buffer.alloc(960,7));}
  };
  const server=voiceService({ledger:db,providers,accounts,tls:{cert:readFileSync(join(dir,'cert')),key:readFileSync(join(dir,'key'))}});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const env={VOICE_CLOUD_URL:'wss://127.0.0.1:'+server.address().port+'/v1/ultra',VOICE_CLOUD_TOKEN:token,VOICE_CLOUD_CA:join(dir,'cert')};
  const dial=cloudConnection(env);
  await assert.rejects(once(dial(),'open'));
  db.credit('test','init',1000000);
  await assert.rejects(once(cloudConnection({...env,VOICE_CLOUD_TOKEN:'0'.repeat(64)})(),'open'));
  const probe=dial(true);
  await once(probe,'open');
  probe.send(Buffer.alloc(960,1));
  assert.deepEqual(readAudio((await once(probe,'message'))[0])[0],Buffer.alloc(960,1));
  probe.close();
  assert.equal(db.recent('test').length,1);
  const audio=[];
  const bridge=cloudUltra(env).bridge({
    instructions:'test',inputSampleRate:16000,providerConfig:{apiKey:'DO-NOT-SEND'},sessionKey:'LOCAL',
    tools:[{type:'function',name:'memory_search',description:'read'}],
    onToolCall(call){calls.push(call);bridge.submitToolResult(call.callId,{result:'private fixture'});},
    onError:e=>failures.push(e.message),onAudio:pcm=>audio.push(pcm)
  },{speaker:SEEDUPLEX_VOICES.xiaohe});
  t.after(()=>bridge.close());
  assert.doesNotMatch(JSON.stringify(bridge.start),/DO-NOT-SEND|LOCAL/);
  await bridge.connect();
  await assert.rejects(once(dial(),'open'));
  bridge.sendAudio(Buffer.alloc(3200,1));
  bridge.sendUserMessage('test');
  for(let i=0;i<100&&!audio.length&&!failures.length;i++)await wait(20);
  assert.deepEqual(failures,[]);
  assert.equal(bytes,3200);
  assert.deepEqual(calls,[{callId:'test-call',name:'memory_search',args:{query:'sample'}}]);
  assert.match(JSON.stringify(received.at(-1)),/private fixture/);
  assert.deepEqual(audio[0],Buffer.alloc(960,7));
  bridge.close();
  await once(bridge.ws,'close');
  for(let i=0;i<20&&db.recent('test').length<2;i++)await wait(10);
  assert.equal(db.recent('test').length,2);
  const row=db.recent('test')[0];
  assert.doesNotMatch(row.detail,/private fixture|memory_search/);
  assert.equal(JSON.parse(row.detail).usage.receipts,2);
  assert.ok(row.delta<0);
  db.close();
});
