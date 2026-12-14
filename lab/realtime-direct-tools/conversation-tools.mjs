// One model round may call several tools in parallel. Those results belong
// together. A different question during the work gets its own completion.
const ASIDES = new Map([
  ['memory', {ms: 1200, text: '我在翻之前的记录。'}],
  ['image', {ms: 8000, text: '图还在画，咱们可以接着聊。'}],
  ['shown', {ms: 0, text: '图出来了，你看一眼。'}],
]);

export class ConversationTools {
  #pending = new Map();
  #spoken = new Set();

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
  register(calls, {turn, started, spoke}) {
    const batch = {left: calls.length, spoke, followedUp: false, quiet: true, ignored: true,
      statusOnly: calls.every(call => call.name === 'process')};
    for (const {id} of calls) this.#pending.set(id, {batch, turn, started});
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
    clearTimeout(item.timer);
    const {batch} = item;
    batch.quiet &&= Boolean(item.background && batch.spoke);
    batch.ignored &&= result?.ignored === true || result?.cancelled === true;
    if (--batch.left === 0) return batch;
  }

  // Triggered only by real session activity. At most once per stage per call,
  // including parallel lookups. A cancelled, unheard offer costs no slot.
  activity(id, phase, offer) {
    const item = this.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    const line = ASIDES.get(phase);
    if (!line || this.#spoken.has(phase) || item.turn == null) return;
    const notify = () => {
      if (this.get(id) !== item || this.#spoken.has(phase)) return;
      if (phase === 'memory' && item.batch.spoke) return;
      offer({id, phase, turn: item.turn, text: line.text, sent: () => {
        this.#spoken.add(phase);
        item.batch.spoke = true;
      }});
    };
    if (!line.ms) return notify();
    item.timer = setTimeout(notify, line.ms);
    item.timer.unref?.();
  }

  stopNotices() {
    for (const item of this.#pending.values()) clearTimeout(item.timer);
  }
}
