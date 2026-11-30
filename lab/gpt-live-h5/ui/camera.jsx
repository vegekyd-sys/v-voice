import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {frameJpeg} from '../camera-photo.mjs';

export function Camera({onPhoto, onClose, onFrame, nativePreview, owner}) {
  const dialog = useRef(null), video = useRef(null), latest = useRef(null);
  const active = useRef(false), sending = useRef(false);
  const [ready, setReady] = useState(false), [error, setError] = useState('');
  const [sharing, setSharing] = useState(false), [preview, setPreview] = useState('');
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    let closed = false, stream, timer;
    const cameraID = crypto.randomUUID();
    active.current = true;
    dialog.current.showModal();
    async function refresh() {
      try {
        const jpeg = await nativePreview.frame(owner,cameraID);
        if (closed) return;
        if (jpeg) {
          const url = 'data:image/jpeg;base64,' + jpeg;
          latest.current = new Blob([Uint8Array.from(atob(jpeg),c=>c.charCodeAt(0))],{type:'image/jpeg'});
          setPreview(url);
          setReady(true);
        }
        timer = setTimeout(refresh,500);
      } catch { if (!closed) { setError('摄像头已停止，请关闭后重试。'); setSharing(false); } }
    }
    async function open() {
      try {
        if (nativePreview) {
          await nativePreview.start(owner,cameraID);
          if (!closed) void refresh();
          return;
        }
        stream = await navigator.mediaDevices.getUserMedia({video:{width:{ideal:960},facingMode:{ideal:'environment'}},audio:false});
        if (closed) { stream.getTracks().forEach(track=>track.stop()); return; }
        video.current.srcObject = stream;
        await video.current.play();
      } catch {
        if (!closed) setError('无法打开摄像头，请检查相机权限，或返回后选择图片。');
      }
    }
    const hide = () => { if (document.hidden) close.current(); };
    document.addEventListener('visibilitychange',hide);
    window.addEventListener('pagehide',onPageHide);
    function onPageHide() { close.current(); }
    void open();
    return () => {
      closed = true; active.current = false; latest.current = null;
      clearTimeout(timer);
      stream?.getTracks().forEach(track=>track.stop());
      if (nativePreview) void nativePreview.stop(owner,cameraID).catch(()=>{});
      document.removeEventListener('visibilitychange',hide);
      window.removeEventListener('pagehide',onPageHide);
    };
  }, [owner,nativePreview]);
  const frame = () => nativePreview ? latest.current : frameJpeg(video.current,video.current.videoWidth,video.current.videoHeight);
  useEffect(() => {
    if (!sharing) return;
    let stopped = false, timer;
    const send = async () => {
      try {
        const jpeg = await frame();
        if (stopped || !active.current) return;
        if (!jpeg || !await onFrame(jpeg,owner)) throw Error();
        if (!stopped) timer = setTimeout(send,500);
      } catch {
        if (!stopped) { setSharing(false); setError('画面发送中断，请关闭后重试。'); }
      }
    };
    void send();
    return () => { stopped = true; clearTimeout(timer); };
  }, [sharing,owner,onFrame]);
  async function capture() {
    if (sending.current) return;
    sending.current = true;
    try {
      const jpeg = await frame();
      if (jpeg && active.current) { onPhoto(jpeg); onClose(); }
    } catch { if (active.current) setError('没有拍到照片，请重试。'); }
    finally { sending.current = false; }
  }
  return createPortal(<dialog className="photo-camera" ref={dialog} aria-label="拍照提问" onCancel={onClose}>
    {nativePreview ? preview && <img src={preview} alt="相机预览" /> : <video ref={video} muted playsInline onPlaying={()=>setReady(true)} hidden={Boolean(error)} />}
    {error && <p role="alert">{error}</p>}
    {sharing && <p role="status">正在与 V 分享相机画面，可以直接说话</p>}
    <div><button type="button" onClick={onClose}>{sharing ? '停止分享' : '关闭'}</button>
    {!sharing && <button type="button" onClick={capture} disabled={!ready || Boolean(error)}>拍照并提问</button>}
    {onFrame && !sharing && <button type="button" disabled={!ready || Boolean(error)} onClick={()=>setSharing(true)}>边看边聊</button>}</div>
  </dialog>, document.body);
}
