import React, {useCallback, useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {clipKey, onsetNote, reactions, reviewedMoments, reviewFinding, reviewStamp, wishes} from '../turn-review.mjs';

function Activity({row,cell,mark,playing}) {
  // Dark = sound above the activity gate, light = samples below it.
  // A missing callback is blank. The vertical guide marks the overlap.
  const segments=(mask,y)=>strip.map((bits,i)=>bits&mask ? 'M'+(i*4)+' '+y+'h4' : '').join('');
  const {strip}=row;
  const anchor=row.before??10;
  const note=onsetNote(row,cell);
  return <>
  <div className="review-activity">
    <span aria-hidden="true">话筒<br/>V</span>
    <div className="review-scope">
    <svg viewBox="0 0 320 44" preserveAspectRatio="none" aria-hidden="true">
      <path strokeWidth="9" stroke="#eae6ef" d={segments(1,11)+segments(4,33)}/>
      <path strokeWidth="9" stroke="#8a65bf" d={segments(2,11)}/>
      <path strokeWidth="9" stroke="#367d79" d={segments(8,33)}/>
      <path stroke="#282631" strokeWidth="1.4" d={'M'+(anchor*4)+' 0v44'}/>
      {note && <path stroke="#c62d55" strokeWidth="2" d={'M'+(cell*4)+' 0v44'}/>}
    </svg>
    {playing && <i aria-hidden="true" className="review-playhead"/>}
    <input type="range" min="0" max={strip.length-1} step="1" value={cell??anchor}
      aria-label="标记自己开口的位置" aria-valuetext={note||(row.before!=null?'手动标记':'重叠起点')}
      onChange={event=>mark(Number(event.target.value))}/>
    </div>
  </div>
  {note && <div className="review-mark"><span>{note}</span><button type="button" onClick={()=>mark(undefined)}>撤销</button></div>}
  </>;
}

const tracks=[['both','一起听'],['mic','听话筒'],['voice','听 V']];

function useLocalAudio(audition) {
  const current=useRef(null);
  const [active,setActive]=useState(null);
  const [problem,fail]=useState(null);
  const stop=useCallback(()=>{
    const job=current.current;
    if (!job) return;
    current.current=null;
    cancelAnimationFrame(job.tick);
    job.audio.onended=job.audio.onerror=null;
    job.audio.pause();
    job.audio.removeAttribute('src');
    job.audio.load();
    URL.revokeObjectURL(job.url);
    setActive(null);
  },[]);
  useEffect(()=>{
    if (!audition) return;
    const hide=()=>{if (document.hidden) stop();};
    document.addEventListener('visibilitychange',hide);
    window.addEventListener('pagehide',stop);
    return ()=>{
      document.removeEventListener('visibilitychange',hide);
      window.removeEventListener('pagehide',stop);
      stop();
    };
  },[audition,stop]);
  function play(section,ms,track) {
    const toggle=current.current?.ms===ms && current.current.track===track;
    stop();
    fail(null);
    if (toggle) return;
    const audio=new Audio();
    const bytes=audition.playData(ms,track);
    if (!bytes) return fail(ms);
    const url=URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}));
    const job=current.current={audio,url,ms,track};
    function update() {
      if (current.current!==job) return;
      section.style.setProperty('--position',Math.min(100,12.5*audio.currentTime)+'%');
      job.tick=requestAnimationFrame(update);
    }
    const error=()=>{if (current.current===job) {stop();fail(ms);}};
    audio.onended=()=>{if (current.current===job) stop();};
    audio.onerror=error;
    audio.src=url;
    setActive({ms,track});
    update();
    void audio.play().catch(error);
  }
  return {active,problem,play,stop};
}

