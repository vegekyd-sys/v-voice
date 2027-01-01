import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes, createHash, generateKeyPairSync, verify} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {worker} from '../cloud/run-worker.mjs';
import {guardedComparison} from '../scripts/candidate/run-comparison.mjs';
import {connectOperator} from '../scripts/candidate/run-operator.mjs';
import {RunCall, runRelay} from '../cloud/run-relay.mjs';
import {runNexus} from '../cloud/run-provider.mjs';
import {federation} from '../cloud/run-identity.mjs';
import {nexusModel, write} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {SEEDUPLEX_VOICES} from '../lab/seeduplex-realtime-provider.mjs';
import {CloudBridge, hostedVoice} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {deliveryMeter, edgeService} from '../cloud/edge.mjs';
import {ledger} from '../cloud/ledger.mjs';
import {apiRates, apiTariff} from '../cloud/api-prices.mjs';
import {runAsr} from '../cloud/run-provider.mjs';
import {phoneBoard} from '../scripts/candidate/phone-board.mjs';
import {checkPhoneLessons} from '../scripts/candidate/check-phone-lessons.mjs';

test('a ready audio service alone does not pass the signed-in lesson release check', () => {
  const voiceCloud = {board:true, liveBoard:true, summary:true, managedBoard:true, managedSummary:true, images:true, imageService:'deepseek-images'};
  const status = {ready:true, admission:{held:false}, gateway:{admitting:true, feishu:'per-conversation', voiceCloud}};
  assert.deepEqual(checkPhoneLessons(status), {liveBoard:true, summary:true, managedImages:true, imageService:'deepseek-images'});
  assert.throws(() => checkPhoneLessons({...status, gateway:{...status.gateway, voiceCloud:{...voiceCloud, imageService:'images'}}}), /DeepSeek/);
  for (const name of ['board', 'liveBoard', 'summary','managedBoard','managedSummary','images']) {
    const gateway = {...status.gateway, voiceCloud:{...voiceCloud, [name]:false}};
    assert.throws(() => checkPhoneLessons({...status, gateway}), new RegExp(name));
  }
  assert.throws(() => checkPhoneLessons({...status, admission:{held:true}}));
});

test('a board probe requires client content and excludes a missing photo, captions and keys from its evidence', async () => {
  const run = async (found, photosOnly = false, source = 'https://example.org/image') => {
    const events = [];
    let looked = false;
    const load = async name => {
      const real = await import('../lab/' + name + '.mjs');
      if (name.endsWith('/board-photo')) return {...real, createPhotoFinder:()=>({find:async () => {
        looked = true;
        return found ? {type:'image/jpeg', bytes:Buffer.alloc(5000), from:[source]} : null;
      }})};
      if (!name.endsWith('/board-director')) return real;
      return {...real, boardDirectorFromEnv:()=>({
        available:true, streams:true, forget(){}, observe(){},
        async run({onOp}) {
          onOp({op:'scene', title:'private-test-title', rev:1});
          onOp({op:'put', rev:2, block:{t:'photo', id:'p', query:'private-test-name'}});
          return {reason:'drawn',durationMs:120};
        },
      })};
    };
    const board = await phoneBoard({load, voice:{check:async()=>{},boardWriter:()=>async function* (){}}, now:()=>1000,
      photosOnly, playing:()=>true, log:(...args)=>events.push(args)});
    board.attach({unscripted:()=>false}, 'qa');
    board.event({type:'transcript', role:'user', final:true, text:'讲解一下地球为什么自转'});
    await until(() => looked);
    const result = board.finish(600);
    assert.equal(board.visible, photosOnly ? result.managedPictures > 0 : found);
    assert.doesNotMatch(JSON.stringify({events,result}), /private-test|地球|https:/);
    return result;
  };
  const empty = await run(false), shown = await run(true);
  assert.equal(empty.requests,1);
  assert.equal(empty.updates,0);
  assert.equal(empty.firstContentMs,null);
  assert.equal(shown.firstContentMs,400);
  assert.equal(shown.pictures,1);
  assert.equal(shown.duringAudio,true);
  const fallback = await run(true, true, 'https://search-image.deepseeksvc.com.example.org/image');
  assert.equal(fallback.pictures, 1);
  assert.equal(fallback.managedPictures, 0);
  assert.equal(fallback.firstPhotoMs, null);
  assert.equal(fallback.photoDuringAudio, false);
  const managed = await run(true, true, 'https://search-image.deepseeksvc.com/image');
  assert.equal(managed.managedPictures, 1);
  assert.equal(managed.firstPhotoMs, 400);
  assert.equal(managed.photoDuringAudio, true);
});

