// Optional, call-local measurements. Only the opted-in playback judge
// may inspect a live draft. Never inject auxiliary text into ASR history. A match is a range on the primary text, NOT a replacement
// word list. In particular a timed prefix says nothing about the rest.
const rows = event => event?.body?.result?.utterances ?? [];
const punctuation = /[\s\p{P}]/u;
function lexical(text) {
  let value='', index=0;
  const offsets=[];
  for(const c of text) {
    if(!punctuation.test(c)) {
      value+=c;
      for(let n=0;n<c.length;n++) offsets.push(index+n);
    }
    index+=c.length;
  }
  return {value,offsets};
}

// Reject fragments of a number or a Latin word (e.g. art in cart).
function insideToken(s,i) {
  return i>0 && i<s.length && /[\p{Script=Latin}\p{N}]/u.test(s[i-1]) &&
    /[\p{Script=Latin}\p{N}]/u.test(s[i]);
}

// Some multilingual streams alternate timed words with literal blanks
// whose provider sentinel is (-1,-1). They consume neither sound nor
// time. An unplaced *word* still invalidates continuity.
export function clockWords(list) {
  return Array.isArray(list) ? list.slice(-100).filter(w=>!(
    w?.start_time===-1 && w.end_time===-1 && typeof w.text==='string' &&
    w.text.length>0 && w.text.length<=128 && !w.text.trim())) : [];
}

function validSpan(t) {
  return t && Number.isSafeInteger(t.start_time) && t.start_time>=0 &&
    Number.isSafeInteger(t.end_time) && t.end_time>t.start_time;
}

// Maximal contiguous matches within one provider span. Reject repeated
// phrases on either side. A bad time cannot bridge two separate matches.
export function alignmentFor(row, spans) {
  if(row?.words?.length || typeof row?.text!=='string' || row.text.length>2048 ||
      !validSpan(row) || !Array.isArray(spans)) return;
  const {value,offsets}=lexical(row.text);
  if(value.length<4) return;
  const runs=[];
  for(const span of spans.slice(-6)) {
    if(!Array.isArray(span)) continue;
    let run;
    for(const w of span.slice(-100)) {
      if(!w || typeof w.text!=='string' || w.text.length>128) {run=null;continue;}
      const token=lexical(w.text).value;
      if(!token) continue;
      if(!validSpan(w) || w.start_time<row.start_time || w.end_time>row.end_time) {
        run=null;continue;
      }
      const gap=run && w.start_time-run.at(-1).end_time;
      if(!run || gap<0 || gap>480) { run=[];runs.push(run); }
      run.push({token,start_time:w.start_time,end_time:w.end_time});
    }
  }
  const candidates=[];
  const corpus=runs.map(a=>a.map(w=>w.token).join('')).join('\0');
  for(const run of runs) {
    // Iterate each possible end, including an endpoint strictly inside
    // the latest secondary draft. No fuzzy translation or extrapolation.
    for(let j=run.length-1;j>=2;j--) {
      // Longest suffix ending at j which occurs in this primary.
      let i=j;
      let key=run[j].token;
      if(!value.includes(key)) continue;
      while(i>0 && value.includes(run[i-1].token+key)) key=run[--i].token+key;
      if(j-i<2 || [...key].length<4 || run[j].end_time-run[i].start_time<240) continue;
      const start=value.indexOf(key), stop=start+key.length;
      if(value.lastIndexOf(key)!==start || corpus.indexOf(key)!==corpus.lastIndexOf(key)) continue;
      if (insideToken(row.text,offsets[start]) || insideToken(row.text,offsets[stop-1]+1)) continue;
      candidates.push({from:offsets[start],to:offsets[stop-1]+1,
        start_time:run[i].start_time,end_time:run[j].end_time,lastStart:run[j].start_time,
        tokens:j-i+1,chars:key.length,total:value.length,tail:stop===value.length});
    }
  }
  if(!candidates.length) return;
  // A text range with incompatible time assignments is not evidence.
  candidates.sort((a,b)=>Number(b.tail)-Number(a.tail) || b.chars-a.chars || b.end_time-a.end_time);
  const top=candidates[0];
  if(candidates.some(c=>c.from<top.to && top.from<c.to &&
      (c.start_time>=top.end_time || c.end_time<=top.start_time))) return;
  // Keep a bounded number of independent measurements on a completed
  // line. An exact tail still owns the endpoint. Do not interpolate
  // missing words, cross text/time order or use a neighbour on drafts.
  if (row.definite && top.chars!==top.total) {
    const selected=[top];
    for (const c of candidates) {
      if (!selected.every(a=>c.from>=a.to && c.start_time>=a.end_time ||
            c.to<=a.from && c.end_time<=a.start_time)) continue;
      if (candidates.some(x=>x.from<c.to && c.from<x.to &&
            (x.start_time>=c.end_time || x.end_time<=c.start_time))) continue;
      selected.push(c);
      if (selected.length>=3) break;
    }
    if (selected.length>1) return {...top,neighbours:selected.slice(1)};
  }
  return top;
}

