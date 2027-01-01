// This entrypoint has no local wallet, admin server, customer files or
// private certificates. Google terminates TLS and verifies the IAM invoker.
import {worker} from './run-worker.mjs';
import {runAsr, runNexus} from './run-provider.mjs';
import {boardProviders} from './board.mjs';
import {nativeProviders} from './realtime.mjs';
import {createUltraSpeech} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';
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
const providers = {native: nativeProviders(env), ...boardProviders(env.VOICE_RUN_DEEPSEEK_KEY)};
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
  const asr = runAsr(env);
  const speak = createUltraSpeech({apiKey: env.VOLCENGINE_REALTIME_API_KEY});
  if (!speak) throw Error('Missing speech credentials');
  let route = guard;
  if (!guard) {
    const {Pool, fetch} = await import('undici');
    // Preserve warm TLS connections between questions without sending any
    // keepalive inference. This dispatcher is scoped to the one Nexus origin.
    const pool = new Pool('https://api.fireworks.ai', {
      keepAliveTimeout: 65000, keepAliveMaxTimeout: 65000, connections: 16,
    });
    route = runNexus({
      apiKey: env.VOICE_RUN_NEXUS_KEY,
      accountHash: env.VOICE_RUN_NEXUS_ACCOUNT_SHA256,
      fetchImpl: (url, options) => fetch(url, {...options, dispatcher: pool}),
      record,
    });
    await route.check();
  }
  Object.assign(providers, {
    turnContext: true,
    ultraModel: route.model,
    ultraReady: route.ready,
    ultraMaintain: route.maintain,
    chat: route.chat,
    speak,
    createAsr: asr.createAsr,
  });
  record({
    event: 'voice.nexus',
    model: route.model,
    asr: asr.model,
    planVerified: !guard,
    comparison: !!guard,
  });
}
const server = worker({digest: env.VOICE_RUN_TOKEN_SHA256, providers, record, validation: guard?.validation});
server.listen(port, '0.0.0.0', () =>
  record({event: 'voice.ready', models: offered(providers), ms: Math.round(process.uptime() * 1000)})
);
process.once('SIGTERM', () => server.close());
