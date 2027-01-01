// Separate from the customer install and the speech engine. In a native
// deployment both services open the same operator-owned SQLite database.
// An optional local adapter can use an unchanged upstream trial endpoint.
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {ledger} from './ledger.mjs';
import {portal, validateSite} from './portal-api.mjs';
import {identities} from './identity.mjs';
import {importTrial, noteDirectCall} from './trial-import.mjs';
import {stripeProcessor} from './stripe.mjs';
import {edgeService} from './edge.mjs';
import {runRelay} from './run-relay.mjs';
import {reactionProvider} from './reactions.mjs';
import {cloudConnection, siteRequest} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {models} from './catalog.mjs';
import {connect} from './hosted/database.mjs';
import {siteMeter} from './hosted/meter.mjs';
import {sitePortal} from './hosted/site.mjs';

process.umask(0o077);
const env = process.env;
const config = JSON.parse(readFileSync(env.VOICE_PORTAL_CONFIG));
const {db, publicURL, site, edge, port, trial = true, offers, defaultRates: defaults} = config;
const base = validateSite(publicURL);
if (
  !db?.startsWith('/') ||
  typeof trial !== 'boolean' ||
  (edge && !trial) ||
  (!trial && base.protocol !== 'https:')
)
  throw Error('Invalid wallet configuration');
const [action, argument, tenant = null] = process.argv.slice(2);
const hosted = env.VOICE_TRIAL_HOSTED_FILE && JSON.parse(readFileSync(env.VOICE_TRIAL_HOSTED_FILE, 'utf8'));
if (hosted && (!trial || !edge || action !== 'serve' || edge.worker !== 'cloud-run' ||
    !site?.tenant || site.tenant !== edge.tenant || env.VOICE_STRIPE_KEY || env.VOICE_STRIPE_WEBHOOK))
  throw Error('Hosted mode requires an isolated Cloud Run trial and a dedicated operator CLI');
const wallet = hosted ? siteMeter(connect(hosted.database,'voice_meter'),edge.tenant,db+'.outbox') : ledger(db, {trial});
const operator = env.VOICE_OPERATOR ?? '@operator';
if (!/^@[a-z0-9_-]{1,64}$/i.test(operator)) throw Error('Choose a local operator ID');

if (action === 'serve') {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid loopback port');
  const processor = stripeProcessor(env);
  if (processor?.live === true ? trial : !trial) throw Error('Check the wallet mode');
  let services = config.services;
  if (edge) {
    if (
      !Number.isInteger(edge.port) ||
      edge.port < 1024 ||
      edge.port > 65535 ||
      edge.port === port ||
      !site ||
      edge.tenant !== site.tenant ||
      (edge.worker !== undefined && edge.worker !== 'cloud-run')
    )
      throw Error('Invalid trial adapter');
    let accepting = false;
    const adapter = await edgeService({
      accepting: () => accepting,
      tls: {cert: readFileSync(edge.cert), key: readFileSync(edge.key)},
      ledger: wallet,
      tenant: edge.tenant,
      ...(edge.worker==='cloud-run' ? runRelay(env) : {dial: cloudConnection(env),request: siteRequest(env)}),
      reactions: reactionProvider(env.VOICE_CLOUD_REACTION_KEY),
    });
    services = adapter.services;
    await new Promise((resolve, reject) =>
      adapter.server.once('error', reject).listen(edge.port, '127.0.0.1', () =>
        Promise.resolve().then(() => wallet.recover()).then(resolve,reject))
    );
    accepting = true;
  }
  if (!Array.isArray(services) || !services.every(k => Object.hasOwn(models, k)))
    throw Error('Check the service catalog');
  const app = hosted ? {handle:sitePortal(config,hosted),shop:{mode:'hosted trial'}} : portal({
    ledger: wallet,
    publicURL,
    site,
    phones: config.phones,
    looks: config.trialLooks,
    processor,
    defaults,
    offers,
    services,
    edgeTenant: edge?.tenant,
    assets: new URL('./portal/', import.meta.url),
  });
  const server = createServer({requestTimeout: 20000, headersTimeout: 10000}, app.handle);
  server.listen(port, '127.0.0.1', () =>
    console.log('Voice portal listening on loopback', app.shop.mode, services)
  );
} else {
  const auth = identities(wallet);
  if (action === 'approve') {
    auth.approve(argument, operator, tenant);
    console.log('Approved one browser for', tenant ?? 'operator');
  } else if (action === 'ticket') {
    if (process.stdout.isTTY) throw Error('Pipe the one-time URL to a trusted browser launcher');
    if (argument && !wallet.profile(argument)?.enabled) throw Error('Inactive tenant');
    const grant = auth.grant('ticket', operator, argument || null);
    process.stdout.write(base.href + (argument ? '' : 'admin/') + '#ticket=' + grant.value + '\n');
  } else if (action === 'init-trial' && trial && site && config.account?.tenant === site.tenant) {
    wallet.bootstrap(config.account);
    if (argument === 'opening') console.log(importTrial(wallet, site.tenant, JSON.parse(readFileSync(0, 'utf8'))));
    else if (argument) throw Error('Unexpected argument');
    console.log('Initialized trial tenant', site.tenant);
  } else if (action === 'note-direct' && !argument && trial && site?.tenant && edge?.tenant === site.tenant) {
    const data = JSON.parse(readFileSync(0, 'utf8'));
    console.log(JSON.stringify(noteDirectCall(wallet, site.tenant, data, auth.log.bind(null, operator))));
  } else if (action === 'status') {
    const tenant = site?.tenant;
    console.log(
      JSON.stringify({
        trial,
        accounts: wallet.tenants().length,
        ...(tenant && {
          balance: wallet.balance(tenant),
          pending: wallet.pending(tenant).length,
          held: wallet.held(tenant),
          reviews: wallet.reviews({tenant}).rows.length,
        }),
      })
    );
  } else
    throw Error('Use serve, init-trial [opening], note-direct, approve CODE [TENANT], ticket [TENANT] or status');
  wallet.close();
}