// A continuing run can corroborate a *physical* pause while the primary
// transcript lags. Only the most recent provider span, connected to an
// unambiguous exact match on the current draft, qualifies. This is not
// the time of a word in the main transcript: never attach it to that row.
function continuation(hint, mapped, at) {
  if (!hint || !Number.isSafeInteger(at)) return;
  const last=mapped.at(-1);
  if (!last || !last.length) return;
  const from=last.findIndex(w=>w && w.start_time===hint.lastStart && w.end_time===hint.end_time);
  if (from<0 || from===last.length-1) return;
  let end=hint.end_time;
  for (let i=from+1;i<last.length;i++) {
    const w=last[i];
    if (!validSpan(w) || !w.text || !lexical(w.text).value ||
        w.start_time<end || w.start_time-end>480 || w.end_time>at ||
        w.end_time-hint.end_time>2400) return;
    end=w.end_time;
  }
  return {start_time:last.at(-1).start_time,end_time:end};
}

// Native word timestamps and an auxiliary clock use the same microphone
// coordinates. A measured continuation is evidence, never another turn.
export function followingWords(spans,after,end,mic,at) {
  if (!Number.isSafeInteger(end) || !(at>=end+320)) return;
  let best=0;
  for (const span of spans) {
    let since,until,count=0;
    for (const w of span) {
      if (!validSpan(w) || w.start_time<after || typeof w.text!=='string' ||
          !w.text || w.text.length>128 || !lexical(w.text).value) { count=0; continue; }
      const a=mic(w.start_time),b=mic(w.end_time);
      if (b-a!==w.end_time-w.start_time || b>at || b<=end || b>end+2200) { count=0; continue; }
      if (!count || a<until || a-until>240) { since=a; count=0; }
      until=b;
      if (++count>=2 && since<=end+200 && b-end>=320) best=Math.max(best,b-end);
    }
  }
  if (best) return best;
}

