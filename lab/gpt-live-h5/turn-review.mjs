// One bounded 100 ms activity map per call. Never serialize speech,
// transcripts, absolute time or call identity. No persistence or network.
const STEP=100, HISTORY=18000, LIMIT=32, BEFORE=10, LOOKBACK=60, LENGTH=80;
export function reviewEnabled(document) {
  try {
    return JSON.parse(document.getElementById('voiceCandidateRelease')?.textContent ?? 'null')?.turnReview===true;
  } catch { return false; }
}

export function createTurnReview(origin,{localAudio=false}={}) {
  if (!Number.isFinite(origin)) return;
  const clips=localAudio===true ? localClips(origin) : null;
  // 0 means no sample. Recorded silence and a suspended worklet must
  // look different. OR-ing the activity avoids downsampling away a peak.
  const cells=new Uint8Array(HISTORY);
  const indices=new Int32Array(HISTORY).fill(-1);
  const marks=[];
  const offset=at=>Math.round(at-origin);
  // Use the same integer time as the label. A fractional call origin can
  // otherwise put the samples one full 100 ms bin before their marker.
  const bin=at=>Math.floor(offset(at)/STEP);
  let total=0,bookmarks=0,lastAutomatic=-Infinity;
  function add(row,before) {
    if (marks.length===LIMIT) marks.shift();
    marks.push(row);
    clips?.mark(clipKey({ms:offset(row.start),before:row.before}),(bin(row.start)-before)*STEP);
  }
  function tick(at,bits) {
    const i=bin(at);
    if (i<0 || !Number.isSafeInteger(i)) return;
    const p=i%HISTORY;
    if (indices[p]!==i) {
      indices[p]=i;
      cells[p]=0;
    }
    cells[p]|=bits;
  }
  return {
    clips,
    mic:(at,active)=>tick(at,active?3:1),
    speaker:(at,active)=>tick(at,active?12:4),
    mark(start) {
      if (!(start>=origin) || !Number.isFinite(start) || start<=lastAutomatic) return;
      lastAutomatic=start;
      add({start},BEFORE);
      total++;
    },
    // A person can hear a miss even if the microphone never went quiet
    // between a broadcast and the request. The tap is not a speech onset,
    // a pause, a correction to the meter, or a message to the service.
    bookmark(at) {
      if (!clips?.active() || !Number.isFinite(at) || at<origin) return;
      const before=Math.min(LOOKBACK,bin(at));
      if (marks.some(x=>x.before!=null && offset(x.start)===offset(at))) return;
      add({start:at,before},before);
      return ++bookmarks;
    },
    result(start,kind,at) {
      if (!Number.isFinite(start) || !Number.isFinite(at) || at<start) return;
      const row=marks.find(x=>x.before==null && x.start===start);
      if (!row || row.stop!=null || row.returned!=null) return;
      if (kind==='stopped') row.stop=Math.round(at-start);
      if (kind==='returned') row.returned=Math.round(at-start);
    },
    finish(at,rate,protectionMs) {
      if (!Number.isFinite(at) || !(at>origin)) return;
      const end=bin(at);
      const rows=[];
      for (const {start,stop,returned,before} of marks) {
        const b=bin(start);
        if (start>at || b<=end-HISTORY) continue;
        const strip=Array.from({length:LENGTH},(_,j)=>{
          const i=b+j-(before??BEFORE);
          return i>=0 && i<=end && indices[i%HISTORY]===i ? cells[i%HISTORY] : 0;
        });
        rows.push({ms:offset(start),stop,returned,strip,...(before!=null && {before})});
      }
      const hz=Number.isSafeInteger(rate) && rate>=8000 && rate<=192000 ? rate : undefined;
      const report={duration:offset(at),total,rows,...(bookmarks && {bookmarks}),...(hz && {hz})};
      if (Number.isSafeInteger(protectionMs) && protectionMs>0 && protectionMs<=report.duration)
        report.protectionMs=protectionMs;
      const audition=clips?.finish(report);
      // No clip bytes on the diagnostic/clipboard paths, even when opted in.
      if (audition) Object.defineProperty(report,'audition',{value:audition});
      return report;
    },
  };
}

