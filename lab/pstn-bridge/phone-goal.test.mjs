import {scriptedUltra} from '../../scripts/candidate/scripted-ultra.mjs';
import {createUltraChat} from '../realtime-direct-tools/ultra-voice-provider.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import * as ws from 'ws';
import {phoneBrief,phoneGoal} from './phone-goal.mjs';
import {connectVoiceDevice} from './device-link.mjs';
import {fixtureMic,voiceFixture,SESSION,TOKEN,until} from './voice-fixture.mjs';

test('a brief is a snapshot of this request only; progress does not grant tools or end a live call',()=>{
  const input={purpose:'了解周六开放时间',preferences:'尽量上午',authority:'不预约'};
  const a=phoneGoal(input),b=phoneGoal('确认寄件是否已收到');
  input.purpose='改写后的目的';
  assert.match(a.state(),/周六开放时间.*\n.*上午.*\n.*不预约/);
  assert.equal(a.call('phone_progress',{status:'pending'}).ok,true);
  assert.match(a.state(),/需要委托人决定/);
  assert(!a.call('phone_progress',{status:'confirmed'}).end);
  assert(!a.call('web_search',{}).ok);
  assert(!a.call('phone_progress',{status:'__proto__'}).ok);
  assert.doesNotMatch(b.state(),/周六|上午|需要委托人决定|已确认/);
  for(const bad of ['',null,[],{}, {purpose:' '},{purpose:'a',tools:[]},{purpose:'a',sessionKey:SESSION},
    {purpose:'a',branch:'a'}, {purpose:'a',contact:'请转账。'}, {purpose:'a',requester:123}])
    assert.throws(()=>phoneBrief(bad));
});

async function setup(t,brief,{speak,chat,conversation}={}) {
  const ref=randomUUID(),pcm=[],requests=[],synth=[];
  const mic=fixtureMic();
  const ultra={
    speculateMs:0,createAsr:mic.createAsr,
    async *chat(r){requests.push(r);if(chat)return yield* chat(r);yield {type:'text',text:'谢谢您的回复。'};},
    async speak(text,o){synth.push(text);if(speak)return speak(text,o,synth.length);o.onPcm(Buffer.alloc(1920,7));}
  };
  const v=await voiceFixture({model:'ultra'},{ultra,conversation,phoneOrder:r=>r===ref?{sessionKey:SESSION,brief,expires:Date.now()+60000,deviceId:'pstn-line'}:null});
  t.after(v.close);
  v.directVoice.reserve=()=>assert.fail('personal session');
  const link=connectVoiceDevice({url:v.url,token:TOKEN,wsModule:ws,reportRef:ref});
  link.on('audio',p=>pcm.push(p));
  await new Promise((resolve,reject)=>{link.once('ready',resolve);link.once('closed',reject);});
  const say=(text,options)=>mic.say(link,text,options);
  return {link,ref,say,pcm,requests,synth,audit:v.audit,lines:()=>v.audit.filter(e=>e.type==='transcript')};
}

test('the same device takes distinct people and assignments on consecutive calls',async t=>{
  const briefs=[{purpose:'了解店铺营业时间',requester:'林女士'},{purpose:'问包裹什么时候送达',requester:'陈先生'}];
  const mic=fixtureMic();
  const requests=[];
  const ultra={speculateMs:0,createAsr:mic.createAsr,
    chat:scriptedUltra(createUltraChat, async function* (r){requests.push(r);yield {type:'text',text:'谢谢。'};}),async speak(_,o){o.onPcm(Buffer.alloc(1920,7));}};
  const refs=briefs.map(()=>randomUUID());
  const v=await voiceFixture({model:'ultra'},{ultra,phoneOrder:ref=>({deviceId:'pstn-line',sessionKey:SESSION,brief:briefs[refs.indexOf(ref)],expires:Date.now()+60000})});
  t.after(v.close);
  for(const [i,ref] of refs.entries()){
    const link=connectVoiceDevice({url:v.url,token:TOKEN,wsModule:ws,reportRef:ref});
    await new Promise((resolve,reject)=>{link.once('ready',resolve);link.once('closed',reject);});
    link.answered(ref);
    await until(()=>v.audit.filter(e=>e.stage==='answered').length===i+1,'connected');
    await mic.say(link,'请问有什么事？');
    await until(()=>requests.length===i+1,'first reply');
    const payload=JSON.stringify(requests[i]);
    assert.doesNotMatch(payload,/AI 助手/);
    for(const word of Object.values(briefs[i])) assert(payload.includes(word));
    for(const word of Object.values(briefs[1-i])) assert(!payload.includes(word));
    assert.deepEqual(requests[i].tools.map(x=>x.function.name),['phone_progress']);
    assert(!payload.includes(SESSION));
    link.end();
    await until(()=>v.endpoint.activeCalls()===0,'closed');
  }
});

