// One ephemeral 16 kHz reference. The original microphone still feeds
// endpointing, attribution and recording. Only the ASR copy can be enhanced.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('./speaker-activity.py',import.meta.url));
const STEP=60, DELAY=10, BYTES=32*STEP, PACKET=4+BYTES;
const EMPTY=Buffer.alloc(0);
// Never keep a prior overlap longer than the room's own audio window.
const RECENT_MS=24000;

// Keep measurements only while a turn can still be revised. The presence
// head is evidence about the current reference, never a new speaker ID.
export function activityLog() {
  let rows=[];
  return {
    add(at,score) {
      if (!Number.isFinite(at) || !Number.isFinite(score) || score<0 || score>1 ||
          at<=(rows.at(-1)?.at??-1)) return;
      while (rows.length && rows[0].at<=at-32000) rows.shift();
      rows.push({at,score});
    },
    relation(start,end) {
      const samples=rows.filter(r=>r.at>start && r.at<=end);
      if (samples.length<5 || samples.length*STEP<(end-start)*.50) return;
      const yes=samples.filter(r=>r.score>=.60).length;
      const no=samples.filter(r=>r.score<=.20).length;
      if (yes>=samples.length*.53 && no<samples.length*.35) return 'reference';
      if (no>=samples.length*.8 && !yes) return 'other';
      if (yes>=6 && no>=6) return 'overlap';
    },
    current(start,now) {
      const latest=rows.slice(-5);
      if (latest.length<5 || latest[0].at<=start || now-latest[4].at>200) return;
      if (latest.every(r=>r.score>=.60)) return 'reference';
      if (latest.every(r=>r.score<=.20)) return 'other';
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
      if (cursor>staleUntil) history.add(cursor,score);
      // Discard exactly the output already delivered raw (including the
      // initial algorithmic delay). Keep microphone time across each pause.
      const available=held.length-Math.round((at-cursor)*32);
      if (available>BYTES) return failed('alignment');
      if (available>0) {
        held=held.subarray(available);
        upload(pcm.subarray(BYTES-available));
      }
      if (at-cursor<STEP+DELAY) { clearTimeout(deadline); deadline=null; }
      else limit(1200);
      onChange?.();
    }
  }
  return {
    relation:history.relation,current:history.current,ended:history.ended,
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
    overlap(now) {
      if (closed || !ready) return;
      if (until<now) log({kind:'activity',via:'isolate'});
      until=now+RECENT_MS;
    },
    isolating(now){return !closed && until>=now;},
    frame(pcm,start,quiet) {
      if (closed || !ready || !pcm.length) return pcm;
      // Never carry a focus across a real gap, a handoff or a broken clock.
      if (cursor==null) cursor=start-DELAY;
      else if (Math.abs(at-start)>.01) { failed('input'); return pcm; }
      at=start+pcm.length/32;
      if (quiet) until=-1;
      if (at-cursor>1200) {
        // A network catch-up burst can contain seconds of audio in one
        // event loop tick. Keep it on ASR but skip it in the optional
        // worker. Discard stale estimates and the first straddling block.
        // The worker still owes exactly as many samples as before the gap.
        if (staleUntil<start) log({kind:'activity',via:'catchup'});
        cursor+=pcm.length/32;
        until=-1;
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
      if (at>until || at-cursor>180) return held.length ? Buffer.concat([drain(),pcm]) : pcm;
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
