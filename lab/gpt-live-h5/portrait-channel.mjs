// The portrait is an optional sink. It never blocks dial, playout, capture,
// acknowledgements or interruption. The view is loaded only after login.
// Keep the scene feed and its playback cursor intact. Only the presentation
// waits for a tap. Ordinary Voice, cameras, explicit lessons and live shows
// retain their own layouts. useSyncExternalStore requires stable snapshots.
import {spatialCue} from './portrait-space.mjs';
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
export function portraitChannel() {
  let stage, current, pending;
  const invoke = (fn, ...args) => {
    try { return fn?.(...args); } catch { return undefined; }
  };
  function load(createStage) {
    if (!pending) pending = Promise.resolve().then(createStage).then(value => {
      stage = value;
      current?.bind();
    }).catch(() => { pending = null; });
    return pending;
  }
  function attach(context) {
    current?.end();
    let sink, muted = false, epoch = 0;
    const session = {
      get spatial(){return sink?.spatial===true;},
      bind() {
        if (current !== session || sink) return;
        sink = invoke(stage?.face, context);
        if (sink) { invoke(sink.clear, epoch); invoke(sink.mute, muted); }
      },
      pcm(e, written, bytes) { if (sink && epoch === e) invoke(sink.pcm, e, written, bytes); },
      cursor(e, consumed, at, playing) { if (sink && epoch === e) invoke(sink.cursor, e, consumed, at, playing); },
      tail(e) { if (sink && epoch === e) invoke(sink.tail, e); },
      hear(level, enabled, crossings, samples) { if (sink) invoke(sink.hear, level, enabled, crossings, samples); },
      // Only a closed set of visual cues and tone summaries cross this boundary.
      signal(value) { if (sink) invoke(sink.signal,value); },
      tone(role) { return invoke(sink?.tone,role); },
      mute(on) { muted = on; invoke(sink?.mute, on); },
      clear(e) { epoch = e; invoke(sink?.clear, e); },
      end() {
        if (current === session) current = null;
        invoke(sink?.end); sink = null;
      }
    };
    current = session;
    session.bind();
    return session;
  }
  return { load, attach, get visible() { return Boolean(stage?.visible); } };
}

