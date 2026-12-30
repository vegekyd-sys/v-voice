// Optional blind listening on synthetic, author-approved calls. The caller
// chooses the rubric and registers the turns before either build is run.
// Never infer meaning from text, packet counts, or a new response alone.
// No audio, case names, identity, or transcript are returned by this module.
const needsAnswer=t=>['reply','follow'].includes(t?.expected);

// Input from scorePlan. Clip just the first fresh, rendered answer. Reject
// an old line even if the client enqueues it again, and never take audio
// beyond the next cue. Times are local to this trace and stay with the
// private audio operator. The reviewer gets shuffled, anonymous excerpts.
export function answerWindow(trace,turn) {
  if (!needsAnswer(turn)) throw Error('Expected an answer');
  if (!turn.eligible || !turn.replyLine || turn.replyLine===turn.line) return null;
  const onset=trace.events.find(e=>e.type==='enqueue' && e.line===turn.replyLine);
  if (!onset || onset.at<turn.start || onset.at>=turn.end) return null;
  const boundary=trace.events.find(e=>e.at>onset.at && (e.type==='clear' ||
    (e.type==='enqueue' && e.line!==turn.replyLine)));
  const end=Math.min(turn.end,boundary?.at??Infinity);
  const voice=trace.out.filter(([t,db,n])=>t>=onset.at && t<end && db> -55 && n===turn.replyLine);
  if (!voice.length) return null;
  // The observable times are frame ends. Include unvoiced consonants and
  // intervening pauses, but no part of the preceding or subsequent response.
  return {start:Math.max(onset.at,voice[0][0]-120),end:Math.min(end,voice.at(-1)[0]+180),
    voicedMs:voice.length*20};
}

export function answerLedger(pairs) {
  if (!pairs.length) throw Error('No registered questions');
  const summary=()=>({correct:0,timely:0,pass:0,wrong:0,unclear:0,missing:0});
  const result={questions:pairs.length,a:summary(),b:summary(),both:0,gained:0,lost:0,neither:0};
  const verdict=(row,total)=>{
    if (!needsAnswer(row.turn) || !['correct','wrong','unclear','missing'].includes(row.grade))
      throw Error('Invalid grade or target');
    if (row.grade!=='missing' && !row.window) throw Error('No fresh answer');
    total[row.grade]++;
    const timely=!!(row.complete && row.turn.eligible && row.turn.ok);
    if (timely) total.timely++;
    const pass=timely && row.grade==='correct';
    if (pass) total.pass++;
    return pass;
  };
  for (const [left,right] of pairs) {
    if (!left?.key || left.key!==right?.key || left.turn.expected!==right.turn.expected)
      throw Error('Unpaired questions');
    const a=verdict(left,result.a), b=verdict(right,result.b);
    result[a?(b?'both':'lost'):(b?'gained':'neither')]++;
  }
  return result;
}