export function TurnReview({report}) {
  const dialog=useRef(null);
  const [choices,choose]=useState({});
  const [missed,miss]=useState(false);
  const [onsets,adjust]=useState({});
  const [heard,rate]=useState({});
  const [missedAt,point]=useState();
  const [copied,notify]=useState('');
  const {active,problem,play,stop}=useLocalAudio(report.audition);
  const [audio,setAudio]=useState(report.audition);
  const count=report.total+(report.bookmarks??0);
  const summary=reviewedMoments(report,choices,missed,onsets,heard,missedAt);
  async function copy() {
    try {
      await navigator.clipboard.writeText(summary);
      notify(summary);
    } catch { notify('manual'); }
  }
  return <>
    <button type="button" className="review-start" aria-haspopup="dialog" onClick={()=>dialog.current.showModal()}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 8v4m4-9v14m4-11v8m4-10v12m4-8v4"/></svg>
      回看打断<span>{report.bookmarks ? count+' 个片段' : report.total ? report.total+' 次重叠' : reviewStamp(report.duration)}</span>
    </button>
    {createPortal(<dialog className="session-dialog turn-review" ref={dialog} aria-labelledby="review-title" onClose={stop} onCancel={stop}>
      <header>
        <h2 id="review-title">回看打断 <span>{reviewStamp(report.duration)}</span></h2>
        <button type="button" onClick={()=>dialog.current.close()}>完成</button>
      </header>
      <div className="review-list">
        {report.protectionMs>0 && <p>收音保护累计 {(report.protectionMs/1000).toFixed(1)} 秒。网页检测到播放时麦克风变弱，已调低 V 的音量。这段时间不计作停声。</p>}
        {count>0 ? <>
          <p>紫色是话筒，绿色是 V。{report.bookmarks?'黑线是重叠起点或你点「记下刚才」的时间。手动片段会保留标记前最多 6 秒。':'黑线是重叠起点，左边 1 秒，右边 7 秒。'}背景声先响了？轻点图上你开口的位置。</p>
          {audio && <div className="review-privacy">回听片段仅在本页，时间为估算值。<button type="button" onClick={()=>{
            stop();audio.discard();setAudio(null);
          }}>清空声音</button></div>}
          {count>report.rows.length && <p>共 {count} 个片段，仅保留最近 30 分钟内的 {report.rows.length} 个。</p>}
          {report.rows.map((row,i)=><section key={i} aria-label={reviewStamp(row.ms)+(row.before!=null?' 的标记':' 的重叠')}>
            <h3><time>{reviewStamp(row.ms)}</time>{reviewFinding(row)}</h3>
            <Activity row={row} cell={onsets[i]} playing={active?.ms===clipKey(row)}
              mark={cell=>{adjust({...onsets,[i]:cell});notify('');}}/>
            {audio?.has(clipKey(row)) && <div className="review-replay" role="group" aria-label={reviewStamp(row.ms)+' 回听'}>
              {tracks.map(([track,title])=>{
                const selected=active?.ms===clipKey(row) && active.track===track;
                return <button type="button" key={track} aria-pressed={selected}
                  onClick={e=>play(e.currentTarget.closest('section'),clipKey(row),track)}>
                  <svg viewBox="0 0 12 12" aria-hidden="true"><path d={selected?'M2 2h8v8H2z':'M3 1l8 5-8 5z'}/></svg>
                  {selected?'停止':title}
                </button>;
              })}
            </div>}
            {audio && problem===clipKey(row) && <p role="alert">回听失败，请再试一次。</p>}
            <div className="review-labels" role="group" aria-label="当时希望 V 怎么做">
              <span>我想让 V</span>
              {wishes.map((wish,k)=><button key={k} type="button" aria-pressed={choices[i]===k}
                onClick={()=>{choose({...choices,[i]:choices[i]===k?undefined:k});notify('');}}>{wish}</button>)}
            </div>
            <label className="review-verdict">实际听起来
              <select value={heard[i]??''} onChange={({target})=>{
                rate({...heard,[i]:target.value==='' ? undefined : Number(target.value)});notify('');
              }}>
                <option value="">选填</option>
                {reactions.map((label,k)=><option key={k} value={k}>{label}</option>)}
              </select>
            </label>
          </section>)}
          <p>时间从拨号算起。停声按网页的播放信号估算，连续噪声可能盖住插话。</p>
        </> : <p>这通电话没有测到明确的声音重叠。连续噪声或太轻的插话可能漏记。</p>}
        <label className="review-missed"><input type="checkbox" checked={missed} onChange={event=>{miss(event.target.checked);notify('');}}/>还有插话没有记到</label>
        {missed && report.duration>=1000 && <div className="review-locate">
          <label>漏记时间 <span>{missedAt==null?'拖动标记（选填）':reviewStamp(missedAt)}</span>
            <input type="range" min="-1" max={Math.floor(report.duration/1000)} step="1" value={missedAt==null?-1:missedAt/1000}
              aria-label="漏记插话的大致时间" aria-valuetext={missedAt==null?'尚未标记':reviewStamp(missedAt)}
              onChange={({target})=>{point(Number(target.value)<0?undefined:1000*Number(target.value));notify('');}}/>
          </label>
          {missedAt!=null && <button type="button" onClick={()=>{point(undefined);notify('');}}>撤销</button>}
        </div>}
        <p>回看只在本页保留，重拨或刷新就清空。复制的反馈包含通话时长、采样率和你标记的片段信息，不含录音或对话，不会自动发送。</p>
      </div>
      {summary && <footer>
        {copied==='manual' ? <textarea aria-label="长按复制反馈" value={summary} readOnly onFocus={e=>e.currentTarget.select()}/> :
          <button type="button" onClick={copy} aria-live="polite">{copied===summary?'已复制反馈':'复制反馈'}</button>}
      </footer>}
    </dialog>,document.body)}
  </>;
}
