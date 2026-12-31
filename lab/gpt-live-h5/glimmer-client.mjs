// This presentation is served behind the same account check as the call.
// It decorates the existing controls. Credentials, dial, media permission,
// transcript, tool approvals and hangup stay owned by Voice.
const icon = path => '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none"><path d="'+path+'"/></svg>';
const smile=icon('M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM8.4 10v.8m7.2-.8v.8M8.2 14.3c2 3 5.6 3 7.6 0');
const circle=icon('M8 7.1a12 6 0 0 1 8-.1m2.8 1.1c5.8 3.4 2.4 8.5-6.8 8.5S-.6 11.5 5.2 8.1M9.6 13.6l-3.3 2.6L9.6 20M12 3.6v9');
const restore=icon('M4 10a8.2 8.2 0 1 1 1.6 7M4 4.8V10h5.2');
const lens=icon('M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m8 0h3a2 2 0 0 0 2-2v-3M15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM7.5 17.5c.9-4.7 8.1-4.7 9 0');
const hanger=icon('M9.7 6.2a2.3 2.3 0 1 1 3.35 2.04c-.65.33-1.05.72-1.05 1.44V11m0 0 9.24 5.92c1.06.68.54 2.28-.72 2.28H3.48c-1.26 0-1.78-1.6-.72-2.28L12 11Z');
const check=icon('m5 12 4.4 4.4L19 6.8');
const outfits=[['dawn','初雪','立领短袖'],['iris','鸢尾','针织开衫']];
const cc=icon('M5 4.5h14A2.5 2.5 0 0 1 21.5 7v10a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 17V7A2.5 2.5 0 0 1 5 4.5ZM6.5 10h1m3 0h7M6.5 14h7m3 0h1');
const paper=icon('M3 5h18v13H3zM7 9h10M7 13h6M12 18v3M9 21h6');
const button=(id,name,svg)=>'<button id="'+id+'" title="'+name+'" aria-label="'+name+'" type="button">'+svg+'</button>';
const element=id=>document.getElementById(id);
const attribute=(el,k,v)=>{if(el.getAttribute(k)!==v)el.setAttribute(k,v)};
const asset=name=>new URL(name,import.meta.url).href;
const setText=(el,text)=>{if(el.textContent!==text)el.textContent=text};
function styles() {
  const sheet=document.createElement('link');
  sheet.rel='stylesheet';sheet.href=asset('presentation.css');
  return new Promise((resolve,reject)=>{
    sheet.onload=resolve;sheet.onerror=reject;
    document.head.append(sheet);
  });
}
export async function present(view) {
  const scene=import(asset('scene.mjs'));
  scene.catch(()=>{});
  const screen=document.createElement('section');
  screen.id='glimmerStage';screen.setAttribute('aria-label','微光');
  screen.hidden=true;
  screen.innerHTML='<img id="glimmerCover" alt=""><canvas id="glimmerCanvas" aria-label="拖动环看微光，长按引导视线"></canvas>'+
    '<div class="glimmer-brand"><i>V</i><div><strong>微光</strong><small><span class="glimmer-light"></span><span id="glimmerState"></span><span class="glimmer-level" aria-hidden="true"><b></b><b></b><b></b><b></b><b></b></span></small></div></div>'+
    button('glimmerWardrobe','衣橱',hanger+'<span>衣橱</span>')+
    '<div id="glimmerLooks" role="group" aria-label="选择服装" hidden>'+
      outfits.map(([id,name,cut],k)=>'<button type="button" aria-pressed="'+(k===0)+'" aria-label="'+name+'，'+cut+'">'+
        '<img width="46" height="46" alt="" src="'+asset(id+'.webp')+'"><span>'+name+'<small>'+cut+'</small></span>'+check+'</button>').join('')+'</div>'+
    button('glimmerLens','切换到近景',lens+'<span>近景</span>')+button('glimmerSmile','笑一笑',smile)+button('glimmerOrbit','环看',circle)+button('glimmerCaptions','显示字幕',cc)+button('glimmerBoard','查看画面',paper);
  screen.querySelector('img').src=asset('cover.webp');
  await styles();
  if(!document.querySelector('.call-page'))return;
  document.body.prepend(screen);
  const canvas=element('glimmerCanvas'),poster=element('glimmerCover'),stateLabel=element('glimmerState');
  const body=document.body;
  const color=document.querySelector('meta[name="theme-color"]'),original=color?.content;
  const desk=element('glimmerBoard'),captions=element('glimmerCaptions'),joy=element('glimmerSmile'),spin=element('glimmerOrbit');
  let stage,last={},ready=false,visible=false,disposed=false,controller,sink;
  const camera=element('glimmerLens'),shotLabel=camera.querySelector('span');
  let near=false,active=false,rotated=false,subtitles=true,failures=0,framed=false;
  // The renderer and microphone stay mounted across wardrobe and shot changes.
  let look=0;
  const menu=element('glimmerLooks'),wardrobe=element('glimmerWardrobe');
  const options=Array.from(menu.querySelectorAll('button'));
  const closetEvents=new AbortController();
  attribute(wardrobe,'aria-controls',menu.id);
  const expand=open=>{
    menu.hidden=!open;
    attribute(wardrobe,'aria-expanded',String(open));
  };
  expand(false);
  wardrobe.onclick=()=>expand(menu.hidden);
  options.forEach((choice,index)=>{
    choice.onclick=()=>{
      if(!stage?.dress(index))return;
      look=index;
      options.forEach((b,k)=>attribute(b,'aria-pressed',String(k===look)));
      expand(false);
      wardrobe.focus({preventScroll:true});
    };
  });
  const closeOutside=e=>{
    if(!menu.hidden&&!menu.contains(e.target)&&!wardrobe.contains(e.target))expand(false);
  };
  for(const event of ['pointerdown','focusin'])document.addEventListener(event,closeOutside,{capture:true,signal:closetEvents.signal});
  document.addEventListener('keydown',e=>{
    if(e.key!=='Escape'||menu.hidden)return;
    expand(false);wardrobe.focus({preventScroll:true});
  },{signal:closetEvents.signal});
  const callPage=document.querySelector('.call-page');
  const stats={phase:'idle',level:0};
  function controls(){
    const state=view.get(),inCall=state.call==='connected';
    const connected=inCall||state.call==='ending';
    const talking=inCall&&!state.outputMuted&&stats.phase==='speaking';
    const listening=inCall&&!state.muted&&stats.phase==='hearing';
    const label=!ready?'正在准备':state.call==='dialing'?'正在连接':state.call==='ending'?'通话结束中':
      !connected?stats.smiling?'开心':'在线':talking?'说话中':state.muted?'麦克风已关':
      listening?'在听':stats.phase==='thinking'?'想一想':'在听';
    setText(stateLabel,label);
    attribute(screen,'data-hands',stats.arms??'rest');
    attribute(screen,'data-look',inCall?(stats.look??'attend'):'idle');
    attribute(screen,'data-phase',!ready?'loading':talking?'speaking':listening?'hearing':'rest');
    const amp=talking||listening?Math.min(1,stats.level*1.68):0;
    if(last.amp!==amp){last.amp=amp;screen.style.setProperty('--amplitude',amp.toFixed(2))}
    if(rotated!==stats.rotated){
      rotated=stats.rotated;
      spin.innerHTML=rotated?restore:circle;
      spin.title=rotated?'回到正面':'环看';
      attribute(spin,'aria-label',spin.title);
    }
    joy.hidden=state.call!=='idle';joy.disabled=spin.disabled=camera.disabled=wardrobe.disabled=!ready;
    spin.hidden=state.call==='dialing'||(connected&&!rotated);
    captions.hidden=!connected;
    desk.hidden=!inCall||!ready||state.glimmerOpened||!(state.board?.title||state.board?.blocks?.length);
    const on=connected&&subtitles;
    attribute(captions,'aria-pressed',String(on));
    attribute(captions,'aria-label',on?'收起字幕':'显示字幕');
    captions.title=on?'收起字幕':'显示字幕';
    attribute(body,'data-glimmer-caption',on?'on':'off');
    if(on!==framed){framed=on;stage?.resize()}
  }
  function update(){
    if(disposed)return;
    const s=view.get();
    const relay=s.model==='ultra'&&s.models.find(c=>c.id===s.model)?.nativeTransport==='gateway-relay';
    const focus=ready&&relay&&!s.entry&&!s.confirmation;
    if(!!s.glimmerFocus!==focus||(s.glimmerOpened&&s.call==='idle')){
      view.set({glimmerFocus:focus,glimmerOpened:!!s.glimmerOpened&&s.call!=='idle'});
      return;
    }
    const watching=callPage.dataset.board==='true'||s.reading||!!s.entry||!!s.confirmation||!!s.lessonState;
    const next=relay&&!watching;
    if(next!==visible){
      visible=next;
      if(!visible)expand(false);
      body.classList.toggle('glimmer',visible);
      if(color)color.content=visible?'#acbdd9':original;
      screen.hidden=!visible;
      stage?.show(visible);
    }
    if(!visible)return;
    const busy=s.call!=='idle';
    if(busy!==active){
      active=busy;expand(false);
      if(active)stage?.restore();
      else subtitles=true;
      stage?.resize();
    }
    if(!s.callerCaption&&!s.transcript?.current?.length&&!s.transcript?.history?.length){
      attribute(body,'data-glimmer-words','empty');
    }else attribute(body,'data-glimmer-words','present');
    controls();
  }
  const observer=new MutationObserver(update);
  observer.observe(callPage,{attributes:true,attributeFilter:['data-board','data-history','data-camera']});
  // The real dock includes the microphone state, elapsed time and safe area.
  // A long reply must not push a subtitle through the resting fingers.
  let dockSize=0;
  const dock=new MutationObserver(()=>{
    const value=parseFloat(callPage.style.getPropertyValue('--controls-height'))||0;
    if(value===dockSize)return;
    dockSize=value;
    if(visible&&active)stage?.resize();
  });
  dock.observe(callPage,{attributes:true,attributeFilter:['style']});
  const off=view.subscribe(update);
  desk.onclick=()=>view.set({glimmerOpened:true});
  captions.onclick=()=>{subtitles=!subtitles;controls()};
  joy.onclick=()=>stage?.smile();
  spin.onclick=()=>stage?.orbit();
  const shot=value=>{
    near=value;
    const target=near?'半身':'近景';
    setText(shotLabel,target);
    camera.title='切换到'+target;
    attribute(camera,'aria-label',camera.title);
    attribute(body,'data-glimmer-shot',near?'portrait':'seated');
    stage?.closeUp(near);
  };
  camera.onclick=()=>shot(!near);
  shot(false);
  const layout=(w,h)=>{
    const safe=parseFloat(getComputedStyle(screen).paddingTop)||0;
    const base=parseFloat(getComputedStyle(screen).paddingBottom)||0;
    const dockHeight=Math.max(dockSize,base+95);
    if(w>h*1.28&&h<540)return {top:10,bottom:34,seatTop:safe+10,seatBottom:active?dockHeight+12:32,landscape:true};
    const bottom=Math.min(188,Math.max(136,h*.235))+base*.65;
    const compact=h<=685,footer=Math.max(base,compact?7:16);
    const seatTop=safe+(compact?58:65);
    const captionHeight=compact&&w<h?85:91;
    const home=footer+(compact?103:121);
    const dockFloor=Math.max(dockHeight,footer+104);
    const captionsSoon=framed||subtitles&&view.get().call==='dialing';
    const panels=captionsSoon&&w<=1140?captionHeight+26:16;
    const seatBottom=active?Math.max(home,dockFloor+panels):home;
    return {top:Math.min(h*.096,79)+safe*.64,bottom,seatTop,seatBottom,landscape:false};
  };
  function stop(){
    if(disposed)return;
    disposed=true;closetEvents.abort();off();observer.disconnect();dock.disconnect();stage?.destroy();
    view.set({glimmerFocus:false,glimmerOpened:false});
    visible=false;body.classList.remove('glimmer');screen.remove();
    if(color)color.content=original;
    delete body.dataset.glimmerShot;delete body.dataset.glimmerCaption;delete body.dataset.glimmerWords;
  }
  function start(mount){
    stage=mount({canvas,poster,layout,
      status:value=>{
        Object.assign(stats,value);
        if(visible)controls();
      },
      progress:value=>{
        if(value!==100)return;
        stage?.dress(look);
        ready=true;screen.classList.add('live');update();
        if(near)stage?.closeUp(true);
        controls();
      },
      lost(){
        ready=false;expand(false);screen.classList.remove('live');update();
        if(failures++>0){stop();return}
        // A phone may reclaim WebGL while another application has focus.
        // The call owns its context and runs continuously through recovery.
        canvas.addEventListener('webglcontextrestored',()=>{
          if(disposed)return;
          stage?.destroy();start(mount);
          if(controller)sink=stage.face(controller);
        },{once:true});
        setTimeout(()=>{if(!ready&&failures&&!document.hidden)stop()},4000);
      }
    });
    stage.show(visible);
  }
  update();
  try{start((await scene).mount)}catch{stop();return}
  return {
    get visible(){return visible},
    face(context){
      if(disposed)return;
      controller=context;
      sink=stage.face(context);
      const bridge={get spatial(){return stage?.spatial===true;}};
      for(const key of ['pcm','tail','cursor','hear','mute','clear','signal','tone'])bridge[key]=(...args)=>sink?.[key]?.(...args);
      bridge.end=()=>{sink?.end();controller=sink=null};
      return bridge;
    }
  };
}
