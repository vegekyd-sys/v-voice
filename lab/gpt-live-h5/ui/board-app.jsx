// Only the owning live relay supplies this page. Never interpret board
// operations, transcript text, report history or Markdown as a program.
import React, {useLayoutEffect, useRef, useState} from 'react';

// Trusted wrapper constrains frame navigations. Its child has an opaque
// origin, no same-origin, top navigation, forms, popups or downloads.
const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none'; worker-src 'none'";
const head = '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="'+policy+'">';
const bootstrap = `<style>html{color:#302641;font:16px system-ui;accent-color:#d74970}body{margin:0;padding:0;box-sizing:border-box}button,input{font:inherit}button{cursor:pointer;touch-action:manipulation;border:0;border-radius:100px;background:#f1ebf6;color:inherit;padding:8px 16px}button:focus-visible{outline:2px solid #d74970}</style><script>
(()=>{
  let failure='', backed=false;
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
      if(!backed){paper();backed=true;}
      const text=document.body.innerText.trim().slice(0,320);
      if(!text&&!document.querySelector('canvas,svg,img,input,progress,button'))error='empty-page';
      // A wide iframe may still contain a portrait program. Report the
      // largest visible canvas in CSS pixels, not its backing-store size.
      let canvas, area=0;
      for(const node of document.querySelectorAll('canvas')){
        const rect=node.getBoundingClientRect();
        if(rect.width*rect.height<=area || rect.right<=0 || rect.bottom<=0 ||
           rect.left>=innerWidth || rect.top>=innerHeight || getComputedStyle(node).visibility==='hidden')continue;
        area=rect.width*rect.height;
        canvas={width:Math.round(rect.width),height:Math.round(rect.height)};
      }
      send({type:'app-snapshot',id,text,canvas,buttons:buttons().slice(0,12).map(label),error:failure||error});
    }));
  });
  // A fixed-size illustration can overflow a short phone in landscape.
  // Ask only for excess height. The parent caps it and owns scrolling.
  const measure=()=>{
    const need=Math.max(document.body.scrollHeight,...Array.from(document.body.children).slice(0,64).map(el=>el.offsetHeight||0));
    send({type:'app-size',width:innerWidth,need:need>innerHeight+2 ? need : 0});
  };
  // Earlier transparent pages sometimes used white ink. Choose a backing
  // once from exposed text. Leave explicit backgrounds and controls alone.
  const paper=()=>{
    const words=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    let score=0;
    next: for(let i=0,n;i<96 && (n=words.nextNode());i++){
      if(!n.data.trim() || !n.parentElement.getClientRects().length)continue;
      for(let el=n.parentElement; el; el=el.parentElement){
        const s=getComputedStyle(el);
        if(s.backgroundImage!=='none' || s.backgroundColor!=='rgba(0, 0, 0, 0)')continue next;
      }
      const s=getComputedStyle(n.parentElement), rgb=s.color.match(/^rgb[(]([0-9]+), ([0-9]+), ([0-9]+)[)]$/);
      if(rgb)score+=((rgb[1]*.21+rgb[2]*.72+rgb[3]*.07)>168?1:-1)*parseFloat(s.fontSize)**2;
    }
    if(score>0)document.documentElement.style.backgroundColor='#292438';
  };
  addEventListener('resize',measure);
  addEventListener('load',()=>{measure();send({type:'app-ready'});},{once:true});
})();
</script>`;

function frameDocument(html) {
  const src = (head+bootstrap+html).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
  return head+'<style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style><iframe title="交互内容" sandbox="allow-scripts" srcdoc="'+src+'"></iframe>';
}

