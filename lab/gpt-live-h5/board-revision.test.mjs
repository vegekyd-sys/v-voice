import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBoardDirector} from './board-director.mjs';
import {BOARD_BLOCK_TYPES, normalizeOp, normalizeScene} from './board-scene.mjs';

const drawing = {id:'plot', t:'draw', h:'潮汐', q:'一起来看',
  items:[{id:'water',k:'arrow',h:'水流',p:[10,25,90,25],tone:'sky',q:'退潮'},
    {id:'coast',k:'line',p:[10,48,90,48],dash:true}]};
const sticky = {id:'aside', t:'sticky', text:'下次满潮前观察'};
const grid = {id:'samples', t:'table', h:'行程', cols:['队伍','里程（千米）'], rows:[['甲','13'],['乙','21'],['丙','15']]};
const bars = {t:'bars', h:'里程', unit:'千米', items:grid.rows.map(([label,n])=>({label,value:Number(n)}))};
const put = block=>normalizeOp({op:'put',block});
const undo = {op:'undo'};
const patch = {op:'patch', n:2, part:'water', value:{p:[90,25,10,25]}};
function call(blocks = [drawing,sticky]) {
  const calls = [], audit = [], notices = [];
  let decide;
  const complete = async function*({messages,signal}) {
    const data = JSON.parse(messages[1].content);
    calls.push(data);
    const result = await decide(data,{signal,correction:messages.length>2});
    yield typeof result === 'string' ? result : JSON.stringify(Array.isArray(result) ? {ops:result} : result);
  };
  const d=createBoardDirector({stream:{canvas:true},followUps:true,complete,record:e=>{
    if (e.type === 'board.reply') audit.push(e);
  }});
  const board=d.dialogue, scene=()=>d.scene('a');
  const open=(bs,id='a')=>d.page(id,[{op:'scene',title:'观察记录'},...bs.map(put)]);
  open(blocks);
  board.watch('a',()=>notices.push(scene()));
  async function ask(answer, text='按要求修改', id='a', options={}) {
    decide=typeof answer==='function' ? answer : ()=>answer;
    board.turn(id);
    return board.ask(id,text,{ask:text,...options});
  }
  return {d,board,open,scene,ask,calls,audit,notices};
}

test('one board writer sees bounded drawings, reverses an arrow and directs the new one in one commit',async()=>{
  const {ask,scene,calls,audit,notices,board}=call();
  const before=scene();
  assert.equal(calls.length,0);
  const answer=await ask([{...patch,focus:'ring',target:'water'}],'把箭头反过来，圈一下改后的箭头');
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].paper[0].items[0].p,[10,25,90,25]);
  assert.doesNotMatch(JSON.stringify(calls),/一起来看|退潮/u);
  assert.match(answer.result,/已圈出"水流".*朝右.*朝左/u);
  assert.equal(notices.length,1);
  assert.equal(notices[0],scene());
  assert.equal(notices[0].rev,before.rev+1);
  assert.equal(audit[0].mode,'patch');
  assert.doesNotMatch(JSON.stringify(audit),/水流|潮汐|退潮/u);
  const expected=structuredClone(before.blocks);
  expected[0].items[0].p=[90,25,10,25];
  const rendered=normalizeScene(scene());
  assert.deepEqual(rendered.blocks,expected);
  assert.deepEqual(rendered.guide,{id:'plot/water',ring:true,rev:scene().rev});
  assert.match(board.context('a'),/水流/u);
  assert.doesNotMatch(board.context('a'),/paper|退潮|90,25/u);
  const answer2=await ask(data=>[{op:'read',n:data.guide.n}],'这个箭头现在朝哪边');
  assert.match(answer2.result,/朝左/u);
  assert.equal(notices.length,1);
  assert.equal(calls.length,2);
});

test('a changed unlabeled dashed shape remains addressable by the next utterance',async()=>{
  const {ask,scene}=call();
  const r=await ask([{op:'patch',n:2,part:'coast',value:{dash:false}}, {op:'point',n:4}]);
  assert.match(r.result,/已指向"线段"/u);
  assert.equal(scene().guide.id,'plot/coast');
  assert.equal(scene().blocks[0].items[1].dash,undefined);
  assert.match((await ask(data=>[{op:'read',n:data.guide.n}])).result,/线段/u);
});

test('replacing a table with a chart preserves data, relatives and the surrounding page',async()=>{
  const {ask,d,scene,audit,notices,board}=call([grid,sticky]);
  const original=scene();
  const answer=await ask({op:'redraw',n:2,blocks:[bars],focus:'ring',target:'乙'},'把表改成柱状图，圈出最大的一项');
  assert.match(answer.result,/已圈出"乙".*柱状图.*千米.*13.*21.*15/u);
  assert.equal(audit[0].mode,'block');
  assert.equal(d.canvas('a').zones.length,1);
  assert.equal(scene().serial,original.serial);
  assert.equal(scene().blocks[0].id,'samples');
  assert.deepEqual(scene().blocks[1],original.blocks[1]);
  assert.deepEqual(normalizeScene(scene()).blocks,scene().blocks);
  assert.equal(normalizeScene(scene()).guide.id,'samples/b2');
  assert.match(board.context('a'),/bars/u);
  assert.doesNotMatch(board.context('a'),/table/u);
  assert.match((await ask(({pages})=>[{op:'read',n:pages[0].find(v=>v[2]===21)[0]}])).result,/21/u);
  await ask([{op:'point',n:2}]);
  const last=scene().rev;
  assert.match((await ask(undo)).result,/已撤销.*表格/u);
  assert.deepEqual(scene().blocks,original.blocks);
  assert.equal(scene().rev,last+1);
  assert.equal(scene().guide,undefined);
  assert.equal(notices.length,3);
  assert((await ask(undo)).error);
  assert.equal(notices.length,3);
});

test('a whole page can keep a protected photo and compose a new graph next to it',async()=>{
  const photo={id:'bird',t:'photo',query:'候鸟',caption:'春季'};
  const {ask,scene,calls,audit}=call([photo,drawing,sticky]);
  const original=scene();
  const flow={t:'flow',nodes:[{id:'a',label:'开始观察'},{id:'b',label:'看水流'},{id:'c',label:'记下结果'}],
    edges:[['a','b'],['b','c','然后']]};
  const r=await ask({op:'redraw',n:1,title:'新的记录',blocks:[flow,{keep:2}],focus:'point',target:'b'});
  assert.equal(calls[0].paper[0].reference,true);
  assert(!calls[0].paper[0].query);
  assert.match(r.result,/已指向"看水流".*新的记录/u);
  assert.equal(audit[0].mode,'page');
  assert.equal(scene().blocks.length,2);
  assert.deepEqual(scene().blocks[1],original.blocks[0]);
  assert.deepEqual(scene().blocks[0].edges,[['a','b',''],['b','c','然后']]);
  assert.equal(normalizeScene(scene()).guide.id,scene().blocks[0].id+'/b');
  await ask(undo);
  assert.equal(scene().title,original.title);
  assert.deepEqual(scene().blocks,original.blocks);
});

test('edits compose, undo is page- and call-scoped and a read or pointer does not consume it',async()=>{
  const {ask,d,board,open,scene}=call();
  const initial=scene();
  await ask([{op:'set',n:1,value:'第一站'}]);
  const once=scene();
  await ask([patch]);
  const twice=scene();
  open([drawing,sticky],'b');
  assert((await ask(undo,'撤销','b')).error);
  assert.equal(d.scene('b').title,'观察记录');
  open([drawing]);
  const newer=scene();
  await ask([{op:'set',n:1,value:'第二站'}]);
  const current=scene();
  board.visible('a',twice.serial,current.rev);
  await ask(undo);
  assert.equal(scene().serial,once.serial);
  assert.deepEqual(scene().blocks,once.blocks);
  assert.equal(scene().title,'第一站');
  await ask([{op:'ring',n:3}]);
  await ask(undo);
  assert.equal(scene().title,initial.title);
  assert.equal(scene().guide,undefined);
  assert((await ask(undo)).error);
  board.visible('a',newer.serial,scene().rev);
  assert.match((await ask(undo)).result,/观察记录/u);
  assert.equal(scene().serial,newer.serial);
  assert.equal(scene().title,newer.title);
});

test('a handoff retains undo, a new call after hangup cannot recover drawings, history is bounded',async()=>{
  const {ask,d,open}=call();
  for (let i=0;i<10;i++) assert((await ask([{op:'set',n:1,value:'页标题'+i}])).changed);
  assert(d.adopt('b','a'));
  for (let i=0;i<8;i++) assert((await ask(undo,'撤销','b')).changed);
  assert.equal(d.scene('b').title,'页标题1');
  assert((await ask(undo,'撤销','b')).error);
  await ask([{op:'set',n:1,value:'临时'}],'改标题','b');
  d.forget('b');
  open([drawing],'b');
  assert((await ask(undo,'撤销','b')).error);
});

test('a late draft cannot write after browsing, barge-in, ownership change or a later revision',async()=>{
  for (const stop of ['browse','turn','adopt','redrawn','expired']) {
    const {board,ask,open,d,scene,notices}=call();
    open([drawing]);
    const before=scene();
    let release, current=true;
    const wait=new Promise(r=>{release=r;});
    const planning=ask(async()=>{await wait;return [patch];},'改方向','a',{current:()=>current});
    if (stop==='browse') board.visible('a',1,before.rev);
    if (stop==='turn') board.turn('a');
    if (stop==='adopt') d.adopt('b','a');
    if (stop==='redrawn') open([sticky]);
    if (stop==='expired') current=false;
    const count=notices.length;
    release();
    const r=await planning;
    assert(!r.changed && (r.error || r.cancelled),stop);
    assert.equal(notices.length,count);
    assert.deepEqual(before.blocks[0].items[0].p,[10,25,90,25]);
    assert((await ask(undo,'撤销',stop==='adopt'?'b':'a')).error,stop);
  }
});

test('a lossless formatting request rejects a draft that changes measurements, reassigns owners or loses a unit',async()=>{
  const tables = [
    {...grid,rows:[['甲','21'],['乙','13'],['丙','15']]},
    {...bars,items:bars.items.slice(0,2)}, {...bars,unit:'米'},
    {...bars,items:[...bars.items,{label:'丁',value:712}]},
    {...bars,items:bars.items.map((it,i)=>({...it,value:[15,21,13][i]}))},
  ];
  for (const wrong of tables) {
    const {scene,ask,notices,audit}=call([grid]);
    const before=scene();
    assert((await ask([{op:'redraw',n:2,blocks:[wrong],preserveData:true}])).error,JSON.stringify(wrong));
    assert.equal(scene(),before);
    assert.equal(notices.length,0);
    assert(['grid-values','lost-facts'].includes(audit[0].rule));
  }
});

test('the drafter can transpose a grid or split it across charts with original values',async()=>{
  const vs={id:'f',t:'versus',h:'两条路',sides:['东','西'],items:[
    {h:'距离',cells:['12千米','6千米']},{h:'费用',cells:['16元','8元']}]};
  const {ask,scene}=call([vs,sticky]);
  const r=await ask({op:'redraw',n:2,blocks:[{t:'table',cols:['路线','距离','费用'],rows:[['西','6千米','8元'],['东','12千米','16元']]}],focus:'point',target:'12千米'});
  assert.match(r.result,/12千米/u);
  assert.deepEqual(normalizeScene(scene()).guide.cell,[1,1]);
  const chart=(h,unit,x,y)=>({t:'bars',h,unit,items:[{label:'东',value:x},{label:'西',value:y}]});
  const split=await ask({op:'redraw',n:2,blocks:[chart('距离','千米',12,6),chart('费用','元',16,8)]});
  assert.match(split.result,/柱状图.*柱状图/u);
  assert.deepEqual(scene().blocks.map(b=>b.t),['bars','bars','sticky']);
  assert.equal(new Set(scene().blocks.map(b=>b.id)).size,3);
  assert.deepEqual(normalizeScene(scene()).blocks,scene().blocks);
});

