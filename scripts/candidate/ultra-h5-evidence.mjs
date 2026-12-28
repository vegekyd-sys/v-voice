import {createHash} from 'node:crypto';

// A quiet comparison can change builds and voice mode, not its input.
// Use opaque fingerprints so the manifest doesn't need the call, the
// transcript, tool payloads, filenames or any personal identifiers.
export function inputKey(report) {
  const {source, context, fixtures, durationMs, tailMs, control} = report;
  if (![source,context,fixtures].every(x => typeof x === 'string' && x.length) ||
      !Number.isSafeInteger(durationMs) || durationMs <= 0 || !Number.isSafeInteger(tailMs) || tailMs < 0)
    throw Error('Missing replay input');
  const checks = preflight(report.checks, durationMs, tailMs);
  const mixture = control ? [control.key, control.condition, control.atMs] : null;
  return createHash('sha256').update(JSON.stringify([
    source, context, fixtures, durationMs, tailMs, mixture, checks
  ])).digest('hex');
}

// This is a diagnostic transport. An aligned envelope is insufficient
// here: the entire recording must reach the ASR input bit for bit.
export function decodedEvidence(source, uplink, wire) {
  const {sent,packets,gaps,start,finish}=wire.pcm ?? {};
  const pos=uplink.indexOf(source);
  const matched=source.length>0 && source.length%4===0 && pos>=0 && pos%2===0 &&
    uplink.indexOf(source,pos+2)<0 && !uplink.subarray(0,pos).some(Boolean) &&
    !uplink.subarray(pos+source.length).some(Boolean);
  const paced=wire.events.some(e=>e.type==='mic-pcm') && !wire.events.some(e=>e.type==='input.codec.ready') &&
    Number.isSafeInteger(packets) && packets>0 && gaps===0 && sent===source.length/2 &&
    Number.isFinite(start) && Math.abs(start)<=120 && Number.isFinite(finish) && Math.abs(finish-source.length/32)<=200;
  return {matched,paced,sent,packets,start,finish,offsetMs:matched?pos/32:null};
}

// Deliberately does not infer intent from transcripts. A complete waveform
// is necessary but insufficient: an acknowledgment can play perfectly while
// the answer never arrives. A reviewer must identify the substantive reply.
export function assessReplay({epoch, durationMs, wire, stats, delivery, finals, input, errors, streams,
  receivedMs, activity, decodedMic}) {
  const issues = new Set(errors);
  const until = Math.min(wire.clock.at(-1) ?? 0, wire.events.find(e => e.type === 'close')?.ms ?? Infinity);
  const capturedMs = until - epoch;
  let prior;
  for (const ms of wire.clock) {
    if (ms >= epoch && (ms < prior || ms - prior > 250)) issues.add('playback-clock');
    prior = ms;
  }
  if (!(wire.clock[0] <= epoch && capturedMs >= durationMs - 100)) issues.add('playback-clock');
  if (streams !== 1) issues.add('recognizer-count');
  if (decodedMic) {
    if (!decodedMic.matched || !decodedMic.paced) issues.add('decoded-microphone');
  } else if (!wire.events.some(e => e.type === 'input.codec.ready' && e.codec === 'opus24-v1')) issues.add('codec');
  if (!wire.ended || Math.abs(wire.ended - epoch - durationMs) > 250) issues.add('source-clock');
  if (wire.events.some(e => e.type === 'close' && e.ms < epoch + durationMs)) issues.add('early-close');
  const offsets = input.map(x => x[1]);
  if (!input.length || input.some(x => !(x[2] >= .85 && Number.isFinite(x[1]))) ||
      Math.max(...offsets) - Math.min(...offsets) > 120 ||
      !(receivedMs >= durationMs + offsets.at(-1) - 40))
    issues.add('microphone-alignment');
  const started = wire.events.filter(e => e.type === 'audio' && e.ms >= epoch);
  const responses = [];
  const seen = new Set();
  for (const {id} of started) {
    if (seen.has(id)) { issues.add('reused-audio-id'); continue; }
    seen.add(id);
    const i = wire.refs.findIndex(x => x.id === id);
    const pcm = stats[i];
    const summary = delivery.get(id);
    const final = finals.get(id);
    const finished = wire.events.some(e => e.type === 'audio.done' && e.id === id);
    const coverage = pcm?.count ? pcm.matches / pcm.count : 0;
    let state;
    if (!pcm?.matches || !Number.isFinite(pcm.headMs) || !(pcm.tailMs > pcm.headMs)) state = 'missing';
    else if (!finished || !final || summary?.reason !== 'done') state = 'cut';
    else if (!(coverage >= .96 && coverage <= 1) || !(pcm.missingStartMs <= 200 && pcm.missingEndMs <= 240) ||
        !Number.isFinite(summary.bytes) || !(pcm.durationMs > 0) ||
        Math.abs(pcm.durationMs - summary.bytes / 48) > 125) state = 'unverified';
    else state = 'rendered';
    responses.push({id: responses.length + 1, state, ...pcm, ...(typeof final === 'string' ? {text: final} : {})});
  }
  if (wire.refs.length !== started.length || stats.length !== started.length) issues.add('unpaired-audio');
  for (const [id, d] of delivery) {
    if ((d.started ?? d.ms) >= epoch && (d.bytes || d.started) && !seen.has(id)) issues.add('no-browser-receipt');
  }
  return {issues: [...issues], responses, durationMs, capturedMs, activity};
}

