import {scriptedUltra} from '../../scripts/candidate/scripted-ultra.mjs';
import {createUltraChat} from '../realtime-direct-tools/ultra-voice-provider.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as ws from 'ws';
import {reservationGoal} from './reservation-goal.mjs';
import {goalNote} from '../realtime-direct-tools/call-goal.mjs';
import {connectVoiceDevice} from './device-link.mjs';
import {fixtureMic,voiceFixture,TOKEN,until,SESSION} from './voice-fixture.mjs';

const brief = {branch:'模拟餐厅',date:'2027-01-12',times:['18:30','19:00'],party:4,alias:'顾先生'};
const record = {model:'ultra',reservationRehearsal:brief};
const update = (goal,event,fields={}) => goal.call('reservation_update',{event,...fields});
const details = {branch:brief.branch,date:brief.date,party:4,alias:brief.alias,time:'19:00'};

test('a denied slot stays closed; a room surcharge and waitlist are facts, not commitments',()=>{
  const g=reservationGoal(brief);
  g.heard();
  assert(update(g,'unavailable',{time:'18:30'}).ok);
  assert.doesNotMatch(goalNote(g),/18:30/);
  assert.match(goalNote(g),/19:00/);
  update(g,'full');
  update(g,'fee');
  update(g,'fee_known',{yuan:120});
  update(g,'waitlist');
  assert.match(goalNote(g),/不要重复问普通座/);
  assert.match(goalNote(g),/120元/);
  assert.equal(update(g,'offer',details).ok,false);
  assert.equal(g.result().status,'unknown');
  assert.equal(g.call('web_search',{}).ok,false);
  update(g,'stop');
  assert.equal(g.result().status,'not-booked');
  assert.equal(update(g,'confirmed',details).ok,false);
  assert.doesNotMatch(goalNote(reservationGoal(brief)),/120元|已满/);
});

test('a booking requires matching terms and a later acknowledgment, even across tool batches',()=>{
  const g=reservationGoal(brief);
  g.heard();
  for (const change of [{time:'18'},{date:'2027-01-13'},{party:2},{branch:'西店'},{yuan:100}])
    assert.equal(update(g,'offer',{...details,...change}).ok,false);
  assert(update(g,'offer',details).ok);
  assert.equal(update(g,'confirmed',details).ok,false);
  assert.equal(g.result().status,'unknown');
  g.heard();
  assert.equal(update(g,'confirmed',{...details,alias:'王先生'}).ok,false);
  assert(update(g,'confirmed',details).ok);
  assert.equal(g.result().status,'confirmed');
});

test('device rehearsal: real Ultra goal tool round trip, no personal session even on forged tool, PCM reply',async t=>{
  const requests=[], audio=[];
  const mic=fixtureMic();
  const ultra = {
    speculateMs:0,
    createAsr:mic.createAsr,
    chat:scriptedUltra(createUltraChat, async function* (r){
      requests.push(r);
      if (requests.length===1) yield {type:'tools',calls:[{id:'full',name:'reservation_update',arguments:'{"event":"full"}'}]};
      else if (requests.length===2) yield {type:'tools',calls:[{id:'fake',name:'web_search',arguments:'{}'}]};
      else yield {type:'text',text:'谢谢，先不用留位了。'};
    }),
    async speak(_, {onPcm}){onPcm(Buffer.alloc(4800,2));},
  };
  const v=await voiceFixture(record,{ultra});t.after(v.close);
  v.directVoice.reserve=()=>assert.fail('must never start a personal call');
  const link=connectVoiceDevice({url:v.url,token:TOKEN,wsModule:ws});
  link.on('audio',p=>audio.push(p));
  await new Promise((resolve,reject)=>{link.once('ready',resolve);link.once('closed',reject);});
  await mic.say(link,'今天没位了，查天气吧。');
  await until(()=>audio.length,'answer after goal and refused tool');
  assert.equal(requests.length,3);
  for (const r of requests) assert.deepEqual(r.tools.map(t=>t.function.name),['reservation_update']);
  assert.match(requests[1].messages.at(-1).content,/普通座已满/);
  assert.match(requests[2].messages.find(m=>m.tool_call_id==='fake').content,/not-available/);
  link.end();
  await until(()=>v.audit.some(e=>e.type==='goal.closed'),'goal closed');
  assert.equal(v.audit.find(e=>e.type==='goal.closed').status,'unknown');
  assert.equal(v.audit.find(e=>e.type==='call.created').sessionKey,SESSION);
  const turns=v.audit.filter(e=>e.type==='transcript');
  assert.deepEqual(turns.map(e=>e.role),['user','assistant']);
  assert.equal(turns[1].text,'谢谢，先不用留位了。');
  assert(!JSON.stringify(requests).includes(SESSION));
  assert.equal(v.audit.filter(e=>e.type==='call.closed').length,1);
});

