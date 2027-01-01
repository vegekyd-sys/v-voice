// Existing App builds carry task ids on the native channel. Fetch a screen
// once on demand via the call-bound page bridge. No polling or dial work.
export function createWorkspaceScreen({page,view,film,isCurrent}) {
  let call;
  function reset() {
    call=null;
    view.set({boardApp:null,work:[]});
  }
  const current=c=>call===c && isCurrent(c.id);
  async function media(c,asset,signal) {
    const chunks=[];
    let offset=0, length;
    do {
      if(signal.aborted || !current(c)) throw Error('通话已结束');
      const {bytes,mime,total}=await page('board-media',{id:asset.id,offset},c.id);
      if(signal.aborted || !current(c) || typeof bytes!=='string' || !bytes ||
          !Number.isSafeInteger(total) || (length!==undefined && total!==length) ||
          mime!==asset.mime) throw Error('媒体不可用');
      const chunk=Uint8Array.from(atob(bytes),ch=>ch.charCodeAt(0));
      length=total;
      offset+=chunk.length;
      if(!chunk.length || offset>length) throw Error('媒体不完整');
      chunks.push(chunk);
    } while(offset<length);
    return new Blob(chunks,{type:asset.mime});
  }
  async function present(c,id) {
    let sent=false;
    const valid=()=>current(c) && c.live.has(id);
    const reply=result=>{
      if(!valid() || sent) return;
      sent=true;
      void page('board-app',{id,receipt:result},c.id).catch(()=>{});
    };
    try {
      const {event}=await page('board-app',{id},c.id);
      if(!valid() || event?.id!==id) return;
      if(event.action==='open' && event.asset) {
        event.loadAsset=signal=>media(c,event.asset,signal);
        event.film=film;
      }
      view.boardEvent(event,reply,performance.now());
    } catch { reply({shown:false,error:'screen-unavailable'}); }
  }
  function sync(id,tasks) {
    if(!isCurrent(id)) return;
    if(call?.id!==id) call={id,live:new Set(),draft:null};
    const operations=tasks.filter(t=>t.activity==='boardApp');
    const previous=call.live;
    call.live=new Set(operations.map(t=>t.callId));
    if(call.draft && !call.live.has(call.draft)) {
      view.boardEvent({action:'discard',id:call.draft});
      call.draft=null;
    }
    for(const task of operations) {
      const {callId,stage}=task;
      if(previous.has(callId)) continue;
      if(stage==='preparing' || stage==='reading') {
        call.draft=callId;
        view.boardEvent({action:'preparing',id:callId,reading:stage==='reading'});
      } else void present(call,callId);
    }
  }
  // Keep the URL confined to the trusted shell and the native engine.
  // Pausing and resuming the same track reuses the App's decoded file.
  const tracks=new WeakMap();
  async function sound(element) {
    const c=call, id=element.dataset.programTrack;
    if(!c || !current(c) || !id) return '';
    if(!tracks.has(element)) {
      const request=page('board-media',{id,sound:true},c.id).then(result=>current(c)?result.url:'');
      tracks.set(element,request);
      try { await request; } catch { tracks.delete(element); return ''; }
    }
    return tracks.get(element);
  }
  return {sync,reset,sound};
}