export function withTiming({primary,secondary,options,stats={}}) {
  let after=0, spans=[], boundary, pending=[], queued=0, ready=false, off=false, closed=false, aux;
  let offered=false;
  function revoke() {
    if (!offered) return;
    offered=false;
    try { options.onPlaybackWithdrawal?.(); } catch { /* The witness cannot block ASR. */ }
  }
  Object.assign(stats,{failed:0,ready:0,samples:0,wordsSeen:0,rows:0,matched:0,finals:0,
    matchedFinals:0,tails:0,whole:0,interior:0,peakUs:0});
  const stop=()=>{
    if(off)return;
    off=true; boundary=undefined; pending=[]; spans=[];queued=0;
    revoke();
    try{aux?.close();}catch{}
  };
  const fail=()=>{if(!off)stats.failed++;stop();};
  const main=primary({...options,
    onError:err=>{stop(); options.onError?.(err);},
    onClose:()=>{stop(); options.onClose?.();},
    onResult:event=>{
    if(closed)return;
    let output=event;
    try {
      let changed;
      for(const row of rows(event)) {
        stats.rows++;
        if(row.definite) stats.finals++;
        if(!ready || off || row.start_time<after) continue;
        const then=performance.now();
        const hint=alignmentFor(row,spans);
        stats.peakUs=Math.max(stats.peakUs,Math.round(1000*(performance.now()-then)));
        if(!hint)continue;
        changed??=new Map();
        changed.set(row,{...row,anchor:hint});
        stats.matched++;
        if(row.definite) stats.matchedFinals++;
        if(hint.tail)stats.tails++;
        else stats.interior++;
        if(hint.chars===hint.total)stats.whole++;
      }
      if(changed) output={...event,body:{...event.body,result:{...event.body.result,
        utterances:rows(event).map(r=>changed.get(r)??r)}}};
    } catch{fail();}
    options.onResult(output);
  }});
  const connect=main.connect.bind(main), append=main.append.bind(main), close=main.close.bind(main);
  const feed=pcm=>{
    if(off)return;
    if(aux.socket?.bufferedAmount>64000)return fail();
    aux.append(pcm);stats.samples+=pcm.length/2;
  };
  // A word can arrive after a primary draft but before the microphone
  // worker announces an edge. Re-read the current snapshot only on demand;
  // no callbacks from the shadow into the recognizer or the conversation.
  // Work on the microphone timeline. Reject padding, revisions made before
  // a discard, and any evidence later than the original draft's cursor.
  main.wordSnapshot=(row,mic,at)=>{
    if (!ready || off || closed || !row || row.definite || row.words?.length) return;
    try {
      const then=performance.now();
      const mapped=spans.map(words=>words.map(w=>{
        if (!validSpan(w) || w.start_time<after) return null;
        const start=mic(w.start_time), end=mic(w.end_time);
        if (end-start!==w.end_time-w.start_time) return null;
        return {text:w.text,start_time:start,end_time:end};
      }));
      const hint=alignmentFor(row,mapped);
      const activity=continuation(hint,mapped,at);
      stats.peakUs=Math.max(stats.peakUs,Math.round(1000*(performance.now()-then)));
      if(hint) return activity ? {...hint,activity} : hint;
    } catch { fail(); }
  };
  // Is there speech across this *acoustic* boundary? This is a fact
  // about input already received, never a transcription or an attribution.
  // Require two measured words, no padding, a continuous local run and
  // no lookahead. The room checks for a voice independently on raw PCM.
  main.followingSpeech=(end,mic,at)=>{
    if (!ready || off || closed) return;
    try {
      return followingWords(spans,after,end,mic,at);
    } catch { fail(); }
  };
  // The witness sometimes reaches a natural end well before the first
  // source delta. Only expose a bounded clock interval, not its text or
  // speaker. Later hypotheses (including empty ones), discard and errors
  // revoke the signal. The room separately checks the original microphone.
  main.closedRun=(mic,at)=>{
    if (!ready || off || closed || !boundary || !Number.isFinite(at)) return;
    try {
      const {from,to}=boundary;
      const end=mic(to), start=mic(from);
      if (end-start!==to-from || end>at || start<0 || at-end>1100) return;
      const {bridges}=boundary;
      return bridges ? {start,end,bridges:bridges.map(([a,b])=>[mic(a),mic(b)])} : {start,end};
    } catch { fail(); }
  };
  main.connect=()=>{
    const result=connect();
    void result.catch(stop);
    if(!aux&&!off)try{
      aux=secondary({speakerInfo:false,nonstream:false,endWindowMs:options.endWindowMs,
        hotwords:options.hotwords,onError:fail,onClose:fail,onResult:event=>{
          if(off)return;
          try {
            boundary=undefined;
            const recent=rows(event).at(-1);
            if (ready && options.onPlaybackDraft && Array.isArray(event?.body?.result?.utterances)) {
              // A new word snapshot replaces the previous one, even if it
              // withdrew every word. A transport acknowledgement is not a
              // snapshot. It has no reason to invalidate a pending read.
              const end=recent?.end_time>recent?.start_time ? recent.end_time : recent?.words?.at(-1)?.end_time;
              if (Number.isSafeInteger(recent?.start_time) && recent.start_time>=after &&
                  typeof recent.text==='string' && recent.text.length<=256 && lexical(recent.text).value &&
                  Number.isSafeInteger(end) && end>recent.start_time && end<=stats.samples/16) {
                offered=true;
                options.onPlaybackDraft(recent.text,recent.start_time,end);
              } else revoke();
            }
            if (recent?.definite===true && Array.isArray(recent.words)) {
              const timed=clockWords(recent.words).slice(-6);
              let head, end, n=0;
              for (const word of timed) {
                if (!validSpan(word) || word.start_time<after || typeof word.text!=='string' ||
                    word.text.length>128 || !lexical(word.text).value) { n=0; continue; }
                if (!n || word.start_time<end || word.start_time-end>320) { n=0; head=word.start_time; }
                end=word.end_time;
                n++;
              }
              if (n>=3 && end-head>=400 && end<=stats.samples/16) boundary={from:head,to:end};
              else if (end<=stats.samples/16 && timed.length>=4 &&
                  timed[0]?.start_time>=after && end-timed[0].start_time<=2100 &&
                  timed.every(w=>validSpan(w) && typeof w.text==='string' &&
                    w.text.length<=128 && lexical(w.text).value)) {
                // Some providers mark only the nucleus of each syllable.
                // Pass the holes along with this tentative clock; the room
                // needs continuous microphone evidence in every such hole.
                const gaps=timed.slice(1).map((w,i)=>[timed[i].end_time,w.start_time]);
                const bridges=gaps.filter(([a,b])=>b-a>320);
                if (bridges.length && bridges.length<=2 && gaps.every(([a,b])=>a<=b && b-a<=480))
                  boundary={from:timed[0].start_time,to:end,bridges};
              }
            }
            spans=rows(event).slice(-6).map(r=>clockWords(r?.words)).filter(w=>w.length);
            stats.wordsSeen=Math.max(stats.wordsSeen,...spans.map(w=>w.length));
          } catch{fail();}
        }});
      void aux.connect().then(()=>{
        if(off)return;
        ready=true; stats.ready++;
        for(const bytes of pending)feed(bytes);
        pending=[];queued=0;
      }).catch(fail);
    }catch{fail();}
    return result;
  };
  main.append=(pcm,hints)=>{
    if(closed)return;
    append(pcm,hints);
    if(off)return;
    try{
      if(ready)feed(pcm);
      else if(queued+pcm.length<=64000){pending.push(Buffer.from(pcm));queued+=pcm.length;}
      else fail();
    }catch{fail();}
  };
  if(main.discardInput){
    const discard=main.discardInput.bind(main);
    main.discardInput=()=>{after=(stats.samples+queued/2)/16;spans=[];boundary=undefined;revoke();return discard();};
  }
  main.close=()=>{if(!closed){closed=true;stop();return close();}};
  return main;
}