test('hosted Ultra pins one ASR transport per deployment with isolated transcription windows', () => {
  const key = {VOLCENGINE_REALTIME_API_KEY: 'fixture'};
  const model = 'seed-asr-realtime-2.5-261225';
  assert.throws(() => runAsr({VOICE_ULTRA_ASR: model}));
  assert.throws(() => runAsr({...key, VOICE_ULTRA_ASR: 'unknown'}));
  assert.equal(runAsr(key).createAsr({}).apiKey, 'fixture');
  const asr = runAsr({...key, VOICE_ULTRA_ASR: model});
  const a = asr.createAsr({}),
    b = asr.createAsr({});
  assert.equal(a.model, model);
  assert.equal(a.options.apiKey, 'fixture');
  assert.equal(a.multilingual, true);
  assert.ok(a.conversation);
  assert.notEqual(a.conversation, b.conversation);
});
test('only the Cloud Run deployment can opt Seed 2.5 into the lower ASR delay', async () => {
  const key = {VOLCENGINE_REALTIME_API_KEY: 'fixture'};
  const model = 'seed-asr-realtime-2.5-261225';
  assert.throws(() => runAsr({...key, VOICE_RUN_ASR_DELAY: 'low'}));
  assert.throws(() => runAsr({...key, VOICE_ULTRA_ASR: model, VOICE_RUN_ASR_DELAY: 'unknown'}));
  for (const option of [undefined, 'medium', 'low']) {
    const {createAsr} = runAsr({...key, VOICE_ULTRA_ASR: model, VOICE_RUN_ASR_DELAY: option});
    const wire = new EventEmitter();
    let session;
    wire.send = (data) => { session = JSON.parse(data).session; };
    wire.close = wire.terminate = () => { wire.readyState = 3; wire.emit('close'); };
    const asr = createAsr({
      transcriptionDelay: option === 'low' ? 'medium' : 'low',
      createWebSocket: () => wire,
    });
    const connected = asr.connect();
    wire.readyState = 1;
    wire.emit('open');
    wire.emit('message', Buffer.from('{"type":"session.created"}'));
    await connected;
    assert.deepEqual(session.audio.input.transcription, {model, delay: option || 'medium'});
    asr.close();
    wire.close();
  }
});
const sha = (s) => createHash('sha256').update(s).digest('hex');
const until = async (fn) => {
  for (let i = 0; i < 600; i++) {
    if (fn()) return;
    await delay(5);
  }
  assert.fail('operation did not complete');
};
async function setup(t) {
  const token = randomBytes(32).toString('hex');
  const traces = [],
    prompts = [],
    events = [],
    input = [],
    audio = [];
  let opens = 0,
    slot = 0;
  const providers = {
    ultraModel: nexusModel,
    createAsr: () => ({
      async connect() {
        opens++;
      },
      append(pcm) {
        input.push(...pcm);
      },
      close() {},
    }),
    async *chat({messages}) {
      prompts.push(JSON.stringify(messages));
      yield {
        type: 'usage',
        usage: {prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: {cached_tokens: 2}},
      };
      yield {type: 'text', text: '知道了。'};
    },
    async speak(_text, {onPcm}) {
      onPcm(Buffer.alloc(960, 1));
    },
  };
  const workers = await Promise.all(
    [0, 1].map(async () => {
      const server = worker({digest: sha(token), providers, record: (t) => traces.push(t), concurrency: 1});
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => server.close());
      return 'http://127.0.0.1:' + server.address().port;
    })
  );
  const connect = (id) =>
    new WebSocket(workers[slot] + '/v1/ultra', {
      headers: {authorization: 'Bearer ' + token, ...(id && {'x-voice-renew': id})},
    });
  const dial = () => new RunCall({connect, model: 'ultra', observe: (e) => events.push(e)});
  const bridge = new CloudBridge(
    {instructions: '测试', inputSampleRate: 16000, tools: [], onAudio: (b) => audio.push(b)},
    {speaker: SEEDUPLEX_VOICES.xiaohe},
    dial
  );
  t.after(() => bridge.close());
  return {
    workers,
    dial,
    token,
    bridge,
    traces,
    events,
    input,
    audio,
    prompts,
    opens: () => opens,
    move: () => (slot = 1),
  };
}