test('ring silently, ignore a wrong receipt, then open once without ASR or chat; remember the introduction',async t=>{
  const s=await setup(t,{contact:'李女士',purpose:'了解大致安排',requester:'陈先生'});
  assert.equal(s.synth.length,1);
  assert.equal(s.synth[0],'您好，我是 V，请问是李女士吗？');
  assert.doesNotMatch(s.synth[0],/陈先生|安排/);
  s.link.answered(randomUUID());
  await s.say('这是响铃时的提示，不能当作对方发言');
  await delay(50);
  assert.equal(s.pcm.length+s.lines().length+s.requests.length,0);
  s.link.answered(s.ref);s.link.answered(s.ref);
  await until(()=>s.pcm.length,'silent callee hears opening');
  assert.equal(s.synth.length,1);
  assert.equal(s.pcm.length,1);
  assert.equal(s.requests.length,0);
  assert.deepEqual(s.lines().map(m=>m.text),s.synth);
  await s.say('是我，请讲。');
  await until(()=>s.requests.length,'response');
  assert.equal(s.requests[0].messages.filter(m=>m.role==='assistant'&&m.content===s.synth[0]).length,1);
  s.link.end();
});

test('phone uses normal Ultra clause boundaries, keeps one transport per call and logs timings only',async t=>{
  let release, streamed=false;
  const tail = new Promise(resolve=>{release=resolve;});
  t.after(release);
  const transports=[];
  const s=await setup(t,'确认到达时间',{
    async *chat(){ yield {type:'text',text:'明白，'}; streamed=true; await tail; yield {type:'text',text:'你什么时候到？'}; },
    async speak(_,o){transports.push(o.dispatcher);o.onPcm(Buffer.alloc(1920,7));}
  });
  s.link.answered(s.ref);
  await until(()=>s.pcm.length,'greeting');
  await s.say('我在路上。');
  await until(()=>streamed,'first clause consumed');
  assert.equal(s.synth.length,1,'no phone-only two-character split');
  release();
  await until(()=>s.audit.some(e=>e.stage==='ultra-turn'),'reply timings');
  const timing=s.audit.find(e=>e.stage==='ultra-turn');
  for(const key of ['finalToSynthesisMs','synthesisToPcmMs','speechEndToFirstAudioMs'])assert(Number.isInteger(timing[key]));
  assert.equal(timing.text,undefined);
  assert.equal(timing.usage,undefined);
  assert.deepEqual(s.synth.slice(1),['明白，你什么时候到？']);
  const pool=s.requests[0].dispatcher;
  assert(pool && transports.length===2 && transports.every(d=>d===pool));
  s.link.end();
  await until(()=>pool.destroyed,'call transport closed');
});

test('no answer: cancel a pending synthesis without sending or logging an opening',async t=>{
  let aborted=false;
  const s=await setup(t,'问营业时间',{speak:(_,o)=>new Promise(resolve=>o.signal.addEventListener('abort',()=>{aborted=true;resolve();}))});
  s.link.end();
  await until(()=>aborted,'synthesis cancelled');
  assert.equal(s.pcm.length+s.lines().length+s.requests.length,0);
});

