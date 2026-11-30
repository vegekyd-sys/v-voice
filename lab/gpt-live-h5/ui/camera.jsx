import React, {useEffect, useRef, useState} from 'react';
import {frameJpeg} from '../camera-photo.mjs';

function FlipIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 10a9 9 0 0 1 15-5l2 2M20 3v4h-4M21 14a9 9 0 0 1-15 5l-2-2M4 21v-4h4"/></svg>;
}

export function Camera({onPhoto, onClose, onFrame, nativePreview, owner}) {
  const video = useRef(null), latest = useRef(null), nextDevice = useRef(null);
  const lastFrameRequest = useRef(0);
  const close = useRef(onClose), capturePending = useRef(false), generation = useRef(0);
  close.current = onClose;
  const [lens,setLens] = useState({facing:'environment',deviceId:''});
  const [ready,setReady] = useState(false), [canFlip,setCanFlip] = useState(false);
  const [mirrored,setMirrored] = useState(false), [error,setError] = useState('');
  const [delivered,setDelivered] = useState(false), [preview,setPreview] = useState('');

  useEffect(() => {
    const cameraID = crypto.randomUUID();
    let closed = false, stream, timer;
    setReady(false); setDelivered(false); setError(''); setPreview(''); latest.current = null;
    async function refresh() {
      try {
        const jpeg = await nativePreview.frame(owner,cameraID);
        if (closed) return;
        if (jpeg) {
          latest.current = new Blob([Uint8Array.from(atob(jpeg),c=>c.charCodeAt(0))],{type:'image/jpeg'});
          setPreview('data:image/jpeg;base64,' + jpeg);
          setReady(true);
        }
        timer = setTimeout(refresh,500);
      } catch { if (!closed) { setReady(false); setError('相机画面已中断'); setDelivered(false); } }
    }
    async function open() {
      try {
        if (nativePreview) {
          const result = await nativePreview.start(owner,cameraID,lens.facing);
          if (closed) return;
          setMirrored(lens.facing === 'user'); setCanFlip(result?.canFlip === true);
          void refresh();
          return;
        }
        const selection = lens.deviceId ? {deviceId:{exact:lens.deviceId}} : {facingMode:{ideal:lens.facing}};
        stream = await navigator.mediaDevices.getUserMedia({video:{width:{ideal:960},...selection},audio:false});
        if (closed) { stream.getTracks().forEach(track=>track.stop()); return; }
        const element = video.current;
        element.srcObject = stream;
        await element.play();
        if (closed) return;
        const settings = stream.getVideoTracks()[0].getSettings();
        setMirrored((settings.facingMode || lens.facing) === 'user');
        setReady(true);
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
      stream?.getTracks().forEach(track=>track.stop());
      if (nativePreview) void nativePreview.stop(owner,cameraID).catch(()=>{});
      document.removeEventListener('visibilitychange',hide);
      document.removeEventListener('keydown',dismiss);
      window.removeEventListener('pagehide',leave);
    };
  }, [owner,nativePreview,lens]);

  const frame = () => nativePreview ? latest.current : frameJpeg(video.current,video.current.videoWidth,video.current.videoHeight);
  useEffect(() => {
    if (!onFrame || !ready) return;
    let stopped = false, timer, missed = false;
    const capture = new AbortController();
    const send = async () => {
      try {
        const jpeg = await frame();
        if (stopped) return;
        lastFrameRequest.current = performance.now();
        if (!jpeg) throw Error();
        const accepted = await onFrame(jpeg,owner,{signal:capture.signal});
        if (stopped) return;
        // Switching lenses may coincide with the last frame from the former
        // lens or a board photo. Give the next video slot one chance.
        if (!accepted && missed) throw Error();
        missed = !accepted;
        if (accepted) setDelivered(true);
        if (!stopped) timer = setTimeout(send,500);
      } catch {
        if (!stopped) { setDelivered(false); setError('画面发送中断，请重试'); }
      }
    };
    timer = setTimeout(send,Math.max(0,550 - (performance.now() - lastFrameRequest.current)));
    return () => { stopped = true; capture.abort(); clearTimeout(timer); };
  }, [ready,owner,onFrame,lens]);
  async function capture() {
    if (capturePending.current || !ready) return;
    capturePending.current = true;
    const current = generation.current;
    try {
      const jpeg = await frame();
      if (jpeg && generation.current === current) { onPhoto(jpeg); onClose(); }
    } catch { if (generation.current === current) setError('没有拍到照片，请重试'); }
    finally { capturePending.current = false; }
  }
  function flip() {
    setReady(false);
    setLens({facing:lens.facing === 'user' ? 'environment' : 'user',deviceId:nativePreview ? '' : nextDevice.current || ''});
  }
  return <section className="photo-camera" aria-label="相机取景" data-sharing={delivered} data-mirrored={mirrored}>
    {nativePreview ? preview && <img src={preview} alt="相机预览"/> : <video ref={video} muted playsInline aria-label="相机预览"/>}
    <div className="camera-top">
      <button className="camera-round" type="button" onClick={onClose} aria-label="关闭相机" title="关闭相机"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
      {delivered && <span className="camera-live" role="status">正在与 V 分享</span>}
      {canFlip && <button className="camera-round camera-flip" type="button" onClick={flip} aria-label="翻转镜头" title="翻转镜头"><FlipIcon/></button>}
    </div>
    {error ? <p className="camera-message" role="alert">{error}<button type="button" onClick={()=>setLens({...lens})}>重试</button></p> : !ready && <p className="camera-message" role="status">正在打开相机…</p>}
    <div className="camera-actions">
      <button className="camera-shutter" type="button" onClick={capture} disabled={!ready} aria-label="拍照并提问" title="拍照并提问"><span/></button>
      {onFrame && <button type="button" className="camera-share" onClick={onClose}>停止分享</button>}
    </div>
  </section>;
}