function Program({app,visible,onState,interactive,media}) {
  const frame=useRef(null), ready=useRef(false), handled=useRef(null), sent=useRef(null);
  const measured=useRef(0), mounted=useRef(false);
  const native=globalThis.location?.protocol==='vvoice-h5:';
  const src=React.useMemo(()=>native?null:frameDocument(app.html),[app.html,native]);
  useLayoutEffect(()=>{
    const paper=frame.current.parentElement;
    return ()=>{paper.style.minHeight='';};
  },[]);
  useLayoutEffect(()=>{
    const program=()=>native?frame.current.contentWindow:frame.current.contentWindow?.[0];
    const ask=()=>{
      if(!ready.current || !visible || sent.current===app.id)return;
      if (app.button && performance.now() > app.until) return;
      const child=program();
      if (!child) return;
      sent.current=app.id;
      child.postMessage({type:'voice-control',id:app.id,button:app.button},'*');
    };
    const receive=e=>{
      const el=frame.current;
      if(!el || !e.source || e.source!==program() || e.origin!=='null')return;
      if(native && e.data?.type==='program-ready' && !mounted.current) {
        mounted.current=true;
        e.source.postMessage({type:'program',source:bootstrap+app.html},'*');
        return;
      }
      const data=e.data;
      if(data?.type==='app-size' && visible && Number.isFinite(data.need) && Number.isFinite(data.width)) {
        if(data.need>0 || measured.current!==data.width) {
          measured.current=data.width;
          el.parentElement.style.minHeight=Math.min(580,Math.max(0,data.need))+'px';
        }
        return;
      }
      if(data?.type==='app-ready'){ready.current=true;ask();return;}
      if(data?.type!=='app-snapshot' || data.id!==app.id || handled.current===app.id || !visible)return;
      const shown=Boolean(el.getClientRects().length && el.clientWidth && el.clientHeight && !document.hidden);
      handled.current=app.id;
      const error=typeof data.error==='string' ? data.error.slice(0,140) : '';
      onState({serial:app.serial, failed:Boolean(error && error!=='button-not-found')});
      const {width,height}=data.canvas??{};
      const snapshot={shown:shown && !error,error,
        ...(shown && !error && Number.isSafeInteger(width) && Number.isSafeInteger(height) && {canvas:{width,height}}),
        text:typeof data.text==='string'?data.text.slice(0,320):'',
        buttons:Array.isArray(data.buttons)?data.buttons.slice(0,12).map(v=>typeof v==='string'?v.slice(0,60):''):[]};
      if (app.asset && snapshot.shown) media.current.report(app.receipt,snapshot);
      else app.receipt(snapshot);
    };
    window.addEventListener('message',receive);
    ask();
    return ()=>window.removeEventListener('message',receive);
  },[app,visible,onState]);
  return <iframe ref={frame} inert={interactive ? undefined : ''} title={app.title} sandbox="allow-scripts" referrerPolicy="no-referrer"
    allow="camera 'none'; microphone 'none'; geolocation 'none'; fullscreen 'none'; autoplay 'none'; clipboard-write 'none'; clipboard-read 'none'"
    {...(native?{src:'vvoice-h5://app/index.html?program'}:{srcDoc:src})}/>;
}