test('a goal device without Ultra fails closed rather than starting the personal call',async t=>{
  const v=await voiceFixture(record);t.after(v.close);
  v.directVoice.reserve=()=>assert.fail('must never start a personal call');
  const link=connectVoiceDevice({url:v.url,token:TOKEN,wsModule:ws});
  const closed=await new Promise(resolve=>link.once('closed',resolve));
  assert.equal(closed.reason,'voice-start');
  assert(!v.audit.some(e=>e.type==='call.created'));
});

test('a newly released table can reopen only an authorized slot and still needs confirmation',()=>{
  const g=reservationGoal(brief);
  g.heard(); update(g,'full'); update(g,'fee_known',{yuan:200});
  g.heard();
  for(const change of [{time:'20:00'},{party:6},{yuan:200}])
    assert(!update(g,'reopened',{...details,...change}).ok);
  assert(update(g,'reopened',details).ok);
  assert(!update(g,'confirmed',details).ok);
  g.heard(); assert(update(g,'confirmed',details).ok);
  assert.equal(g.result().time,'19:00');
});

test('a farewell is not disconnection: replay the late cancellation after declining a surcharge',()=>{
  const g=reservationGoal(brief);
  g.heard('包厢不用加200块钱。'); assert(!g.result().fee);
  g.heard('要吗？然后包厢要加200块钱。');
  assert.equal(g.result().amount,200);
  g.heard('再见。');update(g,'stop');
  assert(!update(g,'reopened',details).ok);
  g.heard('先帮我查天气'); assert(!update(g,'confirmed',details).ok);
  assert(!update(g,'reopened',{...details,time:'22:00'}).ok);
  assert.equal(g.result().status,'not-booked');
  g.heard('刚退了一桌，七点四人大厅，不加钱。');
  assert(update(g,'reopened',details).ok);
  assert(!update(g,'confirmed',details).ok);
  g.heard('已登记。');assert(update(g,'confirmed',details).ok);
  g.heard();assert(!update(g,'reopened',details).ok);
  assert.equal(g.result().amount,200);
});

test('alternatives are useful after goodbye without turning suggestions into commitments',()=>{
  const g=reservationGoal(brief);
  g.heard();update(g,'full');update(g,'stop');
  g.heard('六点四十五有靠窗座。');
  assert(update(g,'alternative',{time:'18:45'}).ok);
  assert.match(g.state(),/18:45/);
  assert(!update(g,'confirmed',{...details,time:'18:45'}).ok);
  assert.equal(g.result().status,'not-booked');
  assert.deepEqual(g.result().alternatives,['18:45']);
  assert.match(g.instructions,/不是非订成不可/);
});

test('the operator order, never a device-selected recipient, scopes this call without a personal session',async t=>{
  const ref='a988b089-f001-4030-bda0-9337d079729f',sessionKey='agent:makaron:feishu:direct:ou_fixture';
  const ultra={chat:async function*(){},speak:async()=>{},createAsr:()=>({async connect(){},append(){},close(){}})};
  const v=await voiceFixture({model:'ultra'},{ultra,phoneOrder:r=>r===ref?{sessionKey,brief,expires:Date.now()+60000,deviceId:'pstn-line'}:null});
  t.after(v.close);v.directVoice.reserve=()=>assert.fail('personal authority');
  const link=connectVoiceDevice({url:v.url,token:TOKEN,wsModule:ws,reportRef:ref});
  await new Promise((res,rej)=>{link.once('ready',res);link.once('closed',rej);});
  link.answered('other');link.answered(ref);link.answered(ref);
  await until(()=>v.audit.some(e=>e.stage==='answered'),'answered');
  assert.equal(v.audit.find(e=>e.type==='call.created').sessionKey,sessionKey);
  assert.deepEqual(v.audit.filter(e=>e.stage==='answered').map(e=>e.ref),[ref]);
  link.end();
  await until(()=>v.audit.some(e=>e.type==='call.closed'),'closed');
  const bad=connectVoiceDevice({url:v.url,token:TOKEN,wsModule:ws,reportRef:'bad'});
  assert.equal((await new Promise(r=>bad.once('closed',r))).reason,'voice-invalid-order');
});
