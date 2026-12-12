import test from 'node:test';
import assert from 'node:assert/strict';
import {createCallView} from './call-view.mjs';
import {installTvHost,tvDefaultModel} from './tv-host.mjs';

test('TV defaults to Doubao and reports unavailable rather than choosing Grok',()=>{
  assert.deepEqual(tvDefaultModel([{id:'grok',available:true},{id:'seeduplex',available:true}]),{model:'seeduplex',available:true});
  assert.deepEqual(tvDefaultModel([{id:'grok',available:true}]),{model:'seeduplex',available:false});
});

test('TV follows the online Doubao default with a compatible fallback only',()=>{
  const models=['gpt-live-11','seeduplex','seedrealtime'].map(id=>({id,available:true}));
  assert.deepEqual(tvDefaultModel(models,'seedrealtime'),{model:'seedrealtime',available:true});
  assert.equal(tvDefaultModel(models,'gpt-live-11').model,'seeduplex');
  models[2].available=false;
  assert.equal(tvDefaultModel(models,'seedrealtime').model,'seeduplex');
  assert.deepEqual(tvDefaultModel([{id:'seedrealtime',available:true}]),{model:'seedrealtime',available:true});
});

test('native launch dials once after readiness and never redials a replay or an active call',()=>{
  const {api,view,calls}=fixture('?tv=1&tvShell=1');
  const id='launch-12345678';
  assert.equal(api.requestDial(id,api.snapshot),false);
  view.set({dial:{disabled:false}});
  assert.equal(api.requestDial(id,{...api.snapshot,owner:'old'}),false);
  assert.equal(api.requestDial(id,api.snapshot),true);
  view.set({call:'connected'});
  assert.equal(api.requestDial('launch-87654321',api.snapshot),true);
  api.action('end');
  assert.equal(api.requestDial(id,api.snapshot),true);
  assert.equal(api.requestDial('launch-87654321',api.snapshot),true);
  assert.deepEqual(calls,['dial','end']);
  assert.equal(api.requestDial('launch-abcdefgh',api.snapshot),true);
  assert.deepEqual(calls,['dial','end','dial']);
});

function fixture(search = '?tv=1') {
  const view = createCallView(), calls = [], errors = [];
  const window = {location:{search}, document:{documentElement:{dataset:{}}}, crypto:{randomUUID:()=> 'page-1'}};
  const api = installTvHost({view,window,onError:e=>errors.push(e),actions:{
    dial(){calls.push('dial');view.set({call:'dialing'});},
    mute(){calls.push('mute');view.set({muted:!view.get().muted});},
    speaker(){calls.push('speaker');view.set({outputMuted:!view.get().outputMuted});},
    end(){calls.push('end');view.set({call:'idle',muted:false});},
  }});
  return {view,window,api,calls,errors};
}

test('normal web/mobile entry does not install TV behavior or dial',()=>{
  for(const search of ['', '?tv=0', '?entry=tianyi']) {
    const f=fixture(search);
    assert.equal(f.api,null);assert.equal(f.window.vVoiceTV,undefined);
    assert.deepEqual(f.window.document.documentElement.dataset,{});assert.deepEqual(f.calls,[]);
  }
});

test('TV controls respect readiness and retain one generation through playback and mute',()=>{
  const {api,view,calls}=fixture();
  assert.equal(api.action('dial'),false);assert.equal(api.action('mute'),false);assert.equal(api.action('end'),false);
  view.set({dial:{disabled:false}});
  const idle=api.snapshot;
  assert.equal(api.action('dial',idle),true);assert.equal(api.action('dial'),false);
  assert.equal(api.snapshot.generation,1);
  view.set({call:'connected'});view.voice('speaking');
  const live=api.snapshot;
  assert.equal(api.action('mute',live),true);assert.equal(api.snapshot.muted,true);
  assert.equal(api.snapshot.owner,idle.owner);assert.equal(api.snapshot.generation,1);
  assert.ok(api.snapshot.revision>live.revision);assert.deepEqual(calls,['dial','mute']);
  assert.equal(api.action('tools.invoke'),false);
});

