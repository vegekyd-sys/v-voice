// Collector only. Match the official Nexus CLI's verifyApiKey -> users -> nexusPlanUsage.
// usageSavings uses list prices and cannot tell us how much plan allowance remains.
import {readFile, realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';

const host = 'api.fireworks.ai';
const origin = 'https://' + host;

export async function planWindows(get, now = Date.now()) {
  const identity = await get('/verifyApiKey');
  const account = identity.headers.get('x-fireworks-account-id')?.replace(/^accounts\//, '');
  const email = identity.headers.get('x-fireworks-developer-email');
  if (!account || !/^[\w-]+$/.test(account) || !email || /["\\\s]/.test(email))
    throw Error('Missing Nexus identity');

  const parent = 'accounts/' + account;
  const filter = new URLSearchParams({filter: 'email="' + email + '"', pageSize: '2'});
  const {users, nextPageToken} = await (await get('/v1/' + parent + '/users?' + filter)).json();
  const user = users?.[0];
  if (!Array.isArray(users) || users.length !== 1 || nextPageToken ||
      typeof user?.name !== 'string' || !user.name.startsWith(parent + '/users/') ||
      !/^accounts\/[\w-]+\/users\/[\w-]+$/.test(user.name) ||
      (user.email && user.email.toLowerCase() !== email.toLowerCase()))
    throw Error('Ambiguous Nexus identity');

  const plan = await (await get('/v1/' + user.name + '/nexusPlanUsage')).json();
  const windows = [];
  for (const [label, period] of [['月', plan.monthly], ['5 小时', plan.rollingWindow]]) {
    if (!period) continue;
    const {usedPercent, startTime, endTime} = period;
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || typeof endTime !== 'string' ||
        !/(Z|[+-]\d\d:\d\d)$/.test(endTime) || !(Date.parse(endTime) > now) ||
        (startTime != null && !(Date.parse(startTime) <= now))) continue;
    // Above the cap, overage may use separate credits. Plan remaining stays zero.
    windows.push({label, used: Math.min(usedPercent, 100), reset: Date.parse(endTime) / 1000});
  }
  if (!windows.length) throw Error('No active Nexus period');
  return windows;
}

async function collect() {
  const provider = 'fireworks-nexus';
  const config = JSON.parse(await readFile(join(homedir(), '.openclaw/openclaw.json'), 'utf8'));
  const spec = config.models?.providers?.[provider];
  if (!spec) return {state: 'unconfigured'};
  const ref = spec.apiKey;
  if (config.secrets?.egressProxy?.enabled !== true || spec.baseUrl !== origin + '/inference/v1' ||
      ref?.source !== 'store' || ref.provider !== 'default' || ref.id !== 'FIREWORKS_NEXUS_API_KEY')
    throw Error('Unexpected Nexus configuration');

  // Same protected provider runtime as Voice Ultra. Pin the db91.6 exports and
  // fail closed on ABI drift. Never read a raw store value or fall back to fetch.
  const dist = join(dirname(await realpath('/usr/local/bin/openclaw')), 'dist');
  const {prepareSecretsRuntimeSnapshot, activateSecretsRuntimeSnapshot} = await import(join(dist, 'runtime-BA_TxOCt.js'));
  const {n: providerAuth} = await import(join(dist, 'model-auth-runtime-config-DYRi1aQ4.js'));
  const {i: entries} = await import(join(dist, 'secret-store-CZM8IBOD.js'));
  const {o: isProtected} = await import(join(dist, 'sentinel-ZgmfESkJ.js'));
  const {buildGuardedModelFetch} = await import(join(dist, 'plugin-sdk/provider-transport-runtime.js'));
  if (!entries({}).some(e => e.name === ref.id && e.allowedHosts?.includes(host)))
    throw Error('Nexus egress denied');
  const cfg = {models: {providers: {[provider]: spec}}};
  activateSecretsRuntimeSnapshot(await prepareSecretsRuntimeSnapshot({config: cfg, includeAuthStoreRefs: false}));
  const auth = providerAuth({provider, cfg, secretSentinels: true});
  if (!isProtected(auth?.apiKey)) throw Error('Missing protected Nexus auth');
  const transport = buildGuardedModelFetch({...spec.models[0], provider, baseUrl: spec.baseUrl}, 6000);
  const windows = await planWindows(async path => {
    const response = await transport(origin + path, {method: 'GET', redirect: 'error',
      headers: {authorization: 'Bearer ' + auth.apiKey}});
    if (response.status !== 200) throw Error('Nexus unavailable');
    return response;
  });
  return {state: 'ready', windows};
}

// The hosted worker imports only the pure plan validator. Omit this private
// operator CLI and its local credential adapter entirely from that build.
if (typeof VOICE_CLOUD_BUILD==='undefined' && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Prevent transport diagnostics (including resource paths) from reaching stdout.
  process.env.OPENCLAW_LOG_LEVEL = 'silent';
  const result = await collect().catch(() => ({state: 'unavailable'}));
  process.stdout.write(JSON.stringify(result) + '\n');
}