test('Cloud Run rejects an untrusted relay before upgrade and never exposes a wallet', async (t) => {
  const {workers, token} = await setup(t);
  const url = workers[0];
  assert.equal((await fetch(url + '/v1/catalog')).status, 401);
  const headers = {authorization: 'Bearer ' + token};
  assert.equal(
    (await fetch(url + '/v1/catalog', {headers: {...headers, origin: 'https://untrusted.invalid'}})).status,
    401
  );
  assert.equal((await fetch(url + '/v1/admin', {headers})).status, 404);
  assert.deepEqual((await (await fetch(url + '/v1/catalog', {headers})).json()).models, ['ultra']);
  await assert.rejects(once(new WebSocket(url + '/v1/ultra'), 'open'));
  assert.throws(() =>
    runRelay({VOICE_RUN_ORIGIN: 'https://bad.example/', VOICE_RUN_TOKEN: token, VOICE_RUN_ID_FILE: '/id'})
  );
});

test('one transient rejection before upgrade can recover without a second voice session', async (t) => {
  const service = await setup(t);
  const reject = createServer((_req, res) => res.writeHead(500).end());
  reject.listen(0, '127.0.0.1');
  await once(reject, 'listening');
  t.after(() => reject.close());
  let attempts = 0;
  const seen = [];
  const call = new RunCall({
    model: 'ultra',
    connect: () => ++attempts === 1
      ? new WebSocket('ws://127.0.0.1:' + reject.address().port)
      : new WebSocket(service.workers[0] + '/v1/ultra', {headers: {authorization: 'Bearer ' + service.token}}),
    observe: entry => seen.push(entry),
  });
  t.after(() => call.close());
  const bridge = new CloudBridge(
    {instructions: '测试', inputSampleRate: 16000, tools: [], onAudio() {}},
    {speaker: SEEDUPLEX_VOICES.xiaohe},
    () => call
  );
  await bridge.connect();
  assert.deepEqual(seen, [{event: 'handshake-retry', status: 500}]);
  assert.equal(attempts, 2);
  assert.equal(service.opens(), 1);
  bridge.close();
  await until(() => service.traces.length === 1);
});

test('an auth rejection, closed link, or persistent failure cannot trigger another call', async (t) => {
  const reject = createServer((req, res) => res.writeHead(Number(req.url.slice(1))).end());
  reject.listen(0, '127.0.0.1');
  await once(reject, 'listening');
  t.after(() => reject.close());
  for (const status of [301, 401, 403, 429, 500, 502, 503, 504]) {
    let attempts = 0;
    const call = new RunCall({
      model: 'ultra',
      connect: () => {
        attempts++;
        return new WebSocket('ws://127.0.0.1:' + reject.address().port + '/' + status);
      },
    });
    await once(call, 'close');
    assert.equal(attempts, status >= 500 ? 2 : 1);
  }
  const a = await setup(t);
  await a.bridge.connect();
  a.bridge.ws.current.ws.terminate();
  await until(() => a.traces.length === 1);
  assert.equal(a.opens(), 1);
  assert.deepEqual(a.events, []);
});

test('relay keeps only the current call’s Cloud Run affinity value across upgrades', async (t) => {
  const a = await setup(t),
    b = await setup(t);
  await Promise.all([a.bridge.connect(), b.bridge.connect()]);
  const call = a.bridge.ws,
    hints = [];
  const connect = call.connect;
  call.connect = (id, cookie) => {
    hints.push(cookie);
    return connect(id);
  };
  const upgrade = (...cookies) => call.current.ws.emit('upgrade', {headers: {'set-cookie': cookies}});
  upgrade('other=private; Secure', 'GAESA=invalid text', 'GAESA=sample_-1==; Path=/; Secure');
  call.renew();
  await until(() => a.events.length === 1);
  upgrade('GAESA=invalid,other=value', 'session=private');
  call.renew();
  await until(() => a.events.length === 2);
  upgrade('GAESA=updated; HttpOnly');
  call.renew();
  await until(() => a.events.length === 3);
  assert.deepEqual(hints, ['GAESA=sample_-1==', 'GAESA=sample_-1==', 'GAESA=updated']);
  assert.equal(b.bridge.ws.current.cookie, undefined);
  assert.doesNotMatch(JSON.stringify(a.events), /GAESA|sample_|private/);
});

