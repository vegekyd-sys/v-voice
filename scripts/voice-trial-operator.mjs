#!/usr/bin/env node
// Run offline from a trusted terminal. Never package with the portal.
import {readFileSync, statSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {extractTrial, restoreTrial} from '../cloud/hosted/import.mjs';
import {database, event, locked} from '../cloud/hosted/database.mjs';

process.umask(0o077);
const [action, arg, tenant = null] = process.argv.slice(2);
const {
  VOICE_TRIAL_ADMIN_FILE: file,
  VOICE_TRIAL_CA: trust,
  VOICE_OPERATOR: actor = '@operator',
} = process.env;
async function run() {
  if (action === 'extract') {
    if (process.stdout.isTTY || !arg?.startsWith('/')) throw Error('Pipe to private storage');
    const config = JSON.parse(readFileSync(arg));
    if (config.trial !== true || !config.db?.startsWith('/')) throw Error('Not a trial');
    const data = extractTrial(config.db);
    if (data.tenant !== config.site?.tenant) throw Error('Unexpected tenant');
    process.stdout.write(JSON.stringify(data));
    return;
  }
  if (
    !['restore', 'approve', 'bind', 'status'].includes(action) ||
    !file ||
    !trust ||
    statSync(file).mode & 0o077 ||
    !/^@[a-z0-9_-]{1,64}$/i.test(actor)
  )
    throw Error('Invalid operator');
  const env = parseEnv(readFileSync(file, 'utf8'));
  const url = new URL(env.POSTGRES_URL_NON_POOLING);
  if (
    !/^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname) ||
    url.username !== 'postgres.' + env.SUPABASE_PROJECT_REF ||
    url.port !== '5432' ||
    url.pathname !== '/postgres' ||
    env.SUPABASE_PROJECT_REF !== process.env.VOICE_TRIAL_PROJECT
  )
    throw Error('Unexpected database');
  const sql = database(
    {
      host: url.hostname,
      port: 5432,
      user: url.username,
      password: decodeURIComponent(url.password),
      database: 'postgres',
      ssl: {ca: readFileSync(trust, 'utf8'), rejectUnauthorized: true, servername: url.hostname},
    },
    'voice_operator'
  );
  try {
    if (action === 'restore') {
      const data = JSON.parse(readFileSync(0));
      if (!arg || data.tenant !== arg) throw Error('Unexpected installation');
      return await restoreTrial(sql, data);
    }
    if (action === 'status') {
      const [row] = await sql`select balance,review_hold,pending_hold,active,revision,
        exists(select from voice_trial.sites s where s.tenant=w.tenant) as bound
        from voice_trial.wallets w where tenant=${arg}`;
      if (!row) throw Error('No tenant');
      return row;
    }
    if (action === 'bind') {
      // Provision only a new mapping. Never take a running installation over.
      return await sql.begin(async (tx) => {
        const row = await locked(tx, arg);
        if (!row.profile.enabled || !/^voice_meter_[a-z0-9_]{1,40}$/.test(tenant))
          throw Error('Inactive installation or invalid meter role');
        const [role] = await tx`select rolcanlogin and pg_has_role(rolname,'voice_meter','USAGE') as member
          from pg_roles where rolname=${tenant}`;
        if (!role?.member) throw Error('Invalid meter membership');
        await tx`insert into voice_trial.sites(principal,tenant) values(${tenant},${arg})`;
        await event(tx, actor, arg, 'site.bind');
        return {bound: true};
      });
    }
    if (!/^[A-F0-9]{12}$/.test(arg)) throw Error('Invalid device code');
    return await sql.begin(async (tx) => {
      if (tenant && !(await locked(tx, tenant)).profile.enabled) throw Error('Inactive tenant');
      const ok = await tx`update voice_trial.grants set actor=${actor},tenant=${tenant} where code=${arg}
        and purpose=${tenant ? 'customer-pair' : 'operator-pair'} and actor is null and expires>${Date.now()} returning actor`;
      if (!ok.length) throw Error('Approval expired');
      await event(tx, actor, tenant, 'device.approved');
      return {approved: true, area: tenant ? 'customer' : 'operator'};
    });
  } finally {
    await sql.end({timeout: 5});
  }
}
try {
  const result = await run();
  if (result) console.log(JSON.stringify(result));
} catch (e) {
  // No arguments, data, SQL, credentials or stack traces in operator logs.
  console.error('Voice trial operation refused', String(e.code || e.name).slice(0, 40));
  process.exitCode = 1;
}