test('old page and old call controls cannot end a subsequent call',()=>{
  const {api,view,calls}=fixture();view.set({dial:{disabled:false}});
  api.action('dial');view.set({call:'connected'});const first=api.snapshot;
  api.action('end',first);api.action('dial');view.set({call:'connected'});
  assert.equal(api.snapshot.generation,2);
  assert.equal(api.action('end',first),false);
  assert.equal(api.action('end',{...api.snapshot,owner:'old-page'}),false);
  assert.equal(api.action('end',null),false);
  assert.equal(api.snapshot.call,'connected');assert.deepEqual(calls,['dial','end','dial']);
});

test('island reports shared errors/tasks and never exposes credentials or transcript',()=>{
  const {api,view}=fixture();view.set({call:'connected',sessionKey:'private',transcript:{current:[{text:'private'}]}});
  view.message('连接已中断，可以重新开始通话。','error');assert.equal(api.snapshot.label,'连接已中断');
  view.set({message:null,tasks:[{activity:'background',startedAt:Date.now(),stage:'查询电视状态'}]});
  assert.equal(api.snapshot.label,'查询电视状态中');
  assert.equal(JSON.stringify(api.snapshot).includes('private'),false);
  assert.throws(()=>{api.snapshot.call='idle';},TypeError);
});

test('asynchronous host action failures use the shared error callback',async()=>{
  const errors=[],view=createCallView({dial:{disabled:false}});
  const window={location:{search:'?tv=1'},document:{documentElement:{dataset:{}}},crypto:{randomUUID:()=> 'page'}};
  const api=installTvHost({view,window,actions:{dial:async()=>{throw Error('unavailable');}},onError:e=>errors.push(e.message)});
  assert.equal(api.action('dial'),true);await new Promise(r=>setImmediate(r));
  assert.deepEqual(errors,['unavailable']);assert.equal(api.snapshot.call,'idle');
});

test('three sizes preserve the call owner and never dial or end implicitly',()=>{
  const {api,view,calls,window}=fixture('?tv=1&tvShell=1');
  assert.equal(api.snapshot.layout,'medium');view.set({dial:{disabled:false}});
  api.action('dial');view.set({call:'connected'});const original=api.snapshot;
  for(const size of ['compact','medium','full','medium']){
    assert.equal(api.setLayout(size,original),true);
    assert.equal(api.commitLayout(size,original),true);
    assert.equal(api.snapshot.owner,original.owner);assert.equal(api.snapshot.generation,original.generation);
    assert.equal(view.get().tvLayout,size);assert.equal(window.document.documentElement.dataset.tvLayout,size);
  }
  assert.equal(api.setLayout('full',{...original,owner:'old'}),false);
  assert.equal(api.setLayout('anything'),false);
  assert.equal(api.commitLayout('full',{...original,owner:'old'}),false);
  assert.equal(api.back(),'handled');assert.equal(api.snapshot.layout,'compact');assert.equal(api.back(),'exit');
  assert.equal(view.get().call,'connected');assert.deepEqual(calls,['dial']);
});

test('meter uses measured energy, prefers audible output, suppresses mute, clears after a gap and end',()=>{
  const {api,view}=fixture();view.set({call:'connected'});
  api.observeAudio({input:.24,output:.06,at:1000});
  assert.equal(api.getAudio().source,'output');assert.deepEqual(api.getAudio().levels,[35]);
  api.observeAudio({input:.24,output:.06,at:1050});assert.equal(api.getAudio().levels.length,1);
  api.observeAudio({input:.24,output:0,at:1500});assert.equal(api.getAudio().source,'input');
  assert.deepEqual(api.getAudio().levels,[100]);
  view.set({muted:true});assert.equal(api.getAudio().source,'none');
  api.observeAudio({input:1,output:0,at:1600});assert.deepEqual(api.getAudio().levels,[]);
  api.observeAudio({input:NaN,output:Infinity,at:1700});assert.deepEqual(api.getAudio().levels,[]);
  api.observeAudio({input:0,output:.1,at:1800});assert.equal(api.getAudio().source,'output');
  view.set({call:'idle'});assert.equal(api.getAudio().source,'none');
  assert.equal('audio' in api.snapshot,false);
});

