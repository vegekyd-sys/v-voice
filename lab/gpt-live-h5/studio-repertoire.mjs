// The private profile supplies readings. This module owns the wire format.
export const joins = Object.freeze(['flow','land','turn']);
export const variants = Object.freeze(['sustain','accent','rebound']);
export const hands = Object.freeze(['left','right','none']);

// Only named decisions use this predicate. A legacy replay lacks *both*
// reading and join. Reject a malformed extension instead of downgrading it.
export function validReading(repertoire,choice) {
  if (typeof choice?.reading!=='string' || !Object.hasOwn(repertoire,choice.reading) ||
      !joins.includes(choice.join) || !hands.includes(choice.hand) ||
      !variants.includes(choice.variant)) return false;
  const entry=repertoire[choice.reading];
  if (entry.intent!==choice.intent || entry.subject!==choice.subject) return false;
  if (entry.intent==='hold')
    return choice.strength===0 && choice.hand==='none' && choice.variant==='sustain';
  if (!Number.isFinite(choice.strength) || choice.strength<=0 || choice.strength>1) return false;
  return entry.hands==='optional' || (entry.hands==='none')===(choice.hand==='none');
}

export const bothWaving = name=>name==='bothWave'||name==='bothWaveSmile';
export const smileLevel = n=>Number.isFinite(n)&&n>=0&&n<=1 ? n : undefined;