// Explicit, one-dial consent only. Reuse already muted/corrected input
// and rendered samples. Nothing in this optional observer can control the
// call or send a frame. Share concurrent windows and keep only 12 x 8 s
// at 24 kHz, two mono lanes, below 10 MB of sample data including history.
const PERIOD=20, SAMPLES=480, BLOCKS=STEP*LENGTH/PERIOD;
function localClips(origin) {
  const tracks=[0,1].map(()=>({recent:new Map()}));
  const windows=new Map();
  let done=false;
  function discard() {
    done=true;
    for (const {recent} of tracks) recent.clear();
    windows.clear();
  }
  function push(at,track,samples) {
    if (done || !Number.isFinite(at) || !samples?.length) return;
    try {
      const lane=tracks[track];
      // Timestamp at the end of a worklet block. Keep adjacent samples
      // together through callback jitter. Leave longer delivery gaps blank.
      const stamp=Math.round((at-origin)/PERIOD)-1;
      const index=lane.next!=null && stamp<=lane.next+2 ? lane.next : stamp;
      lane.next=index+1;
      if (index<0) return;
      const pcm=new Int16Array(SAMPLES);
      if (!track) pcm.set(samples);
      else {
        const step=samples.length/SAMPLES;
        for (let i=0;i<SAMPLES;i++) {
          const at=i*step, j=Math.floor(at), fraction=at-j;
          const x=samples[j]*(1-fraction)+(samples[j+1]??samples[j])*fraction;
          pcm[i]=Math.max(-32768,Math.min(32767,Math.round(x*32768)));
        }
      }
      lane.recent.set(index,pcm);
      if (lane.recent.size>LOOKBACK*STEP/PERIOD+20) lane.recent.delete(lane.recent.keys().next().value);
      for (const {first,blocks} of windows.values()) {
        const i=index-first;
        if (i>=0 && i<BLOCKS) blocks[track][i]=pcm;
      }
    } catch { discard(); }
  }
  return {
    active:()=>!done,
    mic(at,samples) { push(at,0,samples); },
    speaker(at,samples) { push(at,1,samples); },
    mark(ms,from) {
      if (done) return;
      const first=from/PERIOD;
      if (windows.size===12) windows.delete(windows.keys().next().value);
      const blocks=tracks.map(({recent})=>Array.from({length:BLOCKS},(_,i)=>recent.get(first+i)));
      windows.set(ms,{first,blocks});
    },
    discard,
    finish({duration,rows}) {
      if (done) return;
      done=true;
      for (const {recent} of tracks) recent.clear();
      for (const [ms,w] of windows) {
        const count=Math.min(BLOCKS,Math.ceil(duration/PERIOD)-w.first);
        if (!rows.some(r=>clipKey(r)===ms) || count<1 || w.blocks.some(track=>!track.some(Boolean))) {
          windows.delete(ms);
        } else w.count=count;
      }
      if (!windows.size) return;
      return {
        has:ms=>windows.has(ms),
        discard,
        playData(ms,lane) {
          const w=windows.get(ms);
          if (!w || !['both','mic','voice'].includes(lane)) return;
          const pcm=new Int16Array(w.count*SAMPLES);
          for (let i=0;i<w.count;i++) {
            const mic=w.blocks[0][i], voice=w.blocks[1][i];
            for (let j=0;j<SAMPLES;j++) {
              const a=mic?.[j]??0, b=voice?.[j]??0;
              pcm[i*SAMPLES+j]=lane==='mic'?a:lane==='voice'?b:(a+b)/2;
            }
          }
          return wave(pcm);
        },
      };
    },
  };
}