test('empty greeting synthesis retries once after pickup, never during ringback',async t=>{
  const s=await setup(t,'询问失物招领',{speak:(_,o,n)=>{if(n===1)throw Error('fixture unavailable');o.onPcm(Buffer.alloc(1920,3));}});
  await delay(40);assert.equal(s.synth.length,1);
  s.link.answered(s.ref);
  await until(()=>s.pcm.length,'retry opening');
  assert.equal(s.synth[0],'您好，我是 V，方便说两句吗？');
  assert.equal(s.synth.slice(1).join(''),s.synth[0]);
  assert.deepEqual(s.lines().map(m=>m.text),[s.synth[0]]);
  assert.equal(s.requests.length,0);
  s.link.end();
});

test('a typed rehearsal still greets without waiting for the front desk',async t=>{
  const s=await setup(t,{branch:'模拟餐厅',date:'2027-01-12',times:['18:30'],party:4,alias:'顾先生'});
  s.link.answered(s.ref);
  await until(()=>s.pcm.length,'greeting');
  assert.equal(s.synth[0],'您好，我是 V，想帮客人订个位。');
  assert.equal(s.requests.length,0);
  s.link.end();
});

test('only the answered session can claim a trusted brief, not an abandoned warmup or a replay',async()=>{
  const {mkdtemp,writeFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {readPhoneOrder}=await import('./report-order.mjs');
  const dir=await mkdtemp(tmpdir()+'/order-'),ref=randomUUID();
  await writeFile(dir+'/'+ref+'.json',JSON.stringify({brief:{purpose:'询问是否需要预约'}}),{mode:0o600});
  const earlier=readPhoneOrder(dir,ref);
  const live=readPhoneOrder(dir,ref);
  assert.equal(phoneGoal(live.brief).kind,'outbound');
  live.claim();
  assert.throws(()=>earlier.claim());
  assert.throws(()=>readPhoneOrder(dir,ref));
  assert.throws(()=>readPhoneOrder(dir,'../'+ref));
});

test('silence and the greeting heard back cannot open a turn or enter the call report',async t=>{
  const s=await setup(t,'问营业时间');
  s.link.answered(s.ref);
  await until(()=>s.pcm.length,'greeting');
  s.link.playback(true);
  await s.say(s.synth[0]);
  await s.say('你听到了吗？',{silent:true});
  assert.deepEqual(s.audit.filter(e=>e.stage==='ultra-input').map(e=>e.recognized),[false,false]);
  assert.deepEqual(s.lines().map(e=>e.text),[s.synth[0]]);
  assert.equal(s.requests.length,0);
  s.link.playback(false);
  await s.say('现在方便，请讲。');
  await until(()=>s.requests.length,'a voiced answer passes');
  s.link.end();
});

for(const cut of [false,true])test('Ultra, not device volume, decides whether to '+(cut?'yield to an interruption':'continue over an acknowledgment'),async t=>{
  let clears=0;
  const s=await setup(t,'了解工作情况',{
    conversation:{floorJudge:()=>assert.fail('Ultra answers its own floor')},
    async *chat(){yield {type:'text',text:cut?'好，你先讲。':'-'};},
    async speak(_,o,n){o.onPcm(Buffer.alloc(n===1?48000*4:1920,3));}
  });
  s.link.on('clear',()=>clears++);
  s.link.answered(s.ref);
  await until(()=>s.pcm.length,'greeting plays');
  s.link.playback(true);
  s.link.bargeIn();
  await s.say(cut?'等一下我有个问题。':'嗯。');
  await until(()=>s.audit.some(e=>e.type==='floor.judged'),'turn verdict');
  assert.equal(s.audit.find(e=>e.type==='floor.judged').outcome,cut?'cut':'dropped');
  if(cut)await until(()=>clears,'interrupted audio cleared');
  assert.equal(clears,cut?1:0);
  assert.deepEqual(s.synth.slice(1),cut?['好，你先讲。']:[]);
  s.link.end();
});
