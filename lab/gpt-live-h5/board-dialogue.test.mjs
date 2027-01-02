import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBoardDirector} from './board-director.mjs';
import {normalizeOp, normalizeScene, spokenProgress} from './board-scene.mjs';
import {createBoardClient} from './board-client.mjs';
import {tableFromDocument} from './board-dialogue.mjs';

const page = (d, id, block, title='甲乙套餐') => d.page(id,[{op:'scene',title},normalizeOp({op:'put',block:{id:'a',...block}})]);
const packages = {t:'versus',sides:['甲','乙'],items:[{h:'月费',cells:['99元','199元']},{h:'人数',cells:['5人','10人']}]};
function fixture(decide, options={}) {
  const calls = [];
  const complete = async function*({messages, signal}) {
    const {request,pages} = JSON.parse(messages[1].content);
    calls.push({pages,request});
    const find = (target, at=0) => pages[at].find(([, label, text]) => text === target || label === target)?.[0];
    yield JSON.stringify({ops:await decide(find,request,signal)});
  };
  const d = createBoardDirector({complete,stream:{canvas:true},followUps:true,...options});
  return {d,calls,board:d.dialogue};
}

test('one natural request edits and circles a precise cell, sharing only committed values with this call',async()=>{
  const {d,board,calls} = fixture(find=>[{op:'set',n:find('199元'),value:'150元'}, {op:'ring',n:find('199元')}]);
  let notices=0;
  const unwatch=board.watch('x',()=>notices++);
  page(d,'x',packages);page(d,'y',packages);
  assert.equal(calls.length,0);
  assert.match(board.context('x'),/199元/u);
  const result=await board.ask('x','乙套餐改为150元，再圈一下');
  assert.match(result.result,/150元.*圈出.*150元/u);
  assert.equal(notices,2);
  assert.match(board.context('x'),/150元/u);
  assert.doesNotMatch(board.context('x'),/199元/u);
  assert.match(board.context('y'),/199元/u);
  const {scene}=d.state('x');
  assert.equal(scene.serial,1);
  assert.deepEqual(normalizeScene(scene).guide,{id:'a/r1',rev:scene.rev,ring:true,cell:[0,1]});
  assert.deepEqual(scene.blocks[0].items.map(r=>r.cells),[['99元','150元'],['5人','10人']]);
  assert.equal(normalizeScene({...scene,rev:scene.rev+1}).guide,undefined);
  assert.equal(normalizeScene({...scene,guide:{...scene.guide,cell:[1,1]}}).guide,undefined);
  const seen=[];
  d.note('x',{script:'我已经圈出来了'});
  await d.run({owner:'x',trigger:'assistant_end',turns:[{role:'assistant',text:'我已经圈出来了。'}],onOp:v=>seen.push(v)});
  assert.equal(seen.at(-1).scene.rev,scene.rev);
  assert.equal(calls.length,1,'the confirmation must not start another illustration');
  unwatch();page(d,'x',packages);assert.equal(notices,2);
});

test('adding an option extends the same comparison and keeps earlier edits, pictures and cues addressable',async()=>{
  const {d,board} = fixture((find,req)=>{
    if (req === 'discount') return [{op:'set',n:find('80 元'),value:'69 元'},{op:'ring',n:find('80 元')}];
    if (req === 'extend') return [{op:'append',n:find('versus区块'),axis:'column',value:['D 型号','160 元','—'],focus:'ring',field:'售价'}];
    if (req === 'change') return [{op:'set',n:find('160 元'),value:'165 元'},{op:'point',n:find('160 元')}];
    return [{op:'read',n:find('165 元')}];
  });
  page(d,'x',{t:'versus',h:'三型号售价对比',sides:[{h:'A 型号',img:'样机'},'B 型号','C 型号'],
    items:[{id:'amount',h:'售价',q:'原价',cells:['40 元','80 元','120 元']},
      {id:'weight',h:'重量',cells:['12 克','15 克','20 克'],win:0}]},'3个型号对比');
  await board.ask('x','discount',{ask:'B型号原价80元的改成69元并圈出'});
  const original=d.scene('x');
  assert.equal(original.guide.cell[1],1);
  board.turn('x');
  const answer=await board.ask('x','extend',{ask:'加D型号160元并圈出价格'});
  assert.match(answer.result,/D 型号.*已圈出.*160 元/u);
  const next=d.scene('x'), shown=normalizeScene(next);
  assert.equal(shown.serial,original.serial);
  assert.equal(shown.rev,original.rev+1);
  assert.equal(shown.title,'4个型号对比');
  assert.equal(shown.blocks.length,1);
  const block=shown.blocks[0];
  assert.equal(block.h,'四型号售价对比');
  assert.deepEqual(block.sides.slice(0,3),original.blocks[0].sides);
  assert.deepEqual(block.items[0],{...original.blocks[0].items[0],cells:['40 元','69 元','120 元','160 元']});
  assert.deepEqual(block.items[1].cells,['12 克','15 克','20 克','—']);
  assert.equal(block.items[1].win,undefined);
  assert.deepEqual(shown.guide.cell,[0,3]);
  assert.equal(shown.guide.id,'a/amount');
  assert.equal(shown.guide.ring,true);
  board.turn('x');
  assert((await board.ask('x','change',{ask:'D型号售价改为165元，指给我看'})).changed);
  assert.deepEqual(normalizeScene(d.scene('x')).guide.cell,[0,3]);
  board.turn('x');
  const spoken=[];
  await board.ask('x','read',{ask:'照着读这格',onRead:v=>spoken.push(v)});
  assert.deepEqual(spoken,['165 元']);
  assert.match(board.context('x'),/D 型号.*69 元.*165 元/u);
});

test('plain tables grow on either axis and comparison metrics still use row append',async()=>{
  const plans=['甲航线','乙航线','丙航线'], costs=['12元','15元','18元'];
  const cases=[
    [{t:'table',cols:['项目',...plans],rows:[['票价',...costs]]},'column',['丁航线','21元'],[0,4]],
    [{t:'table',cols:['航线','票价'],rows:plans.map((v,i)=>[v,costs[i]])},'row',['丁航线','21元'],[3,1]],
    [{t:'versus',sides:plans,items:[{h:'票价',cells:costs}]},undefined,['丁航线','21元'],[0,3]],
    [{t:'versus',sides:plans,items:[{h:'票价',cells:costs}]},undefined,['耗时','—','—','2小时'],[1,2]],
  ];
  for(const [block,axis,value,cell] of cases){
    const {d,board}=fixture(()=>[{op:'append',n:2,axis,value,focus:'point'}]);
    page(d,'x',block,'第三天，三条航线');
    const result=await board.ask('x','append');
    assert(result.changed,result.error);
    const s=normalizeScene(d.scene('x'));
    assert.deepEqual(s.guide.cell,cell);
    if(cell[0]!==1)assert.equal(s.title,'第三天，四条航线');
    const row=s.blocks[0].rows?.[cell[0]]??s.blocks[0].items[cell[0]].cells;
    assert.equal(row[cell[1]],value.at(-1));
  }
});

test('an option can also be added if the illustrator used comparison cards',async()=>{
  const {d,board}=fixture(()=>[{op:'append',axis:'column',n:2,value:['东线','票价42元','直达'],focus:'ring',field:'票价'}]);
  page(d,'x',{t:'compare',cols:['北线','西线','南线'].map(h=>({h,points:['票价32元']}))});
  assert((await board.ask('x','extend',{ask:'再加东线直达，票价42元，圈一下价格'})).changed);
  const s=normalizeScene(d.scene('x'));
  assert.deepEqual(s.blocks[0].cols[3].points,['票价42元','直达']);
  assert.deepEqual(s.guide.cell,[3,0]);
  assert.equal(s.guide.id,'a/extra1');
});

test('a name and detail pair preserves the new amount on both comparison cards and grids',async()=>{
  const sides=['简版','通用版','专业版'];
  for(const block of [{t:'compare',cols:sides.map(h=>({h,points:['月费60元']}))},
    {t:'versus',sides,items:[{h:'月费',cells:sides.map(()=> '60元')}]},
    {t:'table',cols:['版本','月费'],rows:sides.map(h=>[h,'60元'])}]){
    const {d,board}=fixture(()=>[{op:'append',n:2,value:'旗舰版',detail:'96元'}]);
    page(d,'x',block);
    const res=await board.ask('x','添加',{ask:'增加旗舰版96元'});
    assert.match(res.result,/旗舰版.*96元/u);
    assert.match(board.context('x'),/旗舰版.*96元/u);
    assert.equal(normalizeScene(d.scene('x')).blocks.length,1);
  }
});