// Encode just the selected clip on a tap, after the call has ended.
function wave(pcm) {
  const data=new DataView(new ArrayBuffer(44+pcm.byteLength));
  const text=(i,s)=>{for (const c of s) data.setUint8(i++,c.charCodeAt(0));};
  text(0,'RIFF');
  data.setUint32(4,36+pcm.byteLength,true);
  text(8,'WAVEfmt ');
  data.setUint32(16,16,true);
  data.setUint16(20,1,true);
  data.setUint16(22,1,true);
  data.setUint32(24,24000,true);
  data.setUint32(28,48000,true);
  data.setUint16(32,2,true);
  data.setUint16(34,16,true);
  text(36,'data');
  data.setUint32(40,pcm.byteLength,true);
  for (let i=0;i<pcm.length;i++) data.setInt16(44+2*i,pcm[i],true);
  return data.buffer;
}

// The speech detector can confirm an earlier onset just after a tap.
// Keep simultaneous marks separate without changing the time displayed.
export const clipKey=row=>row.before==null?row.ms:-1-row.ms;

export function reviewStamp(ms) {
  const t=Math.floor(ms/1000);
  return [Math.floor(t/60),t%60].map(n=>String(n).padStart(2,'0')).join(':');
}

export function reviewFinding(row) {
  if (row.before!=null) return '手动标记';
  if (row.stop!=null) return '约 '+(row.stop/1000).toFixed(2)+' 秒后停住';
  if (row.returned!=null) return '约 '+(row.returned/1000).toFixed(2)+' 秒后续播原句';
  return '未确认停住';
}

export const wishes=['听我说','回答我','继续讲'];
// A measured stop cannot tell us whether the person heard what they
// wanted. Keep the listener's independent verdict, even on disagreement.
export const reactions=['刚好','没停','停晚了','停了又说','被误停','抢话了','没接上','答偏了'];
// The first sound in a busy room can be someone else's. A person's
// estimated onset is a separate annotation, never a change to the meter.
export function onsetNote(row,cell) {
  if (!Number.isInteger(cell) || cell<0 || cell>=LENGTH || !row.strip[cell]) return '';
  const at=Math.floor(row.ms/STEP)*STEP+(cell-(row.before??BEFORE))*STEP;
  const delay=(row.stop??row.returned)+row.ms-at;
  const time=reviewStamp(at)+'.'+Math.floor(at%1000/100);
  if (!Number.isFinite(delay)) return '标记起声 '+time;
  const action=row.stop==null?'续播':'停声';
  return '标记起声 '+time+' · '+(delay<=0?'已'+action:'约 '+(delay/1000).toFixed(1)+' 秒后'+action);
}
export function reviewedMoments(report,choices,missed,onsets={},heard={},missedAt) {
  const lines=[];
  for (const [i,row] of report.rows.entries()) {
    const wish=Number.isInteger(choices[i]) ? wishes[choices[i]] : undefined;
    const reaction=Number.isInteger(heard[i]) ? reactions[heard[i]] : undefined;
    const note=onsetNote(row,onsets[i]);
    if (wish || note || reaction || row.before!=null) lines.push([reviewStamp(row.ms),
      wish?'希望'+wish:'',reaction?'听感「'+reaction+'」':'',
      row.before!=null?'手动标记':'网页记录「'+reviewFinding(row)+'」',note].filter(Boolean).join(' · '));
  }
  const stamp=Number.isSafeInteger(missedAt) && missedAt>=0 && missedAt<=report.duration ? '约 '+reviewStamp(missedAt)+' · ' : '';
  if (missed) lines.push(stamp+'还有插话没有记到');
  const rate=Number.isSafeInteger(report.hz) && report.hz>=8000 && report.hz<=192000 ? ' · '+report.hz+' Hz' : '';
  return lines.length ? ['V 网页电话 · 通话 '+reviewStamp(report.duration)+rate,...lines].join('\n') : '';
}