test('missing audio samples expire instead of leaving a speaking animation',async()=>{
  const {api,view}=fixture();view.set({call:'connected'});api.observeAudio({input:.1});
  assert.equal(api.getAudio().source,'input');
  await new Promise(resolve=>setTimeout(resolve,480));
  assert.deepEqual(api.getAudio(),{source:'none',levels:[]});
});

test('TV files focus their body, scroll there, and return from controls to reading',()=>{
  const {view,window,api}=fixture();view.set({reading:true,call:'connected'});
  const doc=window.document,scroll=[];
  const button=(id,x,y,dock=false)=>({id,tagName:'BUTTON',tabIndex:0,disabled:false,
    getBoundingClientRect:()=>({x,y,width:42,height:42,left:x,right:x+42,top:y,bottom:y+42}),
    closest:s=>s==='#readerDock'&&dock?{}:null,
    focus(){doc.activeElement=this;},scrollIntoView(){}});
  const back=button('readerBack',20,10),save=button('readerDownload',700,10),compose=button('textToggle',350,420,true),mute=button('mute',400,420,true),end=button('stop',450,420,true);
  const body={...button('readerBody',20,60),tagName:'DIV',clientHeight:400,scrollBy:value=>scroll.push(value.top)};
  const controls=[back,save,body,compose,mute,end];
  doc.querySelector=()=>null;
  doc.getElementById=id=>id==='contentReader'?{querySelectorAll:()=>controls}:controls.find(c=>c.id===id);
  window.innerWidth=900;window.innerHeight=500;
  back.focus();api.focusPrimary();assert.equal(doc.activeElement,body);assert.equal(api.snapshot.focus,'reader-body');
  api.navigate('down');assert.deepEqual(scroll,[320]);assert.equal(doc.activeElement,body);
  api.navigate('up');assert.deepEqual(scroll,[320,-320]);assert.equal(doc.activeElement,body);
  api.navigate('right');assert.equal(doc.activeElement,compose);
  api.navigate('right');assert.equal(doc.activeElement,mute);
  api.navigate('right');assert.equal(doc.activeElement,end);assert.deepEqual(scroll,[320,-320]);
  api.navigate('up');assert.equal(doc.activeElement,body);
  api.navigate('left');assert.equal(doc.activeElement,back);
  api.navigate('down');assert.equal(doc.activeElement,body);
});

test('native full window changes viewport scale without changing call owner, then restores island scale',()=>{
  const {api,view,window,calls}=fixture('?tv=1&tvShell=1');
  let content='width=device-width,initial-scale=1';
  window.document.querySelector=selector=>selector==='meta[name="viewport"]'?{getAttribute:()=>content,setAttribute:(key,value)=>{content=value;}}:null;
  view.set({call:'connected'});const owner=api.snapshot;
  api.setLayout('full',owner);assert.equal(api.commitLayout('full',owner,{width:912}),true);
  assert.equal(content,'width=1200,initial-scale=0.76,viewport-fit=cover');
  api.setLayout('medium',owner);api.commitLayout('medium',owner,{width:420});
  assert.equal(content,'width=420,initial-scale=1,viewport-fit=cover');
  assert.equal(api.commitLayout('medium',{...owner,owner:'stale'},{width:500}),false);
  assert.equal(content,'width=420,initial-scale=1,viewport-fit=cover');
  api.setLayout('compact',owner);api.commitLayout('compact',owner,{width:72});
  assert.equal(content,'width=72,initial-scale=1,viewport-fit=cover');
  assert.equal(api.snapshot.owner,owner.owner);assert.equal(api.snapshot.generation,owner.generation);assert.deepEqual(calls,[]);
});

