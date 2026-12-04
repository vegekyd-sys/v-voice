import {phoneModelOptions} from '../../lab/gpt-live-h5/model-options.mjs';

// The App page starts on the service's default model, as the web page does each time it loads
// (model-options.mjs: the default first, the previous choice only when the default is not offered).
// The App dials whatever model it has stored, from its page and from the island, the Action Button,
// Control Center and Siri alike, and before this it only left a stored model the service stopped
// offering. So an App that never chose kept SeedDuplex after the service's default moved on.
//
// Once per page load, while the App is bound and idle: ask the service for its default
// (/api/page/default-model, relayed by the App's `service` command, so no App update) and, when the
// App's own catalog offers it, pick it through the page's ordinary `model` command. A model the
// person picks on this page stands until the page loads again, as on the web.
export function createDefaultModelFollower({fetchDefault, choose, attempts = 3}) {
  let state = 'waiting', defaultModel = null, latest = null, left = attempts;
  const ready = snapshot => snapshot?.bound === true && snapshot.active !== true && snapshot.phase !== 'ending'
    && snapshot.capabilities?.pageRequests >= 1 && Array.isArray(snapshot.models) && typeof snapshot.callID === 'string';
  function step() {
    const snapshot = latest;
    if (!ready(snapshot)) return;
    if (state === 'waiting') {
      state = 'asking';
      Promise.resolve().then(() => fetchDefault(snapshot.callID)).then(reply => {
        if (state !== 'asking') return;
        defaultModel = typeof reply?.defaultModel === 'string' ? reply.defaultModel : null;
        state = defaultModel ? 'known' : 'done';
        step();
      }, () => { if (state === 'asking') state = 'done'; });
      return;
    }
    if (state !== 'known') return;
    // The App's catalog is not in yet (it then shows its built-in list), or this entry does not offer
    // the default (a guest is not offered SeedRealtime): keep the App's own model.
    if (!snapshot.models.some(m => m.id === defaultModel && m.available)) return;
    const {model} = phoneModelOptions({models: snapshot.models, defaultModel}, snapshot.model);
    if (!model || model === snapshot.model) { state = 'done'; return; }
    state = 'choosing';
    Promise.resolve().then(() => choose(model)).then(() => { if (state === 'choosing') state = 'done'; }, () => {
      if (state !== 'choosing') return;
      state = --left > 0 ? 'known' : 'done';
    });
  }
  return {
    observe(snapshot) { latest = snapshot; step(); },
    // The person chose a model on this page: theirs stands until the page loads again.
    chosen() { state = 'done'; },
    get state() { return state; },
  };
}
