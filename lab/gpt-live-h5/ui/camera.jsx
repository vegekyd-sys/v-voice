import React, {useEffect, useRef, useState} from 'react';
import {stillJpeg, cameraPicture, encodeFrame, pictureSignature, createFramePlanner} from '../camera-photo.mjs';

function FlipIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 10a9 9 0 0 1 15-5l2 2M20 3v4h-4M21 14a9 9 0 0 1-15 5l-2-2M4 21v-4h4"/></svg>;
}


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
    // On by default whenever the camera is shared (Tianyi, 12/04): the switch waits on the service until V's line is
    // free, so it does not cut what V is saying. The caller can switch it off at the light in the corner.
    void ask(true);
    return () => {
      shown.current = false;
      if (live.current) { live.current = false; void setProactive(false, owner); }
    };
  }, [setProactive, owner, sharing]);
  const toggle = async () => {
    if (pending) return;
    await ask(!on);
  };
  return {on, pending, toggle};
}

// What was made while the camera is up: a small card in the viewfinder's corner, a placeholder while it is being
// made, then the picture itself; a tap opens it.
function CameraResult({result}) {
  const [loaded, setLoaded] = useState(null);
  if (!result) return null;
  const making = result.state !== 'ready', label = result.kind === 'video' ? '视频' : '图';
  // The card takes the picture's own shape (84 px high, between 3:4 and 4:3), so the whole picture shows.
  const done = (width, height) => { setLoaded({id:result.id, ratio:width > 0 && height > 0 ? Math.min(4 / 3, Math.max(3 / 4, width / height)) : null}); result.onShown?.(); };
  const ratio = loaded?.id === result.id ? loaded.ratio : null;
  return <button type="button" className="camera-result" data-state={making ? 'making' : ratio || loaded?.id === result.id ? 'ready' : 'loading'} disabled={making}
    style={ratio ? {width:Math.round(84 * ratio) + 'px'} : undefined}
    onClick={result.open} aria-label={making ? `${label}正在做` : `${label}做好了，查看`}>
    {!making && result.poster && <img src={result.poster} alt="" decoding="async" onLoad={event => done(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)} onError={() => done(0, 0)}/>}
    {!making && !result.poster && result.kind === 'video' && result.url && <video src={result.url} muted playsInline preload="metadata" onLoadedData={event => done(event.currentTarget.videoWidth, event.currentTarget.videoHeight)}/>}
    {making && <span className="camera-result-spin" aria-hidden="true"/>}
  </button>;
}

// This overlay never touches the preview canvas, camera stream or audio.
function ExposureCue() {
  return <div className="shot-cue">
    <div className="shot-corners" aria-hidden="true"><i/><i/><i/><i/></div>
    <span className="shot-stamp" role="status">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 7h4l2-3h5l2 3h4a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9q0-2 1-2Z"/>
        <circle cx="12" cy="13" r="3.7"/>
        <path d="m20 0 1 2.6L24 4l-3 1-1 3-1-3-3-1 3-1.4Z" fill="#ffe29c" stroke="none"/>
      </svg>已定格
    </span>
  </div>;
}

