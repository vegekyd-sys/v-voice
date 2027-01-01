import {test} from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ledger} from '../cloud/ledger.mjs';
import {adminServer} from '../cloud/admin.mjs';
import {apiTariff} from '../cloud/api-prices.mjs';
import {prices,models} from '../cloud/catalog.mjs';
import {imageSearch} from '../cloud/http.mjs';
import {localSubscription,hostedVoice} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {nexusModel} from '../lab/realtime-direct-tools/cloud-wire.mjs';

const digest=token=>createHash('sha256').update(token).digest('hex');
const rates=Object.fromEntries(Object.keys(prices).map(k=>[k,k.endsWith('In')?100:k.endsWith('Out')?200:3]));
const profile={tenant:'tenant-a',name:'示例',concurrency:2,models:Object.keys(models),tariff:apiTariff,rates,enabled:true};

test('configuration and key rotation are revisioned, scoped, audited without secrets and survive bootstrap',()=>{
  const db=ledger(':memory:');
  const key='1'.repeat(64);
  const original={tenant:'old',sha256:digest(key),rates};
  const a=db.bootstrap(original);
  assert.deepEqual(a.models,['ultra']);
  assert.deepEqual(db.byHash(digest(key)),a);
  const next=db.update({...a,enabled:false,models:['grok']});
  assert.throws(()=>db.update(a),/刷新/);
  assert.throws(()=>db.create(a),/已存在/);
  const {token}=db.rotate(next);
  const latest=db.bootstrap(original);
  assert.equal(latest.revision,3);
  assert.equal(latest.enabled,false);
  assert.deepEqual(latest.models,['grok']);
  assert.equal(db.byHash(digest(key)),undefined);
  assert.deepEqual(db.byHash(digest(token)),latest);
  assert.throws(()=>db.update({...latest,models:['gpt-live-12']}),/模型/);
  assert.throws(()=>db.update({...latest,models:['images']}),/模型/);
  assert.throws(()=>db.update({...latest,rates:{}}),/单位成本/);
  assert.throws(()=>db.update({...latest,rates:{...rates,grokIn:-1}}),/单位成本/);
  assert.throws(()=>db.update({...latest,concurrency:0}),/并发数/);
  assert.deepEqual(db.audit(a.tenant).map(x=>x.action),['rotate','save','bootstrap']);
  for(const str of [token,key,digest(token),digest(key)])assert.equal(JSON.stringify([db.tenants(),db.audit(a.tenant)]).includes(str),false);
  db.close();
});

test('parallel calls, fixed searches and adjustments cannot spend each other’s holds',()=>{
  const db=ledger(':memory:'),id='demo';
  assert.equal(db.adjust(id,'one',300),1);
  assert.equal(db.adjust(id,'one',300),0);
  assert.throws(()=>db.adjust(id,'one',301),/其他金额/);
  assert.equal(db.adjust('another','one',1),1);
  const p={...rates};
  const first=db.open(id,p,'grok',1,'grok');
  p.grokIn=2000;
  first.usage.inputTicks=48000;
  assert.equal(first.checkpoint(),true);
  assert.equal(db.held(id),200);
  assert.equal(db.available(id),100);
  assert.throws(()=>db.adjust(id,'return',-101),/余额/);
  const image=db.open(id,rates,'images',1,'brave-images');
  assert.equal(db.held(id),206);
  image.settle('failed');
  assert.equal(db.held(id),200);
  const second=db.open(id,rates,'gemini-4-live',2);
  second.usage.outputBytes=24000;
  assert.equal(second.checkpoint(),false);
  assert.throws(()=>db.open(id,rates,'images'),/balance/);
  assert.equal(second.settle('balance').shortfall,100);
  assert.equal(db.balance(id),200);
  assert.equal(db.available(id),0);
  assert.equal(first.settle().cost,100);
  first.settle();
  assert.equal(db.balance(id),0);
  assert.equal(db.balance('another'),1);
  assert.equal(db.held(id),0);
  const page=db.statement(id,{limit:2});
  assert.equal(page.entries.length,2);
  assert.deepEqual({...page.summary.find(r=>r.kind==='gemini-4-live')},
    {kind:'gemini-4-live',count:1,delta:-100,cost:100,shortfall:100,review:1});
  assert.equal(page.entries[0].detail.rates.grokIn,100);
  assert.equal(db.statement(id,{before:page.next}).entries.length,2);
  assert.deepEqual(db.statement(id,{to:'2000-01-01'}).entries,[]);
  assert.throws(()=>db.statement(id,{from:'2026-03-01',to:'2026-01-01'}),/日期/);
  db.close();
});