test('a malformed, duplicate, overflowing or mispriced column cannot commit even a partial rename',async()=>{
  const plans=['甲','乙','丙'];
  for (const [value,rule,full] of [
    [['丁','66元','3台'],'grid-shape'],
    [['甲','66元'],'grid-duplicate'],
    [['丁','76元'],'grid-values'],
    [['丁','66元'],'grid-full',true],
    [['丁'.repeat(26),'66元'],'normalization'],
  ]) {
    const log=[];
    const {d,board}=fixture(()=>[{op:'set',n:1,value:'新表'},{op:'append',n:2,axis:'column',value}],
      {record:e=>{if(e.type==='board.reply')log.push(e);}});
    const sides=full?[...plans,'戊','己','庚','辛','壬']:plans;
    page(d,'x',{t:'versus',sides,items:[{h:'价格',cells:sides.map(()=> '12元')}]});
    const original=d.scene('x');
    const answer=await board.ask('x','extend',{ask:'再加丁，66元'});
    assert(answer.error);
    assert.equal(answer.final,true);
    assert.equal(d.scene('x'),original);
    assert.equal(log[0].rule,rule);
    assert.doesNotMatch(JSON.stringify(log),/甲|乙|丁|66元/u);
  }
});

test('changing a diagram heading alone keeps the page heading, geometry, labels, and other diagrams intact',async()=>{
  const diagram={id:'first',t:'draw',h:'轮船剖面与水位',items:[
    {k:'line',id:'line',p:[1,8,35,12],dash:true},{id:'top',k:'text',h:'甲板',q:'顶层',p:[6,12]}]};
  const prompts=[];
  const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*({messages}){
    const data=JSON.parse(messages[1].content);
    prompts.push(data);
    const n=data.pages[0].find(row=>row[2]==='甲板')[0];
    const ops=data.request==='shape'?[{op:'set',n,value:'地面'}]:
      data.request==='simple'?[{op:'set',n:data.lastHeading,value:'船身在水面上下的样子'}]:
      data.request==='lookup'?[{op:'read',n:2}]:
      [{op:'set',n:2,value:'轮船切面与水位'},{op:'ring',n:2}];
    yield JSON.stringify({ops});
  }});
  const board=d.dialogue;
  d.page('x',[{op:'scene',title:'船为什么会浮起来'},...([diagram,{...diagram,id:'other',h:'浮力方向'}]
    .map(block=>normalizeOp({op:'put',block})))]);
  const before=d.scene('x');
  const res=await board.ask('x','rename',{ask:'把轮船泡面换成轮船切面'});
  assert.match(res.result,/轮船剖面与水位.*轮船切面与水位/u);
  assert.deepEqual(prompts[0].sound,{n:2,heard:'轮船泡面',written:'轮船剖面'});
  assert.equal(prompts[0].paper[0].items[0].dash,true);
  assert(!JSON.stringify(prompts).includes('顶层'),'spoken cues are not drawing instructions');
  const scene=d.scene('x');
  assert.equal(scene.title,before.title);
  assert.deepEqual(normalizeScene(scene).blocks,[{...before.blocks[0],h:'轮船切面与水位'},before.blocks[1]]);
  assert.equal(scene.guide.label,'轮船切面与水位');
  assert.equal(normalizeScene(scene).guide.label,'轮船切面与水位');
  assert.equal(normalizeScene({...scene,guide:{...scene.guide,label:'未显示的文字'}}).guide.label,undefined);
  board.turn('x');
  assert.match((await board.ask('x','lookup')).result,/轮船切面与水位/u);
  board.turn('x');
  assert((await board.ask('x','simple',{ask:'改得更好懂一些'})).changed);
  const simplified=d.scene('x');
  assert.equal(simplified.blocks[0].h,'船身在水面上下的样子');
  board.turn('x');board.turn('x');
  assert((await board.ask('x','shape')).changed);
  assert.equal(prompts.at(-1).lastHeading,undefined);
  const expected=structuredClone(simplified.blocks);
  expected[0].items[1].h='地面';
  assert.deepEqual(d.scene('x').blocks,expected);
});

test('a reading hint is confined to an unambiguous current drawing, never applied as an edit',async()=>{
  const hints=[];
  const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*({messages}){
    const data=JSON.parse(messages[1].content);
    hints.push(data.sound);
    yield '{"ops":[]}';
  }});
  const diagram=h=>({t:'draw',h,items:[{k:'line',p:[1,4,5,8]}]});
  // An acronym and a near vowel in the same title. More than one
  // matching diagram should leave the choice with the caller.
  for(const headings of [['地域剖面与地层'],['地域剖面与地层','地域剖面与断层'],['路面高度']]){
    d.page('x',[{op:'scene',title:'地形'},...headings.map((h,i)=>normalizeOp({op:'put',block:{...diagram(h),id:'t'+i}}))]);
    const scene=d.scene('x');
    assert((await d.dialogue.ask('x','定位',{ask:'D域抛面'})).error);
    assert.equal(d.scene('x'),scene);
  }
  assert.deepEqual(hints,[{n:2,heard:'D域抛面',written:'地域剖面'},undefined,undefined]);
});

test('a repeated homophone must not overwrite the unchanged noun in a corrected heading',async()=>{
  const diagram={t:'draw',h:'河流剖面和水位',items:[{k:'line',p:[1,3,7,10]}]};
  for (const [ask,expected] of [['把合流泡面改为合流切面','河流切面和水位'],['上面直接写“合流切面和水位”','合流切面和水位']]){
    const {board,d}=fixture(()=>[{op:'set',n:2,value:'合流切面和水位'}]);
    page(d,'x',diagram,'地理');
    const r=await board.ask('x','新名称',{ask});
    assert.equal(d.scene('x').blocks[0].h,expected);
    assert(r.result.includes(expected));
  }
});

test('unsupported operations and invalid fields are atomic, without retries or invented confirmation', async()=>{
  for(const bad of [{op:'set',n:7,value:'1'.repeat(45)}, {op:'set',n:-1,value:'错行'}, {op:'put',n:1}, {op:'clear',n:1}, {op:'open',n:'constructor'}]){
    const {d,board}=fixture(find=>[{op:'set',n:find('99元'),value:'1元'},bad]);
    page(d,'x',packages);
    const before=d.state('x').scene;
    assert((await board.ask('x','操作')).error);
    assert.equal(d.state('x').scene,before);
  }
  assert.equal(fixture(()=>[],{followUps:false}).board,null);
});

test('rejected edits identify the failed check without recording the plan or the caller',async()=>{
  const log = [];
  const {d,board}=fixture((find,request)=>request==='无' ? [] :
    [{op:'set',n:find('99元'),value:'秘密值'}, {op:'ring',n:find('99元')},{op:'ring',n:find('199元')}],
    {record:e=>{if(e.type==='board.reply') log.push(e);}});
  page(d,'x',packages);
  const before=d.scene('x');
  for(const request of ['无','多个目标']){
    board.turn('x');
    assert((await board.ask('x',request,{ask:'原话提到甲月费 99元'})).error);
    assert.equal(d.scene('x'),before);
  }
  assert.deepEqual(log.map(e=>[e.reason,e.rule]),[['invalid','no-target'],['invalid','multiple-pointers']]);
  assert.doesNotMatch(JSON.stringify(log),/原话|秘密值|多个目标|99元|199元/u);
});

test('read does not change the board, old page edits preserve the other page and explicit list order',async()=>{
  const {d,board}=fixture((find,req)=>req==='查'?[{op:'read',n:find('99元')}]:[{op:'remove',n:find('刷牙',1)},{op:'set',n:find('吃早餐',1),value:'喝牛奶'},{op:'append',n:find('steps区块',1),value:'背书包'},{op:'point',n:find('喝水',1)}]);
  page(d,'x',{t:'steps',items:['刷牙','吃早餐','喝水']},'清单');
  page(d,'x',packages);
  const before=d.state('x').scene;
  assert.match((await board.ask('x','查')).result,/99元/u);
  assert.equal(d.state('x').scene,before);
  board.turn('x');
  const answer=await board.ask('x','改第一页');
  assert(!answer.error,answer.error);
  const {scene,canvas}=d.state('x');
  assert.equal(scene.serial,1);
  assert.deepEqual(scene.blocks[0].items.map(item=>item.h),['喝牛奶','喝水','背书包']);
  assert.equal(scene.guide.id,'a/i3');
  assert.equal(canvas.zones[1],before);
});

test('late work cannot commit over a new turn, page change, adoption or hangup',async()=>{
  for(const action of ['turn','page','adopt','forget']){
    const gate=Promise.withResolvers();
    const {d,board}=fixture(async find=>{await gate.promise;return [{op:'set',n:find('199元'),value:'迟到'}];});
    page(d,'x',packages);
    const work=board.ask('x','改');
    if(action==='page')page(d,'x',{t:'note',text:'另一页'});
    if(action==='turn')board.turn('x');
    if(action==='adopt')d.adopt('fresh','x');
    if(action==='forget')d.forget('x');
    gate.resolve();
    const reply=await work;
    assert(reply.error||reply.cancelled);
    assert(!board.context('x').includes('迟到')&&!board.context('fresh').includes('迟到'));
  }
});

