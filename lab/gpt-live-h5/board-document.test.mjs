import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBoardDirector} from './board-director.mjs';
import {compileFragment, documentOutline, parsePaper} from './board-document.mjs';
import {paperStyle, normalizeMarkup} from './board-markup.mjs';
import {normalizeScene, normalizeOp, scenePictures} from './board-scene.mjs';

const note={id:'memo',t:'sticky',text:'清晨出发',tone:'butter'};
const birds={id:'photos',t:'list',look:'gallery',items:[
  {id:'a',h:'白鹭',img:'白鹭站在岸边',q:'沿岸觅食'},
  {id:'b',h:'苍鹭',img:'苍鹭的侧面',q:'静静等待'},
  {id:'c',h:'池鹭',img:'池鹭的羽色',q:'静止的池鹭'},
]};
const table='<table><thead><tr><th>鸟类</th><th>次数</th></tr></thead><tbody><tr><th>白鹭</th><td id="east">3</td></tr><tr><th>苍鹭</th><td>7</td></tr><tr><th>池鹭</th><td>2</td></tr></tbody></table>';
const open=(title,blocks)=>[{op:'scene',title,lesson:true,late:true},...blocks.map(block=>normalizeOp({op:'put',block}))];
const find=(input,name)=>input.pages[0].find(v=>v[2]===name)[0];

function writer(blocks=[birds,note]) {
  const calls=[],reports=[],published=[];
  let handle;
  const d=createBoardDirector({stream:{canvas:true,refine:o=>o},documents:true,followUps:true,prefetch:()=>{},
    record:event=>reports.push(event),
    complete:async function*({messages,signal}) {
      const input=JSON.parse(messages[1].content);
      calls.push(input);
      const draft=await handle(input,messages.length>2,signal);
      yield typeof draft==='string' ? draft : JSON.stringify(draft);
    }});
  d.page('owner',open('观察记录',blocks));
  const scene=()=>d.scene('owner');
  d.dialogue.watch('owner',()=>published.push(scene()));
  const ask=(draft,text='修改原稿',options={})=>{
    d.dialogue.turn('owner',text);
    handle=typeof draft==='function'?draft:()=>draft;
    return d.dialogue.ask('owner',text,{ask:text,answer:'ack',scope:'part',...options});
  };
  return {d,ask,scene,calls,reports,published};
}

test('native first paint is editable source, sparse deletion keeps untouched native cues and removes linked detail',async()=>{
  const detail={id:'detail',t:'note',text:'池鹭在水边'};
  const {ask,calls,scene,published,reports,d}=writer([birds,detail,note]);
  assert.equal(calls.length,0);
  const first=scene();
  const answer=await ask({edit:[{id:'photos/c',html:''},{id:'detail',html:''}],removed:['池鹭']},'把第三种鸟去掉');
  assert.equal(answer.changed,true);
  assert.equal(calls.length,1);
  assert.equal(published.length,1);
  assert.deepEqual(scene().blocks,[{...birds,items:birds.items.slice(0,2)},note]);
  assert.equal(first.blocks.length,3);
  assert.match(calls[0].source,/<figure id="c"><img src="p3"/u);
  assert.doesNotMatch(calls[0].source,/沿岸觅食|羽色/u);
  assert.doesNotMatch(JSON.stringify(reports),/池鹭|清晨|<img/u);
  assert.doesNotMatch(d.dialogue.context('owner'),/池鹭|<figure/u);
  await ask({ops:[{op:'undo'}]},'撤销');
  assert.deepEqual(scene().blocks,first.blocks);
});

test('one transaction can update, insert beside the updated section and focus a new cell',async()=>{
  const {ask,scene,calls}=writer();
  const result=await ask({edit:[
    {id:'memo',html:'<aside class="sticky">沿河记录</aside>'},
    {after:'memo',html:'<section id="counts" kind="html" n="40">'+table+'</section>'},
  ],focus:'ring',target:'east'},'整理一下，再圈一下第一行的次数',{answer:'explain'});
  assert.equal(calls.length,1);
  assert.ok(result.changed && !result.visualOnly);
  assert.match(result.result,/白鹭.*3.*苍鹭.*7/u);
  assert.equal(scene().guide.id,'counts/east');
  assert.deepEqual(normalizeScene(scene()).blocks,scene().blocks);
  assert.equal(scene().blocks[0].look,'gallery');
});