test('meter rounds up once, even at floating point boundaries, and separates cached tokens',()=>{
  const db=ledger(':memory:');
  db.credit('a','first',1000);
  const call=db.open('a',rates,'seedrealtime',4);
  Object.assign(call.usage,{inputTicks:48000*7/100,outputBytes:48000*7/100,ttsChars:1,frames:1});
  const receipt=call.settle();
  assert.equal(receipt.cost,7+14+3);
  assert.equal(receipt.revision,4);
  const ultra=db.open('a',{...rates,prompt:10},'ultra',5,nexusModel);
  Object.assign(ultra.usage,{audioBytes16k:2,prompt:10,cached:4,completion:5,chatRequests:1,receipts:1});
  assert.equal(ultra.settle().cost,1+60+12+15);
  assert.equal(db.balance('a'),1000-2*(24+88));
  assert.equal(db.statement('a').entries.at(0).detail.route,nexusModel);
  db.close();
});

test('legacy ledger migration preserves historical attribution, crash settlement replays exactly once',t=>{
  const dir=mkdtempSync(join(tmpdir(),'voice-ledger-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'ledger.db'),old=new DatabaseSync(file);
  old.exec("CREATE TABLE entries(tenant TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,delta INTEGER NOT NULL,detail TEXT NOT NULL,created TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(tenant,id)) STRICT;");
  old.exec("INSERT INTO entries(tenant,id,kind,delta,detail) VALUES('demo','credit/init','credit',1000,'{}'),('demo','call/prev','ultra',-2,'{}')");
  old.close();
  let db=ledger(file);
  assert.equal(db.credit('demo','init',1000),0);
  const job=db.open('demo',rates,'grok',1);
  job.usage.inputTicks=24000;
  job.checkpoint();
  db.close();
  db=ledger(file);
  assert.equal(db.available('demo'),898);
  assert.equal(db.balance('demo'),998);
  assert.equal(db.recover(),1);
  assert.equal(db.recover(),0);
  assert.equal(db.balance('demo'),998);
  assert.equal(db.held('demo'),100);
  const [newest,previous]=db.statement('demo').entries;
  assert.equal(newest.detail.status,'interrupted');
  assert.equal(previous.detail.route,undefined);
  assert.equal(db.decide('demo',newest.id,'waive','中断未恢复','operator').change,0);
  assert.equal(db.held('demo'),0);
  assert.equal(db.balance('demo'),998);
  db.close();
});

test('admin uses a private socket with pinned local origin and one-time tenant credentials',async t=>{
  const db=ledger(':memory:');
  const dir=mkdtempSync(join(tmpdir(),'v-admin-')),socketPath=join(dir,'admin.sock');
  const host='127.0.0.1:37910';
  const server=adminServer({ledger:db,services:profile.models,port:37910,defaults:rates});
  t.after(()=>{server.close();db.close();rmSync(dir,{recursive:true,force:true});});
  server.listen(socketPath);await once(server,'listening');
  const send=(path,input={},headers={},method='POST')=>new Promise((resolve,reject)=>{
    const req=request({socketPath,path,method,headers:{host,origin:'http://'+host,'x-voice-admin':'1',
      'content-type':'application/json',...headers}},res=>{
      let text='';
      res.on('data',b=>text+=b);
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text,json:()=>JSON.parse(text)}));
    });
    req.on('error',reject);
    req.end(method==='POST'?JSON.stringify(input):undefined);
  });
  for(const header of [{host:'other.example'},{origin:'https://other.example'},{'x-voice-admin':''},{'content-type':'text/plain'}])
    assert.equal((await send('/api/create',profile,header)).status,403);
  assert.equal(db.tenants().length,0);
  const html=await send('/',{},{} ,'GET');
  assert.match(html.headers['content-security-policy'],/frame-ancestors 'none'/);
  assert.match(html.text,/新建租户/);
  assert.equal((await send('/api/overview',{},{} ,'GET')).status,403);
  const created=await send('/api/create',profile);
  assert.equal(created.status,200);
  const {token}=created.json();
  assert.match(token,/^[0-9a-f]{64}$/);
  const overview=await send('/api/overview');
  assert.equal(overview.json().tenants.length,1);
  assert.equal(overview.text.includes(token),false);
  assert.equal(overview.text.includes(digest(token)),false);
  assert.match(overview.headers['cache-control'],/no-store/);
  assert.equal((await send('/api/create',profile)).status,400);
  const {tenant}=profile,receipt='ref',amount=8123456;
  assert.equal((await send('/api/adjust',{tenant,receipt,amount})).json().posted,true);
  assert.equal((await send('/api/adjust',{tenant,receipt,amount})).json().posted,false);
  assert.equal((await send('/api/adjust',{tenant,receipt,amount:1})).status,400);
  assert.equal((await send('/api/adjust',{tenant:'unknown',receipt,amount})).status,400);
  assert.equal((await send('/api/statement',{tenant})).json().entries[0].delta,amount);
  assert.equal((await send('/api/save',{...profile,revision:1,enabled:false})).status,200);
  assert.equal((await send('/api/save',{...profile,revision:1})).status,400);
  const next=(await send('/api/rotate',{tenant,revision:2})).json().token;
  assert.ok(db.byHash(digest(next)));
  assert.equal(db.byHash(digest(token)),undefined);
  assert.equal((await send('/api/statement',{tenant})).text.includes(next),false);
  assert.equal((await send('/api/overview',{extra:'x'.repeat(17000)})).status,400);
});