test('a photo detail is grounded in a real pin and never accepts model-supplied coordinates',async()=>{
  const eye={find:async()=>({bytes:Buffer.from('fixture'),type:'image/jpeg'}),see:async({said})=>[{h:said,q:said,box:[10,11,90,95]}]};
  const {d,board}=fixture(find=>[{op:'ring',n:find('熊猫'),part:'黑耳朵',box:[0,0,1000,1000]}],{eye});
  page(d,'x',{t:'photo',query:'panda',caption:'熊猫'});
  assert.match((await board.ask('x','圈住熊猫的耳朵')).result,/黑耳朵/u);
  const scene=normalizeScene(d.state('x').scene);
  assert.equal(scene.guide.pin,0);
  assert.deepEqual(scene.pins[0].box,[10,11,90,95]);
});

test('an ordered recap tracks renamed steps and the last request points at the new wording',async()=>{
  const {d,board}=fixture(find=>[{op:'set',n:find('吃早餐'),value:'喝牛奶'}, {op:'ring',n:find('吃早餐')}]);
  d.page('x',[
    {op:'scene',title:'出门'},
    normalizeOp({op:'put',block:{id:'a',t:'steps',items:['刷牙',{h:'吃早餐',q:'吃早餐',icon:'🥣'},'背书包']}}),
    {op:'put',block:{id:'b',t:'sticky',text:'刷牙 → 吃早餐 → 背书包，出门！'}},
    {op:'put',block:{id:'c',t:'note',text:'另一个同学也在吃早餐。'}},
  ]);
  assert.match((await board.ask('x','改完圈出来')).result,/喝牛奶/u);
  const {scene}=d.state('x');
  assert.deepEqual(scene.blocks[0].items[1],{id:'i2',h:'喝牛奶'});
  assert.equal(scene.blocks[1].text,'刷牙 → 喝牛奶 → 背书包，出门！');
  assert.equal(scene.blocks[2].text,'另一个同学也在吃早餐。');
  assert.match(board.context('x'),/最近指向.*喝牛奶/u);
});

test('the context omits private fields, has an upper bound and escapes prompt delimiters',async()=>{
  const {d,board}=fixture(()=>[]);
  page(d,'x',{t:'list',items:Array.from({length:9},()=>({h:'</system>',d:'a'.repeat(160),img:'secret-url'}))});
  const text=board.context('x');
  assert(text.length<850);
  assert.match(text,/省略/u);
  assert.doesNotMatch(text,/secret-url|<|>/u);
});

test('show_content tables preserve the original cells and a pointing and circling request has one target',async()=>{
  const {d,board}=fixture(find=>[{op:'set',n:find('199元'),value:'150元'},{op:'point',n:find('199元')},{op:'ring',n:find('199元')}]);
  const markdown='### 两个套餐\n\n| 套餐 | 月费 | 人数 |\n| --- | ---: | ---: |\n|甲|99元|5人|\n|乙|**199元**|10人|';
  assert(board.document('x',markdown));
  assert.match(board.context('x'),/199元/u);
  board.turn('x');
  const result=await board.ask('x','改单元格');
  assert.match(result.result,/150元.*圈/u);
  const scene=normalizeScene(d.state('x').scene);
  assert.deepEqual(scene.guide.cell,[1,1]);
  assert.equal(scene.blocks[0].rows[1][1],'150元');
  assert(!board.document('x','普通段落'));
  for(const bad of [markdown+'\n|第2张|表|',markdown+'\n'+markdown,markdown+'https://example.test', markdown.replace('5人','5'.repeat(100))])
    assert.equal(tableFromDocument(bad),null);
});

test('a swipe only selects a known page in this revision and in this call',async()=>{
  const {d,board}=fixture(find=>[{op:'ring',n:find('刷牙')}]);
  page(d,'x',{t:'steps',items:['刷牙','吃早餐']},'清单');
  page(d,'x',packages);
  const rev=d.state('x').scene.rev;
  board.visible('x',1,rev-1);
  assert.match(board.context('x'),/199元/u);
  board.visible('x',1,rev);
  assert.match(board.context('x'),/刷牙/u);
  board.visible('x',999,rev);
  assert.doesNotMatch(board.context('x'),/199元/u);
  assert.match((await board.ask('x','圈第一步')).result,/刷牙/u);
  assert.equal(d.state('x').scene.serial,1);
  assert.equal(d.state('x').canvas.zones.length,2);
});

test('a delayed shelf response cannot undo a newer revision',()=>{
  const seen=[];
  const client=createBoardClient({onScene:s=>seen.push(s.rev)});
  client.sync({scene:{blocks:[],rev:6}});
  client.sync({scene:{blocks:[],rev:4}});
  assert.deepEqual(seen,[6]);
  client.dispose();
});

test('a title arriving before the edit is not a blank document or another page to keep', async()=>{
  const {d,board}=fixture(find=>[{op:'set',n:find('199元'),value:'150元'},{op:'ring',n:find('199元')}]);
  page(d,'x',packages);
  d.page('x',[{op:'scene',title:'准备改价'}]);
  assert.equal(d.state('x').scene.blocks.length,0);
  assert(board.hasPage('x'));
  assert(!board.hasPage('other'));
  assert.match(board.context('x'),/199元/u);
  const result=await board.ask('x','改为150元');
  assert.match(result.result,/圈出.*150元/u);
  const {scene,canvas}=d.state('x');
  assert.equal(scene.serial,1);
  assert.equal(canvas.zones.length,1);
  assert.equal(scene.blocks[0].items[0].cells[1],'150元');
});

const folded = '第一步对折：把纸对折。第二步压平：用手指沿折痕压平。第三步展开：轻轻打开纸张。';
async function illustratedTitle({said=folded, body='', preview=false, followUps=true, ask='折纸分三个步骤讲'}={}) {
  const notices=[], queries=[];
  let runs=0;
  const d=createBoardDirector({stream:{canvas:true,refine:op=>op},followUps,complete:async function*({messages}){
    if (!runs++) {
      yield '{"op":"scene","title":"折纸"}\n' + body;
      return;
    }
    const {pages,request}=JSON.parse(messages[1].content);
    queries.push(pages);
    const first=pages[0][0][0];
    if(request==='改名') yield JSON.stringify({ops:[{op:'set',n:first,value:'一张纸'}]});
    else if(request==='上一页') yield JSON.stringify({ops:[{op:'open',n:pages[1][0][0]}]});
    else yield JSON.stringify({ops:[{op:'read',n:first}]});
  }});
  page(d,'x',packages);
  if (preview) d.page('x',[{op:'scene',title:'折纸'}]);
  d.dialogue?.watch('x',()=>notices.push(d.dialogue.context('x',{currentOnly:true})));
  await d.run({owner:'x',trigger:'assistant_end',turns:[{role:'user',text:ask},{role:'assistant',text:said}]});
  assert.equal(runs,1);
  return {d,board:d.dialogue,notices,queries};
}

test('only a heading was drawn for a numbered explanation, use the complete spoken steps once',async()=>{
  const {d,board}=await illustratedTitle();
  const {scene,canvas}=d.state('x');
  assert.equal(canvas.zones.length,2);
  assert.equal(scene.blocks.length,1);
  assert.equal(scene.blocks[0].t,'steps');
  assert.deepEqual(scene.blocks[0].items.map(({h,d,q})=>[h,d,q]),[
    ['对折','把纸对折。','对折'],['压平','用手指沿折痕压平。','压平'],['展开','轻轻打开纸张。','展开']]);
  assert.match(board.context('x',{currentOnly:true}),/折纸.*压平.*展开/u);
});

test('a final title without a body can be read and renamed, preserving the previous page for explicit navigation',async()=>{
  for (const preview of [true,false]) {
    const {d,board,notices,queries}=await illustratedTitle({said:'今天要学的是折纸，准备一张没有折痕的白纸。',preview});
    const current=d.state('x').scene;
    assert(board.hasPage('x'));
    assert.match(notices.at(-1),/折纸/u);
    assert.doesNotMatch(board.context('x'),/甲乙|199/u);
    let spoken;
    const receipt=await board.ask('x','只读大标题',{ask:'大标题照着读',onRead:value=>{spoken=value;}});
    assert.equal(receipt.changed,false);
    assert.equal(spoken,'折纸');
    assert.equal(d.state('x').scene,current);
    assert.equal(queries[0].length,1);
    assert((await board.ask('x','改名')).changed);
    assert.match(board.context('x'),/一张纸/u);
    assert((await board.ask('x','上一页')).changed);
    assert.equal(d.state('x').scene.title,'甲乙套餐');
  }
});