test('a layout conversion retains the original assets, table semantics and addressable words across turns',async()=>{
  const {ask,scene,calls,d}=writer();
  const first=scenePictures(scene());
  const result=await ask({html:table},'把观察记录整理成表格',{scope:'page'});
  assert(result.changed);
  assert.deepEqual(scenePictures(scene()),first);
  assert.equal(scene().blocks.length,1);
  assert.match(d.dialogue.context('owner'),/白鹭","3/u);
  const update=await ask(p=>({ops:[{op:'set',n:find(p,'7'),value:'9'}]}),'把苍鹭的次数改成9');
  assert(update.changed);
  assert.equal(calls[1].pages[0].find(v=>v[2]==='7')[1],'苍鹭 · 次数');
  assert.match(calls[1].source,/src="p2"/u);
  assert.match(calls[1].changes[0].ask,/观察记录/u);
  const point=await ask(p=>({ops:[{op:'ring',n:find(p,'9')}]}),'圈一下刚才改的数');
  assert(point.changed);
  assert.match(calls.at(-1).source,/>9<\/td>/u);
  const id=scene().guide.id;
  assert.equal(scene().guide.label,'9');
  assert.equal(normalizeScene(scene()).guide.id,id);
  const read=await ask(p=>({ops:[{op:'read',n:p.guide.n}]}),'读出圈内的数字',{answer:'explain'});
  assert.equal(read.changed,false);
  assert.match(read.result,/9/u);
});

test('explicitly omitted assets can be recovered and recomposed from the same call after many exchanges',async()=>{
  const {ask,d,scene,calls}=writer();
  const pictures=scenePictures(scene());
  assert((await ask({html:table,omit:'all'},'暂时把图片去掉')).changed);
  assert.equal(scenePictures(scene()).size,0);
  for(let i=0;i<10;i++) {d.dialogue.turn('owner','再聊聊');d.dialogue.said('owner','好的');}
  const restore=await ask(p=>{
    const figures=p.assets.map(([key,name])=>'<figure><img alt="'+name+'" src="'+key+'"></figure>').join('');
    return {edit:{id:'new',before:scene().blocks[0].id,html:'<div class="row">'+figures+'</div>'}};
  },'把之前的照片带回来，横着排');
  assert(restore.changed);
  assert.equal(calls.at(-1).history.length,6);
  assert.equal(calls.at(-1).assets.length,3);
  assert.equal(calls.at(-1).changes.length,1);
  assert.deepEqual(scenePictures(scene()),pictures);
  assert.match(JSON.stringify(scene().blocks[0].tree),/row/u);
  d.forget('owner');d.page('owner',open('新通话',[note]));
  const failed=await ask({html:'<img src="p1">'});
  assert(failed.error);
  assert.equal(calls.at(-1).assets,undefined);
  assert.equal(calls.at(-1).changes,undefined);
});

test('cross-page media references can be reused without moving or rewriting the source page',async()=>{
  const {d,ask,scene,calls}=writer([birds]);
  const original=scene();
  d.page('owner',open('观察记录',[note]));
  const res=await ask(p=>{
    const n=p.pages[1].find(r=>r[2]==='苍鹭')[0];
    return {paper:[{t:'list',items:[{id:'one',h:'苍鹭',img:'@'+n}]}]};
  },'把前面提到的那种鸟也加上');
  assert(res.changed);
  assert.equal(calls.length,1);
  assert.deepEqual([...scenePictures(scene())],['苍鹭的侧面']);
  assert.deepEqual(d.canvas('owner').zones.find(p=>p.serial===original.serial),original);
  assert((await ask({edit:{id:'memo',html:'<img src="p1" alt="白鹭">'}},'把便签换成原来的照片')).changed);
  assert.deepEqual([...scenePictures(scene())].sort(),['白鹭站在岸边','苍鹭的侧面'].sort());
});

