import React, {useEffect, useRef, useState} from 'react';
import {frameJpeg, cameraPicture, encodeFrame, pictureSignature, createPacedFramePlanner} from '../camera-photo.mjs';

function FlipIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 10a9 9 0 0 1 15-5l2 2M20 3v4h-4M21 14a9 9 0 0 1-15 5l-2-2M4 21v-4h4"/></svg>;
}

// The caller's last choice for V speaking up on its own while the camera is shared (this browser or App page).
const PROACTIVE_STORAGE = 'v.camera.proactive';
const storedProactive = () => { try { return localStorage.getItem(PROACTIVE_STORAGE) === '1'; } catch { return false; } };
const storeProactive = on => { try { localStorage.setItem(PROACTIVE_STORAGE, on ? '1' : '0'); } catch {} };

// 主动说话: with the camera shared, V speaks up on its own when what it sees changes ("read the digits I hold
// up", then only the camera). A switch of the call's model (trait proactiveSpeech), on only while sharing:
// the service turns it on when the caller does, and off again when the camera closes.
function useProactive(setProactive, owner, sharing) {
  const [on, setOn] = useState(false), [pending, setPending] = useState(false);
  const live = useRef(false), shown = useRef(false);
  const ask = async want => {
    setPending(true);
    try {
      const next = await setProactive(want, owner);
      if (next !== true && next !== false) return null;
      live.current = next;
      // (Switched on as the camera was closing: off again.)
      if (!shown.current) { if (next) { live.current = false; void setProactive(false, owner); } return null; }
      setOn(next);
      return next;
    } finally { if (shown.current) setPending(false); }
  };
  useEffect(() => {
    if (!setProactive || !sharing) return;
    shown.current = true;
    if (storedProactive()) void ask(true);
    return () => {
      shown.current = false;
      if (live.current) { live.current = false; void setProactive(false, owner); }
    };
  }, [setProactive, owner, sharing]);
  // Switched on, V starts a new conversation turn: what to watch for is said after it (seedrealtime-provider.mjs setProactive).
  const [hint, setHint] = useState(false);
  useEffect(() => { if (!hint) return; const id = setTimeout(() => setHint(false), 6000); return () => clearTimeout(id); }, [hint]);
  const toggle = async () => {
    if (pending) return;
    const next = await ask(!on);
    if (next !== null) storeProactive(next);
    setHint(next === true);
  };
  return {on, pending, toggle, hint};
}