test('live switch preserves the in-flight worker, PCM order, and exactly one logical receipt', async (t) => {
  const a = await setup(t);
  await a.bridge.connect();
  const call = a.bridge.ws;
  const db = ledger(':memory:');
  t.after(() => db.close());
  db.credit('trial', 'init', 10000000);
  const bill = db.open('trial', apiRates(['ultra']), 'ultra', 1, nexusModel, 'delivered', apiTariff);
  const meter = deliveryMeter('ultra', 16000, bill.usage);
  bill.connected();
  const expected = [];
  for (let step = 0; step < 3; step++) {
    call.renew();
    for (let i = 0; i < 25; i++) {
      const pcm = Buffer.alloc(640, step * 25 + i);
      a.bridge.sendAudio(pcm);
      expected.push(...pcm);
      meter.input(pcm, true);
      if (i === 5) await delay(2);
    }
    await until(() => a.events.length === step + 1);
  }
  await until(() => a.input.length >= expected.length);
  assert.deepEqual(a.input, expected);
  assert.deepEqual(
    a.events.map((e) => e.mode),
    ['live', 'live', 'live']
  );
  assert.equal(a.opens(), 1);
  assert.equal(a.traces.length, 0);
  a.bridge.close();
  await until(() => a.traces.length === 1);
  meter.close();
  bill.settle('complete');
  assert.equal(db.recent('trial').length, 2);
  assert.equal(db.held('trial'), 0);
  assert.equal(a.traces[0].usage.inputTicks, expected.length * 1.5);
  assert.equal(bill.usage.inputTicks, expected.length * 1.5);
});

test('a new instance waits for quiet, restores the last question, and never repeats greeting or tools', async (t) => {
  const a = await setup(t);
  await a.bridge.connect();
  const call = a.bridge.ws;
  a.bridge.sendUserMessage('蓝鲸暗号');
  await until(() => a.audio.length && !a.bridge.replyOpen());
  a.move();
  write(call, {op: 'state', paused: true});
  call.renew();
  await until(() => a.events.length);
  assert.equal(a.events[0].event, 'retry');
  assert.equal(a.opens(), 1);
  write(call, {op: 'state', paused: false});
  call.renew();
  await until(() => a.events.length === 2);
  assert.equal(a.events[1].mode, 'recall');
  assert.equal(a.opens(), 2);
  assert.equal(a.prompts.length, 1);
  a.bridge.sendUserMessage('刚才的暗号是什么？');
  await until(() => a.audio.length === 2);
  assert.match(a.prompts[1], /蓝鲸暗号/);
  assert.doesNotMatch(JSON.stringify(a.traces), /蓝鲸|暗号/);
});

test('a customer cannot inject internal renewal messages or a checkpoint', async (t) => {
  for (const frame of [{op: 'run.checkpoint'}, {op: 'open', continuation: []}]) {
    const a = await setup(t);
    await a.bridge.connect();
    const closed = once(a.bridge.ws, 'close');
    write(a.bridge.ws, frame);
    assert.equal((await closed)[0], 1006);
  }
});