test('a draft with a leftover subject is repaired on the same original version, never partially published',async()=>{
  const {ask,scene,published,calls,reports}=writer([birds,{id:'b',t:'note',text:'池鹭在水边'}]);
  const res=await ask((p,retry)=>({edit:[{id:'photos/c',html:''},...retry?[{id:'b',html:''}]:[]],removed:['池鹭']}));
  assert(res.changed);
  assert.equal(calls.length,2);
  assert.equal(published.length,1);
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(reports.at(-1).corrected,true);
  assert.doesNotMatch(JSON.stringify(scene().blocks),/池鹭/u);
});

test('old component limits can be repaired as HTML without expanding the speech tool',async()=>{
  const {ask,calls,scene}=writer();
  const r=await ask((_p,retry)=> retry ? {edit:{id:'photos',html:'<div style="display:grid;grid-template-columns:repeat(3, 1fr);gap:12px">'+
    '<img src="p1"><img src="p2"><img src="p3"></div>'}} : {paper:[{n:2,t:'list',columns:3,items:[{h:'a'},{h:'b'}]}]});
  assert(r.changed);
  assert.equal(calls.length,2);
  assert.equal(scene().blocks[0].t,'html');
  assert.deepEqual(scene().blocks.at(-1),note);
  assert.equal(scenePictures(scene()).size,3);
});

test('multi-step SVG and grid creation, a local caption edit, and a subsequent pointer',async()=>{
  const {ask,scene,calls}=writer([note]);
  const svg='<svg viewBox="0 0 240 100"><g stroke-width="2" stroke="#657789"><path d="M5 25 L120 35 L230 15" fill="none"/>'+
    '<circle cx="120" cy="35" r="5"/></g><text x="120" y="57" id="dip" text-anchor="middle">谷底</text></svg>';
  const plan=await ask({html:'<section id="plot">'+svg+'</section><v-use ref="memo"/><div class="cards"><p>甲</p><p>乙</p></div>'});
  assert(plan.changed);
  assert.equal(scene().blocks[1].t,'sticky');
  const prior=scene().blocks.at(-1);
  assert((await ask({edit:{id:'plot/dip',html:'<text x="120" y="57" id="dip">低点</text>'}})).changed);
  assert.match(calls[1].source,/viewbox="0 0 240 100"/u);
  assert.deepEqual(scene().blocks.at(-1),prior);
  assert((await ask(p=>({ops:[{op:'point',n:find(p,'低点')}]}))).changed);
  assert.equal(normalizeScene(scene()).guide.id,'plot/dip');
  assert.equal(documentOutline(scene().blocks[0]).rows[0][0],'低点');
});

test('superseded edits supply context but cannot publish or run without a new tool request',async()=>{
  const {ask,scene,d,published,calls}=writer([note]);
  const hold=Promise.withResolvers(),started=Promise.withResolvers();
  const delayed=ask(async()=>{started.resolve();await hold.promise;return {html:'<p>旧稿</p>'};},'把前面的那一项');
  await started.promise;
  d.dialogue.turn('owner','放到最前面');
  hold.resolve();
  assert((await delayed).cancelled);
  assert.equal(published.length,0);
  assert.equal(calls.length,1);
  const next=await ask({html:'<p>记录日期</p><p>清晨出发</p>'},'现在怎么样？');
  assert(next.changed);
  assert.equal(calls[1].pending.request,'把前面的那一项');
  assert.equal(calls[1].history.at(-1).user,'放到最前面');
  assert.doesNotMatch(JSON.stringify(scene()),/旧稿/u);
});

test('only scoped, bounded measurements are used, and revealing a region does not consume undo',async()=>{
  const {d,scene,ask,calls}=writer();
  const changed=await ask({edit:{id:'memo',html:'<p>晴天</p>'}});
  assert(changed.changed);
  const {serial,rev}=scene();
  const info={serial,version:rev,width:380,height:640,images:3,blocks:2,scroll:310,content:950,overflow:0,visible:2,onScreen:0,request:'永久更改'};
  d.dialogue.visible('owner',0,rev,info);
  d.dialogue.visible('owner',0,rev-1,{...info,width:600});
  d.dialogue.visible('owner',0,rev,{...info,width:Infinity});
  d.dialogue.visible('owner',0,rev,{...info,serial:1234,width:720});
  d.dialogue.visible('elsewhere',0,rev,{...info,width:880});
  assert((await ask({show:'photos'},'让我看看原图')).changed);
  assert.deepEqual(calls.at(-1).screen.visible,['memo']);
  assert.equal(calls.at(-1).screen.width,380);
  assert.equal(calls.at(-1).screen.request,undefined);
  assert.equal(scene().reveal.id,'photos');
  assert.equal(scene().guide,undefined);
  assert((await ask({ops:[{op:'undo'}]},'撤销上次修改')).changed);
  assert.deepEqual(scene().blocks.at(-1),note);
});

