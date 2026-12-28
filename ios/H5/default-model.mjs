// One default per idle period. The native snapshot already checked transport support
// (H5Snapshot.swift); applying the web transport filter again would drop relay models.
// A manual pick is for the upcoming call only. Old services may still return "chosen".
export function createDefaultModelFollower({fetchDefault, choose, attempts = 3}) {
  let latest, cycle;
  function reset() {
    cycle = {state:'waiting', left:attempts};
  }
  reset();
  const ready = s => s?.bound === true && !s.active && s.phase !== 'ending'
    && s.capabilities?.pageRequests >= 1 && Array.isArray(s.models) && typeof s.callID === 'string';

  async function step(c) {
    if (!ready(latest)) return;
    if (c.state === 'waiting') {
      c.state = 'asking';
      try {
        const reply = await fetchDefault(latest.callID);
        if (c !== cycle || c.state !== 'asking') return;
        c.target = reply?.defaultModel;
        c.state = typeof c.target === 'string' ? 'known' : 'done';
      } catch {
        c.state = 'done';
        return;
      }
    }
    if (c.state !== 'known' || !ready(latest)) return;
    // The first snapshot may still be the built-in catalog. Never force a model
    // unavailable to this binding; wait for the native ready handshake instead.
    if (!latest.models.some(m => m.id === c.target && m.available)) return;
    if (latest.model === c.target) { c.state = 'done'; return; }
    c.state = 'choosing';
    try {
      await choose(c.target, latest.callID);
      c.state = 'done';
    } catch {
      if (c.state === 'choosing') c.state = --c.left > 0 ? 'known' : 'done';
    }
  }
  return {
    observe(snapshot) {
      // callID also changes when a call starts and ends entirely in the background.
      if (latest && (snapshot.callID !== latest.callID || snapshot.bound !== latest.bound
          || (snapshot.active && !latest.active) || (snapshot.phase === 'ending' && latest.phase !== 'ending'))) reset();
      latest = snapshot;
      void step(cycle);
    },
    chosen() { cycle.state = 'done'; },
    get state() { return cycle.state; },
  };
}
