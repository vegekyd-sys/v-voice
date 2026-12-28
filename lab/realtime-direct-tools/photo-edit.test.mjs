import test from 'node:test';
import assert from 'node:assert/strict';
import {photoEdit} from './photo-edit.mjs';
import {createVisualExecution} from './media-cli-policy.mjs';
import {SELF_IMAGE,createAssetShelf} from '../gpt-live-h5/board-assets.mjs';

function fixture(){
 const assets=createAssetShelf({standing:[SELF_IMAGE]});
 const owner='fixture';
 assets.share=async()=>({url:'https://synthetic.test/V.jpg'});
 const photo=(name,shot=assets.reserveShot(owner))=>{
   const {id}=assets.add(owner,{source:'upload',shot,url:'https://synthetic.test/'+name+'.jpg'});
   if(assets.shot(owner)===shot)assets.pick(owner,id);
   return id;
 };
 let order=0;
 const start=async(mode='latest',images=[],turn={})=>{
   const shot=assets.shot(owner);
   const edit=photoEdit({photo:mode,prompt:'左侧',images},{shot,focus:assets.focus(owner),lookup:id=>assets.get(owner,id)});
   const {command}=createVisualExecution(edit.args);
   await assets.lend(owner,command);
   return assets.begin(owner,{command,turn,portrait:{...edit,shot,order:++order}});
 };
 const finish=(job,name)=>assets.finish(owner,job.id,{media:{kind:'image',url:'https://synthetic.test/'+name+'.jpg'}});
 return {owner,assets,photo,start,finish};
}
test('older upload and late completion cannot steal focus; retry and continuation stay on original',async()=>{
 const {owner,assets,photo,start,finish}=fixture();
 const old=assets.reserveShot(owner),b=photo('B');
 photo('A',old);
 const first=await start();
 assert.match(first.command,/B\.jpg/);
 const c=photo('C'),turn={};
 const second=await start('latest',[first.id],turn);
 assert.match(second.command,/C\.jpg/);
 assert.match((await start('previous',[b],turn)).error,/不重复/);
 await finish(second,'new');await finish(first,'late');
 assert.equal(assets.page(owner).picked,second.id);
 assert.equal(assets.get(owner,first.id).from,b);
 assert.equal(assets.get(owner,second.id).from,c);
 assert.match((await start('continue')).command,/C\.jpg/);
 assert.match((await start('previous',[first.id])).command,/B\.jpg/);
});
test('pending or failed new upload blocks stale fallback, absent avatar blocks submission, separate call has no photo',async()=>{
 const {owner,assets,photo,start}=fixture();
 photo('A');await start();
 assets.reserveShot(owner);
 await assert.rejects(start('latest',['a1','v']),/缺少/);
 await assert.rejects(start('continue'),/缺少/);
 await assert.rejects(fixture().start('previous',['a1']),/缺少/);
 const fresh=fixture();fresh.photo('A');fresh.assets.share=async()=>null;
 assert.match((await fresh.start()).error,/未提交/);
});
test('unrelated creation, explicit solo V and video are not converted to portraits',()=>{
 const context={shot:{id:'a1'},lookup:()=>null};
 for(const args of [{photo:'other',images:['v']},{kind:'video',images:['a1','v']},{images:['p1']}])
   assert.equal(photoEdit(args,context),null);
});

import {planPortrait} from './photo-edit.mjs';
test('Ultra sees the source, not the previous image, and writes the entire command without a glued prefix',async()=>{
 const {owner,assets,photo,start}=fixture();
 const id=photo('A');
 const job=await start();
 assets.get(owner,id).see='三人站在窗边';
 assets.get(owner,job.id).see='无关成品描述';
 const prompt='只将第二图中的V放在窗旁三人身后，比赞，不改变任何人。';
 const captured={shot:assets.shot(owner),focus:assets.focus(owner)};
 const ask=async result=>planPortrait({owner,assets,captured,request:'改成比赞',avatar:'低马尾',visual:{prompt:'错误的过时草稿'},chat:async function*({messages,tools}){
   assert.deepEqual(tools,[]);
   const input=JSON.parse(messages[1].content);
   assert.equal(input.originals.length,1);assert.equal(input.originals[0].scene,'三人站在窗边');
   assert.equal(input.prior.id,id);assert.equal(input.avatar,'低马尾');
   assert.ok(!messages[1].content.includes('过时'));
   yield {type:'text',text:JSON.stringify(result)};
 }});
 const visual=await ask({mode:'continue',id,prompt});
 const edit=photoEdit(visual,{...captured,lookup:id=>assets.get(owner,id)});
 assert.equal(edit.args.prompt,prompt);assert.deepEqual(edit.args.images,[id,'v']);
 await assert.rejects(ask({mode:'previous',id:job.id,prompt}),/缺少/);
 assert.equal((await ask({mode:'other'})).photo,'other');
});

test('reconnect resets request ordering and invalidates camera handles even if the album numbers repeat', async()=>{
 const {owner,assets,photo,start}=fixture();
 photo('A');
 const old=await start();
 const live=assets.focus(owner);
 live.source={id:'camera',albumId:'f1'};
 assert.equal(assets.adopt('next',owner),true);
 assert.equal(assets.focus('next'),live);
 const lookup=id=>assets.get('next',id);
 assert.equal(lookup(old.id).portrait,live);
 assert.deepEqual(lookup(old.id).portrait.source,{id:'camera'});
 assert.throws(()=>photoEdit({photo:'previous',images:[old.id],prompt:'x'},{lookup}));
 const fresh={source:{id:'camera',albumId:'f1'},shot:assets.shot('next'),order:1};
 const next=assets.begin('next',{command:'makaron edit --image https://synthetic.test/live.jpg --ref v --prompt x',turn:{},portrait:fresh});
 assert.ok(next.id,next.error);
 assets.clearCamera(owner);
 assert.equal(assets.focus('next'),fresh);
 assets.clearCamera('next');
 assert.equal(assets.focus('next'),fresh);
 assert.throws(()=>photoEdit({photo:'continue',images:[],prompt:'x'},{focus:fresh,lookup}));
 const delivered=await assets.finish('next',next.id,{media:{kind:'image',url:'https://synthetic.test/done.jpg'}});
 assert.equal(delivered.id,next.id);
 assert.equal(assets.focus('next'),lookup(next.id).portrait);
 assert.deepEqual(lookup(next.id).portrait.source,{id:'camera'});
});
test('the first new edit after reconnect supersedes a high-order upload, not the reverse',async()=>{
 const {owner,assets,photo,start}=fixture();
 const id=photo('A');
 await start();await start();
 assert.equal(assets.focus(owner).order,2);
 assets.adopt('next',owner);
 assert.equal(assets.focus('next').source.id,id);
 assert.equal(assets.focus('next').order,0);
 assert.throws(()=>photoEdit({photo:'continue',images:[],prompt:'x'},
   {focus:{source:{id:'camera',url:'https://synthetic.test/expired'}},lookup:()=>null}));
});
