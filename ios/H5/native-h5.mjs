import {nativeScene} from './visual-scene.mjs';
import {portraitView} from '../../lab/gpt-live-h5/room/door.mjs';
import {createWorkspaceScreen} from './workspace.mjs';
import {photoJpeg} from '../../lab/gpt-live-h5/camera-photo.mjs';
import {markedFrame} from '../../lab/gpt-live-h5/frame-mark.mjs';
// Transport adapter only. The page, React UI, CSS, Markdown, reader and Reaction
// behavior are imported from the owning H5 implementation without restyling.
import {createCallView} from '../../lab/gpt-live-h5/call-view.mjs';
import {mountCallUi} from '../../lab/gpt-live-h5/ui-bundle.mjs';
import {createContentView} from '../../lab/gpt-live-h5/content-view.mjs';
import {renderMarkdown} from '../../lab/gpt-live-h5/markdown.mjs';
import {mountChangelog} from '../../lab/gpt-live-h5/changelog.mjs';
import {mountAvatar} from '../../lab/gpt-live-h5/avatar.mjs';
import {createAvatarReactions} from '../../lab/gpt-live-h5/avatar-reactions.mjs';
import {createAvatarTelemetry} from '../../lab/gpt-live-h5/avatar-telemetry.mjs';
import {createBoardClient,createLessonGate,createSpokenCursor,spokenRate} from '../../lab/gpt-live-h5/board-client.mjs';
import {createAssetsClient} from '../../lab/gpt-live-h5/board-assets-client.mjs';
import {createFilmSound} from './film-sound.mjs';
import {createDefaultModelFollower} from './default-model.mjs';
import {speaksOf,spokenProgress,unspoken} from '../../lab/gpt-live-h5/board-scene.mjs';