test('TV compose right reaches Send instead of a geometrically closer hangup',()=>{
  const {api,window}=fixture();const doc=window.document;
  const input={id:'steerText',focus(){doc.activeElement=this;}},send={id:'steer',focus(){doc.activeElement=this;}};
  doc.getElementById=id=>id==='steer'?send:input;
  input.focus();api.navigate('right');assert.equal(doc.activeElement,send);
  api.navigate('left');assert.equal(doc.activeElement,input);
});

test('TV speaker control changes output only and immediately clears stale audible meters',()=>{
 const {api,view}=fixture();view.set({call:'connected'});api.observeAudio({output:.2,at:1000});
 assert.equal(api.action('speaker',api.snapshot),true);assert.equal(api.snapshot.outputMuted,true);assert.equal(view.get().muted,false);
 assert.equal(api.getAudio().source,'none');api.observeAudio({output:.2,at:1200});assert.equal(api.getAudio().source,'none');
 api.observeAudio({input:.1,output:.2,at:1400});assert.equal(api.getAudio().source,'input');
 api.action('speaker',api.snapshot);assert.equal(api.snapshot.outputMuted,false);
});

test('native first-paint presentation is owner scoped and never starts a call',()=>{
 const {api,window,calls}=fixture('?tv=1&tvShell=1&tvSurface=1');
 assert.equal(window.document.documentElement.dataset.tvPresented,'false');
 assert.equal(api.present({...api.snapshot,owner:'retired'}),false);
 assert.equal(window.document.documentElement.dataset.tvPresented,'false');
 assert.equal(api.present(api.snapshot),true);assert.equal(window.document.documentElement.dataset.tvPresented,'true');
 assert.deepEqual(calls,[]);
 assert.equal(fixture('?tv=1&tvShell=1').window.document.documentElement.dataset.tvPresented,'true');
});

test('idle or failed island releases every direction and Back to Home, active call stays owned',()=>{
 const {api,view}=fixture('?tv=1&tvShell=1');
 for(const layout of ['compact','medium']){
  api.setLayout(layout);view.set({call:'idle'});view.message('电视收音暂不可用，请重试','error');
  for(const dir of ['up','down','left','right'])assert.equal(api.navigate(dir),'exit');
  assert.equal(api.back(),'exit');assert.equal(api.snapshot.label,'电视收音暂不可用，请重试');
 }
 view.set({call:'connected'});assert.notEqual(api.navigate('up'),'exit');assert.equal(api.back(),'handled');
});


test('overlay layout changes preserve call ownership and avoid blank intermediate frames',()=>{
  const {api,view,window,calls}=fixture('?tv=1&tvShell=1&tvSurface=1&tvOverlay=1');
  view.set({dial:{disabled:false}});
  api.requestDial('launch-overlay01',api.snapshot);view.set({call:'connected'});
  const owner=api.snapshot.owner,generation=api.snapshot.generation;
  for(const layout of ['compact','medium','compact','full','medium']){
    assert.equal(api.setLayout(layout,{owner,generation}),true);
    assert.equal(window.document.documentElement.dataset.tvTransition,undefined);
    assert.equal(view.get().tvLayout,layout);
    assert.equal(api.snapshot.call,'connected');assert.equal(api.snapshot.generation,generation);
  }
  assert.equal(window.document.documentElement.dataset.tvOverlay,'true');
  assert.equal(window.document.documentElement.dataset.tvRevealed,undefined);
  api.reveal();assert.equal(window.document.documentElement.dataset.tvRevealed,'true');
  assert.deepEqual(calls,['dial']);
});

test('a single physical arrow changes enlarged media without moving focus or leaving the call',()=>{
  const {api, view, window, calls} = fixture('?tv=1&tvShell=1&tvOverlay=1');
  view.set({call:'connected'});
  api.setLayout('full', api.snapshot);
  const clicks = [];
  const viewer = {querySelector: selector => ({click:()=>clicks.push(selector)})};
  const close = window.document.activeElement = {closest: selector => selector === '.board-viewer' ? viewer : null};
  assert.equal(api.navigate('right'),true);
  assert.equal(api.navigate('left'),true);
  assert.deepEqual(clicks,['.board-viewer-turn[data-way="on"]','.board-viewer-turn[data-way="back"]']);
  assert.equal(window.document.activeElement,close);
  assert.equal(api.snapshot.layout,'full');
  assert.deepEqual(calls,[]);
});

