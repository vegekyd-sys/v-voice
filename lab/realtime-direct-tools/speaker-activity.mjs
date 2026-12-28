// One ephemeral 16 kHz reference. The original microphone still feeds
// endpointing, attribution and recording. Only the ASR copy can be enhanced.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('./speaker-activity.py',import.meta.url));
const STEP=60, DELAY=10, BYTES=32*STEP, PACKET=4+BYTES;
const EMPTY=Buffer.alloc(0);
const SILENT=Buffer.alloc(BYTES);
const QUIET_POWER=(32768*10**(-46/20))**2;
const PROBE_POWER=(32768*10**(-38/20))**2;
function power(pcm) {
  let sum=0;
  for (let i=0;i<pcm.length;i+=2) sum+=pcm.readInt16LE(i)**2;
  return sum/(pcm.length/2);
}
// Never keep a prior overlap longer than the room's own audio window.
const RECENT_MS=24000;

// Keep measurements only while a turn can still be revised. The presence
// head is evidence about the current reference, never a new speaker ID.
export function activityLog() {
  let rows=[];
  return {
    add(at,score,quiet=false,energy) {
      if (!Number.isFinite(at) || !Number.isFinite(score) || score<0 || score>1 ||
          at<=(rows.at(-1)?.at??-1)) return;
      while (rows.length && rows[0].at<=at-32000) rows.shift();
      rows.push({at,score,quiet,energy});
    },
    // Compare the filtered and original audio on the same microphone
    // clock. The probability head can light up on two similar voices.
    // Keep a sustained level contrast separate from the speaker label.
    balance(start,end,read) {
      if (!(end-start>=900 && end-start<=RECENT_MS)) return;
      const part=rows.filter(r=>r.at-STEP>=start && r.at<=end);
      if (part.length*STEP<(end-start)*.8 || part.at(-1).at-part[0].at!==(part.length-1)*STEP) return;
      const pcm=read(part[0].at-STEP,part.at(-1).at);
      if (pcm.length!==part.length*BYTES) return;
      let voiced=0,weak=0,clear=0;
      for (const [i,{score,energy}] of part.entries()) {
        const raw=power(pcm.subarray(i*BYTES,(i+1)*BYTES));
        if (raw<4*QUIET_POWER) continue;
        voiced++;
        if (energy*64<raw) weak++;
        if (score>=.75 && energy*4>=raw) clear++;
      }
      if (voiced<12 || voiced*3<part.length) return;
      if (weak>=voiced*.70 && clear<=voiced*.15) return 'weak';
      if (clear>=voiced*.65 && weak<=voiced*.20) return 'clear';
    },
    relation(start,end) {
      const samples=rows.filter(r=>r.at>start && r.at<=end);
      if (samples.length<5 || samples.length*STEP<(end-start)*.50) return;
      const yes=samples.filter(r=>r.score>=.60).length;
      const no=samples.filter(r=>r.score<=.20).length;
      if (yes>=samples.length*.53 && no<samples.length*.35) return 'reference';
      if (!yes && (no>=samples.length*.8 ||
          samples.filter(r=>r.quiet && r.score<.40).length>=samples.length*.85)) return 'other';
      if (yes>=6 && no>=6) return 'overlap';
    },
    current(start,now) {
      const latest=rows.slice(-5);
      if (latest.length<5 || latest[0].at<=start || now-latest[4].at>200) return;
      if (latest.every(r=>r.score>=.60)) return 'reference';
      if (latest.every(r=>r.score<=.20)) return 'other';
    },
    // A level rise can be the same caller returning. Confirm this
    // on the already available 180 ms of separated, audible speech.
    // Stale or missing data must not keep another voice out.
    returning(now) {
      const n=rows.length;
      if (n<3 || !(now>=rows[n-1].at && now-rows[n-1].at<=140)) return false;
      for (let i=n-3;i<n;i++) {
        const f=rows[i];
        if (f.quiet || f.score<.6 || !(f.energy>=PROBE_POWER) ||
            i>n-3 && f.at-rows[i-1].at!==STEP) return false;
      }
      return true;
    },
    // During a reversible local pause only. A short foreground syllable
    // can already be over by the time ASR starts reporting it. Require
    // 180 ms of audible output in the most recent 300 ms of separation.
    audible(start,now) {
      const tail=rows.slice(-5);
      return tail.length===5 && now>=tail[4].at && now-tail[4].at<=160 &&
        tail[4].at-tail[0].at===4*STEP &&
        tail.filter(r=>r.at-STEP>=start && r.energy>=PROBE_POWER).length>=3;
    },
    // All six *separated* frames are quiet. The caller cannot be inferred
    // absent from probability alone. The room checks the raw mix as well.
    suppressed(now,since=-Infinity) {
      const tail=rows.slice(-6);
      return tail.length===6 && now>=tail[5].at && now-tail[5].at<=140 &&
        tail[0].at-STEP>=since && tail[0].at===tail[5].at-5*STEP &&
        tail.every(r=>r.quiet && r.score<.40) &&
        tail.reduce((n,r)=>n+r.score,0)<=tail.length*.20;
    },
    ended(start,now) {
      // A physical endpoint was independently observed. Residual music
      // and overlapping phonemes can briefly raise a single score. Use
      // the last 360 ms here, without loosening current() for handoffs.
      const tail=rows.slice(-6);
      if (tail.length<6 || tail[0].at<=start || now-tail[5].at>200) return false;
      return tail.every(r=>r.score<.4) && tail.reduce((n,r)=>n+r.score,0)<=tail.length*.25;
    },
    reset(){ rows=[]; }
  };
}