test('photo changes follow stable document items and rotate only once for an utterance',async()=>{
  const {ask,d,scene}=writer();
  let count=0;
  d.shelf={prepareSwap:async(_,{query})=>({query:query+' 新照片',fingerprint:query,commit(){count++;}})};
  await ask({html:'<div class="row"><img src="p1"><img src="p2"><img src="p3"></div>'});
  const text='这几幅重新挑选更清楚的，换一下';
  const first=await ask({ops:[{op:'swap',n:1}]},text);
  assert(first.changed);
  assert.equal(count,3);
  const repeated=await d.dialogue.ask('owner',text,{ask:text});
  assert(repeated.changed);
  assert.equal(count,3);
  assert([...scenePictures(scene())].every(v=>v.endsWith(' 新照片')));
  assert.deepEqual(normalizeScene(scene()).blocks,scene().blocks);
});

test('never publish an unsafe or structurally broken authored page, even through replay',async()=>{
  const {ask,scene,published}=writer();
  const original=scene();
  for (const html of ['<script>run()</script>','<img src="https://outside.test/pic.png">','<a href="tel:012">点我</a>',
    '<svg><image href="file:/secret"/></svg>','<p onmouseover="run()">字</p>','<p style="position:fixed">字</p>',
    '<p style="background:url(https://bad)">字</p>','<svg><path d="M0 0 L12 9" fill="url(#a)" /></svg>',
    '<table><tr><th>甲</th><th>乙</th></tr><tr><td>3</td></tr></table>',
    '<p><b>不配对</p></b>', '<img src="p800">','<img src="@0">','<img src="p1" src="p2">','<p id="a">1</p><p id="a">2</p>']) {
    assert((await ask({html})).error,html);
    assert.equal(scene(),original);
  }
  assert.equal(published.length,0);
  const block=compileFragment(parsePaper('<p>A &amp; B &lt;img&gt;</p>'),'a');
  assert.equal(block.items[0].h,'A & B <img>');
  for(const tree of [[['script',{},0]],[['img',{src:'other'},0]],[['p',{onclick:'alert(1)'},0]],[['p',{},0,0]]]) {
    assert.equal(normalizeMarkup({...block,tree}),null);
  }
  assert.throws(()=>parsePaper('<div>'.repeat(80)));
  assert.equal(paperStyle('background:image-set("a" 1x)'),null);
  assert.equal(paperStyle('display:none'),null);
  assert.equal(paperStyle('color:#333333;background:#e0e4e7').background,'#e0e4e7');
  assert.equal(paperStyle('grid-template-columns:repeat(4, 1fr)').gridTemplateColumns,'repeat(4,minmax(0,1fr))');
});

test('an abbreviated subject in another region is reviewed without deleting a longer model name',async()=>{
  const catalog={...birds,items:[{id:'a',h:'Loft-R7',img:'Loft R7 side'},{id:'b',h:'Loft-R70',img:'Loft R70 side'}]};
  const memo={...note,text:'R7 轻，R70 续航长'};
  const {calls,scene,ask}=writer([catalog,memo]);
  const result=await ask((p,again)=>{
    assert.deepEqual(p.links[0],['Loft-R7','R7',['memo']]);
    return {edit:[{id:'photos/a',html:''},...again?[{id:'memo',html:'<aside>R70 续航长</aside>'}]:[]],removed:['Loft-R7']};
  },'去掉第一款');
  assert.ok(result.changed);
  assert.equal(calls.length,2);
  assert.deepEqual([...scenePictures(scene())],['Loft R70 side']);
  assert.equal(scene().blocks[1].items[0].h,'R70 续航长');
});

test('a local gallery edit can leave the subject elsewhere without putting the photo back',async()=>{
  const {scene,ask,calls}=writer([birds,{...note,text:'池鹭常来'}]);
  const r=await ask((_p,again)=>({edit:{id:'photos/c',html:''},...again && {local:true}}),'仅去掉最后一张图，保留备注');
  assert.ok(r.changed);
  assert.equal(calls.length,2);
  assert.equal(scenePictures(scene()).size,2);
  assert.equal(scene().blocks.at(-1).text,'池鹭常来');
});