test('a configured GPT Live login is checked locally, throttled and can recover',async()=>{
  let calls=0,available=false,now=0;
  assert.equal(await localSubscription(null),null);
  const account=await localSubscription({async resolveAuth(){calls++;if(!available)throw Error('expired');return {token:'hidden'};}},()=>now);
  assert.equal(account.available(),false);
  available=true;now=60000;
  for(let i=0;i<4;i++)account.available();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(account.available(),true);
  assert.equal(calls,2);
  assert.equal(JSON.stringify(account).includes('hidden'),false);
  for(const env of [{OPENROUTER_API_KEY:'key'},{VOICE_JEV_API_KEY:'key'},{VOICE_CALL_CONTROL_API_KEY:'key'},{VOICE_BOARD_ENDPOINT:'https://openrouter.ai/api/v1/chat/completions'}])
    await assert.rejects(hostedVoice(env),/OpenRouter/);
});

test('image gateway only calls Brave and drops unrelated response fields and headers',async()=>{
  assert.equal(imageSearch(''),null);
  const search=imageSearch('secret',async(url,options)=>{
    assert.equal(url.origin,'https://api.search.brave.com');
    assert.equal(url.searchParams.get('q'),'public topic');
    assert.equal(url.searchParams.get('safesearch'),'strict');
    assert.equal(options.headers['x-subscription-token'],'secret');
    assert.equal(options.redirect,'error');
    return Response.json({results:[{title:'Sample',properties:{url:'https://example.org/p.jpg',cookie:'secret'},
      thumbnail:{src:'https://example.org/t.jpg',width:120,height:180},debug:'secret'}],debug:'secret'},
      {headers:{'set-cookie':'secret','x-ratelimit-limit':'3, 1000'}});
  });
  const result=await search('public topic');
  assert.equal(result.perSecond,3);
  assert.equal(result.results[0].thumbnail.width,120);
  assert.equal(JSON.stringify(result).includes('secret'),false);
  const retry=imageSearch('key',async()=>new Response('upstream',{status:429}));
  await assert.rejects(retry('sample'),{status:429});
});
