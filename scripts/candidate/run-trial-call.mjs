#!/usr/bin/env node
// Paid acceptance only. Two installed artifacts, trial credit, one synthetic
// utterance, no Gateway. Operator and customer use isolated loopback sessions.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID, randomBytes, createHash} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {request} from 'node:http';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {resolve, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';

const [artifacts, tls, pcmPath, consent, modelId, replay] = process.argv.slice(2);
const statusLine = modelId === 'ultra' && replay === '--fixed-status';
if (
  process.argv.length !== (statusLine ? 8 : 7) ||
  consent !== '--paid-synthetic' ||
  !['seedrealtime', 'seeduplex', 'ultra'].includes(modelId)
)
  throw Error(
    'Specify the verified pack root, private TLS directory, synthetic 24 kHz PCM, --paid-synthetic and a voice model'
  );
process.umask(0o077);
const root = resolve(artifacts),
  engine = join(root, 'cloud'),
  phone = join(root, 'connector');
const tenant = 'run-fixture',
  origin = 'https://voice-qa.invalid',
  publicURL = origin + '/console/';
const load = (p) => import(pathToFileURL(join(phone, 'lab', p + '.mjs')));
const manifest = (d) => JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8'));
const pack = manifest(engine);
assert.equal(pack.schema, 'v-voice-cloud-v1');
assert.equal(pack.comparisonOnly, undefined);
assert.equal(manifest(phone).schema, 'v-voice-web-v1');
assert.equal(manifest(phone).version, pack.version);
assert.equal(manifest(phone).commit, pack.commit);
const {hostedVoice} = await load('realtime-direct-tools/cloud-connector');
const {SEEDUPLEX_VOICES} = await load('seeduplex-realtime-provider');
const audio = readFileSync(pcmPath);
const voiced = (b) => {
  let sum = 0;
  for (let i = 0; i + 1 < b.length; i += 2) sum += Math.abs(b.readInt16LE(i));
  return sum > 100 * b.length;
};
assert.ok(audio.length % 2 === 0 && audio.length <= 48000 * 12 && voiced(audio));
let end = 0;
for (let i = 0; i < audio.length; i += 960) if (voiced(audio.subarray(i, i + 960))) end = i + 960;
assert.ok(end);
const workerEnv = {};
for (const key of ['VOICE_RUN_ORIGIN', 'VOICE_RUN_TOKEN', 'VOICE_RUN_FEDERATION']) {
  if (!process.env[key]) throw Error('Missing private worker settings');
  workerEnv[key] = process.env[key];
}
const dir = mkdtempSync(join(tmpdir(), 'voice-run-test-'));
const cert = resolve(tls, 'local.pem');
const config = join(dir, 'local.json');
const token = randomBytes(32).toString('hex');
const env = {HOME: dir, TMPDIR: dir, VOICE_PORTAL_CONFIG: config, NODE_NO_WARNINGS: '1'};
const entry = join(engine, 'portal-main.mjs');
const cli = (...argv) =>
  execFileSync(process.execPath, [entry, ...argv], {cwd: dir, env, encoding: 'utf8', stdio: 'pipe'}).trim();
async function portPair() {
  const servers = [createServer(), createServer()];
  try {
    return await Promise.all(
      servers.map(async (server) => {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        return server.address().port;
      })
    );
  } finally {
    for (const server of servers) server.close();
  }
}
let port,
  edgePort,
  stage = 'bootstrap',
  server;
