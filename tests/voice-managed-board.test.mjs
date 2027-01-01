import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {apiCost, apiRates, apiTariff} from '../cloud/api-prices.mjs';
import {isCall, searchHold, validateProfile} from '../cloud/catalog.mjs';
import {flashUnits} from '../cloud/flash.mjs';
import {boardProviders, pictures, writerRequest} from '../cloud/board.mjs';
import {worker} from '../cloud/run-worker.mjs';
import {edgeService} from '../cloud/edge.mjs';
import {ledger} from '../cloud/ledger.mjs';
import {hostedVoice, siteRequest} from '../lab/realtime-direct-tools/cloud-connector.mjs';
import {writerFrames} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {callSummarizerFromEnv} from '../lib/conversation-calls.mjs';

const profile = {
  tenant: 'demo',
  name: 'Demo',
  enabled: true,
  concurrency: 1,
  models: ['seedrealtime', 'board', 'deepseek-images', 'summary'],
  tariff: apiTariff,
};
const receipt = {
  prompt_tokens: 1000,
  prompt_cache_hit_tokens: 600,
  prompt_cache_miss_tokens: 400,
  completion_tokens: 40,
};
const picture = {
  title: 'Paris Eiffel Tower',
  url: 'https://example.org/tower',
  image: {
    url: 'https://search-image.deepseeksvc.com/full',
    thumbnail_url: 'https://search-image.deepseeksvc.com/thumb',
    originurl: 'http://127.0.0.1/private',
  },
  rerank_score: 2.0,
};
const message = {role: 'user', content: 'synthetic-request-only'};
const reports = {turns: [{...message, text: message.content}], pendingTasks: 0};
const summary = {kind: 'brief', title: '测试', lead: '收到', sections: []};
const all = async iterator => {
  const list = [];
  for await (const x of iterator) list.push(x);
  return list;
};

test('public Flash receipts split only actual cached tokens and peak tiers, image blocks use CNY once', () => {
  const at = Date.parse('2027-01-04T01:00:00Z');
  const low = flashUnits(receipt, at - 1),
    high = flashUnits(receipt, at);
  assert.deepEqual(low, {flashInput: 400, flashCached: 600, flashOutput: 40});
  assert.deepEqual(high, {flashPeakInput: 400, flashPeakCached: 600, flashPeakOutput: 40});
  assert.equal(apiCost(low), Math.ceil(((400 + 600 * 0.02 + 40 * 4) * 100) / 6.6988));
  assert.equal(apiCost(high), Math.ceil((2 * (400 + 600 * 0.02 + 40 * 4) * 100) / 6.6988));
  assert.equal(flashUnits({...receipt, prompt_cache_miss_tokens: 600}, at), null);
  assert.equal(flashUnits({...receipt, prompt_cache_hit_tokens: undefined}, at), null);
  assert.equal(apiCost({imageSearch: 1}), Math.ceil(500000 / 6.6988));
  assert.equal(searchHold('deepseek-images', apiRates(profile.models)), 2 * apiCost({imageSearch: 1}));
  assert.equal(apiCost({images: 1}), 500000);
  assert.deepEqual(profile.models.filter(isCall), ['seedrealtime']);
  assert.throws(() => validateProfile({...profile, tariff: null, rates: {}}), /公开/);
  assert.throws(() => validateProfile({...profile, models: profile.models.slice(1)}), /语音/);
  assert.deepEqual(boardProviders(''), {});
});

test('only bounded messages and inline pictures reach the fixed worker, never browser tools or endpoints', async () => {
  const clean = writerRequest('board', {
    messages: [{...message, tool_calls: ['no']}],
    endpoint: 'invalid',
    model: 'invalid',
    tools: ['no'],
  });
  assert.deepEqual(clean, {messages: [message], maxTokens: 8192});
  const shot = url => ({role: 'user', content: [{type: 'image_url', image_url: {url}}]});
  const photo = shot('data:image/jpeg;base64,YQ==');
  assert.deepEqual(writerRequest('board', {messages: [photo]}).messages, [photo]);
  for (const messages of [
    [{role: 'tool', content: 'x'}],
    [shot('https://example.com/a')],
    [shot('file:///etc')],
    [],
    [{}],
  ])
    assert.throws(() => writerRequest('board', {messages}));
  assert.throws(() => writerRequest('summary', {messages: [photo]}));
  for (const maxTokens of [0, 10000, 1.5, '9'])
    assert.throws(() => writerRequest('board', {messages: [message], maxTokens}));
  assert.deepEqual(
    pictures([
      {image: {url: 'https://search-image.deepseeksvc.com.fake.example/'}},
      {image: {url: 'https://u@search-image.deepseeksvc.com/'}},
      {image: {url: 'http://127.0.0.1/'}},
    ]),
    []
  );
  assert.doesNotMatch(JSON.stringify(pictures([picture])), /127.0.0.1/);
  await assert.rejects(all(writerFrames([Buffer.from('{"text":"a"}\n')])), /Missing/);
  await assert.rejects(all(writerFrames([Buffer.from('{"done":true,"at":1}\n{"text":"x"}\n')])), /trailing/);
});