test('Nexus preflight rejects mismatched accounts and exhausted plans without an inference call', async () => {
  let calls = 0,
    checks = 0,
    responseModel = nexusModel.split('/').at(-1),
    usedPercent = 100;
  const account = 'account-1',
    endTime = new Date(Date.now() + 3600000).toISOString();
  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(new URL(url).hostname, 'api.fireworks.ai');
    if (url.endsWith('/verifyApiKey'))
      return new Response(null, {
        headers: {
          'x-fireworks-account-id': 'accounts/' + account,
          'x-fireworks-developer-email': 'test@example.org',
        },
      });
    if (url.includes('/users?'))
      return Response.json({users: [{name: 'accounts/' + account + '/users/example'}]});
    if (url.endsWith('/nexusPlanUsage')) {
      checks++;
      return Response.json({monthly: {usedPercent, endTime}, rollingWindow: {usedPercent, endTime}});
    }
    calls++;
    assert.equal(JSON.parse(init.body).model, nexusModel);
    assert.equal(JSON.parse(init.body).reasoning_effort, 'low');
    const chunk = {model: responseModel, choices: [{delta: {content: 'ok'}}]};
    return new Response(
      (responseModel === null ? '' : 'data: ' + JSON.stringify(chunk) + '\n\n') + 'data: [DONE]\n\n'
    );
  };
  const route = (accountHash) => runNexus({apiKey: 'example', accountHash, fetchImpl});
  await assert.rejects(route(sha('other')).check(), /account/);
  const run = route(sha(account));
  await assert.rejects(run.chat({messages: []}).next(), /allowance/);
  assert.equal(calls, 0);
  usedPercent = 8;
  await Promise.all([run.ready(), run.ready()]);
  assert.equal(checks, 2);
  assert.equal((await Array.fromAsync(run.chat({messages: []})))[0].text, 'ok');
  assert.equal(calls, 1);
  assert.equal(checks, 2);
  for (const id of ['unrelated', undefined, null]) {
    responseModel = id;
    await assert.rejects(run.chat({messages: []}).next(), /response/);
  }
  usedPercent = 100;
  await assert.rejects(run.check(), /allowance/);
  await assert.rejects(run.ready(), /allowance/);
  assert.equal(calls, 4);
});

function planFixture() {
  const log = [];
  const start = Date.parse('2027-01-01T00:00:00Z');
  const mock = {time: 0, until: 3600000, reads: 0, inference: 0, usedPercent: 5};
  const route = runNexus({
    apiKey: 'fixture-only',
    accountHash: sha('example'),
    now: () => start + mock.time,
    record: event => log.push(event),
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'error');
      assert.equal(new URL(url).origin, 'https://api.fireworks.ai');
      if (url.endsWith('/verifyApiKey')) {
        mock.reads++;
        await mock.block;
        return new Response('verified', {headers: {
          'x-fireworks-account-id': 'accounts/example',
          'x-fireworks-developer-email': 'fixture@example.org',
        }});
      }
      if (url.includes('/users?'))
        return Response.json({users: [{name: 'accounts/example/users/one'}]});
      if (url.endsWith('/nexusPlanUsage')) {
        const period = {usedPercent: mock.usedPercent, endTime: new Date(start + mock.until).toISOString()};
        return Response.json({monthly: period, rollingWindow: period});
      }
      assert.equal(init.method, 'POST');
      mock.inference++;
      return new Response(null, {status: 401});
    },
  });
  return {route, mock, log};
}

test('Ultra refreshes once off the reply path and coalesces waiting calls at the hard deadline', async () => {
  const {route, mock, log} = planFixture();
  await route.check();
  mock.time = 44000;
  route.maintain();
  assert.equal(mock.reads, 1);
  const pause = Promise.withResolvers();
  mock.time = 45000;
  mock.block = pause.promise;
  route.maintain();
  route.maintain();
  assert.equal(mock.reads, 2);
  await route.ready();
  mock.time = 60000;
  let ready = false;
  const waiting = Promise.all([route.ready(), route.ready()]).then(() => {ready = true;});
  await new Promise(r => setImmediate(r));
  assert.equal(ready, false);
  pause.resolve();
  await waiting;
  assert.equal(mock.reads, 2);
  assert.equal(mock.inference, 0);
  assert.deepEqual(log, [
    {event:'voice.nexus.check', phase:'startup', ok:true, ms:0},
    {event:'voice.nexus.check', phase:'advance', ok:true, ms:15000},
  ]);
});

test('failed or expired plan checks cannot be concealed by a previous valid result', async () => {
  const {route, mock, log} = planFixture();
  mock.until = 48000;
  await route.check();
  mock.time = 46000;
  route.maintain();
  assert.equal(mock.reads, 1);
  mock.time = mock.until;
  await assert.rejects(route.ready(), /active Nexus period/);
  mock.until = 3600000;
  await route.ready();
  mock.time += 45000;
  mock.usedPercent = 100;
  route.maintain();
  await until(() => log.at(-1)?.phase === 'advance');
  assert.equal(log.at(-1).ok, false);
  const reads = mock.reads;
  route.maintain();
  assert.equal(mock.reads, reads);
  await assert.rejects(route.chat({messages: []}).next(), /allowance/);
  assert.equal(mock.inference, 0);
  assert.equal(log.at(-1).phase, 'inference');
});