test('Back closes enlarged media before collapsing the connected overlay to the desktop',()=>{
  const {api, view, window, calls} = fixture('?tv=1&tvShell=1&tvOverlay=1');
  view.set({call:'connected'});
  const owner = api.snapshot;
  api.setLayout('full', owner);
  let viewerOpen = true;
  window.document.querySelector = selector => selector === '.board-viewer .board-enlarged-close' && viewerOpen
    ? {click(){viewerOpen = false;}} : null;
  assert.equal(api.back(), 'handled');
  assert.equal(viewerOpen, false);
  assert.equal(api.snapshot.layout, 'full');
  assert.equal(api.back(), 'handled');
  assert.equal(api.snapshot.layout, 'compact');
  assert.equal(api.snapshot.owner, owner.owner);
  assert.equal(api.snapshot.generation, owner.generation);
  assert.deepEqual(calls, []);
});

test('full layout waits for the resized overlay and animates from the actual desktop portrait',()=>{
 const {api,window}=fixture('?tv=1&tvShell=1&tvOverlay=1');
 const compact={width:264,x:630,y:100}, full={width:920,x:0,y:0};
 let rect={left:40,top:12,width:192}, animations=[];
 const face={getBoundingClientRect:()=>rect,animate:frames=>{animations.push(frames);return {cancel(){}};}};
 window.document.querySelector=selector=>selector==='.call-page .avatar'?face:null;
 window.innerWidth=1200;window.requestAnimationFrame=fn=>fn();
 api.commitLayout('medium',undefined,compact);api.setLayout('full');
 assert.equal(window.document.documentElement.dataset.tvLayout,'medium');
 assert.equal(api.commitLayout('full',undefined,compact),false);
 rect={left:100,top:90,width:320};
 api.commitLayout('full',undefined,full);api.commitLayout('full',undefined,full);
 assert.equal(window.document.documentElement.dataset.tvLayout,'full');
 assert.equal(animations.length,1);assert.match(animations[0][0].transform,/translate/);
});

test('first expansion retains the decoded portrait until the fullscreen viewport settles',async()=>{
 const {api,window}=fixture('?tv=1&tvShell=1&tvOverlay=1');
 const {document}=window,jobs=[];
 let rect={left:40,top:12,width:192},finish,removed=false,frames;
 const face={getBoundingClientRect:()=>rect,animate(){throw Error('the destination must stay hidden');}};
 const ghost={style:{},setAttribute(){},getContext:()=>({drawImage(){}}),remove(){removed=true;},
   animate(value){frames=value;return {cancel(){},finished:new Promise(resolve=>{finish=resolve;})};}};
 document.querySelector=selector=>selector==='.call-page .avatar'?face:null;
 document.getElementById=()=>({naturalWidth:300});
 document.createElement=()=>ghost;document.body={appendChild(){}};
 window.requestAnimationFrame=fn=>jobs.push(fn);window.innerWidth=264;
 api.commitLayout('medium',undefined,{x:620,y:100,width:264});
 api.setLayout('full');
 assert.equal(document.documentElement.dataset.tvEntering,'true');
 assert.equal(ghost.style.left,'40px');
 assert.equal(api.commitLayout('full',undefined,{x:620,y:100,width:264}),false);
 api.commitLayout('full',undefined,{x:0,y:0,width:900});
 rect={left:100,top:80,width:320};
 for(let i=0;i<4;i++)jobs.shift()();
 assert.equal(frames,undefined);
 window.innerWidth=1200;
 while(jobs.length)jobs.shift()();
 assert.equal(ghost.style.left,'880px');assert.equal(ghost.style.width,'256px');
 assert.deepEqual(frames.map(frame=>frame.transform),['none','translate3d(-780px,'+(80-112*(1200/900))+'px,0) scale(1.25)']);
 finish();await Promise.resolve();assert(removed);assert.equal(document.documentElement.dataset.tvEntering,undefined);
});