// Keep playback outside the untrusted iframe. Attaching a track to a live
// program neither restarts it nor grants it a network or microphone policy.
function ProjectMedia({app,visible,media}) {
  const player=useRef(null), paused=useRef(false);
  const [status,setStatus]=useState('loading');
  const kind=app.asset.mime.split('/')[0];
  const update=value=>{setStatus(value);media.current.update(value);};
  const play=()=>{
    const el=player.current;
    if (el?.src && !document.hidden && visible && !paused.current)
      el.play().catch(err=>{if (el===player.current && err.name!=='AbortError') update(err.name==='NotAllowedError'?'paused':'failed');});
  };
  useLayoutEffect(()=>{
    const stop=new AbortController(),el=player.current;
    let url;
    update('loading');
    app.loadAsset(stop.signal).then(blob=>{
      if (stop.signal.aborted) return;
      if (kind==='audio') el.volume=0.26;
      el.src=url=URL.createObjectURL(blob);
      if (kind==='audio' && !document.hidden && el.getClientRects().length===0) el.load();
    },()=>{if(!stop.signal.aborted)update('failed');});
    return ()=>{
      stop.abort();
      app.film?.off(el);
      el.pause?.();
      el.removeAttribute('src');
      if (url) URL.revokeObjectURL(url);
    };
  },[app.asset.id]);
  useLayoutEffect(()=>{
    const sync=()=>{
      if (document.hidden || !visible) player.current?.pause?.();
      else if (kind==='audio') play();
    };
    sync();
    document.addEventListener('visibilitychange',sync);
    return ()=>document.removeEventListener('visibilitychange',sync);
  },[visible]);
  const events={ref:player,'data-program-track':app.film?app.asset.id:undefined,onPlaying:async()=>{
      const el=player.current;
      if(kind==='audio' && app.film) {
        const heard=await app.film.on(el,{lost:()=>el.pause()});
        if(el!==player.current || el.paused)return;
        if(!heard){update('failed');return;}
      }
      update('playing');
    },onError:()=>update('failed'),
    onPause:()=>{if(player.current?.paused)update('paused');}};
  if (kind==='image') return <img ref={player} className="program-visual" alt="" onLoad={()=>update('ready')} onError={events.onError}/>;
  if (kind==='video') return <video {...events} controls playsInline className="program-visual" onLoadedData={()=>update('ready')}/>;
  const playing=status==='playing';
  return <><audio {...events} muted={!!app.film} loop preload="auto" onCanPlay={()=>{if(player.current?.paused)play();}}/>
    <button type="button" className="program-audio" disabled={status==='failed'}
      aria-label={playing?'暂停配乐':'播放配乐'} onClick={()=>{
        paused.current=playing;
        if (playing) player.current.pause(); else play();
      }}>
      <svg viewBox="0 0 20 20" aria-hidden="true" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        {playing ? <path d="M3 8v4m4-8v12m5-10v8m5-6v4"/> : <path d="m6 4 10 6-10 6Z" fill="none"/>}
      </svg>
      {playing?'配乐中':status==='failed'?'音频未加载':status==='loading'?'载入配乐':'播放配乐'}
    </button></>;
}

function mediaReceipt() {
  let state='loading';
  const reports=new Set();
  return {
    update(value) {
      state=value;
      if (state!=='loading') for (const report of reports) report();
    },
    report(send,snapshot) {
      const finish=()=>{clearTimeout(timer);reports.delete(finish);send({...snapshot,media:state});};
      const timer=setTimeout(finish,1900);
      if (state==='loading') reports.add(finish);
      else finish();
    }
  };
}

// A report is Markdown in the same sheet. It never crosses the program
// boundary, and only a visible, populated document can confirm display.
function BoardDocument({app,visible,titled}) {
  const paper=useRef(null), confirmed=useRef(null);
  useLayoutEffect(()=>{
    const node=paper.current;
    app.renderDocument(node);
    const heading=node.firstElementChild;
    if(heading?.matches('h1,h2,h3') && heading.textContent.trim()===app.title && heading.nextElementSibling) heading.remove();
    for(const table of node.querySelectorAll('table')) {
      const labels=[...table.querySelectorAll('thead th')].map(th=>th.textContent.trim());
      if(labels.length<=4)continue;
      // Five short columns of figures still fit side by side on a phone.
      if(labels.length===5 && [...table.querySelectorAll('td,th')].every(cell=>cell.textContent.trim().length<=4)) {
        table.classList.add('compact-report');
        continue;
      }
      table.classList.add('wide-report');
      for(const row of table.tBodies[0].rows)
        for(const cell of row.cells) {
          cell.dataset.label=labels[cell.cellIndex];
          const value=node.ownerDocument.createElement('span');
          value.append(...cell.childNodes);
          cell.append(value);
        }
    }
  },[app.renderDocument,app.title]);
  useLayoutEffect(()=>{
    if(!visible)return;
    const node=paper.current, host=node.closest('.board-scroll');
    if(confirmed.current===app.id || !node.textContent.trim())return;
    if(host)host.scrollTop=0;
    const observer=new IntersectionObserver(([entry])=>{
      if(!entry.isIntersecting || entry.intersectionRect.height<1 || entry.intersectionRect.width<1 ||
         document.hidden || !node.isConnected || confirmed.current===app.id)return;
      confirmed.current=app.id;
      observer.disconnect();
      app.receipt({shown:true});
    });
    const observe=()=>{observer.disconnect();if(!document.hidden)observer.observe(node);};
    observe();
    document.addEventListener('visibilitychange',observe);
    return ()=>{document.removeEventListener('visibilitychange',observe);observer.disconnect();};
  },[app.id,app.receipt,visible]);
  return <figure className="board-widget board-document">
    {titled && <h3 className="board-h">{app.title}</h3>}
    <div ref={paper} className="markdown-body"/>
  </figure>;
}