test('a concurrent subscription refresh cannot restore a rejected credential', async () => {
  const {route, mock, log} = planFixture();
  await route.check();
  const pause = Promise.withResolvers();
  mock.time = 45000;
  mock.block = pause.promise;
  route.maintain();
  await assert.rejects(route.chat({messages: []}).next(), /Nexus request failed/);
  pause.resolve();
  await until(() => log.length === 2);
  assert.equal(log[1].ok, false);
  mock.usedPercent = 100;
  await assert.rejects(route.ready(), /allowance/);
  assert.equal(mock.reads, 3);
  assert.equal(mock.inference, 1);
});

test('the TLS phone can hang up after a renewal without the synchronous worker close creating a review', async (t) => {
  const a = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), 'run-edge-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'key',
      '-out',
      'cert',
      '-days',
      '1',
    ],
    {cwd: dir, stdio: 'ignore'}
  );
  const cert = join(dir, 'cert');
  const db = ledger(':memory:');
  const tenant = 'edge';
  const {token} = db.create({
    tenant,
    name: tenant,
    enabled: true,
    models: ['ultra'],
    tariff: apiTariff,
    concurrency: 1,
  });
  db.credit(tenant, 'trial', 1e7);
  let socket;
  const edge = await edgeService({
    tls: {cert: readFileSync(cert), key: readFileSync(join(dir, 'key'))},
    ledger: db,
    tenant,
    request: async () => ({
      status: 200,
      data: {trial: true, enabled: true, funded: true, models: ['ultra'], ultraModel: nexusModel},
    }),
    dial: () => (socket = a.dial()),
  });
  edge.server.listen(0, '127.0.0.1');
  await once(edge.server, 'listening');
  t.after(() => {
    edge.server.closeAllConnections();
    edge.server.close();
    db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const voice = await hostedVoice({
    VOICE_CLOUD_URL: 'wss://127.0.0.1:' + edge.server.address().port + '/v1/ultra',
    VOICE_CLOUD_TOKEN: token,
    VOICE_CLOUD_CA: cert,
  });
  let audio = 0;
  const bridge = voice.bridge(
    {instructions: 'test', inputSampleRate: 16000, tools: [], onAudio: () => audio++},
    {speaker: SEEDUPLEX_VOICES.xiaohe}
  );
  await bridge.connect();
  bridge.sendAudio(Buffer.alloc(3200));
  bridge.sendUserMessage('测试');
  await until(() => audio === 1 && !bridge.replyOpen());
  socket.renew();
  await until(() => a.events.length === 1);
  bridge.sendAudio(Buffer.alloc(3200));
  bridge.sendUserMessage('继续');
  await until(() => audio === 2 && !bridge.replyOpen());
  bridge.close();
  await until(() => !db.pending(tenant).length);
  await until(() => a.traces.some((e) => e.event === 'voice.stream'));
  assert.deepEqual(
    a.traces.filter((e) => e.event === 'voice.stream').map((e) => e.status),
    ['complete']
  );
  const entries = db.statement(tenant).entries.filter((r) => r.kind === 'ultra');
  assert.equal(entries.length, 1);
  const [{detail, delta}] = entries;
  assert.equal(detail.status, 'complete');
  assert.equal(detail.usage.receipts, 2);
  assert.equal(detail.qty.asrSeconds, 0.2);
  assert.equal(db.held(tenant), 0);
  assert.equal(delta, -2 * detail.cost);
  assert.ok(delta < 0);
});

