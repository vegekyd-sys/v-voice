import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {createMediaAuthorization,UNANSWERED_CODES} from './media-authorization.mjs';
import {toolErrorKind} from './tool-errors.mjs';

const GRANTED={groups:[{tools:[{id:'exec'},{id:'process'},{id:'web_search'}]}]};
const WITHDRAWN={groups:[{tools:[{id:'web_search'}]}]};
const timeout=()=>Object.assign(Error('Gateway request tools.catalog TIMEOUT'),{code:'TIMEOUT'});
const granted=catalog=>['exec','process'].every(id=>(catalog?.groups??[]).some(g=>(g.tools??[]).some(t=>t.id===id)));

// A Gateway double: each question waits for the test to answer it (or answers at once).
function gatewayDouble(){
  const questions=[];
  return {questions,read:()=>new Promise((resolve,reject)=>questions.push({resolve,reject})),
    answer(value){questions.shift().resolve(value);},fail(error){questions.shift().reject(error);}};
}
const timed=async promise=>{const at=performance.now();try{return {value:await promise,ms:performance.now()-at};}catch(error){return {error,ms:performance.now()-at};}};

test('a Gateway that answers decides at once, and its answer is the latest confirmation',async()=>{
  const g=gatewayDouble(),rows=[];
  const auth=createMediaAuthorization({read:g.read,granted,confirmedAt:null,graceMs:200,waitMs:400,audit:row=>rows.push(row)});
  const asked=timed(auth.authorize());
  await delay(5);g.answer(GRANTED);
  const {value,ms}=await asked;
  assert.deepEqual(value,{provisional:false});assert(ms<150);
  assert.equal(rows.at(-1).outcome,'granted');
});

test('Gateway timeout: a call it confirmed lately goes ahead after the grace, not after 20 s',async()=>{
  const g=gatewayDouble(),rows=[];
  const auth=createMediaAuthorization({read:g.read,granted,confirmedAt:performance.now(),graceMs:120,waitMs:2000,freshMs:60_000,audit:row=>rows.push(row)});
  const {value,ms}=await timed(auth.authorize());
  assert.deepEqual(value,{provisional:true});
  assert(ms>=100&&ms<600,'waited '+ms);
  assert.equal(rows.at(-1).outcome,'provisional');
  // The question is still open: a second creation joins it instead of sending another to a stalled Gateway.
  const again=timed(auth.authorize());
  await delay(20);assert.equal(g.questions.length,1);
  g.fail(timeout());
  assert.deepEqual((await again).value,{provisional:true});
  // An error that is no answer at all (lib/gateway-client.mjs codes) is not a refusal.
  for(const code of UNANSWERED_CODES){const p=auth.authorize();await delay(5);g.fail(Object.assign(Error(code),{code}));assert.deepEqual(await p,{provisional:true});}
});

test('Gateway timeout with no recent confirmation fails as unanswered within waitMs, and a later grant lets the next one through',async()=>{
  const g=gatewayDouble(),rows=[];let clock=0;
  const auth=createMediaAuthorization({read:g.read,granted,confirmedAt:0,now:()=>clock,graceMs:50,waitMs:150,freshMs:1000,audit:row=>rows.push(row)});
  clock=5000;// the call's own confirmation is older than freshMs
  const {error,ms}=await timed(auth.authorize());
  assert.equal(error.kind,'authorization-unanswered');assert(ms<600,'waited '+ms);
  assert.equal(toolErrorKind(error),'authorization-unanswered');
  assert.equal(rows.at(-1).outcome,'unanswered');
  // The Gateway recovers and answers the same question: the next creation does not wait.
  g.answer(GRANTED);await delay(5);
  clock=5100;
  const next=timed(auth.authorize());await delay(5);g.answer(GRANTED);
  assert.deepEqual((await next).value,{provisional:false});
  // ...and while it is fresh, a stall after the recovery goes ahead again.
  clock=5200;
  assert.deepEqual(await auth.authorize(),{provisional:true});
});

test('permission withdrawn: refused at once, a creation running on an earlier answer is aborted, and silence never overrides it',async()=>{
  const g=gatewayDouble();
  const auth=createMediaAuthorization({read:g.read,granted,confirmedAt:performance.now(),graceMs:60,waitMs:120,freshMs:60_000});
  // A creation goes ahead while the Gateway is slow; its execution listens to the authorization.
  assert.deepEqual(await auth.authorize(),{provisional:true});
  const running=auth.signal;
  assert.equal(running.aborted,false);
  // The Gateway then answers the open question: the tools are gone.
  g.answer(WITHDRAWN);await delay(5);
  assert.equal(running.aborted,true);
  assert.equal(running.reason.kind,'authorization-revoked');
  // The next one: the Gateway is slow again, but its last answer was no.
  const {error,ms}=await timed(auth.authorize());
  assert.equal(error.kind,'authorization-revoked');assert(ms<400);
  // A direct answer without the tools is refused without any grace.
  const p=timed(auth.authorize());await delay(5);g.answer(WITHDRAWN);
  assert.equal((await p).error.kind,'authorization-revoked');
  // Granted again by the Gateway: creations go ahead, under a signal that is not aborted.
  const q=auth.authorize();await delay(5);g.answer(GRANTED);
  assert.deepEqual(await q,{provisional:false});
  assert.equal(auth.signal.aborted,false);
});

test('an error the Gateway answers with is a refusal, not a stall',async()=>{
  const g=gatewayDouble();
  const auth=createMediaAuthorization({read:g.read,granted,confirmedAt:performance.now(),graceMs:500,waitMs:500});
  const p=timed(auth.authorize());await delay(5);
  g.fail(Object.assign(Error('Gateway request tools.catalog failed (FORBIDDEN)'),{code:'FORBIDDEN'}));
  const {error,ms}=await p;
  assert.equal(error.kind,'authorization-refused');assert(ms<200);
  // A local refusal (no account tools on this call) has no code at all: also a refusal.
  const q=timed(auth.authorize());await delay(5);g.fail(Error('当前通话没有账号工具权限'));
  assert.equal((await q).error.kind,'authorization-refused');
});

test('tool error categories come from where a call failed, never from its words',()=>{
  assert.equal(toolErrorKind(Error('x'),{aborted:true}),'cancelled');
  assert.equal(toolErrorKind(Object.assign(Error('x'),{kind:'tool-error'})),'tool-error');
  assert.equal(toolErrorKind(Object.assign(Error('x'),{kind:'made-up'})),'other');
  assert.equal(toolErrorKind(timeout()),'gateway-unanswered');
  assert.equal(toolErrorKind(Object.assign(Error('x'),{code:'INTERNAL'})),'gateway-error');
  assert.equal(toolErrorKind(Error('Gateway 超时了')),'other');
});
