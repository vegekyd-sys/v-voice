// Which model each caller last picked on the App (12/05, Tianyi: the App, and so the island, starts on the service's
// default model unless the person has picked another; then on the one they picked last). The App's page cannot keep
// it (its web view keeps no storage across launches), so the service keeps it per caller, in a private file beside the
// App bindings. Only a model id, never anything said.
import {readFile, writeFile, rename, mkdir, chmod} from 'node:fs/promises';
import {dirname} from 'node:path';

const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,39}$/u;
const MAX_CALLERS = 500;

/** `file`: where to keep the picks (none: kept in memory only, for tests and services without one). */
export function createModelChoices({file = null} = {}) {
  let choices = null, writing = Promise.resolve();
  const load = async () => {
    if (choices) return choices;
    let stored = {};
    if (file) try { stored = JSON.parse(await readFile(file, 'utf8')); } catch { stored = {}; }
    choices = new Map(Object.entries(stored && typeof stored === 'object' ? stored : {})
      .filter(([caller, entry]) => typeof caller === 'string' && MODEL_ID.test(entry?.model ?? '')));
    return choices;
  };
  const save = () => {
    if (!file) return writing;
    const snapshot = JSON.stringify(Object.fromEntries(choices));
    writing = writing.then(async () => {
      await mkdir(dirname(file), {recursive: true, mode: 0o700});
      const next = file + '.next';
      await writeFile(next, snapshot, {mode: 0o600});
      await chmod(next, 0o600);
      await rename(next, file);
    }).catch(() => {});
    return writing;
  };
  return {
    /** The model `caller` last picked, or null. */
    async get(caller) { return (await load()).get(caller)?.model ?? null; },
    /** Keep `model` as `caller`'s pick. */
    async set(caller, model, now = Date.now()) {
      if (typeof caller !== 'string' || !caller || !MODEL_ID.test(model ?? '')) return false;
      const map = await load();
      map.delete(caller);
      map.set(caller, {model, at: now});
      while (map.size > MAX_CALLERS) map.delete(map.keys().next().value);
      await save();
      return true;
    },
  };
}
