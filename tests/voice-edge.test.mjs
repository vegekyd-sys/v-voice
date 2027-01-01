import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {voiceService} from '../cloud/service.mjs';
import {edgeService, deliveryMeter} from '../cloud/edge.mjs';
import {ledger} from '../cloud/ledger.mjs';
import {rateKeys} from '../cloud/catalog.mjs';
import {nexusModel, readAudio} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {
  cloudConnection,
  siteRequest,
  hostedVoice,
  CloudBridge,
} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {SEEDUPLEX_VOICES} from '../lab/seeduplex-realtime-provider.mjs';
import {TASK_FAILED_LINE} from '../lab/realtime-direct-tools/task-progress.mjs';

const rates = {
  asrSeconds: 100,
  ttsChars: 3,
  prompt: 2,
  cached: 1,
  completion: 4,
  images: 12,
  grokIn: 100,
  grokOut: 200,
};
const profile = tenant => ({
  tenant,
  name: tenant,
  rates,
  models: ['ultra', 'grok', 'images'],
  enabled: true,
  concurrency: 1,
});
test('a discarded answer cannot freeze a bill for a playback vote, or hide missing delivered usage', () => {
  const vote = {stage:'ultra-turn',responseId:'bg',playbackOnly:true,usage:null,chars:0,tools:[]};
  for (const [extra,caption,unconfirmed] of [[{},false,0],[{failed:true},false,1],[{chars:2},false,1],
    [{tools:['call']},false,1],[{playbackOnly:false},false,1],[{},true,1]]) {
    const db=ledger(':memory:');
    db.credit('site','trial',1e6);
    const call=db.open('site',rates),m=deliveryMeter('ultra',24000,call.usage);
    m.input(Buffer.alloc(48000),true);
    m.output({op:'onDiagnostic',args:[{...vote,...extra}]});
    if(caption)m.output({op:'onTranscript',args:['assistant','你好',false,null,{responseId:'bg'}]});
    m.close();
    assert.equal(call.settle().unconfirmed,unconfirmed);
    assert.equal(db.held('site')>0,Boolean(unconfirmed));
    db.close();
  }
});
test('fixed Ultra lines pay for delivered TTS only, never exempt answer IDs with missing or conflicting receipts', () => {
  for (const mode of ['fixed', 'text-only', 'mixed', 'collision', 'control', 'unknown', 'tts-failed']) {
    const db = ledger(':memory:');
    db.credit('site', 'trial', 1e6);
    const call = db.open('site', rates);
    const meter = deliveryMeter('ultra', 24000, call.usage);
    const id = 'status';
    const caption = meta => meter.output({
      op: 'onTranscript', args: ['assistant', TASK_FAILED_LINE, false, 'task-progress', meta],
    });
    const report = data => meter.output({op: 'onDiagnostic', args: [data]});
    caption({responseId: mode === 'unknown' ? '' : id, synthesisOnly: mode !== 'text-only'});
    if (mode === 'fixed') caption({responseId: id, synthesisOnly: true});
    if (mode === 'mixed') caption({responseId: id});
    if (mode === 'collision') report({
      stage: 'ultra-turn', responseId: id, usage: {prompt: 10, completion: 6},
    });
    if (mode === 'control') report({
      stage: 'ultra-turn', responseId: id, playbackOnly: true, usage: null, chars: 0, tools: [],
    });
    if (mode === 'tts-failed') report({stage: 'ultra-tts-failed'});
    meter.close();
    const detail = call.settle();
    assert.equal(db.held('site') > 0, mode !== 'fixed', mode);
    if (mode === 'fixed') {
      assert.equal(detail.usage.chatRequests, 0);
      assert.equal(detail.qty.ttsChars, 2 * Array.from(TASK_FAILED_LINE).length);
      assert.equal(db.balance('site'), 1e6 - 2 * rates.ttsChars * detail.qty.ttsChars);
    }
    db.close();
  }
});
test('trial delivery meter counts PCM, successful captions and distinct verified usage, never final transcripts twice', () => {
  const db = ledger(':memory:');
  db.credit('site', 'trial', 1e6);
  const call = db.open('site', rates),
    meter = deliveryMeter('ultra', 24000, call.usage);
  meter.input(Buffer.alloc(48000), true);
  meter.output({op: 'onTranscript', args: ['assistant', '你好', false, null, {responseId: 'one'}]});
  meter.output({op: 'onTranscript', args: ['assistant', '你好', true, null, {responseId: 'one'}]});
  meter.output({op: 'onTranscript', args: ['user', 'private', true]});
  const report = {
    op: 'onDiagnostic',
    args: [{stage: 'ultra-turn', responseId: 'one', usage: {prompt: 20, cached: 3, completion: 4}}],
  };
  meter.output(report);
  meter.close();
  assert.deepEqual(call.settle().qty, {asrSeconds: 1, ttsChars: 2, prompt: 17, cached: 3, completion: 4});
  assert.equal(db.balance('site'), 1e6 - 2 * (100 + 6 + 34 + 3 + 16));
  const next = db.open('site', rates),
    partial = deliveryMeter('ultra', 16000, next.usage);
  partial.output(report);
  partial.output(report);
  partial.output({
    op: 'onDiagnostic',
    args: [{stage: 'ultra-turn', responseId: 'two', usage: {prompt: 1, cached: 20, completion: 7}}],
  });
  partial.close();
  assert.equal(next.settle().unconfirmed, 2);
  assert.equal(next.usage.prompt, 20);
  assert.ok(db.held('site') > 0);
  assert.doesNotMatch(JSON.stringify(db.statement('site')), /private|你好/);
  db.close();
});
test(
  'TLS trial edge isolates its site, charges the local wallet and preserves voice frames, no calls on a probe',
  {timeout: 12000},
  async t => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-edge-'));
    const upstream = ledger(':memory:'),
      db = ledger(':memory:');
    const original = upstream.create(profile('original')),
      site = db.create({
        ...profile('site'),
        models: [...profile('site').models, 'reactions'],
        rates: {...rates, ...Object.fromEntries(rateKeys('reactions').map(k => [k, 3]))},
      }),
      other = db.create(profile('other'));
    upstream.credit('original', 'original', 1e6);
    const servers = [];
    t.after(() => {
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
      rmSync(dir, {recursive: true, force: true});
      upstream.close();
      db.close();
    });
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
    const tls = {cert: readFileSync(join(dir, 'cert')), key: readFileSync(join(dir, 'key'))};
    const start = async (server, token) => {
      servers.push(server);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return {
        VOICE_CLOUD_URL: 'wss://127.0.0.1:' + server.address().port + '/v1/ultra',
        VOICE_CLOUD_TOKEN: token,
        VOICE_CLOUD_CA: join(dir, 'cert'),
      };
    };
    let images = 0;
    const providers = {
      ultraModel: nexusModel,
      createAsr: () => ({async connect() {}, append() {}, close() {}}),
      async *chat() {
        yield {type: 'text', text: '你好。'};
        yield {
          type: 'usage',
          usage: {prompt_tokens: 20, completion_tokens: 3, prompt_tokens_details: {cached_tokens: 4}},
        };
      },
      async speak(text, {onPcm}) {
        onPcm(Buffer.alloc(4800, 1));
      },
      native: {
        grok: r => ({
          connect() {
            r.onReady();
          },
          sendAudio: p => r.onAudio(p, {}),
          close() {},
        }),
      },
      search: async q => {
        images++;
        return {perSecond: 1, results: [{title: q}]};
      },
    };
    const upper = await start(voiceService({ledger: upstream, tls, providers}), original.token);
    const relay = {tls, tenant: 'site', ledger: db, request: siteRequest(upper), dial: cloudConnection(upper)};
    const reactions = [];
    const release = Promise.withResolvers();
    const {server, services} = await edgeService({
      ...relay,
      reactions: async ({context}) => {
        reactions.push(context);
        await release.promise;
        return {picture: 'listen-3', units: {reactionInput: 20, reactionCached: 4, reactionOutput: 7}};
      },
    });
    assert.deepEqual(services, ['ultra', 'grok', 'images', 'reactions']);
    const env = await start(server, site.token);
    const dial = cloudConnection(env),
      api = siteRequest(env);
    const outsider = {...env, VOICE_CLOUD_TOKEN: other.token};
    assert.equal((await api('/v1/catalog')).data.funded, false);
    assert.equal((await siteRequest(outsider)('/v1/catalog')).status, 401);
    assert.equal((await api('/v1/images', {query: 'private'})).status, 402);
    assert.equal(images, 0);
    await assert.rejects(once(dial(), 'open'));
    const probe = dial(true);
    await once(probe, 'open');
    const frames = [];
    probe.on('message', f => frames.push(readAudio(f)[0][0]));
    for (let i = 0; i < 5; i++) probe.send(Buffer.alloc(960, i));
    for (let i = 0; i < 50 && frames.length < 5; i++) await wait(10);
    assert.deepEqual(frames, [0, 1, 2, 3, 4]);
    probe.close();
    assert.equal(db.recent('site').length, 0);
    assert.equal(upstream.recent('original').length, 1);
    db.credit('site', 'begin', 1e6);
    db.credit('other', 'begin', 1e6);
    await assert.rejects(once(cloudConnection(outsider)(), 'open'));
    const query = await api('/v1/images', {query: 'private'});
    assert.equal(query.data.results[0].title, 'private');
    assert.equal(db.balance('site'), 1e6 - 24);
    const hosted = await hostedVoice(env);
    const warm = hosted.preconnect('grok');
    const got = Promise.withResolvers(),
      chunks = [];
    const bridge = hosted.bridge(
      {
        inputSampleRate: 24000,
        instructions: 'private instruction',
        onAudio: pcm => {
          chunks.push(pcm);
          if (chunks.length === 3) got.resolve(Buffer.concat(chunks));
        },
      },
      {modelId: 'grok', warm}
    );
    t.after(() => bridge.close());
    await bridge.connect();
    assert.equal(hosted.supports('reactions'), true);
    const slots = ['listen-3', 'listen-5'];
    const visual = bridge.reaction({turns: [{role: 'user', text: 'private'}], sessionKey: 'bogus'}, slots);
    await assert.rejects(once(dial(), 'open'));
    bridge.sendAudio(Buffer.alloc(4800, 5));
    assert.deepEqual(await got.promise, Buffer.alloc(4800, 5));
    assert.equal(reactions.length, 1);
    assert.equal(reactions[0].sessionKey, undefined);
    release.resolve();
    assert.equal((await visual)?.picture, 'listen-3');
    assert.deepEqual(
      chunks.map(p => p.length),
      [1920, 1920, 960]
    );
    bridge.close();
    await once(bridge.ws, 'close');
    for (let i = 0; i < 50 && (db.pending('site').length || upstream.pending('original').length); i++)
      await wait(10);
    assert.equal(db.balance('site'), 1e6 - 24 - 60 - 2 * 3 * 31);
    assert.equal(db.statement('site').entries[0].detail.usage.reactionReceipts, 1);
    assert.equal(upstream.statement('original').entries[0].detail.usage.reactionReceipts, undefined);
    assert.equal(db.held('site'), 0);
    const sound = [],
      receipts = [],
      fixed = [];
    const second = hosted.bridge(
      {
        inputSampleRate: 16000,
        instructions: 'private',
        onAudio: pcm => sound.push(pcm),
        onTranscript: (role, text, final, source, meta) => {
          if (role === 'assistant' && !final && meta?.synthesisOnly) fixed.push(text);
        },
        onDiagnostic: e => {
          if (e.stage === 'ultra-turn') receipts.push(e);
        },
      },
      {speaker: SEEDUPLEX_VOICES.xiaohe}
    );
    t.after(() => second.close());
    await second.connect();
    assert.equal((await second.reaction({turns: [{role: 'user', text: 'private'}]}, slots))?.picture, 'listen-3');
    second.sendAudio(Buffer.alloc(3200));
    second.sendUserMessage('text');
    for (let i = 0; i < 100 && (!sound.length || !receipts.length); i++) await wait(15);
    assert.ok(sound.length);
    assert.equal(receipts.length, 1);
    second.speakProgress(TASK_FAILED_LINE, {source: 'task-progress'});
    for (let i = 0; i < 100 && fixed.join('') !== TASK_FAILED_LINE; i++) await wait(15);
    assert.equal(fixed.join(''), TASK_FAILED_LINE);
    second.close();
    await once(second.ws, 'close');
    for (let i = 0; i < 50 && db.pending('site').length; i++) await wait(10);
    const row = db.statement('site').entries[0];
    assert.equal(row.detail.meter, 'delivered');
    assert.equal(row.detail.qty.asrSeconds, 0.1);
    assert.equal(row.detail.qty.prompt, 16);
    assert.equal(row.detail.qty.cached, 4);
    assert.equal(row.detail.qty.reactionInput, 20);
    assert.equal(row.detail.usage.reactionReceipts, 1);
    assert.ok(row.detail.qty.ttsChars > Array.from(TASK_FAILED_LINE).length);
    assert.equal(row.detail.usage.chatRequests, 1);
    assert.equal(row.detail.usage.receipts, 1);
    assert.equal(db.held('site'), 0);
    assert.ok(row.delta < 0);
    assert.equal(row.detail.route, nexusModel);
    assert.doesNotMatch(JSON.stringify(db.statement('site')), /private|你好/);
    assert.equal(db.balance('other'), 1e6);
    const otherEngine = await edgeService({
      ...relay,
      request: async () => ({
        status: 200,
        data: {models: ['ultra', 'grok'], enabled: true, funded: true, trial: true, ultraModel: 'unknown'},
      }),
    });
    assert.deepEqual(otherEngine.services, ['grok']);
    const unavailable = await edgeService({
      ...relay,
      request: async () => {
        throw Error('offline');
      },
    });
    assert.deepEqual(unavailable.services, []);
  }
);

test('cloud queue wait and preview hold are scoped to the actual playing response', async () => {
  const frames = [],
    resume = Promise.withResolvers();
  let paused = true;
  const bridge = new CloudBridge(
    {
      tools: [],
      agentYield: true,
      onFloorAnswer() {},
      spokenSoFar: () => ({responseId: 'mine'}),
      pausedOnDevice: () => paused,
      previewHeld: id => paused && id === 'mine',
      synthesisWait: id => (id === 'mine' && paused ? resume.promise : null),
    },
    {agentFloor: true},
    () => null
  );
  bridge.ws = {readyState: 1, bufferedAmount: 0, send: value => frames.push(JSON.parse(value)), close() {}};
  bridge.ready = true;
  bridge.sync();
  bridge.sync();
  assert.equal(bridge.start.floorSync, true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].preview, 'mine');
  assert.equal(frames[0].backlog, 'mine');
  paused = false;
  resume.resolve();
  await Promise.resolve();
  assert.equal(frames.at(-1).backlog, null);
  assert.equal(frames.at(-1).preview, null);
  bridge.close();
});