test('an unlabeled SVG primitive with a semantic name remains directly pointable after moving',async()=>{
  const {scene,ask,calls}=writer([note]);
  const planet=x=>'<circle id="dot" aria-label="轨道上的点" cx="'+x+'" cy="40" r="5" fill="#579"/>';
  assert((await ask({html:'<section id="track"><svg viewBox="0 0 180 80">'+planet(20)+'</svg></section>'})).changed);
  assert((await ask({edit:{id:'track/dot',html:planet(132)}})).changed);
  assert((await ask(p=>({ops:[{op:'ring',n:find(p,'轨道上的点')}]}))).changed);
  assert.match(calls.at(-1).source,/cx="132"/u);
  assert.equal(normalizeScene(scene()).guide.id,'track/dot');
  assert.equal(scene().guide.ring,true);
});

test('an authored checklist is one composition even when split into titled sections',async()=>{
  const {scene,ask,calls}=writer();
  const plan=await ask({html:'<section id="one"><h3>准备</h3><ol><li>备好纸笔</li></ol></section>'+
    '<section id="two"><h3>观察</h3><ol start="2"><li>记录时间</li></ol></section>',omit:'all'},'把整张图换成一份步骤清单');
  assert(plan.changed);
  assert.equal(calls.length,1);
  assert.deepEqual(scene().blocks.map(b=>b.id),['one','two']);
  assert.equal(scenePictures(scene()).size,0);
});

test('a metric read returns its own number and unit, never the adjacent one',async()=>{
  const {ask}=writer([{id:'counts',t:'stats',items:[{id:'walk',label:'步数',value:'1200',unit:'步'},{id:'hours',label:'用时',value:'15',unit:'分钟'}]}]);
  const read=await ask(p=>({ops:[{op:'read',n:find(p,'用时')}]}),'用时多少',{answer:'explain'});
  assert.equal(read.changed,false);
  assert.match(read.result,/用时 15 分钟/u);
  assert.doesNotMatch(read.result,/1200/u);
});

test('the author gets the old membership, the new order and the original claims, never a second voice request',async()=>{
  const {scene,ask,calls}=writer([birds,{...note,text:'前两只在浅滩，最后一只在草里'}]);
  assert((await ask({edit:{id:'photos/b',html:''},removed:['苍鹭']},'删掉第二种鸟')).changed);
  const next=await ask(p=>{
    assert.deepEqual(p.changes.at(-1).order[0],{id:'photos',from:['白鹭','苍鹭','池鹭'],to:['白鹭','池鹭']});
    assert.deepEqual(p.review.order,[['photos',['白鹭','池鹭']]]);
    assert.deepEqual(p.review.notes,[['memo','前两只在浅滩，最后一只在草里']]);
    assert.equal(p.review.previousNotes[0][0],'memo');
    assert.doesNotMatch(p.source,/前两只/u);
    return {html:'<article><h1>观察记录</h1><v-use ref="photos"/><section id="memo"></section><aside>白鹭在浅滩，池鹭在草里</aside></article>'};
  },'整理一下现在的位置');
  assert(next.changed);
  assert.equal(calls.length,2);
  assert.equal(scene().blocks.length,2);
  assert.equal(scene().title,'观察记录');
  assert.doesNotMatch(JSON.stringify(scene().blocks),/前两只|观察记录/u);
});

test('a missing observation stays distinct from zero, and reaches the voice on a mixed edit',async()=>{
  const {ask,d}=writer([note]);
  const result=await ask({html:'<table><tr><th>时间</th><th>水温</th><th>降雨</th></tr>'+
    '<tr><th>周一</th><td>—</td><td>0</td></tr><tr><th>周二</th><td>9</td><td>1</td></tr></table>'},
    '换成表格，讲一下区别',{answer:'explain'});
  assert.ok(result.changed);
  for (const s of [result.result,d.dialogue.context('owner')]) {
    assert.match(s,/空项.*水温.*未提供/u);
    assert.doesNotMatch(s,/空项[^。]*降雨/u);
  }
});