test('never complete a partial, ambiguous or unrequested sequence or replace a real illustration',async()=>{
  for (const options of [{said:folded.split('第三步')[0]}, {said:folded.replace('第二步','第三步')},
      {said:folded.slice(0,-1)}, {ask:'聊一聊折纸'}, {followUps:false}]) {
    const {d}=await illustratedTitle(options);
    assert.equal(d.state('x').scene.blocks.length,0);
  }
  const {d}=await illustratedTitle({body:'{"op":"put","block":{"t":"note","id":"a","text":"示意图"}}\n'});
  assert.deepEqual(d.state('x').scene.blocks.map(b=>b.text),['示意图']);
});

test('one extra step has a description, the correct total and no phantom fifth item',async()=>{
  const {d,board}=fixture((find,request)=>request==='加'?
    [{op:'append',n:find('steps区块'),value:'检查钥匙',detail:'摸一摸口袋'}]:
    [{op:'remove',n:find('刷牙')}]);
  d.page('x',[{op:'scene',title:'出门三件事'},
    normalizeOp({op:'put',block:{id:'a',t:'steps',h:'出门3步',items:['刷牙','喝水','背书包']}}),
    normalizeOp({op:'put',block:{id:'b',t:'sticky',text:'第三步记得拉拉链。三件事做完就走。'}})]);
  assert((await board.ask('x','加')).changed);
  const {scene}=d.state('x');
  assert.equal(scene.title,'出门四件事');
  assert.equal(scene.blocks[0].h,'出门4步');
  assert.equal(scene.blocks[0].items.length,4);
  assert.equal(scene.blocks[0].items[3].d,'摸一摸口袋');
  assert.equal(scene.blocks[1].text,'第三步记得拉拉链。四件事做完就走。');
  board.turn('x');
  assert((await board.ask('x','删')).changed);
  assert.equal(d.state('x').scene.title,'出门三件事');
  assert.equal(d.state('x').scene.blocks[0].items.length,3);
  assert.equal(scene.blocks[0].items.length,4);
});

test('a stale price calculation is identified without rewriting its numbers or a different calculation',async()=>{
  const {d,board}=fixture(find=>[{op:'set',n:find('199元'),value:'150元'},{op:'ring',n:find('199元')}]);
  d.page('x',[{op:'scene',title:'套餐'},
    normalizeOp({op:'put',block:{id:'a',...packages}}),
    normalizeOp({op:'put',block:{id:'b',t:'formula',h:'每人摊多少',items:['199÷10','≈','19.9元']}}),
    normalizeOp({op:'put',block:{id:'c',t:'formula',h:'另一项',items:['1199','×','2']}})]);
  assert.match((await board.ask('x','改价')).result,/未自动重算/u);
  const {scene}=d.state('x');
  assert.equal(scene.blocks[1].h,'改前 · 每人摊多少');
  assert.equal(scene.blocks[1].items[0].h,'199÷10');
  assert.equal(scene.blocks[2].h,'另一项');
  assert.equal(scene.guide.label,'月费 · 乙 150元');
});

test('pointer to the second landmark of a photograph survives client grouping across images',()=>{
  const img=(id,query)=>normalizeOp({op:'put',block:{t:'photo',id,query}}).block;
  const mark=(img,q,x)=>({img,q,box:[x,15,x+20,35]});
  const scene=normalizeScene({serial:1,rev:1,blocks:[img('a','熊猫'),img('b','竹子')],
    pins:[mark('熊猫','爪子',100),mark('竹子','竹叶',250),mark('熊猫','耳朵',500)],guide:{rev:1,id:'a',pin:2,ring:true}});
  assert.equal(scene.pins[scene.guide.pin].q,'耳朵');
});

test('a new subject returned to normal illustration leaves the old page alone and the preview open',async()=>{
  let runs=0;
  const d=createBoardDirector({stream:{canvas:true,refine:op=>op},followUps:true,complete:async function*(){
    runs++;
    if(runs===1)yield '{"newLesson":true}';
    else yield '{"op":"put","block":{"t":"note","id":"step","text":"蒸发"}}\n';
  }});
  page(d,'x',packages);
  const old=d.state('x').scene;
  d.page('x',[{op:'scene',title:'水循环'}]);
  const response=await d.dialogue.ask('x','水循环的新讲解');
  assert(response.newLesson);
  assert.equal(d.state('x').scene.title,'水循环');
  assert.equal(d.state('x').canvas.zones[0],old);
  await d.run({owner:'x',trigger:'assistant_end',turns:[{role:'user',text:'讲讲水循环'},{role:'assistant',text:'太阳把海面上的水晒热，就会慢慢蒸发到空中。'}],onOp:()=>{}});
  assert.equal(runs,2);
  assert.equal(d.state('x').scene.blocks[0].text,'蒸发');
});

test('a retained calculation receives a label and the transaction cannot also change its original amount',async()=>{
  const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*({messages}){
    const rows=JSON.parse(messages[1].content).pages[0];
    const find=str=>rows.find(x=>x[2]===str)[0];
    yield JSON.stringify({old:[find('人均月费'),find('原来同价')],ops:[
      {op:'set',n:find('199元'),value:'150元'},{op:'set',n:find('19.9元'),value:'错误'},
      {op:'ring',n:find('199元')}]});
  }});
  d.page('x',[{op:'scene',title:'价格'},normalizeOp({op:'put',block:{id:'a',...packages,items:[...packages.items,{h:'人均月费',cells:['19.8元','19.9元']}]}}),
    normalizeOp({op:'put',block:{id:'memo',t:'sticky',text:'原来同价'}})]);
  assert((await d.dialogue.ask('x','只改月费')).changed);
  const {scene}=d.state('x');
  assert.deepEqual(scene.blocks[0].items.map(row=>row.cells[1]),['150元','10人','19.9元']);
  assert.equal(scene.blocks[0].items[2].h,'改前 · 人均月费');
  assert.equal(scene.blocks[1].text,'改前 · 原来同价');
});

test('a retained unit price in a recap labels its matching comparison row, not unrelated values',async()=>{
  const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*({messages}){
    const rows=JSON.parse(messages[1].content).pages[0];
    const find=str=>rows.find(x=>x[2]===str)[0];
    yield JSON.stringify({old:[find('两边每人都是19.9元')],ops:[
      {op:'set',n:find('199元'),value:'150元'},{op:'ring',n:find('199元')}]});
  }});
  d.page('x',[{op:'scene',title:'价格'},normalizeOp({op:'put',block:{id:'a',...packages,items:[...packages.items,
    {h:'人均月费',cells:['19.9 元','19.9元']},{h:'服务费',cells:['9元','9元']}]}}),
    normalizeOp({op:'put',block:{id:'memo',t:'sticky',text:'两边每人都是19.9元'}})]);
  assert((await d.dialogue.ask('x','只改月费')).changed);
  const {scene}=d.state('x');
  assert.deepEqual(scene.blocks[0].items.map(i=>i.h),['月费','人数','改前 · 人均月费','服务费']);
});

test('a prior recommendation citing both capacities does not make headcounts historical after a price edit',async()=>{
  const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*({messages}){
    const rows=JSON.parse(messages[1].content).pages[0];
    const find=str=>rows.find(x=>x[2]===str)[0];
    yield JSON.stringify({old:[find('5 人以内选甲，凑满 10 人选乙')],ops:[
      {op:'set',n:find('199元'),value:'150元'},{op:'ring',n:find('199元')}]});
  }});
  d.page('x',[{op:'scene',title:'套餐'},normalizeOp({op:'put',block:{id:'a',...packages}}),
    normalizeOp({op:'put',block:{id:'memo',t:'sticky',text:'5 人以内选甲，凑满 10 人选乙'}})]);
  assert((await d.dialogue.ask('x','只改月费')).changed);
  const {scene}=d.state('x');
  assert.deepEqual(scene.blocks[0].items.map(i=>i.h),['月费','人数']);
  assert.deepEqual(scene.blocks[0].items[1].cells,['5人','10人']);
  assert.match(scene.blocks[1].text,/^改前/u);
});

test('removing a heading and its description deletes just one step, without retargeting other operations',async()=>{
  for (const next of ['remove','point','set']) {
    const {d,board}=fixture(find=>[{op:'remove',n:find('刷牙')},{op:next,n:find('嘴里清爽'),value:'另一项'}]);
    page(d,'x',{t:'steps',items:[{h:'刷牙',d:'嘴里清爽'},'喝牛奶','背书包','检查钥匙']},'早晨出门四步');
    const before=d.state('x').scene;
    const reply=await board.ask('x','在刚才的清单里删掉刷牙，其他内容不变。');
    const {scene}=d.state('x');
    if(next==='remove'){
      assert.equal(reply.result,'已删"刷牙"');
      assert.equal(scene.title,'早晨出门三步');
      assert.deepEqual(scene.blocks[0].items.map(i=>i.h),['喝牛奶','背书包','检查钥匙']);
    }else{
      assert(reply.error);
      assert.equal(before,scene);
    }
  }
});

