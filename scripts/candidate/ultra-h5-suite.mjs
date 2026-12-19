import {inputKey, reviewControls, reviewRun} from './ultra-h5-evidence.mjs';
import {quietInput} from './ultra-h5-endpoints.mjs';
export {inputKey};

function median(values) {
  const sorted = [...values].sort((a,b) => a-b);
  const k = sorted.length >> 1;
  return sorted.length % 2 ? sorted[k] : (sorted[k-1] + sorted[k]) / 2;
}

// A single passing question, or a control chosen after seeing its answer,
// is not a release result. The caller supplies the planned cases in order.
export function reviewSuite(plan, pairs, {quietReception = false} = {}) {
  const kinds = new Set(['quiet','noisy','controls']);
  const used = new Set(), quiet = new Set(), noisy = new Set(), results = [];
  let index = 0, build, baselineBuild, route;
  function take(key, baseline = false) {
    const pair = pairs[index++];
    const r = pair?.report;
    if (!r || inputKey(r) !== key || used.has(r.run) || !r.run || !r.runtime || !r.toolDigest ||
        !r.model || r.streams !== 1 || !Array.isArray(r.input) || !r.input.length ||
        !Array.isArray(r.activity) || !Number.isFinite(r.capturedMs) ||
        r.mode !== (baseline ? 'single' : 'room')) throw Error('Unmatched recording');
    used.add(r.run);
    if (baseline) baselineBuild ??= r.runtime;
    else build ??= r.runtime;
    const path = JSON.stringify([r.model, r.effort, r.toolDigest]);
    route ??= path;
    if (route !== path || (baseline ? baselineBuild : build) !== r.runtime)
      throw Error('Mixed builds or routes');
    return pair;
  }
  if (!Array.isArray(plan) || !Array.isArray(pairs)) throw Error('Missing suite');
  for (const {kind, keys, repeat, inCallQuiet} of plan) {
    if (!['quiet','noisy','controls'].includes(kind) || !Number.isSafeInteger(repeat) || repeat < 1 ||
        !Array.isArray(keys) || keys.length !== (kind === 'controls' ? 3 : 1)) throw Error('Invalid case');
    // An isolated clip forgets the voice history accumulated earlier in
    // the call. Compare these questions *in situ* as an additional check.
    // The original noisy run still has to pass in its entirety.
    let selected;
    if (inCallQuiet !== undefined) {
      if (!quietReception || kind !== 'noisy' || !Array.isArray(inCallQuiet) || !inCallQuiet.length ||
          inCallQuiet.some((n,i) => !Number.isSafeInteger(n) || n < 1 || (i && n <= inCallQuiet[i-1])))
        throw Error('Invalid in-call questions');
      selected = new Set(inCallQuiet);
    }
    kinds.delete(kind);
    const rounds = [], timing = [];
    for (let run = 0; run < repeat; run++) {
      if (kind === 'controls') {
        rounds.push(reviewControls(keys.map(key => take(key))));
        continue;
      }
      const baseline = kind === 'quiet' || selected ? take(keys[0], true) : null;
      const {report, review} = take(keys[0]);
      if (report.control || report.checks.every(q => q.silence)) throw Error('Missing original question');
      (kind === 'quiet' ? quiet : noisy).add(report.source);
      const trial = reviewRun(report, review);
      if (!baseline) rounds.push(trial);
      else {
        const reference = reviewRun(baseline.report, baseline.review);
        // The old build is a comparator for the marked quiet questions,
        // not a release candidate for the new noisy behaviour. Retain its
        // entire review and reject a bad capture on either side.
        if (selected && inCallQuiet.some(n => !report.checks[n-1] || report.checks[n-1].silence))
          throw Error('Missing in-call question');
        const comparable = selected ? !baseline.report.issues.length &&
          inCallQuiet.every(n => reference.results[n-1].outcome === 'answered') : reference.pass;
        const round = {trial, reference, pass:trial.pass && comparable};
        if (quietReception) {
          round.reception = quietInput(baseline, {report, review}, selected);
          round.pass &&= round.reception.every(q => q.pass);
        }
        rounds.push(round);
      }
    }
    // Compare the same question across repetitions. A missing answer
    // never makes a median faster by disappearing from the denominator.
    if (kind === 'quiet' || selected) {
      for (const [i, item] of rounds[0].trial.results.entries()) {
        if (item.outcome === 'quiet' || (selected && !selected.has(i+1))) continue;
        const times = field => rounds.map(r => r[field].results[i]);
        const lag = rows => rows.every(q => q.outcome === 'answered') ? median(rows.map(q => q.lagMs)) : null;
        const referenceMs = lag(times('reference')), trialMs = lag(times('trial'));
        timing.push({question:i+1, referenceMs, trialMs,
          pass:referenceMs !== null && trialMs !== null && trialMs <= referenceMs});
      }
    }
    results.push({kind, rounds, timing, pass:rounds.every(r => r.pass) && timing.every(t => t.pass)});
  }
  if (kinds.size || index !== pairs.length || [...quiet].some(key => noisy.has(key)))
    throw Error('Incomplete or duplicated coverage');
  return {pass:results.every(r => r.pass), results};
}
