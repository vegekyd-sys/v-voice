// Private test process only. Install before importing the Voice server.
// Gateway read-only mode cannot see a per-call media CLI or a lesson illustration.
import {registerHooks} from 'node:module';
import {realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

// Avoid process-wide spawn replacement. Use the same model-facing CLI descriptor
// and cut off the per-call runner before account resolution, file IO or submission.
export async function blockQaMedia(root, report) {
  if (typeof report !== 'function') throw new TypeError('Missing isolated QA audit sink');
  const target = pathToFileURL(realpathSync(resolve(root, 'lab/realtime-direct-tools/media-cli.mjs'))).href;
  const source = JSON.stringify(target + '?qa-original');
  const wrapper = [
    'export * from ' + source + ';',
    'import {createVoiceMediaCli as create} from ' + source + ';',
    'let guarded;',
    'export function installQaGuard(factory) {',
    '  if (guarded) throw Error("QA media guard already installed");',
    '  guarded = factory(create);',
    '}',
    'export function createVoiceMediaCli(options) { return guarded(options); }',
  ].join('\n');
  const hook = registerHooks({
    load(url, context, next) {
      if (url === target) return {format:'module', source:wrapper, shortCircuit:true};
      return next(url, context);
    },
  });
  const clients = new Map();
  let released = false;
  const deny = async () => Object.freeze({
    async execute() {
      report({kind:'qa-media-blocked', submission:'not-submitted'});
      throw Object.assign(Error('Automated QA cannot submit media'), {
        code:'QA_READ_ONLY', submission:'not-submitted',
      });
    },
  });
  try {
    const api = await import(target);
    if (typeof api.installQaGuard !== 'function') throw Error('Install QA media guard before loading Voice');
    api.installQaGuard(create => options => {
      const client = create(options);
      if (!client || released) return client;
      if (typeof client.forCall !== 'function' || !client.sessionAccounts) {
        throw Error('Unexpected isolated media client');
      }
      clients.set(client, client.forCall);
      client.forCall = deny;
      report({kind:'qa-media-guarded'});
      return client;
    });
  } finally {
    hook.deregister();
  }
  // Only after the operator has forbidden new automated dials, closed every
  // session and drained background work. Old QA runners remain inert forever.
  return {
    assertGuarded() {
      if (released || !clients.size || [...clients.keys()].some(c => c.forCall !== deny)) {
        throw Error('No verified QA media guard');
      }
    },
    release() {
      this.assertGuarded();
      for (const [c, forCall] of clients) c.forCall = forCall;
      released = true;
      clients.clear();
      report({kind:'qa-media-released'});
    },
  };
}