// No waiting on the single-speaker path. The worker keeps its streaming
// state warm; only during an observed overlap do we briefly hold raw input.
// If the worker lags, switching to raw consumes every outstanding byte once.
export function speakerActivity({python,models,log,upload,onChange,launch=spawn}) {
  const history=activityLog();
  let child, ready=false, closed=false, deadline, rawTimer;
  let cursor, until=-1, staleUntil=-1, at=0, bytes=EMPTY, held=EMPTY;
  let observedUntil=-1, gap=-1, openUntil=-1;
  function drain() {
    const pending=held;
    clearTimeout(rawTimer);
    rawTimer=null;
    held=EMPTY;
    return pending;
  }
  function close() {
    if (closed) return;
    closed=true;
    clearTimeout(rawTimer);
    clearTimeout(deadline);
    child?.stdin.destroy();
    child?.kill();
    bytes=held=EMPTY;
    history.reset();
  }
  function failed(reason) {
    if (closed) return;
    const tail=drain();
    close();
    log({kind:'activity',via:'unavailable',reason:typeof reason==='string'?reason:'worker'});
    if (tail.length) upload(tail);
  }
  function limit(ms) {
    clearTimeout(deadline);
    deadline=setTimeout(()=>failed('timeout'),ms);
    deadline.unref?.();
  }
  function receive(chunk) {
    if (closed) return;
    bytes=Buffer.concat([bytes,chunk]);
    if (!ready) {
      if (bytes.length<2) return;
      if (bytes.length!==2 || bytes.toString('ascii')!=='OK') return failed();
      clearTimeout(deadline);
      deadline=null;
      bytes=EMPTY;
      ready=true;
      log({kind:'activity',via:'ready'});
      return;
    }
    while (!closed && bytes.length>=PACKET) {
      const score=bytes.readFloatLE(0);
      if (!Number.isFinite(score) || score<0 || score>1 || cursor==null ||
          cursor+STEP>at-DELAY+.01) return failed('output');
      const pcm=bytes.subarray(4,PACKET);
      bytes=bytes.subarray(PACKET);
      cursor+=STEP;
      const energy=power(pcm);
      if (cursor>staleUntil) history.add(cursor,score,energy<QUIET_POWER,energy);
      // Discard exactly the output already delivered raw (including the
      // initial algorithmic delay). Keep microphone time across each pause.
      const available=held.length-Math.round((at-cursor)*32);
      if (available>BYTES) return failed('alignment');
      if (available>0) {
        const raw=held.subarray(0,available);
        const out=pcm.subarray(BYTES-available);
        // Residual words 20-50 dB below the original can still be decoded
        // by a gain-normalizing recognizer. Preserve the microphone clock.
        // Quiet foreground speech alone must never trigger this path.
        const residual=score<.4 && energy<QUIET_POWER && power(raw)>64*power(out);
        held=held.subarray(available);
        upload(residual ? SILENT.subarray(0,available) : out);
      }
      if (at-cursor<STEP+DELAY) { clearTimeout(deadline); deadline=null; }
      else limit(1200);
      onChange?.();
    }
  }
  return {
    relation:history.relation,balance:history.balance,current:history.current,ended:history.ended,
    suppressed:history.suppressed,audible:history.audible,returning:history.returning,
    enroll(pcm) {
      if (closed || child || pcm.length<32000*2 || pcm.length>32000*12 || pcm.length%2) return;
      try {
        child=launch(python,['-I','-B','-u',script,models],{stdio:['pipe','pipe','ignore'],
          env:{PATH:process.env.PATH,OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1',MKL_NUM_THREADS:'1'}});
        child.on('error',failed);
        child.on('close',failed);
        child.stdin.on('error',failed);
        child.stdout.on('error',failed);
        child.stdout.on('data',chunk=>{try{receive(chunk);}catch{failed('protocol');}});
        const header=Buffer.alloc(4);
        header.writeUInt32LE(pcm.length);
        limit(12000);
        child.stdin.write(Buffer.concat([header,pcm]));
      } catch { failed(); }
    },
    // A recent exchange with someone other than the reference makes
    // filtering to that reference alone unsafe. Continue measuring the
    // original track. Reopen only the not-yet-uploaded microphone bytes.
    // Never switch identity, silence an answer or extend a stale overlap.
    exchange(now,relation) {
      if (closed || !ready || !Number.isFinite(now)) return;
      if (relation==='reference') { openUntil=-1; return; }
      if (relation!=='other') return;
      openUntil=now+12000;
      gap=observedUntil=until=-1;
      const raw=drain();
      if (raw.length) upload(raw);
      log({kind:'activity',via:'shared-mic'});
    },
    overlap(now,extendOnly=false) {
      if (closed || !ready || now<openUntil) return;
      if (extendOnly && until<now) return;
      if (until<now) log({kind:'activity',via:'isolate'});
      if (!extendOnly) observedUntil=now+RECENT_MS;
      until=now+RECENT_MS;
      gap=-1;
    },
    // A gap always opens the mic for a handoff. Only new reference
    // measurements made entirely after the gap can restore the remainder
    // of a measured overlap. No timer or final transcript can do that.
    reacquire(now) {
      if (closed || gap<0 || now!==at || now>=observedUntil || until>=now ||
          history.current(gap,now)!=='reference') return;
      until=observedUntil;
      gap=-1;
      log({kind:'activity',via:'refocus'});
    },
    isolating(now){return !closed && until>=now;},
    // While the confirmed interference continues, renew only the next
    // few seconds. Never move the separate post-gap reacquisition horizon.
    sustain(now) {
      if (!closed && at===now && until>=now && history.suppressed(now))
        until=Math.max(until,now+3200);
    },
    frame(pcm,start,quiet,passThrough=false) {
      if (closed || !ready || !pcm.length) return pcm;
      // Never carry a focus across a real gap, a handoff or a broken clock.
      if (cursor==null) cursor=start-DELAY;
      else if (Math.abs(at-start)>.01) { failed('input'); return pcm; }
      at=start+pcm.length/32;
      if (quiet) {
        if (until>=start && observedUntil>at) gap=at;
        until=-1;
      }
      if (at-cursor>1200) {
        // A network catch-up burst can contain seconds of audio in one
        // event loop tick. Keep it on ASR but skip it in the optional
        // worker. Discard stale estimates and the first straddling block.
        // The worker still owes exactly as many samples as before the gap.
        if (staleUntil<start) log({kind:'activity',via:'catchup'});
        cursor+=pcm.length/32;
        observedUntil=gap=until=-1;
        staleUntil=at+STEP;
        history.reset();
        return held.length ? Buffer.concat([drain(),pcm]) : pcm;
      }
      try {
        if (at-cursor>=STEP+DELAY && !deadline) limit(1200);
        child.stdin.write(pcm);
      } catch { failed(); return pcm; }
      // Bursts can exceed the latency budget even when CPU throughput
      // is healthy. Send the original once, resume on the next live frame.
      // A new close voice may be absent from the reference extractor.
      // Keep measuring. Flush only the held, not-yet-sent microphone
      // samples. Late estimates cannot replay those bytes.
      if (passThrough || at>until || at-cursor>180) return held.length ? Buffer.concat([drain(),pcm]) : pcm;
      held=Buffer.concat([held,pcm]);
      clearTimeout(rawTimer);
      rawTimer=setTimeout(()=>{
        if (!closed && held.length) upload(drain());
      },160);
      rawTimer.unref?.();
      return EMPTY;
    },
    drain,close,
  };
}