test('a bad pointer can be repaired privately once without leaking the first draft to a subscriber',async()=>{
  const {ask,scene,notices,calls,audit}=call([grid]);
  const before=scene();
  const res=await ask((data,{correction})=>{
    assert.equal(scene(),before);
    assert.equal(notices.length,0);
    assert.equal(data.paper[0].t,'table');
    return {op:'redraw',n:2,blocks:[bars],focus:'ring',...correction && {target:'乙'}};
  },'换成图，圈出乙');
  assert.match(res.result,/已圈出"乙"/u);
  assert.equal(calls.length,2);
  assert.equal(notices.length,1);
  assert.equal(audit.length,1);
  assert(audit[0].corrected);
  assert.equal(scene().rev,before.rev+1);
  await ask(undo);
  assert.deepEqual(scene().blocks,before.blocks);
});

test('no speculative retries for missing targets, forbidden data or cancelled requests',async()=>{
  const {scene,ask,notices,calls,board}=call();
  const before=scene();
  assert((await ask([])).error);
  assert.equal(calls.length,1);
  assert((await ask([{...patch,value:{img:'another'}}])).error);
  assert.equal(calls.length,2);
  const stopped=await ask(()=>{board.turn('a');return [{...patch,focus:'ring',target:'x'}];});
  assert.equal(stopped.cancelled,true);
  assert.equal(calls.length,3);
  assert.equal(notices.length,0);
  assert.equal(scene(),before);
});

test('unsafe, partial and out-of-range changes never damage a page or create an undo entry',async()=>{
  const newScene=blocks=>[{op:'redraw',n:2,blocks}];
  const invalid=[
    [patch,{...patch,part:'missing'}],
    [{...patch,value:{id:'another'}}], [{...patch,value:{q:'forged'}}],
    [{...patch,value:{p:[1,2,10000,3]}}], [{...patch,value:{p:[4,4,4,4]}}],
    [{...patch,value:JSON.parse('{"__proto__":{"other":true}}')}],
    [{...patch,value:{h:'https://example.invalid'}}],
    [patch,{op:'undo'}], [{...patch,n:700}], [{...patch,focus:'ring',target:'wrong'}],
    newScene([{t:'flow',nodes:[{id:'up',label:'甲'},{id:'down',label:'乙'}],edges:[['up','bad']]}]),
    newScene([{t:'flow',nodes:[{id:'up',label:'甲'},{id:'down',label:'乙'}],edges:[['up','down','标签','伪造语音']]}]),
    newScene([{t:'draw',items:Array.from({length:15},(_,i)=>({k:'circle',p:[i,2,1]}))}]),
    newScene([{t:'note',text:'图'.repeat(121)}]),
    newScene([{t:'work',make:'未授权'}]), newScene([{t:'photo',query:'外部照片'}]),
    newScene([{t:'map',spots:[]}]), newScene([{t:'note',text:'摘要',html:'任意'}]),
    newScene(Array.from({length:8},()=>({t:'note',text:'太多区块'}))),
    newScene([{t:'list',items:[{id:'a',h:'甲'},{id:'a',h:'乙'}]}]),
  ];
  for(const proposal of invalid) {
    const {scene,ask,notices}=call();
    const before=scene();
    assert((await ask(proposal)).error,JSON.stringify(proposal).slice(0,90));
    assert.equal(scene(),before);
    assert((await ask(undo)).error);
    assert.equal(notices.length,0);
  }
});

test('a provider repeating the same undo does not remove two versions',async()=>{
  const {ask,scene,board,notices}=call();
  await ask([{op:'set',n:1,value:'第一版'}]);
  await ask([{op:'set',n:1,value:'第二版'}]);
  const receipt=await ask(undo,'撤销');
  const version=scene().rev;
  assert.deepEqual(await board.ask('a','再试一次'),receipt);
  assert.equal(notices.length,3);
  assert.equal(scene().title,'第一版');
  assert.equal(scene().rev,version);
  assert((await ask(undo,'再往前撤销一次')).changed);
  assert.equal(scene().title,'观察记录');
});

test('a single proposal can edit captions and numeric shape fields without exposing a separate voice tool', async()=>{
  const tiles={id:'fractions',t:'tiles',h:'分数',items:[{id:'a',n:12,per:4,lit:4,h:'三分之一'}]};
  const {ask,scene,calls,notices}=call([tiles]);
  const result=await ask([{op:'patch',n:2,part:'a',value:{lit:6}},{op:'set',n:3,value:'二分之一'}],
    '涂六个小格，下面的字一起改好');
  assert.match(result.result,/三分之一.*涂色4格.*二分之一.*涂色6格/u);
  assert.equal(result.result.match(/改为/gu).length,1);
  assert.doesNotMatch(result.result,/三分之一[^，]+，涂色6格/u);
  assert.equal(notices.length,1);
  assert.equal(calls.length,1);
  assert.deepEqual(normalizeScene(scene()).blocks[0].items[0],{id:'a',n:12,per:4,lit:6,h:'二分之一'});
});

test('a correction combined with a change of representation keeps its owner, unit and live pointer',async()=>{
  const fees={id:'fees',t:'bars',h:'运费',unit:'元',items:[{label:'书',value:13},{label:'水杯',value:18},{label:'帽子',value:12}]};
  const bill=(cost)=>({op:'redraw',n:2,blocks:[{t:'table',cols:['物品','运费（元）'],
    rows:[['水杯',String(cost)],['帽子','12'],['书','13']]}],focus:'ring',target:cost});
  for (const [said,n] of [['20',20],['二十',20],['一百二十九',129],['一百零二',102],['两百一十',210],['十八点五',18.5]]) {
    const {scene,ask,calls,notices,board}=call([fees,sticky]);
    const result=await ask(bill(n),'把水杯的运费改成'+said+'元，再换成表格，圈出新运费。');
    assert.equal(result.changed,true,said);
    assert.equal(calls.length,1);
    assert.equal(notices.length,1);
    assert.deepEqual(scene().guide.cell,[0,1]);
    assert.deepEqual(scene().blocks[0].rows,bill(n).blocks[0].rows);
    assert(board.context('a').includes(String(n)));
    assert.equal(scene().blocks[1].text,sticky.text);
    assert((await ask(undo,'撤销')).changed);
    assert.equal(scene().blocks[0].items[1].value,18);
  }
});

test('incidental counts and assistant paraphrases cannot change values under a data-preserving conversion',async()=>{
  for(const [text,n] of [['甲的里程换成12张图',1],['甲的里程改成三张图',3],['乙的里程改成七千米',7],
    ['甲的里程改成一百二',102],['甲和乙的里程改成66',66],['甲的里程呢？',9]]) {
    const {scene,ask,notices}=call([grid]);
    const before=scene();
    const change=structuredClone(bars);
    change.items[0].value=n;
    const result=await ask({op:'redraw',n:2,blocks:[change],preserveData:true},'甲的里程改成'+n+'千米，换成柱状图','a',{ask:text});
    assert(result.error,text);
    assert.equal(scene(),before);
    assert.equal(notices.length,0);
  }
});

test('the voice gets the updated flow direction and drawing details without the old cue or raw coordinates',async()=>{
  const path={id:'pipe',t:'flow',h:'输水管',nodes:[{id:'a',label:'上池'},{id:'b',label:'下池'}],
    edges:[['a','b','放水','现在我们看这里']]};
  const {scene,ask,calls,board}=call([path,drawing]);
  assert.match(board.context('a'),/上池—放水→下池/u);
  const result=await ask([{op:'patch',n:2,value:{edges:[['b','a','抽水']]}}],'把水管反过来，写上抽水');
  assert.equal(result.changed,true);
  assert.deepEqual(calls[0].paper[0].edges,[['a','b','放水']]);
  assert.doesNotMatch(JSON.stringify(calls),/现在我们看这里/u);
  for (const text of [board.context('a'),result.result]) {
    assert.match(text,/下池—抽水→上池/u);
    assert.doesNotMatch(text,/上池—放水|现在我们看这里|10,25,90/u);
  }
  assert.match(board.context('a'),/蓝色箭头朝右/u);
  assert.deepEqual(scene().blocks[1],put(drawing).block);
});

test('equal amounts stay associated with both original categories after reordering',async()=>{
  const {scene,ask,notices}=call([{...grid,rows:[['甲','13'],['乙','13'],['丙','15']]}]);
  const same=[{label:'丙',value:15},{label:'甲',value:13},{label:'乙',value:13}];
  const draft=items=>({op:'redraw',n:2,blocks:[{...bars,items}],preserveData:true});
  assert((await ask(draft(same.slice(0,2)),'换种画法')).error);
  assert.equal(notices.length,0);
  assert((await ask(draft(same),'换种画法')).changed);
  assert.deepEqual(scene().blocks[0].items.map(i=>i.label),['丙','甲','乙']);
});

test('a writer invited to rename may repair a repeated caption once, without moving to another title', async()=>{
  for (const answer of [{op:'set',n:2,value:'小船往哪漂'},{op:'set',n:1,value:'改错了'},{op:'set',n:2,value:drawing.h}]) {
    const {scene,ask,notices,calls}=call();
    const before=scene();
    const result=await ask((_,{correction})=>[correction?answer:{op:'set',n:2,value:drawing.h}],
      '你自己取个小朋友听得懂的名字吧');
    assert.equal(calls.length,2);
    if (answer.value==='小船往哪漂') {
      assert(result.changed);
      assert.equal(notices.length,1);
      assert.equal(scene().blocks[0].h,answer.value);
    } else {
      assert(result.error);
      assert.equal(notices.length,0);
      assert.equal(scene(),before);
    }
  }
  const {scene,ask,calls}=call();
  const current=scene();
  assert((await ask([{op:'set',n:2,value:'潮汐'}],'把这个小标题改为潮汐')).error);
  assert.equal(scene(),current);
  assert.equal(calls.length,1);
});

test('an opening diagram and the requested table of identical measurements leave one editable copy', async()=>{
  async function render(blocks,ask='用一张表格展示里程，只要队伍和里程两列',enabled=true){
    const d = createBoardDirector({stream:{canvas:true,refine:op=>op},followUps:enabled,complete:async function*(){
      yield JSON.stringify({op:'scene',title:'旅行'})+'\n';
      for(const block of blocks)yield JSON.stringify({op:'put',block})+'\n';
    }});
    await d.run({owner:'a',trigger:'assistant_end',turns:[{role:'user',text:ask},{role:'assistant',text:'这三队的里程分别是甲走了十三千米，乙走了二十一千米，丙走了十五千米。'}]});
    return d.scene('a').blocks.map(b=>b.t);
  }
  const chart={...bars,id:'chart',h:'里程（千米）'};
  assert.deepEqual(await render([chart,grid]),['table']);
  assert.deepEqual(await render([grid,chart]),['table']);
  const rev={...grid,rows:[...grid.rows].reverse().map(([k,v])=>[k,v+' 千米']),cols:['队名','里程']};
  assert.deepEqual(await render([chart,rev]),['table']);
  const both=['bars','table'];
  assert.deepEqual(await render([chart,grid],'画一张表格和配套的柱状图'),both);
  assert.deepEqual(await render([chart,grid],'给两个视角'),both);
  assert.deepEqual(await render([chart,grid],undefined,false),both);
  assert.deepEqual(await render([{...chart,unit:'米'},grid]),both);
  assert.deepEqual(await render([{...chart,h:'去年'},grid]),both);
  assert.deepEqual(await render([{...chart,items:bars.items.map((it,i)=>({...it,value:[15,13,21][i]}))},grid]),both);
});