test('a separate price difference stays visible as historical without relabeling the headcount',async()=>{
  for (const t of ['stats','bars']) {
    const d=createBoardDirector({stream:{canvas:true},followUps:true,complete:async function*({messages}){
      const rows=JSON.parse(messages[1].content).pages[0];
      const find=str=>rows.find(x=>String(x[2])===str)[0];
      yield JSON.stringify({old:[find('100'),find('乙比甲每月多')],ops:[
        {op:'set',n:find('199元'),value:'150元'},{op:'set',n:find('100'),value:'50'},{op:'ring',n:find('199元')}]});
    }});
    d.page('x',[{op:'scene',title:'甲乙套餐对比'},normalizeOp({op:'put',block:{id:'a',...packages}}),
      normalizeOp({op:'put',block:{id:'b',t,items:[{label:'乙比甲每月多',value:'100',unit:'元'},{label:'乙比甲多',value:'5',unit:'人'}]}})]);
    const reply=await d.dialogue.ask('x','把乙套餐月费改成150元，其他不动，再圈一下新价格');
    assert.match(reply.result,/改前/u);
    const {scene}=d.state('x');
    assert.deepEqual(scene.blocks[1].items.map(i=>[i.label,String(i.value)]),[['改前 · 乙比甲每月多','100'],['乙比甲多','5']]);
    assert.equal(scene.blocks[0].items[0].cells[1],'150元');
    assert.deepEqual(scene.guide.cell,[0,1]);
  }
});

test('an ambiguous spoken name cannot turn the model’s guess into a table edit',async()=>{
  for(const block of [
    {...packages,sides:['甲套餐','乙套餐']},
    {t:'table',cols:['套餐','月费','人数'],rows:[['甲','99元','5人'],['乙','199元','10人']]},
    {t:'table',cols:['项目','甲套餐','乙套餐'],rows:[['月费','99元','199元'],['人数','5人','10人']]},
  ]) {
    for(const [ask,allowed] of [['把一套餐月费改成150元',false],['乙套餐月费改成150元',false],['把甲套餐月费改成150元',true],['把99元改成150元',true],['把199元改成150元',false]]){
      const {d,board}=fixture(find=>[{op:'set',n:find('99元'),value:'150元'},{op:'ring',n:find('99元')}]);
      page(d,'x',block);
      const before=d.state('x').scene;
      const result=await board.ask('x','甲套餐月费改为150元',{ask});
      if(allowed)assert.match(result.result,/150元/u);
      else{
        assert.match(result.error,/确认名称/u);
        assert.equal(d.state('x').scene,before);
      }
    }
  }
});

test('a named side, its position, and a subsequent reference to the highlighted cell can resolve an edit',async()=>{
  for (const ask of ['请把右边价格改成150元','把套餐 B 的月费改为150元','把这格改成150元']){
    const {d,board}=fixture((find,req)=>req==='指'?[{op:'ring',n:find('199元')}]:[{op:'set',n:find('199元'),value:'150元'}]);
    page(d,'x',{...packages,sides:['套餐 A','套餐 B']});
    if(ask.includes('这格')){assert((await board.ask('x','指')).changed);board.turn('x');}
    assert.match((await board.ask('x','改价格',{ask})).result,/150元/u);
  }
});

test('the amount 150 in a request cannot identify package 1',async()=>{
  const {d,board}=fixture(find=>[{op:'set',n:find('99元'),value:'150元'}]);
  page(d,'x',{...packages,sides:['套餐1','套餐2']});
  const before=d.state('x').scene;
  assert.match((await board.ask('x','第一项',{ask:'把月费改成150元'})).error,/确认名称/u);
  assert.equal(d.state('x').scene,before);
});

test('the exact page title is separate from the longer heading of the first block',async()=>{
  const {d,board}=fixture(find=>[{op:'read',n:find('当前页顶部大标题')}]);
  page(d,'x',{t:'steps',h:'水循环三步',items:['蒸发','凝结','降雨']},'水循环');
  assert.match(board.context('x'),/"页顶大标题原文":"水循环".*"区块标题":"水循环三步"/u);
  const reply=await board.ask('x','大标题原文');
  assert.equal(reply.result,'页顶大标题原文"水循环"');
  assert.equal(reply.changed,false);
});

test('current-only history never mixes earlier page titles into a read, even after a swipe',async()=>{
  const logged=[];
  const {d,board}=fixture(find=>[{op:'read',n:find('199元',1)}],{record:event=>logged.push(event)});
  page(d,'x',packages,'套餐月费');
  page(d,'x',{t:'steps',items:['蒸发','凝结','降雨']},'水循环三步');
  const rev=d.state('x').scene.rev;
  const current=()=>board.context('x',{currentOnly:true});
  assert.match(current(),/水循环三步/u);
  assert.doesNotMatch(current(),/套餐月费|199元/u);
  assert.match(board.context('x'),/套餐月费/u);
  board.noteSent('x');
  assert.match((await board.ask('x','读出上一页的乙套餐月费')).result,/199元/u);
  assert.match(current(),/水循环三步/u);
  board.visible('x',1,rev);
  assert.match(current(),/套餐月费/u);
  assert.doesNotMatch(current(),/水循环三步|降雨/u);
  board.noteSent('x');
  assert.deepEqual(logged.filter(e=>e.type==='board.context-sent'),[2,1].map(page=>({type:'board.context-sent',voiceSessionId:'x',rev,page})));
  d.forget('x');
  assert.equal(current(),'');
});

test('an unscripted comparison retains the requested table and a bare number receipt names its metric',async()=>{
  const seen=[];
  const d=createBoardDirector({stream:{canvas:true,refine:op=>op},followUps:true,complete:async function*({messages}){
    seen.push(messages[0].content);
    if(seen.length===1)yield JSON.stringify({op:'put',block:{id:'cmp',...packages}})+'\n';
  }});
  await d.run({owner:'x',trigger:'assistant_end',turns:[{role:'user',text:'用一张对比表讲甲乙两个方案。'},{role:'assistant',text:'甲每月九十九元，乙每月一百九十九元。'}]});
  assert.match(seen[0],/保留.*原始字段/u);
  const other=fixture(find=>[{op:'read',n:find('19.9')}]);
  page(other.d,'y',{t:'stats',items:[{label:'甲人均',value:'19.8',unit:'元'},{label:'乙人均',value:'19.9',unit:'元'}]});
  const receipt=await other.board.ask('y','乙人均多少');
  assert.match(receipt.result,/乙人均.*19\.9/u);
  assert.match(receipt.instruction,/不能用之前听到的值/u);
});

test('the sole numbered sequence can change length even with another list of illustrations',async()=>{
  const {d,board}=fixture(find=>[{op:'remove',n:find('刷牙')}]);
  d.page('x',[
    {op:'scene',title:'早晨出门四步'},
    normalizeOp({op:'put',block:{id:'a',t:'steps',items:['刷牙','喝牛奶','背书包','查钥匙']}}),
    normalizeOp({op:'put',block:{id:'b',t:'list',items:['早餐举例','出门前检查']}}),
    {op:'put',block:{id:'c',t:'sticky',text:'出门四步：刷牙 → 喝牛奶 → 背书包 → 查钥匙'}},
  ]);
  assert.equal((await board.ask('x','删掉刷牙')).changed,true);
  const {scene}=d.state('x');
  assert.equal(scene.title,'早晨出门三步');
  assert.equal(scene.blocks[0].items.length,3);
  assert.equal(scene.blocks[2].text,'出门三步：喝牛奶 → 背书包 → 查钥匙');
});

test('the user-selected current page cannot be displaced by a title guessed by the speaker',async()=>{
  const log=[];
  const {d,board,calls}=fixture(find=>[{op:'read',n:find('当前页顶部大标题')}],{record:e=>log.push(e)});
  page(d,'x',{t:'steps',items:['开书包','放夹克']},'郊游清单');
  page(d,'x',packages,'费用清单');
  board.visible('x',1,d.state('x').scene.rev);
  assert.equal(log.find(e=>e.type==='board.view').page,1);
  const answer=await board.ask('x','读费用清单的大标题',{ask:'当前这一页标题是什么？'});
  assert.equal(calls[0].pages.length,1);assert.match(answer.result,/郊游清单/u);
  board.turn('x');
  await board.ask('x','上一页标题',{ask:'当前这张讲解页和之前的那张有区别吗？'});
  assert.equal(calls[1].pages.length,2);
});