export function Camera({onPhoto, onClose, onFrame, nativePreview, owner, setProactive, result}) {
  const video = useRef(null), canvas = useRef(null), latest = useRef(null), nextDevice = useRef(null);
  const lastFrameRequest = useRef(0), nativeFrameAt = useRef(0), currentCamera = useRef('');
  const close = useRef(onClose), capturePending = useRef(false), generation = useRef(0);
  close.current = onClose;
  const [lens,setLens] = useState({facing:'environment',deviceId:''});
  const [ready,setReady] = useState(false), [canFlip,setCanFlip] = useState(false);
  const [mirrored,setMirrored] = useState(false), [error,setError] = useState('');
  const mirrorPreview=useRef(false);
  mirrorPreview.current=mirrored;
  const [delivered,setDelivered] = useState(false), [preview,setPreview] = useState('');
  const proactive = useProactive(onFrame ? setProactive : undefined, owner, Boolean(onFrame));
  const proactiveOn=useRef(false);
  proactiveOn.current=proactive.on;

  useEffect(() => {
    const cameraID = crypto.randomUUID();
    currentCamera.current = cameraID;
    let closed = false, stream, timer, stopDrawing;
    setReady(false); setDelivered(false); setError(''); latest.current = null;
    async function refresh() {
      try {
        const jpeg = await nativePreview.frame(owner,cameraID);
        if (closed) return;
        if (jpeg) {
          latest.current = new Blob([Uint8Array.from(atob(jpeg),c=>c.charCodeAt(0))],{type:'image/jpeg'});
          nativeFrameAt.current=Date.now();
          setMirrored(lens.facing === 'user');
          setPreview('data:image/jpeg;base64,' + jpeg);
          setReady(true);
        }
        // Under the App's live layer this picture is only what is shared and shown at the edges.
        timer = setTimeout(refresh,nativePreview.layer ? 1000 : 500);
      } catch { if (!closed) { setReady(false); setError('相机画面已中断'); setDelivered(false); } }
    }
    async function open() {
      try {
        if (nativePreview) {
          const result = await nativePreview.start(owner,cameraID,lens.facing);
          if (closed) return;
          setCanFlip(result?.canFlip === true);
          void refresh();
          return;
        }
        const selection = lens.deviceId ? {deviceId:{exact:lens.deviceId}} : {facingMode:{ideal:lens.facing}};
        // Large enough that the viewfinder's 3:4 part of the picture still makes a 1280 px sharp frame (camera-photo.mjs DETAIL_FRAME_EDGE).
        stream = await navigator.mediaDevices.getUserMedia({video:{width:{ideal:1920},height:{ideal:1080},...selection},audio:false});
        if (closed) { stream.getTracks().forEach(track=>track.stop()); return; }
        const element = video.current;
        element.srcObject = stream;
        await element.play();
        if (closed) return;
        const settings = stream.getVideoTracks()[0].getSettings();
        // WebKit may briefly center the new native video layer at its intrinsic
        // size after a lens switch. Paint decoded frames into our own stage;
        // its backing image survives until the other lens actually has pixels.
        const surface = canvas.current, ctx = surface.getContext('2d', {alpha:false});
        let painted = false;
        function draw() {
          if (closed) return;
          if (element.readyState >= 2 && element.videoWidth && element.videoHeight) {
            const scale = Math.min(1, 960 / Math.max(element.videoWidth,element.videoHeight));
            const width = Math.round(element.videoWidth * scale), height = Math.round(element.videoHeight * scale);
            if (surface.width !== width) surface.width = width;
            if (surface.height !== height) surface.height = height;
            ctx.drawImage(element,0,0,width,height);
            if (!painted) {
              painted = true;
              setMirrored((settings.facingMode || lens.facing) === 'user');
              setReady(true);
            }
          }
          if (element.requestVideoFrameCallback) {
            const id = element.requestVideoFrameCallback(draw);
            stopDrawing = () => element.cancelVideoFrameCallback(id);
          } else {
            const id = requestAnimationFrame(draw);
            stopDrawing = () => cancelAnimationFrame(id);
          }
        }
        draw();
        const devices = await navigator.mediaDevices.enumerateDevices().catch(()=>[]);
        if (closed) return;
        const cameras = devices.filter(device=>device.kind === 'videoinput');
        const current = cameras.findIndex(device=>device.deviceId === settings.deviceId);
        const next = cameras[(Math.max(0,current) + 1) % cameras.length];
        nextDevice.current = settings.facingMode ? '' : next?.deviceId;
        setCanFlip(cameras.length > 1);
      } catch { if (!closed) { setDelivered(false); setError('无法打开摄像头，请检查相机权限'); } }
    }
    const hide = () => { if (document.hidden) close.current(); };
    const dismiss = event => { if (event.key === 'Escape') close.current(); };
    const leave = () => close.current();
    document.addEventListener('visibilitychange',hide);
    document.addEventListener('keydown',dismiss);
    window.addEventListener('pagehide',leave);
    void open();
    return () => {
      closed = true; generation.current++; latest.current = null;
      clearTimeout(timer);
      stopDrawing?.();
      stream?.getTracks().forEach(track=>track.stop());
      if (nativePreview) void nativePreview.stop(owner,cameraID).catch(()=>{});
      document.removeEventListener('visibilitychange',hide);
      document.removeEventListener('keydown',dismiss);
      window.removeEventListener('pagehide',leave);
    };
  }, [owner,nativePreview,lens]);

  // The App's live layer (cameraLayer): where the camera is on the page, with its buttons cut out, every
  // frame it changes; hidden while anything else on the page lies over the camera.
  const section = useRef(null);
  useEffect(() => {
    if (!nativePreview?.layer || !ready) return;
    const cameraID = currentCamera.current;
    let stopped = false, frameId, last = '', failures = 0;
    const tick = () => {
      if (stopped) return;
      const el = section.current, box = el?.getBoundingClientRect();
      if (el && box) {
        const round = n => Math.round(n * 2) / 2;
        const inside = (x,y) => { const top = document.elementFromPoint(x,y); return !top || el.contains(top); };
        const visible = !document.hidden && box.width > 2 && box.height > 2 &&
          [[0.5,0.5],[0.15,0.15],[0.85,0.15],[0.15,0.85],[0.85,0.85]].every(([fx,fy]) => inside(box.left + box.width*fx, box.top + box.height*fy));
        const holes = [...el.querySelectorAll('.camera-top button,.camera-message,.camera-hint,.camera-actions button,.camera-result')].slice(0,8).map(item => {
          const r = item.getBoundingClientRect(), radius = parseFloat(getComputedStyle(item).borderTopLeftRadius) || 0;
          return [round(r.left),round(r.top),round(r.width),round(r.height),Math.min(radius,r.height/2)];
        });
        const layout = {rect:[round(box.left),round(box.top),round(box.width),round(box.height)],radius:parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0,holes,visible};
        const key = JSON.stringify(layout);
        if (key !== last) {
          last = key;
          nativePreview.layout(owner,cameraID,layout).then(() => { failures = 0; }, () => { last = ''; if (++failures > 5) stopped = true; });
        }
      }
      frameId = requestAnimationFrame(tick);
    };
    tick();
    return () => { stopped = true; cancelAnimationFrame(frameId); };
  }, [ready,owner,nativePreview,lens]);
  // What is taken, as a photo or a live frame, is what the viewfinder shows: the middle of the camera's
  // picture in the viewfinder's own shape (it fills the frame, object-fit: cover).
  const shape = () => { const box = section.current?.getBoundingClientRect(); return box?.width && box?.height ? box.width / box.height : 0; };
  const cropped = async blob => { const bitmap = await createImageBitmap(blob); try { return await frameJpeg(bitmap,bitmap.width,bitmap.height,{aspect:shape()}); } finally { bitmap.close?.(); } };
  const frame = () => nativePreview ? latest.current && cropped(latest.current) : frameJpeg(video.current,video.current.videoWidth,video.current.videoHeight,{aspect:shape()});
  // What is shared is mostly small live frames (640 px), paced by how the uplink copes; a picture that has
  // stopped moving goes once more as a sharp frame for reading what is in it, then only a thumbnail now and
  // then while it stays the same (createFramePlanner). The shutter still takes a full photo.
  // On the App the picture shared is taken from the camera at that moment: the preview copy refreshes once
  // a second, and a frame up to a second old showed the model what had just been taken away (12/02 22:47).
  const freshNative = async () => {
    if(latest.current && Date.now()-nativeFrameAt.current<180)return latest.current;
    const jpeg = await nativePreview.frame(owner,currentCamera.current);
    if (!jpeg) return null;
    latest.current=new Blob([Uint8Array.from(atob(jpeg),c=>c.charCodeAt(0))],{type:'image/jpeg'});
    nativeFrameAt.current=Date.now();
    return latest.current;
  };
  useEffect(() => {
    if (!onFrame || !ready) return;
    let stopped = false, timer, failures = 0;
    const capture = new AbortController(), planner = createPacedFramePlanner();
    const send = async () => {
      let kind = 'live';
      try {
        const observing=proactiveOn.current;
        let capturedAt = Date.now();
        const source = nativePreview ? await freshNative() : video.current;
        if(nativePreview)capturedAt=Math.min(capturedAt,nativeFrameAt.current);
        if (stopped) return;
        if (!source) throw Error();
        const picture = await cameraPicture(source);
        let jpeg = null;
        try {
          const aspect = shape();
          kind = planner.next(pictureSignature(picture,{aspect}),{proactive:observing});
          if (kind !== 'skip') {
            const size = kind === 'detail' ? planner.detailSize : kind === 'live' ? planner.liveSize : undefined;
            jpeg = await encodeFrame(picture,kind,{aspect,size});
          }
        } finally { picture.close(); }
        if (stopped) return;
        if (kind === 'skip') { timer = setTimeout(send,planner.done({kind,proactive:observing})); return; }
        lastFrameRequest.current = performance.now();
        const started = performance.now();
        const accepted = await onFrame(jpeg,owner,{signal:capture.signal,kind,capturedAt,mirrored:mirrorPreview.current});
        if (stopped) return;
        failures = 0;
        if (accepted) setDelivered(true);
        timer = setTimeout(send,planner.done({kind,tookMs:performance.now() - started,accepted,bytes:jpeg.size,proactive:observing}));
      } catch {
        if (stopped) return;
        if (kind !== 'skip') planner.done({kind,accepted:false});
        // A lens switch or a busy moment can lose one frame; only a run of failures is reported.
        if (++failures >= 3) { setDelivered(false); setError('画面发送中断，请重试'); }
        else timer = setTimeout(send,3000);
      }
    };
    timer = setTimeout(send,Math.max(0,1050 - (performance.now() - lastFrameRequest.current)));
    return () => { stopped = true; capture.abort(); clearTimeout(timer); };
  }, [ready,owner,onFrame,lens]);
  async function capture() {
    if (capturePending.current || !ready) return;
    capturePending.current = true;
    const current = generation.current;
    try {
      const jpeg = await frame();
      if (jpeg && generation.current === current) { onPhoto(jpeg,{mirrored:mirrorPreview.current}); onClose(); }
    } catch { if (generation.current === current) setError('没有拍到照片，请重试'); }
    finally { capturePending.current = false; }
  }
  function flip() {
    setReady(false);
    setLens({facing:lens.facing === 'user' ? 'environment' : 'user',deviceId:nativePreview ? '' : nextDevice.current || ''});
  }
  // While a lens opens (or the other one takes over) the last picture, if any, stays under frosted glass.
  return <section ref={section} className="photo-camera" aria-label="相机取景" aria-busy={!ready && !error} data-ready={ready} data-sharing={delivered} data-mirrored={mirrored}>
    {nativePreview ? preview && <img src={preview} alt="相机预览"/> : <><video ref={video} muted playsInline aria-hidden="true"/><canvas ref={canvas} role="img" aria-label="相机预览"/></>}
    <div className="camera-overlay">
      <div className="camera-top">
        {onFrame ? <button className="camera-share" type="button" onClick={onClose}>
          <span className="camera-indicator" aria-hidden="true"/>停止分享
        </button> : null}
        {onFrame && setProactive && <button className="camera-share camera-proactive" type="button" aria-pressed={proactive.on} data-pending={proactive.pending}
          disabled={proactive.pending} onClick={() => void proactive.toggle()} title="打开后不用开口，V 看到画面变化会主动说">
          <span className="camera-indicator" aria-hidden="true"/>{proactive.pending ? '切换中…' : proactive.on ? '主动说话 · 开' : '主动说话'}
        </button>}
        {onFrame ? null :<button className="camera-round" type="button" onClick={onClose} aria-label="关闭相机" title="关闭相机"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg></button>}
        {canFlip && <button className="camera-round camera-flip" type="button" onClick={flip} aria-label="翻转镜头" title="翻转镜头"><FlipIcon/></button>}
        {proactive.hint && !error && <p className="camera-hint" role="status">先说一句要 V 看什么，再把画面给 V 看。</p>}
      </div>
      {result && !error && <button type="button" className="camera-result" onClick={result.open}>
        {result.url && (result.kind==='image' ? <img src={result.url} alt="" onLoad={result.shown}/> : <video src={result.url} muted playsInline preload="metadata" onLoadedMetadata={result.shown}/>)}
        <span>{result.kind==='video'?'视频':'图'}做好了 · 查看</span>
      </button>}
    </div>
    {error ? <p className="camera-message" role="alert">{error}<button type="button" onClick={()=>setLens({...lens})}>重试</button></p> : !ready && <span className="sr-only" role="status">正在打开相机</span>}
    {!onFrame && <div className="camera-actions">
      {/* Photo mode (the model in this call takes photos, not the live camera): what to do, said the inviting way. */}
      <p className="camera-hint">给 V 拍张照，让 V 看看你在看什么</p>
      <button className="camera-shutter" type="button" onClick={capture} disabled={!ready} aria-label="拍一张发给 V" title="拍一张发给 V"><span/></button>
    </div>}
  </section>;
}
