// This entrypoint has no local wallet, admin server, customer files or
// private certificates. Google terminates TLS and verifies the IAM invoker.
import {worker} from './run-worker.mjs';
import {runNexus} from './run-provider.mjs';
import {nativeProviders} from './realtime.mjs';
import {createUltraSpeech} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';
import {VolcAsrStream} from '../lab/volc-speaker/volc-asr.mjs';
import {offered} from './http.mjs';

process.umask(0o077);
const env = process.env;
const record = (data) => console.log(JSON.stringify(data));
const port = Number(env.PORT);
if (
  !env.K_SERVICE ||
  !env.K_REVISION ||
  !Number.isInteger(port) ||
  port < 1024 ||
  port > 65535 ||
  env.OPENROUTER_API_KEY ||
  env.VOICE_CLOUD_NEXUS_SOCKET ||
  env.FIREWORKS_API_KEY
)
  throw Error('Expected an isolated Cloud Run revision');
const providers = {native: nativeProviders(env)};
let guard;
if (typeof VOICE_GUARDED_COMPARISON !== 'undefined' && VOICE_GUARDED_COMPARISON) {
  // This operator-only test build is never the distributable image. It uses
  // the pre-existing guarded adapter to compare the same subscription.
  if (env.VOICE_RUN_NEXUS_KEY || env.VOICE_RUN_NEXUS_ACCOUNT_SHA256)
    throw Error('Ambiguous comparison route');
  const {guardedComparison} = await import('../scripts/candidate/run-comparison.mjs');
  guard = guardedComparison(env.VOICE_RUN_GUARD_SHA256, record);
}
if (guard || env.VOICE_RUN_NEXUS_KEY || env.VOICE_RUN_NEXUS_ACCOUNT_SHA256) {
  const apiKey = env.VOLCENGINE_ASR_API_KEY || env.VOLCENGINE_REALTIME_API_KEY;
  const speak = createUltraSpeech({apiKey: env.VOLCENGINE_REALTIME_API_KEY});
  if (!apiKey || !speak) throw Error('Missing speech credentials');
  const route =
    guard ?? runNexus({apiKey: env.VOICE_RUN_NEXUS_KEY, accountHash: env.VOICE_RUN_NEXUS_ACCOUNT_SHA256});
  if (!guard) await route.check();
  Object.assign(providers, {
    turnContext: true,
    ultraModel: route.model,
    chat: route.chat,
    speak,
    createAsr: (opts) => new VolcAsrStream({...opts, apiKey}),
  });
  record({event: 'voice.nexus', model: route.model, planVerified: !guard, comparison: !!guard});
}
const server = worker({digest: env.VOICE_RUN_TOKEN_SHA256, providers, record, validation: guard?.validation});
server.listen(port, '0.0.0.0', () =>
  record({event: 'voice.ready', models: offered(providers), ms: Math.round(process.uptime() * 1000)})
);
process.once('SIGTERM', () => server.close());