test('a speculative sketch cannot race a real rename or create an unacknowledged edit',async()=>{
  const d=createBoardDirector({stream:{canvas:true,refine:op=>op},followUps:true,
    complete:async function*({messages}){
      if(JSON.parse(messages[1].content).pages)yield JSON.stringify({ops:[{op:'set',n:1,value:'新讲解'}]});
      else yield JSON.stringify({op:'title',title:'新讲解'})+'\n';
    }});
  d.page('a',[{op:'scene',title:'原讲解'},put(drawing)]);
  const ask='给这个讲解页改个大标题，叫新讲解';
  await d.run({owner:'a',trigger:'user',turns:[{role:'user',text:ask}]});
  assert.equal(d.scene('a').title,'原讲解');
  assert((await d.dialogue.ask('a',ask,{ask})).changed);
  assert.equal(d.scene('a').title,'新讲解');
});
test('multiple figures have ordered titles separate from the page title, notes and child labels',async()=>{
  const {calls,scene,ask}=call([sticky,drawing,{...drawing,id:'plot2',h:'季风'}]);
  const result=await ask(({pages})=>[{op:'set',n:pages[0].find(row=>row[1].startsWith('第2张图'))[0],value:'夏天的风'}],'把第二张图的小标题改成夏天的风');
  assert(result.changed);
  assert.equal(calls.length,1);
  assert.equal(scene().title,'观察记录');
  assert.equal(scene().blocks[1].h,'潮汐');
  assert.equal(scene().blocks[2].h,'夏天的风');
});

test('a streamed in-place revision reaches the voice once per screen update and has one undo for the full utterance', async()=>{
  const requests=[],updates=[];
  const d=createBoardDirector({stream:{canvas:true,refine:op=>op},followUps:true,
    complete:async function*({messages}){
      const input=JSON.parse(messages[1].content);
      requests.push(input);
      if(input.pages){yield JSON.stringify({ops:[undo]});return;}
      if(input.trigger==='user'){yield '{"op":"none"}\n';return;}
      yield '{"op":"title","title":"晨间记录"}\n';
      yield '{"op":"title","title":"早场统计"}\n';
    }});
  d.page('a',[{op:'scene',title:'行程记录'},put(grid)]);
  const board=d.dialogue,before=d.scene('a');
  board.watch('a',()=>updates.push(board.context('a',{currentOnly:true})));
  const turn={role:'user',text:'请把讲解页最上面的大标题改成早场统计，表格不要动。'};
  await d.run({owner:'a',trigger:'user',turns:[turn]});
  await d.run({owner:'a',trigger:'assistant_progress',turns:[turn,{role:'assistant',text:'标题就写早场统计，下面那张表我不动。'}]});
  assert.equal(requests.length,2,'no extra completion to generate the notice');
  assert.equal(d.scene('a').title,'早场统计');
  assert.deepEqual(d.scene('a').blocks,before.blocks);
  assert.match(updates.at(-1),/本页修改结果.*早场统计/u);
  assert.doesNotMatch(updates.at(-1),/晨间记录/u);
  assert.match(board.context('a'),/本页修改结果.*早场统计/u);
  board.turn('a');
  assert((await board.ask('a','撤销上一处修改')).changed);
  assert.equal(d.scene('a').title,before.title);
  assert.deepEqual(d.scene('a').blocks,before.blocks);
  assert.doesNotMatch(board.context('a'),/本页修改结果/u);
  board.turn('a');
  assert((await board.ask('a','再撤销')).error);
});

test('ordinary illustration of a new lesson is not an undoable edit of the old page',async()=>{
  const d=createBoardDirector({stream:{canvas:true,refine:op=>op},followUps:true,
    complete:async function*({messages}){
      const input=JSON.parse(messages[1].content);
      if(input.pages){yield JSON.stringify({ops:[undo]});return;}
      if(input.trigger==='user'){yield '{"op":"none"}\n';return;}
      yield '{"op":"scene","title":"换个话题"}\n';
      yield JSON.stringify(put(sticky))+'\n';
    }});
  d.page('a',[{op:'scene',title:'行程记录'},put(grid)]);
  const turn={role:'user',text:'另开一页，讲讲看潮水的注意事项吧。'};
  await d.run({owner:'a',trigger:'user',turns:[turn]});
  await d.run({owner:'a',trigger:'assistant_end',turns:[turn,{role:'assistant',text:'这次看潮水时，记得在下一次满潮之前到达观察点，注意安全。'}]});
  assert.equal(d.scene('a').title,'换个话题');
  assert.doesNotMatch(d.dialogue.context('a'),/本页修改结果/u);
  assert((await d.dialogue.ask('a','撤销')).error);
});

const referencePhoto={id:'flower',t:'photo',query:'山茶近照',caption:'花期'};
const imageList={id:'stages',t:'list',h:'成长记录',
  items:[{id:'bud',h:'花苞',img:'山茶花苞'},{id:'bloom',h:'盛开',img:'山茶盛开'}]};
const stages={t:'steps',h:'观察顺序',items:[{h:'花苞'},{h:'盛开'},{h:'结果'}]};

test('the same page can become a single checklist, shed media and pins, answer a follow-up and undo',async()=>{
  for(const current of [1,2,null]){
    const {d,ask,scene,calls,audit,board}=call([]);
    let version=1;
    d.shelf={photoVersion:()=>version,photoShown:()=>true};
    const blocks=[referencePhoto,imageList,sticky];
    d.page('a',[{op:'scene',title:'观察记录'},...blocks.map(put),
      ...['山茶近照','山茶盛开'].map(img=>normalizeOp({op:'pin',img,items:[{box:[10,20,50,100],h:'花心',q:'中心'}]}))]);
    const original=scene();
    assert.equal(original.pins.length,2);
    const mark=await ask(data=>[{op:'ring',n:data.pages[0].find(row=>row[2]==='盛开')[0]}],'把盛开圈出来');
    assert.equal(mark.visualOnly,true);
    assert.equal(scene().guide.ring,true);
    const r=await ask({op:'redraw',n:1,blocks:[stages]},'把整张图换成一个分步骤的清单');
    assert.equal(r.visualOnly,true);
    assert.equal(calls.length,2);
    assert.equal(calls[1].paper[0].reference,true);
    assert.equal(calls[1].paper[1].hasMedia,true);
    assert.doesNotMatch(JSON.stringify(calls[1].paper),/山茶|query|box/u);
    assert.match(calls[1].paper[1].items[0].img,/^@[1-9]\d*$/u);
    assert.equal(audit.at(-1).mode,'page');
    assert.equal(audit.at(-1).visualOnly,true);
    assert.deepEqual(scene().blocks.map(b=>b.t),['steps']);
    assert(!scene().guide && !scene().pins?.length);
    assert.doesNotMatch(board.context('a'),/山茶|花心/u);
    const read=await ask(data=>[{op:'read',n:data.pages[0].find(row=>row[2]==='结果')[0]}],'第三步是什么？');
    assert.match(read.result,/结果/u);
    assert(!read.visualOnly);
    version=current;
    const back=await ask(undo,'撤销');
    assert.equal(back.visualOnly,true);
    assert.deepEqual(scene().blocks,original.blocks);
    assert.deepEqual(scene().pins??[],current===1?original.pins:[]);
    assert(!scene().guide);
  }
});

test('a media-backed block can be revised, detached or replaced without granting access to source assets',async()=>{
  const {ask,scene,calls}=call([imageList,referencePhoto,sticky]);
  const original=scene();
  const r=await ask([{op:'patch',n:2,part:'bud',value:{h:'含苞待放'}}],'改一下第一项');
  assert.equal(r.visualOnly,true);
  assert.equal(scene().blocks[0].items[0].img,'山茶花苞');
  assert.equal(scene().blocks[0].items[0].h,'含苞待放');
  assert.deepEqual(scene().blocks.slice(1),original.blocks.slice(1));
  const before=scene();
  for(const value of [{img:'新图'},{query:'新图'},{url:'https://example.invalid'},{asset:'a9'}]){
    const fail=await ask([{op:'patch',n:2,part:'bud',value}]);
    assert(fail.error && !fail.visualOnly);
    assert.equal(scene(),before);
  }
  const replaced=await ask(data=>({op:'redraw',n:data.paper[1].n,blocks:[stages],focus:'point',target:'盛开'}),'把配图替换成清单，然后指一下盛开');
  assert.equal(replaced.visualOnly,true);
  assert.equal(scene().blocks[1].t,'steps');
  assert.equal(scene().blocks[1].id,'flower');
  assert.equal(scene().guide.id,'flower/'+scene().blocks[1].items[1].id);
  assert.deepEqual(scene().blocks[0],before.blocks[0]);
  assert.deepEqual(scene().blocks[2],before.blocks[2]);
  assert.equal(calls.length,6);
});

test('map, place and work views can be replaced or retained on the page with no live source fields in a draft',async()=>{
  const spot={id:'garden',h:'植物园',lat:22.19,lng:114.15};
  const refs=[{id:'map',t:'map',spots:[spot]},{id:'places',t:'places',items:[spot]},{id:'work',t:'work',asset:'a17',caption:'园区入口'}];
  const {ask,scene}=call([...refs,sticky]);
  const before=scene();
  assert.equal(before.blocks.length,4);
  const r=await ask(({paper})=>{
    assert(paper.slice(0,3).every(b=>b.reference));
    assert.doesNotMatch(JSON.stringify(paper),/22\.19|114\.15|a17|asset|spots/u);
    return {op:'redraw',n:1,blocks:[{keep:paper[2].n},{t:'note',text:'从植物园开始'}]};
  },'只留入口图片，其他改成一句行程提示');
  assert.equal(r.visualOnly,true);
  assert.deepEqual(scene().blocks[0],before.blocks[2]);
  assert.equal(scene().blocks.length,2);
  assert((await ask(undo)).changed);
  assert.deepEqual(scene().blocks,before.blocks);
});

test('quiet visual edits never replace explicit speech, a direct reading, a combined question or a failure',async()=>{
  for(const [words,proposal,silent] of [
    ['圈一下箭头',[{op:'ring',n:3}],true],
    ['改成“为什么涨潮”',[{op:'set',n:1,value:'为什么涨潮'}],true],
    ['把箭头反过来，不用再讲了',{ops:[patch],speak:true},true],
    ['把箭头反过来，解释下原因',[patch],false],
    ['圈一下箭头，再说说为什么',[{op:'ring',n:3}],false],
    ['改完说一声',[patch],false],
    ['改完也帮我分析一下',{ops:[patch],speak:true},false],
    ['换个版式，顺便评论一下',{op:'redraw',n:1,blocks:[stages],speak:true},false],
    ['翻回去，再念第一项',[{op:'open',n:1},{op:'read',n:3}],false],
  ]){
    const {ask}=call();
    const result=await ask(proposal,words);
    assert.equal(result.changed,true,words);
    assert.equal(Boolean(result.visualOnly),silent,words);
  }
  const {ask}=call();
  assert((await ask([patch])).visualOnly);
  const back=await ask({ops:[undo],speak:true},'撤销并解释');
  assert.equal(back.changed,true);
  assert(!back.visualOnly);
  assert(!(await ask(undo)).visualOnly);
  assert(!(await ask({newLesson:true},'讲个新主题')).visualOnly);
});