async function login(customer = false) {
  const section = customer ? 'api/' : 'control/';
  let cookie = '',
    view = '';
  const post = (action, body = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/console/' + section + action,
          method: 'POST',
          signal: AbortSignal.timeout(5000),
          headers: {
            host: new URL(origin).host,
            origin,
            cookie,
            'x-voice-client': 'portal',
            'content-type': 'application/json',
            'x-voice-view': view,
          },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(Error('Portal request failed'));
            return;
          }
          const issued = res.headers['set-cookie']?.[0];
          if (issued) cookie = issued.split(';')[0];
          let bytes = '';
          res
            .setEncoding('utf8')
            .on('data', (d) => (bytes += d))
            .on('error', reject)
            .on('end', () => {
              try {
                const r = JSON.parse(bytes);
                if (action === 'status') view = r.viewId;
                resolve(r);
              } catch (error) {
                reject(error);
              }
            });
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  const url = new URL(cli('ticket', ...(customer ? [tenant] : [])));
  await post('ticket', {ticket: new URLSearchParams(url.hash.slice(1)).get('ticket')});
  const {who, mode} = await post('status');
  assert.equal(mode, 'trial');
  assert.equal(who.tenant, customer ? tenant : null);
  return post;
}
async function talk(customer) {
  const fixed = statusLine ? (await load('realtime-direct-tools/task-progress')).TASK_FAILED_LINE : null;
  const voice = await hostedVoice({
    VOICE_CLOUD_URL: 'wss://127.0.0.1:' + edgePort + '/v1/ultra',
    VOICE_CLOUD_CA: cert,
    VOICE_CLOUD_TOKEN: token,
  });
  await voice.check(modelId);
  let first,
    heard = '',
    said = '',
    synthesized = '',
    speechChars = 0,
    fixedSound = false,
    done = false,
    failed = false;
  const bridge = voice.bridge(
    {
      instructions: '请直接用一句简短的中文回答，不超过三十个字。',
      inputSampleRate: 24000,
      wordless: 'drop',
      tools: [],
      nativeDuplex: modelId !== 'ultra',
      onTranscript(role, line, final, source, meta) {
        if (role === 'assistant' && final === false) {
          speechChars += Array.from(line).length;
          if (meta?.synthesisOnly) synthesized += line;
        }
        if (final) {
          if (role === 'user') heard += line;
          else if (role === 'assistant') said += line;
        }
      },
      onAudio(bytes) {
        if (voiced(bytes)) {
          first ??= performance.now();
          if (synthesized) fixedSound = true;
        }
      },
      onError() {
        failed = true;
      },
      onResponseDone() {
        if (first) done = true;
      },
    },
    {modelId, speaker: SEEDUPLEX_VOICES.xiaohe}
  );
  const start = performance.now();
  try {
    await bridge.connect();
    const connected = performance.now(),
      zero = connected + end / 48;
    const live = customer('overview').catch(() => null);
    const silence = Buffer.alloc(960);
    for (let i = 0; !done && !failed && performance.now() < zero + 16000; i += 960) {
      await wait(Math.max(0, connected + i / 48 - performance.now()));
      bridge.sendAudio(i < end ? audio.subarray(i, i + 960) : silence);
    }
    await wait(200);
    assert.equal((await live)?.account.active, 1);
    assert.ok(done && !failed && first && /天空|蓝色/.test(heard) && /散射|蓝光|蓝色光/.test(said));
    if (statusLine) {
      assert.ok(fixed && !synthesized);
      done = false;
      bridge.speakProgress(fixed, {source: 'task-progress'});
      const deadline = performance.now() + 10000;
      while (!done && !failed && performance.now() < deadline) await wait(20);
      assert.ok(done && !failed && fixedSound);
      assert.equal(synthesized, fixed);
    }
    return {connectedMs: Math.round(connected - start), firstPcmMs: Math.round(first - zero),
      ...(statusLine && {fixedChars: Array.from(synthesized).length, speechChars})};
  } finally {
    bridge.close();
  }
}
try {
  [port, edgePort] = await portPair();
  const settings = {
    publicURL,
    port,
    trial: true,
    db: join(dir, 'test.sqlite'),
    site: {tenant, phone: origin + '/voice/cloud/'},
    edge: {tenant, worker: 'cloud-run', port: edgePort, cert, key: resolve(tls, 'local.key')},
    account: {
      tenant,
      name: 'Cloud Run QA',
      sha256: createHash('sha256').update(token).digest('hex'),
      enabled: true,
      concurrency: 1,
      models: [modelId],
      tariff: 'api-20261231',
    },
  };
  writeFileSync(config, JSON.stringify(settings), {flag: 'wx'});
  cli('init-trial');
  stage = 'startup';
  server = spawn(process.execPath, [entry, 'serve'], {
    env: {...env, ...workerEnv},
    cwd: dir,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await Promise.race([
    once(server.stdout, 'data'),
    once(server, 'exit').then(() => {
      throw Error('startup');
    }),
    wait(25000, undefined, {ref: false}).then(() => {
      throw Error('timeout');
    }),
  ]);
  stage = 'login';
  const admin = await login(),
    customer = await login(true);
  stage = 'trial';
  const {order} = await customer('order', {method: 'application', credits: 100, request: randomUUID()});
  const approve = {tenant, id: order.id, credits: 100, action: 'approve'};
  await admin('decision', approve);
  await admin('decision', approve);
  const {account} = await customer('overview');
  assert.equal(account.balance, 100000000);
  assert.ok(account.supported.includes(modelId));
  stage = 'call';
  const times = await talk(customer);
  stage = 'settlement';
  for (let i = 0; i < 50 && (await customer('overview')).account.active; i++) await wait(100);
  const calls = (r) => r.entries.filter((e) => e.kind === modelId);
  const ledger = calls(await admin('statement', {tenant})),
    visible = calls(await customer('statement'));
  assert.equal(ledger.length, 1);
  assert.equal(visible.length, 1);
  const [row] = ledger;
  assert.equal(row.id, visible[0].id);
  assert.equal(row.detail.status, 'complete');
  assert.equal(row.detail.tariff, settings.account.tariff);
  assert.equal(
    row.detail.route,
    modelId === 'ultra' ? (await load('realtime-direct-tools/cloud-wire')).nexusModel : modelId
  );
  assert.equal(row.detail.unconfirmed, 0);
  if (statusLine) {
    assert.equal(row.detail.usage.receipts, 1);
    assert.equal(row.detail.usage.chatRequests, 1);
    assert.equal(row.detail.qty.ttsChars, times.speechChars);
  }
  assert.ok(row.delta < 0 && -row.delta === 2 * row.detail.cost);
  assert.equal(visible[0].delta, row.delta);
  assert.equal(visible[0].detail.cost, undefined);
  const status = JSON.parse(cli('status'));
  assert.equal(status.balance, account.balance + row.delta);
  assert.ok(status.trial && !status.pending && !status.held && !status.reviews);
  console.log(
    JSON.stringify({
      ok: true,
      commit: pack.commit,
      modelId,
      ...times,
      customerCalls: visible.length,
      adminCalls: ledger.length,
      unit: 'microcredits',
      trialTopup: account.balance,
      cost: row.detail.cost,
      charged: -row.delta,
      balance: status.balance,
      held: status.held,
    })
  );
} catch (error) {
  console.error('Trial call failed during ' + stage + ' (' + (error.code ?? 'unavailable') + ')');
  process.exitCode = 1;
} finally {
  if (server && server.exitCode === null && !server.signalCode) {
    const done = once(server, 'exit');
    server.kill('SIGTERM');
    await done;
  }
  rmSync(dir, {recursive: true, force: true});
}
