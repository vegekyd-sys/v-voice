// Only installed on an eligible Voice web entry. No portrait requests,
// microphone, permissions or server session until the respective user gestures.
export function installDoor({view,phone,journal,onReady,dial,stop,mute,resume,leaveVoice}){
 const app=document.querySelector('#app')
 let room,loading=false,attempt=0
 const idle=()=>{const s=view.get();return s.roomEnabled && s.call==='idle'&&!s.entry&&!s.confirmation&&!s.dial.disabled&&
   s.models.some(m=>m.id==='ultra'&&m.available&&m.nativeTransport==='gateway-relay')}
 const find=()=>app.querySelector('.call-page[data-call="idle"]:not([data-confirmation="true"]) .avatar')
 const sync=()=>{
   const face=find()
   const prev=app.querySelector('[data-room]')
   if(prev&&(prev!==face||!idle())){
     for(const attr of ['data-room','role','tabindex','aria-label','aria-haspopup'])prev.removeAttribute(attr)
   }
   if(!face||face.hasAttribute('data-room')||!idle()||!app.querySelector('#start:enabled')||face.role==='button')return
   face.dataset.room='';face.setAttribute('role','button');face.tabIndex=0
   face.setAttribute('aria-label','进入微光的 3D 房间，使用 Ultra 对话')
   face.setAttribute('aria-haspopup','dialog')
 }
 let available
 view.subscribe(()=>{const value=idle();if(available!==value){available=value;sync()}})
 new MutationObserver(sync).observe(app,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','data-call','data-confirmation']})
 async function enter(e){
   const face=e.target.closest?.('[data-room]')
   if(!face||face!==find()||loading||!idle()||room?.active||!app.querySelector('#start:enabled')||
      (e.type==='keydown'&&(!['Enter',' '].includes(e.key)||e.repeat)))return
   e.preventDefault();loading=true
   const start=performance.now()
   face.setAttribute('aria-busy','true')
   let css
   try{
    if(!room){
      const key=attempt++?'?retry='+attempt:''
      // Scope every asset to the same Voice entry. Never forward the page
      // query, fragment, sign-in parameters or bearer link.
      const asset=name=>{
        const url=new URL('./api/glimmer/'+name+key,document.baseURI)
        if(phone)url.searchParams.set('phone',phone)
        return url.href
      }
      css=document.createElement('link')
      css.rel='stylesheet';css.href=asset('room.css')
      const styled=new Promise((yes,no)=>{css.onload=yes;css.onerror=no})
      document.head.append(css)
      const poster=new Image()
      poster.fetchPriority='high';poster.src=asset(innerWidth>innerHeight?'wide.webp':'still.webp')
      const ready=poster.decode().catch(()=>{})
      const landing=new Image()
      landing.src=asset(innerWidth>innerHeight?'horizon.webp':'near.webp')
      landing.decode().catch(()=>{})
      const [world]=await Promise.all([import(asset('room.mjs')),styled])
      const channel=world.portraitChannel()
      const capture=journal?world.createStudioCapture:undefined
      room=world.createRoom({poster,landing,ready,view,capture,dial,stop,mute,resume,leaveVoice,renderReady:()=>channel.renderReady()})
      await channel.load(()=>room)
      onReady(channel,world.portraitMeaning)
    }
    if(find()===face&&idle()&&app.querySelector('#start:enabled')&&!document.hidden)room.enter(face,start)
   }catch{
     if(!room)css?.remove()
     const note=document.createElement('div')
     note.className='home-note';note.role='alert';note.textContent='房间暂时打不开，请再试一次'
     document.body.append(note)
     setTimeout(()=>note.remove(),3500)
   }finally{face.removeAttribute('aria-busy');loading=false}
 }
 app.addEventListener('click',enter)
 app.addEventListener('keydown',enter)
 sync()
}

// Keep the original board data live while the room shows the conversation.
// useSyncExternalStore needs the same snapshot until the source changes.
export function portraitView(view) {
  let previous, snapshot;
  return {
    ...view,
    get() {
      const base = view.get();
      if (previous === base) return snapshot;
      previous = base;
      const keepFace = base.glimmerFocus && base.call === 'connected' && base.board &&
        !base.glimmerOpened && !base.lessonState && !base.improv && !base.recordings?.length;
      snapshot = keepFace ? {...base, board:null} : base;
      return snapshot;
    }
  };
}
