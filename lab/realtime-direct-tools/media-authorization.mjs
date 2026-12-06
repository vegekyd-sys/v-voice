// Whether this call may make pictures and videos is the Gateway's answer: `tools.catalog` for the call's
// conversation lists `exec` and `process`. It is asked before every creation (and before a lesson's picture
// or an account set-up). It used to be waited for, up to 20 s each time: with the Gateway stalled for 49 s
// (12/06 17:59, Candidate call 00d87939) two group photos each waited 20 s and failed, and V told the caller
// about the failures.
//
// The Gateway is still asked every time, and whatever it answers is followed:
// - it lists the tools: the creation goes ahead, and the time is remembered as the latest confirmation;
// - it answers without them, or refuses the request: this creation is refused, every creation still running
//   under this authorization is aborted (`signal`), and none goes ahead on an older confirmation until the
//   Gateway lists the tools again.
// Only a Gateway that does not answer (a timeout, no connection, an error it marks retryable) is handled
// differently. When it confirmed the tools within `freshMs`, the creation goes ahead after `graceMs` on that
// confirmation, and the question stays open: a refusal that comes later still aborts it. Without such a
// confirmation it waits at most `waitMs` and fails as unanswered; the question stays open, so a grant that
// comes later lets the next attempt through at once.
//
// What this gives up (written in the PR for Tianyi to decide): a permission withdrawn while the Gateway is not
// answering is not known to anyone until it answers; meanwhile a creation started within `freshMs` of the
// last confirmation goes ahead, and one finished before the Gateway answers is shown.

/** Gateway client errors that are no answer at all (lib/gateway-client.mjs), as opposed to a refusal. */
export const UNANSWERED_CODES = Object.freeze(new Set(['TIMEOUT', 'UNAVAILABLE', 'CONNECTION_CLOSED', 'TRANSPORT_ERROR', 'STOPPED']));
export const MEDIA_AUTHORIZATION = Object.freeze({graceMs: 3000, waitMs: 8000, freshMs: 5 * 60_000, requestTimeoutMs: 20_000});

/** An error a creation fails with, and its category for the audit (never the caller's words). */
export const mediaError = (message, kind) => Object.assign(Error(message), {kind});

const unanswered = error => UNANSWERED_CODES.has(error?.code) || error?.retryable === true;

/**
 * @param read      () => Promise<catalog>: the Gateway's tools.catalog for this call.
 * @param granted   catalog => boolean: whether it lets this call create.
 * @param confirmedAt when the catalog the call started with was read (that same clock), or null.
 */
export function createMediaAuthorization({read, granted, confirmedAt = null, now = () => performance.now(),
  graceMs = MEDIA_AUTHORIZATION.graceMs, waitMs = MEDIA_AUTHORIZATION.waitMs, freshMs = MEDIA_AUTHORIZATION.freshMs,
  audit = () => {}} = {}) {
  let confirmed = confirmedAt, denied = null, inflight = null, revocation = new AbortController();
  const deny = error => {
    denied = error;
    const running = revocation;revocation = new AbortController();
    running.abort(error);
    return {answer: 'denied', error};
  };
  // One question at a time: a stalled Gateway is not sent another one for every creation.
  const ask = () => inflight ??= Promise.resolve().then(read).then(
    catalog => {
      if (granted(catalog)) { confirmed = now(); denied = null; return {answer: 'granted'}; }
      return deny(mediaError('当前会话创作权限已撤回', 'authorization-revoked'));
    },
    error => unanswered(error) ? {answer: 'none', error} : deny(mediaError(String(error?.message ?? error), 'authorization-refused')),
  ).finally(() => { inflight = null; });
  const within = (promise, ms) => new Promise(resolve => {
    const timer = setTimeout(() => resolve({answer: 'pending'}), ms);timer.unref?.();
    promise.then(value => { clearTimeout(timer);resolve(value); });
  });
  return {
    /** Aborted when the Gateway refuses: creations under this authorization pass it on to their execution. */
    get signal() { return revocation.signal; },
    async authorize() {
      const startedAt = now();
      const fresh = !denied && confirmed !== null && startedAt - confirmed <= freshMs;
      const outcome = await within(ask(), fresh ? graceMs : waitMs);
      const ms = Math.round(now() - startedAt);
      if (outcome.answer === 'granted') { audit({outcome: 'granted', ms});return {provisional: false}; }
      if (outcome.answer === 'denied') { audit({outcome: outcome.error.kind === 'authorization-revoked' ? 'revoked' : 'refused', ms});throw outcome.error; }
      // No answer: a refusal given meanwhile (or later, by this same question) is what counts.
      if (denied) { audit({outcome: 'refused', ms});throw denied; }
      if (fresh) { audit({outcome: 'provisional', ms, ageMs: Math.round(startedAt - confirmed)});return {provisional: true}; }
      audit({outcome: 'unanswered', ms});
      throw mediaError('创作权限这次没有核验结果', 'authorization-unanswered');
    },
  };
}
