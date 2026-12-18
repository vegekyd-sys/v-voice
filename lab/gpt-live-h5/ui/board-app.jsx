// Only the owning live relay supplies this page. Never interpret board
// operations, transcript text, report history or Markdown as a program.
import React, {useLayoutEffect, useRef, useState} from 'react';

// Trusted wrapper constrains frame navigations. Its child has an opaque
// origin, no same-origin, top navigation, forms, popups or downloads.
const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none'; worker-src 'none'";
const head = '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="'+policy+'">';
const bootstrap = `<style>html{color:#302641;font:16px system-ui}body{margin:0;padding:12px;box-sizing:border-box}button,input{font:inherit}button{cursor:pointer;touch-action:manipulation}</style><script>
(()=>{
  let failure='';
  addEventListener('error', e=>{failure=String(e.message||'script-error').slice(0,140)});
  addEventListener('unhandledrejection',()=>{failure='script-rejection'});
  const send=data=>parent.parent.postMessage(data,'*');
  const buttons=()=>Array.from(document.querySelectorAll('button,[role=button]')).filter(b=>!b.disabled && b.getClientRects().length);
  const label=b=>(b.innerText||b.getAttribute('aria-label')||'').trim().slice(0,60);
  addEventListener('message',e=>{
    if(e.source!==parent.parent || e.data?.type!=='voice-control')return;
    const {id,button}=e.data;
    let error='';
    if(button){
      const matches=buttons().filter(b=>label(b)===button);
      if(matches.length===1)matches[0].click(); else error='button-not-found';
    }
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const text=document.body.innerText.trim().slice(0,320);
      if(!text&&!document.querySelector('canvas,svg,img,input,progress,button'))error='empty-page';
      send({type:'app-snapshot',id,text,buttons:buttons().slice(0,12).map(label),error:failure||error});
    }));
  });
  addEventListener('load',()=>send({type:'app-ready'}),{once:true});
})();
</script>`;

function frameDocument(html) {
  const src = (head+bootstrap+html).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
  return head+'<style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style><iframe title="交互内容" sandbox="allow-scripts" srcdoc="'+src+'"></iframe>';
}

export function BoardApp({app,visible}) {
  const frame=useRef(null), ready=useRef(false), handled=useRef(null), sent=useRef(null);
  const [failed,setFailed]=useState(false);
  const src=React.useMemo(()=>frameDocument(app.html),[app.html]);
  useLayoutEffect(()=>{
    const ask=()=>{
      if(!ready.current || !visible || sent.current===app.id)return;
      if (app.button && performance.now() > app.until) return;
      const child=frame.current.contentWindow?.[0];
      if (!child) return;
      sent.current=app.id;
      child.postMessage({type:'voice-control',id:app.id,button:app.button},'*');
    };
    const receive=e=>{
      const el=frame.current;
      if(!e.source || e.source!==el.contentWindow?.[0] || e.origin!=='null')return;
      const data=e.data;
      if(data?.type==='app-ready'){ready.current=true;ask();return;}
      if(data?.type!=='app-snapshot' || data.id!==app.id || handled.current===app.id || !visible)return;
      const shown=Boolean(el.getClientRects().length && el.clientWidth && el.clientHeight && !document.hidden);
      handled.current=app.id;
      const error=typeof data.error==='string' ? data.error.slice(0,140) : '';
      setFailed(Boolean(error && error!=='button-not-found'));
      app.receipt({shown:shown && !error,error,text:typeof data.text==='string'?data.text.slice(0,320):'',
        buttons:Array.isArray(data.buttons)?data.buttons.slice(0,12).map(v=>typeof v==='string'?v.slice(0,60):''):[]});
    };
    window.addEventListener('message',receive);
    ask();
    return ()=>window.removeEventListener('message',receive);
  },[app,visible]);
  return <>
    {failed && <span role="status">页面运行出错，可以请 V 修改。</span>}
    <iframe ref={frame} title={app.title} sandbox="allow-scripts" referrerPolicy="no-referrer" allow="camera 'none'; microphone 'none'; geolocation 'none'; fullscreen 'none'; autoplay 'none'; clipboard-write 'none'; clipboard-read 'none'"
      style={{border:0,borderRadius:16,flex:'1 1 auto',minHeight:0,width:'100%',marginBottom:22}} srcDoc={src}/>
  </>;
}
