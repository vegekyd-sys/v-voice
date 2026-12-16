// One model round may call several tools in parallel. Those results belong
// together. A different question during the work gets its own completion.
export class ConversationTools {
  #pending = new Map();

  get size() { return this.#pending.size; }
  get(id) { return this.#pending.get(id); }

  // A streamed tool ID belongs to exactly one invocation. Repeated frames
  // must not steal a still-running job or create a second waiter for its ID.
  fresh(calls) {
    const seen = new Set();
    return calls.filter(({id}) => {
      if (this.#pending.has(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  // Register the whole batch before the first dispatch. Even a synchronous
  // rejection from the host cannot prematurely complete a partial batch.
  register(calls, {started, spoke}) {
    const batch = {left: calls.length, spoke, followedUp: false, quiet: true, ignored: true,
      statusOnly: calls.every(call => call.name === 'process')};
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
    batch.quiet &&= Boolean(item.background && batch.spoke);
    batch.ignored &&= result?.ignored === true || result?.cancelled === true;
    if (--batch.left === 0) return batch;
  }
}