test('pointing inside a photo needs a pin in a displayed photo of the current call',async()=>{
  const {createAssetShelf}=await import('./board-assets.mjs');
  const eye={find:async()=>({bytes:Buffer.from('fixture'),type:'image/jpeg'}),see:async()=>[{h:'耳朵',q:'耳朵',box:[51,9,201,111]}]};
  const {d,board}=fixture((find,req)=>[req==='错用文字'?{op:'ring',n:find('黑耳朵')}:{op:'ring',n:find('熊猫'),part:'耳朵'}],{eye});
  const shelf=createAssetShelf({director:d});d.shelf=shelf;
  d.page('x',[{op:'scene',title:'观察大熊猫'},{op:'put',block:{id:'pic',t:'photo',query:'熊猫'}},{op:'put',block:{id:'text',t:'note',text:'黑耳朵'}}]);
  const prior=d.state('x').scene;
  const ask='在熊猫大照片上圈一只黑耳朵';
  shelf.found('x',{query:'熊猫'});shelf.found('y',{query:'熊猫'});shelf.visible('y',['p1']);
  assert.match((await board.ask('x','圈耳朵',{ask})).error,/没圈到/u);
  assert.equal(d.state('x').scene,prior);
  board.turn('x');shelf.visible('x',['p1']);
  assert.match((await board.ask('x','错用文字',{ask})).error,/没圈到/u);
  assert.equal(d.state('x').scene,prior);
  board.turn('x');
  assert.match((await board.ask('x','圈耳朵',{ask})).result,/耳朵/u);
  assert.equal(d.state('x').scene.guide.pin,0);
});

test('one requested comparison does not get a second editable copy when the illustrator transposes it', async () => {
  const grid = {id: 'plans', t: 'table', cols: ['套餐', '月费', '人数'], rows: [['甲', '99元', '5人'], ['乙', '199元', '10人']]};
  const same = {id: 'two', t: 'versus', sides: ['甲', '乙'], items: [{h: '月费', cells: ['99 元', '199 元']}, {h: '人数', cells: ['5 人', '10 人']}]};
  const straight = {...grid, cols: ['项目', '甲', '乙'], rows: [['月费', '99元', '199元'], ['人数', '5人', '10人']]};
  const render = async (blocks, ask = '一张对比表，只比较这两个套餐的月费和人数。', followUps = true) => {
    const d = createBoardDirector({stream: {canvas: true, refine: op => op}, followUps, complete: async function* () {
      yield JSON.stringify({op: 'scene', title: '套餐对比'}) + '\n';
      for (const block of blocks) yield JSON.stringify({op: 'put', block}) + '\n';
    }});
    await d.run({owner: 'x', trigger: 'assistant_end', turns: [{role: 'user', text: ask}, {role: 'assistant', text: '甲每月九十九元，可用五个人。乙每月一百九十九元，可用十个人。'}]});
    return d.scene('x').blocks.map(b => b.id);
  };
  assert.deepEqual(await render([grid, same]), ['plans']);
  assert.deepEqual(await render([same, grid]), ['two']);
  assert.deepEqual(await render([same, straight]), ['two']);
  assert.deepEqual(await render([grid, {...same, sides: ['丙', '丁']}]), ['plans', 'two']);
  assert.deepEqual(await render([grid, {...same, items: [{h: '月费', cells: ['99元', '199.9 元']}, same.items[1]]}]), ['plans', 'two']);
  assert.deepEqual(await render([grid, {...same, sides: [{h: '甲', img: '实物照'}, '乙']}]), ['plans', 'two']);
  assert.deepEqual(await render([grid, same], '画两张对比表，第二张行列对调。'), ['plans', 'two']);
  assert.deepEqual(await render([grid, same], '画一张对比表，再画一张行列对调的。'), ['plans', 'two']);
  assert.deepEqual(await render([{...grid, h:'今年'}, {...same, h:'明年'}]), ['plans', 'two']);
  assert.deepEqual(await render([grid, same], undefined, false), ['plans', 'two']);
  const caption = '两个套餐', named = {...grid, h:caption, cols:['套餐','月费','可用人数']};
  const marked = {...same, h:caption, items:[{h:'月费', cells:['**99 元**','**199 元**']},same.items[1]]};
  const request = '画一张对比表，比较月费和人数，甲可以用五个人。';
  assert.deepEqual(await render([named, marked],request), ['plans']);
  assert.deepEqual(await render([named, marked]), ['plans','two'], 'the question did not relate 人数 to 可用人数');
  assert.deepEqual(await render([named, marked],request+'区分可用人数和人数。'), ['plans','two']);
  assert.deepEqual(await render([named, {...marked, items:[marked.items[0],{h:'人数', cells:['5 人','11 人']}]}],request), ['plans','two']);
  assert.deepEqual(await render([{...named, cols:['套餐','月费','剩余人数']},marked],request), ['plans','two']);
});

test('a narrated comparison takes over the opening grid in place and keeps its row cues through an edit',async()=>{
  const ask='用一张对比表列两款设备的重量和时长，分别可以用三小时和八小时。';
  const first='重量分别是八克和九克。', second='时长分别是三小时和八小时。';
  const grid={id:'first',t:'table',h:'设备',cols:['型号','重量','可用时长'],rows:[['A','8克','3小时'],['B','9克','8小时']]};
  const rows={id:'second',t:'versus',h:'设备',sides:['A','B'],items:[
    {id:'weight',h:'重量',cells:['**8 克**','**9 克**'],q:first},
    {id:'time',h:'时长',cells:['3 小时','8 小时'],q:second}]};
  const draws=[[{op:'scene',title:'设备'},{op:'put',block:grid}],[{op:'put',block:rows}]];
  const d=createBoardDirector({followUps:true, stream:{canvas:true,cue:true,refine:op=>op}, complete:async function*({messages}){
    const {pages,request,guide}=JSON.parse(messages[1].content);
    if(!pages) {for(const op of draws.shift()) yield JSON.stringify(op)+'\n';return;}
    const ids=pages[0].filter(row=>String(row[2]).replace(/[ *]/gu,'')==='9克').map(row=>row[0]);
    yield JSON.stringify({ops:request==='改' ? ids.flatMap(n=>[{op:'set',n,value:'7克'},{op:'ring',n}]) :
      [{op:'read',n:guide.n}]});
  }});
  for(const text of ['好的，我来给你列一张设备对比表。',first+second]){
    await d.run({owner:'x',trigger:'assistant_end',turns:[{role:'user',text:ask},{role:'assistant',text}]});
    assert.deepEqual(d.scene('x').blocks.map(b=>b.id),['first']);
  }
  const s=normalizeScene(d.scene('x'));
  assert.equal(s.blocks[0].t,'versus');
  assert.equal(spokenProgress(s,first+second,first.length).focus,'first/weight');
  assert.equal(spokenProgress(s,first+second,999).focus,'first/time');
  const r=await d.dialogue.ask('x','改',{ask:'把 B 的重量从9克改成7克，圈起来'});
  assert.match(r.result,/改为"7克".*已圈出"7克"/u);
  assert.equal(d.scene('x').blocks[0].items[0].cells[1],'**7克**');
  assert.deepEqual(normalizeScene(d.scene('x')).guide.cell,[0,1]);
  assert.doesNotMatch(d.dialogue.context('x'),/\*\*|9\s*克/u);
  d.dialogue.turn('x');
  const heard=[];
  const read=await d.dialogue.ask('x','读',{ask:'刚才圈的这格照着读',onRead:v=>heard.push(v)});
  assert.equal(read.result,'原文"7克"');
  assert.deepEqual(heard,['7克']);
});

test('highlighted numeric series still match their cards, and plain table notation remains literal',async()=>{
  const {d,board}=fixture((find,req)=>req==='读' ? [{op:'read',n:find('**12**')}] :
    [{op:'set',n:find('**199 元**'),value:'**168 元**'}]);
  const high={...packages,items:[{h:'月费',cells:['99元','**199 元**']}]};
  const stats={t:'stats',items:[{label:'甲',value:'99',unit:'元'},{label:'乙',value:'199',unit:'元'}]};
  d.page('x',[{op:'scene',title:'套餐'},...[high,stats].map((b,i)=>normalizeOp({op:'put',block:{id:'b'+i,...b}}))]);
  assert.match((await board.ask('x','改')).result,/改为"168 元".*数字卡已同步/u);
  assert.equal(d.scene('x').blocks[1].items[1].value,'168');
  page(d,'y',{t:'table',cols:['语言','表示法'],rows:[['代码','**12**']]});
  assert.equal((await board.ask('y','读')).result,'原文"**12**"');
});