test('a single new rendition may keep the page title, but must not leave the old figures underneath',async()=>{
  const {ask,scene,notices,calls}=call([imageList,referencePhoto,sticky]);
  const before=scene();
  const r=await ask((data,{correction})=>{
    assert.equal(scene(),before);
    return {op:'redraw',n:correction?1:data.paper[0].n,blocks:[stages]};
  },'把整页改成一份步骤清单');
  assert.equal(r.visualOnly,true);
  assert.equal(calls.length,2);
  assert.equal(notices.length,1);
  assert.equal(scene().title,before.title);
  assert.deepEqual(scene().blocks.map(b=>b.t),['steps']);
});

test('unavailable photo pixels do not prevent reformatting or replacing the caption on the page',async()=>{
  const {d,ask,scene}=call([referencePhoto,sticky]);
  d.shelf={photoVersion:()=>null,photoShown:()=>false};
  const r=await ask({op:'redraw',n:2,blocks:[{t:'note',text:'花期'}]},'把图片上的说明换成文字便签，图不要了');
  assert(r.visualOnly);
  assert.deepEqual(scene().blocks.map(b=>b.t),['note','sticky']);
});

test('spoken confirmation is about the committed text, including a question used as an unquoted title',async()=>{
  const {ask}=call();
  assert((await ask([{op:'set',n:1,value:'为什么有潮汐'}],'把标题改成为什么有潮汐')).visualOnly);
  const r=await ask([{op:'set',n:1,value:'潮汐原理'},{op:'read',n:1}],'改成潮汐原理，读一下新标题');
  assert.equal(r.changed,true);
  assert(!r.visualOnly);
  assert.match(r.result,/原文"潮汐原理"/u);
  const explain=await ask({ops:[patch],speak:true},'不用说改好了，解释下箭头方向');
  assert(!explain.visualOnly);
});

test('relative price and named extrema follow current data, including transposed and growing tables',async()=>{
  const comparisons=[
    {t:'versus',id:'v',sides:['松','竹','梅','兰'],items:[{h:'年费',cells:['39元','39元','29元','59元']},{h:'存储',cells:['3GB','5GB','7GB','1GB']}]},
    {t:'table',id:'t',cols:['名称','年费','存储'],rows:[['兰','59元','1GB'],['竹','39元','5GB'],['梅','29元','7GB']]},
    {t:'table',id:'t',cols:['名称','松','兰','梅'],rows:[['费用','39元','59元','29元'],['存储','3GB','1GB','7GB']]},
  ];
  for(const b of comparisons){
    const {scene,ask}=call([b]);
    const set=(old,value)=>({pages})=>[{op:'set',n:pages[0].find(v=>v[2]===old)[0],value}];
    const r=await ask(set('59元','799元'),'贵的那个改成799');
    assert.equal(r.ack,'改好了。');
    assert.match(JSON.stringify(scene().blocks),/799元/u);
    const s=await ask(set('7GB','8GB'),'存储最多的改成8GB，不用说话');
    assert(s.changed && s.visualOnly && !s.ack);
    assert.match(JSON.stringify(scene().blocks),/8GB/u);
    assert((await ask(set('29元','9元'),'最便宜的改成9元')).changed);
  }
  for(const cells of [['39元','39元'],['39元','49美元'],['39元起','49元'],['39-49元','59元']]){
    const {scene,ask}=call([{t:'versus',id:'v',sides:['甲','乙'],items:[{h:'年费',cells}]}]);
    const before=scene();
    const r=await ask(data=>[{op:'set',n:data.pages[0].find(v=>v[2]===cells[1])[0],value:'799元'}],'贵的那个改成799');
    assert(r.error && r.final);
    assert.equal(scene(),before);
  }
});

test('a spoken, specific table clarification can be confirmed once, only on that unchanged page',async()=>{
  for(const scenario of ['yes','other','notSaid','wrong','revised','later']){
    const {ask,scene,calls,board,open}=call([grid]);
    const proposal=data=>[{op:'set',n:data.pages[0].find(v=>v[2]==='21')[0],value:'48'}];
    const one=await ask(proposal,'把那个里程改成48');
    assert(one.error && one.final && one.instruction.includes('乙'));
    if(scenario!=='notSaid')board.said('a',scenario==='wrong'?'把甲的里程改成48，对吗？':'把乙的里程从二十一改为四十八，对吗？');
    if(scenario==='revised')open([grid]);
    if(scenario==='later')board.turn('a');
    const r=await ask([],scenario==='other'?'不对':'没错。');
    if(scenario==='yes'){
      assert.equal(calls.length,1);
      assert.equal(r.ack,'改好了。');
      assert.equal(scene().blocks[0].rows[1][1],'48');
      assert((await ask([],'没错。')).error);
    }else{
      assert(r.error);
      assert.equal(scene().blocks[0].rows[1][1],'21');
    }
  }
});

