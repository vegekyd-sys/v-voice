import test from 'node:test';
import assert from 'node:assert/strict';
import {request as httpRequest} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLiveH5Server} from '../lab/gpt-live-h5/server.mjs';

// A photo the caller sends goes up on the board at once, looked at from its bytes, while it is stored for good:
// the caller's question no longer waits for the store (12/03: 11 s and more before a SeedDuplex answer).
const owner={id:'fixed-office',agentId:'makaron',accountId:'fixture-account',callerId:'tianyi',permissionProfile:'personal-tianyi',sessionKey:'agent:makaron:feishu:group:oc_fixed',kind:'group',displayName:'固定工作会话',accountLabel:'工作账号',accessToken:'a'.repeat(43)};

async function fixture(t,{models=[{id:'seeduplex',available:true}],sendImage=()=>true}={}){
 const dir=await mkdtemp(join(tmpdir(),'voice-upload-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const added=[],relinked=[],picked=[];let store;
 const stored=new Promise(resolve=>{store=resolve;});
 const boardAssets={add:(call,item)=>{added.push({call,...item});return {id:'a'+added.length};},pick:(call,id)=>picked.push(id),relink:(call,id,url)=>relinked.push({call,id,url})};
 const board={available:true,run:async()=>({reason:'none'}),scene:()=>({serial:1,rev:1,title:'',blocks:[]}),canvas:()=>({zones:[],active:''}),forget:()=>{}};
 const bridge=createLiveH5Server({enableGrok:true,basePath:'/voice',publicOrigin:'https://voice.example',accessToken:'p'.repeat(40),iosBindingsFile:join(dir,'grants.json'),conversationEntries:[owner],
  board,boardAssets,director:{uploadReference:()=>stored},
  gateway:{ready:true,request:async(method,params)=>method==='sessions.describe'?{session:{key:params.key,agentId:'makaron'}}:{ok:true}},
  directVoice:{models:()=>models,reserve:async args=>({voiceSessionId:'call-1',relayTicket:'fixture',provider:args.model}),sendImage,close:async()=>{},dispose:async()=>{}}});
 await new Promise(r=>bridge.server.listen(0,'127.0.0.1',r));t.after(()=>bridge.dispose());
 const send=(path,{body,cookie='',type='application/json'}={})=>new Promise((resolve,reject)=>{
  const req=httpRequest({host:'127.0.0.1',port:bridge.server.address().port,path:'/voice'+path,method:body===undefined?'GET':'POST',headers:{host:'voice.example',origin:'https://voice.example',cookie,'content-type':type}},res=>{
   const chunks=[];res.on('data',b=>chunks.push(b));res.on('end',()=>{const raw=Buffer.concat(chunks),text=raw.toString();resolve({status:res.statusCode,raw,text,json:()=>JSON.parse(text),cookie:(res.headers['set-cookie']??[]).map(v=>v.split(';')[0]).join('; ')});});
  });req.on('error',reject);req.end(body===undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body));
 });
 const cookie=(await send('/api/access?phone='+owner.id,{body:{access:owner.accessToken}})).cookie;
 return {send,cookie,added,relinked,picked,store};
}
const jpg=Buffer.from([255,216,255,224,0,16,74,70,73,70,255,217]);

test('a photo on a model without the live camera is answered from the board at once, before it is stored',async t=>{
 const f=await fixture(t);
 const call=await f.send('/api/session?phone='+owner.id,{cookie:f.cookie,body:{model:'seeduplex'}});assert.equal(call.status,200,call.text);
 const sent=await f.send('/api/reference-image?phone='+owner.id+'&call=call-1',{cookie:f.cookie,body:jpg,type:'image/jpeg'});
 assert.equal(sent.status,200,sent.text);assert.deepEqual(sent.json(),{id:'a1'},'answered while the store is still pending');
 assert.equal(f.added.length,1);
 const [item]=f.added;
 assert.match(item.url,/^https:\/\/voice\.example\/voice\/board-shared\/[a-f0-9]{32}\.jpg$/u);
 assert.deepEqual(item.bytes,jpg,'looked at from the bytes in hand');assert.equal(item.type,'image/jpeg');assert.notEqual(item.describe,false);
 assert.deepEqual(f.picked,['a1']);
 const shown=await f.send(new URL(item.url).pathname.replace(/^\/voice/u,''));
 assert.equal(shown.status,200);assert.deepEqual(shown.raw,jpg,'the board can show it under that address');
 f.store('https://cdn.example.test/stored.jpg');
 for(let i=0;i<50&&!f.relinked.length;i++)await new Promise(r=>setTimeout(r,5));
 assert.deepEqual(f.relinked,[{call:'call-1',id:'a1',url:'https://cdn.example.test/stored.jpg'}],'then given its stored address');
});

test('a SeedRealtime attachment is answered as soon as the model has it, the reference stored behind',async t=>{
 const frames=[];
 const f=await fixture(t,{models:[{id:'seedrealtime',directVision:true,available:true}],sendImage:(id,bytes)=>{frames.push(bytes);return true;}});
 const call=await f.send('/api/session?phone='+owner.id,{cookie:f.cookie,body:{model:'seedrealtime'}});assert.equal(call.status,200,call.text);
 const sent=await f.send('/api/reference-image?phone='+owner.id+'&call=call-1&attachment=1&still=1',{cookie:f.cookie,body:jpg,type:'image/jpeg'});
 assert.equal(sent.status,200,sent.text);assert.deepEqual(sent.json(),{id:'a1',direct:true,referenceSaved:true});
 assert.equal(frames.length,1);assert.equal(f.added[0].describe,false,'the model sees it itself');
});
