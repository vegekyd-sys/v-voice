import {phoneModelOptions} from '../../lab/gpt-live-h5/model-options.mjs';

// The App page starts on the service's default model, as the web page does each time it loads
// (model-options.mjs: the default first, the previous choice only when the default is not offered).
// The App dials whatever model it has stored, from its page and from the island, the Action Button,
// Control Center and Siri alike, and before this it only left a stored model the service stopped
// offering. So an App that never chose kept SeedDuplex after the service's default moved on.
//
// Once per page load, while the App is bound and idle: ask the service for its default and for the model this caller
// last picked (/api/page/default-model, relayed by the App's `service` command, so no App update) and, when the App's
// own catalog offers it, pick it through the page's ordinary `model` command: the caller's last pick when there is one
// (12/05, Tianyi: the default unless the person picked another, then the one picked last), else the default. A pick on
// this page, or in the App's own model menu (seen as the App's model changing by itself), is told to the service
// (/api/page/model-choice): the page cannot keep it, its web view forgets everything when the App closes.
export function createDefaultModelFollower({fetchDefault, choose, remember = () => {}, attempts = 3}) {
  let state = 'waiting', target = null, latest = null, left = attempts, seen = null, expected = null;
  const ready = snapshot => snapshot?.bound === true && snapshot.active !== true && snapshot.phase !== 'ending'
    && snapshot.capabilities?.pageRequests >= 1 && Array.isArray(snapshot.models) && typeof snapshot.callID === 'string';
  const offered = (snapshot, id) => typeof id === 'string' && snapshot.models.some(m => m.id === id && m.available);
  function step() {
    const snapshot = latest;
    if (!ready(snapshot)) return;
    if (state === 'waiting') {
      state = 'asking';
      Promise.resolve().then(() => fetchDefault(snapshot.callID)).then(reply => {
        if (state !== 'asking') return;
        const defaultModel = typeof reply?.defaultModel === 'string' ? reply.defaultModel : null;
        target = offered(latest ?? snapshot, reply?.chosen) ? reply.chosen : defaultModel;
        state = target ? 'known' : 'done';
        step();
      }, () => { if (state === 'asking') state = 'done'; });
      return;
    }
    if (state !== 'known') return;
    // The App's catalog is not in yet (it then shows its built-in list), or this entry does not offer
    // the model (a guest is not offered SeedRealtime): keep the App's own model.
    if (!offered(snapshot, target)) return;
    const {model} = phoneModelOptions({models: snapshot.models, defaultModel: target}, snapshot.model);
    if (!model || model === snapshot.model) { state = 'done'; return; }
    state = 'choosing';
    expected = model;
    Promise.resolve().then(() => choose(model)).then(() => { if (state === 'choosing') state = 'done'; }, () => {
      expected = null;
      if (state !== 'choosing') return;
      state = --left > 0 ? 'known' : 'done';
    });
  }
  const told = model => { if (latest?.callID) Promise.resolve().then(() => remember(model, latest.callID)).catch(() => {}); };
  return {
    observe(snapshot) {
      latest = snapshot;
      // The App's model changed, and not because this page chose it: picked in the App's own menu.
      if (ready(snapshot) && seen !== null && snapshot.model !== seen && snapshot.model !== expected && state !== 'asking' && state !== 'choosing') told(snapshot.model);
      if (ready(snapshot)) { if (snapshot.model === expected) expected = null; seen = snapshot.model; }
      step();
    },
    // The person chose a model on this page: theirs stands, now and when the App opens again.
    chosen(model) { state = 'done'; if (typeof model === 'string') { expected = model; told(model); } },
    get state() { return state; },
  };
}

// The App's own list until it has read the service's catalog: its built-in three, with no word on which model watches
// the camera, and without SeedRealtime. A call started from the island before the App read /api/status (the one-connection
// dial skips it) then showed a photo button on SeedRealtime, 12/05. The entry's catalog (/api/page/default-model) fills in
// what that list lacks: which models watch the camera, and the call's own model. A list from the catalog (every entry says
// `directVision`) is the App's and is kept as it is; nothing is made pickable that the App cannot dial.
export function withCatalog(models, model, catalog) {
  if (!Array.isArray(models) || !Array.isArray(catalog) || models.some(m => m && Object.hasOwn(m, 'directVision'))) return models;
  const vision = new Set(catalog.filter(m => m?.directVision === true).map(m => m.id));
  const filled = models.map(m => ({...m, directVision: vision.has(m.id)}));
  const own = !filled.some(m => m.id === model) && catalog.find(m => m?.id === model);
  if (own) filled.push({id: own.id, label: typeof own.label === 'string' ? own.label : own.id, available: true, directVision: own.directVision === true});
  return filled;
}
