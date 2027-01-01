// Pure loopback test of the installed service. Never inherit a model or
// payment credential from the operator running verification.
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join} from 'node:path';
import assert from 'node:assert/strict';

async function localPort() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const {port} = s.address();
  await new Promise(resolve => s.close(resolve));
  return port;
}

export async function verifyPortal(dir, temp) {
  const port = await localPort();
  const origin = 'http://127.0.0.1:' + port;
  const publicURL = origin + '/console/';
  const config = join(temp, 'portal.json');
  const db = join(temp, 'test.sqlite');
  const env = {HOME: temp, TMPDIR: temp, VOICE_PORTAL_CONFIG: config};
  const entry = join(dir, 'portal-main.mjs');
  const cli = (...args) =>
    execFileSync(process.execPath, [entry, ...args], {cwd: temp, env, encoding: 'utf8', timeout: 10000}).trim();
  await writeFile(config, JSON.stringify({publicURL, port, db, trial: true, services: ['ultra']}), {mode: 0o600});
  const server = spawn(process.execPath, [entry, 'serve'], {cwd: temp, env, stdio: ['ignore', 'pipe', 'inherit']});
  const done = once(server, 'close');
  const ready = Promise.race([
    once(server.stdout, 'data').then(([chunk]) => chunk.toString().includes('Voice portal listening')),
    done.then(() => false),
  ]);
  const timeout = setTimeout(() => server.kill(), 30000);
  async function client(tenant) {
    const section = tenant ? 'api/' : 'control/';
    let cookie = '',
      view = '';
    async function post(action, body = {}, expected = 200) {
      const r = await fetch(publicURL + section + action, {
        headers: {
          origin,
          cookie,
          'content-type': 'application/json',
          'x-voice-client': 'portal',
          'x-voice-view': view,
        },
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify(body),
      });
      assert.equal(r.status, expected, action + ' failed on installed portal');
      if (r.headers.has('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
      const result = await r.json();
      if (action === 'status') view = result.viewId;
      return result;
    }
    await post('overview', {}, 401);
    const url = new URL(cli('ticket', ...(tenant ? [tenant] : [])));
    assert.equal(url.origin + url.pathname, publicURL + (tenant ? '' : 'admin/'));
    const request = {ticket: new URLSearchParams(url.hash.slice(1)).get('ticket')};
    await post('ticket', request);
    await post('ticket', request, 400);
    const {who, mode} = await post('status');
    assert.equal(mode, 'trial');
    assert.equal(who.tenant, tenant ?? null);
    return post;
  }
  try {
    assert.equal(await ready, true, 'Installed portal did not start');
    for (const [path, area] of [
      ['', 'customer'],
      ['admin/', 'admin'],
    ]) {
      const r = await fetch(publicURL + path, {signal: AbortSignal.timeout(5000)});
      assert.equal(r.status, 200);
      assert.ok((await r.text()).includes('data-area="' + area + '" data-base="/console/"'));
    }
    const admin = await client();
    for (const tenant of ['alpha', 'bravo']) {
      await admin('create', {
        tenant,
        name: tenant,
        enabled: true,
        concurrency: 1,
        models: ['ultra'],
        rates: {asrSeconds: 100, ttsChars: 3, prompt: 2, cached: 1, completion: 4},
      });
    }
    const first = await client('alpha'),
      second = await client('bravo');
    const {order} = await first('order', {method: 'application', credits: 137, request: randomUUID()});
    assert.equal((await first('overview')).account.balance, 0);
    const decision = {tenant: 'alpha', id: order.id, credits: 137, action: 'approve'};
    await admin('decision', decision);
    await admin('decision', decision);
    assert.equal((await first('overview')).account.balance, 137000000);
    assert.equal((await second('statement', {tenant: 'alpha'})).entries.length, 0);
    assert.equal(JSON.parse(cli('status')).accounts, 2);
    await first('logout');
    await first('overview', {}, 401);
    console.log('Installed portal verified: both roles, two tenants, ticket replay, trial approval and isolation');
  } finally {
    clearTimeout(timeout);
    if (server.exitCode == null && server.signalCode == null) server.kill();
    await done;
  }
}
