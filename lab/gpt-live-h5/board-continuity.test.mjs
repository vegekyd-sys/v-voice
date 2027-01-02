import {test} from 'node:test';
import assert from 'node:assert/strict';
import {boardDirectorFromEnv,createBoardDirector} from './board-director.mjs';
import {compileFragment, documentOutline, parsePaper} from './board-document.mjs';
import {normalizeScene, scenePictures} from './board-scene.mjs';
import {paperProps, paperStyle} from './board-markup.mjs';
import {lookAt} from './board-eye.mjs';

const coast={id:'coast',t:'list',h:'潮间带',items:[
  {id:'crab',h:'招潮蟹',img:'招潮蟹湿地',d:'泥滩上的洞口'},
  {id:'shell',h:'鹦鹉螺',img:'鹦鹉螺侧面',d:'分隔的小房间'},
]};
const compare={id:'samples',t:'versus',h:'化石标本',
  sides:[{h:'菊石',img:'菊石岩面'},{h:'鹦鹉螺',img:'鹦鹉螺侧面'}],
  items:[{id:'edge',h:'缝合线',cells:['波纹','平滑']}]};
const sticker={id:'memo',t:'sticky',text:'记录大小'};
const paper=(s,id='page')=>compileFragment(parsePaper(s),id,q=>({name:q,query:q}));
const gallery=paper('<div><figure id="sample"><img src="鹦鹉螺侧面" alt="鹦鹉螺"><figcaption>鹦鹉螺</figcaption></figure></div>');
const pin={op:'pin',img:'鹦鹉螺侧面',items:[{kind:'ring',box:[50,120,860,900],q:'鹦鹉螺',h:'鹦鹉螺'}]};
const page=blocks=>[{op:'scene',title:'自然观察',lesson:true,late:true},...blocks.map(block=>block.op?block:{op:'put',block})];
const entries=(input,value)=>input.pages[0].filter(row=>row[2]===value).map(([n])=>n);
const id='observer';
function studio(blocks=[coast,compare,gallery],extra={}) {
  let draft;
  const inputs=[],reports=[],published=[];
  const d=createBoardDirector({documents:true,followUps:true,stream:{canvas:true,refine:v=>v},prefetch:()=>{},
    record:event=>reports.push(event),...extra,
    complete:async function*({messages,signal}) {
      const input=JSON.parse(messages[1].content);
      if(!input.pages){yield '{"op":"none"}\n';return;}
      inputs.push(input);
      yield JSON.stringify(await draft(input,messages.length>2,signal));
    }});
  d.page(id,page(blocks));
  const scene=()=>d.scene(id);
  d.dialogue.watch(id,()=>published.push(scene()));
  const ask=(response,text='调整画面',options={})=>{
    d.dialogue.turn(id,text);
    draft=typeof response==='function'?response:()=>response;
    return d.dialogue.ask(id,text,{ask:text,answer:'ack',scope:'part',...options});
  };
  return {d,ask,inputs,reports,published,scene};
}

test('one resolved target for a picture with several placements, including a recent landmark',async()=>{
  for(const target of ['coast/shell','shell','p2','鹦鹉螺','化石标本区块中的鹦鹉螺配图','@handle']){
    const {ask,scene,inputs}=studio([coast,compare,gallery,pin]);
    const targetId=target==='@handle'?p=>'@'+entries(p,'鹦鹉螺')[0]:()=>target;
    const r=await ask(p=>({focus:'ring',target:targetId(p)}),'圈出鹦鹉螺');
    assert.equal(r.ack,'圈好了。',target);
    const guide=normalizeScene(scene()).guide;
    assert(guide?.ring,target);
    if (target.startsWith('化石')) assert.deepEqual(guide.cell,[-1,1]);
    else assert.equal(guide.id,'coast/shell',target);
    assert.equal(inputs.length,1);
  }
  const {ask,scene,inputs,reports}=studio([coast,compare,gallery,pin]);
  const res=await ask(input=>({ops:entries(input,'鹦鹉螺').slice(0,3).map(n=>({op:'ring',n}))}),'圈出鹦鹉螺');
  assert.equal(res.ack,'圈好了。');
  assert.equal(inputs.length,1);
  assert.equal(reports.at(-1).mode,'point');
  assert(normalizeScene(scene()).guide?.ring);
  assert.equal(normalizeScene(scene()).guide.pin,0);
});

