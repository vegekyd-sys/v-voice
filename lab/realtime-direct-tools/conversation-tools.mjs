// One model round may call several tools in parallel. Those results belong
// together. A different question during the work gets its own completion.
// Local capability of a trusted tool definition. Survives descriptor
// spreads, but is never part of a provider schema or a model argument.
// Only an already confirmed request can benefit from this scheduling hint.
export const readOnly = Symbol('readOnly');
export const statusProbe = Symbol('statusProbe');

export class ConversationTools {
  #pending = new Map();
  #reads;
  #probes;
  #jobs = new Map();

  constructor(definitions = []) {
    const names = flag => new Set(definitions.filter(t => t?.[flag] === true).map(t => t.name));
    this.#reads = names(readOnly);
    this.#probes = names(statusProbe);
  }

  readsOnly(calls) { return Boolean(calls?.length && calls.every(c => this.#reads.has(c.name))); }

  // A background tool leaves the synchronous batch but still owns its
  // original invocation. An acknowledgement is not its final result.
  background(id, adopted = false) {
    if (this.#jobs.has(id)) return;
    const item = this.get(id);
    if (!item && !adopted) return;
    if (item) item.background = true;
    const job = {origin:item?.batch.origin, message:item?.batch.message};
    this.#jobs.set(id, job);
    return job;
  }
  completed(id) {
    const job = this.#jobs.get(id);
    this.#jobs.delete(id);
    return job;
  }
  get running() { return this.#jobs.size; }
  clear() {
    for (const item of this.#pending.values()) item.resolve?.({ignored:true});
    this.#jobs.clear();
    this.#pending.clear();
  }

  get size() { return this.#pending.size; }
  get(id) { return this.#pending.get(id); }

  // A streamed tool ID belongs to exactly one invocation. Repeated frames
  // must not steal a still-running job or create a second waiter for its ID.
  fresh(calls) {
    const seen = new Set();
    return calls.filter(({id}) => {
      if (this.#pending.has(id) || this.#jobs.has(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  // Register the whole batch before the first dispatch. Even a synchronous
  // rejection from the host cannot prematurely complete a partial batch.
  register(calls, {started, spoke, origin, message}) {
    const batch = {left: calls.length, terminalIds: [], spoke, origin, message, followedUp: false, accepting: true, ignored: true,
      statusOnly: calls.every(call => this.#probes.has(call.name))};
    for (const {id} of calls) this.#pending.set(id, {batch, started});
  }

  oldest() {
    let first = Infinity;
    for (const item of this.#pending.values()) if (!item.background) first = Math.min(first, item.started);
    return first;
  }

  followedUp() {
    for (const item of this.#pending.values()) item.batch.followedUp = true;
  }

  finish(id, result) {
    const item = this.get(id);
    if (!item) return;
    this.#pending.delete(id);
    const {batch} = item;
    batch.accepting &&= Boolean(item.background);
    const ignored = result?.ignored === true || result?.cancelled === true;
    batch.ignored &&= ignored;
    if (!item.background && !ignored) batch.terminalIds.push(id);
    if (--batch.left === 0) return batch;
  }
}