let current, owner, reactions, telemetry, board, boardAssets, boardTasks = '', boardTimer, boardPhotos = new Map(), boardFollow, opened = new Set(), pendingDocument, openingDocument=false, idleCatalogOwner;
const hiddenDocument=document.createElement('div');hiddenDocument.hidden=true;document.body.append(hiddenDocument);
const view = createCallView();
const post = (action, payload = {}, callID = current?.callID ?? '') => window.webkit.messageHandlers.voice.postMessage({action,payload,callID,pageID:window.__VVoicePageID});
const send = async (action,payload) => {
  try { const result=await post(action,payload);if(result?.snapshot)receive(result.snapshot);return result; }
  catch(error){view.message(String(error.message??error),'problem');throw error;}
};
const readerWindow={get location(){return {href:current?.baseURL??'https://voice.invalid/voice/'};},matchMedia:q=>window.matchMedia(q),requestAnimationFrame:fn=>window.requestAnimationFrame(fn),getComputedStyle:el=>window.getComputedStyle(el)};
const content = createContentView(document,readerWindow,{mediaSaveLabel:()=>current?.capabilities?.mediaSave?'保存':'分享链接',onSaveMedia:async entry=>{if(current?.capabilities?.mediaSave){view.set({message:null});try{await post('saveMedia',{url:entry.url,kind:entry.kind});}catch(error){view.message(String(error.message??error),'problem');throw error;}return '已存到相册';}await send('share',{text:entry.url,title:entry.title}).catch(()=>{});},onReading:reading=>{view.set({reading});void post('reading',{reading}).catch(()=>{});if(!reading){reactions?.resume();if(pendingDocument)requestAnimationFrame(openPending);}}});
const cards=new Map();
mountCallUi(document,portraitView(view),{
  loadBoardPhoto:Object.assign(query=>loadBoardPhoto(query),{
    route:async query=>board?(await page('board-image',{query,preview:true},owner))?.route:null,
  }),
  // (Saved by the App from an address: a made thing's own, or the one a found photograph is lent out under.)
  // (`viewing`: a picture or video is being looked at large. The App is told the way it is told of a document
  // being read, and takes its settings button off the corner the view's own close button is in.
  // `film`: the sound of a video, which the App plays in time with the silent picture here; `autoSound: false`
  // and `inline: false` are for an App that cannot yet, or lets no video start by itself: build 48 and before.)
  boardWorks:{visible:(ids,page,layout)=>boardAssets?.visible(ids,page,layout),pick:(id,hold)=>boardAssets?.pick(id,hold),shown:id=>boardAssets?.shown(id),get film(){return films()?film:null;},get autoSound(){return films();},get inline(){return films();},viewing:open=>{try{Promise.resolve(post('reading',{reading:Boolean(open)})).catch(()=>{});}catch{}},save:async item=>{
    const url=/^https:/u.test(item.src)?item.src:item.id?await boardAssets?.address(item.id):'';
    if(!url)return '这张暂时存不了';
    if(current?.capabilities?.mediaSave){await post('saveMedia',{url,kind:item.kind});return '已存到相册';}
    await send('share',{text:url,title:item.name}).catch(()=>{});return '已打开分享';
  }},
  renderAssistant(target,row){
    // (While a picture is up, a delivered report stays a card: the reader would cover the picture V is talking over.)
    content.render(target,row,{auto:row.document===true&&!view.get().board,inline:true});
    if(row.callId){const card=target.querySelector('.content-card,[data-open-content]');if(card)cards.set(row.callId,card);}
    if(pendingDocument)requestAnimationFrame(openPending);
  },
  onDocumentShown:callId=>{if(!opened.has(callId)){opened.add(callId);void send('shown',{id:callId}).catch(()=>opened.delete(callId));}},
  actions:{
    dial:()=>void send('dial').catch(()=>{}),hangup:()=>void send('end').catch(()=>{}),
    redial:()=>void send('redial').catch(()=>{}),resume:()=>void send('resume').catch(()=>{}),
    mute:()=>void send('mute').catch(()=>{}),
    composerOpen:()=>view.get().composer.open,compose:open=>view.set(s=>({composer:{...s.composer,open}})),
    cameraOwner: () => owner,
    // The camera stopped sharing: a page feature, relayed by the App's `service` command (as 主动说话).
    cameraOff(id) { if (owner === id && current?.active && pageRequests()) void page('camera-off',{},id).catch(() => {}); },
    // 主动说话 while the camera is shared: a page feature, relayed by the App's `service` command.
    async setProactive(on,id) {
      if (owner !== id || !current?.active || !pageRequests()) return null;
      try { const receipt = await page('proactive',{on:on === true},id); return owner === id ? receipt?.on === true : null; }
      catch { return null; }
    },
    nativePreview: {
      start: (id,cameraID,facing) => post('cameraStart',{cameraID,facing},id),
      frame: async (id,cameraID) => (await post('cameraFrame',{cameraID},id)).jpeg,
      stop: (id,cameraID) => post('cameraStop',{cameraID},id),
      // An App that draws the camera's live picture over the page (cameraLayer) is told where.
      get layer() { return current?.capabilities?.cameraLayer === 1; },
      layout: (id,cameraID,box) => post('cameraLayout',{cameraID,...box},id),
    },
    async cameraFrame(blob,id,{still=false,kind}={}) {
      // The App relays these bytes unchanged; the frame's kind travels inside them (frame-mark.mjs).
      const jpeg = await encodePhoto(await markedFrame(blob,kind));
      if (owner !== id || !current?.active || !current.visible) return false;
      return (await post('uploadReference',{jpeg,still},id)).direct === true;
    },
    async uploadReference(file, question, onPrepared) {
      const callID = owner;
      const live = () => current?.active && owner === callID;
      let inline = false;
      try {
        if (!onPrepared) view.message('正在添加图片');
        const photo = file instanceof File ? await photoJpeg(file) : file;
        if (onPrepared) { onPrepared(photo); inline = true; }
        const encoded = await encodePhoto(photo);
        // Returning from a picker can precede the foreground / connected
        // snapshot. Wait before the first POST; never replay an uncertain ACK.
        const ready = () => current?.visible && current.canControl;
        if (live() && !ready()) {
          view.message('通话恢复后将添加图片');
          await new Promise(resolve => {
            const finish = () => { clearTimeout(timer); unsubscribe(); resolve(); };
            const timer = setTimeout(finish, 30000);
            const unsubscribe = view.subscribe(() => { if (!live() || ready()) finish(); });
          });
          if (live() && !ready()) throw Error('通话尚未恢复，请稍后重试');
        }
        if (!live()) return false;
        const receipt = await post('uploadReference', {jpeg: encoded, still:true, attachment:!question}, callID);
        if (!live()) return false;
        boardAssets?.poke();
        if (question) {
          const receipt = await post('steer', {text: question}, callID);
          if (!live()) return false;
          view.set(s => ({composer: {...s.composer, open: false}}));
          view.message(receipt.message, 'success');
        } else if (!inline || receipt.referenceSaved === false) view.message(receipt.referenceSaved === false ? '可以问这张图，暂未存入素材' : view.get().models.some(m=>m.id===view.get().model && m.directVision) ? '照片已添加，可以直接问' : '参考图已放到画布上', 'success');
        return true;
      } catch (error) {
        if (!inline && live()) view.message(error.message || '添加图片失败，请重试。', 'problem');
        return false;
      }
    },
    async steer(text){try{const receipt=await send('steer',{text});view.set(s=>({composer:{...s.composer,open:false}}));view.message(receipt.message,'success');return true;}catch{return false;}},
    async cancelTasks(){try{await send('cancel');view.message('已请求取消后台任务。','success');}catch{}},
    chooseModel:id=>{defaultModel.chosen();void send('model',{id}).catch(()=>{});},chooseGrokVoice:id=>void send('voice',{id}).catch(()=>{}),
  },
});
mountChangelog(document,window);
const avatar=mountAvatar(document,window,{owner:()=>owner,onDisplayed:event=>{if(current?.visible){telemetry?.display(event);void post('avatarDisplayed',{pictureID:event.picture}).catch(()=>{});}}});
// During a call nothing on the page is heard. A page's sound takes the phone's audio from the call: the microphone
// stops, or the call is interrupted and connected anew (production 11/22: 00:33:52 no more input after a video was
// played with sound; 01:46:42 the call was cut eight seconds after one was). Whatever is played plays silent,
// its own controls included, and the App plays its sound (film-sound.mjs) where it was to be heard: by its
// page, or because its sound button was pressed (which, on an element that is always silent, turns it over).
const films=()=>current?.capabilities?.film>=1;
const film=createFilmSound({post:payload=>post('film',payload,owner),address:media=>{
  const src=media.currentSrc||media.src;
  if(/^https:/u.test(src))return src;
  if(media.dataset.programTrack)return workspace.sound(media);
  const id=media.closest('[data-asset]')?.dataset.asset;
  return id?boardAssets?.address(id):'';
}});
const heard=new WeakSet();
const hush=event=>{
  const media=event.target;
  if(!(media instanceof HTMLMediaElement)||!current?.active)return;
  const starting=event.type==='play'||event.type==='playing';
  if(!media.muted){
    media.muted=true;
    if(event.type==='volumechange'&&heard.has(media)){heard.delete(media);film.off(media);return;}
    heard.add(media);
    if(event.type==='volumechange'&&films()&&!media.paused){void film.on(media);return;}
  }
  if(starting&&films()&&heard.has(media)&&!film.heard(media))void film.on(media);
};
for(const type of ['play','playing','volumechange','loadedmetadata'])document.addEventListener(type,hush,true);
function stopVisuals(){workspace.reset();film.stop();reactions?.dispose();reactions=null;telemetry?.close();telemetry=null;stopBoard();}
// Page features: /api/page/<name> on the service, relayed by the App's one `service` command. A new
// feature needs a service route and this page, not an App update.
const pageRequests=()=>current?.capabilities?.pageRequests>=1;
const page=(name,body,callID)=>post('service',{route:'page/'+name,body},callID);
const scene=nativeScene({view,post,send,page});
const workspace=createWorkspaceScreen({view,page,film,isCurrent:id=>owner===id&&current?.active&&current.model==='x'});
const defaultModel=createDefaultModelFollower({
  fetchDefault:callID=>page('default-model',{},callID),
  choose:async (id,callID)=>{
    const result=await post('model',{id},callID);
    if(current?.callID===callID&&!current.active&&result?.snapshot?.callID===callID)receive(result.snapshot);
  },
});
// The call board.
function stopBoard(){board?.dispose();board=null;boardAssets?.dispose();boardAssets=null;boardTasks='';clearInterval(boardTimer);boardTimer=null;boardFollow=null;boardPhotos.clear();view.set({referenceUpload:false,board:null,boardCanvas:null,boardSpoken:null,boardAssets:null});}
function loadBoardPhoto(query){
  const callID=owner;
  if(!board||typeof query!=='string')return Promise.resolve(null);
  if(!boardPhotos.has(query))boardPhotos.set(query,page('board-image',{query},callID).then(r=>{if(!(r?.data&&typeof r.type==='string'&&r.type.startsWith('image/')))return null;boardAssets?.poke();return `data:${r.type};base64,${r.data}`;}).catch(()=>null));
  return boardPhotos.get(query);
}
function startBoard(callID){
  stopBoard();
  // Only an App that relays page features (build 45 on) can show the board; older ones carry on without it.
  if(!pageRequests())return;
  const gate=createLessonGate();let failures=0,boardHad=false,spokenKey=null,spokenSince=null,audio=null;const cursor=createSpokenCursor();
  boardFollow=(scene=board?.scene)=>{
    const rows=[...view.get().transcript.history,...view.get().transcript.current].filter(row=>!row.document&&row.text?.trim()).sort((a,b)=>a.at-b.at);
    const row=rows.at(-1)?.role==='assistant'?rows.at(-1):null;
    const speaking=Boolean(row)&&view.get().voice==='speaking';
    // The App plays the audio itself and tells the page only that V is speaking, so the voice's
    // place is reckoned from when V began this reply, at the speed people speak (the same cap the
    // web uses). The caption alone arrives seconds ahead of the voice: every piece would show at once.
    // An App that reports its audio (capabilities.audioProgress) is followed exactly as the web page
    // follows its relay: the share of this reply's audio that has been heard. An older one, by time.
    if(row?.key!==spokenKey){spokenKey=row?.key??null;spokenSince=null;}
    if(speaking)spokenSince??=performance.now();
    const reached=()=>{const length=Array.from(row.text).length;
      if(audio)return cursor.index({key:row.key,textLength:length,outputBytes:audio.outputBytes,queuedBytes:audio.queuedBytes,charsPerSecond:spokenRate(row.text)});
      return spokenSince===null?0:Math.min(length,Math.ceil((performance.now()-spokenSince)/1000*spokenRate(row.text))+2);};
    return gate.view({scene,text:row?.text??'',speaking,speaksOf,unspoken,progress:()=>{const said=reached();return{...spokenProgress(scene,row.text,said),said,reply:row.key};}});
  };
  board=createBoardClient({
    isCurrent:()=>owner===callID&&current?.active,
    onScene:(scene,canvas)=>{if(owner===callID){view.set({board:scene,boardCanvas:canvas??null,boardSpoken:boardFollow?.(scene)??view.get().boardSpoken});boardAssets?.scene(scene);}},
    request:async(payload,{onEvent})=>{
      let reply;
      try{reply=await page('board',payload,callID);failures=0;boardHad=true;}
      // Not offered to this caller, or an App that does not know the board: after two refusals in a row, no board for this call.
      catch(error){if(owner===callID&&++failures>=2&&!boardHad)queueMicrotask(stopBoard);throw error;}
      for(const op of Array.isArray(reply?.ops)?reply.ops:[])onEvent(op);
    },
  });
  // The call's shelf of made things (board-assets.mjs), through the same page-feature relay.
  boardAssets=createAssetsClient({isCurrent:()=>owner===callID&&current?.active,rev:()=>board?.scene.rev??0,
    onChange:shelf=>{if(owner===callID)view.set({boardAssets:shelf});},onSync:value=>board?.sync(value),request:async body=>{
      const reply=await page('board-assets',body,callID);
      if(owner===callID && current?.active) view.set({referenceUpload:current.capabilities?.photoUpload===1 && reply.referenceUpload===true});
      return reply;
    }});
  boardTimer=setInterval(()=>{if(!boardFollow||owner!==callID)return;
    if(current?.capabilities?.audioProgress>=1&&view.get().voice==='speaking')void post('audioProgress',{},callID).then(value=>{if(Number.isFinite(value?.outputBytes)&&Number.isFinite(value?.queuedBytes))audio=value;}).catch(()=>{});const spoken=boardFollow();if(JSON.stringify(view.get().boardSpoken)!==JSON.stringify(spoken))view.set({boardSpoken:spoken});},400);
}
function startVisuals(id,room){
  stopVisuals();const callID=id;startBoard(callID);
  if(room)return;
  telemetry=createAvatarTelemetry({snapshot:()=>view.get().transcript,send:body=>post('avatarEvents',body,callID)});
  reactions=createAvatarReactions({
    request:body=>post('avatar',body,callID),current:()=>avatar.context(),apply:value=>{avatar.select(value);telemetry?.decision(value);},attend:()=>avatar.attend(),
    isCurrent:()=>owner===callID&&current?.active,isVisible:()=>current?.visible&&!document.hidden&&!view.get().reading,
  });
}
function encodePhoto(blob) {
  return new Promise((resolve,reject)=>{
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(Error('无法读取照片，请重试。'));
    reader.readAsDataURL(blob);
  });
}
function receive(snapshot){
  if(!snapshot||typeof snapshot.callID!=='string')return;
  if(snapshot.active)idleCatalogOwner=snapshot.callID;
  // Existing bridge 1 shells stop local media before publishing `ending`.
  // The remaining HTTP cleanup must not keep the phone page in the call.
  // Keep controls unavailable until the native owner is ready for another call.
  const cleaningUp=snapshot.phase==='ending';
  if(cleaningUp)snapshot={...snapshot,active:false,voice:'idle',muted:true,thinking:false,canControl:false,
    tasks:[],transcript:{history:[],current:[]},people:[],lastSpeakerID:null,listenOnly:false,notice:null,outcome:'none',homeNote:'通话已结束'};
  const changed=owner!==snapshot.callID;
  current=snapshot;
  if(changed){if(owner!==undefined)pendingDocument=null;openingDocument=false;view.set({message:null,statusText:'',statusTone:'info'});stopVisuals();content.reset();cards.clear();opened.clear();hiddenDocument.replaceChildren();owner=snapshot.callID;}
  const call=snapshot.active?(snapshot.phase==='connecting'?'dialing':snapshot.phase==='ending'?'ending':'connected'):'idle';
  document.body.dataset.callState=call;
  document.body.dataset.voiceState=snapshot.voice;
  document.body.dataset.microphoneMuted=String(snapshot.muted);
  // A room's delegated-task ordinal invalidates cached state. It does not
  // count user-facing steps. Phone progress uses its own unchanged counter.
  const tasks=snapshot.tasks.filter(t=>t.activity!=='boardApp' && t.activity!=='workspace')
    .map(t=>snapshot.scene?.admitted&&t.activity==='background'?{...t,step:0}:t);
  const work=snapshot.tasks.filter(t=>t.activity==='workspace');
  document.body.dataset.avatarState=tasks.length>1?'very-busy':tasks.length?'busy':'idle';
  let entry=null;
  if(!snapshot.bound)entry={kind:'link',title:'绑定一个会话',description:'从飞书或网页电话获取绑定链接，再到右上角设置绑定。'};
  // The v1 native bridge already carries the room roster and row decisions.
  // Rebuild the shared view on every snapshot, including after a WK reload.
  const people=snapshot.people;
  const roster=people.filter(p=>p.id.startsWith('room:'));
  const ordinal=id=>id?.startsWith('room:')?Number(id.slice(5)):undefined;
  const primary=ordinal(roster.find(p=>p.label==='你')?.id);
  const listening=snapshot.active && roster.length ? {
    room:true,people:roster.length,primary,reference:primary?'matched':'waiting',
    active:ordinal(snapshot.lastSpeakerID),missed:[],
    listeningRows:snapshot.transcript.history.filter(r=>r.listenOnly && r.speakerId?.startsWith('room:')).length,
  } : null;
  const notice=snapshot.notice?{...snapshot.notice,at:Date.now()}:null;
  scene.receive(snapshot);
  if(snapshot.active&&call!=='dialing'&&!board&&!reactions)startVisuals(snapshot.callID,scene.open&&snapshot.scene?.calling);
  view.set({nativeSettings:true,directVision:snapshot.capabilities?.photoUpload===1,nativeCamera:snapshot.capabilities?.cameraPreview===1, cameraForeground:snapshot.visible,accessContext:snapshot.accessContext??null,entrySummary:snapshot.entrySummary,call,voice:snapshot.voice,thinkingAt:snapshot.thinking?Date.now():null,callStartedAt:snapshot.startedAt,
    muted:snapshot.muted,models:snapshot.models,roomEnabled:snapshot.scene?.v===1,model:scene.open&&snapshot.scene?.model||snapshot.model,modelDisabled:snapshot.active||cleaningUp,
    grok:snapshot.grok,entry,dial:{disabled:!snapshot.bound||cleaningUp,label:'和 V 通话'},stopLabel:call==='dialing'?'取消拨号':'结束通话',
    // A bound App at rest says nothing under the model, as on the web (the App's own word for it is 就绪).
    badge:snapshot.bound&&snapshot.phase!=='connecting'?'可以拨号':snapshot.badge,homeNote:snapshot.active?null:snapshot.homeNote,homeNoteTone:snapshot.phase==='failed'?'error':'info',
    tasks,work,cancelEnabled:tasks.length>0,transcript:snapshot.transcript,
    // The caller's words while still speaking; an older App sends none and nothing shows.
    callerCaption:typeof snapshot.callerCaption==='string'&&snapshot.active?snapshot.callerCaption:'',
    listening,speaker:{multi:people.length>0,people,lastSpeakerId:snapshot.lastSpeakerID,listenOnly:snapshot.listenOnly,status:notice},
    composer:{...view.get().composer,enabled:snapshot.canControl,open:snapshot.active&&view.get().composer.open},
  });
  if(call==='connected' && snapshot.model==='x')workspace.sync(snapshot.callID,snapshot.tasks);
  if(!snapshot.active){pendingDocument=null;openingDocument=false;stopVisuals();content.reset();cards.clear();hiddenDocument.replaceChildren();}
  avatar.show(tasks.at(-1)?.activity??'idle');
  board?.update({snapshot:snapshot.transcript});
  // A tool starting or ending may have put something on the shelf.
  {const key=tasks.map(task=>task.id??task.callId??task.activity??'').join('|')+'#'+snapshot.transcript.history.length;if(key!==boardTasks){boardTasks=key;boardAssets?.poke();}}
  reactions?.update({snapshot:snapshot.transcript,activity:tasks.at(-1)?.activity??'idle',taskOutcome:tasks.length?'pending':snapshot.outcome});
  document.body.dataset.nativeOwner=snapshot.callID;
  document.body.dataset.nativeReady='true';
  refreshIdleCatalog();
  if(!scene.open)defaultModel.observe(snapshot);
}
function refreshIdleCatalog(){
  const id=idleCatalogOwner;
  if(!id||current?.callID!==id||current.active||current.phase==='ending'||!current.bound||!current.visible||document.hidden)return;
  // A cold Action Button call can make the initial bridge handshake happen
  // while active, when native catalog refresh is intentionally skipped. Repeat
  // the existing bridge-1 handshake once after the call, without reloading the
  // page or adding a status request to the dialing path.
  idleCatalogOwner=undefined;
  void post('ready',{bridgeVersion:1},id).then(result=>{
    if(current?.callID===id&&!current.active&&result?.snapshot?.callID===id)receive(result.snapshot);
  }).catch(()=>{});
}
async function openPending(){
  if(!pendingDocument||document.hidden||openingDocument||view.get().reading)return;
  const id=pendingDocument,ownOwner=owner,card=cards.get(id);
  if(card?.isConnected){pendingDocument=null;card.click();return;}
  const request={owner:ownOwner,id};openingDocument=request;
  try{
    const item=await post('document',{id},ownOwner);
    if(openingDocument!==request||owner!==ownOwner||!current?.active||pendingDocument!==id||document.hidden)return;
    content.render(hiddenDocument,{key:'deep-link-'+id,callId:id,role:'assistant',speaker:'V · 完整方案',document:true,complete:true,text:item.text});
    const target=hiddenDocument.querySelector('.content-card');
    if(target){pendingDocument=null;target.click();requestAnimationFrame(()=>void send('shown',{id}).catch(()=>{}));}
  }catch{if(openingDocument===request&&owner===ownOwner&&current?.active&&pendingDocument===id){pendingDocument=null;view.message('这份内容已清除。','problem');}}
  finally{if(openingDocument===request){openingDocument=false;if(pendingDocument&&pendingDocument!==id)requestAnimationFrame(openPending);}}
}
window.VVoiceH5={receive,openDocument(id){pendingDocument=id;if(view.get().reading)document.getElementById('readerBack').click();else requestAnimationFrame(openPending);},showConversation(){pendingDocument=null;if(view.get().reading)document.getElementById('readerBack').click();},stopMedia(){for(const media of document.querySelectorAll('audio,video'))media.pause();}};
document.addEventListener('visibilitychange',()=>{if(document.hidden){window.VVoiceH5.stopMedia();void telemetry?.flush();}else{reactions?.resume();refreshIdleCatalog();requestAnimationFrame(openPending);}});
window.addEventListener('pagehide',stopVisuals);
// H5's Markdown download uses a blob URL; pass the same bytes to the iOS share UI.
document.getElementById('readerDownload').addEventListener('click',event=>{
  const href=event.currentTarget.href;if(!href.startsWith('blob:'))return;
  event.preventDefault();void fetch(href).then(r=>r.text()).then(text=>send('share',{text,title:document.getElementById('readerTitle').textContent})).catch(()=>{});
});
void send('ready',{bridgeVersion:1}).catch(()=>{});