test('a streaming board can be edited by default, without a new flag or a model call at startup',()=>{
  const env={VOICE_BOARD:'1',VOICE_BOARD_LESSON:'1',VOICE_BOARD_API_KEY:'fixture'};
  const open=(overrides={},stream={canvas:true})=>boardDirectorFromEnv({...env,...overrides},{
    stream,fetchImpl:()=>assert.fail('board initialization must not make a completion'),
  });
  assert.equal(typeof open().dialogue.ask,'function');
  assert.equal(typeof open({VOICE_BOARD_DIALOGUE:'1'}).dialogue.ask,'function');
  assert(!open({VOICE_BOARD_DIALOGUE:'0'}).dialogue);
  assert(!open({},null).dialogue);
  assert(!open({VOICE_BOARD_LESSON:'0'}).dialogue);
  assert(!open({VOICE_BOARD_ASSETS:'0'}).dialogue);
  assert.equal(open({VOICE_BOARD:'0'}),null);
});

test('the visible placement of a repeated photo wins over one off screen, only for that revision',async()=>{
  const {d,scene,ask}=studio([coast,compare]);
  const {serial,rev}=scene();
  const layout={serial,version:rev,width:375,height:664,blocks:2,images:4,onScreen:2,overflow:0,content:980,scroll:300,visible:2};
  d.dialogue.visible(id,0,rev,layout);
  d.dialogue.visible(id,0,rev-1,{...layout,visible:1});
  d.dialogue.visible(id,serial+50,rev,{...layout,visible:1});
  await ask({focus:'ring',target:'鹦鹉螺'},'圈出鹦鹉螺');
  assert.equal(scene().guide.id,'samples');
  assert.deepEqual(scene().guide.cell,[-1,1]);
  await ask({focus:'ring',target:'coast/shell'},'圈出潮间带里的那张');
  assert.equal(scene().guide.id,'coast/shell');
});

test('address correction retries on the unchanged page and emits one reveal plus ring',async()=>{
  const {ask,scene,inputs,published}=studio();
  const r=await ask((input,retry)=>retry?{show:'crab',ops:[{op:'ring',n:'coast/crab'}]}:{focus:'ring',target:'unbound'},'圈出招潮蟹');
  assert.equal(r.ack,'圈好了。');
  assert.equal(inputs.length,2);
  assert.equal(inputs[0].version,inputs[1].version);
  assert.equal(published.length,1);
  assert.equal(scene().guide.id,'coast/crab');
  assert(!scene().reveal);
});

test('two images sharing a caption are distinct, with no arbitrary choice or canned clarification',async()=>{
  const other={...coast,id:'other',items:[{...coast.items[0],img:'招潮蟹举起螯'}]};
  const {ask,scene,inputs,published}=studio([coast,other]);
  const before=structuredClone(scene());
  const r=await ask({ops:[{op:'ring',n:'招潮蟹'}]},'圈出招潮蟹');
  assert.equal(r.changed,undefined);
  assert(r.error && !r.ack && !r.reply && r.final);
  assert.equal(inputs.length,2);
  assert.equal(published.length,0);
  assert.deepEqual(before,scene());
  await ask({op:'ring',n:'other/crab'},'另一张');
  assert.equal(scene().guide.id,'other/crab');
  assert.equal(inputs.at(-1).pending.reason,'target');
});

test('a new pen or automatic landmark is not an edit to the paper, even after an intervening sentence',async()=>{
  const eye={find:async q=>q===pin.img?{bytes:Buffer.from('fixture'),type:'image/jpeg'}:null,see:async()=>pin.items};
  const {d,scene,ask,inputs}=studio([coast],{eye});
  const failed=await ask({focus:'ring',target:'unknown'},'标出来');
  assert(failed.error && !failed.reply);
  d.dialogue.said(id,'是这个吗？');
  const user='我先看一下。',assistant='好，刚才说的是鹦鹉螺，观察这个标本的时候可以仔细看看。';
  d.dialogue.turn(id,user);
  d.dialogue.said(id,assistant);
  const original=scene();
  await d.run({owner:id,trigger:'assistant_progress',turns:[{role:'user',text:user},{role:'assistant',text:assistant}],clientRev:original.rev});
  assert(scene().rev>original.rev);
  const r=await ask(p=>({focus:'ring',target:p.recentLandmark}),'就是它');
  assert.equal(inputs.at(-1).pending.request,'标出来');
  assert.equal(r.ack,'圈好了。');
  assert.equal(scene().guide.pin,0);
  await ask({op:'point',n:'shell'},'指这个');
  assert.equal(inputs.at(-1).pending,undefined);
  assert(inputs.at(-1).history.some(h=>h.action));
});