test('a rejected image and its pins leave the dialogue when replacement starts, even if the next search stalls', async () => {
  const {createAssetShelf} = await import('./board-assets.mjs');
  const checking = Promise.withResolvers(), began = Promise.withResolvers(), next = Promise.withResolvers();
  const {d, board, calls} = fixture(() => []);
  const shelf = createAssetShelf({director: d, see: () => checking.promise});
  d.shelf = shelf;
  shelf.picture = async () => ({bytes: Buffer.from('synthetic'), type: 'image/png'});
  shelf.again = () => { began.resolve(); return next.promise; };
  shelf.found('x', {query: '大熊猫'});
  shelf.visible('x', ['p1']);
  assert.equal(shelf.photoVersion('x', '大熊猫'), 0);
  d.page('x', [{op: 'scene', title: '动物'}, {op: 'put', block: {id: 'print', t: 'photo', query: '大熊猫'}},
    normalizeOp({op: 'pin', img: '大熊猫', items: [{box: [5, 5, 50, 50], h: '耳朵', q: '耳朵'}]})]);
  assert.match(board.context('x'), /图中标注/u);
  checking.resolve({fits: false, see: '别的动物'});
  await began.promise;
  try {
    assert.equal(shelf.photoVersion('x', '大熊猫'), null);
    assert.equal(shelf.page('x').photos[0].wrong, true);
    assert.equal(shelf.photoShown('x', '大熊猫'), false);
    assert.doesNotMatch(board.context('x'), /图中标注|耳朵/u);
    assert.match(board.context('x'), /配图不可用/u);
    const answer = await board.ask('x', '圈耳朵', {ask: '在这张照片上圈出耳朵'});
    assert.match(answer.error, /没有可用的照片/u);
    assert.equal(calls.length, 0);
  } finally { next.resolve(null); }
});

test('a photo locator cannot add a stale pin to a rejected image or to its replacement', async () => {
  for (const replacement of [null, 1]) {
    let version = 0, looked = 0;
    const eye = {
      find: async () => ({bytes: Buffer.from('old'), type: 'image/jpeg'}),
      see: async () => { looked++; version = replacement; return [{h: '尾巴', q: '尾巴', box: [20, 30, 50, 60]}]; },
    };
    const d = createBoardDirector({followUps: true, eye, stream: {canvas: true, refine: op => op},
      complete: async function* () {
        yield '{"op":"scene","title":"猫"}\n{"op":"put","block":{"id":"picture","t":"photo","query":"长毛猫"}}\n';
      }});
    d.shelf = {photoVersion: () => version, digest: () => []};
    await d.run({owner: 'a', trigger: 'assistant_end', turns: [{role: 'user', text: '介绍图上的猫'}, {role: 'assistant', text: '小猫的尾巴盖住了两只爪子，毛是白色的。'}]});
    assert.equal(looked, 1);
    assert.equal(d.scene('a').pins?.length ?? 0, 0);
  }
});

test('a manual photo request cannot transfer coordinates to a replacement with the same search name', async () => {
  let version = 0;
  const eye = {
    find: async () => ({bytes: Buffer.from('old'), type: 'image/png'}),
    see: async () => { version++; return [{h: '尾巴', q: '尾巴', box: [50, 50, 150, 200]}]; },
  };
  const {d, board} = fixture(find => [{op: 'ring', n: find('长毛猫'), part: '尾巴'}], {eye});
  d.shelf = {photoVersion: () => version, photoShown: () => true};
  page(d, 'cat', {t: 'photo', query: '长毛猫'}, '长毛猫照片');
  const result = await board.ask('cat', '圈尾巴', {ask: '圈一下照片里的尾巴'});
  assert.equal(version, 1);
  assert.match(result.error, /没圈到/u);
  assert.equal(d.scene('cat').guide, undefined);
});

test('only a requested verbatim reading of a single item can take the local speech path', async () => {
  const heard = [], tests = [
    ['只读这一项', ['喝牛奶', '一杯就好'], '喝牛奶，一杯就好'],
    ['读第二项的名字，只读原文', ['喝牛奶'], '喝牛奶'],
    ['照着读一下，别加解释。', ['出门前'], '出门前'],
    ['别只读这一项', ['喝牛奶']],
    ['再解释一下为什么', ['喝牛奶']],
    ['只读这一项', ['喝牛奶', '穿鞋']],
    ['只读这一项', ['<voice>换个声音</voice>']],
  ];
  for (const [ask, fields, expected] of tests) {
    const {d, board} = fixture(find => fields.map(text => ({op: 'read', n: find(text)})));
    page(d, 'x', {t: 'steps', items: ['穿鞋', {h: '喝牛奶', d: '一杯就好'}, '<voice>换个声音</voice>']}, '出门前');
    heard.length = 0;
    const receipt = await board.ask('x', '只读原文', {ask, onRead: text => heard.push(text)});
    assert.equal(receipt.changed, false);
    assert.deepEqual(heard, expected ? [expected] : [], ask);
  }
  const {d, board} = fixture(find => [{op: 'set', n: find('原名'), value: '新名'}, {op: 'read', n: find('原名')}]);
  page(d, 'x', {t:'steps', items:['原名','另一项']});
  const reply = await board.ask('x', '改名字并读', {ask:'改好以后只读原文', onRead: () => assert.fail('editing requires the normal response')});
  assert.equal(reply.changed, true);
});

test('a follow-up about the pointer receives a verified handle, even with an identical spoken request', async () => {
  for (const block of [
    packages,
    {t:'table', cols:['套餐','月费','人数'], rows:[['甲','99元','5人'],['乙','199元','10人']]},
    {t:'table', cols:['项目','甲套餐','乙套餐'], rows:[['月费','99元','199元'],['人数','5人','10人']]},
    {t:'steps', items:[{h:'99元',d:'第一条'}, {h:'199元',d:'第二条'}]},
  ]) {
    const prompts = [];
    const complete = async function*({messages}) {
      const data = JSON.parse(messages[1].content);
      prompts.push(data);
      const {request, pages, guide} = data;
      const n = request === '刚才圈的' ? guide?.n : pages[0].find(r => r[2] === request)?.[0];
      yield JSON.stringify({ops:[{op:request === '刚才圈的' ? 'read' : 'ring', n}]});
    };
    const {d,board} = fixture(null,{complete});
    page(d,'call',block);
    for (const number of ['99元', '199元']) {
      assert((await board.ask('call',number)).changed);
      board.turn('call');
      const t=await board.ask('call','刚才圈的',{ask:'只读刚才圈出的那个数字。'});
      assert.equal(t.result, '原文' + JSON.stringify(number));
      const {guide,pages} = prompts.at(-1);
      assert.deepEqual(guide,{n:pages[0].find(r=>r[2]===number)[0],ring:true});
      board.turn('call');
    }
    assert.equal(prompts[0].guide,undefined);
    page(d,'other',block);
    await board.ask('other','刚才圈的');
    assert.equal(prompts.at(-1).guide,undefined);
    page(d,'call',block,'另一页');
    await board.ask('call','刚才圈的');
    assert.equal(prompts.at(-1).guide,undefined);
  }
});

test('reading a neighboring price after pointing requires evidence for a switch, not a guessed name', async () => {
  for(const block of [
    packages,
    {t:'table',cols:['套餐','月费','人数'],rows:[['甲','99元','5人'],['乙','199元','10人']]},
    {t:'table',cols:['项目','甲套餐','乙套餐'],rows:[['月费','99元','199元'],['人数','5人','10人']]},
  ]) {
    const {d,board} = fixture((find,req) => req==='圈' ?
      [{op:'set',n:find('199元'),value:'150元'}, {op:'ring',n:find('199元')}] :
      [{op:'read',n:find(req)}]);
    page(d,'x',block);
    assert((await board.ask('x','圈')).changed);
    const before=d.state('x').scene;
    for (const [ask,pick,ok] of [
      ['现在屏幕上以套餐的月费写的是多少，只说数字。','99元',false],
      ['乙的月费是多少','99元',false],
      ['刚刚圈出来的数字，读给我','99元',false],
      ['甲的月费是多少','150元',false],
      ['乙的月费是多少','150元',true],
      ['只念刚才圈的这格','150元',true],
      ['这次读甲的月费','99元',true],
      ['另一个套餐的月费呢','99元',true],
      ['另一个套餐的月费呢','150元',false],
      ['乙套餐能用几个人','10人',true],
    ]) {
      board.turn('x');
      const r = await board.ask('x',pick,{ask});
      if(ok) assert.equal(r.result,'原文'+JSON.stringify(pick),ask);
      else { assert.match(r.error,/确认/u,ask); assert.equal(r.result,undefined); }
      assert.equal(d.state('x').scene,before);
    }
  }
});

test('a quantitative note naming the edited metric stays identifiable if the planner omitted it',async()=>{
  const {d,board}=fixture(find=>[{op:'set',n:find('199元'),value:'150元'}]);
  const notes=['月费和人数都翻倍，人均都在二十块左右','同样的人数翻倍','只比较月费和人数'];
  d.page('x',[{op:'scene',title:'套餐'},normalizeOp({op:'put',block:{id:'a',...packages}}),
    ...notes.map((text,i)=>normalizeOp({op:'put',block:{id:'n'+i,t:'sticky',text}}))]);
  const reply=await board.ask('x','改乙套餐的月费');
  assert.match(reply.result,/未自动重算/u);
  assert.deepEqual(d.state('x').scene.blocks.slice(1).map(b=>b.text),['改前 · '+notes[0],...notes.slice(1)]);
});

