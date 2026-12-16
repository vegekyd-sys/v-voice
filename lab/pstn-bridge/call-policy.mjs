// Who may make V dial whom. This is the whole outbound surface: one person-to-
// person call at a time, to a number whose owner agreed to receive it, started by
// a designated person. Not a dialer: no lists, no campaigns, no automatic redial.

// Canonical E.164 only. The Shanghai format is not proof of business identity.
export const CN_MOBILE = /^\+861[3-9]\d{9}$/u;

const SH_FIXED = /^\+8621[2-9]\d{7}$/u;
export const isDialTarget = value => typeof value === 'string' && (CN_MOBILE.test(value) || SH_FIXED.test(value));

export function parsePolicy(raw, {macContinuity = false} = {}) {
  const initiators = raw?.initiators, callees = raw?.callees;
  if (!Array.isArray(initiators) || !initiators.length || initiators.some(id => typeof id !== 'string' || !/^ou_[A-Za-z0-9]+$/u.test(id))) throw Error('Name the Feishu users allowed to start calls');
  if (!Array.isArray(callees) || !callees.length) throw Error('List the consenting callee numbers');
  const seen = new Set();
  for (const c of callees) {
    if (!isDialTarget(c?.number) || (!macContinuity && SH_FIXED.test(c.number))) throw Error('Expected +86 mainland mobile (Mac also supports Shanghai fixed lines)');
    if (seen.has(c.number)) throw Error('Duplicate callee number');seen.add(c.number);
    // Consent is a record of who agreed and when, not a flag the caller can set.
    if (typeof c.consent?.by !== 'string' || !c.consent.by || Number.isNaN(Date.parse(c.consent?.at))) throw Error('Each callee needs a consent record (by, at)');
  }
  return Object.freeze({initiators:Object.freeze([...initiators]), callees:Object.freeze(callees.map(c => Object.freeze({number:c.number, label:c.label ?? null})))});
}


/** Admission is decided once per attempt; a refused or failed attempt is final. */
export function createCallPolicy(policy, {now = Date.now} = {}) {
  let active = null;
  return {
    admit({initiator, to, callerId}) {
      // Caller ID comes only from the provisioned trunk. A request that tries to
      // choose it is refused outright rather than silently ignored.
      if (callerId !== undefined) return {ok:false, reason:'caller-id-not-selectable'};
      if (!policy.initiators.includes(initiator)) return {ok:false, reason:'initiator-not-designated'};
      if (!isDialTarget(to)) return {ok:false, reason:'number-format'};
      const callee = policy.callees.find(c => c.number === to);
      if (!callee) return {ok:false, reason:'callee-not-consented'};
      const at = now();
      if (active) return {ok:false, reason:'line-busy'};
      active = {initiator, to, label:callee.label, admittedAt:at};
      return {ok:true, attempt:active};
    },
    release(attempt) {if (active === attempt) active = null;},
    active:() => active,
  };
}
