// A second opinion on a label, never on the words, user identity, floor or
// microphone. Only completed, already available observations in this call.
// The original ASR ordinal and the room's physical slots are left intact.
function evidence(t,local) {
  const segments=[],ids=new Set();
  let voiced=0,missing=0;
  for (const {segment:s,ms} of local) {
    if (ms<120) continue;
    if (s.ambiguous) return {mixed:true};
    if (!s.speakerId) { missing+=ms;continue; }
    ids.add(s.speakerId);
    if (s.id==null) return {};
    segments.push(s.id);
    voiced+=ms;
  }
  if (ids.size>1) return {mixed:true};
  const span=t.end-t.start;
  // Match the room's minimum for an identifiable voice. Sparse,
  // unassigned sound is different from a missing local observer.
  if (!voiced && missing && missing<Math.max(400,span*.4)) return {sparse:true};
  if (voiced<Math.max(1100,.55*span) || voiced>span || missing>Math.min(500,voiced/4)) return {};
  return {local:ids.values().next().value,segments,voiced};
}

export function reviewSpeaker(t,history,local,reference) {
  if (t.mixed || t.parts || t.timed || t.handoff || t.streaming) return;
  const {code,person}=t;
  const unknown=reason=>({reason});
  if (t.referenceConflict || t.presentInMix) return unknown('presence');
  if (t.activity==='overlap') return unknown('mixed');
  const away=t.activity==='other' || t.balance==='weak' || t.filteredFor;
  if (away && reference && person===reference) return unknown('conflict');
  if (!Number.isInteger(code) || code<=0 || code>=100 || !person) {
    // Never enrol an anonymous or provisional number. A late local
    // backfill for a missing label stays on the original room path.
    return code===0 && !t.who?.reliable ? unknown('weak') : undefined;
  }
  const cue=evidence(t,local);
  if (cue.mixed) return unknown('mixed');
  const clear=cue.local && !t.filteredFor && !t.contrast && !t.island &&
    !history.some(p=>p.end>t.start);
  const keep={person,...(clear && {cue})};
  const prior=history.filter(p=>p.code===code && !p.parts && !p.mixed);
  const previous=prior.at(-1);
  // Once multiple speakers have been heard, a distant fragment can
  // reuse a familiar cloud number. Don't extend it across a break on
  // that basis alone. Preserve a suffix of the same ongoing utterance.
  if (cue.sparse && !t.who?.local && (previous || history.some(p=>p.parts?.some(v=>v.code===code))) &&
      history.some(p=>p.parts || p.person && p.person!==person) &&
      !(previous && previous===history.at(-1) && t.start>=previous.end && t.start-previous.end<=400)) {
    // Abstaining on this fragment alone must not invalidate the
    // preceding raw number or clear a prior conflict or relabelling.
    return {reason:'weak',isolated:!previous?.review?.linked &&
      (!previous?.review?.reason || previous.review.isolated===true)};
  }
  const anchor=prior.findLast(p=>p.review?.cue);
  if (anchor && local.some(p=>p.ms>=400 && p.segment.speakerId &&
      p.segment.speakerId!==anchor.review.cue.local)) return unknown('conflict');
  // A numbered span in a split packet has already been distinguished
  // acoustically by the recognizer. A local segment shared with its
  // neighbour cannot erase that contrast (e.g. someone talking over TV).
  if (history.some(p=>p.parts?.some(v=>!v.streaming && v.code===code))) return {person};
  if (previous?.review?.linked) {
    const last=previous.review, id=last.person;
    if (away && id===reference || t.activity==='reference' && reference && id!==reference ||
        local.some(p=>p.ms>=120 && p.segment.speakerId && p.segment.speakerId!==last.linked))
      return unknown('conflict');
    // A cut-through after the speaker changed is not a suffix. More than
    // one independent segment must have supported a link before a brief
    // unknown continuation can inherit it.
    const confirmed=new Set(prior.filter(p=>p.review?.linked===last.linked && p.review.cue)
      .map(p=>p.review.cue.segments[0])).size>=2;
    const continuation=previous===history.at(-1) && t.start>=previous.end &&
      t.start-previous.end<=400 && last.cue;
    if (history.some(p=>p.end>previous.end && (p.mixed || p.parts))) return unknown('conflict');
    if (!clear && ((!confirmed && !continuation) || t.end-t.start>2200 || t.start<previous.end))
      return unknown('weak');
    return {...keep,person:id,linked:last.linked};
  }
  if (!clear) {
    if (!previous && history.some(p=>p.person && p.person!==person)) return unknown('weak');
    if (previous?.review?.reason && !previous.review.isolated) return unknown('weak');
    return keep;
  }
  if (previous && !previous.review?.reason) return keep;
  // Never equate two voices just because both were picked up in one
  // continuous local segment. Do not override a recorded speaker split.
  const matches=history.filter(p=>p.review?.cue?.local===cue.local && !p.mixed && !p.parts &&
    !p.review.cue.segments.some(s=>cue.segments.includes(s)));
  if (!matches.length) return keep;
  const id=matches[0].review.person;
  if (!id || id===person) return keep;
  if (away && id===reference || t.activity==='reference' && reference && id!==reference ||
      matches.some(p=>p.review.person!==id) ||
      history.some(p=>p.mixed || p.parts || p.review?.person===id && p.review.cue && p.review.cue.local!==cue.local))
    return unknown('conflict');
  const independent=new Set(matches.map(p=>p.review.cue.segments[0]));
  // One match needs two full voice windows, at least as long as
  // the local tracker's confirmation window, with 4s of speech in all.
  if (independent.size<2 && (cue.voiced<1600 || !matches.some(p=>
      p.review.cue.voiced>=1600 && p.review.cue.voiced+cue.voiced>=4000)))
    return unknown('weak');
  return {...keep,person:id,linked:cue.local};
}