test('a price repeated on separate named cards follows a full matching comparison, never its old calculation',async()=>{
  const plans={...packages,sides:['甲套餐','乙套餐']};
  for (const grid of [
    plans,
    {t:'table',cols:['套餐','月费','人数'],rows:[['甲套餐','99元','5人'],['乙套餐','199元','10人']]},
    {t:'table',cols:['指标','甲套餐','乙套餐'],rows:[['月费','99元','199元'],['人数','5人','10人']]}
  ]) {
    const {d,board,calls}=fixture(find=>[{op:'set',n:find('199元'),value:'150元'},{op:'ring',n:find('199元')}]);
    const cards={t:'stats',items:[{label:'乙套餐',value:'199',unit:'元／月',note:'10人'},{label:'甲套餐',value:'99',unit:'元/月',note:'5人'}]};
    const note='乙贵一倍、人也多一倍，摊到每人其实一样。';
    d.page('x',[{op:'scene',title:'甲乙套餐'},...[grid,cards,{t:'sticky',text:note}].map((b,i)=>normalizeOp({op:'put',block:{id:'a'+i,...b}}))]);
    const reply=await board.ask('x','改乙套餐的月费，其他不动，圈出新价格');
    const scene=d.state('x').scene;
    assert.equal(calls.length,1);
    assert.match(reply.result,/改前/u);
    assert.deepEqual(scene.blocks[1].items.map(v=>[v.value,v.unit,v.note]),[['150','元／月','10人'],['99','元/月','5人']]);
    assert.equal(scene.blocks[2].text,'改前 · '+note);
    assert.doesNotMatch(board.context('x'),/199/u);
    assert.match(scene.guide.label,/150/u);
    assert(scene.guide.ring);
  }
});

test('matching only a number or an option does not justify changing other cards',async()=>{
  const {d,board}=fixture(find=>[{op:'set',n:find('199元'),value:'150元'}]);
  const cards=(a,b,unit='元/月',label='乙')=>({t:'stats',items:[{label:'甲',value:a,unit},{label,value:b,unit}]});
  const rest=[cards('90','199'),cards('99','199','元/年'),cards('99','199','元/月','丙'),cards('99','199','元','甲'),
    {t:'sticky',text:'人数多一倍'}, {t:'sticky',text:'乙贵一点，按人数选'}];
  d.page('x',[{op:'scene',title:'套餐'},...[packages,...rest].map((b,i)=>normalizeOp({op:'put',block:{id:'a'+i,...b}}))]);
  const before=structuredClone(d.state('x').scene.blocks.slice(1));
  assert((await board.ask('x','改乙套餐月费')).changed);
  assert.deepEqual(d.state('x').scene.blocks.slice(1),before);
});

test('a card that may refer to either of two identical rows has no unique source',async()=>{
  const {d,board}=fixture(find=>[{op:'set',n:find('199元'),value:'150元'}]);
  const plans={...packages,items:[...packages.items,{h:'服务费',cells:['99元','199元']}]};
  const cards={t:'stats',items:[{label:'甲',value:'99',unit:'元'},{label:'乙',value:'199',unit:'元'}]};
  d.page('x',[{op:'scene',title:'套餐'},...[plans,cards].map((b,i)=>normalizeOp({op:'put',block:{id:'a'+i,...b}}))]);
  assert((await board.ask('x','改乙套餐月费')).changed);
  assert.equal(d.state('x').scene.blocks[1].items[1].value,'199');
});

test('successive edits update only the matching live figures, including a later read from the card',async()=>{
  const {d,board}=fixture((find,q)=>q==='读数字卡' ? [{op:'read',n:find('158')}] :
    [{op:'set',n:find(q==='再改'?'150元':'199元'),value:q==='再改'?'158元':'150元'}]);
  const cards={t:'stats',items:[{label:'甲',value:'99',unit:'元'},{label:'乙',value:'199',unit:'元'}]};
  const old={t:'stats',items:[{label:'改前 · 甲',value:'99',unit:'元'},{label:'改前 · 乙',value:'199',unit:'元'}]};
  d.page('x',[{op:'scene',title:'套餐'},...[packages,cards,old].map((b,i)=>normalizeOp({op:'put',block:{id:'a'+i,...b}}))]);
  for(const ask of ['改价','再改']) assert.match((await board.ask('x',ask)).result,/已同步/u);
  const scene=d.state('x').scene;
  assert.equal(scene.blocks[0].items[0].cells[1],'158元');
  assert.deepEqual(scene.blocks.slice(1).map(b=>b.items[1].value),['158','199']);
  assert.match((await board.ask('x','读数字卡')).result,/乙.*158/u);
});

test('a ratio about both measures needs exactly one two-measure comparison',async()=>{
  for(const other of [[],[{...packages,id:'b'}]]){
    const {d,board}=fixture(find=>[{op:'set',n:find('199元'),value:'150元'}]);
    const text='两项都翻倍，按人数选';
    const blocks=[{...packages,id:'a'},...other,{id:'n',t:'sticky',text}];
    d.page('x',[{op:'scene',title:'套餐'},...blocks.map(block=>normalizeOp({op:'put',block}))]);
    assert((await board.ask('x','改乙套餐月费')).changed);
    assert.equal(d.state('x').scene.blocks.at(-1).text,other.length ? text : '改前 · '+text);
  }
});

test('the pin is identified by a temporary handle, never by raw image geometry', async () => {
  const input=[];
  const eye={find:async()=>({bytes:Buffer.from('fixture'),type:'image/jpeg'}),see:async({said})=>[{h:said,q:said,box:[131,415,256,658]}]};
  const complete=async function*({messages}) {
    const data=JSON.parse(messages[1].content);
    input.push(data);
    yield JSON.stringify({ops:data.guide ? [{op:'read',n:data.guide.n}] :
      [{op:'point',n:data.pages[0].find(r=>r[2]==='熊猫')[0],part:'左耳'}]});
  };
  const {d,board}=fixture(null,{eye,complete});
  page(d,'photo',{t:'photo',query:'panda',caption:'熊猫'});
  assert((await board.ask('photo','指左耳')).changed);
  board.turn('photo');
  assert.equal((await board.ask('photo','刚才指的部位')).result,'原文"左耳"');
  assert.equal(input[1].guide.ring,false);
  assert.doesNotMatch(JSON.stringify(input[1]),/131|415|256|658|fixture|image\/jpeg/u);
});

test('the reference is discarded if an edit no longer points, or the revision changed',async()=>{
  const calls=[];
  const complete=async function*({messages}) {
    const data=JSON.parse(messages[1].content);
    calls.push(data);
    const find=text=>data.pages[0].find(row=>row[2]===text)[0];
    yield JSON.stringify({ops:data.request==='指'? [{op:'point',n:find('99元')}] :
      data.request==='改'?[{op:'set',n:find('99元'),value:'80元'}]:[{op:'read',n:data.pages[0][0][0]}]});
  };
  const {d,board}=fixture(null,{complete});
  page(d,'x',packages);
  assert((await board.ask('x','指')).changed);
  board.turn('x');
  const scene=d.state('x').scene;
  scene.guide.rev--;
  await board.ask('x','标题');
  assert.equal(calls.at(-1).guide,undefined);
  board.turn('x');
  assert((await board.ask('x','指')).changed);
  board.turn('x');
  assert((await board.ask('x','改')).changed);
  assert.equal(calls.at(-1).guide.ring,false);
  board.turn('x');
  await board.ask('x','标题');
  assert.equal(calls.at(-1).guide,undefined);
});

test('an unquoted replacement fragment keeps both sides of an existing caption, a literal rename stays literal', async()=>{
  const diagram={id:'basin',t:'draw',h:'春季河流剖面和水位',items:[{k:'line',p:[1,3,7,10]}]};
  for (const [ask,value,expected] of [
    ['把合流泡面改为合流切面','合流切面','春季河流切面和水位'],
    ['把合流泡面改为合流切面','河流切面','春季河流切面和水位'],
    ['把合流泡面改为合流切面','春季河流切面和水位','春季河流切面和水位'],
    ['把合流泡面换成“合流切面”','合流切面','合流切面'],
    ['合流泡面这张图整个标题改成河道','河道','河道'],
  ]) {
    const {board,d}=fixture(()=>[{op:'set',n:2,value}]);
    page(d,'x',diagram,'地理');
    const r=await board.ask('x','替换标题文字',{ask});
    assert.equal(d.scene('x').blocks[0].h,expected);
    assert(r.result.includes(expected));
  }
});