async function harness(t, {funds = 1e8} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'managed-voice-'));
  const db = ledger(':memory:'),
    {token} = db.create(profile),
    site = 'demo';
  db.credit(site, 'opening', funds);
  const relayKey = randomBytes(32).toString('hex'),
    secret = 'test-operator-secret';
  const records = [],
    requests = [],
    servers = [];
  let mode = 'ok',
    finish;
  t.after(() => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const providers = boardProviders(secret, async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer ' + secret);
    const body = JSON.parse(options.body);
    requests.push(body);
    if (mode === '429') return new Response('private-provider-error', {status: 429});
    if (url.endsWith('/tools/search')) {
      assert.equal(url, 'https://api.deepseek.com/v1/tools/search');
      assert.deepEqual(Object.keys(body).sort(), ['count', 'need_content', 'query', 'type']);
      assert.equal(body.type, 'text_to_image');
      return Response.json({
        type: body.type,
        results: mode === 'empty' ? [] : mode === 'filtered' ? [{}] : [picture, picture],
      });
    }
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(body.model, 'deepseek-flash');
    if (!body.stream) {
      assert.equal(body.thinking.type, 'enabled');
      assert.equal(body.response_format.type, 'json_object');
      return Response.json({
        choices: [{message: {content: JSON.stringify(summary), reasoning_content: 'hidden-thought'}}],
        usage: receipt,
      });
    }
    assert.equal(body.thinking.type, 'disabled');
    assert.equal(body.stream_options.include_usage, true);
    const frame = x => 'data: ' + JSON.stringify(x) + '\r\n\r\n';
    return new Response(
      new ReadableStream({
        start(controller) {
          const chunk = Buffer.from(
            frame({choices: [{delta: {content: '第一张', reasoning_content: 'hidden-thought'}}]})
          );
          const split = chunk.indexOf(Buffer.from('一')) + 1;
          controller.enqueue(chunk.subarray(0, split));
          controller.enqueue(chunk.subarray(split));
          finish = () => {
            controller.enqueue(
              Buffer.from(
                frame({choices: [{delta: {content: '图'}, finish_reason: 'stop'}]}) +
                  (mode === 'missing' ? '' : frame({choices: [], usage: receipt})) +
                  'data: [DONE]\n\n'
              )
            );
            controller.close();
          };
          if (mode !== 'wait') finish();
        },
      })
    );
  });
  const listen = async server => {
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };
  const port = await listen(
    worker({
      digest: createHash('sha256').update(relayKey).digest('hex'),
      providers: {native: {seedrealtime: true}, ...providers},
      record: r => records.push(r),
    })
  );
  const request = async (path, data, signal) => {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      signal,
      headers: {authorization: 'Bearer ' + relayKey},
      ...(data && {method: 'POST', body: JSON.stringify(data)}),
    });
    return res.headers.get('content-type')?.startsWith('application/x-ndjson')
      ? {status: res.status, stream: res.body}
      : {status: res.status, data: await res.json()};
  };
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
  const edge = await edgeService({tls, ledger: db, tenant: site, request});
  const env = {
    VOICE_CLOUD_URL: 'wss://127.0.0.1:' + (await listen(edge.server)) + '/v1/ultra',
    VOICE_CLOUD_CA: join(dir, 'cert'),
    VOICE_CLOUD_TOKEN: token,
  };
  const voice = await hostedVoice(env);
  const writer = voice.boardWriter({VOICE_BOARD: '1'});
  const summarize = callSummarizerFromEnv(
    {VOICE_CALL_SUMMARY_MODEL: 'deepseek-flash', VOICE_BOARD_API_KEY: 'stale'},
    {
      complete: voice.summarize,
      fetchImpl() {
        throw Error('Local route forbidden');
      },
    }
  );
  return {
    db,
    voice,
    writer,
    summarize,
    site,
    records,
    requests,
    request: siteRequest(env),
    mode: value => {
      mode = value;
    },
    finish: () => finish(),
    entries: () => db.statement(site).entries.filter(x => x.kind !== 'credit'),
  };
}