test('the same source can be pointed at in the second placement, never an unrelated one',async()=>{
  let finds=0;
  const {ask,scene}=studio([coast,compare],{eye:{find:async()=>{finds++;return {bytes:Buffer.from('test')};},
    see:async()=>[{kind:'point',q:'生长纹',box:[210,320,390,500]}]}});
  const r=await ask({ops:[{op:'point',n:'化石标本中的鹦鹉螺',part:'生长纹'}]},'指一下标本上的生长纹');
  assert.equal(r.ack,'看这里。');
  const view=normalizeScene(scene());
  assert.equal(view.guide.id,'samples');
  assert.equal(view.guide.pin,0);
  assert.equal(finds,1);
  assert.equal(normalizeScene({...scene(),guide:{...scene().guide,id:'coast/crab'}}).guide,undefined);
  await ask({ops:[{op:'point',n:'coast/shell',part:'生长纹'}]},'指一下之前的生长纹');
  assert.equal(finds,1);
});


const layer=' <svg id="emblem" viewBox="0 0 120 100" aria-label="标志" data-anchor="外沿"><circle cx="45" cy="50" r="35" fill="#ff7654"/></svg>';
const patch='<img src="p1" alt="鹦鹉螺">'+layer+'<figcaption>鹦鹉螺</figcaption></figure>';
test('author composes on a photo using a unique local id, reuses its media and can undo',async()=>{
  const seen=[];
  const {ask,scene,inputs}=studio([gallery,sticker],{eye:{
    find:async q=>{assert.equal(q,pin.img);return {bytes:Buffer.from('synthetic'),type:'image/jpeg'};},
    see:async input=>{seen.push(input);return [{kind:'point',q:'外沿',box:[40,100,205,380]}];}
  }});
  const original=scene().blocks;
  const changed=await ask({edit:[{id:'sample',html:patch}],focus:{op:'ring',target:'emblem'}},'在图片外沿加个标志并圈出来');
  assert.equal(changed.ack,'圈好了。');
  assert.equal(inputs.length,1);
  assert.equal(seen.length,1);
  assert.equal(seen[0].artwork.name,'标志');
  assert.equal(scene().guide.id,'page/emblem');
  assert.deepEqual([...scenePictures(scene())],[pin.img]);
  assert.deepEqual(scene().blocks[1],original[1]);
  assert.equal(normalizeScene(scene()).guide.id,'page/emblem');
  const image=scene().blocks[0].tree[0][2];
  const attrs=image.find(n=>n?.[0]==='svg')[1];
  assert.equal(attrs['data-anchor'],undefined);
  assert.deepEqual(paperProps(attrs).style,{left:'4%',top:'10%',width:'16.5%',height:'28%'});
  await ask({edit:{id:'emblem',html:'<svg id="emblem" data-box="40 100 205 380" viewBox="0 0 10 10"><rect width="9" height="9"/></svg>'}},'改成方形');
  assert.equal(seen.length,1);
  assert.match(inputs.at(-1).source,/data-box="40 100 205 380"/u);
  await ask({op:'undo'},'撤销');
  assert.match(JSON.stringify(scene()),/circle/u);
  await ask({op:'undo'},'再撤销');
  assert.deepEqual(scene().blocks,original);
});

test('existing landmarks and full-frame overlays need no new image generation or localization',async()=>{
  const {ask,scene}=studio([gallery,{...pin,items:[{...pin.items[0],h:'外沿'}]}]);
  assert((await ask({edit:{id:'sample',html:patch}})).changed);
  assert.match(JSON.stringify(scene()),/"data-box":"50 120 860 900"/u);
  const overlay='<svg viewBox="0 0 400 300"><image href="p1" width="400" height="300"/><path d="M10 50 L80 10" stroke="blue"/></svg>';
  const r=await ask({html:overlay},'在上面画一条线');
  assert.equal(r.ack,'改好了。');
  assert.deepEqual([...scenePictures(scene())],[pin.img]);
  assert.equal(scene().blocks[0].tree[0][0],'figure');
  assert.doesNotMatch(JSON.stringify(scene().blocks),/"href"/u);
  const top=paper('<img src="海边" alt="海边">'+layer);
  assert.equal(top.tree.length,1);
  assert.equal(top.tree[0][0],'figure');
});