export function BoardApp(props) {
  return props.app.renderDocument && !props.app.draft ? <BoardDocument {...props}/> : <BoardProgram {...props}/>;
}

function BoardProgram({app,visible,titled}) {
  const [state,setState]=useState(null), [help,setHelp]=useState(null);
  const box=useRef(null);
  const media=React.useMemo(()=>({current:mediaReceipt()}),[app.asset?.id]);
  const ready=state && state.serial===app.serial;
  const failed=ready && state.failed;
  const reading=app.draft && app.reading && ready && !failed;
  const busy=Boolean(!ready || (app.draft && !reading));
  useLayoutEffect(()=>{
    if (!visible) return;
    const host=box.current?.closest('.board-scroll');
    if (host) host.scrollTop=0;
  },[app.id, app.draft, visible]);
  useLayoutEffect(()=>{
    if (!visible || !app.html || ready) return;
    const timer=setTimeout(()=>setState({serial:app.serial,failed:true}),4400);
    return ()=>clearTimeout(timer);
  },[visible, app.serial, ready]);
  return <figure ref={box} className="board-widget" aria-busy={busy} data-state={busy?'drawing':failed?'failed':'ready'}>
    {titled && !/<h1\b/iu.test(app.html) && <h3 className="board-h">{app.title}</h3>}
    <div className="board-widget-paper" data-reading={reading || undefined}>
      {app.html && <Program key={app.serial} app={app} visible={visible} interactive={visible && !busy && !failed} onState={setState} media={media}/>}
      {busy ? <div className="board-widget-draft" role="status">
        <svg viewBox="0 0 90 54" aria-hidden="true">
          <path pathLength="1" d="M6 40C21 40 29 6 47 9C71 13 40 49 32 35S67 21 80 32"/>
          <path d="m72 20 9 12-15 2" pathLength="1"/>
        </svg>
        <span>{app.html && app.draft ? 'V 正在调整…' : 'V 正在画…'}</span>
      </div> : failed ? <div className="board-widget-draft" role="status">没能运行，试试让 V 改一下</div> : null}
    </div>
    {app.asset && !app.asset.mime.startsWith('audio/') &&
      <ProjectMedia key={app.asset.id} app={app} visible={visible && !failed} media={media}/>}
    <figcaption>
      {app.asset?.mime.startsWith('audio/') &&
        <ProjectMedia key={app.asset.id} app={app} visible={visible && !failed} media={media}/>}
      <span>{help === app.serial && app.saved ? '下次说「在讲解里打开我保存的'+app.title+'」' : reading ? 'V 正在看这份讲解…' : app.note}</span>
      {ready && !failed && app.saved === true && <button type="button" aria-expanded={help===app.serial}
        title="下次如何打开" onClick={()=>setHelp(help===app.serial ? null : app.serial)}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 3q5-1 12 0v14l-6-4-6 4Z"/></svg>{busy ? '原版已保留' : '已保留'}
      </button>}
      {ready && app.saved === false && <small>未能保留</small>}
    </figcaption>
  </figure>;
}
