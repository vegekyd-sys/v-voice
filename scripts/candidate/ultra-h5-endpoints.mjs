// Compare the acoustic end (marked in advance) to two different events:
// 1. the reviewed caller transcript and 2. actual browser playout.
// No text matching or "next bubble" heuristic. A withheld reply, an
// incomplete name or a bad recording must remain visible in the pair.
import {inputKey} from './ultra-h5-evidence.mjs';

// In a comparison both sides must keep the same worker, coverage and
// split handling. Suppress just the notification, on the test host only.
export function probeSpeakerEnds(room, mode, log) {
  if (mode===undefined) return room;
  if (!room || !['observe','request'].includes(mode)) throw Error('Expected a room endpoint probe');
  return () => {
    const tracker=room();
    const watch=tracker.watchEnds;
    if (!watch) {
      tracker.close();
      throw Error('Missing speaker observer');
    }
    tracker.watchEnds=options=>{
      const observer=watch.call(tracker,{...options,onEdge(edge) {
        log('speaker-stop',{lagMs:edge.at-edge.stop});
        if (mode==='request') options.onEdge(edge);
      }});
      if (observer) log('speaker-observer');
      return observer;
    };
    return tracker;
  };
}

function times(report, review) {
  if (!report.run || report.run !== review.run || report.context !== review.context ||
      report.source !== review.source || !Array.isArray(report.issues) ||
      !Number.isFinite(report.capturedMs) || report.capturedMs <= 0 ||
      !Array.isArray(report.events) || !Array.isArray(report.responses) ||
      !Array.isArray(review.questions) || review.questions.length !== report.checks.length)
    throw Error('Incomplete timing review or mismatched run');
  const submissions = report.events.filter(e => e.type === 'user');
  const used = new Set();
  const rows = report.checks.map(({endMs, fromMs, silence}, index) => {
    const q = review.questions[index];
    if (q?.endMs !== endMs || q.reviewed !== true) throw Error('Unreviewed question');
    if (silence) return {endMs, silence:true};
    const {recognition, submission, reply, relevant} = q;
    if (endMs > report.capturedMs) {
      // A premature disconnect is a failed run. There is no evidence
      // whether ASR would have recognised a later question.
      if (recognition !== 'missing' || submission !== null || reply !== null || !report.issues.length)
        throw Error('Unexpected answer outside capture');
      return {endMs, recognition:'unobserved', submissionMs:null,
        firstSoundMs:null, state:'none', relevant:null};
    }
    const event = submissions[submission - 1];
    if (recognition === 'missing' ? submission !== null :
        (!['full','partial'].includes(recognition) || !Number.isSafeInteger(submission) || submission < 1 ||
         !Number.isSafeInteger(event?.at) || event.at < (fromMs ?? 0) || event.at > report.capturedMs))
      throw Error('Invalid reviewed transcript');
    // A single merged transcript can carry two questions. A reply may
    // only be credited once, even if it used the same merged transcript.
    const response = reply === null ? null : report.responses.find(x => x.id === reply);
    if (reply !== null) {
      if (!Number.isSafeInteger(reply) || reply < 1 || !response || used.has(reply) ||
          !['rendered','cut','unverified','missing'].includes(response.state) ||
          (response.state === 'missing' ? response.headMs != null : !Number.isFinite(response.headMs)) ||
          (response.headMs != null && !(response.headMs >= endMs && response.headMs <= report.capturedMs)) ||
          ![true,false,null].includes(relevant)) throw Error('Invalid reviewed audio');
      used.add(reply);
    }
    return {
      endMs, recognition, submissionMs:event ? event.at - endMs : null,
      firstSoundMs:response?.headMs == null ? null : response.headMs - endMs,
      state:response?.state ?? 'none', relevant:response ? relevant : null,
    };
  });
  return {issues:report.issues.length, rows};
}

// Diagnostics only. The full suite still checks actions, attribution,
// extra speech and cut or missing results, even when this looks faster.
export function compareEndpoints(reference, trial) {
  const a = reference.report, b = trial.report;
  if (a.run === b.run || inputKey(a) !== inputKey(b) || a.streams !== 1 || b.streams !== 1 ||
      !a.model || !a.toolDigest || a.model !== b.model ||
      a.effort !== b.effort || a.toolDigest !== b.toolDigest)
    throw Error('Different input or model, or duplicate run');
  const result={reference:times(a,reference.review), trial:times(b,trial.review)};
  if (a.decodedMic!==undefined || b.decodedMic!==undefined) {
    if (![a,b].every(r=>r.decodedMic?.matched===true && r.decodedMic.paced===true && !r.issues.length))
      throw Error('Unmatched original microphone transport');
    const lead=a.decodedMic.leadMs;
    if (lead!==b.decodedMic.leadMs || (lead!==undefined &&
        (!Number.isSafeInteger(lead) || lead<120 || lead%20 ||
         [a,b].some(r=>r.decodedMic.offsetMs!==lead))))
      throw Error('Unmatched microphone pre-roll');
    result.decodedMic=true;
  }
  if (a.speakerEndProbe!==undefined || b.speakerEndProbe!==undefined) {
    if (a.speakerEndProbe!=='observe' || b.speakerEndProbe!=='request' ||
        a.mode!=='room' || b.mode!=='room' || !a.runtime || a.runtime!==b.runtime)
      throw Error('Expected the same room build, first observing then requesting');
    for (const [report,side] of [[a,result.reference],[b,result.trial]]) {
      const count=type=>report.events.filter(e=>e.type===type).length;
      side.stops=count('speaker-stop');
      side.requests=count('asr-pause');
      // Startup precedes playback. The recorder validates its observer
      // count before trimming pre-roll events from this report.
      if (report.issues.length || side.requests>side.stops || report===a && side.requests)
        throw Error('Unusable speaker endpoint comparison');
    }
  }
  return result;
}

// A model may answer from context alone. Require an intact question on the
// trial side and flag a new mid-utterance cut even if all words survived.
// Count only manually attributed fragments, not other speech in the clip.
export function quietInput(reference, trial, questions) {
  const view = compareEndpoints(reference, trial);
  function input(row, question) {
    const {recognition, submissionMs} = row;
    const {fragmented} = question;
    const absent = recognition === 'missing' || recognition === 'unobserved';
    if (absent ? fragmented !== null : typeof fragmented !== 'boolean')
      throw Error('Unreviewed quiet input');
    return {recognition, submissionMs, fragmented};
  }
  return view.trial.rows.flatMap((row, i) => {
    if (row.silence || (questions && !questions.has(i+1))) return [];
    const a = input(view.reference.rows[i], reference.review.questions[i]);
    const b = input(row, trial.review.questions[i]);
    const pass = b.recognition === 'full' && (!b.fragmented || a.fragmented === true);
    return [{question:i+1, pass, reference:a, trial:b}];
  });
}