test('the same subject in a caption and a timeline uses one pointer, preferring the picture',async()=>{
  const {ask,scene}=call([{t:'timeline',id:'time',items:[{h:'花苞',when:'周一'},{h:'盛开',when:'周三'}]},imageList]);
  const r=await ask(data=>data.pages[0].filter(v=>v[2]==='盛开').map(([n])=>({op:'point',n})),'帮我指一下盛开');
  assert.equal(r.ack,'看这里。');
  assert.equal(scene().guide.id,'stages/bloom');
  const again=await ask(data=>data.pages[0].filter(v=>v[2]==='盛开').map(([n])=>({op:'point',n})),'在时间轴上指一下盛开');
  assert(again.changed);
  assert.match(scene().guide.id,/^time\//u);
});

test('a rank selects one option, and a separately named metric selects the cell and preserves its unit',async()=>{
  const sections=[
    {id:'v',t:'versus',sides:['杏','梨'],items:[{h:'价格',cells:['39元','59元']},{h:'重量',cells:['80 kg','90 kg']}]},
    {id:'t',t:'table',cols:['产品','价格','重量'],rows:[['杏','39元','80 kg'],['梨','59元','90 kg']]},
    {id:'r',t:'table',cols:['产品','杏','梨'],rows:[['价格','39元','59元'],['重量','80 kg','90 kg']]}
  ];
  for(const block of sections){
    const {ask,scene}=call([block]);
    const change=(old,value)=>data=>{
      const n=data.pages[0].find(v=>v[2]===old)[0];
      return {ops:[{op:'set',n,value}],old:[n]};
    };
    assert((await ask(change('80 kg','72'),'把最便宜的重量改成72')).changed);
    assert.match(JSON.stringify(scene().blocks),/72 kg/u);
    assert((await ask(change('59元',65),'把最贵的改为65')).changed);
    assert.match(JSON.stringify(scene().blocks),/65元/u);
    const before=scene();
    assert((await ask(change('39元','44元'),'最贵的改成44')).error);
    assert.equal(scene(),before);
  }
});

test('growing a comparison keeps an option count honest without rewriting a duration or another number',async()=>{
  for(const [before,after] of [['三个徒步目的地','四个徒步目的地'],['3款新装备','4款新装备'],
    ['两个月的开销','两个月的开销'],['3个月的开销','3个月的开销'],['三个维度对比','三个维度对比'],
    ['3月路线推荐','3月路线推荐'],['预算3万元','预算3万元']]){
    const {ask,scene}=call([{t:'versus',id:'v',h:before,sides:['东','南','西'],items:[{h:'交通',cells:['船','飞机','汽车']}]}]);
    assert((await ask([{op:'append',n:2,axis:'column',value:['北','高铁']}],'加一个北边的选项，坐高铁')).changed);
    assert.equal(scene().blocks[0].h,after);
  }
});

test('flagging a metric as historical cannot block a solitary dictated correction within that metric',async()=>{
  const {ask,scene}=call([{id:'v',t:'versus',sides:['小组甲','小组乙'],items:[{h:'预算',cells:['60元','90元']}]}]);
  const r=await ask(({pages})=>({old:[pages[0].find(row=>row[2]==='预算')[0]],
    ops:[{op:'set',n:pages[0].find(row=>row[2]==='90元')[0],value:'95'}]}),'把预算最高的改为95');
  assert(r.changed);
  assert.deepEqual(scene().blocks[0].items[0].cells,['60元','95元']);
});

function writer({prefetch = () => {}, now = Date.now} = {}) {
  const audit=[], messages=[], notices=[];
  let decision;
  const d=createBoardDirector({stream:{canvas:true},followUps:true,prefetch,now,
    complete:async function*({messages:input}){
      const payload=JSON.parse(input[1].content);
      messages.push(payload);
      const plan=typeof decision==='function' ? await decision(payload,input.length>2) : decision;
      yield JSON.stringify(plan);
    },record:e=>{if(e.type==='board.reply')audit.push(e);}});
  const board=d.dialogue, scene=()=>d.scene('call');
  const open=(title,blocks)=>d.page('call',[{op:'scene',title},...blocks.map(put)]);
  const ask=(text,plan,request=text,options={})=>{
    decision=plan;
    board.turn('call',text);
    return board.ask('call',request,{ask:text,...options});
  };
  board.watch('call',()=>notices.push(scene()));
  return {d,board,ask,open,scene,audit,messages,notices};
}

test('the illustrator can put existing and fresh pictures on bare nodes without losing paths, pins or speech cues',async()=>{
  const fetched=[];
  const {open,scene,ask,board,messages}=writer({prefetch:q=>fetched.push(q)});
  const flowers={id:'network',t:'flow',h:'传粉',nodes:[
    {id:'flower',label:'花',icon:'🌷',q:'开花了'},{id:'bee',label:'蜜蜂',icon:'🐝'},
    {id:'fruit',label:'果实',img:'秋季果实'}],edges:[['flower','bee','吸引','飞过来'],['bee','fruit','授粉']]};
  open('果园',[flowers,{id:'p',t:'photo',query:'园中郁金香',caption:'花的照片'},sticky]);
  const before=scene();
  const result=await ask('给关系图中的两处补上照片，保留原箭头。',({paper})=>{
    assert.match(paper[1].picture,/^@\d+$/u);
    assert.match(paper[0].nodes[2].img,/^@\d+$/u);
    return {ops:[{op:'patch',n:paper[0].n,part:'flower',value:{img:paper[1].picture}},
      {op:'patch',n:paper[0].n,part:'bee',value:{img:'蜜蜂 授粉'}}]};
  });
  assert(result.changed);
  assert.equal(messages.length,1);
  const after=scene().blocks[0];
  assert.deepEqual(after.nodes.map(v=>v.img),['园中郁金香','蜜蜂 授粉','秋季果实']);
  assert.deepEqual(after.edges,before.blocks[0].edges);
  assert.equal(after.nodes[0].q,'开花了');
  assert.deepEqual(scene().blocks.slice(1),before.blocks.slice(1));
  assert(fetched.includes('蜜蜂 授粉'));
  assert.match(board.context('call'),/蜜蜂.*配图/u);
  assert.match(result.result,/设置配图.*正在加载/u);
  assert.equal(result.ack,'好，我来配图。');
  assert.deepEqual(normalizeScene(scene()).blocks,scene().blocks);
  assert((await ask('撤销',undo)).changed);
  assert.deepEqual(scene().blocks,before.blocks);
});

test('authoring can combine independent blocks and then exchange numbers, units and prose in one atomic revision',async()=>{
  const {open,scene,ask,board,messages}=writer();
  open('读书会',[{t:'versus',id:'w',sides:['上午','下午'],items:[
    {h:'座位',cells:['21个','27个']},{h:'时长',cells:['1小时','2小时']}]},
    {id:'e',t:'list',h:'晚场',items:[{h:'座位数待定'},{h:'九十分钟'},{h:'有露台'}]},sticky]);
  const before=scene();
  const full={t:'table',h:'全日安排',cols:['场次','座位','时长','场地'],
    rows:[['上午','21个','1小时','—'],['下午','27个','2小时','—'],['晚场','待定','90分钟','露台']]};
  const result=await ask('把三个时段放在同一个表里，加上场地，没提到的留空。',({paper})=>
    ({op:'redraw',n:1,blocks:[full,{keep:paper[2].n}]}));
  assert(result.changed);
  assert.equal(messages.length,1);
  assert.deepEqual(scene().blocks.map(b=>b.t),['table','sticky']);
  assert.deepEqual(scene().blocks[0].rows,full.rows);
  const merged=scene();
  const rows=[['上午','预约制','半天','室内'],['下午','0','取消','—'],['晚场','12人','1.5小时','露台']];
  assert((await ask('我来重新定活动，上午预约，下午取消，晚场十二人。',{op:'patch',n:2,value:{rows}})).changed);
  assert.deepEqual(scene().blocks[0].rows,rows);
  assert.match(board.context('call'),/预约制.*取消.*12人/u);
  assert((await ask('撤销',undo)).changed);
  assert.deepEqual(scene().blocks,merged.blocks);
  assert((await ask('再撤销',undo)).changed);
  assert.deepEqual(scene().blocks,before.blocks);
});

test('the host supplies preceding dialog, not another model call, when the next utterance answers a question',async()=>{
  const {open,scene,ask,board,messages}=writer();
  open('估计时间',[{id:'a',t:'table',cols:['场次','用时'],rows:[['早场','30分钟'],['晚场','50分钟？']]},
    {id:'b',t:'note',text:'晚场为估算'}]);
  board.turn('call','晚场呢？');
  board.said('call','晚场用时要改成九十分钟，还是保留原估计？');
  const edit=(before,value,note)=>({pages,history})=>{
    assert.equal(history.at(-1).page,pages[0][0][0]);
    const n=pages[0].find(([,label,v])=>label.includes('用时')&&v===before)[0];
    const extra=pages[0].find(([,label])=>label.startsWith('note'))[0];
    return {old:[n],ops:[{op:'set',n,value},{op:'set',n:extra,value:note}]};
  };
  assert((await ask('那就九十。',edit('50分钟？','90分钟','晚场用了90分钟'))).changed);
  assert.equal(scene().blocks[0].rows[1][1],'90分钟');
  board.said('call','晚场用时是否改成待定？');
  assert((await ask('写待定吧。',edit('90分钟','待定','晚场还没确定'))).changed);
  assert.deepEqual(scene().blocks[0].rows,[['早场','30分钟'],['晚场','待定']]);
  assert.equal(scene().blocks[1].text,'晚场还没确定');
  assert.equal(messages.length,2);
});

test('a request across ASR turns can target an earlier drawing with the same page title and block id',async()=>{
  const {open,scene,ask,board,d,audit}=writer();
  open('航线',[{id:'s',t:'stack',h:'地形',items:[{id:'a',h:'山地'},{id:'b',h:'平原'}]}]);
  const first=scene();
  open('航线',[{id:'s',t:'steps',items:['起飞','降落']}]);
  const second=scene();
  board.turn('call','回到前面那张分层图，顶层再加冰川，');
  const answer=await ask('然后圈出来，给我讲讲。',({pages,otherPapers,history})=>{
    const sheet=otherPapers.find(p=>p.paper[0].t==='stack');
    assert.match(history.at(-1).user,/分层图/u);
    const n=sheet.paper[0].n;
    const target=pages[1].find(r=>r[2]==='山地')[0];
    return {ops:[{op:'open',n:sheet.n},{op:'patch',n,part:'a',value:{d:'冰川'}},{op:'ring',n:target}],speak:true};
  });
  assert.equal(answer.changed,true);
  assert(!answer.visualOnly);
  assert.equal(scene().serial,first.serial);
  assert.equal(scene().blocks[0].items[0].d,'冰川');
  assert.equal(scene().guide.id,'s/a');
  assert.equal(audit.at(-1).page,first.serial);
  assert.deepEqual(d.canvas('call').zones.find(p=>p.serial===second.serial).blocks,second.blocks);
  assert((await ask('撤销',undo)).changed);
  assert.deepEqual(scene().blocks,first.blocks);
});


test('merge patch removes optional attributes and replaces arrays, without accepting source fields or invalid geometry',async()=>{
  const {open,ask,scene}=writer();
  open('拍摄计划',[{t:'flow',id:'a',nodes:[{id:'a',label:'准备',icon:'🎬',sub:'待定'},{id:'b',label:'拍摄'}],
    edges:[['a','b','下一步']]}]);
  const step=value=>({op:'patch',n:2,part:'a',value});
  const before=scene();
  for (const value of [{q:'插入一句话'},{id:null},{label:null},{url:'https://example.invalid'},{img:'file:///tmp/page'},
    {img:'javascript:test'},{img:'@1'},{img:'相册 · 图0123456789'},{img:'//example.invalid'},{img:'../outside'},
    {img:'data:image/jpeg;base64,abc'},{asset:'source'},JSON.parse('{"__proto__":{"label":"x"}}')]) {
    assert((await ask('改一下',step(value))).error,JSON.stringify(value));
    assert.equal(scene(),before);
  }
  assert((await ask('去掉图标和副标题，换成准备现场的照片。',step({icon:null,sub:null,img:'摄影棚布景'}))).changed);
  assert.deepEqual(scene().blocks[0].nodes[0],{id:'a',label:'准备',img:'摄影棚布景'});
  assert((await ask('把左边的照片去掉，留下文字。',step({img:null}))).changed);
  assert.deepEqual(scene().blocks[0].nodes[0],{id:'a',label:'准备'});
  assert.deepEqual(scene().blocks[0].edges,before.blocks[0].edges);
});

test('a compact edit that cannot fit may be recomposed on the original page once, without partial delivery',async()=>{
  const {open,ask,notices,scene,messages,audit}=writer();
  open('方案',[grid,sticky]);
  const before=scene(), count=notices.length;
  const reply=await ask('新增小组，再加一列天气。',({paper},repair)=>{
    assert.equal(scene(),before);
    assert.equal(notices.length,count);
    assert.equal(paper[0].rows.length,3);
    if (!repair) return {ops:[{op:'set',n:1,value:'草稿'},{op:'append',n:2,axis:'row',value:['丁','9','雨']}]};
    return {op:'redraw',n:2,blocks:[{t:'table',cols:[...grid.cols,'天气'],
      rows:[...grid.rows.map(r=>[...r,'—']),['丁','9','雨']]}]};
  });
  assert.equal(reply.changed,true);
  assert.equal(messages.length,2);
  assert.equal(notices.length,count+1);
  assert.equal(audit.at(-1).corrected,true);
  assert.equal(scene().title,before.title);
  assert.deepEqual(scene().blocks[0].rows.at(-1),['丁','9','雨']);
  assert((await ask('撤销',undo)).changed);
  assert.deepEqual(scene().blocks,before.blocks);
});

test('an earlier choice and the full request can resolve an answer even without either axis in its last sentence',async()=>{
  const {open,ask,scene,board}=writer();
  open('工作室',[{id:'x',t:'table',cols:['展区','人数','状态'],rows:[['木工','16人','关闭'],['陶艺','25人','开放']]}]);
  board.turn('call','陶艺的人数似乎还没有敲定。');
  board.said('call','那这一格留空还是写未知？');
  const result=await ask('改成未知吧。',({pages})=>({op:'set',n:pages[0].find(x=>x[2]==='25人')[0],value:'未知'}),
    '将陶艺展区的人数改为未知');
  assert(result.changed);
  assert.deepEqual(scene().blocks[0].rows[1],['陶艺','未知','开放']);
});

test('an automatic sketch cannot navigate away or publish the rest of its draft before the author chooses a target',async()=>{
  const first={id:'a',t:'note',text:'低纬度'}, second={id:'a',t:'note',text:'高纬度'};
  const d=createBoardDirector({followUps:true,stream:{canvas:true,refine:op=>op},
    complete:async function*({messages}){
      const data=JSON.parse(messages[1].content);
      if (data.trigger) {
        yield '{"op":"zone","id":"z1"}\n{"op":"put","block":{"id":"a","t":"note","text":"提前翻页"}}\n';
      }else yield JSON.stringify({op:'patch',n:data.otherPapers[0].paper[0].n,value:{text:'赤道附近'}});
    }});
  for(const b of [first,second]) d.page('x',[{op:'scene',title:b.text},put(b)]);
  const before=d.scene('x');
  const text='去前面那页，把文字说得更具体。';
  d.dialogue.turn('x',text);
  await d.run({owner:'x',trigger:'user',turns:[{role:'user',text}]});
  assert.equal(d.scene('x'),before);
  assert((await d.dialogue.ask('x',text,{ask:text})).changed);
  assert.equal(d.scene('x').serial,1);
  assert.equal(d.scene('x').blocks[0].text,'赤道附近');
  assert.deepEqual(d.canvas('x').zones[1].blocks,before.blocks);
});

test('the initial drawing kit and revisions render the same components and reject cross-page or stale handles',async()=>{
  const {open,ask,board,scene}=writer();
  open('备份',[sticky]);
  open('活动',[drawing]);
  const authored=[
    {t:'note',text:'八点出发'},
    {t:'sticky',text:'带好装备',tone:'lilac'},
    {t:'list',look:'gallery',items:[{h:'骑行',img:'自行车'},{h:'滑雪',img:'滑雪板'}]},
    {t:'compare',cols:[{h:'上午',points:['热身'],img:'晨练'},{h:'下午',points:['比赛']}]},
    {t:'stats',items:[{label:'人数',value:120,unit:'人'}]},
    bars,grid,
    {t:'flow',nodes:[{id:'a',label:'训练',img:'练习滑雪'},{id:'b',label:'比赛'}],edges:[['a','b']]},
    {t:'stack',items:[{h:'云层'},{h:'山峦',img:'雪山'},{h:'地面'}]},
    {t:'model',parts:[{id:'ball',k:'sphere',r:1,at:[0,1,0],mat:'red',h:'小球'}],steps:[{show:['ball'],view:{zoom:2}}]},
    {t:'photo',query:'滑雪运动 项目',caption:'滑雪'},
    {t:'steps',items:[{h:'预热',img:'热身操'},{h:'出发'}]},
    {t:'overlap',a:{h:'冬季',points:['下雪'],img:'雪地'},b:{h:'夏季',points:['游泳']},both:{points:['晴天']}},
    {t:'tiles',items:[{rows:2,cols:4,h:'队员'}]},
    {t:'stage',items:[{id:'a',h:'甲',at:[350,400]},{id:'b',h:'乙',at:[600,360]}]},
    {t:'formula',items:['3','×','2','=6']},
    {t:'timeline',items:[{h:'出发',when:'八点',img:'大巴车'},{h:'抵达',when:'九点'}]},
    {t:'versus',sides:['自行车','步行'],items:[{h:'用时',cells:['20分钟','45分钟']}]},
    {t:'scale',items:[{at:10,h:'一楼'},{at:45,h:'三楼'}]},
    {t:'draw',items:[{k:'line',p:[1,2,43,5]}]}
  ];
  assert.deepEqual(new Set(authored.map(b=>b.t)),new Set(BOARD_BLOCK_TYPES.filter(t=>!['work','places','map'].includes(t))));
  for (const block of authored) {
    const reply=await ask('再放一个区块。',{op:'put',n:1,block});
    assert.equal(reply.changed,true,block.t+' '+reply.error);
    const actual=scene().blocks.at(-1);
    assert.deepEqual(actual,put({...block,id:actual.id}).block,block.t);
    assert((await ask('撤销',undo)).changed);
    assert.equal(scene().blocks.length,1);
  }
  const before=scene();
  const rejected=await ask('改一下',({otherPapers})=>({ops:[
    {op:'patch',n:2,value:{h:'新图'}},{op:'patch',n:otherPapers[0].paper[0].n,value:{text:'另一页'}}]}));
  assert(rejected.error);
  assert.equal(scene(),before);
  assert(board.context('call').includes('潮汐'));
});

test('an unillustrated subject can take a new photo even when another subject is the only photo on the page',async()=>{
  const {open,ask,d,scene,messages}=writer();
  let swaps=0;
  d.shelf={prepareSwap:async()=>{swaps++;return null;}};
  open('打包',[{id:'f',t:'list',items:[{id:'bag',h:'背包',img:'双肩背包'},{id:'bottle',h:'水壶',icon:'🫗'}]}]);
  const before=scene();
  const answer=await ask('给水壶换个图。',{op:'patch',n:2,part:'bottle',value:{icon:null,img:'运动水壶'}});
  assert.equal(swaps,0);
  assert.equal(messages.length,1);
  assert(answer.changed);
  const [bag,bottle]=scene().blocks[0].items;
  assert.deepEqual(bag,before.blocks[0].items[0]);
  assert.equal(bottle.img,'运动水壶');
  assert(!bottle.icon);
});

test('a corrected draft cannot lose a requested invariant or change pages',async()=>{
  for(const move of [true,false]){
    const {open,ask,scene,messages}=writer();
    open('上一页',[sticky]);
    open('数据',[grid]);
    const before=scene();
    const result=await ask('数据完全不变，只换个形式。',({otherPapers},retry)=>{
      if (move && retry) return {op:'patch',n:otherPapers[0].paper[0].n,value:{text:'变更'}};
      return {op:'redraw',n:2,blocks:[{...bars,unit:'米'}],...!retry && {preserveData:true}};
    });
    assert(result.error);
    assert.equal(messages.length,2);
    assert.equal(scene(),before);
  }
});

test('a short follow-up can refer to the last committed edit, even when the voice only acknowledged it',async()=>{
  const {open,ask,scene,board,messages}=writer();
  open('航班',[{id:'h',t:'table',cols:['机场','抵达','起飞'],rows:[['虹桥','10点','11点'],['浦东','15点','16点']]}]);
  const set=(before,value)=>({pages})=>({op:'set',n:pages[0].find(r=>r[2]===before)[0],value});
  assert((await ask('把15点改到四点半。',set('15点','16:30'),'把浦东的抵达时间改为16:30')).changed);
  board.said('call','改好了。');
  assert((await ask('还是先写待定。',set('16:30','待定'))).changed);
  const last=messages.at(-1).history.at(-1);
  assert.match(last.action.request,/浦东的抵达/u);
  assert.match(last.action.result,/16:30/u);
  assert.deepEqual(scene().blocks[0].rows,[['虹桥','10点','11点'],['浦东','待定','16点']]);
  open('接驳',[sticky]);
  await ask('读一下便签。',{op:'read',n:2});
  assert.equal(messages.at(-1).history.at(-1).action,undefined);
});

test('a single transaction can change a field, detach a stale view and undo both',async()=>{
  const {open,ask,scene,notices,messages}=writer();
  open('预约',[{t:'table',id:'t',cols:['教室','人数'],rows:[['美术','23人'],['舞蹈','33人？']]},
    {t:'note',id:'n',text:'舞蹈人数尚待核对'},sticky]);
  const before=scene(),start=notices.length;
  const outcome=await ask('舞蹈人数写待定，把原来的核对提醒也删掉。',({pages,paper})=>({
    ops:[{op:'set',n:pages[0].find(r=>r[2]==='33人？')[0],value:'待定'},{op:'remove',n:paper[1].n}]}));
  assert(outcome.changed);
  assert.equal(messages.length,1);
  assert.equal(notices.length,start+1);
  assert.deepEqual(scene().blocks[0].rows,[['美术','23人'],['舞蹈','待定']]);
  assert.deepEqual(scene().blocks.slice(1),[before.blocks[2]]);
  assert.match(outcome.result,/待定.*已移除/u);
  assert((await ask('撤销',undo)).changed);
  assert.deepEqual(scene().blocks,before.blocks);
});

test('the author may replace, patch, add and detach distinct blocks together but cannot target a detached block',async()=>{
  const {open,ask,scene,notices}=writer();
  open('观测',[drawing,grid,sticky]);
  const before=scene(),start=notices.length;
  const answer=await ask('留着示意图，改成进度条，去掉旁注并追加清单。',({paper})=>({ops:[
    {op:'patch',n:paper[0].n,value:{h:'一天中的潮汐'}},
    {op:'redraw',n:paper[1].n,blocks:[bars]},
    {op:'remove',n:paper[2].n},
    {op:'put',n:1,block:{t:'list',items:['记录','复核']}}
  ]}));
  assert(answer.changed);
  assert.equal(notices.length,start+1);
  assert.deepEqual(scene().blocks.map(b=>b.t),['draw','bars','list']);
  assert.equal(scene().blocks[0].h,'一天中的潮汐');
  assert((await ask('还原',undo)).changed);
  assert.deepEqual(scene().blocks,before.blocks);
  const saved=scene();
  const invalid=await ask('移除以后，尝试再次修改这个区块。',{ops:[
    {op:'remove',n:2},{op:'redraw',n:2,blocks:[{t:'note',text:'错误位置'}]}]});
  assert(invalid.error);
  assert.equal(scene(),saved);
  const only=await ask('去掉旁注。',({paper})=>({op:'remove',n:paper[2].n}));
  assert(only.changed);
  assert.deepEqual(scene().blocks,before.blocks.slice(0,2));
});

test('newly copied pictures across distinct subjects need a correction or an explicit sharing decision',async()=>{
  for(const method of ['correct','intentional','stuck']){
    const {open,ask,scene,messages,notices}=writer();
    open('材质',[{t:'compare',id:'s',cols:[{id:'a',h:'玻璃',points:['透明']},
      {id:'b',h:'皮革',points:['耐用']},{id:'c',h:'木料',points:['保温'],img:'木纹实拍'}]}]);
    const before=scene(),start=notices.length;
    const answer=await ask(method==='intentional'?'每栏放同一张照片。':'给没有图的材料分别配图。',({paper},retry)=>{
      const {cols,n}=paper[0];
      return {reusePictures:method==='intentional',ops:cols.slice(0,2).map(v=>({op:'patch',n,part:v.id,
        value:{img:retry && method==='correct'?v.h+'近照':cols[2].img}}))};
    });
    assert.equal(messages.length,method==='intentional'?1:2);
    if(method==='stuck') {
      assert(answer.error && !answer.changed);
      assert.equal(scene(),before);
      assert.equal(notices.length,start);
    } else {
      assert(answer.changed);
      assert.equal(notices.length,start+1);
      assert.deepEqual(scene().blocks[0].cols.map(c=>c.img),method==='intentional'?
        ['木纹实拍','木纹实拍','木纹实拍']:['玻璃近照','皮革近照','木纹实拍']);
    }
  }
});

function pictureEditor(options) {
  const view=writer(options);
  const images=['南港','新南港','西湖'].map(h=>({h,img:h+' 岸边'}));
  const photos={id:'views',t:'list',look:'gallery',items:images};
  const matrix={id:'boats',t:'versus',h:'三款 Ferry 船票',sides:images,
    items:[{h:'票价',cells:['8元','12元','10元']},{h:'开船',cells:['上午','下午','晚上']}]};
  const requests=[],commits=[];
  view.d.shelf={prepareSwap:async(_id,{query,words,name})=>{
    requests.push({name,words,query});
    return {query:query+' 新',fingerprint:query,commit:()=>commits.push(name)};
  }};
  const show=()=>view.open('码头',[photos,matrix,sticky]);
  show();
  return {...view,images,requests,commits,show};
}

test('the writer may target the enclosing block with one search per subject, including repeated pictures',async()=>{
  const {ask,scene,commits,requests,images,notices,audit,messages}=pictureEditor();
  const before=scene(), count=notices.length;
  const r=await ask('表格里面的配图换得好看一些。',({paper,photos})=>{
    const group=paper[1].n;
    assert.equal(photos.length,6);
    for (const [i,{h}] of images.entries()) {
      assert.equal(photos[i+3][2],group);
      assert.equal(photos[i+3][3],photos[i][3]);
      assert.equal(photos[i+3][3],paper[1].sides[i].img);
      assert.equal(photos[i+3][1],h);
    }
    return {ops:images.map(({h})=>({op:'swap',n:group,value:h+' 高清 (横幅)'})).reverse()};
  });
  assert.equal(r.changed,true);
  assert.equal(r.ack,'换好了。');
  assert.equal(messages.length,1);
  assert.equal(notices.length,count+1);
  assert.equal(audit[0].swapped,3);
  assert.deepEqual(commits,images.map(it=>it.h).reverse());
  assert(requests.every(s=>s.words===s.name+' 高清 (横幅)'));
  for(const group of [scene().blocks[0].items,scene().blocks[1].sides])
    assert.deepEqual(group.map(s=>s.img),images.map(it=>it.img+' 新'));
  assert.deepEqual(scene().blocks[1].items,before.blocks[1].items);
  assert.deepEqual(scene().blocks[2],before.blocks[2]);
  assert.deepEqual(normalizeScene(scene()).blocks,scene().blocks);
  assert((await ask('撤销',undo)).changed);
  assert.deepEqual(scene().blocks,before.blocks);
});

test('group styles, local-only changes and an all-page refresh distinguish pictures from their placements',async()=>{
  for(const scope of ['group','local','page','direct']){
    const {ask,scene,requests,commits,images}=pictureEditor();
    const text={group:'对比表的全部图片换成写实风格',local:'只换表格里的图片，其他地方不要动',page:'都换，三个都换。',direct:'所有图片都换一下。'}[scope];
    const result=await ask(text,({paper})=>({op:'swap',n:scope==='page'?1:paper[1].n,
      ...scope==='group' && {value:'写实风格'},...scope==='local' && {local:true}}));
    assert(result.changed,scope);
    assert.equal(commits.length,3);
    if (scope==='group')assert(requests.every(s=>s.words===s.name+' 写实风格'));
    const expected=images.map(it=>it.img+' 新');
    assert.deepEqual(scene().blocks[0].items.map(s=>s.img),scope==='local'?images.map(s=>s.img):expected);
    assert.deepEqual(scene().blocks[1].sides.map(s=>s.img),expected);
  }
});

test('a photo clarification needs the same unresolved request on the unchanged page and no intervening turn',async()=>{
  for(const stop of ['clarify','expired','navigated','intervened','declined','read','other']){
    let time=1000;
    const {ask,show,board,scene,messages,commits}=pictureEditor({now:()=>time});
    const first=await ask('帮我换一下表里的照片。',{ops:[]});
    assert(first.error);
    board.said('call','你指的是哪一处？');
    if (stop==='navigated') show();
    if (stop==='intervened') board.turn('call','先等等');
    if (stop==='expired') time+=65000;
    const before=scene();
    const words=stop==='declined'?'不要换照片了。':stop==='read'?'这些照片里是什么？':'就是这几张配图。';
    const r=await ask(words,({paper})=>({op:'swap',n:paper[1].n}),stop==='other'?'读出当前表格':'换掉刚说的配图');
    if (stop==='clarify') {
      assert.equal(messages.at(-1).pending.photo,true);
      assert.equal(commits.length,3);
      assert(r.changed);
    }else {
      assert(r.error,stop);
      assert.equal(commits.length,0);
      assert.equal(scene(),before);
    }
  }
});

test('mixed instructions or an unusable edit envelope can be replaced by native artwork on the same block',async()=>{
  for (const invalid of ['mix','patch','redraw','array','text']) {
    const {ask,scene,messages,notices,requests,audit}=pictureEditor();
    const before=scene(), count=notices.length;
    const reply=await ask('加入东岸，配图，票价和开船时间待定。',({paper},repair)=>{
      const b=paper[1],n=b.n;
      if (!repair) {
        if (invalid==='text')return {op:'append',n,axis:'column',value:['东岸','待定','待定']};
        if (invalid==='mix') return {ops:[{op:'append',n,axis:'column',value:['东岸','待定','待定']},{op:'swap',n,value:'东岸 码头'}]};
        if (invalid==='patch')return {op:'patch',n,items:[]};
        if (invalid==='array')return {op:'redraw',n,blocks:['未成形草稿']};
        return {op:'redraw',n};
      }
      assert.equal(scene(),before);
      assert.equal(notices.length,count);
      return {blocks:[{...b,sides:[...b.sides,{h:'东岸',img:'东岸 码头'}],
        items:b.items.map(it=>({...it,cells:[...it.cells,'待定']}))}]};
    });
    assert.equal(reply.changed,true,invalid);
    assert.equal(audit.at(-1).corrected,true);
    assert.equal(messages.length,2);
    assert.equal(requests.length,0);
    assert.equal(notices.length,count+1);
    const [photos,table,note]=scene().blocks;
    assert.equal(table.h,'四款 Ferry 船票');
    assert.match(reply.result,/四款 Ferry 船票/u);
    assert.deepEqual(table.sides.slice(0,-1),before.blocks[1].sides);
    assert.deepEqual(table.sides.at(-1),{h:'东岸',img:'东岸 码头'});
    assert.deepEqual(table.items.map(s=>s.cells),before.blocks[1].items.map(i=>[...i.cells,'待定']));
    assert.deepEqual(photos,before.blocks[0]);
    assert.deepEqual(note,before.blocks[2]);
    assert((await ask('撤销',undo)).changed);
    assert.deepEqual(scene().blocks,before.blocks);
  }
});

test('a finished block can be submitted directly in one turn, with its pointer, without a list of operations',async()=>{
  for (const body of [{blocks:[bars]},{op:'redraw',value:bars},{op:'redraw',value:[bars]},bars]){
    const {ask,calls,scene}=call([grid,sticky]);
    const before=scene();
    const r=await ask({...body,n:2,focus:'point',target:'甲'},'里程换成图，同时指一下甲');
    assert(r.changed,JSON.stringify(body));
    assert.equal(calls.length,1);
    assert.equal(scene().blocks[0].t,'bars');
    assert.equal(scene().guide.label,'甲');
    assert.deepEqual(scene().blocks[1],before.blocks[1]);
  }
});

test('failed drawing reports the validation stage only, and no intermediate draft becomes visible',async()=>{
  const {ask,scene,calls,audit,notices}=call();
  const before=scene();
  const reply=await ask({op:'redraw',n:2,blocks:['草稿里的私有说明']});
  assert(reply.error);
  assert.equal(calls.length,2);
  assert.equal(audit.length,1);
  assert.equal(audit[0].stage,'block-type');
  assert(!JSON.stringify(audit).includes('私有说明'));
  assert.equal(scene(),before);
  assert.equal(notices.length,0);
});

test('a discussion and a formatting request can make the same change but have different spoken results',async()=>{
  for(const answer of ['explain','ack','silent']){
    const {ask,open,scene,messages,audit}=writer();
    open('行程',[sticky,grid,drawing]);
    const before=scene();
    const r=await ask('那把第四队也加上吧',({paper})=>({
      paper:[{...paper[1],rows:[...paper[1].rows,['第四队','18']]}],
      speak:answer!=='explain',
    }),'第四队走了18千米',{scope:'part',answer});
    assert(r.changed,JSON.stringify(r));
    assert.equal(messages.length,1);
    assert.equal(messages[0].answer,answer);
    assert.equal(messages[0].scope,'part');
    assert.equal(Boolean(r.visualOnly),answer!=='explain');
    assert.equal(Boolean(r.ack),answer==='ack');
    if (answer==='explain') {
      assert.match(r.result,/第四队.+18/u);
      assert.match(r.instruction,/详略/u);
      assert.doesNotMatch(r.result,/水流|下次满潮/u);
    }
    assert.deepEqual(scene().blocks[0],before.blocks[0]);
    assert.deepEqual(scene().blocks[2],before.blocks[2]);
    assert.equal(audit[0].delivery,answer);
    assert.doesNotMatch(JSON.stringify(audit),/里程|第四队|水流|满潮/u);
    const read=await ask('读标题',{ops:[{op:'read',n:1}]},undefined,{answer:'ack'});
    assert(!read.changed && !read.visualOnly && !read.ack);
  }
});

test('sparse artwork can replace one region, remove another and add a new region in one reversible commit',async()=>{
  const {ask,open,scene,notices,messages}=writer();
  open('路线草图',[drawing,grid,sticky]);
  const prior=scene();notices.length=0;
  const r=await ask('更新路线表、换个页标题，便签改为新的检查步骤',({paper})=>({
    title:'路线复核',paper:[{...paper[1],h:'最终行程'},{t:'steps',items:['查天气','带地图']}],
    drop:[paper[2].n],speak:true,
  }),undefined,{scope:'related'});
  assert(r.changed,JSON.stringify(r));
  assert(!r.visualOnly && !r.ack);
  assert.equal(messages.length,1);
  assert.equal(notices.length,1);
  assert.equal(scene().title,'路线复核');
  assert.deepEqual(scene().blocks.map(b=>b.t),['draw','table','steps']);
  assert.deepEqual(scene().blocks[0],prior.blocks[0]);
  assert.equal(scene().blocks[1].id,prior.blocks[1].id);
  assert.equal(scene().blocks[1].h,'最终行程');
  assert((await ask('撤销',undo)).changed);
  assert.deepEqual(scene().blocks,prior.blocks);
  assert.equal(scene().title,prior.title);
});

test('explicit local intent repairs a misplaced replacement without touching the other artwork',async()=>{
  for(const scope of ['part','related']){
    const {ask,open,scene,notices,messages}=writer();
    open('笔记',[grid,drawing,sticky]);const prior=scene();notices.length=0;
    const r=await ask('把示意图换成流程图',({paper},retry)=>{
      assert.equal(scene(),prior);
      const flow={t:'flow',nodes:[{id:'a',label:'退潮'},{id:'b',label:'露滩'}],edges:[['a','b','随后']]};
      return retry? {paper:[{n:paper[1].n,...flow}]} : {n:1,blocks:[flow]};
    },undefined,{scope,answer:'ack'});
    assert(r.changed,JSON.stringify(r));
    assert.equal(messages.length,2);
    assert.equal(notices.length,1);
    assert.deepEqual(scene().blocks.map(b=>b.t),['table','flow','sticky']);
    assert.deepEqual(scene().blocks[0],prior.blocks[0]);
    assert.deepEqual(scene().blocks[2],prior.blocks[2]);
    const full=await ask('整页换成一张清单',{n:1,blocks:[{t:'steps',items:['查天气','带地图']}]},undefined,{scope:'page'});
    assert(full.changed);
    assert.deepEqual(scene().blocks.map(b=>b.t),['steps']);
  }
});

test('illustrations belong inside the edited comparison, not an unrequested second gallery',async()=>{
  const {ask,open,scene,notices,messages,audit}=writer();
  open('行程',[grid,drawing]);const before=scene();notices.length=0;
  const r=await ask('在这张表里面每个队都加上图',({paper},retry)=>retry?
    {paper:[{n:paper[0].n,t:'versus',sides:grid.rows.map(([h])=>({h,img:h+'队 旗帜'})),
      items:[{h:grid.cols[1],cells:grid.rows.map(row=>row[1])}]}]} :
    {paper:[{t:'list',items:[{h:'甲',img:'甲队 旗帜'}]}]},undefined,{scope:'part',answer:'ack'});
  assert(r.changed,JSON.stringify(r));
  assert.equal(messages.length,2);
  assert.equal(notices.length,1);
  assert.equal(scene().blocks.length,2);
  assert.equal(scene().blocks[0].id,'samples');
  assert.equal(scene().blocks[0].sides.filter(s=>s.img).length,3);
  assert.deepEqual(scene().blocks[1],before.blocks[1]);
  assert.deepEqual(audit[0].after[0],['versus',3,3]);
});

test('an incomplete or cross-page sparse paper cannot remove or overwrite unrelated content',async()=>{
  for(const key of ['cross','repeated','nested','misplaced','missing','deleteAll']){
    const {ask,open,scene,notices}=writer();
    open('第一页',[grid]);open('第二页',[drawing,sticky]);const before=scene();notices.length=0;
    const r=await ask('重画第一块',({paper,otherPapers})=>{
      const block={n:paper[0].n,t:'note',text:'草稿'};
      return {
        cross:{paper:[block],drop:[otherPapers[0].paper[0].n]},
        repeated:{paper:[block],drop:[block.n]},
        nested:{paper:[{...block,n:paper[0].n+1}]},
        misplaced:{n:1,blocks:[{t:'note',text:'错误替换'}]},
        missing:{paper:[block,{n:999,t:'note',text:'不存在'}]},
        deleteAll:{drop:paper.map(v=>v.n)},
      }[key];
    },undefined,{scope:'part',answer:'ack'});
    assert(r.error && !r.ack,key);
    assert.equal(scene(),before);
    assert.equal(notices.length,0);
  }
});

const comparisonSet=()=>[
  {id:'group',t:'list',items:[{h:'赤松'},{h:'白桦'}]},
  {id:'one',t:'versus',sides:[{h:'赤松',img:'赤松 树'},{h:'白桦'}],items:[{h:'高度',cells:['15米','9米']}]},
  {id:'two',t:'versus',sides:[{h:'柏树'},{h:'白桦'},{h:'赤松',img:'赤松 树'}],items:[{h:'高度',cells:['10米','9米','15米']}]},
];
test('one subject in a list and two differently ordered comparisons has one guide, down to the requested cell',async()=>{
  for(const [words,target,cell] of [['圈出最高的那棵','赤松',[-1,2]],['圈出最高那棵的高度','15米',[0,2]]]){
    const {open,ask,scene,messages}=writer();
    open('树林',comparisonSet());
    const r=await ask(words,({pages})=>({ops:pages[0].filter(v=>v[2]===target).map(([n])=>({op:'ring',n}))}));
    assert(r.changed,JSON.stringify(r));
    assert.equal(messages.length,1);
    assert.equal(scene().guide.id.split('/')[0],'two');
    assert.deepEqual(scene().guide.cell,cell);
    assert(scene().guide.ring);
    assert.match(r.result,new RegExp(target));
  }
});

test('distinct pointer targets never collapse on equal values, and a retry cannot turn pointing into an edit',async()=>{
  for(const retry of ['choose','write','ambiguous']){
    const {open,ask,scene,messages,notices}=writer();
    const blocks=comparisonSet();blocks[2].items[0].cells[0]='9米';open('树林',blocks);
    const before=scene();notices.length=0;
    const r=await ask('圈出刚刚说的白桦的高度',({pages},correcting)=>{
      const ops=pages[0].filter(v=>v[2]==='9米').map(([n])=>({op:'ring',n}));
      if (!correcting) return {ops};
      return retry==='write'?{ops:[{op:'set',n:1,value:'意外改动'}]}:
        retry==='choose'?{ops:[ops[0]]}:{ops};
    });
    assert.equal(messages.length,2);
    if(retry==='choose'){
      assert(r.changed,JSON.stringify(r));
      assert.equal(notices.length,1);
      assert.equal(scene().guide.id.split('/')[0],'one');
    }else{
      assert(r.error);
      assert.equal(scene(),before);
      assert.equal(notices.length,0);
    }
  }
});

test('a stale layout hint from streamed picture deduplication cannot veto an unrelated drawing',async()=>{
  const {open,scene,ask,messages}=writer();
  open('野外活动',[{t:'list',id:'photos',look:'gallery',items:[
    {h:'杜鹃',img:'杜鹃 春'}, {h:'牡丹',img:'牡丹 夏'}, {h:'野菊',img:'野菊 秋'}]}, grid]);
  // Pictures used in another block are stripped after the first normalize.
  for(const item of scene().blocks[0].items.slice(0,2)) delete item.img;
  const original=structuredClone(scene().blocks[0]);
  assert.equal(original.look,'gallery');
  assert.equal(normalizeScene(scene()).blocks[0].look,undefined);
  const r=await ask('再把丁队放进表里',({paper})=>{
    assert.equal(paper[0].look,undefined);
    return {paper:[{...paper[1],rows:[...paper[1].rows,['丁','9']]}]};
  },undefined,{answer:'explain',scope:'related'});
  assert(r.changed && !r.visualOnly);
  assert.equal(messages.length,1);
  assert.deepEqual(scene().blocks[0],original);
  assert.deepEqual(normalizeScene(scene()).blocks[1].rows.at(-1),['丁','9']);
  const heading=await ask('给花的清单加标题',({paper})=>({op:'patch',n:paper[0].n,value:{h:'沿途花卉'}}));
  assert(heading.changed);
  assert.equal(scene().blocks[0].h,'沿途花卉');
  assert.deepEqual(scene().blocks[0].items,original.items);
  const good=scene();
  const bad=await ask('改表头',({paper})=>({paper:[{...paper[1],h:'超长'.repeat(51)}]}));
  assert(bad.error);
  assert.equal(scene(),good);
});

test('incomplete and heterogeneous quantities are identified as such before and after the edit',async()=>{
  const {open,ask,messages}=writer();
  open('容量和用时',[{id:'g',t:'versus',sides:['初级','高级','专业'],items:[
    {h:'容量',cells:['3 L','600 mL','2 L']},{h:'用时',cells:['1 分钟','—','3 分钟']},
    {h:'距离',cells:['5 千米','2 千米','3 千米']},
  ]}]);
  const r=await ask('把用时补上再比一比',({paper})=>({paper:[{...paper[0],
    items:paper[0].items.map((v,i)=>i===1?{...v,cells:['1 分钟','5 分钟','3 分钟']}:v)}]}),
    undefined,{answer:'explain',scope:'part',evidence:'高级用时为 5 分钟'});
  assert(r.changed,JSON.stringify(r));
  assert.equal(messages[0].evidence,'高级用时为 5 分钟');
  assert.match(messages[0].caution,/容量.*用时/u);
  assert.doesNotMatch(messages[0].caution,/距离/u);
  const note=JSON.parse(r.result.slice(r.result.indexOf('{'))).核对;
  assert.match(note,/不能直接排名.*容量/u);
  assert.doesNotMatch(note,/用时|距离/u);
  await ask('标题是什么',{ops:[{op:'read',n:1}]});
  assert(!messages.at(-1).evidence);
});

test('one targeted region never inherits a proposed deletion of nearby commentary',async()=>{
  const {open,ask,scene,notices}=writer();
  open('出行准备',[drawing,sticky,grid]); const original=scene();notices.length=0;
  const r=await ask('把图换成出行流程',({paper})=>({
    title:'不应改变',paper:[{n:paper[0].n,t:'steps',items:['看天气','打包']}],drop:[paper[1].n],
  }),undefined,{scope:'part',answer:'ack'});
  assert(r.changed);
  assert.equal(scene().title,original.title);
  assert.equal(scene().blocks[0].t,'steps');
  assert.deepEqual(scene().blocks.slice(1),original.blocks.slice(1));
  assert.equal(notices.length,1);
});

test('a query for meaning can use the answer channel while an explicit literal read stays literal',async()=>{
  const {open,ask,scene}=writer();open('活动',[sticky]);const before=scene();
  const meaning=await ask('这句在说什么呢',{ops:[{op:'read',n:2}]},undefined,{answer:'explain'});
  assert(!meaning.changed && !meaning.visualOnly);
  assert.match(meaning.instruction,/用户需要/u);
  const literal=await ask('这条只读原文',{ops:[{op:'read',n:2}]},undefined,{answer:'explain'});
  assert(!literal.changed && !literal.visualOnly);
  assert.match(literal.instruction,/照读/u);
  assert.equal(scene(),before);
});

test('a second reference to an already removed member verifies the new drawing without deleting its parent',async()=>{
  for(const mode of ['present','absent','unrelated']){
    const {open,scene,ask,notices}=writer();
    open('树林',comparisonSet());const before=scene();notices.length=0;
    const r=await ask('重新比较，去掉柏树',({pages,paper})=>{
      const target=paper[2];
      const next={...target,sides:target.sides.slice(1),items:target.items.map(it=>({...it,cells:it.cells.slice(1)}))};
      const member=pages[0].find(v=>v[2]===(mode==='unrelated'?'白桦':'柏树'))[0];
      return {paper:[mode==='present'?{...target,h:'标题变化'}:next],drop:[member]};
    },undefined,{answer:'explain',scope:'related'});
    if (mode==='absent') {
      assert(r.changed,JSON.stringify(r));
      assert.equal(scene().blocks.length,3);
      assert.deepEqual(scene().blocks[2].sides.map(v=>v.h),['白桦','赤松']);
      assert.equal(notices.length,1);
    } else {
      assert(r.error);
      assert.equal(scene(),before);
      assert.equal(notices.length,0);
    }
  }
});

test('a silent change can reveal a new column once without authoring a pointer or changing the next target',async()=>{
  const {open,ask,scene}=writer();
  open('行程',[sticky,grid,drawing]);
  assert(!normalizeScene(scene()).reveal);
  const r=await ask('加上天气列',({paper})=>({paper:[{...paper[1],
    cols:[...paper[1].cols,'天气'],rows:paper[1].rows.map(row=>[...row,'晴'])}]}),undefined,{scope:'part',answer:'silent'});
  assert(r.changed,JSON.stringify(r));
  const changed=scene();
  assert.deepEqual(normalizeScene(changed).reveal,{id:'samples',cell:[-1,2],rev:changed.rev});
  assert(!changed.guide);
  assert(!normalizeScene({...changed,rev:changed.rev+1}).reveal);
  assert(!normalizeScene({...changed,reveal:{...changed.reveal,cell:[-1,33]}}).reveal);
  const target=await ask('圈出甲',({pages})=>({ops:[{op:'ring',n:pages[0].find(v=>v[2]==='甲')[0]}]}));
  assert(target.changed,JSON.stringify(target));
  assert.deepEqual(scene().guide.cell,[0,0]);
  assert(!normalizeScene(scene()).reveal);
});

test('an item edit reveals the edited item unless the same request explicitly points somewhere',async()=>{
  for(const direct of [false,true]) {
    const {ask,scene}=call();
    const r=await ask([direct ? {...patch,focus:'ring',target:'water'} : patch],
      direct ? '把箭头反过来再圈一下' : '把箭头反过来');
    assert(r.changed,JSON.stringify(r));
    const page=normalizeScene(scene());
    if(direct) {
      assert.equal(page.guide.id,'plot/water');
      assert(!page.reveal);
    } else {
      assert.deepEqual(page.reveal,{id:'plot/water',rev:page.rev});
      assert(!page.guide);
    }
  }
});

test('declining an explanation and declining any sound are independent of what changed',async()=>{
  for(const [words,answer] of [
    ['把箭头反过来，不用解释，回我一下就行','ack'],
    ['把箭头反过来，不用出声','silent'],
    ['把箭头反过来，不用说改好了，讲讲为什么','explain'],
  ]) {
    const {ask,scene}=call();
    const r=await ask({ops:[patch],speak:answer!=='explain'},words,'a',{answer,scope:'part'});
    assert(r.changed);
    assert.deepEqual(scene().blocks[0].items[0].p,[90,25,10,25]);
    assert.equal(Boolean(r.ack),answer==='ack');
    assert.equal(Boolean(r.visualOnly),answer!=='explain');
  }
});

test('a large drawing excerpt grounds an explanation in a late edit even when the first rows fill the entire context',async()=>{
  const {open,ask,board,scene}=writer();
  const rows=Array.from({length:8},(_,index)=>['站点'+(index+1),('普通步行道沿着河堤延伸至小桥').repeat(3),'白天开放无需预约'.repeat(5),'带上小水壶'.repeat(9)]);
  open('徒步',[{id:'walk',t:'table',cols:['站点','路线说明','开放时间','准备'],rows}]);
  const result=await ask('换掉最后一个站点的路线，再说说有什么不同',({paper})=>{
    const next=paper[0];
    next.rows.at(-1)[1]='搭乘轮渡到对岸';
    return {paper:[next]};
  },undefined,{scope:'part',answer:'explain'});
  assert(result.changed,JSON.stringify(result));
  assert.equal(scene().blocks[0].rows[7][1],'搭乘轮渡到对岸');
  assert.match(result.result,/路线说明.*站点8.*搭乘轮渡到对岸/u);
  assert.match(result.result,/省略/u);
  assert(result.result.length<850);
  assert(board.context('call').length<850);
});

test('one explanation receives every kind of committed change, even beside a large comparison',async()=>{
  for(const length of [2,7]){
    const {open,ask,notices,scene}=writer();
    const table={id:'rooms',t:'table',cols:['展厅','主题','开放'],rows:Array.from({length},(_,i)=>['厅'+i,'植物', '全天'])};
    open('博物馆',[table,sticky,drawing]);
    const old=scene();notices.length=0;
    const reply=await ask('更换所有展厅的主题，更新参观步骤，再说说都改了什么',({paper})=>({
      paper:[
        {...paper[0],rows:paper[0].rows.map(([name],i)=>[name,'海洋'+i+'珊瑚与海草'.repeat(10),'周六上午到周日下午'.repeat(6)])},
        {n:paper[1].n,t:'steps',items:['网上预约','带好证件入馆']},
      ]
    }),undefined,{answer:'explain',scope:'related'});
    assert(reply.changed,JSON.stringify(reply));
    assert.match(reply.result,/展厅.*海洋0/u);
    assert.match(reply.result,/网上预约.*带好证件入馆/u);
    assert.doesNotMatch(reply.result,/潮汐|满潮|植物/u);
    assert(reply.result.length<850);
    assert.equal(Boolean(reply.result.includes('省略')),length===7);
    assert.deepEqual(scene().blocks[2],old.blocks[2]);
    assert.equal(notices.length,1);
  }
});