test('going idle on a lesson keeps the full window until the portrait reaches Home',async()=>{
 const {api,window,view}=fixture('?tv=1&tvShell=1&tvOverlay=1');
 const {document}=window, jobs=[];let arrived,removed=false;
 const face={getBoundingClientRect:()=>({left:625,top:93,width:74,height:74})};
 document.querySelector=s=>s==='.call-page .avatar'?face:null;
 document.getElementById=()=>({animate(){}});
 const ghost={style:{},setAttribute(){},getContext:()=>({drawImage(){}}),remove(){removed=true;},
   animate:frames=>{assert.match(frames[1].transform,/translate3d/);return {finished:new Promise(resolve=>{arrived=resolve;})};}};
 document.createElement=()=>ghost;document.body={appendChild(){}};
 window.innerWidth=1200;window.requestAnimationFrame=fn=>jobs.push(fn);window.setTimeout=()=>{};
 api.commitLayout('medium',undefined,{x:630,y:100,width:264});
 api.setLayout('full');api.commitLayout('full',undefined,{x:0,y:0,width:920});
 view.set({call:'connected'});api.landPortrait();view.set({call:'idle'});api.setLayout('compact');
 assert.equal(api.snapshot.layout,'full');assert.equal(api.snapshot.landing,true);
 while(jobs.length)jobs.shift()();
 arrived();await Promise.resolve();
 assert.equal(api.snapshot.layout,'compact');assert.equal(api.snapshot.landing,false);
 api.commitLayout('compact',undefined,{x:630,y:100,width:264});assert.equal(removed,true);
});

test('lesson remote scrolls the current sheet, reaches both edges and returns to the call', () => {
  const {view, window, api} = fixture();
  view.set({call: 'connected'});
  const doc = window.document;
  window.innerWidth = 1200; window.innerHeight = 720;
  const make = (selector, parent = '') => ({
    tabIndex: 0, matches: s => s.includes(selector),
    closest: s => s === parent ? board : null,
    focus() { doc.activeElement = this; },
    getBoundingClientRect: () => ({x: 24, y: 48, top: 48, bottom: 448, left: 24, right: 424, width: 400, height: 400}),
  });
  const board = {contains: item => [region, header, dot].includes(item)};
  const region = make('.board-scroll', '.board'), chat = make('.turns[role="log"]');
  const header = make('.board-close', '.board-top'), dot = make('[aria-current="page"]', '.board-dots');
  const nextPage = make('.board-dots button', '.board-dots');
  dot.nextElementSibling = nextPage; nextPage.previousElementSibling = dot;
  const fold = make('.tv-return');
  Object.assign(region, {clientHeight: 400, scrollHeight: 850, scrollTop: 0, contains: item => item === region,
    scrollBy({top}) { this.scrollTop = Math.max(0, Math.min(450, this.scrollTop + top)); }});
  doc.querySelectorAll = () => [fold, header, region, dot, nextPage, chat];
  const step = (dir, target, top) => {
    api.navigate(dir); assert.equal(doc.activeElement, target); assert.equal(region.scrollTop, top);
  };
  fold.focus(); step('down', region, 0); step('down', region, 320); step('down', region, 450);
  step('down', dot, 450); step('up', region, 450); step('up', region, 130); step('up', region, 0);
  step('up', header, 0); step('down', region, 0); step('right', chat, 0); step('left', region, 0);
  step('left', dot, 0); step('left', dot, 0); step('right', nextPage, 0); step('left', dot, 0);
  step('right', nextPage, 0); step('right', chat, 0); step('left', region, 0);
  window.requestAnimationFrame = run => run();
  api.commitLayout('full'); assert.equal(doc.activeElement, region);
});