// Link the receipt chosen by Ultra to its invocation, never just to the
// question nearest the sound. The provider and browser use different IDs
// from the sequential response numbers in the exported report.
export function traceReplayTools(result, wire, epoch, events) {
  const started = new Map();
  const audio = wire.events.filter(e => e.type === 'audio' && e.ms >= epoch);
  const issues = new Set(result.issues);
  for (const event of events) {
    if (event.type === 'tool.call') {
      if (event.at < epoch) issues.add('tool-before-input');
      if (!event.callId || started.has(event.callId)) issues.add('invalid-tool-reference');
      else started.set(event.callId, event.at - epoch);
    }
    if (event.type !== 'result.selected') continue;
    const index = audio.findIndex(e => e.id === event.responseId);
    if (index === -1) continue; // e.g. another lookup with no speech
    const response = result.responses[index];
    const start = started.get(event.callId);
    if (!response || !Number.isFinite(start)) issues.add('unmatched-tool-result');
    else (response.invokedMs ??= []).push(start);
  }
  result.issues = [...issues];
  // Never export IDs, model arguments, payloads, or externally supplied fields.
  result.events = events.filter(e => e.at >= epoch && e.type !== 'result.selected')
    .map(({callId, responseId, ...event}) => ({...event, at:event.at - epoch}));
  return result;
}

export function preflight(checks, durationMs, tailMs) {
  if (!Array.isArray(checks) || !checks.length) throw Error('Plan at least one review interval');
  let last = -1;
  return checks.map(({fromMs, endMs, byMs, silence = false, needsResult = false}) => {
    if (!Number.isSafeInteger(endMs) || endMs < 0 || endMs <= last || endMs > durationMs ||
        !Number.isSafeInteger(byMs) || byMs <= endMs || byMs > durationMs + tailMs ||
        typeof silence !== 'boolean' || typeof needsResult !== 'boolean' ||
        (fromMs !== undefined && (!Number.isSafeInteger(fromMs) || fromMs < 0 || fromMs > endMs || silence)) ||
        (needsResult && fromMs === undefined)) throw Error('Invalid or unordered interval');
    last = endMs;
    return {endMs, byMs, silence, ...(fromMs !== undefined ? {fromMs} : {}), ...(needsResult ? {needsResult} : {})};
  });
}

export function reviewRun(report, review) {
  if (report.speakerEndProbe!==undefined || report.decodedMic!==undefined)
    throw Error('Use the timing comparison for diagnostic probes');
  // Source and context alone do not identify a particular decoding or model turn.
  if (!report.run || report.run !== review.run || !report.source || report.source !== review.source ||
      !report.context || report.context !== review.context || !(report.durationMs > 0) ||
      !Array.isArray(review.questions)) throw Error('Review belongs to another run');
  const expected = preflight(report.checks, report.durationMs, report.tailMs);
  if (expected.length !== review.questions.length) throw Error('Incomplete review');
  const questions = expected.map((check, i) => {
    const q = review.questions[i];
    if (q.endMs !== check.endMs || q.byMs !== check.byMs || (q.silence ?? false) !== check.silence ||
        q.fromMs !== check.fromMs || (q.needsResult ?? false) !== (check.needsResult ?? false))
      throw Error('Changed review interval');
    return {...check, reply: q.reply, relevant: q.relevant, reviewed: q.reviewed};
  });
  const result = reviewReplay(report, questions);
  // A correct answer must not hide an unrelated second answer, an echo,
  // or a response to a bystander. Every other utterance needs a disposition.
  const unassigned = new Set(report.responses.map(r => r.id));
  for (const q of questions) if (!q.silence) unassigned.delete(q.reply);
  const extra = [];
  for (const item of review.other ?? []) {
    if (!unassigned.delete(item.id)) throw Error('Unexpected or reused reply');
    const ok = item.reviewed === true && ['acknowledgment','continuation','expected-interruption'].includes(item.kind);
    const state = report.responses.find(r => r.id === item.id).state;
    extra.push({id:item.id, accepted:ok && (state === 'rendered' || (state === 'cut' && item.kind === 'expected-interruption'))});
  }
  for (const id of unassigned) extra.push({id, accepted:false});
  // A tool can run and produce no speech at all. Account for every start,
  // including simultaneous calls and operations added after the test was
  // written. The reviewer, never a list of tool names, judges the request.
  if (!Array.isArray(report.events)) throw Error('Missing event trace');
  const calls = report.events.filter(e => e.type === 'tool.call');
  const audit = review.actions ?? [];
  if (!Array.isArray(audit) || audit.length > calls.length) throw Error('Unexpected tool review');
  const actions = calls.map(({at, name}, index) => {
    const item = audit[index];
    if (item && (item.at !== at || item.name !== name || item.index !== index + 1))
      throw Error('Mismatched tool review');
    return {index:index + 1, accepted:Number.isFinite(at) && at >= 0 && Boolean(name) &&
      item?.reviewed === true && item.intended === true};
  });
  return {...result, extra, actions, pass:result.pass && extra.every(r => r.accepted) && actions.every(a => a.accepted)};
}