// A per-call companion for the personal Ultra portrait. Only this display
// path ever sees the selected expression. There is no call-control callback.
const handCues=new Set(['offer','answer','balance','heart','listen','wave','point','ease','rest']);
const listeningCues=new Set(['listen','heart','ease']);
export function portraitMeaning({sink,request,active,visible,observe=()=>{},
  now=()=>performance.now(),set=setTimeout,cancel=clearTimeout}) {
  let generation=0,closed=false,revision=0,lastAt=-Infinity;
  let pending=null,afterUser=null,timer=null,flight=null,partialTimer=null;
  let open=false,began=0,user='',answer='',captionAt=-Infinity;
  let speaker='',interim='',assistantAt=-Infinity,lastUser=null,lastTone;
  const history=[];
  const usable=()=>!closed&&active()&&visible();
  const send=cue=>{try{sink.signal(cue);}catch{/* animation can be absent */}};
  const keep=(role,text)=>{
    history.push({role,text});
    if(history.length>3)history.shift();
  };
  function drop(){
    generation++;
    cancel(timer);cancel(partialTimer);timer=partialTimer=null;
    pending=afterUser=null;flight?.controller.abort();flight=null;
  }
  function begin(){
    if(open)return;
    drop();open=true;began=now();user=answer=interim='';speaker='user';
    captionAt=assistantAt=-Infinity;lastUser=null;lastTone=undefined;
    send({kind:'listen'});
  }
  function aside(){
    drop();open=false;user=interim=answer='';speaker='';
    if(lastUser&&history.at(-1)===lastUser)history.pop();
    lastUser=null;lastTone=undefined;
    send({kind:'aside'});
  }
  function schedule(wait=0){
    cancel(timer);
    if(!pending||flight||closed)return;
    timer=set(run,Math.max(0,wait,lastAt+425-now()));
  }
  function queue(role,text,partial,wait=0){
    if(!text||!usable())return;
    const next={role,partial,text,turns:[...history,{role,text}],stamp:now(),tone:role==='user'?lastTone:undefined};
    if(role==='assistant'&&pending?.role==='user'){afterUser=next;return;}
    pending=next;
    schedule(wait);
  }
  async function run(){
    timer=null;
    if(!pending||flight)return;
    if(!usable()){pending=afterUser=null;return;}
    const item=pending;
    pending=afterUser;afterUser=null;
    if(now()-item.stamp>1950){schedule();return;}
    const id=++revision,owner=generation,controller=new AbortController();
    const {role,turns,partial}=item;
    lastAt=now();
    if(role==='assistant')assistantAt=lastAt;
    if(partial&&role==='user')interim=item.text;
    flight={controller,item};
    const end=set(()=>controller.abort(),2150);
    try{
      const spatial=sink.spatial===true;
      const tone=role==='user'?item.tone:sink.tone?.(role);
      observe({phase:'requested',role,partial,id,tone});
      const result=await request({glimmer:true,turns,partial,revision:id,tone,...(spatial?{spatial:true}:{})},{signal:controller.signal});
      if(owner!==generation||controller.signal.aborted||!usable()||result?.revision!==id)return;
      if(!result.look){
        observe({phase:'unavailable',id,role,reason:result?.reason});
        if(partial&&role==='user')interim='';
        return;
      }
      // While the recognizer is still revising, defer strong physical
      // gestures until the caller finishes that thought.
      if(partial&&role==='user'&&(!open||!user.startsWith(item.text)))return;
      if(role==='assistant'&&open)return;
      const gesture=!spatial&&handCues.has(result.gesture)&&(role==='assistant'||(listeningCues.has(result.gesture)&&(!partial||result.gesture==='listen')))
        ? result.gesture : 'rest';
      if(spatial!==(sink.spatial===true))return;
      const motion=spatial?{space:spatialCue(result.space,role,partial)}:{gesture};
      const cue={kind:'meaning',role,look:result.look,...motion,movement:partial?'still':result.movement,
        partial,revision:id};
      send(cue);
      observe({phase:'applied',role,partial,id,look:result.look,...motion,ms:Math.round(now()-lastAt)});
    }catch{
      if(owner===generation&&!closed)observe({phase:'unavailable',id,role,reason:'transport'});
    }finally{
      cancel(end);
      if(flight?.controller===controller){flight=null;schedule();}
    }
  }
  function caption(text){
    if(!open||!text||text===user)return;
    lastTone=sink.tone?.('user')??lastTone;
    if(user&&!text.startsWith(user)){
      cancel(partialTimer);partialTimer=null;
      if(pending?.partial||flight?.item.partial)drop();
      if(interim&&!text.startsWith(interim)){interim='';captionAt=-Infinity;send({kind:'revise'});}
    }
    user=text;
    // One short, stable phrase at a time. Long continuations can change
    // direction, but fragmented partials should not request a pose per token.
    if(user.length<5||now()-captionAt<1510||partialTimer!=null)return;
    const fragment=user;
    partialTimer=set(()=>{
      partialTimer=null;
      if(!open||!user.startsWith(fragment)||!usable())return;
      captionAt=now();queue('user',user,true);
    },Math.max(246,began+460-now()));
  }
  function receive(event,muted){
    if(closed||!active()||event.prior)return;
    switch(event.type){
      case 'input.speech.started': if(!muted)begin();return;
      case 'input.caption':
        if(!muted&&typeof event.text==='string')caption(event.text.trim().slice(-220));
        return;
      case 'input.speech.ignored':aside();return;
      case 'input.speech.stopped':
        if(event.recognized===false){aside();return;}
        send({kind:'settle'});return;
      case 'audio.clear':
        afterUser=null;
        if(flight?.item.role==='assistant')drop();
        else if(pending?.role==='assistant'){cancel(timer);timer=null;pending=null;}
        answer='';assistantAt=-Infinity;
        send({kind:event.reason==='response-replaced'?'replacement':'cut'});
        return;
      case 'transcript':break;
      default:return;
    }
    if(typeof event.text!=='string')return;
    const text=event.text.trim().slice(-220);
    if(!text)return;
    if(event.role==='user'){
      if(!event.final){if(!muted)caption(text);return;}
      if(!open&&!event.typed&&muted)return;
      if(!open)begin();
      lastTone=event.typed?undefined:(sink.tone?.('user')??lastTone);
      if(interim&&!text.startsWith(interim))send({kind:'revise'});
      drop();open=false;user=answer=interim='';speaker='user';
      send({kind:'settle'});
      queue('user',text,false);
      keep('user',text);lastUser=history.at(-1);
      return;
    }
    if(event.role!=='assistant'||open)return;
    const first=speaker!=='assistant';
    speaker='assistant';lastUser=null;
    answer=(event.final?text:answer+event.text).slice(-220);
    // A final caller reaction may still be in flight at the start of audio.
    // Let it land before cueing the reply, then keep a phrase-sized interval.
    const waiting=afterUser??pending;
    if(waiting?.role==='assistant'){
      // Accumulate the actual phrase while waiting for the current request
      // slot. Do not debounce again on each incremental token.
      waiting.text=answer;
      waiting.turns[waiting.turns.length-1]={role:'assistant',text:answer};
      waiting.partial=!event.final;
      waiting.stamp=now();
    }else if(first||now()-assistantAt>=2700){
      if(event.final||answer.length>=7)queue('assistant',answer,!event.final,event.final?0:125);
    }
    if(event.final){keep('assistant',answer);answer='';}
  }
  return {
    receive(event,muted=false){try{receive(event,muted);}catch{/* never block relay */}},
    mute(){if(open)aside();},
    dispose(){closed=true;drop();history.length=0;lastUser=null;user=answer=interim='';}
  };
}
