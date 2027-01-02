import {installDoor} from '../../lab/gpt-live-h5/room/door.mjs';

// Observe displayable text once. Native sends whole snapshots, the director
// expects incremental assistant fragments and one final row per turn.
export function sceneLines(emit, {set=setTimeout,cancel=clearTimeout}={}) {
  let seen=new Map(), caption='', speaking=false, withdrawal;
  function finish() {
    cancel(withdrawal);withdrawal=undefined;speaking=false;
  }
  function update(snapshot, visible) {
    const next=new Map();
    const {history,current}=snapshot.transcript;
    const fresh=snapshot.callerCaption || '';
    // A blank draft and the committed user row can be delivered in either
    // order. Never cancel a real decision or pop that turn from the context.
    if (!visible || snapshot.muted) finish();
    for (const row of [...history,...current]) {
      if (row.document || row.listenOnly || !row.text || !['user','assistant'].includes(row.role)) continue;
      const prior=seen.get(row.key);
      next.set(row.key,row);
      if (!visible || prior?.complete || (prior?.text===row.text && !row.complete)) continue;
      if (row.role==='user' && row.complete) finish();
      if (row.role==='assistant' && speaking && !fresh) {
        finish();emit({type:'input.speech.ignored'});
      }
      let text=row.text;
      if (!row.complete && row.role==='assistant' && prior && text.startsWith(prior.text)) text=text.slice(prior.text.length);
      if (text) emit({type:'transcript',role:row.role,text,final:!!row.complete},snapshot.muted);
    }
    seen=next;
    if (fresh!==caption && visible && !snapshot.muted) {
      if (fresh) {
        cancel(withdrawal);
        if (!speaking) emit({type:'input.speech.started'});
        speaking=true;
        emit({type:'input.caption',text:fresh});
      } else if (speaking) {
        withdrawal=set(()=>{finish();emit({type:'input.speech.ignored'});},180);
      }
    }
    caption=fresh;
  }
  return {update,dispose:finish};
}

// This clock never plays audio. Use the actual player cursor, including cuts,
// rather than elapsed wall time or downloaded bytes. Only V's output is read.
export function scenePlayback(sink, meaning, now) {
  let epoch;
  return frame => {
    if (epoch !== frame.epoch) {
      if (epoch !== undefined) meaning.receive({type:'audio.clear'});
      epoch = frame.epoch;
      sink.clear(epoch);
    }
    if (frame.pcm) sink.pcm(epoch,frame.offset,Uint8Array.from(atob(frame.pcm), c=>c.charCodeAt(0)));
    sink.cursor(epoch,frame.played,now(),frame.playing);
    if (frame.tail) sink.tail(epoch);
  };
}

export function nativeScene({view,post,send,page}) {
  let installed=false, channel, director, current, session, shown=false;
  const active = () => !!current?.active && current.scene?.calling && current.scene.admitted && channel?.inRoom;
  const visible = () => !!current?.visible && !document.hidden && channel?.visible;
  const ready = () => active() && visible() && view.get().call==='connected';
  function report() {
    const open=!!channel?.inRoom;
    if (shown===open) return;
    shown=open;
    void post('sceneVisibility',{open}).catch(()=>{ if(shown===open) shown=!open; });
  }
  // The room compares the focus flag with a Boolean on its first visit.
  // Establish it before entry so Swift hides Settings on that first tap.
  view.set({glimmerFocus:false,glimmerOpened:false});
  view.subscribe(report);

  function attach(owner) {
    const clock = {state:'running',outputLatency:0,get currentTime(){return performance.now()/1000;}};
    const sink=channel.attach(clock,body=>page('studio-events',body.erase===true?{erase:true}:{events:body.events},owner),{
      ready, send:body=>page('studio-body',{body},owner)
    });
    const meaning=director({sink,active,visible,request:ctx=>post('avatar',ctx,owner)});
    const consume=scenePlayback(sink,meaning,()=>clock.currentTime);
    const lines=sceneLines((event,muted)=>meaning.receive(event,muted));
    let timer,closed=false,reading=false,muted;
    async function sample() {
      clearTimeout(timer);timer=undefined;
      if(closed || reading || !active() || !current.visible || document.hidden) return;
      reading=true;
      try {
        const frame=await post('scenePlayback',{},owner);
        if (!closed && active() && current.visible && !document.hidden) consume(frame);
      } catch { /* Playback and capture stay native even when this page sleeps. */ }
      finally {
        reading=false;
        if(!closed && active() && current.visible && !document.hidden) timer=setTimeout(sample,40);
      }
    }
    document.addEventListener('visibilitychange',sample);
    return {owner,
      update(snapshot) {
        if(snapshot.muted!==muted){
          muted=snapshot.muted;sink.mute(muted);
          if(muted)meaning.mute();
        }
        lines.update(snapshot,visible());
        if(!timer || !snapshot.visible)void sample();
      },
      end() {
        closed=true;clearTimeout(timer);
        document.removeEventListener('visibilitychange',sample);
        lines.dispose();meaning.dispose();sink.end();
      }
    };
  }
  function end(){session?.end();session=null;}
  window.addEventListener('pagehide',end);
  return {
    get open(){return !!channel?.inRoom;},
    receive(snapshot) {
      current=snapshot;
      if(!installed && snapshot.scene?.v===1){
        installed=true;
        const control=action=>current?.scene?.calling?send(action).catch(()=>{}):Promise.resolve();
        installDoor({view,journal:!!snapshot.scene.journal,
          onReady:(sink,meaning)=>{channel=sink;director=meaning;},
          dial:()=>send('dial',{scene:1}),
          mute:()=>control('mute'),resume:()=>control('resume'),stop:()=>control('end'),leaveVoice:end});
      }
      // A separate Action Button call retains the normal call interface.
      if(channel?.inRoom && (!snapshot.scene?.v || snapshot.active && !snapshot.scene.calling) && history.state?.vRoom)history.back();
      if(session && (!active() || session.owner!==snapshot.callID))end();
      if(active()) {
        session ??= attach(snapshot.callID);
        session.update(snapshot);
      }
    }
  };
}