test('artwork stays local to an original picture and has a bounded style and coordinate grammar',async()=>{
  assert(paperStyle('position:relative;overflow:hidden'));
  assert(paperStyle('position:absolute;left:10%;top:2px;width:50%'));
  for(const unsafe of ['position:fixed','position:sticky','position:absolute;z-index:999','background:url(data:local)','top:100vh'])assert.equal(paperStyle(unsafe),null);
  for(const html of [layer, '<img src="something"/>'+layer.replace('data-anchor="外沿"','data-box="-1 10 200 300"'),
    '<svg><image href="https://example.test/x"/><circle r="2"/></svg>',
    '<svg><image href="p1" onload="alert(1)"/><circle r="2"/></svg>',
    '<img src="something"/>'+layer.replace('<circle','<circle onclick="alert(1)"')])
    assert.throws(()=>paper(html));
  const {ask,scene,published}=studio([gallery]);
  const original=scene();
  const bad=await ask({edit:{id:'sample',html:patch.replace('p1','另一景点')}},'加标志');
  assert(bad.error && !bad.ack);
  assert.deepEqual(scene(),original);
  assert.equal(published.length,0);
});

test('visual composition receives the original photo and the drawing task while plain localization is unchanged',async()=>{
  const messages=[];
  const see=artwork=>lookAt({shots:[{id:'a',h:'模型',bytes:Buffer.from('fixture'),type:'image/jpeg'}],
    said:'左肩',from:0,to:1,artwork,complete:async function*(p){
      messages.push(p.messages);
      yield '{"pins":[{"cue":0,"on":"a","kind":"point","box":[10,20,50,60]}]}';
    }});
  assert.equal((await see()).length,1);
  assert.equal((await see({name:'徽章',viewBox:'0 0 5 5',request:'加一枚徽章'})).length,1);
  const [old,next]=messages;
  assert.notEqual(old[0].content,next[0].content);
  assert.match(next[1].content.at(-1).text,/徽章/u);
  assert.deepEqual(old[1].content.filter(p=>p.type==='image_url'),next[1].content.filter(p=>p.type==='image_url'));
});

const table='<table><tr><th>站点</th><th>水温</th><th>流速</th></tr><tr><th>东岸</th><td id="cold">—</td><td id="slow">待核实</td></tr><tr><th>西岸</th><td>8°C</td><td id="fast">未提供</td></tr></table>';
const sheet=paper(table);
const evidence='东岸 水温 0°C，流速 1.7 m/s。西岸 水温 8°C，流速 2.3 m/s。';
const cell=(id,html)=>({id,html});
test('a full rewrite can confirm omitted sections but cannot silently drop a retained or unrelated one',async()=>{
  const {ask,scene,inputs}=studio([sheet,sticker]);
  const r=await ask(p=>({html:'<section id="page">'+table+'</section>',drop:[entries(p,sticker.text)[0]]}));
  assert.equal(r.ack,'改好了。');
  assert.equal(scene().blocks.length,1);
  assert.equal(inputs.length,1);
  for(const drop of [[2],[999],['page']]){
    const res=await ask({html:'<section id="page"><p>不一致</p></section>',drop});
    assert(res.error);
    assert.equal(documentOutline(scene().blocks[0]).tables.length,1);
  }
});

test('addressing a bare text leaf preserves the cell, its id and adjoining values, including zero',async()=>{
  const {ask,scene,reports,inputs}=studio([sheet]);
  const update={edit:[cell('cold','0°C'),cell('page/slow','1.7 m/s'),cell('fast','<b>2.3 m/s</b>')],expect:{fill:'all'}};
  const r=await ask(update,'把空着的字段填一下',{evidence});
  assert.equal(r.ack,'改好了。');
  assert.equal(inputs.length,1);
  assert.equal(inputs[0].vacant.length,3);
  assert.deepEqual(reports.at(-1).outcome,{filled:3,remaining:0});
  assert.deepEqual(documentOutline(scene().blocks[0]).tables[0].slice(1),[['东岸','0°C','1.7 m/s'],['西岸','8°C','2.3 m/s']]);
  assert((await ask({focus:'ring',target:'东岸的水温'},'圈出东岸的水温')).ack);
  assert.equal(scene().guide.id,'page/cold');
});

test('no credit for a new heading, mere scrolling, a missing row or a fabricated amount',async()=>{
  const wrong=[
    {edit:cell('page',table.replace('站点','站名'))},
    {show:'page'},{focus:'point',target:'page'},
    {html:table.replace(/<tr><th>东岸.+?<\/tr>/u,'')},
    {edit:cell('cold','28°C')},
  ];
  for(const draft of wrong){
    const {ask,scene,inputs,published,reports}=studio([sheet]);
    const original=scene();
    const r=await ask(draft,'补齐水温',{evidence});
    assert.equal(reports.at(-1).rule,'unmet');
    assert(r.error && !r.ack && !r.reply);
    assert.equal(inputs.length,2);
    assert.equal(published.length,0);
    assert.deepEqual(scene(),original);
  }
});