export function Camera({watchShutter, attachment, onPhoto, onClose, onFrame, onShareEnd, nativePreview, owner, setProactive, result}) {
  const video = useRef(null), canvas = useRef(null), latest = useRef(null), nextDevice = useRef(null);
  const lastFrameRequest = useRef(0), currentCamera = useRef('');
  const close = useRef(onClose), capturePending = useRef(false), generation = useRef(0);
  close.current = onClose;
  const [lens,setLens] = useState(() => ({facing:onFrame ? 'user' : 'environment',deviceId:''}));
  const [ready,setReady] = useState(false), [canFlip,setCanFlip] = useState(false);
  const [mirrored,setMirrored] = useState(false), [error,setError] = useState('');
  const [delivered,setDelivered] = useState(false), [preview,setPreview] = useState('');
  const [shot,setShot] = useState(null);
  useEffect(() => {
    if (!ready || !onFrame || error || !watchShutter) return;
    let timer, last = -Infinity;
    const reset = () => { clearTimeout(timer); setShot(null); };
    const off = watchShutter(owner, turn => {
      const now = performance.now();
      if (document.hidden || now - last < 800) return;
      last = now;
      clearTimeout(timer);
      setShot(turn);
      timer = setTimeout(reset, 1250);
    });
    document.addEventListener('visibilitychange',reset);
    return () => { off?.(); document.removeEventListener('visibilitychange',reset); reset(); };
  },[ready,owner,onFrame,error,watchShutter,lens]);
  const proactive = useProactive(onFrame ? setProactive : undefined, owner, Boolean(onFrame));
  // Sharing ends (the camera closed, or the call changed): the service hears of it now.
  useEffect(() => { if (!onFrame || !onShareEnd) return; return () => onShareEnd(owner); }, [onShareEnd, owner, Boolean(onFrame)]);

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
        // (The 主动说话 light: only its dot is cut out, not its tap area. The page under the App's live layer shows a copy
        // of the picture that lags it, and a hole as large as the tap area showed it as an odd ring, 12/05.)
        const holes = [...el.querySelectorAll('.camera-top button:not(.camera-live),.camera-live-dot,.camera-message,.camera-hint,.camera-actions button,.camera-foot button,.shot-stamp')].slice(0,8).map(item => {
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
  const nativeFrame = async () => {
    const jpeg = await nativePreview.frame(owner,currentCamera.current);
    if (!jpeg) throw Error('没有拍到画面');
    return new Blob([Uint8Array.from(atob(jpeg),c=>c.charCodeAt(0))],{type:'image/jpeg'});
  };
  // What is shared is mostly small live frames (640 px), paced by how the uplink copes; a picture that has
  // stopped moving goes once more as a sharp frame for reading what is in it, then only a thumbnail now and
  // then while it stays the same (createFramePlanner). The shutter still takes a full photo.
  // On the App the picture shared is taken from the camera at that moment: the preview copy refreshes once
  // a second, and a frame up to a second old showed the model what had just been taken away (12/02 22:47).
  const freshNative = async () => {
    try { latest.current = await nativeFrame(); } catch {}
    return latest.current;
  };
  useEffect(() => {
    if (!onFrame || !ready) return;
    let stopped = false, timer, failures = 0;
    const capture = new AbortController(), planner = createFramePlanner();
    const send = async () => {
      let kind = 'live';
      try {
        const source = nativePreview ? await freshNative() : video.current;
        if (stopped) return;
        if (!source) throw Error();
        const picture = await cameraPicture(source);
        let jpeg = null;
        try {
          const aspect = shape();
          kind = planner.next(pictureSignature(picture,{aspect}));
          if (kind !== 'skip') jpeg = await encodeFrame(picture,kind,{aspect,...(kind === 'detail' ? {size:planner.detailSize} : kind === 'live' ? {size:planner.liveSize} : {})});
        } finally { picture.close(); }
        if (stopped) return;
        if (kind === 'skip') { timer = setTimeout(send,planner.done({kind})); return; }
        lastFrameRequest.current = performance.now();
        const started = performance.now();
        const accepted = await onFrame(jpeg,owner,{signal:capture.signal,kind});
        if (stopped) return;
        failures = 0;
        if (accepted) setDelivered(true);
        timer = setTimeout(send,planner.done({kind,tookMs:performance.now() - started,accepted,bytes:jpeg.size}));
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
      // A shutter must never send the cached preview if this request fails.
      const jpeg = await stillJpeg(nativePreview ? await nativeFrame() : video.current, shape());
      if (jpeg && generation.current === current && !document.hidden) { if(attachment)Object.defineProperty(jpeg,'fromViewfinder',{value:true}); onPhoto(jpeg); onClose(); }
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
    {/* Sharing: 主动说话 as a live light in the upper left (the call bar's camera button stops sharing), the lens switch in
        the upper right, what was made as a card in the lower right (Tianyi, 12/05: fewer words, one style with the page). */}
    {onFrame && ready && !error && shot !== null && <ExposureCue key={shot}/>}
    <div className="camera-top">
      {onFrame && setProactive && <button className="camera-live" type="button" aria-pressed={proactive.on} data-pending={proactive.pending || undefined}
        disabled={proactive.pending} onClick={() => void proactive.toggle()} aria-label={proactive.on ? '主动说话开着，点一下关掉' : '主动说话关着，点一下打开'}
        title={proactive.on ? '主动说话开着：画面变了 V 会主动说。点一下关掉' : '主动说话关着。点一下打开'}>
        <span className="camera-live-dot" aria-hidden="true"/>
      </button>}
      {onFrame ? null :<button className="camera-round" type="button" onClick={onClose} aria-label="关闭相机" title="关闭相机"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg></button>}
      {canFlip && <button className="camera-round camera-flip" type="button" onClick={flip} aria-label="翻转镜头" title="翻转镜头"><FlipIcon/></button>}
    </div>
    {onFrame && !error && result && <div className="camera-foot"><CameraResult result={result}/></div>}
    {error ? <p className="camera-message" role="alert">{error}<button type="button" onClick={()=>setLens({...lens})}>重试</button></p> : !ready && <span className="sr-only" role="status">正在打开相机</span>}
    {!onFrame && <div className="camera-actions">
      {/* Photo mode (the model in this call takes photos, not the live camera): what to do, said the inviting way. */}
      <p className="camera-hint">{attachment ? '仅发送按下快门时的照片' : '给 V 拍张照，让 V 看看你在看什么'}</p>
      <button className="camera-shutter" type="button" onClick={capture} disabled={!ready} aria-label="拍一张发给 V" title="拍一张发给 V"><span/></button>
    </div>}
  </section>;
}