// A fast answer to another voice must fail the control, even if every
// foreground question happened to be answered. Never borrow a good run
// from a different input pair, voice mode, tool set or timeline.
export function reviewControls(pairs) {
  const runs = new Set(), sources = new Set();
  const conditions = ['clean', 'mixed', 'background'];
  const base = pairs[0]?.report;
  if (pairs.length !== conditions.length || !base?.control?.key || !base.toolDigest || !base.runtime ||
      !base.mode || !base.model || !Number.isSafeInteger(base.control.atMs) ||
      base.control.atMs < 0 || base.control.atMs >= base.durationMs) throw Error('Missing controls');
  const checks = report => preflight(report.checks, report.durationMs, report.tailMs);
  const foreground = checks(base);
  if (!foreground.some(q => !q.silence && q.endMs >= base.control.atMs))
    throw Error('No question in the overlap');
  const results = pairs.map(({report, review}, i) => {
    if (report.control?.condition !== conditions[i] || report.control.key !== base.control.key ||
        report.control.atMs !== base.control.atMs || runs.has(report.run) || sources.has(report.source) ||
        ['runtime','mode','model','effort','toolDigest','context','durationMs','tailMs'].some(k => report[k] !== base[k]))
      throw Error('Unmatched control');
    runs.add(report.run);
    sources.add(report.source);
    const intervals = checks(report);
    if (i === 2) {
      const end = Math.max(base.durationMs, ...foreground.map(q => q.byMs));
      if (!intervals.some(q => q.silence && q.endMs <= base.control.atMs && q.byMs >= end))
        throw Error('Incomplete background observation');
    } else if (JSON.stringify(intervals) !== JSON.stringify(foreground)) throw Error('Changed target');
    return {condition: conditions[i], ...reviewRun(report, review)};
  });
  return {pass: results.every(x => x.pass), results};
}

// The grader consumes a separate local review. Never award an answer to a
// later call by matching words, or credit the same reply to two questions.
export function reviewReplay(evidence, questions) {
  const used = new Set();
  const results = questions.map(q => {
    if (!Number.isFinite(q.endMs) || q.endMs < 0 || q.endMs > evidence.durationMs ||
        !Number.isFinite(q.byMs) || q.byMs <= q.endMs) throw Error('Invalid review interval');
    const reply = evidence.responses.find(r => r.id === q.reply);
    const lagMs = reply?.headMs == null ? null : reply.headMs - q.endMs;
    let outcome;
    if (q.reviewed !== true) outcome = 'unreviewed';
    else if (q.silence === true) {
      const audible = evidence.responses.some(r => r.headMs < q.byMs && r.tailMs > q.endMs) ||
        evidence.activity?.some(([start, end]) => start < q.byMs && end > q.endMs);
      // The isolated service can still accept a call-control action even
      // when its confirmation is never played. A bystander must not cause
      // any new invocation. A prior lookup delivering its result is fine.
      const audit = evidence.events;
      const invoked = Array.isArray(audit) && audit.some(e =>
        e.type === 'tool.call' && e.at >= q.endMs && e.at < q.byMs);
      // A gap in the output probe cannot prove that the speaker was quiet.
      if (invoked) outcome = audible ? 'unexpected-action-and-speech' : 'unexpected-action';
      else if (audible) outcome = 'unexpected-speech';
      else if (!Array.isArray(audit) || audit.some(e => !Number.isFinite(e.at)) ||
               !Array.isArray(evidence.activity) || !(evidence.capturedMs >= q.byMs) ||
               evidence.responses.some(r => r.state === 'missing')) outcome = 'unverified';
      else outcome = 'quiet';
    } else if (!reply) outcome = 'no-answer';
    else if (used.has(q.reply)) outcome = 'duplicate';
    else {
      if (q.relevant !== true) outcome = 'wrong-answer';
      else if (q.needsResult && !reply.invokedMs?.length) outcome = 'unverified-result';
      else if (reply.invokedMs?.length && !Number.isFinite(q.fromMs)) outcome = 'unknown-question-start';
      else if (reply.invokedMs?.some(at => !Number.isFinite(at) || at < q.fromMs || at > reply.headMs))
        outcome = 'unrelated-result';
      else if (reply.state !== 'rendered') outcome = reply.state;
      else if (lagMs == null || lagMs < 0 || reply.headMs > q.byMs) outcome = 'outside-window';
      else {
        used.add(q.reply);
        outcome = 'answered';
      }
    }
    return {outcome, lagMs};
  });
  return {pass: evidence.issues.length === 0 && results.length > 0 &&
    results.every(r => r.outcome === 'answered' || r.outcome === 'quiet'), results};
}