test('Seoul identity refresh uses a pinned issuer and one short-lived service audience, fails closed on expiry', async (t) => {
  const {privateKey: key, publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const origin = 'https://trial-xxx.run.app';
  const provider =
    '//iam.googleapis.com/projects/12345/locations/global/workloadIdentityPools/voice-test/providers/oidc';
  const invoker = 'seoul@project.iam.gserviceaccount.com';
  const config = {issuer: 'https://example.org/voice', kid: 'one', key, subject: 'trial', provider, invoker};
  let clock = 1798720000,
    issued = 0,
    failed = false;
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    const data = JSON.parse(options.body);
    if (url === 'https://sts.googleapis.com/v1/token') {
      const [h, p, s] = data.subjectToken.split('.');
      assert.equal(
        verify('RSA-SHA256', Buffer.from(h + '.' + p), publicKey, Buffer.from(s, 'base64url')),
        true
      );
      const {iss, sub, exp, iat, aud} = JSON.parse(Buffer.from(p, 'base64url'));
      assert.deepEqual(
        {iss, sub, exp, iat, aud},
        {iss: config.issuer, sub: 'trial', exp: clock + 180, iat: clock, aud: provider}
      );
      assert.equal(data.audience, provider);
      assert.ok(!options.headers.authorization);
      return Response.json({access_token: 'scoped'});
    }
    assert.equal(
      url,
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + invoker + ':generateIdToken'
    );
    assert.equal(options.headers.authorization, 'Bearer scoped');
    assert.deepEqual(data, {audience: origin, includeEmail: true});
    if (failed) return new Response(null, {status: 403});
    issued++;
    return Response.json({
      token:
        'id.' +
        Buffer.from(JSON.stringify({aud: origin, email: invoker, exp: clock + 3600})).toString('base64url') +
        '.end',
    });
  };
  const identity = federation(config, origin, {now: () => clock * 1000, fetchImpl});
  t.after(() => identity.close());
  assert.throws(() => identity.current());
  await Promise.all([identity.ready(), identity.ready()]);
  const first = identity.current();
  assert.equal(issued, 1);
  clock += 3000;
  failed = true;
  await assert.rejects(identity.refresh(), /403/);
  assert.equal(identity.current(), first);
  clock += 605;
  assert.throws(() => identity.current());
  failed = false;
  await identity.ready();
  assert.notEqual(identity.current(), first);
  assert.equal(issued, 2);
  identity.close();
  assert.throws(() => identity.current());
});

test('comparison requires separate invoker credentials, exact 1214 receipts and a live operator', async (t) => {
  const token = randomBytes(32).toString('hex');
  const proxy = guardedComparison(sha(token), () => {});
  const site = randomBytes(32).toString('hex');
  const server = worker({
    digest: sha(site),
    providers: {native: {seeduplex: () => {}}},
    validation: proxy.validation,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'ws://127.0.0.1:' + server.address().port + '/qa/guarded-nexus';
  await assert.rejects(once(new WebSocket(url, {headers: {authorization: 'Bearer ' + site}}), 'open'));
  await assert.rejects(proxy.chat({messages: []}).next(), /Comparison unavailable/);
  const origin = 'https://trial.run.app',
    events = [];
  const jwt =
    't.' +
    Buffer.from(JSON.stringify({aud: origin, exp: Date.now() / 1000 + 3600})).toString('base64url') +
    '.test';
  class Socket extends WebSocket {
    constructor(_url, options) {
      super(url, options);
    }
  }
  let wrong = false;
  const adapter = {
    endpoint: 'https://api.fireworks.ai/inference/v1/chat/completions',
    modelId: nexusModel,
    async nexusFetch(dest, init) {
      assert.equal(dest, this.endpoint);
      assert.equal(JSON.parse(init.body).model, nexusModel);
      const e = {
        model: wrong ? 'other' : nexusModel.split('/').at(-1),
        choices: [{delta: {content: '七'}}],
        usage: {prompt_tokens: 23, completion_tokens: 1},
      };
      return new Response('data: ' + JSON.stringify(e) + '\n\ndata: [DONE]\n\n');
    },
  };
  const agent = connectOperator({origin, token, jwt, adapter, Socket, observe: (e) => events.push(e)});
  t.after(() => agent.stop());
  await until(() => events.length > 0);
  const ask = () => proxy.chat({messages: [{role: 'user', content: '3+4'}]});
  const parts = await Array.fromAsync(ask());
  assert.deepEqual(
    parts.map((p) => p.type),
    ['usage', 'text']
  );
  assert.equal(parts[1].text, '七');
  assert.equal(events.at(-1).prompt, 23);
  wrong = true;
  await assert.rejects(Array.fromAsync(ask()), /interrupted/);
  assert.doesNotMatch(JSON.stringify(events), /七|3\+4/);
});