test('a partial verified edit reports what is missing, even if the writer narrows the original request',async()=>{
  for (const answer of ['ack','silent','explain']) {
    const {ask,reports}=studio([sheet]);
    const r=await ask({edit:cell('page/cold','0°C'),expect:{fill:['水温']}},'补齐全部空格',{evidence,answer});
    assert.equal(r.changed,true);
    assert.deepEqual(reports.at(-1).outcome,{filled:1,remaining:2});
    assert.match(r.result,/还有2处/u);
    assert(!r.ack);
    if(answer==='ack') assert.match(r.reply,/还有2处/u);
    else assert(!r.reply);
    assert.equal(Boolean(r.visualOnly),answer==='silent');
  }
});

test('transposed tables retain semantic cell identities across a complete rewrite',async()=>{
  const {ask,scene,reports}=studio([sheet]);
  const html='<table><tr><th>记录</th><th>西岸</th><th>东岸</th></tr><tr><th>水温</th><td>8°C</td><td>0°C</td></tr><tr><th>流速</th><td>未提供</td><td>待核实</td></tr></table>';
  const r=await ask({html,expect:{fill:['水温'],present:['西岸','0°C']}},'补齐水温并转置',{evidence});
  assert.equal(r.ack,'改好了。');
  assert.deepEqual(reports.at(-1).outcome,{filled:1,remaining:0});
  assert.equal(documentOutline(scene().blocks[0]).tables[0][1][2],'0°C');
});


test('illustration keeps full speech and highlights unrepresented lines only for a completed document lesson',async()=>{
  const lines=[{say:'花园里有两种花。',show:'list 带图：加一项 水仙花开（配图 水仙）'},
    {say:'第一种是水仙花开在池边。',show:'sticky：早春观察'},
    {say:'山茶和鸢尾在下一段步道。',show:''}];
  const script=lines.map(l=>l.say).join('');
  for (const [documents,partial] of [[true,false],[true,true],[false,false]]) {
    const messages=[];
    let finished;
    const done=new Promise(resolve=>{finished=resolve;});
    const d=createBoardDirector({stream:{canvas:true,instructions:'摄影日记',refine:o=>o},documents,followUps:true,
      record:finished,
      complete:async function*({messages:m}){
        const p=JSON.parse(m[1].content);messages.push(p);
        if(p.pages) { yield '{"op":"ring","n":"memo"}';return; }
        yield JSON.stringify({op:'scene',title:'公园'})+'\n'+JSON.stringify({op:'put',block:sticker})+'\n';
      }});
    d.note(id,{ask:'把花园里的植物讲给我听',title:'公园',lines,script,partial});
    await done;
    assert.equal(messages.length,1);
    assert.deepEqual(messages[0].notes.lines,lines);
    if(documents && !partial) {
      assert.match(messages[0].notes.uncovered,/山茶和鸢尾/u);
      assert.doesNotMatch(messages[0].notes.uncovered,/水仙花开/u);
      d.dialogue.turn(id,'原来还有什么');
      await d.dialogue.ask(id,'原来还有什么',{answer:'explain',ask:'原来还有什么'});
      assert.equal(messages.at(-1).narration,script);
    } else assert.equal(messages[0].notes.uncovered,undefined);
  }
});

test('a superseded visual lookup cannot publish ink onto a later turn',async()=>{
  let ready,finish;
  const waiting=new Promise(resolve=>{ready=resolve;}),answer=new Promise(resolve=>{finish=resolve;});
  const {ask,scene,d,published}=studio([gallery],{eye:{
    find:async()=>({bytes:Buffer.from('test')}),see:async()=>{ready();return answer;}
  }});
  const original=scene();
  const pending=ask({edit:cell('sample',patch)},'加标志');
  await waiting;
  d.dialogue.turn(id,'等一下，保留原图。');
  finish([{kind:'point',q:'外沿',box:[40,100,205,380]}]);
  const r=await pending;
  assert(!r.changed && !r.ack);
  assert.equal(published.length,0);
  assert.deepEqual(scene(),original);
});

test('a missing or replaced image invalidates a visual transaction, even with valid new markup',async()=>{
  for (const lost of [true,false]) {
    let version=1;
    const {d,ask,scene,published}=studio([gallery],{eye:{
      find:async()=>({bytes:Buffer.from('test')}),see:async()=>{if(!lost) version++;return [{kind:'point',q:'外沿',box:[40,100,205,380]}];}
    }});
    d.shelf={photoVersion:()=>version,photoShown:()=>!lost};
    const original=scene();
    const r=await ask({edit:cell('sample',patch)},'加一个标志');
    assert(r.error && !r.ack);
    assert.equal(published.length,0);
    assert.deepEqual(scene(),original);
  }
});