test(
  'installed TLS client streams before settlement and posts three separate receipts through the relay',
  {timeout: 12000},
  async t => {
    const h = await harness(t);
    for (const kind of profile.models) assert.ok(h.voice.supports(kind));
    h.mode('wait');
    const it = h.writer({messages: [message]});
    assert.equal((await it.next()).value, '第一张');
    assert.equal(h.db.pending(h.site).length, 1);
    assert.equal(h.entries().length, 0);
    h.finish();
    assert.deepEqual(await all(it), ['图']);
    const res = await h.voice.searchImages('synthetic-Paris');
    assert.equal((await res.json()).results.length, 2);
    assert.deepEqual(await h.summarize(reports), summary);
    const rows = h.entries();
    assert.deepEqual(
      rows.map(x => x.kind),
      ['summary', 'deepseek-images', 'board']
    );
    assert.equal(h.db.held(h.site), 0);
    for (const row of rows) {
      assert.equal(row.detail.cost, apiCost(row.detail.qty));
      assert.equal(row.delta, -2 * row.detail.cost);
      assert.equal(row.detail.status, 'complete');
      assert.equal(row.detail.unconfirmed, 0);
      if (row.kind === 'deepseek-images') assert.deepEqual(row.detail.qty, {imageSearch: 1});
      else
        assert.equal(
          Object.values(row.detail.qty).reduce((a, n) => a + n, 0),
          1040
        );
      assert.equal(row.detail.usage.connectedMs, undefined);
    }
    assert.equal(h.records.length, 3);
    assert.equal(h.requests.length, 3);
    assert.doesNotMatch(
      JSON.stringify([h.records, rows]),
      /operator-secret|synthetic|第一张|hidden-thought|example.org|deepseeksvc/
    );
  }
);

test('missing usage goes to review, empty results release the hold and a failed summary is not replayed', async t => {
  const h = await harness(t);
  h.mode('missing');
  assert.deepEqual(await all(h.writer({messages: [message]})), ['第一张', '图']);
  assert.equal(h.entries()[0].detail.unconfirmed, 1);
  assert.equal(h.entries()[0].delta, 0);
  assert.equal(h.db.reviews().rows.length, 1);
  h.mode('empty');
  assert.equal((await h.voice.searchImages('test')).ok, true);
  assert.equal(h.entries()[0].delta, 0);
  assert.deepEqual(h.entries()[0].detail.qty, {imageSearch: 0});
  h.mode('filtered');
  assert.equal((await (await h.voice.searchImages('test')).json()).results.length, 0);
  assert.equal(h.entries()[0].delta, -2 * apiCost({imageSearch: 1}));
  h.mode('429');
  assert.equal((await h.voice.searchImages('test')).status, 429);
  await assert.rejects(h.summarize(reports), /summary-http-429/);
  assert.equal(h.requests.length, 5);
  assert.equal(h.entries().filter(x => x.kind === 'summary').length, 1);
  assert.equal(h.entries()[0].delta, 0);
  assert.equal(h.entries()[1].delta, 0);
  assert.equal(h.db.held(h.site), 0);
  assert.equal(h.db.pending(h.site).length, 0);
  assert.doesNotMatch(JSON.stringify(h.entries()), /private-provider/);
});

test('managed search requires a full credit reservation, valid request and a live entitlement', async t => {
  const h = await harness(t, {funds: 2 * apiCost({imageSearch: 1}) - 1});
  assert.equal((await h.voice.searchImages('test')).status, 402);
  assert.equal((await h.request('/v1/board', {messages: []})).status, 400);
  assert.equal((await h.request('/v1/summary', {messages: [{role: 'tool'}]})).status, 400);
  assert.equal((await h.request('/v1/images', {query: 'old'})).status, 403);
  assert.equal((await h.request('/v1/deepseek-images', {query: ' '})).status, 400);
  h.db.update({...h.db.profile(h.site), models: ['seedrealtime']});
  await assert.rejects(all(h.writer({messages: [message]})), /403/);
  assert.equal(h.requests.length, 0);
  assert.equal(h.entries().length, 0);
});
